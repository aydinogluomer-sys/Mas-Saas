// F9.3 — İzleme ve İkinci Operatör Tatbikatı (Ops Recovery Lead `OPS-02`).
//
// VERİ SINIFI: DISPOSABLE_SYNTHETIC.
// Bu betik canlı `mas_radar_dev` veritabanına KESİNLİKLE bağlanmaz ve canlı süreçleri durdurmaz.
// Tüm adımlar yalnız harcanabilir `mas_radar_f93_ops_drill_verify` (ve geri yükleme adımında
// `mas_radar_f93_restore_target_verify`) üzerinde ve izole geçici klasörlerde yürütülür;
// `finally` bloğunda `DROP DATABASE IF EXISTS ... WITH (FORCE)` ile silinip `pg_database = 0` doğrulanır.
//
// Kullanım:
//   node --import tsx scripts/ops/run-second-operator-drill.ts \
//     [--disposable-db mas_radar_f93_ops_drill_verify] \
//     [--json-out docs/release-evidence/pr-2026-11-28/F9.3-monitoring-and-second-operator.json]

import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";

import { DocumentIntegrityError, readStored, storeFile, verifyStored } from "../../src/lib/documents/storage";
import { deliverAlerts } from "../../src/lib/ops/alert-delivery";
import { decryptBackupBufferAes256Gcm, encryptBackupFileAes256Gcm } from "../../src/lib/ops/backup-crypto";
import { isUnreadableTelemetryValue, outboxUncertainAlert } from "../../src/lib/ops/telemetry-alerts";
import {
  assertValidIncidentResolutionEvidence,
  claimAndDispatchOutbox,
  computeNotificationIdempotencyKey,
  enqueueOutboxNotification,
  evaluateAndRecordOpsIncidents,
  resolveOpsIncidentVerified,
  type IncidentResolutionEvidence,
} from "../../src/lib/reminders/outbox";
import { mockTransport, type DeliveryResult, type Transport } from "../../src/lib/reminders/transport";
import { swapDatabase } from "../db/app-url";
import { validateDisposableTargetDb } from "../db/disposable-guard";
import { isDisposableDatabaseName } from "../db/owner-url";
import {
  assertLocalPgReachable,
  createDisposableLocalDb,
  dumpDatabaseToFileLocal,
  listDumpLocal,
  psqlLocalFile,
  restoreIntoDisposableLocalDb,
} from "../db/pg-local-admin";
import {
  archiveDocumentVault,
  sha256OfFile,
  writeSha256Sidecar,
} from "./backup-lib";
import { runTelemetryWatch } from "./telemetry-watch";
import type { DocumentVaultRestoreVerification } from "./verify-restore-drill-fast";

const ROOT = process.cwd();
export const DEFAULT_F93_DISPOSABLE_DB = "mas_radar_f93_ops_drill_verify";
export const DEFAULT_F93_RESTORE_TARGET_DB = "mas_radar_f93_restore_target_verify";

export interface DrillAssertion {
  check: string;
  pass: boolean;
  detail: string;
}

export interface DrillStepReceipt {
  stepId:
    | "DRILL-01-START-STOP-PROBES"
    | "DRILL-02-DB-AND-CAS-RESTORE"
    | "DRILL-03-DUAL-OPERATOR-USER-ADMIN"
    | "DRILL-04-INCIDENT-LIFECYCLE-AND-OUTBOX";
  title: string;
  runbookRefs: string[];
  command: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number;
  assertionCount: number;
  assertions: DrillAssertion[];
  metrics: Record<string, unknown>;
  result: "PASS" | "FAIL";
  stepSignatureSha256: string;
}

export interface RunbookAuditFinding {
  id: string;
  severity: "HIGH" | "MEDIUM" | "LOW";
  files: string[];
  issue: string;
  f94ConsolidationAction: string;
}

export interface SecondOperatorDrillReceipt {
  receiptKind: "mas-f93-second-operator-drill-v1";
  featureId: "F9.3";
  ownerRole: "OPS-02 (Ops Recovery Lead — F7 erişilebilirlik sorumlusundan bağımsız)";
  dataClass: "DISPOSABLE_SYNTHETIC";
  generatedAt: string;
  gitCommitSha: string;
  disposablePrimaryDb: string;
  disposableRestoreTargetDb: string;
  liveDbTouched: false;
  hostDiskTelemetry: {
    totalBytes: number;
    freeBytes: number;
    totalGiB: number;
    freeGiB: number;
    freePercent: number;
    thresholdGiB: number;
    criticalGiB: number;
    honestLowDiskAlertFired: boolean;
  };
  steps: DrillStepReceipt[];
  runbookAuditFindingsForF94: RunbookAuditFinding[];
  cleanupVerification: {
    primaryDbDroppedWithForce: boolean;
    restoreTargetDbDroppedWithForce: boolean;
    remainingF93DatabasesInPgCatalog: number;
    tempDirsRemoved: boolean;
  };
  technicalDrillResult: "PASS" | "FAIL";
  humanSecondOperatorLiveSignoffStatus: "PENDING_HUMAN_OP2_HANDOFF";
  overallCardStatus: "BLOCKED";
  blockerCode: "HUMAN-OP2-HANDOFF";
  receiptSha256: string;
}

/**
 * Demonstrates the PowerShell `.env.local` extraction defect in `docs/ops/*.md` (`DOC-F93-03`):
 * `(Select-String -Path .env.local -Pattern '^DATABASE_URL=').Line -replace '^DATABASE_URL=',''`
 * leaves surrounding double/single quotes intact, which breaks `src/lib/env.ts` (`startsWith("postgres://")`).
 */
