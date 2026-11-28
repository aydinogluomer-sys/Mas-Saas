// AŞAMA 09 — alarm TESLİMATININ ve ZAMANLAMASININ kapısı.
//
// scripts/ops/telemetry-verify.ts "uyarı ateşliyor mu / temizleniyor mu" sorusunu cevaplıyor.
// Bu kapı bir sonraki soruyu cevaplıyor ve rehber §14 kabul kriteri tam olarak odur:
//
//     "Sağlıklı durumda alarm yok."
//     "Her yüksek risk sinyal kontrollü enjekte edildiğinde alarm görülüyor."
//     "Alarm delivery başarısızlığı ayrıca görünür."
//     "Alert çıktısında secret yok."
//
// GERÇEK SNAPSHOT ALT SÜREÇ OLARAK KOŞAR. Hiçbir şey taklit edilmiyor: uyarılar gerçekten
// enjekte ediliyor, gerçek `telemetry-snapshot.ts` çalışıyor, kalıcı alert log'u diskten geri
// OKUNUYOR ve satırları sayılıyor. Rehber §30.1: yalnız yeşile dönebilen bir kapı hiçbir şey
// kanıtlamaz — bu yüzden her enjeksiyonun ardından TEMİZLENDİĞİ de ayrıca doğrulanıyor.
//
// TESLİMAT BAŞARISIZLIĞI DA GERÇEK. Üç ayrı yoldan kırılıyor ve üçünde de AYRI çıkış kodu (2)
// bekleniyor: (a) yerel log yazılamaz, (b) MAS_ALERT_CHANNELS'ta bilinmeyen kanal, (c) kimlik
// bilgisi olmayan gerçek Telegram kanalı. Hiçbiri dışarıya tek bir istek atmaz — (c)'de
// taşıyıcı token yokluğunu görüp ağa ÇIKMADAN dürüst bir başarısızlık döndürür.
//
// VERİ SINIFI: hedef DISPOSABLE_SYNTHETIC olmak ZORUNDA (requireDisposableOwnerDatabaseUrl).
// Bu script INSERT/DELETE yapar; `mas_radar_dev`'e asla dokunmaz.
//
// Kullanım (hedef migrate edilmiş harcanabilir bir DB olmalı):
//   MIGRATION_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/mas_radar_telemetry_verify \
//     pnpm ops:telemetry:alerting:verify

import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { requireDisposableOwnerDatabaseUrl, databaseNameFromUrl } from "../db/owner-url";
import { mockTransport } from "@/lib/reminders/transport";
import { deliverAlerts, looksLikeSecret, type AlertLogEntry, type TelemetryAlert } from "@/lib/ops/alert-delivery";

const ROOT = process.cwd();
const SNAPSHOT = path.join(ROOT, "scripts", "ops", "telemetry-snapshot.ts");
const SCHEDULER = path.join(ROOT, "scripts", "ops", "schedule-windows.ts");
const url = requireDisposableOwnerDatabaseUrl("ops:telemetry:alerting:verify");
const DB_NAME = databaseNameFromUrl(url) ?? "(bilinmiyor)";

interface Outcome { name: string; pass: boolean; detail: string }
const results: Outcome[] = [];
const skipped: string[] = [];
function record(name: string, pass: boolean, detail = ""): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
function skip(name: string, why: string): void {
  skipped.push(`${name} — ${why}`);
  console.log(`SKIP  ${name}  (${why})`);
}

/* ── mas_radar_app kimliği ────────────────────────────────────────────────────────────────
 *
 * `runtime_user` sinyalinin TEMİZ yönünü kanıtlamak için gerçekten `mas_radar_app` olarak
 * bağlanmak gerekir. Rol küme kapsamlıdır, veritabanı değil — bu yüzden kimlik bilgisi
 * .env.local'den okunup HEDEF VERİTABANI HARCANABİLİR OLANLA DEĞİŞTİRİLİR. Gerçek
 * `mas_radar_dev`'e tek bir bağlantı bile açılmaz.
 *
 * .env.local process.env'e SIZDIRILMAZ (backup-daily.ts deseni) ve URL hiçbir yerde BASILMAZ.
 * Kimlik bilgisi yoksa (CI'da yok) kontrol ATLANIR ve atlandığı raporlanır — sessizce
 * "geçti" sayılmaz.
 */
async function appRoleUrl(): Promise<string | null> {
  const explicit = process.env.MAS_APP_DATABASE_URL;
  const candidateEnvFiles = (): string[] => {
    const files = [path.join(ROOT, ".env.local")];
    try {
      const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }).trim();
      if (commonDir) {
        const resolvedCommon = path.resolve(ROOT, commonDir);
        const mainRoot = path.dirname(resolvedCommon);
        const mainEnv = path.join(mainRoot, ".env.local");
        if (!files.includes(mainEnv)) files.push(mainEnv);
      }
    } catch {
      /* ignore git lookup failure */
    }
    return files;
  };
  const fromEnvLocal = (): string | undefined => {
    for (const file of candidateEnvFiles()) {
      if (!existsSync(file)) continue;
      for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const i = line.indexOf("=");
        if (i < 0 || line.slice(0, i).trim() !== "DATABASE_URL") continue;
        let v = line.slice(i + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (v) return v;
      }
    }
    return undefined;
  };
  const candidate = explicit || fromEnvLocal();
  if (!candidate) return null;
  let candidateUrl: string;
  try {
    const u = new URL(candidate);
    if (u.username !== "mas_radar_app") return null;
    // HEDEFİ ZORLA harcanabilir veritabanına çevir; gerçek DB adı asla kalmasın.
    u.pathname = `/${DB_NAME}`;
    candidateUrl = u.toString();
  } catch {
    return null;
  }
  const probePool = new Pool({ connectionString: candidateUrl, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const who = await probePool.query<{ u: string }>("select current_user u");
    return who.rows[0]?.u === "mas_radar_app" ? candidateUrl : null;
  } catch {
    return null;
  } finally {
    await probePool.end().catch(() => {});
  }
}

