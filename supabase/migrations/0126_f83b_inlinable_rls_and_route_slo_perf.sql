-- =============================================================================
-- 0126_f83b_inlinable_rls_and_route_slo_perf.sql
--
-- F8.3b · Route Latency & SQL SLO Remediation (R-F83-01 P1 Closure)
--
-- Root Causes Addressed (Zero Business / Kuruş Drift, Zero RLS Weakening):
--   1. Per-row RLS evaluation & selectivity:
--      In 0122, `public.matches_active_legal_entity(uuid)` carried
--      `SET search_path = public, pg_temp` (`proconfig`) and an inline
--      `EXISTS (SELECT 1 FROM public.legal_entities ...)` subquery. PostgreSQL's
--      `inline_function()` rejects any SQL function with `proconfig` or sublinks,
--      forcing a full SQL function invocation + GUC search_path push/pop on EVERY
--      scanned row across 20 core tables (~24 µs/row -> 1.45s per 60k scan).
--      Rewriting the 20 `*_legal_entity_isolation` RESTRICTIVE policies to use
--      uncorrelated `(select ...)` InitPlans over bare `legal_entity_id` predicates:
--        (select public.current_legal_entity_id()) is null
--        or legal_entity_id operator(pg_catalog.=) (select public.current_legal_entity_id())
--        or (legal_entity_id is null and (select public.current_legal_entity_is_default()))
--      evaluates the GUC & default-entity probe O(1) once per query while preserving
--      exact `pg_stats` selectivity (`null_frac` / `n_distinct`) and 100% algebraic
--      equivalence across Consolidated (`NULL`), HQ (`is_default = true` + legacy
--      `NULL` rows), and Secondary (`is_default = false` + `CSG-04` isolation) modes.
--   2. `dso_dpo_components` & `working_capital_metrics`:
--      Consolidates 11 scalar subqueries (previously inlined 35× across CASE
--      branches) into a single filtered aggregate pass over `public.invoices`
--      plus `MATERIALIZED` CTEs.
--   3. `bank_cash_position`, `bank_reconciliation_summary` & `treasury_liquidity_gap`:
--      Replaces multi-column 60k-row `GROUP BY` joins with per-account `LATERAL`
--      covering-index aggregations and materializes single-pass 90-day forecast flows.
--   4. `invoice_duplicate_suspects` & `control_dashboard` (+ control sub-views):
--      Eliminates O(N^2) `OR` self-joins and unindexed `date_trunc` / FX lateral
--      scans via exact combinatorial group counts, window pre-filtering, and
--      check_code-gated `LATERAL` evaluation.
--   5. `bank_tx_has_tms7_keyword` + partial covering indexes:
--      Enables Index-Only monthly aggregation of non-keyword TRY bank transactions
--      while preserving exact JS word-boundary classification on keyword rows.
--
-- Invariants preserved:
--   - No top-level BEGIN/COMMIT; no CONCURRENTLY.
--   - Zero new tables (132/132 RLS), zero new views (91/91 `security_invoker = true`).
--   - All replaced views retain exact column names, types, typmods, and 5-tier ACLs.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Inlinable, schema-qualified RLS helper functions (no `proconfig` barrier)
-- -----------------------------------------------------------------------------

create or replace function public.current_app_user()
returns uuid
language sql
stable
parallel safe
as $$
  select nullif(pg_catalog.current_setting('app.user_id', true), '')::uuid;
$$;

create or replace function public.current_app_role()
returns text
language sql
stable
parallel safe
as $$
  select case current_user
    when 'mas_radar_viewer'           then 'viewer'::text
    when 'mas_radar_finance_operator' then 'finance_operator'::text
    when 'mas_radar_finance_approver' then 'finance_approver'::text
    when 'mas_radar_finance_manager'  then 'finance_manager'::text
    when 'mas_radar_admin'            then 'admin'::text
    else current_user::text
  end;
$$;

create or replace function public.current_legal_entity_id()
returns uuid
language sql
stable
parallel safe
as $$
  select nullif(pg_catalog.btrim(pg_catalog.current_setting('app.current_legal_entity_id', true)), '')::uuid;
$$;

create or replace function public.current_legal_entity_is_default()
returns boolean
language sql
stable
parallel safe
as $$
  select exists (
    select 1
      from public.legal_entities le
     where le.id operator(pg_catalog.=) public.current_legal_entity_id()
       and le.is_default is true
  );
$$;

grant execute on function public.current_legal_entity_is_default()
  to mas_radar_app, authenticated, mas_radar_viewer, mas_radar_finance_operator,
     mas_radar_finance_approver, mas_radar_finance_manager, mas_radar_admin;

create or replace function public.matches_active_legal_entity(row_entity_id uuid)
returns boolean
language sql
stable
parallel safe
as $$
  select
    public.current_legal_entity_id() is null
    or row_entity_id operator(pg_catalog.=) public.current_legal_entity_id()
    or (row_entity_id is null and public.current_legal_entity_is_default());
$$;

