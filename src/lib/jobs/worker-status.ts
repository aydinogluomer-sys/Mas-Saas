/**
 * Read-only runtime inspector for the unified background worker (`mas-worker`) and its
 * Windows Task Scheduler wrapper (`MAS-Background-Worker` -> `scripts/ops/mas-background-worker.cmd`).
 *
 * Boundary & GET-safety invariants:
 * - Strictly read-only: performs zero database queries, zero filesystem writes, zero network calls,
 *   zero `process.env` reads, and zero `schtasks` / PowerShell child-process spawns.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const WORKER_SCHEDULED_TASK_NAME = "MAS-Background-Worker";
export const WORKER_WRAPPER_REL_PATH = "scripts/ops/mas-background-worker.cmd";
export const WORKER_SCHEDULE_SCRIPT_REL_PATH = "scripts/ops/schedule-windows.ts";
export const DEFAULT_HEARTBEAT_STALE_SECONDS = 180;

export type WorkerLockStatus = "active" | "stale_dead_pid" | "unlocked";

export interface WorkerLockSnapshot {
  lockPath: string;
  present: boolean;
  pid: number | null;
  startedAt: string | null;
  processAlive: boolean;
  status: WorkerLockStatus;
}

export interface WorkerHeartbeatSnapshot {
  statePath: string;
  lastHeartbeatAt: string | null;
  ageSeconds: number | null;
  fresh: boolean;
  lastHourlySlot: string | null;
  lastHourlySuccessAt: string | null;
  lastDailyDate: string | null;
  lastDailySuccessAt: string | null;
  lastBatchStatus: "ok" | "partial_failure" | null;
}

export interface WorkerSchedulerConnectionInfo {
  taskName: string;
  wrapperRelativePath: string;
  wrapperPresent: boolean;
  scheduleScriptPresent: boolean;
  cadenceLabel: string;
  statusCommand: string;
  dryRunCommand: string;
  installCommand: string;
}

export interface WorkerRuntimeStatus {
  lock: WorkerLockSnapshot;
  heartbeat: WorkerHeartbeatSnapshot;
  scheduler: WorkerSchedulerConnectionInfo;
  verdict: {
    tone: "green" | "amber" | "red" | "neutral";
    label: string;
  };
}

export function isWorkerPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function readWorkerRuntimeStatus(opts?: {
  repoRoot?: string;
  runtimeDir?: string;
  lockPath?: string;
  statePath?: string;
  now?: Date;
  staleThresholdSeconds?: number;
  aliveCheck?: (pid: number) => boolean;
}): Promise<WorkerRuntimeStatus> {
  const repoRoot = path.resolve(opts?.repoRoot ?? process.cwd());
  const runtimeDir = path.resolve(opts?.runtimeDir ?? path.join(repoRoot, ".runtime"));
  const lockPath = path.resolve(opts?.lockPath ?? path.join(runtimeDir, "background-worker.lock"));
  const statePath = path.resolve(
    opts?.statePath ?? path.join(runtimeDir, "background-worker-state.json"),
  );
  const nowMs = (opts?.now ?? new Date()).getTime();
  const staleThresholdSeconds = Math.max(
    10,
    opts?.staleThresholdSeconds ?? DEFAULT_HEARTBEAT_STALE_SECONDS,
  );
  const checkAlive = opts?.aliveCheck ?? isWorkerPidAlive;

  let lockPresent = false;
  let lockPid: number | null = null;
  let lockStartedAt: string | null = null;
  let lockAlive = false;
  let lockStatus: WorkerLockStatus = "unlocked";

  try {
    const rawLock = await readFile(lockPath, "utf8");
    lockPresent = true;
    try {
      const parsed = JSON.parse(rawLock) as { pid?: unknown; startedAt?: unknown };
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        lockPid = parsed.pid;
      }
      if (typeof parsed.startedAt === "string" && parsed.startedAt.trim()) {
        lockStartedAt = parsed.startedAt;
      }
    } catch {
      lockPid = null;
    }
    lockAlive = lockPid !== null ? checkAlive(lockPid) : false;
    lockStatus = lockAlive ? "active" : "stale_dead_pid";
  } catch {
    lockPresent = false;
    lockStatus = "unlocked";
  }

  let lastHeartbeatAt: string | null = null;
  let lastHourlySlot: string | null = null;
  let lastHourlySuccessAt: string | null = null;
  let lastDailyDate: string | null = null;
  let lastDailySuccessAt: string | null = null;
  let lastBatchStatus: "ok" | "partial_failure" | null = null;

  try {
    const rawState = await readFile(statePath, "utf8");
    const parsed = JSON.parse(rawState) as Record<string, unknown>;
    if (typeof parsed.lastHeartbeatAt === "string" && parsed.lastHeartbeatAt.trim()) {
      lastHeartbeatAt = parsed.lastHeartbeatAt;
    } else if (typeof parsed.updatedAt === "string" && parsed.updatedAt.trim()) {
      lastHeartbeatAt = parsed.updatedAt;
    }
    if (typeof parsed.lastHourlySlot === "string") lastHourlySlot = parsed.lastHourlySlot;
    if (typeof parsed.lastHourlySuccessAt === "string") {
      lastHourlySuccessAt = parsed.lastHourlySuccessAt;
    }
    if (typeof parsed.lastDailyDate === "string") lastDailyDate = parsed.lastDailyDate;
    if (typeof parsed.lastDailySuccessAt === "string") {
      lastDailySuccessAt = parsed.lastDailySuccessAt;
    }
    if (parsed.lastBatchStatus === "ok" || parsed.lastBatchStatus === "partial_failure") {
      lastBatchStatus = parsed.lastBatchStatus;
    }
  } catch {
    // Missing or unreadable state file means no worker heartbeat has been recorded yet.
  }

  const parsedHbMs = lastHeartbeatAt ? Date.parse(lastHeartbeatAt) : Number.NaN;
  const ageSeconds = Number.isFinite(parsedHbMs)
    ? Math.max(0, Math.round((nowMs - parsedHbMs) / 1000))
    : null;
  const fresh = ageSeconds !== null && ageSeconds <= staleThresholdSeconds;

  const wrapperPresent = existsSync(path.join(repoRoot, WORKER_WRAPPER_REL_PATH));
  const scheduleScriptPresent = existsSync(path.join(repoRoot, WORKER_SCHEDULE_SCRIPT_REL_PATH));

  let verdict: WorkerRuntimeStatus["verdict"];
  if (lockStatus === "stale_dead_pid") {
    verdict = {
      tone: "amber",
      label: "Bayat süreç kilidi (ölü PID) — sonraki işçi başlangıcında otomatik devralınır",
    };
  } else if (lastBatchStatus === "partial_failure") {
    verdict = {
      tone: "amber",
      label: "Bakım turunda kısmi uyarı var — günlükleri inceleyin",
    };
  } else if (lockStatus === "active" && fresh) {
    verdict = {
      tone: "green",
      label: `mas-worker aktif (PID ${lockPid} · canlı nabız)`,
    };
  } else if (lockStatus === "active" && !fresh) {
    verdict = {
      tone: "amber",
      label: `mas-worker kilitli (PID ${lockPid}) — canlı nabız gecikti`,
    };
  } else if (fresh) {
    verdict = {
      tone: "green",
      label: "Son işçi turu güncel (tek-tur / gözetim modu)",
    };
  } else {
    verdict = {
      tone: "neutral",
      label: "Arka plan işçisi şu an çalışmıyor (beklemede)",
    };
  }

  return {
    lock: {
      lockPath,
      present: lockPresent,
      pid: lockPid,
      startedAt: lockStartedAt,
      processAlive: lockAlive,
      status: lockStatus,
    },
    heartbeat: {
      statePath,
      lastHeartbeatAt,
      ageSeconds,
      fresh,
      lastHourlySlot,
      lastHourlySuccessAt,
      lastDailyDate,
      lastDailySuccessAt,
      lastBatchStatus,
    },
    scheduler: {
      taskName: WORKER_SCHEDULED_TASK_NAME,
      wrapperRelativePath: WORKER_WRAPPER_REL_PATH,
      wrapperPresent,
      scheduleScriptPresent,
      cadenceLabel: "5 dakikada bir gözetim (/SC MINUTE /MO 5 · LogonType S4U · IgnoreNew)",
      statusCommand: "pnpm ops:worker:schedule -- status",
      dryRunCommand: "pnpm ops:worker:schedule -- --dry-run",
      installCommand: "pnpm ops:worker:schedule -- install --apply",
    },
    verdict,
  };
}
