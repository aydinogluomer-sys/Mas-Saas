// F4.5 Cross-Source Guards (CSG-01..CSG-05), Flag-Never-Mutate Conflict Recording,
// Unmapped Bank Account Shield, S-10 V2 Party Candidate Matcher & Multi-Entity Scope Helpers.
//
// Invariants:
//   - Zero direct network egress (`fetch`), zero `process.env` reads, zero `::float8` casts.
//   - All monetary comparisons run through `@/lib/money` (`decimal`).
//   - All audit rows go through `@/lib/audit` (`audit()`).
//   - `Flag, Never Mutate`: conflicting cross-source invoices NEVER overwrite issued records.
//   - `BLANK ≠ ZERO`: missing sync timestamps (`lastSuccessAt = null`) NEVER render as `0 dk`.

import type { PoolClient } from "pg";
import { audit } from "@/lib/audit";
import { normalizeTr } from "@/lib/importers/workbook-parser";
import { decimal } from "@/lib/money";
import type { IntegrationKind } from "./types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function cleanUuidOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

function normCcy(raw: string | null | undefined): string {
  if (!raw) return "TRY";
  const up = raw.trim().toUpperCase();
  if (up === "TRL" || up === "TL" || up === "") return "TRY";
  return /^[A-Z]{3}$/.test(up) ? up : "TRY";
}

/* ═══ CSG-04: Active Legal Entity & Branch Scope Resolution ═══════════════════════════════ */

export interface ActiveIntegrationEntityScope {
  legalEntityId: string | null;
  branchId: string | null;
}

/**
 * Resolves the active `legal_entity_id` (and optional `branch_id`) for integration writers:
 *   1) `public.current_legal_entity_id()` (`app.current_legal_entity_id`),
 *   2) `current_setting('app.active_legal_entity_id', true)` (defensive alias),
 *   3) default HQ entity (`legal_entities where is_default = true`).
 *
 * Gracefully returns `{ legalEntityId: null, branchId: null }` on in-memory unit-test mocks or
 * pre-0116 schemas without aborting an active transaction.
 */
export async function resolveActiveIntegrationEntityScope(
  client: PoolClient,
  branchIdHint?: string | null,
): Promise<ActiveIntegrationEntityScope> {
  const validBranchHint = cleanUuidOrNull(branchIdHint);
  let spCreated = false;
  try {
    await client.query("savepoint csg04_entity_scope_sp");
    spCreated = true;
  } catch {
    spCreated = false;
  }

  try {
    const res = await client.query<{
      legal_entity_id: string | null;
      branch_id: string | null;
    }>(
      `select
         coalesce(
           public.current_legal_entity_id(),
           nullif(btrim(current_setting('app.active_legal_entity_id', true)), '')::uuid,
           (select id from public.legal_entities where is_default = true limit 1)
         )::text as legal_entity_id,
         coalesce(
           $1::uuid,
           nullif(btrim(current_setting('app.current_branch_id', true)), '')::uuid
         )::text as branch_id`,
      [validBranchHint],
    );
    if (spCreated) {
      await client.query("release savepoint csg04_entity_scope_sp").catch(() => undefined);
    }
    const row = res.rows?.[0];
    return {
      legalEntityId: cleanUuidOrNull(row?.legal_entity_id),
      branchId: cleanUuidOrNull(row?.branch_id) ?? validBranchHint,
    };
  } catch {
    if (spCreated) {
      await client.query("rollback to savepoint csg04_entity_scope_sp").catch(() => undefined);
      await client.query("release savepoint csg04_entity_scope_sp").catch(() => undefined);
    }
    return { legalEntityId: null, branchId: validBranchHint };
  }
}

/**
 * Resolves the `legal_entity_id` owning a specific `cash_accounts` / `bank_accounts` row,
 * falling back to `fallbackLegalEntityId`.
 */
