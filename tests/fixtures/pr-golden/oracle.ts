// F1.2 · Sıfır Uygulama Bağımlılıklı Saf Finansal Oracle (DISPOSABLE_SYNTHETIC).
//
// KRİTİK MİMARİ BAĞIMSIZLIK KURALI (Master Plan §3 & Uygulama Emri #2):
//   "Beklenen sonuç bir test oracle'ında bağımsız hesaplanır. Aynı motoru iki defa çağırmak
//    mutabakat sayılmaz."
//
// BU DOSYA `src/lib/**` (veya `@/lib/**` ya da `./generator`) ALTINDAKİ HİÇBİR UYGULAMA MODÜLÜNÜ
// İMPORT ETMEZ! Yalnızca `big.js` ve `node:crypto` kullanarak, sıfırdan yazılmış saf muhasebe ve
// finans matematiğiyle G01..G12 kabul vakalarının ve Golden V2 / Banka / SMMM veri setlerinin
// beklenen DB satır sayılarını, kuruşu kuruşuna tutarlarını, grafik serilerini ve CSV kontrol
// toplamlarını bağımsız olarak üretir.

import { createHash } from "node:crypto";
import Big from "big.js";

export const CUTOFF_TIMESTAMP_ISO = "2026-11-28T09:00:00+03:00";
export const CUTOFF_DATE_ISTANBUL = "2026-11-28";

export type SupportedCurrency = "TRY" | "USD" | "EUR" | "GBP";

export const ORACLE_TCMB_RATES_COMPLETE: Readonly<Record<Exclude<SupportedCurrency, "TRY">, string>> =
  Object.freeze({
    USD: "30.0000",
    EUR: "33.0000",
    GBP: "38.0000",
  });

/* ── 1) Saf Kuruş ve Ondalık Aritmetik Yardımcıları (`big.js` Round Half-Up) ─────────── */

export function oraMoneyStr(value: Big | number | string): string {
  return new Big(value).round(2, Big.roundHalfUp).toFixed(2);
}

export function oraMoneyNum(value: Big | number | string): number {
  return Number(oraMoneyStr(value));
}

export function oraRateStr(value: Big | number | string): string {
  return new Big(value).round(4, Big.roundHalfUp).toFixed(4);
}

export function oraRateNum(value: Big | number | string): number {
  return Number(oraRateStr(value));
}

/**
 * G02 (`BLANK != ZERO`) saf toplayıcı: `null` değerler toplama katılmaz ve `0` sayılmaz.
 */
export function oraSumKnownAndMissing(values: ReadonlyArray<number | string | null>): {
  knownCount: number;
  missingCount: number;
  explicitZeroCount: number;
  knownSumStr: string;
  knownSumNum: number | null;
  allMissing: boolean;
} {
  let acc = new Big(0);
  let knownCount = 0;
  let missingCount = 0;
  let explicitZeroCount = 0;

  for (const v of values) {
    if (v === null) {
      missingCount += 1;
      continue;
    }
    const b = new Big(v).round(2, Big.roundHalfUp);
    if (b.eq(0)) explicitZeroCount += 1;
    acc = acc.plus(b);
    knownCount += 1;
  }

  const allMissing = knownCount === 0 && missingCount > 0;
  const knownSumStr = acc.round(2, Big.roundHalfUp).toFixed(2);
  return {
    knownCount,
    missingCount,
    explicitZeroCount,
    knownSumStr,
    knownSumNum: allMissing ? null : Number(knownSumStr),
    allMissing,
  };
}

/**
 * G06 & `DEC-F04-01` çoklu para birimi konsolidasyon oracle'ı:
 * - Saf TRY toplamı yalnız `TRY` kalemlerini içerir.
 * - Döviz kalemleri kendi para birimi kovalarında toplanır.
 * - Kur varsa `amount × rate` ile TRY karşılığı üretilir; herhangi bir dövizin kuru eksikse
 *   asla `1:1` toplanmaz (`consolidatedTry = null`, `missingFxCurrencies` dolu döner).
 */
export function oraConsolidateCurrencies(
  items: ReadonlyArray<{ amount: number | string | null; currency: SupportedCurrency }>,
  ratesTry: Partial<Record<Exclude<SupportedCurrency, "TRY">, string | number>>,
): {
  pureTrySum: number;
  pureTrySumStr: string;
  buckets: Record<SupportedCurrency, { knownSum: number; knownSumStr: string; missingCount: number; tryEquivalent: number | null }>;
  consolidatedTry: number | null;
  consolidatedTryStr: string | null;
  missingFxCurrencies: SupportedCurrency[];
  foreignItemCount: number;
} {
  const bucketAcc: Record<SupportedCurrency, { sum: Big; knownCount: number; missing: number }> = {
    TRY: { sum: new Big(0), knownCount: 0, missing: 0 },
    USD: { sum: new Big(0), knownCount: 0, missing: 0 },
    EUR: { sum: new Big(0), knownCount: 0, missing: 0 },
    GBP: { sum: new Big(0), knownCount: 0, missing: 0 },
  };

  let foreignItemCount = 0;
  let totalKnownCount = 0;
  let totalMissingCount = 0;
  for (const it of items) {
    if (it.currency !== "TRY") foreignItemCount += 1;
    const b = bucketAcc[it.currency];
    if (it.amount === null) {
      b.missing += 1;
      totalMissingCount += 1;
    } else {
      b.sum = b.sum.plus(new Big(it.amount).round(2, Big.roundHalfUp));
      b.knownCount += 1;
      totalKnownCount += 1;
    }
  }

  const missingFxCurrencies: SupportedCurrency[] = [];
  let consolidated = bucketAcc.TRY.sum;

  const buckets = {} as Record<
    SupportedCurrency,
    { knownSum: number; knownSumStr: string; missingCount: number; tryEquivalent: number | null }
  >;

  for (const ccy of ["TRY", "USD", "EUR", "GBP"] as const) {
    const raw = bucketAcc[ccy];
    const knownSumStr = raw.sum.round(2, Big.roundHalfUp).toFixed(2);
    const knownSum = Number(knownSumStr);

    if (ccy === "TRY") {
      buckets[ccy] = {
        knownSum,
        knownSumStr,
        missingCount: raw.missing,
        tryEquivalent: raw.knownCount > 0 ? knownSum : null,
      };
      continue;
    }

    if (raw.knownCount === 0) {
      if (raw.missing > 0) {
        const rateVal = ratesTry[ccy];
        if (rateVal === undefined || rateVal === null || new Big(rateVal).lte(0)) {
          missingFxCurrencies.push(ccy);
        }
      }
      buckets[ccy] = {
        knownSum,
        knownSumStr,
        missingCount: raw.missing,
        tryEquivalent: null,
      };
      continue;
    }

    const rateVal = ratesTry[ccy];
    if (rateVal === undefined || rateVal === null || new Big(rateVal).lte(0)) {
      missingFxCurrencies.push(ccy);
      buckets[ccy] = { knownSum, knownSumStr, missingCount: raw.missing, tryEquivalent: null };
    } else {
      const eq = raw.sum.times(new Big(rateVal)).round(2, Big.roundHalfUp);
      consolidated = consolidated.plus(eq);
      buckets[ccy] = {
        knownSum,
        knownSumStr,
        missingCount: raw.missing,
        tryEquivalent: Number(eq.toFixed(2)),
      };
    }
  }

  const allMissing = totalKnownCount === 0 && totalMissingCount > 0;
  const hasMissingFx = missingFxCurrencies.length > 0;
  const consolidatedTryStr =
    hasMissingFx || allMissing ? null : consolidated.round(2, Big.roundHalfUp).toFixed(2);

  return {
    pureTrySum: buckets.TRY.knownSum,
    pureTrySumStr: buckets.TRY.knownSumStr,
    buckets,
    consolidatedTry: consolidatedTryStr === null ? null : Number(consolidatedTryStr),
    consolidatedTryStr,
    missingFxCurrencies,
    foreignItemCount,
  };
}

