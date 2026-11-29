// Faz 22 — allocations, receivables/payables and the current account card.
//
// Inherited rules, applied rather than re-argued:
//   Faz 17 — money crosses the SQL/JS boundary through @/lib/money.
//   Faz 18 — every mutation records through the canonical audit(), in the same transaction, and
//            input is parsed with a Zod schema at the boundary.
//   Faz 19 — nothing here creates a counterparty.
//   Faz 21 — an invoice's commercial content is immutable once issued; allocations never touch it.
//
// THE INVARIANT THIS PHASE GUARANTEES lives in migration 0048's trigger, not here. The checks in
// this file exist so an operator gets a readable refusal instead of a raw trigger exception —
// implementation.md §18 is explicit that an application-level check is NOT sufficient, so
// nothing below may ever become the only thing standing between a user and an over-allocation.

import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { rowsToCsv } from "@/lib/analytics/export";
import { audit } from "@/lib/audit";
import { translatePeriodLockError } from "@/lib/cashflow/period-lock";
import { DomainError } from "@/lib/domain-error";
import { isMissingSchemaError } from "@/lib/ledger/accounts";
import {
  assertLedgerPeriodUnlockedWithClient,
  safeReverseJournalForSourceWithClient,
  safeSyncDomainEventWithClient,
} from "@/lib/ledger/posting-engine";
import { decimal, intOrNull, moneyOrNull, rateOrNull } from "@/lib/money";
import { istanbulDateISO } from "@/lib/reports/rules";
import { parseOrThrow } from "@/lib/validation";
import { COLLECTION_BUCKETS, computeDPO, computeDSO, openAmount, planAllocation, type AgeingSummary, type AllocatableInvoice } from "./rules";

async function assertPeriodUnlockedOrSkipMissingSchema(
  client: PoolClient,
  dates: Array<string | null | undefined>,
): Promise<void> {
  await client.query("savepoint rec_period_lock_sp");
  try {
    await assertLedgerPeriodUnlockedWithClient(client, dates);
    await client.query("release savepoint rec_period_lock_sp");
  } catch (err) {
    await client.query("rollback to savepoint rec_period_lock_sp").catch(() => undefined);
    await client.query("release savepoint rec_period_lock_sp").catch(() => undefined);
    if (isMissingSchemaError(err)) return;
    throw err;
  }
}

const CROSS_CURRENCY_ALLOCATION_MESSAGE =
  "Farklı para birimleri arasında kur çevrimsiz doğrudan tahsis yapılamaz.";

/* ── schemas ──────────────────────────────────────────────────────────────────────────── */

const SOURCE_TABLES = ["bank_transactions", "payment_instances", "checks", "manual"] as const;

export const allocateSchema = z.object({
  invoiceId: z.uuid(),
  sourceTable: z.enum(SOURCE_TABLES),
  sourceId: z.uuid().optional(),
  amount: z.coerce.number().positive("Tutar sıfırdan büyük olmalı"),
  allocatedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().trim().min(1).optional(),
}).refine((v) => (v.sourceTable === "manual") === (v.sourceId === undefined), {
  message: "manual dışındaki kaynaklar için kaynak kaydı zorunlu, manual için verilmemeli",
});

export const reverseAllocationSchema = z.object({
  allocationId: z.uuid(),
  reason: z.string().trim().min(3, "Gerekçe en az 3 karakter olmalı"),
});

export const allocateBankTransactionSchema = z.object({
  transactionId: z.uuid(),
  lines: z.array(z.object({
    invoiceId: z.uuid(),
    amount: z.coerce.number().positive(),
  })).min(1, "En az bir fatura seçilmeli"),
});

async function loadSourceCurrency(
  client: PoolClient,
  sourceTable: (typeof SOURCE_TABLES)[number],
  sourceId: string | undefined,
): Promise<string | null> {
  if (sourceTable === "manual" || !sourceId) return null;
  if (sourceTable === "bank_transactions") {
    const r = await client.query<{ currency: string | null }>(
      `select currency from public.bank_transactions where id=$1`, [sourceId]);
    return r.rows[0]?.currency ?? null;
  }
  if (sourceTable === "payment_instances") {
    const r = await client.query<{ currency: string | null }>(
      `select currency from public.payment_instances where id=$1`, [sourceId]);
    return r.rows[0]?.currency ?? null;
  }
  if (sourceTable === "checks") {
    const r = await client.query<{ currency: string | null }>(
      `select currency from public.checks where id=$1`, [sourceId]);
    return r.rows[0]?.currency ?? null;
  }
  return null;
}

/* ── write side ───────────────────────────────────────────────────────────────────────── */

/**
 * Automatically transitions open/broken `promise_to_pay` commitments to `'kept'`
 * whenever any of `invoiceIds` reaches `'paid'` status.
 */
export async function resolvePromisesForPaidInvoicesWithClient(
  client: PoolClient,
  invoiceIds: string[],
  actorId: string | null,
): Promise<number> {
  if (invoiceIds.length === 0) return 0;
  await client.query("savepoint ptp_auto_resolve_sp");
  try {
    const paidRes = await client.query<{ id: string }>(
      `select id::text
         from public.invoices
        where id = any($1::uuid[])
          and status = 'paid'`,
      [invoiceIds],
    );
    const paidIds = paidRes.rows.map((r) => r.id);
    if (paidIds.length === 0) {
      await client.query("release savepoint ptp_auto_resolve_sp");
      return 0;
    }

    const upd = await client.query<{ id: string; status_before: string }>(
      `with prior as (
         select id, status as status_before
           from public.promise_to_pay
          where invoice_id = any($1::uuid[])
            and status in ('pending', 'broken')
            for update
       )
       update public.promise_to_pay p
          set status = 'kept',
              resolved_at = now(),
              resolved_by = $2,
              resolution_source = 'auto_detection'
         from prior
        where p.id = prior.id
       returning p.id::text as id, prior.status_before`,
      [paidIds, actorId],
    );

    for (const row of upd.rows) {
      await audit(client, {
        actor: actorId,
        action: "auto_keep_promise_on_invoice_paid",
        entityTable: "promise_to_pay",
        entityId: row.id,
        before: { status: row.status_before },
        after: { status: "kept", resolution_source: "auto_detection" },
      });
    }

    await client.query("release savepoint ptp_auto_resolve_sp");
    return upd.rowCount ?? 0;
  } catch (err) {
    await client.query("rollback to savepoint ptp_auto_resolve_sp");
    await client.query("release savepoint ptp_auto_resolve_sp");
    if (isMissingSchemaError(err)) return 0;
    throw err;
  }
}

