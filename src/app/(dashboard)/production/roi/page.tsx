import { Badge } from "@/components/ui/badge";
import { fmtTL, Panel } from "@/components/ui/panel";
import { EmptyState, KpiCard, PageHeader, TableShell } from "@/components/ui/shell";
import { SubmitButton } from "@/components/ui/submit-button";
import { getRequestUser } from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import { decimal, formatMoney, money, sumMoney } from "@/lib/money";
import {
  loadFinanceAllocationDiagnostics,
  loadFinanceCostAllocations,
  loadMachineRoi,
  loadMachineRoiAggregate,
  resolveMachineOutOfPeriod,
} from "@/lib/production/engine";
import {
  buildMachineFinancingComparisonRows,
  compareMachineRoiScenarios,
  loadCapexRoiSnapshots,
  type MachineScenarioComparison,
} from "@/lib/production/erp-lite";
import { istanbulDateISO } from "@/lib/time/istanbul";
import { simulateCapexRoiAction, upsertMachineRoiParameterAction } from "../actions";

export const dynamic = "force-dynamic";

function optQueryNum(raw: string | undefined): number | null {
  if (!raw || raw.trim() === "") return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

function fmtSignedTL(value: number | null): string {
  if (value == null) return "—";
  if (value > 0) return `+${fmtTL(value)}`;
  return fmtTL(value);
}

function fmtSignedPctPt(value: number | null): string {
  if (value == null) return "—";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${formatMoney(value, 2)} puan`;
}

function renderVerdictBadge(verdict: MachineScenarioComparison["verdict"]) {
  if (verdict === "iyilesiyor") return <Badge tone="green">İyileşiyor</Badge>;
  if (verdict === "kotulesiyor") return <Badge tone="amber">Yük Artıyor / Kötüleşiyor</Badge>;
  if (verdict === "geri_odemiyor") return <Badge tone="red">Geri ödemiyor</Badge>;
  if (verdict === "degismedi") return <Badge tone="neutral">Değişmedi</Badge>;
  return <Badge tone="amber">Eksik dayanak / İnceleme</Badge>;
}

export default async function RoiPage({
  searchParams,
}: {
  searchParams?: Promise<{
    error?: string;
    result?: string;
    evalYear?: string;
    compareMachineId?: string;
    altMonthlyRevenue?: string;
    altMonthlyOperatingCost?: string;
    altAnnualMaintenanceCost?: string;
    altUsefulLifeYears?: string;
    altAnnualFinanceCostTry?: string;
    altUtilizationPct?: string;
  }>;
}) {
  const denied = await requireRouteAccess("/production/roi");
  if (denied) return denied;
  const session = await getRequestUser();
  const canEditMachines = can(session?.role ?? "viewer", "machine_assets", "insert");
  const sp = searchParams ? await searchParams : {};

  const defaultEvalYear = Number(istanbulDateISO().slice(0, 4));
  const evalYearParam = optQueryNum(sp.evalYear);
  const targetEvalYear =
    evalYearParam != null && Number.isInteger(evalYearParam) && evalYearParam >= 2000 && evalYearParam <= 2100
      ? evalYearParam
      : defaultEvalYear;

  const p = getPool();
  const [machines, total, finance, financeDiagnostics, capexSnapshots, priorSnapsRes] =
    await Promise.all([
      loadMachineRoi(p, { evaluationYear: targetEvalYear }),
      loadMachineRoiAggregate(p),
      loadFinanceCostAllocations(p, { evaluationYear: targetEvalYear }),
      loadFinanceAllocationDiagnostics(p, { evaluationYear: targetEvalYear }),
      loadCapexRoiSnapshots(p),
      p
        .query<{
          machine_asset_id: string;
          snapshot_year: number;
          revenue: string | null;
          cost: string | null;
          useful_life_years: number | null;
          discount_rate_pct: string | null;
        }>(
          `select sub.machine_asset_id,
                  sub.snapshot_year,
                  sub.revenue,
                  sub.cost,
                  sub.useful_life_years,
                  sub.discount_rate_pct
             from (
               select ms.machine_asset_id::text as machine_asset_id,
                      ms.snapshot_year,
                      ms.revenue::text as revenue,
                      ms.cost::text as cost,
                      ms.useful_life_years,
                      ms.discount_rate_pct::text as discount_rate_pct,
                      row_number() over (
                        partition by ms.machine_asset_id
                        order by ms.snapshot_year desc nulls last, ms.created_at desc
                      ) as rn
                 from public.machine_roi_snapshots ms
                where ms.machine_asset_id is not null
             ) sub
            where sub.rn = 2`,
        )
        .catch(() => ({ rows: [] })),
    ]);

  const knownNpvValues = capexSnapshots
    .filter((s) => s.npvTry != null && !s.missingFxRate)
    .map((s) => s.npvTry as number);
  const totalNpvTry = knownNpvValues.length > 0 ? sumMoney(knownNpvValues) : null;

  const knownTaxShieldValues = capexSnapshots
    .filter((s) => s.taxShieldAmountTry != null && !s.missingFxRate)
    .map((s) => s.taxShieldAmountTry as number);
  const totalTaxShieldTry = knownTaxShieldValues.length > 0 ? sumMoney(knownTaxShieldValues) : null;

  const knownDeprValues = capexSnapshots
    .filter((s) => s.annualDepreciationTry != null && !s.missingFxRate)
    .map((s) => s.annualDepreciationTry as number);
  const totalDeprTry = knownDeprValues.length > 0 ? sumMoney(knownDeprValues) : null;

  const knownMachineNetValues = machines
    .filter((m) => m.net != null && !m.missing_fx_rate)
    .map((m) => m.net as number);
  const knownMachineNetSumTry =
    knownMachineNetValues.length > 0 ? sumMoney(knownMachineNetValues) : null;

  const needsReviewMachineCount = machines.filter((m) => m.review_status === "needs_review").length;
  const outOfPeriodMachineCount = machines.filter((m) => m.out_of_period).length;
  const unratedForeignLoanCount = financeDiagnostics.filter(
    (d) => d.reasonCode === "missing_fx_rate",
  ).length;
  const classicNetDisplay = total?.net ?? knownMachineNetSumTry;
  const classicNetNote = total?.snapshot_year
    ? `Baz yıl: ${total.snapshot_year}`
    : needsReviewMachineCount > 0 || outOfPeriodMachineCount > 0
      ? `Yıllık net fayda (${needsReviewMachineCount} incelemede${outOfPeriodMachineCount > 0 ? ` · ${outOfPeriodMachineCount} dönem dışı` : ""})`
      : "Toplam yıllık net fayda";

  const priorMap = new Map<
    string,
    {
      snapshotYear: number;
      revenueTry: number | null;
      costTry: number | null;
      usefulLifeYears: number | null;
      discountRatePct: number | null;
    }
  >();
  for (const row of priorSnapsRes.rows) {
    if (row.snapshot_year == null) continue;
    priorMap.set(row.machine_asset_id, {
      snapshotYear: row.snapshot_year,
      revenueTry: row.revenue == null ? null : money(row.revenue),
      costTry: row.cost == null ? null : money(row.cost),
      usefulLifeYears: row.useful_life_years,
      discountRatePct: row.discount_rate_pct == null ? null : Number(row.discount_rate_pct),
    });
  }

  const comparisonRows = buildMachineFinancingComparisonRows({
    machines,
    financeAllocations: finance,
    unallocatedDiagnostics: financeDiagnostics,
    priorSnapshotsByMachineId: priorMap,
  });

  // Optional query-driven what-if comparison on the selected machine (`?compareMachineId=...`)
  const selectedWhatIfMachine = sp.compareMachineId
    ? machines.find((m) => m.id === sp.compareMachineId || m.machine_code === sp.compareMachineId) ?? null
    : null;
  let whatIfComparison: { machineName: string; comparison: MachineScenarioComparison } | null = null;
  if (selectedWhatIfMachine) {
    const baseRow = comparisonRows.find((r) => r.machineId === selectedWhatIfMachine.id) ?? null;
    const altMonthlyRev = optQueryNum(sp.altMonthlyRevenue);
    const altMonthlyOpCost = optQueryNum(sp.altMonthlyOperatingCost);
    const altAnnualMaint = optQueryNum(sp.altAnnualMaintenanceCost);
    const altLifeYears = optQueryNum(sp.altUsefulLifeYears);
    const altFinanceCost = optQueryNum(sp.altAnnualFinanceCostTry);
    const altUtilPct = optQueryNum(sp.altUtilizationPct);

    const baseLifeYears =
      selectedWhatIfMachine.useful_life_months != null && selectedWhatIfMachine.useful_life_months >= 12
        ? Math.min(30, Math.max(1, Math.round(selectedWhatIfMachine.useful_life_months / 12)))
        : null;
    const baseUtilRatio = selectedWhatIfMachine.utilization_rate;
    const nextUtilRatio =
      altUtilPct != null
        ? altUtilPct > 2
          ? Number(decimal(altUtilPct).div(100).round(4).toFixed(4))
          : altUtilPct
        : baseUtilRatio;

    const scaledAnnualRev =
      altMonthlyRev != null
        ? money(decimal(altMonthlyRev).times(12).toString())
        : selectedWhatIfMachine.revenue != null &&
            baseUtilRatio != null &&
            baseUtilRatio > 0 &&
            nextUtilRatio != null &&
            nextUtilRatio !== baseUtilRatio
          ? money(decimal(selectedWhatIfMachine.revenue).times(nextUtilRatio).div(baseUtilRatio).toString())
          : selectedWhatIfMachine.revenue;

    const nextAnnualOpCost =
      altMonthlyOpCost != null || altAnnualMaint != null
        ? (altMonthlyOpCost ?? selectedWhatIfMachine.monthly_operating_cost) != null
          ? money(
              decimal(altMonthlyOpCost ?? selectedWhatIfMachine.monthly_operating_cost ?? 0)
                .times(12)
                .plus(altAnnualMaint ?? selectedWhatIfMachine.annual_maintenance_cost ?? 0)
                .toString(),
            )
          : null
        : selectedWhatIfMachine.cost;

    const baseFinanceTry = baseRow?.allocatedFinancePerMachineTry ?? 0;
    whatIfComparison = {
      machineName: selectedWhatIfMachine.name,
      comparison: compareMachineRoiScenarios(
        {
          label: "Mevcut Makine Durumu",
          purchaseCostTry: selectedWhatIfMachine.purchase_cost,
          annualRevenueTry: selectedWhatIfMachine.revenue,
          annualOperatingCostTry: selectedWhatIfMachine.cost,
          annualFinanceCostTry: baseFinanceTry,
          usefulLifeYears: baseLifeYears,
          utilizationRate: baseUtilRatio,
          missingFxRate: selectedWhatIfMachine.missing_fx_rate,
          missingFinanceFxRate: Boolean(baseRow?.missingFinanceFxRate),
        },
        {
          label: "Simüle Edilen Süre / Gider / Borç Senaryosu",
          purchaseCostTry: selectedWhatIfMachine.purchase_cost,
          annualRevenueTry: scaledAnnualRev,
          annualOperatingCostTry: nextAnnualOpCost,
          annualFinanceCostTry: altFinanceCost != null ? altFinanceCost : baseFinanceTry,
          usefulLifeYears:
            altLifeYears != null && Number.isInteger(altLifeYears) && altLifeYears >= 1
              ? altLifeYears
              : baseLifeYears,
          utilizationRate: nextUtilRatio,
          missingFxRate: selectedWhatIfMachine.missing_fx_rate,
          missingFinanceFxRate: altFinanceCost == null && Boolean(baseRow?.missingFinanceFxRate),
        },
      ),
    };
  }

  return (
    <>
      <PageHeader
        title="Makine Yatırım Fizibilitesi (CAPEX NPV · IRR · 253/257 Vergi Kalkanı)"
        subtitle="TDHP 253/257 doğrusal amortisman, %25 kurumlar vergisi kalkanı, WACC/TLREF bazlı NPV, IRR ve iskontolu geri ödeme analizi"
        meta={
          <span className="text-xs" style={{ color: "var(--warn)" }}>
            {`Analitik CAPEX & ROI modeli · Değerlendirme dönemi: ${targetEvalYear}`}
          </span>
        }
      />

      {sp.error ? (
        <div
          className="mb-3 rounded border p-2 text-xs"
          style={{
            borderColor: "color-mix(in srgb, var(--neg) 40%, var(--line))",
            background: "color-mix(in srgb, var(--neg) 10%, var(--surface-1))",
            color: "var(--neg)",
          }}
        >
          {sp.error}
        </div>
      ) : null}
      {sp.result ? (
        <div
          className="mb-3 rounded border p-2 text-xs"
          style={{
            borderColor: "color-mix(in srgb, var(--pos) 40%, var(--line))",
            background: "color-mix(in srgb, var(--pos) 10%, var(--surface-1))",
            color: "var(--pos)",
          }}
        >
          {sp.result}
        </div>
      ) : null}

      {unratedForeignLoanCount > 0 ? (
        <div
          data-testid="roi-unrated-foreign-loan-warning"
          className="mb-3 rounded border p-2 text-xs"
          style={{
            borderColor: "color-mix(in srgb, var(--warn) 45%, var(--line))",
            background: "color-mix(in srgb, var(--warn) 10%, var(--surface-1))",
            color: "var(--text-1)",
          }}
        >
          <b>Çoklu Döviz Kalkanı (DEC-F04-02):</b>{" "}
          {`${unratedForeignLoanCount} yabancı para birimli kredide güncel TCMB kuru bulunmadığı için finansman maliyeti 1:1 TRY olarak dağıtılmadı; kur eklendiğinde gerçek TRY karşılığıyla tahsis edilir.`}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <KpiCard
          label="Toplam Net Bugünkü Değer (NPV)"
          value={totalNpvTry == null ? "—" : fmtTL(totalNpvTry)}
          tone={totalNpvTry == null ? "neutral" : totalNpvTry >= 0 ? "pos" : "neg"}
          note="WACC / TLREF ile iskontolanmış değer"
        />
        <KpiCard
          label="Yıllık Amortisman (TDHP 253/257)"
          value={totalDeprTry == null ? "—" : fmtTL(totalDeprTry)}
          tone="info"
          note="Alış bedeli / ekonomik ömür"
        />
        <KpiCard
          label="Yıllık %25 Vergi Kalkanı"
          value={totalTaxShieldTry == null ? "—" : fmtTL(totalTaxShieldTry)}
          tone="pos"
          note="Amortisman × %25 kurumlar vergisi"
        />
        <KpiCard
          label="Klasik ROI Vergi Sonrası Net"
          value={fmtTL(classicNetDisplay)}
          tone={(classicNetDisplay ?? 0) < 0 ? "neg" : classicNetDisplay == null ? "neutral" : "pos"}
          note={classicNetNote}
        />
      </div>

      {canEditMachines ? (
        <Panel
          title="CAPEX FİZİBİLİTE SİMÜLATÖRÜ (NPV · IRR · İSKONTOLU GERİ ÖDEME)"
          subtitle="Yeni tezgâh / otomasyon yatırımını TDHP 253/257 amortismanı ve %25 kurumlar vergisi kalkanı ile simüle edip kaydedin"
        >
          <form action={simulateCapexRoiAction} className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-4">
            <input type="hidden" name="backTo" value="/production/roi" />
            <input
              name="machineName"
              required
              placeholder="Tezgâh / Yatırım adı (örn. 5 Eksen CNC İşleme Merkezi)"
              className="rounded border px-2 py-1.5 sm:col-span-2"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="machineCode"
              placeholder="Makine kodu (örn. CNC-05)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="purchaseDate"
              type="date"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="purchaseCostTry"
              type="number"
              step="0.01"
              min="1"
              required
              placeholder="253 Yatırım Bedeli CAPEX (TL)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="usefulLifeYears"
              type="number"
              min="1"
              max="50"
              defaultValue="5"
              required
              placeholder="Ekonomik ömür (Yıl, örn. 5)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="discountRatePct"
              type="number"
              step="0.1"
              min="0"
              max="300"
              defaultValue="35"
              required
              placeholder="WACC / TLREF İskonto % (örn. 35)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="snapshotYear"
              type="number"
              min="2000"
              max="2100"
              defaultValue={targetEvalYear}
              placeholder="Simülasyon Yılı"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="annualRevenueTry"
              type="number"
              step="0.01"
              min="0"
              required
              placeholder="Yıllık Beklenen Brüt Katkı / Gelir (TL)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="annualOperatingCostTry"
              type="number"
              step="0.01"
              min="0"
              required
              placeholder="Yıllık İşletme / Enerji / Bakım Gideri (TL)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <input
              name="notes"
              placeholder="Fizibilite notu (opsiyonel)"
              className="rounded border px-2 py-1.5"
              style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
            />
            <SubmitButton
              pendingLabel="Hesaplanıyor…"
              className="rounded border px-3 py-1.5 font-mono text-xs font-semibold disabled:opacity-60"
              style={{
                borderColor: "var(--line)",
                background: "var(--surface-2)",
                color: "var(--text-1)",
              }}
            >
              NPV / IRR Hesapla ve Kaydet
            </SubmitButton>
          </form>

          <details className="mt-3 rounded border p-2" style={{ borderColor: "var(--line-faint)" }}>
            <summary className="cursor-pointer font-mono text-xs font-semibold" style={{ color: "var(--text-2)" }}>
              + Klasik makine / yıllık ROI kaydı ekle veya güncelle
            </summary>
            <form action={upsertMachineRoiParameterAction} className="mt-2 grid grid-cols-1 gap-2 text-xs sm:grid-cols-4">
              <input type="hidden" name="backTo" value="/production/roi" />
              <input
                name="name"
                required
                placeholder="Makine adı (örn. Awea)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="machineCode"
                placeholder="Makine kodu (örn. FR-01)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="purchaseDate"
                type="date"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="purchaseCost"
                type="number"
                step="0.01"
                min="0"
                placeholder="Alış bedeli (TL)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="monthlyRevenue"
                type="number"
                step="0.01"
                min="0"
                placeholder="Aylık gelir (TL)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="monthlyOperatingCost"
                type="number"
                step="0.01"
                min="0"
                placeholder="Aylık op. maliyeti (TL)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="usefulLifeMonths"
                type="number"
                min="1"
                placeholder="Faydalı ömür (ay)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="snapshotYear"
                type="number"
                min="2000"
                max="2100"
                defaultValue={targetEvalYear}
                placeholder="ROI yılı"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="annualRevenue"
                type="number"
                step="0.01"
                min="0"
                placeholder="Yıllık gelir (TL)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="annualCost"
                type="number"
                step="0.01"
                min="0"
                placeholder="Yıllık maliyet (TL)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <input
                name="notes"
                placeholder="Not (opsiyonel)"
                className="rounded border px-2 py-1"
                style={{ borderColor: "var(--line)", background: "var(--surface-1)", color: "var(--text-1)" }}
              />
              <button
                type="submit"
                className="rounded border px-2 py-1 font-medium"
                style={{
                  borderColor: "var(--line)",
                  background: "var(--surface-2)",
                  color: "var(--text-1)",
                }}
              >
                Makineyi kaydet
              </button>
            </form>
          </details>
        </Panel>
      ) : null}

      <Panel
        title="CAPEX YATIRIM FİZİBİLİTE TABLOSU (253/257 AMORTİSMAN · VERGİ KALKANI · NPV · IRR)"
        subtitle="Makine varlıkları için hesaplanan sermaye bütçelemesi metrikleri"
        right={<Badge tone="neutral">{capexSnapshots.length} analiz</Badge>}
      >
        {capexSnapshots.length === 0 ? (
          <EmptyState>
            Henüz CAPEX fizibilite simülasyonu bulunmuyor. Yukarıdaki simülatörden yatırım bedeli, ekonomik ömür ve WACC/TLREF iskonto oranını girerek NPV ve IRR hesaplayabilirsiniz.
          </EmptyState>
        ) : (
          <TableShell>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr
                  className="border-b font-mono text-[10px] uppercase"
                  style={{ borderColor: "var(--line)", color: "var(--text-3)" }}
                >
                  <th className="py-2 pr-2">Tezgâh / Yatırım</th>
                  <th className="py-2 px-2 text-right">CAPEX (253)</th>
                  <th className="py-2 px-2 text-right">Ömür / WACC</th>
                  <th className="py-2 px-2 text-right">257 Amortisman/Yıl</th>
                  <th className="py-2 px-2 text-right">%25 Vergi Kalkanı</th>
                  <th className="py-2 px-2 text-right">Net Nakit/Yıl</th>
                  <th className="py-2 px-2 text-right">NPV (TL)</th>
                  <th className="py-2 px-2 text-right">IRR (%)</th>
                  <th className="py-2 px-2 text-right">Basit / İsk. Geri Ödeme</th>
                  <th className="py-2 pl-2">Karar</th>
                </tr>
              </thead>
              <tbody>
                {capexSnapshots.map((s) => {
                  const npvPositive = s.npvTry != null && s.npvTry > 0;
                  const capexPeriodCheck = resolveMachineOutOfPeriod({
                    purchaseDate: s.purchaseDate,
                    usefulLifeMonths: s.usefulLifeYears != null ? s.usefulLifeYears * 12 : null,
                    snapshotYear: s.snapshotYear,
                    targetEvaluationYear: targetEvalYear,
                  });
                  const nonPositiveSimpleFlow =
                    !s.missingFxRate &&
                    s.missingFields.length === 0 &&
                    ((s.annualNetBenefitTry != null && s.annualNetBenefitTry <= 0) ||
                      (s.netAfterTaxTry != null && s.netAfterTaxTry <= 0));

                  return (
                    <tr
                      key={s.snapshotId}
                      className="border-b"
                      style={{ borderColor: "var(--line-faint)", color: "var(--text-1)" }}
                    >
                      <td className="py-2 pr-2">
                        <div>
                          <span className="font-semibold">{s.machineName}</span>
                          {s.machineCode ? (
                            <span className="ml-1 font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
                              ({s.machineCode})
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {s.periodBasis === "partial_year" ? (
                            <Badge tone="amber">
                              {`Kısmi yıl (${s.activeMonthsInYear}/12 ay · yıllıklandırılmış)`}
                            </Badge>
                          ) : (
                            <Badge tone="blue">12 ay tam yıl</Badge>
                          )}
                          {capexPeriodCheck.outOfPeriod ? (
                            <Badge tone="amber">
                              {`Dönem dışı${capexPeriodCheck.reason ? ` · ${capexPeriodCheck.reason}` : ""}`}
                            </Badge>
                          ) : null}
                          {s.missingFxRate ? (
                            <Badge tone="red">{`Kur eksik (${s.currency}) · inceleme`}</Badge>
                          ) : s.missingFields.length > 0 ? (
                            <Badge tone="amber">{`Eksik veri (${s.missingFields.join(", ")})`}</Badge>
                          ) : nonPositiveSimpleFlow ? (
                            <Badge tone="red">Geri ödemiyor (net ≤ 0)</Badge>
                          ) : null}
                          {s.simpleRoiPct != null ? (
                            <span className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
                              {`Yalın ROI %${formatMoney(s.simpleRoiPct, 2)}${
                                s.simplePaybackYears != null
                                  ? ` · ${formatMoney(s.simplePaybackYears, 2)} yıl`
                                  : nonPositiveSimpleFlow
                                    ? " · Geri ödemiyor"
                                    : ""
                              }`}
                            </span>
                          ) : null}
                        </div>
                        {s.periodBasis === "partial_year" && s.partialYearNetTry != null ? (
                          <div className="mt-0.5 font-mono text-[10px]" style={{ color: "var(--text-3)" }}>
                            {`Dönem içi (${s.activeMonthsInYear} ay) tahmini net: ${fmtTL(s.partialYearNetTry)}`}
                          </div>
                        ) : null}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {fmtTL(s.purchaseCostTry)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {s.usefulLifeYears != null ? `${s.usefulLifeYears} yıl` : "—"}
                        {s.discountRatePct != null ? ` · %${formatMoney(s.discountRatePct, 1)}` : ""}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {fmtTL(s.annualDepreciationTry)}
                      </td>
                      <td
                        className="py-2 px-2 text-right font-mono tabular-nums"
                        style={{ color: "var(--pos)" }}
                      >
                        {fmtTL(s.taxShieldAmountTry)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {fmtTL(s.netAfterTaxTry)}
                      </td>
                      <td
                        className="py-2 px-2 text-right font-mono font-semibold tabular-nums"
                        style={{
                          color:
                            s.npvTry == null
                              ? "var(--text-3)"
                              : npvPositive
                                ? "var(--pos)"
                                : "var(--neg)",
                        }}
                      >
                        {fmtTL(s.npvTry)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {s.irrPct == null ? "—" : `%${formatMoney(s.irrPct, 2)}`}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {s.paybackMonths != null
                          ? `${formatMoney(s.paybackMonths, 1)} ay`
                          : nonPositiveSimpleFlow
                            ? "Geri ödemiyor"
                            : "—"}
                        {" / "}
                        {s.discountedPaybackMonths != null
                          ? `${formatMoney(s.discountedPaybackMonths, 1)} ay`
                          : s.npvTry == null
                            ? "—"
                            : nonPositiveSimpleFlow
                              ? "Geri ödemiyor"
                              : "Ömür aşımı"}
                      </td>
                      <td className="py-2 pl-2">
                        {s.reviewStatus === "needs_review" ||
                        capexPeriodCheck.intrinsicPeriodError ||
                        s.npvTry == null ? (
                          <Badge tone="amber">
                            {s.reviewStatus === "needs_review" || capexPeriodCheck.intrinsicPeriodError
                              ? "İnceleme Gerekli"
                              : s.confidence}
                          </Badge>
                        ) : npvPositive ? (
                          <Badge tone="green">Yatırım Uygun</Badge>
                        ) : (
                          <Badge tone="red">NPV Negatif</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      <Panel
        title="MAKİNE SÜRE · BAKIM · BORÇ VE FİNANSMAN TAHSİSİ KARŞILAŞTIRMASI"
        subtitle="Aynı makinenin özsermaye (borçsuz) yalın ROI ve geri ödeme süresi ile finansman yükü / dönem değişimi sonrası karşılaştırması"
        right={<Badge tone="neutral">{comparisonRows.length} makine</Badge>}
      >
        {whatIfComparison ? (
          <div
            data-testid="roi-whatif-comparison-banner"
            className="mb-3 rounded border p-2 text-xs"
            style={{ borderColor: "var(--line)", background: "var(--surface-2)" }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <b>{`Seçili Makine Senaryo Karşılaştırması: ${whatIfComparison.machineName}`}</b>
              {renderVerdictBadge(whatIfComparison.comparison.verdict)}
            </div>
            <div className="mt-1 grid grid-cols-2 gap-2 font-mono sm:grid-cols-4">
              <span>
                {`Baz Net → Yeni Net: ${fmtTL(whatIfComparison.comparison.baseline.leveredNetBenefitTry)} → ${fmtTL(whatIfComparison.comparison.candidate.leveredNetBenefitTry)} (${fmtSignedTL(whatIfComparison.comparison.netBenefitDeltaTry)})`}
              </span>
              <span>
                {`Yalın ROI: ${
                  whatIfComparison.comparison.baseline.leveredSimpleRoiPct != null
                    ? `%${formatMoney(whatIfComparison.comparison.baseline.leveredSimpleRoiPct, 2)}`
                    : "—"
                } → ${
                  whatIfComparison.comparison.candidate.leveredSimpleRoiPct != null
                    ? `%${formatMoney(whatIfComparison.comparison.candidate.leveredSimpleRoiPct, 2)}`
                    : "—"
                } (${fmtSignedPctPt(whatIfComparison.comparison.simpleRoiPctDelta)})`}
              </span>
              <span>
                {`Geri Ödeme: ${
                  whatIfComparison.comparison.baseline.leveredPaybackYears != null
                    ? `${formatMoney(whatIfComparison.comparison.baseline.leveredPaybackYears, 2)} yıl`
                    : "—"
                } → ${
                  whatIfComparison.comparison.candidate.leveredPaybackYears != null
                    ? `${formatMoney(whatIfComparison.comparison.candidate.leveredPaybackYears, 2)} yıl`
                    : whatIfComparison.comparison.candidate.paybackStatus === "does_not_pay_back"
                      ? "Geri ödemiyor"
                      : "—"
                }`}
              </span>
              <span>
                {`257 Amortisman / Kalkan Δ: ${fmtSignedTL(whatIfComparison.comparison.depreciationDeltaTry)} / ${fmtSignedTL(whatIfComparison.comparison.taxShieldDeltaTry)}`}
              </span>
            </div>
          </div>
        ) : null}

        {comparisonRows.length === 0 ? (
          <EmptyState>Karşılaştırılacak makine kaydı bulunmuyor.</EmptyState>
        ) : (
          <TableShell>
            <table data-testid="roi-machine-comparison-table" className="w-full border-collapse text-left text-xs">
              <thead>
                <tr
                  className="border-b font-mono text-[10px] uppercase"
                  style={{ borderColor: "var(--line)", color: "var(--text-3)" }}
                >
                  <th className="py-2 pr-2">Makine & Dönem Dayanağı</th>
                  <th className="py-2 px-2 text-right">Borçsuz Net / ROI</th>
                  <th className="py-2 px-2 text-right">Borçsuz Geri Ödeme</th>
                  <th className="py-2 px-2 text-right">Tahsisli Finansman/Makine</th>
                  <th className="py-2 px-2 text-right">Finansman Sonrası Net / ROI</th>
                  <th className="py-2 px-2 text-right">Finansman Sonrası Geri Ödeme</th>
                  <th className="py-2 pl-2">Etki / Önceki Dönem Δ</th>
                </tr>
              </thead>
              <tbody>
                {comparisonRows.map((row) => {
                  const base = row.debtComparison.baseline;
                  const lev = row.debtComparison.candidate;
                  return (
                    <tr
                      key={row.machineId}
                      className="border-b"
                      style={{ borderColor: "var(--line-faint)", color: "var(--text-1)" }}
                    >
                      <td className="py-2 pr-2">
                        <div>
                          <span className="font-semibold">{row.machineName}</span>
                          {row.machineCode ? (
                            <span className="ml-1 font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
                              ({row.machineCode})
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {row.periodBasis === "partial_year" ? (
                            <Badge tone="amber">{`Kısmi yıl (${row.activeMonthsInYear}/12 ay)`}</Badge>
                          ) : (
                            <Badge tone="blue">12 ay tam yıl</Badge>
                          )}
                          {row.outOfPeriod ? (
                            <Badge tone="amber">
                              {`Dönem dışı${row.outOfPeriodReason ? ` · ${row.outOfPeriodReason}` : ""}`}
                            </Badge>
                          ) : null}
                          {row.missingFxRate ? (
                            <Badge tone="red">{`Kur eksik (${row.currency})`}</Badge>
                          ) : row.missingFields.length > 0 ? (
                            <Badge tone="amber">{`Eksik veri (${row.missingFields.join(", ")})`}</Badge>
                          ) : null}
                        </div>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        <div>{fmtTL(base.unleveredNetBenefitTry)}</div>
                        <div className="text-[11px]" style={{ color: "var(--text-2)" }}>
                          {base.unleveredSimpleRoiPct != null
                            ? `%${formatMoney(base.unleveredSimpleRoiPct, 2)}`
                            : "—"}
                        </div>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {base.unleveredPaybackYears != null
                          ? `${formatMoney(base.unleveredPaybackYears, 2)} yıl`
                          : base.paybackStatus === "does_not_pay_back"
                            ? "Geri ödemiyor"
                            : "—"}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {row.missingFinanceFxRate ? (
                          <Badge tone="red">Finansman kuru eksik</Badge>
                        ) : (
                          <>
                            <div>{fmtTL(row.allocatedFinancePerMachineTry)}</div>
                            {row.financeRatePerMinTry != null ? (
                              <div className="text-[10px]" style={{ color: "var(--text-3)" }}>
                                {`${formatMoney(row.financeRatePerMinTry, 2)} TL/dk`}
                              </div>
                            ) : null}
                          </>
                        )}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        <div>{fmtTL(lev.leveredNetBenefitTry)}</div>
                        <div className="text-[11px]" style={{ color: "var(--text-2)" }}>
                          {lev.leveredSimpleRoiPct != null
                            ? `%${formatMoney(lev.leveredSimpleRoiPct, 2)}`
                            : "—"}
                        </div>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums">
                        {lev.leveredPaybackYears != null
                          ? `${formatMoney(lev.leveredPaybackYears, 2)} yıl`
                          : lev.paybackStatus === "does_not_pay_back"
                            ? "Geri ödemiyor"
                            : "—"}
                      </td>
                      <td className="py-2 pl-2">
                        <div className="flex flex-wrap items-center gap-1">
                          {renderVerdictBadge(row.debtComparison.verdict)}
                          {row.debtComparison.simpleRoiPctDelta != null &&
                          row.debtComparison.simpleRoiPctDelta !== 0 ? (
                            <span className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
                              {fmtSignedPctPt(row.debtComparison.simpleRoiPctDelta)}
                            </span>
                          ) : null}
                        </div>
                        {row.priorYearComparison && row.priorSnapshotYear != null ? (
                          <div className="mt-1 font-mono text-[10px]" style={{ color: "var(--text-3)" }}>
                            {`${row.priorSnapshotYear} → ${row.snapshotYear}: ΔNet ${fmtSignedTL(
                              row.priorYearComparison.netBenefitDeltaTry,
                            )} · ΔROI ${fmtSignedPctPt(row.priorYearComparison.simpleRoiPctDelta)}`}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      <Panel title="Klasik Makine ROI Özeti">
        {machines.length === 0 ? (
          <p className="py-2 text-sm" style={{ color: "var(--text-3)" }}>
            Kayıtlı makine yok.
          </p>
        ) : (
          machines.map((m, i) => {
            const nonPositiveNet =
              !m.missing_fx_rate &&
              m.missing_fields.length === 0 &&
              m.operating_net != null &&
              m.operating_net <= 0;
            return (
              <div
                key={`${m.name}-${i}`}
                className="border-b py-2 text-sm"
                style={{ borderColor: "var(--line-faint)" }}
              >
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                  <b>{m.name}</b>
                  <span>Alım {fmtTL(m.purchase_cost)}</span>
                  <span>Gelir {fmtTL(m.revenue)}</span>
                  <span>Maliyet {fmtTL(m.cost)}</span>
                  <span style={{ color: (m.net ?? 0) < 0 ? "var(--neg)" : "var(--pos)" }}>
                    Net {fmtTL(m.net)}
                  </span>
                  <span className="font-mono text-xs" style={{ color: "var(--text-2)" }}>
                    {m.simple_roi_pct != null
                      ? `ROI %${formatMoney(m.simple_roi_pct, 2)}${
                          m.payback_years != null
                            ? ` · ${formatMoney(m.payback_years, 2)} yıl`
                            : nonPositiveNet
                              ? " · Geri ödemiyor"
                              : ""
                        }`
                      : "ROI —"}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
                  {m.period_basis === "partial_year" ? (
                    <Badge tone="amber">
                      {`Kısmi yıl (${m.active_months_in_year}/12 ay · yıllıklandırılmış)`}
                    </Badge>
                  ) : (
                    <Badge tone="blue">12 ay tam yıl</Badge>
                  )}
                  {m.out_of_period ? (
                    <Badge tone="amber">
                      {`Dönem dışı${m.out_of_period_reason ? ` · ${m.out_of_period_reason}` : ""}`}
                    </Badge>
                  ) : null}
                  {m.missing_fx_rate ? (
                    <Badge tone="red">{`TCMB ${m.currency} kuru eksik · inceleme gerekli`}</Badge>
                  ) : m.missing_fields.length > 0 ? (
                    <Badge tone="amber">{`Eksik veri (${m.missing_fields.join(", ")}) · inceleme gerekli`}</Badge>
                  ) : nonPositiveNet ? (
                    <Badge tone="red">Geri ödemiyor (net ≤ 0)</Badge>
                  ) : m.review_status === "needs_review" ? (
                    <Badge tone="amber">İnceleme gerekli</Badge>
                  ) : null}
                  {m.period_basis === "partial_year" && m.partial_year_net_try != null ? (
                    <span className="font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
                      {`Dönem içi (${m.active_months_in_year} ay) net: ${fmtTL(m.partial_year_net_try)}`}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </Panel>

      <Panel title="Finansman tahsisi">
        {finance.length === 0 && financeDiagnostics.length === 0 ? (
          <p className="py-2 text-sm" style={{ color: "var(--text-3)" }}>
            Finansman tahsis kaydı yok.
          </p>
        ) : (
          <>
            {finance.map((r, i) => (
              <div
                key={`${r.loan_name}-${r.operation_type}-${i}`}
                className="border-b py-2 text-sm"
                style={{ borderColor: "var(--line-faint)" }}
              >
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  <div>
                    <b>{r.loan_name}</b>
                    {r.loan_currency !== "TRY" ? (
                      <span className="ml-1 font-mono text-xs" style={{ color: "var(--text-3)" }}>
                        ({r.loan_currency})
                      </span>
                    ) : null}
                  </div>
                  <span>{r.operation_type}</span>
                  <span className="font-mono tabular-nums">{fmtTL(r.allocated_finance_cost)}</span>
                  <span className="font-mono tabular-nums">
                    {r.finance_cost_per_minute == null
                      ? "—"
                      : `${formatMoney(r.finance_cost_per_minute, 2)} TL/dk`}
                  </span>
                  <span className="font-mono text-xs tabular-nums" style={{ color: "var(--text-2)" }}>
                    {r.finance_cost_per_machine == null
                      ? "Makine payı —"
                      : `${fmtTL(r.finance_cost_per_machine)} / makine`}
                  </span>
                </div>
                {r.loan_currency !== "TRY" || r.out_of_period || r.missing_fx_rate ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
                    {r.missing_fx_rate ? (
                      <Badge tone="red">{`TCMB ${r.loan_currency} kuru eksik · 1:1 tahsis engellendi`}</Badge>
                    ) : r.loan_currency !== "TRY" ? (
                      <Badge tone="blue">
                        {`${r.loan_currency} → TRY TCMB kuruyla çevrildi`}
                      </Badge>
                    ) : null}
                    {r.out_of_period ? (
                      <Badge tone="amber">
                        {`Dönem dışı${r.out_of_period_reason ? ` · ${r.out_of_period_reason}` : ""}`}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}

            {financeDiagnostics
              .filter((d) => d.reasonCode !== "not_allocated_yet")
              .map((d) => (
                <div
                  key={`diag-${d.loanId}`}
                  className="flex flex-wrap items-center justify-between gap-2 border-b py-2 text-xs"
                  style={{ borderColor: "var(--line-faint)" }}
                >
                  <div>
                    <b>{d.loanName}</b>
                    <span className="ml-1 font-mono" style={{ color: "var(--text-3)" }}>
                      ({d.currency})
                    </span>
                  </div>
                  <Badge
                    tone={
                      d.reasonCode === "missing_fx_rate"
                        ? "red"
                        : d.reasonCode === "out_of_period"
                          ? "amber"
                          : "neutral"
                    }
                  >
                    {d.reasonLabel}
                  </Badge>
                </div>
              ))}
          </>
        )}
      </Panel>
    </>
  );
}
