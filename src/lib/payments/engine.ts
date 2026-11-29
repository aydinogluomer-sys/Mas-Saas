import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  evaluateAndRequestIfNeededWithClient,
  evaluateRulesWithClient,
} from "@/lib/approvals/engine";
import { audit } from "@/lib/audit";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  translatePeriodLockError,
} from "@/lib/cashflow/period-lock";
import { DomainError } from "@/lib/domain-error";
import { postJournalEntryWithClient } from "@/lib/ledger/posting-engine";
import { decimal, isNumericString, moneyOrNull, round2 } from "@/lib/money";
import {
  assertAccountingPeriodUnlockedWithClient,
  cancelInstanceWithClient,
  generateInstancesForMonthWithClient,
  instanceMissingReason,
  reconcileInstancesWithClient,
  refreshRiskFlagsWithClient,
  resolveEffectiveRecurrence,
  type ReconcileFields,
  type SettlementOptions,
} from "@/lib/radar/engine";
import { mapInstanceRow, type InstanceRow } from "@/lib/radar/queries";
import { addMonths } from "@/lib/radar/rules";
import { assertISODateString } from "@/lib/time/istanbul";

export const PAYMENT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_MONEY_AMOUNT = 999_999_999_999.99;
const PAYABLE_FROM = new Set(["unpaid", "planned", "late", "partial"]);

export function isValidPaymentUuid(raw: unknown): raw is string {
  return typeof raw === "string" && PAYMENT_UUID_RE.test(raw.trim());
}

function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "42P01" || code === "42703";
}

function currentIstanbulDateISO(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function normalizeMonthStartISO(dateOrMonthISO: string | null | undefined): string | null {
  if (typeof dateOrMonthISO !== "string") return null;
  const trimmed = dateOrMonthISO.trim();
  const m = /^(\d{4})-(0[1-9]|1[0-2])/.exec(trimmed);
  return m ? `${m[1]}-${m[2]}-01` : null;
}

function addDaysISO(isoDate: string, days: number): string {
  const baseMs = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(baseMs + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Exact `big.js` (`round2`) parser for financial form inputs.
 * - Preserves `BLANK != ZERO`: empty / null / undefined -> `{ ok: true, value: null }`.
 * - Preserves explicit zero: `"0"` / `"0,00"` / `"0.00"` -> `{ ok: true, value: 0 }`.
 * - Supports Turkish (`"12.000,50"`, `"12.000"`) and standard (`"12000.50"`, `"12,000.50"`) formats.
 * - Never performs JS `Number` binary floating-point arithmetic.
 */
export function parseFlexibleMoneyInput(
  raw: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_MONEY_AMOUNT) {
      return { ok: false, error: "Geçerli bir tutar girin." };
    }
    return { ok: true, value: round2(decimal(raw)) };
  }

  const cleaned = String(raw)
    .replace(/\u00a0/g, " ")
    .trim()
    .replace(/\s+/g, "")
    .replace(/(?:TL|TRY|USD|EUR|GBP|₺|\$|€|£)$/i, "");

  if (!cleaned) {
    return { ok: true, value: null };
  }
  if (cleaned.startsWith("-") || cleaned === "+") {
    return { ok: false, error: "Geçerli bir tutar girin." };
  }

  let normalized = cleaned.startsWith("+") ? cleaned.slice(1) : cleaned;

  if (normalized.includes(",")) {
    if (/^\d{1,3}(,\d{3})+\.\d+$/.test(normalized)) {
      normalized = normalized.replace(/,/g, "");
    } else if (
      /^\d{1,3}(\.\d{3})*(,\d+)?$/.test(normalized) ||
      /^\d+(,\d+)?$/.test(normalized)
    ) {
      normalized = normalized.replace(/\./g, "").replace(",", ".");
    } else {
      return { ok: false, error: "Geçerli bir tutar girin." };
    }
  } else if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, "");
  }

  if (!isNumericString(normalized)) {
    return { ok: false, error: "Geçerli bir tutar girin." };
  }

  try {
    const parsed = round2(decimal(normalized));
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_MONEY_AMOUNT) {
      return { ok: false, error: "Geçerli bir tutar girin." };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: "Geçerli bir tutar girin." };
  }
}

export interface PaymentDetailRow {
  id: string;
  name: string;
  recurrence_type: string;
  source_notes: string | null;
  due_day: number | null;
  due_date: string | null;
  default_amount: number | null;
  currency: string;
  amount_confidence: string;
  direction: string;
  priority: string;
  flexibility_class: string | null;
  status: string;
  category_id: string | null;
  provider_party_id: string | null;
  owner_party_id: string | null;
  cash_account_id: string | null;
  cost_center_id: string | null;
  project_id: string | null;
  department_id: string | null;
  description: string | null;
  iban: string | null;
  tdhp_expense_code: string;
  auto_match_vkn: string | null;
}

/**
 * FND-08 safe loader for `/payments/[paymentId]/edit`:
 * Validates UUID format BEFORE touching PostgreSQL so malformed IDs return `null`
 * with zero SQL queries (preventing PG `22P02` 500 errors). Also returns `null` when
 * the template does not exist or is hidden by active `legal_entity_id` RLS.
 */
