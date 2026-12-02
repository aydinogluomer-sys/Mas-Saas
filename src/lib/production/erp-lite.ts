export * from "./fx-rates";
export * from "./work-centers";
export * from "./inventory";
export * from "./bom";
export * from "./work-orders";
export * from "./rate-cards";
export * from "./capex-roi";

import type { Pool, PoolClient } from "pg";
import { decimal, divOrNull, money, moneyOrNull, rateOrNull, sub, sumMoney } from "@/lib/money";
import { istanbulDateISO } from "@/lib/time/istanbul";
import { computeCapexFeasibility } from "./capex-roi";
import {
  loadFinanceAllocationDiagnostics,
  loadFinanceCostAllocations,
  loadMachineRoi,
  resolveMachineOutOfPeriod,
  type FinanceCostAllocationRow,
  type MachineRoiRow,
  type UnallocatedLoanDiagnostic,
} from "./engine";

export interface MachineScenarioInput {
  label?: string;
  purchaseCostTry: number | null;
  annualRevenueTry: number | null;
  annualOperatingCostTry: number | null;
  /** Allocated or simulated annual debt/financing expense in TRY (`null` when foreign loan FX rate is missing). */
  annualFinanceCostTry?: number | null;
  usefulLifeYears?: number | null;
  discountRatePct?: number | null;
  utilizationRate?: number | null;
  missingFxRate?: boolean;
  missingFinanceFxRate?: boolean;
}

export interface MachineScenarioEvaluation {
  label: string;
  purchaseCostTry: number | null;
  annualRevenueTry: number | null;
  annualOperatingCostTry: number | null;
  annualFinanceCostTry: number | null;
  unleveredNetBenefitTry: number | null;
  unleveredSimpleRoiRatio: number | null;
  unleveredSimpleRoiPct: number | null;
  unleveredPaybackYears: number | null;
  leveredNetBenefitTry: number | null;
  leveredSimpleRoiRatio: number | null;
  leveredSimpleRoiPct: number | null;
  leveredPaybackYears: number | null;
  leveredPaybackMonths: number | null;
  usefulLifeYears: number | null;
  discountRatePct: number | null;
  annualDepreciation253_257Try: number | null;
  taxShield25PctTry: number | null;
  afterTaxCashFlowTry: number | null;
  npvTry: number | null;
  irrPct: number | null;
  discountedPaybackMonths: number | null;
  utilizationRate: number | null;
  paybackStatus: "pays_back" | "does_not_pay_back" | "incomplete_data";
  missingFxRate: boolean;
  missingFinanceFxRate: boolean;
}

export type MachineComparisonVerdict =
  | "iyilesiyor"
  | "kotulesiyor"
  | "degismedi"
  | "geri_odemiyor"
  | "belirsiz";

export interface MachineScenarioComparison {
  baseline: MachineScenarioEvaluation;
  candidate: MachineScenarioEvaluation;
  netBenefitDeltaTry: number | null;
  simpleRoiPctDelta: number | null;
  /** Candidate payback minus baseline payback (`< 0` means faster payback / improvement). */
  paybackYearsDelta: number | null;
  financeCostDeltaTry: number | null;
  depreciationDeltaTry: number | null;
  taxShieldDeltaTry: number | null;
  npvDeltaTry: number | null;
  utilizationDelta: number | null;
  usefulLifeYearsDelta: number | null;
  verdict: MachineComparisonVerdict;
}

