// Faz 29 + Faz 46 + F5.5 — optimisation engine: runs the deterministic solver and records its PROPOSALS.
//
// ═══ THE BASELINE IS READ, NEVER WRITTEN ═══
//
// This is the Faz 8/13 invariant, restated for a new run type. Everything this module reads —
// payment_instances, checks, loan_installments, invoices, credit_facilities, treasury_policies,
// cashflow_months, payroll_tax_accruals — it reads. The only tables it writes directly are
// optimization_runs, optimization_recommendations, audit_logs, and (via Faz 24A's approval engine)
// approvals / controlled approved-plan execution.
//
// ═══ APPROVAL CONNECTS, IT DOES NOT FORK ═══
//
// `requestOptimizationApproval` calls Faz 24A's requestApproval unchanged, with
// subject_table='optimization_runs' (migration 0072 added that value). No second review table, no
// status column on optimization_runs, no parallel decide/reject logic.
//
// This module does NOT import @/lib/ai — the same one-directional rule Faz 28 established.

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { requestApproval } from "@/lib/approvals/engine";
import { DomainError } from "@/lib/domain-error";
import { moneyOrNull, rateOrNull } from "@/lib/money";
import { resolveFloor } from "@/lib/treasury/engine";
import { parseOrThrow } from "@/lib/validation";
import {
  DEFAULT_OPTIMIZATION_HORIZON_DAYS,
  MAX_OPTIMIZATION_CANDIDATES,
  MAX_OPTIMIZATION_HORIZON_DAYS,
  optimize,
  resolveRecommendationProvenance,
  resultDigest,
  type FacilityHeadroom,
  type ObligationFlexibilityClass,
  type OptimizationFeasibilityStatus,
  type OptimizationInput,
  type OptimizationResult,
  type PaymentCandidate,
  type RecommendationProvenance,
} from "./rules";

export { executeOptimizationPlan } from "./execution";

const uuidSchema = z.uuid();

export function isValidOptimizationUuid(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  return uuidSchema.safeParse(value.trim()).success;
}

export const runOptimizationSchema = z.object({
  name: z.string().trim().min(1, "Çalışma adı zorunlu"),
  objective: z.enum(["min_financing_cost", "max_liquidity_buffer", "min_late_payment"]),
  anchorDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tarih YYYY-AA-GG olmalı"),
  horizonDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_OPTIMIZATION_HORIZON_DAYS)
    .default(DEFAULT_OPTIMIZATION_HORIZON_DAYS),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Para birimi 3 harfli ISO kodu olmalı")
    .default("TRY"),
  maxDelayDays: z.number().int().min(1).max(MAX_OPTIMIZATION_HORIZON_DAYS).nullable().optional(),
  scenarioRunId: z.uuid().nullable().optional(),
});

export interface ForeignCurrencyBucketSummary {
  currency: string;
  obligationCount: number;
  totalNativeAmount: number;
  hasSpotFxRate: boolean;
}

export interface OptimizationDataQuality {
  currency: string;
  anchorDate: string;
  horizonDays: number;
  activeCashAccountCount: number;
  unknownOpeningAccountCount: number;
  openingCash: number | null;
  minCashFloor: number;
  missingAmountCount: number;
  missingAmountSamples: string[];
  excludedForeignObligationCount: number;
  excludedForeignCurrencies: ForeignCurrencyBucketSummary[];
  missingFxCurrencies: string[];
}

export interface OptimizationConstraintsStored {
  openingCash: number | null;
  minCashFloor: number;
  maxDelayDays: number | null;
  drawnAmount: number;
  paymentCount: number;
  hardLockedCount: number;
  hardLockedAmount: number;
  deferrableCount: number;
  deferrableAmount: number;
  inflowDayCount: number;
  facilityCount: number;
  totalFacilityHeadroom: number;
  remainingFacilityHeadroom: number;
  worstBalanceBefore: number;
  worstDateBefore: string | null;
  worstBalanceAfter: number;
  breachDateCount: number;
  feasible: boolean;
  status: OptimizationFeasibilityStatus;
  unclosedShortfall: number;
  infeasibilityReasons: string[];
  haltedReason: string | null;
  computeMs: number;
  maxCandidatesLimit: number;
  maxHorizonDaysLimit: number;
  dataQuality: OptimizationDataQuality | null;
}

const STATUTORY_NAME_REGEX =
  "(vergi|sgk|maaş|maas|bordro|muhtasar|stopaj|kdv|damga vergisi|kurumlar vergisi|geçici vergi|gecici vergi)";

const PAYROLL_OBLIGATION_LABEL: Record<string, string> = {
  NET_MAAS: "Net Personel Maaş Tahakkuku",
  MPHB_STOPAJ: "Muhtasar & Prim Hizmet Stopajı",
  SGK_4A: "SGK 4A İşveren/İşçi Primi",
  DAMGA_VERGISI: "Damga Vergisi Tahakkuku",
  KURUMLAR_GECICI_VERGI: "Kurumlar / Geçici Vergi Tahakkuku",
};

