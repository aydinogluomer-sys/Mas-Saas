import Link from "@/components/ui/app-link";
import { getCurrentUser } from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { getPool } from "@/lib/db";
import { moneyOrNull, sumMoney } from "@/lib/money";
import { resolveEffectiveRecurrence } from "@/lib/radar/engine";
import { istanbulDateISO } from "@/lib/time/istanbul";
import { fmtTL, Num, Panel } from "@/components/ui/panel";
import { PageHeader } from "@/components/ui/shell";
import { Badge } from "@/components/ui/badge";
import { ActionFeedback } from "@/components/ui/action-feedback";
import { SavedViewsBar } from "@/components/ui/saved-views-bar";
import { PaymentItemsTable, type PaymentItemRow } from "@/components/payments/payment-items-table";
import { parseFilters } from "@/lib/ui/filters";
import { listSavedViews } from "@/lib/ui/saved-views";
import { requireRouteAccess } from "@/lib/authz/route-guard";

export const dynamic = "force-dynamic";

export default async function PaymentItems({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const denied = await requireRouteAccess("/payments/items");
  if (denied) return denied;
  const sp = await searchParams;
  const currentFilters = parseFilters(sp);
  const pool = getPool();
  const user = await getCurrentUser();
  const todayISO = istanbulDateISO();
  const statusParam = (sp.status ?? "").trim().toLowerCase();
  const currencyParam = (sp.currency ?? "").trim().toUpperCase();
  const [{ rows }, savedViews] = await Promise.all([
    pool.query(
      `select p.id, p.name, p.recurrence_type, p.source_notes, p.due_day, p.default_amount,
              coalesce(p.currency, 'TRY') as currency,
              p.amount_confidence, p.status, p.flexibility_class,
              c.name as category, pr.name as provider, ow.name as owner,
              cc.name as cost_center,
              (p.source_row_id is not null) as from_source,
              exists (
                select 1
                  from public.payment_instances pi
                 where pi.payment_id = p.id
                   and pi.due_date < $1::date
                   and pi.status in ('unpaid','partial','planned','late')
                   and pi.cancelled_at is null
              ) as has_overdue_instance
         from public.payments p
         left join public.categories c on c.id=p.category_id
         left join public.parties pr on pr.id=p.provider_party_id
         left join public.parties ow on ow.id=p.owner_party_id
         left join public.cost_centers cc on cc.id=p.cost_center_id
        where p.status<>'archived'
        order by p.name`,
      [todayISO],
    ),
    listSavedViews(pool, "payments", user?.id ?? null).catch(() => []),
  ]);
  const overdueTemplateIds = new Set<string>(
    rows.filter((r) => Boolean(r.has_overdue_instance)).map((r) => String(r.id)),
  );
  const allData: PaymentItemRow[] = rows.map((p) => ({
    id: p.id,
    name: p.name,
    recurrence_type: resolveEffectiveRecurrence(p.recurrence_type, p.source_notes),
    due_day: p.due_day,
    default_amount: moneyOrNull(p.default_amount),
    currency: (p.currency as string | undefined) ?? "TRY",
    amount_confidence: p.amount_confidence,
    status: p.status,
    flexibility_class: p.flexibility_class,
    category: p.category,
    provider: p.provider,
    owner: p.owner,
    cost_center: p.cost_center ?? null,
    from_source: p.from_source,
  }));
  const qLower = currentFilters.q.trim().toLowerCase();
  const data = allData.filter((item) => {
    if (statusParam === "overdue" && !overdueTemplateIds.has(item.id)) return false;
    if (statusParam === "unknown" && item.default_amount != null) return false;
    if (
      (currencyParam === "TRY" || currencyParam === "USD" || currencyParam === "EUR" || currencyParam === "GBP") &&
      item.currency.toUpperCase() !== currencyParam
    ) {
      return false;
    }
    if (!qLower) return true;
    return (
      item.name.toLowerCase().includes(qLower) ||
      (item.provider ?? "").toLowerCase().includes(qLower) ||
      (item.category ?? "").toLowerCase().includes(qLower) ||
      (item.cost_center ?? "").toLowerCase().includes(qLower)
    );
  });
  const hasDrillFilter =
    statusParam === "overdue" ||
    statusParam === "unknown" ||
    currencyParam === "TRY" ||
    currencyParam === "USD" ||
    currencyParam === "EUR" ||
    currencyParam === "GBP";
  const knownFilteredTry = data
    .filter((d) => d.currency.toUpperCase() === (currencyParam || "TRY") && d.default_amount != null)
    .map((d) => d.default_amount as number);
  const canMutate = user ? can(user.role, "payments", "update") : false;
  return (
    <>
      <PageHeader
        title="Ödeme Kalemleri"
        subtitle="Düzenli ve tek seferlik ödeme tanımları"
        meta={<Badge tone="neutral" dot>{data.length} kalem</Badge>}
        action={<Link href="/payments/new" className="button-accent px-3 py-2">Ödeme ekle</Link>}
      />
      <ActionFeedback error={sp.error} />
      {hasDrillFilter && (
        <div
          role="status"
          data-testid="chart-drilldown-filter"
          className="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
          style={{
            borderColor: "color-mix(in srgb, var(--info) 38%, var(--line))",
            background: "color-mix(in srgb, var(--info) 8%, var(--surface-1))",
            color: "var(--text-1)",
          }}
        >
          <span>
            <b>Aktif grafik filtresi:</b>{" "}
            {statusParam ? `Durum: ${statusParam}` : ""}
            {statusParam && currencyParam ? " · " : ""}
            {currencyParam ? `Kur: ${currencyParam}` : ""} ({data.length} kalem
            {knownFilteredTry.length > 0 ? ` · Bilinen toplam: ${fmtTL(sumMoney(knownFilteredTry))} (${currencyParam || "TRY"})` : ""})
          </span>
          <Link href="/payments/items" className="font-semibold underline underline-offset-2" style={{ color: "var(--info)" }}>
            Tümünü göster ({allData.length} kalem)
          </Link>
        </div>
      )}
      <SavedViewsBar
        moduleKey="payments"
        basePath="/payments/items"
        views={savedViews}
        currentFilters={currentFilters}
        todayISO={todayISO}
        totalRows={data.length}
      />
      {sp.mapped != null && (
        <Panel title="Eşleme sonucu">
          <p className="text-sm"><Num>{sp.mapped}</Num> kalem aktarıldı · <Num>{sp.skipped}</Num> zaten eşliydi · <Num>{sp.excluded}</Num> inceleme nedeniyle hariç.</p>
        </Panel>
      )}
      <Panel title="Ödeme kalemleri">
        <PaymentItemsTable rows={data} canMutate={canMutate} />
      </Panel>
    </>
  );
}
