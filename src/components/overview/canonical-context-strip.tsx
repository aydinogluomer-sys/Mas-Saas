import { Building2, CalendarClock, Coins, Filter, GitBranch, Layers, ShieldCheck } from "lucide-react";
import Link from "@/components/ui/app-link";
import { Badge } from "@/components/ui/badge";
import type { ActiveEntityScope } from "@/lib/entities/engine";
import {
  CANONICAL_KPI_LIST,
  decisionConfidenceTierLabel,
  type DecisionConfidenceTier,
} from "@/lib/metrics/kpi-dictionary";

export interface CanonicalContextStripProps {
  scope: ActiveEntityScope;
  asOf: string;
  periodLabel: string;
  currencyPolicyLabel?: string;
  filterLabel?: string;
  confidenceTier: DecisionConfidenceTier;
  confidenceScore?: number;
  unknownOpeningCount?: number;
}

export function formatEntityScopeLabel(scope: ActiveEntityScope): string {
  if (scope.mode === "entity" && scope.activeEntity) {
    const branchPart = scope.activeBranch ? ` / ${scope.activeBranch.code}` : "";
    return `${scope.activeEntity.code}${branchPart}`;
  }
  return scope.entities.length > 0
    ? `Konsolide Grup (${scope.entities.length})`
    : "Konsolide Grup";
}

