// Faz 30 — costing engine: allocation-rule configuration and the profitability/working-capital
// read models.
//
// The only mutation is the allocation rule itself, which is configuration: changing it changes how
// overhead is PRESENTED, never a recorded amount. It is still audited, because "who re-based
// allocation the month our worst cost centre suddenly looked profitable" is exactly what an audit
// trail is for.
//
// Does not import @/lib/ai — the one-directional rule, re-proved by the gate's negative control.

import type { Pool } from "pg";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { DomainError } from "@/lib/domain-error";
import { decimal, money, moneyOrNull, mul, rateOrNull, sumDecimal } from "@/lib/money";
import {
  convertAmountToTry,
  loadLatestSpotRatesToTry,
  normalizeCurrency,
  type SpotRateMap,
} from "@/lib/production/fx-rates";
import { parseOrThrow } from "@/lib/validation";
import { cashCycle, cycleVerdict, profitability, type CostKind } from "./rules";

export const updateAllocationRuleSchema = z.object({
  code: z.string().trim().min(1),
  allocationBasis: z.enum([
    "machine_minutes", "revenue_share", "direct_cost", "equal_split", "fixed_percent",
  ]),
  fixedPercent: z.number().min(0).max(1).nullable().optional(),
  isActive: z.boolean(),
  notes: z.string().trim().max(500).optional(),
});

export interface AllocationRule {
  id: string;
  code: string;
  description: string;
  costKind: CostKind;
  allocationBasis: string;
  fixedPercent: number | null;
  costCenterId: string | null;
  departmentId: string | null;
  projectId: string | null;
  isActive: boolean;
}

export async function loadAllocationRules(pool: Pool): Promise<AllocationRule[]> {
  const r = await pool.query(
    `select id, code, description, cost_kind, allocation_basis, fixed_percent,
            cost_center_id, department_id, project_id, is_active
     from public.cost_allocation_rules order by cost_kind, code`);
  return r.rows.map((x) => ({
    id: x.id,
    code: x.code,
    description: x.description,
    costKind: x.cost_kind as CostKind,
    allocationBasis: x.allocation_basis,
    fixedPercent: rateOrNull(x.fixed_percent),
    costCenterId: (x.cost_center_id as string | null) ?? null,
    departmentId: (x.department_id as string | null) ?? null,
    projectId: (x.project_id as string | null) ?? null,
    isActive: Boolean(x.is_active),
  }));
}

/**
 * Change how a cost kind is allocated.
 *
 * The cost kind and its dimension targets are NOT editable here: they decide which column the
 * scope CHECK requires and which unique index slot the rule occupies. A different kind is a
 * different rule, not an edit to this one.
 */
