import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { env } from "@/lib/env";

const SHA40_RE = /^[0-9a-f]{40}$/i;

let cachedGitHeadSha: string | null | undefined;

export function resolveGitHeadFallback(): string | null {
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
export function readBuildId(): string {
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

export function resolveCommitProvenance(buildId: string): {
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

export function resolveBuildTime(): string {
  const liveBuildTime = process.env.APP_BUILD_TIME?.trim();
  if (liveBuildTime && liveBuildTime !== "unknown") return liveBuildTime;
  return env.appBuildTime;
}

/** Test-only helper to clear the cached git HEAD fallback when simulating stripped environments. */
export function resetVersionGitHeadCacheForTests(): void {
  cachedGitHeadSha = undefined;
}
