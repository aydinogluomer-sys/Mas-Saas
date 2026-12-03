import Link from "@/components/ui/app-link";
import { Badge } from "@/components/ui/badge";
import { fmtTL, Num, Panel } from "@/components/ui/panel";
import { EmptyState, PageHeader } from "@/components/ui/shell";
import { getRequestUser } from "@/lib/auth";
import { ROLE_LABEL, can, canSeeRoute } from "@/lib/authz/matrix";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import { formatMoney } from "@/lib/money-format";
import {
  isValidOptimizationUuid,
  loadOptimizationDataQuality,
  loadOptimizationRuns,
  loadRecommendations,
  type LoadedRecommendation,
  type OptimizationDataQuality,
} from "@/lib/optimization/engine";
import {
  MAX_OPTIMIZATION_CANDIDATES,
  MAX_OPTIMIZATION_HORIZON_DAYS,
  RULE_LABEL,
  type RuleCode,
} from "@/lib/optimization/rules";
import { istanbulDateISO } from "@/lib/reports/rules";
import { estimateOptimizationCandidates } from "@/lib/scenarios/engine";
import {
  executeOptimizationPlanAction,
  requestOptimizationApprovalAction,
  runLiquidityOptimizationAction,
  runOptimizationCandidateAction,
} from "../actions";

export const dynamic = "force-dynamic";

const OBJECTIVE_LABEL_TR: Record<string, string> = {
  max_liquidity_buffer: "Maksimum likidite tamponu",
  min_financing_cost: "Minimum finansman maliyeti",
  min_late_payment: "Minimum gecikmeli ödeme",
};

const OBJECTIVE_RULE_DESC_TR: Record<string, string> = {
  max_liquidity_buffer:
    "Esnek ödemeleri en büyükten küçüğe erteleyip en yüksek kasa tamponunu kurar; kalan açık için en düşük faizli kredi limitini çeker.",
  min_financing_cost:
    "Sıfır faizli esnek tedarikçi ertelemelerini en küçük tutardan başlayarak minimum hacimde uygular; yalnız kalan açık için kredi limiti kullanır.",
  min_late_payment:
    "Önce kullanılabilir rotatif kredi limitlerini en ucuzdan başlayarak çeker; tedarikçi ödemelerini yalnız limit yetmediğinde erteler.",
};

const ACTION_KIND_LABEL_TR: Record<string, string> = {
  defer_payment: "Ödeme erteleme önerisi",
  advance_payment: "Erken ödeme önerisi",
  draw_facility: "Rotatif kredi limiti çekimi",
  repay_facility: "Fazla nakit ile kredi geri ödemesi",
  hold_buffer: "Tampon / sert vade uyarısı",
};

const APPROVAL_STATUS_LABEL_TR: Record<string, string> = {
  pending: "4-Göz Onay Bekliyor",
  reworked: "Revizyon İstendi",
  approved: "4-Göz Onaylı",
  rejected: "Reddedildi",
};

