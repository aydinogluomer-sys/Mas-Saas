"use client";

import type {
  AsyncPreviewJobStatus,
  IMPORT_QUEUE_WARN_SECONDS as ServerQueueWarnSeconds,
  IMPORT_STALE_RUNNING_SECONDS as ServerStaleRunningSeconds,
} from "@/lib/importers/v2/async-runner";
import { Badge, type Tone } from "@/components/ui/badge";

const IMPORT_QUEUE_WARN_SECONDS: typeof ServerQueueWarnSeconds = 15;
const IMPORT_STALE_RUNNING_SECONDS: typeof ServerStaleRunningSeconds = 120;

export interface AsyncJobSessionMeta {
  jobId: string;
  sha256: string;
  filename: string;
  created: boolean;
  enqueuedAtMs: number;
}

export interface V2AsyncStatusProps {
  meta: AsyncJobSessionMeta;
  job: AsyncPreviewJobStatus | null;
  elapsedSeconds: number;
  pollError: string | null;
  busy: boolean;
  onRefresh: () => void;
  onRetryAsync: () => void;
  onSwitchToSync: () => void;
  onCancelQueued: () => void;
}

function statusDisplay(status: string, workerHealth: AsyncPreviewJobStatus["workerHealth"] | null): {
  label: string;
  tone: Tone;
} {
  if (status === "succeeded") return { label: "TAMAMLANDI", tone: "green" };
  if (status === "dead_letter") return { label: "KALICI HATA", tone: "red" };
  if (status === "cancelled") return { label: "İPTAL EDİLDİ", tone: "neutral" };
  if (status === "failed") return { label: "YENİDEN DENENECEK", tone: "amber" };
  if (status === "running") {
    return workerHealth === "stale_running"
      ? { label: "İŞÇİ KURTARMA BEKLİYOR", tone: "amber" }
      : { label: "ÇALIŞIYOR", tone: "blue" };
  }
  return workerHealth === "queue_delayed"
    ? { label: "KUYRUKTA BEKLİYOR (GECİKMELİ)", tone: "amber" }
    : { label: "KUYRUKTA BEKLİYOR", tone: "neutral" };
}

