"use client";

import { useEffect, useId, useState } from "react";
import { ArrowUpRight, BarChart3, Coins, TrendingUp } from "lucide-react";
import Link from "@/components/ui/app-link";
import { AnalyticsChart } from "@/components/charts/analytics-chart";
import type {
  OverviewChartCurrency,
  OverviewChartCurrencyMode,
  OverviewCurrencyChartBundle,
} from "@/lib/home/overview-snapshot";

export type OverviewChartsMap = Record<OverviewChartCurrency, OverviewCurrencyChartBundle> &
  Partial<Record<"GBP", OverviewCurrencyChartBundle>>;

interface OverviewCashChartProps {
  chartsByCurrency: OverviewChartsMap;
  fxRateSummary: string | null;
  defaultCurrency?: OverviewChartCurrencyMode;
}

const CURRENCY_TABS: Array<{ key: OverviewChartCurrencyMode; label: string; short: string }> = [
  { key: "CONSOLIDATED", label: "Konsolide ₺", short: "TCMB" },
  { key: "TRY", label: "TRY ₺", short: "TL" },
  { key: "USD", label: "USD $", short: "USD" },
  { key: "EUR", label: "EUR €", short: "EUR" },
];

const ALL_CURRENCY_OPTIONS: Array<{ key: OverviewChartCurrencyMode; label: string }> = [
  { key: "CONSOLIDATED", label: "Konsolide ₺ (TCMB)" },
  { key: "TRY", label: "TRY ₺" },
  { key: "USD", label: "USD $" },
  { key: "EUR", label: "EUR €" },
  { key: "GBP", label: "GBP £" },
];

const VALID_CURRENCIES = new Set<OverviewChartCurrencyMode>([
  "CONSOLIDATED",
  "TRY",
  "USD",
  "EUR",
  "GBP",
]);

