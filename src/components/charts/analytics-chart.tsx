"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Download,
  FileCode2,
  FileSpreadsheet,
  ImageDown,
  Maximize2,
  Minimize2,
  RotateCcw,
  Scaling,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import Link from "@/components/ui/app-link";
import {
  aggregateChartGranularity,
  chartDomain,
  chartSummary,
  chartToCsv,
  extractOverdueSummary,
  filterChartPeriod,
  formatChartValue,
  inferChartKpiKey,
  resolvePointDrillDownHref,
  sumSeriesValues,
  type AnalyticsPeriod,
  type ChartGranularity,
  type ChartModel,
  type ChartPoint,
  type ChartScaleMode,
  type ChartSeries,
  type ChartTone,
} from "@/lib/analytics/chart";
import {
  CANONICAL_KPI_DICTIONARY,
  decisionConfidenceTierLabel,
} from "@/lib/metrics/kpi-dictionary";

const COLORS: Record<ChartTone, string> = {
  positive: "var(--pos)",
  negative: "var(--neg)",
  warning: "var(--warn)",
  info: "var(--info)",
  neutral: "var(--text-3)",
  scenario: "var(--accent)",
};

const FALLBACK_HEX: Record<ChartTone, string> = {
  positive: "#0F6E56",
  negative: "#B42318",
  warning: "#B54708",
  info: "#1D4ED8",
  neutral: "#6E675F",
  scenario: "#1D4ED8",
};

const PERIODS: Array<[AnalyticsPeriod, string]> = [
  ["3m", "3A"],
  ["6m", "6A"],
  ["12m", "12A"],
  ["24m", "24A"],
  ["all", "Tümü"],
];

const GRANULARITIES: Array<[ChartGranularity, string]> = [
  ["day", "Günlük"],
  ["week", "Haftalık"],
  ["month", "Aylık"],
];

function resolveCssVarsInSvg(sourceSvg: SVGSVGElement): string {
  const clone = sourceSvg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const computed = getComputedStyle(document.documentElement);

  const replaceVars = (raw: string | null): string | null => {
    if (!raw || !raw.includes("var(")) return raw;
    return raw.replace(/var\(\s*(--[a-zA-Z0-9-_]+)\s*(?:,\s*([^)]+))?\)/g, (_m, token: string, fb?: string) => {
      const resolved = computed.getPropertyValue(token).trim();
      return resolved || (fb ? fb.trim() : "#141210");
    });
  };

  const elements = [clone, ...Array.from(clone.querySelectorAll<SVGElement>("*"))];
  for (const el of elements) {
    for (const attr of ["fill", "stroke", "stop-color", "color", "style"]) {
      const val = el.getAttribute(attr);
      const next = replaceVars(val);
      if (next && next !== val) el.setAttribute(attr, next);
    }
  }
  clone.style.background = "#FFFFFF";
  return new XMLSerializer().serializeToString(clone);
}

