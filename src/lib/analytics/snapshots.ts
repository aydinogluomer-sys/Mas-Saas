import type { Pool, PoolClient } from "pg";
import { isComparableCurrency } from "@/lib/currency-policy";
import { intOrNull, moneyOrNull, rateOrNull, sumMoney } from "@/lib/money";
import { istanbulDateISO } from "@/lib/reports/rules";
import { loadDataQualityCenter } from "@/lib/data-quality/engine";
import { loadCashMonths } from "@/lib/cashflow/engine";
import { buildProjection } from "@/lib/radar/rules";
import { loadLoans, loadMaturityItems } from "@/lib/financing/engine";
import { addDaysISO, maturityWindows } from "@/lib/financing/rules";
import { loadPartProfitability } from "@/lib/production/engine";
import { audit } from "@/lib/audit";
import { gather } from "@/lib/pg-concurrency";

export interface MetricSnapshotInput { metricKey:string; dimensionKey?:string; valueNumeric?:number|null; valueText?:string|null; unknownCount?:number; confidence?:"high"|"medium"|"low"|"unknown"; meta?:Record<string,unknown> }
export interface MetricSnapshotRow { snapshot_date:string; metric_key:string; dimension_key:string; value_numeric:number|null; value_text:string|null; unknown_count:number; confidence:string; source_cutoff:string; meta:Record<string,unknown> }

/**
 * A connection that can run statements. `Pool` grabs a connection per call; `PoolClient` stays on
 * one, which is what lets a caller enrol these writes in a transaction it already owns.
 */
export type SnapshotDb = Pool | PoolClient;

/**
 * The upsert + audit, WITHOUT a transaction of its own — the caller owns the transaction.
 *
 * P24B needed this. Removing the 42 contaminated rows and correcting the two aggregate values they
 * corrupted are one repair, and splitting them across two transactions creates a window in which
 * the database is committed-but-wrong: rows gone, `task_status.open` still saying 8. Sharing the
 * caller's PoolClient also means `collectMetricSnapshots` READS the caller's uncommitted deletes,
 * so the recomputed numbers describe the post-cleanup world rather than the pre-cleanup one.
 * A separate pool connection would have read the old rows and written back the wrong totals.
 */
export async function writeMetricSnapshotsWithClient(client:PoolClient,date:string,items:MetricSnapshotInput[],actorId:string):Promise<number>{const cutoff=new Date().toISOString();for(const item of items){const unknownCount=item.unknownCount??0;const valueNumeric=item.valueNumeric??null;const valueText=item.valueText??(valueNumeric==null&&unknownCount===0?"no_data":null);await client.query(`insert into public.metric_snapshots(snapshot_date,metric_key,dimension_key,value_numeric,value_text,unknown_count,confidence,source_cutoff,meta) values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(snapshot_date,metric_key,dimension_key) do update set value_numeric=excluded.value_numeric,value_text=excluded.value_text,unknown_count=excluded.unknown_count,confidence=excluded.confidence,source_cutoff=excluded.source_cutoff,meta=excluded.meta`,[date,item.metricKey,item.dimensionKey??"total",valueNumeric,valueText,unknownCount,item.confidence??"unknown",cutoff,JSON.stringify(item.meta??{})])}await audit(client,{actor:actorId,action:"refresh_metric_snapshots",entityTable:"metric_snapshots",entityId:null,after:{snapshotDate:date,count:items.length}});return items.length}

/** Same recompute, enrolled in the caller's transaction. */
export async function refreshMetricSnapshotsWithClient(client:PoolClient,actorId:string,date=istanbulDateISO()){return writeMetricSnapshotsWithClient(client,date,await collectMetricSnapshots(client,date),actorId)}

export async function writeMetricSnapshots(pool:Pool,date:string,items:MetricSnapshotInput[],actorId:string):Promise<number>{const client=await pool.connect();try{await client.query("begin");const n=await writeMetricSnapshotsWithClient(client,date,items,actorId);await client.query("commit");return n}catch(error){await client.query("rollback");throw error}finally{client.release()}}

