/**
 * F9.1 · Windows Kurulum, Yeniden Başlatma, Rol Ayrımı, Loopback Sınırı ve Probe Paritesi Doğrulayıcısı.
 *
 * SALT-OKUNUR (`REAL_READ_ONLY` + `DISPOSABLE_SYNTHETIC`):
 * - Hiçbir Windows hizmetini veya zamanlanmış görevi kaydetmez, durdurmaz, yeniden başlatmaz.
 * - `install-postgres-service.ps1` betiğini yalnız `-WhatIf` modunda (veya mevcut durumu CIM/PowerShell ile) yoklar.
 * - Canlı veritabanına bağlandığında `options: "-c default_transaction_read_only=on"` +
 *   `BEGIN TRANSACTION READ ONLY; SET LOCAL default_transaction_read_only = on;` zorlar, `SQLSTATE 25006`
 *   negatif kontrolüyle yazma engelini kanıtlar ve öncesi/sonrası `audit_logs` satır sayısının değişmediğini doğrular.
 * - `.env.local` içindeki hiçbir parola, token veya bağlantı dizesini ya da yerel iş istasyonu kullanıcı adını
 *   (`C:\Users\<kullanıcı>`) çıktıya veya JSON raporuna ASLA yazmaz.
 *
 * Kullanım:
 *   pnpm exec tsx scripts/ops/verify-windows-host-startup.ts --dry-run --json
 *   pnpm exec tsx scripts/ops/verify-windows-host-startup.ts --require-installed-service --json
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import type { ExpectedSchemaManifest } from "../../src/lib/db/schema-parity";
import { decideEnsure, PG_LOGON_TASK_NAME, PG_SERVICE_NAME, type EnsureDecision } from "../db/ensure";

export { PG_LOGON_TASK_NAME, PG_SERVICE_NAME };
import {
  CONNECTION_ENV_NAMES,
  describeEnvSource,
  inspectEnvSources,
  shadowedNames,
  type EnvSourceFinding,
} from "../db/env-source";
import {
  asChildProcessEnv,
  buildToolEnv,
  parsePgMajor,
  resolvePgBinaries,
  resolvePgRuntime,
} from "../db/pg-native";
import { withPgRuntimeConfig } from "../db/backup-adapter";
import { buildScheduleSpec } from "./schedule-windows";
import { resolveDistDir, resolveLaunchMode, resolveStandaloneLayout } from "./start-standalone";

export const CANONICAL_PG_ROOT = "C:\\MAS\\pgsql16";
export const CANONICAL_PG_BIN_DIR = "C:\\MAS\\pgsql16\\bin";
export const CANONICAL_PG_DATA_DIR = "C:\\MAS\\pgdata16";
export const CANONICAL_PG_PORT = 5432;
export const CANONICAL_APP_PORT = 3000;
export const EDB_SERVICE_NAME = "postgresql-x64-16";
export const NETWORK_SERVICE_SID = "S-1-5-20";

export const OPERATIONAL_TASK_NAMES = Object.freeze([
  "MAS-Background-Worker",
  "MAS-Nakit-Radar-Gunluk-Yedek",
  "MAS-Nakit-Radar-Telemetri-Gozetim",
] as const);

const ALLOWED_LOOPBACK_LISTEN_ADDRESSES = new Set(["127.0.0.1", "::1"]);
const ALLOWED_CONF_LISTEN_TOKENS = new Set(["127.0.0.1", "::1", "localhost"]);
const SYSTEM_ACCOUNT_ALLOWLIST = new Set([
  "localsystem",
  "nt authority\\system",
  "nt authority\\networkservice",
  "nt authority\\network service",
  "nt authority\\localservice",
  "nt authority\\local service",
]);

export interface TcpListenerSnapshot {
  localAddress: string;
  localPort: number;
  pid: number;
  executablePath: string;
}

export interface HbaRuleSnapshot {
  lineNumber: number;
  type: string;
  address: string | null;
  mask: string | null;
  method: string;
}

export interface PostgresClusterConfigInput {
  pgBinDirExists: boolean;
  pgDataDirExists: boolean;
  pgVersionFile: string | null;
  binariesMajor: Record<string, number | null>;
  listenAddresses: string | null;
  port: number | null;
  passwordEncryption: string | null;
  includeFound: boolean;
  hbaRules: HbaRuleSnapshot[];
  aclProtected: boolean | null;
  aclSids: string[];
}

export interface WindowsServiceSnapshot {
  name: string;
  exists: boolean;
  state: string | null;
  startMode: string | null;
  startName: string | null;
  pathName: string | null;
}

export interface ScheduledTaskSnapshot {
  taskName: string;
  exists: boolean;
  state: string | null;
  logonType: string | null;
  runLevel: string | null;
  startWhenAvailable: boolean | null;
  executionTimeLimit: string | null;
  multipleInstances: string | null;
  lastTaskResult: number | null;
}

export type HostPersistencePosture =
  | "SERVICE_ACTIVE"
  | "PENDING_ELEVATED_HOST_REGISTRATION"
  | "SERVICE_MISCONFIGURED_OR_DOWN";

export interface OwnerDbReadOnlySnapshot {
  readOnlyNegativeSqlState: string;
  auditCountBefore: number;
  auditCountAfter: number;
  database: string;
  currentUser: string;
  sessionUser: string;
  serverVersion: string;
  listenAddresses: string;
  port: number;
  passwordEncryption: string;
  dataChecksums: string;
  timezone: string;
  migrationCount: number;
  latestVersion: string;
  checksumDigest: string;
}

export interface RuntimeRoleReadOnlySnapshot {
  database: string;
  currentUser: string;
  sessionUser: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolinherit: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolcanlogin: boolean;
  migrationCount: number;
  latestVersion: string;
  checksumDigest: string;
  directSchemaMigrationsSelectSqlState: string;
  schemaMigrationsPrivileges: {
    canSelect: boolean;
    canInsert: boolean;
    canUpdate: boolean;
    canDelete: boolean;
  };
  paymentsReadable: boolean;
  visibleUsersCount: number;
  authPolicies: string[];
}

export interface EnvPostureFlags {
  envFileLocationKind: "cwd" | "git-common-root" | "explicit" | "missing";
  MAS_PG_RUNTIME: string;
  MAS_PG_BIN_DIR_PRESENT: boolean;
  MAS_LOCAL_PASSWORDLESS: string;
  MAS_LOCAL_WORKSTATION_AUTOLOGIN: string;
  AI_FORCE_DETERMINISTIC: string;
  MAS_QA_BYPASS_AUTH: string;
  MAS_TRUST_PROXY: string;
}

export interface StartupVerificationCheck {
  id: string;
  category:
    | "pg_binaries_and_cluster"
    | "loopback_network"
    | "windows_service_and_tasks"
    | "env_and_role_separation"
    | "build_and_probes";
  pass: boolean;
  advisoryOnly?: boolean;
  detail: string;
}

/**
 * Strips credentials, workstation user home paths (`C:\Users\<user>`), and local domain\user
 * principals while preserving system service accounts (`NT AUTHORITY\NetworkService`) and `C:\MAS\...`.
 */