/**
 * Faz 46 + F5.5: Load all dated outflow obligations in `currency` across:
 *   1. `payment_instances` (`unpaid`/`partial`/`planned`/`late`, active non-archived `payments`, `currency = $3`)
 *      — hard deadline when `priority = 'critical'`, `risk_level = 'critical'`,
 *        `flexibility_class = 'critical'`, or statutory tax/SGK/payroll category/label!
 *   2. `checks` (`planned`/`unknown`, `outflow`, `currency = $3`, immovable legal maturity)
 *   3. `loan_installments` (`planned`/`unpaid`/`partial`/`late`, `l.currency = $3`, immovable contractual maturity)
 *   4. Unlinked open `purchase` `invoices` (`open`/`partial`, `gross_amount > allocated_amount`, `currency = $3`)
 *   5. Unpaid `payroll_tax_accruals` (`is_paid = false`, `(accrued_amount - paid_amount) > 0`, `currency = $3`, immovable statutory maturity)
 */
async function loadPaymentCandidates(
  pool: Pool,
  anchorDate: string,
  horizonDays: number,
  currency: string,
): Promise<PaymentCandidate[]> {
  let res;
  try {
    res = await pool.query(
      `select id, label, due_date, amount, hard_deadline, flexibility_class, subject_table
       from (
         select i.id,
                coalesce(p.name, '(kalem)') as label,
                to_char(i.due_date,'YYYY-MM-DD') as due_date,
                (i.amount - coalesce(i.paid_amount, 0)) as amount,
                (
                  p.priority = 'critical'
                  or i.risk_level = 'critical'
                  or p.flexibility_class = 'critical'
                  or coalesce(cat.name, '') ~* $4
                  or coalesce(p.name, '') ~* $4
                ) as hard_deadline,
                p.flexibility_class as flexibility_class,
                'payment_instances'::text as subject_table
         from public.payment_instances i
         left join public.payments p on p.id = i.payment_id
         left join public.categories cat on cat.id = p.category_id
         where i.status in ('unpaid','partial','planned','late')
           and (p.id is null or (p.status = 'active' and p.archived_at is null))
           and coalesce(i.direction, p.direction, 'outflow') = 'outflow'
           and i.currency = $3
           and i.amount is not null
           and (i.amount - coalesce(i.paid_amount, 0)) > 0
           and i.due_date >= $1::date and i.due_date < ($1::date + $2::int)

         union all

         select c.id,
                coalesce(pe.name, c.counterparty_label, 'Çek ' || coalesce(c.serial_no, '')) as label,
                to_char(c.maturity_date,'YYYY-MM-DD') as due_date,
                c.amount,
                true as hard_deadline,
                'hard'::text as flexibility_class,
                'checks'::text as subject_table
         from public.checks c
         left join public.parties pe on pe.id = c.payee_party_id
         where c.status in ('planned','unknown')
           and c.archived_at is null
           and c.direction = 'outflow'
           and c.currency = $3
           and c.amount is not null
           and c.amount > 0
           and c.maturity_date >= $1::date and c.maturity_date < ($1::date + $2::int)

         union all

         select li.id,
                coalesce(l.name, 'Kredi taksiti') || ' #' || coalesce(li.installment_no::text, '?') as label,
                to_char(li.due_date,'YYYY-MM-DD') as due_date,
                li.amount,
                true as hard_deadline,
                'hard'::text as flexibility_class,
                'loan_installments'::text as subject_table
         from public.loan_installments li
         join public.loans l on l.id = li.loan_id
         where li.status in ('planned','unpaid','partial','late')
           and l.archived_at is null
           and l.currency = $3
           and li.amount is not null
           and li.amount > 0
           and li.due_date >= $1::date and li.due_date < ($1::date + $2::int)

         union all

         select inv.id,
                coalesce(pa.name, 'Alım faturası') || coalesce(' #' || inv.invoice_no, '') as label,
                to_char(coalesce(inv.due_date, inv.issue_date),'YYYY-MM-DD') as due_date,
                (inv.gross_amount - coalesce(inv.allocated_amount, 0)) as amount,
                false as hard_deadline,
                'flexible'::text as flexibility_class,
                'invoices'::text as subject_table
         from public.invoices inv
         left join public.parties pa on pa.id = inv.party_id
         where inv.direction = 'purchase'
           and inv.status in ('open','partial')
           and inv.currency = $3
           and inv.gross_amount is not null
           and inv.gross_amount > coalesce(inv.allocated_amount, 0)
           and not (
             inv.settled_by_check_id is not null
             and exists (
               select 1 from public.checks c0
               where c0.id = inv.settled_by_check_id
                 and c0.archived_at is null
                 and c0.status <> 'cancelled'
             )
           )
           and not exists (
             select 1
             from public.payment_instances pi2
             left join public.payments p2 on p2.id = pi2.payment_id
             where pi2.linked_invoice_id = inv.id
               and pi2.status <> 'cancelled'
               and (p2.id is null or (p2.status = 'active' and p2.archived_at is null))
           )
           and not exists (
             select 1
             from public.checks c2
             where coalesce(c2.settled_invoice_id, c2.linked_invoice_id) = inv.id
               and c2.archived_at is null
               and c2.status in ('planned', 'in_portfolio', 'in_bank_collection', 'in_bank_collateral', 'issued_to_vendor')
               and not exists (
                 select 1
                 from public.invoice_allocations ia
                 where ia.invoice_id = inv.id
                   and ia.source_table = 'checks'
                   and ia.source_id = c2.id
                   and ia.reversed_at is null
               )
           )
           and coalesce(inv.due_date, inv.issue_date) >= $1::date
           and coalesce(inv.due_date, inv.issue_date) < ($1::date + $2::int)
       ) candidates
       order by due_date, id`,
      [anchorDate, horizonDays, currency, STATUTORY_NAME_REGEX],
    );
  } catch (err) {
    if ((err as { code?: string })?.code !== "42703") throw err;
    res = await pool.query(
      `select i.id,
              coalesce(p.name, '(kalem)') as label,
              to_char(i.due_date,'YYYY-MM-DD') as due_date,
              (i.amount - coalesce(i.paid_amount, 0)) as amount,
              (p.priority = 'critical' or i.risk_level = 'critical') as hard_deadline,
              null::text as flexibility_class,
              'payment_instances'::text as subject_table
       from public.payment_instances i
       left join public.payments p on p.id = i.payment_id
       where i.status in ('unpaid','partial')
         and i.currency = $3
         and i.amount is not null
         and (i.amount - coalesce(i.paid_amount, 0)) > 0
         and i.due_date >= $1::date and i.due_date < ($1::date + $2::int)
       order by i.due_date, i.id`,
      [anchorDate, horizonDays, currency],
    );
  }

  const candidates: PaymentCandidate[] = res.rows.map((r) => {
    const rawFlex = r.flexibility_class as string | null;
    const flex: ObligationFlexibilityClass | null =
      rawFlex === "hard" || rawFlex === "critical" || rawFlex === "flexible" || rawFlex === "optional"
        ? rawFlex
        : null;
    return {
      id: String(r.id),
      label: String(r.label),
      dueDate: String(r.due_date),
      amount: moneyOrNull(r.amount) ?? 0,
      hardDeadline: Boolean(r.hard_deadline),
      flexibilityClass: flex,
      latestDate: null,
      subjectTable: r.subject_table as PaymentCandidate["subjectTable"],
    };
  });

  // Statutory payroll / tax / SGK accruals (`payroll_tax_accruals`, migration 0117)
  try {
    const ptaRes = await pool.query<{
      id: string;
      obligation_kind: string;
      period_ym: string;
      due_date: string;
      rem_amount: string;
    }>(
      `select pta.id::text as id,
              pta.obligation_kind,
              to_char(pta.period_month, 'YYYY-MM') as period_ym,
              to_char(pta.due_date, 'YYYY-MM-DD') as due_date,
              (pta.accrued_amount - pta.paid_amount)::numeric(14,2)::text as rem_amount
         from public.payroll_tax_accruals pta
        where pta.is_paid = false
          and pta.currency = $3
          and (pta.accrued_amount - pta.paid_amount) > 0
          and pta.due_date >= $1::date
          and pta.due_date < ($1::date + $2::int)
        order by pta.due_date, pta.id`,
      [anchorDate, horizonDays, currency],
    );
    for (const row of ptaRes.rows) {
      const rem = moneyOrNull(row.rem_amount) ?? 0;
      if (rem <= 0) continue;
      const humanKind = PAYROLL_OBLIGATION_LABEL[row.obligation_kind] ?? row.obligation_kind;
      candidates.push({
        id: row.id,
        label: `${humanKind} (${row.period_ym})`,
        dueDate: row.due_date,
        amount: rem,
        hardDeadline: true,
        flexibilityClass: "hard",
        latestDate: null,
        subjectTable: null,
      });
    }
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "42P01" && code !== "42703") throw err;
  }

  // Total, locale-independent order (ISO dates compare lexically; ids by code point).
  candidates.sort((a, b) =>
    a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  return candidates;
}

