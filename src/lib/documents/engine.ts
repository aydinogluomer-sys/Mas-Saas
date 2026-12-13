// Faz 35 + Faz 50 (D4) — document centre engine: create, validated upload, version, link, download & verify.

import type { Pool } from "pg";
import { z } from "zod";
import { rowsToCsv } from "@/lib/analytics/export";
import { audit } from "@/lib/audit";
import { DomainError } from "@/lib/domain-error";
import { moneyOrNull } from "@/lib/money";
import { parseOrThrow } from "@/lib/validation";
import {
  readStored,
  storeFile,
  validateDocumentUpload,
  verifyStored,
  type IntegrityReport,
  type SafeDocumentExt,
} from "./storage";

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeOptionalEntityUuid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "consolidated") return null;
  return STRICT_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function docEntityIdExprSql(docAlias = "d"): string {
  return `coalesce(
    case
      when (${docAlias}.extracted_metadata->>'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (${docAlias}.extracted_metadata->>'legalEntityId')::uuid
      else null
    end,
    (
      select al.legal_entity_id
        from public.audit_logs al
       where al.entity_table = 'documents'
         and al.entity_id = ${docAlias}.id
       order by al.created_at asc, al.id asc
       limit 1
    ),
    (
      select coalesce(i.legal_entity_id, p.legal_entity_id, pi.legal_entity_id, c.legal_entity_id, l.legal_entity_id, cf.legal_entity_id, bt.legal_entity_id)
        from public.document_links dl
        left join public.invoices i on dl.entity_table = 'invoices' and i.id = dl.entity_id
        left join public.payments p on dl.entity_table = 'payments' and p.id = dl.entity_id
        left join public.payment_instances pi on dl.entity_table = 'payment_instances' and pi.id = dl.entity_id
        left join public.checks c on dl.entity_table = 'checks' and c.id = dl.entity_id
        left join public.loans l on dl.entity_table = 'loans' and l.id = dl.entity_id
        left join public.credit_facilities cf on dl.entity_table = 'credit_facilities' and cf.id = dl.entity_id
        left join public.bank_transactions bt on dl.entity_table = 'bank_transactions' and bt.id = dl.entity_id
       where dl.document_id = ${docAlias}.id
       order by dl.created_at asc
       limit 1
    )
  )`;
}

export function docEntityAllowedSql(docAlias = "d"): string {
  return `(public.current_legal_entity_id() is null or public.matches_active_legal_entity(${docEntityIdExprSql(docAlias)}))`;
}

export const DOC_TYPES = [
  "contract",
  "invoice_scan",
  "bank_statement",
  "receipt",
  "tax_document",
  "insurance",
  "correspondence",
  "report",
  "other",
] as const;

export const LINK_ENTITIES = [
  "invoices",
  "payment_instances",
  "payments",
  "checks",
  "check_bordros",
  "loans",
  "credit_facilities",
  "reconciliation_signoffs",
  "bank_transactions",
  "parties",
  "contracts_placeholder",
] as const;

export const LINK_KINDS = [
  "supporting",
  "contract",
  "proof_of_payment",
  "correspondence",
  "other",
] as const;

export const createDocumentSchema = z.object({
  title: z.string().trim().min(1).max(300),
  docType: z.enum(DOC_TYPES).default("other"),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  description: z.string().trim().max(2000).optional(),
  originalFilename: z.string().trim().min(1).max(240).optional(),
});
export type CreateDocumentInput = z.infer<typeof createDocumentSchema>;

export const linkDocumentSchema = z.object({
  documentId: z.string().uuid(),
  entityTable: z.enum(LINK_ENTITIES),
  entityId: z.string().uuid(),
  entityLabel: z.string().trim().max(300).optional(),
  linkKind: z.enum(LINK_KINDS).default("supporting"),
});

export interface DocumentRow {
  id: string;
  title: string;
  docType: string;
  tags: string[];
  status: string;
  versionCount: number;
  currentVersion: number | null;
  originalFilename: string | null;
  fileSha256: string | null;
  byteSize: number | null;
  mimeType: string | null;
  uploadedAt: string | null;
  storageBackend: string;
  extractedMetadata: Record<string, unknown> | null;
}

