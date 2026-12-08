import type React from "react";
import Link from "@/components/ui/app-link";
import { AnalyticsChart } from "@/components/charts/analytics-chart";
import { Badge } from "@/components/ui/badge";
import { fmtTL, Panel } from "@/components/ui/panel";
import { PageHeader, TableShell } from "@/components/ui/shell";
import { incomeExpenseModel } from "@/lib/analytics/models";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { loadHybridCashMonths } from "@/lib/cashflow/live-hybrid";
import { getPool } from "@/lib/db";
import { decimal, round2, sumMoney } from "@/lib/money";
import { loadDebtOverlay } from "@/lib/reports/engine";
import { istanbulDateISO } from "@/lib/reports/rules";

export const dynamic = "force-dynamic";

export default async function MonthlyCashflow(): Promise<React.JSX.Element>;
export default async function MonthlyCashflow(props: {
  searchParams?: Promise<{ month?: string }>;
}): Promise<React.JSX.Element>;
export default async function MonthlyCashflow({
  searchParams,
}: {
  searchParams?: Promise<{ month?: string }>;
} = {}) {
  const denied = await requireRouteAccess("/cashflow/monthly");
  if (denied) return denied;
  const sp = searchParams ? await searchParams : {};
  const requestedMonth = sp.month && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : null;
  const pool = getPool();
  const today = istanbulDateISO();
  const [
    { months, sourceMode, hasUnknownOpeningBalances, unknownOpeningCount, foreignAccountCount, foreignCurrencies },
    debt,
  ] = await Promise.all([
    loadHybridCashMonths(pool, today),
    loadDebtOverlay(pool),
  ]);
  const debtOf = new Map(debt.map((row) => [row.monthStart, row]));
  const visibleMonths = requestedMonth ? months.filter((m) => m.ym === requestedMonth) : months;

  const knownIncomes = visibleMonths.map((m) => m.income).filter((v): v is number => v != null);
  const knownExpenses = visibleMonths.map((m) => m.expense).filter((v): v is number => v != null);
  const knownNetMoves = visibleMonths
    .map((m) => (m.income != null && m.expense != null ? round2(decimal(m.income).minus(m.expense)) : null))
    .filter((v): v is number => v != null);
  const knownOperatingNets = visibleMonths.map((m) => m.tms7.operatingNet);
  const knownDebts = visibleMonths
    .map((m) => debtOf.get(m.monthStart)?.debtOutflow ?? null)
    .filter((v): v is number => v != null);
  const totalIncome = knownIncomes.length > 0 ? sumMoney(knownIncomes) : null;
  const totalExpense = knownExpenses.length > 0 ? sumMoney(knownExpenses) : null;
  const totalNetMove = knownNetMoves.length > 0 ? sumMoney(knownNetMoves) : null;
  const totalOperatingNet = visibleMonths.length > 0 ? sumMoney(knownOperatingNets) : null;
  const totalDebtService = knownDebts.length > 0 ? sumMoney(knownDebts) : null;
  const firstOpening = visibleMonths[0]?.opening ?? null;
  const lastClosing =
    [...visibleMonths].reverse().find((m) => m.closing != null)?.closing ?? null;
  const nullMonthCount = visibleMonths.filter((m) => m.income == null || m.expense == null || m.closing == null).length;

  return (
    <>
      <PageHeader
        title="Aylık nakit akışı"
        subtitle="Gelir, gider, devir, kapanış, TMS 7 faaliyet ayrımı ve borç servisi ay bazında (önbelleksiz canlı okuma)."
        meta={
          <span className="flex flex-wrap items-center gap-1.5">
            <Badge tone="blue">
              {sourceMode === "hybrid" ? "Hibrit" : sourceMode === "imported" ? "Excel" : "Canlı TMS 7"}
            </Badge>
            <Badge tone="neutral" dot>
              {months.length} ay
            </Badge>
            {hasUnknownOpeningBalances && (
              <Badge tone="amber">FIN-03: {unknownOpeningCount} açılış eksik</Badge>
            )}
            {foreignAccountCount > 0 && (
              <Badge tone="neutral">
                G06: {foreignCurrencies.join("/")} döviz hesapları ayrı izlenir
              </Badge>
            )}
          </span>
        }
        action={
          <Link href="/cashflow/close" className="button-ghost px-3 py-2">
            Dönem kapanışı →
          </Link>
        }
      />
      {hasUnknownOpeningBalances && (
        <div
          role="status"
          className="rounded border border-warn/50 bg-surface-2 px-3 py-2 text-xs text-warn"
        >
          FIN-03 Açılış Bakiyesi Kilidi: {unknownOpeningCount} aktif TRY kasa/banka hesabının açılış bakiyesi
          tanımsız (`NULL`) olduğundan aylık devir ve kapanış bakiyeleri sahte `0,00 ₺` olarak uydurulmaz.{" "}
          <Link href="/finance/bank" className="underline underline-offset-2">
            Banka &amp; Kasa kurulumundan tamamlayın →
          </Link>
        </div>
      )}
      <AnalyticsChart model={incomeExpenseModel(months, today)} kind="bar" defaultPeriod="12m" />
      {requestedMonth && (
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
          <span>
            <b>Aktif grafik filtresi:</b> Dönem <span className="font-mono font-semibold">{requestedMonth}</span> ({visibleMonths.length} satır gösteriliyor)
          </span>
          <Link href="/cashflow/monthly" className="font-semibold underline underline-offset-2" style={{ color: "var(--info)" }}>
            Tümünü göster ({months.length} ay)
          </Link>
        </div>
      )}
      <Panel title="AYLIK DETAY (CANLI BANKA + LİKİDİTE TAHMİNİ + EXCEL)">
        <TableShell>
          <table className="w-full min-w-220 text-sm" data-testid="drilldown-filtered-table">
            <thead>
              <tr>
                <th>Ay</th>
                <th>Kaynak</th>
                <th>Durum</th>
                <th className="text-right">Devir</th>
                <th className="text-right">Gelir</th>
                <th className="text-right">Gider</th>
                <th className="text-right">Net hareket</th>
                <th className="text-right">İşletme Net</th>
                <th className="text-right">Kapanış</th>
                <th className="text-right">Borç servisi</th>
              </tr>
            </thead>
            <tbody>
              {visibleMonths.map((month) => {
                const debtRow = debtOf.get(month.monthStart);
                const netMove =
                  month.income != null && month.expense != null
                    ? round2(decimal(month.income).minus(month.expense))
                    : null;
                return (
                  <tr key={month.ym}>
                    <td>
                      <Link href={`/cashflow/${month.ym}`} className="font-mono underline underline-offset-2">
                        {month.ym}
                      </Link>
                    </td>
                    <td>
                      <Badge
                        tone={
                          month.sourceKind === "live"
                            ? "green"
                            : month.sourceKind === "hybrid"
                              ? "blue"
                              : "neutral"
                        }
                      >
                        {month.sourceKind === "live"
                          ? "Canlı"
                          : month.sourceKind === "hybrid"
                            ? "Hibrit"
                            : "Excel"}
                      </Badge>
                    </td>
                    <td>
                      {month.status === "locked" ? (
                        <Badge tone="green">Kilitli</Badge>
                      ) : (
                        <Badge tone="neutral">{month.status}</Badge>
                      )}
                    </td>
                    <td className="tnum text-right">{fmtTL(month.opening)}</td>
                    <td className="tnum text-right">{fmtTL(month.income)}</td>
                    <td className="tnum text-right">{fmtTL(month.expense)}</td>
                    <td className={`tnum text-right ${netMove != null && netMove < 0 ? "text-neg" : ""}`}>
                      {fmtTL(netMove)}
                    </td>
                    <td
                      className={`tnum text-right ${
                        month.tms7.operatingNet < 0 ? "text-neg" : "text-tone-2"
                      }`}
                    >
                      {fmtTL(month.tms7.operatingNet)}
                    </td>
                    <td className={`tnum text-right ${month.closing != null && month.closing < 0 ? "text-neg" : ""}`}>
                      {fmtTL(month.closing)}
                    </td>
                    <td className="tnum text-right">{fmtTL(debtRow?.debtOutflow ?? null)}</td>
                  </tr>
                );
              })}
            </tbody>
            {visibleMonths.length > 0 && (
              <tfoot data-testid="drilldown-filtered-total">
                <tr className="border-t font-semibold" style={{ borderColor: "var(--line-strong)" }}>
                  <th scope="row" colSpan={3} className="py-2 text-left">
                    {requestedMonth ? `Filtreli Dönem Özeti (${requestedMonth})` : `Dönem Toplamı (${visibleMonths.length} ay)`}
                    {nullMonthCount > 0 ? ` · ${nullMonthCount} eksik (NULL) sıfır sayılmadı` : ""}
                  </th>
                  <td className="tnum text-right">{fmtTL(firstOpening)}</td>
                  <td className="tnum text-right text-pos">{fmtTL(totalIncome)}</td>
                  <td className="tnum text-right text-neg">{fmtTL(totalExpense)}</td>
                  <td className={`tnum text-right ${totalNetMove != null && totalNetMove < 0 ? "text-neg" : ""}`}>
                    {fmtTL(totalNetMove)}
                  </td>
                  <td className={`tnum text-right ${totalOperatingNet != null && totalOperatingNet < 0 ? "text-neg" : ""}`}>
                    {fmtTL(totalOperatingNet)}
                  </td>
                  <td className={`tnum text-right ${lastClosing != null && lastClosing < 0 ? "text-neg" : ""}`}>
                    {fmtTL(lastClosing)}
                  </td>
                  <td className="tnum text-right">{fmtTL(totalDebtService)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </TableShell>
      </Panel>
    </>
  );
}