export async function getPaymentDetail(
  pool: Pick<Pool, "query">,
  paymentId: string,
): Promise<PaymentDetailRow | null> {
  if (!isValidPaymentUuid(paymentId)) {
    return null;
  }
  const normalizedId = paymentId.trim();
  const r = await pool.query<{
    id: string;
    name: string;
    recurrence_type: string | null;
    source_notes: string | null;
    due_day: number | null;
    due_date: string | null;
    default_amount: string | number | null;
    currency: string | null;
    amount_confidence: string | null;
    direction: string | null;
    priority: string | null;
    flexibility_class: string | null;
    status: string | null;
    category_id: string | null;
    provider_party_id: string | null;
    owner_party_id: string | null;
    cash_account_id: string | null;
    cost_center_id: string | null;
    project_id: string | null;
    department_id: string | null;
    description: string | null;
    iban: string | null;
    tdhp_expense_code: string | null;
    auto_match_vkn: string | null;
  }>(
    `select p.id::text as id,
            p.name,
            p.recurrence_type,
            p.source_notes,
            p.due_day,
            to_char(p.due_date, 'YYYY-MM-DD') as due_date,
            p.default_amount,
            coalesce(p.currency, 'TRY') as currency,
            p.amount_confidence,
            p.direction,
            p.priority,
            p.flexibility_class,
            p.status,
            p.category_id::text as category_id,
            p.provider_party_id::text as provider_party_id,
            p.owner_party_id::text as owner_party_id,
            p.cash_account_id::text as cash_account_id,
            p.cost_center_id::text as cost_center_id,
            p.project_id::text as project_id,
            p.department_id::text as department_id,
            p.description,
            to_jsonb(p)->>'iban' as iban,
            coalesce(to_jsonb(p)->>'tdhp_expense_code', '770') as tdhp_expense_code,
            to_jsonb(p)->>'auto_match_vkn' as auto_match_vkn
       from public.payments p
      where p.id = $1::uuid`,
    [normalizedId],
  );
  if ((r.rowCount ?? 0) === 0 || !r.rows[0]) {
    return null;
  }
  const row = r.rows[0];
  return {
    id: row.id,
    name: row.name,
    recurrence_type: resolveEffectiveRecurrence(row.recurrence_type, row.source_notes),
    source_notes: row.source_notes,
    due_day: row.due_day,
    due_date: row.due_date,
    default_amount: moneyOrNull(row.default_amount),
    currency: (row.currency ?? "TRY").toUpperCase(),
    amount_confidence: row.amount_confidence ?? "known",
    direction: row.direction ?? "outflow",
    priority: row.priority ?? "normal",
    flexibility_class: row.flexibility_class,
    status: row.status ?? "active",
    category_id: row.category_id,
    provider_party_id: row.provider_party_id,
    owner_party_id: row.owner_party_id,
    cash_account_id: row.cash_account_id,
    cost_center_id: row.cost_center_id,
    project_id: row.project_id,
    department_id: row.department_id,
    description: row.description,
    iban: row.iban,
    tdhp_expense_code: row.tdhp_expense_code ?? "770",
    auto_match_vkn: row.auto_match_vkn,
  };
}

const CALENDAR_BASE_SQL = `
  select i.id, i.payment_id, coalesce(p.name, '(silinmiş kalem)') as name,
         to_char(i.due_date, 'YYYY-MM-DD') as due_date,
         i.amount, i.amount_status, i.status,
         i.paid_amount, i.risk_level, i.risk_reasons, i.note,
         i.currency, i.direction, p.priority, p.flexibility_class as flexibility, c.name as category,
         (i.source_row_id is not null or p.source_row_id is not null) as source_linked,
         to_jsonb(i)->>'linked_invoice_id' as linked_invoice_id,
         to_jsonb(i)->>'paid_from_account_id' as paid_from_account_id
    from public.payment_instances i
    left join public.payments p on p.id = i.payment_id
    left join public.categories c on c.id = p.category_id
`;

/**
 * 3-Surface Parity calendar loader (`/payments/calendar`):
 * Queries active non-cancelled outflow `payment_instances` by actual `due_date` range
 * (`due_date >= monthStartISO and due_date <= monthEndISO`) rather than `instance_month`.
 * When an instance is shifted across a month boundary (e.g. `2026-11-30` + 7d -> `2026-12-07`),
 * it leaves November's calendar and appears on December 7, matching `/payments` radar 1:1.
 */
export async function loadCalendarMonthInstances(
  pool: Pick<Pool, "query">,
  monthStartISO: string,
  monthEndISO: string,
): Promise<InstanceRow[]> {
  assertISODateString(monthStartISO);
  assertISODateString(monthEndISO);
  const res = await pool.query(
    CALENDAR_BASE_SQL +
      `where i.due_date >= $1::date
         and i.due_date <= $2::date
         and i.status <> 'cancelled'
         and i.cancelled_at is null
         and coalesce(i.direction, 'outflow') = 'outflow'
       order by i.due_date asc, i.amount desc nulls last, i.id asc`,
    [monthStartISO, monthEndISO],
  );
  return res.rows.map(mapInstanceRow);
}

async function assertCashflowAndAccountingPeriodsUnlockedWithClient(
  client: PoolClient,
  datesOrMonths: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  const uniqueMonths: string[] = [];
  for (const item of datesOrMonths) {
    const m = normalizeMonthStartISO(item);
    if (m && !uniqueMonths.includes(m)) {
      uniqueMonths.push(m);
    }
  }
  if (uniqueMonths.length > 0) {
    try {
      const cmRes = await client.query(
        `select 1 from public.cashflow_months where month_start = any($1::date[]) and status = 'locked' limit 1`,
        [uniqueMonths],
      );
      if ((cmRes.rowCount ?? 0) > 0) {
        throw new DomainError("CONFLICT", PERIOD_LOCKED_USER_MESSAGE);
      }
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (!isMissingSchemaError(err)) throw err;
    }
  }
  await assertAccountingPeriodUnlockedWithClient(client, datesOrMonths);
}