/**
 * Allocate money to one invoice.
 *
 * The ceiling is checked here for a readable message AND enforced by 0048/0110's trigger. Both, on
 * purpose: this one can be bypassed by any other code path, the trigger cannot.
 *
 * Faz 44 (0099): Cross-currency allocations without FX settlement are rejected both here (with a
 * readable Turkish DomainError) and in PostgreSQL (`enforce_invoice_allocation_currency`, 23514).
 */
export async function allocateToInvoice(pool: Pool, raw: unknown, actorId: string): Promise<{ allocationId: string }> {
  const input = parseOrThrow(allocateSchema, raw, "Dağıtım");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const effectiveAllocatedOn = input.allocatedOn ?? istanbulDateISO();
    await assertPeriodUnlockedOrSkipMissingSchema(client, [effectiveAllocatedOn]);

    const inv = await client.query(
      `select id, status, gross_amount, payable_amount, allocated_amount, paid_amount, direction, currency
       from public.invoices where id=$1 for update`,
      [input.invoiceId]);
    if (inv.rowCount === 0) throw new DomainError("Fatura bulunamadı.");
    const row = inv.rows[0];
    if (!["open", "partial", "paid"].includes(row.status)) {
      throw new DomainError(`'${row.status}' durumundaki faturaya dağıtım yapılamaz.`);
    }

    let priorBankAllocCount = 0;
    if (input.sourceTable === "bank_transactions" && input.sourceId) {
      const btRes = await client.query<{
        id: string;
        amount: string;
        status: string;
        currency: string | null;
        txn_date: string;
      }>(
        `select id::text, amount::text, status, currency, to_char(txn_date, 'YYYY-MM-DD') as txn_date
           from public.bank_transactions
          where id = $1::uuid
          for update`,
        [input.sourceId],
      );
      if (btRes.rowCount === 0) throw new DomainError("Banka hareketi bulunamadı.");
      const bt = btRes.rows[0];
      await assertPeriodUnlockedOrSkipMissingSchema(client, [bt.txn_date]);
      if (bt.currency && row.currency && bt.currency !== row.currency) {
        throw new DomainError("VALIDATION", CROSS_CURRENCY_ALLOCATION_MESSAGE);
      }
      const btAbs = decimal(bt.amount).abs().round(2);
      const usedRes = await client.query<{ s: string; cnt: number }>(
        `select coalesce(sum(allocated_amount), 0)::text as s, count(*)::int as cnt
           from public.invoice_allocations
          where source_table = 'bank_transactions'
            and source_id = $1::uuid
            and reversed_at is null`,
        [input.sourceId],
      );
      priorBankAllocCount = usedRes.rows[0]?.cnt ?? 0;
      const alreadyUsed = decimal(usedRes.rows[0]?.s ?? 0).round(2);
      if (alreadyUsed.plus(input.amount).round(2).gt(btAbs)) {
        throw new DomainError(
          `Bu banka hareketi ${btAbs.toFixed(2)} ${bt.currency ?? "TRY"} taşıyor; ${alreadyUsed.toFixed(2)} zaten dağıtılmış, ${decimal(input.amount).toFixed(2)} daha dağıtılamaz.`,
        );
      }
      if (bt.status === "unmatched" || bt.status === "suggested") {
        await client.query(
          `update public.bank_transactions
              set status = 'matched',
                  matched_entity_table = 'invoices',
                  matched_entity_id = coalesce(matched_entity_id, $2::uuid),
                  match_confidence = coalesce(match_confidence, 1),
                  matched_at = coalesce(matched_at, now()),
                  settled_at = coalesce(settled_at, now()),
                  settled_by = coalesce(settled_by, $3::uuid)
            where id = $1::uuid`,
          [input.sourceId, input.invoiceId, actorId],
        );
      }
    } else {
      const sourceCurrency = await loadSourceCurrency(client, input.sourceTable, input.sourceId);
      if (sourceCurrency && row.currency && sourceCurrency !== row.currency) {
        throw new DomainError("VALIDATION", CROSS_CURRENCY_ALLOCATION_MESSAGE);
      }
    }

    const gross = moneyOrNull(row.gross_amount) ?? 0;
    const ceiling = moneyOrNull(row.payable_amount) ?? gross;
    const already = Math.max(
      moneyOrNull(row.allocated_amount) ?? 0,
      moneyOrNull(row.paid_amount) ?? 0,
    );
    const free = openAmount(ceiling, already);
    if (decimal(input.amount).round(2).gt(decimal(free).round(2))) {
      throw new DomainError(
        `Bu faturaya en fazla ${free} ${row.currency ?? "TRY"} dağıtılabilir (tutar ${ceiling}, dağıtılmış ${already}).`,
      );
    }

    const ins = await client.query<{ id: string }>(
      `insert into public.invoice_allocations
         (invoice_id, source_table, source_id, allocated_amount, allocated_on, notes, created_by)
       values ($1,$2,$3,$4::numeric,coalesce($5::date, current_date),$6,$7) returning id`,
      [input.invoiceId, input.sourceTable, input.sourceId ?? null, input.amount,
       input.allocatedOn ?? null, input.notes ?? null, actorId]);

    await resolvePromisesForPaidInvoicesWithClient(client, [input.invoiceId], actorId);
    if (input.sourceTable === "bank_transactions" && input.sourceId) {
      if (priorBankAllocCount > 0) {
        await safeReverseJournalForSourceWithClient(
          client,
          "bank_transaction",
          input.sourceId,
          "Banka hareketine ek fatura tahsisi eklendiği için muhasebe fişi güncellendi",
          actorId,
        );
      }
      await safeSyncDomainEventWithClient(
        client,
        { kind: "bank_transaction", bankTransactionId: input.sourceId },
        actorId,
      );
    }

    await audit(client, {
      actor: actorId, action: "allocate_to_invoice", entityTable: "invoice_allocations",
      entityId: ins.rows[0].id, before: null,
      after: {
        invoiceId: input.invoiceId, sourceTable: input.sourceTable, sourceId: input.sourceId ?? null,
        amount: input.amount, allocatedBefore: already, invoiceGross: gross, invoiceCeiling: ceiling,
      },
    });
    await client.query("commit");
    return { allocationId: ins.rows[0].id };
  } catch (e) {
    await client.query("rollback");
    return translatePeriodLockError(e);
  } finally {
    client.release();
  }
}