/* ── snapshot koşturucu ───────────────────────────────────────────────────────────────── */

interface SnapshotRun {
  code: number;
  out: string;
  log: AlertLogEntry[];
  json: {
    alertCount: number;
    verdict: string;
    signals: Array<{ name: string; alert: boolean; severity: string | null }>;
    delivery: { allDelivered: boolean; outcomes: Array<{ channel: string; ok: boolean; attempted: boolean }> };
    notObtainable: Array<{ signal: string }>;
  } | null;
  logRaw: string;
  logPath: string;
}

/** Her senaryonun stdout'u ve alert log'u — sonunda topluca sır taraması yapılır. */
const transcript: string[] = [];

let scenarioSeq = 0;
let workDir = "";

function runSnapshot(scenario: string, overrides: Record<string, string>): SnapshotRun {
  scenarioSeq += 1;
  const logPath = path.join(workDir, `${String(scenarioSeq).padStart(2, "0")}-${scenario}.jsonl`);
  const jsonPath = path.join(workDir, `${String(scenarioSeq).padStart(2, "0")}-${scenario}.json`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MIGRATION_DATABASE_URL: url,
    MAS_ALERT_LOG: logPath,
    MAS_TELEMETRY_RUN_ID: `verify-${scenario}`,
    DATABASE_URL: "",
    MAS_ALERT_CHANNELS: "",
    MAS_APP_BASE_URL: "",
    MAS_OFFDEVICE_BACKUP_DIR: "",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_CHAT_ID: "",
    ...overrides,
  };
  let code = 0;
  let out = "";
  try {
    out = execFileSync(process.execPath, ["--import", "tsx", SNAPSHOT, "--json", jsonPath], {
      cwd: ROOT, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000,
    });
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    code = err.status ?? 1;
    out = `${err.stdout?.toString() ?? ""}${err.stderr?.toString() ?? ""}`;
  }
  const logRaw = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const log = logRaw.trim() === "" ? [] : logRaw.trim().split("\n").map((l) => JSON.parse(l) as AlertLogEntry);
  const json = existsSync(jsonPath) ? (JSON.parse(readFileSync(jsonPath, "utf8")) as SnapshotRun["json"]) : null;
  transcript.push(out, logRaw);
  return { code, out, log, json, logRaw, logPath };
}

async function runSnapshotAsync(scenario: string, overrides: Record<string, string>): Promise<SnapshotRun> {
  scenarioSeq += 1;
  const logPath = path.join(workDir, `${String(scenarioSeq).padStart(2, "0")}-${scenario}.jsonl`);
  const jsonPath = path.join(workDir, `${String(scenarioSeq).padStart(2, "0")}-${scenario}.json`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MIGRATION_DATABASE_URL: url,
    MAS_ALERT_LOG: logPath,
    MAS_TELEMETRY_RUN_ID: `verify-${scenario}`,
    DATABASE_URL: "",
    MAS_ALERT_CHANNELS: "",
    MAS_APP_BASE_URL: "",
    MAS_OFFDEVICE_BACKUP_DIR: "",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_CHAT_ID: "",
    ...overrides,
  };
  const { code, out } = await new Promise<{ code: number; out: string }>((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", SNAPSHOT, "--json", jsonPath],
      { cwd: ROOT, env, encoding: "utf8", timeout: 120_000 },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
        resolve({ code: exitCode, out: `${stdout ?? ""}${stderr ?? ""}` });
      },
    );
  });
  const logRaw = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const log = logRaw.trim() === "" ? [] : logRaw.trim().split("\n").map((l) => JSON.parse(l) as AlertLogEntry);
  const json = existsSync(jsonPath) ? (JSON.parse(readFileSync(jsonPath, "utf8")) as SnapshotRun["json"]) : null;
  transcript.push(out, logRaw);
  return { code, out, log, json, logRaw, logPath };
}

function signalState(out: string, name: string): "ALERT" | "ok" | "missing" {
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^(ALERT|\s+ok)\s+(\S+)/);
    if (m && m[2] === name) return line.startsWith("ALERT") ? "ALERT" : "ok";
  }
  return "missing";
}
function alertRows(run: SnapshotRun): AlertLogEntry[] {
  return run.log.filter((r) => r.kind === "alert");
}
function alertRow(run: SnapshotRun, signal: string): AlertLogEntry | undefined {
  return alertRows(run).find((r) => r.signal === signal);
}

const pool = new Pool({ connectionString: url, max: 2 });

/** Enjeksiyon izleri — hepsi bu sabitlerle etiketlenir ve finally'de silinir. */
const TAG = "telemetry-alerting-verify";