export function V2AsyncStatusCard({
  meta,
  job,
  elapsedSeconds,
  pollError,
  busy,
  onRefresh,
  onRetryAsync,
  onSwitchToSync,
  onCancelQueued,
}: V2AsyncStatusProps) {
  const status = job?.status ?? "queued";
  const effectiveWaitSeconds = Math.max(elapsedSeconds, job?.queuedAgeSeconds ?? 0);
  const effectiveHealth: AsyncPreviewJobStatus["workerHealth"] = (() => {
    if (job) {
      if (job.status === "queued" && effectiveWaitSeconds >= IMPORT_QUEUE_WARN_SECONDS) {
        return "queue_delayed";
      }
      return job.workerHealth;
    }
    return effectiveWaitSeconds >= IMPORT_QUEUE_WARN_SECONDS ? "queue_delayed" : "active";
  })();

  const badge = statusDisplay(status, effectiveHealth);
  const pct = job?.progressPercent ?? null;
  const attempts = job?.attempts ?? 0;
  const maxAttempts = job?.maxAttempts ?? 3;
  const isQueued = status === "queued";
  const isRunning = status === "running";
  const isRetryableTerminal = status === "dead_letter" || status === "cancelled";

  return (
    <div
      data-testid="v2-async-status"
      data-job-status={status}
      data-worker-health={effectiveHealth}
      className="space-y-2 border p-3"
      style={{
        borderColor: "var(--line)",
        background: "var(--surface-2)",
        borderRadius: "var(--radius)",
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <span className="uppercase tracking-wider" style={{ color: "var(--text-3)" }}>
            ARKA PLAN İŞİ
          </span>
          <span data-testid="v2-async-job-id" style={{ color: "var(--text-1)" }}>
            {meta.jobId.slice(0, 8)}…
          </span>
          <Badge tone={badge.tone}>{badge.label}</Badge>
          {!meta.created ? (
            <Badge tone="blue">AYNI DOSYA · MEVCUT İŞ</Badge>
          ) : null}
          {attempts > 0 ? (
            <span style={{ color: "var(--text-3)" }}>
              · deneme {attempts}/{maxAttempts}
            </span>
          ) : null}
          {status !== "succeeded" && status !== "dead_letter" && status !== "cancelled" ? (
            <span style={{ color: "var(--text-3)" }}>· süre {effectiveWaitSeconds} sn</span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {status !== "succeeded" ? (
            <button
              type="button"
              onClick={onRefresh}
              disabled={busy}
              className="button-ghost px-2.5 py-1 text-[11px] disabled:opacity-50"
            >
              DURUMU SORGULA
            </button>
          ) : null}
          {isQueued ? (
            <button
              type="button"
              onClick={onCancelQueued}
              disabled={busy}
              className="button-ghost px-2.5 py-1 text-[11px] disabled:opacity-50"
            >
              KUYRUK İŞİNİ İPTAL ET
            </button>
          ) : null}
          {isRetryableTerminal ? (
            <button
              type="button"
              onClick={onRetryAsync}
              disabled={busy}
              className="button-ghost px-2.5 py-1 text-[11px] disabled:opacity-50"
            >
              YENİDEN KUYRUĞA AL (ASYNC)
            </button>
          ) : null}
          {(effectiveHealth === "queue_delayed" ||
            effectiveHealth === "stale_running" ||
            effectiveHealth === "retry_scheduled" ||
            isRetryableTerminal ||
            Boolean(pollError)) ? (
            <button
              type="button"
              onClick={onSwitchToSync}
              disabled={busy}
              className="button-ghost px-2.5 py-1 text-[11px] disabled:opacity-50"
            >
              SENKRON ÇÖZÜMLEMEYE GEÇ
            </button>
          ) : null}
        </div>
      </div>

      {/* İlerleme çubuğu: NULL !== 0% kuralı korunur */}
      {isRunning ? (
        <div className="space-y-1">
          <div className="flex items-center justify-between font-mono text-[10px]" style={{ color: "var(--text-3)" }}>
            <span>
              {pct == null
                ? "Adım sayısı henüz belirlenmedi — işçi çalışma kitabını açıyor…"
                : `İlerleme: %${pct.toFixed(1)} (${job?.progressDone ?? 0}/${job?.progressTotal ?? "?"} adım)`}
            </span>
            {job?.heartbeatAt ? <span>son kalp atışı: {job.heartbeatAt}</span> : null}
          </div>
          <div className="h-1.5 w-full overflow-hidden" style={{ background: "var(--surface-3)", borderRadius: "var(--radius)" }}>
            <div
              className="h-full transition-all"
              style={{
                width: pct == null ? "35%" : `${Math.max(5, Math.min(100, pct))}%`,
                background: effectiveHealth === "stale_running" ? "var(--warn)" : "var(--accent)",
              }}
            />
          </div>
        </div>
      ) : null}

      {!meta.created && status !== "dead_letter" && status !== "cancelled" ? (
        <p className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
          İdempotent tekrar: bu dosya (sha256 {meta.sha256.slice(0, 12)}…) için mevcut iş bağlandı; kopya iş oluşturulmadı.
        </p>
      ) : null}

      {effectiveHealth === "queue_delayed" ? (
        <div
          role="status"
          data-testid="v2-async-queue-warning"
          className="border px-2.5 py-2 text-xs"
          style={{
            borderColor: "var(--warn)",
            background: "color-mix(in srgb, var(--warn) 8%, transparent)",
            borderRadius: "var(--radius)",
          }}
        >
          <div className="font-mono text-[10px] uppercase" style={{ color: "var(--warn)" }}>
            KUYRUK BEKLEME UYARISI ({effectiveWaitSeconds} sn)
          </div>
          <p className="mt-0.5" style={{ color: "var(--text-2)" }}>
            Arka plan işçisi (`mas-worker` / `process-import-jobs`) şu an çalışmıyor veya başka bir işle meşgul olabilir.
            Seçili dosyanız ({meta.filename}) korunuyor — işçi kalktığında otomatik devam eder; beklemek istemezseniz
            dosyayı yeniden seçmeden <strong>SENKRON ÇÖZÜMLEMEYE GEÇ</strong> düğmesini kullanabilirsiniz.
          </p>
        </div>
      ) : null}

      {effectiveHealth === "stale_running" ? (
        <div
          role="alert"
          data-testid="v2-async-stale-warning"
          className="border px-2.5 py-2 text-xs"
          style={{
            borderColor: "var(--warn)",
            background: "color-mix(in srgb, var(--warn) 8%, transparent)",
            borderRadius: "var(--radius)",
          }}
        >
          <div className="font-mono text-[10px] uppercase" style={{ color: "var(--warn)" }}>
            TAKILI İŞÇİ KURTARMA BEKLİYOR ({job?.staleRunningSeconds ?? IMPORT_STALE_RUNNING_SECONDS} sn kalp atışı yok)
          </div>
          <p className="mt-0.5" style={{ color: "var(--text-2)" }}>
            İşçi süreci çalışırken kesilmiş veya yeniden başlatılıyor olabilir. İşçi kalktığında bayat kilit otomatik
            olarak kurtarılır (`running → queued`, deneme {attempts}/{maxAttempts}) ve sahnelenen dosyadan devam eder;
            isterseniz seçili dosyayı kaybetmeden <strong>SENKRON ÇÖZÜMLEMEYE GEÇ</strong> ile anında çözümleyebilirsiniz.
          </p>
        </div>
      ) : null}

      {status === "failed" ? (
        <div className="font-mono text-[11px]" style={{ color: "var(--warn)" }}>
          Geçici hata ({attempts}/{maxAttempts}): {job?.lastError ?? "bilinmeyen hata"}
          {job?.retryInSeconds && job.retryInSeconds > 0
            ? ` · ${job.retryInSeconds} sn içinde yeniden kuyruğa alınacak.`
            : " · sonraki işçi turunda yeniden kuyruğa alınacak."}
        </div>
      ) : null}

      {job?.lastError && (status === "queued" || status === "running") ? (
        <p className="font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
          Son kurtarma notu: {job.lastError}
        </p>
      ) : null}

      {status === "cancelled" ? (
        <p className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
          Kuyruk işi iptal edildi ve sahnelenen geçici dosya temizlendi. Seçili dosyanız korunuyor; yeniden kuyruğa
          alabilir veya senkron çözümleyebilirsiniz.
        </p>
      ) : null}

      {status === "succeeded" ? (
        <p className="font-mono text-[11px]" style={{ color: "var(--pos)" }}>
          Arka plan önizleme tamamlandı ({job?.finishedAt ?? "şimdi"}) · sahnelenen geçici dosya silindi · hiçbir
          finansal kayıt yazılmadı. Aşağıdaki raporu inceleyip <strong>ONAYLA VE İÇE AKTAR</strong> ile tek işlemde kaydedebilirsiniz.
        </p>
      ) : null}

      {pollError ? (
        <div
          role="alert"
          data-testid="v2-async-poll-error"
          className="font-mono text-[11px]"
          style={{ color: "var(--warn)" }}
        >
          Durum sorgusu geçici olarak başarısız oldu ({pollError}). Seçili dosyanız ve iş kimliğiniz korunuyor; otomatik
          sorgulama devam ediyor.
        </div>
      ) : null}
    </div>
  );
}