export function AnalyticsChart({
  model,
  kind = "line",
  defaultPeriod = "12m",
  height,
  loading = false,
  error = null,
  onRetry,
}: {
  model: ChartModel;
  kind?: "line" | "bar";
  defaultPeriod?: AnalyticsPeriod;
  height?: number;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  const router = useRouter();
  const summaryTextId = useId();
  const dictionaryTooltipId = useId();
  const [dictionaryOpen, setDictionaryOpen] = useState(false);
  const periodOptions = useMemo(
    () => (model.timeDirection === "categorical" ? PERIODS.filter(([value]) => value === "all") : PERIODS),
    [model.timeDirection],
  );
  const granularityOptions = useMemo<ChartGranularity[]>(
    () => model.availableGranularities ?? ["day", "week", "month"],
    [model.availableGranularities],
  );

  const pickDefaultGranularity = useCallback(
    (targetPeriod: AnalyticsPeriod): ChartGranularity => {
      const preferred = model.defaultGranularityByPeriod?.[targetPeriod];
      if (preferred && granularityOptions.includes(preferred)) return preferred;
      return granularityOptions[0] ?? "day";
    },
    [granularityOptions, model.defaultGranularityByPeriod],
  );

  const initialPeriod: AnalyticsPeriod = model.timeDirection === "categorical" ? "all" : defaultPeriod;
  const [period, setPeriod] = useState<AnalyticsPeriod>(initialPeriod);
  const [granularity, setGranularity] = useState<ChartGranularity>(() => pickDefaultGranularity(initialPeriod));
  const [userPinnedGranularity, setUserPinnedGranularity] = useState(false);
  const [scaleMode, setScaleMode] = useState<ChartScaleMode>("window");
  const [includeOverdueInAxis, setIncludeOverdueInAxis] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(0);
  const [focus, setFocus] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [pointerX, setPointerX] = useState<number>(0);
  const [containerWidth, setContainerWidth] = useState<number>(880);

  const hydrated = useRef(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  // Sync URL query params on mount and browser back/forward (popstate)
  const syncFromUrl = useCallback(() => {
    if (typeof window === "undefined") return;
    const params = new URL(window.location.href).searchParams;
    const requestedPeriod = params.get("chartPeriod") as AnalyticsPeriod | null;
    const requestedGranularity = params.get("chartGranularity") as ChartGranularity | null;
    const requestedScale = params.get("chartScale") as ChartScaleMode | null;

    if (requestedPeriod && periodOptions.some(([value]) => value === requestedPeriod)) {
      setPeriod(requestedPeriod);
    }
    if (requestedGranularity && granularityOptions.includes(requestedGranularity)) {
      setGranularity(requestedGranularity);
      setUserPinnedGranularity(true);
    }
    if (requestedScale === "window" || requestedScale === "global") {
      setScaleMode(requestedScale);
    }
    const requestedHidden = params.get("chartHidden")?.split(",").filter(Boolean) ?? [];
    if (requestedHidden.length > 0 && requestedHidden.length < model.series.length) {
      setHidden(requestedHidden);
    }
  }, [granularityOptions, model.series.length, periodOptions]);

  useEffect(() => {
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, [syncFromUrl]);

  useEffect(() => {
    if (model.timeDirection === "categorical" && period !== "all") {
      setPeriod("all");
    }
  }, [model.timeDirection, period]);

  // Keep granularity valid if model.availableGranularities changes, WITHOUT overwriting valid user clicks!
  useEffect(() => {
    if (!granularityOptions.includes(granularity)) {
      setGranularity(pickDefaultGranularity(period));
    }
  }, [granularity, granularityOptions, period, pickDefaultGranularity]);

  // ResizeObserver for crisp responsive SVG typography (360px..1120px) with zero scroll-loop layout reads
  useEffect(() => {
    const node = viewportRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextW = Math.max(360, Math.min(1120, Math.round(entry.contentRect.width)));
      setContainerWidth((prev) => (Math.abs(prev - nextW) >= 4 ? nextW : prev));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const overdueSummary = useMemo(() => extractOverdueSummary(model), [model]);
  const isolateOverdue = Boolean(overdueSummary && period !== "all" && !includeOverdueInAxis);

  // Global aggregated model (computed lazily only for "Tüm Ufuk Ölçeği" comparison mode)
  const globalGranularView = useMemo(() => {
    if (scaleMode !== "global") return undefined;
    const allPeriod = filterChartPeriod(model, "all", granularity, { excludeOverdue: isolateOverdue });
    const agg = aggregateChartGranularity(allPeriod, granularity);
    return {
      ...agg,
      series: agg.series.filter((s) => !hidden.includes(s.id)),
    };
  }, [scaleMode, model, granularity, isolateOverdue, hidden]);

  const periodView = useMemo(
    () => filterChartPeriod(model, period, granularity, { excludeOverdue: isolateOverdue }),
    [model, period, granularity, isolateOverdue],
  );
  const granularView = useMemo(() => aggregateChartGranularity(periodView, granularity), [periodView, granularity]);

  const allKeys = useMemo(
    () => [...new Set(granularView.series.flatMap((series) => series.points.map((point) => point.key)))].sort(),
    [granularView],
  );
  const windowSize = Math.max(2, Math.ceil(allKeys.length / zoom));
  const maxOffset = Math.max(0, allKeys.length - windowSize);
  const start = Math.min(offset, maxOffset);

  const view = useMemo(() => {
    const visible = new Set(allKeys.slice(start, start + windowSize));
    return {
      ...granularView,
      series: granularView.series.map((series) => ({
        ...series,
        points: series.points.filter((point) => visible.has(point.key)),
      })),
    };
  }, [granularView, allKeys, start, windowSize]);

  const shown = useMemo(() => view.series.filter((series) => !hidden.includes(series.id)), [view.series, hidden]);

  const domain = useMemo(
    () =>
      chartDomain(
        { ...view, series: shown },
        {
          scaleMode,
          globalModel: globalGranularView,
          headroomPct: 0.15,
          excludeOverdue: isolateOverdue,
        },
      ),
    [view, shown, scaleMode, globalGranularView, isolateOverdue],
  );

  const keys = useMemo(
    () => [...new Set(shown.flatMap((series) => series.points.map((point) => point.key)))].sort(),
    [shown],
  );

  const labelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of shown) {
      for (const p of s.points) {
        if (!map.has(p.key)) map.set(p.key, p.label);
      }
    }
    return map;
  }, [shown]);

  const pointMapBySeries = useMemo(() => {
    const outer = new Map<string, Map<string, ChartPoint>>();
    for (const s of shown) {
      const inner = new Map<string, ChartPoint>();
      for (const p of s.points) {
        inner.set(p.key, p);
      }
      outer.set(s.id, inner);
    }
    return outer;
  }, [shown]);

  const dictionaryEntry = useMemo(() => {
    const kpiKey = inferChartKpiKey(model);
    return kpiKey ? CANONICAL_KPI_DICTIONARY[kpiKey] : null;
  }, [model]);

  const W = focus ? 1040 : containerWidth;
  const H = focus ? 520 : containerWidth < 520 ? Math.min(height ?? 300, 300) : (height ?? 360);
  const left = containerWidth < 520 ? 54 : 68;
  const right = 18;
  const top = 24;
  const bottom = 44;
  const plotW = Math.max(120, W - left - right);
  const plotH = Math.max(120, H - top - bottom);

  const x = useCallback(
    (index: number) => left + ((index + 0.5) / Math.max(keys.length, 1)) * plotW,
    [keys.length, left, plotW],
  );
  const y = useCallback(
    (value: number) => top + (1 - (value - domain.min) / Math.max(domain.max - domain.min, 1e-9)) * plotH,
    [domain.max, domain.min, plotH],
  );
  const zero = y(0);

  useEffect(() => {
    if (!hydrated.current) {
      hydrated.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      const url = new URL(window.location.href);
      url.searchParams.set("chartPeriod", period);
      url.searchParams.set("chartGranularity", granularity);
      url.searchParams.set("chartScale", scaleMode);
      if (zoom > 1) url.searchParams.set("chartZoom", String(zoom));
      else url.searchParams.delete("chartZoom");
      if (start > 0) url.searchParams.set("chartOffset", String(start));
      else url.searchParams.delete("chartOffset");
      if (hidden.length) url.searchParams.set("chartHidden", hidden.join(","));
      else url.searchParams.delete("chartHidden");
      window.history.replaceState(window.history.state, "", url);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [period, granularity, scaleMode, zoom, start, hidden]);

  useEffect(() => {
    if (!focus) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFocus(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [focus]);

  const changePeriod = (next: AnalyticsPeriod) => {
    setPeriod(next);
    if (!userPinnedGranularity) {
      setGranularity(pickDefaultGranularity(next));
    }
    setZoom(1);
    setOffset(0);
    setHoverIdx(null);
  };

  const changeGranularity = (next: ChartGranularity) => {
    setGranularity(next);
    setUserPinnedGranularity(true);
    setZoom(1);
    setOffset(0);
    setHoverIdx(null);
  };

  const toggleSeries = (id: string) =>
    setHidden((current) => {
      if (current.includes(id)) return current.filter((item) => item !== id);
      return view.series.length - current.length <= 1 ? current : [...current, id];
    });

  const slugName = useMemo(
    () => model.title.toLocaleLowerCase("tr-TR").replaceAll(/[^a-z0-9çğıöşü]+/gi, "-") || "grafik",
    [model.title],
  );

  const saveBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const downloadCsv = () => {
    saveBlob(new Blob([`\ufeff${chartToCsv({ ...view, series: shown })}`], { type: "text/csv;charset=utf-8" }), `${slugName}.csv`);
  };

  const downloadSvg = () => {
    if (!svgRef.current) return;
    const text = resolveCssVarsInSvg(svgRef.current);
    saveBlob(new Blob([text], { type: "image/svg+xml;charset=utf-8" }), `${slugName}.svg`);
  };

  const downloadPng = () => {
    if (!svgRef.current) return;
    const text = resolveCssVarsInSvg(svgRef.current);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(W * 2));
      canvas.height = Math.max(1, Math.round(H * 2));
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (blob) saveBlob(blob, `${slugName}.png`);
      }, "image/png");
    };
    img.src = "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(text)));
  };

  const emptySeries = view.series.filter((series) => series.points.every((point) => point.value == null || point.value === 0));

  const hasProjectedData = useMemo(
    () =>
      shown.some(
        (s) =>
          s.projectionKind === "projected" ||
          s.dashed ||
          s.points.some((p) => p.projectionKind === "projected" || Number(p.meta?.projectedAmount ?? 0) > 0),
      ),
    [shown],
  );

  const resolvedConfidenceTier: "high" | "medium" | "low" = useMemo(() => {
    if (model.confidenceTier) return model.confidenceTier;
    if ((model.unknownCount ?? 0) > 0) return "low";
    if (hasProjectedData) return "medium";
    return "high";
  }, [hasProjectedData, model.confidenceTier, model.unknownCount]);

  const resolvedCurrencyBadge = useMemo(() => {
    if (model.currencyPolicyLabel) return model.currencyPolicyLabel;
    const code = model.currencyCode ?? "TRY";
    if (code === "CONSOLIDATED") return "Konsolide TRY (TCMB)";
    return `${code} (1:1 karışmaz)`;
  }, [model.currencyCode, model.currencyPolicyLabel]);

  const downloadExcel = async () => {
    const exportKeys = keys;
    const rows: (string | number | null)[][] = [
      ["Tarih", "Dönem", ...shown.map((series) => series.label)],
      ...exportKeys.map((key) => [
        key,
        labelByKey.get(key) ?? key,
        ...shown.map((series) => pointMapBySeries.get(series.id)?.get(key)?.value ?? null),
      ]),
    ];
    const metaRows: (string | number | null)[][] = [
      ["Alan", "Değer"],
      ["Başlık", model.title],
      ["Kaynak", model.sourceLabel],
      ["Veri tarihi (asOf)", model.asOf],
      ["Para birimi", model.currencyCode ?? "TRY"],
      ["Kur politikası", resolvedCurrencyBadge],
      ["Dönem / Çözünürlük", `${period} / ${granularity}`],
      ["Güven derecesi", resolvedConfidenceTier],
      ["Bilinmeyen (NULL) kayıt", model.unknownCount ?? 0],
      ...(dictionaryEntry ? [["Kanonik Formül", dictionaryEntry.formula]] : model.formulaNote ? [["Formül", model.formulaNote]] : []),
    ];
    const response = await fetch("/api/analytics/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filename: slugName,
        sheets: [
          { name: "Veri", rows },
          { name: "Kaynak", rows: metaRows },
        ],
      }),
    });
    if (!response.ok) return;
    const blob = await response.blob();
    saveBlob(blob, `${slugName}.xlsx`);
  };

  const periodSummary = useMemo(() => {
    if (!model.summaryMode) return null;
    const rows = shown.map((series) => {
      const nums = series.points.map((point) => point.value).filter((value): value is number => value != null);
      const value =
        model.summaryMode === "sum"
          ? nums.length
            ? sumSeriesValues(nums, series.format)
            : null
          : ([...series.points].reverse().find((point) => point.value != null)?.value ?? null);
      return { id: series.id, label: series.label, tone: series.tone, value, format: series.format };
    });
    const grandTotal =
      model.summaryMode === "sum" && model.preferredView === "stacked" && shown.length > 1
        ? sumSeriesValues(
            rows.map((row) => row.value).filter((v): v is number => v != null),
            shown[0]?.format ?? "currency",
          )
        : null;
    return { rows, grandTotal, format: shown[0]?.format ?? ("currency" as const) };
  }, [shown, model.summaryMode, model.preferredView]);

  // O(1) magnetic crosshair calculation using offsetX — zero getBoundingClientRect() in pointermove!
  const handleSvgPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (keys.length === 0) return;
    const offsetPx = e.nativeEvent.offsetX;
    const svgX = (offsetPx / Math.max(containerWidth, 1)) * W;
    if (svgX < left - 12 || svgX > W - right + 12) {
      setHoverIdx(null);
      return;
    }
    const ratio = (svgX - left) / plotW;
    const idx = Math.max(0, Math.min(keys.length - 1, Math.floor(ratio * keys.length)));
    setHoverIdx(idx);
    setPointerX(offsetPx);
  };

  const handleSvgClick = useCallback(
    (targetIdx?: number | null) => {
      const idx = targetIdx !== undefined ? targetIdx : hoverIdx;
      if (idx == null) return;
      const activeKey = keys[idx];
      if (!activeKey) return;
      const includeSeriesFilter = shown.length === 1;
      for (const s of shown) {
        const pt = pointMapBySeries.get(s.id)?.get(activeKey);
        if (pt?.href && pt.value != null && pt.value !== 0) {
          const resolved = resolvePointDrillDownHref(view, s, pt, { includeSeriesFilter });
          if (resolved) router.push(resolved);
          return;
        }
      }
      for (const s of shown) {
        const pt = pointMapBySeries.get(s.id)?.get(activeKey);
        if (pt?.href) {
          const resolved = resolvePointDrillDownHref(view, s, pt, { includeSeriesFilter });
          if (resolved) router.push(resolved);
          return;
        }
      }
    },
    [hoverIdx, keys, pointMapBySeries, router, shown, view],
  );

  const handleSvgKeyDown = (event: ReactKeyboardEvent<SVGSVGElement>) => {
    if (keys.length === 0) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = hoverIdx == null ? 0 : Math.min(keys.length - 1, hoverIdx + 1);
      setHoverIdx(next);
      setPointerX(x(next));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = hoverIdx == null ? keys.length - 1 : Math.max(0, hoverIdx - 1);
      setHoverIdx(prev);
      setPointerX(x(prev));
    } else if (event.key === "Home") {
      event.preventDefault();
      setHoverIdx(0);
      setPointerX(x(0));
    } else if (event.key === "End") {
      event.preventDefault();
      const last = keys.length - 1;
      setHoverIdx(last);
      setPointerX(x(last));
    } else if (event.key === "Escape" && hoverIdx != null) {
      event.preventDefault();
      setHoverIdx(null);
    } else if (event.key === "Enter" && hoverIdx != null) {
      event.preventDefault();
      handleSvgClick(hoverIdx);
    }
  };

  const hoveredKey = hoverIdx != null ? keys[hoverIdx] : null;
  const hoveredLabel = useMemo(() => {
    if (!hoveredKey) return null;
    return labelByKey.get(hoveredKey) ?? hoveredKey;
  }, [hoveredKey, labelByKey]);

  const hoveredRows = useMemo(() => {
    if (!hoveredKey) return [];
    return shown.map((s) => {
      const pt = pointMapBySeries.get(s.id)?.get(hoveredKey);
      const isProj =
        pt?.projectionKind === "projected" || s.projectionKind === "projected" || Boolean(s.dashed);
      const resolvedHref = pt
        ? resolvePointDrillDownHref(view, s, pt, { includeSeriesFilter: shown.length === 1 })
        : undefined;
      return {
        id: s.id,
        label: s.label,
        tone: s.tone,
        value: pt ? pt.value : null,
        hasPointRecord: Boolean(pt),
        format: s.format,
        href: resolvedHref,
        isProjected: isProj,
        statusReason: pt?.statusReason,
        meta: pt?.meta,
      };
    });
  }, [hoveredKey, pointMapBySeries, shown, view]);

  const renderedXTicks = useMemo(() => {
    if (keys.length === 0) return [];
    const minTickGapPx = containerWidth < 480 ? 70 : containerWidth < 760 ? 82 : 92;
    const maxTicks = Math.max(2, Math.min(9, Math.floor(plotW / minTickGapPx)));
    const step = Math.max(1, Math.ceil(keys.length / maxTicks));
    const indices: number[] = [];
    let lastPx = -Infinity;
    for (let i = 0; i < keys.length; i += 1) {
      const isCandidate = i % step === 0 || i === keys.length - 1;
      if (!isCandidate) continue;
      const px = x(i);
      if (px - lastPx >= minTickGapPx) {
        indices.push(i);
        lastPx = px;
      }
    }
    return indices;
  }, [containerWidth, keys.length, plotW, x]);

  if (error) {
    return (
      <section
        role="alert"
        aria-live="assertive"
        aria-label={`${model.title} — Hata`}
        data-testid="analytics-chart-error"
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
            <span>{model.title} — Hatalı veya eksik kaynak (sahte 0 TL grafik çizilmedi)</span>
          </div>
          <p className="text-[12px]" style={{ color: "var(--text-2)" }}>
            {error}
          </p>
        </div>
        {onRetry && (
          <button type="button" onClick={onRetry} className="button-accent shrink-0 px-3 py-1.5 text-[12px]">
            <RotateCcw size={13.5} strokeWidth={1.75} aria-hidden />
            <span>Yeniden Dene</span>
          </button>
        )}
      </section>
    );
  }

  if (loading) {
    return (
      <section
        role="status"
        aria-busy="true"
        aria-live="polite"
        aria-label={`${model.title} yükleniyor`}
        data-testid="analytics-chart-loading"
        className="skeleton-chart flex h-72 flex-col justify-between border p-4"
        style={{
          borderColor: "var(--line)",
          background: "var(--surface-1)",
          borderRadius: "var(--radius-md)",
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="skeleton-block h-4 w-52" aria-hidden />
          <span className="font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
            {model.title} verisi yükleniyor…
          </span>
        </div>
        <div className="grid h-40 grid-cols-8 items-end gap-3" aria-hidden>
          <span className="skeleton-block h-14 w-full" />
          <span className="skeleton-block h-28 w-full" />
          <span className="skeleton-block h-20 w-full" />
          <span className="skeleton-block h-36 w-full" />
          <span className="skeleton-block h-24 w-full" />
          <span className="skeleton-block h-30 w-full" />
          <span className="skeleton-block h-16 w-full" />
          <span className="skeleton-block h-24 w-full" />
        </div>
      </section>
    );
  }

  return (
    <section
      className={`analytics-chart ${focus ? "chart-focus-mode" : ""}`}
      aria-label={model.title}
      aria-describedby={summaryTextId}
      role={focus ? "dialog" : "region"}
      aria-modal={focus || undefined}
    >
      {/* Header + Primary Period & Export Toolbar */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold tracking-[-0.01em]" style={{ color: "var(--text-1)" }}>
            {model.title}
          </h3>
          {model.description && (
            <p className="mt-0.5 max-w-2xl text-[12px] leading-snug" style={{ color: "var(--text-3)" }}>
              {model.description}
            </p>
          )}
          <div
            className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10.5px]"
            style={{ color: "var(--text-3)" }}
            data-chart-context="true"
          >
            {model.scopeLabel ? <span>Kapsam: {model.scopeLabel} ·</span> : null}
            <span>Kur: {resolvedCurrencyBadge}</span>
            <span>·</span>
            <span>
              Dönem: {model.timeDirection === "categorical" ? "Kategorik" : period.toUpperCase()}
              {model.timeDirection !== "categorical" ? ` (${granularity})` : ""}
            </span>
            <span>·</span>
            <span>asOf: {model.asOf}</span>
            <span>·</span>
            <span>
              Güven: {decisionConfidenceTierLabel(resolvedConfidenceTier)} ({resolvedConfidenceTier})
            </span>
            {(dictionaryEntry || model.formulaNote) && (
              <>
                <span>·</span>
                <span
                  className="relative inline-flex items-center"
                  onMouseEnter={() => setDictionaryOpen(true)}
                  onMouseLeave={() => setDictionaryOpen(false)}
                >
                  <span
                    tabIndex={0}
                    aria-describedby={dictionaryOpen ? dictionaryTooltipId : undefined}
                    data-chart-dictionary="true"
                    onFocus={() => setDictionaryOpen(true)}
                    onBlur={() => setDictionaryOpen(false)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setDictionaryOpen(false);
                      } else if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setDictionaryOpen((v) => !v);
                      }
                    }}
                    className="inline-flex cursor-help items-center gap-1 rounded border px-1.5 py-0.5 font-sans text-[10.5px] font-semibold"
                    style={{
                      borderColor: "color-mix(in srgb, var(--info) 34%, var(--line))",
                      background: "color-mix(in srgb, var(--info) 8%, var(--surface-1))",
                      color: "var(--info)",
                    }}
                  >
                    <BookOpen size={11.5} strokeWidth={1.8} aria-hidden />
                    <span>
                      Sözlük: {dictionaryEntry ? `${dictionaryEntry.label} (${dictionaryEntry.decisionRef})` : "Formül & G02"}
                    </span>
                  </span>
                  {dictionaryOpen && (
                    <div
                      id={dictionaryTooltipId}
                      role="tooltip"
                      data-chart-dictionary-card="true"
                      className="chart-tooltip absolute left-0 top-full z-30 mt-1.5 w-[min(420px,88vw)] space-y-1 font-sans text-[11.5px] leading-snug"
                    >
                      <div className="flex items-center justify-between gap-2 border-b pb-1" style={{ borderColor: "var(--line)" }}>
                        <strong style={{ color: "var(--text-1)" }}>
                          Kanonik Sözlük · {dictionaryEntry ? dictionaryEntry.label : model.title}
                        </strong>
                        {dictionaryEntry && (
                          <span className="font-mono text-[10px]" style={{ color: "var(--info)" }}>
                            {dictionaryEntry.decisionRef}
                          </span>
                        )}
                      </div>
                      <div>
                        <b style={{ color: "var(--text-2)" }}>Formül:</b>{" "}
                        <span className="font-mono text-[11px]" style={{ color: "var(--text-1)" }}>
                          {dictionaryEntry?.formula ?? model.formulaNote}
                        </span>
                      </div>
                      <div>
                        <b style={{ color: "var(--text-2)" }}>Kaynak:</b>{" "}
                        <span style={{ color: "var(--text-2)" }}>
                          {dictionaryEntry?.sqlOrEngineSource ?? model.sourceLabel} (kesim: {model.asOf})
                        </span>
                      </div>
                      <div>
                        <b style={{ color: "var(--text-2)" }}>Kur Kuralı:</b>{" "}
                        <span style={{ color: "var(--text-2)" }}>
                          {dictionaryEntry?.currencyPolicy ?? resolvedCurrencyBadge}
                        </span>
                      </div>
                      <div>
                        <b style={{ color: "var(--warn)" }}>Boş ≠ Sıfır (G02):</b>{" "}
                        <span style={{ color: "var(--text-2)" }}>
                          {dictionaryEntry?.nullVsZeroRule ??
                            "Tutarı eksik (NULL) kayıtlar boşluk / TUTAR EKSİK olarak korunur; asla 0 olarak çizilmez veya toplanmaz."}
                        </span>
                      </div>
                      {dictionaryEntry && (
                        <div className="border-t pt-1 text-[10.5px]" style={{ borderColor: "var(--line-faint)", color: "var(--text-3)" }}>
                          Onay: {dictionaryEntry.ownerRole}
                        </div>
                      )}
                    </div>
                  )}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="chart-toolbar flex flex-wrap items-center gap-1" aria-label="Grafik araçları">
          <div
            className="inline-flex items-center rounded-[var(--radius-sm)] border p-0.5"
            style={{ background: "var(--surface-2)", borderColor: "var(--line)" }}
          >
            {periodOptions.map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => changePeriod(value)}
                aria-pressed={period === value}
                className="min-h-[28px] rounded-[4px] px-2.5 py-1 text-[11.5px] font-semibold transition-colors"
                style={
                  period === value
                    ? {
                        background: "var(--surface-1)",
                        color: "var(--info)",
                        boxShadow: "var(--shadow-card)",
                      }
                    : { color: "var(--text-2)" }
                }
              >
                {label}
              </button>
            ))}
          </div>

          {period !== "all" && model.timeDirection !== "categorical" && (
            <button
              type="button"
              onClick={() => setScaleMode((m) => (m === "window" ? "global" : "window"))}
              aria-pressed={scaleMode === "global"}
              className={scaleMode === "global" ? "button-accent px-2.5 py-1" : "button-ghost px-2.5 py-1"}
              title={
                scaleMode === "window"
                  ? "Aktif: Pencere Ölçeği (seçili döneme göre dinamik Y-ekseni). Tüm ufuk ölçeğine geçmek için tıklayın."
                  : "Aktif: Tüm Ufuk Ölçeği (24A sabit Y-ekseni). Pencere ölçeğine dönmek için tıklayın."
              }
            >
              <Scaling size={13.5} strokeWidth={1.75} aria-hidden />
              <span className="hidden sm:inline">{scaleMode === "window" ? "Pencere Ölçeği" : "Tüm Ufuk Ölçeği"}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setZoom((value) => Math.min(12, value + 1))}
            className="button-ghost px-2 py-1"
            aria-label="Grafiği yakınlaştır"
            title="Yakınlaştır"
          >
            <ZoomIn size={14} strokeWidth={1.75} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setZoom((value) => Math.max(1, value - 1))}
            className="button-ghost px-2 py-1"
            aria-label="Grafiği uzaklaştır"
            title="Uzaklaştır"
          >
            <ZoomOut size={14} strokeWidth={1.75} aria-hidden />
          </button>
          {(zoom > 1 || offset > 0) && (
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setOffset(0);
              }}
              className="button-ghost px-2 py-1"
              title="Görünümü sıfırla"
            >
              <RotateCcw size={13.5} strokeWidth={1.75} aria-hidden />
            </button>
          )}
          <button
            type="button"
            onClick={() => setFocus((value) => !value)}
            className="button-ghost px-2 py-1"
            aria-label={focus ? "Odak modunu kapat" : "Odak modu"}
            title={focus ? "Odak modunu kapat (Esc)" : "Tam ekran odak modu"}
          >
            {focus ? <Minimize2 size={14} strokeWidth={1.75} aria-hidden /> : <Maximize2 size={14} strokeWidth={1.75} aria-hidden />}
          </button>
          <button type="button" onClick={downloadPng} className="button-ghost px-2 py-1" title="Yüksek çözünürlüklü PNG indir">
            <ImageDown size={13.5} strokeWidth={1.75} aria-hidden />
            <span>PNG</span>
          </button>
          <button type="button" onClick={downloadSvg} className="button-ghost px-2 py-1" title="Vektörel SVG indir">
            <FileCode2 size={13.5} strokeWidth={1.75} aria-hidden />
            <span>SVG</span>
          </button>
          <button type="button" onClick={downloadCsv} className="button-ghost px-2 py-1" title="CSV indir">
            <Download size={13.5} strokeWidth={1.75} aria-hidden />
            <span>CSV</span>
          </button>
          <button type="button" onClick={downloadExcel} className="button-ghost px-2 py-1" title="Excel (.xlsx) indir">
            <FileSpreadsheet size={13.5} strokeWidth={1.75} aria-hidden />
            <span>Excel</span>
          </button>
        </div>
      </div>

      {/* Granularity Bar (Günlük / Haftalık / Aylık) */}
      {(model.availableGranularities || model.timeDirection !== "categorical") && granularityOptions.length > 1 && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Zaman çözünürlüğü">
            <span className="mr-1 text-[11px] font-semibold uppercase tracking-[0.06em]" style={{ color: "var(--text-3)" }}>
              Çözünürlük
            </span>
            {GRANULARITIES.filter(([value]) => granularityOptions.includes(value)).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => changeGranularity(value)}
                aria-pressed={granularity === value}
                className={granularity === value ? "button-accent px-2.5 py-1" : "button-ghost px-2.5 py-1"}
              >
                {label}
              </button>
            ))}
          </div>

          {hasProjectedData && (
            <div className="flex flex-wrap items-center gap-3 text-[11px]" style={{ color: "var(--text-3)" }}>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-3 rounded-[2px]" style={{ background: "var(--info)" }} aria-hidden />
                <span>Kesinleşmiş Kayıt</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-3 rounded-[2px] border border-dashed"
                  style={{
                    borderColor: "var(--info)",
                    background:
                      "repeating-linear-gradient(45deg, rgba(29,78,216,0.28), rgba(29,78,216,0.28) 2px, transparent 2px, transparent 4px)",
                  }}
                  aria-hidden
                />
                <span>Şablon / Projeksiyon</span>
              </span>
            </div>
          )}
        </div>
      )}

      {/* Dedicated High-Visibility Overdue Callout Bar (M-02 / M-03) */}
      {overdueSummary && period !== "all" && (
        <div
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border px-3 py-2"
          style={{
            background: "color-mix(in srgb, var(--neg) 6%, var(--surface-1))",
            borderColor: "color-mix(in srgb, var(--neg) 28%, var(--line))",
            borderRadius: "var(--radius-md)",
          }}
          role="region"
          aria-label="Vadesi geçmiş yük özeti"
        >
          <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
            <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: "var(--neg)" }}>
              <AlertTriangle size={14} strokeWidth={1.85} aria-hidden />
              <span>Vadesi Geçmiş Yük:</span>
            </span>
            <strong className="font-bold tabular-nums" style={{ color: "var(--neg)" }}>
              {formatChartValue(overdueSummary.total, "currency", model.currencyCode)}
            </strong>
            <span className="text-[11.5px]" style={{ color: "var(--text-2)" }}>
              ({overdueSummary.count} gecikmiş kalem — ileri dönem Y-eksenini dondurmamak için ayrı gösteriliyor)
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIncludeOverdueInAxis((v) => !v)}
              aria-pressed={includeOverdueInAxis}
              className="button-ghost px-2 py-0.5 text-[11px]"
            >
              {includeOverdueInAxis ? "Eksenden ayır" : "Eksene dahil et"}
            </button>
            <Link
              href={overdueSummary.href}
              className="inline-flex items-center gap-1 text-[12px] font-semibold hover:underline"
              style={{ color: "var(--neg)" }}
            >
              <span>Kalemleri aç</span>
              <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
            </Link>
          </div>
        </div>
      )}

      {/* Period Totals / Closing Summary Strip */}
      {periodSummary && periodSummary.rows.length > 0 && (
        <div
          className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 border px-3 py-2 text-[12px]"
          style={{
            background: "var(--surface-2)",
            borderColor: "var(--line)",
            borderRadius: "var(--radius-md)",
          }}
          aria-label="Seçili dönem özeti"
          data-testid="chart-period-summary"
          data-chart-print-summary="true"
        >
          <span className="text-[11px] font-semibold uppercase tracking-[0.06em]" style={{ color: "var(--text-3)" }}>
            {model.summaryMode === "sum" ? "Seçili dönem toplamı" : "Seçili dönem sonu"}
          </span>
          {periodSummary.rows.map((row) => (
            <span key={row.id} className="tabular-nums" style={{ color: "var(--text-2)" }}>
              {row.label}:{" "}
              <b className="font-bold" style={{ color: COLORS[row.tone] }}>
                {formatChartValue(row.value, row.format, model.currencyCode)}
              </b>
            </span>
          ))}
          {periodSummary.grandTotal != null && (
            <span className="tabular-nums" style={{ color: "var(--text-1)" }}>
              Toplam yük:{" "}
              <b className="font-bold" style={{ color: "var(--neg)" }}>
                {formatChartValue(periodSummary.grandTotal, periodSummary.format, model.currencyCode)}
              </b>
            </span>
          )}
        </div>
      )}

      {/* Interactive Series Filter Chips */}
      <div className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Grafik serileri">
        {view.series.map((series) => {
          const isVisible = !hidden.includes(series.id);
          const isSeriesProjected = series.projectionKind === "projected" || Boolean(series.dashed);
          return (
            <button
              type="button"
              key={series.id}
              onDoubleClick={() => setHidden(view.series.filter((item) => item.id !== series.id).map((item) => item.id))}
              onClick={() => toggleSeries(series.id)}
              aria-pressed={isVisible}
              className="button-ghost px-2.5 py-1 text-[11.5px]"
              style={!isVisible ? { opacity: 0.48 } : undefined}
            >
              <span
                className="mr-1 inline-block h-2.5 w-2.5 rounded-[2px] border"
                style={{
                  background: isSeriesProjected ? "transparent" : COLORS[series.tone],
                  borderColor: COLORS[series.tone],
                  borderStyle: isSeriesProjected ? "dashed" : "solid",
                }}
                aria-hidden
              />
              <span>{series.label}</span>
              {emptySeries.some((item) => item.id === series.id) && (
                <span className="ml-1 text-[11px]" style={{ color: "var(--text-3)" }}>
                  · kayıt yok
                </span>
              )}
            </button>
          );
        })}
      </div>

      <p id={summaryTextId} className="sr-only">
        {chartSummary(view)}
      </p>
      <AccessibleChartTable
        model={{ ...view, series: shown }}
        currencyCode={model.currencyCode}
        srOnly
      />
      {hoveredLabel && hoveredRows.length > 0 && (
        <p className="sr-only" aria-live="polite">
          {hoveredLabel}:{" "}
          {hoveredRows
            .map((row) => `${row.label} ${formatChartValue(row.value, row.format, model.currencyCode)}`)
            .join(", ")}
        </p>
      )}

      {/* Main Responsive SVG Canvas */}
      {shown.length === 0 || keys.length === 0 ? (
        <div
          className="mt-3 border border-dashed p-6 text-center text-[13px]"
          style={{ borderColor: "var(--line-strong)", borderRadius: "var(--radius-md)", color: "var(--text-3)" }}
        >
          Seçilen dönemde gösterilecek kayıt yok.
        </div>
      ) : (
        <div ref={viewportRef} className="relative mt-2.5 w-full select-none">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            className="block w-full cursor-crosshair outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
            role="img"
            tabIndex={0}
            aria-label={chartSummary(view)}
            aria-describedby={summaryTextId}
            onPointerMove={handleSvgPointerMove}
            onPointerLeave={(e) => {
              if (typeof document !== "undefined" && document.activeElement === e.currentTarget) return;
              setHoverIdx(null);
            }}
            onBlur={() => setHoverIdx(null)}
            onKeyDown={handleSvgKeyDown}
            onClick={() => handleSvgClick()}
          >
            <defs>
              <pattern id="unknown-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--text-3)" strokeWidth="2" />
              </pattern>
              <pattern id="projected-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="7" height="7" fill="var(--info)" fillOpacity="0.14" />
                <line x1="0" y1="0" x2="0" y2="7" stroke="var(--info)" strokeWidth="2" strokeOpacity="0.65" />
              </pattern>
              {(Object.keys(COLORS) as ChartTone[]).map((tone) => (
                <pattern
                  key={tone}
                  id={`projected-hatch-${tone}`}
                  width="7"
                  height="7"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <rect width="7" height="7" fill={COLORS[tone]} fillOpacity="0.15" />
                  <line x1="0" y1="0" x2="0" y2="7" stroke={COLORS[tone]} strokeWidth="2" strokeOpacity="0.72" />
                </pattern>
              ))}
              {(Object.keys(COLORS) as ChartTone[]).map((tone) => (
                <linearGradient key={`grad-${tone}`} id={`area-grad-${tone}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={COLORS[tone]} stopOpacity="0.18" />
                  <stop offset="100%" stopColor={COLORS[tone]} stopOpacity="0.01" />
                </linearGradient>
              ))}
            </defs>

            {/* Shaded Negative Cash / Deficit Territory below y = 0 */}
            {domain.min < 0 && (
              <rect
                x={left}
                y={Math.max(top, Math.min(H - bottom, zero))}
                width={plotW}
                height={Math.max(0, H - bottom - Math.max(top, Math.min(H - bottom, zero)))}
                fill="var(--neg)"
                opacity="0.065"
                data-negative-zone="true"
              />
            )}

            {/* Horizontal Y-Axis Ticks & Gridlines */}
            {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
              const value = domain.max - (domain.max - domain.min) * tick;
              const yy = top + plotH * tick;
              return (
                <g key={tick}>
                  <line x1={left} x2={W - right} y1={yy} y2={yy} stroke="var(--line-faint)" strokeWidth="1" />
                  <text
                    x={left - 8}
                    y={yy + 3.5}
                    textAnchor="end"
                    fontSize="11"
                    fontWeight="500"
                    fill="var(--text-3)"
                  >
                    {new Intl.NumberFormat("tr-TR", { notation: "compact", maximumFractionDigits: 1 }).format(value)}
                  </text>
                </g>
              );
            })}

            {/* Explicit y = 0 Baseline */}
            {domain.min <= 0 && domain.max >= 0 && (
              <g data-zero-axis="true">
                <line x1={left} x2={W - right} y1={zero} y2={zero} stroke="var(--line-strong)" strokeWidth="1.35" />
                {domain.min < 0 && domain.max > 0 && (
                  <text
                    x={left - 8}
                    y={zero + 3.5}
                    textAnchor="end"
                    fontSize="10.5"
                    fontWeight="700"
                    fill="var(--neg)"
                  >
                    0
                  </text>
                )}
              </g>
            )}

            {/* Critical Threshold Reference Line */}
            {model.criticalThreshold != null &&
              model.criticalThreshold > domain.min &&
              model.criticalThreshold < domain.max && (
                <g>
                  <line
                    x1={left}
                    x2={W - right}
                    y1={y(model.criticalThreshold)}
                    y2={y(model.criticalThreshold)}
                    stroke="var(--warn)"
                    strokeWidth="1.25"
                    strokeDasharray="5 4"
                  />
                  <text
                    x={W - right - 4}
                    y={Math.max(top + 10, y(model.criticalThreshold) - 4)}
                    textAnchor="end"
                    fontSize="10.5"
                    fontWeight="600"
                    fill="var(--warn)"
                  >
                    Kritik eşik: {new Intl.NumberFormat("tr-TR", { notation: "compact", maximumFractionDigits: 1 }).format(model.criticalThreshold)}
                  </text>
                </g>
              )}

            {/* Magnetic Vertical Crosshair */}
            {hoverIdx != null && keys[hoverIdx] != null && (
              <line
                x1={x(hoverIdx)}
                x2={x(hoverIdx)}
                y1={top}
                y2={H - bottom}
                stroke="var(--info)"
                strokeOpacity="0.45"
                strokeWidth="1.25"
                strokeDasharray="3 3"
              />
            )}

            {/* Data Series Renderers */}
            {kind === "bar" && model.preferredView === "stacked" ? (
              <StackedBars
                model={view}
                series={shown}
                keys={keys}
                pointMapBySeries={pointMapBySeries}
                x={x}
                y={y}
                zero={zero}
                plotW={plotW}
                annotations={model.annotations ?? []}
                currencyCode={model.currencyCode}
                onNavigate={(href) => router.push(href)}
              />
            ) : (
              shown.map((series, index) =>
                kind === "line" ? (
                  <LineSeries
                    key={series.id}
                    model={view}
                    series={series}
                    keys={keys}
                    pointMap={pointMapBySeries.get(series.id)}
                    x={x}
                    y={y}
                    zero={zero}
                    showArea={shown.length === 1}
                    hoverIdx={hoverIdx}
                    currencyCode={model.currencyCode}
                    onNavigate={(href) => router.push(href)}
                  />
                ) : (
                  <GroupedBars
                    key={series.id}
                    model={view}
                    series={series}
                    keys={keys}
                    pointMap={pointMapBySeries.get(series.id)}
                    seriesIndex={index}
                    seriesCount={shown.length}
                    x={x}
                    y={y}
                    zero={zero}
                    plotW={plotW}
                    currencyCode={model.currencyCode}
                    onNavigate={(href) => router.push(href)}
                  />
                ),
              )
            )}

            {/* X-Axis Labels (strict minimum pixel gap — 0 overlap on 365+ daily / 200+ categorical series) */}
            {renderedXTicks.map((index) => {
              const key = keys[index]!;
              const rawLabel = labelByKey.get(key) ?? key;
              return (
                <text
                  key={key}
                  x={x(index)}
                  y={H - 14}
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="500"
                  fill="var(--text-3)"
                  data-x-tick={key}
                >
                  {rawLabel.length > 13 ? rawLabel.slice(0, 11) + "…" : rawLabel}
                </text>
              );
            })}
          </svg>

          {/* GPU-Positioned Rich Hover & Keyboard Tooltip Card */}
          {hoverIdx != null && hoveredRows.length > 0 && (
            <div
              className="chart-tooltip pointer-events-none absolute top-3 z-20 w-72"
              data-testid="chart-tooltip"
              style={{
                left: 0,
                transform: `translate3d(${
                  pointerX > containerWidth - 300 ? Math.max(8, pointerX - 294) : Math.min(containerWidth - 292, pointerX + 14)
                }px, 0, 0)`,
              }}
              role="status"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2 border-b pb-1" style={{ borderColor: "var(--line)" }}>
                <strong className="truncate text-[12px] font-bold" style={{ color: "var(--text-1)" }}>
                  {hoveredLabel}
                </strong>
                {hoveredRows.some((r) => r.href) && (
                  <span className="text-[10px] font-semibold" style={{ color: "var(--info)" }}>
                    Tıkla → Filtreli tablo
                  </span>
                )}
              </div>
              <div className="space-y-1">
                {hoveredRows.map((row) => {
                  const isNegative = row.value != null && row.value < 0;
                  const isMissing = row.value == null;
                  return (
                    <div key={row.id} className="space-y-0.5">
                      <div className="flex items-center justify-between gap-2 text-[12px]">
                        <span className="flex min-w-0 items-center gap-1.5" style={{ color: "var(--text-2)" }}>
                          <span
                            className="h-2 w-2 shrink-0 rounded-[2px]"
                            style={{ background: isNegative ? "var(--neg)" : FALLBACK_HEX[row.tone] }}
                            aria-hidden
                          />
                          <span className="truncate">{row.label}</span>
                          {row.isProjected && (
                            <span
                              className="rounded px-1 py-0.2 text-[9.5px] font-semibold"
                              style={{ background: "var(--surface-2)", color: "var(--text-3)" }}
                            >
                              Proj.
                            </span>
                          )}
                        </span>
                        <strong
                          className="shrink-0 font-bold tabular-nums"
                          style={{ color: isMissing ? "var(--warn)" : isNegative ? "var(--neg)" : COLORS[row.tone] }}
                        >
                          {formatChartValue(row.value, row.format, model.currencyCode)}
                        </strong>
                      </div>
                      {isMissing && (
                        <div className="text-[10px] font-medium" style={{ color: "var(--warn)" }}>
                          TUTAR EKSİK — hesaba 0 olarak katılmaz
                        </div>
                      )}
                      {isNegative && (
                        <div className="text-[10px] font-medium" style={{ color: "var(--neg)" }}>
                          0 ekseni altı — negatif tutar / nakit açığı
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {(() => {
                const hoveredUnknownCount = hoveredRows.reduce(
                  (acc, r) => acc + Number(r.meta?.unknownAmountCount ?? 0),
                  0,
                );
                const hoveredForeignCount = hoveredRows.reduce(
                  (acc, r) => acc + Number(r.meta?.foreignCurrencyCount ?? 0),
                  0,
                );
                const anyKnownMissingInRow = hoveredRows.some((r) => r.value == null);
                return (
                  <div
                    className="mt-1.5 space-y-0.5 border-t pt-1 text-[10.5px]"
                    style={{ borderColor: "var(--line-faint)", color: "var(--text-3)" }}
                  >
                    {hoveredRows[0]?.statusReason && <div>{hoveredRows[0].statusReason}</div>}
                    {!anyKnownMissingInRow && hoveredUnknownCount > 0 && (
                      <div style={{ color: "var(--warn)" }}>
                        +{hoveredUnknownCount} kayıt TUTAR EKSİK — hesaba 0 olarak katılmaz
                      </div>
                    )}
                    <div>
                      Kur: {resolvedCurrencyBadge}
                      {hoveredForeignCount > 0 ? ` · ${hoveredForeignCount} dövizli kalem ayrı` : ""}
                      {(model.unconvertibleCount ?? 0) > 0 ? ` · ${model.unconvertibleCount} kursuz döviz hariç` : ""}
                    </div>
                    <div className="font-mono text-[10px]">
                      Kaynak: {model.sourceLabel} · Tazelik (asOf): {model.asOf}
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* Horizontal Pan Scrubber when Zoomed */}
      {zoom > 1 && allKeys.length > 2 && (
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            className="button-ghost px-2 py-1"
            onClick={() => setOffset((value) => Math.max(0, value - 1))}
            disabled={start === 0}
          >
            ←
          </button>
          <input
            aria-label="Grafik görünür aralığı"
            type="range"
            min="0"
            max={maxOffset}
            value={start}
            onChange={(event) => setOffset(Number(event.target.value))}
            className="min-w-0 flex-1 accent-[var(--info)]"
          />
          <button
            type="button"
            className="button-ghost px-2 py-1"
            onClick={() => setOffset((value) => Math.min(maxOffset, value + 1))}
            disabled={start === maxOffset}
          >
            →
          </button>
        </div>
      )}

      {(model.unknownCount ?? 0) > 0 && (
        <p className="mt-2 text-[12px] font-medium" style={{ color: "var(--warn)" }}>
          ▧ {model.unknownCount ?? 0} tutarı bilinmeyen kayıt sıfır kabul edilmedi.
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <details data-chart-data-disclosure="true">
          <summary className="cursor-pointer text-[12px] font-semibold" style={{ color: "var(--info)" }}>
            Erişilebilir veri tablosu
          </summary>
          {(dictionaryEntry || model.formulaNote) && (
            <div
              className="mt-2 rounded border px-3 py-2 text-[11.5px] leading-snug"
              style={{
                borderColor: "var(--line)",
                background: "var(--surface-2)",
                color: "var(--text-2)",
              }}
              data-chart-dictionary-disclosure="true"
            >
              <div>
                <b>Formül ({dictionaryEntry ? dictionaryEntry.label : model.title}):</b>{" "}
                <span className="font-mono">{dictionaryEntry?.formula ?? model.formulaNote}</span>
              </div>
              <div>
                <b>Kur &amp; Boş≠Sıfır (G02):</b> {dictionaryEntry?.currencyPolicy ?? resolvedCurrencyBadge} ·{" "}
                {dictionaryEntry?.nullVsZeroRule ?? "NULL değerler 0 sayılmaz (TUTAR EKSİK)."}
              </div>
            </div>
          )}
          <AccessibleChartTable model={{ ...view, series: shown }} currencyCode={model.currencyCode} />
        </details>
        <p className="text-[11px]" style={{ color: "var(--text-3)" }}>
          Kaynak:{" "}
          {model.sourceHref ? (
            <Link href={model.sourceHref} className="font-medium underline underline-offset-2 hover:text-[var(--info)]">
              {model.sourceLabel}
            </Link>
          ) : (
            model.sourceLabel
          )}{" "}
          · itibarıyla <span className="font-mono">{model.asOf}</span>
        </p>
      </div>
    </section>
  );
}

function tooltipText(series: ChartSeries, point: ChartPoint, currencyCode?: ChartModel["currencyCode"]) {
  const meta = point.meta ?? {};
  const count = Number(meta.overdueCount ?? 0) + Number(meta.partialCount ?? 0) + Number(meta.plannedCount ?? 0);
  const isProj = point.projectionKind === "projected" || series.projectionKind === "projected" || Boolean(series.dashed);
  const extras = [
    isProj ? "Şablon projeksiyonu" : null,
    count ? `${count} kayıt` : null,
    meta.criticalCount ? `${meta.criticalCount} kritik` : null,
    meta.unknownAmountCount ? `${meta.unknownAmountCount} tutar eksik` : null,
    meta.foreignCurrencyCount ? `${meta.foreignCurrencyCount} dövizli` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return `${point.label} · ${series.label}: ${formatChartValue(point.value, series.format, currencyCode)}${extras ? ` · ${extras}` : ""}${point.statusReason ? ` · ${point.statusReason}` : ""}`;
}

function StackedBars({
  model,
  series,
  keys,
  pointMapBySeries,
  x,
  y,
  zero,
  plotW,
  annotations,
  currencyCode,
  onNavigate,
}: {
  model: ChartModel;
  series: ChartSeries[];
  keys: string[];
  pointMapBySeries: Map<string, Map<string, ChartPoint>>;
  x: (index: number) => number;
  y: (value: number) => number;
  zero: number;
  plotW: number;
  annotations: ChartModel["annotations"];
  currencyCode?: ChartModel["currencyCode"];
  onNavigate: (href: string) => void;
}) {
  const width = Math.max(5, Math.min(36, (plotW * 0.72) / Math.max(keys.length, 1)));
  return (
    <g>
      {keys.map((key, index) => {
        let cumulative = 0;
        const points = series.map((item) => ({
          series: item,
          point: pointMapBySeries.get(item.id)?.get(key),
        }));
        const unknown = points.some(
          ({ point }) => point != null && (point.value == null || Number(point.meta?.unknownAmountCount ?? 0) > 0),
        );
        const allZero =
          points.some(({ point }) => point?.value === 0) &&
          points.every(({ point }) => !point || point.value === 0);
        const annotation = annotations?.find((item) => item.pointKey === key);
        return (
          <g key={key}>
            {points.map(({ series: item, point }) => {
              if (point?.value == null || point.value <= 0) return null;
              const from = cumulative;
              cumulative += point.value;
              const yy = y(cumulative);
              const base = y(from);
              const title = tooltipText(item, point, currencyCode);
              const isProjected =
                point.projectionKind === "projected" || item.projectionKind === "projected" || Boolean(item.dashed);
              const barH = Math.max(2, base - yy);
              const resolvedHref = resolvePointDrillDownHref(model, item, point, { includeSeriesFilter: true });
              return (
                <a
                  key={item.id}
                  href={resolvedHref}
                  tabIndex={0}
                  aria-label={title}
                  onClick={(e) => {
                    if (!resolvedHref) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onNavigate(resolvedHref);
                  }}
                >
                  <rect
                    x={x(index) - width / 2}
                    y={yy}
                    width={width}
                    height={barH}
                    rx={1.5}
                    fill={isProjected ? `url(#projected-hatch-${item.tone})` : COLORS[item.tone]}
                    stroke={isProjected ? COLORS[item.tone] : item.id === "partial" ? "var(--surface-1)" : "none"}
                    strokeWidth={isProjected ? 1.15 : item.id === "partial" ? 1 : 0}
                    strokeDasharray={isProjected ? "3 2" : undefined}
                  >
                    <title>{title}</title>
                  </rect>
                </a>
              );
            })}
            {allZero && (
              <line
                x1={x(index) - width / 2}
                x2={x(index) + width / 2}
                y1={zero}
                y2={zero}
                stroke="var(--info)"
                strokeWidth="2.5"
                data-zero-point={key}
              >
                <title>{`${key}: Ölçülmüş 0`}</title>
              </line>
            )}
            {unknown && (
              <rect
                x={x(index) - width / 2}
                y={Math.max(8, y(cumulative) - 9)}
                width={width}
                height="7"
                fill="url(#unknown-hatch)"
                data-null-gap={key}
              >
                <title>TUTAR EKSİK — hesaba 0 olarak katılmaz</title>
              </rect>
            )}
            {annotation && (
              <a
                href={annotation.href}
                onClick={(e) => {
                  if (!annotation.href) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onNavigate(annotation.href);
                }}
              >
                <path d={`M ${x(index)} ${Math.max(9, y(cumulative) - 13)} l -5 -8 h 10 z`} fill="var(--neg)">
                  <title>{annotation.label}</title>
                </path>
              </a>
            )}
          </g>
        );
      })}
    </g>
  );
}

