import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL ||=
    "postgresql://unit_test_no_connect:x@127.0.0.1:5432/mas_radar_unit_dummy";
});

const mockProbePoolRef = vi.hoisted(() => ({
  current: null as Pick<Pool, "query"> | null,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getRawPool: vi.fn(() => mockProbePoolRef.current),
    getPool: vi.fn(() => mockProbePoolRef.current),
  };
});

import { readExpectedSchemaManifest } from "@/lib/db/schema-parity";
import { GET as getHealth } from "@/app/health/route";
import { GET as getReady } from "@/app/ready/route";
import { GET as getVersion } from "@/app/version/route";
import { resetVersionGitHeadCacheForTests } from "@/lib/ops/version-provenance";
import {
  CANONICAL_PG_BIN_DIR,
  CANONICAL_PG_DATA_DIR,
  PG_LOGON_TASK_NAME,
  PG_SERVICE_NAME,
  buildCanonicalStartupSequences,
  evaluateBuildAndStartupSequence,
  evaluateEnvAndRoleSeparation,
  evaluatePostgresClusterConfig,
  evaluatePostgresListeners,
  evaluateServiceAndTasksPosture,
  parseHbaFileContent,
  redactHostSensitiveText,
  runWindowsHostStartupVerification,
  sanitizePrincipalName,
} from "../../scripts/ops/verify-windows-host-startup";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  mockProbePoolRef.current = null;
  delete process.env.MAS_WORKER_STATE_PATH;
  delete process.env.MAS_NEXT_DIST_DIR;
  delete process.env.MAS_PROJECT_ROOT;
  delete process.env.APP_COMMIT_SHA;
  delete process.env.APP_BUILD_TIME;
  resetVersionGitHeadCacheForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("F9.1 — /ready, /health, /version Probe Parity & Fail-Closed Security", () => {
  it("/ready is pure process liveness (HTTP 200, no-store, correlation header) even during complete DB outage", async () => {
    mockProbePoolRef.current = {
      query: (async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      }) as Pool["query"],
    };

    const resWithHeader = await getReady(
      new Request("http://127.0.0.1:3000/ready", {
        headers: { "x-request-id": "f91-ready-corr-01" },
      }),
    );
    expect(resWithHeader.status).toBe(200);
    expect(resWithHeader.headers.get("x-request-id")).toBe("f91-ready-corr-01");
    expect(resWithHeader.headers.get("cache-control")).toBe("no-store");
    const body1 = await resWithHeader.json();
    expect(body1.status).toBe("ready");
    expect(body1.app).toBe("up");
    expect("db" in body1).toBe(false);

    const resZeroArg = await getReady();
    expect(resZeroArg.status).toBe(200);
    expect(resZeroArg.headers.get("x-request-id")).toBeTruthy();
  });

  it("/health returns 200 on 126/0126 parity + NOSUPERUSER/NOBYPASSRLS/NOINHERIT, and fails closed (503) on DB down, schema drift, or INHERIT/superuser regression without leaking secrets", async () => {
    const dir = makeTempDir("mas-f91-health-");
    const statePath = path.join(dir, "background-worker-state.json");
    process.env.MAS_WORKER_STATE_PATH = statePath;

    const manifest = readExpectedSchemaManifest();
    expect(manifest.expectedCount).toBe(126);
    expect(manifest.expectedLatestVersion).toBe("0126");

    const nowISO = new Date().toISOString();
    writeFileSync(
      statePath,
      JSON.stringify({
        lastHourlySlot: "2026-11-28T10",
        lastDailyDate: "2026-11-28",
        updatedAt: nowISO,
        lastHeartbeatAt: nowISO,
        lastBatchStatus: "ok",
      }),
      "utf8",
    );

    // 1. Healthy: mas_radar_app with rolsuper=false, rolbypassrls=false, rolinherit=false + 125/0125
    mockProbePoolRef.current = {
      query: (async (sql: string) => {
        if (sql.includes("from pg_roles")) {
          expect(sql.toLowerCase()).toContain("r.rolinherit");
          return {
            rows: [
              {
                current_user: "mas_radar_app",
                session_user: "mas_radar_app",
                rolsuper: false,
                rolbypassrls: false,
                rolinherit: false,
              },
            ],
            rowCount: 1,
          };
        }
        return {
          rows: [
            {
              migration_count: 126,
              latest_version: "0126",
              checksum_digest: "fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620",
              last_applied_at: nowISO,
            },
          ],
          rowCount: 1,
        };
      }) as Pool["query"],
    };

    const okRes = await getHealth(
      new Request("http://127.0.0.1:3000/health", {
        headers: { "x-request-id": "f91-health-corr-01" },
      }),
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-request-id")).toBe("f91-health-corr-01");
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const okJson = await okRes.json();
    expect(okJson.status).toBe("ok");
    expect(okJson.telemetryState).toBe("OK");
    expect(okJson.checks.runtimeRoleSafe).toBe(true);
    expect(okJson.checks.schemaParity).toEqual({
      aligned: true,
      expectedCount: 126,
      expectedLatestVersion: "0126",
      actualCount: 126,
      actualLatestVersion: "0126",
    });

    // 2. NOINHERIT regression: mas_radar_app accidentally altered to INHERIT (rolinherit = true) -> MUST return 503 DEGRADED!
    mockProbePoolRef.current = {
      query: (async (sql: string) => {
        if (sql.includes("from pg_roles")) {
          return {
            rows: [
              {
                current_user: "mas_radar_app",
                session_user: "mas_radar_app",
                rolsuper: false,
                rolbypassrls: false,
                rolinherit: true,
              },
            ],
            rowCount: 1,
          };
        }
        return {
          rows: [
            {
              migration_count: 126,
              latest_version: "0126",
              checksum_digest: "4cedbb2454b00c0a",
              last_applied_at: nowISO,
            },
          ],
          rowCount: 1,
        };
      }) as Pool["query"],
    };

    const inheritRes = await getHealth();
    expect(inheritRes.status).toBe(503);
    const inheritJson = await inheritRes.json();
    expect(inheritJson.status).toBe("degraded");
    expect(inheritJson.telemetryState).toBe("DEGRADED");
    expect(inheritJson.checks.runtimeRoleSafe).toBe(false);

    // 3. Schema mismatch (124/0124 vs 125/0125) -> 503 DEGRADED
    mockProbePoolRef.current = {
      query: (async (sql: string) => {
        if (sql.includes("from pg_roles")) {
          return {
            rows: [
              {
                current_user: "mas_radar_app",
                session_user: "mas_radar_app",
                rolsuper: false,
                rolbypassrls: false,
                rolinherit: false,
              },
            ],
            rowCount: 1,
          };
        }
        return {
          rows: [
            {
              migration_count: 124,
              latest_version: "0124",
              checksum_digest: "lagging-digest",
              last_applied_at: nowISO,
            },
          ],
          rowCount: 1,
        };
      }) as Pool["query"],
    };

    const driftRes = await getHealth();
    expect(driftRes.status).toBe(503);
    const driftJson = await driftRes.json();
    expect(driftJson.checks.schemaParity.aligned).toBe(false);
    expect(driftJson.checks.schemaParity.actualLatestVersion).toBe("0124");

    // 4. DB unreachable with embedded credentials -> 503 UNKNOWN, 0 secret leakage
    const synPass = ["NeverLeak", "ThisDbSecret_2026!"].join("");
    mockProbePoolRef.current = {
      query: (async () => {
        throw new Error(`connect ECONNREFUSED 127.0.0.1:5432 user=mas_radar_app password=${synPass}`);
      }) as Pool["query"],
    };

    const downRes = await getHealth();
    expect(downRes.status).toBe(503);
    const downJson = await downRes.json();
    expect(downJson.db).toBe("down");
    expect(downJson.telemetryState).toBe("UNKNOWN");
    const serialized = JSON.stringify(downJson);
    expect(serialized).not.toContain(synPass);
    expect(serialized).not.toContain("ECONNREFUSED");
    expect(serialized).not.toContain("mas_radar_app");
  });

  it(
    "/version never returns commit='unknown', enforces buildId === commit parity check, resolves MAS_PROJECT_ROOT + MAS_NEXT_DIST_DIR, and leaks zero secrets",
    async () => {
      const fakeRoot = makeTempDir("mas-f91-version-");
      const customDist = ".next-f91-verify";
      const targetSha = "f667d2397490212e6813b209bd474f3954807e51";
      mkdirSync(path.join(fakeRoot, customDist), { recursive: true });
      writeFileSync(path.join(fakeRoot, customDist, "BUILD_ID"), `${targetSha}\n`, "utf8");

      process.env.MAS_PROJECT_ROOT = fakeRoot;
      process.env.MAS_NEXT_DIST_DIR = ` ${customDist} `;
      process.env.APP_COMMIT_SHA = targetSha;
      process.env.APP_BUILD_TIME = "2026-11-28T07:45:00.000Z";
      const synApiKey = ["sk-proj-", "DummyUnitProbeKey_0123456789abcdef0123456789"].join("");
      const prevOpenAi = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = synApiKey;

      try {
        // 1. Aligned build: commit === buildId
        const alignedRes = await getVersion(
          new Request("http://127.0.0.1:3000/version", {
            headers: { "x-request-id": "f91-version-corr-01" },
          }),
        );
        expect(alignedRes.status).toBe(200);
        expect(alignedRes.headers.get("x-request-id")).toBe("f91-version-corr-01");
        expect(alignedRes.headers.get("cache-control")).toBe("no-store");

        const alignedBody = await alignedRes.json();
        expect(alignedBody.commit).toBe(targetSha);
        expect(alignedBody.commit).not.toBe("unknown");
        expect(alignedBody.buildId).toBe(targetSha);
        expect(alignedBody.buildId).toBe(alignedBody.commit);
        expect(alignedBody.commitMatchesBuildId).toBe(true);
        expect(alignedBody.provenance).toBe("BUILD_EMBEDDED");
        expect(alignedBody.expectedSchemaLedger).toBe("126/0126");

        const rawJson = JSON.stringify(alignedBody);
        expect(rawJson).not.toContain(synApiKey);
        expect(rawJson).not.toContain("postgres://");
        expect(rawJson).not.toContain("postgresql://");
        expect(rawJson).not.toContain(fakeRoot);

        // 2. Stale build on disk: BUILD_ID differs from APP_COMMIT_SHA -> commitMatchesBuildId = false
        writeFileSync(
          path.join(fakeRoot, customDist, "BUILD_ID"),
          "ae9414871aadf4ef56d185388ebfad13e84591c3\n",
          "utf8",
        );
        const staleRes = await getVersion();
        const staleBody = await staleRes.json();
        expect(staleBody.commit).toBe(targetSha);
        expect(staleBody.buildId).toBe("ae9414871aadf4ef56d185388ebfad13e84591c3");
        expect(staleBody.commitMatchesBuildId).toBe(false);

        // 3. Even when APP_COMMIT_SHA env is unset, fallback resolves real 40-hex commit (never "unknown")
        delete process.env.APP_COMMIT_SHA;
        delete process.env.MAS_PROJECT_ROOT;
        process.env.MAS_NEXT_DIST_DIR = ".next-nonexistent-f91";
        resetVersionGitHeadCacheForTests();
        const fallbackRes = await getVersion();
        const fallbackBody = await fallbackRes.json();
        expect(fallbackBody.commit).toMatch(/^[0-9a-f]{40}$/);
        expect(fallbackBody.commit).not.toBe("unknown");
        expect(fallbackBody.buildId).toBe("unreadable");
        expect(fallbackBody.commitMatchesBuildId).toBe(false);
      } finally {
        if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevOpenAi;
      }
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});

describe("F9.1 — Windows Host Startup Verifier Evaluators & Negative Security Controls", () => {
  it("redacts workstation home paths, DB URIs, and local user SIDs while preserving C:\\MAS and NetworkService", () => {
    const sample =
      "Task runs C:\\Users\\ExampleOperator\\Mas Saas\\scripts\\ops\\mas-daily-backup.cmd with postgres://mas_radar_app:dummy-not-a-secret@127.0.0.1:5432/mas_radar_dev and C:\\MAS\\pgsql16\\bin\\postgres.exe";
    const redacted = redactHostSensitiveText(sample);
    expect(redacted).not.toContain("ExampleOperator");
    expect(redacted).not.toContain("dummy-not-a-secret");
    expect(redacted).toContain("<USER_HOME>\\Mas Saas\\scripts\\ops\\mas-daily-backup.cmd");
    expect(redacted).toContain("C:\\MAS\\pgsql16\\bin\\postgres.exe");

    expect(sanitizePrincipalName("NT AUTHORITY\\NetworkService")).toBe("NT AUTHORITY\\NetworkService");
    expect(sanitizePrincipalName("S-1-5-20")).toBe("S-1-5-20");
    expect(sanitizePrincipalName("S-1-5-21-111111111-222222222-333333333-1001")).toBe("<OWNER_USER_SID>");
    expect(sanitizePrincipalName("DESKTOP-CFO\\OperatorName")).toBe("<WORKSTATION_USER>");
  });

  it("enforces strict loopback-only port 5432 listeners and rejects 0.0.0.0, ::, LAN IPs, or foreign executables", () => {
    const pgExe = `${CANONICAL_PG_BIN_DIR}\\postgres.exe`;

    const valid = evaluatePostgresListeners([
      { localAddress: "127.0.0.1", localPort: 5432, pid: 11168, executablePath: pgExe },
      { localAddress: "::1", localPort: 5432, pid: 11168, executablePath: pgExe },
    ]);
    expect(valid.pass).toBe(true);
    expect(valid.loopbackOnly).toBe(true);
    expect(valid.ipv4Listening).toBe(true);
    expect(valid.ipv6Listening).toBe(true);

    const wildcardV4 = evaluatePostgresListeners([
      { localAddress: "0.0.0.0", localPort: 5432, pid: 11168, executablePath: pgExe },
    ]);
    expect(wildcardV4.pass).toBe(false);
    expect(wildcardV4.nonLoopbackAddresses).toEqual(["0.0.0.0"]);

    const wildcardV6 = evaluatePostgresListeners([
      { localAddress: "::", localPort: 5432, pid: 11168, executablePath: pgExe },
    ]);
    expect(wildcardV6.pass).toBe(false);
    expect(wildcardV6.nonLoopbackAddresses).toEqual(["::"]);

    const foreignProc = evaluatePostgresListeners([
      { localAddress: "127.0.0.1", localPort: 5432, pid: 999, executablePath: "C:\\Other\\postgres.exe" },
      { localAddress: "::1", localPort: 5432, pid: 999, executablePath: "C:\\Other\\postgres.exe" },
    ]);
    expect(foreignProc.pass).toBe(false);
    expect(foreignProc.foreignProcesses).toHaveLength(2);
  });

  it("validates PostgreSQL 16 cluster config and pg_hba.conf scram-sha-256 loopback rules, rejecting trust/md5 or external CIDRs", () => {
    const goodHba = parseHbaFileContent(
      [
        "# comment",
        "local   all   all                 scram-sha-256",
        "host    all   all   127.0.0.1/32  scram-sha-256",
        "host    all   all   ::1/128       scram-sha-256",
      ].join("\n"),
    );
    expect(goodHba.includeFound).toBe(false);
    expect(goodHba.parseErrors).toEqual([]);

    const okCluster = evaluatePostgresClusterConfig({
      pgBinDirExists: true,
      pgDataDirExists: true,
      pgVersionFile: "16",
      binariesMajor: {
        "postgres.exe": 16,
        "pg_ctl.exe": 16,
        "psql.exe": 16,
        "pg_dump.exe": 16,
        "pg_restore.exe": 16,
        "pg_isready.exe": 16,
      },
      listenAddresses: "127.0.0.1,::1",
      port: 5432,
      passwordEncryption: "scram-sha-256",
      includeFound: false,
      hbaRules: goodHba.rules,
      aclProtected: true,
      aclSids: ["S-1-5-18", "S-1-5-20", "S-1-5-32-544"],
    });
    expect(okCluster.pass).toBe(true);
    expect(okCluster.aclHardenedForNetworkService).toBe(true);

    const badHba = parseHbaFileContent("host all all 0.0.0.0/0 trust\n");
    const badCluster = evaluatePostgresClusterConfig({
      pgBinDirExists: true,
      pgDataDirExists: true,
      pgVersionFile: "16",
      binariesMajor: {
        "postgres.exe": 16,
        "pg_ctl.exe": 16,
        "psql.exe": 16,
        "pg_dump.exe": 16,
        "pg_restore.exe": 16,
        "pg_isready.exe": 16,
      },
      listenAddresses: "*",
      port: 5432,
      passwordEncryption: "scram-sha-256",
      includeFound: false,
      hbaRules: badHba.rules,
      aclProtected: false,
      aclSids: [],
    });
    expect(badCluster.pass).toBe(false);
  });

  it("classifies Windows service vs fallback logon task posture accurately in dry-run vs strict cutover modes", () => {
    const opsInteractive = [
      "MAS-Background-Worker",
      "MAS-Nakit-Radar-Gunluk-Yedek",
      "MAS-Nakit-Radar-Telemetri-Gozetim",
    ].map((taskName) => ({
      taskName,
      exists: true,
      state: "Ready",
      logonType: "Interactive",
      runLevel: "Limited",
      startWhenAvailable: true,
      executionTimeLimit: taskName === "MAS-Background-Worker" ? "PT0S" : "PT2H",
      multipleInstances: "IgnoreNew",
      lastTaskResult: 0,
    }));

    // 1. Pre-cutover host: logon fallback active + non-admin -WhatIf ScriptRequiresElevation
    const pending = evaluateServiceAndTasksPosture({
      isAdmin: false,
      masService: { name: PG_SERVICE_NAME, exists: false, state: null, startMode: null, startName: null, pathName: null },
      edbService: { name: "postgresql-x64-16", exists: false, state: null, startMode: null, startName: null, pathName: null },
      logonTask: {
        taskName: PG_LOGON_TASK_NAME,
        exists: true,
        state: "Ready",
        logonType: "Interactive",
        runLevel: "Limited",
        startWhenAvailable: true,
        executionTimeLimit: "PT5M",
        multipleInstances: "IgnoreNew",
        lastTaskResult: 0,
      },
      operationalTasks: opsInteractive,
      whatIfExitCode: 1,
      whatIfOutputSummary: "FullyQualifiedErrorId : ScriptRequiresElevation",
      requireInstalledService: false,
    });
    expect(pending.posture).toBe("PENDING_ELEVATED_HOST_REGISTRATION");
    expect(pending.elevatedActionRequired).toBe(true);
    expect(pending.pass).toBe(true);

    // Same state MUST fail if --require-installed-service is asserted after cutover!
    const strictPending = evaluateServiceAndTasksPosture({
      isAdmin: true,
      masService: { name: PG_SERVICE_NAME, exists: false, state: null, startMode: null, startName: null, pathName: null },
      edbService: { name: "postgresql-x64-16", exists: false, state: null, startMode: null, startName: null, pathName: null },
      logonTask: {
        taskName: PG_LOGON_TASK_NAME,
        exists: true,
        state: "Ready",
        logonType: "Interactive",
        runLevel: "Limited",
        startWhenAvailable: true,
        executionTimeLimit: "PT5M",
        multipleInstances: "IgnoreNew",
        lastTaskResult: 0,
      },
      operationalTasks: opsInteractive,
      whatIfExitCode: 0,
      whatIfOutputSummary: "PROVA bitti",
      requireInstalledService: true,
    });
    expect(strictPending.pass).toBe(false);

    // 2. Post-cutover host: MAS-PostgreSQL16 Running + NetworkService + Auto + S4U tasks + logon task removed
    const active = evaluateServiceAndTasksPosture({
      isAdmin: true,
      masService: {
        name: PG_SERVICE_NAME,
        exists: true,
        state: "Running",
        startMode: "Auto",
        startName: "NT AUTHORITY\\NetworkService",
        pathName: `"${CANONICAL_PG_BIN_DIR}\\pg_ctl.exe" runservice -N "${PG_SERVICE_NAME}" -D "${CANONICAL_PG_DATA_DIR}"`,
      },
      edbService: { name: "postgresql-x64-16", exists: false, state: null, startMode: null, startName: null, pathName: null },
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
      operationalTasks: opsInteractive.map((t) => ({ ...t, logonType: "S4U" })),
      whatIfExitCode: 0,
      whatIfOutputSummary: "PROVA bitti",
      requireInstalledService: true,
    });
    expect(active.posture).toBe("SERVICE_ACTIVE");
    expect(active.elevatedActionRequired).toBe(false);
    expect(active.pass).toBe(true);
  });

  it("verifies owner vs mas_radar_app role separation, catches env shadowing and privilege regressions, and emits canonical sequences", () => {
    const okEval = evaluateEnvAndRoleSeparation({
      envFindings: [
        { name: "MIGRATION_DATABASE_URL", source: "env-local-only", shadowed: false, fileTarget: "postgres@mas_radar_dev" },
        { name: "DATABASE_URL", source: "env-local-only", shadowed: false, fileTarget: "mas_radar_app@mas_radar_dev" },
      ],
      postureFlags: {
        envFileLocationKind: "git-common-root",
        MAS_PG_RUNTIME: "native",
        MAS_PG_BIN_DIR_PRESENT: true,
        MAS_LOCAL_PASSWORDLESS: "1",
        MAS_LOCAL_WORKSTATION_AUTOLOGIN: "1",
        AI_FORCE_DETERMINISTIC: "0",
        MAS_QA_BYPASS_AUTH: "<unset>",
        MAS_TRUST_PROXY: "<unset>",
      },
      ensureDecision: { action: "probe-native", host: "127.0.0.1", port: 5432, warnLocalhost: false },
      ownerProbe: {
        readOnlyNegativeSqlState: "25006",
        auditCountBefore: 983,
        auditCountAfter: 983,
        database: "mas_radar_dev",
        currentUser: "postgres",
        sessionUser: "postgres",
        serverVersion: "16.14",
        listenAddresses: "127.0.0.1,::1",
        port: 5432,
        passwordEncryption: "scram-sha-256",
        dataChecksums: "on",
        timezone: "Etc/UTC",
        migrationCount: 126,
        latestVersion: "0126",
        checksumDigest: "4cedbb2454b00c0a9235537fae513fded2f6662a75d52f7dcdfcd98ba1eb8fdd",
      },
      appProbe: {
        database: "mas_radar_dev",
        currentUser: "mas_radar_app",
        sessionUser: "mas_radar_app",
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolcanlogin: true,
        migrationCount: 126,
        latestVersion: "0126",
        checksumDigest: "4cedbb2454b00c0a9235537fae513fded2f6662a75d52f7dcdfcd98ba1eb8fdd",
        directSchemaMigrationsSelectSqlState: "42501",
        schemaMigrationsPrivileges: {
          canSelect: false,
          canInsert: false,
          canUpdate: false,
          canDelete: false,
        },
        paymentsReadable: true,
        visibleUsersCount: 13,
        authPolicies: [
          "sessions.sessions_app_runtime",
          "sessions.sessions_deny_all",
          "users.users_app_runtime",
          "users.users_deny_all",
        ],
      },
      expectedSchema: { expectedCount: 126, expectedLatestVersion: "0126" },
    });

    expect(okEval.pass).toBe(true);
    expect(okEval.governanceCutoverWarnings).toHaveLength(3);

    // Negative control: shell env shadows .env.local & DATABASE_URL uses postgres superuser
    const shadowedBad = evaluateEnvAndRoleSeparation({
      envFindings: [
        { name: "MIGRATION_DATABASE_URL", source: "env-local-only", shadowed: false, fileTarget: "postgres@mas_radar_dev" },
        {
          name: "DATABASE_URL",
          source: "shell-shadows-env-local",
          shadowed: true,
          shellTarget: "postgres@mas_radar_dev",
          fileTarget: "mas_radar_app@mas_radar_dev",
        },
      ],
      postureFlags: {
        envFileLocationKind: "cwd",
        MAS_PG_RUNTIME: "native",
        MAS_PG_BIN_DIR_PRESENT: true,
        MAS_LOCAL_PASSWORDLESS: "0",
        MAS_LOCAL_WORKSTATION_AUTOLOGIN: "0",
        AI_FORCE_DETERMINISTIC: "1",
        MAS_QA_BYPASS_AUTH: "1",
        MAS_TRUST_PROXY: "<unset>",
      },
      ensureDecision: { action: "probe-native", host: "127.0.0.1", port: 5432, warnLocalhost: false },
      ownerProbe: null,
      appProbe: null,
      expectedSchema: { expectedCount: 126, expectedLatestVersion: "0126" },
    });
    expect(shadowedBad.pass).toBe(false);

    // Build & canonical sequences
    const seqs = buildCanonicalStartupSequences();
    expect(seqs.cleanHostInstallSequence.length).toBeGreaterThanOrEqual(7);
    expect(seqs.existingHostTransitionSequence.some((s) => s.includes("install-postgres-service.ps1"))).toBe(true);
    expect(seqs.existingHostTransitionSequence.some((s) => s.includes("schedule-windows.ts install --job worker --apply"))).toBe(true);

    const staleBuildEval = evaluateBuildAndStartupSequence({
      headSha: "f667d2397490212e6813b209bd474f3954807e51",
      buildIdOnDisk: "ae9414871aadf4ef56d185388ebfad13e84591c3",
      launchMode: "minimal-in-place",
      port3000Listening: false,
      inProcessProbes: {
        readyStatus: 200,
        versionStatus: 200,
        versionCommit: "f667d2397490212e6813b209bd474f3954807e51",
        versionBuildId: "ae9414871aadf4ef56d185388ebfad13e84591c3",
        versionSchemaLedger: "126/0126",
        versionLeakedSecrets: false,
      },
      requireInstalledService: true,
    });
    expect(staleBuildEval.buildIdAlignedWithHead).toBe(false);
    expect(staleBuildEval.pass).toBe(false);
  });

  it(
    "executes runWindowsHostStartupVerification(skipDb: true) end-to-end with zero secret or workstation-path leakage",
    async () => {
      const fakeEnvDir = makeTempDir("mas-f91-dryrun-");
      const fakeEnvPath = path.join(fakeEnvDir, ".env.local");
      const synOwnerPw = ["SyntheticOwner", "Pass_901!"].join("");
      const synAppPw = ["SyntheticApp", "Pass_902!"].join("");
      writeFileSync(
        fakeEnvPath,
        [
          `MIGRATION_DATABASE_URL=postgres://postgres:${synOwnerPw}@127.0.0.1:5432/mas_radar_dev`,
          `DATABASE_URL=postgresql://mas_radar_app:${synAppPw}@127.0.0.1:5432/mas_radar_dev`,
          "MAS_PG_BIN_DIR=C:\\MAS\\pgsql16\\bin",
          "MAS_LOCAL_PASSWORDLESS=0",
          "MAS_LOCAL_WORKSTATION_AUTOLOGIN=0",
          "AI_FORCE_DETERMINISTIC=1",
        ].join("\n"),
        "utf8",
      );

      const savedDbUrl = process.env.DATABASE_URL;
      const savedMigUrl = process.env.MIGRATION_DATABASE_URL;
      delete process.env.DATABASE_URL;
      delete process.env.MIGRATION_DATABASE_URL;

      try {
        const report = await runWindowsHostStartupVerification({
          envFile: fakeEnvPath,
          skipDb: true,
        });
        expect(report.schemaVersion).toBe("mas-f9.1-windows-host-startup-verify-v1");
        expect(report.expectedSchemaLedger).toBe("126/0126");
        expect(report.safetyProof.liveClusterStoppedOrRestarted).toBe(false);
        expect(report.safetyProof.servicesOrTasksMutated).toBe(false);

        const json = JSON.stringify(report);
        expect(json).not.toContain(synOwnerPw);
        expect(json).not.toContain(synAppPw);
        expect(json).not.toContain("postgres://");
        expect(json).not.toContain("postgresql://");
        expect(json).not.toMatch(/[A-Za-z]:\\\\Users\\\\/i);
      } finally {
        if (savedDbUrl !== undefined) process.env.DATABASE_URL = savedDbUrl;
        if (savedMigUrl !== undefined) process.env.MIGRATION_DATABASE_URL = savedMigUrl;
      }
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});