export function OverviewCashChart({
  chartsByCurrency,
  fxRateSummary,
  defaultCurrency = "CONSOLIDATED",
}: OverviewCashChartProps) {
  const [currency, setCurrency] = useState<OverviewChartCurrencyMode>(defaultCurrency);
  const [lens, setLens] = useState<"pressure" | "balance">("pressure");
  const baseId = useId();
  const pressureTabId = `${baseId}-tab-pressure`;
  const balanceTabId = `${baseId}-tab-balance`;
  const panelId = `${baseId}-tabpanel`;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const raw = new URL(window.location.href).searchParams.get("chartCurrency")?.toUpperCase();
    if (raw && VALID_CURRENCIES.has(raw as OverviewChartCurrencyMode)) {
      setCurrency(raw as OverviewChartCurrencyMode);
    }
  }, []);

  const selectCurrency = (next: OverviewChartCurrencyMode) => {
    setCurrency(next);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (next === "CONSOLIDATED") url.searchParams.delete("chartCurrency");
      else url.searchParams.set("chartCurrency", next);
      window.history.replaceState(window.history.state, "", url);
    }
  };

  const bundle = chartsByCurrency[currency] ?? chartsByCurrency.CONSOLIDATED;
  const rawActiveModel = lens === "pressure" ? bundle.pressureChart : bundle.balanceChart;
  const activeModel = {
    ...rawActiveModel,
    kpiKey: rawActiveModel.kpiKey ?? (lens === "pressure" ? ("outflow_7d" as const) : ("min_cash_13w" as const)),
    currencyPolicyLabel:
      rawActiveModel.currencyPolicyLabel ??
      (currency === "CONSOLIDATED"
        ? fxRateSummary
          ? `Konsolide TRY (TCMB: ${fxRateSummary})`
          : "Konsolide TRY (TCMB spot kur)"
        : `${currency} doğal döviz kovası (1:1 karışmaz)`),
  };
  const activeLensLabel = lens === "pressure" ? "Ödeme & Vade Baskısı" : "13H Kümülatif Kasa Ufku";

  return (
    <section
      role="region"
      aria-label={`Ana Ekran Nakit ve Vade Grafiği — ${activeLensLabel} (${currency})`}
      className="border"
      style={{
        borderColor: "var(--line)",
        borderRadius: "var(--radius-lg)",
        background: "var(--surface-1)",
        boxShadow: "var(--shadow-card)",
      }}
    >
      <p className="sr-only" aria-live="polite">
        Aktif grafik görünümü: {activeLensLabel}, para birimi: {currency}.{" "}
        {currency === "CONSOLIDATED"
          ? fxRateSummary
            ? `TCMB konsolidasyon kurları: ${fxRateSummary}.`
            : "TCMB döviz kuru bulunamadığından yalnızca doğrulanmış kurlar konsolidasyona dahil edilir."
          : `${currency} doğal döviz kovası gösteriliyor.`}
      </p>

      <div
        className="flex flex-wrap items-center justify-between gap-2.5 border-b px-4 py-3"
        style={{ borderColor: "var(--line-faint)", background: "var(--surface-2)" }}
      >
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Grafik görünümü">
          <button
            id={pressureTabId}
            type="button"
            role="tab"
            aria-selected={lens === "pressure"}
            aria-controls={panelId}
            onClick={() => setLens("pressure")}
            className="inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1.5 text-[12px] font-semibold transition-[background-color,color,border-color] duration-75"
            style={{
              borderColor: lens === "pressure" ? "var(--line-strong)" : "transparent",
              background: lens === "pressure" ? "var(--surface-1)" : "transparent",
              color: lens === "pressure" ? "var(--text-1)" : "var(--text-3)",
              boxShadow: lens === "pressure" ? "0 1px 2px rgba(20,18,16,0.05)" : "none",
            }}
          >
            <BarChart3 size={14} strokeWidth={1.75} aria-hidden />
            Ödeme & Vade Baskısı
          </button>
          <button
            id={balanceTabId}
            type="button"
            role="tab"
            aria-selected={lens === "balance"}
            aria-controls={panelId}
            onClick={() => setLens("balance")}
            className="inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1.5 text-[12px] font-semibold transition-[background-color,color,border-color] duration-75"
            style={{
              borderColor: lens === "balance" ? "var(--line-strong)" : "transparent",
              background: lens === "balance" ? "var(--surface-1)" : "transparent",
              color: lens === "balance" ? "var(--text-1)" : "var(--text-3)",
              boxShadow: lens === "balance" ? "0 1px 2px rgba(20,18,16,0.05)" : "none",
            }}
          >
            <TrendingUp size={14} strokeWidth={1.75} aria-hidden />
            13H Kümülatif Kasa Ufku
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {currency === "CONSOLIDATED" && fxRateSummary && (
            <span
              className="hidden items-center gap-1 rounded-[6px] border px-2 py-1 font-mono text-[11px] tabular-nums sm:inline-flex"
              style={{
                borderColor: "var(--line)",
                background: "var(--surface-1)",
                color: "var(--text-3)",
              }}
              title="TCMB döviz kurlarıyla TL konsolidasyonu"
            >
              <Coins size={12} strokeWidth={1.75} aria-hidden />
              TCMB: {fxRateSummary}
            </span>
          )}

          <div
            className="inline-flex items-center rounded-[8px] border p-0.5"
            style={{ borderColor: "var(--line)", background: "var(--surface-1)" }}
            role="group"
            aria-label="Para birimi seçimi"
          >
            {CURRENCY_TABS.map((tab) => {
              const active = currency === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => selectCurrency(tab.key)}
                  aria-pressed={active}
                  className="rounded-[6px] px-2.5 py-1 text-[11.5px] font-semibold transition-[background-color,color] duration-75"
                  style={{
                    background: active ? "var(--accent)" : "transparent",
                    color: active ? "#FFFFFF" : "var(--text-2)",
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <select
            aria-label="Para birimi kovası (GBP dahil)"
            value={currency}
            onChange={(e) => selectCurrency(e.target.value as OverviewChartCurrencyMode)}
            className="rounded-[7px] border px-2 py-1 font-mono text-[11px] font-semibold"
            style={{
              borderColor: "var(--line)",
              background: "var(--surface-1)",
              color: "var(--text-2)",
            }}
          >
            {ALL_CURRENCY_OPTIONS.map((opt) => (
              <option key={opt.key} value={opt.key}>
                {opt.label}
              </option>
            ))}
          </select>

          <Link
            href={lens === "pressure" ? "/payments" : "/cashflow"}
            className="inline-flex items-center gap-1 rounded-[7px] border px-2.5 py-1 text-[11.5px] font-medium transition-colors duration-75 hover:bg-[var(--surface-1)]"
            style={{ borderColor: "var(--line)", color: "var(--text-2)" }}
          >
            Detay
            <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
          </Link>
        </div>
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={lens === "pressure" ? pressureTabId : balanceTabId}
        className="p-3.5 sm:p-4"
      >
        <AnalyticsChart
          key={`${lens}-${currency}`}
          model={activeModel}
          kind={lens === "pressure" ? "bar" : "line"}
          defaultPeriod="3m"
          height={292}
        />
      </div>
    </section>
  );
}
