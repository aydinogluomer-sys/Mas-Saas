// F5.5 — Controlled execution of an approved optimization plan (`executeOptimizationPlan`).
//
// Separated from `src/lib/optimization/engine.ts` on purpose:
//   - `engine.ts` is the pure proposal generator (`runOptimization`) and `phase29:verify` asserts
//     at the source level that `engine.ts` itself contains zero SQL mutations to financial tables.
//   - `execution.ts` is the human-triggered post-approval execution bridge invoked ONLY after
//     Faz 24A 4-eyes approval (`approvals.status = 'approved'`) and closed-period verification
//     (`accounting_periods` + `cashflow_months`).
//   - Avoids updating `payment_instances.due_day` directly because `due_day` is `GENERATED ALWAYS
//     AS (extract(day from due_date)::int) STORED` in PostgreSQL 16 (`0003_payments.sql`).

import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { audit } from "@/lib/audit";
import type { OptimizationExecutionSummary } from "@/lib/approvals/engine";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  isPeriodLockTriggerError,
  isPgPeriodLockedError,
  translatePeriodLockError,
} from "@/lib/cashflow/period-lock";
import { isTurkishIban, isValidIbanChecksum } from "@/lib/counterparties/rules";
import { DomainError } from "@/lib/domain-error";
import { decimal, money, moneyOrNull } from "@/lib/money";
import { parseOrThrow } from "@/lib/validation";

const executeOptimizationPlanSchema = z.object({
  runId: z.uuid("Geçerli optimizasyon çalışması kimliği zorunludur"),
});

