// Standart Import V2 — asenkron ÖNİZLEME kuyruğu (Wave 0 / R8 & F2.2).
//
// NE YAPAR. Büyük bir .xlsx'in önizlemesi (şema tespiti + parse + dry-run sayımı) bir HTTP
// isteğinin süresini aşabilir. Bu modül dosyayı sahneleme klasörüne yazar, işi
// `background_jobs` kuyruğuna `excel_import` türünde alır; bir işçi süreci
// (scripts/ops/process-import-jobs.ts) önizlemeyi koşturur ve RAPORUNU iş satırına yazar.
// Kullanıcı raporu `GET /api/imports/v2/async?jobId=…` ile okur.
//
// NE YAPMAZ — VE NEDEN.
//   · İş YALNIZ önizler. Bu modülden eşleyicinin yazan yoluna (dryRun: false) giden bir yol
//     yoktur; yazma, mevcut senkron onay akışında kalır (data/imports/v2/actions.ts →
//     confirmV2Action): dosya yeniden yüklenir ve önizlemede gösterilen SHA ile eşleşmek
//     zorundadır.
//   · Kimlik yükten değil, işi kuyruğa alan oturumdan gelir (`background_jobs.created_by`, enqueue
//     anında oturumun kullanıcısı) ve işlenirken public.users'tan YENİDEN doğrulanır: aktif mi,
//     zorunlu parola değişikliği bekliyor mu, rolü beş katmandan biri mi, içe aktarma yetkisi var
//     mı. Biri tutmazsa iş KALICI olarak başarısız olur — varsayılan rol ya da uydurma aktör yok.
//   · Önizleme o kullanıcının veritabanı katmanında koşar (runAsUser): işçi, kullanıcının
//     okuyamayacağı bir şeyi onun adına okuyamaz. Kuyruk işlemleri (claim/complete/fail) işçinin
//     kendi kimliğiyle — rezerve 'system' hesabı, runAsSystem — denetim kaydına yazılır.
//   · Dosya yolu yükten okunmaz. Yük yalnız rastgele bir sahneleme belirteci (uuid) taşır; yol
//     sahneleme klasörünün İÇİNDE yeniden kurulur ve içeriğin SHA'sı yükteki SHA ile eşleşmek
//     zorundadır.
//   · Sahnelenmiş dosya gerçek finansal veri taşır: her TERMİNAL sonuçta (başarı, ölü mektup,
//     iptal) silinir, geçici hatada yeniden deneme için kalır; sahipsiz kalanları 24 saat sonra
//     `sweepStaleStagedFiles` temizler.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { APP_ROLES, ROLE_LABEL, canPerform, type AppRole } from "@/lib/authz/matrix";
import { runAsUser } from "@/lib/db";
import { cancelJob, completeJob, enqueueJob, failJob, reportProgress } from "@/lib/jobs/queue";
import { progressPercent } from "@/lib/jobs/rules";
import {
  UPLOAD_LIMITS, previewImport, sha256Hex, validateUploadMeta,
  type PreviewCounters, type PreviewReport, type Rejection,
} from "./service";

/** Bu kuyruğun iş türü — `background_jobs.job_type` CHECK'indeki (0081) mevcut değer. */
export const ASYNC_PREVIEW_JOB_TYPE = "excel_import" as const;

/** Sahneleme klasörü. `.gitignore`'da (data/); testler kendi geçici klasörünü verir. */
export const DEFAULT_STAGING_DIR = path.resolve(process.cwd(), "data", "uploads", "staging");

/**
 * Saklanan rapordaki her sorun listesinin üst sınırı. Önizleme ekranı da ilk 50 satırı gösterir
 * (v2-import-flow.tsx IssueList); her listenin GERÇEK uzunluğu `listTotals`'ta durur. Ayrıntının
 * tamamı onay için yapılan senkron önizlemede zaten yeniden hesaplanır.
 */
export const STORED_LIST_LIMIT = 50;

/** Sahnelenmiş dosya bu kadar eskiyse ve canlı bir iş ona bağlı değilse süpürülür. */
export const STAGED_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Aynı kullanıcı + aynı SHA-256 için yakın zamanda başarıyla tamamlanmış (ve ardından hiçbir yeni
 * çalışma kitabı içe aktarılmamış) önizleme işinin yeniden kullanılacağı pencere (saniye).
 */
export const RECENT_SUCCEEDED_REUSE_SECONDS = 15 * 60;

