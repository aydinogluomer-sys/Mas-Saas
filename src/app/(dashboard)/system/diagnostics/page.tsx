// Faz 16 / Faz 62 / F9.3 — operational diagnostics. A separate sub-page in the pattern of system/security and
// system/backup; it does NOT modify src/app/(dashboard)/system/page.tsx, which keeps its own
// KPI role (app/db/version/decision confidence).
//
// Everything shown here is configuration and identity, never content: no secret values (only
// set/unset), no financial rows, no connection strings, no tokens.
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { getPool } from "@/lib/db";
import { readExpectedSchemaManifest } from "@/lib/db/schema-parity";
import { Panel } from "@/components/ui/panel";
import { Badge } from "@/components/ui/badge";
import { KpiCard, PageHeader, TableShell } from "@/components/ui/shell";
import { requireAdmin } from "@/lib/auth";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { env, envPresence } from "@/lib/env";
import {
  backupAgeAlert,
  evaluateOffDeviceRunLog,
  importStaleAlert,
  isUnreadableTelemetryValue,
  jobsStuckAlert,
  ledgerAlert,
  outboxUncertainAlert,
  reconciliationAlert,
  runtimeIdentityAlert,
} from "@/lib/ops/telemetry-alerts";
import {
  formatAlertMessage,
  parseAlertChannels,
  type TelemetryAlert,
} from "@/lib/ops/alert-delivery";
import { refreshDiagnosticsAction } from "./actions";

export const dynamic = "force-dynamic";

const BACKUP_MAX_AGE_HOURS = 36;
const IMPORT_STALE_DAYS = 45;
const WORKER_MAX_AGE_MINUTES = 90;
const DISK_MIN_FREE_GB = 5;
const DISK_CRITICAL_FREE_GB = 2;

interface RoleIdentity {
  current_user: string;
  session_user: string;
  session_rolsuper: boolean | null;
  session_rolbypassrls: boolean | null;
  session_rolinherit: boolean | null;
  rolsuper: boolean | null;
  rolbypassrls: boolean | null;
  rolinherit: boolean | null;
}

interface OpsIncidentSummaryRow {
  signal_key: string;
  severity: "P0" | "P1" | "P2";
  state: string;
  last_value: string;
  opened_at: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  has_evidence: boolean;
}

type MigrationLedger =
  | {
      readable: true;
      version: string | null;
      applied_at: string | null;
      total: number;
      checksum_digest: string | null;
    }
  | { readable: false; reason: string };

async function readLedgerSummary(pool: Pool): Promise<MigrationLedger> {
  try {
    const rpcRes = await pool.query<{
      migration_count: number;
      latest_version: string | null;
      checksum_digest: string | null;
      last_applied_at: string | null;
    }>(
      `select migration_count,
              latest_version,
              checksum_digest,
              last_applied_at::text as last_applied_at
         from public.get_schema_ledger_summary()`,
    );
    const row = rpcRes.rows[0];
    if (row) {
      return {
        readable: true,
        version: row.latest_version ?? null,
        applied_at: row.last_applied_at ?? null,
        total: Number(row.migration_count ?? 0),
        checksum_digest: row.checksum_digest ?? null,
      };
    }
  } catch {
    // Fallback to direct table read below when RPC is absent (e.g. pre-0122 owner connection).
  }

  try {
    const res = await pool.query<{ version: string | null; applied_at: string | null; total: number }>(
      `select max(version) as version,
              max(applied_at)::text as applied_at,
              count(*)::int as total
         from public.schema_migrations
        where to_regclass('public.schema_migrations') is not null`,
    );
    const row = res.rows[0];
    return {
      readable: true,
      version: row?.version ?? null,
      applied_at: row?.applied_at ?? null,
      total: row?.total ?? 0,
      checksum_digest: null,
    };
  } catch (error) {
    if ((error as { code?: string }).code === "42501") {
      return { readable: false, reason: "uygulama katmanına kapalı (get_schema_ledger_summary eksik)" };
    }
    return { readable: false, reason: "şema defteri sorgusu başarısız oldu" };
  }
}

