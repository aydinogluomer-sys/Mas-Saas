import type { Pool, PoolClient } from "pg";
import { rowsToCsv } from "@/lib/analytics/export";
import type { DataQualityBlocker } from "./engine";

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Queryable = Pool | PoolClient;

/**
 * CSG-04 legal entity scope predicate for `public.source_workbooks` (alias `w` or workbook id expression).
 * Uses `audit_logs` (`entity_table = 'source_workbooks'`) where `legal_entity_id` is recorded on import.
 */
export function workbookEntityAllowedSql(workbookIdExpr = "w.id"): string {
  return `(
    public.current_legal_entity_id() is null
    or public.matches_active_legal_entity(
      (
        select al.legal_entity_id
          from public.audit_logs al
         where al.entity_table = 'source_workbooks'
           and al.entity_id = ${workbookIdExpr}
         order by al.created_at desc, al.id desc
         limit 1
      )
    )
  )`;
}

export function buildCsvDownloadDataUri(csvContent: string): string {
  return `data:text/csv;charset=utf-8,${encodeURIComponent(`\uFEFF${csvContent}`)}`;
}

/* ── 1) /data/sources ────────────────────────────────────────────────────────────────────── */

export interface SourceWorkbookItem {
  id: string;
  original_filename: string;
  imported_at: string;
  status: string;
  sheet_count: number;
}

export async function loadFilteredSourceWorkbooks(
  db: Queryable,
  filters: { q?: string } = {},
): Promise<SourceWorkbookItem[]> {
  const q = (filters.q ?? "").trim();
  const run = async (scoped: boolean) =>
    db.query<SourceWorkbookItem>(
      `select w.id::text as id,
              w.original_filename,
              to_char(w.imported_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as imported_at,
              w.status,
              count(s.id)::int as sheet_count
         from public.source_workbooks w
         left join public.source_sheets s on s.workbook_id = w.id
        where ($1 = '' or w.original_filename ilike '%' || $1 || '%' or coalesce(w.notes, '') ilike '%' || $1 || '%')
          ${scoped ? `and ${workbookEntityAllowedSql("w.id")}` : ""}
        group by w.id
        order by w.imported_at desc, w.id desc`,
      [q],
    );

  try {
    return (await run(true)).rows;
  } catch {
    return (await run(false)).rows;
  }
}

export function sourceWorkbooksToCsv(rows: readonly SourceWorkbookItem[]): string {
  return rowsToCsv([
    ["Çalışma Kitabı Kimliği", "Dosya Adı", "Sekme Sayısı", "Durum", "İçe Aktarım Zamanı", "Kaynak Rota"],
    ...rows.map((w) => [
      w.id,
      w.original_filename,
      w.sheet_count,
      w.status,
      w.imported_at,
      `/data/imports/${w.id}`,
    ]),
  ]);
}

/* ── 2) /data/reviews ────────────────────────────────────────────────────────────────────── */

export interface FilteredReviewItem {
  id: string;
  workbook_id: string;
  workbook_name: string;
  sheet_id: string | null;
  sheet_name: string | null;
  row_index: number | null;
  issue_type: string;
  severity: string;
  message: string;
  status: string;
  source_href: string;
}

export async function loadFilteredReviews(
  db: Queryable,
  filters: { status?: string; severity?: string; q?: string } = {},
): Promise<FilteredReviewItem[]> {
  const status = (filters.status ?? "open").trim() || "open";
  const severity = (filters.severity ?? "all").trim() || "all";
  const q = (filters.q ?? "").trim();

  const run = async (scoped: boolean) =>
    db.query<FilteredReviewItem>(
      `select m.id::text as id,
              m.workbook_id::text as workbook_id,
              w.original_filename as workbook_name,
              m.sheet_id::text as sheet_id,
              s.sheet_name,
              r.row_index,
              m.issue_type,
              m.severity,
              m.message,
              m.status,
              case
                when m.sheet_id is null then '/data/imports/' || m.workbook_id::text || '/reviews'
                else '/data/imports/' || m.workbook_id::text || '/sheets/' || m.sheet_id::text
              end as source_href
         from public.mapping_reviews m
         join public.source_workbooks w on w.id = m.workbook_id
         left join public.source_sheets s on s.id = m.sheet_id
         left join public.import_rows r on r.id = m.import_row_id
        where ($1 = 'all' or m.status = $1)
          and ($2 = 'all' or m.severity = $2)
          and ($3 = '' or m.message ilike '%' || $3 || '%' or m.issue_type ilike '%' || $3 || '%' or w.original_filename ilike '%' || $3 || '%')
          ${scoped ? `and ${workbookEntityAllowedSql("m.workbook_id")}` : ""}
        order by case m.severity when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end,
                 m.created_at asc,
                 m.id asc`,
      [status, severity, q],
    );

  let res;
  try {
    res = await run(true);
  } catch {
    res = await run(false);
  }

  return res.rows.map((r) => ({
    ...r,
    sheet_id: r.sheet_id ?? null,
    sheet_name: r.sheet_name ?? null,
    row_index: r.row_index == null ? null : Number(r.row_index),
  }));
}

