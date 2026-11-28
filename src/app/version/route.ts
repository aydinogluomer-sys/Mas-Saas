// Version/build metadata. Exposes only non-sensitive provenance (name, version, commit,
// build time, buildId parity, expected schema ledger, runtime). NO secrets, NO env values, NO financial data.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { CORRELATION_HEADER, newCorrelationId, readOrCreateCorrelationId } from "@/lib/correlation";
import { readExpectedSchemaManifest } from "@/lib/db/schema-parity";
import { env } from "@/lib/env";
import pkg from "../../../package.json";

export const dynamic = "force-dynamic";

const SHA40_RE = /^[0-9a-f]{40}$/i;

let cachedGitHeadSha: string | null | undefined;

function resolveGitHeadFallback(): string | null {
  if (cachedGitHeadSha !== undefined) return cachedGitHeadSha;
  const candidateRoots = [
    process.cwd(),
    ...(process.env.MAS_PROJECT_ROOT?.trim() ? [process.env.MAS_PROJECT_ROOT.trim()] : []),
  ];
  for (const rootDir of candidateRoots) {
    try {
      const sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }).trim();
      if (SHA40_RE.test(sha)) {
        cachedGitHeadSha = sha;
        return sha;
      }
    } catch {
      // Try next candidate root or fall through to BUILD_ID fallback.
    }
  }
  cachedGitHeadSha = null;
  return null;
}

/**
 * Çalışan sunucunun servis ettiği derlemenin kimliği. Next bunu `<distDir>/BUILD_ID` olarak
 * yazar; `distDir` `MAS_NEXT_DIST_DIR` ile değişebildiği ve `standalone-dir` modunda çalışma
 * dizini `.next/standalone` olabildiği için hem `process.cwd()` hem `MAS_PROJECT_ROOT` aranır.
 * Okunamazsa `"unreadable"` — `"unknown"` DEĞİL, çünkü bu bir provenance eksikliği değil, dosya
 * erişim durumudur ve ayrı raporlanmalıdır.
 */
function readBuildId(): string {
  const distDir = (process.env.MAS_NEXT_DIST_DIR ?? "").trim() || ".next";
  const candidateRoots = [
    process.cwd(),
    ...(process.env.MAS_PROJECT_ROOT?.trim() ? [process.env.MAS_PROJECT_ROOT.trim()] : []),
  ];
  for (const rootDir of candidateRoots) {
    try {
      const id = readFileSync(path.join(rootDir, distDir, "BUILD_ID"), "utf8").trim();
      if (id.length > 0) return id;
    } catch {
      // Try next candidate root.
    }
  }
  return "unreadable";
}

function resolveCommitProvenance(buildId: string): {
  commit: string;
  provenance: "BUILD_EMBEDDED" | "GIT_HEAD" | "MISSING";
} {
  const liveEnvSha = process.env.APP_COMMIT_SHA?.trim();
  if (liveEnvSha && liveEnvSha !== "unknown") {
    return { commit: liveEnvSha, provenance: "BUILD_EMBEDDED" };
  }
  if (env.appCommitSha && env.appCommitSha !== "unknown") {
    return { commit: env.appCommitSha, provenance: "BUILD_EMBEDDED" };
  }
  const gitHead = resolveGitHeadFallback();
  if (gitHead) {
    return { commit: gitHead, provenance: "GIT_HEAD" };
  }
  if (SHA40_RE.test(buildId)) {
    return { commit: buildId, provenance: "BUILD_EMBEDDED" };
  }
  return { commit: "unknown", provenance: "MISSING" };
}

function resolveBuildTime(): string {
  const liveBuildTime = process.env.APP_BUILD_TIME?.trim();
  if (liveBuildTime && liveBuildTime !== "unknown") return liveBuildTime;
  return env.appBuildTime;
}

/** Test-only helper to clear the cached git HEAD fallback when simulating stripped environments. */
export function resetVersionGitHeadCacheForTests(): void {
  cachedGitHeadSha = undefined;
}

export async function GET(request?: Request) {
  const requestId = request?.headers
    ? readOrCreateCorrelationId(request.headers)
    : newCorrelationId();
  const expectedSchema = readExpectedSchemaManifest();
  const buildId = readBuildId();
  const { commit, provenance } = resolveCommitProvenance(buildId);
  const commitMatchesBuildId =
    commit !== "unknown" && buildId !== "unreadable" && buildId === commit;

  return NextResponse.json(
    {
      name: pkg.name,
      version: pkg.version,
      commit,
      buildTime: resolveBuildTime(),
      // PHASE 7.4 — derleme kimliği. next.config.ts `generateBuildId` bunu commit SHA'ya eşitler;
      // ikisi farklıysa çalışan `.next` ile bildirilen commit AYRIŞMIŞ demektir (eski build
      // üstüne yeni env/kod ile start edilmiş) ve bu, cutover'da tespit edilmesi gereken bir durumdur.
      buildId,
      commitMatchesBuildId,
      provenance,
      expectedSchemaLedger: `${expectedSchema.expectedCount}/${expectedSchema.expectedLatestVersion}`,
      node: process.version,
      // AŞAMA 09 — rehber §14 RUNTIME listesindeki "uptime". Süreç ne kadardır ayakta; bir
      // yeniden başlatma bunu sıfırlar, dolayısıyla iki ardışık telemetri anlık görüntüsü
      // arasında DÜŞMESİ, sayacı olmayan bir restart'ın gözlemlenebilir izidir.
      uptimeSeconds: Math.round(process.uptime()),
      // NODE_ENV stays a direct read — Next.js inlines it at build time.
      env: process.env.NODE_ENV ?? "unknown",
    },
    {
      status: 200,
      headers: {
        [CORRELATION_HEADER]: requestId,
        "Cache-Control": "no-store",
      },
    },
  );
}
