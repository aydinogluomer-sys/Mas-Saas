// M-20 & M-21 — Live Hybrid Cashflow Engine (TMS 7 Direct Method + Forward Forecast + Excel Hybrid).
//
// Ensures `/cashflow`, `/cashflow/monthly`, and `/cashflow/[monthId]` never sit empty waiting for
// `TEMİZ.xlsx`: computes live monthly & daily actuals from `public.bank_transactions` classified by
// TMS 7 Direct Method (Operating / Investing / Financing) + forward open flows from
// `public.liquidity_forecast_daily`, seamlessly merged with `public.cashflow_months` when present.

import type { Pool, PoolClient } from "pg";
import type { ChartModel } from "@/lib/analytics/chart";
import type {
  MonetaryEpistemicBasis,
  SourceCompletenessStatus,
} from "@/lib/contracts/remediation-contracts";
import { DomainError } from "@/lib/domain-error";
import { decimal, moneyOrNull, round2 } from "@/lib/money";
import { withPinnedRead } from "@/lib/pg-concurrency";
import { addMonths, daysInMonth, type CashMonth } from "@/lib/radar/rules";
import { loadCashMonths } from "./engine";

export type Tms7ActivityKind = "operating" | "investing" | "financing";

export interface HybridCashflowLoadOptions {
  /** Throw explicit `DomainError("CONFLICT", "SCHEMA_INCOMPATIBLE: ...")` on `42P01`/`42703` schema drift. */
  failClosedOnSchemaError?: boolean;
  /** Alias for `failClosedOnSchemaError` (`F-14`). */
  failOnSchemaDrift?: boolean;
  /** Internal flag used when computing the snapshot to freeze during `lockCashflowPeriod`. */
  ignoreFrozenSnapshot?: boolean;
}

export interface FrozenMonthCashflowSnapshot {
  ym: string;
  monthStart: string;
  opening: number | null;
  income: number | null;
  expense: number | null;
  delta: number | null;
  closing: number | null;
  sourceKind: "live" | "hybrid" | "imported";
  sourceLabel: string;
  confidence: string;
  epistemicBasis: MonetaryEpistemicBasis;
  hasUnknownOpeningBalances: boolean;
  actualInflow: number;
  actualOutflow: number;
  forecastInflow: number;
  forecastOutflow: number;
  tms7: Tms7Summary;
}

const UUID_SLUG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YM_OR_FIRST_OF_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])(?:-01)?$/;

export type ParsedMonthSlug =
  | { kind: "uuid"; uuid: string }
  | { kind: "ym"; ym: string; monthStart: string };

/**
 * Validates a `/cashflow/[monthId]` route slug BEFORE any database query executes (`FND-08`).
 * Accepts only a canonical UUID or a valid `YYYY-MM` / `YYYY-MM-01` within `2000..2100`.
 */
export function parseValidMonthIdOrYm(raw: string | null | undefined): ParsedMonthSlug | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (UUID_SLUG_RE.test(trimmed)) {
    return { kind: "uuid", uuid: trimmed.toLowerCase() };
  }
  const ymMatch = YM_OR_FIRST_OF_MONTH_RE.exec(trimmed);
  if (!ymMatch) return null;
  const year = Number(ymMatch[1]);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  const ym = `${ymMatch[1]}-${ymMatch[2]}`;
  return { kind: "ym", ym, monthStart: `${ym}-01` };
}

export interface Tms7Summary {
  operatingInflow: number;
  operatingOutflow: number;
  operatingNet: number;
  investingInflow: number;
  investingOutflow: number;
  investingNet: number;
  financingInflow: number;
  financingOutflow: number;
  financingNet: number;
}

export interface HybridCashMonth extends CashMonth {
  id: string;
  ym: string;
  status: string;
  sourceKind: "live" | "hybrid" | "imported";
  sourceLabel: string;
  confidence?: string;
  epistemicBasis?: MonetaryEpistemicBasis;
  sheetId: string | null;
  workbookId: string | null;
  actualInflow: number;
  actualOutflow: number;
  forecastInflow: number;
  forecastOutflow: number;
  tms7: Tms7Summary;
}

export interface HybridLiveLine {
  id: string;
  date: string;
  label: string;
  counterparty: string | null;
  amountSigned: number;
  currency: string;
  tms7: Tms7ActivityKind;
  origin: "bank_actual" | "forecast_open";
  sourceDetail: string;
}

export interface ImportedCashLine {
  id: string;
  line_type: string;
  direction: string;
  label: string;
  amount: number | null;
  currency: string;
  amount_status: string;
  party: string | null;
  row_index: number | null;
}

export interface HybridMonthDetail {
  id: string;
  ym: string;
  monthStart: string;
  cashflowMonthId: string | null;
  accountingPeriodId: string | null;
  opening: number | null;
  income: number | null;
  expense: number | null;
  delta: number | null;
  closing: number | null;
  status: string;
  confidence: string;
  epistemicBasis: MonetaryEpistemicBasis;
  sourceStatus: SourceCompletenessStatus;
  schemaIncompatibleSources: string[];
  sourceLabel: string;
  hasUnknownOpeningBalances: boolean;
  source_workbook_id: string | null;
  source_sheet_id: string | null;
  sheet_name: string | null;
  tms7: Tms7Summary;
  dailyChartModel: ChartModel;
  liveLines: HybridLiveLine[];
  importedLines: ImportedCashLine[];
}

function emptyTms7Acc() {
  return {
    opIn: decimal(0),
    opOut: decimal(0),
    invIn: decimal(0),
    invOut: decimal(0),
    finIn: decimal(0),
    finOut: decimal(0),
  };
}

function finalizeTms7(acc: ReturnType<typeof emptyTms7Acc>): Tms7Summary {
  return {
    operatingInflow: round2(acc.opIn),
    operatingOutflow: round2(acc.opOut),
    operatingNet: round2(acc.opIn.minus(acc.opOut)),
    investingInflow: round2(acc.invIn),
    investingOutflow: round2(acc.invOut),
    investingNet: round2(acc.invIn.minus(acc.invOut)),
    financingInflow: round2(acc.finIn),
    financingOutflow: round2(acc.finOut),
    financingNet: round2(acc.finIn.minus(acc.finOut)),
  };
}

export function classifyTms7BankTx(row: {
  transaction_kind: string | null;
  matched_entity_table: string | null;
  description: string | null;
  counterparty_name: string | null;
}): Tms7ActivityKind {
  const kind = (row.transaction_kind ?? "standard").toLowerCase();
  const matched = (row.matched_entity_table ?? "").toLowerCase();
  const text = `${row.description ?? ""} ${row.counterparty_name ?? ""}`.toLowerCase();

  if (
    matched === "loan_installments" ||
    matched === "loans" ||
    /\b(kredi|rotatif|spot kredi|sermaye|ortak cari|temettü|temettu|leasing|anapara)\b/i.test(text)
  ) {
    return "financing";
  }

  if (
    /\b(capex|demirbaş|demirbas|sabit kıymet|sabit kiymet|makine|teçhizat|techizat|taşıt alım|tasit alim|yazılım yatırım)\b/i.test(
      text,
    )
  ) {
    return "investing";
  }

  if (kind === "payroll" || kind === "tax_payment" || kind === "bank_fee") {
    return "operating";
  }

  return "operating";
}

