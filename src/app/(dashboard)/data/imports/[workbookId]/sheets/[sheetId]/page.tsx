import Link from "@/components/ui/app-link";
import { notFound } from "next/navigation";
import { getPool } from "@/lib/db";
import { Badge, SEVERITY_TONE, SHEET_TYPE_TONE, type Tone } from "@/components/ui/badge";
import { Num, Panel } from "@/components/ui/panel";
import {
  extractChecks,
  extractMonthlyCashflow,
  extractPaymentMatrix,
} from "@/lib/importers/extractors";
import { encodeCol, type CellVal, type RowJson, type SheetRow } from "@/lib/importers/row-utils";
import { sheetByName } from "@/lib/importers/v2/contract";
import { MERGED_CELLS_KEY, UNKNOWN_COLUMNS_KEY } from "@/lib/importers/v2/service";
import { formulaErrorToken } from "@/lib/importers/v2/values";
import {
  ChecksPreview,
  MonthlyCashflowPreviewView,
  PaymentMatrixPreview,
} from "@/components/imports/previews";
import { requireRouteAccess } from "@/lib/authz/route-guard";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 40;
const PREVIEWABLE = new Set(["payment_day_matrix", "monthly_cashflow", "checks"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ImportRowRecord {
  id: string;
  row_index: number;
  row_json: Record<string, unknown>;
  mapping_status: string;
  mapped_entity_table: string | null;
  mapped_entity_id: string | null;
  notes: string | null;
}

interface SheetReviewRecord {
  id: string;
  import_row_id: string | null;
  issue_type: string;
  severity: string;
  message: string;
  status: string;
  suggested_mapping: { column?: string | null; row?: number | null } | null;
}

interface RenderedCellInfo {
  display: string;
  formula?: string;
  errorToken?: string;
  mergedMaster?: string;
}

interface DisplayColumn {
  id: string;
  label: string;
  sublabel?: string;
  kind: "regular" | "unknown";
  key: string;
}

const ROW_STATUS_BADGE: Record<string, { label: string; tone: Tone }> = {
  mapped: { label: "yazıldı", tone: "green" },
  needs_review: { label: "inceleme", tone: "amber" },
  rejected: { label: "red", tone: "red" },
  blocked_by_parent: { label: "üst-engel", tone: "red" },
  unmapped: { label: "hazırlık", tone: "neutral" },
};

function rowsToSheetRows(dbRows: Array<{ row_index: number; row_json: Record<string, unknown> }>): SheetRow[] {
  return dbRows.map((r) => ({ rowIndex: r.row_index, cells: r.row_json as RowJson }));
}

function rowsToCellMap(dbRows: Array<{ row_index: number; row_json: Record<string, unknown> }>): Record<string, CellVal> {
  const m: Record<string, CellVal> = {};
  for (const r of dbRows) {
    for (const [col, cell] of Object.entries(r.row_json as RowJson)) m[`${col}${r.row_index}`] = cell;
  }
  return m;
}

/**
 * Hem Legacy `{ v, w, f, t }` hücrelerini hem de Standart Import V2 `ParsedRow.raw` değerlerini
 * (ilkel sayı `0`/metin/boolean, ExcelJS `{ formula, result }`, `{ error: '#REF!' }`, birleşik
 * hücre `__merged__`) tek ve kayıpsız biçimde çözümler. `0` asla boş gösterilmez.
 */
function inspectRawCell(rawVal: unknown, mergedMaster?: string): RenderedCellInfo {
  if (rawVal === null || rawVal === undefined) {
    return { display: "", mergedMaster };
  }
  if (typeof rawVal === "number" || typeof rawVal === "boolean") {
    return { display: String(rawVal), mergedMaster };
  }
  if (typeof rawVal === "string") {
    return { display: rawVal, mergedMaster };
  }
  if (rawVal instanceof Date) {
    return { display: Number.isNaN(rawVal.getTime()) ? "" : rawVal.toISOString().slice(0, 10), mergedMaster };
  }
  if (typeof rawVal === "object") {
    const obj = rawVal as Record<string, unknown>;
    const formula =
      typeof obj.f === "string"
        ? obj.f
        : typeof obj.formula === "string"
          ? obj.formula
          : typeof obj.sharedFormula === "string"
            ? obj.sharedFormula
            : undefined;

    const errTok = formulaErrorToken(rawVal) ?? (obj.t === "e" && typeof obj.v === "string" ? obj.v : null);
    if (errTok) {
      return { display: errTok, formula, errorToken: errTok, mergedMaster };
    }

    // Legacy CellVal: `{ v, t, w?, f? }`
    if ("v" in obj && "t" in obj) {
      const shown = obj.w !== undefined && obj.w !== null ? obj.w : obj.v;
      return { display: shown === null || shown === undefined ? "" : String(shown), formula, mergedMaster };
    }

    // ExcelJS formül hücresi: `{ formula, result }`
    if ("result" in obj) {
      const res = obj.result;
      const resErr = formulaErrorToken(res);
      if (resErr) return { display: resErr, formula, errorToken: resErr, mergedMaster };
      if (res === null || res === undefined) return { display: "", formula, mergedMaster };
      if (res instanceof Date) {
        return { display: Number.isNaN(res.getTime()) ? "" : res.toISOString().slice(0, 10), formula, mergedMaster };
      }
      return { display: String(res), formula, mergedMaster };
    }

    if (Array.isArray(obj.richText)) {
      const txt = obj.richText
        .map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text?: unknown }).text ?? "") : ""))
        .join("");
      return { display: txt, formula, mergedMaster };
    }
    if (typeof obj.text === "string") {
      return { display: obj.text, formula, mergedMaster };
    }
    return { display: JSON.stringify(rawVal), formula, mergedMaster };
  }
  return { display: String(rawVal), mergedMaster };
}

