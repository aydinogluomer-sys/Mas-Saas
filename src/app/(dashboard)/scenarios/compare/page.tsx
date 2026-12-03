import Link from "@/components/ui/app-link";
import { AnalyticsChart } from "@/components/charts/analytics-chart";
import { Badge } from "@/components/ui/badge";
import { Panel, fmtTL } from "@/components/ui/panel";
import { EmptyState, PageHeader, TableShell } from "@/components/ui/shell";
import type { ChartModel, ChartTone } from "@/lib/analytics/chart";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import { decimal, money } from "@/lib/money";
import { istanbulDateISO } from "@/lib/reports/rules";
import {
  isValidScenarioUuid,
  listScenarioRuns,
  loadScenarioComparisonMatrix,
} from "@/lib/scenarios/engine";

export const dynamic = "force-dynamic";

type SP = { a?: string; b?: string; c?: string; d?: string };

const SERIES_TONES: ChartTone[] = ["info", "positive", "warning", "negative"];

function sanitizeParamUuid(raw: string | undefined): { valid: string | null; rejected: boolean } {
  if (raw === undefined) return { valid: null, rejected: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { valid: "", rejected: false };
  if (isValidScenarioUuid(trimmed)) return { valid: trimmed, rejected: false };
  return { valid: "", rejected: true };
}

export default async function ComparePage({ searchParams }: { searchParams: Promise<SP> }) {
  const denied = await requireRouteAccess("/scenarios/compare");
  if (denied) return denied;

  const sp = await searchParams;
  const parsedA = sanitizeParamUuid(sp.a);
  const parsedB = sanitizeParamUuid(sp.b);
  const parsedC = sanitizeParamUuid(sp.c);
  const parsedD = sanitizeParamUuid(sp.d);
  const rejectedSlots = [
    parsedA.rejected ? "a" : null,
    parsedB.rejected ? "b" : null,
    parsedC.rejected ? "c" : null,
    parsedD.rejected ? "d" : null,
  ].filter((s): s is string => Boolean(s));

  const pool = getPool();
  const runs = await listScenarioRuns(pool);

  const defaultA = parsedA.valid === null ? (runs[0]?.id ?? "") : parsedA.valid;
  const defaultB =
    parsedB.valid === null
      ? runs[1]?.id && runs[1].id !== defaultA
        ? runs[1].id
        : ""
      : parsedB.valid;
  const selectedIds = [
    defaultA,
    defaultB,
    parsedC.valid ?? "",
    parsedD.valid ?? "",
  ].filter((id) => isValidScenarioUuid(id));

  const matrix = await loadScenarioComparisonMatrix(pool, selectedIds);
  const compared = matrix.runs;
  const todayIso = istanbulDateISO();

  const useWeeklyAxis = compared.some((r) => r.weeks.length > 0);
  const compareChartModel: ChartModel = {
    title: "Çoklu Senaryo Kapanış Kasa Yörüngesi",
    description: "Seçilen 2–4 senaryonun dönem sonu kasa bakiyesi karşılaştırma eğrileri (TRY).",
    sourceLabel: "scenario_comparison_matrix + scenario_run_weeks",
    sourceHref: "/scenarios/compare",
    asOf: todayIso,
    timeDirection: "forward",
    availableGranularities: useWeeklyAxis ? ["week", "month"] : ["month"],
    defaultGranularityByPeriod: useWeeklyAxis
      ? { "3m": "week", "6m": "week", "12m": "month", "24m": "month", all: "week" }
      : { "3m": "month", "6m": "month", "12m": "month", "24m": "month", all: "month" },
    summaryMode: "endpoint",
    currencyCode: "TRY",
    series: compared.map((col, idx) => ({
      id: `scen_${col.runId.slice(0, 8)}`,
      label: `${String.fromCharCode(65 + idx)}: ${col.name}`,
      tone: SERIES_TONES[idx % SERIES_TONES.length],
      format: "currency",
      projectionKind: "projected",
      points:
        col.weeks.length > 0
          ? col.weeks.map((w) => ({
              key: w.weekStart,
              label: `H${w.weekIndex} (${w.weekStart})`,
              value: w.scenarioClosingCash,
              projectionKind: "projected",
            }))
          : col.monthlyLines.map((m) => ({
              key: m.monthStart,
              label: m.monthStart.slice(0, 7),
              value: m.scenarioClosing,
              projectionKind: "projected",
            })),
    })),
  };

  const allPeriodKeys = Array.from(
    new Set(
      compared.flatMap((c) =>
        useWeeklyAxis && c.weeks.length > 0
          ? c.weeks.map((w) => w.weekStart)
          : c.monthlyLines.map((m) => m.monthStart),
      ),
    ),
  ).sort();

  return (
    <>
      <PageHeader
        title="Çoklu Senaryo Karşılaştırma Matrisi (2–4 Senaryo)"
        subtitle="Kaydedilmiş klasik ve 13H birleşik senaryoları kapanış kasası, otomatik BCH çekimi, ek finansman maliyeti ve DSCR kovenant bazında yan yana kıyaslayın"
        meta={
          <Link href="/scenarios" className="button-ghost px-2.5 py-1 text-xs">
            + Yeni Senaryo Çalıştır
          </Link>
        }
      />

      {rejectedSlots.length > 0 ? (
        <div
          data-testid="compare-invalid-uuid-banner"
          role="alert"
          className="border p-2.5 text-xs"
          style={{
            background: "var(--surface-2)",
            borderColor: "var(--warn)",
            borderRadius: "var(--radius)",
            color: "var(--text-1)",
          }}
        >
          Geçersiz senaryo kimliği parametresi ({rejectedSlots.join(", ")}) yok sayıldı.
        </div>
      ) : null}

      {matrix.hasStaleRun || matrix.hasBaselineMismatch ? (
        <div
          data-testid="compare-freshness-warning"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border px-3 py-2 text-xs"
          style={{
            background: "var(--surface-2)",
            borderColor: "var(--warn)",
            borderRadius: "var(--radius)",
            color: "var(--text-1)",
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="amber" dot>
              {matrix.hasBaselineMismatch ? "Farklı Baz Kesitleri" : "Kaynak Veri Güncellendi (Bayat Baz)"}
            </Badge>
            <span>
              {matrix.hasBaselineMismatch
                ? "Seçili senaryolar farklı baz veri kesitleri üzerinde çalıştırılmış; birebir kıyas için güncel bazda yeniden simüle edin."
                : "Seçili senaryolardan en az birinin çalıştırılmasından sonra kaynak veri güncellendi."}
            </span>
          </div>
          <Link href="/scenarios" className="button-ghost px-2.5 py-1 text-xs">
            Güncel Bazda Çalıştır →
          </Link>
        </div>
      ) : null}

      <Panel title="KARŞILAŞTIRILACAK SENARYOLARI SEÇİN (EN FAZLA 4 ÇALIŞMA)">
        <form method="get" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {(["a", "b", "c", "d"] as const).map((slot, idx) => {
            const defVal =
              slot === "a"
                ? defaultA
                : slot === "b"
                  ? defaultB
                  : slot === "c"
                    ? parsedC.valid ?? ""
                    : parsedD.valid ?? "";
            return (
              <select key={slot} name={slot} defaultValue={defVal} className="field-control p-2 text-xs">
                <option value="">{`${String.fromCharCode(65 + idx)} Senaryosu (${idx < 2 ? "Ana" : "Opsiyonel"})`}</option>
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.is_unified_13w ? "13H" : "Aylık"} · {r.is_stale ? "Bayat Baz" : "Güncel"} · {r.run_at}
                  </option>
                ))}
              </select>
            );
          })}
          <button type="submit" className="button-accent px-3 py-2 text-xs font-semibold">
            Matrisi Güncelle
          </button>
        </form>
      </Panel>

      {compared.length === 0 ? (
        <Panel title="SENARYO SEÇİLMEDİ">
          <EmptyState>
            Karşılaştırma matrisi için yukarıdan en az bir senaryo seçin veya{" "}
            <Link href="/scenarios" className="underline">
              /scenarios
            </Link>{" "}
            üzerinden yeni bir simülasyon başlatın.
          </EmptyState>
        </Panel>
      ) : (
        <>
          <Panel
            title="ÇOKLU SENARYO KASA YÖRÜNGESİ GRAFİĞİ"
            subtitle="Seçili senaryoların zaman içindeki kapanış kasası eğrileri"
          >
            <AnalyticsChart model={compareChartModel} kind="line" defaultPeriod="all" height={290} />
          </Panel>

          <Panel
            title={`BİRLEŞİK KPI KARŞILAŞTIRMA MATRİSİ — ${compared.length} SENARYO`}
            subtitle="Likidite, otomatik BCH kullanımı, ek finansman gideri, devreden alacak ve DSCR kovenant özeti"
          >
            <TableShell>
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b text-left uppercase" style={{ borderColor: "var(--line)", color: "var(--text-3)" }}>
                    <th className="py-2 pr-3">Metrik</th>
                    {compared.map((col, idx) => (
                      <th key={col.runId} className="py-2 px-2 text-right">
                        <Link href={`/scenarios/${col.runId}`} className="underline" style={{ color: "var(--text-1)" }}>
                          {String.fromCharCode(65 + idx)}: {col.name}
                        </Link>
                        <div className="mt-0.5">
                          <Badge tone={col.isUnified13w ? "blue" : "neutral"}>
                            {col.isUnified13w ? "13H Birleşik" : "Aylık"}
                          </Badge>
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[
                    {
                      label: "Baz Veri Tazeliği",
                      render: (c: (typeof compared)[number]) => (
                        <div className="inline-flex flex-wrap justify-end gap-1">
                          <Badge tone={c.isStale ? "amber" : "green"} dot>
                            {c.isStale ? "Bayat Baz" : "Güncel Baz"}
                          </Badge>
                          {c.missingFxCurrencies.length > 0 ? (
                            <Badge tone="red">
                              Kur Eksik: {c.missingFxCurrencies.join(", ")}
                            </Badge>
                          ) : null}
                        </div>
                      ),
                    },
                    {
                      label: "Baz Final Kasa",
                      render: (c: (typeof compared)[number]) => fmtTL(c.baselineFinalCash),
                    },
                    {
                      label: "Senaryo Final Kasa",
                      render: (c: (typeof compared)[number]) => fmtTL(c.scenarioFinalCash),
                    },
                    {
                      label: "Net Kasa Farkı (Δ)",
                      render: (c: (typeof compared)[number]) => (
                        <span
                          className={
                            c.finalDelta == null
                              ? "text-tone-3"
                              : c.finalDelta < 0
                                ? "text-neg font-semibold"
                                : "text-pos font-semibold"
                          }
                        >
                          {fmtTL(c.finalDelta)}
                        </span>
                      ),
                    },
                    {
                      label: "En Düşük Bakiye",
                      render: (c: (typeof compared)[number]) => fmtTL(c.worstBalance),
                    },
                    {
                      label: "Maksimum Nakit Açığı",
                      render: (c: (typeof compared)[number]) => (
                        <span className={(c.maxCashGap ?? 0) > 0 ? "text-neg" : ""}>{fmtTL(c.maxCashGap)}</span>
                      ),
                    },
                    {
                      label: "İlk Negatif / İhlal Tarihi",
                      render: (c: (typeof compared)[number]) => c.firstNegative ?? "Yok",
                    },
                    {
                      label: "Otomatik BCH Kredi Çekimi",
                      render: (c: (typeof compared)[number]) =>
                        c.totalAutoFacilityDraw != null ? fmtTL(c.totalAutoFacilityDraw) : "—",
                    },
                    {
                      label: "Ek 780 Faiz + BSMV + KKDF",
                      render: (c: (typeof compared)[number]) =>
                        c.totalIncrementalInterestTax != null ? fmtTL(c.totalIncrementalInterestTax) : "—",
                    },
                    {
                      label: "Ufuk Sonu Devreden Alacak",
                      render: (c: (typeof compared)[number]) =>
                        c.deferredReceivablesCarryover != null ? fmtTL(c.deferredReceivablesCarryover) : "—",
                    },
                    {
                      label: "Min Proforma DSCR",
                      render: (c: (typeof compared)[number]) =>
                        c.projectedMinDscr != null ? `${c.projectedMinDscr.toFixed(2)}x` : "—",
                    },
                    {
                      label: "Kovenant İhlal Sayısı",
                      render: (c: (typeof compared)[number]) => (
                        <Badge tone={c.covenantBreachCount > 0 ? "red" : "green"}>
                          {c.covenantBreachCount}
                        </Badge>
                      ),
                    },
                  ].map((row) => (
                    <tr
                      key={row.label}
                      className="border-b"
                      style={{ borderColor: "var(--line-faint)", color: "var(--text-1)" }}
                    >
                      <td className="py-2 pr-3 font-medium">{row.label}</td>
                      {compared.map((col) => (
                        <td key={col.runId} className="py-2 px-2 text-right font-mono tabular-nums">
                          {row.render(col)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableShell>
          </Panel>

          {allPeriodKeys.length > 0 ? (
            <Panel
              title={`DÖNEM BAZLI KAPANIŞ KASA TABLOSU (${allPeriodKeys.length} DÖNEM)`}
              subtitle={useWeeklyAxis ? "Haftalık senaryo kapanış kasaları" : "Aylık senaryo kapanış kasaları"}
            >
              <TableShell>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b text-left uppercase" style={{ borderColor: "var(--line)", color: "var(--text-3)" }}>
                      <th className="py-1.5 pr-3">Dönem</th>
                      {compared.map((col, idx) => (
                        <th key={col.runId} className="py-1.5 px-2 text-right">
                          {String.fromCharCode(65 + idx)} Kapanış
                        </th>
                      ))}
                      {compared.length >= 2 ? <th className="py-1.5 pl-2 text-right">B − A Farkı</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {allPeriodKeys.map((pk) => {
                      const vals = compared.map((c) => {
                        if (useWeeklyAxis && c.weeks.length > 0) {
                          return c.weeks.find((w) => w.weekStart === pk)?.scenarioClosingCash ?? null;
                        }
                        return c.monthlyLines.find((m) => m.monthStart === pk)?.scenarioClosing ?? null;
                      });
                      const diffBA =
                        vals.length >= 2 && vals[0] != null && vals[1] != null
                          ? money(decimal(vals[1]).minus(decimal(vals[0])))
                          : null;
                      return (
                        <tr
                          key={pk}
                          className="border-b"
                          style={{ borderColor: "var(--line-faint)", color: "var(--text-1)" }}
                        >
                          <td className="py-1.5 pr-3 font-mono">{useWeeklyAxis ? pk : pk.slice(0, 7)}</td>
                          {vals.map((v, idx) => (
                            <td key={compared[idx].runId} className="py-1.5 px-2 text-right font-mono tabular-nums">
                              {v == null ? "—" : fmtTL(v)}
                            </td>
                          ))}
                          {compared.length >= 2 ? (
                            <td
                              className={`py-1.5 pl-2 text-right font-mono tabular-nums ${
                                diffBA != null && diffBA < 0 ? "text-neg" : diffBA != null && diffBA > 0 ? "text-pos" : ""
                              }`}
                            >
                              {diffBA == null ? "—" : fmtTL(diffBA)}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableShell>
            </Panel>
          ) : null}
        </>
      )}
    </>
  );
}
