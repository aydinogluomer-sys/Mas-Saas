// Faz 30 — costing, profitability and working-capital rules. Pure, deterministic, decimal.
//
// ═══ THE MARGIN SEMANTICS ARE TEMPLATED FROM production/rules.ts ═══
//
// `partProfitability` already decided how this codebase computes a margin, and this module follows
// it rather than inventing a second convention:
//   margin      = revenue − cost, NULL when EITHER side is unknown (never 0)
//   marginRate  = margin / revenue, NULL when revenue is 0 or unknown (never 0, never ∞)
//   a confidence flag records that an input was missing
// The reason is not tidiness: a margin showing 0 because the cost was never recorded is
// indistinguishable from a genuine break-even, and this codebase already decided unknown stays
// unknown.
//
// This module does NOT import @/lib/ai — the one-directional rule Faz 28 established and the gate
// re-proves with a negative control.

import {
  decimal,
  divOrNull,
  money,
  moneyOrNull,
  rateOrNull,
  sub,
  sumDecimal,
  type NumericInput,
} from "@/lib/money";

/* ── profitability ────────────────────────────────────────────────────────────────────── */

export type Confidence = "estimated" | "needs_review";

export interface Profitability {
  revenue: number | null;
  cost: number | null;
  margin: number | null;
  marginRate: number | null;
  confidence: Confidence;
}

/**
 * Revenue − cost, with the NULL discipline the production engine established.
 *
 * An explicit ZERO revenue is measured and kept; it simply yields a null margin RATE, because a
 * ratio against nothing is undefined rather than 0. That distinction matters on a cost centre
 * that spent money and sold nothing: the margin is a real negative number, and only the
 * percentage is unknowable.
 */
export function profitability(revenue: NumericInput, cost: NumericInput): Profitability {
  const rev = moneyOrNull(revenue);
  const cst = moneyOrNull(cost);
  const known = rev !== null && cst !== null;
  const margin = known ? Number(decimal(rev).minus(decimal(cst)).toFixed(2)) : null;
  const marginRate =
    margin !== null && rev !== null && rev !== 0 ? rateOrNull(divOrNull(margin, rev)) : null;
  return {
    revenue: rev,
    cost: cst,
    margin,
    marginRate,
    confidence: known ? "estimated" : "needs_review",
  };
}

/* ── allocation ───────────────────────────────────────────────────────────────────────── */

export const ALLOCATION_BASES = [
  "machine_minutes", "revenue_share", "direct_cost", "equal_split", "fixed_percent",
] as const;
export type AllocationBasis = (typeof ALLOCATION_BASES)[number];

export const COST_KINDS = ["common", "machine", "personnel", "energy", "project"] as const;
export type CostKind = (typeof COST_KINDS)[number];

export const BASIS_LABEL: Record<AllocationBasis, string> = {
  machine_minutes: "makine dakikası",
  revenue_share: "ciro payı",
  direct_cost: "doğrudan maliyet",
  equal_split: "eşit bölüşüm",
  fixed_percent: "sabit yüzde",
};

export const COST_KIND_LABEL: Record<CostKind, string> = {
  common: "ortak gider",
  machine: "makine",
  personnel: "personel",
  energy: "enerji",
  project: "proje",
};

export interface AllocationTarget {
  /** Stable identifier; also the deterministic tiebreak when driver values are equal. */
  id: string;
  label: string;
  /** The driver value for the chosen basis — minutes, revenue, direct cost, or a share. */
  driver: NumericInput;
}

export interface AllocationShare {
  id: string;
  label: string;
  driver: number;
  /** Fraction of the total this target receives, 0..1. */
  share: number;
  amount: number;
}

/**
 * Spread a cost across targets by a driver.
 *
 * THE KURUŞ PROBLEM, handled rather than ignored: splitting 100,00 three ways gives 33,33 each,
 * and 33,33 × 3 = 99,99. One kuruş has to go somewhere or the allocation silently loses money —
 * over a year of monthly overhead runs that is a real, unexplainable drift in every cost centre.
 * The remainder is therefore given to the LARGEST share (ties broken by id, so the choice is
 * reproducible), and `allocate` guarantees the parts sum EXACTLY to the input.
 *
 * A zero or negative total driver yields an empty allocation rather than dividing by zero — the
 * caller learns nothing could be allocated instead of receiving NaNs.
 */