/* ── 2) G03 Ödeme Yaşam Döngüsü, Ay Sonu (28 Şubat/31 Mart) & G07 İstanbul / VUK Md. 18 ─ */

export function oraPaymentLifecycle(input: {
  principalTry: number | string;
  partialPaidTry: number | string;
}): {
  initialRemainingTry: number;
  afterPartialRemainingTry: number;
  afterPartialStatus: "partial" | "paid" | "unpaid";
  afterReversalRemainingTry: number;
  afterReversalStatus: "unpaid";
  afterCancelEffectiveLoadTry: number;
  auditEventsExpected: number;
} {
  const principal = new Big(input.principalTry).round(2, Big.roundHalfUp);
  const partial = new Big(input.partialPaidTry).round(2, Big.roundHalfUp);
  const rem = principal.minus(partial).round(2, Big.roundHalfUp);
  const status = partial.lte(0) ? "unpaid" : rem.lte(0) ? "paid" : "partial";
  return {
    initialRemainingTry: oraMoneyNum(principal),
    afterPartialRemainingTry: oraMoneyNum(rem),
    afterPartialStatus: status,
    afterReversalRemainingTry: oraMoneyNum(principal),
    afterReversalStatus: "unpaid",
    afterCancelEffectiveLoadTry: 0,
    auditEventsExpected: 3, // partial_pay, reverse_payment, cancel_instance
  };
}

export function oraShortMonthDueDate(year: number, month1To12: number, dueDay: number): {
  dueDateIso: string;
  shortMonthAdjusted: boolean;
} {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month1To12 - 1];
  if (!daysInMonth) throw new Error(`Geçersiz ay: ${month1To12}`);
  const effectiveDay = Math.min(dueDay, daysInMonth);
  return {
    dueDateIso: `${String(year).padStart(4, "0")}-${String(month1To12).padStart(2, "0")}-${String(effectiveDay).padStart(2, "0")}`,
    shortMonthAdjusted: effectiveDay < dueDay,
  };
}

export const EXCEL_DATE1904_OFFSET_DAYS = 1462;

/**
 * F1.1 `DATE1904-GUARD` saf Excel seri -> ISO tarih çeviricisi:
 * - Windows 1900 sistemi (`date1904 = false`): epoch `1899-12-30 UTC`
 * - Mac 1904 sistemi (`date1904 = true`): epoch `1904-01-01 UTC` (`+1.462` gün fark!)
 */
export function oraExcelSerialToIso(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial)) return null;
  const minSerial = date1904 ? 0 : 1;
  const maxSerial = date1904 ? 2957003 : 2958465;
  if (serial < minSerial || serial > maxSerial) return null;
  const wholeDays = Math.floor(serial);
  const epochUtcMs = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(epochUtcMs + wholeDays * 86400000).toISOString().slice(0, 10);
}

/**
 * Saf UTC+3 (`Europe/Istanbul`, 2016 sonrası sabit +03:00) iş günü çeviricisi.
 */
export function oraIstanbulCivilDateFromIsoTimestamp(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp);
  if (Number.isNaN(ms)) throw new Error(`Geçersiz zaman damgası: ${isoTimestamp}`);
  const istanbulMs = ms + 3 * 3600 * 1000;
  return new Date(istanbulMs).toISOString().slice(0, 10);
}

const ORACLE_TR_NON_BUSINESS_HOLIDAYS_2026: Readonly<Record<string, string>> = Object.freeze({
  "2026-01-01": "Yılbaşı",
  "2026-03-19": "Ramazan Bayramı Arifesi",
  "2026-03-20": "Ramazan Bayramı 1. Gün",
  "2026-03-21": "Ramazan Bayramı 2. Gün",
  "2026-03-22": "Ramazan Bayramı 3. Gün",
  "2026-04-23": "Ulusal Egemenlik ve Çocuk Bayramı",
  "2026-05-01": "Emek ve Dayanışma Günü",
  "2026-05-19": "Atatürk'ü Anma, Gençlik ve Spor Bayramı",
  "2026-05-26": "Kurban Bayramı Arifesi",
  "2026-05-27": "Kurban Bayramı 1. Gün",
  "2026-05-28": "Kurban Bayramı 2. Gün",
  "2026-05-29": "Kurban Bayramı 3. Gün",
  "2026-05-30": "Kurban Bayramı 4. Gün",
  "2026-07-15": "Demokrasi ve Millî Birlik Günü",
  "2026-08-30": "Zafer Bayramı",
  "2026-10-28": "Cumhuriyet Bayramı Arifesi",
  "2026-10-29": "Cumhuriyet Bayramı",
});

export function oraShiftVuk18BusinessDay(isoDate: string): {
  nominalDate: string;
  effectiveDate: string;
  shifted: boolean;
  reasons: string[];
} {
  let cursor = isoDate;
  const reasons: string[] = [];
  for (let i = 0; i < 15; i += 1) {
    const d = new Date(`${cursor}T00:00:00Z`);
    const dow = d.getUTCDay();
    const weekend = dow === 6 ? "Cumartesi" : dow === 0 ? "Pazar" : null;
    const holiday = ORACLE_TR_NON_BUSINESS_HOLIDAYS_2026[cursor] ?? null;
    if (!weekend && !holiday) {
      return {
        nominalDate: isoDate,
        effectiveDate: cursor,
        shifted: cursor !== isoDate,
        reasons,
      };
    }
    if (holiday && weekend) reasons.push(`${holiday} (${weekend})`);
    else if (holiday) reasons.push(holiday);
    else if (weekend) reasons.push(`Hafta sonu (${weekend})`);

    d.setUTCDate(d.getUTCDate() + 1);
    cursor = d.toISOString().slice(0, 10);
  }
  throw new Error(`İş günü kaydırma sınırı aşıldı: ${isoDate}`);
}

/* ── 3) G04 13-Hafta Likidite Zinciri & FIN-03 Açılış Kilidi ─────────────────────────── */

export interface OracleWeeklyFlowInput {
  readonly weekIndex: number; // 1..13
  readonly weekStartIso: string;
  readonly verifiedInflowTry: number | string;
  readonly verifiedOutflowTry: number | string;
  readonly unknownItemCount?: number;
}

export interface OracleWeeklyChainRow {
  readonly weekIndex: number;
  readonly weekStartIso: string;
  readonly openingBalanceTry: number | null;
  readonly verifiedInflowTry: number;
  readonly verifiedOutflowTry: number;
  readonly netMovementTry: number;
  readonly closingBalanceTry: number | null;
  readonly unknownItemCount: number;
}