async function enforcePartialMakerCheckerWithClient(
  client: PoolClient,
  params: {
    instanceId: string;
    direction: string | null | undefined;
    approvalStatus: string | null | undefined;
    effectiveAmount: number;
    currency: string;
    dueDateISO: string | null;
    actorId: string;
    onApprovalCommitted: () => void;
  },
): Promise<void> {
  const dir = params.direction ?? "outflow";
  if (dir !== "outflow") return;

  const statusStr = String(params.approvalStatus ?? "not_required");
  if (statusStr === "pending_approval" || statusStr === "rejected") {
    throw new DomainError(
      "FORBIDDEN",
      "Bu ödeme kalemi ikinci onay (maker-checker) bekliyor veya reddedildi; onaylanmadan ödenmiş işaretlenemez.",
    );
  }

  let firedCount = 0;
  try {
    await client.query("savepoint sp_f31_settle_rule_eval");
    const fired = await evaluateRulesWithClient(client, {
      subjectTable: "payment_instances",
      triggerKind: "payment",
      amount: params.effectiveAmount,
      currency: params.currency,
    });
    firedCount = fired.length;
    await client.query("release savepoint sp_f31_settle_rule_eval");
  } catch (err) {
    await client.query("rollback to savepoint sp_f31_settle_rule_eval").catch(() => undefined);
    await client.query("release savepoint sp_f31_settle_rule_eval").catch(() => undefined);
    if (isMissingSchemaError(err) || (err instanceof Error && err.message.includes("beklenmeyen SQL"))) {
      return;
    }
    throw err;
  }

  if (firedCount === 0) return;

  if (statusStr === "approved") {
    try {
      await client.query("savepoint sp_f31_verify_approved");
      const appCheck = await client.query(
        `select 1
           from public.approvals
          where subject_table = 'payment_instances'
            and subject_id = $1::uuid
            and status = 'approved'
          limit 1`,
        [params.instanceId],
      );
      await client.query("release savepoint sp_f31_verify_approved");
      if ((appCheck.rowCount ?? 0) > 0) {
        return;
      }
    } catch (err) {
      await client.query("rollback to savepoint sp_f31_verify_approved").catch(() => undefined);
      await client.query("release savepoint sp_f31_verify_approved").catch(() => undefined);
      if (isMissingSchemaError(err) || (err instanceof Error && err.message.includes("beklenmeyen SQL"))) {
        return;
      }
      throw err;
    }
  }

  try {
    await client.query("savepoint sp_f31_queue_approval");
    const evaluated = await evaluateAndRequestIfNeededWithClient(client, {
      ruleInput: {
        subjectTable: "payment_instances",
        triggerKind: "payment",
        amount: params.effectiveAmount,
        currency: params.currency,
      },
      subjectId: params.instanceId,
      subjectLabel: params.dueDateISO
        ? `Ödeme kalemi (${params.dueDateISO})`
        : `Ödeme kalemi (${params.instanceId.slice(0, 8)})`,
      amount: params.effectiveAmount,
      currency: params.currency,
      actorId: params.actorId,
    });
    if (evaluated.approvalId) {
      await client.query(
        `update public.payment_instances
            set approval_status = 'pending_approval', approval_id = $2
          where id = $1`,
        [params.instanceId, evaluated.approvalId],
      );
      await client.query("release savepoint sp_f31_queue_approval");
      await client.query("commit");
      params.onApprovalCommitted();
    } else {
      await client.query("rollback to savepoint sp_f31_queue_approval").catch(() => undefined);
      await client.query("release savepoint sp_f31_queue_approval").catch(() => undefined);
    }
  } catch {
    await client.query("rollback to savepoint sp_f31_queue_approval").catch(() => undefined);
    await client.query("release savepoint sp_f31_queue_approval").catch(() => undefined);
  }

  throw new DomainError(
    "FORBIDDEN",
    "Bu ödeme kritik onay eşiğini aşıyor; bağımsız ikinci onay tamamlanmadan ödenmiş işaretlenemez.",
  );
}

