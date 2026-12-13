// F7.4 · Grafik ve Veri Etiketi — Tooltip, Legend, Filtre Senkronu, Kanonik Sözlük, Büyük Veri (365+ / 220+),
// Eksik Veri (BLANK != ZERO) Boşluğu vs Ölçülmüş 0, Negatif Tutar Bölgesi, Kur (GBP dahil 5 Kova) & Tazelik,
// Grafiğe Tıklayınca Filtreli Tabloya İniş, Grafik == Veri Tablosu == Baskı (@media print) == CSV/XLSX Export
// Birebir Toplam Mutabakatı ve Yükleme / Hatalı Kaynak Görsel Kanıt Kabul Süiti.
//
// Sahip: UX-01 (F9 operasyon sorumlusu OPS-02'den bağımsız UX sorumlusu — Uygulama Emri #5)
//
// KUTSAL CANLI DB & PORT KALKANI:
// - 127.0.0.1:5432 / mas_radar_dev veritabanına ve canlı 3000 portuna KESİNLİKLE bağlanılmaz (0 sorgu/yazım).
// - Tüm DB işlemleri geçici scratch dizinindeki izole PostgreSQL 16.14 kümesinde
//   (127.0.0.1:55474 / mas_radar_f74_verify) yürütülür.
// - Test sonunda `finally` bloğunda tarayıcı ve Next.js sunucusu kapatılır,
//   `DROP DATABASE IF EXISTS mas_radar_f74_verify WITH (FORCE)` (`pg_database = 0`) doğrulanır,
//   `pg_ctl stop -m immediate` çalıştırılır ve tüm scratch / `.next-f74-verify` dizinleri silinir.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Download,
  type Locator,
  type Page,
} from "@playwright/test";
import { hash as argon2Hash } from "@node-rs/argon2";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CURRENCY_OPTIONS } from "@/components/charts/payments-chart-lazy";
import {
  aggregateChartGranularity,
  chartDomain,
  chartToCsv,
  extractOverdueSummary,
  filterChartPeriod,
  formatChartValue,
  inferChartKpiKey,
  resolvePointDrillDownHref,
  type ChartModel,
  type ChartPoint,
} from "@/lib/analytics/chart";
import { heatmapModel, treemapModel, waterfallModel } from "@/lib/analytics/chart-types";
import {
  capacityModel,
  cashTrendModel,
  debtServiceModel,
  incomeExpenseModel,
  paymentPressureModel,
  profitabilityModel,
} from "@/lib/analytics/models";
import type { AppRole } from "@/lib/authz/matrix";
import { CANONICAL_KPI_DICTIONARY } from "@/lib/metrics/kpi-dictionary";
import { decimal, round2, sumMoney } from "@/lib/money";
import { paymentDashboardChart } from "@/lib/radar/payment-dashboard-chart";
import { istanbulDateISO } from "@/lib/reports/rules";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";
import { ruleFor } from "../interaction/manifest";

const SCREENSHOT_DIR = path.join(
  process.cwd(),
  "docs",
  "release-evidence",
  "pr-2026-11-28",
  "screenshots",
);

interface ScreenshotProof {
  filename: string;
  relativePath: string;
  bytes: number;
  sha256: string;
  pngMagicVerified: boolean;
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
      // Sunucu henüz hazır değil; tekrar dene.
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

function verifyAndHashPng(filePath: string): ScreenshotProof {
  const buf = readFileSync(filePath);
  const st = statSync(filePath);
  const pngMagic =
    buf.length > 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;
  expect(pngMagic, `${filePath} geçerli PNG sihirli başlığı taşımalı`).toBe(true);
  expect(st.size).toBeGreaterThan(2_000);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  return {
    filename: path.basename(filePath),
    relativePath: path.relative(process.cwd(), filePath).split(path.sep).join("/"),
    bytes: st.size,
    sha256,
    pngMagicVerified: pngMagic,
  };
}

function parseCsvRows(csvText: string): string[][] {
  const clean = csvText.replace(/^\ufeff/, "").trim();
  if (!clean) return [];
  return clean.split(/\r?\n/).map((line) => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  });
}

