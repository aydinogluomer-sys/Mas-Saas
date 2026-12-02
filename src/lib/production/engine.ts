// Phase 7 production engine. Maps kapasite → capacity_models + production_parts and
// maliyet-mastechnic(mesaili) → cost_models, then derives part profitability + ROI.
// ANALYTICS ONLY: writes only to production tables (+ audit); never touches payments,
// cashflow, checks, loans, reminders, or reports. Eligibility mirrors earlier phases
// (any open/rejected sheet review blocks); idempotent via source-scoped uniques.

import type { Pool, PoolClient } from "pg";
import {
  extractCapacity,
  extractCostModel,
  extractMachineRoi,
  type CapacityCandidate,
} from "@/lib/importers/extractors";
import type { CellVal, RowJson } from "@/lib/importers/row-utils";
import { normalizeTr } from "@/lib/importers/workbook-parser";
import {
  decimal,
  divOrNull,
  formatMoney,
  money,
  moneyOrNull,
  mul,
  rate,
  rateOrNull,
  ratioOrNull,
  sumDecimal,
} from "@/lib/money";
import {
  breakEvenTLPerMin,
  evaluateMachineAnnualizedRoi,
  partProfitability,
  resolveMachinePeriodBasis,
  type MachinePeriodBasis,
  type MachineRoiApplicability,
  type MachineRoiMissingField,
} from "./rules";
import { istanbulDateISO } from "@/lib/time/istanbul";
import { isMissingSchemaError, sourceRevenue } from "./source-revenue";
import { loadBomSummaries } from "./bom";
import {
  convertAmountToTry,
  loadLatestSpotRatesToTry,
  normalizeCurrency,
  type SpotRateMap,
} from "./fx-rates";
import { audit } from "@/lib/audit";
import { DomainError } from "@/lib/domain-error";
import { parseOrThrow } from "@/lib/validation";
import { z } from "zod";

async function sheetCellMap(client: PoolClient | Pool, sheetId: string): Promise<{ map: Record<string, CellVal>; idByRow: Map<number, string> }> {
  const rows = await client.query<{ id: string; row_index: number; row_json: RowJson }>(
    `select id, row_index, row_json from public.import_rows where sheet_id=$1 order by row_index`,
    [sheetId],
  );
  const map: Record<string, CellVal> = {};
  const idByRow = new Map<number, string>();
  for (const r of rows.rows) {
    idByRow.set(r.row_index, r.id);
    for (const [col, cell] of Object.entries(r.row_json)) map[`${col}${r.row_index}`] = cell;
  }
  return { map, idByRow };
}

async function sheetBlocked(client: PoolClient, sheetId: string): Promise<boolean> {
  const r = await client.query<{ n: number }>(
    `select count(*)::int n from public.mapping_reviews where sheet_id=$1 and status in ('open','rejected')`,
    [sheetId],
  );
  return (r.rows[0]?.n ?? 0) > 0;
}

/* ── 1) kapasite → capacity_models + production_parts ── */

export interface CapacityMapResult {
  capacityCreated: number;
  capacitySkipped: number;
  partsCreated: number;
  excluded: Array<{ sheet: string; reason: string }>;
}

export async function mapCapacitySheet(pool: Pool, workbookId: string, actorId: string): Promise<CapacityMapResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const sheets = await client.query(
      `select id, sheet_name from public.source_sheets where workbook_id=$1 and detected_type='capacity'`,
      [workbookId],
    );
    const res: CapacityMapResult = { capacityCreated: 0, capacitySkipped: 0, partsCreated: 0, excluded: [] };

    for (const sheet of sheets.rows) {
      const { map, idByRow } = await sheetCellMap(client, sheet.id);
      const { capacity } = extractCapacity(map);
      if (await sheetBlocked(client, sheet.id)) {
        res.excluded.push({ sheet: sheet.sheet_name, reason: "açık/ret inceleme" });
        continue;
      }
      const isStale = capacity.rateYear != null && capacity.rateYear < new Date().getFullYear();
      const monthlyMinutes =
        capacity.minutesPerHour != null && capacity.hoursPerDay != null && capacity.workDaysPerMonth != null
          ? capacity.minutesPerHour * capacity.hoursPerDay * capacity.workDaysPerMonth
          : null;
      const ins = await client.query(
        `insert into public.capacity_models
           (name, scenario_type, monthly_hours, monthly_minutes, work_days_per_month, efficiency_rate,
            freze_rate_tl_per_min, torna_rate_tl_per_min, rate_year, is_stale_rate,
            theoretical_monthly_revenue, theoretical_total_revenue,
            source_workbook_id, source_sheet_id, notes)
         values ($1,'normal',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         on conflict (source_sheet_id) where source_sheet_id is not null do nothing
         returning id`,
        [
          `Kapasite — ${sheet.sheet_name}`,
          capacity.hoursPerDay != null && capacity.workDaysPerMonth != null ? capacity.hoursPerDay * capacity.workDaysPerMonth : null,
          monthlyMinutes,
          capacity.workDaysPerMonth,
          capacity.efficiency,
          capacity.frezeRateTLPerMin,
          capacity.tornaRateTLPerMin,
          capacity.rateYear,
          isStale,
          capacity.theoreticalMonthlyRevenue,
          capacity.theoreticalTotalRevenue,
          workbookId,
          sheet.id,
          isStale ? `stale_rate: ${capacity.rateYear} tarifesi` : null,
        ],
      );
      if (ins.rowCount === 0) {
        res.capacitySkipped++;
        continue;
      }
      res.capacityCreated++;
      const capacityId: string = ins.rows[0].id;

      for (const part of capacity.parts) {
        const rowId = idByRow.get(part.rowIndex) ?? null;
        const p = await client.query(
          `insert into public.production_parts
             (part_code, part_name, quantity, torna_minutes, freze_minutes,
              source_workbook_id, source_sheet_id, source_row_id)
           values ($1,$2,$3,$4,$5,$6,$7,$8)
           on conflict (source_row_id) where source_row_id is not null do nothing`,
          [part.code, part.name ?? part.code ?? "(isimsiz parça)", part.quantity,
           part.tornaMinutes, part.frezeMinutes, workbookId, sheet.id, rowId],
        );
        res.partsCreated += p.rowCount ?? 0;
      }
      await audit(client, {
        actor: actorId, action: "map_capacity", entityTable: "capacity_models", entityId: capacityId,
        after: { sheet: sheet.sheet_name, parts: capacity.parts.length, stale: isStale },
      });
    }
    await client.query("commit");
    return res;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/* ── 2) maliyet sheets → cost_models ── */

export interface CostMapResult {
  created: number;
  skipped: number;
  reconciliationReviews: number;
  excluded: Array<{ sheet: string; reason: string }>;
}

export async function mapCostSheets(pool: Pool, workbookId: string, actorId: string): Promise<CostMapResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const sheets = await client.query(
      `select id, sheet_name, detected_type from public.source_sheets
       where workbook_id=$1 and detected_type in ('cost_model_normal','cost_model_overtime')
       order by detected_type`,
      [workbookId],
    );
    const res: CostMapResult = { created: 0, skipped: 0, reconciliationReviews: 0, excluded: [] };

    for (const sheet of sheets.rows) {
      const scenario: "normal" | "overtime" = sheet.detected_type === "cost_model_overtime" ? "overtime" : "normal";
      const { map } = await sheetCellMap(client, sheet.id);
      const { cost, issues } = extractCostModel(map, scenario);
      if (await sheetBlocked(client, sheet.id)) {
        res.excluded.push({ sheet: sheet.sheet_name, reason: "açık/ret inceleme" });
        continue;
      }
      // link to a capacity model if present (single-operator: the one capacity model)
      const cap = await client.query(`select id from public.capacity_models limit 1`);
      const capacityId: string | null = cap.rows[0]?.id ?? null;

      const breakEven = cost.breakEvenTLPerMin ?? breakEvenTLPerMin(cost.monthlyCost, cost.effectiveMonthlyMinutes);
      const ins = await client.query(
        `insert into public.cost_models
           (capacity_model_id, model_name, scenario_type,
            food_daily_cost, health_insurance_cost, machine_insurance_cost,
            total_fixed_cost, monthly_allocated_cost,
            break_even_tl_per_min, break_even_torna_tl_per_min, break_even_freze_tl_per_min,
            effective_monthly_minutes, akon_freze_tl_per_min, akon_torna_tl_per_min,
            source_workbook_id, source_sheet_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$9,$10,$11,$12,$13,$14)
         on conflict (source_sheet_id) where source_sheet_id is not null do nothing
         returning id`,
        [
          capacityId, `Maliyet ${scenario} — ${sheet.sheet_name}`, scenario,
          cost.foodDailyCost, cost.healthInsuranceCost, cost.machineInsuranceCost,
          cost.monthlyCost, cost.monthlyCost, breakEven, cost.effectiveMonthlyMinutes,
          cost.akonFrezeTLPerMin, cost.akonTornaTLPerMin,
          workbookId, sheet.id,
        ],
      );
      if (ins.rowCount === 0) {
        res.skipped++;
        continue;
      }
      res.created++;
      const costId: string = ins.rows[0].id;

      // cost breakdown ledger (source-traced; idempotent per (model, block, label))
      const idByRow = new Map((await client.query<{ id: string; row_index: number }>(
        `select id, row_index from public.import_rows where sheet_id=$1`, [sheet.id],
      )).rows.map((r) => [r.row_index, r.id]));
      for (const b of cost.breakdown) {
        await client.query(
          `insert into public.cost_breakdown_lines
             (cost_model_id, block, label, amount, source_workbook_id, source_sheet_id, source_row_id)
           values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (cost_model_id, block, label) do update
             set amount = excluded.amount,
                 source_workbook_id = coalesce(excluded.source_workbook_id, public.cost_breakdown_lines.source_workbook_id),
                 source_sheet_id = coalesce(excluded.source_sheet_id, public.cost_breakdown_lines.source_sheet_id),
                 source_row_id = coalesce(excluded.source_row_id, public.cost_breakdown_lines.source_row_id)
           where public.cost_breakdown_lines.amount is distinct from excluded.amount`,
          [costId, b.block, b.label, b.amount, workbookId, sheet.id, idByRow.get(b.rowIndex) ?? null],
        );
      }

      // reconciliation issues → review (source value wins; never adjusted)
      const reconIssues = issues.filter((i) => i.issue_type.includes("reconciliation"));
      for (const ri of reconIssues) {
        const r = await client.query(
          `insert into public.mapping_reviews (workbook_id, sheet_id, issue_type, severity, message)
           select $1,$2,$3,$4,$5
           where not exists (select 1 from public.mapping_reviews
             where sheet_id=$2 and issue_type=$3 and status='open')`,
          [workbookId, sheet.id, ri.issue_type, ri.severity, ri.message],
        );
        res.reconciliationReviews += r.rowCount ?? 0;
      }
      await audit(client, {
        actor: actorId, action: "map_cost_model", entityTable: "cost_models", entityId: costId,
        after: { scenario, sheet: sheet.sheet_name, breakEven },
      });
    }
    await client.query("commit");
    return res;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/* ── 3) part profitability (idempotent per part × cost model) ── */

export interface ProfitabilityResult {
  runsCreated: number;
  needsReview: number;
}

export async function calculatePartProfitabilityWithClient(
  client: PoolClient,
  costModelId?: string,
): Promise<ProfitabilityResult> {
  const cm = await client.query(
    costModelId
      ? `select cm.id, cm.scenario_type, cm.break_even_tl_per_min as be,
                cap.torna_rate_tl_per_min as torna, cap.freze_rate_tl_per_min as freze
         from public.cost_models cm left join public.capacity_models cap on cap.id=cm.capacity_model_id
         where cm.id=$1`
      : `select cm.id, cm.scenario_type, cm.break_even_tl_per_min as be,
                cap.torna_rate_tl_per_min as torna, cap.freze_rate_tl_per_min as freze
         from public.cost_models cm left join public.capacity_models cap on cap.id=cm.capacity_model_id
         order by case when cm.scenario_type='normal' then 0 else 1 end, cm.created_at asc limit 1`,
    costModelId ? [costModelId] : [],
  );
  const res: ProfitabilityResult = { runsCreated: 0, needsReview: 0 };
  if (cm.rowCount === 0) {
    return res;
  }
  // TL-per-minute rates, decoded at RATE_DP rather than money scale: rounding a
  // break-even of 8.6153 TL/dk to 8.62 would move every part margin derived from it.
  const model = {
    ...cm.rows[0],
    be: rateOrNull(cm.rows[0].be), torna: rateOrNull(cm.rows[0].torna), freze: rateOrNull(cm.rows[0].freze),
  };
  // rate per operation: prefer capacity torna/freze rates; fall back to blended break-even
  const tornaRate = model.torna ?? model.be ?? null;
  const frezeRate = model.freze ?? model.be ?? null;
  const otherOpRate = model.be ?? frezeRate ?? tornaRate ?? null;

  const [spotRates, bomSummary] = await Promise.all([
    loadLatestSpotRatesToTry(client),
    loadBomSummaries(client),
  ]);

  const parts = await client
    .query<{
      id: string;
      part_code: string | null;
      part_name: string;
      quantity: number | null;
      torna_minutes: string | null;
      freze_minutes: string | null;
      other_operation_minutes: string | null;
      unit_sale_price: string | null;
      currency: string | null;
    }>(
      `select id, part_code, part_name, quantity,
              torna_minutes, freze_minutes, other_operation_minutes,
              unit_sale_price, currency
         from public.production_parts`,
    )
    .catch(async (err: unknown) => {
      const code = (err as { code?: string } | null)?.code;
      if (code === "42703") {
        const fb = await client.query<{
          id: string;
          part_code: string | null;
          part_name: string;
          quantity: number | null;
          torna_minutes: string | null;
          freze_minutes: string | null;
          unit_sale_price: string | null;
          currency: string | null;
        }>(
          `select id, part_code, part_name, quantity,
                  torna_minutes, freze_minutes, unit_sale_price, currency
             from public.production_parts`,
        );
        return {
          rows: fb.rows.map((r) => ({ ...r, other_operation_minutes: null })),
          rowCount: fb.rowCount,
        };
      }
      throw err;
    });

  // Gelir kaynak satırda veya operatörün girdiği birim satış fiyatında yaşar:
  // Yabancı para birimli (USD/EUR) ihracat parçaları güncel TCMB alış/kapanış kuruyla TL'ye çevrilir;
  // asla 1:1 TL kabul edilmez ve kur eksikse sahte 0 yerine null (needs_review) kalır.
  for (const p of parts.rows) {
    const revRow = await client.query<{ row_json: unknown }>(
      `select ir.row_json
       from public.import_rows ir join public.production_parts pp on pp.source_row_id = ir.id
       where pp.id=$1`,
      [p.id],
    );
    const partCurrency = normalizeCurrency(p.currency);
    let explicitUnitRevenue: number | null = null;
    let missingForeignFx = false;
    if (p.unit_sale_price != null && p.quantity != null) {
      const nativeTotal = moneyOrNull(mul(p.unit_sale_price, p.quantity));
      if (nativeTotal != null) {
        const conv = convertAmountToTry(nativeTotal, partCurrency, spotRates);
        explicitUnitRevenue = conv.amountTry;
        missingForeignFx = conv.missingFxRate;
      }
    }

    const resolvedRevenue =
      p.unit_sale_price != null
        ? explicitUnitRevenue
        : sourceRevenue(revRow.rows[0]?.row_json ?? null, p.quantity, spotRates);

    const bomCost = bomSummary.byPartId[p.id];
    const prof = partProfitability(
      {
        code: p.part_code,
        name: p.part_name,
        quantity: p.quantity,
        tornaMinutesPerUnit: p.torna_minutes == null ? null : Number(p.torna_minutes),
        frezeMinutesPerUnit: p.freze_minutes == null ? null : Number(p.freze_minutes),
        otherOperationMinutesPerUnit:
          p.other_operation_minutes == null ? null : Number(p.other_operation_minutes),
        unitMaterialCostTry: bomCost?.totalBom710PerUnitTry ?? null,
        revenue: resolvedRevenue,
      },
      tornaRate,
      frezeRate,
      otherOpRate,
    );
    const effectiveConfidence =
      missingForeignFx || bomCost?.missingCostOrFx ? "needs_review" : prof.confidence;
    const ins = await client.query(
      `insert into public.part_profitability_runs
         (part_id, cost_model_id, estimated_torna_cost, estimated_freze_cost, estimated_total_cost,
          estimated_revenue, estimated_margin, margin_rate, confidence, missing_operation_time)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (part_id, cost_model_id) do update
         set estimated_torna_cost = excluded.estimated_torna_cost,
             estimated_freze_cost = excluded.estimated_freze_cost,
             estimated_total_cost = excluded.estimated_total_cost,
             estimated_revenue = excluded.estimated_revenue,
             estimated_margin = excluded.estimated_margin,
             margin_rate = excluded.margin_rate,
             confidence = excluded.confidence,
             missing_operation_time = excluded.missing_operation_time
       where public.part_profitability_runs.estimated_torna_cost is distinct from excluded.estimated_torna_cost
          or public.part_profitability_runs.estimated_freze_cost is distinct from excluded.estimated_freze_cost
          or public.part_profitability_runs.estimated_total_cost is distinct from excluded.estimated_total_cost
          or public.part_profitability_runs.estimated_revenue is distinct from excluded.estimated_revenue
          or public.part_profitability_runs.estimated_margin is distinct from excluded.estimated_margin
          or public.part_profitability_runs.margin_rate is distinct from excluded.margin_rate
          or public.part_profitability_runs.confidence is distinct from excluded.confidence
          or public.part_profitability_runs.missing_operation_time is distinct from excluded.missing_operation_time`,
      [
        p.id, model.id, prof.estimatedTornaCost, prof.estimatedFrezeCost, prof.estimatedTotalCost,
        prof.estimatedRevenue, prof.estimatedMargin, prof.marginRate, effectiveConfidence, prof.missingOperationTime,
      ],
    );
    res.runsCreated += ins.rowCount ?? 0;
    if (effectiveConfidence === "needs_review") res.needsReview++;
  }
  return res;
}