function LineSeries({
  model,
  series,
  keys,
  pointMap,
  x,
  y,
  zero,
  showArea,
  hoverIdx,
  currencyCode,
  onNavigate,
}: {
  model: ChartModel;
  series: ChartSeries;
  keys: string[];
  pointMap?: Map<string, ChartPoint>;
  x: (index: number) => number;
  y: (value: number) => number;
  zero: number;
  showArea: boolean;
  hoverIdx: number | null;
  currencyCode?: ChartModel["currencyCode"];
  onNavigate: (href: string) => void;
}) {
  type CoordItem = { idx: number; px: number; py: number; point: ChartPoint };
  const segments: CoordItem[][] = [];
  let currentSegment: CoordItem[] = [];
  const validCoords: CoordItem[] = [];
  const nullGapCoords: Array<{ key: string; px: number }> = [];

  keys.forEach((key, index) => {
    const point = pointMap ? pointMap.get(key) : series.points.find((item) => item.key === key);
    if (point?.value != null) {
      const item: CoordItem = { idx: index, px: x(index), py: y(point.value), point };
      currentSegment.push(item);
      validCoords.push(item);
    } else {
      if (currentSegment.length > 0) {
        segments.push(currentSegment);
        currentSegment = [];
      }
      nullGapCoords.push({ key, px: x(index) });
    }
  });
  if (currentSegment.length > 0) {
    segments.push(currentSegment);
  }

  const isSeriesProjected = series.projectionKind === "projected" || Boolean(series.dashed);

  return (
    <g>
      {showArea &&
        segments
          .filter((seg) => seg.length >= 2)
          .map((seg, sIdx) => {
            const areaPath =
              `M ${seg[0]!.px} ${zero} ` +
              seg.map((c) => `L ${c.px} ${c.py}`).join(" ") +
              ` L ${seg[seg.length - 1]!.px} ${zero} Z`;
            return (
              <path
                key={`area-${sIdx}`}
                d={areaPath}
                fill={isSeriesProjected ? `url(#projected-hatch-${series.tone})` : `url(#area-grad-${series.tone})`}
              />
            );
          })}
      {segments
        .filter((seg) => seg.length >= 2)
        .map((seg, sIdx) => (
          <polyline
            key={`seg-${sIdx}`}
            points={seg.map((c) => `${c.px},${c.py}`).join(" ")}
            fill="none"
            stroke={COLORS[series.tone]}
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={isSeriesProjected ? "6 4" : undefined}
          />
        ))}
      {nullGapCoords.map(({ key, px }) => (
        <rect
          key={`null-${key}`}
          x={px - 4}
          y={zero - 4}
          width={8}
          height={8}
          rx={1.5}
          fill="url(#unknown-hatch)"
          stroke="var(--warn)"
          strokeWidth={1}
          strokeDasharray="2 1"
          data-null-gap={key}
        >
          <title>{`${key} · ${series.label}: TUTAR EKSİK — hesaba 0 olarak katılmaz`}</title>
        </rect>
      ))}
      {validCoords.map(({ idx, px, py, point }) => {
        const title = tooltipText(series, point, currencyCode);
        const isPointProjected = point.projectionKind === "projected" || isSeriesProjected;
        const isHovered = hoverIdx === idx;
        const isNegative = (point.value ?? 0) < 0;
        const isZero = point.value === 0;
        const strokeColor = isNegative ? "var(--neg)" : COLORS[series.tone];
        const resolvedHref = resolvePointDrillDownHref(model, series, point, { includeSeriesFilter: false });
        return (
          <a
            key={point.key}
            href={resolvedHref}
            tabIndex={0}
            aria-label={title}
            onClick={(e) => {
              if (!resolvedHref) return;
              e.preventDefault();
              e.stopPropagation();
              onNavigate(resolvedHref);
            }}
          >
            <circle
              cx={px}
              cy={py}
              r={isHovered ? 5.5 : validCoords.length > 36 ? 2.8 : 4}
              fill={isPointProjected ? "var(--surface-1)" : strokeColor}
              stroke={strokeColor}
              strokeWidth={isPointProjected || isHovered || isZero ? 2 : 0}
              data-zero-point={isZero ? point.key : undefined}
              data-negative-point={isNegative ? point.key : undefined}
            >
              <title>{title}</title>
            </circle>
          </a>
        );
      })}
    </g>
  );
}

