"use client";
// PHASE 4 & F2.2 — Standart Import V2 kullanıcı akışı (plan §4.1 & F2.2):
//   1 şablon indir → 2 dosya seç → 3-5 ÖNİZLE (senkron veya ARKA PLANDA ÇÖZÜMLE / async kuyruk)
//   → 6 sorunlar → 7 ONAYLA → 8 tek transaction → 9 sonuç + provenance
//
// Aynı <input type="file"> hem senkron hem async önizlemede ve onay adımında korunur; onay isteği
// önizlemenin sha256'sını gizli alanla taşır. Kullanıcı önizlemeden sonra başka bir dosya seçerse
// sunucu SHA_MISMATCH ile durur — istemci tarafı "değişti mi" tahmini yapılmaz, sunucu ölçer.
import { useActionState, useCallback, useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { confirmV2Action, previewV2Action, type V2FlowState, type V2Rejection } from "@/app/(dashboard)/data/imports/v2/actions";
import {
  parseStructuredAsyncError,
  type AsyncPreviewJobStatus,
  type StoredPreviewReport,
} from "@/lib/importers/v2/async-runner";
import { verifyPreviewCommitParity, type PreviewReport } from "@/lib/importers/v2/service";
import { V2AsyncStatusCard, type AsyncJobSessionMeta } from "@/components/imports/v2-async-status";
import { Badge, type Tone } from "@/components/ui/badge";

const IDLE: V2FlowState = { phase: "idle" };
/** 5 MB ve üzeri dosyalarda arka plan kuyruğu önerilir. */
const LARGE_FILE_RECOMMEND_BYTES = 5 * 1024 * 1024;
const POLL_INTERVAL_MS = 1_500;

type AnyPreviewReport = PreviewReport & {
  listTotals?: StoredPreviewReport["listTotals"];
};

interface AsyncFlowSlice {
  at: string;
  meta: AsyncJobSessionMeta;
  job: AsyncPreviewJobStatus | null;
  pollError: string | null;
}

interface AsyncRejectionSlice {
  at: string;
  rejection: V2Rejection;
}

function Submit({ label, pending: pendingLabel, className }: { label: string; pending: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className={`${className} px-3 py-2 text-xs disabled:opacity-50`}>
      {pending ? pendingLabel : label}
    </button>
  );
}

function Counter({ k, v, tone }: { k: string; v: number; tone?: Tone }) {
  return (
    <div className="border p-2" style={{ borderColor: "var(--line)", background: "var(--surface-2)", borderRadius: "var(--radius)" }}>
      <div className="font-mono text-[9px] uppercase tracking-wider" style={{ color: "var(--text-3)" }}>{k}</div>
      <div className="mt-0.5 flex items-center gap-2 font-mono text-lg tabular-nums">
        {v}
        {tone && v > 0 ? <Badge tone={tone}>dikkat</Badge> : null}
      </div>
    </div>
  );
}

function IssueList({
  title,
  rows,
  totalCount,
  hint,
}: {
  title: string;
  rows: Array<{ sheet: string; row: number | null; column: string | null; message: string }>;
  totalCount?: number;
  hint: string;
}) {
  const total = totalCount ?? rows.length;
  const shown = rows.slice(0, 50);
  const hiddenCount = Math.max(0, total - shown.length);
  return (
    <div className="border p-2" style={{ borderColor: "var(--line)", borderRadius: "var(--radius)" }}>
      <div className="mb-1 flex items-center justify-between">
        <div className="font-mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text-3)" }}>{title}</div>
        <Badge tone={total > 0 ? "amber" : "green"}>{total}</Badge>
      </div>
      {total === 0 ? (
        <p className="text-xs" style={{ color: "var(--text-3)" }}>yok</p>
      ) : (
        <>
          <p className="mb-1 text-[11px]" style={{ color: "var(--text-2)" }}>{hint}</p>
          <ul className="max-h-40 space-y-0.5 overflow-auto font-mono text-[11px]">
            {shown.map((r, i) => (
              <li key={i}>
                <span style={{ color: "var(--text-3)" }}>{r.sheet}{r.row != null ? `:${r.row}` : ""}{r.column ? ` · ${r.column}` : ""}</span>{" — "}{r.message}
              </li>
            ))}
            {hiddenCount > 0 ? <li style={{ color: "var(--text-3)" }}>… ve {hiddenCount} satır daha</li> : null}
          </ul>
        </>
      )}
    </div>
  );
}

