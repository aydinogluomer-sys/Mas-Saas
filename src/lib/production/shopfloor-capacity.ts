// F5.1 · Kapasite, Vardiya ve Darboğaz Tahsis Senkronizasyonu (`G08` + `BLANK != ZERO`).
//
// `upsertCapacityParameterAction`, `upsertProductionPartAction` ve `upsertOperationRatesAction`
// üzerinden kapasite/vardiya rejimi veya parça operasyon süreleri (`torna_dk`, `freze_dk`,
// `diger_operasyon_dk` × `adet`) güncellendiğinde `public.machine_minute_allocations` tablosunu
// deterministik olarak yeniler ve `/production/capacity` ekranı için darboğaz / boş kapasite /
// eksik süreli parça (`BLANK != ZERO`) özetini üretir.
//
// Yalnız üretim analitik tablolarına (`machine_minute_allocations`) yazar; hiçbir finansal defter
// tablosuna (`payments`, `invoices`, `management_journal_*`, `cash_accounts`, `bank_accounts`) dokunmaz.

import type { Pool, PoolClient } from "pg";
import { decimal, mul, rate, rateOrNull, ratioOrNull } from "@/lib/money";

export type CapacityAllocationOp = "torna" | "freze" | "total";

export interface CanonicalMonthlyCapacityInput {
  itemMaxHours: number | null;
  itemAvgEff: number | null;
  partWorkDays: number | null;
  partShifts: number | null;
  partAvgEff: number | null;
  existingHours: number | null;
  existingMinutes: number | null;
  existingWorkDays: number | null;
  existingEff: number | null;
  /** True when `14_KAPASITE` was re-uploaded alone (`partsUpdated && !costItemsUpdated`). */
  preferPartShiftDerivation?: boolean;
}

export interface CanonicalMonthlyCapacityResolution {
  resolvedHours: number | null;
  resolvedMinutes: number | null;
  resolvedWorkDays: number | null;
  resolvedEff: number | null;
  source: "cost_model_hours" | "part_shift_derivation" | "existing_capacity_cache" | "none";
}

/**
 * F8.1 (`F8.1-ITEM-03`): Single canonical resolver for V2 `capacity_models.monthly_minutes`:
 *  1) If `15_MALIYET` explicitly provides `monthly_work_hours` (`itemMaxHours != null`) AND this sync
 *     is NOT a standalone `14_KAPASITE`-only re-upload with explicit `partWorkDays`, `itemMaxHours * 60 * eff` wins.
 *  2) Otherwise, if `14_KAPASITE` provides `work_days_per_month` (`partWorkDays != null`), live shift/day
 *     derivation (`partWorkDays * (partShifts ?? 1) * 8 * 60 * eff`) ALWAYS takes precedence over any stale
 *     cached `existingCap.monthly_minutes`.
 *  3) Existing cached `monthly_minutes` is used ONLY when neither `15_MALIYET` hours nor `14_KAPASITE`
 *     workdays are available (e.g. manual capacity parameter row paired with parts that omitted `calisma_gunu`).
 */
export function deriveCanonicalMonthlyCapacity(
  input: CanonicalMonthlyCapacityInput,
): CanonicalMonthlyCapacityResolution {
  const preferParts = Boolean(input.preferPartShiftDerivation) && input.partWorkDays != null;
  const resolvedWorkDays = input.partWorkDays ?? input.existingWorkDays;

  if (!preferParts && input.itemMaxHours != null) {
    const resolvedEff = input.itemAvgEff ?? input.partAvgEff ?? input.existingEff;
    return {
      resolvedHours: input.itemMaxHours,
      resolvedMinutes: rate(mul(mul(input.itemMaxHours, 60), resolvedEff ?? 1).toString()),
      resolvedWorkDays,
      resolvedEff,
      source: "cost_model_hours",
    };
  }

  if (input.partWorkDays != null) {
    const resolvedEff = input.partAvgEff ?? input.itemAvgEff ?? input.existingEff;
    const resolvedHours = rate(mul(mul(input.partWorkDays, input.partShifts ?? 1), 8).toString());
    return {
      resolvedHours,
      resolvedMinutes: rate(mul(mul(resolvedHours, 60), resolvedEff ?? 1).toString()),
      resolvedWorkDays: input.partWorkDays,
      resolvedEff,
      source: "part_shift_derivation",
    };
  }

  if (input.itemMaxHours != null) {
    const resolvedEff = input.itemAvgEff ?? input.partAvgEff ?? input.existingEff;
    return {
      resolvedHours: input.itemMaxHours,
      resolvedMinutes: rate(mul(mul(input.itemMaxHours, 60), resolvedEff ?? 1).toString()),
      resolvedWorkDays,
      resolvedEff,
      source: "cost_model_hours",
    };
  }

  if (input.existingMinutes != null) {
    const resolvedEff = input.partAvgEff ?? input.itemAvgEff ?? input.existingEff;
    return {
      resolvedHours: input.existingHours,
      resolvedMinutes: input.existingMinutes,
      resolvedWorkDays,
      resolvedEff,
      source: "existing_capacity_cache",
    };
  }

  if (resolvedWorkDays != null) {
    const resolvedEff = input.partAvgEff ?? input.itemAvgEff ?? input.existingEff;
    const resolvedHours = rate(mul(mul(resolvedWorkDays, input.partShifts ?? 1), 8).toString());
    return {
      resolvedHours,
      resolvedMinutes: rate(mul(mul(resolvedHours, 60), resolvedEff ?? 1).toString()),
      resolvedWorkDays,
      resolvedEff,
      source: "part_shift_derivation",
    };
  }

  return {
    resolvedHours: null,
    resolvedMinutes: null,
    resolvedWorkDays: null,
    resolvedEff: input.partAvgEff ?? input.itemAvgEff ?? input.existingEff,
    source: "none",
  };
}