/** Kuyrukta bu süreden uzun bekleyen iş için UI'da "işçi bekliyor / durmuş olabilir" uyarısı gösterilir. */
export const IMPORT_QUEUE_WARN_SECONDS = 15;

/**
 * `running` durumundaki bir `excel_import` işi bu süreden uzun kalp atışı üretmediyse işçi süreci
 * yarıda kesilmiş sayılır: UI kurtarma bilgisini gösterir ve `reapStuckImportPreviewJobs` işi kurtarır.
 */
export const IMPORT_STALE_RUNNING_SECONDS = 120;

/**
 * Yeniden deneme hakkı. Önizlemenin yan etkisi yoktur — yeniden denemek hiçbir kaydı ikinci kez
 * yazamaz; dosyanın kendisinden kaynaklanan hatalar zaten kalıcı sayılır ve deneme harcamaz.
 */
export const PREVIEW_MAX_ATTEMPTS = 3;

const STAGED_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** İncelenmemiş katmanın adlandırması (`<sha256>.xlsx`). Yeni kod bu adı hiç üretmez. */
const LEGACY_STAGED_NAME = /^[0-9a-f]{64}\.xlsx$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * İş yükü — sınırda Zod ile doğrulanır. 0108 ile `background_jobs` zarfı (`payload`, `created_by`,
 * `job_type`, `dedupe_key`, `created_at`) veritabanında değişmezlik bekçisiyle kilitlenmiştir;
 * savunma derinliği olarak yine de içindeki hiçbir şey kimlik ya da yol olarak kullanılmaz.
 */
const payloadSchema = z.object({
  filename: z.string().trim().min(1).max(UPLOAD_LIMITS.maxFilenameLength),
  fileSha256: z.string().regex(SHA256_HEX),
  stagedFile: z.string().regex(STAGED_TOKEN),
});

/** Sahneleme klasörü içindeki tek dosya yolu; belirteç doğrulanmadan yol kurulmaz. */
function stagedPath(stagingDir: string, token: string): string {
  if (!STAGED_TOKEN.test(token)) throw new Error("Geçersiz sahneleme belirteci");
  const dir = path.resolve(stagingDir);
  const p = path.resolve(dir, `${token}.xlsx`);
  if (path.dirname(p) !== dir) throw new Error("Sahneleme yolu klasörün dışına çıkıyor");
  return p;
}

async function removeStaged(p: string | null): Promise<void> {
  if (!p) return;
  await unlink(p).catch(() => undefined);
}

/* ── Kuyruğa alma ve idempotensi ──────────────────────────────────────────────────────── */

export interface EnqueueAsyncPreviewResult {
  jobId: string;
  status: string;
  sha256: string;
  filename: string;
  /** false: bu kullanıcının aynı dosya için canlı veya güncel tamamlanmış bir önizleme işi zaten vardı; o döndü. */
  created: boolean;
}

export interface EnqueueAsyncPreviewOptions {
  stagingDir?: string;
  /** true ise yakın zamanlı `succeeded` önbelleği atlanır (canlı `queued`/`running`/`failed` tekilleştirmesi korunur). */
  forceFresh?: boolean;
  reuseSucceededWindowSeconds?: number;
}

type MinimalQueryPool = {
  query?: (
    sql: string,
    params?: unknown[],
  ) => Promise<{ rowCount?: number | null; rows?: Array<{ id: string; status: string }> } | undefined>;
};

async function findReusablePreviewJob(
  pool: Pool,
  dedupeKey: string,
  actorId: string,
  reuseWindowSeconds: number,
): Promise<{ id: string; status: string } | null> {
  const queryFn = (pool as unknown as MinimalQueryPool | null | undefined)?.query;
  if (typeof queryFn !== "function") return null;
  const res = await queryFn.call(
    pool,
    `select j.id::text as id, j.status
       from public.background_jobs j
      where j.dedupe_key = $1
        and j.job_type = $2
        and j.created_by = $3::uuid
        and (
          j.status in ('queued', 'running', 'failed')
          or (
            j.status = 'succeeded'
            and j.result is not null
            and j.finished_at >= now() - ($4 || ' seconds')::interval
            and not exists (
              select 1
                from public.source_workbooks w
               where w.imported_at >= coalesce(j.started_at, j.created_at)
            )
          )
        )
      order by
        case when j.status in ('queued', 'running', 'failed') then 0 else 1 end,
        j.created_at desc
      limit 1`,
    [dedupeKey, ASYNC_PREVIEW_JOB_TYPE, actorId, String(Math.max(1, Math.floor(reuseWindowSeconds)))],
  );
  if (!res || typeof res.rowCount !== "number" || res.rowCount < 1 || !res.rows?.[0]) {
    return null;
  }
  const row = res.rows[0];
  return { id: row.id, status: row.status };
}