export function allocate(totalCost: NumericInput, targets: AllocationTarget[]): AllocationShare[] {
  const total = moneyOrNull(totalCost);
  if (total === null || targets.length === 0) return [];

  const drivers = targets.map((t) => {
    const parsed = rateOrNull(t.driver) ?? 0;
    const safeDriver = parsed > 0 ? parsed : 0;
    return { ...t, driverValue: safeDriver, driverDec: decimal(safeDriver) };
  });
  let driverSum = decimal(0);
  for (const d of drivers) driverSum = driverSum.plus(d.driverDec);
  if (driverSum.lte(decimal(0))) return [];

  // Deterministic order: largest driver first, id as the total-order tiebreak so equal drivers
  // never depend on input order (the Faz 29 lesson about comparators).
  const ordered = [...drivers].sort(
    (a, b) =>
      b.driverDec.cmp(a.driverDec) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  if (total === 0) {
    return ordered.map((d) => ({
      id: d.id,
      label: d.label,
      driver: d.driverValue,
      share: rateOrNull(divOrNull(d.driverDec, driverSum)) ?? 0,
      amount: 0,
    }));
  }

  const sign = total < 0 ? -1 : 1;
  const totalAbsKurusDec = decimal(total).abs().times(100).round(0);
  const totalAbsKurus = totalAbsKurusDec.toNumber();

  // Hamilton largest-remainder method in exact kuruş:
  // 1) floor each exact kuruş share;
  // 2) distribute the integer kuruş remainder (0 .. N-1) one kuruş at a time to the largest
  //    fractional remainders (ties broken by driver desc, then id asc).
  // Guarantees SUM(amount) === total to the exact kuruş AND non-negative shares for positive pools.
  const provisional = ordered.map((d) => {
    const exactRatio = divOrNull(d.driverDec, driverSum)!;
    const share = rateOrNull(exactRatio) ?? 0;
    const exactKurus = totalAbsKurusDec.times(d.driverDec).div(driverSum);
    const floorKurusDec = exactKurus.round(0, 0);
    const remainderKurus = exactKurus.minus(floorKurusDec);
    return {
      id: d.id,
      label: d.label,
      driver: d.driverValue,
      driverDec: d.driverDec,
      share,
      kurus: floorKurusDec.toNumber(),
      remainderKurus,
    };
  });

  let distributedKurus = 0;
  for (const p of provisional) distributedKurus += p.kurus;
  const leftoverKurus = totalAbsKurus - distributedKurus;

  if (leftoverKurus > 0) {
    const byRemainder = [...provisional].sort(
      (a, b) =>
        b.remainderKurus.cmp(a.remainderKurus) ||
        b.driverDec.cmp(a.driverDec) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    for (let i = 0; i < leftoverKurus; i++) {
      byRemainder[i % byRemainder.length]!.kurus += 1;
    }
  }

  return provisional.map((p) => ({
    id: p.id,
    label: p.label,
    driver: p.driver,
    share: p.share,
    amount: Number(decimal(p.kurus * sign).div(100).toFixed(2)),
  }));
}

/** Sum of an allocation — exposed so a caller can assert the invariant cheaply. */
export function allocationTotal(shares: AllocationShare[]): number {
  return money(sumDecimal(shares.map((s) => s.amount)));
}

/* ── cost-centre indirect overhead pool distribution (F5.2) ───────────────────────────── */

export type CostCenterAllocationBasis = AllocationBasis | "headcount";

export interface CostCenterOverheadInput {
  costCenterId: string;
  code: string;
  name: string;
  revenue: NumericInput;
  directCost: NumericInput;
  margin: NumericInput;
  marginRate?: NumericInput;
  machineMinutes?: NumericInput;
  headcount?: NumericInput;
  fixedPercent?: NumericInput;
}

export interface CostCenterRuleOverride {
  costCenterId: string | null;
  allocationBasis: string;
  fixedPercent: number | null;
  isActive: boolean;
}

export interface AllocateCostCenterOverheadOptions {
  basis?: string | null;
  fixedPercent?: NumericInput;
  centerRules?: ReadonlyArray<CostCenterRuleOverride>;
}

export type CostCenterWithOverhead<T extends CostCenterOverheadInput> = T & {
  driver: number;
  share: number;
  allocatedOverhead: number;
  fullCost: number | null;
  fullMargin: number | null;
  fullMarginRate: number | null;
};

export interface CostCenterOverheadResult<T extends CostCenterOverheadInput> {
  rows: Array<CostCenterWithOverhead<T>>;
  poolTry: number;
  allocatedTotalTry: number;
  effectiveBasis: CostCenterAllocationBasis;
  usedEqualFallback: boolean;
}

/**
 * Distributes the shared indirect TDHP 730/760/770 overhead pool across cost centres using
 * `@/lib/money` decimal arithmetic and `allocate()` deterministic kuruş reconciliation:
 * - Conservation invariant: whenever `centers.length > 0` and `pool > 0`,
 *   `SUM(allocatedOverhead) === money(indirectOverheadPoolTry)` to the exact kuruş (`0.01 TRY`).
 * - `fixed_percent` invariant: supports per-centre `fixed_percent` rules as weights AND normalizes
 *   a single company-wide `fixed_percent` rule across centres instead of multiplying every centre
 *   by the percentage (which previously violated pool conservation when `N * pct != 1.0`).
 * - `BLANK != ZERO` invariant: when `c.margin == null` (missing revenue, missing direct cost, or
 *   unrated foreign currency), `fullMargin` and `fullMarginRate` stay `null` (never `0 - overhead`).
 */
export function allocateCostCenterOverhead<T extends CostCenterOverheadInput>(
  indirectOverheadPoolTry: NumericInput,
  centers: ReadonlyArray<T>,
  options?: AllocateCostCenterOverheadOptions,
): CostCenterOverheadResult<T> {
  const rawPool = moneyOrNull(indirectOverheadPoolTry) ?? 0;
  const poolTry = rawPool > 0 ? rawPool : 0;

  const rawBasis = String(options?.basis ?? "equal_split").trim();
  const normalizedBasis: CostCenterAllocationBasis =
    rawBasis === "revenue_share" ||
    rawBasis === "direct_cost" ||
    rawBasis === "machine_minutes" ||
    rawBasis === "equal_split" ||
    rawBasis === "fixed_percent" ||
    rawBasis === "headcount"
      ? rawBasis
      : "equal_split";

  if (centers.length === 0) {
    return {
      rows: [],
      poolTry,
      allocatedTotalTry: 0,
      effectiveBasis: normalizedBasis,
      usedEqualFallback: false,
    };
  }

  if (poolTry <= 0) {
    const zeroRows = centers.map((c) => {
      const revVal = moneyOrNull(c.revenue);
      const directCostVal = moneyOrNull(c.directCost);
      const marginVal = moneyOrNull(c.margin);
      const fullMargin = marginVal === null ? null : marginVal;
      const fullMarginRate =
        fullMargin !== null && revVal !== null && revVal > 0
          ? rateOrNull(divOrNull(fullMargin, revVal))
          : null;
      return {
        ...c,
        driver: 0,
        share: 0,
        allocatedOverhead: 0,
        fullCost: directCostVal,
        fullMargin,
        fullMarginRate,
      };
    });
    return {
      rows: zeroRows,
      poolTry: 0,
      allocatedTotalTry: 0,
      effectiveBasis: normalizedBasis,
      usedEqualFallback: false,
    };
  }

  const centerFixedPctById = new Map<string, number>();
  for (const r of options?.centerRules ?? []) {
    if (r.isActive && r.costCenterId && r.allocationBasis === "fixed_percent" && r.fixedPercent != null) {
      const pct = rateOrNull(r.fixedPercent);
      if (pct !== null && pct >= 0) {
        centerFixedPctById.set(r.costCenterId, pct);
      }
    }
  }

  let targets: AllocationTarget[];
  if (normalizedBasis === "revenue_share") {
    targets = centers.map((c) => {
      const rev = moneyOrNull(c.revenue) ?? 0;
      return { id: c.costCenterId, label: c.name, driver: rev > 0 ? rev : 0 };
    });
  } else if (normalizedBasis === "direct_cost") {
    targets = centers.map((c) => {
      const cst = moneyOrNull(c.directCost) ?? 0;
      return { id: c.costCenterId, label: c.name, driver: cst > 0 ? cst : 0 };
    });
  } else if (normalizedBasis === "machine_minutes") {
    targets = centers.map((c) => {
      const mins = rateOrNull(c.machineMinutes) ?? 0;
      return { id: c.costCenterId, label: c.name, driver: mins > 0 ? mins : 0 };
    });
  } else if (normalizedBasis === "headcount") {
    targets = centers.map((c) => {
      const hc = rateOrNull(c.headcount) ?? 0;
      return { id: c.costCenterId, label: c.name, driver: hc > 0 ? hc : 0 };
    });
  } else if (normalizedBasis === "fixed_percent") {
    const explicitEntries = centers.map((c) => {
      const directProp = rateOrNull(c.fixedPercent);
      const fromRule = centerFixedPctById.get(c.costCenterId) ?? null;
      const resolved = directProp !== null ? directProp : fromRule;
      return resolved !== null && resolved >= 0 ? resolved : null;
    });
    const explicitCount = explicitEntries.filter((v) => v !== null).length;

    if (explicitCount > 0) {
      const explicitSum = sumDecimal(explicitEntries.filter((v): v is number => v !== null));
      const unsetCount = centers.length - explicitCount;
      const residualPerUnset =
        unsetCount > 0 && explicitSum.lt(1)
          ? rateOrNull(divOrNull(decimal(1).minus(explicitSum), unsetCount)) ?? 0
          : 0;
      targets = centers.map((c, idx) => ({
        id: c.costCenterId,
        label: c.name,
        driver: explicitEntries[idx] !== null ? explicitEntries[idx]! : residualPerUnset,
      }));
    } else {
      const globalPct = rateOrNull(options?.fixedPercent);
      const uniformWeight = globalPct !== null && globalPct > 0 ? globalPct : 1;
      targets = centers.map((c) => ({
        id: c.costCenterId,
        label: c.name,
        driver: uniformWeight,
      }));
    }
  } else {
    targets = centers.map((c) => ({ id: c.costCenterId, label: c.name, driver: 1 }));
  }

  let shares = allocate(poolTry, targets);
  let usedEqualFallback = false;
  if (shares.length === 0) {
    usedEqualFallback = true;
    shares = allocate(
      poolTry,
      centers.map((c) => ({ id: c.costCenterId, label: c.name, driver: 1 })),
    );
  }

  const shareById = new Map<string, AllocationShare>(shares.map((s) => [s.id, s]));
  const rows: Array<CostCenterWithOverhead<T>> = centers.map((c) => {
    const alloc = shareById.get(c.costCenterId);
    const allocatedOverhead = alloc?.amount ?? 0;
    const revVal = moneyOrNull(c.revenue);
    const directCostVal = moneyOrNull(c.directCost);
    const marginVal = moneyOrNull(c.margin);

    const fullCost =
      directCostVal === null ? null : money(decimal(directCostVal).plus(allocatedOverhead));
    const fullMargin =
      marginVal === null ? null : money(sub(marginVal, allocatedOverhead));
    const fullMarginRate =
      fullMargin !== null && revVal !== null && revVal > 0
        ? rateOrNull(divOrNull(fullMargin, revVal))
        : null;

    return {
      ...c,
      driver: alloc?.driver ?? 0,
      share: alloc?.share ?? 0,
      allocatedOverhead,
      fullCost,
      fullMargin,
      fullMarginRate,
    };
  });

  return {
    rows,
    poolTry,
    allocatedTotalTry: allocationTotal(shares),
    effectiveBasis: usedEqualFallback ? "equal_split" : normalizedBasis,
    usedEqualFallback,
  };
}

/* ── working capital ──────────────────────────────────────────────────────────────────── */

export const DAYS_IN_YEAR = 365;

/**
 * Days Sales Outstanding: open receivables ÷ average daily sales.
 *
 * NULL on a zero or unknown denominator, never 0 and never infinity. A DSO of 0 would read as
 * "customers pay instantly", which is the opposite of what "we have no sales history" means.
 */
export function dso(receivablesOpen: NumericInput, sales365: NumericInput): number | null {
  return perDay(receivablesOpen, sales365);
}

/** Days Payables Outstanding — the mirror of DSO. */
export function dpo(payablesOpen: NumericInput, purchases365: NumericInput): number | null {
  return perDay(payablesOpen, purchases365);
}

function perDay(balance: NumericInput, annualFlow: NumericInput): number | null {
  const bal = moneyOrNull(balance);
  const flow = moneyOrNull(annualFlow);
  if (bal === null || flow === null || flow === 0) return null;
  const perDayFlow = decimal(flow).div(decimal(DAYS_IN_YEAR));
  if (perDayFlow.eq(decimal(0))) return null;
  return Number(decimal(bal).div(perDayFlow).toFixed(1));
}

export interface CashCycle {
  dsoDays: number | null;
  dioDays: number | null;
  dpoDays: number | null;
  /** NULL whenever any term is unknown — see the note below. */
  cashConversionCycleDays: number | null;
  /** DSO − DPO. Always named for what it leaves out. */
  cycleExcludingInventory: number | null;
  unmeasurableReason: string | null;
}

/**
 * The cash conversion cycle: DSO + DIO − DPO.
 *
 * DIO IS ALWAYS UNKNOWN IN THIS SYSTEM, and that is measured rather than assumed: the schema has
 * no inventory at all — no stock table, no on-hand column, nothing recording goods held. So CCC
 * returns NULL with a reason.
 *
 * The tempting shortcut is to treat DIO as 0. That would shorten the cycle by exactly the number
 * of days this business holds material, making working capital look BETTER than reality — the
 * most dangerous direction for this particular metric to be wrong in. `cycleExcludingInventory`
 * is offered instead, named for precisely what it omits, so the computable part stays useful
 * without anything pretending to be CCC.
 */
export function cashCycle(
  dsoDays: number | null, dioDays: number | null, dpoDays: number | null,
): CashCycle {
  const excl =
    dsoDays === null || dpoDays === null
      ? null
      : Number(decimal(dsoDays).minus(decimal(dpoDays)).toFixed(1));

  if (dsoDays === null || dioDays === null || dpoDays === null) {
    return {
      dsoDays, dioDays, dpoDays,
      cashConversionCycleDays: null,
      cycleExcludingInventory: excl,
      unmeasurableReason:
        dioDays === null ? "dio_unknown" : dsoDays === null ? "dso_unknown" : "dpo_unknown",
    };
  }
  return {
    dsoDays, dioDays, dpoDays,
    cashConversionCycleDays: Number(
      decimal(dsoDays).plus(decimal(dioDays)).minus(decimal(dpoDays)).toFixed(1)),
    cycleExcludingInventory: excl,
    unmeasurableReason: null,
  };
}

/**
 * A plain-language reading of the working-capital position.
 *
 * Deterministic bands, no scoring model. Longer is worse: money spends more days tied up between
 * paying a supplier and being paid by a customer.
 */
export function cycleVerdict(cycleDays: number | null): "unknown" | "strong" | "normal" | "stretched" {
  if (cycleDays === null) return "unknown";
  if (cycleDays <= 0) return "strong";
  if (cycleDays <= 45) return "normal";
  return "stretched";
}

export const CYCLE_VERDICT_LABEL: Record<ReturnType<typeof cycleVerdict>, string> = {
  unknown: "hesaplanamıyor",
  strong: "güçlü",
  normal: "normal",
  stretched: "gergin",
};
