// F5.1 · Atölye Kiosk İşlem Akışı, İdempotency (Çift Tıklama / Tekrar Gönderim Kalkanı) ve Denetim İzi.
//
// Kurallar:
//  - Tüm mutasyonlar `SELECT ... FOR UPDATE` satır kilidi altında çalışır.
//  - `idempotencyKey` verildiğinde aynı `(entity_table = 'work_orders', entity_id, action, idempotency_key)`
//    denetim izi daha önce işlenmişse işlem mükerrer kayıt veya ikinci bir `audit_logs` satırı üretmeden
//    deterministik olarak `deduplicated: true` döner (eşzamanlı çift tıklama dahil).
//  - `kioskStartWorkOrder` zaten `in_progress` olan ve notu değişmeyen iş emrinde `idempotencyKey` olmasa da
//    idempotent no-op davranır; `completed` veya `cancelled` iş emirlerini asla yeniden açmaz (`CONFLICT`).
//  - Yalnız `public.work_orders` ve kanonik `audit()` üzerinden `public.audit_logs` tablolarına yazar;
//    hiçbir finansal defter tablosuna (`payments`, `invoices`, `management_journal_*`, `cash_accounts`) dokunmaz.

import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { DomainError } from "@/lib/domain-error";
import { decimal, money, rate } from "@/lib/money";

export interface LockedKioskWorkOrderRow {
  id: string;
  order_no: string;
  status: "planned" | "in_progress" | "completed" | "cancelled";
  planned_qty: string;
  good_qty: string;
  scrap_qty: string;
  planned_minutes: string;
  actual_run_minutes: string;
  downtime_minutes: string;
  downtime_reason: string | null;
  operator_note: string | null;
  started_at: string | null;
  completed_at: string | null;
}

const SELECT_FOR_UPDATE_SQL = `
  select id::text,
         order_no,
         status,
         planned_qty::text,
         good_qty::text,
         scrap_qty::text,
         planned_minutes::text,
         actual_run_minutes::text,
         downtime_minutes::text,
         downtime_reason,
         operator_note,
         started_at::text,
         completed_at::text
    from public.work_orders
   where id = $1::uuid
   for update
`;

const optionalIdempotencyKeySchema = z
  .string()
  .trim()
  .min(4, "İdempotency anahtarı en az 4 karakter olmalıdır.")
  .max(128, "İdempotency anahtarı en fazla 128 karakter olabilir.")
  .optional();

export const kioskStartSchema = z.object({
  workOrderId: z.string().trim().uuid("Geçersiz iş emri kimliği."),
  operatorNote: z.string().trim().max(500).optional(),
  idempotencyKey: optionalIdempotencyKeySchema,
});

export const kioskDowntimeSchema = z.object({
  workOrderId: z.string().trim().uuid("Geçersiz iş emri kimliği."),
  addedDowntimeMinutes: z.coerce
    .number()
    .positive("Duruş süresi 0'dan büyük olmalıdır (dk).")
    .max(1440, "Tek seferde en fazla 1440 dakika girilebilir."),
  downtimeReason: z
    .string()
    .trim()
    .min(2, "Duruş nedeni zorunludur.")
    .max(300, "Duruş nedeni en fazla 300 karakter olabilir."),
  operatorNote: z.string().trim().max(500).optional(),
  idempotencyKey: optionalIdempotencyKeySchema,
});

export const kioskOutputAndScrapSchema = z
  .object({
    workOrderId: z.string().trim().uuid("Geçersiz iş emri kimliği."),
    addedGoodQty: z.coerce.number().min(0, "Sağlam adet negatif olamaz.").max(1_000_000),
    addedScrapQty: z.coerce.number().min(0, "Fire adet negatif olamaz.").max(1_000_000),
    addedRunMinutes: z.coerce
      .number()
      .min(0, "Çalışma süresi negatif olamaz.")
      .max(1440, "Tek seferde en fazla 1440 dk eklenebilir."),
    operatorNote: z.string().trim().max(500).optional(),
    idempotencyKey: optionalIdempotencyKeySchema,
  })
  .refine(
    (v) =>
      v.addedGoodQty > 0 ||
      v.addedScrapQty > 0 ||
      v.addedRunMinutes > 0 ||
      Boolean(v.operatorNote),
    {
      message: "En az sağlam adet, fire adedi, çalışma dakikası veya operatör notu girilmelidir.",
    },
  );

export const kioskCompleteSchema = z.object({
  workOrderId: z.string().trim().uuid("Geçersiz iş emri kimliği."),
  operatorNote: z.string().trim().max(500).optional(),
  idempotencyKey: optionalIdempotencyKeySchema,
});

async function hasCommittedKioskIdempotencyKey(
  client: PoolClient,
  workOrderId: string,
  actionName: string,
  idempotencyKey: string | undefined,
): Promise<boolean> {
  if (!idempotencyKey) return false;
  const dup = await client.query<{ id: string }>(
    `select id::text
       from public.audit_logs
      where entity_table = 'work_orders'
        and entity_id = $1::uuid
        and action = $2
        and after_data ->> 'idempotency_key' = $3
      limit 1`,
    [workOrderId, actionName, idempotencyKey],
  );
  return (dup.rowCount ?? 0) > 0;
}

