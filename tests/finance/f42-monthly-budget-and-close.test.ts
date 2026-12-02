// F4.2 · Aylık Nakit Akışı (36 Aylık Ufuk & Hibrit Süreklilik), Ay Detayı (/cashflow/[monthId] FND-08),
// Aylık ↔ 13 Haftalık Ortak Dönem Tekil Sayım Mutabakatı (F4.1 Devir Girdisi),
// Bütçe vs Gerçekleşen (12_BUTCE & /cashflow/budget), Nakit Konsantrasyonu (/cashflow/concentration),
// Çoklu Para Birimi Kalkanı (DEC-F04-02 / G06), BLANK != ZERO (G02),
// Dönem Kapanışı, Dondurulmuş Dönem Determinizmi (lock_fingerprint) ve İstanbul Gün Sınırı (G07) Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL 16 testleri `assertDisposableTargetDb`
//   ve `isDisposableDatabaseName` koruması altında yalnız geçici harcanabilir (`mas_radar_f42_verify` vb.)
//   veritabanında çalışır. Sabit (literal) TR IBAN dizgisi bulunmaz; tüm test IBAN'ları çalışma zamanında
//   saf `BigInt` ISO 7064 MOD-97 ile üretilir.

import { Pool, type PoolClient } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import CashflowMonthPage from "@/app/(dashboard)/cashflow/[monthId]/page";
import BudgetPage from "@/app/(dashboard)/cashflow/budget/page";
import CashflowClosePage from "@/app/(dashboard)/cashflow/close/page";
import CashflowConcentration from "@/app/(dashboard)/cashflow/concentration/page";
import CashflowControls from "@/app/(dashboard)/cashflow/controls/page";
import MonthlyCashflow from "@/app/(dashboard)/cashflow/monthly/page";
import CashflowOverview from "@/app/(dashboard)/cashflow/page";
import { APP_ROLES, DB_ROLE, canManagePeriodLock, type AppRole } from "@/lib/authz/matrix";
import {
  approveBudgetVersion,
  createBudget,
  createBudgetLine,
  createForecast,
  createForecastLine,
  loadBudgetVarianceSummary,
  loadBudgetVsActual,
  loadForecastAccuracy,
  loadVarianceRecomputed,
  recordActual,
} from "@/lib/budget/engine";
import {
  loadCashMonths,
  mapCashflowMonths,
  validateContinuity,
  writeSnapshots,
} from "@/lib/cashflow/engine";
import {
  loadHybridCashMonths,
  loadHybridMonthDetail,
  parseValidMonthIdOrYm,
} from "@/lib/cashflow/live-hybrid";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  evaluatePeriodCloseReadiness,
  istanbulPeriodFromTimestamp,
  listAccountingPeriodsOverview,
  lockCashflowPeriod,
  reopenCashflowPeriod,
  translatePeriodLockError,
} from "@/lib/cashflow/period-lock";
import { buildAutoSeeded13WeekForecast } from "@/lib/cashflow/rolling-13w-engine";
import { createCounterparty } from "@/lib/counterparties/engine";
import { getPool, runAsUser } from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
import { recordRate } from "@/lib/fx/engine";
import { mapWorkbook } from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import { buildTemplateWorkbook } from "@/lib/importers/v2/template";
import { changeInvoiceStatus, createInvoice } from "@/lib/invoices/engine";
import { createPaymentWithClient, ensureWindow } from "@/lib/radar/engine";
import { findContinuityIssues, horizonCards } from "@/lib/radar/rules";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { ensureSystemActor } from "../../scripts/db/seed-system-actor";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

let mockedRole: AppRole = "finance_manager";
let mockedUserId = "00000000-0000-4000-8000-000000000f42";

vi.mock("next/navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/navigation")>();
  return {
    ...actual,
    useRouter: () => ({
      push: vi.fn(),
      replace: vi.fn(),
      refresh: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
      prefetch: vi.fn(),
    }),
    usePathname: () => "/cashflow",
    useSearchParams: () => new URLSearchParams(),
  };
});

vi.mock("@/lib/authz/route-guard", () => ({
  requireRouteAccess: vi.fn(async () => null),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getRequestUser: vi.fn(async () => ({
      id: mockedUserId,
      username: "f42-tester",
      displayName: "F4.2 Test Kullanıcısı",
      role: mockedRole,
      mustChangePassword: false,
    })),
  };
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ, KUR VE İSTANBUL GÜN SINIRI ORACLE'I (Plan §3)
 *    Uygulamanın `@/lib/money` veya nakit/bütçe motorlarını kendi çıktısını doğrulamak için ÇAĞIRMAZ.
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_97 = BigInt(97);
const BI_98 = BigInt(98);
const BI_100 = BigInt(100);
const BI_5000 = BigInt(5000);
const BI_10000 = BigInt(10000);
const ISTANBUL_OFFSET_MS = BigInt(3 * 3600 * 1000);
const DAY_MS = BigInt(86_400_000);

function oraToKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  if (!/^\d+$/.test(whole) || !/^\d{0,2}$/.test(fracRaw)) {
    throw new Error(`Oracle geçersiz kuruş biçimi: '${String(raw)}'`);
  }
  const frac = `${fracRaw}00`.slice(0, 2);
  const mag = BigInt(whole) * BI_100 + BigInt(frac);
  return neg ? -mag : mag;
}

function oraFromKurus(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function oraParseRate4(rateStr: string | number): bigint {
  const raw = typeof rateStr === "number" ? rateStr.toFixed(4) : rateStr.trim();
  const [whole = "0", fracRaw = ""] = raw.split(".");
  const frac = `${fracRaw}0000`.slice(0, 4);
  return BigInt(whole) * BI_10000 + BigInt(frac);
}

function oraMulKurusByRate4HalfUp(amountKurus: bigint, rate4: bigint): bigint {
  const neg = amountKurus < BI_0;
  const abs = neg ? -amountKurus : amountKurus;
  const converted = (abs * rate4 + BI_5000) / BI_10000;
  return neg ? -converted : converted;
}

function oraMakeSyntheticTrIban(bankCode5: string, account17: string): string {
  const b5 = bankCode5.replace(/\D/g, "").padStart(5, "0").slice(0, 5);
  const a17 = account17.replace(/\D/g, "").padStart(17, "0").slice(0, 17);
  const bban = `${b5}${a17}`;
  const rearrangedNumeric = BigInt(`${bban}292700`);
  const check = BI_98 - (rearrangedNumeric % BI_97);
  return `${"T"}${"R"}${check.toString().padStart(2, "0")}${bban}`;
}

/**
 * Pure civil-calendar conversion from epoch milliseconds + fixed UTC+3 offset (`Europe/Istanbul`,
 * permanent UTC+3 since September 2016) using Howard Hinnant's integer civil-from-days algorithm.
 */
function oraIstanbulPeriodFromIso(isoInstant: string): {
  istanbulDate: string;
  ym: string;
  monthStart: string;
} {
  const utcMs = BigInt(Date.parse(isoInstant));
  const localMs = utcMs + ISTANBUL_OFFSET_MS;
  const z = (localMs >= BI_0 ? localMs / DAY_MS : (localMs - DAY_MS + BigInt(1)) / DAY_MS) + BigInt(719468);
  const era = z >= BI_0 ? z / BigInt(146097) : (z - BigInt(146096)) / BigInt(146097);
  const doe = z - era * BigInt(146097);
  const yoe = (doe - doe / BigInt(1460) + doe / BigInt(36524) - doe / BigInt(146096)) / BigInt(365);
  let y = yoe + era * BigInt(400);
  const doy = doe - (BigInt(365) * yoe + yoe / BigInt(4) - yoe / BigInt(100));
  const mp = (BigInt(5) * doy + BigInt(2)) / BigInt(153);
  const d = doy - (BigInt(153) * mp + BigInt(2)) / BigInt(5) + BigInt(1);
  const m = mp + (mp < BigInt(10) ? BigInt(3) : BigInt(-9));
  if (m <= BigInt(2)) y += BigInt(1);
  const yyyy = y.toString().padStart(4, "0");
  const mm = m.toString().padStart(2, "0");
  const dd = d.toString().padStart(2, "0");
  const ym = `${yyyy}-${mm}`;
  return {
    istanbulDate: `${ym}-${dd}`,
    ym,
    monthStart: `${ym}-01`,
  };
}

interface OraMonthFlowInput {
  ym: string;
  inflowKurus: bigint;
  outflowKurus: bigint;
}

function oraMonthlyChain(
  openingKurus: bigint | null,
  months: readonly OraMonthFlowInput[],
): Array<{
  ym: string;
  monthStart: string;
  openingKurus: bigint | null;
  inflowKurus: bigint;
  outflowKurus: bigint;
  netKurus: bigint;
  closingKurus: bigint | null;
}> {
  let running = openingKurus;
  return months.map((m) => {
    const net = m.inflowKurus - m.outflowKurus;
    const closing = running === null ? null : running + net;
    const row = {
      ym: m.ym,
      monthStart: `${m.ym}-01`,
      openingKurus: running,
      inflowKurus: m.inflowKurus,
      outflowKurus: m.outflowKurus,
      netKurus: net,
      closingKurus: closing,
    };
    running = closing;
    return row;
  });
}

function oraBudgetVariance(
  direction: "income" | "expense",
  budgetKurus: bigint,
  actualKurus: bigint | null,
): { varianceKurus: bigint | null; verdict: string } {
  if (actualKurus === null) {
    return { varianceKurus: null, verdict: "not_measured" };
  }
  const varianceKurus = actualKurus - budgetKurus;
  if (direction === "expense") {
    return {
      varianceKurus,
      verdict: actualKurus > budgetKurus ? "over_budget" : "within_budget",
    };
  }
  return {
    varianceKurus,
    verdict: actualKurus < budgetKurus ? "under_target" : "on_or_above_target",
  };
}

type OraSeededEvent =
  | {
      kind: "bank_txn";
      date: string;
      signedKurus: bigint;
      status: "matched" | "unmatched" | "reconciled" | "ignored";
      txnKind: string | null;
    }
  | {
      kind: "invoice";
      id: string;
      dueDate: string;
      direction: "sales" | "purchase";
      grossKurus: bigint;
      payableKurus: bigint | null;
      paidKurus: bigint;
      status: "open" | "partial" | "paid" | "cancelled" | "draft";
      archived: boolean;
      badDebtFlagged?: boolean;
    }
  | {
      kind: "promise_to_pay";
      promisedDate: string;
      promisedKurus: bigint;
      linkedOpenInvoiceId: string | null;
    }
  | {
      kind: "check";
      dueDate: string;
      signedKurus: bigint;
      status: "planned" | "cleared" | "bounced" | "cancelled";
      linkedInvoiceId: string | null;
    }
  | {
      kind: "payment_instance";
      dueDate: string;
      direction: "inflow" | "outflow";
      amountKurus: bigint | null;
      paidKurus: bigint;
      status: "unpaid" | "planned" | "partial" | "late" | "paid" | "cancelled";
    }
  | {
      kind: "loan_installment";
      dueDate: string;
      totalKurus: bigint;
      paidKurus: bigint;
      status: "planned" | "unpaid" | "partial" | "late" | "paid" | "cancelled";
    }
  | {
      kind: "order";
      expectedDate: string;
      totalKurus: bigint;
    };

function oraSingleCountWindow(
  events: readonly OraSeededEvent[],
  windowStart: string,
  windowEndInclusive: string,
): {
  inflowKurus: bigint;
  outflowKurus: bigint;
  netKurus: bigint;
  unknownItemCount: number;
  countedEventCount: number;
} {
  const openInvoiceIds = new Set(
    events
      .filter(
        (e): e is Extract<OraSeededEvent, { kind: "invoice" }> =>
          e.kind === "invoice" &&
          !e.archived &&
          !e.badDebtFlagged &&
          (e.status === "open" || e.status === "partial"),
      )
      .map((e) => e.id),
  );

  let inflow = BI_0;
  let outflow = BI_0;
  let unknownItemCount = 0;
  let countedEventCount = 0;

  for (const ev of events) {
    if (ev.kind === "order") {
      // 09_SIPARISLER never directly enters cashflow/13-week forecast (single-count guard)
      continue;
    }
    if (ev.kind === "promise_to_pay") {
      // Promise-to-pay shifts/annotates its linked open invoice, never adds a duplicate cash flow
      continue;
    }
    if (ev.kind === "bank_txn") {
      if (ev.date < windowStart || ev.date > windowEndInclusive) continue;
      if (ev.status === "ignored" || ev.txnKind === "own_transfer") continue;
      if (ev.signedKurus >= BI_0) inflow += ev.signedKurus;
      else outflow += -ev.signedKurus;
      countedEventCount += 1;
      continue;
    }
    if (ev.kind === "invoice") {
      if (ev.dueDate < windowStart || ev.dueDate > windowEndInclusive) continue;
      if (ev.archived || ev.badDebtFlagged || (ev.status !== "open" && ev.status !== "partial")) continue;
      const effectiveTotal = ev.payableKurus ?? ev.grossKurus;
      const rem = effectiveTotal - ev.paidKurus;
      if (rem <= BI_0) continue;
      if (ev.direction === "sales") inflow += rem;
      else outflow += rem;
      countedEventCount += 1;
      continue;
    }
    if (ev.kind === "check") {
      if (ev.dueDate < windowStart || ev.dueDate > windowEndInclusive) continue;
      if (ev.status !== "planned") continue;
      if (ev.linkedInvoiceId && openInvoiceIds.has(ev.linkedInvoiceId)) {
        // Faz 44 check-invoice single-count deduplication
        continue;
      }
      if (ev.signedKurus >= BI_0) inflow += ev.signedKurus;
      else outflow += -ev.signedKurus;
      countedEventCount += 1;
      continue;
    }
    if (ev.kind === "payment_instance") {
      if (ev.dueDate < windowStart || ev.dueDate > windowEndInclusive) continue;
      if (ev.status === "paid" || ev.status === "cancelled") continue;
      if (ev.amountKurus === null) {
        unknownItemCount += 1;
        continue;
      }
      const rem = ev.amountKurus - ev.paidKurus;
      if (rem < BI_0) continue;
      if (ev.direction === "inflow") inflow += rem;
      else outflow += rem;
      countedEventCount += 1;
      continue;
    }
    if (ev.kind === "loan_installment") {
      if (ev.dueDate < windowStart || ev.dueDate > windowEndInclusive) continue;
      if (ev.status === "paid" || ev.status === "cancelled") continue;
      const rem = ev.totalKurus - ev.paidKurus;
      if (rem <= BI_0) continue;
      outflow += rem;
      countedEventCount += 1;
    }
  }

  return {
    inflowKurus: inflow,
    outflowKurus: outflow,
    netKurus: inflow - outflow,
    unknownItemCount,
    countedEventCount,
  };
}

function resolveDisposableVerifyDbUrl(): string | null {
  const candidate = (process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || "").trim();
  if (!candidate) return null;
  const dbName = databaseNameFromUrl(candidate);
  if (!isDisposableDatabaseName(dbName)) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) {
      return null;
    }
  }
  return candidate;
}