async function syncPartialOrPaidSettlementWithClient(
  client: PoolClient,
  input: {
    instanceId: string;
    previousPaidAmount: number;
    totalPaidAmount: number;
    status: "paid" | "partial";
    cashAccountId?: string | null;
    settledDateISO?: string | null;
    actorId: string;
  },
): Promise<{ cashAccountId: string | null; bankTransactionId: string | null; journalEntryId: string | null }> {
  const prevClean = decimal(input.previousPaidAmount).gt(0)
    ? round2(decimal(input.previousPaidAmount))
    : 0;
  const totalClean = round2(decimal(input.totalPaidAmount));
  if (totalClean <= 0) {
    return { cashAccountId: null, bankTransactionId: null, journalEntryId: null };
  }

  const deltaAmount = round2(decimal(totalClean).minus(decimal(prevClean)));
  const effectiveAmount = deltaAmount > 0 ? deltaAmount : totalClean;
  if (effectiveAmount <= 0) {
    return { cashAccountId: null, bankTransactionId: null, journalEntryId: null };
  }

  try {
    await client.query("savepoint sp_f31_settle_bridge");

    const metaRes = await client.query<{
      id: string;
      payment_id: string | null;
      due_date: string;
      currency: string;
      direction: string;
      paid_from_account_id: string | null;
      payment_name: string | null;
      template_cash_account_id: string | null;
      provider_party_id: string | null;
      cost_center_id: string | null;
      project_id: string | null;
      department_id: string | null;
      linked_invoice_id: string | null;
      tdhp_expense_code: string | null;
    }>(
      `select i.id::text as id,
              i.payment_id::text as payment_id,
              to_char(i.due_date, 'YYYY-MM-DD') as due_date,
              coalesce(i.currency, p.currency, 'TRY') as currency,
              coalesce(i.direction, p.direction, 'outflow') as direction,
              i.paid_from_account_id::text as paid_from_account_id,
              p.name as payment_name,
              p.cash_account_id::text as template_cash_account_id,
              p.provider_party_id::text as provider_party_id,
              p.cost_center_id::text as cost_center_id,
              p.project_id::text as project_id,
              p.department_id::text as department_id,
              i.linked_invoice_id::text as linked_invoice_id,
              coalesce(p.tdhp_expense_code, '770') as tdhp_expense_code
         from public.payment_instances i
         left join public.payments p on p.id = i.payment_id
        where i.id = $1
        limit 1`,
      [input.instanceId],
    );
    if (metaRes.rowCount !== 1) {
      await client.query("release savepoint sp_f31_settle_bridge");
      return { cashAccountId: null, bankTransactionId: null, journalEntryId: null };
    }
    const meta = metaRes.rows[0];

    const linkedInvoiceId = meta.linked_invoice_id;
    const tdhpExpenseCode = (meta.tdhp_expense_code ?? "770").trim() || "770";
    const explicitAccountId = input.cashAccountId?.trim() || null;
    const candidateAccountId =
      explicitAccountId ?? meta.paid_from_account_id ?? meta.template_cash_account_id ?? null;

    let resolvedAccount: {
      id: string;
      name: string;
      account_type: string;
      currency: string;
      has_bank_account: boolean;
    } | null = null;

    if (candidateAccountId) {
      const accRes = await client.query<{
        id: string;
        name: string;
        account_type: string;
        currency: string;
        has_bank_account: boolean;
      }>(
        `select ca.id::text as id,
                ca.name,
                ca.account_type,
                ca.currency,
                (ba.cash_account_id is not null) as has_bank_account
           from public.cash_accounts ca
           left join public.bank_accounts ba on ba.cash_account_id = ca.id
          where ca.id = $1
            and ca.is_active = true
          limit 1`,
        [candidateAccountId],
      );
      if (accRes.rowCount === 1) {
        if (accRes.rows[0].currency !== meta.currency) {
          if (explicitAccountId) {
            throw new DomainError(
              "VALIDATION",
              `Seçilen kasa/banka hesabı döviz cinsi (${accRes.rows[0].currency}) ödeme döviz cinsi (${meta.currency}) ile uyuşmuyor.`,
            );
          }
        } else {
          resolvedAccount = accRes.rows[0];
        }
      }
    }

    if (!resolvedAccount) {
      const fallbackRes = await client.query<{
        id: string;
        name: string;
        account_type: string;
        currency: string;
        has_bank_account: boolean;
      }>(
        `select ca.id::text as id,
                ca.name,
                ca.account_type,
                ca.currency,
                (ba.cash_account_id is not null) as has_bank_account
           from public.cash_accounts ca
           left join public.bank_accounts ba on ba.cash_account_id = ca.id
          where ca.is_active = true
            and ca.currency = $1
            and ca.account_type in ('bank_account', 'cash')
          order by (ba.cash_account_id is not null) desc, ca.created_at asc
          limit 1`,
        [meta.currency],
      );
      if (fallbackRes.rowCount === 1) {
        resolvedAccount = fallbackRes.rows[0];
      }
    }

    const entryDateISO =
      input.settledDateISO && /^\d{4}-\d{2}-\d{2}$/.test(input.settledDateISO)
        ? input.settledDateISO
        : currentIstanbulDateISO();

    let bankTransactionId: string | null = null;
    if (resolvedAccount && resolvedAccount.has_bank_account) {
      const signedAmount =
        meta.direction === "inflow" ? effectiveAmount : round2(decimal(0).minus(decimal(effectiveAmount)));
      const dedupeHash = createHash("sha256")
        .update(
          `payment_instance_settle:${input.instanceId}:${input.status}:${decimal(totalClean).toFixed(2)}`,
        )
        .digest("hex");
      const txKind =
        tdhpExpenseCode === "360" || tdhpExpenseCode === "361"
          ? "tax_payment"
          : tdhpExpenseCode === "335"
            ? "payroll"
            : "standard";
      const label = meta.payment_name ?? "Planlı ödeme";

      const existingBt = await client.query<{ id: string }>(
        `select id::text as id
           from public.bank_transactions
          where bank_account_id = $1
            and dedupe_hash = $2
          limit 1`,
        [resolvedAccount.id, dedupeHash],
      );
      if (existingBt.rowCount === 1) {
        bankTransactionId = existingBt.rows[0].id;
      } else {
        const insBt = await client.query<{ id: string }>(
          `insert into public.bank_transactions
             (bank_account_id, txn_date, value_date, description, amount, currency,
              category, category_rule, status, matched_entity_table, matched_entity_id,
              match_confidence, matched_at, transaction_kind, dedupe_hash)
           values ($1, $2::date, $2::date, $3, $4::numeric, $5,
                   'payment_settlement', 'radar_settlement', 'matched', 'payment_instances', $6::uuid,
                   1.0000, now(), $7, $8)
           returning id::text as id`,
          [
            resolvedAccount.id,
            entryDateISO,
            `${label} (${input.status === "partial" ? "Kısmi ödeme" : "Ödeme kapama"})`,
            signedAmount,
            meta.currency,
            input.instanceId,
            txKind,
            dedupeHash,
          ],
        );
        if (insBt.rowCount === 1) {
          bankTransactionId = insBt.rows[0].id;
          await audit(client, {
            actor: input.actorId,
            action: "settle_payment_bank_tx",
            entityTable: "bank_transactions",
            entityId: bankTransactionId,
            before: null,
            after: {
              bank_account_id: resolvedAccount.id,
              matched_entity_table: "payment_instances",
              matched_entity_id: input.instanceId,
              amount: signedAmount,
              currency: meta.currency,
              status: "matched",
            },
          });
        }
      }
    }

    let journalEntryId: string | null = null;
    if (meta.direction !== "transfer") {
      const liquidAccountCode = resolvedAccount?.account_type === "cash" ? "100" : "102";
      let counterCode = "770";
      if (meta.direction === "inflow") {
        counterCode = linkedInvoiceId || meta.provider_party_id ? "120" : "600";
      } else if (linkedInvoiceId) {
        counterCode = "320";
      } else {
        const checkAcc = await client.query<{ code: string }>(
          `select code from public.management_accounts where code = $1 and is_active = true limit 1`,
          [tdhpExpenseCode],
        );
        counterCode = checkAcc.rowCount === 1 ? checkAcc.rows[0].code : "770";
      }

      const idempotencyKey = bankTransactionId
        ? `bank_tx:settled:${bankTransactionId}`
        : `payment_instance:settled:${input.instanceId}:${input.status}:${decimal(totalClean).toFixed(2)}`;

      const posted = await postJournalEntryWithClient(
        client,
        {
          entryDate: entryDateISO,
          sourceType: "payment_instance",
          sourceId: input.instanceId,
          idempotencyKey,
          currency: meta.currency,
          description: `${meta.payment_name ?? "Ödeme"} kapaması (${meta.due_date})`,
          lines:
            meta.direction === "inflow"
              ? [
                  {
                    accountCode: liquidAccountCode,
                    debitNative: effectiveAmount,
                    creditNative: 0,
                    memo: "Tahsilat girişi",
                  },
                  {
                    accountCode: counterCode,
                    debitNative: 0,
                    creditNative: effectiveAmount,
                    partyId: meta.provider_party_id,
                    costCenterId: meta.cost_center_id,
                    projectId: meta.project_id,
                    departmentId: meta.department_id,
                    memo: "Gelir / alacak kapaması",
                  },
                ]
              : [
                  {
                    accountCode: counterCode,
                    debitNative: effectiveAmount,
                    creditNative: 0,
                    partyId: meta.provider_party_id,
                    costCenterId: meta.cost_center_id,
                    projectId: meta.project_id,
                    departmentId: meta.department_id,
                    memo: linkedInvoiceId ? "Satıcı borcu kapaması" : "Planlı gider tahakkuk/ödeme",
                  },
                  {
                    accountCode: liquidAccountCode,
                    debitNative: 0,
                    creditNative: effectiveAmount,
                    memo: "Banka / kasa çıkışı",
                  },
                ],
        },
        input.actorId,
      );
      journalEntryId = posted.entryId;
    }

    if (resolvedAccount) {
      await client.query(
        `update public.payment_instances set paid_from_account_id = $2 where id = $1`,
        [input.instanceId, resolvedAccount.id],
      );
    }
    if (bankTransactionId || journalEntryId) {
      try {
        await client.query("savepoint sp_f31_0119_write");
        await client.query(
          `update public.payment_instances
              set bank_transaction_id = coalesce($2::uuid, bank_transaction_id),
                  journal_entry_id = coalesce($3::uuid, journal_entry_id)
            where id = $1`,
          [input.instanceId, bankTransactionId, journalEntryId],
        );
        await client.query("release savepoint sp_f31_0119_write");
      } catch (err) {
        await client.query("rollback to savepoint sp_f31_0119_write").catch(() => undefined);
        await client.query("release savepoint sp_f31_0119_write").catch(() => undefined);
        if (!isMissingSchemaError(err)) throw err;
      }
    }

    await client.query("release savepoint sp_f31_settle_bridge");
    return {
      cashAccountId: resolvedAccount?.id ?? null,
      bankTransactionId,
      journalEntryId,
    };
  } catch (err) {
    await client.query("rollback to savepoint sp_f31_settle_bridge").catch(() => undefined);
    await client.query("release savepoint sp_f31_settle_bridge").catch(() => undefined);
    if (isMissingSchemaError(err)) {
      return { cashAccountId: null, bankTransactionId: null, journalEntryId: null };
    }
    if (err instanceof Error && err.message.includes("beklenmeyen SQL")) {
      return { cashAccountId: null, bankTransactionId: null, journalEntryId: null };
    }
    throw err;
  }
}