export function CanonicalContextStrip({
  scope,
  asOf,
  periodLabel,
  currencyPolicyLabel = "TRY Baz + TCMB Spot Konsolide (1:1 Döviz Karışmaz)",
  filterLabel = "Aktif Kayıtlar",
  confidenceTier,
  confidenceScore,
  unknownOpeningCount = 0,
}: CanonicalContextStripProps) {
  const confidenceColor =
    confidenceTier === "high"
      ? "var(--pos)"
      : confidenceTier === "medium"
        ? "var(--warn)"
        : "var(--neg)";

  const scopeText = formatEntityScopeLabel(scope);

  return (
    <section
      aria-label="Ortak finansal bağlam şeridi"
      data-testid="canonical-context-strip"
      data-context-scope={scopeText}
      data-context-currency={currencyPolicyLabel}
      data-context-period={periodLabel}
      data-context-asof={asOf}
      data-context-confidence={confidenceTier}
      className="flex flex-wrap items-center justify-between gap-2 border px-3 py-1.5 text-[11px]"
      style={{
        borderColor: "var(--line)",
        borderRadius: "var(--radius-md)",
        background: "var(--surface-2)",
        color: "var(--text-2)",
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1 font-semibold" style={{ color: "var(--text-1)" }}>
          {scope.mode === "entity" && scope.activeEntity ? (
            <Building2 size={12} strokeWidth={1.8} aria-hidden />
          ) : (
            <Layers size={12} strokeWidth={1.8} aria-hidden />
          )}
          <span>Kapsam: {scopeText}</span>
          {scope.mode === "entity" && scope.activeBranch ? (
            <GitBranch size={11} strokeWidth={1.75} aria-hidden />
          ) : null}
        </span>

        <span className="inline-flex items-center gap-1">
          <Filter size={11.5} strokeWidth={1.75} aria-hidden />
          <span>Filtre: {filterLabel}</span>
        </span>

        <span className="inline-flex items-center gap-1">
          <Coins size={11.5} strokeWidth={1.75} aria-hidden />
          <span>Kur: {currencyPolicyLabel}</span>
        </span>

        <span className="inline-flex items-center gap-1 font-mono">
          <CalendarClock size={11.5} strokeWidth={1.75} aria-hidden />
          <span>Dönem: {periodLabel}</span>
          <span>·</span>
          <span>Veri tarihi (asOf): {asOf}</span>
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {unknownOpeningCount > 0 ? (
          <Badge tone="amber" dot>
            FIN-03 · {unknownOpeningCount} eksik açılış
          </Badge>
        ) : null}
        <Badge tone="neutral">G02 Boş ≠ Sıfır</Badge>
        <Link
          href="/data/quality"
          className="inline-flex items-center gap-1 rounded-[var(--radius-control)] border px-2 py-0.5 font-mono text-[11px] font-semibold transition-colors hover:bg-[var(--surface-1)]"
          style={{
            borderColor: `color-mix(in srgb, ${confidenceColor} 32%, var(--line))`,
            background: "var(--surface-1)",
            color: confidenceColor,
          }}
          title={`Karar güven derecesi: ${confidenceTier} (${decisionConfidenceTierLabel(confidenceTier)})`}
        >
          <ShieldCheck size={11.5} strokeWidth={1.85} aria-hidden />
          <span>
            Güven: {confidenceTier}
            {confidenceScore != null ? ` (%${confidenceScore})` : ""}
          </span>
        </Link>
      </div>
    </section>
  );
}

/**
 * Progressive disclosure drawer for the Canonical KPI Dictionary on `/`.
 * Uses `<summary>` starting with `▸` so it aligns with `overview/parchment-disclosure` in `tests/interaction/manifest.ts`.
 */
export function CanonicalKpiDictionaryDrawer() {
  return (
    <details className="parchment-disclosure" data-analyst-only="true" open={false}>
      <summary>
        <div className="flex items-center gap-2.5">
          <span className="parchment-disclosure-chevron" aria-hidden="true">
            ▸
          </span>
          <div>
            <h2 className="text-[13.5px] font-semibold tracking-[-0.01em] text-tone-1">
              Kanonik KPI Sözlüğü · {CANONICAL_KPI_LIST.length} Standart Gösterge &amp; Kaynak Sözleşmesi
            </h2>
            <p className="max-w-[68ch] text-[11.5px] leading-[1.45] text-tone-3">
              Her ana göstergenin formülü, SQL/motor kaynağı, CFO onayı (DEC-F04), çoklu-döviz kuralı ve Boş ≠ Sıfır (G02) davranışı
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="green">DEC-F04 Onaylı</Badge>
          <Badge tone="neutral">{CANONICAL_KPI_LIST.length} KPI</Badge>
        </div>
      </summary>

      <div className="parchment-disclosure-body overflow-x-auto">
        <table className="w-full text-xs" aria-label="Kanonik KPI Sözlüğü">
          <thead>
            <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
              <th className="py-1.5 pr-2">KPI</th>
              <th className="py-1.5 pr-2">Formül &amp; Kaynak</th>
              <th className="py-1.5 pr-2">Kur Politikası</th>
              <th className="py-1.5 pr-2">Boş ≠ Sıfır (G02)</th>
              <th className="py-1.5 pr-2">Onay Sahibi</th>
              <th className="py-1.5 text-right">Detay</th>
            </tr>
          </thead>
          <tbody>
            {CANONICAL_KPI_LIST.map((item) => (
              <tr key={item.key} className="border-t border-line-faint align-top" data-kpi-dictionary-row={item.key}>
                <td className="py-1.5 pr-2 font-semibold text-tone-1">
                  <div>{item.label}</div>
                  <div className="font-mono text-[10px] font-normal text-tone-3">{item.key}</div>
                </td>
                <td className="py-1.5 pr-2 text-tone-2">
                  <div className="font-mono text-[11px]">{item.formula}</div>
                  <div className="mt-0.5 text-[10.5px] text-tone-3">{item.sqlOrEngineSource}</div>
                </td>
                <td className="py-1.5 pr-2 text-[11px] text-tone-2">{item.currencyPolicy}</td>
                <td className="py-1.5 pr-2 text-[11px] text-tone-2">{item.nullVsZeroRule}</td>
                <td className="py-1.5 pr-2 text-[11px] text-tone-3">
                  <div>{item.ownerRole}</div>
                  <div className="font-mono text-[10px]">{item.decisionRef}</div>
                </td>
                <td className="py-1.5 text-right">
                  <Link
                    href={item.drillDownHref}
                    className="font-mono text-[11px] font-semibold text-info hover:underline"
                  >
                    Kaynağa in →
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