export async function resolveAccountLegalEntityId(
  client: PoolClient,
  cashOrBankAccountId: string,
  fallbackLegalEntityId: string | null,
): Promise<string | null> {
  if (!cleanUuidOrNull(cashOrBankAccountId)) return fallbackLegalEntityId;
  let spCreated = false;
  try {
    await client.query("savepoint csg04_acct_le_sp");
    spCreated = true;
    const res = await client.query<{ legal_entity_id: string | null }>(
      `select legal_entity_id::text as legal_entity_id
         from public.cash_accounts
        where id = $1::uuid
        limit 1`,
      [cashOrBankAccountId],
    );
    await client.query("release savepoint csg04_acct_le_sp").catch(() => undefined);
    return cleanUuidOrNull(res.rows?.[0]?.legal_entity_id) ?? fallbackLegalEntityId;
  } catch {
    if (spCreated) {
      await client.query("rollback to savepoint csg04_acct_le_sp").catch(() => undefined);
      await client.query("release savepoint csg04_acct_le_sp").catch(() => undefined);
    }
    return fallbackLegalEntityId;
  }
}

/* ═══ Canonical Control Alert Writer (`control_alerts` + `audit()`) ══════════════════════ */

export async function raiseIntegrationControlAlert(
  client: PoolClient,
  params: {
    checkCode: string;
    severity: "info" | "warning" | "critical";
    subjectTable: string | null;
    subjectId: string | null;
    subjectLabel: string;
    title: string;
    detail: string;
    ruleCodes: string[];
    amount?: number | null;
    currency?: string;
    legalEntityId?: string | null;
    actorId?: string | null;
  },
): Promise<string | null> {
  const validSubjectId = cleanUuidOrNull(params.subjectId);
  const effectiveSubjectTable = validSubjectId ? params.subjectTable : null;
  const validActorId = cleanUuidOrNull(params.actorId);
  const validLeId = cleanUuidOrNull(params.legalEntityId);
  const currency = normCcy(params.currency);

  let spCreated = false;
  try {
    await client.query("savepoint int_ctrl_alert_sp");
    spCreated = true;

    const existing = await client.query<{ id: string }>(
      `select id::text as id
         from public.control_alerts
        where check_code = $1
          and subject_table is not distinct from $2
          and subject_id is not distinct from $3::uuid
          and status in ('open', 'acknowledged', 'snoozed')
        for update`,
      [params.checkCode, effectiveSubjectTable, validSubjectId],
    );

    if ((existing.rowCount ?? existing.rows?.length ?? 0) > 0 && existing.rows[0]?.id) {
      const alertId = existing.rows[0].id;
      await client.query(
        `update public.control_alerts
            set last_seen_at = now(),
                occurrence_count = occurrence_count + 1,
                detail = $2
          where id = $1::uuid`,
        [alertId, params.detail.slice(0, 2000)],
      );
      await client.query("release savepoint int_ctrl_alert_sp").catch(() => undefined);
      return alertId;
    }

    const ins = await client.query<{ id: string }>(
      `insert into public.control_alerts
         (check_code, severity, subject_table, subject_id, subject_label, title, detail,
          rule_codes, amount, currency, legal_entity_id)
       values ($1, $2, $3, $4::uuid, $5, $6, $7, $8::text[], $9::numeric, $10, coalesce($11::uuid, public.current_legal_entity_id()))
       returning id::text as id`,
      [
        params.checkCode,
        params.severity,
        effectiveSubjectTable,
        validSubjectId,
        params.subjectLabel.slice(0, 300),
        params.title.slice(0, 300),
        params.detail.slice(0, 2000),
        params.ruleCodes.length > 0 ? params.ruleCodes : [params.checkCode],
        params.amount ?? null,
        currency,
        validLeId,
      ],
    );
    const alertId = ins.rows?.[0]?.id ?? null;
    if (alertId) {
      await audit(client, {
        actor: validActorId,
        action: "raise_control_alert",
        entityTable: "control_alerts",
        entityId: alertId,
        after: {
          checkCode: params.checkCode,
          severity: params.severity,
          ruleCodes: params.ruleCodes,
          subjectTable: effectiveSubjectTable,
          subjectId: validSubjectId,
          mutatedFinancialRecords: false,
          automated: true,
        },
      });
    }
    await client.query("release savepoint int_ctrl_alert_sp").catch(() => undefined);
    return alertId;
  } catch {
    if (spCreated) {
      await client.query("rollback to savepoint int_ctrl_alert_sp").catch(() => undefined);
      await client.query("release savepoint int_ctrl_alert_sp").catch(() => undefined);
    }
    return null;
  }
}

/* ═══ CSG-01: Reverse Cross-Channel Invoice Deduplication & Flag-Never-Mutate ═════════════ */