async function readDownloadBuffer(dl: Download, scratchDir: string, name: string): Promise<Buffer> {
  const target = path.join(scratchDir, name);
  await dl.saveAs(target);
  return readFileSync(target);
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf Motor, 365+ Büyük Veri Kuruş Hassasiyeti, BLANK != ZERO, GBP & Sözlük Birim Testleri
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F7.4 · Grafik Motoru, Büyük Veri (365+ Gün / 220+ Parça), BLANK != ZERO, GBP ve Sözlük Birim Testleri", () => {
  it("1. 365 günlük büyük veri toplulaştırmasında (Günlük -> Haftalık -> Aylık) sumMoney ile kuruş kayması 0,00'dır ve NULL boşluklar 0 sayılmaz", () => {
    const startMs = Date.UTC(2026, 0, 1);
    const trickyDecimals = [100.1, 200.2, 333.33, 1262.15, 70.29, 19.99, 0.01, 450.75];

    // Bağımsız big.js oracle toplamı
    let oracleKnownSum = decimal(0);
    let oracleNullCount = 0;
    let oracleZeroCount = 0;
    let naiveFloatSum = 0;

    const points: ChartPoint[] = Array.from({ length: 365 }, (_, idx) => {
      const iso = new Date(startMs + idx * 86_400_000).toISOString().slice(0, 10);
      if (idx % 30 === 14) {
        oracleNullCount += 1;
        return { key: iso, label: iso, value: null, href: `/payments/calendar?date=${iso}` };
      }
      if (idx % 35 === 7) {
        oracleZeroCount += 1;
        return { key: iso, label: iso, value: 0, href: `/payments/calendar?date=${iso}` };
      }
      const val = trickyDecimals[idx % trickyDecimals.length]!;
      oracleKnownSum = oracleKnownSum.plus(val);
      naiveFloatSum += val;
      return { key: iso, label: iso, value: val, href: `/payments/calendar?date=${iso}` };
    });

    const expectedTotal = round2(oracleKnownSum);
    expect(oracleNullCount).toBe(12);
    expect(oracleZeroCount).toBe(11);
    // Ham IEEE-754 float toplamının kesirli sapma ürettiğinin negatif kanıtı:
    expect(Number.isInteger(naiveFloatSum * 100)).toBe(false);

    const dailyModel: ChartModel = {
      title: "365 Günlük Büyük Veri Nakit Akışı",
      description: "Yıllık günlük akış testi",
      sourceLabel: "payment_instances",
      asOf: "2026-01-01",
      timeDirection: "forward",
      summaryMode: "sum",
      currencyCode: "TRY",
      unknownCount: oracleNullCount,
      series: [
        {
          id: "flow",
          label: "Günlük Çıkış",
          tone: "negative",
          format: "currency",
          points,
        },
      ],
    };

    const weekly = aggregateChartGranularity(dailyModel, "week");
    const monthly = aggregateChartGranularity(dailyModel, "month");

    expect(monthly.series[0]!.points).toHaveLength(12);
    expect(weekly.series[0]!.points.length).toBeGreaterThanOrEqual(52);

    const weeklyTotal = sumMoney(
      weekly.series[0]!.points.map((p) => p.value).filter((v): v is number => v != null),
    );
    const monthlyTotal = sumMoney(
      monthly.series[0]!.points.map((p) => p.value).filter((v): v is number => v != null),
    );

    expect(weeklyTotal).toBe(expectedTotal);
    expect(monthlyTotal).toBe(expectedTotal);

    // chartToCsv paritesi: NULL noktalar "" (boş), ölçülmüş 0 noktalar "0", bilinen toplam == oracle
    const csv = chartToCsv(dailyModel);
    const parsedRows = parseCsvRows(csv);
    expect(parsedRows).toHaveLength(366); // 1 başlık + 365 veri satırı
    const bodyRows = parsedRows.slice(1);
    const csvEmptyCount = bodyRows.filter((r) => r[2] === "").length;
    const csvZeroCount = bodyRows.filter((r) => r[2] === "0").length;
    const csvNumericTotal = sumMoney(
      bodyRows.filter((r) => r[2] !== "").map((r) => Number(r[2])),
    );
    expect(csvEmptyCount).toBe(oracleNullCount);
    expect(csvZeroCount).toBe(oracleZeroCount);
    expect(csvNumericTotal).toBe(expectedTotal);
  });

  it("2. 220 kategorik parçalık büyük üretim kârlılık serisi sessizce 40'ta kesilmez; negatif domain, 0 ekseni, GBP, sözlük ve drill-down URL çözümleyicisi eksiksiz çalışır", () => {
    // DEC-F04-01: PaymentsChartLazy GBP dahil 5 kur seçeneği
    expect(CURRENCY_OPTIONS.map((o) => o.value)).toEqual([
      "CONSOLIDATED",
      "TRY",
      "USD",
      "EUR",
      "GBP",
    ]);

    expect(formatChartValue(1450.5, "currency", "GBP")).toBe("1.450,50 GBP");
    expect(formatChartValue(-45210.75, "currency", "TRY")).toBe("-45.210,75 TL");
    expect(formatChartValue(0, "currency", "TRY")).toBe("0 TL");
    expect(formatChartValue(null, "currency", "TRY")).toBe("TUTAR EKSİK");

    const parts220 = Array.from({ length: 220 }, (_, i) => ({
      part_code: `PRT-${String(i + 1).padStart(3, "0")}`,
      part_name: `Parça ${i + 1}`,
      margin_rate: i % 25 === 0 ? null : i % 18 === 3 ? 0 : (i - 40) / 250,
    }));
    const prof220 = profitabilityModel(parts220, "2026-11-28", { basis: "actual_7xx" });
    expect(prof220.series[0]!.points).toHaveLength(220);
    expect(prof220.unknownCount).toBe(9);
    expect(prof220.kpiKey).toBe("part_margin");

    const dom = chartDomain(prof220, { scaleMode: "window", headroomPct: 0.15 });
    expect(dom.min).toBeLessThan(0); // Negatif marj bölgesi (< 0) eksene dahil
    expect(dom.max).toBeGreaterThan(0);

    // Kanonik sözlük bağlantısı
    const modelsToCheck: ChartModel[] = [
      cashTrendModel([{ monthStart: "2026-12-01", opening: 5000, income: 2000, expense: 8500, closing: -1500 }], "2026-11-28"),
      incomeExpenseModel([{ monthStart: "2026-12-01", opening: 5000, income: null, expense: 3000, closing: null }], "2026-11-28"),
      paymentPressureModel([], "2026-11-28"),
      debtServiceModel([], "2026-11-28"),
      prof220,
      paymentDashboardChart([], "2026-11-28", undefined, { currencyCode: "GBP", currencyLabel: "GBP" }),
    ];
    for (const m of modelsToCheck) {
      const kpiKey = inferChartKpiKey(m);
      expect(kpiKey, `${m.title} kanonik KPI sözlüğüne bağlı olmalı`).not.toBeNull();
      const entry = CANONICAL_KPI_DICTIONARY[kpiKey!];
      expect(entry.formula.length).toBeGreaterThan(5);
      expect(entry.nullVsZeroRule).toContain("BLANK");
    }

    // Drill-down URL çözümleyici tüm hedef sayfalara doğru filtre parametrelerini üretir
    const debtM = debtServiceModel(
      [{ id: "c1", dueDate: "2026-12-10", amount: 25000, currency: "TRY", direction: "outflow", kind: "check", label: "Çek 1" }],
      "2026-11-28",
    );
    const checkSeries = debtM.series.find((s) => s.id === "check")!;
    expect(
      resolvePointDrillDownHref(debtM, checkSeries, checkSeries.points[0]!, { includeSeriesFilter: true }),
    ).toBe("/finance/maturities?month=2026-12&kind=check");

    const capM = capacityModel(
      [{ operation_type: "freze", utilization_rate: 0.84, capacity_model_name: "Ana" }],
      "2026-11-28",
    );
    expect(
      resolvePointDrillDownHref(capM, capM.series[0]!, capM.series[0]!.points[0]!),
    ).toBe("/production/capacity?op=freze");

    expect(
      resolvePointDrillDownHref(prof220, prof220.series[0]!, prof220.series[0]!.points[1]!),
    ).toBe("/production/profitability?basis=actual&part=PRT-002");

    const gbpDash = paymentDashboardChart(
      [
        {
          dueDate: "2026-12-18",
          status: "planned",
          count: 1,
          knownAmount: 1450.5,
          knownCount: 1,
          unknownCount: 0,
          maxAmount: 1450.5,
          openCount: 1,
          flagKnownSum: 1450.5,
          flagMaxAmount: 1450.5,
          flagForeignCount: 0,
          foreignCurrencyCount: 0,
          criticalCount: 0,
          flexibleCount: 1,
          optionalCount: 0,
          unclassifiedCount: 0,
        },
      ],
      "2026-11-28",
      undefined,
      { currencyCode: "GBP", currencyLabel: "GBP" },
    );
    const plannedGbp = gbpDash.series.find((s) => s.id === "planned")!;
    expect(
      resolvePointDrillDownHref(gbpDash, plannedGbp, plannedGbp.points[0]!, { includeSeriesFilter: true }),
    ).toBe("/payments/calendar?date=2026-12-18&currency=GBP&status=planned");

    // Vadesi geçmiş özet fallback URL'si var olan `/payments/items?status=overdue` rotasına düşer
    const ov = extractOverdueSummary({
      title: "Overdue Test",
      description: "",
      sourceLabel: "test",
      asOf: "2026-11-28",
      timeDirection: "forward",
      series: [{ id: "overdue", label: "Gecikmiş", tone: "negative", format: "currency", points: [{ key: "2026-11-01", label: "1 Kas", value: 500.25 }] }],
    });
    expect(ov?.href).toBe("/payments/items?status=overdue");
    expect(ov?.total).toBe(500.25);

    // Şelale / Isı haritası / Ağaç haritası drill-down href desteği
    const wf = waterfallModel({
      title: "Köprü",
      description: "",
      format: "currency",
      asOf: "2026-11-28",
      sourceLabel: "test",
      steps: [{ key: "opening", label: "Açılış", value: 100.1, kind: "start", href: "/insights/analysis?step=opening" }],
    });
    expect(wf.bars[0]?.href).toBe("/insights/analysis?step=opening");

    const hm = heatmapModel({
      title: "Isı",
      description: "",
      format: "currency",
      asOf: "2026-11-28",
      sourceLabel: "test",
      rows: [{ key: "sales", label: "Alacak" }],
      columns: [{ key: "0-30", label: "0-30" }],
      values: [{ rowKey: "sales", columnKey: "0-30", value: 400, href: "/finance/receivables" }],
    });
    expect(hm.cells[0]?.href).toBe("/finance/receivables");

    const tm = treemapModel({
      title: "Ağaç",
      description: "",
      format: "currency",
      asOf: "2026-11-28",
      sourceLabel: "test",
      items: [{ key: "p1", label: "Alfa", value: 1200.55, href: "/finance/receivables" }],
    });
    expect(tm.tiles[0]?.href).toBe("/finance/receivables");
    expect(tm.total).toBe(1200.55);
  });

  it("3. Legend seri gizleme ve dönem (3A/6A/12A/Tümü) filtre senkronunda kalan görünür seriler ve CSV toplamı birebir senkron kalır", () => {
    const months = Array.from({ length: 12 }, (_, idx) => {
      const m = String(idx + 1).padStart(2, "0");
      return {
        monthStart: `2027-${m}-01`,
        opening: 50_000 - idx * 8_000,
        income: idx === 4 ? null : 25_000.4 + idx * 100.1,
        expense: 31_000.15 + idx * 50.05,
        closing: idx === 4 ? null : 44_000 - idx * 8_500,
      };
    });

    const incExp = incomeExpenseModel(months, "2027-01-01");
    const period3m = filterChartPeriod(incExp, "3m", "month");
    expect(period3m.series[0]!.points).toHaveLength(3);

    // Legend üzerinden "expense" ve "net" gizlendiğinde yalnız "income" serisi kalır
    const hidden = new Set(["expense", "net"]);
    const visibleOnlyIncome: ChartModel = {
      ...period3m,
      series: period3m.series.filter((s) => !hidden.has(s.id)),
    };
    const expected3mIncome = sumMoney(
      visibleOnlyIncome.series[0]!.points.map((p) => p.value).filter((v): v is number => v != null),
    );
    const csvRows = parseCsvRows(chartToCsv(visibleOnlyIncome));
    expect(csvRows[0]).toEqual(["key", "label", "Gelir"]);
    const csvSum = sumMoney(csvRows.slice(1).map((r) => Number(r[2])));
    expect(csvSum).toBe(expected3mIncome);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PostgreSQL 16 + Next.js + Standart Import V2 (.xlsx) + Playwright Chromium E2E
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const describeBrowserAcceptance =
  process.env.MAS_RUN_BROWSER_ACCEPTANCE === "1" ? describe : describe.skip;

describeBrowserAcceptance("F7.4 · Gerçek Tarayıcı (Playwright Chromium) Grafik, Görsel Durum Kanıtları, Drill-Down ve 5 Yüzey Mutabakatı", () => {
  const DB_NAME = "mas_radar_f74_verify";
  const DIST_DIR = ".next-f74-verify";

  let pgBinDir = "";
  let scratchRoot = "";
  let pgDataDir = "";
  let docsStorageDir = "";
  let pgPort = 55474;
  let nextPort = 3474;
  let pgClusterStarted = false;
  let ownerDbUrl = "";
  let appDbUrl = "";
  let ownerPool: Pool | null = null;
  let nextServer: ChildProcess | null = null;
  let activeBrowser: Browser | null = null;
  let baseUrl = "";
  let runtimeLoginPass = "";
  let originalTsconfig = "";
  let droppedDbCountAfterCleanup = -1;
  const tsconfigPath = path.join(process.cwd(), "tsconfig.json");

  beforeAll(async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    pgBinDir = resolvePgBinDir();
    pgPort = await pickFreePort(55474, [5432, 3000]);
    nextPort = await pickFreePort(3474, [3000, 5432, pgPort]);

    scratchRoot = mkdtempSync(path.join(os.tmpdir(), "mas-f74-verify-"));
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
    console.log(`[F74_BOOT] Isolated PG 16 started on 127.0.0.1:${pgPort}`);

    const appRoleSecret = randomBytes(16).toString("hex");
    runtimeLoginPass = `F74-Pass-${randomBytes(8).toString("hex")}!A9`;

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
    console.log("[F74_BOOT] 126/126 migrations applied");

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
      ["f74_admin", passwordHash, "F74 Grafik ve Veri Etiketi Yöneticisi", adminRole],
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
    console.log(`[F74_BOOT] Isolated Next.js ready at ${baseUrl}`);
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
          console.log(`[F74_CLEANUP_RECEIPT] pg_database(${DB_NAME})=${droppedDbCountAfterCleanup}`);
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
      if (!res.ok) await spawnOrRecycleNextServer();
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

  async function waitUrlMatch(
    page: Page,
    predicate: (u: URL) => boolean,
    timeout = 120_000,
  ): Promise<void> {
    await expect
      .poll(
        () => {
          try {
            return predicate(new URL(page.url()));
          } catch {
            return false;
          }
        },
        { timeout, message: `URL eşleşmesi zaman aşımına uğradı (son URL: ${page.url()})` },
      )
      .toBe(true);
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
          !text.includes("ERR_NETWORK_IO_SUSPENDED") &&
          !text.includes("Failed to load resource: the server responded with a status of 500")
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
      await page.locator('input[name="username"]').fill("f74_admin");
      await page.locator('input[name="password"]').fill(runtimeLoginPass);
      await page.locator('button[type="submit"]').first().click();
      await waitUrlMatch(page, (u) => !u.pathname.startsWith("/login"), 90_000);
      await settlePageHydration(page);
      const userAgent = await page.evaluate(() => navigator.userAgent);
      const storageState = await context.storageState();
      return { storageState, userAgent };
    } finally {
      await context.close().catch(() => {});
    }
  }

  it(
    "4. Standart Import V2 (.xlsx) commit sonrası Loading & Error görsel kanıtları, GBP dahil 5 kur modu, Sözlük/Tooltip/Negatif/NULL, Grafik->Filtreli Tablo inişi ve 5 Yüzey (Grafik == Tablo == Baskı == CSV == XLSX) toplam mutabakatı",
    async () => {
      const launchArgs = [
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-extensions",
        "--js-flags=--max-old-space-size=512",
      ];
      const browser = await chromium.launch({ headless: true, args: launchArgs });
      activeBrowser = browser;
      const errors: string[] = [];
      const { storageState, userAgent } = await loginAndCaptureState(browser, errors);

      let ctx!: BrowserContext;
      let page!: Page;

      async function recycleSession(): Promise<void> {
        if (ctx) {
          await ctx.close().catch(() => {});
        }
        ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState });
        ctx.setDefaultTimeout(60_000);
        ctx.setDefaultNavigationTimeout(120_000);
        page = await ctx.newPage();
        attachErrorCollectors(page, errors);
      }

      await recycleSession();

      const screenshots: Record<string, ScreenshotProof> = {};

      try {
        // ── ADIM A: Standart Import V2 (.xlsx) gerçek tarayıcı yükleme + önizleme + commit ──
        await gotoDashboardRoute(page, "/data/imports/v2", errors);
        await waitVisible(page.getByTestId("v2-file"), 60_000);

        const goldenArtifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
        const xlsxPath = path.join(scratchRoot, "MAS_Golden_F74_V2.xlsx");
        writeFileSync(xlsxPath, goldenArtifact.buffer);

        const filePicker = page.locator("#v2-file-picker");
        await page.getByTestId("v2-file").setInputFiles(xlsxPath);
        const hydratedWithFile = await filePicker
          .innerText()
          .then((t) => t.includes("MAS_Golden_F74_V2.xlsx"))
          .catch(() => false);
        if (!hydratedWithFile) {
          await page.getByTestId("v2-file").setInputFiles([]);
          await page.getByTestId("v2-file").setInputFiles(xlsxPath);
        }
        await waitContainsText(filePicker, "MAS_Golden_F74_V2.xlsx", 30_000);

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

        // V2 .xlsx yükleme/önizleme DOM ve webpack derleyici yığınını hemen serbest bırak (8 GB RAM konak)
        await recycleSession();

        // Gerçek UI formları üzerinden GBP kur kaydı, GBP ödeme kalemi, NULL (tutar eksik) ödeme ve kuruşlu TRY ödeme oluştur
        const todayIso = istanbulDateISO();
        const addDaysIso = (iso: string, d: number) =>
          new Date(Date.parse(`${iso}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
        const targetGbpDate = addDaysIso(todayIso, 11);
        const targetNullDate = addDaysIso(todayIso, 13);
        const targetKurusDate = addDaysIso(todayIso, 16);

        await gotoDashboardRoute(page, "/finance/fx", errors);
        await page.waitForLoadState("load", { timeout: 60_000 }).catch(() => {});
        await waitVisible(page.locator('input[name="baseCurrency"]'), 60_000);
        await page.locator('input[name="baseCurrency"]').fill("GBP");
        await page.locator('input[name="rateDate"]').fill(todayIso);
        await page.locator('input[name="rate"]').fill("44.20");
        await page.getByRole("button", { name: "Kuru kaydet", exact: true }).click();
        await waitUrlMatch(
          page,
          (u) => u.pathname === "/finance/fx" && (u.searchParams.has("result") || u.searchParams.has("error")),
          120_000,
        );
        expect(new URL(page.url()).searchParams.get("error")).toBeNull();
        await settlePageHydration(page);

        async function createOneOffPaymentViaUi(opts: {
          name: string;
          dueDate: string;
          amount: string;
          currency?: string;
          confidence?: string;
        }): Promise<void> {
          for (let attempt = 1; attempt <= 2; attempt++) {
            await gotoDashboardRoute(page, "/payments/new", errors);
            await page.waitForLoadState("load", { timeout: 60_000 }).catch(() => {});
            const editForm = page.locator('form[data-testid="payment-edit-form"]');
            await waitVisible(editForm, 60_000);
            await editForm.locator('input[name="name"]').fill(opts.name);
            await editForm.locator('select[name="recurrence_type"]').selectOption("one_off");
            await editForm.locator('input[name="due_date"]').fill(opts.dueDate);
            await editForm.locator('input[name="default_amount"]').fill(opts.amount);
            if (opts.currency) {
              await editForm.locator('select[name="currency"]').selectOption(opts.currency);
            }
            if (opts.confidence) {
              await editForm.locator('select[name="amount_confidence"]').selectOption(opts.confidence);
            }
            expect(await editForm.locator('input[name="name"]').inputValue()).toBe(opts.name);
            await editForm.locator('button[type="submit"]').click();
            try {
              await waitUrlMatch(
                page,
                (u) => u.pathname === "/payments/items" || u.searchParams.has("error"),
                90_000,
              );
              expect(new URL(page.url()).searchParams.get("error")).toBeNull();
              await settlePageHydration(page);
              return;
            } catch (err) {
              const alreadyInserted = await ownerPool!.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM public.payments WHERE name = $1`,
                [opts.name],
              );
              if ((alreadyInserted.rows[0]?.n ?? 0) > 0) {
                await gotoDashboardRoute(page, "/payments/items", errors);
                return;
              }
              if (attempt === 2) throw err;
            }
          }
        }

        // 1) GBP tek seferlik açık ödeme kalemi (1.450,50 GBP)
        await createOneOffPaymentViaUi({
          name: "F74 Londra Kalip Tedariki GBP",
          dueDate: targetGbpDate,
          amount: "1450.50",
          currency: "GBP",
        });

        // 2) NULL (TUTAR EKSİK — BLANK != ZERO) ödeme kalemi
        await createOneOffPaymentViaUi({
          name: "F74 Tutar Eksik Enerji Faturasi",
          dueDate: targetNullDate,
          amount: "",
          confidence: "unknown",
        });

        async function assertChartManifestControlsOnCurrentPage(currentRoute: string): Promise<void> {
          const chartControls = await page.evaluate((routeLabel) => {
            const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
            const roots = Array.from(
              document.querySelectorAll(
                '[data-testid="payments-chart-lazy"], section[aria-label^="Ana Ekran Nakit ve Vade Grafiği"], .analytics-chart, [data-print-chart="true"], [data-testid="chart-drilldown-filter"]',
              ),
            );
            const seen = new Set<Element>();
            const nodes: Element[] = [];
            for (const root of roots) {
              for (const el of Array.from(root.querySelectorAll("button, a[href], summary, select"))) {
                if (!seen.has(el)) {
                  seen.add(el);
                  nodes.push(el);
                }
              }
            }
            return nodes.map((node) => ({
              route: routeLabel,
              tag: node.tagName.toLowerCase(),
              label:
                clean(node.textContent) ||
                node.getAttribute("aria-label") ||
                node.getAttribute("title") ||
                "(etiketsiz)",
              href: node.getAttribute("href"),
            }));
          }, currentRoute);

          for (const ctrl of chartControls) {
            const matched = ruleFor(ctrl);
            expect(
              matched,
              `${currentRoute} üzerinde manifest.ts eşleşmesi olmayan grafik kontrolü: <${ctrl.tag}> "${ctrl.label}"`,
            ).not.toBeNull();
          }
        }

        // 3) Kuruşlu TRY açık ödeme kalemi (18.425,75 TRY)
        await createOneOffPaymentViaUi({
          name: "F74 Hassas Kuruslu Odeme",
          dueDate: targetKurusDate,
          amount: "18425.75",
          currency: "TRY",
        });
        await assertChartManifestControlsOnCurrentPage("/payments/items");

        // 8 GB RAM konağında V2 .xlsx önizleme/upload DOM yığınını serbest bırakmak için BrowserContext yenilenir
        await recycleSession();

        // ── ADIM B: Görsel Kanıt #1 (Yükleme İskeleti) ve #2 (Hatalı Kaynak HTTP 500 + Yeniden Dene) ──
        console.log("[F74_STEP] B: Testing loading & error states on /payments");
        const releaseWaiters: Array<() => void> = [];
        let interceptPhase: "hold" | "fail_500" | "pass" = "hold";

        await page.route("**/api/payments/dashboard-chart*", async (route) => {
          if (interceptPhase === "hold") {
            await new Promise<void>((resolve) => {
              releaseWaiters.push(resolve);
            });
          }
          if (interceptPhase === "hold" || interceptPhase === "fail_500") {
            await route
              .fulfill({
                status: 500,
                contentType: "application/json",
                body: JSON.stringify({
                  error: { code: "upstream_source_error", message: "Ödeme veri kaynağına erişilemedi" },
                }),
              })
              .catch(() => {});
            return;
          }
          await route.continue().catch(() => {});
        });

        await gotoDashboardRoute(page, "/payments", errors);
        const chartWrapper = page.getByTestId("payments-chart-lazy");
        await chartWrapper.scrollIntoViewIfNeeded();

        const loadingSkeleton = page.getByTestId("payments-chart-loading");
        await waitVisible(loadingSkeleton, 30_000);
        expect(await loadingSkeleton.getAttribute("aria-busy")).toBe("true");
        // Yükleme esnasında sahte 0 TL SVG grafiği kesinlikle çizilmez:
        expect(await chartWrapper.locator("section.analytics-chart").count()).toBe(0);

        const loadingShotPath = path.join(SCREENSHOT_DIR, "f74-loading-state.png");
        await chartWrapper.screenshot({ path: loadingShotPath });
        screenshots.loading = verifyAndHashPng(loadingShotPath);

        // Bekletilen tüm StrictMode isteklerini HTTP 500 ile serbest bırak -> Hatalı kaynak uyarısı + Yeniden Dene
        await expect.poll(() => releaseWaiters.length > 0, { timeout: 15_000 }).toBe(true);
        interceptPhase = "fail_500";
        while (releaseWaiters.length > 0) {
          releaseWaiters.shift()?.();
        }

        const errorBanner = page.getByTestId("payments-chart-error");
        await waitVisible(errorBanner, 30_000);
        const errorText = await errorBanner.innerText();
        expect(errorText).toContain("HTTP 500");
        expect(errorText).toContain("sahte 0 TL grafik çizilmedi");
        expect(await chartWrapper.locator("section.analytics-chart").count()).toBe(0);

        const errorShotPath = path.join(SCREENSHOT_DIR, "f74-error-source-state.png");
        await chartWrapper.screenshot({ path: errorShotPath });
        screenshots.errorSource = verifyAndHashPng(errorShotPath);

        // Yeniden Dene tıklandığında gerçek kaynak yüklenir ve grafik kurtarılır
        interceptPhase = "pass";
        while (releaseWaiters.length > 0) {
          releaseWaiters.shift()?.();
        }
        await page.getByTestId("payments-chart-retry").click();
        const recoveredChart = chartWrapper.locator("section.analytics-chart");
        await waitVisible(recoveredChart, 90_000);
        expect(await page.getByTestId("payments-chart-error").count()).toBe(0);

        // NULL tutarlı kalemin `data-null-gap` olarak işaretlendiğini ve erişilebilir tabloda `tutar eksik` yazdığını doğrula
        expect(await recoveredChart.locator(`[data-null-gap="${targetNullDate}"]`).count()).toBeGreaterThanOrEqual(1);
        expect(await recoveredChart.locator("table.sr-only").innerText()).toContain("tutar eksik");
        await assertChartManifestControlsOnCurrentPage("/payments");
        console.log("[F74_STEP] C: Testing 5 currency modes including GBP");

        // ── ADIM C: GBP Dahil 5 Para Birimi Kovası + 1:1 Döviz Karışmazlık Kalkanı ──
        const ccySelect = chartWrapper.locator('select[aria-label="Ödeme grafiği para birimi kovası (GBP dahil)"]');
        await ccySelect.selectOption("GBP");
        await waitContainsText(
          recoveredChart.locator('[data-chart-context="true"]'),
          "Kur: GBP (1:1 karışmaz)",
          30_000,
        );
        await waitContainsText(
          recoveredChart.getByTestId("chart-period-summary"),
          "1.450,50 GBP",
          30_000,
        );

        // TRY moduna geçildiğinde 1.450,50 GBP kalemi ASLA 1:1 TRY toplamına karışmaz
        await chartWrapper.getByRole("button", { name: "TRY", exact: true }).click();
        await waitContainsText(
          recoveredChart.locator('[data-chart-context="true"]'),
          "Kur: TRY (1:1 karışmaz)",
          30_000,
        );
        const tryChartSummaryText = await recoveredChart.getByTestId("chart-period-summary").innerText();
        expect(tryChartSummaryText).toContain("TL");
        expect(tryChartSummaryText).not.toContain("GBP");

        // Diğer döviz modlarını da doğrula (USD, EUR, CONSOLIDATED)
        for (const mode of ["USD", "EUR", "CONSOLIDATED"] as const) {
          await ccySelect.selectOption(mode);
          const expectedBadge = mode === "CONSOLIDATED" ? "Konsolide TRY (TCMB)" : `${mode} (1:1 karışmaz)`;
          await waitContainsText(
            recoveredChart.locator('[data-chart-context="true"]'),
            expectedBadge,
            30_000,
          );
        }

        // ── ADIM D: Görsel Kanıt #4 — Grafiğe Tıklayınca Filtreli Tabloya İniş & Birebir Toplam ──
        // TRY modunda `targetKurusDate` (18.425,75 TL içeren bar) noktasını tıkla ve `/payments/calendar`'a in
        await ccySelect.selectOption("TRY");
        await waitContainsText(
          recoveredChart.locator('[data-chart-context="true"]'),
          "Kur: TRY (1:1 karışmaz)",
          30_000,
        );

        const targetBarAnchor = recoveredChart
          .locator(`svg a[href*="${targetKurusDate}"]`)
          .first();
        await waitVisible(targetBarAnchor, 30_000);
        const barAriaLabel = (await targetBarAnchor.getAttribute("aria-label")) ?? "";
        const targetHrefAttr = (await targetBarAnchor.getAttribute("href")) ?? "";
        expect(targetHrefAttr).toContain(`/payments/calendar?date=${targetKurusDate}`);
        expect(targetHrefAttr).toContain("currency=TRY");

        await targetBarAnchor.click({ force: true });
        await waitUrlMatch(
          page,
          (u) => u.pathname === "/payments/calendar" && u.searchParams.get("date") === targetKurusDate,
          45_000,
        );
        await settlePageHydration(page);

        const drillFilterBanner = page.getByTestId("chart-drilldown-filter");
        await waitVisible(drillFilterBanner, 30_000);
        expect(await drillFilterBanner.innerText()).toContain("Aktif grafik filtresi:");
        expect(await drillFilterBanner.innerText()).toContain(targetKurusDate);
        expect(await drillFilterBanner.innerText()).toContain("Tümünü göster");

        const drillTotalCell = page.locator('[data-testid="drilldown-filtered-total"] td').last();
        const drillTotalFormatted = (await drillTotalCell.innerText()).trim();
        // Tıklanan SVG barının aria-label içindeki formatlı değer ile inilen filtreli tablo toplamı birebir aynı olmalı!
        expect(barAriaLabel).toContain(drillTotalFormatted);
        expect(await page.getByTestId("drilldown-filtered-table").innerText()).toContain(
          "F74 Hassas Kuruslu Odeme",
        );

        const drillShotPath = path.join(SCREENSHOT_DIR, "f74-drilldown-filtered-table.png");
        const drillPanel = page.getByTestId("drilldown-filtered-table").locator("xpath=ancestor::section[1]");
        await drillPanel.scrollIntoViewIfNeeded();
        await drillPanel.screenshot({ path: drillShotPath });
        screenshots.drilldown = verifyAndHashPng(drillShotPath);
        await assertChartManifestControlsOnCurrentPage("/payments/calendar");

        // page.route interceptor ve /payments DOM yığınını serbest bırakmak için BrowserContext yenilenir
        await recycleSession();
        console.log("[F74_STEP] E: Testing negative zone, NULL vs 0, dictionary & tooltip on /cashflow/monthly");

        // ── ADIM E: Görsel Kanıt #3 — Negatif Tutar Bölgesi, NULL Boşluğu vs Ölçülmüş 0, Sözlük & Tooltip ──
        // `/cashflow/monthly` üzerinde negatif net hareket, 0 ekseni, ölçülmüş 0, sözlük kartı ve açık tooltip görsel kanıtı
        await gotoDashboardRoute(page, "/cashflow/monthly", errors);
        const monthlyChart = page.locator("section.analytics-chart").first();
        await waitVisible(monthlyChart, 30_000);

        // Dönem filtresini "6A" olarak seç (kompakt 6 satırlık tablo + negatif 2026-12 ve ölçülmüş 0 ayları tek kadrajda, sıfır sticky bar çakışması)
        await monthlyChart.getByRole("button", { name: "6A", exact: true }).click();

        // Kanonik sözlük rozetini klavye odağıyla aç ve içeriğini doğrula
        const dictPill = monthlyChart.locator('[data-chart-dictionary="true"]').first();
        await waitVisible(dictPill, 15_000);
        await dictPill.focus();
        const dictCard = monthlyChart.locator('[data-chart-dictionary-card="true"]');
        await waitVisible(dictCard, 15_000);
        const dictText = await dictCard.innerText();
        expect(dictText).toContain("Formül:");
        expect(dictText).toContain("Kur Kuralı:");
        expect(dictText).toContain("Boş ≠ Sıfır (G02):");

        // Sözlük açıklamasını erişilebilir veri tablosu çekmecesinde de görünür kıl
        const a11ySummary = monthlyChart.locator("summary").filter({ hasText: /^Erişilebilir veri tablosu$/ });
        await a11ySummary.click();
        await waitVisible(monthlyChart.locator('[data-chart-dictionary-disclosure="true"]'), 15_000);

        // Ana grafik SVG tuvaline (`svg[role="img"]`, Lucide ikonları değil!) odaklan ve negatif net hareket ayına ilerle
        const monthlySvg = monthlyChart.locator('svg[role="img"]').first();
        await waitVisible(monthlySvg, 15_000);
        expect(await monthlySvg.locator('[data-negative-zone="true"]').count()).toBe(1);
        expect(await monthlySvg.locator('[data-zero-axis="true"]').count()).toBe(1);
        expect(await monthlySvg.locator("[data-zero-point]").count()).toBeGreaterThanOrEqual(1);

        await monthlyChart.scrollIntoViewIfNeeded();
        await monthlySvg.focus();
        await page.keyboard.press("ArrowRight");
        const activeTooltip = monthlyChart.getByTestId("chart-tooltip");
        await waitVisible(activeTooltip, 15_000);

        // Negatif tutar uyarısını gösteren aya kadar (en fazla 6 adım) ilerle
        for (let step = 0; step < 6; step++) {
          const curTxt = await activeTooltip.innerText();
          if (curTxt.includes("0 ekseni altı")) break;
          await page.keyboard.press("ArrowRight");
        }
        const tooltipBody = await activeTooltip.innerText();
        expect(tooltipBody).toContain("0 ekseni altı");
        expect(tooltipBody).toContain("Kur:");
        expect(tooltipBody).toContain("Kaynak:");
        expect(tooltipBody).toContain("Tazelik (asOf):");

        const negNullTooltipShotPath = path.join(SCREENSHOT_DIR, "f74-negative-null-fx-tooltip.png");
        await monthlyChart.screenshot({
          path: negNullTooltipShotPath,
          style: ".workspace-bar { position: static !important; }",
        });
        screenshots.negativeNullFxTooltip = verifyAndHashPng(negNullTooltipShotPath);

        // ── ADIM F: 5 Yüzey Birebir Toplam Mutabakatı (Grafik == Veri Tablosu == @media print == CSV == XLSX) ──
        // Legend filtresiyle "Gider" ve "Net hareket" gizlenip yalnız "Gelir" bırakıldığında bile 5 yüzey %100 eşleşir!
        const expenseLegendBtn = monthlyChart
          .locator('[aria-label="Grafik serileri"] button')
          .filter({ hasText: /^Gider/ })
          .first();
        await expenseLegendBtn.click();
        await expect.poll(async () => await expenseLegendBtn.getAttribute("aria-pressed")).toBe("false");

        // 1) Yüzey 1: Grafik Üst Dönem Özeti (`chart-period-summary`)
        const surface1Text = await monthlyChart.getByTestId("chart-period-summary").innerText();

        // 2) Yüzey 2: Erişilebilir Veri Tablosu `<tfoot>` (`sr-only` ve açık `<details>`)
        const visibleDataTableFoot = await monthlyChart
          .locator("details[open] table tfoot")
          .innerText();
        const srOnlyTableFoot = await monthlyChart.locator("table.sr-only tfoot").innerText();
        expect(visibleDataTableFoot).toBe(srOnlyTableFoot);

        // 3) Yüzey 3: Grafik CSV İhracı (`chartToCsv`)
        const [csvDownload] = await Promise.all([
          page.waitForEvent("download", { timeout: 30_000 }),
          monthlyChart.getByRole("button", { name: "CSV", exact: true }).click(),
        ]);
        const csvBuf = await readDownloadBuffer(csvDownload, scratchRoot, "f74-monthly.csv");
        const csvMatrix = parseCsvRows(csvBuf.toString("utf8"));
        // "Gider" gizlendiği için CSV başlığında yalnız "Gelir" ve "Net hareket" yer alır!
        expect(csvMatrix[0]).toEqual(["key", "label", "Gelir", "Net hareket"]);
        const csvIncomeValues = csvMatrix
          .slice(1)
          .filter((r) => r[2] !== "")
          .map((r) => Number(r[2]));
        const csvNetValues = csvMatrix
          .slice(1)
          .filter((r) => r[3] !== "")
          .map((r) => Number(r[3]));
        const csvIncomeTotal = sumMoney(csvIncomeValues);
        const csvNetTotal = sumMoney(csvNetValues);
        const expectedIncomeFormatted = formatChartValue(csvIncomeTotal, "currency", "TRY");
        const expectedNetFormatted = formatChartValue(csvNetTotal, "currency", "TRY");

        expect(surface1Text).toContain(`Gelir: ${expectedIncomeFormatted}`);
        expect(surface1Text).toContain(`Net hareket: ${expectedNetFormatted}`);
        expect(visibleDataTableFoot).toContain(`Bilinen Toplam: ${expectedIncomeFormatted}`);
        expect(visibleDataTableFoot).toContain(`Bilinen Toplam: ${expectedNetFormatted}`);

        // 4) Yüzey 4: Grafik Excel (.xlsx) İhracı (`/api/analytics/export`)
        const [xlsxDownload] = await Promise.all([
          page.waitForEvent("download", { timeout: 30_000 }),
          monthlyChart.getByRole("button", { name: "Excel", exact: true }).click(),
        ]);
        const xlsxBuf = await readDownloadBuffer(xlsxDownload, scratchRoot, "f74-monthly.xlsx");
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(xlsxBuf as unknown as ArrayBuffer);
        const dataSheet = wb.getWorksheet("Veri")!;
        const metaSheet = wb.getWorksheet("Kaynak")!;
        expect(dataSheet).toBeDefined();
        expect(metaSheet).toBeDefined();

        const xlsxIncomeVals: number[] = [];
        const xlsxNetVals: number[] = [];
        dataSheet.eachRow((row, rowNumber) => {
          if (rowNumber === 1) return;
          const incVal = row.getCell(3).value;
          const netVal = row.getCell(4).value;
          if (typeof incVal === "number") xlsxIncomeVals.push(incVal);
          if (typeof netVal === "number") xlsxNetVals.push(netVal);
        });
        expect(sumMoney(xlsxIncomeVals)).toBe(csvIncomeTotal);
        expect(sumMoney(xlsxNetVals)).toBe(csvNetTotal);

        // 5) Yüzey 5: `@media print` Baskı Görünümü
        await page.emulateMedia({ media: "print" });
        const printAudit = await page.evaluate(() => {
          const sidebar = document.querySelector(".app-sidebar");
          const topbar = document.querySelector(".workspace-bar");
          const toolbar = document.querySelector(".chart-toolbar");
          const chartSec = document.querySelector(".analytics-chart");
          const svg = chartSec?.querySelector('svg[role="img"]');
          const printSummary = chartSec?.querySelector('[data-chart-print-summary="true"]');
          return {
            sidebarDisplay: sidebar ? getComputedStyle(sidebar).display : "none",
            topbarDisplay: topbar ? getComputedStyle(topbar).display : "none",
            toolbarDisplay: toolbar ? getComputedStyle(toolbar).display : "none",
            svgWidth: svg ? svg.getBoundingClientRect().width : 0,
            chartOverflow: chartSec ? getComputedStyle(chartSec).overflow : "",
            printSummaryText: printSummary?.textContent ?? "",
          };
        });
        expect(printAudit.sidebarDisplay).toBe("none");
        expect(printAudit.topbarDisplay).toBe("none");
        expect(printAudit.toolbarDisplay).toBe("none");
        expect(printAudit.svgWidth).toBeGreaterThan(300);
        expect(printAudit.chartOverflow).toBe("visible");
        expect(printAudit.printSummaryText).toContain(`Gelir: ${expectedIncomeFormatted}`);
        expect(printAudit.printSummaryText).toContain(`Net hareket: ${expectedNetFormatted}`);
        await page.emulateMedia({ media: "screen" });

        // Gider serisini tekrar aç ve `/cashflow/monthly` grafik bar tıklamasıyla `?month=` drill-down mutabakatını doğrula
        await expenseLegendBtn.click();
        await expect.poll(async () => await expenseLegendBtn.getAttribute("aria-pressed")).toBe("true");

        const firstMonthAnchor = monthlyChart.locator('svg a[href^="/cashflow/monthly?month="]').first();
        await waitVisible(firstMonthAnchor, 15_000);
        const clickedMonthHref = (await firstMonthAnchor.getAttribute("href"))!;
        const targetYm = new URL(clickedMonthHref, baseUrl).searchParams.get("month")!;

        await firstMonthAnchor.click({ force: true });
        await waitUrlMatch(
          page,
          (u) => u.pathname === "/cashflow/monthly" && u.searchParams.get("month") === targetYm,
          30_000,
        );
        await settlePageHydration(page);
        await waitVisible(page.getByTestId("chart-drilldown-filter"), 15_000);
        expect(await page.locator('[data-testid="drilldown-filtered-table"] tbody tr').count()).toBe(1);
        await assertChartManifestControlsOnCurrentPage("/cashflow/monthly");
        console.log("[F74_STEP] G: Testing X-axis tick overlap = 0 across 360/768/1440px");

        // ── ADIM G: X-Ekseni Etiket Seyreltmesi (360px / 768px / 1440px -> 0 Tick Çakışması) ──
        for (const vp of [
          { width: 360, height: 800 },
          { width: 768, height: 1024 },
          { width: 1440, height: 900 },
        ]) {
          await page.setViewportSize(vp);
          await page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 60)));
              }),
          );
          const overlapCount = await page.evaluate(() => {
            const svgs = Array.from(document.querySelectorAll('.analytics-chart svg[role="img"]'));
            let overlaps = 0;
            for (const svg of svgs) {
              const ticks = Array.from(svg.querySelectorAll("text[data-x-tick]"))
                .map((t) => t.getBoundingClientRect())
                .filter((r) => r.width > 0)
                .sort((a, b) => a.left - b.left);
              for (let i = 1; i < ticks.length; i++) {
                if (ticks[i]!.left < ticks[i - 1]!.right - 1) {
                  overlaps += 1;
                }
              }
            }
            return overlaps;
          });
          expect(overlapCount, `${vp.width}px görünümde X-ekseni etiket çakışması 0 olmalı`).toBe(0);
        }

        // ── ADIM H: Kalan Grafik Ekranları (`/` · `/finance/maturities` · `/production/*` · `/insights/analysis`) Drill-Down + Manifest Kalkanı ──
        console.log("[F74_STEP] H: Testing remaining chart routes, drill-downs & manifest compatibility");
        // 8 GB RAM konağında Next.js dev derleyici yığınını ve Chromium sekme yığınını tazele (diskteki .next-f74-verify korunur)
        await spawnOrRecycleNextServer();

        const remainingRoutes = [
          "/",
          "/finance/maturities",
          "/production/capacity",
          "/production/profitability",
          "/insights/analysis",
        ] as const;

        for (let idx = 0; idx < remainingRoutes.length; idx++) {
          if (idx % 2 === 0) {
            await recycleSession();
          }
          const routeToVerify = remainingRoutes[idx]!;
          console.log(`[F74_STEP] H.${idx + 1}: Verifying ${routeToVerify}`);
          await gotoDashboardRoute(page, routeToVerify, errors);
          await assertChartManifestControlsOnCurrentPage(routeToVerify);

          if (routeToVerify === "/production/capacity") {
            const capBar = page.locator('svg a[href^="/production/capacity?op="]').first();
            if ((await capBar.count()) > 0) {
              await capBar.click({ force: true });
              await waitUrlMatch(
                page,
                (u) => u.pathname === "/production/capacity" && u.searchParams.has("op"),
                30_000,
              );
              await settlePageHydration(page);
              await waitVisible(page.getByTestId("chart-drilldown-filter"), 15_000);
            }
          }

          if (routeToVerify === "/production/profitability") {
            const partBar = page.locator('svg a[href^="/production/profitability?part="]').first();
            if ((await partBar.count()) > 0) {
              await partBar.click({ force: true });
              await waitUrlMatch(
                page,
                (u) => u.pathname === "/production/profitability" && u.searchParams.has("part"),
                30_000,
              );
              await settlePageHydration(page);
              await waitVisible(page.getByTestId("chart-drilldown-filter"), 15_000);
            }
          }
        }

        // Halihazırda `/insights/analysis` üzerindeyken WaterfallChart klavye `ArrowRight` + `Enter` ile `?step=` filtreli tabloya iniş
        const wfSvg = page.locator('svg[aria-label*="şelale grafiği"]').first();
        if ((await wfSvg.count()) > 0) {
          await wfSvg.focus();
          await page.keyboard.press("ArrowRight");
          await page.keyboard.press("Enter");
          await waitUrlMatch(
            page,
            (u) => u.pathname === "/insights/analysis" && u.searchParams.has("step"),
            30_000,
          );
          await settlePageHydration(page);
          await waitVisible(page.getByTestId("chart-drilldown-filter"), 15_000);
          expect(await page.locator('[data-testid="drilldown-filtered-table"] tbody tr').count()).toBe(1);
        }

        expect(errors, `Beklenmeyen konsol/sayfa hatası: ${errors.join(" | ")}`).toEqual([]);

        console.log(
          "[F74_EVIDENCE_SUMMARY]",
          JSON.stringify(
            {
              userAgent,
              pgCluster: `127.0.0.1:${pgPort}/${DB_NAME}`,
              nextServer: baseUrl,
              reconciledTotals: {
                monthlyIncomeTry: csvIncomeTotal,
                monthlyIncomeFormatted: expectedIncomeFormatted,
                monthlyNetTry: csvNetTotal,
                monthlyNetFormatted: expectedNetFormatted,
                drilldownDate: targetKurusDate,
                drilldownFormatted: drillTotalFormatted,
              },
              screenshots,
            },
            null,
            2,
          ),
        );
      } finally {
        if (ctx) {
          await ctx.close().catch(() => {});
        }
        await browser.close().catch(() => {});
        activeBrowser = null;
      }
    },
    1_200_000,
  );
});