function GroupedBars({
  model,
  series,
  keys,
  pointMap,
  seriesIndex,
  seriesCount,
  x,
  y,
  zero,
  plotW,
  currencyCode,
  onNavigate,
}: {
  model: ChartModel;
  series: ChartSeries;
  keys: string[];
  pointMap?: Map<string, ChartPoint>;
  seriesIndex: number;
  seriesCount: number;
  x: (index: number) => number;
  y: (value: number) => number;
  zero: number;
  plotW: number;
  currencyCode?: ChartModel["currencyCode"];
  onNavigate: (href: string) => void;
}) {
  const width = Math.max(4, Math.min(28, (plotW * 0.72) / Math.max(keys.length, 1) / Math.max(seriesCount, 1)));
  return (
    <g>
      {keys.map((key, index) => {
        const point = pointMap ? pointMap.get(key) : series.points.find((item) => item.key === key);
        const barX = x(index) - (seriesCount * width) / 2 + seriesIndex * width;
        const barW = Math.max(3.5, width - 2);
        if (!point || point.value == null) {
          return (
            <rect
              key={`null-${key}`}
              x={barX}
              y={zero - 6}
              width={barW}
              height={6}
              rx={1}
              fill="url(#unknown-hatch)"
              stroke="var(--warn)"
              strokeWidth={0.8}
              data-null-gap={key}
            >
              <title>{`${key} · ${series.label}: TUTAR EKSİK — hesaba 0 olarak katılmaz`}</title>
            </rect>
          );
        }
        const yy = y(point.value);
        const title = tooltipText(series, point, currencyCode);
        const isProjected =
          point.projectionKind === "projected" || series.projectionKind === "projected" || Boolean(series.dashed);
        const isZero = point.value === 0;
        const isNegative = point.value < 0;
        const fillTone = isNegative && series.tone !== "negative" ? "var(--neg)" : COLORS[series.tone];
        const resolvedHref = resolvePointDrillDownHref(model, series, point, { includeSeriesFilter: seriesCount > 1 });
        return (
          <a
            key={key}
            href={resolvedHref}
            tabIndex={0}
            aria-label={title}
            onClick={(e) => {
              if (!resolvedHref) return;
              e.preventDefault();
              e.stopPropagation();
              onNavigate(resolvedHref);
            }}
          >
            <rect
              x={barX}
              y={isZero ? zero - 1.25 : Math.min(yy, zero)}
              width={barW}
              height={isZero ? 2.5 : Math.max(Math.abs(zero - yy), 2)}
              rx={1.5}
              fill={isProjected ? `url(#projected-hatch-${series.tone})` : fillTone}
              stroke={isProjected ? fillTone : "none"}
              strokeWidth={isProjected ? 1.15 : 0}
              strokeDasharray={isProjected ? "3 2" : undefined}
              data-zero-point={isZero ? key : undefined}
              data-negative-point={isNegative ? key : undefined}
            >
              <title>{title}</title>
            </rect>
          </a>
        );
      })}
    </g>
  );
}