function buildDisplayColumns(sheetName: string, detectedType: string, rows: ImportRowRecord[]): DisplayColumn[] {
  const spec = detectedType === "standard_import_v2" ? sheetByName(sheetName) : undefined;
  const regularKeys = new Set<string>();
  const unknownKeys = new Set<string>();

  for (const r of rows) {
    for (const [k, v] of Object.entries(r.row_json)) {
      if (k === MERGED_CELLS_KEY) continue;
      if (k === UNKNOWN_COLUMNS_KEY) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          for (const uk of Object.keys(v as Record<string, unknown>)) unknownKeys.add(uk);
        }
        continue;
      }
      regularKeys.add(k);
    }
  }

  const out: DisplayColumn[] = [];
  if (spec) {
    spec.columns.forEach((col, idx) => {
      if (regularKeys.has(col.key) || rows.length > 0) {
        out.push({
          id: `reg:${col.key}`,
          label: `${encodeCol(idx)} · ${col.key}`,
          sublabel: col.header,
          kind: "regular",
          key: col.key,
        });
        regularKeys.delete(col.key);
      }
    });
  }

  const remainingRegular = [...regularKeys].sort((a, b) => (a.length - b.length) || (a < b ? -1 : 1));
  for (const k of remainingRegular) {
    out.push({ id: `reg:${k}`, label: k, kind: "regular", key: k });
  }

  for (const uk of [...unknownKeys].sort()) {
    out.push({
      id: `unk:${uk}`,
      label: `[sözleşme dışı] ${uk}`,
      sublabel: "yalnız ham veride korundu",
      kind: "unknown",
      key: uk,
    });
  }

  return out;
}

