/**
 * Dalga 2B (`M-50`, `M-52`, `M-53`) — Birleşik 13 Haftalık Dinamik Senaryo Motoru (`unified-engine.ts`).
 *
 * Tek birleşik simülasyon zinciri:
 *   Canlı 13H Nakit Tahmini (`rolling-13w-engine`)
 * + Canlı YP Açık Pozisyon (`live_fx_exposure_v`)
 * + Canlı BOM Döviz Hammadde Hassasiyeti (`loadBomSummaries`)
 * + Onaylı Dış Varsayımlar (`external_assumptions`)
 * + Kullanılabilir Rotatif Kredi Limitleri (`credit_facilities`)
 *   ↓
 * Haftalar 1..13 boyunca eşzamanlı:
 *   1. Kur Şoku (`fxShockPct`): YP kasa/banka, YP alacak/borç, YP kredi taksitleri ve YP BOM alımlarını değerler,
 *   2. Tahsilat Gecikmesi (`collectionDelayDays`) & Tedarikçi Vade Uzatma (`paymentDelayDays`):
 *      13. haftanın ötesine taşan tahsilatları ASLA yok etmez; `deferred_receivables_carryover` olarak kaydeder!
 *   3. Satış Hacim Şoku (`revenueDeltaPct`) & Maliyet Fiyat Geçişi (`passThroughPct`),
 *   4. Otomatik Rotatif Limit Çekimi (`auto_facility_draw`): Haftalık kapanış `minCashBufferTry` altına
 *      düştüğünde kalan kredi limitinden otomatik çeker, haftalık `780` ek faiz + `%5 BSMV` + `KKDF`
 *      (`incremental_interest_tax`) hesaplar, proforma `EBITDA` / `projected_dscr` ve `covenant_breach` üretir.
 *
 * Sıfır kayan nokta: tüm parasal/oran hesapları `Big.js` (`@/lib/money`) ile yürütülür.
 */

import type { Pool } from "pg";
import { z } from "zod";
import { loadApprovedExternalAssumptions } from "@/lib/external-assumptions/engine";
import { audit } from "@/lib/audit";
import { buildAutoSeeded13WeekForecast } from "@/lib/cashflow/rolling-13w-engine";
import { DomainError } from "@/lib/domain-error";
import { decimal, intOrNull, money, moneyOrNull, rateOrNull, roundMoney } from "@/lib/money";
import { loadBomSummaries } from "@/lib/production/bom";
import { istanbulDateISO } from "@/lib/reports/rules";
import { parseOrThrow } from "@/lib/validation";
import {
  evaluateScenarioFreshness,
  loadLiveSourceWatermark,
  type ScenarioBaselineFreshness,
  type ScenarioBaselineSnapshot,
} from "./engine";
import { isValidScenarioUuid } from "./rules";

function isMissingRelationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703" || code === "3F000";
}

export interface UnifiedBaselineWeekInput {
  weekIndex: number;
  weekStart: string;
  baselineInflow: number;
  baselineOutflow: number;
  /** Sözleşmesel sert çıkışlar (kredi taksiti + vergi/SGK): `paymentDelayDays` ile ötelenmez. */
  hardOutflow?: number;
  baselineClosingCash: number | null;
  /** İlgili haftadaki YP tahsilatların baz TL karşılığı */
  fxReceivableInflowTry?: number;
  /** İlgili haftadaki YP tedarikçi borç/çek çıkışlarının baz TL karşılığı */
  fxPayableOutflowTry?: number;
  /** İlgili haftadaki YP kredi taksitlerinin baz TL karşılığı */
  fxLoanOutflowTry?: number;
  /** İlgili haftadaki ithal/YP BOM hammadde alımlarının baz TL karşılığı */
  bomFxOutflowTry?: number;
}

export interface UnifiedScenarioParams {
  fxShockPct: number;
  collectionDelayDays: number;
  paymentDelayDays: number;
  revenueDeltaPct: number;
  passThroughPct: number;
  expenseDeltaPct?: number;
  /** Yıllık kredi ve rotatif limit faiz şoku (puan, örn. `+12` -> yıllık `+%12` faiz artışı) */
  loanInterestShockPct?: number;
  /** İmalat kapasite / vardiya kullanım değişimi (%, örn. `-15` -> `-%15` kapasite düşüşü) */
  capacityUtilizationDeltaPct?: number;
  minCashBufferTry: number;
  autoDrawFacility: boolean;
}

export interface UnifiedScenarioSimulationInput {
  baselineWeeks: UnifiedBaselineWeekInput[];
  openingCashTry: number | null;
  /** YP kasa/banka varlıklarının baz TL karşılığı (`fxShockPct` ile 1. haftada değerlenir) */
  fxCashBankNetTry: number;
  availableFacilityHeadroomTry: number;
  /** Yıllık ağırlıklı rotatif kredi faiz oranı (ondalık: örn. `%48` -> `0.48`) */
  weightedFacilityAnnualRate: number;
  /** Aktif kredilerin kalan anapara toplamı (`loanInterestShockPct` değişken faiz şoku bazı, TL) */
  activeLoanPrincipalTry?: number;
  /** BSMV oranı (varsayılan `0.05` = `%5`) */
  bsmvRate?: number;
  /** KKDF oranı (ticari kredilerde varsayılan `0`) */
  kkdfRate?: number;
  baselineAnnualizedEbitdaTry: number | null;
  baselineAnnualDebtServiceTry: number;
  /** Yıllık YP kredi borç servisinin baz TL karşılığı (`fxShockPct` ile DSCR paydasını etkiler) */
  fxAnnualDebtServiceTry?: number;
  minDscrThreshold?: number;
  minCashCovenantTry?: number | null;
  /** `FIN-03`: Yabancı para kasa/banka hesaplarında `opening_balance IS NULL` kaydı var mı? */
  hasUnknownFxCashOpening?: boolean;
  /** `DEC-F04-02` #6: TCMB resmi kuru bulunmadığı için 1:1 TL'ye çevrilmeyen yabancı paralar */
  missingFxCurrencies?: string[];
  unratedFxItemCount?: number;
  params: UnifiedScenarioParams;
}

export interface UnifiedScenarioWeekResult {
  weekIndex: number;
  weekStart: string;
  baselineInflow: number;
  baselineOutflow: number;
  baselineClosingCash: number | null;
  scenarioInflow: number;
  scenarioOutflow: number;
  autoFacilityDraw: number;
  incrementalInterestTax: number;
  scenarioClosingCash: number | null;
  remainingFacilityHeadroom: number;
  projectedDscr: number | null;
  covenantBreach: boolean;
}

export interface UnifiedScenarioSimulationResult {
  weeks: UnifiedScenarioWeekResult[];
  baselineFinalCash: number | null;
  scenarioFinalCash: number | null;
  finalDelta: number | null;
  baselineFirstNegative: string | null;
  scenarioFirstNegative: string | null;
  worstWeekStart: string | null;
  worstBalance: number | null;
  maxCashGap: number | null;
  recoveryWeekStart: string | null;
  totalAutoFacilityDraw: number;
  totalIncrementalInterestTax: number;
  deferredReceivablesCarryover: number;
  deferredPayablesCarryover: number;
  projectedEbitdaTry: number | null;
  projectedMinDscr: number | null;
  covenantBreachCount: number;
  confidence: "high" | "medium" | "low";
  insights: string[];
}

export const unifiedScenarioRunSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(500).nullish(),
  fxShockPct: z.coerce.number().min(-80).max(300).default(0),
  collectionDelayDays: z.coerce.number().int().min(0).max(180).default(0),
  paymentDelayDays: z.coerce.number().int().min(0).max(180).default(0),
  revenueDeltaPct: z.coerce.number().min(-95).max(300).default(0),
  passThroughPct: z.coerce.number().min(0).max(150).default(0),
  expenseDeltaPct: z.coerce.number().min(-80).max(300).optional(),
  loanInterestShockPct: z.coerce.number().min(-50).max(200).default(0),
  capacityUtilizationDeltaPct: z.coerce.number().min(-95).max(300).default(0),
  minCashBufferTry: z.coerce.number().min(0).max(10_000_000_000).optional(),
  autoDrawFacility: z.boolean().default(true),
  useExternalAssumptions: z.boolean().default(true),
});

export type UnifiedScenarioRunFormInput = z.infer<typeof unifiedScenarioRunSchema>;

function fmtTlPlain(n: number): string {
  return new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(n);
}

/**
 * Saf (pure) deterministik 13 haftalık birleşik senaryo simülatörü (`M-50` & `F5.4`).
 * Hiçbir tahsilatı vade kayması nedeniyle yok etmez; 13. hafta sonrasına taşan alacakları
 * kuruşu kuruşuna `deferredReceivablesCarryover` alanında muhafaza eder.
 */