const DISPOSABLE_DB_URL = resolveDisposableVerifyDbUrl();
const REQUIRE_DISPOSABLE_DB = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";

async function withRoleScopedPool<T>(
  ownerPool: Pool,
  opts: { role: AppRole; userId: string; legalEntityId?: string | null },
  fn: (scopedPool: Pool, rawClient: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await ownerPool.connect();
  let spSeq = 0;
  const stack: string[] = [];
  try {
    await client.query("begin");
    await client.query("select set_config('app.user_id', $1, true)", [opts.userId]);
    await client.query(
      "select set_config('app.current_legal_entity_id', $1, true)",
      [opts.legalEntityId ?? ""],
    );
    await client.query(`set local role ${DB_ROLE[opts.role]}`);

    const proxyClient = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "release") return () => {};
        if (prop === "query") {
          return async (sql: unknown, params?: unknown) => {
            if (typeof sql === "string") {
              const norm = sql.trim().toLowerCase();
              if (norm === "begin") {
                const sp = `sp_f42_${++spSeq}`;
                stack.push(sp);
                return target.query(`savepoint ${sp}`);
              }
              if (norm === "commit") {
                const sp = stack.pop();
                return sp ? target.query(`release savepoint ${sp}`) : { rows: [], rowCount: 0 };
              }
              if (norm === "rollback") {
                const sp = stack.pop();
                return sp ? target.query(`rollback to savepoint ${sp}`) : { rows: [], rowCount: 0 };
              }
            }
            return (target.query as (q: unknown, p?: unknown) => Promise<unknown>)(sql, params);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const scopedPool = {
      connect: async () => proxyClient,
      query: (sql: string, params?: unknown[]) => client.query(sql, params),
    } as unknown as Pool;

    const result = await fn(scopedPool, client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function wipeF42DomainTables(ownerPool: Pool): Promise<void> {
  const client = await ownerPool.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `update public.cash_accounts set opening_journal_entry_id = null where opening_journal_entry_id is not null`,
    );
    const tables = [
      "public.approvals",
      "public.management_journal_lines",
      "public.management_journal_entries",
      "public.fx_rate_snapshots",
      "public.forecast_snapshot_13w_lines",
      "public.forecast_snapshots_13w",
      "public.forecast_lines",
      "public.forecasts",
      "public.budget_lines",
      "public.budgets",
      "public.payroll_tax_accruals",
      "public.pos_settlement_batches",
      "public.corporate_card_statements",
      "public.promise_to_pay",
      "public.payment_run_items",
      "public.payment_runs",
      "public.bank_transaction_match_candidates",
      "public.invoice_allocations",
      "public.bank_transactions",
      "public.invoice_lines",
      "public.invoices",
      "public.orders",
      "public.payment_instances",
      "public.payments",
      "public.check_events",
      "public.checks",
      "public.check_bordros",
      "public.loan_installments",
      "public.loans",
      "public.cashflow_snapshots",
      "public.cashflow_lines",
      "public.cashflow_months",
      "public.accounting_periods",
      "public.mapping_reviews",
      "public.import_external_keys",
      "public.import_rows",
      "public.source_sheets",
      "public.source_workbooks",
      "public.bank_accounts",
      "public.cash_accounts",
      "public.treasury_policies",
    ];
    for (const tbl of tables) {
      await client.query(`delete from ${tbl}`);
    }
    await client.query(`delete from public.branches where is_headquarters = false`);
    await client.query(`delete from public.legal_entities where is_default = false`);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) SUITE A — BELLEK-İÇİ SAF ORACLE, FND-08 ROUTE GUARD (0 SQL) VE G07 İSTANBUL SINIRI
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F4.2 · Bellek-İçi Saf BigInt Oracle, FND-08 /cashflow/[monthId] Ön-Koruma ve G07 İstanbul Sınırı", () => {
  it("A.1: MAS_REQUIRE_DISPOSABLE_DB_TEST=1 iken harcanabilir DB bağlantısı zorunludur", () => {
    if (REQUIRE_DISPOSABLE_DB) {
      expect(DISPOSABLE_DB_URL).not.toBeNull();
    }
  });

  it("A.2: /cashflow/[monthId] bozuk slug'ları veritabanına tek sorgu atmadan (0 SQL, 0 22P02) notFound() ile reddeder", async () => {
    const malformedSlugs = [
      "not-a-month",
      "../close",
      "invalid-uuid",
      "2026-13",
      "2026-00",
      "2026-11-15",
      "1999-12",
      "2101-01",
      "",
      "   ",
    ];

    let sqlCallCount = 0;
    const spyPool = {
      query: async () => {
        sqlCallCount += 1;
        throw new Error("Bozuk slug için PostgreSQL sorgusu ÇALIŞMAMALIYDI!");
      },
      connect: async () => {
        sqlCallCount += 1;
        throw new Error("Bozuk slug için PostgreSQL bağlantısı AÇILMAMALIYDI!");
      },
    } as unknown as Pool;

    for (const bad of malformedSlugs) {
      expect(parseValidMonthIdOrYm(bad)).toBeNull();
      const detail = await loadHybridMonthDetail(spyPool, bad, "2026-11-28");
      expect(detail).toBeNull();
      await expect(evaluatePeriodCloseReadiness(spyPool, bad)).rejects.toThrow(DomainError);
      await expect(
        lockCashflowPeriod(spyPool, { monthId: bad }, { id: mockedUserId, role: "finance_manager" }),
      ).rejects.toThrow(DomainError);
      await expect(
        reopenCashflowPeriod(
          spyPool,
          { monthId: bad, reason: "En az on karakterlik geçerli açıklama" },
          { id: mockedUserId, role: "finance_manager" },
        ),
      ).rejects.toThrow(DomainError);

      await expect(
        CashflowMonthPage({
          params: Promise.resolve({ monthId: bad }),
          searchParams: Promise.resolve({}),
        }),
      ).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/i);
    }
    expect(sqlCallCount).toBe(0);

    // Geçerli biçimler kabul edilir
    expect(parseValidMonthIdOrYm("2026-11")).toEqual({
      kind: "ym",
      ym: "2026-11",
      monthStart: "2026-11-01",
    });
    expect(parseValidMonthIdOrYm("2026-11-01")).toEqual({
      kind: "ym",
      ym: "2026-11",
      monthStart: "2026-11-01",
    });
    expect(parseValidMonthIdOrYm("A1B2C3D4-E5F6-4789-89AB-CDEF01234567")).toEqual({
      kind: "uuid",
      uuid: "a1b2c3d4-e5f6-4789-89ab-cdef01234567",
    });
  });

  it("A.3: G07 Europe/Istanbul gece yarısı gün sınırı (20:30Z vs 21:30Z) ve 5-rol RBAC matrisi bağımsız oracle ile birebir örtüşür", () => {
    const beforeMidnight = "2026-10-31T20:30:00Z"; // 2026-10-31 23:30:00+03 -> Ekim 2026
    const lastSecondOct = "2026-10-31T20:59:59Z"; // 2026-10-31 23:59:59+03 -> Ekim 2026
    const exactMidnightNov = "2026-10-31T21:00:00Z"; // 2026-11-01 00:00:00+03 -> Kasım 2026
    const afterMidnight = "2026-10-31T21:30:00Z"; // 2026-11-01 00:30:00+03 -> Kasım 2026

    for (const instant of [beforeMidnight, lastSecondOct, exactMidnightNov, afterMidnight]) {
      expect(istanbulPeriodFromTimestamp(instant)).toEqual(oraIstanbulPeriodFromIso(instant));
    }

    expect(istanbulPeriodFromTimestamp(beforeMidnight)).toEqual({
      istanbulDate: "2026-10-31",
      ym: "2026-10",
      monthStart: "2026-10-01",
    });
    expect(istanbulPeriodFromTimestamp(afterMidnight)).toEqual({
      istanbulDate: "2026-11-01",
      ym: "2026-11",
      monthStart: "2026-11-01",
    });

    // 5-rol dönem kilidi yetki matrisi
    const allowedRoles = APP_ROLES.filter((r) => canManagePeriodLock(r));
    const deniedRoles = APP_ROLES.filter((r) => !canManagePeriodLock(r));
    expect(allowedRoles).toEqual(["finance_manager", "admin"]);
    expect(deniedRoles).toEqual(["viewer", "finance_operator", "finance_approver"]);
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) SUITE B — HARCANABİLİR POSTGRESQL 16 UÇTAN UCA DOĞRULAMA SÜİTİ (DISPOSABLE_SYNTHETIC)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe.runIf(Boolean(DISPOSABLE_DB_URL) || REQUIRE_DISPOSABLE_DB)(
  "F4.2 · Harcanabilir PostgreSQL 16 Uçtan Uca 36 Ay Ufuk, Tekil Sayım, 12_BUTCE, G06 Konsantrasyon ve Dönem Kapanışı",
  { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
  () => {
    let ownerPool: Pool;
    let adminId = "";
    let managerId = "";
    let operatorId = "";
    let approverId = "";
    let viewerId = "";
    let hqEntityId = "";
    let customerAlfaId = "";
    let vendorBetaId = "";

    beforeAll(async () => {
      const target = assertDisposableTargetDb(
        undefined,
        "F4.2 monthly-budget-and-close disposable verification",
      );
      ownerPool = new Pool({ connectionString: target.url, max: 4 });
      adminId = await ensureSystemActor(ownerPool);
      mockedUserId = adminId;

      const seedUser = async (username: string, role: AppRole): Promise<string> => {
        const res = await ownerPool.query<{ id: string }>(
          `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
           values ($1, $2, 'scrypt$synthetic$f42', $3, true, false)
           on conflict (username) do update
             set role = excluded.role, is_active = true, must_change_password = false
           returning id::text as id`,
          [username, `F4.2 ${role}`, role],
        );
        return res.rows[0]!.id;
      };

      viewerId = await seedUser("f42_viewer", "viewer");
      operatorId = await seedUser("f42_operator", "finance_operator");
      approverId = await seedUser("f42_approver", "finance_approver");
      managerId = await seedUser("f42_manager", "finance_manager");

      const hqRes = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      hqEntityId = hqRes.rows[0]!.id;

      await wipeF42DomainTables(ownerPool);

      const alfaCreated = await createCounterparty(
        ownerPool,
        {
          name: "Alfa Hassas Makina A.Ş.",
          partyType: "customer",
        },
        adminId,
      );
      customerAlfaId = alfaCreated.partyId;
      const betaCreated = await createCounterparty(
        ownerPool,
        {
          name: "Beta Takım Çelik Ltd. Şti.",
          partyType: "vendor",
        },
        adminId,
      );
      vendorBetaId = betaCreated.partyId;
    });

    afterAll(async () => {
      await getPool().end().catch(() => undefined);
      await ownerPool?.end().catch(() => undefined);
    });

    it("B.1: FIN-03 tanımsız açılış kilidi, 36 aylık ufuk (ensureWindow + horizonCards), zincir sürekliliği ve 05_NAKIT_AKISI / legacy kaynak mutabakatı çalışır", async () => {
      await wipeF42DomainTables(ownerPool);
      const todayISO = "2026-11-15";
      const synthTryIban = oraMakeSyntheticTrIban("00015", "00000000000420001");
      const synthUsdIban = oraMakeSyntheticTrIban("00062", "00000000000420002");

      // 1) FIN-03: Aktif TRY hesabının açılış bakiyesi NULL iken devir ve kapanış sahte 0 OLAMAZ
      const tryAcct = await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          name: "Ana Vadesiz TL",
          accountType: "bank_account",
          currency: "TRY",
          openingBalance: null,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: synthTryIban,
        },
        adminId,
      );
      await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          name: "İhracat Döviz USD",
          accountType: "bank_account",
          currency: "USD",
          openingBalance: 25_000,
          openingBalanceDate: "2026-11-01",
          bankName: "Garanti BBVA",
          iban: synthUsdIban,
        },
        adminId,
      );

      // V2 05_NAKIT_AKISI satırı eklense bile FIN-03 NULL kilidi sızdırmamalı
      const wbNullTest = await buildTemplateWorkbook();
      const ws05 = wbNullTest.getWorksheet("05_NAKIT_AKISI")!;
      ws05.addRow([
        "CF-F42-01",
        "2026-11",
        "2026-11-10",
        "customer_income",
        "Alfa Hassas Makina A.Ş.",
        "Satış",
        "Kasım tahsilat planı",
        "inflow",
        15_000,
        "TRY",
        "planlanan",
        null,
      ]);
      ws05.addRow([
        "CF-F42-02",
        "2026-11",
        "2026-11-12",
        "customer_income",
        "Alfa Hassas Makina A.Ş.",
        "İhracat",
        "USD tahsilat notu",
        "inflow",
        1_200,
        "USD",
        "planlanan",
        null,
      ]);
      const parsed05 = parseWorkbook(wbNullTest);
      expect(parsed05.schemaDetected).toBe(true);
      const mapClient = await ownerPool.connect();
      try {
        await mapClient.query("begin");
        await mapWorkbook(mapClient, parsed05, {
          filename: "f42-05-nakit.xlsx",
          actorId: adminId,
        });
        await mapClient.query("commit");
      } finally {
        mapClient.release();
      }

      const nullOpeningRes = await loadHybridCashMonths(ownerPool, todayISO);
      expect(nullOpeningRes.hasUnknownOpeningBalances).toBe(true);
      expect(nullOpeningRes.unknownOpeningCount).toBe(1);
      expect(nullOpeningRes.foreignAccountCount).toBe(1);
      expect(nullOpeningRes.foreignCurrencies).toEqual(["USD"]);
      for (const m of nullOpeningRes.months) {
        expect(m.opening).toBeNull();
        expect(m.closing).toBeNull();
      }

      // SSR kontrolü: /cashflow, /cashflow/monthly ve /cashflow/2026-11 FIN-03 uyarısını ve döviz ayrımını gösterir
      mockedRole = "finance_manager";
      mockedUserId = managerId;
      const [overviewHtmlNull, monthlyHtmlNull, detailHtmlNull] = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => [
          renderToStaticMarkup(await CashflowOverview({ searchParams: Promise.resolve({}) })),
          renderToStaticMarkup(await MonthlyCashflow()),
          renderToStaticMarkup(
            await CashflowMonthPage({
              params: Promise.resolve({ monthId: "2026-11" }),
              searchParams: Promise.resolve({}),
            }),
          ),
        ],
      );
      expect(overviewHtmlNull).toContain("FIN-03 Açılış Bakiyesi Kilidi");
      expect(overviewHtmlNull).toContain("G06: USD ayrı izlenir");
      expect(monthlyHtmlNull).toContain("FIN-03 Açılış Bakiyesi Kilidi");
      expect(monthlyHtmlNull).toContain("G06: USD döviz hesapları ayrı izlenir");
      expect(detailHtmlNull).toContain("FIN-03 Açılış Bakiyesi Kilidi");
      // İçe aktarılan 1.200 USD kalem TL olarak DEĞİL, USD olarak biçimlenir (G06)
      expect(detailHtmlNull).toContain("1.200,00 USD");

      // 2) Açılış bakiyesini 100.000,00 TRY olarak tanımla ve 36 aylık tekrarlayan ödeme üret
      await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          cashAccountId: tryAcct.cashAccountId,
          name: "Ana Vadesiz TL",
          accountType: "bank_account",
          currency: "TRY",
          openingBalance: 100_000,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: synthTryIban,
        },
        adminId,
      );

      const payClient = await ownerPool.connect();
      try {
        await payClient.query("begin");
        await createPaymentWithClient(
          payClient,
          {
            name: "Fabrika Kira Ödemesi",
            recurrence_type: "monthly",
            due_day: 18,
            default_amount: 2_500,
            currency: "TRY",
            direction: "outflow",
          },
          todayISO,
          adminId,
        );
        await payClient.query("commit");
      } finally {
        payClient.release();
      }

      const generated = await ensureWindow(ownerPool, todayISO, adminId, 36);
      expect(generated.length).toBeGreaterThanOrEqual(36);

      const hybrid36 = await loadHybridCashMonths(ownerPool, todayISO);
      expect(hybrid36.hasUnknownOpeningBalances).toBe(false);
      expect(hybrid36.unknownOpeningCount).toBe(0);

      const forwardMonths = hybrid36.months.filter((m) => m.monthStart >= "2026-11-01");
      expect(forwardMonths.length).toBeGreaterThanOrEqual(36);

      // 3, 6, 12, 24 ve 36 aylık ufuk kartlarının HİÇBİRİ kesilmez (truncated === false)
      const cards = horizonCards(hybrid36.months, "2026-11-01");
      expect(cards.map((c) => c.horizonMonths)).toEqual([3, 6, 12, 24, 36]);
      for (const c of cards) {
        expect(c.truncated).toBe(false);
        expect(c.missingCount).toBe(0);
      }

      // Saf BigInt oracle ile 36 aylık zincir sürekliliği kontrolü (0 kırık, 0 ay boşluğu)
      const continuity = findContinuityIssues(forwardMonths.slice(0, 36));
      expect(continuity.breaks).toEqual([]);
      expect(continuity.gaps).toEqual([]);

      const oraChain = oraMonthlyChain(
        oraToKurus(100_000),
        forwardMonths.slice(0, 36).map((m) => ({
          ym: m.ym,
          inflowKurus: oraToKurus(m.income ?? 0),
          outflowKurus: oraToKurus(m.expense ?? 0),
        })),
      );
      for (let i = 0; i < 36; i++) {
        const actual = forwardMonths[i]!;
        const expected = oraChain[i]!;
        expect(oraToKurus(actual.opening!)).toBe(expected.openingKurus);
        expect(oraToKurus(actual.closing!)).toBe(expected.closingKurus);
      }
      const card36 = cards.find((c) => c.horizonMonths === 36)!;
      expect(oraToKurus(card36.endClosing!)).toBe(oraChain[35]!.closingKurus);

      // 3) Legacy monthly_cashflow kaynak sayfası mutabakatı (`mapCashflowMonths` + `validateContinuity` + `writeSnapshots`)
      await wipeF42DomainTables(ownerPool);
      const wbRes = await ownerPool.query<{ id: string }>(
        `insert into public.source_workbooks (original_filename, status) values ('legacy-nakit-f42.xlsx', 'parsed') returning id::text as id`,
      );
      const legacyWbId = wbRes.rows[0]!.id;

      const seedLegacyMonthSheet = async (
        idx: number,
        sheetName: string,
        opening: number,
        inflowLine: number,
        outflowLine: number,
      ) => {
        const delta = inflowLine - outflowLine;
        const closing = opening + delta;
        const sh = await ownerPool.query<{ id: string }>(
          `insert into public.source_sheets (workbook_id, sheet_name, sheet_index, detected_type)
           values ($1, $2, $3, 'monthly_cashflow') returning id::text as id`,
          [legacyWbId, sheetName, idx],
        );
        const shId = sh.rows[0]!.id;
        const cellS = (v: string) => ({ v, t: "s" as const });
        const cellN = (v: number) => ({ v, t: "n" as const });
        await ownerPool.query(
          `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json, mapping_status)
           values
             ($1, $2, 1, $3::jsonb, 'unmapped'),
             ($1, $2, 4, $4::jsonb, 'unmapped'),
             ($1, $2, 5, $5::jsonb, 'unmapped')`,
          [
            legacyWbId,
            shId,
            JSON.stringify({
              A: cellS("DEVİR"),
              B: cellN(opening),
              C: cellS("GELİR"),
              D: cellN(inflowLine),
              E: cellS("GİDER"),
              F: cellN(outflowLine),
              G: cellS("FARK"),
              H: cellN(delta),
              I: cellS("KASA"),
              J: cellN(closing),
            }),
            JSON.stringify({ A: cellS("MÜŞTERİ TAHSİLATI"), B: cellN(inflowLine) }),
            JSON.stringify({ E: cellS("TEDARİKÇİ ÖDEMESİ"), F: cellN(outflowLine) }),
          ],
        );
      };

      await seedLegacyMonthSheet(0, "OCAK 2026 NAKİT AKIŞ", 100_000, 45_000.25, 18_500.1);
      await seedLegacyMonthSheet(1, "ŞUBAT 2026 NAKİT AKIŞ", 126_500.15, 32_100.85, 20_600);

      const mapRes = await mapCashflowMonths(ownerPool, legacyWbId, adminId);
      expect(mapRes.monthsCreated).toBe(2);
      expect(mapRes.linesCreated).toBe(4);

      const valRes = await validateContinuity(ownerPool);
      expect(valRes).toEqual({ breaks: 0, gaps: 0, newReviews: 0 });

      const mappedMonths = await loadCashMonths(ownerPool);
      const oraLegacy = oraMonthlyChain(oraToKurus("100000.00"), [
        { ym: "2026-01", inflowKurus: oraToKurus("45000.25"), outflowKurus: oraToKurus("18500.10") },
        { ym: "2026-02", inflowKurus: oraToKurus("32100.85"), outflowKurus: oraToKurus("20600.00") },
      ]);
      expect(mappedMonths).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        expect(oraToKurus(mappedMonths[i]!.opening!)).toBe(oraLegacy[i]!.openingKurus);
        expect(oraToKurus(mappedMonths[i]!.income!)).toBe(oraLegacy[i]!.inflowKurus);
        expect(oraToKurus(mappedMonths[i]!.expense!)).toBe(oraLegacy[i]!.outflowKurus);
        expect(oraToKurus(mappedMonths[i]!.closing!)).toBe(oraLegacy[i]!.closingKurus);
      }

      const snapCount = await writeSnapshots(ownerPool, "2026-01-15");
      expect(snapCount).toBe(5);
    });

    it("B.2: /cashflow/[monthId] var olmayan geçerli UUID için notFound() fırlatır ve tüzel kişilikler arası (CSG-04) dönem/detay sızıntısını engeller", async () => {
      await wipeF42DomainTables(ownerPool);

      const missingUuid = "00000000-0000-4000-8000-00000000dead";
      const missingDetail = await loadHybridMonthDetail(ownerPool, missingUuid, "2026-11-28");
      expect(missingDetail).toBeNull();

      mockedRole = "finance_manager";
      mockedUserId = managerId;
      await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => {
          await expect(
            CashflowMonthPage({
              params: Promise.resolve({ monthId: missingUuid }),
              searchParams: Promise.resolve({}),
            }),
          ).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/i);
        },
      );

      // HQ içinde 2026-09 dönemini kilitle ve legacy cashflow_months satırı oluştur
      const hqCmRes = await ownerPool.query<{ id: string }>(
        `insert into public.cashflow_months
           (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status)
         values ('2026-09-01', 50000, 10000, 4000, 6000, 56000, 'reviewed')
         returning id::text as id`,
      );
      const hqCashflowMonthUuid = hqCmRes.rows[0]!.id;

      await withRoleScopedPool(
        ownerPool,
        { role: "finance_manager", userId: managerId, legalEntityId: hqEntityId },
        async (hqPool) => {
          await lockCashflowPeriod(
            hqPool,
            { monthId: "2026-09", notes: "HQ Eylül kapanışı" },
            { id: managerId, role: "finance_manager" },
          );
        },
      );

      const hqApRes = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.accounting_periods where period_month = '2026-09-01' and legal_entity_id = $1`,
        [hqEntityId],
      );
      const hqAccountingPeriodUuid = hqApRes.rows[0]!.id;

      // İkincil tüzel kişilik (MAS-SUB) oluştur
      const subRes = await ownerPool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, is_default, is_active)
         values ('MAS-SUB-F42', 'MAS Yan Sanayi A.Ş.', false, true)
         returning id::text as id`,
      );
      const subEntityId = subRes.rows[0]!.id;

      await withRoleScopedPool(
        ownerPool,
        { role: "finance_manager", userId: managerId, legalEntityId: subEntityId },
        async (subPool) => {
          // HQ UUID'leri MAS-SUB altından GÖRÜLEMEZ
          const leakByCmId = await loadHybridMonthDetail(subPool, hqCashflowMonthUuid, "2026-11-28");
          expect(leakByCmId).toBeNull();
          const leakByApId = await loadHybridMonthDetail(subPool, hqAccountingPeriodUuid, "2026-11-28");
          expect(leakByApId).toBeNull();

          await expect(
            evaluatePeriodCloseReadiness(subPool, hqCashflowMonthUuid),
          ).rejects.toThrow(DomainError);
          await expect(
            evaluatePeriodCloseReadiness(subPool, hqAccountingPeriodUuid),
          ).rejects.toThrow(DomainError);

          // MAS-SUB için 2026-09 dönemi kendi kapsamında 'open' kalır (HQ kilidi sızmaz)
          const subReadiness = await evaluatePeriodCloseReadiness(subPool, "2026-09");
          expect(subReadiness.status).toBe("open");
        },
      );
    });

    it("B.3: Ortak takvim ayında (2026-12) her aktif iş olayı 13 Haftalık Tahmin ve Aylık Hibrit yüzeylerde TAM BİR KEZ sayılır (0 çift sayım, 0 kayıp)", async () => {
      await wipeF42DomainTables(ownerPool);

      // Pazartesi çıpası: 2026-11-30 -> 13 haftalık pencere [2026-11-30 .. 2027-02-28].
      // Aralık 2026'nın 31 gününün TAMAMI [2026-12-01 .. 2026-12-31] her iki ufukta da yer alır!
      const asOfMonday = "2026-11-30";
      const synthIban1 = oraMakeSyntheticTrIban("00015", "00000000000420011");
      const synthIban2 = oraMakeSyntheticTrIban("00046", "00000000000420012");

      const acctMain = await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          name: "Merkez Vadesiz TL",
          accountType: "bank_account",
          currency: "TRY",
          openingBalance: 100_000,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: synthIban1,
        },
        adminId,
      );
      const acctSub = await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          name: "Operasyon Vadesiz TL",
          accountType: "bank_account",
          currency: "TRY",
          openingBalance: 0,
          openingBalanceDate: "2026-11-01",
          bankName: "Akbank",
          iban: synthIban2,
        },
        adminId,
      );

      // Kasım 2026 gerçekleşen banka hareketleri: +30.000 tahsilat, -12.000 ödeme,
      // ±25.000 hesaplar arası virman (own_transfer -> HARİÇ) ve -9.999 ignored (HARİÇ)
      // => Kasım sonu / Aralık başı devir (G04): 100.000 + 30.000 - 12.000 = 118.000,00 TRY
      await ownerPool.query(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, category, status, ignored_reason, transaction_kind, dedupe_hash)
         values
           ($1, '2026-11-10',  30000.00, 'TRY', 'Kasım müşteri tahsilatı', 'customer_receipt', 'unmatched', null, 'standard', 'f42-nov-in'),
           ($1, '2026-11-18', -12000.00, 'TRY', 'Kasım tedarikçi ödemesi', 'supplier_payment', 'unmatched', null, 'standard', 'f42-nov-out'),
           ($1, '2026-11-20', -25000.00, 'TRY', 'Virman çıkış', 'transfer', 'unmatched', null, 'own_transfer', 'f42-nov-tr-out'),
           ($2, '2026-11-20',  25000.00, 'TRY', 'Virman giriş', 'transfer', 'unmatched', null, 'own_transfer', 'f42-nov-tr-in'),
           ($1, '2026-11-22',  -9999.00, 'TRY', 'İptal/yoksayılan satır', 'other', 'ignored', 'Mükerrer test satırı iptali', 'standard', 'f42-nov-ign')`,
        [acctMain.cashAccountId, acctSub.cashAccountId],
      );

      // Aralık 2026 ortak dönem iş olayları:
      // 1) Açık satış faturası (+42.500,75 TRY) + buna bağlı ödeme sözü (promise_to_pay -> ÇİFT SAYILMAMALI!)
      const arCreated = await createInvoice(
        ownerPool,
        {
          direction: "sales",
          invoiceNo: "F42-AR-2026-001",
          partyId: customerAlfaId,
          issueDate: "2026-11-25",
          dueDate: "2026-12-08",
          currency: "TRY",
          lines: [
            {
              description: "Hassas CNC işleme hizmeti",
              quantity: 1,
              unitPrice: 42_500.75,
              taxRate: 0,
            },
          ],
        },
        adminId,
      );
      const arInvId = arCreated.invoiceId;
      await changeInvoiceStatus(ownerPool, { invoiceId: arInvId, status: "open" }, adminId);
      await ownerPool.query(
        `insert into public.promise_to_pay
           (party_id, invoice_id, promised_date, promised_amount, currency, status, created_by)
         values ($1, $2, '2026-12-08', 42500.75, 'TRY', 'pending', $3)`,
        [customerAlfaId, arInvId, adminId],
      );

      // 2) Tevkifatlı alış faturası: gross = 24.000,00 TRY, stopaj/tevkifat = 4.000,00 TRY -> payable_amount = 20.000,00 TRY
      const apTevkifatRes = await ownerPool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, income_tax_withholding_total, payable_amount, paid_amount, status, legal_entity_id)
         values
           ('purchase', 'F42-AP-TEVK-001', $1, '2026-11-26', '2026-12-11', 'TRY',
            20000.00, 4000.00, 24000.00, 4000.00, 20000.00, 0.00, 'open', $2)
         returning id::text as id`,
        [vendorBetaId, hqEntityId],
      );
      const apTevkifatId = apTevkifatRes.rows[0]!.id;

      // 3) Çeke bağlanmış açık alış faturası (15.000,00 TRY) + bağlı verilen çek (-15.000,00 TRY) -> Faz 44 tekil sayım!
      const apCheckLinkedRes = await ownerPool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, paid_amount, status, legal_entity_id)
         values
           ('purchase', 'F42-AP-CHK-002', $1, '2026-11-27', '2026-12-16', 'TRY',
            12500.00, 2500.00, 15000.00, 0.00, 'open', $2)
         returning id::text as id`,
        [vendorBetaId, hqEntityId],
      );
      const apCheckLinkedId = apCheckLinkedRes.rows[0]!.id;
      await ownerPool.query(
        `insert into public.checks
           (direction, serial_no, payee_party_id, payer_party_id, maturity_date, amount, signed_amount, currency, status, linked_invoice_id)
         values
           ('outflow', 'CHK-F42-LINKED', $1, null, '2026-12-16', 15000.00, -15000.00, 'TRY', 'planned', $2),
           ('inflow',  'CHK-F42-FREE',   null, $3, '2026-12-18', 18250.25,  18250.25, 'TRY', 'planned', null)`,
        [vendorBetaId, apCheckLinkedId, customerAlfaId],
      );

      // 4) Kısmi ödenmiş payment_instance (10.000 - 3.500 = 6.500,00 TRY kalan, G03),
      //    NULL tutarlı payment_instance (G02 -> 0 sayılmaz, unknown) ve 0,00 TRY payment_instance
      const payParentRes = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, direction, status)
         values ('Aralık Operasyon Gideri', 'one_off', 21, 10000.00, 'TRY', 'outflow', 'active')
         returning id::text as id`,
      );
      const payParentId = payParentRes.rows[0]!.id;
      await ownerPool.query(
        `insert into public.payment_instances
           (payment_id, instance_month, due_date, amount, paid_amount, paid_at, currency, amount_status, direction, status)
         values
           ($1, '2026-12-01', '2026-12-21', 10000.00, 3500.00, '2026-11-28T10:00:00Z', 'TRY', 'known', 'outflow', 'partial'),
           (null, '2026-12-01', '2026-12-22', null, null, null, 'TRY', 'missing', 'outflow', 'unpaid'),
           (null, '2026-12-01', '2026-12-23', 0.00, null, null, 'TRY', 'known', 'outflow', 'unpaid')`,
        [payParentId],
      );

      // 5) Açık kredi taksiti (-9.400,50 TRY)
      const loanRes = await ownerPool.query<{ id: string }>(
        `insert into public.loans (name, principal, currency, term_months, status)
         values ('CNC Yatırım Kredisi', 250000.00, 'TRY', 24, 'active')
         returning id::text as id`,
      );
      await ownerPool.query(
        `insert into public.loan_installments
           (loan_id, installment_no, due_date, principal_component, interest_component, tax_component, amount, status)
         values ($1, 1, '2026-12-24', 7500.00, 1500.50, 400.00, 9400.50, 'planned')`,
        [loanRes.rows[0]!.id],
      );

      // 6) Arşivlenmiş / şüpheli alacak faturası (0051 bad_debt_at) ve 09_SIPARISLER açık siparişi -> 0,00 TRY etki!
      await ownerPool.query(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, paid_amount, status, archived_at,
            bad_debt_at, bad_debt_reason, bad_debt_by, legal_entity_id)
         values
           ('sales', 'F42-BAD-001', $1, '2026-11-15', '2026-12-25', 'TRY', 12000, 0, 12000, 0, 'open', null,
            now(), 'Şüpheli alacak karşılığı ayrıldı', $3, $2),
           ('sales', 'F42-ARC-002', $1, '2026-11-15', '2026-12-25', 'TRY', 9600, 0, 9600, 0, 'open', now(),
            null, null, null, $2)`,
        [customerAlfaId, hqEntityId, adminId],
      );
      await ownerPool.query(
        `insert into public.orders (code, party_id, order_date, expected_delivery_date, order_amount, currency, fulfillment_stage)
         values ('ORD-F42-DEC', $1, '2026-11-28', '2026-12-26', 88000.00, 'TRY', 'open')`,
        [customerAlfaId],
      );

      // Bağımsız Saf BigInt Oracle hesabı:
      const seededEvents: OraSeededEvent[] = [
        { kind: "bank_txn", date: "2026-11-10", signedKurus: oraToKurus("30000.00"), status: "matched", txnKind: "commercial" },
        { kind: "bank_txn", date: "2026-11-18", signedKurus: oraToKurus("-12000.00"), status: "matched", txnKind: "commercial" },
        { kind: "bank_txn", date: "2026-11-20", signedKurus: oraToKurus("-25000.00"), status: "matched", txnKind: "own_transfer" },
        { kind: "bank_txn", date: "2026-11-20", signedKurus: oraToKurus("25000.00"), status: "matched", txnKind: "own_transfer" },
        { kind: "bank_txn", date: "2026-11-22", signedKurus: oraToKurus("-9999.00"), status: "ignored", txnKind: "commercial" },
        {
          kind: "invoice",
          id: arInvId,
          dueDate: "2026-12-08",
          direction: "sales",
          grossKurus: oraToKurus("42500.75"),
          payableKurus: null,
          paidKurus: BI_0,
          status: "open",
          archived: false,
        },
        {
          kind: "promise_to_pay",
          promisedDate: "2026-12-08",
          promisedKurus: oraToKurus("42500.75"),
          linkedOpenInvoiceId: arInvId,
        },
        {
          kind: "invoice",
          id: apTevkifatId,
          dueDate: "2026-12-11",
          direction: "purchase",
          grossKurus: oraToKurus("24000.00"),
          payableKurus: oraToKurus("20000.00"),
          paidKurus: BI_0,
          status: "open",
          archived: false,
        },
        {
          kind: "invoice",
          id: apCheckLinkedId,
          dueDate: "2026-12-16",
          direction: "purchase",
          grossKurus: oraToKurus("15000.00"),
          payableKurus: null,
          paidKurus: BI_0,
          status: "open",
          archived: false,
        },
        {
          kind: "check",
          dueDate: "2026-12-16",
          signedKurus: oraToKurus("-15000.00"),
          status: "planned",
          linkedInvoiceId: apCheckLinkedId,
        },
        {
          kind: "check",
          dueDate: "2026-12-18",
          signedKurus: oraToKurus("18250.25"),
          status: "planned",
          linkedInvoiceId: null,
        },
        {
          kind: "payment_instance",
          dueDate: "2026-12-21",
          direction: "outflow",
          amountKurus: oraToKurus("10000.00"),
          paidKurus: oraToKurus("3500.00"),
          status: "partial",
        },
        {
          kind: "payment_instance",
          dueDate: "2026-12-22",
          direction: "outflow",
          amountKurus: null,
          paidKurus: BI_0,
          status: "unpaid",
        },
        {
          kind: "payment_instance",
          dueDate: "2026-12-23",
          direction: "outflow",
          amountKurus: BI_0,
          paidKurus: BI_0,
          status: "unpaid",
        },
        {
          kind: "loan_installment",
          dueDate: "2026-12-24",
          totalKurus: oraToKurus("9400.50"),
          paidKurus: BI_0,
          status: "planned",
        },
        {
          kind: "invoice",
          id: "bad-debt-ignored",
          dueDate: "2026-12-25",
          direction: "sales",
          grossKurus: oraToKurus("12000.00"),
          payableKurus: null,
          paidKurus: BI_0,
          status: "open",
          archived: false,
          badDebtFlagged: true,
        },
        {
          kind: "invoice",
          id: "archived-ignored",
          dueDate: "2026-12-25",
          direction: "sales",
          grossKurus: oraToKurus("9600.00"),
          payableKurus: null,
          paidKurus: BI_0,
          status: "open",
          archived: true,
        },
        {
          kind: "order",
          expectedDate: "2026-12-26",
          totalKurus: oraToKurus("88000.00"),
        },
      ];

      const oraNov = oraSingleCountWindow(seededEvents, "2026-11-01", "2026-11-30");
      const oraDec = oraSingleCountWindow(seededEvents, "2026-12-01", "2026-12-31");
      const oraDecOpeningKurus = oraToKurus("100000.00") + oraNov.netKurus;
      const oraDecClosingKurus = oraDecOpeningKurus + oraDec.netKurus;

      expect(oraFromKurus(oraDecOpeningKurus)).toBe(118_000);
      expect(oraFromKurus(oraDec.inflowKurus)).toBe(60_751);
      expect(oraFromKurus(oraDec.outflowKurus)).toBe(50_900.5);
      expect(oraFromKurus(oraDec.netKurus)).toBe(9_850.5);
      expect(oraFromKurus(oraDecClosingKurus)).toBe(127_850.5);
      expect(oraDec.unknownItemCount).toBe(1);

      // Yüzey 1: 13 Haftalık Doğrudan Nakit Tahmini (F4.1 motoru)
      const rolling13w = await buildAutoSeeded13WeekForecast(ownerPool, {
        asOfDate: asOfMonday,
        currency: "TRY",
      });
      expect(oraToKurus(rolling13w.openingCash!)).toBe(oraDecOpeningKurus);

      const dec13wLines = rolling13w.weeks
        .flatMap((w) => w.lines)
        .filter((l) => l.dueDate >= "2026-12-01" && l.dueDate <= "2026-12-31");
      let r13InflowKurus = BI_0;
      let r13OutflowKurus = BI_0;
      for (const l of dec13wLines) {
        if (l.direction === "inflow") r13InflowKurus += oraToKurus(l.amount);
        else r13OutflowKurus += oraToKurus(l.amount);
      }
      expect(r13InflowKurus).toBe(oraDec.inflowKurus);
      expect(r13OutflowKurus).toBe(oraDec.outflowKurus);

      // Yüzey 2: Aylık Hibrit Özet (`loadHybridCashMonths`)
      const hybridMonths = await loadHybridCashMonths(ownerPool, asOfMonday);
      const novMonth = hybridMonths.months.find((m) => m.ym === "2026-11")!;
      const decMonth = hybridMonths.months.find((m) => m.ym === "2026-12")!;
      expect(oraToKurus(novMonth.opening!)).toBe(oraToKurus("100000.00"));
      expect(oraToKurus(novMonth.income!)).toBe(oraNov.inflowKurus);
      expect(oraToKurus(novMonth.expense!)).toBe(oraNov.outflowKurus);
      expect(oraToKurus(novMonth.closing!)).toBe(oraDecOpeningKurus);

      expect(oraToKurus(decMonth.opening!)).toBe(oraDecOpeningKurus);
      expect(oraToKurus(decMonth.income!)).toBe(oraDec.inflowKurus);
      expect(oraToKurus(decMonth.expense!)).toBe(oraDec.outflowKurus);
      expect(oraToKurus(decMonth.closing!)).toBe(oraDecClosingKurus);

      // Yüzey 3: Ay Detayı (`loadHybridMonthDetail` — hem tablo satırları hem günlük grafik serisi!)
      const decDetail = await loadHybridMonthDetail(ownerPool, "2026-12", asOfMonday);
      expect(decDetail).not.toBeNull();
      expect(oraToKurus(decDetail!.opening!)).toBe(oraDecOpeningKurus);
      expect(oraToKurus(decDetail!.income!)).toBe(oraDec.inflowKurus);
      expect(oraToKurus(decDetail!.expense!)).toBe(oraDec.outflowKurus);
      expect(oraToKurus(decDetail!.delta!)).toBe(oraDec.netKurus);
      expect(oraToKurus(decDetail!.closing!)).toBe(oraDecClosingKurus);

      let detailInflowKurus = BI_0;
      let detailOutflowKurus = BI_0;
      for (const line of decDetail!.liveLines) {
        const k = oraToKurus(line.amountSigned);
        if (k >= BI_0) detailInflowKurus += k;
        else detailOutflowKurus += -k;
      }
      expect(detailInflowKurus).toBe(oraDec.inflowKurus);
      expect(detailOutflowKurus).toBe(oraDec.outflowKurus);

      const chartInSeries = decDetail!.dailyChartModel.series.find((s) => s.id === "inflow")!;
      const chartOutSeries = decDetail!.dailyChartModel.series.find((s) => s.id === "outflow")!;
      const chartInKurus = chartInSeries.points.reduce(
        (acc, p) => acc + oraToKurus(p.value ?? 0),
        BI_0,
      );
      const chartOutKurus = chartOutSeries.points.reduce(
        (acc, p) => acc + oraToKurus(p.value ?? 0),
        BI_0,
      );
      expect(chartInKurus).toBe(oraDec.inflowKurus);
      expect(chartOutKurus).toBe(oraDec.outflowKurus);
    });

    it("B.4: 12_BUTCE V2 içe aktarımı, Maker-Checker onayı, /cashflow/budget sapma & G02 BLANK != ZERO ve /cashflow/concentration G06 döviz kalkanı çalışır", async () => {
      await wipeF42DomainTables(ownerPool);

      // 1) V2 12_BUTCE çalışma kitabını üret ve içeri aktar
      const wb = await buildTemplateWorkbook();
      const ws12 = wb.getWorksheet("12_BUTCE")!;
      // Satır 1: 2026-11 Enerji Gideri 50.000,00 TRY (gerçekleşen: 54.250,40 TRY -> over_budget, +4.250,40)
      ws12.addRow([
        "BDG-F42-01",
        "2026-11",
        "Enerji",
        null,
        "expense",
        50_000,
        "TRY",
        "base_case",
        "Kasım elektrik bütçesi",
      ]);
      // Satır 2: 2026-11 Hammadde USD 2.000,00 USD (TRY toplamına 1:1 EKLENMEMELİ!)
      ws12.addRow([
        "BDG-F42-02",
        "2026-11",
        "Hammadde",
        null,
        "expense",
        2_000,
        "USD",
        "base_case",
        "İthal çelik bütçesi",
      ]);
      // Satır 3: 2026-12 Pazarlama 0,00 TRY (gerçek 0,00 bütçe != NULL; 0,00 gerçekleşen ödeme ile within_budget)
      ws12.addRow([
        "BDG-F42-03",
        "2026-12",
        "Pazarlama",
        null,
        "expense",
        0,
        "TRY",
        "base_case",
        "Aralık dondurulmuş pazarlama bütçesi",
      ]);
      // Satır 4: 2027-01 Ar-Ge 30.000,00 TRY (henüz gerçekleşen yok -> actual_amount = NULL, not_measured — G02!)
      ws12.addRow([
        "BDG-F42-04",
        "2027-01",
        "Ar-Ge",
        null,
        "expense",
        30_000,
        "TRY",
        "base_case",
        "Ocak Ar-Ge bütçesi",
      ]);

      const parsed = parseWorkbook(wb);
      expect(parsed.schemaDetected).toBe(true);
      expect(parsed.totals.rejected).toBe(0);

      const client = await ownerPool.connect();
      try {
        await client.query("begin");
        const mapped = await mapWorkbook(client, parsed, {
          filename: "f42-12-butce.xlsx",
          actorId: operatorId,
        });
        expect(mapped.perTable.budget_lines?.inserted).toBe(4);
        // Maker-checker testi için oluşturan kullanıcıyı kaydet
        await client.query(`update public.budget_lines set created_by = $1`, [operatorId]);
        await client.query("commit");
      } finally {
        client.release();
      }

      const bRes = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.budgets where name = 'base_case' and fiscal_year = 2026 limit 1`,
      );
      const budget2026Id = bRes.rows[0]!.id;
      const b2027Res = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.budgets where name = 'base_case' and fiscal_year = 2027 limit 1`,
      );
      const budget2027Id = b2027Res.rows[0]!.id;

      // Maker ≠ Checker: kendi oluşturduğu taslağı operator onaylayamaz
      await expect(
        approveBudgetVersion(ownerPool, { budgetId: budget2026Id }, operatorId),
      ).rejects.toThrow(DomainError);

      // İkinci göz (finance_manager) onaylar
      const app2026 = await approveBudgetVersion(ownerPool, { budgetId: budget2026Id }, managerId);
      expect(app2026.approvedCount).toBe(3);
      const app2027 = await approveBudgetVersion(ownerPool, { budgetId: budget2027Id }, managerId);
      expect(app2027.approvedCount).toBe(1);

      // Kategori bazlı gerçekleşen ödemeleri ekle:
      // - Enerji (2026-11): 54.250,40 TRY ödendi
      // - Pazarlama (2026-12): 0,00 TRY ödendi (gerçek sıfır!)
      // - Ar-Ge (2027-01): HİÇ ödeme yok -> NULL ('not_measured')
      const cats = await ownerPool.query<{ id: string; name: string }>(
        `select id::text as id, name from public.categories where name in ('Enerji', 'Pazarlama')`,
      );
      const catByName = new Map(cats.rows.map((c) => [c.name, c.id]));

      const pEnerji = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, direction, status, category_id)
         values ('TEDAŞ Elektrik Faturası', 'one_off', 15, 54250.40, 'TRY', 'outflow', 'active', $1)
         returning id::text as id`,
        [catByName.get("Enerji")!],
      );
      await ownerPool.query(
        `insert into public.payment_instances
           (payment_id, instance_month, due_date, amount, paid_amount, currency, amount_status, direction, status, paid_at)
         values ($1, '2026-11-01', '2026-11-15', 54250.40, 54250.40, 'TRY', 'known', 'outflow', 'paid', '2026-11-15T10:00:00Z')`,
        [pEnerji.rows[0]!.id],
      );

      const pPazarlama = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, direction, status, category_id)
         values ('Aralık Sıfır Kampanya', 'one_off', 10, 0.00, 'TRY', 'outflow', 'active', $1)
         returning id::text as id`,
        [catByName.get("Pazarlama")!],
      );
      await ownerPool.query(
        `insert into public.payment_instances
           (payment_id, instance_month, due_date, amount, paid_amount, currency, amount_status, direction, status, paid_at)
         values ($1, '2026-12-01', '2026-12-10', 0.00, 0.00, 'TRY', 'known', 'outflow', 'paid', '2026-12-10T10:00:00Z')`,
        [pPazarlama.rows[0]!.id],
      );

      // Manuel createBudget + createBudgetLine dönem normalizasyonu (2026-11-19 -> 2026-11-01) kontrolü
      const manualBudgetId = await createBudget(
        ownerPool,
        { name: "F42 Manuel Kontrol Bütçesi", fiscalYear: 2026, periodKind: "monthly", currency: "try" },
        operatorId,
      );
      const manualLineId = await createBudgetLine(
        ownerPool,
        {
          budgetId: manualBudgetId,
          periodStart: "2026-11-19",
          direction: "income",
          amount: 25_000,
          currency: "try",
        },
        operatorId,
      );
      const normCheck = await ownerPool.query<{ period_start: string; currency: string }>(
        `select to_char(period_start, 'YYYY-MM-DD') as period_start, currency from public.budget_lines where id = $1`,
        [manualLineId],
      );
      expect(normCheck.rows[0]).toEqual({ period_start: "2026-11-01", currency: "TRY" });

      // Dövizli tahmin doğruluğu (USD forecast_accuracy para birimi testi)
      const usdForecastId = await createForecast(
        ownerPool,
        { name: "İhracat Tahmini USD", horizonKind: "weekly_13", anchorDate: "2026-11-23", currency: "USD" },
        operatorId,
      );
      const usdFlId = await createForecastLine(
        ownerPool,
        {
          forecastId: usdForecastId,
          periodStart: "2026-11-23",
          periodEnd: "2026-11-29",
          direction: "inflow",
          amount: 10_000,
          sourceKind: "contracted",
        },
        operatorId,
      );
      await approveBudgetVersion(ownerPool, { table: "forecast_lines", lineId: usdFlId }, managerId);
      await recordActual(ownerPool, { lineId: usdFlId, actualAmount: 9_500 }, operatorId);

      const accuracyRows = await loadForecastAccuracy(ownerPool);
      const usdAcc = accuracyRows.find((a) => a.forecastId === usdForecastId)!;
      expect(usdAcc.currency).toBe("USD");
      expect(oraToKurus(usdAcc.forecastTotal!)).toBe(oraToKurus("10000.00"));
      expect(oraToKurus(usdAcc.actualTotal!)).toBe(oraToKurus("9500.00"));

      // Bütçe vs Gerçekleşen SQL + TS + Bağımsız BigInt Oracle üçlü karşılaştırması
      const bvaAll = await loadBudgetVsActual(ownerPool);
      const recomputed = await loadVarianceRecomputed(ownerPool);
      for (const rec of recomputed) {
        expect(rec.sql.verdict).toBe(rec.ts.verdict);
        expect(rec.sql.amount).toBe(rec.ts.varianceAmount);
      }

      const rowEnerji = bvaAll.find((r) => r.periodStart === "2026-11-01" && r.currency === "TRY")!;
      const oraEnerji = oraBudgetVariance("expense", oraToKurus("50000.00"), oraToKurus("54250.40"));
      expect(oraToKurus(rowEnerji.budgetAmount)).toBe(oraToKurus("50000.00"));
      expect(oraToKurus(rowEnerji.actualAmount!)).toBe(oraToKurus("54250.40"));
      expect(oraToKurus(rowEnerji.varianceAmount!)).toBe(oraEnerji.varianceKurus);
      expect(rowEnerji.verdict).toBe(oraEnerji.verdict);
      expect(rowEnerji.verdict).toBe("over_budget");

      const rowPazarlama = bvaAll.find((r) => r.periodStart === "2026-12-01" && r.currency === "TRY")!;
      const oraPazarlama = oraBudgetVariance("expense", BI_0, BI_0);
      expect(oraToKurus(rowPazarlama.budgetAmount)).toBe(BI_0);
      expect(oraToKurus(rowPazarlama.actualAmount!)).toBe(BI_0);
      expect(oraToKurus(rowPazarlama.varianceAmount!)).toBe(oraPazarlama.varianceKurus);
      expect(rowPazarlama.verdict).toBe("within_budget");

      const rowArge = bvaAll.find((r) => r.periodStart === "2027-01-01" && r.currency === "TRY")!;
      const oraArge = oraBudgetVariance("expense", oraToKurus("30000.00"), null);
      expect(rowArge.actualAmount).toBeNull();
      expect(rowArge.varianceAmount).toBeNull();
      expect(rowArge.verdict).toBe(oraArge.verdict);
      expect(rowArge.verdict).toBe("not_measured");

      const summaries = await loadBudgetVarianceSummary(ownerPool);
      const sum2027 = summaries.find((s) => s.budgetId === budget2027Id)!;
      expect(sum2027.actualTotal).toBeNull();
      expect(sum2027.notMeasuredLines).toBe(1);

      // SSR kontrolü: /cashflow/budget (2.000 USD satırı 80.000,00 ₺ TRY toplamına KARIŞMAZ!) ve /cashflow/controls
      mockedRole = "finance_manager";
      mockedUserId = managerId;
      const [budgetHtml, controlsHtml] = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => [
          renderToStaticMarkup(await BudgetPage({ searchParams: Promise.resolve({}) })),
          renderToStaticMarkup(await CashflowControls({ searchParams: Promise.resolve({}) })),
        ],
      );
      // TRY toplam bütçe = 50.000 + 0 + 30.000 = 80.000 TL (2.000 USD karıştırılsaydı 82.000 TL olurdu!)
      expect(budgetHtml).toContain("80.000 TL");
      expect(budgetHtml).not.toContain("82.000");
      expect(budgetHtml).toContain("1 satır TRY-dışı — toplamda yok");
      expect(budgetHtml).toContain("10.000,00 USD");
      expect(budgetHtml).toContain("54.250,40 TL");
      expect(budgetHtml).toContain("4.250,40 TL");
      expect(budgetHtml).toContain("ölçülmedi");
      expect(budgetHtml).toContain("Bütçe oluştur");
      expect(budgetHtml).toContain("Taslak satır ekle");
      expect(budgetHtml).toContain("Tahmin kabı aç");
      expect(budgetHtml).toContain("Tahmin satırı ekle");
      expect(controlsHtml).toContain("Canlı Nakit Akışı");
      expect(controlsHtml).not.toContain("Kontrol sorgularının bir kısmı okunamadı");

      // 2) /cashflow/concentration G06 & DEC-F04-02 Çoklu Para Birimi Kalkanı:
      // 200 TRY + 100 USD satış faturası:
      // - Kur yokken (yalnız gelecek tarihli 2099 kuru varken): 200 TL + Kapsam Eksik (G06) + 100,00 USD (ASLA 300 TL 1:1 değil!)
      // - Güncel spot kur 30,0000 eklendiğinde: 200 + 100*30 = 3.200 TL ve Kapsam Eksik kaybolur!
      await ownerPool.query(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, paid_amount, status, legal_entity_id)
         values
           ('sales', 'F42-CONC-TRY', $1, '2026-11-10', '2026-12-10', 'TRY', 200.00, 40.00, 240.00, 0.00, 'open', $2),
           ('sales', 'F42-CONC-USD', $1, '2026-11-10', '2026-12-10', 'USD', 100.00,  0.00, 100.00, 0.00, 'open', $2)`,
        [customerAlfaId, hqEntityId],
      );
      await recordRate(
        ownerPool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rate: 99, rateDate: "2099-01-01", source: "manual" },
        adminId,
      );

      const concWithoutSpotHtml = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => renderToStaticMarkup(await CashflowConcentration()),
      );
      expect(concWithoutSpotHtml).toContain("200 TL");
      expect(concWithoutSpotHtml).not.toContain("300 TL");
      expect(concWithoutSpotHtml).not.toContain("10.100 TL");
      expect(concWithoutSpotHtml).toContain("Kapsam Eksik (G06)");
      expect(concWithoutSpotHtml).toContain("100,00 USD");

      await recordRate(
        ownerPool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rate: 30, rateDate: "2026-11-01", source: "tcmb" },
        adminId,
      );
      const oraConvertedTryKurus =
        oraToKurus("200.00") + oraMulKurusByRate4HalfUp(oraToKurus("100.00"), oraParseRate4("30.0000"));
      expect(oraFromKurus(oraConvertedTryKurus)).toBe(3_200);

      const concWithSpotHtml = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => renderToStaticMarkup(await CashflowConcentration()),
      );
      expect(concWithSpotHtml).toContain("3.200 TL");
      expect(concWithSpotHtml).not.toContain("Kapsam Eksik (G06)");

      // `cashflow_lines` yedek (fallback) yolunda da 1:1 EUR/TRY karışması engellenir (EUR kuru kayıtlı değilken)
      await wipeF42DomainTables(ownerPool);
      const cmFallback = await ownerPool.query<{ id: string }>(
        `insert into public.cashflow_months (month_start, status) values ('2026-11-01', 'draft') returning id::text as id`,
      );
      await ownerPool.query(
        `insert into public.cashflow_lines (cashflow_month_id, line_type, direction, party_id, label, amount, currency, amount_status)
         values
           ($1, 'customer_income', 'inflow', $2, 'Yurtiçi Tahsilat', 500.00, 'TRY', 'known'),
           ($1, 'customer_income', 'inflow', $2, 'Avrupa Tahsilat',  100.00, 'EUR', 'known')`,
        [cmFallback.rows[0]!.id, customerAlfaId],
      );
      const concFallbackHtml = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => renderToStaticMarkup(await CashflowConcentration()),
      );
      expect(concFallbackHtml).toContain("500 TL");
      expect(concFallbackHtml).not.toContain("600 TL");
      expect(concFallbackHtml).toContain("Kapsam Eksik (G06)");
      expect(concFallbackHtml).toContain("100,00 EUR");
    });

    it("B.5: Dönem Kapanışı (/cashflow/close), 5-rol RBAC, dondurulan dönemin (lock_fingerprint) yeni dönem hareketleri altında %100 deterministik kalması ve G07 İstanbul tetikleyici kilidi çalışır", async () => {
      await wipeF42DomainTables(ownerPool);

      const synthIban = oraMakeSyntheticTrIban("00015", "00000000000420099");
      const mainAcct = await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          name: "Ana Kapanış TL",
          accountType: "bank_account",
          currency: "TRY",
          openingBalance: 100_000,
          openingBalanceDate: "2026-10-01",
          bankName: "Vakıfbank",
          iban: synthIban,
        },
        adminId,
      );

      // Ekim 2026 gerçekleşen hareketler: +40.000,00 giriş, -15.000,00 çıkış => Kapanış = 125.000,00 TRY
      await ownerPool.query(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, category, status, transaction_kind, dedupe_hash)
         values
           ($1, '2026-10-10',  40000.00, 'TRY', 'Ekim tahsilat', 'customer_receipt', 'unmatched', 'standard', 'f42-oct-in'),
           ($1, '2026-10-20', -15000.00, 'TRY', 'Ekim ödeme', 'supplier_payment', 'unmatched', 'standard', 'f42-oct-out')`,
        [mainAcct.cashAccountId],
      );

      // Taslak fatura varken dönem kapanışı ENGEL verir (blockerCount = 1)
      const draftCreated = await createInvoice(
        ownerPool,
        {
          direction: "sales",
          invoiceNo: "F42-OCT-DRAFT",
          partyId: customerAlfaId,
          issueDate: "2026-10-15",
          dueDate: "2026-11-15",
          currency: "TRY",
          lines: [
            {
              description: "Ekim taslak satış kalemi",
              quantity: 1,
              unitPrice: 10_000,
              taxRate: 0.2,
            },
          ],
        },
        adminId,
      );
      const draftInvId = draftCreated.invoiceId;
      const blockedReadiness = await evaluatePeriodCloseReadiness(ownerPool, "2026-10");
      expect(blockedReadiness.readyToLock).toBe(false);
      expect(blockedReadiness.draftInvoiceCount).toBe(1);
      expect(blockedReadiness.blockerCount).toBe(1);
      await expect(
        lockCashflowPeriod(
          ownerPool,
          { monthId: "2026-10" },
          { id: managerId, role: "finance_manager" },
        ),
      ).rejects.toThrow(DomainError);

      // Taslak faturayı 'open' durumuna geçir -> engel kalkar
      await changeInvoiceStatus(ownerPool, { invoiceId: draftInvId, status: "open" }, adminId);
      const readyCheck = await evaluatePeriodCloseReadiness(ownerPool, "2026-10");
      expect(readyCheck.readyToLock).toBe(true);
      expect(readyCheck.blockerCount).toBe(0);

      // 5-rol RBAC kontrolü: viewer, finance_operator ve finance_approver kilitleyemez!
      for (const [role, uid] of [
        ["viewer", viewerId],
        ["finance_operator", operatorId],
        ["finance_approver", approverId],
      ] as const) {
        await withRoleScopedPool(
          ownerPool,
          { role, userId: uid, legalEntityId: hqEntityId },
          async (scopedPool) => {
            await expect(
              lockCashflowPeriod(scopedPool, { monthId: "2026-10" }, { id: uid, role }),
            ).rejects.toThrow(DomainError);
          },
        );
      }

      // finance_manager dönemi kilitler -> frozenMonth ve lock_fingerprint kaydedilir
      const lockRes1 = await withRoleScopedPool(
        ownerPool,
        { role: "finance_manager", userId: managerId, legalEntityId: hqEntityId },
        async (scopedPool) =>
          lockCashflowPeriod(
            scopedPool,
            { monthId: "2026-10", notes: "Ekim 2026 resmi dönem kapanışı" },
            { id: managerId, role: "finance_manager" },
          ),
      );
      expect(lockRes1.ym).toBe("2026-10");
      expect(lockRes1.lockFingerprint).toMatch(/^[0-9a-f]{24,64}$/);

      const frozenDetailAtLock = await loadHybridMonthDetail(ownerPool, "2026-10", "2026-10-31");
      expect(frozenDetailAtLock).not.toBeNull();
      expect(oraToKurus(frozenDetailAtLock!.opening!)).toBe(oraToKurus("100000.00"));
      expect(oraToKurus(frozenDetailAtLock!.income!)).toBe(oraToKurus("40000.00"));
      expect(oraToKurus(frozenDetailAtLock!.expense!)).toBe(oraToKurus("15000.00"));
      expect(oraToKurus(frozenDetailAtLock!.delta!)).toBe(oraToKurus("25000.00"));
      expect(oraToKurus(frozenDetailAtLock!.closing!)).toBe(oraToKurus("125000.00"));

      // Açık dönemlere (Kasım/Aralık 2026) yeni banka hareketleri, yeni kasa hesabı ve yeni faturalar ekle
      const novNewAcctIban = oraMakeSyntheticTrIban("00067", "00000000000420100");
      const novAcct = await upsertCashOrBankAccountWithOpeningBalance(
        ownerPool,
        {
          name: "Kasım Yeni Kasa TL",
          accountType: "bank_account",
          currency: "TRY",
          openingBalance: 0,
          openingBalanceDate: "2026-11-05",
          bankName: "Yapı Kredi",
          iban: novNewAcctIban,
        },
        adminId,
      );
      await ownerPool.query(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, category, status, transaction_kind, dedupe_hash)
         values
           ($1, '2026-11-12',  92000.00, 'TRY', 'Kasım yeni tahsilat', 'customer_receipt', 'unmatched', 'standard', 'f42-nov-after-lock')`,
        [novAcct.cashAccountId],
      );

      // Takvim ilerlediğinde (2026-11-28) tekrar okuma / yeniden üretim:
      // Dondurulan 2026-10 dönemi %100 AYNI değeri ve AYNI lock_fingerprint'i verir!
      const readinessAfterNov = await evaluatePeriodCloseReadiness(ownerPool, "2026-10");
      expect(readinessAfterNov.status).toBe("locked");
      expect(readinessAfterNov.lockFingerprint).toBe(lockRes1.lockFingerprint);
      expect(readinessAfterNov.computedFingerprint).toBe(lockRes1.lockFingerprint);

      const monthsAfterNov = await loadHybridCashMonths(ownerPool, "2026-11-28");
      const octInList = monthsAfterNov.months.find((m) => m.ym === "2026-10")!;
      expect(octInList.status).toBe("locked");
      expect(octInList.opening).toBe(frozenDetailAtLock!.opening);
      expect(octInList.income).toBe(frozenDetailAtLock!.income);
      expect(octInList.expense).toBe(frozenDetailAtLock!.expense);
      expect(octInList.closing).toBe(frozenDetailAtLock!.closing);
      expect(octInList.tms7).toEqual(frozenDetailAtLock!.tms7);

      const detailAfterNov = await loadHybridMonthDetail(ownerPool, "2026-10", "2026-11-28");
      expect(detailAfterNov!.status).toBe("locked");
      expect(detailAfterNov!.opening).toBe(frozenDetailAtLock!.opening);
      expect(detailAfterNov!.income).toBe(frozenDetailAtLock!.income);
      expect(detailAfterNov!.expense).toBe(frozenDetailAtLock!.expense);
      expect(detailAfterNov!.delta).toBe(frozenDetailAtLock!.delta);
      expect(detailAfterNov!.closing).toBe(frozenDetailAtLock!.closing);

      // G07 İstanbul Gece Yarısı Sınırı Veritabanı Tetikleyici Kalkanı:
      // - 2026-10-31T20:30:00Z -> İstanbul'da 2026-10-31 23:30 (KİLİTLİ 2026-10) -> P0001 period_locked ile REDDEDİLİR!
      // - 2026-10-31T21:30:00Z -> İstanbul'da 2026-11-01 00:30 (AÇIK 2026-11) -> KABUL EDİLİR!
      await expect(
        ownerPool
          .query(
            `insert into public.payment_instances
               (payment_id, instance_month, due_date, amount, paid_amount, currency, amount_status, direction, status, paid_at)
             values (null, '2026-11-01', '2026-11-05', 4500.00, 4500.00, 'TRY', 'known', 'outflow', 'paid', '2026-10-31T20:30:00Z'::timestamptz)`,
          )
          .catch((err) => translatePeriodLockError(err)),
      ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

      const allowedNovPi = await ownerPool.query<{ id: string }>(
        `insert into public.payment_instances
           (payment_id, instance_month, due_date, amount, paid_amount, currency, amount_status, direction, status, paid_at)
         values (null, '2026-11-01', '2026-11-05', 4500.00, 4500.00, 'TRY', 'known', 'outflow', 'paid', '2026-10-31T21:30:00Z'::timestamptz)
         returning id::text as id`,
      );
      expect(allowedNovPi.rowCount).toBe(1);

      const g07BeforeDate = istanbulPeriodFromTimestamp("2026-10-31T20:30:00Z").istanbulDate;
      const g07AfterDate = istanbulPeriodFromTimestamp("2026-10-31T21:30:00Z").istanbulDate;
      await expect(
        ownerPool
          .query(
            `insert into public.bank_transactions
               (bank_account_id, txn_date, amount, currency, description, category, status, dedupe_hash)
             values ($1, $2::date, 1500.00, 'TRY', 'G07 kilitli sınır testi', 'other', 'unmatched', 'f42-g07-blocked')`,
            [mainAcct.cashAccountId, g07BeforeDate],
          )
          .catch((err) => translatePeriodLockError(err)),
      ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

      const g07AllowedBt = await ownerPool.query(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, category, status, dedupe_hash)
         values ($1, $2::date, 1500.00, 'TRY', 'G07 açık sınır testi', 'other', 'unmatched', 'f42-g07-allowed')`,
        [mainAcct.cashAccountId, g07AfterDate],
      );
      expect(g07AllowedBt.rowCount).toBe(1);

      // Kilit açma kontrolleri: yetkisiz roller ve < 10 karakter gerekçe reddedilir
      for (const [role, uid] of [
        ["viewer", viewerId],
        ["finance_operator", operatorId],
        ["finance_approver", approverId],
      ] as const) {
        await expect(
          reopenCashflowPeriod(
            ownerPool,
            { monthId: "2026-10", reason: "Geçerli uzunlukta gerekçe metni" },
            { id: uid, role },
          ),
        ).rejects.toThrow(DomainError);
      }

      await expect(
        reopenCashflowPeriod(
          ownerPool,
          { monthId: "2026-10", reason: "çok kısa" },
          { id: adminId, role: "admin" },
        ),
      ).rejects.toThrow(DomainError);

      // Admin geçerli gerekçeyle kilidi açar, düzeltme kaydı girilir ve yeniden kilitlenir
      const reopenRes = await withRoleScopedPool(
        ownerPool,
        { role: "admin", userId: adminId, legalEntityId: hqEntityId },
        async (scopedPool) =>
          reopenCashflowPeriod(
            scopedPool,
            {
              monthId: "2026-10",
              reason: "Ekim sonu banka dekontu mutabakat düzeltmesi için açıldı",
            },
            { id: adminId, role: "admin" },
          ),
      );
      expect(reopenRes.ym).toBe("2026-10");

      await ownerPool.query(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, category, status, transaction_kind, dedupe_hash)
         values ($1, '2026-10-28', 5000.00, 'TRY', 'Ekim ek mutabakat tahsilatı', 'customer_receipt', 'unmatched', 'standard', 'f42-oct-adj')`,
        [mainAcct.cashAccountId],
      );

      const lockRes2 = await withRoleScopedPool(
        ownerPool,
        { role: "admin", userId: adminId, legalEntityId: hqEntityId },
        async (scopedPool) =>
          lockCashflowPeriod(
            scopedPool,
            { monthId: "2026-10", notes: "Ekim 2026 düzeltme sonrası yeniden kilitlendi" },
            { id: adminId, role: "admin" },
          ),
      );
      expect(lockRes2.lockFingerprint).not.toBe(lockRes1.lockFingerprint);

      const detailRelocked = await loadHybridMonthDetail(ownerPool, "2026-10", "2026-11-28");
      expect(oraToKurus(detailRelocked!.closing!)).toBe(oraToKurus("130000.00"));

      const overviewPeriods = await listAccountingPeriodsOverview(ownerPool, "2026-11-28");
      const octOverview = overviewPeriods.find((p) => p.ym === "2026-10")!;
      expect(octOverview.status).toBe("locked");
      expect(octOverview.lockFingerprint).toBe(lockRes2.lockFingerprint);

      // /cashflow/close SSR ve buton etiketleri kontrolü
      mockedRole = "admin";
      mockedUserId = adminId;
      const closeHtml = await runAsUser(
        { id: adminId, role: "admin", legalEntityId: hqEntityId },
        async () =>
          renderToStaticMarkup(
            await CashflowClosePage({ searchParams: Promise.resolve({ ym: "2026-10" }) }),
          ),
      );
      expect(closeHtml).toContain("DÖNEM KAPANIŞ KONTROLÜ — 2026-10");
      expect(closeHtml).toContain("Dönemi Yükle");
      expect(closeHtml).toContain("Kilidi Gerekçeyle Aç");
      expect(closeHtml).toContain(lockRes2.lockFingerprint.slice(0, 16));

      // Audit izi doğrulaması (yalnız B.5 içindeki 2026-10 accounting_periods kaydı için)
      const audits = await ownerPool.query<{
        action: string;
        actor: string | null;
      }>(
        `select action, actor::text as actor
           from public.audit_logs
          where entity_table = 'accounting_periods'
            and entity_id = $1::uuid
            and action in ('lock_accounting_period', 'reopen_accounting_period')
          order by created_at asc`,
        [lockRes1.monthId],
      );
      expect(audits.rows.map((a) => a.action)).toEqual([
        "lock_accounting_period",
        "reopen_accounting_period",
        "lock_accounting_period",
      ]);
      for (const a of audits.rows) {
        expect(a.actor).toBeTruthy();
      }
    });
  },
);
