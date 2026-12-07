import Link from "@/components/ui/app-link";
import { AnalyticsChart } from "@/components/charts/analytics-chart";
import { Badge } from "@/components/ui/badge";
import { fmtTL, Panel } from "@/components/ui/panel";
import { KpiCard, PageHeader } from "@/components/ui/shell";
import { ProfitabilityTable } from "@/components/production/profitability-table";
import { formatChartValue } from "@/lib/analytics/chart";
import { profitabilityModel } from "@/lib/analytics/models";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import {
  buildPartProfitabilityDataset,
  fmtTlPerMin,
  loadActualCostBridge,
} from "@/lib/production/actual-cost-bridge";
import { loadCostModels, loadPartProfitability } from "@/lib/production/engine";
import { loadLatestSpotRatesToTry } from "@/lib/production/fx-rates";
import { istanbulDateISO } from "@/lib/reports/rules";

export const dynamic = "force-dynamic";

function buildProfitabilityHref(modelId: string | null, basis: "estimated" | "actual"): string {
  const qs = new URLSearchParams();
  if (modelId) qs.set("modelId", modelId);
  if (basis === "actual") qs.set("basis", "actual");
  const str = qs.toString();
  return str ? `/production/profitability?${str}` : "/production/profitability";
}

export default async function ProfitabilityPage({
  searchParams,
}: {
  searchParams?: Promise<{ modelId?: string; basis?: string; part?: string }>;
} = {}) {
  const denied = await requireRouteAccess("/production/profitability");
  if (denied) return denied;
  const sp = searchParams ? await searchParams : {};
  const partFilter = sp.part?.trim() || null;
  const pool = getPool();

  const [costModels, spotRates, bridge] = await Promise.all([
    loadCostModels(pool),
    loadLatestSpotRatesToTry(pool),
    loadActualCostBridge(pool),
  ]);

  const activeModelId =
    sp.modelId && costModels.some((m) => m.id === sp.modelId) ? sp.modelId : null;
  const requestedBasis: "estimated" | "actual" = sp.basis === "actual" ? "actual" : "estimated";
  const storedRows = await loadPartProfitability(pool, 300, activeModelId);

  const dataset = buildPartProfitabilityDataset({
    storedRows,
    bridge,
    costModels,
    activeModelId,
    basis: requestedBasis,
  });

  const data = dataset.rows;
  const {
    exportPartCount,
    lossPartCount,
    measuredMarginCount,
    unmeasuredMarginCount,
    totalMarginTry,
  } = dataset;

  const usdRate = spotRates.USD?.rate ?? null;
  const eurRate = spotRates.EUR?.rate ?? null;
  const asOf = istanbulDateISO();
  const baseChartModel = profitabilityModel(data, asOf);
  const chartModel = {
    ...baseChartModel,
    description: dataset.chartDescription,
    sourceLabel: dataset.chartSourceLabel,
  };

  return (
    <>
      <PageHeader
        title="Parça Kârlılığı (İhracat Kur Çevrimli & Tekilleştirilmiş)"
        subtitle="USD/EUR ihracat satışları ve ithal 710 BOM girdileri güncel TCMB kurlarıyla TL'ye çevrilir; tahmini (kitabi model), fiili (7xx yönetim defteri) ve senaryo ayrımı grafik, tablo ve dışa aktarımda birebir korunur"
        meta={
          <span className="text-xs" style={{ color: "var(--warn)" }}>
            {dataset.basisLabel} · Senaryo: {dataset.scenario ?? "normal"} · TCMB Spot Kur
          </span>
        }
      />

      <div className="mb-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
        <KpiCard
          label="Tekil Parça Sayısı"
          value={data.length.toLocaleString("tr-TR")}
          note={
            unmeasuredMarginCount > 0
              ? `${measuredMarginCount} ölçüldü · ${unmeasuredMarginCount} inceleme bekliyor`
              : "Parça kodu / ID bazında tekil"
          }
        />
        <KpiCard
          label="Zararına Üretilen Parça"
          value={lossPartCount.toLocaleString("tr-TR")}
          tone={lossPartCount > 0 ? "neg" : "pos"}
          note={lossPartCount > 0 ? "Negatif birim marj" : "Zararda parça yok"}
        />
        <KpiCard
          label={dataset.basis === "actual" ? "Toplam Fiili 7xx Marj" : "Toplam Tahmini Marj"}
          value={totalMarginTry === null ? "—" : fmtTL(totalMarginTry)}
          tone={totalMarginTry === null ? "neutral" : totalMarginTry < 0 ? "neg" : "pos"}
          note={
            totalMarginTry === null && data.length > 0
              ? "Ölçülebilir marj verisi yok (boş değer 0 sayılmaz)"
              : `${dataset.basisLabel} · ${dataset.scenario ?? "normal"}`
          }
        />
        <KpiCard
          label="TCMB Referans Kur & İhracat"
          value={
            usdRate != null || eurRate != null
              ? `${usdRate != null ? `$ ${usdRate.toFixed(2)}` : "—"} · ${eurRate != null ? `€ ${eurRate.toFixed(2)}` : "—"}`
              : "Kur bekleniyor"
          }
          tone="info"
          note={`${exportPartCount} dövizli parça (1:1 TL sayılmaz)`}
        />
      </div>

      <div
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
        style={{
          borderColor: "var(--line)",
          background: "var(--surface-1)",
          color: "var(--text-2)",
        }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono font-semibold" style={{ color: "var(--text-1)" }}>
            Maliyet Kaynağı:
          </span>
          <Link
            href={buildProfitabilityHref(activeModelId, "estimated")}
            className="rounded border px-2 py-0.5 font-mono"
            style={{
              borderColor: dataset.basis === "estimated" ? "var(--text-1)" : "var(--line)",
              background: dataset.basis === "estimated" ? "var(--surface-2)" : "transparent",
              color: "var(--text-1)",
            }}
          >
            Tahmini (Kitabi Model)
          </Link>
          <Link
            href={buildProfitabilityHref(activeModelId, "actual")}
            className="rounded border px-2 py-0.5 font-mono"
            style={{
              borderColor: dataset.basis === "actual" ? "var(--text-1)" : "var(--line)",
              background: dataset.basis === "actual" ? "var(--surface-2)" : "transparent",
              color: "var(--text-1)",
            }}
          >
            Fiili (7xx Yönetim Defteri:{" "}
            {bridge.actualFullBreakEvenTlPerMin !== null
              ? fmtTlPerMin(bridge.actualFullBreakEvenTlPerMin)
              : "veri bekleniyor"}
            )
          </Link>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {costModels.length > 0 ? (
            <>
              <span className="font-mono font-semibold" style={{ color: "var(--text-1)" }}>
                Baz Maliyet Modeli:
              </span>
              <Link
                href={buildProfitabilityHref(null, dataset.basis)}
                className="rounded border px-2 py-0.5 font-mono"
                style={{
                  borderColor: !activeModelId ? "var(--text-1)" : "var(--line)",
                  background: !activeModelId ? "var(--surface-2)" : "transparent",
                  color: "var(--text-1)",
                }}
              >
                Otomatik (Normal Öncelikli)
              </Link>
              {costModels.map((cm) => {
                const active = activeModelId === cm.id;
                return (
                  <Link
                    key={cm.id}
                    href={buildProfitabilityHref(cm.id, dataset.basis)}
                    className="rounded border px-2 py-0.5 font-mono"
                    style={{
                      borderColor: active ? "var(--text-1)" : "var(--line)",
                      background: active ? "var(--surface-2)" : "transparent",
                      color: "var(--text-1)",
                    }}
                  >
                    {cm.name} ({cm.scenario})
                  </Link>
                );
              })}
            </>
          ) : null}
          <Badge tone={dataset.basis === "actual" ? "blue" : "amber"}>
            {dataset.basis === "actual" ? "Fiili 7xx Defter" : "Tahmini Kitabi Model"}
          </Badge>
          <Badge tone="blue">710 BOM + Diğer Op. Dk Dahil</Badge>
        </div>
      </div>

      <AnalyticsChart model={chartModel} kind="bar" defaultPeriod="all" />
      {(() => {
        const visibleRows = partFilter
          ? data.filter(
              (r, idx) =>
                (r.part_code ?? String(idx)).toLowerCase() === partFilter.toLowerCase() ||
                r.part_name.toLowerCase() === partFilter.toLowerCase(),
            )
          : data;
        const matchedMargin = visibleRows.length === 1 ? visibleRows[0]?.margin_rate ?? null : null;
        return (
          <>
            {partFilter && (
              <div
                role="status"
                data-testid="chart-drilldown-filter"
                className="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs"
                style={{
                  borderColor: "color-mix(in srgb, var(--info) 38%, var(--line))",
                  background: "color-mix(in srgb, var(--info) 8%, var(--surface-1))",
                  color: "var(--text-1)",
                }}
              >
                <span data-testid="drilldown-filtered-total">
                  <b>Aktif grafik filtresi:</b> Parça <span className="font-mono font-semibold">{partFilter}</span> (
                  {visibleRows.length} kayıt
                  {visibleRows.length === 1
                    ? ` · Marj: ${formatChartValue(matchedMargin, "percent")}`
                    : ""}
                  )
                </span>
                <Link
                  href={buildProfitabilityHref(activeModelId, dataset.basis)}
                  className="font-semibold underline underline-offset-2"
                  style={{ color: "var(--info)" }}
                >
                  Tümünü göster ({data.length} parça)
                </Link>
              </div>
            )}
            <Panel
              title={`${visibleRows.length} tekilleştirilmiş parça · ${dataset.basisLabel} (${dataset.scenario ?? "normal"})`}
              subtitle="En düşük marjdan başlayarak sıralanır; grafik, tablo ve CSV/Excel dışa aktarımı aynı fiili/tahmini ve senaryo ayrımını taşır"
            >
              <ProfitabilityTable rows={visibleRows} />
            </Panel>
          </>
        );
      })()}
    </>
  );
}