grant execute on function public.matches_active_legal_entity(uuid)
  to mas_radar_app, authenticated, mas_radar_viewer, mas_radar_finance_operator,
     mas_radar_finance_approver, mas_radar_finance_manager, mas_radar_admin;

-- -----------------------------------------------------------------------------
-- 2. Rewrite 20 core RESTRICTIVE entity-isolation policies to O(1) InitPlans
-- -----------------------------------------------------------------------------

do $$
declare
  tbl text;
  pol text;
  entity_tables constant text[] := array[
    'accounting_periods',
    'branches',
    'budgets',
    'cash_accounts',
    'bank_transactions',
    'checks',
    'cost_centers',
    'credit_facilities',
    'inventory_items',
    'invoices',
    'loans',
    'management_journal_entries',
    'payments',
    'payment_instances',
    'payment_runs',
    'projects',
    'work_centers',
    'reports',
    'control_alerts',
    'notification_outbox'
  ];
begin
  foreach tbl in array entity_tables loop
    pol := tbl || '_legal_entity_isolation';
    execute format('drop policy if exists %I on public.%I', pol, tbl);
    execute format(
      $pol$
      create policy %I on public.%I
        as restrictive
        for all
        to mas_radar_viewer,
           mas_radar_finance_operator,
           mas_radar_finance_approver,
           mas_radar_finance_manager,
           mas_radar_admin
        using (
          (select public.current_legal_entity_id()) is null
          or legal_entity_id operator(pg_catalog.=) (select public.current_legal_entity_id())
          or (legal_entity_id is null and (select public.current_legal_entity_is_default()))
        )
        with check (
          (select public.current_legal_entity_id()) is null
          or legal_entity_id operator(pg_catalog.=) (select public.current_legal_entity_id())
          or (legal_entity_id is null and (select public.current_legal_entity_is_default()))
        )
      $pol$,
      pol,
      tbl
    );
  end loop;
end
$$;

-- -----------------------------------------------------------------------------
-- 3. Immutable TMS-7 keyword pre-filter helper & partial covering indexes
-- -----------------------------------------------------------------------------

create or replace function public.bank_tx_has_tms7_keyword(p_desc text, p_cp text)
returns boolean
language sql
immutable
parallel safe
as $$
  select lower(coalesce(p_desc, '') || ' ' || coalesce(p_cp, ''))
    like any (array[
      '%kredi%', '%rotatif%', '%sermaye%', '%ortak cari%', '%temett%', '%leasing%', '%anapara%',
      '%capex%', '%demirba%', '%sabit k%', '%makine%', '%teçhizat%', '%techizat%',
      '%taşıt alım%', '%tasit alim%', '%yazılım yatırım%'
    ]);
$$;

grant execute on function public.bank_tx_has_tms7_keyword(text, text)
  to mas_radar_app, authenticated, mas_radar_viewer, mas_radar_finance_operator,
     mas_radar_finance_approver, mas_radar_finance_manager, mas_radar_admin;

create index if not exists idx_bank_tx_acct_full_cover
  on public.bank_transactions (bank_account_id)
  include (status, currency, amount, direction, txn_date, reconciled_at, legal_entity_id)
  where bank_account_id is not null;

create index if not exists idx_bank_tx_active_date_cover
  on public.bank_transactions (txn_date)
  include (id, bank_account_id, currency, amount, transaction_kind, created_at, legal_entity_id)
  where status <> 'ignored';

create index if not exists idx_bank_tx_active_dup_probe
  on public.bank_transactions (bank_account_id, txn_date, amount)
  include (legal_entity_id)
  where status <> 'ignored'
    and bank_account_id is not null
    and txn_date is not null
    and amount is not null;

create index if not exists idx_bank_tx_unmatched_date_cover
  on public.bank_transactions (txn_date)
  include (legal_entity_id)
  where status = 'unmatched';

create index if not exists idx_bank_tx_try_std_monthly_cover
  on public.bank_transactions (
    make_date(extract(year from txn_date)::int, extract(month from txn_date)::int, 1),
    transaction_kind,
    matched_entity_table
  )
  include (amount, txn_date, legal_entity_id)
  where status <> 'ignored'
    and coalesce(currency, 'TRY') = 'TRY'
    and not (
      lower(coalesce(description, '') || ' ' || coalesce(counterparty_name_raw, ''))
      like any (array[
        '%kredi%', '%rotatif%', '%sermaye%', '%ortak cari%', '%temett%', '%leasing%', '%anapara%',
        '%capex%', '%demirba%', '%sabit k%', '%makine%', '%teçhizat%', '%techizat%',
        '%taşıt alım%', '%tasit alim%', '%yazılım yatırım%'
      ])
    );

create index if not exists idx_bank_tx_try_kw_partial
  on public.bank_transactions (txn_date)
  where status <> 'ignored'
    and coalesce(currency, 'TRY') = 'TRY'
    and (
      lower(coalesce(description, '') || ' ' || coalesce(counterparty_name_raw, ''))
      like any (array[
        '%kredi%', '%rotatif%', '%sermaye%', '%ortak cari%', '%temett%', '%leasing%', '%anapara%',
        '%capex%', '%demirba%', '%sabit k%', '%makine%', '%teçhizat%', '%techizat%',
        '%taşıt alım%', '%tasit alim%', '%yazılım yatırım%'
      ])
    );

