import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { APP_ROLES, can, ROLE_LABEL, type AppRole } from "@/lib/authz/matrix";
import { DomainError } from "@/lib/domain-error";
import { parseOrThrow } from "@/lib/validation";
import {
  FOUR_WAY_ROUNDING_TOLERANCE_TRY,
  loadFourWaySubledgerHealth,
} from "./four-way-health";

export const RECONCILIATION_SCOPES = [
  "bank_cash",
  "ar_ap",
  "workbook_source",
  "trial_balance",
] as const;
export type ReconciliationScope = (typeof RECONCILIATION_SCOPES)[number];

export const RECONCILIATION_SCOPE_LABEL: Record<ReconciliationScope, string> = {
  bank_cash: "Banka ve Kasa Mutabakatı",
  ar_ap: "Cari Alacak / Borç (AR/AP)",
  workbook_source: "Çalışma Kitabı ↔ Uygulama Nakit",
  trial_balance: "Yönetim Defteri ↔ Yasal Mizan",
};

export const SIGN_OFF_ALLOWED_ROLES: readonly AppRole[] = [
  "finance_approver",
  "finance_manager",
  "admin",
] as const;

export const RECONCILIATION_GOVERNANCE_RULES = Object.freeze({
  roundingToleranceTry: FOUR_WAY_ROUNDING_TOLERANCE_TRY,
  roundingPolicy: "FLAG_NEVER_MUTATE" as const,
  signOffAllowedRoles: SIGN_OFF_ALLOWED_ROLES,
  signOffDeniedRoles: ["viewer", "finance_operator"] as const,
  cleanSignOffRule:
    "Temiz imza (signed_clean) yalnız canlı sunucu doğrulamasında 0 maddi fark, 0 tanımsız açılış (FIN-03), 0 geçici kur (provisional_fx) ve mizan kapsamında kendi içinde dengeli 0 fark grubu olduğunda kabul edilir.",
  exceptionSignOffRule:
    "İstisnalı imza (signed_with_exceptions) açık fark adedini sunucu ölçümünün altına düşüremez ve zorunlu yazılı gerekçe ile append-only kaydedilir.",
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DB_ROLE_TO_APP_ROLE: Record<string, AppRole> = {
  mas_radar_viewer: "viewer",
  mas_radar_finance_operator: "finance_operator",
  mas_radar_finance_approver: "finance_approver",
  mas_radar_finance_manager: "finance_manager",
  mas_radar_admin: "admin",
};

/**
 * RBAC gate for period reconciliation sign-off (`F0.4` & `F4.4`):
 * Requires both evidence insert capability (`reconciliation_signoffs`) AND second-eye/manager
 * approval capability (`approvals.update`), denying `viewer` and `finance_operator`.
 */
export function canSignOffReconciliation(role: AppRole): boolean {
  return can(role, "reconciliation_signoffs", "insert") && can(role, "approvals", "update");
}

export const signOffReconciliationSchema = z.object({
  periodMonth: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/, "Dönem YYYY-AA veya YYYY-AA-01 olmalı"),
  scope: z.enum(RECONCILIATION_SCOPES),
  status: z.enum(["signed_clean", "signed_with_exceptions"]),
  openExceptionCount: z.coerce.number().int().min(0).default(0),
  notes: z.string().trim().max(1500).optional(),
});

export const createReconciliationTaskSchema = z.object({
  title: z.string().trim().min(3, "Görev başlığı en az 3 karakter olmalı").max(240),
  severity: z.enum(["low", "medium", "high", "critical"]).default("high"),
  owner: z.string().trim().min(2).max(120).optional(),
  ownerUserId: z.uuid().nullable().optional(),
  sourceHref: z.string().trim().max(240).optional(),
  dueDate: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
    .nullable()
    .optional(),
  relatedEntityTable: z.string().trim().max(80).nullable().optional(),
  relatedEntityId: z.uuid().nullable().optional(),
  note: z.string().trim().max(1500).optional(),
});

export function normalizePeriodMonth(raw: string): string {
  const ym = raw.trim().slice(0, 7);
  return `${ym}-01`;
}

function sequentialClientPoolAdapter(client: PoolClient): Pool {
  let queue: Promise<unknown> = Promise.resolve();
  const runQuery = (sql: string, params?: unknown[]): Promise<QueryResult<QueryResultRow>> => {
    const exec = () =>
      params !== undefined ? client.query(sql, params) : client.query(sql);
    const next = queue.then(exec, exec);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  return {
    query: runQuery,
  } as unknown as Pool;
}

async function resolveAndAuthorizeSignOffRole(
  client: PoolClient,
  actorId: string,
  explicitRole?: AppRole,
): Promise<AppRole> {
  if (!UUID_RE.test(actorId)) {
    throw new DomainError("FORBIDDEN", "Mutabakat imzası için geçerli kullanıcı kimliği zorunludur.");
  }

  if (explicitRole !== undefined) {
    if (!(APP_ROLES as readonly string[]).includes(explicitRole) || !canSignOffReconciliation(explicitRole)) {
      const label = (APP_ROLES as readonly string[]).includes(explicitRole)
        ? ROLE_LABEL[explicitRole]
        : String(explicitRole);
      throw new DomainError(
        "FORBIDDEN",
        `Dönem mutabakatı imzalama yetkisi bulunmuyor (${label}); yalnız finans onaylayıcı, finans yöneticisi veya yönetici imzalayabilir.`,
      );
    }
  }

  const userRes = await client.query<{ role: string }>(
    `select role::text as role from public.users where id = $1::uuid limit 1`,
    [actorId],
  );
  let resolvedRole: AppRole | null = null;
  const dbUserRole = userRes.rows[0]?.role;
  if (dbUserRole && (APP_ROLES as readonly string[]).includes(dbUserRole)) {
    resolvedRole = dbUserRole as AppRole;
  } else {
    const sessRes = await client.query<{ db_role: string; app_user: string | null }>(
      `select current_user::text as db_role, public.current_app_user()::text as app_user`,
    );
    const dbRoleName = sessRes.rows[0]?.db_role ?? "";
    const mapped = DB_ROLE_TO_APP_ROLE[dbRoleName];
    if (mapped && !sessRes.rows[0]?.app_user) {
      resolvedRole = mapped;
    }
  }

  if (!resolvedRole) {
    throw new DomainError("FORBIDDEN", "İmza atan kullanıcının rolü doğrulanamadı.");
  }

  if (!canSignOffReconciliation(resolvedRole)) {
    throw new DomainError(
      "FORBIDDEN",
      `Dönem mutabakatı imzalama yetkisi bulunmuyor (${ROLE_LABEL[resolvedRole]}); yalnız finans onaylayıcı, finans yöneticisi veya yönetici imzalayabilir.`,
    );
  }

  return resolvedRole;
}

async function resolveEffectiveLegalEntityId(client: PoolClient): Promise<string | null> {
  const res = await client.query<{ entity_id: string | null }>(
    `select coalesce(
              public.current_legal_entity_id(),
              (select id from public.legal_entities where is_default = true limit 1)
            )::text as entity_id`,
  );
  return res.rows[0]?.entity_id ?? null;
}

export interface LiveScopeVerification {
  liveExceptionCount: number;
  reasons: string[];
}

export async function verifyLiveReconciliationScope(
  client: PoolClient,
  scope: ReconciliationScope,
  periodMonth: string,
): Promise<LiveScopeVerification> {
  const reasons: string[] = [];
  let liveExceptionCount = 0;

  if (scope === "bank_cash" || scope === "ar_ap") {
    const adapter = sequentialClientPoolAdapter(client);
    const fourWay = await loadFourWaySubledgerHealth(adapter);

    if (fourWay.failedCount > 0) {
      liveExceptionCount += fourWay.failedCount;
      reasons.push(`${fourWay.failedCount} alt-defter mutabakat sorgusu başarısız oldu (query_failed).`);
    }
    if (fourWay.unknownCount > 0 || fourWay.fxSummary.fxUnknownOpeningCount > 0) {
      const unkTotal = fourWay.unknownCount + fourWay.fxSummary.fxUnknownOpeningCount;
      liveExceptionCount += unkTotal;
      reasons.push(
        `FIN-03: Açılış bakiyesi tanımsız aktif kasa/banka hesabı bulunuyor (TRY: ${fourWay.unknownCount}, Döviz: ${fourWay.fxSummary.fxUnknownOpeningCount}).`,
      );
    }
    const pureDivergentPillars = fourWay.pillars.filter((p) => p.status === "divergent");
    if (pureDivergentPillars.length > 0) {
      liveExceptionCount += pureDivergentPillars.length;
      reasons.push(
        `4 yönlü alt-defter ↔ yönetim defteri arasında ${pureDivergentPillars.length} sütunda maddi fark var (${pureDivergentPillars.map((p) => p.tdhpCodes).join(", ")}).`,
      );
    }
    if (fourWay.fxSummary.provisionalFxEntryCount > 0) {
      liveExceptionCount += fourWay.fxSummary.provisionalFxEntryCount;
      reasons.push(
        `TCMB kuru bekleyen ${fourWay.fxSummary.provisionalFxEntryCount} adet geçici döviz (provisional_fx) fişi açık.`,
      );
    }
    return { liveExceptionCount, reasons };
  }

  if (scope === "trial_balance") {
    const tbRes = await client.query<{
      run_id: string;
      is_self_balanced: boolean;
      discrepancy_group_count: number;
    }>(
      `select r.id::text as run_id,
              tb.is_self_balanced,
              r.discrepancy_group_count
         from public.trial_balance_reconciliation_runs r
         join public.statutory_trial_balances tb on tb.id = r.statutory_trial_balance_id
        where date_trunc('month', r.as_of_date)::date = $1::date
          and coalesce(
                public.matches_active_legal_entity(
                  coalesce(
                    (
                      select coalesce(
                               nullif(al.after_data->>'legalEntityId', '')::uuid,
                               al.legal_entity_id
                             )
                        from public.audit_logs al
                       where al.entity_table = 'statutory_trial_balances'
                         and al.entity_id = tb.id
                         and al.action = 'statutory_mizan_imported'
                       order by al.created_at asc, al.id asc
                       limit 1
                    ),
                    (select le.id from public.legal_entities le where le.is_default = true limit 1)
                  )
                ),
                false
              )
        order by r.created_at desc, r.id desc
        limit 1`,
      [periodMonth],
    );
    const latestRun = tbRes.rows[0];
    if (!latestRun) {
      return {
        liveExceptionCount: 1,
        reasons: [
          `${periodMonth.slice(0, 7)} dönemi için çalıştırılmış SMMM yasal mizan mutabakat koşusu bulunmuyor (BLANK != ZERO).`,
        ],
      };
    }
    if (!latestRun.is_self_balanced) {
      liveExceptionCount += 1;
      reasons.push("SMMM yasal mizanı kendi içinde borç/alacak dengeli değil (is_self_balanced = false).");
    }
    if (Number(latestRun.discrepancy_group_count ?? 0) > 0) {
      const disc = Number(latestRun.discrepancy_group_count);
      liveExceptionCount += disc;
      reasons.push(`SMMM yasal mizan köprüsünde ${disc} adet maddi fark grubu çözülmemiş durumda.`);
    }
    return { liveExceptionCount, reasons };
  }

  // scope === "workbook_source"
  const wbRes = await client.query<{ divergent_months: number; blocking_reviews: number }>(
    `select (
              select count(*)::int
                from public.treasury_cashflow_reconciliation tcr
               where tcr.month_start = $1::date
                 and tcr.reconciliation_status = 'divergent'
            ) as divergent_months,
            (
              select count(*)::int
                from public.mapping_reviews mr
               where mr.status in ('open', 'rejected')
            ) as blocking_reviews`,
    [periodMonth],
  );
  const divMonths = Number(wbRes.rows[0]?.divergent_months ?? 0);
  const blockRevs = Number(wbRes.rows[0]?.blocking_reviews ?? 0);
  if (divMonths > 0) {
    liveExceptionCount += divMonths;
    reasons.push(`${periodMonth.slice(0, 7)} döneminde hazine ↔ nakit akışı kapanış farkı bulunuyor.`);
  }
  if (blockRevs > 0) {
    liveExceptionCount += blockRevs;
    reasons.push(`İçe aktarımda ${blockRevs} adet açık/reddedilmiş eşleme incelemesi (mapping_reviews) var.`);
  }
  return { liveExceptionCount, reasons };
}

export async function signOffReconciliation(
  pool: Pool,
  raw: unknown,
  actorId: string,
  options?: { actorRole?: AppRole },
): Promise<string> {
  const input = parseOrThrow(signOffReconciliationSchema, raw, "Dönem mutabakat imzalama");
  const periodMonth = normalizePeriodMonth(input.periodMonth);

  if (options?.actorRole !== undefined && !canSignOffReconciliation(options.actorRole)) {
    throw new DomainError(
      "FORBIDDEN",
      `Dönem mutabakatı imzalama yetkisi bulunmuyor (${ROLE_LABEL[options.actorRole]}); yalnız finans onaylayıcı, finans yöneticisi veya yönetici imzalayabilir.`,
    );
  }

  if (input.status === "signed_clean" && input.openExceptionCount > 0) {
    throw new DomainError(
      "VALIDATION",
      "Açık mutabakat farkı varken 'temiz imzalandı' seçilemez; 'istisnalı imzalandı' seçip gerekçe girin.",
    );
  }
  if (input.status === "signed_with_exceptions" && (!input.notes || !input.notes.trim())) {
    throw new DomainError(
      "VALIDATION",
      "İstisnalı mutabakat imzasında fark gerekçesi (not) zorunludur.",
    );
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const actorRole = await resolveAndAuthorizeSignOffRole(client, actorId, options?.actorRole);
    const legalEntityId = await resolveEffectiveLegalEntityId(client);
    const liveCheck = await verifyLiveReconciliationScope(client, input.scope, periodMonth);

    if (input.status === "signed_clean" && liveCheck.liveExceptionCount > 0) {
      throw new DomainError(
        "VALIDATION",
        `Canlı sunucu mutabakat kontrolünde açık fark/engel saptandığı için 'temiz imzalandı' (signed_clean) reddedildi: ${liveCheck.reasons.join(" | ")}`,
      );
    }

    const effectiveExceptionCount =
      input.status === "signed_clean"
        ? 0
        : Math.max(input.openExceptionCount, liveCheck.liveExceptionCount);

    const ins = await client.query<{ id: string }>(
      `insert into public.reconciliation_signoffs
         (period_month, scope, status, open_exception_count, notes, signed_by)
       values ($1::date, $2, $3, $4, $5, $6)
       returning id`,
      [
        periodMonth,
        input.scope,
        input.status,
        effectiveExceptionCount,
        input.notes ?? null,
        actorId,
      ],
    );
    if (ins.rowCount !== 1 || !ins.rows[0]?.id) {
      throw new DomainError("CONFLICT", "Dönem mutabakat imzası kaydedilemedi (0 satır etkilendi).");
    }
    const id = ins.rows[0].id;
    await audit(client, {
      actor: actorId,
      action: "sign_off_reconciliation",
      entityTable: "reconciliation_signoffs",
      entityId: id,
      after: {
        periodMonth,
        scope: input.scope,
        status: input.status,
        openExceptionCount: effectiveExceptionCount,
        clientSuppliedExceptionCount: input.openExceptionCount,
        serverDetectedExceptionCount: liveCheck.liveExceptionCount,
        actorRole,
        legalEntityId,
      },
    });
    await client.query("commit");
    return id;
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    const err = e as { code?: string; message?: string };
    if (err.code === "23514") {
      throw new DomainError("VALIDATION", err.message ?? "Mutabakat imzası kısıt kontrolüne takıldı.");
    }
    if (err.code === "42501") {
      throw new DomainError("FORBIDDEN", "Veritabanı yetki politikası mutabakat imzasını reddetti.");
    }
    throw e;
  } finally {
    client.release();
  }
}

export async function createReconciliationTask(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<string> {
  const input = parseOrThrow(createReconciliationTaskSchema, raw, "Mutabakat görevi");
  const effectiveOwner = input.owner?.trim() || "Finans Operatörü & SMMM";
  const effectiveHref = input.sourceHref?.trim() || "/data/reconciliation";

  const client = await pool.connect();
  try {
    await client.query("begin");
    const ins = await client.query<{ id: string }>(
      `insert into public.action_items
         (title, severity, owner, owner_user_id, due_date, status, source_type, source_href,
          related_entity_table, related_entity_id, note, created_by)
       values ($1, $2, $3, $4, $5::date, 'open', 'control', $6, $7, $8, $9, $10)
       on conflict (source_type, related_entity_table, related_entity_id)
         where related_entity_id is not null and status in ('open', 'in_progress', 'blocked')
         do nothing
       returning id`,
      [
        input.title,
        input.severity,
        effectiveOwner,
        input.ownerUserId ?? null,
        input.dueDate ?? null,
        effectiveHref,
        input.relatedEntityTable ?? null,
        input.relatedEntityId ?? null,
        input.note ?? null,
        actorId,
      ],
    );

    if (ins.rowCount === 1 && ins.rows[0]?.id) {
      const id = ins.rows[0].id;
      await audit(client, {
        actor: actorId,
        action: "create_reconciliation_task",
        entityTable: "action_items",
        entityId: id,
        after: {
          title: input.title,
          severity: input.severity,
          owner: effectiveOwner,
          sourceType: "control",
          relatedEntityTable: input.relatedEntityTable ?? null,
          relatedEntityId: input.relatedEntityId ?? null,
        },
      });
      await client.query("commit");
      return id;
    }

    if (input.relatedEntityId) {
      const existing = await client.query<{ id: string }>(
        `select id::text as id
           from public.action_items
          where source_type = 'control'
            and related_entity_table is not distinct from $1
            and related_entity_id = $2::uuid
            and status in ('open', 'in_progress', 'blocked')
          order by created_at desc
          limit 1`,
        [input.relatedEntityTable ?? null, input.relatedEntityId],
      );
      if (existing.rows[0]?.id) {
        await client.query("commit");
        return existing.rows[0].id;
      }
    }

    throw new DomainError("CONFLICT", "Mutabakat takip görevi oluşturulamadı.");
  } catch (e) {
    await client.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function listReconciliationSignoffs(pool: Pool, limit = 50) {
  const res = await pool
    .query(
      `select s.id,
              to_char(s.period_month, 'YYYY-MM') as period_month,
              s.scope,
              s.status,
              s.open_exception_count,
              s.notes,
              s.signed_by,
              to_char(s.signed_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as signed_at
         from public.reconciliation_signoffs s
        where coalesce(
                public.matches_active_legal_entity(
                  coalesce(
                    (
                      select coalesce(
                               nullif(al.after_data->>'legalEntityId', '')::uuid,
                               al.legal_entity_id
                             )
                        from public.audit_logs al
                       where al.entity_table = 'reconciliation_signoffs'
                         and al.entity_id = s.id
                         and al.action = 'sign_off_reconciliation'
                       order by al.created_at asc, al.id asc
                       limit 1
                    ),
                    (select le.id from public.legal_entities le where le.is_default = true limit 1)
                  )
                ),
                false
              )
        order by s.period_month desc, s.signed_at desc
        limit $1`,
      [limit],
    )
    .catch((err: unknown) => {
      const code = (err as { code?: string })?.code;
      if (code === "42P01") return { rows: [] };
      throw err;
    });
  return res.rows.map((r) => ({
    id: r.id as string,
    periodMonth: r.period_month as string,
    scope: r.scope as ReconciliationScope,
    status: r.status as "signed_clean" | "signed_with_exceptions",
    openExceptionCount: Number(r.open_exception_count ?? 0),
    notes: (r.notes as string | null) ?? null,
    signedBy: r.signed_by as string,
    signedAt: r.signed_at as string,
  }));
}

export interface ReconciliationFollowUpTaskRow {
  id: string;
  title: string;
  severity: "low" | "medium" | "high" | "critical";
  owner: string;
  status: "open" | "in_progress" | "blocked" | "done" | "cancelled";
  sourceHref: string | null;
  relatedEntityTable: string | null;
  relatedEntityId: string | null;
  note: string | null;
  resolutionEvidence: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listReconciliationTasks(
  pool: Pool,
  limit = 30,
): Promise<ReconciliationFollowUpTaskRow[]> {
  const res = await pool
    .query<{
      id: string;
      title: string;
      severity: "low" | "medium" | "high" | "critical";
      owner: string | null;
      status: "open" | "in_progress" | "blocked" | "done" | "cancelled";
      source_href: string | null;
      related_entity_table: string | null;
      related_entity_id: string | null;
      note: string | null;
      archive_reason: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `select id::text as id,
              title,
              severity,
              owner,
              status,
              source_href,
              related_entity_table,
              related_entity_id::text as related_entity_id,
              note,
              archive_reason,
              to_char(created_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as created_at,
              to_char(updated_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as updated_at
         from public.action_items
        where source_type = 'control'
          and archived_at is null
        order by
          case status
            when 'open' then 1
            when 'in_progress' then 2
            when 'blocked' then 3
            when 'done' then 4
            else 5
          end asc,
          updated_at desc
        limit $1`,
      [limit],
    )
    .catch((err: unknown) => {
      const code = (err as { code?: string })?.code;
      if (code === "42P01") return { rows: [] };
      throw err;
    });

  return res.rows.map((r) => ({
    id: r.id,
    title: r.title,
    severity: r.severity,
    owner: r.owner?.trim() || "Finans Operatörü & SMMM",
    status: r.status,
    sourceHref: r.source_href,
    relatedEntityTable: r.related_entity_table,
    relatedEntityId: r.related_entity_id,
    note: r.note,
    resolutionEvidence:
      r.status === "done" || r.status === "cancelled"
        ? (r.note ?? r.archive_reason ?? `Durum: ${r.status} (${r.updated_at})`)
        : r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}
