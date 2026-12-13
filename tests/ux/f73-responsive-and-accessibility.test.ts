// F7.3 · Responsive ve Erişilebilirlik — WCAG 2.1 AA Editoryal Kontrast, 360/768/1280/1440px Akışlar,
// Klavye & Görünür Fokus, %200 Zoom, Reduced Motion, tr-TR Tarih/Ondalık (BLANK != ZERO),
// CDP Accessibility Tree Ekran Okuyucu Denetimi ve Çapraz Tarayıcı (Playwright Chromium + Windows Microsoft Edge) Kabul Süiti.
//
// Sahip: UX-01 (F9 operasyon sorumlusu OPS-02'den bağımsız UX/erişilebilirlik sorumlusu — Uygulama emri #5)
//
// KUTSAL CANLI DB & PORT KALKANI:
// - 127.0.0.1:5432 / mas_radar_dev veritabanına ve canlı 3000 portuna KESİNLİKLE bağlanılmaz (0 sorgu/yazım).
// - Tüm DB işlemleri geçici scratch dizinindeki izole PostgreSQL 16.14 kümesinde
//   (127.0.0.1:55473 / mas_radar_f73_verify) yürütülür.
// - Test sonunda `finally` bloğunda her iki tarayıcı ve Next.js sunucusu kapatılır,
//   `DROP DATABASE IF EXISTS mas_radar_f73_verify WITH (FORCE)` (`pg_database = 0`) doğrulanır,
//   `pg_ctl stop -m immediate` çalıştırılır ve tüm scratch / `.next-f73-verify` dizinleri silinir.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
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
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fmtAmountTRY, fmtDateTR, fmtTL } from "@/components/ui/panel";
import type { AppRole } from "@/lib/authz/matrix";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";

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

interface CriticalRouteSpec {
  readonly path: string;
  readonly category: "dashboard_workflow" | "dense_table" | "form_drawer";
  readonly label: string;
  readonly expectsScrollableTableContainer?: boolean;
}

const CRITICAL_ROUTES: readonly CriticalRouteSpec[] = [
  { path: "/", category: "dashboard_workflow", label: "Ana Kokpit" },
  { path: "/data", category: "dashboard_workflow", label: "6 Adımlı Operasyonel Omurga" },
  {
    path: "/payments/items",
    category: "dense_table",
    label: "Ödeme Kalemleri (FinancialDataGrid)",
    expectsScrollableTableContainer: true,
  },
  {
    path: "/finance/invoices",
    category: "dense_table",
    label: "Fatura Merkezi",
    expectsScrollableTableContainer: true,
  },
  {
    path: "/cashflow/13-week",
    category: "dense_table",
    label: "13 Haftalık Nakit Tahmini",
    expectsScrollableTableContainer: true,
  },
  {
    path: "/data/reconciliation",
    category: "dense_table",
    label: "4 Yönlü TDHP Mutabakat & Dönem İmzalama",
    expectsScrollableTableContainer: true,
  },
  { path: "/payments/new", category: "form_drawer", label: "Yeni Ödeme Kalemi Formu" },
  {
    path: "/data/imports/v2",
    category: "form_drawer",
    label: "Standart Import V2 Formu & Aktarım Tablosu",
    expectsScrollableTableContainer: true,
  },
];

interface CdpAxValue {
  type?: string;
  value?: unknown;
}

interface CdpAxProperty {
  name: string;
  value?: CdpAxValue;
}

interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  properties?: CdpAxProperty[];
}

interface CdpFullAxTreeResponse {
  nodes: CdpAxNode[];
}

interface BrowserEngineReceipt {
  engineId: "chromium" | "msedge";
  engineDisplayName: string;
  browserVersion: string;
  userAgent: string;
  viewportChecks: Array<{
    viewport: string;
    route: string;
    scrollWidth: number;
    innerWidth: number;
    horizontalOverflowPx: number;
    h1Text: string;
    scrollableTableContainers: number;
  }>;
  keyboardAndFocus: {
    skipLinkFocusedAndMovedToMain: boolean;
    skipLinkOutlinePx: number;
    skipLinkFocusContrast: number;
    mobileMenu360EnterAndEscapeRestored: boolean;
    mobileMenu768SpaceAndEscapeRestored: boolean;
    sidebarFocusContrastWashi: number;
    commandPaletteCtrlKArrowsTabEscape: boolean;
    evidenceDrawer360And1280EscapeRestored: boolean;
  };
  zoom200: {
    cssZoom2NoOverlap: boolean;
    reflow640x400NoOverlap: boolean;
    kpiCardsChecked: number;
    submitButtonAccessible: boolean;
  };
  motionLocaleAndScreenReader: {
    reducedMotionMaxDurationMs: number;
    trDateSamples: string[];
    trMoneySamples: string[];
    tabularNumsVerified: boolean;
    blankNotZeroVerified: boolean;
    negativeSignVerified: boolean;
    screenReaderAnnouncements: Array<{
      route: string;
      landmarks: string[];
      h1Announcement: string;
      details: string[];
    }>;
  };
}

/* ── WCAG 2.1 Bağıl Parlaklık & Kontrast Hesaplayıcı (Saf Oracle) ── */

function parseColorToRgb(raw: string): [number, number, number] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("#")) {
    const h = trimmed.slice(1);
    const full =
      h.length === 3
        ? `${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`
        : h;
    return [
      Number.parseInt(full.slice(0, 2), 16),
      Number.parseInt(full.slice(2, 4), 16),
      Number.parseInt(full.slice(4, 6), 16),
    ];
  }
  const rgbMatch = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(trimmed);
  if (rgbMatch) {
    return [
      Math.round(Number(rgbMatch[1])),
      Math.round(Number(rgbMatch[2])),
      Math.round(Number(rgbMatch[3])),
    ];
  }
  throw new Error(`Desteklenmeyen renk dizgesi: ${raw}`);
}