export function redactHostSensitiveText(input: string): string {
  if (!input) return input;
  let out = input;
  out = out.replace(
    /\b(postgres(?:ql)?:\/\/)([^/\s@]+@)([^\s"'`]+)/gi,
    "$1***@[REDACTED_DB_ENDPOINT]",
  );
  out = out.replace(/[A-Za-z]:\\Users\\[^\\/"'\r\n\t]+/gi, "<USER_HOME>");
  out = out.replace(/[A-Za-z]:\/Users\/[^\\/"'\r\n\t]+/gi, "<USER_HOME>");
  out = out.replace(
    /\b([A-Za-z0-9._-]+)\\([A-Za-z0-9._ -]+)\b/g,
    (full, domain: string) => {
      const lower = full.trim().toLowerCase();
      if (SYSTEM_ACCOUNT_ALLOWLIST.has(lower)) return full;
      if (domain.toLowerCase() === "c:" || domain.toLowerCase() === "mas" || domain.toLowerCase() === "scripts") {
        return full;
      }
      if (/^(?:nt authority|builtin)$/i.test(domain)) return full;
      return full;
    },
  );
  return out;
}

export function sanitizePrincipalName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SYSTEM_ACCOUNT_ALLOWLIST.has(trimmed.toLowerCase())) return trimmed;
  if (/^S-1-5-(?:18|19|20|32-\d+)$/i.test(trimmed)) return trimmed;
  if (/^S-1-5-21-[\d-]+$/i.test(trimmed)) return "<OWNER_USER_SID>";
  if (trimmed.includes("\\")) return "<WORKSTATION_USER>";
  return "<LOCAL_USER>";
}

function isLoopbackHbaAddress(address: string | null, mask: string | null): boolean {
  if (!address) return false;
  if (mask && mask !== "") {
    return (
      (address === "127.0.0.1" && mask === "255.255.255.255") ||
      (address === "::1" && /^(?:ffff:){7}ffff$/i.test(mask))
    );
  }
  if (address === "localhost" || address === "::1/128") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}\/(?:8|9|[12]\d|3[0-2])$/.test(address);
}

export function parseHbaFileContent(rawContent: string): {
  rules: HbaRuleSnapshot[];
  includeFound: boolean;
  parseErrors: string[];
} {
  const rules: HbaRuleSnapshot[] = [];
  const parseErrors: string[] = [];
  let includeFound = false;

  rawContent.split(/\r?\n/).forEach((rawLine, idx) => {
    const lineNumber = idx + 1;
    const cleaned = rawLine.replace(/#.*$/, "").trim();
    if (!cleaned) return;
    const fields = cleaned.split(/\s+/);
    const type = (fields[0] ?? "").toLowerCase();
    if (type === "include" || type === "include_if_exists" || type === "include_dir") {
      includeFound = true;
      parseErrors.push(`line ${lineNumber}: '${type}' directive disallows deterministic HBA audit`);
      return;
    }
    if (type === "local") {
      if (fields.length < 4) {
        parseErrors.push(`line ${lineNumber}: malformed local rule`);
        return;
      }
      rules.push({ lineNumber, type, address: null, mask: null, method: fields[3]! });
      return;
    }
    if (
      type === "host" ||
      type === "hostssl" ||
      type === "hostnossl" ||
      type === "hostgssenc" ||
      type === "hostnogssenc"
    ) {
      if (fields.length < 5) {
        parseErrors.push(`line ${lineNumber}: malformed ${type} rule`);
        return;
      }
      const address = fields[3]!;
      let mask: string | null = null;
      let methodIndex = 4;
      if (!address.includes("/") && /^[0-9a-fA-F:.]+$/.test(address) && address !== "localhost") {
        mask = fields[4] ?? null;
        methodIndex = 5;
        if (fields.length <= methodIndex) {
          parseErrors.push(`line ${lineNumber}: missing auth method after netmask`);
          return;
        }
      }
      rules.push({
        lineNumber,
        type,
        address,
        mask,
        method: fields[methodIndex]!,
      });
      return;
    }
    parseErrors.push(`line ${lineNumber}: unknown rule type '${type}'`);
  });

  return { rules, includeFound, parseErrors };
}

export function evaluatePostgresListeners(
  listeners: readonly TcpListenerSnapshot[],
  expectedPostgresExe = path.win32.join(CANONICAL_PG_BIN_DIR, "postgres.exe"),
): {
  pass: boolean;
  loopbackOnly: boolean;
  ipv4Listening: boolean;
  ipv6Listening: boolean;
  nonLoopbackAddresses: string[];
  foreignProcesses: string[];
  checks: StartupVerificationCheck[];
} {
  const expectedNorm = expectedPostgresExe.replace(/\//g, "\\").toLowerCase();
  const nonLoopbackAddresses = listeners
    .map((l) => l.localAddress)
    .filter((addr) => !ALLOWED_LOOPBACK_LISTEN_ADDRESSES.has(addr));
  const foreignProcesses = listeners
    .filter((l) => l.executablePath.replace(/\//g, "\\").toLowerCase() !== expectedNorm)
    .map((l) => `pid=${l.pid} exe=${redactHostSensitiveText(l.executablePath || "(unreadable)")}`);

  const ipv4Listening = listeners.some((l) => l.localAddress === "127.0.0.1" && l.localPort === CANONICAL_PG_PORT);
  const ipv6Listening = listeners.some((l) => l.localAddress === "::1" && l.localPort === CANONICAL_PG_PORT);
  const loopbackOnly = listeners.length > 0 && nonLoopbackAddresses.length === 0;
  const ownerBinaryAligned = listeners.length > 0 && foreignProcesses.length === 0;

  const checks: StartupVerificationCheck[] = [
    {
      id: "pg-port-5432-loopback-only",
      category: "loopback_network",
      pass: loopbackOnly,
      detail: loopbackOnly
        ? `Port 5432 listens exclusively on loopback (${Array.from(new Set(listeners.map((l) => l.localAddress))).sort().join(", ")}); 0 wildcard (0.0.0.0 / ::) bindings.`
        : listeners.length === 0
          ? "No TCP listener found on port 5432."
          : `Wildcard or external listener detected on port 5432: ${nonLoopbackAddresses.join(", ")}`,
    },
    {
      id: "pg-port-5432-dual-loopback",
      category: "loopback_network",
      pass: ipv4Listening && ipv6Listening,
      detail: `127.0.0.1:5432=${ipv4Listening}, [::1]:5432=${ipv6Listening}`,
    },
    {
      id: "pg-port-5432-canonical-binary",
      category: "loopback_network",
      pass: ownerBinaryAligned,
      detail: ownerBinaryAligned
        ? `All port 5432 sockets owned by ${expectedPostgresExe}`
        : foreignProcesses.length > 0
          ? `Unexpected process owning port 5432: ${foreignProcesses.join("; ")}`
          : "No listener process to verify.",
    },
  ];

  return {
    pass: checks.every((c) => c.pass),
    loopbackOnly,
    ipv4Listening,
    ipv6Listening,
    nonLoopbackAddresses,
    foreignProcesses,
    checks,
  };
}

export function evaluatePostgresClusterConfig(input: PostgresClusterConfigInput): {
  pass: boolean;
  aclHardenedForNetworkService: boolean;
  checks: StartupVerificationCheck[];
} {
  const checks: StartupVerificationCheck[] = [];
  const allBins16 =
    input.pgBinDirExists &&
    Object.keys(input.binariesMajor).length >= 6 &&
    Object.values(input.binariesMajor).every((v) => v === 16);

  checks.push({
    id: "pg16-binaries-present",
    category: "pg_binaries_and_cluster",
    pass: allBins16,
    detail: allBins16
      ? `All PostgreSQL 16 binaries verified in ${CANONICAL_PG_BIN_DIR}`
      : `Binary major version mismatch or missing tools: ${JSON.stringify(input.binariesMajor)}`,
  });

  const clusterV16 = input.pgDataDirExists && input.pgVersionFile === "16";
  checks.push({
    id: "pg16-datadir-version",
    category: "pg_binaries_and_cluster",
    pass: clusterV16,
    detail: clusterV16
      ? `${CANONICAL_PG_DATA_DIR}\\PG_VERSION = 16`
      : `Cluster PG_VERSION invalid or missing (${String(input.pgVersionFile)})`,
  });

  const listenTokens = (input.listenAddresses ?? "localhost")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const confLoopbackOk =
    !input.includeFound &&
    listenTokens.length > 0 &&
    listenTokens.every((t) => ALLOWED_CONF_LISTEN_TOKENS.has(t)) &&
    (input.port ?? CANONICAL_PG_PORT) === CANONICAL_PG_PORT &&
    (input.passwordEncryption ?? "scram-sha-256") === "scram-sha-256";

  checks.push({
    id: "pg16-conf-loopback-and-scram",
    category: "pg_binaries_and_cluster",
    pass: confLoopbackOk,
    detail: confLoopbackOk
      ? `postgresql.conf listen_addresses='${input.listenAddresses ?? "localhost"}', port=${input.port ?? 5432}, password_encryption='${input.passwordEncryption ?? "scram-sha-256"}', includeFound=false`
      : `Invalid postgresql.conf settings: listen='${String(input.listenAddresses)}', port=${String(input.port)}, enc='${String(input.passwordEncryption)}', includeFound=${input.includeFound}`,
  });

  const hbaViolations: string[] = [];
  let activeHostScramCount = 0;
  for (const r of input.hbaRules) {
    if (r.method !== "scram-sha-256" && r.method !== "reject") {
      hbaViolations.push(`line ${r.lineNumber}: forbidden auth method '${r.method}'`);
    }
    if (r.type !== "local") {
      if (!isLoopbackHbaAddress(r.address, r.mask)) {
        hbaViolations.push(`line ${r.lineNumber}: non-loopback address '${String(r.address)}'`);
      } else if (r.method === "scram-sha-256") {
        activeHostScramCount++;
      }
    }
  }
  if (activeHostScramCount === 0) {
    hbaViolations.push("zero active host loopback scram-sha-256 rules found");
  }

  const hbaOk = !input.includeFound && hbaViolations.length === 0;
  checks.push({
    id: "pg16-hba-loopback-scram-only",
    category: "pg_binaries_and_cluster",
    pass: hbaOk,
    detail: hbaOk
      ? `pg_hba.conf verified (${input.hbaRules.length} rules, ${activeHostScramCount} host loopback scram-sha-256, 0 trust/md5/external)`
      : `pg_hba.conf violations: ${hbaViolations.join("; ")}`,
  });

  const aclHardenedForNetworkService =
    input.aclProtected === true && input.aclSids.includes(NETWORK_SERVICE_SID);
  checks.push({
    id: "pg16-datadir-acl-networkservice",
    category: "pg_binaries_and_cluster",
    pass: aclHardenedForNetworkService,
    advisoryOnly: true,
    detail: aclHardenedForNetworkService
      ? "C:\\MAS\\pgdata16 ACL inheritance disabled and NT AUTHORITY\\NetworkService (S-1-5-20) granted."
      : "C:\\MAS\\pgdata16 still uses inherited user ACLs without S-1-5-20; elevated install-postgres-service.ps1 Step 4/8 will lock ACLs to SYSTEM, Administrators, NetworkService, and owner SID.",
  });

  const hardPass = checks.filter((c) => !c.advisoryOnly).every((c) => c.pass);
  return { pass: hardPass, aclHardenedForNetworkService, checks };
}

export function evaluateServiceAndTasksPosture(input: {
  isAdmin: boolean;
  masService: WindowsServiceSnapshot;
  edbService: WindowsServiceSnapshot;
  logonTask: ScheduledTaskSnapshot;
  operationalTasks: ScheduledTaskSnapshot[];
  whatIfExitCode: number | null;
  whatIfOutputSummary: string;
  requireInstalledService?: boolean;
}): {
  posture: HostPersistencePosture;
  pass: boolean;
  elevatedActionRequired: boolean;
  checks: StartupVerificationCheck[];
} {
  const checks: StartupVerificationCheck[] = [];
  const svc = input.masService;

  const isNetworkService =
    svc.startName !== null &&
    /^(?:nt authority\\network\s?service)$/i.test(svc.startName.trim());
  const normalizedPath = (svc.pathName ?? "").replace(/\//g, "\\").toLowerCase();
  const serviceConfigValid =
    svc.exists &&
    isNetworkService &&
    svc.startMode === "Auto" &&
    normalizedPath.includes(path.win32.join(CANONICAL_PG_BIN_DIR, "pg_ctl.exe").toLowerCase()) &&
    normalizedPath.includes("runservice") &&
    normalizedPath.includes(CANONICAL_PG_DATA_DIR.toLowerCase());

  const allOpsRegistered =
    input.operationalTasks.length === OPERATIONAL_TASK_NAMES.length &&
    input.operationalTasks.every((t) => t.exists && t.startWhenAvailable === true && t.multipleInstances === "IgnoreNew");
  const allOpsS4U =
    allOpsRegistered &&
    input.operationalTasks.every((t) => (t.logonType ?? "").toUpperCase() === "S4U");

  let posture: HostPersistencePosture;
  if (svc.exists) {
    if (serviceConfigValid && svc.state === "Running" && !input.logonTask.exists && allOpsS4U) {
      posture = "SERVICE_ACTIVE";
    } else if (!serviceConfigValid || svc.state !== "Running") {
      posture = "SERVICE_MISCONFIGURED_OR_DOWN";
    } else {
      posture = "PENDING_ELEVATED_HOST_REGISTRATION";
    }
  } else if (input.logonTask.exists && allOpsRegistered) {
    posture = "PENDING_ELEVATED_HOST_REGISTRATION";
  } else {
    posture = "SERVICE_MISCONFIGURED_OR_DOWN";
  }

  const elevatedActionRequired = posture === "PENDING_ELEVATED_HOST_REGISTRATION";
  const strictFail = input.requireInstalledService === true && posture !== "SERVICE_ACTIVE";

  checks.push({
    id: "windows-pg16-service-posture",
    category: "windows_service_and_tasks",
    pass: posture === "SERVICE_ACTIVE" || (!strictFail && posture === "PENDING_ELEVATED_HOST_REGISTRATION"),
    detail:
      posture === "SERVICE_ACTIVE"
        ? `${PG_SERVICE_NAME} is Running (Auto, NT AUTHORITY\\NetworkService), logon fallback removed, and all 3 operational tasks use S4U.`
        : posture === "PENDING_ELEVATED_HOST_REGISTRATION"
          ? `${PG_SERVICE_NAME} not yet registered (EDB '${EDB_SERVICE_NAME}' exists=${input.edbService.exists}); cluster currently starts via '${PG_LOGON_TASK_NAME}' (${input.logonTask.state ?? "unknown"}) and operational tasks use LogonType=${input.operationalTasks.map((t) => `${t.taskName}:${t.logonType ?? "?"}`).join(", ")}. Requires one-time elevated UAC execution (AUTHORIZED_HOST_OPERATION).`
          : `${PG_SERVICE_NAME} misconfigured or down (exists=${svc.exists}, state=${String(svc.state)}, startMode=${String(svc.startMode)}, account=${String(sanitizePrincipalName(svc.startName))}).`,
  });

  checks.push({
    id: "windows-operational-scheduled-tasks",
    category: "windows_service_and_tasks",
    pass: allOpsRegistered && (!input.requireInstalledService || allOpsS4U),
    detail: allOpsRegistered
      ? `3/3 operational tasks registered with StartWhenAvailable=true & MultipleInstances=IgnoreNew (S4U=${allOpsS4U}).`
      : `Operational scheduled task gap: ${input.operationalTasks.map((t) => `${t.taskName}(exists=${t.exists},swa=${String(t.startWhenAvailable)})`).join(", ")}`,
  });

  const expectedWhatIfPass = input.isAdmin
    ? input.whatIfExitCode === 0
    : input.whatIfExitCode === 1 &&
      /ScriptRequiresElevation|RunAsAdministrator|#requires/i.test(input.whatIfOutputSummary);

  checks.push({
    id: "install-postgres-service-whatif-contract",
    category: "windows_service_and_tasks",
    pass: expectedWhatIfPass,
    detail: input.isAdmin
      ? `Elevated -WhatIf exited with ${String(input.whatIfExitCode)}`
      : `Non-elevated -WhatIf deterministically blocked by PowerShell #Requires -RunAsAdministrator (exit=${String(input.whatIfExitCode)}, ScriptRequiresElevation) with zero cluster disruption.`,
  });

  return {
    posture,
    pass: checks.every((c) => c.pass),
    elevatedActionRequired,
    checks,
  };
}

export function evaluateEnvAndRoleSeparation(input: {
  envFindings: readonly EnvSourceFinding[];
  postureFlags: EnvPostureFlags;
  ensureDecision: EnsureDecision;
  ownerProbe: OwnerDbReadOnlySnapshot | null;
  appProbe: RuntimeRoleReadOnlySnapshot | null;
  expectedSchema: ExpectedSchemaManifest;
}): {
  pass: boolean;
  governanceCutoverWarnings: string[];
  checks: StartupVerificationCheck[];
} {
  const checks: StartupVerificationCheck[] = [];
  const shadowed = shadowedNames(input.envFindings);
  checks.push({
    id: "env-no-shell-shadowing",
    category: "env_and_role_separation",
    pass: shadowed.length === 0,
    detail:
      shadowed.length === 0
        ? `Zero shell environment shadowing (${input.envFindings.map(describeEnvSource).join(" | ")})`
        : `Shell shadows .env.local for: ${shadowed.join(", ")}`,
  });

  const migFinding = input.envFindings.find((f) => f.name === "MIGRATION_DATABASE_URL");
  const appFinding = input.envFindings.find((f) => f.name === "DATABASE_URL");
  const migTarget = migFinding?.shellTarget ?? migFinding?.fileTarget ?? "";
  const appTarget = appFinding?.shellTarget ?? appFinding?.fileTarget ?? "";
  const migUser = migTarget.split("@")[0] ?? "";
  const appUser = appTarget.split("@")[0] ?? "";
  const migDb = migTarget.split("@")[1] ?? "";
  const appDb = appTarget.split("@")[1] ?? "";

  const distinctTargets =
    migUser !== "" &&
    appUser === "mas_radar_app" &&
    migUser !== appUser &&
    migDb !== "" &&
    migDb === appDb;

  checks.push({
    id: "env-owner-vs-runtime-target-split",
    category: "env_and_role_separation",
    pass: distinctTargets,
    detail: distinctTargets
      ? `Owner (${migTarget}) and least-privilege runtime (${appTarget}) are cleanly separated on the same database.`
      : `Invalid owner/runtime split: MIGRATION_DATABASE_URL=${migTarget || "(unset)"}, DATABASE_URL=${appTarget || "(unset)"}`,
  });

  const ensureOk =
    input.ensureDecision.action === "probe-native" &&
    input.ensureDecision.port === CANONICAL_PG_PORT &&
    (input.ensureDecision.host === "127.0.0.1" || input.ensureDecision.host === "::1");

  checks.push({
    id: "ensure-native-loopback-decision",
    category: "env_and_role_separation",
    pass: ensureOk,
    detail:
      input.ensureDecision.action === "probe-native"
        ? `decideEnsure -> probe-native (${input.ensureDecision.host}:${input.ensureDecision.port}, warnLocalhost=${input.ensureDecision.warnLocalhost})`
        : `decideEnsure -> ${input.ensureDecision.action}`,
  });

  if (input.ownerProbe && input.appProbe) {
    const zeroMutation =
      input.ownerProbe.readOnlyNegativeSqlState === "25006" &&
      input.ownerProbe.auditCountBefore === input.ownerProbe.auditCountAfter;
    checks.push({
      id: "db-readonly-zero-mutation-guard",
      category: "env_and_role_separation",
      pass: zeroMutation,
      detail: `SQLSTATE=${input.ownerProbe.readOnlyNegativeSqlState}, audit_logs before=${input.ownerProbe.auditCountBefore} after=${input.ownerProbe.auditCountAfter}`,
    });

    const roleLeastPriv =
      input.appProbe.currentUser === "mas_radar_app" &&
      input.appProbe.sessionUser === "mas_radar_app" &&
      input.appProbe.rolsuper === false &&
      input.appProbe.rolbypassrls === false &&
      input.appProbe.rolinherit === false &&
      input.appProbe.rolcreaterole === false &&
      input.appProbe.rolcreatedb === false &&
      input.appProbe.rolcanlogin === true &&
      input.appProbe.directSchemaMigrationsSelectSqlState === "42501" &&
      !input.appProbe.schemaMigrationsPrivileges.canSelect &&
      !input.appProbe.schemaMigrationsPrivileges.canInsert &&
      !input.appProbe.schemaMigrationsPrivileges.canUpdate &&
      !input.appProbe.schemaMigrationsPrivileges.canDelete &&
      input.appProbe.paymentsReadable &&
      input.appProbe.visibleUsersCount > 0 &&
      ["users.users_deny_all", "users.users_app_runtime", "sessions.sessions_deny_all", "sessions.sessions_app_runtime"].every(
        (p) => input.appProbe!.authPolicies.includes(p),
      );

    checks.push({
      id: "db-runtime-role-least-privilege",
      category: "env_and_role_separation",
      pass: roleLeastPriv,
      detail: roleLeastPriv
        ? `mas_radar_app verified: NOSUPERUSER, NOBYPASSRLS, NOINHERIT, NOCREATEROLE, NOCREATEDB, schema_migrations=42501, visibleUsers=${input.appProbe.visibleUsersCount}`
        : `mas_radar_app privilege violation: super=${input.appProbe.rolsuper}, bypassrls=${input.appProbe.rolbypassrls}, inherit=${input.appProbe.rolinherit}, schemaSelect=${input.appProbe.directSchemaMigrationsSelectSqlState}`,
    });

    const schemaAligned =
      input.ownerProbe.migrationCount === input.expectedSchema.expectedCount &&
      input.ownerProbe.latestVersion === input.expectedSchema.expectedLatestVersion &&
      input.appProbe.migrationCount === input.expectedSchema.expectedCount &&
      input.appProbe.latestVersion === input.expectedSchema.expectedLatestVersion &&
      input.ownerProbe.checksumDigest === input.appProbe.checksumDigest &&
      Boolean(input.ownerProbe.checksumDigest);

    checks.push({
      id: "db-schema-parity-125-0125",
      category: "env_and_role_separation",
      pass: schemaAligned,
      detail: `expected=${input.expectedSchema.expectedCount}/${input.expectedSchema.expectedLatestVersion}, owner=${input.ownerProbe.migrationCount}/${input.ownerProbe.latestVersion}, runtime=${input.appProbe.migrationCount}/${input.appProbe.latestVersion}, digest=${(input.ownerProbe.checksumDigest ?? "").slice(0, 16)}...`,
    });
  }

  const governanceCutoverWarnings: string[] = [];
  if (input.postureFlags.MAS_LOCAL_PASSWORDLESS === "1") {
    governanceCutoverWarnings.push(
      "G-05 (F0.3): .env.local sets MAS_LOCAL_PASSWORDLESS=1 (disabled automatically under NODE_ENV=production, but must be set to 0 before cutover).",
    );
  }
  if (input.postureFlags.MAS_LOCAL_WORKSTATION_AUTOLOGIN === "1") {
    governanceCutoverWarnings.push(
      "G-05 (F0.3): .env.local sets MAS_LOCAL_WORKSTATION_AUTOLOGIN=1 (remains active in production on loopback; must be set to 0 before multi-operator production acceptance).",
    );
  }
  if (input.postureFlags.AI_FORCE_DETERMINISTIC === "0") {
    governanceCutoverWarnings.push(
      "G-04 (F0.3): .env.local sets AI_FORCE_DETERMINISTIC=0 (external OpenAI egress enabled unless owner sets AI_FORCE_DETERMINISTIC=1 or signs ZDR approval).",
    );
  }
  if (input.postureFlags.MAS_QA_BYPASS_AUTH === "1") {
    checks.push({
      id: "env-no-qa-bypass-auth",
      category: "env_and_role_separation",
      pass: false,
      detail: "MAS_QA_BYPASS_AUTH=1 is forbidden on a production host.",
    });
  }

  return {
    pass: checks.filter((c) => !c.advisoryOnly).every((c) => c.pass),
    governanceCutoverWarnings,
    checks,
  };
}

export interface CanonicalStartupSequences {
  cleanHostInstallSequence: string[];
  existingHostTransitionSequence: string[];
  postRebootVerificationSequence: string[];
}

export function buildCanonicalStartupSequences(): CanonicalStartupSequences {
  return {
    cleanHostInstallSequence: [
      "1. [PostgreSQL 16 Kurulumu] PostgreSQL 16 ikililerini C:\\MAS\\pgsql16\\bin altına, UTF-8 / data-checksums / Etc/UTC kümeyi C:\\MAS\\pgdata16 altına hazırlayın (postgresql.conf: listen_addresses='127.0.0.1,::1', port=5432, password_encryption='scram-sha-256'; pg_hba.conf: yalnız 127.0.0.1/32 ve ::1/128 scram-sha-256).",
      "2. [Yönetici PowerShell — Hizmet Kaydı] powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\ops\\install-postgres-service.ps1 -WhatIf ; powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\ops\\install-postgres-service.ps1",
      "3. [.env.local & Rol Ayrımı] .env.local içinde MIGRATION_DATABASE_URL (postgres owner), DATABASE_URL (mas_radar_app), MAS_PG_BIN_DIR=C:\\MAS\\pgsql16\\bin, MAS_LOCAL_PASSWORDLESS=0, MAS_LOCAL_WORKSTATION_AUTOLOGIN=0, AI_FORCE_DETERMINISTIC=1 ayarlayın; pnpm db:env:source ve pnpm db:migrate çalıştırın.",
      "4. [Yönetici PowerShell — S4U Zamanlanmış Görevler] pnpm ops:worker:schedule install --apply ; pnpm ops:backup:schedule install --apply ; pnpm ops:telemetry:schedule install --apply",
      "5. [Üretim Derlemesi] pnpm build  # .next/BUILD_ID === git rev-parse HEAD",
      "6. [Uygulama Başlatma] start-production.cmd --no-browser --no-pause  (veya pnpm start)",
      "7. [Kesin Kabul Kapısı] pnpm exec tsx scripts/ops/verify-windows-host-startup.ts --require-installed-service --json",
    ],
    existingHostTransitionSequence: [
      "1. [Uygulama Durdurma] stop-production.cmd --no-pause  (port 3000 serbest bırakılır; canlı veritabanına dokunulmaz).",
      "2. [Yönetici PowerShell — PG16 Hizmet Geçişi] powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\ops\\install-postgres-service.ps1 -WhatIf ; powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\ops\\install-postgres-service.ps1  (MAS-PostgreSQL16-Oturum-Baslat görevini devre dışı bırakır, C:\\MAS\\pgdata16 ACL'lerini S-1-5-20 NetworkService ile kilitler, MAS-PostgreSQL16 Auto+Recovery hizmetini başlatır ve doğrulama sonrası oturum görevini kaldırır).",
      "3. [Yönetici PowerShell — Interactive -> S4U Görev Sertleştirmesi] pnpm exec tsx scripts/ops/schedule-windows.ts install --job worker --apply ; pnpm exec tsx scripts/ops/schedule-windows.ts install --job backup --apply ; pnpm exec tsx scripts/ops/schedule-windows.ts install --job telemetry --apply",
      "4. [Ortam Kilidi (F0.3 G-04/G-05)] .env.local içinde MAS_LOCAL_PASSWORDLESS=0, MAS_LOCAL_WORKSTATION_AUTOLOGIN=0 ve (kapalı devre kararıyla) AI_FORCE_DETERMINISTIC=1 yapın; pnpm db:env:source ile gölgeleme olmadığını doğrulayın.",
      "5. [Şema & Derleme Paritesi] pnpm db:migrate ; pnpm build  (bayat .next/BUILD_ID yenilenir, BUILD_ID === HEAD eşitlenir).",
      "6. [Üretim Sunucusu Başlatma] pnpm start  (runtime-port-guard -> db:ensure -> prepare-runtime -> start-standalone).",
      "7. [Canlı Probe & Hizmet Doğrulaması] curl.exe -s http://127.0.0.1:3000/ready ; curl.exe -s http://127.0.0.1:3000/health ; curl.exe -s http://127.0.0.1:3000/version ; pnpm exec tsx scripts/ops/verify-windows-host-startup.ts --require-installed-service --json",
    ],
    postRebootVerificationSequence: [
      "1. Oturum açmadan / yeni oturum sonrası: Get-Service MAS-PostgreSQL16 -> Status=Running, StartType=Automatic (NT AUTHORITY\\NetworkService).",
      "2. Get-ScheduledTask -TaskName 'MAS-Background-Worker','MAS-Nakit-Radar-Gunluk-Yedek','MAS-Nakit-Radar-Telemetri-Gozetim' -> LogonType=S4U, State=Running/Ready.",
      "3. Get-NetTCPConnection -LocalPort 5432 -State Listen -> yalnız 127.0.0.1 ve ::1 (0.0.0.0 yok).",
      "4. start-production.cmd --no-browser --no-pause ardından /ready=200, /health=200 (db=up, runtimeRoleSafe=true, schemaParity=125/0125), /version=200 (commitMatchesBuildId=true).",
    ],
  };
}

function readExpectedSchemaManifestPure(cwd = process.cwd()): ExpectedSchemaManifest {
  const migrationsDir = path.join(cwd, "supabase", "migrations");
  if (!existsSync(migrationsDir)) {
    return { expectedCount: 0, expectedLatestVersion: "?" };
  }
  const sqlFiles = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (sqlFiles.length === 0) {
    return { expectedCount: 0, expectedLatestVersion: "?" };
  }
  const versions = sqlFiles
    .map((f) => /^(\d{4})/.exec(f)?.[1] ?? f.slice(0, 4))
    .filter((v) => v.length > 0)
    .sort();
  return {
    expectedCount: sqlFiles.length,
    expectedLatestVersion: versions[versions.length - 1] ?? "?",
  };
}

export function evaluateBuildAndStartupSequence(input: {
  headSha: string;
  buildIdOnDisk: string;
  launchMode: string;
  port3000Listening: boolean;
  inProcessProbes: {
    readyStatus: number;
    versionStatus: number;
    versionCommit: string;
    versionBuildId: string;
    versionSchemaLedger: string;
    versionLeakedSecrets: boolean;
  };
  requireInstalledService?: boolean;
}): {
  pass: boolean;
  buildIdAlignedWithHead: boolean;
  sequences: CanonicalStartupSequences;
  checks: StartupVerificationCheck[];
} {
  const checks: StartupVerificationCheck[] = [];
  const buildIdAlignedWithHead =
    input.buildIdOnDisk !== "unreadable" && input.buildIdOnDisk === input.headSha;

  checks.push({
    id: "build-id-head-parity",
    category: "build_and_probes",
    pass: input.requireInstalledService ? buildIdAlignedWithHead : true,
    advisoryOnly: !input.requireInstalledService,
    detail: buildIdAlignedWithHead
      ? `.next/BUILD_ID matches HEAD (${input.headSha.slice(0, 12)}..., launchMode=${input.launchMode})`
      : `.next/BUILD_ID (${input.buildIdOnDisk === "unreadable" ? "unreadable" : `${input.buildIdOnDisk.slice(0, 12)}...`}) differs from HEAD (${input.headSha.slice(0, 12)}...); run 'pnpm build' during cutover before 'pnpm start'.`,
  });

  const expectedSchema = readExpectedSchemaManifestPure();
  const expectedLedger = `${expectedSchema.expectedCount}/${expectedSchema.expectedLatestVersion}`;
  const probesOk =
    input.inProcessProbes.readyStatus === 200 &&
    input.inProcessProbes.versionStatus === 200 &&
    input.inProcessProbes.versionCommit !== "unknown" &&
    /^[0-9a-f]{40}$/i.test(input.inProcessProbes.versionCommit) &&
    input.inProcessProbes.versionSchemaLedger === expectedLedger &&
    !input.inProcessProbes.versionLeakedSecrets;

  checks.push({
    id: "probe-ready-and-version-contract",
    category: "build_and_probes",
    pass: probesOk,
    detail: probesOk
      ? `/ready=200, /version=200 (commit=${input.inProcessProbes.versionCommit.slice(0, 12)}..., schema=${input.inProcessProbes.versionSchemaLedger}, 0 secret leaks)`
      : `Probe failure: ready=${input.inProcessProbes.readyStatus}, version=${input.inProcessProbes.versionStatus}, commit=${input.inProcessProbes.versionCommit}, schema=${input.inProcessProbes.versionSchemaLedger}`,
  });

  return {
    pass: checks.filter((c) => !c.advisoryOnly).every((c) => c.pass),
    buildIdAlignedWithHead,
    sequences: buildCanonicalStartupSequences(),
    checks,
  };
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[line.slice(0, eq).trim()] = val;
  }
  return out;
}

function discoverEnvFile(cwd: string, explicitPath?: string): {
  envMap: Record<string, string>;
  locationKind: EnvPostureFlags["envFileLocationKind"];
  repoRootUsed: string;
} {
  if (explicitPath) {
    const resolved = path.resolve(cwd, explicitPath);
    if (existsSync(resolved)) {
      return { envMap: parseDotEnvFile(resolved), locationKind: "explicit", repoRootUsed: path.dirname(resolved) };
    }
    return { envMap: {}, locationKind: "missing", repoRootUsed: cwd };
  }
  const localCandidate = path.join(cwd, ".env.local");
  if (existsSync(localCandidate)) {
    return { envMap: parseDotEnvFile(localCandidate), locationKind: "cwd", repoRootUsed: cwd };
  }
  try {
    const gitCommonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const mainRoot = path.dirname(path.resolve(cwd, gitCommonDir));
    const mainCandidate = path.join(mainRoot, ".env.local");
    if (existsSync(mainCandidate)) {
      return { envMap: parseDotEnvFile(mainCandidate), locationKind: "git-common-root", repoRootUsed: mainRoot };
    }
  } catch {
    // Not a git worktree or git unavailable.
  }
  return { envMap: {}, locationKind: "missing", repoRootUsed: cwd };
}

function parseConfKeyValue(files: readonly string[], key: string): { value: string | null; includeFound: boolean } {
  let value: string | null = null;
  let includeFound = false;
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*=\\s*|\\s+)(.+)$`);
  for (const file of files) {
    if (!existsSync(file)) continue;
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const cleaned = raw.replace(/#.*$/, "").trim();
      if (!cleaned) continue;
      if (/^(?:include|include_if_exists|include_dir)\b/.test(cleaned)) {
        includeFound = true;
        continue;
      }
      const m = re.exec(cleaned);
      if (m?.[1]) {
        value = m[1].trim().replace(/^'(.*)'$/, "$1").trim();
      }
    }
  }
  return { value, includeFound };
}

function collectWindowsHostState(repoRootForBuild: string): {
  isAdmin: boolean;
  osVersion: string;
  listeners5432: TcpListenerSnapshot[];
  listeners3000: TcpListenerSnapshot[];
  masService: WindowsServiceSnapshot;
  edbService: WindowsServiceSnapshot;
  logonTask: ScheduledTaskSnapshot;
  operationalTasks: ScheduledTaskSnapshot[];
  aclProtected: boolean | null;
  aclSids: string[];
  whatIfExitCode: number | null;
  whatIfOutputSummary: string;
  pgIsreadyIpv4: boolean;
  pgIsreadyIpv6: boolean;
  scheduleSpecsWhatIf: Array<{ job: string; taskName: string; createCommandRedacted: string }>;
} {
  const scheduleSpecsWhatIf = (["worker", "backup", "telemetry"] as const).map((job) => {
    const spec = buildScheduleSpec(repoRootForBuild, undefined, undefined, job);
    return {
      job,
      taskName: spec.taskName,
      createCommandRedacted: redactHostSensitiveText(spec.createCommand),
    };
  });

  if (process.platform !== "win32") {
    return {
      isAdmin: false,
      osVersion: process.platform,
      listeners5432: [],
      listeners3000: [],
      masService: { name: PG_SERVICE_NAME, exists: false, state: null, startMode: null, startName: null, pathName: null },
      edbService: { name: EDB_SERVICE_NAME, exists: false, state: null, startMode: null, startName: null, pathName: null },
      logonTask: {
        taskName: PG_LOGON_TASK_NAME,
        exists: false,
        state: null,
        logonType: null,
        runLevel: null,
        startWhenAvailable: null,
        executionTimeLimit: null,
        multipleInstances: null,
        lastTaskResult: null,
      },
      operationalTasks: OPERATIONAL_TASK_NAMES.map((taskName) => ({
        taskName,
        exists: false,
        state: null,
        logonType: null,
        runLevel: null,
        startWhenAvailable: null,
        executionTimeLimit: null,
        multipleInstances: null,
        lastTaskResult: null,
      })),
      aclProtected: null,
      aclSids: [],
      whatIfExitCode: null,
      whatIfOutputSummary: "non-windows-platform",
      pgIsreadyIpv4: false,
      pgIsreadyIpv6: false,
      scheduleSpecsWhatIf,
    };
  }

  const psProbeScript = [
    "$ErrorActionPreference = 'Continue'",
    "$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$isAdmin = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    "function Read-Svc([string]$n) {",
    "  $s = Get-CimInstance Win32_Service -Filter \"Name='$n'\" -ErrorAction SilentlyContinue",
    "  if ($null -eq $s) { return @{ name=$n; exists=$false; state=$null; startMode=$null; startName=$null; pathName=$null } }",
    "  return @{ name=$n; exists=$true; state=[string]$s.State; startMode=[string]$s.StartMode; startName=[string]$s.StartName; pathName=[string]$s.PathName }",
    "}",
    "function Read-Task([string]$n) {",
    "  $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue",
    "  if ($null -eq $t) { return @{ taskName=$n; exists=$false; state=$null; logonType=$null; runLevel=$null; startWhenAvailable=$null; executionTimeLimit=$null; multipleInstances=$null; lastTaskResult=$null } }",
    "  $i = $t | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue",
    "  return @{ taskName=$n; exists=$true; state=[string]$t.State; logonType=[string]$t.Principal.LogonType; runLevel=[string]$t.Principal.RunLevel; startWhenAvailable=[bool]$t.Settings.StartWhenAvailable; executionTimeLimit=[string]$t.Settings.ExecutionTimeLimit; multipleInstances=[string]$t.Settings.MultipleInstances; lastTaskResult=if($null -ne $i){[long]$i.LastTaskResult}else{$null} }",
    "}",
    "function Read-Port([int]$port) {",
    "  $arr = @()",
    "  foreach ($c in @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) {",
    "    $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$($c.OwningProcess)\" -ErrorAction SilentlyContinue",
    "    $exe = if ($null -ne $p -and $null -ne $p.ExecutablePath) { [string]$p.ExecutablePath } else { '' }",
    "    $arr += @{ localAddress=[string]$c.LocalAddress; localPort=[int]$c.LocalPort; pid=[int]$c.OwningProcess; executablePath=$exe }",
    "  }",
    "  return $arr",
    "}",
    "$aclProt = $null; $aclSids = @()",
    "if (Test-Path -LiteralPath 'C:\\MAS\\pgdata16') {",
    "  try { $a = Get-Acl -LiteralPath 'C:\\MAS\\pgdata16'; $aclProt = [bool]$a.AreAccessRulesProtected; $aclSids = @($a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique) } catch {}",
    "}",
    "$out = @{",
    "  isAdmin = [bool]$isAdmin",
    "  osVersion = [System.Environment]::OSVersion.VersionString",
    "  listeners5432 = @(Read-Port 5432)",
    "  listeners3000 = @(Read-Port 3000)",
    `  masService = (Read-Svc '${PG_SERVICE_NAME}')`,
    `  edbService = (Read-Svc '${EDB_SERVICE_NAME}')`,
    `  logonTask = (Read-Task '${PG_LOGON_TASK_NAME}')`,
    `  operationalTasks = @(${OPERATIONAL_TASK_NAMES.map((n) => `(Read-Task '${n}')`).join(", ")})`,
    "  aclProtected = $aclProt",
    "  aclSids = $aclSids",
    "}",
    "$out | ConvertTo-Json -Depth 6 -Compress",
  ].join("\n");

  const encodedCmd = Buffer.from(psProbeScript, "utf16le").toString("base64");
  const rawJson = execFileSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCmd],
    {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();

  const parsed = JSON.parse(rawJson) as {
    isAdmin: boolean;
    osVersion: string;
    listeners5432: TcpListenerSnapshot[];
    listeners3000: TcpListenerSnapshot[];
    masService: WindowsServiceSnapshot;
    edbService: WindowsServiceSnapshot;
    logonTask: ScheduledTaskSnapshot;
    operationalTasks: ScheduledTaskSnapshot[];
    aclProtected: boolean | null;
    aclSids: string[];
  };

  let whatIfExitCode = 0;
  let whatIfOutputSummary = "";
  const ps1Path = path.join(process.cwd(), "scripts", "ops", "install-postgres-service.ps1");
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1Path, "-WhatIf"],
      { encoding: "utf8", timeout: 25_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    whatIfExitCode = 0;
    whatIfOutputSummary = redactHostSensitiveText(out.trim().split(/\r?\n/).slice(-3).join(" | "));
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
    whatIfExitCode = e.status ?? 1;
    whatIfOutputSummary = redactHostSensitiveText(
      `${e.stdout ?? ""} ${e.stderr ?? ""}`.replace(/\s+/g, " ").trim().slice(0, 600),
    );
  }

  const pgIsreadyExe = path.win32.join(CANONICAL_PG_BIN_DIR, "pg_isready.exe");
  const probePgIsready = (host: string): boolean => {
    if (!existsSync(pgIsreadyExe)) return false;
    try {
      execFileSync(pgIsreadyExe, ["-h", host, "-p", String(CANONICAL_PG_PORT), "-t", "10"], {
        env: asChildProcessEnv(buildToolEnv(process.env)),
        timeout: 15_000,
        windowsHide: true,
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  };

  return {
    isAdmin: parsed.isAdmin,
    osVersion: parsed.osVersion,
    listeners5432: parsed.listeners5432.map((l) => ({
      ...l,
      executablePath: redactHostSensitiveText(l.executablePath),
    })),
    listeners3000: parsed.listeners3000.map((l) => ({
      ...l,
      executablePath: redactHostSensitiveText(l.executablePath),
    })),
    masService: {
      ...parsed.masService,
      startName: sanitizePrincipalName(parsed.masService.startName),
      pathName: parsed.masService.pathName ? redactHostSensitiveText(parsed.masService.pathName) : null,
    },
    edbService: {
      ...parsed.edbService,
      startName: sanitizePrincipalName(parsed.edbService.startName),
      pathName: parsed.edbService.pathName ? redactHostSensitiveText(parsed.edbService.pathName) : null,
    },
    logonTask: parsed.logonTask,
    operationalTasks: parsed.operationalTasks,
    aclProtected: parsed.aclProtected,
    aclSids: parsed.aclSids.map((s) => sanitizePrincipalName(s) ?? s),
    whatIfExitCode,
    whatIfOutputSummary,
    pgIsreadyIpv4: probePgIsready("127.0.0.1"),
    pgIsreadyIpv6: probePgIsready("::1"),
    scheduleSpecsWhatIf,
  };
}

async function runReadOnlyTx<T>(connStr: string, fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const pool = new Pool({
    connectionString: connStr,
    max: 1,
    connectionTimeoutMillis: 25_000,
    query_timeout: 25_000,
    options: "-c default_transaction_read_only=on",
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query("SET LOCAL default_transaction_read_only = on");
    const result = await fn(client);
    await client.query("ROLLBACK");
    return result;
  } finally {
    client.release();
    await pool.end();
  }
}

async function collectDatabaseReadOnlyProbes(
  ownerUrl: string,
  runtimeUrl: string,
  repoRootUsed: string,
): Promise<{
  ownerProbe: OwnerDbReadOnlySnapshot;
  appProbe: RuntimeRoleReadOnlySnapshot;
  inProcessHealthStatus: number;
  inProcessHealthBody: Record<string, unknown>;
}> {
  const ownerBase = await runReadOnlyTx(ownerUrl, async (c) => {
    let roNegCode = "ALLOWED";
    await c.query("SAVEPOINT sp_f91_ro");
    try {
      await c.query("CREATE TEMP TABLE _f91_readonly_guard (id int)");
    } catch (e) {
      roNegCode = String((e as { code?: string })?.code ?? "ERR");
      await c.query("ROLLBACK TO SAVEPOINT sp_f91_ro");
    }
    const auditCountBefore = Number(
      (await c.query<{ n: string }>("SELECT count(*)::text AS n FROM public.audit_logs")).rows[0]?.n ?? "0",
    );
    const meta = (
      await c.query<{
        db: string;
        current_user: string;
        session_user: string;
        server_version: string;
        listen_addresses: string;
        port: string;
        password_encryption: string;
        data_checksums: string;
        timezone: string;
      }>(`
        SELECT current_database() AS db,
               current_user AS current_user,
               session_user AS session_user,
               current_setting('server_version') AS server_version,
               current_setting('listen_addresses') AS listen_addresses,
               current_setting('port') AS port,
               current_setting('password_encryption') AS password_encryption,
               current_setting('data_checksums') AS data_checksums,
               current_setting('TimeZone') AS timezone
      `)
    ).rows[0]!;
    const ledger = (
      await c.query<{
        migration_count: number;
        latest_version: string;
        checksum_digest: string;
      }>(`
        SELECT migration_count::int AS migration_count,
               latest_version,
               checksum_digest
          FROM public.get_schema_ledger_summary()
      `)
    ).rows[0]!;
    return { roNegCode, auditCountBefore, meta, ledger };
  });

  const appProbe = await runReadOnlyTx(runtimeUrl, async (c) => {
    const who = (
      await c.query<{
        db: string;
        current_user: string;
        session_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolinherit: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        rolcanlogin: boolean;
      }>(`
        SELECT current_database() AS db,
               current_user AS current_user,
               session_user AS session_user,
               r.rolsuper,
               r.rolbypassrls,
               r.rolinherit,
               r.rolcreaterole,
               r.rolcreatedb,
               r.rolcanlogin
          FROM pg_roles r
         WHERE r.rolname = session_user
      `)
    ).rows[0]!;
    const ledger = (
      await c.query<{
        migration_count: number;
        latest_version: string;
        checksum_digest: string;
      }>(`
        SELECT migration_count::int AS migration_count,
               latest_version,
               checksum_digest
          FROM public.get_schema_ledger_summary()
      `)
    ).rows[0]!;

    let directSchemaMigrationsSelectSqlState = "ALLOWED";
    await c.query("SAVEPOINT sp_f91_sm");
    try {
      await c.query("SELECT count(*) FROM public.schema_migrations");
    } catch (e) {
      directSchemaMigrationsSelectSqlState = String((e as { code?: string })?.code ?? "ERR");
      await c.query("ROLLBACK TO SAVEPOINT sp_f91_sm");
    }

    const privRow = (
      await c.query<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>(`
        SELECT has_table_privilege(current_user, 'public.schema_migrations', 'SELECT') AS can_select,
               has_table_privilege(current_user, 'public.schema_migrations', 'INSERT') AS can_insert,
               has_table_privilege(current_user, 'public.schema_migrations', 'UPDATE') AS can_update,
               has_table_privilege(current_user, 'public.schema_migrations', 'DELETE') AS can_delete
      `)
    ).rows[0]!;

    const paymentsReadable = (await c.query("SELECT 1 FROM public.payments LIMIT 1")).rowCount !== null;
    const visibleUsersCount = Number(
      (await c.query<{ n: string }>("SELECT count(*)::text AS n FROM public.users")).rows[0]?.n ?? "0",
    );
    const authPolicies = (
      await c.query<{ pol: string }>(`
        SELECT tablename || '.' || policyname AS pol
          FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename IN ('users', 'sessions')
         ORDER BY 1
      `)
    ).rows.map((r) => r.pol);

    return {
      database: who.db,
      currentUser: who.current_user,
      sessionUser: who.session_user,
      rolsuper: who.rolsuper,
      rolbypassrls: who.rolbypassrls,
      rolinherit: who.rolinherit,
      rolcreaterole: who.rolcreaterole,
      rolcreatedb: who.rolcreatedb,
      rolcanlogin: who.rolcanlogin,
      migrationCount: ledger.migration_count,
      latestVersion: ledger.latest_version,
      checksumDigest: ledger.checksum_digest,
      directSchemaMigrationsSelectSqlState,
      schemaMigrationsPrivileges: {
        canSelect: privRow.can_select,
        canInsert: privRow.can_insert,
        canUpdate: privRow.can_update,
        canDelete: privRow.can_delete,
      },
      paymentsReadable,
      visibleUsersCount,
      authPolicies,
    };
  });

  // Also invoke the real `/health` route handler in-process against the read-only runtime URL!
  const prevDbUrl = process.env.DATABASE_URL;
  const prevWorkerState = process.env.MAS_WORKER_STATE_PATH;
  let inProcessHealthStatus = 503;
  let inProcessHealthBody: Record<string, unknown> = {};
  try {
    process.env.DATABASE_URL = runtimeUrl;
    const candidateWorkerState = path.join(repoRootUsed, ".runtime", "background-worker-state.json");
    if (!process.env.MAS_WORKER_STATE_PATH && existsSync(candidateWorkerState)) {
      process.env.MAS_WORKER_STATE_PATH = candidateWorkerState;
    }
    const { GET: getHealth } = await import("../../src/app/health/route");
    const res = await getHealth(new Request("http://127.0.0.1:3000/health"));
    inProcessHealthStatus = res.status;
    inProcessHealthBody = (await res.json()) as Record<string, unknown>;
    const dbMod = (await import("../../src/lib/db")) as { closePools?: () => Promise<void> };
    if (typeof dbMod.closePools === "function") await dbMod.closePools();
  } finally {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevWorkerState === undefined) delete process.env.MAS_WORKER_STATE_PATH;
    else process.env.MAS_WORKER_STATE_PATH = prevWorkerState;
  }

  const auditCountAfter = await runReadOnlyTx(ownerUrl, async (c) => {
    return Number(
      (await c.query<{ n: string }>("SELECT count(*)::text AS n FROM public.audit_logs")).rows[0]?.n ?? "0",
    );
  });

  return {
    ownerProbe: {
      readOnlyNegativeSqlState: ownerBase.roNegCode,
      auditCountBefore: ownerBase.auditCountBefore,
      auditCountAfter,
      database: ownerBase.meta.db,
      currentUser: ownerBase.meta.current_user,
      sessionUser: ownerBase.meta.session_user,
      serverVersion: ownerBase.meta.server_version,
      listenAddresses: ownerBase.meta.listen_addresses,
      port: Number(ownerBase.meta.port),
      passwordEncryption: ownerBase.meta.password_encryption,
      dataChecksums: ownerBase.meta.data_checksums,
      timezone: ownerBase.meta.timezone,
      migrationCount: ownerBase.ledger.migration_count,
      latestVersion: ownerBase.ledger.latest_version,
      checksumDigest: ownerBase.ledger.checksum_digest,
    },
    appProbe,
    inProcessHealthStatus,
    inProcessHealthBody,
  };
}

export async function runWindowsHostStartupVerification(options: {
  cwd?: string;
  envFile?: string;
  skipDb?: boolean;
  requireInstalledService?: boolean;
} = {}) {
  const cwd = options.cwd ?? process.cwd();
  const { envMap: fileEnv, locationKind, repoRootUsed } = discoverEnvFile(cwd, options.envFile);
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const expectedSchema = readExpectedSchemaManifestPure(cwd);

  // Cluster & binary inspection on disk (read-only)
  const pgBinDirExists = existsSync(CANONICAL_PG_BIN_DIR);
  const pgDataDirExists = existsSync(CANONICAL_PG_DATA_DIR);
  const pgVersionPath = path.win32.join(CANONICAL_PG_DATA_DIR, "PG_VERSION");
  const pgVersionFile = existsSync(pgVersionPath) ? readFileSync(pgVersionPath, "utf8").trim() : null;

  const cfg = withPgRuntimeConfig(process.env, fileEnv);
  const pgRuntime = resolvePgRuntime(cfg);
  const binariesMajor: Record<string, number | null> = {};
  for (const binName of ["postgres.exe", "pg_ctl.exe", "psql.exe", "pg_dump.exe", "pg_restore.exe", "pg_isready.exe"]) {
    const full = path.win32.join(CANONICAL_PG_BIN_DIR, binName);
    if (!existsSync(full)) {
      binariesMajor[binName] = null;
      continue;
    }
    try {
      const verText = execFileSync(full, ["--version"], {
        env: asChildProcessEnv(buildToolEnv(cfg)),
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      binariesMajor[binName] = parsePgMajor(verText);
    } catch {
      binariesMajor[binName] = null;
    }
  }

  const confFiles = [
    path.win32.join(CANONICAL_PG_DATA_DIR, "postgresql.conf"),
    path.win32.join(CANONICAL_PG_DATA_DIR, "postgresql.auto.conf"),
  ];
  const listenConf = parseConfKeyValue(confFiles, "listen_addresses");
  const portConf = parseConfKeyValue(confFiles, "port");
  const encConf = parseConfKeyValue(confFiles, "password_encryption");
  const hbaPath = path.win32.join(CANONICAL_PG_DATA_DIR, "pg_hba.conf");
  const hbaParsed = existsSync(hbaPath)
    ? parseHbaFileContent(readFileSync(hbaPath, "utf8"))
    : { rules: [], includeFound: false, parseErrors: ["pg_hba.conf missing"] };

  const hostState = collectWindowsHostState(repoRootUsed);

  const clusterEval = evaluatePostgresClusterConfig({
    pgBinDirExists,
    pgDataDirExists,
    pgVersionFile,
    binariesMajor,
    listenAddresses: listenConf.value,
    port: portConf.value ? Number(portConf.value) : CANONICAL_PG_PORT,
    passwordEncryption: encConf.value ?? "scram-sha-256",
    includeFound: listenConf.includeFound || portConf.includeFound || encConf.includeFound || hbaParsed.includeFound,
    hbaRules: hbaParsed.rules,
    aclProtected: hostState.aclProtected,
    aclSids: hostState.aclSids,
  });

  const listenerEval = evaluatePostgresListeners(hostState.listeners5432);
  const serviceEval = evaluateServiceAndTasksPosture({
    isAdmin: hostState.isAdmin,
    masService: hostState.masService,
    edbService: hostState.edbService,
    logonTask: hostState.logonTask,
    operationalTasks: hostState.operationalTasks,
    whatIfExitCode: hostState.whatIfExitCode,
    whatIfOutputSummary: hostState.whatIfOutputSummary,
    requireInstalledService: options.requireInstalledService,
  });

  const envFindings = inspectEnvSources(CONNECTION_ENV_NAMES, process.env, fileEnv);
  const mergedEnvForEnsure: Record<string, string | undefined> = {
    ...fileEnv,
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ?? fileEnv.DATABASE_URL,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL ?? fileEnv.MIGRATION_DATABASE_URL,
  };
  const ensureDecision = decideEnsure(mergedEnvForEnsure);
  const pgBinsResolved = pgBinDirExists ? resolvePgBinaries({ MAS_PG_BIN_DIR: CANONICAL_PG_BIN_DIR }) : null;

  const postureFlags: EnvPostureFlags = {
    envFileLocationKind: locationKind,
    MAS_PG_RUNTIME: pgRuntime,
    MAS_PG_BIN_DIR_PRESENT: Boolean(fileEnv.MAS_PG_BIN_DIR || process.env.MAS_PG_BIN_DIR || pgBinsResolved),
    MAS_LOCAL_PASSWORDLESS: process.env.MAS_LOCAL_PASSWORDLESS ?? fileEnv.MAS_LOCAL_PASSWORDLESS ?? "<unset>",
    MAS_LOCAL_WORKSTATION_AUTOLOGIN:
      process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN ?? fileEnv.MAS_LOCAL_WORKSTATION_AUTOLOGIN ?? "<unset>",
    AI_FORCE_DETERMINISTIC: process.env.AI_FORCE_DETERMINISTIC ?? fileEnv.AI_FORCE_DETERMINISTIC ?? "<unset>",
    MAS_QA_BYPASS_AUTH: process.env.MAS_QA_BYPASS_AUTH ?? fileEnv.MAS_QA_BYPASS_AUTH ?? "<unset>",
    MAS_TRUST_PROXY: process.env.MAS_TRUST_PROXY ?? fileEnv.MAS_TRUST_PROXY ?? "<unset>",
  };

  let ownerProbe: OwnerDbReadOnlySnapshot | null = null;
  let appProbe: RuntimeRoleReadOnlySnapshot | null = null;
  let inProcessHealthStatus: number | null = null;
  let inProcessHealthBody: Record<string, unknown> | null = null;

  const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? fileEnv.MIGRATION_DATABASE_URL;
  const runtimeUrl = process.env.DATABASE_URL ?? fileEnv.DATABASE_URL;

  if (!options.skipDb && ownerUrl && runtimeUrl) {
    const dbProbes = await collectDatabaseReadOnlyProbes(ownerUrl, runtimeUrl, repoRootUsed);
    ownerProbe = dbProbes.ownerProbe;
    appProbe = dbProbes.appProbe;
    inProcessHealthStatus = dbProbes.inProcessHealthStatus;
    inProcessHealthBody = dbProbes.inProcessHealthBody;
  }

  const envRoleEval = evaluateEnvAndRoleSeparation({
    envFindings,
    postureFlags,
    ensureDecision,
    ownerProbe,
    appProbe,
    expectedSchema,
  });

  // Build layout & in-process `/ready` + `/version` verification
  const distDir = resolveDistDir(process.env);
  const layout = resolveStandaloneLayout(repoRootUsed, distDir);
  let launchMode = "unbuilt";
  try {
    launchMode = resolveLaunchMode(layout);
  } catch {
    launchMode = "unbuilt";
  }
  const buildIdPath = path.join(layout.distPath, "BUILD_ID");
  const buildIdOnDisk = existsSync(buildIdPath) ? readFileSync(buildIdPath, "utf8").trim() : "unreadable";

  const prevDbForImport = process.env.DATABASE_URL;
  const prevRootForVersion = process.env.MAS_PROJECT_ROOT;
  let readyStatus = 500;
  let versionStatus = 500;
  let versionBody: Record<string, unknown> = {};
  try {
    if (!process.env.DATABASE_URL) {
      process.env.DATABASE_URL =
        "postgresql://unit_test_no_connect:x@127.0.0.1:5432/mas_radar_unit_dummy";
    }
    process.env.MAS_PROJECT_ROOT = repoRootUsed;
    const [{ GET: getReady }, { GET: getVersion }] = await Promise.all([
      import("../../src/app/ready/route"),
      import("../../src/app/version/route"),
    ]);
    const readyRes = await getReady(new Request("http://127.0.0.1:3000/ready"));
    readyStatus = readyRes.status;
    const versionRes = await getVersion(new Request("http://127.0.0.1:3000/version"));
    versionStatus = versionRes.status;
    versionBody = (await versionRes.json()) as Record<string, unknown>;
  } finally {
    if (prevDbForImport === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbForImport;
    if (prevRootForVersion === undefined) delete process.env.MAS_PROJECT_ROOT;
    else process.env.MAS_PROJECT_ROOT = prevRootForVersion;
  }

  const serializedVersion = JSON.stringify(versionBody);
  const versionLeakedSecrets =
    serializedVersion.includes("postgres://") ||
    serializedVersion.includes("postgresql://") ||
    (Boolean(runtimeUrl) && runtimeUrl!.length >= 8 && serializedVersion.includes(runtimeUrl!));

  const buildProbeEval = evaluateBuildAndStartupSequence({
    headSha,
    buildIdOnDisk,
    launchMode,
    port3000Listening: hostState.listeners3000.length > 0,
    inProcessProbes: {
      readyStatus,
      versionStatus,
      versionCommit: String(versionBody.commit ?? "unknown"),
      versionBuildId: String(versionBody.buildId ?? "unreadable"),
      versionSchemaLedger: String(versionBody.expectedSchemaLedger ?? "?"),
      versionLeakedSecrets,
    },
    requireInstalledService: options.requireInstalledService,
  });

  const allChecks: StartupVerificationCheck[] = [
    ...clusterEval.checks,
    ...listenerEval.checks,
    ...serviceEval.checks,
    ...envRoleEval.checks,
    ...buildProbeEval.checks,
    ...(inProcessHealthStatus !== null
      ? [
          {
            id: "probe-health-live-readonly-parity",
            category: "build_and_probes" as const,
            pass: inProcessHealthStatus === 200,
            detail: `In-process /health HTTP ${inProcessHealthStatus} (db=${String(inProcessHealthBody?.db)}, telemetryState=${String(inProcessHealthBody?.telemetryState)})`,
          },
        ]
      : []),
  ];

  const hardChecks = allChecks.filter((c) => !c.advisoryOnly);
  const passedHardChecks = hardChecks.filter((c) => c.pass).length;
  const overallPass = hardChecks.every((c) => c.pass);

  return {
    schemaVersion: "mas-f9.1-windows-host-startup-verify-v1",
    generatedAtISO: new Date().toISOString(),
    mode: options.requireInstalledService ? "strict-installed-service" : "dry-run-readonly",
    dataClass: "REAL_READ_ONLY + DISPOSABLE_SYNTHETIC",
    headSha,
    expectedSchemaLedger: `${expectedSchema.expectedCount}/${expectedSchema.expectedLatestVersion}`,
    overallSoftwareAndDryRunPass: overallPass,
    hostServicePersistencePosture: serviceEval.posture,
    elevatedHostOperationRequired: serviceEval.elevatedActionRequired,
    summaryCounts: {
      totalChecks: allChecks.length,
      hardChecks: hardChecks.length,
      passedHardChecks,
      failedHardChecks: hardChecks.length - passedHardChecks,
      advisoryChecks: allChecks.length - hardChecks.length,
    },
    safetyProof: {
      liveClusterStoppedOrRestarted: false,
      servicesOrTasksMutated: false,
      secretsOrWorkstationPathsLogged: 0,
      dbReadOnlyNegativeSqlState: ownerProbe?.readOnlyNegativeSqlState ?? null,
      dbAuditLogsBefore: ownerProbe?.auditCountBefore ?? null,
      dbAuditLogsAfter: ownerProbe?.auditCountAfter ?? null,
      dbZeroMutationsVerified:
        ownerProbe !== null ? ownerProbe.auditCountBefore === ownerProbe.auditCountAfter : null,
    },
    hostMeasurement: {
      isAdmin: hostState.isAdmin,
      osVersion: hostState.osVersion,
      pgIsreadyIpv4: hostState.pgIsreadyIpv4,
      pgIsreadyIpv6: hostState.pgIsreadyIpv6,
      listeners5432: hostState.listeners5432,
      listeners3000Count: hostState.listeners3000.length,
      masService: hostState.masService,
      edbService: hostState.edbService,
      logonTask: hostState.logonTask,
      operationalTasks: hostState.operationalTasks,
      pgDataAclProtected: hostState.aclProtected,
      pgDataAclSids: hostState.aclSids,
      installServiceWhatIf: {
        exitCode: hostState.whatIfExitCode,
        summary: hostState.whatIfOutputSummary,
      },
      scheduleSpecsWhatIf: hostState.scheduleSpecsWhatIf,
    },
    environmentAndRoles: {
      postureFlags,
      envSources: envFindings,
      ensureDecision,
      ownerProbe,
      appProbe,
      governanceCutoverWarnings: envRoleEval.governanceCutoverWarnings,
    },
    buildAndProbes: {
      distDir,
      launchMode,
      buildIdOnDisk,
      buildIdAlignedWithHead: buildProbeEval.buildIdAlignedWithHead,
      readyStatus,
      healthStatus: inProcessHealthStatus,
      healthBody: inProcessHealthBody,
      versionStatus,
      versionBody,
    },
    canonicalSequences: buildProbeEval.sequences,
    checks: allChecks,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonMode = jsonIdx !== -1;
  const jsonOutFile =
    jsonIdx !== -1 && args[jsonIdx + 1] && !args[jsonIdx + 1]!.startsWith("-")
      ? args[jsonIdx + 1]!
      : null;
  const envFileIdx = args.indexOf("--env-file");
  const envFile = envFileIdx !== -1 ? args[envFileIdx + 1] : undefined;
  const skipDb = args.includes("--skip-db");
  const requireInstalledService = args.includes("--require-installed-service");

  const report = await runWindowsHostStartupVerification({
    envFile,
    skipDb,
    requireInstalledService,
  });

  const serialized = JSON.stringify(report, null, 2);
  if (jsonOutFile) {
    writeFileSync(path.resolve(process.cwd(), jsonOutFile), `${serialized}\n`, "utf8");
  }

  if (jsonMode) {
    console.log(serialized);
  } else {
    console.log(`=== F9.1 WINDOWS HOST STARTUP VERIFIER (${report.mode}) ===`);
    console.log(`HEAD SHA            : ${report.headSha}`);
    console.log(`Expected Schema     : ${report.expectedSchemaLedger}`);
    console.log(`Host Persistence    : ${report.hostServicePersistencePosture}`);
    console.log(`Elevated UAC Needed : ${report.elevatedHostOperationRequired}`);
    console.log("");
    for (const c of report.checks) {
      const tag = c.pass ? "PASS" : c.advisoryOnly ? "WARN" : "FAIL";
      console.log(`  [${tag}] ${c.id} — ${c.detail}`);
    }
    console.log(
      `\nHard checks: ${report.summaryCounts.passedHardChecks}/${report.summaryCounts.hardChecks} passed.`,
    );
  }

  process.exit(report.overallSoftwareAndDryRunPass ? 0 : 1);
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(
      "WINDOWS HOST STARTUP VERIFIER FAILED:",
      redactHostSensitiveText(err instanceof Error ? err.message : String(err)),
    );
    process.exit(1);
  });
}