export interface PartialPaymentOptions extends SettlementOptions {
  /**
   * - `"set"` (default UI contract): `paidAmount` sets the cumulative paid total `< amount`.
   *   Rapid double-clicks submitting the exact same `paidAmount` under `FOR UPDATE` return
   *   `idempotentNoop: true` with zero duplicate `UPDATE` / `audit_logs` / journal writes.
   * - `"accumulate"`: `paidAmount` is an incremental tranche added onto existing `paid_amount`
   *   under `FOR UPDATE` (`12.000` + `10.000` -> `22.000` remaining `8.000`; exact completion
   *   transitions to `paid`; overpayment `> amount` rejects with `DomainError("VALIDATION")`).
   */
  mode?: "set" | "accumulate";
}

export interface PartialPaymentResult {
  instanceId: string;
  status: "partial" | "paid";
  paidAmount: number;
  remainingAmount: number | null;
  idempotentNoop: boolean;
}

/**
 * Ek B G03 & concurrency-safe partial payment recorder:
 * Acquires `SELECT ... FOR UPDATE` on `public.payment_instances`, uses pure `big.js` (`decimal`/`round2`),
 * enforces both `cashflow_months` and `accounting_periods` locks before any write, deduplicates rapid
 * identical double-clicks (`idempotentNoop = true`), serializes concurrent partial tranches cleanly,
 * verifies `updRes.rowCount === 1` before `audit()`, and syncs settlement artifacts + risk flags.
 */