async function readValidImportAgeDays(pool: Pool): Promise<string> {
  try {
    const res = await pool.query<{ age_days: string }>(
      `select coalesce(round(extract(epoch from (now() - max(imported_at))) / 86400)::text, 'İÇE AKTARIM YOK') as age_days
         from public.valid_workbook_imports`,
    );
    return res.rows[0]?.age_days ?? "?";
  } catch {
    try {
      const fallback = await pool.query<{ age_days: string }>(
        `select coalesce(round(extract(epoch from (now() - max(source_workbooks.imported_at))) / 86400)::text, 'İÇE AKTARIM YOK') as age_days
           from public.source_workbooks
          where status in ('parsed', 'mapped')
            and exists (
              select 1
                from public.import_rows ir
               where ir.workbook_id = source_workbooks.id
            )`,
      );
      return fallback.rows[0]?.age_days ?? "?";
    } catch {
      return "?";
    }
  }
}

function readDiskFreeSignal(): {
  value: string;
  alert: boolean;
  severity: "P0" | "P1";
  note: string;
} {
  const backupDir = process.env.MAS_BACKUP_DIR ?? path.join(process.cwd(), "backups");
  const checkPath = process.env.MAS_DISK_CHECK_PATH?.trim()
    ? path.resolve(process.env.MAS_DISK_CHECK_PATH.trim())
    : existsSync(backupDir)
      ? backupDir
      : process.cwd();
  try {
    const st = statfsSync(checkPath);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    const freeGb = freeBytes / 1024 ** 3;
    if (!Number.isFinite(freeGb) || freeGb < 0) {
      return {
        value: "?",
        alert: true,
        severity: "P0",
        note: "Disk boş alanı okunamadı (UNKNOWN — docs/ops/db-full.md).",
      };
    }
    if (freeGb < DISK_CRITICAL_FREE_GB) {
      return {
        value: `${freeGb.toFixed(2)} GB`,
        alert: true,
        severity: "P0",
        note: `KRİTİK: < ${DISK_CRITICAL_FREE_GB} GB boş alan (docs/ops/db-full.md adımlarını uygulayın).`,
      };
    }
    return {
      value: `${freeGb.toFixed(2)} GB`,
      alert: freeGb < DISK_MIN_FREE_GB,
      severity: "P1",
      note: `Yedekleme ve PostgreSQL kümesi disk boş alanı (eşik >= ${DISK_MIN_FREE_GB} GB · docs/ops/db-full.md).`,
    };
  } catch {
    return {
      value: "?",
      alert: true,
      severity: "P0",
      note: "Disk boş alanı okunamadı (UNKNOWN — 0 veya sağlıklı sayılmaz).",
    };
  }
}

function readBackupSignals(): {
  ageValue: string;
  ageAlert: boolean;
  newestDump: string;
  offDeviceValue: string;
  offDeviceAlert: boolean;
  offDeviceNote: string;
} {
  const backupDir = process.env.MAS_BACKUP_DIR ?? path.join(process.cwd(), "backups");
  const backupLabel = process.env.MAS_BACKUP_LABEL ?? "daily";
  const offDeviceDir = (process.env.MAS_OFFDEVICE_BACKUP_DIR ?? "").trim();

  let backupAgeHours = Number.POSITIVE_INFINITY;
  let newestDump = "(yok)";
  try {
    const files = readdirSync(backupDir).filter(
      (f) => f.startsWith(`${backupLabel}-`) && f.endsWith(".dump"),
    );
    for (const f of files) {
      const ageH = (Date.now() - statSync(path.join(backupDir, f)).mtimeMs) / 3_600_000;
      if (ageH < backupAgeHours) {
        backupAgeHours = ageH;
        newestDump = f;
      }
    }
  } catch {
    // Missing/unreadable backup directory fails closed (`+Infinity` -> alert).
  }

  const runLogPath = path.join(backupDir, "daily-runs.jsonl");
  const rawRunLog = existsSync(runLogPath) ? readFileSync(runLogPath, "utf8") : null;
  let receiptInfo: {
    exists: boolean;
    offDeviceSatisfied?: boolean;
    sha256VerifiedAtDestination?: boolean;
  } | null = null;
  if (offDeviceDir !== "" && newestDump !== "(yok)") {
    const receiptPath = path.join(offDeviceDir, `${newestDump}.offdevice.json`);
    if (!existsSync(receiptPath)) {
      receiptInfo = { exists: false };
    } else {
      try {
        const parsed = JSON.parse(readFileSync(receiptPath, "utf8")) as {
          offDeviceSatisfied?: boolean;
          sha256VerifiedAtDestination?: boolean;
        };
        receiptInfo = {
          exists: true,
          offDeviceSatisfied: parsed.offDeviceSatisfied === true,
          sha256VerifiedAtDestination: parsed.sha256VerifiedAtDestination === true,
        };
      } catch {
        receiptInfo = {
          exists: true,
          offDeviceSatisfied: false,
          sha256VerifiedAtDestination: false,
        };
      }
    }
  }
  const offDevice = evaluateOffDeviceRunLog(rawRunLog, receiptInfo);

  return {
    ageValue: Number.isFinite(backupAgeHours) ? `${backupAgeHours.toFixed(1)} saat` : "YEDEK YOK",
    ageAlert: backupAgeAlert(backupAgeHours, BACKUP_MAX_AGE_HOURS),
    newestDump,
    offDeviceValue: offDevice.value,
    offDeviceAlert: offDevice.alert,
    offDeviceNote: offDevice.note,
  };
}

