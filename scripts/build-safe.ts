/**
 * 8 GB RAM Windows ana makine ve CI için güvenli Next.js üretim derleme sarmalayıcısı (Faz 43 / B3).
 *
 * - `MAS_NEXT_CPUS` ortamda açıkça verilmemişse varsayılan olarak `"1"` atar (`next.config.ts`
 *   bunu okuyarak `experimental.cpus = 1` sınırını uygular ve paralel worker OOM riskini önler).
 * - `next build` alt sürecinde `--max-old-space-size` değerini açık ortam geçersiz kılmasına
 *   (`MAS_BUILD_MAX_OLD_SPACE_MB` veya `NODE_OPTIONS`) ya da konak belleğine göre uyarlar:
 *   8 GB ve altı makinelerde veya `< 1024 MB` boş RAM altında `2560 MB`, yeterli bellekte `4096 MB`.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_HEAP_MB = 1024;
const MAX_HEAP_MB = 16384;
const LOW_RAM_HEAP_MB = 2560;
const DEFAULT_HEAP_MB = 4096;
const LOW_TOTAL_RAM_THRESHOLD_BYTES = 8.5 * 1024 * 1024 * 1024;
const LOW_FREE_RAM_THRESHOLD_BYTES = 1024 * 1024 * 1024;

function parseBoundedMb(raw: string | undefined): number | null {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_HEAP_MB || parsed > MAX_HEAP_MB) return null;
  return parsed;
}

function parseNodeOptionsHeapMb(nodeOptions: string | undefined): number | null {
  const raw = nodeOptions ?? "";
  const matches = [...raw.matchAll(/--max-old-space-size=(\d+)/g)];
  if (matches.length === 0) return null;
  return parseBoundedMb(matches[matches.length - 1]?.[1]);
}

export interface BuildHeapResolution {
  heapMb: number;
  source: "env_override" | "node_options" | "adaptive_low_ram" | "adaptive_default";
}

export function resolveBuildHeapLimitMb(opts?: {
  envOverride?: string;
  nodeOptions?: string;
  totalMemBytes?: number;
  freeMemBytes?: number;
}): BuildHeapResolution {
  const explicit = parseBoundedMb(opts?.envOverride ?? process.env.MAS_BUILD_MAX_OLD_SPACE_MB);
  if (explicit !== null) {
    return { heapMb: explicit, source: "env_override" };
  }

  const fromNodeOptions = parseNodeOptionsHeapMb(opts?.nodeOptions ?? process.env.NODE_OPTIONS);
  if (fromNodeOptions !== null) {
    return { heapMb: fromNodeOptions, source: "node_options" };
  }

  const totalMemBytes = opts?.totalMemBytes ?? os.totalmem();
  const freeMemBytes = opts?.freeMemBytes ?? os.freemem();
  if (
    totalMemBytes <= LOW_TOTAL_RAM_THRESHOLD_BYTES ||
    freeMemBytes < LOW_FREE_RAM_THRESHOLD_BYTES
  ) {
    return { heapMb: LOW_RAM_HEAP_MB, source: "adaptive_low_ram" };
  }

  return { heapMb: DEFAULT_HEAP_MB, source: "adaptive_default" };
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
  const extraArgs = process.argv.slice(2);
  const { heapMb, source } = resolveBuildHeapLimitMb();
  const cpus = (process.env.MAS_NEXT_CPUS ?? "").trim() || "1";

  console.log(`[build-safe] cpus=${cpus} max-old-space-size=${heapMb}MB (${source})`);

  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${heapMb}`, nextBin, "build", ...extraArgs],
    {
      cwd: process.cwd(),
      stdio: "inherit",
      env: {
        ...process.env,
        MAS_NEXT_CPUS: cpus,
      },
    },
  );

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