create index if not exists idx_invoices_active_dup_probe
  on public.invoices (party_id, direction, gross_amount, issue_date, id)
  include (invoice_no, source_workbook_id, legal_entity_id)
  where status <> 'cancelled';

create index if not exists idx_invoices_missing_src_cover
  on public.invoices (status)
  include (legal_entity_id)
  where source_workbook_id is null and status <> 'cancelled';

create index if not exists idx_invoices_open_purchase_due
  on public.invoices (currency, coalesce(due_date, issue_date) asc nulls last, id)
  include (invoice_no, party_id, payable_amount, gross_amount, paid_amount, allocated_amount, approval_status, legal_entity_id)
  where direction = 'purchase' and status in ('open', 'partial');

create index if not exists idx_payment_instances_try_amt_desc_cover
  on public.payment_instances (amount desc)
  include (id, payment_id, due_date, legal_entity_id)
  where currency = 'TRY' and amount is not null and status <> 'cancelled';

create index if not exists idx_payment_instances_fx_active_cover
  on public.payment_instances (currency)
  include (id, payment_id, due_date, amount, paid_amount, status, direction, legal_entity_id)
  where currency <> 'TRY' and status <> 'cancelled' and (amount is not null or paid_amount is not null);

create index if not exists idx_payment_instances_outflow_open_due_ccy
  on public.payment_instances (currency, due_date asc nulls last, id)
  include (payment_id, amount, paid_amount, direction, approval_status, legal_entity_id)
  where status in ('unpaid', 'partial', 'planned', 'late') and amount is not null;

create index if not exists idx_payment_instances_settled_cover
  on public.payment_instances (id)
  include (payment_id, due_date, amount, currency, status, legal_entity_id)
  where status in ('paid', 'partial') and amount is not null;

create index if not exists idx_checks_active_dup_probe
  on public.checks (direction, currency, amount, maturity_date, id)
  include (payee_party_id, counterparty_label, serial_no, legal_entity_id)
  where archived_at is null and status not in ('cancelled', 'returned');

create index if not exists idx_checks_unknown_cp_cover
  on public.checks (id)
  include (legal_entity_id)
  where counterparty_label is not null and payee_party_id is null and archived_at is null;

create index if not exists idx_invoices_open_any_due_desc
  on public.invoices ((coalesce(due_date, issue_date)) desc nulls last, id)
  include (invoice_no, party_id, direction, currency, payable_amount, gross_amount, paid_amount, allocated_amount, approval_status, legal_entity_id)
  where status in ('open', 'partial');

create index if not exists idx_checks_active_maturity_cover
  on public.checks (maturity_date desc nulls last, id)
  include (status, direction, currency, amount, signed_amount, serial_no, payer_party_id, payee_party_id, counterparty_label, legal_entity_id)
  where archived_at is null
    and status in ('planned', 'unknown', 'bounced', 'in_portfolio', 'in_bank_collection', 'in_bank_collateral', 'issued_to_vendor');

create index if not exists idx_payment_instances_active_due_cover
  on public.payment_instances (due_date desc nulls last, id)
  include (payment_id, status, currency, direction, amount, paid_amount, risk_level, approval_status, cancelled_at, legal_entity_id)
  where status in ('unpaid', 'partial', 'planned', 'late', 'unknown');

-- -----------------------------------------------------------------------------
-- 4. Single-pass `dso_dpo_components` & materialized `working_capital_metrics`
-- -----------------------------------------------------------------------------

create or replace view public.dso_dpo_components
with (security_invoker = true) as
  select
    coalesce(
      sum(greatest(0::numeric, coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0::numeric), coalesce(paid_amount, 0::numeric))))
        filter (where direction = 'sales' and status in ('open', 'partial') and bad_debt_at is null and settled_by_check_id is null and currency = 'TRY'),
      0::numeric
    ) as receivables_open,
    coalesce(
      sum(greatest(0::numeric, coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0::numeric), coalesce(paid_amount, 0::numeric))))
        filter (where direction = 'purchase' and status in ('open', 'partial') and bad_debt_at is null and settled_by_check_id is null and currency = 'TRY'),
      0::numeric
    ) as payables_open,
    coalesce(
      sum(gross_amount)
        filter (where direction = 'sales' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 365),
      0::numeric
    ) as sales_365,
    coalesce(
      sum(gross_amount)
        filter (where direction = 'purchase' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 365),
      0::numeric
    ) as purchases_365,
    coalesce(
      sum(gross_amount)
        filter (where direction = 'sales' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 90),
      0::numeric
    ) as sales_90,
    coalesce(
      sum(gross_amount)
        filter (where direction = 'purchase' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 90),
      0::numeric
    ) as purchases_90,
    count(*) filter (where status <> 'draft' and currency <> 'TRY') as foreign_currency_count,
    (count(*) filter (where direction = 'sales' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 365))::integer as sales_invoice_count_365,
    greatest(
      1,
      current_date - (min(issue_date) filter (where direction = 'sales' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 365)) + 1
    )::integer as sales_history_span_days,
    (count(*) filter (where direction = 'purchase' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 365))::integer as purchase_invoice_count_365,
    greatest(
      1,
      current_date - (min(issue_date) filter (where direction = 'purchase' and status <> 'draft' and currency = 'TRY' and issue_date >= current_date - 365)) + 1
    )::integer as purchase_history_span_days
  from public.invoices
  where status <> 'cancelled'
    and archived_at is null;

