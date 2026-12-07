import Link from "@/components/ui/app-link";
import { getPool } from "@/lib/db";
import { istanbulDateISO } from "@/lib/reports/rules";
import { computeInstanceScheduleForMonth, loadThresholds } from "@/lib/radar/engine";
import { addMonths, overdueOpen, toRiskInput } from "@/lib/radar/queries";
import { isValidPaymentUuid, loadCalendarMonthInstances } from "@/lib/payments/engine";
import { dayFlags, daysInMonth } from "@/lib/radar/rules";
import { decimal, moneyOrNull, round2 } from "@/lib/money";
import { formatMoney } from "@/lib/money-format";
import { formatChartValue, type ChartModel } from "@/lib/analytics/chart";
import { getTurkishHoliday } from "@/lib/calendar/tr-holidays";
import { generateTrStatutoryObligations, type TrStatutoryObligation } from "@/lib/calendar/tr-tax-calendar";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { TableShell } from "@/components/ui/shell";
import { InstanceRowView } from "@/components/radar/instance-row";
import { requireSession } from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { ActionFeedback } from "@/components/ui/action-feedback";
import { requireRouteAccess } from "@/lib/authz/route-guard";

export const dynamic = "force-dynamic";

const AY = ["Ocak","Şubat","Mart","Nisan","Mayıs","Haziran","Temmuz","Ağustos","Eylül","Ekim","Kasım","Aralık"];
const GUN = ["Pzt","Sal","Çar","Per","Cum","Cmt","Paz"];

interface UnifiedCalendarObligation {
  sourceKind: "invoice" | "check" | "loan_installment" | "promise_to_pay";
  sourceId: string;
  eventDate: string;
  label: string;
  counterpartyName: string | null;
  amountSigned: number;
  currency: string;
  status: string;
}

const SOURCE_KIND_LABEL: Record<UnifiedCalendarObligation["sourceKind"], string> = {
  invoice: "Fatura",
  check: "Çek/Senet",
  loan_installment: "Kredi Taksiti",
  promise_to_pay: "Tahsilat Sözü",
};

const SOURCE_KIND_HREF: Record<UnifiedCalendarObligation["sourceKind"], string> = {
  invoice: "/invoices",
  check: "/checks",
  loan_installment: "/loans",
  promise_to_pay: "/collections",
};