export async function updateAllocationRule(pool: Pool, raw: unknown, actorId: string): Promise<void> {
  const input = parseOrThrow(updateAllocationRuleSchema, raw, "Dağıtım kuralı");
  if (input.allocationBasis === "fixed_percent" && input.fixedPercent == null) {
    // Enforced by the CHECK too; saying it here turns a constraint violation into a sentence.
    throw new DomainError("Sabit yüzde tabanı için yüzde değeri zorunlu.");
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const before = await client.query(
      `select id, allocation_basis, fixed_percent, is_active
       from public.cost_allocation_rules where code=$1 for update`, [input.code]);
    if (before.rowCount === 0) throw new DomainError("Dağıtım kuralı bulunamadı.");
    const row = before.rows[0];

    await client.query(
      `update public.cost_allocation_rules
         set allocation_basis = $2,
             fixed_percent = case when $2::text = 'fixed_percent' then $3::numeric else null::numeric end,
             is_active = $4,
             notes = coalesce($5, notes)
       where code = $1`,
      [input.code, input.allocationBasis, input.fixedPercent ?? null, input.isActive,
       input.notes ?? null]);

    await audit(client, {
      actor: actorId, action: "update_cost_allocation_rule",
      entityTable: "cost_allocation_rules", entityId: row.id,
      before: {
        allocationBasis: row.allocation_basis,
        fixedPercent: rateOrNull(row.fixed_percent),
        isActive: row.is_active,
      },
      after: {
        allocationBasis: input.allocationBasis,
        fixedPercent: input.fixedPercent ?? null,
        isActive: input.isActive,
        // Recorded explicitly: re-basing changes presentation, never a recorded amount.
        changesRecordedAmounts: false, automated: false,
      },
    });
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/* ── reads (TCMB FX-safe consolidation & BLANK != ZERO discipline) ─────────────────────── */

interface RawCurrencyBucketRow {
  currency: string | null;
  revenue: string | number | null;
  cost: string | number | null;
  salesCount: number;
  purchaseCount: number;
}

interface ConsolidatedTryMetrics {
  currency: string;
  currencies: string[];
  revenue: number | null;
  directCost: number | null;
  margin: number | null;
  marginRate: number | null;
  salesInvoiceCount: number;
  purchaseInvoiceCount: number;
  invoiceCount: number;
  confidence: "estimated" | "needs_review";
  missingFxRate: boolean;
  missingFxCurrencies: string[];
}

function consolidateBucketsToTry(
  buckets: ReadonlyArray<RawCurrencyBucketRow>,
  spotRates: SpotRateMap,
): ConsolidatedTryMetrics {
  let revSumDec = decimal(0);
  let costSumDec = decimal(0);
  let hasKnownRev = false;
  let hasKnownCost = false;
  let missingRevFx = false;
  let missingCostFx = false;
  let salesInvoiceCount = 0;
  let purchaseInvoiceCount = 0;
  const currencySet = new Set<string>();
  const missingFxSet = new Set<string>();

  for (const b of buckets) {
    salesInvoiceCount += b.salesCount;
    purchaseInvoiceCount += b.purchaseCount;
    const ccy = b.currency ? normalizeCurrency(b.currency) : "TRY";
    if (b.currency) currencySet.add(ccy);

    if (b.revenue != null) {
      const conv = convertAmountToTry(b.revenue, ccy, spotRates);
      if (conv.missingFxRate) {
        missingRevFx = true;
        missingFxSet.add(ccy);
      } else if (conv.amountTry !== null) {
        revSumDec = revSumDec.plus(conv.amountTry);
        hasKnownRev = true;
      }
    }

    if (b.cost != null) {
      const conv = convertAmountToTry(b.cost, ccy, spotRates);
      if (conv.missingFxRate) {
        missingCostFx = true;
        missingFxSet.add(ccy);
      } else if (conv.amountTry !== null) {
        costSumDec = costSumDec.plus(conv.amountTry);
        hasKnownCost = true;
      }
    }
  }

  // DEC-F04-04 & G06: if any invoice on the revenue/cost axis is in an unrated foreign currency,
  // never drop it silently or sum it 1:1 into TRY — leave that axis null ("needs_review").
  const revenue = !hasKnownRev || missingRevFx ? null : money(revSumDec);
  const directCost = !hasKnownCost || missingCostFx ? null : money(costSumDec);
  const prof = profitability(revenue, directCost);
  const missingFxCurrencies = [...missingFxSet].sort();
  const missingFxRate = missingFxCurrencies.length > 0;
  const currencies = [...currencySet].sort();
  const primaryCurrency = currencies.length === 1 ? currencies[0]! : "TRY";

  return {
    currency: primaryCurrency,
    currencies,
    revenue,
    directCost,
    margin: prof.margin,
    marginRate: prof.marginRate,
    salesInvoiceCount,
    purchaseInvoiceCount,
    invoiceCount: salesInvoiceCount + purchaseInvoiceCount,
    confidence: missingFxRate ? "needs_review" : prof.confidence,
    missingFxRate,
    missingFxCurrencies,
  };
}

function compareMarginNullsLast(a: number | null, b: number | null, tieA: string, tieB: string): number {
  if (a === null && b === null) return tieA.localeCompare(tieB, "tr");
  if (a === null) return 1;
  if (b === null) return -1;
  if (a !== b) return a - b;
  return tieA.localeCompare(tieB, "tr");
}

export async function loadCostCenterProfitability(pool: Pool) {
  const r = await pool.query(
    `select cost_center_id, cost_center_code, cost_center_name, currency,
            revenue, direct_cost, margin, margin_rate,
            sales_invoice_count, purchase_invoice_count, confidence
     from public.profitability_by_cost_center
     order by cost_center_name, currency nulls last`);
  const hasForeign = r.rows.some(
    (x) => x.currency != null && normalizeCurrency(x.currency) !== "TRY",
  );
  const spotRates = hasForeign
    ? await loadLatestSpotRatesToTry(pool)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  const grouped = new Map<
    string,
    { id: string; code: string; name: string; buckets: RawCurrencyBucketRow[] }
  >();
  for (const x of r.rows) {
    const key = String(x.cost_center_id);
    let g = grouped.get(key);
    if (!g) {
      g = {
        id: key,
        code: String(x.cost_center_code),
        name: String(x.cost_center_name),
        buckets: [],
      };
      grouped.set(key, g);
    }
    g.buckets.push({
      currency: x.currency ?? null,
      revenue: x.revenue,
      cost: x.direct_cost,
      salesCount: Number(x.sales_invoice_count ?? 0),
      purchaseCount: Number(x.purchase_invoice_count ?? 0),
    });
  }

  return [...grouped.values()]
    .map((g) => {
      const m = consolidateBucketsToTry(g.buckets, spotRates);
      return {
        costCenterId: g.id,
        code: g.code,
        name: g.name,
        currency: m.currency,
        currencies: m.currencies,
        revenue: m.revenue,
        directCost: m.directCost,
        margin: m.margin,
        marginRate: m.marginRate,
        salesInvoiceCount: m.salesInvoiceCount,
        purchaseInvoiceCount: m.purchaseInvoiceCount,
        confidence: m.confidence as string,
        missingFxRate: m.missingFxRate,
        missingFxCurrencies: m.missingFxCurrencies,
      };
    })
    .sort((a, b) => compareMarginNullsLast(a.margin, b.margin, a.name, b.name));
}

export async function loadProjectProfitability(pool: Pool) {
  const r = await pool.query(
    `select project_id, project_code, project_name, currency,
            revenue, direct_cost, margin, margin_rate, invoice_count
     from public.profitability_by_project
     order by project_name, currency nulls last`);
  const hasForeign = r.rows.some(
    (x) => x.currency != null && normalizeCurrency(x.currency) !== "TRY",
  );
  const spotRates = hasForeign
    ? await loadLatestSpotRatesToTry(pool)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  const grouped = new Map<
    string,
    { id: string; code: string; name: string; buckets: RawCurrencyBucketRow[]; totalInvoices: number }
  >();
  for (const x of r.rows) {
    const key = String(x.project_id);
    let g = grouped.get(key);
    if (!g) {
      g = {
        id: key,
        code: String(x.project_code),
        name: String(x.project_name),
        buckets: [],
        totalInvoices: 0,
      };
      grouped.set(key, g);
    }
    const invCount = Number(x.invoice_count ?? 0);
    g.totalInvoices += invCount;
    g.buckets.push({
      currency: x.currency ?? null,
      revenue: x.revenue,
      cost: x.direct_cost,
      salesCount: x.revenue != null ? 1 : 0,
      purchaseCount: x.direct_cost != null ? 1 : 0,
    });
  }

  return [...grouped.values()]
    .map((g) => {
      const m = consolidateBucketsToTry(g.buckets, spotRates);
      return {
        projectId: g.id,
        code: g.code,
        name: g.name,
        currency: m.currency,
        currencies: m.currencies,
        revenue: m.revenue,
        directCost: m.directCost,
        margin: m.margin,
        marginRate: m.marginRate,
        invoiceCount: g.totalInvoices,
        confidence: m.confidence,
        missingFxRate: m.missingFxRate,
        missingFxCurrencies: m.missingFxCurrencies,
      };
    })
    .sort((a, b) => compareMarginNullsLast(a.margin, b.margin, a.name, b.name));
}

export async function loadPartyProfitability(pool: Pool, limit = 100) {
  const r = await pool.query(
    `select party_id, party_name, party_type, currency,
            revenue_from_party, cost_to_party, net_contribution,
            sales_invoice_count, purchase_invoice_count, observed_role
     from public.profitability_by_party
     where observed_role <> 'no_activity'
     order by party_name, currency nulls last`);
  const hasForeign = r.rows.some(
    (x) => x.currency != null && normalizeCurrency(x.currency) !== "TRY",
  );
  const spotRates = hasForeign
    ? await loadLatestSpotRatesToTry(pool)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  const grouped = new Map<
    string,
    { id: string; name: string; partyType: string; buckets: RawCurrencyBucketRow[] }
  >();
  for (const x of r.rows) {
    const key = String(x.party_id);
    let g = grouped.get(key);
    if (!g) {
      g = {
        id: key,
        name: String(x.party_name),
        partyType: String(x.party_type),
        buckets: [],
      };
      grouped.set(key, g);
    }
    g.buckets.push({
      currency: x.currency ?? null,
      revenue: x.revenue_from_party,
      cost: x.cost_to_party,
      salesCount: Number(x.sales_invoice_count ?? 0),
      purchaseCount: Number(x.purchase_invoice_count ?? 0),
    });
  }

  return [...grouped.values()]
    .map((g) => {
      const m = consolidateBucketsToTry(g.buckets, spotRates);
      const observedRole =
        m.salesInvoiceCount > 0 && m.purchaseInvoiceCount > 0
          ? "both"
          : m.salesInvoiceCount > 0
            ? "customer"
            : m.purchaseInvoiceCount > 0
              ? "supplier"
              : "no_activity";
      return {
        partyId: g.id,
        name: g.name,
        partyType: g.partyType,
        currency: m.currency,
        currencies: m.currencies,
        revenue: m.revenue,
        cost: m.directCost,
        netContribution: m.margin,
        marginRate: m.marginRate,
        salesInvoiceCount: m.salesInvoiceCount,
        purchaseInvoiceCount: m.purchaseInvoiceCount,
        observedRole,
        confidence: m.confidence,
        missingFxRate: m.missingFxRate,
        missingFxCurrencies: m.missingFxCurrencies,
      };
    })
    .sort((a, b) => compareMarginNullsLast(a.netContribution, b.netContribution, a.name, b.name))
    .slice(0, limit);
}

export interface ProductProfitabilityItem {
  productId: string;
  code: string;
  name: string;
  unit: string | null;
  currency: string;
  nativeUnitCost: number | null;
  nativeUnitPrice: number | null;
  unitCostTry: number | null;
  unitPriceTry: number | null;
  unitMarginTry: number | null;
  unitMarginRate: number | null;
  invoicedRevenueTry: number | null;
  invoicedCostTry: number | null;
  invoicedMarginTry: number | null;
  invoicedMarginRate: number | null;
  salesLineCount: number;
  purchaseLineCount: number;
  isActive: boolean;
  confidence: "estimated" | "needs_review";
  missingFxRate: boolean;
  missingFxCurrencies: string[];
}

/**
 * Product profitability (`10_URUNLER` + `invoice_lines` linked to `product_id`):
 * - Computes standard unit margin (`unitPriceTry - unitCostTry`) with `BLANK != ZERO` (`NULL` cost
 *   or `NULL` price yields `unitMarginTry = null`, `confidence = "needs_review"`).
 * - Converts foreign-currency catalog prices/costs and invoice lines via TCMB spot snapshots;
 *   never sums or displays foreign currencies 1:1 as TRY.
 */
export async function loadProductProfitability(pool: Pool): Promise<ProductProfitabilityItem[]> {
  const [prodRes, linesRes] = await Promise.all([
    pool
      .query<{
        id: string;
        code: string;
        name: string;
        unit: string | null;
        unit_cost: string | null;
        unit_price: string | null;
        currency: string | null;
        is_active: boolean;
      }>(
        `select id::text as id, code, name, unit,
                unit_cost::text as unit_cost,
                unit_price::text as unit_price,
                coalesce(currency, 'TRY') as currency,
                is_active
           from public.products
          order by is_active desc, code asc, name asc`,
      )
      .then((r) => ({ rows: r.rows }))
      .catch(async (err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === "42703") {
          const fallback = await pool.query<{
            id: string;
            code: string;
            name: string;
            unit: string | null;
            unit_cost: string | null;
            unit_price: string | null;
            currency: string | null;
            is_active: boolean;
          }>(
            `select id::text as id, code, name, unit,
                    null::text as unit_cost,
                    null::text as unit_price,
                    'TRY'::text as currency,
                    is_active
               from public.products
              order by is_active desc, code asc, name asc`,
          );
          return { rows: fallback.rows };
        }
        if (code === "42P01") return { rows: [] };
        throw err;
      }),
    pool
      .query<{
        product_id: string;
        direction: string;
        currency: string | null;
        net_sum: string | null;
        line_count: number;
      }>(
        `select il.product_id::text as product_id,
                i.direction,
                coalesce(i.currency, 'TRY') as currency,
                sum(coalesce(il.net_amount, il.gross_amount - coalesce(il.tax_amount, 0)))::numeric(16,2)::text as net_sum,
                count(*)::int as line_count
           from public.invoice_lines il
           join public.invoices i on i.id = il.invoice_id
          where il.product_id is not null
            and i.status <> 'cancelled'
          group by il.product_id, i.direction, coalesce(i.currency, 'TRY')`,
      )
      .then((r) => ({ rows: r.rows }))
      .catch((err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === "42P01" || code === "42703") return { rows: [] };
        throw err;
      }),
  ]);

  const hasForeign =
    prodRes.rows.some((p) => normalizeCurrency(p.currency) !== "TRY") ||
    linesRes.rows.some((l) => normalizeCurrency(l.currency) !== "TRY");
  const spotRates = hasForeign
    ? await loadLatestSpotRatesToTry(pool)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  const lineBucketsByProduct = new Map<string, RawCurrencyBucketRow[]>();
  for (const lr of linesRes.rows) {
    const arr = lineBucketsByProduct.get(lr.product_id) ?? [];
    arr.push({
      currency: lr.currency,
      revenue: lr.direction === "sales" ? lr.net_sum : null,
      cost: lr.direction === "purchase" ? lr.net_sum : null,
      salesCount: lr.direction === "sales" ? Number(lr.line_count ?? 0) : 0,
      purchaseCount: lr.direction === "purchase" ? Number(lr.line_count ?? 0) : 0,
    });
    lineBucketsByProduct.set(lr.product_id, arr);
  }

  return prodRes.rows.map((p) => {
    const ccy = normalizeCurrency(p.currency);
    const nativeUnitCost = moneyOrNull(p.unit_cost);
    const nativeUnitPrice = moneyOrNull(p.unit_price);

    const costConv = convertAmountToTry(p.unit_cost, ccy, spotRates);
    const priceConv = convertAmountToTry(p.unit_price, ccy, spotRates);
    const unitProf = profitability(priceConv.amountTry, costConv.amountTry);

    const invConsolidation = consolidateBucketsToTry(
      lineBucketsByProduct.get(p.id) ?? [],
      spotRates,
    );

    const missingFxSet = new Set<string>(invConsolidation.missingFxCurrencies);
    if (costConv.missingFxRate || priceConv.missingFxRate) {
      missingFxSet.add(ccy);
    }
    const missingFxCurrencies = [...missingFxSet].sort();
    const missingFxRate = missingFxCurrencies.length > 0;
    const confidence: "estimated" | "needs_review" =
      missingFxRate || unitProf.confidence === "needs_review" ? "needs_review" : "estimated";

    return {
      productId: p.id,
      code: p.code,
      name: p.name,
      unit: p.unit,
      currency: ccy,
      nativeUnitCost,
      nativeUnitPrice,
      unitCostTry: costConv.amountTry,
      unitPriceTry: priceConv.amountTry,
      unitMarginTry: unitProf.margin,
      unitMarginRate: unitProf.marginRate,
      invoicedRevenueTry: invConsolidation.revenue,
      invoicedCostTry: invConsolidation.directCost,
      invoicedMarginTry: invConsolidation.margin,
      invoicedMarginRate: invConsolidation.marginRate,
      salesLineCount: invConsolidation.salesInvoiceCount,
      purchaseLineCount: invConsolidation.purchaseInvoiceCount,
      isActive: Boolean(p.is_active),
      confidence,
      missingFxRate,
      missingFxCurrencies,
    };
  });
}

