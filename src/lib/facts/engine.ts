import type { Pool } from "pg";
import { loadCashMonths } from "@/lib/cashflow/engine";
import { foreignNote, isReportingCurrency } from "@/lib/currency-policy";
import { loadApprovedExternalAssumptions, type ExternalAssumption } from "@/lib/external-assumptions/engine";
import { loadMaturityItems } from "@/lib/financing/engine";
import { decimal, money, moneyOrNull, zero } from "@/lib/money";
import { loadCapacityModels, loadCostModels } from "@/lib/production/engine";
import { priceMargin } from "@/lib/production/rules";
import { monthSummary, overdueOpen } from "@/lib/radar/queries";
import { buildProjection, concentration } from "@/lib/radar/rules";
import { loadDebtOverlay } from "@/lib/reports/engine";
import { istanbulDateISO } from "@/lib/reports/rules";
import {
  countSeverity,
  hasRiskSeverity,
  ratioSeverity,
  sortBySeverity,
  type FactSeverity,
} from "./rules";

export interface DecisionFact {
  key: string;
  title: string;
  value: string;
  severity: FactSeverity;
  explanation: string;
  confidence: "source" | "calculated" | "needs_review";
  freshness: string;
  sourceHref: string;
}

const fmt0 = (v: number | null) =>
  v != null ? new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 0 }).format(v) : "—";
const ym = (iso: string | null) => (iso ? iso.slice(0, 7) : "—");
const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86400000).toISOString().slice(0, 10);