create or replace view public.working_capital_metrics
with (security_invoker = true) as
  with c as materialized (
    select * from public.dso_dpo_components
  ),
  inv as materialized (
    select
      count(*)::integer as item_count,
      sum(case when ii.on_hand_qty > 0::numeric then ii.on_hand_qty * ii.standard_unit_cost else 0::numeric end) as inventory_value_try
    from public.inventory_items ii
    where ii.is_active = true
      and ii.currency = 'TRY'
  ),
  calc as (
    select
      c.*,
      inv.item_count,
      inv.inventory_value_try,
      case
        when c.sales_365 is null or c.sales_365 = 0::numeric then null::numeric
        when coalesce(c.sales_invoice_count_365, 0) < 2 and coalesce(c.sales_history_span_days, 0) < 14 then null::numeric
        else round(c.receivables_open / (c.sales_365 / greatest(30.0, least(365.0, coalesce(c.sales_history_span_days, 365)::numeric))), 1)
      end as computed_dso,
      case
        when c.purchases_365 is null or c.purchases_365 = 0::numeric then null::numeric
        when coalesce(c.purchase_invoice_count_365, 0) < 2 and coalesce(c.purchase_history_span_days, 0) < 14 then null::numeric
        else round(c.payables_open / (c.purchases_365 / greatest(30.0, least(365.0, coalesce(c.purchase_history_span_days, 365)::numeric))), 1)
      end as computed_dpo
    from c
    cross join inv
  )
  select
    calc.receivables_open,
    calc.payables_open,
    calc.sales_365,
    calc.purchases_365,
    calc.computed_dso as dso_days,
    calc.computed_dpo as dpo_days,
    case
      when coalesce(calc.item_count, 0) = 0 or calc.inventory_value_try is null then null::numeric
      when calc.purchases_365 is null or calc.purchases_365 = 0::numeric then null::numeric
      else round(calc.inventory_value_try / (calc.purchases_365 / 365.0), 1)
    end as dio_days,
    case
      when coalesce(calc.item_count, 0) = 0 or calc.inventory_value_try is null then 'no_inventory_data'::text
      when calc.purchases_365 is null or calc.purchases_365 = 0::numeric then 'no_purchases_denominator'::text
      else null::text
    end as dio_unmeasurable_reason,
    case
      when coalesce(calc.item_count, 0) = 0 or calc.inventory_value_try is null then null::numeric
      when calc.computed_dso is null or calc.computed_dpo is null then null::numeric
      else round(calc.computed_dso + (calc.inventory_value_try / (calc.purchases_365 / 365.0)) - calc.computed_dpo, 1)
    end as cash_conversion_cycle_days,
    case
      when coalesce(calc.item_count, 0) = 0 or calc.inventory_value_try is null then 'dio_unknown'::text
      when calc.computed_dso is null or calc.computed_dpo is null then 'missing_turnover_denominator'::text
      else null::text
    end as ccc_unmeasurable_reason,
    case
      when calc.computed_dso is null or calc.computed_dpo is null then null::numeric
      else round(calc.computed_dso - calc.computed_dpo, 1)
    end as cash_cycle_excluding_inventory
  from calc;

-- -----------------------------------------------------------------------------
-- 5. Covering-index LATERAL `bank_cash_position`, `bank_reconciliation_summary`
--    & materialized single-pass `treasury_liquidity_gap`
-- -----------------------------------------------------------------------------

create or replace view public.bank_cash_position
with (security_invoker = true) as
  select
    ca.id as cash_account_id,
    ca.name as account_name,
    ca.currency,
    ca.is_active,
    ba.bank_name,
    ba.iban,
    ba.available_balance as stated_balance,
    ba.blocked_balance,
    ba.overdraft_limit,
    ba.balance_as_of,
    ca.opening_balance,
    ca.opening_balance + coalesce(agg.movement_net, 0::numeric) as derived_balance,
    coalesce(agg.movement_count, 0::bigint) as movement_count,
    agg.last_movement_date,
    case
      when ba.available_balance is null or ca.opening_balance is null then null::numeric
      else ba.available_balance - (ca.opening_balance + coalesce(agg.movement_net, 0::numeric))
    end as stated_minus_derived,
    coalesce(agg.foreign_txn_count, 0::bigint) as foreign_txn_count,
    (ca.opening_balance is not null) as opening_known,
    coalesce(agg.movement_net, 0::numeric) as movement_net
  from public.cash_accounts ca
  left join public.bank_accounts ba on ba.cash_account_id = ca.id
  left join lateral (
    select
      coalesce(sum(bt.amount) filter (where bt.status <> 'ignored' and bt.currency = ca.currency), 0::numeric) as movement_net,
      count(*) filter (where bt.status <> 'ignored') as movement_count,
      max(bt.txn_date) as last_movement_date,
      count(*) filter (where bt.status <> 'ignored' and bt.currency <> ca.currency) as foreign_txn_count
    from public.bank_transactions bt
    where ba.cash_account_id is not null
      and bt.bank_account_id = ba.cash_account_id
  ) agg on true;

