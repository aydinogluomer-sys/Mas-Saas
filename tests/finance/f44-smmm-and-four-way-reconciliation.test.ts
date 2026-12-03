// F4.4 · SMMM Yasal Mizan Köprüsü ve Dört Yönlü Alt-Defter ↔ TDHP Yönetim Defteri Mutabakat Doğrulama Süiti
//
// Kapsam ve Sözleşmeler:
//   1. Bağımsız saf `BigInt` kuruş oracle'ı (`1 TRY = BigInt(100)` kuruş; oracle hesaplarında `src/lib/**` aritmetik/defter
//      koduna sıfır çalışma-zamanı bağımlılık).
//   2. `src/lib/reconciliation/four-way-health.ts`:
//      - Bug A: F3.3 açık cari formülü `coalesce(payable_amount, gross_amount) - greatest(allocated_amount, paid_amount)`
//        + personel harcama (`spender_employee_name` -> `335`) hariç tutma.
//      - Bug B: F3.5 kısmi kredi taksiti (`recordPartialLoanInstallment`) anapara dilimi düşümü + finansal kiralama (`301`) ayrımı.
//      - Bug C (`DEC-F04-02` & `G06`): Saf TRY alt-defter ↔ saf TRY TDHP yevmiye karşılaştırması; yabancı para (`USD`/`EUR`/`GBP`)
//        ve `VUK 280` (`646/656`) değerleme fişlerinin sahte fark üretmeden ayrı FX kovalarında (`fxBuckets`, `fxSummary`) izlenmesi;
//        eksik kurda `spotRateTry = null` (`BLANK != ZERO`).
//      - Yuvarlama toleransı (`FOUR_WAY_ROUNDING_TOLERANCE_TRY = 0.05` TRY — "Flag, Never Mutate").
//   3. `src/lib/ledger/trial-balance-bridge.ts`:
//      - 4 zorunlu fark sınıfının tamamı: (a) eksik hareket (`missing_transaction`), (b) dönem kesim / aynı tutar farklı tarih
//        (`cutoff_timing_shift`), (c) ters kayıt / eksik storno (`reversed_or_sign_flipped`), (d) döviz değerleme farkı
//        (`fx_valuation_difference`) + her farkta tutar, kaynak aday kanıt belgeleri, sorumlu ve çözüm kanıtı.
//      - Yuvarlama toleransı (`TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY = 0.05` TRY — "Flag, Never Mutate").
//      - `CSG-06` `(legal_entity_id, as_of_date, file_sha256)` idempotent yükleme (ardışık + eşzamanlı `Promise.all`)
//        ve revize mizan sürüm zinciri (`v1 -> v2`, `previousTrialBalanceId`).
//      - `CSG-04` tüzel kişilik izolasyonu (`MAS-HQ` vs `MAS-SUB`).
//      - `buildGoldenSmmmMizanSet()` (`exactMatch` ve `discrepancyVariant`) altın veri doğrulaması.
//   4. `src/lib/reconciliation/signoffs.ts`:
//      - 5 rol RBAC matrisi (`viewer` ve `finance_operator` reddedilir; `finance_approver`, `finance_manager`, `admin` kabul edilir).
//      - Canlı sunucu doğrulamasıyla sahte `signed_clean` (`openExceptionCount: 0`) reddi (`FIN-03`, 4 yönlü fark, `provisional_fx`,
//        dengesiz mizan, açık mizan fark grubu) + `ins.rowCount === 1` + append-only (`23514`) değişmezlik kanıtı.
//   5. Salt-okunur 3 sekmeli `.xlsx` dışa aktarma (`/api/ledger/reconciliation/[runId]/export`) ve yan-etkisizlik kanıtı.
//
// Güvenlik Kuralı (`DISPOSABLE_SYNTHETIC`):
//   Canlı `mas_radar_dev` veritabanına veya 5432 portuna ASLA bağlanmaz.

import ExcelJS from "exceljs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CORRELATION_HEADER } from "@/lib/correlation";
import { createCounterparty } from "@/lib/counterparties/engine";
import { createCheckWithBordroAndSettlement } from "@/lib/financing/check-bordro";
import { recordPartialLoanInstallment } from "@/lib/financing/engine";
import { runPeriodEndVuk280Revaluation } from "@/lib/financing/fx-ops";
import { createLoanWithAmortization } from "@/lib/financing/loans-amortization";
import { recordRate } from "@/lib/fx/engine";
import { changeInvoiceStatus, createInvoice, recordInvoicePayment } from "@/lib/invoices/engine";
import {
  postManualManagementAdjustment,
  reverseManagementEntry,
  revalueProvisionalFxEntries,
  syncDomainEventToManagementLedger,
} from "@/lib/ledger/posting-engine";
import {
  TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
  createActionFromReconciliationItem,
  importAndReconcileStatutoryMizan,
  importStatutoryMizanIdempotent,
  listStatutoryTrialBalances,
  loadReconciliationRun,
  loadSubAccountCounterpartyBridge,
  reconcileTrialBalance,
} from "@/lib/ledger/trial-balance-bridge";
import {
  FOUR_WAY_ROUNDING_TOLERANCE_TRY,
  loadFourWaySubledgerHealth,
} from "@/lib/reconciliation/four-way-health";
import {
  canSignOffReconciliation,
  createReconciliationTask,
  listReconciliationSignoffs,
  listReconciliationTasks,
  signOffReconciliation,
} from "@/lib/reconciliation/signoffs";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import {
  buildGoldenSmmmMizanSet,
  computeSyntheticTurkishIban,
} from "../fixtures/pr-golden/generator";
import { GOLDEN_PR_ORACLE } from "../fixtures/pr-golden/oracle";
import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { ensureSystemActor } from "../../scripts/db/seed-system-actor";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ ORACLE'I (`src/lib/**` SIFIR ARİTMETİK BAĞIMLILIĞI)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_TWO = BigInt(2);
const BI_FIVE = BigInt(5); // 0,05 TRY = 5 kuruş
const BI_HUNDRED = BigInt(100);

function oraAbs(x: bigint): bigint {
  return x < BI_ZERO ? -x : x;
}

function oraMax(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

function oraMin(a: bigint, b: bigint): bigint {
  return a <= b ? a : b;
}

function oraParseTryToKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [wholePart = "0", fracPartRaw = ""] = clean.split(".");
  const fracPart = `${fracPartRaw}00`.slice(0, 2);
  const mag = BigInt(wholePart || "0") * BI_HUNDRED + BigInt(fracPart);
  return neg ? -mag : mag;
}