export async function recordPaymentInstancePartial(
  pool: Pool,
  instanceId: string,
  rawPaidAmount: number | string,
  actorId: string,
  options?: PartialPaymentOptions,
): Promise<PartialPaymentResult> {
  if (!isValidPaymentUuid(instanceId)) {
    throw new DomainError("VALIDATION", "Geçersiz ödeme örneği kimliği.");
  }
  const parsedPaid = parseFlexibleMoneyInput(rawPaidAmount);
  if (!parsedPaid.ok || parsedPaid.value == null || decimal(parsedPaid.value).lte(0)) {
    throw new DomainError("VALIDATION", "Kısmi tutar toplamdan küçük ve sıfırdan büyük olmalı");
  }
  const inputAmount = parsedPaid.value;
  const mode = options?.mode ?? "set";
  const normalizedId = instanceId.trim();

  const client = await pool.connect();
  let approvalCommitted = false;
  try {
    await client.query("begin");
    const before = await client.query<{
      id: string;
      status: string;
      amount: string | number | null;
      paid_amount: string | number | null;
      direction: string;
      currency: string;
      approval_status: string | null;
      due_date: string;
      instance_month: string;
    }>(
      `select id::text as id,
              status,
              amount,
              paid_amount,
              coalesce(direction, 'outflow') as direction,
              coalesce(currency, 'TRY') as currency,
              approval_status,
              to_char(due_date, 'YYYY-MM-DD') as due_date,
              to_char(instance_month, 'YYYY-MM-DD') as instance_month
         from public.payment_instances
        where id = $1::uuid
        for update`,
      [normalizedId],
    );
    if (before.rowCount !== 1) {
      throw await instanceMissingReason(client, normalizedId);
    }
    const current = before.rows[0];
    const currentStatus = String(current.status);
    if (!PAYABLE_FROM.has(currentStatus)) {
      throw new DomainError(
        "CONFLICT",
        `payment_instances ${normalizedId}: '${currentStatus}' durumundan kısmi ödendi işaretlenemez`,
      );
    }

    await assertCashflowAndAccountingPeriodsUnlockedWithClient(client, [
      current.instance_month,
      current.due_date,
      options?.settledDateISO,
    ]);

    const total = moneyOrNull(current.amount);
    const previousPaid =
      currentStatus === "partial" ? (moneyOrNull(current.paid_amount) ?? 0) : 0;

    if (
      mode === "set" &&
      currentStatus === "partial" &&
      decimal(previousPaid).eq(decimal(inputAmount))
    ) {
      await client.query("rollback");
      return {
        instanceId: normalizedId,
        status: "partial",
        paidAmount: previousPaid,
        remainingAmount:
          total == null ? null : round2(decimal(total).minus(decimal(previousPaid))),
        idempotentNoop: true,
      };
    }

    let nextPaid: number;
    let nextStatus: "partial" | "paid" = "partial";

    if (mode === "accumulate") {
      nextPaid = round2(decimal(previousPaid).plus(decimal(inputAmount)));
      if (total != null) {
        if (decimal(nextPaid).gt(decimal(total))) {
          throw new DomainError(
            "VALIDATION",
            "Kısmi ödeme dilimleri toplam tutarı aşamaz; kalan bakiye korundu.",
          );
        }
        if (decimal(nextPaid).eq(decimal(total))) {
          nextStatus = "paid";
        }
      }
    } else {
      if (total != null && decimal(inputAmount).gte(decimal(total))) {
        throw new DomainError(
          "VALIDATION",
          "Kısmi tutar toplamdan küçük ve sıfırdan büyük olmalı",
        );
      }
      if (currentStatus === "partial" && decimal(inputAmount).lt(decimal(previousPaid))) {
        throw new DomainError(
          "VALIDATION",
          "Kısmi ödenen tutar mevcut tahsilattan küçük olamaz; azaltmak için önce geri al (ters kayıt) uygulayın.",
        );
      }
      nextPaid = inputAmount;
    }

    const effectiveAmount =
      total != null && decimal(total).gt(decimal(nextPaid)) ? total : nextPaid;

    await enforcePartialMakerCheckerWithClient(client, {
      instanceId: normalizedId,
      direction: current.direction,
      approvalStatus: current.approval_status,
      effectiveAmount,
      currency: String(current.currency ?? "TRY"),
      dueDateISO: current.due_date ?? null,
      actorId,
      onApprovalCommitted: () => {
        approvalCommitted = true;
      },
    });

    const updRes = await client.query(
      `update public.payment_instances
          set status = $2,
              paid_amount = $3::numeric,
              paid_at = now()
        where id = $1::uuid`,
      [normalizedId, nextStatus, nextPaid],
    );
    if (updRes.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "Ödeme örneği güncellenemedi veya yetkiniz yok.");
    }

    await audit(client, {
      actor: actorId,
      action: nextStatus === "paid" ? "mark_paid" : "mark_partial",
      entityTable: "payment_instances",
      entityId: normalizedId,
      before: current,
      after: { status: nextStatus, paid_amount: nextPaid },
    });

    await syncPartialOrPaidSettlementWithClient(client, {
      instanceId: normalizedId,
      previousPaidAmount: previousPaid,
      totalPaidAmount: nextPaid,
      status: nextStatus,
      cashAccountId: options?.cashAccountId ?? null,
      settledDateISO: options?.settledDateISO ?? null,
      actorId,
    });

    const todayISO =
      options?.settledDateISO && /^\d{4}-\d{2}-\d{2}$/.test(options.settledDateISO)
        ? options.settledDateISO
        : currentIstanbulDateISO();
    await refreshRiskFlagsWithClient(client, todayISO);

    await client.query("commit");
    return {
      instanceId: normalizedId,
      status: nextStatus,
      paidAmount: nextPaid,
      remainingAmount:
        total == null
          ? null
          : nextStatus === "paid"
            ? 0
            : round2(decimal(total).minus(decimal(nextPaid))),
      idempotentNoop: false,
    };
  } catch (err) {
    if (!approvalCommitted) {
      await client.query("rollback").catch(() => undefined);
    }
    translatePeriodLockError(err);
  } finally {
    client.release();
  }
}

export interface ShiftedInstanceSummary {
  id: string;
  previousDueDate: string;
  dueDate: string;
  status: string;
}

export interface ShiftDueDateResult {
  shiftedCount: number;
  rows: ShiftedInstanceSummary[];
}

/**
 * Atomic date-shift (`+7d` / `+14d` / `+Nd`) with `FOR UPDATE` row lock, closed-period precheck
 * across `instance_month`, old `due_date`, and target `due_date` (zero mutations on locked period),
 * `rescheduled_from_date` provenance preservation, `late -> unpaid` rollover when shifted to
 * `>= todayISO`, `rowCount` guard before `audit()`, and immediate `refreshRiskFlagsWithClient`.
 */