export function isRealExternalInvoiceNo(invoiceNo: string | null | undefined): boolean {
  if (!invoiceNo) return false;
  const trimmed = invoiceNo.trim();
  if (!trimmed) return false;
  const up = trimmed.toUpperCase();
  if (up.startsWith("TASLAK-PARASUT-")) return false;
  if (up.startsWith("TEKLIF-")) return false;
  if (up.startsWith("(NUMARASIZ-")) return false;
  return true;
}

interface ExistingNaturalKeyInvoiceRow {
  id: string;
  party_id: string;
  direction: string;
  invoice_no: string;
  issue_date: string | null;
  due_date: string | null;
  currency: string;
  net_amount: string | null;
  tax_amount: string | null;
  gross_amount: string;
  payable_amount: string | null;
  paid_amount: string;
  status: string;
  external_key: string | null;
  ubl_uuid: string | null;
  source_workbook_id: string | null;
  source_sheet_id: string | null;
  source_row_id: string | null;
  legal_entity_id: string | null;
}

export interface NaturalKeyInvoiceReconcileInput {
  provider: string;
  resourceType: string;
  externalId: string;
  externalKey: string | null;
  ublUuid?: string | null;
  externalStatus?: string | null;
  partyId: string;
  direction: "sales" | "purchase";
  invoiceNo: string;
  issueDate: string;
  dueDate: string | null;
  currency: string;
  netAmount: number | null;
  taxAmount: number | null;
  grossAmount: number;
  withholdingAmount?: number | null;
  vatWithholdingAmount?: number | null;
  payableAmount?: number | null;
  paidAmount?: number;
  status?: "draft" | "open" | "partial" | "paid" | "cancelled";
  payloadId: string | null;
  legalEntityId: string | null;
  actorId: string | null;
}

export interface NaturalKeyInvoiceReconcileResult {
  action: "none" | "linked_compatible" | "flagged_conflict";
  invoiceId: string | null;
  conflictDiffs: string[];
  warning: string | null;
}

/**
 * CSG-01: When `external_key` / `ubl_uuid` did not match, searches `public.invoices` by the
 * canonical natural key `(legal_entity_id, party_id / normalized_name, direction, upper(btrim(invoice_no)))`
 * where `archived_at IS NULL` and `status <> 'cancelled'`.
 *
 * - Compatible (`gross_amount`, `currency`, `issue_date`, `due_date` aligned):
 *   Binds `integration_entity_links` and enriches nullable external identity metadata WITHOUT
 *   creating a duplicate `invoices` row or duplicate `management_journal_entries` posting, and
 *   WITHOUT tripping `0104:195-218` (`invoices_content_immutability_guard`).
 * - Conflicting (`gross_amount`, `currency`, `issue_date`, or `due_date` differs):
 *   `Flag, Never Mutate` — leaves the existing invoice 100% untouched, opens/bumps
 *   `control_alerts` (`cross_source_invoice_conflict`) and `mapping_reviews` (when linked to a
 *   source workbook), and returns a clear warning without aborting the sync run.
 */