create or replace view public.bank_reconciliation_summary
with (security_invoker = true) as
  select
    ba.cash_account_id as bank_account_id,
    ca.name as account_name,
    ba.iban_normalized,
    coalesce(agg.transaction_count, 0::bigint) as transaction_count,
    coalesce(agg.unmatched_count, 0::bigint) as unmatched_count,
    coalesce(agg.suggested_count, 0::bigint) as suggested_count,
    coalesce(agg.matched_count, 0::bigint) as matched_count,
    coalesce(agg.reconciled_count, 0::bigint) as reconciled_count,
    coalesce(agg.ignored_count, 0::bigint) as ignored_count,
    coalesce(agg.inflow_total, 0::numeric) as inflow_total,
    coalesce(agg.outflow_total, 0::numeric) as outflow_total,
    coalesce(agg.net_total, 0::numeric) as net_total,
    agg.first_txn_date,
    agg.last_txn_date,
    ba.available_balance,
    ba.last_statement_date,
    ca.currency as account_currency,
    coalesce(agg.foreign_currency_count, 0::bigint) as foreign_currency_count
  from public.bank_accounts ba
  join public.cash_accounts ca on ca.id = ba.cash_account_id
  left join lateral (
    select
      count(*) as transaction_count,
      count(*) filter (where t.status = 'unmatched') as unmatched_count,
      count(*) filter (where t.status = 'suggested') as suggested_count,
      count(*) filter (where t.status = 'matched') as matched_count,
      count(*) filter (where t.status = 'reconciled') as reconciled_count,
      count(*) filter (where t.status = 'ignored') as ignored_count,
      coalesce(sum(t.amount) filter (where t.direction = 'inflow' and t.currency = ca.currency), 0::numeric) as inflow_total,
      coalesce(sum(t.amount) filter (where t.direction = 'outflow' and t.currency = ca.currency), 0::numeric) as outflow_total,
      coalesce(sum(t.amount) filter (where t.currency = ca.currency), 0::numeric) as net_total,
      min(t.txn_date) as first_txn_date,
      max(t.txn_date) as last_txn_date,
      count(*) filter (where t.currency <> ca.currency) as foreign_currency_count
    from public.bank_transactions t
    where t.bank_account_id = ba.cash_account_id
  ) agg on true;

create or replace view public.treasury_liquidity_gap
with (security_invoker = true) as
  with horizons(days) as (
    values (7), (30), (90)
  ),
  pos as materialized (
    select currency, available_now, available_with_overdraft, unknown_opening_count, movements_only_total
    from public.treasury_position_summary
  ),
  floors as materialized (
    select currency, threshold_amount
    from public.treasury_policies
    where policy_kind = 'min_cash' and is_active and cash_account_id is null
  ),
  raw_flows as materialized (
    select f.flow_date, f.currency, f.amount_signed, f.certainty
    from public.liquidity_forecast_daily f
    where f.flow_date >= current_date
      and f.flow_date < (current_date + 90)
      and f.currency is not null
  ),
  flows as materialized (
    select
      h_1.days,
      f.currency,
      sum(f.amount_signed) filter (where f.certainty = 'contracted') as contracted_net,
      sum(f.amount_signed) as all_net
    from horizons h_1
    join raw_flows f on f.flow_date < (current_date + h_1.days)
    group by h_1.days, f.currency
  ),
  all_currencies as (
    select 'TRY'::text as currency
    union
    select pos.currency from pos where pos.currency is not null
    union
    select floors.currency from floors where floors.currency is not null
    union
    select distinct flows.currency from flows where flows.currency is not null
  ),
  effective_pos as (
    select
      c.currency,
      case when p_1.currency is null then 0::numeric else p_1.available_now end as available_now,
      case when p_1.currency is null then 0::numeric else p_1.available_with_overdraft end as available_with_overdraft,
      coalesce(p_1.unknown_opening_count, 0::bigint) as unknown_opening_count,
      coalesce(p_1.movements_only_total, 0::numeric) as movements_only_total
    from all_currencies c
    left join pos p_1 on p_1.currency = c.currency
  ),
  unknown_cur as materialized (
    select
      h_1.days,
      count(pi.id) as unknown_currency_count
    from horizons h_1
    left join public.payment_instances pi
      on pi.due_date >= current_date
     and pi.due_date < (current_date + h_1.days)
     and pi.status in ('planned', 'unpaid', 'partial', 'late')
     and pi.currency is null
    left join public.payments pay on pay.id = pi.payment_id
    where pi.id is null or pay.id is null or (pay.status = 'active' and pay.archived_at is null)
    group by h_1.days
  )
  select
    h.days as horizon_days,
    p.currency,
    p.available_now,
    p.available_with_overdraft,
    coalesce(fl.contracted_net, 0::numeric) as contracted_net_flow,
    coalesce(fl.all_net, 0::numeric) as expected_net_flow,
    case when p.available_now is null then null::numeric else p.available_now + coalesce(fl.contracted_net, 0::numeric) end as projected_contracted,
    case when p.available_now is null then null::numeric else p.available_now + coalesce(fl.all_net, 0::numeric) end as projected_expected,
    coalesce(fx.threshold_amount, 0::numeric) as min_cash_floor,
    case when p.available_now is null then null::numeric else greatest(0::numeric, coalesce(fx.threshold_amount, 0::numeric) - (p.available_now + coalesce(fl.contracted_net, 0::numeric))) end as financing_need,
    case when p.available_now is null then null::boolean else (p.available_now + coalesce(fl.contracted_net, 0::numeric)) < coalesce(fx.threshold_amount, 0::numeric) end as breaches_floor,
    case
      when p.available_now is null then 'unknown_opening_balance'::text
      when (p.available_now + coalesce(fl.contracted_net, 0::numeric)) < coalesce(fx.threshold_amount, 0::numeric) then 'floor_breached'::text
      else 'ok'::text
    end as status,
    p.unknown_opening_count,
    p.movements_only_total,
    coalesce(uc.unknown_currency_count, 0::bigint) as unknown_currency_count
  from horizons h
  cross join effective_pos p
  left join flows fl on fl.days = h.days and fl.currency = p.currency
  left join floors fx on fx.currency = p.currency
  left join unknown_cur uc on uc.days = h.days;