export async function shiftPaymentInstancesDueDate(
  pool: Pool,
  instanceIds: ReadonlyArray<string>,
  shiftDays: number,
  todayISO: string,
  actorId: string,
): Promise<ShiftDueDateResult> {
  assertISODateString(todayISO);
  if (!Number.isInteger(shiftDays) || shiftDays <= 0 || shiftDays > 365) {
    throw new DomainError("VALIDATION", "Kaydırma gün sayısı 1 ile 365 arasında tam sayı olmalıdır.");
  }
  const uniqueIds = [...new Set(instanceIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
  if (uniqueIds.length === 0 || !uniqueIds.every(isValidPaymentUuid)) {
    throw new DomainError("VALIDATION", "Geçerli ödeme örneği kimliği seçilmelidir.");
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const beforeRes = await client.query<{
      id: string;
      instance_month: string;
      due_date: string;
      status: string;
    }>(
      `select id::text as id,
              to_char(instance_month, 'YYYY-MM-DD') as instance_month,
              to_char(due_date, 'YYYY-MM-DD') as due_date,
              status
         from public.payment_instances
        where id = any($1::uuid[])
          and cancelled_at is null
          and status in ('unpaid', 'planned', 'late')
        order by due_date asc, id asc
        for update`,
      [uniqueIds],
    );

    if (beforeRes.rows.length === 0) {
      await client.query("rollback");
      return { shiftedCount: 0, rows: [] };
    }

    const periodCandidates: string[] = [];
    for (const row of beforeRes.rows) {
      periodCandidates.push(row.instance_month, row.due_date, addDaysISO(row.due_date, shiftDays));
    }
    await assertCashflowAndAccountingPeriodsUnlockedWithClient(client, periodCandidates);

    const lockedIds = beforeRes.rows.map((r) => r.id);
    let updRes: {
      rowCount: number | null;
      rows: Array<{ id: string; due_date: string; status: string }>;
    };

    try {
      await client.query("savepoint sp_f31_shift_with_provenance");
      updRes = await client.query<{ id: string; due_date: string; status: string }>(
        `update public.payment_instances
            set rescheduled_from_date = coalesce(rescheduled_from_date, due_date),
                due_date = (due_date + ($2::int * interval '1 day'))::date
          where id = any($1::uuid[])
            and cancelled_at is null
            and status in ('unpaid', 'planned', 'late')
         returning id::text as id, to_char(due_date, 'YYYY-MM-DD') as due_date, status`,
        [lockedIds, shiftDays],
      );
      await client.query("release savepoint sp_f31_shift_with_provenance");
    } catch (err) {
      await client.query("rollback to savepoint sp_f31_shift_with_provenance").catch(() => undefined);
      await client.query("release savepoint sp_f31_shift_with_provenance").catch(() => undefined);
      if (!isMissingSchemaError(err)) throw err;
      updRes = await client.query<{ id: string; due_date: string; status: string }>(
        `update public.payment_instances
            set due_date = (due_date + ($2::int * interval '1 day'))::date
          where id = any($1::uuid[])
            and cancelled_at is null
            and status in ('unpaid', 'planned', 'late')
         returning id::text as id, to_char(due_date, 'YYYY-MM-DD') as due_date, status`,
        [lockedIds, shiftDays],
      );
    }

    const shiftedCount = updRes.rowCount ?? 0;
    if (shiftedCount < 1) {
      await client.query("rollback");
      return { shiftedCount: 0, rows: [] };
    }

    const beforeById = new Map(beforeRes.rows.map((r) => [r.id, r]));
    const summaryRows: ShiftedInstanceSummary[] = updRes.rows.map((r) => ({
      id: r.id,
      previousDueDate: beforeById.get(r.id)?.due_date ?? r.due_date,
      dueDate: r.due_date,
      status: r.status,
    }));

    const auditAction =
      shiftDays === 7
        ? "bulk_shift_due_7d"
        : shiftDays === 14
          ? "bulk_shift_due_14d"
          : `bulk_shift_due_${shiftDays}d`;

    await audit(client, {
      actor: actorId,
      action: auditAction,
      entityTable: "payment_instances",
      entityId: shiftedCount === 1 ? summaryRows[0]?.id ?? null : null,
      before: beforeRes.rows,
      after: {
        shiftDays,
        count: shiftedCount,
        rows: updRes.rows,
      },
    });

    await refreshRiskFlagsWithClient(client, todayISO);
    await client.query("commit");

    return { shiftedCount, rows: summaryRows };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    translatePeriodLockError(err);
  } finally {
    client.release();
  }
}

/**
 * Controlled payment template restore (`admin` / `finance_manager` only):
 * Clears `archived_at` under `app.allow_archive_restore = 'true'`, verifies `rowCount === 1`
 * before `audit("restore_record")`, regenerates missing open instances in the active window
 * (skipping locked months), and refreshes risk flags.
 */
export async function restoreArchivedPayment(
  pool: Pool,
  paymentId: string,
  todayISO: string,
  actorId: string,
): Promise<{ restoredId: string; generatedCount: number }> {
  if (!isValidPaymentUuid(paymentId)) {
    throw new DomainError("VALIDATION", "Geçersiz ödeme şablonu kimliği.");
  }
  assertISODateString(todayISO);
  const normalizedId = paymentId.trim();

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

    const before = await client.query(
      `select * from public.payments where id = $1::uuid for update`,
      [normalizedId],
    );
    if (before.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", "Kayıt bulunamadı.");
    }

    await client.query("select set_config('app.allow_archive_restore', 'true', true)");
    const upd = await client.query(
      `update public.payments
          set archived_at = null,
              archive_reason = null,
              archived_by_label = null,
              status = 'active'
        where id = $1::uuid`,
      [normalizedId],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "Kayıt geri yüklenemedi veya yetkiniz yok.");
    }

    await audit(client, {
      actor: actorId,
      action: "restore_record",
      entityTable: "payments",
      entityId: normalizedId,
      before: before.rows[0],
      after: { archived: false, status: "active", controlledRestore: true },
    });

    const m0 = `${todayISO.slice(0, 7)}-01`;
    let generatedCount = 0;
    for (const m of [addMonths(m0, -1), m0, addMonths(m0, 1)]) {
      const gen = await generateInstancesForMonthWithClient(client, m, actorId);
      generatedCount += gen.created;
    }
    await refreshRiskFlagsWithClient(client, todayISO);

    await client.query("commit");
    return { restoredId: normalizedId, generatedCount };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    translatePeriodLockError(err);
  } finally {
    client.release();
  }
}

export interface ArchivePaymentInput {
  reason: string;
  archivedByLabel: string;
}

// Archive cascade only ever selects unpaid/planned rows — 'late' is deliberately
// excluded from this bulk/automatic mutation (see reconcileInstancesWithClient),
// and this WHERE clause never selects partial/paid/already-cancelled rows at all.
const ARCHIVE_CASCADE_FROM = ["unpaid", "planned"];

