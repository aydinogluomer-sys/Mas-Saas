// Faz 33 — the queue engine. Owns claiming, retrying, dead-lettering and progress.
//
// The engine deliberately does NOT execute jobs. It hands a claimed job to a caller and records
// what the caller reports back. Putting execution here would mean this module imports every
// importer, exporter and report generator in the system, and a queue that depends on all its
// payloads is a queue that cannot be tested without them.
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { audit } from "@/lib/audit";
import {
  JOB_TYPES, backoffSeconds, nextAfterFailure, progressPercent,
  type JobStatus, type JobType,
} from "./rules";

/** Zod at the boundary — payloads arrive from forms and route handlers, never trusted raw. */
export const enqueueSchema = z.object({
  jobType: z.enum(JOB_TYPES),
  payload: z.record(z.string(), z.unknown()).default({}),
  priority: z.number().int().min(1).max(1000).default(100),
  dedupeKey: z.string().trim().min(1).max(200).optional(),
  maxAttempts: z.number().int().min(1).max(50).default(5),
});
export type EnqueueInput = z.infer<typeof enqueueSchema>;

export interface JobRow {
  id: string;
  jobType: JobType;
  status: JobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  payload: Record<string, unknown>;
  progressDone: number;
  progressTotal: number | null;
  progressPercent: number | null;
  lastError: string | null;
  deadLetterReason: string | null;
  createdAt: string;
  nextRunAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  createdBy?: string | null;
  heartbeatAt?: string | null;
  artifactDocumentId?: string | null;
  hasInlineArtifact?: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const mapJob = (x: Record<string, unknown>): JobRow => ({
  id: x.id as string,
  jobType: x.job_type as JobType,
  status: x.status as JobStatus,
  priority: Number(x.priority),
  attempts: Number(x.attempts),
  maxAttempts: Number(x.max_attempts),
  payload: (x.payload ?? {}) as Record<string, unknown>,
  progressDone: Number(x.progress_done),
  progressTotal: x.progress_total == null ? null : Number(x.progress_total),
  progressPercent: progressPercent(
    Number(x.progress_done), x.progress_total == null ? null : Number(x.progress_total)),
  lastError: (x.last_error as string | null) ?? null,
  deadLetterReason: (x.dead_letter_reason as string | null) ?? null,
  createdAt: String(x.created_at),
  nextRunAt: String(x.next_run_at),
  startedAt: x.started_at == null ? null : String(x.started_at),
  finishedAt: x.finished_at == null ? null : String(x.finished_at),
  createdBy: x.created_by == null ? null : String(x.created_by),
  heartbeatAt: x.heartbeat_at == null ? null : String(x.heartbeat_at),
  artifactDocumentId: x.artifact_document_id == null ? null : String(x.artifact_document_id),
  hasInlineArtifact: Boolean(x.has_inline_artifact),
});

const COLS = `id, job_type, status, priority, attempts, max_attempts, payload,
              progress_done, progress_total, last_error, dead_letter_reason,
              created_at, next_run_at, started_at, finished_at, created_by,
              heartbeat_at, artifact_document_id`;

export interface JobRowWithResult extends JobRow {
  result: Record<string, unknown> | null;
}

/**
 * Legacy fallback key for pre-0108 rows (`payload.result`).
 *
 * Migration 0108 added the dedicated `background_jobs.result` (`jsonb`) column, backfilled legacy
 * `payload -> 'result'` entries, and locked the job envelope (`payload`, `created_by`, `job_type`,
 * `dedupe_key`, `created_at`) with `enforce_background_jobs_immutable_envelope`. `completeJob()`
 * now writes `result = $2::jsonb` directly in the same atomic `UPDATE` that marks the job
 * `'succeeded'`, never mutating `payload`.
 *
 * `listJobs()` omits the `result` column and defensively strips `JOB_RESULT_KEY` from `payload`
 * so the queue screen stays lightweight even if a stored report runs to tens of kilobytes.
 */
export const JOB_RESULT_KEY = "result";

/** Reads the primary `result` column with a defensive fallback to legacy `payload.result`. */
export function extractJobResult<T = Record<string, unknown>>(
  row: { result?: unknown; payload?: unknown },
): T | null {
  const fallback =
    row.payload && typeof row.payload === "object"
      ? (row.payload as Record<string, unknown>)[JOB_RESULT_KEY]
      : undefined;
  return (row.result ?? fallback ?? null) as T | null;
}

/** COLS omits `result`; `LIST_COLS` also strips any legacy `payload.result` key (see JOB_RESULT_KEY). */
const LIST_COLS = COLS.replace("payload,", `payload - '${JOB_RESULT_KEY}' as payload,`);

/**
 * Enqueue one job.
 *
 * `dedupeKey` collisions are NOT an error: re-submitting the same import returns the job that is
 * already queued. Throwing would make the caller decide whether a duplicate submit is a failure,
 * and every caller would decide differently.
 */
export async function enqueueJob(
  pool: Pool, raw: unknown, actorId: string | null,
): Promise<{ job: JobRow; created: boolean }> {
  const input = enqueueSchema.parse(raw);
  const client = await pool.connect();
  try {
    await client.query("begin");
    if (input.dedupeKey) {
      const existing = await client.query(
        `select ${COLS} from public.background_jobs
         where dedupe_key = $1 and status in ('queued','running','failed') limit 1`,
        [input.dedupeKey]);
      if (existing.rowCount) {
        await client.query("commit");
        return { job: mapJob(existing.rows[0]), created: false };
      }
    }
    const res = await client.query(
      `insert into public.background_jobs
         (job_type, payload, priority, dedupe_key, max_attempts, created_by)
       values ($1, $2::jsonb, $3, $4, $5, $6)
       returning ${COLS}`,
      [input.jobType, JSON.stringify(input.payload), input.priority,
       input.dedupeKey ?? null, input.maxAttempts, actorId]);
    const job = mapJob(res.rows[0]);
    await audit(client, {
      actor: actorId, action: "enqueue_job",
      entityTable: "background_jobs", entityId: job.id,
      after: { jobType: job.jobType, priority: job.priority, dedupeKey: input.dedupeKey ?? null },
    });
    await client.query("commit");
    return { job, created: true };
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Claim the next eligible job.
 *
 * `for update skip locked` is the whole point: two workers polling at the same moment must not
 * both claim the same row. SKIP LOCKED makes the second worker take the NEXT job instead of
 * blocking behind the first — without it, concurrency degrades to one worker with extra steps.
 */
export async function claimNextJob(
  pool: Pool, jobTypes: readonly JobType[] | null, actorId: string | null,
): Promise<JobRow | null> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = await client.query(
      `update public.background_jobs j
          set status = 'running', started_at = now(), heartbeat_at = null, attempts = attempts + 1
        where j.id = (
          select c.id from public.background_jobs c
           where c.status = 'queued'
             and c.next_run_at <= now()
             and ($1::text[] is null or c.job_type = any($1::text[]))
           order by c.priority, c.created_at
           for update skip locked
           limit 1)
      returning ${COLS}`,
      [jobTypes && jobTypes.length ? [...jobTypes] : null]);
    if (!res.rowCount) { await client.query("commit"); return null; }
    const job = mapJob(res.rows[0]);
    await audit(client, {
      actor: actorId, action: "claim_job",
      entityTable: "background_jobs", entityId: job.id,
      after: { jobType: job.jobType, attempt: job.attempts, automated: true },
    });
    await client.query("commit");
    return job;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/** Report progress & worker heartbeat. Cheap and frequent, so it takes no transaction and writes no audit row. */
export async function reportProgress(
  pool: Pool, jobId: string, done: number, total: number | null,
): Promise<void> {
  const cleanDone = Math.max(0, Math.floor(done));
  const cleanTotal = total == null ? null : Math.max(0, Math.floor(total));
  try {
    await pool.query(
      `update public.background_jobs
          set progress_done = $2,
              progress_total = coalesce($3, progress_total),
              heartbeat_at = now()
        where id = $1 and status = 'running'`,
      [jobId, cleanDone, cleanTotal],
    );
  } catch {
    await pool.query(
      `update public.background_jobs
          set progress_done = $2,
              progress_total = coalesce($3, progress_total)
        where id = $1 and status = 'running'`,
      [jobId, cleanDone, cleanTotal],
    );
  }
}

export async function completeJob(
  pool: Pool, jobId: string, actorId: string | null, result?: object,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = result === undefined
      ? await client.query(
        `update public.background_jobs
            set status = 'succeeded', finished_at = now(), last_error = null
          where id = $1 and status = 'running' returning id`, [jobId])
      : await client.query(
        `update public.background_jobs
            set status = 'succeeded', finished_at = now(), last_error = null,
                result = $2::jsonb
          where id = $1 and status = 'running' returning id`,
        [jobId, JSON.stringify(result)]);
    const completed = (res.rowCount ?? 0) > 0;
    if (completed) {
      await audit(client, {
        actor: actorId, action: "complete_job",
        entityTable: "background_jobs", entityId: jobId,
        // The result itself is not copied into the trail — only the fact that one was stored.
        after: result === undefined ? { automated: true } : { automated: true, resultStored: true },
      });
    }
    await client.query("commit");
    return completed;
  } catch (e) {
    await client.query("rollback"); throw e;
  } finally { client.release(); }
}

/**
 * Report a failure and let the retry policy decide what happens next.
 *
 * The decision is made by `nextAfterFailure` (pure, unit-tested) rather than inline SQL, so the
 * rule can be exercised without a database and the same rule governs every job type.
 */
export async function failJob(
  pool: Pool, jobId: string, error: string, actorId: string | null, permanent = false,
): Promise<{ status: "failed" | "dead_letter"; retryInSeconds: number | null } | null> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const cur = await client.query(
      `select attempts, max_attempts from public.background_jobs
        where id = $1 and status = 'running' for update`, [jobId]);
    if (!cur.rowCount) { await client.query("commit"); return null; }
    const attempts = Number(cur.rows[0].attempts);
    const maxAttempts = Number(cur.rows[0].max_attempts);
    const decision = nextAfterFailure(attempts, maxAttempts, permanent);
    const message = error.trim() === "" ? "(boş hata mesajı)" : error.slice(0, 4000);

    if (decision.status === "dead_letter") {
      await client.query(
        `update public.background_jobs
            set status = 'dead_letter', finished_at = now(), last_error = $2,
                dead_lettered_at = now(),
                dead_letter_reason = $3
          where id = $1`,
        [jobId, message,
         permanent ? `Kalıcı hata: ${message}` : `Deneme hakkı bitti (${attempts}/${maxAttempts}): ${message}`]);
    } else {
      await client.query(
        `update public.background_jobs
            set status = 'failed', finished_at = now(), last_error = $2,
                next_run_at = now() + ($3 || ' seconds')::interval
          where id = $1`,
        [jobId, message, String(decision.retryInSeconds ?? backoffSeconds(attempts))]);
    }
    await audit(client, {
      actor: actorId, action: "fail_job",
      entityTable: "background_jobs", entityId: jobId,
      after: {
        outcome: decision.status, attempts, maxAttempts, permanent,
        retryInSeconds: decision.retryInSeconds, automated: true,
      },
    });
    await client.query("commit");
    return decision;
  } catch (e) {
    await client.query("rollback"); throw e;
  } finally { client.release(); }
}