export async function inspectAndReconcileNaturalKeyInvoice(
  client: PoolClient,
  input: NaturalKeyInvoiceReconcileInput,
): Promise<NaturalKeyInvoiceReconcileResult> {
  if (!isRealExternalInvoiceNo(input.invoiceNo) || !cleanUuidOrNull(input.partyId)) {
    return { action: "none", invoiceId: null, conflictDiffs: [], warning: null };
  }

  let matched: ExistingNaturalKeyInvoiceRow | null = null;
  let spLookup = false;
  try {
    await client.query("savepoint csg01_nat_lookup_sp");
    spLookup = true;
    const res = await client.query<ExistingNaturalKeyInvoiceRow>(
      `select i.id::text as id,
              i.party_id::text as party_id,
              i.direction,
              i.invoice_no,
              to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
              to_char(i.due_date, 'YYYY-MM-DD') as due_date,
              i.currency,
              i.net_amount::text as net_amount,
              i.tax_amount::text as tax_amount,
              i.gross_amount::text as gross_amount,
              i.payable_amount::text as payable_amount,
              coalesce(i.paid_amount, 0)::text as paid_amount,
              i.status,
              i.external_key,
              i.ubl_uuid,
              i.source_workbook_id::text as source_workbook_id,
              i.source_sheet_id::text as source_sheet_id,
              i.source_row_id::text as source_row_id,
              i.legal_entity_id::text as legal_entity_id
         from public.invoices i
         join public.parties p on p.id = i.party_id
        where i.direction = $1
          and upper(btrim(i.invoice_no)) = upper(btrim($2))
          and i.status <> 'cancelled'
          and i.archived_at is null
          and (
            i.party_id = $3::uuid
            or p.normalized_name = (select p2.normalized_name from public.parties p2 where p2.id = $3::uuid)
          )
          and (
            $4::uuid is null
            or i.legal_entity_id = $4::uuid
            or (
              i.legal_entity_id is null
              and exists (
                select 1 from public.legal_entities le
                 where le.id = $4::uuid and le.is_default = true
              )
            )
          )
        order by (i.party_id = $3::uuid) desc,
                 (i.legal_entity_id = $4::uuid) desc nulls last,
                 i.created_at asc
        limit 1`,
      [input.direction, input.invoiceNo, input.partyId, cleanUuidOrNull(input.legalEntityId)],
    );
    await client.query("release savepoint csg01_nat_lookup_sp").catch(() => undefined);
    matched = res.rows?.[0] ?? null;
  } catch {
    if (spLookup) {
      await client.query("rollback to savepoint csg01_nat_lookup_sp").catch(() => undefined);
      await client.query("release savepoint csg01_nat_lookup_sp").catch(() => undefined);
    }
    return { action: "none", invoiceId: null, conflictDiffs: [], warning: null };
  }

  if (!matched) {
    return { action: "none", invoiceId: null, conflictDiffs: [], warning: null };
  }

  const incomingCcy = normCcy(input.currency);
  const existingCcy = normCcy(matched.currency);
  const incomingGrossDec = decimal(input.grossAmount).round(2);
  const existingGrossDec = decimal(matched.gross_amount).round(2);

  const diffs: string[] = [];
  if (incomingCcy !== existingCcy) {
    diffs.push(`para birimi (mevcut: ${existingCcy}, ${input.provider}: ${incomingCcy})`);
  }
  if (!incomingGrossDec.eq(existingGrossDec)) {
    diffs.push(
      `brüt tutar (mevcut: ${existingGrossDec.toFixed(2)}, ${input.provider}: ${incomingGrossDec.toFixed(2)})`,
    );
  }
  if (input.issueDate && matched.issue_date && input.issueDate !== matched.issue_date) {
    diffs.push(`düzenleme tarihi (mevcut: ${matched.issue_date}, ${input.provider}: ${input.issueDate})`);
  }
  if (input.dueDate && matched.due_date && input.dueDate !== matched.due_date) {
    diffs.push(`vade tarihi (mevcut: ${matched.due_date}, ${input.provider}: ${input.dueDate})`);
  }

  // Conflict -> Flag, Never Mutate!
  if (diffs.length > 0) {
    const warningMsg =
      `[CSG-01 · Flag, Never Mutate] '${matched.invoice_no}' numaralı mevcut fatura ` +
      `(durum: ${matched.status}, tutar: ${existingGrossDec.toFixed(2)} ${existingCcy}) ile ` +
      `${input.provider} kaydı (${incomingGrossDec.toFixed(2)} ${incomingCcy}) çelişiyor: ` +
      `${diffs.join("; ")}. Mevcut fatura değiştirilmedi; inceleme kaydı açıldı.`;

    await raiseIntegrationControlAlert(client, {
      checkCode: "cross_source_invoice_conflict",
      severity: !incomingGrossDec.eq(existingGrossDec) || incomingCcy !== existingCcy ? "critical" : "warning",
      subjectTable: "invoices",
      subjectId: matched.id,
      subjectLabel: `${matched.invoice_no} (${input.provider})`,
      title: `Çapraz kaynak fatura çelişkisi: ${matched.invoice_no}`,
      detail: warningMsg,
      ruleCodes: ["cross_source_invoice_conflict"],
      amount: Number(incomingGrossDec.toFixed(2)),
      currency: incomingCcy,
      legalEntityId: matched.legal_entity_id ?? input.legalEntityId,
      actorId: input.actorId,
    });

    // If the existing invoice originated from a workbook (`source_workbook_id`), also surface in `mapping_reviews`
    if (cleanUuidOrNull(matched.source_workbook_id)) {
      let spRev = false;
      try {
        await client.query("savepoint csg01_map_rev_sp");
        spRev = true;
        const existingRev = await client.query<{ id: string }>(
          `select id::text as id
             from public.mapping_reviews
            where workbook_id = $1::uuid
              and issue_type = 'cross_source_invoice_conflict'
              and status = 'open'
              and coalesce(suggested_mapping->>'invoiceId', '') = $2
            limit 1`,
          [matched.source_workbook_id, matched.id],
        );
        if ((existingRev.rowCount ?? existingRev.rows?.length ?? 0) === 0) {
          await client.query(
            `insert into public.mapping_reviews
               (workbook_id, sheet_id, import_row_id, issue_type, severity, message, suggested_mapping, status)
             values ($1::uuid, $2::uuid, $3::uuid, 'cross_source_invoice_conflict', 'high', $4, $5::jsonb, 'open')`,
            [
              matched.source_workbook_id,
              cleanUuidOrNull(matched.source_sheet_id),
              cleanUuidOrNull(matched.source_row_id),
              warningMsg,
              JSON.stringify({
                invoiceId: matched.id,
                invoiceNo: matched.invoice_no,
                provider: input.provider,
                externalId: input.externalId,
                diffs,
              }),
            ],
          );
        }
        await client.query("release savepoint csg01_map_rev_sp").catch(() => undefined);
      } catch {
        if (spRev) {
          await client.query("rollback to savepoint csg01_map_rev_sp").catch(() => undefined);
          await client.query("release savepoint csg01_map_rev_sp").catch(() => undefined);
        }
      }
    }

    return {
      action: "flagged_conflict",
      invoiceId: matched.id,
      conflictDiffs: diffs,
      warning: warningMsg,
    };
  }

  // Compatible natural-key match -> bind identity WITHOUT creating a duplicate invoice!
  let spBind = false;
  try {
    await client.query("savepoint csg01_bind_meta_sp");
    spBind = true;
    if (matched.status === "draft") {
      const targetDraftNext =
        input.status && input.status !== "cancelled" && input.status !== "draft" ? "open" : "draft";
      await client.query(
        `update public.invoices
            set due_date = coalesce(due_date, $2::date),
                external_key = coalesce(external_key, $3),
                ubl_uuid = coalesce(ubl_uuid, $4),
                external_status = coalesce($5, external_status),
                legal_entity_id = coalesce(legal_entity_id, $6::uuid),
                status = $7
          where id = $1::uuid`,
        [
          matched.id,
          input.dueDate,
          input.externalKey,
          input.ublUuid ?? null,
          input.externalStatus ?? "formalized",
          cleanUuidOrNull(input.legalEntityId),
          targetDraftNext,
        ],
      );
      if (targetDraftNext === "open" && (input.status === "partial" || input.status === "paid")) {
        const nextPaid = Math.max(Number(matched.paid_amount), input.paidAmount ?? 0);
        await client.query(
          `update public.invoices set status = $2, paid_amount = $3::numeric where id = $1::uuid`,
          [matched.id, input.status, nextPaid],
        );
      }
    } else {
      // Issued invoice (`status <> 'draft'`): NEVER touch commercial columns guarded by 0104:195-218!
      await client.query(
        `update public.invoices
            set external_key = coalesce(external_key, $2),
                ubl_uuid = coalesce(ubl_uuid, $3),
                external_status = coalesce($4, external_status),
                legal_entity_id = coalesce(legal_entity_id, $5::uuid)
          where id = $1::uuid`,
        [
          matched.id,
          input.externalKey,
          input.ublUuid ?? null,
          input.externalStatus ?? "formalized",
          cleanUuidOrNull(input.legalEntityId),
        ],
      );
    }
    await client.query("release savepoint csg01_bind_meta_sp").catch(() => undefined);
  } catch {
    if (spBind) {
      await client.query("rollback to savepoint csg01_bind_meta_sp").catch(() => undefined);
      await client.query("release savepoint csg01_bind_meta_sp").catch(() => undefined);
    }
  }

  // Always record canonical link in `integration_entity_links`
  let spLink = false;
  try {
    await client.query("savepoint csg01_entity_link_sp");
    spLink = true;
    await client.query(
      `insert into public.integration_entity_links
         (provider, resource_type, external_id, entity_table, entity_id, last_payload_id, last_synced_at)
       values ($1, $2, $3, 'invoices', $4::uuid, $5::uuid, now())
       on conflict (provider, resource_type, external_id) do update
         set entity_table = excluded.entity_table,
             entity_id = excluded.entity_id,
             last_payload_id = coalesce(excluded.last_payload_id, public.integration_entity_links.last_payload_id),
             last_synced_at = now()`,
      [
        input.provider,
        input.resourceType,
        input.externalId,
        matched.id,
        cleanUuidOrNull(input.payloadId),
      ],
    );
    await client.query("release savepoint csg01_entity_link_sp").catch(() => undefined);
  } catch {
    if (spLink) {
      await client.query("rollback to savepoint csg01_entity_link_sp").catch(() => undefined);
      await client.query("release savepoint csg01_entity_link_sp").catch(() => undefined);
    }
  }

  return {
    action: "linked_compatible",
    invoiceId: matched.id,
    conflictDiffs: [],
    warning: null,
  };
}

