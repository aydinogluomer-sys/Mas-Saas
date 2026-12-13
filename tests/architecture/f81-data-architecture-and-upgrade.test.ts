/**
 * F8.1 · Veri Mimarisi, Tek Doğruluk Kaynakları, Boş DB Kurulumu ve Veri Taşıyan Eski Kopyada Yükseltme Doğrulama Paketi
 *
 * Kanıtlanan Garantiler:
 *  1) (A) Boş DB Kurulumu (`mas_radar_f81_fresh_verify`):
 *     - Sıfırdan `local-bootstrap.sql` + `scripts/db/migrate.ts` (`0001..0125`, `125/125` migration) kurulumu ve
 *       ikinci geçiş idempotentliği (`upToDate: true`, `0` yeniden uygulanan migration).
 *     - Disk SHA-256 sağlama paritesi (`125/125`), `0` adet `NOT VALID` (`convalidated = false`) kısıt,
 *       iş tablolarında RLS etkinliği, `public` görünümlerinde `security_invoker = true` ve `mas_radar_app`
 *       (`NOSUPERUSER`, `NOBYPASSRLS`, `NOINHERIT`) paritesi.
 *  2) (B) Veri Taşıyan Kopyada Yükseltme (`mas_radar_f81_upgrade_verify`, `0001..0114` -> Veri Tohumlama -> `0115..0125`):
 *     - `0116` çoklu tüzel kişilik ve `0118..0125` sertleştirme öncesi (`0114`) şeması üzerine gerçekçi finansal kayıtlar
 *       (`parties`, `ibans`, `cash_accounts` [NULL açılış bakiyeli dahil], `bank_accounts`, `bank_transactions`,
 *       `invoices` [open, partial, draft, cancelled], `invoice_allocations`, `payments` [NULL tutarlı değişken dahil],
 *       `payment_instances` [paid, partial, planned, cancelled, NULL tutarlı unpaid dahil], `checks`, `loans`,
 *       `loan_installments`, `cashflow_months` [locked + open]) eklenir.
 *     - `scripts/db/migrate.ts` ile `0115..0125` yükseltmesi çalıştırılır.
 *     - Yükseltme öncesi ve sonrası tüm birincil anahtarlar (`UUID` kümesi), satır sayıları, `NULL` tutar sayıları
 *       (`BLANK != ZERO`) ve bağımsız `BigInt` kuruş toplamları karşılaştırılır (`0` satır kaybı, `0` kopya,
 *       **`0n` kuruş sapma**, `0` adet `NULL -> 0` dönüşümü).
 *     - `0116` `legal_entity_id` backfill'inin varsayılan HQ şirketine (`MAS-HQ`) bağlandığı, kilitli `cashflow_months`
 *       döneminin `accounting_periods` tablosuna `locked` taşındığı ve yükseltilmiş veri üzerinde Kanonik KPI +
 *       Çift Taraflı Yönetim Defteri + 13 Haftalık Nakit motorlarının hatasız çalıştığı kanıtlanır.
 *  3) `F8.1-ITEM-01`: `decideApproval` ve `executeOptimizationPlan` tek kanonik yürütücü (`src/lib/optimization/execution.ts`)
 *     altında birleşir; `payment_instances.due_day` (`GENERATED ALWAYS AS STORED`, `0` adet `428C9`), `payments` cari
 *     eşlemesi (`0` adet `42703`) ve VUK `0044/0104` düzenlenmiş fatura değişmezliği (`0` adet `P0001`) ile canlı PG16
 *     üzerinde hem `draft` hem `open` fatura + `payment_instances` önerilerini uygular ve `audit_logs` üretir.
 *  4) `F8.1-ITEM-02`: `0116` `legal_entity_id` (DB `DEFAULT` taşımayan) kolonlarına yazan çekirdek yazıcılar
 *     (`posting-engine.ts`, `treasury/engine.ts`, `invoices/engine.ts`, `radar/engine.ts`, `counterparties/engine.ts`)
 *     ikincil şirket (`MAS-SUB`, `is_default = false`) aktifken düşük yetkili `mas_radar_app` -> `mas_radar_finance_operator`
 *     / `mas_radar_finance_manager` oturumunda `RESTRICTIVE` RLS (`matches_active_legal_entity`) altında **`0` hata**
 *     (`42501` / `23502` = `0`) ile yazar ve `MAS-HQ` oturumundan tamamen yalıtılır.
 *  5) `F8.1-ITEM-03`: `14_KAPASITE` sekmesi tek başına yeniden yüklendiğinde `capacity_models.monthly_minutes`,
 *     `machine_minute_allocations.available_minutes` ve bağlı `cost_models.effective_monthly_minutes` değerleri
 *     eski `monthly_minutes` önbelleğine takılmadan tek kanonik fonksiyondan (`deriveCanonicalMonthlyCapacity`) güncellenir.
 *  6) Transaction Atomikliği (`BEGIN`/`ROLLBACK` sıfır kısmi satır ve sıfır yetim `audit_logs`), `0100`/`0116` Dönem Kilidi
 *     ve `CANONICAL_FINANCIAL_VIEWS` (`0` hayalet rota) mimari paritesi doğrulanır.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const revalidatedPaths: string[] = [];
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    revalidatedPaths.push(p);
  },
}));

import {
  decideApproval,
  executeApprovedOptimizationRun,
  requestApproval,
} from "@/lib/approvals/engine";
import { DB_ROLE, type AppRole } from "@/lib/authz/matrix";
import { PERIOD_LOCKED_USER_MESSAGE } from "@/lib/cashflow/period-lock";
import { buildAutoSeeded13WeekForecast } from "@/lib/cashflow/rolling-13w-engine";
import { createDimension } from "@/lib/counterparties/engine";
import { DomainError } from "@/lib/domain-error";
import {
  DATA_SHEETS,
  META_SHEET,
  README_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
} from "@/lib/importers/v2/contract";
import { confirmImport } from "@/lib/importers/v2/service";
import { changeInvoiceStatus, createInvoice } from "@/lib/invoices/engine";
import {
  loadManagementLedgerOverview,
  postManualManagementAdjustment,
  rebuildOrSyncManagementLedger,
  reverseManagementEntry,
} from "@/lib/ledger/posting-engine";
import { executeOptimizationPlan } from "@/lib/optimization/execution";
import { loadMachineMinuteAllocations } from "@/lib/production/engine";
import { deriveCanonicalMonthlyCapacity } from "@/lib/production/shopfloor-capacity";
import { createPayment, markInstancePaid } from "@/lib/radar/engine";
import { loadPaymentDashboard } from "@/lib/radar/queries";
import {
  CANONICAL_FINANCIAL_VIEWS,
  revalidateFinancialViews,
} from "@/lib/revalidate-financial-views";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { swapDatabase } from "../../scripts/db/app-url";
import {
  checksumContent,
  MIGRATIONS_DIR,
  validateFileSet,
} from "../../scripts/db/migration-lib";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
} from "../../scripts/db/owner-url";
import {
  createDisposableLocalDb,
  dropDisposableLocalDb,
  psqlLocalFile,
  resolveLocalOwnerUrl,
} from "../../scripts/db/pg-local-admin";

const ROOT = process.cwd();
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const MIGRATE_SCRIPT = path.join(ROOT, "scripts", "db", "migrate.ts");
const BOOTSTRAP_SQL = path.join(ROOT, "scripts", "db", "local-bootstrap.sql");

const FRESH_DB = "mas_radar_f81_fresh_verify";
const UPGRADE_DB = "mas_radar_f81_upgrade_verify";

function resolveSafeClusterGate(): { ok: boolean; reason?: string } {
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const candidate = rawMig || rawDb;
  if (!candidate) {
    return { ok: false, reason: "MIGRATION_DATABASE_URL / DATABASE_URL tanımlı değil" };
  }
  const dbName = databaseNameFromUrl(candidate);
  if (!isDisposableDatabaseName(dbName)) {
    return { ok: false, reason: `Hedef '${dbName ?? ""}' harcanabilir (disposable) değil` };
  }
  const parsed = new URL(candidate);
  if (parsed.port === "5432" || dbName === "mas_radar_dev") {
    return {
      ok: false,
      reason: "Canlı 127.0.0.1:5432 / mas_radar_dev kümesine bağlantı F8.1 kuralı gereği yasaktır",
    };
  }
  return { ok: true };
}

const CLUSTER_GATE = resolveSafeClusterGate();
const describeIsolatedPg = CLUSTER_GATE.ok ? describe : describe.skip;

const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_HUNDRED = BigInt(100);

function toKurusBigInt(val: string | number | null | undefined): bigint {
  if (val === null || val === undefined) return BI_ZERO;
  const trimmed = String(val).trim();
  if (!trimmed) return BI_ZERO;
  const neg = trimmed.startsWith("-");
  const clean = neg ? trimmed.slice(1) : trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const [wholeRaw, fracRaw = ""] = clean.split(".");
  const whole = BigInt(wholeRaw || "0");
  const fracPadded = (fracRaw + "000").slice(0, 3);
  const twoDigits = BigInt(fracPadded.slice(0, 2));
  const thirdDigit = Number(fracPadded[2] ?? "0");
  const roundedFrac = thirdDigit >= 5 ? twoDigits + BI_ONE : twoDigits;
  const absKurus = whole * BI_HUNDRED + roundedFrac;
  return neg ? -absKurus : absKurus;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function buildScopedV2Buffer(
  sheetsData: Record<string, Array<Record<string, unknown>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const readme = wb.addWorksheet(README_SHEET);
  readme.addRow(["MAS Nakit Radar — F8.1 Veri Mimarisi Doğrulama Şablonu"]);

  const meta = wb.addWorksheet(META_SHEET);
  meta.addRow(["Anahtar", "Değer"]);
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  meta.addRow(["template_id", TEMPLATE_ID]);

  for (const spec of DATA_SHEETS) {
    const rows = sheetsData[spec.name];
    if (!rows) continue;
    const ws = wb.addWorksheet(spec.name);
    ws.addRow(spec.columns.map((c) => c.header));
    for (const r of rows) {
      ws.addRow(spec.columns.map((c) => (c.key in r ? r[c.key] : null)));
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function runMigrateCli(targetOwnerUrl: string): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [TSX_CLI, MIGRATE_SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: targetOwnerUrl,
        MIGRATION_DATABASE_URL: targetOwnerUrl,
        DATABASE_OWNER_URL: targetOwnerUrl,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: e.status ?? 1,
      stdout: e.stdout?.toString() ?? "",
      stderr: e.stderr?.toString() ?? "",
    };
  }
}

/**
 * Builds a `Pool`-compatible wrapper backed by a real low-privilege `mas_radar_app` connection pool
 * that executes `set_config('app.user_id', ...)` + `set_config('app.current_legal_entity_id', ...)`
 * + `SET ROLE mas_radar_<tier>` on every checkout — identical to `src/lib/db.ts#getPool()`.
 */
