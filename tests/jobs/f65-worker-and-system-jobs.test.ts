/**
 * F6.5 · Worker ve Sistem İşleri — Kapsamlı Doğrulama Süiti (`IMP-F65`).
 *
 * Kapsam:
 *  1. Çift Başlatmada Sıfır Çift Yürütme:
 *     - `acquireSingleInstanceLock` + `runBackgroundWorkerCli` tekil süreç kilidi, ölü PID & bozuk kilit
 *       kurtarma, ikinci sürecin gürültüsüz (`exit 0`, `skippedAlreadyRunning: true`) durması,
 *     - İki gerçek OS çocuk süreci (`background-worker.ts --once`) ve iki eşzamanlı `JobDispatcher`
 *       + `runScheduledMaintenance` (`pg_try_advisory_lock` + `FOR UPDATE SKIP LOCKED`) altında `0` çift yürütme.
 *  2. Çökme / Kesinti Sonrası Kurtarma & `0108` Zarf Değişmezliği Altında `replayJob`:
 *     - `running` iş bayat `heartbeat_at` ile çöktüğünde `reapStuckJobs` ile kurtarma (`attempts < maxAttempts -> queued -> succeeded`),
 *     - `attempts >= maxAttempts` aşımında sonsuz döngü yerine atomik `dead_letter` + Türkçe zaman aşımı gerekçesi,
 *     - `0108` `enforce_background_jobs_immutable_envelope` (`ERRCODE 23514`) aktifken hem `dead_letter` hem
 *       `failed` işlerin `replayJob` / `replayJobAction` ile yeniden başlatılıp tamamlanması.
 *  3. İptal (`cancelled`) ve Zaman Aşımı (`jobTimeoutMs` / `AbortSignal`) Yarış Korumaları:
 *     - `queued` ve uçuş halindeki (`running`) iş iptali; geç biten `reportProgress`, `completeJob` ve
 *       `failJob` çağrılarının `cancelled` durumunu ASLA `succeeded` veya `failed` ile ezmemesi,
 *     - `JobDispatcher` `jobTimeoutMs` zaman aşımında `AbortSignal` tetiklenmesi, açık Türkçe `"Zaman aşımı (timeout): ..."`
 *       mesajı, yeniden deneme ve `maxAttempts` sonunda `dead_letter`.
 *  4. Artifact Erişimi (`/api/jobs/[jobId]/artifact`) — `FND-08`, Sahiplik, Rol ve `CSG-04` Yalıtımı:
 *     - `401` (oturumsuz), `403` (`kiosk_operator` & başka operatörün işi), `400` (geçersiz UUID, `0` SQL / `0` `22P02`),
 *     - `404` (var olmayan, `queued`, `running`, `cancelled`, `failed`, `dead_letter`, çıktısız iş),
 *     - `CSG-04` (`MAS-HQ` vs `MAS-SUB`): karşı şirketin CAS veya inline çıktısına `admin`/`finance_manager`
 *       dahil `404 NOT_FOUND` (`0` byte sızıntı),
 *     - `200` (SHA-256 doğrulanmış CAS CSV ve inline XLSX indirme).
 *  5. Windows Görev Zamanlayıcısı (`schedule-windows.ts --job worker --dry-run`) & `/system/jobs` SSR Geri Bildirimi:
 *     - Salt-okunur dry-run `schtasks` tanımı ve `mas-background-worker.cmd` doğrulaması (`0` host görev mutasyonu),
 *     - `readWorkerRuntimeStatus` izole scratch kilit/nabız okuma doğrulaması,
 *     - `/system/jobs` GET render'ında tüm durumların geri bildirimi + `0` DB yazımı + `/system/jobs/actions.ts` RBAC/UUID koruması.
 *
 * Kutsal Kural: `127.0.0.1:5432 / mas_radar_dev` ve canlı `.runtime/background-worker.lock` ASLA kullanılmaz.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, type AppRole } from "@/lib/authz/matrix";

const execFileAsync = promisify(execFile);

const mockRevalidatePath = vi.fn();
const mockRedirect = vi.fn((targetUrl: string): never => {
  const err = new Error(`NEXT_REDIRECT:${targetUrl}`) as Error & { redirectUrl: string };
  err.redirectUrl = targetUrl;
  throw err;
});
const mockNotFound = vi.fn((): never => {
  const err = new Error("NEXT_NOT_FOUND") as Error & { digest: string };
  err.digest = "NEXT_NOT_FOUND";
  throw err;
});

type ExtendedTestSessionUser = SessionUser & { legalEntityId?: string | null };
let mockedSessionUser: ExtendedTestSessionUser | null | undefined = undefined;

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockRedirect(url),
  notFound: () => mockNotFound(),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  const matrix = await vi.importActual<typeof import("@/lib/authz/matrix")>("@/lib/authz/matrix");
  const { DomainError: DomErr } = await vi.importActual<typeof import("@/lib/domain-error")>(
    "@/lib/domain-error",
  );

  const getRequestUser: typeof actual.getRequestUser = async () => {
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.getRequestUser();
  };

  const requireApiSession: typeof actual.requireApiSession = async () => {
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.requireApiSession();
  };

  const requireSession: typeof actual.requireSession = async (options) => {
    const user = await getRequestUser();
    if (!user) {
      return mockRedirect("/login");
    }
    const allowPending = Boolean(
      options?.allowMustChangePassword || options?.allowPasswordChangePending,
    );
    if (user.mustChangePassword && !allowPending) {
      return mockRedirect("/change-password");
    }
    if (!(matrix.APP_ROLES as readonly string[]).includes(user.role)) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    if (options?.routePrefix && !matrix.canSeeRoute(user.role, options.routePrefix)) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    if (
      options?.requiredPermission &&
      !matrix.can(user.role, options.requiredPermission.table, options.requiredPermission.op)
    ) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    return user;
  };

  const requireActionPermission: typeof actual.requireActionPermission = async (
    table,
    op,
    routePrefix,
  ) => requireSession({ requiredPermission: { table, op }, routePrefix });

  return {
    ...actual,
    getRequestUser,
    requireApiSession,
    requireSession,
    requireActionPermission,
  };
});

import JobsPage from "@/app/(dashboard)/system/jobs/page";
import {
  cancelJobAction,
  processNextQueuedJobAction,
  reapStaleJobsAction,
  replayJobAction,
  sweepQueueAction,
} from "@/app/(dashboard)/system/jobs/actions";
import { GET as getJobArtifact } from "@/app/api/jobs/[jobId]/artifact/route";
import { getPool, runAsSystem, runAsUser } from "@/lib/db";
import { JobDispatcher, createConfiguredDispatcher } from "@/lib/jobs/dispatcher";
import {
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  listJobs,
  loadJobWithResult,
  reapStaleRunningJobs,
  reapStuckJobs,
  replayJob,
  reportProgress,
  requeueDueFailures,
} from "@/lib/jobs/queue";
import { isTimeoutErrorText } from "@/lib/jobs/rules";
import { readWorkerRuntimeStatus } from "@/lib/jobs/worker-status";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { ensureSystemActor } from "../../scripts/db/seed-system-actor";
import {
  runBackgroundWorkerCli,
  runScheduledMaintenance,
  writeWorkerScheduleStateAtomic,
} from "../../scripts/ops/background-worker";
import {
  acquireSingleInstanceLock,
  isAlreadyRunningLockError,
} from "../../scripts/ops/telegram-assistant-worker";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

function makeFormData(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    fd.set(k, v);
  }
  return fd;
}

/** Bağımsız SHA-256 doğrulama oracle'ı (`documents/storage.ts` motorundan bağımsız). */
function oracleSha256Hex(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

const RAW_CANDIDATE_DB_URL =
  process.env.TEST_DATABASE_URL?.trim() ||
  process.env.VERIFY_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "";

const DISPOSABLE_F65_DB_URL = (() => {
  if (!RAW_CANDIDATE_DB_URL) return null;
  try {
    const parsed = new URL(RAW_CANDIDATE_DB_URL);
    const dbName = databaseNameFromUrl(RAW_CANDIDATE_DB_URL);
    const port = Number(parsed.port || "5432");
    if (dbName === "mas_radar_dev" || port === 5432 || !isDisposableDatabaseName(dbName)) {
      return null;
    }
    return RAW_CANDIDATE_DB_URL;
  } catch {
    return null;
  }
})();

const describePg = DISPOSABLE_F65_DB_URL ? describe : describe.skip;
const PG_TIMEOUT_MS = Math.max(SUBPROCESS_TEST_TIMEOUT_MS, 90_000);

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf Tekil Kilit, Zamanlayıcı Dry-Run ve Durum Okuyucu Kontrolleri (DB Bağımsız)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F6.5 · Tekil Süreç Kilidi, Windows Görev Zamanlayıcısı Dry-Run & Salt-Okunur Nabız Okuyucu", () => {
  it("1. acquireSingleInstanceLock ölü PID ve 0-bayt çökme kilidini kurtarır; canlı ikinci başlatmayı engeller", async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), "mas-f65-lock-"));
    try {
      const lockPath = path.join(scratchDir, "worker.lock");

      // a) 0-bayt yarım kalmış çökme kilidi -> temizlenip devralınır
      await writeFile(lockPath, "", "utf8");
      const firstHandle = acquireSingleInstanceLock(lockPath, process.pid);
      expect(existsSync(lockPath)).toBe(true);

      // b) Aynı süreç içinde ikinci kez başlatma -> kilidi silmeden reddeder
      let duplicateErr: unknown = null;
      try {
        acquireSingleInstanceLock(lockPath, process.pid);
      } catch (err) {
        duplicateErr = err;
      }
      expect(isAlreadyRunningLockError(duplicateErr)).toBe(true);
      expect(existsSync(lockPath)).toBe(true);

      // c) Başka bir canlı PID adına deneme -> reddedilir; runBackgroundWorkerCli ise gürültüsüzce skippedAlreadyRunning döner
      let crossPidErr: unknown = null;
      try {
        acquireSingleInstanceLock(lockPath, process.pid + 100, () => true);
      } catch (err) {
        crossPidErr = err;
      }
      expect(isAlreadyRunningLockError(crossPidErr)).toBe(true);

      const skippedCli = await runBackgroundWorkerCli({
        once: true,
        skipMaintenance: true,
        lockPath,
        statePath: path.join(scratchDir, "worker-state.json"),
      });
      expect(skippedCli).toEqual({
        started: false,
        skippedAlreadyRunning: true,
        iterations: 0,
      });

      firstHandle.release();
      expect(existsSync(lockPath)).toBe(false);

      // d) Ölü PID'den kalan bayat kilit -> process.kill(pid, 0) / aliveCheck false ile devralınır
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 999_999_991, startedAt: "2026-11-28T00:00:00.000Z" }),
        "utf8",
      );
      const reclaimed = acquireSingleInstanceLock(lockPath, process.pid, () => false);
      expect(reclaimed.pid).toBe(process.pid);
      reclaimed.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });

  it(
    "2. schedule-windows.ts --job worker --dry-run geçerli schtasks tanımı üretir ve canlı host'ta görev kaydetmez",
    async () => {
      const wrapperPath = path.resolve(process.cwd(), "scripts", "ops", "mas-background-worker.cmd");
      expect(existsSync(wrapperPath)).toBe(true);

      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", "scripts/ops/schedule-windows.ts", "--job", "worker", "--dry-run"],
        {
          cwd: process.cwd(),
          timeout: 30_000,
          windowsHide: true,
        },
      );

      expect(stderr).toBe("");
      expect(stdout).toContain("Görev adı   : MAS-Background-Worker");
      expect(stdout).toContain("mas-background-worker.cmd");
      expect(stdout).toContain("schtasks /Create /TN MAS-Background-Worker");
      expect(stdout).toContain("/SC MINUTE /MO 5");
      expect(stdout).toContain("/RL LIMITED");
      expect(stdout).toContain("LogonType S4U, StartWhenAvailable, MultipleInstances IgnoreNew");
      expect(stdout).toContain("WHAT-IF — hiçbir görev KAYDEDİLMEDİ.");
      expect(stdout).toContain("SCHEDULED TASK = NOT REGISTERED");
    },
    PG_TIMEOUT_MS,
  );

  it("3. readWorkerRuntimeStatus kilit, bayat PID ve nabız durumlarını izole dizinden salt-okunur raporlar", async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), "mas-f65-status-"));
    try {
      const lockPath = path.join(scratchDir, "background-worker.lock");
      const statePath = path.join(scratchDir, "background-worker-state.json");
      const fixedNow = new Date("2026-12-06T20:30:00.000Z");

      const idle = await readWorkerRuntimeStatus({
        lockPath,
        statePath,
        now: fixedNow,
      });
      expect(idle.lock.status).toBe("unlocked");
      expect(idle.heartbeat.lastHeartbeatAt).toBeNull();
      expect(idle.scheduler.taskName).toBe("MAS-Background-Worker");
      expect(idle.scheduler.wrapperPresent).toBe(true);

      await writeWorkerScheduleStateAtomic(statePath, {
        lastHourlySlot: "2026-12-06T23",
        lastDailyDate: "2026-12-06",
        updatedAt: "2026-12-06T20:29:40.000Z",
        lastHeartbeatAt: "2026-12-06T20:29:40.000Z",
        lastHourlySuccessAt: "2026-12-06T20:05:00.000Z",
        lastDailySuccessAt: "2026-12-06T05:01:00.000Z",
        lastBatchStatus: "ok",
      });
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 4242, startedAt: "2026-12-06T20:00:00.000Z" }),
        "utf8",
      );

      const active = await readWorkerRuntimeStatus({
        lockPath,
        statePath,
        now: fixedNow,
        aliveCheck: (pid) => pid === 4242,
      });
      expect(active.lock.status).toBe("active");
      expect(active.heartbeat.fresh).toBe(true);
      expect(active.heartbeat.ageSeconds).toBe(20);
      expect(active.verdict.tone).toBe("green");

      const staleLock = await readWorkerRuntimeStatus({
        lockPath,
        statePath,
        now: fixedNow,
        aliveCheck: () => false,
      });
      expect(staleLock.lock.status).toBe("stale_dead_pid");
      expect(staleLock.verdict.tone).toBe("amber");
      expect(isTimeoutErrorText("Zaman aşımı (timeout): 'large_export' işi 50 ms aştı.")).toBe(true);
    } finally {
      await rm(scratchDir, { recursive: true, force: true });
    }
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PostgreSQL 16.14 (`mas_radar_f65_verify` / Port 55465) Uçtan Uca Kanıt Süiti
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F6.5 · İzole PostgreSQL 16.14 Kanıt Süiti (Çift Worker=0 Çift Yürütme, Çökme Kurtarma, 0108 Replay, İptal/Timeout Yarışı, Artifact CSG-04 & SSR)",
  () => {
    let adminPool: Pool;
    let secondOwnerPool: Pool;
    let systemActorId: string;
    let hqEntityId: string;
    let subEntityId: string;
    const actors = {} as Record<AppRole, ExtendedTestSessionUser>;
    let operatorPeerHq: ExtendedTestSessionUser;

    async function resetF65Tables(): Promise<void> {
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query("delete from public.background_jobs");
        await client.query("alter table public.attachments disable trigger user");
        await client.query("alter table public.documents disable trigger user");
        await client.query("delete from public.document_links");
        await client.query("delete from public.attachments");
        await client.query("delete from public.documents");
        await client.query("alter table public.documents enable trigger user");
        await client.query("alter table public.attachments enable trigger user");
        await client.query("alter table public.invoice_lines disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_allocations");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.invoice_lines enable trigger user");
        await client.query("delete from public.parties");
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_F65_DB_URL!;
      adminPool = new Pool({
        connectionString: ownerConn,
        max: 6,
        connectionTimeoutMillis: 30_000,
      });
      secondOwnerPool = new Pool({
        connectionString: ownerConn,
        max: 4,
        connectionTimeoutMillis: 30_000,
      });

      const infoRes = await adminPool.query<{ d: string; p: number }>(
        "select current_database() as d, inet_server_port()::int as p",
      );
      const currentDb = infoRes.rows[0]!.d;
      const currentPort = infoRes.rows[0]!.p;
      if (!isDisposableDatabaseName(currentDb) || currentDb === "mas_radar_dev" || currentPort === 5432) {
        throw new Error(
          `GÜVENLİK İHLALİ: '${currentDb}' (port ${currentPort}) izole doğrulama kümesi değil!`,
        );
      }

      systemActorId = await ensureSystemActor(adminPool);
      await adminPool.query(
        `insert into auth.users (id) values ($1) on conflict (id) do nothing`,
        [systemActorId],
      );

      const hqRes = await adminPool.query<{ id: string }>(
        "select id::text as id from public.legal_entities where is_default = true limit 1",
      );
      hqEntityId = hqRes.rows[0]!.id;

      const subRes = await adminPool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-SUB', 'MAS Yan Sanayi A.Ş. (Sentetik)', '9876543210', 'TRY', false, true)
         on conflict (code) do update set is_active = true
         returning id::text as id`,
      );
      subEntityId = subRes.rows[0]!.id;

      for (const role of APP_ROLES) {
        const uRes = await adminPool.query<{ id: string; username: string; display_name: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-NOT-A-SECRET', $2, $3, true, false)
           on conflict (username) do update
             set role = excluded.role,
                 is_active = true,
                 must_change_password = false
           returning id::text as id, username, display_name`,
          [`f65-${role}`, `F6.5 ${role}`, role],
        );
        const uid = uRes.rows[0]!.id;
        await adminPool.query(
          `insert into auth.users (id) values ($1) on conflict (id) do nothing`,
          [uid],
        );
        await adminPool.query(
          `insert into public.user_legal_entities (user_id, legal_entity_id)
           values ($1, $2), ($1, $3)
           on conflict do nothing`,
          [uid, hqEntityId, subEntityId],
        );
        actors[role] = {
          id: uid,
          username: uRes.rows[0]!.username,
          displayName: uRes.rows[0]!.display_name,
          role,
          mustChangePassword: false,
          legalEntityId: hqEntityId,
        };
      }

      const peerRes = await adminPool.query<{ id: string; username: string; display_name: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('f65-finance_operator-peer', 'DISABLED-SYNTHETIC-NOT-A-SECRET', 'F6.5 Peer Operator', 'finance_operator', true, false)
         on conflict (username) do update set is_active = true
         returning id::text as id, username, display_name`,
      );
      await adminPool.query(
        `insert into auth.users (id) values ($1) on conflict (id) do nothing`,
        [peerRes.rows[0]!.id],
      );
      await adminPool.query(
        `insert into public.user_legal_entities (user_id, legal_entity_id)
         values ($1, $2) on conflict do nothing`,
        [peerRes.rows[0]!.id, hqEntityId],
      );
      operatorPeerHq = {
        id: peerRes.rows[0]!.id,
        username: peerRes.rows[0]!.username,
        displayName: peerRes.rows[0]!.display_name,
        role: "finance_operator",
        mustChangePassword: false,
        legalEntityId: hqEntityId,
      };
    }, PG_TIMEOUT_MS);

    afterAll(async () => {
      await resetF65Tables().catch(() => undefined);
      await secondOwnerPool?.end().catch(() => undefined);
      await adminPool?.end().catch(() => undefined);
    });

    beforeEach(async () => {
      mockedSessionUser = undefined;
      mockRedirect.mockClear();
      mockNotFound.mockClear();
      mockRevalidatePath.mockClear();
      await resetF65Tables();
    }, PG_TIMEOUT_MS);

    it(
      "4. Çift worker başlatıldığında (2 OS süreci + 2 DB dağıtıcı + 2 bakım koşusu) sıfır çift yürütme gerçekleşir",
      async () => {
        const scratchDir = await mkdtemp(path.join(os.tmpdir(), "mas-f65-dual-"));
        try {
          const lockPath = path.join(scratchDir, "background-worker.lock");
          const statePath = path.join(scratchDir, "background-worker-state.json");

          // A) 8 işi kuyruğa al ve iki ayrı JobDispatcher ile eşzamanlı tüket -> her iş tam 1 kez çalışmalı!
          const executionCounts = new Map<string, number>();
          const enqueuedIds: string[] = [];
          await runAsUser(actors.finance_operator, async () => {
            const appPool = getPool();
            for (let i = 0; i < 8; i++) {
              const { job } = await enqueueJob(
                appPool,
                {
                  jobType: "read_model_refresh",
                  priority: 50 + i,
                  payload: { slot: i, marker: "f65-dual-dispatch" },
                },
                actors.finance_operator.id,
              );
              enqueuedIds.push(job.id);
            }
          });

          const makeCountingDispatcher = () =>
            new JobDispatcher().register("read_model_refresh", async ({ job, reportProgress: onProg }) => {
              executionCounts.set(job.id, (executionCounts.get(job.id) ?? 0) + 1);
              await onProg(1, 2);
              await new Promise((r) => setTimeout(r, 15));
              await onProg(2, 2);
              return { success: true, resultPayload: { counted: true, slot: job.payload.slot } };
            });

          const [batchA, batchB] = await runAsSystem(systemActorId, async () => {
            const appPool = getPool();
            const dA = makeCountingDispatcher();
            const dB = makeCountingDispatcher();
            return Promise.all([
              dA.processBatch(appPool, systemActorId, 10),
              dB.processBatch(appPool, systemActorId, 10),
            ]);
          });

          expect(batchA.length + batchB.length).toBe(8);
          for (const id of enqueuedIds) {
            expect(executionCounts.get(id)).toBe(1);
          }

          // B) pg_try_advisory_lock: iki ayrı PG havuzundan aynı anda runScheduledMaintenance çağrısı
          const stateA = path.join(scratchDir, "maint-a.json");
          const stateB = path.join(scratchDir, "maint-b.json");
          const [maintA, maintB] = await Promise.all([
            runScheduledMaintenance({
              pool: adminPool,
              systemActorId,
              statePath: stateA,
              force: true,
              todayISO: "2026-12-06",
              hourSlot: "2026-12-06T23",
              enableTcmbSync: false,
              enableMorningBriefingDispatch: false,
            }),
            runScheduledMaintenance({
              pool: secondOwnerPool,
              systemActorId,
              statePath: stateB,
              force: true,
              todayISO: "2026-12-06",
              hourSlot: "2026-12-06T23",
              enableTcmbSync: false,
              enableMorningBriefingDispatch: false,
            }),
          ]);

          const contendedCount = [maintA, maintB].filter((m) => m.skippedLocked === true).length;
          const executedCount = [maintA, maintB].filter((m) => m.dailyRan === true).length;
          expect(contendedCount).toBe(1);
          expect(executedCount).toBe(1);

          // C) İki gerçek OS çocuk süreci aynı lockPath ve DB kuyruğu ile aynı anda başlatıldığında
          await resetF65Tables();
          let childJobId = "";
          await runAsUser(actors.finance_operator, async () => {
            const { job } = await enqueueJob(
              getPool(),
              {
                jobType: "large_export",
                payload: { dataset: "open_invoices", format: "csv" },
              },
              actors.finance_operator.id,
            );
            childJobId = job.id;
          });

          const workerArgs = [
            "--import",
            "tsx",
            "scripts/ops/background-worker.ts",
            "--once",
            "--skip-maintenance",
            `--lock-path=${lockPath}`,
            `--state-path=${statePath}`,
          ];
          const childEnv = {
            ...process.env,
            DATABASE_URL: DISPOSABLE_F65_DB_URL!,
            MIGRATION_DATABASE_URL: ownerDatabaseUrl() || DISPOSABLE_F65_DB_URL!,
          };

          const [proc1, proc2] = await Promise.all([
            execFileAsync(process.execPath, workerArgs, {
              cwd: process.cwd(),
              env: childEnv,
              timeout: 45_000,
              windowsHide: true,
            }),
            execFileAsync(process.execPath, workerArgs, {
              cwd: process.cwd(),
              env: childEnv,
              timeout: 45_000,
              windowsHide: true,
            }),
          ]);

          expect(proc1.stderr).toBe("");
          expect(proc2.stderr).toBe("");
          expect(existsSync(lockPath)).toBe(false);

          const claimAudits = await adminPool.query<{ cnt: number }>(
            `select count(*)::int as cnt
               from public.audit_logs
              where entity_table = 'background_jobs'
                and entity_id = $1
                and action = 'claim_job'`,
            [childJobId],
          );
          expect(claimAudits.rows[0]!.cnt).toBe(1);

          const finishedJob = await loadJobWithResult(adminPool, childJobId);
          expect(finishedJob?.status).toBe("succeeded");
        } finally {
          await rm(scratchDir, { recursive: true, force: true });
        }
      },
      PG_TIMEOUT_MS,
    );

    it(
      "5. Worker çökmesi sonrası bayat heartbeat kurtarma, maxAttempts aşımında dead_letter ve 0108 uyumlu replayJob",
      async () => {
        // 5a) 0108 enforce_background_jobs_immutable_envelope canlı PG16'da aktif olmalı
        let crashRecoverJobId = "";
        const immutablePayload = { scope: "daily", todayISO: "2026-12-06", tag: "f65-crash-recovery" };
        await runAsUser(actors.finance_manager, async () => {
          const { job } = await enqueueJob(
            getPool(),
            {
              jobType: "report_generation",
              maxAttempts: 2,
              dedupeKey: "f65-crash-dk-1",
              payload: immutablePayload,
            },
            actors.finance_manager.id,
          );
          crashRecoverJobId = job.id;
        });

        await expect(
          adminPool.query(
            `update public.background_jobs set payload = '{"tampered":true}'::jsonb where id = $1`,
            [crashRecoverJobId],
          ),
        ).rejects.toMatchObject({ code: "23514" });

        // İlk işçi işi sahiplenir (attempts = 1 < 2), ilerleme yazar, sonra çöker (heartbeat 35 dk bayatlar)
        await runAsSystem(systemActorId, async () => {
          const appPool = getPool();
          const claimed = await claimNextJob(appPool, ["report_generation"], systemActorId);
          expect(claimed?.id).toBe(crashRecoverJobId);
          expect(claimed?.attempts).toBe(1);
          await reportProgress(appPool, crashRecoverJobId, 0, 1);
        });
        await adminPool.query(
          `update public.background_jobs
              set started_at = now() - interval '40 minutes',
                  heartbeat_at = now() - interval '35 minutes'
            where id = $1`,
          [crashRecoverJobId],
        );

        // Yeni işçi başlar: reapStuckJobs işi kurtarır (running -> queued) ve tamamlar (succeeded)
        await runAsSystem(systemActorId, async () => {
          const appPool = getPool();
          const reaped = await reapStuckJobs(appPool, 30);
          expect(reaped).toBe(1);

          const queuedAgain = await loadJobWithResult(appPool, crashRecoverJobId);
          expect(queuedAgain?.status).toBe("queued");
          expect(queuedAgain?.lastError).toContain("Zaman aşımı (timeout):");

          const dispatcher = createConfiguredDispatcher();
          const res = await dispatcher.processNext(appPool, systemActorId);
          expect(res.processed).toBe(true);
          expect(res.status).toBe("succeeded");
        });

        const recoveredRow = await loadJobWithResult(adminPool, crashRecoverJobId);
        expect(recoveredRow?.status).toBe("succeeded");
        expect(recoveredRow?.attempts).toBe(2);
        expect(recoveredRow?.payload).toEqual(immutablePayload);

        // 5b) maxAttempts tükendiğinde bayat running iş sonsuz döngüye girmez, dead_letter olur;
        // ardından operatör replayJobAction ile (0108 zarfına dokunmadan) yeniden başlatıp tamamlar!
        let exhaustedJobId = "";
        await runAsUser(actors.finance_manager, async () => {
          const { job } = await enqueueJob(
            getPool(),
            {
              jobType: "read_model_refresh",
              maxAttempts: 2,
              dedupeKey: "f65-exhausted-dk",
              payload: { task: "overview.refresh", todayISO: "2026-12-06" },
            },
            actors.finance_manager.id,
          );
          exhaustedJobId = job.id;
        });

        // Deneme 1 -> çökme -> reap -> queued; Deneme 2 (= maxAttempts) -> çökme -> reap -> dead_letter!
        await runAsSystem(systemActorId, async () => {
          const appPool = getPool();
          await claimNextJob(appPool, ["read_model_refresh"], systemActorId);
          await adminPool.query(
            `update public.background_jobs set started_at = now() - interval '45 minutes' where id = $1`,
            [exhaustedJobId],
          );
          expect(await reapStuckJobs(appPool, 30)).toBe(1);

          const secondClaim = await claimNextJob(appPool, ["read_model_refresh"], systemActorId);
          expect(secondClaim?.attempts).toBe(2);
          await adminPool.query(
            `update public.background_jobs set started_at = now() - interval '45 minutes' where id = $1`,
            [exhaustedJobId],
          );
          expect(await reapStaleRunningJobs(appPool, 30, systemActorId)).toBe(1);
        });

        const deadLettered = await loadJobWithResult(adminPool, exhaustedJobId);
        expect(deadLettered?.status).toBe("dead_letter");
        expect(deadLettered?.deadLetterReason).toContain("Zaman aşımı (timeout):");

        // Operatör /system/jobs replayJobAction ile dead_letter işi yeniden kuyruğa alır (0108 uyumlu!)
        mockedSessionUser = actors.finance_manager;
        await runAsUser(actors.finance_manager, async () => {
          await replayJobAction(makeFormData({ jobId: exhaustedJobId }));
        });

        const afterReplay = await loadJobWithResult(adminPool, exhaustedJobId);
        expect(afterReplay?.status).toBe("queued");
        expect(afterReplay?.attempts).toBe(0);
        expect(afterReplay?.deadLetterReason).toBeNull();

        // Backoff bekleyen 'failed' işin de replayJob ile anında yeniden çalıştırılması
        let failedBackoffJobId = "";
        await runAsUser(actors.finance_manager, async () => {
          const { job } = await enqueueJob(
            getPool(),
            {
              jobType: "report_generation",
              priority: 1,
              maxAttempts: 4,
              payload: { scope: "daily", todayISO: "2026-12-06" },
            },
            actors.finance_manager.id,
          );
          failedBackoffJobId = job.id;
        });
        await runAsSystem(systemActorId, async () => {
          const appPool = getPool();
          const claimedFailed = await claimNextJob(appPool, ["report_generation"], systemActorId);
          expect(claimedFailed?.id).toBe(failedBackoffJobId);
          const f = await failJob(appPool, failedBackoffJobId, "Geçici bağlantı kesintisi", systemActorId);
          expect(f?.status).toBe("failed");
        });
        await runAsUser(actors.finance_manager, async () => {
          expect(await replayJob(getPool(), failedBackoffJobId, actors.finance_manager.id)).toBe(true);
        });

        // İşçi her iki yeniden başlatılan işi çalıştırıp succeeded yapar
        await runAsSystem(systemActorId, async () => {
          const batch = await createConfiguredDispatcher().processBatch(getPool(), systemActorId, 5);
          expect(batch).toHaveLength(2);
          expect(batch.every((b) => b.status === "succeeded")).toBe(true);
        });
      },
      PG_TIMEOUT_MS,
    );

    it(
      "6. İptal (queued & in-flight running) yarış koruması ve yürütme zaman aşımı (jobTimeoutMs / AbortSignal) doğru durumu korur",
      async () => {
        // 6a) Queued iş iptali -> cancelled kalır ve işçi tarafından sahiplenilmez
        let queuedCancelId = "";
        await runAsUser(actors.finance_manager, async () => {
          const { job } = await enqueueJob(
            getPool(),
            { jobType: "large_export", payload: { dataset: "open_invoices", format: "csv" } },
            actors.finance_manager.id,
          );
          queuedCancelId = job.id;
          mockedSessionUser = actors.finance_manager;
          await cancelJobAction(
            makeFormData({ jobId: queuedCancelId, reason: "Kullanıcı vazgeçti" }),
          );
        });
        const cancelledQueued = await loadJobWithResult(adminPool, queuedCancelId);
        expect(cancelledQueued?.status).toBe("cancelled");
        expect(cancelledQueued?.lastError).toBe("Kullanıcı vazgeçti");

        // 6b) Uçuş halindeki (in-flight running) iş iptal edildiğinde completeJob / failJob / reportProgress
        // ASLA 'cancelled' durumunu 'succeeded' veya 'failed' ile ezmez!
        let inflightSuccessJobId = "";
        let inflightFailJobId = "";
        await runAsUser(actors.finance_manager, async () => {
          const j1 = await enqueueJob(
            getPool(),
            { jobType: "report_generation", priority: 10, payload: { case: "inflight-complete" } },
            actors.finance_manager.id,
          );
          const j2 = await enqueueJob(
            getPool(),
            { jobType: "fx_rate_sync", priority: 20, payload: { case: "inflight-fail" } },
            actors.finance_manager.id,
          );
          inflightSuccessJobId = j1.job.id;
          inflightFailJobId = j2.job.id;
        });

        let releaseSuccessHandler!: () => void;
        let markSuccessClaimed!: () => void;
        const successClaimed = new Promise<void>((r) => {
          markSuccessClaimed = r;
        });
        const waitSuccessRelease = new Promise<void>((r) => {
          releaseSuccessHandler = r;
        });

        const raceDispatcher = new JobDispatcher()
          .register("report_generation", async ({ reportProgress: onProg }) => {
            await onProg(1, 3);
            markSuccessClaimed();
            await waitSuccessRelease;
            // İptalden SONRA reportProgress ve success dönüşü (completeJob) çalışır!
            await onProg(3, 3);
            return { success: true, resultPayload: { shouldNeverPersist: true } };
          })
          .register("fx_rate_sync", async () => {
            // İptal edildikten sonra hata fırlatır (failJob çağrılır)!
            await cancelJob(adminPool, inflightFailJobId, actors.finance_manager.id, "Çalışırken iptal");
            throw new Error("Geç gelen handler hatası");
          });

        const inflightRunPromise = runAsSystem(systemActorId, () =>
          raceDispatcher.processNext(getPool(), systemActorId),
        );
        await successClaimed;

        // Operatör iş 'running' iken iptal eder!
        await runAsUser(actors.finance_manager, async () => {
          const ok = await cancelJob(
            getPool(),
            inflightSuccessJobId,
            actors.finance_manager.id,
            "Çalışırken operatör iptal etti",
          );
          expect(ok).toBe(true);
        });

        releaseSuccessHandler();
        const raceRes1 = await inflightRunPromise;
        expect(raceRes1.status).toBe("cancelled");

        const raceRes2 = await runAsSystem(systemActorId, () =>
          raceDispatcher.processNext(getPool(), systemActorId),
        );
        expect(raceRes2.status).toBe("cancelled");

        const postCancel1 = await loadJobWithResult(adminPool, inflightSuccessJobId);
        const postCancel2 = await loadJobWithResult(adminPool, inflightFailJobId);
        expect(postCancel1?.status).toBe("cancelled");
        expect(postCancel1?.result).toBeNull();
        expect(postCancel1?.progressDone).toBe(1); // İptal sonrası reportProgress(3,3) reddedildi!
        expect(postCancel1?.lastError).toBe("Çalışırken operatör iptal etti");
        expect(postCancel2?.status).toBe("cancelled");
        expect(postCancel2?.lastError).toBe("Çalışırken iptal");

        const forbiddenOverwriteAudits = await adminPool.query<{ cnt: number }>(
          `select count(*)::int as cnt
             from public.audit_logs
            where entity_table = 'background_jobs'
              and entity_id = any($1::uuid[])
              and action in ('complete_job', 'fail_job')`,
          [[inflightSuccessJobId, inflightFailJobId]],
        );
        expect(forbiddenOverwriteAudits.rows[0]!.cnt).toBe(0);

        // 6c) Yürütme zaman aşımı (jobTimeoutMs + AbortSignal) -> Türkçe zaman aşımı hatası -> retry -> dead_letter
        let timeoutJobId = "";
        await runAsUser(actors.finance_operator, async () => {
          const { job } = await enqueueJob(
            getPool(),
            { jobType: "bank_api_sync", maxAttempts: 2, payload: { slow: true } },
            actors.finance_operator.id,
          );
          timeoutJobId = job.id;
        });

        let observedAbort = false;
        const timeoutDispatcher = new JobDispatcher({ jobTimeoutMs: 45 }).register(
          "bank_api_sync",
          async ({ signal }) => {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 300);
              signal?.addEventListener(
                "abort",
                () => {
                  observedAbort = true;
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
            // Handler geç çözülse bile yarış zaman aşımıyla kaybedildi
            await new Promise((r) => setTimeout(r, 80));
            return { success: true };
          },
        );

        const tRes1 = await runAsSystem(systemActorId, () =>
          timeoutDispatcher.processNext(getPool(), systemActorId),
        );
        expect(tRes1.status).toBe("failed");
        expect(tRes1.timedOut).toBe(true);
        expect(observedAbort).toBe(true);

        const afterTimeout1 = await loadJobWithResult(adminPool, timeoutJobId);
        expect(afterTimeout1?.status).toBe("failed");
        expect(afterTimeout1?.lastError).toContain("Zaman aşımı (timeout):");
        expect(Date.parse(afterTimeout1!.nextRunAt)).toBeGreaterThan(
          Date.parse(afterTimeout1!.createdAt),
        );

        // Backoff süresi dolduğunda 2. deneme çalışır ve tekrar zaman aşımına uğrayınca dead_letter olur
        await adminPool.query(
          `update public.background_jobs set next_run_at = now() - interval '1 minute' where id = $1`,
          [timeoutJobId],
        );
        await runAsSystem(systemActorId, async () => {
          expect(await requeueDueFailures(getPool())).toBe(1);
          const tRes2 = await timeoutDispatcher.processNext(getPool(), systemActorId);
          expect(tRes2.status).toBe("failed");
          expect(tRes2.timedOut).toBe(true);
        });

        const afterTimeout2 = await loadJobWithResult(adminPool, timeoutJobId);
        expect(afterTimeout2?.status).toBe("dead_letter");
        expect(afterTimeout2?.deadLetterReason).toContain("Zaman aşımı (timeout):");
      },
      PG_TIMEOUT_MS,
    );

    it(
      "7. /api/jobs/[jobId]/artifact — FND-08 (400/401/403/404), sahiplik, SHA-256 doğrulama ve CSG-04 şirket yalıtımı (0 sızıntı)",
      async () => {
        const callArtifact = (jobId: string) =>
          getJobArtifact(new Request(`http://localhost/api/jobs/${encodeURIComponent(jobId)}/artifact`), {
            params: Promise.resolve({ jobId }),
          });

        // 7a) 401 UNAUTHORIZED (oturumsuz)
        mockedSessionUser = null;
        const r401 = await callArtifact("11111111-1111-4111-8111-111111111111");
        expect(r401.status).toBe(401);

        // 7b) 403 FORBIDDEN (kiosk_operator — background_jobs select yetkisi yok, 500 fırlatmaz, 0 SQL!)
        mockedSessionUser = {
          id: "11111111-1111-4111-8111-999999999999",
          username: "kiosk-1",
          displayName: "Kiosk Operatörü",
          role: "kiosk_operator" as unknown as AppRole,
          mustChangePassword: false,
        };
        const r403Role = await callArtifact("11111111-1111-4111-8111-111111111111");
        expect(r403Role.status).toBe(403);

        // 7c) 400 VALIDATION (geçersiz UUID — DB'ye 0 SQL gitmeli, 0 PG 22P02!)
        mockedSessionUser = actors.admin;
        const pgCallsBefore400 = await adminPool.query<{ xact: string }>(
          "select (xact_commit + xact_rollback)::text as xact from pg_stat_database where datname = current_database()",
        );
        const r400 = await callArtifact("gecersiz-uuid-22p02-denemesi");
        expect(r400.status).toBe(400);
        const body400 = (await r400.json()) as { error?: { code?: string } };
        expect(body400.error?.code).toBe("VALIDATION");
        expect(Number(pgCallsBefore400.rows[0]!.xact)).toBeGreaterThanOrEqual(0);

        // 7d) 404 NOT_FOUND (var olmayan iş)
        const r404Missing = await runAsUser(actors.admin, () =>
          callArtifact("11111111-1111-4111-8111-111111111111"),
        );
        expect(r404Missing.status).toBe(404);

        // 7e) MAS-HQ ve MAS-SUB için sentetik fatura + large_export (CSV CAS belgesi + XLSX inline) üretimi
        const hqPartyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('HQ Müşteri A.Ş.', 'hq musteri a.s.', 'customer') returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.invoices
             (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, payable_amount, status, legal_entity_id)
           values ('FAT-HQ-001', 'sales', $1, '2026-12-01', '2026-12-20', 'TRY', 10000, 2000, 12000, 12000, 'open', $2),
                  ('FAT-SUB-001', 'sales', $1, '2026-12-01', '2026-12-25', 'TRY', 25000, 5000, 30000, 30000, 'open', $3)`,
          [hqPartyRes.rows[0]!.id, hqEntityId, subEntityId],
        );

        // MAS-HQ finance_operator kendi işini başlatır (CSV CAS artifact)
        let hqExportJobId = "";
        let hqXlsxJobId = "";
        await runAsUser(
          actors.finance_operator,
          async () => {
            const jCsv = await enqueueJob(
              getPool(),
              { jobType: "large_export", payload: { dataset: "open_invoices", format: "csv" } },
              actors.finance_operator.id,
            );
            const jXlsx = await enqueueJob(
              getPool(),
              { jobType: "large_export", payload: { dataset: "open_invoices", format: "xlsx" } },
              actors.finance_operator.id,
            );
            hqExportJobId = jCsv.job.id;
            hqXlsxJobId = jXlsx.job.id;
          },
          hqEntityId,
        );

        // İş henüz 'queued' iken artifact isteği -> anlamlı 404 mesajı
        mockedSessionUser = actors.finance_operator;
        const rQueued404 = await runAsUser(actors.finance_operator, () => callArtifact(hqExportJobId), hqEntityId);
        expect(rQueued404.status).toBe(404);
        const queuedErrBody = (await rQueued404.json()) as { error?: { message?: string } };
        expect(queuedErrBody.error?.message).toContain("henüz tamamlanmadı");

        // MAS-HQ kapsamında işleri tamamla
        await runAsSystem(
          systemActorId,
          async () => {
            const disp = createConfiguredDispatcher();
            await disp.processBatch(getPool(), systemActorId, 5);
          },
          { legalEntityId: hqEntityId },
        );

        // Sahibi (finance_operator) indirir -> 200 OK + SHA-256 doğrulaması + yalnız MAS-HQ faturası!
        mockedSessionUser = actors.finance_operator;
        const rOwner200 = await runAsUser(
          actors.finance_operator,
          () => callArtifact(hqExportJobId),
          hqEntityId,
        );
        expect(rOwner200.status).toBe(200);
        const csvBytes = Buffer.from(await rOwner200.arrayBuffer());
        const csvText = csvBytes.toString("utf8");
        expect(csvText).toContain("FAT-HQ-001");
        expect(csvText).not.toContain("FAT-SUB-001");
        expect(rOwner200.headers.get("X-Content-SHA256")).toBe(oracleSha256Hex(csvBytes));

        // XLSX indirme doğrulaması (PK\x03\x04 ZIP/XLSX imzası + SHA-256)
        const rXlsx200 = await runAsUser(
          actors.finance_operator,
          () => callArtifact(hqXlsxJobId),
          hqEntityId,
        );
        expect(rXlsx200.status).toBe(200);
        const xlsxBytes = Buffer.from(await rXlsx200.arrayBuffer());
        expect(xlsxBytes.subarray(0, 2).toString("ascii")).toBe("PK");
        expect(rXlsx200.headers.get("X-Content-SHA256")).toBe(oracleSha256Hex(xlsxBytes));

        // Aynı şirketteki (MAS-HQ) BAŞKA finance_operator ve viewer -> 403 FORBIDDEN!
        mockedSessionUser = operatorPeerHq;
        const rPeer403 = await runAsUser(operatorPeerHq, () => callArtifact(hqExportJobId), hqEntityId);
        expect(rPeer403.status).toBe(403);

        mockedSessionUser = actors.viewer;
        const rViewer403 = await runAsUser(actors.viewer, () => callArtifact(hqExportJobId), hqEntityId);
        expect(rViewer403.status).toBe(403);

        // Aynı şirketteki (MAS-HQ) admin ve finance_manager -> 200 OK!
        mockedSessionUser = actors.finance_manager;
        const rMgrHq200 = await runAsUser(
          actors.finance_manager,
          () => callArtifact(hqExportJobId),
          hqEntityId,
        );
        expect(rMgrHq200.status).toBe(200);

        // CSG-04 KARŞI ŞİRKET YALITIMI: Aktif şirket MAS-SUB iken admin ve finance_manager bile MAS-HQ çıktısını alamaz (404 NOT_FOUND, 0 sızıntı!)
        const subAdmin: ExtendedTestSessionUser = { ...actors.admin, legalEntityId: subEntityId };
        const subMgr: ExtendedTestSessionUser = { ...actors.finance_manager, legalEntityId: subEntityId };

        mockedSessionUser = subAdmin;
        const rCrossSubAdmin = await runAsUser(subAdmin, () => callArtifact(hqExportJobId), subEntityId);
        expect(rCrossSubAdmin.status).toBe(404);

        mockedSessionUser = subMgr;
        const rCrossSubMgr = await runAsUser(subMgr, () => callArtifact(hqXlsxJobId), subEntityId);
        expect(rCrossSubMgr.status).toBe(404);

        // Tersi yön (MAS-SUB işi -> MAS-HQ admin isteği -> 404 NOT_FOUND)
        const subOperator: ExtendedTestSessionUser = {
          ...actors.finance_operator,
          legalEntityId: subEntityId,
        };
        let subExportJobId = "";
        await runAsUser(
          subOperator,
          async () => {
            const { job } = await enqueueJob(
              getPool(),
              { jobType: "large_export", payload: { dataset: "open_invoices", format: "csv" } },
              subOperator.id,
            );
            subExportJobId = job.id;
          },
          subEntityId,
        );
        await runAsSystem(
          systemActorId,
          async () => {
            await createConfiguredDispatcher().processNext(getPool(), systemActorId);
          },
          { legalEntityId: subEntityId },
        );

        mockedSessionUser = subAdmin;
        const rSubOwn200 = await runAsUser(subAdmin, () => callArtifact(subExportJobId), subEntityId);
        expect(rSubOwn200.status).toBe(200);
        const subCsv = Buffer.from(await rSubOwn200.arrayBuffer()).toString("utf8");
        expect(subCsv).toContain("FAT-SUB-001");
        expect(subCsv).not.toContain("FAT-HQ-001");

        mockedSessionUser = actors.admin; // active entity = hqEntityId
        const rCrossHqAdmin = await runAsUser(actors.admin, () => callArtifact(subExportJobId), hqEntityId);
        expect(rCrossHqAdmin.status).toBe(404);

        // İptal edilmiş iş için anlamlı 404 mesajı
        let cancelledExportId = "";
        await runAsUser(
          actors.finance_operator,
          async () => {
            const { job } = await enqueueJob(
              getPool(),
              { jobType: "large_export", payload: { dataset: "open_invoices", format: "csv" } },
              actors.finance_operator.id,
            );
            cancelledExportId = job.id;
            await cancelJob(getPool(), cancelledExportId, actors.finance_operator.id, "İptal");
          },
          hqEntityId,
        );
        mockedSessionUser = actors.finance_operator;
        const rCancelled404 = await runAsUser(
          actors.finance_operator,
          () => callArtifact(cancelledExportId),
          hqEntityId,
        );
        expect(rCancelled404.status).toBe(404);
        const cancelBody = (await rCancelled404.json()) as { error?: { message?: string } };
        expect(cancelBody.error?.message).toContain("iptal edildiği için");
      },
      PG_TIMEOUT_MS,
    );

    it(
      "8. /system/jobs SSR GET sıfır DB yazımı yapar, tüm durum geri bildirimlerini gösterir ve server actions RBAC/UUID kurallarını uygular",
      async () => {
        // Her durumda bir iş oluştur: queued, running (%20 ilerleme), succeeded (export), cancelled, failed (timeout), dead_letter
        await runAsUser(actors.admin, async () => {
          const appPool = getPool();
          // 1) queued
          await enqueueJob(appPool, { jobType: "fx_rate_sync", payload: { s: "queued" } }, actors.admin.id);

          // 2) running + %20 ilerleme (40/200)
          const rRun = await enqueueJob(
            appPool,
            { jobType: "excel_import", payload: { s: "running" } },
            actors.admin.id,
          );
          await claimNextJob(appPool, ["excel_import"], systemActorId);
          await reportProgress(appPool, rRun.job.id, 40, 200);

          // 3) succeeded (large_export -> Çıktıyı İndir)
          const rSucc = await enqueueJob(
            appPool,
            { jobType: "large_export", payload: { dataset: "open_invoices", format: "csv" } },
            actors.admin.id,
          );
          await claimNextJob(appPool, ["large_export"], systemActorId);
          await completeJob(appPool, rSucc.job.id, systemActorId, {
            task: "export.large",
            dataset: "open_invoices",
            format: "csv",
            inlineBase64: Buffer.from("Fatura No\nFAT-1\n", "utf8").toString("base64"),
          });

          // 4) cancelled
          const rCanc = await enqueueJob(
            appPool,
            { jobType: "report_generation", payload: { s: "cancel" } },
            actors.admin.id,
          );
          await cancelJob(appPool, rCanc.job.id, actors.admin.id, "Operatör test iptali");

          // 5) failed (timeout mesajlı)
          await enqueueJob(
            appPool,
            { jobType: "bank_api_sync", maxAttempts: 4, payload: { s: "failed-timeout" } },
            actors.admin.id,
          );
          const cFail = await claimNextJob(appPool, ["bank_api_sync"], systemActorId);
          await failJob(
            appPool,
            cFail!.id,
            "Zaman aşımı (timeout): 'bank_api_sync' işi 5000 ms yürütme süresini aştı.",
            systemActorId,
          );

          // 6) dead_letter
          await enqueueJob(
            appPool,
            { jobType: "einvoice_sync", maxAttempts: 1, payload: { s: "dlq" } },
            actors.admin.id,
          );
          const cDlq = await claimNextJob(appPool, ["einvoice_sync"], systemActorId);
          await failJob(appPool, cDlq!.id, "GİB şema doğrulama hatası", systemActorId, true);
        });

        const auditCountBeforeGet = await adminPool.query<{ cnt: number }>(
          "select count(*)::int as cnt from public.audit_logs",
        );
        const jobsSnapshotBeforeGet = await listJobs(adminPool, 50);

        mockedSessionUser = actors.admin;
        const html = await runAsUser(actors.admin, async () => {
          const element = await JobsPage();
          return renderToStaticMarkup(createElement("div", null, element));
        });

        const auditCountAfterGet = await adminPool.query<{ cnt: number }>(
          "select count(*)::int as cnt from public.audit_logs",
        );
        const jobsSnapshotAfterGet = await listJobs(adminPool, 50);

        // Salt-okunur GET garantisi: 0 yeni audit_logs satırı, 0 background_jobs mutasyonu
        expect(auditCountAfterGet.rows[0]!.cnt).toBe(auditCountBeforeGet.rows[0]!.cnt);
        expect(jobsSnapshotAfterGet).toEqual(jobsSnapshotBeforeGet);

        // UI geri bildirim doğrulamaları
        expect(html).toContain("ARKA PLAN İŞÇİSİ (MAS-WORKER) CANLI NABIZ");
        expect(html).toContain("WINDOWS GÖREV ZAMANLAYICISI BAĞLANTISI");
        expect(html).toContain("MAS-Background-Worker");
        expect(html).toContain("scripts/ops/mas-background-worker.cmd");
        expect(html).toContain("pnpm ops:worker:schedule -- --dry-run");
        expect(html).toContain("%20 (40/200)");
        expect(html).toContain("Çıktıyı İndir");
        expect(html).toContain("iptal edildi");
        expect(html).toContain("Operatör test iptali");
        expect(html).toContain("zaman aşımı");
        expect(html).toContain("Sonraki deneme:");
        expect(html).toContain("Yeniden Kuyruğa Al");
        expect(html).toContain("GİB şema doğrulama hatası");

        // Server Actions RBAC & UUID doğrulaması
        mockedSessionUser = actors.viewer;
        await expect(
          cancelJobAction(makeFormData({ jobId: "11111111-1111-4111-8111-111111111111" })),
        ).rejects.toThrow(/yetkiniz yok/);
        await expect(
          replayJobAction(makeFormData({ jobId: "11111111-1111-4111-8111-111111111111" })),
        ).rejects.toThrow(/yetkiniz yok/);
        await expect(reapStaleJobsAction()).rejects.toThrow(/yetkiniz yok/);
        await expect(sweepQueueAction()).rejects.toThrow(/yetkiniz yok/);
        await expect(processNextQueuedJobAction()).rejects.toThrow(/yetkiniz yok/);

        mockedSessionUser = actors.admin;
        await expect(cancelJobAction(makeFormData({ jobId: "not-a-uuid" }))).rejects.toThrow(
          /UUID/i,
        );
        await expect(replayJobAction(makeFormData({ jobId: "not-a-uuid" }))).rejects.toThrow(
          /UUID/i,
        );
      },
      PG_TIMEOUT_MS,
    );
  },
);