/* ═══ CSG-02: Unmapped External Bank Account Guard ════════════════════════════════════════ */

export async function recordUnmappedExternalBankAccountWarning(
  client: PoolClient,
  params: {
    provider: string;
    externalAccountId: string;
    externalAccountName?: string | null;
    externalIban?: string | null;
    currency: string;
    legalEntityId: string | null;
    actorId: string | null;
  },
): Promise<string> {
  const cleanExtId = params.externalAccountId.trim() || `${params.provider}:unmapped`;
  const cleanCcy = normCcy(params.currency);
  let mappingRowId: string | null = null;

  let spMap = false;
  try {
    await client.query("savepoint csg02_unmapped_acct_sp");
    spMap = true;
    const up = await client.query<{ id: string }>(
      `insert into public.integration_account_mappings
         (provider, external_account_id, external_account_name, external_iban, external_currency, cash_account_id, bank_account_id)
       values ($1, $2, $3, $4, $5, null, null)
       on conflict (provider, external_account_id) do update
         set external_account_name = coalesce(public.integration_account_mappings.external_account_name, excluded.external_account_name),
             external_iban = coalesce(public.integration_account_mappings.external_iban, excluded.external_iban)
       returning id::text as id`,
      [
        params.provider,
        cleanExtId,
        params.externalAccountName ?? null,
        params.externalIban ?? null,
        cleanCcy,
      ],
    );
    mappingRowId = up.rows?.[0]?.id ?? null;
    await client.query("release savepoint csg02_unmapped_acct_sp").catch(() => undefined);
  } catch {
    if (spMap) {
      await client.query("rollback to savepoint csg02_unmapped_acct_sp").catch(() => undefined);
      await client.query("release savepoint csg02_unmapped_acct_sp").catch(() => undefined);
    }
  }

  const warningMsg =
    `[CSG-02 · Eşlenmemiş Harici Banka Hesabı] '${params.provider}' sağlayıcısındaki ` +
    `'${cleanExtId}'${params.externalIban ? ` (${params.externalIban})` : ""} (${cleanCcy}) ` +
    "harici hesabı hiçbir MAS banka hesabıyla eşleşmedi. Rastgele ilk hesaba yazma engellendi; " +
    "/data/integrations ekranından hesap eşlemesi tanımlayın.";

  await raiseIntegrationControlAlert(client, {
    checkCode: "unmapped_external_bank_account",
    severity: "warning",
    subjectTable: mappingRowId ? "integration_account_mappings" : null,
    subjectId: mappingRowId,
    subjectLabel: `${params.provider}:${cleanExtId}`,
    title: `Eşlenmemiş harici banka hesabı: ${params.provider} / ${cleanExtId}`,
    detail: warningMsg,
    ruleCodes: ["unmapped_external_bank_account"],
    currency: cleanCcy,
    legalEntityId: params.legalEntityId,
    actorId: params.actorId,
  });

  return warningMsg;
}