function readWorkerSignal(): {
  value: string;
  alert: boolean;
  severity: "P0" | "P1";
  note: string;
} {
  const configured = process.env.MAS_WORKER_STATE_PATH?.trim();
  const statePath = configured
    ? path.resolve(configured)
    : path.join(process.cwd(), ".runtime", "background-worker-state.json");
  try {
    if (!existsSync(statePath)) {
      return {
        value: "DURUM DOSYASI YOK",
        alert: true,
        severity: "P1",
        note: "Arka plan işçisi durum dosyası (.runtime/background-worker-state.json) bulunamadı.",
      };
    }
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as {
      lastHeartbeatAt?: unknown;
      updatedAt?: unknown;
      lastBatchStatus?: unknown;
    } | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        value: "PARSE_ERROR",
        alert: true,
        severity: "P0",
        note: "UNKNOWN — işçi durum dosyası JSON nesnesi değil (fail-closed).",
      };
    }
    const batch = parsed.lastBatchStatus;
    if (batch !== undefined && batch !== null && batch !== "ok" && batch !== "partial_failure") {
      return {
        value: "PARSE_ERROR",
        alert: true,
        severity: "P0",
        note: "UNKNOWN — işçi lastBatchStatus alanı geçersiz (fail-closed).",
      };
    }
    const hbRaw = parsed.lastHeartbeatAt ?? parsed.updatedAt;
    if (typeof hbRaw !== "string" || isUnreadableTelemetryValue(hbRaw)) {
      return {
        value: "PARSE_ERROR",
        alert: true,
        severity: "P0",
        note: "UNKNOWN — işçi kalp atışı zaman damgası okunamadı.",
      };
    }
    const hbMs = Date.parse(hbRaw);
    if (!Number.isFinite(hbMs)) {
      return {
        value: "PARSE_ERROR",
        alert: true,
        severity: "P0",
        note: "UNKNOWN — işçi kalp atışı ISO tarihi geçersiz.",
      };
    }
    const ageMin = Math.max(0, (Date.now() - hbMs) / 60_000);
    const stale = ageMin > WORKER_MAX_AGE_MINUTES;
    const partial = batch === "partial_failure";
    return {
      value: partial ? `${ageMin.toFixed(1)} dk (partial_failure)` : `${ageMin.toFixed(1)} dk`,
      alert: stale || partial,
      severity: "P1",
      note: `MAS-Background-Worker kalp atışı yaşı (eşik <= ${WORKER_MAX_AGE_MINUTES} dk · son tur: ${String(batch ?? "ok")}).`,
    };
  } catch {
    return {
      value: "PARSE_ERROR",
      alert: true,
      severity: "P0",
      note: "UNKNOWN — işçi durum dosyası ayrıştırılamadı (fail-closed).",
    };
  }
}