function monthDiff(fromMonthStart: string, toMonthStart: string): number {
  const [fy, fm] = fromMonthStart.split("-").map(Number);
  const [ty, tm] = toMonthStart.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

/**
 * Faz 46 (C3): Pure forward cash runway computation from `anchorMonth` (`YYYY-MM-01`) onward.
 * Historical negative months strictly prior to `anchorMonth` never collapse forward runway to 0.
 */
export function computeForwardCashRunway(
  months: ReadonlyArray<{ monthStart: string; closing: number | null }>,
  anchorMonth: string,
): {
  horizonMonths: number;
  runwayMonths: number;
  zeroCashRunwayMonths: number;
  firstForwardNegativeMonth: string | null;
  severity: FactSeverity;
  value: string;
} {
  const forwardMonths = months.filter((m) => m.monthStart >= anchorMonth);
  const forwardProjection = buildProjection(
    forwardMonths.map((m) => ({
      monthStart: m.monthStart,
      opening: null,
      income: null,
      expense: null,
      closing: m.closing,
    })),
  );
  const horizonMonths =
    forwardMonths.length > 0
      ? monthDiff(anchorMonth, forwardMonths[forwardMonths.length - 1].monthStart) + 1
      : 0;
  const runwayMonths =
    forwardProjection.firstNegativeMonth == null
      ? horizonMonths
      : Math.max(0, monthDiff(anchorMonth, forwardProjection.firstNegativeMonth));
  const severity: FactSeverity =
    forwardProjection.firstNegativeMonth == null
      ? "low"
      : runwayMonths <= 1
        ? "critical"
        : runwayMonths <= 3
          ? "high"
          : "medium";
  const value =
    forwardProjection.firstNegativeMonth == null ? `${runwayMonths}+ ay` : `${runwayMonths} ay`;

  return {
    horizonMonths,
    runwayMonths,
    zeroCashRunwayMonths: runwayMonths,
    firstForwardNegativeMonth: forwardProjection.firstNegativeMonth,
    severity,
    value,
  };
}

export interface DualCashRunwayResult {
  /** 13 haftalık (91 günlük) günlük eğride kasa alt limitinin (`minCashFloor`) delindiği ilk güne kalan gün sayısı (`null` = açılış bakiyesi bilinmiyor) */
  floorRunwayDays: number | null;
  floorBreached: boolean | null;
  firstFloorBreachDate: string | null;
  floorRunwayValue: string;
  /** 36 aylık ileri eğride (`monthStart >= anchorMonth`) kasanın `< 0` olduğu ilk aya kalan ay sayısı */
  zeroCashRunwayMonths: number;
  horizonMonths: number;
  firstForwardNegativeMonth: string | null;
  zeroCashRunwayValue: string;
  severity: FactSeverity;
}

/**
 * Faz 55 (F2): Çift İleri Nakit Pisti (`Dual Runway` — `floorRunwayDays` & `zeroCashRunwayMonths`).
 * - `floorRunwayDays`: 13 haftalık (91 günlük) günlük eğride `minCashFloor` alt limitinin delindiği ilk güne kalan gün sayısı.
 * - `zeroCashRunwayMonths`: 36 aylık ileri eğride (`monthStart >= anchorMonth`) kasanın `< 0` olduğu ilk aya kalan ay sayısı.
 */
export function computeDualCashRunway(input: {
  months: ReadonlyArray<{ monthStart: string; closing: number | null }>;
  anchorMonth: string;
  todayISO: string;
  openingCash: number | null;
  minCashFloor?: number | null;
  datedFlows?: ReadonlyArray<{ dateISO: string; signedAmount: number }>;
}): DualCashRunwayResult {
  const monthly = computeForwardCashRunway(input.months, input.anchorMonth);

  if (input.openingCash === null || !Number.isFinite(input.openingCash)) {
    return {
      floorRunwayDays: null,
      floorBreached: null,
      firstFloorBreachDate: null,
      floorRunwayValue: "—",
      zeroCashRunwayMonths: monthly.zeroCashRunwayMonths,
      horizonMonths: monthly.horizonMonths,
      firstForwardNegativeMonth: monthly.firstForwardNegativeMonth,
      zeroCashRunwayValue: monthly.value,
      severity: monthly.severity,
    };
  }

  const floorDec = decimal(input.minCashFloor ?? 0);
  const flowsByDate = new Map<string, ReturnType<typeof decimal>>();
  for (const f of input.datedFlows ?? []) {
    if (!f.dateISO || !Number.isFinite(f.signedAmount)) continue;
    flowsByDate.set(f.dateISO, (flowsByDate.get(f.dateISO) ?? decimal(0)).plus(decimal(f.signedAmount)));
  }

  let runningDec = decimal(input.openingCash);
  let firstFloorBreachDate: string | null = null;
  let floorRunwayDays = 91;
  let floorBreached = false;

  for (let d = 0; d <= 90; d += 1) {
    const dt = addDays(input.todayISO, d);
    const delta = flowsByDate.get(dt);
    if (delta) {
      runningDec = runningDec.plus(delta);
    }
    if (runningDec.lt(floorDec)) {
      floorBreached = true;
      floorRunwayDays = d;
      firstFloorBreachDate = dt;
      break;
    }
  }

  const floorRunwayValue = floorBreached ? `${floorRunwayDays} gün` : "91+ gün";
  const floorSeverity: FactSeverity = !floorBreached
    ? "low"
    : floorRunwayDays <= 7
      ? "critical"
      : floorRunwayDays <= 30
        ? "high"
        : "medium";

  const severityOrder: Record<FactSeverity, number> = { low: 0, medium: 1, high: 2, critical: 3 };
  const combinedSeverity =
    severityOrder[floorSeverity] > severityOrder[monthly.severity] ? floorSeverity : monthly.severity;

  return {
    floorRunwayDays,
    floorBreached,
    firstFloorBreachDate,
    floorRunwayValue,
    zeroCashRunwayMonths: monthly.zeroCashRunwayMonths,
    horizonMonths: monthly.horizonMonths,
    firstForwardNegativeMonth: monthly.firstForwardNegativeMonth,
    zeroCashRunwayValue: monthly.value,
    severity: combinedSeverity,
  };
}

const EXTERNAL_TYPE_LABEL: Record<string, string> = {
  interest_rate: "Faiz oranı",
  fx_rate: "Kur",
  inflation_rate: "Enflasyon",
  personnel_cost: "Personel maliyeti",
  energy_cost: "Enerji maliyeti",
  loan_rate: "Kredi oranı",
  other: "Diğer varsayım",
};

const CANONICAL_FOREIGN_ORDER = ["USD", "EUR", "GBP"];

export interface ForeignMaturityBucket {
  currency: string;
  count: number;
  knownCount: number;
  missingCount: number;
  knownTotal: number;
}

export interface MaturityLoad30dSummary {
  tryTotal: number;
  tryCount: number;
  tryKnownCount: number;
  tryMissingCount: number;
  foreignCount: number;
  foreignBuckets: ForeignMaturityBucket[];
  value: string;
  severity: FactSeverity;
  confidence: DecisionFact["confidence"];
  explanation: string;
}

/**
 * DEC-F04-02 (#2) & G02 BLANK != ZERO:
 * 30 günlük çek ve kredi taksit yükünü saf TRY (`isReportingCurrency`) ve yabancı para
 * kovalarına ayırır; hiçbir döviz kalemi `1:1` TL toplamına katılmaz ve tüm tutarların `null`
 * olduğu açık kayıtlarda asla `"0 TL"` üretilmez (`"TUTAR EKSİK"`, `confidence: "needs_review"`).
 */
export function summarizeMaturityLoad30d(
  items: ReadonlyArray<{ amount: number | null; currency?: string | null }>,
  opts: { baseExplanation: string; itemLabel: string },
): MaturityLoad30dSummary {
  let tryAcc = zero();
  let tryCount = 0;
  let tryKnownCount = 0;
  let tryMissingCount = 0;

  const foreignMap = new Map<
    string,
    { count: number; knownCount: number; missingCount: number; acc: ReturnType<typeof zero> }
  >();

  for (const item of items) {
    const comparableTry = item.currency === undefined || isReportingCurrency(item.currency);
    const hasAmount = item.amount != null && Number.isFinite(item.amount);
    if (comparableTry) {
      tryCount += 1;
      if (hasAmount) {
        tryKnownCount += 1;
        tryAcc = tryAcc.plus(decimal(item.amount as number));
      } else {
        tryMissingCount += 1;
      }
    } else {
      const code = (item.currency ?? "").trim().toUpperCase() || "BİLİNMİYOR";
      const cur = foreignMap.get(code) ?? { count: 0, knownCount: 0, missingCount: 0, acc: zero() };
      cur.count += 1;
      if (hasAmount) {
        cur.knownCount += 1;
        cur.acc = cur.acc.plus(decimal(item.amount as number));
      } else {
        cur.missingCount += 1;
      }
      foreignMap.set(code, cur);
    }
  }

  const tryTotal = money(tryAcc);
  const sortedCodes = [...foreignMap.keys()].sort((a, b) => {
    const ia = CANONICAL_FOREIGN_ORDER.indexOf(a);
    const ib = CANONICAL_FOREIGN_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  const foreignBuckets: ForeignMaturityBucket[] = sortedCodes.map((currency) => {
    const b = foreignMap.get(currency)!;
    return {
      currency,
      count: b.count,
      knownCount: b.knownCount,
      missingCount: b.missingCount,
      knownTotal: money(b.acc),
    };
  });

  const foreignCount = foreignBuckets.reduce((acc, b) => acc + b.count, 0);
  const foreignMissingCount = foreignBuckets.reduce((acc, b) => acc + b.missingCount, 0);
  const foreignKnownCount = foreignBuckets.reduce((acc, b) => acc + b.knownCount, 0);

  const foreignCompactParts = foreignBuckets.map((b) => {
    if (b.knownCount > 0 && b.missingCount === 0) {
      return `${fmt0(b.knownTotal)} ${b.currency}`;
    }
    if (b.knownCount > 0 && b.missingCount > 0) {
      return `${fmt0(b.knownTotal)} ${b.currency} (+${b.missingCount} eksik)`;
    }
    return `${b.currency}: TUTAR EKSİK`;
  });

  const foreignDetailParts = foreignBuckets.map((b) => {
    if (b.knownCount > 0 && b.missingCount === 0) {
      return `${fmt0(b.knownTotal)} ${b.currency} (${b.count} kalem)`;
    }
    if (b.knownCount > 0 && b.missingCount > 0) {
      return `${fmt0(b.knownTotal)} ${b.currency} (${b.knownCount} bilinen, ${b.missingCount} tutarı eksik)`;
    }
    return `${b.currency} (${b.missingCount} kalemde tutar eksik)`;
  });

  let value: string;
  let confidence: DecisionFact["confidence"] = "source";
  let severity: FactSeverity = "low";

  if (items.length === 0) {
    value = "0 TL";
    confidence = "source";
    severity = "low";
  } else if (tryCount > 0 && tryKnownCount === 0 && tryMissingCount > 0) {
    value =
      foreignCompactParts.length > 0
        ? `TUTAR EKSİK (+ ${foreignCompactParts.join(", ")})`
        : "TUTAR EKSİK";
    confidence = "needs_review";
    severity = hasRiskSeverity(true, "medium");
  } else if (tryCount === 0 && foreignCount > 0 && foreignKnownCount === 0) {
    value = "TUTAR EKSİK";
    confidence = "needs_review";
    severity = hasRiskSeverity(true, "medium");
  } else {
    const tryLabel = `${fmt0(tryTotal)} TL`;
    value =
      foreignCompactParts.length > 0
        ? `${tryLabel} (+ ${foreignCompactParts.join(", ")})`
        : tryLabel;
    confidence = tryMissingCount > 0 || foreignMissingCount > 0 ? "needs_review" : "source";
    severity = hasRiskSeverity(
      tryTotal > 0 || foreignCount > 0 || tryMissingCount > 0,
      "medium",
    );
  }

  const explanationParts = [opts.baseExplanation];
  if (tryMissingCount > 0) {
    explanationParts.push(
      `G02 BLANK ≠ ZERO: ${tryMissingCount} TRY ${opts.itemLabel} kaydında tutar tanımsız (NULL); 0 TL sayılmaz.`,
    );
  }
  const fNote = foreignNote(foreignCount, opts.itemLabel);
  if (fNote) {
    explanationParts.push(
      `${fNote}. Döviz kırılımı (1:1 TL toplamına katılmaz): ${foreignDetailParts.join(", ")}.`,
    );
  }

  return {
    tryTotal,
    tryCount,
    tryKnownCount,
    tryMissingCount,
    foreignCount,
    foreignBuckets,
    value,
    severity,
    confidence,
    explanation: explanationParts.join(" "),
  };
}

async function isDefaultOrConsolidatedEntityScope(pool: Pool): Promise<boolean> {
  try {
    const res = await pool.query<{ ok: boolean }>(
      `select (
         public.current_legal_entity_id() is null
         or exists (
           select 1
             from public.legal_entities le
            where le.id = public.current_legal_entity_id()
              and le.is_default = true
         )
       ) as ok`,
    );
    return res.rows[0]?.ok !== false;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42883" || code === "42P01" || code === "42703") return true;
    throw err;
  }
}

async function loadCashOpeningIntegrity(
  pool: Pool,
): Promise<{ activeCount: number; missingOpeningCount: number }> {
  try {
    const res = await pool.query<{ active_count: number; missing_opening_count: number }>(
      `select count(*)::int as active_count,
              count(*) filter (where opening_balance is null)::int as missing_opening_count
         from public.cash_accounts
        where is_active = true
          and archived_at is null`,
    );
    return {
      activeCount: Number(res.rows[0]?.active_count ?? 0),
      missingOpeningCount: Number(res.rows[0]?.missing_opening_count ?? 0),
    };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42P01" || code === "42703") {
      return { activeCount: 0, missingOpeningCount: 0 };
    }
    throw err;
  }
}

function externalValue(a: ExternalAssumption): string {
  const formatted = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 4 }).format(a.value_numeric);
  const currency = a.currency && a.currency !== "TRY" ? ` ${a.currency}` : "";
  return `${formatted} ${a.unit}${currency}`;
}

