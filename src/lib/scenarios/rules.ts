// Scenario domain rules (Phase 8 + Faz 46). Pure & deterministic — sources: implementation.md
// §20 Phase 8 + mas-cashflow-forecaster. Scenarios are READ-ONLY planning overlays:
// they clone the baseline, apply DISCLOSED assumptions, re-chain the closing balances,
// and compare — never mutating the baseline. null stays null (unknown ≠ 0); unknown
// income/expense cannot be scaled or silently zeroed; assumptions are explicit.

import { decimal, money } from "@/lib/money";
import type { CashMonth } from "@/lib/radar/rules";

const SCENARIO_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** RFC-4122 / PostgreSQL UUID format guard (`FND-08` pre-DB validation). */
export function isValidScenarioUuid(raw: string | null | undefined): boolean {
  return typeof raw === "string" && SCENARIO_UUID_RE.test(raw.trim());
}

export interface ScenarioAssumptions {
  revenuePct?: number | null;            // income ×(1+revenuePct); e.g. -0.1 = %10 düşüş
  expensePct?: number | null;            // expense ×(1+expensePct)
  customerDelayMonths?: number | null;   // shift income forward N months (timing, not amount)
  targetIncomeLabel?: string | null;
  targetIncomeDelayMonths?: number | null;
  targetOutflowLabel?: string | null;
  targetOutflowDelayMonths?: number | null;
  factoringIncomeLabel?: string | null;
  factoringAdvanceMonth?: string | null;
  factoringFeePct?: number | null;
  includeDebtService?: boolean;          // add debt-service outflow to expense
  loanInterestShockPct?: number | null;  // annual loan interest rate shock (e.g. 0.12 = +12 puan/yıl)
  capacityUtilizationPct?: number | null;// manufacturing capacity change: income ×(1+util)
  efficiencyPct?: number | null;         // expense proxy: expense ×(1−eff)
}

export interface DebtMonthLite {
  monthStart: string;
  knownOutflow: number;
  activePrincipalTry?: number;
}
export interface ScenarioAdjustment {
  monthStart: string;
  incomeDelta?: number;
  expenseDelta?: number;
  note?: string;
}

export interface ScenarioMonth {
  monthStart: string;
  baselineIncome: number | null;
  scenarioIncome: number | null;
  baselineExpense: number | null;
  scenarioExpense: number | null;
  baselineClosing: number | null;
  scenarioClosing: number | null;
  delta: number | null; // scenario − baseline closing
}

/** Scale a known amount by a factor in exact decimal arithmetic; null stays null (unknown is never scaled to 0). */
function scale(amount: number | null, factor: ReturnType<typeof decimal>): number | null {
  return amount == null ? null : money(decimal(amount).times(factor));
}

function addKnownDelta(amount: number | null, delta: number | undefined): number | null {
  if (!delta) return amount;
  return amount == null ? null : money(decimal(amount).plus(decimal(delta)));
}

/**
 * Applies assumptions to a baseline month series and RE-CHAINS closing balances.
 * scenarioClosing[i] = scenarioOpening[i] + adjIncome[i] − adjExpense[i], where
 * scenarioOpening[0] = baseline first opening (devir), and each subsequent opening =
 * previous scenario closing. If a month's income or expense is unknown, its closing is
 * null and the chain opening carries the last KNOWN closing forward (honest: we don't
 * invent a number, but we also don't lose the whole downstream trajectory).
 */
