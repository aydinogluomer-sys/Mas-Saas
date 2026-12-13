import Link from "@/components/ui/app-link";
import { AuditTable, type AuditRow } from "@/components/system/audit-table";
import { PaginationBar, parsePageParam } from "@/components/ui/pagination-bar";
import { Panel } from "@/components/ui/panel";
import { PageHeader } from "@/components/ui/shell";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import {
  auditLogsToCsv,
  buildCsvDownloadDataUri,
  loadFilteredAuditLogs,
} from "@/lib/data-quality/filtered-exports";
import { getPool, withReadConnection } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function AuditPage({
  searchParams,
}: {
  searchParams?: Promise<{
    page?: string;
    entry?: string;
    entityTable?: string;
    action?: string;
    actor?: string;
  }>;
}) {
  const denied = await requireRouteAccess("/system/audit");
  if (denied) return denied;
  const sp = (await searchParams) ?? {};
  const { page, limit, offset } = parsePageParam(sp.page, 50);

  const entryFilter = (sp.entry ?? "").trim();
  const entityFilter = (sp.entityTable ?? "").trim();
  const actionFilter = (sp.action ?? "").trim();
  const actorFilter = (sp.actor ?? "").trim();

  const { rows: filteredRows, totalCount, distinctTables } = await withReadConnection(
    getPool(),
    async (db) =>
      loadFilteredAuditLogs(db, {
        entry: entryFilter,
        entityTable: entityFilter,
        action: actionFilter,
        actor: actorFilter,
        limit,
        offset,
      }),
  );

  // Preserve G02 BLANK != ZERO (`null -> ""`) so both server CSV and DataTable CSV/XLSX export
  // emit empty cells for null before/after payloads while `jsonCell` displays `—` visually.
  const tableRows: AuditRow[] = filteredRows.map((r) => ({
    id: r.id,
    actor: r.actor,
    action: r.action,
    entity: r.entityLabel,
    created_at: r.createdAt,
    before: r.beforeJson ?? "",
    after: r.afterJson ?? "",
  }));

  const csvHref = buildCsvDownloadDataUri(auditLogsToCsv(filteredRows));
  const hasActiveFilter = Boolean(entryFilter || entityFilter || actionFilter || actorFilter);
  const extraParams: Record<string, string> = {};
  if (entryFilter) extraParams.entry = entryFilter;
  if (entityFilter) extraParams.entityTable = entityFilter;
  if (actionFilter) extraParams.action = actionFilter;
  if (actorFilter) extraParams.actor = actorFilter;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Denetim Kayıtları (Değiştirilemez Soykütük)"
        subtitle="Kim yaptı (actor), hangi tabloda, ne zaman — tüm finansal ve sistemsel mutasyonların önce/sonra kanıt izi"
        action={
          <a
            href={csvHref}
            download="denetim-kayitlari.csv"
            data-no-nav-skeleton="true"
            className="button-ghost px-3 py-1.5 text-xs"
          >
            CSV
          </a>
        }
      />
      <Panel title={`Denetim Kayıtları (${totalCount} eşleşen kayıt)`}>
        <form method="get" className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-5">
          {entryFilter ? <input type="hidden" name="entry" value={entryFilter} /> : null}
          <select
            name="entityTable"
            defaultValue={entityFilter}
            className="field-control px-2.5 py-1.5 text-xs"
          >
            <option value="">Tüm Tablolar ({distinctTables.length})</option>
            {distinctTables.map((tbl) => (
              <option key={tbl} value={tbl}>
                {tbl}
              </option>
            ))}
          </select>
          <input
            name="action"
            defaultValue={actionFilter}
            placeholder="İşlem filtresi (ör. mark_paid, create_)"
            className="field-control px-2.5 py-1.5 font-mono text-xs"
          />
          <input
            name="actor"
            defaultValue={actorFilter}
            placeholder="Kim yaptı (kullanıcı adı veya ad)"
            className="field-control px-2.5 py-1.5 text-xs"
          />
          <button type="submit" className="button-accent px-3 py-1.5 text-xs font-medium">
            Filtrele
          </button>
          {hasActiveFilter ? (
            <Link href="/system/audit" className="button-ghost px-3 py-1.5 text-center text-xs">
              Filtreyi Temizle
            </Link>
          ) : null}
        </form>

        <AuditTable rows={tableRows} />
        <PaginationBar
          basePath="/system/audit"
          page={page}
          pageSize={limit}
          totalCount={totalCount}
          params={extraParams}
        />
      </Panel>
    </div>
  );
}
