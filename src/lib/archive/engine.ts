import type { Pool, PoolClient } from "pg";
import { rowsToCsv } from "@/lib/analytics/export";
import { audit } from "@/lib/audit";
import { isPgPeriodLockedError, PERIOD_LOCKED_USER_MESSAGE } from "@/lib/cashflow/period-lock";
import { docEntityAllowedSql } from "@/lib/documents/engine";
import { DomainError } from "@/lib/domain-error";

export type ArchiveEntity =
  | "payments"
  | "checks"
  | "loans"
  | "invoices"
  | "credit_facilities"
  | "parties"
  | "cash_accounts"
  | "documents"
  | "scenario_runs"
  | "external_assumptions"
  | "action_items";

const ALLOWED = new Set<ArchiveEntity>([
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
]);

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ArchiveRecord {
  entityTable: ArchiveEntity;
  id: string;
  label: string;
  archivedAt: string;
  reason: string | null;
  sourceLinked: boolean;
  restoreHref: string;
}

const assertEntity = (entity: string): ArchiveEntity => {
  if (!ALLOWED.has(entity as ArchiveEntity)) {
    throw new DomainError("VALIDATION_ERROR", "Desteklenmeyen arşiv türü.");
  }
  return entity as ArchiveEntity;
};

const assertUuid = (id: string): string => {
  const clean = String(id ?? "").trim();
  if (!STRICT_UUID_RE.test(clean)) {
    throw new DomainError("VALIDATION_ERROR", "Geçersiz kayıt kimliği.");
  }
  return clean;
};

function partyArchiveEntityScopeSql(alias = "p"): string {
  return `(
    public.current_legal_entity_id() is null
    or exists (select 1 from public.invoices inv where inv.party_id = ${alias}.id)
    or exists (select 1 from public.payments pay where pay.provider_party_id = ${alias}.id)
    or exists (select 1 from public.checks chk where chk.payee_party_id = ${alias}.id or chk.payer_party_id = ${alias}.id)
    or exists (select 1 from public.loans ln where ln.lender_party_id = ${alias}.id)
    or exists (select 1 from public.credit_facilities cf where cf.lender_party_id = ${alias}.id)
    or public.matches_active_legal_entity(
      (
        select al.legal_entity_id
          from public.audit_logs al
         where al.entity_table = 'parties'
           and al.entity_id = ${alias}.id
         order by al.created_at asc, al.id asc
         limit 1
      )
    )
  )`;
}

function auditOwnedEntityScopeSql(entityTable: string, idExpr: string): string {
  return `(
    public.current_legal_entity_id() is null
    or public.matches_active_legal_entity(
      (
        select al.legal_entity_id
          from public.audit_logs al
         where al.entity_table = '${entityTable}'
           and al.entity_id = ${idExpr}
         order by al.created_at asc, al.id asc
         limit 1
      )
    )
  )`;
}

function entityScopeGuardForRowSql(entity: ArchiveEntity, alias = "t"): string | null {
  switch (entity) {
    case "documents":
      return docEntityAllowedSql(alias);
    case "parties":
      return partyArchiveEntityScopeSql(alias);
    case "scenario_runs":
      return `(
        public.current_legal_entity_id() is null
        or public.matches_active_legal_entity(
          coalesce(
            (
              select al.legal_entity_id
                from public.audit_logs al
               where al.entity_table = 'scenario_runs'
                 and al.entity_id = ${alias}.id
               order by al.created_at asc, al.id asc
               limit 1
            ),
            (
              select al.legal_entity_id
                from public.audit_logs al
               where al.entity_table = 'scenarios'
                 and al.entity_id = ${alias}.scenario_id
               order by al.created_at asc, al.id asc
               limit 1
            )
          )
        )
      )`;
    case "external_assumptions":
      return auditOwnedEntityScopeSql("external_assumptions", `${alias}.id`);
    case "action_items":
      return auditOwnedEntityScopeSql("action_items", `${alias}.id`);
    default:
      // payments, checks, loans, invoices, credit_facilities, cash_accounts have PG 0122 RESTRICTIVE RLS.
      return null;
  }
}

async function lockEntityScopedRow(
  client: PoolClient,
  entity: ArchiveEntity,
  id: string,
): Promise<Record<string, unknown>> {
  const extraPred = entityScopeGuardForRowSql(entity, "t");
  if (extraPred) {
    await client.query("savepoint archive_scope_sp");
    try {
      const scoped = await client.query(
        `select t.* from public.${entity} t where t.id = $1 and ${extraPred} for update`,
        [id],
      );
      await client.query("release savepoint archive_scope_sp");
      if (scoped.rowCount !== 1) throw new DomainError("NOT_FOUND", "Kayıt bulunamadı.");
      return scoped.rows[0] as Record<string, unknown>;
    } catch (err) {
      if (err instanceof DomainError) throw err;
      await client.query("rollback to savepoint archive_scope_sp");
      await client.query("release savepoint archive_scope_sp");
    }
  }
  const before = await client.query(`select * from public.${entity} where id=$1 for update`, [id]);
  if (before.rowCount !== 1) throw new DomainError("NOT_FOUND", "Kayıt bulunamadı.");
  return before.rows[0] as Record<string, unknown>;
}

