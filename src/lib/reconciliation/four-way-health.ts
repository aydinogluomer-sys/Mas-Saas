import type { Pool } from "pg";
import { decimal, moneyOrNull } from "@/lib/money";

/**
 * Explicit kuruş-rounding tolerance bound (`±0,05 TRY`) for 4-way subledger ↔ TDHP GL reconciliation.
 * Strictly "Flag, Never Mutate": deltas in `(0, 0.05]` keep their exact signed `deltaTry` value
 * and are surfaced with `withinRoundingTolerance = true` (`matchKind = "within_rounding_tolerance"`),
 * whereas deltas `> 0.05 TRY` are material discrepancies (`status = "divergent"`).
 */
export const FOUR_WAY_ROUNDING_TOLERANCE_TRY = 0.05 as const;

export type FourWayPillarStatus =
  | "aligned"
  | "divergent"
  | "unknown_opening_balance"
  | "query_failed";

export type FourWayMatchKind =
  | "exact_match"
  | "within_rounding_tolerance"
  | "material_discrepancy"
  | "unknown_opening_balance"
  | "query_failed";

export interface FourWayFxBucket {
  currency: string;
  subledgerNative: number | null;
  glNative: number;
  glBookTry: number;
  spotRateTry: number | null;
  subledgerSpotTry: number | null;
  unknownOpeningCount: number;
}

export interface FourWayPillarRow {
  key: "bank_102" | "ar_ap_120_320" | "checks_101_103" | "loans_300_400";
  title: string;
  tdhpCodes: string;
  subledgerTry: number | null;
  glLedgerTry: number | null;
  deltaTry: number | null;
  aligned: boolean;
  status: FourWayPillarStatus;
  matchKind: FourWayMatchKind;
  withinRoundingTolerance: boolean;
  roundingToleranceTry: number;
  queryFailed: boolean;
  queryError?: string | null;
  unknownOpeningCount?: number;
  fxUnknownOpeningCount?: number;
  fxGlBookTry: number | null;
  totalGlAllCurrenciesTry: number | null;
  provisionalFxEntryCount: number;
  fxBuckets: FourWayFxBucket[];
  responsibleOwner: string;
  matchingRuleSummary: string;
  detail: string;
}

export interface FourWayFxSummary {
  activeCurrencies: string[];
  totalFxGlBookTry: number;
  provisionalFxEntryCount: number;
  fxUnknownOpeningCount: number;
  missingSpotCurrencies: string[];
}

export interface FourWaySubledgerHealth {
  alignedCount: number;
  divergentCount: number;
  unknownCount: number;
  failedCount: number;
  withinRoundingCount: number;
  roundingToleranceTry: number;
  fxSummary: FourWayFxSummary;
  pillars: FourWayPillarRow[];
}

interface SafeQueryOutcome<T> {
  ok: boolean;
  rows: T[];
  error: string | null;
}

