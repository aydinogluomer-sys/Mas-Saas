// F6.1 — Kanonik CFO & Analitik KPI Sözlüğü (`src/lib/metrics/kpi-dictionary.ts`).
//
// Her ana ekran ve özet KPI'nın formülü, SQL/motor kaynağı, onaylayan sahibi (DEC-F04),
// çoklu-döviz politikası (DEC-F04-01), BLANK ≠ ZERO (G02) kuralı, güven derecesi ve
// filtreli drill-down hedef rotası tek sözleşmede tanımlanır.

export type CanonicalKpiKey =
  | "available_cash_now"
  | "cash_runway"
  | "min_cash_13w"
  | "outflow_7d"
  | "overdue_outflow"
  | "open_receivables"
  | "open_payables"
  | "net_working_capital"
  | "cash_conversion_cycle"
  | "debt_service_30d"
  | "loan_remaining"
  | "part_margin"
  | "decision_confidence";

export type DecisionConfidenceTier = "high" | "medium" | "low";

export interface CanonicalKpiEntry {
  key: CanonicalKpiKey;
  label: string;
  formula: string;
  sqlOrEngineSource: string;
  ownerRole: string;
  decisionRef: string;
  currencyPolicy: string;
  nullVsZeroRule: string;
  confidenceRule: string;
  drillDownHref: string;
  consumedByRoutes: readonly string[];
}

export function decisionConfidenceTier(score: number): DecisionConfidenceTier {
  if (score >= 80) return "high";
  if (score >= 55) return "medium";
  return "low";
}

export function decisionConfidenceTierLabel(tier: DecisionConfidenceTier): string {
  switch (tier) {
    case "high":
      return "Yüksek";
    case "medium":
      return "Orta";
    case "low":
      return "Düşük";
  }
}

const OWNER_CFO = "CFO / Finans Sorumlusu (finance_manager — DEC-F04 onaylı)";