export function evaluateMachineScenarioWithFinancing(
  input: MachineScenarioInput,
): MachineScenarioEvaluation {
  const label = input.label ?? "Baz Senaryo";
  const missingFx = Boolean(input.missingFxRate);
  const missingFinanceFx = Boolean(input.missingFinanceFxRate);

  const capex = missingFx ? null : moneyOrNull(input.purchaseCostTry);
  const rev = missingFx ? null : moneyOrNull(input.annualRevenueTry);
  const opCost = missingFx ? null : moneyOrNull(input.annualOperatingCostTry);
  const finCost = missingFinanceFx
    ? null
    : input.annualFinanceCostTry === undefined
      ? 0
      : moneyOrNull(input.annualFinanceCostTry);

  const capexPos = capex != null && capex > 0;
  const unleveredNet =
    rev != null && opCost != null ? money(sub(rev, opCost).toString()) : null;
  const unleveredRoiRatio =
    capexPos && unleveredNet != null
      ? Number(decimal(unleveredNet).div(capex).round(4, 1).toFixed(4))
      : null;
  const unleveredRoiPct =
    capexPos && unleveredNet != null
      ? money(decimal(unleveredNet).div(capex).times(100).toString())
      : null;
  const unleveredPaybackYears =
    capexPos && unleveredNet != null && unleveredNet > 0
      ? money(decimal(capex).div(unleveredNet).toString())
      : null;

  const leveredNet =
    unleveredNet != null && finCost != null
      ? money(sub(unleveredNet, finCost).toString())
      : null;
  const leveredRoiRatio =
    capexPos && leveredNet != null
      ? Number(decimal(leveredNet).div(capex).round(4, 1).toFixed(4))
      : null;
  const leveredRoiPct =
    capexPos && leveredNet != null
      ? money(decimal(leveredNet).div(capex).times(100).toString())
      : null;
  const leveredPaybackYears =
    capexPos && leveredNet != null && leveredNet > 0
      ? money(decimal(capex).div(leveredNet).toString())
      : null;
  const leveredPaybackMonths =
    capexPos && leveredNet != null && leveredNet > 0
      ? money(decimal(capex).div(leveredNet).times(12).toString())
      : null;

  const lifeYears =
    input.usefulLifeYears != null && Number.isInteger(input.usefulLifeYears) && input.usefulLifeYears >= 1
      ? Math.min(50, input.usefulLifeYears)
      : null;
  const discountRate = input.discountRatePct != null ? money(input.discountRatePct) : null;

  let annualDepreciation253_257Try: number | null = null;
  let taxShield25PctTry: number | null = null;
  let afterTaxCashFlowTry: number | null = null;
  let npvTry: number | null = null;
  let irrPct: number | null = null;
  let discountedPaybackMonths: number | null = null;

  if (capexPos && rev != null && opCost != null && finCost != null && lifeYears != null) {
    const totalCostInclFinance = money(decimal(opCost).plus(finCost).toString());
    if (totalCostInclFinance >= 0) {
      const capexEval = computeCapexFeasibility({
        purchaseCostTry: capex,
        usefulLifeYears: lifeYears,
        annualRevenueTry: rev,
        annualOperatingCostTry: totalCostInclFinance,
        discountRatePct: discountRate ?? 35,
      });
      annualDepreciation253_257Try = capexEval.annualDepreciationTry;
      taxShield25PctTry = capexEval.taxShieldAmountTry;
      afterTaxCashFlowTry = capexEval.annualAfterTaxCashFlowTry;
      npvTry = capexEval.npvTry;
      irrPct = capexEval.irrPct;
      discountedPaybackMonths = capexEval.discountedPaybackMonths;
    }
  } else if (capexPos && lifeYears != null) {
    const deprDec = divOrNull(capex, lifeYears);
    annualDepreciation253_257Try = deprDec != null ? money(deprDec.toString()) : null;
    taxShield25PctTry =
      deprDec != null ? money(deprDec.times("0.25").toString()) : null;
  }

  const paybackStatus: MachineScenarioEvaluation["paybackStatus"] =
    !capexPos || leveredNet == null
      ? "incomplete_data"
      : leveredNet > 0
        ? "pays_back"
        : "does_not_pay_back";

  return {
    label,
    purchaseCostTry: capex,
    annualRevenueTry: rev,
    annualOperatingCostTry: opCost,
    annualFinanceCostTry: finCost,
    unleveredNetBenefitTry: unleveredNet,
    unleveredSimpleRoiRatio: unleveredRoiRatio,
    unleveredSimpleRoiPct: unleveredRoiPct,
    unleveredPaybackYears,
    leveredNetBenefitTry: leveredNet,
    leveredSimpleRoiRatio: leveredRoiRatio,
    leveredSimpleRoiPct: leveredRoiPct,
    leveredPaybackYears,
    leveredPaybackMonths,
    usefulLifeYears: lifeYears,
    discountRatePct: discountRate,
    annualDepreciation253_257Try,
    taxShield25PctTry,
    afterTaxCashFlowTry,
    npvTry,
    irrPct,
    discountedPaybackMonths,
    utilizationRate: rateOrNull(input.utilizationRate ?? null),
    paybackStatus,
    missingFxRate: missingFx,
    missingFinanceFxRate: missingFinanceFx,
  };
}