function externalAssumptionFact(a: ExternalAssumption): DecisionFact {
  const label = EXTERNAL_TYPE_LABEL[a.assumption_type] ?? a.assumption_type;
  const period = a.period_start ? ` Dönem: ${a.period_start}${a.period_end ? `..${a.period_end}` : ""}.` : "";
  return {
    key: `external_${a.assumption_type}`,
    title: `Dış varsayım: ${label}`,
    value: externalValue(a),
    severity: "low",
    explanation: `Onaylı dış varsayım: ${a.label}. Kaynak: ${a.source_name} / ${a.source_date}.${period} Finansal kayıt değiştirmez.`,
    confidence: "source",
    freshness: a.source_date,
    sourceHref: "/data/assumptions",
  };
}

export async function loadDecisionFacts(pool: Pool, todayISO = istanbulDateISO()): Promise<DecisionFact[]> {
  const monthStart = `${todayISO.slice(0, 7)}-01`;
  const next30 = addDays(todayISO, 30);
  const includeHqWorkbookTables = await isDefaultOrConsolidatedEntityScope(pool);

  const [
    months,
    overdue,
    summary,
    debtOverlay,
    maturities,
    caps,
    costs,
    incomeLines,
    reviews,
    approvedExternal,
    cashOpening,
  ] = await Promise.all([
    includeHqWorkbookTables ? loadCashMonths(pool) : Promise.resolve([]),
    overdueOpen(pool, todayISO),
    monthSummary(pool, monthStart),
    includeHqWorkbookTables ? loadDebtOverlay(pool) : Promise.resolve([]),
    loadMaturityItems(pool),
    includeHqWorkbookTables ? loadCapacityModels(pool) : Promise.resolve([]),
    includeHqWorkbookTables ? loadCostModels(pool) : Promise.resolve([]),
    includeHqWorkbookTables
      ? pool.query(`select coalesce(p.name, cl.label) as key, cl.amount
                    from public.cashflow_lines cl left join public.parties p on p.id=cl.party_id
                    where cl.line_type='customer_income'`)
      : Promise.resolve({ rows: [] as Array<{ key: string | null; amount: unknown }> }),
    includeHqWorkbookTables
      ? pool.query(`select count(*)::int n from public.mapping_reviews where status in ('open','rejected')`)
      : Promise.resolve({ rows: [{ n: 0 }] }),
    includeHqWorkbookTables ? loadApprovedExternalAssumptions(pool) : Promise.resolve([]),
    loadCashOpeningIntegrity(pool),
  ]);

  const projection = buildProjection(months);
  const anchorMonth = monthStart;
  const runway = computeForwardCashRunway(months, anchorMonth);
  const debtPressureMonths = debtOverlay.filter((m) => m.pressure === "high").length;
  const next30Maturities = maturities.filter(
    (m) => m.dueDate >= todayISO && m.dueDate <= next30 && m.direction === "outflow",
  );
  const checkSummary30 = summarizeMaturityLoad30d(
    next30Maturities.filter((m) => m.kind === "check"),
    {
      baseExplanation: "Önümüzdeki 30 gün içindeki açık çek çıkışları.",
      itemLabel: "çek",
    },
  );
  const loanSummary30 = summarizeMaturityLoad30d(
    next30Maturities.filter((m) => m.kind === "loan_installment"),
    {
      baseExplanation: "Önümüzdeki 30 gün içindeki kredi taksit yükü.",
      itemLabel: "kredi taksiti",
    },
  );
  const conc = concentration(
    incomeLines.rows.map((r) => ({ key: r.key as string | null, amount: moneyOrNull(r.amount) })),
  );
  const topConc = conc.entries[0] ?? null;
  const allIncomeLinesNull = incomeLines.rows.length > 0 && topConc == null;
  const marginLossCount = costs.filter(
    (c) => priceMargin(c.breakEven, c.akonFreze).loss || priceMargin(c.breakEven, c.akonTorna).loss,
  ).length;
  const staleCount = caps.filter((c) => (c as unknown as { isStaleRate?: boolean }).isStaleRate).length;
  const unresolvedReviews = Number(reviews.rows[0]?.n ?? 0);

  const hasCashMonths = months.length > 0;
  const worstCashMissing = hasCashMonths && projection.worstBalance == null;

  const facts: DecisionFact[] = [
    {
      key: "first_negative_month",
      title: "İlk negatif ay",
      value: ym(projection.firstNegativeMonth),
      severity: hasRiskSeverity(projection.firstNegativeMonth != null, "high"),
      explanation: !hasCashMonths
        ? "Aylık nakit projeksiyonu verisi bulunmuyor."
        : projection.firstNegativeMonth
          ? `Nakit projeksiyonu ${ym(projection.firstNegativeMonth)} ayında eksiye düşüyor.`
          : "Nakit projeksiyonunda negatif ay görünmüyor.",
      confidence: hasCashMonths ? "calculated" : "needs_review",
      freshness: todayISO,
      sourceHref: "/cashflow",
    },
    {
      key: "worst_cash_month",
      title: "En kötü kasa ayı",
      value: worstCashMissing
        ? "TUTAR EKSİK"
        : projection.worstBalance == null
          ? "—"
          : `${ym(projection.worstMonth)} · ${fmt0(projection.worstBalance)} TL`,
      severity: hasRiskSeverity((projection.worstBalance ?? 0) < 0 || worstCashMissing, "high"),
      explanation: worstCashMissing
        ? "Aylık nakit satırlarında kapanış bakiyesi tanımsız (NULL); 0 TL sayılmaz."
        : "35 aylık cashflow satırlarından en düşük kapanış bakiyesi.",
      confidence: !hasCashMonths || worstCashMissing ? "needs_review" : "calculated",
      freshness: todayISO,
      sourceHref: "/cashflow",
    },
    {
      key: "cash_runway",
      title: "Nakit runway",
      value: hasCashMonths ? runway.value : "VERİ EKSİK",
      severity: hasCashMonths ? runway.severity : "medium",
      explanation: !hasCashMonths
        ? "Aylık nakit akışı projeksiyonu (cashflow_months) bulunmuyor; nakit pisti 0 ay varsayılmaz."
        : runway.firstForwardNegativeMonth
          ? `Mevcut projeksiyonda kasa yaklaşık ${runway.runwayMonths} ay sonra negatif bölgeye geçiyor (${ym(runway.firstForwardNegativeMonth)}).`
          : `Mevcut ileri projeksiyon ufkunda (${runway.runwayMonths} ay) negatif kasa görünmüyor.`,
      confidence: hasCashMonths ? "calculated" : "needs_review",
      freshness: todayISO,
      sourceHref: "/cashflow",
    },
    ...(cashOpening.activeCount > 0 || cashOpening.missingOpeningCount > 0
      ? [
          {
            key: "cash_opening_integrity",
            title: "Kasa açılış bütünlüğü (FIN-03)",
            value:
              cashOpening.missingOpeningCount > 0
                ? "AÇILIŞ EKSİK"
                : `${cashOpening.activeCount} hesap doğrulandı`,
            severity: countSeverity(cashOpening.missingOpeningCount, 1, 3),
            explanation:
              cashOpening.missingOpeningCount > 0
                ? `FIN-03: ${cashOpening.missingOpeningCount}/${cashOpening.activeCount} aktif kasa/banka hesabında açılış bakiyesi tanımsız (NULL); hiçbir hesapta 0 TL sayılmaz.`
                : "Aktif kasa ve banka hesaplarında açılış bakiyeleri tanımlı.",
            confidence: (cashOpening.missingOpeningCount > 0 ? "needs_review" : "source") as DecisionFact["confidence"],
            freshness: todayISO,
            sourceHref: "/finance/bank",
          },
        ]
      : []),
    {
      key: "overdue_payment_load",
      title: "Geciken ödeme",
      value: String(overdue.length),
      severity: countSeverity(overdue.length, 1, 5),
      explanation: overdue.length > 0 ? "Açık/gecikmiş ödeme aksiyonu gerekiyor." : "Gecikmiş açık ödeme yok.",
      confidence: "source",
      freshness: todayISO,
      sourceHref: "/payments",
    },
    {
      key: "missing_amount_count",
      title: "Eksik tutar",
      value: String(summary.missing_count),
      severity: countSeverity(summary.missing_count, 1, 8),
      explanation: "Eksik tutar bilinmeyendir; hiçbir hesapta 0 sayılmaz.",
      confidence: "source",
      freshness: todayISO,
      sourceHref: "/payments/missing",
    },
    {
      key: "debt_pressure_months",
      title: "Borç baskılı ay",
      value: String(debtPressureMonths),
      severity: countSeverity(debtPressureMonths, 1, 4),
      explanation: "Çek/kredi yükünün negatif kasa ile üst üste geldiği aylar.",
      confidence: "calculated",
      freshness: todayISO,
      sourceHref: "/finance",
    },
    {
      key: "check_maturity_30d",
      title: "30 gün çek yükü",
      value: checkSummary30.value,
      severity: checkSummary30.severity,
      explanation: checkSummary30.explanation,
      confidence: checkSummary30.confidence,
      freshness: todayISO,
      sourceHref: "/finance/checks",
    },
    {
      key: "loan_service_30d",
      title: "30 gün kredi taksiti",
      value: loanSummary30.value,
      severity: loanSummary30.severity,
      explanation: loanSummary30.explanation,
      confidence: loanSummary30.confidence,
      freshness: todayISO,
      sourceHref: "/finance/loans",
    },
    {
      key: "top_customer_concentration",
      title: "Müşteri yoğunlaşması",
      value: allIncomeLinesNull
        ? "TUTAR EKSİK"
        : topConc
          ? `${topConc.key} · %${Math.round(topConc.ratio * 100)}`
          : "—",
      severity: ratioSeverity(topConc?.ratio ?? null, 0.4, 0.6),
      explanation: allIncomeLinesNull
        ? "Müşteri nakit giriş satırlarında tutar tanımsız (NULL); yoğunlaşma 0 sayılmaz."
        : "Nakit girişlerinin tek müşteriye bağlılık oranı.",
      confidence: allIncomeLinesNull ? "needs_review" : "calculated",
      freshness: todayISO,
      sourceHref: "/cashflow/concentration",
    },
    {
      key: "production_margin_loss",
      title: "Zararına üretim fiyatı",
      value: String(marginLossCount),
      severity: countSeverity(marginLossCount, 1, 3),
      explanation: "Müşteri kontrat TL/dk tarifesi, ilgili maliyet modelinin başabaşının altında kalan operasyonlar.",
      confidence: "calculated",
      freshness: todayISO,
      sourceHref: "/production",
    },
    {
      key: "stale_rate_flags",
      title: "Eski üretim tarifesi",
      value: String(staleCount),
      severity: countSeverity(staleCount, 1, 2),
      explanation: "Kapasite TL/dk oranı güncel yılın gerisinde kalan modeller.",
      confidence: "needs_review",
      freshness: todayISO,
      sourceHref: "/production/capacity",
    },
    {
      key: "unresolved_review_count",
      title: "Açık inceleme",
      value: String(unresolvedReviews),
      severity: countSeverity(unresolvedReviews, 1, 10),
      explanation: "Karar almayı engelleyebilecek açık/ret mapping review kayıtları.",
      confidence: "source",
      freshness: todayISO,
      sourceHref: "/data/imports",
    },
  ];

  return sortBySeverity([...facts, ...approvedExternal.map(externalAssumptionFact)]);
}