export interface CapacityAllocationMetricRow {
  operation_type: string;
  machine_count: number | null;
  demand_minutes: number | null;
  available_minutes: number | null;
  utilization_rate: number | null;
  idle_minutes: number | null;
  over_capacity_minutes: number | null;
  capacity_model_name: string;
  source_workbook_id: string | null;
  source_sheet_id: string | null;
}

export interface CapacityBottleneckEvaluation {
  totalDemandMinutes: number | null;
  totalAvailableMinutes: number | null;
  utilizationRate: number | null;
  utilizationPct: number | null;
  idleMinutes: number | null;
  overCapacityMinutes: number | null;
  isOverCapacityBottleneck: boolean;
  overloadedOperations: string[];
  horizonBasis: "monthly_plan" | "annual_legacy";
}

export function computeAllocationUtilization(
  demandMinutes: number | null,
  availableMinutes: number | null,
): {
  utilization: number | null;
  idle: number | null;
  over: number | null;
  isOverloaded: boolean;
} {
  if (demandMinutes == null || availableMinutes == null || availableMinutes <= 0) {
    return { utilization: null, idle: null, over: null, isOverloaded: false };
  }
  const gapDec = decimal(availableMinutes).minus(demandMinutes);
  const gap = rate(gapDec.toString());
  const utilization = ratioOrNull(demandMinutes, availableMinutes);
  const idle = gap > 0 ? gap : 0;
  const over = gap < 0 ? Math.abs(gap) : 0;
  return {
    utilization,
    idle,
    over,
    isOverloaded: over > 0,
  };
}

export function evaluateCapacityAllocationSummary(
  rows: ReadonlyArray<CapacityAllocationMetricRow>,
  selectedSheetId?: string | null,
): CapacityBottleneckEvaluation {
  const totalRow = rows.find((r) => r.operation_type === "total") ?? null;
  const overloadedOperations = rows
    .filter((r) => (r.utilization_rate != null && r.utilization_rate > 1) || (r.over_capacity_minutes ?? 0) > 0)
    .map((r) => r.operation_type);

  const demand = totalRow?.demand_minutes ?? null;
  const available = totalRow?.available_minutes ?? null;
  const computed = computeAllocationUtilization(demand, available);
  const utilizationRate = totalRow?.utilization_rate ?? computed.utilization;
  const utilizationPct =
    utilizationRate != null
      ? Number(decimal(utilizationRate).times(100).round(2).toFixed(2))
      : null;
  const idleMinutes = totalRow?.idle_minutes ?? computed.idle;
  const overCapacityMinutes = totalRow?.over_capacity_minutes ?? computed.over;
  const isOverCapacityBottleneck =
    (utilizationRate != null && utilizationRate > 1) ||
    (overCapacityMinutes != null && overCapacityMinutes > 0) ||
    overloadedOperations.length > 0;

  return {
    totalDemandMinutes: demand,
    totalAvailableMinutes: available,
    utilizationRate,
    utilizationPct,
    idleMinutes,
    overCapacityMinutes,
    isOverCapacityBottleneck,
    overloadedOperations,
    horizonBasis: selectedSheetId != null ? "annual_legacy" : "monthly_plan",
  };
}