async function runSafeQuery<T>(fn: () => Promise<{ rows: T[] }>): Promise<SafeQueryOutcome<T>> {
  try {
    const res = await fn();
    return { ok: true, rows: res.rows, error: null };
  } catch (err: unknown) {
    return {
      ok: false,
      rows: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface RawGlFxBreakdownItem {
  ccy?: string | null;
  debit_native?: string | number | null;
  credit_native?: string | number | null;
  debit_try?: string | number | null;
  credit_try?: string | number | null;
}

interface RawSubFxBucketItem {
  ccy?: string | null;
  active_n?: number | string | null;
  unknown_n?: number | string | null;
  sub_native?: string | number | null;
  spot_rate?: string | number | null;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * M-61 / F4.4: Live 4-Way Subledger ↔ TDHP Management Ledger Reconciliation Health
 * (`Banka/Kasa ↔ 100/102`, `Faturalar ↔ 120/320`, `Çek/Senet ↔ 101/103/121/321`, `Krediler ↔ 300/400`).
 *
 * Guarantees:
 * 1. Pure numeric SQL + Big.js (`decimal`) — zero lossy float casts, zero swallowed errors, strict `FIN-03`.
 * 2. Bug A (`ar_ap_120_320`): canonical F3.3 open AR/AP formula
 *    `greatest(coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0)), 0)`,
 *    excluding `spender_employee_name` purchase bills (which post to `335`, not `320`).
 * 3. Bug B (`loans_300_400`): aligns `partial` loan installments with `recordPartialLoanInstallment`
 *    by deducting the paid principal slice (`paid_amount - round((interest + tax) * paid_amount / amount, 2)`).
 * 4. Bug C (`DEC-F04-02`): pure-TRY subledger pillars compare strictly against pure-TRY GL postings
 *    (`jl.native_currency = 'TRY'` excluding `[VUK280:CCY]` FX revaluation lines), while foreign-currency
 *    native balances, GL book TRY (historical + VUK 280), TCMB spot TRY (`G06` `BLANK != ZERO`), and
 *    `provisional_fx` counts are surfaced transparently without false-positive divergence.
 * 5. Explicit `±0,05 TRY` rounding tolerance (`FOUR_WAY_ROUNDING_TOLERANCE_TRY`) under "Flag, Never Mutate".
 */
export async function loadFourWaySubledgerHealth(pool: Pool): Promise<FourWaySubledgerHealth> {
  const [glRes, bankRes, invRes, checkRes, loanRes] = await Promise.all([
    runSafeQuery(() =>
      pool.query<{
        tdhp_root_code: string;
        debit_try: string;
        credit_try: string;
        fx_debit_try?: string;
        fx_credit_try?: string;
        provisional_fx_n?: number;
        fx_breakdown_json?: unknown;
      }>(
        `with scoped_lines as (
           select ma.tdhp_root_code,
                  jl.entry_id,
                  je.status as entry_status,
                  je.source_type,
                  jl.native_currency,
                  jl.debit_native,
                  jl.credit_native,
                  jl.debit_try,
                  jl.credit_try,
                  coalesce(jl.line_memo, '') as line_memo,
                  (
                    jl.native_currency <> 'TRY'
                    or je.source_type = 'fx_revaluation'
                    or coalesce(jl.line_memo, '') ~ '\\[VUK280:[A-Z]{3}\\]'
                  ) as is_fx_related,
                  case
                    when jl.native_currency <> 'TRY' then jl.native_currency
                    when coalesce(jl.line_memo, '') ~ '\\[VUK280:[A-Z]{3}\\]'
                      then substring(jl.line_memo from '\\[VUK280:([A-Z]{3})\\]')
                    else null
                  end as fx_ccy
             from public.management_accounts ma
             left join public.management_journal_lines jl on jl.account_id = ma.id
             left join public.management_journal_entries je
               on je.id = jl.entry_id
              and je.status in ('posted', 'reversed', 'provisional_fx')
              and (
                (select public.current_legal_entity_id()) is null
                or je.legal_entity_id = (select public.current_legal_entity_id())
                or (je.legal_entity_id is null and (select public.current_legal_entity_is_default()))
              )
            where ma.tdhp_root_code in ('100','101','102','103','120','121','300','320','321','400')
         ),
         fx_by_root_ccy as (
           select tdhp_root_code,
                  fx_ccy as ccy,
                  coalesce(sum(debit_native) filter (where native_currency = fx_ccy and entry_status in ('posted', 'reversed')), 0)::numeric(16,2)::text as debit_native,
                  coalesce(sum(credit_native) filter (where native_currency = fx_ccy and entry_status in ('posted', 'reversed')), 0)::numeric(16,2)::text as credit_native,
                  coalesce(sum(debit_try) filter (where entry_status in ('posted', 'reversed')), 0)::numeric(16,2)::text as debit_try,
                  coalesce(sum(credit_try) filter (where entry_status in ('posted', 'reversed')), 0)::numeric(16,2)::text as credit_try
             from scoped_lines
            where fx_ccy is not null
              and entry_status in ('posted', 'reversed')
            group by tdhp_root_code, fx_ccy
         )
         select sl.tdhp_root_code,
                coalesce(sum(sl.debit_try) filter (where sl.entry_status in ('posted', 'reversed') and not sl.is_fx_related), 0)::numeric(16,2)::text as debit_try,
                coalesce(sum(sl.credit_try) filter (where sl.entry_status in ('posted', 'reversed') and not sl.is_fx_related), 0)::numeric(16,2)::text as credit_try,
                coalesce(sum(sl.debit_try) filter (where sl.entry_status in ('posted', 'reversed') and sl.is_fx_related), 0)::numeric(16,2)::text as fx_debit_try,
                coalesce(sum(sl.credit_try) filter (where sl.entry_status in ('posted', 'reversed') and sl.is_fx_related), 0)::numeric(16,2)::text as fx_credit_try,
                count(distinct sl.entry_id) filter (where sl.entry_status = 'provisional_fx')::int as provisional_fx_n,
                coalesce((
                  select jsonb_agg(
                           jsonb_build_object(
                             'ccy', f.ccy,
                             'debit_native', f.debit_native,
                             'credit_native', f.credit_native,
                             'debit_try', f.debit_try,
                             'credit_try', f.credit_try
                           )
                           order by f.ccy
                         )
                    from fx_by_root_ccy f
                   where f.tdhp_root_code = sl.tdhp_root_code
                ), '[]'::jsonb) as fx_breakdown_json
           from scoped_lines sl
          group by sl.tdhp_root_code`,
      ),
    ),
    runSafeQuery(() =>
      pool.query<{
        active_n: number;
        unknown_n: number;
        sub_try: string | null;
        fx_unknown_n?: number;
        fx_json?: unknown;
      }>(
        `with tx_by_acct as materialized (
           select bt.bank_account_id,
                  bt.currency,
                  sum(bt.amount) as tx_sum
             from public.bank_transactions bt
            where bt.status <> 'ignored'
              and bt.bank_account_id is not null
              and (
                (select public.current_legal_entity_id()) is null
                or bt.legal_entity_id = (select public.current_legal_entity_id())
                or (bt.legal_entity_id is null and (select public.current_legal_entity_is_default()))
              )
            group by bt.bank_account_id, bt.currency
         ),
         acct_balances as (
           select ca.id,
                  ca.currency,
                  ca.opening_balance,
                  coalesce((
                    select sum(t.tx_sum)
                      from tx_by_acct t
                     where t.bank_account_id = ca.id
                       and coalesce(t.currency, ca.currency) = ca.currency
                  ), 0) as tx_sum
             from public.cash_accounts ca
            where ca.is_active = true
              and ca.archived_at is null
              and (
                (select public.current_legal_entity_id()) is null
                or ca.legal_entity_id = (select public.current_legal_entity_id())
                or (ca.legal_entity_id is null and (select public.current_legal_entity_is_default()))
              )
         ),
         fx_grouped as (
           select ab.currency as ccy,
                  count(*)::int as active_n,
                  count(*) filter (where ab.opening_balance is null)::int as unknown_n,
                  case
                    when count(*) filter (where ab.opening_balance is null) > 0 then null::text
                    else coalesce(sum(ab.opening_balance + ab.tx_sum), 0)::numeric(16,2)::text
                  end as sub_native,
                  (
                    select fr.rate::text
                      from public.fx_rate_snapshots fr
                     where fr.base_currency = ab.currency
                       and fr.quote_currency = 'TRY'
                     order by fr.rate_date desc,
                              case fr.source
                                when 'tcmb' then 1
                                when 'bank' then 2
                                when 'manual' then 3
                                else 4
                              end asc,
                              fr.created_at desc
                     limit 1
                  ) as spot_rate
             from acct_balances ab
            where ab.currency <> 'TRY'
            group by ab.currency
         )
         select count(*) filter (where ab.currency = 'TRY')::int as active_n,
                count(*) filter (where ab.currency = 'TRY' and ab.opening_balance is null)::int as unknown_n,
                case
                  when count(*) filter (where ab.currency = 'TRY' and ab.opening_balance is null) > 0 then null::text
                  else coalesce(sum(ab.opening_balance + ab.tx_sum) filter (where ab.currency = 'TRY'), 0)::numeric(16,2)::text
                end as sub_try,
                count(*) filter (where ab.currency <> 'TRY' and ab.opening_balance is null)::int as fx_unknown_n,
                coalesce((
                  select jsonb_agg(
                           jsonb_build_object(
                             'ccy', fg.ccy,
                             'active_n', fg.active_n,
                             'unknown_n', fg.unknown_n,
                             'sub_native', fg.sub_native,
                             'spot_rate', fg.spot_rate
                           )
                           order by fg.ccy
                         )
                    from fx_grouped fg
                ), '[]'::jsonb) as fx_json
           from acct_balances ab`,
      ),
    ),
    runSafeQuery(() =>
      pool.query<{ net_ar_ap_try: string; fx_json?: unknown }>(
        `with open_invoices as (
           select i.currency,
                  case
                    when i.direction = 'sales' then
                      greatest(
                        coalesce(i.payable_amount, i.gross_amount)
                        - greatest(coalesce(i.allocated_amount, 0), coalesce(i.paid_amount, 0)),
                        0
                      )
                    when i.direction = 'purchase'
                     and (i.spender_employee_name is null or btrim(i.spender_employee_name) = '') then
                      -greatest(
                        coalesce(i.payable_amount, i.gross_amount)
                        - greatest(coalesce(i.allocated_amount, 0), coalesce(i.paid_amount, 0)),
                        0
                      )
                    else 0
                  end as signed_open
             from public.invoices i
            where i.status in ('open', 'partial')
              and i.archived_at is null
              and i.bad_debt_at is null
              and (
                (select public.current_legal_entity_id()) is null
                or i.legal_entity_id = (select public.current_legal_entity_id())
                or (i.legal_entity_id is null and (select public.current_legal_entity_is_default()))
              )
         ),
         fx_grouped as (
           select oi.currency as ccy,
                  count(*)::int as active_n,
                  0::int as unknown_n,
                  coalesce(sum(oi.signed_open), 0)::numeric(16,2)::text as sub_native,
                  (
                    select fr.rate::text
                      from public.fx_rate_snapshots fr
                     where fr.base_currency = oi.currency
                       and fr.quote_currency = 'TRY'
                     order by fr.rate_date desc,
                              case fr.source
                                when 'tcmb' then 1
                                when 'bank' then 2
                                when 'manual' then 3
                                else 4
                              end asc,
                              fr.created_at desc
                     limit 1
                  ) as spot_rate
             from open_invoices oi
            where oi.currency <> 'TRY'
              and oi.signed_open <> 0
            group by oi.currency
         )
         select coalesce(sum(oi.signed_open) filter (where oi.currency = 'TRY'), 0)::numeric(16,2)::text as net_ar_ap_try,
                coalesce((
                  select jsonb_agg(
                           jsonb_build_object(
                             'ccy', fg.ccy,
                             'active_n', fg.active_n,
                             'unknown_n', fg.unknown_n,
                             'sub_native', fg.sub_native,
                             'spot_rate', fg.spot_rate
                           )
                           order by fg.ccy
                         )
                    from fx_grouped fg
                ), '[]'::jsonb) as fx_json
           from open_invoices oi`,
      ),
    ),
    runSafeQuery(() =>
      pool.query<{ net_checks_try: string; fx_json?: unknown }>(
        `with active_checks as (
           select coalesce(c.currency, 'TRY') as currency,
                  case
                    when c.direction = 'inflow' then coalesce(c.amount, 0)
                    when c.direction = 'outflow' then -coalesce(c.amount, 0)
                    else 0
                  end as signed_amt
             from public.checks c
            where c.archived_at is null
              and c.status in ('planned', 'in_portfolio', 'in_bank_collection', 'in_bank_collateral', 'issued_to_vendor')
              and (
                (select public.current_legal_entity_id()) is null
                or c.legal_entity_id = (select public.current_legal_entity_id())
                or (c.legal_entity_id is null and (select public.current_legal_entity_is_default()))
              )
         ),
         fx_grouped as (
           select ac.currency as ccy,
                  count(*)::int as active_n,
                  0::int as unknown_n,
                  coalesce(sum(ac.signed_amt), 0)::numeric(16,2)::text as sub_native,
                  (
                    select fr.rate::text
                      from public.fx_rate_snapshots fr
                     where fr.base_currency = ac.currency
                       and fr.quote_currency = 'TRY'
                     order by fr.rate_date desc,
                              case fr.source
                                when 'tcmb' then 1
                                when 'bank' then 2
                                when 'manual' then 3
                                else 4
                              end asc,
                              fr.created_at desc
                     limit 1
                  ) as spot_rate
             from active_checks ac
            where ac.currency <> 'TRY'
              and ac.signed_amt <> 0
            group by ac.currency
         )
         select coalesce(sum(ac.signed_amt) filter (where ac.currency = 'TRY'), 0)::numeric(16,2)::text as net_checks_try,
                coalesce((
                  select jsonb_agg(
                           jsonb_build_object(
                             'ccy', fg.ccy,
                             'active_n', fg.active_n,
                             'unknown_n', fg.unknown_n,
                             'sub_native', fg.sub_native,
                             'spot_rate', fg.spot_rate
                           )
                           order by fg.ccy
                         )
                    from fx_grouped fg
                ), '[]'::jsonb) as fx_json
           from active_checks ac`,
      ),
    ),
    runSafeQuery(() =>
      pool.query<{ loans_try: string; fx_json?: unknown }>(
        `with open_installments as (
           select coalesce(l.currency, 'TRY') as currency,
                  case
                    when li.status = 'partial' and abs(coalesce(li.amount, 0)) > 0 then
                      greatest(
                        coalesce(
                          li.principal_component,
                          greatest(
                            abs(coalesce(li.amount, 0))
                            - coalesce(li.interest_component, 0)
                            - coalesce(li.tax_component, coalesce(li.bsmv_component, 0) + coalesce(li.kkdf_component, 0), 0),
                            0
                          )
                        )
                        - greatest(
                            coalesce(li.paid_amount, 0)
                            - round(
                                (
                                  coalesce(li.interest_component, 0)
                                  + coalesce(li.tax_component, coalesce(li.bsmv_component, 0) + coalesce(li.kkdf_component, 0), 0)
                                )
                                * coalesce(li.paid_amount, 0)
                                / abs(li.amount),
                                2
                              ),
                            0
                          ),
                        0
                      )
                    else
                      coalesce(
                        li.principal_component,
                        greatest(
                          abs(coalesce(li.amount, 0))
                          - coalesce(li.interest_component, 0)
                          - coalesce(li.tax_component, coalesce(li.bsmv_component, 0) + coalesce(li.kkdf_component, 0), 0),
                          0
                        )
                      )
                  end as remaining_principal
             from public.loan_installments li
             join public.loans l on l.id = li.loan_id
            where l.archived_at is null
              and coalesce(l.loan_kind, 'installment') <> 'leasing'
              and li.status in ('planned', 'unpaid', 'late', 'partial')
              and (
                (select public.current_legal_entity_id()) is null
                or l.legal_entity_id = (select public.current_legal_entity_id())
                or (l.legal_entity_id is null and (select public.current_legal_entity_is_default()))
              )
         ),
         fx_grouped as (
           select oi.currency as ccy,
                  count(*)::int as active_n,
                  0::int as unknown_n,
                  coalesce(sum(oi.remaining_principal), 0)::numeric(16,2)::text as sub_native,
                  (
                    select fr.rate::text
                      from public.fx_rate_snapshots fr
                     where fr.base_currency = oi.currency
                       and fr.quote_currency = 'TRY'
                     order by fr.rate_date desc,
                              case fr.source
                                when 'tcmb' then 1
                                when 'bank' then 2
                                when 'manual' then 3
                                else 4
                              end asc,
                              fr.created_at desc
                     limit 1
                  ) as spot_rate
             from open_installments oi
            where oi.currency <> 'TRY'
              and oi.remaining_principal <> 0
            group by oi.currency
         )
         select coalesce(sum(oi.remaining_principal) filter (where oi.currency = 'TRY'), 0)::numeric(16,2)::text as loans_try,
                coalesce((
                  select jsonb_agg(
                           jsonb_build_object(
                             'ccy', fg.ccy,
                             'active_n', fg.active_n,
                             'unknown_n', fg.unknown_n,
                             'sub_native', fg.sub_native,
                             'spot_rate', fg.spot_rate
                           )
                           order by fg.ccy
                         )
                    from fx_grouped fg
                ), '[]'::jsonb) as fx_json
           from open_installments oi`,
      ),
    ),
  ]);

  interface GlRootBucket {
    debit: number;
    credit: number;
    fxDebit: number;
    fxCredit: number;
    provisionalFxCount: number;
    fxByCcy: Map<string, { debitNative: number; creditNative: number; debitTry: number; creditTry: number }>;
  }

  const glMap = new Map<string, GlRootBucket>();
  for (const r of glRes.rows) {
    const fxMap = new Map<
      string,
      { debitNative: number; creditNative: number; debitTry: number; creditTry: number }
    >();
    for (const fxItem of parseJsonArray<RawGlFxBreakdownItem>(r.fx_breakdown_json)) {
      const ccy = typeof fxItem.ccy === "string" ? fxItem.ccy.trim().toUpperCase() : "";
      if (!ccy) continue;
      fxMap.set(ccy, {
        debitNative: moneyOrNull(fxItem.debit_native) ?? 0,
        creditNative: moneyOrNull(fxItem.credit_native) ?? 0,
        debitTry: moneyOrNull(fxItem.debit_try) ?? 0,
        creditTry: moneyOrNull(fxItem.credit_try) ?? 0,
      });
    }
    glMap.set(r.tdhp_root_code, {
      debit: moneyOrNull(r.debit_try) ?? 0,
      credit: moneyOrNull(r.credit_try) ?? 0,
      fxDebit: moneyOrNull(r.fx_debit_try) ?? 0,
      fxCredit: moneyOrNull(r.fx_credit_try) ?? 0,
      provisionalFxCount: Number(r.provisional_fx_n ?? 0),
      fxByCcy: fxMap,
    });
  }

  const netSign = (
    codes: string[],
    sign: "dr_minus_cr" | "cr_minus_dr",
    field: "pure_try" | "fx_try",
  ): number | null => {
    if (!glRes.ok) return null;
    let acc = decimal(0);
    for (const code of codes) {
      const g = glMap.get(code);
      if (!g) continue;
      const dr = field === "pure_try" ? g.debit : g.fxDebit;
      const cr = field === "pure_try" ? g.credit : g.fxCredit;
      acc = sign === "dr_minus_cr" ? acc.plus(decimal(dr).minus(cr)) : acc.plus(decimal(cr).minus(dr));
    }
    return Number(acc.round(2).toFixed(2));
  };

  const buildFxBuckets = (
    codes: string[],
    sign: "dr_minus_cr" | "cr_minus_dr",
    rawSubJson: unknown,
  ): { buckets: FourWayFxBucket[]; provisionalCount: number } => {
    const subItems = parseJsonArray<RawSubFxBucketItem>(rawSubJson);
    const allCcys = new Set<string>();
    const subByCcy = new Map<string, RawSubFxBucketItem>();
    for (const s of subItems) {
      const ccy = typeof s.ccy === "string" ? s.ccy.trim().toUpperCase() : "";
      if (!ccy) continue;
      allCcys.add(ccy);
      subByCcy.set(ccy, s);
    }
    let provisionalCount = 0;
    for (const code of codes) {
      const g = glMap.get(code);
      if (!g) continue;
      provisionalCount += g.provisionalFxCount;
      for (const ccy of g.fxByCcy.keys()) {
        allCcys.add(ccy);
      }
    }

    const buckets: FourWayFxBucket[] = [];
    for (const ccy of [...allCcys].sort()) {
      const subRaw = subByCcy.get(ccy);
      const unknownN = Number(subRaw?.unknown_n ?? 0);
      const subNative =
        unknownN > 0 ? null : subRaw ? (moneyOrNull(subRaw.sub_native) ?? 0) : 0;
      const rawRate = subRaw?.spot_rate != null ? Number(subRaw.spot_rate) : null;
      const spotRateTry = rawRate != null && Number.isFinite(rawRate) && rawRate > 0 ? rawRate : null;
      const subledgerSpotTry =
        subNative !== null && spotRateTry !== null
          ? Number(decimal(subNative).times(spotRateTry).round(2).toFixed(2))
          : null;

      let glNat = decimal(0);
      let glTry = decimal(0);
      for (const code of codes) {
        const fxRow = glMap.get(code)?.fxByCcy.get(ccy);
        if (!fxRow) continue;
        if (sign === "dr_minus_cr") {
          glNat = glNat.plus(decimal(fxRow.debitNative).minus(fxRow.creditNative));
          glTry = glTry.plus(decimal(fxRow.debitTry).minus(fxRow.creditTry));
        } else {
          glNat = glNat.plus(decimal(fxRow.creditNative).minus(fxRow.debitNative));
          glTry = glTry.plus(decimal(fxRow.creditTry).minus(fxRow.debitTry));
        }
      }

      const glNativeNum = Number(glNat.round(2).toFixed(2));
      const glBookTryNum = Number(glTry.round(2).toFixed(2));
      if (
        unknownN === 0 &&
        (subNative ?? 0) === 0 &&
        glNativeNum === 0 &&
        glBookTryNum === 0
      ) {
        continue;
      }

      buckets.push({
        currency: ccy,
        subledgerNative: subNative,
        glNative: glNativeNum,
        glBookTry: glBookTryNum,
        spotRateTry,
        subledgerSpotTry,
        unknownOpeningCount: unknownN,
      });
    }

    return { buckets, provisionalCount };
  };

  const makePillar = (params: {
    key: FourWayPillarRow["key"];
    title: string;
    tdhpCodes: string;
    codes: string[];
    sign: "dr_minus_cr" | "cr_minus_dr";
    subOk: boolean;
    subError: string | null;
    subVal: number | null;
    rawSubFxJson: unknown;
    detail: string;
    responsibleOwner: string;
    matchingRuleSummary: string;
    unknownOpeningCount?: number;
    fxUnknownOpeningCount?: number;
  }): FourWayPillarRow => {
    const glVal = netSign(params.codes, params.sign, "pure_try");
    const fxGlVal = netSign(params.codes, params.sign, "fx_try");
    const totalGlTry =
      glVal !== null && fxGlVal !== null
        ? Number(decimal(glVal).plus(fxGlVal).round(2).toFixed(2))
        : null;
    const { buckets: fxBuckets, provisionalCount } = buildFxBuckets(
      params.codes,
      params.sign,
      params.rawSubFxJson,
    );

    const queryFailed = !params.subOk || !glRes.ok;
    const queryError = !params.subOk ? params.subError : !glRes.ok ? glRes.error : null;

    if (queryFailed) {
      return {
        key: params.key,
        title: params.title,
        tdhpCodes: params.tdhpCodes,
        subledgerTry: null,
        glLedgerTry: glVal,
        deltaTry: null,
        aligned: false,
        status: "query_failed",
        matchKind: "query_failed",
        withinRoundingTolerance: false,
        roundingToleranceTry: FOUR_WAY_ROUNDING_TOLERANCE_TRY,
        queryFailed: true,
        queryError,
        unknownOpeningCount: params.unknownOpeningCount,
        fxUnknownOpeningCount: params.fxUnknownOpeningCount ?? 0,
        fxGlBookTry: fxGlVal,
        totalGlAllCurrenciesTry: totalGlTry,
        provisionalFxEntryCount: provisionalCount,
        fxBuckets,
        responsibleOwner: params.responsibleOwner,
        matchingRuleSummary: params.matchingRuleSummary,
        detail: `${params.detail} · Sorgu hatası nedeniyle mutabakat doğrulanamadı`,
      };
    }

    if ((params.unknownOpeningCount ?? 0) > 0 || params.subVal === null || glVal === null) {
      return {
        key: params.key,
        title: params.title,
        tdhpCodes: params.tdhpCodes,
        subledgerTry: null,
        glLedgerTry: glVal,
        deltaTry: null,
        aligned: false,
        status: "unknown_opening_balance",
        matchKind: "unknown_opening_balance",
        withinRoundingTolerance: false,
        roundingToleranceTry: FOUR_WAY_ROUNDING_TOLERANCE_TRY,
        queryFailed: false,
        queryError: null,
        unknownOpeningCount: params.unknownOpeningCount ?? 0,
        fxUnknownOpeningCount: params.fxUnknownOpeningCount ?? 0,
        fxGlBookTry: fxGlVal,
        totalGlAllCurrenciesTry: totalGlTry,
        provisionalFxEntryCount: provisionalCount,
        fxBuckets,
        responsibleOwner: params.responsibleOwner,
        matchingRuleSummary: params.matchingRuleSummary,
        detail: `FIN-03: ${params.unknownOpeningCount ?? 1} aktif TRY hesapta açılış bakiyesi tanımsız — mutabakat ölçülemez`,
      };
    }

    const delta = Number(decimal(params.subVal).minus(glVal).round(2).toFixed(2));
    const absDelta = Math.abs(delta);
    const aligned = absDelta <= FOUR_WAY_ROUNDING_TOLERANCE_TRY;
    const withinRoundingTolerance = aligned && absDelta >= 0.005;
    const matchKind: FourWayMatchKind = !aligned
      ? "material_discrepancy"
      : withinRoundingTolerance
        ? "within_rounding_tolerance"
        : "exact_match";

    const fxNote =
      fxBuckets.length > 0
        ? ` · Döviz kovası: ${fxBuckets
            .map((b) =>
              b.subledgerNative === null
                ? `${b.currency} (FIN-03 açılış eksik)`
                : `${b.subledgerNative.toFixed(2)} ${b.currency} (GL defter: ${b.glBookTry.toFixed(2)} TRY)`,
            )
            .join(", ")}`
        : "";
    const roundingNote = withinRoundingTolerance
      ? ` · Yuvarlama toleransı içinde (${delta.toFixed(2)} TRY, sınır ±${FOUR_WAY_ROUNDING_TOLERANCE_TRY.toFixed(2)} TRY)`
      : "";

    return {
      key: params.key,
      title: params.title,
      tdhpCodes: params.tdhpCodes,
      subledgerTry: params.subVal,
      glLedgerTry: glVal,
      deltaTry: delta,
      aligned,
      status: aligned ? "aligned" : "divergent",
      matchKind,
      withinRoundingTolerance,
      roundingToleranceTry: FOUR_WAY_ROUNDING_TOLERANCE_TRY,
      queryFailed: false,
      queryError: null,
      unknownOpeningCount: params.unknownOpeningCount ?? 0,
      fxUnknownOpeningCount: params.fxUnknownOpeningCount ?? 0,
      fxGlBookTry: fxGlVal,
      totalGlAllCurrenciesTry: totalGlTry,
      provisionalFxEntryCount: provisionalCount,
      fxBuckets,
      responsibleOwner: params.responsibleOwner,
      matchingRuleSummary: params.matchingRuleSummary,
      detail: `${params.detail}${roundingNote}${fxNote}`,
    };
  };

  const bankRow = bankRes.rows[0];
  const bankUnknownCount = bankRes.ok ? Number(bankRow?.unknown_n ?? 0) : 0;
  const bankFxUnknownCount = bankRes.ok ? Number(bankRow?.fx_unknown_n ?? 0) : 0;

  const pillars: FourWayPillarRow[] = [
    makePillar({
      key: "bank_102",
      title: "Banka & Kasa Alt Defteri",
      tdhpCodes: "100 / 102",
      codes: ["100", "102"],
      sign: "dr_minus_cr",
      subOk: bankRes.ok,
      subError: bankRes.error,
      subVal:
        !bankRes.ok || bankUnknownCount > 0 ? null : (moneyOrNull(bankRow?.sub_try) ?? 0),
      rawSubFxJson: bankRow?.fx_json,
      unknownOpeningCount: bankUnknownCount,
      fxUnknownOpeningCount: bankFxUnknownCount,
      responsibleOwner: "Hazine & Finans Operatörü",
      matchingRuleSummary:
        "Saf TRY aktif kasa+banka (açılış + yok sayılmayan hareketler) ↔ TDHP 100/102 saf TRY net borç; döviz hesapları ve VUK 280 değerlemeleri ayrı kovada izlenir.",
      detail: "TRY aktif kasa+banka bakiyesi ↔ TDHP 100/102 net borç",
    }),
    makePillar({
      key: "ar_ap_120_320",
      title: "Açık Cari Faturalar (Alacak - Borç)",
      tdhpCodes: "120 / 320",
      codes: ["120", "320"],
      sign: "dr_minus_cr",
      subOk: invRes.ok,
      subError: invRes.error,
      subVal: invRes.ok ? (moneyOrNull(invRes.rows[0]?.net_ar_ap_try) ?? 0) : null,
      rawSubFxJson: invRes.rows[0]?.fx_json,
      responsibleOwner: "Alacak / Borç Muhasebesi & SMMM",
      matchingRuleSummary:
        "coalesce(payable_amount, gross_amount) - greatest(allocated_amount, paid_amount) (şüpheli alacak 128 ve personel 335 hariç) ↔ TDHP 120 - 320 saf TRY net.",
      detail: "Açık TRY satış - alış fatura bakiyesi ↔ TDHP 120 - 320 net",
    }),
    makePillar({
      key: "checks_101_103",
      title: "Çek & Senet Portföyü",
      tdhpCodes: "101 / 103 / 121 / 321",
      codes: ["101", "103", "121", "321"],
      sign: "dr_minus_cr",
      subOk: checkRes.ok,
      subError: checkRes.error,
      subVal: checkRes.ok ? (moneyOrNull(checkRes.rows[0]?.net_checks_try) ?? 0) : null,
      rawSubFxJson: checkRes.rows[0]?.fx_json,
      responsibleOwner: "Hazine & Çek Portföy Sorumlusu",
      matchingRuleSummary:
        "Portföy/tahsil/teminat alınan çek-senet eksi keşide verilen çek-senet (TRY) ↔ TDHP 101/121 - 103/321 saf TRY net; ciro rücu riski 900/901 nazım hesapta izlenir.",
      detail: "Portföy/tahsil/teminat alınan - verilen çekler ↔ TDHP 101/103/121/321",
    }),
    makePillar({
      key: "loans_300_400",
      title: "Banka Kredileri Kalan Anapara",
      tdhpCodes: "300 / 400",
      codes: ["300", "400"],
      sign: "cr_minus_dr",
      subOk: loanRes.ok,
      subError: loanRes.error,
      subVal: loanRes.ok ? (moneyOrNull(loanRes.rows[0]?.loans_try) ?? 0) : null,
      rawSubFxJson: loanRes.rows[0]?.fx_json,
      responsibleOwner: "Finansman & Kredi Sorumlusu",
      matchingRuleSummary:
        "Açık ve kısmi ödenmiş (partial anapara dilimi düşülmüş) banka kredisi taksit anaparaları (leasing 301/302 hariç) ↔ TDHP 300/400 saf TRY net alacak.",
      detail: "Açık TRY kredi taksit anaparaları ↔ TDHP 300/400 net alacak",
    }),
  ];

  const alignedCount = pillars.filter((p) => p.aligned).length;
  const unknownCount = pillars.filter((p) => p.status === "unknown_opening_balance").length;
  const failedCount = pillars.filter((p) => p.queryFailed).length;
  const withinRoundingCount = pillars.filter((p) => p.withinRoundingTolerance).length;

  const activeCurrencySet = new Set<string>();
  const missingSpotSet = new Set<string>();
  let totalFxGlBook = decimal(0);
  let totalProvisionalFx = 0;
  let totalFxUnknownOpening = 0;

  for (const p of pillars) {
    totalProvisionalFx += p.provisionalFxEntryCount;
    totalFxUnknownOpening += p.fxUnknownOpeningCount ?? 0;
    if (p.fxGlBookTry !== null) {
      totalFxGlBook = totalFxGlBook.plus(p.fxGlBookTry);
    }
    for (const b of p.fxBuckets) {
      activeCurrencySet.add(b.currency);
      if (b.spotRateTry === null && ((b.subledgerNative ?? 0) !== 0 || b.unknownOpeningCount > 0)) {
        missingSpotSet.add(b.currency);
      }
    }
  }

  return {
    alignedCount,
    divergentCount: pillars.length - alignedCount,
    unknownCount,
    failedCount,
    withinRoundingCount,
    roundingToleranceTry: FOUR_WAY_ROUNDING_TOLERANCE_TRY,
    fxSummary: {
      activeCurrencies: [...activeCurrencySet].sort(),
      totalFxGlBookTry: Number(totalFxGlBook.round(2).toFixed(2)),
      provisionalFxEntryCount: totalProvisionalFx,
      fxUnknownOpeningCount: totalFxUnknownOpening,
      missingSpotCurrencies: [...missingSpotSet].sort(),
    },
    pillars,
  };
}