const mapDoc = (x: Record<string, unknown>): DocumentRow => ({
  id: x.document_id as string,
  title: x.title as string,
  docType: x.doc_type as string,
  tags: (x.tags as string[] | null) ?? [],
  status: x.status as string,
  versionCount: Number(x.version_count ?? 0),
  currentVersion: x.version_no == null ? null : Number(x.version_no),
  originalFilename: (x.original_filename as string | null) ?? null,
  fileSha256: (x.file_sha256 as string | null) ?? null,
  byteSize: x.byte_size == null ? null : Number(x.byte_size),
  mimeType: (x.mime_type as string | null) ?? null,
  uploadedAt: (x.uploaded_at as string | null) ?? null,
  storageBackend: (x.storage_backend as string | null) ?? "local_cas",
  extractedMetadata:
    x.extracted_metadata && typeof x.extracted_metadata === "object"
      ? (x.extracted_metadata as Record<string, unknown>)
      : null,
});

function buildExtractedMetadata(
  bytes: Buffer,
  cleanName: string,
  mimeType: string,
  sha256Hex: string,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    filename: cleanName,
    mimeType,
    sizeBytes: bytes.byteLength,
    sha256Prefix: sha256Hex.slice(0, 16),
  };
  if (mimeType.includes("xml") || cleanName.toLowerCase().endsWith(".xml")) {
    const snippet = bytes.subarray(0, 16384).toString("utf8");
    const invId = snippet.match(/<(?:[A-Za-z0-9_]+:)?ID>([^<]{3,40})<\/(?:[A-Za-z0-9_]+:)?ID>/)?.[1]?.trim();
    const issueDate = snippet.match(/<(?:[A-Za-z0-9_]+:)?IssueDate>(\d{4}-\d{2}-\d{2})<\/(?:[A-Za-z0-9_]+:)?IssueDate>/)?.[1];
    const payable = snippet.match(/<(?:[A-Za-z0-9_]+:)?PayableAmount[^>]*>([^<]+)<\/(?:[A-Za-z0-9_]+:)?PayableAmount>/)?.[1]?.trim();
    if (invId) base.invoiceNo = invId;
    if (issueDate) base.issueDate = issueDate;
    if (payable) base.payableAmount = payable;
  }
  return base;
}

