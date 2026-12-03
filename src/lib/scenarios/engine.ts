// Phase 8 + Faz 46 scenario engine. READ-ONLY over the baseline: reads cashflow_months (+ Phase-5
// debt service), applies the pure scenario overlay, and writes ONLY to scenario_* tables
// (+ audit_logs). It never mutates payments/instances/cashflow/checks/loans/reminders/
// reports/production. Every run stores its explicit assumptions and the baseline it used.

import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { loadCashMonths } from "@/lib/cashflow/engine";
import { loadApprovedExternalAssumptions, type ExternalAssumption } from "@/lib/external-assumptions/engine";
import { debtServiceByMonth, type FxRateLookup } from "@/lib/financing/rules";
import { loadMaturityItems } from "@/lib/financing/engine";
import { decimal, money, moneyOrNull, rateOrNull } from "@/lib/money";
import type { CashMonth } from "@/lib/radar/rules";
import { istanbulDateISO } from "@/lib/reports/rules";
import { audit } from "@/lib/audit";
import { DomainError } from "@/lib/domain-error";
import {
  applyScenario as applyScenarioCore,
  buildScenarioInsights,
  compareScenarioToBaseline,
  isValidScenarioUuid,
  scenarioConfidence,
  type DebtMonthLite,
  type ScenarioAdjustment,
  type ScenarioAssumptions,
  type ScenarioComparison,
  type ScenarioMonth,
} from "./rules";

export { isValidScenarioUuid };

export type ScenarioType =
  | "revenue_up_down_percent" | "expense_up_down_percent" | "customer_delay_days"
  | "debt_service_overlay" | "capacity_utilization_change" | "efficiency_change"
  | "combined_custom_scenario";

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\u0131/g, "i")
    .replace(/\u0130/g, "i")
    .toLowerCase()
    .trim();
}

function slugKey(s: string): string {
  return norm(s).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24) || "counterparty";
}