async function loadFacilityState(
  pool: Pool,
  currency: string,
): Promise<{ facilities: FacilityHeadroom[]; drawnAmount: number }> {
  const [headroomRes, drawnRes] = await Promise.all([
    pool.query(
      `select facility_id, facility_name, available_amount, interest_rate
       from public.credit_facility_utilization
       where status = 'active' and currency = $1 and available_amount > 0
       order by facility_id`,
      [currency],
    ),
    pool.query(
      `select coalesce(sum(drawn_amount), 0) as total_drawn
       from public.credit_facility_utilization
       where status = 'active' and currency = $1`,
      [currency],
    ),
  ]);
  return {
    facilities: headroomRes.rows.map((r) => ({
      id: r.facility_id,
      label: r.facility_name,
      available: moneyOrNull(r.available_amount) ?? 0,
      interestRate: rateOrNull(r.interest_rate),
    })),
    drawnAmount: Math.max(0, moneyOrNull(drawnRes.rows[0]?.total_drawn) ?? 0),
  };
}

/**
 * F5.5: Inspect live data readiness for the chosen `(currency, anchorDate, horizonDays)` window:
 *   - `FIN-03`: active cash/bank accounts with `opening_balance IS NULL`
 *   - `G02`: obligations / planned cashflow lines in the horizon whose amount is `NULL` (`BLANK != ZERO`)
 *   - `DEC-F04-02` & `G06`: obligations in other currencies (kept in separate currency buckets, never mixed `1:1`)
 *     and foreign currencies lacking an official `fx_rate_snapshots` rate (`rate_date <= anchorDate`)
 */
