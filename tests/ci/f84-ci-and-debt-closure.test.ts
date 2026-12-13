/**
 * F8.4 · CI ve Teknik Borç Kapatma — Rota Kapsamı (`99/99` Ek A), Özellik Sicili (`0` yer tutucu `["test"]`),
 * CI İş Akışları ↔ `package.json` ↔ `scripts/` ↔ `126/0126` Şema Başı Paritesi,
 * Kod Hijyeni (`.only` = 0, `.todo` = 0, bayat `TODO/FIXME/HACK/XXX` = 0, koşullu `.skip` disiplini)
 * ve İkili `CWE-22` Zip-Slip (`GHSA-2756-j7rr-9464`) Kalkanı Doğrulama Süiti.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  ALL_APP_ROUTES,
  API_GUARDED_ROUTES,
  AUTH_PAGE_ROUTES,
  PAGE_GUARDED_ROUTES,
  PUBLIC_PROBE_ROUTES,
} from "@/lib/authz/route-access";
import { FEATURE_REGISTRY } from "@/lib/feature-registry";
import { buildTemplateBuffer } from "@/lib/importers/v2/template";
import { inspectZipSafety, isSafeZipEntryPath } from "@/lib/importers/zip-guard";
import { MIGRATIONS_DIR, validateFileSet } from "../../scripts/db/migration-lib";
import { SOURCE_SCAN_TEST_TIMEOUT_MS, SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const ROOT = process.cwd();

function walkFiles(relDir: string, accept: (rel: string) => boolean): string[] {
  const abs = path.join(ROOT, relDir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...walkFiles(childRel, accept));
    } else if (accept(childRel)) {
      out.push(childRel);
    }
  }
  return out.sort();
}

function appFileToRoute(relFromApp: string): string {
  const withoutLeaf = relFromApp.replace(/(?:^|\/)(?:page\.tsx|route\.ts)$/, "");
  const cleanSegments = withoutLeaf
    .split("/")
    .filter((seg) => seg.length > 0 && !(seg.startsWith("(") && seg.endsWith(")")));
  return cleanSegments.length === 0 ? "/" : `/${cleanSegments.join("/")}`;
}

function parseEkARoutesFromPlan(): Array<{ route: string; source: string }> {
  const planText = readFileSync(path.join(ROOT, "docs", "production-readiness-plan.md"), "utf8");
  const rows: Array<{ route: string; source: string }> = [];
  for (const line of planText.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*`(src\/app\/[^`]+)`\s*\|/);
    if (m) {
      rows.push({ route: m[1]!, source: m[2]! });
    }
  }
  return rows;
}

/** Build a minimal synthetic single-entry PKZIP buffer with independent local & central filenames. */
function buildSyntheticZip(localName: string, centralName = localName, payloadText = "<xml/>"): Buffer {
  const localNameBuf = Buffer.from(localName, "utf8");
  const centralNameBuf = Buffer.from(centralName, "utf8");
  const dataBuf = Buffer.from(payloadText, "utf8");

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0); // Local File Header signature
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(0, 8); // store (uncompressed)
  localHeader.writeUInt32LE(0, 14); // crc32
  localHeader.writeUInt32LE(dataBuf.length, 18); // compressed size
  localHeader.writeUInt32LE(dataBuf.length, 22); // uncompressed size
  localHeader.writeUInt16LE(localNameBuf.length, 26); // filename length
  localHeader.writeUInt16LE(0, 28); // extra length

  const localRecord = Buffer.concat([localHeader, localNameBuf, dataBuf]);
  const cdOffset = localRecord.length;

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0); // Central Directory signature
  centralHeader.writeUInt16LE(20, 4); // version made by
  centralHeader.writeUInt16LE(20, 6); // version needed
  centralHeader.writeUInt32LE(dataBuf.length, 20); // compressed size
  centralHeader.writeUInt32LE(dataBuf.length, 24); // uncompressed size
  centralHeader.writeUInt16LE(centralNameBuf.length, 28); // filename length
  centralHeader.writeUInt16LE(0, 30); // extra length
  centralHeader.writeUInt16LE(0, 32); // comment length
  centralHeader.writeUInt32LE(0, 42); // local header offset

  const centralRecord = Buffer.concat([centralHeader, centralNameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(1, 8); // entries on disk
  eocd.writeUInt16LE(1, 10); // total entries
  eocd.writeUInt32LE(centralRecord.length, 12); // central dir size
  eocd.writeUInt32LE(cdOffset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([localRecord, centralRecord, eocd]);
}

describe("F8.4 · Rota Listesi (route-access.ts) ve Özellik Sicili (feature-registry.ts) %100 Kapsam Kapısı", () => {
  it("1. route-access.ts ve Ek A tablosu src/app altındaki tüm 99/99 page.tsx (84) ve route.ts (15) dosyasıyla birebir örtüşür; eski 80/400 yorum sapması yoktur", () => {
    const appFiles = walkFiles(
      "src/app",
      (rel) => rel.endsWith("/page.tsx") || rel.endsWith("/route.ts"),
    );
    expect(appFiles).toHaveLength(99);

    const discoveredPages = appFiles
      .filter((f) => f.endsWith("/page.tsx"))
      .map((f) => appFileToRoute(f.slice("src/app/".length)))
      .sort();
    const discoveredRoutes = appFiles
      .filter((f) => f.endsWith("/route.ts"))
      .map((f) => appFileToRoute(f.slice("src/app/".length)))
      .sort();

    expect(PAGE_GUARDED_ROUTES).toHaveLength(82);
    expect(AUTH_PAGE_ROUTES).toHaveLength(2);
    expect(PUBLIC_PROBE_ROUTES).toHaveLength(3);
    expect(API_GUARDED_ROUTES).toHaveLength(12);
    expect(ALL_APP_ROUTES).toHaveLength(99);

    expect([...PAGE_GUARDED_ROUTES, ...AUTH_PAGE_ROUTES].sort()).toEqual(discoveredPages);
    expect([...PUBLIC_PROBE_ROUTES, ...API_GUARDED_ROUTES].sort()).toEqual(discoveredRoutes);

    const ekARows = parseEkARoutesFromPlan();
    expect(ekARows).toHaveLength(99);
    expect(ekARows.map((r) => r.route).sort()).toEqual([...ALL_APP_ROUTES]);
    for (const row of ekARows) {
      expect(existsSync(path.join(ROOT, row.source)), `Ek A kaynak dosya eksik: ${row.source}`).toBe(true);
    }

    const routeAccessSrc = readFileSync(path.join(ROOT, "src/lib/authz/route-access.ts"), "utf8");
    expect(routeAccessSrc).not.toMatch(/\b80\/80\b|\ball 80\b|\b400-combination\b|\b5 × 80\b/);
  });

  it("2. FEATURE_REGISTRY içinde yer tutucu ['test'] kapısı, geçersiz script referansı, geçersiz canonicalRoute veya kapsamsız Ek A rotası sıfırdır (99/99)", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const definedScripts = new Set(Object.keys(pkg.scripts));
    const pageSet = new Set(PAGE_GUARDED_ROUTES);
    const allRouteSet = new Set(ALL_APP_ROUTES);

    expect(FEATURE_REGISTRY.length).toBeGreaterThanOrEqual(38);

    const seenIds = new Set<string>();
    const coveredUnion = new Set<string>();
    const placeholderRows: string[] = [];
    const unknownScripts: string[] = [];
    const invalidCanonicalRoutes: string[] = [];
    const invalidCoveredRoutes: string[] = [];

    for (const row of FEATURE_REGISTRY) {
      expect(seenIds.has(row.id), `Tekrarlanan FEATURE_REGISTRY id: ${row.id}`).toBe(false);
      seenIds.add(row.id);

      expect(row.implemented, `FEATURE_REGISTRY[${row.id}] implemented`).toBe(true);
      expect(row.verifiedBy.length, `FEATURE_REGISTRY[${row.id}] verifiedBy boş`).toBeGreaterThan(0);

      if (!pageSet.has(row.canonicalRoute)) {
        invalidCanonicalRoutes.push(`${row.id}: ${row.canonicalRoute}`);
      }
      expect(
        row.coveredRoutes.includes(row.canonicalRoute),
        `FEATURE_REGISTRY[${row.id}] coveredRoutes canonicalRoute (${row.canonicalRoute}) içermeli`,
      ).toBe(true);

      for (const gate of row.verifiedBy) {
        if (gate === "test") {
          placeholderRows.push(`${row.id} (${row.canonicalRoute})`);
        }
        if (!definedScripts.has(gate)) {
          unknownScripts.push(`${row.id} -> ${gate}`);
        }
      }

      for (const route of row.coveredRoutes) {
        if (!allRouteSet.has(route)) {
          invalidCoveredRoutes.push(`${row.id} -> ${route}`);
        }
        coveredUnion.add(route);
      }
    }

    expect(placeholderRows, "Genel ['test'] yer tutucusu kalan FEATURE_REGISTRY satırları").toEqual([]);
    expect(unknownScripts, "package.json#scripts içinde bulunmayan FEATURE_REGISTRY kapıları").toEqual([]);
    expect(invalidCanonicalRoutes, "PAGE_GUARDED_ROUTES dışında kalan canonicalRoute").toEqual([]);
    expect(invalidCoveredRoutes, "ALL_APP_ROUTES dışında kalan coveredRoutes").toEqual([]);

    const uncoveredRoutes = ALL_APP_ROUTES.filter((r) => !coveredUnion.has(r));
    expect(uncoveredRoutes, "FEATURE_REGISTRY tarafından kapsanmayan Ek A rotaları").toEqual([]);
  });
});

describe("F8.4 · CI İş Akışları (.github/workflows/*.yml) ↔ package.json ↔ scripts/ ↔ 126/0126 Şema Paritesi", () => {
  it(
    "3. tüm CI workflow dosyaları, yardımcı CI betikleri ve package.json komutları geçerli hedeflere ve 126/0126 şema başına bağlanır",
    () => {
      const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      };
      const definedScripts = new Set(Object.keys(pkg.scripts));
      const tracked = new Set(
        execFileSync("git", ["ls-files"], {
          cwd: ROOT,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        })
          .split(/\r?\n/)
          .filter(Boolean),
      );

      // 1) Check every repo-relative file path referenced inside package.json#scripts
      const repoPathRe =
        /\b(?:scripts|supabase|tests|src)\/[A-Za-z0-9_./[\]-]+\.(?:ts|tsx|sh|sql|mjs|cjs|js|cmd)\b/g;
      const missingPkgPaths: string[] = [];
      for (const [scriptName, cmd] of Object.entries(pkg.scripts)) {
        for (const match of cmd.matchAll(repoPathRe)) {
          const relPath = match[0]!;
          if (!existsSync(path.join(ROOT, relPath)) || !tracked.has(relPath)) {
            missingPkgPaths.push(`${scriptName} -> ${relPath}`);
          }
        }
      }
      expect(missingPkgPaths).toEqual([]);

      // 2) Cross-check all .github/workflows/*.yml + .github/actions/**/action.yml + scripts/ci/*.sh
      const ciFiles = [
        ...walkFiles(".github/workflows", (r) => /\.ya?ml$/.test(r)),
        ...walkFiles(".github/actions", (r) => /\.ya?ml$/.test(r)),
        ...walkFiles("scripts/ci", (r) => /\.sh$/.test(r)),
      ];
      expect(ciFiles.length).toBeGreaterThanOrEqual(4);

      const PNPM_BUILTINS = new Set(["install", "audit", "exec", "run", "dlx"]);
      const missingCiScripts: string[] = [];
      const missingCiFiles: string[] = [];

      for (const ciRel of ciFiles) {
        const rawContent = readFileSync(path.join(ROOT, ciRel), "utf8");
        const activeLines = rawContent
          .split(/\r?\n/)
          .filter((line) => {
            const t = line.trim();
            return !t.startsWith("#") && !t.startsWith("//") && !t.startsWith("*");
          })
          .join("\n");
        for (const m of activeLines.matchAll(/\bpnpm\s+(?:run\s+)?([A-Za-z0-9:_-]+)\b/g)) {
          const token = m[1]!;
          if (PNPM_BUILTINS.has(token)) continue;
          if (!definedScripts.has(token)) {
            missingCiScripts.push(`${ciRel} -> pnpm ${token}`);
          }
        }
        for (const m of activeLines.matchAll(repoPathRe)) {
          const refPath = m[0]!;
          if (!existsSync(path.join(ROOT, refPath)) || !tracked.has(refPath)) {
            missingCiFiles.push(`${ciRel} -> ${refPath}`);
          }
        }
      }
      expect(missingCiScripts).toEqual([]);
      expect(missingCiFiles).toEqual([]);

      // 3) Verify run-phase-verifies.sh lists valid Class-A phase*:verify targets
      const phaseRunnerSh = readFileSync(path.join(ROOT, "scripts/ci/run-phase-verifies.sh"), "utf8");
      const phaseMatches = [
        ...phaseRunnerSh.matchAll(/^(?:SOURCE_ONLY_PHASES|DB_PHASES)="([^"]+)"/gm),
      ];
      expect(phaseMatches).toHaveLength(2);
      for (const pm of phaseMatches) {
        const names = pm[1]!.replace(/\\\r?\n/g, " ").trim().split(/\s+/).filter(Boolean);
        for (const p of names) {
          expect(definedScripts.has(`${p}:verify`), `Eksik phase script: ${p}:verify`).toBe(true);
        }
      }

      // 4) Verify migration chain head = 126 / 0126 with 0 validation errors
      const migSet = validateFileSet(MIGRATIONS_DIR);
      expect(migSet.ok).toBe(true);
      expect(migSet.errors).toEqual([]);
      expect(migSet.files).toHaveLength(126);
      expect(migSet.files[migSet.files.length - 1]?.version).toBe("0126");
      expect(migSet.files[migSet.files.length - 1]?.name).toBe(
        "0126_f83b_inlinable_rls_and_route_slo_perf.sql",
      );
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});

describe("F8.4 · Kod Hijyeni (.only / .todo / Stale TODO / Koşullu Skip) ve Zip-Slip (CWE-22) Paket Riski Kalkanı", () => {
  it(
    "4. src/ ve scripts/ içinde bayat TODO/FIXME/HACK/XXX yorumu yoktur; tests/ içinde .only ve .todo sayısı 0'dır ve koşulsuz .skip bulunmaz",
    () => {
      const codeFiles = [
        ...walkFiles("src", (r) => /\.(?:ts|tsx)$/.test(r)),
        ...walkFiles("scripts", (r) => /\.(?:ts|tsx|mjs|cjs|js)$/.test(r)),
      ];
      const staleMarkerRe = /\b(?:TODO|FIXME|HACK|XXX)\b/;
      const staleComments: string[] = [];

      for (const rel of codeFiles) {
        const text = readFileSync(path.join(ROOT, rel), "utf8");
        const sf = ts.createSourceFile(
          rel,
          text,
          ts.ScriptTarget.Latest,
          false,
          rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        );
        const ranges: ts.CommentRange[] = [];
        const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, sf.languageVariant, text);
        let tok = scanner.scan();
        while (tok !== ts.SyntaxKind.EndOfFileToken) {
          if (
            tok === ts.SyntaxKind.SingleLineCommentTrivia ||
            tok === ts.SyntaxKind.MultiLineCommentTrivia
          ) {
            ranges.push({
              pos: scanner.getTokenStart(),
              end: scanner.getTokenEnd(),
              kind: tok,
            });
          }
          tok = scanner.scan();
        }
        for (const r of ranges) {
          const commentText = text.slice(r.pos, r.end);
          if (staleMarkerRe.test(commentText)) {
            staleComments.push(`${rel}: ${commentText.trim().slice(0, 100)}`);
          }
        }
      }
      expect(staleComments).toEqual([]);

      const testFiles = [
        ...walkFiles("src", (r) => /\.(?:test|spec)\.(?:ts|tsx)$/.test(r)),
        ...walkFiles("tests", (r) => /\.(?:test|spec)\.(?:ts|tsx)$/.test(r)),
      ];
      expect(testFiles.length).toBeGreaterThan(150);

      const onlyOrTodoHits: string[] = [];
      const unconditionalSkips: string[] = [];
      for (const rel of testFiles) {
        if (rel === "tests/ci/f84-ci-and-debt-closure.test.ts") continue;
        const lines = readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
        lines.forEach((line, idx) => {
          const trimmed = line.trim();
          if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
          if (/\b(?:describe|it|test)\.(?:only|todo)\s*\(/.test(trimmed)) {
            onlyOrTodoHits.push(`${rel}:${idx + 1}: ${trimmed}`);
          }
          if (/^\s*(?:describe|it|test)\.skip\s*\(/.test(line)) {
            unconditionalSkips.push(`${rel}:${idx + 1}: ${trimmed}`);
          }
        });
      }
      expect(onlyOrTodoHits).toEqual([]);
      expect(unconditionalSkips).toEqual([]);
    },
    SOURCE_SCAN_TEST_TIMEOUT_MS,
  );

  it("5. inspectZipSafety (zip-guard.ts) GHSA-2756-j7rr-9464 / CWE-22 Zip-Slip yol geçişi ve başlık uyumsuzluğu saldırılarını ikili sınırda reddeder; geçerli V2 .xlsx şablonunu kabul eder", async () => {
    expect(isSafeZipEntryPath("[Content_Types].xml")).toBe(true);
    expect(isSafeZipEntryPath("_rels/.rels")).toBe(true);
    expect(isSafeZipEntryPath("xl/worksheets/sheet1.xml")).toBe(true);

    const maliciousPaths = [
      "../evil.xml",
      "xl/../../evil.xml",
      "xl-sibling/../evil.xml",
      "xl\\worksheets\\sheet1.xml",
      "/etc/passwd",
      "C:/Windows/win.ini",
      "xl/worksheets/\u0000sheet1.xml",
    ];
    for (const badPath of maliciousPaths) {
      expect(isSafeZipEntryPath(badPath), badPath).toBe(false);
      const verdict = inspectZipSafety(buildSyntheticZip(badPath));
      expect(verdict, badPath).toMatchObject({
        ok: false,
        code: "UNSAFE_ENTRY_PATH",
      });
    }

    // Spoofed Central Directory vs Local File Header filename mismatch
    const spoofedHeaderZip = buildSyntheticZip("../evil.xml", "xl/workbook.xml");
    expect(inspectZipSafety(spoofedHeaderZip)).toMatchObject({
      ok: false,
      code: "CORRUPT_ZIP",
    });

    // Real V2 template .xlsx passes cleanly
    const { buffer } = await buildTemplateBuffer();
    const validVerdict = inspectZipSafety(buffer);
    expect(validVerdict.ok).toBe(true);
  });

  it("6. Uygulama Emri #4 birleşik bulgu sicili (F8.4-ci-and-debt-closure.json) 4 zorunlu kategoriyi, 7 zorunlu alanı ve 0 açık CONFIRMED_DEFECT kuralını eksiksiz sağlar", () => {
    const evidencePath = path.join(
      ROOT,
      "docs/release-evidence/pr-2026-11-28/F8.4-ci-and-debt-closure.json",
    );
    expect(existsSync(evidencePath)).toBe(true);
    const raw = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      card: string;
      status: string;
      schema_head: { migration_count: number; latest_version: string };
      route_and_feature_coverage: {
        ek_a_filesystem_routes_total: number;
        all_app_routes_union: number;
        uncovered_routes_in_route_access: number;
        placeholder_generic_test_entries: number;
        uncovered_routes_in_feature_registry: number;
      };
      finding_registry: Array<Record<string, unknown>>;
    };

    expect(raw.card).toBe("F8.4");
    expect(raw.status).toBe("PASS");
    expect(raw.schema_head.migration_count).toBe(126);
    expect(raw.schema_head.latest_version).toBe("0126");
    expect(raw.route_and_feature_coverage.ek_a_filesystem_routes_total).toBe(99);
    expect(raw.route_and_feature_coverage.all_app_routes_union).toBe(99);
    expect(raw.route_and_feature_coverage.uncovered_routes_in_route_access).toBe(0);
    expect(raw.route_and_feature_coverage.placeholder_generic_test_entries).toBe(0);
    expect(raw.route_and_feature_coverage.uncovered_routes_in_feature_registry).toBe(0);

    const allowedTypes = new Set([
      "CONFIRMED_DEFECT",
      "MISSING_EVIDENCE",
      "PRODUCT_DECISION",
      "EXTERNAL_BLOCKER",
    ]);
    const requiredFields = [
      "behavior",
      "source",
      "user_impact",
      "card",
      "owner",
      "status",
      "recheck_condition",
    ] as const;

    const seenIds = new Set<string>();
    const seenTypes = new Set<string>();
    let openConfirmedDefects = 0;

    for (const entry of raw.finding_registry) {
      const id = String(entry.id ?? "").trim();
      const type = String(entry.type ?? "").trim();
      expect(id.length).toBeGreaterThan(0);
      expect(seenIds.has(id), `Mükerrer bulgu ID: ${id}`).toBe(false);
      seenIds.add(id);
      expect(allowedTypes.has(type), `Geçersiz bulgu türü (${id}): ${type}`).toBe(true);
      seenTypes.add(type);

      for (const field of requiredFields) {
        const val = entry[field];
        expect(typeof val === "string" && val.trim().length > 0, `${id}.${field} boş`).toBe(true);
      }

      const status = String(entry.status);
      expect(["CLOSED", "OPEN_TRACKED"]).toContain(status);
      if (type === "CONFIRMED_DEFECT" && status !== "CLOSED") {
        openConfirmedDefects++;
      }
    }

    expect([...seenTypes].sort()).toEqual([...allowedTypes].sort());
    expect(openConfirmedDefects).toBe(0);
  });
});
