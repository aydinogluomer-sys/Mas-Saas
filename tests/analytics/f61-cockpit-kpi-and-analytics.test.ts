/**
 * F6.1 · Ana Ekran ve Analitik — Kanonik KPI Sözlüğü, Çoklu-Döviz (`DEC-F04-01`, `DEC-F04-02` #5, `GBP`),
 * `F5.2` Kârlılık Modeli, Ortak Bağlam Şeridi, Drill-Down, `G02` `BLANK ≠ ZERO` vs Ölçülmüş `0`,
 * API RBAC (`401` / `403` / `200`) & Filtre-Export Birebirliği ve `CSG-04` Çoklu Tüzel Kişilik RLS Paketi.
 *
 * Kutsal Kural: `127.0.0.1:5432 / mas_radar_dev` canlı veritabanına KESİNLİKLE bağlanmaz (`0` sorgu/yazım).
 * Canlı PG16 entegrasyon testleri yalnız harcanabilir izole `mas_radar_f61_verify` (`127.0.0.1:55461`)
 * kümesinde çalışır.
 */

import ExcelJS from "exceljs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, type AppRole } from "@/lib/authz/matrix";
import { PAGE_GUARDED_ROUTES } from "@/lib/authz/route-access";
import {
  CanonicalContextStrip,
  type CanonicalContextStripProps,
} from "@/components/overview/canonical-context-strip";

const mockRevalidatePath = vi.fn();
const mockRedirect = vi.fn((targetUrl: string): never => {
  const err = new Error(`NEXT_REDIRECT:${targetUrl}`) as Error & { redirectUrl: string };
  err.redirectUrl = targetUrl;
  throw err;
});

let mockedSessionUser: SessionUser | null | undefined = undefined;

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockRedirect(url),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  const matrix = await vi.importActual<typeof import("@/lib/authz/matrix")>("@/lib/authz/matrix");
  const { DomainError: DomErr } = await vi.importActual<typeof import("@/lib/domain-error")>(
    "@/lib/domain-error",
  );

  const getRequestUser: typeof actual.getRequestUser = async () => {
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.getRequestUser();
  };

  const requireSession: typeof actual.requireSession = async (options) => {
    const user = await getRequestUser();
    if (!user) {
      return mockRedirect("/login");
    }
    const allowPending = Boolean(
      options?.allowMustChangePassword || options?.allowPasswordChangePending,
    );
    if (user.mustChangePassword && !allowPending) {
      return mockRedirect("/change-password");
    }
    if (options?.routePrefix && !matrix.canSeeRoute(user.role, options.routePrefix)) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    if (
      options?.requiredPermission &&
      !matrix.can(user.role, options.requiredPermission.table, options.requiredPermission.op)
    ) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    return user;
  };

  const requireApiSession: typeof actual.requireApiSession = async () => {
    const user = await getRequestUser();
    if (!user || user.mustChangePassword) return null;
    return user;
  };

  return {
    ...actual,
    getRequestUser,
    requireSession,
    requireApiSession,
  };
});

import AnaEkranPage from "@/app/(dashboard)/page";
import FinanceSummaryPage from "@/app/(dashboard)/finance/page";
import InsightsOverviewPage from "@/app/(dashboard)/insights/page";
import AnalysisPage from "@/app/(dashboard)/insights/analysis/page";
import { GET as exportAnalyticsGet, POST as exportAnalyticsPost } from "@/app/api/analytics/export/route";
import { GET as dashboardChartGet } from "@/app/api/payments/dashboard-chart/route";
import { chartToCsv, formatChartValue } from "@/lib/analytics/chart";
import { toXlsxBuffer } from "@/lib/analytics/export";
import { loadInsightsHubBundle } from "@/lib/analytics/insights-engine";
import {
  capacityModel,
  cashTrendModel,
  debtServiceModel,
  incomeExpenseModel,
  paymentPressureModel,
  profitabilityModel,
} from "@/lib/analytics/models";
import { collectMetricSnapshots, writeMetricSnapshotsWithClient } from "@/lib/analytics/snapshots";
import { getPool, runAsUser } from "@/lib/db";
import { loadFinanceDashboard } from "@/lib/financing/engine";
import { loadLatestTryFxRateMap } from "@/lib/financing/fx-consolidation";
import {
  computeOverviewPrimary,
  loadOverviewPrimary,
  loadOverviewSecondary,
  OVERVIEW_CHART_CURRENCIES,
} from "@/lib/home/overview-snapshot";
import {
  CANONICAL_KPI_DICTIONARY,
  CANONICAL_KPI_LIST,
  consolidateCanonicalBucketsTry,
  decisionConfidenceTier,
  formatKpiTooltip,
  getCanonicalKpiDefinition,
  loadCanonicalDecisionConfidence,
  loadCanonicalKpis,
  loadCanonicalOutflow7dKpi,
  loadCanonicalTreasuryCashKpi,
  type CanonicalKpiKey,
} from "@/lib/metrics/canonical-kpis";
import { paymentDashboardChart } from "@/lib/radar/payment-dashboard-chart";
import { loadPaymentDashboardForCurrency } from "@/lib/radar/queries";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BAĞIMSIZ SAF `BigInt` KURUŞ VE DÖVİZ ÇEVRİM ORACLE'I (`src/lib/**` ARİTMETİĞİNDEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10_000);

function oraKurus(amount: string | number): bigint {
  const s = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [w = "0", fRaw = ""] = clean.split(".");
  const f = (fRaw + "00").slice(0, 2);
  const abs = BigInt(w) * BI_100 + BigInt(f);
  return neg ? -abs : abs;
}

function oraRate4(rateStr: string | number): bigint {
  const s = typeof rateStr === "number" ? rateStr.toFixed(4) : rateStr.trim();
  const [w = "0", fRaw = ""] = s.split(".");
  const f = (fRaw + "0000").slice(0, 4);
  return BigInt(w) * BI_10000 + BigInt(f);
}

function oraConvertForeignToTryKurus(nativeAmount: string | number, rate4Str: string | number): bigint {
  const nativeK = oraKurus(nativeAmount);
  const r4 = oraRate4(rate4Str);
  const neg = nativeK < BI_0;
  const prod = (neg ? -nativeK : nativeK) * r4;
  const q = prod / BI_10000;
  const rem = prod % BI_10000;
  const rounded = rem * BI_2 >= BI_10000 ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

function oraToMoneyNumber(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const w = abs / BI_100;
  const f = abs % BI_100;
  return Number(`${neg ? "-" : ""}${w.toString()}.${f.toString().padStart(2, "0")}`);
}

function parseCsvSemicolon(rawCsv: string): string[][] {
  const clean = rawCsv.replace(/^\ufeff/, "");
  return clean.split(/\r?\n/).map((line) => line.split(";"));
}

function stripQueryAndHash(href: string): string {
  return href.split("?")[0]!.split("#")[0]!;
}

function collectCanonicalStrips(node: unknown, out: CanonicalContextStripProps[] = []): CanonicalContextStripProps[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectCanonicalStrips(item, out);
    return out;
  }
  const rec = node as { type?: unknown; props?: Record<string, unknown> };
  if (rec.type === CanonicalContextStrip && rec.props) {
    out.push(rec.props as unknown as CanonicalContextStripProps);
    return out;
  }
  if (typeof rec.type === "function" && rec.type.constructor.name !== "AsyncFunction") {
    try {
      const rendered = (rec.type as (props: Record<string, unknown>) => unknown)(rec.props ?? {});
      collectCanonicalStrips(rendered, out);
    } catch {
      // Client bileşenleri (hook içerenler) sunucu ağacında atlanır
    }
  }
  if (rec.props && "children" in rec.props) {
    collectCanonicalStrips(rec.props.children, out);
  }
  return out;
}

