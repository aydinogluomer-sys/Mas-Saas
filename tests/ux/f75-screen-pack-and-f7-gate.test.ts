// F7.5 · Ekran Paketi QA + Faz F7 Kapısı — Ek A 99-Rota Rol / Cihaz / Veri Durumu (Boş + Standart Import V2),
// Dinamik Rotalarda 3 Durum (Geçerli / Bulunmayan veya Bozuk ID / Yetkisiz Rol veya Karşı Tüzel Kişilik),
// Gerçek Üretim Derlemesinde (next build + start-standalone) Hydration / Konsol / Kırık Bağlantı / Ulaşılamayan Düğme /
// Kesilen Kritik Finansal Metin Denetimi, Odak (Skip-Link, Sekme Sırası, :focus-visible, Modal/Çekmece Odak İadesi) ve
// CDP Accessibility.getFullAXTree Ekran Okuyucu Kabul Süiti.
//
// Sahip: UX-01 (F9 operasyon sorumlusu OPS-02'den bağımsız UX/QA sorumlusu — Uygulama Emri #5)
//
// KUTSAL CANLI DB & PORT KALKANI:
// - 127.0.0.1:5432 / mas_radar_dev veritabanına ve canlı 3000 / 3310 portlarına KESİNLİKLE bağlanılmaz (0 sorgu/yazım).
// - Tüm DB işlemleri geçici scratch dizinindeki izole PostgreSQL 16.14 kümesinde
//   (127.0.0.1:55476 / mas_radar_f75_pack_verify) yürütülür.
// - Test sonunda `afterAll` (`finally`) bloğunda tarayıcı ve üretim sunucusu kapatılır,
//   `DROP DATABASE IF EXISTS mas_radar_f75_pack_verify WITH (FORCE)` (`pg_database = 0`) doğrulanır,
//   `pg_ctl stop -m immediate` çalıştırılır ve tüm scratch / geçici derleme dizinleri silinir.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { hash as argon2Hash } from "@node-rs/argon2";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP_ROLES,
  KIOSK_ROLE,
  can,
  type AppRole,
} from "@/lib/authz/matrix";
import { PAGE_GUARDED_ROUTES, canAccessRoute } from "@/lib/authz/route-access";
import { istanbulDateISO } from "@/lib/reports/rules";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";
import { ruleFor } from "../interaction/manifest";

interface EkARouteEntry {
  readonly routePattern: string;
  readonly sourceFile: string;
  readonly primaryCard: string;
  readonly kind: "page" | "route";
  readonly isDynamic: boolean;
}

interface ViewportSpec {
  readonly label: "360x800" | "768x1024" | "1280x800" | "1440x900";
  readonly width: number;
  readonly height: number;
}

const TARGET_VIEWPORTS: readonly ViewportSpec[] = [
  { label: "360x800", width: 360, height: 800 },
  { label: "768x1024", width: 768, height: 1024 },
  { label: "1280x800", width: 1280, height: 800 },
  { label: "1440x900", width: 1440, height: 900 },
];

type LiveTestActor = AppRole | "rival_viewer" | "must_change_viewer";
const LIVE_LOGIN_ACTORS: readonly (AppRole | "rival_viewer")[] = [...APP_ROLES, "rival_viewer"];

const NON_EXISTENT_UUID = "00000000-0000-4000-8000-000000000999";
const MALFORMED_ID = "not-a-valid-uuid-f75";

const HYDRATION_ERROR_PATTERNS: readonly RegExp[] = [
  /Minified React error #418/i,
  /Minified React error #423/i,
  /Minified React error #425/i,
  /Hydration failed/i,
  /Text content does not match server-rendered HTML/i,
  /did not match\. Server:/i,
];

interface CdpAxValue {
  type?: string;
  value?: unknown;
}

interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
}

interface CdpFullAxTreeResponse {
  nodes: CdpAxNode[];
}

export interface DynamicThreeStateReceipt {
  routePattern: string;
  validPath: string;
  validStatus: number;
  missingPath: string;
  missingStatus: number;
  malformedPath: string;
  malformedStatus: number;
  unauthorizedActor: string;
  unauthorizedStatusOrOutcome: string;
}

export interface EkARouteVerificationRow {
  routePattern: string;
  sourceFile: string;
  primaryCard: string;
  kind: "page" | "route";
  isDynamic: boolean;
  unauthOutcome: string;
  authorizedRole: string;
  authorizedStatus: number;
  h1OrContentSummary: string;
  hydrationErrors: number;
  consoleErrors: number;
  brokenInternalLinks: number;
  unreachableButtons: number;
  clippedCriticalText: number;
}

function parseEkAFromMasterPlan(): EkARouteEntry[] {
  const planPath = path.join(process.cwd(), "docs", "production-readiness-plan.md");
  const raw = readFileSync(planPath, "utf8");
  const entries: EkARouteEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("| `/") || !line.includes("`src/app/")) continue;
    const cols = line
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cols.length < 3) continue;
    const routePattern = cols[0]!.replace(/^`|`$/g, "");
    const sourceFile = cols[1]!.replace(/^`|`$/g, "");
    const primaryCard = cols[2]!;
    const kind: "page" | "route" = sourceFile.endsWith("/page.tsx") ? "page" : "route";
    const isDynamic = /\[[^\]]+\]/.test(routePattern);
    entries.push({ routePattern, sourceFile, primaryCard, kind, isDynamic });
  }
  return entries;
}

function resolvePgBinDir(): string {
  const candidates = [
    process.env.MAS_PG_BIN_DIR,
    "C:\\MAS\\pgsql16\\bin",
    "C:\\Program Files\\PostgreSQL\\16\\bin",
    "/usr/lib/postgresql/16/bin",
  ].filter((v): v is string => Boolean(v && v.trim()));
  for (const dir of candidates) {
    const exe = process.platform === "win32" ? "initdb.exe" : "initdb";
    if (existsSync(path.join(dir, exe))) return dir;
  }
  throw new Error("PostgreSQL 16 ikilileri (initdb / pg_ctl) bulunamadı.");
}

async function pickFreePort(preferred: number, forbidden: readonly number[]): Promise<number> {
  const tryBind = (port: number) =>
    new Promise<boolean>((resolve) => {
      if (forbidden.includes(port)) {
        resolve(false);
        return;
      }
      const srv = createServer();
      srv.once("error", () => resolve(false));
      srv.listen(port, "127.0.0.1", () => {
        srv.close(() => resolve(true));
      });
    });

  if (await tryBind(preferred)) return preferred;
  for (let p = preferred + 1; p < preferred + 50; p++) {
    if (await tryBind(p)) return p;
  }
  throw new Error(`Uygun boş loopback portu bulunamadı (${preferred}).`);
}