export default async function OptimizationPage({
  searchParams,
}: {
  searchParams: Promise<{ runId?: string; executed?: string; invalidRunId?: string }>;
}) {
  const denied = await requireRouteAccess("/scenarios/optimization");
  if (denied) return denied;

  const [session, sp] = await Promise.all([getRequestUser(), searchParams]);
  const role = session?.role ?? null;
  const canRunOptimizer = role ? can(role, "optimization_runs", "insert") : false;
  const canRequestApproval = role ? can(role, "approvals", "insert") : false;
  const canExecutePlan =
    role != null &&
    can(role, "optimization_runs", "update") &&
    can(role, "payment_instances", "update");
  const canRunCandidate = role ? can(role, "scenario_runs", "insert") : false;
  const canOpenApprovalsQueue = role ? canSeeRoute(role, "/data/approvals") : false;

  const todayISO = istanbulDateISO();
  const rawRunId = (sp.runId ?? "").trim();
  const hasInvalidRunId =
    sp.invalidRunId === "1" || (rawRunId !== "" && !isValidOptimizationUuid(rawRunId));

  let rows: Awaited<ReturnType<typeof estimateOptimizationCandidates>> = [];
  let solverRuns: Awaited<ReturnType<typeof loadOptimizationRuns>> = [];
  let liveDataQuality: OptimizationDataQuality | null = null;
  let activeRecs: LoadedRecommendation[] = [];
  let dbErrorMessage: string | null = null;

  // FND-08: a malformed `?runId=` never reaches SQL. The list/quality reads below carry no
  // user-supplied identifier; recommendations are loaded only for a validated UUID. Read
  // failures surface in `optimization-db-error-banner` instead of being swallowed.
  const pool = getPool();
  try {
    const [loadedCandidates, loadedRuns, loadedQuality] = await Promise.all([
      estimateOptimizationCandidates(pool),
      loadOptimizationRuns(pool, 20),
      loadOptimizationDataQuality(pool, {
        anchorDate: todayISO,
        horizonDays: 91,
        currency: "TRY",
      }),
    ]);
    rows = loadedCandidates;
    solverRuns = loadedRuns;
    liveDataQuality = loadedQuality;

    const resolvedRunId = hasInvalidRunId
      ? null
      : rawRunId !== ""
        ? rawRunId
        : solverRuns[0]?.runId ?? null;
    if (resolvedRunId && isValidOptimizationUuid(resolvedRunId)) {
      activeRecs = await loadRecommendations(pool, resolvedRunId);
    }
  } catch (err) {
    dbErrorMessage =
      err instanceof Error && err.message.trim()
        ? err.message
        : "Optimizasyon verileri yüklenirken veritabanı hatası oluştu.";
  }

  const activeRunId = hasInvalidRunId
    ? null
    : rawRunId !== ""
      ? rawRunId
      : solverRuns[0]?.runId ?? null;
  const activeRun = activeRunId
    ? solverRuns.find((r) => r.runId === activeRunId) ?? null
    : null;
  const requestedRunNotFound =
    !hasInvalidRunId && rawRunId !== "" && !dbErrorMessage && activeRun === null;

  const effectiveQuality = activeRun?.constraints?.dataQuality ?? liveDataQuality;
  const hasQualityAlerts =
    effectiveQuality != null &&
    (effectiveQuality.unknownOpeningAccountCount > 0 ||
      effectiveQuality.missingAmountCount > 0 ||
      effectiveQuality.excludedForeignObligationCount > 0 ||
      effectiveQuality.missingFxCurrencies.length > 0);

  const isRunHalted =
    activeRun?.resultDigest === "halted:unknown_opening_balance" ||
    activeRun?.constraints?.status === "halted_missing_data";
  const isRunInfeasible =
    activeRun?.constraints?.status === "infeasible" ||
    activeRecs.some((r) => r.rationaleCodes.includes("limit_yetersiz"));

  return (
    <>
      <PageHeader
        title="Likidite Optimizasyonu & Senaryo Adayları"
        subtitle="Deterministik nakit tabanı çözücüsü (Faz 29/46/F5.5) ve makro senaryo adayları; üretilen öneriler taslak simülasyondur, canlı finansal defteri doğrudan değiştirmez."
      />

      {/* Öneri (Simülasyon) vs Onaylı Finansal Kayıt yönetişim ayrımı şeridi */}
      <div
        data-testid="optimization-proposal-vs-approved-banner"
        className="mb-3 grid grid-cols-1 gap-2 rounded border border-line bg-surface-2 px-3 py-2.5 text-xs md:grid-cols-3"
      >
        <div>
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-tone-1">
            <Badge tone="amber">1 · Simülasyon Önerisi</Badge>
            <span>optimization_recommendations</span>
          </div>
          <p className="mt-1 text-tone-3">
            Çözücü çalıştığında yalnız öneri tablosuna yazar; ödeme, fatura, banka veya yönetim defterinde <b>0 mutasyon</b> yapar.
          </p>
        </div>
        <div>
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-tone-1">
            <Badge tone="blue">2 · 4-Göz Onay Kuyruğu</Badge>
            <span>approvals</span>
          </div>
          <p className="mt-1 text-tone-3">
            Seçilen öneri paketi bağımsız onaycı (<span className="font-mono">maker ≠ checker</span>) kararına sunulur; onaysız plan icra edilemez.
          </p>
        </div>
        <div>
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-tone-1">
            <Badge tone="green">3 · Onaylı Finansal Kayıt</Badge>
            <span>payment_runs · payment_instances</span>
          </div>
          <p className="mt-1 text-tone-3">
            Yalnız onaylı ve açık dönemdeki plan icra edildiğinde vade revizyonu ve taslak ödeme paketi üretilir.
          </p>
        </div>
      </div>

      {!canRunOptimizer && role ? (
        <div
          data-testid="optimization-readonly-role-notice"
          role="status"
          className="mb-3 rounded border border-line bg-surface-2 px-3 py-2 text-xs text-tone-2"
        >
          Aktif rolünüz (<b>{ROLE_LABEL[role]}</b>) bu ekranda <b>salt-okunur</b> yetkiye sahiptir; yeni optimizasyon/senaryo çalıştırma ve icra formları gizlenmiştir.
          {canOpenApprovalsQueue ? (
            <>
              {" "}Bekleyen optimizasyon onay taleplerini{" "}
              <Link href="/data/approvals" className="font-mono text-accent underline">
                Onay Kuyruğu (/data/approvals)
              </Link>{" "}
              üzerinden karara bağlayabilirsiniz.
            </>
          ) : null}
        </div>
      ) : null}

      {hasInvalidRunId ? (
        <div
          data-testid="optimization-invalid-uuid-banner"
          role="alert"
          className="mb-3 rounded border border-neg/50 bg-neg/10 px-3 py-2 text-xs text-neg"
        >
          Geçersiz optimizasyon çalışması kimliği (<span className="font-mono">{rawRunId || "boş"}</span>): RFC-4122 UUID doğrulaması geçmediği için sorgu veritabanına gönderilmedi.
        </div>
      ) : null}

      {requestedRunNotFound ? (
        <div
          data-testid="optimization-run-not-found-banner"
          role="alert"
          className="mb-3 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-tone-1"
        >
          İstenen optimizasyon çalışması (<span className="font-mono">{rawRunId}</span>) bulunamadı veya aktif şirket kapsamında görünmüyor.
        </div>
      ) : null}

      {dbErrorMessage ? (
        <div
          data-testid="optimization-db-error-banner"
          role="alert"
          className="mb-3 rounded border border-neg/50 bg-neg/10 px-3 py-2 text-xs text-neg"
        >
          Veritabanı okuma hatası: {dbErrorMessage}
        </div>
      ) : null}

      {sp.executed === "1" ? (
        <div
          data-testid="optimization-executed-banner"
          className="mb-3 rounded border border-pos/40 bg-pos/10 px-3 py-2 text-xs text-pos"
        >
          Onaylı optimizasyon planı başarıyla icra edildi: seçili vade revizyonları ve taslak ödeme paketi (`payment_runs`) oluşturuldu.{" "}
          <Link href="/finance/collections" className="font-mono underline">
            Ödeme Paketlerinde Gör →
          </Link>
        </div>
      ) : null}

      {hasQualityAlerts && effectiveQuality ? (
        <div
          data-testid="optimization-data-quality-banner"
          role="alert"
          className="mb-3 space-y-1.5 rounded border border-amber-500/40 bg-surface-2 px-3 py-2.5 text-xs text-tone-1"
        >
          <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-tone-2">
            Veri Dayanağı, Eksik Veri ve Çoklu Döviz Kısıt Bildirimi ({effectiveQuality.currency} · {effectiveQuality.anchorDate})
          </div>
          {effectiveQuality.unknownOpeningAccountCount > 0 ? (
            <div>
              <Badge tone="red">FIN-03 · Boş Açılış Bakiyesi</Badge>{" "}
              <span>
                <b>{effectiveQuality.unknownOpeningAccountCount}</b> aktif {effectiveQuality.currency} kasa/banka hesabının açılış bakiyesi{" "}
                <span className="font-mono">NULL</span> olduğu için çözücü sahte <span className="font-mono">0,00</span> bakiye uydurmaz ve simülasyonu durdurur.{" "}
                <Link href="/finance/bank" className="font-mono text-accent underline">
                  Banka Açılışlarını Tamamla →
                </Link>
              </span>
            </div>
          ) : null}
          {effectiveQuality.missingAmountCount > 0 ? (
            <div>
              <Badge tone="amber">G02 · Eksik (NULL) Tutar</Badge>{" "}
              <span>
                Ufuk içindeki <b>{effectiveQuality.missingAmountCount}</b> açık kalemin tutarı henüz bilinmiyor (<span className="font-mono">BOŞ ≠ SIFIR</span>); bu kalemler uydurma sıfır tutarla çözücüye katılmaz
                {effectiveQuality.missingAmountSamples.length > 0
                  ? ` (${effectiveQuality.missingAmountSamples.slice(0, 3).join(", ")})`
                  : ""}
                .{" "}
                <Link href="/payments/items" className="font-mono text-accent underline">
                  Eksik Tutarları Gör →
                </Link>
              </span>
            </div>
          ) : null}
          {effectiveQuality.excludedForeignObligationCount > 0 || effectiveQuality.missingFxCurrencies.length > 0 ? (
            <div>
              <Badge tone={effectiveQuality.missingFxCurrencies.length > 0 ? "red" : "blue"}>
                DEC-F04-02 / G06 · Döviz Kovası Ayrımı
              </Badge>{" "}
              <span>
                {effectiveQuality.excludedForeignCurrencies.length > 0 ? (
                  <>
                    Seçili <b>{effectiveQuality.currency}</b> koşusuna diğer döviz yükümlülükleri (
                    {effectiveQuality.excludedForeignCurrencies
                      .map(
                        (b) =>
                          `${b.currency}: ${b.obligationCount} kalem / ${formatMoney(b.totalNativeAmount, b.currency)}`,
                      )
                      .join(" · ")}
                    ) <b>asla 1:1 karıştırılmaz</b>; her para birimi kendi kovasında çözülür.{" "}
                  </>
                ) : null}
                {effectiveQuality.missingFxCurrencies.length > 0 ? (
                  <>
                    Resmi TCMB spot kuru eksik para birimleri: <b>{effectiveQuality.missingFxCurrencies.join(", ")}</b>.{" "}
                    <Link href="/finance/fx" className="font-mono text-accent underline">
                      Döviz Kurlarını Güncelle →
                    </Link>
                  </>
                ) : null}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      <Panel
        title="91 GÜNLÜK (13 HAFTALIK) DETERMİNİSTİK LİKİDİTE OPTİMİZASYON ÇÖZÜCÜSÜ"
        subtitle={`91 günlük ufuk boyunca nakit tabanı ihlallerini amaç fonksiyonu, sert/esnek vade ve kredi limiti kısıtları altında çözer (hacim sınırı: <= ${MAX_OPTIMIZATION_CANDIDATES} kalem, ufuk: 7–${MAX_OPTIMIZATION_HORIZON_DAYS} gün).`}
      >
        {canRunOptimizer ? (
          <form action={runLiquidityOptimizationAction} className="grid grid-cols-1 gap-2 sm:grid-cols-7">
            <div className="sm:col-span-2">
              <label className="block font-mono text-[10px] uppercase text-tone-3">Çalışma Adı</label>
              <input
                type="text"
                name="name"
                defaultValue={`91G (13H) Likidite Çözücü (${todayISO})`}
                className="field-control mt-0.5 w-full px-2 py-1.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block font-mono text-[10px] uppercase text-tone-3">Amaç Fonksiyonu</label>
              <select
                name="objective"
                defaultValue="max_liquidity_buffer"
                className="field-control mt-0.5 w-full px-2 py-1.5 font-mono text-xs"
              >
                <option value="max_liquidity_buffer">Maksimum likidite tamponu</option>
                <option value="min_financing_cost">Minimum finansman maliyeti</option>
                <option value="min_late_payment">Minimum gecikmeli ödeme</option>
              </select>
            </div>
            <div>
              <label className="block font-mono text-[10px] uppercase text-tone-3">Başlangıç Tarihi</label>
              <input
                type="date"
                name="anchorDate"
                defaultValue={todayISO}
                className="field-control mt-0.5 w-full px-2 py-1.5 font-mono text-xs"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block font-mono text-[10px] uppercase text-tone-3">Ufuk (Gün)</label>
                <input
                  type="number"
                  name="horizonDays"
                  min={7}
                  max={MAX_OPTIMIZATION_HORIZON_DAYS}
                  defaultValue={91}
                  className="field-control mt-0.5 w-full px-2 py-1.5 font-mono text-xs"
                />
              </div>
              <div>
                <label className="block font-mono text-[10px] uppercase text-tone-3">Döviz</label>
                <select
                  name="currency"
                  defaultValue="TRY"
                  className="field-control mt-0.5 w-full px-2 py-1.5 font-mono text-xs"
                >
                  <option value="TRY">TRY</option>
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                </select>
              </div>
            </div>
            <div>
              <label className="block font-mono text-[10px] uppercase text-tone-3">Azami Erteleme</label>
              <select
                name="maxDelayDays"
                defaultValue=""
                className="field-control mt-0.5 w-full px-2 py-1.5 font-mono text-xs"
              >
                <option value="">Ufuk sonuna kadar</option>
                <option value="7">En fazla 7 gün</option>
                <option value="15">En fazla 15 gün</option>
                <option value="30">En fazla 30 gün</option>
                <option value="45">En fazla 45 gün</option>
                <option value="60">En fazla 60 gün</option>
              </select>
            </div>
            <div className="flex items-end">
              <button type="submit" className="button-accent w-full px-3 py-1.5 text-xs">
                Çözücüyü Çalıştır
              </button>
            </div>
          </form>
        ) : null}

        {solverRuns.length === 0 ? (
          <div className="mt-3">
            <EmptyState>
              Henüz kayıtlı deterministik optimizasyon çalışması yok.{" "}
              {canRunOptimizer
                ? "Yukarıdan amaç fonksiyonunu ve vade/limit kısıtlarını seçip çözücüyü çalıştırabilirsiniz."
                : "Yetkili finans operatörü veya yöneticisi çalışma başlattığında sonuçlar burada listelenir."}
            </EmptyState>
          </div>
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="lg:col-span-5">
              <div className="mb-1.5 font-mono text-[11px] uppercase tracking-wider text-tone-3">
                Son Optimizasyon Çalışmaları ({solverRuns.length})
              </div>
              <div className="divide-y divide-line-faint border border-line">
                {solverRuns.map((run) => {
                  const selected = run.runId === activeRunId;
                  const runHalted =
                    run.resultDigest === "halted:unknown_opening_balance" ||
                    run.constraints?.status === "halted_missing_data";
                  const runInfeasible = run.constraints?.status === "infeasible";
                  return (
                    <div
                      key={run.runId}
                      className={`flex items-center justify-between gap-2 px-2.5 py-2 text-xs ${
                        selected ? "bg-accent/10" : "hover:bg-surface-2"
                      }`}
                    >
                      <div className="min-w-0">
                        <Link
                          href={`/scenarios/optimization?runId=${run.runId}`}
                          className="block truncate font-mono font-medium text-tone-1 hover:text-accent"
                        >
                          {run.name}
                        </Link>
                        <div className="mt-0.5 font-mono text-[11px] text-tone-3">
                          {OBJECTIVE_LABEL_TR[run.objective] ?? run.objective} · {run.anchorDate} ·{" "}
                          {run.horizonDays}g · {run.currency}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                        {run.isExecuted ? (
                          <Badge tone="green">İcra Edildi</Badge>
                        ) : (
                          <Badge tone="neutral">Simülasyon Önerisi</Badge>
                        )}
                        {runHalted ? (
                          <Badge tone="red">FIN-03 Durduruldu</Badge>
                        ) : runInfeasible ? (
                          <Badge tone="red">Çözümsüz / Eksik Limit</Badge>
                        ) : (
                          <Badge tone={run.recommendationCount > 0 ? "amber" : "green"}>
                            {run.recommendationCount} öneri
                          </Badge>
                        )}
                        {run.approvalStatus ? (
                          <Badge tone={run.approvalStatus === "approved" ? "green" : "blue"}>
                            {APPROVAL_STATUS_LABEL_TR[run.approvalStatus] ?? run.approvalStatus}
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="lg:col-span-7">
              {activeRun ? (
                <div
                  data-testid="optimization-active-run-card"
                  className="border border-line bg-surface-2 p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-tone-1">
                          {activeRun.name}
                        </span>
                        <span data-testid="optimization-record-state-badge">
                          {activeRun.isExecuted ? (
                            <Badge tone="green">
                              Onaylı Finansal Kayda Uygulandı
                              {activeRun.executedPaymentRunCode
                                ? ` · ${activeRun.executedPaymentRunCode}`
                                : ""}
                            </Badge>
                          ) : activeRun.approvalStatus === "approved" ? (
                            <Badge tone="green">
                              4-Göz Onaylı · İcraya Hazır (Canlı Kayda Henüz Yazılmadı)
                            </Badge>
                          ) : activeRun.approvalStatus === "pending" ? (
                            <Badge tone="blue">
                              4-Göz Onay Kuyruğunda Bekliyor (Taslak Öneri)
                            </Badge>
                          ) : activeRun.approvalStatus === "rejected" ? (
                            <Badge tone="red">Onay Reddedildi (Taslak Öneri)</Badge>
                          ) : (
                            <Badge tone="amber">
                              Taslak Simülasyon Önerisi (Canlı Kayda Yazılmadı)
                            </Badge>
                          )}
                        </span>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-tone-3">
                        {OBJECTIVE_LABEL_TR[activeRun.objective] ?? activeRun.objective} · Toplam Etki:{" "}
                        {formatMoney(activeRun.totalExpectedEffect, activeRun.currency)} · Digest:{" "}
                        {activeRun.resultDigest?.slice(0, 28) ?? "—"}
                      </div>
                      <div className="mt-0.5 text-[11px] text-tone-3">
                        {OBJECTIVE_RULE_DESC_TR[activeRun.objective] ?? ""}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {activeRun.recommendationCount > 0 &&
                      !activeRun.approvalStatus &&
                      !activeRun.isExecuted &&
                      canRequestApproval ? (
                        <form action={requestOptimizationApprovalAction}>
                          <input type="hidden" name="runId" value={activeRun.runId} />
                          <button type="submit" className="button-accent px-2.5 py-1 text-xs">
                            Onay Kuyruğuna Gönder
                          </button>
                        </form>
                      ) : null}

                      {activeRun.approvalStatus === "pending" && canOpenApprovalsQueue ? (
                        <Link href="/data/approvals" className="button-ghost px-2.5 py-1 text-xs">
                          Onay Kuyruğunda Aç →
                        </Link>
                      ) : null}

                      {activeRun.approvalStatus === "approved" &&
                      !activeRun.isExecuted &&
                      canExecutePlan ? (
                        <form action={executeOptimizationPlanAction}>
                          <input type="hidden" name="runId" value={activeRun.runId} />
                          <button
                            type="submit"
                            className="button-accent px-2.5 py-1 text-xs font-semibold"
                          >
                            ✓ Onaylı Planı İcra Et (Vade Revizyonu + Ödeme Paketi)
                          </button>
                        </form>
                      ) : null}

                      {activeRun.isExecuted ? (
                        <Link
                          href="/finance/collections"
                          className="button-ghost px-2.5 py-1 text-xs"
                        >
                          Ödeme Paketlerinde Gör →
                        </Link>
                      ) : null}
                    </div>
                  </div>

                  {/* Amaç, Limit, Vade Kısıtları ve Süre/Hacim Özeti */}
                  {activeRun.constraints ? (
                    <div
                      data-testid="optimization-constraints-summary"
                      className="mt-2.5 grid grid-cols-2 gap-2 rounded border border-line-faint bg-surface-1 p-2.5 text-[11px] sm:grid-cols-4"
                    >
                      <div>
                        <span className="font-mono text-[10px] uppercase text-tone-3">
                          Açılış & Taban Kısıtı
                        </span>
                        <div className="mt-0.5 font-mono text-tone-1">
                          Açılış:{" "}
                          {activeRun.constraints.openingCash === null
                            ? "Bilinmiyor (FIN-03)"
                            : formatMoney(activeRun.constraints.openingCash, activeRun.currency)}
                        </div>
                        <div className="font-mono text-tone-3">
                          Taban: {formatMoney(activeRun.constraints.minCashFloor, activeRun.currency)}
                        </div>
                      </div>

                      <div>
                        <span className="font-mono text-[10px] uppercase text-tone-3">
                          En Düşük Kasa (Önce → Sonra)
                        </span>
                        <div className="mt-0.5 font-mono text-tone-1">
                          {activeRun.constraints.openingCash === null
                            ? "—"
                            : `${formatMoney(activeRun.constraints.worstBalanceBefore, activeRun.currency)} → ${formatMoney(activeRun.constraints.worstBalanceAfter, activeRun.currency)}`}
                        </div>
                        <div className="font-mono text-tone-3">
                          İhlal günü: <Num>{activeRun.constraints.breachDateCount}</Num> gün
                        </div>
                      </div>

                      <div>
                        <span className="font-mono text-[10px] uppercase text-tone-3">
                          Vade Kısıtları (Sert / Esnek)
                        </span>
                        <div className="mt-0.5 font-mono text-tone-1">
                          Sert: <Num>{activeRun.constraints.hardLockedCount}</Num> (
                          {formatMoney(activeRun.constraints.hardLockedAmount, activeRun.currency)})
                        </div>
                        <div className="font-mono text-tone-3">
                          Esnek: <Num>{activeRun.constraints.deferrableCount}</Num> · Sınır:{" "}
                          {activeRun.constraints.maxDelayDays
                            ? `${activeRun.constraints.maxDelayDays}g`
                            : "Ufuk içi"}
                        </div>
                      </div>

                      <div data-testid="optimization-perf-volume-summary">
                        <span className="font-mono text-[10px] uppercase text-tone-3">
                          Limit & Süre / Hacim
                        </span>
                        <div className="mt-0.5 font-mono text-tone-1">
                          Boşluk:{" "}
                          {formatMoney(
                            activeRun.constraints.totalFacilityHeadroom,
                            activeRun.currency,
                          )}{" "}
                          →{" "}
                          {formatMoney(
                            activeRun.constraints.remainingFacilityHeadroom,
                            activeRun.currency,
                          )}
                        </div>
                        <div className="font-mono text-tone-3">
                          <Num>{activeRun.constraints.computeMs}</Num> ms ·{" "}
                          <Num>{activeRun.constraints.paymentCount}</Num>/
                          <Num>{activeRun.constraints.maxCandidatesLimit}</Num> kalem ·{" "}
                          <Num>{activeRun.horizonDays}</Num>g
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {/* Çözümsüzlük (`infeasible`) ve Limit Aşımı Açıklaması */}
                  {isRunInfeasible && !isRunHalted ? (
                    <div
                      data-testid="optimization-infeasible-banner"
                      role="alert"
                      className="mt-2.5 rounded border border-neg/50 bg-neg/10 px-3 py-2 text-xs text-tone-1"
                    >
                      <div className="flex flex-wrap items-center gap-2 font-mono font-semibold text-neg">
                        <Badge tone="red">ÇÖZÜMSÜZ (INFEASIBLE) · LİMİT YETERSİZ</Badge>
                        {activeRun.constraints && activeRun.constraints.unclosedShortfall > 0 ? (
                          <span>
                            Kapatılamayan Artık Açık:{" "}
                            {formatMoney(
                              activeRun.constraints.unclosedShortfall,
                              activeRun.currency,
                            )}
                          </span>
                        ) : null}
                      </div>
                      {activeRun.constraints &&
                      activeRun.constraints.infeasibilityReasons.length > 0 ? (
                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-tone-2">
                          {activeRun.constraints.infeasibilityReasons.map((reason, idx) => (
                            <li key={idx}>{reason}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="mt-1 text-[11px] text-tone-2">
                          Esnek vade ertelemeleri ve kullanılabilir kredi limit boşluğu asgari kasa tabanını korumaya yetmedi; ek finansman limiti veya tahsilat hızlandırması gereklidir.
                        </p>
                      )}
                    </div>
                  ) : null}

                  {activeRecs.length === 0 ? (
                    <p
                      data-testid="optimization-empty-recommendations"
                      className="py-3 font-mono text-xs text-tone-2"
                    >
                      {isRunHalted
                        ? "Açılış bakiyesi bilinmeyen aktif hesap bulunduğu için simülasyon durduruldu (FIN-03 koruması — sahte 0 bakiye uydurulmadı)."
                        : "Ufuk boyunca nakit tabanı ihlali tespit edilmedi; erteleme veya kredi çekimi önerisi gerekmiyor."}
                    </p>
                  ) : (
                    <table
                      data-testid="optimization-recommendations-table"
                      className="mt-2.5 w-full text-xs"
                    >
                      <thead>
                        <tr className="border-b border-line text-left font-mono text-[10px] uppercase text-tone-3">
                          <th className="py-1 pr-2">#</th>
                          <th className="py-1 pr-2">Aksiyon</th>
                          <th className="py-1 pr-2">Kalem & Kaynak İzlenebilirliği</th>
                          <th className="py-1 pr-2">Mevcut → Önerilen</th>
                          <th className="py-1 pr-2 text-right">Tutar</th>
                          <th className="py-1">Gerekçe Kuralı</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeRecs.map((rec) => (
                          <tr key={rec.id} className="border-b border-line-faint align-top">
                            <td className="py-1.5 pr-2 font-mono">
                              <Num>{rec.rank}</Num>
                            </td>
                            <td className="py-1.5 pr-2">
                              <Badge
                                tone={
                                  rec.actionKind === "defer_payment"
                                    ? "amber"
                                    : rec.actionKind === "draw_facility"
                                      ? "blue"
                                      : rec.actionKind === "repay_facility" ||
                                          rec.actionKind === "advance_payment"
                                        ? "green"
                                        : "red"
                                }
                              >
                                {ACTION_KIND_LABEL_TR[rec.actionKind] ?? rec.actionKind}
                              </Badge>
                            </td>
                            <td className="py-1.5 pr-2">
                              <div className="font-mono text-tone-1">
                                {rec.subjectLabel ?? "Hazine Tampon Uyarısı"}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-tone-3">
                                <span>{rec.provenance.sourceTableLabel}</span>
                                {rec.provenance.shortSubjectId ? (
                                  <span>#{rec.provenance.shortSubjectId}</span>
                                ) : null}
                                <Link
                                  href={rec.provenance.sourceHref}
                                  className="text-accent underline"
                                >
                                  Kaynağa Git →
                                </Link>
                              </div>
                            </td>
                            <td className="py-1.5 pr-2 font-mono text-tone-2">
                              {rec.currentDate ?? "—"} → {rec.proposedDate ?? "—"}
                              {rec.shiftDays != null
                                ? ` (${rec.shiftDays > 0 ? `+${rec.shiftDays}` : rec.shiftDays}g)`
                                : ""}
                            </td>
                            <td className="py-1.5 pr-2 text-right font-mono tabular-nums">
                              {rec.amount != null ? formatMoney(rec.amount, rec.currency) : "—"}
                            </td>
                            <td className="py-1.5 text-[11px] text-tone-2">
                              <div>
                                {rec.rationaleCodes
                                  .map((c) => RULE_LABEL[c as RuleCode] ?? c)
                                  .join(" · ")}
                              </div>
                              {rec.rationaleNote ? (
                                <div className="mt-0.5 text-tone-3">{rec.rationaleNote}</div>
                              ) : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </Panel>

      <div className="mt-4 mb-2 font-mono text-xs uppercase tracking-wider text-tone-3">
        Makro Senaryo Optimizasyon Adayları ({rows.length})
      </div>
      {rows.map((r, i) => (
        <Panel
          key={r.key}
          title={`${i + 1}. ${r.label}`}
          right={<span className="text-xs">güven: {r.confidence}</span>}
        >
          <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            <span>
              Final nakit
              <br />
              <b>{fmtTL(r.finalCash)}</b>
            </span>
            <span>
              Final fark
              <br />
              <b>{fmtTL(r.finalDelta)}</b>
            </span>
            <span>
              Maksimum açık
              <br />
              <b className="text-neg">{fmtTL(r.maxCashGap)}</b>
            </span>
            <span>
              İlk negatif
              <br />
              <b>{r.firstNegative?.slice(0, 7) ?? "yok"}</b>
            </span>
          </div>
          <details className="mt-3 border-t border-t-line-faint pt-2">
            <summary className="cursor-pointer text-xs text-info">Varsayımları göster</summary>
            <pre className="mt-2 whitespace-pre-wrap text-xs text-tone-3">
              {JSON.stringify(r.assumptions, null, 2)}
            </pre>
          </details>
          <div className="mt-3 flex flex-wrap gap-2">
            {canRunCandidate ? (
              <form action={runOptimizationCandidateAction}>
                <input type="hidden" name="candidateKey" value={r.key} />
                <button className="button-accent px-2 py-1">Çalıştır ve kaydet</button>
              </form>
            ) : null}
            <Link className="button-ghost px-2 py-1" href={`/scenarios?candidate=${r.key}`}>
              Varsayımları düzenle
            </Link>
            <Link className="button-ghost px-2 py-1" href="/scenarios/compare">
              Karşılaştırmaya ekle
            </Link>
          </div>
        </Panel>
      ))}
    </>
  );
}