function addMonthsISO(monthStart: string, months: number): string {
  const [y, m] = monthStart.slice(0, 7).split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, 1));
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function monthStart(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.match(/^(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-01` : null;
}

function matchesNeedle(needle: string | null | undefined, ...hay: Array<string | null | undefined>): boolean {
  const n = norm(needle ?? "");
  if (!n) return false;
  return hay.some((h) => norm(h ?? "").includes(n));
}

interface CashflowLineLite {
  monthStart: string;
  lineType: string;
  direction: string;
  label: string | null;
  partyName: string | null;
  amount: number;
}

export interface ScenarioExternalContext {
  id: string;
  assumptionType: string;
  label: string;
  value: number;
  unit: string;
  currency: string;
  sourceName: string;
  sourceDate: string;
  sourceHref: string;
  mappedField: keyof ScenarioAssumptions | "fxBenchmark" | null;
  mappedValue: number | null;
  mappingSummary: string;
}

function isRateLikeUnit(unit: string): boolean {
  const u = norm(unit);
  return (
    u === "%" ||
    u.includes("yuzde") ||
    u.includes("oran") ||
    u.includes("pct") ||
    u.includes("percent") ||
    u.includes("puan") ||
    u.includes("ratio")
  );
}

function normalizeRateValue(raw: number, unit: string, forceRateType = false): number {
  const u = norm(unit);
  const explicitPercent =
    u === "%" || u.includes("yuzde") || u.includes("pct") || u.includes("percent") || u.includes("puan");
  if (explicitPercent) {
    return Number(decimal(raw).div(100).toFixed(6));
  }
  if ((forceRateType || u.includes("oran") || u.includes("ratio")) && Math.abs(raw) > 1) {
    return Number(decimal(raw).div(100).toFixed(6));
  }
  return Number(decimal(raw).toFixed(6));
}

function describeExternalMapping(a: ExternalAssumption): {
  mappedField: keyof ScenarioAssumptions | "fxBenchmark" | null;
  mappedValue: number | null;
  mappingSummary: string;
} {
  switch (a.assumption_type) {
    case "inflation_rate": {
      const r = normalizeRateValue(a.value_numeric, a.unit, true);
      return {
        mappedField: "expensePct",
        mappedValue: r,
        mappingSummary: `Baz gider artışı (expensePct): %${decimal(r).times(100).toFixed(2)}`,
      };
    }
    case "personnel_cost":
    case "energy_cost": {
      if (isRateLikeUnit(a.unit)) {
        const r = normalizeRateValue(a.value_numeric, a.unit, true);
        return {
          mappedField: "expensePct",
          mappedValue: r,
          mappingSummary: `Baz maliyet baskısı (expensePct): %${decimal(r).times(100).toFixed(2)}`,
        };
      }
      return {
        mappedField: null,
        mappedValue: a.value_numeric,
        mappingSummary: `Referans maliyet girdisi (${a.value_numeric.toLocaleString("tr-TR")} ${a.unit})`,
      };
    }
    case "interest_rate":
    case "loan_rate": {
      const annual = normalizeRateValue(a.value_numeric, a.unit, true);
      const monthly = Number(decimal(annual).div(12).toFixed(6));
      return {
        mappedField: "factoringFeePct",
        mappedValue: monthly,
        mappingSummary: `Baz iskonto/faktoring oranı (factoringFeePct): %${decimal(monthly).times(100).toFixed(2)}/ay (yıllık %${decimal(annual).times(100).toFixed(2)})`,
      };
    }
    case "fx_rate": {
      if (isRateLikeUnit(a.unit)) {
        const r = normalizeRateValue(a.value_numeric, a.unit, true);
        return {
          mappedField: "expensePct",
          mappedValue: r,
          mappingSummary: `Kur değişim maliyet etkisi (expensePct): %${decimal(r).times(100).toFixed(2)}`,
        };
      }
      return {
        mappedField: "fxBenchmark",
        mappedValue: a.value_numeric,
        mappingSummary: `Onaylı baz döviz kuru (${a.currency}): ${a.value_numeric.toLocaleString("tr-TR")} ${a.unit}`,
      };
    }
    default: {
      const u = norm(a.unit);
      if (
        u === "ay" ||
        u === "month" ||
        u.includes("gun") ||
        u.includes("day") ||
        matchesNeedle("tahsilat", a.label) ||
        matchesNeedle("gecikme", a.label) ||
        matchesNeedle("vade", a.label)
      ) {
        const months =
          u.includes("gun") || u.includes("day")
            ? Math.max(0, Number(decimal(a.value_numeric).div(30).round(0, 1).toFixed(0)))
            : Math.max(0, Math.round(a.value_numeric));
        return {
          mappedField: "customerDelayMonths",
          mappedValue: months,
          mappingSummary: `Baz tahsilat vade kayması (customerDelayMonths): ${months} ay`,
        };
      }
      if (
        isRateLikeUnit(a.unit) &&
        (matchesNeedle("gelir", a.label) || matchesNeedle("satis", a.label) || matchesNeedle("ciro", a.label))
      ) {
        const r = normalizeRateValue(a.value_numeric, a.unit, true);
        return {
          mappedField: "revenuePct",
          mappedValue: r,
          mappingSummary: `Baz gelir değişimi (revenuePct): %${decimal(r).times(100).toFixed(2)}`,
        };
      }
      if (isRateLikeUnit(a.unit)) {
        const r = normalizeRateValue(a.value_numeric, a.unit, true);
        return {
          mappedField: "expensePct",
          mappedValue: r,
          mappingSummary: `Baz gider değişimi (expensePct): %${decimal(r).times(100).toFixed(2)}`,
        };
      }
      return {
        mappedField: null,
        mappedValue: a.value_numeric,
        mappingSummary: `Onaylı dış bağlam (${a.value_numeric.toLocaleString("tr-TR")} ${a.unit})`,
      };
    }
  }
}

export function resolveAssumptionsWithExternal(
  assumptions: ScenarioAssumptions,
  externalAssumptions: ExternalAssumption[],
  options?: { scenarioType?: ScenarioType; useExternalAssumptions?: boolean },
): {
  effectiveAssumptions: ScenarioAssumptions;
  appliedExternal: ScenarioExternalContext[];
} {
  if (options?.useExternalAssumptions === false || externalAssumptions.length === 0) {
    return { effectiveAssumptions: { ...assumptions }, appliedExternal: [] };
  }

  const scenarioType = options?.scenarioType ?? "combined_custom_scenario";
  const allowRevenueBase =
    scenarioType === "combined_custom_scenario" || scenarioType === "revenue_up_down_percent";
  const allowExpenseBase =
    scenarioType === "combined_custom_scenario" || scenarioType === "expense_up_down_percent";
  const allowDelayBase =
    scenarioType === "combined_custom_scenario" || scenarioType === "customer_delay_days";
  const allowFinancingBase = scenarioType === "combined_custom_scenario";

  const effective: ScenarioAssumptions = { ...assumptions };
  const applied: ScenarioExternalContext[] = [];

  // Prioritize inflation_rate over secondary cost pressure rates when resolving expensePct
  const prioritized = [...externalAssumptions].sort((a, b) => {
    const rank = (t: string) =>
      t === "inflation_rate"
        ? 0
        : t === "interest_rate"
          ? 1
          : t === "loan_rate"
            ? 2
            : t === "personnel_cost"
              ? 3
              : t === "energy_cost"
                ? 4
                : t === "fx_rate"
                  ? 5
                  : 6;
    return rank(a.assumption_type) - rank(b.assumption_type);
  });

  for (const ext of prioritized) {
    const ctx = toScenarioExternalContext(ext);
    if (ctx.mappedField === "expensePct" && ctx.mappedValue != null) {
      if (allowExpenseBase && effective.expensePct == null) {
        effective.expensePct = ctx.mappedValue;
        applied.push(ctx);
      }
    } else if (ctx.mappedField === "revenuePct" && ctx.mappedValue != null) {
      if (allowRevenueBase && effective.revenuePct == null) {
        effective.revenuePct = ctx.mappedValue;
        applied.push(ctx);
      }
    } else if (ctx.mappedField === "customerDelayMonths" && ctx.mappedValue != null) {
      if (allowDelayBase && effective.customerDelayMonths == null) {
        effective.customerDelayMonths = ctx.mappedValue;
        applied.push(ctx);
      }
    } else if (ctx.mappedField === "factoringFeePct" && ctx.mappedValue != null) {
      if (allowFinancingBase && effective.factoringFeePct == null) {
        effective.factoringFeePct = ctx.mappedValue;
        applied.push(ctx);
      }
    } else if (ctx.mappedField === "fxBenchmark") {
      applied.push(ctx);
    }
  }

  return { effectiveAssumptions: effective, appliedExternal: applied };
}

export function applyScenario(
  baseline: CashMonth[],
  assumptions: ScenarioAssumptions,
  debt: DebtMonthLite[] = [],
  adjustments: ScenarioAdjustment[] = [],
  externalAssumptions: ExternalAssumption[] = [],
): ScenarioMonth[] {
  const { effectiveAssumptions } = resolveAssumptionsWithExternal(assumptions, externalAssumptions);
  return applyScenarioCore(baseline, effectiveAssumptions, debt, adjustments);
}

async function loadCashflowLines(pool: Pool): Promise<CashflowLineLite[]> {
  const r = await pool.query(
    `select to_char(cm.month_start,'YYYY-MM-DD') as "monthStart",
            cl.line_type as "lineType", cl.direction, cl.label,
            p.name as "partyName", cl.amount
     from public.cashflow_lines cl
     join public.cashflow_months cm on cm.id=cl.cashflow_month_id
     left join public.parties p on p.id=cl.party_id
     where cl.amount is not null
     order by cm.month_start, cl.label`,
  );
  return r.rows.map((x) => ({ ...x, amount: moneyOrNull(x.amount) ?? 0 })) as CashflowLineLite[];
}

/**
 * Faz 46: Dynamically discover the largest supplier outflow label and largest customer inflow
 * label from actual cashflow lines (falling back to open TRY purchase/sales invoices) rather than
 * hardcoding tenant-specific company names.
 */
async function discoverTopCounterpartyLabels(
  pool: Pool,
  lines: CashflowLineLite[],
): Promise<{ topOutflowLabel: string | null; topIncomeLabel: string | null }> {
  const outflowTotals = new Map<string, ReturnType<typeof decimal>>();
  const incomeTotals = new Map<string, ReturnType<typeof decimal>>();

  for (const l of lines) {
    const label = (l.partyName ?? l.label ?? "").trim();
    if (!label) continue;
    const mag = decimal(l.amount).abs();
    if (mag.lte(0)) continue;
    if (l.direction === "outflow" || l.direction === "out") {
      outflowTotals.set(label, (outflowTotals.get(label) ?? decimal(0)).plus(mag));
    }
    if (l.lineType === "customer_income") {
      incomeTotals.set(label, (incomeTotals.get(label) ?? decimal(0)).plus(mag));
    }
  }

  const pickLargest = (totals: Map<string, ReturnType<typeof decimal>>): string | null => {
    let bestLabel: string | null = null;
    let bestAmount = decimal(0);
    for (const [label, total] of totals) {
      if (total.gt(bestAmount) || (total.eq(bestAmount) && bestLabel !== null && label < bestLabel)) {
        bestAmount = total;
        bestLabel = label;
      }
    }
    return bestLabel;
  };

  let topOutflowLabel = pickLargest(outflowTotals);
  let topIncomeLabel = pickLargest(incomeTotals);

  if (!topOutflowLabel) {
    const res = await pool.query<{ label: string }>(
      `select p.name as label
       from public.invoices inv
       join public.parties p on p.id = inv.party_id
       where inv.direction = 'purchase'
         and inv.status in ('open','partial')
         and inv.currency = 'TRY'
         and inv.gross_amount > inv.allocated_amount
       group by p.name
       order by sum(inv.gross_amount - inv.allocated_amount) desc, p.name asc
       limit 1`,
    );
    topOutflowLabel = res.rows[0]?.label?.trim() || null;
  }

  if (!topIncomeLabel) {
    const res = await pool.query<{ label: string }>(
      `select p.name as label
       from public.invoices inv
       join public.parties p on p.id = inv.party_id
       where inv.direction = 'sales'
         and inv.status in ('open','partial')
         and inv.currency = 'TRY'
         and inv.gross_amount > inv.allocated_amount
       group by p.name
       order by sum(inv.gross_amount - inv.allocated_amount) desc, p.name asc
       limit 1`,
    );
    topIncomeLabel = res.rows[0]?.label?.trim() || null;
  }

  return { topOutflowLabel, topIncomeLabel };
}

function buildScenarioAdjustmentsFromLines(lines: CashflowLineLite[], a: ScenarioAssumptions): ScenarioAdjustment[] {
  const adjustments: ScenarioAdjustment[] = [];

  const incomeDelay = Math.max(0, Math.round(a.targetIncomeDelayMonths ?? 0));
  if (incomeDelay > 0 && a.targetIncomeLabel) {
    for (const l of lines) {
      if (l.lineType !== "customer_income") continue;
      if (!matchesNeedle(a.targetIncomeLabel, l.label, l.partyName)) continue;
      const amount = money(decimal(l.amount).abs());
      adjustments.push({ monthStart: l.monthStart, incomeDelta: -amount, note: `delay income ${a.targetIncomeLabel}` });
      adjustments.push({ monthStart: addMonthsISO(l.monthStart, incomeDelay), incomeDelta: amount, note: `receive delayed income ${a.targetIncomeLabel}` });
    }
  }

  const outflowDelay = Math.max(0, Math.round(a.targetOutflowDelayMonths ?? 0));
  if (outflowDelay > 0 && a.targetOutflowLabel) {
    for (const l of lines) {
      if (l.direction !== "outflow" && l.direction !== "out") continue;
      if (!matchesNeedle(a.targetOutflowLabel, l.label, l.partyName)) continue;
      const amount = money(decimal(l.amount).abs());
      adjustments.push({ monthStart: l.monthStart, expenseDelta: -amount, note: `delay outflow ${a.targetOutflowLabel}` });
      adjustments.push({ monthStart: addMonthsISO(l.monthStart, outflowDelay), expenseDelta: amount, note: `pay delayed outflow ${a.targetOutflowLabel}` });
    }
  }

  const advanceMonth = monthStart(a.factoringAdvanceMonth);
  const feePct = Math.max(0, a.factoringFeePct ?? 0);
  if (advanceMonth && a.factoringIncomeLabel) {
    for (const l of lines) {
      if (l.lineType !== "customer_income") continue;
      if (l.monthStart <= advanceMonth) continue;
      if (!matchesNeedle(a.factoringIncomeLabel, l.label, l.partyName)) continue;
      const absAmt = decimal(l.amount).abs();
      const amount = money(absAmt);
      const fee = money(absAmt.times(decimal(feePct)));
      const netProceeds = money(absAmt.minus(decimal(fee)));
      adjustments.push({ monthStart: l.monthStart, incomeDelta: -amount, note: `factor income ${a.factoringIncomeLabel}` });
      adjustments.push({ monthStart: advanceMonth, incomeDelta: netProceeds, expenseDelta: fee, note: `factoring advance ${a.factoringIncomeLabel}` });
    }
  }

  return adjustments;
}

async function buildScenarioAdjustments(pool: Pool, a: ScenarioAssumptions): Promise<ScenarioAdjustment[]> {
  const lines = await loadCashflowLines(pool);
  return buildScenarioAdjustmentsFromLines(lines, a);
}

export type ScenarioDomainKey =
  | "workbooks"
  | "cashBank"
  | "invoices"
  | "payments"
  | "checksLoans"
  | "cashflowMonths"
  | "fxRates"
  | "externalAssumptions"
  | "productionCapacityCost";

const DOMAIN_LABELS_TR: Record<ScenarioDomainKey, string> = {
  workbooks: "İş kitabı aktarımı",
  cashBank: "Banka / kasa hareketleri",
  invoices: "Fatura / alacak-borç",
  payments: "Ödeme planı",
  checksLoans: "Çek / kredi portföyü",
  cashflowMonths: "Aylık nakit akışı",
  fxRates: "TCMB döviz kurları",
  externalAssumptions: "Onaylı dış varsayımlar (/data/assumptions)",
  productionCapacityCost: "Üretim kapasite / maliyet modeli",
};

export interface ScenarioBaselineSnapshot {
  fingerprint: string;
  capturedAtEpochMs: number;
  domainDigests: Record<ScenarioDomainKey, string>;
}

export interface ScenarioSourceWatermark {
  fingerprint: string;
  activeLegalEntityId: string | null;
  latestSourceEpochMs: number | null;
  latestWorkbookEpochMs: number | null;
  latestWorkbookDaysOld: number | null;
  staleImportOver45Days: boolean;
  domainDigests: Record<ScenarioDomainKey, string>;
  /** `false` when the live source cut could not be read; freshness is then NEVER reported as fresh. */
  available?: boolean;
}

export interface ScenarioBaselineFreshness {
  status: "fresh" | "stale";
  label: string;
  changedDomains: string[];
  baselineFingerprint: string | null;
  liveFingerprint: string;
  staleImportOver45Days: boolean;
  latestWorkbookDaysOld: number | null;
}

function computeDomainFingerprint(digests: Record<ScenarioDomainKey, string>): string {
  const orderedKeys: ScenarioDomainKey[] = [
    "workbooks",
    "cashBank",
    "invoices",
    "payments",
    "checksLoans",
    "cashflowMonths",
    "fxRates",
    "externalAssumptions",
    "productionCapacityCost",
  ];
  const payload = orderedKeys.map((k) => `${k}=${digests[k] ?? "0"}`).join("||");
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export async function loadLiveSourceWatermark(pool: Pool): Promise<ScenarioSourceWatermark> {
  const emptyDigests: Record<ScenarioDomainKey, string> = {
    workbooks: "0",
    cashBank: "0",
    invoices: "0",
    payments: "0",
    checksLoans: "0",
    cashflowMonths: "0",
    fxRates: "0",
    externalAssumptions: "0",
    productionCapacityCost: "0",
  };
  try {
    const res = await pool.query<{
      active_le_id: string | null;
      d_workbooks: string;
      wb_max_epoch: string | null;
      d_cash_bank: string;
      d_invoices: string;
      d_payments: string;
      d_checks_loans: string;
      d_cashflow_months: string;
      d_fx_rates: string;
      d_external_assumptions: string;
      d_production: string;
      latest_source_epoch: string | null;
    }>(
      `select
         public.current_legal_entity_id()::text as active_le_id,
         (select count(*)::int || ':' || coalesce(max(file_sha256), '-') || ':' || coalesce(extract(epoch from max(imported_at))::bigint::text, '0')
            from public.source_workbooks) as d_workbooks,
         (select extract(epoch from max(imported_at))::numeric(18,3)::text from public.source_workbooks) as wb_max_epoch,
         (select count(*)::int || ':' || count(*) filter (where opening_balance is null)::int || ':' || coalesce(sum(opening_balance), 0)::numeric(18,2)::text
            from public.cash_accounts where archived_at is null and is_active = true)
           || '|' ||
         (select count(*)::int || ':' || coalesce(sum(amount), 0)::numeric(18,2)::text || ':' || coalesce(extract(epoch from max(coalesce(updated_at, created_at)))::bigint::text, '0')
            from public.bank_transactions where status <> 'ignored') as d_cash_bank,
         (select count(*)::int || ':' || coalesce(sum(gross_amount - coalesce(allocated_amount, 0) - coalesce(paid_amount, 0)), 0)::numeric(18,2)::text || ':' || coalesce(extract(epoch from max(coalesce(updated_at, created_at)))::bigint::text, '0')
            from public.invoices where archived_at is null and status <> 'cancelled') as d_invoices,
         (select count(*)::int || ':' || coalesce(sum(default_amount), 0)::numeric(18,2)::text
            from public.payments where archived_at is null and status = 'active')
           || '|' ||
         (select count(*)::int || ':' || coalesce(sum(coalesce(amount, 0) - coalesce(paid_amount, 0)), 0)::numeric(18,2)::text
            from public.payment_instances where status <> 'cancelled') as d_payments,
         (select count(*)::int || ':' || coalesce(sum(coalesce(signed_amount, 0)), 0)::numeric(18,2)::text
            from public.checks where archived_at is null and status <> 'cancelled')
           || '|' ||
         (select count(*)::int || ':' || coalesce(sum(coalesce(li.amount, 0) - coalesce(li.paid_amount, 0)), 0)::numeric(18,2)::text
            from public.loan_installments li join public.loans l on l.id = li.loan_id
           where l.archived_at is null and li.status <> 'cancelled') as d_checks_loans,
         (select count(*)::int || ':' || coalesce(sum(coalesce(closing_balance, 0)), 0)::numeric(18,2)::text || ':' || coalesce(sum(coalesce(projected_income, 0) - coalesce(projected_expense, 0)), 0)::numeric(18,2)::text
            from public.cashflow_months) as d_cashflow_months,
         (select count(*)::int || ':' || coalesce(sum(rate), 0)::numeric(18,6)::text || ':' || coalesce(max(to_char(rate_date, 'YYYY-MM-DD')), '-')
            from public.fx_rate_snapshots where quote_currency = 'TRY') as d_fx_rates,
         (select count(*)::int || ':' || coalesce(sum(value_numeric), 0)::numeric(18,6)::text || ':' || coalesce(extract(epoch from max(coalesce(reviewed_at, updated_at, created_at)))::bigint::text, '0')
            from public.external_assumptions where archived_at is null and review_status = 'approved') as d_external_assumptions,
         (select count(*)::int || ':' || coalesce(sum(coalesce(effective_monthly_minutes, monthly_minutes, 0)), 0)::numeric(18,2)::text
            from public.capacity_models)
           || '|' ||
         (select count(*)::int || ':' || coalesce(sum(coalesce(monthly_allocated_cost, total_fixed_cost, 0)), 0)::numeric(18,2)::text || ':' || coalesce(sum(coalesce(break_even_tl_per_min, 0)), 0)::numeric(18,4)::text
            from public.cost_models) as d_production,
         greatest(
           coalesce((select extract(epoch from max(imported_at)) from public.source_workbooks), 0),
           coalesce((select extract(epoch from max(coalesce(updated_at, created_at))) from public.bank_transactions), 0),
           coalesce((select extract(epoch from max(coalesce(updated_at, created_at))) from public.invoices where archived_at is null), 0),
           coalesce((select extract(epoch from max(created_at)) from public.payment_instances), 0),
           coalesce((select extract(epoch from max(created_at)) from public.checks where archived_at is null), 0),
           coalesce((select extract(epoch from max(created_at)) from public.loans where archived_at is null), 0),
           coalesce((select extract(epoch from max(coalesce(updated_at, created_at))) from public.cashflow_months), 0),
           coalesce((select extract(epoch from max(fetched_at)) from public.fx_rate_snapshots), 0),
           coalesce((select extract(epoch from max(coalesce(reviewed_at, updated_at, created_at))) from public.external_assumptions where archived_at is null and review_status = 'approved'), 0),
           coalesce((select extract(epoch from max(created_at)) from public.capacity_models), 0),
           coalesce((select extract(epoch from max(created_at)) from public.cost_models), 0)
         )::numeric(18,3)::text as latest_source_epoch`,
    );
    const row = res.rows[0];
    if (!row) {
      return {
        fingerprint: computeDomainFingerprint(emptyDigests),
        activeLegalEntityId: null,
        latestSourceEpochMs: null,
        latestWorkbookEpochMs: null,
        latestWorkbookDaysOld: null,
        staleImportOver45Days: false,
        domainDigests: emptyDigests,
      };
    }
    const domainDigests: Record<ScenarioDomainKey, string> = {
      workbooks: row.d_workbooks ?? "0",
      cashBank: row.d_cash_bank ?? "0",
      invoices: row.d_invoices ?? "0",
      payments: row.d_payments ?? "0",
      checksLoans: row.d_checks_loans ?? "0",
      cashflowMonths: row.d_cashflow_months ?? "0",
      fxRates: row.d_fx_rates ?? "0",
      externalAssumptions: row.d_external_assumptions ?? "0",
      productionCapacityCost: row.d_production ?? "0",
    };
    const latestEpochSec = row.latest_source_epoch ? Number(row.latest_source_epoch) : 0;
    const latestSourceEpochMs =
      Number.isFinite(latestEpochSec) && latestEpochSec > 0 ? Math.round(latestEpochSec * 1000) : null;
    const wbEpochSec = row.wb_max_epoch ? Number(row.wb_max_epoch) : 0;
    const latestWorkbookEpochMs =
      Number.isFinite(wbEpochSec) && wbEpochSec > 0 ? Math.round(wbEpochSec * 1000) : null;
    const latestWorkbookDaysOld =
      latestWorkbookEpochMs != null
        ? Math.max(0, Math.floor((Date.now() - latestWorkbookEpochMs) / 86_400_000))
        : null;
    return {
      fingerprint: computeDomainFingerprint(domainDigests),
      activeLegalEntityId: row.active_le_id && isValidScenarioUuid(row.active_le_id) ? row.active_le_id : null,
      latestSourceEpochMs,
      latestWorkbookEpochMs,
      latestWorkbookDaysOld,
      staleImportOver45Days: latestWorkbookDaysOld != null && latestWorkbookDaysOld > 45,
      domainDigests,
    };
  } catch (err) {
    console.error("[scenarios] live source watermark unavailable", (err as { code?: string } | null)?.code ?? err);
    return {
      available: false,
      fingerprint: `unavailable:${computeDomainFingerprint(emptyDigests)}`,
      activeLegalEntityId: null,
      latestSourceEpochMs: null,
      latestWorkbookEpochMs: null,
      latestWorkbookDaysOld: null,
      staleImportOver45Days: false,
      domainDigests: emptyDigests,
    };
  }
}

export function evaluateScenarioFreshness(
  storedAssumptions: unknown,
  runAtEpochMs: number | null,
  liveWatermark: ScenarioSourceWatermark,
): ScenarioBaselineFreshness {
  const obj =
    storedAssumptions && typeof storedAssumptions === "object"
      ? (storedAssumptions as {
          baselineSnapshot?: {
            fingerprint?: unknown;
            domainDigests?: Partial<Record<ScenarioDomainKey, string>>;
          };
        })
      : null;
  const snap = obj?.baselineSnapshot;
  const baselineFp = typeof snap?.fingerprint === "string" ? snap.fingerprint : null;

  if (liveWatermark.available === false) {
    return {
      status: "stale",
      label: "Tazelik Doğrulanamadı (Kaynak Kesiti Okunamadı)",
      changedDomains: ["Canlı kaynak veri kesiti okunamadı"],
      baselineFingerprint: baselineFp,
      liveFingerprint: liveWatermark.fingerprint,
      staleImportOver45Days: liveWatermark.staleImportOver45Days,
      latestWorkbookDaysOld: liveWatermark.latestWorkbookDaysOld,
    };
  }

  if (baselineFp) {
    if (baselineFp === liveWatermark.fingerprint) {
      return {
        status: "fresh",
        label: "Güncel Baz",
        changedDomains: [],
        baselineFingerprint: baselineFp,
        liveFingerprint: liveWatermark.fingerprint,
        staleImportOver45Days: liveWatermark.staleImportOver45Days,
        latestWorkbookDaysOld: liveWatermark.latestWorkbookDaysOld,
      };
    }
    const changedDomains: string[] = [];
    if (snap?.domainDigests) {
      for (const key of Object.keys(DOMAIN_LABELS_TR) as ScenarioDomainKey[]) {
        const beforeVal = snap.domainDigests[key];
        const nowVal = liveWatermark.domainDigests[key];
        if (beforeVal !== undefined && beforeVal !== nowVal) {
          changedDomains.push(DOMAIN_LABELS_TR[key]);
        }
      }
    }
    if (changedDomains.length === 0) {
      changedDomains.push("Kaynak veri kesiti");
    }
    return {
      status: "stale",
      label: "Kaynak Veri Güncellendi (Bayat Baz)",
      changedDomains,
      baselineFingerprint: baselineFp,
      liveFingerprint: liveWatermark.fingerprint,
      staleImportOver45Days: liveWatermark.staleImportOver45Days,
      latestWorkbookDaysOld: liveWatermark.latestWorkbookDaysOld,
    };
  }

  // Legacy run without embedded baselineSnapshot: fall back to timestamp comparison
  const isStaleByTime =
    runAtEpochMs != null &&
    liveWatermark.latestSourceEpochMs != null &&
    liveWatermark.latestSourceEpochMs > runAtEpochMs + 1000;
  return {
    status: isStaleByTime ? "stale" : "fresh",
    label: isStaleByTime ? "Kaynak Veri Güncellendi (Bayat Baz)" : "Güncel Baz",
    changedDomains: isStaleByTime ? ["Kaynak veri tarihi senaryodan yeni"] : [],
    baselineFingerprint: null,
    liveFingerprint: liveWatermark.fingerprint,
    staleImportOver45Days: liveWatermark.staleImportOver45Days,
    latestWorkbookDaysOld: liveWatermark.latestWorkbookDaysOld,
  };
}

/**
 * `DEC-F04-02` #6: Loads the latest official spot rate per currency (`quote_currency = 'TRY'`,
 * `rate_date <= asOf`, source priority tcmb > bank > manual) from `fx_rate_snapshots`. If that relation
 * is unavailable it falls back to the `fx_latest_rates` view with the same `rate_date <= asOf` cut-off
 * (the schema has no separate `fx_rates` table). Rates are kept as exact numeric strings so the
 * debt-service conversion runs on `big.js`; unrated currencies are NEVER coerced `1:1` into TRY.
 */
export async function loadScenarioSpotFxRates(
  pool: Pool,
  asOfDate: string = istanbulDateISO(),
): Promise<{
  fxRates: FxRateLookup;
  rateDates: Record<string, string | null>;
  asOfDate: string;
}> {
  const fxRates: FxRateLookup = { TRY: 1 };
  const rateDates: Record<string, string | null> = { TRY: null };
  const ingest = (rows: Array<{ base_currency: string; rate: string; rate_date: string | null }>) => {
    for (const r of rows) {
      const ccy = String(r.base_currency ?? "").trim().toUpperCase();
      const parsed = rateOrNull(r.rate);
      if (ccy && ccy !== "TRY" && parsed != null && parsed > 0 && fxRates[ccy] == null) {
        fxRates[ccy] = String(r.rate).trim();
        rateDates[ccy] = r.rate_date ?? null;
      }
    }
  };
  try {
    const res = await pool.query<{ base_currency: string; rate: string; rate_date: string | null }>(
      `select distinct on (upper(btrim(base_currency)))
         upper(btrim(base_currency)) as base_currency,
         rate::text as rate,
         to_char(rate_date, 'YYYY-MM-DD') as rate_date
       from public.fx_rate_snapshots
       where upper(btrim(quote_currency)) = 'TRY'
         and rate > 0
         and rate_date <= $1::date
       order by upper(btrim(base_currency)), rate_date desc,
                case source when 'tcmb' then 0 when 'bank' then 1 when 'manual' then 2 else 3 end,
                fetched_at desc`,
      [asOfDate],
    );
    ingest(res?.rows ?? []);
  } catch (err) {
    if (!isMissingRelationError(err)) throw err;
    const fallback = await pool
      .query<{ base_currency: string; rate: string; rate_date: string | null }>(
        `select upper(btrim(base_currency)) as base_currency,
                rate::text as rate,
                to_char(rate_date, 'YYYY-MM-DD') as rate_date
           from public.fx_latest_rates
          where upper(btrim(quote_currency)) = 'TRY'
            and rate > 0
            and rate_date <= $1::date`,
        [asOfDate],
      )
      .catch((fallbackErr: unknown) => {
        if (isMissingRelationError(fallbackErr)) return { rows: [] };
        throw fallbackErr;
      });
    ingest(fallback?.rows ?? []);
  }
  return { fxRates, rateDates, asOfDate };
}

function isMissingRelationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703" || code === "3F000";
}

export interface ScenarioDebtAndLoanContext {
  debt: DebtMonthLite[];
  fxRates: FxRateLookup;
  unconvertedForeignCount: number;
  missingFxCurrencies: string[];
  missingDebtAmountCount: number;
}

export async function loadScenarioDebtAndLoanContext(
  pool: Pool,
  baselineMonths: CashMonth[],
  asOfDate: string = istanbulDateISO(),
): Promise<ScenarioDebtAndLoanContext> {
  const [items, spotFx, activeLoansRes] = await Promise.all([
    loadMaturityItems(pool),
    loadScenarioSpotFxRates(pool, asOfDate),
    pool
      .query<{
        currency: string;
        remaining_principal: string | null;
        start_month: string | null;
        term_months: number | null;
      }>(
        `select
           upper(btrim(coalesce(l.currency, 'TRY'))) as currency,
           coalesce(
             (select sum(greatest(0, coalesce(li.principal_component, li.amount) - coalesce(li.paid_amount, 0)))
                from public.loan_installments li
               where li.loan_id = l.id
                 and li.status in ('planned', 'unpaid', 'partial', 'late')
                 and li.amount is not null),
             l.principal
           )::numeric(14,2)::text as remaining_principal,
           to_char(l.first_payment_date, 'YYYY-MM-01') as start_month,
           l.term_months
         from public.loans l
         where l.archived_at is null
           and coalesce(l.status, 'active') = 'active'`,
      )
      .catch((err: unknown) => {
        if (isMissingRelationError(err)) {
          return { rows: [] as Array<{ currency: string; remaining_principal: string | null; start_month: string | null; term_months: number | null }> };
        }
        throw err;
      }),
  ]);

  const debtBuckets = debtServiceByMonth(items, spotFx.fxRates);
  let unconvertedForeignCount = 0;
  let missingDebtAmountCount = 0;
  const missingCcySet = new Set<string>();

  const monthMap = new Map<string, { knownOutflow: number; activePrincipalTry: number }>();
  for (const m of baselineMonths) {
    monthMap.set(m.monthStart, { knownOutflow: 0, activePrincipalTry: 0 });
  }
  for (const b of debtBuckets) {
    unconvertedForeignCount += b.unconvertedForeignCount;
    missingDebtAmountCount += b.missingCount;
    for (const ccy of b.missingFxCurrencies) missingCcySet.add(ccy);
    const cur = monthMap.get(b.monthStart) ?? { knownOutflow: 0, activePrincipalTry: 0 };
    cur.knownOutflow = b.knownOutflow;
    monthMap.set(b.monthStart, cur);
  }

  for (const loan of activeLoansRes?.rows ?? []) {
    const ccy = String(loan.currency ?? "TRY").trim().toUpperCase() || "TRY";
    const nativePrin = moneyOrNull(loan.remaining_principal) ?? 0;
    if (nativePrin <= 0) continue;
    const rawFx = ccy === "TRY" ? 1 : spotFx.fxRates[ccy];
    const fxVal = rateOrNull(rawFx as string | number | null | undefined);
    if (rawFx == null || fxVal == null || fxVal <= 0) {
      unconvertedForeignCount += 1;
      missingCcySet.add(ccy);
      continue;
    }
    const prinTry = ccy === "TRY" ? nativePrin : money(decimal(nativePrin).times(decimal(rawFx)));
    const startMonth = loan.start_month;
    const endMonth =
      startMonth && loan.term_months && loan.term_months > 0
        ? addMonthsISO(startMonth, loan.term_months)
        : null;
    for (const [mStart, entry] of monthMap.entries()) {
      const inRange =
        (!startMonth || mStart >= startMonth) && (!endMonth || mStart < endMonth);
      if (inRange) {
        entry.activePrincipalTry = money(decimal(entry.activePrincipalTry).plus(decimal(prinTry)));
      }
    }
  }

  const debt: DebtMonthLite[] = Array.from(monthMap.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([mStart, v]) => ({
      monthStart: mStart,
      knownOutflow: v.knownOutflow,
      activePrincipalTry: v.activePrincipalTry,
    }));

  return {
    debt,
    fxRates: spotFx.fxRates,
    unconvertedForeignCount,
    missingFxCurrencies: Array.from(missingCcySet).sort(),
    missingDebtAmountCount,
  };
}

export interface OptimizationCandidate {
  key: string;
  label: string;
  assumptions: ScenarioAssumptions;
  finalCash: number | null;
  finalDelta: number | null;
  maxCashGap: number | null;
  baselineFirstNegative: string | null;
  firstNegative: string | null;
  confidence: "high" | "medium" | "low";
}

export async function estimateOptimizationCandidates(pool: Pool): Promise<OptimizationCandidate[]> {
  const baseline: CashMonth[] = await loadCashMonths(pool);
  if (baseline.length === 0) return [];
  const today = istanbulDateISO();

  const [debtCtx, lines, approvedExternal] = await Promise.all([
    loadScenarioDebtAndLoanContext(pool, baseline, today),
    loadCashflowLines(pool),
    loadApprovedExternalAssumptions(pool),
  ]);
  const debt = debtCtx.debt;
  const { topOutflowLabel, topIncomeLabel } = await discoverTopCounterpartyLabels(pool, lines);
  const resolvedFactoring = resolveAssumptionsWithExternal({}, approvedExternal);
  const defaultFactoringFeePct = resolvedFactoring.effectiveAssumptions.factoringFeePct ?? 0.04;

  const candidates: Array<{ key: string; label: string; assumptions: ScenarioAssumptions }> = [];
  if (topOutflowLabel) {
    candidates.push({
      key: `delay_${slugKey(topOutflowLabel)}_1m`,
      label: `Ödeme erteleme: ${topOutflowLabel} (1 ay)`,
      assumptions: { targetOutflowLabel: topOutflowLabel, targetOutflowDelayMonths: 1 },
    });
  }
  if (topIncomeLabel) {
    candidates.push({
      key: `factor_${slugKey(topIncomeLabel)}`,
      label: `Çek/faktoring: ${topIncomeLabel} tahsilatı öne çek`,
      assumptions: {
        factoringIncomeLabel: topIncomeLabel,
        factoringAdvanceMonth: baseline[0].monthStart.slice(0, 7),
        factoringFeePct: defaultFactoringFeePct,
      },
    });
  }
  candidates.push({
    key: "income_plus_10",
    label: "Gelir artışı: +%10",
    assumptions: { revenuePct: 0.1 },
  });
  candidates.push({
    key: "expense_efficiency_5",
    label: "Gider disiplini: -%5 işletme gideri",
    assumptions: { efficiencyPct: 0.05 },
  });
  if (topOutflowLabel && topIncomeLabel) {
    candidates.push({
      key: `combo_${slugKey(topOutflowLabel)}_${slugKey(topIncomeLabel)}`,
      label: `Kombinasyon: ${topOutflowLabel} ertele + ${topIncomeLabel} faktoring`,
      assumptions: {
        targetOutflowLabel: topOutflowLabel,
        targetOutflowDelayMonths: 1,
        factoringIncomeLabel: topIncomeLabel,
        factoringAdvanceMonth: baseline[0].monthStart.slice(0, 7),
        factoringFeePct: defaultFactoringFeePct,
      },
    });
  }

  const out: OptimizationCandidate[] = [];
  for (const c of candidates) {
    const { effectiveAssumptions } = resolveAssumptionsWithExternal(c.assumptions, approvedExternal);
    const adj = buildScenarioAdjustmentsFromLines(lines, effectiveAssumptions);
    const months = applyScenario(baseline, effectiveAssumptions, debt, adj);
    const cmp = compareScenarioToBaseline(months);
    const usesDebt =
      Boolean(effectiveAssumptions.includeDebtService) ||
      (effectiveAssumptions.loanInterestShockPct ?? 0) !== 0;
    const conf =
      usesDebt && debtCtx.missingFxCurrencies.length > 0 ? "low" : scenarioConfidence(cmp);
    out.push({
      key: c.key,
      label: c.label,
      assumptions: effectiveAssumptions,
      finalCash: cmp.scenarioFinalCash,
      finalDelta: cmp.finalDelta,
      maxCashGap: cmp.maxCashGap,
      baselineFirstNegative: cmp.baselineFirstNegative,
      firstNegative: cmp.scenarioFirstNegative,
      confidence: conf,
    });
  }

  return out.sort((a, b) => {
    const aGap = a.maxCashGap ?? Number.POSITIVE_INFINITY;
    const bGap = b.maxCashGap ?? Number.POSITIVE_INFINITY;
    if (aGap !== bGap) return aGap - bGap;
    const aFinal = a.finalCash ?? Number.NEGATIVE_INFINITY;
    const bFinal = b.finalCash ?? Number.NEGATIVE_INFINITY;
    return bFinal - aFinal;
  });
}

function toScenarioExternalContext(a: ExternalAssumption): ScenarioExternalContext {
  const mapping = describeExternalMapping(a);
  return {
    id: a.id,
    assumptionType: a.assumption_type,
    label: a.label,
    value: a.value_numeric,
    unit: a.unit,
    currency: a.currency,
    sourceName: a.source_name,
    sourceDate: a.source_date,
    sourceHref: "/data/assumptions",
    mappedField: mapping.mappedField,
    mappedValue: mapping.mappedValue,
    mappingSummary: mapping.mappingSummary,
  };
}

export interface ScenarioExternalBaseline {
  approved: ScenarioExternalContext[];
  defaultAssumptions: ScenarioAssumptions;
}

export async function loadScenarioExternalBaseline(pool: Pool): Promise<ScenarioExternalBaseline> {
  const approvedRaw = await loadApprovedExternalAssumptions(pool);
  const { effectiveAssumptions } = resolveAssumptionsWithExternal({}, approvedRaw);
  return {
    approved: approvedRaw.map(toScenarioExternalContext),
    defaultAssumptions: effectiveAssumptions,
  };
}

export async function createScenario(
  pool: Pool,
  input: { name: string; description?: string; scenarioType: ScenarioType; baselineLabel?: string; baselineMonthCount?: number },
  actorId: string,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const ins = await client.query(
      `insert into public.scenarios (name, description, scenario_type, baseline_label, baseline_month_count, created_by)
       values ($1,$2,$3,$4,$5,$6) returning id`,
      [input.name, input.description ?? null, input.scenarioType, input.baselineLabel ?? null, input.baselineMonthCount ?? null, actorId],
    );
    const id: string = ins.rows[0].id;
    await audit(client, {
      actor: actorId, action: "create_scenario", entityTable: "scenario_runs", entityId: id,
      after: { name: input.name, type: input.scenarioType },
    });
    await client.query("commit");
    return id;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/** Disclosed assumption rows (explicit, never hidden) written per run. */
function assumptionRows(a: ScenarioAssumptions): Array<{ key: string; value: number | null; unit: string; description: string }> {
  const rows: Array<{ key: string; value: number | null; unit: string; description: string }> = [];
  if (a.revenuePct != null && a.revenuePct !== 0) rows.push({ key: "revenuePct", value: a.revenuePct, unit: "oran", description: "Gelir yüzde değişimi" });
  if (a.expensePct != null && a.expensePct !== 0) rows.push({ key: "expensePct", value: a.expensePct, unit: "oran", description: "Gider yüzde değişimi" });
  if (a.customerDelayMonths != null && a.customerDelayMonths !== 0) rows.push({ key: "customerDelayMonths", value: a.customerDelayMonths, unit: "ay", description: "Müşteri tahsilat gecikmesi" });
  if (a.capacityUtilizationPct != null && a.capacityUtilizationPct !== 0) rows.push({ key: "capacityUtilizationPct", value: a.capacityUtilizationPct, unit: "oran", description: "Kapasite kullanım değişimi (imalat kapasitesi)" });
  if (a.efficiencyPct != null && a.efficiencyPct !== 0) rows.push({ key: "efficiencyPct", value: a.efficiencyPct, unit: "oran", description: "Verim değişimi (gider vekili)" });
  if (a.loanInterestShockPct != null && a.loanInterestShockPct !== 0) rows.push({ key: "loanInterestShockPct", value: a.loanInterestShockPct, unit: "oran", description: "Kredi faizi şoku (yıllık oran değişimi)" });
  if (a.includeDebtService) rows.push({ key: "includeDebtService", value: 1, unit: "bayrak", description: "Borç-servisi (çek+taksit) gidere eklendi" });
  if (a.targetIncomeLabel && a.targetIncomeDelayMonths != null && a.targetIncomeDelayMonths !== 0)
    rows.push({ key: "targetIncomeDelayMonths", value: a.targetIncomeDelayMonths, unit: "ay", description: `Hedef gelir gecikmesi: ${a.targetIncomeLabel}` });
  if (a.targetOutflowLabel && a.targetOutflowDelayMonths != null && a.targetOutflowDelayMonths !== 0)
    rows.push({ key: "targetOutflowDelayMonths", value: a.targetOutflowDelayMonths, unit: "ay", description: `Hedef gider/odeme ertelemesi: ${a.targetOutflowLabel}` });
  if (a.factoringIncomeLabel && a.factoringAdvanceMonth)
    rows.push({ key: "factoringAdvanceMonth", value: null, unit: "ay", description: `Faktoring/iskonto advance: ${a.factoringIncomeLabel} -> ${a.factoringAdvanceMonth}` });
  if (a.factoringFeePct != null && a.factoringFeePct !== 0)
    rows.push({ key: "factoringFeePct", value: a.factoringFeePct, unit: "oran", description: "Faktoring/iskonto maliyeti" });
  return rows;
}

function externalContextRows(ctx: ScenarioExternalContext[]): Array<{ key: string; value: number | null; unit: string; description: string }> {
  return ctx.map((a) => ({
    key: `external:${a.assumptionType}`,
    value: a.value,
    unit: a.unit,
    description: `Dış varsayım: ${a.label} (${a.sourceName} / ${a.sourceDate})`,
  }));
}

const comparisonRows = (c: ScenarioComparison): Array<{ metric: string; base: number | null; scen: number | null; delta: number | null }> => [
  { metric: "final_cash", base: c.baselineFinalCash, scen: c.scenarioFinalCash, delta: c.finalDelta },
  { metric: "worst_balance", base: null, scen: c.worstBalance, delta: null },
  { metric: "max_cash_gap", base: null, scen: c.maxCashGap, delta: null },
  { metric: "minimum_financing_need", base: null, scen: c.maxCashGap, delta: null },
];

export interface RunResult {
  runId: string;
  comparison: ScenarioComparison;
  insights: string[];
  missingFxCurrencies?: string[];
}

export async function runScenario(
  pool: Pool,
  scenarioId: string,
  assumptions: ScenarioAssumptions,
  actorId: string,
  options?: { useExternalAssumptions?: boolean; scenarioType?: ScenarioType },
): Promise<RunResult> {
  if (!isValidScenarioUuid(scenarioId)) {
    throw new DomainError("VALIDATION_ERROR", "Geçersiz senaryo kimliği.");
  }

  // baseline is READ (never written)
  const today = istanbulDateISO();
  const baseline: CashMonth[] = await loadCashMonths(pool);
  const [debtCtx, liveWatermark] = await Promise.all([
    loadScenarioDebtAndLoanContext(pool, baseline, today),
    loadLiveSourceWatermark(pool),
  ]);
  const debt = debtCtx.debt;

  let resolvedScenarioType: ScenarioType = options?.scenarioType ?? "combined_custom_scenario";
  if (!options?.scenarioType) {
    const scenMeta = await pool
      .query<{ scenario_type: ScenarioType }>(
        `select scenario_type from public.scenarios where id = $1 limit 1`,
        [scenarioId],
      )
      .catch(() => ({ rows: [] as Array<{ scenario_type: ScenarioType }> }));
    if (scenMeta.rows[0]?.scenario_type) {
      resolvedScenarioType = scenMeta.rows[0].scenario_type;
    }
  }

  const approvedExternal = await loadApprovedExternalAssumptions(pool);
  const externalContext = approvedExternal.map(toScenarioExternalContext);
  const { effectiveAssumptions, appliedExternal } = resolveAssumptionsWithExternal(
    assumptions,
    approvedExternal,
    {
      scenarioType: resolvedScenarioType,
      useExternalAssumptions: options?.useExternalAssumptions ?? true,
    },
  );

  const adjustments = await buildScenarioAdjustments(pool, effectiveAssumptions);
  const usesDebtOrLoanRate =
    Boolean(effectiveAssumptions.includeDebtService) ||
    (effectiveAssumptions.loanInterestShockPct ?? 0) !== 0;
  const activeMissingFxCurrencies = usesDebtOrLoanRate ? debtCtx.missingFxCurrencies : [];

  const baselineSnapshot: ScenarioBaselineSnapshot = {
    fingerprint: liveWatermark.fingerprint,
    capturedAtEpochMs: Date.now(),
    domainDigests: liveWatermark.domainDigests,
  };

  const storedAssumptions: Record<string, unknown> = {
    ...effectiveAssumptions,
    baselineSnapshot,
    ...(liveWatermark.activeLegalEntityId
      ? { legalEntityId: liveWatermark.activeLegalEntityId }
      : {}),
    ...(activeMissingFxCurrencies.length > 0
      ? {
          missingFxCurrencies: activeMissingFxCurrencies,
          unconvertedForeignDebtCount: debtCtx.unconvertedForeignCount,
        }
      : {}),
    ...(externalContext.length > 0
      ? {
          explicitOverrides: assumptions,
          externalContext,
          appliedExternalKeys: appliedExternal.map((x) => x.assumptionType),
        }
      : {}),
  };

  const months = applyScenarioCore(baseline, effectiveAssumptions, debt, adjustments);
  const comparison = compareScenarioToBaseline(months);
  let confidence = scenarioConfidence(comparison);
  const insights = buildScenarioInsights(comparison, effectiveAssumptions);

  if (activeMissingFxCurrencies.length > 0) {
    confidence = "low";
    insights.push(
      `TCMB resmi kuru eksik yabancı para borç servisi/kredi kalemleri (${activeMissingFxCurrencies.join(", ")}, ${debtCtx.unconvertedForeignCount} kayıt) 1:1 TL'ye çevrilmedi; kur eksikliği nedeniyle güven seviyesi 'low' olarak sınırlandı.`,
    );
  }
  if (appliedExternal.length > 0) {
    insights.push(
      `Dış varsayım baz girdileri uygulandı (/data/assumptions): ${appliedExternal.map((a) => `${a.label} → ${a.mappingSummary}`).join("; ")}.`,
    );
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const runIns = await client.query(
      `insert into public.scenario_runs
         (scenario_id, assumptions, baseline_final_cash, scenario_final_cash, final_delta,
          baseline_first_negative, scenario_first_negative, worst_month, worst_balance,
          max_cash_gap, recovery_month, month_count, null_month_count, confidence, notes)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning id`,
      [
        scenarioId, JSON.stringify(storedAssumptions),
        comparison.baselineFinalCash, comparison.scenarioFinalCash, comparison.finalDelta,
        comparison.baselineFirstNegative, comparison.scenarioFirstNegative,
        comparison.worstMonth, comparison.worstBalance, comparison.maxCashGap, comparison.recoveryMonth,
        comparison.monthCount, comparison.nullMonthCount, confidence,
        insights.join(" · "),
      ],
    );
    const runId: string = runIns.rows[0].id;

    for (const m of months) {
      await client.query(
        `insert into public.scenario_run_lines
           (run_id, month_start, baseline_income, scenario_income, baseline_expense, scenario_expense,
            baseline_closing, scenario_closing, delta)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         on conflict (run_id, month_start) do nothing`,
        [runId, m.monthStart, m.baselineIncome, m.scenarioIncome, m.baselineExpense, m.scenarioExpense,
         m.baselineClosing, m.scenarioClosing, m.delta],
      );
    }
    for (const ar of [...assumptionRows(effectiveAssumptions), ...externalContextRows(externalContext)]) {
      await client.query(
        `insert into public.scenario_assumptions (run_id, key, value_numeric, unit, description)
         values ($1,$2,$3,$4,$5)`,
        [runId, ar.key, ar.value, ar.unit, ar.description],
      );
    }
    for (const cr of comparisonRows(comparison)) {
      await client.query(
        `insert into public.scenario_comparisons (run_id, metric, baseline_value, scenario_value, delta)
         values ($1,$2,$3,$4,$5) on conflict (run_id, metric) do nothing`,
        [runId, cr.metric, cr.base, cr.scen, cr.delta],
      );
    }
    await audit(client, {
      actor: actorId, action: "run_scenario", entityTable: "scenario_runs", entityId: runId,
      after: {
        scenarioId,
        assumptions: storedAssumptions,
        adjustmentCount: adjustments.length,
        externalContextCount: externalContext.length,
        appliedExternalCount: appliedExternal.length,
        missingFxCurrencies: activeMissingFxCurrencies,
        finalDelta: comparison.finalDelta,
        confidence,
      },
    });
    await client.query("commit");
    return { runId, comparison, insights, missingFxCurrencies: activeMissingFxCurrencies };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/** Convenience: create a scenario and run it in one call (UI path). */
export async function createAndRun(
  pool: Pool,
  input: {
    name: string;
    scenarioType: ScenarioType;
    assumptions: ScenarioAssumptions;
    useExternalAssumptions?: boolean;
  },
  actorId: string,
): Promise<RunResult & { scenarioId: string }> {
  const baseline = await loadCashMonths(pool);
  const first = baseline[0]?.monthStart?.slice(0, 7);
  const last = baseline[baseline.length - 1]?.monthStart?.slice(0, 7);
  const scenarioId = await createScenario(pool, {
    name: input.name, scenarioType: input.scenarioType,
    baselineLabel: baseline.length ? `nakit akış ${baseline.length} ay ${first}..${last}` : "baz veri yok",
    baselineMonthCount: baseline.length,
  }, actorId);
  const run = await runScenario(
    pool,
    scenarioId,
    input.assumptions,
    actorId,
    {
      scenarioType: input.scenarioType,
      useExternalAssumptions: input.useExternalAssumptions ?? true,
    },
  );
  return { scenarioId, ...run };
}

export async function compareScenarioToBaselineRun(pool: Pool, runId: string) {
  if (!isValidScenarioUuid(runId)) return [];
  return (await pool.query(
    `select metric, baseline_value as base, scenario_value as scen, delta
     from public.scenario_comparisons where run_id=$1 order by metric`,
    [runId],
  )).rows.map((x) => ({
    metric: x.metric, base: moneyOrNull(x.base), scen: moneyOrNull(x.scen), delta: moneyOrNull(x.delta),
  }));
}

export async function loadScenarioRun(pool: Pool, runId: string) {
  if (!isValidScenarioUuid(runId)) return null;
  const run = await pool.query(
    `select r.id, r.scenario_id, s.name, s.scenario_type, s.baseline_label,
            to_char(r.run_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as run_at,
            extract(epoch from r.run_at)::numeric(18,3)::text as run_at_epoch,
            r.assumptions, r.baseline_final_cash as base_final, r.scenario_final_cash as scen_final,
            r.final_delta,
            to_char(r.baseline_first_negative,'YYYY-MM-DD') as base_first_neg,
            to_char(r.scenario_first_negative,'YYYY-MM-DD') as scen_first_neg,
            to_char(r.worst_month,'YYYY-MM-DD') as worst_month, r.worst_balance,
            r.max_cash_gap as max_gap, to_char(r.recovery_month,'YYYY-MM-DD') as recovery_month,
            r.month_count, r.null_month_count, r.confidence, r.notes,
            r.total_auto_facility_draw, r.total_incremental_interest_tax,
            r.deferred_receivables_carryover, r.projected_ebitda_try,
            r.projected_min_dscr, coalesce(r.covenant_breach_count, 0) as covenant_breach_count
     from public.scenario_runs r
     join public.scenarios s on s.id=r.scenario_id
     where r.id=$1
       and public.matches_active_legal_entity(
         case
           when (r.assumptions ->> 'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then (r.assumptions ->> 'legalEntityId')::uuid
           else null
         end
       )`,
    [runId],
  );
  if (run.rowCount === 0) return null;

  const [lines, assumptions, liveWatermark] = await Promise.all([
    pool.query(
      `select to_char(month_start,'YYYY-MM-DD') as month_start,
              baseline_income as base_inc, scenario_income as scen_inc,
              baseline_expense as base_exp, scenario_expense as scen_exp,
              baseline_closing as base_close, scenario_closing as scen_close, delta
       from public.scenario_run_lines where run_id=$1 order by month_start`,
      [runId],
    ),
    pool.query(
      `select key, value_numeric as value, unit, description from public.scenario_assumptions where run_id=$1`,
      [runId],
    ),
    loadLiveSourceWatermark(pool),
  ]);

  const rawRow = run.rows[0];
  const runEpochSec = rawRow.run_at_epoch ? Number(rawRow.run_at_epoch) : 0;
  const runAtEpochMs = Number.isFinite(runEpochSec) && runEpochSec > 0 ? Math.round(runEpochSec * 1000) : null;
  const freshness = evaluateScenarioFreshness(rawRow.assumptions, runAtEpochMs, liveWatermark);
  const rawMissingFx = (rawRow.assumptions as { missingFxCurrencies?: unknown } | null)?.missingFxCurrencies;
  const missingFxCurrencies = Array.isArray(rawMissingFx)
    ? rawMissingFx.filter((c): c is string => typeof c === "string")
    : [];

  return {
    run: {
      ...rawRow,
      base_final: moneyOrNull(rawRow.base_final), scen_final: moneyOrNull(rawRow.scen_final),
      final_delta: moneyOrNull(rawRow.final_delta), worst_balance: moneyOrNull(rawRow.worst_balance),
      max_gap: moneyOrNull(rawRow.max_gap),
      total_auto_facility_draw: moneyOrNull(rawRow.total_auto_facility_draw),
      total_incremental_interest_tax: moneyOrNull(rawRow.total_incremental_interest_tax),
      deferred_receivables_carryover: moneyOrNull(rawRow.deferred_receivables_carryover),
      projected_ebitda_try: moneyOrNull(rawRow.projected_ebitda_try),
      projected_min_dscr: rateOrNull(rawRow.projected_min_dscr),
      covenant_breach_count: Number(rawRow.covenant_breach_count ?? 0),
    },
    lines: lines.rows.map((x) => ({
      ...x,
      base_inc: moneyOrNull(x.base_inc), scen_inc: moneyOrNull(x.scen_inc),
      base_exp: moneyOrNull(x.base_exp), scen_exp: moneyOrNull(x.scen_exp),
      base_close: moneyOrNull(x.base_close), scen_close: moneyOrNull(x.scen_close),
      delta: moneyOrNull(x.delta),
    })),
    assumptions: assumptions.rows.map((x) => ({ ...x, value: rateOrNull(x.value) })),
    freshness,
    missingFxCurrencies,
  };
}

export async function listScenarioRuns(pool: Pool) {
  const [r, liveWatermark] = await Promise.all([
    pool.query(
      `select r.id, s.name, s.scenario_type, r.assumptions, r.final_delta, r.confidence,
              to_char(r.scenario_first_negative,'YYYY-MM-DD') as scen_first_neg,
              to_char(r.run_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as run_at,
              extract(epoch from r.run_at)::numeric(18,3)::text as run_at_epoch,
              r.total_auto_facility_draw,
              r.total_incremental_interest_tax,
              r.deferred_receivables_carryover,
              r.projected_min_dscr,
              coalesce(r.covenant_breach_count, 0) as covenant_breach_count
       from public.scenario_runs r join public.scenarios s on s.id=r.scenario_id
       where r.archived_at is null
         and public.matches_active_legal_entity(
           case
             when (r.assumptions ->> 'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             then (r.assumptions ->> 'legalEntityId')::uuid
             else null
           end
         )
       order by r.run_at desc limit 50`,
    ),
    loadLiveSourceWatermark(pool),
  ]);
  return r.rows.map((x) => {
    const runEpochSec = x.run_at_epoch ? Number(x.run_at_epoch) : 0;
    const runAtEpochMs = Number.isFinite(runEpochSec) && runEpochSec > 0 ? Math.round(runEpochSec * 1000) : null;
    const freshness = evaluateScenarioFreshness(x.assumptions, runAtEpochMs, liveWatermark);
    const rawMissingFx = (x.assumptions as { missingFxCurrencies?: unknown } | null)?.missingFxCurrencies;
    const missingFxCurrencies = Array.isArray(rawMissingFx)
      ? rawMissingFx.filter((c): c is string => typeof c === "string")
      : [];
    return {
      ...x,
      is_unified_13w: (x.assumptions as { engine?: string } | null)?.engine === "unified_13w",
      final_delta: moneyOrNull(x.final_delta),
      total_auto_facility_draw: moneyOrNull(x.total_auto_facility_draw),
      total_incremental_interest_tax: moneyOrNull(x.total_incremental_interest_tax),
      deferred_receivables_carryover: moneyOrNull(x.deferred_receivables_carryover),
      projected_min_dscr: rateOrNull(x.projected_min_dscr),
      covenant_breach_count: Number(x.covenant_breach_count ?? 0),
      freshness,
      is_stale: freshness.status === "stale",
      missing_fx_currencies: missingFxCurrencies,
    };
  }) as Array<{
    id: string;
    name: string;
    scenario_type: string;
    is_unified_13w: boolean;
    final_delta: number | null;
    confidence: string;
    scen_first_neg: string | null;
    run_at: string;
    total_auto_facility_draw: number | null;
    total_incremental_interest_tax: number | null;
    deferred_receivables_carryover: number | null;
    projected_min_dscr: number | null;
    covenant_breach_count: number;
    freshness: ScenarioBaselineFreshness;
    is_stale: boolean;
    missing_fx_currencies: string[];
  }>;
}

export {
  loadScenarioComparisonMatrix,
  loadUnifiedScenarioWeeks,
  runUnifiedDynamicScenario,
  simulateUnified13WeekScenario,
} from "./unified-engine";

/** Safe: only removes scenario_* rows (cascade). Baseline is untouched. Audited. */
export async function deleteScenarioRun(pool: Pool, runId: string, actorId: string): Promise<void> {
  if (!isValidScenarioUuid(runId)) {
    throw new DomainError("VALIDATION_ERROR", "Geçersiz senaryo çalıştırma kimliği.");
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const del = await client.query(
      `delete from public.scenario_runs r
        where r.id = $1
          and public.matches_active_legal_entity(
            case
              when (r.assumptions ->> 'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then (r.assumptions ->> 'legalEntityId')::uuid
              else null
            end
          )
        returning r.id`,
      [runId],
    );
    if (del.rowCount !== 1) throw new DomainError("FORBIDDEN", "Bu senaryo silinemedi veya yetkiniz yok.");
    await audit(client, {
      actor: actorId, action: "delete_scenario_run", entityTable: "scenario_runs", entityId: runId,
      after: { deleted: true },
    });
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}
