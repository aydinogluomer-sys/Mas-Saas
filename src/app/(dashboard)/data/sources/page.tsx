import Link from "@/components/ui/app-link";
import { Panel } from "@/components/ui/panel";
import { PageHeader } from "@/components/ui/shell";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import {
  buildCsvDownloadDataUri,
  loadFilteredSourceWorkbooks,
  sourceWorkbooksToCsv,
} from "@/lib/data-quality/filtered-exports";
import { getPool } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function SourcesPage({
  searchParams,
}: {
  searchParams?: Promise<{ q?: string }>;
}) {
  const denied = await requireRouteAccess("/data/sources");
  if (denied) return denied;
  const sp = (await searchParams) ?? {};
  const q = (sp.q ?? "").trim();
  const rows = await loadFilteredSourceWorkbooks(getPool(), { q });
  const csvHref = buildCsvDownloadDataUri(sourceWorkbooksToCsv(rows));

  return (
    <>
      <PageHeader
        title="Kaynak Gezgini"
        subtitle="Dosya, sekme, satır, hücre ve formül kanıtına erişim"
        action={
          <a
            href={csvHref}
            download="kaynak-gezgini.csv"
            data-no-nav-skeleton="true"
            className="button-ghost px-3 py-1.5 text-xs"
          >
            CSV
          </a>
        }
      />
      <Panel title={`${rows.length} çalışma kitabı`}>
        <form method="get" action="/data/sources" className="mb-3 flex flex-wrap gap-2 text-xs">
          <input
            name="q"
            defaultValue={q}
            placeholder="Çalışma kitabı veya not ara..."
            className="field-control min-w-52 flex-1 px-2.5 py-1.5"
          />
          <button type="submit" className="button-accent px-3 py-1.5 font-medium">
            Filtrele
          </button>
        </form>
        {rows.length === 0 ? (
          <p className="text-sm text-tone-3">Seçili kapsama uygun çalışma kitabı bulunamadı.</p>
        ) : (
          rows.map((w) => (
            <Link
              key={w.id}
              href={`/data/imports/${w.id}`}
              className="grid grid-cols-[1fr_auto_auto] gap-3 border-b border-line-faint py-2 text-sm"
            >
              <b>{w.original_filename}</b>
              <span>{w.sheet_count} sekme</span>
              <span>{w.imported_at} →</span>
            </Link>
          ))
        )}
      </Panel>
    </>
  );
}
