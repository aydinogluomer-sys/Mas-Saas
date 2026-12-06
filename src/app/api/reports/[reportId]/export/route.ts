import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { apiError, withApiHandler } from "@/lib/api-response";
import { requireApiSession } from "@/lib/auth";
import { APP_ROLES, can, canSeeRoute } from "@/lib/authz/matrix";
import { getPool } from "@/lib/db";
import { loadReport } from "@/lib/reports/engine";
import {
  buildBoardPackExcelBuffer,
  evaluateReportFreshness,
  isBoardFinancialPackage,
  loadBoardFinancialPackage,
  loadLiveReportSourceState,
  renderExecutiveReportHtml,
  renderReportCsv,
  type BoardFinancialPackage,
  type ReportProvenance,
} from "@/lib/reports/board-pack";

export const dynamic = "force-dynamic";

const STRICT_REPORT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_EXPORT_FORMATS = ["xlsx", "csv", "html", "pdf"] as const;
type SupportedExportFormat = (typeof SUPPORTED_EXPORT_FORMATS)[number];

function resolveFrozenSnapshot(meta: Record<string, unknown> | null): BoardFinancialPackage | null {
  if (!meta || typeof meta !== "object") return null;
  const rawSnapshot = meta.snapshot;
  const rawProvenance =
    meta.provenance && typeof meta.provenance === "object"
      ? (meta.provenance as ReportProvenance)
      : undefined;

  if (isBoardFinancialPackage(rawSnapshot)) {
    return rawProvenance && !rawSnapshot.provenance
      ? { ...rawSnapshot, provenance: rawProvenance }
      : rawSnapshot;
  }

  if (
    rawSnapshot &&
    typeof rawSnapshot === "object" &&
    "boardPack" in rawSnapshot &&
    isBoardFinancialPackage((rawSnapshot as { boardPack?: unknown }).boardPack)
  ) {
    const inner = (rawSnapshot as { boardPack: BoardFinancialPackage }).boardPack;
    return rawProvenance && !inner.provenance ? { ...inner, provenance: rawProvenance } : inner;
  }

  return null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ reportId: string }> },
): Promise<NextResponse> {
  return withApiHandler(request, async ({ requestId }) => {
    const session = await requireApiSession();
    if (!session) {
      return apiError(401, "Oturum gerekli.", { code: "UNAUTHORIZED", requestId });
    }
    if (session.mustChangePassword) {
      return apiError(403, "Devam etmeden önce şifrenizi değiştirmeniz gerekiyor.", {
        code: "PASSWORD_CHANGE_REQUIRED",
        requestId,
      });
    }
    if (
      !(APP_ROLES as readonly string[]).includes(session.role) ||
      !can(session.role, "reports", "select") ||
      !canSeeRoute(session.role, "/insights/reports")
    ) {
      return apiError(403, "Rapor dışa aktarma yetkiniz yok.", { code: "FORBIDDEN", requestId });
    }

    const { reportId } = await context.params;
    const trimmedReportId = (reportId ?? "").trim();
    if (!STRICT_REPORT_UUID_RE.test(trimmedReportId)) {
      return apiError(400, "Geçersiz rapor kimliği.", { code: "INVALID_ID", requestId });
    }

    const url = new URL(request.url);
    const rawFormatParam = url.searchParams.get("format");
    const candidateFormat =
      rawFormatParam == null || rawFormatParam.trim() === ""
        ? "xlsx"
        : rawFormatParam.trim().toLowerCase();
    if (!(SUPPORTED_EXPORT_FORMATS as readonly string[]).includes(candidateFormat)) {
      return apiError(
        400,
        `Desteklenmeyen rapor dışa aktarım biçimi ('${rawFormatParam}'). Geçerli biçimler: ${SUPPORTED_EXPORT_FORMATS.join(", ")}.`,
        { code: "INVALID_FORMAT", requestId },
      );
    }
    const format = candidateFormat as SupportedExportFormat;
    const autoPrint = url.searchParams.get("print") === "1";

    const pool = getPool();
    const [report, liveSource] = await Promise.all([
      loadReport(pool, trimmedReportId),
      loadLiveReportSourceState(pool),
    ]);
    if (!report) {
      return apiError(404, "Rapor bulunamadı.", { code: "NOT_FOUND", requestId });
    }

    const freshness = evaluateReportFreshness(report, liveSource);
    const storedSnapshot = resolveFrozenSnapshot(report.meta);
    const rawPack = storedSnapshot ?? (await loadBoardFinancialPackage(pool, report.period_end));
    const storedProvenance =
      report.meta && typeof report.meta === "object" && report.meta.provenance && typeof report.meta.provenance === "object"
        ? (report.meta.provenance as ReportProvenance)
        : undefined;
    const pack: BoardFinancialPackage =
      storedProvenance && !rawPack.provenance
        ? { ...rawPack, provenance: storedProvenance }
        : rawPack;

    const safeBase = `mas_finansal_paket_${report.report_type}_${report.period_end}`;
    const commonHeaders: Record<string, string> = {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Snapshot-Source": storedSnapshot ? "frozen" : "reconstructed-as-of",
      "X-Report-Freshness": freshness.status,
      ...(pack.provenance?.snapshotId ? { "X-Snapshot-Id": pack.provenance.snapshotId } : {}),
    };

    if (format === "html" || format === "pdf") {
      const html = renderExecutiveReportHtml(report, pack, autoPrint || format === "pdf");
      const sha256 = createHash("sha256").update(html, "utf8").digest("hex");
      return new NextResponse(html, {
        status: 200,
        headers: {
          ...commonHeaders,
          "X-Export-Sha256": sha256,
          "Content-Type": "text/html; charset=utf-8",
        },
      });
    }

    if (format === "csv") {
      const csv = renderReportCsv(pack);
      const sha256 = createHash("sha256").update(csv, "utf8").digest("hex");
      return new NextResponse(csv, {
        status: 200,
        headers: {
          ...commonHeaders,
          "X-Export-Sha256": sha256,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeBase}.csv"`,
        },
      });
    }

    const xlsxBuf = await buildBoardPackExcelBuffer(report, pack);
    const sha256 = createHash("sha256").update(xlsxBuf).digest("hex");
    return new NextResponse(new Uint8Array(xlsxBuf), {
      status: 200,
      headers: {
        ...commonHeaders,
        "X-Export-Sha256": sha256,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${safeBase}.xlsx"`,
      },
    });
  });
}