export async function loadOptimizationDataQuality(
  pool: Pool,
  params: { anchorDate: string; horizonDays: number; currency: string },
): Promise<OptimizationDataQuality> {
  const currency = params.currency.trim().toUpperCase();
  const { anchorDate, horizonDays } = params;

  let posRes;
  try {
    posRes = await pool.query<{
      account_count: number | string;
      available_now: string | null;
      unknown_opening_count: number | string;
    }>(
      `select account_count, available_now::text as available_now, unknown_opening_count
       from public.treasury_position_summary where currency = $1`,
      [currency],
    );
  } catch (err) {
    if ((err as { code?: string })?.code !== "42703") throw err;
    posRes = await pool.query<{
      account_count: number | string;
      available_now: string | null;
      unknown_opening_count: number | string;
    }>(
      `select 1::int as account_count, available_now::text as available_now, 0::int as unknown_opening_count
       from public.treasury_position_summary where currency = $1`,
      [currency],
    );
  }

  const posRow = posRes.rows[0];
  const activeCashAccountCount = posRes.rowCount === 0 ? 0 : Number(posRow?.account_count ?? 0);
  const unknownOpeningAccountCount =
    posRes.rowCount === 0 ? 0 : Number(posRow?.unknown_opening_count ?? 0);
  const openingCash: number | null =
    posRes.rowCount === 0
      ? 0
      : unknownOpeningAccountCount > 0 || posRow?.available_now == null
        ? null
        : moneyOrNull(posRow.available_now);

  const minCashFloor = (await resolveFloor(pool, currency, anchorDate)) ?? 0;

  let missingAmountCount = 0;
  let missingAmountSamples: string[] = [];
  try {
    const missRes = await pool.query<{ label: string }>(
      `select label
         from (
           select coalesce(p.name, '(ödeme kalemi)') || ' (' || to_char(i.due_date, 'YYYY-MM-DD') || ')' as label
             from public.payment_instances i
             left join public.payments p on p.id = i.payment_id
            where i.status in ('unpaid', 'partial', 'planned', 'late', 'unknown')
              and (p.id is null or (p.status = 'active' and p.archived_at is null))
              and coalesce(i.direction, p.direction, 'outflow') = 'outflow'
              and i.currency = $3
              and (i.amount is null or i.amount_status = 'missing')
              and i.due_date >= $1::date and i.due_date < ($1::date + $2::int)

           union all

           select coalesce(cl.label, '(nakit satırı)') || ' (' || coalesce(to_char(cl.date_value, 'YYYY-MM-DD'), 'tarihsiz') || ')' as label
             from public.cashflow_lines cl
            where cl.currency = $3
              and (cl.amount is null or cl.amount_status = 'missing')
              and cl.date_value is not null
              and cl.date_value >= $1::date and cl.date_value < ($1::date + $2::int)
         ) m`,
      [anchorDate, horizonDays, currency],
    );
    missingAmountCount = missRes.rowCount ?? missRes.rows.length;
    missingAmountSamples = missRes.rows.slice(0, 5).map((r) => r.label);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "42P01" && code !== "42703") throw err;
  }

  let excludedForeignCurrencies: ForeignCurrencyBucketSummary[] = [];
  let missingFxCurrencies: string[] = [];
  try {
    const fxOblRes = await pool.query<{
      ccy: string;
      cnt: number | string;
      total_native: string;
      has_spot: boolean;
    }>(
      `with foreign_items as (
         select i.currency as ccy, (i.amount - coalesce(i.paid_amount, 0)) as amt
           from public.payment_instances i
           left join public.payments p on p.id = i.payment_id
          where i.status in ('unpaid', 'partial', 'planned', 'late')
            and (p.id is null or (p.status = 'active' and p.archived_at is null))
            and coalesce(i.direction, p.direction, 'outflow') = 'outflow'
            and i.currency <> $3
            and i.amount is not null
            and (i.amount - coalesce(i.paid_amount, 0)) > 0
            and i.due_date >= $1::date and i.due_date < ($1::date + $2::int)

         union all

         select c.currency as ccy, c.amount as amt
           from public.checks c
          where c.status in ('planned', 'unknown')
            and c.archived_at is null
            and c.direction = 'outflow'
            and c.currency <> $3
            and c.amount is not null and c.amount > 0
            and c.maturity_date >= $1::date and c.maturity_date < ($1::date + $2::int)

         union all

         select l.currency as ccy, li.amount as amt
           from public.loan_installments li
           join public.loans l on l.id = li.loan_id
          where li.status in ('planned', 'unpaid', 'partial', 'late')
            and l.archived_at is null
            and l.currency <> $3
            and li.amount is not null and li.amount > 0
            and li.due_date >= $1::date and li.due_date < ($1::date + $2::int)

         union all

         select inv.currency as ccy, (inv.gross_amount - coalesce(inv.allocated_amount, 0)) as amt
           from public.invoices inv
          where inv.direction = 'purchase'
            and inv.status in ('open', 'partial')
            and inv.currency <> $3
            and inv.gross_amount is not null
            and inv.gross_amount > coalesce(inv.allocated_amount, 0)
            and coalesce(inv.due_date, inv.issue_date) >= $1::date
            and coalesce(inv.due_date, inv.issue_date) < ($1::date + $2::int)
       )
       select fi.ccy,
              count(*)::int as cnt,
              coalesce(sum(fi.amt), 0)::numeric(18,2)::text as total_native,
              case
                when fi.ccy = 'TRY' then true
                else exists (
                  select 1
                    from public.fx_rate_snapshots fx
                   where fx.base_currency = fi.ccy
                     and fx.quote_currency = 'TRY'
                     and fx.rate_date <= $1::date
                     and fx.rate > 0
                )
              end as has_spot
         from foreign_items fi
        group by fi.ccy
        order by fi.ccy`,
      [anchorDate, horizonDays, currency],
    );

    excludedForeignCurrencies = fxOblRes.rows.map((r) => ({
      currency: r.ccy,
      obligationCount: Number(r.cnt),
      totalNativeAmount: moneyOrNull(r.total_native) ?? 0,
      hasSpotFxRate: Boolean(r.has_spot),
    }));

    const unratedSet = new Set<string>(
      excludedForeignCurrencies.filter((b) => !b.hasSpotFxRate).map((b) => b.currency),
    );
    if (currency !== "TRY") {
      const selfRateRes = await pool.query<{ ok: boolean }>(
        `select exists (
           select 1
             from public.fx_rate_snapshots fx
            where fx.base_currency = $1
              and fx.quote_currency = 'TRY'
              and fx.rate_date <= $2::date
              and fx.rate > 0
         ) as ok`,
        [currency, anchorDate],
      );
      if (!selfRateRes.rows[0]?.ok) {
        unratedSet.add(currency);
      }
    }
    missingFxCurrencies = [...unratedSet].sort();
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "42P01" && code !== "42703") throw err;
  }

  const excludedForeignObligationCount = excludedForeignCurrencies.reduce(
    (s, x) => s + x.obligationCount,
    0,
  );

  return {
    currency,
    anchorDate,
    horizonDays,
    activeCashAccountCount,
    unknownOpeningAccountCount,
    openingCash,
    minCashFloor,
    missingAmountCount,
    missingAmountSamples,
    excludedForeignObligationCount,
    excludedForeignCurrencies,
    missingFxCurrencies,
  };
}