function resolveDisposableF61DbUrl(): string | null {
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  if (
    /\/mas_radar_dev(\?|$)/i.test(rawDb) ||
    /\/mas_radar_dev(\?|$)/i.test(rawMig) ||
    /:5432(\/|$)/.test(rawDb) ||
    /:5432(\/|$)/.test(rawMig)
  ) {
    return null;
  }
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (!isDisposableDatabaseName(databaseNameFromUrl(candidate))) return null;
  return candidate;
}

const DISPOSABLE_F61_DB_URL = resolveDisposableF61DbUrl();
const describePg = DISPOSABLE_F61_DB_URL ? describe : describe.skip;
const PG_TIMEOUT_MS = Math.max(SUBPROCESS_TEST_TIMEOUT_MS, 240_000);

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Kanonik KPI Sözlüğü, Çoklu-Döviz Grafik/Model Kalkanı, F5.2 Kârlılık Modeli,
 *           Drill-Down Rotaları ve API RBAC (401 vs 403) Doğrulaması
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F6.1 · Kanonik KPI Sözlüğü, Çoklu-Döviz Model Kalkanı, F5.2 Kârlılık & API RBAC", () => {
  beforeEach(() => {
    mockedSessionUser = undefined;
    mockRevalidatePath.mockClear();
    mockRedirect.mockClear();
  });

  it("1. CANONICAL_KPI_DICTIONARY tüm ana KPI'lar için formül, CFO onayı (DEC-F04), BLANK != ZERO ve geçerli drill-down rotasını eksiksiz tanımlar", () => {
    const requiredKeys: CanonicalKpiKey[] = [
      "available_cash_now",
      "cash_runway",
      "min_cash_13w",
      "outflow_7d",
      "overdue_outflow",
      "open_receivables",
      "open_payables",
      "net_working_capital",
      "cash_conversion_cycle",
      "debt_service_30d",
      "loan_remaining",
      "part_margin",
      "decision_confidence",
    ];

    expect(CANONICAL_KPI_LIST.length).toBeGreaterThanOrEqual(requiredKeys.length);

    for (const key of requiredKeys) {
      const entry = getCanonicalKpiDefinition(key);
      expect(entry).toBeDefined();
      expect(CANONICAL_KPI_DICTIONARY[key]).toEqual(entry);
      expect(entry.label.length).toBeGreaterThan(3);
      expect(entry.formula.length).toBeGreaterThan(5);
      expect(entry.sqlOrEngineSource.length).toBeGreaterThan(5);
      expect(entry.ownerRole).toContain("CFO");
      expect(entry.decisionRef).toContain("DEC-F04");
      expect(entry.currencyPolicy.length).toBeGreaterThan(10);
      expect(entry.nullVsZeroRule).toContain("G02 BLANK ≠ ZERO");
      expect(entry.confidenceRule.length).toBeGreaterThan(10);

      const baseRoute = stripQueryAndHash(entry.drillDownHref);
      expect(
        PAGE_GUARDED_ROUTES.includes(baseRoute),
        `KPI ${key} drillDownHref '${entry.drillDownHref}' (${baseRoute}) PAGE_GUARDED_ROUTES içinde bulunmalı`,
      ).toBe(true);

      const tooltip = formatKpiTooltip(key);
      expect(tooltip).toContain(entry.label);
      expect(tooltip).toContain(entry.formula);
      expect(tooltip).toContain("G02 BLANK ≠ ZERO");
    }

    expect(decisionConfidenceTier(92)).toBe("high");
    expect(decisionConfidenceTier(80)).toBe("high");
    expect(decisionConfidenceTier(65)).toBe("medium");
    expect(decisionConfidenceTier(55)).toBe("medium");
    expect(decisionConfidenceTier(40)).toBe("low");
  });

  it("2. debtServiceModel TRY-dışı (USD/EUR/GBP) vadeleri 1:1 TRY serisine ASLA karıştırmaz ve BLANK != ZERO ile ölçülmüş 0'ı ayırır", () => {
    const items = [
      // 2026-12: 30.000 TRY çek + 2.000 USD çek + 1.500 EUR taksit + 800 GBP çek + 20.000 TRY taksit
      { id: "c-try-1", dueDate: "2026-12-05", amount: 30_000, currency: "TRY", direction: "outflow" as const, kind: "check" as const, label: "TRY Çek" },
      { id: "c-usd-1", dueDate: "2026-12-10", amount: 2_000, currency: "USD", direction: "outflow" as const, kind: "check" as const, label: "USD Çek" },
      { id: "c-gbp-1", dueDate: "2026-12-12", amount: 800, currency: "GBP", direction: "outflow" as const, kind: "check" as const, label: "GBP Çek" },
      { id: "l-try-1", dueDate: "2026-12-15", amount: 20_000, currency: "TRY", direction: "outflow" as const, kind: "loan_installment" as const, label: "TRY Taksit" },
      { id: "l-eur-1", dueDate: "2026-12-18", amount: 1_500, currency: "EUR", direction: "outflow" as const, kind: "loan_installment" as const, label: "EUR Taksit" },
      // 2027-01: tüm eşleşen çek kalemleri NULL -> null (BLANK != ZERO); kredi taksiti ölçülmüş 0 -> 0
      { id: "c-null-1", dueDate: "2027-01-08", amount: null, currency: "TRY", direction: "outflow" as const, kind: "check" as const, label: "Eksik Çek" },
      { id: "l-zero-1", dueDate: "2027-01-15", amount: 0, currency: "TRY", direction: "outflow" as const, kind: "loan_installment" as const, label: "Sıfır Taksit" },
      // 2027-02: yalnız çek var (12.500 TRY), kredi taksiti hiç yok -> kredi taksiti 0 (bilinen boş ay)
      { id: "c-try-2", dueDate: "2027-02-10", amount: 12_500, currency: "TRY", direction: "outflow" as const, kind: "check" as const, label: "Şubat Çek" },
    ];

    const model = debtServiceModel(items, "2026-12-03");
    expect(model.currencyCode).toBe("TRY");
    expect(model.unknownCount).toBe(1);
    expect(model.description).toContain("3 TRY-dışı kalem 1:1 TRY toplamına karıştırılmadı");
    expect(model.sourceHref).toBe("/finance/maturities");

    const checkSeries = model.series.find((s) => s.id === "check")!;
    const loanSeries = model.series.find((s) => s.id === "loan_installment")!;

    // 2026-12: yalnız 30.000 TRY ve 20.000 TRY (2.000 USD + 800 GBP + 1.500 EUR 1:1 eklenmedi!)
    const chkDec = checkSeries.points.find((p) => p.key === "2026-12")!;
    const loanDec = loanSeries.points.find((p) => p.key === "2026-12")!;
    expect(chkDec.value).toBe(30_000);
    expect(chkDec.meta?.foreignCurrencyCount).toBe(2);
    expect(loanDec.value).toBe(20_000);
    expect(loanDec.meta?.foreignCurrencyCount).toBe(1);
    expect(chkDec.href).toBe("/finance/maturities");

    // 2027-01: çek NULL -> null; taksit ölçülmüş 0 -> 0
    expect(checkSeries.points.find((p) => p.key === "2027-01")?.value).toBeNull();
    expect(loanSeries.points.find((p) => p.key === "2027-01")?.value).toBe(0);

    // 2027-02: çek 12.500 TRY; taksit hiç yok -> 0
    expect(checkSeries.points.find((p) => p.key === "2027-02")?.value).toBe(12_500);
    expect(loanSeries.points.find((p) => p.key === "2027-02")?.value).toBe(0);
  });

  it("3. F5.2 profitabilityModel fiili 7xx, tahmini ve senaryo bağlamını grafik, CSV ve XLSX'te birebir korur; margin_rate == null 0 olarak çizilmez", async () => {
    const parts = [
      { part_code: "P-LOSS", part_name: "Zararlı Mil", margin_rate: -0.125 },
      { part_code: "P-ZERO", part_name: "Başabaş Burç", margin_rate: 0 },
      { part_code: "P-NULL", part_name: "Fiyatsız Flanş", margin_rate: null },
      { part_code: "P-POS", part_name: "Kârlı Gövde", margin_rate: 0.24 },
    ];

    const actual7xx = profitabilityModel(parts, "2026-12-03", {
      basis: "actual_7xx",
      scenarioName: "overtime",
    });
    expect(actual7xx.title).toContain("Fiili (7xx Yönetim Defteri)");
    expect(actual7xx.title).toContain("overtime");
    expect(actual7xx.sourceLabel).toContain("7xx");
    expect(actual7xx.sourceHref).toBe("/production/profitability?basis=actual");
    expect(actual7xx.unknownCount).toBe(1);

    const pts = actual7xx.series[0]!.points;
    expect(pts.find((p) => p.key === "P-LOSS")?.value).toBe(-0.125);
    expect(pts.find((p) => p.key === "P-ZERO")?.value).toBe(0);
    expect(pts.find((p) => p.key === "P-NULL")?.value).toBeNull();
    expect(pts.find((p) => p.key === "P-POS")?.value).toBe(0.24);

    const csv = chartToCsv(actual7xx);
    expect(csv).toContain('"P-ZERO","P-ZERO","0"');
    expect(csv).toContain('"P-NULL","P-NULL",""');

    const estimated = profitabilityModel(parts, "2026-12-03", { basis: "estimated" });
    expect(estimated.title).toContain("Tahmini (Kitabi Model)");
    expect(estimated.sourceHref).toBe("/production/profitability?basis=estimated");

    const scenarioMod = profitabilityModel(parts, "2026-12-03", {
      basis: "scenario",
      scenarioName: "vardiya-2",
    });
    expect(scenarioMod.title).toContain("Senaryo (vardiya-2)");

    const xlsxBuf = await toXlsxBuffer([
      {
        name: "Karlılık",
        rows: [
          ["Parça", "Marj"],
          ...pts.map((p) => [p.label, p.value]),
        ],
      },
    ]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ArrayBuffer);
    const ws = wb.getWorksheet("Karlılık")!;
    expect(ws.getRow(3).getCell(2).value).toBe(0); // P-ZERO -> numeric 0
    expect(ws.getRow(4).getCell(2).value).toBeNull(); // P-NULL -> empty cell (null)
  });

  it("4. Tüm grafik modellerindeki drill-down bağlantıları ve GBP para birimi biçimlendirmesi kanonik rotalara hatasız iner", () => {
    expect(OVERVIEW_CHART_CURRENCIES).toEqual(["CONSOLIDATED", "TRY", "USD", "EUR", "GBP"]);
    expect(formatChartValue(1500, "currency", "GBP")).toContain("GBP");
    expect(formatChartValue(null, "currency", "GBP")).toBe("TUTAR EKSİK");

    const cashM = cashTrendModel(
      [{ monthStart: "2026-12-01", opening: 1000, income: 500, expense: 200, closing: 1300 }],
      "2026-12-03",
    );
    const incM = incomeExpenseModel(
      [{ monthStart: "2026-12-01", opening: 1000, income: 500, expense: 200, closing: 1300 }],
      "2026-12-03",
    );
    const payM = paymentPressureModel(
      [
        {
          id: "i1",
          payment_id: "p1",
          name: "Tedarik",
          due_date: "2026-12-09",
          amount: 4000,
          amount_status: "known",
          status: "planned",
          paid_amount: 0,
          risk_level: "low",
          risk_reasons: [],
          note: null,
          currency: "TRY",
        },
      ],
      "2026-12-03",
    );
    const capM = capacityModel(
      [{ operation_type: "torna", utilization_rate: 0.82, capacity_model_name: "Ana" }],
      "2026-12-03",
    );
    const profM = profitabilityModel(
      [{ part_code: "FL-01", part_name: "Flanş", margin_rate: 0.18 }],
      "2026-12-03",
    );
    const dashM = paymentDashboardChart(
      [
        {
          dueDate: "2026-12-10",
          status: "planned",
          count: 1,
          knownAmount: 750,
          knownCount: 1,
          unknownCount: 0,
          maxAmount: 750,
          openCount: 1,
          flagKnownSum: 750,
          flagMaxAmount: 750,
          flagForeignCount: 0,
          foreignCurrencyCount: 0,
          criticalCount: 0,
          flexibleCount: 1,
          optionalCount: 0,
          unclassifiedCount: 0,
        },
      ],
      "2026-12-03",
      undefined,
      { currencyLabel: "GBP", currencyCode: "GBP" },
    );
    const ovPrimary = computeOverviewPrimary(
      {
        monthTotalCount: 1,
        monthMissingCount: 0,
        cashMonths: [],
        activeInstances: [],
        maturities: [],
        dq: {
          openReviewCount: 0,
          highOpenCount: 0,
          reconciliationSignalCount: 0,
          missingAmountCount: 0,
          externalPendingCount: 0,
          capacityTotalCount: 0,
          staleProductionRateCount: 0,
          firstCapacityStale: false,
        },
        treasuryRows: [
          { currency: "GBP", account_count: 1, unknown_opening_count: 0, available_now: "2500.00" },
        ],
        fxRates: [{ base_currency: "GBP", rate: "43.80", rate_date: "2026-12-03" }],
        forecastRows: [
          {
            flow_date: "2026-12-05",
            currency: "GBP",
            source_kind: "invoice",
            inflow: "600.00",
            outflow: "200.00",
            net_flow: "400.00",
            item_count: 2,
          },
        ],
        checkPortfolio: [],
      },
      "2026-12-03",
    );

    const gbpPressure = ovPrimary.chartsByCurrency.GBP.pressureChart;
    const gbpBalance = ovPrimary.chartsByCurrency.GBP.balanceChart;
    expect(gbpPressure.currencyCode).toBe("GBP");
    expect(gbpBalance.currencyCode).toBe("GBP");
    expect(gbpBalance.series[0]?.points.find((p) => p.key === "2026-12-05")?.value).toBe(2900);

    const collectedHrefs = [
      cashM.series[0]?.points[0]?.href,
      incM.series[0]?.points[0]?.href,
      payM.series.find((s) => s.id === "planned")?.points[0]?.href,
      payM.sourceHref,
      dashM.series.find((s) => s.id === "planned")?.points[0]?.href,
      dashM.sourceHref,
      capM.series[0]?.points[0]?.href,
      profM.series[0]?.points[0]?.href,
      gbpPressure.series.find((s) => s.id === "expected-inflow")?.points[0]?.href,
      gbpBalance.series[0]?.points[0]?.href,
    ].filter((h): h is string => Boolean(h));

    expect(collectedHrefs).toContain("/cashflow/monthly?month=2026-12");
    expect(collectedHrefs).toContain("/payments/calendar?date=2026-12-09");
    expect(collectedHrefs).toContain("/payments/items");
    expect(collectedHrefs).toContain("/production/capacity");
    expect(collectedHrefs).toContain("/production/profitability");
    expect(collectedHrefs).toContain("/finance/receivables");

    for (const href of collectedHrefs) {
      const base = stripQueryAndHash(href);
      expect(PAGE_GUARDED_ROUTES.includes(base), `Hedef rota ${base} mevcut olmalı`).toBe(true);
    }
  });

  it("5. /api/analytics/export ve /api/payments/dashboard-chart oturumsuz istekte 401, yetkisiz rolde (kiosk_operator) 403 döndürür", async () => {
    // 1) Oturumsuz -> 401
    mockedSessionUser = null;
    const unauthExportGet = await exportAnalyticsGet(
      new Request("http://localhost/api/analytics/export?analysis=period_over_period&format=csv"),
    );
    expect(unauthExportGet.status).toBe(401);
    await expect(unauthExportGet.json()).resolves.toMatchObject({
      error: { code: "unauthorized" },
    });

    const unauthExportPost = await exportAnalyticsPost(
      new Request("http://localhost/api/analytics/export", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          host: "localhost",
        },
        body: JSON.stringify({ filename: "test", sheets: [{ name: "S1", rows: [["A"], [1]] }] }),
      }),
    );
    expect(unauthExportPost.status).toBe(401);

    const unauthChartGet = await dashboardChartGet(
      new Request("http://localhost/api/payments/dashboard-chart?currency=GBP"),
    );
    expect(unauthChartGet.status).toBe(401);
    await expect(unauthChartGet.json()).resolves.toMatchObject({
      error: { code: "unauthorized" },
    });

    // 2) Yetkisiz rol (kiosk_operator) -> 403 (forbidden, 401 değil!)
    mockedSessionUser = {
      id: "00000000-0000-0000-0000-000000000099",
      username: "kiosk-op",
      displayName: "Kiosk Operatörü",
      role: "kiosk_operator" as unknown as AppRole,
      mustChangePassword: false,
    };

    const kioskExportGet = await exportAnalyticsGet(
      new Request("http://localhost/api/analytics/export?analysis=period_over_period&format=csv"),
    );
    expect(kioskExportGet.status).toBe(403);
    await expect(kioskExportGet.json()).resolves.toMatchObject({
      error: { code: "forbidden" },
    });

    const kioskExportPost = await exportAnalyticsPost(
      new Request("http://localhost/api/analytics/export", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          host: "localhost",
        },
        body: JSON.stringify({ filename: "test", sheets: [{ name: "S1", rows: [["A"], [1]] }] }),
      }),
    );
    expect(kioskExportPost.status).toBe(403);

    const kioskChartGet = await dashboardChartGet(
      new Request("http://localhost/api/payments/dashboard-chart?currency=GBP"),
    );
    expect(kioskChartGet.status).toBe(403);
    await expect(kioskChartGet.json()).resolves.toMatchObject({
      error: { code: "forbidden" },
    });
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — Harcanabilir İzole PostgreSQL 16.14 (`mas_radar_f61_verify` @ `127.0.0.1:55461`)
 *           Uçtan Uca Çoklu-Döviz, KPI Paritesi, G02 BLANK != ZERO, Export Birebirliği & RLS
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F6.1 · İzole PostgreSQL 16 (mas_radar_f61_verify): Çoklu-Döviz (TRY/USD/EUR/GBP), KPI Paritesi, G02 BLANK!=ZERO, Export & CSG-04 RLS",
  () => {
    let adminPool: Pool;
    let defaultEntityId = "";
    const actors: Record<AppRole, SessionUser> = {} as Record<AppRole, SessionUser>;

    async function resetF61Tables() {
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("alter table public.invoice_lines disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_allocations");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.invoice_lines enable trigger user");
        await client.query("delete from public.metric_snapshots");
        await client.query("delete from public.loan_installments");
        await client.query("delete from public.loans");
        await client.query("delete from public.checks");
        await client.query("delete from public.payment_instances");
        await client.query("delete from public.payments");
        await client.query("delete from public.cashflow_lines");
        await client.query("delete from public.cashflow_months");
        await client.query("delete from public.bank_transactions");
        await client.query("delete from public.bank_accounts");
        await client.query("delete from public.cash_accounts");
        await client.query("delete from public.parties");
        await client.query("delete from public.user_legal_entities");
        await client.query("delete from public.branches where code like 'F61-%'");
        await client.query("delete from public.legal_entities where is_default = false");
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_F61_DB_URL!;
      adminPool = new Pool({
        connectionString: ownerConn,
        max: 4,
        connectionTimeoutMillis: 60_000,
      });

      const infoRes = await adminPool.query<{ d: string; p: number }>(
        "select current_database() as d, inet_server_port()::int as p",
      );
      const currentDb = infoRes.rows[0]!.d;
      const currentPort = infoRes.rows[0]!.p;
      if (!isDisposableDatabaseName(currentDb) || currentDb === "mas_radar_dev" || currentPort === 5432) {
        throw new Error(
          `GÜVENLİK İHLALİ: '${currentDb}' (port ${currentPort}) izole doğrulama kümesi değil!`,
        );
      }

      const leRes = await adminPool.query<{ id: string }>(
        "select id::text as id from public.legal_entities where is_default = true limit 1",
      );
      defaultEntityId = leRes.rows[0]!.id;

      for (const role of APP_ROLES) {
        const uRes = await adminPool.query<{ id: string; username: string; display_name: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-NOT-A-SECRET', $2, $3, true, false)
           on conflict (username) do update
             set role = excluded.role,
                 is_active = true,
                 must_change_password = false
           returning id::text as id, username, display_name`,
          [`f61-${role}`, `F6.1 ${role}`, role],
        );
        actors[role] = {
          id: uRes.rows[0]!.id,
          username: uRes.rows[0]!.username,
          displayName: uRes.rows[0]!.display_name,
          role,
          mustChangePassword: false,
        };
      }
    }, PG_TIMEOUT_MS);

    beforeEach(async () => {
      mockedSessionUser = undefined;
      await resetF61Tables();
    }, PG_TIMEOUT_MS);

    afterAll(async () => {
      await resetF61Tables().catch(() => undefined);
      await getPool().end().catch(() => undefined);
      await adminPool?.end();
    }, PG_TIMEOUT_MS);

    it(
      "6. Çoklu-döviz (TRY + USD + EUR + GBP) veri setinde collectMetricSnapshots, /api/payments/dashboard-chart (GBP|TRY|CONSOLIDATED) ve /, /finance, /insights, /insights/analysis KPI paritesini 0 kuruş sapma ve 0 DB yazımıyla doğrular",
      async () => {
        const TODAY = "2026-12-03";
        const client = await adminPool.connect();
        try {
          await client.query("begin");

          // 1) TCMB Spot Kurları: USD = 34.5000, EUR = 37.2000, GBP = 43.8000
          for (const [ccy, rateVal] of [
            ["USD", "34.5000"],
            ["EUR", "37.2000"],
            ["GBP", "43.8000"],
          ] as const) {
            await client.query(
              `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
               values ($1, 'TRY', $2::numeric, $3::date, 'tcmb')`,
              [ccy, rateVal, TODAY],
            );
          }

          // 2) Kasa / Banka Hesapları: TRY 250.000, USD 4.000, EUR 3.000, GBP 2.000 (tümü FIN-03 doğrulanmış)
          for (const [name, ccy, opening] of [
            ["F61 Ana TRY Hesap", "TRY", "250000.00"],
            ["F61 İhracat USD Hesap", "USD", "4000.00"],
            ["F61 Avrupa EUR Hesap", "EUR", "3000.00"],
            ["F61 İngiltere GBP Hesap", "GBP", "2000.00"],
          ] as const) {
            await client.query(
              `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
               values ($1, 'bank_account', $2, $3::numeric, true, $4::uuid)`,
              [name, ccy, opening, defaultEntityId],
            );
          }

          // 3) Cari Taraflar & Açık Faturalar (AR & AP: TRY + USD + EUR + GBP)
          const custRes = await client.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('F61 Müşteri A.Ş.', 'f61 musteri a.s.', 'customer') returning id::text as id`,
          );
          const vendRes = await client.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('F61 Tedarikçi Ltd.', 'f61 tedarikci ltd.', 'vendor') returning id::text as id`,
          );
          const custId = custRes.rows[0]!.id;
          const vendId = vendRes.rows[0]!.id;

          // Satış faturaları (AR): 120.000 TRY + 2.000 USD + 1.000 GBP
          for (const [invNo, ccy, amt] of [
            ["F61-SLS-TRY", "TRY", "120000.00"],
            ["F61-SLS-USD", "USD", "2000.00"],
            ["F61-SLS-GBP", "GBP", "1000.00"],
          ] as const) {
            await client.query(
              `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
               values ($1::uuid, $2, 'sales', 'open', '2026-11-15'::date, '2026-12-20'::date, $3, $4::numeric, 0, $4::numeric, $5::uuid)`,
              [custId, invNo, ccy, amt, defaultEntityId],
            );
          }

          // Alış faturaları (AP): 75.000 TRY + 1.500 EUR
          for (const [invNo, ccy, amt] of [
            ["F61-PUR-TRY", "TRY", "75000.00"],
            ["F61-PUR-EUR", "EUR", "1500.00"],
          ] as const) {
            await client.query(
              `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
               values ($1::uuid, $2, 'purchase', 'open', '2026-11-15'::date, '2026-12-22'::date, $3, $4::numeric, 0, $4::numeric, $5::uuid)`,
              [vendId, invNo, ccy, amt, defaultEntityId],
            );
          }

          // 4) 7 Günlük Ödeme Kalemleri (`[2026-12-03, 2026-12-09]`):
          // TRY: 45.000 - 10.000 kısmi = 35.000 kalan; USD: 1.200; EUR: 800; GBP: 500
          for (const [name, ccy, amt, paid, status, due] of [
            ["F61 TRY Ödeme", "TRY", "45000.00", "10000.00", "partial", "2026-12-05"],
            ["F61 USD Ödeme", "USD", "1200.00", null, "planned", "2026-12-06"],
            ["F61 EUR Ödeme", "EUR", "800.00", null, "planned", "2026-12-07"],
            ["F61 GBP Ödeme", "GBP", "500.00", null, "unpaid", "2026-12-08"],
          ] as const) {
            const pRes = await client.query<{ id: string }>(
              `insert into public.payments (name, currency, default_amount, recurrence_type, status, legal_entity_id)
               values ($1, $2, $3::numeric, 'one_off', 'active', $4::uuid) returning id::text as id`,
              [name, ccy, amt, defaultEntityId],
            );
            await client.query(
              `insert into public.payment_instances (payment_id, instance_month, due_date, amount, paid_amount, amount_status, status, currency, direction, legal_entity_id)
               values ($1::uuid, '2026-12-01'::date, $2::date, $3::numeric, $4::numeric, 'known', $5, $6, 'outflow', $7::uuid)`,
              [pRes.rows[0]!.id, due, amt, paid, status, ccy, defaultEntityId],
            );
          }

          // 5) Krediler & Çekler (TRY + USD + EUR + GBP)
          const tryLoanRes = await client.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, installment_count, total_payment, legal_entity_id)
             values ('F61 TRY Kredi', 90000.00, 'TRY', 2, 90000.00, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          await client.query(
            `insert into public.loan_installments (loan_id, installment_no, due_date, amount, status)
             values ($1::uuid, 1, '2026-12-15'::date, 30000.00, 'planned'),
                    ($1::uuid, 2, '2027-02-15'::date, 60000.00, 'planned')`,
            [tryLoanRes.rows[0]!.id],
          );

          const usdLoanRes = await client.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, installment_count, total_payment, legal_entity_id)
             values ('F61 USD Exim Kredi', 5000.00, 'USD', 2, 5000.00, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          await client.query(
            `insert into public.loan_installments (loan_id, installment_no, due_date, amount, status)
             values ($1::uuid, 1, '2026-12-18'::date, 1000.00, 'planned'),
                    ($1::uuid, 2, '2027-02-18'::date, 4000.00, 'planned')`,
            [usdLoanRes.rows[0]!.id],
          );

          await client.query(
            `insert into public.checks (direction, status, maturity_date, amount, currency, counterparty_label, legal_entity_id)
             values ('outflow', 'issued_to_vendor', '2026-12-20'::date, 2500.00, 'EUR', 'F61 EUR Çek', $1::uuid),
                    ('outflow', 'planned', '2026-12-06'::date, 1500.00, 'GBP', 'F61 GBP Çek', $1::uuid)`,
            [defaultEntityId],
          );

          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }

        // Bağımsız BigInt Kuruş Oracle Beklentileri:
        const oraCashConsTry = oraToMoneyNumber(
          oraKurus("250000.00") +
            oraConvertForeignToTryKurus("4000.00", "34.5000") +
            oraConvertForeignToTryKurus("3000.00", "37.2000") +
            oraConvertForeignToTryKurus("2000.00", "43.8000"),
        ); // 250000 + 138000 + 111600 + 87600 = 587200.00
        expect(oraCashConsTry).toBe(587_200);

        const oraOut7ConsTry = oraToMoneyNumber(
          oraKurus("35000.00") +
            oraConvertForeignToTryKurus("1200.00", "34.5000") +
            oraConvertForeignToTryKurus("800.00", "37.2000") +
            oraConvertForeignToTryKurus("500.00", "43.8000"),
        ); // 35000 + 41400 + 29760 + 21900 = 128060.00
        expect(oraOut7ConsTry).toBe(128_060);

        const oraArConsTry = oraToMoneyNumber(
          oraKurus("120000.00") +
            oraConvertForeignToTryKurus("2000.00", "34.5000") +
            oraConvertForeignToTryKurus("1000.00", "43.8000"),
        ); // 120000 + 69000 + 43800 = 232800.00
        expect(oraArConsTry).toBe(232_800);

        const oraApConsTry = oraToMoneyNumber(
          oraKurus("75000.00") + oraConvertForeignToTryKurus("1500.00", "37.2000"),
        ); // 75000 + 55800 = 130800.00
        expect(oraApConsTry).toBe(130_800);

        const oraLoanRemConsTry = oraToMoneyNumber(
          oraKurus("90000.00") + oraConvertForeignToTryKurus("5000.00", "34.5000"),
        ); // 90000 + 172500 = 262500.00

        const oraDebt30ConsTry = oraToMoneyNumber(
          oraKurus("30000.00") +
            oraConvertForeignToTryKurus("1000.00", "34.5000") +
            oraConvertForeignToTryKurus("2500.00", "37.2000") +
            oraConvertForeignToTryKurus("1500.00", "43.8000"),
        ); // 30000 + 34500 + 93000 + 65700 = 223200.00

        // A) collectMetricSnapshots doğrulaması (0 adet 1:1 döviz karışması!)
        const snapshots = await collectMetricSnapshots(adminPool, TODAY);
        const loanSnap = snapshots.find((s) => s.metricKey === "loan_remaining")!;
        expect(loanSnap.valueNumeric).toBe(90_000); // Yalnız TRY! 5.000 USD asla 95.000 olarak karışmaz
        expect(loanSnap.meta?.foreignCurrencyCount).toBe(1);
        expect(loanSnap.meta?.foreignBuckets).toEqual([
          { currency: "USD", count: 1, knownAmount: 5_000, unknownCount: 0 },
        ]);

        const mat7d = snapshots.find((s) => s.metricKey === "maturity_outflow" && s.dimensionKey === "7d")!;
        expect(mat7d.valueNumeric).toBe(0); // 7 günde yalnız 1.500 GBP çek var -> saf TRY = 0
        expect(mat7d.meta?.foreignCurrencyCount).toBe(1);

        const mat30d = snapshots.find((s) => s.metricKey === "maturity_outflow" && s.dimensionKey === "30d")!;
        expect(mat30d.valueNumeric).toBe(30_000); // Yalnız 30.000 TRY taksit; USD/EUR/GBP ayrı meta'da!
        expect(mat30d.meta?.foreignCurrencyCount).toBe(3);

        // Snapshot DB yazımı (check constraint uyumu)
        const snapClient = await adminPool.connect();
        try {
          await snapClient.query("begin");
          const written = await writeMetricSnapshotsWithClient(snapClient, TODAY, snapshots, actors.admin.id);
          expect(written).toBe(snapshots.length);
          await snapClient.query("commit");
        } finally {
          snapClient.release();
        }

        // B) Ekranlar arası kanonik KPI paritesi (/, /finance, /insights, /insights/analysis)
        const [canonicalKpis, outflow7d, fxMap, finDash, ovPrimary, confSummary] = await Promise.all([
          loadCanonicalKpis(adminPool, TODAY),
          loadCanonicalOutflow7dKpi(adminPool, TODAY),
          loadLatestTryFxRateMap(adminPool, TODAY),
          loadFinanceDashboard(adminPool, TODAY),
          loadOverviewPrimary(adminPool, TODAY),
          loadCanonicalDecisionConfidence(adminPool),
        ]);
        const ovSecondary = await loadOverviewSecondary(adminPool, ovPrimary);

        // 1. Serbest Kasa Paritesi (`/` === `/insights`)
        const insightsCashCons = consolidateCanonicalBucketsTry(
          canonicalKpis.treasuryCash.availableNowTry,
          canonicalKpis.treasuryCash.foreignBuckets.map((b) => ({
            currency: b.currency,
            total: b.availableNow,
            count: b.accountCount,
          })),
          fxMap,
        );
        expect(canonicalKpis.treasuryCash.availableNowTry).toBe(250_000);
        expect(ovPrimary.heroPrimary.freeCashTryOnly).toBe(250_000);
        expect(ovPrimary.heroPrimary.cashByCurrency.GBP).toBe(2_000);
        expect(insightsCashCons.consolidatedTry).toBe(oraCashConsTry);
        expect(ovPrimary.heroPrimary.freeCashConsolidatedTry).toBe(oraCashConsTry);

        // 2. 7 Günlük Çıkış Paritesi (`/` === `/insights`)
        expect(outflow7d.tryRemainingTotal).toBe(35_000);
        expect(ovPrimary.weekOutflow.total).toBe(35_000);
        const insightsOut7Cons = consolidateCanonicalBucketsTry(
          outflow7d.tryRemainingTotal,
          outflow7d.foreignBuckets,
          fxMap,
        );
        expect(insightsOut7Cons.consolidatedTry).toBe(oraOut7ConsTry);

        // 3. Açık Alacak & Açık Borç Paritesi (`/` === `/finance` === `/insights`)
        const arCons = consolidateCanonicalBucketsTry(
          canonicalKpis.openReceivables.tryTotal,
          canonicalKpis.openReceivables.foreignBuckets,
          fxMap,
        );
        const apCons = consolidateCanonicalBucketsTry(
          canonicalKpis.openPayables.tryTotal,
          canonicalKpis.openPayables.foreignBuckets,
          fxMap,
        );
        expect(arCons.consolidatedTry).toBe(oraArConsTry);
        expect(ovSecondary.heroSecondary.receivablesOpenTry).toBe(oraArConsTry);
        expect(apCons.consolidatedTry).toBe(oraApConsTry);
        expect(ovSecondary.heroSecondary.payablesOpenTry).toBe(oraApConsTry);

        // 4. Finansman Özeti Kredi & 30G Borç Servisi Paritesi
        expect(finDash.summary.remainingAmount).toBe(90_000);
        expect(finDash.summary.remainingConsolidatedTry).toBe(oraLoanRemConsTry);
        expect(finDash.summary.due30ConsolidatedTry).toBe(oraDebt30ConsTry);

        // 5. Karar Güveni Paritesi (`/` === `/finance` === `/insights` === `/insights/analysis`)
        expect(confSummary.score).toBe(ovPrimary.dataQuality.decisionConfidence);
        expect(confSummary.tier).toBe(decisionConfidenceTier(ovPrimary.dataQuality.decisionConfidence));

        // 6. Ana Ekran GBP Grafiği & /api/payments/dashboard-chart?currency=GBP|TRY|CONSOLIDATED
        expect(ovPrimary.chartsByCurrency.GBP.balanceChart.currencyCode).toBe("GBP");
        expect(ovPrimary.chartsByCurrency.GBP.pressureChart.currencyCode).toBe("GBP");

        const gbpDash = await loadPaymentDashboardForCurrency(adminPool, TODAY, "2028-12-03", "GBP");
        expect(gbpDash.buckets).toHaveLength(1);
        expect(gbpDash.buckets[0]?.knownAmount).toBe(500);
        expect(gbpDash.buckets[0]?.dueDate).toBe("2026-12-08");

        mockedSessionUser = actors.finance_manager;
        const gbpChartRes = await runAsUser(actors.finance_manager, () =>
          dashboardChartGet(
            new Request("http://localhost/api/payments/dashboard-chart?currency=GBP"),
          ),
        );
        expect(gbpChartRes.status).toBe(200);
        const gbpChartJson = (await gbpChartRes.json()) as {
          currencyCode?: string;
          title: string;
          series: Array<{ id: string; points: Array<{ key: string; value: number | null }> }>;
        };
        expect(gbpChartJson.currencyCode).toBe("GBP");
        expect(gbpChartJson.title).toContain("GBP");

        // C) Salt-okunur GET render kontrolü (/, /finance, /insights, /insights/analysis -> 0 DB yazımı!)
        const beforeAudit = await adminPool.query<{ n: number }>(
          "select count(*)::int as n from public.audit_logs",
        );
        await runAsUser(actors.finance_manager, async () => {
          const homeTree = await AnaEkranPage();
          const finTree = await FinanceSummaryPage();
          const insTree = await InsightsOverviewPage();
          const anaTree = await AnalysisPage({ searchParams: Promise.resolve({ comparison: "mom", asOf: TODAY }) });

          for (const [label, tree] of [
            ["/", homeTree],
            ["/finance", finTree],
            ["/insights", insTree],
            ["/insights/analysis", anaTree],
          ] as const) {
            const strips = collectCanonicalStrips(tree);
            expect(strips.length, `${label} CanonicalContextStrip içermeli`).toBeGreaterThanOrEqual(1);
            const html = renderToStaticMarkup(createElement(CanonicalContextStrip, strips[0]!));
            expect(html).toContain('data-testid="canonical-context-strip"');
            expect(html).toContain("Veri tarihi (asOf):");
            expect(html).toContain("Güven:");
          }
        });
        const afterAudit = await adminPool.query<{ n: number }>(
          "select count(*)::int as n from public.audit_logs",
        );
        expect(afterAudit.rows[0]!.n).toBe(beforeAudit.rows[0]!.n);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "7. G02 BLANK != ZERO vs Ölçülmüş 0: FIN-03 opening_balance IS NULL ve amount IS NULL kayıtları null/boşluk üretirken, doğrulanmış 0.00 kayıtları 0 üretir",
      async () => {
        const TODAY = "2026-12-03";

        // ── DURUM A: NULL (Bilinmeyen) Kayıtlar ──
        await adminPool.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F61 Null Kasa', 'bank_account', 'TRY', null, true, $1::uuid)`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.loans (name, principal, currency, installment_count, status, legal_entity_id)
           values ('F61 Takvimsiz Bilinmeyen Kredi', 50000.00, 'TRY', 6, 'unknown', $1::uuid)`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.checks (direction, status, maturity_date, amount, currency, counterparty_label, legal_entity_id)
           values ('outflow', 'planned', '2026-12-14'::date, null, 'TRY', 'F61 Null Çek', $1::uuid)`,
          [defaultEntityId],
        );
        const nullPayRes = await adminPool.query<{ id: string }>(
          `insert into public.payments (name, currency, default_amount, amount_confidence, recurrence_type, status, legal_entity_id)
           values ('F61 Null Ödeme', 'TRY', null, 'unknown', 'one_off', 'active', $1::uuid) returning id::text as id`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, amount_status, status, currency, direction, legal_entity_id)
           values ($1::uuid, '2026-12-01'::date, '2026-12-07'::date, null, 'missing', 'planned', 'TRY', 'outflow', $2::uuid)`,
          [nullPayRes.rows[0]!.id, defaultEntityId],
        );
        await adminPool.query(
          `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, closing_balance)
           values ('2026-12-01'::date, null, 10000.00, 4000.00, null)`,
        );

        const nullCash = await loadCanonicalTreasuryCashKpi(adminPool);
        expect(nullCash.availableNowTry).toBeNull();
        expect(nullCash.cashSourceStatus).toBe("PARTIAL_MISSING_OPENING");

        const nullOv = await loadOverviewPrimary(adminPool, TODAY);
        expect(nullOv.heroPrimary.freeCashConsolidatedTry).toBeNull();
        expect(nullOv.heroPrimary.freeCashTryOnly).toBeNull();
        expect(
          nullOv.chartsByCurrency.TRY.balanceChart.series[0]?.points.every((p) => p.value === null),
        ).toBe(true);

        const nullSnaps = await collectMetricSnapshots(adminPool, TODAY);
        expect(nullSnaps.find((s) => s.metricKey === "loan_remaining")?.valueNumeric).toBeNull();
        expect(
          nullSnaps.find((s) => s.metricKey === "maturity_outflow" && s.dimensionKey === "30d")?.valueNumeric,
        ).toBeNull();

        mockedSessionUser = actors.finance_operator;
        const nullChartRes = await runAsUser(actors.finance_operator, () =>
          dashboardChartGet(
            new Request("http://localhost/api/payments/dashboard-chart?currency=TRY"),
          ),
        );
        const nullChartBody = (await nullChartRes.json()) as {
          series: Array<{ id: string; points: Array<{ key: string; value: number | null }> }>;
        };
        const nullPlannedPt = nullChartBody.series
          .find((s) => s.id === "planned")
          ?.points.find((p) => p.key === "2026-12-07");
        expect(nullPlannedPt?.value).toBeNull();

        const nullBridgeCsvRes = await runAsUser(actors.finance_operator, () =>
          exportAnalyticsGet(
            new Request(
              `http://localhost/api/analytics/export?analysis=cash_bridge&asOf=${TODAY}&from=2026-12&to=2026-12&format=csv`,
            ),
          ),
        );
        expect(nullBridgeCsvRes.status).toBe(200);
        const nullCsvRows = parseCsvSemicolon(await nullBridgeCsvRes.text());
        const computedEndRowNull = nullCsvRows.find((r) => r[0] === "Hesaplanan kapanış");
        expect(computedEndRowNull?.[1]).toBe(""); // NULL -> boş hücre ("")

        // ── DURUM B: Doğrulanmış Ölçülmüş 0.00 Kayıtlar ──
        await resetF61Tables();
        await adminPool.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F61 Sıfır Kasa', 'bank_account', 'TRY', 0.00, true, $1::uuid)`,
          [defaultEntityId],
        );
        const zeroLoanRes = await adminPool.query<{ id: string }>(
          `insert into public.loans (name, principal, currency, installment_count, total_payment, status, legal_entity_id)
           values ('F61 Kapanmış Kredi', 50000.00, 'TRY', 1, 50000.00, 'closed', $1::uuid) returning id::text as id`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.loan_installments (loan_id, installment_no, due_date, amount, paid_amount, status, paid_at)
           values ($1::uuid, 1, '2026-11-15'::date, 50000.00, 50000.00, 'paid', '2026-11-15T10:00:00Z'::timestamptz)`,
          [zeroLoanRes.rows[0]!.id],
        );
        await adminPool.query(
          `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, closing_balance, monthly_delta)
           values ('2026-12-01'::date, 0.00, 0.00, 0.00, 0.00, 0.00)`,
        );

        const zeroCash = await loadCanonicalTreasuryCashKpi(adminPool);
        expect(zeroCash.availableNowTry).toBe(0);
        expect(zeroCash.cashSourceStatus).toBe("COMPLETE");

        const zeroOv = await loadOverviewPrimary(adminPool, TODAY);
        expect(zeroOv.heroPrimary.freeCashConsolidatedTry).toBe(0);
        expect(zeroOv.chartsByCurrency.TRY.balanceChart.series[0]?.points[0]?.value).toBe(0);

        const zeroSnaps = await collectMetricSnapshots(adminPool, TODAY);
        expect(zeroSnaps.find((s) => s.metricKey === "loan_remaining")?.valueNumeric).toBe(0);
        expect(
          zeroSnaps.find((s) => s.metricKey === "maturity_outflow" && s.dimensionKey === "30d")?.valueNumeric,
        ).toBe(0);

        const zeroBridgeCsvRes = await runAsUser(actors.finance_operator, () =>
          exportAnalyticsGet(
            new Request(
              `http://localhost/api/analytics/export?analysis=cash_bridge&asOf=${TODAY}&from=2026-12&to=2026-12&format=csv`,
            ),
          ),
        );
        const zeroCsvRows = parseCsvSemicolon(await zeroBridgeCsvRes.text());
        const computedEndRowZero = zeroCsvRows.find((r) => r[0] === "Hesaplanan kapanış");
        expect(computedEndRowZero?.[1]).toBe("0"); // Ölçülmüş 0 -> "0"
      },
      PG_TIMEOUT_MS,
    );

    it(
      "8. /api/analytics/export (asOf, comparison=qoq, from, to) /insights/analysis tablosuyla CSV ve XLSX'te hücre-hücre birebir eşleşir ve CSG-04 ikinci tüzel kişilik RLS yalıtımını sağlar",
      async () => {
        const AS_OF = "2026-12-03";

        // 1) Dönemsel seri (2026-07..2026-12; 2026-11 = 0.00 net, 2026-10 = NULL eksik veri)
        const monthRows: Array<[string, string | null, string | null, string | null]> = [
          ["2026-07-01", "50000.00", "30000.00", "20000.00"],
          ["2026-08-01", "60000.00", "40000.00", "20000.00"],
          ["2026-09-01", "70000.00", "45000.00", "25000.00"],
          ["2026-10-01", null, "30000.00", null],
          ["2026-11-01", "40000.00", "40000.00", "0.00"],
          ["2026-12-01", "90000.00", "50000.00", "40000.00"],
        ];
        for (const [ms, inc, exp, delta] of monthRows) {
          await adminPool.query(
            `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, closing_balance, monthly_delta)
             values ($1::date, 100000.00, $2::numeric, $3::numeric, 100000.00, $4::numeric)`,
            [ms, inc, exp, delta],
          );
        }

        const uiHub = await loadInsightsHubBundle(adminPool, AS_OF, "qoq", {
          from: "2026-10",
          to: "2026-12",
        });
        expect(uiHub.popRows.map((r) => r.key)).toEqual(["2026-12", "2026-11", "2026-10"]);

        mockedSessionUser = actors.finance_manager;
        const popCsvRes = await runAsUser(actors.finance_manager, () =>
          exportAnalyticsGet(
            new Request(
              `http://localhost/api/analytics/export?analysis=period_over_period&comparison=qoq&asOf=${AS_OF}&from=2026-10&to=2026-12&format=csv`,
            ),
          ),
        );
        expect(popCsvRes.status).toBe(200);
        const popCsvLines = parseCsvSemicolon(await popCsvRes.text());

        // 2026-12 QoQ (vs 2026-09: 40000 - 25000 = +15000, ratio = 0.6)
        const decCsv = popCsvLines.find((r) => r[0] === "2026-12")!;
        expect(decCsv[1]).toBe("40000");
        expect(decCsv[2]).toBe("25000");
        expect(decCsv[3]).toBe("15000");
        expect(Number(decCsv[4])).toBeCloseTo(0.6, 6);

        // 2026-11 QoQ (vs 2026-08: 0 - 20000 = -20000, cari dönem 0 -> "0")
        const novCsv = popCsvLines.find((r) => r[0] === "2026-11")!;
        expect(novCsv[1]).toBe("0");
        expect(novCsv[2]).toBe("20000");
        expect(novCsv[3]).toBe("-20000");

        // 2026-10 QoQ (cari dönem NULL -> boş hücre "")
        const octCsv = popCsvLines.find((r) => r[0] === "2026-10")!;
        expect(octCsv[1]).toBe("");
        expect(octCsv[3]).toBe("");

        // XLSX hücre eşleşmesi
        const popXlsxRes = await runAsUser(actors.finance_manager, () =>
          exportAnalyticsGet(
            new Request(
              `http://localhost/api/analytics/export?analysis=period_over_period&comparison=qoq&asOf=${AS_OF}&from=2026-10&to=2026-12&format=xlsx`,
            ),
          ),
        );
        expect(popXlsxRes.status).toBe(200);
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(await popXlsxRes.arrayBuffer());
        const ws = wb.getWorksheet("Donemsel")!;
        expect(ws.getRow(2).getCell(1).value).toBe("2026-12");
        expect(ws.getRow(2).getCell(2).value).toBe(uiHub.popRows[0]!.current);
        expect(ws.getRow(3).getCell(1).value).toBe("2026-11");
        expect(ws.getRow(3).getCell(2).value).toBe(0); // ölçülmüş 0
        expect(ws.getRow(4).getCell(1).value).toBe("2026-10");
        expect(ws.getRow(4).getCell(2).value).toBeNull(); // NULL -> boş hücre

        // 11 adımlı CFO nakit köprüsü export ucu (`cfo_11_step_cash_bridge`) -> 200
        await adminPool.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F61 Köprü Kasa', 'bank_account', 'TRY', 100000.00, true, $1::uuid)`,
          [defaultEntityId],
        );
        const cfoBridgeExportRes = await runAsUser(actors.finance_manager, () =>
          exportAnalyticsGet(
            new Request(
              `http://localhost/api/analytics/export?analysis=cfo_11_step_cash_bridge&asOf=${AS_OF}&format=csv`,
            ),
          ),
        );
        expect(cfoBridgeExportRes.status).toBe(200);
        expect(await cfoBridgeExportRes.text()).toContain("1. Açılış Kasası");

        // 2) CSG-04 İkinci Tüzel Kişilik (`MAS-HQ` vs `F61-SUB`) RESTRICTIVE RLS Yalıtımı
        const subEntityRes = await adminPool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('F61-SUB', 'F61 Bağlı Ortaklık A.Ş.', '9876543210', 'TRY', false, true)
           returning id::text as id`,
        );
        const subEntityId = subEntityRes.rows[0]!.id;

        // HQ kullanıcısını yalnız HQ'ya, SUB operatörünü yalnız F61-SUB'a bağla
        await adminPool.query(
          `insert into public.user_legal_entities (user_id, legal_entity_id)
           values ($1::uuid, $2::uuid),
                  ($3::uuid, $4::uuid)`,
          [actors.finance_manager.id, defaultEntityId, actors.finance_operator.id, subEntityId],
        );

        const hqPartyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F61-HQ-GIZLI-MUSTERI', 'f61-hq-gizli-musteri', 'customer') returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
           values ($1::uuid, 'F61-HQ-INV-999', 'sales', 'open', '2026-11-20'::date, '2026-12-25'::date, 'TRY', 88000.00, 0, 88000.00, $2::uuid)`,
          [hqPartyRes.rows[0]!.id, defaultEntityId],
        );

        const subPartyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F61-SUB-ACIK-MUSTERI', 'f61-sub-acik-musteri', 'customer') returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
           values ($1::uuid, 'F61-SUB-INV-111', 'sales', 'open', '2026-11-20'::date, '2026-12-25'::date, 'TRY', 21000.00, 0, 21000.00, $2::uuid)`,
          [subPartyRes.rows[0]!.id, subEntityId],
        );

        // HQ yöneticisi yalnız HQ faturasını görür
        mockedSessionUser = actors.finance_manager;
        const hqParetoCsv = await runAsUser(
          actors.finance_manager,
          async () => {
            const res = await exportAnalyticsGet(
              new Request(
                `http://localhost/api/analytics/export?analysis=pareto_concentration&asOf=${AS_OF}&format=csv`,
              ),
            );
            expect(res.status).toBe(200);
            return res.text();
          },
          defaultEntityId,
        );
        expect(hqParetoCsv).toContain("F61-HQ-GIZLI-MUSTERI");
        expect(hqParetoCsv).toContain("88000");
        expect(hqParetoCsv).not.toContain("F61-SUB-ACIK-MUSTERI");

        // SUB operatörü yalnız SUB faturasını görür — HQ verisinden 0 sızıntı!
        mockedSessionUser = actors.finance_operator;
        const subParetoCsv = await runAsUser(
          actors.finance_operator,
          async () => {
            const res = await exportAnalyticsGet(
              new Request(
                `http://localhost/api/analytics/export?analysis=pareto_concentration&asOf=${AS_OF}&format=csv`,
              ),
            );
            expect(res.status).toBe(200);
            return res.text();
          },
          subEntityId,
        );
        expect(subParetoCsv).toContain("F61-SUB-ACIK-MUSTERI");
        expect(subParetoCsv).toContain("21000");
        expect(subParetoCsv).not.toContain("F61-HQ-GIZLI-MUSTERI");
        expect(subParetoCsv).not.toContain("88000");
      },
      PG_TIMEOUT_MS,
    );
  },
);