export function applyScenario(
  baseline: CashMonth[],
  assumptions: ScenarioAssumptions,
  debt: DebtMonthLite[] = [],
  adjustments: ScenarioAdjustment[] = [],
): ScenarioMonth[] {
  const sorted = [...baseline].sort((a, b) => (a.monthStart < b.monthStart ? -1 : 1));
  const debtBy = new Map<string, { knownOutflow: number; activePrincipalTry: number }>();
  for (const d of debt) {
    const key = d.monthStart.slice(0, 10);
    const cur = debtBy.get(key) ?? { knownOutflow: 0, activePrincipalTry: 0 };
    cur.knownOutflow = money(decimal(cur.knownOutflow).plus(decimal(d.knownOutflow ?? 0)));
    cur.activePrincipalTry = money(
      decimal(cur.activePrincipalTry).plus(decimal(d.activePrincipalTry ?? 0)),
    );
    debtBy.set(key, cur);
  }
  const adjBy = new Map<string, { incomeDelta: number; expenseDelta: number }>();
  for (const a of adjustments) {
    const key = a.monthStart.slice(0, 10);
    const existing = adjBy.get(key) ?? { incomeDelta: 0, expenseDelta: 0 };
    existing.incomeDelta = money(decimal(existing.incomeDelta).plus(decimal(a.incomeDelta ?? 0)));
    existing.expenseDelta = money(decimal(existing.expenseDelta).plus(decimal(a.expenseDelta ?? 0)));
    adjBy.set(key, existing);
  }
  const rawRevFactor = decimal(1)
    .plus(decimal(assumptions.revenuePct ?? 0))
    .plus(decimal(assumptions.capacityUtilizationPct ?? 0));
  const revFactor = rawRevFactor.lt(0) ? decimal(0) : rawRevFactor;
  const expFactor = decimal(1).plus(decimal(assumptions.expensePct ?? 0));
  const effFactor = decimal(1).minus(decimal(assumptions.efficiencyPct ?? 0));
  const rawCombinedExpFactor = expFactor.times(effFactor);
  const combinedExpFactor = rawCombinedExpFactor.lt(0) ? decimal(0) : rawCombinedExpFactor;
  const loanShockDec = decimal(assumptions.loanInterestShockPct ?? 0);
  const delay = Math.max(0, Math.round(assumptions.customerDelayMonths ?? 0));

  // 1) adjusted income with delay shift (amount preserved, timing shifted forward)
  const baseIncome = sorted.map((m) => m.income);
  const scaledIncome = baseIncome.map((v) => scale(v, revFactor));
  const shiftedIncome: (number | null)[] = sorted.map(() => 0 as number | null);
  if (delay > 0) {
    for (let i = 0; i < sorted.length; i++) shiftedIncome[i] = null; // start empty
    for (let i = 0; i < sorted.length; i++) {
      const v = scaledIncome[i];
      const target = i + delay;
      if (v == null) continue;
      if (target < sorted.length) {
        shiftedIncome[target] = money(decimal(shiftedIncome[target] ?? 0).plus(decimal(v)));
      }
      // income shifted past the horizon falls off (disclosed via null_month_count/notes)
    }
    for (let i = 0; i < sorted.length; i++) {
      if (shiftedIncome[i] === 0 && baseIncome[i] == null) shiftedIncome[i] = null;
    }
  } else {
    for (let i = 0; i < sorted.length; i++) shiftedIncome[i] = scaledIncome[i];
  }

  // 2) adjusted expense (scale + efficiency + optional debt-service overlay + loan interest shock)
  const scenarioExpense = sorted.map((m) => {
    let e = scale(m.expense, combinedExpFactor);
    const debtEntry = debtBy.get(m.monthStart);
    if (assumptions.includeDebtService) {
      const d = debtEntry?.knownOutflow ?? 0;
      e = e == null ? (d > 0 ? d : null) : money(decimal(e).plus(decimal(d)));
      if (m.expense == null && d > 0) e = d;
    }
    if (!loanShockDec.eq(0)) {
      // Rate shock applies ONLY to interest-bearing active loan principal (TRY-converted with an
      // official rate). Checks / non-loan maturities in `knownOutflow` carry no interest, so they are
      // never used as a proxy base; unknown principal => no fabricated interest delta.
      const principalBase = debtEntry?.activePrincipalTry ?? 0;
      const interestDelta =
        principalBase > 0
          ? money(decimal(principalBase).times(loanShockDec).div(12))
          : 0;
      if (interestDelta !== 0) {
        if (e != null) {
          const nextExp = decimal(e).plus(decimal(interestDelta));
          e = money(nextExp.lt(0) ? decimal(0) : nextExp);
        } else if (interestDelta > 0) {
          e = interestDelta;
        }
      }
    }
    return e;
  });

  // 2b) targeted overlays from cashflow_lines. Unknown monthly totals stay unknown;
  // scenario deltas are disclosed planning assumptions, not source-table mutations.
  for (let i = 0; i < sorted.length; i++) {
    const adj = adjBy.get(sorted[i].monthStart);
    if (!adj) continue;
    shiftedIncome[i] = addKnownDelta(shiftedIncome[i], adj.incomeDelta);
    scenarioExpense[i] = addKnownDelta(scenarioExpense[i], adj.expenseDelta);
  }

  // 3) re-chain closings
  const out: ScenarioMonth[] = [];
  let opening: number | null = sorted[0]?.opening ?? null;
  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i];
    const inc = shiftedIncome[i];
    const exp = scenarioExpense[i];
    let closing: number | null;
    if (opening != null && inc != null && exp != null) {
      closing = money(decimal(opening).plus(decimal(inc)).minus(decimal(exp)));
    } else {
      closing = null;
    }
    out.push({
      monthStart: m.monthStart,
      baselineIncome: m.income,
      scenarioIncome: inc,
      baselineExpense: m.expense,
      scenarioExpense: exp,
      baselineClosing: m.closing,
      scenarioClosing: closing,
      delta: closing != null && m.closing != null
        ? money(decimal(closing).minus(decimal(m.closing)))
        : null,
    });
    if (closing != null) opening = closing;
  }
  return out;
}