export async function executeKioskStartWorkOrder(
  pool: Pool,
  input: z.infer<typeof kioskStartSchema>,
  actorId: string,
): Promise<{ orderNo: string; status: "in_progress"; deduplicated: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const prevRes = await client.query<LockedKioskWorkOrderRow>(SELECT_FOR_UPDATE_SQL, [
      input.workOrderId,
    ]);
    if (prevRes.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", "İş emri bulunamadı.");
    }
    const before = prevRes.rows[0];

    if (
      await hasCommittedKioskIdempotencyKey(
        client,
        input.workOrderId,
        "kiosk_start_work_order",
        input.idempotencyKey,
      )
    ) {
      await client.query("commit");
      return { orderNo: before.order_no, status: "in_progress", deduplicated: true };
    }

    if (before.status === "cancelled") {
      throw new DomainError("CONFLICT", `${before.order_no} iptal edilmiş; başlatılamaz.`);
    }
    if (before.status === "completed") {
      throw new DomainError(
        "CONFLICT",
        `${before.order_no} tamamlanmış durumda; kiosk üzerinden yeniden başlatılamaz.`,
      );
    }

    const nextNote = input.operatorNote ?? before.operator_note;
    if (before.status === "in_progress" && nextNote === before.operator_note) {
      await client.query("commit");
      return { orderNo: before.order_no, status: "in_progress", deduplicated: true };
    }

    const upd = await client.query(
      `update public.work_orders
          set status = 'in_progress',
              started_at = coalesce(started_at, now()),
              operator_note = $2,
              last_kiosk_event_at = now(),
              updated_at = now()
        where id = $1::uuid`,
      [input.workOrderId, nextNote],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "İş emri üretime alınamadı.");
    }

    await audit(client, {
      actor: actorId,
      action: "kiosk_start_work_order",
      entityTable: "work_orders",
      entityId: input.workOrderId,
      before,
      after: {
        order_no: before.order_no,
        status: "in_progress",
        operator_note: nextNote,
        ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
      },
    });
    await client.query("commit");
    return { orderNo: before.order_no, status: "in_progress", deduplicated: false };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function executeKioskReportDowntime(
  pool: Pool,
  input: z.infer<typeof kioskDowntimeSchema>,
  actorId: string,
): Promise<{ orderNo: string; totalDowntimeMinutes: number; deduplicated: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const prevRes = await client.query<LockedKioskWorkOrderRow>(SELECT_FOR_UPDATE_SQL, [
      input.workOrderId,
    ]);
    if (prevRes.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", "İş emri bulunamadı.");
    }
    const before = prevRes.rows[0];

    if (
      await hasCommittedKioskIdempotencyKey(
        client,
        input.workOrderId,
        "kiosk_report_downtime",
        input.idempotencyKey,
      )
    ) {
      await client.query("commit");
      return {
        orderNo: before.order_no,
        totalDowntimeMinutes: rate(before.downtime_minutes),
        deduplicated: true,
      };
    }

    if (before.status === "completed" || before.status === "cancelled") {
      throw new DomainError(
        "CONFLICT",
        `${before.order_no} kapalı durumda (${before.status}); duruş eklenemez.`,
      );
    }

    const nextDowntime = money(
      decimal(rate(before.downtime_minutes)).plus(input.addedDowntimeMinutes),
    );
    const nextNote = input.operatorNote ?? before.operator_note;

    const upd = await client.query(
      `update public.work_orders
          set downtime_minutes = $2,
              downtime_reason = $3,
              operator_note = $4,
              last_kiosk_event_at = now(),
              updated_at = now()
        where id = $1::uuid`,
      [input.workOrderId, nextDowntime, input.downtimeReason, nextNote],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "Duruş kaydı işlenemedi.");
    }

    await audit(client, {
      actor: actorId,
      action: "kiosk_report_downtime",
      entityTable: "work_orders",
      entityId: input.workOrderId,
      before,
      after: {
        order_no: before.order_no,
        downtime_minutes: nextDowntime,
        downtime_reason: input.downtimeReason,
        operator_note: nextNote,
        ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
      },
    });
    await client.query("commit");
    return {
      orderNo: before.order_no,
      totalDowntimeMinutes: nextDowntime,
      deduplicated: false,
    };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function executeKioskRecordOutputAndScrap(
  pool: Pool,
  input: z.infer<typeof kioskOutputAndScrapSchema>,
  actorId: string,
): Promise<{
  orderNo: string;
  status: "planned" | "in_progress";
  goodQty: number;
  scrapQty: number;
  actualRunMinutes: number;
  deduplicated: boolean;
}> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const prevRes = await client.query<LockedKioskWorkOrderRow>(SELECT_FOR_UPDATE_SQL, [
      input.workOrderId,
    ]);
    if (prevRes.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", "İş emri bulunamadı.");
    }
    const before = prevRes.rows[0];

    if (
      await hasCommittedKioskIdempotencyKey(
        client,
        input.workOrderId,
        "kiosk_record_output_and_scrap",
        input.idempotencyKey,
      )
    ) {
      await client.query("commit");
      return {
        orderNo: before.order_no,
        status: before.status === "planned" ? "planned" : "in_progress",
        goodQty: rate(before.good_qty),
        scrapQty: rate(before.scrap_qty),
        actualRunMinutes: rate(before.actual_run_minutes),
        deduplicated: true,
      };
    }

    if (before.status === "completed" || before.status === "cancelled") {
      throw new DomainError(
        "CONFLICT",
        `${before.order_no} kapalı durumda (${before.status}); üretim adedi eklenemez.`,
      );
    }

    const nextGood = money(decimal(rate(before.good_qty)).plus(input.addedGoodQty));
    const nextScrap = money(decimal(rate(before.scrap_qty)).plus(input.addedScrapQty));
    const nextRun = money(
      decimal(rate(before.actual_run_minutes)).plus(input.addedRunMinutes),
    );
    const nextStatus: "planned" | "in_progress" =
      before.status === "planned" ? "in_progress" : "in_progress";
    const nextNote = input.operatorNote ?? before.operator_note;

    const upd = await client.query(
      `update public.work_orders
          set status = $2,
              good_qty = $3,
              scrap_qty = $4,
              actual_run_minutes = $5,
              operator_note = $6,
              started_at = coalesce(started_at, now()),
              last_kiosk_event_at = now(),
              updated_at = now()
        where id = $1::uuid`,
      [input.workOrderId, nextStatus, nextGood, nextScrap, nextRun, nextNote],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "Üretim ve fire kaydı işlenemedi.");
    }

    await audit(client, {
      actor: actorId,
      action: "kiosk_record_output_and_scrap",
      entityTable: "work_orders",
      entityId: input.workOrderId,
      before,
      after: {
        order_no: before.order_no,
        status: nextStatus,
        good_qty: nextGood,
        scrap_qty: nextScrap,
        actual_run_minutes: nextRun,
        operator_note: nextNote,
        ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
      },
    });
    await client.query("commit");
    return {
      orderNo: before.order_no,
      status: nextStatus,
      goodQty: nextGood,
      scrapQty: nextScrap,
      actualRunMinutes: nextRun,
      deduplicated: false,
    };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function executeKioskCompleteWorkOrder(
  pool: Pool,
  input: z.infer<typeof kioskCompleteSchema>,
  actorId: string,
): Promise<{
  orderNo: string;
  finalGoodQty: number;
  finalRunMinutes: number;
  deduplicated: boolean;
}> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const prevRes = await client.query<LockedKioskWorkOrderRow>(SELECT_FOR_UPDATE_SQL, [
      input.workOrderId,
    ]);
    if (prevRes.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", "İş emri bulunamadı.");
    }
    const before = prevRes.rows[0];

    if (
      await hasCommittedKioskIdempotencyKey(
        client,
        input.workOrderId,
        "kiosk_complete_work_order",
        input.idempotencyKey,
      )
    ) {
      await client.query("commit");
      return {
        orderNo: before.order_no,
        finalGoodQty: rate(before.good_qty),
        finalRunMinutes: rate(before.actual_run_minutes),
        deduplicated: true,
      };
    }

    if (before.status === "completed" || before.status === "cancelled") {
      throw new DomainError("CONFLICT", `${before.order_no} zaten kapalı (${before.status}).`);
    }

    if (before.status === "planned") {
      const step = await client.query(
        `update public.work_orders
            set status = 'in_progress',
                started_at = coalesce(started_at, now()),
                updated_at = now()
          where id = $1::uuid`,
        [input.workOrderId],
      );
      if (step.rowCount !== 1) {
        throw new DomainError("FORBIDDEN", "İş emri üretime alınamadı.");
      }
    }

    const curGood = rate(before.good_qty);
    const curRun = rate(before.actual_run_minutes);
    const finalGoodQty = curGood > 0 ? curGood : rate(before.planned_qty);
    const finalRunMinutes = curRun > 0 ? curRun : rate(before.planned_minutes);
    const nextNote = input.operatorNote ?? before.operator_note;

    const upd = await client.query(
      `update public.work_orders
          set status = 'completed',
              good_qty = $2,
              actual_run_minutes = $3,
              operator_note = $4,
              started_at = coalesce(started_at, now()),
              completed_at = now(),
              last_kiosk_event_at = now(),
              updated_at = now()
        where id = $1::uuid`,
      [input.workOrderId, finalGoodQty, finalRunMinutes, nextNote],
    );
    if (upd.rowCount !== 1) {
      throw new DomainError("FORBIDDEN", "İş emri tamamlanamadı.");
    }

    await audit(client, {
      actor: actorId,
      action: "kiosk_complete_work_order",
      entityTable: "work_orders",
      entityId: input.workOrderId,
      before,
      after: {
        order_no: before.order_no,
        status: "completed",
        good_qty: finalGoodQty,
        actual_run_minutes: finalRunMinutes,
        operator_note: nextNote,
        ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
      },
    });
    await client.query("commit");
    return {
      orderNo: before.order_no,
      finalGoodQty,
      finalRunMinutes,
      deduplicated: false,
    };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