export function simulateUnified13WeekScenario(
  input: UnifiedScenarioSimulationInput,
): UnifiedScenarioSimulationResult {
  const weeksCount = input.baselineWeeks.length;
  const p = input.params;
  const fxRatio = decimal(p.fxShockPct).div(100);
  const capRatio = decimal(p.capacityUtilizationDeltaPct ?? 0).div(100);
  const rawRevFactor = decimal(1)
    .plus(decimal(p.revenueDeltaPct).div(100))
    .times(decimal(1).plus(capRatio));
  const revFactor = rawRevFactor.gt(0) ? rawRevFactor : decimal(0);
  const passRatio = decimal(p.passThroughPct).div(100);
  const expRatio = decimal(p.expenseDeltaPct ?? 0).div(100);
  const loanShockRateDec = decimal(p.loanInterestShockPct ?? 0).div(100);
  const minBufferDec = decimal(Math.max(0, p.minCashBufferTry));
  const minDscrDec = decimal(input.minDscrThreshold ?? 1.2);
  const minCashCovDec =
    input.minCashCovenantTry != null ? decimal(input.minCashCovenantTry) : null;

  const rawAnnualRateDec = decimal(Math.max(0, input.weightedFacilityAnnualRate)).plus(loanShockRateDec);
  const annualRateDec = rawAnnualRateDec.gt(0) ? rawAnnualRateDec : decimal(0);
  const taxMultiplierDec = decimal(1)
    .plus(decimal(input.bsmvRate ?? 0.05))
    .plus(decimal(input.kkdfRate ?? 0));
  // Haftalık efektif finansman çarpanı: (yıllık faiz / 52) * (1 + BSMV + KKDF)
  const weeklyFinanceRateDec = annualRateDec.div(52).times(taxMultiplierDec);
  const activeLoanPrinDec = decimal(Math.max(0, input.activeLoanPrincipalTry ?? 0));
  const weeklyLoanRateShockOutDec = loanShockRateDec.eq(0)
    ? decimal(0)
    : roundMoney(activeLoanPrinDec.times(loanShockRateDec).div(52).times(taxMultiplierDec));

  // 1) Şoklanmış (kaydırılmamış) haftalık akışların hesaplanması
  const rawInflows = input.baselineWeeks.map(() => decimal(0));
  const stretchableOutflows = input.baselineWeeks.map(() => decimal(0));
  const hardOutflows = input.baselineWeeks.map(() => decimal(0));

  for (let i = 0; i < weeksCount; i++) {
    const bw = input.baselineWeeks[i];
    const baseIn = decimal(Math.max(0, bw.baselineInflow));
    const baseOut = decimal(Math.max(0, bw.baselineOutflow));
    const hardBase = decimal(Math.min(Math.max(0, bw.hardOutflow ?? 0), bw.baselineOutflow));
    const stretchBase = baseOut.minus(hardBase);

    const fxArDelta = decimal(bw.fxReceivableInflowTry ?? 0).times(fxRatio);
    const fxApDelta = decimal(bw.fxPayableOutflowTry ?? 0).times(fxRatio);
    const fxLoanDelta = decimal(bw.fxLoanOutflowTry ?? 0).times(fxRatio);
    const bomFxDelta = decimal(bw.bomFxOutflowTry ?? 0).times(fxRatio);

    const opExpDelta = stretchBase.times(expRatio);
    const totalCostShock = fxApDelta
      .plus(fxLoanDelta)
      .plus(bomFxDelta)
      .plus(opExpDelta)
      .plus(weeklyLoanRateShockOutDec);
    const positiveCostIncrease = totalCostShock.gt(0) ? totalCostShock : decimal(0);
    const passThroughInflowAdd = positiveCostIncrease.times(passRatio);

    const shockedIn = baseIn.plus(fxArDelta).times(revFactor).plus(passThroughInflowAdd);
    rawInflows[i] = shockedIn.gt(0) ? shockedIn : decimal(0);

    const shockedStretchOut = stretchBase.plus(fxApDelta).plus(bomFxDelta).plus(opExpDelta);
    stretchableOutflows[i] = shockedStretchOut.gt(0) ? shockedStretchOut : decimal(0);

    const shockedHardOut = hardBase.plus(fxLoanDelta).plus(weeklyLoanRateShockOutDec);
    hardOutflows[i] = shockedHardOut.gt(0) ? shockedHardOut : decimal(0);
  }

  // 2) Gün bazlı kesirli hafta kaydırma + ufuk ötesi devir (`deferredReceivablesCarryover`)
  const shiftedInflows = input.baselineWeeks.map(() => decimal(0));
  let deferredReceivablesDec = decimal(0);
  const colWholeWeeks = Math.floor(Math.max(0, p.collectionDelayDays) / 7);
  const colRemDays = Math.max(0, p.collectionDelayDays) % 7;
  const colNextFrac = decimal(colRemDays).div(7);
  const colStayFrac = decimal(1).minus(colNextFrac);

  for (let i = 0; i < weeksCount; i++) {
    const amt = rawInflows[i];
    if (amt.lte(0)) continue;
    const stayPart = roundMoney(amt.times(colStayFrac));
    const nextPart = amt.minus(stayPart);

    const idxStay = i + colWholeWeeks;
    if (idxStay < weeksCount) {
      shiftedInflows[idxStay] = shiftedInflows[idxStay].plus(stayPart);
    } else {
      deferredReceivablesDec = deferredReceivablesDec.plus(stayPart);
    }

    if (nextPart.gt(0)) {
      const idxNext = i + colWholeWeeks + 1;
      if (idxNext < weeksCount) {
        shiftedInflows[idxNext] = shiftedInflows[idxNext].plus(nextPart);
      } else {
        deferredReceivablesDec = deferredReceivablesDec.plus(nextPart);
      }
    }
  }

  const shiftedStretchOutflows = input.baselineWeeks.map(() => decimal(0));
  let deferredPayablesDec = decimal(0);
  const payWholeWeeks = Math.floor(Math.max(0, p.paymentDelayDays) / 7);
  const payRemDays = Math.max(0, p.paymentDelayDays) % 7;
  const payNextFrac = decimal(payRemDays).div(7);
  const payStayFrac = decimal(1).minus(payNextFrac);

  for (let i = 0; i < weeksCount; i++) {
    const amt = stretchableOutflows[i];
    if (amt.lte(0)) continue;
    const stayPart = roundMoney(amt.times(payStayFrac));
    const nextPart = amt.minus(stayPart);

    const idxStay = i + payWholeWeeks;
    if (idxStay < weeksCount) {
      shiftedStretchOutflows[idxStay] = shiftedStretchOutflows[idxStay].plus(stayPart);
    } else {
      deferredPayablesDec = deferredPayablesDec.plus(stayPart);
    }

    if (nextPart.gt(0)) {
      const idxNext = i + payWholeWeeks + 1;
      if (idxNext < weeksCount) {
        shiftedStretchOutflows[idxNext] = shiftedStretchOutflows[idxNext].plus(nextPart);
      } else {
        deferredPayablesDec = deferredPayablesDec.plus(nextPart);
      }
    }
  }

  // Proforma yıllık EBITDA hesabı: tahakkuk bazında toplam üretilen giriş/çıkış farkını yansıtır
  // (vade kayması tahsilat zamanlamasını değiştirir, ekonomik geliri yok etmez!)
  const totalBaseInDec = input.baselineWeeks.reduce(
    (acc, w) => acc.plus(decimal(Math.max(0, w.baselineInflow))),
    decimal(0),
  );
  const totalBaseOutDec = input.baselineWeeks.reduce(
    (acc, w) => acc.plus(decimal(Math.max(0, w.baselineOutflow))),
    decimal(0),
  );
  const totalEconomicInDec = rawInflows.reduce((acc, d) => acc.plus(d), decimal(0));
  const totalEconomicOutDec = stretchableOutflows.reduce(
    (acc, d, idx) => acc.plus(d).plus(hardOutflows[idx]),
    decimal(0),
  );
  const quarterlyOperatingDeltaDec = totalEconomicInDec
    .minus(totalBaseInDec)
    .minus(totalEconomicOutDec.minus(totalBaseOutDec));
  const annualizedOperatingDeltaDec = quarterlyOperatingDeltaDec.times(4);

  const baseEbitdaDec =
    input.baselineAnnualizedEbitdaTry != null
      ? decimal(input.baselineAnnualizedEbitdaTry)
      : totalBaseInDec.minus(totalBaseOutDec).times(4);
  const projectedEbitdaDec = roundMoney(baseEbitdaDec.plus(annualizedOperatingDeltaDec));

  const fxDebtAnnualShockDec = decimal(input.fxAnnualDebtServiceTry ?? 0).times(fxRatio);
  const loanShockAnnualDebtDec = activeLoanPrinDec.times(loanShockRateDec).times(taxMultiplierDec);
  const rawBaseShockedAnnualDebtDec = decimal(Math.max(0, input.baselineAnnualDebtServiceTry))
    .plus(fxDebtAnnualShockDec)
    .plus(loanShockAnnualDebtDec);
  const baseShockedAnnualDebtDec = rawBaseShockedAnnualDebtDec.gt(0)
    ? rawBaseShockedAnnualDebtDec
    : decimal(0);

  // 3) Hafta-hafta kasa zinciri, otomatik BCH çekimi, 780 faiz+BSMV+KKDF ve DSCR / kovenant testi
  const hasKnownOpening = input.openingCashTry !== null && Number.isFinite(input.openingCashTry);
  let runningCashDec = hasKnownOpening
    ? roundMoney(decimal(input.openingCashTry!).plus(decimal(input.fxCashBankNetTry).times(fxRatio)))
    : null;

  let remHeadroomDec = roundMoney(decimal(Math.max(0, input.availableFacilityHeadroomTry)));
  let cumDrawnDec = decimal(0);
  let totalDrawDec = decimal(0);
  let totalIntTaxDec = decimal(0);

  const weekResults: UnifiedScenarioWeekResult[] = [];
  let minDscrDecFound: ReturnType<typeof decimal> | null = null;
  let covenantBreachCount = 0;

  let baselineFirstNegative: string | null = null;
  let scenarioFirstNegative: string | null = null;
  let worstWeekStart: string | null = null;
  let worstBalanceDec: ReturnType<typeof decimal> | null = null;
  let maxCashGapDec = decimal(0);
  let sawNegativeScenario = false;
  let recoveryWeekStart: string | null = null;

  for (let i = 0; i < weeksCount; i++) {
    const bw = input.baselineWeeks[i];
    const scenInDec = roundMoney(shiftedInflows[i]);
    const scenOutExFinanceDec = roundMoney(shiftedStretchOutflows[i].plus(hardOutflows[i]));

    if (bw.baselineClosingCash != null && bw.baselineClosingCash < 0 && !baselineFirstNegative) {
      baselineFirstNegative = bw.weekStart;
    }

    let autoDrawDec = decimal(0);
    let incIntTaxDec = decimal(0);
    let scenClosingDec: ReturnType<typeof decimal> | null = null;

    if (runningCashDec !== null) {
      const existingIntTaxDec = roundMoney(cumDrawnDec.times(weeklyFinanceRateDec));
      const preDrawCashDec = runningCashDec
        .plus(scenInDec)
        .minus(scenOutExFinanceDec)
        .minus(existingIntTaxDec);

      if (p.autoDrawFacility && preDrawCashDec.lt(minBufferDec) && remHeadroomDec.gt(0)) {
        const deficitToBufferDec = minBufferDec.minus(preDrawCashDec);
        const netDrawFactor = decimal(1).minus(weeklyFinanceRateDec);
        const rawNeededDec = netDrawFactor.gt(decimal("0.01"))
          ? deficitToBufferDec.div(netDrawFactor)
          : deficitToBufferDec;
        const cappedDrawDec = roundMoney(
          rawNeededDec.gt(remHeadroomDec) ? remHeadroomDec : rawNeededDec,
        );
        if (cappedDrawDec.gt(0)) {
          autoDrawDec = cappedDrawDec;
        }
      }

      const newDrawIntTaxDec = roundMoney(autoDrawDec.times(weeklyFinanceRateDec));
      incIntTaxDec = existingIntTaxDec.plus(newDrawIntTaxDec);
      scenClosingDec = roundMoney(preDrawCashDec.plus(autoDrawDec).minus(newDrawIntTaxDec));

      cumDrawnDec = cumDrawnDec.plus(autoDrawDec);
      remHeadroomDec = roundMoney(remHeadroomDec.minus(autoDrawDec));
      totalDrawDec = totalDrawDec.plus(autoDrawDec);
      totalIntTaxDec = totalIntTaxDec.plus(incIntTaxDec);
      runningCashDec = scenClosingDec;

      if (scenClosingDec.lt(0)) {
        if (!scenarioFirstNegative) scenarioFirstNegative = bw.weekStart;
        sawNegativeScenario = true;
        const absGap = scenClosingDec.abs();
        if (absGap.gt(maxCashGapDec)) maxCashGapDec = absGap;
      } else if (sawNegativeScenario && !recoveryWeekStart) {
        recoveryWeekStart = bw.weekStart;
      }

      if (worstBalanceDec === null || scenClosingDec.lt(worstBalanceDec)) {
        worstBalanceDec = scenClosingDec;
        worstWeekStart = bw.weekStart;
      }
    }

    // Proforma DSCR: Yıllıklandırılmış EBITDA / (Baz Yıllık Borç Servisi + YP Kur Farkı + Çekilen Rotatif Yıllık Faiz+Vergi)
    const annualizedRevolvingServiceDec = cumDrawnDec.times(annualRateDec).times(taxMultiplierDec);
    const effectiveAnnualDebtServiceDec = baseShockedAnnualDebtDec.plus(annualizedRevolvingServiceDec);
    let projectedDscr: number | null = null;
    let dscrBreach = false;
    if (effectiveAnnualDebtServiceDec.gt(0)) {
      const dscrDec = projectedEbitdaDec.div(effectiveAnnualDebtServiceDec);
      projectedDscr = Number(dscrDec.toFixed(4));
      if (minDscrDecFound === null || dscrDec.lt(minDscrDecFound)) {
        minDscrDecFound = dscrDec;
      }
      if (dscrDec.lt(minDscrDec)) {
        dscrBreach = true;
      }
    }

    const cashBufferBreach = scenClosingDec !== null && scenClosingDec.lt(minBufferDec);
    const cashCovenantBreach =
      minCashCovDec !== null && scenClosingDec !== null && scenClosingDec.lt(minCashCovDec);
    const covenantBreach = dscrBreach || cashBufferBreach || cashCovenantBreach;
    if (covenantBreach) covenantBreachCount += 1;

    weekResults.push({
      weekIndex: bw.weekIndex,
      weekStart: bw.weekStart,
      baselineInflow: money(bw.baselineInflow),
      baselineOutflow: money(bw.baselineOutflow),
      baselineClosingCash: bw.baselineClosingCash != null ? money(bw.baselineClosingCash) : null,
      scenarioInflow: money(scenInDec),
      scenarioOutflow: money(scenOutExFinanceDec),
      autoFacilityDraw: money(autoDrawDec),
      incrementalInterestTax: money(incIntTaxDec),
      scenarioClosingCash: scenClosingDec != null ? money(scenClosingDec) : null,
      remainingFacilityHeadroom: money(remHeadroomDec),
      projectedDscr,
      covenantBreach,
    });
  }

  const lastWeek = weekResults[weekResults.length - 1] ?? null;
  const baselineFinalCash = lastWeek?.baselineClosingCash ?? null;
  const scenarioFinalCash = lastWeek?.scenarioClosingCash ?? null;
  const finalDelta =
    baselineFinalCash != null && scenarioFinalCash != null
      ? money(decimal(scenarioFinalCash).minus(decimal(baselineFinalCash)))
      : null;

  const totalAutoFacilityDraw = money(totalDrawDec);
  const totalIncrementalInterestTax = money(totalIntTaxDec);
  const deferredReceivablesCarryover = money(deferredReceivablesDec);
  const deferredPayablesCarryover = money(deferredPayablesDec);
  const projectedEbitdaTry = money(projectedEbitdaDec);
  const projectedMinDscr = minDscrDecFound != null ? Number(minDscrDecFound.toFixed(4)) : null;
  const missingFx = Array.from(new Set((input.missingFxCurrencies ?? []).filter(Boolean))).sort();

  const insights: string[] = [];
  if (!hasKnownOpening) {
    insights.push(
      "Açılış bakiyesi bilinmediği (FIN-03) için haftalık kasa kapanış bakiyeleri sıfır varsayılmadı ve belirsiz (null) bırakıldı.",
    );
  }
  if (finalDelta != null) {
    insights.push(
      `13. hafta kapanış kasası baz tahmine göre ${finalDelta >= 0 ? "+" : ""}${fmtTlPlain(finalDelta)} TL değişiyor (Baz: ${fmtTlPlain(baselineFinalCash ?? 0)} TL → Senaryo: ${fmtTlPlain(scenarioFinalCash ?? 0)} TL).`,
    );
  }
  if ((p.loanInterestShockPct ?? 0) !== 0) {
    insights.push(
      `Kredi ve rotatif limit faiz şoku (${(p.loanInterestShockPct ?? 0) >= 0 ? "+" : ""}${p.loanInterestShockPct} puan) haftalık borç servisi ve BCH finansman maliyetine yansıtıldı.`,
    );
  }
  if ((p.capacityUtilizationDeltaPct ?? 0) !== 0) {
    insights.push(
      `İmalat kapasite kullanım şoku (${(p.capacityUtilizationDeltaPct ?? 0) >= 0 ? "+" : ""}%${p.capacityUtilizationDeltaPct}) haftalık üretim kaynaklı tahsilat hacmini ölçekledi.`,
    );
  }
  if (deferredReceivablesCarryover > 0) {
    insights.push(
      `Tahsilat gecikmesi (${p.collectionDelayDays} gün) nedeniyle ${fmtTlPlain(deferredReceivablesCarryover)} TL tutarında alacak silinmedi; 13. hafta sonrasına devreden alacak (carryover) olarak korundu.`,
    );
  }
  if (totalAutoFacilityDraw > 0) {
    insights.push(
      `Asgari kasa tamponunu (${fmtTlPlain(p.minCashBufferTry)} TL) korumak için toplam ${fmtTlPlain(totalAutoFacilityDraw)} TL otomatik rotatif kredi çekildi; 780 faiz + BSMV + KKDF ek maliyeti ${fmtTlPlain(totalIncrementalInterestTax)} TL oldu.`,
    );
  }
  if (covenantBreachCount > 0) {
    insights.push(
      `13 haftalık ufukta ${covenantBreachCount} haftada kasa tamponu veya DSCR kovenant eşiği ihlal edildi${projectedMinDscr != null ? ` (En düşük proforma DSCR: ${projectedMinDscr.toFixed(2)}x)` : ""}.`,
    );
  } else if (weeksCount > 0 && hasKnownOpening) {
    insights.push("13 haftalık ufuk boyunca kasa tamponu ve DSCR kovenant eşikleri korunuyor.");
  }
  const hasUnknownFxOpeningImpact = Boolean(input.hasUnknownFxCashOpening) && p.fxShockPct !== 0;
  if (hasUnknownFxOpeningImpact) {
    insights.push(
      "Aktif yabancı para kasa/banka hesaplarında açılış bakiyesi eksik (FIN-03) olduğundan bu hesaplar 0 sayılmadı; kur şoku etkisi eksik veri nedeniyle 'low' güven seviyesinde sınırlandı.",
    );
  }
  if (missingFx.length > 0) {
    insights.push(
      `TCMB resmi kuru bulunmayan yabancı para kalemleri (${missingFx.join(", ")}, ${input.unratedFxItemCount ?? missingFx.length} kayıt) 1:1 TL'ye çevrilmedi; kur eksikliği nedeniyle güven seviyesi 'low' olarak sınırlandı.`,
    );
  }

  const confidence: "high" | "medium" | "low" =
    !hasKnownOpening || hasUnknownFxOpeningImpact || missingFx.length > 0
      ? "low"
      : weeksCount >= 13
        ? "high"
        : "medium";

  return {
    weeks: weekResults,
    baselineFinalCash,
    scenarioFinalCash,
    finalDelta,
    baselineFirstNegative,
    scenarioFirstNegative,
    worstWeekStart,
    worstBalance: worstBalanceDec != null ? money(worstBalanceDec) : null,
    maxCashGap: hasKnownOpening ? money(maxCashGapDec) : null,
    recoveryWeekStart,
    totalAutoFacilityDraw,
    totalIncrementalInterestTax,
    deferredReceivablesCarryover,
    deferredPayablesCarryover,
    projectedEbitdaTry,
    projectedMinDscr,
    covenantBreachCount,
    confidence,
    insights,
  };
}