function Preview({ report }: { report: AnyPreviewReport }) {
  const c = report.counters;
  const totals = report.listTotals;
  const unsupportedTotal =
    (totals?.unsupportedFields ?? report.lists.unsupportedFields.length) +
    (totals?.unknownSheets ?? report.lists.unknownSheets.length);
  const nothingToWrite = c.create + c.update + c.undetermined === 0;
  return (
    <div className="space-y-3" data-testid="v2-preview-report">
      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
        <span>{report.filename}</span>
        <span>· {(report.bytes / 1024).toFixed(0)} KB</span>
        <span>· şema {report.schema.name} v{report.schema.version} · şablon {report.schema.template ?? "?"}</span>
        <span title="Önizlenen dosyanın SHA256'sı; onayda yeniden hesaplanır ve eşleşmesi zorunludur.">· sha256 {report.sha256.slice(0, 16)}…</span>
      </div>

      {/* plan §4.2 sayaçları — adları plandaki gibi */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
        <Counter k="YARATILACAK" v={c.create} />
        <Counter k="GÜNCELLENECEK" v={c.update} />
        <Counter k="İNCELEME" v={c.review} tone="amber" />
        <Counter k="REDDEDİLECEK" v={c.reject} tone="red" />
        <Counter k="ÜST-ENGELLİ" v={c.blockedByParent} tone="red" />
        <Counter k="BELİRLENEMEDİ" v={c.undetermined} tone="amber" />
      </div>
      <p className="font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
        BELİRLENEMEDİ = kayıt kodu olmayan satır; yeni mi güncelleme mi olduğu ancak yazarken belli olur — önizleme tahmin etmez.
        {c.blockedByParent > 0 ? ` · ${c.blockedByParent} satır üst kaydı bu dosyada kabul edilmediği için yazılmayacak.` : ""}
        {c.stagedOnly > 0 ? ` · ${c.stagedOnly} satır (${report.stagedOnlyFamilies.join(", ")}) yalnız kaynak/hazırlık katmanında korunur.` : ""}
        {` · açılacak inceleme kaydı: ${c.reviewsToOpen}.`}
      </p>

      {/* F2.3 — Uyarı vs Engel ayrımı: kullanıcı hangi durumun onayı durdurduğunu, hangisinin yalnız satırı ayırdığını net görür */}
      <div
        data-testid="v2-warning-blocker-summary"
        className="grid gap-2 border p-2.5 text-xs md:grid-cols-2"
        style={{ borderColor: "var(--line)", background: "var(--surface-2)", borderRadius: "var(--radius)" }}
      >
        <div>
          <div className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider" style={{ color: "var(--warn)" }}>
            <Badge tone="amber">UYARI</Badge>
            <span>Onayı durdurmaz · inceleme kuyruğu açar</span>
          </div>
          <p className="mt-1 font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
            {c.review + unsupportedTotal > 0
              ? `${c.review} belirsiz satır (birleşik hücre, mükerrer aday, eksik süre, belirsiz tarih)${unsupportedTotal > 0 ? ` ve ${unsupportedTotal} sözleşme dışı başlık/sekme` : ""} hazırlık katmanında korunup inceleme masasına düşer; kalan ${c.create + c.update + c.undetermined} hazır satır yazılır.`
              : "Uyarı gerektiren belirsiz satır veya sözleşme dışı alan yok."}
          </p>
        </div>
        <div>
          <div className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider" style={{ color: "var(--neg)" }}>
            <Badge tone="red">ENGEL</Badge>
            <span>{report.lists.forbiddenSheets.length > 0 ? "Dosya onayı durdurulur" : "Yalnız engelli satırlar yazılmaz"}</span>
          </div>
          <p className="mt-1 font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
            {report.lists.forbiddenSheets.length > 0
              ? `${report.lists.forbiddenSheets.length} yetki dışı sayfa (FORBIDDEN_SHEETS) var — onay veritabanına gitmeden reddedilir.`
              : c.reject + c.blockedByParent > 0
                ? `${c.reject} sözleşme ihlalli satır ve ${c.blockedByParent} üst kayıt engelli satır domain tablolarına ASLA yazılmaz (ham kanıt ve inceleme kaydı korunur).`
                : "Reddedilen veya üst kayıt nedeniyle engellenen satır yok."}
          </p>
        </div>
      </div>

      <div className="grid gap-2 lg:grid-cols-2">
        <div className="border p-2" style={{ borderColor: "var(--line)", borderRadius: "var(--radius)" }}>
          <div className="mb-1 flex items-center justify-between">
            <div className="font-mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text-3)" }}>DESTEKLENMEYEN ALANLAR</div>
            <Badge tone={unsupportedTotal > 0 ? "amber" : "green"}>
              {unsupportedTotal}
            </Badge>
          </div>
          {unsupportedTotal === 0 ? (
            <p className="text-xs" style={{ color: "var(--text-3)" }}>yok</p>
          ) : (
            <ul className="font-mono text-[11px]">
              {report.lists.unsupportedFields.map((u, i) => <li key={`h${i}`}>{u.sheet} · başlık «{u.header}» — sözleşmede yok; hücreler ham veride korunur, alana yazılmaz</li>)}
              {report.lists.unknownSheets.map((s, i) => <li key={`s${i}`}>sayfa «{s}» — sözleşmede yok; içe aktarılmaz</li>)}
            </ul>
          )}
        </div>
        <IssueList
          title="TRY-DIŞI FİNANS KAYITLARI"
          rows={report.lists.nonTryFinance}
          totalCount={totals?.nonTryFinance}
          hint="Bu sürüm çek/kredi toplamlarını yalnız TRY için hesaplar. Kayıt kaynakta korunur, finans KPI'larına girmez; kur çevrilmez."
        />
        <IssueList
          title="MÜKERRER ŞÜPHELİLER"
          rows={report.lists.duplicateSuspects}
          totalCount={totals?.duplicateSuspects}
          hint="Benzer kayıtlar otomatik birleştirilmez veya silinmez; incelemeye düşer."
        />
        <IssueList
          title="ZORUNLU ALAN EKSİK"
          rows={report.lists.missingRequired}
          totalCount={totals?.missingRequired}
          hint="Zorunlu alanı boş satırlar yazılmaz. Boş = bilinmiyor; 0 yazmak farklı bir beyandır."
        />
        <IssueList
          title="FORMÜL HATALARI"
          rows={report.lists.formulaErrors}
          totalCount={totals?.formulaErrors}
          hint="Değer bilinmiyor; 0 sayılmadı. Kaynak hücredeki formülü düzeltip dosyayı yeniden yükleyin."
        />
        <IssueList
          title="BİRLEŞTİRİLMİŞ HÜCRELER"
          rows={report.lists.mergedCells}
          totalCount={totals?.mergedCells}
          hint="Değer yalnız aralığın ilk hücresinden okunur; diğer hücrelere kopyalanmaz. Birleştirmeyi kaldırıp her hücreye kendi değerini yazın."
        />
      </div>

      {report.lists.forbiddenSheets.length > 0 ? (
        <div role="alert" data-testid="v2-forbidden-sheets" className="border px-3 py-2" style={{ borderColor: "var(--warn)", background: "color-mix(in srgb, var(--warn) 8%, transparent)", borderRadius: "var(--radius)" }}>
          <div className="font-mono text-[10px] uppercase" style={{ color: "var(--warn)" }}>YETKİ DIŞI SAYFALAR — onay reddedilecek</div>
          <ul className="mt-1 font-mono text-[11px]">
            {report.lists.forbiddenSheets.map((f) => (
              <li key={f.sheet}>{f.sheet} → {f.table} · {f.readyRows} hazır satır · gereken katman: {f.allowedRoles.join(" / ")}</li>
            ))}
          </ul>
          <p className="mt-1 text-xs" style={{ color: "var(--text-2)" }}>Bu sayfaları boşaltıp yeniden yükleyin ya da dosyayı yetkili bir kullanıcıya iletin.</p>
        </div>
      ) : null}

      <details className="text-xs">
        <summary className="cursor-pointer font-mono text-[11px]" style={{ color: "var(--text-2)" }}>Sayfa bazında ({report.sheets.length} sayfa)</summary>
        <table className="mt-1 w-full text-xs">
          <thead>
            <tr className="text-left font-mono text-[10px] uppercase" style={{ color: "var(--text-3)" }}>
              <th className="pr-2">sayfa</th><th className="pr-2 text-right">okunan</th><th className="pr-2 text-right">hazır</th>
              <th className="pr-2 text-right">inceleme</th><th className="pr-2 text-right">red</th><th className="pr-2 text-right">üst-engelli</th><th>eksik kolon</th>
            </tr>
          </thead>
          <tbody>
            {report.sheets.map((s) => (
              <tr key={s.sheet} className="border-t" style={{ borderColor: "var(--line)" }}>
                <td className="pr-2 font-mono">{s.sheet}</td>
                <td className="pr-2 text-right tabular-nums">{s.rowsRead}</td>
                <td className="pr-2 text-right tabular-nums">{s.ready}</td>
                <td className="pr-2 text-right tabular-nums">{s.needsReview}</td>
                <td className="pr-2 text-right tabular-nums">{s.rejected}</td>
                <td className="pr-2 text-right tabular-nums">{s.blockedByParent}</td>
                <td className="font-mono text-[10px]" style={{ color: "var(--text-3)" }}>{s.missingColumns.join(", ") || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      {nothingToWrite ? (
        <p className="font-mono text-[11px]" style={{ color: "var(--warn)" }}>
          Bu dosyada domain&apos;e yazılacak hazır satır yok. Onaylarsanız yalnız hazırlık katmanı ve inceleme kayıtları oluşur.
        </p>
      ) : null}
    </div>
  );
}

export function V2ImportFlow() {
  const [preview, previewAction] = useActionState(previewV2Action, IDLE);
  const [confirm, confirmAction] = useActionState(confirmV2Action, IDLE);
  // Seçili dosya React durumunda tutulur — <input type=file> bir formun İÇİNDE olsaydı React 19
  // eylem bittiğinde formu sıfırlar ve ikinci adımda (onay) dosya kaybolurdu.
  const [file, setFile] = useState<File | null>(null);
  const [noFileMsg, setNoFileMsg] = useState<string | null>(null);

  // F2.2 — gerçek tarayıcı async önizleme kuyruğu ve durum takibi.
  const [asyncSlice, setAsyncSlice] = useState<AsyncFlowSlice | null>(null);
  const [asyncRej, setAsyncRej] = useState<AsyncRejectionSlice | null>(null);
  const [asyncBusy, setAsyncBusy] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const previewFormRef = useRef<HTMLFormElement | null>(null);

  const attach = (e: React.FormEvent<HTMLFormElement>) => {
    if (!file) { e.preventDefault(); setNoFileMsg("Önce bir .xlsx dosyası seçin."); return; }
    setNoFileMsg(null);
    const dt = new DataTransfer(); dt.items.add(file);
    const hidden = e.currentTarget.elements.namedItem("file") as HTMLInputElement | null;
    if (hidden) hidden.files = dt.files;
  };

  const pollJobOnce = useCallback(async (jobId: string, signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/imports/v2/async?jobId=${encodeURIComponent(jobId)}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      const body = (await res.json().catch(() => null)) as
        | { ok?: boolean; job?: AsyncPreviewJobStatus; error?: { code?: string; message?: string } }
        | null;
      if (signal?.aborted) return;

      if (!res.ok || !body?.ok || !body.job) {
        const msg = body?.error?.message ?? `HTTP ${res.status}`;
        setAsyncSlice((prev) => (prev && prev.meta.jobId === jobId ? { ...prev, pollError: msg } : prev));
        return;
      }

      const job = body.job;
      const nowIso = new Date().toISOString();
      setAsyncSlice((prev) =>
        prev && prev.meta.jobId === jobId ? { ...prev, at: nowIso, job, pollError: null } : prev,
      );

      if (job.status === "dead_letter") {
        const parsed = parseStructuredAsyncError(job.lastError ?? job.deadLetterReason);
        if (parsed) {
          setAsyncRej({
            at: nowIso,
            rejection: {
              code: parsed.code as V2Rejection["code"],
              message: parsed.message,
              detail: parsed.detail,
            },
          });
        }
      }
    } catch (err) {
      if (signal?.aborted) return;
      const msg = err instanceof Error ? err.message : "Ağ bağlantısı kesildi";
      setAsyncSlice((prev) => (prev && prev.meta.jobId === jobId ? { ...prev, pollError: msg } : prev));
    }
  }, []);

  const activeJobId = asyncSlice?.meta.jobId ?? null;
  const activeJobStatus = asyncSlice?.job?.status ?? (asyncSlice ? "queued" : null);
  const shouldPoll =
    activeJobId !== null &&
    (activeJobStatus === "queued" || activeJobStatus === "running" || activeJobStatus === "failed");

  useEffect(() => {
    if (!activeJobId || !shouldPoll) return;
    const ctrl = new AbortController();
    void pollJobOnce(activeJobId, ctrl.signal);
    const timer = setInterval(() => {
      void pollJobOnce(activeJobId, ctrl.signal);
    }, POLL_INTERVAL_MS);
    return () => {
      ctrl.abort();
      clearInterval(timer);
    };
  }, [activeJobId, shouldPoll, pollJobOnce]);

  const enqueuedAtMs = asyncSlice?.meta.enqueuedAtMs ?? null;
  useEffect(() => {
    if (enqueuedAtMs == null || !shouldPoll) return;
    const update = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - enqueuedAtMs) / 1000)));
    update();
    const timer = setInterval(update, 1_000);
    return () => clearInterval(timer);
  }, [enqueuedAtMs, shouldPoll]);

  const startAsyncPreview = async (forceFresh: boolean) => {
    if (!file) {
      setNoFileMsg("Önce bir .xlsx dosyası seçin.");
      return;
    }
    setNoFileMsg(null);
    setAsyncRej(null);
    setAsyncBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      if (forceFresh) fd.append("forceFresh", "1");

      const res = await fetch("/api/imports/v2/async", {
        method: "POST",
        body: fd,
        credentials: "same-origin",
      });
      const body = (await res.json().catch(() => null)) as
        | {
            ok?: boolean;
            job?: { jobId: string; status: string; sha256: string; filename: string; created: boolean };
            error?: { code?: string; message?: string };
          }
        | null;

      const nowIso = new Date().toISOString();
      if (!res.ok || !body?.ok || !body.job) {
        const code = (body?.error?.code ?? "WRITE_FAILED") as V2Rejection["code"];
        const message = body?.error?.message ?? `Arka plan önizleme kuyruğa alınamadı (HTTP ${res.status}).`;
        setAsyncSlice(null);
        setAsyncRej({ at: nowIso, rejection: { code, message } });
        return;
      }

      const enqAt = Date.now();
      setElapsedSeconds(0);
      setAsyncSlice({
        at: nowIso,
        meta: {
          jobId: body.job.jobId,
          sha256: body.job.sha256,
          filename: body.job.filename,
          created: body.job.created,
          enqueuedAtMs: enqAt,
        },
        job: null,
        pollError: null,
      });
      // İş zaten 'succeeded' döndüyse (idempotent tekrar) ilk sorguyu hemen yap.
      if (body.job.status === "succeeded") {
        await pollJobOnce(body.job.jobId);
      }
    } catch (err) {
      const nowIso = new Date().toISOString();
      const overLimit = file.size > 50 * 1024 * 1024;
      setAsyncSlice(null);
      setAsyncRej({
        at: nowIso,
        rejection: overLimit
          ? {
              code: "TOO_LARGE",
              message: "Dosya 50 MB sınırını aşıyor. Dosyayı bölüp parça parça yükleyin.",
              detail: `${file.size} bayt`,
            }
          : {
              code: "WRITE_FAILED",
              message: "Arka plan önizleme isteği gönderilemedi. Ağ bağlantısını kontrol edip tekrar deneyin.",
              detail: err instanceof Error ? err.message : undefined,
            },
      });
    } finally {
      setAsyncBusy(false);
    }
  };

  const handleCancelQueued = async () => {
    if (!asyncSlice) return;
    const targetId = asyncSlice.meta.jobId;
    setAsyncBusy(true);
    try {
      const res = await fetch(`/api/imports/v2/async?jobId=${encodeURIComponent(targetId)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (res.ok) {
        const nowIso = new Date().toISOString();
        setAsyncSlice((prev) =>
          prev && prev.meta.jobId === targetId
            ? {
                ...prev,
                at: nowIso,
                pollError: null,
                job: {
                  id: targetId,
                  jobType: "excel_import",
                  status: "cancelled",
                  attempts: prev.job?.attempts ?? 0,
                  maxAttempts: prev.job?.maxAttempts ?? 3,
                  progressDone: prev.job?.progressDone ?? 0,
                  progressTotal: prev.job?.progressTotal ?? null,
                  progressPercent: prev.job?.progressPercent ?? null,
                  lastError: "Kullanıcı tarafından önizleme kuyruğundan iptal edildi.",
                  deadLetterReason: null,
                  createdAt: prev.job?.createdAt ?? nowIso,
                  startedAt: prev.job?.startedAt ?? null,
                  heartbeatAt: prev.job?.heartbeatAt ?? null,
                  finishedAt: nowIso,
                  queuedAgeSeconds: prev.job?.queuedAgeSeconds ?? elapsedSeconds,
                  staleRunningSeconds: null,
                  retryInSeconds: 0,
                  workerHealth: "terminal_error",
                  previewReport: null,
                },
              }
            : prev,
        );
      } else {
        await pollJobOnce(targetId);
      }
    } finally {
      setAsyncBusy(false);
    }
  };

  const handleSwitchToSync = () => {
    if (!file) {
      setNoFileMsg("Önce bir .xlsx dosyası seçin.");
      return;
    }
    setAsyncRej(null);
    previewFormRef.current?.requestSubmit();
  };

  // En son hangi eylem (senkron preview, senkron confirm, async ret, async rapor) konuştuysa o geçerli olur.
  const candidates: Array<{ at: string; state: V2FlowState; report?: AnyPreviewReport }> = [];
  if (preview.phase !== "idle") {
    candidates.push({
      at: preview.at,
      state: preview,
      report: preview.phase === "previewed" ? preview.report : undefined,
    });
  }
  if (confirm.phase !== "idle") {
    candidates.push({ at: confirm.at, state: confirm });
  }
  if (asyncRej) {
    candidates.push({
      at: asyncRej.at,
      state: { phase: "rejected", rejection: asyncRej.rejection, at: asyncRej.at },
    });
  }
  if (asyncSlice?.job?.status === "succeeded" && asyncSlice.job.previewReport) {
    candidates.push({
      at: asyncSlice.at,
      state: { phase: "previewed", report: asyncSlice.job.previewReport, at: asyncSlice.at },
      report: asyncSlice.job.previewReport,
    });
  }
  candidates.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const latestEntry = candidates.length > 0 ? candidates[candidates.length - 1] : null;
  const latest: V2FlowState = latestEntry?.state ?? IDLE;

  // En güncel geçerli önizleme raporu (senkron veya async tamamlanmış rapor).
  const latestPreviewEntry = [...candidates].reverse().find((x) => x.report !== undefined);
  const activeReport: AnyPreviewReport | null = latestPreviewEntry?.report ?? null;

  const previewedName = activeReport?.filename ?? null;
  const fileChangedSincePreview = previewedName != null && file != null && file.name !== previewedName;
  const showAsyncCard =
    asyncSlice !== null &&
    latest.phase !== "imported" &&
    !(preview.phase !== "idle" && preview.at > asyncSlice.at);
  const isLargeFile = file !== null && file.size >= LARGE_FILE_RECOMMEND_BYTES;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" id="v2-file-picker">
        <input
          type="file" accept=".xlsx" data-testid="v2-file"
          onChange={(e) => {
            const picked = e.target.files?.[0] ?? null;
            setFile(picked);
            setNoFileMsg(null);
          }}
          className="border border-line bg-surface-2 p-2 font-mono text-xs text-tone-1 file:mr-3 file:border-0 file:bg-surface-3 file:px-2 file:py-1 file:font-mono file:text-xs file:text-tone-1"
        />
        <form ref={previewFormRef} action={previewAction} onSubmit={attach} id="v2-preview-form" className="contents">
          <input type="file" name="file" className="hidden" tabIndex={-1} aria-hidden="true" />
          <Submit label="ÖNİZLE" pending="ÇÖZÜMLENİYOR…" className="button-ghost" />
        </form>
        <button
          type="button"
          data-testid="v2-async-preview-btn"
          disabled={asyncBusy}
          onClick={() => void startAsyncPreview(false)}
          className="button-ghost px-3 py-2 text-xs disabled:opacity-50"
        >
          {asyncBusy ? "KUYRUĞA ALINIYOR…" : "ARKA PLANDA ÇÖZÜMLE (ASYNC)"}
        </button>
        <span className="font-mono text-[10px] text-tone-3">
          {file ? `${file.name} · ${(file.size / 1024).toFixed(0)} KB · ` : ""}yalnız .xlsx · en çok 50 MB · 100.000 satır · önizleme hiçbir şey yazmaz
        </span>
      </div>

      {isLargeFile && !showAsyncCard ? (
        <p className="font-mono text-[11px]" style={{ color: "var(--accent)" }} data-testid="v2-large-file-hint">
          Büyük çalışma kitabı seçildi ({(file.size / 1048576).toFixed(1)} MB) — HTTP zaman aşımına takılmamak için{" "}
          <strong>ARKA PLANDA ÇÖZÜMLE (ASYNC)</strong> seçeneği önerilir.
        </p>
      ) : null}

      {noFileMsg ? <p className="font-mono text-[11px]" style={{ color: "var(--warn)" }}>{noFileMsg}</p> : null}

      {showAsyncCard && asyncSlice ? (
        <V2AsyncStatusCard
          meta={asyncSlice.meta}
          job={asyncSlice.job}
          elapsedSeconds={elapsedSeconds}
          pollError={asyncSlice.pollError}
          busy={asyncBusy}
          onRefresh={() => void pollJobOnce(asyncSlice.meta.jobId)}
          onRetryAsync={() => void startAsyncPreview(true)}
          onSwitchToSync={handleSwitchToSync}
          onCancelQueued={() => void handleCancelQueued()}
        />
      ) : null}

      {latest.phase === "rejected" ? (
        <div role="alert" data-testid="v2-rejection" className="border px-3 py-2" style={{ borderColor: "var(--neg)", background: "color-mix(in srgb, var(--neg) 8%, transparent)", borderRadius: "var(--radius)" }}>
          <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] uppercase" style={{ color: "var(--neg)" }}>
            <Badge tone="red">İŞLEM ENGELİ</Badge>
            <span>{latest.rejection.code}</span>
            <span style={{ color: "var(--text-3)" }}>· hiçbir kayıt yazılmadı</span>
          </div>
          <p className="mt-1 text-sm">{latest.rejection.message}</p>
          {latest.rejection.detail ? <p className="mt-1 font-mono text-[10px]" style={{ color: "var(--text-3)" }}>{latest.rejection.detail}</p> : null}
        </div>
      ) : null}

      {activeReport && latest.phase !== "imported" ? (
        <div className="space-y-3 border-t pt-3" style={{ borderColor: "var(--line)" }}>
          <Preview report={activeReport} />
          {/* 7. adım — kullanıcı onayı. Aynı dosya, önizlemenin sha256'sı gizli alanda. */}
          <form action={confirmAction} onSubmit={attach} className="flex flex-wrap items-center gap-2" id="v2-confirm-form">
            <input type="file" name="file" className="hidden" tabIndex={-1} aria-hidden="true" />
            <input type="hidden" name="expectedSha256" value={activeReport.sha256} />
            <Submit label="ONAYLA VE İÇE AKTAR" pending="YAZILIYOR — TEK İŞLEM…" className="button-primary" />
            <span className="font-mono text-[10px] text-tone-3">
              {fileChangedSincePreview
                ? `seçili dosya (${file?.name}) önizlenen dosyadan (${previewedName}) farklı — önce yeniden önizleyin`
                : "önizlenen dosya tek bir veritabanı işleminde yazılır; hata olursa hiçbir şey değişmez"}
            </span>
          </form>
        </div>
      ) : null}

      {latest.phase === "imported" ? (() => {
        const matchedPreview = activeReport && activeReport.sha256 === latest.outcome.sha256 ? activeReport : null;
        const parity = matchedPreview ? verifyPreviewCommitParity(matchedPreview, latest.outcome) : null;
        const totalInserted = Object.values(latest.outcome.perTable).reduce((n, t) => n + t.inserted, 0);
        const totalUpdated = Object.values(latest.outcome.perTable).reduce((n, t) => n + t.updated, 0);
        return (
          <div className="space-y-2 border px-3 py-2" style={{ borderColor: "var(--pos)", background: "color-mix(in srgb, var(--pos) 8%, transparent)", borderRadius: "var(--radius)" }} data-testid="v2-import-result">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-mono text-[10px] uppercase" style={{ color: "var(--pos)" }}>İÇE AKTARILDI — TEK İŞLEM MAKBUZU</div>
              {parity ? (
                <Badge tone={parity.matches ? "green" : "amber"}>
                  {parity.matches ? "ÖNİZLEME ↔ COMMIT EŞLEŞTİ" : "FARK KONTROLÜ GEREKLİ"}
                </Badge>
              ) : null}
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              <div>
                <div className="font-mono text-[9px] uppercase text-tone-3">workbook</div>
                <a data-hard-nav="true" data-testid="v2-result-workbook-link" className="font-mono underline" href={`/data/imports/${latest.outcome.workbookId}`}>
                  {latest.outcome.workbookId.slice(0, 8)}… (detay →)
                </a>
              </div>
              <div><div className="font-mono text-[9px] uppercase text-tone-3">sha256</div><div className="truncate font-mono" data-testid="v2-result-sha">{latest.outcome.sha256}</div></div>
              <div><div className="font-mono text-[9px] uppercase text-tone-3">dosya</div><div className="truncate font-mono">{latest.outcome.filename}</div></div>
              <div><div className="font-mono text-[9px] uppercase text-tone-3">zaman</div><div className="font-mono">{latest.at.replace("T", " ").slice(0, 19)} UTC</div></div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
              <Counter k="HAZIRLIĞA YAZILAN" v={latest.outcome.rowsStaged} />
              <Counter k="ALANA YAZILAN" v={latest.outcome.rowsMapped} />
              <Counter k="İNCELEMEYE DÜŞEN" v={latest.outcome.rowsNeedsReview} tone="amber" />
              <Counter k="REDDEDİLEN" v={latest.outcome.rowsRejected} tone="red" />
              <Counter k="ÜST KAYIT ENGELLİ" v={latest.outcome.rowsBlockedByParent} tone="red" />
              <Counter k="AÇILAN İNCELEME" v={latest.outcome.reviewsOpened} tone="amber" />
            </div>
            <div className="font-mono text-[11px]" style={{ color: "var(--text-2)" }} data-testid="v2-commit-parity">
              Toplam domain yazımı: +{totalInserted} yeni · ~{totalUpdated} güncelleme ({latest.outcome.rowsMapped} satır)
              {parity ? (parity.matches ? " · önizleme sayaçlarıyla birebir mutabık" : ` · sapma: ${parity.mismatches.join("; ")}`) : ""}
            </div>
            <div className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
              {Object.entries(latest.outcome.perTable).length === 0
                ? "domain tablolarına yazılan kayıt yok"
                : Object.entries(latest.outcome.perTable).map(([t, o]) => `${t}: +${o.inserted} / ~${o.updated}`).join(" · ")}
            </div>
            <div className="flex flex-wrap items-center gap-3 pt-1 font-mono text-[11px]">
              <a
                data-hard-nav="true"
                className="underline decoration-line-strong underline-offset-2"
                href={`/data/imports/${latest.outcome.workbookId}`}
              >
                Çalışma kitabı ve sekme/hücre izi →
              </a>
              {latest.outcome.reviewsOpened > 0 ? (
                <a
                  data-hard-nav="true"
                  data-testid="v2-result-reviews-link"
                  className="underline decoration-line-strong underline-offset-2"
                  style={{ color: "var(--warn)" }}
                  href={`/data/imports/${latest.outcome.workbookId}/reviews`}
                >
                  Bu kitabın inceleme masası ({latest.outcome.reviewsOpened} açık) →
                </a>
              ) : null}
              <a className="underline" href="/data/reviews">Tüm inceleme kuyruğu</a>
            </div>
            <p className="font-mono text-[11px]" style={{ color: "var(--text-3)" }}>
              Kaynak izi: her satır <code>import_rows</code>&apos;ta ham hâliyle, her yazılan kayıt kaynak satırına ve <code>audit_logs</code> kaydına bağlı.
            </p>
          </div>
        );
      })() : null}
    </div>
  );
}