function oraKurusToTryNumber(kurus: bigint): number {
  const neg = kurus < BI_ZERO;
  const abs = oraAbs(kurus);
  const whole = abs / BI_HUNDRED;
  const frac = abs % BI_HUNDRED;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

/** Round-half-up integer division `round(numer / denom)` for positive `numer, denom`. */
function oraDivRoundHalfUp(numer: bigint, denom: bigint): bigint {
  if (denom <= BI_ZERO) throw new Error("Denominator must be positive");
  if (numer <= BI_ZERO) return BI_ZERO;
  const twiceRem = (numer % denom) * BI_TWO;
  const q = numer / denom;
  return twiceRem >= denom ? q + BI_ONE : q;
}

interface OraInvoiceSubledgerInput {
  readonly direction: "sales" | "purchase";
  readonly currency: string;
  readonly grossKurus: bigint;
  readonly payableKurus: bigint | null;
  readonly allocatedKurus: bigint;
  readonly paidKurus: bigint;
  readonly status: "draft" | "open" | "partial" | "paid" | "cancelled";
  readonly hasEmployeeSpender?: boolean;
  readonly isBadDebt?: boolean;
}

function oraComputeNetArApTryKurus(invoices: ReadonlyArray<OraInvoiceSubledgerInput>): bigint {
  let ar = BI_ZERO;
  let ap = BI_ZERO;
  for (const inv of invoices) {
    if (inv.currency !== "TRY") continue;
    if (inv.status !== "open" && inv.status !== "partial") continue;
    if (inv.isBadDebt) continue;
    if (inv.direction === "purchase" && inv.hasEmployeeSpender) continue;
    const ceiling = inv.payableKurus ?? inv.grossKurus;
    const settled = oraMax(inv.allocatedKurus, inv.paidKurus);
    const rem = oraMax(ceiling - settled, BI_ZERO);
    if (inv.direction === "sales") ar += rem;
    else ap += rem;
  }
  return ar - ap;
}

interface OraLoanInstallmentInput {
  readonly loanKind: "installment" | "spot" | "revolving" | "leasing";
  readonly currency: string;
  readonly status: "planned" | "overdue" | "partial" | "paid" | "cancelled";
  readonly principalKurus: bigint;
  readonly interestKurus: bigint;
  readonly taxKurus: bigint;
  readonly totalAmountKurus: bigint;
  readonly paidAmountKurus: bigint;
}

function oraComputeLoansTryKurus(installments: ReadonlyArray<OraLoanInstallmentInput>): bigint {
  let total = BI_ZERO;
  for (const li of installments) {
    if (li.currency !== "TRY") continue;
    if (li.loanKind === "leasing") continue;
    if (li.status === "paid" || li.status === "cancelled") continue;
    if (li.status === "planned" || li.status === "overdue") {
      total += li.principalKurus;
      continue;
    }
    // partial: paid principal slice = paid - round((interest + tax) * paid / total)
    const absTotal = oraAbs(li.totalAmountKurus);
    if (absTotal === BI_ZERO || li.paidAmountKurus <= BI_ZERO) {
      total += li.principalKurus;
      continue;
    }
    const finSlice = oraDivRoundHalfUp(
      oraMax(li.interestKurus + li.taxKurus, BI_ZERO) * li.paidAmountKurus,
      absTotal,
    );
    const paidPrincipal = oraMin(li.principalKurus, oraMax(li.paidAmountKurus - finSlice, BI_ZERO));
    total += oraMax(li.principalKurus - paidPrincipal, BI_ZERO);
  }
  return total;
}

function oraEvaluateFourWayDelta(
  subKurus: bigint | null,
  glKurus: bigint | null,
  toleranceKurus: bigint = BI_FIVE,
): {
  deltaTry: number | null;
  aligned: boolean;
  withinRoundingTolerance: boolean;
  status: "aligned" | "divergent" | "unknown_opening_balance";
} {
  if (subKurus === null || glKurus === null) {
    return {
      deltaTry: null,
      aligned: false,
      withinRoundingTolerance: false,
      status: "unknown_opening_balance",
    };
  }
  const deltaKurus = subKurus - glKurus;
  const absKurus = oraAbs(deltaKurus);
  const aligned = absKurus <= toleranceKurus;
  const withinRoundingTolerance = aligned && absKurus > BI_ZERO;
  return {
    deltaTry: oraKurusToTryNumber(deltaKurus),
    aligned,
    withinRoundingTolerance,
    status: aligned ? "aligned" : "divergent",
  };
}

interface OraMizanRawRow {
  readonly accountCode: string;
  readonly debitKurus: bigint;
  readonly creditKurus: bigint;
}

function oraReconcileMizanLeaves(rows: ReadonlyArray<OraMizanRawRow>): {
  leafCodes: string[];
  nonLeafCodes: string[];
  totalDebitKurus: bigint;
  totalCreditKurus: bigint;
  isSelfBalanced: boolean;
  byRoot: Map<string, { debitKurus: bigint; creditKurus: bigint }>;
} {
  const normalized = rows.map((r) => ({
    ...r,
    code: r.accountCode.trim().replace(/\s+/g, "").replace(/-/g, "."),
  }));
  const leafCodes: string[] = [];
  const nonLeafCodes: string[] = [];
  let totalDebitKurus = BI_ZERO;
  let totalCreditKurus = BI_ZERO;
  const byRoot = new Map<string, { debitKurus: bigint; creditKurus: bigint }>();

  for (const row of normalized) {
    const prefix = `${row.code}.`;
    const hasChild = normalized.some((other) => other.code !== row.code && other.code.startsWith(prefix));
    if (hasChild) {
      nonLeafCodes.push(row.code);
      continue;
    }
    leafCodes.push(row.code);
    totalDebitKurus += row.debitKurus;
    totalCreditKurus += row.creditKurus;
    const rootMatch = row.code.match(/^(\d{3})/);
    const root = rootMatch ? rootMatch[1] : row.code.slice(0, 3);
    const prev = byRoot.get(root) ?? { debitKurus: BI_ZERO, creditKurus: BI_ZERO };
    byRoot.set(root, {
      debitKurus: prev.debitKurus + row.debitKurus,
      creditKurus: prev.creditKurus + row.creditKurus,
    });
  }

  return {
    leafCodes,
    nonLeafCodes,
    totalDebitKurus,
    totalCreditKurus,
    isSelfBalanced: oraAbs(totalDebitKurus - totalCreditKurus) <= BI_ONE,
    byRoot,
  };
}

function oraIsDebitCreditTransposition(
  mDebitKurus: bigint,
  mCreditKurus: bigint,
  sDebitKurus: bigint,
  sCreditKurus: bigint,
  toleranceKurus: bigint = BI_FIVE,
): { transposed: boolean; entryAmountKurus: bigint; deltaKurus: bigint } {
  const mNet = mDebitKurus - mCreditKurus;
  const sNet = sDebitKurus - sCreditKurus;
  const deltaKurus = mNet - sNet;
  const absDelta = oraAbs(deltaKurus);
  if (absDelta <= toleranceKurus || absDelta % BI_TWO !== BI_ZERO) {
    return { transposed: false, entryAmountKurus: BI_ZERO, deltaKurus };
  }
  const half = absDelta / BI_TWO;
  const drDiff = mDebitKurus - sDebitKurus;
  const crDiff = mCreditKurus - sCreditKurus;
  const posMirror = oraAbs(drDiff - half) <= toleranceKurus && oraAbs(-crDiff - half) <= toleranceKurus;
  const negMirror = oraAbs(drDiff + half) <= toleranceKurus && oraAbs(-crDiff + half) <= toleranceKurus;
  const netSignFlip = oraAbs(mNet + sNet) <= toleranceKurus;
  return {
    transposed: posMirror || negMirror || netSignFlip,
    entryAmountKurus: half,
    deltaKurus,
  };
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) BİRİM ORACLE & RBAC SÖZLEŞME KONTROLLERİ (DB BAĞIMSIZ HIZLI DOĞRULAMA)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F4.4 Birim Kontrolleri — Saf BigInt Kuruş Oracle'ı, Yuvarlama Toleransı ve RBAC Kapısı", () => {
  it("canSignOffReconciliation: viewer ve finance_operator rollerini reddeder; finance_approver, finance_manager ve admin rollerini kabul eder", () => {
    expect(canSignOffReconciliation("viewer")).toBe(false);
    expect(canSignOffReconciliation("finance_operator")).toBe(false);
    expect(canSignOffReconciliation("finance_approver")).toBe(true);
    expect(canSignOffReconciliation("finance_manager")).toBe(true);
    expect(canSignOffReconciliation("admin")).toBe(true);
  });

  it("Yuvarlama toleransı sabitleri (±0,05 TRY) ve BigInt ters kayıt (2× borç/alacak) invaryantı deterministiktir", () => {
    expect(FOUR_WAY_ROUNDING_TOLERANCE_TRY).toBe(0.05);
    expect(TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY).toBe(0.05);

    const exact = oraEvaluateFourWayDelta(BigInt(1000000), BigInt(1000000));
    expect(exact).toEqual({
      deltaTry: 0,
      aligned: true,
      withinRoundingTolerance: false,
      status: "aligned",
    });

    const within3Kurus = oraEvaluateFourWayDelta(BigInt(1000003), BigInt(1000000));
    expect(within3Kurus).toEqual({
      deltaTry: 0.03, // Flag, Never Mutate: 0'a ezilmez!
      aligned: true,
      withinRoundingTolerance: true,
      status: "aligned",
    });

    const material8Kurus = oraEvaluateFourWayDelta(BigInt(1000008), BigInt(1000000));
    expect(material8Kurus).toEqual({
      deltaTry: 0.08,
      aligned: false,
      withinRoundingTolerance: false,
      status: "divergent",
    });

    // Ters kayıt (+15.000 Borç vs +15.000 Alacak => +30.000 = 2 × 15.000)
    const trans = oraIsDebitCreditTransposition(BigInt(1500000), BigInt(0), BigInt(0), BigInt(1500000));
    expect(trans.transposed).toBe(true);
    expect(oraKurusToTryNumber(trans.entryAmountKurus)).toBe(15000);
    expect(oraKurusToTryNumber(trans.deltaKurus)).toBe(30000);

    // Sıradan 30.000 TRY eksik hareket (MAS Borç 30.000, SMMM 0) ters kayıt DEĞİLDİR!
    const missingOnly = oraIsDebitCreditTransposition(BigInt(3000000), BigInt(0), BigInt(0), BigInt(0));
    expect(missingOnly.transposed).toBe(false);
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) CANLI HARCANABİLİR POSTGRESQL 16.14 ENTEGRASYON SÜİTİ (`DISPOSABLE_SYNTHETIC`)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const candidateDbUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const hasDisposableDb = isDisposableDatabaseName(databaseNameFromUrl(candidateDbUrl));
const requireDisposableDb = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";

describe.runIf(hasDisposableDb || requireDisposableDb)(
  "F4.4 Canlı PG16 — 4 Yönlü Mutabakat (Bug A/B/C), SMMM Mizan Köprüsü (4 Fark Sınıfı, CSG-04, CSG-06), Dönem İmzası ve Salt-Okunur .xlsx Paketi",
  () => {
    let pool: Pool;
    let actorId = "";
    let defaultEntityId = "";
    let subEntityId = "";
    let roleUserIds: Record<
      "viewer" | "finance_operator" | "finance_approver" | "finance_manager" | "admin",
      string
    >;

    async function wipeFinancialWorkspace(p: Pool): Promise<void> {
      const client = await p.connect();
      try {
        await client.query("begin");
        await client.query(`set local session_replication_role = 'replica'`);
        await client.query(`delete from public.trial_balance_reconciliation_items`);
        await client.query(`delete from public.trial_balance_reconciliation_runs`);
        await client.query(`delete from public.statutory_trial_balance_lines`);
        await client.query(`delete from public.statutory_trial_balances`);
        await client.query(`delete from public.action_items where source_type = 'control'`);
        await client.query(`delete from public.reconciliation_signoffs`);
        await client.query(`delete from public.invoice_allocations`);
        await client.query(`delete from public.invoice_lines`);
        await client.query(`delete from public.check_events`);
        await client.query(`delete from public.check_bordros`);
        await client.query(`delete from public.checks`);
        await client.query(`delete from public.loan_installments`);
        await client.query(`delete from public.loans`);
        await client.query(`delete from public.bank_transactions`);
        await client.query(`delete from public.bank_accounts`);
        await client.query(`delete from public.cash_accounts`);
        await client.query(`delete from public.invoices`);
        await client.query(`delete from public.fx_rate_snapshots`);
        await client.query(`delete from public.management_journal_lines`);
        await client.query(`delete from public.management_journal_entries`);
        await client.query(`delete from public.counterparty_profiles`);
        await client.query(`delete from public.parties`);
        await client.query("commit");
      } catch (e) {
        await client.query("rollback").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    }

    /**
     * Scopes all queries on a single dedicated PG connection to a specific `app.current_legal_entity_id`
     * (`null` = consolidated) while exposing a `Pool`-compatible adapter for domain functions.
     */
    async function withLegalEntityScope<T>(
      entityId: string | null,
      fn: (scopedPool: Pool) => Promise<T>,
    ): Promise<T> {
      const rawClient = await pool.connect();
      let queue: Promise<unknown> = Promise.resolve();
      const enqueue = <R>(work: () => Promise<R>): Promise<R> => {
        const next = queue.then(work, work);
        queue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      };

      const proxyClient = new Proxy(rawClient, {
        get(target, prop, receiver) {
          if (prop === "release") {
            return () => undefined;
          }
          if (prop === "query") {
            return (sql: string, params?: unknown[]) =>
              enqueue(() =>
                params !== undefined ? target.query(sql, params) : target.query(sql),
              );
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }) as PoolClient;

      const scopedPool = {
        query: (sql: string, params?: unknown[]) =>
          enqueue(() =>
            params !== undefined ? rawClient.query(sql, params) : rawClient.query(sql),
          ),
        connect: async () => proxyClient,
      } as unknown as Pool;

      try {
        await rawClient.query(
          `select set_config('app.current_legal_entity_id', $1, false)`,
          [entityId ?? ""],
        );
        return await fn(scopedPool);
      } finally {
        await rawClient
          .query(`select set_config('app.current_legal_entity_id', '', false)`)
          .catch(() => undefined);
        rawClient.release();
      }
    }

    beforeAll(async () => {
      const dbTarget = assertDisposableTargetDb(
        undefined,
        "F4.4 SMMM ve dört yönlü mutabakat doğrulama süiti",
      );
      pool = new Pool({ connectionString: dbTarget.url, max: 4 });
      actorId = await ensureSystemActor(pool);

      const hqRes = await pool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      defaultEntityId = hqRes.rows[0]?.id ?? "";
      expect(defaultEntityId).toMatch(/^[0-9a-f-]{36}$/i);

      const subRes = await pool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-SUB-F44', 'MAS İştirak Makina Sanayi A.Ş.', '4444444409', 'TRY', false, true)
         on conflict (code) do update set is_active = true
         returning id::text as id`,
      );
      subEntityId = subRes.rows[0].id;
      expect(subEntityId).not.toBe(defaultEntityId);

      // Seed 5 distinct users across the 5 canonical RBAC roles
      const roles = [
        "viewer",
        "finance_operator",
        "finance_approver",
        "finance_manager",
        "admin",
      ] as const;
      const map = {} as typeof roleUserIds;
      for (const r of roles) {
        const uRes = await pool.query<{ id: string }>(
          `insert into public.users (username, display_name, password_hash, role, is_active)
           values ($1, $2, 'scrypt:synthetic-f44-no-login', $3, true)
           on conflict (username) do update set role = excluded.role, is_active = true
           returning id::text as id`,
          [`f44_${r}`, `F44 ${r}`, r],
        );
        map[r] = uRes.rows[0].id;
      }
      roleUserIds = map;

      await wipeFinancialWorkspace(pool);
    });

    afterAll(async () => {
      if (pool) {
        await wipeFinancialWorkspace(pool).catch(() => undefined);
        await pool.end();
      }
    });

    it("1) 4 yönlü mutabakat: FIN-03 tanımsız açılış, Bug A (F3.3 tevkifat + kısmi paid_amount + 335 personel), Bug B (F3.5 kısmi kredi anapara + leasing 301), Bug C (DEC-F04-02 FX/VUK280 ayrımı + G06 eksik kur) ve ±0,05 TRY yuvarlama toleransını BigInt oracle ile kanıtlar", async () => {
      await wipeFinancialWorkspace(pool);

      const cust = await createCounterparty(
        pool,
        { name: "F44 Alfa Otomotiv A.Ş.", partyType: "customer", taxNumber: "4400000101" },
        actorId,
      );
      const vend = await createCounterparty(
        pool,
        { name: "F44 Beta Çelik Tedarik Ltd.", partyType: "vendor", taxNumber: "4400000202" },
        actorId,
      );
      const fxCust = await createCounterparty(
        pool,
        { name: "F44 Euro CNC Export GmbH", partyType: "customer", taxNumber: "4400000303" },
        actorId,
      );

      // ── 1A. FIN-03: Tanımsız açılış (`opening_balance IS NULL`) -> `unknown_opening_balance`, asla 0 üretilmez!
      const tryBankIban = computeSyntheticTurkishIban("00015", "0000440000000101");
      const nullOpenBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 Vakıfbank Ana Ticari TL",
          kind: "bank",
          currency: "TRY",
          openingBalance: null,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: tryBankIban,
          isActive: true,
        },
        actorId,
      );
      expect(nullOpenBank.openingJournalEntryId).toBeNull();

      const healthFin03 = await loadFourWaySubledgerHealth(pool);
      const bankFin03 = healthFin03.pillars.find((p) => p.key === "bank_102")!;
      const oraFin03 = oraEvaluateFourWayDelta(null, BigInt(0));
      expect(bankFin03.status).toBe(oraFin03.status);
      expect(bankFin03.subledgerTry).toBeNull();
      expect(bankFin03.deltaTry).toBeNull();
      expect(bankFin03.aligned).toBe(false);
      expect(healthFin03.unknownCount).toBe(1);

      // ── 1B. 500.99 Açılış Köprüsü + Bug A (F3.3 Açık Cari: stopaj payable_amount + paid_amount > allocated_amount + 335 personel faturası)
      const mainTryBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          cashAccountId: nullOpenBank.cashAccountId,
          name: "F44 Vakıfbank Ana Ticari TL",
          kind: "bank",
          currency: "TRY",
          openingBalance: 250000,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: tryBankIban,
          isActive: true,
        },
        actorId,
      );
      expect(mainTryBank.openingJournalEntryId).toBeTruthy();

      const mainCash = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 Merkez Kasa TL",
          kind: "cash",
          currency: "TRY",
          openingBalance: 20000,
          openingBalanceDate: "2026-11-01",
          isActive: true,
        },
        actorId,
      );
      expect(mainCash.openingJournalEntryId).toBeTruthy();

      // Satış Faturası #1: Stopajlı (Brüt 120.000, Stopaj %20 = 20.000 -> payable_amount = 100.000 TRY!)
      const salesWithholding = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F44-SLS-STOPAJ-01",
          partyId: cust.partyId,
          issueDate: "2026-11-05",
          dueDate: "2026-12-05",
          currency: "TRY",
          lines: [
            {
              description: "Mühendislik Danışmanlık Hizmeti",
              quantity: 1,
              unitPrice: 100000,
              taxRate: 0.2,
              incomeTaxWithholdingRate: 0.2,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: salesWithholding.invoiceId, status: "open" }, actorId);
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: salesWithholding.invoiceId },
        actorId,
      );
      // Satır-içi kısmi tahsilat: 35.000 TRY banka tahsilatı -> kalan açık alacak = 100.000 - 35.000 = 65.000 TRY
      await recordInvoicePayment(
        pool,
        {
          invoiceId: salesWithholding.invoiceId,
          amount: 35000,
          cashAccountId: mainTryBank.cashAccountId,
        },
        actorId,
      );

      // Alış Faturası #1: Tevkifatlı (`gross = 60.000`, `payable_amount = 54.000`, `allocated_amount = 0`, `paid_amount = 14.000`)
      // Eski kod `60.000 - 0 = 60.000` okurken F3.3 kanonik formül `54.000 - max(0, 14.000) = 40.000 TRY` okur!
      const purTevkifat = await pool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, vat_withholding_Amount, gross_amount, payable_amount,
            allocated_amount, paid_amount, status, legal_entity_id)
         values ('purchase', 'F44-PUR-TEVK-01', $1, '2026-11-06', '2026-12-06', 'TRY',
                 50000.00, 10000.00, 6000.00, 60000.00, 54000.00,
                 0.00, 14000.00, 'partial', $2::uuid)
         returning id::text as id`,
        [vend.partyId, defaultEntityId],
      );
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: purTevkifat.rows[0].id, expenseAccountCode: "710" },
        actorId,
      );
      // 14.000 TRY kısmi banka çıkışı ve 320/102 fişi
      const purPayTx = await pool.query<{ id: string }>(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, value_date, amount, currency, description,
            status, matched_entity_table, matched_entity_id, dedupe_hash)
         values ($1::uuid, '2026-11-07', '2026-11-07', -14000.00, 'TRY',
                 'F44-PUR-TEVK-01 Kısmi EFT', 'matched', 'invoices', $2::uuid, 'f44-pur-tevk-14k')
         returning id::text as id`,
        [mainTryBank.cashAccountId, purTevkifat.rows[0].id],
      );
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "bank_transaction", bankTransactionId: purPayTx.rows[0].id },
        actorId,
      );

      // Alış Faturası #2: Personel harcaması (`spender_employee_name` dolu -> GL `335` yazar, `320`'ye GİRMEZ!)
      const empSpenderInv = await pool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, payable_amount, paid_amount,
            spender_employee_name, status, legal_entity_id)
         values ('purchase', 'F44-PUR-EMP-335', $1, '2026-11-08', '2026-12-08', 'TRY',
                 10000.00, 2000.00, 12000.00, 12000.00, 0.00,
                 'Zeynep Kaya', 'open', $2::uuid)
         returning id::text as id`,
        [vend.partyId, defaultEntityId],
      );
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: empSpenderInv.rows[0].id, expenseAccountCode: "770" },
        actorId,
      );

      // ── 1C. Çek Portföyü (101.01 Alınan Çek 20.000 TRY, 103 Verilen Çek 15.000 TRY) + Bug B (F3.5 Kısmi Kredi Taksiti + 301 Leasing Ayrımı)
      await createCheckWithBordroAndSettlement(
        pool,
        {
          direction: "inflow",
          instrumentType: "check",
          amount: 20000,
          currency: "TRY",
          issueDate: "2026-11-10",
          maturityDate: "2026-12-20",
          serialNo: "F44-CHK-IN-20K",
          partyId: cust.partyId,
          counterpartyLabel: "F44 Alfa Otomotiv",
          settledInvoiceId: salesWithholding.invoiceId,
        },
        actorId,
      );

      // Keşide çeki için ek açık tedarikçi faturası (25.000 TRY) oluşturup 15.000 TRY çekle mahsup et
      const purForCheck = await pool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, payable_amount, paid_amount, status, legal_entity_id)
         values ('purchase', 'F44-PUR-CHK-25K', $1, '2026-11-09', '2026-12-09', 'TRY',
                 20833.33, 4166.67, 25000.00, 25000.00, 0.00, 'open', $2::uuid)
         returning id::text as id`,
        [vend.partyId, defaultEntityId],
      );
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: purForCheck.rows[0].id, expenseAccountCode: "710" },
        actorId,
      );
      await createCheckWithBordroAndSettlement(
        pool,
        {
          direction: "outflow",
          instrumentType: "check",
          amount: 15000,
          currency: "TRY",
          issueDate: "2026-11-10",
          maturityDate: "2026-12-25",
          serialNo: "F44-CHK-OUT-15K",
          partyId: vend.partyId,
          counterpartyLabel: "F44 Beta Çelik",
          settledInvoiceId: purForCheck.rows[0].id,
        },
        actorId,
      );

      // Banka Kredisi (`300`): 120.000 TRY anapara, 4 eşit anapara taksit (her taksit 30.000 anapara)
      const tryLoan = await createLoanWithAmortization(
        pool,
        {
          name: "F44 İşletme Kredisi TL",
          loanKind: "installment",
          scheduleMethod: "equal_principal",
          interestType: "fixed",
          currency: "TRY",
          principal: 120000,
          annualInterestRatePct: 48,
          bsmvRate: 0.05,
          kkdfRate: 0,
          installmentCount: 4,
          firstPaymentDate: "2026-11-15",
          disbursementDate: "2026-11-02",
          disbursementAccountId: mainTryBank.cashAccountId,
        },
        actorId,
      );
      const inst1Res = await pool.query<{
        id: string;
        amount: string;
        principal_component: string;
        interest_component: string;
        tax_component: string;
      }>(
        `select id::text as id,
                amount::text,
                principal_component::text,
                interest_component::text,
                tax_component::text
           from public.loan_installments
          where loan_id = $1::uuid
          order by installment_no asc`,
        [tryLoan.loanId],
      );
      const firstInst = inst1Res.rows[0];
      const halfPaymentTry = Number((Math.abs(Number(firstInst.amount)) / 2).toFixed(2));
      const partialRes = await recordPartialLoanInstallment(
        pool,
        firstInst.id,
        halfPaymentTry,
        "2026-11-15",
        actorId,
        { cashAccountId: mainTryBank.cashAccountId },
      );
      expect(partialRes.status).toBe("partial");

      // Finansal Kiralama (`leasing` -> `301`, `300/400` dışındadır)
      await createLoanWithAmortization(
        pool,
        {
          name: "F44 CNC Leasing Sözleşmesi",
          loanKind: "leasing",
          scheduleMethod: "leasing",
          interestType: "fixed",
          currency: "TRY",
          principal: 90000,
          annualInterestRatePct: 36,
          bsmvRate: 0,
          kkdfRate: 0,
          installmentCount: 3,
          firstPaymentDate: "2026-12-15",
          disbursementDate: "2026-11-03",
        },
        actorId,
      );

      // ── 1D. Bug C (`DEC-F04-02` & `G06`): USD banka + USD ihracat faturası + VUK 280 kur değerleme (`646/656`) + GBP eksik kur (`G06`)
      await recordRate(
        pool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rate: 30, rateDate: "2026-11-01", source: "tcmb" },
        actorId,
      );
      const usdBankIban = computeSyntheticTurkishIban("00134", "0000440000000202");
      const usdBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 Denizbank İhracat USD",
          kind: "bank",
          currency: "USD",
          openingBalance: 1000,
          openingBalanceDate: "2026-11-01",
          bankName: "Denizbank",
          iban: usdBankIban,
          isActive: true,
        },
        actorId,
      );
      expect(usdBank.openingJournalEntryId).toBeTruthy();

      const usdSales = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F44-EXP-USD-01",
          partyId: fxCust.partyId,
          issueDate: "2026-11-10",
          dueDate: "2026-12-10",
          currency: "USD",
          lines: [{ description: "CNC Mil İhracatı", quantity: 1, unitPrice: 2000, taxRate: 0 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: usdSales.invoiceId, status: "open" }, actorId);
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: usdSales.invoiceId },
        actorId,
      );

      // Ay sonu TCMB kuru 30,00 -> 32,50 TRY yükselir ve VUK 280 değerlemesi (`102` +2.500 TRY, `120` +5.000 TRY -> `646` 7.500 TRY) çalışır!
      await recordRate(
        pool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rate: 32.5, rateDate: "2026-11-30", source: "tcmb" },
        actorId,
      );
      const vuk280 = await runPeriodEndVuk280Revaluation(
        pool,
        { asOfDate: "2026-11-30" },
        actorId,
      );
      expect(vuk280.journalEntryId).toBeTruthy();

      // `G06` (`BLANK != ZERO`): GBP kasası aç (`500 GBP`, TCMB GBP kuru HİÇ girilmemiş!)
      // `upsertCashOrBankAccountWithOpeningBalance` kur yokken `provisional_fx` fiş üretmez / veya kur arar; doğrudan aktif GBP kasası ekleyelim:
      await pool.query(
        `insert into public.cash_accounts
           (name, account_type, currency, opening_balance, opening_balance_date, is_active, legal_entity_id)
         values ('F44 Londra GBP Kasa', 'cash', 'GBP', 500.00, '2026-11-01', true, $1::uuid)`,
        [defaultEntityId],
      );

      // ── 1E. Bağımsız Saf `BigInt` Kuruş Oracle'ı ile 4 Yönlü Karşılaştırma!
      const expectedArApKurus = oraComputeNetArApTryKurus([
        {
          direction: "sales",
          currency: "TRY",
          grossKurus: BigInt(12000000),
          payableKurus: BigInt(10000000),
          allocatedKurus: BigInt(5500000), // 35.000 banka + 20.000 müşteri çeki!
          paidKurus: BigInt(3500000),
          status: "partial",
        },
        {
          direction: "purchase",
          currency: "TRY",
          grossKurus: BigInt(6000000),
          payableKurus: BigInt(5400000),
          allocatedKurus: BigInt(0),
          paidKurus: BigInt(1400000),
          status: "partial",
        },
        {
          direction: "purchase",
          currency: "TRY",
          grossKurus: BigInt(1200000),
          payableKurus: BigInt(1200000),
          allocatedKurus: BigInt(0),
          paidKurus: BigInt(0),
          status: "open",
          hasEmployeeSpender: true,
        },
        {
          direction: "purchase",
          currency: "TRY",
          grossKurus: BigInt(2500000),
          payableKurus: BigInt(2500000),
          allocatedKurus: BigInt(1500000), // 15.000 keşide çek mahsubu!
          paidKurus: BigInt(0),
          status: "partial",
        },
        {
          direction: "sales",
          currency: "USD",
          grossKurus: BigInt(200000),
          payableKurus: BigInt(200000),
          allocatedKurus: BigInt(0),
          paidKurus: BigInt(0),
          status: "open",
        },
      ]);
      // Beklenen TRY Net AR/AP = (100.000 - 55.000) - ((54.000 - 14.000) + (25.000 - 15.000)) = 45.000 - 50.000 = -5.000,00 TRY!
      expect(oraKurusToTryNumber(expectedArApKurus)).toBe(-5000);

      const expectedLoansKurus = oraComputeLoansTryKurus(
        inst1Res.rows.map((r, idx) => ({
          loanKind: "installment" as const,
          currency: "TRY",
          status: idx === 0 ? ("partial" as const) : ("planned" as const),
          principalKurus: oraParseTryToKurus(r.principal_component),
          interestKurus: oraParseTryToKurus(r.interest_component),
          taxKurus: oraParseTryToKurus(r.tax_component),
          totalAmountKurus: oraParseTryToKurus(r.amount),
          paidAmountKurus: idx === 0 ? oraParseTryToKurus(halfPaymentTry) : BigInt(0),
        })),
      );

      const expectedBankTryKurus =
        BigInt(25000000) + // Vakıfbank açılış
        BigInt(2000000) + // Kasa açılış
        BigInt(3500000) - // Satış tahsilatı
        BigInt(1400000) + // Alış kısmi ödeme
        BigInt(12000000) - // Kredi kullanımı
        oraParseTryToKurus(halfPaymentTry); // Kısmi kredi taksit ödemesi

      const expectedChecksTryKurus = BigInt(2000000) - BigInt(1500000); // +5.000,00 TRY

      const health = await loadFourWaySubledgerHealth(pool);
      expect(health.alignedCount).toBe(4);
      expect(health.divergentCount).toBe(0);
      expect(health.unknownCount).toBe(0);
      expect(health.failedCount).toBe(0);

      const pBank = health.pillars.find((p) => p.key === "bank_102")!;
      const pArAp = health.pillars.find((p) => p.key === "ar_ap_120_320")!;
      const pChecks = health.pillars.find((p) => p.key === "checks_101_103")!;
      const pLoans = health.pillars.find((p) => p.key === "loans_300_400")!;

      expect(pBank.subledgerTry).toBe(oraKurusToTryNumber(expectedBankTryKurus));
      expect(pBank.glLedgerTry).toBe(oraKurusToTryNumber(expectedBankTryKurus));
      expect(pBank.deltaTry).toBe(0);

      expect(pArAp.subledgerTry).toBe(oraKurusToTryNumber(expectedArApKurus));
      expect(pArAp.glLedgerTry).toBe(oraKurusToTryNumber(expectedArApKurus));
      expect(pArAp.deltaTry).toBe(0);

      expect(pChecks.subledgerTry).toBe(oraKurusToTryNumber(expectedChecksTryKurus));
      expect(pChecks.glLedgerTry).toBe(oraKurusToTryNumber(expectedChecksTryKurus));
      expect(pChecks.deltaTry).toBe(0);

      expect(pLoans.subledgerTry).toBe(oraKurusToTryNumber(expectedLoansKurus));
      expect(pLoans.glLedgerTry).toBe(oraKurusToTryNumber(expectedLoansKurus));
      expect(pLoans.deltaTry).toBe(0);

      // FX ayrıştırma & G06 kontrolü:
      // USD Banka: 1.000 USD @ 32,50 = 32.500 TRY (30.000 açılış + 2.500 VUK 280)
      // USD Alıcılar: 2.000 USD @ 32,50 = 65.000 TRY (60.000 fatura + 5.000 VUK 280)
      // GBP Kasa: 500 GBP -> TCMB kuru yok -> spotRateTry === null, subledgerSpotTry === null (`G06`)!
      const usdBankBucket = pBank.fxBuckets.find((b) => b.currency === "USD")!;
      expect(usdBankBucket.subledgerNative).toBe(1000);
      expect(usdBankBucket.glBookTry).toBe(32500);
      expect(usdBankBucket.spotRateTry).toBe(32.5);
      expect(usdBankBucket.subledgerSpotTry).toBe(32500);

      const gbpBankBucket = pBank.fxBuckets.find((b) => b.currency === "GBP")!;
      expect(gbpBankBucket.subledgerNative).toBe(500);
      expect(gbpBankBucket.spotRateTry).toBeNull();
      expect(gbpBankBucket.subledgerSpotTry).toBeNull();
      expect(health.fxSummary.missingSpotCurrencies).toContain("GBP");

      const usdArBucket = pArAp.fxBuckets.find((b) => b.currency === "USD")!;
      expect(usdArBucket.subledgerNative).toBe(2000);
      expect(usdArBucket.glBookTry).toBe(65000);

      // ── 1F. Yuvarlama Toleransı (`±0,05 TRY` -> `withinRoundingTolerance = true`, Flag-Never-Mutate) vs Maddi Fark (`0,08 TRY` -> `divergent`)
      const roundingJe = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-29",
          description: "F44 0,03 TRY Kuruş Yuvarlama Test Fişi",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:rounding:3kurus",
          lines: [
            { accountCode: "770", debitNative: 0.03, creditNative: 0 },
            { accountCode: "102", debitNative: 0, creditNative: 0.03 },
          ],
        },
        actorId,
      );
      const health3Kurus = await loadFourWaySubledgerHealth(pool);
      const bank3Kurus = health3Kurus.pillars.find((p) => p.key === "bank_102")!;
      expect(bank3Kurus.aligned).toBe(true);
      expect(bank3Kurus.status).toBe("aligned");
      expect(bank3Kurus.withinRoundingTolerance).toBe(true);
      expect(bank3Kurus.matchKind).toBe("within_rounding_tolerance");
      expect(bank3Kurus.deltaTry).toBe(0.03); // Asla 0'a ezilmez!
      expect(health3Kurus.withinRoundingCount).toBe(1);
      expect(health3Kurus.divergentCount).toBe(0);

      // +0,05 TRY daha eklenince toplam fark +0,08 TRY (> 0,05 TRY) olur -> `divergent`!
      const matJe = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-29",
          description: "F44 +0,05 TRY Ek Sapma -> Toplam 0,08 TRY Maddi Fark",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:rounding:plus5kurus",
          lines: [
            { accountCode: "770", debitNative: 0.05, creditNative: 0 },
            { accountCode: "102", debitNative: 0, creditNative: 0.05 },
          ],
        },
        actorId,
      );
      const health8Kurus = await loadFourWaySubledgerHealth(pool);
      const bank8Kurus = health8Kurus.pillars.find((p) => p.key === "bank_102")!;
      expect(bank8Kurus.aligned).toBe(false);
      expect(bank8Kurus.status).toBe("divergent");
      expect(bank8Kurus.withinRoundingTolerance).toBe(false);
      expect(bank8Kurus.deltaTry).toBe(0.08);
      expect(health8Kurus.divergentCount).toBe(1);

      // Temiz duruma geri almak için test fişlerini storno et
      await reverseManagementEntry(pool, roundingJe.entryId, "Test yuvarlama geri alma", actorId);
      await reverseManagementEntry(pool, matJe.entryId, "Test maddi fark geri alma", actorId);
    });

    it("2) SMMM Yasal Mizan Köprüsü: 4 zorunlu fark sınıfının tamamını (eksik hareket, cutoff kayması, ters kayıt/eksik storno, döviz farkı), ±0,05 TRY yuvarlama toleransını, sorumlu/kanıt/çözüm akışını ve 120.xx/320.xx VKN köprüsünü BigInt oracle ile kanıtlar", async () => {
      await wipeFinancialWorkspace(pool);

      const custBeta = await createCounterparty(
        pool,
        { name: "Müşteri Beta Makina Ltd.", partyType: "customer", taxNumber: "4412000001" },
        actorId,
      );
      const custExport = await createCounterparty(
        pool,
        { name: "Euro CNC Export AG", partyType: "customer", taxNumber: "4412000002" },
        actorId,
      );
      const vendCelik = await createCounterparty(
        pool,
        { name: "Tedarikçi Çelik A.Ş.", partyType: "vendor", taxNumber: "4432000001" },
        actorId,
      );

      // TCMB kurları: 2026-11-01 USD=30,00; 2026-11-30 USD=32,50
      await recordRate(
        pool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rate: 30, rateDate: "2026-11-01", source: "tcmb" },
        actorId,
      );
      await recordRate(
        pool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rate: 32.5, rateDate: "2026-11-30", source: "tcmb" },
        actorId,
      );

      // 1) Kasa (100): 50.000 TRY açılış + 8.000 TRY hatalı tediye fişi + 8.000 TRY storno fişi!
      //    MAS Net `100` = 50.000 TRY. SMMM stornoyu işlemeyi unuttuğu için SMMM `100` = 42.000 TRY -> Fark = +8.000 TRY (`reversed_or_sign_flipped` - eksik storno)!
      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 Kasa TL",
          kind: "cash",
          currency: "TRY",
          openingBalance: 50000,
          openingBalanceDate: "2026-11-01",
          isActive: true,
        },
        actorId,
      );
      const cashWrongJe = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-18",
          description: "F44 Mükerrer Kasa Çıkışı (Sonradan Storno Edildi)",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:storno:orig:8000",
          lines: [
            { accountCode: "770", debitNative: 8000, creditNative: 0 },
            { accountCode: "100", debitNative: 0, creditNative: 8000 },
          ],
        },
        actorId,
      );
      await reverseManagementEntry(
        pool,
        cashWrongJe.entryId,
        "F44 Mükerrer kasa çıkışı iptali (SMMM storno eksik senaryosu)",
        actorId,
      );

      // 2) Banka (102): 100.000 TRY + 1.000 USD (@30 = 30.000 TRY açılış + VUK 280 +2.500 TRY = 32.500 TRY) -> MAS Net `102` = 132.500 TRY.
      //    SMMM 102.02 USD hesabını eski kur 30,00'da bıraktığı için SMMM `102` = 130.000 TRY -> Fark = +2.500 TRY (`fx_valuation_difference`)!
      const tryIban = computeSyntheticTurkishIban("00015", "0000440000000501");
      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 Vakıfbank TL",
          kind: "bank",
          currency: "TRY",
          openingBalance: 100000,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: tryIban,
          isActive: true,
        },
        actorId,
      );
      const usdIban = computeSyntheticTurkishIban("00134", "0000440000000502");
      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 Denizbank USD",
          kind: "bank",
          currency: "USD",
          openingBalance: 1000,
          openingBalanceDate: "2026-11-01",
          bankName: "Denizbank",
          iban: usdIban,
          isActive: true,
        },
        actorId,
      );
      await runPeriodEndVuk280Revaluation(pool, { asOfDate: "2026-11-30" }, actorId);

      // 3) Alıcılar (120):
      //    - 2026-11-10 tarihli satış faturası: 60.000 TRY (50.000 + 10.000 KDV) -> MAS & SMMM ortak
      //    - Dönem kesim (cutoff) faturası: MAS'ta `2026-12-02` tarihli 24.000 TRY (20.000 + 4.000 KDV) satış faturası!
      //      SMMM bu faturayı `2026-11-30` e-Arşiv kesimine dahil ettiği için SMMM `120` = 84.000 TRY, MAS `2026-11-30` `120` = 60.000 TRY
      //      -> Fark = -24.000 TRY (aynı tutar `24.000 TRY`, farklı tarih `2026-12-02` vs `2026-11-30` -> `cutoff_timing_shift`)!
      const novSales = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F44-SLS-NOV-60K",
          partyId: custBeta.partyId,
          issueDate: "2026-11-10",
          dueDate: "2026-12-10",
          currency: "TRY",
          lines: [{ description: "Kasım CNC Parça Satışı", quantity: 1, unitPrice: 50000, taxRate: 0.2 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: novSales.invoiceId, status: "open" }, actorId);

      const decCutoffSales = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F44-SLS-CUTOFF-24K",
          partyId: custBeta.partyId,
          issueDate: "2026-12-02",
          dueDate: "2026-12-31",
          currency: "TRY",
          lines: [{ description: "Kasım/Aralık Dönem Kesim Sevkiyatı", quantity: 1, unitPrice: 20000, taxRate: 0.2 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: decCutoffSales.invoiceId, status: "open" }, actorId);

      // 4) Satıcılar (320):
      //    MAS'ta 2026-11-20 tarihli 36.000 TRY (30.000 + 6.000 KDV) alış faturası kayıtlı; SMMM'ye henüz ulaşmamış (SMMM `320` = 0)!
      //    -> Fark = +36.000 TRY (`missing_transaction`, `MISSING_PURCHASE_INVOICE`)!
      const novPurchase = await createInvoice(
        pool,
        {
          direction: "purchase",
          invoiceNo: "F44-PUR-MISSING-36K",
          partyId: vendCelik.partyId,
          issueDate: "2026-11-20",
          dueDate: "2026-12-20",
          currency: "TRY",
          lines: [{ description: "Çelik Mil Hammaddesi", quantity: 1, unitPrice: 30000, taxRate: 0.2 }],
        },
        actorId,
      );
      await pool.query(`update public.invoices set status = 'open' where id = $1::uuid`, [
        novPurchase.invoiceId,
      ]);
      await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: novPurchase.invoiceId, expenseAccountCode: "710" },
        actorId,
      );

      // 5) Ortaklar Cari (`131/331`) — Ters Kayıt (`2×` Borç/Alacak Tersliği):
      //    MAS'ta `131` Borç `15.000,00 TRY` (`+15.000`), SMMM'de yanlışlıkla `131` Alacak `15.000,00 TRY` (`-15.000`)!
      //    -> Fark = `+30.000,00 TRY` (`2 × 15.000,00 TRY` -> `reversed_or_sign_flipped`)!
      await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-22",
          description: "F44 Ortaklar Cari Ödünç Çıkışı (131 Borç / 500.99 Alacak)",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:partner:131:15000",
          lines: [
            { accountCode: "131", debitNative: 15000, creditNative: 0 },
            { accountCode: "500.99", debitNative: 0, creditNative: 15000 },
          ],
        },
        actorId,
      );

      // 6) KDV Grubu (`190/191/391`) — Yuvarlama Toleransı (`+0,03 TRY`):
      //    MAS: `191 = 6.000`, `391 = 10.000` -> Net `-4.000,00 TRY`.
      //    SMMM: `191 = 6.000`, `391 = 10.000,03` -> Net `-4.000,03 TRY`.
      //    -> Fark (`MAS - Yasal`) = `+0,03 TRY` (`rounding_tolerance`, `withinRoundingTolerance = true`, `discrepancyGroupCount` artmaz, 0'a ezilmez)!

      const smmmCsv = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "100;100 KASA ANA HESAP;50000,00;8000,00",
        "102;102 BANKALAR ANA HESAP;130000,00;0,00",
        "102.01;VAKIFBANK TL;100000,00;0,00",
        "102.02;DENİZBANK USD (1000 USD @ 30,00 ESKİ KUR);30000,00;0,00",
        "120;120 ALICILAR ANA HESAP;84000,00;0,00",
        "120.01.001;MÜŞTERİ BETA MAKİNA LTD. 4412000001;84000,00;0,00",
        "131;131 ORTAKLARDAN ALACAKLAR (TERS KAYIT ALACAK);0,00;15000,00",
        "191;191 İNDİRİLECEK KDV;6000,00;0,00",
        "320.01.001;TEDARİKÇİ ÇELİK A.Ş. 4432000001;0,00;0,00",
        "391;391 HESAPLANAN KDV;0,00;10000,03",
        "500.99;500.99 AÇILIŞ VE DENKLEŞTİRME;0,00;174999,97",
        "600;600 YURTİÇİ SATIŞLAR;0,00;70000,00",
        "770;770 GENEL YÖNETİM GİDERLERİ (STORNO EKSİK);8000,00;0,00",
      ].join("\r\n");

      // Bağımsız `BigInt` kuruş oracle ile yaprak toplamlarını doğrula (102 ve 120 yaprak değil!)
      const oraMizan = oraReconcileMizanLeaves([
        { accountCode: "100", debitKurus: BigInt(5000000), creditKurus: BigInt(800000) },
        { accountCode: "102", debitKurus: BigInt(13000000), creditKurus: BigInt(0) },
        { accountCode: "102.01", debitKurus: BigInt(10000000), creditKurus: BigInt(0) },
        { accountCode: "102.02", debitKurus: BigInt(3000000), creditKurus: BigInt(0) },
        { accountCode: "120", debitKurus: BigInt(8400000), creditKurus: BigInt(0) },
        { accountCode: "120.01.001", debitKurus: BigInt(8400000), creditKurus: BigInt(0) },
        { accountCode: "131", debitKurus: BigInt(0), creditKurus: BigInt(1500000) },
        { accountCode: "191", debitKurus: BigInt(600000), creditKurus: BigInt(0) },
        { accountCode: "320.01.001", debitKurus: BigInt(0), creditKurus: BigInt(0) },
        { accountCode: "391", debitKurus: BigInt(0), creditKurus: BigInt(1000003) },
        { accountCode: "500.99", debitKurus: BigInt(0), creditKurus: BigInt(17499997) },
        { accountCode: "600", debitKurus: BigInt(0), creditKurus: BigInt(7000000) },
        { accountCode: "770", debitKurus: BigInt(800000), creditKurus: BigInt(0) },
      ]);
      expect(oraMizan.isSelfBalanced).toBe(true);
      expect(oraMizan.nonLeafCodes).toEqual(["102", "120"]);
      expect(oraKurusToTryNumber(oraMizan.totalDebitKurus)).toBe(278000);
      expect(oraKurusToTryNumber(oraMizan.totalCreditKurus)).toBe(278000);

      // "Flag, Never Mutate" kanıtı için mutabakat öncesi satır sayısı ve tutar toplamı
      const mgmtSnapBefore = await pool.query<{ cnt: number; dr: string; cr: string }>(
        `select count(*)::int as cnt,
                coalesce(sum(debit_try), 0)::numeric(16,2)::text as dr,
                coalesce(sum(credit_try), 0)::numeric(16,2)::text as cr
           from public.management_journal_lines`,
      );

      const outcome = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11 Kasım SMMM Mizanı",
          sourceSoftware: "Luca",
          originalFilename: "kasim_2026_luca.csv",
          buffer: Buffer.from(smmmCsv, "utf8"),
        },
        actorId,
      );

      const mgmtSnapAfter = await pool.query<{ cnt: number; dr: string; cr: string }>(
        `select count(*)::int as cnt,
                coalesce(sum(debit_try), 0)::numeric(16,2)::text as dr,
                coalesce(sum(credit_try), 0)::numeric(16,2)::text as cr
           from public.management_journal_lines`,
      );
      expect(mgmtSnapAfter.rows[0]).toEqual(mgmtSnapBefore.rows[0]);

      const run = outcome.run;
      expect(run.isSelfBalanced).toBe(true);
      expect(run.statutoryTotalDebitTry).toBe(oraKurusToTryNumber(oraMizan.totalDebitKurus));
      expect(run.statutoryTotalCreditTry).toBe(oraKurusToTryNumber(oraMizan.totalCreditKurus));
      expect(run.roundingToleranceTry).toBe(0.05);
      expect(run.roundingToleranceGroupCount).toBe(1);

      const byGroup = new Map(run.items.map((i) => [i.tdhpGroupCode, i]));

      // (1) Eksik hareket (`missing_transaction`) -> `320` (+36.000,00 TRY)
      const g320 = byGroup.get("320")!;
      expect(g320.deltaTry).toBe(oraKurusToTryNumber(BigInt(3600000) - BigInt(0)));
      expect(g320.discrepancyClass).toBe("missing_transaction");
      expect(g320.rootCauseCode).toBe("MISSING_PURCHASE_INVOICE");
      expect(g320.responsibleOwner.length).toBeGreaterThan(3);
      expect(g320.candidateEvidence.some((ev) => ev.docRef === "F44-PUR-MISSING-36K")).toBe(true);

      // (2) Dönem kesim / aynı tutar farklı tarih (`cutoff_timing_shift`) -> `120` (-24.000,00 TRY, `2026-12-02`)
      const g120 = byGroup.get("120")!;
      expect(g120.deltaTry).toBe(oraKurusToTryNumber(BigInt(6000000) - BigInt(8400000)));
      expect(g120.discrepancyClass).toBe("cutoff_timing_shift");
      expect(g120.rootCauseCode).toBe("CUTOFF_UNBILLED_OR_UNALLOCATED_CASH");
      expect(
        g120.candidateEvidence.some(
          (ev) => ev.docRef === "F44-SLS-CUTOFF-24K" && ev.docDate === "2026-12-02" && ev.amountTry === 24000,
        ),
      ).toBe(true);

      // (3a) Ters kayıt (`2×` borç/alacak tersliği -> `reversed_or_sign_flipped`) -> `131/331` (+30.000,00 TRY = 2 × 15.000,00)
      const g131 = byGroup.get("131/331")!;
      const ora131 = oraIsDebitCreditTransposition(BigInt(1500000), BigInt(0), BigInt(0), BigInt(1500000));
      expect(ora131.transposed).toBe(true);
      expect(g131.deltaTry).toBe(oraKurusToTryNumber(ora131.deltaKurus));
      expect(g131.discrepancyClass).toBe("reversed_or_sign_flipped");
      expect(g131.explanation).toContain("Ters kayıt / borç-alacak yön tersliği");
      expect(g131.candidateEvidence.length).toBeGreaterThan(0);

      // (3b) Eksik storno (`reversed_or_sign_flipped`) -> `100` (+8.000,00 TRY)
      const g100 = byGroup.get("100")!;
      expect(g100.deltaTry).toBe(oraKurusToTryNumber(BigInt(5000000) - BigInt(4200000)));
      expect(g100.discrepancyClass).toBe("reversed_or_sign_flipped");
      expect(g100.explanation).toContain("Ters kayıt / storno farkı");
      expect(g100.candidateEvidence.some((ev) => ev.amountTry === 8000)).toBe(true);

      // (4) Döviz değerleme farkı (`fx_valuation_difference`) -> `102` (+2.500,00 TRY VUK 280 kur farkı)
      const g102 = byGroup.get("102")!;
      expect(g102.deltaTry).toBe(oraKurusToTryNumber(BigInt(13250000) - BigInt(13000000)));
      expect(g102.discrepancyClass).toBe("fx_valuation_difference");
      expect(g102.rootCauseCode).toBe("UNBOOKED_BANK_TXN_OR_FX");
      expect(g102.explanation).toContain("Döviz kur değerleme farkı");
      expect(g102.candidateEvidence.some((ev) => ev.amountTry === 2500)).toBe(true);

      // (5) Yuvarlama toleransı (`rounding_tolerance`) -> `190/191/391` (+0,03 TRY, Flag-Never-Mutate!)
      const gVat = byGroup.get("190/191/391")!;
      expect(gVat.deltaTry).toBe(0.03);
      expect(gVat.withinRoundingTolerance).toBe(true);
      expect(gVat.discrepancyClass).toBe("rounding_tolerance");
      expect(gVat.rootCauseCode).toBe("MATCHED");
      expect(gVat.severity).toBe("info");

      // Görev oluşturma (`createActionFromReconciliationItem`), sorumlu ve çözüm kanıtı görünürlüğü
      const { actionItemId: taskId } = await createActionFromReconciliationItem(pool, g320.id, actorId);
      // İkinci kez çağrıldığında idempotent olarak aynı görevi döndürür
      const { actionItemId: taskIdAgain } = await createActionFromReconciliationItem(pool, g320.id, actorId);
      expect(taskIdAgain).toBe(taskId);

      // Çözüm kanıtı işlendiğinde (`action_items.status = 'done'`) `loadReconciliationRun` ve `listReconciliationTasks` üzerinde görünür!
      await pool.query(
        `update public.action_items
            set status = 'done',
                note = 'SMMM Kasım ek yevmiye fişi #1482 ile F44-PUR-MISSING-36K (36.000,00 TRY) kayda alındı.',
                updated_at = now()
          where id = $1::uuid`,
        [taskId],
      );

      const reloadedRun = await loadReconciliationRun(pool, run.runId);
      const reloaded320 = reloadedRun!.items.find((i) => i.tdhpGroupCode === "320")!;
      expect(reloaded320.actionItemId).toBe(taskId);
      expect(reloaded320.actionItemOwner).toBe(g320.responsibleOwner);
      expect(reloaded320.actionItemStatus).toBe("done");
      expect(reloaded320.resolutionEvidence).toContain("#1482");

      const tasksList = await listReconciliationTasks(pool, 10);
      expect(tasksList.some((t) => t.id === taskId && t.status === "done" && (t.resolutionEvidence ?? "").includes("#1482"))).toBe(
        true,
      );

      // 120.xx / 320.xx VKN Bazlı Alt Hesap Köprüsü doğrulaması (`asOfDate = 2026-11-30`)
      const subBridge = await loadSubAccountCounterpartyBridge(
        pool,
        run.statutoryTrialBalanceId,
        "2026-11-30",
      );
      const sub120 = subBridge.find((r) => r.accountCode === "120.01.001")!;
      const sub320 = subBridge.find((r) => r.accountCode === "320.01.001")!;
      expect(sub120.matchMethod).toBe("vkn");
      expect(sub120.matchedPartyId).toBe(custBeta.partyId);
      expect(sub120.masOpenNetTry).toBe(60000); // Aralık cutoff faturası 2026-11-30 itibarıyla açık bakiyeye dahil edilmez!
      expect(sub120.statutoryNetTry).toBe(84000);
      expect(sub120.deltaTry).toBe(-24000);

      expect(sub320.matchMethod).toBe("vkn");
      expect(sub320.matchedPartyId).toBe(vendCelik.partyId);
      expect(sub320.masOpenNetTry).toBe(36000);
      expect(sub320.statutoryNetTry).toBe(0);
      expect(sub320.deltaTry).toBe(36000);

      // G06 (`BLANK != ZERO`): TCMB kuru olmayan açık CHF faturasında VKN alt-hesap köprüsü 0,00 üretmez (`null` döner)
      const chfNoRateInv = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F44-SLS-CHF-NORATE",
          partyId: custExport.partyId,
          issueDate: "2026-11-25",
          dueDate: "2026-12-25",
          currency: "CHF",
          lines: [{ description: "CHF İhracat Parçası", quantity: 1, unitPrice: 1000, taxRate: 0 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: chfNoRateInv.invoiceId, status: "open" }, actorId);
      const g06Mizan = await importStatutoryMizanIdempotent(
        pool,
        {
          asOfDate: "2026-11-25",
          periodLabel: "2026-11 G06 Alt Hesap Test",
          sourceSoftware: "Luca",
          originalFilename: "g06_sub.csv",
          buffer: Buffer.from(
            [
              "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
              "120.02.001;EURO CNC EXPORT AG 4412000002;35000,00;0,00",
              "500.99;DENKLEŞTİRME;0,00;35000,00",
            ].join("\r\n"),
            "utf8",
          ),
        },
        actorId,
      );
      const g06Bridge = await loadSubAccountCounterpartyBridge(
        pool,
        g06Mizan.trialBalanceId,
        "2026-11-25",
      );
      expect(g06Bridge[0]?.matchedPartyId).toBe(custExport.partyId);
      expect(g06Bridge[0]?.missingFxRateCount).toBe(1);
      expect(g06Bridge[0]?.masOpenNetTry).toBeNull();
      expect(g06Bridge[0]?.deltaTry).toBeNull();
      expect(g06Bridge[0]?.aligned).toBe(false);
    });

    it("3) Altın SMMM Mizan Seti (buildGoldenSmmmMizanSet: exactMatch + discrepancyVariant), CSG-06 SHA-256 idempotency (ardışık + eşzamanlı Promise.all + v2 revizyon zinciri) ve CSG-04 çoklu tüzel kişilik izolasyonunu kanıtlar", async () => {
      await wipeFinancialWorkspace(pool);

      const goldenMizans = await buildGoldenSmmmMizanSet();
      const oraExact = GOLDEN_PR_ORACLE.smmmMizan.exactMatch;
      const oraDisc = GOLDEN_PR_ORACLE.smmmMizan.discrepancyVariant;

      // Altın `exactMatch` yaprak bakiyelerine birebir karşılık gelen yönetim defteri başlangıç durumunu kur
      await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-28",
          description: "F44 Golden PR Yönetim Defteri Referans Durumu",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:golden:exact:baseline",
          lines: [
            { accountCode: "100", debitNative: 200, creditNative: 0 },
            { accountCode: "101.01", debitNative: 126000, creditNative: 0 },
            { accountCode: "102", debitNative: 157000, creditNative: 0 },

            { accountCode: "102", debitNative: 0, creditNative: 17000 },
            { accountCode: "103", debitNative: 0, creditNative: 75000 },
            { accountCode: "120", debitNative: 60000, creditNative: 0 },

            { accountCode: "120", debitNative: 0, creditNative: 24000 },
            { accountCode: "191", debitNative: 5000, creditNative: 0 },
            { accountCode: "253", debitNative: 550000, creditNative: 0 },
            { accountCode: "300", debitNative: 30000, creditNative: 0 },

            { accountCode: "300", debitNative: 0, creditNative: 690000 },
            { accountCode: "320", debitNative: 57000, creditNative: 0 },

            { accountCode: "320", debitNative: 0, creditNative: 75000 },
            { accountCode: "391", debitNative: 0, creditNative: 5000 },
            { accountCode: "500.99", debitNative: 0, creditNative: 89200 },
            { accountCode: "600", debitNative: 0, creditNative: 55000 },
            { accountCode: "710", debitNative: 25000, creditNative: 0 },
            { accountCode: "720", debitNative: 6000, creditNative: 0 },
            { accountCode: "730", debitNative: 3000, creditNative: 0 },
            { accountCode: "770", debitNative: 10000, creditNative: 0 },

            { accountCode: "770", debitNative: 0, creditNative: 5000 },
            { accountCode: "780", debitNative: 6000, creditNative: 0 },
          ],
        },
        actorId,
      );

      // ── 3A. `CSG-06`: Eşzamanlı (`Promise.all` 3×) ve ardışık idempotent yükleme -> TEK `statutory_trial_balances` + TEK `run`!
      const [conc1, conc2, conc3] = await Promise.all([
        importAndReconcileStatutoryMizan(
          pool,
          {
            asOfDate: goldenMizans.exactMatch.asOfDate,
            periodLabel: goldenMizans.exactMatch.periodLabel,
            sourceSoftware: "Luca",
            originalFilename: "golden_exact_2026_11.xlsx",
            buffer: goldenMizans.exactMatch.xlsxBuffer,
          },
          actorId,
        ),
        importAndReconcileStatutoryMizan(
          pool,
          {
            asOfDate: goldenMizans.exactMatch.asOfDate,
            periodLabel: goldenMizans.exactMatch.periodLabel,
            sourceSoftware: "Luca",
            originalFilename: "golden_exact_2026_11.xlsx",
            buffer: goldenMizans.exactMatch.xlsxBuffer,
          },
          actorId,
        ),
        importAndReconcileStatutoryMizan(
          pool,
          {
            asOfDate: goldenMizans.exactMatch.asOfDate,
            periodLabel: goldenMizans.exactMatch.periodLabel,
            sourceSoftware: "Luca",
            originalFilename: "golden_exact_2026_11.xlsx",
            buffer: goldenMizans.exactMatch.xlsxBuffer,
          },
          actorId,
        ),
      ]);

      expect(conc1.imported.trialBalanceId).toBe(conc2.imported.trialBalanceId);
      expect(conc2.imported.trialBalanceId).toBe(conc3.imported.trialBalanceId);
      expect(conc1.run.runId).toBe(conc2.run.runId);
      expect(conc2.run.runId).toBe(conc3.run.runId);

      // Ardışık tekrar yükleme (`reusedExistingRun = true`, `idempotentReplay = true`, 0 yeni satır!)
      const replay = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: goldenMizans.exactMatch.asOfDate,
          periodLabel: goldenMizans.exactMatch.periodLabel,
          sourceSoftware: "Luca",
          originalFilename: "golden_exact_2026_11_copy.xlsx",
          buffer: goldenMizans.exactMatch.xlsxBuffer,
        },
        actorId,
      );
      expect(replay.imported.idempotentReplay).toBe(true);
      expect(replay.reusedExistingRun).toBe(true);
      expect(replay.imported.trialBalanceId).toBe(conc1.imported.trialBalanceId);
      expect(replay.run.runId).toBe(conc1.run.runId);

      expect(replay.imported.leafCount).toBe(oraExact.leafCount);
      expect(replay.imported.nonLeafCount).toBe(oraExact.nonLeafCount);
      expect(replay.imported.totalDebitTry).toBe(oraExact.totalDebitTry);
      expect(replay.imported.totalCreditTry).toBe(oraExact.totalCreditTry);
      expect(replay.run.discrepancyGroupCount).toBe(oraExact.discrepancyGroupCount);
      expect(replay.run.versionNo).toBe(1);

      const tbCountAfterExact = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.statutory_trial_balances`,
      );
      const runCountAfterExact = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.trial_balance_reconciliation_runs`,
      );
      expect(tbCountAfterExact.rows[0].n).toBe(1);
      expect(runCountAfterExact.rows[0].n).toBe(1);

      // ── 3B. `CSG-06` Revize Mizan (`discrepancyVariant`, yeni `file_sha256` aynı `(legal_entity_id, as_of_date)` için) -> `versionNo = 2`!
      const revised = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: goldenMizans.discrepancyVariant.asOfDate,
          periodLabel: goldenMizans.discrepancyVariant.periodLabel,
          sourceSoftware: "Luca",
          originalFilename: "golden_discrepancy_2026_11.xlsx",
          buffer: goldenMizans.discrepancyVariant.xlsxBuffer,
        },
        actorId,
      );
      expect(revised.imported.idempotentReplay).toBe(false);
      expect(revised.reusedExistingRun).toBe(false);
      expect(revised.imported.versionNo).toBe(2);
      expect(revised.imported.previousTrialBalanceId).toBe(conc1.imported.trialBalanceId);
      expect(revised.run.versionNo).toBe(2);
      expect(revised.run.previousTrialBalanceId).toBe(conc1.imported.trialBalanceId);
      expect(revised.imported.totalDebitTry).toBe(oraDisc.totalDebitTry);
      expect(revised.imported.totalCreditTry).toBe(oraDisc.totalCreditTry);

      const discMap = new Map(revised.run.items.map((i) => [i.tdhpGroupCode, i]));
      for (const [grpCode, exp] of Object.entries(oraDisc.expectedGroupDeltasTry)) {
        const item = discMap.get(grpCode)!;
        expect(item).toBeDefined();
        expect(item.managementNetTry).toBe(exp.managementNetTry);
        expect(item.statutoryNetTry).toBe(exp.statutoryNetTry);
        // `trial-balance-bridge` fark işareti `MAS - Yasal` (`managementNetTry - statutoryNetTry`)
        expect(item.deltaTry).toBe(
          oraKurusToTryNumber(
            oraParseTryToKurus(exp.managementNetTry) - oraParseTryToKurus(exp.statutoryNetTry),
          ),
        );
        expect(Math.abs(item.deltaTry)).toBe(Math.abs(exp.deltaTry));
        expect(item.rootCauseCode).toBe(exp.rootCauseCode);
      }

      // ── 3C. `CSG-04`: İkinci tüzel kişilik (`MAS-SUB-F44`) izolasyonu — aynı dosya SHA-256 bile olsa farklı tüzel kişilikte kendi kaydını alır ve çapraz sızıntı olmaz!
      const subMizanCsv = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "102;BANKALAR (MAS-SUB);40000,00;0,00",
        "500.99;AÇILIŞ KÖPRÜSÜ (MAS-SUB);0,00;40000,00",
      ].join("\r\n");

      const subResult = await withLegalEntityScope(subEntityId, async (subPool) => {
        const subClient = await pool.connect();
        try {
          await subClient.query("begin");
          await subClient.query(
            `insert into public.cash_accounts
               (name, account_type, currency, opening_balance, opening_balance_date, is_active, legal_entity_id)
             values ('MAS-SUB İş Bankası TL', 'bank_account', 'TRY', 40000.00, '2026-11-01', true, $1::uuid)`,
            [subEntityId],
          );
          const subJe = await subClient.query<{ id: string }>(
            `insert into public.management_journal_entries
               (entry_date, source_type, description, status, idempotency_key, legal_entity_id, created_by)
             values ('2026-11-01', 'opening_balance', 'MAS-SUB Açılış Fişi', 'posted', 'f44:sub:opening:40k', $1::uuid, $2::uuid)
             returning id::text as id`,
            [subEntityId, actorId],
          );
          await subClient.query(
            `insert into public.management_journal_lines
               (entry_id, line_no, account_id, native_currency, fx_rate, debit_native, credit_native, debit_try, credit_try, line_memo)
             values
               ($1::uuid, 1, (select id from public.management_accounts where code = '102' limit 1), 'TRY', 1, 40000.00, 0, 40000.00, 0, 'MAS-SUB banka açılışı'),
               ($1::uuid, 2, (select id from public.management_accounts where code = '500.99' limit 1), 'TRY', 1, 0, 40000.00, 0, 40000.00, 'MAS-SUB açılış köprüsü')`,
            [subJe.rows[0].id],
          );
          await subClient.query("commit");
        } catch (err) {
          await subClient.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          subClient.release();
        }

        const imp = await importAndReconcileStatutoryMizan(
          subPool,
          {
            asOfDate: "2026-11-30",
            periodLabel: "2026-11 MAS-SUB Mizanı",
            sourceSoftware: "Logo",
            originalFilename: "mas_sub_kasim.csv",
            buffer: Buffer.from(subMizanCsv, "utf8"),
          },
          actorId,
        );
        const subFourWay = await loadFourWaySubledgerHealth(subPool);
        const subList = await listStatutoryTrialBalances(subPool);
        return { imp, subFourWay, subList };
      });

      expect(subResult.imp.imported.legalEntityId).toBe(subEntityId);
      expect(subResult.imp.run.legalEntityId).toBe(subEntityId);
      // MAS-SUB mizanı YALNIZ MAS-SUB yönetim defteriyle (`40.000 TRY`) karşılaştırılır (`MAS-HQ`'nun `140.000 TRY`'si sızmaz!)
      expect(subResult.imp.run.discrepancyGroupCount).toBe(0);
      expect(subResult.subFourWay.alignedCount).toBe(4);
      expect(subResult.subFourWay.pillars.find((p) => p.key === "bank_102")?.subledgerTry).toBe(40000);
      expect(subResult.subList).toHaveLength(1);
      expect(subResult.subList[0].id).toBe(subResult.imp.imported.trialBalanceId);

      // `MAS-HQ` kapsamından bakıldığında `MAS-SUB` mizanı ve koşusu GÖRÜNMEZ (`null` / `NOT_FOUND`)!
      await withLegalEntityScope(defaultEntityId, async (hqPool) => {
        const hqList = await listStatutoryTrialBalances(hqPool);
        expect(hqList.every((m) => m.legalEntityId === defaultEntityId)).toBe(true);
        expect(hqList.some((m) => m.id === subResult.imp.imported.trialBalanceId)).toBe(false);

        const crossRun = await loadReconciliationRun(hqPool, subResult.imp.run.runId);
        expect(crossRun).toBeNull();

        await expect(
          reconcileTrialBalance(hqPool, subResult.imp.imported.trialBalanceId, actorId),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      // Konsolide görünümde (`entityId = null`) `MAS-SUB` mizanı yine kendi tüzel kişilik defteriyle (`40.000 TRY`) mutabık kalır!
      const consolidatedSubRecon = await withLegalEntityScope(null, async (consPool) =>
        reconcileTrialBalance(consPool, subResult.imp.imported.trialBalanceId, actorId),
      );
      expect(consolidatedSubRecon.discrepancyGroupCount).toBe(0);
      expect(consolidatedSubRecon.items.find((i) => i.tdhpGroupCode === "102")?.managementNetTry).toBe(40000);

      // Ayrıca `importStatutoryMizanIdempotent` doğrudan çağrıldığında da aynı SHA-256 için mevcut kaydı döner
      const directSubReplay = await importStatutoryMizanIdempotent(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11 MAS-SUB Mizanı",
          sourceSoftware: "Logo",
          originalFilename: "mas_sub_kasim.csv",
          buffer: Buffer.from(subMizanCsv, "utf8"),
        },
        actorId,
        { legalEntityId: subEntityId },
      );
      expect(directSubReplay.idempotentReplay).toBe(true);
      expect(directSubReplay.trialBalanceId).toBe(subResult.imp.imported.trialBalanceId);
    });

    it("4) signOffReconciliation: 5 rol RBAC sınırını, canlı sunucu fark/FIN-03/provisional_fx/dengesiz-mizan sahtecilik reddini, istisnalı imzada gerçek fark sayısına yükseltmeyi ve append-only (23514) değişmezliğini kanıtlar", async () => {
      await wipeFinancialWorkspace(pool);

      // ── 4A. RBAC Negatif Kanıt: `viewer` ve `finance_operator` imzalayamaz (0 satır + 0 audit izi)
      const signoffCountBeforeRbac = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.reconciliation_signoffs`,
      );
      const auditCountBeforeRbac = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_logs where entity_table = 'reconciliation_signoffs'`,
      );

      for (const deniedRole of ["viewer", "finance_operator"] as const) {
        await expect(
          signOffReconciliation(
            pool,
            {
              periodMonth: "2026-11",
              scope: "workbook_source",
              status: "signed_clean",
              openExceptionCount: 0,
            },
            roleUserIds[deniedRole],
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }

      const signoffCountAfterRbac = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.reconciliation_signoffs`,
      );
      const auditCountAfterRbac = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_logs where entity_table = 'reconciliation_signoffs'`,
      );
      expect(signoffCountAfterRbac.rows[0].n).toBe(signoffCountBeforeRbac.rows[0].n);
      expect(auditCountAfterRbac.rows[0].n).toBe(auditCountBeforeRbac.rows[0].n);

      // ── 4B. `FIN-03` Sahtecilik Reddi: Banka açılışı NULL iken `openExceptionCount: 0` ile `signed_clean` gönderilirse sunucu REDDEDER!
      const bankIban = computeSyntheticTurkishIban("00015", "0000440000000707");
      const bankAcct = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F44 İmza Test Bankası TL",
          kind: "bank",
          currency: "TRY",
          openingBalance: null,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: bankIban,
          isActive: true,
        },
        actorId,
      );

      await expect(
        signOffReconciliation(
          pool,
          {
            periodMonth: "2026-11",
            scope: "bank_cash",
            status: "signed_clean",
            openExceptionCount: 0, // İstemci 0 fark beyan ederek sahtecilik deniyor!
          },
          roleUserIds.finance_approver,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });

      // İstisnalı imzada (`signed_with_exceptions`) istemci `openExceptionCount: 0` gönderse bile sunucu gerçek engel adedine (`>= 1`) yükseltir!
      const excSignId = await signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "bank_cash",
          status: "signed_with_exceptions",
          openExceptionCount: 0,
          notes: "FIN-03 banka açılış ekstresi SMMM teyidi bekleniyor.",
        },
        roleUserIds.finance_approver,
      );
      const excRow = await pool.query<{ open_exception_count: number }>(
        `select open_exception_count::int as open_exception_count from public.reconciliation_signoffs where id = $1::uuid`,
        [excSignId],
      );
      expect(excRow.rows[0].open_exception_count).toBeGreaterThanOrEqual(1);

      // ── 4C. Açılış girilir (`50.000 TRY`), ancak 4 yönlü fark (`+500 TRY` karşılıksız yevmiye) varken `signed_clean` YİNE reddedilir!
      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          cashAccountId: bankAcct.cashAccountId,
          name: "F44 İmza Test Bankası TL",
          kind: "bank",
          currency: "TRY",
          openingBalance: 50000,
          openingBalanceDate: "2026-11-01",
          bankName: "Vakıfbank",
          iban: bankIban,
          isActive: true,
        },
        actorId,
      );
      const rogueJe = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-15",
          description: "Alt-defterde karşılığı olmayan 500 TRY banka fişi",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:signoff:rogue:500",
          lines: [
            { accountCode: "102", debitNative: 500, creditNative: 0 },
            { accountCode: "642", debitNative: 0, creditNative: 500 },
          ],
        },
        actorId,
      );

      await expect(
        signOffReconciliation(
          pool,
          {
            periodMonth: "2026-11",
            scope: "bank_cash",
            status: "signed_clean",
            openExceptionCount: 0,
          },
          roleUserIds.finance_manager,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });

      // Storno edilince `bank_cash` temizlenir! Fakat `provisional_fx` fişi eklenirse yine `signed_clean` reddedilir!
      await reverseManagementEntry(pool, rogueJe.entryId, "Hatalı fiş iptali", actorId);
      const provFxJe = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-16",
          description: "Geçici kurlu USD banka fişi",
          // CHF için hiç TCMB kuru yok -> posting-engine fişi otomatik 'provisional_fx' yazar (asla 1.0 kur yazmaz)
          currency: "CHF",
          status: "posted",
          idempotencyKey: "f44:signoff:provfx",
          lines: [
            { accountCode: "102", debitNative: 100, creditNative: 0 },
            { accountCode: "600", debitNative: 0, creditNative: 100 },
          ],
        },
        actorId,
      );

      await expect(
        signOffReconciliation(
          pool,
          {
            periodMonth: "2026-11",
            scope: "bank_cash",
            status: "signed_clean",
            openExceptionCount: 0,
          },
          roleUserIds.finance_manager,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });

      expect(provFxJe.status).toBe("provisional_fx");
      // TCMB CHF kuru gelince recordRate içindeki otomatik revalueProvisionalFxEntries geçici fişi 'posted' yapar;
      // ardından tekrar çağrıldığında idempotent (0) döner ve storno ile temizlenir (sessiz silme yok).
      await recordRate(
        pool,
        { baseCurrency: "CHF", quoteCurrency: "TRY", rate: 35, rateDate: "2026-11-16", source: "tcmb" },
        actorId,
      );
      const afterAutoReval = await pool.query<{ status: string; dr_try: string }>(
        `select je.status,
                coalesce(sum(jl.debit_try), 0)::numeric(16,2)::text as dr_try
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
          where je.id = $1::uuid
          group by je.id`,
        [provFxJe.entryId],
      );
      expect(afterAutoReval.rows[0]?.status).toBe("posted");
      expect(Number(afterAutoReval.rows[0]?.dr_try)).toBe(3500);
      const revalIdem = await revalueProvisionalFxEntries(pool, actorId);
      expect(revalIdem).toEqual({ revaluedCount: 0, stillProvisionalCount: 0 });
      await reverseManagementEntry(pool, provFxJe.entryId, "Geçici kur fişi iptali", actorId);

      // Şimdi `bank_cash` gerçekten 0 fark ve 0 engel taşıyor -> `finance_approver` temiz imzalayabilir!
      const cleanBankSignId = await signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "bank_cash",
          status: "signed_clean",
          openExceptionCount: 0,
          notes: "Kasım 2026 banka/kasa mutabakatı sıfır fark ile doğrulandı.",
        },
        roleUserIds.finance_approver,
      );
      expect(cleanBankSignId).toMatch(/^[0-9a-f-]{36}$/i);

      // ── 4D. `trial_balance` kapsamında: (1) koşu yokken reddedilir, (2) fark varken reddedilir, (3) tam mutabık mizan yüklenince `finance_manager` ve `admin` temiz imzalayabilir!
      await expect(
        signOffReconciliation(
          pool,
          {
            periodMonth: "2026-11",
            scope: "trial_balance",
            status: "signed_clean",
            openExceptionCount: 0,
          },
          roleUserIds.finance_manager,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });

      const mismatchedMizan = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "102;BANKALAR;45000,00;0,00",
        "500.99;AÇILIŞ;0,00;45000,00",
      ].join("\r\n");
      await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11 Farklı Mizan",
          sourceSoftware: "Luca",
          originalFilename: "farkli.csv",
          buffer: Buffer.from(mismatchedMizan, "utf8"),
        },
        actorId,
      );

      await expect(
        signOffReconciliation(
          pool,
          {
            periodMonth: "2026-11",
            scope: "trial_balance",
            status: "signed_clean",
            openExceptionCount: 0,
          },
          roleUserIds.finance_manager,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });

      const cleanMizan = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "102;BANKALAR;50000,00;0,00",
        "500.99;AÇILIŞ;0,00;50000,00",
      ].join("\r\n");
      const cleanRecon = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11 Tam Mutabık Mizan (v2)",
          sourceSoftware: "Luca",
          originalFilename: "temiz_v2.csv",
          buffer: Buffer.from(cleanMizan, "utf8"),
        },
        actorId,
      );
      expect(cleanRecon.run.discrepancyGroupCount).toBe(0);

      const cleanTbSignId = await signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "trial_balance",
          status: "signed_clean",
          openExceptionCount: 0,
          notes: "Kasım 2026 v2 SMMM mizanı 0 fark grubu ile temiz imzalandı.",
        },
        roleUserIds.finance_manager,
      );
      const cleanArApSignId = await signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "ar_ap",
          status: "signed_clean",
          openExceptionCount: 0,
          notes: "AR/AP temiz imzası (admin).",
        },
        roleUserIds.admin,
      );
      expect(cleanTbSignId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(cleanArApSignId).toMatch(/^[0-9a-f-]{36}$/i);

      // Append-only kanıt: `reconciliation_signoffs` satırı UPDATE ve DELETE edilemez (`23514`)!
      await expect(
        pool.query(
          `update public.reconciliation_signoffs set status = 'signed_with_exceptions' where id = $1::uuid`,
          [cleanTbSignId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(`delete from public.reconciliation_signoffs where id = $1::uuid`, [cleanTbSignId]),
      ).rejects.toMatchObject({ code: "23514" });

      // `CSG-04` İmza listeleme izolasyonu: `MAS-SUB` kapsamından `MAS-HQ` imzaları görünmez!
      const hqSignoffs = await withLegalEntityScope(defaultEntityId, (p) =>
        listReconciliationSignoffs(p, 20),
      );
      const subSignoffs = await withLegalEntityScope(subEntityId, (p) =>
        listReconciliationSignoffs(p, 20),
      );
      expect(hqSignoffs.length).toBe(4);
      expect(subSignoffs).toHaveLength(0);

      // Genel takip görevi (`createReconciliationTask`) idempotentlik kontrolü
      const manualTaskId1 = await createReconciliationTask(
        pool,
        {
          title: "Kasım 2026 banka valör incelemesi",
          severity: "high",
          owner: "Hazine Sorumlusu",
          relatedEntityTable: "cash_accounts",
          relatedEntityId: bankAcct.cashAccountId,
          note: "EFT valör kontrolü",
        },
        roleUserIds.finance_operator,
      );
      const manualTaskId2 = await createReconciliationTask(
        pool,
        {
          title: "Kasım 2026 banka valör incelemesi",
          severity: "high",
          owner: "Hazine Sorumlusu",
          relatedEntityTable: "cash_accounts",
          relatedEntityId: bankAcct.cashAccountId,
          note: "EFT valör kontrolü",
        },
        roleUserIds.finance_operator,
      );
      expect(manualTaskId2).toBe(manualTaskId1);
    });

    it("5) GET /api/ledger/reconciliation/[runId]/export 3 sekmeli (.xlsx) Mali Müşavir paketini sıfır veritabanı yan etkisiyle üretir ve başka tüzel kişiliğin koşusuna 404 döner", async () => {
      await wipeFinancialWorkspace(pool);

      await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-11-30",
          description: "F44 Export Test Fişi",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f44:export:je",
          lines: [
            { accountCode: "102", debitNative: 80000, creditNative: 0 },
            { accountCode: "120", debitNative: 48000, creditNative: 0 },
            { accountCode: "391", debitNative: 0, creditNative: 8000 },
            { accountCode: "600", debitNative: 0, creditNative: 40000 },
            { accountCode: "500.99", debitNative: 0, creditNative: 80000 },
          ],
        },
        actorId,
      );

      const exportCsv = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "102;BANKALAR;80000,00;0,00",
        "120;ALICILAR;36000,00;0,00",
        "391;HESAPLANAN KDV;0,00;6000,00",
        "600;YURTİÇİ SATIŞLAR;0,00;30000,00",
        "500.99;AÇILIŞ;0,00;80000,00",
      ].join("\r\n");

      const reconOutcome = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11 Export Mizan",
          sourceSoftware: "Luca",
          originalFilename: "export_mizan.csv",
          buffer: Buffer.from(exportCsv, "utf8"),
        },
        actorId,
      );

      const countsBefore = await pool.query<{
        je: number;
        jl: number;
        tb: number;
        runs: number;
        audits: number;
      }>(
        `select (select count(*)::int from public.management_journal_entries) as je,
                (select count(*)::int from public.management_journal_lines) as jl,
                (select count(*)::int from public.statutory_trial_balances) as tb,
                (select count(*)::int from public.trial_balance_reconciliation_runs) as runs,
                (select count(*)::int from public.audit_logs) as audits`,
      );

      const authMod = await import("@/lib/auth");
      const dbMod = await import("@/lib/db");
      const { GET } = await import("@/app/api/ledger/reconciliation/[runId]/export/route");

      const sessionSpy = vi.spyOn(authMod, "requireApiSession").mockResolvedValue({
        id: roleUserIds.viewer, // `viewer` has `select` on `trial_balance_reconciliation_runs` -> read-only export allowed!
        username: "f44.viewer@mas.local",
        displayName: "F44 Viewer",
        role: "viewer",
        mustChangePassword: false,
      });
      const poolSpy = vi.spyOn(dbMod, "getPool").mockReturnValue(pool);

      try {
        const res200 = await GET(
          new Request(
            `http://localhost:3000/api/ledger/reconciliation/${reconOutcome.run.runId}/export`,
            { headers: { [CORRELATION_HEADER]: "req-f44-export-readonly" } },
          ),
          { params: Promise.resolve({ runId: reconOutcome.run.runId }) },
        );
        expect(res200.status).toBe(200);
        expect(res200.headers.get(CORRELATION_HEADER)).toBe("req-f44-export-readonly");
        expect(res200.headers.get("content-type")).toBe(
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );

        const bytes = Buffer.from(await res200.arrayBuffer());
        expect(bytes.subarray(0, 2).toString("ascii")).toBe("PK");

        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer);
        expect(wb.worksheets.map((ws) => ws.name)).toEqual([
          "1_Ozet_Fark_Tablosu",
          "2_Eksik_Belge_Kanit_Listesi",
          "3_EBITDA_690_Koprusu",
        ]);

        // Sekme 1 üzerinde `120` fark satırının (`48.000 - 36.000 = +12.000 TRY`) kuruşu kuruşuna yer aldığını doğrula
        const ws1 = wb.getWorksheet("1_Ozet_Fark_Tablosu")!;
        let found120Delta: number | null = null;
        ws1.eachRow((row) => {
          if (String(row.getCell(1).value ?? "").trim() === "120") {
            found120Delta = Number(row.getCell(5).value);
          }
        });
        expect(found120Delta).toBe(12000);

        // Salt-okunurluk kanıtı: dışa aktarma hiçbir tabloya veya audit_logs'a yazmaz!
        const countsAfter = await pool.query<{
          je: number;
          jl: number;
          tb: number;
          runs: number;
          audits: number;
        }>(
          `select (select count(*)::int from public.management_journal_entries) as je,
                  (select count(*)::int from public.management_journal_lines) as jl,
                  (select count(*)::int from public.statutory_trial_balances) as tb,
                  (select count(*)::int from public.trial_balance_reconciliation_runs) as runs,
                  (select count(*)::int from public.audit_logs) as audits`,
        );
        expect(countsAfter.rows[0]).toEqual(countsBefore.rows[0]);

        // `CSG-04` Negatif Kanıt: Aktif tüzel kişilik `MAS-SUB` iken `MAS-HQ` koşusunun dışa aktarımı `404 NOT_FOUND` döner!
        await withLegalEntityScope(subEntityId, async (subScopedPool) => {
          poolSpy.mockReturnValueOnce(subScopedPool);
          const res404 = await GET(
            new Request(
              `http://localhost:3000/api/ledger/reconciliation/${reconOutcome.run.runId}/export`,
              { headers: { [CORRELATION_HEADER]: "req-f44-export-cross-entity" } },
            ),
            { params: Promise.resolve({ runId: reconOutcome.run.runId }) },
          );
          expect(res404.status).toBe(404);
          expect(await res404.json()).toEqual({
            error: { message: "Mutabakat koşusu bulunamadı.", code: "NOT_FOUND" },
          });
        });
      } finally {
        sessionSpy.mockRestore();
        poolSpy.mockRestore();
      }
    });
  },
);