export interface OverheadPoolAndInventorySnapshot {
  inventoryItemCount: number;
  inventoryValueTry: number;
  inventoryMissingFxCount: number;
  indirectOverheadPoolTry: number;
  postedOverheadEntryCount: number;
}

/**
 * Loads the unallocated shared TDHP 730/760/770 indirect overhead pool (`cost_center_id IS NULL`)
 * from `management_journal_entries` (`status IN ('posted', 'reversed')`, `source_type <> 'period_closing'`)
 * so `G10` storno reversals net to `0.00 TRY` and closed periods preserve their actual expenses,
 * alongside TCMB FX-safe `inventory_items` valuation.
 */
export async function loadOverheadPoolAndInventorySnapshot(
  pool: Pool,
): Promise<OverheadPoolAndInventorySnapshot> {
  const [invRes, ovhRes] = await Promise.all([
    pool
      .query<{ on_hand_qty: string; standard_unit_cost: string; currency: string | null }>(
        `select on_hand_qty::text as on_hand_qty,
                standard_unit_cost::text as standard_unit_cost,
                coalesce(currency, 'TRY') as currency
           from public.inventory_items
          where is_active = true`,
      )
      .catch(() => ({ rows: [] as Array<{ on_hand_qty: string; standard_unit_cost: string; currency: string | null }> })),
    pool
      .query<{ indirect_pool_try: string | null; posted_entry_count: number | string }>(
        `select coalesce(sum(coalesce(jl.debit_try, 0) - coalesce(jl.credit_try, 0)), 0)::numeric(16,2)::text as indirect_pool_try,
                count(distinct je.id) filter (
                  where je.status = 'posted' and je.source_type not in ('reversal', 'period_closing')
                )::int as posted_entry_count
           from public.management_journal_lines jl
           join public.management_journal_entries je on je.id = jl.entry_id
           join public.management_accounts la on la.id = jl.account_id
          where je.status in ('posted', 'reversed')
            and je.source_type <> 'period_closing'
            and la.is_active = true
            and jl.cost_center_id is null
            and (
              la.tdhp_root_code in ('730', '760', '770')
              or la.code like '730%'
              or la.code like '760%'
              or la.code like '770%'
            )`,
      )
      .catch(() => ({ rows: [{ indirect_pool_try: "0", posted_entry_count: 0 }] })),
  ]);

  const hasForeignInv = invRes.rows.some((r) => normalizeCurrency(r.currency) !== "TRY");
  const spotRates = hasForeignInv
    ? await loadLatestSpotRatesToTry(pool)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

  const invValuesTry: number[] = [];
  let inventoryMissingFxCount = 0;
  for (const row of invRes.rows) {
    const qty = rateOrNull(row.on_hand_qty) ?? 0;
    const unitCost = rateOrNull(row.standard_unit_cost) ?? 0;
    if (qty <= 0 || unitCost <= 0) continue;
    const nativeVal = money(mul(qty, unitCost));
    const conv = convertAmountToTry(nativeVal, row.currency, spotRates);
    if (conv.missingFxRate) {
      inventoryMissingFxCount++;
    } else if (conv.amountTry !== null) {
      invValuesTry.push(conv.amountTry);
    }
  }

  const rawPool = moneyOrNull(ovhRes.rows[0]?.indirect_pool_try ?? null) ?? 0;
  return {
    inventoryItemCount: invRes.rows.length,
    inventoryValueTry: money(sumDecimal(invValuesTry)),
    inventoryMissingFxCount,
    indirectOverheadPoolTry: rawPool > 0 ? rawPool : 0,
    postedOverheadEntryCount: Number(ovhRes.rows[0]?.posted_entry_count ?? 0),
  };
}