export async function calculatePartProfitability(pool: Pool, costModelId?: string): Promise<ProfitabilityResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = await calculatePartProfitabilityWithClient(client, costModelId);
    await client.query("commit");
    return res;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export async function recalculateActivePartProfitability(
  pool: Pool,
  preferredCostModelId?: string | null,
): Promise<ProfitabilityResult> {
  const activeModels = await pool
    .query<{ cost_model_id: string }>(
      `select distinct cost_model_id from public.part_profitability_runs where cost_model_id is not null`,
    )
    .catch((err: unknown) => {
      if (isMissingSchemaError(err)) return { rows: [] as Array<{ cost_model_id: string }>, rowCount: 0 };
      throw err;
    });

  const modelIds = new Set<string>(activeModels.rows.map((r) => r.cost_model_id));
  if (preferredCostModelId) {
    modelIds.add(preferredCostModelId);
  }
  if (modelIds.size === 0) {
    return calculatePartProfitability(pool);
  }

  const total: ProfitabilityResult = { runsCreated: 0, needsReview: 0 };
  for (const id of modelIds) {
    const r = await calculatePartProfitability(pool, id);
    total.runsCreated += r.runsCreated;
    total.needsReview += r.needsReview;
  }
  return total;
}

/* ── 4b) map `tablo` → machine ROI + equipment cost (Phase 9C). Personal/family data
   is NEVER read; the personal_data_mixed review must be resolved first (human sign-off).
   ROI stays needs_review. ── */

export interface MachineRoiMapResult {
  purchaseCostsUpdated: number;
  perMachineSnapshots: number;
  aggregateSnapshot: boolean;
  excluded: Array<{ sheet: string; reason: string }>;
}

export async function mapMachineRoi(pool: Pool, workbookId: string, actorId: string): Promise<MachineRoiMapResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const sheets = await client.query(
      `select id, sheet_name from public.source_sheets where workbook_id=$1 and detected_type='machine_roi'`,
      [workbookId],
    );
    const res: MachineRoiMapResult = { purchaseCostsUpdated: 0, perMachineSnapshots: 0, aggregateSnapshot: false, excluded: [] };

    for (const sheet of sheets.rows) {
      const { map } = await sheetCellMap(client, sheet.id);
      const { roi } = extractMachineRoi(map);
      // eligibility: any open/rejected review (incl. personal_data_mixed) blocks until resolved
      const blocked = await client.query<{ n: number }>(
        `select count(*)::int n from public.mapping_reviews where sheet_id=$1 and status in ('open','rejected')`,
        [sheet.id],
      );
      if ((blocked.rows[0]?.n ?? 0) > 0) {
        res.excluded.push({ sheet: sheet.sheet_name, reason: "açık/ret inceleme (kişisel-veri onayı dâhil)" });
        continue;
      }

      const year = roi.year ?? new Date().getFullYear();
      for (const m of roi.machines) {
        const key = normalizeTr(m.name); // machine names are ASCII (awea/arion/sister/doosan)
        // update the matching seeded machine's purchase cost (never create silently)
        if (m.purchaseCost != null) {
          const u = await client.query(
            `update public.machine_assets set purchase_cost=$2 where lower(name)=$1`,
            [key, m.purchaseCost],
          );
          res.purchaseCostsUpdated += u.rowCount ?? 0;
        }
        // per-machine ROI snapshot (revenue = per-machine value); needs_review
        const mid = (await client.query<{ id: string }>(
          `select id from public.machine_assets where lower(name)=$1 limit 1`, [key],
        )).rows[0]?.id ?? null;
        if (mid) {
          const ins = await client.query(
            `insert into public.machine_roi_snapshots
               (machine_asset_id, snapshot_year, revenue, cost, remaining, tax, net_after_tax, confidence,
                source_workbook_id, source_sheet_id, notes)
             values ($1,$2,$3,null,$3,null,$3,'needs_review',$4,$5,$6)
             on conflict (machine_asset_id, snapshot_year) do nothing`,
            [mid, year, m.value, workbookId, sheet.id,
             `kullanım %${m.utilization ?? "?"} · alım maliyeti ${m.purchaseCost ?? "?"} · tablo (kişisel/şirket karışık, insan onayı gerekli)`],
          );
          res.perMachineSnapshots += ins.rowCount ?? 0;
        }
      }

      // aggregate P&L snapshot (machine_asset_id null): 2025 kazanç/maliyet/vergi/net
      if (roi.revenue != null || roi.netAfterTax != null) {
        const agg = await client.query(
          `insert into public.machine_roi_snapshots
             (machine_asset_id, snapshot_year, revenue, cost, remaining, tax, net_after_tax, confidence,
              source_workbook_id, source_sheet_id, notes)
           select null,$1,$2,$3,$4,$5,$6,'needs_review',$7,$8,$9
           where not exists (select 1 from public.machine_roi_snapshots
             where machine_asset_id is null and snapshot_year=$1 and source_sheet_id=$8)`,
          [year, roi.revenue, roi.cost, roi.remaining, roi.tax, roi.netAfterTax, workbookId, sheet.id,
           `${year} toplam P&L (tüm makineler) · tablo sekmesi kişisel/şirket karışık — insan onayı gerekli`],
        );
        if ((agg.rowCount ?? 0) > 0) res.aggregateSnapshot = true;
      }
      await audit(client, {
        actor: actorId, action: "map_machine_roi", entityTable: "machine_roi_snapshots", entityId: sheet.id,
        after: { sheet: sheet.sheet_name, machines: roi.machines.length, year, net: roi.netAfterTax },
      });
    }
    await client.query("commit");
    return res;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/* ── 4c) Phase 9D: machine-minute utilization + finance-cost allocation.
   ANALYTICS ONLY: allocates capacity demand and loan finance cost pressure without
   mutating the source finance/cashflow/production facts. ── */

type OperationType = "torna" | "freze" | "total";

function utilizationFields(demand: number | null, available: number | null) {
  if (demand == null || available == null || available <= 0) {
    return { utilization: null, idle: null, over: null };
  }
  const gap = available - demand;
  return {
    utilization: demand / available,
    idle: gap > 0 ? gap : 0,
    over: gap < 0 ? Math.abs(gap) : 0,
  };
}

export interface MachineMinuteAllocationResult {
  created: number;
  skipped: number;
  excluded: Array<{ capacityModelId: string; reason: string }>;
}

export async function mapMachineMinuteAllocations(pool: Pool, workbookId: string, actorId: string): Promise<MachineMinuteAllocationResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const caps = await client.query<{
      id: string;
      source_sheet_id: string | null;
      monthly_minutes: number | null;
      efficiency: number | null;
    }>(
      `select id, source_sheet_id, monthly_minutes, efficiency_rate as efficiency
       from public.capacity_models
       where source_workbook_id=$1
       order by created_at`,
      [workbookId],
    );
    const res: MachineMinuteAllocationResult = { created: 0, skipped: 0, excluded: [] };

    const machineCounts = await client.query<{ machine_type: OperationType; n: number }>(
      `select machine_type, count(*)::int as n
       from public.machine_assets
       where machine_type in ('torna','freze')
       group by machine_type`,
    );
    // count(*)::int — int4 arrives as a JS number already, so no decimal decode is needed
    // here (and none is wanted: a machine count is a count, not a measurement).
    const countFor = (op: "torna" | "freze") =>
      Number(machineCounts.rows.find((x) => x.machine_type === op)?.n ?? 0);

    for (const cap of caps.rows) {
      if (!cap.source_sheet_id) {
        res.excluded.push({ capacityModelId: cap.id, reason: "kaynak kapasite sekmesi yok" });
        continue;
      }
      const demandRaw = (await client.query<{
        torna: string;
        freze: string;
      }>(
        `select
           coalesce(sum(coalesce(quantity,0) * coalesce(torna_minutes,0)),0) as torna,
           coalesce(sum(coalesce(quantity,0) * coalesce(freze_minutes,0)),0) as freze
         from public.production_parts
         where source_sheet_id=$1`,
        [cap.source_sheet_id],
      )).rows[0];
      // Minute demand is summed exactly by Postgres (quantity × per-unit minutes over every
      // part); rateOrNull keeps the fractional minutes that money scale would round away.
      const demandRow = { torna: rateOrNull(demandRaw.torna) ?? 0, freze: rateOrNull(demandRaw.freze) ?? 0 };
      const monthlyMinutes = rateOrNull(cap.monthly_minutes);
      const efficiency = rateOrNull(cap.efficiency);

      const baseAnnualPerMachine =
        monthlyMinutes != null && efficiency != null
          ? mul(mul(monthlyMinutes, 12), efficiency).toNumber()
          : null;
      const tornaCount = countFor("torna");
      const frezeCount = countFor("freze");
      const rows: Array<{ op: OperationType; machineCount: number; demand: number; available: number | null }> = [
        {
          op: "torna",
          machineCount: tornaCount,
          demand: demandRow.torna,
          available: baseAnnualPerMachine != null ? baseAnnualPerMachine * tornaCount : null,
        },
        {
          op: "freze",
          machineCount: frezeCount,
          demand: demandRow.freze,
          available: baseAnnualPerMachine != null ? baseAnnualPerMachine * frezeCount : null,
        },
      ];
      rows.push({
        op: "total",
        machineCount: tornaCount + frezeCount,
        demand: rows[0].demand + rows[1].demand,
        available: rows.every((r) => r.available != null) ? (rows[0].available ?? 0) + (rows[1].available ?? 0) : null,
      });

      for (const row of rows) {
        const m = utilizationFields(row.demand, row.available);
        const ins = await client.query(
          `insert into public.machine_minute_allocations
             (capacity_model_id, operation_type, machine_count, demand_minutes, available_minutes,
              utilization_rate, idle_minutes, over_capacity_minutes,
              source_workbook_id, source_sheet_id, notes)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           on conflict (capacity_model_id, operation_type) do update
             set machine_count = excluded.machine_count,
                 demand_minutes = excluded.demand_minutes,
                 available_minutes = excluded.available_minutes,
                 utilization_rate = excluded.utilization_rate,
                 idle_minutes = excluded.idle_minutes,
                 over_capacity_minutes = excluded.over_capacity_minutes
           where public.machine_minute_allocations.machine_count is distinct from excluded.machine_count
              or public.machine_minute_allocations.demand_minutes is distinct from excluded.demand_minutes
              or public.machine_minute_allocations.available_minutes is distinct from excluded.available_minutes
              or public.machine_minute_allocations.utilization_rate is distinct from excluded.utilization_rate
              or public.machine_minute_allocations.idle_minutes is distinct from excluded.idle_minutes
              or public.machine_minute_allocations.over_capacity_minutes is distinct from excluded.over_capacity_minutes`,
          [
            cap.id, row.op, row.machineCount, row.demand, row.available,
            m.utilization, m.idle, m.over, workbookId, cap.source_sheet_id,
            "analitik: kapasite aylık dakikası × 12 × verim × makine sayısı",
          ],
        );
        if ((ins.rowCount ?? 0) > 0) res.created++;
        else res.skipped++;
      }
      await audit(client, {
        actor: actorId, action: "map_machine_minutes", entityTable: "machine_minute_allocations", entityId: cap.id,
        after: { capacity_model_id: cap.id, torna: demandRow.torna, freze: demandRow.freze },
      });
    }
    await client.query("commit");
    return res;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

export interface FinanceCostAllocationResult {
  created: number;
  skipped: number;
  excluded: Array<{ loanId: string | null; reason: string }>;
}

export interface FinanceCostAllocationOptions {
  evaluationYear?: number;
  excludeOutOfPeriod?: boolean;
  fallbackToActiveCapacity?: boolean;
}

export interface AllocatedOperationFinanceRow {
  operationType: OperationType;
  machineCount: number | null;
  demandMinutes: number | null;
  allocationRatio: number | null;
  totalFinanceCostTry: number;
  allocatedFinanceCostTry: number | null;
  financeCostPerMinuteTry: number | null;
  financeCostPerMachineTry: number | null;
}

/**
 * Pure decimal + Hamilton largest-remainder kuruş allocator across shop-floor operations.
 * Guarantees zero binary float drift and exact kuruş conservation:
 * whenever `SUM(non-total demand_minutes) === total.demand_minutes`,
 * `SUM(non-total allocated_finance_cost) === total.allocated_finance_cost === totalFinanceCostTry`.
 */
export function allocateFinanceCostAcrossOperations(
  financeCostTry: number,
  rows: ReadonlyArray<{
    operation_type: OperationType;
    machine_count: number | null;
    demand_minutes: number | string | null;
  }>,
): AllocatedOperationFinanceRow[] {
  const cleanCostTry = money(financeCostTry);
  const demands = rows.map((r) => rateOrNull(r.demand_minutes));
  const totalIdx = rows.findIndex((r) => r.operation_type === "total");
  const nonTotalDemands = rows
    .map((r, i) => (r.operation_type === "total" ? null : demands[i]))
    .filter((d): d is number => d != null);
  const nonTotalSumDec = sumDecimal(nonTotalDemands);
  const totalDemand =
    totalIdx >= 0 && demands[totalIdx] != null
      ? demands[totalIdx]
      : nonTotalDemands.length > 0
        ? rate(nonTotalSumDec.toString())
        : null;

  if (totalDemand == null || totalDemand <= 0) {
    return rows.map((row, index) => ({
      operationType: row.operation_type,
      machineCount: row.machine_count,
      demandMinutes: demands[index],
      allocationRatio: null,
      totalFinanceCostTry: cleanCostTry,
      allocatedFinanceCostTry: null,
      financeCostPerMinuteTry: null,
      financeCostPerMachineTry: null,
    }));
  }

  const totalKurus = Number(decimal(cleanCostTry).times(100).round(0).toFixed(0));
  const totalDemandDec = decimal(totalDemand);

  interface BucketCandidate {
    key: string;
    rowIndex: number; // -1 for unlisted `other_operation_minutes`
    demandDec: ReturnType<typeof decimal>;
    floorKurus: number;
    fracDec: ReturnType<typeof decimal>;
    priority: number;
  }

  const buckets: BucketCandidate[] = [];
  for (const [idx, row] of rows.entries()) {
    if (row.operation_type === "total") continue;
    const dVal = demands[idx] ?? 0;
    const demandDec = dVal > 0 ? decimal(dVal) : decimal(0);
    const exactKurusDec = decimal(totalKurus).times(demandDec).div(totalDemandDec);
    const floorDec = exactKurusDec.round(0, 0); // roundDown for non-negative
    buckets.push({
      key: row.operation_type,
      rowIndex: idx,
      demandDec,
      floorKurus: Number(floorDec.toFixed(0)),
      fracDec: exactKurusDec.minus(floorDec),
      priority: row.operation_type === "torna" ? 1 : row.operation_type === "freze" ? 2 : 3,
    });
  }

  const unlistedDemandDec = totalDemandDec.minus(nonTotalSumDec);
  if (unlistedDemandDec.gt(0)) {
    const exactKurusDec = decimal(totalKurus).times(unlistedDemandDec).div(totalDemandDec);
    const floorDec = exactKurusDec.round(0, 0);
    buckets.push({
      key: "_other",
      rowIndex: -1,
      demandDec: unlistedDemandDec,
      floorKurus: Number(floorDec.toFixed(0)),
      fracDec: exactKurusDec.minus(floorDec),
      priority: 99,
    });
  }

  const floorSum = buckets.reduce((acc, b) => acc + b.floorKurus, 0);
  let remainderKurus = Math.max(0, totalKurus - floorSum);
  const sortedForRemainder = [...buckets]
    .filter((b) => b.demandDec.gt(0))
    .sort((a, b) => {
      if (!b.fracDec.eq(a.fracDec)) return b.fracDec.gt(a.fracDec) ? 1 : -1;
      if (!b.demandDec.eq(a.demandDec)) return b.demandDec.gt(a.demandDec) ? 1 : -1;
      return a.priority - b.priority;
    });

  const bonusByRowIndex = new Map<number, number>();
  for (let i = 0; i < sortedForRemainder.length && remainderKurus > 0; i++) {
    const target = sortedForRemainder[i]!;
    if (target.rowIndex >= 0) {
      bonusByRowIndex.set(target.rowIndex, (bonusByRowIndex.get(target.rowIndex) ?? 0) + 1);
    }
    remainderKurus -= 1;
  }

  const floorByRowIndex = new Map<number, number>();
  for (const b of buckets) {
    if (b.rowIndex >= 0) {
      floorByRowIndex.set(b.rowIndex, b.floorKurus + (bonusByRowIndex.get(b.rowIndex) ?? 0));
    }
  }

  return rows.map((row, index) => {
    const demand = demands[index];
    const isTotal = row.operation_type === "total";
    const ratioDec = isTotal
      ? decimal(1)
      : demand != null
        ? divOrNull(demand, totalDemand)
        : null;
    const allocationRatio = ratioDec == null ? null : Number(ratioDec.round(6).toFixed(6));

    const allocatedKurus = isTotal ? totalKurus : (floorByRowIndex.get(index) ?? 0);
    const allocatedFinanceCostTry =
      isTotal || demand != null ? money(decimal(allocatedKurus).div(100).toString()) : null;

    const perMinuteDec =
      allocatedFinanceCostTry != null && demand != null && demand > 0
        ? divOrNull(allocatedFinanceCostTry, demand)
        : null;
    const financeCostPerMinuteTry =
      perMinuteDec == null ? null : Number(perMinuteDec.round(6).toFixed(6));

    const perMachineDec =
      allocatedFinanceCostTry != null && row.machine_count != null && row.machine_count > 0
        ? divOrNull(allocatedFinanceCostTry, row.machine_count)
        : null;
    const financeCostPerMachineTry =
      perMachineDec == null ? null : money(perMachineDec.toString());

    return {
      operationType: row.operation_type,
      machineCount: row.machine_count,
      demandMinutes: demand,
      allocationRatio,
      totalFinanceCostTry: cleanCostTry,
      allocatedFinanceCostTry,
      financeCostPerMinuteTry,
      financeCostPerMachineTry,
    };
  });
}