export async function enqueueAsyncWorkbookPreview(
  pool: Pool,
  buf: Buffer,
  filename: string,
  actorId: string,
  opts: EnqueueAsyncPreviewOptions = {},
): Promise<{ ok: true; result: EnqueueAsyncPreviewResult } | { ok: false; rejection: Rejection }> {
  const name = filename.trim();
  const meta = validateUploadMeta({ name, size: buf.length });
  if (meta) return { ok: false, rejection: meta };
  // service.ts openWorkbook'un ilk denetimi, bayt diske yazılmadan önce: ZIP olmayan bir şey
  // .xlsx değildir ve sahneleme klasörüne hiç girmez.
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    return { ok: false, rejection: {
      code: "CORRUPT_XLSX",
      message: "Dosya geçerli bir .xlsx değil (ZIP imzası yok). Excel'den 'Farklı Kaydet → .xlsx' ile kaydedin.",
      detail: `ilk baytlar: ${buf.subarray(0, 4).toString("hex")}`,
    } };
  }

  const sha256 = sha256Hex(buf);
  const dedupeKey = `v2_preview_${actorId}_${sha256}`;
  const reuseWindow = opts.reuseSucceededWindowSeconds ?? RECENT_SUCCEEDED_REUSE_SECONDS;

  if (!opts.forceFresh) {
    const reusable = await findReusablePreviewJob(pool, dedupeKey, actorId, reuseWindow);
    if (reusable) {
      return {
        ok: true,
        result: {
          jobId: reusable.id,
          status: reusable.status,
          sha256,
          filename: name,
          created: false,
        },
      };
    }
  }

  const stagingDir = opts.stagingDir ?? DEFAULT_STAGING_DIR;
  await mkdir(stagingDir, { recursive: true });
  const stagedFile = randomUUID();
  const filePath = stagedPath(stagingDir, stagedFile);
  // Dosya İŞTEN ÖNCE ve kendine ait adla yazılır: iş satırı görünür olduğunda dosya tamdır, ve
  // iki iş asla aynı dosyayı paylaşmaz (birinin silmesi diğerini kırmaz). `wx`: üzerine yazmaz.
  await writeFile(filePath, buf, { flag: "wx" });

  let enq: Awaited<ReturnType<typeof enqueueJob>>;
  try {
    enq = await enqueueJob(pool, {
      jobType: ASYNC_PREVIEW_JOB_TYPE,
      payload: { filename: name, fileSha256: sha256, stagedFile },
      priority: 50,
      // Kullanıcı başına: aynı dosyayı iki kişi yüklerse ikisinin de kendi işi ve raporu olur
      // (rapor yalnız sahibine gösterilir; başkasının işini döndürmek onu okunamaz kılardı).
      dedupeKey,
      maxAttempts: PREVIEW_MAX_ATTEMPTS,
    }, actorId);
  } catch (e) {
    await removeStaged(filePath);
    throw e;
  }
  // Canlı bir iş zaten var: o iş kendi dosyasını taşıyor, bu kopya kimseye ait değil.
  if (!enq.created) await removeStaged(filePath);

  return {
    ok: true,
    result: { jobId: enq.job.id, status: enq.job.status, sha256, filename: name, created: enq.created },
  };
}

/* ── İşleme (işçi) ────────────────────────────────────────────────────────────────────── */

/** Saklanan rapor: önizleme raporu, listeleri STORED_LIST_LIMIT ile kesilmiş ve gerçek uzunluklarıyla. */
export type StoredPreviewReport = PreviewReport & {
  listTotals: { [K in keyof PreviewReport["lists"]]: number };
};