export const allocateCollection = allocateToInvoice;

/**
 * Reverse an allocation.
 *
 * Reversal, never deletion: an allocation that was made and undone is history worth keeping,
 * and 0048/0110's trigger recomputes the invoice total from the surviving open rows.
 */
export async function reverseAllocation(pool: Pool, raw: unknown, actorId: string): Promise<void> {
  const input = parseOrThrow(reverseAllocationSchema, raw, "Dağıtım iptali");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const before = await client.query<{
      id: string;
      invoice_id: string;
      source_table: string;
      source_id: string | null;
      allocated_amount: string;
      allocated_on: string;
      reversed_at: string | null;
    }>(
      `select id::text, invoice_id::text, source_table, source_id::text, allocated_amount::text,
              to_char(allocated_on, 'YYYY-MM-DD') as allocated_on, reversed_at::text
         from public.invoice_allocations
        where id=$1
        for update`,
      [input.allocationId]);
    if (before.rowCount === 0) throw new DomainError("Dağıtım kaydı bulunamadı.");
    const alloc = before.rows[0];
    if (alloc.reversed_at) throw new DomainError("Bu dağıtım zaten iptal edilmiş.");

    await assertPeriodUnlockedOrSkipMissingSchema(client, [alloc.allocated_on, istanbulDateISO()]);

    await client.query(
      `update public.invoice_allocations
         set reversed_at=now(), reversed_by=$2, reversed_reason=$3 where id=$1`,
      [input.allocationId, actorId, input.reason]);

    // Keep invoices.paid_amount synchronized when reversing an inline settlement from recordInvoicePayment
    const invSync = await client.query<{
      status: string;
      gross_amount: string;
      payable_amount: string | null;
      allocated_amount: string;
      paid_amount: string;
    }>(
      `select status, gross_amount::text, payable_amount::text,
              coalesce(allocated_amount, 0)::text as allocated_amount,
              coalesce(paid_amount, 0)::text as paid_amount
         from public.invoices
        where id = $1::uuid
        for update`,
      [alloc.invoice_id],
    );
    if (invSync.rowCount === 1) {
      const invRow = invSync.rows[0];
      const allocAfter = decimal(invRow.allocated_amount).round(2);
      const paidBeforeRev = decimal(invRow.paid_amount).round(2);
      if (paidBeforeRev.gt(allocAfter)) {
        const nextPaid = decimal(Math.max(0, Number(paidBeforeRev.minus(alloc.allocated_amount).round(2).toFixed(2))));
        const syncedPaid = nextPaid.lt(allocAfter) ? allocAfter : nextPaid;
        const ceiling = decimal(invRow.payable_amount ?? invRow.gross_amount).round(2);
        const effSettled = syncedPaid.gt(allocAfter) ? syncedPaid : allocAfter;
        const nextStatus = effSettled.lte(0)
          ? "open"
          : effSettled.gte(ceiling)
            ? "paid"
            : "partial";
        if (["open", "partial", "paid"].includes(invRow.status)) {
          await client.query(
            `update public.invoices
                set paid_amount = $2::numeric,
                    status = $3
              where id = $1::uuid`,
            [alloc.invoice_id, syncedPaid.toFixed(2), nextStatus],
          );
        } else {
          await client.query(
            `update public.invoices set paid_amount = $2::numeric where id = $1::uuid`,
            [alloc.invoice_id, syncedPaid.toFixed(2)],
          );
        }
      }
    }

    let unmatchedBankTxId: string | null = null;
    if (alloc.source_table === "bank_transactions" && alloc.source_id) {
      const remAlloc = await client.query<{ rem: number }>(
        `select count(*)::int as rem
           from public.invoice_allocations
          where source_table = 'bank_transactions'
            and source_id = $1::uuid
            and reversed_at is null`,
        [alloc.source_id],
      );
      const remainingCount = remAlloc.rows[0]?.rem ?? 0;
      if (remainingCount === 0) {
        const btRes = await client.query<{ status: string; matched_entity_table: string | null }>(
          `select status, matched_entity_table
             from public.bank_transactions
            where id = $1::uuid
            for update`,
          [alloc.source_id],
        );
        const bt = btRes.rows[0];
        if (bt) {
          if (bt.status === "reconciled") {
            await client.query(
              `update public.bank_transactions
                  set status = 'matched', reconciled_at = null
                where id = $1::uuid`,
              [alloc.source_id],
            );
          }
          if (
            ["matched", "reconciled"].includes(bt.status) &&
            (!bt.matched_entity_table || bt.matched_entity_table === "invoices")
          ) {
            await client.query(
              `update public.bank_transactions
                  set status = 'unmatched',
                      matched_entity_table = null,
                      matched_entity_id = null,
                      match_confidence = null,
                      matched_at = null,
                      settled_allocation_id = null,
                      settled_at = null,
                      settled_by = null
                where id = $1::uuid`,
              [alloc.source_id],
            );
            unmatchedBankTxId = alloc.source_id;
          }
        }
        await safeReverseJournalForSourceWithClient(
          client,
          "bank_transaction",
          alloc.source_id,
          `Tahsisat iptali: ${input.reason}`,
          actorId,
        );
      } else {
        await safeReverseJournalForSourceWithClient(
          client,
          "bank_transaction",
          alloc.source_id,
          `Kısmi tahsisat iptali sonrası yenileme: ${input.reason}`,
          actorId,
        );
        await safeSyncDomainEventWithClient(
          client,
          { kind: "bank_transaction", bankTransactionId: alloc.source_id },
          actorId,
        );
      }
    } else if (alloc.source_table === "manual") {
      await safeReverseJournalForSourceWithClient(
        client,
        "manual_adjustment",
        input.allocationId,
        `Kasa/manuel tahsisat iptali: ${input.reason}`,
        actorId,
      );
    }

    await audit(client, {
      actor: actorId, action: "reverse_allocation", entityTable: "invoice_allocations",
      entityId: input.allocationId,
      before: { amount: moneyOrNull(alloc.allocated_amount), invoiceId: alloc.invoice_id },
      after: { reversed: true, reason: input.reason, unmatchedBankTxId },
    });
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    return translatePeriodLockError(e);
  } finally {
    client.release();
  }
}