/** Departments, which cannot be measured — the reason travels with the row. */
export async function loadDepartmentProfitability(pool: Pool) {
  const r = await pool.query(
    `select department_id, department_code, department_name,
            revenue, direct_cost, margin, unmeasurable_reason, note
     from public.profitability_by_department order by department_name`);
  return r.rows.map((x) => ({
    departmentId: x.department_id, code: x.department_code, name: x.department_name,
    revenue: moneyOrNull(x.revenue),
    directCost: moneyOrNull(x.direct_cost),
    margin: moneyOrNull(x.margin),
    unmeasurableReason: x.unmeasurable_reason as string | null,
    note: x.note as string | null,
  }));
}

export async function loadMachineProfitability(pool: Pool) {
  const r = await pool.query(
    `select machine_id, machine_name, machine_type, purchase_cost, snapshot_year,
            revenue, cost, margin, margin_rate, net_after_tax, roi_rate, confidence
     from public.profitability_by_machine order by machine_name, snapshot_year`);
  return r.rows.map((x) => ({
    machineId: x.machine_id, name: x.machine_name, machineType: x.machine_type,
    purchaseCost: moneyOrNull(x.purchase_cost),
    snapshotYear: x.snapshot_year == null ? null : Number(x.snapshot_year),
    revenue: moneyOrNull(x.revenue), cost: moneyOrNull(x.cost),
    margin: moneyOrNull(x.margin), marginRate: rateOrNull(x.margin_rate),
    netAfterTax: moneyOrNull(x.net_after_tax), roiRate: rateOrNull(x.roi_rate),
    confidence: x.confidence as string,
  }));
}