export function compactPreviewReport(report: PreviewReport, limit = STORED_LIST_LIMIT): StoredPreviewReport {
  const l = report.lists;
  const cap = <T>(xs: readonly T[]): T[] => xs.slice(0, limit);
  return {
    ...report,
    lists: {
      unsupportedFields: cap(l.unsupportedFields),
      unknownSheets: cap(l.unknownSheets),
      nonTryFinance: cap(l.nonTryFinance),
      duplicateSuspects: cap(l.duplicateSuspects),
      missingRequired: cap(l.missingRequired),
      formulaErrors: cap(l.formulaErrors),
      mergedCells: cap(l.mergedCells),
      // En çok veri sayfası kadar (17); onay kararı için tamamı gerekir, kesilmez.
      forbiddenSheets: [...l.forbiddenSheets],
    },
    listTotals: {
      unsupportedFields: l.unsupportedFields.length,
      unknownSheets: l.unknownSheets.length,
      nonTryFinance: l.nonTryFinance.length,
      duplicateSuspects: l.duplicateSuspects.length,
      missingRequired: l.missingRequired.length,
      formulaErrors: l.formulaErrors.length,
      mergedCells: l.mergedCells.length,
      forbiddenSheets: l.forbiddenSheets.length,
    },
  };
}

export interface AsyncPreviewWorkerDeps {
  /** Rol kapsamlı havuz (getPool()). Kuyruk işlemleri çağıranın runAsSystem bağlamında koşar. */
  pool: Pool;
  /**
   * Katmansız havuz (getRawPool()) — yalnız kimlik okuması için. public.users bir katmana
   * geçmiş bağlantıdan yalnız KENDİ satırını gösterir (0058 users_self_read); işçi henüz
   * kimin adına çalışacağını bilmediği için bu okuma, oturum aramasıyla aynı yoldan yapılır.
   */
  identityPool: Pick<Pool, "query">;
  /** İşçinin denetim kimliği: rezerve 'system' hesabı (scripts/db/seed-system-actor.ts). */
  systemActorId: string;
  stagingDir?: string;
}

export interface AsyncPreviewOutcome {
  jobId: string;
  /**
   * succeeded   → rapor iş satırına yazıldı
   * failed      → geçici hata; deneme hakkı varsa yeniden kuyruğa döner
   * dead_letter → kalıcı hata (dosya, kimlik ya da yük); sebebi iş satırında
   * skipped     → iş bu türde değil ya da 'running' değil; DOKUNULMADI
   */
  outcome: "succeeded" | "failed" | "dead_letter" | "skipped";
  error?: string;
  counters?: PreviewCounters;
}

type Enqueuer = { ok: true; user: { id: string; role: AppRole } } | { ok: false; reason: string };

const isAppRole = (v: string): v is AppRole => (APP_ROLES as readonly string[]).includes(v);

/** İşi kuyruğa alan kişi, BUGÜNKÜ haliyle. Her olumsuz cevap işi kalıcı olarak düşürür. */
async function resolveEnqueuer(identityPool: Pick<Pool, "query">, createdBy: string | null): Promise<Enqueuer> {
  if (!createdBy) {
    return { ok: false, reason: "İşi kuyruğa alan kullanıcı kaydı yok (created_by boş); önizleme kimsenin adına koşturulmaz." };
  }
  const r = await identityPool.query<{ id: string; role: string; is_active: boolean; must_change_password: boolean }>(
    `select id, role, is_active, must_change_password from public.users where id = $1`, [createdBy]);
  if (r.rowCount !== 1) return { ok: false, reason: "İşi kuyruğa alan kullanıcı bulunamadı." };
  const u = r.rows[0];
  if (!u.is_active) return { ok: false, reason: "İşi kuyruğa alan kullanıcı pasif; önizleme onun adına koşturulmadı." };
  if (u.must_change_password) {
    return { ok: false, reason: "İşi kuyruğa alan kullanıcı zorunlu parola değişikliği bekliyor; önizleme koşturulmadı." };
  }
  if (!isAppRole(u.role)) return { ok: false, reason: `İşi kuyruğa alan kullanıcının rolü tanınmıyor ('${u.role}').` };
  if (!canPerform(u.role, "import_workbook_v2")) {
    return { ok: false, reason: `İşi kuyruğa alan kullanıcının katmanı (${ROLE_LABEL[u.role]}) içe aktarma yapamaz.` };
  }
  return { ok: true, user: { id: u.id, role: u.role } };
}

/**
 * Kuyruktan alınmış ('running') TEK bir önizleme işini işler.
 *
 * Fırlatmaz — yalnız kuyruğun kendisi (failJob) başarısız olursa hata yukarı çıkar; o durumda
 * iş 'running' kalır ve bayat işleri toplayan süpürme (reapStuckImportPreviewJobs) onu kurtarır.
 */
