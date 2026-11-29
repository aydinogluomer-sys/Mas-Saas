"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireActionPermission, requireAdmin } from "@/lib/auth";
import {
  decideApproval,
  resubmitApproval,
  toggleApprovalRule,
  TRIGGER_KINDS,
  updateApprovalGovernanceSettings,
  upsertApprovalRule,
  type ApprovalTriggerKind,
} from "@/lib/approvals/engine";
import { PERIOD_LOCKED_USER_MESSAGE, isPgPeriodLockedError } from "@/lib/cashflow/period-lock";
import { getPool } from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
import { decimal, isNumericString, round2 } from "@/lib/money";

const BASE = "/data/approvals";

function revalidateAll(): void {
  revalidatePath(BASE);
  revalidatePath("/data/reviews");
  revalidatePath("/data/assumptions");
  revalidatePath("/data/quality");
  revalidatePath("/finance/collections");
  revalidatePath("/finance/counterparties");
  revalidatePath("/finance/invoices");
  revalidatePath("/payments");
  revalidatePath("/payments/items");
}

function redirectWithApprovalError(e: unknown): never {
  if (isPgPeriodLockedError(e)) {
    revalidateAll();
    redirect(`${BASE}?error=${encodeURIComponent(PERIOD_LOCKED_USER_MESSAGE)}`);
  }
  if (e instanceof DomainError) {
    revalidateAll();
    redirect(`${BASE}?error=${encodeURIComponent(e.message)}`);
  }
  throw e;
}

function parseRuleThresholdMoney(raw: string): number | null {
  const cleaned = raw.replace(/\u00a0/g, " ").trim().replace(/\s+/g, "");
  if (!cleaned) return null;
  let normalized = cleaned;
  if (normalized.includes(",")) {
    if (/^\d{1,3}(,\d{3})+\.\d+$/.test(normalized)) {
      normalized = normalized.replace(/,/g, "");
    } else if (/^\d{1,3}(\.\d{3})*(,\d+)?$/.test(normalized) || /^\d+(,\d+)?$/.test(normalized)) {
      normalized = normalized.replace(/\./g, "").replace(",", ".");
    }
  } else if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, "");
  }
  if (!isNumericString(normalized)) return null;
  return round2(decimal(normalized));
}

export async function decideApprovalAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("approvals", "update", BASE);
  const approvalId = String(formData.get("approvalId") ?? "").trim();
  const decision = String(formData.get("decision") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();
  const justification = String(formData.get("justification") ?? "").trim();
  const effectiveNote = note !== "" ? note : justification !== "" ? justification : undefined;
  try {
    await decideApproval(
      getPool(),
      {
        approvalId,
        decision,
        note: effectiveNote,
        justification: justification !== "" ? justification : effectiveNote,
      },
      session.id,
    );
  } catch (e) {
    redirectWithApprovalError(e);
  }
  revalidateAll();
  redirect(`${BASE}?result=${encodeURIComponent("Onay kararı kaydedildi.")}`);
}

export async function resubmitApprovalAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("approvals", "update", BASE);
  const approvalId = String(formData.get("approvalId") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();
  try {
    await resubmitApproval(
      getPool(),
      {
        approvalId,
        note: note === "" ? undefined : note,
      },
      session.id,
    );
  } catch (e) {
    redirectWithApprovalError(e);
  }
  revalidateAll();
  redirect(`${BASE}?result=${encodeURIComponent("Kayıt yeniden onaya gönderildi.")}`);
}

export async function updateApprovalGovernanceAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const allowSingleOperatorSelfApproval =
    String(formData.get("allowSingleOperatorSelfApproval") ?? "") === "on";
  const minJustificationLengthRaw = String(formData.get("minJustificationLength") ?? "10").trim();
  const minJustificationLength = Number(minJustificationLengthRaw);
  try {
    await updateApprovalGovernanceSettings(
      getPool(),
      {
        allowSingleOperatorSelfApproval,
        minJustificationLength: Number.isFinite(minJustificationLength) ? minJustificationLength : 10,
      },
      admin.id,
    );
  } catch (e) {
    redirectWithApprovalError(e);
  }
  revalidateAll();
  redirect(`${BASE}?result=${encodeURIComponent("Tek operatör öz-onay politikası güncellendi.")}`);
}

function parseTriggerKind(raw: string): ApprovalTriggerKind {
  if (raw === "amount_gte") return "amount_threshold";
  if (raw === "always") return "payment";
  if ((TRIGGER_KINDS as readonly string[]).includes(raw)) {
    return raw as ApprovalTriggerKind;
  }
  return "amount_threshold";
}

export async function upsertApprovalRuleAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const ruleId = String(formData.get("ruleId") ?? "").trim() || undefined;
  const code = String(formData.get("code") ?? "").trim().toLowerCase();
  const description = String(formData.get("description") ?? "").trim();
  const triggerKind = parseTriggerKind(
    String(formData.get("triggerKind") ?? "amount_threshold").trim(),
  );
  const thresholdStr = String(formData.get("thresholdAmount") ?? "").trim();
  const thresholdAmount = thresholdStr === "" ? null : parseRuleThresholdMoney(thresholdStr);
  const currency = String(formData.get("currency") ?? "TRY").trim().toUpperCase() || "TRY";
  const appliesRaw = String(formData.get("appliesTo") ?? "").trim();
  const appliesTo = appliesRaw
    ? appliesRaw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  const isActive = formData.has("hasIsActiveField")
    ? String(formData.get("isActive") ?? "") === "on"
    : true;

  try {
    await upsertApprovalRule(
      getPool(),
      {
        ruleId,
        code,
        description,
        triggerKind,
        thresholdAmount,
        currency,
        appliesTo,
        isActive,
      },
      admin.id,
    );
  } catch (e) {
    redirectWithApprovalError(e);
  }
  revalidateAll();
  redirect(`${BASE}?result=${encodeURIComponent("Onay kuralı kaydedildi.")}`);
}

export async function toggleApprovalRuleAction(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const ruleId = String(formData.get("ruleId") ?? "").trim();
  const nextActive = String(formData.get("nextActive") ?? "") === "true";
  try {
    await toggleApprovalRule(getPool(), ruleId, nextActive, admin.id);
  } catch (e) {
    redirectWithApprovalError(e);
  }
  revalidateAll();
  redirect(`${BASE}?result=${encodeURIComponent("Onay kuralı durumu güncellendi.")}`);
}