async function loadFinanceAllocationSpotRatesToTry(
  client: PoolClient | Pool,
): Promise<SpotRateMap> {
  const spotRates = await loadLatestSpotRatesToTry(client);
  try {
    const reg = await client.query<{ reg: string | null }>(
      `select to_regclass('public.fx_rates')::text as reg`,
    );
    if (!reg.rows[0]?.reg) return spotRates;

    const colsRes = await client.query<{ column_name: string }>(
      `select column_name
         from information_schema.columns
        where table_schema = 'public' and table_name = 'fx_rates'`,
    );
    const colSet = new Set(colsRes.rows.map((r) => r.column_name));
    const baseCol = colSet.has("base_currency")
      ? "base_currency"
      : colSet.has("currency")
        ? "currency"
        : null;
    if (!baseCol || !colSet.has("rate")) return spotRates;

    const quoteFilter = colSet.has("quote_currency") ? `and quote_currency = 'TRY'` : "";
    const dateExpr = colSet.has("rate_date")
      ? `to_char(rate_date, 'YYYY-MM-DD')`
      : colSet.has("as_of_date")
        ? `to_char(as_of_date, 'YYYY-MM-DD')`
        : `null::text`;
    const orderExpr = colSet.has("rate_date")
      ? `rate_date desc nulls last`
      : colSet.has("created_at")
        ? `created_at desc nulls last`
        : `1`;

    const fb = await client.query<{
      base_currency: string;
      rate: string;
      rate_date: string | null;
    }>(
      `select distinct on (${baseCol})
              ${baseCol}::text as base_currency,
              rate::text as rate,
              ${dateExpr} as rate_date
         from public.fx_rates
        where rate > 0 ${quoteFilter}
        order by ${baseCol}, ${orderExpr}`,
    );
    for (const row of fb.rows) {
      const ccy = normalizeCurrency(row.base_currency);
      if (spotRates[ccy] && spotRates[ccy].rate > 0) continue;
      const parsedRate = rateOrNull(row.rate);
      if (parsedRate != null && parsedRate > 0) {
        spotRates[ccy] = {
          currency: ccy,
          rate: parsedRate,
          rateDate: row.rate_date ?? null,
        };
      }
    }
  } catch (err: unknown) {
    if (!isMissingSchemaError(err)) throw err;
  }
  return spotRates;
}