export function oraRolling13WeekChain(
  openingBalanceTry: number | string | null,
  weeks: ReadonlyArray<OracleWeeklyFlowInput>,
): {
  fin03Blocked: boolean;
  rows: OracleWeeklyChainRow[];
  finalClosingBalanceTry: number | null;
} {
  const fin03Blocked = openingBalanceTry === null;
  let running: Big | null = openingBalanceTry === null ? null : new Big(openingBalanceTry).round(2, Big.roundHalfUp);
  const rows: OracleWeeklyChainRow[] = [];

  for (const w of weeks) {
    const inflow = new Big(w.verifiedInflowTry).round(2, Big.roundHalfUp);
    const outflow = new Big(w.verifiedOutflowTry).round(2, Big.roundHalfUp);
    const net = inflow.minus(outflow).round(2, Big.roundHalfUp);
    const openNum = running === null ? null : oraMoneyNum(running);
    const nextClose = running === null ? null : running.plus(net).round(2, Big.roundHalfUp);
    const closeNum = nextClose === null ? null : oraMoneyNum(nextClose);

    rows.push({
      weekIndex: w.weekIndex,
      weekStartIso: w.weekStartIso,
      openingBalanceTry: openNum,
      verifiedInflowTry: oraMoneyNum(inflow),
      verifiedOutflowTry: oraMoneyNum(outflow),
      netMovementTry: oraMoneyNum(net),
      closingBalanceTry: closeNum,
      unknownItemCount: w.unknownItemCount ?? 0,
    });
    running = nextClose;
  }

  return {
    fin03Blocked,
    rows,
    finalClosingBalanceTry: running === null ? null : oraMoneyNum(running),
  };
}

/* ── 4) G05 Fatura Tahsisi, Geri Alma (Reversal) ve Yaşlandırma (Aging) ──────────────── */

export type AgingBucketKey = "current" | "days_1_30" | "days_31_60" | "days_61_90" | "days_90_plus";

