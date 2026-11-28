import Link from "@/components/ui/app-link";
import { notFound } from "next/navigation";
import { getRequestUser } from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { getPool } from "@/lib/db";
import { Badge, SEVERITY_TONE, STATUS_TONE } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { setReviewStatusAction } from "@/app/(dashboard)/data/imports/actions";
import { requireRouteAccess } from "@/lib/authz/route-guard";

export const dynamic = "force-dynamic";

const FILTERS = ["open", "accepted", "rejected", "resolved", "all"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface WorkbookHeaderRow {
  id: string;
  original_filename: string;
}

interface SuggestedMappingMeta {
  sheet?: string | null;
  row?: number | null;
  column?: string | null;
}

interface MappingReviewRow {
  id: string;
  issue_type: string;
  severity: string;
  message: string;
  status: string;
  sheet_name: string | null;
  sheet_id: string | null;
  row_index: number | null;
  suggested_mapping: SuggestedMappingMeta | null;
}

interface ReviewStatusCountRow {
  status: string;
  n: number;
}

export default async function ReviewsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workbookId: string }>;
  searchParams: Promise<{ status?: string }>;
}) {
  const denied = await requireRouteAccess("/data/imports/[workbookId]/reviews");
  if (denied) return denied;
  const { workbookId } = await params;
  if (!UUID_RE.test(workbookId)) notFound();
  const sp = await searchParams;
  const filter = FILTERS.includes(sp.status as (typeof FILTERS)[number])
    ? (sp.status as (typeof FILTERS)[number])
    : "open";

  const session = await getRequestUser();
  const canUpdate = session ? can(session.role, "mapping_reviews", "update") : false;

  const pool = getPool();
  const wb = await pool.query<WorkbookHeaderRow>(
    `select id, original_filename from public.source_workbooks where id=$1`,
    [workbookId],
  );
  if (wb.rowCount === 0) notFound();

  const reviews = await pool.query<MappingReviewRow>(
    `select m.id, m.issue_type, m.severity, m.message, m.status,
            s.sheet_name, s.id as sheet_id,
            r.row_index,
            m.suggested_mapping
     from public.mapping_reviews m
     left join public.source_sheets s on s.id = m.sheet_id
     left join public.import_rows r on r.id = m.import_row_id
     where m.workbook_id = $1 and ($2 = 'all' or m.status = $2)
     order by case m.severity when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end,
              s.sheet_index nulls last, r.row_index nulls last`,
    [workbookId, filter],
  );

  const backTo = `/data/imports/${workbookId}/reviews?status=${filter}`;
  const counts = await pool.query<ReviewStatusCountRow>(
    `select status, count(*)::int as n from public.mapping_reviews where workbook_id=$1 group by status`,
    [workbookId],
  );
  const countOf = (s: string) => counts.rows.find((r) => r.status === s)?.n ?? 0;

  return (
    <>
      <Panel
        title={`EŞLEME İNCELEMELERİ — ${wb.rows[0].original_filename}`}
        right={
          <Link href={`/data/imports/${workbookId}`} className="font-mono text-xs uppercase text-tone-2 underline underline-offset-2">
            ← workbook
          </Link>
        }
      >
        <div className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <Link key={f} href={`/data/imports/${workbookId}/reviews?status=${f}`}
              className={f === filter ? "button-primary px-2 py-1" : "button-ghost px-2 py-1"}>
              {f}{f !== "all" ? ` (${countOf(f)})` : ""}
            </Link>
          ))}
        </div>
        <p className="mt-2 text-xs text-tone-3">
          Kural: belirsiz satırlar nihai tablolara YAZILMAZ — burada karar verilir. Kabul/ret yalnız inceleme
          durumunu değiştirir ve denetim kaydına işlenir; alan eşlemesi Faz 3+ işidir.
        </p>
      </Panel>

      <Panel title={`${reviews.rowCount} kayıt`}>
        {reviews.rowCount === 0 ? (
          <p className="text-sm text-tone-3">Bu filtrede kayıt yok.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left font-mono text-xs uppercase tracking-wider text-tone-3">
                <th className="py-1 pr-2">önem</th>
                <th className="py-1 pr-2">tip</th>
                <th className="py-1 pr-2">sekme / satır</th>
                <th className="py-1 pr-2">mesaj</th>
                <th className="py-1 pr-2">durum</th>
                <th className="py-1">işlem</th>
              </tr>
            </thead>
            <tbody>
              {reviews.rows.map((m) => {
                const targetRow = m.row_index ?? (typeof m.suggested_mapping?.row === "number" ? m.suggested_mapping.row : null);
                const targetCol = typeof m.suggested_mapping?.column === "string" && m.suggested_mapping.column.trim() !== ""
                  ? m.suggested_mapping.column
                  : null;
                const sheetLabel = m.sheet_name ?? m.suggested_mapping?.sheet ?? "(dosya düzeyi)";
                const sheetHref = m.sheet_id
                  ? `/data/imports/${workbookId}/sheets/${m.sheet_id}${targetRow != null ? `?row=${targetRow}#row-${targetRow}` : ""}`
                  : null;
                return (
                  <tr key={m.id} className="border-b border-line-faint align-top">
                    <td className="py-1.5 pr-2"><Badge tone={SEVERITY_TONE[m.severity] ?? "neutral"}>{m.severity}</Badge></td>
                    <td className="py-1.5 pr-2 font-mono text-xs">{m.issue_type}</td>
                    <td className="py-1.5 pr-2 text-xs">
                      {sheetHref ? (
                        <Link className="underline decoration-line-strong underline-offset-2" href={sheetHref}>
                          {sheetLabel}
                        </Link>
                      ) : (
                        <span className="font-mono text-tone-2">{sheetLabel}</span>
                      )}
                      {targetRow != null ? <span className="font-mono text-tone-3"> · r{targetRow}</span> : null}
                      {targetCol ? <span className="font-mono text-tone-3"> · {targetCol}</span> : null}
                    </td>
                    <td className="max-w-90 py-1.5 pr-2 text-xs">{m.message}</td>
                    <td className="py-1.5 pr-2"><Badge tone={STATUS_TONE[m.status] ?? "neutral"}>{m.status}</Badge></td>
                    <td className="py-1.5">
                      {canUpdate ? (
                        <div className="flex gap-1">
                          {(["accepted", "rejected", "resolved"] as const).map((s) => (
                            <form key={s} action={setReviewStatusAction}>
                              <input type="hidden" name="id" value={m.id} />
                              <input type="hidden" name="status" value={s} />
                              <input type="hidden" name="backTo" value={backTo} />
                              <button type="submit"
                                className="border border-line px-1.5 py-0.5 font-mono text-xs uppercase text-tone-2 hover:border-line-strong">
                                {s === "accepted" ? "kabul" : s === "rejected" ? "ret" : "çözüldü"}
                              </button>
                            </form>
                          ))}
                        </div>
                      ) : (
                        <span className="font-mono text-[10px] text-tone-4">yalnız okuma</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>
    </>
  );
}