export async function processAsyncWorkbookPreviewJob(
  deps: AsyncPreviewWorkerDeps,
  jobId: string,
): Promise<AsyncPreviewOutcome> {
  const { pool, systemActorId } = deps;
  const stagingDir = deps.stagingDir ?? DEFAULT_STAGING_DIR;

  const jobRes = await pool.query<{ id: string; created_by: string | null; payload: unknown }>(
    `select id, created_by, payload from public.background_jobs
      where id = $1 and job_type = $2 and status = 'running'`,
    [jobId, ASYNC_PREVIEW_JOB_TYPE]);
  if (jobRes.rowCount !== 1) {
    return { jobId, outcome: "skipped", error: "İş bulunamadı, türü farklı ya da 'running' değil — dokunulmadı." };
  }
  const job = jobRes.rows[0];

  let stagedFilePath: string | null = null;
  const fail = async (message: string, permanent: boolean): Promise<AsyncPreviewOutcome> => {
    const decision = await failJob(pool, jobId, message, systemActorId, permanent);
    if (decision?.status === "dead_letter") await removeStaged(stagedFilePath);
    return { jobId, outcome: decision?.status ?? "skipped", error: message };
  };

  const payload = payloadSchema.safeParse(job.payload);
  if (!payload.success) {
    return fail(
      "İş yükü geçersiz (eski biçimli ya da düzenlenmiş bir iş: dosya adı, SHA ve sahneleme belirteci " +
        "zorunlu). Dosyayı yeniden yükleyin.",
      true,
    );
  }
  const p = payload.data;
  stagedFilePath = stagedPath(stagingDir, p.stagedFile);

  try {
    const who = await resolveEnqueuer(deps.identityPool, job.created_by);
    if (!who.ok) return await fail(who.reason, true);

    let buf: Buffer;
    try {
      buf = await readFile(stagedFilePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        stagedFilePath = null;
        return await fail("Sahnelenen dosya bulunamadı (silinmiş ya da hiç yazılmamış). Dosyayı yeniden yükleyin.", true);
      }
      throw e;
    }
    if (sha256Hex(buf) !== p.fileSha256) {
      return await fail("Sahnelenen dosyanın SHA256 özeti iş kaydındakiyle uyuşmuyor; önizlenmedi.", true);
    }
    await reportProgress(pool, jobId, 1, 3);

    // Kullanıcının katmanında, salt-okunur: previewImport yalnız import_external_keys OKUR.
    const preview = await runAsUser(who.user, async () => {
      const client = await pool.connect();
      try {
        return await previewImport(client, buf, p.filename, who.user.id, { role: who.user.role });
      } finally {
        client.release();
      }
    });
    if (!preview.ok) {
      const r = preview.rejection;
      return await fail(`${r.code}: ${r.message}${r.detail ? ` (${r.detail})` : ""}`, true);
    }
    await reportProgress(pool, jobId, 2, 3);

    await completeJob(pool, jobId, systemActorId, compactPreviewReport(preview.report));
    await removeStaged(stagedFilePath);
    return { jobId, outcome: "succeeded", counters: preview.report.counters };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e), false);
  }
}

/* ── İşçi Çökme / Yeniden Başlatma Kurtarması ve İptal ────────────────────────────────── */

export interface ReapStuckImportPreviewResult {
  requeuedJobIds: string[];
  deadLetteredJobIds: string[];
}

/**
 * İşçi çalışırken süreç yarıda kesildiğinde (`status = 'running'` ve `heartbeat_at`/`started_at`
 * bayatlamışsa) `excel_import` önizleme işlerini güvenle kurtarır:
 *   · Deneme hakkı kalanlar (`attempts < max_attempts`) `queued` durumuna döndürülür; sahnelenen
 *     dosya korunur ki sonraki işçi turu kaldığı yerden önizlemeyi tamamlasın.
 *   · Deneme hakkını tüketmiş olanlar (`attempts >= max_attempts` — ör. süreci her seferinde OOM
 *     ile düşüren bozuk bir girdi) sonsuz çökme döngüsüne girmemesi için `dead_letter` durumuna
 *     alınır ve sahnelenen geçici dosyaları anında temizlenir.
 */