export async function loadCompanyProfitability(pool: Pool) {
  const r = await pool.query(
    `select currency, to_char(period_start,'YYYY-MM-DD') as period_start,
            revenue, direct_cost, margin, invoice_count, undimensioned_invoice_count
     from public.profitability_company order by period_start`);
  return r.rows.map((x) => ({
    currency: x.currency, periodStart: x.period_start,
    revenue: moneyOrNull(x.revenue), directCost: moneyOrNull(x.direct_cost),
    margin: moneyOrNull(x.margin),
    invoiceCount: Number(x.invoice_count),
    // Surfaced so a rollup resting on undimensioned invoices says so.
    undimensionedInvoiceCount: Number(x.undimensioned_invoice_count),
  }));
}

export interface WorkingCapital {
  receivablesOpen: number | null;
  payablesOpen: number | null;
  dsoDays: number | null;
  dpoDays: number | null;
  dioDays: number | null;
  dioUnmeasurableReason: string | null;
  cashConversionCycleDays: number | null;
  cccUnmeasurableReason: string | null;
  cycleExcludingInventory: number | null;
  verdict: ReturnType<typeof cycleVerdict>;
}

/**
 * The working-capital position.
 *
 * The SQL already computes the cycle; this recomputes it through `cashCycle` from the same three
 * terms and returns the APPLICATION's answer. Two independent computations over one set of facts —
 * the pattern Faz 26/27/28 used, and the gate fails if they disagree.
 */