/**
 * Return a failed job to the queue once its backoff has elapsed.
 *
 * Separate from failJob because it is a different actor: failJob is the worker admitting defeat,
 * this is the scheduler noticing the wait is over.
 */
export async function requeueDueFailures(pool: Pool): Promise<number> {
  const res = await pool.query(
    `update public.background_jobs
        set status = 'queued', finished_at = null
      where status = 'failed' and next_run_at <= now() and attempts < max_attempts
      returning id`);
  return res.rowCount ?? 0;
}

/**
 * Replay a dead-lettered job — the one way out of the DLQ, and deliberately manual.
 *
 * Attempts are reset, because the operator is asserting that the CAUSE was fixed; leaving the
 * old count would dead-letter it again on the first hiccup. The audit row records who made that
 * assertion, which is the point of requiring a human.
 */
export async function replayDeadLetter(
  pool: Pool, jobId: string, actorId: string | null,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = await client.query(
      `update public.background_jobs
          set status = 'queued', attempts = 0, next_run_at = now(),
              finished_at = null, dead_lettered_at = null, dead_letter_reason = null
        where id = $1 and status = 'dead_letter' returning id`, [jobId]);
    if (res.rowCount) {
      await audit(client, {
        actor: actorId, action: "replay_dead_letter_job",
        entityTable: "background_jobs", entityId: jobId,
        after: { attemptsReset: true, manual: true },
      });
    }
    await client.query("commit");
    return (res.rowCount ?? 0) > 0;
  } catch (e) {
    await client.query("rollback"); throw e;
  } finally { client.release(); }
}