async function cleanup(): Promise<void> {
  await pool.query(`delete from public.background_jobs where dedupe_key = '${TAG}'`).catch(() => {});
  await pool.query(`delete from public.notification_outbox where idempotency_key like '${TAG}%'`).catch(() => {});
  await pool.query(`delete from public.ops_incidents where correlation_id like 'verify-%'`).catch(() => {});
  await pool.query(`delete from public.schema_migrations where version = '9998'`).catch(() => {});
  await pool.query(`delete from public.source_workbooks where original_filename like '${TAG}%'`).catch(() => {});
  await pool.query(`delete from public.bank_transactions where dedupe_hash = '${TAG}'`).catch(() => {});
  await pool.query(`delete from public.bank_accounts where cash_account_id in
    (select id from public.cash_accounts where name = '${TAG}')`).catch(() => {});
  await pool.query(`delete from public.cash_accounts where name = '${TAG}'`).catch(() => {});
  await pool.query(`delete from public.cashflow_months where notes = '${TAG}'`).catch(() => {});
}

async function main(): Promise<void> {
  console.log("=== telemetry-alerting-verify: alarm teslimatı + zamanlama kapısı (AŞAMA 09 / Faz 43) ===");
  console.log(`Hedef veritabanı : ${DB_NAME} (DISPOSABLE_SYNTHETIC)\n`);

  const present = await pool.query<{ jobs: string | null; wb: string | null; mig: string | null }>(
    `select to_regclass('public.background_jobs')::text as jobs,
            to_regclass('public.source_workbooks')::text as wb,
            to_regclass('public.schema_migrations')::text as mig`,
  );
  if (!present.rows[0].jobs || !present.rows[0].wb || !present.rows[0].mig) {
    console.error(`Hedef veritabanı ('${DB_NAME}') migrate edilmemiş. Önce: pnpm db:migrate`);
    await pool.end();
    process.exit(1);
  }

  workDir = mkdtempSync(path.join(os.tmpdir(), "mas-alerting-"));
  const freshBackupDir = path.join(workDir, "backups-fresh");
  const emptyBackupDir = path.join(workDir, "backups-empty");
  const staleBackupDir = path.join(workDir, "backups-stale-52h");
  const offdeviceBackupDir = path.join(workDir, "backups-offdevice");
  const freshWorkerPath = path.join(workDir, "worker-fresh.json");
  const staleWorkerPath = path.join(workDir, "worker-stale.json");
  const corruptWorkerPath = path.join(workDir, "worker-corrupt.json");
  mkdirSync(freshBackupDir, { recursive: true });
  mkdirSync(emptyBackupDir, { recursive: true });
  mkdirSync(staleBackupDir, { recursive: true });
  mkdirSync(offdeviceBackupDir, { recursive: true });
  // `daily-` öneki: yedek-yaşı sinyali yalnız zamanlanmış günlük işin dump'larını sayar.
  writeFileSync(path.join(freshBackupDir, "daily-recent.dump"), "taze mtime — gerçek dump değil");
  writeFileSync(path.join(offdeviceBackupDir, "daily-recent.dump"), "taze mtime — tek kopya enjeksiyonu");
  const staleDumpPath = path.join(staleBackupDir, "daily-stale-52h.dump");
  writeFileSync(staleDumpPath, "52 saatlik bayat dump");
  const fiftyTwoHoursAgo = new Date(Date.now() - 52 * 3_600_000);
  utimesSync(staleDumpPath, fiftyTwoHoursAgo, fiftyTwoHoursAgo);

  const nowIso = new Date().toISOString();
  const staleWorkerIso = new Date(Date.now() - 180 * 60_000).toISOString();
  writeFileSync(
    freshWorkerPath,
    JSON.stringify({ lastHeartbeatAt: nowIso, updatedAt: nowIso, lastBatchStatus: "ok" }),
    "utf8",
  );
  writeFileSync(
    staleWorkerPath,
    JSON.stringify({ lastHeartbeatAt: staleWorkerIso, updatedAt: staleWorkerIso, lastBatchStatus: "ok" }),
    "utf8",
  );
  writeFileSync(corruptWorkerPath, "{corrupt-worker-state", "utf8");

  const appUrl = await appRoleUrl();
  const healthyEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    MAS_BACKUP_DIR: freshBackupDir,
    MAS_WORKER_STATE_PATH: freshWorkerPath,
    MAS_DISK_MIN_FREE_GB: "1",
    ...(appUrl ? { DATABASE_URL: appUrl } : {}),
    ...extra,
  });

  await cleanup();
  try {
    /* ════ ÖN KOŞUL — sağlıklı taban durumu kurulur ═══════════════════════════════════════
     * Boş bir veritabanı SAĞLIKLI DEĞİLDİR: hiç içe aktarım yoksa `latest_import` fail-closed
     * ateşler (ve doğrusu budur). "Sağlıklı durumda alarm yok" kriterini ölçebilmek için taze
     * ve geçerli (`status = 'parsed'` + >=1 `import_rows`) bir içe aktarım kaydı gerekiyor. */
    await pool.query(`
      with wb as (
        insert into public.source_workbooks (original_filename, status)
        values ('${TAG}-fresh.xlsx', 'parsed')
        returning id
      ), sh as (
        insert into public.source_sheets
          (workbook_id, sheet_name, sheet_name_normalized, sheet_index, row_count, column_count, detected_type, parse_confidence)
        select id, 'Sheet1', 'sheet1', 0, 1, 1, 'payment_day_matrix', 'high' from wb
        returning id, workbook_id
      )
      insert into public.import_rows
        (workbook_id, sheet_id, row_index, row_json, row_hash, detected_entity_type)
      select workbook_id, id, 1, '{"A":{"v":"test","t":"s"}}'::jsonb, '${TAG}-hash', 'payment'
      from sh`);

    /* ════ S0 — SAĞLIKLI: alarm YOK ═══════════════════════════════════════════════════════ */
    const healthy = runSnapshot("healthy", healthyEnv());
    if (appUrl) {
      record("S0 sağlıklı: hiç uyarı yok (exit 0, ALL CLEAR)",
        healthy.code === 0 && /TELEMETRY: ALL CLEAR/.test(healthy.out) && healthy.json?.alertCount === 0,
        `exit=${healthy.code} alertCount=${healthy.json?.alertCount ?? "?"}`);
      record("S0 sağlıklı: runtime_user gerçekten 'mas_radar_app' okundu (temiz yön kanıtlandı)",
        signalState(healthy.out, "runtime_user") === "ok",
        healthy.out.split(/\r?\n/).find((l) => l.includes("runtime_user"))?.trim() ?? "satır yok");
    } else {
      skip("S0 sağlıklı: hiç uyarı yok",
        "mas_radar_app kimlik bilgisi yok (.env.local/MAS_APP_DATABASE_URL) — runtime_user fail-closed ateşler; bu ortamda 'alarm yok' ÖLÇÜLEMEZ");
      record("S0 (kısıtlı): runtime_user DIŞINDA uyaran sinyal yok",
        healthy.json !== null && healthy.json.signals.filter((s) => s.alert).every((s) => s.name === "runtime_user"),
        `uyaranlar=${healthy.json?.signals.filter((s) => s.alert).map((s) => s.name).join(",") || "yok"}`);
    }
    record(appUrl
      ? "S0 sağlıklı: alert log'a ALERT satırı YAZILMADI"
      : "S0 (kısıtlı): alert log'da yalnız runtime_user satırı var (ortam kısıtı)",
      alertRows(healthy).length === (appUrl ? 0 : 1),
      `alert satırı=${alertRows(healthy).length}`);
    record("S0 sağlıklı: heartbeat + teslimat satırı YAZILDI (sessiz log ≠ sağlıklı)",
      healthy.log.some((r) => r.kind === "delivery" && r.channel === "log" && r.ok === true)
        && (appUrl ? healthy.log.some((r) => r.kind === "heartbeat") : true),
      `satır=${healthy.log.map((r) => r.kind).join(",")}`);
    record("S0 sağlıklı: yapısal JSON çıktısı üretildi ve ölçülemeyenleri listeliyor",
      healthy.json !== null && healthy.json.notObtainable.length >= 4,
      `notObtainable=${healthy.json?.notObtainable.map((n) => n.signal).join(" · ") ?? "yok"}`);

    /* ════ S1..S6 (+ S1b Faz 43 off-device) — YÜKSEK RİSKLİ SİNYALLER: ENJEKTE → ALARM + TESLİMAT → TEMİZLE ═ */

    let deliveredSignals = 0;
    const provenSignals: string[] = [];

    /** Tek bir sinyalin üç yönünü de kanıtlar: stdout'ta ALERT, log'da doğru severity'li satır,
     *  ve teslimatın gerçekten "iletildi" demesi. */
    function assertAlarmDelivered(run: SnapshotRun, signal: string, severity: string, label: string): void {
      const row = alertRow(run, signal);
      const ok = signalState(run.out, signal) === "ALERT"
        && row !== undefined
        && row.severity === severity
        && run.log.some((r) => r.kind === "delivery" && r.channel === "log" && r.ok === true)
        && run.code === 1;
      record(`${label}: enjekte → ALARM + kalıcı log'a TESLİM (severity ${severity}, exit 1)`, ok,
        `stdout=${signalState(run.out, signal)} logRow=${row ? `${row.severity}` : "YOK"} exit=${run.code}`);
      if (ok) { deliveredSignals += 1; provenSignals.push(signal); }
    }

    // ── S1 backup age high ────────────────────────────────────────────────────────────────
    const s1 = runSnapshot("backup-age", healthyEnv({ MAS_BACKUP_DIR: emptyBackupDir }));
    assertAlarmDelivered(s1, "backup_age_hours", "P1", "S1 backup age high");
    const s1clear = runSnapshot("backup-age-clear", healthyEnv());
    record("S1 backup age: taze dump geri konunca TEMİZLENDİ",
      signalState(s1clear.out, "backup_age_hours") === "ok" && alertRow(s1clear, "backup_age_hours") === undefined,
      signalState(s1clear.out, "backup_age_hours"));

    // ── S1b off-device exit 3 (taze yerel dump VAR ama harici kopya YOK → sahte ALL CLEAR YASAK) ──
    const offdeviceRunsLog = path.join(offdeviceBackupDir, "daily-runs.jsonl");
    writeFileSync(
      offdeviceRunsLog,
      `${JSON.stringify({
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        ok: false,
        exitCode: 3,
        stage: "offdevice",
        source_db: "mas_radar_dev",
        offDeviceOk: false,
        offDeviceNote: "MAS_OFFDEVICE_BACKUP_DIR tanımlı değil",
      })}\n`,
      "utf8",
    );
    const s1b = runSnapshot("offdevice-exit3", healthyEnv({ MAS_BACKUP_DIR: offdeviceBackupDir }));
    assertAlarmDelivered(s1b, "offdevice_backup_status", "P1", "S1b off-device exit 3 (tek kopya)");
    record(
      "S1b off-device exit 3: yerel dump taze olsa bile ALL CLEAR verilmedi (verdict=ALERT)",
      !/TELEMETRY: ALL CLEAR/.test(s1b.out) && s1b.json?.verdict === "ALERT",
      `verdict=${s1b.json?.verdict ?? "?"}`,
    );
    appendFileSync(
      offdeviceRunsLog,
      `${JSON.stringify({
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        ok: true,
        exitCode: 0,
        stage: null,
        source_db: "mas_radar_dev",
        offDeviceOk: true,
        offDeviceNote: "USB_PHYSICAL_VOLUME — sha256 hedefte eşleşti",
      })}\n`,
      "utf8",
    );
    const s1bClear = runSnapshot("offdevice-clear", healthyEnv({ MAS_BACKUP_DIR: offdeviceBackupDir }));
    record(
      "S1b off-device: harici kopya doğrulanan koşu eklendiğinde TEMİZLENDİ",
      signalState(s1bClear.out, "offdevice_backup_status") === "ok" &&
        alertRow(s1bClear, "offdevice_backup_status") === undefined,
      signalState(s1bClear.out, "offdevice_backup_status"),
    );

    // ── S1c backup age >48h stale dump (52h) ──────────────────────────────────────────────
    const s1c = runSnapshot("backup-stale-52h", healthyEnv({ MAS_BACKUP_DIR: staleBackupDir }));
    record(
      "S1c backup age (>48s bayat dump): 52 saatlik daily-*.dump ALARM + kalıcı log'a TESLİM (P1, exit 1)",
      signalState(s1c.out, "backup_age_hours") === "ALERT"
        && alertRow(s1c, "backup_age_hours")?.severity === "P1"
        && s1c.code === 1,
      `value=${alertRow(s1c, "backup_age_hours")?.value ?? "YOK"}`,
    );

    // ── S2 queue stuck ────────────────────────────────────────────────────────────────────
    await pool.query(
      `insert into public.background_jobs (job_type, status, started_at, dedupe_key)
       values ('excel_import', 'running', now() - interval '90 minutes', '${TAG}')`,
    );
    const s2 = runSnapshot("jobs-stuck", healthyEnv());
    assertAlarmDelivered(s2, "jobs_stuck", "P1", "S2 queue stuck");
    await pool.query(`delete from public.background_jobs where dedupe_key = '${TAG}'`);
    const s2clear = runSnapshot("jobs-stuck-clear", healthyEnv());
    record("S2 queue stuck: iş silinince TEMİZLENDİ",
      signalState(s2clear.out, "jobs_stuck") === "ok" && alertRow(s2clear, "jobs_stuck") === undefined,
      signalState(s2clear.out, "jobs_stuck"));

    // ── S2b worker heartbeat stale + corrupt UNKNOWN ──────────────────────────────────────
    const s2b = runSnapshot("worker-stale", healthyEnv({ MAS_WORKER_STATE_PATH: staleWorkerPath }));
    assertAlarmDelivered(s2b, "worker_heartbeat_age_min", "P1", "S2b worker heartbeat stale (>90dk)");
    const s2bCorrupt = runSnapshot("worker-corrupt", healthyEnv({ MAS_WORKER_STATE_PATH: corruptWorkerPath }));
    record(
      "S2b worker corrupt: bozuk JSON PARSE_ERROR ile ALARM verir (asla ALL CLEAR dönmez)",
      signalState(s2bCorrupt.out, "worker_heartbeat_age_min") === "ALERT"
        && alertRow(s2bCorrupt, "worker_heartbeat_age_min")?.value === "PARSE_ERROR"
        && !/TELEMETRY: ALL CLEAR/.test(s2bCorrupt.out)
        && s2bCorrupt.code === 1,
      `value=${alertRow(s2bCorrupt, "worker_heartbeat_age_min")?.value ?? "YOK"}`,
    );
    const s2bClear = runSnapshot("worker-clear", healthyEnv());
    record("S2b worker heartbeat: taze durum dosyasıyla TEMİZLENDİ",
      signalState(s2bClear.out, "worker_heartbeat_age_min") === "ok"
        && alertRow(s2bClear, "worker_heartbeat_age_min") === undefined,
      signalState(s2bClear.out, "worker_heartbeat_age_min"));

    // ── S2c outbox delivery_uncertain stall ───────────────────────────────────────────────
    await pool.query(
      `insert into public.notification_outbox
         (stream, channel, recipient_target, idempotency_key, body_text, status, uncertain_at)
       values ('ops_incident', 'telegram', 'ops-verify', '${TAG}-uncertain', 'takılı bildirim', 'delivery_uncertain', now())`,
    );
    const s2c = runSnapshot("outbox-uncertain", healthyEnv());
    assertAlarmDelivered(s2c, "outbox_delivery_uncertain", "P1", "S2c outbox delivery_uncertain");
    await pool.query(`delete from public.notification_outbox where idempotency_key = '${TAG}-uncertain'`);
    const s2cClear = runSnapshot("outbox-uncertain-clear", healthyEnv());
    record("S2c outbox delivery_uncertain: mutabakat sonrası TEMİZLENDİ",
      signalState(s2cClear.out, "outbox_delivery_uncertain") === "ok"
        && alertRow(s2cClear, "outbox_delivery_uncertain") === undefined,
      signalState(s2cClear.out, "outbox_delivery_uncertain"));

    // ── S2d disk_free_gb low disk + unreadable UNKNOWN ────────────────────────────────────
    const s2d = runSnapshot("disk-low", healthyEnv({ MAS_DISK_MIN_FREE_GB: "999999" }));
    assertAlarmDelivered(s2d, "disk_free_gb", "P1", "S2d disk_free_gb low space");
    const s2dBlind = runSnapshot("disk-blind", healthyEnv({ MAS_DISK_CHECK_PATH: path.join(workDir, "nonexistent-mount") }));
    record(
      "S2d disk blind: okunamayan disk yolu '?' (P0) ile fail-closed ALARM verir",
      signalState(s2dBlind.out, "disk_free_gb") === "ALERT"
        && alertRow(s2dBlind, "disk_free_gb")?.value === "?"
        && alertRow(s2dBlind, "disk_free_gb")?.severity === "P0"
        && s2dBlind.code === 1,
      `value=${alertRow(s2dBlind, "disk_free_gb")?.value ?? "YOK"}`,
    );
    const s2dClear = runSnapshot("disk-clear", healthyEnv());
    record("S2d disk_free_gb: eşik normale dönünce TEMİZLENDİ",
      signalState(s2dClear.out, "disk_free_gb") === "ok"
        && alertRow(s2dClear, "disk_free_gb") === undefined,
      signalState(s2dClear.out, "disk_free_gb"));

    // ── S2e process failure (probe_liveness + probe_dependency) ───────────────────────────
    const s2e = runSnapshot("process-down", healthyEnv({ MAS_APP_BASE_URL: "http://127.0.0.1:1" }));
    assertAlarmDelivered(s2e, "probe_liveness", "P1", "S2e process down (probe_liveness)");
    assertAlarmDelivered(s2e, "probe_dependency", "P1", "S2e process down (probe_dependency)");

    const probeServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/ready") {
        res.writeHead(200);
        res.end(JSON.stringify({ status: "ready", app: "up" }));
      } else if (req.url === "/health") {
        res.writeHead(200);
        res.end(JSON.stringify({ status: "ok", telemetryState: "OK", db: "up" }));
      } else {
        res.writeHead(200);
        res.end(JSON.stringify({ uptimeSeconds: 42, commit: "6123b2719742ff2beaa13cef5f17e6906db03f68" }));
      }
    });
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const probePort = (probeServer.address() as AddressInfo).port;
      const s2eClear = await runSnapshotAsync("process-clear", healthyEnv({ MAS_APP_BASE_URL: `http://127.0.0.1:${probePort}` }));
      record("S2e process probes: sağlıklı HTTP 200 uçları ayağa kalkınca TEMİZLENDİ",
        signalState(s2eClear.out, "probe_liveness") === "ok"
          && signalState(s2eClear.out, "probe_dependency") === "ok"
          && alertRow(s2eClear, "probe_liveness") === undefined
          && alertRow(s2eClear, "probe_dependency") === undefined,
        `${signalState(s2eClear.out, "probe_liveness")}/${signalState(s2eClear.out, "probe_dependency")}`);
    } finally {
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }

    // ── S3 latest import stale ────────────────────────────────────────────────────────────
    await pool.query(
      `update public.source_workbooks set imported_at = now() - interval '400 days'
        where original_filename = '${TAG}-fresh.xlsx'`,
    );
    const s3 = runSnapshot("import-stale", healthyEnv());
    assertAlarmDelivered(s3, "latest_import_age_days", "P2", "S3 latest import stale");
    await pool.query(
      `update public.source_workbooks set imported_at = now() where original_filename = '${TAG}-fresh.xlsx'`,
    );
    const s3clear = runSnapshot("import-stale-clear", healthyEnv());
    record("S3 latest import: taze içe aktarımda TEMİZLENDİ",
      signalState(s3clear.out, "latest_import_age_days") === "ok",
      signalState(s3clear.out, "latest_import_age_days"));

    // ── S4 reconciliation != 0 ────────────────────────────────────────────────────────────
    await pool.query(`
      with acc as (
        insert into public.cash_accounts (name, account_type, currency, opening_balance)
        values ('${TAG}', 'bank_account', 'TRY', 0) returning id
      ), ba as (
        insert into public.bank_accounts (cash_account_id, bank_name)
        select id, '${TAG}' from acc returning cash_account_id
      )
      insert into public.bank_transactions
        (bank_account_id, txn_date, description, amount, currency, status, dedupe_hash)
      select cash_account_id, date_trunc('month', now())::date, '${TAG}', 12345.67, 'TRY', 'unmatched', '${TAG}'
      from ba`);
    await pool.query(
      `insert into public.cashflow_months (month_start, closing_balance, confidence, status, notes)
       values (date_trunc('month', now())::date, 1.00, 'source_imported', 'draft', '${TAG}')`,
    );
    const s4 = runSnapshot("reconciliation", healthyEnv());
    assertAlarmDelivered(s4, "reconciliation_mismatch", "P0", "S4 reconciliation != 0");
    await pool.query(`delete from public.cashflow_months where notes = '${TAG}'`);
    await pool.query(`delete from public.bank_transactions where dedupe_hash = '${TAG}'`);
    await pool.query(`delete from public.bank_accounts where cash_account_id in
      (select id from public.cash_accounts where name = '${TAG}')`);
    await pool.query(`delete from public.cash_accounts where name = '${TAG}'`);
    const s4clear = runSnapshot("reconciliation-clear", healthyEnv());
    record("S4 reconciliation: zincir sökülünce TEMİZLENDİ",
      signalState(s4clear.out, "reconciliation_mismatch") === "ok",
      signalState(s4clear.out, "reconciliation_mismatch"));

    // ── S5 runtime user != mas_radar_app ──────────────────────────────────────────────────
    const s5 = runSnapshot("runtime-user", healthyEnv({ DATABASE_URL: url }));
    assertAlarmDelivered(s5, "runtime_user", "P0", "S5 runtime user != mas_radar_app");
    record("S5 runtime user: enjekte edilen kimlik GERÇEKTEN okundu ('postgres')",
      /runtime_user\s+postgres/.test(s5.out),
      s5.out.split(/\r?\n/).find((l) => l.includes("runtime_user"))?.trim() ?? "satır yok");
    if (appUrl) {
      const s5clear = runSnapshot("runtime-user-clear", healthyEnv());
      record("S5 runtime user: mas_radar_app ile bağlanınca TEMİZLENDİ",
        signalState(s5clear.out, "runtime_user") === "ok", signalState(s5clear.out, "runtime_user"));
    } else {
      skip("S5 runtime user: temiz yön", "mas_radar_app kimlik bilgisi bu ortamda yok");
    }

    // ── S6 ledger != beklenen ─────────────────────────────────────────────────────────────
    await pool.query(
      `insert into public.schema_migrations (version, name, checksum, applied_by)
       values ('9998', '${TAG}-fake', 'x', '${TAG}')`,
    );
    const s6 = runSnapshot("ledger", healthyEnv());
    assertAlarmDelivered(s6, "schema_ledger", "P0", "S6 ledger != beklenen");
    await pool.query(`delete from public.schema_migrations where version = '9998'`);
    const s6clear = runSnapshot("ledger-clear", healthyEnv());
    record("S6 ledger: sahte satır silinince TEMİZLENDİ",
      signalState(s6clear.out, "schema_ledger") === "ok", signalState(s6clear.out, "schema_ledger"));

    record("ON İKİ fail-closed sinyalin TAMAMI (rehber §14 + Faz 43 off-device + F9.3 worker/outbox/disk/process) alarm verdi VE teslim edildi",
      deliveredSignals === 12, `${deliveredSignals}/12 — ${provenSignals.join(", ")}`);

    /* ════ S7..S10 — TESLİMAT BAŞARISIZLIĞI AYRICA GÖRÜNÜR ═══════════════════════════════ */

    // ── S7: yerel log yazılamıyor (birincil kanal kırık) ──────────────────────────────────
    const blocker = path.join(workDir, "blocker-file");
    writeFileSync(blocker, "bu bir dosya, dizin değil");
    const s7 = runSnapshot("delivery-log-broken", healthyEnv({
      MAS_BACKUP_DIR: emptyBackupDir,
      MAS_ALERT_LOG: path.join(blocker, "alt", "alerts.jsonl"),
    }));
    record("S7 teslimat: yerel log yazılamazsa exit 2 ve 'TELEMETRY DELIVERY: FAILED'",
      s7.code === 2 && /TELEMETRY DELIVERY: FAILED/.test(s7.out) && /İLETİLEMEDİ/.test(s7.out),
      `exit=${s7.code}`);
    record("S7 teslimat: çıkış kodu 'uyarı var'dan (1) AYRIŞIYOR — kırık boru ayrı bir arıza",
      s7.code === 2 && s1.code === 1, `log-kırık=${s7.code} uyarı=${s1.code}`);

    // ── S8: bilinmeyen kanal jetonu (sessizce kapanmış teslimat) ──────────────────────────
    const s8 = runSnapshot("delivery-unknown-channel", healthyEnv({
      MAS_BACKUP_DIR: emptyBackupDir, MAS_ALERT_CHANNELS: "log,telegran",
    }));
    record("S8 teslimat: MAS_ALERT_CHANNELS yazım hatası SESSİZCE yutulmuyor (exit 2)",
      s8.code === 2 && /bilinmeyen kanal/.test(s8.out), `exit=${s8.code}`);

    // ── S9: gerçek Telegram kanalı, kimlik bilgisi yok → dürüst başarısızlık, ağ ÇIKIŞI YOK ─
    const s9 = runSnapshot("delivery-telegram-unconfigured", healthyEnv({
      MAS_BACKUP_DIR: emptyBackupDir,
      MAS_ALERT_CHANNELS: "log,telegram",
      DATABASE_URL: appUrl ?? url,
    }));
    const s9row = s9.log.find((r) => r.kind === "delivery" && r.channel === "telegram");
    record("S9 teslimat: yapılandırılmamış Telegram kanalı DÜŞÜYOR ve log'a ok:false yazılıyor",
      s9.code === 2 && s9row?.ok === false, `exit=${s9.code} logRow=${s9row ? `ok=${s9row.ok}` : "YOK"}`);
    record("S9 teslimat: yerel log kanalı yine de İLETTİ (birincil kanal ağdan bağımsız)",
      s9.log.some((r) => r.kind === "delivery" && r.channel === "log" && r.ok === true)
        && alertRows(s9).length > 0,
      `alert satırı=${alertRows(s9).length}`);

    // ── S10: kasten düşen kanal (mockTransport) — teslimat katmanı doğrudan sürülür ────────
    const mockLog = path.join(workDir, "mock-delivery.jsonl");
    const failing = mockTransport({ channel: "telegram", failOn: () => true });
    const sample: TelemetryAlert = {
      signal: "backup_age_hours", section: "DB", value: "YEDEK YOK", threshold: "eşik 36s",
      severity: "P1", message: "backup_age_hours = YEDEK YOK",
    };
    const mockReport = await deliverAlerts({
      runId: "verify-mock-fail", alerts: [sample], logPath: mockLog,
      channels: ["log", "telegram"], transports: { telegram: failing },
    });
    const mockRows = readFileSync(mockLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as AlertLogEntry);
    transcript.push(readFileSync(mockLog, "utf8"));
    record("S10 teslimat: kanal gönderimi REDDEDERSE allDelivered=false ve log'da ok:false satırı var",
      mockReport.allDelivered === false
        && mockRows.some((r) => r.kind === "delivery" && r.channel === "telegram" && r.ok === false),
      `allDelivered=${mockReport.allDelivered}`);
    record("S10 teslimat: kanal düşse bile uyarının KENDİSİ kalıcı log'a yazıldı (alarm kaybolmaz)",
      mockRows.some((r) => r.kind === "alert" && r.signal === "backup_age_hours"),
      `alert satırı=${mockRows.filter((r) => r.kind === "alert").length}`);

    /* ════ S11 — ALERT ÇIKTISINDA SIR YOK ════════════════════════════════════════════════ */
    const everything = transcript.join("\n");
    const ownerPassword = new URL(url).password;
    const appPassword = appUrl ? new URL(appUrl).password : "";
    const dsnLeak = [url, appUrl].filter((u): u is string => Boolean(u)).filter((u) => everything.includes(u));
    record("S11a sır: tam bağlantı dizesi (DSN) hiçbir çıktıda geçmiyor",
      dsnLeak.length === 0, dsnLeak.length === 0 ? "0 DSN eşleşmesi" : `${dsnLeak.length} DSN sızdı`);
    const shapeHits = looksLikeSecret(everything);
    record("S11b sır: parolalı DSN / Bearer / token=… ŞEKİLLERİ hiçbir çıktıda yok",
      shapeHits.length === 0, shapeHits.length === 0 ? `${everything.length} karakter tarandı` : shapeHits.join(", "));
    if (appPassword.length >= 8) {
      record("S11c sır: app rolü parolası (rastgele dizge) hiçbir çıktıda geçmiyor",
        !everything.includes(appPassword), `${appPassword.length} karakterlik değer arandı`);
    } else {
      skip("S11c sır: app rolü parolası literal taraması",
        "app kimlik bilgisi yok ya da parola çok kısa — literal tarama anlamlı değil");
    }
    record("S11d sır tarayıcısı kör DEĞİL: kasten sırlı iki farklı metni YAKALIYOR",
      looksLikeSecret(`postgres://postgres:${ownerPassword}@127.0.0.1/x`).length > 0
        && looksLikeSecret("authorization: Bearer eyJhbGciOiJIUzI1NiJ9").length > 0,
      "pozitif kontrol");

    /* ════ S12 — ZAMANLAMA: what-if, KAYIT YOK ═════════════════════════════════════════ */
    const runScheduler = (args: string[]): { code: number; out: string } => {
      try {
        return { code: 0, out: execFileSync(process.execPath, ["--import", "tsx", SCHEDULER, ...args], {
          cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
        }) };
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
      }
    };
    if (process.platform === "win32") {
      const status = runScheduler(["status", "--job", "telemetry"]);
      record("S12 zamanlama: telemetri görevinin durumu sorgulanabiliyor",
        /SCHEDULED TASK = (REGISTERED|NOT REGISTERED)/.test(status.out),
        status.out.split(/\r?\n/).find((l) => l.includes("SCHEDULED TASK"))?.trim() ?? "satır yok");
      const registeredBefore = /SCHEDULED TASK = REGISTERED/.test(status.out);
      const whatIf = runScheduler(["install", "--job", "telemetry"]);
      record("S12 zamanlama: install VARSAYILAN olarak what-if — hiçbir görev KAYDEDİLMEDİ",
        /WHAT-IF/.test(whatIf.out) && /SCHEDULED TASK = NOT REGISTERED/.test(whatIf.out)
          && /mas-telemetry-watch\.cmd/.test(whatIf.out),
        whatIf.out.split(/\r?\n/).find((l) => l.includes("SCHEDULED TASK"))?.trim() ?? "satır yok");
      const after = runScheduler(["status", "--job", "telemetry"]);
      const registeredAfter = /SCHEDULED TASK = REGISTERED/.test(after.out);
      record("S12 zamanlama: what-if kayıt durumunu DEĞİŞTİRMEDİ (yan etki yok)",
        registeredAfter === registeredBefore,
        `${registeredBefore ? "REGISTERED" : "NOT REGISTERED"} → ${registeredAfter ? "REGISTERED" : "NOT REGISTERED"}`);
    } else {
      skip("S12 zamanlama", `schtasks yalnız Windows'ta var (platform=${process.platform})`);
    }
  } finally {
    await cleanup();
    rmSync(workDir, { recursive: true, force: true });
    await pool.end().catch(() => {});
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} kontrol geçti.`);
  if (skipped.length > 0) {
    console.log("ATLANANLAR (ortam kısıtı — 'geçti' SAYILMAZ):");
    for (const s of skipped) console.log(`  - ${s}`);
  }
  if (failed.length > 0) {
    console.error("TELEMETRY ALERTING VERIFY FAIL:");
    for (const f of failed) console.error(`  - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  console.log("TELEMETRY ALERTING VERIFY: ALL PASS");
  process.exit(0);
}

main().catch(async (e) => {
  console.error("telemetry-alerting-verify beklenmedik hata:", e instanceof Error ? e.message : e);
  await cleanup().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(1);
});