export async function loadWorkingCapital(pool: Pool): Promise<WorkingCapital | null> {
  const r = await pool.query(
    `select receivables_open, payables_open, dso_days, dpo_days, dio_days,
            dio_unmeasurable_reason, cash_conversion_cycle_days, ccc_unmeasurable_reason,
            cash_cycle_excluding_inventory
     from public.working_capital_metrics limit 1`);
  if (r.rowCount === 0) return null;
  const x = r.rows[0];
  const dsoDays = x.dso_days == null ? null : Number(x.dso_days);
  const dpoDays = x.dpo_days == null ? null : Number(x.dpo_days);
  const dioDays = x.dio_days == null ? null : Number(x.dio_days);
  const cycle = cashCycle(dsoDays, dioDays, dpoDays);
  return {
    receivablesOpen: moneyOrNull(x.receivables_open),
    payablesOpen: moneyOrNull(x.payables_open),
    dsoDays,
    dpoDays,
    dioDays,
    dioUnmeasurableReason: x.dio_unmeasurable_reason as string | null,
    cashConversionCycleDays: cycle.cashConversionCycleDays,
    cccUnmeasurableReason: cycle.unmeasurableReason,
    cycleExcludingInventory: cycle.cycleExcludingInventory,
    verdict: cycleVerdict(cycle.cycleExcludingInventory),
  };
}