/**
 * Spread one bank transaction across several invoices — the many-to-many case.
 *
 * All lines in one transaction: a partial application that left half a settlement allocated
 * would be worse than none, because the operator would have no way to tell which half.
 */
export async function allocateBankTransaction(
  pool: Pool, raw: unknown, actorId: string,
): Promise<{ allocated: number; lineCount: number }> {
  const input = parseOrThrow(allocateBankTransactionSchema, raw, "Banka hareketi dağıtımı");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const txn = await client.query<{
      id: string;
      amount: string;
      status: string;
      currency: string | null;
      txn_date: string;
    }>(
      `select id::text, amount::text, status, currency, to_char(txn_date, 'YYYY-MM-DD') as txn_date
         from public.bank_transactions
        where id=$1
        for update`,
      [input.transactionId]);
    if (txn.rowCount === 0) throw new DomainError("Banka hareketi bulunamadı.");
    const txnRow = txn.rows[0];
    await assertPeriodUnlockedOrSkipMissingSchema(client, [txnRow.txn_date, istanbulDateISO()]);
    const txnCurrency = txnRow.currency;

    // Lock target invoices in deterministic UUID order to prevent multi-invoice deadlocks
    const uniqueInvoiceIds = [...new Set(input.lines.map((l) => l.invoiceId))];
    const invRes = await client.query<{
      id: string;
      status: string;
      currency: string | null;
      gross_amount: string;
      payable_amount: string | null;
      allocated_amount: string | null;
      paid_amount: string | null;
    }>(
      `select id::text, status, currency, gross_amount::text, payable_amount::text,
              allocated_amount::text, paid_amount::text
         from public.invoices
        where id = any($1::uuid[])
        order by id asc
        for update`,
      [uniqueInvoiceIds],
    );
    if (invRes.rows.length !== uniqueInvoiceIds.length) {
      throw new DomainError("NOT_FOUND", "Dağıtım listesindeki faturalardan biri veya birkaçı bulunamadı.");
    }
    const invById = new Map(invRes.rows.map((r) => [r.id, r]));
    const requestedByInvoice = new Map<string, ReturnType<typeof decimal>>();
    for (const line of input.lines) {
      const invRow = invById.get(line.invoiceId)!;
      if (!["open", "partial", "paid"].includes(invRow.status)) {
        throw new DomainError(`'${invRow.status}' durumundaki faturaya dağıtım yapılamaz.`);
      }
      if (txnCurrency && invRow.currency && invRow.currency !== txnCurrency) {
        throw new DomainError("VALIDATION", CROSS_CURRENCY_ALLOCATION_MESSAGE);
      }
      const nextReq = (requestedByInvoice.get(line.invoiceId) ?? decimal(0)).plus(line.amount).round(2);
      requestedByInvoice.set(line.invoiceId, nextReq);
    }

    for (const [invId, reqAmt] of requestedByInvoice) {
      const invRow = invById.get(invId)!;
      const ceiling = moneyOrNull(invRow.payable_amount) ?? moneyOrNull(invRow.gross_amount) ?? 0;
      const alreadyOnInv = Math.max(
        moneyOrNull(invRow.allocated_amount) ?? 0,
        moneyOrNull(invRow.paid_amount) ?? 0,
      );
      const free = openAmount(ceiling, alreadyOnInv);
      if (reqAmt.gt(decimal(free).round(2))) {
        throw new DomainError(
          `Fatura tavanı aşıldı: en fazla ${free} ${invRow.currency ?? "TRY"} dağıtılabilir.`,
        );
      }
    }

    const txnAmountDec = decimal(txnRow.amount).abs().round(2);
    const txnAmount = Number(txnAmountDec.toFixed(2));
    const alreadyRes = await client.query<{ s: string; cnt: number }>(
      `select coalesce(sum(allocated_amount),0)::text as s, count(*)::int as cnt
         from public.invoice_allocations
        where source_table='bank_transactions' and source_id=$1 and reversed_at is null`,
      [input.transactionId],
    );
    const alreadyDec = decimal(alreadyRes.rows[0]?.s ?? 0).round(2);
    const already = Number(alreadyDec.toFixed(2));
    const priorAllocCount = alreadyRes.rows[0]?.cnt ?? 0;
    const requestedDec = input.lines.reduce((acc, l) => acc.plus(l.amount), decimal(0)).round(2);
    const requested = Number(requestedDec.toFixed(2));

    // Source-side ceiling in exact Big.js decimal arithmetic (no binary float tolerance).
    if (alreadyDec.plus(requestedDec).round(2).gt(txnAmountDec)) {
      throw new DomainError(
        `Bu hareket ${txnAmount} ${txnCurrency ?? "TRY"} taşıyor; ${already} ${txnCurrency ?? "TRY"} zaten dağıtılmış, ${requested} ${txnCurrency ?? "TRY"} daha dağıtılamaz.`,
      );
    }

    let allocatedDec = decimal(0);
    for (const line of input.lines) {
      const lineAmtFixed = decimal(line.amount).round(2).toFixed(2);
      await client.query(
        `insert into public.invoice_allocations
           (invoice_id, source_table, source_id, allocated_amount, allocated_on, created_by)
         values ($1,'bank_transactions',$2,$3::numeric,$4::date,$5)`,
        [line.invoiceId, input.transactionId, lineAmtFixed, txnRow.txn_date, actorId]);
      allocatedDec = allocatedDec.plus(lineAmtFixed).round(2);
    }
    const allocated = Number(allocatedDec.toFixed(2));

    if (txnRow.status === "unmatched" || txnRow.status === "suggested") {
      await client.query(
        `update public.bank_transactions
            set status = 'matched',
                matched_entity_table = 'invoices',
                matched_entity_id = coalesce(matched_entity_id, $2::uuid),
                match_confidence = coalesce(match_confidence, 1),
                matched_at = coalesce(matched_at, now()),
                settled_at = coalesce(settled_at, now()),
                settled_by = coalesce(settled_by, $3::uuid)
          where id = $1::uuid`,
        [input.transactionId, input.lines[0].invoiceId, actorId],
      );
    }

    await resolvePromisesForPaidInvoicesWithClient(
      client,
      input.lines.map((l) => l.invoiceId),
      actorId,
    );
    if (priorAllocCount > 0) {
      await safeReverseJournalForSourceWithClient(
        client,
        "bank_transaction",
        input.transactionId,
        "Çoklu fatura tahsisi güncellendiği için banka muhasebe fişi yenilendi",
        actorId,
      );
    }
    await safeSyncDomainEventWithClient(
      client,
      { kind: "bank_transaction", bankTransactionId: input.transactionId },
      actorId,
    );

    await audit(client, {
      actor: actorId, action: "allocate_bank_transaction", entityTable: "bank_transactions",
      entityId: input.transactionId, before: { allocatedBefore: already },
      after: { lines: input.lines, allocated, transactionAmount: txnAmount },
    });
    await client.query("commit");
    return { allocated, lineCount: input.lines.length };
  } catch (e) {
    await client.query("rollback");
    return translatePeriodLockError(e);
  } finally {
    client.release();
  }
}

