import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, checksumContent, validateFileSet } from "../../scripts/db/migration-lib";

const ROOT = process.cwd();

function readUtf8(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function listDocsOpsMarkdown(): string[] {
  return fs
    .readdirSync(path.join(ROOT, "docs", "ops"))
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => `docs/ops/${file}`);
}

describe("F9.4 canonical manifest, handbook/runbook parity & historical archive gates", () => {
  it("preserves F0.2 0125 manifest untouched and verifies deterministic 0126 manifest parity", () => {
    const f02Raw = readUtf8("docs/release-evidence/pr-2026-11-28/F0.2-migration-manifest-0125.txt");
    expect(f02Raw).toContain("# file-count: 125");
    expect(f02Raw).toContain(
      "# ledger-digest-sha256: e72837330855c2a463ae6b1079c7bafdcf3c90e6bcaeb0dd23ba3b7b76723e1b",
    );
    const f02Sha = createHash("sha256").update(f02Raw.replace(/\r\n/g, "\n"), "utf8").digest("hex");
    expect(f02Sha).toBe("d4f6ca1c9df6cc40e5a3d9242ab123b229392482a51f805e2c9e1b6891459d5f");

    const f94ManifestRel = "docs/release-evidence/pr-2026-11-28/F9.4-migration-manifest-0126.txt";
    const f94Raw = fs.readFileSync(path.join(ROOT, f94ManifestRel), "utf8");
    expect(f94Raw.includes("\r")).toBe(false);
    expect(f94Raw.endsWith("\n")).toBe(true);

    const lines = f94Raw.trimEnd().split("\n");
    const headerLines = lines.filter((line) => line.startsWith("#"));
    const entryLines = lines.filter((line) => !line.startsWith("#"));

    expect(headerLines).toContain("# file-count: 126");
    expect(headerLines).toContain(
      "# ledger-digest-sha256: fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620",
    );
    expect(entryLines).toHaveLength(126);

    const validation = validateFileSet(MIGRATIONS_DIR);
    expect(validation.ok).toBe(true);
    const diskFiles = [...validation.files].sort((a, b) =>
      a.version < b.version ? -1 : a.version > b.version ? 1 : 0,
    );
    expect(diskFiles).toHaveLength(126);
    expect(diskFiles[0]?.version).toBe("0001");
    expect(diskFiles[125]?.version).toBe("0126");

    const digestParts: string[] = [];
    const f02Parts: string[] = [];
    for (let i = 0; i < diskFiles.length; i++) {
      const mf = diskFiles[i]!;
      const diskHash = checksumContent(mf.content);
      const filename = path.basename(mf.path);
      expect(entryLines[i]).toBe(`${diskHash} *supabase/migrations/${filename}`);
      digestParts.push(`${mf.version}:${diskHash}`);
      f02Parts.push(`${mf.version}:${mf.name}:${diskHash}`);
    }

    const ledgerDigest = createHash("sha256").update(digestParts.join(","), "utf8").digest("hex");
    const f02FormatDigest = createHash("sha256").update(f02Parts.join("\n"), "utf8").digest("hex");
    const entriesOnlySha = createHash("sha256")
      .update(entryLines.join("\n") + "\n", "utf8")
      .digest("hex");
    const fullManifestSha = createHash("sha256")
      .update(fs.readFileSync(path.join(ROOT, f94ManifestRel)))
      .digest("hex");

    expect(ledgerDigest).toBe("fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620");
    expect(f02FormatDigest).toBe("b87b2453db374fbbebd28e271b989754f30a734aa4fb37a8b447f6c77430f299");
    expect(entriesOnlySha).toBe("da667200af7e74a01ec94c21420fd81957da31b1c6ce8fca23df0d8f54557a73");

    const gateJson = JSON.parse(
      readUtf8("docs/release-evidence/pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.json"),
    ) as {
      canonicalSchemaBaseline0126: {
        manifestFileSha256: string;
        manifestEntriesOnlySha256: string;
        getSchemaLedgerSummaryChecksumDigest: string;
      };
    };
    expect(fullManifestSha).toBe(gateJson.canonicalSchemaBaseline0126.manifestFileSha256);
    expect(entriesOnlySha).toBe(gateJson.canonicalSchemaBaseline0126.manifestEntriesOnlySha256);
    expect(ledgerDigest).toBe(
      gateJson.canonicalSchemaBaseline0126.getSchemaLedgerSummaryChecksumDigest,
    );
  });

  it("verifies every pnpm script and repo path across handbooks, README, schema and runbooks", () => {
    const pkg = JSON.parse(readUtf8("package.json")) as { scripts?: Record<string, string> };
    const scripts = new Set(Object.keys(pkg.scripts ?? {}));
    expect(scripts.has("ops:restore:drill-fast")).toBe(true);
    expect(scripts.has("backup:offdevice:verify")).toBe(true);

    const builtinPnpm = new Set([
      "exec",
      "install",
      "test",
      "build",
      "lint",
      "start",
      "dev",
      "run",
      "dlx",
      "remove",
      "audit",
    ]);

    const handbookDocs = [
      "README.md",
      "docs/database-schema.md",
      "docs/standard-import-v2.md",
      "docs/local-production-deploy.md",
      "docs/operations/financial-source-recovery-runbook.md",
      ...listDocsOpsMarkdown(),
    ];

    const missingScripts: string[] = [];
    const missingPaths: string[] = [];

    // Backtick inline commands or fenced code lines avoid false positives on Turkish prose ("pnpm bulunamadı").
    const inlineCmdRe = /`[^`]*?\bpnpm\s+([a-z0-9][a-z0-9:_-]*)/g;
    const bareCmdRe = /\bpnpm\s+([a-z0-9][a-z0-9:_-]*)/g;
    const pathRe =
      /\b((?:scripts|docs|tests|src\/lib)\/[A-Za-z0-9_.\-/]+\.(?:json|jsonl|tsx|ts|mjs|js|ps1|sh|sql|md|txt))/g;

    for (const rel of handbookDocs) {
      const lines = readUtf8(rel).split(/\r?\n/);
      let inCodeBlock = false;
      lines.forEach((line, idx) => {
        if (/^\s*```/.test(line)) {
          inCodeBlock = !inCodeBlock;
          return;
        }
        const ln = idx + 1;
        const scanner = inCodeBlock ? bareCmdRe : inlineCmdRe;
        scanner.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = scanner.exec(line)) !== null) {
          const cmd = m[1]!;
          if (!builtinPnpm.has(cmd) && !scripts.has(cmd)) {
            missingScripts.push(`${rel}:${ln} -> pnpm ${cmd}`);
          }
        }

        pathRe.lastIndex = 0;
        while ((m = pathRe.exec(line)) !== null) {
          const p = m[1]!;
          if (p.includes("*") || p.includes("<") || line.includes("yerine") || line.includes("eski ")) {
            continue;
          }
          if (!fs.existsSync(path.join(ROOT, p))) {
            missingPaths.push(`${rel}:${ln} -> ${p}`);
          }
        }
      });
    }

    // Check pnpm commands in implementation.md too
    const implLines = readUtf8("implementation.md").split(/\r?\n/);
    implLines.forEach((line, idx) => {
      inlineCmdRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = inlineCmdRe.exec(line)) !== null) {
        const cmd = m[1]!;
        if (!builtinPnpm.has(cmd) && !scripts.has(cmd)) {
          missingScripts.push(`implementation.md:${idx + 1} -> pnpm ${cmd}`);
        }
      }
    });

    expect(missingScripts).toEqual([]);
    expect(missingPaths).toEqual([]);
  });

  it("enforces closure of DOC-01..11, DOC-F91-01..02 and DOC-F93-01..10 across active handbooks", () => {
    const opsFiles = listDocsOpsMarkdown();
    const activeFiles = [
      "README.md",
      "docs/local-production-deploy.md",
      "docs/operations/financial-source-recovery-runbook.md",
      ...opsFiles,
    ];

    const legacyWorkstationPattern = new RegExp(
      `${["Trade", "Bilisim"].join(" ")}|${["Mas", "Saas"].join(" ")}(?!-)|${["Omer", "Aydinoglu"].join(" ")}`,
    );
    for (const rel of activeFiles) {
      const content = readUtf8(rel);
      expect(content, `${rel} still contains stale 113/0113`).not.toMatch(/113[/|]0113/);
      expect(content, `${rel} still contains stale 0115`).not.toMatch(/\b0115\b/);
      expect(content, `${rel} leaks personal workstation path`).not.toMatch(legacyWorkstationPattern);
    }

    // DOC-04: pnpm runners in docs/database-schema.md
    const dbSchema = readUtf8("docs/database-schema.md");
    expect(dbSchema).toContain("Migration 0126");
    expect(dbSchema).toContain("132` `public` tablo");
    expect(dbSchema).toContain("91` `public`");
    expect(dbSchema).toContain("`pnpm db:migrate`");
    expect(dbSchema).toContain("`pnpm db:migrate:verify`");
    expect(dbSchema).not.toMatch(/\bnpm run db:migrate/);

    // DOC-08 & DOC-09 in implementation.md
    const impl = readUtf8("implementation.md");
    expect(impl).toContain("`0098`..`0126`");
    expect(impl).toContain("Güncel Üretim Adayı Durumu (`0121..0126`");
    expect(impl).toContain("scripts/db/p24b-readonly-negative-control.sh");
    expect(impl).toContain("scripts/perf/route-slo.ts");
    expect(impl).toContain("src/lib/authz/route-access.test.ts");
    expect(impl).not.toContain("scripts/perf/harness.ts");
    expect(impl).not.toContain("tests/unit/route-access.test.ts");
    expect(impl).not.toContain("scripts/qa/p24b-readonly-1-2.sh");

    // DOC-F93-03: quote trimming on all Select-String .env.local lines in docs/ops/*.md
    for (const rel of opsFiles) {
      const lines = readUtf8(rel).split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (line.includes("Select-String") && line.includes(".env.local")) {
          const chunk = lines.slice(idx, idx + 3).join(" ");
          expect(chunk, `${rel}:${idx + 1} missing .Trim("'") quote stripping`).toContain(`.Trim("'")`);
        }
      });
    }

    // DOC-F93-04..10 targeted checks
    const startDoc = readUtf8("docs/ops/start.md");
    expect(startDoc).toContain("start-production.cmd --no-browser --no-pause");
    expect(startDoc).toContain("Yönetici (Elevated) PowerShell");
    expect(startDoc).toContain("S4U");
    expect(startDoc).toContain("126");
    expect(startDoc).toContain("0126");

    const stopDoc = readUtf8("docs/ops/stop.md");
    expect(stopDoc).toContain("stop-production.cmd --no-pause");
    expect(stopDoc).toContain("pnpm ops:telemetry:watch");

    const restoreDoc = readUtf8("docs/ops/restore.md");
    expect(restoreDoc).toContain("-documents.tar.gz");
    expect(restoreDoc).toContain("manifest.json");
    expect(restoreDoc).toContain("pnpm ops:restore:drill-fast");
    expect(restoreDoc).toContain("dropdb.exe");
    expect(restoreDoc).toContain("--force --if-exists");
    expect(restoreDoc).toContain("126|0126");

    const userCreationDoc = readUtf8("docs/ops/user-creation.md");
    expect(userCreationDoc).toContain("/change-password");
    expect(userCreationDoc).toContain("allow_single_operator_self_approval = false");
    expect(userCreationDoc).toContain("seed-admin.ts");

    const roleChangeDoc = readUtf8("docs/ops/role-change.md");
    expect(roleChangeDoc).toContain("allow_single_operator_self_approval");
    expect(roleChangeDoc).toContain("activeApproverCount");

    const pwRotationDoc = readUtf8("docs/ops/password-rotation.md");
    expect(pwRotationDoc).toContain("Disable-ScheduledTask");
    expect(pwRotationDoc).toContain("Enable-ScheduledTask");
    expect(pwRotationDoc).toContain("BACKUP_ENCRYPTION_KEY");
    expect(pwRotationDoc).toContain("SMS_API_");
    expect(pwRotationDoc).toContain("WHATSAPP_API_");

    const incidentDoc = readUtf8("docs/ops/incident.md");
    expect(incidentDoc).toContain("pnpm ops:telemetry:watch");
    expect(incidentDoc).toContain("public.ops_incidents");
    expect(incidentDoc).toContain("IncidentResolutionEvidence");
    expect(incidentDoc).toContain("delivery_uncertain");

    const telemetryDoc = readUtf8("docs/ops/telemetry-alerting.md");
    expect(telemetryDoc).toContain("disk_free_gb");
    expect(telemetryDoc).toContain("worker_heartbeat_age_min");
    expect(telemetryDoc).toContain("offdevice_backup_status");
    expect(telemetryDoc).toContain("outbox_delivery_uncertain");
    expect(telemetryDoc).toContain("[UNKNOWN][P0]");
    expect(telemetryDoc).toContain("exit 3");

    // DOC-11 runbook
    const finRunbook = readUtf8("docs/operations/financial-source-recovery-runbook.md");
    expect(finRunbook).toContain("126 / 0126");
    expect(finRunbook).toContain("pnpm ops:restore:drill-fast");
    expect(finRunbook).toContain("F9.4-operations-handbook-and-f9-gate.md");
  });

  it("marks legacy reports with Historical Archive banners and keeps Faz F9 Gate honest", () => {
    const archiveFiles = [
      "docs/remediation/final-status.md",
      "docs/remediation/README.md",
      "docs/release-evidence/README.md",
      "docs/release-evidence/2026-08-24-baseline.md",
      "docs/release-evidence/cutover-checklist.md",
      "docs/release-evidence/v5-readiness-board.md",
      "docs/real-db-cutover-runbook.md",
      ...fs
        .readdirSync(path.join(ROOT, "docs", "release-evidence", "final-production-readiness"), {
          withFileTypes: true,
        })
        .filter((e) => e.isFile() && e.name.endsWith(".md"))
        .map((e) => `docs/release-evidence/final-production-readiness/${e.name}`),
    ];

    for (const rel of archiveFiles) {
      const content = readUtf8(rel);
      expect(content, `${rel} missing TARİHSEL ARŞİV banner`).toContain(
        "TARİHSEL ARŞİV (Historical Archive",
      );
      expect(content, `${rel} missing pr-2026-11-28 pointer`).toContain("pr-2026-11-28");
    }

    // Legacy JSON & 0087 manifest remain intact
    const verdict = JSON.parse(readUtf8("docs/remediation/release-verdict.json")) as {
      schemaVersion: string;
    };
    expect(verdict.schemaVersion).toBe("mas-release-verdict-v2");
    expect(readUtf8("docs/release-evidence/migration-manifest.txt")).toContain("# file-count: 87");

    // Phase F9 Gate honesty check
    const gate = JSON.parse(
      readUtf8("docs/release-evidence/pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.json"),
    ) as {
      metadata: { technicalAndRunbookStatus: string; phaseF9GateStatus: string };
      phaseF9GateMatrix: Array<{ gateId: string; status: string }>;
      testSprite: { status: string };
      verificationGates: Array<{ command: string; exit: number }>;
    };
    expect(gate.verificationGates.length).toBeGreaterThanOrEqual(8);
    expect(gate.metadata.technicalAndRunbookStatus).toBe("PASS");
    expect(gate.metadata.phaseF9GateStatus).toBe("BLOCKED");
    expect(gate.testSprite.status).toBe("NOT_RUN");

    const byId = new Map(gate.phaseF9GateMatrix.map((row) => [row.gateId, row.status]));
    expect(byId.get("F9.1-TECH")).toBe("PASS");
    expect(byId.get("F9.2-TECH")).toBe("PASS");
    expect(byId.get("F9.3-TECH")).toBe("PASS");
    expect(byId.get("F9.4-TECH")).toBe("PASS");
    expect(byId.get("HOST-UAC-01")).toBe("BLOCKED");
    expect(byId.get("RG-03 / G-06")).toBe("BLOCKED");
    expect(byId.get("DISK-FREE-01")).toBe("BLOCKED");
    expect(byId.get("HUMAN-OP2-HANDOFF")).toBe("BLOCKED");
  });
});