/**
 * Compares two scenarios of the **same machine** (duration/utilization change, maintenance/cost
 * change, useful-life change, or debt/financing allocation change).
 */
export function compareMachineRoiScenarios(
  baselineInput: MachineScenarioInput,
  candidateInput: MachineScenarioInput,
): MachineScenarioComparison {
  const baseline = evaluateMachineScenarioWithFinancing({
    ...baselineInput,
    label: baselineInput.label ?? "Baz (Önceki)",
  });
  const candidate = evaluateMachineScenarioWithFinancing({
    ...candidateInput,
    label: candidateInput.label ?? "Karşılaştırılan (Yeni)",
  });

  const netBenefitDeltaTry =
    baseline.leveredNetBenefitTry != null && candidate.leveredNetBenefitTry != null
      ? money(sub(candidate.leveredNetBenefitTry, baseline.leveredNetBenefitTry).toString())
      : null;
  const simpleRoiPctDelta =
    baseline.leveredSimpleRoiPct != null && candidate.leveredSimpleRoiPct != null
      ? money(sub(candidate.leveredSimpleRoiPct, baseline.leveredSimpleRoiPct).toString())
      : null;
  const paybackYearsDelta =
    baseline.leveredPaybackYears != null && candidate.leveredPaybackYears != null
      ? money(sub(candidate.leveredPaybackYears, baseline.leveredPaybackYears).toString())
      : null;
  const financeCostDeltaTry =
    baseline.annualFinanceCostTry != null && candidate.annualFinanceCostTry != null
      ? money(sub(candidate.annualFinanceCostTry, baseline.annualFinanceCostTry).toString())
      : null;
  const depreciationDeltaTry =
    baseline.annualDepreciation253_257Try != null && candidate.annualDepreciation253_257Try != null
      ? money(
          sub(
            candidate.annualDepreciation253_257Try,
            baseline.annualDepreciation253_257Try,
          ).toString(),
        )
      : null;
  const taxShieldDeltaTry =
    baseline.taxShield25PctTry != null && candidate.taxShield25PctTry != null
      ? money(sub(candidate.taxShield25PctTry, baseline.taxShield25PctTry).toString())
      : null;
  const npvDeltaTry =
    baseline.npvTry != null && candidate.npvTry != null
      ? money(sub(candidate.npvTry, baseline.npvTry).toString())
      : null;
  const utilizationDelta =
    baseline.utilizationRate != null && candidate.utilizationRate != null
      ? Number(sub(candidate.utilizationRate, baseline.utilizationRate).round(4).toFixed(4))
      : null;
  const usefulLifeYearsDelta =
    baseline.usefulLifeYears != null && candidate.usefulLifeYears != null
      ? candidate.usefulLifeYears - baseline.usefulLifeYears
      : null;

  let verdict: MachineComparisonVerdict = "belirsiz";
  if (
    baseline.paybackStatus === "incomplete_data" ||
    candidate.paybackStatus === "incomplete_data"
  ) {
    verdict = "belirsiz";
  } else if (candidate.paybackStatus === "does_not_pay_back") {
    verdict = "geri_odemiyor";
  } else if (simpleRoiPctDelta != null && simpleRoiPctDelta !== 0) {
    verdict = simpleRoiPctDelta > 0 ? "iyilesiyor" : "kotulesiyor";
  } else if (npvDeltaTry != null && npvDeltaTry !== 0) {
    verdict = npvDeltaTry > 0 ? "iyilesiyor" : "kotulesiyor";
  } else if (netBenefitDeltaTry != null && netBenefitDeltaTry !== 0) {
    verdict = netBenefitDeltaTry > 0 ? "iyilesiyor" : "kotulesiyor";
  } else {
    verdict = "degismedi";
  }

  return {
    baseline,
    candidate,
    netBenefitDeltaTry,
    simpleRoiPctDelta,
    paybackYearsDelta,
    financeCostDeltaTry,
    depreciationDeltaTry,
    taxShieldDeltaTry,
    npvDeltaTry,
    utilizationDelta,
    usefulLifeYearsDelta,
    verdict,
  };
}