function computeSeriesAccessibilityStats(
  series: ChartSeries,
  keys: string[],
  summaryMode?: ChartModel["summaryMode"],
  currencyCode?: ChartModel["currencyCode"],
) {
  const byKey = new Map(series.points.map((p) => [p.key, p] as const));
  const knownValues: number[] = [];
  let missingCount = 0;
  for (const key of keys) {
    const pt = byKey.get(key);
    if (!pt || pt.value == null || !Number.isFinite(pt.value)) {
      missingCount += 1;
      const metaMissing = Number(pt?.meta?.unknownAmountCount ?? 0);
      if (metaMissing > 1) {
        missingCount += metaMissing - 1;
      }
    } else {
      knownValues.push(pt.value);
    }
  }
  const aggregateValue =
    knownValues.length === 0
      ? null
      : summaryMode === "endpoint"
        ? knownValues[knownValues.length - 1]
        : sumSeriesValues(knownValues, series.format);
  const minVal = knownValues.length > 0 ? Math.min(...knownValues) : null;
  const maxVal = knownValues.length > 0 ? Math.max(...knownValues) : null;

  return {
    aggregateLabel: summaryMode === "endpoint" ? "Dönem Sonu" : "Bilinen Toplam",
    aggregateFormatted: formatChartValue(aggregateValue, series.format, currencyCode),
    minFormatted: formatChartValue(minVal, series.format, currencyCode),
    maxFormatted: formatChartValue(maxVal, series.format, currencyCode),
    missingCount,
  };
}