export function classifyTms7ForecastSource(sourceKind: string, label?: string | null): Tms7ActivityKind {
  if (sourceKind === "loan_installment") return "financing";
  const text = (label ?? "").toLowerCase();
  if (/\b(capex|demirbaş|demirbas|sabit kıymet|makine)\b/i.test(text)) return "investing";
  if (/\b(kredi|leasing|sermaye)\b/i.test(text)) return "financing";
  return "operating";
}

function isMissingSchema(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  return code === "42P01" || code === "42703";
}

const KNOWN_UNDERLYING_RELATIONS = [
  "cash_accounts",
  "bank_accounts",
  "bank_transactions",
  "liquidity_forecast_daily",
  "financial_calendar",
  "payment_instances",
  "payments",
  "checks",
  "loans",
  "loan_installments",
  "invoices",
  "accounting_periods",
  "cashflow_months",
  "cashflow_lines",
] as const;

function recordSchemaError(target: Set<string>, primarySource: string, err: unknown): void {
  target.add(primarySource);
  if (err && typeof err === "object") {
    const msg = `${(err as { message?: string }).message ?? ""} ${(err as { table?: string }).table ?? ""}`.toLowerCase();
    for (const rel of KNOWN_UNDERLYING_RELATIONS) {
      if (msg.includes(rel)) {
        target.add(rel);
      }
    }
  }
}

