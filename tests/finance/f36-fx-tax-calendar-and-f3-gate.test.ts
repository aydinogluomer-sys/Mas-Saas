// F3.6 · Döviz, Kur Tarihi, Geçici Değerleme (provisional_fx -> VUK 280 646/656),
// G06 (`BLANK != ZERO` & Kur Eksikliğinde Kapsam Şerhi), G07 (`Europe/Istanbul` Gün Sınırı),
// Resmi Tatil Takvimi (2025–2030) & Yasal Vergi/SGK Vade Motoru (`SOURCE_RULE_VERSION`) VE
// FAZ F3 KAPISI (İş Kitabından 1 Ödeme + 1 Tahsilatın Banka Mutabakatı, Yönetim Defteri,
// Günlük Radar/Takvim ve CFO Raporu Üzerinde Birebir Aynı İş Olayı ve Kuruşla Doğrulanması).
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL doğrulamaları
//   `assertDisposableTargetDb` koruması altında yalnız harcanabilir (`mas_radar_f36_verify`)
//   hedef veritabanında çalışır. Kaynak dosyada sıfır literal 26 haneli TR IBAN bulunur.

import { Pool, type PoolClient } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import FinancialCalendarPage from "@/app/(dashboard)/finance/calendar/page";
import * as fxActions from "@/app/(dashboard)/finance/fx/actions";
import FxPage from "@/app/(dashboard)/finance/fx/page";
import { decideApproval, loadApprovalQueue } from "@/lib/approvals/engine";
import * as authMod from "@/lib/auth";
import { APP_ROLES, DB_ROLE, can, type AppRole } from "@/lib/authz/matrix";
import * as routeGuardMod from "@/lib/authz/route-guard";
import {
  importBankStatement,
  loadReconciliationSummary,
  manualMatchBankTransaction,
  reconcileBankAccount,
} from "@/lib/bank/engine";
import * as briefingEngineMod from "@/lib/briefing/engine";
import {
  RELIGIOUS_HOLIDAYS_2025_2030,
  TR_HOLIDAYS_SOURCE_RULE_VERSION,
  TR_HOLIDAY_STATUTORY_BASIS,
  getTurkishHoliday,
  isTurkishHoliday,
  listTurkishHolidaysForYear,
  nextTurkishBusinessDay,
} from "@/lib/calendar/tr-holidays";
import {
  SOURCE_RULE_VERSION,
  TR_STATUTORY_RULE_CITATIONS,
  TR_TAX_CALENDAR_METADATA,
  VUK_18_DEADLINE_RULE_CITATION,
  generateTrStatutoryObligations,
  generateTrStatutoryObligationsForYear,
} from "@/lib/calendar/tr-tax-calendar";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  lockCashflowPeriod,
  reopenCashflowPeriod,
} from "@/lib/cashflow/period-lock";
import { addIban, createCounterparty } from "@/lib/counterparties/engine";
import * as dbMod from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
import {
  consolidateCurrencyAmounts,
  loadExposureMatrixWorkspace,
  loadLatestTryFxRateMap,
} from "@/lib/financing/fx-consolidation";
import * as fxOpsMod from "@/lib/financing/fx-ops";
import * as fxEngineMod from "@/lib/fx/engine";
import { mockRateProvider } from "@/lib/fx/provider";
import { revalue, stressTable, worstCaseDelta } from "@/lib/fx/rules";
import { confirmImport, previewImport } from "@/lib/importers/v2/service";
import { changeInvoiceStatus, createInvoice } from "@/lib/invoices/engine";
import {
  loadManagementLedgerOverview,
  postJournalEntryWithClient,
  rebuildOrSyncManagementLedger,
  reverseManagementEntry,
} from "@/lib/ledger/posting-engine";
import { loadCanonicalReceivablesKpi } from "@/lib/metrics/canonical-kpis";
import { exportPaymentRun } from "@/lib/payments/bank-export";
import {
  approvePaymentRun,
  createPaymentRun,
  submitPaymentRunForApproval,
} from "@/lib/payments/payment-runs";
import { ensureWindow } from "@/lib/radar/engine";
import { loadPaymentDashboard } from "@/lib/radar/queries";
import {
  allocateBankTransaction,
  loadCurrentAccountLedger,
  loadReceivableTotals,
} from "@/lib/receivables/engine";
import { generateBoardPackage, generateDaily, loadReport } from "@/lib/reports/engine";
import { assertISODateString, istanbulDateISO } from "@/lib/time/istanbul";
import {
  loadPositionSummary,
  loadUnknownOpeningAccountCount,
  upsertCashOrBankAccountWithOpeningBalance,
} from "@/lib/treasury/engine";
import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  GOLDEN_CUTOFF_DATE_ISTANBUL,
  SYNTHETIC_IBANS,
  buildGoldenV2WorkbookBuffer,
  computeSyntheticTurkishIban,
} from "../fixtures/pr-golden/generator";
import { ORACLE_TCMB_RATES_COMPLETE } from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ, KUR DEĞERLEME VE TAKVİM ORACLE'I (Plan §3 — SIFIR `src/lib/**` BAĞIMLILIĞI)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10_000);
const BI_RATE_SCALE = BigInt("10000000000"); // 10^10

function oraParseKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}00`.slice(0, 2);
  const mag = BigInt(whole) * BI_100 + BigInt(frac);
  return neg ? -mag : mag;
}

function oraKurusToNumber(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function oraParseRateScaled10(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toString() : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}0000000000`.slice(0, 10);
  const mag = BigInt(whole) * BI_RATE_SCALE + BigInt(frac);
  return neg ? -mag : mag;
}

function oraDivRoundHalfUp(num: bigint, den: bigint): bigint {
  if (den <= BI_0) throw new Error("Oracle zero/negative denominator");
  const sign = num < BI_0 ? -BI_1 : BI_1;
  const absNum = num < BI_0 ? -num : num;
  return sign * ((absNum * BI_2 + den) / (den * BI_2));
}

function oraFxToTryKurus(amountNative: string | number, rateTry: string | number | null): bigint | null {
  if (rateTry === null) return null;
  const amtK = oraParseKurus(amountNative);
  const rateS10 = oraParseRateScaled10(rateTry);
  if (rateS10 <= BI_0) return null;
  return oraDivRoundHalfUp(amtK * rateS10, BI_RATE_SCALE);
}

function oraShockPctKurus(tryKurus: bigint | null, pctBps: bigint): bigint | null {
  if (tryKurus === null) return null;
  return oraDivRoundHalfUp(tryKurus * pctBps, BI_10000);
}