export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<{
    ym?: string;
    month?: string;
    from?: string;
    day?: string;
    date?: string;
    currency?: string;
    status?: string;
    instance?: string;
    age?: string;
    error?: string;
  }>;
}) {
  const denied = await requireRouteAccess("/payments/calendar");
  if (denied) return denied;
  const session = await requireSession();
  const sp = await searchParams;
  const today = istanbulDateISO();
  const pool = getPool();
  const instanceDate = sp.instance && isValidPaymentUuid(sp.instance)
    ? (await pool.query<{due_date:string}>("select to_char(due_date,'YYYY-MM-DD') due_date from public.payment_instances where id=$1::uuid", [sp.instance.trim()])).rows[0]?.due_date
    : null;
  const isSingleDateFilter = /^\d{4}-\d{2}-\d{2}$/.test(sp.date ?? "");
  const isWeekFromFilter = !isSingleDateFilter && /^\d{4}-\d{2}-\d{2}$/.test(sp.from ?? "");
  const isMonthDrilldown = !isSingleDateFilter && !isWeekFromFilter && /^\d{4}-\d{2}$/.test(sp.month ?? "");
  const explicitDate = isSingleDateFilter
    ? sp.date
    : isWeekFromFilter
      ? sp.from
      : instanceDate;
  const requestedYm =
    /^\d{4}-\d{2}$/.test(sp.ym ?? "")
      ? sp.ym!
      : /^\d{4}-\d{2}$/.test(sp.month ?? "")
        ? sp.month!
        : explicitDate?.slice(0, 7) ?? today.slice(0, 7);
  const ym = requestedYm;
  const monthStart = ym + "-01";
  const selDay =
    sp.day && /^\d{1,2}$/.test(sp.day)
      ? Number(sp.day)
      : isSingleDateFilter && sp.date
        ? Number(sp.date.slice(8))
        : instanceDate
          ? Number(instanceDate.slice(8))
          : null;

  const [y, m] = ym.split("-").map(Number);
  const dim = daysInMonth(y, m);
  const monthEnd = `${ym}-${String(dim).padStart(2, "0")}`;

  const rawCurrency = (sp.currency ?? "").trim().toUpperCase();
  const drillCurrency: NonNullable<ChartModel["currencyCode"]> | null =
    rawCurrency === "CONSOLIDATED" ||
    rawCurrency === "TRY" ||
    rawCurrency === "USD" ||
    rawCurrency === "EUR" ||
    rawCurrency === "GBP"
      ? rawCurrency
      : null;
  const rawStatus = (sp.status ?? "").trim().toLowerCase();
  const drillStatus: "overdue" | "partial" | "planned" | null =
    rawStatus === "overdue" || rawStatus === "partial" || rawStatus === "planned" ? rawStatus : null;

  const hasChartDrilldown =
    isSingleDateFilter || isWeekFromFilter || isMonthDrilldown || drillCurrency != null || drillStatus != null;
  const addIsoDays = (iso: string, delta: number) =>
    new Date(Date.parse(`${iso}T00:00:00Z`) + delta * 86_400_000).toISOString().slice(0, 10);
  const drillStart = isSingleDateFilter
    ? sp.date!
    : isWeekFromFilter
      ? sp.from!
      : monthStart;
  const drillEnd = isSingleDateFilter
    ? sp.date!
    : isWeekFromFilter
      ? addIsoDays(sp.from!, 6)
      : monthEnd;

  // Faz 3 + M-14 + F3.1: GET render salt-okunurdur; takvim gerçek vade tarihine (due_date) göre 3-yüzey paritesiyle yüklenir.
  const [rows, t, unifiedRes, cashAccountsRes] = await Promise.all([
    loadCalendarMonthInstances(pool, monthStart, monthEnd),
    loadThresholds(pool),
    pool
      .query<{
        source_kind: UnifiedCalendarObligation["sourceKind"];
        source_id: string;
        event_date: string;
        label: string;
        counterparty_name: string | null;
        amount_signed: string;
        currency: string;
        status: string;
      }>(
        `select source_kind,
                source_id::text as source_id,
                to_char(event_date, 'YYYY-MM-DD') as event_date,
                label,
                counterparty_name,
                amount_signed::text as amount_signed,
                coalesce(currency, 'TRY') as currency,
                status
           from public.financial_calendar
          where event_date >= $1::date
            and event_date <= $2::date
            and source_kind in ('invoice', 'check', 'loan_installment', 'promise_to_pay')
          order by event_date asc, abs(amount_signed) desc`,
        [monthStart, monthEnd],
      )
      .catch(() => ({ rows: [] })),
    pool
      .query<{ id: string; name: string; currency: string }>(
        `select id::text as id, name, coalesce(currency, 'TRY') as currency
           from public.cash_accounts
          where is_active = true
          order by name`,
      )
      .catch(() => ({ rows: [] })),
  ]);

  const unifiedRows: UnifiedCalendarObligation[] = unifiedRes.rows.map((u) => ({
    sourceKind: u.source_kind,
    sourceId: u.source_id,
    eventDate: u.event_date,
    label: u.label,
    counterpartyName: u.counterparty_name,
    amountSigned: moneyOrNull(u.amount_signed) ?? 0,
    currency: u.currency,
    status: u.status,
  }));

  const firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
  const byDay = new Map<number, typeof rows>();
  for (const r of rows) {
    const d = Number(r.due_date.slice(8));
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(r);
  }
  const unifiedByDay = new Map<number, UnifiedCalendarObligation[]>();
  for (const u of unifiedRows) {
    const d = Number(u.eventDate.slice(8));
    if (!unifiedByDay.has(d)) unifiedByDay.set(d, []);
    unifiedByDay.get(d)!.push(u);
  }
  const taxObligations = generateTrStatutoryObligations(monthStart, monthEnd);
  const taxByDay = new Map<number, TrStatutoryObligation[]>();
  for (const ob of taxObligations) {
    if (ob.effectiveDueDate.startsWith(ym)) {
      const d = Number(ob.effectiveDueDate.slice(8));
      if (!taxByDay.has(d)) taxByDay.set(d, []);
      taxByDay.get(d)!.push(ob);
    }
  }
  const holidayByDay = new Map<number, NonNullable<ReturnType<typeof getTurkishHoliday>>>();
  for (let d = 1; d <= dim; d++) {
    const iso = `${ym}-${String(d).padStart(2, "0")}`;
    const h = getTurkishHoliday(iso);
    if (h) holidayByDay.set(d, h);
  }
  const kFmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(".0", "") + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));
  const cells: Array<number | null> = [...Array(firstDow).fill(null), ...Array.from({ length: dim }, (_, i) => i + 1)];
  const canMutate = can(session.role, "payment_instances", "update");
  const nav = (delta: number) => `/payments/calendar?ym=${addMonths(monthStart, delta).slice(0, 7)}`;
  const isCurrent = ym === today.slice(0, 7);
  const todayD = Number(today.slice(8));

  interface DrilldownPaymentRow {
    id: string;
    name: string;
    dueDate: string;
    rawStatus: string;
    pressureStatus: "overdue" | "partial" | "planned";
    currency: string;
    remainingNative: number | null;
    convertedValue: number | null;
    isProjectedTemplate: boolean;
    excludedForeignReason: string | null;
  }

  const drilldownRows: DrilldownPaymentRow[] = [];
  let drilldownTotal: number | null = null;
  let drilldownMissingCount = 0;
  let drilldownExcludedForeignCount = 0;

  if (hasChartDrilldown) {
    const effectiveMode = drillCurrency ?? "TRY";
    const [openWindowRes, existingPairRes, templatesRes, fxRes] = await Promise.all([
      pool.query<{
        id: string;
        name: string;
        due_date: string;
        status: string;
        remaining: string | null;
        currency: string;
      }>(
        `select i.id::text as id,
                coalesce(p.name, 'Ödeme kalemi') as name,
                to_char(i.due_date, 'YYYY-MM-DD') as due_date,
                i.status,
                case when i.amount is null then null else greatest(i.amount - coalesce(i.paid_amount, 0), 0)::text end as remaining,
                upper(coalesce(i.currency, 'TRY')) as currency
           from public.payment_instances i
           left join public.payments p on p.id = i.payment_id
          where i.due_date >= $1::date
            and i.due_date <= $2::date
            and (i.due_date >= $3::date or i.status in ('unpaid','partial','planned','late'))
            and i.status in ('unpaid','partial','planned','late','unknown')
            and i.status <> 'cancelled'
            and i.cancelled_at is null
          order by i.due_date asc, i.amount desc nulls last, i.id asc`,
        [drillStart, drillEnd, today],
      ),
      pool.query<{ payment_id: string; instance_month: string }>(
        `select payment_id::text as payment_id,
                to_char(instance_month, 'YYYY-MM-DD') as instance_month
           from public.payment_instances
          where payment_id is not null
            and instance_month >= date_trunc('month', $1::date)::date
            and instance_month <= date_trunc('month', $2::date)::date`,
        [drillStart, drillEnd],
      ),
      pool.query<{
        id: string;
        name: string;
        due_day: number | null;
        due_date: string | null;
        created_iso: string | null;
        default_amount: string | null;
        currency: string;
        recurrence_type: string | null;
        source_notes: string | null;
      }>(
        `select id::text as id,
                name,
                due_day,
                to_char(due_date, 'YYYY-MM-DD') as due_date,
                to_char(created_at, 'YYYY-MM-DD') as created_iso,
                default_amount::text as default_amount,
                upper(coalesce(currency, 'TRY')) as currency,
                recurrence_type,
                source_notes
           from public.payments
          where status = 'active'
            and archived_at is null`,
      ),
      effectiveMode === "CONSOLIDATED"
        ? pool
            .query<{ base_currency: string; rate: string }>(
              `select distinct on (upper(base_currency))
                      upper(base_currency) as base_currency,
                      rate::text as rate
                 from public.fx_rate_snapshots
                where quote_currency = 'TRY'
                  and rate > 0
                order by upper(base_currency), rate_date desc, fetched_at desc`,
            )
            .catch(() => ({ rows: [] as Array<{ base_currency: string; rate: string }> }))
        : Promise.resolve({ rows: [] as Array<{ base_currency: string; rate: string }> }),
    ]);

    const fxMap: Record<string, number> = {};
    for (const r of fxRes.rows) {
      const parsed = moneyOrNull(r.rate);
      if (parsed != null && parsed > 0) fxMap[r.base_currency] = parsed;
    }

    const existingSet = new Set(existingPairRes.rows.map((r) => `${r.payment_id}:${r.instance_month}`));
    interface RawCandidate {
      id: string;
      name: string;
      dueDate: string;
      rawStatus: string;
      remaining: number | null;
      currency: string;
      isProjectedTemplate: boolean;
    }
    const candidates: RawCandidate[] = openWindowRes.rows.map((r) => ({
      id: r.id,
      name: r.name,
      dueDate: r.due_date,
      rawStatus: r.status,
      remaining: moneyOrNull(r.remaining),
      currency: r.currency,
      isProjectedTemplate: false,
    }));

    const startM = `${drillStart.slice(0, 7)}-01`;
    const endM = `${drillEnd.slice(0, 7)}-01`;
    for (let curM = startM, guard = 0; curM <= endM && guard < 36; curM = addMonths(curM, 1), guard++) {
      for (const tpl of templatesRes.rows) {
        if (existingSet.has(`${tpl.id}:${curM}`)) continue;
        const sched = computeInstanceScheduleForMonth(tpl, curM);
        if (!sched) continue;
        if (sched.dueDate < today || sched.dueDate < drillStart || sched.dueDate > drillEnd) continue;
        candidates.push({
          id: `proj:${tpl.id}:${sched.dueDate}`,
          name: tpl.name,
          dueDate: sched.dueDate,
          rawStatus: "planned",
          remaining: sched.amount,
          currency: tpl.currency,
          isProjectedTemplate: true,
        });
      }
    }

    let runningDec = decimal(0);
    let knownCount = 0;
    for (const cand of candidates) {
      if (
        (effectiveMode === "USD" || effectiveMode === "EUR" || effectiveMode === "GBP") &&
        cand.currency !== effectiveMode
      ) {
        continue;
      }
      const pStatus: "overdue" | "partial" | "planned" =
        cand.dueDate < today ? "overdue" : cand.rawStatus === "partial" ? "partial" : "planned";
      if (drillStatus && pStatus !== drillStatus) continue;

      let mult: ReturnType<typeof decimal> | null = null;
      if (effectiveMode === "CONSOLIDATED") {
        if (cand.currency === "TRY") mult = decimal(1);
        else if (fxMap[cand.currency]) mult = decimal(fxMap[cand.currency]);
      } else if (cand.currency === effectiveMode) {
        mult = decimal(1);
      }

      if (mult == null) {
        drilldownExcludedForeignCount += 1;
        if (cand.remaining == null) drilldownMissingCount += 1;
        drilldownRows.push({
          id: cand.id,
          name: cand.name,
          dueDate: cand.dueDate,
          rawStatus: cand.rawStatus,
          pressureStatus: pStatus,
          currency: cand.currency,
          remainingNative: cand.remaining,
          convertedValue: null,
          isProjectedTemplate: cand.isProjectedTemplate,
          excludedForeignReason:
            effectiveMode === "CONSOLIDATED"
              ? `${cand.currency} TCMB kuru eksik (1:1 toplanmaz)`
              : `${cand.currency} ayrı döviz kovası (1:1 ${effectiveMode} toplamına girmez)`,
        });
        continue;
      }

      if (cand.remaining == null) {
        drilldownMissingCount += 1;
        drilldownRows.push({
          id: cand.id,
          name: cand.name,
          dueDate: cand.dueDate,
          rawStatus: cand.rawStatus,
          pressureStatus: pStatus,
          currency: cand.currency,
          remainingNative: null,
          convertedValue: null,
          isProjectedTemplate: cand.isProjectedTemplate,
          excludedForeignReason: null,
        });
      } else {
        knownCount += 1;
        const convDec = decimal(cand.remaining).times(mult);
        runningDec = runningDec.plus(convDec);
        drilldownRows.push({
          id: cand.id,
          name: cand.name,
          dueDate: cand.dueDate,
          rawStatus: cand.rawStatus,
          pressureStatus: pStatus,
          currency: cand.currency,
          remainingNative: cand.remaining,
          convertedValue: round2(convDec),
          isProjectedTemplate: cand.isProjectedTemplate,
          excludedForeignReason: null,
        });
      }
    }
    drilldownTotal = knownCount > 0 ? round2(runningDec) : drilldownMissingCount > 0 ? null : 0;
  }

  return (
    <>
      {/* Reddedilen mutasyonlar buraya `?error=` ile döner (payments/actions.ts → backTo). */}
      <ActionFeedback error={sp.error} />
      {hasChartDrilldown && (
        <Panel
          title="GRAFİK DRILL-DOWN · FİLTRELİ ÖDEME TABLOSU"
          subtitle={`Aralık: ${drillStart}${drillEnd !== drillStart ? ` → ${drillEnd}` : ""} · Para birimi: ${drillCurrency ?? "TRY"} · Durum: ${drillStatus ?? "Tüm açık vadeler"}`}
          right={
            <Link href="/payments/calendar" className="button-ghost px-2.5 py-1 text-xs">
              Tümünü göster
            </Link>
          }
        >
          <div
            role="status"
            data-testid="chart-drilldown-filter"
            className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
            style={{
              borderColor: "color-mix(in srgb, var(--info) 38%, var(--line))",
              background: "color-mix(in srgb, var(--info) 8%, var(--surface-1))",
              color: "var(--text-1)",
            }}
          >
            <span>
              <b>Aktif grafik filtresi:</b>{" "}
              <span className="font-mono">
                {drillStart === drillEnd ? drillStart : `${drillStart}..${drillEnd}`}
              </span>
              {drillCurrency ? ` · Kur: ${drillCurrency}` : ""}
              {drillStatus ? ` · Durum: ${drillStatus}` : ""} ({drilldownRows.length} kayıt)
            </span>
            <Link href="/payments/calendar" className="font-semibold underline underline-offset-2" style={{ color: "var(--info)" }}>
              Tümünü göster
            </Link>
          </div>

          <TableShell>
            <table className="w-full text-xs" data-testid="drilldown-filtered-table">
              <thead>
                <tr>
                  <th>Vade Tarihi</th>
                  <th>Ödeme Kalemi</th>
                  <th>Durum</th>
                  <th>Döviz</th>
                  <th className="text-right">Orijinal Kalan</th>
                  <th className="text-right">Grafik Mutabakat Tutarı ({drillCurrency ?? "TRY"})</th>
                </tr>
              </thead>
              <tbody>
                {drilldownRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-3 text-center text-tone-3">
                      Seçilen grafik filtresinde açık ödeme kalemi bulunmuyor (0 TL).
                    </td>
                  </tr>
                ) : (
                  drilldownRows.map((dr) => (
                    <tr key={dr.id}>
                      <td className="font-mono">{dr.dueDate}</td>
                      <td>
                        <span className="font-medium">{dr.name}</span>
                        {dr.isProjectedTemplate && (
                          <span className="ml-1.5 font-mono text-[10px] text-tone-3">(Şablon proj.)</span>
                        )}
                      </td>
                      <td>
                        <Badge
                          tone={
                            dr.pressureStatus === "overdue"
                              ? "red"
                              : dr.pressureStatus === "partial"
                                ? "amber"
                                : "blue"
                          }
                        >
                          {dr.pressureStatus === "overdue"
                            ? "Gecikmiş"
                            : dr.pressureStatus === "partial"
                              ? "Kısmi"
                              : "Planlı"}
                        </Badge>
                      </td>
                      <td className="font-mono">{dr.currency}</td>
                      <td className="text-right font-mono tabular-nums">
                        {dr.remainingNative == null ? "TUTAR EKSİK" : formatMoney(dr.remainingNative, dr.currency)}
                      </td>
                      <td className="text-right font-mono font-semibold tabular-nums">
                        {dr.excludedForeignReason ? (
                          <span className="text-warn">{dr.excludedForeignReason}</span>
                        ) : (
                          formatChartValue(dr.convertedValue, "currency", drillCurrency ?? "TRY")
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              <tfoot data-testid="drilldown-filtered-total">
                <tr className="border-t font-semibold" style={{ borderColor: "var(--line-strong)" }}>
                  <th scope="row" colSpan={5} className="py-2 text-left">
                    Filtreli Tablo Toplamı ({drilldownRows.length} kayıt
                    {drilldownMissingCount > 0 ? ` · ${drilldownMissingCount} TUTAR EKSİK sıfır sayılmadı` : ""}
                    {drilldownExcludedForeignCount > 0 ? ` · ${drilldownExcludedForeignCount} döviz 1:1 katılmadı` : ""})
                  </th>
                  <td className="py-2 text-right font-mono tabular-nums" data-drilldown-numeric={drilldownTotal ?? ""}>
                    {formatChartValue(drilldownTotal, "currency", drillCurrency ?? "TRY")}
                  </td>
                </tr>
              </tfoot>
            </table>
          </TableShell>
        </Panel>
      )}
      <Panel title="ÖDEME TAKVİMİ"
        right={
          <span className="flex flex-wrap items-center justify-end gap-1">
            <Link href={nav(-12)} className="border border-line-strong px-2 py-1 font-mono text-xs" aria-label="Bir yıl geri">−1y</Link>
            <Link href={nav(-1)} className="border border-line-strong px-2 py-1 font-mono text-xs">‹</Link>
            <span className="px-2 font-mono text-xs uppercase tracking-wider">{AY[m - 1]} {y}</span>
            <Link href={nav(1)} className="border border-line-strong px-2 py-1 font-mono text-xs">›</Link>
            <Link href={nav(12)} className="border border-line-strong px-2 py-1 font-mono text-xs" aria-label="Bir yıl ileri">+1y</Link>
          </span>
        }>
        <form action="/payments/calendar" className="mb-3 flex flex-wrap items-end gap-2">
          <label className="text-[10px] uppercase tracking-wider text-tone-3">Ay ve yıl<input type="month" name="ym" defaultValue={ym} className="field-control mt-1 block p-2" /></label>
          <button className="button-accent px-3 py-2">Aya git</button>
          <Link href="/payments/calendar" className="button-ghost px-3 py-2">Bugün</Link>
          <Link href="/payments/new" className="button-ghost px-3 py-2">Ödeme ekle</Link>
        </form>
        <div className="grid grid-cols-7 gap-1">
          {GUN.map((g) => (
            <div key={g} className="py-0.5 text-center font-mono text-[9px] uppercase text-tone-4">{g}</div>
          ))}
          {cells.map((d, i) => {
            if (d == null) return <div key={`e${i}`} />;
            const list = byDay.get(d) ?? [];
            const unified = unifiedByDay.get(d) ?? [];
            const taxes = taxByDay.get(d) ?? [];
            const holiday = holidayByDay.get(d);
            const f = dayFlags(list.map(toRiskInput), t);
            const allPaid = list.length > 0 && list.every((x) => x.status === "paid") && unified.length === 0;
            const border = allPaid
              ? "border-pos"
              : f.critical
                ? "border-neg"
                : f.cluster || f.large || taxes.length > 0
                  ? "border-warn"
                  : list.length || unified.length
                    ? "border-info"
                    : "border-line-faint";
            const isToday = isCurrent && d === todayD;
            return (
              <Link key={d} href={`/payments/calendar?ym=${ym}&day=${d}`}
                title={holiday ? `${holiday.name}${holiday.halfDay ? " (Yarım gün)" : ""}` : undefined}
                className={`min-h-14 border ${border} ${isToday ? "bg-surface-3" : "bg-surface-0"} p-1 hover:bg-surface-2`}>
                <div className="flex items-center justify-between gap-1">
                  <span className={`font-mono text-[11px] ${isToday ? "font-bold text-tone-1" : "text-tone-3"}`}>{d}</span>
                  {holiday && <span className="font-mono text-[8px] uppercase text-warn">{holiday.halfDay ? "Arife" : "Tatil"}</span>}
                </div>
                {list.length > 0 && (
                  <>
                    <div className={`font-mono text-[10px] ${allPaid ? "text-pos" : "text-tone-2"}`}>{list.length}×</div>
                    {f.knownSum > 0 && <div className="font-mono text-[9px] text-tone-3">{kFmt(f.knownSum)}</div>}
                    {f.foreignCount > 0 && <div className="font-mono text-[9px] text-warn">{f.foreignCount} TRY-dışı</div>}
                  </>
                )}
                {unified.length > 0 && (
                  <div className="font-mono text-[8px] text-info">+{unified.length} belge</div>
                )}
                {taxes.length > 0 && (
                  <div className="mt-0.5 truncate font-mono text-[8px] uppercase text-info">
                    {taxes.map((tx) => tx.code.replace("_", "-")).join(", ")}
                  </div>
                )}
              </Link>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap gap-3 text-[10px] text-tone-3">
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 border border-neg" /> kritik</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 border border-warn" /> yığılma / büyük / vergi-SGK günü</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 border border-info" /> ödeme / belge var</span>
          <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 border border-pos" /> tamamı ödendi</span>
        </div>
      </Panel>

      {selDay != null && (
        <Panel title={`${selDay} ${AY[m - 1].toUpperCase()} — ${(byDay.get(selDay) ?? []).length} ÖDEME${(unifiedByDay.get(selDay) ?? []).length ? ` · ${(unifiedByDay.get(selDay) ?? []).length} BELGE` : ""}${(taxByDay.get(selDay) ?? []).length ? ` · ${(taxByDay.get(selDay) ?? []).length} YASAL YÜKÜMLÜLÜK` : ""}`}
          right={<Link href={`/payments/calendar?ym=${ym}`} className="font-mono text-[10px] uppercase text-tone-2 underline underline-offset-2">kapat</Link>}>
          {holidayByDay.get(selDay) && (
            <div className="mb-2 border border-warn p-2 text-xs text-warn">
              Resmî tatil: <strong>{holidayByDay.get(selDay)!.name}</strong>
              {holidayByDay.get(selDay)!.halfDay ? " (Yarım gün — VUK Md. 18 kapsamında tam iş günü sayılır)" : " — VUK Md. 18 uyarınca yasal vadeler takip eden ilk iş gününe devreder."}
            </div>
          )}
          {(taxByDay.get(selDay) ?? []).length > 0 && (
            <div className="mb-2 space-y-1">
              {(taxByDay.get(selDay) ?? []).map((tx) => (
                <div key={tx.id} className="flex flex-wrap items-center justify-between gap-2 border border-line-faint bg-surface-2 px-2.5 py-1.5 text-xs">
                  <span><Badge tone="blue">{tx.authority}</Badge> <strong className="ml-1">{tx.label}</strong></span>
                  <span className="font-mono text-[11px] text-tone-3">
                    Son gün: {tx.effectiveDueDate}
                    {tx.shiftedFrom ? ` (nominal ${tx.shiftedFrom} → ${tx.shiftReason})` : ""}
                  </span>
                </div>
              ))}
            </div>
          )}
          {(byDay.get(selDay) ?? []).length === 0
            ? <p className="text-sm text-tone-3">Bu güne kayıtlı düzenli şirket ödemesi yok.</p>
            : (byDay.get(selDay) ?? []).map((r) => (
                <InstanceRowView
                  canMutate={canMutate}
                  accounts={cashAccountsRes.rows}
                  key={r.id}
                  r={r}
                  backTo={`/payments/calendar?ym=${ym}&day=${selDay}`}
                />
              ))}
          {(unifiedByDay.get(selDay) ?? []).length > 0 && (
            <div className="mt-3 space-y-1 border-t border-line-faint pt-2">
              <div className="font-mono text-[10px] uppercase tracking-wider text-tone-3">
                Aynı Gündeki Açık Fatura / Çek / Kredi / Sözler
              </div>
              {(unifiedByDay.get(selDay) ?? []).map((u) => (
                <div
                  key={`${u.sourceKind}:${u.sourceId}`}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-line-faint py-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={u.amountSigned < 0 ? "amber" : "green"}>{SOURCE_KIND_LABEL[u.sourceKind]}</Badge>
                    <Link href={SOURCE_KIND_HREF[u.sourceKind]} className="underline underline-offset-2">
                      {u.label}
                    </Link>
                    {u.counterpartyName && <span className="text-tone-3">· {u.counterpartyName}</span>}
                  </div>
                  <span className={`font-mono tabular-nums ${u.amountSigned < 0 ? "text-neg" : "text-pos"}`}>
                    {u.amountSigned < 0 ? "−" : "+"}
                    {formatMoney(Math.abs(u.amountSigned), u.currency)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      {unifiedRows.length > 0 && (
        <Panel
          title="BİRLEŞİK FİNANSAL TAKVİM KALEMLERİ (FATURA · ÇEK · KREDİ · TAHSİLAT SÖZÜ)"
          subtitle="Çift sayım korumalı açık belgeler — her kalem kendi para biriminde gösterilir"
          right={<Badge tone="blue">{unifiedRows.length} açık belge</Badge>}
        >
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
                  <th className="py-1">Tarih</th>
                  <th>Tür</th>
                  <th>Belge / Açıklama</th>
                  <th>Karşı Taraf</th>
                  <th>Döviz</th>
                  <th className="text-right">Açık Tutar</th>
                </tr>
              </thead>
              <tbody>
                {unifiedRows.slice(0, 30).map((u) => (
                  <tr key={`${u.sourceKind}:${u.sourceId}`} className="border-t border-line-faint">
                    <td className="py-1.5 font-mono">{u.eventDate}</td>
                    <td>
                      <Badge tone={u.amountSigned < 0 ? "amber" : "green"}>
                        {SOURCE_KIND_LABEL[u.sourceKind]}
                      </Badge>
                    </td>
                    <td>
                      <Link href={SOURCE_KIND_HREF[u.sourceKind]} className="underline underline-offset-2">
                        {u.label}
                      </Link>
                    </td>
                    <td className="text-tone-3">{u.counterpartyName ?? "—"}</td>
                    <td className="font-mono">{u.currency}</td>
                    <td className={`text-right font-mono tabular-nums ${u.amountSigned < 0 ? "text-neg" : "text-pos"}`}>
                      {u.amountSigned < 0 ? "−" : "+"}
                      {formatMoney(Math.abs(u.amountSigned), u.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        </Panel>
      )}

      <Panel
        title="RESMİ VERGİ / SGK TAKVİMİ VE VUK MD. 18 TATİL KAYDIRMALARI"
        subtitle={`${AY[m - 1]} ${y} dönemindeki yasal GİB / SGK beyan ve ödeme son günleri (hafta sonu ve 2429 sayılı Kanun resmi tatillerinde VUK Md. 18 uyarınca ilk iş gününe kaydırılır)`}
        right={<Badge tone="neutral">{taxObligations.length} yükümlülük</Badge>}
      >
        <TableShell>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
                <th className="py-1">Kurum</th>
                <th>Kod</th>
                <th>Yükümlülük</th>
                <th>Vergi Dönemi</th>
                <th>Nominal Vade</th>
                <th>VUK Md. 18 Son Gün</th>
                <th>Kaydırma Nedeni</th>
              </tr>
            </thead>
            <tbody>
              {taxObligations.map((ob) => (
                <tr key={ob.id} className="border-t border-line-faint">
                  <td className="py-1.5"><Badge tone={ob.authority === "GIB" ? "blue" : "amber"}>{ob.authority}</Badge></td>
                  <td className="font-mono">{ob.code}</td>
                  <td>{ob.label}</td>
                  <td className="font-mono text-tone-3">{ob.taxPeriod}</td>
                  <td className="font-mono text-tone-3">{ob.statutoryNominalDate}</td>
                  <td className="font-mono font-semibold">{ob.effectiveDueDate}</td>
                  <td className="text-tone-3">{ob.shiftReason ?? "Tam iş günü (kaydırma yok)"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableShell>
      </Panel>
      {sp.age && <AgeingDetail age={sp.age} today={today} rows={await overdueOpen(pool, today)} canMutate={canMutate} />}
    </>
  );
}

function AgeingDetail({age,today,rows,canMutate}:{age:string;today:string;rows:Awaited<ReturnType<typeof overdueOpen>>;canMutate:boolean}) {
  const bounds:Record<string,[number,number,string]>={"1-30":[1,30,"1–30 gün gecikmiş"],"31-90":[31,90,"31–90 gün gecikmiş"],"91+":[91,Infinity,"91+ gün gecikmiş"]};
  const selected=bounds[age]; if(!selected)return null;
  const filtered=rows.filter((row)=>{const days=Math.floor((Date.parse(today)-Date.parse(row.due_date))/86400000);return days>=selected[0]&&days<=selected[1]});
  return <Panel title={selected[2]} right={<Link href="/payments" className="button-ghost px-2 py-1">Özete dön</Link>}>{filtered.length===0?<p className="text-sm text-tone-3">Bu gecikme aralığında ödeme bulunmuyor.</p>:filtered.map((row)=><InstanceRowView canMutate={canMutate} key={row.id} r={row} backTo={`/payments/calendar?age=${encodeURIComponent(age)}`}/>)}</Panel>;
}