/* ── DB Entegrasyonu (`runUnifiedDynamicScenario`, `loadScenarioComparisonMatrix`) ── */

function weekIndexForDate(anchorWeekStart: string, dueDateIso: string, maxWeeks = 13): number | null {
  const anchorMs = Date.parse(`${anchorWeekStart}T00:00:00Z`);
  const dueMs = Date.parse(`${dueDateIso}T00:00:00Z`);
  if (!Number.isFinite(anchorMs) || !Number.isFinite(dueMs)) return null;
  const diffDays = Math.floor((dueMs - anchorMs) / 86_400_000);
  if (diffDays < 0) return 0;
  const idx = Math.floor(diffDays / 7);
  return idx < maxWeeks ? idx : null;
}

export async function runUnifiedDynamicScenario(
  pool: Pool,
  rawInput: unknown,
  actorId: string,
): Promise<{
  scenarioId: string;
  runId: string;
  simulation: UnifiedScenarioSimulationResult;
}> {
  const parsed = parseOrThrow(unifiedScenarioRunSchema, rawInput, "Birleşik dinamik senaryo");
  const today = istanbulDateISO();

  const [
    forecast13w,
    bomSummaries,
    approvedExternal,
    fxExpRes,
    fxFlowsRes,
    activeLoanPrinRes,
    unratedFxRes,
    facRes,
    floorRes,
    covRes,
    liveWatermark,
  ] = await Promise.all([
    buildAutoSeeded13WeekForecast(pool, { currency: "TRY", asOfDate: today }),
    loadBomSummaries(pool).catch(() => ({ boms: [], byPartId: {} })),
    parsed.useExternalAssumptions ? loadApprovedExternalAssumptions(pool).catch(() => []) : Promise.resolve([]),
    pool
      .query<{
        currency: string;
        cash_bank_native: string | null;
        spot_rate_to_try: string | null;
        unknown_opening_count: number;
      }>(
        `with latest_fx as (
           select distinct on (upper(btrim(base_currency))) upper(btrim(base_currency)) as base_currency, rate
             from public.fx_rate_snapshots
            where upper(btrim(quote_currency)) = 'TRY' and rate > 0 and rate_date <= $1::date
            order by upper(btrim(base_currency)), rate_date desc,
                     case source when 'tcmb' then 0 when 'bank' then 1 when 'manual' then 2 else 3 end,
                     fetched_at desc
         ),
         fx_accounts as (
           select upper(btrim(ca.currency)) as currency,
                  ca.opening_balance,
                  coalesce((
                    select sum(bt.amount)
                      from public.bank_transactions bt
                     where bt.bank_account_id = ca.id
                       and bt.status <> 'ignored'
                  ), 0) as txn_sum
             from public.cash_accounts ca
            where ca.archived_at is null
              and ca.is_active = true
              and upper(btrim(ca.currency)) <> 'TRY'
         )
         select fa.currency,
                coalesce(sum(fa.opening_balance + fa.txn_sum) filter (where fa.opening_balance is not null), 0)::numeric(14,2)::text as cash_bank_native,
                fx.rate::text as spot_rate_to_try,
                count(*) filter (where fa.opening_balance is null)::int as unknown_opening_count
           from fx_accounts fa
           left join latest_fx fx on fx.base_currency = fa.currency
          group by fa.currency, fx.rate`,
        [today],
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) {
          return {
            rows: [] as Array<{
              currency: string;
              cash_bank_native: string | null;
              spot_rate_to_try: string | null;
              unknown_opening_count: number;
            }>,
          };
        }
        throw err;
      }),
    pool
      .query<{
        due_date: string;
        flow_kind: "ar" | "ap" | "loan";
        try_amount: string;
      }>(
        `with latest_fx as (
           select distinct on (upper(btrim(base_currency))) upper(btrim(base_currency)) as base_currency, rate
             from public.fx_rate_snapshots
            where upper(btrim(quote_currency)) = 'TRY' and rate > 0 and rate_date <= $1::date
            order by upper(btrim(base_currency)), rate_date desc,
                     case source when 'tcmb' then 0 when 'bank' then 1 when 'manual' then 2 else 3 end,
                     fetched_at desc
         )
         select to_char(v.due_date, 'YYYY-MM-DD') as due_date,
                case when v.direction = 'sales' then 'ar' else 'ap' end as flow_kind,
                (greatest(0, coalesce(v.payable_amount, v.gross_amount) - greatest(coalesce(v.allocated_amount, 0), coalesce(v.paid_amount, 0))) * fx.rate)::numeric(14,2)::text as try_amount
           from public.invoices v
           join latest_fx fx on fx.base_currency = upper(btrim(v.currency))
          where upper(btrim(v.currency)) <> 'TRY'
            and v.archived_at is null
            and v.status in ('open', 'partial')
            and v.bad_debt_at is null
            and v.due_date >= $1::date
            and v.due_date <= ($1::date + interval '91 days')
            and coalesce(v.payable_amount, v.gross_amount) > greatest(coalesce(v.allocated_amount, 0), coalesce(v.paid_amount, 0))
         union all
         select to_char(pi.due_date, 'YYYY-MM-DD') as due_date,
                case when coalesce(pi.direction, 'outflow') = 'inflow' then 'ar' else 'ap' end as flow_kind,
                (greatest(0, case when pi.status = 'partial' then pi.amount - coalesce(pi.paid_amount, 0) else pi.amount end) * fx.rate)::numeric(14,2)::text as try_amount
           from public.payment_instances pi
           left join public.payments p on p.id = pi.payment_id
           join latest_fx fx on fx.base_currency = upper(btrim(pi.currency))
          where upper(btrim(pi.currency)) <> 'TRY'
            and pi.status in ('planned', 'unpaid', 'partial', 'late')
            and (p.id is null or (p.status = 'active' and p.archived_at is null))
            and coalesce(pi.direction, 'outflow') <> 'transfer'
            and pi.amount is not null
            and pi.due_date >= $1::date
            and pi.due_date <= ($1::date + interval '91 days')
         union all
         select to_char(c.maturity_date, 'YYYY-MM-DD') as due_date,
                case when c.direction = 'inflow' then 'ar' else 'ap' end as flow_kind,
                (abs(c.amount) * fx.rate)::numeric(14,2)::text as try_amount
           from public.checks c
           join latest_fx fx on fx.base_currency = upper(btrim(c.currency))
          where upper(btrim(c.currency)) <> 'TRY'
            and c.archived_at is null
            and c.amount is not null
            and (
              (c.direction = 'inflow' and c.status in ('planned', 'in_portfolio', 'in_bank_collection', 'in_bank_collateral'))
              or (c.direction = 'outflow' and c.status in ('planned', 'issued_to_vendor'))
            )
            and c.maturity_date >= $1::date
            and c.maturity_date <= ($1::date + interval '91 days')
         union all
         select to_char(li.due_date, 'YYYY-MM-DD') as due_date,
                'loan' as flow_kind,
                (greatest(0, li.amount - coalesce(li.paid_amount, 0)) * fx.rate)::numeric(14,2)::text as try_amount
           from public.loan_installments li
           join public.loans l on l.id = li.loan_id
           join latest_fx fx on fx.base_currency = upper(btrim(l.currency))
          where upper(btrim(l.currency)) <> 'TRY'
            and l.archived_at is null
            and li.status in ('planned', 'unpaid', 'partial', 'late')
            and li.due_date >= $1::date
            and li.due_date <= ($1::date + interval '365 days')`,
        [today],
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) return { rows: [] as Array<{ due_date: string; flow_kind: "ar" | "ap" | "loan"; try_amount: string }> };
        throw err;
      }),
    pool
      .query<{ active_principal_try: string | null }>(
        `with latest_fx as (
           select distinct on (upper(btrim(base_currency))) upper(btrim(base_currency)) as base_currency, rate
             from public.fx_rate_snapshots
            where upper(btrim(quote_currency)) = 'TRY' and rate > 0 and rate_date <= $1::date
            order by upper(btrim(base_currency)), rate_date desc,
                     case source when 'tcmb' then 0 when 'bank' then 1 when 'manual' then 2 else 3 end,
                     fetched_at desc
         )
         select coalesce(sum(
           coalesce(
             (select sum(greatest(0, coalesce(li.principal_component, li.amount) - coalesce(li.paid_amount, 0)))
                from public.loan_installments li
               where li.loan_id = l.id
                 and li.status in ('planned', 'unpaid', 'partial', 'late')
                 and li.amount is not null),
             l.principal
           ) * case when upper(btrim(coalesce(l.currency, 'TRY'))) = 'TRY' then 1 else fx.rate end
         ), 0)::numeric(14,2)::text as active_principal_try
         from public.loans l
         left join latest_fx fx on fx.base_currency = upper(btrim(l.currency))
         where l.archived_at is null
           and coalesce(l.status, 'active') = 'active'
           and (upper(btrim(coalesce(l.currency, 'TRY'))) = 'TRY' or fx.rate is not null)`,
        [today],
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) return { rows: [{ active_principal_try: "0" }] };
        throw err;
      }),
    pool
      .query<{ currency: string; cnt: number }>(
        `with latest_fx as (
           select distinct upper(btrim(base_currency)) as base_currency
             from public.fx_rate_snapshots
            where upper(btrim(quote_currency)) = 'TRY' and rate > 0 and rate_date <= $1::date
         ),
         fx_items as (
           select upper(btrim(ca.currency)) as currency
             from public.cash_accounts ca
            where ca.archived_at is null and ca.is_active = true
              and upper(btrim(ca.currency)) <> 'TRY'
              and coalesce(ca.opening_balance, 1) <> 0
           union all
           select upper(btrim(v.currency)) as currency
             from public.invoices v
            where v.archived_at is null and v.status in ('open', 'partial') and v.bad_debt_at is null
              and upper(btrim(v.currency)) <> 'TRY'
              and coalesce(v.payable_amount, v.gross_amount) > greatest(coalesce(v.allocated_amount, 0), coalesce(v.paid_amount, 0))
           union all
           select upper(btrim(pi.currency)) as currency
             from public.payment_instances pi
             left join public.payments p on p.id = pi.payment_id
            where pi.status in ('planned', 'unpaid', 'partial', 'late')
              and (p.id is null or (p.status = 'active' and p.archived_at is null))
              and coalesce(pi.direction, 'outflow') <> 'transfer'
              and pi.amount is not null
              and upper(btrim(pi.currency)) <> 'TRY'
           union all
           select upper(btrim(c.currency)) as currency
             from public.checks c
            where c.archived_at is null and c.amount is not null and c.status not in ('cancelled', 'cleared', 'settled', 'bounced')
              and upper(btrim(c.currency)) <> 'TRY'
           union all
           select upper(btrim(l.currency)) as currency
             from public.loans l
            where l.archived_at is null and coalesce(l.status, 'active') = 'active'
              and upper(btrim(l.currency)) <> 'TRY'
         )
         select f.currency, count(*)::int as cnt
           from fx_items f
           left join latest_fx r on r.base_currency = f.currency
          where r.base_currency is null
          group by f.currency
          order by f.currency`,
        [today],
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) return { rows: [] as Array<{ currency: string; cnt: number }> };
        throw err;
      }),
    pool
      .query<{
        available_try: string | null;
        weighted_rate: string | null;
      }>(
        `select
           coalesce(sum(u.available_amount), 0)::numeric(14,2)::text as available_try,
           case
             when sum(u.available_amount) filter (where u.interest_rate is not null) > 0
             then (
               sum(u.available_amount * u.interest_rate) filter (where u.interest_rate is not null)
               / sum(u.available_amount) filter (where u.interest_rate is not null)
             )::numeric(10,6)::text
             else null
           end as weighted_rate
         from public.credit_facility_utilization u
         join public.credit_facilities cf on cf.id = u.facility_id
         where cf.archived_at is null
           and u.status = 'active'
           and u.currency = 'TRY'
           and u.facility_type in ('revolving', 'overdraft', 'spot', 'other')`,
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) return { rows: [{ available_try: "0", weighted_rate: null }] };
        throw err;
      }),
    pool
      .query<{ min_buffer: string | null }>(
        `select coalesce(
           (select threshold_amount::text
              from public.treasury_policies
             where policy_kind = 'min_cash'
               and currency = 'TRY'
               and cash_account_id is null
               and is_active = true
             limit 1),
           (select threshold_amount::text
              from public.approval_rules
             where trigger_kind = 'cash_floor_breach'
               and is_active = true
             order by threshold_amount desc nulls last
             limit 1),
           '0'
         ) as min_buffer`,
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) return { rows: [{ min_buffer: "0" }] };
        throw err;
      }),
    pool
      .query<{ covenant_type: string; threshold_value: string }>(
        `select covenant_type, threshold_value::text
           from public.covenant_records
          where status = 'active'`,
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) return { rows: [] as Array<{ covenant_type: string; threshold_value: string }> };
        throw err;
      }),
    loadLiveSourceWatermark(pool),
  ]);

  // Dış varsayımlardan boş bırakılan alanları tamamla
  let resolvedExpenseDeltaPct = parsed.expenseDeltaPct;
  let externalRateFallback: number | null = null;
  for (const ext of approvedExternal) {
    const val = ext.value_numeric;
    const asPct = ext.unit === "%" || Math.abs(val) > 1 ? val : Number(decimal(val).times(100).toFixed(4));
    if (resolvedExpenseDeltaPct === undefined && (ext.assumption_type === "inflation_rate" || ext.assumption_type === "energy_cost")) {
      // Yıllık enflasyonun 13 haftalık (çeyreklik) maliyet yansıması
      resolvedExpenseDeltaPct = Number(decimal(asPct).div(4).toFixed(2));
    }
    if (externalRateFallback === null && (ext.assumption_type === "loan_rate" || ext.assumption_type === "interest_rate")) {
      externalRateFallback = Math.abs(val) > 1 ? Number(decimal(val).div(100).toFixed(6)) : val;
    }
  }

  let fxCashBankNetDec = decimal(0);
  let hasUnknownFxCashOpening = false;
  for (const r of fxExpRes.rows) {
    if (Number(r.unknown_opening_count ?? 0) > 0) {
      hasUnknownFxCashOpening = true;
    }
    const cb = rateOrNull(r.cash_bank_native);
    const spot = rateOrNull(r.spot_rate_to_try);
    if (cb != null && spot != null && spot > 0) {
      fxCashBankNetDec = fxCashBankNetDec.plus(decimal(cb).times(decimal(spot)));
    }
  }

  // Haftalık BOM YP hammadde alım tabanı: `fxSensitivePerUnitTry * batchSize` aylık etki olarak haftalığa bölünür
  let weeklyBomFxBaseTryDec = decimal(0);
  for (const b of bomSummaries.boms) {
    if (b.fxSensitivePerUnitTry > 0) {
      weeklyBomFxBaseTryDec = weeklyBomFxBaseTryDec.plus(
        decimal(b.fxSensitivePerUnitTry).times(Math.max(1, b.batchSize)).div(decimal("4.3333")),
      );
    }
  }
  const weeklyBomFxBaseTry = money(weeklyBomFxBaseTryDec);

  const anchorWeekStart = forecast13w.weeks[0]?.weekStart ?? today;
  const fxArByWeek = new Array<number>(13).fill(0);
  const fxApByWeek = new Array<number>(13).fill(0);
  const fxLoanByWeek = new Array<number>(13).fill(0);
  let fxAnnualDebtServiceDec = decimal(0);

  for (const f of fxFlowsRes.rows) {
    const amt = moneyOrNull(f.try_amount) ?? 0;
    if (amt <= 0) continue;
    if (f.flow_kind === "loan") {
      fxAnnualDebtServiceDec = fxAnnualDebtServiceDec.plus(decimal(amt));
    }
    const wIdx = weekIndexForDate(anchorWeekStart, f.due_date, 13);
    if (wIdx !== null && wIdx >= 0 && wIdx < 13) {
      if (f.flow_kind === "ar") fxArByWeek[wIdx] = money(decimal(fxArByWeek[wIdx]).plus(decimal(amt)));
      else if (f.flow_kind === "ap") fxApByWeek[wIdx] = money(decimal(fxApByWeek[wIdx]).plus(decimal(amt)));
      else fxLoanByWeek[wIdx] = money(decimal(fxLoanByWeek[wIdx]).plus(decimal(amt)));
    }
  }

  const baselineWeeks: UnifiedBaselineWeekInput[] = forecast13w.weeks.map((w, idx) => {
    const hardOut = money(
      decimal(w.outflowByCategory.loan_installment ?? 0).plus(
        decimal(w.outflowByCategory.statutory_tax_sgk ?? 0),
      ),
    );
    return {
      weekIndex: w.weekIndex,
      weekStart: w.weekStart,
      baselineInflow: w.inflow,
      baselineOutflow: w.outflow,
      hardOutflow: hardOut,
      baselineClosingCash: w.closingBalance,
      fxReceivableInflowTry: fxArByWeek[idx] ?? 0,
      fxPayableOutflowTry: fxApByWeek[idx] ?? 0,
      fxLoanOutflowTry: fxLoanByWeek[idx] ?? 0,
      bomFxOutflowTry: weeklyBomFxBaseTry,
    };
  });

  const baseline13wLoanOutflowDec = forecast13w.weeks.reduce(
    (acc, w) => acc.plus(decimal(w.outflowByCategory.loan_installment ?? 0)),
    decimal(0),
  );
  const baselineAnnualDebtServiceTry = money(
    baseline13wLoanOutflowDec.times(4).plus(fxAnnualDebtServiceDec),
  );

  const rawWeightedRate = rateOrNull(facRes.rows[0]?.weighted_rate);
  const normalizedFacilityRate =
    rawWeightedRate != null
      ? rawWeightedRate > 1
        ? Number(decimal(rawWeightedRate).div(100).toFixed(6))
        : rawWeightedRate
      : externalRateFallback ?? 0.48;

  const defaultBufferTry =
    moneyOrNull(floorRes.rows[0]?.min_buffer) ?? forecast13w.minCashFloor ?? 0;
  const effectiveMinBufferTry =
    parsed.minCashBufferTry !== undefined ? parsed.minCashBufferTry : defaultBufferTry;

  let minDscrThreshold = 1.2;
  let minCashCovenantTry: number | null = null;
  for (const cov of covRes.rows) {
    const tv = rateOrNull(cov.threshold_value);
    if (tv == null) continue;
    if (cov.covenant_type === "dscr" || cov.covenant_type === "min_dscr") minDscrThreshold = tv;
    if (cov.covenant_type === "min_cash" || cov.covenant_type === "min_cash_balance" || cov.covenant_type === "liquidity") {
      minCashCovenantTry = tv;
    }
  }

  const missingFxCurrencies = unratedFxRes.rows.map((r) => r.currency);
  const unratedFxItemCount = unratedFxRes.rows.reduce((sum, r) => sum + Number(r.cnt ?? 0), 0);
  const activeLoanPrincipalTry = moneyOrNull(activeLoanPrinRes.rows[0]?.active_principal_try) ?? 0;

  const params: UnifiedScenarioParams = {
    fxShockPct: parsed.fxShockPct,
    collectionDelayDays: parsed.collectionDelayDays,
    paymentDelayDays: parsed.paymentDelayDays,
    revenueDeltaPct: parsed.revenueDeltaPct,
    passThroughPct: parsed.passThroughPct,
    expenseDeltaPct: resolvedExpenseDeltaPct ?? 0,
    loanInterestShockPct: parsed.loanInterestShockPct ?? 0,
    capacityUtilizationDeltaPct: parsed.capacityUtilizationDeltaPct ?? 0,
    minCashBufferTry: effectiveMinBufferTry,
    autoDrawFacility: parsed.autoDrawFacility,
  };

  const simulation = simulateUnified13WeekScenario({
    baselineWeeks,
    openingCashTry: forecast13w.openingCash,
    fxCashBankNetTry: money(fxCashBankNetDec),
    availableFacilityHeadroomTry: moneyOrNull(facRes.rows[0]?.available_try) ?? 0,
    weightedFacilityAnnualRate: normalizedFacilityRate,
    activeLoanPrincipalTry,
    bsmvRate: 0.05,
    kkdfRate: 0,
    baselineAnnualizedEbitdaTry: null,
    baselineAnnualDebtServiceTry,
    fxAnnualDebtServiceTry: money(fxAnnualDebtServiceDec),
    minDscrThreshold,
    minCashCovenantTry,
    hasUnknownFxCashOpening,
    missingFxCurrencies,
    unratedFxItemCount,
    params,
  });

  const baselineSnapshot: ScenarioBaselineSnapshot = {
    fingerprint: liveWatermark.fingerprint,
    capturedAtEpochMs: Date.now(),
    domainDigests: liveWatermark.domainDigests,
  };

  // Atomik kayıt: `scenarios` + `scenario_runs` + `scenario_run_weeks` (13 satır) + `scenario_run_lines` (aylık özet) + `scenario_assumptions` + `scenario_comparisons` + `audit`
  const client = await pool.connect();
  try {
    await client.query("begin");

    const scenIns = await client.query<{ id: string }>(
      `insert into public.scenarios
         (name, description, scenario_type, baseline_label, baseline_month_count, created_by)
       values ($1, $2, 'combined_custom_scenario', $3, 3, $4)
       returning id::text`,
      [
        parsed.name,
        parsed.description ?? "13 Haftalık Birleşik Dinamik Stres & Likidite Simülasyonu",
        `13H Canlı Nakit + YP + BOM (${anchorWeekStart}..${forecast13w.horizonEnd})`,
        actorId,
      ],
    );
    if (scenIns.rowCount !== 1) {
      throw new DomainError("CONFLICT", "Senaryo başlığı kaydedilemedi.");
    }
    const scenarioId = scenIns.rows[0].id;

    const assumptionsJson: Record<string, unknown> = {
      engine: "unified_13w",
      ...params,
      weightedFacilityAnnualRate: normalizedFacilityRate,
      activeLoanPrincipalTry,
      minDscrThreshold,
      baselineSnapshot,
      ...(liveWatermark.activeLegalEntityId
        ? { legalEntityId: liveWatermark.activeLegalEntityId }
        : {}),
      ...(hasUnknownFxCashOpening ? { hasUnknownFxCashOpening: true } : {}),
      ...(missingFxCurrencies.length > 0
        ? { missingFxCurrencies, unratedFxItemCount }
        : {}),
    };

    const runIns = await client.query<{ id: string }>(
      `insert into public.scenario_runs (
         scenario_id, assumptions,
         baseline_final_cash, scenario_final_cash, final_delta,
         baseline_first_negative, scenario_first_negative,
         worst_month, worst_balance, max_cash_gap, recovery_month,
         month_count, null_month_count, confidence, notes,
         total_auto_facility_draw, total_incremental_interest_tax,
         deferred_receivables_carryover, projected_ebitda_try,
         projected_min_dscr, covenant_breach_count
       ) values (
         $1, $2::jsonb,
         $3, $4, $5,
         $6::date, $7::date,
         $8::date, $9, $10, $11::date,
         $12, $13, $14, $15,
         $16, $17,
         $18, $19,
         $20, $21
       ) returning id::text`,
      [
        scenarioId,
        JSON.stringify(assumptionsJson),
        simulation.baselineFinalCash,
        simulation.scenarioFinalCash,
        simulation.finalDelta,
        simulation.baselineFirstNegative,
        simulation.scenarioFirstNegative,
        simulation.worstWeekStart,
        simulation.worstBalance,
        simulation.maxCashGap,
        simulation.recoveryWeekStart,
        simulation.weeks.length,
        forecast13w.openingCash === null ? simulation.weeks.length : 0,
        simulation.confidence,
        simulation.insights.join(" "),
        simulation.totalAutoFacilityDraw,
        simulation.totalIncrementalInterestTax,
        simulation.deferredReceivablesCarryover,
        simulation.projectedEbitdaTry,
        simulation.projectedMinDscr,
        simulation.covenantBreachCount,
      ],
    );
    if (runIns.rowCount !== 1) {
      throw new DomainError("CONFLICT", "Birleşik senaryo çalıştırması kaydedilemedi.");
    }
    const runId = runIns.rows[0].id;

    for (const w of simulation.weeks) {
      const wIns = await client.query(
        `insert into public.scenario_run_weeks (
           run_id, week_index, week_start,
           baseline_inflow, baseline_outflow, baseline_closing_cash,
           scenario_inflow, scenario_outflow,
           auto_facility_draw, incremental_interest_tax,
           scenario_closing_cash, remaining_facility_headroom,
           projected_dscr, covenant_breach
         ) values ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          runId,
          w.weekIndex,
          w.weekStart,
          w.baselineInflow,
          w.baselineOutflow,
          w.baselineClosingCash,
          w.scenarioInflow,
          w.scenarioOutflow,
          w.autoFacilityDraw,
          w.incrementalInterestTax,
          w.scenarioClosingCash,
          w.remainingFacilityHeadroom,
          w.projectedDscr,
          w.covenantBreach,
        ],
      );
      if (wIns.rowCount !== 1) {
        throw new DomainError("CONFLICT", "Haftalık senaryo satırı kaydedilemedi.");
      }
    }

    // Aylık özet uyumluluğu: `scenario_run_lines` içine ay bazında gruplanmış satırlar yazılır
    // (böylece hem 13 haftalık eğri hem klasik aylık grafik bileşeni sorunsuz çalışır)
    const monthBuckets = new Map<
      string,
      {
        baseInc: ReturnType<typeof decimal>;
        scenInc: ReturnType<typeof decimal>;
        baseExp: ReturnType<typeof decimal>;
        scenExp: ReturnType<typeof decimal>;
        baseClose: number | null;
        scenClose: number | null;
      }
    >();
    for (const w of simulation.weeks) {
      const mStart = `${w.weekStart.slice(0, 7)}-01`;
      const cur = monthBuckets.get(mStart) ?? {
        baseInc: decimal(0),
        scenInc: decimal(0),
        baseExp: decimal(0),
        scenExp: decimal(0),
        baseClose: null,
        scenClose: null,
      };
      cur.baseInc = cur.baseInc.plus(decimal(w.baselineInflow));
      cur.scenInc = cur.scenInc.plus(decimal(w.scenarioInflow));
      cur.baseExp = cur.baseExp.plus(decimal(w.baselineOutflow));
      cur.scenExp = cur.scenExp
        .plus(decimal(w.scenarioOutflow))
        .plus(decimal(w.incrementalInterestTax));
      cur.baseClose = w.baselineClosingCash;
      cur.scenClose = w.scenarioClosingCash;
      monthBuckets.set(mStart, cur);
    }

    for (const [monthStart, mb] of monthBuckets.entries()) {
      const deltaClose =
        mb.baseClose != null && mb.scenClose != null
          ? money(decimal(mb.scenClose).minus(decimal(mb.baseClose)))
          : null;
      await client.query(
        `insert into public.scenario_run_lines (
           run_id, month_start,
           baseline_income, scenario_income,
           baseline_expense, scenario_expense,
           baseline_closing, scenario_closing, delta
         ) values ($1,$2::date,$3,$4,$5,$6,$7,$8,$9)`,
        [
          runId,
          monthStart,
          money(mb.baseInc),
          money(mb.scenInc),
          money(mb.baseExp),
          money(mb.scenExp),
          mb.baseClose,
          mb.scenClose,
          deltaClose,
        ],
      );
    }

    const disclosedRows: Array<{ key: string; val: number; unit: string; desc: string }> = [
      { key: "fxShockPct", val: Number(decimal(params.fxShockPct).div(100).toFixed(4)), unit: "oran", desc: "TCMB Döviz Kur Şoku" },
      { key: "collectionDelayDays", val: params.collectionDelayDays, unit: "gün", desc: "Müşteri Tahsilat Gecikmesi (DSO)" },
      { key: "paymentDelayDays", val: params.paymentDelayDays, unit: "gün", desc: "Tedarikçi Ödeme Ertelemesi (DPO)" },
      { key: "revenueDeltaPct", val: Number(decimal(params.revenueDeltaPct).div(100).toFixed(4)), unit: "oran", desc: "Satış Hacim Değişimi" },
      { key: "loanInterestShockPct", val: Number(decimal(params.loanInterestShockPct ?? 0).div(100).toFixed(4)), unit: "oran", desc: "Kredi ve Rotatif Limit Faiz Şoku" },
      { key: "capacityUtilizationDeltaPct", val: Number(decimal(params.capacityUtilizationDeltaPct ?? 0).div(100).toFixed(4)), unit: "oran", desc: "İmalat Kapasite Kullanım Değişimi" },
      { key: "passThroughPct", val: Number(decimal(params.passThroughPct).div(100).toFixed(4)), unit: "oran", desc: "Maliyet Artışı Fiyat Geçişkenliği" },
      { key: "minCashBufferTry", val: params.minCashBufferTry, unit: "TRY", desc: "Asgari Kasa Tamponu (Otomatik BCH Eşiği)" },
    ];
    for (const a of disclosedRows) {
      if (a.val === 0 && a.key !== "minCashBufferTry") continue;
      await client.query(
        `insert into public.scenario_assumptions (run_id, key, value_numeric, unit, description)
         values ($1, $2, $3, $4, $5)`,
        [runId, a.key, a.val, a.unit, a.desc],
      );
    }

    const hasKnownOpening = forecast13w.openingCash !== null;
    const comparisonMetrics: Array<[string, number | null, number | null, number | null]> = [
      ["final_cash", simulation.baselineFinalCash, simulation.scenarioFinalCash, simulation.finalDelta],
      ["worst_balance", null, simulation.worstBalance, null],
      ["max_cash_gap", hasKnownOpening ? 0 : null, simulation.maxCashGap, simulation.maxCashGap],
      ["auto_facility_draw", 0, simulation.totalAutoFacilityDraw, simulation.totalAutoFacilityDraw],
      ["incremental_interest_tax", 0, simulation.totalIncrementalInterestTax, simulation.totalIncrementalInterestTax],
      ["deferred_receivables_carryover", 0, simulation.deferredReceivablesCarryover, simulation.deferredReceivablesCarryover],
    ];
    for (const [metric, baseVal, scenVal, deltaVal] of comparisonMetrics) {
      await client.query(
        `insert into public.scenario_comparisons (run_id, metric, baseline_value, scenario_value, delta)
         values ($1, $2, $3, $4, $5)`,
        [runId, metric, baseVal, scenVal, deltaVal],
      );
    }

    await audit(client, {
      actor: actorId,
      action: "run_unified_dynamic_scenario",
      entityTable: "scenario_runs",
      entityId: runId,
      after: {
        scenarioId,
        name: parsed.name,
        params,
        missingFxCurrencies,
        baselineFingerprint: baselineSnapshot.fingerprint,
        finalDelta: simulation.finalDelta,
        totalAutoFacilityDraw: simulation.totalAutoFacilityDraw,
        deferredReceivablesCarryover: simulation.deferredReceivablesCarryover,
        covenantBreachCount: simulation.covenantBreachCount,
      },
    });

    await client.query("commit");
    return { scenarioId, runId, simulation };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export async function loadUnifiedScenarioWeeks(
  pool: Pool,
  runId: string,
): Promise<UnifiedScenarioWeekResult[]> {
  if (!isValidScenarioUuid(runId)) return [];
  const res = await pool
    .query<{
      week_index: number;
      week_start: string;
      baseline_inflow: string;
      baseline_outflow: string;
      baseline_closing_cash: string | null;
      scenario_inflow: string;
      scenario_outflow: string;
      auto_facility_draw: string;
      incremental_interest_tax: string;
      scenario_closing_cash: string | null;
      remaining_facility_headroom: string | null;
      projected_dscr: string | null;
      covenant_breach: boolean;
    }>(
      `select
         week_index,
         to_char(week_start, 'YYYY-MM-DD') as week_start,
         baseline_inflow::text,
         baseline_outflow::text,
         baseline_closing_cash::text,
         scenario_inflow::text,
         scenario_outflow::text,
         auto_facility_draw::text,
         incremental_interest_tax::text,
         scenario_closing_cash::text,
         remaining_facility_headroom::text,
         projected_dscr::text,
         covenant_breach
       from public.scenario_run_weeks
       where run_id = $1
       order by week_index asc`,
      [runId],
    )
    .catch(() => ({ rows: [] }));

  return res.rows.map((r) => ({
    weekIndex: intOrNull(r.week_index) ?? 1,
    weekStart: r.week_start,
    baselineInflow: moneyOrNull(r.baseline_inflow) ?? 0,
    baselineOutflow: moneyOrNull(r.baseline_outflow) ?? 0,
    baselineClosingCash: moneyOrNull(r.baseline_closing_cash),
    scenarioInflow: moneyOrNull(r.scenario_inflow) ?? 0,
    scenarioOutflow: moneyOrNull(r.scenario_outflow) ?? 0,
    autoFacilityDraw: moneyOrNull(r.auto_facility_draw) ?? 0,
    incrementalInterestTax: moneyOrNull(r.incremental_interest_tax) ?? 0,
    scenarioClosingCash: moneyOrNull(r.scenario_closing_cash),
    remainingFacilityHeadroom: moneyOrNull(r.remaining_facility_headroom) ?? 0,
    projectedDscr: rateOrNull(r.projected_dscr),
    covenantBreach: Boolean(r.covenant_breach),
  }));
}

export interface ScenarioComparisonColumn {
  runId: string;
  scenarioId: string;
  name: string;
  scenarioType: string;
  isUnified13w: boolean;
  runAt: string;
  confidence: string;
  baselineFinalCash: number | null;
  scenarioFinalCash: number | null;
  finalDelta: number | null;
  worstBalance: number | null;
  maxCashGap: number | null;
  firstNegative: string | null;
  recoveryDate: string | null;
  totalAutoFacilityDraw: number | null;
  totalIncrementalInterestTax: number | null;
  deferredReceivablesCarryover: number | null;
  projectedEbitdaTry: number | null;
  projectedMinDscr: number | null;
  covenantBreachCount: number;
  freshness: ScenarioBaselineFreshness;
  isStale: boolean;
  baselineFingerprint: string | null;
  missingFxCurrencies: string[];
  weeks: UnifiedScenarioWeekResult[];
  monthlyLines: Array<{
    monthStart: string;
    baselineClosing: number | null;
    scenarioClosing: number | null;
  }>;
}

export interface ScenarioComparisonMatrixResult {
  runs: ScenarioComparisonColumn[];
  hasStaleRun: boolean;
  hasBaselineMismatch: boolean;
  viewMetrics: Array<{
    runId: string;
    metric: string;
    baselineValue: number | null;
    scenarioValue: number | null;
    delta: number | null;
    deltaRatio: number | null;
    magnitudeRank: number | null;
  }>;
}

/**
 * `M-52` & `F5.4`: 2–4 senaryolu canlı karşılaştırma matrisi (`scenario_comparison_matrix` view + `scenario_runs` + `scenario_run_weeks`).
 * `FND-08`: Geçersiz UUID girdilerini SQL sorgusu öncesinde eler (`0` PG `22P02` hatası).
 */
export async function loadScenarioComparisonMatrix(
  pool: Pool,
  runIds: string[],
): Promise<ScenarioComparisonMatrixResult> {
  const cleanIds = Array.from(
    new Set(
      runIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => isValidScenarioUuid(id)),
    ),
  ).slice(0, 4);
  if (cleanIds.length === 0) {
    return { runs: [], hasStaleRun: false, hasBaselineMismatch: false, viewMetrics: [] };
  }

  const [runsRes, weeksRes, linesRes, matrixViewRes, liveWatermark] = await Promise.all([
    pool.query<{
      id: string;
      scenario_id: string;
      name: string;
      scenario_type: string;
      assumptions: Record<string, unknown> | null;
      run_at: string;
      run_at_epoch: string | null;
      confidence: string;
      baseline_final_cash: string | null;
      scenario_final_cash: string | null;
      final_delta: string | null;
      worst_balance: string | null;
      max_cash_gap: string | null;
      scen_first_neg: string | null;
      recovery_month: string | null;
      total_auto_facility_draw: string | null;
      total_incremental_interest_tax: string | null;
      deferred_receivables_carryover: string | null;
      projected_ebitda_try: string | null;
      projected_min_dscr: string | null;
      covenant_breach_count: number | null;
    }>(
      `select
         r.id::text,
         r.scenario_id::text,
         s.name,
         s.scenario_type,
         r.assumptions,
         to_char(r.run_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as run_at,
         extract(epoch from r.run_at)::numeric(18,3)::text as run_at_epoch,
         r.confidence,
         r.baseline_final_cash::text,
         r.scenario_final_cash::text,
         r.final_delta::text,
         r.worst_balance::text,
         r.max_cash_gap::text,
         to_char(r.scenario_first_negative, 'YYYY-MM-DD') as scen_first_neg,
         to_char(r.recovery_month, 'YYYY-MM-DD') as recovery_month,
         r.total_auto_facility_draw::text,
         r.total_incremental_interest_tax::text,
         r.deferred_receivables_carryover::text,
         r.projected_ebitda_try::text,
         r.projected_min_dscr::text,
         coalesce(r.covenant_breach_count, 0) as covenant_breach_count
       from public.scenario_runs r
       join public.scenarios s on s.id = r.scenario_id
       where r.id = any($1::uuid[])
         and r.archived_at is null
         and public.matches_active_legal_entity(
           case
             when (r.assumptions ->> 'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             then (r.assumptions ->> 'legalEntityId')::uuid
             else null
           end
         )`,
      [cleanIds],
    ),
    pool
      .query<{
        run_id: string;
        week_index: number;
        week_start: string;
        baseline_inflow: string;
        baseline_outflow: string;
        baseline_closing_cash: string | null;
        scenario_inflow: string;
        scenario_outflow: string;
        auto_facility_draw: string;
        incremental_interest_tax: string;
        scenario_closing_cash: string | null;
        remaining_facility_headroom: string | null;
        projected_dscr: string | null;
        covenant_breach: boolean;
      }>(
        `select
           run_id::text,
           week_index,
           to_char(week_start, 'YYYY-MM-DD') as week_start,
           baseline_inflow::text,
           baseline_outflow::text,
           baseline_closing_cash::text,
           scenario_inflow::text,
           scenario_outflow::text,
           auto_facility_draw::text,
           incremental_interest_tax::text,
           scenario_closing_cash::text,
           remaining_facility_headroom::text,
           projected_dscr::text,
           covenant_breach
         from public.scenario_run_weeks
         where run_id = any($1::uuid[])
         order by run_id, week_index asc`,
        [cleanIds],
      )
      .catch(() => ({ rows: [] })),
    pool.query<{
      run_id: string;
      month_start: string;
      baseline_closing: string | null;
      scenario_closing: string | null;
    }>(
      `select
         run_id::text,
         to_char(month_start, 'YYYY-MM-DD') as month_start,
         baseline_closing::text,
         scenario_closing::text
       from public.scenario_run_lines
       where run_id = any($1::uuid[])
       order by run_id, month_start asc`,
      [cleanIds],
    ),
    pool
      .query<{
        run_id: string;
        metric: string;
        baseline_value: string | null;
        scenario_value: string | null;
        delta: string | null;
        delta_ratio: string | null;
        magnitude_rank: string | null;
      }>(
        `select
           run_id::text,
           metric,
           baseline_value::text,
           scenario_value::text,
           delta::text,
           delta_ratio::text,
           magnitude_rank::text
         from public.scenario_comparison_matrix
         where run_id = any($1::uuid[])`,
        [cleanIds],
      )
      .catch(() => ({ rows: [] })),
    loadLiveSourceWatermark(pool),
  ]);

  const weeksByRun = new Map<string, UnifiedScenarioWeekResult[]>();
  for (const w of weeksRes.rows) {
    const arr = weeksByRun.get(w.run_id) ?? [];
    arr.push({
      weekIndex: intOrNull(w.week_index) ?? 1,
      weekStart: w.week_start,
      baselineInflow: moneyOrNull(w.baseline_inflow) ?? 0,
      baselineOutflow: moneyOrNull(w.baseline_outflow) ?? 0,
      baselineClosingCash: moneyOrNull(w.baseline_closing_cash),
      scenarioInflow: moneyOrNull(w.scenario_inflow) ?? 0,
      scenarioOutflow: moneyOrNull(w.scenario_outflow) ?? 0,
      autoFacilityDraw: moneyOrNull(w.auto_facility_draw) ?? 0,
      incrementalInterestTax: moneyOrNull(w.incremental_interest_tax) ?? 0,
      scenarioClosingCash: moneyOrNull(w.scenario_closing_cash),
      remainingFacilityHeadroom: moneyOrNull(w.remaining_facility_headroom) ?? 0,
      projectedDscr: rateOrNull(w.projected_dscr),
      covenantBreach: Boolean(w.covenant_breach),
    });
    weeksByRun.set(w.run_id, arr);
  }

  const linesByRun = new Map<
    string,
    Array<{ monthStart: string; baselineClosing: number | null; scenarioClosing: number | null }>
  >();
  for (const l of linesRes.rows) {
    const arr = linesByRun.get(l.run_id) ?? [];
    arr.push({
      monthStart: l.month_start,
      baselineClosing: moneyOrNull(l.baseline_closing),
      scenarioClosing: moneyOrNull(l.scenario_closing),
    });
    linesByRun.set(l.run_id, arr);
  }

  // Seçim sırasını (`cleanIds`) koru
  const rowMap = new Map(runsRes.rows.map((r) => [r.id, r]));
  const runs: ScenarioComparisonColumn[] = [];
  for (const id of cleanIds) {
    const r = rowMap.get(id);
    if (!r) continue;
    const weeks = weeksByRun.get(id) ?? [];
    const isUnified13w =
      weeks.length > 0 || (r.assumptions as { engine?: string } | null)?.engine === "unified_13w";
    const runEpochSec = r.run_at_epoch ? Number(r.run_at_epoch) : 0;
    const runAtEpochMs =
      Number.isFinite(runEpochSec) && runEpochSec > 0 ? Math.round(runEpochSec * 1000) : null;
    const freshness = evaluateScenarioFreshness(r.assumptions, runAtEpochMs, liveWatermark);
    const rawMissingFx = (r.assumptions as { missingFxCurrencies?: unknown } | null)
      ?.missingFxCurrencies;
    const missingFxCurrencies = Array.isArray(rawMissingFx)
      ? rawMissingFx.filter((c): c is string => typeof c === "string")
      : [];
    runs.push({
      runId: r.id,
      scenarioId: r.scenario_id,
      name: r.name,
      scenarioType: r.scenario_type,
      isUnified13w,
      runAt: r.run_at,
      confidence: r.confidence,
      baselineFinalCash: moneyOrNull(r.baseline_final_cash),
      scenarioFinalCash: moneyOrNull(r.scenario_final_cash),
      finalDelta: moneyOrNull(r.final_delta),
      worstBalance: moneyOrNull(r.worst_balance),
      maxCashGap: moneyOrNull(r.max_cash_gap),
      firstNegative: r.scen_first_neg,
      recoveryDate: r.recovery_month,
      totalAutoFacilityDraw: moneyOrNull(r.total_auto_facility_draw),
      totalIncrementalInterestTax: moneyOrNull(r.total_incremental_interest_tax),
      deferredReceivablesCarryover: moneyOrNull(r.deferred_receivables_carryover),
      projectedEbitdaTry: moneyOrNull(r.projected_ebitda_try),
      projectedMinDscr: rateOrNull(r.projected_min_dscr),
      covenantBreachCount: intOrNull(r.covenant_breach_count) ?? 0,
      freshness,
      isStale: freshness.status === "stale",
      baselineFingerprint: freshness.baselineFingerprint,
      missingFxCurrencies,
      weeks,
      monthlyLines: linesByRun.get(id) ?? [],
    });
  }

  const allowedRunSet = new Set(runs.map((r) => r.runId));
  const distinctBaselineFps = new Set(
    runs.map((r) => r.baselineFingerprint).filter((fp): fp is string => Boolean(fp)),
  );
  const distinctBaselineFinals = new Set(
    runs.map((r) => (r.baselineFinalCash == null ? "null" : String(r.baselineFinalCash))),
  );
  const hasBaselineMismatch =
    runs.length >= 2 && (distinctBaselineFps.size > 1 || distinctBaselineFinals.size > 1);
  const hasStaleRun = runs.some((r) => r.isStale);

  return {
    runs,
    hasStaleRun,
    hasBaselineMismatch,
    viewMetrics: matrixViewRes.rows
      .filter((m) => allowedRunSet.has(m.run_id))
      .map((m) => ({
        runId: m.run_id,
        metric: m.metric,
        baselineValue: moneyOrNull(m.baseline_value),
        scenarioValue: moneyOrNull(m.scenario_value),
        delta: moneyOrNull(m.delta),
        deltaRatio: rateOrNull(m.delta_ratio),
        magnitudeRank: intOrNull(m.magnitude_rank),
      })),
  };
}
