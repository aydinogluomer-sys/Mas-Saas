// Production capacity & cost rules (Phase 7 + F2.7 Machine ROI). Pure & deterministic — sources:
// docs/calculation-rules.md §Capacity/cost + .claude/skills/mas-cost-capacity-analyst + DEC-F04-05 (G09).
// ANALYTICS ONLY: outputs are planning estimates, never accounting truth. null stays
// null (never 0); stale rates and missing operation time are FLAGGED, never fixed.

import {
  add,
  divOrNull,
  money,
  mul,
  rate,
  rateOrNull,
  roundMoney,
  sub,
  toDecimal,
  toDecimalOrNull,
  zero,
  type Decimal,
} from "@/lib/money";

const round4 = (d: Decimal): number => Number(d.round(4).toFixed(4));
const round4OrNull = (d: Decimal | null): number | null => (d === null ? null : round4(d));

/** Effective monthly minutes = machines × per-machine monthly minutes × efficiency.
 *  Any null input ⇒ null (unknown capacity, never silently 0). */
export function effectiveMinutes(
  machineCount: number | null,
  monthlyMinutesPerMachine: number | null,
  efficiency: number | null,
): number | null {
  if (machineCount == null || monthlyMinutesPerMachine == null || efficiency == null) return null;
  if (!Number.isFinite(machineCount) || !Number.isFinite(monthlyMinutesPerMachine) || !Number.isFinite(efficiency)) {
    return null;
  }
  return round4(mul(mul(machineCount, monthlyMinutesPerMachine), efficiency));
}

/** Utilization = demanded minutes ÷ effective capacity minutes. */
export function utilizationRate(demandMinutes: number | null, effMinutes: number | null): number | null {
  if (demandMinutes == null || effMinutes == null || effMinutes === 0) return null;
  if (!Number.isFinite(demandMinutes) || !Number.isFinite(effMinutes)) return null;
  return round4OrNull(divOrNull(demandMinutes, effMinutes));
}

/** Break-even TL/dk = allocated monthly fixed cost ÷ effective monthly minutes. */
export function breakEvenTLPerMin(monthlyCost: number | null, effMinutes: number | null): number | null {
  if (monthlyCost == null || effMinutes == null || effMinutes === 0) return null;
  if (!Number.isFinite(monthlyCost) || !Number.isFinite(effMinutes)) return null;
  return round4OrNull(divOrNull(monthlyCost, effMinutes));
}

/** Capacity gap = effective − demanded minutes (positive ⇒ idle, negative ⇒ over-committed). */
export function capacityGap(effMinutes: number | null, demandMinutes: number | null): number | null {
  if (effMinutes == null || demandMinutes == null) return null;
  if (!Number.isFinite(effMinutes) || !Number.isFinite(demandMinutes)) return null;
  return round4(sub(effMinutes, demandMinutes));
}

/** Theoretical monthly revenue = effective minutes × blended TL/dk (source-computed rate). */
export function theoreticalRevenue(effMinutes: number | null, tlPerMin: number | null): number | null {
  if (effMinutes == null || tlPerMin == null) return null;
  if (!Number.isFinite(effMinutes) || !Number.isFinite(tlPerMin)) return null;
  return money(mul(effMinutes, tlPerMin));
}

/* ── normal vs overtime/mesaili comparison ── */

export interface ScenarioModel {
  scenario: "normal" | "overtime";
  effMinutes: number | null;
  monthlyCost: number | null;
  breakEvenTLPerMin: number | null;
  efficiency: number | null;
}

export interface ScenarioComparison {
  minutesDelta: number | null; // overtime − normal effective minutes
  costDelta: number | null; // overtime − normal monthly cost
  breakEvenDelta: number | null; // overtime − normal break-even TL/dk
  verdict: "mesaili_iyilestiriyor" | "mesaili_kotulestiriyor" | "belirsiz";
}

/**
 * Compares overtime against normal on the same part mix. Verdict is by break-even:
 * a LOWER overtime TL/dk means overtime lowers unit cost (improves); higher = worsens.
 * Any unknown side ⇒ 'belirsiz' (honest, never guessed).
 */
