// Standart Import V2 — asenkron ÖNİZLEME uç noktası (Wave 0 / R8 & F2.2).
//
// POST dosyayı sahneler ve bir önizleme işi kuyruğa alır (202; aynı kullanıcı + aynı SHA-256 için
// canlı ya da güncel tamamlanmış iş varsa kopya açmadan aynı işi döndürür).
// GET işin durumunu, işçi sağlığı ipucunu ve tamamlandıysa saklanan önizleme raporunu döndürür.
// DELETE henüz alınmamış ('queued') bir işi iptal eder ve sahnelenen geçici dosyayı siler.
// Hiçbir yol finansal kayıt YAZMAZ: onay, /data/imports/v2'deki senkron akışta (dosya yeniden
// yüklenir, önizleme SHA'sı eşleşmek zorunda) kalır.
import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, checkOrigin, withApiHandler } from "@/lib/api-response";
import { requireApiSession } from "@/lib/auth";
import { canPerform } from "@/lib/authz/matrix";
import { CORRELATION_HEADER } from "@/lib/correlation";
import { getPool } from "@/lib/db";
import {
  cancelAsyncWorkbookPreviewJob,
  enqueueAsyncWorkbookPreview,
  getAsyncPreviewJobStatus,
} from "@/lib/importers/v2/async-runner";
import { validateUploadMeta } from "@/lib/importers/v2/service";

export const dynamic = "force-dynamic";

/** `background_jobs.id` bir uuid; başka bir şey veritabanına hiç gitmez. */
const jobIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

export async function POST(request: Request) {
  return withApiHandler(request, async ({ requestId }) => {
    const forbidden = checkOrigin(request, requestId);
    if (forbidden) return forbidden;

    const user = await requireApiSession();
    if (!user) {
      return apiError(401, "Oturum açmanız gerekiyor.", { code: "unauthorized", requestId });
    }

    if (!canPerform(user.role, "import_workbook_v2")) {
      return apiError(403, "Bu oturumun katmanı içe aktarma yapamaz.", {
        code: "forbidden",
        requestId,
      });
    }

    const formData = await request.formData().catch(() => null);
    if (!formData) {
      return apiError(400, "Geçersiz form verisi.", { code: "bad_request", requestId });
    }

    const file = formData.get("file");
    if (!(file instanceof File) || file.size === 0) {
      return apiError(400, "Dosya seçilmedi veya dosya boş.", { code: "empty_file", requestId });
    }

    // Ad/uzantı/boyut baytlar belleğe alınmadan ÖNCE — senkron akışla aynı kapı (50 MB / .xlsx).
    const meta = validateUploadMeta({ name: file.name, size: file.size });
    if (meta) {
      return apiError(400, meta.detail ? `${meta.message} (${meta.detail})` : meta.message, {
        code: meta.code,
        requestId,
      });
    }

    const forceFresh = formData.get("forceFresh") === "1";
    const buf = Buffer.from(await file.arrayBuffer());
    const enq = forceFresh
      ? await enqueueAsyncWorkbookPreview(getPool(), buf, file.name.trim(), user.id, { forceFresh: true })
      : await enqueueAsyncWorkbookPreview(getPool(), buf, file.name.trim(), user.id);

    if (!enq.ok) {
      const msg = enq.rejection.detail
        ? `${enq.rejection.message} (${enq.rejection.detail})`
        : enq.rejection.message;
      return apiError(400, msg, {
        code: enq.rejection.code,
        requestId,
      });
    }

    const message = enq.result.created
      ? "Dosya önizleme kuyruğuna alındı. Önizleme hiçbir kayıt yazmaz; içe aktarmak için raporu " +
        "inceleyip dosyayı Standart içe aktarım (V2) sayfasından onaylayın."
      : "Aynı dosya (SHA-256) için mevcut önizleme işi döndürüldü; yeni kopya iş açılmadı ve " +
        "hiçbir kayıt yazılmaz.";

    return NextResponse.json(
      {
        ok: true,
        message,
        job: enq.result,
      },
      {
        status: 202,
        headers: { [CORRELATION_HEADER]: requestId },
      },
    );
  });
}

export async function GET(request: Request) {
  return withApiHandler(request, async ({ requestId }) => {
    const user = await requireApiSession();
    if (!user) {
      return apiError(401, "Oturum açmanız gerekiyor.", { code: "unauthorized", requestId });
    }

    if (!canPerform(user.role, "import_workbook_v2")) {
      return apiError(403, "Bu oturumun katmanı içe aktarma yapamaz.", { code: "forbidden", requestId });
    }

    const url = new URL(request.url);
    const jobId = jobIdSchema.safeParse(url.searchParams.get("jobId")?.trim() ?? "");
    if (!jobId.success) {
      return apiError(400, "jobId parametresi zorunlu ve bir iş kimliği (uuid) olmalı.", {
        code: "bad_request",
        requestId,
      });
    }

    const seeAll = user.role === "finance_manager" || user.role === "admin";
    const job = await getAsyncPreviewJobStatus(getPool(), jobId.data, { id: user.id, seeAll });
    if (!job) {
      return apiError(404, "Kuyruk işi bulunamadı.", { code: "not_found", requestId });
    }

    return NextResponse.json(
      { ok: true, job },
      { headers: { [CORRELATION_HEADER]: requestId } },
    );
  });
}

export async function DELETE(request: Request) {
  return withApiHandler(request, async ({ requestId }) => {
    const forbidden = checkOrigin(request, requestId);
    if (forbidden) return forbidden;

    const user = await requireApiSession();
    if (!user) {
      return apiError(401, "Oturum açmanız gerekiyor.", { code: "unauthorized", requestId });
    }

    if (!canPerform(user.role, "import_workbook_v2")) {
      return apiError(403, "Bu oturumun katmanı içe aktarma yapamaz.", { code: "forbidden", requestId });
    }

    const url = new URL(request.url);
    const jobId = jobIdSchema.safeParse(url.searchParams.get("jobId")?.trim() ?? "");
    if (!jobId.success) {
      return apiError(400, "jobId parametresi zorunlu ve bir iş kimliği (uuid) olmalı.", {
        code: "bad_request",
        requestId,
      });
    }

    const canCancelAny = user.role === "finance_manager" || user.role === "admin";
    const res = await cancelAsyncWorkbookPreviewJob(getPool(), jobId.data, {
      id: user.id,
      canCancelAny,
    });

    if (!res.ok) {
      if (res.code === "not_found") {
        return apiError(404, "Kuyruk işi bulunamadı.", { code: "not_found", requestId });
      }
      return apiError(
        409,
        `İş artık '${res.status}' durumunda olduğundan kuyruktan iptal edilemez.`,
        { code: "conflict", requestId },
      );
    }

    return NextResponse.json(
      { ok: true, jobId: res.jobId, status: res.status },
      { headers: { [CORRELATION_HEADER]: requestId } },
    );
  });
}