/**
 * Run the optimiser and persist what it proposed.
 *
 * FIN-03 (Faz 46 + F5.5): When active cash accounts exist for `currency` with unknown opening balance
 * (`unknown_opening_count > 0` or `available_now IS NULL`), `openingCash` stays `null` and
 * `optimize()` halts cleanly with `haltedReason` instead of fabricating a `0`-cash simulation.
 */
export async function runOptimization(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<{
  runId: string;
  result: OptimizationResult;
  digest: string;
  computeMs: number;
  dataQuality: OptimizationDataQuality;
  warning?: string | null;
}> {
  const input = parseOrThrow(runOptimizationSchema, raw, "Optimizasyon çalışması");

  const [dataQuality, inflowRes, payments, facilityState] = await Promise.all([
    loadOptimizationDataQuality(pool, {
      anchorDate: input.anchorDate,
      horizonDays: input.horizonDays,
      currency: input.currency,
    }),
    pool.query(
      `select to_char(flow_date,'YYYY-MM-DD') as flow_date, sum(amount_signed) as amount
       from public.liquidity_forecast_daily
       where currency = $1 and certainty = 'contracted' and amount_signed > 0
         and flow_date >= $2::date and flow_date < ($2::date + $3::int)
       group by flow_date order by flow_date`,
      [input.currency, input.anchorDate, input.horizonDays],
    ),
    loadPaymentCandidates(pool, input.anchorDate, input.horizonDays, input.currency),
    loadFacilityState(pool, input.currency),
  ]);

  if (payments.length > MAX_OPTIMIZATION_CANDIDATES) {
    throw new DomainError(
      "VALIDATION",
      `Optimizasyon veri hacmi sınırı aşıldı: seçili ufukta ${payments.length} aday yükümlülük bulundu (azami sınır: ${MAX_OPTIMIZATION_CANDIDATES}). Lütfen ufuk gün sayısını daraltarak çalıştırın.`,
    );
  }

  const solverInput: OptimizationInput = {
    objective: input.objective,
    anchorDate: input.anchorDate,
    horizonDays: input.horizonDays,
    openingCash: dataQuality.openingCash,
    minCashFloor: dataQuality.minCashFloor,
    maxDelayDays: input.maxDelayDays ?? null,
    inflows: inflowRes.rows.map((r) => ({ date: r.flow_date, amount: moneyOrNull(r.amount) ?? 0 })),
    payments,
    facilities: facilityState.facilities,
    drawnAmount: facilityState.drawnAmount,
  };

  const solveStart = performance.now();
  const result = optimize(solverInput);
  const digest = resultDigest(result);
  const computeMs = Number((performance.now() - solveStart).toFixed(3));

  const storedConstraints: OptimizationConstraintsStored = {
    openingCash: dataQuality.openingCash,
    minCashFloor: dataQuality.minCashFloor,
    maxDelayDays: input.maxDelayDays ?? null,
    drawnAmount: facilityState.drawnAmount,
    paymentCount: solverInput.payments.length,
    hardLockedCount: result.hardLockedCount,
    hardLockedAmount: result.hardLockedAmount,
    deferrableCount: result.deferrableCount,
    deferrableAmount: result.deferrableAmount,
    inflowDayCount: solverInput.inflows.length,
    facilityCount: solverInput.facilities.length,
    totalFacilityHeadroom: result.totalFacilityHeadroom,
    remainingFacilityHeadroom: result.remainingFacilityHeadroom,
    worstBalanceBefore: result.worstBalanceBefore,
    worstDateBefore: result.worstDateBefore,
    worstBalanceAfter: result.worstBalanceAfter,
    breachDateCount: result.breachDates.length,
    feasible: result.feasible,
    status: result.status,
    unclosedShortfall: result.unclosedShortfall,
    infeasibilityReasons: result.infeasibilityReasons,
    haltedReason: result.haltedReason ?? null,
    computeMs,
    maxCandidatesLimit: MAX_OPTIMIZATION_CANDIDATES,
    maxHorizonDaysLimit: MAX_OPTIMIZATION_HORIZON_DAYS,
    dataQuality,
  };

  const client = await pool.connect();
  try {
    await client.query("begin");
    const runRes = await client.query(
      `insert into public.optimization_runs
         (name, objective, anchor_date, horizon_days, currency, constraints, scenario_run_id,
          result_digest, created_by)
       values ($1,$2,$3::date,$4,$5,$6::jsonb,$7,$8,$9)
       returning id`,
      [
        input.name,
        input.objective,
        input.anchorDate,
        input.horizonDays,
        input.currency,
        JSON.stringify(storedConstraints),
        input.scenarioRunId ?? null,
        digest,
        actorId,
      ],
    );
    const runId = runRes.rows[0].id;

    for (const rec of result.recommendations) {
      await client.query(
        `insert into public.optimization_recommendations
           (run_id, rank, action_kind, subject_table, subject_id, subject_label,
            current_date_value, proposed_date, amount, currency, expected_effect,
            rationale_codes, rationale_note, confidence)
         values ($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9,$10,$11,$12,$13,$14)`,
        [
          runId,
          rec.rank,
          rec.actionKind,
          rec.subjectTable,
          rec.subjectId,
          rec.subjectLabel,
          rec.currentDate,
          rec.proposedDate,
          rec.amount,
          input.currency,
          rec.expectedEffect,
          rec.rationaleCodes,
          rec.rationaleNote,
          rec.confidence,
        ],
      );
    }

    await audit(client, {
      actor: actorId,
      action: "run_optimization",
      entityTable: "optimization_runs",
      entityId: runId,
      after: {
        objective: input.objective,
        anchorDate: input.anchorDate,
        currency: input.currency,
        maxDelayDays: input.maxDelayDays ?? null,
        recommendationCount: result.recommendations.length,
        worstBalanceBefore: result.worstBalanceBefore,
        worstBalanceAfter: result.worstBalanceAfter,
        feasible: result.feasible,
        status: result.status,
        unclosedShortfall: result.unclosedShortfall,
        haltedReason: result.haltedReason ?? null,
        computeMs,
        digest,
        mutatedFinancialRecords: false,
        automated: true,
        proposalsOnly: true,
      },
    });
    await client.query("commit");
    return {
      runId,
      result,
      digest,
      computeMs,
      dataQuality,
      warning: result.haltedReason ?? null,
    };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Send an optimisation run for approval, through Faz 24A's entity.
 */
export async function requestOptimizationApproval(
  pool: Pool,
  runId: string,
  actorId: string,
): Promise<{ approvalId: string }> {
  const cleanRunId = parseOrThrow(uuidSchema, runId, "Optimizasyon çalışması kimliği");
  const res = await pool.query(
    `select o.id, o.name, o.objective, o.currency,
            coalesce(sum(r.expected_effect), 0) as total_effect,
            count(r.id) as rec_count
     from public.optimization_runs o
     left join public.optimization_recommendations r on r.run_id = o.id
     where o.id = $1
     group by o.id, o.name, o.objective, o.currency`,
    [cleanRunId],
  );
  if (res.rowCount === 0) throw new DomainError("NOT_FOUND", "Optimizasyon çalışması bulunamadı.");
  const run = res.rows[0];
  if (Number(run.rec_count) === 0) {
    throw new DomainError("Bu çalışma hiç öneri üretmedi — onaya gönderilecek bir şey yok.");
  }

  return requestApproval(
    pool,
    {
      subjectTable: "optimization_runs",
      subjectId: cleanRunId,
      subjectLabel: `${run.name} (${run.objective})`,
      requestKind: "other",
      amount: moneyOrNull(run.total_effect) ?? undefined,
      currency: String(run.currency ?? "TRY"),
    },
    actorId,
  );
}

/* ── reads ────────────────────────────────────────────────────────────────────────────── */

function parseStoredConstraints(raw: unknown): OptimizationConstraintsStored | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const rawStatus = c.status;
  const haltedReason = typeof c.haltedReason === "string" && c.haltedReason ? c.haltedReason : null;
  const unclosedShortfall = moneyOrNull(c.unclosedShortfall as number | string | null) ?? 0;
  const status: OptimizationFeasibilityStatus =
    rawStatus === "feasible" || rawStatus === "infeasible" || rawStatus === "halted_missing_data"
      ? rawStatus
      : haltedReason
        ? "halted_missing_data"
        : unclosedShortfall > 0
          ? "infeasible"
          : "feasible";
  const feasible = typeof c.feasible === "boolean" ? c.feasible : status === "feasible";

  return {
    openingCash: c.openingCash == null ? null : moneyOrNull(c.openingCash as number | string),
    minCashFloor: moneyOrNull(c.minCashFloor as number | string | null) ?? 0,
    maxDelayDays: typeof c.maxDelayDays === "number" ? c.maxDelayDays : null,
    drawnAmount: moneyOrNull(c.drawnAmount as number | string | null) ?? 0,
    paymentCount: Number(c.paymentCount ?? 0),
    hardLockedCount: Number(c.hardLockedCount ?? 0),
    hardLockedAmount: moneyOrNull(c.hardLockedAmount as number | string | null) ?? 0,
    deferrableCount: Number(c.deferrableCount ?? 0),
    deferrableAmount: moneyOrNull(c.deferrableAmount as number | string | null) ?? 0,
    inflowDayCount: Number(c.inflowDayCount ?? 0),
    facilityCount: Number(c.facilityCount ?? 0),
    totalFacilityHeadroom: moneyOrNull(c.totalFacilityHeadroom as number | string | null) ?? 0,
    remainingFacilityHeadroom:
      moneyOrNull(c.remainingFacilityHeadroom as number | string | null) ?? 0,
    worstBalanceBefore: moneyOrNull(c.worstBalanceBefore as number | string | null) ?? 0,
    worstDateBefore: typeof c.worstDateBefore === "string" ? c.worstDateBefore : null,
    worstBalanceAfter: moneyOrNull(c.worstBalanceAfter as number | string | null) ?? 0,
    breachDateCount: Number(c.breachDateCount ?? 0),
    feasible,
    status,
    unclosedShortfall,
    infeasibilityReasons: Array.isArray(c.infeasibilityReasons)
      ? c.infeasibilityReasons.filter((x): x is string => typeof x === "string")
      : [],
    haltedReason,
    computeMs: typeof c.computeMs === "number" && Number.isFinite(c.computeMs) ? c.computeMs : 0,
    maxCandidatesLimit: Number(c.maxCandidatesLimit ?? MAX_OPTIMIZATION_CANDIDATES),
    maxHorizonDaysLimit: Number(c.maxHorizonDaysLimit ?? MAX_OPTIMIZATION_HORIZON_DAYS),
    dataQuality:
      c.dataQuality && typeof c.dataQuality === "object"
        ? (c.dataQuality as OptimizationDataQuality)
        : null,
  };
}

function parseExecutedPaymentRunCode(notes: string | null): string | null {
  if (!notes) return null;
  const match = /\[EXECUTED:([^:\]]+):/.exec(notes);
  if (!match) return null;
  const code = match[1]?.trim() ?? "";
  return code && code !== "NO_BATCH" ? code : null;
}

export async function loadOptimizationRuns(pool: Pool, limit = 50) {
  const res = await pool.query(
    `select s.run_id, s.name, s.objective, to_char(s.anchor_date,'YYYY-MM-DD') as anchor_date,
            s.horizon_days, s.currency, s.scenario_run_id::text as scenario_run_id,
            s.recommendation_count, s.total_expected_effect,
            s.timing_actions, s.financing_actions, s.approval_status, s.approval_round, s.result_digest,
            o.constraints, o.notes
     from public.optimization_run_summary s
     left join public.optimization_runs o on o.id = s.run_id
     order by o.created_at desc nulls last, s.anchor_date desc, s.name
     limit $1`,
    [limit],
  );
  return res.rows.map((r) => {
    const notes = (r.notes as string | null) ?? null;
    const isExecuted = notes != null && notes.includes("[EXECUTED:");
    const executedPaymentRunCode = parseExecutedPaymentRunCode(notes);
    return {
      runId: String(r.run_id),
      name: String(r.name),
      objective: String(r.objective),
      anchorDate: String(r.anchor_date),
      horizonDays: Number(r.horizon_days),
      currency: String(r.currency),
      scenarioRunId: (r.scenario_run_id as string | null) ?? null,
      recommendationCount: Number(r.recommendation_count),
      totalExpectedEffect: moneyOrNull(r.total_expected_effect) ?? 0,
      timingActions: Number(r.timing_actions),
      financingActions: Number(r.financing_actions),
      approvalStatus: (r.approval_status as string | null) ?? null,
      approvalRound: r.approval_round == null ? null : Number(r.approval_round),
      resultDigest: (r.result_digest as string | null) ?? null,
      constraints: parseStoredConstraints(r.constraints),
      notes,
      isExecuted,
      executedPaymentRunCode,
    };
  });
}

export interface LoadedRecommendation {
  id: string;
  rank: number;
  actionKind: string;
  subjectTable: string | null;
  subjectId: string | null;
  subjectLabel: string | null;
  currentDate: string | null;
  proposedDate: string | null;
  shiftDays: number | null;
  amount: number | null;
  currency: string;
  expectedEffect: number | null;
  rationaleCodes: string[];
  rationaleNote: string | null;
  confidence: number | null;
  provenance: RecommendationProvenance;
}

export async function loadRecommendations(
  pool: Pool,
  runId: string,
): Promise<LoadedRecommendation[]> {
  const cleanRunId = parseOrThrow(uuidSchema, runId, "Optimizasyon çalışması kimliği");
  const res = await pool.query(
    `select recommendation_id, rank, action_kind, subject_table, subject_id::text as subject_id,
            subject_label,
            to_char(current_date_value,'YYYY-MM-DD') as current_date_value,
            to_char(proposed_date,'YYYY-MM-DD') as proposed_date,
            shift_days, amount, currency, expected_effect, rationale_codes, rationale_note,
            confidence
     from public.optimization_recommendation_detail
     where run_id = $1::uuid
     order by rank`,
    [cleanRunId],
  );
  return res.rows.map((r) => {
    const subjectTable = (r.subject_table as string | null) ?? null;
    const subjectId = (r.subject_id as string | null) ?? null;
    return {
      id: String(r.recommendation_id),
      rank: Number(r.rank),
      actionKind: String(r.action_kind),
      subjectTable,
      subjectId,
      subjectLabel: (r.subject_label as string | null) ?? null,
      currentDate: (r.current_date_value as string | null) ?? null,
      proposedDate: (r.proposed_date as string | null) ?? null,
      shiftDays: r.shift_days == null ? null : Number(r.shift_days),
      amount: moneyOrNull(r.amount),
      currency: String(r.currency),
      expectedEffect: moneyOrNull(r.expected_effect),
      rationaleCodes: (r.rationale_codes ?? []) as string[],
      rationaleNote: (r.rationale_note as string | null) ?? null,
      confidence: rateOrNull(r.confidence),
      provenance: resolveRecommendationProvenance({ subjectTable, subjectId }),
    };
  });
}

export async function loadScenarioComparisonMatrix(pool: Pool, limit = 200) {
  const res = await pool.query(
    `select scenario_id, scenario_name, scenario_type, run_id, run_at, confidence,
            metric, baseline_value, scenario_value, delta, delta_ratio, magnitude_rank
     from public.scenario_comparison_matrix
     order by metric, magnitude_rank
     limit $1`,
    [limit],
  );
  return res.rows.map((r) => ({
    scenarioId: r.scenario_id,
    scenarioName: r.scenario_name,
    scenarioType: r.scenario_type,
    runId: r.run_id,
    metric: r.metric as string,
    baselineValue: moneyOrNull(r.baseline_value),
    scenarioValue: moneyOrNull(r.scenario_value),
    delta: moneyOrNull(r.delta),
    deltaRatio: rateOrNull(r.delta_ratio),
    magnitudeRank: Number(r.magnitude_rank),
    confidence: r.confidence as string | null,
  }));
}