export interface MachineFinancingComparisonRow {
  machineId: string;
  machineName: string;
  machineCode: string | null;
  machineType: string | null;
  currency: string;
  snapshotYear: number | null;
  periodBasis: MachineRoiRow["period_basis"];
  activeMonthsInYear: number;
  outOfPeriod: boolean;
  outOfPeriodReason: string | null;
  missingFields: MachineRoiRow["missing_fields"];
  missingFxRate: boolean;
  missingFinanceFxRate: boolean;
  allocatedFinancePerMachineTry: number | null;
  financeRatePerMinTry: number | null;
  debtComparison: MachineScenarioComparison;
  priorSnapshotYear: number | null;
  priorYearComparison: MachineScenarioComparison | null;
}

/**
 * Selects canonical per-loan allocations (deduplicating across multiple capacity scenarios by
 * preferring the `normal` capacity model per loan so financing cost is never double-counted)
 * and builds per-machine unlevered vs levered + multi-snapshot comparisons.
 */
export function buildMachineFinancingComparisonRows(params: {
  machines: ReadonlyArray<MachineRoiRow>;
  financeAllocations: ReadonlyArray<FinanceCostAllocationRow>;
  unallocatedDiagnostics: ReadonlyArray<UnallocatedLoanDiagnostic>;
  priorSnapshotsByMachineId?: ReadonlyMap<
    string,
    {
      snapshotYear: number;
      revenueTry: number | null;
      costTry: number | null;
      usefulLifeYears: number | null;
      discountRatePct: number | null;
    }
  >;
}): MachineFinancingComparisonRow[] {
  // Deduplicate per loan: pick `normal` scenario capacity model first, else first capacity model seen
  const canonicalCapByLoan = new Map<string, { capId: string | null; rank: number }>();
  for (const row of params.financeAllocations) {
    if (row.out_of_period) continue;
    const rank = row.capacity_scenario_type === "normal" || row.capacity_scenario_type == null ? 0 : 1;
    const prev = canonicalCapByLoan.get(row.loan_id);
    if (!prev || rank < prev.rank) {
      canonicalCapByLoan.set(row.loan_id, { capId: row.capacity_model_id, rank });
    }
  }

  const primaryAllocRows = params.financeAllocations.filter((row) => {
    if (row.out_of_period) return false;
    const chosen = canonicalCapByLoan.get(row.loan_id);
    return chosen !== undefined && chosen.capId === row.capacity_model_id;
  });

  const hasMissingForeignLoanFx =
    params.unallocatedDiagnostics.some((d) => d.reasonCode === "missing_fx_rate") ||
    primaryAllocRows.some((r) => r.missing_fx_rate);

  const sumPerMachineForOp = (op: string): number => {
    const vals = primaryAllocRows
      .filter((r) => r.operation_type === op && !r.missing_fx_rate && r.finance_cost_per_machine != null)
      .map((r) => r.finance_cost_per_machine as number);
    return vals.length > 0 ? sumMoney(vals) : 0;
  };

  const sumPerMinForOp = (op: string): number | null => {
    const vals = primaryAllocRows
      .filter((r) => r.operation_type === op && !r.missing_fx_rate && r.finance_cost_per_minute != null)
      .map((r) => r.finance_cost_per_minute as number);
    if (vals.length === 0) return null;
    let total = decimal(0);
    for (const v of vals) total = total.plus(v);
    return Number(total.round(6).toFixed(6));
  };

  const tornaHasMachines = primaryAllocRows.some(
    (r) => r.operation_type === "torna" && (r.machine_count ?? 0) > 0,
  );
  const frezeHasMachines = primaryAllocRows.some(
    (r) => r.operation_type === "freze" && (r.machine_count ?? 0) > 0,
  );
  const typedMachinesConfigured = tornaHasMachines || frezeHasMachines;

  return params.machines.map((m) => {
    const usefulLifeYears =
      m.useful_life_months != null && m.useful_life_months >= 12
        ? Math.min(30, Math.max(1, Math.round(m.useful_life_months / 12)))
        : null;

    let allocatedFinancePerMachineTry: number | null = 0;
    let financeRatePerMinTry: number | null = null;
    if (!m.is_active) {
      allocatedFinancePerMachineTry = 0;
    } else if (hasMissingForeignLoanFx) {
      allocatedFinancePerMachineTry = null;
    } else if (m.machine_type === "torna" && tornaHasMachines) {
      allocatedFinancePerMachineTry = sumPerMachineForOp("torna");
      financeRatePerMinTry = sumPerMinForOp("torna");
    } else if (m.machine_type === "freze" && frezeHasMachines) {
      allocatedFinancePerMachineTry = sumPerMachineForOp("freze");
      financeRatePerMinTry = sumPerMinForOp("freze");
    } else if (!typedMachinesConfigured) {
      allocatedFinancePerMachineTry = sumPerMachineForOp("total");
      financeRatePerMinTry = sumPerMinForOp("total");
    } else {
      allocatedFinancePerMachineTry = 0;
      financeRatePerMinTry = sumPerMinForOp("total");
    }

    const unleveredInput: MachineScenarioInput = {
      label: "Borçsuz (Özsermaye Bazı)",
      purchaseCostTry: m.purchase_cost,
      annualRevenueTry: m.revenue,
      annualOperatingCostTry: m.cost,
      annualFinanceCostTry: 0,
      usefulLifeYears,
      utilizationRate: m.utilization_rate,
      missingFxRate: m.missing_fx_rate,
      missingFinanceFxRate: false,
    };

    const leveredInput: MachineScenarioInput = {
      label: "Finansman Tahsisli (Borç Yüklü)",
      purchaseCostTry: m.purchase_cost,
      annualRevenueTry: m.revenue,
      annualOperatingCostTry: m.cost,
      annualFinanceCostTry: allocatedFinancePerMachineTry,
      usefulLifeYears,
      utilizationRate: m.utilization_rate,
      missingFxRate: m.missing_fx_rate,
      missingFinanceFxRate: hasMissingForeignLoanFx && m.is_active,
    };

    const debtComparison = compareMachineRoiScenarios(unleveredInput, leveredInput);

    const prior = params.priorSnapshotsByMachineId?.get(m.id) ?? null;
    const priorYearComparison =
      prior != null && !m.missing_fx_rate
        ? compareMachineRoiScenarios(
            {
              label: `Önceki Dönem (${prior.snapshotYear})`,
              purchaseCostTry: m.purchase_cost,
              annualRevenueTry: prior.revenueTry,
              annualOperatingCostTry: prior.costTry,
              annualFinanceCostTry: 0,
              usefulLifeYears: prior.usefulLifeYears ?? usefulLifeYears,
              discountRatePct: prior.discountRatePct,
            },
            {
              label: `Güncel Dönem (${m.snapshot_year ?? "Cari"})`,
              purchaseCostTry: m.purchase_cost,
              annualRevenueTry: m.revenue,
              annualOperatingCostTry: m.cost,
              annualFinanceCostTry: 0,
              usefulLifeYears,
              utilizationRate: m.utilization_rate,
            },
          )
        : null;

    return {
      machineId: m.id,
      machineName: m.name,
      machineCode: m.machine_code,
      machineType: m.machine_type,
      currency: m.currency,
      snapshotYear: m.snapshot_year,
      periodBasis: m.period_basis,
      activeMonthsInYear: m.active_months_in_year,
      outOfPeriod: m.out_of_period,
      outOfPeriodReason: m.out_of_period_reason,
      missingFields: m.missing_fields,
      missingFxRate: m.missing_fx_rate,
      missingFinanceFxRate: hasMissingForeignLoanFx && m.is_active,
      allocatedFinancePerMachineTry,
      financeRatePerMinTry,
      debtComparison,
      priorSnapshotYear: prior?.snapshotYear ?? null,
      priorYearComparison,
    };
  });
}