function AccessibleChartTable({
  model,
  currencyCode,
  srOnly = false,
}: {
  model: ChartModel;
  currencyCode?: ChartModel["currencyCode"];
  srOnly?: boolean;
}) {
  const keys = [...new Set(model.series.flatMap((series) => series.points.map((point) => point.key)))].sort();
  const labelByKey = new Map<string, string>();
  const pointBySeries = new Map<string, Map<string, ChartPoint>>();
  for (const s of model.series) {
    const inner = new Map<string, ChartPoint>();
    for (const p of s.points) {
      inner.set(p.key, p);
      if (!labelByKey.has(p.key)) labelByKey.set(p.key, p.label);
    }
    pointBySeries.set(s.id, inner);
  }
  const tableEl = (
    <table
      className={srOnly ? "sr-only" : "w-full text-xs"}
      aria-label={`${model.title} — Eşdeğer veri ve seri özeti tablosu`}
    >
      <caption className="sr-only">
        {model.title} ({model.asOf} itibarıyla, kaynak: {model.sourceLabel})
      </caption>
      <thead>
        <tr>
          <th scope="col">Dönem</th>
          {model.series.map((series) => (
            <th key={series.id} scope="col" className="text-right">
              {series.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {keys.map((key) => (
          <tr key={key} className="border-t border-line-faint">
            <td className="py-1.5">{labelByKey.get(key) ?? key}</td>
            {model.series.map((series) => {
              const point = pointBySeries.get(series.id)?.get(key);
              const val = point?.value ?? null;
              const unknownExtra = Number(point?.meta?.unknownAmountCount ?? 0);
              return (
                <td key={series.id} className="text-right tabular-nums" data-null-point={val == null ? "true" : undefined}>
                  {formatChartValue(val, series.format, currencyCode)}
                  {unknownExtra > 0 ? " · tutar eksik" : ""}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
      {model.series.length > 0 && (
        <tfoot>
          <tr className="border-t border-line font-semibold">
            <th scope="row" className="py-1.5 text-left">
              Seri Özeti (Toplam / Min / Maks / Eksik NULL)
            </th>
            {model.series.map((series) => {
              const stats = computeSeriesAccessibilityStats(series, keys, model.summaryMode, currencyCode);
              return (
                <td key={`summary-${series.id}`} className="py-1.5 text-right tabular-nums">
                  {stats.aggregateLabel}: {stats.aggregateFormatted} · Min: {stats.minFormatted} · Maks:{" "}
                  {stats.maxFormatted} · Eksik (NULL): {stats.missingCount}
                </td>
              );
            })}
          </tr>
        </tfoot>
      )}
    </table>
  );

  if (srOnly) {
    return tableEl;
  }

  return <div className="mt-2 overflow-x-auto">{tableEl}</div>;
}