/* ═══ CSG-03: V2 VKN-less Party Core-Title Similarity & Candidate Ranking ═════════════════ */

const CORPORATE_STOP_PHRASES = [
  "anonim sirketi",
  "anonim sti",
  "limited sirketi",
  "ltd sti",
  "sanayi ve ticaret",
  "ticaret ve sanayi",
  "ic ve dis ticaret",
  "dis ticaret",
  "ithalat ve ihracat",
  "ithalat ihracat",
  "san ve tic",
  "tic ve san",
  "ith ve ihr",
  "san tic",
  "ith ihr",
  "kollektif sirketi",
  "komandit sirketi",
];

const CORPORATE_STOP_TOKENS = new Set([
  "as",
  "a",
  "s",
  "ltd",
  "sti",
  "limited",
  "anonim",
  "sirketi",
  "sirket",
  "sanayi",
  "san",
  "ticaret",
  "tic",
  "ic",
  "dis",
  "ithalat",
  "ihracat",
  "ith",
  "ihr",
  "pazarlama",
  "paz",
  "ve",
  "co",
  "inc",
  "llc",
  "gmbh",
]);

/**
 * Strips Turkish legal-entity suffixes (`A.Ş.`, `ANONİM ŞİRKETİ`, `LTD. ŞTİ.`, `SAN. VE TİC.`, etc.)
 * to extract the canonical core business title for matching VKN-less V2 `parties` candidates.
 */