export async function loadWorkingCapitalTrend(pool: Pool) {
  const r = await pool.query(
    `select to_char(period_start,'YYYY-MM-DD') as period_start,
            receivables_open, payables_open, dso_days, dpo_days, dio_days,
            cash_cycle_excluding_inventory
     from public.working_capital_trend order by period_start`);
  return r.rows.map((x) => ({
    periodStart: x.period_start,
    receivablesOpen: moneyOrNull(x.receivables_open),
    payablesOpen: moneyOrNull(x.payables_open),
    dsoDays: x.dso_days == null ? null : Number(x.dso_days),
    dpoDays: x.dpo_days == null ? null : Number(x.dpo_days),
    dioDays: x.dio_days == null ? null : Number(x.dio_days),
    cycleExcludingInventory:
      x.cash_cycle_excluding_inventory == null ? null : Number(x.cash_cycle_excluding_inventory),
  }));
}

/** Profitability recomputed in TypeScript from the same raw figures — the agreement check. */
export async function loadProfitabilityRecomputed(pool: Pool) {
  const rows = await loadCostCenterProfitability(pool);
  return rows.map((r) => ({
    costCenterId: r.costCenterId,
    sql: { margin: r.margin, marginRate: r.marginRate, confidence: r.confidence },
    ts: profitability(r.revenue, r.directCost),
  }));
}
