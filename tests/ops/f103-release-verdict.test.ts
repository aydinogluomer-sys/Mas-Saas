/**
 * F10.3 · Release Hakemi — Bütüncül Kanıt Sicili (F0.1..F10.3), §6 8-Kapı Karar Tablosu,
 * 26/26 CLOSED CONFIRMED_DEFECT Sicili, 99/99 Ek A & FEATURE_REGISTRY Paritesi,
 * LF-Normalize Kanonik 0126 Manifest Doğrulaması ve Dürüst READY / NO-GO Hakem Hükmü Testleri.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALL_APP_ROUTES,
  API_GUARDED_ROUTES,
  AUTH_PAGE_ROUTES,
  PAGE_GUARDED_ROUTES,
  PUBLIC_PROBE_ROUTES,
} from "@/lib/authz/route-access";
import { FEATURE_REGISTRY } from "@/lib/feature-registry";
import { MIGRATIONS_DIR, checksumContent, validateFileSet } from "../../scripts/db/migration-lib";

const ROOT = process.cwd();
const EVIDENCE_DIR = "docs/release-evidence/pr-2026-11-28";

const EXPECTED_CARD_STEMS = [
  "F0.1-repo-inventory",
  "F0.2-schema-and-test-baseline",
  "F0.3-repo-governance",
  "F0.4-workflow-and-decision-record",
  "F1.1-real-workbook-audit",
  "F1.2-fixtures-and-oracle",
  "F1.3-source-authority-contract",
  "F1.4-reconciliation-readiness",
  "F1-phase-gate-cfo-qa-signoff",
  "F2.1-contract-and-format",
  "F2.2-upload-and-async-job",
  "F2.3-review-and-commit",
  "F2.4-payments-checks-loans-mapping",
  "F2.5-cash-bank-invoice-dimensions",
  "F2.6-capacity-and-cost-mapping",
  "F2.7-machine-roi-mapping",
  "F2.8-receipt-and-f2-phase-gate",
  "F3.1-payment-radar",
  "F3.2-approvals-and-bank-export",
  "F3.3-receivables-and-collections",
  "F3.4-bank-and-opening",
  "F3.5-checks-and-financing",
  "F3.6-fx-tax-calendar-and-f3-gate",
  "F4.1-rolling-13-week",
  "F4.2-monthly-budget-and-close",
  "F4.3-management-ledger",
  "F4.4-smmm-and-four-way-reconciliation",
  "F4.5-integrations-and-f4-gate",
  "F5.1-capacity-and-kiosk",
  "F5.2-cost-and-profitability",
  "F5.3-roi-and-finance-allocation",
  "F5.4-scenario-workspace",
  "F5.5-optimization-and-f5-gate",
  "F6.1-home-and-analytics",
  "F6.2-reports-briefing-and-tasks",
  "F6.3-assistant-and-decision-facts",
  "F6.4-reminders-and-operator-channels",
  "F6.5-worker-and-system-jobs",
  "F6.6-search-documents-quality-and-f6-gate",
  "F7.1-workflows-and-ia",
  "F7.2-shared-ui-components",
  "F7.3-responsive-and-accessibility",
  "F7.4-charts-and-data-labels",
  "F7.5-screen-pack-and-f7-gate",
  "F8.1-data-architecture",
  "F8.2-defense-and-roles",
  "F8.3-performance",
  "F8.3b-route-latency",
  "F8.4-ci-and-debt-closure",
  "F8.5b-bank-opening-authority-fix",
  "F8.5-integrated-regression-and-f8-gate",
  "F9.1-install-and-restart",
  "F9.2-backup-and-dr",
  "F9.3-monitoring-and-second-operator",
  "F9.4-operations-handbook-and-f9-gate",
  "F10.1-upgrade-rehearsal",
  "F10.2-finance-steward-and-pilot",
  "F10.3-release-verdict",
] as const;

const EXPECTED_MANIFESTS = [
  "F0.2-migration-manifest-0125.txt",
  "F9.4-migration-manifest-0126.txt",
] as const;

const EXPECTED_SECTION6_GATES = [
  "Fonksiyon",
  "Finans",
  "CI",
  "Operasyon",
  "Yönetişim",
  "Performans",
  "Erişilebilirlik",
  "Sürüm",
] as const;

const EXPECTED_REMAINING_BLOCKER_IDS = [
  "G-01",
  "G-02",
  "G-03",
  "G-04",
  "G-05-HOST",
  "HOST-UAC-01",
  "G-06 / RG-03",
  "DISK-FREE-01",
  "HUMAN-OP2-HANDOFF",
  "HUMAN-WIN-UAT-01",
  "OPERATOR_MAINTENANCE_CLONE_PENDING",
  "G-07",
  "EXT-TESTSPRITE-01",
] as const;

const CANONICAL_CHECKSUM_DIGEST =
  "fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620";
const CANONICAL_MANIFEST_LF_SHA256 =
  "84122f938a90ecb9a756999ea60331ce0a7b413b8fe141442890612845484ab1";
const CANONICAL_ENTRIES_ONLY_SHA256 =
  "da667200af7e74a01ec94c21420fd81957da31b1c6ce8fca23df0d8f54557a73";
const CANONICAL_F02_FORMAT_DIGEST =
  "b87b2453db374fbbebd28e271b989754f30a734aa4fb37a8b447f6c77430f299";

function readRepoUtf8(relPath: string): string {
  return readFileSync(path.join(ROOT, relPath), "utf8");
}

function readJsonFile<T>(relPath: string): T {
  return JSON.parse(readRepoUtf8(relPath)) as T;
}

function walkAppRoutes(relDir: string): string[] {
  const abs = path.join(ROOT, relDir);
  if (!existsSync(abs)) return [];
  const routes: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      routes.push(...walkAppRoutes(childRel));
    } else if (entry.name === "page.tsx" || entry.name === "route.ts") {
      const stripped = childRel
        .replace(/^src\/app\/?/, "")
        .replace(/(?:^|\/)(?:page\.tsx|route\.ts)$/, "");
      const segments = stripped
        .split("/")
        .filter((seg) => seg.length > 0 && !(seg.startsWith("(") && seg.endsWith(")")));
      routes.push(segments.length === 0 ? "/" : `/${segments.join("/")}`);
    }
  }
  return routes.sort();
}

function parsePlanEkARoutes(): string[] {
  const text = readRepoUtf8("docs/production-readiness-plan.md");
  const routes: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\|\s*`([^`]+)`\s*\|\s*`(src\/app\/[^`]+)`\s*\|/);
    if (match?.[1]) {
      routes.push(match[1]);
    }
  }
  return routes.sort();
}

interface F103VerdictJson {
  schemaVersion: string;
  card: string;
  candidateLineage: {
    branch: string;
    baseSha: string;
    baseShaShort: string;
    schemaHead: {
      migrationCount: number;
      latestVersion: string;
      latestFile: string;
      checksumDigest: string;
    };
    canonicalManifest0126: {
      path: string;
      lfNormalizedFileSha256: string;
      entriesOnlySha256: string;
      f02FormatLedgerDigestSha256: string;
    };
  };
  verdict: {
    softwareCandidateStatus: string;
    overallVerdict: string;
    confirmedDefectsTotal: number;
    confirmedDefectsClosed: number;
    openConfirmedDefects: number;
    openSoftwareFailures: number;
    externalOrHumanBlockersRemaining: number;
    testSpritePolicyStatus: string;
  };
  defectAndCoverageSummary: {
    ekARoutesTotal: number;
    allAppRoutesTotal: number;
    pageGuardedRoutes: number;
    authPageRoutes: number;
    publicProbeRoutes: number;
    apiGuardedRoutes: number;
    featureRegistryCount: number;
    placeholderGenericTestEntries: number;
    brokenPackageScriptReferences: number;
    f84ConfirmedDefectTotal: number;
    f84ConfirmedDefectClosed: number;
    f84OpenConfirmedDefects: number;
    f85PostFixStatus: string;
  };
  phaseAndCardAudit: Array<{
    cardId: string;
    softwareOrTechnicalStatus: string;
    liveOrHostStatus: string;
    evidencePaths: string[];
  }>;
  releaseDecisionTableSection6: Array<{
    gate: string;
    softwareSyntheticStatus: string;
    livePhysicalHumanStatus: string;
    evidencePaths: string[];
    blockingIds: string[];
  }>;
  remainingBlockers: Array<{
    id: string;
    category: string;
    gates: string[];
    ownerRole: string;
    currentState: string;
    exactCommandOrUiPath: string;
    closureThreshold: string;
    goReevaluationTrigger: string;
  }>;
}

describe("F10.3 · Release Hakemi Bütüncül Kanıt, Parite ve Karar Süiti", () => {
  it("1. F0.1..F10.3 arasındaki tüm beklenen kanıt dosyalarının (.json + .md) ve manifestlerin eksiksiz var olduğunu ve tüm .json dosyalarının geçerli JSON olduğunu doğrular", () => {
    for (const stem of EXPECTED_CARD_STEMS) {
      const jsonRel = `${EVIDENCE_DIR}/${stem}.json`;
      const mdRel = `${EVIDENCE_DIR}/${stem}.md`;
      expect(existsSync(path.join(ROOT, jsonRel)), `Eksik JSON: ${jsonRel}`).toBe(true);
      expect(existsSync(path.join(ROOT, mdRel)), `Eksik Markdown: ${mdRel}`).toBe(true);
      expect(() => JSON.parse(readRepoUtf8(jsonRel))).not.toThrow();
    }

    for (const manifest of EXPECTED_MANIFESTS) {
      const rel = `${EVIDENCE_DIR}/${manifest}`;
      expect(existsSync(path.join(ROOT, rel)), `Eksik manifest: ${rel}`).toBe(true);
    }

    const diskJsonFiles = readdirSync(path.join(ROOT, EVIDENCE_DIR))
      .filter((name) => name.endsWith(".json"))
      .sort();
    const POST_ARBITER_OPTIONAL_JSON = new Set(["F10.4-cutover-and-monitoring.json"]);
    const arbiterJsonFiles = diskJsonFiles.filter((name) => !POST_ARBITER_OPTIONAL_JSON.has(name));
    expect(arbiterJsonFiles).toEqual(EXPECTED_CARD_STEMS.map((stem) => `${stem}.json`).sort());
    for (const optionalJson of POST_ARBITER_OPTIONAL_JSON) {
      if (diskJsonFiles.includes(optionalJson)) {
        const optionalMd = optionalJson.replace(/\.json$/, ".md");
        expect(existsSync(path.join(ROOT, EVIDENCE_DIR, optionalMd))).toBe(true);
        expect(() => JSON.parse(readRepoUtf8(`${EVIDENCE_DIR}/${optionalJson}`))).not.toThrow();
      }
    }
  });

  it("2. F8.4 ve F8.5 sicillerinde 26/26 CONFIRMED_DEFECT CLOSED ve 0 açık CONFIRMED_DEFECT bulunduğunu doğrular", () => {
    const f84 = readJsonFile<{
      status: string;
      finding_registry: Array<{ id: string; type: string; status: string }>;
    }>(`${EVIDENCE_DIR}/F8.4-ci-and-debt-closure.json`);
    expect(f84.status).toBe("PASS");

    const confirmedDefects = f84.finding_registry.filter((f) => f.type === "CONFIRMED_DEFECT");
    const openConfirmed = confirmedDefects.filter((f) => f.status !== "CLOSED");
    expect(confirmedDefects).toHaveLength(26);
    expect(openConfirmed).toEqual([]);

    const f85 = readJsonFile<{
      status: string;
      faz_f8_gate_verdict: string;
      faz_f8_gate_checks: {
        f84_prior_defect_closure_check: {
          status: string;
          confirmed_defect_total: number;
          confirmed_defect_closed: number;
          f84_open_confirmed_defects: number;
          f85_def_01_status: string;
        };
        f85_live_regression_confirmed_defects: {
          status: string;
          open_confirmed_defects: number;
        };
      };
    }>(`${EVIDENCE_DIR}/F8.5-integrated-regression-and-f8-gate.json`);
    expect(f85.status).toBe("PASS");
    expect(f85.faz_f8_gate_verdict).toBe("PASS");
    expect(f85.faz_f8_gate_checks.f84_prior_defect_closure_check).toMatchObject({
      status: "PASS",
      confirmed_defect_total: 26,
      confirmed_defect_closed: 26,
      f84_open_confirmed_defects: 0,
      f85_def_01_status: "CLOSED",
    });
    expect(f85.faz_f8_gate_checks.f85_live_regression_confirmed_defects).toMatchObject({
      status: "PASS",
      open_confirmed_defects: 0,
    });
  });

  it("3. 99/99 Ek A rotası, ALL_APP_ROUTES ve 38 FEATURE_REGISTRY yeteneğinin package.json betikleriyle %100 uyumlu olduğunu doğrular", () => {
    const diskRoutes = walkAppRoutes("src/app");
    const planRoutes = parsePlanEkARoutes();
    const accessRoutes = [...ALL_APP_ROUTES].sort();

    expect(diskRoutes).toHaveLength(99);
    expect(planRoutes).toHaveLength(99);
    expect(accessRoutes).toHaveLength(99);
    expect(diskRoutes).toEqual(planRoutes);
    expect(accessRoutes).toEqual(diskRoutes);

    expect(PAGE_GUARDED_ROUTES).toHaveLength(82);
    expect(AUTH_PAGE_ROUTES).toHaveLength(2);
    expect(PUBLIC_PROBE_ROUTES).toHaveLength(3);
    expect(API_GUARDED_ROUTES).toHaveLength(12);

    const pkg = readJsonFile<{ scripts: Record<string, string> }>("package.json");
    expect(FEATURE_REGISTRY).toHaveLength(38);

    const coveredRouteSet = new Set<string>();
    for (const feature of FEATURE_REGISTRY) {
      expect(feature.verifiedBy.length).toBeGreaterThan(0);
      expect(feature.verifiedBy).not.toContain("test");
      for (const scriptName of feature.verifiedBy) {
        expect(pkg.scripts[scriptName], `Eksik package.json betiği: ${scriptName}`).toBeTypeOf(
          "string",
        );
      }
      coveredRouteSet.add(feature.canonicalRoute);
      for (const route of feature.coveredRoutes) {
        coveredRouteSet.add(route);
      }
    }

    for (const route of ALL_APP_ROUTES) {
      expect(coveredRouteSet.has(route), `FEATURE_REGISTRY dışında kalan rota: ${route}`).toBe(
        true,
      );
    }
  });

  it("4. F9.4-migration-manifest-0126.txt (LF-normalize) dosyasının diskteki 0001..0126 migration SHA-256 değerleriyle %100 tutarlı olduğunu doğrular", () => {
    const manifestRel = `${EVIDENCE_DIR}/F9.4-migration-manifest-0126.txt`;
    const normalizedManifest = readRepoUtf8(manifestRel).replace(/\r\n/g, "\n");
    const lfFileSha = createHash("sha256").update(normalizedManifest, "utf8").digest("hex");
    expect(lfFileSha).toBe(CANONICAL_MANIFEST_LF_SHA256);

    const lines = normalizedManifest.trimEnd().split("\n");
    const headerLines = lines.filter((line) => line.startsWith("#"));
    const entryLines = lines.filter((line) => !line.startsWith("#"));

    expect(headerLines).toContain("# file-count: 126");
    expect(headerLines).toContain(`# ledger-digest-sha256: ${CANONICAL_CHECKSUM_DIGEST}`);
    expect(entryLines).toHaveLength(126);

    const validation = validateFileSet(MIGRATIONS_DIR);
    expect(validation.ok).toBe(true);
    const diskFiles = [...validation.files].sort((a, b) =>
      a.version < b.version ? -1 : a.version > b.version ? 1 : 0,
    );
    expect(diskFiles).toHaveLength(126);
    expect(diskFiles[0]?.version).toBe("0001");
    expect(diskFiles[125]?.version).toBe("0126");
    expect(path.basename(diskFiles[125]?.path ?? "")).toBe(
      "0126_f83b_inlinable_rls_and_route_slo_perf.sql",
    );

    const digestParts: string[] = [];
    const f02Parts: string[] = [];
    for (let i = 0; i < diskFiles.length; i++) {
      const migration = diskFiles[i];
      if (!migration) continue;
      const diskHash = checksumContent(migration.content);
      const filename = path.basename(migration.path);
      expect(entryLines[i]).toBe(`${diskHash} *supabase/migrations/${filename}`);
      digestParts.push(`${migration.version}:${diskHash}`);
      f02Parts.push(`${migration.version}:${migration.name}:${diskHash}`);
    }

    const ledgerDigest = createHash("sha256").update(digestParts.join(","), "utf8").digest("hex");
    const f02Digest = createHash("sha256").update(f02Parts.join("\n"), "utf8").digest("hex");
    const entriesOnlySha = createHash("sha256")
      .update(`${entryLines.join("\n")}\n`, "utf8")
      .digest("hex");

    expect(ledgerDigest).toBe(CANONICAL_CHECKSUM_DIGEST);
    expect(f02Digest).toBe(CANONICAL_F02_FORMAT_DIGEST);
    expect(entriesOnlySha).toBe(CANONICAL_ENTRIES_ONLY_SHA256);
  });

  it("5. F10.3-release-verdict.json tüm §6 kapılarını, aday soyunu, READY/NO-GO hükmünü, 13 blokajı ve üst kart paritesini sahte GO üretmeden doğrular", () => {
    const verdict = readJsonFile<F103VerdictJson>(`${EVIDENCE_DIR}/F10.3-release-verdict.json`);
    const f94 = readJsonFile<{
      metadata: { technicalAndRunbookStatus: string; phaseF9GateStatus: string };
    }>(`${EVIDENCE_DIR}/F9.4-operations-handbook-and-f9-gate.json`);
    const f101 = readJsonFile<{
      rehearsalStatus: string;
      liveClonePrerequisite: string;
    }>(`${EVIDENCE_DIR}/F10.1-upgrade-rehearsal.json`);
    const f102 = readJsonFile<{
      testSpriteStatus: string;
      receipt_1_synthetic_pilot: { status: string };
      receipt_2_authorized_real_pilot: {
        status: string;
        stewardSignoffsCompleted: number;
        stewardSignoffsRequired: number;
      };
    }>(`${EVIDENCE_DIR}/F10.2-finance-steward-and-pilot.json`);

    expect(verdict.card).toBe("F10.3");
    expect(verdict.candidateLineage).toMatchObject({
      branch: "release/production-readiness-2026-11-28",
      baseSha: "d7c0054059e8ce9436c2888919cda6a064f22208",
      baseShaShort: "d7c0054",
      schemaHead: {
        migrationCount: 126,
        latestVersion: "0126",
        latestFile: "supabase/migrations/0126_f83b_inlinable_rls_and_route_slo_perf.sql",
        checksumDigest: CANONICAL_CHECKSUM_DIGEST,
      },
      canonicalManifest0126: {
        path: `${EVIDENCE_DIR}/F9.4-migration-manifest-0126.txt`,
        lfNormalizedFileSha256: CANONICAL_MANIFEST_LF_SHA256,
        entriesOnlySha256: CANONICAL_ENTRIES_ONLY_SHA256,
        f02FormatLedgerDigestSha256: CANONICAL_F02_FORMAT_DIGEST,
      },
    });

    expect(verdict.verdict).toMatchObject({
      softwareCandidateStatus: "READY",
      overallVerdict: "NO-GO",
      confirmedDefectsTotal: 26,
      confirmedDefectsClosed: 26,
      openConfirmedDefects: 0,
      openSoftwareFailures: 0,
      externalOrHumanBlockersRemaining: 13,
      testSpritePolicyStatus: "NOT_RUN",
    });

    expect(verdict.defectAndCoverageSummary).toMatchObject({
      ekARoutesTotal: 99,
      allAppRoutesTotal: 99,
      pageGuardedRoutes: 82,
      authPageRoutes: 2,
      publicProbeRoutes: 3,
      apiGuardedRoutes: 12,
      featureRegistryCount: 38,
      placeholderGenericTestEntries: 0,
      brokenPackageScriptReferences: 0,
      f84ConfirmedDefectTotal: 26,
      f84ConfirmedDefectClosed: 26,
      f84OpenConfirmedDefects: 0,
      f85PostFixStatus: "PASS",
    });

    // All 58 evidence receipts referenced and present on disk
    expect(verdict.phaseAndCardAudit).toHaveLength(EXPECTED_CARD_STEMS.length);
    for (const cardEntry of verdict.phaseAndCardAudit) {
      expect(cardEntry.evidencePaths.length).toBeGreaterThan(0);
      for (const evidenceRel of cardEntry.evidencePaths) {
        expect(existsSync(path.join(ROOT, evidenceRel)), `Eksik kanıt yolu: ${evidenceRel}`).toBe(
          true,
        );
      }
    }

    // §6 8 gates completeness & honest NO-GO rule
    const gateNames = verdict.releaseDecisionTableSection6.map((g) => g.gate);
    expect(gateNames).toEqual([...EXPECTED_SECTION6_GATES]);
    let hasBlockedOrNotRunGate = false;
    for (const row of verdict.releaseDecisionTableSection6) {
      expect(row.evidencePaths.length).toBeGreaterThan(0);
      for (const evidenceRel of row.evidencePaths) {
        expect(existsSync(path.join(ROOT, evidenceRel)), `Eksik kapı kanıtı: ${evidenceRel}`).toBe(
          true,
        );
      }
      if (/BLOCKED|NOT_RUN|NO-GO|FAIL/i.test(row.livePhysicalHumanStatus)) {
        hasBlockedOrNotRunGate = true;
      }
    }
    expect(hasBlockedOrNotRunGate).toBe(true);
    expect(verdict.verdict.overallVerdict).toBe("NO-GO");

    // All 13 blockers with actionable fields
    expect(verdict.remainingBlockers.map((b) => b.id)).toEqual([...EXPECTED_REMAINING_BLOCKER_IDS]);
    for (const blocker of verdict.remainingBlockers) {
      expect(blocker.gates.length).toBeGreaterThan(0);
      expect(blocker.ownerRole.trim().length).toBeGreaterThan(0);
      expect(blocker.exactCommandOrUiPath.trim().length).toBeGreaterThan(0);
      expect(blocker.closureThreshold.trim().length).toBeGreaterThan(0);
      expect(blocker.goReevaluationTrigger.trim().length).toBeGreaterThan(0);
    }

    // Cross-card status parity (F9.4, F10.1, F10.2)
    expect(f94.metadata.technicalAndRunbookStatus).toBe("PASS");
    expect(f94.metadata.phaseF9GateStatus).toBe("BLOCKED");
    expect(f101.rehearsalStatus).toBe("PASS");
    expect(f101.liveClonePrerequisite).toBe("OPERATOR_MAINTENANCE_CLONE_PENDING");
    expect(f102.receipt_1_synthetic_pilot.status).toBe("PASS");
    expect(f102.receipt_2_authorized_real_pilot.status).toBe("BLOCKED");
    expect(f102.receipt_2_authorized_real_pilot.stewardSignoffsCompleted).toBe(0);
    expect(f102.receipt_2_authorized_real_pilot.stewardSignoffsRequired).toBe(15);
    expect(f102.testSpriteStatus).toBe("NOT_RUN");

    // Zero raw IBANs, passworded Postgres URIs, or private keys inside F10.3 deliverables
    for (const deliverableRel of [
      `${EVIDENCE_DIR}/F10.3-release-verdict.json`,
      `${EVIDENCE_DIR}/F10.3-release-verdict.md`,
    ]) {
      const content = readRepoUtf8(deliverableRel);
      expect(content).not.toMatch(/\bTR\d{2}[0-9A-Z]{10,24}\b/);
      expect(content).not.toMatch(/postgres(?:ql)?:\/\/[^/\s:@]+:[^@\s]+@/i);
      expect(content).not.toMatch(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/);
    }

    const mdContent = readRepoUtf8(`${EVIDENCE_DIR}/F10.3-release-verdict.md`);
    expect(mdContent).toContain("READY");
    expect(mdContent).toContain("NO-GO");
    for (const gateName of EXPECTED_SECTION6_GATES) {
      expect(mdContent).toContain(gateName);
    }
    for (const blockerId of EXPECTED_REMAINING_BLOCKER_IDS) {
      expect(mdContent).toContain(blockerId);
    }
  });
});