export async function loadHybridCashMonths(
  pool: Pool | PoolClient,
  todayISO: string,
  opts?: HybridCashflowLoadOptions,
): Promise<{
  months: HybridCashMonth[];
  sourceMode: "live" | "hybrid" | "imported";
  sourceStatus: SourceCompletenessStatus;
  schemaIncompatibleSources: string[];
  openingBalance: number | null;
  confidence: string;
  epistemicBasis: MonetaryEpistemicBasis;
  tms7Total: Tms7Summary;
  hasUnknownOpeningBalances: boolean;
  knownOpeningCount: number;
  unknownOpeningCount: number;
  foreignAccountCount: number;
  foreignCurrencies: string[];
}> {
  const strictSchema = Boolean(opts?.failClosedOnSchemaError || opts?.failOnSchemaDrift);
  const ignoreFrozenSnapshot = Boolean(opts?.ignoreFrozenSnapshot);
  const incompatibleSet = new Set<string>();
  const anchorMonth = `${todayISO.slice(0, 7)}-01`;
  const defaultStartMonth = addMonths(anchorMonth, -6);
  // DEC-F04-11 & F4.2: Full 36-month forward horizon [anchorMonth, anchorMonth + 36)
  const defaultEndMonth = addMonths(anchorMonth, 35);
  const horizonExclusive = addMonths(anchorMonth, 48);

  type AccountingPeriodHybridRow = {
    id: string;
    month_start: string;
    status: string;
    checklist_json?: unknown;
  };

  const [rawImportedMonths, openingRes, bankRes, forecastRes, apRes, entityScopeRes] =
    await withPinnedRead(pool, (laneA) =>
      withPinnedRead(pool, async (laneB) => {
        const bankPromise = laneA
          .query<{
            ym: string;
            txn_date?: string;
            amount?: string;
            is_agg?: boolean;
            pos_amount?: string;
            neg_amount?: string;
            net_amount?: string;
            transaction_kind: string | null;
            matched_entity_table: string | null;
            description: string | null;
            counterparty_name: string | null;
          }>(
            `select ym::text as ym,
                    true as is_agg,
                    pos_amount,
                    neg_amount,
                    net_amount,
                    transaction_kind,
                    matched_entity_table,
                    null::text as description,
                    null::text as counterparty_name
               from (
                 select make_date(extract(year from bt.txn_date)::int, extract(month from bt.txn_date)::int, 1) as ym,
                        coalesce(sum(bt.amount) filter (where bt.amount >= 0), 0)::text as pos_amount,
                        coalesce(sum(abs(bt.amount)) filter (where bt.amount < 0), 0)::text as neg_amount,
                        coalesce(sum(bt.amount), 0)::text as net_amount,
                        bt.transaction_kind,
                        bt.matched_entity_table
                   from public.bank_transactions bt
                  where bt.status <> 'ignored'
                    and coalesce(bt.currency, 'TRY') = 'TRY'
                    and not public.bank_tx_has_tms7_keyword(bt.description, bt.counterparty_name_raw)
                  group by make_date(extract(year from bt.txn_date)::int, extract(month from bt.txn_date)::int, 1),
                           bt.transaction_kind,
                           bt.matched_entity_table
               ) agg_std
             union all
             select make_date(extract(year from bt.txn_date)::int, extract(month from bt.txn_date)::int, 1)::text as ym,
                    false as is_agg,
                    null::text as pos_amount,
                    null::text as neg_amount,
                    bt.amount::text as net_amount,
                    bt.transaction_kind,
                    bt.matched_entity_table,
                    bt.description,
                    bt.counterparty_name_raw as counterparty_name
               from public.bank_transactions bt
              where bt.status <> 'ignored'
                and coalesce(bt.currency, 'TRY') = 'TRY'
                and public.bank_tx_has_tms7_keyword(bt.description, bt.counterparty_name_raw)`,
          )
          .catch(async (err: unknown) => {
            const code = (err as { code?: string })?.code;
            if (code === "42883") {
              return laneA
                .query<{
                  ym: string;
                  txn_date?: string;
                  amount?: string;
                  is_agg?: boolean;
                  pos_amount?: string;
                  neg_amount?: string;
                  net_amount?: string;
                  transaction_kind: string | null;
                  matched_entity_table: string | null;
                  description: string | null;
                  counterparty_name: string | null;
                }>(
                  `select make_date(extract(year from txn_date)::int, extract(month from txn_date)::int, 1)::text as ym,
                          txn_date::text as txn_date,
                          amount::text as amount,
                          bt.transaction_kind,
                          matched_entity_table,
                          description,
                          bt.counterparty_name_raw as counterparty_name
                     from public.bank_transactions bt
                    where status <> 'ignored'
                      and coalesce(currency, 'TRY') = 'TRY'
                    order by txn_date asc`,
                )
                .catch((fallbackErr: unknown) => {
                  if (isMissingSchema(fallbackErr)) {
                    recordSchemaError(incompatibleSet, "bank_transactions", fallbackErr);
                    return { rows: [] };
                  }
                  throw fallbackErr;
                });
            }
            if (isMissingSchema(err)) {
              recordSchemaError(incompatibleSet, "bank_transactions", err);
              return { rows: [] };
            }
            throw err;
          });

        const metaPromise = Promise.all([
          loadCashMonths(laneB).catch((err: unknown) => {
            if (isMissingSchema(err)) {
              recordSchemaError(incompatibleSet, "cashflow_months", err);
              return [];
            }
            throw err;
          }),
          laneB
            .query<{
              total_opening: string | null;
              known_count: number;
              unknown_count: number;
              foreign_count?: number;
              foreign_currencies?: string[] | null;
            }>(
              `select sum(opening_balance) filter (where coalesce(currency, 'TRY') = 'TRY' and opening_balance is not null)::text as total_opening,
                      count(*) filter (where coalesce(currency, 'TRY') = 'TRY' and opening_balance is not null)::int as known_count,
                      count(*) filter (where coalesce(currency, 'TRY') = 'TRY' and opening_balance is null)::int as unknown_count,
                      count(*) filter (where coalesce(currency, 'TRY') <> 'TRY')::int as foreign_count,
                      coalesce(
                        array_agg(distinct currency order by currency)
                          filter (where currency is not null and currency <> 'TRY'),
                        '{}'::text[]
                      ) as foreign_currencies
                 from public.cash_accounts
                where is_active = true
                  and archived_at is null`,
            )
            .catch((err: unknown) => {
              if (isMissingSchema(err)) {
                recordSchemaError(incompatibleSet, "cash_accounts", err);
                return {
                  rows: [] as Array<{
                    total_opening: string | null;
                    known_count: number;
                    unknown_count: number;
                    foreign_count?: number;
                    foreign_currencies?: string[] | null;
                  }>,
                };
              }
              throw err;
            }),
          laneB
            .query<{
              ym: string;
              source_kind: string;
              amount_signed: string;
            }>(
              `select make_date(extract(year from lfd.flow_date)::int, extract(month from lfd.flow_date)::int, 1)::text as ym,
                      lfd.source_kind,
                      lfd.amount_signed::text as amount_signed
                 from public.liquidity_forecast_daily lfd
                where lfd.currency = 'TRY'
                  and lfd.flow_date >= $1::date
                  and lfd.flow_date < $2::date
                  and not (
                    lfd.source_kind = 'invoice'
                    and exists (
                      select 1
                        from public.invoices inv_ex
                       where inv_ex.id = lfd.source_id
                         and (inv_ex.archived_at is not null or inv_ex.bad_debt_at is not null)
                    )
                  )`,
              [todayISO, horizonExclusive],
            )
            .catch((err: unknown) => {
              if (isMissingSchema(err)) {
                recordSchemaError(incompatibleSet, "liquidity_forecast_daily", err);
                return { rows: [] };
              }
              throw err;
            }),
          laneB
            .query<AccountingPeriodHybridRow>(
              `select ap.id::text as id,
                      ap.period_month::text as month_start,
                      ap.status,
                      ap.checklist_json
                 from public.accounting_periods ap
                where public.matches_active_legal_entity(ap.legal_entity_id)
                order by ap.period_month asc, (ap.status = 'locked') desc, ap.updated_at desc`,
            )
            .catch(async (err: unknown) => {
              const code = (err as { code?: string })?.code;
              if (code === "42883" || code === "42703") {
                return laneB
                  .query<AccountingPeriodHybridRow>(
                    `select id::text as id,
                            period_month::text as month_start,
                            status
                       from public.accounting_periods`,
                  )
                  .catch((fallbackErr: unknown) => {
                    if (isMissingSchema(fallbackErr)) {
                      recordSchemaError(incompatibleSet, "accounting_periods", fallbackErr);
                      return { rows: [] as AccountingPeriodHybridRow[] };
                    }
                    throw fallbackErr;
                  });
              }
              if (isMissingSchema(err)) {
                recordSchemaError(incompatibleSet, "accounting_periods", err);
                return { rows: [] as AccountingPeriodHybridRow[] };
              }
              throw err;
            }),
          laneB
            .query<{ allow_legacy: boolean }>(
              `select coalesce(public.matches_active_legal_entity(null::uuid), false) as allow_legacy`,
            )
            .catch(() => ({ rows: [{ allow_legacy: true }] })),
        ]);

        const [bRes, [importedM, openR, foreR, apR, entR]] = await Promise.all([
          bankPromise,
          metaPromise,
        ]);
        return [importedM, openR, bRes, foreR, apR, entR] as const;
      }),
    );

  const schemaIncompatibleSources = [...incompatibleSet];
  const hasSchemaError = schemaIncompatibleSources.length > 0;
  if (hasSchemaError && strictSchema) {
    throw new DomainError(
      "CONFLICT",
      `SCHEMA_INCOMPATIBLE: Canlı hibrit nakit akışı şema uyumsuzluğu (${schemaIncompatibleSources.join(", ")}).`,
    );
  }

  const allowLegacyUnscoped = entityScopeRes.rows[0]?.allow_legacy ?? true;
  const importedMonths = allowLegacyUnscoped ? rawImportedMonths : [];
  const importedByMonth = new Map(importedMonths.map((m) => [m.monthStart, m]));

  const apByMonth = new Map<string, AccountingPeriodHybridRow>();
  const frozenByMonth = new Map<string, FrozenMonthCashflowSnapshot>();
  for (const a of apRes.rows) {
    if (!apByMonth.has(a.month_start)) {
      apByMonth.set(a.month_start, a);
    }
    if (!ignoreFrozenSnapshot && a.status === "locked" && a.checklist_json && typeof a.checklist_json === "object") {
      const maybeFrozen = (a.checklist_json as { frozenMonth?: unknown }).frozenMonth;
      if (maybeFrozen && typeof maybeFrozen === "object" && !frozenByMonth.has(a.month_start)) {
        frozenByMonth.set(a.month_start, maybeFrozen as FrozenMonthCashflowSnapshot);
      }
    }
  }

  interface MonthBucket {
    actualIn: ReturnType<typeof decimal>;
    actualOut: ReturnType<typeof decimal>;
    forecastIn: ReturnType<typeof decimal>;
    forecastOut: ReturnType<typeof decimal>;
    netTransferDelta: ReturnType<typeof decimal>;
    tms7: ReturnType<typeof emptyTms7Acc>;
  }

  const bucketOf = new Map<string, MonthBucket>();
  const ensureBucket = (monthStart: string): MonthBucket => {
    let b = bucketOf.get(monthStart);
    if (!b) {
      b = {
        actualIn: decimal(0),
        actualOut: decimal(0),
        forecastIn: decimal(0),
        forecastOut: decimal(0),
        netTransferDelta: decimal(0),
        tms7: emptyTms7Acc(),
      };
      bucketOf.set(monthStart, b);
    }
    return b;
  };

  let priorNetBeforeWindow = decimal(0);
  const earliestImported = importedMonths[0]?.monthStart ?? defaultStartMonth;
  const startMonth = earliestImported < defaultStartMonth ? earliestImported : defaultStartMonth;
  const latestImported = importedMonths[importedMonths.length - 1]?.monthStart ?? defaultEndMonth;
  const endMonth = latestImported > defaultEndMonth ? latestImported : defaultEndMonth;

  for (const row of bankRes.rows) {
    if (row.is_agg === true) {
      const net = decimal(row.net_amount || "0");
      if (row.ym < startMonth) {
        priorNetBeforeWindow = priorNetBeforeWindow.plus(net);
        continue;
      }
      if (row.ym > endMonth) continue;
      const b = ensureBucket(row.ym);
      if ((row.transaction_kind ?? "standard") === "own_transfer") {
        b.netTransferDelta = b.netTransferDelta.plus(net);
        continue;
      }
      const cls = classifyTms7BankTx(row);
      const pos = decimal(row.pos_amount || "0");
      const neg = decimal(row.neg_amount || "0");
      if (pos.gt(0)) {
        b.actualIn = b.actualIn.plus(pos);
        if (cls === "investing") b.tms7.invIn = b.tms7.invIn.plus(pos);
        else if (cls === "financing") b.tms7.finIn = b.tms7.finIn.plus(pos);
        else b.tms7.opIn = b.tms7.opIn.plus(pos);
      }
      if (neg.gt(0)) {
        b.actualOut = b.actualOut.plus(neg);
        if (cls === "investing") b.tms7.invOut = b.tms7.invOut.plus(neg);
        else if (cls === "financing") b.tms7.finOut = b.tms7.finOut.plus(neg);
        else b.tms7.opOut = b.tms7.opOut.plus(neg);
      }
      continue;
    }
    const amt = decimal(row.amount ?? row.net_amount ?? "0");
    if (row.ym < startMonth) {
      priorNetBeforeWindow = priorNetBeforeWindow.plus(amt);
      continue;
    }
    if (row.ym > endMonth) continue;
    const b = ensureBucket(row.ym);
    if ((row.transaction_kind ?? "standard") === "own_transfer") {
      b.netTransferDelta = b.netTransferDelta.plus(amt);
      continue;
    }
    const cls = classifyTms7BankTx(row);
    if (amt.gte(0)) {
      b.actualIn = b.actualIn.plus(amt);
      if (cls === "investing") b.tms7.invIn = b.tms7.invIn.plus(amt);
      else if (cls === "financing") b.tms7.finIn = b.tms7.finIn.plus(amt);
      else b.tms7.opIn = b.tms7.opIn.plus(amt);
    } else {
      const absAmt = amt.abs();
      b.actualOut = b.actualOut.plus(absAmt);
      if (cls === "investing") b.tms7.invOut = b.tms7.invOut.plus(absAmt);
      else if (cls === "financing") b.tms7.finOut = b.tms7.finOut.plus(absAmt);
      else b.tms7.opOut = b.tms7.opOut.plus(absAmt);
    }
  }

  for (const fRow of forecastRes.rows) {
    if (fRow.ym < startMonth || fRow.ym > endMonth) continue;
    const amt = decimal(fRow.amount_signed || "0");
    const b = ensureBucket(fRow.ym);
    const cls = classifyTms7ForecastSource(fRow.source_kind);
    if (amt.gte(0)) {
      b.forecastIn = b.forecastIn.plus(amt);
      if (cls === "investing") b.tms7.invIn = b.tms7.invIn.plus(amt);
      else if (cls === "financing") b.tms7.finIn = b.tms7.finIn.plus(amt);
      else b.tms7.opIn = b.tms7.opIn.plus(amt);
    } else {
      const absAmt = amt.abs();
      b.forecastOut = b.forecastOut.plus(absAmt);
      if (cls === "investing") b.tms7.invOut = b.tms7.invOut.plus(absAmt);
      else if (cls === "financing") b.tms7.finOut = b.tms7.finOut.plus(absAmt);
      else b.tms7.opOut = b.tms7.opOut.plus(absAmt);
    }
  }

  const rawOpeningRow = openingRes.rows[0];
  const hasExplicitOpeningRow =
    rawOpeningRow != null &&
    Object.prototype.hasOwnProperty.call(rawOpeningRow, "known_count") &&
    Object.prototype.hasOwnProperty.call(rawOpeningRow, "unknown_count");
  const knownOpeningCount = hasExplicitOpeningRow ? Number(rawOpeningRow.known_count ?? 0) : 0;
  const unknownOpeningCount = hasExplicitOpeningRow ? Number(rawOpeningRow.unknown_count ?? 0) : 0;
  const foreignAccountCount = hasExplicitOpeningRow ? Number(rawOpeningRow.foreign_count ?? 0) : 0;
  const foreignCurrencies =
    hasExplicitOpeningRow && Array.isArray(rawOpeningRow.foreign_currencies)
      ? rawOpeningRow.foreign_currencies
      : [];
  const hasUnknownOpeningBalances = unknownOpeningCount > 0;
  const liveFlowsSchemaBroken =
    incompatibleSet.has("bank_transactions") || incompatibleSet.has("liquidity_forecast_daily");

  const baseOpening: ReturnType<typeof decimal> | null =
    !hasSchemaError &&
    hasExplicitOpeningRow &&
    !hasUnknownOpeningBalances &&
    knownOpeningCount > 0 &&
    rawOpeningRow?.total_opening != null
      ? decimal(rawOpeningRow.total_opening).plus(priorNetBeforeWindow)
      : null;
  const openingBalance: number | null = baseOpening !== null ? round2(baseOpening) : null;
  const hasAnyLive =
    knownOpeningCount > 0 ||
    bankRes.rows.length > 0 ||
    forecastRes.rows.length > 0;

  let sourceStatus: SourceCompletenessStatus;
  if (hasSchemaError) {
    sourceStatus = "SCHEMA_INCOMPATIBLE";
  } else if (hasUnknownOpeningBalances) {
    sourceStatus = "PARTIAL_MISSING_OPENING";
  } else if (!hasExplicitOpeningRow) {
    sourceStatus = "SOURCE_UNAVAILABLE";
  } else if (knownOpeningCount === 0) {
    sourceStatus = "NO_ACTIVE_ACCOUNTS_VERIFIED";
  } else if (rawOpeningRow?.total_opening != null) {
    sourceStatus = "COMPLETE";
  } else {
    sourceStatus = "SOURCE_UNAVAILABLE";
  }

  const sourceMode: "live" | "hybrid" | "imported" =
    importedMonths.length > 0 && hasAnyLive
      ? "hybrid"
      : importedMonths.length > 0
        ? "imported"
        : "live";

  const epistemicBasis: MonetaryEpistemicBasis =
    sourceStatus === "SCHEMA_INCOMPATIBLE" ||
    sourceStatus === "PARTIAL_MISSING_OPENING" ||
    sourceStatus === "SOURCE_UNAVAILABLE"
      ? "UNKNOWN"
      : sourceMode === "imported"
        ? "FORECAST"
        : forecastRes.rows.length > 0 || importedMonths.length > 0
          ? "PLANNED"
          : "ACTUAL";

  const topConfidence =
    sourceStatus === "SCHEMA_INCOMPATIBLE"
      ? "SCHEMA_INCOMPATIBLE"
      : sourceStatus === "PARTIAL_MISSING_OPENING"
        ? "PARTIAL_MISSING_OPENING"
        : sourceStatus === "SOURCE_UNAVAILABLE"
          ? "SOURCE_UNAVAILABLE"
          : sourceMode === "hybrid"
            ? "hybrid_live"
            : sourceMode === "imported"
              ? "source_imported"
              : "live_tms7";

  // FIN-03 & F-14: When unknown_count > 0, schema is incompatible, or no verified cash accounts exist,
  // runningOpening stays null (NEVER coerced to 0).
  const months: HybridCashMonth[] = [];
  const totalTms7 = emptyTms7Acc();
  let runningOpening: ReturnType<typeof decimal> | null = baseOpening;

  for (let cur = startMonth, guard = 0; cur <= endMonth && guard < 120; cur = addMonths(cur, 1), guard++) {
    const imp = importedByMonth.get(cur);
    const ap = apByMonth.get(cur);
    const frozen = frozenByMonth.get(cur);
    const b = bucketOf.get(cur);
    const liveIn = (b ? b.actualIn.plus(b.forecastIn) : decimal(0));
    const liveOut = (b ? b.actualOut.plus(b.forecastOut) : decimal(0));
    const liveTransfer = b ? b.netTransferDelta : decimal(0);
    const hasLiveMovement =
      !liveIn.eq(0) || !liveOut.eq(0) || !liveTransfer.eq(0);

    const ym = cur.slice(0, 7);
    const effectiveStatus =
      ap?.status === "locked" || imp?.status === "locked"
        ? "locked"
        : ap?.status ?? imp?.status ?? "open";
    const id = imp?.id ?? ap?.id ?? ym;

    if (effectiveStatus === "locked" && frozen && !hasSchemaError) {
      totalTms7.opIn = totalTms7.opIn.plus(frozen.tms7.operatingInflow);
      totalTms7.opOut = totalTms7.opOut.plus(frozen.tms7.operatingOutflow);
      totalTms7.invIn = totalTms7.invIn.plus(frozen.tms7.investingInflow);
      totalTms7.invOut = totalTms7.invOut.plus(frozen.tms7.investingOutflow);
      totalTms7.finIn = totalTms7.finIn.plus(frozen.tms7.financingInflow);
      totalTms7.finOut = totalTms7.finOut.plus(frozen.tms7.financingOutflow);

      if (!hasUnknownOpeningBalances && frozen.closing != null) {
        runningOpening = decimal(frozen.closing);
      } else if (runningOpening !== null) {
        runningOpening = runningOpening.plus(liveIn).minus(liveOut).plus(liveTransfer);
      }

      months.push({
        id,
        ym,
        monthStart: cur,
        opening: frozen.opening,
        income: frozen.income,
        expense: frozen.expense,
        closing: frozen.closing,
        status: "locked",
        sourceKind: frozen.sourceKind,
        sourceLabel: frozen.sourceLabel,
        confidence: frozen.confidence,
        epistemicBasis: frozen.epistemicBasis,
        sheetId: imp?.sheetId ?? null,
        workbookId: imp?.workbookId ?? null,
        actualInflow: frozen.actualInflow,
        actualOutflow: frozen.actualOutflow,
        forecastInflow: frozen.forecastInflow,
        forecastOutflow: frozen.forecastOutflow,
        tms7: frozen.tms7,
      });
      continue;
    }

    const impHasHeaderValues =
      imp != null &&
      (imp.opening != null || imp.income != null || imp.expense != null || imp.closing != null);

    if (imp && !hasLiveMovement && (impHasHeaderValues || !hasAnyLive)) {
      const impIn = imp.income != null ? decimal(imp.income) : decimal(0);
      const impOut = imp.expense != null ? decimal(imp.expense) : decimal(0);
      const tms = emptyTms7Acc();
      tms.opIn = impIn;
      tms.opOut = impOut;
      totalTms7.opIn = totalTms7.opIn.plus(impIn);
      totalTms7.opOut = totalTms7.opOut.plus(impOut);

      let monthOpening: number | null;
      let monthClosing: number | null;

      if (hasSchemaError || hasUnknownOpeningBalances) {
        monthOpening = null;
        monthClosing = null;
        runningOpening = null;
      } else if (hasAnyLive && runningOpening !== null) {
        monthOpening = round2(runningOpening);
        if (imp.income != null && imp.expense != null) {
          const nextDec = runningOpening.plus(impIn).minus(impOut);
          monthClosing = round2(nextDec);
          runningOpening = nextDec;
        } else {
          monthClosing = null;
          runningOpening = null;
        }
      } else {
        monthOpening = imp.opening;
        monthClosing = imp.closing;
        if (imp.closing != null) {
          runningOpening = decimal(imp.closing);
        } else if (imp.opening != null && imp.income != null && imp.expense != null) {
          runningOpening = decimal(imp.opening).plus(impIn).minus(impOut);
        }
      }

      months.push({
        id,
        ym,
        monthStart: cur,
        opening: monthOpening,
        income: imp.income,
        expense: imp.expense,
        closing: monthClosing,
        status: effectiveStatus,
        sourceKind: "imported",
        sourceLabel: hasSchemaError
          ? "Şema Uyumsuzluğu (SCHEMA_INCOMPATIBLE) · Forecast (Excel Tahmini)"
          : "Forecast (Excel Tahmini)",
        confidence: hasSchemaError
          ? "SCHEMA_INCOMPATIBLE"
          : hasUnknownOpeningBalances
            ? "PARTIAL_MISSING_OPENING"
            : "source_imported",
        epistemicBasis:
          hasSchemaError || hasUnknownOpeningBalances ? "UNKNOWN" : "FORECAST",
        sheetId: imp.sheetId,
        workbookId: imp.workbookId,
        actualInflow: 0,
        actualOutflow: 0,
        forecastInflow: imp.income ?? 0,
        forecastOutflow: imp.expense ?? 0,
        tms7: finalizeTms7(tms),
      });
      continue;
    }

    const openingVal = !hasSchemaError && runningOpening !== null ? round2(runningOpening) : null;
    const incomeVal = liveFlowsSchemaBroken ? null : round2(liveIn);
    const expenseVal = liveFlowsSchemaBroken ? null : round2(liveOut);
    const nextClosingDec =
      !hasSchemaError && !liveFlowsSchemaBroken && runningOpening !== null
        ? runningOpening.plus(liveIn).minus(liveOut).plus(liveTransfer)
        : null;
    const closingVal = nextClosingDec !== null ? round2(nextClosingDec) : null;
    runningOpening = nextClosingDec;

    const tms = b ? b.tms7 : emptyTms7Acc();
    totalTms7.opIn = totalTms7.opIn.plus(tms.opIn);
    totalTms7.opOut = totalTms7.opOut.plus(tms.opOut);
    totalTms7.invIn = totalTms7.invIn.plus(tms.invIn);
    totalTms7.invOut = totalTms7.invOut.plus(tms.invOut);
    totalTms7.finIn = totalTms7.finIn.plus(tms.finIn);
    totalTms7.finOut = totalTms7.finOut.plus(tms.finOut);

    months.push({
      id,
      ym,
      monthStart: cur,
      opening: openingVal,
      income: incomeVal,
      expense: expenseVal,
      closing: closingVal,
      status: effectiveStatus,
      sourceKind: imp ? "hybrid" : "live",
      sourceLabel: hasSchemaError
        ? "Şema Uyumsuzluğu (SCHEMA_INCOMPATIBLE)"
        : imp
          ? "Hibrit (Fiili Banka + Forecast (Excel Tahmini))"
          : "Canlı Banka (Actual) + Açık Vadeler (Planned)",
      confidence: topConfidence,
      epistemicBasis,
      sheetId: imp?.sheetId ?? null,
      workbookId: imp?.workbookId ?? null,
      actualInflow: b ? round2(b.actualIn) : 0,
      actualOutflow: b ? round2(b.actualOut) : 0,
      forecastInflow: b ? round2(b.forecastIn) : 0,
      forecastOutflow: b ? round2(b.forecastOut) : 0,
      tms7: finalizeTms7(tms),
    });
  }

  return {
    months,
    sourceMode,
    sourceStatus,
    schemaIncompatibleSources,
    openingBalance,
    confidence: topConfidence,
    epistemicBasis,
    tms7Total: finalizeTms7(totalTms7),
    hasUnknownOpeningBalances,
    knownOpeningCount,
    unknownOpeningCount,
    foreignAccountCount,
    foreignCurrencies,
  };
}

