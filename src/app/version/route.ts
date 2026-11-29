// Version/build metadata. Exposes only non-sensitive provenance (name, version, commit,
// build time, buildId parity, expected schema ledger, runtime). NO secrets, NO env values, NO financial data.
import { NextResponse } from "next/server";
import { CORRELATION_HEADER, newCorrelationId, readOrCreateCorrelationId } from "@/lib/correlation";
import { readExpectedSchemaManifest } from "@/lib/db/schema-parity";
import {
  readBuildId,
  resolveBuildTime,
  resolveCommitProvenance,
} from "@/lib/ops/version-provenance";
import pkg from "../../../package.json";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse>;
export async function GET(request: Request): Promise<NextResponse>;
export async function GET(request?: Request): Promise<NextResponse> {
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