function addMonthsToIsoYearMonth(isoDate: string, addMonths: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month0 = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (month0 < 0 || month0 > 11 || addMonths <= 0) return isoDate;
  const targetIdx = year * 12 + month0 + (addMonths - 1);
  const endYear = Math.floor(targetIdx / 12);
  const endMonth1 = (targetIdx % 12) + 1;
  const maxDay = new Date(Date.UTC(endYear, endMonth1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  return `${String(endYear).padStart(4, "0")}-${String(endMonth1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

export function resolveLoanPeriodStatus(
  params: {
    status?: string | null;
    firstPaymentDate?: string | null;
    termMonths?: number | null;
    minDueDate?: string | null;
    maxDueDate?: string | null;
  },
  evaluationYear: number,
): { outOfPeriod: boolean; reason: string | null; activeStart: string | null; activeEnd: string | null } {
  const status = String(params.status ?? "active").trim().toLowerCase();
  const activeStart = params.minDueDate ?? params.firstPaymentDate ?? null;
  const derivedEnd =
    params.maxDueDate ??
    (params.firstPaymentDate && params.termMonths && params.termMonths > 0
      ? addMonthsToIsoYearMonth(params.firstPaymentDate, params.termMonths)
      : params.firstPaymentDate ?? null);

  if (status === "closed" || status === "cancelled") {
    return {
      outOfPeriod: true,
      reason: `Kredi durumu '${status}' (aktif dönem dışı)`,
      activeStart,
      activeEnd: derivedEnd,
    };
  }

  const yearStart = `${String(evaluationYear).padStart(4, "0")}-01-01`;
  const yearEnd = `${String(evaluationYear).padStart(4, "0")}-12-31`;

  if (activeStart && activeStart > yearEnd) {
    return {
      outOfPeriod: true,
      reason: `İlk vade (${activeStart}) ${evaluationYear} dönemi sonrasında`,
      activeStart,
      activeEnd: derivedEnd,
    };
  }
  if (derivedEnd && derivedEnd < yearStart) {
    return {
      outOfPeriod: true,
      reason: `Son vade (${derivedEnd}) ${evaluationYear} dönemi öncesinde tamamlanmış`,
      activeStart,
      activeEnd: derivedEnd,
    };
  }

  return {
    outOfPeriod: false,
    reason: null,
    activeStart,
    activeEnd: derivedEnd,
  };
}

export function resolveMachineOutOfPeriod(params: {
  purchaseDate?: string | null;
  usefulLifeMonths?: number | null;
  snapshotYear?: number | null;
  targetEvaluationYear: number;
}): {
  outOfPeriod: boolean;
  intrinsicPeriodError: boolean;
  reason: string | null;
} {
  const evalYear = params.snapshotYear ?? params.targetEvaluationYear;
  if (params.purchaseDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(params.purchaseDate.trim());
    if (m) {
      const pYear = Number(m[1]);
      const pMonth = Number(m[2]);
      if (pYear > evalYear) {
        return {
          outOfPeriod: true,
          intrinsicPeriodError: true,
          reason: `Alış tarihi (${params.purchaseDate}) ${evalYear} değerlendirme yılı sonrasında`,
        };
      }
      if (params.usefulLifeMonths != null && params.usefulLifeMonths > 0 && pMonth >= 1 && pMonth <= 12) {
        const endMonthIdx = pYear * 12 + (pMonth - 1) + params.usefulLifeMonths;
        const evalStartIdx = evalYear * 12;
        if (endMonthIdx <= evalStartIdx) {
          const endYear = Math.floor((endMonthIdx - 1) / 12);
          const endMonth = ((endMonthIdx - 1) % 12) + 1;
          return {
            outOfPeriod: true,
            intrinsicPeriodError: true,
            reason: `Faydalı ömür (${params.usefulLifeMonths} ay) ${String(endYear)}-${String(endMonth).padStart(2, "0")} itibarıyla ${evalYear} öncesinde dolmuş`,
          };
        }
      }
    }
  }

  if (params.snapshotYear != null && params.snapshotYear !== params.targetEvaluationYear) {
    return {
      outOfPeriod: true,
      intrinsicPeriodError: false,
      reason: `Snapshot yılı (${params.snapshotYear}) cari değerlendirme döneminden (${params.targetEvaluationYear}) farklı`,
    };
  }

  return { outOfPeriod: false, intrinsicPeriodError: false, reason: null };
}

export async function mapFinanceCostAllocations(
  pool: Pool,
  workbookId: string,
  actorId: string,
  options?: FinanceCostAllocationOptions,
): Promise<FinanceCostAllocationResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const evalYear = options?.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
    const loans = await client.query<{
      id: string;
      name: string;
      currency: string | null;
      status: string | null;
      total_finance_cost: string | null;
      first_payment_date: string | null;
      term_months: number | null;
      source_sheet_id: string | null;
      inst_count: number;
      missing_interest_count: number;
      derived_finance_cost: string | null;
      min_due_date: string | null;
      max_due_date: string | null;
    }>(
      `select l.id::text as id,
              l.name,
              coalesce(l.currency, 'TRY') as currency,
              l.status,
              l.total_finance_cost::text as total_finance_cost,
              to_char(l.first_payment_date, 'YYYY-MM-DD') as first_payment_date,
              l.term_months,
              l.source_sheet_id::text as source_sheet_id,
              coalesce(inst.inst_count, 0)::int as inst_count,
              coalesce(inst.missing_interest_count, 0)::int as missing_interest_count,
              inst.derived_finance_cost::text as derived_finance_cost,
              inst.min_due_date,
              inst.max_due_date
         from public.loans l
         left join lateral (
           select count(*)::int as inst_count,
                  count(*) filter (where li.interest_component is null)::int as missing_interest_count,
                  sum(li.interest_component + coalesce(li.tax_component, 0)) as derived_finance_cost,
                  to_char(min(li.due_date), 'YYYY-MM-DD') as min_due_date,
                  to_char(max(li.due_date), 'YYYY-MM-DD') as max_due_date
             from public.loan_installments li
            where li.loan_id = l.id
              and coalesce(li.status, 'planned') <> 'cancelled'
         ) inst on true
        where l.source_workbook_id = $1
           or exists (
             select 1
               from public.import_rows ir
              where ir.workbook_id = $1
                and ir.mapped_entity_table = 'loans'
                and ir.mapped_entity_id = l.id
           )
        order by l.created_at`,
      [workbookId],
    );

    let caps = await client.query<{ id: string }>(
      `select id::text as id from public.capacity_models where source_workbook_id = $1 order by created_at`,
      [workbookId],
    );
    if (caps.rowCount === 0) {
      const v2WorkbookRes = await client.query<{ is_v2: boolean }>(
        `select exists (
           select 1 from public.source_sheets
            where workbook_id = $1 and detected_type = 'standard_import_v2'
         ) as is_v2`,
        [workbookId],
      );
      if (options?.fallbackToActiveCapacity || v2WorkbookRes.rows[0]?.is_v2) {
        caps = await client.query<{ id: string }>(
          `select id::text as id
             from public.capacity_models
            where source_sheet_id is null
            order by case when coalesce(scenario_type, 'normal') = 'normal' then 0 else 1 end,
                     created_at asc`,
        );
      }
    }

    const res: FinanceCostAllocationResult = { created: 0, skipped: 0, excluded: [] };
    if (caps.rowCount === 0) {
      for (const loan of loans.rows) res.excluded.push({ loanId: loan.id, reason: "kapasite modeli yok" });
      await client.query("commit");
      return res;
    }

    const hasForeignLoan = loans.rows.some((l) => normalizeCurrency(l.currency) !== "TRY");
    const spotRates: SpotRateMap = hasForeignLoan
      ? await loadFinanceAllocationSpotRatesToTry(client)
      : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

    for (const loan of loans.rows) {
      const loanStatus = String(loan.status ?? "active").trim().toLowerCase();
      if (loanStatus === "closed" || loanStatus === "cancelled") {
        await client.query(`delete from public.finance_cost_allocations where loan_id = $1`, [loan.id]);
        res.excluded.push({ loanId: loan.id, reason: `dönem dışı (${loanStatus})` });
        continue;
      }

      const periodInfo = resolveLoanPeriodStatus(
        {
          status: loan.status,
          firstPaymentDate: loan.first_payment_date,
          termMonths: loan.term_months,
          minDueDate: loan.min_due_date,
          maxDueDate: loan.max_due_date,
        },
        evalYear,
      );
      if (options?.excludeOutOfPeriod && periodInfo.outOfPeriod) {
        await client.query(`delete from public.finance_cost_allocations where loan_id = $1`, [loan.id]);
        res.excluded.push({
          loanId: loan.id,
          reason: `dönem dışı: ${periodInfo.reason ?? evalYear}`,
        });
        continue;
      }

      const explicitCost = moneyOrNull(loan.total_finance_cost);
      const derivedInstallmentCost =
        explicitCost == null && loan.inst_count > 0 && loan.missing_interest_count === 0
          ? moneyOrNull(loan.derived_finance_cost)
          : null;
      const nativeFinanceCost = explicitCost ?? derivedInstallmentCost;
      const costBasisSource = explicitCost != null ? "loan_total" : "installment_schedule";

      if (nativeFinanceCost == null) {
        await client.query(`delete from public.finance_cost_allocations where loan_id = $1`, [loan.id]);
        res.excluded.push({ loanId: loan.id, reason: "finansman maliyeti eksik (boş ≠ sıfır)" });
        continue;
      }

      const loanCurrency = normalizeCurrency(loan.currency);
      const conv = convertAmountToTry(nativeFinanceCost, loanCurrency, spotRates);
      if (conv.missingFxRate || conv.amountTry == null) {
        // DEC-F04-02 #7: NEVER allocate unrated foreign-currency finance cost 1:1 into TRY!
        const staleDel = await client.query(
          `delete from public.finance_cost_allocations where loan_id = $1`,
          [loan.id],
        );
        if ((staleDel.rowCount ?? 0) > 0) {
          await audit(client, {
            actor: actorId,
            action: "cleanup_unrated_foreign_finance_allocation",
            entityTable: "finance_cost_allocations",
            entityId: loan.id,
            after: {
              loan: loan.name,
              currency: loanCurrency,
              native_finance_cost: nativeFinanceCost,
              removed_stale_rows: staleDel.rowCount,
            },
          });
        }
        res.excluded.push({ loanId: loan.id, reason: `kur eksik: ${loanCurrency}` });
        continue;
      }

      const financeCostTry = conv.amountTry;
      const fxNoteSegment =
        loanCurrency === "TRY"
          ? `${formatMoney(financeCostTry)} TRY`
          : `${formatMoney(nativeFinanceCost)} ${loanCurrency} @ ${formatMoney(conv.fxRateUsed ?? 0, 4)} TRY/${loanCurrency}${conv.rateDate ? ` · ${conv.rateDate}` : ""} = ${formatMoney(financeCostTry)} TRY`;
      const sourceSegment =
        costBasisSource === "installment_schedule"
          ? "taksit faiz+vergi toplamı"
          : "kredi toplam finansman maliyeti";
      const periodSegment = periodInfo.outOfPeriod && periodInfo.reason
        ? ` · dönem dışı: ${periodInfo.reason}`
        : "";
      const allocationNotes = `analitik tahsis: ${sourceSegment} (${fxNoteSegment}) × operasyon talep dakika payı${periodSegment}`;

      for (const cap of caps.rows) {
        const minutes = await client.query<{
          operation_type: OperationType;
          machine_count: number | null;
          demand_minutes: string | null;
        }>(
          `select operation_type, machine_count::int as machine_count, demand_minutes::text as demand_minutes
           from public.machine_minute_allocations
           where capacity_model_id = $1
           order by case operation_type when 'torna' then 1 when 'freze' then 2 else 3 end`,
          [cap.id],
        );
        if (minutes.rowCount === 0) {
          res.excluded.push({ loanId: loan.id, reason: "makine-dakika tahsisi yok" });
          continue;
        }

        const allocatedRows = allocateFinanceCostAcrossOperations(financeCostTry, minutes.rows);
        let changedRowsForCap = 0;

        for (const allocRow of allocatedRows) {
          const ins = await client.query(
            `insert into public.finance_cost_allocations
               (loan_id, capacity_model_id, operation_type, allocation_basis,
                machine_count, demand_minutes, allocation_ratio, total_finance_cost,
                allocated_finance_cost, finance_cost_per_minute, finance_cost_per_machine,
                source_workbook_id, source_sheet_id, notes)
             values ($1,$2,$3,'demand_minutes',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             on conflict (loan_id, capacity_model_id, operation_type, allocation_basis) do update
               set machine_count = excluded.machine_count,
                   demand_minutes = excluded.demand_minutes,
                   allocation_ratio = excluded.allocation_ratio,
                   total_finance_cost = excluded.total_finance_cost,
                   allocated_finance_cost = excluded.allocated_finance_cost,
                   finance_cost_per_minute = excluded.finance_cost_per_minute,
                   finance_cost_per_machine = excluded.finance_cost_per_machine,
                   source_workbook_id = coalesce(excluded.source_workbook_id, public.finance_cost_allocations.source_workbook_id),
                   source_sheet_id = coalesce(excluded.source_sheet_id, public.finance_cost_allocations.source_sheet_id),
                   notes = excluded.notes
             where public.finance_cost_allocations.machine_count is distinct from excluded.machine_count
                or public.finance_cost_allocations.demand_minutes is distinct from excluded.demand_minutes
                or public.finance_cost_allocations.allocation_ratio is distinct from excluded.allocation_ratio
                or public.finance_cost_allocations.total_finance_cost is distinct from excluded.total_finance_cost
                or public.finance_cost_allocations.allocated_finance_cost is distinct from excluded.allocated_finance_cost
                or public.finance_cost_allocations.finance_cost_per_minute is distinct from excluded.finance_cost_per_minute
                or public.finance_cost_allocations.finance_cost_per_machine is distinct from excluded.finance_cost_per_machine
                or public.finance_cost_allocations.notes is distinct from excluded.notes`,
            [
              loan.id,
              cap.id,
              allocRow.operationType,
              allocRow.machineCount,
              allocRow.demandMinutes,
              allocRow.allocationRatio,
              allocRow.totalFinanceCostTry,
              allocRow.allocatedFinanceCostTry,
              allocRow.financeCostPerMinuteTry,
              allocRow.financeCostPerMachineTry,
              workbookId,
              loan.source_sheet_id,
              allocationNotes,
            ],
          );
          if ((ins.rowCount ?? 0) > 0) {
            res.created++;
            changedRowsForCap++;
          } else {
            res.skipped++;
          }
        }

        if (changedRowsForCap > 0) {
          await audit(client, {
            actor: actorId,
            action: "map_finance_cost_allocation",
            entityTable: "finance_cost_allocations",
            entityId: loan.id,
            after: {
              loan: loan.name,
              currency: loanCurrency,
              native_finance_cost: nativeFinanceCost,
              fx_rate_used: conv.fxRateUsed,
              total_finance_cost_try: financeCostTry,
              cost_basis_source: costBasisSource,
              capacity_model_id: cap.id,
              changed_rows: changedRowsForCap,
              out_of_period: periodInfo.outOfPeriod,
            },
          });
        }
      }
    }
    await client.query("commit");
    return res;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/* ── loaders for UI ── */

// isStaleRate is selected and returned below (cm.is_stale_rate) but was missing from this
// declared shape, so callers could not read the flag the schema keeps precisely so a
// 2023-derived rate is never presented as a current one. Type-only correction: the query,
// the mapping and the returned values are unchanged.
export async function loadCapacityModels(pool: Pool | PoolClient): Promise<Array<CapacityCandidate & { id: string; name: string; scenarioType: string; monthlyMinutes: number | null; isStaleRate: boolean | null; sheetId: string | null; workbookId: string | null; partCount: number; missingPartCount: number }>> {
  const r = await pool.query(`
    select cm.id, cm.name, coalesce(cm.scenario_type, 'normal') as scenario_type,
           cm.efficiency_rate as efficiency,
           cm.freze_rate_tl_per_min as freze, cm.torna_rate_tl_per_min as torna,
           cm.rate_year, cm.is_stale_rate, cm.monthly_minutes,
           cm.theoretical_monthly_revenue as theo_month, cm.theoretical_total_revenue as theo_total,
           cm.work_days_per_month as work_days,
           cm.source_sheet_id, cm.source_workbook_id,
           (select count(*)::int from public.production_parts p
             where (cm.source_sheet_id is null and not exists (
                      select 1 from public.source_sheets ss
                       where ss.id = p.source_sheet_id and ss.detected_type = 'capacity'))
                or p.source_sheet_id = cm.source_sheet_id) as part_count,
           (select count(*)::int from public.production_parts p
             where ((cm.source_sheet_id is null and not exists (
                      select 1 from public.source_sheets ss
                       where ss.id = p.source_sheet_id and ss.detected_type = 'capacity'))
                    or p.source_sheet_id = cm.source_sheet_id)
               and p.torna_minutes is null
               and p.freze_minutes is null
               and p.other_operation_minutes is null) as missing_part_count
    from public.capacity_models cm order by cm.created_at`).catch(async (err: unknown) => {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42703") {
      return pool.query(`
        select cm.id, cm.name, coalesce(cm.scenario_type, 'normal') as scenario_type,
               cm.efficiency_rate as efficiency,
               cm.freze_rate_tl_per_min as freze, cm.torna_rate_tl_per_min as torna,
               cm.rate_year, cm.is_stale_rate, cm.monthly_minutes,
               cm.theoretical_monthly_revenue as theo_month, cm.theoretical_total_revenue as theo_total,
               cm.work_days_per_month as work_days,
               cm.source_sheet_id, cm.source_workbook_id,
               (select count(*)::int from public.production_parts p where cm.source_sheet_id is null or p.source_sheet_id=cm.source_sheet_id) as part_count,
               (select count(*)::int from public.production_parts p where (cm.source_sheet_id is null or p.source_sheet_id=cm.source_sheet_id) and p.torna_minutes is null and p.freze_minutes is null) as missing_part_count
        from public.capacity_models cm order by cm.created_at`);
    }
    if (isMissingSchemaError(err)) return { rows: [], rowCount: 0 };
    throw err;
  });
  return r.rows.map((x) => ({
    // Rates, minutes and work-days keep RATE precision; the two theoretical revenues are TL.
    id: x.id, name: x.name, scenarioType: String(x.scenario_type ?? "normal"), efficiency: rateOrNull(x.efficiency),
    frezeRateTLPerMin: rateOrNull(x.freze), tornaRateTLPerMin: rateOrNull(x.torna), rateYear: x.rate_year,
    theoreticalTotalRevenue: moneyOrNull(x.theo_total), theoreticalMonthlyRevenue: moneyOrNull(x.theo_month),
    minutesPerHour: null, workDaysPerMonth: rateOrNull(x.work_days), hoursPerDay: null, parts: [],
    isStaleRate: x.is_stale_rate, monthlyMinutes: rateOrNull(x.monthly_minutes),
    sheetId: x.source_sheet_id, workbookId: x.source_workbook_id,
    partCount: x.part_count, missingPartCount: x.missing_part_count,
  })) as never;
}

export async function loadCostModels(pool: Pool | PoolClient): Promise<Array<{
  id: string; name: string; scenario: string; monthlyCost: number | null; breakEven: number | null;
  effectiveMinutes: number | null; akonFreze: number | null; akonTorna: number | null;
  sheetId: string | null; workbookId: string | null;
}>> {
  const r = await pool.query(`
    select id, model_name as name, scenario_type as scenario,
           total_fixed_cost as monthly_cost, break_even_tl_per_min as break_even,
           effective_monthly_minutes as eff_min,
           akon_freze_tl_per_min as akon_freze, akon_torna_tl_per_min as akon_torna,
           source_sheet_id, source_workbook_id
    from public.cost_models order by scenario_type`).catch((err: unknown) => {
    if (isMissingSchemaError(err)) return { rows: [], rowCount: 0 };
    throw err;
  });
  return r.rows.map((x) => ({
    // breakEven / akon* are TL-per-minute, compared against each other by priceMargin() to
    // decide whether an operation is sold below cost — a threshold, so RATE precision matters.
    id: x.id, name: x.name, scenario: x.scenario,
    monthlyCost: moneyOrNull(x.monthly_cost), breakEven: rateOrNull(x.break_even),
    effectiveMinutes: rateOrNull(x.eff_min),
    akonFreze: rateOrNull(x.akon_freze), akonTorna: rateOrNull(x.akon_torna),
    sheetId: x.source_sheet_id, workbookId: x.source_workbook_id,
  }));
}

/** Fixed-cost + general/personnel breakdown lines for a cost model, grouped-friendly.
 *  Foreign-currency `cost_model_items` are converted to TRY via TCMB spot snapshots and
 *  never summed or displayed 1:1 as TRY when an FX rate is absent (`DEC-F04-04`). */
export async function loadCostBreakdown(pool: Pool | PoolClient, costModelId: string) {
  try {
    const r = await pool.query<{
      block: string;
      label: string;
      amount: string | null;
      currency: string | null;
      row_index: number | null;
    }>(
      `select block, label, amount, 'TRY'::text as currency, ir.row_index
       from public.cost_breakdown_lines cbl
       left join public.import_rows ir on ir.id = cbl.source_row_id
       where cbl.cost_model_id = $1
       union all
       select 'kalem'::text as block,
              case when cmi.description is not null and btrim(cmi.description) <> ''
                   then cmi.cost_category || ' — ' || cmi.description
                   else cmi.cost_category end as label,
              cmi.monthly_amount as amount,
              coalesce(cmi.currency, 'TRY') as currency,
              ir2.row_index
       from public.cost_model_items cmi
       left join public.import_rows ir2 on ir2.id = cmi.source_row_id
       where cmi.cost_model_id = $1
       order by 1, 5 nulls last`,
      [costModelId],
    );
    const hasForeign = r.rows.some((x) => normalizeCurrency(x.currency) !== "TRY");
    const spotRates = hasForeign
      ? await loadLatestSpotRatesToTry(pool)
      : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

    return r.rows.map((x) => {
      const ccy = normalizeCurrency(x.currency);
      if (ccy === "TRY") {
        return {
          block: x.block,
          label: x.label,
          amount: moneyOrNull(x.amount),
          row_index: x.row_index,
        };
      }
      const conv = convertAmountToTry(x.amount, ccy, spotRates);
      const nativeAmount = moneyOrNull(x.amount);
      if (conv.missingFxRate) {
        return {
          block: x.block,
          label: `${x.label} (${ccy} — TCMB kuru eksik, toplamdan hariç)`,
          amount: null,
          row_index: x.row_index,
          currency: ccy,
          nativeAmount,
          missingFxRate: true,
        };
      }
      return {
        block: x.block,
        label:
          x.amount != null
            ? `${x.label} (${formatMoney(x.amount)} ${ccy} @ ${conv.fxRateUsed})`
            : x.label,
        amount: conv.amountTry,
        row_index: x.row_index,
        currency: ccy,
        nativeAmount,
        missingFxRate: false,
      };
    }) as Array<{
      block: string;
      label: string;
      amount: number | null;
      row_index: number | null;
      currency?: string;
      nativeAmount?: number | null;
      missingFxRate?: boolean;
    }>;
  } catch (err: unknown) {
    if (!isMissingSchemaError(err)) throw err;
    const fb = await pool.query(
      `select block, label, amount, ir.row_index from public.cost_breakdown_lines cbl left join public.import_rows ir on ir.id = cbl.source_row_id where cbl.cost_model_id = $1 order by 1, 4 nulls last`,
      [costModelId],
    ).catch((e2: unknown) => {
      if (isMissingSchemaError(e2)) return { rows: [], rowCount: 0 };
      throw e2;
    });
    return fb.rows.map((x) => ({ ...x, amount: moneyOrNull(x.amount) })) as Array<{
      block: string;
      label: string;
      amount: number | null;
      row_index: number | null;
      currency?: string;
      nativeAmount?: number | null;
      missingFxRate?: boolean;
    }>;
  }
}

export async function loadPartProfitability(
  pool: Pool | PoolClient,
  limit = 100,
  costModelId?: string | null,
) {
  try {
    const r = await pool
      .query(
        `with ranked as (
           select pp.id::text as part_id,
                  pp.part_code,
                  pp.part_name,
                  pp.quantity,
                  coalesce(pp.currency, 'TRY') as currency,
                  pp.unit_sale_price,
                  pp.other_operation_minutes,
                  pr.cost_model_id::text as cost_model_id,
                  cm.scenario_type,
                  pr.estimated_total_cost as cost,
                  pr.estimated_revenue as revenue,
                  pr.estimated_margin as margin,
                  pr.margin_rate,
                  pr.confidence,
                  pr.missing_operation_time,
                  pp.source_workbook_id,
                  pp.source_sheet_id,
                  ir.row_index,
                  row_number() over (
                    partition by coalesce(nullif(upper(btrim(pp.part_code)), ''), pp.id::text)
                    order by
                      case
                        when $2::uuid is not null and pr.cost_model_id = $2::uuid then 0
                        when cm.scenario_type = 'normal' then 1
                        else 2
                      end asc,
                      pr.created_at desc nulls last,
                      pp.created_at desc nulls last
                  ) as rn
             from public.part_profitability_runs pr
             join public.production_parts pp on pp.id = pr.part_id
             left join public.cost_models cm on cm.id = pr.cost_model_id
             left join public.import_rows ir on ir.id = pp.source_row_id
            where ($2::uuid is null or pr.cost_model_id = $2::uuid)
         )
         select part_id, part_code, part_name, quantity, currency, unit_sale_price,
                other_operation_minutes, cost_model_id, scenario_type,
                cost, revenue, margin, margin_rate, confidence, missing_operation_time,
                source_workbook_id, source_sheet_id, row_index
           from ranked
          where rn = 1
          order by margin asc nulls last
          limit $1`,
        [limit, costModelId ?? null],
      )
      .catch(async (err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === "42703") {
          return pool.query(
            `select distinct on (coalesce(nullif(upper(btrim(pp.part_code)), ''), pp.id::text))
                    pp.part_code, pp.part_name, pr.estimated_total_cost as cost,
                    pr.estimated_revenue as revenue, pr.estimated_margin as margin,
                    pr.margin_rate, pr.confidence, pr.missing_operation_time,
                    pp.source_workbook_id, pp.source_sheet_id, ir.row_index
               from public.part_profitability_runs pr
               join public.production_parts pp on pp.id = pr.part_id
               left join public.import_rows ir on ir.id = pp.source_row_id
              order by coalesce(nullif(upper(btrim(pp.part_code)), ''), pp.id::text), pr.created_at desc
              limit $1`,
            [limit],
          );
        }
        throw err;
      });
    return r.rows.map((x) => ({
      ...x,
      part_id: x.part_id ?? null,
      quantity: x.quantity == null ? null : Number(x.quantity),
      currency: x.currency ? normalizeCurrency(x.currency) : "TRY",
      unit_sale_price: moneyOrNull(x.unit_sale_price ?? null),
      other_operation_minutes: rateOrNull(x.other_operation_minutes ?? null),
      cost: moneyOrNull(x.cost),
      revenue: moneyOrNull(x.revenue),
      margin: moneyOrNull(x.margin),
      margin_rate: rateOrNull(x.margin_rate),
    })) as Array<{
      part_id?: string | null;
      part_code: string | null;
      part_name: string;
      quantity?: number | null;
      currency?: string;
      unit_sale_price?: number | null;
      other_operation_minutes?: number | null;
      cost_model_id?: string | null;
      scenario_type?: string | null;
      cost: number | null;
      revenue: number | null;
      margin: number | null;
      margin_rate: number | null;
      confidence: string;
      missing_operation_time: boolean;
      source_workbook_id: string | null;
      source_sheet_id: string | null;
      row_index: number | null;
    }>;
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

/** Total demanded operation minutes across mapped parts (qty × (torna+freze+other)). */
export async function loadCapacityDemand(pool: Pool | PoolClient): Promise<{ demandMinutesPerYear: number; partCount: number }> {
  try {
    const r = await pool
      .query(
        `select coalesce(sum(coalesce(quantity,0) * (coalesce(torna_minutes,0) + coalesce(freze_minutes,0) + coalesce(other_operation_minutes,0))),0) as demand,
                count(*)::int as n from public.production_parts`,
      )
      .catch(async (err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === "42703") {
          return pool.query(
            `select coalesce(sum(coalesce(quantity,0) * (coalesce(torna_minutes,0) + coalesce(freze_minutes,0))),0) as demand,
                    count(*)::int as n from public.production_parts`,
          );
        }
        throw err;
      });
    return { demandMinutesPerYear: rateOrNull(r.rows[0].demand) ?? 0, partCount: r.rows[0].n };
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return { demandMinutesPerYear: 0, partCount: 0 };
    throw err;
  }
}

/** Actual planned monthly income from the cashflow radar (avg projected income). */
export async function loadActualMonthlyIncome(pool: Pool | PoolClient): Promise<number | null> {
  try {
  const r = await pool.query(
    `select avg(projected_income) as avg_income from public.cashflow_months where projected_income is not null`,
  );
  // avg() over numeric returns a high-scale numeric; money scale is the right place to land
  // because this is compared against theoretical monthly revenue in TL.
    return moneyOrNull(r.rows[0]?.avg_income ?? null);
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}

export async function loadMachineMinuteAllocations(pool: Pool | PoolClient) {
  const r = await pool.query(
    `select mma.operation_type, mma.machine_count::int as machine_count,
            mma.demand_minutes,
            mma.available_minutes,
            mma.utilization_rate,
            mma.idle_minutes,
            mma.over_capacity_minutes,
            cm.name as capacity_model_name, mma.source_workbook_id, mma.source_sheet_id
     from public.machine_minute_allocations mma
     join public.capacity_models cm on cm.id = mma.capacity_model_id
     order by cm.created_at, case mma.operation_type when 'torna' then 1 when 'freze' then 2 else 3 end`,
  ).catch((err: unknown) => {
    if (isMissingSchemaError(err)) return { rows: [], rowCount: 0 };
    throw err;
  });
  // Minutes and utilisation are measurements, not TL — all decode at RATE precision. The UI
  // renders utilization_rate as a percentage with one decimal, which is exactly the kind of
  // value a money-scale rounding would have flattened.
  return r.rows.map((x) => ({
    ...x,
    demand_minutes: rateOrNull(x.demand_minutes), available_minutes: rateOrNull(x.available_minutes),
    utilization_rate: rateOrNull(x.utilization_rate), idle_minutes: rateOrNull(x.idle_minutes),
    over_capacity_minutes: rateOrNull(x.over_capacity_minutes),
  })) as Array<{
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
  }>;
}

export interface FinanceCostAllocationRow {
  loan_id: string;
  capacity_model_id: string | null;
  capacity_scenario_type: string | null;
  operation_type: string;
  machine_count: number | null;
  demand_minutes: number | null;
  allocation_ratio: number | null;
  total_finance_cost: number | null;
  allocated_finance_cost: number | null;
  finance_cost_per_minute: number | null;
  finance_cost_per_machine: number | null;
  allocation_basis: string;
  loan_name: string;
  loan_currency: string;
  native_total_finance_cost: number | null;
  loan_status: string;
  first_payment_date: string | null;
  last_due_date: string | null;
  out_of_period: boolean;
  out_of_period_reason: string | null;
  missing_fx_rate: boolean;
  notes: string | null;
  capacity_model_name: string | null;
  source_workbook_id: string | null;
  source_sheet_id: string | null;
}

export async function loadFinanceCostAllocations(
  pool: Pool | PoolClient,
  options?: { evaluationYear?: number },
): Promise<FinanceCostAllocationRow[]> {
  const evalYear = options?.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
  const r = await pool
    .query<{
      loan_id: string;
      capacity_model_id: string | null;
      capacity_scenario_type: string | null;
      operation_type: string;
      machine_count: number | null;
      demand_minutes: string | null;
      allocation_ratio: string | null;
      total_finance_cost: string | null;
      allocated_finance_cost: string | null;
      finance_cost_per_minute: string | null;
      finance_cost_per_machine: string | null;
      allocation_basis: string;
      loan_name: string;
      loan_currency: string | null;
      native_finance_cost: string | null;
      loan_status: string | null;
      first_payment_date: string | null;
      term_months: number | null;
      min_due_date: string | null;
      max_due_date: string | null;
      notes: string | null;
      capacity_model_name: string | null;
      source_workbook_id: string | null;
      source_sheet_id: string | null;
    }>(
      `select fca.loan_id::text as loan_id,
              fca.capacity_model_id::text as capacity_model_id,
              cm.scenario_type as capacity_scenario_type,
              fca.operation_type,
              fca.machine_count::int as machine_count,
              fca.demand_minutes::text as demand_minutes,
              fca.allocation_ratio::text as allocation_ratio,
              fca.total_finance_cost::text as total_finance_cost,
              fca.allocated_finance_cost::text as allocated_finance_cost,
              fca.finance_cost_per_minute::text as finance_cost_per_minute,
              fca.finance_cost_per_machine::text as finance_cost_per_machine,
              fca.allocation_basis,
              l.name as loan_name,
              coalesce(l.currency, 'TRY') as loan_currency,
              coalesce(l.total_finance_cost, inst.derived_finance_cost)::text as native_finance_cost,
              coalesce(l.status, 'active') as loan_status,
              to_char(l.first_payment_date, 'YYYY-MM-DD') as first_payment_date,
              l.term_months,
              inst.min_due_date,
              inst.max_due_date,
              fca.notes,
              cm.name as capacity_model_name,
              fca.source_workbook_id::text as source_workbook_id,
              fca.source_sheet_id::text as source_sheet_id
         from public.finance_cost_allocations fca
         join public.loans l on l.id = fca.loan_id
         left join public.capacity_models cm on cm.id = fca.capacity_model_id
         left join lateral (
           select sum(li.interest_component + coalesce(li.tax_component, 0))
                    filter (where li.interest_component is not null) as derived_finance_cost,
                  to_char(min(li.due_date), 'YYYY-MM-DD') as min_due_date,
                  to_char(max(li.due_date), 'YYYY-MM-DD') as max_due_date
             from public.loan_installments li
            where li.loan_id = l.id
              and coalesce(li.status, 'planned') <> 'cancelled'
         ) inst on true
        order by l.created_at, case fca.operation_type when 'torna' then 1 when 'freze' then 2 else 3 end`,
    )
    .catch((err: unknown) => {
      if (isMissingSchemaError(err)) return { rows: [], rowCount: 0 };
      throw err;
    });

  const hasForeign = r.rows.some((x) => normalizeCurrency(x.loan_currency) !== "TRY");
  const spotRates: SpotRateMap = hasForeign
    ? await loadFinanceAllocationSpotRatesToTry(pool)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  return r.rows.map((x) => {
    const loanCurrency = normalizeCurrency(x.loan_currency);
    const nativeFinanceCost = moneyOrNull(x.native_finance_cost);
    const storedTotalTry = moneyOrNull(x.total_finance_cost);
    const storedAllocatedTry = moneyOrNull(x.allocated_finance_cost);
    const storedPerMinTry = rateOrNull(x.finance_cost_per_minute);
    const storedPerMachineTry = moneyOrNull(x.finance_cost_per_machine);

    // Defensive read-time shield (`DEC-F04-02` #7): if a legacy row was ever written 1:1 for a
    // foreign loan that currently has NO spot rate (or stored 1:1 equal to native foreign amount
    // without conversion note), never surface a 1:1 foreign figure as TRY!
    const conv = convertAmountToTry(nativeFinanceCost, loanCurrency, spotRates);
    const hasConversionStamp = Boolean(x.notes && x.notes.includes(`TRY/${loanCurrency}`));
    const missingFxRate = loanCurrency !== "TRY" && conv.missingFxRate;
    const isStaleOneToOneLeak =
      loanCurrency !== "TRY" &&
      !hasConversionStamp &&
      nativeFinanceCost != null &&
      storedTotalTry != null &&
      Math.abs(storedTotalTry - nativeFinanceCost) < 0.005 &&
      (conv.fxRateUsed == null || Math.abs(conv.fxRateUsed - 1) > 0.0001);

    let effectiveTotalTry = storedTotalTry;
    let effectiveAllocatedTry = storedAllocatedTry;
    let effectivePerMinTry = storedPerMinTry;
    let effectivePerMachineTry = storedPerMachineTry;

    if (missingFxRate) {
      effectiveTotalTry = null;
      effectiveAllocatedTry = null;
      effectivePerMinTry = null;
      effectivePerMachineTry = null;
    } else if (isStaleOneToOneLeak && conv.amountTry != null && conv.fxRateUsed != null) {
      effectiveTotalTry = conv.amountTry;
      const ratioVal = rateOrNull(x.allocation_ratio);
      effectiveAllocatedTry =
        ratioVal != null ? money(mul(conv.amountTry, ratioVal).toString()) : null;
      const demandVal = rateOrNull(x.demand_minutes);
      effectivePerMinTry =
        effectiveAllocatedTry != null && demandVal != null && demandVal > 0
          ? Number(divOrNull(effectiveAllocatedTry, demandVal)!.round(6).toFixed(6))
          : null;
      effectivePerMachineTry =
        effectiveAllocatedTry != null && x.machine_count != null && x.machine_count > 0
          ? money(divOrNull(effectiveAllocatedTry, x.machine_count)!.toString())
          : null;
    }

    const periodInfo = resolveLoanPeriodStatus(
      {
        status: x.loan_status,
        firstPaymentDate: x.first_payment_date,
        termMonths: x.term_months,
        minDueDate: x.min_due_date,
        maxDueDate: x.max_due_date,
      },
      evalYear,
    );

    return {
      loan_id: x.loan_id,
      capacity_model_id: x.capacity_model_id,
      capacity_scenario_type: x.capacity_scenario_type,
      operation_type: x.operation_type,
      machine_count: x.machine_count,
      demand_minutes: rateOrNull(x.demand_minutes),
      allocation_ratio: rateOrNull(x.allocation_ratio),
      total_finance_cost: effectiveTotalTry,
      allocated_finance_cost: effectiveAllocatedTry,
      finance_cost_per_minute: effectivePerMinTry,
      finance_cost_per_machine: effectivePerMachineTry,
      allocation_basis: x.allocation_basis,
      loan_name: x.loan_name,
      loan_currency: loanCurrency,
      native_total_finance_cost: nativeFinanceCost,
      loan_status: String(x.loan_status ?? "active"),
      first_payment_date: periodInfo.activeStart,
      last_due_date: periodInfo.activeEnd,
      out_of_period: periodInfo.outOfPeriod,
      out_of_period_reason: periodInfo.reason,
      missing_fx_rate: missingFxRate,
      notes: x.notes,
      capacity_model_name: x.capacity_model_name,
      source_workbook_id: x.source_workbook_id,
      source_sheet_id: x.source_sheet_id,
    };
  });
}

export interface UnallocatedLoanDiagnostic {
  loanId: string;
  loanName: string;
  currency: string;
  nativeFinanceCost: number | null;
  status: string;
  reasonCode: "missing_fx_rate" | "missing_finance_cost" | "out_of_period" | "not_allocated_yet";
  reasonLabel: string;
}

export async function loadFinanceAllocationDiagnostics(
  pool: Pool | PoolClient,
  options?: { evaluationYear?: number },
): Promise<UnallocatedLoanDiagnostic[]> {
  try {
    const evalYear = options?.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
    const r = await pool.query<{
      id: string;
      name: string;
      currency: string | null;
      status: string | null;
      total_finance_cost: string | null;
      first_payment_date: string | null;
      term_months: number | null;
      inst_count: number;
      missing_interest_count: number;
      derived_finance_cost: string | null;
      min_due_date: string | null;
      max_due_date: string | null;
    }>(
      `select l.id::text as id,
              l.name,
              coalesce(l.currency, 'TRY') as currency,
              coalesce(l.status, 'active') as status,
              l.total_finance_cost::text as total_finance_cost,
              to_char(l.first_payment_date, 'YYYY-MM-DD') as first_payment_date,
              l.term_months,
              coalesce(inst.inst_count, 0)::int as inst_count,
              coalesce(inst.missing_interest_count, 0)::int as missing_interest_count,
              inst.derived_finance_cost::text as derived_finance_cost,
              inst.min_due_date,
              inst.max_due_date
         from public.loans l
         left join lateral (
           select count(*)::int as inst_count,
                  count(*) filter (where li.interest_component is null)::int as missing_interest_count,
                  sum(li.interest_component + coalesce(li.tax_component, 0)) as derived_finance_cost,
                  to_char(min(li.due_date), 'YYYY-MM-DD') as min_due_date,
                  to_char(max(li.due_date), 'YYYY-MM-DD') as max_due_date
             from public.loan_installments li
            where li.loan_id = l.id
              and coalesce(li.status, 'planned') <> 'cancelled'
         ) inst on true
        where not exists (
          select 1 from public.finance_cost_allocations fca where fca.loan_id = l.id
        )
        order by l.created_at asc`,
    );

    if ((r.rowCount ?? 0) === 0) return [];

    const hasForeign = r.rows.some((x) => normalizeCurrency(x.currency) !== "TRY");
    const spotRates: SpotRateMap = hasForeign
      ? await loadFinanceAllocationSpotRatesToTry(pool)
      : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

    const out: UnallocatedLoanDiagnostic[] = [];
    for (const row of r.rows) {
      const currency = normalizeCurrency(row.currency);
      const explicitCost = moneyOrNull(row.total_finance_cost);
      const derivedCost =
        explicitCost == null && row.inst_count > 0 && row.missing_interest_count === 0
          ? moneyOrNull(row.derived_finance_cost)
          : null;
      const nativeFinanceCost = explicitCost ?? derivedCost;

      const period = resolveLoanPeriodStatus(
        {
          status: row.status,
          firstPaymentDate: row.first_payment_date,
          termMonths: row.term_months,
          minDueDate: row.min_due_date,
          maxDueDate: row.max_due_date,
        },
        evalYear,
      );

      if (String(row.status ?? "").toLowerCase() === "closed") {
        out.push({
          loanId: row.id,
          loanName: row.name,
          currency,
          nativeFinanceCost,
          status: row.status ?? "closed",
          reasonCode: "out_of_period",
          reasonLabel: period.reason ?? "Kapalı kredi (dönem dışı)",
        });
        continue;
      }

      if (nativeFinanceCost == null) {
        out.push({
          loanId: row.id,
          loanName: row.name,
          currency,
          nativeFinanceCost: null,
          status: row.status ?? "active",
          reasonCode: "missing_finance_cost",
          reasonLabel: "Finansman maliyeti eksik (boş ≠ sıfır)",
        });
        continue;
      }

      if (currency !== "TRY") {
        const conv = convertAmountToTry(nativeFinanceCost, currency, spotRates);
        if (conv.missingFxRate) {
          out.push({
            loanId: row.id,
            loanName: row.name,
            currency,
            nativeFinanceCost,
            status: row.status ?? "active",
            reasonCode: "missing_fx_rate",
            reasonLabel: `TCMB ${currency} kuru eksik — 1:1 TRY finansman tahsisi engellendi`,
          });
          continue;
        }
      }

      if (period.outOfPeriod) {
        out.push({
          loanId: row.id,
          loanName: row.name,
          currency,
          nativeFinanceCost,
          status: row.status ?? "active",
          reasonCode: "out_of_period",
          reasonLabel: period.reason ?? `Dönem dışı (${evalYear})`,
        });
        continue;
      }

      out.push({
        loanId: row.id,
        loanName: row.name,
        currency,
        nativeFinanceCost,
        status: row.status ?? "active",
        reasonCode: "not_allocated_yet",
        reasonLabel: "Henüz kapasite modeline finansman tahsisi çalıştırılmadı",
      });
    }
    return out;
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

export interface MachineRoiRow {
  id: string;
  name: string;
  machine_code: string | null;
  machine_type: string | null;
  currency: string;
  native_purchase_cost: number | null;
  purchase_cost: number | null;
  purchase_date: string | null;
  monthly_revenue: number | null;
  monthly_operating_cost: number | null;
  annual_maintenance_cost: number | null;
  utilization_rate: number | null;
  useful_life_months: number | null;
  is_active: boolean;
  snapshot_year: number | null;
  revenue: number | null;
  cost: number | null;
  operating_net: number | null;
  net: number | null;
  confidence: string | null;
  simple_roi_ratio: number | null;
  simple_roi_pct: number | null;
  payback_years: number | null;
  payback_months: number | null;
  period_basis: MachinePeriodBasis;
  active_months_in_year: number;
  partial_year_revenue_try: number | null;
  partial_year_cost_try: number | null;
  partial_year_net_try: number | null;
  missing_fields: MachineRoiMissingField[];
  missing_fx_rate: boolean;
  out_of_period: boolean;
  out_of_period_reason: string | null;
  review_status: "ready" | "needs_review";
  applicability: MachineRoiApplicability;
  comparison_note: string | null;
  notes: string | null;
  source_workbook_id: string | null;
  source_sheet_id: string | null;
  source_row_id: string | null;
}

interface RawMachineRoiQueryRow {
  id: string;
  name: string;
  machine_code?: string | null;
  machine_type?: string | null;
  currency?: string | null;
  purchase_cost: string | null;
  purchase_date?: string | null;
  monthly_revenue?: string | null;
  monthly_operating_cost?: string | null;
  annual_maintenance_cost?: string | null;
  utilization_rate?: string | null;
  useful_life_months?: number | null;
  is_active?: boolean | null;
  snapshot_year: number | null;
  revenue: string | null;
  cost: string | null;
  net: string | null;
  confidence: string | null;
  notes?: string | null;
  source_workbook_id?: string | null;
  source_sheet_id?: string | null;
  source_row_id?: string | null;
}

export async function loadMachineRoi(
  pool: Pool | PoolClient,
  options?: { evaluationYear?: number },
): Promise<MachineRoiRow[]> {
  try {
    const defaultEvalYear = options?.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
    const r = await pool
      .query<RawMachineRoiQueryRow>(
        `select
           ma.id::text as id,
           ma.name,
           ma.machine_code,
           ma.machine_type,
           ma.currency,
           ma.purchase_cost::text as purchase_cost,
           to_char(ma.purchase_date, 'YYYY-MM-DD') as purchase_date,
           ma.monthly_revenue::text as monthly_revenue,
           ma.monthly_operating_cost::text as monthly_operating_cost,
           ma.annual_maintenance_cost::text as annual_maintenance_cost,
           ma.utilization_rate::text as utilization_rate,
           ma.useful_life_months,
           ma.is_active,
           s.snapshot_year,
           s.revenue::text as revenue,
           s.cost::text as cost,
           s.net_after_tax::text as net,
           s.confidence,
           coalesce(s.notes, ma.notes) as notes,
           s.source_workbook_id::text as source_workbook_id,
           s.source_sheet_id::text as source_sheet_id,
           ir.id::text as source_row_id
         from public.machine_assets ma
         left join lateral (
           select ms.*
             from public.machine_roi_snapshots ms
            where ms.machine_asset_id = ma.id
            order by ms.snapshot_year desc nulls last, ms.created_at desc
            limit 1
         ) s on true
         left join lateral (
           select r2.id
             from public.import_rows r2
            where r2.mapped_entity_table = 'machine_assets'
              and r2.mapped_entity_id = ma.id
              and (s.source_sheet_id is null or r2.sheet_id = s.source_sheet_id)
            order by r2.created_at desc
            limit 1
         ) ir on true
         order by ma.name`,
      )
      .catch(async (err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === "42703") {
          return pool.query<RawMachineRoiQueryRow>(
            `select ma.id::text as id, ma.name, ma.machine_type, ma.purchase_cost::text as purchase_cost,
                    s.snapshot_year, s.revenue::text as revenue, s.cost::text as cost,
                    s.net_after_tax::text as net, s.confidence
               from public.machine_assets ma
               left join public.machine_roi_snapshots s on s.machine_asset_id = ma.id
              order by ma.name`,
          );
        }
        throw err;
      });

    const hasForeign = r.rows.some((row) => normalizeCurrency(row.currency) !== "TRY");
    const spotRates = hasForeign
      ? await loadFinanceAllocationSpotRatesToTry(pool)
      : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

    return r.rows.map((x) => {
      const currency = normalizeCurrency(x.currency);
      const nativePurchaseCost = moneyOrNull(x.purchase_cost);
      const monthlyRevenue = moneyOrNull(x.monthly_revenue ?? null);
      const monthlyOperatingCost = moneyOrNull(x.monthly_operating_cost ?? null);
      const annualMaintenanceCost = moneyOrNull(x.annual_maintenance_cost ?? null);
      const utilizationRate = rateOrNull(x.utilization_rate ?? null);
      const usefulLifeMonths = x.useful_life_months ?? null;
      const isActive = x.is_active == null ? true : Boolean(x.is_active);
      const purchaseDate = x.purchase_date ?? null;
      const evalYear = x.snapshot_year ?? defaultEvalYear;
      const outOfPeriodCheck = resolveMachineOutOfPeriod({
        purchaseDate,
        usefulLifeMonths,
        snapshotYear: x.snapshot_year,
        targetEvaluationYear: defaultEvalYear,
      });

      const isV2MonthlyModel =
        monthlyRevenue !== null ||
        monthlyOperatingCost !== null ||
        annualMaintenanceCost !== null ||
        (x.source_row_id != null && x.revenue == null && x.cost == null);

      const fxEntry = currency === "TRY" ? { rate: 1 } : spotRates[currency] ?? null;
      const missingFxRate = currency !== "TRY" && (!fxEntry || !(fxEntry.rate > 0));

      if (isV2MonthlyModel || currency !== "TRY") {
        const evalRoi = evaluateMachineAnnualizedRoi({
          purchaseCost: nativePurchaseCost,
          monthlyRevenue,
          monthlyOperatingCost,
          annualMaintenanceCost,
          purchaseDate,
          evaluationYear: evalYear,
          currency,
          fxRateToTry: fxEntry?.rate ?? null,
        });

        // If an operator explicitly overrode annual figures on a TRY machine via manual/CAPEX form,
        // respect stored snapshot revenue/cost/net; otherwise use the exact V2 evaluation.
        const hasManualOverrideOnTry =
          currency === "TRY" &&
          (x.confidence === "reviewed" || (x.confidence === "calculated" && x.source_sheet_id == null)) &&
          (x.revenue != null || x.cost != null);

        const revenue = missingFxRate
          ? null
          : hasManualOverrideOnTry
            ? moneyOrNull(x.revenue)
            : (moneyOrNull(x.revenue) ?? evalRoi.annualRevenueTry);
        const cost = missingFxRate
          ? null
          : hasManualOverrideOnTry
            ? moneyOrNull(x.cost)
            : (moneyOrNull(x.cost) ?? evalRoi.annualCostTry);
        const net = missingFxRate
          ? null
          : hasManualOverrideOnTry
            ? moneyOrNull(x.net)
            : (moneyOrNull(x.net) ?? evalRoi.annualNetBenefitTry);
        const operatingNet =
          revenue != null && cost != null
            ? money(decimal(revenue).minus(cost).toString())
            : net;
        const purchaseCostTry = evalRoi.purchaseCostTry;

        const capexPos = purchaseCostTry != null && purchaseCostTry > 0;
        const simpleBasisNet = operatingNet;
        const simpleRoiRatio =
          capexPos && simpleBasisNet != null
            ? Number(decimal(simpleBasisNet).div(purchaseCostTry).round(4, 1).toFixed(4))
            : null;
        const simpleRoiPct =
          capexPos && simpleBasisNet != null
            ? money(decimal(simpleBasisNet).div(purchaseCostTry).times(100).toString())
            : null;
        const paybackYears =
          capexPos && simpleBasisNet != null && simpleBasisNet > 0
            ? money(decimal(purchaseCostTry).div(simpleBasisNet).toString())
            : null;
        const paybackMonths =
          capexPos && simpleBasisNet != null && simpleBasisNet > 0
            ? money(decimal(purchaseCostTry).div(simpleBasisNet).times(12).toString())
            : null;

        const reviewStatus: "ready" | "needs_review" =
          missingFxRate ||
          outOfPeriodCheck.intrinsicPeriodError ||
          (!hasManualOverrideOnTry && evalRoi.reviewStatus === "needs_review") ||
          revenue == null ||
          cost == null ||
          purchaseCostTry == null
            ? "needs_review"
            : "ready";

        return {
          id: x.id,
          name: x.name,
          machine_code: x.machine_code ?? null,
          machine_type: x.machine_type ?? null,
          currency,
          native_purchase_cost: nativePurchaseCost,
          purchase_cost: purchaseCostTry,
          purchase_date: purchaseDate,
          monthly_revenue: monthlyRevenue,
          monthly_operating_cost: monthlyOperatingCost,
          annual_maintenance_cost: annualMaintenanceCost,
          utilization_rate: utilizationRate,
          useful_life_months: usefulLifeMonths,
          is_active: isActive,
          snapshot_year: x.snapshot_year,
          revenue,
          cost,
          operating_net: operatingNet,
          net,
          confidence: x.confidence,
          simple_roi_ratio: simpleRoiRatio,
          simple_roi_pct: simpleRoiPct,
          payback_years: paybackYears,
          payback_months: paybackMonths,
          period_basis: evalRoi.periodBasis,
          active_months_in_year: evalRoi.activeMonthsInYear,
          partial_year_revenue_try: evalRoi.partialYearRevenueTry,
          partial_year_cost_try: evalRoi.partialYearCostTry,
          partial_year_net_try: evalRoi.partialYearNetTry,
          missing_fields: hasManualOverrideOnTry ? [] : evalRoi.missingFields,
          missing_fx_rate: missingFxRate,
          out_of_period: outOfPeriodCheck.outOfPeriod,
          out_of_period_reason: outOfPeriodCheck.reason,
          review_status: reviewStatus,
          applicability: hasManualOverrideOnTry
            ? simpleBasisNet != null && simpleBasisNet > 0 && capexPos
              ? "applicable_full_run_rate"
              : "non_positive_net_benefit"
            : evalRoi.applicability,
          comparison_note: evalRoi.comparisonNote,
          notes: x.notes ?? null,
          source_workbook_id: x.source_workbook_id ?? null,
          source_sheet_id: x.source_sheet_id ?? null,
          source_row_id: x.source_row_id ?? null,
        };
      }

      // Legacy 9C (`tablo`) or Manual annual-only TRY entry
      const period = resolveMachinePeriodBasis(purchaseDate, evalYear);
      const revenue = moneyOrNull(x.revenue);
      const cost = moneyOrNull(x.cost);
      const net = moneyOrNull(x.net);
      const operatingNet =
        revenue != null && cost != null
          ? money(decimal(revenue).minus(cost).toString())
          : net;
      const missingLegacyFields: MachineRoiMissingField[] = [];
      if (nativePurchaseCost == null) missingLegacyFields.push("alis_bedeli");
      if (revenue == null) missingLegacyFields.push("aylik_gelir");
      if (cost == null) missingLegacyFields.push("aylik_operasyon_maliyeti");

      const capexPos = nativePurchaseCost != null && nativePurchaseCost > 0;
      const bothAnnualKnown = revenue != null && cost != null;
      const simpleBasisNet = operatingNet;
      const simpleRoiRatio =
        capexPos && bothAnnualKnown && simpleBasisNet != null
          ? Number(decimal(simpleBasisNet).div(nativePurchaseCost).round(4, 1).toFixed(4))
          : null;
      const simpleRoiPct =
        capexPos && bothAnnualKnown && simpleBasisNet != null
          ? money(decimal(simpleBasisNet).div(nativePurchaseCost).times(100).toString())
          : null;
      const paybackYears =
        capexPos && bothAnnualKnown && simpleBasisNet != null && simpleBasisNet > 0
          ? money(decimal(nativePurchaseCost).div(simpleBasisNet).toString())
          : null;
      const paybackMonths =
        capexPos && bothAnnualKnown && simpleBasisNet != null && simpleBasisNet > 0
          ? money(decimal(nativePurchaseCost).div(simpleBasisNet).times(12).toString())
          : null;

      const reviewStatus: "ready" | "needs_review" =
        outOfPeriodCheck.intrinsicPeriodError ||
        x.confidence === "needs_review" ||
        x.confidence == null ||
        !bothAnnualKnown ||
        !capexPos
          ? "needs_review"
          : "ready";

      return {
        id: x.id,
        name: x.name,
        machine_code: x.machine_code ?? null,
        machine_type: x.machine_type ?? null,
        currency: "TRY",
        native_purchase_cost: nativePurchaseCost,
        purchase_cost: nativePurchaseCost,
        purchase_date: purchaseDate,
        monthly_revenue: null,
        monthly_operating_cost: null,
        annual_maintenance_cost: null,
        utilization_rate: utilizationRate,
        useful_life_months: usefulLifeMonths,
        is_active: isActive,
        snapshot_year: x.snapshot_year,
        revenue,
        cost,
        operating_net: operatingNet,
        net,
        confidence: x.confidence,
        simple_roi_ratio: simpleRoiRatio,
        simple_roi_pct: simpleRoiPct,
        payback_years: paybackYears,
        payback_months: paybackMonths,
        period_basis: period.periodBasis,
        active_months_in_year: period.activeMonthsInYear,
        partial_year_revenue_try: null,
        partial_year_cost_try: null,
        partial_year_net_try: null,
        missing_fields: missingLegacyFields,
        missing_fx_rate: false,
        out_of_period: outOfPeriodCheck.outOfPeriod,
        out_of_period_reason: outOfPeriodCheck.reason,
        review_status: reviewStatus,
        applicability: !bothAnnualKnown || !capexPos
          ? "incomplete_monthly_basis"
          : simpleBasisNet != null && simpleBasisNet > 0
            ? "applicable_full_run_rate"
            : "non_positive_net_benefit",
        comparison_note:
          period.periodBasis === "partial_year"
            ? `Kısmi yıl (${evalYear} içinde ${period.activeMonthsInYear}/12 aktif ay)`
            : null,
        notes: x.notes ?? null,
        source_workbook_id: x.source_workbook_id ?? null,
        source_sheet_id: x.source_sheet_id ?? null,
        source_row_id: x.source_row_id ?? null,
      };
    });
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

/** Aggregate P&L snapshot (all machines, machine_asset_id null) if mapped from `tablo`. */
export async function loadMachineRoiAggregate(pool: Pool) {
  try {
  const r = await pool.query(
    `select snapshot_year, revenue, cost,
            remaining, tax, net_after_tax as net, confidence
     from public.machine_roi_snapshots where machine_asset_id is null
     order by snapshot_year desc limit 1`,
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    ...row,
    revenue: moneyOrNull(row.revenue), cost: moneyOrNull(row.cost),
    remaining: moneyOrNull(row.remaining), tax: moneyOrNull(row.tax), net: moneyOrNull(row.net),
  } as { snapshot_year: number; revenue: number | null; cost: number | null; remaining: number | null; tax: number | null; net: number | null; confidence: string };
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}


/* ── 5) Faz 50 (D4): Manuel Kapasite, Sabit Maliyet Kalemi ve Makine ROI Yazma Yolu ── */

const manualCapacitySchema = z.object({
  name: z.string().trim().min(2, "Model adı en az 2 karakter olmalı").max(160),
  scenarioType: z.enum(["normal", "overtime", "custom"]).default("normal"),
  workDaysPerMonth: z.number().min(1).max(31),
  hoursPerDay: z.number().min(1).max(24),
  efficiencyRate: z.number().min(0.05).max(2),
  tornaRateTLPerMin: z.number().nonnegative().nullable().optional(),
  frezeRateTLPerMin: z.number().nonnegative().nullable().optional(),
  rateYear: z.number().int().min(2000).max(2100).nullable().optional(),
  notes: z.string().trim().max(1000).optional(),
});

export async function upsertCapacityModelManual(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<string> {
  const input = parseOrThrow(manualCapacitySchema, raw, "Kapasite modeli");
  const effNorm = input.efficiencyRate > 2 ? input.efficiencyRate / 100 : input.efficiencyRate;
  const monthlyHoursDec = mul(input.workDaysPerMonth, input.hoursPerDay);
  const rawMinutesDec = mul(monthlyHoursDec, 60);
  const effMinutesDec = mul(rawMinutesDec, effNorm);
  const monthlyHours = rate(monthlyHoursDec.toString());
  const effectiveMinutes = rate(effMinutesDec.toString());
  const isStale = input.rateYear != null && input.rateYear < new Date().getFullYear();

  const torna = input.tornaRateTLPerMin ?? null;
  const freze = input.frezeRateTLPerMin ?? null;
  let theoreticalMonthlyRevenue: number | null = null;
  if (torna != null && freze != null) {
    const avgRate = divOrNull(decimal(torna).plus(freze), 2);
    theoreticalMonthlyRevenue = avgRate != null ? money(mul(effMinutesDec, avgRate).toString()) : null;
  } else if (torna != null) {
    theoreticalMonthlyRevenue = money(mul(effMinutesDec, torna).toString());
  } else if (freze != null) {
    theoreticalMonthlyRevenue = money(mul(effMinutesDec, freze).toString());
  }
  const theoreticalTotalRevenue =
    theoreticalMonthlyRevenue != null ? money(mul(theoreticalMonthlyRevenue, 12).toString()) : null;

  const client = await pool.connect();
  try {
    await client.query("begin");
    const existing = await client.query<{ id: string }>(
      `select id from public.capacity_models
        where lower(name) = lower($1) and source_sheet_id is null
        limit 1`,
      [input.name],
    );
    let modelId: string;
    if ((existing.rowCount ?? 0) > 0) {
      modelId = existing.rows[0].id;
      await client.query(
        `update public.capacity_models
            set scenario_type = $2,
                monthly_hours = $3,
                monthly_minutes = $4,
                work_days_per_month = $5,
                efficiency_rate = $6,
                torna_rate_tl_per_min = $7,
                freze_rate_tl_per_min = $8,
                rate_year = $9,
                is_stale_rate = $10,
                theoretical_monthly_revenue = $11,
                theoretical_total_revenue = $12,
                notes = $13
          where id = $1`,
        [
          modelId,
          input.scenarioType,
          monthlyHours,
          effectiveMinutes,
          input.workDaysPerMonth,
          effNorm,
          torna,
          freze,
          input.rateYear ?? null,
          isStale,
          theoreticalMonthlyRevenue,
          theoreticalTotalRevenue,
          input.notes ?? null,
        ],
      );
    } else {
      const ins = await client.query<{ id: string }>(
        `insert into public.capacity_models
           (name, scenario_type, monthly_hours, monthly_minutes,
            work_days_per_month, efficiency_rate, torna_rate_tl_per_min, freze_rate_tl_per_min,
            rate_year, is_stale_rate, theoretical_monthly_revenue, theoretical_total_revenue, notes)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         returning id`,
        [
          input.name,
          input.scenarioType,
          monthlyHours,
          effectiveMinutes,
          input.workDaysPerMonth,
          effNorm,
          torna,
          freze,
          input.rateYear ?? null,
          isStale,
          theoreticalMonthlyRevenue,
          theoreticalTotalRevenue,
          input.notes ?? null,
        ],
      );
      modelId = ins.rows[0].id;
    }

    const linkedCostModels = await client.query<{ id: string }>(
      `update public.cost_models
          set capacity_model_id = $1
        where capacity_model_id is null or capacity_model_id = $1
        returning id`,
      [modelId],
    );
    for (const cmRow of linkedCostModels.rows) {
      await recomputeCostModelRollup(client, cmRow.id);
    }

    await audit(client, {
      actor: actorId,
      action: "upsert_capacity_model_manual",
      entityTable: "capacity_models",
      entityId: modelId,
      after: {
        name: input.name,
        scenario_type: input.scenarioType,
        monthly_minutes: effectiveMinutes,
        theoretical_monthly_revenue: theoreticalMonthlyRevenue,
      },
    });
    await client.query("commit");
    await recalculateActivePartProfitability(pool);
    return modelId;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

const manualCostItemSchema = z.object({
  scenarioType: z.enum(["normal", "overtime", "custom"]).default("normal"),
  costCategory: z.string().trim().min(1, "Maliyet kategorisi gerekli").max(160),
  description: z.string().trim().max(500).optional(),
  monthlyAmount: z.number().nonnegative("Aylık maliyet negatif olamaz"),
  staffCount: z.number().int().nonnegative().nullable().optional(),
  monthlyWorkHours: z.number().positive().nullable().optional(),
  efficiencyRate: z.number().min(0.05).max(2).nullable().optional(),
  notes: z.string().trim().max(1000).optional(),
});

export interface CostModelRollupSummary {
  totalFixedCostTry: number | null;
  effectiveMonthlyMinutes: number | null;
  breakEvenTlPerMin: number | null;
  includedItemCount: number;
  excludedUnratedForeignCount: number;
  missingFxCurrencies: string[];
}

export async function recomputeCostModelRollup(
  client: PoolClient,
  costModelId: string,
): Promise<CostModelRollupSummary> {
  const [itemsRes, metaRes] = await Promise.all([
    client.query<{
      monthly_amount: string | null;
      currency: string | null;
      monthly_work_hours: string | null;
      efficiency_rate: string | null;
    }>(
      `select monthly_amount, currency, monthly_work_hours, efficiency_rate
         from public.cost_model_items
        where cost_model_id = $1`,
      [costModelId],
    ),
    client.query<{
      lines_total: string | null;
      cap_minutes: string | null;
      existing_eff_minutes: string | null;
    }>(
      `select
         (select sum(amount) from public.cost_breakdown_lines where cost_model_id = $1) as lines_total,
         (select cap.monthly_minutes
            from public.cost_models cm
            left join public.capacity_models cap on cap.id = cm.capacity_model_id
           where cm.id = $1) as cap_minutes,
         (select cm.effective_monthly_minutes
            from public.cost_models cm
           where cm.id = $1) as existing_eff_minutes`,
      [costModelId],
    ),
  ]);

  const hasForeign = itemsRes.rows.some((r) => normalizeCurrency(r.currency) !== "TRY");
  const spotRates = hasForeign
    ? await loadLatestSpotRatesToTry(client)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  let itemsSum = decimal(0);
  let includedItemCount = 0;
  let excludedUnratedForeignCount = 0;
  const missingFxSet = new Set<string>();
  let maxHours: number | null = null;
  let effSum = decimal(0);
  let effCount = 0;

  for (const item of itemsRes.rows) {
    const hrs = rateOrNull(item.monthly_work_hours);
    if (hrs != null && (maxHours == null || hrs > maxHours)) {
      maxHours = hrs;
    }
    const eff = rateOrNull(item.efficiency_rate);
    if (eff != null) {
      effSum = effSum.plus(eff);
      effCount++;
    }

    // DEC-F04-04: Foreign-currency cost items are NEVER summed 1:1 into TRY.
    // Convert via TCMB spot snapshots when present; otherwise exclude from TRY rollup.
    const conv = convertAmountToTry(item.monthly_amount, item.currency, spotRates);
    if (conv.missingFxRate) {
      excludedUnratedForeignCount++;
      missingFxSet.add(conv.currency);
      continue;
    }
    if (conv.amountTry != null) {
      itemsSum = itemsSum.plus(conv.amountTry);
      includedItemCount++;
    }
  }

  const metaRow = metaRes.rows[0];
  const linesTotal = moneyOrNull(metaRow?.lines_total ?? null);
  const hasAnyValidCost = includedItemCount > 0 || linesTotal != null;
  const totalFixed = hasAnyValidCost
    ? money(itemsSum.plus(linesTotal ?? 0).toString())
    : null;

  const avgEffDec = effCount > 0 ? divOrNull(effSum, effCount) : null;
  const avgEff = avgEffDec != null ? rate(avgEffDec.toString()) : null;
  const capMinutes = rateOrNull(metaRow?.cap_minutes ?? null);
  const existingEffMinutes = rateOrNull(metaRow?.existing_eff_minutes ?? null);
  const effectiveMinutes =
    maxHours != null
      ? rate(mul(mul(maxHours, 60), avgEff ?? 1).toString())
      : (capMinutes ?? existingEffMinutes);

  const breakEvenDec =
    totalFixed != null && effectiveMinutes != null && effectiveMinutes > 0
      ? divOrNull(totalFixed, effectiveMinutes)
      : null;
  const breakEven = breakEvenDec != null ? decimal(breakEvenDec).round(4).toNumber() : null;

  await client.query(
    `update public.cost_models
        set total_fixed_cost = $2,
            monthly_allocated_cost = $2,
            effective_monthly_minutes = $3,
            break_even_tl_per_min = $4,
            break_even_torna_tl_per_min = $4,
            break_even_freze_tl_per_min = $4
      where id = $1`,
    [costModelId, totalFixed, effectiveMinutes, breakEven],
  );

  return {
    totalFixedCostTry: totalFixed,
    effectiveMonthlyMinutes: effectiveMinutes,
    breakEvenTlPerMin: breakEven,
    includedItemCount,
    excludedUnratedForeignCount,
    missingFxCurrencies: [...missingFxSet].sort(),
  };
}

function v2UtilizationFields(demand: number | null, available: number | null) {
  if (demand == null || available == null || available <= 0) {
    return { utilization: null, idle: null, over: null };
  }
  const gapDec = decimal(available).minus(demand);
  const gap = rate(gapDec.toString());
  return {
    utilization: ratioOrNull(demand, available),
    idle: gap > 0 ? gap : 0,
    over: gap < 0 ? Math.abs(gap) : 0,
  };
}

/**
 * F2.6 (`FND-06` + `G08`): Synchronizes V2 `capacity_models`, `cost_models.capacity_model_id`,
 * `machine_minute_allocations`, and `part_profitability_runs` inside the caller's transaction
 * whenever `14_KAPASITE` (`production_parts`) or `15_MALIYET` (`cost_model_items`) is written.
 */
export async function syncV2ProductionModelsWithClient(
  client: PoolClient,
  workbookId?: string | null,
): Promise<{
  capacityModelIds: string[];
  costModelIds: string[];
  profitability: ProfitabilityResult;
}> {
  const [costModelsRes, partStatsRes] = await Promise.all([
    client.query<{
      id: string;
      scenario_type: string;
      capacity_model_id: string | null;
      source_workbook_id: string | null;
    }>(
      `select id, coalesce(scenario_type, 'normal') as scenario_type, capacity_model_id, source_workbook_id
         from public.cost_models
        where source_sheet_id is null
        order by case when scenario_type = 'normal' then 0 when scenario_type = 'overtime' then 1 else 2 end,
                 created_at asc`,
    ),
    client.query<{
      part_count: number;
      max_work_days: string | null;
      max_shifts: string | null;
      avg_eff: string | null;
      torna_demand: string | null;
      freze_demand: string | null;
      other_demand: string | null;
    }>(
      `select
         count(*)::int as part_count,
         max(work_days_per_month) as max_work_days,
         max(shift_count) as max_shifts,
         avg(efficiency_rate) filter (where efficiency_rate is not null) as avg_eff,
         coalesce(sum(coalesce(quantity, 0) * coalesce(torna_minutes, 0)), 0) as torna_demand,
         coalesce(sum(coalesce(quantity, 0) * coalesce(freze_minutes, 0)), 0) as freze_demand,
         coalesce(sum(coalesce(quantity, 0) * coalesce(other_operation_minutes, 0)), 0) as other_demand
       from public.production_parts p
       where not exists (
         select 1 from public.source_sheets ss
          where ss.id = p.source_sheet_id and ss.detected_type = 'capacity'
       )`,
    ),
  ]);

  const partRow = partStatsRes.rows[0];
  const partCount = Number(partRow?.part_count ?? 0);
  if ((costModelsRes.rowCount ?? 0) === 0 && partCount === 0) {
    return {
      capacityModelIds: [],
      costModelIds: [],
      profitability: { runsCreated: 0, needsReview: 0 },
    };
  }

  const partWorkDays = rateOrNull(partRow?.max_work_days ?? null);
  const partShifts = rateOrNull(partRow?.max_shifts ?? null);
  const partAvgEff = rateOrNull(partRow?.avg_eff ?? null);
  const tornaDemand = rateOrNull(partRow?.torna_demand ?? null) ?? 0;
  const frezeDemand = rateOrNull(partRow?.freze_demand ?? null) ?? 0;
  const otherDemand = rateOrNull(partRow?.other_demand ?? null) ?? 0;
  const totalDemand = rate(decimal(tornaDemand).plus(frezeDemand).plus(otherDemand).toString());

  const machineCountsRes = await client.query<{
    torna_count: number;
    freze_count: number;
    active_count: number;
  }>(
    `select
       count(*) filter (where machine_type = 'torna' and coalesce(is_active, true))::int as torna_count,
       count(*) filter (where machine_type = 'freze' and coalesce(is_active, true))::int as freze_count,
       count(*) filter (where coalesce(is_active, true))::int as active_count
     from public.machine_assets`,
  );
  const mcRow = machineCountsRes.rows[0];
  const tornaCount = Number(mcRow?.torna_count ?? 0);
  const frezeCount = Number(mcRow?.freze_count ?? 0);
  const activeMachineCount = Number(mcRow?.active_count ?? 0);
  const totalMachineCount = tornaCount + frezeCount > 0 ? tornaCount + frezeCount : activeMachineCount;

  const scenarioOrder: string[] = [];
  for (const cm of costModelsRes.rows) {
    if (!scenarioOrder.includes(cm.scenario_type)) {
      scenarioOrder.push(cm.scenario_type);
    }
  }
  if (partCount > 0 && !scenarioOrder.includes("normal")) {
    scenarioOrder.unshift("normal");
  }

  const capacityModelByScenario = new Map<string, string>();
  const capacityMinutesByScenario = new Map<string, number | null>();

  for (const scenario of scenarioOrder) {
    const scenarioCostModels = costModelsRes.rows.filter((cm) => cm.scenario_type === scenario);
    const primaryCostModel = scenarioCostModels[0] ?? null;

    let itemMaxHours: number | null = null;
    let itemAvgEff: number | null = null;
    if (primaryCostModel) {
      const itemParams = await client.query<{
        max_hours: string | null;
        avg_eff: string | null;
      }>(
        `select
           max(monthly_work_hours) as max_hours,
           avg(efficiency_rate) filter (where efficiency_rate is not null) as avg_eff
         from public.cost_model_items
         where cost_model_id = $1`,
        [primaryCostModel.id],
      );
      itemMaxHours = rateOrNull(itemParams.rows[0]?.max_hours ?? null);
      itemAvgEff = rateOrNull(itemParams.rows[0]?.avg_eff ?? null);
    }

    const existingCapRes = await client.query<{
      id: string;
      monthly_hours: string | null;
      monthly_minutes: string | null;
      work_days_per_month: string | null;
      efficiency_rate: string | null;
      source_workbook_id: string | null;
    }>(
      `select id, monthly_hours, monthly_minutes, work_days_per_month, efficiency_rate, source_workbook_id
         from public.capacity_models
        where coalesce(scenario_type, 'normal') = $1
          and source_sheet_id is null
        order by created_at asc
        limit 1`,
      [scenario],
    );
    const existingCap = existingCapRes.rows[0] ?? null;

    const resolvedWorkDays =
      partWorkDays ?? rateOrNull(existingCap?.work_days_per_month ?? null);
    const resolvedEff =
      itemAvgEff ?? partAvgEff ?? rateOrNull(existingCap?.efficiency_rate ?? null);

    let resolvedHours: number | null = null;
    let resolvedMinutes: number | null = null;

    if (itemMaxHours != null) {
      resolvedHours = itemMaxHours;
      resolvedMinutes = rate(mul(mul(itemMaxHours, 60), resolvedEff ?? 1).toString());
    } else if (existingCap?.monthly_minutes != null) {
      resolvedHours = rateOrNull(existingCap.monthly_hours);
      resolvedMinutes = rateOrNull(existingCap.monthly_minutes);
    } else if (resolvedWorkDays != null) {
      resolvedHours = rate(mul(mul(resolvedWorkDays, partShifts ?? 1), 8).toString());
      resolvedMinutes = rate(mul(mul(resolvedHours, 60), resolvedEff ?? 1).toString());
    }

    const resolvedWorkbookId =
      workbookId ?? primaryCostModel?.source_workbook_id ?? existingCap?.source_workbook_id ?? null;

    let capacityModelId: string;
    if (existingCap) {
      capacityModelId = existingCap.id;
      await client.query(
        `update public.capacity_models
            set monthly_hours = $2,
                monthly_minutes = $3,
                work_days_per_month = $4,
                efficiency_rate = $5,
                source_workbook_id = coalesce($6, source_workbook_id)
          where id = $1`,
        [
          capacityModelId,
          resolvedHours,
          resolvedMinutes,
          resolvedWorkDays,
          resolvedEff,
          resolvedWorkbookId,
        ],
      );
    } else {
      const modelName = `Standart Kapasite Modeli (${scenario})`;
      const insCap = await client.query<{ id: string }>(
        `insert into public.capacity_models
           (name, scenario_type, monthly_hours, monthly_minutes, work_days_per_month, efficiency_rate, source_workbook_id)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id`,
        [
          modelName,
          scenario,
          resolvedHours,
          resolvedMinutes,
          resolvedWorkDays,
          resolvedEff,
          resolvedWorkbookId,
        ],
      );
      capacityModelId = insCap.rows[0].id;
    }

    capacityModelByScenario.set(scenario, capacityModelId);
    capacityMinutesByScenario.set(scenario, resolvedMinutes);

    for (const cm of scenarioCostModels) {
      await client.query(
        `update public.cost_models
            set capacity_model_id = $2
          where id = $1
            and capacity_model_id is distinct from $2`,
        [cm.id, capacityModelId],
      );
      await recomputeCostModelRollup(client, cm.id);
    }

    const allocRows: Array<{
      op: OperationType;
      machineCount: number;
      demand: number;
      available: number | null;
    }> = [
      {
        op: "torna",
        machineCount: tornaCount,
        demand: tornaDemand,
        available: resolvedMinutes,
      },
      {
        op: "freze",
        machineCount: frezeCount,
        demand: frezeDemand,
        available: resolvedMinutes,
      },
      {
        op: "total",
        machineCount: totalMachineCount,
        demand: totalDemand,
        available: resolvedMinutes,
      },
    ];

    for (const row of allocRows) {
      const m = v2UtilizationFields(row.demand, row.available);
      await client.query(
        `insert into public.machine_minute_allocations
           (capacity_model_id, operation_type, machine_count, demand_minutes, available_minutes,
            utilization_rate, idle_minutes, over_capacity_minutes,
            source_workbook_id, source_sheet_id, notes)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null, $10)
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
          capacityModelId,
          row.op,
          row.machineCount,
          row.demand,
          row.available,
          m.utilization,
          m.idle,
          m.over,
          resolvedWorkbookId,
          "Standart Import V2 aylık etkin kapasite ve parça operasyon yükü mutabakatı",
        ],
      );
    }
  }

  const allCostModelsRes = await client.query<{ id: string }>(
    `select id from public.cost_models
      order by case when scenario_type = 'normal' then 0 else 1 end, created_at asc`,
  );
  const profitability: ProfitabilityResult = { runsCreated: 0, needsReview: 0 };
  for (const cm of allCostModelsRes.rows) {
    const r = await calculatePartProfitabilityWithClient(client, cm.id);
    profitability.runsCreated += r.runsCreated;
    profitability.needsReview += r.needsReview;
  }

  return {
    capacityModelIds: [...capacityModelByScenario.values()],
    costModelIds: allCostModelsRes.rows.map((r) => r.id),
    profitability,
  };
}