export function extractEnvValueRunbookUnsafe(rawContent: string, key: string): string | null {
  const prefix = `${key}=`;
  for (const rawLine of rawContent.split(/\r?\n/)) {
    if (rawLine.startsWith(prefix)) {
      return rawLine.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Safe `.env.local` key extractor for second-operator automation: trims CR/LF, whitespace,
 * and balanced surrounding single/double quotes without evaluating shell expansions.
 */
export function extractEnvValueSafeUnquoted(rawContent: string, key: string): string | null {
  for (const rawLine of rawContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 0) continue;
    const candidateKey = trimmed.slice(0, eqIdx).trim();
    if (candidateKey !== key) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    return val;
  }
  return null;
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = canonicalizeForHash((value as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return value;
}

export function computeDrillReceiptSignature(payloadWithoutSig: unknown): string {
  const serialized = JSON.stringify(canonicalizeForHash(payloadWithoutSig));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

export const F93_RUNBOOK_AUDIT_FINDINGS: readonly RunbookAuditFinding[] = Object.freeze([
  {
    id: "DOC-F93-01",
    severity: "HIGH",
    files: [
      "docs/ops/start.md",
      "docs/ops/restore.md",
      "docs/ops/incident.md",
      "docs/ops/db-full.md",
      "docs/ops/backup.md",
    ],
    issue:
      "Runbook doğrulama ve STOP CONDITION adımlarında şema defteri hâlâ '113 / 0113' olarak yazılı (ör. start.md:161,186 '113 / 0113 dışındaki herhangi bir değerde DURUN'). Güncel şema defteri '125 / 0125' olduğundan ikinci operatör birebir belgeyi izlediğinde yanlış pozitif durdurma tetiklenir.",
    f94ConsolidationAction:
      "Tüm şema defteri beklentilerini dinamik `supabase/migrations/*.sql` sayısına ('125 / 0125') ve `/health` -> `checks.schemaParityStatus === 'PARITY_OK'` kontrolüne güncelle.",
  },
  {
    id: "DOC-F93-02",
    severity: "MEDIUM",
    files: [
      "docs/ops/start.md",
      "docs/ops/stop.md",
      "docs/ops/restore.md",
      "docs/ops/user-creation.md",
      "docs/ops/role-change.md",
      "docs/ops/password-rotation.md",
      "docs/ops/incident.md",
      "docs/ops/telemetry-alerting.md",
      "docs/ops/db-full.md",
    ],
    issue:
      "Tüm runbook başlıkları ve PowerShell `Set-Location` örnekleri birinci operatörün kişisel kullanıcı profil yoluna sabitlenmiş durumda.",
    f94ConsolidationAction:
      "Sabit kullanıcı profili yollarını `<KURULUM_DİZİNİ>` (ör. `C:\\MAS\\Mas-Saas`) yer tutucusuyla standartlaştır.",
  },
  {
    id: "DOC-F93-03",
    severity: "HIGH",
    files: [
      "docs/ops/start.md",
      "docs/ops/restore.md",
      "docs/ops/user-creation.md",
      "docs/ops/role-change.md",
      "docs/ops/password-rotation.md",
      "docs/ops/incident.md",
    ],
    issue:
      "PowerShell `.env.local` okuma tek-satırlıkları `(Select-String ...).Line -replace '^DATABASE_URL=',''` tırnak işaretlerini (\"...\") temizlemiyor; `.env.local` tırnaklı yazıldığında `src/lib/env.ts` `startsWith('postgres://')` kontrolü çöküyor.",
    f94ConsolidationAction:
      "PowerShell örneklerine `.Trim().Trim('\"').Trim(\"'\")` ekle veya doğrudan `.env.local` okuyan güvenli yardımcı betikleri (`pnpm ops:telemetry:watch`) referans ver.",
  },
  {
    id: "DOC-F93-04",
    severity: "MEDIUM",
    files: ["docs/ops/start.md", "docs/ops/stop.md"],
    issue:
      "`start-production.cmd` ve `stop-production.cmd` sarmalayıcıları ile katılımsız `--no-browser --no-pause` bayrakları ve `pnpm ops:worker:schedule install --apply` için Yönetici (Elevated PowerShell / S4U) gereksinimi belgelenmemiş.",
    f94ConsolidationAction:
      "`start.md` ve `stop.md` içine tek-komut `.cmd` başlatıcılarını, bayraklarını ve S4U yükseltilmiş kabuk şartını ekle.",
  },
  {
    id: "DOC-F93-05",
    severity: "HIGH",
    files: ["docs/ops/restore.md"],
    issue:
      "`restore.md` yalnız `.dump` veritabanı geri yüklemesini anlatıyor; doküman kasası (`-documents.tar.gz` + `-documents.manifest.json`) CAS geri yükleme adımı (`G12`), `verify-restore-drill-fast.ts` komutu ve `dropdb.exe --force --if-exists` bayrakları eksik.",
    f94ConsolidationAction:
      "`restore.md` belgesine veritabanı + CAS doküman kasası birleşik geri yükleme prosedürünü ve `--force --if-exists` bayraklarını ekle.",
  },
  {
    id: "DOC-F93-06",
    severity: "MEDIUM",
    files: ["docs/ops/user-creation.md"],
    issue:
      "`user-creation.md:68` admin olmayan kullanıcıları parola değiştirmek için yalnız admin erişimli `/system/security` adresine yönlendiriyor (doğrusu `/change-password`, migrasyon `0096`); ayrıca `seed-admin.ts` için `audit_logs` (`create_user`) kaydı oluştuğunu söylüyor oysa `seed-admin.ts` doğrudan owner SQL çalıştırır.",
    f94ConsolidationAction:
      "Self-servis parola değiştirme yolunu `/change-password` olarak düzelt; rutin kullanıcı açılışında `/system/security` (`createUser` -> `audit_logs`), yalnız ilk kurulumda `seed-admin.ts` ayrımını netleştir.",
  },
  {
    id: "DOC-F93-07",
    severity: "MEDIUM",
    files: ["docs/ops/role-change.md"],
    issue:
      "İkinci operatör (`finance_approver` / `finance_manager` / `admin`) eklendiğinde veya çıkarıldığında `approval_governance_settings` (`allow_single_operator_self_approval = false`) ve aktif onaycı sayısı (`>= 2`) doğrulama adımı yer almıyor.",
    f94ConsolidationAction:
      "`role-change.md` içine 4-göz (`maker <> checker`) ve `allow_single_operator_self_approval = false` kontrol adımını ekle.",
  },
  {
    id: "DOC-F93-08",
    severity: "MEDIUM",
    files: ["docs/ops/password-rotation.md"],
    issue:
      "Sınıf 1 (`postgres` owner) parola rotasyonunda `MAS-Nakit-Radar-Telemetri-Gozetim`, `MAS-Nakit-Radar-Gunluk-Yedek` ve `MAS-Nakit-Radar-Arka-Plan-Isci` görevlerinin geçici durdurulması ile Sınıf 4 altında `BACKUP_ENCRYPTION_KEY`, `SMS_API_*`, `WHATSAPP_API_*` anahtarları eksik.",
    f94ConsolidationAction:
      "Zamanlanmış görev duraklatma/yeniden etkinleştirme adımlarını ve eksiksiz dış entegrasyon anahtar envanterini `password-rotation.md` içine ekle.",
  },
  {
    id: "DOC-F93-09",
    severity: "HIGH",
    files: ["docs/ops/incident.md", "docs/ops/stop.md"],
    issue:
      "`incident.md:110` ve `stop.md:174` temiz kabukta doğrudan `pnpm ops:telemetry` çalıştırıyor (`MIGRATION_DATABASE_URL` ortamda yoksa hata verir; `.env.local` okuyan komut `pnpm ops:telemetry:watch`). Ayrıca `public.ops_incidents` (`OPEN` -> `ACKNOWLEDGED` -> kanıtlı `RESOLVED`) ve `notification_outbox` (`delivery_uncertain`) mutabakat adımları belgede yok.",
    f94ConsolidationAction:
      "Komutu `pnpm ops:telemetry:watch` olarak düzelt; `ops_incidents` yaşam döngüsü (`IncidentResolutionEvidence`) ve `delivery_uncertain` mutabakat akışını `incident.md` içine ekle.",
  },
  {
    id: "DOC-F93-10",
    severity: "MEDIUM",
    files: ["docs/ops/telemetry-alerting.md", "docs/ops/db-full.md"],
    issue:
      "`telemetry-alerting.md` içinde yeni `disk_free_gb`, `worker_heartbeat_age_min`, `offdevice_backup_status`, `outbox_delivery_uncertain` sinyalleri ve `[UNKNOWN][P0]` (`exit 3`) durum makinesi yer almıyor.",
    f94ConsolidationAction:
      "Tam sinyal tablosunu, eşiklerini (`MAS_DISK_MIN_FREE_GB=5`, `MAS_WORKER_MAX_AGE_MINUTES=90`, `MAS_BACKUP_MAX_AGE_HOURS=36`) ve `ops_incidents` durum geçişlerini belgeye işle.",
  },
]);

function resolveCandidateEnvLocalFiles(): string[] {
  const out = [path.join(ROOT, ".env.local")];
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    if (commonDir) {
      const mainRoot = path.dirname(path.resolve(ROOT, commonDir));
      const candidate = path.join(mainRoot, ".env.local");
      if (!out.includes(candidate)) out.push(candidate);
    }
  } catch {
    /* ignore */
  }
  return out;
}

function readMergedEnvLocalSafe(): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const file of resolveCandidateEnvLocalFiles()) {
    if (!existsSync(file)) continue;
    const content = readFileSync(file, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = extractEnvValueSafeUnquoted(trimmed, k);
      if (k && v !== null && !(k in merged)) {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function resolveGitHeadSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    return "unknown";
  }
}

function buildStepReceipt(params: {
  stepId: DrillStepReceipt["stepId"];
  title: string;
  runbookRefs: string[];
  command: string;
  startedAtMs: number;
  assertions: DrillAssertion[];
  metrics: Record<string, unknown>;
}): DrillStepReceipt {
  const finishedAtMs = Date.now();
  const startedAt = new Date(params.startedAtMs).toISOString();
  const finishedAt = new Date(finishedAtMs).toISOString();
  const durationMs = Math.max(1, finishedAtMs - params.startedAtMs);
  const allPass = params.assertions.length > 0 && params.assertions.every((a) => a.pass);
  const exitCode = allPass ? 0 : 1;
  const result: "PASS" | "FAIL" = allPass ? "PASS" : "FAIL";
  const unsigned = {
    stepId: params.stepId,
    title: params.title,
    runbookRefs: params.runbookRefs,
    command: params.command,
    startedAt,
    finishedAt,
    durationMs,
    exitCode,
    assertionCount: params.assertions.length,
    assertions: params.assertions,
    metrics: params.metrics,
    result,
  };
  return {
    ...unsigned,
    stepSignatureSha256: computeDrillReceiptSignature(unsigned),
  };
}

function runNodeTsxSubprocess(
  scriptRelPath: string,
  args: string[],
  envOverrides: Record<string, string>,
): { code: number; out: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...envOverrides,
  };
  try {
    const out = execFileSync(process.execPath, ["--import", "tsx", path.join(ROOT, scriptRelPath), ...args], {
      cwd: ROOT,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: err.status ?? 1,
      out: `${err.stdout?.toString() ?? ""}${err.stderr?.toString() ?? ""}`,
    };
  }
}

function runNodeTsxSubprocessAsync(
  scriptRelPath: string,
  args: string[],
  envOverrides: Record<string, string>,
): Promise<{ code: number; out: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...envOverrides,
  };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", path.join(ROOT, scriptRelPath), ...args],
      { cwd: ROOT, env, encoding: "utf8", timeout: 120_000 },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
        resolve({ code: exitCode, out: `${stdout ?? ""}${stderr ?? ""}` });
      },
    );
  });
}

function parseArgs(argv: string[]): { disposableDb: string; jsonOut: string | null } {
  let disposableDb = DEFAULT_F93_DISPOSABLE_DB;
  let jsonOut: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--disposable-db" && argv[i + 1]) {
      disposableDb = argv[i + 1]!.trim();
      i += 1;
    } else if (a === "--json-out" && argv[i + 1]) {
      jsonOut = argv[i + 1]!.trim();
      i += 1;
    }
  }
  return { disposableDb, jsonOut };
}