/* ── comparison ── */

export interface ScenarioComparison {
  baselineFinalCash: number | null;
  scenarioFinalCash: number | null;
  finalDelta: number | null;
  baselineFirstNegative: string | null;
  scenarioFirstNegative: string | null;
  worstMonth: string | null;      // scenario trough
  worstBalance: number | null;
  maxCashGap: number | null;      // deepest scenario shortfall magnitude (>=0)
  recoveryMonth: string | null;   // first month scenario closing ≥ 0 after first negative
  monthCount: number;
  nullMonthCount: number;         // months with unknown scenario income/expense
}

function firstNegative(vals: Array<{ m: string; c: number | null }>): string | null {
  for (const v of vals) if (v.c != null && v.c < 0) return v.m;
  return null;
}

export function compareScenarioToBaseline(months: ScenarioMonth[]): ScenarioComparison {
  const baseFinal = [...months].reverse().find((m) => m.baselineClosing != null)?.baselineClosing ?? null;
  const scenFinal = [...months].reverse().find((m) => m.scenarioClosing != null)?.scenarioClosing ?? null;
  const baseFirstNeg = firstNegative(months.map((m) => ({ m: m.monthStart, c: m.baselineClosing })));
  const scenFirstNeg = firstNegative(months.map((m) => ({ m: m.monthStart, c: m.scenarioClosing })));

  let worstMonth: string | null = null, worstBalance: number | null = null, maxCashGap: number | null = null;
  let nullMonthCount = 0;
  for (const m of months) {
    if (m.scenarioIncome == null || m.scenarioExpense == null || m.scenarioClosing == null) {
      nullMonthCount++;
    }
    if (m.scenarioClosing != null) {
      if (worstBalance == null || m.scenarioClosing < worstBalance) {
        worstBalance = m.scenarioClosing;
        worstMonth = m.monthStart;
      }
      const gap = m.scenarioClosing < 0 ? money(decimal(m.scenarioClosing).abs()) : 0;
      if (maxCashGap == null || gap > maxCashGap) maxCashGap = gap;
    }
  }

  let recoveryMonth: string | null = null;
  if (scenFirstNeg != null) {
    let seenNeg = false;
    for (const m of months) {
      if (m.monthStart === scenFirstNeg) seenNeg = true;
      if (seenNeg && m.scenarioClosing != null && m.scenarioClosing >= 0) {
        recoveryMonth = m.monthStart;
        break;
      }
    }
  }

  return {
    baselineFinalCash: baseFinal,
    scenarioFinalCash: scenFinal,
    finalDelta: scenFinal != null && baseFinal != null
      ? money(decimal(scenFinal).minus(decimal(baseFinal)))
      : null,
    baselineFirstNegative: baseFirstNeg,
    scenarioFirstNegative: scenFirstNeg,
    worstMonth, worstBalance, maxCashGap, recoveryMonth,
    monthCount: months.length,
    nullMonthCount,
  };
}