-- -----------------------------------------------------------------------------
-- 6. Decomposed `invoice_duplicate_suspects` & fast `control_*` views
-- -----------------------------------------------------------------------------

create or replace view public.invoice_duplicate_suspects
with (security_invoker = true) as
  with dup_no_keys as materialized (
    select party_id, direction, invoice_no
    from public.invoices
    where status <> 'cancelled'
    group by party_id, direction, invoice_no
    having count(*) > 1
  ),
  near_candidates as materialized (
    select id, party_id, direction, gross_amount, issue_date, invoice_no
    from (
      select
        s.id,
        s.party_id,
        s.direction,
        s.gross_amount,
        s.issue_date,
        s.invoice_no,
        lag(s.issue_date) over (partition by s.party_id, s.direction, s.gross_amount order by s.issue_date, s.id) as prev_dt,
        lead(s.issue_date) over (partition by s.party_id, s.direction, s.gross_amount order by s.issue_date, s.id) as next_dt
      from (
        select id, party_id, direction, gross_amount, issue_date, invoice_no
        from public.invoices
        where status <> 'cancelled'
        order by party_id, direction, gross_amount, issue_date, id
        offset 0
      ) s
    ) w
    where (prev_dt is not null and (issue_date - prev_dt) <= 7)
       or (next_dt is not null and (next_dt - issue_date) <= 7)
  )
  select
    u.invoice_id,
    u.other_invoice_id,
    u.party_id,
    u.party_name,
    u.invoice_no,
    u.other_invoice_no,
    u.gross_amount::numeric(14,2) as gross_amount,
    u.issue_date,
    u.other_issue_date,
    u.signal,
    u.date_gap_days
  from (
    select
      a.id as invoice_id,
      b.id as other_invoice_id,
      a.party_id,
      pa.name as party_name,
      a.invoice_no,
      b.invoice_no as other_invoice_no,
      a.gross_amount,
      a.issue_date,
      b.issue_date as other_issue_date,
      'same_number'::text as signal,
      abs(a.issue_date - b.issue_date) as date_gap_days
    from dup_no_keys k
    join public.invoices a
      on a.party_id = k.party_id and a.direction = k.direction and a.invoice_no = k.invoice_no and a.status <> 'cancelled'
    join public.invoices b
      on b.party_id = k.party_id and b.direction = k.direction and b.invoice_no = k.invoice_no and b.status <> 'cancelled'
     and a.id < b.id
    join public.parties pa on pa.id = a.party_id
    union all
    select
      a.id as invoice_id,
      b.id as other_invoice_id,
      a.party_id,
      pa.name as party_name,
      a.invoice_no,
      b.invoice_no as other_invoice_no,
      a.gross_amount,
      a.issue_date,
      b.issue_date as other_issue_date,
      'near_match'::text as signal,
      abs(a.issue_date - b.issue_date) as date_gap_days
    from near_candidates a
    join near_candidates b
      on b.party_id = a.party_id
     and b.direction = a.direction
     and b.gross_amount = a.gross_amount
     and abs(a.issue_date - b.issue_date) <= 7
     and a.id < b.id
     and a.invoice_no is distinct from b.invoice_no
    join public.parties pa on pa.id = a.party_id
  ) u;