async function assertRunDatesNotInClosedPeriod(
  client: PoolClient,
  runId: string,
): Promise<void> {
  try {
    const lockRes = await client.query<{ locked_ym: string }>(
      `with touched_dates as (
         select rec.current_date_value as dt
           from public.optimization_recommendations rec
          where rec.run_id = $1::uuid
            and rec.action_kind in ('defer_payment', 'advance_payment')
            and rec.current_date_value is not null
         union
         select rec.proposed_date as dt
           from public.optimization_recommendations rec
          where rec.run_id = $1::uuid
            and rec.action_kind in ('defer_payment', 'advance_payment')
            and rec.proposed_date is not null
         union
         select pi.due_date as dt
           from public.optimization_recommendations rec
           join public.payment_instances pi on pi.id = rec.subject_id
          where rec.run_id = $1::uuid
            and rec.action_kind in ('defer_payment', 'advance_payment')
            and rec.subject_table = 'payment_instances'
         union
         select pi.instance_month as dt
           from public.optimization_recommendations rec
           join public.payment_instances pi on pi.id = rec.subject_id
          where rec.run_id = $1::uuid
            and rec.action_kind in ('defer_payment', 'advance_payment')
            and rec.subject_table = 'payment_instances'
            and pi.instance_month is not null
         union
         select inv.due_date as dt
           from public.optimization_recommendations rec
           join public.invoices inv on inv.id = rec.subject_id
          where rec.run_id = $1::uuid
            and rec.action_kind in ('defer_payment', 'advance_payment')
            and rec.subject_table = 'invoices'
            and inv.due_date is not null
         union
         select inv.issue_date as dt
           from public.optimization_recommendations rec
           join public.invoices inv on inv.id = rec.subject_id
          where rec.run_id = $1::uuid
            and rec.action_kind in ('defer_payment', 'advance_payment')
            and rec.subject_table = 'invoices'
            and inv.issue_date is not null
       ),
       touched_months as (
         select distinct date_trunc('month', dt)::date as m
           from touched_dates
          where dt is not null
       )
       select to_char(tm.m, 'YYYY-MM') as locked_ym
         from touched_months tm
        where exists (
                select 1 from public.cashflow_months cm
                 where cm.month_start = tm.m and cm.status = 'locked'
              )
           or exists (
                select 1 from public.accounting_periods ap
                 where ap.period_month = tm.m and ap.status = 'locked'
              )
        order by 1
        limit 1`,
      [runId],
    );
    if ((lockRes.rowCount ?? 0) > 0) {
      throw new DomainError("CONFLICT", PERIOD_LOCKED_USER_MESSAGE);
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    const code = (err as { code?: string })?.code;
    if (code !== "42P01" && code !== "42703") throw err;
  }
}

export async function executeOptimizationPlan(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<OptimizationExecutionSummary> {
  const { runId } = parseOrThrow(
    executeOptimizationPlanSchema,
    typeof raw === "string" ? { runId: raw } : raw,
    "Optimizasyon icrası",
  );

  const client = await pool.connect();
  try {
    await client.query("begin");

    const appRes = await client.query<{
      id: string;
      status: string;
      requested_by: string | null;
      decided_by: string | null;
      self_approved_override: boolean;
    }>(
      `select id::text,
              status,
              requested_by::text as requested_by,
              decided_by::text as decided_by,
              coalesce(self_approved_override, false) as self_approved_override
         from public.approvals
        where subject_table = 'optimization_runs'
          and subject_id = $1::uuid
        order by round_no desc
        limit 1
        for share`,
      [runId],
    );

    if (appRes.rowCount === 0 || appRes.rows[0].status !== "approved") {
      throw new DomainError(
        "CONFLICT",
        "Optimizasyon planı henüz onaylanmamış; icra öncesi /data/approvals üzerinden 4-göz onayı tamamlanmalıdır.",
      );
    }
    const approval = appRes.rows[0];
    if (!approval.decided_by) {
      throw new DomainError(
        "FORBIDDEN",
        "Onaylayan yetkili kimliği eksik olan optimizasyon planı icra edilemez.",
      );
    }
    if (
      approval.requested_by &&
      approval.requested_by === approval.decided_by &&
      !approval.self_approved_override
    ) {
      throw new DomainError(
        "FORBIDDEN",
        "4-göz (maker-checker) kuralı gereği talep eden kişi tarafından onaylanmış kayıt yetkili tek-operatör istisnası olmadan icra edilemez.",
      );
    }

    const runRes = await client.query<{
      id: string;
      name: string;
      currency: string;
      anchor_date: string;
      notes: string | null;
    }>(
      `select id::text, name, currency, to_char(anchor_date, 'YYYY-MM-DD') as anchor_date, notes
         from public.optimization_runs
        where id = $1::uuid
        for update`,
      [runId],
    );
    if (runRes.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", "Optimizasyon çalışması bulunamadı.");
    }
    const optRun = runRes.rows[0];
    if (optRun.notes && optRun.notes.includes("[EXECUTED:")) {
      await client.query("commit");
      return {
        runId,
        alreadyExecuted: true,
        deferredCount: 0,
        advancedCount: 0,
        paymentRunId: null,
        paymentRunCode: null,
        paymentRunItemCount: 0,
      };
    }

    await assertRunDatesNotInClosedPeriod(client, runId);

    const recsRes = await client.query<{
      id: string;
      action_kind: string;
      subject_table: string | null;
      subject_id: string | null;
      subject_label: string | null;
      current_date_value: string | null;
      proposed_date: string | null;
      amount: string | null;
      currency: string;
    }>(
      `select id::text, action_kind, subject_table, subject_id::text, subject_label,
              to_char(current_date_value, 'YYYY-MM-DD') as current_date_value,
              to_char(proposed_date, 'YYYY-MM-DD') as proposed_date,
              amount::text, currency
         from public.optimization_recommendations
        where run_id = $1::uuid
        order by rank asc`,
      [runId],
    );

    let deferredCount = 0;
    let advancedCount = 0;
    const draftBatchItems: Array<{
      targetType: "payment_instance" | "invoice";
      targetId: string;
      partyId: string | null;
      ibanId: string | null;
      beneficiaryName: string;
      beneficiaryIban: string;
      ibanVerified: boolean;
      amount: number;
      currency: string;
      dueDate: string | null;
      description: string;
    }> = [];

    for (const rec of recsRes.rows) {
      if (
        (rec.action_kind === "defer_payment" || rec.action_kind === "advance_payment") &&
        rec.proposed_date &&
        rec.subject_id
      ) {
        if (rec.subject_table === "payment_instances") {
          // Note: `payment_instances.due_day` is GENERATED ALWAYS AS (extract(day from due_date)::int) STORED;
          // updating `due_date` recomputes `due_day` automatically in PostgreSQL 16.
          const upd = await client.query(
            `update public.payment_instances
                set due_date = $2::date
              where id = $1::uuid
                and status in ('planned', 'unpaid', 'partial', 'late')`,
            [rec.subject_id, rec.proposed_date],
          );
          if (upd.rowCount === 1) {
            if (rec.action_kind === "defer_payment") deferredCount += 1;
            else advancedCount += 1;
            await audit(client, {
              actor: actorId,
              action:
                rec.action_kind === "defer_payment"
                  ? "optimization_defer_payment_instance"
                  : "optimization_advance_payment_instance",
              entityTable: "payment_instances",
              entityId: rec.subject_id,
              before: { dueDate: rec.current_date_value },
              after: { dueDate: rec.proposed_date, optimizationRunId: runId },
            });
          }

          const piMeta = await client.query<{
            party_id: string | null;
            party_name: string | null;
            iban_id: string | null;
            iban_norm: string | null;
            iban_approved: boolean;
            rem_amount: string | null;
            already_in_run: boolean;
          }>(
            `select
               p.provider_party_id::text as party_id,
               coalesce(pa.name, p.name, $2) as party_name,
               ib.id::text as iban_id,
               ib.iban_normalized as iban_norm,
               (ib.id is not null and ib.is_active = true and ib.approval_status = 'approved' and ib.verified_at is not null) as iban_approved,
               greatest(0, case when pi.status = 'partial' then pi.amount - coalesce(pi.paid_amount, 0) else pi.amount end)::numeric(14,2)::text as rem_amount,
               exists (
                 select 1 from public.payment_run_items pri
                  where pri.target_type = 'payment_instance'
                    and pri.target_id = pi.id
                    and pri.status = 'included'
               ) as already_in_run
             from public.payment_instances pi
             left join public.payments p on p.id = pi.payment_id
             left join public.parties pa on pa.id = p.provider_party_id
             left join lateral (
               select i.id, i.iban_normalized, i.is_active, i.approval_status, i.verified_at
                 from public.ibans i
                where i.party_id = p.provider_party_id
                  and i.is_active = true
                order by (i.approval_status = 'approved' and i.verified_at is not null) desc, i.is_primary desc, i.created_at desc
                limit 1
             ) ib on true
             where pi.id = $1::uuid`,
            [rec.subject_id, rec.subject_label ?? "Planlı Ödeme"],
          );
          const m = piMeta.rows[0];
          const amt = moneyOrNull(rec.amount) ?? moneyOrNull(m?.rem_amount) ?? 0;
          if (m && !m.already_in_run && amt > 0 && rec.currency === optRun.currency) {
            const rawIban = (m.iban_norm ?? "").trim();
            const verified =
              Boolean(m.iban_approved) && isTurkishIban(rawIban) && isValidIbanChecksum(rawIban);
            if (rawIban && verified) {
              draftBatchItems.push({
                targetType: "payment_instance",
                targetId: rec.subject_id,
                partyId: m.party_id,
                ibanId: m.iban_id,
                beneficiaryName: (m.party_name ?? "Planlı Ödeme").trim() || "Planlı Ödeme",
                beneficiaryIban: rawIban,
                ibanVerified: true,
                amount: amt,
                currency: rec.currency,
                dueDate: rec.proposed_date,
                description: `Optimizasyon (${optRun.name}): ${rec.subject_label ?? "Planlı Ödeme"}`,
              });
            }
          }
        } else if (rec.subject_table === "invoices") {
          const invMeta = await client.query<{
            status: string;
            direction: string;
            party_id: string | null;
            party_name: string | null;
            iban_id: string | null;
            iban_norm: string | null;
            iban_approved: boolean;
            open_amount: string | null;
            already_in_run: boolean;
          }>(
            `select
               inv.status,
               inv.direction,
               inv.party_id::text,
               coalesce(pa.name, $2) as party_name,
               ib.id::text as iban_id,
               ib.iban_normalized as iban_norm,
               (ib.id is not null and ib.is_active = true and ib.approval_status = 'approved' and ib.verified_at is not null) as iban_approved,
               greatest(0, inv.gross_amount - coalesce(inv.allocated_amount, 0))::numeric(14,2)::text as open_amount,
               exists (
                 select 1 from public.payment_run_items pri
                  where pri.target_type = 'invoice'
                    and pri.target_id = inv.id
                    and pri.status = 'included'
               ) as already_in_run
             from public.invoices inv
             left join public.parties pa on pa.id = inv.party_id
             left join lateral (
               select i.id, i.iban_normalized, i.is_active, i.approval_status, i.verified_at
                 from public.ibans i
                where i.party_id = inv.party_id
                  and i.is_active = true
                order by (i.approval_status = 'approved' and i.verified_at is not null) desc, i.is_primary desc, i.created_at desc
                limit 1
             ) ib on true
             where inv.id = $1::uuid`,
            [rec.subject_id, rec.subject_label ?? "Alım Faturası"],
          );
          const m = invMeta.rows[0];

          // VUK / 0044+0104 `invoices_content_immutability_guard`:
          // Düzenlenmiş (`open` / `partial`) faturaların belge üstü `due_date` alanı yasal olarak değiştirilemez;
          // yalnız `draft` faturalarda `invoices.due_date` doğrudan güncellenir, düzenlenmiş faturalarda ise revize
          // ödeme tarihi üretilen taslak `payment_run_items.due_date` ve denetim izi üzerinden planlanır.
          if (m?.direction === "purchase" && m.status === "draft") {
            const upd = await client.query(
              `update public.invoices
                  set due_date = $2::date
                where id = $1::uuid
                  and direction = 'purchase'
                  and status = 'draft'`,
              [rec.subject_id, rec.proposed_date],
            );
            if (upd.rowCount === 1) {
              if (rec.action_kind === "defer_payment") deferredCount += 1;
              else advancedCount += 1;
              await audit(client, {
                actor: actorId,
                action:
                  rec.action_kind === "defer_payment"
                    ? "optimization_defer_invoice"
                    : "optimization_advance_invoice",
                entityTable: "invoices",
                entityId: rec.subject_id,
                before: { dueDate: rec.current_date_value, invoiceStatus: "draft" },
                after: {
                  dueDate: rec.proposed_date,
                  invoiceDocumentMutated: true,
                  optimizationRunId: runId,
                },
              });
            }
          } else if (m?.direction === "purchase" && (m.status === "open" || m.status === "partial")) {
            if (rec.action_kind === "defer_payment") deferredCount += 1;
            else advancedCount += 1;
            await audit(client, {
              actor: actorId,
              action:
                rec.action_kind === "defer_payment"
                  ? "optimization_defer_invoice"
                  : "optimization_advance_invoice",
              entityTable: "invoices",
              entityId: rec.subject_id,
              before: { dueDate: rec.current_date_value, invoiceStatus: m.status },
              after: {
                scheduledPaymentDate: rec.proposed_date,
                invoiceDocumentMutated: false,
                invoiceDocumentImmutable: true,
                optimizationRunId: runId,
              },
            });
          }

          const amt = moneyOrNull(rec.amount) ?? moneyOrNull(m?.open_amount) ?? 0;
          if (m && !m.already_in_run && amt > 0 && rec.currency === optRun.currency) {
            const rawIban = (m.iban_norm ?? "").trim();
            const verified =
              Boolean(m.iban_approved) && isTurkishIban(rawIban) && isValidIbanChecksum(rawIban);
            if (rawIban && verified) {
              draftBatchItems.push({
                targetType: "invoice",
                targetId: rec.subject_id,
                partyId: m.party_id,
                ibanId: m.iban_id,
                beneficiaryName: (m.party_name ?? "Tedarikçi").trim() || "Tedarikçi",
                beneficiaryIban: rawIban,
                ibanVerified: true,
                amount: amt,
                currency: rec.currency,
                dueDate: rec.proposed_date,
                description: `Optimizasyon (${optRun.name}): ${rec.subject_label ?? "Alım Faturası"}`,
              });
            }
          }
        }
      }
    }

    let paymentRunId: string | null = null;
    let paymentRunCode: string | null = null;

    if (draftBatchItems.length > 0) {
      const bankRes = await client.query<{ cash_account_id: string }>(
        `select ba.cash_account_id::text
           from public.bank_accounts ba
           join public.cash_accounts ca on ca.id = ba.cash_account_id
          where ca.is_active = true
            and ca.archived_at is null
            and ca.currency = $1
          order by ca.created_at asc
          limit 1`,
        [optRun.currency],
      );
      const userExists = await client.query<{ ok: number }>(
        `select 1 as ok from public.users where id = $1::uuid`,
        [actorId],
      );

      if (bankRes.rowCount === 1 && userExists.rowCount === 1) {
        const totalAmount = money(
          draftBatchItems.reduce((acc, it) => acc.plus(decimal(it.amount)), decimal(0)),
        );
        const earliestExecDate = draftBatchItems.reduce(
          (minD, it) => (it.dueDate && it.dueDate < minD ? it.dueDate : minD),
          draftBatchItems[0].dueDate ?? optRun.anchor_date,
        );
        const shortId = runId.replace(/-/g, "").slice(0, 8).toUpperCase();
        const stamp = Date.now().toString().slice(-5);
        const codeCandidate = `OPT-${shortId}-${stamp}`;

        const prIns = await client.query<{ id: string }>(
          `insert into public.payment_runs (
             run_code, planned_execution_date, source_bank_account_id,
             currency, total_amount, item_count, status, created_by, notes
           ) values ($1, $2::date, $3::uuid, $4, $5, $6, 'draft', $7::uuid, $8)
           returning id::text`,
          [
            codeCandidate,
            earliestExecDate,
            bankRes.rows[0].cash_account_id,
            optRun.currency,
            totalAmount,
            draftBatchItems.length,
            actorId,
            `Onaylı likidite optimizasyon planından oluşturuldu (${optRun.name})`,
          ],
        );
        if (prIns.rowCount === 1) {
          paymentRunId = prIns.rows[0].id;
          paymentRunCode = codeCandidate;
          for (const item of draftBatchItems) {
            const itemIns = await client.query(
              `insert into public.payment_run_items (
                 run_id, target_type, target_id, party_id, iban_id,
                 beneficiary_name, beneficiary_iban, amount, currency,
                 due_date, description, iban_verified, status
               ) values ($1::uuid,$2,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8,$9,$10::date,$11,$12,'included')`,
              [
                paymentRunId,
                item.targetType,
                item.targetId,
                item.partyId,
                item.ibanId,
                item.beneficiaryName,
                item.beneficiaryIban,
                item.amount,
                item.currency,
                item.dueDate,
                item.description,
                item.ibanVerified,
              ],
            );
            if (itemIns.rowCount !== 1) {
              throw new DomainError("CONFLICT", "Taslak ödeme paketi kalemi oluşturulamadı.");
            }
          }
          await audit(client, {
            actor: actorId,
            action: "create_draft_payment_run_from_optimization",
            entityTable: "payment_runs",
            entityId: paymentRunId,
            after: {
              runCode: paymentRunCode,
              optimizationRunId: runId,
              itemCount: draftBatchItems.length,
              totalAmount,
            },
          });
        }
      }
    }

    const execTag = `[EXECUTED:${paymentRunCode ?? "NO_BATCH"}:defer=${deferredCount}:adv=${advancedCount}]`;
    const noteUpd = await client.query(
      `update public.optimization_runs
          set notes = case
            when notes is null or btrim(notes) = '' then $2
            else notes || ' | ' || $2
          end
        where id = $1::uuid`,
      [runId, execTag],
    );
    if (noteUpd.rowCount !== 1) {
      throw new DomainError("CONFLICT", "Optimizasyon icra durumu güncellenemedi.");
    }

    await audit(client, {
      actor: actorId,
      action: "execute_optimization_run",
      entityTable: "optimization_runs",
      entityId: runId,
      after: {
        approvalId: approval.id,
        deferredCount,
        advancedCount,
        paymentRunId,
        paymentRunCode,
        paymentRunItemCount: paymentRunId ? draftBatchItems.length : 0,
      },
    });

    await client.query("commit");
    return {
      runId,
      alreadyExecuted: false,
      deferredCount,
      advancedCount,
      paymentRunId,
      paymentRunCode,
      paymentRunItemCount: paymentRunId ? draftBatchItems.length : 0,
    };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    if (isPgPeriodLockedError(err) || isPeriodLockTriggerError(err)) {
      translatePeriodLockError(err);
    }
    throw err;
  } finally {
    client.release();
  }
}