export interface SnapshotForeignCurrencyBucket {
  currency: string;
  count: number;
  knownAmount: number | null;
  unknownCount: number;
}

function buildForeignBuckets(
  rows: ReadonlyArray<{ currency?: string | null; amount: number | null }>,
): SnapshotForeignCurrencyBucket[] {
  const byCcy = new Map<string, { count: number; known: number[]; unknownCount: number }>();
  for (const r of rows) {
    const ccy = (r.currency ?? "").trim().toUpperCase() || "UNKNOWN";
    const bucket = byCcy.get(ccy) ?? { count: 0, known: [], unknownCount: 0 };
    bucket.count += 1;
    if (r.amount == null) {
      bucket.unknownCount += 1;
    } else {
      bucket.known.push(r.amount);
    }
    byCcy.set(ccy, bucket);
  }
  return [...byCcy.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, b]) => ({
      currency,
      count: b.count,
      knownAmount: b.known.length > 0 ? sumMoney(b.known) : null,
      unknownCount: b.unknownCount,
    }));
}

export async function collectMetricSnapshots(pool:SnapshotDb,date=istanbulDateISO()):Promise<MetricSnapshotInput[]>{/* Top level goes through gather(), which the repo already provides: Promise.all on a Pool,
   sequential on a PoolClient. v2.1 made this unconditionally sequential to silence the pg
   concurrent-query deprecation, which also removed the parallelism on the Pool path that the
   product actually uses — a regression paid for by every snapshot refresh. gather() gets both. */
const [dq,months,loans,maturities,parts,payments,tasks,reminders,loanNullStats]=await gather(pool,[
  () => loadDataQualityCenter(pool),
  () => loadCashMonths(pool),
  () => loadLoans(pool),
  () => loadMaturityItems(pool),
  () => loadPartProfitability(pool,500),
  // PHASE 2.2 (#14): kalici metrik toplami yalniz TRY; TRY-disi satir `foreign` ile meta'ya yazilir.
  () => pool.query(`select status,count(*)::int n,coalesce(sum(amount) filter(where amount is not null and currency='TRY'),0) amount,count(*) filter(where amount is null)::int unknown,count(*) filter(where currency<>'TRY')::int foreign from public.payment_instances group by status`),
  () => pool.query(`select status,count(*)::int n from public.action_items group by status`),
  () => pool.query(`select status,count(*)::int n from public.reminder_deliveries group by status`),
  () =>
    pool
      .query<{
        loan_id: string;
        loan_status: string;
        total_installments: number;
        known_open_count: number;
        null_open_count: number;
      }>(
        `select l.id::text as loan_id,
                l.status as loan_status,
                count(li.id)::int as total_installments,
                count(li.id) filter (where li.status not in ('paid','cancelled') and li.amount is not null)::int as known_open_count,
                count(li.id) filter (where li.status not in ('paid','cancelled') and li.amount is null)::int as null_open_count
           from public.loans l
           left join public.loan_installments li on li.loan_id = l.id
          where l.archived_at is null
          group by l.id, l.status`,
      )
      .catch(() => ({
        rows: [] as Array<{
          loan_id: string;
          loan_status: string;
          total_installments: number;
          known_open_count: number;
          null_open_count: number;
        }>,
      })),
]);
const loanNullMap=new Map<
  string,
  { loanStatus: string; totalInstallments: number; knownOpenCount: number; nullOpenCount: number }
>();
for(const row of loanNullStats.rows){
  loanNullMap.set(String(row.loan_id),{
    loanStatus:String(row.loan_status??"active"),
    totalInstallments:intOrNull(row.total_installments)??0,
    knownOpenCount:intOrNull(row.known_open_count)??0,
    nullOpenCount:intOrNull(row.null_open_count)??0,
  });
}

// DEC-F04-02 (#5) & G02 BLANK != ZERO:
// Never mix USD/EUR/GBP loans 1:1 into TRY `loan_remaining`, and never coalesce an all-null
// or unscheduled open loan into 0.00 TL.
const normalizedLoans=loans.map((row)=>{
  const stat=loanNullMap.get(row.id);
  const allOpenInstallmentsNull=Boolean(stat && stat.nullOpenCount>0 && stat.knownOpenCount===0);
  const unscheduledActiveOnDb=Boolean(
    stat && stat.totalInstallments===0 && stat.loanStatus!=="closed",
  );
  const unscheduledUnknownMock=
    !stat &&
    row.installmentsLoaded===0 &&
    row.remainingAmount===0 &&
    row.principal==null &&
    row.totalPayment==null &&
    row.installmentAmount==null;
  const effectiveRemaining=
    row.remainingAmount==null ||
    allOpenInstallmentsNull ||
    unscheduledActiveOnDb ||
    unscheduledUnknownMock
      ? null
      : row.remainingAmount;
  return { currency: row.currency, effectiveRemaining };
});
const tryLoans=normalizedLoans.filter((row)=>isComparableCurrency(row.currency));
const foreignLoans=normalizedLoans.filter((row)=>!isComparableCurrency(row.currency));
const knownTryLoanAmounts=tryLoans
  .map((row)=>row.effectiveRemaining)
  .filter((v):v is number=>v!=null);
const loanUnknownCount=normalizedLoans.filter((row)=>row.effectiveRemaining==null).length;
const allTryLoansUnknown=tryLoans.length>0 && knownTryLoanAmounts.length===0;
const onlyUnknownLoanRecords=normalizedLoans.length>0 && loanUnknownCount===normalizedLoans.length;
const loanRemainingValue=
  allTryLoansUnknown || onlyUnknownLoanRecords
    ? null
    : sumMoney(knownTryLoanAmounts);
const loanForeignBuckets=buildForeignBuckets(
  foreignLoans.map((row)=>({currency:row.currency,amount:row.effectiveRemaining})),
);

const projection=buildProjection(months);
const windows=maturityWindows(maturities,date,[7,30,90]);
const knownMargins=parts.map(row=>row.margin_rate).filter((value):value is number=>value!=null);
const confidence=dq.decisionConfidence>=80?"high":dq.decisionConfidence>=55?"medium":"low";
const out:MetricSnapshotInput[]=[
  {metricKey:"decision_confidence",valueNumeric:dq.decisionConfidence,confidence},
  {metricKey:"data_reviews_open",valueNumeric:dq.openReviewCount,confidence},
  {metricKey:"data_reviews_high",valueNumeric:dq.highOpenCount,confidence},
  {metricKey:"data_missing_amounts",valueNumeric:dq.missingAmountCount,confidence},
  {metricKey:"cash_first_negative",valueText:projection.firstNegativeMonth??(months.length>0?"none":"no_data"),unknownCount:months.filter(m=>m.closing==null).length,confidence},
  {metricKey:"cash_worst_closing",valueNumeric:projection.worstBalance,unknownCount:months.filter(m=>m.closing==null).length,confidence},
  {
    metricKey:"loan_remaining",
    valueNumeric:loanRemainingValue,
    unknownCount:loanUnknownCount,
    confidence,
    meta:{
      foreignCurrencyCount:foreignLoans.length,
      foreignBuckets:loanForeignBuckets,
    },
  },
  {metricKey:"part_margin_average",valueNumeric:knownMargins.length?knownMargins.reduce((a,b)=>a+b,0)/knownMargins.length:null,unknownCount:parts.length-knownMargins.length,confidence},
  {metricKey:"part_margin_min",valueNumeric:knownMargins.length?Math.min(...knownMargins):null,unknownCount:parts.length-knownMargins.length,confidence},
  {metricKey:"external_pending",valueNumeric:dq.externalPendingCount,confidence},
];
for(const w of windows){
  const toExclusive=addDaysISO(date,w.days);
  const winItems=maturities.filter((m)=>m.dueDate>=date && m.dueDate<toExclusive);
  const winOutflow=winItems.filter((m)=>m.direction!=="inflow");
  const tryWinOutflow=winOutflow.filter((m)=>isComparableCurrency(m.currency));
  const foreignWinOutflow=winOutflow.filter((m)=>!isComparableCurrency(m.currency));
  const knownTryOutflows=tryWinOutflow
    .filter((m)=>m.direction==="outflow" && m.amount!=null)
    .map((m)=>m.amount as number);
  const winMissingCount=winItems.filter((m)=>m.amount==null).length;
  const tryMissingCount=tryWinOutflow.filter((m)=>m.amount==null).length;
  const allTryWindowUnknown=tryWinOutflow.length>0 && knownTryOutflows.length===0 && tryMissingCount>0;
  const allWindowUnknown=tryWinOutflow.length===0 && winOutflow.length>0 && winOutflow.every((m)=>m.amount==null);
  const maturityValue=
    allTryWindowUnknown || allWindowUnknown
      ? null
      : sumMoney(knownTryOutflows);
  const maturityForeignBuckets=buildForeignBuckets(
    foreignWinOutflow.map((m)=>({currency:m.currency,amount:m.direction==="outflow"?m.amount:null})),
  );
  out.push({
    metricKey:"maturity_outflow",
    dimensionKey:`${w.days}d`,
    valueNumeric:maturityValue,
    unknownCount:winMissingCount,
    confidence,
    meta:{
      foreignCurrencyCount:foreignWinOutflow.length,
      foreignBuckets:maturityForeignBuckets,
    },
  });
}
for(const row of payments.rows)out.push({metricKey:"payment_status",dimensionKey:row.status,valueNumeric:moneyOrNull(row.amount),unknownCount:intOrNull(row.unknown)??0,confidence,meta:{foreignCurrencyCount:intOrNull(row.foreign)??0}});for(const row of tasks.rows)out.push({metricKey:"task_status",dimensionKey:row.status,valueNumeric:Number(row.n),confidence});for(const row of reminders.rows)out.push({metricKey:"reminder_status",dimensionKey:row.status,valueNumeric:Number(row.n),confidence});return out}