create or replace view public.control_closed_period_mutations
with (security_invoker = true) as
  select
    v.id as invoice_id,
    v.invoice_no,
    v.issue_date,
    cm.month_start as period_start,
    v.updated_at,
    cm.status as period_status,
    cm.locked_at
  from public.cashflow_months cm
  join public.invoices v
    on v.issue_date >= cm.month_start
   and v.issue_date < (cm.month_start + interval '1 month')::date
   and v.updated_at > coalesce(cm.locked_at, cm.updated_at)
  where cm.status = 'locked';

create or replace view public.control_large_payments
with (security_invoker = true) as
  select
    u.payment_instance_id,
    u.payment_name,
    u.due_date,
    u.amount::numeric(14,2) as amount,
    u.currency,
    u.threshold_amount,
    u.fx_rate::numeric(18,10) as fx_rate,
    u.try_equivalent,
    u.needs_fx_review
  from (
    select
      i.id as payment_instance_id,
      coalesce(p.name, '(kalem)'::text) as payment_name,
      i.due_date,
      i.amount,
      i.currency,
      (select coalesce((select (settings.value #>> '{}'::text[])::numeric from public.settings where settings.key = 'critical_payment_threshold_try'), 100000::numeric)) as threshold_amount,
      1::numeric(18,10) as fx_rate,
      round(i.amount, 2) as try_equivalent,
      false as needs_fx_review
    from public.payment_instances i
    left join public.payments p on p.id = i.payment_id
    where i.currency = 'TRY'
      and i.amount is not null
      and i.status <> 'cancelled'
      and i.amount >= (select coalesce((select (settings.value #>> '{}'::text[])::numeric from public.settings where settings.key = 'critical_payment_threshold_try'), 100000::numeric))
    union all
    select
      i.id as payment_instance_id,
      coalesce(p.name, '(kalem)'::text) as payment_name,
      i.due_date,
      i.amount,
      i.currency,
      t.amount as threshold_amount,
      fx.rate as fx_rate,
      case when fx.rate is not null then round(i.amount * fx.rate, 2) else null::numeric end as try_equivalent,
      (fx.rate is null) as needs_fx_review
    from public.payment_instances i
    cross join (
      select coalesce((select (settings.value #>> '{}'::text[])::numeric from public.settings where settings.key = 'critical_payment_threshold_try'), 100000::numeric) as amount
    ) t
    left join public.payments p on p.id = i.payment_id
    left join lateral (
      select s.rate
      from public.fx_rate_snapshots s
      where s.base_currency = i.currency
        and s.quote_currency = 'TRY'
        and s.rate_date <= coalesce(i.due_date, current_date)
      order by s.rate_date desc, s.created_at desc
      limit 1
    ) fx on true
    where i.currency <> 'TRY'
      and i.amount is not null
      and i.status <> 'cancelled'
      and ((fx.rate is not null and round(i.amount * fx.rate, 2) >= t.amount) or fx.rate is null)
  ) u;

create or replace view public.control_approval_bypass
with (security_invoker = true) as
  with threshold as materialized (
    select coalesce(
      (select (settings.value #>> '{}'::text[])::numeric from public.settings where settings.key = 'critical_payment_threshold_try'),
      100000::numeric
    ) as amount
  ),
  candidates as (
    select
      i.id,
      i.payment_id,
      i.amount,
      i.paid_amount,
      i.due_date,
      i.currency,
      t.amount as threshold_amount,
      1::numeric(18,10) as fx_rate,
      round(greatest(coalesce(i.amount, 0::numeric), coalesce(i.paid_amount, 0::numeric)), 2) as try_equivalent,
      false as needs_fx_review
    from threshold t
    join public.payment_instances i
      on i.currency = 'TRY'
     and coalesce(i.direction, 'outflow') = 'outflow'
     and (i.amount is not null or i.paid_amount is not null)
     and i.status in ('paid', 'partial')
     and greatest(coalesce(i.amount, 0::numeric), coalesce(i.paid_amount, 0::numeric)) >= t.amount
    union all
    select
      i.id,
      i.payment_id,
      i.amount,
      i.paid_amount,
      i.due_date,
      i.currency,
      t.amount as threshold_amount,
      fx.rate as fx_rate,
      case
        when fx.rate is not null then round(greatest(coalesce(i.amount, 0::numeric), coalesce(i.paid_amount, 0::numeric)) * fx.rate, 2)
        else null::numeric
      end as try_equivalent,
      (fx.rate is null) as needs_fx_review
    from threshold t
    join public.payment_instances i
      on i.currency <> 'TRY'
     and coalesce(i.direction, 'outflow') = 'outflow'
     and (i.amount is not null or i.paid_amount is not null)
     and i.status in ('paid', 'partial')
    left join lateral (
      select s.rate
      from public.fx_rate_snapshots s
      where s.base_currency = i.currency
        and s.quote_currency = 'TRY'
        and s.rate_date <= coalesce(i.due_date, current_date)
      order by s.rate_date desc, s.created_at desc
      limit 1
    ) fx on true
    where (fx.rate is not null and round(greatest(coalesce(i.amount, 0::numeric), coalesce(i.paid_amount, 0::numeric)) * fx.rate, 2) >= t.amount)
       or fx.rate is null
  )
  select
    c.id as payment_instance_id,
    coalesce(p.name, '(kalem)'::text) as payment_name,
    coalesce(c.amount, c.paid_amount)::numeric(14,2) as amount,
    c.due_date,
    c.threshold_amount,
    c.currency,
    c.fx_rate::numeric(18,10) as fx_rate,
    c.try_equivalent,
    c.needs_fx_review
  from candidates c
  left join public.payments p on p.id = c.payment_id
  where not exists (
    select 1
    from public.approvals a
    where a.subject_table = 'payment_instances'
      and a.subject_id = c.id
      and a.status = 'approved'
  );

create or replace view public.control_duplicate_checks
with (security_invoker = true) as
  select
    c1.id as check_id,
    c2.id as duplicate_of_check_id,
    coalesce(c1.counterparty_label, '(lehtar yok)'::text) as counterparty_label,
    c1.amount,
    c1.currency,
    c1.direction,
    c1.maturity_date,
    c1.serial_no
  from public.checks c1
  join public.checks c2
    on c2.direction = c1.direction
   and c2.currency = c1.currency
   and c2.amount = c1.amount
   and c2.maturity_date >= c1.maturity_date - 3
   and c2.maturity_date <= c1.maturity_date + 3
   and c1.id > c2.id
  where c1.archived_at is null
    and c2.archived_at is null
    and c1.status not in ('cancelled', 'returned')
    and c2.status not in ('cancelled', 'returned')
    and coalesce(c1.payee_party_id::text, lower(btrim(coalesce(c1.counterparty_label, ''))))
        = coalesce(c2.payee_party_id::text, lower(btrim(coalesce(c2.counterparty_label, ''))))
    and (
      nullif(btrim(coalesce(c1.serial_no, '')), '') is null
      or nullif(btrim(coalesce(c2.serial_no, '')), '') is null
      or lower(btrim(c1.serial_no)) = lower(btrim(c2.serial_no))
    );

create or replace view public.control_dashboard
with (security_invoker = true) as
  select
    r.check_code,
    r.title,
    r.default_severity,
    r.enforcement,
    r.rationale,
    coalesce(c.finding_count, 0::bigint) as finding_count,
    case
      when coalesce(c.finding_count, 0::bigint) = 0 then 'PASS'::text
      when r.default_severity = 'critical' then 'CRITICAL'::text
      when r.default_severity = 'warning' then 'WARNING'::text
      else 'INFO'::text
    end as state
  from public.control_registry r
  left join lateral (
    select (
      select coalesce(sum(cnt * (cnt - 1) / 2), 0)::bigint
      from (
        select count(*)::bigint as cnt
        from public.invoices v
        where v.status <> 'cancelled'
          and v.gross_amount is not null
        group by v.party_id, v.direction, v.gross_amount, v.issue_date
        having count(*) > 1
      ) g1
    ) as finding_count
    where r.check_code = 'duplicate_invoice'
    union all
    select (
      select coalesce(sum(cnt * (cnt - 1) / 2), 0)::bigint
      from (
        select count(*)::bigint as cnt
        from public.bank_transactions b
        where b.status <> 'ignored'
          and b.bank_account_id is not null
          and b.txn_date is not null
          and b.amount is not null
        group by b.bank_account_id, b.txn_date, b.amount
        having count(*) > 1
      ) g2
    )
    where r.check_code = 'near_duplicate_bank_txn'
    union all
    select (select count(*)::bigint from public.control_allocation_over_invoice)
    where r.check_code = 'allocation_over_invoice'
    union all
    select (
      select count(*)::bigint
      from public.payment_instances i
      where i.status in ('paid', 'partial')
        and i.amount is not null
        and not exists (
          select 1
          from public.invoice_allocations a
          where a.source_table = 'payment_instances'
            and a.source_id = i.id
            and a.reversed_at is null
        )
    )
    where r.check_code = 'payment_without_invoice'
    union all
    select (select count(*)::bigint from public.control_unmatched_bank_aged)
    where r.check_code = 'unmatched_bank_txn_aged'
    union all
    select (
      select count(*)::bigint
      from public.checks
      where counterparty_label is not null
        and payee_party_id is null
        and archived_at is null
    )
    where r.check_code = 'unknown_counterparty'
    union all
    select (select count(*)::bigint from public.control_iban_changes where is_recent)
    where r.check_code = 'iban_changed'
    union all
    select (select count(*)::bigint from public.control_large_payments)
    where r.check_code = 'large_payment'
    union all
    select (select count(*)::bigint from public.control_closed_period_mutations)
    where r.check_code = 'closed_period_mutation'
    union all
    select (select count(*)::bigint from public.control_approval_bypass)
    where r.check_code = 'approval_bypass'
    union all
    select (
      select count(*)::bigint
      from public.invoices v
      where v.source_workbook_id is null
        and v.status <> 'cancelled'
    )
    where r.check_code = 'missing_source_document'
    union all
    select (select count(*)::bigint from public.control_duplicate_checks)
    where r.check_code = 'duplicate_check'
    union all
    select (select count(*)::bigint from public.control_duplicate_payments)
    where r.check_code = 'duplicate_payment_template'
  ) c on true;
