import { NextResponse } from "next/server";
import { apiError, withApiHandler } from "@/lib/api-response";
import { requireApiSession } from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { getPool } from "@/lib/db";
import {
  buildCpaReconciliationPackBuffer,
  loadReconciliationRun,
} from "@/lib/ledger/trial-balance-bridge";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  return withApiHandler(request, async ({ requestId }) => {
    const user = await requireApiSession();
    if (!user) {
      return apiError(401, "Oturum gerekli.", { code: "UNAUTHORIZED", requestId });
    }
    if (!can(user.role, "trial_balance_reconciliation_runs", "select")) {
      return apiError(403, "Dışa aktarma yetkiniz yok.", { code: "FORBIDDEN", requestId });
    }

    const { runId } = await context.params;
    const trimmedRunId = (runId ?? "").trim();
    if (!UUID_RE.test(trimmedRunId)) {
      return apiError(400, "Geçersiz mutabakat koşusu kimliği.", {
        code: "INVALID_RUN_ID",
        requestId,
      });
    }

    const summary = await loadReconciliationRun(getPool(), trimmedRunId);
    if (!summary) {
      return apiError(404, "Mutabakat koşusu bulunamadı.", {
        code: "NOT_FOUND",
        requestId,
      });
    }

    const buf = await buildCpaReconciliationPackBuffer(summary);
    const safePeriod = summary.periodLabel.replace(/[^a-zA-Z0-9_-]+/g, "_");
    const filename = `mali_musavir_mutabakat_paketi_${safePeriod}_${summary.asOfDate}.xlsx`;

    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}