function readBuildIdSafe(): string {
  const distDir = (process.env.MAS_NEXT_DIST_DIR ?? "").trim() || ".next";
  const candidates = [
    path.join(process.cwd(), distDir, "BUILD_ID"),
    ...(process.env.MAS_PROJECT_ROOT
      ? [path.join(process.env.MAS_PROJECT_ROOT, distDir, "BUILD_ID")]
      : []),
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const val = readFileSync(p, "utf8").trim();
        if (val) return val;
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return "unreadable";
}

export default async function DiagnosticsPage() {
  const denied = await requireRouteAccess("/system/diagnostics");
  if (denied) return denied;
  await requireAdmin();
  const pool = getPool();

  const [roleRes, ledger, policyRes, stuckRes, outboxUncertainRes, importAgeStr, reconRes, incidentsRes] =
    await Promise.all([
      pool.query<RoleIdentity>(
        `select current_user,
                session_user,
                (select rolsuper from pg_roles where rolname = session_user) as session_rolsuper,
                (select rolbypassrls from pg_roles where rolname = session_user) as session_rolbypassrls,
                (select rolinherit from pg_roles where rolname = session_user) as session_rolinherit,
                (select rolsuper from pg_roles where rolname = current_user) as rolsuper,
                (select rolbypassrls from pg_roles where rolname = current_user) as rolbypassrls,
                (select rolinherit from pg_roles where rolname = current_user) as rolinherit`,
      ),
      readLedgerSummary(pool),
      pool.query<{ tablename: string; policyname: string }>(
        `select tablename, policyname from pg_policies
          where schemaname = 'public' and tablename in ('users','sessions')
          order by tablename, policyname`,
      ),
      pool
        .query<{ cnt: string }>(
          `select count(*)::text as cnt from public.background_jobs
            where status = 'running' and started_at < now() - interval '30 minutes'`,
        )
        .catch(() => ({ rows: [{ cnt: "?" }] })),
      pool
        .query<{ cnt: string }>(
          `select count(*)::text as cnt from public.notification_outbox
            where status = 'delivery_uncertain'`,
        )
        .catch(() => ({ rows: [{ cnt: "?" }] })),
      readValidImportAgeDays(pool),
      pool
        .query<{ cnt: string }>(
          `select count(*)::text as cnt from public.treasury_cashflow_reconciliation
            where coalesce(difference, 0) <> 0`,
        )
        .catch(() => ({ rows: [{ cnt: "?" }] })),
      pool
        .query<OpsIncidentSummaryRow>(
          `select signal_key,
                  severity,
                  state,
                  last_value,
                  opened_at::text as opened_at,
                  acknowledged_at::text as acknowledged_at,
                  resolved_at::text as resolved_at,
                  (resolution_evidence is not null) as has_evidence
             from public.ops_incidents
            order by updated_at desc
            limit 20`,
        )
        .catch(() => ({ rows: [] as OpsIncidentSummaryRow[] })),
    ]);

  const role = roleRes.rows[0];
  const presence = envPresence();
  const expectedManifest = readExpectedSchemaManifest();
  const expectedLedgerStr =
    expectedManifest.expectedCount > 0 && expectedManifest.expectedLatestVersion !== "?"
      ? `${expectedManifest.expectedCount}/${expectedManifest.expectedLatestVersion}`
      : "?";
  const actualLedgerStr = ledger.readable
    ? `${ledger.total}/${ledger.version ?? "yok"}`
    : "?";
  const isSchemaAligned = !ledgerAlert(actualLedgerStr, expectedLedgerStr);

  const sessionNoInheritSafe =
    role.session_rolinherit === false || role.session_rolinherit === undefined;
  const isLeastPrivilege =
    role.session_user === "mas_radar_app" &&
    role.session_rolsuper === false &&
    role.session_rolbypassrls === false &&
    sessionNoInheritSafe &&
    role.rolsuper === false &&
    role.rolbypassrls === false;

  const policyNames = new Set(policyRes.rows.map((r) => `${r.tablename}.${r.policyname}`));
  const expectedPolicies = [
    "users.users_deny_all",
    "users.users_app_runtime",
    "sessions.sessions_deny_all",
    "sessions.sessions_app_runtime",
  ];
  const missingPolicies = expectedPolicies.filter((p) => !policyNames.has(p));

  const missingRequired = presence.filter((p) => p.required && !p.set);

  // Evaluate Faz 12 / Aşama 09 / Faz 62 / F9.3 fail-closed telemetry predicates
  const stuckCountStr = stuckRes.rows[0]?.cnt ?? "?";
  const outboxUncertainStr = outboxUncertainRes.rows[0]?.cnt ?? "?";
  const reconMismatchStr = reconRes.rows[0]?.cnt ?? "?";
  const diskSig = readDiskFreeSignal();
  const backupSig = readBackupSignals();
  const workerSig = readWorkerSignal();
  const buildIdOnDisk = readBuildIdSafe();

  const telemetrySignals: Array<{
    signal: string;
    section: string;
    value: string;
    threshold: string;
    severity: "P0" | "P1" | "P2";
    alert: boolean;
    message: string;
  }> = [
    {
      signal: "runtime_db_identity",
      section: "RUNTIME",
      value: `${role.session_user} → ${role.current_user}`,
      threshold: "session=mas_radar_app (NOBYPASSRLS / NOSUPERUSER / NOINHERIT)",
      severity: "P0",
      alert: runtimeIdentityAlert(role.session_user) || !isLeastPrivilege,
      message: "Fiziksel uygulama bağlantısı (session_user) düşük yetkili mas_radar_app rolü olmalı.",
    },
    {
      signal: "worker_heartbeat_age_min",
      section: "RUNTIME",
      value: workerSig.value,
      threshold: `≤ ${WORKER_MAX_AGE_MINUTES} dk`,
      severity: workerSig.severity,
      alert: workerSig.alert,
      message: workerSig.note,
    },
    {
      signal: "disk_free_gb",
      section: "RUNTIME",
      value: diskSig.value,
      threshold: `≥ ${DISK_MIN_FREE_GB} GB boş`,
      severity: diskSig.severity,
      alert: diskSig.alert,
      message: diskSig.note,
    },
    {
      signal: "schema_ledger_parity",
      section: "DB",
      value: actualLedgerStr,
      threshold: expectedLedgerStr,
      severity: "P0",
      alert: !isSchemaAligned,
      message: "Veritabanı migration defteri diskteki supabase/migrations manifestiyle birebir örtüşmeli.",
    },
    {
      signal: "backup_age_hours",
      section: "DB",
      value: backupSig.ageValue,
      threshold: `≤ ${BACKUP_MAX_AGE_HOURS} saat`,
      severity: "P1",
      alert: backupSig.ageAlert,
      message: `Günlük zamanlanmış yedek yaşı (en yeni: ${backupSig.newestDump}).`,
    },
    {
      signal: "offdevice_backup_status",
      section: "DB",
      value: backupSig.offDeviceValue,
      threshold: "DOĞRULANDI (ayrı fiziksel hedef)",
      severity: "P1",
      alert: backupSig.offDeviceAlert,
      message: backupSig.offDeviceNote,
    },
    {
      signal: "jobs_stuck_running",
      section: "APP",
      value: stuckCountStr,
      threshold: "0 takılı iş (>30dk)",
      severity: "P1",
      alert: jobsStuckAlert(stuckCountStr),
      message: "30 dakikadan uzun süredir 'running' durumunda kalan arka plan işi (? = sorgu hatası).",
    },
    {
      signal: "outbox_delivery_uncertain",
      section: "APP",
      value: outboxUncertainStr,
      threshold: "0 belirsiz bildirim",
      severity: "P1",
      alert: outboxUncertainAlert(outboxUncertainStr),
      message: "Gönderim sonrası durumu belirsiz kalan ve operatör mutabakatı bekleyen bildirim sayısı (F-09).",
    },
    {
      signal: "workbook_import_age_days",
      section: "APP",
      value:
        importAgeStr === "?" || importAgeStr === "İÇE AKTARIM YOK"
          ? importAgeStr
          : `${importAgeStr} gün`,
      threshold: `≤ ${IMPORT_STALE_DAYS} gün`,
      severity: "P2",
      alert: importStaleAlert(importAgeStr, IMPORT_STALE_DAYS),
      message: "Son geçerli (valid_workbook_imports) çalışma kitabı içe aktarımının üzerinden geçen gün sayısı.",
    },
    {
      signal: "treasury_cashflow_reconciliation",
      section: "APP",
      value: reconMismatchStr === "?" ? "? (okunamadı)" : `${reconMismatchStr} fark satırı`,
      threshold: "0 mutabakat farkı",
      severity: "P0",
      alert: reconciliationAlert(reconMismatchStr),
      message: "Hazine ve nakit akışı mutabakat görünümünde sıfırdan farklı dönem sayısı (? = sorgu hatası, 0 sayılmaz).",
    },
  ];

  const activeAlerts: TelemetryAlert[] = telemetrySignals
    .filter((s) => s.alert)
    .map(({ signal, section, value, threshold, severity, message }) => ({
      signal,
      section,
      value,
      threshold,
      severity,
      message,
      unreadable: isUnreadableTelemetryValue(value),
    }));
  const channelConfig = parseAlertChannels(process.env.MAS_ALERT_CHANNELS);
  const formattedWireMessage = formatAlertMessage("ui-diagnostics", activeAlerts);
  const incidentRows = incidentsRes.rows;

  return (
    <>
      <PageHeader
        title="Tanılama"
        subtitle="Ortam değişkenleri, migration defteri, veritabanı rol kimliği ve fail-closed telemetri alarmları"
        action={
          <form action={refreshDiagnosticsAction}>
            <button className="button-accent px-3 py-2">Yenile</button>
          </form>
        }
      />

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <KpiCard
          label="DB rolü"
          value={role.session_user}
          note={`aktif: ${role.current_user}`}
          tone={isLeastPrivilege ? "pos" : "neg"}
        />
        <KpiCard
          label="Yetki"
          value={isLeastPrivilege ? "düşük yetkili" : "YÜKSEK YETKİLİ"}
          tone={isLeastPrivilege ? "pos" : "neg"}
        />
        <KpiCard
          label="Migration"
          value={ledger.readable ? actualLedgerStr : "okunamıyor"}
          note={`beklenen: ${expectedLedgerStr}`}
          tone={isSchemaAligned ? "pos" : "neg"}
        />
        <KpiCard
          label="Zorunlu env"
          value={missingRequired.length === 0 ? "tam" : `${missingRequired.length} eksik`}
          tone={missingRequired.length === 0 ? "pos" : "neg"}
        />
      </div>

      {!isLeastPrivilege && (
        <p className="border border-neg bg-neg/10 p-2 text-sm text-neg">
          Uygulama `mas_radar_app` dışı, superuser, BYPASSRLS veya INHERIT yetkili bir rolle bağlı
          (`session_user={role.session_user}`). Bu durumda RLS politikaları veya katman izolasyonu
          tehlikededir. Faz 15 adımları (`pnpm db:app-role:password`, `pnpm db:migrate`, `.env.local`
          içinde DATABASE_URL) tamamlanmamış olabilir.
        </p>
      )}

      <Panel
        title="FAIL-CLOSED TELEMETRİ ALARMLARI & TESLİMAT KANALLARI (FAZ 12 / AŞAMA 09 / F9.3)"
        subtitle={`Aktif kanallar: ${channelConfig.channels.join(", ")}${channelConfig.unknown.length > 0 ? ` (bilinmeyen: ${channelConfig.unknown.join(", ")})` : ""} · "Bilinmiyor" (?) ve PARSE_ERROR değerleri her zaman UNKNOWN alarm üretir`}
      >
        <TableShell>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-line text-left font-mono text-[10px] uppercase text-tone-3">
                <th className="py-1.5 pr-2">Bölüm</th>
                <th className="py-1.5 pr-2">Sinyal</th>
                <th className="py-1.5 pr-2">Ölçülen Değer</th>
                <th className="py-1.5 pr-2">Eşik</th>
                <th className="py-1.5 pr-2">Seviye</th>
                <th className="py-1.5 pr-2">Durum</th>
                <th className="py-1.5">Açıklama</th>
              </tr>
            </thead>
            <tbody>
              {telemetrySignals.map((s) => (
                <tr key={s.signal} className="border-b border-line-faint">
                  <td className="py-1.5 pr-2 font-mono text-tone-3">{s.section}</td>
                  <td className="py-1.5 pr-2 font-mono text-tone-1">{s.signal}</td>
                  <td className="py-1.5 pr-2 font-mono text-tone-2">{s.value}</td>
                  <td className="py-1.5 pr-2 font-mono text-tone-3">{s.threshold}</td>
                  <td className="py-1.5 pr-2">
                    <Badge tone={s.severity === "P0" ? "red" : s.severity === "P1" ? "amber" : "neutral"}>
                      {s.severity}
                    </Badge>
                  </td>
                  <td className="py-1.5 pr-2">
                    <Badge tone={s.alert ? "red" : "green"}>
                      {s.alert ? (isUnreadableTelemetryValue(s.value) ? "UNKNOWN" : "ALARM") : "TEMİZ"}
                    </Badge>
                  </td>
                  <td className="py-1.5 text-tone-2">{s.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableShell>
        <div className="mt-2.5 border border-line bg-[var(--surface-2)] p-2 font-mono text-[11px] text-tone-2">
          <div className="mb-1 text-[10px] uppercase text-tone-3">Operatör Kanalı Önizlemesi (alert-delivery.ts):</div>
          <pre className="whitespace-pre-wrap">{formattedWireMessage}</pre>
        </div>
      </Panel>

      <Panel
        title="Operasyonel olay yaşam döngüsü (ops_incidents)"
        subtitle="Açılan (OPEN), üstlenilen (ACKNOWLEDGED), belirsiz (UNKNOWN), bastırılan (SUPPRESSED) ve kanıtla kapatılan (RESOLVED) olay kayıtları"
      >
        {incidentRows.length === 0 ? (
          <p className="text-xs text-tone-3">Henüz kayıtlı operasyonel olay (ops_incidents) bulunmuyor.</p>
        ) : (
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left font-mono text-[10px] uppercase text-tone-3">
                  <th className="py-1.5 pr-2">Sinyal</th>
                  <th className="py-1.5 pr-2">Seviye</th>
                  <th className="py-1.5 pr-2">Durum</th>
                  <th className="py-1.5 pr-2">Son Değer</th>
                  <th className="py-1.5 pr-2">Açılış / Üstlenme</th>
                  <th className="py-1.5">Çözüm Kanıtı</th>
                </tr>
              </thead>
              <tbody>
                {incidentRows.map((inc) => (
                  <tr key={inc.signal_key} className="border-b border-line-faint">
                    <td className="py-1.5 pr-2 font-mono text-tone-1">{inc.signal_key}</td>
                    <td className="py-1.5 pr-2">
                      <Badge tone={inc.severity === "P0" ? "red" : inc.severity === "P1" ? "amber" : "neutral"}>
                        {inc.severity}
                      </Badge>
                    </td>
                    <td className="py-1.5 pr-2">
                      <Badge
                        tone={
                          inc.state === "RESOLVED" || inc.state === "OK"
                            ? "green"
                            : inc.state === "ACKNOWLEDGED" || inc.state === "SUPPRESSED"
                              ? "amber"
                              : "red"
                        }
                      >
                        {inc.state}
                      </Badge>
                    </td>
                    <td className="py-1.5 pr-2 font-mono text-tone-2">{inc.last_value}</td>
                    <td className="py-1.5 pr-2 font-mono text-[11px] text-tone-3">
                      {inc.opened_at ?? "—"}
                      {inc.acknowledged_at ? ` · ack: ${inc.acknowledged_at}` : ""}
                    </td>
                    <td className="py-1.5 font-mono text-[11px]">
                      {inc.state === "RESOLVED"
                        ? inc.has_evidence
                          ? "DOĞRULANDI"
                          : "KANIT EKSİK"
                        : inc.resolved_at ?? "aktif"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      <Panel title="Veritabanı rol kimliği">
        <div className="grid gap-1 text-sm">
          <Row
            label="session_user"
            value={role.session_user}
            bad={role.session_user !== "mas_radar_app"}
          />
          <Row label="current_user" value={role.current_user} />
          <Row
            label="session_rolsuper"
            value={String(role.session_rolsuper)}
            bad={role.session_rolsuper !== false}
          />
          <Row
            label="session_rolbypassrls"
            value={String(role.session_rolbypassrls)}
            bad={role.session_rolbypassrls !== false}
          />
          <Row
            label="session_rolinherit"
            value={String(role.session_rolinherit ?? false)}
            bad={!sessionNoInheritSafe}
          />
          <Row label="rolsuper" value={String(role.rolsuper)} bad={role.rolsuper !== false} />
          <Row label="rolbypassrls" value={String(role.rolbypassrls)} bad={role.rolbypassrls !== false} />
        </div>
        <div className="mt-3">
          <div className="font-mono text-[10px] uppercase text-tone-3">users / sessions RLS politikaları</div>
          {missingPolicies.length === 0 ? (
            <p className="mt-1 text-sm text-pos">Dördü de yerinde (deny_all + app_runtime).</p>
          ) : (
            <p className="mt-1 text-sm text-neg">Eksik: {missingPolicies.join(", ")}</p>
          )}
        </div>
      </Panel>

      <Panel title="Migration defteri">
        {ledger.readable ? (
          <div className="grid gap-1 text-sm">
            <Row
              label="Şema defteri (gerçek / beklenen)"
              value={`${actualLedgerStr} (beklenen: ${expectedLedgerStr})`}
              bad={!isSchemaAligned}
            />
            <Row label="Son sürüm" value={ledger.version ?? "—"} />
            <Row label="Kayıtlı migration" value={String(ledger.total)} />
            <Row label="Son uygulama" value={ledger.applied_at ?? "—"} />
            {ledger.checksum_digest ? (
              <Row label="Defter özeti (SHA-256)" value={`${ledger.checksum_digest.slice(0, 24)}…`} />
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-neg">
            Migration defteri okunamadı ({ledger.reason}). Şema doğrulaması için{" "}
            <span className="font-mono">pnpm db:migrate</span> ve{" "}
            <span className="font-mono">pnpm db:migrate:verify</span> çalıştırın.
          </p>
        )}
      </Panel>

      <Panel
        title="Ortam değişkenleri"
        subtitle="Yalnız tanımlı/tanımsız bilgisi gösterilir — değerler hiçbir şekilde okunmaz"
      >
        <TableShell>
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className="text-left">Değişken</th>
                <th className="text-left">Durum</th>
                <th className="text-left">Zorunlu</th>
                <th className="text-left">Not</th>
              </tr>
            </thead>
            <tbody>
              {presence.map((p) => (
                <tr key={p.name} className="border-b border-line-faint">
                  <td className="py-2 pr-2 font-mono text-xs">{p.name}</td>
                  <td className="py-2 pr-2">
                    <Badge tone={p.set ? "green" : p.required ? "red" : "neutral"}>
                      {p.set ? "tanımlı" : "tanımsız"}
                    </Badge>
                  </td>
                  <td className="py-2 pr-2 text-xs">{p.required ? "evet" : "hayır"}</td>
                  <td className="py-2 text-xs text-tone-3">{p.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableShell>
      </Panel>

      <Panel title="Sürüm ve CI">
        <div className="grid gap-1 text-sm">
          <Row label="APP_COMMIT_SHA" value={env.appCommitSha} />
          <Row label="BUILD_ID (.next)" value={buildIdOnDisk} bad={buildIdOnDisk === "unreadable"} />
          <Row label="APP_BUILD_TIME" value={env.appBuildTime} />
        </div>
        <p className="mt-2 text-xs text-tone-3">
          CI çalışma durumu buradan sorgulanmaz (panel dışarıya ağ isteği yapmaz). Workflow:{" "}
          <span className="font-mono">.github/workflows/ci.yml</span> — sonuçlar GitHub Actions
          sekmesindedir. Yukarıdaki commit ve BUILD_ID, bu derlemenin hangi kaynaktan üretildiğini gösterir.
        </p>
      </Panel>
    </>
  );
}

function Row({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div className="grid grid-cols-[200px_1fr] gap-2 border-b border-line-faint py-1">
      <span className="font-mono text-[10px] uppercase text-tone-3">{label}</span>
      <span className={`font-mono text-xs ${bad ? "text-neg" : ""}`}>{value}</span>
    </div>
  );
}