/* ── read side ────────────────────────────────────────────────────────────────────────── */

export interface OpenItem {
  invoiceId: string;
  partyId: string;
  partyName: string;
  invoiceNo: string;
  issueDate: string;
  dueDate: string | null;
  grossAmount: number;
  allocatedAmount: number;
  openAmount: number;
  status: string;
  daysOverdue: number | null;
  ageingBucket: string;
  currency: string;
}

async function loadOpen(pool: Pool, view: "receivables_open" | "payables_open", limit: number): Promise<OpenItem[]> {
  const r = await pool.query(
    `select invoice_id::text, party_id::text, party_name, invoice_no,
            to_char(issue_date,'YYYY-MM-DD') as issue_date,
            to_char(due_date,'YYYY-MM-DD') as due_date,
            gross_amount, allocated_amount, open_amount, status, days_overdue, ageing_bucket, currency
     from public.${view}
     order by (due_date is null), due_date, open_amount desc limit $1`, [limit]);
  return r.rows.map((x) => ({
    invoiceId: x.invoice_id, partyId: x.party_id, partyName: x.party_name, invoiceNo: x.invoice_no,
    issueDate: x.issue_date, dueDate: x.due_date,
    grossAmount: moneyOrNull(x.gross_amount) ?? 0,
    allocatedAmount: moneyOrNull(x.allocated_amount) ?? 0,
    openAmount: moneyOrNull(x.open_amount) ?? 0,
    status: x.status, daysOverdue: intOrNull(x.days_overdue), ageingBucket: x.ageing_bucket,
    currency: String(x.currency ?? "TRY"),
  }));
}

export const loadReceivables = (pool: Pool, limit = 200) => loadOpen(pool, "receivables_open", limit);
export const loadPayables = (pool: Pool, limit = 200) => loadOpen(pool, "payables_open", limit);

/* ── Limitten BAĞIMSIZ finansal toplamlar ─────────────────────────────────────────────────
 *
 * NE ÖLÇÜLDÜ. `/finance/receivables` ekranı `recTotal`, `payTotal`, yaşlandırma kovaları ve
 * gecikmiş sayacını LİSTEYE gelen satırlardan hesaplıyordu:
 *
 *     const recTotal = receivables.reduce((n, r) => n + r.openAmount, 0);
 *     const recAgeing = summarizeAgeing(receivables.map(...), today);
 *     const overdue = receivables.filter((r) => (r.daysOverdue ?? 0) > 0);
 *
 * Liste `loadReceivables(pool, 75)` ile sınırlı olduğu için bu, "toplam açık alacak"ın aslında
 * "en büyük 75 alacağın toplamı" olması demekti. 75'in üzerinde açık kayıt olduğunda ekrandaki
 * her finansal rakam GERÇEĞİN ALTINDA kalıyordu — ve hiçbir yerde bunu söyleyen bir şey yoktu.
 *
 * Bu 150'de de böyleydi; limitin 75'e inmesi yalnız yanılma eşiğini yarıya indirdi. Yani sorun
 * limitin değeri değil, TOPLAMLARIN LİSTEYE BAĞLI OLMASIYDI.
 *
 * ═══ NEDEN AYNI VIEW ÜZERİNDEN AGGREGATE ═══
 *
 * Filtre ve statü semantiği `public.receivables_open` / `public.payables_open` view'larının
 * içinde yaşıyor — hangi faturanın "açık" sayıldığı, `open_amount`un nasıl hesaplandığı, hepsi.
 * Toplamları aynı view üzerinden almak, o semantiği yeniden yazmadan birebir korumanın tek
 * yoludur. Kendi `where` cümlemi yazsaydım iki tanım oluşur ve ilk şema değişikliğinde
 * sessizce ayrışırlardı.
 *
 * ═══ KOVA SINIRLARI `collectionBucket()` İLE AYNI OLMAK ZORUNDA ═══
 *
 * `src/lib/receivables/rules.ts`:
 *     null            → "tarihsiz"
 *     days <= 0       → "vadesi gelmemiş"
 *     days <= 7       → "1-7 gün"
 *     days <= 30      → "8-30 gün"
 *     days <= 60      → "31-60 gün"
 *     aksi            → "60+ gün"
 * ve `days = floor((today - dueDate) / 1 gün)`.
 *
 * PostgreSQL'de `date - date` zaten tam sayı gün verir, dolayısıyla `$1::date - due_date`
 * JS'teki floor hesabının birebir karşılığıdır (ikisi de tarih-düzeyinde çalışır).
 *
 * `overdueCount` ise kovadan DEĞİL, view'ın kendi `days_overdue` kolonundan türetilir — çünkü
 * ekrandaki sayaç da öyleydi (`(r.daysOverdue ?? 0) > 0`). İki farklı soru, iki farklı kaynak;
 * birini diğerine uydurmak sessiz bir davranış değişikliği olurdu.
 */
export interface OpenTotals {
  /** Uygun BÜTÜN kayıtların açık tutar toplamı — liste limitinden etkilenmez. */
  totalOpenAmount: number;
  /** Uygun BÜTÜN kayıtların sayısı. */
  itemCount: number;
  /** `days_overdue > 0` olan bütün kayıtlar. */
  overdueCount: number;
  /** PHASE 2.2: TRY-dışı açık kalem sayısı — totalOpenAmount'a girmedi. */
  foreignCount: number;
  /** `COLLECTION_BUCKETS` ile aynı sırada ve aynı sınırlarla. */
  ageing: AgeingSummary[];
}