function translateArchiveDbError(err: unknown): never {
  if (isPgPeriodLockedError(err)) {
    throw new DomainError("CONFLICT", PERIOD_LOCKED_USER_MESSAGE);
  }
  const code = (err as { code?: string } | null)?.code;
  if (code === "42501") {
    throw new DomainError("FORBIDDEN", "Bu arşiv işlemi için yetkiniz yok.");
  }
  throw err;
}

export async function archiveRecord(
  pool: Pool,
  entityRaw: string,
  idRaw: string,
  reason: string,
  actorId: string,
  actorDisplayName: string,
) {
  const entity = assertEntity(entityRaw);
  const id = assertUuid(idRaw);
  const effectiveReason = reason?.trim() || "Arşivlendi";
  const effectiveActor = actorDisplayName?.trim() || "Sistem";
  const client = await pool.connect();
  try {
    await client.query("begin");
    const beforeRow = await lockEntityScopedRow(client, entity, id);
    const statusClause =
      entity === "payments" || entity === "documents" ? ",status='archived'" : "";
    const upd = await client.query(
      `update public.${entity}
       set archived_at=now(),archive_reason=$2,archived_by_label=$3${statusClause}
       where id=$1`,
      [id, effectiveReason, effectiveActor],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "Kayıt arşivlenemedi veya yetkiniz yok.");
    }

    let cancelledFutureInstances = 0;
    if (entity === "payments") {
      const cancelRes = await client.query(
        `update public.payment_instances
            set status = 'cancelled',
                cancelled_at = now(),
                cancel_reason = $2,
                paid_at = null,
                paid_amount = null
          where payment_id = $1
            and status in ('planned', 'unpaid', 'late', 'unknown')
            and due_date >= current_date`,
        [id, `Ana ödeme kalemi arşivlendi: ${effectiveReason}`],
      );
      cancelledFutureInstances = cancelRes.rowCount ?? 0;
    }

    await audit(client, {
      actor: actorId,
      action: "archive_record",
      entityTable: entity,
      entityId: id,
      before: beforeRow,
      after: {
        archived: true,
        reason: effectiveReason,
        actor: effectiveActor,
        ...(entity === "payments" ? { cancelledFutureInstances } : {}),
      },
    });
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    translateArchiveDbError(error);
  } finally {
    client.release();
  }
}

export async function restoreRecord(pool: Pool, entityRaw: string, idRaw: string, actorId: string) {
  const entity = assertEntity(entityRaw);
  const id = assertUuid(idRaw);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const actorRes = await client.query<{ role: string; display_name: string }>(
      `select role::text as role, display_name
         from public.users
        where id = $1 and is_active = true
        limit 1`,
      [actorId],
    );
    if (
      actorRes.rowCount === 1 &&
      actorRes.rows[0].role !== "admin" &&
      actorRes.rows[0].role !== "finance_manager"
    ) {
      throw new DomainError(
        "FORBIDDEN",
        "Arşivden geri yükleme işlemi yalnız admin veya finans müdürü tarafından yapılabilir.",
      );
    }
    const beforeRow = await lockEntityScopedRow(client, entity, id);
    await client.query("select set_config('app.allow_archive_restore', 'true', true)");
    const statusClause =
      entity === "payments" || entity === "documents" ? ",status='active'" : "";
    const upd = await client.query(
      `update public.${entity}
       set archived_at=null,archive_reason=null,archived_by_label=null${statusClause}
       where id=$1`,
      [id],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "Kayıt geri yüklenemedi veya yetkiniz yok.");
    }
    await audit(client, {
      actor: actorId,
      action: "restore_record",
      entityTable: entity,
      entityId: id,
      before: beforeRow,
      after: { archived: false, controlledRestore: true },
    });
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    translateArchiveDbError(error);
  } finally {
    client.release();
  }
}