export const loadLiveHybridCashflow = loadHybridCashMonths;

export async function loadHybridMonthDetail(
  pool: Pool | PoolClient,
  monthIdOrYm: string,
  todayISO: string,
  opts?: HybridCashflowLoadOptions,
): Promise<HybridMonthDetail | null> {
  const parsedSlug = parseValidMonthIdOrYm(monthIdOrYm);
  if (!parsedSlug) return null;

  const strictSchema = Boolean(opts?.failClosedOnSchemaError || opts?.failOnSchemaDrift);
  const detailIncompatibleSet = new Set<string>();
  const trimmed = monthIdOrYm.trim();

  const entityScopeRes = await pool
    .query<{ allow_legacy: boolean }>(
      `select coalesce(public.matches_active_legal_entity(null::uuid), false) as allow_legacy`,
    )
    .catch(() => ({ rows: [{ allow_legacy: true }] }));
  const allowLegacyUnscoped = entityScopeRes.rows[0]?.allow_legacy ?? true;

  const cmRes = allowLegacyUnscoped
    ? await pool
        .query<{
          id: string;
          ym: string;
          month_start: string;
          opening: string | null;
          income: string | null;
          expense: string | null;
          delta: string | null;
          closing: string | null;
          status: string;
          confidence: string;
          source_workbook_id: string | null;
          source_sheet_id: string | null;
          sheet_name: string | null;
        }>(
          parsedSlug.kind === "uuid"
            ? `select cm.id::text as id,
                      to_char(cm.month_start, 'YYYY-MM') as ym,
                      to_char(cm.month_start, 'YYYY-MM-DD') as month_start,
                      cm.opening_balance::text as opening,
                      cm.projected_income::text as income,
                      cm.projected_expense::text as expense,
                      cm.monthly_delta::text as delta,
                      cm.closing_balance::text as closing,
                      cm.status,
                      cm.confidence,
                      cm.source_workbook_id::text as source_workbook_id,
                      cm.source_sheet_id::text as source_sheet_id,
                      ss.sheet_name
                 from public.cashflow_months cm
                 left join public.source_sheets ss on ss.id = cm.source_sheet_id
                where cm.id = $1::uuid
                limit 1`
            : `select cm.id::text as id,
                      to_char(cm.month_start, 'YYYY-MM') as ym,
                      to_char(cm.month_start, 'YYYY-MM-DD') as month_start,
                      cm.opening_balance::text as opening,
                      cm.projected_income::text as income,
                      cm.projected_expense::text as expense,
                      cm.monthly_delta::text as delta,
                      cm.closing_balance::text as closing,
                      cm.status,
                      cm.confidence,
                      cm.source_workbook_id::text as source_workbook_id,
                      cm.source_sheet_id::text as source_sheet_id,
                      ss.sheet_name
                 from public.cashflow_months cm
                 left join public.source_sheets ss on ss.id = cm.source_sheet_id
                where cm.month_start = $1::date
                limit 1`,
          [parsedSlug.kind === "uuid" ? parsedSlug.uuid : parsedSlug.monthStart],
        )
        .catch((err: unknown) => {
          if (isMissingSchema(err)) {
            recordSchemaError(detailIncompatibleSet, "cashflow_months", err);
            return { rows: [] };
          }
          throw err;
        })
    : { rows: [] };

  let apRow: { id: string; ym: string; month_start: string; status: string } | null = null;
  try {
    const apLookupMonth =
      cmRes.rows[0]?.month_start ?? (parsedSlug.kind === "ym" ? parsedSlug.monthStart : null);
    const apRes = await pool
      .query<{ id: string; ym: string; month_start: string; status: string }>(
        parsedSlug.kind === "uuid" && !apLookupMonth
          ? `select ap.id::text as id,
                    to_char(ap.period_month, 'YYYY-MM') as ym,
                    to_char(ap.period_month, 'YYYY-MM-DD') as month_start,
                    ap.status
               from public.accounting_periods ap
              where ap.id = $1::uuid
                and public.matches_active_legal_entity(ap.legal_entity_id)
              limit 1`
          : `select ap.id::text as id,
                    to_char(ap.period_month, 'YYYY-MM') as ym,
                    to_char(ap.period_month, 'YYYY-MM-DD') as month_start,
                    ap.status
               from public.accounting_periods ap
              where (
                      ($1::uuid is not null and ap.id = $1::uuid)
                      or ($2::date is not null and ap.period_month = $2::date)
                    )
                and public.matches_active_legal_entity(ap.legal_entity_id)
              order by (ap.status = 'locked') desc, ap.updated_at desc
              limit 1`,
        parsedSlug.kind === "uuid" && !apLookupMonth
          ? [parsedSlug.uuid]
          : [parsedSlug.kind === "uuid" ? parsedSlug.uuid : null, apLookupMonth],
      )
      .catch(async (err: unknown) => {
        const code = (err as { code?: string })?.code;
        if (code === "42883" || code === "42703") {
          return pool.query<{ id: string; ym: string; month_start: string; status: string }>(
            `select id::text as id,
                    to_char(period_month, 'YYYY-MM') as ym,
                    to_char(period_month, 'YYYY-MM-DD') as month_start,
                    status
               from public.accounting_periods
              where id::text = $1
                 or to_char(period_month, 'YYYY-MM') = $1
                 or to_char(period_month, 'YYYY-MM-DD') = $1
              limit 1`,
            [trimmed],
          );
        }
        throw err;
      });
    apRow = apRes.rows[0] ?? null;
  } catch (err) {
    if (isMissingSchema(err)) {
      recordSchemaError(detailIncompatibleSet, "accounting_periods", err);
    } else {
      throw err;
    }
  }

  const cmRow = cmRes.rows[0] ?? null;
  let ym: string | null = cmRow?.ym ?? apRow?.ym ?? null;
  if (!ym) {
    if (parsedSlug.kind === "ym") ym = parsedSlug.ym;
    else return null;
  }

  const [yr, mo] = ym.split("-").map(Number);
  if (!yr || !mo || mo < 1 || mo > 12) return null;
  const monthStart = `${ym}-01`;
  const nextMonthStart = addMonths(monthStart, 1);
  const dim = daysInMonth(yr, mo);

  const [hybridAll, bankLinesRes, forecastLinesRes, importedLinesRes] = await Promise.all([
    loadHybridCashMonths(pool, todayISO, opts),
    pool
      .query<{
        id: string;
        txn_date: string;
        amount: string;
        currency: string;
        transaction_kind: string | null;
        matched_entity_table: string | null;
        description: string | null;
        counterparty_name: string | null;
      }>(
        `select bt.id::text as id,
                to_char(bt.txn_date, 'YYYY-MM-DD') as txn_date,
                bt.amount::text as amount,
                coalesce(bt.currency, 'TRY') as currency,
                bt.transaction_kind as transaction_kind,
                bt.matched_entity_table,
                bt.description,
                bt.counterparty_name_raw as counterparty_name
           from public.bank_transactions bt
          where bt.txn_date >= $1::date
            and bt.txn_date < $2::date
            and bt.status <> 'ignored'
          order by bt.txn_date asc, bt.created_at asc`,
        [monthStart, nextMonthStart],
      )
      .catch((err: unknown) => {
        if (isMissingSchema(err)) {
          recordSchemaError(detailIncompatibleSet, "bank_transactions", err);
          return { rows: [] };
        }
        throw err;
      }),
    pool
      .query<{
        source_kind: string;
        source_id: string;
        event_date: string;
        label: string;
        counterparty_name: string | null;
        amount_signed: string;
        currency: string;
      }>(
        `select fc.source_kind,
                fc.source_id::text as source_id,
                to_char(fc.event_date, 'YYYY-MM-DD') as event_date,
                fc.label,
                fc.counterparty_name,
                fc.amount_signed::text as amount_signed,
                coalesce(fc.currency, 'TRY') as currency
           from public.financial_calendar fc
          where fc.event_date >= greatest($1::date, $3::date)
            and fc.event_date < $2::date
            and fc.amount_signed is not null
            and fc.source_kind <> 'facility_expiry'
            and not (
              fc.source_kind = 'promise_to_pay'
              and exists (
                select 1
                  from public.promise_to_pay pr_ex
                  join public.invoices inv_pr on inv_pr.id = pr_ex.invoice_id
                 where pr_ex.id = fc.source_id
                   and inv_pr.status in ('open', 'partial')
                   and inv_pr.archived_at is null
                   and inv_pr.due_date is not null
                   and inv_pr.gross_amount is not null
                   and coalesce(inv_pr.payable_amount, inv_pr.gross_amount) > greatest(coalesce(inv_pr.allocated_amount, 0), coalesce(inv_pr.paid_amount, 0))
              )
            )
            and not (
              fc.source_kind = 'invoice'
              and exists (
                select 1
                  from public.invoices inv_ex
                 where inv_ex.id = fc.source_id
                   and (inv_ex.archived_at is not null or inv_ex.bad_debt_at is not null)
              )
            )
          order by fc.event_date asc`,
        [monthStart, nextMonthStart, todayISO],
      )
      .catch((err: unknown) => {
        if (isMissingSchema(err)) {
          recordSchemaError(detailIncompatibleSet, "financial_calendar", err);
          return { rows: [] };
        }
        throw err;
      }),
    cmRow
      ? pool
          .query<{
            id: string;
            line_type: string;
            direction: string;
            label: string;
            amount: string | null;
            currency: string;
            amount_status: string;
            party: string | null;
            row_index: number | null;
          }>(
            `select cl.id::text as id,
                    cl.line_type,
                    cl.direction,
                    cl.label,
                    cl.amount::text as amount,
                    coalesce(cl.currency, 'TRY') as currency,
                    cl.amount_status,
                    p.name as party,
                    ir.row_index
               from public.cashflow_lines cl
               left join public.parties p on p.id = cl.party_id
               left join public.import_rows ir on ir.id = cl.source_row_id
              where cl.cashflow_month_id = $1::uuid
              order by cl.line_type, ir.row_index nulls last`,
            [cmRow.id],
          )
          .catch((err: unknown) => {
            if (isMissingSchema(err)) {
              recordSchemaError(detailIncompatibleSet, "cashflow_lines", err);
              return { rows: [] };
            }
            throw err;
          })
      : Promise.resolve({ rows: [] }),
  ]);

  for (const s of hybridAll.schemaIncompatibleSources) {
    detailIncompatibleSet.add(s);
  }
  const schemaIncompatibleSources = [...detailIncompatibleSet];
  const hasSchemaError = schemaIncompatibleSources.length > 0;
  if (hasSchemaError && strictSchema) {
    throw new DomainError(
      "CONFLICT",
      `SCHEMA_INCOMPATIBLE: Aylık hibrit nakit akışı şema uyumsuzluğu (${schemaIncompatibleSources.join(", ")}).`,
    );
  }

  const summaryMonth = hybridAll.months.find((x) => x.monthStart === monthStart);

  const tms7Acc = emptyTms7Acc();
  const dailyIn = new Map<string, ReturnType<typeof decimal>>();
  const dailyOut = new Map<string, ReturnType<typeof decimal>>();
  const liveLines: HybridLiveLine[] = [];

  for (const bt of bankLinesRes.rows) {
    if ((bt.transaction_kind ?? "standard") === "own_transfer") continue;
    const amt = decimal(bt.amount || "0");
    const cls = classifyTms7BankTx(bt);
    liveLines.push({
      id: `bt:${bt.id}`,
      date: bt.txn_date,
      label: bt.description || "Banka hareketi",
      counterparty: bt.counterparty_name,
      amountSigned: round2(amt),
      currency: bt.currency,
      tms7: cls,
      origin: "bank_actual",
      sourceDetail: bt.transaction_kind ?? "banka",
    });
    if (bt.currency === "TRY") {
      if (amt.gte(0)) {
        dailyIn.set(bt.txn_date, (dailyIn.get(bt.txn_date) ?? decimal(0)).plus(amt));
        if (cls === "investing") tms7Acc.invIn = tms7Acc.invIn.plus(amt);
        else if (cls === "financing") tms7Acc.finIn = tms7Acc.finIn.plus(amt);
        else tms7Acc.opIn = tms7Acc.opIn.plus(amt);
      } else {
        const absAmt = amt.abs();
        dailyOut.set(bt.txn_date, (dailyOut.get(bt.txn_date) ?? decimal(0)).plus(absAmt));
        if (cls === "investing") tms7Acc.invOut = tms7Acc.invOut.plus(absAmt);
        else if (cls === "financing") tms7Acc.finOut = tms7Acc.finOut.plus(absAmt);
        else tms7Acc.opOut = tms7Acc.opOut.plus(absAmt);
      }
    }
  }

  for (const fc of forecastLinesRes.rows) {
    const amt = decimal(fc.amount_signed || "0");
    const cls = classifyTms7ForecastSource(fc.source_kind, fc.label);
    liveLines.push({
      id: `fc:${fc.source_kind}:${fc.source_id}`,
      date: fc.event_date,
      label: fc.label,
      counterparty: fc.counterparty_name,
      amountSigned: round2(amt),
      currency: fc.currency,
      tms7: cls,
      origin: "forecast_open",
      sourceDetail: fc.source_kind,
    });
    if (fc.currency === "TRY") {
      if (amt.gte(0)) {
        dailyIn.set(fc.event_date, (dailyIn.get(fc.event_date) ?? decimal(0)).plus(amt));
        if (cls === "investing") tms7Acc.invIn = tms7Acc.invIn.plus(amt);
        else if (cls === "financing") tms7Acc.finIn = tms7Acc.finIn.plus(amt);
        else tms7Acc.opIn = tms7Acc.opIn.plus(amt);
      } else {
        const absAmt = amt.abs();
        dailyOut.set(fc.event_date, (dailyOut.get(fc.event_date) ?? decimal(0)).plus(absAmt));
        if (cls === "investing") tms7Acc.invOut = tms7Acc.invOut.plus(absAmt);
        else if (cls === "financing") tms7Acc.finOut = tms7Acc.finOut.plus(absAmt);
        else tms7Acc.opOut = tms7Acc.opOut.plus(absAmt);
      }
    }
  }

  const allDays: string[] = [];
  for (let d = 1; d <= dim; d++) {
    allDays.push(`${ym}-${String(d).padStart(2, "0")}`);
  }

  const dailyChartModel: ChartModel = {
    title: `${ym} Günlük Nakit Akışı (Fiili + Açık Vadeler)`,
    description: "Banka fiili tahsilat/ödemeleri ve açık ileri vadeli nakit hareketleri (TRY).",
    asOf: todayISO,
    timeDirection: "both",
    preferredView: "grouped",
    summaryMode: "sum",
    availableGranularities: ["day", "week"],
    sourceLabel: hasSchemaError
      ? "Şema Uyumsuzluğu (SCHEMA_INCOMPATIBLE)"
      : "Banka & Finansal Takvim",
    sourceHref: `/payments/calendar?ym=${ym}`,
    series: [
      {
        id: "inflow",
        label: "Nakit Girişi",
        tone: "positive",
        format: "currency",
        points: allDays.map((day) => ({
          key: day,
          label: day.slice(8),
          value: round2(dailyIn.get(day) ?? decimal(0)),
        })),
      },
      {
        id: "outflow",
        label: "Nakit Çıkışı",
        tone: "negative",
        format: "currency",
        points: allDays.map((day) => ({
          key: day,
          label: day.slice(8),
          value: round2(dailyOut.get(day) ?? decimal(0)),
        })),
      },
    ],
  };

  const liveFlowsBrokenInDetail =
    detailIncompatibleSet.has("bank_transactions") ||
    detailIncompatibleSet.has("liquidity_forecast_daily") ||
    detailIncompatibleSet.has("financial_calendar");

  const opening =
    hasSchemaError || hybridAll.hasUnknownOpeningBalances
      ? null
      : summaryMonth !== undefined
        ? summaryMonth.opening
        : cmRow
          ? moneyOrNull(cmRow.opening)
          : null;
  const income =
    summaryMonth !== undefined && (summaryMonth.status === "locked" || !liveFlowsBrokenInDetail)
      ? summaryMonth.income
      : cmRow && liveLines.length === 0
        ? moneyOrNull(cmRow.income)
        : liveFlowsBrokenInDetail
          ? null
          : round2(tms7Acc.opIn.plus(tms7Acc.invIn).plus(tms7Acc.finIn));
  const expense =
    summaryMonth !== undefined && (summaryMonth.status === "locked" || !liveFlowsBrokenInDetail)
      ? summaryMonth.expense
      : cmRow && liveLines.length === 0
        ? moneyOrNull(cmRow.expense)
        : liveFlowsBrokenInDetail
          ? null
          : round2(tms7Acc.opOut.plus(tms7Acc.invOut).plus(tms7Acc.finOut));
  const delta =
    income != null && expense != null
      ? round2(decimal(income).minus(expense))
      : !hasSchemaError && cmRow
        ? moneyOrNull(cmRow.delta)
        : null;
  const closing =
    hasSchemaError || hybridAll.hasUnknownOpeningBalances
      ? null
      : summaryMonth !== undefined
        ? summaryMonth.closing
        : cmRow && liveLines.length === 0
          ? moneyOrNull(cmRow.closing)
          : opening != null && delta != null
            ? round2(decimal(opening).plus(delta))
            : null;

  const effectiveStatus =
    apRow?.status === "locked" || cmRow?.status === "locked"
      ? "locked"
      : apRow?.status ?? cmRow?.status ?? "open";

  const sourceStatus: SourceCompletenessStatus = hasSchemaError
    ? "SCHEMA_INCOMPATIBLE"
    : hybridAll.sourceStatus;

  const epistemicBasis: MonetaryEpistemicBasis = hasSchemaError
    ? "UNKNOWN"
    : cmRow && liveLines.length === 0
      ? "FORECAST"
      : hybridAll.epistemicBasis;

  const sourceLabel = hasSchemaError
    ? "Şema Uyumsuzluğu (SCHEMA_INCOMPATIBLE)"
    : cmRow
      ? liveLines.length > 0
        ? "Hibrit (Fiili Banka + Forecast (Excel Tahmini))"
        : "Forecast (Excel Tahmini)"
      : "Canlı Banka (Actual) + Açık Vadeler (Planned)";

  const confidence = hasSchemaError
    ? "SCHEMA_INCOMPATIBLE"
    : cmRow
      ? liveLines.length > 0
        ? "hybrid_live · Forecast (Excel Tahmini)"
        : `${cmRow.confidence} · Forecast (Excel Tahmini)`
      : "live_tms7";

  return {
    id: cmRow?.id ?? apRow?.id ?? ym,
    ym,
    monthStart,
    cashflowMonthId: cmRow?.id ?? null,
    accountingPeriodId: apRow?.id ?? null,
    opening,
    income,
    expense,
    delta,
    closing,
    status: effectiveStatus,
    confidence,
    epistemicBasis,
    sourceStatus,
    schemaIncompatibleSources,
    sourceLabel,
    hasUnknownOpeningBalances: hybridAll.hasUnknownOpeningBalances,
    source_workbook_id: cmRow?.source_workbook_id ?? null,
    source_sheet_id: cmRow?.source_sheet_id ?? null,
    sheet_name: cmRow?.sheet_name ?? null,
    tms7: summaryMonth?.tms7 ?? finalizeTms7(tms7Acc),
    dailyChartModel,
    liveLines,
    importedLines: importedLinesRes.rows.map((l) => ({
      ...l,
      currency: l.currency ?? "TRY",
      amount: moneyOrNull(l.amount),
    })),
  };
}