export function oraDaysBetweenIso(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

export function oraClassifyAgingBucket(dueDateIso: string, cutoffDateIso: string): AgingBucketKey {
  const daysOverdue = oraDaysBetweenIso(dueDateIso, cutoffDateIso);
  if (daysOverdue <= 0) return "current";
  if (daysOverdue <= 30) return "days_1_30";
  if (daysOverdue <= 60) return "days_31_60";
  if (daysOverdue <= 90) return "days_61_90";
  return "days_90_plus";
}

export function oraMultiInvoiceAllocation(input: {
  bankPaymentTry: number | string;
  invoices: ReadonlyArray<{
    id: string;
    dueDateIso: string;
    grossTry: number | string;
    allocatedTry: number | string;
  }>;
  cutoffDateIso: string;
}): {
  allocatedSumTry: number;
  unallocatedBankRemainderTry: number;
  afterAllocation: ReadonlyArray<{
    id: string;
    remainingTry: number;
    status: "open" | "partial" | "paid";
    agingBucket: AgingBucketKey;
  }>;
  totalRemainingAfterAllocationTry: number;
  totalRemainingAfterReversalTry: number;
  agingAfterAllocationTry: Record<AgingBucketKey, number>;
} {
  const bankAmt = new Big(input.bankPaymentTry).round(2, Big.roundHalfUp);
  let allocSum = new Big(0);
  let remSumAfter = new Big(0);
  let remSumReversed = new Big(0);

  const aging: Record<AgingBucketKey, Big> = {
    current: new Big(0),
    days_1_30: new Big(0),
    days_31_60: new Big(0),
    days_61_90: new Big(0),
    days_90_plus: new Big(0),
  };

  const afterAllocation = input.invoices.map((inv) => {
    const gross = new Big(inv.grossTry).round(2, Big.roundHalfUp);
    const alloc = new Big(inv.allocatedTry).round(2, Big.roundHalfUp);
    const rem = gross.minus(alloc).round(2, Big.roundHalfUp);
    allocSum = allocSum.plus(alloc);
    remSumAfter = remSumAfter.plus(rem);
    remSumReversed = remSumReversed.plus(gross);

    const status: "open" | "partial" | "paid" = alloc.eq(0)
      ? "open"
      : rem.lte(0)
        ? "paid"
        : "partial";
    const bucket = oraClassifyAgingBucket(inv.dueDateIso, input.cutoffDateIso);
    if (rem.gt(0)) {
      aging[bucket] = aging[bucket].plus(rem);
    }
    return {
      id: inv.id,
      remainingTry: oraMoneyNum(rem),
      status,
      agingBucket: bucket,
    };
  });

  return {
    allocatedSumTry: oraMoneyNum(allocSum),
    unallocatedBankRemainderTry: oraMoneyNum(bankAmt.minus(allocSum)),
    afterAllocation,
    totalRemainingAfterAllocationTry: oraMoneyNum(remSumAfter),
    totalRemainingAfterReversalTry: oraMoneyNum(remSumReversed),
    agingAfterAllocationTry: {
      current: oraMoneyNum(aging.current),
      days_1_30: oraMoneyNum(aging.days_1_30),
      days_31_60: oraMoneyNum(aging.days_31_60),
      days_61_90: oraMoneyNum(aging.days_61_90),
      days_90_plus: oraMoneyNum(aging.days_90_plus),
    },
  };
}

/* ── 5) G08 Kapasite Doluluk % & Başabaş TL/dk + G09 Makine Yıllıklandırma ROI ───────── */

export function oraCapacityAndUnitCost(input: {
  availableMinutes: number | null;
  distributableCostTry: number | string | null;
  parts: ReadonlyArray<{
    code: string;
    quantity: number | null;
    tornaMin: number | null;
    frezeMin: number | null;
    otherMin: number | null;
    unitSalePriceTry: number | null;
  }>;
}): {
  requiredMinutesKnown: number;
  unmeasuredPartCount: number;
  utilizationRatio: number | null;
  utilizationPct: number | null;
  spareMinutes: number | null;
  breakEvenTlPerMin: number | null;
  partEconomics: ReadonlyArray<{
    code: string;
    measurable: boolean;
    unitMinutes: number | null;
    totalMinutes: number | null;
    unitConversionCostTry: number | null;
    unitMarginTry: number | null;
  }>;
} {
  let reqMin = new Big(0);
  let unmeasuredPartCount = 0;

  const breakEvenBig =
    input.availableMinutes !== null &&
    input.availableMinutes > 0 &&
    input.distributableCostTry !== null
      ? new Big(input.distributableCostTry).div(new Big(input.availableMinutes)).round(4, Big.roundHalfUp)
      : null;

  const partEconomics = input.parts.map((p) => {
    const allNull = p.tornaMin === null && p.frezeMin === null && p.otherMin === null;
    if (allNull || p.quantity === null) {
      unmeasuredPartCount += 1;
      return {
        code: p.code,
        measurable: false,
        unitMinutes: null,
        totalMinutes: null,
        unitConversionCostTry: null,
        unitMarginTry: null,
      };
    }
    const uMin = new Big(p.tornaMin ?? 0)
      .plus(p.frezeMin ?? 0)
      .plus(p.otherMin ?? 0);
    const totMin = uMin.times(p.quantity);
    reqMin = reqMin.plus(totMin);

    const unitCost = breakEvenBig ? uMin.times(breakEvenBig).round(2, Big.roundHalfUp) : null;
    const unitMargin =
      unitCost !== null && p.unitSalePriceTry !== null
        ? new Big(p.unitSalePriceTry).minus(unitCost).round(2, Big.roundHalfUp)
        : null;

    return {
      code: p.code,
      measurable: true,
      unitMinutes: Number(uMin.round(4, Big.roundHalfUp).toFixed(4)),
      totalMinutes: Number(totMin.round(4, Big.roundHalfUp).toFixed(4)),
      unitConversionCostTry: unitCost ? oraMoneyNum(unitCost) : null,
      unitMarginTry: unitMargin ? oraMoneyNum(unitMargin) : null,
    };
  });

  const avail =
    input.availableMinutes !== null && input.availableMinutes > 0
      ? new Big(input.availableMinutes)
      : null;
  const utilRatio = avail ? reqMin.div(avail).round(4, Big.roundHalfUp) : null;
  const utilPct = utilRatio ? utilRatio.times(100).round(2, Big.roundHalfUp) : null;
  const spare = avail ? avail.minus(reqMin).round(2, Big.roundHalfUp) : null;

  return {
    requiredMinutesKnown: Number(reqMin.round(2, Big.roundHalfUp).toFixed(2)),
    unmeasuredPartCount,
    utilizationRatio: utilRatio ? Number(utilRatio.toFixed(4)) : null,
    utilizationPct: utilPct ? Number(utilPct.toFixed(2)) : null,
    spareMinutes: spare ? Number(spare.toFixed(2)) : null,
    breakEvenTlPerMin: breakEvenBig ? Number(breakEvenBig.toFixed(4)) : null,
    partEconomics,
  };
}

/**
 * G09 & `DEC-F04-05` Makine ROI yıllıklandırma oracle'ı (`BLANK != ZERO`):
 * `annualRevenue = 12 × monthlyRevenue`, `annualCost = 12 × monthlyOperatingCost + coalesce(annualMaintenanceCost, 0)`.
 */
export function oraMachineAnnualizedRoi(input: {
  purchaseCostTry: number | string | null;
  monthlyRevenueTry: number | string | null;
  monthlyOperatingCostTry: number | string | null;
  annualMaintenanceCostTry: number | string | null;
  observedMonthsCount?: number;
}): {
  annualRevenueTry: number | null;
  annualCostTry: number | null;
  annualNetBenefitTry: number | null;
  simpleRoiPct: number | null;
  paybackYears: number | null;
  applicability: "applicable_full_run_rate" | "incomplete_monthly_basis" | "partial_year_incomplete" | "non_positive_net_benefit";
} {
  if (input.observedMonthsCount !== undefined && input.observedMonthsCount < 12) {
    return {
      annualRevenueTry: null,
      annualCostTry: null,
      annualNetBenefitTry: null,
      simpleRoiPct: null,
      paybackYears: null,
      applicability: "partial_year_incomplete",
    };
  }

  const annualRev =
    input.monthlyRevenueTry !== null
      ? new Big(input.monthlyRevenueTry).times(12).round(2, Big.roundHalfUp)
      : null;
  const annualCost =
    input.monthlyOperatingCostTry !== null
      ? new Big(input.monthlyOperatingCostTry)
          .times(12)
          .plus(new Big(input.annualMaintenanceCostTry ?? 0))
          .round(2, Big.roundHalfUp)
      : null;

  if (input.purchaseCostTry === null || annualRev === null || annualCost === null) {
    return {
      annualRevenueTry: annualRev ? oraMoneyNum(annualRev) : null,
      annualCostTry: annualCost ? oraMoneyNum(annualCost) : null,
      annualNetBenefitTry: null,
      simpleRoiPct: null,
      paybackYears: null,
      applicability: "incomplete_monthly_basis",
    };
  }

  const capex = new Big(input.purchaseCostTry).round(2, Big.roundHalfUp);
  const net = annualRev.minus(annualCost).round(2, Big.roundHalfUp);
  if (capex.lte(0) || net.lte(0)) {
    return {
      annualRevenueTry: oraMoneyNum(annualRev),
      annualCostTry: oraMoneyNum(annualCost),
      annualNetBenefitTry: oraMoneyNum(net),
      simpleRoiPct: capex.gt(0) ? Number(net.div(capex).times(100).round(2, Big.roundHalfUp).toFixed(2)) : null,
      paybackYears: null,
      applicability: "non_positive_net_benefit",
    };
  }

  const roiPct = net.div(capex).times(100).round(2, Big.roundHalfUp);
  const payback = capex.div(net).round(2, Big.roundHalfUp);

  return {
    annualRevenueTry: oraMoneyNum(annualRev),
    annualCostTry: oraMoneyNum(annualCost),
    annualNetBenefitTry: oraMoneyNum(net),
    simpleRoiPct: Number(roiPct.toFixed(2)),
    paybackYears: Number(payback.toFixed(2)),
    applicability: "applicable_full_run_rate",
  };
}

/* ── 6) G10 Çift Taraflı Yevmiye, Storno ve SMMM Mizan Denge Kontrolü ────────────────── */

export interface OracleJournalLine {
  readonly accountCode: string;
  readonly debitTry: number | string;
  readonly creditTry: number | string;
}

export function oraDoubleEntryAndStorno(
  sourceEventId: string,
  originalLines: ReadonlyArray<OracleJournalLine>,
): {
  sourceEventId: string;
  originalDebitTry: number;
  originalCreditTry: number;
  originalBalanced: boolean;
  stornoLines: ReadonlyArray<{ accountCode: string; debitTry: number; creditTry: number }>;
  combinedDebitTry: number;
  combinedCreditTry: number;
  netAccountBalancesTry: Record<string, number>;
  netEffectZero: boolean;
  traceableEntryCount: number;
} {
  let origDebit = new Big(0);
  let origCredit = new Big(0);
  const netByAcct = new Map<string, Big>();

  const stornoLines = originalLines.map((l) => {
    const d = new Big(l.debitTry).round(2, Big.roundHalfUp);
    const c = new Big(l.creditTry).round(2, Big.roundHalfUp);
    origDebit = origDebit.plus(d);
    origCredit = origCredit.plus(c);

    // Orijinal fiş: +borç -alacak; Ters (storno) fiş: borç ve alacak yer değiştirir (+alacak -borç -> net 0)
    const prev = netByAcct.get(l.accountCode) ?? new Big(0);
    const afterOriginal = prev.plus(d).minus(c);
    const afterStorno = afterOriginal.plus(c).minus(d);
    netByAcct.set(l.accountCode, afterStorno);

    return {
      accountCode: l.accountCode,
      debitTry: oraMoneyNum(c),
      creditTry: oraMoneyNum(d),
    };
  });

  const netAccountBalancesTry: Record<string, number> = {};
  let allZero = true;
  for (const [acct, bal] of netByAcct.entries()) {
    const rounded = bal.round(2, Big.roundHalfUp);
    if (!rounded.eq(0)) allZero = false;
    netAccountBalancesTry[acct] = oraMoneyNum(rounded);
  }

  return {
    sourceEventId,
    originalDebitTry: oraMoneyNum(origDebit),
    originalCreditTry: oraMoneyNum(origCredit),
    originalBalanced: origDebit.eq(origCredit),
    stornoLines,
    combinedDebitTry: oraMoneyNum(origDebit.plus(origCredit)),
    combinedCreditTry: oraMoneyNum(origCredit.plus(origDebit)),
    netAccountBalancesTry,
    netEffectZero: allZero,
    traceableEntryCount: 2, // original posted + reversal storno linked to sourceEventId
  };
}

/* ── 7) Deterministik CSV Kontrol Toplamı (Rapor / Export Doğrulaması) ────────────────── */

export function oraBuildCsvControlSummary(
  headers: readonly string[],
  rows: ReadonlyArray<{ cells: ReadonlyArray<string | number | null>; amountTry: number | null }>,
): {
  csvText: string;
  csvSha256: string;
  rowCount: number;
  knownAmountSumTry: number | null;
  knownAmountSumStr: string;
  missingAmountCount: number;
} {
  const esc = (v: string | number | null): string => {
    if (v === null) return "";
    const s = typeof v === "number" ? v.toFixed(2) : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    headers.map((h) => esc(h)).join(","),
    ...rows.map((r) => r.cells.map((c) => esc(c)).join(",")),
  ];
  const csvText = lines.join("\r\n");
  const csvSha256 = createHash("sha256").update(Buffer.from(csvText, "utf8")).digest("hex");
  const sums = oraSumKnownAndMissing(rows.map((r) => r.amountTry));

  return {
    csvText,
    csvSha256,
    rowCount: rows.length,
    knownAmountSumTry: sums.knownSumNum,
    knownAmountSumStr: sums.knownSumStr,
    missingAmountCount: sums.missingCount,
  };
}

/* ── 8) Golden V2, Banka, SMMM ve Ek B (G01..G12) Kanonik Oracle Çıktısı ─────────────── */

const g02Aggregation = oraSumKnownAndMissing([null, 0]);
const g02Csv = oraBuildCsvControlSummary(
  ["external_id", "aciklama", "amount_status", "amount_try"],
  [
    { cells: ["PR-ODM-G02-NULL", "MAS ELEKTRİK Değişken Fatura (G02 Boş)", "missing", null], amountTry: null },
    { cells: ["PR-ODM-G02-ZERO", "GARANTİ KAPSAMI Bedelsiz Bakım (G02 Sıfır)", "known", 0], amountTry: 0 },
  ],
);

const g03Lifecycle = oraPaymentLifecycle({ principalTry: 30000, partialPaidTry: 12000 });

const g04Weekly = oraRolling13WeekChain(100000, [
  { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000, unknownItemCount: 0 },
  { weekIndex: 2, weekStartIso: "2026-11-30", verifiedInflowTry: 0, verifiedOutflowTry: 0, unknownItemCount: 1 },
]);
const g04MissingOpening = oraRolling13WeekChain(null, [
  { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000 },
]);

const g05Alloc = oraMultiInvoiceAllocation({
  bankPaymentTry: 24000,
  cutoffDateIso: CUTOFF_DATE_ISTANBUL,
  invoices: [
    { id: "PR-FTR-G05-20K", dueDateIso: "2026-11-20", grossTry: 20000, allocatedTry: 20000 },
    { id: "PR-FTR-G05-10K", dueDateIso: "2026-12-10", grossTry: 10000, allocatedTry: 4000 },
  ],
});

const g06WithRate = oraConsolidateCurrencies(
  [
    { amount: 200, currency: "TRY" },
    { amount: 100, currency: "USD" },
  ],
  { USD: "30.0000" },
);
const g06MissingRate = oraConsolidateCurrencies(
  [
    { amount: 200, currency: "TRY" },
    { amount: 100, currency: "USD" },
  ],
  {},
);
const g06AllNullWithoutRate = oraConsolidateCurrencies(
  [{ amount: null, currency: "USD" }],
  {},
);
const g06ZeroNetWithoutRate = oraConsolidateCurrencies(
  [
    { amount: 100, currency: "USD" },
    { amount: -100, currency: "USD" },
  ],
  {},
);

const g07BeforeMidnight = oraIstanbulCivilDateFromIsoTimestamp("2026-11-27T20:59:59Z"); // 23:59:59+03:00 -> 2026-11-27
const g07AfterMidnight = oraIstanbulCivilDateFromIsoTimestamp("2026-11-27T21:00:01Z"); // 00:00:01+03:00 -> 2026-11-28
const g07Holiday29Oct = oraShiftVuk18BusinessDay("2026-10-29");
const g07CutoffWeekend = oraShiftVuk18BusinessDay("2026-11-28");
const g07Feb2026Eom = oraShortMonthDueDate(2026, 2, 31);
const g07Mar2026Eom = oraShortMonthDueDate(2026, 3, 31);
const g07Feb2028LeapEom = oraShortMonthDueDate(2028, 2, 31);

const g08CapCost = oraCapacityAndUnitCost({
  availableMinutes: 600,
  distributableCostTry: 9000,
  parts: [
    { code: "MAS-FL-100", quantity: 30, tornaMin: 6, frezeMin: 4, otherMin: 0, unitSalePriceTry: 250 },
    { code: "MAS-ML-200", quantity: 10, tornaMin: 9, frezeMin: 6, otherMin: 0, unitSalePriceTry: 600 },
    { code: "MAS-KP-300", quantity: 50, tornaMin: null, frezeMin: null, otherMin: null, unitSalePriceTry: 150 },
  ],
});
const g08Overtime = oraCapacityAndUnitCost({
  availableMinutes: 840,
  distributableCostTry: 11200,
  parts: [],
});

const g09Full = oraMachineAnnualizedRoi({
  purchaseCostTry: 120000,
  monthlyRevenueTry: 5000,
  monthlyOperatingCostTry: 3000,
  annualMaintenanceCostTry: 0,
});
const g09MissingMonth = oraMachineAnnualizedRoi({
  purchaseCostTry: 90000,
  monthlyRevenueTry: null,
  monthlyOperatingCostTry: 2500,
  annualMaintenanceCostTry: 3000,
});
const g09PartialYear = oraMachineAnnualizedRoi({
  purchaseCostTry: 120000,
  monthlyRevenueTry: 5000,
  monthlyOperatingCostTry: 3000,
  annualMaintenanceCostTry: 0,
  observedMonthsCount: 8,
});

const g10Ledger = oraDoubleEntryAndStorno("PR-HRK-G10-JE", [
  { accountCode: "770", debitTry: 5000, creditTry: 0 },
  { accountCode: "102.01", debitTry: 0, creditTry: 5000 },
]);

export interface GoldenSheetOracleSpec {
  readonly columns: number;
  readonly domainTable: string;
  readonly rowsRead: number;
  readonly ready: number;
  readonly needsReview: number;
  readonly rejected: number;
  readonly blockedByParent: number;
}

export const GOLDEN_V2_SHEETS_ORACLE: Readonly<Record<string, GoldenSheetOracleSpec>> = Object.freeze({
  "01_ODEMELER":         { columns: 13, domainTable: "payments",            rowsRead: 5, ready: 5, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "02_CEKLER":           { columns: 10, domainTable: "checks",              rowsRead: 6, ready: 4, needsReview: 2, rejected: 0, blockedByParent: 0 },
  "03_KREDILER":         { columns: 18, domainTable: "loans",               rowsRead: 2, ready: 2, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "04_KREDI_TAKSITLERI": { columns: 10, domainTable: "loan_installments",   rowsRead: 3, ready: 3, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "05_NAKIT_AKISI":      { columns: 12, domainTable: "cashflow_lines",      rowsRead: 4, ready: 4, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "06_BANKA_HESAPLARI":  { columns: 13, domainTable: "bank_accounts",       rowsRead: 4, ready: 4, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "07_BANKA_HAREKETLERI":{ columns: 12, domainTable: "bank_transactions",   rowsRead: 4, ready: 4, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "08_FATURALAR":        { columns: 13, domainTable: "invoices",            rowsRead: 4, ready: 4, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "09_SIPARISLER":       { columns: 11, domainTable: "orders",              rowsRead: 2, ready: 2, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "10_URUNLER":          { columns: 10, domainTable: "products",            rowsRead: 3, ready: 3, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "11_PROJELER":         { columns: 10, domainTable: "projects",            rowsRead: 2, ready: 2, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "12_BUTCE":            { columns: 9,  domainTable: "budget_lines",        rowsRead: 3, ready: 3, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "13_FX_POZISYONU":     { columns: 10, domainTable: "fx_positions",        rowsRead: 3, ready: 3, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "14_KAPASITE":         { columns: 13, domainTable: "production_parts",    rowsRead: 3, ready: 2, needsReview: 1, rejected: 0, blockedByParent: 0 },
  "15_MALIYET":          { columns: 10, domainTable: "cost_model_items",    rowsRead: 3, ready: 3, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "16_MAKINE_ROI":       { columns: 13, domainTable: "machine_assets",      rowsRead: 2, ready: 2, needsReview: 0, rejected: 0, blockedByParent: 0 },
  "17_KREDI_LIMITLERI":  { columns: 13, domainTable: "credit_facilities",   rowsRead: 2, ready: 2, needsReview: 0, rejected: 0, blockedByParent: 0 },
});

export const GOLDEN_PR_ORACLE = Object.freeze({
  cutoffTimestampIso: CUTOFF_TIMESTAMP_ISO,
  cutoffDateIstanbul: CUTOFF_DATE_ISTANBUL,

  workbookV2_17Sheets: Object.freeze({
    sheetCount: 17,
    columnCount: 200,
    totals: Object.freeze({
      rowsRead: 55,
      ready: 52,
      mapped: 52,
      needsReview: 3,
      rejected: 0,
      blockedByParent: 0,
      issues: 3,
      dryRunRowsUndetermined: 3, // 04_KREDI_TAKSITLERI doğal anahtarlı 3 satır
    }),
    perTableInsertedFirstRun: Object.freeze({
      payments: 5,
      checks: 4,
      loans: 2,
      loan_installments: 3,
      cashflow_lines: 4,
      bank_accounts: 4,
      bank_transactions: 4,
      invoices: 4,
      orders: 2,
      products: 3,
      projects: 2,
      budget_lines: 3,
      fx_positions: 3,
      production_parts: 2,
      cost_model_items: 3,
      machine_assets: 2,
      credit_facilities: 2,
    }),
    sheets: GOLDEN_V2_SHEETS_ORACLE,
  }),

  workbookV2_16Sheets: Object.freeze({
    sheetCount: 16,
    columnCount: 187,
    totals: Object.freeze({
      rowsRead: 53,
      ready: 50,
      mapped: 50,
      needsReview: 3,
      rejected: 0,
      blockedByParent: 0,
      issues: 3,
    }),
  }),

  adversarialWorkbook: Object.freeze({
    schemaDetected: true,
    unknownSheets: ["98_TANIMSIZ_NOTLAR"],
    unknownHeadersOn01: ["Muhasebe Fişi No"],
    totals: Object.freeze({
      rowsRead: 16,
      ready: 1,            // Yalnız ADV-ODM-DUP'un ilk satırı hazır
      needsReview: 2,      // ADV-CEK-MERGE-1 (merged_cell) + ADV-BNK-REVIEW-PARENT (ambiguous_value)
      rejected: 11,        // #REF!, #DIV/0!, dup external_id, merged slave, vade_ay null, ghost ref, bad date, inv mismatch, bad enum, personal roi, overlimit
      blockedByParent: 2,  // 04->03 (rejected parent) + 07->06 (needs_review parent)
    }),
    requiredIssueTypes: Object.freeze([
      "formula_error",
      "merged_cell",
      "unknown_header",
      "unknown_sheet",
      "duplicate_external_id",
      "missing_reference",
      "blocked_by_parent",
      "amount_mismatch",
      "invalid_date",
      "invalid_enum",
      "personal_data_mixed",
    ]),
  }),

  legacyWorkbook: Object.freeze({
    sheetCount: 8,
    paymentCandidatesCount: 4,
    cashflowNov2026: Object.freeze({
      opening: 100000,
      income: 54000,
      expense: 17000,
      delta: 37000,
      closing: 137000,
      identityHolds: true,
    }),
    checksCount: 4,
    duplicateChecksFlagged: 2,
    loanPrincipalTry: 360000,
    loanInstallmentCount: 12,
    capacityPartsCount: 3,
    normalBreakEvenTlPerMin: 15,
    overtimeBreakEvenTlPerMin: 13.3333,
    machineRoiPersonalFlagged: true,
  }),

  bankStatements: Object.freeze({
    accountExternalId: "PR-BNK-TRY-MAIN",
    currency: "TRY",
    openingBalanceTry: 100000,
    lineCount: 4,
    totalInflowTry: 54000,    // 30.000 + 24.000
    totalOutflowTry: -17000,  // -12.000 + -5.000
    netMovementTry: 37000,
    statedClosingBalanceTry: 137000,
    runningBalancesTry: Object.freeze([130000, 118000, 142000, 137000]),
  }),

  smmmMizan: Object.freeze({
    exactMatch: Object.freeze({
      totalRows: 21,
      leafCount: 19,
      nonLeafCount: 2,
      totalDebitTry: 1035200.0,
      totalCreditTry: 1035200.0,
      isSelfBalanced: true,
      parentWarningCount: 0,
      discrepancyGroupCount: 0,
    }),
    discrepancyVariant: Object.freeze({
      totalRows: 21,
      leafCount: 19,
      nonLeafCount: 2,
      totalDebitTry: 980050.0,
      totalCreditTry: 980050.0,
      isSelfBalanced: true,
      parentWarningCount: 0,
      expectedGroupDeltasTry: Object.freeze({
        "102": {
          managementNetTry: 140000.0,
          statutoryNetTry: 139850.0,
          deltaTry: -150.0,
          rootCauseCode: "UNBOOKED_BANK_TXN_OR_FX",
        },
        "120": {
          managementNetTry: 36000.0,
          statutoryNetTry: 26000.0,
          deltaTry: -10000.0,
          rootCauseCode: "CUTOFF_UNBILLED_OR_UNALLOCATED_CASH",
        },
        "103": {
          managementNetTry: 75000.0,
          statutoryNetTry: 30000.0,
          deltaTry: -45000.0,
          rootCauseCode: "ISSUED_CHECK_NOT_DELIVERED_TO_CPA",
        },
        "320": {
          managementNetTry: 18000.0,
          statutoryNetTry: 63000.0,
          deltaTry: 45000.0,
          rootCauseCode: "MISSING_PURCHASE_INVOICE",
        },
      }),
    }),
  }),

  cases: Object.freeze({
    G01: Object.freeze({
      caseId: "G01",
      title: "Tekrar Yükleme, Eşzamanlı Advisory Lock ve İçerik Çatışması",
      expectedDb: Object.freeze({
        firstImportInserted: 52,
        secondIdenticalImportInserted: 0,
        secondIdenticalImportUpdated: 52,
        concurrentAdvisoryLockDistinctEntities: 52,
        mutatedReplayChangedExternalIds: ["PR-ODM-G03-30K", "PR-FTR-G05-10K"],
      }),
      expectedAmounts: Object.freeze({
        originalPaymentTry: 30000.0,
        mutatedPaymentTry: 33500.0,
        paymentConflictDeltaTry: oraMoneyNum(new Big(33500).minus(30000)),
        originalInvoiceTry: 10000.0,
        mutatedInvoiceTry: 12000.0,
        invoiceConflictDeltaTry: oraMoneyNum(new Big(12000).minus(10000)),
      }),
      derivation:
        "Aynı external_id ile 2. ve eşzamanlı koşuda advisory lock (pg_advisory_xact_lock) yeni satır açmaz (52 kayıt korunur). " +
        "Mutated replay dosyasında PR-ODM-G03-30K 30.000 -> 33.500 (+3.500 TRY) ve PR-FTR-G05-10K 10.000 -> 12.000 (+2.000 TRY) fark üretir.",
    }),

    G02: Object.freeze({
      caseId: "G02",
      title: "Eksik (NULL) ve Gerçek Sıfır (0) Ayrımı (BLANK != ZERO)",
      expectedDb: Object.freeze({
        knownRowCount: g02Aggregation.knownCount,
        missingRowCount: g02Aggregation.missingCount,
        explicitZeroRowCount: g02Aggregation.explicitZeroCount,
      }),
      expectedAmounts: Object.freeze({
        knownSumTry: g02Aggregation.knownSumNum,
        knownSumStr: g02Aggregation.knownSumStr,
      }),
      expectedChartPoints: Object.freeze([
        { label: "PR-ODM-G02-NULL", yTry: null, status: "missing" },
        { label: "PR-ODM-G02-ZERO", yTry: 0, status: "known" },
      ]),
      expectedCsvControl: g02Csv,
      derivation:
        "PR-ODM-G02-NULL (null) toplama katılmaz (missingCount = 1); PR-ODM-G02-ZERO (0) gerçek sıfır olarak katılır (knownSum = 0,00 TRY).",
    }),

    G03: Object.freeze({
      caseId: "G03",
      title: "30.000 TRY Anapara, 12.000 TRY Kısmi Ödeme -> 18.000 TRY Kalan ve İptal/Ters Kayıt",
      expectedDb: Object.freeze({
        afterPartialStatus: g03Lifecycle.afterPartialStatus,
        afterReversalStatus: g03Lifecycle.afterReversalStatus,
        auditEventsExpected: g03Lifecycle.auditEventsExpected,
      }),
      expectedAmounts: Object.freeze({
        principalTry: g03Lifecycle.initialRemainingTry,
        partialPaidTry: 12000.0,
        remainingAfterPartialTry: g03Lifecycle.afterPartialRemainingTry,
        remainingAfterReversalTry: g03Lifecycle.afterReversalRemainingTry,
        effectiveLoadAfterCancelTry: g03Lifecycle.afterCancelEffectiveLoadTry,
      }),
      expectedChartPoints: Object.freeze([
        { stage: "initial", expectedTry: 30000, paidTry: 0, remainingTry: 30000 },
        { stage: "after_partial", expectedTry: 30000, paidTry: 12000, remainingTry: 18000 },
        { stage: "after_reversal", expectedTry: 30000, paidTry: 0, remainingTry: 30000 },
      ]),
      derivation: "30.000,00 - 12.000,00 = 18.000,00 TRY kalan ('partial'); ters kayıtta 30.000,00 TRY ('unpaid').",
    }),

    G04: Object.freeze({
      caseId: "G04",
      title: "Haftalık Nakit Zinciri (100.000 + 30.000 - 12.000 = 118.000 TRY) ve FIN-03 Kilidi",
      expectedAmounts: Object.freeze({
        week1OpeningTry: g04Weekly.rows[0].openingBalanceTry,
        week1InflowTry: g04Weekly.rows[0].verifiedInflowTry,
        week1OutflowTry: g04Weekly.rows[0].verifiedOutflowTry,
        week1NetTry: g04Weekly.rows[0].netMovementTry,
        week1ClosingTry: g04Weekly.rows[0].closingBalanceTry,
        week2OpeningTry: g04Weekly.rows[1].openingBalanceTry,
        missingOpeningWeek1ClosingTry: g04MissingOpening.rows[0].closingBalanceTry,
      }),
      expectedChartPoints: g04Weekly.rows.map((r) => ({
        weekStart: r.weekStartIso,
        openingTry: r.openingBalanceTry,
        closingTry: r.closingBalanceTry,
        unknownCount: r.unknownItemCount,
      })),
      fin03MissingOpeningBlocked: g04MissingOpening.fin03Blocked,
      derivation:
        "100.000,00 + 30.000,00 - 12.000,00 = 118.000,00 TRY; 2. haftanın açılışı birebir 118.000,00 TRY. Açılış NULL ise kapanış null ('—') döner.",
    }),

    G05: Object.freeze({
      caseId: "G05",
      title: "20.000 + 10.000 TRY İki Faturaya 24.000 TRY Banka Tahsisi (20.000 + 4.000 -> Kalan 6.000)",
      expectedDb: Object.freeze({
        invoice1StatusAfterAlloc: g05Alloc.afterAllocation[0].status,
        invoice2StatusAfterAlloc: g05Alloc.afterAllocation[1].status,
        allocationRowsActive: 2,
      }),
      expectedAmounts: Object.freeze({
        bankPaymentTry: 24000.0,
        allocatedSumTry: g05Alloc.allocatedSumTry,
        unallocatedRemainderTry: g05Alloc.unallocatedBankRemainderTry,
        invoice1RemainingTry: g05Alloc.afterAllocation[0].remainingTry,
        invoice2RemainingTry: g05Alloc.afterAllocation[1].remainingTry,
        totalRemainingAfterAllocTry: g05Alloc.totalRemainingAfterAllocationTry,
        totalRemainingAfterReversalTry: g05Alloc.totalRemainingAfterReversalTry,
        agingBucketsAfterAllocTry: g05Alloc.agingAfterAllocationTry,
      }),
      derivation:
        "Fatura 1: 20.000 - 20.000 = 0,00 ('paid'); Fatura 2: 10.000 - 4.000 = 6.000,00 ('partial', vadesi 2026-12-10 -> 'current'). Ters tahsiste toplam yeniden 30.000,00 TRY.",
    }),

    G06: Object.freeze({
      caseId: "G06",
      title: "100 USD + 200 TRY: USD=30 Kuruyla 3.200 TRY vs Kursuz Ayrı Döviz Kovası",
      expectedWithRate: Object.freeze({
        pureTrySum: g06WithRate.pureTrySum,
        usdNativeSum: g06WithRate.buckets.USD.knownSum,
        usdTryEquivalent: g06WithRate.buckets.USD.tryEquivalent,
        consolidatedTry: g06WithRate.consolidatedTry,
        missingFxCurrencies: g06WithRate.missingFxCurrencies,
      }),
      expectedWithoutRate: Object.freeze({
        pureTrySum: g06MissingRate.pureTrySum,
        usdNativeSum: g06MissingRate.buckets.USD.knownSum,
        usdTryEquivalent: g06MissingRate.buckets.USD.tryEquivalent,
        consolidatedTry: g06MissingRate.consolidatedTry,
        missingFxCurrencies: g06MissingRate.missingFxCurrencies,
      }),
      expectedAllNullWithoutRate: Object.freeze({
        usdTryEquivalent: g06AllNullWithoutRate.buckets.USD.tryEquivalent,
        consolidatedTry: g06AllNullWithoutRate.consolidatedTry,
        missingFxCurrencies: g06AllNullWithoutRate.missingFxCurrencies,
      }),
      expectedZeroNetWithoutRate: Object.freeze({
        usdNativeSum: g06ZeroNetWithoutRate.buckets.USD.knownSum,
        usdTryEquivalent: g06ZeroNetWithoutRate.buckets.USD.tryEquivalent,
        consolidatedTry: g06ZeroNetWithoutRate.consolidatedTry,
        missingFxCurrencies: g06ZeroNetWithoutRate.missingFxCurrencies,
      }),
      derivation:
        "Kur varken: 200,00 + (100,00 × 30,0000) = 3.200,00 TRY. Kur yokken: TRY=200,00 ve USD=100,00 ayrı; consolidatedTry = null, missingFxCurrencies = ['USD'].",
    }),

    G07: Object.freeze({
      caseId: "G07",
      title: "Europe/Istanbul Gece Yarısı Sınırı, Ay Sonu (28 Şubat/31 Mart) ve VUK Md. 18 Tatil Kayması",
      expectedDates: Object.freeze({
        beforeIstanbulMidnightCivilDate: g07BeforeMidnight,
        afterIstanbulMidnightCivilDate: g07AfterMidnight,
        holiday29OctEffectiveDate: g07Holiday29Oct.effectiveDate,
        cutoffSaturdayEffectiveDate: g07CutoffWeekend.effectiveDate,
        feb2026DueDay31: g07Feb2026Eom,
        mar2026DueDay31: g07Mar2026Eom,
        feb2028LeapDueDay31: g07Feb2028LeapEom,
      }),
      closedPeriodRule: Object.freeze({
        lockedMonth: "2026-11",
        eventAt2026_11_27T20_59Z_Blocked: true,
        eventAt2026_11_30T21_05Z_CivilDate: oraIstanbulCivilDateFromIsoTimestamp("2026-11-30T21:05:00Z"), // 2026-12-01 -> açık dönem!
        eventAt2026_11_30T21_05Z_BlockedByNovLock: false,
      }),
      derivation:
        "UTC 2026-11-27T20:59:59Z = İstanbul 23:59:59 (2026-11-27); 2 sn sonrası 21:00:01Z = İstanbul 00:00:01 (2026-11-28). " +
        "2026-10-29 Cumhuriyet Bayramı -> 2026-10-30 Cuma; 2026-11-28 Cumartesi -> 2026-11-30 Pazartesi.",
    }),

    G08: Object.freeze({
      caseId: "G08",
      title: "Kapasite (450 / 600 dk = %75 Doluluk) ve Birim Maliyet (9.000 TRY / 600 dk = 15 TRY/dk)",
      expectedMetrics: Object.freeze({
        availableMinutes: 600,
        requiredMinutesKnown: g08CapCost.requiredMinutesKnown,
        unmeasuredPartCount: g08CapCost.unmeasuredPartCount,
        utilizationRatio: g08CapCost.utilizationRatio,
        utilizationPct: g08CapCost.utilizationPct,
        spareMinutes: g08CapCost.spareMinutes,
        normalBreakEvenTlPerMin: g08CapCost.breakEvenTlPerMin,
        overtimeBreakEvenTlPerMin: g08Overtime.breakEvenTlPerMin,
        scenarioComparisonVerdict: "mesaili_iyilestiriyor",
        partEconomics: g08CapCost.partEconomics,
      }),
      expectedChartPoints: Object.freeze([
        { partCode: "MAS-FL-100", minutesRequired: 300, unitCostTry: 150, unitPriceTry: 250, unitMarginTry: 100 },
        { partCode: "MAS-ML-200", minutesRequired: 150, unitCostTry: 225, unitPriceTry: 600, unitMarginTry: 375 },
        { partCode: "MAS-KP-300", minutesRequired: null, unitCostTry: null, unitPriceTry: 150, unitMarginTry: null },
      ]),
      derivation:
        "Parça A: 30×(6+4)=300 dk; Parça B: 10×(9+6)=150 dk; toplam = 450 dk. 450 / 600 = %75,00 doluluk. " +
        "9.000,00 TRY / 600 dk = 15,0000 TRY/dk. Mesaili: 11.200 / 840 = 13,3333 TRY/dk (< 15 -> 'mesaili_iyilestiriyor').",
    }),

    G09: Object.freeze({
      caseId: "G09",
      title: "Makine ROI: 120.000 TRY Yatırım, 24.000 TRY Yıllık Net Fayda -> %20 Yalın ROI, 5 Yıl Geri Ödeme",
      expectedFullMachine: g09Full,
      expectedMissingMonthMachine: g09MissingMonth,
      expectedPartialYearMachine: g09PartialYear,
      derivation:
        "DEC-F04-05: 12 × 5.000 = 60.000 TRY yıllık gelir; 12 × 3.000 + 0 = 36.000 TRY yıllık maliyet; net = 24.000 TRY. " +
        "ROI = 24.000 / 120.000 = %20,00; geri ödeme = 120.000 / 24.000 = 5,00 yıl. Eksik ay/gelir NULL iken ROI = null.",
    }),

    G10: Object.freeze({
      caseId: "G10",
      title: "5.000 TRY Çift Taraflı Yevmiye Fişi (Borç=Alacak=5.000) ve Storno Sonrası Net Sıfır Etki",
      expectedLedger: g10Ledger,
      derivation:
        "Orijinal fiş: 770 Borç 5.000,00 / 102.01 Alacak 5.000,00. Storno fişi: 102.01 Borç 5.000,00 / 770 Alacak 5.000,00. " +
        "Birleşik hareket 10.000 Borç = 10.000 Alacak; hesap bazında net bakiye etkisi 0,00 TRY ve 2 fiş kaynak olaya bağlı.",
    }),

    G11: Object.freeze({
      caseId: "G11",
      title: "Sağlayıcı Kesintisi (Rate Limit / Timeout), Worker Yeniden Başlatma, Stale Filigranı ve Tekil İyileşme",
      expectedBehavior: Object.freeze({
        staleThresholdDays: 45,
        sampleStaleAgeDays: 58,
        staleWatermarkRequired: true,
        providerErrorStates: ["rate_limited_429", "upstream_timeout_504"],
        workerRestartDuplicateExecution: 0,
        recoveredSyncEntityMultiplier: 1, // Tekrar başarılı olduğunda çift kayıt oluşmaz (1×)
      }),
      derivation:
        "DEC-F04-11: Son geçerli veri yaşı 58 gün > 45 gün eşiği -> [STALE DATA WATERMARK] zorunlu. " +
        "429/timeout sonrası worker yeniden kalktığında aynı cursor/idempotency anahtarıyla tek iş sonucu üretilir.",
    }),

    G12: Object.freeze({
      caseId: "G12",
      title: "Bağımsız Yedek Kopyasından İzole Geri Yükleme (DB + Belge Kasası + SHA-256 + Grafik Paritesi)",
      expectedRestoreParity: Object.freeze({
        restoredV2MappedRows: 52,
        restoredMainBankClosingTry: 137000.0,
        restoredMizanBalancedTry: 1035200.0,
        documentVaultChecksumVerified: true,
        samePhysicalDiskAcceptedAsOffDevice: false,
      }),
      derivation:
        "Plan §4 F9.2 & Ek B G12: İzole restore sonrası login, belge açılışı (SHA-256 doğrulamalı) ve ana kasa/mizan/grafik " +
        "toplamları (137.000,00 TRY banka, 1.035.200,00 TRY mizan, 52 domain kaydı) kaynak kesitle birebir aynıdır.",
    }),
  }),

  date1904Workbook: Object.freeze({
    date1904Property: true,
    epochOffsetDays: EXCEL_DATE1904_OFFSET_DAYS,
    targetIsoDate: "2026-11-30",
    serial1904: 44894,
    serial1900: 46356,
    expectedIsoWhen1904Aware: oraExcelSerialToIso(44894, true),
    misreadIsoUnder1900Epoch: oraExcelSerialToIso(44894, false),
  }),
});
