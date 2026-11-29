import { NextResponse } from "next/server";
import { apiError, withApiHandler } from "@/lib/api-response";
import * as authModule from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { getPool } from "@/lib/db";
import {
  PAYMENT_RUN_EXPORT_FORMATS,
  exportPaymentRun,
  type PaymentRunExportFormat,
} from "@/lib/payments/bank-export";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  return withApiHandler(request, async ({ requestId }) => {
    const auth =
      (await authModule.requireApiSession()) ??
      (typeof authModule.getRequestUser === "function" ? await authModule.getRequestUser() : null);

    if (!auth) {
      return apiError(401, "Oturum açmanız gerekiyor.", { code: "UNAUTHORIZED", requestId });
    }

    if (auth.mustChangePassword) {
      return apiError(403, "Devam etmeden önce şifrenizi değiştirmeniz gerekiyor.", {
        code: "PASSWORD_CHANGE_REQUIRED",
        requestId,
      });
    }

    // Exporting updates `exported_at`, `exported_format`, `exported_hash` and `status -> exported`,
    // so the caller must hold `update` permission on `payment_runs` (operator / manager / admin).
    if (!can(auth.role, "payment_runs", "update")) {
      return apiError(403, "Ödeme paketi banka dosyası ihraç etme yetkiniz yok.", {
        code: "FORBIDDEN",
        requestId,
      });
    }

    const { runId } = await context.params;
    const trimmedRunId = (runId ?? "").trim();
    if (!UUID_RE.test(trimmedRunId)) {
      return apiError(400, "Geçersiz ödeme paketi kimliği.", {
        code: "INVALID_RUN_ID",
        requestId,
      });
    }

    const url = new URL(request.url);
    const rawFormatParam = url.searchParams.get("format");
    const candidateFormat =
      rawFormatParam == null || rawFormatParam.trim() === ""
        ? "pain001"
        : rawFormatParam.trim().toLowerCase();

    if (!(PAYMENT_RUN_EXPORT_FORMATS as readonly string[]).includes(candidateFormat)) {
      return apiError(
        400,
        `Geçersiz banka dışa aktarım biçimi ('${rawFormatParam}'). Desteklenen biçimler: ${PAYMENT_RUN_EXPORT_FORMATS.join(", ")}.`,
        {
          code: "INVALID_FORMAT",
          requestId,
        },
      );
    }

    const format = candidateFormat as PaymentRunExportFormat;
    const artifact = await exportPaymentRun(
      getPool(),
      { runId: trimmedRunId, format },
      auth.id,
    );

    return new NextResponse(new Uint8Array(artifact.buffer), {
      status: 200,
      headers: {
        "Content-Type": artifact.contentType,
        "Content-Disposition": `attachment; filename="${artifact.filename}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Export-Sha256": artifact.sha256,
      },
    });
  });
}