export async function upsertCostModelManual(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<string> {
  const input = parseOrThrow(manualCostItemSchema, raw, "Maliyet kalemi");
  const client = await pool.connect();
  try {
    await client.query("begin");
    const capRes = await client.query<{ id: string }>(
      `select id from public.capacity_models order by created_at desc limit 1`,
    );
    const capacityId = capRes.rows[0]?.id ?? null;

    const modelRes = await client.query<{ id: string }>(
      `select id from public.cost_models
        where scenario_type = $1 and source_sheet_id is null
        order by created_at asc limit 1`,
      [input.scenarioType],
    );
    let costModelId: string;
    if ((modelRes.rowCount ?? 0) > 0) {
      costModelId = modelRes.rows[0].id;
    } else {
      const insModel = await client.query<{ id: string }>(
        `insert into public.cost_models
           (capacity_model_id, model_name, scenario_type)
         values ($1, $2, $3)
         returning id`,
        [capacityId, `Maliyet Modeli (${input.scenarioType})`, input.scenarioType],
      );
      costModelId = insModel.rows[0].id;
    }

    const existingItem = await client.query<{ id: string }>(
      `select id from public.cost_model_items
        where cost_model_id = $1
          and lower(cost_category) = lower($2)
          and source_row_id is null
        limit 1`,
      [costModelId, input.costCategory],
    );
    let itemId: string;
    if ((existingItem.rowCount ?? 0) > 0) {
      itemId = existingItem.rows[0].id;
      await client.query(
        `update public.cost_model_items
            set description = $2,
                monthly_amount = $3,
                staff_count = $4,
                monthly_work_hours = $5,
                efficiency_rate = $6,
                notes = $7
          where id = $1`,
        [
          itemId,
          input.description ?? null,
          input.monthlyAmount,
          input.staffCount ?? null,
          input.monthlyWorkHours ?? null,
          input.efficiencyRate ?? null,
          input.notes ?? null,
        ],
      );
    } else {
      const insItem = await client.query<{ id: string }>(
        `insert into public.cost_model_items
           (cost_model_id, scenario_type, cost_category, description, monthly_amount,
            currency, staff_count, monthly_work_hours, efficiency_rate, notes, created_by)
         values ($1,$2,$3,$4,$5,'TRY',$6,$7,$8,$9,$10)
         returning id`,
        [
          costModelId,
          input.scenarioType,
          input.costCategory,
          input.description ?? null,
          input.monthlyAmount,
          input.staffCount ?? null,
          input.monthlyWorkHours ?? null,
          input.efficiencyRate ?? null,
          input.notes ?? null,
          actorId,
        ],
      );
      itemId = insItem.rows[0].id;
    }

    await recomputeCostModelRollup(client, costModelId);
    await audit(client, {
      actor: actorId,
      action: "upsert_cost_model_item_manual",
      entityTable: "cost_model_items",
      entityId: itemId,
      after: {
        cost_model_id: costModelId,
        scenario_type: input.scenarioType,
        cost_category: input.costCategory,
        monthly_amount: input.monthlyAmount,
      },
    });
    await client.query("commit");
    await recalculateActivePartProfitability(pool, costModelId);
    return itemId;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

const manualMachineRoiSchema = z.object({
  name: z.string().trim().min(1, "Makine adı gerekli").max(160),
  machineCode: z.string().trim().max(80).optional(),
  machineType: z.enum(["torna", "freze", "other", "unknown"]).optional(),
  currency: z.enum(["TRY", "USD", "EUR", "GBP"]).optional(),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  purchaseCost: z.number().nonnegative().nullable().optional(),
  monthlyRevenue: z.number().nonnegative().nullable().optional(),
  monthlyOperatingCost: z.number().nonnegative().nullable().optional(),
  annualMaintenanceCost: z.number().nonnegative().nullable().optional(),
  utilizationRate: z.number().min(0).max(200).nullable().optional(),
  usefulLifeMonths: z.number().int().positive().nullable().optional(),
  snapshotYear: z.number().int().min(2000).max(2100).nullable().optional(),
  annualRevenue: z.number().nonnegative().nullable().optional(),
  annualCost: z.number().nonnegative().nullable().optional(),
  notes: z.string().trim().max(1000).optional(),
});

export async function upsertMachineRoiManual(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<string> {
  const input = parseOrThrow(manualMachineRoiSchema, raw, "Makine ROI");
  const personalTokens = ["maaş", "maas", "kira", "market", "okul", "aile", "şahsi", "sahsi", "kişisel", "kisisel"];
  const lowerName = input.name.toLocaleLowerCase("tr-TR");
  if (personalTokens.some((tok) => lowerName.includes(tok))) {
    throw new DomainError("VALIDATION", `'${input.name}' makine ekonomisi dışında kişisel/aile gideri içeriyor.`);
  }
  const utilNorm =
    input.utilizationRate == null
      ? null
      : input.utilizationRate > 2
        ? Number(decimal(input.utilizationRate).div(100).toFixed(4))
        : input.utilizationRate;

  const client = await pool.connect();
  try {
    await client.query("begin");
    const existing = await client.query<{
      id: string;
      purchase_cost: string | null;
      currency: string | null;
      monthly_revenue: string | null;
      monthly_operating_cost: string | null;
      annual_maintenance_cost: string | null;
      utilization_rate: string | null;
      useful_life_months: number | null;
    }>(
      `select id,
              purchase_cost::text as purchase_cost,
              currency,
              monthly_revenue::text as monthly_revenue,
              monthly_operating_cost::text as monthly_operating_cost,
              annual_maintenance_cost::text as annual_maintenance_cost,
              utilization_rate::text as utilization_rate,
              useful_life_months
         from public.machine_assets
        where lower(name) = lower($1)
        limit 1`,
      [input.name],
    );
    let machineId: string;
    const prevAsset = existing.rows[0] ?? null;
    if ((existing.rowCount ?? 0) > 0) {
      machineId = existing.rows[0]!.id;
      await client.query(
        `update public.machine_assets
            set machine_code = coalesce($2, machine_code),
                machine_type = coalesce($3, machine_type),
                currency = coalesce($4, currency),
                purchase_date = coalesce($5::date, purchase_date),
                purchase_cost = coalesce($6, purchase_cost),
                monthly_revenue = coalesce($7, monthly_revenue),
                monthly_operating_cost = coalesce($8, monthly_operating_cost),
                annual_maintenance_cost = coalesce($9, annual_maintenance_cost),
                utilization_rate = coalesce($10, utilization_rate),
                useful_life_months = coalesce($11, useful_life_months),
                notes = coalesce($12, notes)
          where id = $1`,
        [
          machineId,
          input.machineCode ?? null,
          input.machineType ?? null,
          input.currency ?? null,
          input.purchaseDate ?? null,
          input.purchaseCost ?? null,
          input.monthlyRevenue ?? null,
          input.monthlyOperatingCost ?? null,
          input.annualMaintenanceCost ?? null,
          utilNorm,
          input.usefulLifeMonths ?? null,
          input.notes ?? null,
        ],
      );
    } else {
      const ins = await client.query<{ id: string }>(
        `insert into public.machine_assets
           (name, machine_code, machine_type, purchase_date, purchase_cost, currency,
            monthly_revenue, monthly_operating_cost, annual_maintenance_cost,
            utilization_rate, useful_life_months, is_active, notes)
         values ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,true,$12)
         returning id`,
        [
          input.name,
          input.machineCode ?? null,
          input.machineType ?? null,
          input.purchaseDate ?? null,
          input.purchaseCost ?? null,
          input.currency ?? "TRY",
          input.monthlyRevenue ?? null,
          input.monthlyOperatingCost ?? null,
          input.annualMaintenanceCost ?? null,
          utilNorm,
          input.usefulLifeMonths ?? null,
          input.notes ?? null,
        ],
      );
      machineId = ins.rows[0]!.id;
    }

    const updatedAssetRes = await client.query<{
      purchase_cost: string | null;
      purchase_date: string | null;
      currency: string | null;
      monthly_revenue: string | null;
      monthly_operating_cost: string | null;
      annual_maintenance_cost: string | null;
      useful_life_months: number | null;
      notes: string | null;
    }>(
      `select purchase_cost::text as purchase_cost,
              to_char(purchase_date, 'YYYY-MM-DD') as purchase_date,
              coalesce(currency, 'TRY') as currency,
              monthly_revenue::text as monthly_revenue,
              monthly_operating_cost::text as monthly_operating_cost,
              annual_maintenance_cost::text as annual_maintenance_cost,
              useful_life_months,
              notes
         from public.machine_assets
        where id = $1`,
      [machineId],
    );
    const curAsset = updatedAssetRes.rows[0]!;
    const derivedLifeYears =
      curAsset.useful_life_months != null && curAsset.useful_life_months > 0
        ? Math.min(30, Math.max(1, Math.round(curAsset.useful_life_months / 12)))
        : null;
    const targetYear = input.snapshotYear ?? Number(istanbulDateISO().slice(0, 4));

    if (input.annualRevenue != null || input.annualCost != null) {
      const remaining =
        input.annualRevenue != null && input.annualCost != null
          ? money(decimal(input.annualRevenue).minus(input.annualCost).toString())
          : null;
      await client.query(
        `insert into public.machine_roi_snapshots
           (machine_asset_id, snapshot_year, revenue, cost, remaining, tax, net_after_tax,
            confidence, notes, useful_life_years,
            discount_rate_pct, annual_depreciation, tax_shield_amount,
            npv_try, irr_pct, discounted_payback_months)
         values ($1, $2, $3, $4, $5, null, $5, 'reviewed', $6, $7, null, null, null, null, null, null)
         on conflict (machine_asset_id, snapshot_year) do update
           set revenue = excluded.revenue,
               cost = excluded.cost,
               remaining = excluded.remaining,
               tax = null,
               net_after_tax = excluded.net_after_tax,
               confidence = 'reviewed',
               notes = coalesce(excluded.notes, public.machine_roi_snapshots.notes),
               useful_life_years = coalesce(excluded.useful_life_years, public.machine_roi_snapshots.useful_life_years),
               discount_rate_pct = null,
               annual_depreciation = null,
               tax_shield_amount = null,
               npv_try = null,
               irr_pct = null,
               discounted_payback_months = null`,
        [
          machineId,
          targetYear,
          input.annualRevenue ?? null,
          input.annualCost ?? null,
          remaining,
          input.notes ?? null,
          derivedLifeYears,
        ],
      );
    } else if (
      curAsset.monthly_revenue != null ||
      curAsset.monthly_operating_cost != null ||
      curAsset.annual_maintenance_cost != null
    ) {
      const assetCurrency = normalizeCurrency(curAsset.currency);
      const spotRates =
        assetCurrency !== "TRY"
          ? await loadFinanceAllocationSpotRatesToTry(client)
          : { TRY: { currency: "TRY", rate: 1, rateDate: null } };
      const evalRoi = evaluateMachineAnnualizedRoi({
        purchaseCost: curAsset.purchase_cost,
        monthlyRevenue: curAsset.monthly_revenue,
        monthlyOperatingCost: curAsset.monthly_operating_cost,
        annualMaintenanceCost: curAsset.annual_maintenance_cost,
        purchaseDate: curAsset.purchase_date,
        evaluationYear: targetYear,
        currency: assetCurrency,
        fxRateToTry: assetCurrency === "TRY" ? 1 : spotRates[assetCurrency]?.rate ?? null,
      });
      const snapNotes =
        [input.notes ?? curAsset.notes, evalRoi.comparisonNote]
          .filter((p): p is string => Boolean(p))
          .join(" · ") || null;

      await client.query(
        `insert into public.machine_roi_snapshots
           (machine_asset_id, snapshot_year, revenue, cost, remaining, tax, net_after_tax,
            confidence, notes, useful_life_years,
            discount_rate_pct, annual_depreciation, tax_shield_amount,
            npv_try, irr_pct, discounted_payback_months)
         values ($1, $2, $3, $4, $5, null, $5, $6, $7, $8, null, null, null, null, null, null)
         on conflict (machine_asset_id, snapshot_year) do update
           set revenue = excluded.revenue,
               cost = excluded.cost,
               remaining = excluded.remaining,
               tax = null,
               net_after_tax = excluded.net_after_tax,
               confidence = excluded.confidence,
               notes = excluded.notes,
               useful_life_years = coalesce(excluded.useful_life_years, public.machine_roi_snapshots.useful_life_years),
               discount_rate_pct = null,
               annual_depreciation = null,
               tax_shield_amount = null,
               npv_try = null,
               irr_pct = null,
               discounted_payback_months = null`,
        [
          machineId,
          targetYear,
          evalRoi.annualRevenueTry,
          evalRoi.annualCostTry,
          evalRoi.annualOperatingNetTry,
          evalRoi.snapshotConfidence,
          snapNotes,
          derivedLifeYears,
        ],
      );
    }

    await audit(client, {
      actor: actorId,
      action: "upsert_machine_roi_manual",
      entityTable: "machine_assets",
      entityId: machineId,
      before: prevAsset
        ? {
            purchase_cost: moneyOrNull(prevAsset.purchase_cost),
            currency: prevAsset.currency,
            monthly_revenue: moneyOrNull(prevAsset.monthly_revenue),
            monthly_operating_cost: moneyOrNull(prevAsset.monthly_operating_cost),
            annual_maintenance_cost: moneyOrNull(prevAsset.annual_maintenance_cost),
            utilization_rate: rateOrNull(prevAsset.utilization_rate),
            useful_life_months: prevAsset.useful_life_months,
          }
        : null,
      after: {
        name: input.name,
        purchase_cost: moneyOrNull(curAsset.purchase_cost),
        currency: curAsset.currency,
        monthly_revenue: moneyOrNull(curAsset.monthly_revenue),
        monthly_operating_cost: moneyOrNull(curAsset.monthly_operating_cost),
        annual_maintenance_cost: moneyOrNull(curAsset.annual_maintenance_cost),
        utilization_rate: utilNorm,
        useful_life_months: curAsset.useful_life_months,
        snapshot_year: targetYear,
        annual_revenue: input.annualRevenue ?? null,
        annual_cost: input.annualCost ?? null,
      },
    });
    await client.query("commit");
    return machineId;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/* ── 6) Wave 5B (F-49 + F-41): Tekil Parça, Tezgâh/Müşteri Dakika Tarifesi ve Katalog Ürünleri (products) ── */

export interface ProductionPartItem {
  id: string;
  partCode: string | null;
  partName: string;
  quantity: number | null;
  tornaMinutes: number | null;
  frezeMinutes: number | null;
  otherOperationMinutes: number | null;
  unitSalePrice: number | null;
  currency: string;
  notes: string | null;
  isManual: boolean;
}

export async function loadProductionParts(
  pool: Pool | PoolClient,
  limit = 200,
): Promise<ProductionPartItem[]> {
  try {
    const r = await pool.query<{
      id: string;
      part_code: string | null;
      part_name: string;
      quantity: number | null;
      torna_minutes: string | null;
      freze_minutes: string | null;
      other_operation_minutes: string | null;
      unit_sale_price: string | null;
      currency: string | null;
      notes: string | null;
      source_row_id: string | null;
    }>(
      `select id, part_code, part_name, quantity,
              torna_minutes, freze_minutes, other_operation_minutes,
              unit_sale_price, currency, notes, source_row_id
         from public.production_parts
        order by (source_row_id is null) desc, coalesce(part_code, part_name) asc
        limit $1`,
      [limit],
    );
    return r.rows.map((row) => ({
      id: row.id,
      partCode: row.part_code,
      partName: row.part_name,
      quantity: row.quantity,
      tornaMinutes: rateOrNull(row.torna_minutes),
      frezeMinutes: rateOrNull(row.freze_minutes),
      otherOperationMinutes: rateOrNull(row.other_operation_minutes),
      unitSalePrice: moneyOrNull(row.unit_sale_price),
      currency: row.currency ?? "TRY",
      notes: row.notes,
      isManual: row.source_row_id == null,
    }));
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

export interface CatalogProductItem {
  id: string;
  code: string;
  name: string;
  unit: string | null;
  unitCost: number | null;
  unitPrice: number | null;
  currency: string;
  isActive: boolean;
  notes: string | null;
  updatedAt: string | null;
}

export async function loadCatalogProducts(
  pool: Pool | PoolClient,
  limit = 200,
): Promise<CatalogProductItem[]> {
  try {
    const r = await pool
      .query<{
        id: string;
        code: string;
        name: string;
        unit: string | null;
        unit_cost?: string | null;
        unit_price?: string | null;
        currency?: string | null;
        is_active: boolean;
        notes: string | null;
        updated_at: string | null;
      }>(
        `select id, code, name, unit, unit_cost, unit_price, currency, is_active, notes,
                to_char(updated_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as updated_at
           from public.products
          order by is_active desc, code asc, name asc
          limit $1`,
        [limit],
      )
      .catch(async (err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === "42703") {
          return pool.query<{
            id: string;
            code: string;
            name: string;
            unit: string | null;
            unit_cost?: string | null;
            unit_price?: string | null;
            currency?: string | null;
            is_active: boolean;
            notes: string | null;
            updated_at: string | null;
          }>(
            `select id, code, name, unit, is_active, notes,
                    to_char(updated_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as updated_at
               from public.products
              order by is_active desc, code asc, name asc
              limit $1`,
            [limit],
          );
        }
        throw err;
      });
    return r.rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      unit: row.unit,
      unitCost: moneyOrNull(row.unit_cost ?? null),
      unitPrice: moneyOrNull(row.unit_price ?? null),
      currency: normalizeCurrency(row.currency ?? "TRY"),
      isActive: Boolean(row.is_active),
      notes: row.notes,
      updatedAt: row.updated_at,
    }));
  } catch (err: unknown) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

const manualProductionPartSchema = z.object({
  id: z.string().uuid("Geçerli parça kimliği gerekli").nullable().optional(),
  partCode: z.string().trim().max(120).nullable().optional(),
  partName: z.string().trim().min(1, "Parça adı gerekli").max(200),
  quantity: z.number().int().positive("Üretim adedi pozitif tam sayı olmalı"),
  tornaMinutes: z.number().nonnegative("Torna dakikası negatif olamaz").nullable().optional(),
  frezeMinutes: z.number().nonnegative("Freze dakikası negatif olamaz").nullable().optional(),
  otherOperationMinutes: z.number().nonnegative("Diğer operasyon dakikası negatif olamaz").nullable().optional(),
  unitSalePrice: z.number().nonnegative("Birim satış fiyatı negatif olamaz").nullable().optional(),
  currency: z.string().trim().min(3).max(8).default("TRY"),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export async function upsertProductionPartManual(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<string> {
  const input = parseOrThrow(manualProductionPartSchema, raw, "Üretim parçası");
  const normalizedCode = input.partCode && input.partCode.trim() !== "" ? input.partCode.trim() : null;
  const normalizedCurrency = (input.currency || "TRY").trim().toUpperCase();

  const client = await pool.connect();
  let partId: string;
  try {
    await client.query("begin");
    if (input.id) {
      const upd = await client.query<{ id: string }>(
        `update public.production_parts
            set part_code = $2,
                part_name = $3,
                quantity = $4,
                torna_minutes = $5,
                freze_minutes = $6,
                other_operation_minutes = $7,
                unit_sale_price = $8,
                currency = $9,
                notes = $10
          where id = $1
          returning id`,
        [
          input.id,
          normalizedCode,
          input.partName,
          input.quantity,
          input.tornaMinutes ?? null,
          input.frezeMinutes ?? null,
          input.otherOperationMinutes ?? null,
          input.unitSalePrice ?? null,
          normalizedCurrency,
          input.notes ?? null,
        ],
      );
      if ((upd.rowCount ?? 0) === 0) {
        throw new DomainError("NOT_FOUND", "Güncellenecek üretim parçası bulunamadı.");
      }
      partId = upd.rows[0].id;
    } else {
      const matchRes = normalizedCode
        ? await client.query<{ id: string }>(
            `select id from public.production_parts
              where lower(part_code) = lower($1)
              order by (source_row_id is null) desc, created_at asc
              limit 1`,
            [normalizedCode],
          )
        : await client.query<{ id: string }>(
            `select id from public.production_parts
              where lower(part_name) = lower($1) and source_row_id is null
              order by created_at asc
              limit 1`,
            [input.partName],
          );

      if ((matchRes.rowCount ?? 0) > 0) {
        partId = matchRes.rows[0].id;
        await client.query(
          `update public.production_parts
              set part_code = coalesce($2, part_code),
                  part_name = $3,
                  quantity = $4,
                  torna_minutes = $5,
                  freze_minutes = $6,
                  other_operation_minutes = $7,
                  unit_sale_price = $8,
                  currency = $9,
                  notes = coalesce($10, notes)
            where id = $1`,
          [
            partId,
            normalizedCode,
            input.partName,
            input.quantity,
            input.tornaMinutes ?? null,
            input.frezeMinutes ?? null,
            input.otherOperationMinutes ?? null,
            input.unitSalePrice ?? null,
            normalizedCurrency,
            input.notes ?? null,
          ],
        );
      } else {
        const ins = await client.query<{ id: string }>(
          `insert into public.production_parts
             (part_code, part_name, quantity, torna_minutes, freze_minutes,
              other_operation_minutes, unit_sale_price, currency, notes)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           returning id`,
          [
            normalizedCode,
            input.partName,
            input.quantity,
            input.tornaMinutes ?? null,
            input.frezeMinutes ?? null,
            input.otherOperationMinutes ?? null,
            input.unitSalePrice ?? null,
            normalizedCurrency,
            input.notes ?? null,
          ],
        );
        partId = ins.rows[0].id;
      }
    }

    await audit(client, {
      actor: actorId,
      action: "upsert_production_part_manual",
      entityTable: "production_parts",
      entityId: partId,
      after: {
        part_code: normalizedCode,
        part_name: input.partName,
        quantity: input.quantity,
        torna_minutes: input.tornaMinutes ?? null,
        freze_minutes: input.frezeMinutes ?? null,
        unit_sale_price: input.unitSalePrice ?? null,
        currency: normalizedCurrency,
      },
    });
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }

  await recalculateActivePartProfitability(pool);
  return partId;
}

const manualOperationRatesSchema = z.object({
  scenarioType: z.enum(["normal", "overtime", "custom"]).default("normal"),
  tornaRateTLPerMin: z.number().nonnegative("Torna TL/dk negatif olamaz").nullable().optional(),
  frezeRateTLPerMin: z.number().nonnegative("Freze TL/dk negatif olamaz").nullable().optional(),
  akonTornaTLPerMin: z.number().nonnegative("Kontrat Torna TL/dk negatif olamaz").nullable().optional(),
  akonFrezeTLPerMin: z.number().nonnegative("Kontrat Freze TL/dk negatif olamaz").nullable().optional(),
  effectiveMonthlyMinutes: z.number().positive("Etkin aylık dakika pozitif olmalı").nullable().optional(),
  rateYear: z.number().int().min(2000).max(2100).nullable().optional(),
});

export async function upsertOperationRatesManual(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<{ costModelId: string; capacityModelId: string }> {
  const input = parseOrThrow(manualOperationRatesSchema, raw, "Tezgâh dakika tarifesi");
  const isStale = input.rateYear != null && input.rateYear < new Date().getFullYear();

  const client = await pool.connect();
  let costModelId: string;
  let capacityModelId: string;
  try {
    await client.query("begin");

    const cmRes = await client.query<{
      id: string;
      capacity_model_id: string | null;
      total_fixed_cost: string | null;
      effective_monthly_minutes: string | null;
    }>(
      `select id, capacity_model_id, total_fixed_cost, effective_monthly_minutes
         from public.cost_models
        where scenario_type = $1
        order by (source_sheet_id is null) asc, created_at asc
        limit 1`,
      [input.scenarioType],
    );

    const existingCapRes = await client.query<{ id: string }>(
      `select id from public.capacity_models
        order by case when id = $1 then 0 else 1 end, created_at asc
        limit 1`,
      [cmRes.rows[0]?.capacity_model_id ?? null],
    );

    if ((existingCapRes.rowCount ?? 0) > 0) {
      capacityModelId = existingCapRes.rows[0].id;
      await client.query(
        `update public.capacity_models
            set torna_rate_tl_per_min = coalesce($2, torna_rate_tl_per_min),
                freze_rate_tl_per_min = coalesce($3, freze_rate_tl_per_min),
                monthly_minutes = coalesce($4, monthly_minutes),
                rate_year = coalesce($5, rate_year),
                is_stale_rate = case when $5::int is not null then $6 else is_stale_rate end
          where id = $1`,
        [
          capacityModelId,
          input.tornaRateTLPerMin ?? null,
          input.frezeRateTLPerMin ?? null,
          input.effectiveMonthlyMinutes ?? null,
          input.rateYear ?? null,
          isStale,
        ],
      );
    } else {
      const insCap = await client.query<{ id: string }>(
        `insert into public.capacity_models
           (name, scenario_type, monthly_minutes, torna_rate_tl_per_min, freze_rate_tl_per_min, rate_year, is_stale_rate)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id`,
        [
          `Kapasite Tarifesi (${input.scenarioType})`,
          input.scenarioType,
          input.effectiveMonthlyMinutes ?? null,
          input.tornaRateTLPerMin ?? null,
          input.frezeRateTLPerMin ?? null,
          input.rateYear ?? null,
          isStale,
        ],
      );
      capacityModelId = insCap.rows[0].id;
    }

    if ((cmRes.rowCount ?? 0) > 0) {
      costModelId = cmRes.rows[0].id;
      const totalFixed = moneyOrNull(cmRes.rows[0].total_fixed_cost);
      const effMin = input.effectiveMonthlyMinutes ?? rateOrNull(cmRes.rows[0].effective_monthly_minutes);
      const newBreakEven = breakEvenTLPerMin(totalFixed, effMin);
      await client.query(
        `update public.cost_models
            set capacity_model_id = coalesce(capacity_model_id, $2),
                akon_torna_tl_per_min = coalesce($3, akon_torna_tl_per_min),
                akon_freze_tl_per_min = coalesce($4, akon_freze_tl_per_min),
                effective_monthly_minutes = coalesce($5, effective_monthly_minutes),
                break_even_tl_per_min = coalesce($6, break_even_tl_per_min),
                break_even_torna_tl_per_min = coalesce($6, break_even_torna_tl_per_min),
                break_even_freze_tl_per_min = coalesce($6, break_even_freze_tl_per_min)
          where id = $1`,
        [
          costModelId,
          capacityModelId,
          input.akonTornaTLPerMin ?? null,
          input.akonFrezeTLPerMin ?? null,
          input.effectiveMonthlyMinutes ?? null,
          newBreakEven,
        ],
      );
    } else {
      const insCm = await client.query<{ id: string }>(
        `insert into public.cost_models
           (capacity_model_id, model_name, scenario_type, effective_monthly_minutes,
            akon_torna_tl_per_min, akon_freze_tl_per_min)
         values ($1, $2, $3, $4, $5, $6)
         returning id`,
        [
          capacityModelId,
          `Maliyet Modeli (${input.scenarioType})`,
          input.scenarioType,
          input.effectiveMonthlyMinutes ?? null,
          input.akonTornaTLPerMin ?? null,
          input.akonFrezeTLPerMin ?? null,
        ],
      );
      costModelId = insCm.rows[0].id;
    }

    await audit(client, {
      actor: actorId,
      action: "upsert_operation_rates_manual",
      entityTable: "cost_models",
      entityId: costModelId,
      after: {
        capacity_model_id: capacityModelId,
        scenario_type: input.scenarioType,
        torna_rate_tl_per_min: input.tornaRateTLPerMin ?? null,
        freze_rate_tl_per_min: input.frezeRateTLPerMin ?? null,
        akon_torna_tl_per_min: input.akonTornaTLPerMin ?? null,
        akon_freze_tl_per_min: input.akonFrezeTLPerMin ?? null,
        effective_monthly_minutes: input.effectiveMonthlyMinutes ?? null,
        rate_year: input.rateYear ?? null,
      },
    });
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }

  await recalculateActivePartProfitability(pool, costModelId);
  return { costModelId, capacityModelId };
}

const manualCatalogProductSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  code: z.string().trim().min(1, "Ürün kodu gerekli").max(80),
  name: z.string().trim().min(1, "Ürün adı gerekli").max(200),
  unit: z.string().trim().max(40).nullable().optional(),
  isActive: z.boolean().default(true),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export async function upsertCatalogProductManual(
  pool: Pool,
  raw: unknown,
  actorId: string,
): Promise<string> {
  const input = parseOrThrow(manualCatalogProductSchema, raw, "Katalog ürünü");
  const client = await pool.connect();
  try {
    await client.query("begin");
    let productId: string;
    if (input.id) {
      const upd = await client.query<{ id: string }>(
        `update public.products
            set code = $2,
                name = $3,
                unit = $4,
                is_active = $5,
                notes = $6,
                updated_at = now()
          where id = $1
          returning id`,
        [input.id, input.code, input.name, input.unit ?? null, input.isActive, input.notes ?? null],
      );
      if ((upd.rowCount ?? 0) === 0) {
        throw new DomainError("NOT_FOUND", "Güncellenecek katalog ürünü bulunamadı.");
      }
      productId = upd.rows[0].id;
    } else {
      const ins = await client.query<{ id: string }>(
        `insert into public.products (code, name, unit, is_active, notes)
         values ($1, $2, $3, $4, $5)
         on conflict (code) do update
           set name = excluded.name,
               unit = excluded.unit,
               is_active = excluded.is_active,
               notes = excluded.notes,
               updated_at = now()
         returning id`,
        [input.code, input.name, input.unit ?? null, input.isActive, input.notes ?? null],
      );
      productId = ins.rows[0].id;
    }

    await audit(client, {
      actor: actorId,
      action: "upsert_catalog_product",
      entityTable: "products",
      entityId: productId,
      after: {
        code: input.code,
        name: input.name,
        unit: input.unit ?? null,
        is_active: input.isActive,
      },
    });
    await client.query("commit");
    return productId;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}