async function loadOpenTotals(
  pool: Pool,
  view: "receivables_open" | "payables_open",
  todayISO: string,
): Promise<OpenTotals> {
  // PHASE 2.2 (#49): toplam yalniz TRY; TRY-disi acik kalemler foreign_count ile doner (view
  // `i.currency` tasir, 0050). Sayimlar para biriminden bagimsiz.
  const r = await pool.query(
    `select
       coalesce(sum(open_amount) filter (where currency = 'TRY'), 0)   as total_open,
       count(*)::int                                                   as item_count,
       count(*) filter (where coalesce(days_overdue, 0) > 0)::int      as overdue_count,
       count(*) filter (where currency <> 'TRY')::int                  as foreign_count,
       case
         when due_date is null then 'tarihsiz'
         when ($1::date - due_date) <= 0  then 'vadesi gelmemiş'
         when ($1::date - due_date) <= 7  then '1-7 gün'
         when ($1::date - due_date) <= 30 then '8-30 gün'
         when ($1::date - due_date) <= 60 then '31-60 gün'
         else '60+ gün'
       end                                                             as bucket
     from public.${view}
     group by rollup (bucket)`,
    [todayISO],
  );

  // `rollup` tek sorguda hem kova satırlarını hem genel toplamı döndürür: bucket = null olan
  // satır TOPLAMDIR. İki ayrı sorgu atmak, aralarında bir yazma olursa tutarsız iki rakam
  // üretebilirdi; tek sorgu bunu yapısal olarak imkânsız kılar.
  const grand = r.rows.find((row) => row.bucket === null);
  const byBucket = new Map<string, { count: number; amount: number; foreignCount: number }>();
  for (const row of r.rows) {
    if (row.bucket === null) continue;
    byBucket.set(String(row.bucket), {
      count: Number(row.item_count),
      amount: moneyOrNull(row.total_open) ?? 0,
      foreignCount: Number(row.foreign_count ?? 0),
    });
  }

  return {
    totalOpenAmount: moneyOrNull(grand?.total_open) ?? 0,
    itemCount: Number(grand?.item_count ?? 0),
    overdueCount: Number(grand?.overdue_count ?? 0),
    foreignCount: Number(grand?.foreign_count ?? 0),
    // Boş kovalar da döner: eksik bir satır ile sıfır satır bir rapor okuyan için çok farklı
    // şeylerdir (rules.ts'teki summarizeAgeing de aynı sözü verir).
    ageing: COLLECTION_BUCKETS.map((bucket) => ({
      bucket,
      count: byBucket.get(bucket)?.count ?? 0,
      amount: byBucket.get(bucket)?.amount ?? 0,
      foreignCount: byBucket.get(bucket)?.foreignCount ?? 0,
    })),
  };
}

export const loadReceivableTotals = (pool: Pool, todayISO: string) =>
  loadOpenTotals(pool, "receivables_open", todayISO);
export const loadPayableTotals = (pool: Pool, todayISO: string) =>
  loadOpenTotals(pool, "payables_open", todayISO);

export async function loadCurrentAccounts(pool: Pool, limit = 200) {
  // 0094 (#46): every amount column of current_account_summary is TRY-only; its
  // foreign_currency_count says how many of the party's non-cancelled invoices are in another
  // currency and therefore NOT in those sums. Carried through so a reader of the amounts can say so
  // (the Telegram assistant does) instead of presenting a TRY-only figure as the whole balance.
  const r = await pool.query(
    `select party_id::text, party_name, party_type, receivable_open, payable_open,
            receivable_count, payable_count, overdue_count,
            to_char(earliest_due_date,'YYYY-MM-DD') as earliest_due_date,
            sales_total_all_time, purchase_total_all_time,
            to_char(last_invoice_date,'YYYY-MM-DD') as last_invoice_date,
            foreign_currency_count
     from public.current_account_summary
     where receivable_open <> 0 or payable_open <> 0 or receivable_count > 0 or payable_count > 0
     order by (receivable_open + payable_open) desc limit $1`, [limit]);
  return r.rows.map((x) => ({
    partyId: x.party_id, partyName: x.party_name, partyType: x.party_type,
    receivableOpen: moneyOrNull(x.receivable_open) ?? 0,
    payableOpen: moneyOrNull(x.payable_open) ?? 0,
    receivableCount: intOrNull(x.receivable_count) ?? 0,
    payableCount: intOrNull(x.payable_count) ?? 0,
    overdueCount: intOrNull(x.overdue_count) ?? 0,
    earliestDueDate: x.earliest_due_date,
    salesTotal: moneyOrNull(x.sales_total_all_time) ?? 0,
    purchaseTotal: moneyOrNull(x.purchase_total_all_time) ?? 0,
    lastInvoiceDate: x.last_invoice_date,
    /** Non-TRY invoices of this party, excluded from every amount above (0094). */
    foreignCurrencyCount: intOrNull(x.foreign_currency_count) ?? 0,
  }));
}

// current_account_ledger (0050 / 0099): every movement — the invoice row and each allocation
// against it — carries its own currency and (party_id, currency) running_balance since 0099.
// The left join fallback preserves currency even if queried against an older fixture.
const LEDGER_SELECT =
  `select to_char(l.movement_date,'YYYY-MM-DD') as movement_date, l.movement_type, l.reference,
          l.direction, l.debit_amount, l.credit_amount, l.invoice_id::text,
          coalesce(l.currency, i.currency) as currency, l.running_balance
   from public.current_account_ledger l
   left join public.invoices i on i.id = l.invoice_id
   where l.party_id=$1`;

function ledgerRow(x: Record<string, unknown>) {
  return {
    movementDate: x.movement_date as string, movementType: x.movement_type as string,
    reference: x.reference as string | null,
    direction: x.direction as "sales" | "purchase",
    debitAmount: moneyOrNull(x.debit_amount as string | null) ?? 0,
    creditAmount: moneyOrNull(x.credit_amount as string | null) ?? 0,
    invoiceId: x.invoice_id as string,
    currency: (x.currency as string | null) ?? null,
    runningBalance: moneyOrNull(x.running_balance as string | null),
  };
}

/** The ledger in statement order: oldest first, matching 0099's running_balance window order. */
export async function loadCurrentAccountLedger(pool: Pool, partyId: string, limit = 200) {
  const r = await pool.query(
    `${LEDGER_SELECT}
     order by l.movement_date asc, (l.allocation_id is not null) asc, coalesce(l.allocation_id, l.invoice_id) asc limit $2`,
    [partyId, limit],
  );
  return r.rows.map(ledgerRow);
}