export async function reapStuckImportPreviewJobs(
  pool: Pool,
  systemActorId: string | null,
  opts: { olderThanSeconds?: number; stagingDir?: string } = {},
): Promise<ReapStuckImportPreviewResult> {
  const secs = String(Math.max(1, Math.floor(opts.olderThanSeconds ?? IMPORT_STALE_RUNNING_SECONDS)));
  const stagingDir = opts.stagingDir ?? DEFAULT_STAGING_DIR;

  const exhaustedMsg = "İşçi süreç kesintisi sonrası deneme hakkı doldu; iş ölü mektup kuyruğuna alındı.";
  const exhaustedRes = await pool.query<{
    id: string;
    attempts: number | string;
    max_attempts: number | string;
    staged_token: string | null;
  }>(
    `update public.background_jobs j
        set status = 'dead_letter',
            finished_at = now(),
            dead_lettered_at = now(),
            last_error = $3,
            dead_letter_reason = $4
      where j.job_type = $1
        and j.status = 'running'
        and j.attempts >= j.max_attempts
        and coalesce(j.heartbeat_at, j.started_at, j.created_at) < now() - ($2 || ' seconds')::interval
      returning j.id::text as id, j.attempts, j.max_attempts, j.payload->>'stagedFile' as staged_token`,
    [
      ASYNC_PREVIEW_JOB_TYPE,
      secs,
      exhaustedMsg,
      `Deneme hakkı bitti (çöken işçi kurtarması): ${exhaustedMsg}`,
    ],
  );

  const deadLetteredJobIds: string[] = [];
  for (const row of exhaustedRes.rows ?? []) {
    deadLetteredJobIds.push(row.id);
    if (row.staged_token && STAGED_TOKEN.test(row.staged_token)) {
      await removeStaged(stagedPath(stagingDir, row.staged_token));
    }
    await audit(pool, {
      actor: systemActorId,
      action: "dead_letter_stuck_import_preview",
      entityTable: "background_jobs",
      entityId: row.id,
      before: { status: "running", attempts: Number(row.attempts) },
      after: {
        status: "dead_letter",
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        olderThanSeconds: Number(secs),
        stagedRemoved: true,
        automated: true,
      },
    });
  }

  const requeueMsg = "İşçi yanıt vermedi (bayat kilit/heartbeat), önizleme işi yeniden kuyruğa alındı";
  const requeuedRes = await pool.query<{
    id: string;
    attempts: number | string;
    max_attempts: number | string;
  }>(
    `update public.background_jobs j
        set status = 'queued',
            next_run_at = now(),
            last_error = $3
      where j.job_type = $1
        and j.status = 'running'
        and j.attempts < j.max_attempts
        and coalesce(j.heartbeat_at, j.started_at, j.created_at) < now() - ($2 || ' seconds')::interval
      returning j.id::text as id, j.attempts, j.max_attempts`,
    [ASYNC_PREVIEW_JOB_TYPE, secs, requeueMsg],
  );

  const requeuedJobIds: string[] = [];
  for (const row of requeuedRes.rows ?? []) {
    requeuedJobIds.push(row.id);
    await audit(pool, {
      actor: systemActorId,
      action: "reap_stuck_import_preview",
      entityTable: "background_jobs",
      entityId: row.id,
      before: { status: "running", attempts: Number(row.attempts) },
      after: {
        status: "queued",
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        olderThanSeconds: Number(secs),
        automated: true,
      },
    });
  }

  return { requeuedJobIds, deadLetteredJobIds };
}

export type CancelAsyncPreviewOutcome =
  | { ok: true; jobId: string; status: "cancelled" }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "not_cancelable"; status: string };

/**
 * Henüz işçi tarafından alınmamış (`queued`) bir önizleme işini iptal eder ve sahnelenen geçici
 * dosyasını temizler. İş zaten `running` veya terminal durumdaysa 409 (`not_cancelable`) döner.
 */