/**
 * Deterministic CSV export for `/data/reviews` preserving exact filter scope and G02 `BLANK != ZERO`
 * (`row_index === null` -> `""`, `row_index === 0` -> `"0"`).
 */
export function reviewsToCsv(rows: readonly FilteredReviewItem[]): string {
  return rowsToCsv([
    [
      "İnceleme Kimliği",
      "Çalışma Kitabı",
      "Sekme",
      "Satır İndeksi",
      "Sorun Türü",
      "Önem",
      "Durum",
      "Mesaj",
      "Kaynak Rota",
    ],
    ...rows.map((r) => [
      r.id,
      r.workbook_name,
      r.sheet_name,
      r.row_index,
      r.issue_type,
      r.severity,
      r.status,
      r.message,
      r.source_href,
    ]),
  ]);
}

/* ── 3) /system/audit ────────────────────────────────────────────────────────────────────── */

export interface FilteredAuditItem {
  id: string;
  actor: string;
  action: string;
  entityTable: string;
  entityId: string | null;
  entityLabel: string;
  createdAt: string;
  beforeJson: string | null;
  afterJson: string | null;
}

export async function loadFilteredAuditLogs(
  db: Queryable,
  filters: {
    entry?: string;
    entityTable?: string;
    action?: string;
    actor?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{
  rows: FilteredAuditItem[];
  totalCount: number;
  distinctTables: string[];
}> {
  const entryFilter = (filters.entry ?? "").trim();
  const entityFilter = (filters.entityTable ?? "").trim();
  const actionFilter = (filters.action ?? "").trim();
  const actorFilter = (filters.actor ?? "").trim();
  const limit = Math.max(1, Math.min(5_000, filters.limit ?? 500));
  const offset = Math.max(0, filters.offset ?? 0);

  if (entryFilter && !STRICT_UUID_RE.test(entryFilter)) {
    return { rows: [], totalCount: 0, distinctTables: [] };
  }

  const usersMap = new Map<string, string>();
  const usersRes = await db
    .query<{ id: string; username: string; display_name: string }>(
      `select id::text, username, display_name from public.users`,
    )
    .catch(() => ({ rows: [] }));
  for (const u of usersRes.rows) {
    usersMap.set(u.id, `${u.display_name} (${u.username})`);
  }

  const buildQueryParts = (scoped: boolean) => {
    const conds: string[] = [];
    const params: unknown[] = [];

    if (scoped) {
      conds.push(`public.matches_active_legal_entity(legal_entity_id)`);
    }
    if (entryFilter) {
      params.push(entryFilter);
      conds.push(`id = $${params.length}::uuid`);
    }
    if (entityFilter) {
      params.push(entityFilter);
      conds.push(`entity_table = $${params.length}`);
    }
    if (actionFilter) {
      params.push(`%${actionFilter}%`);
      conds.push(`action ilike $${params.length}`);
    }
    if (actorFilter) {
      const matchingIds = Array.from(usersMap.entries())
        .filter(
          ([id, label]) =>
            id.toLowerCase().includes(actorFilter.toLowerCase()) ||
            label.toLowerCase().includes(actorFilter.toLowerCase()),
        )
        .map(([id]) => id);
      if (matchingIds.length > 0) {
        params.push(matchingIds);
        conds.push(`actor::text = any($${params.length}::text[])`);
      } else {
        params.push(`%${actorFilter}%`);
        conds.push(`coalesce(actor::text, 'system') ilike $${params.length}`);
      }
    }

    const whereSql = conds.length > 0 ? `where ${conds.join(" and ")}` : "";
    return { whereSql, params };
  };

  const execute = async (scoped: boolean) => {
    const { whereSql, params } = buildQueryParts(scoped);
    const tablesWhere = scoped ? `where public.matches_active_legal_entity(legal_entity_id)` : "";
    const [countRes, listRes, tablesRes] = await Promise.all([
      db.query<{ total: number }>(
        `select count(*)::int as total from public.audit_logs ${whereSql}`,
        params,
      ),
      db.query<{
        id: string;
        actor: string | null;
        action: string;
        entity_table: string;
        entity_id: string | null;
        created_at: string;
        before_data: Record<string, unknown> | null;
        after_data: Record<string, unknown> | null;
      }>(
        `select id::text,
                actor::text,
                action,
                entity_table,
                entity_id::text,
                to_char(created_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as created_at,
                before_data,
                after_data
           from public.audit_logs
           ${whereSql}
          order by created_at desc, id desc
          limit $${params.length + 1} offset $${params.length + 2}`,
        [...params, limit, offset],
      ),
      db
        .query<{ entity_table: string }>(
          `select distinct entity_table from public.audit_logs ${tablesWhere} order by entity_table limit 80`,
        )
        .catch(() => ({ rows: [] })),
    ]);
    return { countRes, listRes, tablesRes };
  };

  let out;
  try {
    out = await execute(true);
  } catch {
    out = await execute(false);
  }

  return {
    totalCount: Number(out.countRes.rows[0]?.total ?? 0),
    distinctTables: out.tablesRes.rows.map((r) => r.entity_table),
    rows: out.listRes.rows.map((x) => {
      const actorFromAfter =
        x.after_data && typeof x.after_data.actor === "string"
          ? x.after_data.actor
          : x.after_data && typeof x.after_data.actorLabel === "string"
            ? x.after_data.actorLabel
            : null;
      const resolvedActor = x.actor
        ? usersMap.get(x.actor) ?? actorFromAfter ?? `${x.actor.slice(0, 8)}…`
        : actorFromAfter ?? "Sistem (Otomasyon)";
      return {
        id: x.id,
        actor: resolvedActor,
        action: x.action,
        entityTable: x.entity_table,
        entityId: x.entity_id ?? null,
        entityLabel: x.entity_id ? `${x.entity_table} · ${x.entity_id}` : x.entity_table,
        createdAt: x.created_at,
        beforeJson: x.before_data == null ? null : JSON.stringify(x.before_data),
        afterJson: x.after_data == null ? null : JSON.stringify(x.after_data),
      };
    }),
  };
}

/**
 * Deterministic CSV export for `/system/audit` preserving exact filter scope and G02 `BLANK != ZERO`
 * (`beforeJson === null` -> `""`, `entityId === null` -> `""`).
 */
export function auditLogsToCsv(rows: readonly FilteredAuditItem[]): string {
  return rowsToCsv([
    ["Zaman", "Kim Yaptı", "İşlem", "Tablo", "Kayıt Kimliği", "Önce", "Sonra"],
    ...rows.map((r) => [
      r.createdAt,
      r.actor,
      r.action,
      r.entityTable,
      r.entityId,
      r.beforeJson,
      r.afterJson,
    ]),
  ]);
}

/* ── 4) /data/quality ────────────────────────────────────────────────────────────────────── */

export function filterQualityBlockers(
  blockers: readonly DataQualityBlocker[],
  filters: { severity?: string; q?: string } = {},
): DataQualityBlocker[] {
  const severity = (filters.severity ?? "all").trim() || "all";
  const q = (filters.q ?? "").trim().toLowerCase();
  return blockers.filter((b) => {
    if (severity !== "all" && b.severity !== severity) return false;
    if (q) {
      const hay = `${b.issue_type} ${b.message} ${b.workbook_name} ${b.sheet_name ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export interface QualityPillarExportInput {
  key: string;
  title: string;
  tdhpCodes: string;
  subledgerTry: number | null;
  glLedgerTry: number | null;
  deltaTry: number | null;
  aligned: boolean;
  sourceHref: string;
}

/**
 * Deterministic CSV export for `/data/quality` preserving exact filter scope and G02 `BLANK != ZERO`
 * (`subledgerTry === null` -> `""`, `0` -> `"0"`).
 */
export function qualityFindingsToCsv(
  blockers: readonly DataQualityBlocker[],
  pillars: readonly QualityPillarExportInput[] = [],
): string {
  return rowsToCsv([
    [
      "Kayıt Sınıfı",
      "Kimlik / Anahtar",
      "Önem / Durum",
      "Başlık / Sorun Türü",
      "Detay / Mesaj",
      "Alt-Defter (TRY)",
      "Yönetim Defteri (TRY)",
      "Fark (TRY)",
      "Kaynak Rota",
    ],
    ...pillars.map((p) => [
      "tdhp_mutabakat",
      p.key,
      p.aligned ? "aligned" : p.deltaTry == null ? "unknown" : "variance",
      `${p.title} (${p.tdhpCodes})`,
      p.aligned ? "Mutabık" : p.deltaTry == null ? "FIN-03 eksik açılış" : "Alt-defter sapması",
      p.subledgerTry,
      p.glLedgerTry,
      p.deltaTry,
      p.sourceHref,
    ]),
    ...blockers.map((b) => [
      "inceleme_uyarisi",
      b.id,
      b.severity,
      b.issue_type,
      b.message,
      null,
      null,
      null,
      b.source_href,
    ]),
  ]);
}