function buildArchiveQueries(scoped: boolean): Record<ArchiveEntity, string> {
  return {
    payments: `select 'payments' entity_table,id,name label,archived_at,archive_reason,
      (source_row_id is not null) source_linked,'/payments/archive' restore_href
      from public.payments where archived_at is not null`,
    checks: `select 'checks' entity_table,id,coalesce(counterparty_label,serial_no,'Çek') label,
      archived_at,archive_reason,(source_row_id is not null) source_linked,'/finance/archive' restore_href
      from public.checks where archived_at is not null`,
    loans: `select 'loans' entity_table,id,name label,archived_at,archive_reason,
      (source_workbook_id is not null) source_linked,'/finance/archive' restore_href
      from public.loans where archived_at is not null`,
    invoices: `select 'invoices' entity_table,id,invoice_no label,archived_at,archive_reason,
      (source_document_id is not null) source_linked,'/finance/archive' restore_href
      from public.invoices where archived_at is not null`,
    credit_facilities: `select 'credit_facilities' entity_table,id,name label,archived_at,archive_reason,
      false source_linked,'/finance/archive' restore_href
      from public.credit_facilities where archived_at is not null`,
    parties: `select 'parties' entity_table,p.id,p.name label,p.archived_at,p.archive_reason,
      false source_linked,'/finance/archive' restore_href
      from public.parties p where p.archived_at is not null${scoped ? ` and ${partyArchiveEntityScopeSql("p")}` : ""}`,
    cash_accounts: `select 'cash_accounts' entity_table,id,name label,archived_at,archive_reason,
      false source_linked,'/finance/archive' restore_href
      from public.cash_accounts where archived_at is not null`,
    documents: `select 'documents' entity_table,d.id,d.title label,d.archived_at,d.archive_reason,
      false source_linked,'/system/archive' restore_href
      from public.documents d where d.archived_at is not null${scoped ? ` and ${docEntityAllowedSql("d")}` : ""}`,
    scenario_runs: `select 'scenario_runs' entity_table,r.id,s.name label,r.archived_at,r.archive_reason,
      false source_linked,'/scenarios/history' restore_href
      from public.scenario_runs r join public.scenarios s on s.id=r.scenario_id
      where r.archived_at is not null${scoped ? ` and ${entityScopeGuardForRowSql("scenario_runs", "r")}` : ""}`,
    external_assumptions: `select 'external_assumptions' entity_table,ea.id,ea.label,ea.archived_at,ea.archive_reason,
      false source_linked,'/data/assumptions' restore_href
      from public.external_assumptions ea where ea.archived_at is not null${scoped ? ` and ${auditOwnedEntityScopeSql("external_assumptions", "ea.id")}` : ""}`,
    action_items: `select 'action_items' entity_table,ai.id,ai.title label,ai.archived_at,ai.archive_reason,
      false source_linked,'/insights/tasks' restore_href
      from public.action_items ai where ai.archived_at is not null${scoped ? ` and ${auditOwnedEntityScopeSql("action_items", "ai.id")}` : ""}`,
  };
}

export async function listArchive(
  pool: Pool,
  entity?: ArchiveEntity,
  search = "",
): Promise<ArchiveRecord[]> {
  if (entity !== undefined && entity !== ("" as ArchiveEntity)) {
    assertEntity(entity);
  }
  const effectiveEntity = entity && ALLOWED.has(entity) ? entity : undefined;
  const runQuery = async (scoped: boolean) => {
    const queries = buildArchiveQueries(scoped);
    const selected = effectiveEntity ? [queries[effectiveEntity]] : Object.values(queries);
    return pool.query(
      `select entity_table,id,label,to_char(archived_at,'YYYY-MM-DD HH24:MI') archived_at,
         archive_reason,source_linked,restore_href
       from (${selected.join(" union all ")}) archive_rows
       where ($1='' or label ilike '%'||$1||'%' or coalesce(archive_reason,'') ilike '%'||$1||'%')
       order by archived_at desc, id desc`,
      [search.trim()],
    );
  };

  let result;
  try {
    result = await runQuery(true);
  } catch (err) {
    if ((err as { code?: string })?.code === "42883") {
      result = await runQuery(false);
    } else {
      throw err;
    }
  }

  return result.rows.map((row) => ({
    entityTable: row.entity_table,
    id: row.id,
    label: row.label,
    archivedAt: row.archived_at,
    reason: row.archive_reason ?? null,
    sourceLinked: Boolean(row.source_linked),
    restoreHref: row.restore_href,
  }));
}

/**
 * Deterministic CSV export for `/finance/archive` and `/system/archive` preserving exact filter
 * scope and G02 `BLANK != ZERO` (`null` -> `""`, `0` -> `"0"`).
 */
export function archiveRecordsToCsv(rows: readonly ArchiveRecord[]): string {
  return rowsToCsv([
    ["Varlık Tablosu", "Kayıt Kimliği", "Başlık / Etiket", "Arşiv Zamanı", "Arşiv Gerekçesi", "Kaynak Bağlantılı", "Geri Yükleme Rotası"],
    ...rows.map((r) => [
      r.entityTable,
      r.id,
      r.label,
      r.archivedAt,
      r.reason,
      r.sourceLinked ? 1 : 0,
      r.restoreHref,
    ]),
  ]);
}