export async function cancelAsyncWorkbookPreviewJob(
  pool: Pool,
  jobId: string,
  actor: { id: string; canCancelAny: boolean },
  opts: { stagingDir?: string } = {},
): Promise<CancelAsyncPreviewOutcome> {
  const stagingDir = opts.stagingDir ?? DEFAULT_STAGING_DIR;
  const lookup = await pool.query<{ id: string; status: string; staged_token: string | null }>(
    `select id::text as id, status, payload->>'stagedFile' as staged_token
       from public.background_jobs
      where id = $1 and job_type = $2 and ($4::boolean or created_by = $3::uuid)`,
    [jobId, ASYNC_PREVIEW_JOB_TYPE, actor.id, actor.canCancelAny],
  );
  if (lookup.rowCount !== 1) return { ok: false, code: "not_found" };
  const row = lookup.rows[0];
  if (row.status !== "queued") {
    return { ok: false, code: "not_cancelable", status: row.status };
  }

  const cancelled = await cancelJob(
    pool,
    jobId,
    actor.id,
    "Kullanıcı tarafından önizleme kuyruğundan iptal edildi.",
  );
  if (!cancelled) {
    const fresh = await pool.query<{ status: string }>(
      `select status from public.background_jobs where id = $1 and job_type = $2`,
      [jobId, ASYNC_PREVIEW_JOB_TYPE],
    );
    return { ok: false, code: "not_cancelable", status: fresh.rows?.[0]?.status ?? "running" };
  }

  if (row.staged_token && STAGED_TOKEN.test(row.staged_token)) {
    await removeStaged(stagedPath(stagingDir, row.staged_token));
  }
  return { ok: true, jobId, status: "cancelled" };
}

/* ── Sahneleme süpürmesi ──────────────────────────────────────────────────────────────── */

export async function sweepStaleStagedFiles(
  pool: Pool,
  opts: { stagingDir?: string; now?: Date; maxAgeMs?: number } = {},
): Promise<{ removed: number; kept: number }> {
  const stagingDir = opts.stagingDir ?? DEFAULT_STAGING_DIR;
  const now = (opts.now ?? new Date()).getTime();
  const maxAgeMs = opts.maxAgeMs ?? STAGED_FILE_MAX_AGE_MS;

  let names: string[];
  try {
    names = await readdir(stagingDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { removed: 0, kept: 0 };
    throw e;
  }

  const live = await pool.query<{ token: string | null }>(
    `select payload->>'stagedFile' as token from public.background_jobs
      where job_type = $1 and status in ('queued','running','failed')`,
    [ASYNC_PREVIEW_JOB_TYPE]);
  const liveTokens = new Set(live.rows.map((r) => r.token).filter((t): t is string => typeof t === "string"));

  let removed = 0;
  let kept = 0;
  for (const name of names) {
    const token = name.endsWith(".xlsx") ? name.slice(0, -".xlsx".length) : null;
    const ours = token !== null && STAGED_TOKEN.test(token);
    if (!ours && !LEGACY_STAGED_NAME.test(name)) continue;
    if (ours && liveTokens.has(token)) { kept++; continue; }
    const full = path.join(path.resolve(stagingDir), name);
    const age = now - (await stat(full)).mtimeMs;
    if (age < maxAgeMs) { kept++; continue; }
    await unlink(full);
    removed++;
  }
  return { removed, kept };
}

/* ── Durum, işçi sağlığı ve rapor (GET) ───────────────────────────────────────────────── */

export type AsyncWorkerHealthHint =
  | "active"
  | "queue_delayed"
  | "retry_scheduled"
  | "stale_running"
  | "terminal_ok"
  | "terminal_error";

export interface AsyncPreviewJobStatus {
  id: string;
  jobType: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  progressDone: number;
  /** Adım sayısı; bilinmiyorsa null (0 değil). */
  progressTotal: number | null;
  progressPercent: number | null;
  lastError: string | null;
  deadLetterReason: string | null;
  createdAt: string;
  startedAt: string | null;
  heartbeatAt: string | null;
  finishedAt: string | null;
  queuedAgeSeconds: number | null;
  staleRunningSeconds: number | null;
  retryInSeconds: number | null;
  workerHealth: AsyncWorkerHealthHint;
  /** Yalnız iş 'succeeded' iken dolu. */
  previewReport: StoredPreviewReport | null;
}

export function deriveAsyncWorkerHealth(input: {
  status: string;
  queuedAgeSeconds: number | null;
  staleRunningSeconds: number | null;
}): AsyncWorkerHealthHint {
  if (input.status === "succeeded") return "terminal_ok";
  if (input.status === "dead_letter" || input.status === "cancelled") return "terminal_error";
  if (input.status === "failed") return "retry_scheduled";
  if (input.status === "running") {
    if (input.staleRunningSeconds != null && input.staleRunningSeconds >= IMPORT_STALE_RUNNING_SECONDS) {
      return "stale_running";
    }
    return "active";
  }
  if (input.status === "queued") {
    if (input.queuedAgeSeconds != null && input.queuedAgeSeconds >= IMPORT_QUEUE_WARN_SECONDS) {
      return "queue_delayed";
    }
    return "active";
  }
  return "active";
}

/**
 * İşçinin `CODE: mesaj (detay)` biçiminde kaydettiği kalıcı red nedenini UI'da `v2-rejection`
 * kutusuna dönüştürebilmek için ayrıştırır.
 */
export function parseStructuredAsyncError(
  raw: string | null | undefined,
): { code: string; message: string; detail?: string } | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^Kalıcı hata:\s*/i, "").trim();
  if (!cleaned) return null;
  const match = /^([A-Z][A-Z0-9_]{2,40}):\s*(.+)$/.exec(cleaned);
  if (!match) {
    return { code: "ASYNC_PREVIEW_FAILED", message: cleaned };
  }
  const code = match[1];
  const rest = match[2].trim();
  const detailMatch = /^(.*)\s+\(([^()]+)\)$/.exec(rest);
  if (detailMatch) {
    return { code, message: detailMatch[1].trim(), detail: detailMatch[2].trim() };
  }
  return { code, message: rest };
}

