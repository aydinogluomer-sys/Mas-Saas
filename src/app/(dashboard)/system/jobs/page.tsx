import { getPool } from "@/lib/db";
import { createConfiguredDispatcher } from "@/lib/jobs/dispatcher";
import { listJobs, loadQueueHealth } from "@/lib/jobs/queue";
import { JOB_TYPES, isTimeoutErrorText, queueVerdict, type JobStatus } from "@/lib/jobs/rules";
import { readWorkerRuntimeStatus } from "@/lib/jobs/worker-status";
import { getSlowThreshold, slowQueryReport } from "@/lib/perf/slow-query";
import {
  cancelJobAction,
  enqueueAndDispatchJobAction,
  processNextQueuedJobAction,
  reapStaleJobsAction,
  replayJobAction,
  sweepQueueAction,
} from "./actions";
import { Badge, type Tone } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { EmptyState, KeyStat, PageHeader, TableShell } from "@/components/ui/shell";
import { requireRouteAccess } from "@/lib/authz/route-guard";

export const dynamic = "force-dynamic";

const STATUS_LABEL: Record<JobStatus, string> = {
  queued: "kuyrukta",
  running: "çalışıyor",
  succeeded: "tamamlandı",
  failed: "yeniden denenecek",
  dead_letter: "ölü mektup",
  cancelled: "iptal edildi",
};
const STATUS_TONE: Record<JobStatus, Tone> = {
  queued: "blue",
  running: "amber",
  succeeded: "green",
  failed: "amber",
  dead_letter: "red",
  cancelled: "neutral",
};
const TYPE_LABEL: Record<string, string> = {
  excel_import: "Excel içe aktarma",
  bank_statement_import: "Banka ekstresi",
  report_generation: "Rapor üretimi",
  large_export: "Büyük dışa aktarma",
  read_model_refresh: "Read-model tazeleme",
  fx_rate_sync: "TCMB günlük kur senkronizasyonu",
  accounting_sync: "Muhasebe / ERP senkronizasyonu",
  bank_api_sync: "Banka API senkronizasyonu",
  einvoice_sync: "e-Fatura / GİB senkronizasyonu",
};

function formatIstanbulTimestamp(raw: string | null | undefined): string {
  if (!raw) return "—";
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return raw;
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(new Date(parsed));
}

