// F3.3 · Alacak ve Tahsilat, Cari Hesaplar (Counterparties), Ödeme Sözleri (promise_to_pay),
// Ek B G05 (Çoklu Fatura Tahsisi 20.000 + 4.000 -> 6.000 Kalan & Ters İşlem -> 30.000 Açık),
// Ek B G06 & DEC-F04-02 (fx_rate_snapshots Kanonik Kur, `?? 1` Uydurma Kur Yasağı, Saf Nakit 100 Kasa Yevmiye Fişi),
// Yaşlandırma == Cari Yoğunlaşma == CSV İhracı Kuruş Birebir Paritesi, Eşzamanlı Çift Tahsis Koruması (SELECT ... FOR UPDATE),
// Dönem Kilidi (0 Yazım), 5 Rol RBAC/RLS (42501) ve Çoklu Tüzel Kişilik (legal_entity_id) İzolasyon Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL doğrulamaları yalnız harcanabilir
//   (`mas_radar_f33_verify`) hedef veritabanında çalışır.

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAgeingDistribution, runParetoConcentration } from "@/lib/analytics/engine";
import { rowsToCsv } from "@/lib/analytics/export";
import { APP_ROLES, DB_ROLE, can } from "@/lib/authz/matrix";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  lockCashflowPeriod,
  reopenCashflowPeriod,
} from "@/lib/cashflow/period-lock";
import {
  clearBadDebt,
  loadCollectionProfiles,
  loadReceivableRisk,
  markBadDebt,
} from "@/lib/collections/engine";
import {
  PROMISE_STATUSES,
  canTransition as canPromiseTransition,
  isBroken,
  keptRatio,
} from "@/lib/collections/promises";
import {
  createPromise,
  detectBrokenPromises,
  loadBrokenPromises,
  loadOpenPromises,
  resolvePromise,
} from "@/lib/collections/promises-engine";
import {
  addIban,
  createCounterparty,
  createCounterpartySchema,
  loadCounterpartyExposure,
  loadCounterpartyProfile,
  loadIbanHistory,
  updateCounterparty,
  updateCounterpartySchema,
} from "@/lib/counterparties/engine";
import {
  inspectIban,
  inspectTaxNumber,
  isValidIbanChecksum,
  isValidTcknChecksum,
  isValidVknChecksum,
  normalizeTaxNumber,
} from "@/lib/counterparties/rules";
import { computeCounterpartyScorecard } from "@/lib/counterparties/scorecard";
import { recordRate } from "@/lib/fx/engine";
import {
  cancelInvoice,
  changeInvoiceStatus,
  createInvoice,
  listInvoices,
  recordInvoicePayment,
} from "@/lib/invoices/engine";
import {
  loadManagementLedgerOverview,
  rebuildOrSyncManagementLedger,
} from "@/lib/ledger/posting-engine";
import { loadCanonicalReceivablesKpi } from "@/lib/metrics/canonical-kpis";
import {
  allocateBankTransaction,
  allocateToInvoice,
  exportReceivablesAgingAndConcentrationCsv,
  loadCurrentAccountLedger,
  loadCurrentAccounts,
  loadInvoiceAllocations,
  loadReceivableTotals,
  loadReceivables,
  loadUnallocatedSettlements,
  proposeAllocation,
  reverseAllocation,
} from "@/lib/receivables/engine";
import { COLLECTION_BUCKETS, collectionBucket } from "@/lib/receivables/rules";
import { istanbulDateISO } from "@/lib/reports/rules";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  computeSyntheticTurkishIban,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
  SYNTHETIC_IBANS,
} from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  oraMultiInvoiceAllocation,
} from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ ORACLE'I (SIFIR `src/lib/**` ARİTMETİK BAĞIMLILIĞI — Plan §3)
 *    Tüm beklenen tutarlar saf JavaScript `bigint` (1 TRY = 100n kuruş; kur 10_000n ölçek) ile hesaplanır.
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_ZERO = BigInt(0);
const BI_HUNDRED = BigInt(100);
const BI_TEN_THOUSAND = BigInt(10_000);
const BI_HALF_TEN_THOUSAND = BigInt(5_000);

function oraParseKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}00`.slice(0, 2);
  const mag = BigInt(whole) * BI_HUNDRED + BigInt(frac);
  return neg ? -mag : mag;
}

function oraParseRate4dp(raw: string): bigint {
  const [whole = "0", fracRaw = ""] = raw.trim().split(".");
  const frac = `${fracRaw}0000`.slice(0, 4);
  return BigInt(whole) * BI_TEN_THOUSAND + BigInt(frac);
}

function oraMulKurusByRateHalfUp(nativeCents: bigint, rate4dp: bigint): bigint {
  const prod = nativeCents * rate4dp;
  return prod >= BI_ZERO
    ? (prod + BI_HALF_TEN_THOUSAND) / BI_TEN_THOUSAND
    : (prod - BI_HALF_TEN_THOUSAND) / BI_TEN_THOUSAND;
}

function oraKurusToNumber(kurus: bigint): number {
  const neg = kurus < BI_ZERO;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_HUNDRED;
  const frac = abs % BI_HUNDRED;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function oraKurusToFixed2(kurus: bigint): string {
  const neg = kurus < BI_ZERO;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_HUNDRED;
  const frac = abs % BI_HUNDRED;
  return `${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`;
}

function oraDaysDiffIso(todayIso: string, dueIso: string): number {
  const [ty, tm, td] = todayIso.split("-").map(Number);
  const [dy, dm, dd] = dueIso.split("-").map(Number);
  const tUtc = Date.UTC(ty!, tm! - 1, td!);
  const dUtc = Date.UTC(dy!, dm! - 1, dd!);
  return Math.floor((tUtc - dUtc) / 86_400_000);
}

function oraCollectionBucket(dueIso: string | null, todayIso: string): string {
  if (!dueIso) return "tarihsiz";
  const d = oraDaysDiffIso(todayIso, dueIso);
  if (d <= 0) return "vadesi gelmemiş";
  if (d <= 7) return "1-7 gün";
  if (d <= 30) return "8-30 gün";
  if (d <= 60) return "31-60 gün";
  return "60+ gün";
}

interface OraReceivableSeed {
  readonly code: string;
  readonly partyCode: string;
  readonly dueDate: string | null;
  readonly gross: string | number;
  readonly allocated: string | number;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly status: "open" | "partial" | "paid" | "cancelled";
}

function oraEvaluateReceivablesParity(rows: readonly OraReceivableSeed[], todayIso: string) {
  const bucketKurus = new Map<string, bigint>(COLLECTION_BUCKETS.map((b) => [b, BI_ZERO]));
  const partyKurus = new Map<string, bigint>();
  const foreignKurus = new Map<string, bigint>();
  let totalTryKurus = BI_ZERO;
  let foreignOpenCount = 0;

  for (const r of rows) {
    if (r.status === "cancelled" || r.status === "paid") continue;
    const grossK = oraParseKurus(r.gross);
    const allocK = oraParseKurus(r.allocated);
    const openK = grossK > allocK ? grossK - allocK : BI_ZERO;
    if (openK <= BI_ZERO) continue;

    if (r.currency !== "TRY") {
      foreignOpenCount += 1;
      foreignKurus.set(r.currency, (foreignKurus.get(r.currency) ?? BI_ZERO) + openK);
      continue;
    }

    totalTryKurus += openK;
    const b = oraCollectionBucket(r.dueDate, todayIso);
    bucketKurus.set(b, (bucketKurus.get(b) ?? BI_ZERO) + openK);
    partyKurus.set(r.partyCode, (partyKurus.get(r.partyCode) ?? BI_ZERO) + openK);
  }

  let agingSumKurus = BI_ZERO;
  for (const v of bucketKurus.values()) agingSumKurus += v;

  let partySumKurus = BI_ZERO;
  for (const v of partyKurus.values()) partySumKurus += v;

  return {
    totalTryKurus,
    agingSumKurus,
    partySumKurus,
    totalTryNumber: oraKurusToNumber(totalTryKurus),
    foreignOpenCount,
    bucketNumbers: Object.fromEntries(
      [...bucketKurus.entries()].map(([k, v]) => [k, oraKurusToNumber(v)]),
    ),
    partyNumbers: Object.fromEntries(
      [...partyKurus.entries()].map(([k, v]) => [k, oraKurusToNumber(v)]),
    ),
    foreignNumbers: Object.fromEntries(
      [...foreignKurus.entries()].map(([k, v]) => [k, oraKurusToNumber(v)]),
    ),
  };
}

function parseCsvColumnDecimalSumKurus(csvRaw: string, colName: string): bigint {
  const clean = csvRaw.replace(/^\uFEFF/, "").trim();
  if (!clean) return BI_ZERO;
  const lines = clean.split(/\r?\n/);
  const sep = lines[0]!.includes(";") ? ";" : ",";
  const headers = lines[0]!.split(sep);
  const colIdx = headers.indexOf(colName);
  if (colIdx < 0) throw new Error(`CSV sütunu bulunamadı: ${colName}`);

  let sum = BI_ZERO;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const cells: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c]!;
      if (inQuotes) {
        if (ch === '"' && line[c + 1] === '"') {
          cur += '"';
          c += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === sep) {
        cells.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    const val = (cells[colIdx] ?? "").replace(/^'/, "").trim();
    if (val) sum += oraParseKurus(val);
  }
  return sum;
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

describe("F3.3 · Bellek-içi Saf BigInt Kuruş Oracle, G05/G06, Ödeme Sözü (BLANK != ZERO), VKN/TCKN/IBAN ve Sayfalama Kontratları", () => {
  it("Harcanabilir DB doğrulaması istendiğinde (MAS_REQUIRE_DISPOSABLE_DB_TEST=1) bağlantı URL'si zorunludur", () => {
    if (process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1") {
      expect(DISPOSABLE_DB_URL).not.toBeNull();
    }
  });

  it("1) Saf BigInt kuruş oracle G05 çoklu tahsis (20.000 + 4.000 -> 6.000 kalan, ters kayıt -> 30.000) ve G06 646/656 kur farkını kanıtlar", () => {
    const inv1Gross = oraParseKurus("20000.00");
    const inv2Gross = oraParseKurus("10000.00");
    const bankPayment = oraParseKurus("24000.00");
    const alloc1 = oraParseKurus("20000.00");
    const alloc2 = oraParseKurus("4000.00");

    expect(alloc1 + alloc2).toBe(bankPayment);
    expect(inv1Gross - alloc1).toBe(BI_ZERO);
    expect(inv2Gross - alloc2).toBe(oraParseKurus("6000.00"));
    expect(inv1Gross + inv2Gross - (alloc1 + alloc2)).toBe(oraParseKurus("6000.00"));

    // Ters kayıt sonrası açık alacak 30.000,00 TRY'ye geri döner
    const restoredOpen = inv1Gross + inv2Gross;
    expect(oraKurusToFixed2(restoredOpen)).toBe("30000.00");

    const g05Ref = oraMultiInvoiceAllocation({
      bankPaymentTry: 24_000,
      cutoffDateIso: GOLDEN_CUTOFF_DATE_ISTANBUL,
      invoices: [
        { id: "G05-INV-1", dueDateIso: "2026-11-20", grossTry: 20_000, allocatedTry: 20_000 },
        { id: "G05-INV-2", dueDateIso: "2026-12-10", grossTry: 10_000, allocatedTry: 4_000 },
      ],
    });
    expect(g05Ref.totalRemainingAfterAllocationTry).toBe(
      GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.invoice2RemainingTry,
    );
    expect(g05Ref.totalRemainingAfterReversalTry).toBe(
      GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.totalRemainingAfterReversalTry,
    );

    // G06 / FX tahsilat kur farkı: 1.000,00 USD @ 30.0000 fatura -> @ 31.2000 tahsilat => +1.200,00 TRY (646)
    const usdCents = oraParseKurus("1000.00");
    const issueBookKurus = oraMulKurusByRateHalfUp(usdCents, oraParseRate4dp("30.0000"));
    const settleCashKurus = oraMulKurusByRateHalfUp(usdCents, oraParseRate4dp("31.2000"));
    const fxGain646Kurus = settleCashKurus - issueBookKurus;
    expect(oraKurusToFixed2(issueBookKurus)).toBe("30000.00");
    expect(oraKurusToFixed2(settleCashKurus)).toBe("31200.00");
    expect(oraKurusToFixed2(fxGain646Kurus)).toBe("1200.00");

    // Kur zararı yönü: 1.000,00 USD @ 30.0000 fatura -> @ 29.4500 tahsilat => -550,00 TRY (656)
    const settleLowKurus = oraMulKurusByRateHalfUp(usdCents, oraParseRate4dp("29.4500"));
    expect(oraKurusToFixed2(issueBookKurus - settleLowKurus)).toBe("550.00");
  });

  it("2) DEC-F04-02 bellek-içi parite: Yaşlandırma == Cari Yoğunlaşma == CSV İhracı ve USD/EUR yabancı paraların 1:1 TL'ye karışmaması", () => {
    const today = "2026-11-28";
    const seeds: OraReceivableSeed[] = [
      { code: "INV-TRY-1", partyCode: "P1", dueDate: "2026-12-10", gross: "20000.00", allocated: "4000.00", currency: "TRY", status: "partial" },
      { code: "INV-TRY-2", partyCode: "P1", dueDate: "2026-11-24", gross: "8500.45", allocated: "0.00", currency: "TRY", status: "open" },
      { code: "INV-TRY-3", partyCode: "P2", dueDate: "2026-11-10", gross: "15250.55", allocated: "5250.55", currency: "TRY", status: "partial" },
      { code: "INV-TRY-4", partyCode: "P3", dueDate: "2026-08-15", gross: "12000.00", allocated: "0.00", currency: "TRY", status: "open" },
      { code: "INV-TRY-5", partyCode: "P3", dueDate: null, gross: "3249.55", allocated: "0.00", currency: "TRY", status: "open" },
      { code: "INV-USD-1", partyCode: "P1", dueDate: "2026-11-20", gross: "5000.00", allocated: "0.00", currency: "USD", status: "open" },
      { code: "INV-EUR-1", partyCode: "P2", dueDate: "2026-11-15", gross: "3200.00", allocated: "0.00", currency: "EUR", status: "open" },
      { code: "INV-CANC", partyCode: "P2", dueDate: "2026-11-01", gross: "99999.00", allocated: "0.00", currency: "TRY", status: "cancelled" },
    ];

    const oracle = oraEvaluateReceivablesParity(seeds, today);
    expect(oracle.agingSumKurus).toBe(oracle.totalTryKurus);
    expect(oracle.partySumKurus).toBe(oracle.totalTryKurus);
    expect(oracle.totalTryNumber).toBe(49_750);
    expect(oracle.foreignOpenCount).toBe(2);
    expect(oracle.foreignNumbers).toEqual({ USD: 5000, EUR: 3200 });

    for (const s of seeds.filter((x) => x.currency === "TRY" && x.status !== "cancelled")) {
      expect(collectionBucket(s.dueDate, today)).toBe(oraCollectionBucket(s.dueDate, today));
    }
  });

  it("3) Ödeme sözü (promise_to_pay) geçiş kuralları ve BLANK != ZERO (null tutar, DBT < 3, keptRatio(0,0) === null) değişmezleri", () => {
    expect(isBroken("pending", "2026-11-28", "2026-11-28")).toBe(false);
    expect(isBroken("pending", "2026-11-28", "2026-11-29")).toBe(true);
    expect(canPromiseTransition("pending", "kept")).toBe(true);
    expect(canPromiseTransition("pending", "broken")).toBe(true);
    expect(canPromiseTransition("pending", "cancelled")).toBe(true);
    expect(canPromiseTransition("broken", "kept")).toBe(true);
    for (const to of PROMISE_STATUSES) {
      if (to !== "kept") expect(canPromiseTransition("kept", to)).toBe(false);
      if (to !== "cancelled") expect(canPromiseTransition("cancelled", to)).toBe(false);
    }
    expect(keptRatio(0, 0)).toBeNull();
    expect(keptRatio(0, 3)).toBe(0);

    const thinScorecard = computeCounterpartyScorecard({
      partyId: "00000000-0000-4000-8000-00000000f331",
      partyName: "Az Geçmişli Cari",
      dbtSamples: [-2, 0],
      promiseKeptCount: 0,
      promiseBrokenCount: 0,
      promisePendingCount: 1,
    });
    expect(thinScorecard.medianDbtDays).toBeNull();
    expect(thinScorecard.p75DbtDays).toBeNull();
    expect(thinScorecard.promiseKeptRatio).toBeNull();
  });

  it("4) Karşı taraf VKN (10 hane GİB), TCKN (11 hane MERNİS) ve MOD-97 Türk IBAN doğrulamaları çalışır", () => {
    expect(normalizeTaxNumber(" 612-000-0008 ")).toBe("6120000008");
    expect(isValidVknChecksum("6120000008")).toBe(true);
    expect(isValidVknChecksum("6120000009")).toBe(false);
    expect(isValidTcknChecksum("10000000146")).toBe(true);
    expect(isValidTcknChecksum("10000000147")).toBe(false);
    expect(isValidTcknChecksum("00000000146")).toBe(false);

    expect(inspectTaxNumber("6120000008", "TR").kind).toBe("vkn");
    expect(inspectTaxNumber("10000000146", "TR").kind).toBe("tckn");
    expect(inspectTaxNumber("12345", "TR").wellFormed).toBe(false);
    expect(inspectTaxNumber("ABC1234567", "TR").wellFormed).toBe(false);

    expect(
      createCounterpartySchema.safeParse({
        name: "Geçerli VKN A.Ş.",
        partyType: "customer",
        countryCode: "TR",
        taxNumber: "612-000-0008",
      }).success,
    ).toBe(true);
    expect(
      createCounterpartySchema.safeParse({
        name: "Geçerli TCKN Şahıs",
        partyType: "person",
        countryCode: "TR",
        taxNumber: "10000000146",
      }).success,
    ).toBe(true);
    expect(
      createCounterpartySchema.safeParse({
        name: "Bozuk Vergi No",
        partyType: "customer",
        countryCode: "TR",
        taxNumber: "12345",
      }).success,
    ).toBe(false);
    expect(
      updateCounterpartySchema.safeParse({
        partyId: "00000000-0000-4000-8000-000000000001",
        name: "Bozuk TCKN Başta Sıfır",
        partyType: "person",
        countryCode: "TR",
        taxNumber: "01234567890",
      }).success,
    ).toBe(false);

    const synthIban = computeSyntheticTurkishIban("00015", "0000000000000331");
    expect(isValidIbanChecksum(synthIban)).toBe(true);
    expect(inspectIban(synthIban)).toMatchObject({
      wellFormed: true,
      checksumValid: true,
      turkish: true,
      warnings: [],
    });
    expect(isValidIbanChecksum(`${synthIban.slice(0, -2)}99`)).toBe(false);
  });

  it("5) /finance/invoices sunucu tarafı sayfalama kontratını (varsayılan LIMIT 50 OFFSET 0) bozmaz", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;

    await listInvoices(mockPool);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toMatch(/limit\s+\$3\s+offset\s+\$4/i);
    expect(calls[0]!.params).toEqual(["", "", 50, 0]);
  });
});

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F3.3 · Harcanabilir PostgreSQL 16 (mas_radar_f33_verify) Uçtan Uca G05, FX/100 Kasa Yevmiye, Yaşlandırma-Yoğunlaşma-CSV Paritesi, Promise-to-Pay, Eşzamanlılık, Dönem Kilidi ve RLS Kanıtı",
  () => {
    const DB_TEST_TIMEOUT_MS = Math.max(SUBPROCESS_TEST_TIMEOUT_MS, 300_000);
    let pool: Pool;
    let actorId: string;
    let secondApproverId: string;

    const RESET_TABLES = [
      "action_items",
      "promise_to_pay",
      "approval_decisions",
      "approval_requests",
      "bank_transaction_match_candidates",
      "invoice_allocations",
      "invoice_reversals",
      "invoice_lines",
      "invoices",
      "bank_transactions",
      "bank_accounts",
      "cash_accounts",
      "payment_run_items",
      "payment_runs",
      "payment_instances",
      "payments",
      "check_events",
      "check_bordros",
      "checks",
      "loan_installments",
      "loans",
      "cashflow_lines",
      "cashflow_months",
      "fx_positions",
      "fx_rate_snapshots",
      "management_journal_lines",
      "management_journal_entries",
      "ibans",
      "counterparty_profiles",
      "orders",
      "products",
      "projects",
      "departments",
      "cost_centers",
      "parties",
    ];

    async function wipeDomainState(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("set local session_replication_role = 'replica'");
        await client.query(
          `update public.accounting_periods
              set status = 'open',
                  locked_at = null,
                  locked_by = null,
                  lock_fingerprint = null,
                  reopened_at = null,
                  reopened_by = null,
                  reopen_reason = null
            where status <> 'open'`,
        );
        await client.query(
          `do $$
           declare
             v_tbl text;
             v_has_rows boolean;
           begin
             foreach v_tbl in array $q$${`{${RESET_TABLES.join(",")}}`}$q$::text[] loop
               if to_regclass('public.' || v_tbl) is not null then
                 execute format('select exists (select 1 from public.%I limit 1)', v_tbl) into v_has_rows;
                 if v_has_rows then
                   execute format('delete from public.%I', v_tbl);
                 end if;
               end if;
             end loop;
           end $$`,
        );
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      pool = new Pool({
        connectionString: DISPOSABLE_DB_URL!,
        max: 8,
      });
      const u1 = await pool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role)
         values ('f33_manager', 'hash_not_used', 'F3.3 Finans Yöneticisi', 'finance_manager')
         on conflict (username) do update set role = 'finance_manager', is_active = true
         returning id::text as id`,
      );
      actorId = u1.rows[0]!.id;

      const u2 = await pool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role)
         values ('f33_approver', 'hash_not_used', 'F3.3 İkinci Onaycı', 'finance_approver')
         on conflict (username) do update set role = 'finance_approver', is_active = true
         returning id::text as id`,
      );
      secondApproverId = u2.rows[0]!.id;
    }, DB_TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (pool) {
        await pool.end();
      }
    });

    it(
      "1) Ek B G05 Uçtan Uca: 20.000 + 10.000 TRY iki satış faturası -> 24.000 TRY banka tahsisi (20.000 + 4.000 -> kalan 6.000 TRY), açık ödeme sözü otomatik 'kept', Fatura-Tahsis-Banka-Yevmiye izlenebilirliği, kısmi ve tam ters tahsis ile 30.000 TRY'ye dönüş",
      async () => {
        await wipeDomainState();

        const bank = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Vakıfbank G05 Tahsilat TL",
            kind: "bank",
            currency: "TRY",
            openingBalance: 100_000,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.vakifTryMain,
            bankName: "Vakıfbank",
          },
          actorId,
        );

        const cp = await createCounterparty(
          pool,
          {
            name: "G05 Beta Makina Sanayi A.Ş.",
            partyType: "customer",
            countryCode: "TR",
            taxNumber: "6120000008",
            taxOffice: "İkitelli VD",
            creditLimit: 250_000,
            paymentTermsDays: 30,
          },
          actorId,
        );

        const inv1 = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "G05-2026-0001",
            partyId: cp.partyId,
            issueDate: "2026-11-05",
            dueDate: "2026-11-20",
            currency: "TRY",
            lines: [{ description: "CNC İşleme Hizmeti Parti 1", quantity: 1, unitPrice: 16_666.67, taxRate: 0.2 }],
          },
          actorId,
        );
        const inv2 = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "G05-2026-0002",
            partyId: cp.partyId,
            issueDate: "2026-11-10",
            dueDate: "2026-12-10",
            currency: "TRY",
            lines: [{ description: "CNC İşleme Hizmeti Parti 2", quantity: 1, unitPrice: 8_333.33, taxRate: 0.2 }],
          },
          actorId,
        );

        await changeInvoiceStatus(pool, { invoiceId: inv1.invoiceId, status: "open" }, actorId);
        await changeInvoiceStatus(pool, { invoiceId: inv2.invoiceId, status: "open" }, actorId);

        // Fatura 1 üzerinde açık ödeme sözü oluştur -> tam kapandığında otomatik 'kept' olmalı!
        const ptpId = await createPromise(
          pool,
          {
            partyId: cp.partyId,
            invoiceId: inv1.invoiceId,
            promisedAmount: 20_000,
            currency: "TRY",
            promisedDate: "2026-11-27",
            channel: "phone",
            note: "Müşteri muhasebe müdürü Cuma EFT sözü verdi",
          },
          actorId,
        );

        // 24.000 TRY eşleşmemiş banka tahsilatı ekle
        const btRes = await pool.query<{ id: string }>(
          `insert into public.bank_transactions
             (bank_account_id, txn_date, value_date, description, counterparty_name_raw,
              amount, currency, category, status, dedupe_hash)
           values ($1::uuid, '2026-11-27', '2026-11-27', 'G05 Çoklu Fatura EFT Tahsilatı',
                   'G05 BETA MAKİNA SANAYİ A.Ş.', 24000.00, 'TRY', 'incoming_payment', 'unmatched', 'g05-btx-24000')
           returning id::text as id`,
          [bank.cashAccountId],
        );
        const bankTxId = btRes.rows[0]!.id;

        // 24.000 TRY banka hareketine 24.000,01 TRY dağıtım denemesi reddedilir (kaynak tavanı)
        await expect(
          allocateBankTransaction(
            pool,
            {
              transactionId: bankTxId,
              lines: [
                { invoiceId: inv1.invoiceId, amount: 20_000 },
                { invoiceId: inv2.invoiceId, amount: 4_000.01 },
              ],
            },
            actorId,
          ),
        ).rejects.toThrow();

        // G05 Pozitif Dağıtım: 20.000 TRY (Fatura 1 tam) + 4.000 TRY (Fatura 2 kısmi) = 24.000 TRY
        const allocOut = await allocateBankTransaction(
          pool,
          {
            transactionId: bankTxId,
            lines: [
              { invoiceId: inv1.invoiceId, amount: 20_000 },
              { invoiceId: inv2.invoiceId, amount: 4_000 },
            ],
          },
          actorId,
        );
        expect(allocOut).toEqual({ allocated: 24_000, lineCount: 2 });

        // Fatura durumları & kalan tutar kontrolü (BigInt oracle ile birebir)
        const invStateAfterAlloc = await pool.query<{
          invoice_no: string;
          status: string;
          allocated_amount: string;
          remaining: string;
        }>(
          `select invoice_no, status, allocated_amount::text,
                  (gross_amount - coalesce(allocated_amount, 0))::text as remaining
             from public.invoices
            where id = any($1::uuid[])
            order by invoice_no asc`,
          [[inv1.invoiceId, inv2.invoiceId]],
        );
        expect(invStateAfterAlloc.rows).toEqual([
          { invoice_no: "G05-2026-0001", status: "paid", allocated_amount: "20000.00", remaining: "0.00" },
          { invoice_no: "G05-2026-0002", status: "partial", allocated_amount: "4000.00", remaining: "6000.00" },
        ]);

        const recTotalsAfterAlloc = await loadReceivableTotals(pool, "2026-11-28");
        expect(recTotalsAfterAlloc.totalOpenAmount).toBe(6_000);

        // Açık ödeme sözü (promise_to_pay) Fatura 1 kapandığı anda otomatik 'kept' oldu
        const ptpAfter = await pool.query<{ status: string; resolution_source: string }>(
          `select status, resolution_source from public.promise_to_pay where id = $1::uuid`,
          [ptpId],
        );
        expect(ptpAfter.rows[0]).toEqual({ status: "kept", resolution_source: "auto_detection" });

        // Fatura <-> invoice_allocations <-> bank_transactions <-> management_journal_entries tam izlenebilirlik!
        const btAfterAlloc = await pool.query<{ status: string; matched_entity_table: string }>(
          `select status, matched_entity_table from public.bank_transactions where id = $1::uuid`,
          [bankTxId],
        );
        expect(btAfterAlloc.rows[0]).toEqual({ status: "matched", matched_entity_table: "invoices" });

        const settledJe = await pool.query<{
          id: string;
          status: string;
          idempotency_key: string;
          debit_102: string;
          credit_120: string;
          line_120_count: number;
        }>(
          `select je.id::text, je.status, je.idempotency_key,
                  coalesce(sum(jl.debit_try) filter (where ma.code = '102'), 0)::text as debit_102,
                  coalesce(sum(jl.credit_try) filter (where ma.code = '120'), 0)::text as credit_120,
                  count(*) filter (where ma.code = '120')::int as line_120_count
             from public.management_journal_entries je
             join public.management_journal_lines jl on jl.entry_id = je.id
             join public.management_accounts ma on ma.id = jl.account_id
            where je.source_type = 'bank_transaction'
              and je.source_id = $1::uuid
              and je.status = 'posted'
            group by je.id, je.status, je.idempotency_key`,
          [bankTxId],
        );
        expect(settledJe.rows).toHaveLength(1);
        expect(settledJe.rows[0]).toMatchObject({
          status: "posted",
          idempotency_key: `bank_tx:settled:${bankTxId}`,
          debit_102: "24000.00",
          credit_120: "24000.00",
          line_120_count: 2,
        });

        // Cari hesap ekstresi (current_account_ledger) faturaları + tahsisleri kuruşu kuruşuna izler
        const ledger = await loadCurrentAccountLedger(pool, cp.partyId, 50);
        expect(ledger).toHaveLength(4);
        expect(ledger[ledger.length - 1]?.runningBalance).toBe(6_000);

        // Ters İşlem Adım A: Önce 4.000 TRY kısmi tahsisi geri al -> açık alacak 10.000 TRY, dağıtılmamış tahsilat 4.000 TRY!
        const inv1Allocs = await loadInvoiceAllocations(pool, inv1.invoiceId);
        const inv2Allocs = await loadInvoiceAllocations(pool, inv2.invoiceId);
        expect(inv1Allocs).toHaveLength(1);
        expect(inv2Allocs).toHaveLength(1);

        await reverseAllocation(
          pool,
          { allocationId: inv2Allocs[0]!.id, reason: "G05 kısmi tahsis düzeltme testi" },
          actorId,
        );

        expect((await loadReceivableTotals(pool, "2026-11-28")).totalOpenAmount).toBe(10_000);
        const unallocAfterPartialRev = await loadUnallocatedSettlements(pool, 10);
        const unallocG05 = unallocAfterPartialRev.find((u) => u.sourceId === bankTxId);
        expect(unallocG05?.unallocatedAmount).toBe(4_000);
        expect(unallocG05?.currency).toBe("TRY");

        // Ters İşlem Adım B: Kalan 20.000 TRY tahsisi de geri al -> toplam açık alacak yeniden 30.000 TRY, banka 'unmatched', yevmiye storno!
        await reverseAllocation(
          pool,
          { allocationId: inv1Allocs[0]!.id, reason: "G05 tam tahsis geri alma testi" },
          actorId,
        );

        const invStateAfterFullRev = await pool.query<{
          invoice_no: string;
          status: string;
          allocated_amount: string;
          remaining: string;
        }>(
          `select invoice_no, status, allocated_amount::text,
                  (gross_amount - coalesce(allocated_amount, 0))::text as remaining
             from public.invoices
            where id = any($1::uuid[])
            order by invoice_no asc`,
          [[inv1.invoiceId, inv2.invoiceId]],
        );
        expect(invStateAfterFullRev.rows).toEqual([
          { invoice_no: "G05-2026-0001", status: "open", allocated_amount: "0.00", remaining: "20000.00" },
          { invoice_no: "G05-2026-0002", status: "open", allocated_amount: "0.00", remaining: "10000.00" },
        ]);
        expect((await loadReceivableTotals(pool, "2026-11-28")).totalOpenAmount).toBe(30_000);

        const btAfterFullRev = await pool.query<{ status: string; matched_entity_id: string | null }>(
          `select status, matched_entity_id::text from public.bank_transactions where id = $1::uuid`,
          [bankTxId],
        );
        expect(btAfterFullRev.rows[0]).toEqual({ status: "unmatched", matched_entity_id: null });

        // Banka hareketi kaynaklı yevmiye fişlerinin net 102/120 etkisi 0.00 TRY olmalı (storno edildi)
        const netBtLedger = await pool.query<{ net_102: string; net_120: string }>(
          `select coalesce(sum(jl.debit_try - jl.credit_try) filter (where ma.code = '102'), 0)::text as net_102,
                  coalesce(sum(jl.debit_try - jl.credit_try) filter (where ma.code = '120'), 0)::text as net_120
             from public.management_journal_entries je
             join public.management_journal_lines jl on jl.entry_id = je.id
             join public.management_accounts ma on ma.id = jl.account_id
            where je.source_type in ('bank_transaction', 'reversal')
              and (
                je.source_id = $1::uuid
                or je.reversal_of_entry_id in (
                  select id from public.management_journal_entries where source_type = 'bank_transaction' and source_id = $1::uuid
                )
              )`,
          [bankTxId],
        );
        expect(netBtLedger.rows[0]).toEqual({ net_102: "0.00", net_120: "0.00" });

        // Audit izi eksiksiz
        const audits = await pool.query<{ action: string }>(
          `select action from public.audit_logs
            where entity_id = any($1::uuid[])
            order by created_at asc`,
          [[inv1.invoiceId, inv2.invoiceId, bankTxId, inv1Allocs[0]!.id, inv2Allocs[0]!.id, ptpId]],
        );
        expect(audits.rows.map((a) => a.action)).toEqual(
          expect.arrayContaining([
            "create_invoice",
            "change_invoice_status",
            "allocate_bank_transaction",
            "auto_keep_promise_on_invoice_paid",
            "reverse_allocation",
          ]),
        );
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "2) Defect A & Defect B Kanıtı: Kur yokken `?? 1` uydurma TL reddi (0 yazım), fx_rate_snapshots ile 646/656 kur farkı ve Saf Nakit (`100 Kasa`) tahsilatının `management_journal_entries`'e yazılıp `reverseAllocation` ile storno edilmesi",
      async () => {
        await wipeDomainState();
        const todayIso = istanbulDateISO();

        // Saf Nakit USD Kasa (has_bank_profile = false -> TDHP 100) ve Saf Nakit TRY Kasa + Banka TL (TDHP 102)
        const usdCash = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Merkez Döviz Kasası USD",
            kind: "cash",
            currency: "USD",
            openingBalance: 5_000,
            openingBalanceDate: "2026-11-01",
          },
          actorId,
        );
        const tryCash = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Merkez Nakit Kasası TL",
            kind: "cash",
            currency: "TRY",
            openingBalance: 25_000,
            openingBalanceDate: "2026-11-01",
          },
          actorId,
        );
        const tryBank = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Garanti Tahsilat TL",
            kind: "bank",
            currency: "TRY",
            openingBalance: 50_000,
            openingBalanceDate: "2026-11-01",
            iban: computeSyntheticTurkishIban("00062", "0000000000000332"),
            bankName: "Garanti BBVA",
          },
          actorId,
        );

        const expCustomer = await createCounterparty(
          pool,
          {
            name: "Euro CNC Export GmbH",
            partyType: "customer",
            countryCode: "DE",
            taxNumber: "DE812345678",
          },
          actorId,
        );

        const usdInv = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "EXP-USD-2026-01",
            partyId: expCustomer.partyId,
            issueDate: "2026-11-05",
            dueDate: "2026-11-25",
            currency: "USD",
            lines: [{ description: "5-Axis Spindle Assembly", quantity: 1, unitPrice: 1_000, taxRate: 0 }],
          },
          actorId,
        );
        await changeInvoiceStatus(pool, { invoiceId: usdInv.invoiceId, status: "open" }, actorId);

        // DEFECT A NEGATİF KANITI: fx_rate_snapshots boşken ve fxRate verilmemişken `?? 1` ASLA uydurulmaz; 0 yazımla reddedilir!
        await expect(
          recordInvoicePayment(
            pool,
            {
              invoiceId: usdInv.invoiceId,
              amount: 1_000,
              cashAccountId: usdCash.cashAccountId,
            },
            actorId,
          ),
        ).rejects.toMatchObject({
          code: "VALIDATION",
        });

        const untouchedUsdInv = await pool.query<{ status: string; paid_amount: string; allocated_amount: string }>(
          `select status, paid_amount::text, coalesce(allocated_amount, 0)::text as allocated_amount
             from public.invoices where id = $1::uuid`,
          [usdInv.invoiceId],
        );
        expect(untouchedUsdInv.rows[0]).toEqual({
          status: "open",
          paid_amount: "0.00",
          allocated_amount: "0.00",
        });

        // Kanonik TCMB kurlarını kaydet: fatura günü 30.0000, tahsilat günü 31.2000 (+1.200,00 TRY kambiyo kârı 646)
        await recordRate(
          pool,
          {
            baseCurrency: "USD",
            quoteCurrency: "TRY",
            rate: 30,
            rateDate: "2026-11-05",
            source: "tcmb",
          },
          actorId,
        );
        await recordRate(
          pool,
          {
            baseCurrency: "USD",
            quoteCurrency: "TRY",
            rate: 31.2,
            rateDate: todayIso,
            source: "tcmb",
          },
          actorId,
        );

        // DEFECT A + B POZİTİF KANITI: Saf Nakit (`100 Kasa`) üzerinden 1.000 USD tahsilat!
        await recordInvoicePayment(
          pool,
          {
            invoiceId: usdInv.invoiceId,
            amount: 1_000,
            cashAccountId: usdCash.cashAccountId,
          },
          actorId,
        );

        const usdAllocs = await loadInvoiceAllocations(pool, usdInv.invoiceId);
        expect(usdAllocs).toHaveLength(1);
        expect(usdAllocs[0]).toMatchObject({
          sourceTable: "manual",
          allocatedAmount: 1_000,
          reversed: false,
        });

        // management_journal_entries üzerinde 100 Kasa (31.200 B) / 120 Alıcılar (30.000 A) / 646 Kambiyo Kârı (1.200 A) dengeli fiş!
        const usdCashJe = await pool.query<{
          code: string;
          native_currency: string;
          debit_try: string;
          credit_try: string;
        }>(
          `select ma.code, jl.native_currency, jl.debit_try::text, jl.credit_try::text
             from public.management_journal_entries je
             join public.management_journal_lines jl on jl.entry_id = je.id
             join public.management_accounts ma on ma.id = jl.account_id
            where je.source_type = 'manual_adjustment'
              and je.source_id = $1::uuid
              and je.status = 'posted'
            order by jl.line_no asc`,
          [usdAllocs[0]!.id],
        );
        expect(usdCashJe.rows).toEqual([
          { code: "100", native_currency: "USD", debit_try: "31200.00", credit_try: "0.00" },
          { code: "120", native_currency: "USD", debit_try: "0.00", credit_try: "30000.00" },
          { code: "646", native_currency: "TRY", debit_try: "0.00", credit_try: "1200.00" },
        ]);

        // Saf Nakit (`100 Kasa`) TL + Banka (`102`) TL satır-içi tahsilat ve rebuildOrSyncManagementLedger 0 çift kayıt testi
        const tryInvCash = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "TRY-CASH-100-01",
            partyId: expCustomer.partyId,
            issueDate: "2026-11-10",
            dueDate: "2026-11-25",
            currency: "TRY",
            lines: [{ description: "Yedek Parça Peşin Kasa Satışı", quantity: 1, unitPrice: 5_000, taxRate: 0.2 }],
          },
          actorId,
        );
        await changeInvoiceStatus(pool, { invoiceId: tryInvCash.invoiceId, status: "open" }, actorId);

        const tryInvBank = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "TRY-BANK-102-01",
            partyId: expCustomer.partyId,
            issueDate: "2026-11-12",
            dueDate: "2026-11-26",
            currency: "TRY",
            lines: [{ description: "Bakım Hizmeti Banka Tahsilatı", quantity: 1, unitPrice: 7_500, taxRate: 0.2 }],
          },
          actorId,
        );
        await changeInvoiceStatus(pool, { invoiceId: tryInvBank.invoiceId, status: "open" }, actorId);

        // 6.000 TRY faturaya 100 Kasa'dan iki eşit 3.000 TRY kısmi tahsilat (idempotency çakışması olmadan ikisi de işlenmeli!)
        await recordInvoicePayment(
          pool,
          { invoiceId: tryInvCash.invoiceId, amount: 3_000, cashAccountId: tryCash.cashAccountId },
          actorId,
        );
        await recordInvoicePayment(
          pool,
          { invoiceId: tryInvCash.invoiceId, amount: 3_000, cashAccountId: tryCash.cashAccountId },
          actorId,
        );

        // 9.000 TRY faturaya 102 Banka'dan tam tahsilat
        await recordInvoicePayment(
          pool,
          { invoiceId: tryInvBank.invoiceId, amount: 9_000, cashAccountId: tryBank.cashAccountId },
          actorId,
        );

        const jeCountBeforeSync = await pool.query<{ c: number }>(
          `select count(*)::int as c from public.management_journal_entries where status = 'posted'`,
        );
        const syncRes = await rebuildOrSyncManagementLedger(pool, actorId);
        // Tüm faturalar, açılışlar ve banka hareketleri zaten posted olduğu için 0 mükerrer yevmiye oluşur!
        expect(syncRes.createdCount).toBe(0);
        const jeCountAfterSync = await pool.query<{ c: number }>(
          `select count(*)::int as c from public.management_journal_entries where status = 'posted'`,
        );
        expect(jeCountAfterSync.rows[0]!.c).toBe(jeCountBeforeSync.rows[0]!.c);

        // Mizan kontrolü: bütün yevmiye fişleri kuruşu kuruşuna dengede!
        const overview = await loadManagementLedgerOverview(pool);
        expect(overview.totalDebitTry).toBe(overview.totalCreditTry);

        // USD 100 Kasa tahsisini geri al -> fatura paid_amount=0, allocated_amount=0, status='open' ve 100/646 yevmiye storno!
        await reverseAllocation(
          pool,
          { allocationId: usdAllocs[0]!.id, reason: "USD kasa tahsilatı storno testi" },
          actorId,
        );
        const usdInvAfterRev = await pool.query<{ status: string; paid_amount: string; allocated_amount: string }>(
          `select status, paid_amount::text, coalesce(allocated_amount, 0)::text as allocated_amount
             from public.invoices where id = $1::uuid`,
          [usdInv.invoiceId],
        );
        expect(usdInvAfterRev.rows[0]).toEqual({
          status: "open",
          paid_amount: "0.00",
          allocated_amount: "0.00",
        });
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "3) DEC-F04-02 Çoklu Yüzey Paritesi: Yaşlandırma == Cari Yoğunlaşma == CSV İhracı (TRY kuruş birebir, 0 yabancı para sızıntısı) ve FIFO Para Birimi İzolasyonu",
      async () => {
        await wipeDomainState();
        const today = "2026-11-28";

        const p1 = await createCounterparty(
          pool,
          { name: "Parite Alfa Sanayi A.Ş.", partyType: "customer", countryCode: "TR", taxNumber: "6120000008" },
          actorId,
        );
        const p2 = await createCounterparty(
          pool,
          { name: "Parite Beta Lojistik Ltd.", partyType: "customer", countryCode: "TR", taxNumber: "10000000146" },
          actorId,
        );
        const p3 = await createCounterparty(
          pool,
          { name: "Parite Gama Metal A.Ş.", partyType: "customer", countryCode: "TR" },
          actorId,
        );

        const seedDefs: Array<{
          code: string;
          partyCode: "P1" | "P2" | "P3";
          partyId: string;
          issueDate: string;
          dueDate?: string;
          currency: "TRY" | "USD" | "EUR";
          gross: number;
          allocate?: number;
          cancel?: boolean;
        }> = [
          { code: "PAR-TRY-01", partyCode: "P1", partyId: p1.partyId, issueDate: "2026-11-15", dueDate: "2026-12-15", currency: "TRY", gross: 20_000, allocate: 4_000 },
          { code: "PAR-TRY-02", partyCode: "P1", partyId: p1.partyId, issueDate: "2026-11-10", dueDate: "2026-11-24", currency: "TRY", gross: 8_500.45 },
          { code: "PAR-TRY-03", partyCode: "P2", partyId: p2.partyId, issueDate: "2026-10-20", dueDate: "2026-11-10", currency: "TRY", gross: 15_250.55, allocate: 5_250.55 },
          { code: "PAR-TRY-04", partyCode: "P3", partyId: p3.partyId, issueDate: "2026-07-01", dueDate: "2026-08-15", currency: "TRY", gross: 12_000 },
          { code: "PAR-TRY-05", partyCode: "P3", partyId: p3.partyId, issueDate: "2026-11-01", currency: "TRY", gross: 3_249.55 },
          { code: "PAR-USD-01", partyCode: "P1", partyId: p1.partyId, issueDate: "2026-11-05", dueDate: "2026-11-20", currency: "USD", gross: 2_500 },
          { code: "PAR-EUR-01", partyCode: "P2", partyId: p2.partyId, issueDate: "2026-11-08", dueDate: "2026-11-18", currency: "EUR", gross: 1_800 },
          { code: "PAR-CANC-01", partyCode: "P2", partyId: p2.partyId, issueDate: "2026-11-02", dueDate: "2026-11-12", currency: "TRY", gross: 77_000, cancel: true },
        ];

        for (const s of seedDefs) {
          const created = await createInvoice(
            pool,
            {
              direction: "sales",
              invoiceNo: s.code,
              partyId: s.partyId,
              issueDate: s.issueDate,
              dueDate: s.dueDate,
              currency: s.currency,
              lines: [{ description: s.code, quantity: 1, unitPrice: s.gross, taxRate: 0 }],
            },
            actorId,
          );
          await changeInvoiceStatus(pool, { invoiceId: created.invoiceId, status: "open" }, actorId);
          if (s.allocate && s.allocate > 0) {
            await allocateToInvoice(
              pool,
              {
                invoiceId: created.invoiceId,
                sourceTable: "manual",
                amount: s.allocate,
                allocatedOn: "2026-11-20",
                notes: "Kısmi tahsilat parite testi",
              },
              actorId,
            );
          }
          if (s.cancel) {
            await cancelInvoice(pool, { invoiceId: created.invoiceId, reason: "Parite iptal testi" }, actorId);
          }
        }

        const oracle = oraEvaluateReceivablesParity(
          seedDefs.map((s) => ({
            code: s.code,
            partyCode: s.partyCode,
            dueDate: s.dueDate ?? null,
            gross: s.gross,
            allocated: s.allocate ?? 0,
            currency: s.currency,
            status: s.cancel ? "cancelled" : s.allocate ? "partial" : "open",
          })),
          today,
        );

        const [
          recTotals,
          canonicalRec,
          currentAccounts,
          collectionProfiles,
          riskRows,
          csvReport,
          analyticsAgeing,
          analyticsPareto,
          openList,
        ] = await Promise.all([
          loadReceivableTotals(pool, today),
          loadCanonicalReceivablesKpi(pool),
          loadCurrentAccounts(pool, 50),
          loadCollectionProfiles(pool, 50),
          loadReceivableRisk(pool, today, 50),
          exportReceivablesAgingAndConcentrationCsv(pool, today),
          runAgeingDistribution(pool, "sales", today),
          runParetoConcentration(pool, today),
          loadReceivables(pool, 50),
        ]);

        // 1) Yaşlandırma kovaları toplamı == recTotals.totalOpenAmount == BigInt oracle (49.750,00 TRY)
        const recAgeingSumKurus = recTotals.ageing.reduce(
          (acc, b) => acc + oraParseKurus(b.amount),
          BI_ZERO,
        );
        expect(recAgeingSumKurus).toBe(oracle.totalTryKurus);
        expect(oraParseKurus(recTotals.totalOpenAmount)).toBe(oracle.totalTryKurus);
        expect(recTotals.foreignCount).toBe(2);
        for (const b of COLLECTION_BUCKETS) {
          const row = recTotals.ageing.find((x) => x.bucket === b)!;
          expect(row.amount).toBe(oracle.bucketNumbers[b]);
        }

        // 2) Kanonik KPI: TRY = 49.750,00, yabancı para kovaları ayrı (USD 2.500, EUR 1.800)
        expect(oraParseKurus(canonicalRec.tryTotal)).toBe(oracle.totalTryKurus);
        expect(canonicalRec.foreignBuckets).toEqual([
          { currency: "EUR", total: 1_800, count: 1 },
          { currency: "USD", total: 2_500, count: 1 },
        ]);

        // 3) Cari Hesap Kartları & Tahsilat Profilleri toplamları == Yaşlandırma toplamı
        const currentAccountsSumKurus = currentAccounts.reduce(
          (acc, a) => acc + oraParseKurus(a.receivableOpen),
          BI_ZERO,
        );
        const collectionProfilesSumKurus = collectionProfiles.reduce(
          (acc, c) => acc + oraParseKurus(c.openAmount),
          BI_ZERO,
        );
        expect(currentAccountsSumKurus).toBe(oracle.totalTryKurus);
        expect(collectionProfilesSumKurus).toBe(oracle.totalTryKurus);

        // 4) Risk & Yoğunlaşma (loadReceivableRisk): USD/EUR faturalarda TRY concentrationRatio === null!
        const tryRiskRows = riskRows.filter((r) => r.currency === "TRY");
        const fxRiskRows = riskRows.filter((r) => r.currency !== "TRY");
        expect(fxRiskRows).toHaveLength(2);
        for (const fx of fxRiskRows) {
          expect(fx.concentrationRatio).toBeNull();
          expect(fx.currencyConcentrationRatio).toBe(1);
        }
        const tryRiskSumKurus = tryRiskRows.reduce((acc, r) => acc + oraParseKurus(r.openAmount), BI_ZERO);
        expect(tryRiskSumKurus).toBe(oracle.totalTryKurus);

        // 5) CSV İhracı Paritesi (hem exportReceivablesAgingAndConcentrationCsv hem /api/analytics/export rowsToCsv)
        expect(oraParseKurus(csvReport.agingTotalTry)).toBe(oracle.totalTryKurus);
        expect(oraParseKurus(csvReport.concentrationTotalTry)).toBe(oracle.totalTryKurus);
        expect(oraParseKurus(csvReport.csvItemsTotalTry)).toBe(oracle.totalTryKurus);
        expect(parseCsvColumnDecimalSumKurus(csvReport.agingCsv, "amount_try")).toBe(oracle.totalTryKurus);
        expect(parseCsvColumnDecimalSumKurus(csvReport.concentrationCsv, "open_amount_try")).toBe(
          oracle.totalTryKurus,
        );
        expect(parseCsvColumnDecimalSumKurus(csvReport.openReceivablesCsv, "open_amount_try")).toBe(
          oracle.totalTryKurus,
        );

        const analyticsAgeingCsv = rowsToCsv([
          ["bucket", "count", "amount", "share"],
          ...analyticsAgeing.result.rows.map((b) => [
            b.bucketLabel,
            b.count,
            b.amount.toFixed(2),
            b.share,
          ]),
        ]);
        const analyticsParetoCsv = rowsToCsv([
          ["party_id", "party_name", "amount", "share", "cumulative_share"],
          ...analyticsPareto.result.rows.map((r) => [
            r.key,
            r.label,
            r.value.toFixed(2),
            r.share,
            r.cumulativeShare,
          ]),
        ]);
        // analyses.ts#ageingDistribution tarihsiz kalemi (PAR-TRY-05: 3.249,55 TRY) unknownCount=1 olarak ayrı raporlar
        expect(analyticsAgeing.result.unknownCount).toBe(1);
        expect(parseCsvColumnDecimalSumKurus(analyticsAgeingCsv, "amount")).toBe(
          oracle.totalTryKurus - oraParseKurus("3249.55"),
        );
        expect(parseCsvColumnDecimalSumKurus(analyticsParetoCsv, "amount")).toBe(oracle.totalTryKurus);
        expect(openList).toHaveLength(7); // 5 TRY + 1 USD + 1 EUR açık kalem (iptal hariç)

        // 6) FIFO Dağıtım Önerisi döviz filtresi: P1 carisinde hem TRY (16.000 + 8.500,45) hem USD (2.500) var;
        // currency='TRY' ile çağrıldığında USD faturası ASLA öneri bütçesini tüketmez!
        const fifoTry = await proposeAllocation(pool, p1.partyId, "sales", 20_000, "TRY");
        const p1UsdInv = openList.find((i) => i.invoiceNo === "PAR-USD-01")!;
        expect(fifoTry.lines.some((l) => l.invoiceId === p1UsdInv.invoiceId)).toBe(false);
        expect(fifoTry.allocated).toBe(20_000);
        // En eski vadeli PAR-TRY-02 (2026-11-24, 8.500,45 TRY) önce, kalan 11.499,55 TRY PAR-TRY-01'e!
        expect(fifoTry.lines).toHaveLength(2);
        expect(fifoTry.lines[0]!.amount).toBe(8_500.45);
        expect(fifoTry.lines[1]!.amount).toBe(11_499.55);

        const fifoUsd = await proposeAllocation(pool, p1.partyId, "sales", 2_000, "USD");
        expect(fifoUsd.lines).toEqual([{ invoiceId: p1UsdInv.invoiceId, amount: 2_000 }]);
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "4) Ödeme Sözü (promise_to_pay) Yaşam Döngüsü, Kırılan Söz Tespiti + Eskalasyon, Şüpheli Alacak (markBadDebt/clearBadDebt) ve Cari IBAN Maker-Checker / Değişim İzi",
      async () => {
        await wipeDomainState();
        const today = "2026-11-28";

        const cp = await createCounterparty(
          pool,
          {
            name: "Söz Takip Mühendislik A.Ş.",
            partyType: "customer",
            countryCode: "TR",
            taxNumber: "6120000008",
          },
          actorId,
        );

        const inv = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "PTP-2026-001",
            partyId: cp.partyId,
            issueDate: "2026-10-01",
            dueDate: "2026-10-25",
            currency: "TRY",
            lines: [{ description: "Otomasyon Panosu", quantity: 1, unitPrice: 120_000, taxRate: 0.2 }],
          },
          actorId,
        );
        await changeInvoiceStatus(pool, { invoiceId: inv.invoiceId, status: "open" }, actorId);

        // BLANK != ZERO: tutar belirtilmeyen söz (null), sıfır tutarlı söz (0) ve bilinen tutarlı söz (50.000)
        const pPastNullId = await createPromise(
          pool,
          {
            partyId: cp.partyId,
            invoiceId: inv.invoiceId,
            promisedAmount: null,
            currency: "TRY",
            promisedDate: "2026-11-15",
            channel: "phone",
            note: "Tutar belirtmeden ödeme sözü verdi",
          },
          actorId,
        );
        const pTodayDueId = await createPromise(
          pool,
          {
            partyId: cp.partyId,
            promisedAmount: 0,
            currency: "TRY",
            promisedDate: today,
            channel: "email",
            note: "Bugün vadeli söz — gün bitmeden kırılmış sayılamaz",
          },
          actorId,
        );
        const pFutureCancelId = await createPromise(
          pool,
          {
            partyId: cp.partyId,
            promisedAmount: 50_000,
            currency: "TRY",
            promisedDate: "2026-12-05",
            channel: "message",
          },
          actorId,
        );

        const openPromisesBefore = await loadOpenPromises(pool, 20);
        expect(openPromisesBefore.find((p) => p.promiseId === pPastNullId)?.promisedAmount).toBeNull();
        expect(openPromisesBefore.find((p) => p.promiseId === pTodayDueId)?.promisedAmount).toBe(0);

        // Kırılan söz tespiti: 2026-11-15 sözü 'broken' olur ve action_items eskalasyonu üretir; bugünkü söz 'pending' kalır!
        const det1 = await detectBrokenPromises(pool, today, actorId);
        expect(det1.markedBroken).toBe(1);
        expect(det1.actionItemsCreated).toBe(1);

        // İkinci kez çalıştırıldığında idempotenttir (0 yeni kırılma, 0 mükerrer görev)
        const det2 = await detectBrokenPromises(pool, today, actorId);
        expect(det2).toEqual({
          scanned: 0,
          markedBroken: 0,
          actionItemsCreated: 0,
          promiseIds: [],
        });

        const brokenAfterDet = await loadBrokenPromises(pool, 20);
        const openAfterDet = await loadOpenPromises(pool, 20);
        expect(brokenAfterDet).toHaveLength(1);
        expect(openAfterDet).toHaveLength(2);

        // Kırılmış söz gecikmeli tahsilatla 'kept' yapılabilir; ardından tekrar 'pending' yapılamaz (terminal)
        await resolvePromise(pool, { promiseId: pPastNullId, status: "kept", note: "Gecikmeli ödendi" }, actorId);
        await expect(
          resolvePromise(pool, { promiseId: pPastNullId, status: "pending" }, actorId),
        ).rejects.toThrow();

        // İleri tarihli söz 'cancelled' yapılır
        await resolvePromise(
          pool,
          { promiseId: pFutureCancelId, status: "cancelled", note: "Yeni vadeyle değiştirildi" },
          actorId,
        );

        // Şüpheli alacak bayrağı: <10 karakter gerekçe reddedilir; geçerli gerekçe faturayı 'open' tutarak işaretler
        await expect(
          markBadDebt(pool, { invoiceId: inv.invoiceId, reason: "kısa" }, actorId),
        ).rejects.toThrow();

        await markBadDebt(
          pool,
          { invoiceId: inv.invoiceId, reason: "Müşteri konkordato geçici mühlet kararı aldı" },
          actorId,
        );
        const riskFlagged = (await loadReceivableRisk(pool, today, 20)).find(
          (r) => r.invoiceId === inv.invoiceId,
        )!;
        expect(riskFlagged.badDebtFlagged).toBe(true);
        expect(riskFlagged.severity).toBe("kritik");

        await clearBadDebt(
          pool,
          { invoiceId: inv.invoiceId, reason: "Teminat mektubu tahsil edildi" },
          actorId,
        );
        const riskCleared = (await loadReceivableRisk(pool, today, 20)).find(
          (r) => r.invoiceId === inv.invoiceId,
        )!;
        expect(riskCleared.badDebtFlagged).toBe(false);

        // Cari VKN/TCKN güncellemesi + IBAN MOD-97 uyarı & iban_change_events değişmez denetim izi
        await expect(
          updateCounterparty(
            pool,
            {
              partyId: cp.partyId,
              name: "Söz Takip Mühendislik A.Ş.",
              partyType: "customer",
              countryCode: "TR",
              taxNumber: "999",
            },
            actorId,
          ),
        ).rejects.toThrow();

        await updateCounterparty(
          pool,
          {
            partyId: cp.partyId,
            name: "Söz Takip Mühendislik A.Ş.",
            partyType: "customer",
            countryCode: "TR",
            taxNumber: "10000000146",
            creditLimit: 500_000,
          },
          actorId,
        );
        const prof = await loadCounterpartyProfile(pool, cp.partyId);
        expect(prof?.taxNumber).toBe("10000000146");
        expect(prof?.creditLimit).toBe(500_000);

        const validIban = computeSyntheticTurkishIban("00064", "0000000000000334");
        const ibanRes = await addIban(
          pool,
          {
            partyId: cp.partyId,
            iban: validIban,
            bankName: "İş Bankası",
            currency: "TRY",
            isPrimary: true,
          },
          actorId,
        );
        expect(ibanRes.warnings).toEqual([]);
        const ibanHist = await loadIbanHistory(pool, cp.partyId, 10);
        expect(ibanHist[0]?.change_type).toBe("created");
        expect(ibanHist[0]?.after_iban).toBe(validIban);

        const expRows = await loadCounterpartyExposure(pool, { withExposureOnly: false, limit: 20 });
        expect(expRows.find((e) => e.partyId === cp.partyId)?.activeIbanCount).toBe(1);
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "5) Eşzamanlı Çift Tahsis Koruması (SELECT ... FOR UPDATE), Dönem Kilidi (0 SQL Yazımı), 5 Rol RBAC/RLS (42501) ve Çoklu Tüzel Kişilik (CSG-04) İzolasyonu",
      async () => {
        await wipeDomainState();

        const cp = await createCounterparty(
          pool,
          { name: "Kilit ve Eşzamanlılık A.Ş.", partyType: "customer", countryCode: "TR", taxNumber: "6120000008" },
          actorId,
        );

        // A) EŞZAMANLILIK KANITI: 10.000 TRY açık faturaya aynı anda iki adet 8.000 TRY tahsis -> yalnız 1'i başarılı olur!
        const concInv = await createInvoice(
          pool,
          {
            direction: "sales",
            invoiceNo: "CONC-2026-001",
            partyId: cp.partyId,
            issueDate: "2026-11-05",
            dueDate: "2026-11-25",
            currency: "TRY",
            lines: [{ description: "Eşzamanlı Tahsis Test Kalemi", quantity: 1, unitPrice: 10_000, taxRate: 0 }],
          },
          actorId,
        );
        await changeInvoiceStatus(pool, { invoiceId: concInv.invoiceId, status: "open" }, actorId);

        const raceResults = await Promise.allSettled([
          allocateToInvoice(
            pool,
            { invoiceId: concInv.invoiceId, sourceTable: "manual", amount: 8_000, allocatedOn: "2026-11-20" },
            actorId,
          ),
          allocateToInvoice(
            pool,
            { invoiceId: concInv.invoiceId, sourceTable: "manual", amount: 8_000, allocatedOn: "2026-11-20" },
            secondApproverId,
          ),
        ]);
        const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
        const rejected = raceResults.filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        const afterRace = await pool.query<{ status: string; allocated_amount: string }>(
          `select status, allocated_amount::text from public.invoices where id = $1::uuid`,
          [concInv.invoiceId],
        );
        expect(afterRace.rows[0]).toEqual({ status: "partial", allocated_amount: "8000.00" });

        // B) DÖNEM KİLİDİ KANITI: 2026-11 dönemi kilitlendiğinde fatura/tahsis/ters tahsis/iptal 0 yazımla reddedilir!
        const winningAllocId = (fulfilled[0] as PromiseFulfilledResult<{ allocationId: string }>).value.allocationId;
        await lockCashflowPeriod(
          pool,
          { monthId: "2026-11-01" },
          { id: actorId, role: "finance_manager" },
        );

        const snapCounts = async () => {
          const r = await pool.query<{ inv: number; alloc: number; rev_alloc: number }>(
            `select (select count(*)::int from public.invoices) as inv,
                    (select count(*)::int from public.invoice_allocations) as alloc,
                    (select count(*)::int from public.invoice_allocations where reversed_at is not null) as rev_alloc`,
          );
          return r.rows[0]!;
        };
        const beforeLocked = await snapCounts();

        await expect(
          createInvoice(
            pool,
            {
              direction: "sales",
              invoiceNo: "LOCKED-2026-11",
              partyId: cp.partyId,
              issueDate: "2026-11-18",
              currency: "TRY",
              lines: [{ description: "Kilitli Ay Faturası", quantity: 1, unitPrice: 1_000, taxRate: 0 }],
            },
            actorId,
          ),
        ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

        await expect(
          allocateToInvoice(
            pool,
            { invoiceId: concInv.invoiceId, sourceTable: "manual", amount: 1_000, allocatedOn: "2026-11-22" },
            actorId,
          ),
        ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

        await expect(
          reverseAllocation(
            pool,
            { allocationId: winningAllocId, reason: "Kilitli dönemde ters tahsis denemesi" },
            actorId,
          ),
        ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

        await expect(
          cancelInvoice(pool, { invoiceId: concInv.invoiceId, reason: "Kilitli dönemde iptal denemesi" }, actorId),
        ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

        const afterLocked = await snapCounts();
        expect(afterLocked).toEqual(beforeLocked);

        // Dönemi gerekçesiyle yeniden aç -> kalan 2.000 TRY tahsis başarıyla işlenir!
        await reopenCashflowPeriod(
          pool,
          { monthId: "2026-11-01", reason: "F3.3 doğrulama dönem kilidi geri açma testi" },
          { id: actorId, role: "finance_manager" },
        );
        await allocateToInvoice(
          pool,
          { invoiceId: concInv.invoiceId, sourceTable: "manual", amount: 2_000, allocatedOn: "2026-11-22" },
          actorId,
        );
        const afterReopen = await pool.query<{ status: string; allocated_amount: string }>(
          `select status, allocated_amount::text from public.invoices where id = $1::uuid`,
          [concInv.invoiceId],
        );
        expect(afterReopen.rows[0]).toEqual({ status: "paid", allocated_amount: "10000.00" });

        // C) 5 ROL RBAC / RLS (42501) DOĞRULAMASI
        const hqEntityId = (
          await pool.query<{ id: string }>(
            `select id::text as id from public.legal_entities where is_default = true limit 1`,
          )
        ).rows[0]!.id;

        for (const role of APP_ROLES) {
          const pgRole = DB_ROLE[role];
          const client = await pool.connect();
          try {
            await client.query("begin");
            await client.query(`set local role ${pgRole}`);
            await client.query(
              `select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)`,
              [actorId, hqEntityId],
            );

            // Her 5 rol de açık faturayı okuyabilir
            const sel = await client.query<{ c: number }>(
              `select count(*)::int as c from public.invoices where id = $1::uuid`,
              [concInv.invoiceId],
            );
            expect(sel.rows[0]!.c).toBe(1);

            // operational tablo (promise_to_pay) INSERT yetkisi CLASS_MATRIX ile birebir örtüşmeli
            await client.query("savepoint rls_op_ins");
            const expectOpInsert = can(role, "promise_to_pay", "insert");
            let opInserted = false;
            try {
              await client.query(
                `insert into public.promise_to_pay (party_id, promised_amount, promised_date, channel)
                 values ($1::uuid, 500.00, '2099-11-29', 'phone')`,
                [cp.partyId],
              );
              opInserted = true;
            } catch (err) {
              expect((err as { code?: string }).code).toBe("42501");
            }
            await client.query("rollback to savepoint rls_op_ins");
            expect(opInserted, `role=${role} promise_to_pay insert`).toBe(expectOpInsert);

            // reference tablo (parties) INSERT yetkisi CLASS_MATRIX ile birebir örtüşmeli
            await client.query("savepoint rls_ref_ins");
            const expectRefInsert = can(role, "parties", "insert");
            let refInserted = false;
            try {
              await client.query(
                `insert into public.parties (name, normalized_name, party_type)
                 values ($1, $2, 'customer')`,
                [`RLS Probe ${role}`, `rls probe ${role}`],
              );
              refInserted = true;
            } catch (err) {
              expect((err as { code?: string }).code).toBe("42501");
            }
            await client.query("rollback to savepoint rls_ref_ins");
            expect(refInserted, `role=${role} parties insert`).toBe(expectRefInsert);

            await client.query("rollback");
          } finally {
            await client.query("rollback").catch(() => undefined);
            client.release();
          }
        }

        // D) CSG-04 ÇOKLU TÜZEL KİŞİLİK (legal_entity_id) RESTRICTIVE RLS İZOLASYONU
        const subEntityId = (
          await pool.query<{ id: string }>(
            `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
             values ('MAS-SUB-F33', 'MAS İkincil Alacak A.Ş.', '6120000008', 'TRY', false, true)
             on conflict (code) do update set is_active = true
             returning id::text as id`,
          )
        ).rows[0]!.id;

        const subPartyId = (
          await pool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('İkincil Şirket Müşterisi', 'ikincil şirket müşterisi', 'customer')
             returning id::text as id`,
          )
        ).rows[0]!.id;
        const subInvId = (
          await pool.query<{ id: string }>(
            `insert into public.invoices
               (direction, invoice_no, party_id, issue_date, due_date, currency,
                net_amount, tax_amount, gross_amount, status, legal_entity_id)
             values ('sales', 'SUB-F33-INV-01', $1::uuid, '2026-11-10', '2026-11-30', 'TRY',
                     10000, 2000, 12000, 'open', $2::uuid)
             returning id::text as id`,
            [subPartyId, subEntityId],
          )
        ).rows[0]!.id;

        const rlsClient = await pool.connect();
        try {
          await rlsClient.query("begin");
          await rlsClient.query("set local role mas_radar_finance_manager");
          await rlsClient.query(
            `select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)`,
            [actorId, hqEntityId],
          );
          const leakedInv = await rlsClient.query<{ c: number }>(
            `select count(*)::int as c from public.invoices where id = $1::uuid`,
            [subInvId],
          );
          expect(leakedInv.rows[0]!.c).toBe(0);

          await rlsClient.query(
            `select set_config('app.current_legal_entity_id', $1, true)`,
            [subEntityId],
          );
          const visibleInSub = await rlsClient.query<{ c: number }>(
            `select count(*)::int as c from public.invoices where id = $1::uuid`,
            [subInvId],
          );
          expect(visibleInSub.rows[0]!.c).toBe(1);
          await rlsClient.query("rollback");
        } finally {
          await rlsClient.query("rollback").catch(() => undefined);
          rlsClient.release();
        }
      },
      DB_TEST_TIMEOUT_MS,
    );
  },
);