/**
 * The party's LATEST `limit` movements, newest first — what "son N hareket" means.
 *
 * Not loadCurrentAccountLedger read backwards, deliberately. The Telegram assistant used to take
 * that reader's first 200 rows (oldest first) and print their tail as "the latest": for a party
 * past 200 movements it showed rows ~191-200 of its history under a "son 10 hareket" heading,
 * and every newer invoice and collection had already been cut off by the LIMIT — the owner would
 * read "nothing since March" about a customer who paid yesterday. A LIMIT taken from the wrong end
 * of the ordering cannot be repaired afterwards in JavaScript, so the order and the size are both
 * in the SQL here. Same-day ties keep the statement's own tie-break, reversed, so this is exactly
 * the statement read from the bottom up.
 */
export async function loadLatestLedgerMovements(pool: Pool, partyId: string, limit: number) {
  const r = await pool.query(
    `${LEDGER_SELECT}
     order by l.movement_date desc, (l.allocation_id is not null) desc, coalesce(l.allocation_id, l.invoice_id) desc limit $2`,
    [partyId, limit],
  );
  return r.rows.map(ledgerRow);
}

/**
 * DSO / DPO over a chosen window.
 *
 * The view supplies components only; the ratio is computed here so the period is an explicit
 * argument rather than an assumption baked into SQL. Both are null when the denominator is
 * zero — see computeDSO's note on why that is not the same as 0.
 */
export async function loadDsoDpo(pool: Pool, periodDays: 90 | 365 = 365) {
  const r = await pool.query(
    `select receivables_open, payables_open, sales_365, purchases_365, sales_90, purchases_90
     from public.dso_dpo_components`);
  const x = r.rows[0];
  const receivables = moneyOrNull(x.receivables_open) ?? 0;
  const payables = moneyOrNull(x.payables_open) ?? 0;
  const sales = moneyOrNull(periodDays === 365 ? x.sales_365 : x.sales_90) ?? 0;
  const purchases = moneyOrNull(periodDays === 365 ? x.purchases_365 : x.purchases_90) ?? 0;
  return {
    periodDays, receivablesOpen: receivables, payablesOpen: payables,
    salesInPeriod: sales, purchasesInPeriod: purchases,
    dso: computeDSO(receivables, sales, periodDays),
    dpo: computeDPO(payables, purchases, periodDays),
  };
}

export async function loadSettlementSpeed(pool: Pool, limit = 100) {
  const r = await pool.query(
    `select s.party_id::text, pa.name as party_name, s.direction, s.settled_invoice_count,
            s.avg_days_to_settle, s.fastest_days, s.slowest_days
     from public.counterparty_settlement_speed s
     join public.parties pa on pa.id = s.party_id
     order by s.avg_days_to_settle desc nulls last limit $1`, [limit]);
  return r.rows.map((x) => ({
    partyId: x.party_id, partyName: x.party_name, direction: x.direction as "sales" | "purchase",
    settledInvoiceCount: intOrNull(x.settled_invoice_count) ?? 0,
    avgDaysToSettle: rateOrNull(x.avg_days_to_settle),
    fastestDays: intOrNull(x.fastest_days), slowestDays: intOrNull(x.slowest_days),
  }));
}

/** Money received or paid that no invoice has claimed — where over-receipt surfaces. */
export async function loadUnallocatedSettlements(pool: Pool, limit = 100) {
  const r = await pool.query(
    `select su.source_table, su.source_id::text, to_char(su.source_date,'YYYY-MM-DD') as source_date,
            su.description, su.source_amount, su.allocated_amount, su.unallocated_amount, su.direction,
            coalesce(bt.currency, 'TRY') as currency
       from public.settlement_unallocated su
       left join public.bank_transactions bt
         on su.source_table = 'bank_transactions' and bt.id = su.source_id
      order by su.unallocated_amount desc limit $1`, [limit]);
  return r.rows.map((x) => ({
    sourceTable: x.source_table, sourceId: x.source_id, sourceDate: x.source_date,
    description: x.description, sourceAmount: moneyOrNull(x.source_amount) ?? 0,
    allocatedAmount: moneyOrNull(x.allocated_amount) ?? 0,
    unallocatedAmount: moneyOrNull(x.unallocated_amount) ?? 0,
    direction: x.direction as "inflow" | "outflow",
    currency: String(x.currency ?? "TRY"),
  }));
}

export async function loadInvoiceAllocations(pool: Pool, invoiceId: string) {
  const r = await pool.query(
    `select id::text, source_table, source_id::text, allocated_amount,
            to_char(allocated_on,'YYYY-MM-DD') as allocated_on,
            (reversed_at is not null) as reversed, reversed_reason
     from public.invoice_allocations where invoice_id=$1 order by allocated_on, created_at`,
    [invoiceId]);
  return r.rows.map((x) => ({
    id: x.id, sourceTable: x.source_table, sourceId: x.source_id,
    allocatedAmount: moneyOrNull(x.allocated_amount) ?? 0, allocatedOn: x.allocated_on,
    reversed: x.reversed as boolean, reversedReason: x.reversed_reason,
  }));
}

export interface RecentActiveAllocationRow {
  id: string;
  invoiceId: string;
  invoiceNo: string;
  partyName: string;
  currency: string;
  sourceTable: string;
  sourceId: string | null;
  allocatedAmount: number;
  allocatedOn: string;
}

export async function listRecentActiveAllocations(
  pool: Pool,
  limit = 25,
): Promise<RecentActiveAllocationRow[]> {
  const r = await pool.query(
    `select ia.id::text, ia.invoice_id::text as invoice_id, i.invoice_no, p.name as party_name,
            i.currency, ia.source_table, ia.source_id::text as source_id, ia.allocated_amount,
            to_char(ia.allocated_on, 'YYYY-MM-DD') as allocated_on
       from public.invoice_allocations ia
       join public.invoices i on i.id = ia.invoice_id
       join public.parties p on p.id = i.party_id
      where ia.reversed_at is null
      order by ia.created_at desc
      limit $1`,
    [limit],
  );
  return r.rows.map((x) => ({
    id: x.id,
    invoiceId: x.invoice_id,
    invoiceNo: x.invoice_no,
    partyName: x.party_name,
    currency: x.currency,
    sourceTable: x.source_table,
    sourceId: x.source_id ?? null,
    allocatedAmount: moneyOrNull(x.allocated_amount) ?? 0,
    allocatedOn: x.allocated_on,
  }));
}