export function compareScenarios(normal: ScenarioModel, overtime: ScenarioModel): ScenarioComparison {
  const minutesDelta =
    normal.effMinutes != null && overtime.effMinutes != null
      ? round4(sub(overtime.effMinutes, normal.effMinutes))
      : null;
  const costDelta =
    normal.monthlyCost != null && overtime.monthlyCost != null
      ? money(sub(overtime.monthlyCost, normal.monthlyCost))
      : null;
  const breakEvenDelta =
    normal.breakEvenTLPerMin != null && overtime.breakEvenTLPerMin != null
      ? round4(sub(overtime.breakEvenTLPerMin, normal.breakEvenTLPerMin))
      : null;
  let verdict: ScenarioComparison["verdict"] = "belirsiz";
  if (breakEvenDelta != null) verdict = breakEvenDelta < 0 ? "mesaili_iyilestiriyor" : breakEvenDelta > 0 ? "mesaili_kotulestiriyor" : "belirsiz";
  return { minutesDelta, costDelta, breakEvenDelta, verdict };
}

/* ── part profitability ── */

export interface PartInput {
  code: string | null;
  name: string;
  quantity: number | null;
  tornaMinutesPerUnit: number | null;
  frezeMinutesPerUnit: number | null;
  otherOperationMinutesPerUnit?: number | null;
  unitMaterialCostTry?: number | null;
  revenue: number | null; // source FİYAT (total for the qty)
}

export interface PartProfitability {
  tornaTotalMinutes: number | null;
  frezeTotalMinutes: number | null;
  otherTotalMinutes?: number | null;
  estimatedTornaCost: number | null;
  estimatedFrezeCost: number | null;
  estimatedOtherOpCost?: number | null;
  estimatedMaterialCost?: number | null;
  estimatedTotalCost: number | null;
  estimatedRevenue: number | null;
  estimatedMargin: number | null;
  marginRate: number | null;
  missingOperationTime: boolean;
  confidence: "estimated" | "needs_review";
}

/**
 * Part cost = total operation minutes × break-even TL/dk (per operation rate) + BOM 710 material cost.
 * Missing ALL operation times ⇒ flagged + confidence needs_review; the row is
 * still produced (traceable), amounts stay null where source is null.
 */
export function partProfitability(
  part: PartInput,
  tornaTLPerMin: number | null,
  frezeTLPerMin: number | null,
  otherTLPerMin?: number | null,
): PartProfitability {
  const qty = part.quantity != null && Number.isFinite(part.quantity) ? part.quantity : null;
  const hasExplicitOtherOp =
    part.otherOperationMinutesPerUnit != null && Number.isFinite(part.otherOperationMinutesPerUnit);
  const tornaTotalDec =
    part.tornaMinutesPerUnit != null && Number.isFinite(part.tornaMinutesPerUnit) && qty != null
      ? mul(part.tornaMinutesPerUnit, qty)
      : null;
  const frezeTotalDec =
    part.frezeMinutesPerUnit != null && Number.isFinite(part.frezeMinutesPerUnit) && qty != null
      ? mul(part.frezeMinutesPerUnit, qty)
      : null;
  const otherTotalDec =
    hasExplicitOtherOp && qty != null ? mul(part.otherOperationMinutesPerUnit as number, qty) : null;

  const tornaTotal = tornaTotalDec != null ? rate(tornaTotalDec) : null;
  const frezeTotal = frezeTotalDec != null ? rate(frezeTotalDec) : null;
  const otherTotal = otherTotalDec != null ? rate(otherTotalDec) : null;

  const fallbackOpRate = otherTLPerMin ?? frezeTLPerMin ?? tornaTLPerMin ?? null;
  const tornaCostDec =
    tornaTotalDec != null && tornaTLPerMin != null && Number.isFinite(tornaTLPerMin)
      ? mul(tornaTotalDec, tornaTLPerMin)
      : null;
  const frezeCostDec =
    frezeTotalDec != null && frezeTLPerMin != null && Number.isFinite(frezeTLPerMin)
      ? mul(frezeTotalDec, frezeTLPerMin)
      : null;
  const otherCostDec =
    otherTotalDec != null && fallbackOpRate != null && Number.isFinite(fallbackOpRate)
      ? mul(otherTotalDec, fallbackOpRate)
      : null;
  const materialCostDec =
    part.unitMaterialCostTry != null &&
    Number.isFinite(part.unitMaterialCostTry) &&
    part.unitMaterialCostTry > 0 &&
    qty != null
      ? mul(part.unitMaterialCostTry, qty)
      : null;

  const tornaCost = tornaCostDec != null ? money(tornaCostDec) : null;
  const frezeCost = frezeCostDec != null ? money(frezeCostDec) : null;
  const otherCost = otherCostDec != null ? money(otherCostDec) : null;
  const materialCost = materialCostDec != null ? money(materialCostDec) : null;

  const hasAnyShopCost = tornaCostDec != null || frezeCostDec != null || otherCostDec != null;
  const totalCostDec = !hasAnyShopCost
    ? null
    : add(
        add(add(tornaCostDec ?? zero(), frezeCostDec ?? zero()), otherCostDec ?? zero()),
        materialCostDec ?? zero(),
      );
  const totalCost = totalCostDec != null ? money(totalCostDec) : null;

  const revenue = part.revenue != null && Number.isFinite(part.revenue) ? money(part.revenue) : null;
  const margin = totalCost != null && revenue != null ? money(sub(revenue, totalCost)) : null;
  const marginRate =
    margin != null && revenue != null && revenue !== 0 ? rateOrNull(divOrNull(margin, revenue)) : null;
  const missingOperationTime =
    part.tornaMinutesPerUnit == null && part.frezeMinutesPerUnit == null && !hasExplicitOtherOp;
  const needsReview = missingOperationTime || totalCost == null || revenue == null;
  return {
    tornaTotalMinutes: tornaTotal,
    frezeTotalMinutes: frezeTotal,
    ...(otherTotal != null && part.otherOperationMinutesPerUnit! > 0 ? { otherTotalMinutes: otherTotal } : {}),
    estimatedTornaCost: tornaCost,
    estimatedFrezeCost: frezeCost,
    ...(otherCost != null && part.otherOperationMinutesPerUnit! > 0 ? { estimatedOtherOpCost: otherCost } : {}),
    ...(materialCost != null ? { estimatedMaterialCost: materialCost } : {}),
    estimatedTotalCost: totalCost,
    estimatedRevenue: revenue,
    estimatedMargin: margin,
    marginRate,
    missingOperationTime,
    confidence: needsReview ? "needs_review" : "estimated",
  };
}