export function stripTurkishCorporateSuffixes(rawName: string): string {
  const base = normalizeTr(rawName)
    .replace(/ş/g, "s")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u")
    .replace(/ı/g, "i")
    .replace(/[.,/()\-_&+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "";

  let cleaned = ` ${base} `;
  for (const phrase of CORPORATE_STOP_PHRASES) {
    cleaned = cleaned.replace(new RegExp(`\\s+${phrase}\\s+`, "g"), " ");
  }

  const tokens = cleaned
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !CORPORATE_STOP_TOKENS.has(tok));

  if (tokens.length === 0) {
    return base;
  }
  return tokens.join(" ");
}

export interface V2PartyCandidateInput {
  id: string;
  name: string;
  normalizedName?: string | null;
  taxNumber?: string | null;
  partyType?: string | null;
}

export interface RankedV2PartyCandidate extends V2PartyCandidateInput {
  coreTitle: string;
  isVknMissing: boolean;
  matchReason: "exact_core_vkn_missing" | "token_overlap_vkn_missing" | "exact_core_with_vkn";
  score: number;
}

/**
 * Ranks existing `public.parties` records as link candidates for an S-10 staged contact,
 * strongly prioritizing VKN-less V2 `parties` (`tax_number IS NULL`) whose core title matches.
 */
export function rankV2PartyCandidates(
  stagedRawName: string,
  candidates: ReadonlyArray<V2PartyCandidateInput>,
): RankedV2PartyCandidate[] {
  const stagedCore = stripTurkishCorporateSuffixes(stagedRawName);
  if (stagedCore.length < 2) return [];
  const stagedTokens = stagedCore.split(" ").filter((t) => t.length >= 2);

  const ranked: RankedV2PartyCandidate[] = [];

  for (const cand of candidates) {
    const candCore = stripTurkishCorporateSuffixes(cand.name);
    if (candCore.length < 2) continue;
    const isVknMissing = !cand.taxNumber || cand.taxNumber.trim() === "";

    if (candCore === stagedCore) {
      ranked.push({
        ...cand,
        coreTitle: candCore,
        isVknMissing,
        matchReason: isVknMissing ? "exact_core_vkn_missing" : "exact_core_with_vkn",
        score: isVknMissing ? 100 : 75,
      });
      continue;
    }

    if (isVknMissing && stagedTokens.length > 0) {
      const candTokens = candCore.split(" ").filter((t) => t.length >= 2);
      if (candTokens.length > 0) {
        const shared = stagedTokens.filter((t) => candTokens.includes(t));
        const minLen = Math.min(stagedTokens.length, candTokens.length);
        if (
          shared.length >= minLen &&
          shared.join("").length >= 4 &&
          candTokens[0] === stagedTokens[0]
        ) {
          ranked.push({
            ...cand,
            coreTitle: candCore,
            isVknMissing: true,
            matchReason: "token_overlap_vkn_missing",
            score: 85,
          });
        }
      }
    }
  }

  return ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "tr"));
}

/**
 * Queries active `public.parties` (prioritizing VKN-less V2 parties) to populate
 * `integration_staged_parties.suggested_party_id` during S-10 staging.
 */