export const CANONICAL_KPI_DICTIONARY: Readonly<Record<CanonicalKpiKey, CanonicalKpiEntry>> =
  Object.freeze({
    available_cash_now: {
      key: "available_cash_now",
      label: "Serbest Kullanılabilir Nakit",
      formula:
        "SUM(opening_balance + net_cleared_movements) WHERE is_active = true AND archived_at IS NULL",
      sqlOrEngineSource:
        "public.treasury_position_summary · loadCanonicalTreasuryCashKpi / computeOverviewPrimary",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-06 (FIN-03)",
      currencyPolicy:
        "TRY baz + doğal döviz kovaları (USD/EUR/GBP); konsolide modda yalnızca pozitif TCMB spot kuru (fx_rate_snapshots) ile çevrilir, kur yoksa asla 1:1 toplanmaz.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO & FIN-03: Herhangi bir aktif TRY hesabında opening_balance IS NULL ise bakiye null ('—' / Açılış belirsiz) döner; yalnızca doğrulanmış sıfır bakiye 0,00 ₺ gösterilir.",
      confidenceRule:
        "unknownOpeningCount === 0 ve tüm döviz kurları mevcutsa 'high'; kısmi döviz kuru eksiğinde 'medium'; FIN-03 eksik açılış varsa 'low'.",
      drillDownHref: "/finance/treasury",
      consumedByRoutes: ["/", "/finance", "/insights", "/insights/analysis"],
    },
    cash_runway: {
      key: "cash_runway",
      label: "Nakit Pisti (Runway)",
      formula:
        "İlk kümülatif bakiye < min_cash_floor (91G günlük pist) ve closing_balance < 0 (ileri aylık pist) ufku",
      sqlOrEngineSource:
        "public.cashflow_months + public.liquidity_forecast_daily · computeDualCashRunway / computeForwardCashRunway",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-02 / DEC-F04-11",
      currencyPolicy:
        "TRY baz nakit projeksiyonu; dövizli vadeler yalnızca pozitif TCMB kuru varsa TRY'ye çevrilir, kursuz dövizler 1:1 piste eklenmez.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Kapanışı NULL olan aylar negatif veya 0 TL sayılmaz; açılış kasası tanımsızsa pist hesabı belirsizliği açıkça bildirir.",
      confidenceRule:
        "Eksik ay/açılış yoksa ve kur tam ise 'high'; kısmi şablon tahmini veya kur eksiğinde 'medium'; eksik açılış/ay varsa 'low'.",
      drillDownHref: "/cashflow/13-week",
      consumedByRoutes: ["/", "/cashflow", "/cashflow/13-week"],
    },
    min_cash_13w: {
      key: "min_cash_13w",
      label: "13 Haftalık Dip Nakit",
      formula:
        "MIN_{d in 0..90}(freeCashConsolidatedTry + SUM_{t <= d} net_flow_try(t))",
      sqlOrEngineSource:
        "public.liquidity_forecast_daily + public.treasury_position_summary · computeOverviewPrimary",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-06 / DEC-F04-11",
      currencyPolicy:
        "Konsolide TRY (TCMB spot kuru ile); kursuz yabancı para hareketleri 1:1 dahil edilmez.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Serbest kasa açılışı FIN-03 gereği NULL ise 0 TL başlangıç uydurulmaz; dip bakiye null kalır.",
      confidenceRule:
        "Doğrulanmış açılış ve 13H günlük akış tam ise 'high'; aylık projeksiyon yedeklemesinde 'medium'; eksik açılışta 'low'.",
      drillDownHref: "/cashflow/13-week",
      consumedByRoutes: ["/", "/cashflow/13-week"],
    },
    outflow_7d: {
      key: "outflow_7d",
      label: "7 Günlük Açık Ödeme Çıkışı",
      formula:
        "SUM(GREATEST(amount - COALESCE(paid_amount, 0), 0)) WHERE due_date BETWEEN today AND today+6 AND status IN ('unpaid','partial','planned','late') AND cancelled_at IS NULL",
      sqlOrEngineSource:
        "public.payment_instances · loadCanonicalOutflow7dKpi / computeOverviewPrimary",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-11",
      currencyPolicy:
        "Saf TRY kalan yükümlülük + ayrı döviz kovaları (USD/EUR/GBP); konsolide görünümde yalnızca TCMB kuruyla çevrilir, asla 1:1 toplanmaz.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: amount IS NULL olan açık ödeme kalemleri missingAmountCount olarak sayılır; tutarları 0 sayılmaz.",
      confidenceRule:
        "missingAmountCount === 0 ise 'high'; döviz kuru bekliyor ise 'medium'; tutarı NULL açık kalem varsa 'low'.",
      drillDownHref: "/payments",
      consumedByRoutes: ["/", "/insights", "/payments"],
    },
    overdue_outflow: {
      key: "overdue_outflow",
      label: "Vadesi Geçmiş Ödeme Yükü",
      formula:
        "SUM(GREATEST(amount - COALESCE(paid_amount, 0), 0)) WHERE due_date < today AND status IN ('unpaid','partial','planned','late') AND cancelled_at IS NULL",
      sqlOrEngineSource:
        "public.payment_instances · computeKnownOutflow / analyzePaymentPressure",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-11",
      currencyPolicy:
        "Yalnız TRY açık kalan bakiye toplanır; TRY-dışı gecikmiş kalemler foreignCurrencyCount ile ayrı raporlanır.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Gecikmiş kalemlerin tamamı amount IS NULL ise 'TUTAR EKSİK' / null üretilir, 0 TL gösterilmez.",
      confidenceRule:
        "Tüm gecikmiş kalemlerin tutarı biliniyorsa 'high'; yabancı para ayrımı varsa 'medium'; eksik tutar varsa 'low'.",
      drillDownHref: "/payments?filter=overdue",
      consumedByRoutes: ["/", "/payments"],
    },
    open_receivables: {
      key: "open_receivables",
      label: "Açık Ticari Alacak",
      formula:
        "SUM(gross_amount - COALESCE(allocated_amount, 0)) WHERE direction = 'sales' AND status IN ('open','partial')",
      sqlOrEngineSource:
        "public.receivables_open · loadCanonicalReceivablesKpi",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-06",
      currencyPolicy:
        "Saf TRY açık alacak + ayrı döviz kovaları; konsolide özetlerde pozitif TCMB spot kuru ile TRY karşılığı hesaplanır, kursuz döviz 1:1 eklenmez.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Fatura kaydı yoksa doğrulanmış açık bakiye 0,00 ₺; şema/kaynak hatasında null ('—') döner.",
      confidenceRule:
        "Tüm açık faturalar onaylı ve döviz kurları güncel ise 'high'; kur eksiği varsa 'medium'; taslak/uyuşmazlık varsa 'low'.",
      drillDownHref: "/finance/receivables",
      consumedByRoutes: ["/", "/finance", "/insights", "/insights/analysis"],
    },
    open_payables: {
      key: "open_payables",
      label: "Açık Ticari Borç",
      formula:
        "SUM(gross_amount - COALESCE(allocated_amount, 0)) WHERE direction = 'purchase' AND status IN ('open','partial')",
      sqlOrEngineSource:
        "public.payables_open · loadCanonicalPayablesKpi",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-06",
      currencyPolicy:
        "Saf TRY açık ticari borç + ayrı döviz kovaları; konsolide özetlerde pozitif TCMB spot kuru ile TRY karşılığı hesaplanır, kursuz döviz 1:1 eklenmez.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Açık alış faturası yoksa doğrulanmış bakiye 0,00 ₺; kaynak/kur belirsizliğinde eksik açıkça işaretlenir.",
      confidenceRule:
        "Tüm açık alış faturaları ve döviz kurları tam ise 'high'; kur eksiğinde 'medium'; mutabakat farkında 'low'.",
      drillDownHref: "/finance/invoices?direction=purchase",
      consumedByRoutes: ["/", "/finance", "/insights", "/insights/analysis"],
    },
    net_working_capital: {
      key: "net_working_capital",
      label: "Net İşletme Sermayesi (Alacak − Borç)",
      formula: "open_receivables_try − open_payables_try",
      sqlOrEngineSource:
        "public.receivables_open + public.payables_open + public.working_capital_metrics · computeOverviewSecondary",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-06",
      currencyPolicy:
        "TRY baz ve TCMB spot konsolide TRY; farklı para birimleri kur çevrimi olmadan birbirinden çıkarılmaz.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Hem alacak hem borç kaynağı tanımsızsa null ('—'); dengeli açık pozisyonda ölçülmüş 0,00 ₺ döner.",
      confidenceRule:
        "Alacak/borç faturaları ve TCMB kurları tam ise 'high'; kısmi kur eksiğinde 'medium'; kaynak eksikse 'low'.",
      drillDownHref: "/finance/receivables",
      consumedByRoutes: ["/", "/finance", "/insights/analysis"],
    },
    cash_conversion_cycle: {
      key: "cash_conversion_cycle",
      label: "Nakit Dönüşüm Döngüsü (CCC)",
      formula: "DSO + DIO − DPO (stok verisi yoksa envanter hariç DSO − DPO olarak etiketlenir)",
      sqlOrEngineSource:
        "public.working_capital_metrics · loadInsightsHubBundle / FinanceSummaryPage",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-06",
      currencyPolicy:
        "TRY baz 365 günlük satış/alış ve TDHP 150-157 TRY stok bakiyesi üzerinden gün cinsinden hesaplanır.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Satış/alış paydası 0 veya yetersiz (<14 gün & <2 fatura) ya da DIO tanımsızsa tam CCC null ('—') döner, 0 gün uydurulmaz.",
      confidenceRule:
        "DSO, DIO ve DPO'nun üçü de ölçülebilirse 'high'; yalnız DSO−DPO ölçülebilirse 'medium'; payda eksikse 'low'.",
      drillDownHref: "/insights/analysis",
      consumedByRoutes: ["/", "/finance", "/insights/analysis"],
    },
    debt_service_30d: {
      key: "debt_service_30d",
      label: "30 Günlük Borç Servisi (Çek + Kredi)",
      formula:
        "SUM(remaining_outflow) WHERE kind IN ('check','loan_installment') AND direction = 'outflow' AND due_date BETWEEN today AND today+30",
      sqlOrEngineSource:
        "public.checks + public.loan_installments · loadFinanceDashboard / maturityWindows / debtServiceModel",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-02",
      currencyPolicy:
        "Saf TRY snapshot/modelde yalnız currency = 'TRY' toplanır (foreignBuckets ayrı); konsolide finans özetinde pozitif TCMB kuruyla çevrilir, asla 1:1 toplanmaz.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Penceredeki tüm kalemlerin tutarı NULL ise null ('—') üretilir; vadesi gelen kalem yoksa ölçülmüş 0,00 ₺ döner.",
      confidenceRule:
        "Tutar eksiği ve kur eksiği yoksa 'high'; TCMB kuru bekleyen döviz varsa 'medium'; tutarı NULL çek/taksit varsa 'low'.",
      drillDownHref: "/finance/maturities",
      consumedByRoutes: ["/", "/finance", "/insights/analysis"],
    },
    loan_remaining: {
      key: "loan_remaining",
      label: "Kalan Kredi Borcu",
      formula:
        "SUM(GREATEST(li.amount - COALESCE(li.paid_amount, 0), 0)) WHERE l.archived_at IS NULL AND li.status NOT IN ('paid','cancelled')",
      sqlOrEngineSource:
        "public.loans + public.loan_installments · loadLoans / loadFinanceDashboard / collectMetricSnapshots",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-01 / DEC-F04-02 (#5)",
      currencyPolicy:
        "metric_snapshots içinde yalnız TRY krediler valueNumeric'e girer (USD/EUR/GBP meta.foreignBuckets içinde tutulur); /finance ekranında TCMB kuruyla konsolide TRY ve saf TRY birlikte gösterilir.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Aktif kredilerin açık taksit tutarlarının tamamı NULL ise null ('—') döner; tamamen ödenmiş kredide ölçülmüş 0,00 ₺ döner.",
      confidenceRule:
        "Tüm taksit tutarları ve döviz kurları mevcutsa 'high'; kur bekleyen döviz kredisi varsa 'medium'; tutarı NULL taksit varsa 'low'.",
      drillDownHref: "/finance/loans",
      consumedByRoutes: ["/finance", "/insights/analysis"],
    },
    part_margin: {
      key: "part_margin",
      label: "Parça Kârlılık Marjı",
      formula: "(unit_sale_price_try − allocated_unit_cost_try) / unit_sale_price_try",
      sqlOrEngineSource:
        "public.part_profitability_runs + TDHP 7xx · loadPartProfitability / computeActualCostBridge / profitabilityModel",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-03 / DEC-F04-04 (F5.2)",
      currencyPolicy:
        "TRY baz; ihracat satışları ve dövizli BOM 710 girdileri pozitif TCMB spot kuru ile TRY'ye çevrilir, kur yoksa marj null bırakılır.",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Satış fiyatı, operasyon süresi veya döviz kuru NULL olan parçalarda margin_rate = null kalır, grafikte 0% olarak çizilmez.",
      confidenceRule:
        "Fiili 7xx kesinleşmiş fiş + tam süre/fiyat varsa 'high'; kitabi model tahmininde 'medium'; eksik süre/fiyat/kur varsa 'low'.",
      drillDownHref: "/production/profitability",
      consumedByRoutes: ["/", "/production/profitability", "/insights/analysis"],
    },
    decision_confidence: {
      key: "decision_confidence",
      label: "Karar Güveni Skoru",
      formula:
        "CLAMP(0, 100, 100 − (14×highOpen + 3×otherOpen + 10×reconSignals + 2×MIN(missingAmounts,20) + 5×staleRates + 4×externalPending))",
      sqlOrEngineSource:
        "public.mapping_reviews + public.payment_instances + public.cashflow_lines · decisionConfidenceScore",
      ownerRole: OWNER_CFO,
      decisionRef: "DEC-F04-06 / DEC-F04-07",
      currencyPolicy: "Boyutsuz kalite skoru (0–100 puan; high >= 80, medium 55–79, low < 55).",
      nullVsZeroRule:
        "G02 BLANK ≠ ZERO: Eksik tutarlar (amount IS NULL) sıfır kabul edilmez; her biri skoru düşüren açık kalite sinyali olarak sayılır.",
      confidenceRule: "Skor >= 80 'high' (güvenli), 55–79 'medium' (kontrollü), < 55 'low' (riskli).",
      drillDownHref: "/data/quality",
      consumedByRoutes: ["/", "/finance", "/insights", "/insights/analysis"],
    },
  });

export const CANONICAL_KPI_LIST: readonly CanonicalKpiEntry[] = Object.freeze(
  Object.values(CANONICAL_KPI_DICTIONARY),
);

export function getCanonicalKpiDefinition(key: CanonicalKpiKey): CanonicalKpiEntry {
  return CANONICAL_KPI_DICTIONARY[key];
}

export function formatKpiTooltip(key: CanonicalKpiKey): string {
  const def = CANONICAL_KPI_DICTIONARY[key];
  return `${def.label} — Formül: ${def.formula} | Kaynak: ${def.sqlOrEngineSource} | Kur: ${def.currencyPolicy} | Boş≠Sıfır: ${def.nullVsZeroRule} | Onay: ${def.ownerRole}`;
}
