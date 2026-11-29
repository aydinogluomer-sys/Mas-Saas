"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireActionPermission } from "@/lib/auth";
import { updateAllocationRule } from "@/lib/costing/engine";
import { getPool } from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
import { divOrNull, rateOrNull } from "@/lib/money";

const BASE = "/finance/profitability";

export async function updateAllocationRuleAction(formData: FormData): Promise<void> {
  const session = await requireActionPermission("cost_allocation_rules", "update", BASE);
  const code = String(formData.get("code") ?? "").trim();
  const allocationBasis = String(formData.get("allocationBasis") ?? "").trim();
  const rawPct = String(formData.get("fixedPercentPct") ?? "").trim();
  const fixedPercent =
    rawPct === "" || !Number.isFinite(Number(rawPct)) ? null : rateOrNull(divOrNull(rawPct, 100));
  const isActive = String(formData.get("isActive") ?? "true") !== "false";
  const notes = String(formData.get("notes") ?? "").trim() || undefined;

  try {
    await updateAllocationRule(
      getPool(),
      { code, allocationBasis, fixedPercent, isActive, notes },
      session.id,
    );
  } catch (e) {
    if (e instanceof DomainError) {
      redirect(`${BASE}?error=${encodeURIComponent(e.message)}`);
    }
    throw e;
  }
  revalidatePath(BASE);
  redirect(`${BASE}?result=kural-guncellendi`);
}