/* ── price margin: customer TL/dk price vs break-even TL/dk (decision-first) ── */

export interface PriceMargin {
  breakEven: number | null;
  price: number | null;
  margin: number | null; // price − break-even (TL/dk)
  marginRate: number | null; // margin / price
  loss: boolean; // price below break-even ⇒ selling at a loss
}

/**
 * Margin of a customer contract rate (freze/torna TL/dk) over the blended break-even.
 * null-safe: any unknown side ⇒ null margin (never assumed 0). `loss` flags a price that
 * fails to cover the break-even — the sharpest capacity/cost signal for the operator.
 */
export function priceMargin(breakEven: number | null, price: number | null): PriceMargin {
  if (breakEven == null || price == null || !Number.isFinite(breakEven) || !Number.isFinite(price)) {
    return { breakEven, price, margin: null, marginRate: null, loss: false };
  }
  const marginDec = sub(price, breakEven);
  const margin = rate(marginDec);
  return {
    breakEven,
    price,
    margin,
    marginRate: price !== 0 ? rateOrNull(divOrNull(marginDec, price)) : null,
    loss: marginDec.lt(0),
  };
}

/* ── machine ROI (always needs_review until a human confirms) ── */

export interface RoiInput {
  revenue: number | null;
  cost: number | null;
  tax: number | null;
}
export interface RoiSnapshot {
  remaining: number | null;
  netAfterTax: number | null;
  confidence: "needs_review";
}

/** ROI is never trusted automatically (source `tablo` mixes personal/company data). */
export function machineRoi(input: RoiInput): RoiSnapshot {
  const remaining = input.revenue != null && input.cost != null ? input.revenue - input.cost : null;
  const netAfterTax = remaining != null && input.tax != null ? remaining - input.tax : remaining;
  return { remaining, netAfterTax, confidence: "needs_review" };
}

/* ── F2.7 · V2 16_MAKINE_ROI Annualization, Partial-Year & G09 Contract (DEC-F04-05) ── */

export type MachinePeriodBasis = "full_12m_run_rate" | "partial_year";