/**
 * Candidate invoices for a settlement, with a proposed FIFO split.
 *
 * A proposal only — `planAllocation` never writes, and the caller must confirm. Allocating to
 * the wrong invoice is exactly as wrong as not allocating at all.
 * When `currency` is provided, strictly scopes FIFO candidates to that native currency (`DEC-F04-02`).
 */
export async function proposeAllocation(
  pool: Pool,
  partyId: string,
  direction: "sales" | "purchase",
  amount: number,
  currency?: string,
) {
  const normalizedCurrency = currency?.trim().toUpperCase() || "";
  const r = normalizedCurrency
    ? await pool.query(
        `select id::text,
                (coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0))) as open_amount,
                to_char(due_date,'YYYY-MM-DD') as due_date,
                to_char(issue_date,'YYYY-MM-DD') as issue_date
           from public.invoices
          where party_id = $1
            and direction = $2
            and currency = $3
            and status in ('open','partial')
            and (coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0))) > 0`,
        [partyId, direction, normalizedCurrency],
      )
    : await pool.query(
        `select id::text,
                (coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0))) as open_amount,
                to_char(due_date,'YYYY-MM-DD') as due_date,
                to_char(issue_date,'YYYY-MM-DD') as issue_date
           from public.invoices
          where party_id = $1
            and direction = $2
            and status in ('open','partial')
            and (coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0))) > 0`,
        [partyId, direction],
      );
  const invoices: AllocatableInvoice[] = r.rows.map((x) => ({
    invoiceId: x.id, openAmount: moneyOrNull(x.open_amount) ?? 0,
    dueDate: x.due_date, issueDate: x.issue_date,
  }));
  return planAllocation(amount, invoices);
}

export interface ReceivablesParityCsvReport {
  todayISO: string;
  currency: string;
  agingTotalTry: number;
  concentrationTotalTry: number;
  csvItemsTotalTry: number;
  foreignOpenCount: number;
  agingCsv: string;
  concentrationCsv: string;
  openReceivablesCsv: string;
}

/**
 * Exports deterministic Aging, Counterparty Concentration, and Open-Receivable CSV datasets
 * from the canonical `public.receivables_open` view (`DEC-F04-02`: strict TRY isolation, zero 1:1 FX mixing).
 */
export async function exportReceivablesAgingAndConcentrationCsv(
  pool: Pool,
  todayISO: string,
): Promise<ReceivablesParityCsvReport> {
  const [totals, openRes] = await Promise.all([
    loadReceivableTotals(pool, todayISO),
    pool.query<{
      invoice_id: string;
      invoice_no: string;
      party_id: string;
      party_name: string;
      issue_date: string;
      due_date: string | null;
      currency: string;
      gross_amount: string;
      allocated_amount: string;
      open_amount: string;
      ageing_bucket: string;
    }>(
      `select invoice_id::text, invoice_no, party_id::text, party_name,
              to_char(issue_date, 'YYYY-MM-DD') as issue_date,
              to_char(due_date, 'YYYY-MM-DD') as due_date,
              currency,
              gross_amount::text,
              allocated_amount::text,
              open_amount::text,
              case
                when due_date is null then 'tarihsiz'
                when ($1::date - due_date) <= 0  then 'vadesi gelmemiş'
                when ($1::date - due_date) <= 7  then '1-7 gün'
                when ($1::date - due_date) <= 30 then '8-30 gün'
                when ($1::date - due_date) <= 60 then '31-60 gün'
                else '60+ gün'
              end as ageing_bucket
         from public.receivables_open
        order by (due_date is null), due_date asc, invoice_no asc`,
      [todayISO],
    ),
  ]);

  const tryRows = openRes.rows.filter((r) => r.currency === "TRY");
  const partyMap = new Map<string, { partyId: string; partyName: string; count: number; openDec: ReturnType<typeof decimal> }>();
  let csvItemsTotalDec = decimal(0);

  for (const row of tryRows) {
    const openDec = decimal(row.open_amount).round(2);
    csvItemsTotalDec = csvItemsTotalDec.plus(openDec).round(2);
    const prev = partyMap.get(row.party_id);
    if (prev) {
      prev.count += 1;
      prev.openDec = prev.openDec.plus(openDec).round(2);
    } else {
      partyMap.set(row.party_id, {
        partyId: row.party_id,
        partyName: row.party_name,
        count: 1,
        openDec,
      });
    }
  }

  const partyRows = [...partyMap.values()].sort(
    (a, b) => Number(b.openDec.minus(a.openDec).toFixed(2)) || a.partyName.localeCompare(b.partyName, "tr"),
  );
  const concentrationTotalDec = partyRows.reduce((acc, p) => acc.plus(p.openDec), decimal(0)).round(2);

  const agingCsv = rowsToCsv([
    ["bucket", "count", "foreign_count", "amount_try"],
    ...totals.ageing.map((b) => [
      b.bucket,
      b.count,
      b.foreignCount,
      decimal(b.amount).round(2).toFixed(2),
    ]),
  ]);

  const concentrationCsv = rowsToCsv([
    ["party_id", "party_name", "invoice_count", "open_amount_try", "share_ratio"],
    ...partyRows.map((p) => [
      p.partyId,
      p.partyName,
      p.count,
      p.openDec.toFixed(2),
      concentrationTotalDec.gt(0) ? p.openDec.div(concentrationTotalDec).toFixed(4) : null,
    ]),
  ]);

  const openReceivablesCsv = rowsToCsv([
    [
      "invoice_id",
      "invoice_no",
      "party_id",
      "party_name",
      "issue_date",
      "due_date",
      "currency",
      "gross_amount",
      "allocated_amount",
      "open_amount_try",
      "ageing_bucket",
    ],
    ...tryRows.map((r) => [
      r.invoice_id,
      r.invoice_no,
      r.party_id,
      r.party_name,
      r.issue_date,
      r.due_date,
      r.currency,
      decimal(r.gross_amount).round(2).toFixed(2),
      decimal(r.allocated_amount).round(2).toFixed(2),
      decimal(r.open_amount).round(2).toFixed(2),
      r.ageing_bucket,
    ]),
  ]);

  return {
    todayISO,
    currency: "TRY",
    agingTotalTry: totals.totalOpenAmount,
    concentrationTotalTry: Number(concentrationTotalDec.toFixed(2)),
    csvItemsTotalTry: Number(csvItemsTotalDec.toFixed(2)),
    foreignOpenCount: totals.foreignCount,
    agingCsv,
    concentrationCsv,
    openReceivablesCsv,
  };
}