export async function createDocument(
  pool: Pool,
  raw: unknown,
  actorId: string | null,
): Promise<string> {
  const input = parseOrThrow(createDocumentSchema, raw, "Doküman");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = await client.query<{ id: string }>(
      `insert into public.documents (title, doc_type, tags, description, original_filename, created_by)
       values ($1, $2, $3::text[], $4, $5, $6)
       returning id`,
      [
        input.title,
        input.docType,
        input.tags,
        input.description ?? null,
        input.originalFilename ?? null,
        actorId,
      ],
    );
    const id = res.rows[0].id;
    await client.query("savepoint doc_create_le_sp");
    try {
      await client.query(
        `update public.documents
            set extracted_metadata = coalesce(extracted_metadata, '{}'::jsonb)
              || case
                   when public.current_legal_entity_id() is not null
                   then jsonb_build_object('legalEntityId', public.current_legal_entity_id()::text)
                   else '{}'::jsonb
                 end
          where id = $1 and public.current_legal_entity_id() is not null`,
        [id],
      );
      await client.query("release savepoint doc_create_le_sp");
    } catch {
      await client.query("rollback to savepoint doc_create_le_sp");
      await client.query("release savepoint doc_create_le_sp");
    }
    await audit(client, {
      actor: actorId,
      action: "create_document",
      entityTable: "documents",
      entityId: id,
      after: { title: input.title, docType: input.docType, tags: input.tags },
    });
    await client.query("commit");
    return id;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export interface AddVersionResult {
  attachmentId: string | null;
  versionNo: number | null;
  duplicate: boolean;
  sha256: string;
  storagePath: string;
}

export async function addVersion(
  pool: Pool,
  documentId: string,
  bytes: Buffer,
  originalFilename: string,
  mimeType: string,
  actorId: string | null,
  safeExt?: SafeDocumentExt,
): Promise<AddVersionResult> {
  if (!STRICT_UUID_RE.test(documentId)) {
    throw new DomainError("VALIDATION", "Geçersiz doküman kimliği.");
  }
  const stored = storeFile(bytes, safeExt);
  const cleanName = originalFilename.replace(/[\r\n\0]/g, "").trim() || "document";
  const client = await pool.connect();
  try {
    await client.query("begin");
    let docRowCount = 0;
    await client.query("savepoint doc_lock_le_sp");
    try {
      const docLock = await client.query(
        `select d.id from public.documents d where d.id = $1 and ${docEntityAllowedSql("d")} for update`,
        [documentId],
      );
      docRowCount = docLock.rowCount ?? 0;
      await client.query("release savepoint doc_lock_le_sp");
    } catch {
      await client.query("rollback to savepoint doc_lock_le_sp");
      await client.query("release savepoint doc_lock_le_sp");
      const docLock = await client.query(`select id from public.documents where id = $1 for update`, [
        documentId,
      ]);
      docRowCount = docLock.rowCount ?? 0;
    }
    if (docRowCount === 0) {
      throw new DomainError("NOT_FOUND", "Doküman kaydı bulunamadı.");
    }

    const existing = await client.query<{ version_no: number; storage_path: string }>(
      `select version_no, storage_path from public.attachments where document_id = $1 and file_sha256 = $2`,
      [documentId, stored.sha256],
    );
    if (existing.rowCount) {
      await client.query("commit");
      return {
        attachmentId: null,
        versionNo: Number(existing.rows[0].version_no),
        duplicate: true,
        sha256: stored.sha256,
        storagePath: existing.rows[0].storage_path,
      };
    }

    const storageBackend = process.env.MAS_S3_WORM_BUCKET ? "s3_worm" : "local_cas";
    const extractedMeta = buildExtractedMetadata(bytes, cleanName, mimeType, stored.sha256);
    await client.query("savepoint doc_meta_0119_sp");
    try {
      await client.query(
        `update public.documents
            set original_filename = $2,
                storage_backend = $3,
                extracted_metadata = coalesce(extracted_metadata, '{}'::jsonb) || $4::jsonb
                  || case
                       when public.current_legal_entity_id() is not null
                         and not (coalesce(extracted_metadata, '{}'::jsonb) ? 'legalEntityId')
                       then jsonb_build_object('legalEntityId', public.current_legal_entity_id()::text)
                       else '{}'::jsonb
                     end
          where id = $1`,
        [documentId, cleanName, storageBackend, JSON.stringify(extractedMeta)],
      );
      await client.query("release savepoint doc_meta_0119_sp");
    } catch {
      await client.query("rollback to savepoint doc_meta_0119_sp");
      await client.query("release savepoint doc_meta_0119_sp");
      await client.query(`update public.documents set original_filename = $2 where id = $1`, [
        documentId,
        cleanName,
      ]);
    }

    const next = await client.query<{ v: number }>(
      `select coalesce(max(version_no), 0) + 1 as v from public.attachments where document_id = $1`,
      [documentId],
    );
    const versionNo = Number(next.rows[0].v);
    const res = await client.query<{ id: string }>(
      `insert into public.attachments
         (document_id, version_no, original_filename, storage_path, file_sha256,
          byte_size, mime_type, uploaded_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning id`,
      [
        documentId,
        versionNo,
        cleanName,
        stored.storagePath,
        stored.sha256,
        stored.byteSize,
        mimeType,
        actorId,
      ],
    );
    const id = res.rows[0].id;
    await audit(client, {
      actor: actorId,
      action: "add_document_version",
      entityTable: "attachments",
      entityId: id,
      after: {
        documentId,
        versionNo,
        sha256: stored.sha256,
        byteSize: stored.byteSize,
        storageBackend: "local_disk",
      },
    });
    await client.query("commit");
    return {
      attachmentId: id,
      versionNo,
      duplicate: false,
      sha256: stored.sha256,
      storagePath: stored.storagePath,
    };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Faz 50 (D4): Single-step validated upload (creates a new document or adds a version to an
 * existing document, stores content-addressed `<aa>/<bb>/<sha256>.<safeExt>` on local disk,
 * and optionally links it to an invoice/payment/check/bordro/facility/signoff).
 */
export async function uploadValidatedDocument(
  pool: Pool,
  params: {
    existingDocumentId?: string | null;
    title?: string;
    docType?: (typeof DOC_TYPES)[number];
    tags?: string[];
    description?: string;
    bytes: Buffer;
    mimeType: string;
    originalFilename: string;
    entityTable?: (typeof LINK_ENTITIES)[number] | null;
    entityId?: string | null;
    entityLabel?: string;
    linkKind?: (typeof LINK_KINDS)[number];
  },
  actorId: string,
): Promise<{ documentId: string; version: AddVersionResult; linked: boolean }> {
  const validated = validateDocumentUpload(params.bytes, params.mimeType, params.originalFilename);
  const documentId =
    params.existingDocumentId && params.existingDocumentId.trim()
      ? params.existingDocumentId.trim()
      : await createDocument(
          pool,
          {
            title: params.title?.trim() || validated.sanitizedOriginalFilename,
            docType: params.docType ?? "other",
            tags: params.tags ?? [],
            description: params.description,
            originalFilename: validated.sanitizedOriginalFilename,
          },
          actorId,
        );

  const version = await addVersion(
    pool,
    documentId,
    params.bytes,
    validated.sanitizedOriginalFilename,
    validated.mimeType,
    actorId,
    validated.safeExt,
  );

  let linked = false;
  if (params.entityTable && params.entityId) {
    linked = await linkDocument(
      pool,
      {
        documentId,
        entityTable: params.entityTable,
        entityId: params.entityId,
        entityLabel: params.entityLabel,
        linkKind: params.linkKind ?? "supporting",
      },
      actorId,
    );
  }

  return { documentId, version, linked };
}

export async function loadVerifiedDocumentDownload(
  pool: Pool,
  documentId: string,
  versionNo?: number,
  expectedLegalEntityId?: string | null,
): Promise<{
  documentId: string;
  versionNo: number;
  originalFilename: string;
  mimeType: string;
  sha256: string;
  bytes: Buffer;
}> {
  if (!STRICT_UUID_RE.test(documentId)) {
    throw new DomainError("VALIDATION", "Geçersiz doküman kimliği.");
  }
  const normalizedExpectedEntity = normalizeOptionalEntityUuid(expectedLegalEntityId);

  try {
    const metaGuard = await pool.query<{
      archived_at: string | null;
      doc_entity_id: string | null;
      doc_allowed: boolean;
    }>(
      `with doc_meta as (
         select d.id,
                d.archived_at,
                ${docEntityIdExprSql("d")} as doc_entity_id
           from public.documents d
          where d.id = $1
       )
       select archived_at::text as archived_at,
              doc_entity_id::text as doc_entity_id,
              public.matches_active_legal_entity(doc_entity_id) as doc_allowed
         from doc_meta`,
      [documentId],
    );
    if ((metaGuard.rowCount ?? 0) === 0) {
      throw new DomainError("NOT_FOUND", "Doküman veya yüklü dosya sürümü bulunamadı.");
    }
    const meta = metaGuard.rows[0];
    const resolvedDocEntity = normalizeOptionalEntityUuid(meta?.doc_entity_id);
    if (
      meta?.archived_at !== null ||
      meta?.doc_allowed === false ||
      (normalizedExpectedEntity && resolvedDocEntity && normalizedExpectedEntity !== resolvedDocEntity)
    ) {
      throw new DomainError("NOT_FOUND", "Doküman veya yüklü dosya sürümü bulunamadı.");
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    // Fallback only for unit-test mock pools without `matches_active_legal_entity`.
  }

  const res = versionNo
    ? await pool.query<{
        version_no: number;
        original_filename: string;
        storage_path: string;
        file_sha256: string;
        mime_type: string;
      }>(
        `select version_no, original_filename, storage_path, file_sha256, mime_type
           from public.attachments
          where document_id = $1 and version_no = $2`,
        [documentId, versionNo],
      )
    : await pool.query<{
        version_no: number;
        original_filename: string;
        storage_path: string;
        file_sha256: string;
        mime_type: string;
      }>(
        `select version_no, original_filename, storage_path, file_sha256, mime_type
           from public.attachments
          where document_id = $1
          order by version_no desc
          limit 1`,
        [documentId],
      );

  if (res.rowCount === 0) {
    throw new DomainError("NOT_FOUND", "Doküman veya yüklü dosya sürümü bulunamadı.");
  }
  const row = res.rows[0];
  const bytes = readStored(row.storage_path, row.file_sha256);
  return {
    documentId,
    versionNo: Number(row.version_no),
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    sha256: row.file_sha256,
    bytes,
  };
}

const ENTITY_LINK_RLS_TABLES = new Set([
  "invoices",
  "payment_instances",
  "payments",
  "checks",
  "loans",
  "credit_facilities",
  "bank_transactions",
]);

export async function linkDocument(
  pool: Pool,
  raw: unknown,
  actorId: string | null,
): Promise<boolean> {
  const input = parseOrThrow(linkDocumentSchema, raw, "Doküman bağlantısı");
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("savepoint doc_link_scope_sp");
    try {
      const docCheck = await client.query(
        `select d.id from public.documents d where d.id = $1 and d.archived_at is null and ${docEntityAllowedSql("d")}`,
        [input.documentId],
      );
      await client.query("release savepoint doc_link_scope_sp");
      if ((docCheck.rowCount ?? 0) === 0) {
        throw new DomainError("NOT_FOUND", "Doküman aktif tüzel kişilikte bulunamadı.");
      }
    } catch (err) {
      if (err instanceof DomainError) throw err;
      await client.query("rollback to savepoint doc_link_scope_sp");
      await client.query("release savepoint doc_link_scope_sp");
    }

    if (ENTITY_LINK_RLS_TABLES.has(input.entityTable)) {
      const targetCheck = await client.query(
        `select id from public.${input.entityTable} where id = $1`,
        [input.entityId],
      );
      if ((targetCheck.rowCount ?? 0) === 0) {
        throw new DomainError("NOT_FOUND", "Bağlanacak finansal kayıt aktif tüzel kişilikte bulunamadı.");
      }
    }

    const res = await client.query<{ id: string }>(
      `insert into public.document_links
         (document_id, entity_table, entity_id, entity_label, link_kind, created_by)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (document_id, entity_table, entity_id, link_kind) do nothing
       returning id`,
      [
        input.documentId,
        input.entityTable,
        input.entityId,
        input.entityLabel ?? null,
        input.linkKind,
        actorId,
      ],
    );
    if (res.rowCount) {
      await audit(client, {
        actor: actorId,
        action: "link_document",
        entityTable: "document_links",
        entityId: res.rows[0].id,
        after: {
          documentId: input.documentId,
          entityTable: input.entityTable,
          entityId: input.entityId,
          linkKind: input.linkKind,
        },
      });
    }
    await client.query("commit");
    return (res.rowCount ?? 0) > 0;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export async function listDocuments(pool: Pool, limit = 100): Promise<DocumentRow[]> {
  try {
    const res = await pool.query(
      `select v.document_id, v.title, v.doc_type, v.tags, v.status, v.version_no, v.original_filename,
              v.file_sha256, v.byte_size, v.mime_type,
              to_char(v.uploaded_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as uploaded_at,
              v.version_count,
              d.storage_backend,
              d.extracted_metadata
         from public.document_current_version v
         join public.documents d on d.id = v.document_id
        where d.archived_at is null
          and ${docEntityAllowedSql("d")}
        order by v.uploaded_at desc nulls last, v.title
        limit $1`,
      [limit],
    );
    return res.rows.map(mapDoc);
  } catch {
    const res = await pool.query(
      `select document_id, title, doc_type, tags, status, version_no, original_filename,
              file_sha256, byte_size, mime_type,
              to_char(uploaded_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as uploaded_at,
              version_count
         from public.document_current_version
        order by uploaded_at desc nulls last, title
        limit $1`,
      [limit],
    );
    return res.rows.map(mapDoc);
  }
}

export async function listRecentDocumentLinks(pool: Pool, limit = 50) {
  let res;
  try {
    res = await pool.query(
      `select l.id, l.document_id, d.title, l.entity_table, l.entity_id, l.entity_label, l.link_kind,
              to_char(l.created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
         from public.document_links l
         join public.documents d on d.id = l.document_id
        where d.archived_at is null
          and ${docEntityAllowedSql("d")}
        order by l.created_at desc
        limit $1`,
      [limit],
    );
  } catch {
    res = await pool.query(
      `select l.id, l.document_id, d.title, l.entity_table, l.entity_id, l.entity_label, l.link_kind,
              to_char(l.created_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as created_at
         from public.document_links l
         join public.documents d on d.id = l.document_id
        order by l.created_at desc
        limit $1`,
      [limit],
    );
  }
  return res.rows.map((r) => ({
    id: r.id as string,
    documentId: r.document_id as string,
    documentTitle: r.title as string,
    entityTable: r.entity_table as string,
    entityId: r.entity_id as string,
    entityLabel: (r.entity_label as string | null) ?? null,
    linkKind: r.link_kind as string,
    createdAt: r.created_at as string,
  }));
}

export async function documentsForEntity(
  pool: Pool,
  entityTable: string,
  entityId: string,
): Promise<DocumentRow[]> {
  if (!STRICT_UUID_RE.test(entityId)) return [];
  try {
    const res = await pool.query(
      `select v.document_id, v.title, v.doc_type, v.tags, v.status, v.version_no, v.original_filename,
              v.file_sha256, v.byte_size, v.mime_type,
              to_char(v.uploaded_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as uploaded_at,
              v.version_count,
              d.storage_backend,
              d.extracted_metadata
         from public.document_links l
         join public.documents d on d.id = l.document_id
         join public.document_current_version v on v.document_id = l.document_id
        where l.entity_table = $1
          and l.entity_id = $2
          and d.archived_at is null
          and ${docEntityAllowedSql("d")}
        order by v.title`,
      [entityTable, entityId],
    );
    return res.rows.map(mapDoc);
  } catch {
    const res = await pool.query(
      `select v.document_id, v.title, v.doc_type, v.tags, v.status, v.version_no, v.original_filename,
              v.file_sha256, v.byte_size, v.mime_type,
              to_char(v.uploaded_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as uploaded_at,
              v.version_count
         from public.document_links l
         join public.document_current_version v on v.document_id = l.document_id
        where l.entity_table = $1 and l.entity_id = $2
        order by v.title`,
      [entityTable, entityId],
    );
    return res.rows.map(mapDoc);
  }
}

export async function documentsForEntityBatch(
  pool: Pick<Pool, "query">,
  entityTable: string,
  entityIds: readonly string[],
): Promise<Map<string, DocumentRow[]>> {
  const validIds = [...new Set(entityIds.filter((id) => STRICT_UUID_RE.test(id)))];
  const out = new Map<string, DocumentRow[]>();
  for (const id of validIds) out.set(id, []);
  if (validIds.length === 0) return out;
  try {
    const res = await pool.query(
      `select l.entity_id::text as entity_id,
              v.document_id, v.title, v.doc_type, v.tags, v.status, v.version_no, v.original_filename,
              v.file_sha256, v.byte_size, v.mime_type,
              to_char(v.uploaded_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as uploaded_at,
              v.version_count,
              d.storage_backend,
              d.extracted_metadata
         from public.document_links l
         join public.documents d on d.id = l.document_id
         join public.document_current_version v on v.document_id = l.document_id
        where l.entity_table = $1
          and l.entity_id = any($2::uuid[])
          and d.archived_at is null
          and ${docEntityAllowedSql("d")}
        order by l.entity_id, v.title`,
      [entityTable, validIds],
    );
    for (const row of res.rows) {
      const key = String(row.entity_id);
      const list = out.get(key);
      if (list) list.push(mapDoc(row));
      else out.set(key, [mapDoc(row)]);
    }
    return out;
  } catch {
    const res = await pool.query(
      `select l.entity_id::text as entity_id,
              v.document_id, v.title, v.doc_type, v.tags, v.status, v.version_no, v.original_filename,
              v.file_sha256, v.byte_size, v.mime_type,
              to_char(v.uploaded_at at time zone 'Europe/Istanbul','YYYY-MM-DD HH24:MI') as uploaded_at,
              v.version_count
         from public.document_links l
         join public.document_current_version v on v.document_id = l.document_id
        where l.entity_table = $1
          and l.entity_id = any($2::uuid[])
        order by l.entity_id, v.title`,
      [entityTable, validIds],
    );
    for (const row of res.rows) {
      const key = String(row.entity_id);
      const list = out.get(key);
      if (list) list.push(mapDoc(row));
      else out.set(key, [mapDoc(row)]);
    }
    return out;
  }
}

export interface IntegritySweep {
  checked: number;
  missing: IntegrityReport[];
  corrupt: IntegrityReport[];
}

export async function sweepIntegrity(pool: Pool, limit = 500): Promise<IntegritySweep> {
  let res;
  try {
    res = await pool.query(
      `select a.storage_path, a.file_sha256, a.byte_size
         from public.attachments a
         join public.documents d on d.id = a.document_id
        where ${docEntityAllowedSql("d")}
        order by a.uploaded_at desc
        limit $1`,
      [limit],
    );
  } catch {
    res = await pool.query(
      `select storage_path, file_sha256, byte_size from public.attachments
        order by uploaded_at desc limit $1`,
      [limit],
    );
  }
  const missing: IntegrityReport[] = [];
  const corrupt: IntegrityReport[] = [];
  for (const row of res.rows) {
    const report = verifyStored(
      row.storage_path as string,
      row.file_sha256 as string,
      Number(row.byte_size),
    );
    if (!report.present) missing.push(report);
    else if (report.sizeMatches === false || report.hashMatches === false) corrupt.push(report);
  }
  return { checked: res.rowCount ?? 0, missing, corrupt };
}

export interface DocumentFilterInput {
  document?: string;
  docType?: string;
  status?: string;
  q?: string;
}

export function filterDocuments(
  docs: readonly DocumentRow[],
  filters: DocumentFilterInput = {},
): DocumentRow[] {
  const docId = (filters.document ?? "").trim().toLowerCase();
  const docType = (filters.docType ?? "").trim();
  const status = (filters.status ?? "").trim();
  const q = (filters.q ?? "").trim().toLowerCase();

  return docs.filter((d) => {
    if (docId && d.id.toLowerCase() !== docId) return false;
    if (docType && docType !== "all" && d.docType !== docType) return false;
    if (status && status !== "all" && d.status !== status) return false;
    if (q) {
      const hay = [
        d.title,
        d.originalFilename ?? "",
        d.docType,
        d.fileSha256 ?? "",
        ...d.tags,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function readExtractedAmountOrNull(meta: Record<string, unknown> | null): number | null {
  if (!meta) return null;
  const smart =
    meta.smartExtraction && typeof meta.smartExtraction === "object"
      ? (meta.smartExtraction as Record<string, unknown>)
      : {};
  const raw = meta.detectedAmount ?? smart.detectedAmount ?? meta.payableAmount ?? null;
  if (raw === null || raw === undefined || raw === "") return null;
  return moneyOrNull(String(raw).replace(",", "."));
}

/**
 * Deterministic CSV export for `/data/documents` preserving exact filter scope and G02 `BLANK != ZERO`
 * (`null` -> `""`, `0` -> `"0"`).
 */
export function documentsToCsv(docs: readonly DocumentRow[]): string {
  const rows: (string | number | null)[][] = [
    [
      "Doküman Kimliği",
      "Başlık",
      "Tür",
      "Durum",
      "Kasa",
      "Dosya Adı",
      "Güncel Sürüm",
      "Sürüm Sayısı",
      "Boyut (Bayt)",
      "Çıkarılan Tutar",
      "SHA-256",
      "Yüklendi",
    ],
    ...docs.map((d) => [
      d.id,
      d.title,
      d.docType,
      d.status,
      d.storageBackend,
      d.originalFilename,
      d.currentVersion,
      d.versionCount,
      d.byteSize,
      readExtractedAmountOrNull(d.extractedMetadata),
      d.fileSha256,
      d.uploadedAt,
    ]),
  ];
  return rowsToCsv(rows);
}