export type MachineRoiMissingField =
  | "alis_bedeli"
  | "aylik_gelir"
  | "aylik_operasyon_maliyeti";

export type MachineRoiApplicability =
  | "applicable_full_run_rate"
  | "incomplete_monthly_basis"
  | "partial_year_incomplete"
  | "non_positive_net_benefit"
  | "unrated_foreign_currency";

export interface MachinePeriodResolution {
  periodBasis: MachinePeriodBasis;
  activeMonthsInYear: number;
  purchaseYear: number | null;
  purchaseMonth: number | null;
}

export interface MachineAnnualizedRoiInput {
  purchaseCost: number | string | null;
  monthlyRevenue: number | string | null;
  monthlyOperatingCost: number | string | null;
  annualMaintenanceCost?: number | string | null;
  purchaseDate?: string | null;
  evaluationYear?: number;
  observedMonthsCount?: number;
  currency?: string | null;
  fxRateToTry?: number | string | null;
}

export interface MachineAnnualizedRoiEvaluation {
  currency: string;
  fxRateUsed: number | null;
  missingFxRate: boolean;
  evaluationYear: number;
  periodBasis: MachinePeriodBasis;
  activeMonthsInYear: number;
  missingFields: MachineRoiMissingField[];
  purchaseCostTry: number | null;
  annualRevenueTry: number | null;
  annualCostTry: number | null;
  annualOperatingNetTry: number | null;
  annualNetBenefitTry: number | null;
  partialYearRevenueTry: number | null;
  partialYearCostTry: number | null;
  partialYearNetTry: number | null;
  simpleRoiRatio: number | null;
  simpleRoiPct: number | null;
  paybackYears: number | null;
  paybackMonths: number | null;
  reviewStatus: "ready" | "needs_review";
  snapshotConfidence: "calculated" | "needs_review";
  applicability: MachineRoiApplicability;
  comparisonNote: string | null;
}

function roundMoneyNum(value: Decimal): number {
  return roundMoney(value).toNumber();
}

function roundRatio4Num(value: Decimal): number {
  return Number(value.round(4).toFixed(4));
}

function toBigOrNull(value: number | string | null | undefined): Decimal | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  try {
    return toDecimalOrNull(value);
  } catch {
    return null;
  }
}

/**
 * Distinguishes a full 12-month operating year (`full_12m_run_rate`) from a mid-year / future
 * acquisition (`partial_year`, `< 12` active months in `evaluationYear`).
 * - Purchased prior to `evaluationYear` or in January (`YYYY-01-DD`) of `evaluationYear`: 12 active months (`full_12m_run_rate`).
 * - Purchased in months `02..12` of `evaluationYear`: `13 - month` (`1..11`) active months (`partial_year`).
 * - Purchased after `evaluationYear`: `0` active months in `evaluationYear` (`partial_year`).
 */