export async function syncCapacityMinuteAllocationsWithClient(
  client: PoolClient,
  targetCapacityModelId?: string | null,
): Promise<{ updatedModels: number; updatedRows: number }> {
  const capsRes = await client.query<{
    id: string;
    monthly_minutes: string | null;
    source_workbook_id: string | null;
    source_sheet_id: string | null;
  }>(
    targetCapacityModelId
      ? `select id::text, monthly_minutes::text, source_workbook_id::text, source_sheet_id::text
           from public.capacity_models
          where id = $1::uuid
          order by created_at asc`
      : `select id::text, monthly_minutes::text, source_workbook_id::text, source_sheet_id::text
           from public.capacity_models
          where source_sheet_id is null
          order by created_at asc`,
    targetCapacityModelId ? [targetCapacityModelId] : [],
  );

  if ((capsRes.rowCount ?? 0) === 0) {
    return { updatedModels: 0, updatedRows: 0 };
  }

  const [partStatsRes, machineCountsRes] = await Promise.all([
    client.query<{
      torna_demand: string | null;
      freze_demand: string | null;
      other_demand: string | null;
    }>(
      `select
         coalesce(sum(coalesce(quantity, 0) * coalesce(torna_minutes, 0)), 0)::text as torna_demand,
         coalesce(sum(coalesce(quantity, 0) * coalesce(freze_minutes, 0)), 0)::text as freze_demand,
         coalesce(sum(coalesce(quantity, 0) * coalesce(other_operation_minutes, 0)), 0)::text as other_demand
       from public.production_parts p
       where not exists (
         select 1 from public.source_sheets ss
          where ss.id = p.source_sheet_id and ss.detected_type = 'capacity'
       )`,
    ),
    client.query<{
      torna_count: number;
      freze_count: number;
      active_count: number;
    }>(
      `select
         count(*) filter (where machine_type = 'torna' and coalesce(is_active, true))::int as torna_count,
         count(*) filter (where machine_type = 'freze' and coalesce(is_active, true))::int as freze_count,
         count(*) filter (where coalesce(is_active, true))::int as active_count
       from public.machine_assets`,
    ),
  ]);

  const pRow = partStatsRes.rows[0];
  const tornaDemand = rateOrNull(pRow?.torna_demand ?? null) ?? 0;
  const frezeDemand = rateOrNull(pRow?.freze_demand ?? null) ?? 0;
  const otherDemand = rateOrNull(pRow?.other_demand ?? null) ?? 0;
  const totalDemand = rate(decimal(tornaDemand).plus(frezeDemand).plus(otherDemand).toString());

  const mcRow = machineCountsRes.rows[0];
  const tornaCount = Number(mcRow?.torna_count ?? 0);
  const frezeCount = Number(mcRow?.freze_count ?? 0);
  const activeCount = Number(mcRow?.active_count ?? 0);
  const totalMachineCount = tornaCount + frezeCount > 0 ? tornaCount + frezeCount : activeCount;

  let updatedModels = 0;
  let updatedRows = 0;

  for (const cap of capsRes.rows) {
    if (cap.source_sheet_id != null) continue;
    const availableMinutes = rateOrNull(cap.monthly_minutes);

    const allocRows: ReadonlyArray<{
      op: CapacityAllocationOp;
      machineCount: number;
      demand: number;
      available: number | null;
    }> = [
      { op: "torna", machineCount: tornaCount, demand: tornaDemand, available: availableMinutes },
      { op: "freze", machineCount: frezeCount, demand: frezeDemand, available: availableMinutes },
      { op: "total", machineCount: totalMachineCount, demand: totalDemand, available: availableMinutes },
    ];

    for (const row of allocRows) {
      const m = computeAllocationUtilization(row.demand, row.available);
      const res = await client.query(
        `insert into public.machine_minute_allocations
           (capacity_model_id, operation_type, machine_count, demand_minutes, available_minutes,
            utilization_rate, idle_minutes, over_capacity_minutes,
            source_workbook_id, source_sheet_id, notes)
         values ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::uuid, null, $10)
         on conflict (capacity_model_id, operation_type) do update
           set machine_count = excluded.machine_count,
               demand_minutes = excluded.demand_minutes,
               available_minutes = excluded.available_minutes,
               utilization_rate = excluded.utilization_rate,
               idle_minutes = excluded.idle_minutes,
               over_capacity_minutes = excluded.over_capacity_minutes,
               source_workbook_id = coalesce(excluded.source_workbook_id, public.machine_minute_allocations.source_workbook_id),
               notes = excluded.notes`,
        [
          cap.id,
          row.op,
          row.machineCount,
          row.demand,
          row.available,
          m.utilization,
          m.idle,
          m.over,
          cap.source_workbook_id,
          "Kapasite/vardiya modeli ve parça operasyon süreleri güncel tahsisi",
        ],
      );
      updatedRows += res.rowCount ?? 0;
    }
    updatedModels += 1;
  }

  return { updatedModels, updatedRows };
}

export async function syncCapacityMinuteAllocations(
  pool: Pool,
  targetCapacityModelId?: string | null,
): Promise<{ updatedModels: number; updatedRows: number }> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = await syncCapacityMinuteAllocationsWithClient(client, targetCapacityModelId);
    await client.query("commit");
    return res;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
