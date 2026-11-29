"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireActionPermission } from "@/lib/auth";
import { getPool } from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
import {
  executeKioskCompleteWorkOrder,
  executeKioskRecordOutputAndScrap,
  executeKioskReportDowntime,
  executeKioskStartWorkOrder,
  kioskCompleteSchema,
  kioskDowntimeSchema,
  kioskOutputAndScrapSchema,
  kioskStartSchema,
} from "@/lib/production/kiosk-workflow";
import { formObject } from "@/lib/validation";

const BASE = "/production/kiosk";

function strField(v: string | string[] | undefined, fallback = ""): string {
  if (Array.isArray(v)) return (v[0] ?? fallback).trim();
  return (v ?? fallback).trim();
}

function redirectWithFlash(
  kind: "result" | "error",
  message: string,
  codeFilter?: string,
): never {
  const params = new URLSearchParams();
  if (codeFilter && codeFilter.trim().length > 0) {
    params.set("code", codeFilter.trim());
  }
  params.set(kind, message);
  redirect(`${BASE}?${params.toString()}`);
}

export async function kioskStartWorkOrderAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("work_orders", "update", BASE);
  const f = formObject(formData);
  const codeFilter = strField(f.codeFilter);

  const parsed = kioskStartSchema.safeParse({
    workOrderId: strField(f.workOrderId),
    operatorNote: strField(f.operatorNote) || undefined,
    idempotencyKey: strField(f.idempotencyKey) || undefined,
  });
  if (!parsed.success) {
    redirectWithFlash(
      "error",
      parsed.error.issues[0]?.message ?? "Geçersiz iş emri başlatma formu.",
      codeFilter,
    );
  }

  let out: Awaited<ReturnType<typeof executeKioskStartWorkOrder>>;
  try {
    out = await executeKioskStartWorkOrder(getPool(), parsed.data, session.id);
  } catch (e) {
    if (e instanceof DomainError) {
      redirectWithFlash("error", e.message, codeFilter);
    }
    throw e;
  }

  revalidatePath(BASE);
  revalidatePath("/production");
  redirectWithFlash("result", `${out.orderNo} tezgâhta üretime alındı.`, codeFilter);
}

export async function kioskReportDowntimeAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("work_orders", "update", BASE);
  const f = formObject(formData);
  const codeFilter = strField(f.codeFilter);

  const parsed = kioskDowntimeSchema.safeParse({
    workOrderId: strField(f.workOrderId),
    addedDowntimeMinutes: strField(f.addedDowntimeMinutes),
    downtimeReason: strField(f.downtimeReason),
    operatorNote: strField(f.operatorNote) || undefined,
    idempotencyKey: strField(f.idempotencyKey) || undefined,
  });
  if (!parsed.success) {
    redirectWithFlash(
      "error",
      parsed.error.issues[0]?.message ?? "Duruş bildirim alanlarını kontrol edin.",
      codeFilter,
    );
  }

  let out: Awaited<ReturnType<typeof executeKioskReportDowntime>>;
  try {
    out = await executeKioskReportDowntime(getPool(), parsed.data, session.id);
  } catch (e) {
    if (e instanceof DomainError) {
      redirectWithFlash("error", e.message, codeFilter);
    }
    throw e;
  }

  revalidatePath(BASE);
  revalidatePath("/production");
  redirectWithFlash(
    "result",
    `${out.orderNo} duruş kaydedildi (+${parsed.data.addedDowntimeMinutes} dk · toplam ${out.totalDowntimeMinutes} dk).`,
    codeFilter,
  );
}

export async function kioskRecordOutputAndScrapAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("work_orders", "update", BASE);
  const f = formObject(formData);
  const codeFilter = strField(f.codeFilter);

  const parsed = kioskOutputAndScrapSchema.safeParse({
    workOrderId: strField(f.workOrderId),
    addedGoodQty: strField(f.addedGoodQty, "0") || "0",
    addedScrapQty: strField(f.addedScrapQty, "0") || "0",
    addedRunMinutes: strField(f.addedRunMinutes, "0") || "0",
    operatorNote: strField(f.operatorNote) || undefined,
    idempotencyKey: strField(f.idempotencyKey) || undefined,
  });
  if (!parsed.success) {
    redirectWithFlash(
      "error",
      parsed.error.issues[0]?.message ?? "Üretim / fire giriş değerleri geçersiz.",
      codeFilter,
    );
  }

  let out: Awaited<ReturnType<typeof executeKioskRecordOutputAndScrap>>;
  try {
    out = await executeKioskRecordOutputAndScrap(getPool(), parsed.data, session.id);
  } catch (e) {
    if (e instanceof DomainError) {
      redirectWithFlash("error", e.message, codeFilter);
    }
    throw e;
  }

  revalidatePath(BASE);
  revalidatePath("/production");
  redirectWithFlash(
    "result",
    `${out.orderNo} güncellendi: sağlam ${out.goodQty} adet · fire ${out.scrapQty} adet.`,
    codeFilter,
  );
}

export async function kioskCompleteWorkOrderAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("work_orders", "update", BASE);
  const f = formObject(formData);
  const codeFilter = strField(f.codeFilter);

  const parsed = kioskCompleteSchema.safeParse({
    workOrderId: strField(f.workOrderId),
    operatorNote: strField(f.operatorNote) || undefined,
    idempotencyKey: strField(f.idempotencyKey) || undefined,
  });
  if (!parsed.success) {
    redirectWithFlash(
      "error",
      parsed.error.issues[0]?.message ?? "Geçersiz iş emri tamamlama formu.",
      codeFilter,
    );
  }

  let out: Awaited<ReturnType<typeof executeKioskCompleteWorkOrder>>;
  try {
    out = await executeKioskCompleteWorkOrder(getPool(), parsed.data, session.id);
  } catch (e) {
    if (e instanceof DomainError) {
      redirectWithFlash("error", e.message, codeFilter);
    }
    throw e;
  }

  revalidatePath(BASE);
  revalidatePath("/production");
  redirectWithFlash(
    "result",
    `${out.orderNo} tamamlandı (${out.finalGoodQty} sağlam adet).`,
    codeFilter,
  );
}