export default async function SheetPage({
  params,
  searchParams,
}: {
  params: Promise<{ workbookId: string; sheetId: string }>;
  searchParams: Promise<{ view?: string; page?: string; row?: string }>;
}) {
  const denied = await requireRouteAccess("/data/imports/[workbookId]/sheets/[sheetId]");
  if (denied) return denied;
  const { workbookId, sheetId } = await params;
  if (!UUID_RE.test(workbookId) || !UUID_RE.test(sheetId)) notFound();
  const sp = await searchParams;
  const pool = getPool();

  const sheetRes = await pool.query<{
    id: string;
    sheet_name: string;
    detected_type: string;
    parse_confidence: string;
    used_range: string | null;
    row_count: number;
    column_count: number;
    original_filename: string;
  }>(
    `select s.id, s.sheet_name, s.detected_type, s.parse_confidence, s.used_range, s.row_count, s.column_count,
            w.original_filename
     from public.source_sheets s
     join public.source_workbooks w on w.id = s.workbook_id
     where s.id=$1 and s.workbook_id=$2`,
    [sheetId, workbookId],
  );
  if (sheetRes.rowCount === 0) notFound();
  const sheet = sheetRes.rows[0];

  const canPreview = PREVIEWABLE.has(sheet.detected_type);
  const view = sp.view === "preview" && canPreview ? "preview" : "raw";
  const highlightedRow = sp.row && /^\d+$/.test(sp.row) ? Number(sp.row) : null;

  const allRows = await pool.query<ImportRowRecord>(
    `select id, row_index, row_json, mapping_status, mapped_entity_table, mapped_entity_id, notes
     from public.import_rows
     where sheet_id=$1 order by row_index`,
    [sheetId],
  );

  const sheetReviewsRes = await pool.query<SheetReviewRecord>(
    `select id, import_row_id, issue_type, severity, message, status, suggested_mapping
     from public.mapping_reviews
     where workbook_id=$1 and sheet_id=$2
     order by created_at asc`,
    [workbookId, sheetId],
  );

  const reviewsByRowId = new Map<string, SheetReviewRecord[]>();
  const sheetLevelReviews: SheetReviewRecord[] = [];
  let openReviewCount = 0;
  for (const rev of sheetReviewsRes.rows) {
    if (rev.status === "open") openReviewCount++;
    if (rev.import_row_id) {
      const arr = reviewsByRowId.get(rev.import_row_id) ?? [];
      arr.push(rev);
      reviewsByRowId.set(rev.import_row_id, arr);
    } else {
      sheetLevelReviews.push(rev);
    }
  }

  const totalRows = allRows.rowCount ?? 0;
  let page = Math.max(1, Number(sp.page ?? 1) || 1);
  if (sp.page === undefined && highlightedRow !== null) {
    const hitIdx = allRows.rows.findIndex((r) => r.row_index === highlightedRow);
    if (hitIdx >= 0) page = Math.floor(hitIdx / PAGE_SIZE) + 1;
  }
  const pageRows = allRows.rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const cols = buildDisplayColumns(sheet.sheet_name, sheet.detected_type, allRows.rows);

  const base = `/data/imports/${workbookId}/sheets/${sheetId}`;
  const tab = (label: string, href: string, active: boolean, disabled = false) =>
    disabled ? (
      <span className="border border-line-faint px-2 py-1 font-mono text-[10px] uppercase text-tone-4">{label}</span>
    ) : (
      <Link href={href}
        className={active ? "button-primary px-2 py-1" : "button-ghost px-2 py-1"}>
        {label}
      </Link>
    );

  let preview: React.ReactNode = null;
  if (view === "preview") {
    const sheetRows = rowsToSheetRows(allRows.rows);
    if (sheet.detected_type === "payment_day_matrix") {
      const r = extractPaymentMatrix(sheetRows);
      preview = <PaymentMatrixPreview candidates={r.candidates} issues={r.issues} />;
    } else if (sheet.detected_type === "checks") {
      const r = extractChecks(sheetRows);
      preview = <ChecksPreview candidates={r.candidates} issues={r.issues} />;
    } else {
      const data = extractMonthlyCashflow(sheet.sheet_name, rowsToCellMap(allRows.rows));
      preview = <MonthlyCashflowPreviewView data={data} />;
    }
  }

  return (
    <>
      <Panel
        title={sheet.sheet_name}
        right={
          <span className="flex flex-wrap items-center gap-2">
            <Link
              href={`/data/imports/${workbookId}`}
              className="font-mono text-xs uppercase text-tone-2 underline underline-offset-2"
            >
              ← {sheet.original_filename}
            </Link>
            <Link
              href={`/data/imports/${workbookId}/reviews`}
              className="font-mono text-xs uppercase text-tone-2 underline underline-offset-2"
            >
              incelemeler ({openReviewCount} açık) →
            </Link>
            <Badge tone={SHEET_TYPE_TONE[sheet.detected_type] ?? "neutral"}>{sheet.detected_type}</Badge>
            <span className="font-mono text-[10px] text-tone-3">{sheet.used_range ?? "—"}</span>
          </span>
        }
      >
        <div className="flex flex-wrap items-center gap-1">
          {tab("HAM SATIRLAR", `${base}?view=raw`, view === "raw")}
          {tab(
            canPreview ? "ÖNİZLEME" : "ÖNİZLEME YOK (raw-only)",
            `${base}?view=preview`,
            view === "preview",
            !canPreview,
          )}
          <span className="ml-auto font-mono text-[10px] text-tone-3">
            <Num>{totalRows}</Num> satır — ham hücreler, formüller (ƒ) ve inceleme bağlantıları korunur
          </span>
        </div>
        {sheetLevelReviews.length > 0 ? (
          <div className="mt-2 space-y-1 border-t border-line-faint pt-2 text-xs">
            <div className="font-mono text-[10px] uppercase text-tone-3">Sayfa düzeyi inceleme kayıtları</div>
            {sheetLevelReviews.map((sr) => (
              <div key={sr.id} className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <Badge tone={SEVERITY_TONE[sr.severity] ?? "neutral"}>{sr.severity}</Badge>
                <span>{sr.issue_type}</span>
                <span className="text-tone-2">— {sr.message}</span>
                <Link href={`/data/imports/${workbookId}/reviews?status=${sr.status}`} className="underline">
                  inceleme ({sr.status}) →
                </Link>
              </div>
            ))}
          </div>
        ) : null}
      </Panel>

      {view === "raw" ? (
        <Panel title={`HAM VERİ — sayfa ${page}/${Math.max(1, Math.ceil(totalRows / PAGE_SIZE))}`}>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left font-mono text-[9px] uppercase text-tone-3">
                  <th className="py-1 pr-2">r</th>
                  <th className="py-1 pr-2">durum / hedef</th>
                  <th className="py-1 pr-2">inceleme</th>
                  {cols.map((c) => (
                    <th key={c.id} className="py-1 pr-2" title={c.sublabel}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r) => {
                  const rowRevs = reviewsByRowId.get(r.id) ?? [];
                  const statusBadge = ROW_STATUS_BADGE[r.mapping_status] ?? { label: r.mapping_status, tone: "neutral" as Tone };
                  const mergedMap = (r.row_json[MERGED_CELLS_KEY] && typeof r.row_json[MERGED_CELLS_KEY] === "object")
                    ? (r.row_json[MERGED_CELLS_KEY] as Record<string, string>)
                    : undefined;
                  const unknownMap = (r.row_json[UNKNOWN_COLUMNS_KEY] && typeof r.row_json[UNKNOWN_COLUMNS_KEY] === "object")
                    ? (r.row_json[UNKNOWN_COLUMNS_KEY] as Record<string, unknown>)
                    : undefined;
                  const isHighlighted = highlightedRow === r.row_index;

                  return (
                    <tr
                      key={r.row_index}
                      id={`row-${r.row_index}`}
                      className="border-b border-line-faint align-top"
                      style={isHighlighted ? { background: "color-mix(in srgb, var(--warn) 10%, transparent)" } : undefined}
                    >
                      <td className="py-1 pr-2 font-mono text-tone-3">{r.row_index}</td>
                      <td className="py-1 pr-2">
                        <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
                        {r.mapped_entity_table ? (
                          <div className="mt-0.5 font-mono text-[9px] text-tone-3" title={r.mapped_entity_id ?? undefined}>
                            → {r.mapped_entity_table}{r.mapped_entity_id ? `#${r.mapped_entity_id.slice(0, 8)}` : ""}
                          </div>
                        ) : null}
                      </td>
                      <td className="py-1 pr-2 font-mono text-[10px]">
                        {rowRevs.length === 0 ? (
                          <span className="text-tone-4">—</span>
                        ) : (
                          <div className="space-y-0.5">
                            {rowRevs.map((rv) => (
                              <div key={rv.id}>
                                <Link
                                  href={`/data/imports/${workbookId}/reviews?status=${rv.status}`}
                                  className="underline decoration-line-strong underline-offset-2"
                                  title={rv.message}
                                >
                                  {rv.issue_type} ({rv.status})
                                </Link>
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                      {cols.map((c) => {
                        const rawCell = c.kind === "unknown" ? unknownMap?.[c.key] : r.row_json[c.key];
                        const mergedMaster = c.kind === "regular" ? mergedMap?.[c.key] : undefined;
                        const info = inspectRawCell(rawCell, mergedMaster);
                        const tooltipParts: string[] = [];
                        if (info.formula) tooltipParts.push(`= ${info.formula}`);
                        if (info.mergedMaster) tooltipParts.push(`birleşik aralık ana hücresi: ${info.mergedMaster}`);
                        return (
                          <td
                            key={c.id}
                            className="max-w-44 truncate py-1 pr-2 font-mono tabular-nums"
                            title={tooltipParts.length > 0 ? tooltipParts.join(" · ") : undefined}
                          >
                            {info.errorToken ? (
                              <span className="text-neg">{info.display}</span>
                            ) : (
                              <span>{info.display}</span>
                            )}
                            {info.formula ? <span className="ml-0.5 text-info">ƒ</span> : null}
                            {info.mergedMaster ? (
                              <span className="ml-1 text-[9px] text-warn">→{info.mergedMaster}</span>
                            ) : null}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="mt-2 flex gap-2">
            {page > 1 && tab("‹ ÖNCEKİ", `${base}?view=raw&page=${page - 1}`, false)}
            {page * PAGE_SIZE < totalRows && tab("SONRAKİ ›", `${base}?view=raw&page=${page + 1}`, false)}
          </div>
        </Panel>
      ) : (
        <Panel title="ÖNİZLEME — extraction (yalnız görüntüleme)">{preview}</Panel>
      )}
    </>
  );
}