export async function refreshMetricSnapshots(pool:Pool,actorId:string,date=istanbulDateISO()){return writeMetricSnapshots(pool,date,await collectMetricSnapshots(pool,date),actorId)}
// value_numeric holds whatever metric it belongs to — a TL total, a confidence score, or a
// margin ratio — so it decodes with rateOrNull (full precision), never rounded to TL scale.
export async function loadMetricHistory(pool:Pool,metricKey:string,days=90):Promise<MetricSnapshotRow[]>{const result=await pool.query(`select to_char(snapshot_date,'YYYY-MM-DD') snapshot_date,metric_key,dimension_key,value_numeric,value_text,unknown_count,confidence,to_char(source_cutoff at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') source_cutoff,meta from public.metric_snapshots where metric_key=$1 and snapshot_date>=current_date-$2::int order by snapshot_date,dimension_key`,[metricKey,days]);return result.rows.map(r=>({...r,value_numeric:rateOrNull(r.value_numeric)}))}

export async function loadMetricHistories(pool:Pool,metricKeys:readonly string[],days=90):Promise<MetricSnapshotRow[]>{if(metricKeys.length===0)return[];const result=await pool.query(`select to_char(snapshot_date,'YYYY-MM-DD') snapshot_date,metric_key,dimension_key,value_numeric,value_text,unknown_count,confidence,to_char(source_cutoff at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') source_cutoff,meta from public.metric_snapshots where metric_key = any($1::text[]) and snapshot_date>=current_date-$2::int order by snapshot_date desc,metric_key,dimension_key`,[metricKeys,days]);return result.rows.map(r=>({...r,value_numeric:rateOrNull(r.value_numeric)}))}