function oraIstanbulDateFromUtcIso(utcIso: string): string {
  const ms = Date.parse(utcIso);
  if (Number.isNaN(ms)) throw new Error(`Invalid UTC ISO: ${utcIso}`);
  // Turkey permanent UTC+3 since 2016
  return new Date(ms + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

const ORA_FIXED_FULL_HOLIDAYS = new Set([
  "01-01",
  "04-23",
  "05-01",
  "05-19",
  "07-15",
  "08-30",
  "10-28",
  "10-29",
]);

const ORA_RELIGIOUS_CLOSED_DATES = new Set([
  // 2025
  "2025-03-29", "2025-03-30", "2025-03-31", "2025-04-01",
  "2025-06-05", "2025-06-06", "2025-06-07", "2025-06-08", "2025-06-09",
  // 2026
  "2026-03-19", "2026-03-20", "2026-03-21", "2026-03-22",
  "2026-05-26", "2026-05-27", "2026-05-28", "2026-05-29", "2026-05-30",
  // 2027
  "2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11",
  "2027-05-15", "2027-05-16", "2027-05-17", "2027-05-18", "2027-05-19",
  // 2028
  "2028-02-25", "2028-02-26", "2028-02-27", "2028-02-28",
  "2028-05-04", "2028-05-05", "2028-05-06", "2028-05-07", "2028-05-08",
]);

function oraRollForwardVuk18(nominalIso: string): string {
  let cursor = nominalIso;
  for (let step = 0; step < 20; step += 1) {
    const d = new Date(`${cursor}T00:00:00Z`);
    const dow = d.getUTCDay();
    const mmdd = cursor.slice(5, 10);
    const isClosed =
      dow === 0 ||
      dow === 6 ||
      ORA_FIXED_FULL_HOLIDAYS.has(mmdd) ||
      ORA_RELIGIOUS_CLOSED_DATES.has(cursor);
    if (!isClosed) return cursor;
    d.setUTCDate(d.getUTCDate() + 1);
    cursor = d.toISOString().slice(0, 10);
  }
  throw new Error(`Oracle VUK 18 guard exceeded for ${nominalIso}`);
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) HARCANABİLİR VERİTABANI MUHAFIZI
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const REQUIRE_DB = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";
const rawDbUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const targetDbName = rawDbUrl ? databaseNameFromUrl(rawDbUrl) : "";
const CAN_RUN_DB = Boolean(rawDbUrl) && isDisposableDatabaseName(targetDbName);

if (REQUIRE_DB && !CAN_RUN_DB) {
  throw new Error(
    `MAS_REQUIRE_DISPOSABLE_DB_TEST=1 aktif ancak geçerli bir harcanabilir DB URL'si verilmedi (bulunan: '${targetDbName || "boş"}').`,
  );
}

const describeDb = CAN_RUN_DB ? describe : describe.skip;

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) BÖLÜM A — SAF DETERMİNİSTİK MOTOR, VERGİ/TATİL KURALLARI, G06/G07 & SSR ARAYÜZ SÖZLEŞMELERİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F3.6 · Bölüm A: G07 İstanbul Gün Sınırı, 2025–2030 Resmi Tatil & VUK Md. 18 Vergi Takvimi, G06 (BLANK != ZERO) ve RBAC Arayüz Kontrolleri", () => {
  it("A.1 · G07 Europe/Istanbul (UTC+3) gece yarısı gün/dönem sınırı ve takvimsel tarih doğrulaması", () => {
    const decLastSec = new Date("2026-12-31T20:59:59Z"); // 2026-12-31 23:59:59 TRT
    const janFirstSec = new Date("2026-12-31T21:00:01Z"); // 2027-01-01 00:00:01 TRT
    expect(istanbulDateISO(decLastSec)).toBe("2026-12-31");
    expect(istanbulDateISO(decLastSec)).toBe(oraIstanbulDateFromUtcIso("2026-12-31T20:59:59Z"));
    expect(istanbulDateISO(janFirstSec)).toBe("2027-01-01");
    expect(istanbulDateISO(janFirstSec)).toBe(oraIstanbulDateFromUtcIso("2026-12-31T21:00:01Z"));

    // Şubat 28 (artık olmayan 2026) vs Şubat 29 (artık yıl 2028) gece yarısı sınırı
    expect(istanbulDateISO(new Date("2026-02-28T20:59:59Z"))).toBe("2026-02-28");
    expect(istanbulDateISO(new Date("2026-02-28T21:00:00Z"))).toBe("2026-03-01");
    expect(istanbulDateISO(new Date("2028-02-28T21:00:00Z"))).toBe("2028-02-29");
    expect(istanbulDateISO(new Date("2028-02-29T21:00:00Z"))).toBe("2028-03-01");

    // Takvimsel olarak var olmayan tarihler reddedilir
    expect(() => assertISODateString("2026-02-29")).toThrow();
    expect(() => assertISODateString("2026-04-31")).toThrow();
    expect(() => nextTurkishBusinessDay("2026-02-29")).toThrow();
    expect(() => generateTrStatutoryObligations("2026-02-29", "2026-03-31")).toThrow();
    expect(getTurkishHoliday("2026-02-29")).toBeNull();
    expect(() => assertISODateString("2028-02-29")).not.toThrow();
  });

  it("A.2 · SOURCE_RULE_VERSION yasal kaynak referansları, 2025–2030 resmi/dini tatil kapsamı, yıl sonu ve artık yıl VUK Md. 18 kaydırmaları", () => {
    expect(SOURCE_RULE_VERSION).toBe("TR-GIB-SGK-2026.2");
    expect(TR_HOLIDAYS_SOURCE_RULE_VERSION).toBe("TR-2429-DIYANET-2025-2030.1");
    expect(TR_HOLIDAY_STATUTORY_BASIS.nationalHolidaysLaw).toContain("2429");
    expect(VUK_18_DEADLINE_RULE_CITATION).toContain("213 sayılı Vergi Usul Kanunu Md. 18");
    expect(TR_TAX_CALENDAR_METADATA.abolishedObligationsExcluded[0]).toContain("565");

    // Tüm zorunlu vergi/SGK kodlarının yasal dayanakları kayıtlıdır
    for (const code of [
      "KDV_2",
      "MPHB",
      "DAMGA_VERGISI",
      "KDV_1",
      "SGK_4A",
      "KURUMLAR_GECICI_VERGI",
      "KURUMLAR_VERGISI_YILLIK",
      "MTV_TAKSIT_1",
      "MTV_TAKSIT_2",
    ] as const) {
      expect(TR_STATUTORY_RULE_CITATIONS[code].legalBasis.length).toBeGreaterThan(15);
    }

    // 2025, 2026, 2027, 2028 yıllarının tamamında ulusal + dini tatiller tam kapsamlıdır (>= 15 gün/yıl)
    for (const yr of [2025, 2026, 2027, 2028, 2029, 2030]) {
      const list = listTurkishHolidaysForYear(yr);
      expect(list.length).toBeGreaterThanOrEqual(15);
      expect(isTurkishHoliday(`${yr}-01-01`)).toBe(true);
      expect(isTurkishHoliday(`${yr}-04-23`)).toBe(true);
      expect(isTurkishHoliday(`${yr}-05-01`)).toBe(true);
      expect(isTurkishHoliday(`${yr}-05-19`)).toBe(true);
      expect(isTurkishHoliday(`${yr}-07-15`)).toBe(true);
      expect(isTurkishHoliday(`${yr}-08-30`)).toBe(true);
      expect(getTurkishHoliday(`${yr}-10-28`)?.halfDay).toBe(true);
      expect(isTurkishHoliday(`${yr}-10-29`)).toBe(true);
    }
    expect(RELIGIOUS_HOLIDAYS_2025_2030.some((h) => h.isoDate === "2025-03-30")).toBe(true);
    expect(RELIGIOUS_HOLIDAYS_2025_2030.some((h) => h.isoDate === "2025-06-06")).toBe(true);

    // Yıl sonu & Yılbaşı zinciri: 2026-12-31 (Perşembe iş günü) vs 2027-01-01 (Cuma Yılbaşı + Cts/Paz -> 2027-01-04 Pazartesi)
    expect(nextTurkishBusinessDay("2026-12-31").effectiveDate).toBe("2026-12-31");
    const newYear2027 = nextTurkishBusinessDay("2027-01-01");
    expect(newYear2027.effectiveDate).toBe("2027-01-04");
    expect(newYear2027.effectiveDate).toBe(oraRollForwardVuk18("2027-01-01"));
    expect(newYear2027.reason).toContain("Yılbaşı");

    // Cuma resmi tatil -> Pazartesi: 2026-05-01 (1 Mayıs Cuma) -> 2026-05-04 Pazartesi
    expect(nextTurkishBusinessDay("2026-05-01").effectiveDate).toBe("2026-05-04");
    expect(nextTurkishBusinessDay("2026-05-01").effectiveDate).toBe(oraRollForwardVuk18("2026-05-01"));

    // 2025 Ramazan Bayramı ay sonu SGK_4A çakışması: Şubat 2025 SGK_4A nominal 2025-03-31 (Bayram 2. Gün) -> 2025-04-02 Çarşamba!
    const y2025 = generateTrStatutoryObligations("2025-03-01", "2025-06-30");
    const feb2025Sgk = y2025.find((x) => x.code === "SGK_4A" && x.taxPeriod === "2025-02")!;
    expect(feb2025Sgk.statutoryNominalDate).toBe("2025-03-31");
    expect(feb2025Sgk.effectiveDueDate).toBe("2025-04-02");
    expect(feb2025Sgk.effectiveDueDate).toBe(oraRollForwardVuk18("2025-03-31"));
    expect(feb2025Sgk.sourceRuleVersion).toBe(SOURCE_RULE_VERSION);

    // Artık yıl 2028 vs 2026 Şubat ay sonu (SGK_4A Ocak dönemi):
    //   Ocak 2026 SGK_4A -> nominal 2026-02-28 (Cumartesi) -> 2026-03-02 (Pazartesi)
    //   Ocak 2028 SGK_4A -> nominal 2028-02-29 (Salı, Ramazan Bayramı 28 Şubat Pazartesi biter!) -> 2028-02-29
    //   2028-02-25 (Ramazan Bayramı Arifesi Cuma) -> 26-28 Şubat Bayram -> 2028-02-29 (Salı artık gün!)
    const jan2026Obs = generateTrStatutoryObligations("2026-02-20", "2026-03-10");
    const jan2026Sgk = jan2026Obs.find((x) => x.code === "SGK_4A" && x.taxPeriod === "2026-01")!;
    expect(jan2026Sgk.statutoryNominalDate).toBe("2026-02-28");
    expect(jan2026Sgk.effectiveDueDate).toBe("2026-03-02");

    const jan2028Obs = generateTrStatutoryObligations("2028-02-20", "2028-03-10");
    const jan2028Sgk = jan2028Obs.find((x) => x.code === "SGK_4A" && x.taxPeriod === "2028-01")!;
    const jan2028Kdv2 = jan2028Obs.find((x) => x.code === "KDV_2" && x.taxPeriod === "2028-01")!;
    expect(jan2028Sgk.statutoryNominalDate).toBe("2028-02-29");
    expect(jan2028Sgk.effectiveDueDate).toBe("2028-02-29");
    // 2028-02-25 Cuma Ramazan Bayramı Arifesi -> Salı 2028-02-29!
    expect(jan2028Kdv2.statutoryNominalDate).toBe("2028-02-25");
    expect(jan2028Kdv2.effectiveDueDate).toBe("2028-02-29");
    expect(jan2028Kdv2.effectiveDueDate).toBe(oraRollForwardVuk18("2028-02-25"));

    // 30 / 31 gün çeken ay sonu farkları + Damga Vergisi + Kaldırılan Form Ba/Bs yasağı
    const full2026 = generateTrStatutoryObligationsForYear(2026);
    expect(full2026.some((x) => x.code === "DAMGA_VERGISI")).toBe(true);
    expect(full2026.some((x) => /\bba\b|\bbs\b|ba\/bs|form ba|form bs/i.test(`${x.code} ${x.label}`))).toBe(false);
    const mar2026Sgk = full2026.find((x) => x.code === "SGK_4A" && x.taxPeriod === "2026-03")!;
    const apr2026Sgk = full2026.find((x) => x.code === "SGK_4A" && x.taxPeriod === "2026-04")!;
    expect(mar2026Sgk.statutoryNominalDate).toBe("2026-04-30"); // 30 gün çeken Nisan
    expect(apr2026Sgk.statutoryNominalDate).toBe("2026-05-31"); // 31 gün çeken Mayıs (Pazar -> 2026-06-01)
    expect(apr2026Sgk.effectiveDueDate).toBe("2026-06-01");
  });

  it("A.3 · Ek B G06 & BLANK != ZERO: FX konsolidasyonu, /finance/fx ve /finance/calendar SSR render, 5-rol RBAC ve manifest buton etiketleri", async () => {
    // 1) G06 saf konsolidasyon: 100 USD + 200 TRY -> USD=30 iken 3.200 TRY; kur yokken 200 TRY ve 100 USD ayrı, birleşik kapsam eksik (null)
    const rateMapWithUsd = new Map([
      ["TRY", { currency: "TRY", rate: 1, rateDate: "2026-11-28", source: "parity" }],
      ["USD", { currency: "USD", rate: 30, rateDate: "2026-11-28", source: "tcmb" }],
    ]);
    const g06Rated = consolidateCurrencyAmounts(
      [
        { amount: 200, currency: "TRY" },
        { amount: 100, currency: "USD" },
      ],
      rateMapWithUsd,
    );
    const oraG06RatedKurus = oraParseKurus(200) + oraFxToTryKurus(100, "30.0000")!;
    expect(g06Rated.consolidatedTry).toBe(oraKurusToNumber(oraG06RatedKurus));
    expect(g06Rated.consolidatedTry).toBe(3200);
    expect(g06Rated.consolidatedTryComplete).toBe(3200);
    expect(g06Rated.missingFxCurrencies).toEqual([]);

    const rateMapEmpty = new Map([
      ["TRY", { currency: "TRY", rate: 1, rateDate: "2026-11-28", source: "parity" }],
    ]);
    const g06Unrated = consolidateCurrencyAmounts(
      [
        { amount: 200, currency: "TRY" },
        { amount: 100, currency: "USD" },
      ],
      rateMapEmpty,
    );
    expect(g06Unrated.consolidatedTry).toBe(200); // Yalnız bilinen TRY kısmı (asla 200+100=300 değil!)
    expect(g06Unrated.consolidatedTryComplete).toBeNull(); // Birleşik toplamın kapsamı eksik!
    expect(g06Unrated.missingFxCurrencies).toEqual(["USD"]);
    expect(g06Unrated.byCurrency).toEqual([
      { currency: "TRY", nativeAmount: 200, itemCount: 1, fxRate: 1, rateDate: null, tryEquivalent: 200 },
      { currency: "USD", nativeAmount: 100, itemCount: 1, fxRate: null, rateDate: null, tryEquivalent: null },
    ]);

    // Stres bantları & ters yönlü zarar (revalue + stressTable + worstCaseDelta) BigInt oracle paritesi
    const revShortEur = revalue({ currency: "EUR", amount: -500, entryRate: "33.0000", currentRate: "34.5000" });
    expect(revShortEur.unrealizedGainLoss).toBe(-750);
    expect(worstCaseDelta(-500, "34.5000", 20)).toBe(-3450);
    expect(stressTable(100, "30.0000").map((b) => b.band)).toEqual([5, 10, 20]);

    // 2) /finance/fx SSR: Tüm dövizler kursuzken totalNetPositionTry & shock20TotalTry = null -> "—" render eder (ASLA 0 TL değil!)
    const guardSpy = vi.spyOn(routeGuardMod, "requireRouteAccess").mockResolvedValue(null);
    const getPoolSpy = vi.spyOn(dbMod, "getPool").mockReturnValue({
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    } as unknown as Pool);
    const userSpy = vi.spyOn(authMod, "getRequestUser");
    const wsSpy = vi.spyOn(fxOpsMod, "loadLiveFxExposureWorkspace");
    const sumSpy = vi.spyOn(fxEngineMod, "loadExposureSummary");
    const ratesSpy = vi.spyOn(fxEngineMod, "loadLatestRates");
    const calSpy = vi.spyOn(briefingEngineMod, "loadCalendar");
    const calDailySpy = vi.spyOn(briefingEngineMod, "loadCalendarDaily");

    try {
      wsSpy.mockResolvedValue({
        asOfDate: "2026-11-28",
        liveRows: [
          {
            currency: "GBP",
            totalAssetsNative: 250,
            totalLiabilitiesNative: 0,
            netPositionNative: 250,
            cashBankNative: 0,
            receivablesNative: 0,
            checksReceivableNative: 0,
            payablesNative: 0,
            checksPayableNative: 0,
            loanDebtNative: 0,
            hedgeNative: 250,
            spotRateToTry: null,
            rateDate: null,
            netPositionTry: null,
          },
          {
            currency: "USD",
            totalAssetsNative: 100,
            totalLiabilitiesNative: 0,
            netPositionNative: 100,
            cashBankNative: 100,
            receivablesNative: 0,
            checksReceivableNative: 0,
            payablesNative: 0,
            checksPayableNative: 0,
            loanDebtNative: 0,
            hedgeNative: 0,
            spotRateToTry: null,
            rateDate: null,
            netPositionTry: null,
          },
        ],
        totalNetPositionTry: null,
        shock20TotalTry: null,
        missingRateCurrencies: ["GBP", "USD"],
        hedgePositions: [
          {
            id: "11111111-2222-4333-8444-555555555555",
            currency: "GBP",
            amount: 250,
            positionKind: "forward",
            asOfDate: "2026-11-28",
            entryRate: null,
            counterpartyName: "UK PRECISION LTD",
            sourceNote: "FX-GBP-MISSING-RATE",
            isActive: true,
            spotRate: null,
            unrealizedPnlTry: null,
          },
        ],
        provisionalJournalCount: 2,
        recentRevaluations: [],
        bankCounterparties: [{ id: "22222222-3333-4444-8555-666666666666", name: "Vakıfbank" }],
      });
      sumSpy.mockResolvedValue([]);
      ratesSpy.mockResolvedValue([]);

      // Salt okunur roller (viewer, finance_approver): 0 form + "—" KPI + "Kapsam eksik: GBP, USD kuru bekleniyor"
      for (const roRole of ["viewer", "finance_approver"] as const) {
        userSpy.mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000010",
          username: roRole,
          displayName: roRole,
          role: roRole,
        });
        const htmlRo = renderToStaticMarkup(await FxPage({ searchParams: Promise.resolve({}) }));
        expect(htmlRo).not.toContain("<form");
        expect(htmlRo).not.toContain("0 TL");
        expect(htmlRo).not.toContain("0,00 ₺");
        expect(htmlRo).toContain("—");
        expect(htmlRo).toContain("Kapsam eksik: GBP, USD kuru bekleniyor");
        expect(htmlRo).toContain("2 kur eksikliği");
      }

      // Kısmi kurlu (USD=30, GBP kursuz) + yazma yetkili roller (finance_operator, finance_manager, admin)
      wsSpy.mockResolvedValueOnce({
        asOfDate: "2026-11-28",
        liveRows: [
          {
            currency: "GBP",
            totalAssetsNative: 250,
            totalLiabilitiesNative: 0,
            netPositionNative: 250,
            cashBankNative: 0,
            receivablesNative: 0,
            checksReceivableNative: 0,
            payablesNative: 0,
            checksPayableNative: 0,
            loanDebtNative: 0,
            hedgeNative: 250,
            spotRateToTry: null,
            rateDate: null,
            netPositionTry: null,
          },
          {
            currency: "USD",
            totalAssetsNative: 100,
            totalLiabilitiesNative: 0,
            netPositionNative: 100,
            cashBankNative: 100,
            receivablesNative: 0,
            checksReceivableNative: 0,
            payablesNative: 0,
            checksPayableNative: 0,
            loanDebtNative: 0,
            hedgeNative: 0,
            spotRateToTry: 30,
            rateDate: "2026-11-28",
            netPositionTry: 3000,
          },
        ],
        totalNetPositionTry: 3000,
        shock20TotalTry: 600,
        missingRateCurrencies: ["GBP"],
        hedgePositions: [
          {
            id: "11111111-2222-4333-8444-555555555555",
            currency: "GBP",
            amount: 250,
            positionKind: "forward",
            asOfDate: "2026-11-28",
            entryRate: null,
            counterpartyName: "UK PRECISION LTD",
            sourceNote: "FX-GBP-MISSING-RATE",
            isActive: true,
            spotRate: null,
            unrealizedPnlTry: null,
          },
        ],
        provisionalJournalCount: 0,
        recentRevaluations: [],
        bankCounterparties: [],
      });

      for (const wrRole of ["finance_operator", "finance_manager", "admin"] as const) {
        userSpy.mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000020",
          username: wrRole,
          displayName: wrRole,
          role: wrRole,
        });
        const htmlWr = renderToStaticMarkup(await FxPage({ searchParams: Promise.resolve({}) }));
        expect(htmlWr).toContain(">Hedge kontratı ekle</button>");
        expect(htmlWr).toContain(">Kapat</button>");
        expect(htmlWr).toContain(">VUK 280 Kur Değerleme Fişi Üret</button>");
        expect(htmlWr).toContain(">Kuru kaydet</button>");
        if (wrRole === "finance_operator") {
          expect(htmlWr).toContain("3.000 TL");
          expect(htmlWr).toContain("600 TL");
          expect(htmlWr).toContain("Kapsam eksik: GBP kuru bekleniyor");
        }
      }

      // Server action RBAC kapısı: viewer ve finance_approver recordRateAction / createFxPositionAction / runPeriodEndVuk280RevaluationAction çağırırsa FORBIDDEN alır
      for (const deniedRole of ["viewer", "finance_approver"] as const) {
        userSpy.mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000030",
          username: deniedRole,
          displayName: deniedRole,
          role: deniedRole,
        });
        const reqSpy = vi
          .spyOn(authMod, "requireActionPermission")
          .mockImplementation(async (table, op) => {
            if (!can(deniedRole, table, op)) {
              throw new DomainError("FORBIDDEN", "Yetki yok.");
            }
            return {
              id: "00000000-0000-4000-8000-000000000030",
              username: deniedRole,
              displayName: deniedRole,
              role: deniedRole,
            };
          });
        try {
          const fd = new FormData();
          fd.set("baseCurrency", "USD");
          fd.set("rateDate", "2026-11-28");
          fd.set("rate", "30.0000");
          fd.set("source", "manual");
          await expect(fxActions.recordRateAction(fd)).rejects.toThrow();
        } finally {
          reqSpy.mockRestore();
        }
      }

      // 3) /finance/calendar SSR: sumDecimal kuruş hassasiyeti (float 0.1 + 0.2 = 0.30000000000000004 tuzağı yok!),
      //    yabancı para günlerinin TRY KPI'ına 1:1 karışmaması ve SOURCE_RULE_VERSION gösterimi
      calSpy.mockResolvedValue([
        {
          sourceKind: "payment_instance",
          sourceId: "pi-1",
          eventDate: "2026-12-10",
          label: "Tedarikçi TL Ödemesi",
          categoryName: "Hammadde",
          counterpartyName: "TEDARİKÇİ ÇELİK A.Ş.",
          amountSigned: -10000.1,
          currency: "TRY",
          status: "unpaid",
          certainty: "contracted",
        },
        {
          sourceKind: "invoice",
          sourceId: "inv-usd-1",
          eventDate: "2026-12-12",
          label: "USD İhracat Alacağı",
          categoryName: "Satış",
          counterpartyName: "EURO CNC EXPORT AG",
          amountSigned: 5000,
          currency: "USD",
          status: "open",
          certainty: "contracted",
        },
      ]);
      // 300 adet -0.07 satırı float'ta -20.999999999999964 üretirken sumDecimal tam -21.00 üretir;
      // ayrıca +1000.00 USD satırı TRY sözleşmeli net akışa ASLA katılmaz!
      const manyTryDays = Array.from({ length: 300 }, (_, idx) => ({
        eventDate: `2026-12-${String((idx % 28) + 1).padStart(2, "0")}`,
        currency: "TRY",
        eventCount: 1,
        netContracted: -100.07,
        netExpected: 50.07,
        inflowContracted: 0,
        outflowContracted: 100.07,
        renewalCount: 0,
      }));
      calDailySpy.mockResolvedValue([
        ...manyTryDays,
        {
          eventDate: "2026-12-12",
          currency: "USD",
          eventCount: 1,
          netContracted: 5000,
          netExpected: 0,
          inflowContracted: 5000,
          outflowContracted: 0,
          renewalCount: 0,
        },
      ]);

      const calHtml = renderToStaticMarkup(
        await FinancialCalendarPage({ searchParams: Promise.resolve({ days: "30" }) }),
      );
      // 300 * -100.07 = -30.021,00 TRY -> KeyStat fmtTL(-30021) = "<span>-30.021</span> ... TL";
      // 300 * 50.07 = 15.021,00 TRY -> "<span>15.021</span> ... TL" (USD +5.000 karışsaydı -25.021 olurdu!)
      expect(calHtml).toContain("<span>-30.021</span>");
      expect(calHtml).toContain("<span>15.021</span>");
      expect(calHtml).toContain("1 dövizli gün satırı kendi para biriminde listelenir");
      expect(calHtml).toContain(`Kural sürümü: ${SOURCE_RULE_VERSION}`);
      expect(calHtml).toContain(">30g<");
      expect(calHtml).toContain(">60g<");
      expect(calHtml).toContain(">90g<");
    } finally {
      guardSpy.mockRestore();
      getPoolSpy.mockRestore();
      userSpy.mockRestore();
      wsSpy.mockRestore();
      sumSpy.mockRestore();
      ratesSpy.mockRestore();
      calSpy.mockRestore();
      calDailySpy.mockRestore();
    }
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 4) BÖLÜM B — CANLI HARCANABİLİR POSTGRESQL 16 (`mas_radar_f36_verify`) DOĞRULAMA SÜİTİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describeDb("F3.6 & Faz F3 Kapısı · Bölüm B: Canlı PG16 Döviz Kovaları, VUK 280, G06/G07, Dönem Kilidi, RLS ve Uçtan Uca Ödeme + Tahsilat Faz Kapısı", () => {
  let pool: Pool;
  let adminUserId = "";
  let managerUserId = "";
  let approverUserId = "";
  let operatorUserId = "";
  let viewerUserId = "";
  let hqEntityId = "";
  let subEntityId = "";

  const RESET_TABLES = [
    "payment_run_items",
    "payment_runs",
    "bank_transaction_match_candidates",
    "invoice_allocations",
    "promise_to_pay",
    "check_events",
    "checks",
    "check_bordros",
    "loan_installments",
    "loans",
    "facility_interest_accruals",
    "facility_movements",
    "letter_of_guarantees",
    "collateral_records",
    "covenant_records",
    "credit_facilities",
    "payment_instances",
    "payments",
    "invoice_lines",
    "invoices",
    "bank_transactions",
    "bank_accounts",
    "cash_accounts",
    "cashflow_lines",
    "cashflow_months",
    "accounting_periods",
    "budget_lines",
    "budgets",
    "orders",
    "products",
    "projects",
    "fx_positions",
    "fx_rate_snapshots",
    "profitability_snapshots",
    "part_profitability_runs",
    "operation_rates",
    "machine_rates",
    "capacity_models",
    "production_parts",
    "cost_staging_items",
    "cost_model_items",
    "cost_models",
    "machine_roi_snapshots",
    "machine_assets",
    "approvals",
    "reports",
    "control_alerts",
    "mapping_reviews",
    "import_external_keys",
    "import_rows",
    "source_sheets",
    "source_workbooks",
  ];

  async function wipeDomainTables(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        `update public.cash_accounts set opening_journal_entry_id = null where opening_journal_entry_id is not null`,
      );
      const allToClear = [
        "management_journal_lines",
        "management_journal_entries",
        ...RESET_TABLES,
        "iban_change_events",
        "ibans",
        "counterparty_profiles",
        "parties",
      ];
      for (const tbl of allToClear) {
        const reg = await client.query<{ ok: boolean }>(
          `select to_regclass($1) is not null as ok`,
          [`public.${tbl}`],
        );
        if (reg.rows[0]?.ok) {
          await client.query(`delete from public.${tbl}`);
        }
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async function withRoleSession<T>(
    role: AppRole,
    userId: string,
    entityId: string | null,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`select set_config('app.user_id', $1, true)`, [userId]);
      await client.query(`select set_config('app.user_role', $1, true)`, [role]);
      await client.query(
        `select set_config('app.current_legal_entity_id', $1, true)`,
        [entityId ?? ""],
      );
      await client.query(`set local role ${DB_ROLE[role]}`);
      const out = await fn(client);
      await client.query("commit");
      return out;
    } catch (e) {
      await client.query("rollback").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const target = assertDisposableTargetDb(undefined, "F3.6 & F3 Gate verification suite");
    pool = new Pool({ connectionString: target.url, max: 6 });

    const dbCheck = await pool.query<{ d: string }>("select current_database() as d");
    expect(isDisposableDatabaseName(dbCheck.rows[0]!.d)).toBe(true);

    const entRes = await pool.query<{ id: string }>(
      `select id::text as id from public.legal_entities where is_default = true limit 1`,
    );
    hqEntityId = entRes.rows[0]!.id;

    const subVkn = "9876543210";
    const subRes = await pool.query<{ id: string }>(
      `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
       values ('MAS-SUB-F36', 'MAS İkincil Grup Şirketi F36 A.Ş.', $1, 'TRY', false, true)
       on conflict (code) do update set is_active = true
       returning id::text as id`,
      [subVkn],
    );
    subEntityId = subRes.rows[0]!.id;

    const mkUser = async (username: string, role: AppRole): Promise<string> => {
      const r = await pool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ($1, 'argon2-test-hash', $2, $3, true, false)
         on conflict (username) do update set role = excluded.role, is_active = true, must_change_password = false
         returning id::text as id`,
        [username, `F36 ${role}`, role],
      );
      return r.rows[0]!.id;
    };

    adminUserId = await mkUser("f36_admin", "admin");
    managerUserId = await mkUser("f36_manager", "finance_manager");
    approverUserId = await mkUser("f36_approver", "finance_approver");
    operatorUserId = await mkUser("f36_operator", "finance_operator");
    viewerUserId = await mkUser("f36_viewer", "viewer");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  it(
    "B.1 · 13_FX_POZISYONU + Canlı Alt Defter Döviz Kovaları (USD, EUR, GBP), G06 (Kursuz/Kurlu), rate_date <= asOfDate Gelecek Kur Kalkanı ve Forward/Swap Hedge Yaşam Döngüsü",
    async () => {
      await wipeDomainTables();
      const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

      const previewClient = await pool.connect();
      let sha256 = "";
      try {
        const prev = await previewImport(
          previewClient,
          golden.buffer,
          "golden-f36-b1.xlsx",
          managerUserId,
          { role: "finance_manager" },
        );
        expect(prev.ok).toBe(true);
        if (!prev.ok) throw new Error(prev.rejection.message);
        sha256 = prev.report.sha256;
      } finally {
        previewClient.release();
      }

      const confirmed = await confirmImport(
        pool,
        golden.buffer,
        "golden-f36-b1.xlsx",
        managerUserId,
        sha256,
        { role: "finance_manager" },
      );
      expect(confirmed.ok).toBe(true);

      // 1) Kur yokken: USD, EUR, GBP kovaları ayrı; totalNetPositionTry & shock20TotalTry = null (BLANK != ZERO!)
      //    Golden V2 döviz kalemleri:
      //      USD: +100 (PR-BNK-USD-G06 banka) + 1.000 (PR-FTR-USD-EXP satış faturası) - 1.000 (PR-CEK-USD-OUT verilen çek) + 100 (PR-FX-G06-USD fx_positions) = +200.00 USD
      //      EUR: +2.000 (PR-CEK-EUR-IN alınan çek) - 1.650 (PR-KRD-EUR-01 kredi taksit anapara) - 500 (PR-FX-EUR-PAY fx_positions borç) = -150.00 EUR
      //      GBP: +250 (PR-FX-GBP-NORATE fx_positions alacak) = +250.00 GBP
      const wsNoRate = await fxOpsMod.loadLiveFxExposureWorkspace(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(wsNoRate.totalNetPositionTry).toBeNull();
      expect(wsNoRate.shock20TotalTry).toBeNull();
      expect(wsNoRate.missingRateCurrencies).toEqual(["EUR", "GBP", "USD"]);

      const usdRow0 = wsNoRate.liveRows.find((r) => r.currency === "USD")!;
      const eurRow0 = wsNoRate.liveRows.find((r) => r.currency === "EUR")!;
      const gbpRow0 = wsNoRate.liveRows.find((r) => r.currency === "GBP")!;

      expect(usdRow0).toMatchObject({
        cashBankNative: 100,
        receivablesNative: 1000,
        checksReceivableNative: 0,
        payablesNative: 0,
        checksPayableNative: 1000,
        loanDebtNative: 0,
        hedgeNative: 100,
        netPositionNative: 200,
        spotRateToTry: null,
        netPositionTry: null,
      });
      // Kritik regresyon kanıtı: EUR'da -500.00 fx_positions borcu checksReceivableNative (2.000,00 EUR) değerini ASLA aşındırmaz!
      expect(eurRow0).toMatchObject({
        cashBankNative: 0,
        receivablesNative: 0,
        checksReceivableNative: 2000,
        payablesNative: 0,
        checksPayableNative: 0,
        loanDebtNative: 1650,
        hedgeNative: -500,
        netPositionNative: -150,
        spotRateToTry: null,
        netPositionTry: null,
      });
      expect(gbpRow0).toMatchObject({
        hedgeNative: 250,
        netPositionNative: 250,
        spotRateToTry: null,
        netPositionTry: null,
      });

      const expMatrixNoRate = await loadExposureMatrixWorkspace(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(expMatrixNoRate.totals.netFxOpenTry).toBeNull();
      expect(expMatrixNoRate.totals.missingFxCurrencies).toEqual(["EUR", "GBP", "USD"]);

      // 2) rate_date <= asOfDate Kalkanı: Gelecek tarihli (2026-12-20) yüksek kur (USD = 99.9999) asOf = 2026-11-28 değerlemesine SIZMAZ!
      await fxEngineMod.recordRate(
        pool,
        {
          baseCurrency: "USD",
          quoteCurrency: "TRY",
          rateDate: "2026-12-20",
          rate: 99.9999,
          source: "tcmb",
          sourceRef: "gelecek-tarih-testi",
        },
        managerUserId,
      );
      const wsAfterFutureRate = await fxOpsMod.loadLiveFxExposureWorkspace(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(wsAfterFutureRate.totalNetPositionTry).toBeNull();
      expect(wsAfterFutureRate.liveRows.find((r) => r.currency === "USD")?.spotRateToTry).toBeNull();
      const sumAfterFuture = await fxEngineMod.loadExposureSummary(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(sumAfterFuture.find((r) => r.currency === "USD")?.netValueTry).toBeNull();

      // 3) G06 Kısmi Kur + Kaynak Önceliği ('tcmb' 30.0000 > 'manual' 29.5000):
      //    USD = 30.0000 girildiğinde USD değerlenir (+200 USD * 30 = +6.000,00 TRY), EUR ve GBP hâlâ missingRateCurrencies'dedir!
      await fxEngineMod.recordRate(
        pool,
        {
          baseCurrency: "USD",
          quoteCurrency: "TRY",
          rateDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
          rate: 29.5,
          source: "manual",
          sourceRef: "manuel-yedek",
        },
        operatorUserId,
      );
      await fxEngineMod.importRates(
        pool,
        mockRateProvider(
          [
            {
              baseCurrency: "USD",
              rate: 30,
              forexBuying: 29.95,
              forexSelling: 30,
              banknoteBuying: null,
              banknoteSelling: null,
              unit: 1,
            },
          ],
          { bulletinDate: GOLDEN_CUTOFF_DATE_ISTANBUL },
        ),
        GOLDEN_CUTOFF_DATE_ISTANBUL,
        managerUserId,
      );

      const wsUsdOnly = await fxOpsMod.loadLiveFxExposureWorkspace(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(wsUsdOnly.liveRows.find((r) => r.currency === "USD")?.spotRateToTry).toBe(30);
      expect(wsUsdOnly.totalNetPositionTry).toBe(6000);
      expect(wsUsdOnly.shock20TotalTry).toBe(1200);
      expect(wsUsdOnly.missingRateCurrencies).toEqual(["EUR", "GBP"]);

      // G06 Kasa/Banka kontrolü: 200 TRY kasa + 100 USD banka @ 30 = 3.200,00 TRY
      const rateMapUsd = await loadLatestTryFxRateMap(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      const g06CashBank = consolidateCurrencyAmounts(
        [
          { amount: 200, currency: "TRY" },
          { amount: 100, currency: "USD" },
        ],
        rateMapUsd,
      );
      expect(g06CashBank.consolidatedTryComplete).toBe(3200);

      // 4) EUR = 33.0000 ve GBP = 38.0000 kurlarını tamamla -> tam kapsam BigInt kuruş mutabakatı
      await fxEngineMod.importRates(
        pool,
        mockRateProvider(
          [
            {
              baseCurrency: "EUR",
              rate: 33,
              forexBuying: 32.9,
              forexSelling: 33,
              banknoteBuying: null,
              banknoteSelling: null,
              unit: 1,
            },
            {
              baseCurrency: "GBP",
              rate: 38,
              forexBuying: 37.9,
              forexSelling: 38,
              banknoteBuying: null,
              banknoteSelling: null,
              unit: 1,
            },
          ],
          { bulletinDate: GOLDEN_CUTOFF_DATE_ISTANBUL },
        ),
        GOLDEN_CUTOFF_DATE_ISTANBUL,
        managerUserId,
      );

      const oraTotalTryKurus =
        oraFxToTryKurus(200, ORACLE_TCMB_RATES_COMPLETE.USD)! +
        oraFxToTryKurus(-150, ORACLE_TCMB_RATES_COMPLETE.EUR)! +
        oraFxToTryKurus(250, ORACLE_TCMB_RATES_COMPLETE.GBP)!; // 6000 - 4950 + 9500 = +10.550,00 TRY
      const oraShock20Kurus =
        oraShockPctKurus(oraFxToTryKurus(200, "30.0000"), BigInt(2000))! +
        oraShockPctKurus(oraFxToTryKurus(-150, "33.0000"), BigInt(2000))! +
        oraShockPctKurus(oraFxToTryKurus(250, "38.0000"), BigInt(2000))!; // 1200 - 990 + 1900 = +2.110,00 TRY

      const wsFull = await fxOpsMod.loadLiveFxExposureWorkspace(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(wsFull.missingRateCurrencies).toEqual([]);
      expect(wsFull.totalNetPositionTry).toBe(oraKurusToNumber(oraTotalTryKurus));
      expect(wsFull.totalNetPositionTry).toBe(10550);
      expect(wsFull.shock20TotalTry).toBe(oraKurusToNumber(oraShock20Kurus));
      expect(wsFull.shock20TotalTry).toBe(2110);

      // 5) Forward Hedge kontratı ekleme -> canlı pozisyonu dengeleme -> kapatma + idempotent tekrar kapatma (0 ek audit)
      const fwdId = await fxOpsMod.createFxPosition(
        pool,
        {
          currency: "EUR",
          direction: "long",
          amount: 150,
          instrumentSubtype: "forward",
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
          entryRate: 32.5,
          sourceNote: "F36-EUR-FWD-150",
        },
        operatorUserId,
      );
      const wsHedged = await fxOpsMod.loadLiveFxExposureWorkspace(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      const eurHedged = wsHedged.liveRows.find((r) => r.currency === "EUR")!;
      expect(eurHedged.hedgeNative).toBe(-350); // -500 + 150 = -350 EUR
      expect(eurHedged.netPositionNative).toBe(0); // -150 + 150 = 0.00 EUR tam hedge!
      const fwdItem = wsHedged.hedgePositions.find((h) => h.id === fwdId)!;
      expect(fwdItem.unrealizedPnlTry).toBe(75); // 150 * (33.00 - 32.50) = +75.00 TRY

      await fxOpsMod.closeFxPosition(pool, fwdId, operatorUserId);
      const closeAuditCount1 = Number(
        (
          await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where action = 'close_fx_position' and entity_id = $1::uuid`,
            [fwdId],
          )
        ).rows[0]!.n,
      );
      expect(closeAuditCount1).toBe(1);

      // İdempotent tekrar kapatma: 0 hata, 0 mükerrer audit
      await fxOpsMod.closeFxPosition(pool, fwdId, operatorUserId);
      const closeAuditCount2 = Number(
        (
          await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where action = 'close_fx_position' and entity_id = $1::uuid`,
            [fwdId],
          )
        ).rows[0]!.n,
      );
      expect(closeAuditCount2).toBe(1);
      await expect(fxOpsMod.closeFxPosition(pool, "not-a-uuid", operatorUserId)).rejects.toMatchObject({
        code: "VALIDATION",
      });
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "B.2 · provisional_fx -> recordRate Otomatik Kesinleştirme -> VUK 280 (646/656) Dönem Sonu Değerleme, Eşzamanlı/Tekrar Koşuda 0 Ek Fark, Storno Simetrisi, Dönem Kilidi & 5-Rol RLS",
    async () => {
      await wipeDomainTables();

      const { partyId: exportCust } = await createCounterparty(
        pool,
        { name: "F36 İhracat Müşteri GmbH", partyType: "customer" },
        managerUserId,
      );
      const { partyId: importVend } = await createCounterparty(
        pool,
        { name: "F36 İthalat Tedarikçi S.p.A.", partyType: "vendor" },
        managerUserId,
      );

      // Gelecek tarihli bir kur (2026-10-25) bulunsa bile 2026-10-10 tarihli fatura fişi kursuz kalıp 'provisional_fx' olmalıdır!
      await fxEngineMod.recordRate(
        pool,
        {
          baseCurrency: "USD",
          quoteCurrency: "TRY",
          rateDate: "2026-10-25",
          rate: 31.0,
          source: "tcmb",
        },
        managerUserId,
      );

      // 1) 2026-10-10 tarihinde 1.000,00 USD satış faturası oluştur -> 2026-10-10 ve öncesinde kur olmadığı için 'provisional_fx'!
      const { invoiceId: usdInvId } = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F36-EXP-USD-001",
          partyId: exportCust,
          issueDate: "2026-10-10",
          dueDate: "2026-11-10",
          currency: "USD",
          lines: [{ description: "CNC İhracat Kalemi", quantity: 1, unitPrice: 1000, taxRate: 0 }],
        },
        operatorUserId,
      );
      await changeInvoiceStatus(pool, { invoiceId: usdInvId, status: "open" }, operatorUserId);
      await rebuildOrSyncManagementLedger(pool, managerUserId);

      const wsProvBefore = await fxOpsMod.loadLiveFxExposureWorkspace(pool, "2026-10-10");
      expect(wsProvBefore.provisionalJournalCount).toBe(1);
      const provCheck = await pool.query<{ status: string; debit_try: string | null }>(
        `select je.status, jl.debit_try::text
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
          where je.source_type = 'invoice' and je.source_id = $1::uuid
          order by jl.line_no asc limit 1`,
        [usdInvId],
      );
      expect(provCheck.rows[0]).toEqual({ status: "provisional_fx", debit_try: null });

      // 2) 2026-10-10 TCMB USD = 30.0000 kuru kaydedildiğinde provisional_fx fiş otomatik 'posted' (30.000,00 TRY) olur!
      await fxEngineMod.recordRate(
        pool,
        {
          baseCurrency: "USD",
          quoteCurrency: "TRY",
          rateDate: "2026-10-10",
          rate: 30.0,
          source: "tcmb",
        },
        managerUserId,
      );

      const wsProvAfter = await fxOpsMod.loadLiveFxExposureWorkspace(pool, "2026-10-10");
      expect(wsProvAfter.provisionalJournalCount).toBe(0);
      const postedCheck = await pool.query<{ status: string; debit_try: string }>(
        `select je.status, jl.debit_try::text
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
          where je.source_type = 'invoice' and je.source_id = $1::uuid
            and jl.debit_native > 0`,
        [usdInvId],
      );
      expect(postedCheck.rows[0]).toEqual({ status: "posted", debit_try: "30000.00" });

      // 3) 2026-10-12 tarihinde 500,00 EUR alış faturası (@ EUR = 32.0000 -> 16.000,00 TRY borç)
      await fxEngineMod.recordRate(
        pool,
        {
          baseCurrency: "EUR",
          quoteCurrency: "TRY",
          rateDate: "2026-10-12",
          rate: 32.0,
          source: "tcmb",
        },
        managerUserId,
      );
      const { invoiceId: eurInvId } = await createInvoice(
        pool,
        {
          direction: "purchase",
          invoiceNo: "F36-IMP-EUR-001",
          partyId: importVend,
          issueDate: "2026-10-12",
          dueDate: "2026-11-12",
          currency: "EUR",
          lines: [{ description: "CNC İthalat Kalemi", quantity: 1, unitPrice: 500, taxRate: 0 }],
        },
        operatorUserId,
      );
      await changeInvoiceStatus(pool, { invoiceId: eurInvId, status: "open" }, operatorUserId);
      await rebuildOrSyncManagementLedger(pool, managerUserId);

      // 4) Ay sonu 2026-10-31 TCMB kurları: USD = 32.5000 (+2.500,00 TRY 646 kâr), EUR = 34.0000 (-1.000,00 TRY 656 zarar)
      await fxEngineMod.importRates(
        pool,
        mockRateProvider(
          [
            { baseCurrency: "USD", rate: 32.5, forexBuying: 32.4, forexSelling: 32.5, banknoteBuying: null, banknoteSelling: null, unit: 1 },
            { baseCurrency: "EUR", rate: 34.0, forexBuying: 33.9, forexSelling: 34.0, banknoteBuying: null, banknoteSelling: null, unit: 1 },
          ],
          { bulletinDate: "2026-10-31" },
        ),
        "2026-10-31",
        managerUserId,
      );

      const oraUsdGainKurus = oraFxToTryKurus(1000, "32.5000")! - oraFxToTryKurus(1000, "30.0000")!; // +250.000n kuruş = 2.500,00 TRY
      const oraEurLossKurus = oraFxToTryKurus(500, "34.0000")! - oraFxToTryKurus(500, "32.0000")!; // +100.000n kuruş = 1.000,00 TRY

      // Eşzamanlı iki çağrı (Promise.all): yalnız 1 fiş üretilir, ikinci çağrı 0 ek fark döner!
      const [revalA, revalB] = await Promise.all([
        fxOpsMod.runPeriodEndVuk280Revaluation(pool, { asOfDate: "2026-10-31" }, managerUserId),
        fxOpsMod.runPeriodEndVuk280Revaluation(pool, { asOfDate: "2026-10-31" }, managerUserId),
      ]);
      const createdRuns = [revalA, revalB].filter((r) => r.journalEntryId !== null);
      const noopRuns = [revalA, revalB].filter((r) => r.journalEntryId === null);
      expect(createdRuns).toHaveLength(1);
      expect(noopRuns).toHaveLength(1);
      expect(createdRuns[0]!.totalGainTry).toBe(oraKurusToNumber(oraUsdGainKurus));
      expect(createdRuns[0]!.totalGainTry).toBe(2500);
      expect(createdRuns[0]!.totalLossTry).toBe(oraKurusToNumber(oraEurLossKurus));
      expect(createdRuns[0]!.totalLossTry).toBe(1000);
      expect(createdRuns[0]!.adjustedLinesCount).toBe(2);
      expect(noopRuns[0]!.adjustedLinesCount).toBe(0);

      // Üçüncü ardışık çağrı da 0 ek fark üretir
      const revalReplay = await fxOpsMod.runPeriodEndVuk280Revaluation(
        pool,
        { asOfDate: "2026-10-31" },
        managerUserId,
      );
      expect(revalReplay.journalEntryId).toBeNull();
      expect(revalReplay.adjustedLinesCount).toBe(0);

      // Mizan dengesi: 120 = 32.500 TRY, 320 = 17.000 TRY, 646 = 2.500 TRY, 656 = 1.000 TRY
      const ledgerAfterVuk = await loadManagementLedgerOverview(pool);
      expect(ledgerAfterVuk.totalDebitTry).toBe(ledgerAfterVuk.totalCreditTry);
      expect(ledgerAfterVuk.trialBalance.find((t) => t.accountCode === "120")?.debitBalanceTry).toBe(32500);
      expect(ledgerAfterVuk.trialBalance.find((t) => t.accountCode === "320")?.creditBalanceTry).toBe(17000);
      expect(ledgerAfterVuk.trialBalance.find((t) => t.accountCode === "646")?.creditBalanceTry).toBe(2500);
      expect(ledgerAfterVuk.trialBalance.find((t) => t.accountCode === "656")?.debitBalanceTry).toBe(1000);

      // VUK 280 fişi storno (reverseManagementEntry) edildiğinde bir sonraki VUK 280 koşusu bakiyeyi yeniden tam değerler!
      await reverseManagementEntry(
        pool,
        createdRuns[0]!.journalEntryId!,
        "F36 VUK 280 storno simetri testi",
        managerUserId,
        "2026-10-31",
      );
      const revalAfterStorno = await fxOpsMod.runPeriodEndVuk280Revaluation(
        pool,
        { asOfDate: "2026-10-31" },
        managerUserId,
      );
      expect(revalAfterStorno.totalGainTry).toBe(2500);
      expect(revalAfterStorno.totalLossTry).toBe(1000);

      // 5) Kapalı dönem kilidi (2026-10): createFxPosition, closeFxPosition ve runPeriodEndVuk280Revaluation (fark 0 olsa bile!) 0 SQL yazımıyla reddedilir
      const activePosForLock = await fxOpsMod.createFxPosition(
        pool,
        {
          currency: "USD",
          direction: "long",
          amount: 500,
          instrumentSubtype: "swap",
          asOfDate: "2026-10-20",
          entryRate: 31.5,
        },
        managerUserId,
      );

      await pool.query(
        `insert into public.cashflow_months (month_start, opening_balance, closing_balance, status)
         values ('2026-10-01', 0, 0, 'draft')
         on conflict (month_start) do nothing`,
      );
      await lockCashflowPeriod(
        pool,
        { monthId: "2026-10-01", allowWarnings: true },
        { id: managerUserId, role: "finance_manager" },
      );

      const countsBeforeLocked = await pool.query<{ fp: number; je: number; al: number }>(
        `select (select count(*)::int from public.fx_positions) as fp,
                (select count(*)::int from public.management_journal_entries) as je,
                (select count(*)::int from public.audit_logs) as al`,
      );

      await expect(
        fxOpsMod.createFxPosition(
          pool,
          { currency: "EUR", direction: "short", amount: 300, instrumentSubtype: "forward", asOfDate: "2026-10-25" },
          managerUserId,
        ),
      ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

      await expect(
        fxOpsMod.closeFxPosition(pool, activePosForLock, managerUserId),
      ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

      await expect(
        fxOpsMod.runPeriodEndVuk280Revaluation(pool, { asOfDate: "2026-10-31" }, managerUserId),
      ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

      const countsAfterLocked = await pool.query<{ fp: number; je: number; al: number }>(
        `select (select count(*)::int from public.fx_positions) as fp,
                (select count(*)::int from public.management_journal_entries) as je,
                (select count(*)::int from public.audit_logs) as al`,
      );
      expect(countsAfterLocked.rows[0]).toEqual(countsBeforeLocked.rows[0]);

      await reopenCashflowPeriod(
        pool,
        { monthId: "2026-10-01", reason: "F3.6 dönem kilidi doğrulama testi tamamlandı" },
        { id: managerUserId, role: "finance_manager" },
      );

      // 6) 5-Rol PostgreSQL RLS + fx_rate_snapshots salt-ekleme + CSG-04 çoklu tüzel kişilik izolasyonu
      for (const roRole of ["viewer", "finance_approver"] as const) {
        const uid = roRole === "viewer" ? viewerUserId : approverUserId;
        await expect(
          withRoleSession(roRole, uid, hqEntityId, (c) =>
            c.query(
              `insert into public.fx_positions (currency, amount, position_kind, as_of_date)
               values ('USD', 100, 'forward', '2026-11-28')`,
            ),
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }
      // Admin dahil hiçbir rol salt-ekleme fx_rate_snapshots tablosunu UPDATE edemez (0066 tetikleyici kalkanı)
      await expect(
        withRoleSession("admin", adminUserId, hqEntityId, (c) =>
          c.query(`update public.fx_rate_snapshots set rate = 99.9999 where base_currency = 'USD'`),
        ),
      ).rejects.toThrow();
      expect(APP_ROLES).toHaveLength(5);

      // CSG-04: İkincil tüzel kişilikte (MAS-SUB-F36) açılan USD kasa hesabı HQ'nun live_fx_exposure_v görünümüne sızmaz
      await withRoleSession("finance_manager", managerUserId, subEntityId, async (c) => {
        await c.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('SUB USD Kasa', 'cash', 'USD', 7777.00, true, $1::uuid)`,
          [subEntityId],
        );
      });

      const hqUsdVisible = await withRoleSession("viewer", viewerUserId, hqEntityId, async (c) => {
        const r = await c.query<{ cash_bank_native: string }>(
          `select cash_bank_native::text from public.live_fx_exposure_v where currency = 'USD'`,
        );
        return r.rows[0]?.cash_bank_native ?? "0.00";
      });
      expect(hqUsdVisible).toBe("0.00"); // 7.777,00 USD HQ'ya sızmaz!
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "B.3 · Ek B G07 (Canlı PG16): İstanbul gece yarısından hemen önce (2026-12-31 23:59:59 TRT — kilitli Aralık) ve hemen sonra (2027-01-01 00:00:01 TRT — açık Ocak + VUK Md. 18 Yılbaşı kaydırması) iki olay",
    async () => {
      await wipeDomainTables();

      await pool.query(
        `insert into public.cashflow_months (month_start, opening_balance, closing_balance, status)
         values ('2026-12-01', 0, 0, 'draft'),
                ('2027-01-01', 0, 0, 'draft')
         on conflict (month_start) do nothing`,
      );
      await lockCashflowPeriod(
        pool,
        { monthId: "2026-12-01", allowWarnings: true },
        { id: managerUserId, role: "finance_manager" },
      );

      // Olay 1: 2026-12-31T20:59:59Z -> İstanbul iş günü 2026-12-31 (Kilitli Aralık 2026!) -> Reddedilir (0 yazım)
      const event1Date = istanbulDateISO(new Date("2026-12-31T20:59:59Z"));
      expect(event1Date).toBe("2026-12-31");
      await expect(
        fxOpsMod.createFxPosition(
          pool,
          {
            currency: "USD",
            direction: "long",
            amount: 400,
            instrumentSubtype: "forward",
            asOfDate: event1Date,
            entryRate: 30.5,
          },
          operatorUserId,
        ),
      ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

      // Olay 2: 2 saniye sonra 2026-12-31T21:00:01Z -> İstanbul iş günü 2027-01-01 (Açık Ocak 2027!) -> Kabul edilir
      const event2Date = istanbulDateISO(new Date("2026-12-31T21:00:01Z"));
      expect(event2Date).toBe("2027-01-01");
      const vukEffectiveDue = nextTurkishBusinessDay(event2Date);
      expect(vukEffectiveDue.effectiveDate).toBe("2027-01-04"); // 1 Ocak Cuma Yılbaşı + Cts/Paz -> 4 Ocak Pazartesi

      const posJanId = await fxOpsMod.createFxPosition(
        pool,
        {
          currency: "USD",
          direction: "long",
          amount: 400,
          instrumentSubtype: "forward",
          asOfDate: event2Date,
          entryRate: 30.5,
          sourceNote: `VUK18-DUE:${vukEffectiveDue.effectiveDate}`,
        },
        operatorUserId,
      );
      expect(posJanId).toBeTruthy();

      const client = await pool.connect();
      try {
        await client.query("begin");
        const jeJan = await postJournalEntryWithClient(
          client,
          {
            entryDate: event2Date,
            sourceType: "manual_adjustment",
            idempotencyKey: "f36:g07:jan2027:01",
            description: "G07 Ocak 2027 İstanbul Gece Yarısı Sonrası Fişi",
            currency: "TRY",
            fxRate: 1,
            lines: [
              { accountCode: "100", debitNative: 1000, lineCurrency: "TRY", fxRateOverride: 1, debitTryOverride: 1000 },
              { accountCode: "500.99", creditNative: 1000, lineCurrency: "TRY", fxRateOverride: 1, creditTryOverride: 1000 },
            ],
          },
          managerUserId,
        );
        expect(jeJan.status).toBe("posted");
        await client.query("commit");
      } finally {
        client.release();
      }
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "B.4 · FAZ F3 KAPISI (Phase F3 Gate): Golden V2 İş Kitabındaki 1 Ödeme ve 1 Tahsilatın Baştan Sona Gezilmesi — Banka Mutabakatı, Muhasebe Olayları, Günlük Radar/Takvim ve CFO Raporu Birebir Aynı İş Olayını ve Kuruşu Kullanır",
    async () => {
      await wipeDomainTables();
      const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

      // ADIM 1: Golden V2 İş Kitabını Yükle & Onayla + FIN-03 Eksik Açılış Bakiyesini Doğrula + Resmi TCMB Kurlarını Kaydet
      const previewClient = await pool.connect();
      let sha256 = "";
      try {
        const prev = await previewImport(
          previewClient,
          golden.buffer,
          "golden-f3-phase-gate.xlsx",
          managerUserId,
          { role: "finance_manager" },
        );
        expect(prev.ok).toBe(true);
        if (!prev.ok) throw new Error(prev.rejection.message);
        sha256 = prev.report.sha256;
      } finally {
        previewClient.release();
      }

      const confirmed = await confirmImport(
        pool,
        golden.buffer,
        "golden-f3-phase-gate.xlsx",
        managerUserId,
        sha256,
        { role: "finance_manager" },
      );
      if (!confirmed.ok) {
        throw new Error(`${confirmed.rejection.code}: ${confirmed.rejection.message} (${confirmed.rejection.detail ?? ""})`);
      }
      expect(confirmed.ok).toBe(true);

      await ensureWindow(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, managerUserId, 3);

      // FIN-03 açılış kontrolü: PR-BNK-TRY-NULL-OPEN açılışı tamamlanmadan önce unknownOpeningCount === 1
      const unknownBefore = await loadUnknownOpeningAccountCount(pool);
      expect(unknownBefore.totalUnknown).toBe(1);

      const accountsRes = await pool.query<{ id: string; name: string; opening_balance: string | null }>(
        `select id::text as id, name, opening_balance::text from public.cash_accounts order by name`,
      );
      const mainTryBankId = accountsRes.rows.find((a) => a.name.includes("Ana Vadesiz TL"))!.id;
      const nullOpenBankId = accountsRes.rows.find((a) => a.opening_balance === null)!.id;

      await fxEngineMod.importRates(
        pool,
        mockRateProvider(
          [
            { baseCurrency: "USD", rate: 30, forexBuying: 29.95, forexSelling: 30, banknoteBuying: null, banknoteSelling: null, unit: 1 },
            { baseCurrency: "EUR", rate: 33, forexBuying: 32.9, forexSelling: 33, banknoteBuying: null, banknoteSelling: null, unit: 1 },
            { baseCurrency: "GBP", rate: 38, forexBuying: 37.9, forexSelling: 38, banknoteBuying: null, banknoteSelling: null, unit: 1 },
          ],
          { bulletinDate: GOLDEN_CUTOFF_DATE_ISTANBUL },
        ),
        GOLDEN_CUTOFF_DATE_ISTANBUL,
        managerUserId,
      );

      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          cashAccountId: nullOpenBankId,
          openingBalance: 15000,
          openingBalanceDate: "2026-11-01",
        },
        managerUserId,
      );
      expect((await loadUnknownOpeningAccountCount(pool)).totalUnknown).toBe(0);
      await rebuildOrSyncManagementLedger(pool, managerUserId);

      // Bağımsız BigInt Kuruş Oracle — Başlangıç Baz Kesiti (2026-11-28):
      //   Ana TL Banka: 100.000 açılış + (30.000 - 12.000 + 24.000 - 5.000) V2 hareketleri = 137.000,00 TRY
      //   Merkez Kasa TRY: 200,00 TRY | Garanti TL: 15.000,00 TRY -> Saf TRY Kasa/Banka = 152.200,00 TRY
      //   Denizbank USD: 100 USD @ 30 = 3.000,00 TRY -> Konsolide Kasa/Banka = 155.200,00 TRY
      const oraInitialMainBankKurus = oraParseKurus("137000.00");
      const oraInitialPureTryCashKurus = oraParseKurus("152200.00");
      const oraInitialConsolidatedCashKurus = oraParseKurus("155200.00");
      const oraPaymentAmountKurus = oraParseKurus("30000.00"); // PR-ODM-G03-30K
      const oraCollectionInv1Kurus = oraParseKurus("20000.00"); // PR-FTR-G05-20K (GIB2026000000001)
      const oraCollectionInv2Slice1Kurus = oraParseKurus("4000.00"); // PR-FTR-G05-10K kısmi tahsis (PR-HRK-G05-ALLOC 24.000 TRY içinden)
      const oraCollectionInv2FinalStmtKurus = oraParseKurus("6000.00"); // PR-FTR-G05-10K kalan 6.000 TRY banka ekstresi tahsilatı

      const posBaseline = await loadPositionSummary(pool);
      expect(posBaseline.find((p) => p.currency === "TRY")?.availableNow).toBe(
        oraKurusToNumber(oraInitialPureTryCashKurus),
      );
      const boardBaseline = await generateBoardPackage(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, managerUserId);
      expect(boardBaseline.snapshot.executiveSummary.consolidatedCashTry).toBe(
        oraKurusToNumber(oraInitialConsolidatedCashKurus),
      );

      // ══════════════════════════════════════════════════════════════════════════════════════════
      // YOLCULUK 1 — İŞ KİTABINDAKİ ÖDEME (`PR-ODM-G03-30K` · TEDARİKÇİ ÇELİK A.Ş. · 30.000,00 TRY)
      //   01_ODEMELER -> /payments Radarı -> /finance/calendar -> Ödeme Paketi + 4-Göz Onay + pain.001
      //   -> Resmi Banka Ekstresi Eşleştirme & Mutabakat -> Yönetim Defteri -> Günlük Radar & CFO Raporu
      // ══════════════════════════════════════════════════════════════════════════════════════════
      const piLookup = await pool.query<{
        pi_id: string;
        party_id: string;
        amount: string;
        due_date: string;
        status: string;
      }>(
        `select pi.id::text as pi_id,
                p.provider_party_id::text as party_id,
                pi.amount::text as amount,
                to_char(pi.due_date, 'YYYY-MM-DD') as due_date,
                pi.status
           from public.payment_instances pi
           join public.payments p on p.id = pi.payment_id
          where p.name like '%TEDARİKÇİ ÇELİK%' and pi.amount = 30000
          limit 1`,
      );
      expect(piLookup.rowCount).toBe(1);
      const targetPi = piLookup.rows[0]!;
      expect(oraParseKurus(targetPi.amount)).toBe(oraPaymentAmountKurus);
      expect(targetPi.due_date).toBe("2026-11-30");

      // 1A) Ödeme öncesi: /payments radarı, /finance/calendar ve generateDaily raporu bu 30.000 TRY kalemi açık gösterir
      const radarBeforePay = await loadPaymentDashboard(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, "2026-12-05");
      expect(radarBeforePay.watchList.some((i) => i.id === targetPi.pi_id && i.amount === 30000)).toBe(true);

      const calBeforePay = await briefingEngineMod.loadCalendar(pool, "2026-11-28", "2026-12-05");
      expect(
        calBeforePay.some(
          (e) =>
            e.sourceKind === "payment_instance" &&
            e.sourceId === targetPi.pi_id &&
            e.amountSigned === -30000,
        ),
      ).toBe(true);

      const dailyBeforePay = await generateDaily(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, managerUserId);
      const dailyLoadedBefore = await loadReport(pool, dailyBeforePay.id);
      const dailyNext7BeforeKurus = oraParseKurus(
        Number(
          ((dailyLoadedBefore?.meta?.snapshot as { reportMetrics?: { next7KnownTotal?: number } })
            ?.reportMetrics?.next7KnownTotal) ?? 0,
        ),
      );

      // 1B) Tedarikçiye doğrulamalı MOD-97 IBAN ekle -> BEC 4-göz onayı -> Ödeme Paketi (payment_run) -> Onay -> pain.001 XML
      const vendorIban = SYNTHETIC_IBANS.counterpartyCelik;
      const { ibanId: vendorIbanId } = await addIban(
        pool,
        {
          partyId: targetPi.party_id,
          iban: vendorIban,
          label: "Tedarikçi Çelik Ana TL",
          currency: "TRY",
          isPrimary: true,
        },
        operatorUserId,
      );
      // Yeni IBAN BEC kalkanı gereği onay kuyruğuna düşmüşse ikinci göz (finance_approver) onaylar
      const pendingIbans = (await loadApprovalQueue(pool, { status: "pending" })).filter(
        (a) => a.subjectTable === "ibans" && a.subjectId === vendorIbanId,
      );
      for (const app of pendingIbans) {
        await decideApproval(
          pool,
          { approvalId: app.id, decision: "approved", note: "Tedarikçi IBAN teyit edildi" },
          approverUserId,
        );
      }

      const runCreated = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: mainTryBankId,
          plannedExecutionDate: "2026-11-30",
          currency: "TRY",
          notes: "Faz F3 Kapısı Ödeme Paketi",
          items: [
            {
              targetType: "payment_instance",
              targetId: targetPi.pi_id,
              ibanId: vendorIbanId,
            },
          ],
        },
        operatorUserId,
        GOLDEN_CUTOFF_DATE_ISTANBUL,
      );
      expect(oraParseKurus(runCreated.totalAmount)).toBe(oraPaymentAmountKurus);

      await submitPaymentRunForApproval(
        pool,
        { runId: runCreated.runId, note: "F3 kapısı ödeme onayı talebi" },
        operatorUserId,
      );
      await approvePaymentRun(
        pool,
        { runId: runCreated.runId, note: "F3 kapısı 2. göz CFO onayı" },
        managerUserId,
      );

      const painExport = await exportPaymentRun(
        pool,
        { runId: runCreated.runId, format: "pain001" },
        managerUserId,
      );
      const painXml = painExport.buffer.toString("utf8");
      expect(painXml).toContain("<NbOfTxs>1</NbOfTxs>");
      expect(painXml).toContain("<CtrlSum>30000.00</CtrlSum>");

      // 1C) Banka Ekstresi İçe Aktarımı (-30.000,00 TRY çıkış, bakiye 137.000 -> 107.000 TRY) ve Atomik Eşleştirme
      const payStmtCsv = Buffer.from(
        [
          "Tarih;Valör;Açıklama;Karşı Taraf;Tutar;Para Birimi;Referans;Bakiye",
          "2026-11-30;2026-11-30;F3 Kapısı Tedarikçi Çelik Hammadde Ödemesi EFT;TEDARİKÇİ ÇELİK A.Ş.;-30000.00;TRY;BNK-F3GATE-PAY-01;107000.00",
        ].join("\n"),
        "utf8",
      );
      const payStmtImp = await importBankStatement(
        pool,
        payStmtCsv,
        "vakif-f3-payment.csv",
        mainTryBankId,
        operatorUserId,
      );
      expect(payStmtImp.ok).toBe(true);
      expect(payStmtImp.inserted).toBe(1);

      const payBtRes = await pool.query<{ id: string; amount: string }>(
        `select id::text as id, amount::text from public.bank_transactions where reference_no = 'BNK-F3GATE-PAY-01'`,
      );
      const payBtId = payBtRes.rows[0]!.id;
      expect(oraParseKurus(payBtRes.rows[0]!.amount)).toBe(-oraPaymentAmountKurus);

      await manualMatchBankTransaction(
        pool,
        {
          transactionId: payBtId,
          targetTable: "payment_instances",
          targetId: targetPi.pi_id,
        },
        operatorUserId,
      );
      await rebuildOrSyncManagementLedger(pool, managerUserId);
      const reconAfterPay = await reconcileBankAccount(pool, mainTryBankId, managerUserId);
      expect(reconAfterPay.reconciledCount).toBeGreaterThanOrEqual(1);

      // 1D) 4 Yüzeyde Birebir Aynı İş Olayı ve Kuruş Doğrulaması (Ödeme):
      const oraAfterPayMainBankKurus = oraInitialMainBankKurus - oraPaymentAmountKurus; // 107.000,00 TRY
      const oraAfterPayConsolidatedCashKurus = oraInitialConsolidatedCashKurus - oraPaymentAmountKurus; // 125.200,00 TRY

      const settledPiCheck = await pool.query<{ status: string; paid_amount: string; run_status: string }>(
        `select pi.status, pi.paid_amount::text, pr.status as run_status
           from public.payment_instances pi
           join public.payment_run_items pri on pri.target_id = pi.id and pri.target_type = 'payment_instance'
           join public.payment_runs pr on pr.id = pri.run_id
          where pi.id = $1::uuid and pr.id = $2::uuid`,
        [targetPi.pi_id, runCreated.runId],
      );
      expect(settledPiCheck.rows[0]).toEqual({
        status: "paid",
        paid_amount: "30000.00",
        run_status: "settled",
      });

      const reconSummaryAfterPay = (await loadReconciliationSummary(pool)).find(
        (r) => r.bankAccountId === mainTryBankId,
      )!;
      expect(reconSummaryAfterPay.derivedBalance).toBe(oraKurusToNumber(oraAfterPayMainBankKurus));
      expect(reconSummaryAfterPay.availableBalance).toBe(oraKurusToNumber(oraAfterPayMainBankKurus));
      expect(reconSummaryAfterPay.statedMinusDerived).toBe(0);

      // Muhasebe olayı: aynı bank_transaction (payBtId) üzerinden 30.000,00 TRY dengeli yevmiye fişi
      const payJeRes = await pool.query<{ id: string; debit_sum: string; credit_sum: string }>(
        `select je.id::text as id,
                sum(jl.debit_try)::text as debit_sum,
                sum(jl.credit_try)::text as credit_sum
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
          where je.source_type = 'bank_transaction'
            and je.source_id = $1::uuid
            and je.status = 'posted'
          group by je.id`,
        [payBtId],
      );
      expect(payJeRes.rowCount).toBe(1);
      expect(oraParseKurus(payJeRes.rows[0]!.debit_sum)).toBe(oraPaymentAmountKurus);
      expect(oraParseKurus(payJeRes.rows[0]!.credit_sum)).toBe(oraPaymentAmountKurus);

      // Günlük radar (/payments) & takvim (/finance/calendar): ödenen kalem açık yükümlülükten düşmüştür
      const radarAfterPay = await loadPaymentDashboard(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, "2026-12-05");
      expect(radarAfterPay.watchList.some((i) => i.id === targetPi.pi_id)).toBe(false);
      const calAfterPay = await briefingEngineMod.loadCalendar(pool, "2026-11-28", "2026-12-05");
      expect(
        calAfterPay.some((e) => e.sourceKind === "payment_instance" && e.sourceId === targetPi.pi_id),
      ).toBe(false);

      // CFO Raporu: generateDaily next7KnownTotal ve generateBoardPackage consolidatedCashTry tam 30.000,00 TRY azalmıştır!
      const dailyAfterPay = await generateDaily(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, managerUserId);
      const dailyLoadedAfterPay = await loadReport(pool, dailyAfterPay.id);
      const dailyNext7AfterPayKurus = oraParseKurus(
        Number(
          ((dailyLoadedAfterPay?.meta?.snapshot as { reportMetrics?: { next7KnownTotal?: number } })
            ?.reportMetrics?.next7KnownTotal) ?? 0,
        ),
      );
      expect(dailyNext7BeforeKurus - dailyNext7AfterPayKurus).toBe(oraPaymentAmountKurus);

      // CSG-05 kesim tarihi kalkanı: 2026-11-28 kesiminde 2026-11-30 hareketi sızmaz (155.200 TRY);
      // 2026-11-30 ödeme valör gününde ise konsolide kasa tam 30.000,00 TRY azalarak 125.200,00 TRY olur!
      const boardCutoff28 = await generateBoardPackage(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, managerUserId);
      expect(boardCutoff28.snapshot.executiveSummary.consolidatedCashTry).toBe(
        oraKurusToNumber(oraInitialConsolidatedCashKurus),
      );
      const boardAfterPay = await generateBoardPackage(pool, "2026-11-30", managerUserId);
      expect(boardAfterPay.snapshot.executiveSummary.consolidatedCashTry).toBe(
        oraKurusToNumber(oraAfterPayConsolidatedCashKurus),
      );

      // ══════════════════════════════════════════════════════════════════════════════════════════
      // YOLCULUK 2 — İŞ KİTABINDAKİ TAHSİLAT (`GIB2026000000001` 20.000 + `GIB2026000000002` 10.000 TRY)
      //   08_FATURALAR AR -> /finance/receivables Yaşlandırma -> Banka Hareketi Tahsisi + Ekstre Eşleştirme
      //   -> Yönetim Defteri (102/120) -> /finance/calendar -> CFO Raporu
      // ══════════════════════════════════════════════════════════════════════════════════════════
      const arInvsRes = await pool.query<{
        id: string;
        invoice_no: string;
        party_id: string;
        gross_amount: string;
        status: string;
      }>(
        `select id::text as id, invoice_no, party_id::text as party_id, gross_amount::text, status
           from public.invoices
          where invoice_no in ('GIB2026000000001', 'GIB2026000000002')
          order by invoice_no asc`,
      );
      expect(arInvsRes.rowCount).toBe(2);
      const inv20k = arInvsRes.rows[0]!;
      const inv10k = arInvsRes.rows[1]!;
      const betaPartyId = inv20k.party_id;

      // 2A) Tahsilat öncesi: /finance/receivables açık TRY alacak = 30.000,00 TRY ve /finance/calendar 10.000 TRY açık faturayı gösterir
      const arTotalsBefore = await loadReceivableTotals(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(oraParseKurus(arTotalsBefore.totalOpenAmount)).toBe(
        oraCollectionInv1Kurus + oraCollectionInv2Slice1Kurus + oraCollectionInv2FinalStmtKurus,
      );
      const calBeforeCol = await briefingEngineMod.loadCalendar(pool, "2026-11-28", "2026-12-20");
      expect(calBeforeCol.some((e) => e.sourceKind === "invoice" && e.sourceId === inv10k.id)).toBe(true);

      // 2B) V2 07_BANKA_HAREKETLERI içindeki BNK-REF-G05-01 (+24.000,00 TRY) hareketini 20.000 + 4.000 olarak tahsis et
      const g05BtRes = await pool.query<{ id: string }>(
        `select id::text as id from public.bank_transactions where reference_no = 'BNK-REF-G05-01'`,
      );
      const g05BtId = g05BtRes.rows[0]!.id;

      await allocateBankTransaction(
        pool,
        {
          transactionId: g05BtId,
          lines: [
            { invoiceId: inv20k.id, amount: oraKurusToNumber(oraCollectionInv1Kurus) },
            { invoiceId: inv10k.id, amount: oraKurusToNumber(oraCollectionInv2Slice1Kurus) },
          ],
        },
        operatorUserId,
      );

      // Ardından kalan 6.000,00 TRY alacağı kapatan yeni banka ekstresi satırını yükle ve inv10k ile eşleştir (107.000 + 6.000 = 113.000 TRY)
      const colStmtCsv = Buffer.from(
        [
          "Tarih;Valör;Açıklama;Karşı Taraf;Tutar;Para Birimi;Referans;Bakiye",
          "2026-11-30;2026-11-30;F3 Kapısı GIB2026000000002 Kalan Fatura Tahsilatı FAST;MÜŞTERİ BETA MAKİNA LTD.;6000.00;TRY;BNK-F3GATE-COL-02;113000.00",
        ].join("\n"),
        "utf8",
      );
      const colStmtImp = await importBankStatement(
        pool,
        colStmtCsv,
        "vakif-f3-collection.csv",
        mainTryBankId,
        operatorUserId,
      );
      expect(colStmtImp.ok).toBe(true);
      expect(colStmtImp.inserted).toBe(1);

      const colBtRes = await pool.query<{ id: string }>(
        `select id::text as id from public.bank_transactions where reference_no = 'BNK-F3GATE-COL-02'`,
      );
      const colBtId = colBtRes.rows[0]!.id;

      await manualMatchBankTransaction(
        pool,
        {
          transactionId: colBtId,
          targetTable: "invoices",
          targetId: inv10k.id,
        },
        operatorUserId,
      );
      await rebuildOrSyncManagementLedger(pool, managerUserId);
      await reconcileBankAccount(pool, mainTryBankId, managerUserId);

      // 2C) 4 Yüzeyde Birebir Aynı İş Olayı ve Kuruş Doğrulaması (Tahsilat):
      const oraFinalMainBankKurus = oraAfterPayMainBankKurus + oraCollectionInv2FinalStmtKurus; // 113.000,00 TRY
      const oraFinalConsolidatedCashKurus =
        oraAfterPayConsolidatedCashKurus + oraCollectionInv2FinalStmtKurus; // 131.200,00 TRY

      // Yüzey 1 — Alacak yaşlandırma & cari ekstre: her iki TRY faturası 'paid', açık TRY alacak = 0.00 TRY!
      const arTotalsAfter = await loadReceivableTotals(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
      expect(arTotalsAfter.totalOpenAmount).toBe(0);
      const canonicalArAfter = await loadCanonicalReceivablesKpi(pool);
      expect(canonicalArAfter.tryTotal).toBe(0);

      const betaLedger = await loadCurrentAccountLedger(pool, betaPartyId);
      expect(betaLedger[betaLedger.length - 1]!.runningBalance).toBe(0);

      // Yüzey 2 — Banka mutabakatı: Ana TL Banka = 113.000,00 TRY, statedMinusDerived = 0, unmatched = 0 (veya yalnız V2 eşleşmemiş satırlar)
      const reconSummaryFinal = (await loadReconciliationSummary(pool)).find(
        (r) => r.bankAccountId === mainTryBankId,
      )!;
      expect(reconSummaryFinal.derivedBalance).toBe(oraKurusToNumber(oraFinalMainBankKurus));
      expect(reconSummaryFinal.availableBalance).toBe(oraKurusToNumber(oraFinalMainBankKurus));
      expect(reconSummaryFinal.statedMinusDerived).toBe(0);

      // Yüzey 3 — Yönetim Defteri: g05BtId (24.000 TRY) ve colBtId (6.000 TRY) fişleri posted, Mizan & Bilanço tam dengeli!
      const colJeRes = await pool.query<{ source_id: string; debit_sum: string; credit_sum: string }>(
        `select je.source_id::text as source_id,
                sum(jl.debit_try)::text as debit_sum,
                sum(jl.credit_try)::text as credit_sum
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
          where je.source_type = 'bank_transaction'
            and je.source_id in ($1::uuid, $2::uuid)
            and je.status = 'posted'
          group by je.source_id`,
        [g05BtId, colBtId],
      );
      expect(colJeRes.rowCount).toBe(2);
      expect(
        oraParseKurus(colJeRes.rows.find((r) => r.source_id === g05BtId)!.debit_sum),
      ).toBe(oraCollectionInv1Kurus + oraCollectionInv2Slice1Kurus);
      expect(
        oraParseKurus(colJeRes.rows.find((r) => r.source_id === colBtId)!.debit_sum),
      ).toBe(oraCollectionInv2FinalStmtKurus);

      const finalLedger = await loadManagementLedgerOverview(pool);
      expect(finalLedger.totalDebitTry).toBe(finalLedger.totalCreditTry);

      // Yüzey 4 — Günlük Takvim (/finance/calendar) & CFO Raporu (generateBoardPackage):
      //   Kapalı satış faturaları takvimden düşmüş, konsolide kasa 131.200,00 TRY, açık alacak yalnız 1.000 USD @ 30 = 30.000,00 TRY!
      const calAfterCol = await briefingEngineMod.loadCalendar(pool, "2026-11-01", "2026-12-31");
      expect(
        calAfterCol.some(
          (e) => e.sourceKind === "invoice" && (e.sourceId === inv20k.id || e.sourceId === inv10k.id),
        ),
      ).toBe(false);

      const boardFinal = await generateBoardPackage(pool, "2026-11-30", managerUserId);
      expect(boardFinal.snapshot.executiveSummary.consolidatedCashTry).toBe(
        oraKurusToNumber(oraFinalConsolidatedCashKurus),
      );
      // Yalnız açık kalan ihracat faturası PR-FTR-USD-EXP (1.000 USD @ 30 = 30.000,00 TRY) açık alacaktır!
      expect(boardFinal.snapshot.executiveSummary.openArTry).toBe(
        oraKurusToNumber(oraFxToTryKurus(1000, ORACLE_TCMB_RATES_COMPLETE.USD)!),
      );
      expect(boardFinal.snapshot.balanceSheet.balanced).toBe(true);

      // Sentetik MOD-97 yardımcı kanıtı (sıfır sabit IBAN dizgisi)
      expect(computeSyntheticTurkishIban("00015", "0000000000000909")).toHaveLength(26);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});