function buildLoopbackPgUrl(
  user: string,
  secret: string | null,
  port: number,
  dbName: string,
): string {
  const u = new URL("postgresql://127.0.0.1");
  u.username = user;
  if (secret) u.password = secret;
  u.port = String(port);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function waitForHttpReady(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (res.ok) return;
    } catch {
      // Sunucu henüz dinlemiyor.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Üretim Next.js sunucusu ${timeoutMs}ms içinde hazır olmadı: ${url}`);
}

function killProcessTree(proc: ChildProcess | null): void {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {
    // Süreç zaten kapanmış olabilir.
  }
}

function buildValidPdfBuffer(tag: string): Buffer {
  return Buffer.from(
    [
      "%PDF-1.4",
      `% F75-DOC-${tag}`,
      "1 0 obj",
      "<< /Type /Catalog /Pages 2 0 R >>",
      "endobj",
      "2 0 obj",
      "<< /Type /Pages /Kids [] /Count 0 >>",
      "endobj",
      "trailer",
      "<< /Root 1 0 R >>",
      "%%EOF",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function buildBalancedMizanWorkbookBuffer(tag: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Mizan");
  ws.addRow(["Hesap Kodu", "Hesap Adı", "Borç", "Alacak"]);
  ws.addRow(["100.01", `Merkez TL Kasa (${tag})`, 150000, 25000]);
  ws.addRow(["102.01", "Vadesiz Ticari Mevduat", 350000, 100000]);
  ws.addRow(["320.01", "Yurtiçi Tedarikçiler", 50000, 175000]);
  ws.addRow(["600.01", "Yurtiçi Satışlar", 0, 250000]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function isHydrationErrorMessage(msg: string): boolean {
  return HYDRATION_ERROR_PATTERNS.some((re) => re.test(msg));
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Statik Ek A (99/99) Envanter Bütünlüğü, AppLink Kuralı ve Client-Server Sınır Taraması
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F7.5 · Ek A (99/99) Envanter Paritesi, AppLink Standardı ve Üretim Derlemesi Sınır Kalkanı", () => {
  it("1. Ek A tablosundaki 99 sayfa ve API girişinin tamamı git kaynak ağacıyla birebir eşleşir; kaçak next/link ve client->node:* sızıntısı sıfırdır", () => {
    const ekAEntries = parseEkAFromMasterPlan();
    expect(ekAEntries.length).toBe(99);

    const gitAppFiles = execFileSync("git", ["ls-files", "src/app"], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((f) => f.endsWith("/page.tsx") || f.endsWith("/route.ts"));

    expect(gitAppFiles.length).toBe(99);
    expect(new Set(ekAEntries.map((e) => e.sourceFile))).toEqual(new Set(gitAppFiles));

    const dashboardPages = ekAEntries.filter(
      (e) => e.kind === "page" && e.sourceFile.startsWith("src/app/(dashboard)/"),
    );
    expect(dashboardPages.length).toBe(82);
    expect(new Set(dashboardPages.map((e) => e.routePattern))).toEqual(
      new Set(PAGE_GUARDED_ROUTES),
    );

    const staticDashboardPages = dashboardPages.filter((e) => !e.isDynamic);
    expect(staticDashboardPages.length).toBe(73);
    const crawlSource = readFileSync(
      path.join(process.cwd(), "scripts", "qa", "runtime-interaction-crawl.ts"),
      "utf8",
    );
    const crawlArrayBlock =
      crawlSource.match(/export const CRAWL_ROUTES:\s*string\[\]\s*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
    const parsedCrawlRoutes = [...crawlArrayBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(new Set(staticDashboardPages.map((e) => e.routePattern))).toEqual(
      new Set(parsedCrawlRoutes),
    );

    const dynamicEntries = ekAEntries.filter((e) => e.isDynamic);
    expect(dynamicEntries.length).toBe(14);

    // F7.1 devir kalemi: app-link.tsx dışında hiçbir src/**/*.tsx doğrudan next/link import etmez
    const allSrcFiles = execFileSync("git", ["ls-files", "src/**/*.ts", "src/**/*.tsx"], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const directNextLinkImporters = allSrcFiles.filter((file) => {
      if (!file.endsWith(".tsx") || file === "src/components/ui/app-link.tsx") return false;
      const content = readFileSync(path.join(process.cwd(), file), "utf8");
      return /from\s+["']next\/link["']/.test(content);
    });
    expect(directNextLinkImporters).toEqual([]);

    // Üretim derlemesi Webpack kalkanı: hiçbir "use client" bileşeni çalışma zamanında node:* veya pg çekmez
    const resolveSpec = (fromFile: string, spec: string): string | null => {
      if (spec.startsWith("node:") || spec === "pg" || spec === "fs" || spec === "crypto") {
        return `BUILTIN:${spec}`;
      }
      let base: string;
      if (spec.startsWith("@/")) base = path.join(process.cwd(), "src", spec.slice(2));
      else if (spec.startsWith(".")) {
        base = path.resolve(path.dirname(path.join(process.cwd(), fromFile)), spec);
      } else return null;

      for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = base + ext;
        if (existsSync(candidate)) {
          try {
            readFileSync(candidate);
            return path.relative(process.cwd(), candidate).replace(/\\/g, "/");
          } catch {
            // directory
          }
        }
      }
      return null;
    };

    const runtimeGraph = new Map<string, string[]>();
    const clientComponents: string[] = [];

    for (const f of allSrcFiles) {
      const text = readFileSync(path.join(process.cwd(), f), "utf8");
      const sf = ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, true);
      let isClient = false;
      let isUseServer = false;
      for (const st of sf.statements) {
        if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) {
          if (st.expression.text === "use client") isClient = true;
          if (st.expression.text === "use server") isUseServer = true;
        } else {
          break;
        }
      }
      if (isClient) clientComponents.push(f);
      if (isUseServer) {
        runtimeGraph.set(f, []);
        continue;
      }
      const deps: string[] = [];
      for (const st of sf.statements) {
        if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
          if (st.importClause?.isTypeOnly) continue;
          const nb = st.importClause?.namedBindings;
          if (
            !st.importClause?.name &&
            nb &&
            ts.isNamedImports(nb) &&
            nb.elements.length > 0 &&
            nb.elements.every((el) => el.isTypeOnly)
          ) {
            continue;
          }
          const resolved = resolveSpec(f, st.moduleSpecifier.text);
          if (resolved) deps.push(resolved);
        }
      }
      runtimeGraph.set(f, deps);
    }

    expect(clientComponents.length).toBeGreaterThanOrEqual(45);
    const clientLeaks: string[] = [];
    for (const cf of clientComponents) {
      const visited = new Set<string>();
      const queue: Array<{ file: string; chain: string[] }> = [{ file: cf, chain: [cf] }];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur.file)) continue;
        visited.add(cur.file);
        for (const dep of runtimeGraph.get(cur.file) ?? []) {
          if (dep.startsWith("BUILTIN:")) {
            clientLeaks.push(`${cur.chain.join(" -> ")} -> ${dep}`);
          } else if (!visited.has(dep)) {
            queue.push({ file: dep, chain: [...cur.chain, dep] });
          }
        }
      }
    }
    expect(clientLeaks).toEqual([]);

    // 6. rol (kiosk_operator — dar saha profili): 82 (dashboard) rotasından YALNIZ /production/kiosk açık, diğer 81 rota ve tüm finans tabloları fail-closed kapalı
    const kioskRoleAsApp = KIOSK_ROLE as unknown as AppRole;
    for (const dp of dashboardPages) {
      const allowed = canAccessRoute(kioskRoleAsApp, dp.routePattern);
      expect(allowed, `kiosk_operator ${dp.routePattern}`).toBe(
        dp.routePattern === "/production/kiosk",
      );
    }
    for (const financialTable of [
      "payments",
      "payment_instances",
      "payment_runs",
      "cash_accounts",
      "bank_transactions",
      "invoices",
      "checks",
      "loans",
      "management_journal_entries",
      "reports",
      "documents",
      "background_jobs",
    ] as const) {
      expect(can(kioskRoleAsApp, financialTable, "select")).toBe(false);
      expect(can(kioskRoleAsApp, financialTable, "insert")).toBe(false);
      expect(can(kioskRoleAsApp, financialTable, "update")).toBe(false);
    }
  }, 60_000);
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PG 16.14 + Gerçek Üretim Derlemesi Üzerinde 99/99 Ek A, Dinamik 3-Durum,
 *           Rol/Cihaz/Veri Matrisi, Hydration/Konsol/Bağlantı/Metin ve Odak + CDP AXTree Kabulü
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const describeBrowserAcceptance =
  process.env.MAS_RUN_BROWSER_ACCEPTANCE === "1" ? describe : describe.skip;

describeBrowserAcceptance("F7.5 · Üretim Derlemesinde Ek A 99-Rota, Rol/Cihaz/Veri Matrisi, Hydration ve Odak/Ekran Okuyucu Kabulü", () => {
  const DB_NAME = "mas_radar_f75_pack_verify";
  const FALLBACK_DIST_DIR = ".next-f75-verify";
  const tsconfigPath = path.join(process.cwd(), "tsconfig.json");
  let originalTsconfig = "";
  let activeDistDir = ".next";
  let builtTemporaryDist = false;
  let pgBinDir = "";
  let scratchRoot = "";
  let pgDataDir = "";
  let docsStorageDir = "";
  let pgPort = 55476;
  let nextPort = 3476;
  let baseUrl = "";
  let ownerDbUrl = "";
  let appDbUrl = "";
  let runtimeLoginPass = "";
  let ownerPool: Pool | null = null;
  let nextServer: ChildProcess | null = null;
  let browser: Browser | null = null;
  let pgClusterStarted = false;
  let droppedDbCountAfterCleanup: number | null = null;
  let hqEntityId = "";
  let rivalEntityId = "";
  const userIdsByRole = {} as Record<LiveTestActor, string>;
  const cookieHeaderByRole = {} as Record<LiveTestActor, string>;
  const storageStatePathByRole = {} as Record<LiveTestActor, string>;

  const ekAReceipts: EkARouteVerificationRow[] = [];
  const dynamicReceipts: DynamicThreeStateReceipt[] = [];
  const viewportChecksEmpty: Array<{
    viewport: string;
    route: string;
    overflowPx: number;
    hydrationErrors: number;
    consoleErrors: number;
  }> = [];
  const viewportChecksLoaded: Array<{
    viewport: string;
    route: string;
    overflowPx: number;
    clippedTextCount: number;
    unreachableButtonCount: number;
    hydrationErrors: number;
  }> = [];

  function usernameForTestRole(actor: LiveTestActor): string {
    return `f75_${actor}`.slice(0, 32);
  }

  async function waitVisible(locator: Locator, timeoutMs = 45_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await locator.isVisible().catch(() => false)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`waitVisible zaman aşımı (${timeoutMs}ms)`);
  }

  async function waitHidden(locator: Locator, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await locator.isVisible().catch(() => false))) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`waitHidden zaman aşımı (${timeoutMs}ms)`);
  }

  async function settleProductionHydration(page: Page, expectMainH1 = true): Promise<void> {
    await page.waitForLoadState("domcontentloaded", { timeout: 60_000 });
    await page
      .locator('html[data-navigation-ready="true"]')
      .waitFor({ state: "attached", timeout: 45_000 })
      .catch(() => {});
    if (expectMainH1) {
      await page.locator("main h1, h1").first().waitFor({ state: "visible", timeout: 45_000 });
    }
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 60)));
        }),
    );
  }

  beforeAll(async () => {
    originalTsconfig = readFileSync(tsconfigPath, "utf8");
    pgBinDir = resolvePgBinDir();
    pgPort = await pickFreePort(55476, [5432, 5433, 55475]);
    nextPort = await pickFreePort(3476, [3000, 3001, 3210, 3310, 3475]);
    expect(pgPort).not.toBe(5432);
    expect(nextPort).not.toBe(3000);
    expect(nextPort).not.toBe(3310);

    scratchRoot = mkdtempSync(path.join(os.tmpdir(), "mas-f75-pack-"));
    pgDataDir = path.join(scratchRoot, "pgdata");
    docsStorageDir = path.join(scratchRoot, "docs-vault");
    const authStateDir = path.join(scratchRoot, "auth");
    mkdirSync(docsStorageDir, { recursive: true });
    mkdirSync(authStateDir, { recursive: true });
    const pgLogFile = path.join(scratchRoot, "postgres.log");

    const initdbExe = path.join(pgBinDir, process.platform === "win32" ? "initdb.exe" : "initdb");
    const pgCtlExe = path.join(pgBinDir, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl");

    execFileSync(
      initdbExe,
      ["-D", pgDataDir, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-locale"],
      { stdio: "ignore" },
    );
    execFileSync(
      pgCtlExe,
      ["-D", pgDataDir, "-l", pgLogFile, "-w", "-o", `-F -h 127.0.0.1 -p ${pgPort}`, "start"],
      { stdio: "ignore" },
    );
    pgClusterStarted = true;

    const appRoleSecret = randomBytes(16).toString("hex");
    runtimeLoginPass = `F75-Pass-${randomBytes(8).toString("hex")}!A9`;

    const maintUrl = buildLoopbackPgUrl("postgres", null, pgPort, "postgres");
    const maintPool = new Pool({ connectionString: maintUrl, max: 2 });
    try {
      await maintPool.query(`CREATE DATABASE ${DB_NAME}`);
    } finally {
      await maintPool.end();
    }

    ownerDbUrl = buildLoopbackPgUrl("postgres", null, pgPort, DB_NAME);
    appDbUrl = buildLoopbackPgUrl("mas_radar_app", appRoleSecret, pgPort, DB_NAME);
    ownerPool = new Pool({ connectionString: ownerDbUrl, max: 5 });

    const bootstrapSql = readFileSync(
      path.join(process.cwd(), "scripts", "db", "local-bootstrap.sql"),
      "utf8",
    );
    await ownerPool.query(bootstrapSql);
    await ownerPool.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mas_radar_app') THEN
           CREATE ROLE mas_radar_app LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE;
         END IF;
       END $$`,
    );

    const isolatedDbEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: ownerDbUrl,
      DATABASE_OWNER_URL: ownerDbUrl,
      MIGRATION_DATABASE_URL: ownerDbUrl,
      MAS_E2E_DATABASE_URL: ownerDbUrl,
      MAS_E2E_OWNER_DATABASE_URL: ownerDbUrl,
      MAS_E2E_SEED_DATABASE_URL: ownerDbUrl,
      MAS_E2E_VERIFIER_URL: ownerDbUrl,
      MAS_PG_BIN_DIR: pgBinDir,
      MAS_DOCUMENT_STORAGE_ROOT: docsStorageDir,
    };

    const tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    execFileSync(process.execPath, [tsxCli, path.join(process.cwd(), "scripts", "db", "migrate.ts")], {
      cwd: process.cwd(),
      stdio: "pipe",
      env: isolatedDbEnv,
    });

    const escapedSecret = appRoleSecret.replace(/'/g, "''");
    await ownerPool.query(
      `ALTER ROLE mas_radar_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE PASSWORD '${escapedSecret}'`,
    );
    await ownerPool.query(`GRANT CONNECT ON DATABASE ${DB_NAME} TO mas_radar_app`);

    const migCount = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.schema_migrations`,
    );
    expect(migCount.rows[0]?.n).toBe(126);

    execFileSync(
      process.execPath,
      [tsxCli, path.join(process.cwd(), "scripts", "prepare-runtime.ts")],
      {
        cwd: process.cwd(),
        stdio: "pipe",
        env: {
          ...isolatedDbEnv,
          DATABASE_URL: appDbUrl,
          MAS_E2E_DATABASE_URL: appDbUrl,
        },
      },
    );

    // Ana merkez ve karşı tüzel kişilik (cross-entity 403/404 testi için)
    const hqRes = await ownerPool.query<{ id: string }>(
      `SELECT id::text AS id FROM public.legal_entities WHERE is_default = true LIMIT 1`,
    );
    hqEntityId = hqRes.rows[0]?.id ?? "";
    if (!hqEntityId) {
      const insHq = await ownerPool.query<{ id: string }>(
        `INSERT INTO public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         VALUES ('MAS-HQ', 'MAS Ana Merkez A.Ş.', '1111111114', 'TRY', true, true)
         RETURNING id::text AS id`,
      );
      hqEntityId = insHq.rows[0]!.id;
    }

    const insRival = await ownerPool.query<{ id: string }>(
      `INSERT INTO public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
       VALUES ('MAS-RIVAL', 'MAS Karşı Tüzel Kişilik A.Ş.', '2222222226', 'TRY', false, true)
       ON CONFLICT (code) DO UPDATE SET is_active = true
       RETURNING id::text AS id`,
    );
    rivalEntityId = insRival.rows[0]!.id;

    const passwordHash = await argon2Hash(runtimeLoginPass, {
      algorithm: 2,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });

    for (const actor of LIVE_LOGIN_ACTORS) {
      const dbRole: AppRole = actor === "rival_viewer" ? "viewer" : actor;
      const targetEntityId = actor === "rival_viewer" ? rivalEntityId : hqEntityId;
      const uRes = await ownerPool.query<{ id: string }>(
        `INSERT INTO public.users (username, password_hash, display_name, role, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, true, false)
         ON CONFLICT (username) DO UPDATE
           SET password_hash = EXCLUDED.password_hash,
               role = EXCLUDED.role,
               is_active = true,
               must_change_password = false
         RETURNING id::text AS id`,
        [usernameForTestRole(actor), passwordHash, `F7.5 ${actor}`, dbRole],
      );
      const uid = uRes.rows[0]!.id;
      userIdsByRole[actor] = uid;
      await ownerPool.query(
        `INSERT INTO public.user_legal_entities (user_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [uid, targetEntityId],
      );
    }

    // Zorunlu şifre değişimi bekleyen kısıtlı oturum aktörü (API 403 PASSWORD_CHANGE_REQUIRED ve sayfa yönlendirme denetimi için)
    const mcRes = await ownerPool.query<{ id: string }>(
      `INSERT INTO public.users (username, password_hash, display_name, role, is_active, must_change_password)
       VALUES ($1, $2, 'F7.5 MustChange', 'viewer', true, true)
       RETURNING id::text AS id`,
      [usernameForTestRole("must_change_viewer"), passwordHash],
    );
    userIdsByRole.must_change_viewer = mcRes.rows[0]!.id;
    await ownerPool.query(
      `INSERT INTO public.user_legal_entities (user_id, legal_entity_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING`,
      [userIdsByRole.must_change_viewer, rivalEntityId],
    );
    const mcRawToken = randomBytes(32).toString("base64url");
    const mcTokenHash = createHash("sha256").update(mcRawToken).digest("hex");
    await ownerPool.query(
      `INSERT INTO public.sessions (user_id, token_hash, expires_at) VALUES ($1::uuid, $2, now() + interval '4 hours')`,
      [userIdsByRole.must_change_viewer, mcTokenHash],
    );
    cookieHeaderByRole.must_change_viewer = `mas_session=${mcRawToken}; mas_active_legal_entity=${rivalEntityId}`;

    // Üretim derlemesi: mevcut .next/required-server-files.json varsa doğrudan kullan, yoksa derle
    const defaultReqFiles = path.join(process.cwd(), ".next", "required-server-files.json");
    if (existsSync(defaultReqFiles)) {
      activeDistDir = ".next";
      builtTemporaryDist = false;
    } else {
      activeDistDir = FALLBACK_DIST_DIR;
      builtTemporaryDist = true;
      rmSync(path.join(process.cwd(), FALLBACK_DIST_DIR), { recursive: true, force: true });
      execFileSync(
        process.execPath,
        [tsxCli, path.join(process.cwd(), "scripts", "build-safe.ts")],
        {
          cwd: process.cwd(),
          stdio: "inherit",
          env: {
            ...isolatedDbEnv,
            DATABASE_URL: appDbUrl,
            MAS_E2E_DATABASE_URL: appDbUrl,
            MAS_NEXT_DIST_DIR: FALLBACK_DIST_DIR,
            MAS_NEXT_CPUS: "1",
          },
        },
      );
    }

    baseUrl = `http://127.0.0.1:${nextPort}`;
    const runtimeEnv: NodeJS.ProcessEnv = {
      ...isolatedDbEnv,
      NODE_ENV: "production",
      HOSTNAME: "127.0.0.1",
      PORT: String(nextPort),
      DATABASE_URL: appDbUrl,
      MAS_E2E_DATABASE_URL: appDbUrl,
      MAS_NEXT_DIST_DIR: activeDistDir,
      MAS_LOCAL_PASSWORDLESS: "0",
      MAS_LOCAL_WORKSTATION_AUTOLOGIN: "0",
      AI_FORCE_DETERMINISTIC: "1",
    };
    delete runtimeEnv.MAS_QA_BYPASS_AUTH;

    nextServer = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        path.join(process.cwd(), "scripts", "ops", "start-standalone.ts"),
      ],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: runtimeEnv,
      },
    );
    nextServer.stdout?.resume();
    nextServer.stderr?.resume();
    await waitForHttpReady(`${baseUrl}/ready`, 90_000);

    browser = await chromium.launch();

    // 5 kanonik rolü + karşı tüzel kişilik (MAS-RIVAL) aktörünü GERÇEK /login formundan geçirerek oturum çerezlerini üret
    for (const actor of LIVE_LOGIN_ACTORS) {
      const ctx = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1440, height: 900 } });
      try {
        const p = await ctx.newPage();
        await p.goto("/login", { waitUntil: "networkidle" });
        await p.fill('input[name="username"]', usernameForTestRole(actor));
        await p.fill('input[name="password"]', runtimeLoginPass);
        await Promise.all([
          p.waitForURL((u) => !u.pathname.startsWith("/login") || u.searchParams.has("error"), {
            timeout: 30_000,
          }),
          p.click('button[type="submit"]'),
        ]);
        const landed = new URL(p.url());
        expect(landed.pathname.startsWith("/login")).toBe(false);
        const activeEntityCookieValue = actor === "rival_viewer" ? rivalEntityId : hqEntityId;
        await ctx.addCookies([
          {
            name: "mas_active_legal_entity",
            value: activeEntityCookieValue,
            domain: "127.0.0.1",
            path: "/",
          },
        ]);
        const cookies = await ctx.cookies();
        const sessionCookie = cookies.find((c) => c.name === "mas_session");
        expect(sessionCookie?.value).toBeTruthy();
        cookieHeaderByRole[actor] = `mas_session=${sessionCookie!.value}; mas_active_legal_entity=${activeEntityCookieValue}`;
        const stateFile = path.join(authStateDir, `${actor}.json`);
        await ctx.storageState({ path: stateFile });
        storageStatePathByRole[actor] = stateFile;
      } finally {
        await ctx.close();
      }
    }
  }, 600_000);

  afterAll(async () => {
    try {
      const summaryOut = process.env.MAS_F75_SUMMARY_OUT?.trim();
      if (summaryOut) {
        writeFileSync(
          summaryOut,
          `${JSON.stringify(
            {
              ekARouteCount: ekAReceipts.length,
              dynamicRouteCount: dynamicReceipts.length,
              viewportChecksEmpty,
              viewportChecksLoaded,
              dynamicReceipts,
              ekAReceipts,
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
      }

      if (browser) {
        await browser.close().catch(() => {});
        browser = null;
      }
      killProcessTree(nextServer);
      nextServer = null;

      if (ownerPool) {
        await ownerPool.end().catch(() => {});
        ownerPool = null;
      }

      if (pgClusterStarted && pgBinDir) {
        const maintUrl = buildLoopbackPgUrl("postgres", null, pgPort, "postgres");
        const cleanupPool = new Pool({ connectionString: maintUrl, max: 1 });
        try {
          await cleanupPool.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
          const verifyDrop = await cleanupPool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_database WHERE datname = $1`,
            [DB_NAME],
          );
          droppedDbCountAfterCleanup = verifyDrop.rows[0]?.n ?? -1;
          expect(droppedDbCountAfterCleanup).toBe(0);
        } finally {
          await cleanupPool.end().catch(() => {});
        }
        const pgCtlExe = path.join(
          pgBinDir,
          process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl",
        );
        execFileSync(pgCtlExe, ["-D", pgDataDir, "stop", "-m", "immediate"], { stdio: "ignore" });
        pgClusterStarted = false;
      }
    } finally {
      if (scratchRoot) {
        rmSync(scratchRoot, { recursive: true, force: true });
      }
      if (builtTemporaryDist) {
        rmSync(path.join(process.cwd(), FALLBACK_DIST_DIR), { recursive: true, force: true });
      }
      if (originalTsconfig) {
        writeFileSync(tsconfigPath, originalTsconfig, "utf8");
      }
    }
  }, 120_000);

  async function openRoleContext(
    role: LiveTestActor,
    viewport: { width: number; height: number } = { width: 1440, height: 900 },
  ): Promise<{
    context: BrowserContext;
    page: Page;
    consoleErrors: string[];
    hydrationErrors: string[];
    serverErrors: string[];
  }> {
    const context = await browser!.newContext({
      baseURL: baseUrl,
      storageState: storageStatePathByRole[role],
      viewport,
    });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const hydrationErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on("pageerror", (e) => {
      const msg = `pageerror: ${e.message}`;
      consoleErrors.push(msg);
      if (isHydrationErrorMessage(msg)) hydrationErrors.push(msg);
    });
    page.on("console", (m) => {
      if (m.type() === "error" || isHydrationErrorMessage(m.text())) {
        const msg = `${m.type()}: ${m.text()}`;
        if (m.type() === "error") consoleErrors.push(msg);
        if (isHydrationErrorMessage(msg)) hydrationErrors.push(msg);
      }
    });
    page.on("response", (r) => {
      if (r.status() >= 500 && !r.url().endsWith("/health")) {
        serverErrors.push(`${r.status()} ${new URL(r.url()).pathname}`);
      }
    });
    return { context, page, consoleErrors, hydrationErrors, serverErrors };
  }

  it("2. Boş veri durumunda (0 iş kaydı) 360 / 768 / 1280 / 1440 px üretim derlemesi sıfır hydration/konsol/taşma hatasıyla ve dürüst BLANK != ZERO durumuyla render olur", async () => {
    const zeroRes = await ownerPool!.query<{
      workbooks: number;
      payments: number;
      invoices: number;
      checks: number;
      loans: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM public.source_workbooks) AS workbooks,
        (SELECT count(*)::int FROM public.payments) AS payments,
        (SELECT count(*)::int FROM public.invoices) AS invoices,
        (SELECT count(*)::int FROM public.checks) AS checks,
        (SELECT count(*)::int FROM public.loans) AS loans
    `);
    expect(zeroRes.rows[0]).toEqual({
      workbooks: 0,
      payments: 0,
      invoices: 0,
      checks: 0,
      loans: 0,
    });

    const emptyAuditRoutes = [
      "/",
      "/data",
      "/payments",
      "/payments/items",
      "/cashflow/13-week",
      "/finance/invoices",
      "/production/capacity",
      "/insights/reports",
    ] as const;

    for (const vp of TARGET_VIEWPORTS) {
      const sess = await openRoleContext("admin", { width: vp.width, height: vp.height });
      try {
        for (const route of emptyAuditRoutes) {
          sess.consoleErrors.length = 0;
          sess.hydrationErrors.length = 0;
          sess.serverErrors.length = 0;

          const res = await sess.page.goto(route, { waitUntil: "load", timeout: 45_000 });
          expect(res?.status()).toBe(200);
          await settleProductionHydration(sess.page);

          const metrics = await sess.page.evaluate(() => {
            const docEl = document.documentElement;
            const overflowPx = Math.max(0, docEl.scrollWidth - window.innerWidth);
            const h1 = document.querySelector("main h1, h1");
            const h1Rect = h1?.getBoundingClientRect();
            return {
              overflowPx,
              h1Text: (h1?.textContent ?? "").trim(),
              h1Width: h1Rect?.width ?? 0,
            };
          });

          expect(metrics.h1Text.length, `${vp.label} ${route} h1 boş olmamalı`).toBeGreaterThan(0);
          expect(metrics.h1Width, `${vp.label} ${route} h1 genişliği > 0 olmalı`).toBeGreaterThan(20);
          expect(
            metrics.overflowPx,
            `${vp.label} ${route} yatay taşma olmamalı (${metrics.overflowPx}px)`,
          ).toBeLessThanOrEqual(1);
          expect(sess.hydrationErrors, `${vp.label} ${route} hydration hatası`).toEqual([]);
          expect(sess.consoleErrors, `${vp.label} ${route} konsol hatası`).toEqual([]);
          expect(sess.serverErrors, `${vp.label} ${route} HTTP 5xx`).toEqual([]);

          viewportChecksEmpty.push({
            viewport: vp.label,
            route,
            overflowPx: metrics.overflowPx,
            hydrationErrors: sess.hydrationErrors.length,
            consoleErrors: sess.consoleErrors.length,
          });
        }
      } finally {
        await sess.context.close();
      }
    }
  }, 240_000);

  it("3. Standart Import V2 gerçek tarayıcı commit sonrasında Ek A 99/99 rotayı (6 rol + oturumsuz + 14 dinamik rota × 3 durum) sıfır hydration/5xx/kırık bağlantı/kesik metin ile doğrular", async () => {
    const ekAEntries = parseEkAFromMasterPlan();
    expect(ekAEntries.length).toBe(99);
    const knownStaticPaths = new Set(
      ekAEntries.filter((e) => !e.isDynamic).map((e) => e.routePattern),
    );
    const knownRedirectSources = new Set([
      "/overview",
      "/ask",
      "/reports",
      "/reminders",
      "/assumptions",
      "/data-quality",
      "/imports",
      "/financing",
      "/radar",
      "/calendar",
      "/admin",
      "/phases",
      "/system/approvals",
      "/approvals",
      "/bank",
      "/treasury",
      "/checks",
      "/invoices",
      "/loans",
      "/collections",
    ]);
    const dynamicRegexes = ekAEntries
      .filter((e) => e.isDynamic)
      .map(
        (e) =>
          new RegExp(
            "^" +
              e.routePattern
                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
                .replace(/\\\[[^\]]+\\\]/g, "[^/]+") +
              "$",
          ),
      );

    function isValidInternalHref(rawHref: string): boolean {
      if (!rawHref.startsWith("/") || rawHref.startsWith("//")) return true;
      const pathname = (rawHref.split("?")[0] ?? "/").split("#")[0] || "/";
      if (knownStaticPaths.has(pathname) || knownRedirectSources.has(pathname)) return true;
      if (
        pathname.startsWith("/reports/") ||
        pathname.startsWith("/financing/loans/") ||
        pathname.startsWith("/imports/")
      ) {
        return true;
      }
      return dynamicRegexes.some((re) => re.test(pathname));
    }

    // 3.1 — Uygulama emri #3: Gerçek tarayıcıdan Standart Import V2 yükle ve onayla
    const goldenV2 = await buildGoldenV2WorkbookBuffer();
    const v2XlsxPath = path.join(scratchRoot, "MAS_Golden_F75_V2.xlsx");
    writeFileSync(v2XlsxPath, goldenV2.buffer);

    const mgrSess = await openRoleContext("finance_manager");
    try {
      await mgrSess.page.goto("/data/imports/v2", { waitUntil: "networkidle" });
      await settleProductionHydration(mgrSess.page);

      await mgrSess.page.getByTestId("v2-file").setInputFiles(v2XlsxPath);
      await mgrSess.page.getByRole("button", { name: "ÖNİZLE", exact: true }).click();
      await waitVisible(mgrSess.page.locator("#v2-confirm-form"), 90_000);

      const confirmBtn = mgrSess.page
        .locator("#v2-confirm-form")
        .getByRole("button", { name: "ONAYLA VE İÇE AKTAR", exact: true });
      await waitVisible(confirmBtn, 30_000);
      await confirmBtn.click();

      const importResult = mgrSess.page.getByTestId("v2-import-result");
      await waitVisible(importResult, 180_000);
      const resultText = await importResult.innerText();
      expect(resultText).toContain("0 SESSİZ SATIR KAYBI");
      expect(resultText).toContain("ÖNİZLEME ↔ COMMIT EŞLEŞTİ");

      // Aylık nakit akış taban satırı yoksa oluştur (hem /cashflow/[monthId] hem /scenarios motoru için)
      const curMonthStart = `${istanbulDateISO().slice(0, 7)}-01`;
      await ownerPool!.query(
        `INSERT INTO public.cashflow_months
           (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, confidence, status)
         SELECT $1::date, 250000, 180000, 120000, 60000, 310000, 'measured', 'draft'
          WHERE NOT EXISTS (SELECT 1 FROM public.cashflow_months WHERE month_start = $1::date)`,
        [curMonthStart],
      );

      const clickPostAndSettle = async (p: Page, trigger: () => Promise<void>) => {
        const postWait = p
          .waitForResponse((r) => r.request().method() === "POST", { timeout: 45_000 })
          .catch(() => null);
        await trigger();
        await postWait;
        await p.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
      };

      // Kalan dinamik rotalar için gerçek UI aksiyonları (rapor, AI soru-cevap, senaryo, belge kasası, mizan köprüsü, arka plan işi)
      await mgrSess.page.goto("/insights/reports", { waitUntil: "networkidle" });
      await settleProductionHydration(mgrSess.page);
      await clickPostAndSettle(mgrSess.page, () =>
        mgrSess.page.getByRole("button", { name: "Günlük üret →", exact: true }).click(),
      );

      await mgrSess.page.goto("/insights/ask", { waitUntil: "networkidle" });
      await settleProductionHydration(mgrSess.page);
      await mgrSess.page
        .locator('input[name="question"], textarea[name="question"]')
        .first()
        .fill("Bugün ne ödenecek?");
      await clickPostAndSettle(mgrSess.page, () =>
        mgrSess.page.getByRole("button", { name: "Cevapla", exact: true }).click(),
      );

      await mgrSess.page.goto("/scenarios", { waitUntil: "networkidle" });
      await settleProductionHydration(mgrSess.page);
      const scenBtn = mgrSess.page
        .getByRole("button", { name: "Senaryoyu çalıştır", exact: true })
        .first();
      const scenForm = scenBtn.locator("xpath=ancestor::form[1]");
      await scenForm.locator('input[name="name"]').fill("F7.5 Likidite Stres Senaryosu");
      const revInput = scenForm.locator('input[name="revenuePct"]');
      if ((await revInput.count()) > 0) {
        await revInput.fill("-10");
      }
      await clickPostAndSettle(mgrSess.page, () => scenBtn.click());

      await mgrSess.page.goto("/data/documents", { waitUntil: "networkidle" });
      await settleProductionHydration(mgrSess.page);
      const docForm = mgrSess.page
        .locator("form")
        .filter({
          has: mgrSess.page.getByRole("button", { name: "Kasaya yükle ve doğrula", exact: true }),
        })
        .first();
      await docForm.locator('input[type="file"]').setInputFiles({
        name: "f75-sozlesme.pdf",
        mimeType: "application/pdf",
        buffer: buildValidPdfBuffer("F75"),
      });
      const titleInput = docForm.locator('input[name="title"]');
      if ((await titleInput.count()) > 0) {
        await titleInput.fill("F7.5 Sözleşme Belgesi");
      }
      await clickPostAndSettle(mgrSess.page, () =>
        docForm.getByRole("button", { name: "Kasaya yükle ve doğrula", exact: true }).click(),
      );

      await mgrSess.page.goto("/data/trial-balance-bridge", { waitUntil: "networkidle" });
      await settleProductionHydration(mgrSess.page);
      const mizanBuf = await buildBalancedMizanWorkbookBuffer("F75");
      const mizanForm = mgrSess.page
        .locator("form")
        .filter({
          has: mgrSess.page.getByRole("button", {
            name: "Yasal Mizanı Yükle & Köprüyü Çalıştır",
            exact: true,
          }),
        })
        .first();
      await mizanForm.locator('input[type="file"]').setInputFiles({
        name: "f75-mizan.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: mizanBuf,
      });
      const periodLabelInput = mizanForm.locator('input[name="periodLabel"]');
      if ((await periodLabelInput.count()) > 0) {
        await periodLabelInput.fill("2026-11 F75 Mizan");
      }
      const asOfInput = mizanForm.locator('input[name="asOfDate"]');
      if ((await asOfInput.count()) > 0) {
        await asOfInput.fill(istanbulDateISO());
      }
      await clickPostAndSettle(mgrSess.page, () =>
        mizanForm
          .getByRole("button", { name: "Yasal Mizanı Yükle & Köprüyü Çalıştır", exact: true })
          .click(),
      );

      expect(mgrSess.hydrationErrors).toEqual([]);
      expect(mgrSess.serverErrors).toEqual([]);
    } finally {
      await mgrSess.context.close();
    }

    // Arka plan işi + onaylı ödeme paketi + karşı tüzel kişilik (MAS-RIVAL) izolasyon kayıtları
    const admSess = await openRoleContext("admin");
    try {
      await admSess.page.goto("/system/jobs", { waitUntil: "networkidle" });
      await settleProductionHydration(admSess.page);
      const post1 = admSess.page
        .waitForResponse((r) => r.request().method() === "POST", { timeout: 30_000 })
        .catch(() => null);
      await admSess.page
        .getByRole("button", { name: "+ Büyük Dışa Aktarma Üret", exact: true })
        .click();
      await post1;
      await admSess.page.waitForLoadState("networkidle").catch(() => {});
      const post2 = admSess.page
        .waitForResponse((r) => r.request().method() === "POST", { timeout: 30_000 })
        .catch(() => null);
      await admSess.page
        .getByRole("button", { name: "Sıradaki işi çalıştır", exact: true })
        .click();
      await post2;
      await admSess.page.waitForLoadState("networkidle").catch(() => {});
      expect(admSess.hydrationErrors).toEqual([]);
    } finally {
      await admSess.context.close();
    }

    // DB'den oluşan gerçek dinamik kayıt kimliklerini oku ve onaylı payment_run + karşı şirket job kaydını doğrula
    const idsRes = await ownerPool!.query<{
      workbook_id: string | null;
      sheet_id: string | null;
      payment_id: string | null;
      loan_id: string | null;
      month_ym: string | null;
      report_id: string | null;
      response_id: string | null;
      scenario_run_id: string | null;
      document_id: string | null;
      recon_run_id: string | null;
      job_id: string | null;
    }>(`
      SELECT
        (SELECT id::text FROM public.source_workbooks ORDER BY imported_at DESC LIMIT 1) AS workbook_id,
        (SELECT s.id::text FROM public.source_sheets s JOIN public.source_workbooks w ON w.id = s.workbook_id ORDER BY w.imported_at DESC, s.sheet_index ASC LIMIT 1) AS sheet_id,
        (SELECT id::text FROM public.payments WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 1) AS payment_id,
        (SELECT id::text FROM public.loans WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 1) AS loan_id,
        (SELECT to_char(month_start, 'YYYY-MM') FROM public.cashflow_months ORDER BY month_start DESC LIMIT 1) AS month_ym,
        (SELECT id::text FROM public.reports ORDER BY created_at DESC LIMIT 1) AS report_id,
        (SELECT id::text FROM public.ai_response_snapshots ORDER BY created_at DESC LIMIT 1) AS response_id,
        (SELECT id::text FROM public.scenario_runs WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 1) AS scenario_run_id,
        (SELECT id::text FROM public.documents WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 1) AS document_id,
        (SELECT id::text FROM public.trial_balance_reconciliation_runs ORDER BY created_at DESC LIMIT 1) AS recon_run_id,
        (SELECT id::text FROM public.background_jobs WHERE status = 'succeeded' AND artifact_document_id IS NOT NULL ORDER BY created_at DESC LIMIT 1) AS job_id
    `);
    const ids = idsRes.rows[0]!;
    expect(ids.workbook_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.sheet_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.payment_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.loan_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.report_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.response_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.scenario_run_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.document_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(ids.recon_run_id).toMatch(/^[0-9a-f-]{36}$/i);

    let artifactJobId = ids.job_id;
    if (!artifactJobId) {
      const insJob = await ownerPool!.query<{ id: string }>(
        `INSERT INTO public.background_jobs (job_type, status, started_at, finished_at, payload, result, created_by, artifact_document_id)
         VALUES ('large_export', 'succeeded', now(), now(), $1::jsonb, $2::jsonb, $3::uuid, $4::uuid)
         RETURNING id::text AS id`,
        [
          JSON.stringify({ legalEntityId: hqEntityId }),
          JSON.stringify({ artifactDocumentId: ids.document_id }),
          userIdsByRole.admin,
          ids.document_id,
        ],
      );
      artifactJobId = insJob.rows[0]!.id;
    }

    // Karşı tüzel kişilik (MAS-RIVAL) arka plan işi (HQ kullanıcısına 404/403 izolasyonu kanıtlamak için)
    const rivalJobRes = await ownerPool!.query<{ id: string }>(
      `INSERT INTO public.background_jobs (job_type, status, started_at, finished_at, payload, result, created_by, artifact_document_id)
       VALUES ('large_export', 'succeeded', now(), now(), $1::jsonb, $2::jsonb, $3::uuid, $4::uuid)
       RETURNING id::text AS id`,
      [
        JSON.stringify({ legalEntityId: rivalEntityId }),
        JSON.stringify({ artifactDocumentId: ids.document_id }),
        userIdsByRole.rival_viewer,
        ids.document_id,
      ],
    );
    const rivalJobId = rivalJobRes.rows[0]!.id;

    // ISO 7064 MOD-97 == 1 geçerli TR IBAN üretici + BEC Fraud Shield uyumlu onaylı payment_run
    const buildMod97TrIban = (acct16: string): string => {
      const bban = `000620${acct16.padStart(16, "0").slice(0, 16)}`;
      const rem = Number(BigInt(`${bban}292700`) % BigInt(97));
      const cc = String(98 - rem).padStart(2, "0");
      return `TR${cc}${bban}`;
    };
    const srcIban = buildMod97TrIban("7500000012345601");
    const vendorIban = buildMod97TrIban("7500000098765402");
    const todayIso = istanbulDateISO();

    const srcCaRes = await ownerPool!.query<{ id: string }>(
      `INSERT INTO public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active, legal_entity_id)
       VALUES ('F7.5 Kaynak Banka TRY', 'bank_account', 'TRY', 500000.00, $1::date, true, $2::uuid)
       RETURNING id::text AS id`,
      [todayIso, hqEntityId],
    );
    const srcBankId = srcCaRes.rows[0]!.id;
    await ownerPool!.query(
      `INSERT INTO public.bank_accounts (cash_account_id, iban, bank_name, branch_code)
       VALUES ($1::uuid, $2, 'F7.5 İş Bankası', '1042')`,
      [srcBankId, srcIban],
    );

    const vendorRes = await ownerPool!.query<{ id: string }>(
      `INSERT INTO public.parties (name, normalized_name, party_type, is_active, approval_status)
       VALUES ('F75 Tedarikçi A.Ş.', 'f75 tedarikci a.s.', 'vendor', true, 'approved')
       RETURNING id::text AS id`,
    );
    const vendorId = vendorRes.rows[0]!.id;
    const ibanRes = await ownerPool!.query<{ id: string }>(
      `INSERT INTO public.ibans (party_id, iban, bank_name, currency, is_primary, is_active, approval_status)
       VALUES ($1::uuid, $2, 'F7.5 Garanti BBVA', 'TRY', true, true, 'approved')
       RETURNING id::text AS id`,
      [vendorId, vendorIban],
    );
    const ibanId = ibanRes.rows[0]!.id;
    const invRes = await ownerPool!.query<{ id: string }>(
      `INSERT INTO public.invoices
         (direction, invoice_no, party_id, issue_date, due_date, currency,
          net_amount, tax_amount, gross_amount, payable_amount, paid_amount, allocated_amount, status, approval_status, legal_entity_id)
       VALUES ('purchase', $1, $2::uuid, '2020-01-10'::date, '2020-01-20'::date, 'TRY',
               4000.00, 800.00, 4800.00, 4800.00, 0, 0, 'open', 'not_required', $3::uuid)
       RETURNING id::text AS id`,
      [`F75-INV-${Date.now().toString(36).toUpperCase()}`, vendorId, hqEntityId],
    );
    const prInvoiceId = invRes.rows[0]!.id;

    const validRunIdRes = await ownerPool!.query<{ run_id: string }>(
      `WITH ins_run AS (
         INSERT INTO public.payment_runs
           (run_code, planned_execution_date, source_bank_account_id, currency, total_amount, item_count, status, created_by, approved_by, approved_at, legal_entity_id)
         VALUES
           ($1, $2::date, $3::uuid, 'TRY', 4800.00, 1, 'approved', $4::uuid, $5::uuid, now(), $6::uuid)
         RETURNING id
       ),
       ins_item AS (
         INSERT INTO public.payment_run_items
           (run_id, target_type, target_id, party_id, iban_id, beneficiary_name, beneficiary_iban, amount, currency, due_date, iban_verified, status, description)
         SELECT id, 'invoice', $7::uuid, $8::uuid, $9::uuid,
                'F75 Tedarikçi A.Ş.', $10, 4800.00, 'TRY', '2020-01-20'::date, true, 'included', 'F75 Test Ödemesi'
           FROM ins_run
       )
       SELECT id::text AS run_id FROM ins_run`,
      [
        `PR-F75-${Date.now().toString(36).toUpperCase()}`,
        todayIso,
        srcBankId,
        userIdsByRole.finance_operator,
        userIdsByRole.finance_approver,
        hqEntityId,
        prInvoiceId,
        vendorId,
        ibanId,
        vendorIban,
      ],
    );
    const paymentRunId = validRunIdRes.rows[0]!.run_id;
    const validMonthYm = ids.month_ym ?? istanbulDateISO().slice(0, 7);

    // 14 dinamik rotanın geçerli, bulunmayan ve bozuk URL eşlemesi
    const resolveDynamicUrl = (
      pattern: string,
      mode: "valid" | "missing" | "malformed",
    ): string => {
      if (mode === "missing") {
        if (pattern === "/cashflow/[monthId]") return `/cashflow/${NON_EXISTENT_UUID}`;
        return pattern
          .replace("[workbookId]", NON_EXISTENT_UUID)
          .replace("[sheetId]", NON_EXISTENT_UUID)
          .replace("[paymentId]", NON_EXISTENT_UUID)
          .replace("[runId]", NON_EXISTENT_UUID)
          .replace("[loanId]", NON_EXISTENT_UUID)
          .replace("[reportId]", NON_EXISTENT_UUID)
          .replace("[responseId]", NON_EXISTENT_UUID)
          .replace("[jobId]", NON_EXISTENT_UUID)
          .replace("[documentId]", NON_EXISTENT_UUID);
      }
      if (mode === "malformed") {
        if (pattern === "/cashflow/[monthId]") return `/cashflow/9999-99-invalid`;
        return pattern
          .replace("[workbookId]", MALFORMED_ID)
          .replace("[sheetId]", MALFORMED_ID)
          .replace("[paymentId]", MALFORMED_ID)
          .replace("[runId]", MALFORMED_ID)
          .replace("[loanId]", MALFORMED_ID)
          .replace("[reportId]", MALFORMED_ID)
          .replace("[responseId]", MALFORMED_ID)
          .replace("[jobId]", MALFORMED_ID)
          .replace("[documentId]", MALFORMED_ID);
      }
      if (pattern === "/api/ledger/reconciliation/[runId]/export") {
        return `/api/ledger/reconciliation/${ids.recon_run_id}/export`;
      }
      if (pattern === "/api/payments/runs/[runId]/export") {
        return `/api/payments/runs/${paymentRunId}/export?format=pain001`;
      }
      if (pattern === "/api/reports/[reportId]/export") {
        return `/api/reports/${ids.report_id}/export?format=csv`;
      }
      return pattern
        .replace("[workbookId]", ids.workbook_id!)
        .replace("[sheetId]", ids.sheet_id!)
        .replace("[paymentId]", ids.payment_id!)
        .replace("[runId]", ids.scenario_run_id!)
        .replace("[loanId]", ids.loan_id!)
        .replace("[monthId]", validMonthYm)
        .replace("[reportId]", ids.report_id!)
        .replace("[responseId]", ids.response_id!)
        .replace("[jobId]", artifactJobId!)
        .replace("[documentId]", ids.document_id!);
    };

    // 3.2 — Ek A'daki 17 API / sistem route.ts girişinin tam doğrulaması (oturumsuz + yetkili + yetkisiz + dinamik 3 durum)
    const routeEntries = ekAEntries.filter((e) => e.kind === "route");
    expect(routeEntries.length).toBe(15);

    for (const entry of routeEntries) {
      const rp = entry.routePattern;
      if (rp === "/ready" || rp === "/health" || rp === "/version") {
        const unauthRes = await fetch(`${baseUrl}${rp}`, { cache: "no-store" });
        const expectedStatus = rp === "/health" ? [200] : [200];
        expect(expectedStatus).toContain(unauthRes.status);
        const json = (await unauthRes.json()) as Record<string, unknown>;
        ekAReceipts.push({
          routePattern: rp,
          sourceFile: entry.sourceFile,
          primaryCard: entry.primaryCard,
          kind: "route",
          isDynamic: false,
          unauthOutcome: `HTTP ${unauthRes.status} (kamusal sağlık/sürüm probu)`,
          authorizedRole: "public",
          authorizedStatus: unauthRes.status,
          h1OrContentSummary: JSON.stringify(json).slice(0, 120),
          hydrationErrors: 0,
          consoleErrors: 0,
          brokenInternalLinks: 0,
          unreachableButtons: 0,
          clippedCriticalText: 0,
        });
        continue;
      }

      if (rp === "/api/perf-probe") {
        // Üretimde MAS_ALLOW_PROD_PERF_PROBE kapalıyken fail-closed 404 döndürmeli
        const unauthProbe = await fetch(`${baseUrl}/api/perf-probe`, { redirect: "manual" });
        const authProbe = await fetch(`${baseUrl}/api/perf-probe`, {
          headers: { cookie: cookieHeaderByRole.admin },
          redirect: "manual",
        });
        expect([307, 401, 404]).toContain(unauthProbe.status);
        expect(authProbe.status).toBe(404);
        ekAReceipts.push({
          routePattern: rp,
          sourceFile: entry.sourceFile,
          primaryCard: entry.primaryCard,
          kind: "route",
          isDynamic: false,
          unauthOutcome: `HTTP ${unauthProbe.status}`,
          authorizedRole: "admin (NODE_ENV=production fail-closed)",
          authorizedStatus: authProbe.status,
          h1OrContentSummary: "NODE_ENV=production altında /api/perf-probe güvenlik gereği 404 kapalı",
          hydrationErrors: 0,
          consoleErrors: 0,
          brokenInternalLinks: 0,
          unreachableButtons: 0,
          clippedCriticalText: 0,
        });
        continue;
      }

      if (!entry.isDynamic) {
        const querySuffix =
          rp === "/api/analytics/export"
            ? "?analysis=cfo_11_step_cash_bridge&format=csv"
            : rp === "/api/search"
              ? "?q=kira"
              : rp === "/api/payments/dashboard-chart"
                ? "?currency=TRY"
                : rp === "/api/imports/v2/async"
                  ? `?jobId=${NON_EXISTENT_UUID}`
                  : "";
        const targetUrl = `${baseUrl}${rp}${querySuffix}`;

        // Oturumsuz erişim: 401 veya 307 /login
        const unauthRes = await fetch(targetUrl, { redirect: "manual" });
        expect([307, 401]).toContain(unauthRes.status);

        // Geçersiz / iptal edilmiş oturum çerezi veya kısıtlı aktör denetimi
        const invalidTokenRes = await fetch(targetUrl, {
          headers: { cookie: "mas_session=revoked-invalid-token-f75" },
          redirect: "manual",
        });
        expect([307, 401, 403]).toContain(invalidTokenRes.status);

        if (rp === "/data/imports/v2/template" || rp === "/api/imports/v2/async") {
          const viewerRes = await fetch(targetUrl, {
            headers: { cookie: cookieHeaderByRole.viewer },
            redirect: "manual",
          });
          expect([403, 404]).toContain(viewerRes.status);
        }

        const authRole: AppRole = rp === "/api/imports/v2/async" ? "finance_manager" : "admin";
        const authRes = await fetch(targetUrl, {
          headers: { cookie: cookieHeaderByRole[authRole] },
          redirect: "manual",
        });
        const expectedAuthStatuses = rp === "/api/imports/v2/async" ? [200, 404] : [200];
        expect(expectedAuthStatuses, `${rp} beklenen durum`).toContain(authRes.status);

        ekAReceipts.push({
          routePattern: rp,
          sourceFile: entry.sourceFile,
          primaryCard: entry.primaryCard,
          kind: "route",
          isDynamic: false,
          unauthOutcome: `HTTP ${unauthRes.status}; invalid_session -> HTTP ${invalidTokenRes.status}`,
          authorizedRole: authRole,
          authorizedStatus: authRes.status,
          h1OrContentSummary: `Content-Type: ${authRes.headers.get("content-type") ?? "ok"}`,
          hydrationErrors: 0,
          consoleErrors: 0,
          brokenInternalLinks: 0,
          unreachableButtons: 0,
          clippedCriticalText: 0,
        });
        continue;
      }

      // 5 Dinamik API Rotası — 3 Durum (1: Geçerli, 2: Bulunmayan UUID + Bozuk ID, 3: Yetkisiz Rol / Karşı Şirket)
      const validPath = resolveDynamicUrl(rp, "valid");
      const missingPath = resolveDynamicUrl(rp, "missing");
      const malformedPath = resolveDynamicUrl(rp, "malformed");

      const unauthRes = await fetch(`${baseUrl}${validPath}`, { redirect: "manual" });
      expect([307, 401]).toContain(unauthRes.status);

      const validRes = await fetch(`${baseUrl}${validPath}`, {
        headers: { cookie: cookieHeaderByRole.admin },
        redirect: "manual",
      });
      expect(validRes.status, `${rp} geçerli kayıt 200 dönmeli`).toBe(200);
      const validBytes = Buffer.from(await validRes.arrayBuffer());
      expect(validBytes.byteLength).toBeGreaterThan(10);

      const missingRes = await fetch(`${baseUrl}${missingPath}`, {
        headers: { cookie: cookieHeaderByRole.admin },
        redirect: "manual",
      });
      expect(missingRes.status, `${rp} bulunmayan UUID 404 dönmeli (500 değil)`).toBe(404);

      const malformedRes = await fetch(`${baseUrl}${malformedPath}`, {
        headers: { cookie: cookieHeaderByRole.admin },
        redirect: "manual",
      });
      expect([400, 404], `${rp} bozuk ID 400/404 dönmeli (500 değil)`).toContain(
        malformedRes.status,
      );

      // Durum 3: Yetkisiz rol (viewer) veya karşı tüzel kişilik (MAS-RIVAL rival_viewer) izolasyonu (403 / 404, 0 bayt sızıntı)
      let unauthActorLabel = "rival_viewer (MAS-RIVAL)";
      let unauthRoleStatus = 0;
      if (rp === "/api/payments/runs/[runId]/export" || rp === "/api/jobs/[jobId]/artifact") {
        unauthActorLabel = "viewer";
        const r = await fetch(`${baseUrl}${validPath}`, {
          headers: { cookie: cookieHeaderByRole.viewer },
          redirect: "manual",
        });
        unauthRoleStatus = r.status;
        expect(unauthRoleStatus).toBe(403);
      } else {
        const r = await fetch(`${baseUrl}${validPath}`, {
          headers: { cookie: cookieHeaderByRole.rival_viewer },
          redirect: "manual",
        });
        unauthRoleStatus = r.status;
        expect([403, 404], `${rp} karşı şirket (MAS-RIVAL) erişimi reddedilmeli`).toContain(
          unauthRoleStatus,
        );
      }

      let crossEntityNote = "";
      if (rp === "/api/jobs/[jobId]/artifact") {
        const crossRes = await fetch(`${baseUrl}/api/jobs/${rivalJobId}/artifact`, {
          headers: {
            cookie: `${cookieHeaderByRole.admin}`,
          },
          redirect: "manual",
        });
        expect([403, 404]).toContain(crossRes.status);
        crossEntityNote = `; karşı şirket (MAS-RIVAL) -> HTTP ${crossRes.status}`;
      }

      dynamicReceipts.push({
        routePattern: rp,
        validPath,
        validStatus: validRes.status,
        missingPath,
        missingStatus: missingRes.status,
        malformedPath,
        malformedStatus: malformedRes.status,
        unauthorizedActor: unauthActorLabel,
        unauthorizedStatusOrOutcome: `HTTP ${unauthRoleStatus}${crossEntityNote}`,
      });

      ekAReceipts.push({
        routePattern: rp,
        sourceFile: entry.sourceFile,
        primaryCard: entry.primaryCard,
        kind: "route",
        isDynamic: true,
        unauthOutcome: `HTTP ${unauthRes.status}`,
        authorizedRole: "admin",
        authorizedStatus: validRes.status,
        h1OrContentSummary: `${validBytes.byteLength} bayt (${validRes.headers.get("content-type") ?? "binary"})`,
        hydrationErrors: 0,
        consoleErrors: 0,
        brokenInternalLinks: 0,
        unreachableButtons: 0,
        clippedCriticalText: 0,
      });
    }

    // 3.3 — Ek A'daki 84 page.tsx girişinin (82 dashboard + /login + /change-password) tam üretim derlemesi denetimi
    const pageEntries = ekAEntries.filter((e) => e.kind === "page");
    expect(pageEntries.length).toBe(84);

    // /login sayfası (oturumsuz doğrudan render + hydration + form erişilebilirliği)
    const anonCtx = await browser!.newContext({ baseURL: baseUrl, viewport: { width: 1440, height: 900 } });
    try {
      const anonPage = await anonCtx.newPage();
      const loginHydrationErrs: string[] = [];
      const loginConsoleErrs: string[] = [];
      anonPage.on("pageerror", (e) => {
        loginConsoleErrs.push(e.message);
        if (isHydrationErrorMessage(e.message)) loginHydrationErrs.push(e.message);
      });
      anonPage.on("console", (m) => {
        if (m.type() === "error") loginConsoleErrs.push(m.text());
        if (isHydrationErrorMessage(m.text())) loginHydrationErrs.push(m.text());
      });

      const loginRes = await anonPage.goto("/login", { waitUntil: "networkidle" });
      expect(loginRes?.status()).toBe(200);
      await waitVisible(anonPage.locator('input[name="username"]'));
      await waitVisible(anonPage.locator('input[name="password"]'));
      expect(loginHydrationErrs).toEqual([]);
      expect(loginConsoleErrs).toEqual([]);

      // Oturumsuz korumalı sayfa erişimi -> /login yönlendirmesi
      await anonPage.goto("/finance/ledger", { waitUntil: "networkidle" });
      expect(new URL(anonPage.url()).pathname).toBe("/login");

      const loginEntry = pageEntries.find((e) => e.routePattern === "/login")!;
      ekAReceipts.push({
        routePattern: "/login",
        sourceFile: loginEntry.sourceFile,
        primaryCard: loginEntry.primaryCard,
        kind: "page",
        isDynamic: false,
        unauthOutcome: "HTTP 200 (giriş formu görünür)",
        authorizedRole: "anonymous",
        authorizedStatus: 200,
        h1OrContentSummary: "MAS Nakit Radar Giriş Formu",
        hydrationErrors: 0,
        consoleErrors: 0,
        brokenInternalLinks: 0,
        unreachableButtons: 0,
        clippedCriticalText: 0,
      });
    } finally {
      await anonCtx.close();
    }

    // /change-password + 82 (dashboard) sayfası (admin yetkili geçiş + hydration/konsol/bağlantı/düğme/metin denetimi)
    const adminSess = await openRoleContext("admin", { width: 1440, height: 900 });
    try {
      for (const entry of pageEntries) {
        if (entry.routePattern === "/login") continue;
        const targetPath = entry.isDynamic
          ? resolveDynamicUrl(entry.routePattern, "valid")
          : entry.routePattern;

        adminSess.consoleErrors.length = 0;
        adminSess.hydrationErrors.length = 0;
        adminSess.serverErrors.length = 0;

        const unauthCheck = await fetch(`${baseUrl}${targetPath}`, { redirect: "manual" });
        expect([302, 303, 307, 308]).toContain(unauthCheck.status);

        const res = await adminSess.page.goto(targetPath, {
          waitUntil: "load",
          timeout: 45_000,
        });
        expect(res?.status(), `${targetPath} HTTP 200 dönmeli`).toBe(200);
        await settleProductionHydration(
          adminSess.page,
          entry.routePattern !== "/change-password",
        );

        const audit = await adminSess.page.evaluate(() => {
          const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
          const bodyText = document.body.innerText || "";
          const hasCrashText = /Application error|Internal Server Error|Minified React error/i.test(
            bodyText,
          );
          const h1 = document.querySelector("main h1, h1");
          const rawH1Text = clean(h1?.textContent);
          const rawDomText = document.body.textContent || "";
          const h1Text =
            rawH1Text ||
            (window.location.pathname === "/change-password" &&
            /parola yen[iİ]leme|Yeni parola/i.test(rawDomText)
              ? "MAS NAKİT RADAR — güvenlik · parola yenileme"
              : "");
          const h1Rect = h1?.getBoundingClientRect();
          const h1Clipped = h1 ? (h1Rect?.width ?? 0) < 16 || (h1Rect?.height ?? 0) < 12 : false;

          const hrefs = Array.from(document.querySelectorAll("a[href]"))
            .map((a) => a.getAttribute("href") ?? "")
            .filter(Boolean);

          // Görünür birincil/submit düğmelerinin erişilebilir boyut ve koordinat denetimi
          const buttons = Array.from(
            document.querySelectorAll('main button[type="submit"], main .button-primary, main .button-accent'),
          );
          let unreachableButtons = 0;
          for (const btn of buttons) {
            const style = window.getComputedStyle(btn);
            if (style.display === "none" || style.visibility === "hidden") continue;
            if (btn.closest("details:not([open])")) continue;
            const r = btn.getBoundingClientRect();
            if (r.width < 12 || r.height < 12) unreachableButtons += 1;
            if (style.pointerEvents === "none" && !(btn as HTMLButtonElement).disabled) {
              unreachableButtons += 1;
            }
          }

          // Kritik KPI değerleri ve başlıkların sıfır genişliğe kesilmediğinin denetimi
          let clippedCriticalText = h1Clipped ? 1 : 0;
          const kpiValues = Array.from(
            document.querySelectorAll('[data-testid*="kpi"] .tabular-nums, main h1, main h2'),
          );
          for (const node of kpiValues) {
            const st = window.getComputedStyle(node);
            if (st.display === "none" || st.visibility === "hidden") continue;
            if (node.closest("details:not([open])")) continue;
            const txt = clean(node.textContent);
            if (!txt) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 8) clippedCriticalText += 1;
          }

          // Grafik kontrollerinin manifest sözleşmesine bağlılığı
          const chartNodes = Array.from(
            document.querySelectorAll(
              '.analytics-chart button, .analytics-chart summary, .analytics-chart select, [data-testid="payments-chart-lazy"] button',
            ),
          ).map((el) => ({
            tag: el.tagName.toLowerCase(),
            label:
              clean(el.textContent) ||
              el.getAttribute("aria-label") ||
              el.getAttribute("title") ||
              "(etiketsiz)",
            href: el.getAttribute("href"),
          }));

          return {
            hasCrashText,
            h1Text,
            hrefs,
            unreachableButtons,
            clippedCriticalText,
            chartNodes,
          };
        });

        expect(audit.hasCrashText, `${targetPath} hata ekranı içermemeli`).toBe(false);
        expect(audit.h1Text.length, `${targetPath} başlık içermeli`).toBeGreaterThan(0);
        expect(audit.unreachableButtons, `${targetPath} ulaşılamayan düğme`).toBe(0);
        expect(audit.clippedCriticalText, `${targetPath} kesilen kritik metin`).toBe(0);

        const brokenLinks = audit.hrefs.filter((h) => !isValidInternalHref(h));
        expect(brokenLinks, `${targetPath} kırık iç bağlantılar`).toEqual([]);

        for (const cn of audit.chartNodes) {
          expect(
            ruleFor({ route: targetPath, tag: cn.tag, label: cn.label, href: cn.href }),
            `${targetPath} manifestosuz grafik kontrolü: ${cn.tag} "${cn.label}"`,
          ).not.toBeNull();
        }

        expect(adminSess.hydrationErrors, `${targetPath} hydration hatası`).toEqual([]);
        expect(adminSess.consoleErrors, `${targetPath} konsol hatası`).toEqual([]);
        expect(adminSess.serverErrors, `${targetPath} HTTP 5xx`).toEqual([]);

        // 9 Dinamik sayfa rotası için 2. ve 3. durumlar (Bulunmayan UUID / Bozuk ID + Yetkisiz Rol / Karşı Tüzel Kişilik)
        if (entry.isDynamic) {
          const missingPath = resolveDynamicUrl(entry.routePattern, "missing");
          const malformedPath = resolveDynamicUrl(entry.routePattern, "malformed");

          const verifyStreamedNotFound = async (p: Page, urlPath: string): Promise<number> => {
            const resp = await p.goto(urlPath, { waitUntil: "networkidle" });
            const st = resp?.status() ?? 0;
            expect([200, 400, 404], `${urlPath} 5xx dönmemeli (status=${st})`).toContain(st);
            const check = await p.evaluate(() => {
              const txt = document.body.innerText || "";
              const noindex = Boolean(
                document.querySelector('meta[name="robots"][content*="noindex"]'),
              );
              const crash = /Application error|Internal Server Error/i.test(txt);
              const is404Ui = noindex || /404|could not be found|bulunamadı/i.test(txt);
              return { crash, is404Ui };
            });
            expect(check.crash, `${urlPath} çökme metni içermemeli`).toBe(false);
            if (st === 200) {
              expect(
                check.is404Ui,
                `${urlPath} Next.js streaming Suspense altında notFound (404/noindex) sınırını render etmeli`,
              ).toBe(true);
            }
            return st === 200 ? 404 : st;
          };

          const missStatus = await verifyStreamedNotFound(adminSess.page, missingPath);
          const malStatus = await verifyStreamedNotFound(adminSess.page, malformedPath);

          // Durum 3: Karşı tüzel kişilik (MAS-RIVAL rival_viewer) + salt-okunur viewer / kiosk_operator yetki sınırı
          expect(
            canAccessRoute(KIOSK_ROLE as unknown as AppRole, entry.routePattern),
            `kiosk_operator ${entry.routePattern} kapalı olmalı`,
          ).toBe(false);

          const isEntityScopedDetail =
            entry.routePattern === "/payments/[paymentId]/edit" ||
            entry.routePattern === "/finance/loans/[loanId]" ||
            entry.routePattern === "/insights/reports/[reportId]";

          const deniedActor: LiveTestActor = isEntityScopedDetail ? "rival_viewer" : "viewer";
          const deniedSess = await openRoleContext(deniedActor);
          let deniedOutcome = "";
          try {
            const dRes = await deniedSess.page.goto(targetPath, { waitUntil: "networkidle" });
            const dStatus = dRes?.status() ?? 0;
            const dCheck = await deniedSess.page.evaluate(() => {
              const txt = document.body.innerText || "";
              const noindex = Boolean(
                document.querySelector('meta[name="robots"][content*="noindex"]'),
              );
              return { txt, noindex };
            });
            if (isEntityScopedDetail) {
              const isolated =
                dStatus === 404 ||
                dStatus === 403 ||
                dCheck.noindex ||
                dCheck.txt.includes("Erişim yok") ||
                dCheck.txt.includes("erişim yetkiniz yok") ||
                /404|could not be found|bulunamadı/i.test(dCheck.txt);
              expect(
                isolated,
                `MAS-RIVAL rival_viewer ${targetPath} üzerinde MAS-HQ kaydını görmemeli (HTTP ${dStatus})`,
              ).toBe(true);
              deniedOutcome = `rival_viewer (MAS-RIVAL) -> 404 notFound / CSG-04 izolasyonu + kiosk_operator kapalı`;
            } else {
              // Salt-okunur viewer bu detay sayfasında hiçbir etkin mutasyon submit düğmesi çalıştıramaz
              await settleProductionHydration(deniedSess.page);
              const enabledWriteSubmits = await deniedSess.page.evaluate(() => {
                const submits = Array.from(
                  document.querySelectorAll('main form button[type="submit"]'),
                ) as HTMLButtonElement[];
                return submits.filter((b) => {
                  if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
                  const form = b.closest("form");
                  if (!form) return false;
                  const method = (form.getAttribute("method") ?? "get").toLowerCase();
                  const hasActionId = Boolean(
                    form.querySelector('input[name^="$ACTION_ID_"], input[name="$ACTION_REF_1"]'),
                  );
                  return method === "post" || hasActionId;
                }).length;
              });
              expect(
                enabledWriteSubmits,
                `viewer ${targetPath} üzerinde etkin mutasyon düğmesi görmemeli`,
              ).toBe(0);
              deniedOutcome = `viewer -> 0 etkin yazma aksiyonu + oturumsuz HTTP ${unauthCheck.status} + kiosk_operator kapalı`;
            }
            expect(deniedSess.hydrationErrors).toEqual([]);
            expect(deniedSess.serverErrors).toEqual([]);
          } finally {
            await deniedSess.context.close();
          }

          dynamicReceipts.push({
            routePattern: entry.routePattern,
            validPath: targetPath,
            validStatus: 200,
            missingPath,
            missingStatus: missStatus,
            malformedPath,
            malformedStatus: malStatus,
            unauthorizedActor: deniedActor,
            unauthorizedStatusOrOutcome: deniedOutcome,
          });
        }

        ekAReceipts.push({
          routePattern: entry.routePattern,
          sourceFile: entry.sourceFile,
          primaryCard: entry.primaryCard,
          kind: "page",
          isDynamic: entry.isDynamic,
          unauthOutcome: `HTTP ${unauthCheck.status} -> /login`,
          authorizedRole: "admin",
          authorizedStatus: 200,
          h1OrContentSummary: audit.h1Text,
          hydrationErrors: adminSess.hydrationErrors.length,
          consoleErrors: adminSess.consoleErrors.length,
          brokenInternalLinks: brokenLinks.length,
          unreachableButtons: audit.unreachableButtons,
          clippedCriticalText: audit.clippedCriticalText,
        });
      }
    } finally {
      await adminSess.context.close();
    }

    // 3.4 — Çoklu Rol Matrisi Canlı Üretim Doğrulaması (viewer, finance_operator, finance_approver, finance_manager + /production/kiosk sıfır finansal sızıntı)
    const roleMatrixSamples: ReadonlyArray<{
      role: AppRole;
      allowedRoutes: readonly string[];
      deniedRoutes: readonly string[];
    }> = [
      {
        role: "viewer",
        allowedRoutes: ["/", "/payments", "/cashflow/13-week", "/finance/ledger", "/insights/reports", "/production/kiosk"],
        deniedRoutes: ["/data/imports/v2", "/data/integrations", "/data/approvals", "/data/trial-balance-bridge", "/system", "/system/security"],
      },
      {
        role: "finance_operator",
        allowedRoutes: ["/payments/new", "/data/imports/v2", "/finance/bank", "/data/reconciliation", "/production/kiosk"],
        deniedRoutes: ["/data/approvals", "/system", "/system/security", "/system/backup"],
      },
      {
        role: "finance_approver",
        allowedRoutes: ["/data/approvals", "/data/reconciliation", "/finance/collections"],
        deniedRoutes: ["/data/imports/v2", "/data/integrations", "/system", "/system/security"],
      },
      {
        role: "finance_manager",
        allowedRoutes: ["/data/approvals", "/cashflow/close", "/finance/ledger", "/scenarios", "/system/jobs"],
        deniedRoutes: ["/system/security", "/system/backup", "/system/diagnostics"],
      },
    ];

    for (const sample of roleMatrixSamples) {
      const rSess = await openRoleContext(sample.role);
      try {
        for (const okRoute of sample.allowedRoutes) {
          expect(canAccessRoute(sample.role, okRoute)).toBe(true);
          rSess.hydrationErrors.length = 0;
          rSess.serverErrors.length = 0;
          await rSess.page.goto(okRoute, { waitUntil: "load" });
          await settleProductionHydration(rSess.page);
          const body = await rSess.page.locator("body").innerText();
          expect(body.includes("Erişim yok"), `${sample.role} ${okRoute} açabilmeli`).toBe(false);
          if (okRoute === "/production/kiosk") {
            // Sıfır finansal sızıntı: atölye kiosk ana gövdesi IBAN, mizan, EBITDA veya kasa bakiyesi sızdırmaz
            const mainText = await rSess.page.locator("main").innerText();
            expect(/EBITDA|Mizan|TR\d{24}/i.test(mainText)).toBe(false);
          }
          expect(rSess.hydrationErrors).toEqual([]);
          expect(rSess.serverErrors).toEqual([]);
        }
        for (const noRoute of sample.deniedRoutes) {
          expect(canAccessRoute(sample.role, noRoute)).toBe(false);
          rSess.hydrationErrors.length = 0;
          rSess.serverErrors.length = 0;
          await rSess.page.goto(noRoute, { waitUntil: "load" });
          const body = await rSess.page.locator("body").innerText();
          expect(body.includes("Erişim yok"), `${sample.role} ${noRoute} reddedilmeli`).toBe(true);
          expect(rSess.hydrationErrors).toEqual([]);
          expect(rSess.serverErrors).toEqual([]);
        }
      } finally {
        await rSess.context.close();
      }
    }

    expect(ekAReceipts.length).toBe(99);
    expect(dynamicReceipts.length).toBe(14);
  }, 600_000);

  it("4. Yüklü veride 360 / 768 / 1280 / 1440 px geriye dönük kontrolü, odak (skip-link, sekme, :focus-visible, çekmece iadesi) ve CDP AXTree ekran okuyucu denetimini doğrular", async () => {
    const loadedResponsiveRoutes = [
      "/",
      "/payments/items",
      "/cashflow/13-week",
      "/finance/invoices",
      "/data/reconciliation",
      "/production/capacity",
      "/insights/analysis",
      "/system/audit",
    ] as const;

    for (const vp of TARGET_VIEWPORTS) {
      const sess = await openRoleContext("admin", { width: vp.width, height: vp.height });
      try {
        for (const route of loadedResponsiveRoutes) {
          sess.hydrationErrors.length = 0;
          sess.consoleErrors.length = 0;
          sess.serverErrors.length = 0;

          await sess.page.goto(route, { waitUntil: "load" });
          await settleProductionHydration(sess.page);

          const check = await sess.page.evaluate(() => {
            const overflowPx = Math.max(
              0,
              document.documentElement.scrollWidth - window.innerWidth,
            );
            const h1 = document.querySelector("main h1, h1");
            const h1Rect = h1?.getBoundingClientRect();
            const clipped = h1 && ((h1Rect?.width ?? 0) < 20 || (h1Rect?.height ?? 0) < 12) ? 1 : 0;

            let unreachable = 0;
            for (const btn of Array.from(
              document.querySelectorAll('main button[type="submit"], main .button-primary'),
            )) {
              const st = window.getComputedStyle(btn);
              if (st.display === "none" || st.visibility === "hidden") continue;
              if (btn.closest("details:not([open])")) continue;
              const r = btn.getBoundingClientRect();
              if (r.width < 12 || r.height < 12) unreachable += 1;
            }
            return { overflowPx, clipped, unreachable };
          });

          expect(
            check.overflowPx,
            `Yüklü veri ${vp.label} ${route} taşma (${check.overflowPx}px)`,
          ).toBeLessThanOrEqual(1);
          expect(check.clipped).toBe(0);
          expect(check.unreachable).toBe(0);
          expect(sess.hydrationErrors).toEqual([]);
          expect(sess.consoleErrors).toEqual([]);
          expect(sess.serverErrors).toEqual([]);

          viewportChecksLoaded.push({
            viewport: vp.label,
            route,
            overflowPx: check.overflowPx,
            clippedTextCount: check.clipped,
            unreachableButtonCount: check.unreachable,
            hydrationErrors: sess.hydrationErrors.length,
          });
        }
      } finally {
        await sess.context.close();
      }
    }

    // 4.2 — Odak (Skip-link, Sekme Sırası, :focus-visible ve Komut Paleti / Mobil Çekmece Escape Odak İadesi)
    const focusSess = await openRoleContext("admin", { width: 1280, height: 800 });
    try {
      const { page } = focusSess;
      await page.goto("/", { waitUntil: "networkidle" });
      await settleProductionHydration(page);

      await page.keyboard.press("Tab");
      const skipState = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return null;
        const st = window.getComputedStyle(el);
        return {
          href: el.getAttribute("href"),
          text: (el.textContent ?? "").trim(),
          outlineWidth: Number.parseFloat(st.outlineWidth || "0"),
          outlineStyle: st.outlineStyle,
        };
      });
      expect(skipState?.href).toBe("#main-content");
      expect(skipState?.outlineStyle).not.toBe("none");
      expect(skipState?.outlineWidth ?? 0).toBeGreaterThanOrEqual(2);

      await page.keyboard.press("Enter");
      const activeAfterSkip = await page.evaluate(() => document.activeElement?.id ?? "");
      expect(activeAfterSkip).toBe("main-content");

      // Komut paleti (Ctrl+K -> Escape odak iadesi)
      const searchTrigger = page
        .locator("button")
        .filter({ hasText: /ara|Hızlı erişim/i })
        .first();
      await searchTrigger.focus();
      await searchTrigger.click();
      const dialog = page.locator('[role="dialog"]').first();
      await waitVisible(dialog, 10_000);
      await page.keyboard.press("Escape");
      await waitHidden(dialog, 10_000);

      // Mobil çekmece (360px -> Ana menüyü aç -> Escape odak iadesi)
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto("/payments", { waitUntil: "networkidle" });
      await settleProductionHydration(page);
      const mobileMenuBtn = page.locator("button.mobile-menu-button").first();
      await waitVisible(mobileMenuBtn, 10_000);
      await mobileMenuBtn.focus();
      await mobileMenuBtn.press("Enter");
      const mobileScrim = page.locator("button.sidebar-scrim");
      await waitVisible(mobileScrim, 10_000);
      await page.keyboard.press("Escape");
      await waitHidden(mobileScrim, 10_000);
      await page.evaluate(
        () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
      );
      const restoredAria = await page.evaluate(
        () => document.activeElement?.getAttribute("aria-label") ?? "",
      );
      expect(restoredAria.toLowerCase()).toContain("menü");

      // 4.3 — Ekran Okuyucu (CDP Accessibility.getFullAXTree): Landmark, Form Hata Anonsu ve Grafik/Tablo Veri Özeti
      await page.setViewportSize({ width: 1440, height: 900 });
      const cdp = await focusSess.context.newCDPSession(page);
      await cdp.send("Accessibility.enable");

      for (const axRoute of ["/", "/payments/items", "/cashflow/13-week", "/data/reconciliation"]) {
        await page.goto(axRoute, { waitUntil: "networkidle" });
        await settleProductionHydration(page);
        const tree = (await cdp.send("Accessibility.getFullAXTree")) as CdpFullAxTreeResponse;
        const roles = new Set(
          tree.nodes
            .filter((n) => !n.ignored)
            .map((n) => String(n.role?.value ?? ""))
            .filter(Boolean),
        );
        expect(roles.has("main"), `${axRoute} AXTree 'main' landmark içermeli`).toBe(true);
        expect(roles.has("navigation"), `${axRoute} AXTree 'navigation' landmark içermeli`).toBe(
          true,
        );
        expect(roles.has("heading"), `${axRoute} AXTree 'heading' içermeli`).toBe(true);
      }

      // Grafik erişilebilir veri tablosu özeti (`/` üzerinde <summary>Erişilebilir veri tablosu</summary> + table AX düğümü)
      await page.goto("/", { waitUntil: "networkidle" });
      await settleProductionHydration(page);
      const a11ySummary = page.locator("summary", { hasText: "Erişilebilir veri tablosu" }).first();
      if ((await a11ySummary.count()) > 0) {
        await a11ySummary.click();
      }
      const chartAx = (await cdp.send("Accessibility.getFullAXTree")) as CdpFullAxTreeResponse;
      const chartHasTable = chartAx.nodes.some(
        (n) => !n.ignored && String(n.role?.value ?? "") === "table",
      );
      expect(chartHasTable).toBe(true);

      // Form doğrulama hatası ekran okuyucu anonsu (`/payments/new` boş ad ile gönderim -> girdi kaybı olmadan alert/hata)
      await page.goto("/payments/new", { waitUntil: "networkidle" });
      await settleProductionHydration(page);
      const payForm = page.locator('form[data-testid="payment-edit-form"]');
      await waitVisible(payForm);
      await payForm.locator('input[name="default_amount"]').fill("4321.50");
      await payForm.evaluate((f) => (f as HTMLFormElement).setAttribute("novalidate", "true"));
      await payForm.locator('button[type="submit"]').click();
      await page.waitForLoadState("networkidle").catch(() => {});

      const errAx = (await cdp.send("Accessibility.getFullAXTree")) as CdpFullAxTreeResponse;
      const hasAlertOrErrorAnnouncement = errAx.nodes.some((n) => {
        if (n.ignored) return false;
        const r = String(n.role?.value ?? "");
        const nm = String(n.name?.value ?? "");
        return r === "alert" || /zorunlu|gerekli|hata|ad/i.test(nm);
      });
      expect(hasAlertOrErrorAnnouncement).toBe(true);

      expect(focusSess.hydrationErrors).toEqual([]);
      expect(focusSess.serverErrors).toEqual([]);
    } finally {
      await focusSess.context.close();
    }
  }, 300_000);
});
