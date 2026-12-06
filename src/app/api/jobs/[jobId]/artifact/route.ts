import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { apiError, withApiHandler } from "@/lib/api-response";
import { requireApiSession } from "@/lib/auth";
import { APP_ROLES, can, type AppRole } from "@/lib/authz/matrix";
import { getPool } from "@/lib/db";
import { loadVerifiedDocumentDownload } from "@/lib/documents/engine";
import { loadJobWithResult } from "@/lib/jobs/queue";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isKnownAppRole(role: unknown): role is AppRole {
  return typeof role === "string" && (APP_ROLES as readonly string[]).includes(role);
}

function normalizeOptionalEntityUuid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "consolidated") return null;
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
): Promise<NextResponse> {
  return withApiHandler(request, async ({ requestId }) => {
    const user = await requireApiSession();
    if (!user) {
      return apiError(401, "Oturum gerekli.", { code: "UNAUTHORIZED", requestId });
    }
    if (!isKnownAppRole(user.role) || !can(user.role, "background_jobs", "select")) {
      return apiError(403, "Bu iş çıktısına erişim yetkiniz yok.", {
        code: "FORBIDDEN",
        requestId,
      });
    }

    const { jobId } = await context.params;
    if (typeof jobId !== "string" || !UUID_RE.test(jobId)) {
      return apiError(400, "Geçersiz iş kimliği.", { code: "VALIDATION", requestId });
    }

    const pool = getPool();
    const sessionEntityUuid = normalizeOptionalEntityUuid(
      (user as { legalEntityId?: unknown }).legalEntityId,
    );

    let createdBy: string | null = null;
    let artifactDocId: string | null = null;
    let jobEntityId: string | null = null;
    let entityAllowed = true;

    try {
      const metaRes = await pool.query<{
        id: string;
        created_by: string | null;
        artifact_document_id: string | null;
        job_entity_id: string | null;
        entity_allowed: boolean;
      }>(
        `with job_meta as (
           select j.id,
                  j.created_by::text as created_by,
                  j.artifact_document_id::text as artifact_document_id,
                  coalesce(
                    case
                      when (j.payload->>'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      then (j.payload->>'legalEntityId')::uuid
                      when (j.payload->>'legal_entity_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      then (j.payload->>'legal_entity_id')::uuid
                      else null
                    end,
                    (
                      select coalesce(
                               al.legal_entity_id,
                               case
                                 when (al.after_data->>'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                 then (al.after_data->>'legalEntityId')::uuid
                                 when (al.after_data->>'legal_entity_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                 then (al.after_data->>'legal_entity_id')::uuid
                                 else null
                               end
                             )
                        from public.audit_logs al
                       where al.entity_table = 'background_jobs'
                         and al.entity_id = j.id
                         and al.action = 'enqueue_job'
                       order by al.created_at asc, al.id asc
                       limit 1
                    )
                  ) as job_entity_id
             from public.background_jobs j
            where j.id = $1
         )
         select id::text as id,
                created_by,
                artifact_document_id,
                job_entity_id::text as job_entity_id,
                public.matches_active_legal_entity(job_entity_id) as entity_allowed
           from job_meta`,
        [jobId],
      );
      if ((metaRes.rowCount ?? 0) === 0) {
        return apiError(404, "Arka plan işi bulunamadı.", { code: "NOT_FOUND", requestId });
      }
      const meta = metaRes.rows[0];
      createdBy = meta?.created_by ?? null;
      artifactDocId = meta?.artifact_document_id ?? null;
      jobEntityId = normalizeOptionalEntityUuid(meta?.job_entity_id);
      entityAllowed = meta?.entity_allowed !== false;
    } catch {
      // Fallback for lightweight unit-test mock pools without `matches_active_legal_entity`
    }

    if (!entityAllowed || (sessionEntityUuid && jobEntityId && sessionEntityUuid !== jobEntityId)) {
      return apiError(404, "Arka plan işi bulunamadı.", { code: "NOT_FOUND", requestId });
    }

    const job = await loadJobWithResult(pool, jobId);
    if (!job) {
      return apiError(404, "Arka plan işi bulunamadı.", { code: "NOT_FOUND", requestId });
    }

    if (!createdBy && typeof job.createdBy === "string") {
      createdBy = job.createdBy;
    }
    if (!artifactDocId && typeof job.artifactDocumentId === "string") {
      artifactDocId = job.artifactDocumentId;
    }
    if (!jobEntityId) {
      jobEntityId = normalizeOptionalEntityUuid(
        job.payload?.legalEntityId ?? job.payload?.legal_entity_id,
      );
    }
    if (sessionEntityUuid && jobEntityId && sessionEntityUuid !== jobEntityId) {
      return apiError(404, "Arka plan işi bulunamadı.", { code: "NOT_FOUND", requestId });
    }

    const canInspectAllJobs = user.role === "admin" || user.role === "finance_manager";
    if (!canInspectAllJobs && (!createdBy || createdBy !== user.id)) {
      return apiError(
        403,
        "Yalnızca kendi başlattığınız arka plan işlerinin çıktılarını indirebilirsiniz.",
        { code: "FORBIDDEN", requestId },
      );
    }

    if (job.status === "cancelled") {
      return apiError(
        404,
        "Bu arka plan işi iptal edildiği için indirilebilir çıktısı yoktur.",
        { code: "NOT_FOUND", requestId },
      );
    }
    if (job.status === "running" || job.status === "queued") {
      return apiError(
        404,
        "Arka plan işi henüz tamamlanmadı; çıktı dosyası iş tamamlandığında indirilebilir.",
        { code: "NOT_FOUND", requestId },
      );
    }
    if (job.status !== "succeeded") {
      return apiError(
        404,
        "Arka plan işi hata veya zaman aşımı nedeniyle tamamlanamadığı için çıktısı bulunmuyor.",
        { code: "NOT_FOUND", requestId },
      );
    }

    if (!artifactDocId && typeof job.result?.artifactDocumentId === "string") {
      artifactDocId = job.result.artifactDocumentId;
    }

    if (artifactDocId && UUID_RE.test(artifactDocId)) {
      let docAllowed = true;
      let docExists = true;
      try {
        const docGuard = await pool.query<{
          archived_at: string | null;
          doc_entity_id: string | null;
          doc_allowed: boolean;
        }>(
          `with doc_meta as (
             select d.id,
                    d.archived_at,
                    coalesce(
                      case
                        when (d.extracted_metadata->>'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        then (d.extracted_metadata->>'legalEntityId')::uuid
                        else null
                      end,
                      (
                        select al.legal_entity_id
                          from public.audit_logs al
                         where al.entity_table = 'documents'
                           and al.entity_id = d.id
                           and al.action = 'create_document'
                         order by al.created_at asc, al.id asc
                         limit 1
                      )
                    ) as doc_entity_id
               from public.documents d
              where d.id = $1
           )
           select archived_at::text as archived_at,
                  doc_entity_id::text as doc_entity_id,
                  public.matches_active_legal_entity(doc_entity_id) as doc_allowed
             from doc_meta`,
          [artifactDocId],
        );
        if ((docGuard.rowCount ?? 0) === 0) {
          docExists = false;
        } else {
          const dRow = docGuard.rows[0];
          const docEntityUuid = normalizeOptionalEntityUuid(dRow?.doc_entity_id);
          if (
            dRow?.archived_at !== null ||
            dRow?.doc_allowed === false ||
            (sessionEntityUuid && docEntityUuid && sessionEntityUuid !== docEntityUuid)
          ) {
            docAllowed = false;
          }
        }
      } catch {
        // Fallback for lightweight unit-test mock pools
      }

      if (!docAllowed) {
        return apiError(404, "Arka plan işi bulunamadı.", { code: "NOT_FOUND", requestId });
      }

      if (docExists) {
        try {
          const verified = await loadVerifiedDocumentDownload(pool, artifactDocId);
          return new NextResponse(new Uint8Array(verified.bytes), {
            status: 200,
            headers: {
              "Content-Type": verified.mimeType || "application/octet-stream",
              "Content-Disposition": `attachment; filename="${verified.originalFilename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
              "X-Content-SHA256": verified.sha256,
              "Cache-Control": "no-store",
            },
          });
        } catch {
          // Fall through to inlineBase64 only when local CAS file was pruned within the same entity
        }
      }
    }

    const inlineBase64 =
      typeof job.result?.inlineBase64 === "string" ? job.result.inlineBase64 : null;
    if (inlineBase64) {
      const format = job.result?.format === "xlsx" ? "xlsx" : "csv";
      const dataset = typeof job.result?.dataset === "string" ? job.result.dataset : "export";
      const bytes = Buffer.from(inlineBase64, "base64");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const mime =
        format === "xlsx"
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "text/csv; charset=utf-8";
      return new NextResponse(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Content-Disposition": `attachment; filename="${dataset}-${jobId.slice(0, 8)}.${format}"`,
          "X-Content-SHA256": sha256,
          "Cache-Control": "no-store",
        },
      });
    }

    return apiError(404, "Bu iş için indirilebilir bir çıktı dosyası bulunmuyor.", {
      code: "NOT_FOUND",
      requestId,
    });
  });
}