export function resolveMachinePeriodBasis(
  purchaseDateIso: string | null | undefined,
  evaluationYear: number,
): MachinePeriodResolution {
  if (!purchaseDateIso) {
    return {
      periodBasis: "full_12m_run_rate",
      activeMonthsInYear: 12,
      purchaseYear: null,
      purchaseMonth: null,
    };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(purchaseDateIso.trim());
  if (!m) {
    return {
      periodBasis: "full_12m_run_rate",
      activeMonthsInYear: 12,
      purchaseYear: null,
      purchaseMonth: null,
    };
  }
  const purchaseYear = Number(m[1]);
  const purchaseMonth = Number(m[2]);
  if (purchaseMonth < 1 || purchaseMonth > 12) {
    return {
      periodBasis: "full_12m_run_rate",
      activeMonthsInYear: 12,
      purchaseYear: null,
      purchaseMonth: null,
    };
  }
  if (purchaseYear < evaluationYear) {
    return {
      periodBasis: "full_12m_run_rate",
      activeMonthsInYear: 12,
      purchaseYear,
      purchaseMonth,
    };
  }
  if (purchaseYear > evaluationYear) {
    return {
      periodBasis: "partial_year",
      activeMonthsInYear: 0,
      purchaseYear,
      purchaseMonth,
    };
  }
  const activeMonths = 12 - purchaseMonth + 1;
  return {
    periodBasis: activeMonths < 12 ? "partial_year" : "full_12m_run_rate",
    activeMonthsInYear: activeMonths,
    purchaseYear,
    purchaseMonth,
  };
}

/**
 * Exact Big.js V2 Machine ROI evaluator (`DEC-F04-05` & `G09`, `BLANK != ZERO`):
 * - `annualRevenueTry = monthlyRevenue !== null ? 12 × monthlyRevenue : null`
 * - `annualCostTry = monthlyOperatingCost !== null ? 12 × monthlyOperatingCost + coalesce(annualMaintenanceCost, 0) : null`
 * - Never assumes 0 for null revenue/cost and never sums unrated foreign currencies 1:1 into TRY.
 * - Preserves steady-state 12m annual run-rate while explicitly exposing partial-year (`< 12` active months) comparison metrics.
 */
export function evaluateMachineAnnualizedRoi(
  input: MachineAnnualizedRoiInput,
): MachineAnnualizedRoiEvaluation {
  const currencyRaw = String(input.currency ?? "TRY").trim().toUpperCase();
  const currency = /^[A-Z]{3}$/.test(currencyRaw) ? currencyRaw : "TRY";
  const evaluationYear = input.evaluationYear ?? new Date().getUTCFullYear();
  const period = resolveMachinePeriodBasis(input.purchaseDate, evaluationYear);

  const capexBig = toBigOrNull(input.purchaseCost);
  const monthlyRevBig = toBigOrNull(input.monthlyRevenue);
  const monthlyOpCostBig = toBigOrNull(input.monthlyOperatingCost);
  const annualMaintBig = toBigOrNull(input.annualMaintenanceCost) ?? toDecimal(0);

  const missingFields: MachineRoiMissingField[] = [];
  if (capexBig === null) missingFields.push("alis_bedeli");
  if (monthlyRevBig === null) missingFields.push("aylik_gelir");
  if (monthlyOpCostBig === null) missingFields.push("aylik_operasyon_maliyeti");

  if (input.observedMonthsCount !== undefined && input.observedMonthsCount < 12) {
    const obsMonths = Math.max(0, Math.trunc(input.observedMonthsCount));
    return {
      currency,
      fxRateUsed: currency === "TRY" ? 1 : null,
      missingFxRate: false,
      evaluationYear,
      periodBasis: "partial_year",
      activeMonthsInYear: obsMonths,
      missingFields,
      purchaseCostTry: null,
      annualRevenueTry: null,
      annualCostTry: null,
      annualOperatingNetTry: null,
      annualNetBenefitTry: null,
      partialYearRevenueTry: null,
      partialYearCostTry: null,
      partialYearNetTry: null,
      simpleRoiRatio: null,
      simpleRoiPct: null,
      paybackYears: null,
      paybackMonths: null,
      reviewStatus: "needs_review",
      snapshotConfidence: "needs_review",
      applicability: "partial_year_incomplete",
      comparisonNote: `Gözlemlenen dönem ${obsMonths}/12 ay (eksik gözlem yılı; yalın yıllık ROI uygulanmadı).`,
    };
  }

  let fxFactor = toDecimal(1);
  let fxRateUsed: number | null = 1;
  if (currency !== "TRY") {
    const rateBig = toBigOrNull(input.fxRateToTry);
    if (rateBig === null || rateBig.lte(0)) {
      return {
        currency,
        fxRateUsed: null,
        missingFxRate: true,
        evaluationYear,
        periodBasis: period.periodBasis,
        activeMonthsInYear: period.activeMonthsInYear,
        missingFields,
        purchaseCostTry: null,
        annualRevenueTry: null,
        annualCostTry: null,
        annualOperatingNetTry: null,
        annualNetBenefitTry: null,
        partialYearRevenueTry: null,
        partialYearCostTry: null,
        partialYearNetTry: null,
        simpleRoiRatio: null,
        simpleRoiPct: null,
        paybackYears: null,
        paybackMonths: null,
        reviewStatus: "needs_review",
        snapshotConfidence: "needs_review",
        applicability: "unrated_foreign_currency",
        comparisonNote: `${currency} para birimi için güncel TCMB döviz kuru yok; 1:1 TRY çevrimi yapılmadı.`,
      };
    }
    fxFactor = rateBig;
    fxRateUsed = roundRatio4Num(rateBig);
  }

  const purchaseCostDec =
    capexBig !== null ? roundMoney(capexBig.times(fxFactor)) : null;
  const annualRevDec =
    monthlyRevBig !== null
      ? roundMoney(monthlyRevBig.times(12).times(fxFactor))
      : null;
  const annualCostDec =
    monthlyOpCostBig !== null
      ? roundMoney(
          monthlyOpCostBig
            .times(12)
            .plus(annualMaintBig)
            .times(fxFactor),
        )
      : null;

  const operatingNetDec =
    annualRevDec !== null && annualCostDec !== null
      ? roundMoney(annualRevDec.minus(annualCostDec))
      : null;

  let partialYearRevenueTry: number | null = null;
  let partialYearCostTry: number | null = null;
  let partialYearNetTry: number | null = null;
  if (period.periodBasis === "partial_year") {
    const mCount = period.activeMonthsInYear;
    const pRevDec =
      monthlyRevBig !== null
        ? roundMoney(monthlyRevBig.times(mCount).times(fxFactor))
        : null;
    const pCostDec =
      monthlyOpCostBig !== null
        ? roundMoney(
            monthlyOpCostBig
              .times(mCount)
              .plus(annualMaintBig.times(mCount).div(12))
              .times(fxFactor),
          )
        : null;
    partialYearRevenueTry = pRevDec !== null ? roundMoneyNum(pRevDec) : null;
    partialYearCostTry = pCostDec !== null ? roundMoneyNum(pCostDec) : null;
    partialYearNetTry =
      pRevDec !== null && pCostDec !== null ? roundMoneyNum(pRevDec.minus(pCostDec)) : null;
  }

  const partialNote =
    period.periodBasis === "partial_year"
      ? `Kısmi yıl (${evaluationYear} içinde ${period.activeMonthsInYear}/12 aktif ay; karşılaştırma için 12 ay yıllıklandırılmış çalışma hızı baz alındı)`
      : null;

  if (purchaseCostDec === null || annualRevDec === null || annualCostDec === null) {
    const missingNote =
      missingFields.length > 0 ? `Eksik alan: ${missingFields.join(", ")}` : null;
    const combinedNote = [partialNote, missingNote].filter(Boolean).join(" · ") || null;
    return {
      currency,
      fxRateUsed,
      missingFxRate: false,
      evaluationYear,
      periodBasis: period.periodBasis,
      activeMonthsInYear: period.activeMonthsInYear,
      missingFields,
      purchaseCostTry: purchaseCostDec !== null ? roundMoneyNum(purchaseCostDec) : null,
      annualRevenueTry: annualRevDec !== null ? roundMoneyNum(annualRevDec) : null,
      annualCostTry: annualCostDec !== null ? roundMoneyNum(annualCostDec) : null,
      annualOperatingNetTry: operatingNetDec !== null ? roundMoneyNum(operatingNetDec) : null,
      annualNetBenefitTry: null,
      partialYearRevenueTry,
      partialYearCostTry,
      partialYearNetTry,
      simpleRoiRatio: null,
      simpleRoiPct: null,
      paybackYears: null,
      paybackMonths: null,
      reviewStatus: "needs_review",
      snapshotConfidence: "needs_review",
      applicability: "incomplete_monthly_basis",
      comparisonNote: combinedNote,
    };
  }

  const netDec = operatingNetDec!;
  const purchaseCostTry = roundMoneyNum(purchaseCostDec);
  const annualRevenueTry = roundMoneyNum(annualRevDec);
  const annualCostTry = roundMoneyNum(annualCostDec);
  const annualNetBenefitTry = roundMoneyNum(netDec);

  if (purchaseCostDec.lte(0) || netDec.lte(0)) {
    const nonPosRoiRatio = purchaseCostDec.gt(0) ? roundRatio4Num(netDec.div(purchaseCostDec)) : null;
    const nonPosRoiPct =
      purchaseCostDec.gt(0) ? roundMoneyNum(netDec.div(purchaseCostDec).times(100)) : null;
    const hasValidCapex = purchaseCostDec.gt(0);
    return {
      currency,
      fxRateUsed,
      missingFxRate: false,
      evaluationYear,
      periodBasis: period.periodBasis,
      activeMonthsInYear: period.activeMonthsInYear,
      missingFields,
      purchaseCostTry,
      annualRevenueTry,
      annualCostTry,
      annualOperatingNetTry: annualNetBenefitTry,
      annualNetBenefitTry,
      partialYearRevenueTry,
      partialYearCostTry,
      partialYearNetTry,
      simpleRoiRatio: nonPosRoiRatio,
      simpleRoiPct: nonPosRoiPct,
      paybackYears: null,
      paybackMonths: null,
      reviewStatus: hasValidCapex ? "ready" : "needs_review",
      snapshotConfidence: hasValidCapex ? "calculated" : "needs_review",
      applicability: "non_positive_net_benefit",
      comparisonNote: partialNote,
    };
  }

  const simpleRoiRatio = roundRatio4Num(netDec.div(purchaseCostDec));
  const simpleRoiPct = roundMoneyNum(netDec.div(purchaseCostDec).times(100));
  const paybackYears = roundMoneyNum(purchaseCostDec.div(netDec));
  const paybackMonths = roundMoneyNum(purchaseCostDec.div(netDec).times(12));

  return {
    currency,
    fxRateUsed,
    missingFxRate: false,
    evaluationYear,
    periodBasis: period.periodBasis,
    activeMonthsInYear: period.activeMonthsInYear,
    missingFields,
    purchaseCostTry,
    annualRevenueTry,
    annualCostTry,
    annualOperatingNetTry: annualNetBenefitTry,
    annualNetBenefitTry,
    partialYearRevenueTry,
    partialYearCostTry,
    partialYearNetTry,
    simpleRoiRatio,
    simpleRoiPct,
    paybackYears,
    paybackMonths,
    reviewStatus: "ready",
    snapshotConfidence: "calculated",
    applicability: "applicable_full_run_rate",
    comparisonNote: partialNote,
  };
}

/* ── theoretical vs actual revenue gap (capacity revenue vs cashflow income) ── */

export function revenueGap(theoretical: number | null, actual: number | null): {
  gap: number | null;
  ratio: number | null;
  flagged: boolean;
} {
  if (theoretical == null || actual == null || !Number.isFinite(theoretical) || !Number.isFinite(actual)) {
    return { gap: null, ratio: null, flagged: false };
  }
  const gap = money(sub(theoretical, actual));
  const ratio = theoretical !== 0 ? rateOrNull(divOrNull(actual, theoretical)) : null;
  // flag when actual realises less than 60% of theoretical capacity revenue
  return { gap, ratio, flagged: ratio != null && ratio < 0.6 };
}

/* ── deterministic insight text (NOT AI; never mutates) ── */

export interface InsightInput {
  utilization: number | null;
  comparison: ScenarioComparison | null;
  revenueGapRatio: number | null;
  isStaleRate: boolean;
  missingPartCount: number;
  totalPartCount: number;
}

export function buildInsights(i: InsightInput): string[] {
  const out: string[] = [];
  if (i.utilization != null && i.utilization > 1)
    out.push(`Talep kapasiteyi aşıyor (kullanım %${(i.utilization * 100).toFixed(0)}) — mesai/ek vardiya gerekli.`);
  else if (i.utilization != null && i.utilization < 0.6)
    out.push(`Kapasite kullanım açığı yüksek (kullanım %${(i.utilization * 100).toFixed(0)}).`);
  if (i.comparison?.verdict === "mesaili_iyilestiriyor")
    out.push("Mesaili model birim maliyeti azaltıyor (başabaş TL/dk düşüyor).");
  else if (i.comparison?.verdict === "mesaili_kotulestiriyor")
    out.push("Mesaili model birim maliyeti artırıyor (başabaş TL/dk yükseliyor).");
  if (i.revenueGapRatio != null && i.revenueGapRatio < 0.6)
    out.push(`Teorik gelir ile gerçekleşen gelir arasında büyük fark var (gerçekleşme %${(i.revenueGapRatio * 100).toFixed(0)}).`);
  if (i.isStaleRate) out.push("Stale-rate risk: kapasite oranları eski tarife (2023) — güncellenene dek tahmin.");
  if (i.totalPartCount > 0 && i.missingPartCount > 0)
    out.push(`Eksik kaynak verisi nedeniyle hesap güveni düşük: ${i.missingPartCount}/${i.totalPartCount} parçada işlem süresi eksik.`);
  if (out.length === 0) out.push("Belirgin kapasite/maliyet uyarısı yok (analitik tahmin).");
  return out;
}
