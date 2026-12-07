"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Coins, RotateCcw } from "lucide-react";
import type { ChartModel } from "@/lib/analytics/chart";
import { AnalyticsChart } from "./analytics-chart";

export type PaymentChartCurrency = "CONSOLIDATED" | "TRY" | "USD" | "EUR" | "GBP";

export const CURRENCY_OPTIONS: Array<{ value: PaymentChartCurrency; label: string; selectLabel: string }> = [
  { value: "CONSOLIDATED", label: "Konsolide ₺", selectLabel: "Konsolide ₺ (TCMB)" },
  { value: "TRY", label: "TRY", selectLabel: "TRY ₺" },
  { value: "USD", label: "USD", selectLabel: "USD $" },
  { value: "EUR", label: "EUR", selectLabel: "EUR €" },
  { value: "GBP", label: "GBP", selectLabel: "GBP £" },
];

const VALID_CURRENCIES = new Set<PaymentChartCurrency>(["CONSOLIDATED", "TRY", "USD", "EUR", "GBP"]);

export function PaymentsChartLazy({
  initialCurrency = "CONSOLIDATED",
}: {
  initialCurrency?: PaymentChartCurrency;
} = {}) {
  const [currency, setCurrency] = useState<PaymentChartCurrency>(initialCurrency);
  const [model, setModel] = useState<ChartModel | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [shouldLoad, setShouldLoad] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const raw = new URL(window.location.href).searchParams.get("chartCurrency")?.toUpperCase();
    if (raw && VALID_CURRENCIES.has(raw as PaymentChartCurrency)) {
      setCurrency(raw as PaymentChartCurrency);
    }
  }, []);

  const selectCurrency = useCallback((next: PaymentChartCurrency) => {
    setCurrency(next);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (next === "CONSOLIDATED") url.searchParams.delete("chartCurrency");
      else url.searchParams.set("chartCurrency", next);
      window.history.replaceState(window.history.state, "", url);
    }
  }, []);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    if (!("IntersectionObserver" in window)) {
      setShouldLoad(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setShouldLoad(true);
        observer.disconnect();
      },
      { rootMargin: "120px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!shouldLoad) return;
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    setErrorDetail(null);

    const queryParam = currency === "CONSOLIDATED" ? "consolidated" : currency;
    fetch(`/api/payments/dashboard-chart?currency=${encodeURIComponent(queryParam)}`, {
      signal: controller.signal,
      credentials: "same-origin",
      cache: "no-store",
    })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json() as Promise<ChartModel>;
      })
      .then((nextModel) => {
        setModel({
          ...nextModel,
          currencyCode: currency === "CONSOLIDATED" ? "CONSOLIDATED" : currency,
        });
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setModel(null);
        setLoading(false);
        setFailed(true);
        setErrorDetail(error instanceof Error ? error.message : "Bağlantı hatası");
      });
    return () => controller.abort();
  }, [shouldLoad, currency, retryNonce]);

  const handleRetry = () => {
    setFailed(false);
    setErrorDetail(null);
    setShouldLoad(true);
    setRetryNonce((n) => n + 1);
  };

  return (
    <div ref={rootRef} className="space-y-2.5" data-testid="payments-chart-lazy">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border p-0.5"
            style={{ background: "var(--surface-2)", borderColor: "var(--line)" }}
            role="group"
            aria-label="Ödeme grafiği para birimi"
          >
            <span className="inline-flex items-center gap-1 px-2 text-[11px] font-semibold" style={{ color: "var(--text-3)" }}>
              <Coins size={13} strokeWidth={1.75} aria-hidden />
              <span>Para Birimi</span>
            </span>
            {CURRENCY_OPTIONS.filter((opt) => opt.value !== "GBP").map((opt) => {
              const active = currency === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => selectCurrency(opt.value)}
                  aria-pressed={active}
                  className="rounded-[5px] px-2.5 py-1 text-[11.5px] font-semibold transition-colors"
                  style={
                    active
                      ? {
                          background: "var(--surface-1)",
                          color: "var(--info)",
                          boxShadow: "var(--shadow-card)",
                        }
                      : { color: "var(--text-2)" }
                  }
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <select
            aria-label="Ödeme grafiği para birimi kovası (GBP dahil)"
            value={currency}
            onChange={(e) => selectCurrency(e.target.value as PaymentChartCurrency)}
            className="rounded-[6px] border px-2 py-1 font-mono text-[11px] font-semibold"
            style={{
              borderColor: "var(--line)",
              background: "var(--surface-1)",
              color: "var(--text-2)",
            }}
          >
            {CURRENCY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.selectLabel}
              </option>
            ))}
          </select>
        </div>

        {loading && model && (
          <span className="text-[11.5px] font-medium" style={{ color: "var(--text-3)" }} role="status" aria-live="polite">
            Kur ve vade verisi güncelleniyor…
          </span>
        )}
      </div>

      {failed ? (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="payments-chart-error"
          className="flex flex-wrap items-center justify-between gap-3 border p-4 text-[13px]"
          style={{
            borderColor: "color-mix(in srgb, var(--neg) 38%, var(--line))",
            background: "color-mix(in srgb, var(--neg) 7%, var(--surface-1))",
            borderRadius: "var(--radius-md)",
            color: "var(--text-1)",
          }}
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 font-semibold" style={{ color: "var(--neg)" }}>
              <AlertTriangle size={16} strokeWidth={1.85} aria-hidden />
              <span>Grafik veri kaynağı hatası ({errorDetail ?? "HTTP 500"}) — sahte 0 TL grafik çizilmedi</span>
            </div>
            <p className="text-[12px]" style={{ color: "var(--text-2)" }}>
              Ödeme grafiği kaynağına (<code>/api/payments/dashboard-chart</code>) şu anda ulaşılamıyor. Eksik veya hatalı
              kaynak finansal yanıltmayı önlemek için sıfır (0,00 TL) olarak gösterilmez.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRetry}
            data-testid="payments-chart-retry"
            className="button-accent shrink-0 px-3 py-1.5 text-[12px]"
          >
            <RotateCcw size={13.5} strokeWidth={1.75} aria-hidden />
            <span>Yeniden Dene</span>
          </button>
        </div>
      ) : !model ? (
        <div
          role="status"
          aria-busy="true"
          aria-live="polite"
          aria-label="Ödeme grafiği yükleniyor"
          data-testid="payments-chart-loading"
          className="skeleton-chart flex h-72 flex-col justify-between border p-4"
          style={{
            borderColor: "var(--line)",
            background: "var(--surface-1)",
            borderRadius: "var(--radius-md)",
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="skeleton-block h-4 w-48" aria-hidden />
            <span className="font-mono text-[11px] font-medium" style={{ color: "var(--text-3)" }}>
              Ödeme grafiği verisi yükleniyor ({currency})…
            </span>
          </div>
          <div className="grid h-44 grid-cols-8 items-end gap-3 pt-4" aria-hidden>
            <span className="skeleton-block h-16 w-full" />
            <span className="skeleton-block h-28 w-full" />
            <span className="skeleton-block h-20 w-full" />
            <span className="skeleton-block h-36 w-full" />
            <span className="skeleton-block h-24 w-full" />
            <span className="skeleton-block h-32 w-full" />
            <span className="skeleton-block h-14 w-full" />
            <span className="skeleton-block h-24 w-full" />
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: "var(--text-3)" }}>
            <span>Doğrulanmış vade kovaları okunuyor (sahte 0 TL gösterilmez)</span>
            <span className="skeleton-block h-3 w-28" aria-hidden />
          </div>
        </div>
      ) : (
        <AnalyticsChart model={model} kind="bar" defaultPeriod="3m" />
      )}
    </div>
  );
}