export default async function JobsPage() {
  const denied = await requireRouteAccess("/system/jobs");
  if (denied) return denied;
  const pool = getPool();
  const [jobs, health, workerStatus] = await Promise.all([
    listJobs(pool, 100),
    loadQueueHealth(pool),
    readWorkerRuntimeStatus(),
  ]);
  const slow = slowQueryReport(15);
  const nowMs = Date.now();

  const deadLetters = jobs.filter((j) => j.status === "dead_letter");
  const failedRetryable = jobs.filter((j) => j.status === "failed");
  const queued = jobs.filter((j) => j.status === "queued");
  const running = jobs.filter((j) => j.status === "running");
  const oldestQueued = queued.length
    ? Math.max(...queued.map((j) => (nowMs - Date.parse(j.createdAt)) / 1000))
    : null;
  const verdict = queueVerdict(oldestQueued, deadLetters.length);
  const inspectorDispatcher = createConfiguredDispatcher();

  return (
    <>
      <PageHeader
        title="Arka Plan İşleri"
        subtitle="İçe aktarma, rapor ve dışa aktarma kuyruğu — işçi nabzı, Windows Görev Zamanlayıcısı, iptal, zaman aşımı ve ölü mektup kurtarma"
        meta={
          <Badge
            tone={verdict.tone === "neg" ? "red" : verdict.tone === "warn" ? "amber" : "green"}
            dot
          >
            {verdict.label}
          </Badge>
        }
        action={
          <div className="flex flex-wrap gap-2">
            <form action={processNextQueuedJobAction}>
              <button className="button-accent px-3 py-2 font-mono text-xs uppercase tracking-wider">
                Sıradaki işi çalıştır
              </button>
            </form>
            <form action={reapStaleJobsAction}>
              <input type="hidden" name="olderThanMinutes" value="30" />
              <button className="button-ghost px-3 py-2 font-mono text-xs uppercase tracking-wider">
                Asılı İşleri Kurtar
              </button>
            </form>
            <form action={sweepQueueAction}>
              <button className="button-ghost px-3 py-2 font-mono text-xs uppercase tracking-wider">
                Kuyruğu süpür
              </button>
            </form>
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Panel
          title="ARKA PLAN İŞÇİSİ (MAS-WORKER) CANLI NABIZ"
          subtitle="Tekil süreç kilidi (.runtime/background-worker.lock) ve PG danışma kilidi ile çift yürütmesiz motor"
          right={
            <Badge tone={workerStatus.verdict.tone} dot>
              {workerStatus.verdict.label}
            </Badge>
          }
        >
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="border border-line-faint p-2">
              <div className="font-mono text-[10px] uppercase text-tone-4">Son Canlı Nabız</div>
              <div className="mt-0.5 font-mono text-tone-1">
                {formatIstanbulTimestamp(workerStatus.heartbeat.lastHeartbeatAt)}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-tone-4">
                {workerStatus.heartbeat.ageSeconds == null
                  ? "Henüz nabız dosyası oluşmadı"
                  : `${workerStatus.heartbeat.ageSeconds} sn önce güncellendi`}
              </div>
            </div>
            <div className="border border-line-faint p-2">
              <div className="font-mono text-[10px] uppercase text-tone-4">Tekil Süreç Kilidi</div>
              <div className="mt-0.5 font-mono text-tone-1">
                {workerStatus.lock.status === "active"
                  ? `Aktif (PID ${workerStatus.lock.pid})`
                  : workerStatus.lock.status === "stale_dead_pid"
                    ? `Bayat Kilit (Ölü PID ${workerStatus.lock.pid ?? "?"})`
                    : "Serbest (kilit yok)"}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-tone-4">
                {workerStatus.lock.status === "stale_dead_pid"
                  ? "Yeni işçi başladığında otomatik temizlenip devralınır"
                  : "İkinci başlatmada çift yürütme engellenir"}
              </div>
            </div>
            <div className="border border-line-faint p-2">
              <div className="font-mono text-[10px] uppercase text-tone-4">Son Saatlik Bakım</div>
              <div className="mt-0.5 font-mono text-tone-2">
                {workerStatus.heartbeat.lastHourlySlot ?? "—"}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-tone-4">
                {formatIstanbulTimestamp(workerStatus.heartbeat.lastHourlySuccessAt)}
              </div>
            </div>
            <div className="border border-line-faint p-2">
              <div className="font-mono text-[10px] uppercase text-tone-4">Son Günlük Bakım</div>
              <div className="mt-0.5 font-mono text-tone-2">
                {workerStatus.heartbeat.lastDailyDate ?? "—"}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-tone-4">
                {formatIstanbulTimestamp(workerStatus.heartbeat.lastDailySuccessAt)}
              </div>
            </div>
          </div>
        </Panel>

        <Panel
          title="WINDOWS GÖREV ZAMANLAYICISI BAĞLANTISI"
          subtitle={`${workerStatus.scheduler.taskName} · ${workerStatus.scheduler.cadenceLabel}`}
          right={
            <Badge tone={workerStatus.scheduler.wrapperPresent ? "green" : "red"} dot>
              {workerStatus.scheduler.wrapperPresent ? "Sarmalayıcı Hazır" : "Sarmalayıcı Eksik"}
            </Badge>
          }
        >
          <div className="space-y-1.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border border-line-faint px-2.5 py-1.5">
              <span className="font-mono text-[10px] uppercase text-tone-4">Sarmalayıcı Betik</span>
              <code className="font-mono text-[11px] text-tone-1">
                {workerStatus.scheduler.wrapperRelativePath}
              </code>
            </div>
            <div className="border border-line-faint px-2.5 py-1.5">
              <div className="font-mono text-[10px] uppercase text-tone-4">
                Salt-Okunur Durum &amp; Dry-Run Doğrulama Komutları
              </div>
              <div className="mt-1 space-y-1 font-mono text-[11px] text-tone-2">
                <div>{workerStatus.scheduler.statusCommand}</div>
                <div>{workerStatus.scheduler.dryRunCommand}</div>
                <div className="text-tone-4">{workerStatus.scheduler.installCommand}</div>
              </div>
            </div>
          </div>
        </Panel>
      </div>

      <Panel
        title="MERKEZİ İŞ DAĞITICISI (DISPATCHER) &amp; KAYITLI İŞÇİLER"
        subtitle="FOR UPDATE SKIP LOCKED ile atomik iş sahiplenme ve idempotent görev çalıştırıcıları"
      >
        <div className="mb-3 flex flex-wrap gap-1.5">
          {JOB_TYPES.map((jt) => {
            const registered = inspectorDispatcher.hasHandler(jt);
            return (
              <Badge key={jt} tone={registered ? "green" : "neutral"} dot>
                {TYPE_LABEL[jt] ?? jt}: {registered ? "aktif handler" : "harici işçi"}
              </Badge>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2 border-t border-line-faint pt-2.5">
          <form action={enqueueAndDispatchJobAction}>
            <input type="hidden" name="jobType" value="read_model_refresh" />
            <input type="hidden" name="task" value="overview.refresh" />
            <button type="submit" className="button-ghost px-2.5 py-1 text-xs">
              + Ana Ekran &amp; Süreklilik Tazele
            </button>
          </form>
          <form action={enqueueAndDispatchJobAction}>
            <input type="hidden" name="jobType" value="read_model_refresh" />
            <input type="hidden" name="task" value="controls.evaluate" />
            <button type="submit" className="button-ghost px-2.5 py-1 text-xs">
              + İç Kontrol Denetimi Çalıştır
            </button>
          </form>
          <form action={enqueueAndDispatchJobAction}>
            <input type="hidden" name="jobType" value="report_generation" />
            <input type="hidden" name="task" value="report.generate" />
            <button type="submit" className="button-ghost px-2.5 py-1 text-xs">
              + Günlük CFO Özeti Üret
            </button>
          </form>
          <form action={enqueueAndDispatchJobAction}>
            <input type="hidden" name="jobType" value="fx_rate_sync" />
            <input type="hidden" name="task" value="fx.tcmb_daily" />
            <button type="submit" className="button-ghost px-2.5 py-1 text-xs">
              + TCMB Günlük Kur Çek
            </button>
          </form>
          <form action={enqueueAndDispatchJobAction}>
            <input type="hidden" name="jobType" value="large_export" />
            <input type="hidden" name="task" value="export.large" />
            <input type="hidden" name="dataset" value="open_invoices" />
            <input type="hidden" name="format" value="csv" />
            <button type="submit" className="button-ghost px-2.5 py-1 text-xs">
              + Büyük Dışa Aktarma Üret
            </button>
          </form>
        </div>
      </Panel>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <KeyStat
          label="Kuyrukta"
          value={String(queued.length)}
          tone={queued.length > 0 ? "info" : "neutral"}
          sub="Sırasını bekliyor"
        />
        <KeyStat
          label="Çalışıyor"
          value={String(running.length)}
          tone={running.length > 0 ? "warn" : "neutral"}
          sub={
            failedRetryable.length > 0
              ? `${failedRetryable.length} iş yeniden deneme bekliyor`
              : "Bir işçi devraldı"
          }
        />
        <KeyStat
          label="Ölü mektup"
          value={String(deadLetters.length)}
          tone={deadLetters.length > 0 ? "neg" : "pos"}
          sub="Elle inceleme gerekir"
        />
        <KeyStat
          label="En eski bekleyen"
          value={oldestQueued == null ? "—" : `${Math.round(oldestQueued / 60)} dk`}
          tone={oldestQueued != null && oldestQueued > 3600 ? "neg" : "neutral"}
          sub={oldestQueued == null ? "bekleyen iş yok" : "kuyruk gecikmesi"}
        />
      </div>

      {deadLetters.length > 0 && (
        <Panel title="ÖLÜ MEKTUP KUYRUĞU">
          <p className="mb-2 font-mono text-[10px] text-tone-4">
            Bu işler deneme haklarını tüketti, zaman aşımına uğradı veya kalıcı olarak reddedildi.
            Yeniden kuyruğa almadan önce sebebin düzeltilmiş olması gerekir — işlem deneme sayacını
            sıfırlar ve denetim kaydına yazılır.
          </p>
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
                  <th className="py-1">Tür</th>
                  <th>Ölü Mektup Gerekçesi</th>
                  <th className="text-right">Deneme</th>
                  <th className="text-right">Kurtarma</th>
                </tr>
              </thead>
              <tbody>
                {deadLetters.map((j) => {
                  const reasonText = j.deadLetterReason ?? j.lastError ?? "—";
                  const timedOut = isTimeoutErrorText(reasonText);
                  return (
                    <tr key={j.id} className="border-t border-line-faint">
                      <td className="py-1">{TYPE_LABEL[j.jobType] ?? j.jobType}</td>
                      <td className="max-w-[28rem] py-1 text-tone-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {timedOut ? <Badge tone="amber">zaman aşımı</Badge> : null}
                          <span className="truncate">{reasonText}</span>
                        </div>
                      </td>
                      <td className="text-right font-mono">
                        {j.attempts}/{j.maxAttempts}
                      </td>
                      <td className="text-right">
                        <form action={replayJobAction}>
                          <input type="hidden" name="jobId" value={j.id} />
                          <button className="border border-line-strong px-2 py-1 font-mono text-[10px] uppercase">
                            Yeniden Kuyruğa Al
                          </button>
                        </form>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableShell>
        </Panel>
      )}

      <Panel
        title="KUYRUK"
        right={<span className="font-mono text-[10px] uppercase text-tone-4">{jobs.length} kayıt</span>}
      >
        {jobs.length === 0 ? (
          <EmptyState>Kuyrukta iş yok.</EmptyState>
        ) : (
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
                  <th className="py-1">Tür</th>
                  <th>Durum</th>
                  <th>İlerleme &amp; Nabız</th>
                  <th className="text-right">Deneme</th>
                  <th>Kullanıcı Geri Bildirimi / Son Hata</th>
                  <th className="text-right">İşlem</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => {
                  const feedbackText = j.deadLetterReason ?? j.lastError;
                  const timedOut = isTimeoutErrorText(feedbackText);
                  const canDownloadArtifact =
                    j.status === "succeeded" &&
                    (Boolean(j.artifactDocumentId) ||
                      Boolean(j.hasInlineArtifact) ||
                      j.jobType === "large_export");
                  const canCancel =
                    j.status === "queued" || j.status === "running" || j.status === "failed";
                  const canReplay = j.status === "dead_letter" || j.status === "failed";
                  const hbOrStart = j.heartbeatAt ?? j.startedAt ?? null;
                  const runningStale =
                    j.status === "running" &&
                    hbOrStart != null &&
                    Number.isFinite(Date.parse(hbOrStart)) &&
                    nowMs - Date.parse(hbOrStart) > 30 * 60 * 1000;

                  return (
                    <tr key={j.id} className="border-t border-line-faint">
                      <td className="py-1.5">{TYPE_LABEL[j.jobType] ?? j.jobType}</td>
                      <td className="py-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge tone={STATUS_TONE[j.status]}>{STATUS_LABEL[j.status]}</Badge>
                          {timedOut && j.status !== "succeeded" ? (
                            <Badge tone="amber">zaman aşımı</Badge>
                          ) : null}
                        </div>
                      </td>
                      <td className="py-1.5 font-mono text-tone-2">
                        {j.progressPercent == null ? (
                          <span title="toplam henüz bilinmiyor">
                            — {j.progressDone > 0 ? `(${j.progressDone})` : ""}
                          </span>
                        ) : (
                          <div className="min-w-[7rem]">
                            <div>
                              %{j.progressPercent} ({j.progressDone}/{j.progressTotal})
                            </div>
                            <div className="mt-0.5 h-1.5 w-28 overflow-hidden bg-line-faint">
                              <div
                                className="h-full bg-tone-1"
                                style={{ width: `${j.progressPercent}%` }}
                              />
                            </div>
                          </div>
                        )}
                        {j.status === "running" && j.heartbeatAt ? (
                          <div className="mt-0.5 text-[10px] text-tone-4">
                            Nabız: {formatIstanbulTimestamp(j.heartbeatAt)}
                          </div>
                        ) : null}
                        {runningStale ? (
                          <div className="mt-0.5 text-[10px] text-amber-400">
                            Kalp atışı gecikti — kurtarma bekliyor
                          </div>
                        ) : null}
                      </td>
                      <td className="py-1.5 text-right font-mono">
                        {j.attempts}/{j.maxAttempts}
                      </td>
                      <td className="max-w-[22rem] py-1.5 text-tone-3">
                        {j.status === "cancelled" ? (
                          <span className="text-tone-3">
                            {j.lastError ?? "Operatör tarafından iptal edildi."}
                          </span>
                        ) : j.status === "failed" ? (
                          <div>
                            <div className="truncate text-tone-2">{feedbackText ?? "Geçici hata"}</div>
                            <div className="font-mono text-[10px] text-tone-4">
                              Sonraki deneme: {formatIstanbulTimestamp(j.nextRunAt)}
                            </div>
                          </div>
                        ) : feedbackText ? (
                          <div className="truncate" title={feedbackText}>
                            {feedbackText}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="py-1.5 text-right">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          {canDownloadArtifact ? (
                            <a
                              href={`/api/jobs/${j.id}/artifact`}
                              download
                              data-no-nav-skeleton="true"
                              className="button-accent px-2 py-0.5 font-mono text-[10px] uppercase"
                            >
                              Çıktıyı İndir
                            </a>
                          ) : null}
                          {canReplay ? (
                            <form action={replayJobAction} className="inline">
                              <input type="hidden" name="jobId" value={j.id} />
                              <button
                                type="submit"
                                className="border border-line-strong px-2 py-0.5 font-mono text-[10px] uppercase"
                              >
                                {j.status === "dead_letter" ? "Yeniden Kuyruğa Al" : "Şimdi Çalıştır"}
                              </button>
                            </form>
                          ) : null}
                          {canCancel ? (
                            <form action={cancelJobAction} className="inline">
                              <input type="hidden" name="jobId" value={j.id} />
                              <button
                                type="submit"
                                className="button-ghost px-2 py-0.5 font-mono text-[10px] uppercase"
                              >
                                İptal Et
                              </button>
                            </form>
                          ) : null}
                          {!canDownloadArtifact && !canReplay && !canCancel ? (
                            <span className="font-mono text-[10px] text-tone-4">—</span>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      <Panel title="KUYRUK SAĞLIĞI (TÜR × DURUM)">
        {health.length === 0 ? (
          <EmptyState>Ölçülecek iş yok.</EmptyState>
        ) : (
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
                  <th className="py-1">Tür</th>
                  <th>Durum</th>
                  <th className="text-right">Adet</th>
                  <th className="text-right">Ort. süre</th>
                  <th className="text-right">En çok deneme</th>
                </tr>
              </thead>
              <tbody>
                {health.map((h) => (
                  <tr key={`${h.jobType}-${h.status}`} className="border-t border-line-faint">
                    <td className="py-1">{TYPE_LABEL[h.jobType] ?? h.jobType}</td>
                    <td>{STATUS_LABEL[h.status] ?? h.status}</td>
                    <td className="text-right font-mono">{h.jobCount}</td>
                    <td className="text-right font-mono text-tone-2">
                      {h.avgSeconds == null ? "—" : `${h.avgSeconds.toFixed(1)} sn`}
                    </td>
                    <td className="text-right font-mono text-tone-3">{h.maxAttemptsUsed ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      <Panel
        title="YAVAŞ SORGULAR"
        right={<span className="font-mono text-[10px] uppercase text-tone-4">eşik {getSlowThreshold()} ms</span>}
      >
        <p className="mb-2 font-mono text-[10px] text-tone-4">
          Bu ölçüm bu sunucu sürecinin belleğinde tutulur; yeniden başlatınca sıfırlanır ve
          veritabanına yazılmaz. Yalnızca sorgunun ŞEKLİ saklanır — parametre değerleri
          (tutarlar, karşı taraf adları) hiçbir zaman kaydedilmez. Toplam süreye göre sıralıdır:
          500 kez çalışan 40 ms&apos;lik bir sorgu, tek seferlik 900 ms&apos;lik bir sorgudan daha
          pahalıdır.
        </p>
        {slow.rows.length === 0 ? (
          <EmptyState>Eşiği aşan sorgu kaydedilmedi.</EmptyState>
        ) : (
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left font-mono text-[10px] uppercase text-tone-4">
                  <th className="py-1">Sorgu şekli</th>
                  <th className="text-right">Adet</th>
                  <th className="text-right">Toplam</th>
                  <th className="text-right">En kötü</th>
                </tr>
              </thead>
              <tbody>
                {slow.rows.map((r) => (
                  <tr key={r.fingerprint} className="border-t border-line-faint">
                    <td className="max-w-[36rem] truncate py-1 font-mono text-[11px]">{r.fingerprint}</td>
                    <td className="text-right font-mono">{r.count}</td>
                    <td className="text-right font-mono">{r.totalMs.toFixed(0)} ms</td>
                    <td className="text-right font-mono text-tone-2">{r.maxMs.toFixed(0)} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}
        {slow.dropped > 0 && (
          <p className="mt-2 font-mono text-[10px] text-tone-4">
            {slow.dropped} sorgu şekli tampon dolduğu için atlandı (üst sınır 200).
          </p>
        )}
      </Panel>
    </>
  );
}