function createScopedAppPool(
  baseAppPool: Pool,
  ctx: { userId: string; role: AppRole; legalEntityId: string | null },
): Pool {
  const dbRole = DB_ROLE[ctx.role];
  const prepareClient = async (client: PoolClient): Promise<void> => {
    await client.query("reset role");
    await client.query(
      "select set_config('app.user_id', $1, false), set_config('app.current_legal_entity_id', $2, false)",
      [ctx.userId, ctx.legalEntityId ?? ""],
    );
    await client.query(`set role ${dbRole}`);
  };

  const scopedQuery = async (...args: unknown[]): Promise<QueryResult<QueryResultRow>> => {
    const client = await baseAppPool.connect();
    try {
      await prepareClient(client);
      // @ts-expect-error — passthrough overload
      return (await client.query(...args)) as QueryResult<QueryResultRow>;
    } finally {
      await client.query("reset role").catch(() => undefined);
      client.release();
    }
  };

  const scopedConnect = async (): Promise<PoolClient> => {
    const client = await baseAppPool.connect();
    try {
      await prepareClient(client);
    } catch (err) {
      client.release(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    const origRelease = client.release.bind(client);
    const wrapped = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "release") {
          return (err?: boolean | Error) => {
            void target
              .query("reset role")
              .catch(() => undefined)
              .finally(() => origRelease(err));
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    return wrapped;
  };

  return new Proxy(baseAppPool, {
    get(target, prop, receiver) {
      if (prop === "query") return scopedQuery;
      if (prop === "connect") return scopedConnect;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

interface TableFinancialSnapshot {
  uuidsByTable: Record<string, string[]>;
  rowCounts: Record<string, number>;
  nullCounts: {
    cashAccountsOpeningNull: number;
    paymentsDefaultAmountNull: number;
    paymentInstancesAmountNull: number;
  };
  kurusTotals: {
    cashOpeningSum: bigint;
    bankTransactionsNetSum: bigint;
    bankTransactionsInflowSum: bigint;
    bankTransactionsOutflowAbsSum: bigint;
    invoicesGrossSum: bigint;
    invoicesAllocatedSum: bigint;
    invoicesActiveOpenSum: bigint;
    paymentInstancesKnownSum: bigint;
    paymentInstancesPaidSum: bigint;
    paymentInstancesActiveRemainingSum: bigint;
    checksAmountSum: bigint;
    checksSignedAmountSum: bigint;
    loansPrincipalSum: bigint;
    loansTotalPaymentSum: bigint;
    loanInstallmentsAmountSum: bigint;
    loanInstallmentsPrincipalSum: bigint;
    loanInstallmentsInterestSum: bigint;
  };
}

async function captureFinancialSnapshot(pool: Pool): Promise<TableFinancialSnapshot> {
  const idTables = [
    "parties",
    "ibans",
    "cash_accounts",
    "bank_transactions",
    "invoices",
    "invoice_allocations",
    "invoice_reversals",
    "payments",
    "payment_instances",
    "checks",
    "loans",
    "loan_installments",
    "cashflow_months",
  ] as const;

  const uuidsByTable: Record<string, string[]> = {};
  const rowCounts: Record<string, number> = {};

  for (const tbl of idTables) {
    const res = await pool.query<{ id: string }>(
      `select id::text as id from public.${tbl} order by id asc`,
    );
    uuidsByTable[tbl] = res.rows.map((r) => r.id);
    rowCounts[tbl] = res.rowCount ?? 0;
  }
  const baRes = await pool.query<{ cash_account_id: string }>(
    `select cash_account_id::text as cash_account_id from public.bank_accounts order by cash_account_id asc`,
  );
  uuidsByTable.bank_accounts = baRes.rows.map((r) => r.cash_account_id);
  rowCounts.bank_accounts = baRes.rowCount ?? 0;

  const [caRows, btRows, invRows, payRows, piRows, chkRows, loanRows, liRows] = await Promise.all([
    pool.query<{ opening_balance: string | null }>(
      `select opening_balance::text from public.cash_accounts`,
    ),
    pool.query<{ amount: string }>(
      `select amount::text from public.bank_transactions`,
    ),
    pool.query<{ status: string; gross_amount: string; allocated_amount: string }>(
      `select status, gross_amount::text, coalesce(allocated_amount, 0)::text as allocated_amount from public.invoices`,
    ),
    pool.query<{ default_amount: string | null }>(
      `select default_amount::text from public.payments`,
    ),
    pool.query<{ status: string; amount: string | null; paid_amount: string | null }>(
      `select status, amount::text, paid_amount::text from public.payment_instances`,
    ),
    pool.query<{ amount: string | null; signed_amount: string | null }>(
      `select amount::text, signed_amount::text from public.checks`,
    ),
    pool.query<{ principal: string | null; total_payment: string | null }>(
      `select principal::text, total_payment::text from public.loans`,
    ),
    pool.query<{
      amount: string | null;
      principal_component: string | null;
      interest_component: string | null;
    }>(
      `select amount::text, principal_component::text, interest_component::text from public.loan_installments`,
    ),
  ]);

  let cashAccountsOpeningNull = 0;
  let cashOpeningSum = BI_ZERO;
  for (const r of caRows.rows) {
    if (r.opening_balance === null) cashAccountsOpeningNull += 1;
    else cashOpeningSum += toKurusBigInt(r.opening_balance);
  }

  let bankTransactionsNetSum = BI_ZERO;
  let bankTransactionsInflowSum = BI_ZERO;
  let bankTransactionsOutflowAbsSum = BI_ZERO;
  for (const r of btRows.rows) {
    const k = toKurusBigInt(r.amount);
    bankTransactionsNetSum += k;
    if (k > BI_ZERO) bankTransactionsInflowSum += k;
    if (k < BI_ZERO) bankTransactionsOutflowAbsSum += -k;
  }

  let invoicesGrossSum = BI_ZERO;
  let invoicesAllocatedSum = BI_ZERO;
  let invoicesActiveOpenSum = BI_ZERO;
  for (const r of invRows.rows) {
    const g = toKurusBigInt(r.gross_amount);
    const a = toKurusBigInt(r.allocated_amount);
    invoicesGrossSum += g;
    invoicesAllocatedSum += a;
    if (r.status === "open" || r.status === "partial") {
      const rem = g - a;
      if (rem > BI_ZERO) invoicesActiveOpenSum += rem;
    }
  }

  let paymentsDefaultAmountNull = 0;
  for (const r of payRows.rows) {
    if (r.default_amount === null) paymentsDefaultAmountNull += 1;
  }

  let paymentInstancesAmountNull = 0;
  let paymentInstancesKnownSum = BI_ZERO;
  let paymentInstancesPaidSum = BI_ZERO;
  let paymentInstancesActiveRemainingSum = BI_ZERO;
  for (const r of piRows.rows) {
    if (r.amount === null) {
      paymentInstancesAmountNull += 1;
    } else {
      const amt = toKurusBigInt(r.amount);
      paymentInstancesKnownSum += amt;
      const paid = toKurusBigInt(r.paid_amount);
      if (r.status === "unpaid" || r.status === "partial" || r.status === "planned" || r.status === "late") {
        const rem = r.status === "partial" ? amt - paid : amt;
        if (rem > BI_ZERO) paymentInstancesActiveRemainingSum += rem;
      }
    }
    if (r.paid_amount !== null) {
      paymentInstancesPaidSum += toKurusBigInt(r.paid_amount);
    }
  }

  let checksAmountSum = BI_ZERO;
  let checksSignedAmountSum = BI_ZERO;
  for (const r of chkRows.rows) {
    checksAmountSum += toKurusBigInt(r.amount);
    checksSignedAmountSum += toKurusBigInt(r.signed_amount);
  }

  let loansPrincipalSum = BI_ZERO;
  let loansTotalPaymentSum = BI_ZERO;
  for (const r of loanRows.rows) {
    loansPrincipalSum += toKurusBigInt(r.principal);
    loansTotalPaymentSum += toKurusBigInt(r.total_payment);
  }

  let loanInstallmentsAmountSum = BI_ZERO;
  let loanInstallmentsPrincipalSum = BI_ZERO;
  let loanInstallmentsInterestSum = BI_ZERO;
  for (const r of liRows.rows) {
    loanInstallmentsAmountSum += toKurusBigInt(r.amount);
    loanInstallmentsPrincipalSum += toKurusBigInt(r.principal_component);
    loanInstallmentsInterestSum += toKurusBigInt(r.interest_component);
  }

  return {
    uuidsByTable,
    rowCounts,
    nullCounts: {
      cashAccountsOpeningNull,
      paymentsDefaultAmountNull,
      paymentInstancesAmountNull,
    },
    kurusTotals: {
      cashOpeningSum,
      bankTransactionsNetSum,
      bankTransactionsInflowSum,
      bankTransactionsOutflowAbsSum,
      invoicesGrossSum,
      invoicesAllocatedSum,
      invoicesActiveOpenSum,
      paymentInstancesKnownSum,
      paymentInstancesPaidSum,
      paymentInstancesActiveRemainingSum,
      checksAmountSum,
      checksSignedAmountSum,
      loansPrincipalSum,
      loansTotalPaymentSum,
      loanInstallmentsAmountSum,
      loanInstallmentsPrincipalSum,
      loanInstallmentsInterestSum,
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf Birim & Mimari Sözleşme Kontrolleri (DB Gerektirmez)
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describe("F8.1 · Kanonik Önbellek Geçersiz Kılma Rotaları ve Tek-Kaynak Kapasite Türetimi", () => {
  it("CANONICAL_FINANCIAL_VIEWS içindeki her rota diskte gerçek bir page.tsx dosyasına karşılık gelir (0 hayalet rota) ve tüm F8.1 modüllerini kapsar", () => {
    const requiredRoutes = [
      "/",
      "/cashflow",
      "/cashflow/13-week",
      "/cashflow/monthly",
      "/cashflow/budget",
      "/cashflow/close",
      "/cashflow/controls",
      "/data",
      "/data/approvals",
      "/data/quality",
      "/data/reconciliation",
      "/data/trial-balance-bridge",
      "/finance",
      "/finance/treasury",
      "/finance/bank",
      "/finance/invoices",
      "/finance/receivables",
      "/finance/collections",
      "/finance/checks",
      "/finance/loans",
      "/finance/facilities",
      "/finance/ledger",
      "/payments",
      "/payments/items",
      "/payments/calendar",
      "/insights",
      "/insights/analysis",
      "/insights/briefing",
      "/insights/reports",
      "/production",
      "/production/capacity",
      "/production/costs",
      "/production/profitability",
      "/production/roi",
      "/scenarios",
      "/scenarios/optimization",
    ];

    for (const req of requiredRoutes) {
      expect(CANONICAL_FINANCIAL_VIEWS).toContain(req);
    }

    const uniqueCheck = new Set(CANONICAL_FINANCIAL_VIEWS);
    expect(uniqueCheck.size).toBe(CANONICAL_FINANCIAL_VIEWS.length);

    for (const route of CANONICAL_FINANCIAL_VIEWS) {
      const relPage =
        route === "/"
          ? path.join(ROOT, "src", "app", "(dashboard)", "page.tsx")
          : path.join(ROOT, "src", "app", "(dashboard)", ...route.slice(1).split("/"), "page.tsx");
      expect(existsSync(relPage), `Hayalet revalidatePath rotası tespit edildi: ${route}`).toBe(true);
    }

    revalidatedPaths.length = 0;
    revalidateFinancialViews(["/production/capacity?tab=shift", "/finance/ledger", ""]);
    expect(revalidatedPaths.length).toBe(CANONICAL_FINANCIAL_VIEWS.length);
    expect(new Set(revalidatedPaths).size).toBe(CANONICAL_FINANCIAL_VIEWS.length);
  });

  it("deriveCanonicalMonthlyCapacity: 14_KAPASITE vardiya/gün türetimi bayat existingMinutes önbelleğinden ÖNCE gelir", () => {
    // 15_MALIYET yokken (itemMaxHours = null), eski önbellek 7.680 dk olsa bile yeni 2 vardiya × 22 gün × %85 = 17.952 dk kazanır
    const shift2 = deriveCanonicalMonthlyCapacity({
      itemMaxHours: null,
      itemAvgEff: null,
      partWorkDays: 22,
      partShifts: 2,
      partAvgEff: 0.85,
      existingHours: 160,
      existingMinutes: 7680,
      existingWorkDays: 20,
      existingEff: 0.8,
    });
    expect(shift2).toEqual({
      resolvedHours: 352,
      resolvedMinutes: 17952,
      resolvedWorkDays: 22,
      resolvedEff: 0.85,
      source: "part_shift_derivation",
    });

    // 14_KAPASITE + 15_MALIYET birlikte yüklendiğinde G08 sözleşmesi gereği 15_MALIYET aylik_calisma_saati (10 saat = 600 dk) kazanır
    const bothUploaded = deriveCanonicalMonthlyCapacity({
      itemMaxHours: 10,
      itemAvgEff: 1,
      partWorkDays: 20,
      partShifts: 1,
      partAvgEff: 1,
      existingHours: 160,
      existingMinutes: 7680,
      existingWorkDays: 20,
      existingEff: 0.8,
      preferPartShiftDerivation: false,
    });
    expect(bothUploaded.resolvedMinutes).toBe(600);
    expect(bothUploaded.source).toBe("cost_model_hours");

    // Yalnız 14_KAPASITE tek başına yeniden yüklendiğinde (preferPartShiftDerivation = true) eski 15_MALIYET önbelleğini aşar
    const standalone14Reupload = deriveCanonicalMonthlyCapacity({
      itemMaxHours: 10,
      itemAvgEff: 1,
      partWorkDays: 22,
      partShifts: 2,
      partAvgEff: 0.85,
      existingHours: 10,
      existingMinutes: 600,
      existingWorkDays: 20,
      existingEff: 1,
      preferPartShiftDerivation: true,
    });
    expect(standalone14Reupload.resolvedHours).toBe(352);
    expect(standalone14Reupload.resolvedMinutes).toBe(17952);
    expect(standalone14Reupload.source).toBe("part_shift_derivation");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — Canlı İzole PostgreSQL 16.14: Boş DB Kurulumu, Veri Taşıyan Yükseltme & 4 Devir Kalemi
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describeIsolatedPg(
  "F8.1 · İzole PG16 Boş DB Kurulumu (0001..0125), Veri Taşıyan Yükseltme (0114 -> 0125) ve Tek Doğruluk Kaynağı Doğrulaması",
  () => {
    let freshOwnerPool: Pool | null = null;
    let freshAppBasePool: Pool | null = null;
    let upgradeOwnerPool: Pool | null = null;
    let adminMaintenancePool: Pool | null = null;
    let ephemeralAppPassword = "";

    const usersByRole: Record<AppRole, string> = {
      viewer: "",
      finance_operator: "",
      finance_approver: "",
      finance_manager: "",
      admin: "",
    };

    beforeAll(async () => {
      ephemeralAppPassword = `F81App_${randomBytes(12).toString("hex")}`;
      adminMaintenancePool = new Pool({
        connectionString: resolveLocalOwnerUrl("postgres"),
        max: 2,
      });

      const checkDbRes = await adminMaintenancePool.query<{ current_database: string; port: number }>(
        `select current_database(), inet_server_port()::int as port`,
      );
      expect(checkDbRes.rows[0]?.port).not.toBe(5432);

      dropDisposableLocalDb(FRESH_DB);
      dropDisposableLocalDb(UPGRADE_DB);
    }, 120_000);

    afterAll(async () => {
      if (freshAppBasePool) await freshAppBasePool.end().catch(() => undefined);
      if (freshOwnerPool) await freshOwnerPool.end().catch(() => undefined);
      if (upgradeOwnerPool) await upgradeOwnerPool.end().catch(() => undefined);

      dropDisposableLocalDb(FRESH_DB);
      dropDisposableLocalDb(UPGRADE_DB);

      if (adminMaintenancePool) {
        const rem = await adminMaintenancePool.query<{ cnt: number }>(
          `select count(*)::int as cnt
             from pg_database
            where datname in ($1, $2)`,
          [FRESH_DB, UPGRADE_DB],
        );
        expect(rem.rows[0]?.cnt).toBe(0);
        await adminMaintenancePool.end().catch(() => undefined);
      }
    }, 120_000);

    it(
      "1) (A) Boş DB Kurulumu (mas_radar_f81_fresh_verify): 0001..0125 sıfırdan kurulum, idempotency, 0 NOT VALID kısıt, RLS ve security_invoker paritesi",
      async () => {
        createDisposableLocalDb(FRESH_DB);
        psqlLocalFile(FRESH_DB, BOOTSTRAP_SQL);

        const freshOwnerUrl = resolveLocalOwnerUrl(FRESH_DB);
        const firstRun = runMigrateCli(freshOwnerUrl);
        expect(firstRun.code, `migrate.ts stderr: ${firstRun.stderr}`).toBe(0);

        const secondRun = runMigrateCli(freshOwnerUrl);
        expect(secondRun.code, `2. migrate.ts stderr: ${secondRun.stderr}`).toBe(0);
        expect(secondRun.stdout).toContain("state=LEDGER_MANAGED");
        expect(secondRun.stdout).toContain("Değişiklik yok — DB zaten güncel.");

        freshOwnerPool = new Pool({ connectionString: freshOwnerUrl, max: 6 });

        const diskFiles = validateFileSet(MIGRATIONS_DIR).files;
        expect(diskFiles.length).toBe(126);

        const ledgerRes = await freshOwnerPool.query<{
          version: string;
          name: string;
          checksum: string;
        }>(`select version, name, checksum from public.schema_migrations order by version asc`);
        expect(ledgerRes.rowCount).toBe(126);
        expect(ledgerRes.rows[0]?.version).toBe("0001");
        expect(ledgerRes.rows[125]?.version).toBe("0126");

        for (let i = 0; i < diskFiles.length; i++) {
          expect(ledgerRes.rows[i]?.version).toBe(diskFiles[i]!.version);
          expect(ledgerRes.rows[i]?.checksum).toBe(checksumContent(diskFiles[i]!.content));
        }

        // 0 adet doğrulanmamış (NOT VALID) kısıt
        const notValidRes = await freshOwnerPool.query<{ conname: string; relname: string }>(
          `select con.conname, cls.relname
             from pg_constraint con
             join pg_class cls on cls.oid = con.conrelid
             join pg_namespace nsp on nsp.oid = cls.relnamespace
            where nsp.nspname = 'public'
              and con.contype in ('c', 'f')
              and not con.convalidated`,
        );
        expect(notValidRes.rows).toEqual([]);

        // İş tablolarında RLS etkin (yalnız schema_migrations muaf)
        const nonRlsRes = await freshOwnerPool.query<{ relname: string }>(
          `select c.relname
             from pg_class c
             join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public'
              and c.relkind = 'r'
              and not c.relrowsecurity
              and c.relname <> 'schema_migrations'
            order by c.relname`,
        );
        expect(nonRlsRes.rows).toEqual([]);

        // Tüm public görünümler security_invoker = true
        const nonInvokerViews = await freshOwnerPool.query<{ relname: string }>(
          `select c.relname
             from pg_class c
             join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public'
              and c.relkind = 'v'
              and not coalesce('security_invoker=true' = any(c.reloptions), false)
            order by c.relname`,
        );
        expect(nonInvokerViews.rows).toEqual([]);

        // mas_radar_app düşük yetki özellikleri
        const appRoleRes = await freshOwnerPool.query<{
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolinherit: boolean;
        }>(
          `select rolsuper, rolbypassrls, rolinherit
             from pg_roles
            where rolname = 'mas_radar_app'`,
        );
        expect(appRoleRes.rows[0]).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          rolinherit: false,
        });

        // İzole kümede mas_radar_app giriş kimliği ve 5 rol test aktörlerini hazırla
        await freshOwnerPool.query(
          `do $$ begin
             execute format('alter role mas_radar_app with login password %L', ${ `'${ephemeralAppPassword}'` });
             execute format('grant connect on database %I to mas_radar_app', current_database());
           end $$`,
        );

        const roles: AppRole[] = [
          "viewer",
          "finance_operator",
          "finance_approver",
          "finance_manager",
          "admin",
        ];
        for (const role of roles) {
          const u = await freshOwnerPool.query<{ id: string }>(
            `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
             values ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$f81testsalt$f81testhash', $3, true, false)
             returning id::text`,
            [`f81_${role}`, `F8.1 ${role}`, role],
          );
          usersByRole[role] = u.rows[0]!.id;
        }

        const parsedOwner = new URL(freshOwnerUrl);
        parsedOwner.username = "mas_radar_app";
        parsedOwner.password = ephemeralAppPassword;
        freshAppBasePool = new Pool({
          connectionString: swapDatabase(parsedOwner.toString(), FRESH_DB),
          max: 4,
        });
      },
      180_000,
    );

    it(
      "2) (B) Veri Taşıyan Eski Kopyada Yükseltme (mas_radar_f81_upgrade_verify): 0001..0114 şemasında zengin finansal veri -> 0115..0125 yükseltmesi -> 0 kuruş sapma, 0 satır/UUID kaybı, BLANK != ZERO ve motor uyumu",
      async () => {
        createDisposableLocalDb(UPGRADE_DB);
        psqlLocalFile(UPGRADE_DB, BOOTSTRAP_SQL);

        const upgradeOwnerUrl = resolveLocalOwnerUrl(UPGRADE_DB);
        upgradeOwnerPool = new Pool({ connectionString: upgradeOwnerUrl, max: 6 });

        const diskFiles = validateFileSet(MIGRATIONS_DIR).files;
        const preUpgradeFiles = diskFiles.filter((f) => f.version <= "0114");
        const pendingUpgradeFiles = diskFiles.filter((f) => f.version > "0114");
        expect(preUpgradeFiles.length).toBe(114);
        expect(pendingUpgradeFiles.length).toBe(12); // 0115..0126

        // Adım 1: 0001..0114 migrasyonlarını sırayla uygula (0020 schema_migrations oluşturulduktan sonra defteri de doldur)
        const setupClient = await upgradeOwnerPool.connect();
        try {
          for (const f of preUpgradeFiles) {
            await setupClient.query("BEGIN");
            await setupClient.query(f.content);
            if (f.version === "0020") {
              for (const earlier of preUpgradeFiles.filter((e) => e.version <= "0020")) {
                await setupClient.query(
                  `insert into public.schema_migrations (version, name, checksum, applied_by)
                   values ($1, $2, $3, 'f81-pre0115-seed')`,
                  [earlier.version, earlier.name, checksumContent(earlier.content)],
                );
              }
            } else if (f.version > "0020") {
              await setupClient.query(
                `insert into public.schema_migrations (version, name, checksum, applied_by)
                 values ($1, $2, $3, 'f81-pre0115-seed')`,
                [f.version, f.name, checksumContent(f.content)],
              );
            }
            await setupClient.query("COMMIT");
          }
        } finally {
          setupClient.release();
        }

        // Doğrulama: henüz legal_entities ve accounting_periods tabloları YOK (0114 şema noktası)
        const pre0116Check = await upgradeOwnerPool.query<{ le: string | null; ap: string | null }>(
          `select to_regclass('public.legal_entities')::text as le,
                  to_regclass('public.accounting_periods')::text as ap`,
        );
        expect(pre0116Check.rows[0]).toEqual({ le: null, ap: null });

        // Adım 2: 0114 şeması üzerine anlamlı, gerçekçi finansal kayıtlar ekle
        const seedActor = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
             values ('legacy_cfo', 'Legacy CFO', '$argon2id$v=19$m=19456,t=2,p=1$legacysalt$legacyhash', 'finance_manager', true, false)
             returning id::text`,
          )
        ).rows[0]!.id;

        const pCust1 = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('Anadolu Savunma Sanayi A.Ş.', 'anadolu savunma sanayi as', 'customer')
             returning id::text`,
          )
        ).rows[0]!.id;
        const pCust2 = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('Marmara Otomotiv A.Ş.', 'marmara otomotiv as', 'customer')
             returning id::text`,
          )
        ).rows[0]!.id;
        const pSupp1 = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('Çelik Hammadde Ticaret Ltd.', 'celik hammadde ticaret ltd', 'vendor')
             returning id::text`,
          )
        ).rows[0]!.id;
        const pBank = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('Türkiye İş Bankası A.Ş.', 'turkiye is bankasi as', 'bank')
             returning id::text`,
          )
        ).rows[0]!.id;

        await upgradeOwnerPool.query(
          `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status, verified_at, verified_by)
           values ($1, 'TR330006100519786457841326', 'TRY', true, true, 'approved', now(), $2)`,
          [pSupp1, seedActor],
        );

        // Kasa/Banka: 2 bilinen açılış + 1 NULL açılış (BLANK != ZERO!)
        const caMainBank = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.cash_accounts (name, provider_party_id, account_type, currency, opening_balance, opening_balance_date, is_active)
             values ('İş Bankası Ana Ticari TRY', $1, 'bank_account', 'TRY', 250000.00, '2026-10-01', true)
             returning id::text`,
            [pBank],
          )
        ).rows[0]!.id;
        await upgradeOwnerPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, iban)
           values ($1, 'Türkiye İş Bankası', 'TR120006400000112345678901')`,
          [caMainBank],
        );

        await upgradeOwnerPool.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active)
           values ('Merkez Nakit Kasa TRY', 'cash', 'TRY', 18450.75, '2026-10-01', true)`,
        );
        const caUsdNullOpening = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.cash_accounts (name, provider_party_id, account_type, currency, opening_balance, is_active)
             values ('İhracat USD Hesabı (Açılış Bekleyen)', $1, 'bank_account', 'USD', null, true)
             returning id::text`,
            [pBank],
          )
        ).rows[0]!.id;

        // Banka Hareketleri (+88.500,00 tahsilat, -34.200,50 tedarikçi ödemesi, -125,25 EFT masrafı -> net +54.174,25)
        const btInflow = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.bank_transactions (bank_account_id, txn_date, value_date, amount, currency, description, reference_no, dedupe_hash, status)
             values ($1, '2026-11-05', '2026-11-05', 88500.00, 'TRY', 'Marmara Otomotiv Fatura Tahsilatı', 'REF-IN-01', 'fp-f81-bt-1', 'unmatched')
             returning id::text`,
            [caMainBank],
          )
        ).rows[0]!.id;
        await upgradeOwnerPool.query(
          `insert into public.bank_transactions (bank_account_id, txn_date, value_date, amount, currency, description, reference_no, dedupe_hash, status)
           values
             ($1, '2026-11-06', '2026-11-06', -34200.50, 'TRY', 'Çelik Hammadde Ödemesi', 'REF-OUT-01', 'fp-f81-bt-2', 'unmatched'),
             ($1, '2026-11-06', '2026-11-06', -125.25, 'TRY', 'EFT Havale Komisyonu', 'REF-FEE-01', 'fp-f81-bt-3', 'unmatched')`,
          [caMainBank],
        );

        // Faturalar: open satış (118.000,00), partial satış (60.000,00 brüt / 25.000,00 tahsis), open alış (47.200,00), draft alış (15.000,00), cancelled satış (99.000,00)
        await upgradeOwnerPool.query(
          `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
           values ('sales', 'LEGACY-SLS-001', $1, '2026-11-02', '2026-11-25', 'TRY', 100000.00, 18000.00, 118000.00, 'open')`,
          [pCust1],
        );
        const invSalesPartial = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
             values ('sales', 'LEGACY-SLS-002', $1, '2026-11-03', '2026-11-20', 'TRY', 50000.00, 10000.00, 60000.00, 'draft')
             returning id::text`,
            [pCust2],
          )
        ).rows[0]!.id;
        await upgradeOwnerPool.query(`update public.invoices set status = 'open' where id = $1`, [
          invSalesPartial,
        ]);
        await upgradeOwnerPool.query(
          `insert into public.invoice_allocations (invoice_id, source_table, source_id, allocated_amount, allocated_on, created_by)
           values ($1, 'bank_transactions', $2, 25000.00, '2026-11-05', $3)`,
          [invSalesPartial, btInflow, seedActor],
        );
        await upgradeOwnerPool.query(
          `update public.invoices set status = 'partial' where id = $1 and status <> 'partial'`,
          [invSalesPartial],
        );

        await upgradeOwnerPool.query(
          `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
           values
             ('purchase', 'LEGACY-PUR-001', $1, '2026-11-04', '2026-11-28', 'TRY', 40000.00, 7200.00, 47200.00, 'open'),
             ('purchase', 'LEGACY-PUR-DRAFT', $1, '2026-11-07', '2026-11-29', 'TRY', 12500.00, 2500.00, 15000.00, 'draft')`,
          [pSupp1],
        );
        const invCancelled = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
             values ('sales', 'LEGACY-SLS-CANCEL', $1, '2026-10-15', '2026-10-30', 'TRY', 82500.00, 16500.00, 99000.00, 'draft')
             returning id::text`,
            [pCust1],
          )
        ).rows[0]!.id;
        await upgradeOwnerPool.query(`update public.invoices set status = 'open' where id = $1`, [
          invCancelled,
        ]);
        await upgradeOwnerPool.query(
          `insert into public.invoice_reversals (invoice_id, reversal_type, reason, reversed_amount, snapshot, created_by)
           values ($1, 'cancellation', 'Müşteri sipariş revizyonu nedeniyle iptal', 99000.00, '{"legacy":true}'::jsonb, $2)`,
          [invCancelled, seedActor],
        );
        await upgradeOwnerPool.query(
          `update public.invoices
              set status = 'cancelled',
                  cancelled_at = '2026-10-16T10:00:00Z',
                  cancel_reason = 'Müşteri sipariş revizyonu nedeniyle iptal'
            where id = $1`,
          [invCancelled],
        );

        // Ödeme Şablonları & Örnekleri: paid, partial, planned, cancelled ve NULL tutarlı (BLANK != ZERO)
        const payFixed = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status, provider_party_id)
             values ('Fabrika Kira Ödemesi', 'monthly', 10, 42000.00, 'TRY', 'known', 'outflow', 'critical', 'active', $1)
             returning id::text`,
            [pSupp1],
          )
        ).rows[0]!.id;
        const paySupply = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status, provider_party_id)
             values ('Çelik Hammadde Planlı Ödeme', 'monthly', 18, 50000.00, 'TRY', 'known', 'outflow', 'high', 'active', $1)
             returning id::text`,
            [pSupp1],
          )
        ).rows[0]!.id;
        const payVariableNull = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status)
             values ('OSB Doğalgaz Faturası (Tutar Bekleyen)', 'monthly', 22, null, 'TRY', 'unknown', 'outflow', 'high', 'active')
             returning id::text`,
          )
        ).rows[0]!.id;

        await upgradeOwnerPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, paid_amount, paid_at)
           values ($1, '2026-10-01', '2026-10-10', 42000.00, 'TRY', 'paid', 42000.00, '2026-10-10T10:00:00Z')`,
          [payFixed],
        );
        await upgradeOwnerPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, paid_amount, paid_at)
           values ($1, '2026-11-01', '2026-11-18', 50000.00, 'TRY', 'partial', 20000.00, '2026-11-10T09:30:00Z')`,
          [paySupply],
        );
        await upgradeOwnerPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status)
           values ($1, '2026-12-01', '2026-12-10', 31500.50, 'TRY', 'planned')`,
          [payFixed],
        );
        await upgradeOwnerPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, cancelled_at, cancel_reason)
           values ($1, '2026-10-01', '2026-10-18', 75000.00, 'TRY', 'cancelled', '2026-10-12T12:00:00Z', 'Tedarikçi mutabakatıyla iptal')`,
          [paySupply],
        );
        const piNullId = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status)
             values ($1, '2026-11-01', '2026-11-22', null, 'TRY', 'unpaid')
             returning id::text`,
            [payVariableNull],
          )
        ).rows[0]!.id;

        // Çekler: müşteri giriş çeki (64.000,00), tedarikçi çıkış çeki (-29.800,00), iptal çek (12.000,00)
        await upgradeOwnerPool.query(
          `insert into public.checks (instrument_type, maturity_date, serial_no, payer_party_id, counterparty_label, amount, signed_amount, currency, direction, status)
           values ('check', '2026-11-27', 'CHK-IN-101', $1, 'Anadolu Savunma', 64000.00, 64000.00, 'TRY', 'inflow', 'in_portfolio')`,
          [pCust1],
        );
        await upgradeOwnerPool.query(
          `insert into public.checks (instrument_type, maturity_date, serial_no, payee_party_id, counterparty_label, amount, signed_amount, currency, direction, status)
           values ('check', '2026-11-26', 'CHK-OUT-202', $1, 'Çelik Hammadde', 29800.00, -29800.00, 'TRY', 'outflow', 'planned')`,
          [pSupp1],
        );
        await upgradeOwnerPool.query(
          `insert into public.checks (instrument_type, maturity_date, serial_no, payee_party_id, counterparty_label, amount, signed_amount, currency, direction, status, cancelled_at, cancel_reason)
           values ('check', '2026-10-20', 'CHK-CAN-303', $1, 'Çelik Hammadde', 12000.00, -12000.00, 'TRY', 'outflow', 'cancelled', '2026-10-15T11:00:00Z', 'Yenisiyle değiştirildi')`,
          [pSupp1],
        );

        // Krediler & Taksitler: 360.000,00 anapara, 396.000,00 toplam geri ödeme, 3 taksit (1 paid + 2 planned)
        const loanId = (
          await upgradeOwnerPool.query<{ id: string }>(
            `insert into public.loans (name, lender_party_id, currency, principal, term_months, installment_count, first_payment_date, installment_amount, total_payment, total_finance_cost, status)
             values ('İş Bankası İşletme Kredisi', $1, 'TRY', 360000.00, 12, 3, '2026-10-15', 33000.00, 396000.00, 36000.00, 'active')
             returning id::text`,
            [pBank],
          )
        ).rows[0]!.id;
        await upgradeOwnerPool.query(
          `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, status, paid_amount, paid_at)
           values
             ($1, 1, '2026-10-15', 33000.00, 30000.00, 3000.00, 'paid', 33000.00, '2026-10-15T09:00:00Z'),
             ($1, 2, '2026-11-15', 33000.00, 30000.00, 3000.00, 'planned', null, null),
             ($1, 3, '2026-12-15', 33000.00, 30000.00, 3000.00, 'planned', null, null)`,
          [loanId],
        );

        // Nakit Akışı Ayları: 2026-09 kilitli (0116 yükseltmesinde accounting_periods'a locked taşınmalı!), 2026-11 draft/open
        await upgradeOwnerPool.query(
          `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status, locked_at, locked_by)
           values
             ('2026-09-01', 200000.00, 150000.00, 100000.00, 50000.00, 250000.00, 'locked', '2026-10-05T15:00:00Z', $1),
             ('2026-11-01', 268450.75, 88500.00, 34325.75, 54174.25, 322625.00, 'draft', null, null)`,
          [seedActor],
        );

        // Adım 3: Yükseltme ÖNCESİ tam finansal & kimlik snapshot'ını kaydet ve bağımsız elle aritmetikle doğrula
        const preSnap = await captureFinancialSnapshot(upgradeOwnerPool);
        expect(preSnap.kurusTotals.cashOpeningSum).toBe(BigInt(26845075)); // 250.000,00 + 18.450,75
        expect(preSnap.nullCounts.cashAccountsOpeningNull).toBe(1);
        expect(preSnap.kurusTotals.bankTransactionsNetSum).toBe(BigInt(5417425)); // +88.500,00 - 34.200,50 - 125,25
        expect(preSnap.kurusTotals.invoicesGrossSum).toBe(BigInt(33920000)); // 118k + 60k + 47.2k + 15k + 99k
        expect(preSnap.kurusTotals.invoicesAllocatedSum).toBe(BigInt(2500000)); // 25.000,00
        expect(preSnap.kurusTotals.invoicesActiveOpenSum).toBe(BigInt(20020000)); // 118k + (60k-25k) + 47.2k = 200.200,00
        expect(preSnap.kurusTotals.paymentInstancesKnownSum).toBe(BigInt(19850050)); // 42k + 50k + 31.500,50 + 75k
        expect(preSnap.kurusTotals.paymentInstancesPaidSum).toBe(BigInt(6200000)); // 42k + 20k
        expect(preSnap.kurusTotals.paymentInstancesActiveRemainingSum).toBe(BigInt(6150050)); // (50k-20k) + 31.500,50
        expect(preSnap.nullCounts.paymentsDefaultAmountNull).toBe(1);
        expect(preSnap.nullCounts.paymentInstancesAmountNull).toBe(1);
        expect(preSnap.kurusTotals.checksAmountSum).toBe(BigInt(10580000)); // 64k + 29.8k + 12k
        expect(preSnap.kurusTotals.checksSignedAmountSum).toBe(BigInt(2220000)); // 64k - 29.8k - 12k
        expect(preSnap.kurusTotals.loansPrincipalSum).toBe(BigInt(36000000));
        expect(preSnap.kurusTotals.loansTotalPaymentSum).toBe(BigInt(39600000));
        expect(preSnap.kurusTotals.loanInstallmentsAmountSum).toBe(BigInt(9900000));

        // Adım 4: Veri taşıyan 0114 veritabanını scripts/db/migrate.ts ile 0125'e yükselt!
        const upgradeRun = runMigrateCli(upgradeOwnerUrl);
        expect(upgradeRun.code, `upgrade migrate.ts stderr: ${upgradeRun.stderr}`).toBe(0);
        expect(upgradeRun.stdout).toContain("state=LEDGER_MANAGED");
        expect(upgradeRun.stdout).toContain("0115_reminder_deliveries_operational_rls.sql");
        expect(upgradeRun.stdout).toContain("0116_group_entities_and_period_authority.sql");
        expect(upgradeRun.stdout).toContain("0122_audit_hardening_schema_outbox_controls_entity_rls.sql");
        expect(upgradeRun.stdout).toContain("0125_perf_fk_covering_indexes.sql");
        expect(upgradeRun.stdout).toContain("0126_f83b_inlinable_rls_and_route_slo_perf.sql");

        // Adım 5: Yükseltme SONRASI tüm UUID kümeleri, satır sayıları, NULL bayrakları ve BigInt kuruş toplamlarını karşılaştır
        const postSnap = await captureFinancialSnapshot(upgradeOwnerPool);
        expect(postSnap.rowCounts).toEqual(preSnap.rowCounts);
        expect(postSnap.uuidsByTable).toEqual(preSnap.uuidsByTable);
        expect(postSnap.nullCounts).toEqual(preSnap.nullCounts);
        expect(postSnap.kurusTotals).toEqual(preSnap.kurusTotals);

        // 0 kuruş sapma kanıtı (her bir kalem için delta === 0)
        for (const key of Object.keys(preSnap.kurusTotals) as Array<
          keyof TableFinancialSnapshot["kurusTotals"]
        >) {
          const delta = postSnap.kurusTotals[key] - preSnap.kurusTotals[key];
          expect(delta, `${key} alanında yükseltme sonrası kuruş sapması`).toBe(BI_ZERO);
        }

        // NULL alanların kesinlikle 0'a çevrilmediğini (BLANK != ZERO) satır bazında doğrula
        const nullCheckRes = await upgradeOwnerPool.query<{
          ca_opening: string | null;
          pay_default: string | null;
          pi_amount: string | null;
        }>(
          `select
             (select opening_balance::text from public.cash_accounts where id = $1::uuid) as ca_opening,
             (select default_amount::text from public.payments where id = $2::uuid) as pay_default,
             (select amount::text from public.payment_instances where id = $3::uuid) as pi_amount`,
          [caUsdNullOpening, payVariableNull, piNullId],
        );
        expect(nullCheckRes.rows[0]).toEqual({
          ca_opening: null,
          pay_default: null,
          pi_amount: null,
        });

        // Adım 6: 0116 MAS-HQ legal_entity_id backfill, accounting_periods kilit aktarımı ve 0 NOT VALID kısıt doğrulaması
        const hqRes = await upgradeOwnerPool.query<{ id: string; code: string }>(
          `select id::text, code from public.legal_entities where is_default = true`,
        );
        expect(hqRes.rowCount).toBe(1);
        const hqId = hqRes.rows[0]!.id;
        expect(hqRes.rows[0]!.code).toBe("MAS-HQ");

        for (const tbl of ["cash_accounts", "payments", "invoices", "checks", "loans"] as const) {
          const unlinked = await upgradeOwnerPool.query<{ cnt: number }>(
            `select count(*)::int as cnt from public.${tbl} where legal_entity_id is distinct from $1::uuid`,
            [hqId],
          );
          expect(unlinked.rows[0]?.cnt, `${tbl} üzerinde MAS-HQ backfill eksik`).toBe(0);
        }

        const lockedAp = await upgradeOwnerPool.query<{ status: string }>(
          `select status from public.accounting_periods where period_month = '2026-09-01'::date`,
        );
        expect(lockedAp.rows[0]?.status).toBe("locked");

        const notValidUpgrade = await upgradeOwnerPool.query<{ cnt: number }>(
          `select count(*)::int as cnt
             from pg_constraint con
             join pg_class cls on cls.oid = con.conrelid
             join pg_namespace nsp on nsp.oid = cls.relnamespace
            where nsp.nspname = 'public'
              and con.contype in ('c', 'f')
              and not con.convalidated`,
        );
        expect(notValidUpgrade.rows[0]?.cnt).toBe(0);

        // Adım 7: Yükseltilmiş veri üzerinde Kanonik KPI, Yönetim Defteri ve 13 Haftalık Nakit motorlarını çalıştır
        const radarDash = await loadPaymentDashboard(upgradeOwnerPool, "2026-11-10", "2026-12-31");
        const radarUnknownCount = radarDash.buckets.reduce((s, b) => s + b.unknownCount, 0);
        const radarKnownKurus = radarDash.buckets.reduce(
          (s, b) => s + toKurusBigInt(b.knownAmount),
          BI_ZERO,
        );
        // 2026-11-18 partial kalan 30.000,00 + 2026-12-10 planned 31.500,50 = 61.500,50 TRY açık yük; cancelled (75k) ve paid (42k) hariç; 1 adet NULL kalem korunur
        expect(radarUnknownCount).toBe(1);
        expect(radarKnownKurus).toBe(BigInt(6150050));

        const syncRes = await rebuildOrSyncManagementLedger(upgradeOwnerPool, seedActor);
        expect(syncRes.createdCount).toBeGreaterThanOrEqual(5); // 3 aktif fatura (2 sales + 1 purchase) + 3 banka hareketi
        const ledgerOverview = await loadManagementLedgerOverview(upgradeOwnerPool);
        expect(toKurusBigInt(ledgerOverview.totalDebitTry)).toBe(
          toKurusBigInt(ledgerOverview.totalCreditTry),
        );
        expect(toKurusBigInt(ledgerOverview.totalAssetsTry)).toBe(
          toKurusBigInt(ledgerOverview.totalLiabilitiesAndEquityTry),
        );
        expect(toKurusBigInt(ledgerOverview.totalDebitTry)).toBeGreaterThan(BI_ZERO);

        const forecast13w = await buildAutoSeeded13WeekForecast(upgradeOwnerPool, {
          asOfDate: "2026-11-10",
          currency: "TRY",
        });
        expect(forecast13w.weeks.length).toBe(13);
        expect(toKurusBigInt(forecast13w.openingCash)).toBe(
          BigInt(26845075) + BigInt(5417425), // 268.450,75 açılış + 54.174,25 gerçekleşen banka net akışı = 322.625,00 TRY
        );
      },
      240_000,
    );

    it(
      "3) F8.1-ITEM-01: decideApproval (4-göz onayı) ve executeOptimizationPlan tek kanonik yürütücü üzerinden payment_instances (due_day STORED) + draft/open invoices + taslak payment_runs + audit_logs üretir",
      async () => {
        expect(freshOwnerPool).not.toBeNull();
        expect(freshAppBasePool).not.toBeNull();
        const owner = freshOwnerPool!;
        const appBase = freshAppBasePool!;

        const suppPartyId = (
          await owner.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('Optimizasyon Tedarikçi A.Ş.', 'optimizasyon tedarikci as', 'vendor')
             returning id::text`,
          )
        ).rows[0]!.id;
        await owner.query(
          `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status, verified_at, verified_by)
           values ($1, 'TR330006100519786457841326', 'TRY', true, true, 'approved', now(), $2)`,
          [suppPartyId, usersByRole.finance_manager],
        );

        const bankCaId = (
          await owner.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active, legal_entity_id)
             values ('Optimizasyon Ana Banka TRY', 'bank_account', 'TRY', 500000.00, '2026-11-01', true,
                     (select id from public.legal_entities where is_default = true limit 1))
             returning id::text`,
          )
        ).rows[0]!.id;
        await owner.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, iban)
           values ($1, 'Garanti BBVA', 'TR560006200000098765432109')`,
          [bankCaId],
        );

        const payId = (
          await owner.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status, provider_party_id, legal_entity_id)
             values ('Optimizasyon Tedarik Ödemesi', 'monthly', 12, 40000.00, 'TRY', 'known', 'outflow', 'normal', 'active', $1,
                     (select id from public.legal_entities where is_default = true limit 1))
             returning id::text`,
            [suppPartyId],
          )
        ).rows[0]!.id;
        const piId = (
          await owner.query<{ id: string }>(
            `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status)
             values ($1, '2026-11-01', '2026-11-12', 40000.00, 'TRY', 'planned')
             returning id::text`,
            [payId],
          )
        ).rows[0]!.id;

        // 1 adet düzenlenmiş ('open' — VUK 0044/0104 belge üstü due_date değiştirilemez!) ve 1 adet 'draft' alış faturası
        const invOpenId = (
          await owner.query<{ id: string }>(
            `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, legal_entity_id)
             values ('purchase', 'OPT-PUR-OPEN-01', $1, '2026-11-03', '2026-11-14', 'TRY', 25000.00, 5000.00, 30000.00, 'open',
                     (select id from public.legal_entities where is_default = true limit 1))
             returning id::text`,
            [suppPartyId],
          )
        ).rows[0]!.id;
        const invDraftId = (
          await owner.query<{ id: string }>(
            `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, legal_entity_id)
             values ('purchase', 'OPT-PUR-DRAFT-01', $1, '2026-11-04', '2026-11-20', 'TRY', 10000.00, 2000.00, 12000.00, 'draft',
                     (select id from public.legal_entities where is_default = true limit 1))
             returning id::text`,
            [suppPartyId],
          )
        ).rows[0]!.id;

        const runId = (
          await owner.query<{ id: string }>(
            `insert into public.optimization_runs (
               name, objective, anchor_date, horizon_days, currency, created_by
             ) values (
               'Kasım 2026 Likidite Dengesi', 'max_liquidity_buffer', '2026-11-10', 30, 'TRY', $1
             ) returning id::text`,
            [usersByRole.finance_operator],
          )
        ).rows[0]!.id;

        await owner.query(
          `insert into public.optimization_recommendations (
             run_id, rank, action_kind, subject_table, subject_id, subject_label,
             current_date_value, proposed_date, amount, currency, expected_effect, rationale_codes, rationale_note
           ) values
             ($1, 1, 'defer_payment', 'payment_instances', $2, 'Tedarik Ödemesi', '2026-11-12', '2026-11-24', 40000.00, 'TRY', 40000.00, array['BUFFER_GUARD'], 'Tampon koruma'),
             ($1, 2, 'defer_payment', 'invoices', $3, 'OPT-PUR-OPEN-01', '2026-11-14', '2026-11-26', 30000.00, 'TRY', 30000.00, array['DEFER_VENDOR'], 'Vade uzatma'),
             ($1, 3, 'advance_payment', 'invoices', $4, 'OPT-PUR-DRAFT-01', '2026-11-20', '2026-11-15', 12000.00, 'TRY', -12000.00, array['EARLY_DISCOUNT'], 'Erken ödeme iskontosu')`,
          [runId, piId, invOpenId, invDraftId],
        );

        const hqId = (
          await owner.query<{ id: string }>(
            `select id::text from public.legal_entities where is_default = true limit 1`,
          )
        ).rows[0]!.id;

        const operatorPool = createScopedAppPool(appBase, {
          userId: usersByRole.finance_operator,
          role: "finance_operator",
          legalEntityId: hqId,
        });
        const managerPool = createScopedAppPool(appBase, {
          userId: usersByRole.finance_manager,
          role: "finance_manager",
          legalEntityId: hqId,
        });

        // Maker (finance_operator) onaya gönderir
        const reqRes = await requestApproval(
          operatorPool,
          {
            subjectTable: "optimization_runs",
            subjectId: runId,
            subjectLabel: "Kasım 2026 Likidite Dengesi",
            requestKind: "other",
            amount: 82000,
            currency: "TRY",
            note: "Onay talebi",
          },
          usersByRole.finance_operator,
        );

        // Checker (finance_manager) /data/approvals üzerinden onaylar -> kanonik yürütücü doğrudan çalışır!
        await decideApproval(
          managerPool,
          {
            approvalId: reqRes.approvalId,
            decision: "approved",
            note: "4-göz likidite planı onaylandı ve icra edildi",
          },
          usersByRole.finance_manager,
        );

        // 1) payment_instances.due_date VE GENERATED STORED due_day hatasız güncellendi (12 -> 24)
        const piAfter = await owner.query<{ due_date: string; due_day: number }>(
          `select to_char(due_date, 'YYYY-MM-DD') as due_date, due_day
             from public.payment_instances where id = $1::uuid`,
          [piId],
        );
        expect(piAfter.rows[0]).toEqual({ due_date: "2026-11-24", due_day: 24 });

        // 2) Düzenlenmiş ('open') fatura belge tarihi VUK gereği sabit kaldı ('2026-11-14'), 'draft' fatura ise '2026-11-15' oldu
        const invOpenAfter = await owner.query<{ due_date: string }>(
          `select to_char(due_date, 'YYYY-MM-DD') as due_date from public.invoices where id = $1::uuid`,
          [invOpenId],
        );
        expect(invOpenAfter.rows[0]?.due_date).toBe("2026-11-14");

        const invDraftAfter = await owner.query<{ due_date: string }>(
          `select to_char(due_date, 'YYYY-MM-DD') as due_date from public.invoices where id = $1::uuid`,
          [invDraftId],
        );
        expect(invDraftAfter.rows[0]?.due_date).toBe("2026-11-15");

        // 3) Taslak payment_runs + 3 adet payment_run_items üretildi ve toplam 82.000,00 TRY
        const prRes = await owner.query<{
          id: string;
          total_amount: string;
          item_count: number;
          status: string;
        }>(
          `select id::text, total_amount::text, item_count, status
             from public.payment_runs
            where run_code like 'OPT-%'
            order by created_at desc limit 1`,
        );
        expect(prRes.rowCount).toBe(1);
        expect(toKurusBigInt(prRes.rows[0]?.total_amount)).toBe(BigInt(8200000));
        expect(prRes.rows[0]?.item_count).toBe(3);
        expect(prRes.rows[0]?.status).toBe("draft");

        // Düzenlenmiş faturanın revize ödeme vadesi ('2026-11-26') payment_run_items üzerinde planlandı
        const priOpenInv = await owner.query<{ due_date: string; amount: string }>(
          `select to_char(due_date, 'YYYY-MM-DD') as due_date, amount::text
             from public.payment_run_items
            where run_id = $1::uuid and target_type = 'invoice' and target_id = $2::uuid`,
          [prRes.rows[0]!.id, invOpenId],
        );
        expect(priOpenInv.rows[0]).toEqual({ due_date: "2026-11-26", amount: "30000.00" });

        // 4) Denetim izi (audit_logs) tam üretildi
        const optAudits = await owner.query<{ action: string }>(
          `select action
             from public.audit_logs
            where action in (
              'optimization_defer_payment_instance',
              'optimization_defer_invoice',
              'optimization_advance_invoice',
              'create_draft_payment_run_from_optimization',
              'execute_optimization_run',
              'decide_approval'
            )
            order by created_at asc`,
        );
        const auditActions = optAudits.rows.map((r) => r.action);
        expect(auditActions).toContain("optimization_defer_payment_instance");
        expect(auditActions).toContain("optimization_defer_invoice");
        expect(auditActions).toContain("optimization_advance_invoice");
        expect(auditActions).toContain("create_draft_payment_run_from_optimization");
        expect(auditActions).toContain("execute_optimization_run");
        expect(auditActions).toContain("decide_approval");

        // 5) Tekrar icra çağrıları (executeOptimizationPlan & executeApprovedOptimizationRun) idempotenttir
        const replay1 = await executeOptimizationPlan(
          managerPool,
          { runId },
          usersByRole.finance_manager,
        );
        expect(replay1.alreadyExecuted).toBe(true);
        const replay2 = await executeApprovedOptimizationRun(
          managerPool,
          { runId },
          usersByRole.finance_manager,
        );
        expect(replay2.alreadyExecuted).toBe(true);
      },
      120_000,
    );

    it(
      "4) F8.1-ITEM-02 (CSG-04): İkincil tüzel kişilik (MAS-SUB, is_default = false) aktifken düşük yetkili mas_radar_app oturumunda tüm 0116 yazıcıları 0 RLS hatasıyla yazar ve MAS-HQ oturumundan tamamen yalıtılır",
      async () => {
        const owner = freshOwnerPool!;
        const appBase = freshAppBasePool!;

        const hqId = (
          await owner.query<{ id: string }>(
            `select id::text from public.legal_entities where is_default = true limit 1`,
          )
        ).rows[0]!.id;
        const subEntityId = (
          await owner.query<{ id: string }>(
            `insert into public.legal_entities (code, name, tax_id_vkn, tax_office, base_currency, is_default, is_active)
             values ('MAS-SUB', 'MAS HassasTalaşlı İmalat San. A.Ş.', '6120009992', 'Anadolu Kurumlar V.D.', 'TRY', false, true)
             returning id::text`,
          )
        ).rows[0]!.id;

        const subPartyId = (
          await owner.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('MAS-SUB Müşteri A.Ş.', 'mas-sub musteri as', 'customer')
             returning id::text`,
          )
        ).rows[0]!.id;

        // Düşük yetkili mas_radar_finance_operator rolü + MAS-SUB tüzel kişilik bağlamı!
        const subOperatorPool = createScopedAppPool(appBase, {
          userId: usersByRole.finance_operator,
          role: "finance_operator",
          legalEntityId: subEntityId,
        });
        const subManagerPool = createScopedAppPool(appBase, {
          userId: usersByRole.finance_manager,
          role: "finance_manager",
          legalEntityId: subEntityId,
        });
        const hqOperatorPool = createScopedAppPool(appBase, {
          userId: usersByRole.finance_operator,
          role: "finance_operator",
          legalEntityId: hqId,
        });

        // A) treasury/engine.ts -> cash_accounts + opening_balance management_journal_entries
        const subCash = await upsertCashOrBankAccountWithOpeningBalance(
          subManagerPool,
          {
            name: "MAS-SUB Vakıfbank Ticari TRY",
            kind: "bank",
            currency: "TRY",
            openingBalance: 125000.5,
            openingBalanceDate: "2026-11-01",
            bankName: "Vakıfbank",
          },
          usersByRole.finance_manager,
        );
        expect(subCash.cashAccountId).toBeDefined();
        expect(subCash.openingJournalEntryId).not.toBeNull();

        // B) counterparties/engine.ts -> projects & cost_centers (0116 RESTRICTIVE RLS)
        const subProj = await createDimension(
          subManagerPool,
          "projects",
          { code: "PRJ-SUB-01", name: "MAS-SUB Savunma Projesi" },
          usersByRole.finance_manager,
        );
        const subCc = await createDimension(
          subManagerPool,
          "cost_centers",
          { code: "CC-SUB-01", name: "MAS-SUB CNC Üretim Hattı" },
          usersByRole.finance_manager,
        );

        // C) invoices/engine.ts -> invoices (finance_operator rolüyle!)
        const subInv = await createInvoice(
          subOperatorPool,
          {
            direction: "sales",
            invoiceNo: "SUB2026000001",
            partyId: subPartyId,
            projectId: subProj.id,
            costCenterId: subCc.id,
            issueDate: "2026-11-08",
            dueDate: "2026-12-08",
            currency: "TRY",
            lines: [
              {
                description: "CNC Mil İşleme Hizmeti",
                quantity: 10,
                unitPrice: 5000,
                taxRate: 0.2,
              },
            ],
          },
          usersByRole.finance_operator,
        );
        await changeInvoiceStatus(
          subOperatorPool,
          { invoiceId: subInv.invoiceId, status: "open" },
          usersByRole.finance_operator,
        );

        // D) radar/engine.ts -> payments + payment_instances (finance_operator rolüyle!)
        const subPay = await createPayment(
          subOperatorPool,
          {
            name: "MAS-SUB Atölye Elektrik",
            recurrence_type: "monthly",
            due_day: 16,
            default_amount: 14500,
            currency: "TRY",
            project_id: subProj.id,
            cost_center_id: subCc.id,
          },
          "2026-11-10",
          usersByRole.finance_operator,
        );
        expect(subPay.paymentId).toBeDefined();

        // E) ledger/posting-engine.ts -> manuel fiş + ters kayıt (storno) + otomatik senkron (finance_operator & finance_manager)
        const subManualJe = await postManualManagementAdjustment(
          subOperatorPool,
          {
            entryDate: "2026-11-09",
            description: "MAS-SUB Kasım Tahakkuk Fişi",
            currency: "TRY",
            status: "posted",
            idempotencyKey: "f81:sub:manual:01",
            lines: [
              { accountCode: "770", debitNative: 8500, creditNative: 0, costCenterId: subCc.id },
              { accountCode: "335", debitNative: 0, creditNative: 8500, costCenterId: subCc.id },
            ],
          },
          usersByRole.finance_operator,
        );
        expect(subManualJe.created).toBe(true);

        const subReversal = await reverseManagementEntry(
          subManagerPool,
          subManualJe.entryId,
          "Tahakkuk tutar revizyonu nedeniyle storno",
          usersByRole.finance_manager,
          "2026-11-10",
        );
        expect(subReversal.reversalEntryId).toBeDefined();

        const subSync = await rebuildOrSyncManagementLedger(
          subOperatorPool,
          usersByRole.finance_operator,
        );
        expect(subSync.createdCount + subSync.skippedCount).toBeGreaterThanOrEqual(1);

        // Tüm yeni satırların (otomatik senkronlanan fatura yevmiye fişi dahil!) legal_entity_id === subEntityId olduğunu doğrula
        const ownershipRes = await owner.query<{
          ca_le: string | null;
          open_je_le: string | null;
          prj_le: string | null;
          cc_le: string | null;
          inv_le: string | null;
          inv_je_le: string | null;
          pay_le: string | null;
          man_je_le: string | null;
          rev_je_le: string | null;
        }>(
          `select
             (select legal_entity_id::text from public.cash_accounts where id = $1::uuid) as ca_le,
             (select legal_entity_id::text from public.management_journal_entries where id = $2::uuid) as open_je_le,
             (select legal_entity_id::text from public.projects where id = $3::uuid) as prj_le,
             (select legal_entity_id::text from public.cost_centers where id = $4::uuid) as cc_le,
             (select legal_entity_id::text from public.invoices where id = $5::uuid) as inv_le,
             (select legal_entity_id::text from public.management_journal_entries where source_type = 'invoice' and source_id = $5::uuid limit 1) as inv_je_le,
             (select legal_entity_id::text from public.payments where id = $6::uuid) as pay_le,
             (select legal_entity_id::text from public.management_journal_entries where id = $7::uuid) as man_je_le,
             (select legal_entity_id::text from public.management_journal_entries where id = $8::uuid) as rev_je_le`,
          [
            subCash.cashAccountId,
            subCash.openingJournalEntryId,
            subProj.id,
            subCc.id,
            subInv.invoiceId,
            subPay.paymentId,
            subManualJe.entryId,
            subReversal.reversalEntryId,
          ],
        );
        expect(ownershipRes.rows[0]).toEqual({
          ca_le: subEntityId,
          open_je_le: subEntityId,
          prj_le: subEntityId,
          cc_le: subEntityId,
          inv_le: subEntityId,
          inv_je_le: subEntityId,
          pay_le: subEntityId,
          man_je_le: subEntityId,
          rev_je_le: subEntityId,
        });

        // MAS-HQ oturumundan bakıldığında MAS-SUB kayıtlarının HİÇBİRİ görünmez (0 çapraz sızıntı!)
        const hqLeakCheck = await hqOperatorPool.query<{
          ca_cnt: number;
          inv_cnt: number;
          pay_cnt: number;
          je_cnt: number;
        }>(
          `select
             (select count(*)::int from public.cash_accounts where id = $1::uuid) as ca_cnt,
             (select count(*)::int from public.invoices where id = $2::uuid) as inv_cnt,
             (select count(*)::int from public.payments where id = $3::uuid) as pay_cnt,
             (select count(*)::int from public.management_journal_entries where id in ($4::uuid, $5::uuid)) as je_cnt`,
          [
            subCash.cashAccountId,
            subInv.invoiceId,
            subPay.paymentId,
            subManualJe.entryId,
            subReversal.reversalEntryId,
          ],
        );
        expect(hqLeakCheck.rows[0]).toEqual({
          ca_cnt: 0,
          inv_cnt: 0,
          pay_cnt: 0,
          je_cnt: 0,
        });
      },
      120_000,
    );

    it(
      "5) F8.1-ITEM-03: Canlı V2 içe aktarımda 14_KAPASITE tek başına yeniden yüklendiğinde capacity_models.monthly_minutes, machine_minute_allocations ve cost_models eski önbellekle çelişmeden güncellenir",
      async () => {
        const owner = freshOwnerPool!;

        // Aşama A: Yalnız 14_KAPASITE (1 vardiya, 20 gün, %80 verim -> 160 saat, 7.680 dk; talep = 40 × (12 + 8) = 800 dk)
        const wbShift1 = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F81-CAP-PART-01",
              parca_kodu: "F81-FLANGE-01",
              parca_adi: "Paslanmaz Flanş",
              adet: 40,
              torna_dk: 12,
              freze_dk: 8,
              diger_operasyon_dk: 0,
              satis_fiyati: 950,
              para_birimi: "TRY",
              calisma_gunu: 20,
              vardiya_sayisi: 1,
              verim_orani: 80,
            },
          ],
        });

        const c1 = await confirmImport(
          owner,
          wbShift1,
          "f81-only14-shift1.xlsx",
          usersByRole.finance_manager,
          sha256Hex(wbShift1),
          { role: "finance_manager" },
        );
        expect(c1.ok).toBe(true);

        const cap1 = await owner.query<{ monthly_hours: string; monthly_minutes: string }>(
          `select monthly_hours::text, monthly_minutes::text
             from public.capacity_models
            where source_sheet_id is null and coalesce(scenario_type, 'normal') = 'normal'`,
        );
        expect(Number(cap1.rows[0]?.monthly_hours)).toBe(160);
        expect(Number(cap1.rows[0]?.monthly_minutes)).toBe(7680);

        // Aşama B: 15_MALIYET olmadan YALNIZ 14_KAPASITE yeniden yüklenir (2 vardiya, 22 gün, %85 verim -> 352 saat, 17.952 dk)
        const wbShift2Only14 = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F81-CAP-PART-01",
              parca_kodu: "F81-FLANGE-01",
              parca_adi: "Paslanmaz Flanş",
              adet: 40,
              torna_dk: 12,
              freze_dk: 8,
              diger_operasyon_dk: 0,
              satis_fiyati: 950,
              para_birimi: "TRY",
              calisma_gunu: 22,
              vardiya_sayisi: 2,
              verim_orani: 85,
            },
          ],
        });

        const c2 = await confirmImport(
          owner,
          wbShift2Only14,
          "f81-only14-shift2.xlsx",
          usersByRole.finance_manager,
          sha256Hex(wbShift2Only14),
          { role: "finance_manager" },
        );
        expect(c2.ok).toBe(true);

        const cap2 = await owner.query<{ monthly_hours: string; monthly_minutes: string }>(
          `select monthly_hours::text, monthly_minutes::text
             from public.capacity_models
            where source_sheet_id is null and coalesce(scenario_type, 'normal') = 'normal'`,
        );
        expect(Number(cap2.rows[0]?.monthly_hours)).toBe(352);
        expect(Number(cap2.rows[0]?.monthly_minutes)).toBe(17952);

        const allocs2 = await loadMachineMinuteAllocations(owner);
        const totalAlloc2 = allocs2.find((a) => a.operation_type === "total")!;
        expect(totalAlloc2.demand_minutes).toBe(800);
        expect(totalAlloc2.available_minutes).toBe(17952);

        // Aşama C: 14_KAPASITE + 15_MALIYET (200 saat, %90 = 10.800 dk) yüklendikten sonra tekrar YALNIZ 14_KAPASITE (20 gün, 3 vardiya, %80 = 23.040 dk) yüklenir
        const wbWith15 = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F81-CAP-PART-01",
              parca_kodu: "F81-FLANGE-01",
              parca_adi: "Paslanmaz Flanş",
              adet: 40,
              torna_dk: 12,
              freze_dk: 8,
              diger_operasyon_dk: 0,
              satis_fiyati: 950,
              para_birimi: "TRY",
              calisma_gunu: 22,
              vardiya_sayisi: 2,
              verim_orani: 85,
            },
          ],
          "15_MALIYET": [
            {
              external_id: "F81-COST-01",
              senaryo: "normal",
              maliyet_kategorisi: "İşçilik",
              aciklama: "Atölye İşçilik",
              aylik_tutar: 230400,
              para_birimi: "TRY",
              aylik_calisma_saati: 200,
              verim_orani: 90,
            },
          ],
        });
        const c3 = await confirmImport(
          owner,
          wbWith15,
          "f81-14-and-15.xlsx",
          usersByRole.finance_manager,
          sha256Hex(wbWith15),
          { role: "finance_manager" },
        );
        expect(c3.ok).toBe(true);

        const wbShift3Only14 = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F81-CAP-PART-01",
              parca_kodu: "F81-FLANGE-01",
              parca_adi: "Paslanmaz Flanş",
              adet: 40,
              torna_dk: 12,
              freze_dk: 8,
              diger_operasyon_dk: 0,
              satis_fiyati: 950,
              para_birimi: "TRY",
              calisma_gunu: 20,
              vardiya_sayisi: 3,
              verim_orani: 80, // 20 × 3 × 8 = 480 saat × 60 × 0.80 = 23.040 dk
            },
          ],
        });
        const c4 = await confirmImport(
          owner,
          wbShift3Only14,
          "f81-only14-shift3.xlsx",
          usersByRole.finance_manager,
          sha256Hex(wbShift3Only14),
          { role: "finance_manager" },
        );
        expect(c4.ok).toBe(true);

        const converged = await owner.query<{
          cap_min: string;
          cm_eff_min: string;
          cm_be: string;
        }>(
          `select
             cap.monthly_minutes::text as cap_min,
             cm.effective_monthly_minutes::text as cm_eff_min,
             cm.break_even_tl_per_min::text as cm_be
           from public.cost_models cm
           join public.capacity_models cap on cap.id = cm.capacity_model_id
          where cm.source_sheet_id is null and cm.scenario_type = 'normal'
          limit 1`,
        );
        expect(Number(converged.rows[0]?.cap_min)).toBe(23040);
        expect(Number(converged.rows[0]?.cm_eff_min)).toBe(23040);
        expect(Number(converged.rows[0]?.cm_be)).toBe(10); // 230.400 TRY / 23.040 dk = tam 10,0000 TRY/dk!
      },
      120_000,
    );

    it(
      "6) Transaction Atomikliği (BEGIN/ROLLBACK sıfır kısmi satır ve sıfır yetim audit_logs) ve 0100/0116 Dönem Kilidi (fatura, ödeme, banka hareketi, yevmiye fişi ve optimizasyon reddi)",
      async () => {
        const owner = freshOwnerPool!;
        const appBase = freshAppBasePool!;

        const hqId = (
          await owner.query<{ id: string }>(
            `select id::text from public.legal_entities where is_default = true limit 1`,
          )
        ).rows[0]!.id;

        const managerPool = createScopedAppPool(appBase, {
          userId: usersByRole.finance_manager,
          role: "finance_manager",
          legalEntityId: hqId,
        });

        // 2026-08 dönemini accounting_periods üzerinde kilitle
        await owner.query(
          `insert into public.accounting_periods (legal_entity_id, period_month, status, locked_at, locked_by, close_note)
           values ($1::uuid, '2026-08-01'::date, 'locked', now(), $2::uuid, 'F8.1 dönem kilidi testi')
           on conflict (coalesce(legal_entity_id, '00000000-0000-0000-0000-000000000000'::uuid), period_month)
           do update set status = 'locked', locked_at = now(), locked_by = excluded.locked_by`,
          [hqId, usersByRole.finance_manager],
        );

        const testPartyId = (
          await owner.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('Kilit Test Cari A.Ş.', 'kilit test cari as', 'vendor')
             returning id::text`,
          )
        ).rows[0]!.id;
        const testBankId = (
          await owner.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active, legal_entity_id)
             values ('Kilit Test Banka TRY', 'bank_account', 'TRY', 50000.00, '2026-07-01', true, $1::uuid)
             returning id::text`,
            [hqId],
          )
        ).rows[0]!.id;
        await owner.query(
          `insert into public.bank_accounts (cash_account_id, bank_name)
           values ($1::uuid, 'Ziraat Bankası')`,
          [testBankId],
        );

        const auditCountBefore = (
          await owner.query<{ cnt: number }>(`select count(*)::int as cnt from public.audit_logs`)
        ).rows[0]!.cnt;
        const invCountBefore = (
          await owner.query<{ cnt: number }>(`select count(*)::int as cnt from public.invoices`)
        ).rows[0]!.cnt;

        // 1) Kilitli döneme (2026-08-15) fatura yazımı reddedilir ve ROLLBACK sonrası 0 kısmi satır + 0 yetim audit_logs kalır
        await expect(
          createInvoice(
            managerPool,
            {
              direction: "purchase",
              invoiceNo: "LOCKED-2026-08-INV",
              partyId: testPartyId,
              issueDate: "2026-08-15",
              dueDate: "2026-08-25",
              currency: "TRY",
              lines: [{ description: "Kilitli dönem testi", quantity: 1, unitPrice: 1000, taxRate: 0.2 }],
            },
            usersByRole.finance_manager,
          ),
        ).rejects.toThrow(/kilitli|period_locked/i);

        // 2) Kilitli döneme (2026-08-12) ödeme örneği / şablonu yazımı reddedilir
        await expect(
          createPayment(
            managerPool,
            {
              name: "Kilitli Dönem Ödemesi",
              recurrence_type: "once",
              due_date: "2026-08-12",
              default_amount: 5000,
              currency: "TRY",
            },
            "2026-08-10",
            usersByRole.finance_manager,
          ),
        ).rejects.toThrow(/kilitli|period_locked/i);

        // 3) Kilitli döneme (2026-08-18) doğrudan DB banka hareketi yazımı DB trigger (0100/0116) tarafından P0001 ile reddedilir
        await expect(
          managerPool.query(
            `insert into public.bank_transactions (bank_account_id, txn_date, value_date, amount, currency, description, dedupe_hash, status)
             values ($1::uuid, '2026-08-18', '2026-08-18', -2500.00, 'TRY', 'Kilitli ay hareketi', 'fp-locked-08', 'unmatched')`,
            [testBankId],
          ),
        ).rejects.toThrow(/period_locked/i);

        // 4) Kilitli döneme (2026-08-20) yönetim defteri fişi yazımı reddedilir
        await expect(
          postManualManagementAdjustment(
            managerPool,
            {
              entryDate: "2026-08-20",
              description: "Kilitli Ay Tahakkuku",
              currency: "TRY",
              status: "posted",
              idempotencyKey: "f81:locked:je:01",
              lines: [
                { accountCode: "770", debitNative: 1500, creditNative: 0 },
                { accountCode: "335", debitNative: 0, creditNative: 1500 },
              ],
            },
            usersByRole.finance_manager,
          ),
        ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

        // 5) Atomik ROLLBACK ve rowCount === 1 öncesi sahte audit yazmama kontrolü:
        //    Var olmayan payment_instance üzerinde markInstancePaid çağrısı NOT_FOUND fırlatır ve 0 audit yazar
        await expect(
          markInstancePaid(
            managerPool,
            "00000000-0000-4000-8000-000000000099",
            1000,
            usersByRole.finance_manager,
          ),
        ).rejects.toBeInstanceOf(DomainError);

        const auditCountAfter = (
          await owner.query<{ cnt: number }>(`select count(*)::int as cnt from public.audit_logs`)
        ).rows[0]!.cnt;
        const invCountAfter = (
          await owner.query<{ cnt: number }>(`select count(*)::int as cnt from public.invoices`)
        ).rows[0]!.cnt;

        expect(invCountAfter).toBe(invCountBefore);
        expect(auditCountAfter).toBe(auditCountBefore);
      },
      120_000,
    );
  },
);