export async function archivePayment(
  pool: Pool,
  id: string,
  input: ArchivePaymentInput,
  todayISO: string,
  actorId: string,
): Promise<void> {
  assertISODateString(todayISO);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const before = await client.query(
      `select id, status, archived_at, archive_reason, archived_by_label
       from public.payments where id=$1 for update`,
      [id],
    );
    if (before.rowCount !== 1) throw new Error("payment not found");
    const upd = await client.query(
      `update public.payments
         set status='archived', archived_at=now(), archive_reason=$2, archived_by_label=$3
       where id=$1`,
      [id, input.reason, input.archivedByLabel],
    );
    if (upd.rowCount === 1) {
      await audit(client, {
        actor: actorId,
        action: "archive_payment",
        entityTable: "payments",
        entityId: id,
        before: before.rows[0],
        after: {
          status: "archived",
          archive_reason: input.reason,
          archived_by_label: input.archivedByLabel,
        },
      });
    }

    // Cascade: only future (due_date >= todayISO) unpaid/planned instances — a
    // past-due-but-open row, or a currently-'late' row, is left alone (a real past
    // obligation should not be silently erased by an administrative archive action).
    // Reuses the same transaction/client as the archive itself — no second transaction.
    const eligible = await client.query<{ id: string }>(
      `select id from public.payment_instances
       where payment_id=$1 and status = any($2) and due_date >= $3
       order by due_date, id
       for update`,
      [id, ARCHIVE_CASCADE_FROM, todayISO],
    );
    for (const row of eligible.rows) {
      await cancelInstanceWithClient(client, row.id, `Ödeme arşivlendi: ${input.reason}`, actorId);
    }

    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export interface UpdatePaymentFields {
  name: string;
  recurrence_type: string;
  due_day: number | null;
  due_date: string | null;
  default_amount: number | null;
  amount_confidence: string;
  direction: string;
  priority: string;
  flexibility_class: string | null;
  status: string;
  category_id: string | null;
  provider_party_id: string | null;
  owner_party_id: string | null;
  cash_account_id: string | null;
  cost_center_id?: string | null;
  project_id?: string | null;
  department_id?: string | null;
  description: string | null;
}

/**
 * Faz 48 (D2): Evaluate live `approval_rules` (`amount_over_100k`, FX mismatch, `payment` triggers)
 * across open future outflow instances of an explicitly created/edited payment template.
 */
export async function requestApprovalsForOpenPaymentInstances(
  pool: Pool,
  paymentId: string,
  todayISO: string,
  actorId: string,
): Promise<number> {
  assertISODateString(todayISO);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const rows = await client.query<{
      id: string;
      amount: string | null;
      currency: string;
      direction: string;
      due_date: string;
      payment_name: string | null;
      approval_status: string;
    }>(
      `select i.id, i.amount, i.currency, coalesce(i.direction, p.direction, 'outflow') as direction,
              to_char(i.due_date,'YYYY-MM-DD') as due_date, p.name as payment_name, i.approval_status
         from public.payment_instances i
         left join public.payments p on p.id = i.payment_id
        where i.payment_id = $1
          and i.status in ('unpaid', 'planned', 'late')
          and i.due_date >= $2::date
          and i.amount is not null
        order by i.due_date, i.id
        for update of i`,
      [paymentId, todayISO],
    );
    let opened = 0;
    for (const r of rows.rows) {
      if (r.direction !== "outflow" || r.approval_status === "approved") continue;
      const evaluated = await evaluateAndRequestIfNeededWithClient(client, {
        ruleInput: {
          subjectTable: "payment_instances",
          triggerKind: "payment",
          amount: r.amount,
          currency: r.currency,
        },
        subjectId: r.id,
        subjectLabel: `${r.payment_name ?? "Ödeme"} (${r.due_date})`,
        amount: moneyOrNull(r.amount),
        currency: r.currency,
        actorId,
      });
      if (evaluated.approvalId) {
        await client.query(
          `update public.payment_instances set approval_status='pending_approval', approval_id=$2 where id=$1`,
          [r.id, evaluated.approvalId],
        );
        opened++;
      }
    }
    await client.query("commit");
    return opened;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/** Single-transaction payment-template update: template UPDATE + audit + instance
 * reconciliation (due_date/amount) + missing-instance generation (prev/current/next
 * month, across all active payments — matches ensureWindow's existing scope, not
 * narrowed to this payment) + risk refresh. Replaces the previous two-transaction
 * flow (payments UPDATE, then a separate ensureWindow call). */
export async function updatePaymentAndReconcile(
  pool: Pool,
  id: string,
  f: UpdatePaymentFields,
  todayISO: string,
  actorId: string,
): Promise<void> {
  assertISODateString(todayISO);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const before = await client.query(`select * from public.payments where id=$1 for update`, [id]);
    if (before.rowCount !== 1) throw new DomainError("payment not found");
    const upd = await client.query(
      `update public.payments set
         name=$2, recurrence_type=$3, due_day=$4, due_date=$5, default_amount=$6,
         amount_confidence=$7, direction=$8, priority=$9, flexibility_class=$10, status=$11,
         category_id=$12, provider_party_id=$13, owner_party_id=$14, cash_account_id=$15,
         description=$16, cost_center_id=$17, project_id=$18, department_id=$19
       where id=$1`,
      [
        id,
        f.name,
        f.recurrence_type,
        f.due_day,
        f.due_date,
        f.default_amount,
        f.amount_confidence,
        f.direction,
        f.priority,
        f.flexibility_class,
        f.status,
        f.category_id,
        f.provider_party_id,
        f.owner_party_id,
        f.cash_account_id,
        f.description,
        f.cost_center_id ?? null,
        f.project_id ?? null,
        f.department_id ?? null,
      ],
    );
    if (upd.rowCount === 1) {
      await audit(client, {
        actor: actorId,
        action: "update_payment",
        entityTable: "payments",
        entityId: id,
        before: before.rows[0],
        after: f,
      });
    }

    const reconcileFields: ReconcileFields = {
      dueDay: f.due_day,
      defaultAmount: f.default_amount,
      amountConfidence: f.amount_confidence,
    };
    await reconcileInstancesWithClient(client, id, reconcileFields, todayISO, actorId);

    const m0 = todayISO.slice(0, 7) + "-01";
    for (const m of [addMonths(m0, -1), m0, addMonths(m0, 1)]) {
      await generateInstancesForMonthWithClient(client, m, actorId);
    }
    await refreshRiskFlagsWithClient(client, todayISO);

    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }

  if (f.direction === "outflow" && f.default_amount != null) {
    await requestApprovalsForOpenPaymentInstances(pool, id, todayISO, actorId);
  }
}