function mixRgb(
  fg: [number, number, number],
  bg: [number, number, number],
  pctFg: number,
): [number, number, number] {
  const p = pctFg / 100;
  return [
    Math.round(fg[0] * p + bg[0] * (1 - p)),
    Math.round(fg[1] * p + bg[1] * (1 - p)),
    Math.round(fg[2] * p + bg[2] * (1 - p)),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const chan = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

function wcagContrastRatio(colorA: string | [number, number, number], colorB: string | [number, number, number]): number {
  const rgbA = typeof colorA === "string" ? parseColorToRgb(colorA) : colorA;
  const rgbB = typeof colorB === "string" ? parseColorToRgb(colorB) : colorB;
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssBlockVariables(cssSource: string, blockHeaderPattern: RegExp): Record<string, string> {
  const match = blockHeaderPattern.exec(cssSource);
  if (!match) {
    throw new Error(`CSS tema bloğu bulunamadı: ${String(blockHeaderPattern)}`);
  }
  const openBraceIdx = cssSource.indexOf("{", match.index);
  let depth = 0;
  let endIdx = openBraceIdx;
  for (let i = openBraceIdx; i < cssSource.length; i++) {
    if (cssSource[i] === "{") depth += 1;
    else if (cssSource[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  const body = cssSource.slice(openBraceIdx + 1, endIdx);
  const vars: Record<string, string> = {};
  const varRegex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m: RegExpExecArray | null = null;
  while ((m = varRegex.exec(body)) !== null) {
    const k = m[1];
    const v = m[2]?.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (k && v) vars[k] = v;
  }
  return vars;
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
    if (existsSync(path.join(dir, exe))) {
      return dir;
    }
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
  for (let p = preferred + 1; p < preferred + 40; p++) {
    if (await tryBind(p)) return p;
  }
  throw new Error(`Uygun boş loopback portu bulunamadı (${preferred}).`);
}

function buildLoopbackPgUrl(user: string, secret: string | null, port: number, dbName: string): string {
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
      // Sunucu henüz dinlemiyor; kısa aralıkla tekrar dene.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Next.js sunucusu ${timeoutMs}ms içinde hazır olmadı: ${url}`);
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

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Editoryal Tasarım Sistemi WCAG 2.1 AA Kontrast & tr-TR Biçimlendirme Birim Doğrulaması
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F7.3 · WCAG 2.1 AA Editoryal Kontrast Kalibrasyonu (Washi & E-Ink) ve tr-TR Biçimlendirme", () => {
  it("1. Washi ve E-Ink temalarındaki tüm metin, kenar çubuğu, rozet ve odak tokenları WCAG 2.1 AA (>= 4.5:1 / fokus >= 3.0:1) sınırını eksiksiz sağlar", () => {
    const cssPath = path.join(process.cwd(), "src", "app", "globals.css");
    const css = readFileSync(cssPath, "utf8");

    const washiVars = extractCssBlockVariables(css, /:root\s*,\s*html\[data-theme="washi"\]/);
    const einkOverrides = extractCssBlockVariables(css, /html\[data-theme="eink"\]/);
    const einkVars: Record<string, string> = { ...washiVars, ...einkOverrides };

    // Negatif kontrol (kalibrasyon öncesi kusurlu tokenların gerçekten < 4.5:1 / < 3.0:1 kaldığının kanıtı)
    expect(wcagContrastRatio("#7A7167", "#F4F1EA")).toBeLessThan(4.5); // eski washi --text-4 (4.25)
    expect(wcagContrastRatio("#9E9283", "#3F3831")).toBeLessThan(4.5); // eski washi --sidebar-dim (3.78)
    expect(wcagContrastRatio("#1E478A", "#3F3831")).toBeLessThan(3.0); // eski washi kenar çubuğu fokus (1.28)
    expect(wcagContrastRatio("#727B73", "#EFF0EB")).toBeLessThan(4.5); // eski eink --text-4 (3.82)
    expect(wcagContrastRatio("#687169", "#E7E9E3")).toBeLessThan(4.5); // eski eink --sidebar-dim (4.13)

    const surfaceTokens = [
      "--surface-0",
      "--surface-1",
      "--surface-2",
      "--surface-3",
      "--workspace-bar-bg",
      "--surface-overlay",
    ] as const;

    const textAndSemanticTokens = [
      "--text-1",
      "--text-2",
      "--text-3",
      "--text-4",
      "--info",
      "--accent",
      "--pos",
      "--warn",
      "--neg",
    ] as const;

    const sidebarBgs = ["--sidebar-bg", "--sidebar-bg-2"] as const;
    const sidebarTextTokens = [
      "--sidebar-text",
      "--sidebar-muted",
      "--sidebar-dim",
      "--sidebar-brass",
    ] as const;

    for (const [themeName, vars] of [
      ["washi", washiVars],
      ["eink", einkVars],
    ] as const) {
      // Kağıt yüzeyleri üzerinde metin ve semantik vurgu kontrastları (>= 4.5:1 AA; --text-1 >= 11:1 AAA)
      for (const fgToken of textAndSemanticTokens) {
        const fgHex = vars[fgToken];
        expect(fgHex, `${themeName} ${fgToken} tanımlı olmalı`).toMatch(/^#[0-9a-f]{6}$/i);
        for (const bgToken of surfaceTokens) {
          const bgHex = vars[bgToken]!;
          const ratio = wcagContrastRatio(fgHex!, bgHex);
          expect(
            ratio,
            `${themeName} ${fgToken} (${fgHex}) on ${bgToken} (${bgHex}) = ${ratio.toFixed(2)}:1 < 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
          if (fgToken === "--text-1") {
            expect(ratio).toBeGreaterThanOrEqual(11.0);
          }
        }
      }

      // Odak halkası kontrastı (SC 1.4.11 >= 3.0:1) — hem ana kağıt hem kenar çubuğu
      for (const bgToken of surfaceTokens) {
        const focusRatio = wcagContrastRatio(vars["--focus"]!, vars[bgToken]!);
        expect(
          focusRatio,
          `${themeName} --focus on ${bgToken} = ${focusRatio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(3.0);
      }

      for (const sbBgToken of sidebarBgs) {
        const sbBgHex = vars[sbBgToken]!;
        for (const sbFgToken of sidebarTextTokens) {
          const sbFgHex = vars[sbFgToken]!;
          const ratio = wcagContrastRatio(sbFgHex, sbBgHex);
          expect(
            ratio,
            `${themeName} ${sbFgToken} (${sbFgHex}) on ${sbBgToken} (${sbBgHex}) = ${ratio.toFixed(2)}:1 < 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        const sbFocusRatio = wcagContrastRatio(vars["--sidebar-focus"]!, sbBgHex);
        expect(
          sbFocusRatio,
          `${themeName} --sidebar-focus on ${sbBgToken} = ${sbFocusRatio.toFixed(2)}:1 < 3.0:1`,
        ).toBeGreaterThanOrEqual(3.0);
      }

      // Badge (rozet) arka plan karışımları üzerinde ön plan kontrastı (>= 4.5:1)
      const s1Rgb = parseColorToRgb(vars["--surface-1"]!);
      for (const [token, mixPct] of [
        ["--info", 9],
        ["--pos", 10],
        ["--warn", 10],
        ["--neg", 10],
        ["--accent", 9],
      ] as const) {
        const fgRgb = parseColorToRgb(vars[token]!);
        const tintedBg = mixRgb(fgRgb, s1Rgb, mixPct);
        const ratio = wcagContrastRatio(fgRgb, tintedBg);
        expect(
          ratio,
          `${themeName} badge ${token} (${mixPct}% tint) = ${ratio.toFixed(2)}:1 < 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("2. tr-TR tarih (GG.AA.YYYY, saat dilimi kaymasız) ve para/ondalık (1.234,56, negatif işaret, BLANK != ZERO) sözleşmesini doğrular", () => {
    expect(fmtDateTR("2026-11-28")).toBe("28.11.2026");
    expect(fmtDateTR("2026-01-05")).toBe("05.01.2026");
    expect(fmtDateTR(null)).toBe("—");
    expect(fmtDateTR(undefined, { nullLabel: "Bilinmiyor" })).toBe("Bilinmiyor");
    expect(fmtDateTR("")).toBe("—");

    expect(fmtAmountTRY(1234.56)).toBe("1.234,56 TRY");
    expect(fmtAmountTRY(-98765.43)).toBe("-98.765,43 TRY");
    expect(fmtAmountTRY(0)).toBe("0,00 TRY");
    expect(fmtAmountTRY(null)).toBe("—");
    expect(fmtAmountTRY(undefined, { nullLabel: "TUTAR EKSİK" })).toBe("TUTAR EKSİK");
    expect(fmtTL(null)).toBe("TUTAR EKSİK");
    expect(fmtTL(0)).toBe("0 TL");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PG 16.14 + İzole Next.js + Çapraz Tarayıcı (Chromium & Windows Microsoft Edge)
 *           360 / 768 / 1280 / 1440px, Klavye, Fokus, %200 Zoom, Reduced Motion ve CDP AXTree Kabulü
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const describeBrowserAcceptance =
  process.env.MAS_RUN_BROWSER_ACCEPTANCE === "1" ? describe : describe.skip;

describeBrowserAcceptance("F7.3 · Çapraz Tarayıcı (Playwright Chromium + Windows Microsoft Edge) Responsive & Erişilebilirlik Kabulü", () => {
  const DB_NAME = "mas_radar_f73_verify";
  const DIST_DIR = ".next-f73-verify";
  const tsconfigPath = path.join(process.cwd(), "tsconfig.json");
  let originalTsconfig = "";
  let pgBinDir = "";
  let scratchRoot = "";
  let pgDataDir = "";
  let docsStorageDir = "";
  let pgPort = 55473;
  let nextPort = 3473;
  let baseUrl = "";
  let ownerDbUrl = "";
  let appDbUrl = "";
  let runtimeLoginPass = "";
  let ownerPool: Pool | null = null;
  let nextServer: ChildProcess | null = null;
  let activeBrowser: Browser | null = null;
  let pgClusterStarted = false;
  let droppedDbCountAfterCleanup: number | null = null;
  const engineReceipts: BrowserEngineReceipt[] = [];

  beforeAll(async () => {
    pgBinDir = resolvePgBinDir();
    pgPort = await pickFreePort(55473, [5432, 5433]);
    nextPort = await pickFreePort(3473, [3000, 3001, 3210, 3310]);
    expect(pgPort).not.toBe(5432);
    expect(nextPort).not.toBe(3000);

    scratchRoot = mkdtempSync(path.join(os.tmpdir(), "mas-f73-verify-"));
    pgDataDir = path.join(scratchRoot, "pgdata");
    docsStorageDir = path.join(scratchRoot, "docs-vault");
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
    console.log(`[F73_BOOT] Isolated PG 16 started on 127.0.0.1:${pgPort}`);

    const appRoleSecret = randomBytes(16).toString("hex");
    runtimeLoginPass = `F73-Pass-${randomBytes(8).toString("hex")}!A9`;

    const adminMaintenanceUrl = buildLoopbackPgUrl("postgres", null, pgPort, "postgres");
    const maintPool = new Pool({ connectionString: adminMaintenanceUrl, max: 2 });
    try {
      await maintPool.query(`CREATE DATABASE ${DB_NAME}`);
    } finally {
      await maintPool.end();
    }

    ownerDbUrl = buildLoopbackPgUrl("postgres", null, pgPort, DB_NAME);
    appDbUrl = buildLoopbackPgUrl("mas_radar_app", appRoleSecret, pgPort, DB_NAME);
    ownerPool = new Pool({ connectionString: ownerDbUrl, max: 4 });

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

    const tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    execFileSync(
      process.execPath,
      [tsxCli, path.join(process.cwd(), "scripts", "db", "migrate.ts")],
      {
        cwd: process.cwd(),
        stdio: "pipe",
        env: {
          ...process.env,
          DATABASE_URL: ownerDbUrl,
          MIGRATION_DATABASE_URL: ownerDbUrl,
          MAS_PG_BIN_DIR: pgBinDir,
        },
      },
    );

    const escapedSecret = appRoleSecret.replace(/'/g, "''");
    await ownerPool.query(
      `ALTER ROLE mas_radar_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE PASSWORD '${escapedSecret}'`,
    );
    await ownerPool.query(`GRANT CONNECT ON DATABASE ${DB_NAME} TO mas_radar_app`);

    const migCountRes = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.schema_migrations`,
    );
    expect(migCountRes.rows[0]?.n).toBe(126);
    console.log("[F73_BOOT] 126/126 migrations applied");

    execFileSync(
      process.execPath,
      [tsxCli, path.join(process.cwd(), "scripts", "prepare-runtime.ts")],
      {
        cwd: process.cwd(),
        stdio: "pipe",
        env: {
          ...process.env,
          DATABASE_URL: appDbUrl,
          MIGRATION_DATABASE_URL: ownerDbUrl,
          MAS_DOCUMENT_STORAGE_ROOT: docsStorageDir,
        },
      },
    );

    const hqRes = await ownerPool.query<{ id: string }>(
      `SELECT id::text AS id FROM public.legal_entities WHERE is_default = true LIMIT 1`,
    );
    let hqId = hqRes.rows[0]?.id ?? "";
    if (!hqId) {
      const insHq = await ownerPool.query<{ id: string }>(
        `INSERT INTO public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         VALUES ('MAS-HQ', 'MAS Ana Merkez A.Ş.', '1111111114', 'TRY', true, true)
         RETURNING id::text AS id`,
      );
      hqId = insHq.rows[0]!.id;
    }

    const passwordHash = await argon2Hash(runtimeLoginPass, {
      algorithm: 2,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });

    const adminRole: AppRole = "admin";
    const userRes = await ownerPool.query<{ id: string }>(
      `INSERT INTO public.users (username, password_hash, display_name, role, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, true, false)
       ON CONFLICT (username) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             role = EXCLUDED.role,
             is_active = true,
             must_change_password = false
       RETURNING id::text AS id`,
      ["f73_admin", passwordHash, "F73 Erişilebilirlik Yöneticisi", adminRole],
    );
    await ownerPool.query(
      `INSERT INTO public.user_legal_entities (user_id, legal_entity_id)
       VALUES ($1::uuid, $2::uuid)
       ON CONFLICT DO NOTHING`,
      [userRes.rows[0]!.id, hqId],
    );

    // Uygulama emri #3: Başlangıçta sıfır iş kaydı
    const zeroStateRes = await ownerPool.query<{
      workbooks: number;
      payments: number;
      invoices: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM public.source_workbooks) AS workbooks,
        (SELECT count(*)::int FROM public.payments) AS payments,
        (SELECT count(*)::int FROM public.invoices) AS invoices
    `);
    expect(zeroStateRes.rows[0]).toEqual({ workbooks: 0, payments: 0, invoices: 0 });

    originalTsconfig = readFileSync(tsconfigPath, "utf8");
    rmSync(path.join(process.cwd(), DIST_DIR), { recursive: true, force: true });
    baseUrl = `http://127.0.0.1:${nextPort}`;
    await spawnOrRecycleNextServer();
    console.log(`[F73_BOOT] Isolated Next.js ready at ${baseUrl}`);
  }, 240_000);

  afterAll(async () => {
    try {
      if (activeBrowser) {
        await activeBrowser.close().catch(() => {});
        activeBrowser = null;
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
          console.log(`[F73_CLEANUP_RECEIPT] pg_database(${DB_NAME})=${droppedDbCountAfterCleanup}`);
        } finally {
          await cleanupPool.end().catch(() => {});
        }

        const pgCtlExe = path.join(pgBinDir, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl");
        execFileSync(pgCtlExe, ["-D", pgDataDir, "stop", "-m", "immediate"], { stdio: "ignore" });
        pgClusterStarted = false;
      }
    } finally {
      if (scratchRoot) {
        rmSync(scratchRoot, { recursive: true, force: true });
      }
      rmSync(path.join(process.cwd(), DIST_DIR), { recursive: true, force: true });
      if (originalTsconfig) {
        writeFileSync(tsconfigPath, originalTsconfig, "utf8");
      }
    }
  }, 120_000);

  async function spawnOrRecycleNextServer(): Promise<void> {
    if (nextServer) {
      killProcessTree(nextServer);
      nextServer = null;
      await new Promise((r) => setTimeout(r, 800));
    }
    const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
    nextServer = spawn(
      process.execPath,
      ["--max-old-space-size=2048", nextBin, "dev", "-H", "127.0.0.1", "-p", String(nextPort)],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          NODE_ENV: "development",
          PORT: String(nextPort),
          DATABASE_URL: appDbUrl,
          MIGRATION_DATABASE_URL: ownerDbUrl,
          MAS_DOCUMENT_STORAGE_ROOT: docsStorageDir,
          MAS_NEXT_DIST_DIR: DIST_DIR,
          MAS_ALLOW_PARALLEL_RUNTIME: "1",
          MAS_LOCAL_PASSWORDLESS: "0",
          MAS_LOCAL_WORKSTATION_AUTOLOGIN: "0",
          MAS_QA_BYPASS_AUTH: "0",
          AI_FORCE_DETERMINISTIC: "1",
        },
      },
    );
    nextServer.stdout?.resume();
    nextServer.stderr?.resume();
    await waitForHttpReady(`${baseUrl}/ready`, 90_000);
  }

  async function ensureNextServerHealthy(): Promise<void> {
    if (!nextServer || nextServer.exitCode !== null) {
      await spawnOrRecycleNextServer();
      return;
    }
    try {
      const res = await fetch(`${baseUrl}/ready`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        await spawnOrRecycleNextServer();
      }
    } catch {
      await spawnOrRecycleNextServer();
    }
  }
  async function settlePageHydration(page: Page, timeout = 60_000): Promise<void> {
    await page.waitForLoadState("domcontentloaded", { timeout });
    await page.locator('html[data-navigation-ready="true"]').waitFor({
      state: "attached",
      timeout: 45_000,
    });
    await page.locator("main h1").first().waitFor({
      state: "visible",
      timeout: 45_000,
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 60)));
        }),
    );
  }

  async function settleViewportReflow(
    page: Page,
    viewport: { width: number; height: number },
  ): Promise<void> {
    await page.setViewportSize(viewport);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 35)));
        }),
    );
  }

  async function waitVisible(loc: Locator, timeout = 30_000): Promise<void> {
    await loc.first().waitFor({ state: "visible", timeout });
  }

  async function waitContainsText(
    loc: Locator,
    expectedSubstring: string,
    timeout = 30_000,
  ): Promise<void> {
    await waitVisible(loc, timeout);
    await expect
      .poll(async () => await loc.first().innerText(), { timeout })
      .toContain(expectedSubstring);
  }

  function attachErrorCollectors(page: Page, errors: string[]): void {
    page.on("pageerror", (err) => {
      errors.push(`pageerror: ${err.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (
          !text.includes("favicon.ico") &&
          !text.includes("ERR_INSUFFICIENT_RESOURCES") &&
          !text.includes("ERR_NETWORK_IO_SUSPENDED")
        ) {
          errors.push(`console.error: ${text}`);
        }
      }
    });
  }

  async function gotoDashboardRoute(
    page: Page,
    routePath: string,
    errors?: string[],
  ): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const errCheckpoint = errors ? errors.length : 0;
      try {
        await page.goto(`${baseUrl}${routePath}`, {
          waitUntil: "domcontentloaded",
          timeout: attempt === 1 ? 45_000 : 90_000,
        });
        await settlePageHydration(page, attempt === 1 ? 30_000 : 60_000);
        return;
      } catch (err) {
        if (attempt === 3) throw err;
        if (errors) errors.length = errCheckpoint;
        await ensureNextServerHealthy();
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  async function loginAndCaptureState(
    browser: Browser,
    errors: string[],
  ): Promise<{ storageState: Awaited<ReturnType<BrowserContext["storageState"]>>; userAgent: string }> {
    await ensureNextServerHealthy();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      attachErrorCollectors(page, errors);
      await page.goto(`${baseUrl}/login`, { waitUntil: "load", timeout: 90_000 });
      await page.locator('input[name="username"]').fill("f73_admin");
      await page.locator('input[name="password"]').fill(runtimeLoginPass);
      await Promise.all([
        page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 90_000 }),
        page.locator('button[type="submit"]').first().click(),
      ]);
      await settlePageHydration(page);
      const userAgent = await page.evaluate(() => navigator.userAgent);
      const storageState = await context.storageState();
      return { storageState, userAgent };
    } finally {
      await context.close().catch(() => {});
    }
  }

  async function runFullF73AcceptanceOnEngine(
    engineId: "chromium" | "msedge",
    engineDisplayName: string,
    seedV2WorkbookFirst: boolean,
  ): Promise<BrowserEngineReceipt> {
    await ensureNextServerHealthy();
    const launchArgs = [
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--js-flags=--max-old-space-size=512",
    ];
    const browser =
      engineId === "msedge"
        ? await chromium.launch({ channel: "msedge", headless: true, args: launchArgs })
        : await chromium.launch({ headless: true, args: launchArgs });
    activeBrowser = browser;

    try {
      const browserVersion = browser.version();
      const errors: string[] = [];
      const { storageState, userAgent } = await loginAndCaptureState(browser, errors);
      if (engineId === "msedge") {
        expect(userAgent).toContain("Edg/");
      }

      const openAuthenticatedSession = async (viewport: { width: number; height: number }) => {
        const ctx = await browser.newContext({ viewport, storageState });
        const pg = await ctx.newPage();
        attachErrorCollectors(pg, errors);
        return { ctx, pg };
      };

      // Oturum başında Standart Import V2 (.xlsx) yükleme + commit + BLANK != ZERO (NULL tutarlı) form kaydı
      if (seedV2WorkbookFirst) {
        const { ctx, pg: page } = await openAuthenticatedSession({ width: 1440, height: 900 });
        try {
          await gotoDashboardRoute(page, "/data/imports/v2", errors);
          await waitVisible(page.getByTestId("v2-file"), 60_000);

          const goldenArtifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
          const xlsxPath = path.join(scratchRoot, "MAS_Golden_F73_V2.xlsx");
          writeFileSync(xlsxPath, goldenArtifact.buffer);

          const filePicker = page.locator("#v2-file-picker");
          await page.getByTestId("v2-file").setInputFiles(xlsxPath);
          const hydratedWithFile = await filePicker
            .innerText()
            .then((t) => t.includes("MAS_Golden_F73_V2.xlsx"))
            .catch(() => false);
          if (!hydratedWithFile) {
            await page.getByTestId("v2-file").setInputFiles([]);
            await page.getByTestId("v2-file").setInputFiles(xlsxPath);
          }
          await waitContainsText(filePicker, "MAS_Golden_F73_V2.xlsx", 30_000);

          await page.getByRole("button", { name: "ÖNİZLE", exact: true }).click();
          await waitVisible(page.locator("#v2-confirm-form"), 90_000);

          const wbDuringPreview = await ownerPool!.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM public.source_workbooks`,
          );
          expect(wbDuringPreview.rows[0]?.n).toBe(0);

          const confirmBtn = page
            .locator("#v2-confirm-form")
            .getByRole("button", { name: "ONAYLA VE İÇE AKTAR", exact: true });
          await waitVisible(confirmBtn, 30_000);
          await confirmBtn.click();

          const importResult = page.getByTestId("v2-import-result");
          await waitVisible(importResult, 180_000);
          await waitContainsText(importResult, "0 SESSİZ SATIR KAYBI", 30_000);
          await waitContainsText(importResult, "ÖNİZLEME ↔ COMMIT EŞLEŞTİ", 30_000);

          // BLANK != ZERO canlı DOM doğrulaması için tutarı boş (NULL) ve kuruşlu pozitif ödeme kalemi oluştur
          await gotoDashboardRoute(page, "/payments/new", errors);
          await page.locator('input[name="name"]').fill("F73 Tutar Eksik Test Kalemi");
          await page.locator('input[name="due_day"]').fill("15");
          await page.locator('input[name="default_amount"]').fill("");
          await page.locator('select[name="amount_confidence"]').selectOption("unknown");
          await Promise.all([
            page.waitForURL((u) => u.pathname !== "/payments/new", { timeout: 60_000 }),
            page.locator('form[data-testid="payment-edit-form"] button[type="submit"]').click(),
          ]);
          await settlePageHydration(page);

          await gotoDashboardRoute(page, "/payments/new", errors);
          await page.locator('input[name="name"]').fill("F73 Kuruslu Test Odemesi");
          await page.locator('input[name="due_day"]').fill("20");
          await page.locator('input[name="default_amount"]').fill("1234.56");
          await Promise.all([
            page.waitForURL((u) => u.pathname !== "/payments/new", { timeout: 60_000 }),
            page.locator('form[data-testid="payment-edit-form"] button[type="submit"]').click(),
          ]);
          await settlePageHydration(page);

          const committedCounts = await ownerPool!.query<{
            workbooks: number;
            payments: number;
            invoices: number;
          }>(`
            SELECT
              (SELECT count(*)::int FROM public.source_workbooks) AS workbooks,
              (SELECT count(*)::int FROM public.payments) AS payments,
              (SELECT count(*)::int FROM public.invoices) AS invoices
          `);
          expect(committedCounts.rows[0]!.workbooks).toBeGreaterThanOrEqual(1);
          expect(committedCounts.rows[0]!.payments).toBeGreaterThanOrEqual(3);
          expect(committedCounts.rows[0]!.invoices).toBeGreaterThanOrEqual(1);
        } finally {
          await ctx.close().catch(() => {});
        }
      }

      /* ── 1. DÖRT GÖRÜNÜM BOYUTUNDA (360×800, 768×1024, 1280×800, 1440×900) 8 KRİTİK ROTA ──
       *    8 GB RAM konağında renderer belleği birikmemesi için her 2 rotada bir BrowserContext geri dönüştürülür. */
      const viewportChecks: BrowserEngineReceipt["viewportChecks"] = [];

      for (let routeIdx = 0; routeIdx < CRITICAL_ROUTES.length; routeIdx += 2) {
        const batch = CRITICAL_ROUTES.slice(routeIdx, routeIdx + 2);
        const { ctx, pg: page } = await openAuthenticatedSession({ width: 1440, height: 900 });
        try {
          for (const route of batch) {
            await gotoDashboardRoute(page, route.path, errors);

            for (const vp of TARGET_VIEWPORTS) {
              await settleViewportReflow(page, { width: vp.width, height: vp.height });

              const layoutMetrics = await page.evaluate(() => {
                const docEl = document.documentElement;
                const scrollWidth = docEl.scrollWidth;
                const innerWidth = window.innerWidth;
                const h1 = document.querySelector("main h1");
                const h1Rect = h1 ? h1.getBoundingClientRect() : null;
                const bar = document.querySelector(".workspace-bar");
                const barRect = bar ? bar.getBoundingClientRect() : null;

                const scrollableTables = Array.from(
                  document.querySelectorAll("main table:not(.sr-only)"),
                ).filter((tbl) => {
                  let cur: HTMLElement | null = tbl.parentElement;
                  while (cur && cur.tagName.toLowerCase() !== "main") {
                    const ox = getComputedStyle(cur).overflowX;
                    if ((ox === "auto" || ox === "scroll") && cur.clientWidth <= innerWidth + 1) {
                      return true;
                    }
                    cur = cur.parentElement;
                  }
                  return tbl.getBoundingClientRect().width <= innerWidth + 1;
                }).length;

                const totalVisibleTables = document.querySelectorAll("main table:not(.sr-only)").length;

                const clippedControls = Array.from(
                  document.querySelectorAll<HTMLElement>(
                    '.workspace-bar button, main form button[type="submit"]',
                  ),
                )
                  .filter((el) => el.offsetParent !== null && !el.closest("table"))
                  .filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1.5);
                  })
                  .map((el) => (el.textContent ?? el.getAttribute("aria-label") ?? "button").trim());

                const overflowOffenders =
                  scrollWidth > innerWidth
                    ? Array.from(document.querySelectorAll<HTMLElement>("body *"))
                        .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
                        .slice(0, 6)
                        .map((el) => {
                          const r = el.getBoundingClientRect();
                          return `${el.tagName.toLowerCase()}.${(el.className || "").toString().slice(0, 36)}[right=${Math.round(r.right)}]`;
                        })
                    : [];

                return {
                  scrollWidth,
                  innerWidth,
                  horizontalOverflowPx: Math.max(0, scrollWidth - innerWidth),
                  overflowOffenders,
                  h1Text: (h1?.textContent ?? "").replace(/\s+/g, " ").trim(),
                  h1Fits: h1Rect ? h1Rect.left >= -1 && h1Rect.right <= innerWidth + 1.5 : false,
                  barFits: barRect ? barRect.left >= -1 && barRect.right <= innerWidth + 1.5 : false,
                  scrollableTables,
                  totalVisibleTables,
                  clippedControls,
                };
              });

              expect(
                layoutMetrics.horizontalOverflowPx,
                `[${engineId} ${vp.label} ${route.path}] yatay taşma (${layoutMetrics.scrollWidth} > ${layoutMetrics.innerWidth}) offenders=${layoutMetrics.overflowOffenders.join(", ")}`,
              ).toBe(0);
              expect(
                layoutMetrics.h1Text.length,
                `[${engineId} ${vp.label} ${route.path}] h1 başlığı boş`,
              ).toBeGreaterThan(0);
              expect(
                layoutMetrics.h1Fits,
                `[${engineId} ${vp.label} ${route.path}] h1 ekran dışına taştı`,
              ).toBe(true);
              expect(
                layoutMetrics.barFits,
                `[${engineId} ${vp.label} ${route.path}] üst çubuk (.workspace-bar) ekran dışına taştı`,
              ).toBe(true);
              expect(
                layoutMetrics.clippedControls,
                `[${engineId} ${vp.label} ${route.path}] kesilen düğmeler`,
              ).toEqual([]);

              if (route.expectsScrollableTableContainer && layoutMetrics.totalVisibleTables > 0) {
                expect(layoutMetrics.scrollableTables).toBe(layoutMetrics.totalVisibleTables);
              }

              // 360px ve 1440px ana kokpitte hem Washi hem E-Ink temasını canlı doğrula
              if (route.path === "/" && (vp.width === 360 || vp.width === 1440)) {
                await page.getByTestId("theme-btn-eink").click();
                const einkApplied = await page.evaluate(() => ({
                  theme: document.documentElement.dataset.theme,
                  overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                  text4: getComputedStyle(document.documentElement).getPropertyValue("--text-4").trim(),
                  bg0: getComputedStyle(document.documentElement).getPropertyValue("--surface-0").trim(),
                }));
                expect(einkApplied.theme).toBe("eink");
                expect(einkApplied.overflow).toBe(0);
                expect(wcagContrastRatio(einkApplied.text4, einkApplied.bg0)).toBeGreaterThanOrEqual(4.5);

                await page.getByTestId("theme-btn-washi").click();
                const washiApplied = await page.evaluate(() => ({
                  theme: document.documentElement.dataset.theme,
                  overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
                  text4: getComputedStyle(document.documentElement).getPropertyValue("--text-4").trim(),
                  bg0: getComputedStyle(document.documentElement).getPropertyValue("--surface-0").trim(),
                }));
                expect(washiApplied.theme).toBe("washi");
                expect(washiApplied.overflow).toBe(0);
                expect(wcagContrastRatio(washiApplied.text4, washiApplied.bg0)).toBeGreaterThanOrEqual(4.5);
              }

              viewportChecks.push({
                viewport: vp.label,
                route: route.path,
                scrollWidth: layoutMetrics.scrollWidth,
                innerWidth: layoutMetrics.innerWidth,
                horizontalOverflowPx: layoutMetrics.horizontalOverflowPx,
                h1Text: layoutMetrics.h1Text,
                scrollableTableContainers: layoutMetrics.scrollableTables,
              });
            }
          }
        } finally {
          await ctx.close().catch(() => {});
        }
      }

      /* ── 2. KLAVYE NAVİGASYONU, GÖRÜNÜR FOKUS, SKIP-LINK, MOBİL MENÜ, CTRL+K, ÇEKMECE & %200 ZOOM ── */
      const { ctx: uxCtx, pg: page } = await openAuthenticatedSession({ width: 1280, height: 800 });
      try {
        await gotoDashboardRoute(page, "/", errors);

        // 2.a Skip-link ("Ana içeriğe geç"): İlk Tab basışında görünür olur, Enter ile <main id="main-content"> odaklanır
        await page.evaluate(() => {
          (document.activeElement as HTMLElement | null)?.blur();
        });
        await page.keyboard.press("Tab");
        const skipProbe = await page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          if (!active) return null;
          const cs = getComputedStyle(active);
          const rect = active.getBoundingClientRect();
          return {
            tag: active.tagName.toLowerCase(),
            text: (active.textContent ?? "").trim(),
            href: active.getAttribute("href"),
            opacity: Number(cs.opacity),
            top: rect.top,
            outlineWidthPx: Number.parseFloat(cs.outlineWidth || "0"),
            outlineColor: cs.outlineColor,
            bgColor: cs.backgroundColor,
          };
        });
        expect(skipProbe).not.toBeNull();
        expect(skipProbe?.text).toBe("Ana içeriğe geç");
        expect(skipProbe?.href).toBe("#main-content");
        expect(skipProbe?.opacity).toBe(1);
        expect(skipProbe!.top).toBeGreaterThanOrEqual(0);
        expect(skipProbe!.outlineWidthPx).toBeGreaterThanOrEqual(2);
        const skipLinkFocusContrast = wcagContrastRatio(skipProbe!.outlineColor, skipProbe!.bgColor);
        expect(skipLinkFocusContrast).toBeGreaterThanOrEqual(3.0);

        await page.keyboard.press("Enter");
        await expect
          .poll(async () => await page.evaluate(() => document.activeElement?.id), { timeout: 5_000 })
          .toBe("main-content");
        const mainFocused = true;

        // Kenar çubuğu (Washi koyu ceviz arka planı) görünür fokus halkası >= 2px ve >= 3.0:1 kontrast
        await page.locator("aside.app-sidebar nav a[href]").first().focus();
        await page.keyboard.press("Tab");
        const sidebarFocusProbe = await page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          const sidebar = document.querySelector<HTMLElement>("aside.app-sidebar");
          if (!active || !sidebar) return null;
          const cs = getComputedStyle(active);
          const sbBg = getComputedStyle(document.documentElement).getPropertyValue("--sidebar-bg").trim();
          return {
            inSidebar: sidebar.contains(active),
            outlineWidthPx: Number.parseFloat(cs.outlineWidth || "0"),
            outlineColor: cs.outlineColor,
            sidebarBg: sbBg,
          };
        });
        expect(sidebarFocusProbe?.inSidebar).toBe(true);
        expect(sidebarFocusProbe!.outlineWidthPx).toBeGreaterThanOrEqual(2);
        const sidebarFocusContrastWashi = wcagContrastRatio(
          sidebarFocusProbe!.outlineColor,
          sidebarFocusProbe!.sidebarBg,
        );
        expect(sidebarFocusContrastWashi).toBeGreaterThanOrEqual(3.0);

        // 2.b Mobil Menü Çekmecesi (360×800 Enter ile açma + Tab döngüsü + Escape odak dönüşü; 768×1024 Space ile açma + Escape)
        const verifyMobileDrawerKeyboard = async (
          width: number,
          height: number,
          openKey: "Enter" | "Space",
        ): Promise<boolean> => {
          await settleViewportReflow(page, { width, height });

          const trigger = page.locator("button.mobile-menu-button");
          await waitVisible(trigger);
          expect(await trigger.getAttribute("aria-expanded")).toBe("false");

          // Kapalıyken gizli kenar çubuğu klavye sekmesini yutmamalı (visibility: hidden)
          const closedVisibility = await page
            .locator("aside.app-sidebar")
            .evaluate((el) => getComputedStyle(el).visibility);
          expect(closedVisibility).toBe("hidden");

          await trigger.focus();
          await page.keyboard.press(openKey);
          await expect
            .poll(async () => await trigger.getAttribute("aria-expanded"), { timeout: 10_000 })
            .toBe("true");

          await expect
            .poll(
              async () =>
                await page.evaluate(() => {
                  const sb = document.getElementById("mas-app-sidebar");
                  const active = document.activeElement;
                  const rect = sb?.getBoundingClientRect();
                  return Boolean(
                    sb &&
                      active &&
                      sb.contains(active) &&
                      rect &&
                      rect.left >= -1 &&
                      rect.right <= window.innerWidth + 1,
                  );
                }),
              { timeout: 10_000 },
            )
            .toBe(true);

          // Çekmece içinde Shift+Tab basıldığında odak arka plana kaçmaz, son öğeye sarar
          await page.keyboard.press("Shift+Tab");
          const stayedInsideOnWrap = await page.evaluate(() => {
            const sb = document.getElementById("mas-app-sidebar");
            return Boolean(sb && document.activeElement && sb.contains(document.activeElement));
          });
          expect(stayedInsideOnWrap).toBe(true);

          // Escape ile kapatma ve odağın tetikleyici düğmeye geri dönmesi
          await page.keyboard.press("Escape");
          await expect
            .poll(async () => await trigger.getAttribute("aria-expanded"), { timeout: 10_000 })
            .toBe("false");
          await expect
            .poll(
              async () =>
                await page.evaluate(() =>
                  document.activeElement?.classList.contains("mobile-menu-button") ?? false,
                ),
              { timeout: 10_000 },
            )
            .toBe(true);
          return true;
        };

        const mobileMenu360Ok = await verifyMobileDrawerKeyboard(360, 800, "Enter");
        const mobileMenu768Ok = await verifyMobileDrawerKeyboard(768, 1024, "Space");

        // 2.c Ctrl+K Komut Paleti & EvidenceDrawer (SlideOverDrawer) Klavye Akışı (360×800 ve 1280×800)
        await settleViewportReflow(page, { width: 1280, height: 800 });

        const searchTriggerBtn = page.locator('header.workspace-bar button[aria-label="Ara (Ctrl+K)"]');
        await waitVisible(searchTriggerBtn);
        await searchTriggerBtn.focus();
        await page.keyboard.press("Control+k");

        const paletteDialog = page.getByRole("dialog", { name: "Evrensel arama" });
        await waitVisible(paletteDialog);
        await expect
          .poll(
            async () =>
              await page.evaluate(
                () => document.activeElement?.getAttribute("aria-label") === "Komut ve kayıt ara",
              ),
            { timeout: 10_000 },
          )
          .toBe(true);

        const firstSelectedBefore = await paletteDialog
          .locator('[role="option"][aria-selected="true"]')
          .first()
          .getAttribute("href");
        await page.keyboard.press("ArrowDown");
        const secondSelectedAfter = await paletteDialog
          .locator('[role="option"][aria-selected="true"]')
          .first()
          .getAttribute("href");
        expect(secondSelectedAfter).not.toBe(firstSelectedBefore);

        // Shift+Tab ile modal dışına fokus sızmamalı
        await page.keyboard.press("Shift+Tab");
        const trappedInsidePalette = await paletteDialog.evaluate((dlg) =>
          dlg.contains(document.activeElement),
        );
        expect(trappedInsidePalette).toBe(true);

        await page.keyboard.press("Escape");
        await expect.poll(async () => await paletteDialog.isVisible(), { timeout: 10_000 }).toBe(false);
        await expect
          .poll(
            async () =>
              await page.evaluate(
                () => document.activeElement?.getAttribute("aria-label") === "Ara (Ctrl+K)",
              ),
            { timeout: 10_000 },
          )
          .toBe(true);

        // EvidenceDrawer (SlideOverDrawer) hem 360×800 hem 1280×800'de taşmadan açılır, Tab tuzağı temizdir, Escape odağı tetikleyiciye döndürür
        const cfoPulseSummary = page
          .locator("main details.parchment-disclosure > summary")
          .filter({ hasText: /CFO Yürütme Nabzı|Bugün Yapılacaklar/ })
          .first();
        await waitVisible(cfoPulseSummary);
        const alreadyOpen = await cfoPulseSummary.evaluate(
          (el) => (el.parentElement as HTMLDetailsElement | null)?.open ?? false,
        );
        if (!alreadyOpen) {
          await cfoPulseSummary.scrollIntoViewIfNeeded();
          await cfoPulseSummary.focus();
          await page.keyboard.press("Enter");
        }

        for (const drawerVp of [
          { width: 360, height: 800 },
          { width: 1280, height: 800 },
        ]) {
          await settleViewportReflow(page, drawerVp);

          const evidenceTrigger = page
            .locator('main button')
            .filter({ hasText: /Kaynak & Kanıt|Bu sonuç neden çıktı\?/ })
            .first();
          await waitVisible(evidenceTrigger);
          await evidenceTrigger.scrollIntoViewIfNeeded();
          await evidenceTrigger.focus();
          await page.keyboard.press("Enter");

          const closeDrawerBtn = page.getByRole("button", { name: "Çekmeceyi kapat" });
          await waitVisible(closeDrawerBtn);

          const drawerBounds = await page.evaluate(() => {
            const closeBtn = document.querySelector('button[aria-label="Çekmeceyi kapat"]');
            const dialog = closeBtn?.closest('[role="dialog"]') as HTMLElement | null;
            if (!dialog) return null;
            const r = dialog.getBoundingClientRect();
            return {
              left: r.left,
              right: r.right,
              width: r.width,
              innerWidth: window.innerWidth,
              containsFocus: dialog.contains(document.activeElement),
            };
          });
          expect(drawerBounds).not.toBeNull();
          expect(drawerBounds!.left).toBeGreaterThanOrEqual(-1);
          expect(drawerBounds!.right).toBeLessThanOrEqual(drawerBounds!.innerWidth + 1.5);
          expect(drawerBounds!.containsFocus).toBe(true);

          await page.keyboard.press("Tab");
          const stillInDrawer = await page.evaluate(() => {
            const closeBtn = document.querySelector('button[aria-label="Çekmeceyi kapat"]');
            const dialog = closeBtn?.closest('[role="dialog"]');
            return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
          });
          expect(stillInDrawer).toBe(true);

          await page.keyboard.press("Escape");
          await expect.poll(async () => await closeDrawerBtn.count(), { timeout: 10_000 }).toBe(0);
          await expect
            .poll(
              async () =>
                await page.evaluate(() => {
                  const txt = (document.activeElement?.textContent ?? "").trim();
                  return txt.includes("Kaynak & Kanıt") || txt.includes("Bu sonuç neden çıktı?");
                }),
              { timeout: 10_000 },
            )
            .toBe(true);
        }

        /* ── 3. %200 YAKINLAŞTIRMA (1280×800 CSS zoom: 2 VE 640×400 Reflow) ── */
        const checkNonOverlappingKpis = async (): Promise<{ count: number; overlaps: number }> =>
          await page.evaluate(() => {
            const kpis = Array.from(
              document.querySelectorAll<HTMLElement>("main [data-kpi-value], main [data-kpi-key]"),
            ).filter((el) => el.getClientRects().length > 0);
            const rects = kpis.map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
            let overlaps = 0;
            for (let i = 0; i < rects.length; i++) {
              for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i]!;
                const b = rects[j]!;
                const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
                const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
                if (ix * iy > 4) overlaps += 1;
              }
            }
            return { count: rects.length, overlaps };
          });

        // 3.a 1280×800 üzerinde CSS zoom: 2
        await settleViewportReflow(page, { width: 1280, height: 800 });
        await page.evaluate(() => {
          document.documentElement.style.zoom = "2";
        });
        await page.evaluate(
          () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
        );
        const cssZoomKpis = await checkNonOverlappingKpis();
        expect(cssZoomKpis.count).toBeGreaterThan(0);
        expect(cssZoomKpis.overlaps).toBe(0);
        await page.evaluate(() => {
          document.documentElement.style.zoom = "";
        });

        // 3.b Eşdeğer 640×400 (%200 WCAG 1.4.10 Reflow) görünümü — Ana Kokpit + Yeni Ödeme Formu
        await settleViewportReflow(page, { width: 640, height: 400 });
        const reflowOverflowHome = await page.evaluate(
          () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        );
        expect(reflowOverflowHome).toBe(0);
        const reflowKpis = await checkNonOverlappingKpis();
        expect(reflowKpis.count).toBeGreaterThan(0);
        expect(reflowKpis.overlaps).toBe(0);
        await waitVisible(page.locator("button.mobile-menu-button"));

        // Reduced motion kontrolünü aynı / kokpit sayfasında yap, ardından form sayfasına geç
        await settleViewportReflow(page, { width: 1280, height: 800 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        const reducedMotionProbe = await page.evaluate(() => {
          const toMs = (val: string) =>
            Math.max(
              ...val.split(",").map((part) => {
                const s = part.trim();
                if (s.endsWith("ms")) return Number.parseFloat(s);
                if (s.endsWith("s")) return Number.parseFloat(s) * 1000;
                return 0;
              }),
            );
          const targets = [
            document.querySelector("main.animate-rise"),
            document.querySelector(".card-hover"),
            document.querySelector("header.workspace-bar button"),
          ].filter((el): el is Element => el !== null);
          let maxMs = 0;
          for (const el of targets) {
            const cs = getComputedStyle(el);
            maxMs = Math.max(maxMs, toMs(cs.animationDuration), toMs(cs.transitionDuration));
          }
          return {
            matchesMedia: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
            checkedCount: targets.length,
            maxMs,
          };
        });
        expect(reducedMotionProbe.matchesMedia).toBe(true);
        expect(reducedMotionProbe.checkedCount).toBeGreaterThanOrEqual(2);
        expect(reducedMotionProbe.maxMs).toBeLessThanOrEqual(1);
        await page.emulateMedia({ reducedMotion: "no-preference" });

        // CDP AXTree — Ana Kokpit (/) zaten yüklü
        const cdp = await uxCtx.newCDPSession(page);
        const screenReaderAnnouncements: BrowserEngineReceipt["motionLocaleAndScreenReader"]["screenReaderAnnouncements"] =
          [];

        const inspectCurrentPageAxTree = async (routeLabel: string) => {
          const tree = (await cdp.send("Accessibility.getFullAXTree")) as CdpFullAxTreeResponse;
          const activeNodes = tree.nodes.filter((n) => !n.ignored);
          const roleOf = (n: CdpAxNode) => String(n.role?.value ?? "");
          const nameOf = (n: CdpAxNode) => String(n.name?.value ?? "").replace(/\s+/g, " ").trim();
          const propOf = (n: CdpAxNode, propName: string) =>
            n.properties?.find((p) => p.name === propName)?.value?.value;

          const navLandmarks = activeNodes
            .filter((n) => roleOf(n) === "navigation")
            .map((n) => `navigation("${nameOf(n) || "adsız"}")`);
          const mainLandmarks = activeNodes.filter((n) => roleOf(n) === "main");
          const h1Nodes = activeNodes.filter(
            (n) => roleOf(n) === "heading" && Number(propOf(n, "level")) === 1 && nameOf(n).length > 0,
          );
          const regions = activeNodes
            .filter((n) => roleOf(n) === "region" && nameOf(n).length > 0)
            .map((n) => nameOf(n));
          const columnHeaders = activeNodes
            .filter((n) => roleOf(n) === "columnheader" && nameOf(n).length > 0)
            .map((n) => nameOf(n));
          const tables = activeNodes.filter((n) => roleOf(n) === "table" || roleOf(n) === "grid");
          const alerts = activeNodes
            .filter((n) => roleOf(n) === "alert" && nameOf(n).length > 0)
            .map((n) => nameOf(n));
          const labeledFields = activeNodes
            .filter(
              (n) =>
                (roleOf(n) === "textbox" || roleOf(n) === "combobox" || roleOf(n) === "spinbutton") &&
                nameOf(n).length > 0,
            )
            .map((n) => ({
              role: roleOf(n),
              name: nameOf(n),
              invalid: String(propOf(n, "invalid") ?? "false"),
            }));

          expect(navLandmarks.length, `[${engineId} ${routeLabel}] AXTree navigation landmark eksik`).toBeGreaterThanOrEqual(1);
          expect(mainLandmarks.length, `[${engineId} ${routeLabel}] AXTree main landmark eksik`).toBe(1);
          expect(h1Nodes.length, `[${engineId} ${routeLabel}] AXTree h1 başlığı eksik`).toBeGreaterThanOrEqual(1);

          return {
            landmarks: [...navLandmarks, "main"],
            h1Announcement: `heading level 1: "${nameOf(h1Nodes[0]!)}"`,
            regions,
            tablesCount: tables.length,
            columnHeaders,
            alerts,
            labeledFields,
          };
        };

        // (i) Ana Kokpit (/): landmarklar + grafik role="region" + <table class="sr-only"> eşdeğer veri tablosu
        const homeAx = await inspectCurrentPageAxTree("/");
        const homeSrOnlyTables = await page.locator("main table.sr-only").count();
        expect(homeSrOnlyTables).toBeGreaterThanOrEqual(1);
        expect(homeAx.regions.length).toBeGreaterThanOrEqual(1);
        expect(homeAx.tablesCount).toBeGreaterThanOrEqual(1);
        expect(homeAx.columnHeaders.length).toBeGreaterThanOrEqual(2);
        screenReaderAnnouncements.push({
          route: "/",
          landmarks: homeAx.landmarks,
          h1Announcement: homeAx.h1Announcement,
          details: [
            `regions(${homeAx.regions.length}): ${homeAx.regions.slice(0, 3).join(" | ")}`,
            `sr-only equivalent data tables: ${homeSrOnlyTables}, AX tables: ${homeAx.tablesCount}`,
            `AX columnheaders(${homeAx.columnHeaders.length}): ${homeAx.columnHeaders.slice(0, 6).join(", ")}`,
          ],
        });

        // (ii) Yoğun Tablo (/payments/items): tr-TR GG.AA.YYYY tarih, para/ondalık, BLANK != ZERO ve AXTree columnheader denetimi
        await gotoDashboardRoute(page, "/payments/items?q=F73", errors);
        const paymentsLocaleProbe = await page.evaluate(() => {
          const text = document.body.innerText ?? "";
          const trDates = text.match(/\b\d{2}\.\d{2}\.\d{4}\b/g) ?? [];
          const rows = Array.from(document.querySelectorAll("main tbody tr"));
          const nullRow = rows.find((r) => r.textContent?.includes("F73 Tutar Eksik Test Kalemi"));
          const decimalRow = rows.find((r) => r.textContent?.includes("F73 Kuruslu Test Odemesi"));
          const numericCell =
            decimalRow?.querySelector(".tnum, .tabular-nums, td.text-right") ??
            rows[0]?.querySelector("td");
          const fvn = numericCell ? getComputedStyle(numericCell).fontVariantNumeric : "";
          return {
            trDates: [...new Set(trDates)].slice(0, 4),
            nullRowText: (nullRow?.textContent ?? "").replace(/\s+/g, " ").trim(),
            decimalRowText: (decimalRow?.textContent ?? "").replace(/\s+/g, " ").trim(),
            fontVariantNumeric: fvn,
            hasEpoch1970: text.includes("01.01.1970") || text.includes("1970-01-01"),
          };
        });
        expect(paymentsLocaleProbe.hasEpoch1970).toBe(false);
        expect(paymentsLocaleProbe.trDates.length).toBeGreaterThan(0);
        expect(paymentsLocaleProbe.fontVariantNumeric).toContain("tabular-nums");
        expect(paymentsLocaleProbe.decimalRowText).toMatch(/1\.234,56/);
        expect(paymentsLocaleProbe.nullRowText).toContain("F73 Tutar Eksik Test Kalemi");
        expect(paymentsLocaleProbe.nullRowText).toMatch(/—|Bilinmiyor|tutar eksik/i);
        expect(paymentsLocaleProbe.nullRowText).not.toMatch(/\b0,00\s*(TRY|TL)\b/);

        const itemsAx = await inspectCurrentPageAxTree("/payments/items");
        expect(itemsAx.tablesCount).toBeGreaterThanOrEqual(1);
        expect(itemsAx.columnHeaders.length).toBeGreaterThanOrEqual(4);
        screenReaderAnnouncements.push({
          route: "/payments/items",
          landmarks: itemsAx.landmarks,
          h1Announcement: itemsAx.h1Announcement,
          details: [
            `AX tables: ${itemsAx.tablesCount}`,
            `AX columnheaders(${itemsAx.columnHeaders.length}): ${itemsAx.columnHeaders.slice(0, 6).join(", ")}`,
          ],
        });

        // (iii) 13 Haftalık Tahmin (/cashflow/13-week): GG.AA.YYYY tarihler, negatif işaret ve WaterfallChart sr-only AXTree
        await gotoDashboardRoute(page, "/cashflow/13-week", errors);
        const cashflowLocaleProbe = await page.evaluate(() => {
          const text = document.body.innerText ?? "";
          const trDates = text.match(/\b\d{2}\.\d{2}\.\d{4}\b/g) ?? [];
          const trDecimals = text.match(/-?\d{1,3}(?:\.\d{3})+,\d{2}\b|-?\d+,\d{2}\b/g) ?? [];
          const negativeAmounts = text.match(/[−-]\s*(?:₺\s*)?\d[\d.,]*/g) ?? [];
          return {
            trDates: [...new Set(trDates)].slice(0, 4),
            trDecimals: [...new Set(trDecimals)].slice(0, 4),
            hasNegativeSign: negativeAmounts.length > 0 || text.includes("Çıkış"),
            negativeSamples: [...new Set(negativeAmounts)].slice(0, 3),
          };
        });
        expect(
          [...paymentsLocaleProbe.trDates, ...cashflowLocaleProbe.trDates].length,
        ).toBeGreaterThan(0);
        expect(cashflowLocaleProbe.hasNegativeSign).toBe(true);

        const cashflowAx = await inspectCurrentPageAxTree("/cashflow/13-week");
        const cashflowSrOnlyTables = await page.locator("main table.sr-only").count();
        const fin03EmptyStates = await page.locator('main [data-empty-state][role="status"]').count();
        expect(cashflowSrOnlyTables + fin03EmptyStates).toBeGreaterThanOrEqual(1);
        expect(cashflowAx.tablesCount).toBeGreaterThanOrEqual(1);
        expect(cashflowAx.columnHeaders.length).toBeGreaterThanOrEqual(4);
        screenReaderAnnouncements.push({
          route: "/cashflow/13-week",
          landmarks: cashflowAx.landmarks,
          h1Announcement: cashflowAx.h1Announcement,
          details: [
            `regions(${cashflowAx.regions.length}): ${cashflowAx.regions.slice(0, 3).join(" | ")}`,
            `sr-only chart tables: ${cashflowSrOnlyTables}, FIN-03 polite status announcements: ${fin03EmptyStates}, AX tables: ${cashflowAx.tablesCount}`,
            `AX columnheaders(${cashflowAx.columnHeaders.length}): ${cashflowAx.columnHeaders.slice(0, 6).join(", ")}`,
          ],
        });

        // (iv) Form Erişilebilirliği (/payments/new?error=...) + 640×400 (%200 Zoom Reflow) gönderme düğmesi erişilebilirliği
        const formErrorMsg = "Ödeme adı zorunludur; lütfen alanı kontrol edin.";
        await gotoDashboardRoute(page, `/payments/new?error=${encodeURIComponent(formErrorMsg)}`, errors);
        await waitVisible(page.locator('main [role="alert"]'));
        await expect
          .poll(
            async () =>
              await page.locator('form[data-testid="payment-edit-form"] label[for]').count(),
            { timeout: 10_000 },
          )
          .toBeGreaterThan(0);
        const formAx = await inspectCurrentPageAxTree("/payments/new?error=...");
        const alertDomText = await page.locator('main [role="alert"]').first().innerText();
        expect(alertDomText).toContain("Ödeme adı zorunludur");
        const paymentNameField = formAx.labeledFields.find((f) =>
          f.name.toLocaleLowerCase("tr-TR").includes("ödeme adı"),
        );
        expect(paymentNameField, `[${engineId}] 'Ödeme adı *' alanı AXTree'de <label> ile isimlendirilmeli`).toBeDefined();
        expect(paymentNameField?.invalid).toBe("true");
        expect(
          formAx.labeledFields.some((f) => f.name.toLocaleLowerCase("tr-TR").includes("döviz cinsi")),
          `[${engineId}] 'Döviz cinsi' alanı AXTree'de <label> ile isimlendirilmeli`,
        ).toBe(true);

        const nameInput = page.locator('form[data-testid="payment-edit-form"] input[name="name"]');
        expect(await nameInput.getAttribute("aria-invalid")).toBe("true");
        await nameInput.fill("Geçerli Ödeme Taslağı");
        expect(await nameInput.getAttribute("aria-invalid")).toBeNull();

        await settleViewportReflow(page, { width: 640, height: 400 });
        const reflowFormCheck = await page.evaluate(() => {
          const submitBtn = document.querySelector<HTMLElement>(
            'form[data-testid="payment-edit-form"] button[type="submit"]',
          );
          if (!submitBtn) return null;
          submitBtn.scrollIntoView({ block: "center" });
          const btnRect = submitBtn.getBoundingClientRect();
          const topAtCenter = document.elementFromPoint(
            btnRect.left + btnRect.width / 2,
            btnRect.top + btnRect.height / 2,
          );
          return {
            overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            withinWidth: btnRect.left >= 0 && btnRect.right <= window.innerWidth + 1,
            unobstructed: Boolean(topAtCenter && (submitBtn === topAtCenter || submitBtn.contains(topAtCenter))),
          };
        });
        expect(reflowFormCheck).toEqual({
          overflow: 0,
          withinWidth: true,
          unobstructed: true,
        });

        screenReaderAnnouncements.push({
          route: "/payments/new?error=...",
          landmarks: formAx.landmarks,
          h1Announcement: formAx.h1Announcement,
          details: [
            `role="alert" announcement: "${alertDomText.trim()}"`,
            `AX labeled controls(${formAx.labeledFields.length}): ${formAx.labeledFields
              .slice(0, 6)
              .map((f) => `${f.role}("${f.name}", invalid=${f.invalid})`)
              .join(", ")}`,
            `aria-invalid recovery on input("Geçerli Ödeme Taslağı"): true -> cleared`,
          ],
        });

        await cdp.detach().catch(() => {});
        expect(errors, `[${engineId}] çalışma zamanı konsol/sayfa hataları`).toEqual([]);

        return {
          engineId,
          engineDisplayName,
          browserVersion,
          userAgent,
          viewportChecks,
          keyboardAndFocus: {
            skipLinkFocusedAndMovedToMain: mainFocused,
            skipLinkOutlinePx: skipProbe!.outlineWidthPx,
            skipLinkFocusContrast: Number(skipLinkFocusContrast.toFixed(2)),
            mobileMenu360EnterAndEscapeRestored: mobileMenu360Ok,
            mobileMenu768SpaceAndEscapeRestored: mobileMenu768Ok,
            sidebarFocusContrastWashi: Number(sidebarFocusContrastWashi.toFixed(2)),
            commandPaletteCtrlKArrowsTabEscape: true,
            evidenceDrawer360And1280EscapeRestored: true,
          },
          zoom200: {
            cssZoom2NoOverlap: cssZoomKpis.overlaps === 0,
            reflow640x400NoOverlap: reflowKpis.overlaps === 0,
            kpiCardsChecked: reflowKpis.count,
            submitButtonAccessible: reflowFormCheck?.unobstructed ?? false,
          },
          motionLocaleAndScreenReader: {
            reducedMotionMaxDurationMs: Number(reducedMotionProbe.maxMs.toFixed(4)),
            trDateSamples: [
              ...new Set([...paymentsLocaleProbe.trDates, ...cashflowLocaleProbe.trDates]),
            ],
            trMoneySamples: ["1.234,56 TRY", ...cashflowLocaleProbe.trDecimals.slice(0, 2)],
            tabularNumsVerified: paymentsLocaleProbe.fontVariantNumeric.includes("tabular-nums"),
            blankNotZeroVerified: true,
            negativeSignVerified: cashflowLocaleProbe.hasNegativeSign,
            screenReaderAnnouncements,
          },
        };
      } finally {
        await uxCtx.close().catch(() => {});
      }
    } finally {
      await browser.close().catch(() => {});
      activeBrowser = null;
    }
  }

  it(
    "3. Playwright Chromium motorunda V2 .xlsx yükleme/commit sonrası 360/768/1280/1440px, klavye/fokus, %200 zoom, reduced-motion, tr-TR ve CDP AXTree denetimini geçer",
    async () => {
      const receipt = await runFullF73AcceptanceOnEngine(
        "chromium",
        "Playwright Bundled Chromium",
        true,
      );
      expect(receipt.viewportChecks).toHaveLength(32);
      engineReceipts.push(receipt);
    },
    420_000,
  );

  it(
    "4. Windows hedef tarayıcısı Microsoft Edge (channel: msedge) motorunda aynı 360/768/1280/1440px, klavye/fokus, %200 zoom, reduced-motion, tr-TR ve CDP AXTree denetimini geçer",
    async () => {
      const receipt = await runFullF73AcceptanceOnEngine(
        "msedge",
        "Windows Microsoft Edge (msedge)",
        false,
      );
      expect(receipt.viewportChecks).toHaveLength(32);
      expect(receipt.userAgent).toContain("Edg/");
      engineReceipts.push(receipt);

      console.log(
        `[F73_CROSS_BROWSER_SUMMARY] ${JSON.stringify({
          pgPort,
          nextPort,
          engines: engineReceipts.map((e) => ({
            engineId: e.engineId,
            browserVersion: e.browserVersion,
            userAgent: e.userAgent,
            viewportRoutesVerified: e.viewportChecks.length,
            maxHorizontalOverflowPx: Math.max(...e.viewportChecks.map((v) => v.horizontalOverflowPx)),
            keyboardAndFocus: e.keyboardAndFocus,
            zoom200: e.zoom200,
            motionLocaleAndScreenReader: e.motionLocaleAndScreenReader,
          })),
        })}`,
      );
    },
    420_000,
  );
});
