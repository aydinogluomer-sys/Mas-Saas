import { ArchiveList } from "@/components/archive/archive-list";
import { Panel } from "@/components/ui/panel";
import { PageHeader } from "@/components/ui/shell";
import { archiveRecordsToCsv, listArchive, type ArchiveEntity } from "@/lib/archive/engine";
import { getRequestUser } from "@/lib/auth";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { buildCsvDownloadDataUri } from "@/lib/data-quality/filtered-exports";
import { getPool } from "@/lib/db";

export const dynamic = "force-dynamic";

const ALLOWED_TYPES: readonly ArchiveEntity[] = [
  "payments",
  "checks",
  "loans",
  "invoices",
  "credit_facilities",
  "parties",
  "cash_accounts",
  "documents",
  "scenario_runs",
  "external_assumptions",
  "action_items",
];

export default async function SystemArchive({
  searchParams,
}: {
  searchParams?: Promise<{ q?: string; type?: string }>;
}) {
  const denied = await requireRouteAccess("/system/archive");
  if (denied) return denied;
  const session = await getRequestUser();
  const canRestore = session?.role === "admin" || session?.role === "finance_manager";

  const sp = (await searchParams) ?? {};
  const selectedType = ALLOWED_TYPES.find((t) => t === sp.type);
  const query = (sp.q ?? "").trim();
  const rows = await listArchive(getPool(), selectedType, query);
  const csvHref = buildCsvDownloadDataUri(archiveRecordsToCsv(rows));

  return (
    <div className="space-y-4">
      <PageHeader
        title="Arşiv Merkezi"
        subtitle="Ödemeler, faturalar, çekler, krediler, kredi limitleri, cariler, banka/kasa hesapları, dokümanlar ve senaryolarda arşivlenen kayıtları arayın ve yetki kapısıyla geri yükleyin."
        action={
          <a
            href={csvHref}
            download="sistem-arsivi.csv"
            data-no-nav-skeleton="true"
            className="button-ghost px-3 py-1.5 text-xs"
          >
            CSV
          </a>
        }
      />
      <Panel title={`${rows.length} arşiv kaydı`}>
        <form className="mb-4 flex flex-wrap gap-2">
          <input
            name="q"
            defaultValue={query}
            placeholder="Kayıt ara (etiket, arşiv gerekçesi…)"
            className="field-control min-w-52 flex-1 p-2 text-xs"
          />
          <select
            name="type"
            defaultValue={selectedType ?? ""}
            className="field-control p-2 text-xs"
          >
            <option value="">Tüm varlık türleri (11 tablo)</option>
            <option value="payments">Ödemeler</option>
            <option value="invoices">Faturalar</option>
            <option value="checks">Çek / Senet</option>
            <option value="loans">Krediler</option>
            <option value="credit_facilities">Kredi Limitleri</option>
            <option value="parties">Cariler (Müşteri / Tedarikçi)</option>
            <option value="cash_accounts">Banka &amp; Kasa Hesapları</option>
            <option value="documents">Dokümanlar</option>
            <option value="scenario_runs">Senaryolar</option>
            <option value="external_assumptions">Dış Varsayımlar</option>
            <option value="action_items">Görevler</option>
          </select>
          <button className="button-accent px-3 py-2 text-xs font-medium">Filtrele</button>
        </form>
        <ArchiveList rows={rows} backTo="/system/archive" canRestore={canRestore} />
      </Panel>
    </div>
  );
}