export async function runSecondOperatorDrill(opts: {
  disposableDb?: string;
  restoreTargetDb?: string;
  jsonOutPath?: string | null;
} = {}): Promise<SecondOperatorDrillReceipt> {
  const primaryDb = opts.disposableDb ?? DEFAULT_F93_DISPOSABLE_DB;
  const restoreDb = opts.restoreTargetDb ?? DEFAULT_F93_RESTORE_TARGET_DB;

  if (!isDisposableDatabaseName(primaryDb) || primaryDb === "mas_radar_dev") {
    throw new Error(`GÜVENLİK DURDURMASI: Birincil tatbikat veritabanı harcanabilir olmalıdır (${primaryDb}).`);
  }
  if (!isDisposableDatabaseName(restoreDb) || restoreDb === "mas_radar_dev" || restoreDb === primaryDb) {
    throw new Error(`GÜVENLİK DURDURMASI: İkincil geri yükleme veritabanı ayrı ve harcanabilir olmalıdır (${restoreDb}).`);
  }

  const envLocal = readMergedEnvLocalSafe();
  const rawOwnerTemplate =
    process.env.MIGRATION_DATABASE_URL?.trim() ||
    envLocal.MIGRATION_DATABASE_URL ||
    `postgres://postgres:postgres@127.0.0.1:${process.env.MAS_PG_PORT ?? "5432"}/postgres`;
  const rawAppTemplate =
    process.env.MAS_APP_DATABASE_URL?.trim() ||
    envLocal.DATABASE_URL ||
    "";

  const disposableOwnerUrl = swapDatabase(rawOwnerTemplate, primaryDb);
  const disposableRestoreOwnerUrl = swapDatabase(rawOwnerTemplate, restoreDb);
  const maintenanceOwnerUrl = swapDatabase(rawOwnerTemplate, "postgres");

  const dropDisposableDbWithForce = async (targetDb: string): Promise<void> => {
    if (
      !isDisposableDatabaseName(targetDb) ||
      targetDb === "mas_radar_dev" ||
      targetDb === "postgres" ||
      !/^[a-z0-9_]+$/.test(targetDb)
    ) {
      throw new Error(`GÜVENLİK DURDURMASI: Güvenli olmayan DROP DATABASE hedefi reddedildi (${targetDb}).`);
    }
    const maintPool = new Pool({
      connectionString: maintenanceOwnerUrl,
      max: 1,
      connectionTimeoutMillis: 30_000,
    });
    try {
      await maintPool.query(`DROP DATABASE IF EXISTS "${targetDb}" WITH (FORCE)`);
    } finally {
      await maintPool.end().catch(() => {});
    }
  };

  const countRemainingDatabases = async (names: readonly string[]): Promise<number> => {
    const maintPool = new Pool({
      connectionString: maintenanceOwnerUrl,
      max: 1,
      connectionTimeoutMillis: 30_000,
    });
    try {
      const res = await maintPool.query<{ cnt: number }>(
        `select count(*)::int as cnt from pg_database where datname = any($1::text[])`,
        [names],
      );
      return Number(res.rows[0]?.cnt ?? -1);
    } finally {
      await maintPool.end().catch(() => {});
    }
  };

  if (!rawAppTemplate) {
    throw new Error("mas_radar_app çalışma zamanı bağlantı şablonu (.env.local DATABASE_URL veya MAS_APP_DATABASE_URL) bulunamadı.");
  }
  const disposableAppUrl = swapDatabase(rawAppTemplate, primaryDb);
  const appParsed = new URL(disposableAppUrl);
  if (appParsed.username !== "mas_radar_app") {
    throw new Error(`GÜVENLİK DURDURMASI: Çalışma zamanı rolü 'mas_radar_app' olmalıdır (bulunan: ${appParsed.username}).`);
  }

  validateDisposableTargetDb(
    { MIGRATION_DATABASE_URL: disposableOwnerUrl, DATABASE_URL: disposableAppUrl },
    ["MIGRATION_DATABASE_URL", "DATABASE_URL"],
    "f9.3:second-operator-drill",
  );

  const pgBinDir = process.env.MAS_PG_BIN_DIR?.trim() || envLocal.MAS_PG_BIN_DIR || "";
  if (pgBinDir) {
    process.env.MAS_PG_BIN_DIR = pgBinDir;
  }
  // Zorla harcanabilir DB ortamına kilitle — `mas_radar_dev` hiçbir alt süreçte veya havuzda görünmez.
  process.env.MIGRATION_DATABASE_URL = disposableOwnerUrl;
  process.env.DATABASE_URL = disposableAppUrl;

  const gitCommitSha = resolveGitHeadSha();
  if (/^[0-9a-f]{40}$/i.test(gitCommitSha)) {
    process.env.APP_COMMIT_SHA = gitCommitSha;
  }

  assertLocalPgReachable();

  const drillTmpRoot = mkdtempSync(path.join(os.tmpdir(), "mas-f93-drill-"));
  const steps: DrillStepReceipt[] = [];
  let ownerPool: Pool | null = null;
  let appDbModule: typeof import("../../src/lib/db") | null = null;

  // Measure live host disk telemetry honestly (default threshold 5 GiB, critical 2 GiB).
  const fsStats = statfsSync(ROOT);
  const totalBytes = Number(fsStats.blocks) * Number(fsStats.bsize);
  const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
  const totalGiB = Number((totalBytes / (1024 ** 3)).toFixed(2));
  const freeGiB = Number((freeBytes / (1024 ** 3)).toFixed(2));
  const freePercent = totalBytes > 0 ? Number(((freeBytes / totalBytes) * 100).toFixed(2)) : 0;

  let primaryDbDroppedWithForce = false;
  let restoreTargetDbDroppedWithForce = false;
  let remainingF93DatabasesInPgCatalog = -1;
  let tempDirsRemoved = false;

  try {
    // ── Provision fresh disposable database (`mas_radar_f93_ops_drill_verify`) ────────────────
    await dropDisposableDbWithForce(primaryDb);
    await dropDisposableDbWithForce(restoreDb);
    createDisposableLocalDb(primaryDb);
    psqlLocalFile(primaryDb, path.join(ROOT, "scripts", "db", "local-bootstrap.sql"));

    const migRes = runNodeTsxSubprocess("scripts/db/migrate.ts", [], {
      MIGRATION_DATABASE_URL: disposableOwnerUrl,
      DATABASE_URL: disposableAppUrl,
    });
    if (migRes.code !== 0) {
      throw new Error(`Harcanabilir DB migrasyonu başarısız (${primaryDb}): ${migRes.out}`);
    }
    psqlLocalFile(primaryDb, path.join(ROOT, "supabase", "seed.sql"));
    const sysActorRes = runNodeTsxSubprocess("scripts/db/seed-system-actor.ts", [], {
      MIGRATION_DATABASE_URL: disposableOwnerUrl,
      DATABASE_URL: disposableAppUrl,
    });
    if (sysActorRes.code !== 0) {
      throw new Error(`seed-system-actor başarısız (${primaryDb}): ${sysActorRes.out}`);
    }

    ownerPool = new Pool({ connectionString: disposableOwnerUrl, max: 3 });

    // Dynamically import app runtime modules AFTER `process.env.DATABASE_URL` points to `primaryDb`.
    appDbModule = await import("../../src/lib/db");
    const schemaParityModule = await import("../../src/lib/db/schema-parity");
    const restoreDrillModule = await import("./verify-restore-drill-fast");
    const authModule = await import("../../src/lib/auth");
    const usersEngine = await import("../../src/lib/users/engine");
    const approvalsEngine = await import("../../src/lib/approvals/engine");
    const readyRoute = await import("../../src/app/ready/route");
    const healthRoute = await import("../../src/app/health/route");
    const versionRoute = await import("../../src/app/version/route");

    /* ══════════════════════════════════════════════════════════════════════════════════════════
     * DRILL-01: İzole Start / Stop & Probe Hazırlık Kontrolü (/ready, /health, /version) + Disk
     * ══════════════════════════════════════════════════════════════════════════════════════════ */
    {
      const t0 = Date.now();
      const assertions: DrillAssertion[] = [];
      const workerStatePath = path.join(drillTmpRoot, "worker-state.json");
      const backupDir = path.join(drillTmpRoot, "backups-step1");
      const alertLogPath = path.join(drillTmpRoot, "alerts-step1.jsonl");
      const snapshotJsonPath = path.join(drillTmpRoot, "telemetry-step1.json");
      mkdirSync(backupDir, { recursive: true });
      writeFileSync(path.join(backupDir, "daily-f93-fresh.dump"), "f93-fresh-dump-marker", "utf8");

      const writeFreshWorker = () => {
        const nowIso = new Date().toISOString();
        writeFileSync(
          workerStatePath,
          JSON.stringify({
            lastHourlySlot: null,
            lastDailyDate: null,
            updatedAt: nowIso,
            lastHeartbeatAt: nowIso,
            lastHourlySuccessAt: nowIso,
            lastDailySuccessAt: nowIso,
            lastBatchStatus: "ok",
            lastCorrelationId: "f93-drill-worker-ok",
          }),
          "utf8",
        );
      };
      writeFreshWorker();

      // Seed a valid workbook import so `latest_import_age_days` is healthy (`0` days) during probe & disk check.
      await ownerPool.query(`
        with wb as (
          insert into public.source_workbooks (original_filename, status)
          values ('f93-drill-valid-import.xlsx', 'parsed')
          returning id
        ), sh as (
          insert into public.source_sheets
            (workbook_id, sheet_name, sheet_name_normalized, sheet_index, row_count, column_count, detected_type, parse_confidence)
          select id, 'Nakit', 'nakit', 0, 2, 2, 'payment_day_matrix', 'high' from wb
          returning id, workbook_id
        )
        insert into public.import_rows
          (workbook_id, sheet_id, row_index, row_json, row_hash, detected_entity_type)
        select workbook_id, id, 1, '{"A":{"v":"F93","t":"s"}}'::jsonb, 'f93-drill-import-hash-1', 'payment'
        from sh
      `);

      // 1a. Run `roles-verify.ts` against disposable DB
      const rolesRes = runNodeTsxSubprocess("scripts/db/roles-verify.ts", [], {
        MIGRATION_DATABASE_URL: disposableOwnerUrl,
        DATABASE_URL: disposableAppUrl,
      });
      assertions.push({
        check: "db:roles:verify (8/8 rol + RLS + NOINHERIT kontratı)",
        pass: rolesRes.code === 0 && /8\/8 kontrol geçti/.test(rolesRes.out),
        detail: `exit=${rolesRes.code}`,
      });

      // 1b. Run `prepare-runtime.ts` against disposable DB
      const prepRes = runNodeTsxSubprocess("scripts/prepare-runtime.ts", [], {
        DATABASE_URL: disposableAppUrl,
        MIGRATION_DATABASE_URL: disposableOwnerUrl,
      });
      assertions.push({
        check: "prepare-runtime.ts (başlangıç penceresi hazırlığı idempotent çalışır)",
        pass: prepRes.code === 0,
        detail: `exit=${prepRes.code}`,
      });

      // 1c. Mount isolated loopback HTTP server serving the REAL `/ready`, `/health`, `/version` Next route handlers
      const prevWorkerEnv = process.env.MAS_WORKER_STATE_PATH;
      process.env.MAS_WORKER_STATE_PATH = workerStatePath;

      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = `http://127.0.0.1${req.url ?? "/"}`;
          const webReq = new Request(reqUrl, {
            method: req.method ?? "GET",
            headers: { host: req.headers.host ?? "127.0.0.1" },
          });
          let webRes: Response;
          if (req.url?.startsWith("/ready")) {
            webRes = await readyRoute.GET(webReq);
          } else if (req.url?.startsWith("/health")) {
            webRes = await healthRoute.GET(webReq);
          } else if (req.url?.startsWith("/version")) {
            webRes = await versionRoute.GET(webReq);
          } else {
            res.writeHead(404);
            res.end("not found");
            return;
          }
          const bodyText = await webRes.text();
          const outHeaders: Record<string, string> = {};
          webRes.headers.forEach((v, k) => {
            outHeaders[k] = v;
          });
          res.writeHead(webRes.status, outHeaders);
          res.end(bodyText);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "error", detail: (err as Error).message }));
        }
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      let healthBodyParsed: Record<string, unknown> = {};
      let versionBodyParsed: Record<string, unknown> = {};
      let corruptHealthStatus = 0;
      let corruptHealthState = "";
      let liveHostDiskAlertFired = false;
      let liveHostDiskSignalValue = "";

      try {
        const [readyResp, healthResp, versionResp] = await Promise.all([
          fetch(`${baseUrl}/ready`, { cache: "no-store" }),
          fetch(`${baseUrl}/health`, { cache: "no-store" }),
          fetch(`${baseUrl}/version`, { cache: "no-store" }),
        ]);
        const readyJson = (await readyResp.json()) as { status?: string; app?: string };
        healthBodyParsed = (await healthResp.json()) as Record<string, unknown>;
        versionBodyParsed = (await versionResp.json()) as Record<string, unknown>;
        const healthChecks = (healthBodyParsed.checks ?? {}) as Record<string, unknown>;
        const schemaParityObj = (healthChecks.schemaParity ?? {}) as Record<string, unknown>;

        assertions.push({
          check: "GET /ready -> HTTP 200, status='ready', x-request-id başlığı mevcut",
          pass:
            readyResp.status === 200 &&
            readyJson.status === "ready" &&
            readyJson.app === "up" &&
            Boolean(readyResp.headers.get("x-request-id")),
          detail: `status=${readyResp.status} xRequestId=${Boolean(readyResp.headers.get("x-request-id"))}`,
        });

        assertions.push({
          check: "GET /health -> HTTP 200, db='up', runtimeRoleSafe=true, schema='125/0125', workerHeartbeatFresh=true",
          pass:
            healthResp.status === 200 &&
            healthBodyParsed.status === "ok" &&
            healthBodyParsed.telemetryState === "OK" &&
            healthBodyParsed.db === "up" &&
            healthChecks.runtimeRoleSafe === true &&
            schemaParityObj.aligned === true &&
            schemaParityObj.actualCount === 125 &&
            schemaParityObj.actualLatestVersion === "0125" &&
            healthChecks.workerHeartbeatFresh === true &&
            healthChecks.workerTelemetryState === "OK",
          detail: `status=${healthResp.status} telemetryState=${String(healthBodyParsed.telemetryState)} roleSafe=${String(healthChecks.runtimeRoleSafe)}`,
        });

        assertions.push({
          check: "GET /version -> HTTP 200, 40-karakter commit SHA ve expectedSchemaLedger='125/0125'",
          pass:
            versionResp.status === 200 &&
            typeof versionBodyParsed.commit === "string" &&
            /^[0-9a-f]{40}$/i.test(versionBodyParsed.commit) &&
            versionBodyParsed.expectedSchemaLedger === "125/0125",
          detail: `status=${versionResp.status} commit=${String(versionBodyParsed.commit).slice(0, 12)} expectedLedger=${String(versionBodyParsed.expectedSchemaLedger)}`,
        });

        // Fail-closed negative check: corrupt worker heartbeat file must make `/health` return 503 UNKNOWN
        writeFileSync(workerStatePath, "{corrupt-worker-heartbeat", "utf8");
        const corruptResp = await fetch(`${baseUrl}/health`, { cache: "no-store" });
        const corruptJson = (await corruptResp.json()) as {
          telemetryState?: string;
          checks?: { workerTelemetryState?: string };
        };
        corruptHealthStatus = corruptResp.status;
        corruptHealthState = String(corruptJson.telemetryState ?? "");
        assertions.push({
          check: "GET /health bozuk işçi telemetrisinde HTTP 503 + telemetryState='UNKNOWN' döner (asla 200 OK değil)",
          pass:
            corruptResp.status === 503 &&
            corruptJson.telemetryState === "UNKNOWN" &&
            corruptJson.checks?.workerTelemetryState === "UNKNOWN",
          detail: `status=${corruptResp.status} telemetryState=${corruptHealthState}`,
        });

        // Restore fresh worker state and run REAL `telemetry-snapshot.ts` with default MAS_DISK_MIN_FREE_GB=5 on live C:
        writeFreshWorker();
        const snapLiveDisk = await runNodeTsxSubprocessAsync(
          "scripts/ops/telemetry-snapshot.ts",
          ["--json", snapshotJsonPath],
          {
            MIGRATION_DATABASE_URL: disposableOwnerUrl,
            DATABASE_URL: disposableAppUrl,
            MAS_APP_BASE_URL: baseUrl,
            MAS_BACKUP_DIR: backupDir,
            MAS_WORKER_STATE_PATH: workerStatePath,
            MAS_DISK_CHECK_PATH: ROOT,
            MAS_DISK_MIN_FREE_GB: "5",
            MAS_ALERT_LOG: alertLogPath,
            MAS_ALERT_CHANNELS: "log",
          },
        );
        const snapParsed = JSON.parse(readFileSync(snapshotJsonPath, "utf8")) as {
          signals: Array<{ name: string; value: string; alert: boolean; severity: string | null }>;
        };
        const diskSig = snapParsed.signals.find((s) => s.name === "disk_free_gb");
        const probeLiveSig = snapParsed.signals.find((s) => s.name === "probe_liveness");
        const probeDepSig = snapParsed.signals.find((s) => s.name === "probe_dependency");
        const workerSig = snapParsed.signals.find((s) => s.name === "worker_heartbeat_age_min");
        liveHostDiskAlertFired = Boolean(diskSig?.alert);
        liveHostDiskSignalValue = diskSig?.value ?? "?";

        const expectedDiskAlert = freeGiB < 5;
        assertions.push({
          check: "telemetry-snapshot.ts canlı süreç uçlarını (probe_liveness, probe_dependency, worker_heartbeat_age_min) doğrular ve C: disk eşiğini (<5 GiB) dürüstçe raporlar",
          pass:
            probeLiveSig?.alert === false &&
            probeDepSig?.alert === false &&
            workerSig?.alert === false &&
            diskSig !== undefined &&
            diskSig.alert === expectedDiskAlert &&
            (expectedDiskAlert ? snapLiveDisk.code === 1 : snapLiveDisk.code === 0),
          detail: `hostFreeGiB=${freeGiB} diskSignal=${liveHostDiskSignalValue} diskAlert=${String(diskSig?.alert)} exit=${snapLiveDisk.code}`,
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (prevWorkerEnv === undefined) delete process.env.MAS_WORKER_STATE_PATH;
        else process.env.MAS_WORKER_STATE_PATH = prevWorkerEnv;
      }

      // Controlled stop check: port is closed and telemetry-snapshot immediately flags process failure
      let postStopRefused = false;
      try {
        await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(1500) });
      } catch {
        postStopRefused = true;
      }
      assertions.push({
        check: "Kontrollü durdurma sonrası izole port kapandı ve bağlantı reddedildi (stop.md doğrulaması)",
        pass: postStopRefused,
        detail: `port=${port} refused=${postStopRefused}`,
      });

      // Runbook `.env.local` quoted-value regression proof (`DOC-F93-03`)
      const sampleQuotedEnv = `DATABASE_URL="postgresql://127.0.0.1:5432/${primaryDb}"\n`;
      const unsafeExtracted = extractEnvValueRunbookUnsafe(sampleQuotedEnv, "DATABASE_URL");
      const safeExtracted = extractEnvValueSafeUnquoted(sampleQuotedEnv, "DATABASE_URL");
      assertions.push({
        check: "Runbook tırnaklı .env.local ayrıştırma kusuru (DOC-F93-03) tespit edildi ve güvenli ayrıştırıcı doğrulandı",
        pass:
          unsafeExtracted !== null &&
          unsafeExtracted.startsWith('"') &&
          safeExtracted !== null &&
          safeExtracted.startsWith("postgresql://"),
        detail: `unsafeStartsWithQuote=${String(unsafeExtracted?.startsWith('"'))} safeStartsWithPostgres=${String(safeExtracted?.startsWith("postgresql://"))}`,
      });

      steps.push(
        buildStepReceipt({
          stepId: "DRILL-01-START-STOP-PROBES",
          title: "İzole Başlatma / Durdurma, Probe Hazırlık Kontrolü (/ready, /health, /version) ve Canlı C: Disk Eşiği Doğrulaması",
          runbookRefs: ["docs/ops/start.md", "docs/ops/stop.md", "docs/ops/db-full.md"],
          command:
            "pnpm db:roles:verify ; node --import tsx scripts/prepare-runtime.ts ; GET /ready /health /version ; pnpm ops:telemetry",
          startedAtMs: t0,
          assertions,
          metrics: {
            isolatedLoopbackPort: port,
            corruptWorkerHealthHttpStatus: corruptHealthStatus,
            corruptWorkerHealthTelemetryState: corruptHealthState,
            hostDiskFreeGiB: freeGiB,
            hostDiskFreePercent: freePercent,
            liveHostDiskSignalValue,
            liveHostDiskAlertFired,
            versionCommitSha: versionBodyParsed.commit ?? null,
          },
        }),
      );
    }

    /* ══════════════════════════════════════════════════════════════════════════════════════════
     * DRILL-02: Harcanabilir DB + CAS Doküman Kasası Geri Yükleme Tatbikatı (restore.md)
     * ══════════════════════════════════════════════════════════════════════════════════════════ */
    {
      const t0 = Date.now();
      const assertions: DrillAssertion[] = [];
      const sourceVaultDir = path.join(drillTmpRoot, "vault-source");
      const restoredVaultDir = path.join(drillTmpRoot, "vault-restored");
      const drillBackupDir = path.join(drillTmpRoot, "backups-step2");
      mkdirSync(sourceVaultDir, { recursive: true });
      mkdirSync(drillBackupDir, { recursive: true });

      const prevVaultEnv = process.env.MAS_DOCUMENT_STORAGE_DIR;
      process.env.MAS_DOCUMENT_STORAGE_DIR = sourceVaultDir;

      let dumpBytes = 0;
      let dumpSha256 = "";
      let archiveSha256 = "";
      let restoredVerification: Omit<
        DocumentVaultRestoreVerification,
        "isolatedVaultCleaned"
      > | null = null;

      try {
        // Store 2 synthetic CAS files in `sourceVaultDir`
        const pdfBytes = Buffer.from(
          "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\nF93-SYNTHETIC-INVOICE-PDF\n",
          "utf8",
        );
        const csvBytes = Buffer.from(
          "tarih,aciklama,tutar,para_birimi\n2026-11-28,F93 Sentetik Tedarikci Odemesi,185400.50,TRY\n",
          "utf8",
        );
        const storedPdf = storeFile(pdfBytes, "pdf");
        const storedCsv = storeFile(csvBytes, "csv");

        // Seed synthetic party, payment, payment_instance, documents & attachments in `primaryDb`
        const seedIds = await ownerPool.query<{
          party_id: string;
          payment_id: string;
          doc1_id: string;
          doc2_id: string;
        }>(
          `with p as (
             insert into public.parties (name, normalized_name, party_type, approval_status)
             values ('F93 Sentetik Tedarikçi A.Ş.', 'f93 sentetik tedarikci a.s.', 'vendor', 'approved')
             returning id
           ), pay as (
             insert into public.payments (name, provider_party_id, recurrence_type, due_date, default_amount, currency, direction, status)
             select 'F93 Kira ve Hizmet Ödemesi', id, 'one_off', current_date, 185400.50, 'TRY', 'outflow', 'active'
             from p
             returning id, provider_party_id
           ), pi as (
             insert into public.payment_instances (payment_id, instance_month, due_date, amount, paid_amount, currency, direction, status)
             select id, date_trunc('month', current_date)::date, current_date, 185400.50, null, 'TRY', 'outflow', 'planned'
             from pay
             returning id
           ), d1 as (
             insert into public.documents (title, doc_type, status)
             values ('F93 Sentetik Fatura PDF', 'invoice_scan', 'active')
             returning id
           ), d2 as (
             insert into public.documents (title, doc_type, status)
             values ('F93 Sentetik Mutabakat CSV', 'report', 'active')
             returning id
           )
           select p.id::text as party_id, pay.id::text as payment_id, d1.id::text as doc1_id, d2.id::text as doc2_id
             from p, pay, d1, d2`,
        );
        const ids = seedIds.rows[0]!;
        await ownerPool.query(
          `insert into public.attachments
             (document_id, version_no, original_filename, storage_path, file_sha256, byte_size, mime_type)
           values
             ($1::uuid, 1, 'f93-fatura.pdf', $3, $4, $5, 'application/pdf'),
             ($2::uuid, 1, 'f93-mutabakat.csv', $6, $7, $8, 'text/csv')`,
          [
            ids.doc1_id,
            ids.doc2_id,
            storedPdf.storagePath,
            storedPdf.sha256,
            storedPdf.byteSize,
            storedCsv.storagePath,
            storedCsv.sha256,
            storedCsv.byteSize,
          ],
        );

        const preTotalsRes = await ownerPool.query<{ pay_sum: string; inst_sum: string }>(
          `select (select coalesce(sum(default_amount), 0)::text from public.payments) as pay_sum,
                  (select coalesce(sum(amount), 0)::text from public.payment_instances) as inst_sum`,
        );
        const preTotals = preTotalsRes.rows[0]!;

        // Dump primary disposable DB + archive CAS vault + AES-256-GCM roundtrip check
        const dumpPath = path.join(drillBackupDir, "daily-f93-drill.dump");
        dumpDatabaseToFileLocal(disposableOwnerUrl, dumpPath);
        const tocLines = listDumpLocal(dumpPath);
        dumpBytes = statSync(dumpPath).size;
        dumpSha256 = sha256OfFile(dumpPath);
        writeSha256Sidecar(dumpPath, dumpSha256);

        const vaultArchive = archiveDocumentVault(sourceVaultDir, dumpPath);
        archiveSha256 = vaultArchive.archiveSha256;

        // Verify optional AES-256-GCM backup encryption/decryption roundtrip with ephemeral 32-byte key
        const ephemeralEncKeyHex = randomBytes(32).toString("hex");
        const encPath = `${dumpPath}.enc`;
        encryptBackupFileAes256Gcm(dumpPath, encPath, ephemeralEncKeyHex);
        const decryptedBuf = decryptBackupBufferAes256Gcm(readFileSync(encPath), ephemeralEncKeyHex);
        const decryptedSha = createHash("sha256").update(decryptedBuf).digest("hex");
        assertions.push({
          check: "pg_dump -Fc + TOC okuma + AES-256-GCM şifreleme/çözme SHA-256 paritesi",
          pass: dumpBytes > 0 && tocLines.split(/\r?\n/).length > 50 && decryptedSha === dumpSha256,
          detail: `dumpBytes=${dumpBytes} shaMatch=${decryptedSha === dumpSha256}`,
        });

        // Restore into secondary disposable DB (`mas_radar_f93_restore_target_verify`)
        createDisposableLocalDb(restoreDb);
        psqlLocalFile(restoreDb, path.join(ROOT, "scripts", "db", "local-bootstrap.sql"));
        restoreIntoDisposableLocalDb(restoreDb, dumpPath);

        const restorePool = new Pool({ connectionString: disposableRestoreOwnerUrl, max: 2 });
        try {
          const parityCheck = await schemaParityModule.checkSchemaParity(restorePool);
          const summaryRes = await restorePool.query<{
            mig_cnt: number;
            max_ver: string;
            total_tbl: number;
            rls_tbl: number;
            total_vw: number;
            invoker_vw: number;
            pay_sum: string;
            inst_sum: string;
          }>(`
            select
              (select count(*)::int from public.schema_migrations) as mig_cnt,
              (select max(version)::text from public.schema_migrations) as max_ver,
              (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as total_tbl,
              (select count(*) filter (where c.relrowsecurity)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as rls_tbl,
              (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v') as total_vw,
              (select count(*) filter (where 'security_invoker=true' = any(coalesce(c.reloptions, array[]::text[])))::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v') as invoker_vw,
              (select coalesce(sum(default_amount), 0)::text from public.payments) as pay_sum,
              (select coalesce(sum(amount), 0)::text from public.payment_instances) as inst_sum
          `);
          const s = summaryRes.rows[0]!;

          const attRes = await restorePool.query<{
            storage_path: string;
            file_sha256: string;
            byte_size: string;
          }>(`select storage_path, file_sha256, byte_size::text as byte_size from public.attachments order by id asc`);

          assertions.push({
            check: "Geri yüklenen DB şema defteri (125/0125), RLS (132/132), security_invoker (91/91) ve parasal toplamlar kaynak DB ile birebir eşleşti",
            pass:
              parityCheck.aligned === true &&
              s.mig_cnt === 125 &&
              s.max_ver === "0125" &&
              s.total_tbl === 132 &&
              s.rls_tbl === 132 &&
              s.total_vw === 91 &&
              s.invoker_vw === 91 &&
              s.pay_sum === preTotals.pay_sum &&
              s.inst_sum === preTotals.inst_sum,
            detail: `ledger=${s.mig_cnt}/${s.max_ver} rls=${s.rls_tbl}/${s.total_tbl} views=${s.invoker_vw}/${s.total_vw} paySum=${s.pay_sum} instSum=${s.inst_sum}`,
          });

          // Restore CAS document vault archive and verify DB attachment <-> CAS SHA-256 parity (`G12`)
          restoredVerification = restoreDrillModule.restoreAndVerifyDocumentVaultArchive({
            archivePath: vaultArchive.archivePath,
            manifestPath: vaultArchive.manifestPath,
            targetVaultDir: restoredVaultDir,
            expectedDbAttachments: attRes.rows.map((r) => ({
              storage_path: r.storage_path,
              file_sha256: r.file_sha256,
              byte_size: Number(r.byte_size),
            })),
          });

          assertions.push({
            check: "Doküman kasası (.tar.gz + manifest) geri yüklendi ve tüm DB attachments CAS SHA-256 doğrulamasından geçti (G12)",
            pass:
              restoredVerification.filesRestored === 2 &&
              restoredVerification.allManifestHashesMatched === true &&
              restoredVerification.dbAttachmentRowsChecked === 2 &&
              restoredVerification.dbAttachmentsShaMatched === true,
            detail: `files=${restoredVerification.filesRestored} dbAttachments=${restoredVerification.dbAttachmentRowsChecked}`,
          });

          // Negative CAS tamper test: 1-byte corruption in restored vault must throw DocumentIntegrityError
          process.env.MAS_DOCUMENT_STORAGE_DIR = restoredVaultDir;
          const tamperedAbsPath = path.join(restoredVaultDir, storedPdf.storagePath);
          writeFileSync(tamperedAbsPath, Buffer.from("%PDF-TAMPERED-CORRUPT", "utf8"));
          let tamperRejected = false;
          try {
            readStored(storedPdf.storagePath, storedPdf.sha256);
          } catch (err) {
            tamperRejected = err instanceof DocumentIntegrityError;
          }
          const verifyTampered = verifyStored(storedPdf.storagePath, storedPdf.sha256, storedPdf.byteSize);
          assertions.push({
            check: "CAS bütünlük koruyucusu bozuk/değiştirilmiş dosyayı DocumentIntegrityError ile fail-closed reddeder",
            pass: tamperRejected && (verifyTampered.sizeMatches === false || verifyTampered.hashMatches === false),
            detail: `tamperRejected=${tamperRejected}`,
          });
        } finally {
          await restorePool.end().catch(() => {});
        }
      } finally {
        if (prevVaultEnv === undefined) delete process.env.MAS_DOCUMENT_STORAGE_DIR;
        else process.env.MAS_DOCUMENT_STORAGE_DIR = prevVaultEnv;
        await dropDisposableDbWithForce(restoreDb);
        const remRestore = await countRemainingDatabases([restoreDb]);
        restoreTargetDbDroppedWithForce = remRestore === 0;
      }

      assertions.push({
        check: "Geri yükleme hedef veritabanı (mas_radar_f93_restore_target_verify) DROP DATABASE WITH (FORCE) ile temizlendi",
        pass: restoreTargetDbDroppedWithForce,
        detail: `dropped=${restoreTargetDbDroppedWithForce}`,
      });

      steps.push(
        buildStepReceipt({
          stepId: "DRILL-02-DB-AND-CAS-RESTORE",
          title: "Harcanabilir Veritabanı + CAS Doküman Kasası Yedekleme, Şifreleme ve Geri Yükleme Tatbikatı",
          runbookRefs: ["docs/ops/restore.md", "docs/ops/backup.md"],
          command:
            "pg_dump -Fc + archiveDocumentVault + pg_restore --no-owner + restoreAndVerifyDocumentVaultArchive + checkSchemaParity",
          startedAtMs: t0,
          assertions,
          metrics: {
            dumpBytes,
            dumpSha256Prefix: dumpSha256.slice(0, 16),
            vaultArchiveSha256Prefix: archiveSha256.slice(0, 16),
            filesRestored: restoredVerification?.filesRestored ?? 0,
            restoreDurationMs: restoredVerification?.restoreDurationMs ?? 0,
          },
        }),
      );
    }

    /* ══════════════════════════════════════════════════════════════════════════════════════════
     * DRILL-03: İki Operatörlü Kullanıcı Yönetimi, Parola Rotasyonu, Oturum İptali ve 4-Göz Onay
     * ══════════════════════════════════════════════════════════════════════════════════════════ */
    {
      const t0 = Date.now();
      const assertions: DrillAssertion[] = [];
      const scopedPool = appDbModule.getPool();
      const rawPool = appDbModule.getRawPool();

      const bootstrapPw = `Boot_${randomBytes(14).toString("base64url")}!9a`;
      const op1Pw = `Op1_${randomBytes(14).toString("base64url")}!8b`;
      const op2InitialPw = `Op2Init_${randomBytes(14).toString("base64url")}!7c`;
      const op2RotatedPw = `Op2Rot_${randomBytes(14).toString("base64url")}!6d`;

      // 3a. Prove `seed-admin.ts --password` CLI argv leak is rejected (`exit !== 0`)
      const badCliRes = runNodeTsxSubprocess(
        "scripts/db/seed-admin.ts",
        ["--username", "bad_cli_op", "--display-name", "Bad CLI", "--role", "admin", "--password", "ShouldFail12345!"],
        { MIGRATION_DATABASE_URL: disposableOwnerUrl, DATABASE_URL: disposableAppUrl },
      );
      assertions.push({
        check: "db:seed-admin --password komut satırı bayrağını parola sızıntısına karşı reddeder",
        pass: badCliRes.code !== 0 && /kabul edilmiyor/.test(badCliRes.out),
        detail: `exit=${badCliRes.code}`,
      });

      // 3b. Bootstrap initial admin via `SEED_ADMIN_PASSWORD` env (`user-creation.md` Acil Yol)
      const seedAdminRes = runNodeTsxSubprocess(
        "scripts/db/seed-admin.ts",
        ["--username", "bootstrap_admin", "--display-name", "Bootstrap Admin", "--role", "admin"],
        {
          MIGRATION_DATABASE_URL: disposableOwnerUrl,
          DATABASE_URL: disposableAppUrl,
          SEED_ADMIN_PASSWORD: bootstrapPw,
        },
      );
      const bootLogin = await authModule.attemptLogin("bootstrap_admin", bootstrapPw);
      assertions.push({
        check: "db:seed-admin SEED_ADMIN_PASSWORD ile ilk admin hesabını oluşturur ve giriş doğrulanır",
        pass: seedAdminRes.code === 0 && bootLogin.ok === true && Boolean(bootLogin.userId),
        detail: `exit=${seedAdminRes.code} loginOk=${bootLogin.ok}`,
      });
      const bootstrapAdminId = bootLogin.userId!;

      // 3c. Create two independent active operator accounts (`operator_primary` & `operator_secondary`) via `createUser`
      const operatorPrimaryId = await appDbModule.runAsUser(
        { id: bootstrapAdminId, role: "admin" },
        async () =>
          await usersEngine.createUser(
            scopedPool,
            {
              username: "operator_primary",
              displayName: "Birincil Operatör (OPS-01)",
              email: "ops01@mas-drill.local",
              role: "admin",
              password: op1Pw,
              mustChangePassword: false,
            },
            bootstrapAdminId,
          ),
      );

      const operatorSecondaryId = await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () =>
          await usersEngine.createUser(
            scopedPool,
            {
              username: "operator_secondary",
              displayName: "İkincil Operatör (OPS-02)",
              email: "ops02@mas-drill.local",
              role: "finance_operator",
              password: op2InitialPw,
              mustChangePassword: true,
            },
            operatorPrimaryId,
          ),
      );

      const op2FirstLogin = await authModule.attemptLogin("operator_secondary", op2InitialPw);
      assertions.push({
        check: "İki bağımsız operatör hesabı (operator_primary, operator_secondary) oluşturuldu; geçici parolada mustChangePassword=true zorunlu",
        pass:
          Boolean(operatorPrimaryId) &&
          Boolean(operatorSecondaryId) &&
          operatorPrimaryId !== operatorSecondaryId &&
          op2FirstLogin.ok === true &&
          op2FirstLogin.mustChangePassword === true,
        detail: `op2MustChangePassword=${String(op2FirstLogin.mustChangePassword)}`,
      });

      // 3d. Create active session for `operator_secondary`, then change role (`finance_operator` -> `finance_approver`) and verify session revocation
      const insertSession = async (userId: string): Promise<string> => {
        const rawTok = randomBytes(32).toString("base64url");
        const tokHash = createHash("sha256").update(rawTok).digest("hex");
        const ins = await rawPool.query<{ id: string }>(
          `insert into public.sessions (user_id, token_hash, expires_at)
           values ($1::uuid, $2, now() + interval '7 days')
           returning id::text as id`,
          [userId, tokHash],
        );
        return ins.rows[0]!.id;
      };

      await insertSession(operatorSecondaryId);
      const roleChangeRes = await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () =>
          await usersEngine.setUserRole(
            scopedPool,
            operatorSecondaryId,
            "finance_approver",
            operatorPrimaryId,
          ),
      );
      assertions.push({
        check: "Rol değişimi (finance_operator -> finance_approver) anında açık oturumları iptal eder (role-change.md)",
        pass: roleChangeRes.sessionsRevoked >= 1,
        detail: `sessionsRevoked=${roleChangeRes.sessionsRevoked}`,
      });

      // 3e. Password rotation (`resetUserPassword`) revokes active sessions and invalidates previous password
      await insertSession(operatorSecondaryId);
      const pwResetRes = await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () =>
          await usersEngine.resetUserPassword(
            scopedPool,
            operatorSecondaryId,
            op2RotatedPw,
            operatorPrimaryId,
            false,
          ),
      );
      const oldPwLogin = await authModule.attemptLogin("operator_secondary", op2InitialPw);
      const newPwLogin = await authModule.attemptLogin("operator_secondary", op2RotatedPw);
      assertions.push({
        check: "Parola rotasyonu (resetUserPassword) eski parolayı geçersiz kılar ve açık oturumları düşürür (password-rotation.md)",
        pass:
          pwResetRes.sessionsRevoked >= 1 &&
          oldPwLogin.ok === false &&
          newPwLogin.ok === true &&
          newPwLogin.mustChangePassword === false,
        detail: `sessionsRevoked=${pwResetRes.sessionsRevoked} oldLogin=${oldPwLogin.ok} newLogin=${newPwLogin.ok}`,
      });

      // 3f. Brute-force lockout (5x wrong password) -> `unlockUser` recovery + `revokeSingleSession`
      for (let i = 0; i < 5; i += 1) {
        await authModule.attemptLogin("operator_secondary", `WrongAttempt_${i}_${randomUUID()}`);
      }
      const whileLockedLogin = await authModule.attemptLogin("operator_secondary", op2RotatedPw);
      await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () => await usersEngine.unlockUser(scopedPool, operatorSecondaryId, operatorPrimaryId),
      );
      const afterUnlockLogin = await authModule.attemptLogin("operator_secondary", op2RotatedPw);

      const singleSessId = await insertSession(operatorSecondaryId);
      await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () => await usersEngine.revokeSingleSession(scopedPool, singleSessId, operatorPrimaryId),
      );
      const revokedCheck = await ownerPool.query<{ revoked: boolean }>(
        `select (revoked_at is not null) as revoked from public.sessions where id = $1::uuid`,
        [singleSessId],
      );
      assertions.push({
        check: "5 hatalı giriş kilidi (locked_until), unlockUser kilit açma ve tekil oturum iptali (revokeSingleSession) doğrulandı",
        pass:
          whileLockedLogin.ok === false &&
          afterUnlockLogin.ok === true &&
          revokedCheck.rows[0]?.revoked === true,
        detail: `lockedLogin=${whileLockedLogin.ok} unlockedLogin=${afterUnlockLogin.ok} sessionRevoked=${String(revokedCheck.rows[0]?.revoked)}`,
      });

      // 3g. Dual-operator governance (`allow_single_operator_self_approval = false`) & 4-eyes maker-checker enforcement
      // Lock single-operator self-approval off upon onboarding the second independent approver (`DOC-F93-07`)
      await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () =>
          await approvalsEngine.updateApprovalGovernanceSettings(
            scopedPool,
            { allowSingleOperatorSelfApproval: false, minJustificationLength: 25 },
            operatorPrimaryId,
          ),
      );
      const govSettings = await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () => await approvalsEngine.loadApprovalGovernanceSettings(scopedPool),
      );
      const activeApproverCount = await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () => await approvalsEngine.loadActiveApproverCount(scopedPool),
      );

      let enableSelfApprovalBlocked = false;
      try {
        await appDbModule.runAsUser(
          { id: operatorPrimaryId, role: "admin" },
          async () =>
            await approvalsEngine.updateApprovalGovernanceSettings(
              scopedPool,
              { allowSingleOperatorSelfApproval: true, minJustificationLength: 25 },
              operatorPrimaryId,
            ),
        );
      } catch (err) {
        enableSelfApprovalBlocked = (err as { code?: string }).code === "FORBIDDEN";
      }

      assertions.push({
        check: "allow_single_operator_self_approval=false ve >=2 aktif onaycı varken öz-onay istisnasının açılması FORBIDDEN ile engellenir",
        pass:
          govSettings.allowSingleOperatorSelfApproval === false &&
          activeApproverCount >= 2 &&
          enableSelfApprovalBlocked === true,
        detail: `allowSelfApproval=${govSettings.allowSingleOperatorSelfApproval} activeApprovers=${activeApproverCount} enableBlocked=${enableSelfApprovalBlocked}`,
      });

      // Create a pending counterparty & 150,000.00 TRY approval request as `operator_primary` (`maker`)
      const pendingPartyIns = await ownerPool.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type, approval_status)
         values ('F93 İki Operatör Onay Testi Cari Ltd.', 'f93 iki operator onay testi cari ltd.', 'vendor', 'pending_approval')
         returning id::text as id`,
      );
      const subjectPartyId = pendingPartyIns.rows[0]!.id;

      const { approvalId } = await appDbModule.runAsUser(
        { id: operatorPrimaryId, role: "admin" },
        async () =>
          await approvalsEngine.requestApproval(
            scopedPool,
            {
              subjectTable: "parties",
              subjectId: subjectPartyId,
              subjectLabel: "F93 İki Operatör Onay Testi Cari Ltd.",
              requestKind: "new_counterparty",
              ruleCode: "new_counterparty",
              amount: 150000,
              currency: "TRY",
              note: "Birincil operatör onay talebi",
            },
            operatorPrimaryId,
          ),
      );

      // Maker (`operator_primary`) tries to approve their own request -> MUST fail `FORBIDDEN`
      let makerSelfApproveBlocked = false;
      try {
        await appDbModule.runAsUser(
          { id: operatorPrimaryId, role: "admin" },
          async () =>
            await approvalsEngine.decideApproval(
              scopedPool,
              {
                approvalId,
                decision: "approved",
                note: "Kendi talebimi onaylamayı deniyorum",
                justification: "Acil durum öz-onay denemesi reddedilmeli",
              },
              operatorPrimaryId,
            ),
        );
      } catch (err) {
        makerSelfApproveBlocked = (err as { code?: string }).code === "FORBIDDEN";
      }

      // Checker (`operator_secondary`, `finance_approver`) approves -> MUST succeed!
      await appDbModule.runAsUser(
        { id: operatorSecondaryId, role: "finance_approver" },
        async () =>
          await approvalsEngine.decideApproval(
            scopedPool,
            {
              approvalId,
              decision: "approved",
              note: "İkinci operatör (OPS-02) 4-göz kontrolü ile onaylandı",
            },
            operatorSecondaryId,
          ),
      );

      const decidedRow = await ownerPool.query<{
        status: string;
        decided_by: string | null;
        self_override: boolean;
        party_status: string;
      }>(
        `select a.status,
                a.decided_by::text as decided_by,
                a.self_approved_override as self_override,
                p.approval_status as party_status
           from public.approvals a
           join public.parties p on p.id = a.subject_id
          where a.id = $1::uuid`,
        [approvalId],
      );
      const dRow = decidedRow.rows[0];
      assertions.push({
        check: "4-göz maker-checker: operator_primary öz-onayı FORBIDDEN ile reddedildi; operator_secondary bağımsız onayı başarıyla tamamlandı",
        pass:
          makerSelfApproveBlocked === true &&
          dRow?.status === "approved" &&
          dRow?.decided_by === operatorSecondaryId &&
          dRow?.self_override === false &&
          dRow?.party_status === "approved",
        detail: `selfBlocked=${makerSelfApproveBlocked} status=${dRow?.status ?? "?"} selfOverride=${String(dRow?.self_override)}`,
      });

      // Audit log secret-free verification
      const auditCheck = await ownerPool.query<{ cnt: number; leaked: number }>(
        `select count(*)::int as cnt,
                count(*) filter (
                  where coalesce(before_data::text, '') ilike '%argon2%'
                     or coalesce(after_data::text, '') ilike '%argon2%'
                     or coalesce(after_data::text, '') like '%' || $1 || '%'
                     or coalesce(after_data::text, '') like '%' || $2 || '%'
                )::int as leaked
           from public.audit_logs
          where action in ('create_user', 'set_user_role', 'reset_user_password', 'unlock_user', 'revoke_single_session', 'request_approval', 'decide_approval')`,
        [op1Pw, op2RotatedPw],
      );
      assertions.push({
        check: "Tüm kullanıcı/onay aksiyonları public.audit_logs tablosuna yazıldı ve 0 parola/hash sızıntısı doğrulandı",
        pass: (auditCheck.rows[0]?.cnt ?? 0) >= 8 && auditCheck.rows[0]?.leaked === 0,
        detail: `auditRows=${auditCheck.rows[0]?.cnt ?? 0} secretLeaks=${auditCheck.rows[0]?.leaked ?? -1}`,
      });

      steps.push(
        buildStepReceipt({
          stepId: "DRILL-03-DUAL-OPERATOR-USER-ADMIN",
          title: "İki Bağımsız Operatör Hesabı, Parola Rotasyonu, Oturum İptali ve 4-Göz Öz-Onay Yasağı Tatbikatı",
          runbookRefs: [
            "docs/ops/user-creation.md",
            "docs/ops/role-change.md",
            "docs/ops/password-rotation.md",
          ],
          command:
            "seed-admin.ts + createUser(operator_primary, operator_secondary) + setUserRole + resetUserPassword + unlockUser + revokeSingleSession + decideApproval(4-eyes)",
          startedAtMs: t0,
          assertions,
          metrics: {
            activeApproverCount,
            allowSingleOperatorSelfApproval: govSettings.allowSingleOperatorSelfApproval,
            makerSelfApproveBlocked,
            auditedOperationsCount: auditCheck.rows[0]?.cnt ?? 0,
          },
        }),
      );
    }

    /* ══════════════════════════════════════════════════════════════════════════════════════════
     * DRILL-04: Incident Yaşam Döngüsü (OPEN -> ACKNOWLEDGED -> Kanıtlı RESOLVED), RG-08 & Outbox
     * ══════════════════════════════════════════════════════════════════════════════════════════ */
    {
      const t0 = Date.now();
      const assertions: DrillAssertion[] = [];
      const step4Dir = path.join(drillTmpRoot, "step4-incidents");
      mkdirSync(step4Dir, { recursive: true });

      // 4a. RG-08: Corrupt / unreadable snapshot JSON MUST exit 3 + emit `[UNKNOWN][P0]`, NEVER `ALL CLEAR`
      const corruptSnapshotScript = path.join(step4Dir, "corrupt-snapshot-stub.ts");
      writeFileSync(
        corruptSnapshotScript,
        [
          'import { writeFileSync } from "node:fs";',
          'const idx = process.argv.indexOf("--json");',
          'if (idx !== -1 && process.argv[idx + 1]) {',
          '  writeFileSync(process.argv[idx + 1], "{corrupt-truncated-telemetry-json", "utf8");',
          "}",
          'console.log("TELEMETRY: ALL CLEAR");',
          "process.exit(0);",
        ].join("\n"),
        "utf8",
      );

      const watchMockTg = mockTransport({ channel: "telegram" });
      const watchSentMessages = watchMockTg.sent;
      const prevAlertLog = process.env.MAS_ALERT_LOG;
      const watchLogDir = path.join(step4Dir, "watch-logs");
      process.env.MAS_ALERT_LOG = path.join(watchLogDir, "alerts.jsonl");
      let watchExitCode = -1;
      try {
        watchExitCode = await runTelemetryWatch({
          logDir: watchLogDir,
          snapshotScriptPath: corruptSnapshotScript,
          envLocalOverride: {
            MIGRATION_DATABASE_URL: disposableOwnerUrl,
            DATABASE_URL: disposableAppUrl,
            MAS_ALERT_CHANNELS: "log,telegram",
          },
          transports: { telegram: watchMockTg },
        });
      } finally {
        if (prevAlertLog === undefined) delete process.env.MAS_ALERT_LOG;
        else process.env.MAS_ALERT_LOG = prevAlertLog;
      }

      assertions.push({
        check: "RG-08: Bozuk/okunamayan telemetri JSON dosyası alt süreç 'ALL CLEAR' yazsa bile exit 3 ve [UNKNOWN][P0] üretir",
        pass:
          watchExitCode === 3 &&
          watchSentMessages.length === 1 &&
          watchSentMessages[0]!.includes("[UNKNOWN][P0]") &&
          watchSentMessages[0]!.includes("telemetry_snapshot_unavailable") &&
          !watchSentMessages[0]!.includes("ALL CLEAR"),
        detail: `watchExitCode=${watchExitCode} msgPreview=${watchSentMessages[0]?.split("\n")[0] ?? "YOK"}`,
      });

      // 4b. Open operational incidents (`OPEN`) in `public.ops_incidents` + deliver to operator channel
      const incidentAlertLog = path.join(step4Dir, "incident-alerts.jsonl");
      const incidentStateFile = path.join(step4Dir, "ops-incident-state.json");
      const operatorTg = mockTransport({ channel: "telegram" });
      const operatorChannelMessages = operatorTg.sent;

      const baseTime = new Date("2026-11-28T14:00:00.000Z");
      const openDelivery = await deliverAlerts({
        runId: "f93-inc-open-1",
        correlationId: "f93-corr-open-1",
        logPath: incidentAlertLog,
        incidentStatePath: incidentStateFile,
        channels: ["log", "telegram"],
        transports: { telegram: operatorTg },
        pool: ownerPool,
        now: baseTime,
        alerts: [
          {
            signal: "disk_free_gb",
            section: "RUNTIME",
            value: "3.70",
            threshold: "eşik >= 5 GiB",
            severity: "P1",
            message: "disk_free_gb = 3.70 (eşik >= 5 GiB)",
          },
          {
            signal: "worker_heartbeat_age_min",
            section: "RUNTIME",
            value: "142.5",
            threshold: "eşik 90 dk",
            severity: "P1",
            message: "worker_heartbeat_age_min = 142.5 (eşik 90 dk)",
          },
        ],
      });

      const dbOpenRows = await ownerPool.query<{ signal_key: string; state: string; severity: string }>(
        `select signal_key, state, severity
           from public.ops_incidents
          where signal_key in ('disk_free_gb', 'worker_heartbeat_age_min')
          order by signal_key asc`,
      );
      assertions.push({
        check: "Incident açılışı: disk_free_gb ve worker_heartbeat_age_min public.ops_incidents içinde OPEN olarak kaydedildi ve operatör kanalına iletildi",
        pass:
          openDelivery.allDelivered === true &&
          dbOpenRows.rowCount === 2 &&
          dbOpenRows.rows.every((r) => r.state === "OPEN" && r.severity === "P1") &&
          operatorChannelMessages.length === 1 &&
          operatorChannelMessages[0]!.includes("[OPEN][P1] disk_free_gb = 3.70") &&
          operatorChannelMessages[0]!.includes("[OPEN][P1] worker_heartbeat_age_min = 142.5"),
        detail: `dbRows=${dbOpenRows.rowCount} channelDeliveries=${operatorChannelMessages.length}`,
      });

      // 4c. Operator acknowledges `disk_free_gb` (`OPEN -> ACKNOWLEDGED`); duplicate notification suppressed within cooldown; P1->P0 escalation breaks suppression!
      const ackIso = new Date(baseTime.getTime() + 5 * 60_000).toISOString();
      await ownerPool.query(
        `update public.ops_incidents
            set state = 'ACKNOWLEDGED',
                acknowledged_at = $2::timestamptz,
                note = 'OPS-02 olayı üstlendi: geçici yığın temizliği başlatıldı',
                updated_at = $2::timestamptz
          where signal_key = $1`,
        ["disk_free_gb", ackIso],
      );

      const ackSteadyEval = await evaluateAndRecordOpsIncidents(
        ownerPool,
        [
          { signal: "disk_free_gb", severity: "P1", value: "3.68", note: "eşik >= 5 GiB" },
          { signal: "worker_heartbeat_age_min", severity: "P1", value: "147.5", note: "eşik 90 dk" },
        ],
        {
          now: new Date(baseTime.getTime() + 10 * 60_000),
          stateFilePath: incidentStateFile,
          correlationId: "f93-corr-ack-steady",
        },
      );
      const ackDiskRecord = ackSteadyEval.records.find((r) => r.signalKey === "disk_free_gb");

      const escalatedDelivery = await deliverAlerts({
        runId: "f93-inc-escalate-p0",
        correlationId: "f93-corr-escalate-p0",
        logPath: incidentAlertLog,
        incidentStatePath: incidentStateFile,
        channels: ["log", "telegram"],
        transports: { telegram: operatorTg },
        pool: ownerPool,
        now: new Date(baseTime.getTime() + 15 * 60_000),
        alerts: [
          {
            signal: "disk_free_gb",
            section: "RUNTIME",
            value: "1.65",
            threshold: "kritik < 2 GiB",
            severity: "P0",
            message: "disk_free_gb = 1.65 (kritik < 2 GiB)",
          },
          {
            signal: "worker_heartbeat_age_min",
            section: "RUNTIME",
            value: "152.5",
            threshold: "eşik 90 dk",
            severity: "P1",
            message: "worker_heartbeat_age_min = 152.5 (eşik 90 dk)",
          },
        ],
      });

      assertions.push({
        check: "Incident üstlenme (ACKNOWLEDGED) soğuma süresinde tekrar bildirimi bastırır; P1 -> P0 eskalasyonu anında yeni alarm gönderir",
        pass:
          ackDiskRecord?.state === "ACKNOWLEDGED" &&
          ackDiskRecord?.acknowledgedAt !== null &&
          ackSteadyEval.notifications.length === 0 &&
          escalatedDelivery.allDelivered === true &&
          operatorChannelMessages.length === 2 &&
          operatorChannelMessages[1]!.includes("[OPEN][P0] disk_free_gb = 1.65") &&
          operatorChannelMessages[1]!.includes("eskalasyon: P1 -> P0"),
        detail: `steadyNotifs=${ackSteadyEval.notifications.length} escalatedDelivered=${operatorChannelMessages.length === 2}`,
      });

      // 4d. Unverified closure attempts (`null`, empty fields, `?`, `UNKNOWN`) MUST be REJECTED!
      let nullEvidenceRejected = false;
      let unreadableEvidenceRejected = false;
      try {
        await resolveOpsIncidentVerified(ownerPool, {
          signalKey: "disk_free_gb",
          evidence: null,
          stateFilePath: incidentStateFile,
        });
      } catch {
        nullEvidenceRejected = true;
      }
      try {
        assertValidIncidentResolutionEvidence(
          {
            whatChanged: "Disk temizlendi",
            verifiedByCheck: "ops:telemetry",
            verifiedAtISO: new Date().toISOString(),
            measuredValue: "?",
            evidenceSource: "logs/telemetry-latest.json",
          },
          "disk_free_gb",
        );
      } catch {
        unreadableEvidenceRejected = true;
      }

      // Also verify `deliverAlerts` clear-run rejects `null` / invalid `resolutionEvidenceBySignal`
      const rejectedClearDelivery = await deliverAlerts({
        runId: "f93-inc-unverified-clear",
        correlationId: "f93-corr-unverified-clear",
        logPath: incidentAlertLog,
        incidentStatePath: incidentStateFile,
        channels: ["log", "telegram"],
        transports: { telegram: operatorTg },
        pool: ownerPool,
        now: new Date(baseTime.getTime() + 25 * 60_000),
        alerts: [],
        resolutionEvidenceBySignal: {
          disk_free_gb: null,
          worker_heartbeat_age_min: {
            whatChanged: "worker yeniden başlatıldı",
            verifiedByCheck: "",
            verifiedAtISO: new Date().toISOString(),
            measuredValue: "UNKNOWN",
            evidenceSource: "",
          },
        },
      });

      const stillActiveInDb = await ownerPool.query<{ signal_key: string; state: string }>(
        `select signal_key, state
           from public.ops_incidents
          where signal_key in ('disk_free_gb', 'worker_heartbeat_age_min')`,
      );
      assertions.push({
        check: "Kanıtsız veya okunamayan ('?' / 'UNKNOWN') IncidentResolutionEvidence ile olay kapatma denemeleri reddedilir; olaylar OPEN kalır",
        pass:
          nullEvidenceRejected === true &&
          unreadableEvidenceRejected === true &&
          (rejectedClearDelivery.incidentNotifications?.length ?? 0) === 0 &&
          stillActiveInDb.rows.every((r) => r.state === "OPEN"),
        detail: `nullRejected=${nullEvidenceRejected} unreadableRejected=${unreadableEvidenceRejected} activeStates=${stillActiveInDb.rows.map((r) => r.state).join(",")}`,
      });

      // 4e. Verified closure with complete `IncidentResolutionEvidence` transitions to `RESOLVED` + notifies operator channel
      const resolvedAt = new Date(baseTime.getTime() + 35 * 60_000);
      const diskEvidence: IncidentResolutionEvidence = {
        whatChanged: "Eski geçici karantina dosyaları temizlendi ve boş alan eşik üstüne çıkarıldı",
        verifiedByCheck: "ops:telemetry:disk_free_gb",
        verifiedAtISO: resolvedAt.toISOString(),
        measuredValue: "14.25 GiB",
        evidenceSource: "logs/telemetry-latest.json#disk_free_gb",
      };
      const workerEvidence: IncidentResolutionEvidence = {
        whatChanged: "MAS-Nakit-Radar-Arka-Plan-Isci görevi çalıştırıldı ve kalp atışı tazelendi",
        verifiedByCheck: "ops:worker:run",
        verifiedAtISO: resolvedAt.toISOString(),
        measuredValue: "0.3 dk (ok)",
        evidenceSource: ".runtime/background-worker-state.json",
      };

      const verifiedCloseDelivery = await deliverAlerts({
        runId: "f93-inc-verified-close",
        correlationId: "f93-corr-verified-close",
        logPath: incidentAlertLog,
        incidentStatePath: incidentStateFile,
        channels: ["log", "telegram"],
        transports: { telegram: operatorTg },
        pool: ownerPool,
        now: resolvedAt,
        alerts: [],
        resolutionEvidenceBySignal: {
          disk_free_gb: diskEvidence,
          worker_heartbeat_age_min: workerEvidence,
        },
      });

      const resolvedDbRows = await ownerPool.query<{
        signal_key: string;
        state: string;
        resolved_at: string | null;
        measured_val: string | null;
      }>(
        `select signal_key,
                state,
                resolved_at::text as resolved_at,
                resolution_evidence->>'measuredValue' as measured_val
           from public.ops_incidents
          where signal_key in ('disk_free_gb', 'worker_heartbeat_age_min')
          order by signal_key asc`,
      );
      assertions.push({
        check: "Doğrulanmış IncidentResolutionEvidence ile her iki olay RESOLVED durumuna geçti, kanıt DB'ye yazıldı ve [RESOLVED] bildirimi iletildi",
        pass:
          verifiedCloseDelivery.allDelivered === true &&
          resolvedDbRows.rowCount === 2 &&
          resolvedDbRows.rows.every((r) => r.state === "RESOLVED" && Boolean(r.resolved_at)) &&
          resolvedDbRows.rows.some((r) => r.signal_key === "disk_free_gb" && r.measured_val === "14.25 GiB") &&
          operatorChannelMessages.length === 3 &&
          operatorChannelMessages[2]!.includes("[RESOLVED][P0] disk_free_gb") &&
          operatorChannelMessages[2]!.includes("[RESOLVED][P1] worker_heartbeat_age_min"),
        detail: `resolvedRows=${resolvedDbRows.rowCount} totalChannelMsgs=${operatorChannelMessages.length}`,
      });

      // 4f. Durable Notification Outbox (`enqueueOutboxNotification` -> `sent` AND crash-window `delivery_uncertain` hold)
      const okKey = computeNotificationIdempotencyKey(["f93-outbox-ok", primaryDb]);
      const uncertainKey = computeNotificationIdempotencyKey(["f93-outbox-uncertain", primaryDb]);

      await enqueueOutboxNotification(ownerPool, {
        stream: "ops_incident",
        channel: "telegram",
        recipientTarget: "ops-channel-primary",
        idempotencyKey: okKey,
        bodyText: "F9.3 operatör test bildirimi — sağlıklı teslimat",
        correlationId: "f93-outbox-corr-1",
      });
      const outboxOkTransport: Transport = {
        channel: "telegram",
        async send(): Promise<DeliveryResult> {
          return { ok: true, providerMessageId: "tg-msg-f93-001" };
        },
      };
      const okDispatch = await claimAndDispatchOutbox(ownerPool, {
        stream: "ops_incident",
        channel: "telegram",
        transportResolver: () => outboxOkTransport,
        incidentStateFilePath: incidentStateFile,
      });

      await enqueueOutboxNotification(ownerPool, {
        stream: "ops_incident",
        channel: "telegram",
        recipientTarget: "ops-channel-primary",
        idempotencyKey: uncertainKey,
        bodyText: "F9.3 operatör test bildirimi — ağ kesintisi / belirsiz teslimat",
        correlationId: "f93-outbox-corr-2",
      });
      const ambiguousTransport: Transport = {
        channel: "telegram",
        async send(): Promise<DeliveryResult> {
          throw new Error("ETIMEDOUT: socket hang up after HTTP POST write");
        },
      };
      const uncertainDispatch = await claimAndDispatchOutbox(ownerPool, {
        stream: "ops_incident",
        channel: "telegram",
        transportResolver: () => ambiguousTransport,
        incidentStateFilePath: incidentStateFile,
      });

      // Attempt a second dispatch pass: `delivery_uncertain` MUST NOT be auto-resent!
      let resendAttemptCount = 0;
      await claimAndDispatchOutbox(ownerPool, {
        stream: "ops_incident",
        channel: "telegram",
        transportResolver: () => ({
          channel: "telegram",
          async send(): Promise<DeliveryResult> {
            resendAttemptCount += 1;
            return { ok: true };
          },
        }),
        incidentStateFilePath: incidentStateFile,
      });

      const uncertainCntRes = await ownerPool.query<{ cnt: string }>(
        `select count(*)::text as cnt from public.notification_outbox where status = 'delivery_uncertain'`,
      );
      const uncertainCnt = uncertainCntRes.rows[0]?.cnt ?? "?";

      assertions.push({
        check: "Outbox: başarılı gönderim 'sent' olur; ağ belirsizliği 'delivery_uncertain' olarak tutulur, otomatik çift gönderim yapılmaz ve outboxUncertainAlert alarm üretir",
        pass:
          okDispatch.sent === 1 &&
          uncertainDispatch.uncertain === 1 &&
          resendAttemptCount === 0 &&
          uncertainCnt === "1" &&
          outboxUncertainAlert(uncertainCnt) === true &&
          isUnreadableTelemetryValue("?") === true,
        detail: `sent=${okDispatch.sent} uncertain=${uncertainDispatch.uncertain} autoResends=${resendAttemptCount}`,
      });

      steps.push(
        buildStepReceipt({
          stepId: "DRILL-04-INCIDENT-LIFECYCLE-AND-OUTBOX",
          title: "RG-08 Bozuk Telemetri UNKNOWN, Incident Yaşam Döngüsü (OPEN -> ACKNOWLEDGED -> Kanıtlı RESOLVED) ve Outbox Tatbikatı",
          runbookRefs: ["docs/ops/incident.md", "docs/ops/telemetry-alerting.md"],
          command:
            "runTelemetryWatch(corrupt->exit 3) + deliverAlerts(OPEN) + ACKNOWLEDGE + rejectUnverifiedClose + resolveOpsIncidentVerified(RESOLVED) + claimAndDispatchOutbox",
          startedAtMs: t0,
          assertions,
          metrics: {
            corruptTelemetryWatchExitCode: watchExitCode,
            operatorChannelMessagesDelivered: operatorChannelMessages.length,
            unverifiedCloseAttemptsRejected: 3,
            outboxSentCount: okDispatch.sent,
            outboxHeldUncertainCount: uncertainDispatch.uncertain,
          },
        }),
      );
    }
  } finally {
    if (appDbModule) {
      await appDbModule.getPool().end().catch(() => {});
    }
    if (ownerPool) {
      await ownerPool.end().catch(() => {});
    }
    await dropDisposableDbWithForce(restoreDb);
    await dropDisposableDbWithForce(primaryDb);

    const remPrimary = await countRemainingDatabases([primaryDb]);
    const remAnyF93 = await countRemainingDatabases([primaryDb, restoreDb]);
    primaryDbDroppedWithForce = remPrimary === 0;
    remainingF93DatabasesInPgCatalog = remAnyF93;

    rmSync(drillTmpRoot, { recursive: true, force: true });
    tempDirsRemoved = !existsSync(drillTmpRoot);
  }

  if (!primaryDbDroppedWithForce || remainingF93DatabasesInPgCatalog !== 0) {
    throw new Error(
      `TEMİZLİK HATASI: Harcanabilir F9.3 veritabanları tam silinemedi (kalan=${remainingF93DatabasesInPgCatalog}).`,
    );
  }

  const allStepsPass = steps.length === 4 && steps.every((s) => s.result === "PASS" && s.exitCode === 0);
  const unsignedReceipt: Omit<SecondOperatorDrillReceipt, "receiptSha256"> = {
    receiptKind: "mas-f93-second-operator-drill-v1",
    featureId: "F9.3",
    ownerRole: "OPS-02 (Ops Recovery Lead — F7 erişilebilirlik sorumlusundan bağımsız)",
    dataClass: "DISPOSABLE_SYNTHETIC",
    generatedAt: new Date().toISOString(),
    gitCommitSha,
    disposablePrimaryDb: primaryDb,
    disposableRestoreTargetDb: restoreDb,
    liveDbTouched: false,
    hostDiskTelemetry: {
      totalBytes,
      freeBytes,
      totalGiB,
      freeGiB,
      freePercent,
      thresholdGiB: 5,
      criticalGiB: 2,
      honestLowDiskAlertFired: freeGiB < 5,
    },
    steps,
    runbookAuditFindingsForF94: [...F93_RUNBOOK_AUDIT_FINDINGS],
    cleanupVerification: {
      primaryDbDroppedWithForce,
      restoreTargetDbDroppedWithForce,
      remainingF93DatabasesInPgCatalog,
      tempDirsRemoved,
    },
    technicalDrillResult: allStepsPass ? "PASS" : "FAIL",
    humanSecondOperatorLiveSignoffStatus: "PENDING_HUMAN_OP2_HANDOFF",
    overallCardStatus: "BLOCKED",
    blockerCode: "HUMAN-OP2-HANDOFF",
  };

  const receipt: SecondOperatorDrillReceipt = {
    ...unsignedReceipt,
    receiptSha256: computeDrillReceiptSignature(unsignedReceipt),
  };

  if (opts.jsonOutPath) {
    const resolvedOut = path.resolve(opts.jsonOutPath);
    mkdirSync(path.dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    console.log(`JSON MAKBUZ YAZILDI: ${resolvedOut}`);
  }

  return receipt;
}

async function main(): Promise<void> {
  const { disposableDb, jsonOut } = parseArgs(process.argv.slice(2));
  console.log("=== F9.3 İkinci Operatör & İzleme Tatbikatı (DISPOSABLE_SYNTHETIC) ===");
  console.log(`Harcanabilir DB : ${disposableDb} (canlı mas_radar_dev'e dokunulmaz)\n`);

  const receipt = await runSecondOperatorDrill({
    disposableDb,
    jsonOutPath: jsonOut,
  });

  for (const step of receipt.steps) {
    console.log(
      `${step.result}  ${step.stepId}  (${step.durationMs}ms, assertions=${step.assertionCount}, exit=${step.exitCode}, sig=${step.stepSignatureSha256.slice(0, 12)}…)`,
    );
    for (const a of step.assertions) {
      console.log(`  [${a.pass ? "OK" : "FAIL"}] ${a.check} — ${a.detail}`);
    }
  }

  console.log(
    `\nTEMİZLİK: pg_database kalan F9.3 DB sayısı = ${receipt.cleanupVerification.remainingF93DatabasesInPgCatalog} (beklenen 0)`,
  );
  console.log(
    `CANLI C: DİSK TELEMETRİSİ: ${receipt.hostDiskTelemetry.freeGiB} GiB / ${receipt.hostDiskTelemetry.totalGiB} GiB boş (%${receipt.hostDiskTelemetry.freePercent}) -> lowDiskAlert=${receipt.hostDiskTelemetry.honestLowDiskAlertFired}`,
  );
  console.log(`TEKNİK TATBİKAT SONUCU : ${receipt.technicalDrillResult}`);
  console.log(`FİZİKSEL İKİNCİ İNSAN OPERATÖR DEVİR TUTANAĞI : ${receipt.humanSecondOperatorLiveSignoffStatus} (${receipt.blockerCode})`);
  console.log(`MAKBUZ SHA-256 : ${receipt.receiptSha256}`);

  if (receipt.technicalDrillResult !== "PASS") {
    process.exit(1);
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  main().catch((err) => {
    console.error("F9.3 ikinci operatör tatbikatı başarısız:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
