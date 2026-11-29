// F4.1 · 13 Haftalık Doğrudan Nakit Tahmini, Haftalık Bakiye Devir Zinciri (G04),
// Eksik vs Sıfır Ayrımı (G02 BLANK != ZERO), Çoklu Para Birimi Konsolidasyonu (G06 & DEC-F04-02),
// Çift Sayım Kalkanları (Çek/Ödeme/09_SIPARISLER/Tevkifat), VUK Md. 18 Tatil Kayması,
// Dondurulmuş Anlık Görüntü & Zamanlama vs Kalıcı Varyans Şelalesi (G05 dahil), RBAC & CSG-04 İzolasyonu
// ve /cashflow/13-week Tablo ↔ Grafik Paritesi Doğrulama Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL 16 testleri `assertDisposableTargetDb`
//   ve `isDisposableDatabaseName` koruması altında yalnız harcanabilir (`mas_radar_f41_verify` vb.) hedefte çalışır.

import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { can } from "@/lib/authz/matrix";
import { createForecast, createForecastLine } from "@/lib/budget/engine";
import { generateTrStatutoryObligations } from "@/lib/calendar/tr-tax-calendar";
import {
  ALL_CATEGORIES,
  buildAutoSeeded13WeekForecast,
  buildConsolidated13WeekForecast,
  compute13wVarianceWaterfall,
  freezeWeekly13wSnapshot,
  listFrozen13wSnapshots,
  load13wOperationalInputs,
  mondayOfWeek,
  recordCorporateCardStatement,
  recordPayrollTaxAccrual,
  recordPosSettlementBatch,
} from "@/lib/cashflow/rolling-13w-engine";
import { createCounterparty } from "@/lib/counterparties/engine";
import { getPool, runAsUser } from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
import { postManualManagementAdjustment } from "@/lib/ledger/posting-engine";
import { allocateBankTransaction } from "@/lib/receivables/engine";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { ensureSystemActor } from "../../scripts/db/seed-system-actor";
import { computeSyntheticTurkishIban } from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  oraConsolidateCurrencies,
  oraRolling13WeekChain,
  oraShiftVuk18BusinessDay,
} from "../fixtures/pr-golden/oracle";

let mockedRole: "viewer" | "finance_operator" | "finance_approver" | "finance_manager" | "admin" =
  "finance_manager";
let mockedUserId = "00000000-0000-4000-8000-000000000f41";