/**
 * Bir önizleme işinin durumu ve raporu — yalnız işin SAHİBİNE ya da `seeAll` verilen katmana.
 */
export async function getAsyncPreviewJobStatus(
  pool: Pool,
  jobId: string,
  viewer: { id: string; seeAll: boolean },
): Promise<AsyncPreviewJobStatus | null> {
  const res = await pool.query<{
    id: string;
    job_type: string;
    status: string;
    attempts?: number | string;
    max_attempts?: number | string;
    progress_done: number | string;
    progress_total: number | string | null;
    last_error: string | null;
    dead_letter_reason?: string | null;
    created_at: string;
    started_at?: string | null;
    heartbeat_at?: string | null;
    finished_at: string | null;
    queued_age_seconds?: number | string | null;
    stale_running_seconds?: number | string | null;
    retry_in_seconds?: number | string | null;
    result: StoredPreviewReport | null;
    payload?: Record<string, unknown> | null;
  }>(
    `select id, job_type, status, attempts, max_attempts, progress_done, progress_total,
            last_error, dead_letter_reason,
            to_char(created_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI:SS') as created_at,
            to_char(started_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI:SS') as started_at,
            to_char(heartbeat_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI:SS') as heartbeat_at,
            to_char(finished_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI:SS') as finished_at,
            greatest(0, floor(extract(epoch from (now() - created_at))))::int as queued_age_seconds,
            case when status = 'running'
                 then greatest(0, floor(extract(epoch from (now() - coalesce(heartbeat_at, started_at, created_at)))))::int
                 else null end as stale_running_seconds,
            case when status in ('queued', 'failed') and next_run_at > now()
                 then ceil(extract(epoch from (next_run_at - now())))::int
                 else 0 end as retry_in_seconds,
            coalesce(result, payload -> 'result') as result
       from public.background_jobs
      where id = $1 and job_type = $2 and ($4::boolean or created_by = $3::uuid)`,
    [jobId, ASYNC_PREVIEW_JOB_TYPE, viewer.id, viewer.seeAll],
  );
  if (res.rowCount !== 1) return null;
  const row = res.rows[0];

  const done = Number(row.progress_done);
  const total = row.progress_total == null ? null : Number(row.progress_total);
  const queuedAgeSeconds = row.queued_age_seconds == null ? null : Number(row.queued_age_seconds);
  const staleRunningSeconds = row.stale_running_seconds == null ? null : Number(row.stale_running_seconds);
  const retryInSeconds = row.retry_in_seconds == null ? null : Number(row.retry_in_seconds);
  const resolvedResult =
    row.result ??
    ((row.payload as Record<string, unknown> | null | undefined)?.result as StoredPreviewReport | undefined) ??
    null;

  return {
    id: row.id,
    jobType: row.job_type,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? PREVIEW_MAX_ATTEMPTS),
    progressDone: done,
    progressTotal: total,
    progressPercent: progressPercent(done, total),
    lastError: row.last_error ?? null,
    deadLetterReason: row.dead_letter_reason ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    heartbeatAt: row.heartbeat_at ?? null,
    finishedAt: row.finished_at ?? null,
    queuedAgeSeconds,
    staleRunningSeconds,
    retryInSeconds,
    workerHealth: deriveAsyncWorkerHealth({
      status: row.status,
      queuedAgeSeconds,
      staleRunningSeconds,
    }),
    previewReport: row.status === "succeeded" ? resolvedResult : null,
  };
}