export function scenarioConfidence(c: ScenarioComparison): "high" | "medium" | "low" {
  if (c.nullMonthCount === 0) return "high";
  const ratio = c.monthCount > 0 ? c.nullMonthCount / c.monthCount : 1;
  return ratio > 0.1 ? "low" : "medium";
}

/* ── deterministic insight text (not AI; never mutates) ── */

const fmtTL = (n: number | null): string =>
  n == null ? "belirsiz" : new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 0 }).format(n) + " TL";
const ym = (iso: string | null) => (iso ? iso.slice(0, 7) : "yok");

export function buildScenarioInsights(c: ScenarioComparison, a: ScenarioAssumptions): string[] {
  const out: string[] = [];

  if (c.baselineFirstNegative !== c.scenarioFirstNegative) {
    if (c.scenarioFirstNegative == null) out.push("Bu senaryoda negatif ay oluşmuyor (baz senaryoda vardı).");
    else if (c.baselineFirstNegative == null) out.push(`Bu senaryoda ilk negatif ay ortaya çıkıyor: ${ym(c.scenarioFirstNegative)}.`);
    else if (c.scenarioFirstNegative < c.baselineFirstNegative)
      out.push(`Bu senaryoda ilk negatif ay öne çekiliyor: ${ym(c.baselineFirstNegative)} → ${ym(c.scenarioFirstNegative)}.`);
    else out.push(`Bu senaryoda ilk negatif ay geciktiriliyor: ${ym(c.baselineFirstNegative)} → ${ym(c.scenarioFirstNegative)}.`);
  }

  if (c.finalDelta != null && c.finalDelta !== 0)
    out.push(`Final kasa baz senaryoya göre ${fmtTL(Math.abs(c.finalDelta))} ${c.finalDelta < 0 ? "daha kötü" : "daha iyi"}.`);

  if (c.worstMonth != null && c.worstBalance != null && c.worstBalance < 0)
    out.push(`En büyük baskı ayı ${ym(c.worstMonth)} (${fmtTL(c.worstBalance)}).`);

  if (c.maxCashGap != null && c.maxCashGap > 0)
    out.push(`Kasayi hic eksiye dusurmemek icin minimum finansman ihtiyaci ${fmtTL(c.maxCashGap)}.`);

  if (a.includeDebtService) out.push("Borç-servisi dahil edildiğinde nakit açığı artıyor (çek+kredi taksiti gidere eklendi).");

  if ((a.loanInterestShockPct ?? 0) !== 0) {
    const pctText = decimal(a.loanInterestShockPct ?? 0).times(100).toFixed(1);
    out.push(
      `Kredi faizi şoku (%${pctText}) aylık borç servisi/finansman yükünü ${(a.loanInterestShockPct ?? 0) > 0 ? "artırıyor" : "azaltıyor"}.`,
    );
  }

  if ((a.capacityUtilizationPct ?? 0) !== 0 || (a.efficiencyPct ?? 0) !== 0) {
    const helps = (c.finalDelta ?? 0) > 0;
    out.push(`Kapasite/verim varsayımı nakit açığını ${helps ? "azaltıyor" : "artırıyor"}.`);
  }

  if (c.recoveryMonth != null) out.push(`Nakit ${ym(c.recoveryMonth)} ayında yeniden pozitife dönüyor.`);

  if (c.nullMonthCount > 0)
    out.push(`Belirsiz tutarlı ${c.nullMonthCount} ay nedeniyle güven seviyesi düşüktür (bilinmeyen sıfır sayılmadı).`);

  if (out.length === 0) out.push("Senaryo baz senaryoyla neredeyse aynı — belirgin fark yok.");
  return out;
}

export { fmtTL as scenarioFmtTL };