vi.mock("@/lib/authz/route-guard", () => ({
  requireRouteAccess: vi.fn(async () => null),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getRequestUser: vi.fn(async () => ({
      id: mockedUserId,
      username: "f41-tester",
      displayName: "F4.1 Test Kullanıcısı",
      role: mockedRole,
      mustChangePassword: false,
    })),
  };
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ ORACLE'I (SIFIR UYGULAMA ARİTMETİK / ENGINE BAĞIMLILIĞI — Plan §3)
 *    1 para birimi = 100n kuruş/sent; döviz kuru = 10_000n ölçekli (4 ondalık) tam sayı.
 *    `rolling-13w-engine` veya `@/lib/money` ASLA kendi çıktısını doğrulamak için çağrılmaz!
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_100 = BigInt(100);
const BI_5000 = BigInt(5000);
const BI_10000 = BigInt(10000);

function toKurus(amount: number | string): bigint {
  const raw = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const neg = raw.startsWith("-");
  const clean = neg ? raw.slice(1) : raw;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}00`.slice(0, 2);
  const abs = BigInt(whole) * BI_100 + BigInt(frac);
  return neg ? -abs : abs;
}

function fromKurus(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function parseRate4(rateStr: string | number): bigint {
  const raw = typeof rateStr === "number" ? rateStr.toFixed(4) : rateStr.trim();
  const [whole = "0", fracRaw = ""] = raw.split(".");
  const frac = `${fracRaw}0000`.slice(0, 4);
  return BigInt(whole) * BI_10000 + BigInt(frac);
}

function mulKurusByRateHalfUp(amountKurus: bigint, rate4: bigint): bigint {
  const neg = amountKurus < BI_0;
  const abs = neg ? -amountKurus : amountKurus;
  const converted = (abs * rate4 + BI_5000) / BI_10000;
  return neg ? -converted : converted;
}

interface OraBigIntWeekInput {
  readonly weekIndex: number; // 1..13
  readonly weekStart: string;
  readonly inflowKurus: bigint;
  readonly outflowKurus: bigint;
  readonly unknownItemCount?: number;
}

interface OraBigIntWeekOutput {
  readonly weekIndex: number;
  readonly weekStart: string;
  readonly openingKurus: bigint | null;
  readonly inflowKurus: bigint;
  readonly outflowKurus: bigint;
  readonly netKurus: bigint;
  readonly closingKurus: bigint | null;
  readonly floorHeadroomKurus: bigint | null;
  readonly breachesFloor: boolean | null;
  readonly unknownItemCount: number;
}

function oraBigIntRolling13WeekChain(params: {
  openingKurus: bigint | null;
  minCashFloorKurus: bigint | null;
  weeks: readonly OraBigIntWeekInput[];
}): {
  openingKurus: bigint | null;
  totalInflowKurus: bigint;
  totalOutflowKurus: bigint;
  totalNetKurus: bigint;
  endingKurus: bigint | null;
  worstWeekStart: string | null;
  worstClosingKurus: bigint | null;
  firstFloorBreachWeekStart: string | null;
  rows: OraBigIntWeekOutput[];
} {
  let running = params.openingKurus;
  let totalInflow = BI_0;
  let totalOutflow = BI_0;
  let worstWeekStart: string | null = null;
  let worstClosing: bigint | null = null;
  let firstBreach: string | null = null;
  const rows: OraBigIntWeekOutput[] = [];

  for (const w of params.weeks) {
    const net = w.inflowKurus - w.outflowKurus;
    totalInflow += w.inflowKurus;
    totalOutflow += w.outflowKurus;

    const closing = running === null ? null : running + net;
    const headroom =
      closing === null || params.minCashFloorKurus === null
        ? null
        : closing - params.minCashFloorKurus;
    const breaches =
      closing === null
        ? null
        : params.minCashFloorKurus !== null
          ? closing < params.minCashFloorKurus
          : closing < BI_0;

    if (closing !== null) {
      if (worstClosing === null || closing < worstClosing) {
        worstClosing = closing;
        worstWeekStart = w.weekStart;
      }
      if (breaches && firstBreach === null) {
        firstBreach = w.weekStart;
      }
    }

    rows.push({
      weekIndex: w.weekIndex,
      weekStart: w.weekStart,
      openingKurus: running,
      inflowKurus: w.inflowKurus,
      outflowKurus: w.outflowKurus,
      netKurus: net,
      closingKurus: closing,
      floorHeadroomKurus: headroom,
      breachesFloor: breaches,
      unknownItemCount: w.unknownItemCount ?? 0,
    });
    running = closing;
  }

  return {
    openingKurus: params.openingKurus,
    totalInflowKurus: totalInflow,
    totalOutflowKurus: totalOutflow,
    totalNetKurus: totalInflow - totalOutflow,
    endingKurus: running,
    worstWeekStart,
    worstClosingKurus: worstClosing,
    firstFloorBreachWeekStart: firstBreach,
    rows,
  };
}

function oraBigIntVarianceWaterfall(input: {
  frozenLines: ReadonlyArray<{
    direction: "inflow" | "outflow";
    forecastKurus: bigint;
    outcome:
      | { kind: "settled"; actualSignedKurus: bigint }
      | { kind: "partial_deferred"; actualSignedKurus: bigint }
      | { kind: "timing_slip" }
      | { kind: "permanent_cancelled" };
  }>;
  unplannedBankMovementsSignedKurus: readonly bigint[];
}) {
  let forecastInflow = BI_0;
  let forecastOutflow = BI_0;
  let timingSlip = BI_0;
  let permInflow = BI_0;
  let permOutflow = BI_0;
  let actualInflow = BI_0;
  let actualOutflow = BI_0;

  for (const l of input.frozenLines) {
    if (l.direction === "inflow") forecastInflow += l.forecastKurus;
    else forecastOutflow += l.forecastKurus;
    const fcSigned = l.direction === "inflow" ? l.forecastKurus : -l.forecastKurus;

    if (l.outcome.kind === "settled") {
      const act = l.outcome.actualSignedKurus;
      if (act > BI_0) actualInflow += act;
      else if (act < BI_0) actualOutflow += -act;
      const diff = act - fcSigned;
      if (l.direction === "inflow") permInflow += diff;
      else permOutflow += diff;
    } else if (l.outcome.kind === "partial_deferred") {
      const act = l.outcome.actualSignedKurus;
      if (act > BI_0) actualInflow += act;
      else if (act < BI_0) actualOutflow += -act;
      timingSlip += act - fcSigned;
    } else if (l.outcome.kind === "timing_slip") {
      timingSlip += -fcSigned;
    } else {
      if (l.direction === "inflow") permInflow += -fcSigned;
      else permOutflow += -fcSigned;
    }
  }

  for (const bt of input.unplannedBankMovementsSignedKurus) {
    if (bt >= BI_0) {
      actualInflow += bt;
      permInflow += bt;
    } else {
      actualOutflow += -bt;
      permOutflow += bt;
    }
  }

  const forecastNet = forecastInflow - forecastOutflow;
  const actualNet = actualInflow - actualOutflow;
  const reconstructed = forecastNet + timingSlip + permInflow + permOutflow;

  return {
    forecastInflowKurus: forecastInflow,
    forecastOutflowKurus: forecastOutflow,
    forecastNetKurus: forecastNet,
    actualInflowKurus: actualInflow,
    actualOutflowKurus: actualOutflow,
    actualNetKurus: actualNet,
    totalNetVarianceKurus: actualNet - forecastNet,
    timingSlipKurus: timingSlip,
    permInflowKurus: permInflow,
    permOutflowKurus: permOutflow,
    permTotalKurus: permInflow + permOutflow,
    identityDiffKurus: actualNet - reconstructed,
    identityBalanced: actualNet === reconstructed,
  };
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) SUITE A — BELLEK-İÇİ BAĞIMSIZ ORACLE, VUK MD. 18 TATİL KAYMASI & SÖZLEŞME KONTROLLERİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F4.1 · Bellek-İçi Saf BigInt Kuruş Oracle, G02/G04/G06 Paritesi ve VUK Md. 18 Tatil Kayması", () => {
  it("A.1: Saf BigInt kuruş oracle'ı GOLDEN_PR_ORACLE (G04, G02, G06) beklentileriyle birebir örtüşür", () => {
    const weeks13: OraBigIntWeekInput[] = Array.from({ length: 13 }, (_, idx) => ({
      weekIndex: idx + 1,
      weekStart: `2026-11-${String(23 + idx * 7).padStart(2, "0")}`,
      inflowKurus: idx === 0 ? toKurus(30000) : BI_0,
      outflowKurus: idx === 0 ? toKurus(12000) : BI_0,
      unknownItemCount: idx === 1 ? 1 : 0,
    }));

    const chainKnown = oraBigIntRolling13WeekChain({
      openingKurus: toKurus(100000),
      minCashFloorKurus: toKurus(50000),
      weeks: weeks13,
    });
    expect(fromKurus(chainKnown.rows[0]!.openingKurus!)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1OpeningTry);
    expect(fromKurus(chainKnown.rows[0]!.inflowKurus)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1InflowTry);
    expect(fromKurus(chainKnown.rows[0]!.outflowKurus)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1OutflowTry);
    expect(fromKurus(chainKnown.rows[0]!.netKurus)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1NetTry);
    expect(fromKurus(chainKnown.rows[0]!.closingKurus!)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1ClosingTry);
    expect(fromKurus(chainKnown.rows[1]!.openingKurus!)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week2OpeningTry);
    expect(chainKnown.rows[1]!.unknownItemCount).toBe(1);
    expect(fromKurus(chainKnown.endingKurus!)).toBe(118000);

    const chainMissing = oraBigIntRolling13WeekChain({
      openingKurus: null,
      minCashFloorKurus: toKurus(50000),
      weeks: weeks13,
    });
    expect(chainMissing.endingKurus).toBeNull();
    expect(chainMissing.rows[0]!.closingKurus).toBe(
      GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.missingOpeningWeek1ClosingTry,
    );
    for (const r of chainMissing.rows) {
      expect(r.openingKurus).toBeNull();
      expect(r.closingKurus).toBeNull();
      expect(r.floorHeadroomKurus).toBeNull();
      expect(r.breachesFloor).toBeNull();
    }

    // G06 BigInt check: 200 TRY + 100 USD @ 30.0000 = 3,200.00 TRY
    const g06ConsolidatedKurus = toKurus(200) + mulKurusByRateHalfUp(toKurus(100), parseRate4("30.0000"));
    expect(fromKurus(g06ConsolidatedKurus)).toBe(GOLDEN_PR_ORACLE.cases.G06.expectedWithRate.consolidatedTry);
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.consolidatedTry).toBeNull();
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.missingFxCurrencies).toEqual(["USD"]);
  });

  it("A.2: mondayOfWeek ve generateTrStatutoryObligations hafta sınırı / VUK Md. 18 kaymalarını kayıpsız ve tekrarsız hesaplar", () => {
    expect(mondayOfWeek("2026-11-23")).toBe("2026-11-23"); // Monday
    expect(mondayOfWeek("2026-11-28")).toBe("2026-11-23"); // Saturday -> Monday 2026-11-23
    expect(mondayOfWeek("2026-11-29")).toBe("2026-11-23"); // Sunday -> Monday 2026-11-23
    expect(() => mondayOfWeek("28.11.2026")).toThrow(DomainError);

    // 2026-03-28 (Saturday) February KDV-1 shifts to Monday 2026-03-30 (crosses week boundary W4 -> W5 without loss or duplication!)
    const marDeadlines = generateTrStatutoryObligations("2026-03-02", "2026-05-31");
    const febKdv1 = marDeadlines.filter((d) => d.code === "KDV_1" && d.taxPeriod === "2026-02");
    expect(febKdv1).toHaveLength(1);
    expect(febKdv1[0]!.statutoryNominalDate).toBe("2026-03-28");
    expect(febKdv1[0]!.effectiveDueDate).toBe(oraShiftVuk18BusinessDay("2026-03-28").effectiveDate);
    expect(febKdv1[0]!.effectiveDueDate).toBe("2026-03-30");

    // 2026-10-28 (Cumhuriyet Bayramı Arifesi) & 2026-10-29 (Cumhuriyet Bayramı) -> 2026-10-30 Friday
    const octDeadlines = generateTrStatutoryObligations("2026-10-19", "2026-11-15");
    const sepKdv1 = octDeadlines.filter((d) => d.code === "KDV_1" && d.taxPeriod === "2026-09");
    expect(sepKdv1).toHaveLength(1);
    expect(sepKdv1[0]!.statutoryNominalDate).toBe("2026-10-28");
    expect(sepKdv1[0]!.effectiveDueDate).toBe(oraShiftVuk18BusinessDay("2026-10-28").effectiveDate);
    expect(sepKdv1[0]!.effectiveDueDate).toBe("2026-10-30");

    // RBAC matrix check for 13-week snapshot freeze & operational inputs
    expect(can("viewer", "forecast_snapshots_13w", "select")).toBe(true);
    expect(can("viewer", "forecast_snapshots_13w", "insert")).toBe(false);
    expect(can("viewer", "forecast_snapshot_13w_lines", "delete")).toBe(false);
    expect(can("finance_approver", "forecast_snapshot_13w_lines", "delete")).toBe(false);
    expect(can("finance_manager", "forecast_snapshot_13w_lines", "delete")).toBe(true);
    expect(can("admin", "forecast_snapshot_13w_lines", "delete")).toBe(true);
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) SUITE B — HARCANABİLİR POSTGRESQL 16 (`mas_radar_f41_verify`) UÇTAN UCA DOĞRULAMA
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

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
const REQUIRE_DB = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";

async function wipe13wDomainTables(ownerPool: Pool): Promise<void> {
  const client = await ownerPool.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `update public.cash_accounts set opening_journal_entry_id = null where opening_journal_entry_id is not null`,
    );
    const tablesToClear = [
      "public.management_journal_lines",
      "public.management_journal_entries",
      "public.fx_rate_snapshots",
      "public.forecast_snapshot_13w_lines",
      "public.forecast_snapshots_13w",
      "public.forecast_lines",
      "public.forecasts",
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
      "public.bank_accounts",
      "public.cash_accounts",
      "public.treasury_policies",
    ];
    for (const tbl of tablesToClear) {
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

describe.runIf(Boolean(DISPOSABLE_DB_URL) || REQUIRE_DB)(
  "F4.1 · Harcanabilir PostgreSQL 16 Uçtan Uca 13-Hafta Likidite, G04/G02/G06, Şelale, RBAC/RLS ve UI Paritesi",
  { timeout: 120_000 },
  () => {
    let ownerPool: Pool;
    let adminId = "";
    let managerId = "";
    let operatorId = "";
    let approverId = "";
    let viewerId = "";
    let hqEntityId = "";
    let customerAlfaId = "";
    let customerBetaId = "";
    let vendorCelikId = "";

    beforeAll(async () => {
      const target = assertDisposableTargetDb(
        undefined,
        "F4.1 rolling-13w-and-g04 disposable verification",
      );
      ownerPool = new Pool({ connectionString: target.url, max: 4 });
      adminId = await ensureSystemActor(ownerPool);
      mockedUserId = adminId;

      // Seed active role users for RBAC & RLS verification
      const seedRoleUser = async (
        username: string,
        role: "viewer" | "finance_operator" | "finance_approver" | "finance_manager",
      ): Promise<string> => {
        const res = await ownerPool.query<{ id: string }>(
          `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
           values ($1, $2, 'scrypt$synthetic$hash', $3, true, false)
           on conflict (username) do update
             set role = excluded.role, is_active = true, must_change_password = false
           returning id::text`,
          [username, `F4.1 ${role}`, role],
        );
        return res.rows[0]!.id;
      };

      managerId = await seedRoleUser("f41_manager", "finance_manager");
      operatorId = await seedRoleUser("f41_operator", "finance_operator");
      approverId = await seedRoleUser("f41_approver", "finance_approver");
      viewerId = await seedRoleUser("f41_viewer", "viewer");

      const hqRes = await ownerPool.query<{ id: string }>(
        `select id::text from public.legal_entities where is_default = true limit 1`,
      );
      hqEntityId = hqRes.rows[0]!.id;

      await wipe13wDomainTables(ownerPool);

      customerAlfaId = (
        await createCounterparty(
          ownerPool,
          { name: "F41 Müşteri Alfa Otomotiv A.Ş.", partyType: "customer", taxNumber: "6410000011" },
          adminId,
        )
      ).partyId;
      customerBetaId = (
        await createCounterparty(
          ownerPool,
          { name: "F41 Müşteri Beta Makina Ltd.", partyType: "customer", taxNumber: "6410000022" },
          adminId,
        )
      ).partyId;
      vendorCelikId = (
        await createCounterparty(
          ownerPool,
          { name: "F41 Tedarikçi Çelik Sanayi A.Ş.", partyType: "vendor", taxNumber: "6410000033" },
          adminId,
        )
      ).partyId;
    }, 90_000);

    afterAll(async () => {
      if (ownerPool) await ownerPool.end();
      if (global.__masPool) {
        await global.__masPool.end().catch(() => {});
        global.__masPool = undefined;
      }
      if (global.__masRawPool) {
        await global.__masRawPool.end().catch(() => {});
        global.__masRawPool = undefined;
      }
    }, 60_000);

    it("B.1: FIN-03 NULL açılış kilidi, G04 haftalık devir özdeşliği (100.000 + 30.000 - 12.000 = 118.000 TRY), G02 (NULL != 0) ve /cashflow/13-week Tablo ↔ Grafik paritesi", async () => {
      await wipe13wDomainTables(ownerPool);
      const asOfDate = "2026-11-24"; // Week 1: 2026-11-23 .. 2026-11-29; Week 2: 2026-11-30 .. 2026-12-06

      // 1) Create active TRY bank account with NULL opening balance + min_cash floor = 110,000 TRY
      const caRes = await ownerPool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('F41 Vakıfbank Ana TL', 'bank_account', 'TRY', null, true, $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      const mainTryAcctId = caRes.rows[0]!.id;
      await ownerPool.query(
        `insert into public.bank_accounts (cash_account_id, bank_name, iban)
         values ($1::uuid, 'Vakıfbank', $2)`,
        [mainTryAcctId, computeSyntheticTurkishIban("00015", "0000000000041101")],
      );
      await ownerPool.query(
        `insert into public.treasury_policies (code, description, policy_kind, currency, threshold_amount, is_active)
         values ('min_cash_try_f41', 'F4.1 TRY Min Kasa Tabanı', 'min_cash', 'TRY', 110000.00, true)`,
      );

      // Seed G04 Week 1 flows (+30,000 TRY promised AR on 2026-11-25, -12,000 TRY payment_instance on 2026-11-26)
      const invG04 = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('sales', 'F41-G04-AR-30K', $1::uuid, '2026-11-01', '2026-11-25', 'TRY', 30000.00, 0.00, 30000.00, 'open', $2::uuid)
         returning id::text`,
        [customerAlfaId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.promise_to_pay (party_id, invoice_id, promised_date, promised_amount, currency, status)
         values ($1::uuid, $2::uuid, '2026-11-25', 30000.00, 'TRY', 'pending')`,
        [customerAlfaId, invG04.rows[0]!.id],
      );

      const payG04 = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, default_amount, currency, status, provider_party_id, legal_entity_id)
         values ('G04 Tedarikçi Ödemesi', 'one_off', 12000.00, 'TRY', 'active', $1::uuid, $2::uuid)
         returning id::text`,
        [vendorCelikId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, direction, status, legal_entity_id)
         values ($1::uuid, '2026-11-01', '2026-11-26', 12000.00, 'TRY', 'outflow', 'unpaid', $2::uuid)`,
        [payG04.rows[0]!.id, hqEntityId],
      );

      // Seed G02 Week 2 (2026-11-30 .. 2026-12-06): 1 NULL-amount payment + 1 explicit ZERO-amount payment
      const payG02Null = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, status, legal_entity_id)
         values ('PR-ODM-G02-NULL Elektrik Değişken', 'monthly', 2, null, 'TRY', 'active', $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, direction, status, legal_entity_id)
         values ($1::uuid, '2026-12-01', '2026-12-02', null, 'TRY', 'outflow', 'planned', $2::uuid)`,
        [payG02Null.rows[0]!.id, hqEntityId],
      );

      const payG02Zero = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, status, legal_entity_id)
         values ('PR-ODM-G02-ZERO Bedelsiz Garanti Bakımı', 'monthly', 2, 0.00, 'TRY', 'active', $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, direction, status, legal_entity_id)
         values ($1::uuid, '2026-12-01', '2026-12-02', 0.00, 'TRY', 'outflow', 'planned', $2::uuid)`,
        [payG02Zero.rows[0]!.id, hqEntityId],
      );

      // Verify FIN-03 NULL state against independent BigInt oracle
      const fcNull = await buildAutoSeeded13WeekForecast(ownerPool, { asOfDate, currency: "TRY" });
      expect(fcNull.unknownOpeningCount).toBe(1);
      expect(fcNull.openingCash).toBeNull();
      expect(fcNull.endingCash).toBeNull();
      expect(fcNull.worstClosingBalance).toBeNull();
      expect(fcNull.firstFloorBreachWeekStart).toBeNull();
      expect(fcNull.totalInflow).toBe(30000);
      expect(fcNull.totalOutflow).toBe(12000);
      expect(fcNull.totalNetFlow).toBe(18000);
      expect(fcNull.unknownAmountCount).toBe(1);
      expect(fcNull.unknownAmountItems[0]?.label).toContain("PR-ODM-G02-NULL");

      for (const w of fcNull.weeks) {
        expect(w.openingBalance).toBeNull();
        expect(w.closingBalance).toBeNull();
        expect(w.floorHeadroom).toBeNull();
        expect(w.breachesFloor).toBeNull();
      }
      expect(fcNull.weeks[0]!.inflow).toBe(30000);
      expect(fcNull.weeks[0]!.outflow).toBe(12000);
      expect(fcNull.weeks[0]!.netFlow).toBe(18000);
      expect(fcNull.weeks[1]!.unknownItemCount).toBe(1);

      // Render RSC /cashflow/13-week under FIN-03 NULL state (using runAsUser on getPool)
      const { default: Rolling13WeekForecastPage } = await import(
        "@/app/(dashboard)/cashflow/13-week/page"
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-24T09:00:00+03:00"));
      try {
        mockedRole = "finance_manager";
        mockedUserId = managerId;
        const htmlNull = await runAsUser(
          { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
          async () => {
            const jsx = await Rolling13WeekForecastPage({
              searchParams: Promise.resolve({ currency: "TRY", dbtMode: "median" }),
            });
            return renderToStaticMarkup(jsx);
          },
        );
        expect(htmlNull).toContain("Bilinmiyor (FIN-03)");
        expect(htmlNull).toContain("FIN-03 Açılış Bakiyesi Kilidi");
        expect(htmlNull).toContain("PR-ODM-G02-NULL");
        expect(htmlNull).toContain("+1 belirsiz (G02)");
        // Ensure WaterfallChart did NOT render a fake 0,00 ₺ "Açılış Kasa" anchor bar when opening is NULL
        expect(htmlNull).not.toContain("13 Haftalık Nakit Köprüsü (TRY) şelale grafiği");
      } finally {
        vi.useRealTimers();
      }

      // 2) Complete FIN-03 opening balance = 100,000.00 TRY via canonical 500.99 treasury writer
      await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => {
          await upsertCashOrBankAccountWithOpeningBalance(
            getPool(),
            {
              cashAccountId: mainTryAcctId,
              name: "F41 Vakıfbank Ana TL",
              accountType: "bank_account",
              currency: "TRY",
              openingBalance: 100000,
              openingAsOfDate: "2026-11-23",
              bankName: "Vakıfbank",
              iban: computeSyntheticTurkishIban("00015", "0000000000041101"),
              isActive: true,
            },
            managerId,
          );
        },
      );

      const fcKnown = await buildAutoSeeded13WeekForecast(ownerPool, { asOfDate, currency: "TRY" });

      // Independent BigInt kuruş oracle calculation
      const oraWeeks: OraBigIntWeekInput[] = fcKnown.weeks.map((w, idx) => ({
        weekIndex: w.weekIndex,
        weekStart: w.weekStart,
        inflowKurus: idx === 0 ? toKurus(30000) : BI_0,
        outflowKurus: idx === 0 ? toKurus(12000) : BI_0,
        unknownItemCount: idx === 1 ? 1 : 0,
      }));
      const oraChain = oraBigIntRolling13WeekChain({
        openingKurus: toKurus(100000),
        minCashFloorKurus: toKurus(110000),
        weeks: oraWeeks,
      });
      const goldenG04 = oraRolling13WeekChain(100000, [
        { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000, unknownItemCount: 0 },
        { weekIndex: 2, weekStartIso: "2026-11-30", verifiedInflowTry: 0, verifiedOutflowTry: 0, unknownItemCount: 1 },
      ]);

      expect(fcKnown.unknownOpeningCount).toBe(0);
      expect(toKurus(fcKnown.openingCash!)).toBe(oraChain.openingKurus);
      expect(toKurus(fcKnown.totalInflow)).toBe(oraChain.totalInflowKurus);
      expect(toKurus(fcKnown.totalOutflow)).toBe(oraChain.totalOutflowKurus);
      expect(toKurus(fcKnown.totalNetFlow)).toBe(oraChain.totalNetKurus);
      expect(toKurus(fcKnown.endingCash!)).toBe(oraChain.endingKurus);
      expect(fcKnown.endingCash).toBe(118000);
      expect(fcKnown.weeks[0]!.closingBalance).toBe(goldenG04.rows[0]!.closingBalanceTry);
      expect(fcKnown.weeks[1]!.openingBalance).toBe(goldenG04.rows[1]!.openingBalanceTry);

      // Verify exact chain identity across all 13 weeks (w = 0..12)
      for (let w = 0; w < 13; w += 1) {
        const wk = fcKnown.weeks[w]!;
        const oraW = oraChain.rows[w]!;
        expect(toKurus(wk.openingBalance!)).toBe(oraW.openingKurus);
        expect(toKurus(wk.inflow) - toKurus(wk.outflow)).toBe(toKurus(wk.netFlow));
        expect(toKurus(wk.openingBalance!) + toKurus(wk.netFlow)).toBe(toKurus(wk.closingBalance!));
        expect(toKurus(wk.closingBalance!)).toBe(oraW.closingKurus);
        expect(toKurus(wk.floorHeadroom!)).toBe(oraW.floorHeadroomKurus);
        expect(wk.breachesFloor).toBe(oraW.breachesFloor);
        if (w < 12) {
          expect(toKurus(fcKnown.weeks[w + 1]!.openingBalance!)).toBe(toKurus(wk.closingBalance!));
        }
      }
      expect(toKurus(fcKnown.endingCash!)).toBe(toKurus(fcKnown.weeks[12]!.closingBalance!));

      // Render RSC /cashflow/13-week when opening is known -> verify WaterfallChart & Table parity
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-24T09:00:00+03:00"));
      try {
        const htmlKnown = await runAsUser(
          { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
          async () => {
            const jsx = await Rolling13WeekForecastPage({
              searchParams: Promise.resolve({ currency: "TRY", dbtMode: "median" }),
            });
            return renderToStaticMarkup(jsx);
          },
        );
        expect(htmlKnown).toContain("13 Haftalık Nakit Köprüsü (TRY) şelale grafiği");
        expect(htmlKnown).toContain("100.000,00");
        expect(htmlKnown).toContain("118.000,00");
        expect(htmlKnown).toContain("Eksik (NULL): 1 kayıt");
        expect(htmlKnown).toContain("+1 belirsiz (G02)");
      } finally {
        vi.useRealTimers();
      }
    });

    it("B.2: Faz 44 çek/ödeme tekilleştirme, 09_SIPARISLER çift sayım kalkanı, Zero Today-Cliff, şüpheli alacak, tevkifat payable_amount, 190 KDV mahsubu ve VUK Md. 18 kaymasını doğrular", async () => {
      await wipe13wDomainTables(ownerPool);
      const asOfDate = "2026-03-02"; // Monday; W1: 03-02..03-08, W2: 03-09..03-15, W4: 03-23..03-29, W5: 03-30..04-05, W6: 04-06..04-12

      const caRes = await ownerPool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('F41 Merkez TL', 'bank_account', 'TRY', 250000.00, true, $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      const bankId = caRes.rows[0]!.id;

      // 1) 09_SIPARISLER: 1 open unbilled order (90,000 TRY) + 1 invoiced order (40,000 TRY linked to purchase invoice)
      const ordOpenRes = await ownerPool.query<{ id: string }>(
        `insert into public.orders (code, party_id, order_date, expected_delivery_date, order_amount, currency, fulfillment_stage, is_active)
         values ('SO-F41-UNBILLED', $1::uuid, '2026-02-25', '2026-03-12', 90000.00, 'TRY', 'confirmed', true)
         returning id::text`,
        [customerAlfaId],
      );
      expect(ordOpenRes.rows[0]!.id).toBeTruthy();

      const ordBilledRes = await ownerPool.query<{ id: string }>(
        `insert into public.orders (code, party_id, order_date, expected_delivery_date, order_amount, currency, fulfillment_stage, is_active)
         values ('PO-F41-INVOICED', $1::uuid, '2026-02-20', '2026-03-10', 40000.00, 'TRY', 'open', true)
         returning id::text`,
        [vendorCelikId],
      );
      // Purchase invoice linked to PO-F41-INVOICED -> counted ONCE (40,000 TRY in W2), NEVER 80,000 TRY!
      await ownerPool.query(
        `insert into public.invoices (
           direction, invoice_no, party_id, order_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('purchase', 'F41-INV-FROM-PO', $1::uuid, $2::uuid, '2026-03-01', '2026-03-10', 'TRY', 40000.00, 0.00, 40000.00, 'open', $3::uuid)`,
        [vendorCelikId, ordBilledRes.rows[0]!.id, hqEntityId],
      );

      // 2) Sales invoice linked to active portfolio check (linked_invoice_id) -> counted ONCE as check_maturity (+60,000 in W2)
      const invCheckLinked = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('sales', 'F41-AR-LINKED-CHK', $1::uuid, '2026-03-01', '2026-03-05', 'TRY', 60000.00, 0.00, 60000.00, 'open', $2::uuid)
         returning id::text`,
        [customerAlfaId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.checks (
           serial_no, direction, status, amount, signed_amount, currency, maturity_date,
           payer_party_id, linked_invoice_id, legal_entity_id
         )
         values ('CHK-F41-60K', 'inflow', 'in_portfolio', 60000.00, 60000.00, 'TRY', '2026-03-11', $1::uuid, $2::uuid, $3::uuid)`,
        [customerAlfaId, invCheckLinked.rows[0]!.id, hqEntityId],
      );

      // 3) Purchase invoice linked to active payment_instance (linked_invoice_id) -> counted ONCE as scheduled_payment (-25,000 in W1)
      const invPiLinked = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('purchase', 'F41-AP-LINKED-PI', $1::uuid, '2026-03-01', '2026-03-04', 'TRY', 25000.00, 0.00, 25000.00, 'open', $2::uuid)
         returning id::text`,
        [vendorCelikId, hqEntityId],
      );
      const payLinked = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, default_amount, currency, status, provider_party_id, legal_entity_id)
         values ('F41 Faturalı Planlı Ödeme', 'one_off', 25000.00, 'TRY', 'active', $1::uuid, $2::uuid)
         returning id::text`,
        [vendorCelikId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (
           payment_id, instance_month, due_date, amount, currency, direction, status, linked_invoice_id, legal_entity_id
         )
         values ($1::uuid, '2026-03-01', '2026-03-06', 25000.00, 'TRY', 'outflow', 'unpaid', $2::uuid, $3::uuid)`,
        [payLinked.rows[0]!.id, invPiLinked.rows[0]!.id, hqEntityId],
      );

      // 4) Scheduled INFLOW payment_instance (+7,500.25 TRY in W1) to verify 8-category partition symmetry
      const payInflow = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, default_amount, currency, status, legal_entity_id)
         values ('F41 Kira Alt-Kiralama Tahsilatı', 'one_off', 7500.25, 'TRY', 'active', $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, direction, status, legal_entity_id)
         values ($1::uuid, '2026-03-01', '2026-03-05', 7500.25, 'TRY', 'inflow', 'planned', $2::uuid)`,
        [payInflow.rows[0]!.id, hqEntityId],
      );

      // 5) Overdue unscheduled sales invoice (33,000 TRY) & doubtful bad_debt sales invoice (14,000 TRY)
      await ownerPool.query(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values
           ('sales', 'F41-OVERDUE-UNSCHED', $1::uuid, '2026-01-10', '2026-02-10', 'TRY', 33000.00, 0.00, 33000.00, 'open', $2::uuid)`,
        [customerBetaId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, bad_debt_at, bad_debt_reason, bad_debt_by, legal_entity_id
         )
         values
           ('sales', 'F41-DOUBTFUL-EXCL', $1::uuid, '2026-02-15', '2026-03-07', 'TRY', 14000.00, 0.00, 14000.00, 'open', now(), 'Şüpheli alacak', $3::uuid, $2::uuid)`,
        [customerBetaId, hqEntityId, adminId],
      );

      // 6) February 2026 VAT + Tevkifat + TDHP 190 Carryforward:
      //    - Purchase invoice (2026-02-15, due 2026-04-08 W6): net 100,000 + tax 20,000 = gross 120,000,
      //      vat_withholding = 10,000 -> payable_amount = 110,000 TRY (open_ap in W6 MUST be 110,000, NOT 120,000!)
      //    - Sales invoice (2026-02-20, due 2026-03-19 W3): net 250,000 + tax 50,000 = gross 300,000 TRY
      //    - Posted TDHP 190 Devreden KDV opening debit = 12,000 TRY
      //    => Feb KDV_2 (due Wed 2026-03-25, W4) = 10,000 TRY
      //    => Feb KDV_1 (nominal Sat 2026-03-28 -> Mon 2026-03-30 VUK Md. 18, W5) = (50,000 - 20,000) - 12,000 = 18,000 TRY!
      await ownerPool.query(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, vat_withholding_amount, payable_amount, status, legal_entity_id
         )
         values ('purchase', 'F41-FEB-TEVKIFAT', $1::uuid, '2026-02-15', '2026-04-08', 'TRY',
                 100000.00, 20000.00, 120000.00, 10000.00, 110000.00, 'open', $2::uuid)`,
        [vendorCelikId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('sales', 'F41-FEB-SALES-VAT', $1::uuid, '2026-02-20', '2026-03-19', 'TRY',
                 250000.00, 50000.00, 300000.00, 'open', $2::uuid)`,
        [customerAlfaId, hqEntityId],
      );
      await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        async () => {
          await postManualManagementAdjustment(
            getPool(),
            {
              entryDate: "2026-02-01",
              description: "F41 Ocak Devreden KDV Açılışı",
              currency: "TRY",
              status: "posted",
              idempotencyKey: "f41:190:carryforward",
              lines: [
                { accountCode: "190", debitNative: 12000, creditNative: 0 },
                { accountCode: "500", debitNative: 0, creditNative: 12000 },
              ],
            },
            managerId,
          );
        },
      );

      // Also add POS Valor (+9,800 TRY net in W1), Card Statement (-6,400 TRY in W2), Payroll/SGK (-15,000 TRY in W4)
      await recordPosSettlementBatch(
        ownerPool,
        {
          cashAccountId: bankId,
          posTerminalLabel: "F41 Sanal POS",
          saleDate: "2026-03-02",
          expectedValueDate: "2026-03-04",
          grossAmount: 10000,
          commissionRatePct: 2,
          currency: "TRY",
        },
        adminId,
      );
      await recordCorporateCardStatement(
        ownerPool,
        {
          cardAccountId: bankId,
          statementMonth: "2026-03",
          cutoffDate: "2026-03-01",
          dueDate: "2026-03-12",
          statementAmount: 6400,
          paidAmount: 0,
          currency: "TRY",
        },
        adminId,
      );
      await recordPayrollTaxAccrual(
        ownerPool,
        {
          periodMonth: "2026-02",
          obligationKind: "MPHB_STOPAJ",
          dueDate: "2026-03-26",
          accruedAmount: 15000,
          paidAmount: 0,
          currency: "TRY",
          notes: "Şubat MPHB",
        },
        adminId,
      );

      const fc = await buildAutoSeeded13WeekForecast(ownerPool, { asOfDate, currency: "TRY" });

      // Zero Today-Cliff & Doubtful Exclusion
      expect(fc.overdueUnscheduledCount).toBe(1);
      expect(fc.overdueUnscheduledAmount).toBe(33000);
      expect(fc.doubtfulExcludedCount).toBe(1);
      expect(fc.doubtfulExcludedAmount).toBe(14000);

      // 09_SIPARISLER Commercial Commitments separated cleanly (0 double-counting)
      expect(fc.unbilledOrderCommitmentCount).toBe(1);
      expect(fc.unbilledOrderCommitmentAmount).toBe(90000);
      expect(fc.invoicedOrdersExcludedCount).toBe(1);

      // Deduplication assertions
      const allLines = fc.weeks.flatMap((w) => w.lines);
      expect(allLines.filter((l) => l.label.includes("F41-AR-LINKED-CHK"))).toHaveLength(0);
      expect(allLines.filter((l) => l.label.includes("F41-AP-LINKED-PI"))).toHaveLength(0);
      expect(allLines.filter((l) => l.label.includes("SO-F41-UNBILLED"))).toHaveLength(0);
      expect(allLines.filter((l) => l.label.includes("F41-INV-FROM-PO"))).toHaveLength(1);
      expect(allLines.find((l) => l.label.includes("F41-INV-FROM-PO"))?.amount).toBe(40000);

      // Tevkifat payable_amount assertion: 110,000 supplier AP in W6 + 10,000 KDV-2 in W4 = 120,000 total (never 130,000!)
      const tevkifatAp = allLines.find((l) => l.label.includes("F41-FEB-TEVKIFAT"));
      expect(tevkifatAp?.weekIndex).toBe(6);
      expect(tevkifatAp?.amount).toBe(110000);

      // 190 VAT carryforward & VUK Md. 18 week-boundary shift assertions
      expect(fc.vatCarryforward190Opening).toBe(12000);
      expect(fc.vatCarryforward190Applied).toBe(12000);
      // W4 (2026-03-23 .. 2026-03-29): KDV-2 (10,000 on 03-25) + MPHB accrual (15,000 on 03-26) = 25,000; Feb KDV-1 shifted OUT of W4!
      expect(fc.weeks[3]!.weekStart).toBe("2026-03-23");
      expect(fc.weeks[3]!.outflowByCategory.statutory_tax_sgk).toBe(25000);
      // W5 (2026-03-30 .. 2026-04-05): Feb KDV-1 shifted from Sat 03-28 to Mon 03-30 = 18,000 TRY!
      expect(fc.weeks[4]!.weekStart).toBe("2026-03-30");
      const w5Kdv1 = fc.weeks[4]!.lines.filter((l) => l.label.includes("KDV-1") && l.label.includes("2026-02"));
      expect(w5Kdv1).toHaveLength(1);
      expect(w5Kdv1[0]!.amount).toBe(18000);

      // Exact BigInt kuruş check across all 13 weeks AND 8-category partition symmetry
      let bridgeSumKurus = toKurus(fc.openingCash!);
      for (let w = 0; w < 13; w += 1) {
        const wk = fc.weeks[w]!;
        let catNetKurus = BI_0;
        for (const cat of ALL_CATEGORIES) {
          catNetKurus += toKurus(wk.inflowByCategory[cat]) - toKurus(wk.outflowByCategory[cat]);
        }
        expect(catNetKurus).toBe(toKurus(wk.netFlow));
        expect(toKurus(wk.openingBalance!) + toKurus(wk.netFlow)).toBe(toKurus(wk.closingBalance!));
        bridgeSumKurus += catNetKurus;
        if (w < 12) {
          expect(toKurus(fc.weeks[w + 1]!.openingBalance!)).toBe(toKurus(wk.closingBalance!));
        }
      }
      expect(bridgeSumKurus).toBe(toKurus(fc.endingCash!));
    });

    it("B.3: G06 & DEC-F04-02 çoklu para birimi konsolidasyonu (100 USD @ 30 + 200 TRY = 3.200 TRY; kur yokken asla 1:1 toplanmaz; asOfDate gelecek kuru sızdırmaz; GBP korunur)", async () => {
      await wipe13wDomainTables(ownerPool);
      const asOfDate = "2026-11-28"; // Week 1: 2026-11-23 .. 2026-11-29

      // Seed G06 cash/bank accounts: 200.00 TRY + 100.00 USD
      await ownerPool.query(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values
           ('G06 Merkez Kasa TRY', 'cash', 'TRY', 200.00, true, $1::uuid),
           ('G06 Denizbank USD', 'bank_account', 'USD', 100.00, true, $1::uuid)`,
        [hqEntityId],
      );

      // Also seed an open GBP check (-50.00 GBP in Week 2) without a GBP cash account to prove GBP exposure detection!
      await ownerPool.query(
        `insert into public.checks (
           serial_no, direction, status, amount, signed_amount, currency, maturity_date,
           payee_party_id, counterparty_label, legal_entity_id
         )
         values ('GBP-CHK-01', 'outflow', 'issued_to_vendor', 50.00, -50.00, 'GBP', '2026-12-03', $1::uuid, 'UK Tooling Ltd', $2::uuid)`,
        [vendorCelikId, hqEntityId],
      );

      // 1) WITHOUT FX rates: NEVER 1:1 (200 + 100 = 300 FORBIDDEN!)
      const consNoRate = await buildConsolidated13WeekForecast(ownerPool, { asOfDate });
      expect(consNoRate.forecast.openingCash).toBe(200);
      expect(consNoRate.forecast.openingCash).not.toBe(300);
      expect(consNoRate.scopeComplete).toBe(false);
      expect(consNoRate.missingFxCurrencies).toEqual(["GBP", "USD"]);
      const usdUnconv = consNoRate.unconvertibleFx.find((u) => u.currency === "USD");
      expect(usdUnconv?.openingCash).toBe(100);
      const gbpUnconv = consNoRate.unconvertibleFx.find((u) => u.currency === "GBP");
      expect(gbpUnconv?.totalOutflow).toBe(50);

      // Render Consolidated UI when FX rates are missing -> verify G06 warning with "$100,00" opening & "Kapsam eksik"
      const { default: Rolling13WeekForecastPage } = await import(
        "@/app/(dashboard)/cashflow/13-week/page"
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-28T09:00:00+03:00"));
      try {
        const htmlUnrated = await runAsUser(
          { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
          async () => {
            const jsx = await Rolling13WeekForecastPage({
              searchParams: Promise.resolve({ currency: "CONSOLIDATED" }),
            });
            return renderToStaticMarkup(jsx);
          },
        );
        expect(htmlUnrated).toContain("Dönüştürülemeyen Döviz Uyarısı");
        expect(htmlUnrated).toContain("Kapsam eksik");
        expect(htmlUnrated).toContain("100,00");
        expect(htmlUnrated).toContain("USD");
        expect(htmlUnrated).toContain("GBP");
      } finally {
        vi.useRealTimers();
      }

      // 2) Insert TCMB rates as of 2026-11-28 (USD = 30.0000, GBP = 38.0000) AND a FUTURE rate on 2026-12-15 (USD = 99.0000)
      await ownerPool.query(
        `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
         values
           ('USD', 'TRY', 30.0000, '2026-11-28', 'tcmb'),
           ('GBP', 'TRY', 38.0000, '2026-11-28', 'tcmb'),
           ('USD', 'TRY', 99.0000, '2026-12-15', 'tcmb')`,
      );

      const consRated = await buildConsolidated13WeekForecast(ownerPool, { asOfDate });
      const oraG06 = oraConsolidateCurrencies(
        [
          { amount: 200, currency: "TRY" },
          { amount: 100, currency: "USD" },
        ],
        { USD: "30.0000", GBP: "38.0000" },
      );
      const expectedEndingKurus =
        toKurus(200) +
        mulKurusByRateHalfUp(toKurus(100), parseRate4("30.0000")) -
        mulKurusByRateHalfUp(toKurus(50), parseRate4("38.0000"));

      expect(consRated.scopeComplete).toBe(true);
      expect(consRated.missingFxCurrencies).toEqual([]);
      expect(consRated.fxRatesUsed.USD?.rate).toBe(30); // Future 2026-12-15 rate (99) was NOT leaked!
      expect(consRated.fxRatesUsed.GBP?.rate).toBe(38);
      expect(consRated.forecast.openingCash).toBe(oraG06.consolidatedTry);
      expect(consRated.forecast.openingCash).toBe(3200);
      expect(consRated.forecast.totalOutflow).toBe(1900); // 50 GBP * 38 = 1,900 TRY
      expect(toKurus(consRated.forecast.endingCash!)).toBe(expectedEndingKurus);
      expect(consRated.forecast.endingCash).toBe(1300);

      // Native GBP forecast & snapshot preserve currency = 'GBP'
      const gbpFc = await buildAutoSeeded13WeekForecast(ownerPool, { asOfDate, currency: "GBP" });
      expect(gbpFc.currency).toBe("GBP");
      expect(gbpFc.totalOutflow).toBe(50);
      const gbpSnap = await freezeWeekly13wSnapshot(ownerPool, {
        asOfDate,
        currency: "GBP",
        actor: managerId,
      });
      expect(gbpSnap.currency).toBe("GBP");
      expect(gbpSnap.totalOutflow).toBe(50);
    });

    it("B.4: Dondurulmuş anlık görüntü idempotensi, audit_logs, RBAC reddi (viewer/approver), CSG-04 legal_entity_id izolasyonu ve G05 çoklu-fatura dahil tam varyans şelale özdeşliği", async () => {
      await wipe13wDomainTables(ownerPool);
      const asOfDate = "2026-11-23"; // Monday (W1: 2026-11-23 .. 2026-11-29)

      const caHq = await ownerPool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('F41 HQ Banka TL', 'bank_account', 'TRY', 100000.00, true, $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      const hqBankId = caHq.rows[0]!.id;
      await ownerPool.query(
        `insert into public.bank_accounts (cash_account_id, bank_name, iban)
         values ($1::uuid, 'Vakıfbank', $2)`,
        [hqBankId, computeSyntheticTurkishIban("00015", "0000000000041401")],
      );
      const caHq2 = await ownerPool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('F41 HQ İkinci Banka TL', 'bank_account', 'TRY', 0.00, true, $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      const hqBank2Id = caHq2.rows[0]!.id;
      await ownerPool.query(
        `insert into public.bank_accounts (cash_account_id, bank_name, iban)
         values ($1::uuid, 'Garanti BBVA', $2)`,
        [hqBank2Id, computeSyntheticTurkishIban("00062", "0000000000041402")],
      );

      // Seed Week 1 forecast items on HQ:
      // 1) G05 Invoice #1 (+20,000 TRY, due 2026-11-24) & Invoice #2 (+10,000 TRY, due 2026-11-26)
      const inv1Res = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('sales', 'F41-G05-INV-20K', $1::uuid, '2026-11-10', '2026-11-24', 'TRY', 20000.00, 0.00, 20000.00, 'open', $2::uuid)
         returning id::text`,
        [customerBetaId, hqEntityId],
      );
      const inv2Res = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('sales', 'F41-G05-INV-10K', $1::uuid, '2026-11-10', '2026-11-26', 'TRY', 10000.00, 0.00, 10000.00, 'open', $2::uuid)
         returning id::text`,
        [customerBetaId, hqEntityId],
      );

      // 2) Supplier AP invoice (-50,000 TRY, due 2026-11-25) -> will be paid in 2 wires (-30,000 + -17,500 = -47,500, +2,500 discount!)
      const apDiscRes = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('purchase', 'F41-AP-2WIRES-50K', $1::uuid, '2026-11-10', '2026-11-25', 'TRY', 50000.00, 0.00, 50000.00, 'open', $2::uuid)
         returning id::text`,
        [vendorCelikId, hqEntityId],
      );

      // 3) Slipped Rent payment_instance (-30,000 TRY, due 2026-11-27 -> stays unpaid = Timing Slip +30,000)
      const payRentRes = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, recurrence_type, default_amount, currency, status, legal_entity_id)
         values ('F41 Kasım Fabrika Kirası', 'one_off', 30000.00, 'TRY', 'active', $1::uuid)
         returning id::text`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, direction, status, legal_entity_id)
         values ($1::uuid, '2026-11-01', '2026-11-27', 30000.00, 'TRY', 'outflow', 'unpaid', $2::uuid)`,
        [payRentRes.rows[0]!.id, hqEntityId],
      );

      // 4) Issued check (-15,000 TRY, due 2026-11-28 -> later cancelled = Permanent Outflow Variance +15,000)
      const chkCancelRes = await ownerPool.query<{ id: string }>(
        `insert into public.checks (
           serial_no, direction, status, amount, signed_amount, currency, maturity_date,
           payee_party_id, counterparty_label, legal_entity_id
         )
         values ('CHK-F41-CANCEL-15K', 'outflow', 'issued_to_vendor', 15000.00, -15000.00, 'TRY', '2026-11-28', $1::uuid, 'Çelik A.Ş.', $2::uuid)
         returning id::text`,
        [vendorCelikId, hqEntityId],
      );

      // RBAC NEGATIVE TESTS via getPool() + runAsUser:
      // viewer & finance_approver MUST be refused on freezeWeekly13wSnapshot & operational writes!
      await expect(
        runAsUser({ id: viewerId, role: "viewer", legalEntityId: hqEntityId }, () =>
          freezeWeekly13wSnapshot(getPool(), { asOfDate, currency: "TRY", actor: viewerId }),
        ),
      ).rejects.toThrow();

      await expect(
        runAsUser({ id: viewerId, role: "viewer", legalEntityId: hqEntityId }, () =>
          recordPayrollTaxAccrual(
            getPool(),
            {
              periodMonth: "2026-11",
              obligationKind: "DAMGA_VERGISI",
              dueDate: "2026-11-26",
              accruedAmount: 1000,
              currency: "TRY",
            },
            viewerId,
          ),
        ),
      ).rejects.toThrow();

      await expect(
        runAsUser({ id: approverId, role: "finance_approver", legalEntityId: hqEntityId }, () =>
          freezeWeekly13wSnapshot(getPool(), { asOfDate, currency: "TRY", actor: approverId }),
        ),
      ).rejects.toThrow();

      // Viewer CAN read the 13-week forecast
      const viewerRead = await runAsUser(
        { id: viewerId, role: "viewer", legalEntityId: hqEntityId },
        () => buildAutoSeeded13WeekForecast(getPool(), { asOfDate, currency: "TRY" }),
      );
      expect(viewerRead.openingCash).toBe(100000);

      // Freeze snapshot twice with finance_manager -> verify idempotent upsert (1 snapshot row, 2 audit rows)
      const auditBefore = Number(
        (
          await ownerPool.query<{ c: number }>(
            `select count(*)::int as c from public.audit_logs where action = 'freeze_forecast_13w_snapshot'`,
          )
        ).rows[0]!.c,
      );

      const snap1 = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        () => freezeWeekly13wSnapshot(getPool(), { asOfDate, currency: "TRY", actor: managerId }),
      );
      const snap2 = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        () => freezeWeekly13wSnapshot(getPool(), { asOfDate, currency: "TRY", actor: managerId }),
      );

      expect(snap2.snapshotId).toBe(snap1.snapshotId);
      expect(snap2.lineCount).toBe(snap1.lineCount);
      expect(snap2.totalInflow).toBe(30000);
      expect(snap2.totalOutflow).toBe(95000);
      expect(snap2.totalNetFlow).toBe(-65000);

      const snapCountDb = Number(
        (
          await ownerPool.query<{ c: number }>(
            `select count(*)::int as c from public.forecast_snapshots_13w where snapshot_week_start = '2026-11-23' and currency = 'TRY'`,
          )
        ).rows[0]!.c,
      );
      const auditAfter = Number(
        (
          await ownerPool.query<{ c: number }>(
            `select count(*)::int as c from public.audit_logs where action = 'freeze_forecast_13w_snapshot'`,
          )
        ).rows[0]!.c,
      );
      expect(snapCountDb).toBe(1);
      expect(auditAfter - auditBefore).toBe(2);

      // Execute Week 1 actual bank outcomes & domain changes:
      // (a) G05 single +24,000 TRY bank tx allocated 20,000 to Inv1 (paid) + 4,000 to Inv2 (partial, 6,000 open!)
      const btG05 = await ownerPool.query<{ id: string }>(
        `insert into public.bank_transactions (
           bank_account_id, txn_date, amount, currency, description, status, transaction_kind, dedupe_hash, legal_entity_id
         )
         values ($1::uuid, '2026-11-26', 24000.00, 'TRY', 'G05 Çoklu Fatura Tahsilatı', 'unmatched', 'standard', 'f41-bt-g05', $2::uuid)
         returning id::text`,
        [hqBankId, hqEntityId],
      );
      await runAsUser(
        { id: operatorId, role: "finance_operator", legalEntityId: hqEntityId },
        () =>
          allocateBankTransaction(
            getPool(),
            {
              transactionId: btG05.rows[0]!.id,
              lines: [
                { invoiceId: inv1Res.rows[0]!.id, amount: 20000 },
                { invoiceId: inv2Res.rows[0]!.id, amount: 4000 },
              ],
            },
            operatorId,
          ),
      );

      // (b) Two wires (-30,000 + -17,500 = -47,500) settling F41-AP-2WIRES-50K with 2,500 discount
      await ownerPool.query(
        `insert into public.bank_transactions (
           bank_account_id, txn_date, amount, currency, description,
           status, matched_entity_table, matched_entity_id, transaction_kind, dedupe_hash, legal_entity_id
         )
         values
           ($1::uuid, '2026-11-25', -30000.00, 'TRY', 'AP 1. Dilim EFT', 'matched', 'invoices', $2::uuid, 'standard', 'f41-bt-ap1', $3::uuid),
           ($1::uuid, '2026-11-26', -17500.00, 'TRY', 'AP 2. Dilim İskontolu EFT', 'matched', 'invoices', $2::uuid, 'standard', 'f41-bt-ap2', $3::uuid)`,
        [hqBankId, apDiscRes.rows[0]!.id, hqEntityId],
      );
      await ownerPool.query(
        `update public.invoices set status = 'paid', paid_amount = 47500.00 where id = $1::uuid`,
        [apDiscRes.rows[0]!.id],
      );

      // (c) Cancel check CHK-F41-CANCEL-15K -> permanent variance (+15,000)
      await ownerPool.query(
        `update public.checks
            set status = 'cancelled',
                cancelled_at = now(),
                cancel_reason = 'Müşteri siparişi iptali nedeniyle çek iade alındı'
          where id = $1::uuid`,
        [chkCancelRes.rows[0]!.id],
      );

      // (d) Unplanned inflow (+8,000), unplanned outflow (-12,000), two-leg own_transfer (-250,000 / +250,000 excluded from gross turnover!), ignored (-999 excluded!)
      await ownerPool.query(
        `insert into public.bank_transactions (
           bank_account_id, txn_date, amount, currency, description, status, ignored_reason, transaction_kind, dedupe_hash, legal_entity_id
         )
         values
           ($1::uuid, '2026-11-27', 8000.00, 'TRY', 'Plansız Hurda Tahsilatı', 'unmatched', null, 'standard', 'f41-bt-unp-in', $2::uuid),
           ($1::uuid, '2026-11-28', -12000.00, 'TRY', 'Plansız Acil Tamir', 'unmatched', null, 'standard', 'f41-bt-unp-out', $2::uuid),
           ($1::uuid, '2026-11-28', -250000.00, 'TRY', 'Hesaplar Arası Virman Çıkışı', 'unmatched', null, 'own_transfer', 'f41-bt-virman-out', $2::uuid),
           ($3::uuid, '2026-11-28', 250000.00, 'TRY', 'Hesaplar Arası Virman Girişi', 'unmatched', null, 'own_transfer', 'f41-bt-virman-in', $2::uuid),
           ($1::uuid, '2026-11-28', -999.00, 'TRY', 'Yok Sayılan Test Satırı', 'ignored', 'Mükerrer banka bilgi satırı yok sayıldı', 'standard', 'f41-bt-ignored', $2::uuid)`,
        [hqBankId, hqEntityId, hqBank2Id],
      );

      const wf = await compute13wVarianceWaterfall(ownerPool, {
        snapshotId: snap1.snapshotId,
        weekStart: "2026-11-23",
      });

      const oraWf = oraBigIntVarianceWaterfall({
        frozenLines: [
          { direction: "inflow", forecastKurus: toKurus(20000), outcome: { kind: "settled", actualSignedKurus: toKurus(20000) } },
          { direction: "inflow", forecastKurus: toKurus(10000), outcome: { kind: "partial_deferred", actualSignedKurus: toKurus(4000) } },
          { direction: "outflow", forecastKurus: toKurus(50000), outcome: { kind: "settled", actualSignedKurus: toKurus(-47500) } },
          { direction: "outflow", forecastKurus: toKurus(30000), outcome: { kind: "timing_slip" } },
          { direction: "outflow", forecastKurus: toKurus(15000), outcome: { kind: "permanent_cancelled" } },
        ],
        unplannedBankMovementsSignedKurus: [toKurus(8000), toKurus(-12000)],
      });

      expect(oraWf.identityBalanced).toBe(true);
      expect(toKurus(wf.forecastInflow)).toBe(oraWf.forecastInflowKurus);
      expect(toKurus(wf.forecastOutflow)).toBe(oraWf.forecastOutflowKurus);
      expect(toKurus(wf.forecastNet)).toBe(oraWf.forecastNetKurus);
      expect(toKurus(wf.actualBankInflow)).toBe(oraWf.actualInflowKurus);
      expect(toKurus(wf.actualBankOutflow)).toBe(oraWf.actualOutflowKurus);
      expect(toKurus(wf.actualBankNetMovement)).toBe(oraWf.actualNetKurus);
      expect(toKurus(wf.timingSlipAmount)).toBe(oraWf.timingSlipKurus); // -6,000 + 30,000 = +24,000 TRY
      expect(toKurus(wf.permanentInflowVarianceAmount)).toBe(oraWf.permInflowKurus); // +8,000 TRY
      expect(toKurus(wf.permanentOutflowVarianceAmount)).toBe(oraWf.permOutflowKurus); // +2,500 + 15,000 - 12,000 = +5,500 TRY
      expect(toKurus(wf.permanentVarianceAmount)).toBe(oraWf.permTotalKurus); // +13,500 TRY
      expect(wf.identityBalanced).toBe(true);
      expect(wf.identityDiff).toBe(0);

      // Cross-check SQL view `forecast_13w_variance_v` Week 1 totals against waterfall
      const viewRes = await ownerPool.query<{
        forecast_inflow: string;
        forecast_outflow: string;
        forecast_net: string;
        actual_inflow: string;
        actual_outflow: string;
        actual_net: string;
        net_variance: string;
      }>(
        `select
           forecast_inflow::text,
           forecast_outflow::text,
           forecast_net::text,
           actual_inflow::text,
           actual_outflow::text,
           actual_net::text,
           net_variance::text
         from public.forecast_13w_variance_v
         where snapshot_id = $1::uuid and week_index = 1`,
        [snap1.snapshotId],
      );
      expect(toKurus(viewRes.rows[0]!.forecast_net)).toBe(toKurus(wf.forecastNet));
      expect(toKurus(viewRes.rows[0]!.actual_net)).toBe(toKurus(wf.actualBankNetMovement));
      expect(toKurus(viewRes.rows[0]!.net_variance)).toBe(toKurus(wf.totalNetVariance));

      // CSG-04 Multi-Entity Isolation (`MAS-SUB-F41` vs `MAS-HQ` vs `consolidated`)
      const subLeRes = await ownerPool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-SUB-F41', 'MAS Yan Sanayi A.Ş.', '6419999990', 'TRY', false, true)
         returning id::text`,
      );
      const subEntityId = subLeRes.rows[0]!.id;

      const subCaRes = await ownerPool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('MAS-SUB Kasa TL', 'bank_account', 'TRY', 50000.00, true, $1::uuid)
         returning id::text`,
        [subEntityId],
      );
      const subBankId = subCaRes.rows[0]!.id;

      // Seed HQ-only POS batch (+5,000) & SUB-only POS batch (+9,500) + SUB-only card (-3,200) + SUB-only invoice (+15,000)
      await ownerPool.query(
        `insert into public.pos_settlement_batches (
           cash_account_id, pos_terminal_label, sale_date, expected_value_date,
           gross_amount, commission_rate, commission_amount, net_settlement_amount, currency, is_settled
         )
         values
           ($1::uuid, 'HQ POS', '2026-11-23', '2026-11-25', 5000.00, 0, 0, 5000.00, 'TRY', false),
           ($2::uuid, 'SUB POS', '2026-11-23', '2026-11-25', 9500.00, 0, 0, 9500.00, 'TRY', false)`,
        [hqBankId, subBankId],
      );
      await ownerPool.query(
        `insert into public.corporate_card_statements (
           card_account_id, statement_month, cutoff_date, due_date, statement_amount, paid_amount, currency, is_settled
         )
         values ($1::uuid, '2026-11-01', '2026-11-20', '2026-11-27', 3200.00, 0, 'TRY', false)`,
        [subBankId],
      );
      await ownerPool.query(
        `insert into public.invoices (
           direction, invoice_no, party_id, issue_date, due_date, currency,
           net_amount, tax_amount, gross_amount, status, legal_entity_id
         )
         values ('sales', 'SUB-INV-15K', $1::uuid, '2026-11-20', '2026-11-26', 'TRY', 15000.00, 0.00, 15000.00, 'open', $2::uuid)`,
        [customerAlfaId, subEntityId],
      );

      const subForecast = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: subEntityId },
        () => buildAutoSeeded13WeekForecast(getPool(), { asOfDate, currency: "TRY" }),
      );
      const subOps = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: subEntityId },
        () => load13wOperationalInputs(getPool()),
      );

      // MAS-SUB-F41 sees ONLY its 50,000 opening, +24,500 inflow (15,000 + 9,500), -3,200 outflow; 0 leakage from HQ!
      expect(subForecast.openingCash).toBe(50000);
      expect(subForecast.totalInflow).toBe(24500);
      expect(subForecast.totalOutflow).toBe(3200);
      expect(subForecast.endingCash).toBe(71300);
      expect(subOps.posBatches.map((p) => p.posTerminalLabel)).toEqual(["SUB POS"]);
      expect(subOps.cardStatements).toHaveLength(1);

      const hqOps = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        () => load13wOperationalInputs(getPool()),
      );
      expect(hqOps.posBatches.map((p) => p.posTerminalLabel)).toEqual(["HQ POS"]);
      expect(hqOps.cardStatements).toHaveLength(0);

      // CSG-04 3-way entity cash partition:
      //   HQ live cash = 100,000 + 24,000 - 47,500 + 8,000 - 12,000 - 250,000 + 250,000 = 72,500 TRY (ignored -999 excluded!)
      //   SUB live cash = 50,000 TRY
      //   CONSOLIDATED live cash = 72,500 + 50,000 = 122,500 TRY
      const hqForecastAfter = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        () => buildAutoSeeded13WeekForecast(getPool(), { asOfDate, currency: "TRY" }),
      );
      expect(hqForecastAfter.openingCash).toBe(72500);

      const groupForecastConsolidated = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: "consolidated" },
        () => buildAutoSeeded13WeekForecast(getPool(), { asOfDate, currency: "TRY" }),
      );
      expect(groupForecastConsolidated.openingCash).toBe(122500);
      expect(toKurus(hqForecastAfter.openingCash!) + toKurus(subForecast.openingCash!)).toBe(
        toKurus(groupForecastConsolidated.openingCash!),
      );

      // Verify listFrozen13wSnapshots & RSC variance waterfall render
      const listedSnaps = await listFrozen13wSnapshots(ownerPool, "TRY", 5);
      expect(listedSnaps[0]?.id).toBe(snap1.snapshotId);

      const { default: Rolling13WeekForecastPage } = await import(
        "@/app/(dashboard)/cashflow/13-week/page"
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-23T09:00:00+03:00"));
      try {
        const htmlWf = await runAsUser(
          { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
          async () => {
            const jsx = await Rolling13WeekForecastPage({
              searchParams: Promise.resolve({
                currency: "TRY",
                snapshotId: snap1.snapshotId,
                weekStart: "2026-11-23",
              }),
            });
            return renderToStaticMarkup(jsx);
          },
        );
        expect(htmlWf).toContain("Şelale Özdeşliği Doğrulandı (0,00 fark)");
        expect(htmlWf).toContain("H1 Tahmin vs. Fiili Varyans Şelalesi (TRY)");
      } finally {
        vi.useRealTimers();
      }

      // Also verify createForecast + createForecastLine manual override flows into Week 3
      const manualFcId = await createForecast(
        ownerPool,
        {
          name: "F41 Manuel 13H",
          horizonKind: "weekly_13",
          anchorDate: "2026-11-23",
          currency: "TRY",
        },
        managerId,
      );
      await createForecastLine(
        ownerPool,
        {
          forecastId: manualFcId,
          periodStart: "2026-12-07",
          periodEnd: "2026-12-13",
          direction: "outflow",
          amount: 12345.67,
          sourceKind: "manual",
          notes: "F41 Ek Kalıp Bakım Çıkışı",
        },
        managerId,
      );
      const afterManual = await runAsUser(
        { id: managerId, role: "finance_manager", legalEntityId: hqEntityId },
        () => buildAutoSeeded13WeekForecast(getPool(), { asOfDate, currency: "TRY" }),
      );
      expect(afterManual.weeks[2]!.outflowByCategory.manual_override).toBe(12345.67);
    });
  },
);