export async function findSuggestedV2PartyId(
  client: PoolClient,
  rawName: string,
): Promise<string | null> {
  if (!rawName || rawName.trim().length < 2) return null;
  let spCreated = false;
  try {
    await client.query("savepoint csg03_suggest_party_sp");
    spCreated = true;
    const res = await client.query<{
      id: string;
      name: string;
      normalized_name: string;
      party_type: string;
      tax_number: string | null;
    }>(
      `select p.id::text as id,
              p.name,
              p.normalized_name,
              p.party_type,
              cp.tax_number
         from public.parties p
         left join public.counterparty_profiles cp on cp.party_id = p.id
        where p.is_active = true
        order by (cp.tax_number is null) desc, p.created_at asc
        limit 300`,
    );
    await client.query("release savepoint csg03_suggest_party_sp").catch(() => undefined);
    const ranked = rankV2PartyCandidates(
      rawName,
      (res.rows ?? []).map((r) => ({
        id: r.id,
        name: r.name,
        normalizedName: r.normalized_name,
        taxNumber: r.tax_number,
        partyType: r.party_type,
      })),
    );
    return ranked[0]?.id ?? null;
  } catch {
    if (spCreated) {
      await client.query("rollback to savepoint csg03_suggest_party_sp").catch(() => undefined);
      await client.query("release savepoint csg03_suggest_party_sp").catch(() => undefined);
    }
    return null;
  }
}

/* ═══ Freshness (`BLANK ≠ ZERO`) & Manual Fallback Path Presentation Helpers ══════════════ */

export interface ManualFallbackOption {
  label: string;
  href: string;
  description: string;
}

export function manualFallbackForIntegration(
  kind: IntegrationKind,
  provider?: string | null,
): ManualFallbackOption[] {
  switch (kind) {
    case "fx_rate":
      return [
        {
          label: "Manuel Kur Girişi (/finance/fx)",
          href: "/finance/fx",
          description: "TCMB bülteni kapalı veya erişilemezken resmi kuru elle kaydedin.",
        },
        {
          label: "Standart Import V2 (13_FX_POZISYONU)",
          href: "/data/imports/v2",
          description: "Döviz pozisyonlarını ve giriş kurlarını V2 şablonundan yükleyin.",
        },
      ];
    case "bank_api":
      return [
        {
          label: "Banka & Ekstre Merkezi (/finance/bank)",
          href: "/finance/bank",
          description: "MT940, ISO 20022 camt.053 XML veya CSV/XLSX banka ekstresi yükleyin.",
        },
        {
          label: "Standart Import V2 (06/07 Banka)",
          href: "/data/imports/v2",
          description: "Banka hesap açılışlarını ve hareketlerini V2 iş kitabından aktarın.",
        },
      ];
    case "einvoice":
    case "accounting":
    default:
      return [
        {
          label: "Standart Import V2 (08_FATURALAR)",
          href: "/data/imports/v2",
          description: `${provider ? `${provider} ` : ""}entegrasyonu kapalıyken faturaları V2 şablonundan yükleyin.`,
        },
        {
          label: "Faturalar & Tahsilat (/finance/invoices)",
          href: "/finance/invoices",
          description: "Fatura ve tahsilat kayıtlarını doğrudan inceleyin veya girin.",
        },
      ];
  }
}

export function formatIntegrationFreshness(conn: {
  status: string;
  lastSuccessAt: string | null;
  minutesSinceSuccess: number | null;
  isOverdue: boolean;
  syncIntervalMinutes: number | null;
}): {
  neverSynced: boolean;
  ageLabel: string;
  tone: "green" | "amber" | "red" | "neutral";
} {
  // BLANK ≠ ZERO: `lastSuccessAt === null` is NEVER formatted as "0 dk önce"!
  if (!conn.lastSuccessAt || conn.minutesSinceSuccess === null) {
    return {
      neverSynced: true,
      ageLabel: "Henüz senkronize edilmedi",
      tone: conn.status === "disabled" ? "neutral" : "amber",
    };
  }

  const mins = Math.max(0, Math.round(conn.minutesSinceSuccess));
  const durationText =
    mins < 60
      ? `${mins} dk önce`
      : mins < 1440
        ? `${Math.floor(mins / 60)} sa ${mins % 60} dk önce`
        : `${Math.floor(mins / 1440)} gün önce`;

  if (conn.status === "error") {
    return {
      neverSynced: false,
      ageLabel: `Hata · Son başarı ${durationText}`,
      tone: "red",
    };
  }
  if (conn.isOverdue) {
    return {
      neverSynced: false,
      ageLabel: `Gecikti · ${durationText}`,
      tone: "amber",
    };
  }
  return {
    neverSynced: false,
    ageLabel: durationText,
    tone: conn.status === "enabled" ? "green" : "neutral",
  };
}