export async function loadMachineFinancingComparisons(
  pool: Pool | PoolClient,
  options?: { evaluationYear?: number },
): Promise<{
  comparisons: MachineFinancingComparisonRow[];
  diagnostics: UnallocatedLoanDiagnostic[];
}> {
  const evalYear = options?.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
  const [machines, financeAllocations, diagnostics, priorSnapsRes] = await Promise.all([
    loadMachineRoi(pool, { evaluationYear: evalYear }),
    loadFinanceCostAllocations(pool, { evaluationYear: evalYear }),
    loadFinanceAllocationDiagnostics(pool, { evaluationYear: evalYear }),
    pool
      .query<{
        machine_asset_id: string;
        snapshot_year: number;
        revenue: string | null;
        cost: string | null;
        useful_life_years: number | null;
        discount_rate_pct: string | null;
        rn: number;
      }>(
        `select sub.machine_asset_id,
                sub.snapshot_year,
                sub.revenue,
                sub.cost,
                sub.useful_life_years,
                sub.discount_rate_pct,
                sub.rn
           from (
             select ms.machine_asset_id::text as machine_asset_id,
                    ms.snapshot_year,
                    ms.revenue::text as revenue,
                    ms.cost::text as cost,
                    ms.useful_life_years,
                    ms.discount_rate_pct::text as discount_rate_pct,
                    row_number() over (
                      partition by ms.machine_asset_id
                      order by ms.snapshot_year desc nulls last, ms.created_at desc
                    ) as rn
               from public.machine_roi_snapshots ms
              where ms.machine_asset_id is not null
           ) sub
          where sub.rn = 2`,
      )
      .catch(() => ({ rows: [] as Array<{
        machine_asset_id: string;
        snapshot_year: number;
        revenue: string | null;
        cost: string | null;
        useful_life_years: number | null;
        discount_rate_pct: string | null;
        rn: number;
      }> })),
  ]);

  const priorMap = new Map<
    string,
    {
      snapshotYear: number;
      revenueTry: number | null;
      costTry: number | null;
      usefulLifeYears: number | null;
      discountRatePct: number | null;
    }
  >();
  for (const row of priorSnapsRes.rows) {
    if (row.snapshot_year == null) continue;
    priorMap.set(row.machine_asset_id, {
      snapshotYear: row.snapshot_year,
      revenueTry: moneyOrNull(row.revenue),
      costTry: moneyOrNull(row.cost),
      usefulLifeYears: row.useful_life_years,
      discountRatePct: rateOrNull(row.discount_rate_pct),
    });
  }

  return {
    comparisons: buildMachineFinancingComparisonRows({
      machines,
      financeAllocations,
      unallocatedDiagnostics: diagnostics,
      priorSnapshotsByMachineId: priorMap,
    }),
    diagnostics,
  };
}

export { resolveMachineOutOfPeriod };