/**
 * Replay a `'dead_letter'` or `'failed'` job immediately (`-> queued`, `attempts = 0`),
 * preserving the `0108` immutable envelope (`id`, `job_type`, `created_by`, `payload`,
 * `dedupe_key`, `created_at` untouched) and recording an `audit_logs` receipt.
 */
export async function replayJob(
  pool: Pool,
  jobId: string,
  actorId: string | null,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const cur = await client.query<{ status?: string }>(
      `select status
         from public.background_jobs
        where id = $1
          and status in ('dead_letter', 'failed')
        for update`,
      [jobId],
    );
    if (!cur.rowCount) {
      await client.query("commit");
      return false;
    }
    const priorStatus = cur.rows[0]?.status === "failed" ? "failed" : "dead_letter";
    const res = await client.query(
      `update public.background_jobs
          set status = 'queued',
              attempts = 0,
              next_run_at = now(),
              finished_at = null,
              heartbeat_at = null,
              progress_done = 0,
              progress_total = null,
              last_error = null,
              dead_lettered_at = null,
              dead_letter_reason = null
        where id = $1
          and status in ('dead_letter', 'failed')
        returning id`,
      [jobId],
    );
    const replayed = (res.rowCount ?? 0) > 0;
    if (replayed) {
      await audit(client, {
        actor: actorId,
        action: priorStatus === "dead_letter" ? "replay_dead_letter_job" : "replay_failed_job",
        entityTable: "background_jobs",
        entityId: jobId,
        before: { status: priorStatus },
        after: { status: "queued", attemptsReset: true, manual: true },
      });
    }
    await client.query("commit");
    return replayed;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Cancel a `'queued'`, `'running'`, or `'failed'` job (`-> cancelled`).
 *
 * Respects `background_jobs_guard_transition` (`0081`), which permits `'running' -> 'queued'`,
 * `'failed' -> 'queued'`, and `'queued' -> 'cancelled'`, inside a single row-locked transaction so
 * no worker can claim an intermediate state, and `background_jobs_terminal_finished` (`finished_at`
 * non-null on terminal rows). `completeJob`, `failJob`, and `reportProgress` guard on
 * `status = 'running'`, so an in-flight worker finishing later can never overwrite `'cancelled'`.
 */
export async function cancelJob(
  pool: Pool,
  jobId: string,
  actorId: string | null,
  reason?: string,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const cleanReason = reason?.trim() ? reason.trim().slice(0, 500) : null;
    const cur = await client.query<{ status?: string }>(
      `select status
         from public.background_jobs
        where id = $1
          and status in ('queued', 'running', 'failed')
        for update`,
      [jobId],
    );
    if (!cur.rowCount) {
      await client.query("commit");
      return false;
    }
    const priorStatus = cur.rows[0]?.status ?? "queued";
    if (priorStatus === "running" || priorStatus === "failed") {
      await client.query(
        `update public.background_jobs
            set status = 'queued',
                finished_at = null,
                heartbeat_at = null
          where id = $1
            and status in ('running', 'failed')`,
        [jobId],
      );
    }
    const res = await client.query(
      `update public.background_jobs
          set status = 'cancelled',
              finished_at = now(),
              heartbeat_at = null,
              last_error = coalesce($2, last_error)
        where id = $1 and status = 'queued'
        returning id`,
      [jobId, cleanReason],
    );
    if (res.rowCount) {
      await audit(client, {
        actor: actorId,
        action: "cancel_job",
        entityTable: "background_jobs",
        entityId: jobId,
        before: { status: priorStatus },
        after: { status: "cancelled", manual: true, reason: cleanReason },
      });
    }
    await client.query("commit");
    return (res.rowCount ?? 0) > 0;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Return jobs whose worker died mid-run (`attempts < max_attempts -> queued`), or move them to
 * `'dead_letter'` with an explicit Turkish timeout reason when `attempts >= max_attempts`.
 */
export async function reapStuckJobs(pool: Pool, olderThanMinutes = 30): Promise<number> {
  const mins = String(Math.max(1, Math.floor(olderThanMinutes)));
  try {
    const res = await pool.query(
      `update public.background_jobs
          set status = case when attempts >= max_attempts then 'dead_letter' else 'queued' end,
              next_run_at = case when attempts >= max_attempts then next_run_at else now() end,
              finished_at = case when attempts >= max_attempts then now() else null end,
              heartbeat_at = null,
              dead_lettered_at = case when attempts >= max_attempts then now() else null end,
              dead_letter_reason = case
                when attempts >= max_attempts
                then 'Zaman aşımı (timeout): İşçi kalp atışı kesildi ve deneme hakkı tükendi (' || attempts || '/' || max_attempts || ').'
                else null
              end,
              last_error = case
                when attempts >= max_attempts
                then 'Zaman aşımı (timeout): İşçi kalp atışı kesildi ve deneme hakkı tükendi (' || attempts || '/' || max_attempts || ').'
                else 'Zaman aşımı (timeout): İşçi yanıt vermedi (heartbeat zaman aşımı), iş kuyruğa geri alındı (' || attempts || '/' || max_attempts || ').'
              end
        where status = 'running'
          and coalesce(heartbeat_at, started_at) < now() - ($1 || ' minutes')::interval
        returning id`,
      [mins],
    );
    return res.rowCount ?? 0;
  } catch {
    const res = await pool.query(
      `update public.background_jobs
          set status = 'queued', next_run_at = now(),
              last_error = 'Zaman aşımı (timeout): İşçi yanıt vermedi, iş kuyruğa geri alındı'
        where status = 'running'
          and started_at < now() - ($1 || ' minutes')::interval
        returning id`,
      [mins],
    );
    return res.rowCount ?? 0;
  }
}

/**
 * Auditable operator/scheduler reaper for stale `'running'` jobs (`running -> queued` or
 * `running -> dead_letter` when `attempts >= max_attempts`), recording an `audit_logs` receipt.
 */
export async function reapStaleRunningJobs(
  pool: Pool,
  olderThanMinutes = 30,
  actorId: string | null = null,
): Promise<number> {
  const thresholdMinutes = Math.max(1, Math.floor(olderThanMinutes));
  const client = await pool.connect();
  try {
    await client.query("begin");
    const res = await client.query<{ id: string; status?: string }>(
      `update public.background_jobs
          set status = case when attempts >= max_attempts then 'dead_letter' else 'queued' end,
              next_run_at = case when attempts >= max_attempts then next_run_at else now() end,
              finished_at = case when attempts >= max_attempts then now() else null end,
              heartbeat_at = null,
              dead_lettered_at = case when attempts >= max_attempts then now() else null end,
              dead_letter_reason = case
                when attempts >= max_attempts
                then 'Zaman aşımı (timeout): İşçi kalp atışı kesildi ve deneme hakkı tükendi (' || attempts || '/' || max_attempts || ').'
                else null
              end,
              last_error = case
                when attempts >= max_attempts
                then 'Zaman aşımı (timeout): İşçi kalp atışı kesildi ve deneme hakkı tükendi (' || attempts || '/' || max_attempts || ').'
                else 'Zaman aşımı (timeout): İşçi yanıt vermedi, iş kuyruğa geri alındı (' || attempts || '/' || max_attempts || ').'
              end
        where status = 'running'
          and coalesce(heartbeat_at, started_at) < now() - ($1 || ' minutes')::interval
        returning id::text, status`,
      [String(thresholdMinutes)],
    );
    const reapedCount = res.rowCount ?? 0;
    if (reapedCount > 0) {
      await audit(client, {
        actor: actorId,
        action: "reap_stale_running_jobs",
        entityTable: "background_jobs",
        entityId: res.rows[0]?.id ?? null,
        after: {
          olderThanMinutes: thresholdMinutes,
          reapedCount,
          reapedJobIds: res.rows.map((r) => r.id),
          requeuedJobIds: res.rows.filter((r) => r.status !== "dead_letter").map((r) => r.id),
          deadLetteredJobIds: res.rows.filter((r) => r.status === "dead_letter").map((r) => r.id),
          manual: actorId !== null,
        },
      });
    }
    await client.query("commit");
    return reapedCount;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Resolves the owning `legal_entity_id` of a background job (`CSG-04`) from its immutable payload
 * or the append-only `audit_logs` `enqueue_job` receipt.
 */
export async function resolveJobLegalEntityId(
  pool: Pick<Pool, "query">,
  jobId: string,
  payload?: Record<string, unknown> | null,
): Promise<string | null> {
  const fromPayload =
    typeof payload?.legalEntityId === "string"
      ? payload.legalEntityId.trim()
      : typeof payload?.legal_entity_id === "string"
        ? payload.legal_entity_id.trim()
        : "";
  if (UUID_PATTERN.test(fromPayload)) {
    return fromPayload;
  }
  try {
    const res = await pool.query<{ entity_id: string | null }>(
      `select coalesce(
                al.legal_entity_id::text,
                case
                  when (al.after_data->>'legalEntityId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then al.after_data->>'legalEntityId'
                  when (al.after_data->>'legal_entity_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then al.after_data->>'legal_entity_id'
                  else null
                end
              ) as entity_id
         from public.audit_logs al
        where al.entity_table = 'background_jobs'
          and al.entity_id = $1
          and al.action = 'enqueue_job'
        order by al.created_at asc, al.id asc
        limit 1`,
      [jobId],
    );
    const candidate = res.rows[0]?.entity_id ?? null;
    return candidate && UUID_PATTERN.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export async function listJobs(pool: Pool, limit = 100): Promise<JobRow[]> {
  try {
    const res = await pool.query(
      `select ${LIST_COLS},
              (jsonb_typeof(result) = 'object' and (result->>'inlineBase64') is not null) as has_inline_artifact
         from public.background_jobs
        order by case status when 'dead_letter' then 0 when 'running' then 1
                             when 'failed' then 2 when 'queued' then 3 else 4 end,
                 created_at desc
        limit $1`,
      [limit],
    );
    return res.rows.map(mapJob);
  } catch {
    const res = await pool.query(
      `select ${LIST_COLS} from public.background_jobs
        order by case status when 'dead_letter' then 0 when 'running' then 1
                             when 'failed' then 2 when 'queued' then 3 else 4 end,
                 created_at desc
        limit $1`,
      [limit],
    );
    return res.rows.map(mapJob);
  }
}

export async function loadJobWithResult(
  pool: Pool, jobId: string,
): Promise<JobRowWithResult | null> {
  const res = await pool.query(
    `select ${COLS}, result from public.background_jobs where id = $1`,
    [jobId],
  );
  if (!res.rowCount) return null;
  const row = res.rows[0] as Record<string, unknown>;
  return {
    ...mapJob(row),
    result: extractJobResult<Record<string, unknown>>(row),
  };
}

export async function loadQueueHealth(pool: Pool) {
  const res = await pool.query(
    `select job_type, status, job_count, oldest_created_at, max_attempts_used, avg_seconds
       from public.background_job_queue_health order by job_type, status`);
  return res.rows.map((x) => ({
    jobType: x.job_type as JobType,
    status: x.status as JobStatus,
    jobCount: Number(x.job_count),
    oldestCreatedAt: x.oldest_created_at as string | null,
    maxAttemptsUsed: x.max_attempts_used == null ? null : Number(x.max_attempts_used),
    // NULL stays NULL: "nothing has finished yet" is not "it takes zero seconds".
    avgSeconds: x.avg_seconds == null ? null : Number(x.avg_seconds),
  }));
}

/** Exported for the gate and for callers that need a client-scoped enqueue inside a transaction. */
export async function enqueueOnClient(
  client: PoolClient, input: EnqueueInput, actorId: string | null,
): Promise<string> {
  const res = await client.query(
    `insert into public.background_jobs
       (job_type, payload, priority, dedupe_key, max_attempts, created_by)
     values ($1, $2::jsonb, $3, $4, $5, $6) returning id`,
    [input.jobType, JSON.stringify(input.payload), input.priority,
     input.dedupeKey ?? null, input.maxAttempts, actorId]);
  return res.rows[0].id as string;
}
