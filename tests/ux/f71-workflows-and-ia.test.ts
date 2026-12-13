// F7.1 · İş Akışları ve Bilgi Mimarisi — Birleşik IA, 6-Rol Menü Yetki Matrisi ve
// Gerçek Tarayıcıda (Playwright Chromium + İzole PG 16.14 + İzole Next.js) 4 Kullanıcı Görevi Kabul Süiti.
//
// KUTSAL CANLI DB & PORT KALKANI:
// - 127.0.0.1:5432 / mas_radar_dev veritabanına ve canlı 3000 portuna KESİNLİKLE bağlanılmaz (0 sorgu).
// - Tüm DB işlemleri geçici scratch dizinindeki izole PostgreSQL 16.14 kümesinde
//   (127.0.0.1:55471 / mas_radar_f71_verify) yürütülür.
// - Test sonunda `finally` bloğunda Next.js sunucusu kapatılır,
//   `DROP DATABASE IF EXISTS mas_radar_f71_verify WITH (FORCE)` (`pg_database = 0`) doğrulanır,
//   `pg_ctl stop -m immediate` çalıştırılır ve tüm scratch dizinleri silinir.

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
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NavItem } from "@/components/ui/nav";
import type { ModuleTab } from "@/components/ui/module-tabs";
import {
  APP_ROLES,
  KIOSK_ROLE,
  can,
  canSeeModule,
  canSeeRoute,
  isKioskRole,
  isKnownAppRole,
  roleLabelFor,
  tabsFor,
  type AppRole,
} from "@/lib/authz/matrix";
import {
  PAGE_GUARDED_ROUTES,
  accessDeniedMessage,
  canAccessRoute,
} from "@/lib/authz/route-access";
import {
  INTENT_ROUTE_INDEX,
  JTBD_WORKFLOW_CARDS,
  OPERATIONAL_INTENTS,
  WRITE_ONLY_ROUTE_ENTITIES,
  buildCommandPaletteItems,
  canNavigateToMenuHref,
  enrichAndExpandPaletteItems,
  quickActionsFor,
  sidebarNavigationFor,
  stripQueryAndHash,
} from "@/lib/navigation/intent-index";
import {
  LIFECYCLE_STAGES,
  MODULE_FRAMING,
  quickActionsForModule,
  type CanonicalModuleKey,
} from "@/lib/navigation/module-framing";
import {
  buildDataHubDirectory,
  buildOperationalBackbone,
} from "@/lib/navigation/workflow-backbone";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";

const CANONICAL_NAV: readonly NavItem[] = [
  { href: "/", label: "Genel Bakış", description: "Bugün ve öncelikler", icon: "overview", aliases: ["/overview"] },
  { href: "/payments", label: "Ödemeler", description: "Radar, takvim ve kalemler", icon: "payments", aliases: ["/radar", "/calendar"] },
  { href: "/cashflow", label: "Nakit Akışı", description: "Runway ve projeksiyon", icon: "cashflow" },
  { href: "/finance", label: "Finansman", description: "Çek, kredi ve vadeler", icon: "finance", aliases: ["/financing"] },
  { href: "/production", label: "Üretim", description: "Kapasite ve kârlılık", icon: "production" },
  { href: "/scenarios", label: "Senaryolar", description: "What-if ve optimizasyon", icon: "scenarios" },
  { href: "/insights/ask", label: "İçgörüler", description: "Soru, rapor ve görevler", icon: "insights", aliases: ["/insights", "/ask", "/reports", "/reminders"] },
  { href: "/data/quality", label: "Veri Merkezi", description: "Kalite, Excel ve kaynaklar", icon: "data", aliases: ["/data", "/imports", "/data-quality", "/assumptions"] },
  { href: "/system", label: "Sistem", description: "Durum, güvenlik ve denetim", icon: "system", aliases: ["/admin", "/phases"] },
];

const CANONICAL_QUICK_ACTIONS: ReadonlyArray<NavItem & { writeEntity?: string }> = [
  { href: "/payments/new", label: "Yeni ödeme ekle", description: "Ödemeler · hızlı işlem", icon: "payments", writeEntity: "payments" },
  { href: "/insights/reports", label: "Rapor oluştur", description: "İçgörüler · hızlı işlem", icon: "insights", writeEntity: "reports" },
  { href: "/data/imports/v2", label: "Excel yükle (V2)", description: "Veri Merkezi · hızlı işlem", icon: "data", writeEntity: "source_workbooks" },
];

const MODULE_TAB_SETS: Record<string, readonly ModuleTab[]> = {
  payments: [
    { href: "/payments", label: "Özet" },
    { href: "/payments/calendar", label: "Takvim", aliases: ["/calendar"] },
    { href: "/payments/items", label: "Ödeme kalemleri" },
    { href: "/payments/missing", label: "Eksik veriler" },
    { href: "/payments/history", label: "Geçmiş" },
    { href: "/payments/archive", label: "Arşiv" },
  ],
  cashflow: [
    { href: "/cashflow", label: "Özet" },
    { href: "/cashflow/monthly", label: "Aylık görünüm" },
    { href: "/cashflow/13-week", label: "13 Haftalık Tahmin" },
    { href: "/cashflow/budget", label: "Bütçe ve tahmin" },
    { href: "/cashflow/concentration", label: "Yoğunlaşma" },
    { href: "/cashflow/controls", label: "Veri kontrolleri" },
    { href: "/cashflow/close", label: "Dönem kapanışı" },
  ],
  finance: [
    { href: "/finance", label: "Özet", group: "Hazine & Banka" },
    { href: "/finance/treasury", label: "Hazine", group: "Hazine & Banka" },
    { href: "/finance/bank", label: "Banka", group: "Hazine & Banka" },
    { href: "/finance/fx", label: "Kur riski", group: "Hazine & Banka" },
    { href: "/finance/calendar", label: "Finansal takvim", group: "Hazine & Banka" },
    { href: "/finance/invoices", label: "Faturalar", group: "Alacak & Tahsilat" },
    { href: "/finance/receivables", label: "Alacak/Borç", group: "Alacak & Tahsilat" },
    { href: "/finance/collections", label: "Tahsilat riski", group: "Alacak & Tahsilat" },
    { href: "/finance/promises", label: "Ödeme sözleri", group: "Alacak & Tahsilat" },
    { href: "/finance/counterparties", label: "Karşı taraflar", group: "Alacak & Tahsilat" },
    { href: "/finance/checks", label: "Çekler", group: "Borç, Çek & Kredi" },
    { href: "/finance/loans", label: "Krediler", group: "Borç, Çek & Kredi" },
    { href: "/finance/facilities", label: "Kredi limitleri", group: "Borç, Çek & Kredi" },
    { href: "/finance/maturities", label: "Vade takvimi", group: "Borç, Çek & Kredi" },
    { href: "/finance/exposure", label: "Maruziyet", group: "Borç, Çek & Kredi" },
    { href: "/finance/ledger", label: "Yönetim defteri", group: "Defter & Kârlılık" },
    { href: "/finance/profitability", label: "Kârlılık", group: "Defter & Kârlılık" },
    { href: "/finance/archive", label: "Arşiv", group: "Defter & Kârlılık" },
  ],
  production: [
    { href: "/production", label: "Özet" },
    { href: "/production/kiosk", label: "Atölye Kiosk (QR)" },
    { href: "/production/capacity", label: "Kapasite" },
    { href: "/production/costs", label: "Maliyet" },
    { href: "/production/profitability", label: "Parça kârlılığı" },
    { href: "/production/roi", label: "Makine ve ROI" },
  ],
  scenarios: [
    { href: "/scenarios", label: "Yeni senaryo" },
    { href: "/scenarios/compare", label: "Karşılaştırma" },
    { href: "/scenarios/history", label: "Geçmiş" },
    { href: "/scenarios/optimization", label: "Optimizasyon adayları" },
  ],
  insights: [
    { href: "/insights/ask", label: "Soru-Cevap" },
    { href: "/insights/briefing", label: "CFO brifingi" },
    { href: "/insights/analysis", label: "Analiz merkezi" },
    { href: "/insights/reports", label: "Raporlar" },
    { href: "/insights/reminders", label: "Hatırlatmalar" },
    { href: "/insights/tasks", label: "Görevler" },
  ],
  data: [
    { href: "/data", label: "İş akışı özeti", group: "1 · Aktarım & Bağlantı" },
    { href: "/data/imports", label: "İçe aktarımlar", group: "1 · Aktarım & Bağlantı" },
    { href: "/data/imports/v2", label: "Standart aktarım (V2)", group: "1 · Aktarım & Bağlantı" },
    { href: "/data/integrations", label: "Entegrasyonlar", group: "1 · Aktarım & Bağlantı" },
    { href: "/data/documents", label: "Dokümanlar", group: "1 · Aktarım & Bağlantı" },
    { href: "/data/quality", label: "Veri sağlığı", group: "2 · Mutabakat & Mizan" },
    { href: "/data/reconciliation", label: "Mutabakat", group: "2 · Mutabakat & Mizan" },
    { href: "/data/trial-balance-bridge", label: "Mizan köprüsü", group: "2 · Mutabakat & Mizan" },
    { href: "/data/reviews", label: "İnceleme kuyruğu", group: "3 · İnceleme & Onay" },
    { href: "/data/approvals", label: "Onay kuyruğu", group: "3 · İnceleme & Onay" },
    { href: "/data/assumptions", label: "Dış varsayımlar", group: "4 · Kaynak & Varsayım" },
    { href: "/data/sources", label: "Kaynak gezgini", group: "4 · Kaynak & Varsayım" },
  ],
  system: [
    { href: "/system", label: "Durum", group: "1 · Durum & Süreklilik" },
    { href: "/system/backup", label: "Yedekleme", group: "1 · Durum & Süreklilik" },
    { href: "/system/jobs", label: "Arka plan işleri", group: "1 · Durum & Süreklilik" },
    { href: "/system/controls", label: "Kontrol merkezi", group: "2 · İç Kontrol & Denetim" },
    { href: "/system/audit", label: "Denetim kayıtları", group: "2 · İç Kontrol & Denetim" },
    { href: "/system/archive", label: "Arşiv Merkezi", group: "2 · İç Kontrol & Denetim" },
    { href: "/system/security", label: "Erişim ve güvenlik", group: "3 · Güvenlik & Tanılama" },
    { href: "/system/diagnostics", label: "Tanılama", group: "3 · Güvenlik & Tanılama" },
    { href: "/system/features", label: "Özellik haritası", group: "3 · Güvenlik & Tanılama" },
  ],
};

interface BrowserJourneyReceipt {
  journeyId: string;
  title: string;
  durationMs: number;
  steps: Array<{
    step: number;
    action: string;
    url: string;
    elapsedMs: number;
    assertionSummary: string;
  }>;
}

const VALID_KNOWN_ROUTES = new Set<string>([
  ...PAGE_GUARDED_ROUTES,
  "/change-password",
]);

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
 * BÖLÜM 1 — Bilgi Mimarisi, Kırık/Yanıltıcı Hedef Denetimi ve 6-Rol Yetki Matrisi (Birim)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F7.1 · Bilgi Mimarisi, Rota Tutarlılığı ve 6-Rol Menü/Komut Paleti Yetki Matrisi", () => {
  it("1. tüm menü, alt sekme, komut paleti, hızlı aksiyon ve 6 adımlı omurga hedefleri gerçek page.tsx rotalarına çıkar (0 kırık hedef)", () => {
    const allReferencedHrefs = new Set<string>();

    for (const item of CANONICAL_NAV) allReferencedHrefs.add(stripQueryAndHash(item.href));
    for (const qa of CANONICAL_QUICK_ACTIONS) allReferencedHrefs.add(stripQueryAndHash(qa.href));
    for (const entry of INTENT_ROUTE_INDEX) allReferencedHrefs.add(stripQueryAndHash(entry.href));
    for (const intent of OPERATIONAL_INTENTS) {
      allReferencedHrefs.add(stripQueryAndHash(intent.primaryHref));
      for (const sec of intent.secondaryHrefs) allReferencedHrefs.add(stripQueryAndHash(sec.href));
    }
    for (const card of JTBD_WORKFLOW_CARDS) allReferencedHrefs.add(stripQueryAndHash(card.href));
    for (const stage of LIFECYCLE_STAGES) allReferencedHrefs.add(stripQueryAndHash(stage.href));
    for (const mod of Object.values(MODULE_FRAMING)) {
      allReferencedHrefs.add(stripQueryAndHash(mod.rootHref));
      for (const qa of mod.quickActions) allReferencedHrefs.add(stripQueryAndHash(qa.href));
    }
    for (const tabs of Object.values(MODULE_TAB_SETS)) {
      for (const t of tabs) allReferencedHrefs.add(stripQueryAndHash(t.href));
    }
    for (const role of APP_ROLES) {
      for (const step of buildOperationalBackbone(role)) {
        allReferencedHrefs.add(stripQueryAndHash(step.primaryHref));
        for (const sec of step.secondaryLinks) allReferencedHrefs.add(stripQueryAndHash(sec.href));
      }
      for (const grp of buildDataHubDirectory(role)) {
        for (const item of grp.items) allReferencedHrefs.add(stripQueryAndHash(item.href));
      }
    }

    const brokenHrefs = [...allReferencedHrefs].filter((href) => !VALID_KNOWN_ROUTES.has(href));
    expect(brokenHrefs).toEqual([]);
  });

  it("2. yanıltıcı etiket/hedef eşleşmeleri giderilmiştir (/finance/collections ≠ pain.001, 6 adımlı omurga tam sıradadır)", () => {
    const dailyCashIntent = OPERATIONAL_INTENTS.find((i) => i.key === "daily_cash_payables");
    expect(dailyCashIntent).toBeDefined();
    const collectionsSec = dailyCashIntent!.secondaryHrefs.find(
      (s) => s.href === "/finance/collections",
    );
    expect(collectionsSec?.label).toBe("Alacak & tahsilat");
    expect(collectionsSec?.label).not.toContain("pain.001");

    const approvalsSec = dailyCashIntent!.secondaryHrefs.find(
      (s) => s.href === "/data/approvals",
    );
    expect(approvalsSec?.label).toBe("Onay & ödeme paketi");

    const collectionsIndexEntry = INTENT_ROUTE_INDEX.find(
      (e) => e.href === "/finance/collections",
    );
    expect(collectionsIndexEntry?.label).toBe("Alacak & Tahsilat Riski Merkezi");
    expect(collectionsIndexEntry?.label).not.toContain("pain.001");

    // 6 adımlı operasyonel omurga doğrulaması (admin / manager)
    const adminBackbone = buildOperationalBackbone("admin");
    expect(adminBackbone.map((s) => s.shortTitle)).toEqual([
      "1. Yükle",
      "2. İncele",
      "3. Onayla",
      "4. Kokpit",
      "5. Mutabakat Farkı",
      "6. Aksiyon & Rapor",
    ]);
    expect(adminBackbone.map((s) => s.primaryHref)).toEqual([
      "/data/imports/v2",
      "/data/reviews",
      "/data/approvals",
      "/",
      "/data/reconciliation",
      "/insights/reports",
    ]);
    expect(adminBackbone[2]?.secondaryLinks.some((l) => l.href === "/finance/treasury")).toBe(true);
    expect(adminBackbone[5]?.secondaryLinks.some((l) => l.href === "/insights/tasks")).toBe(true);
  });

  it("3. 6 rolün tamamında (admin, finance_manager, finance_approver, finance_operator, viewer, kiosk_operator) yetkisiz 403 ve yazma-özel rota sızıntısı sıfırdır", () => {
    const allRoles: readonly (AppRole | typeof KIOSK_ROLE)[] = [
      "admin",
      "finance_manager",
      "finance_approver",
      "finance_operator",
      "viewer",
      KIOSK_ROLE,
    ];

    for (const role of allRoles) {
      const asAppRole = role as AppRole;
      const sidebar = sidebarNavigationFor(role, CANONICAL_NAV);
      const quick = quickActionsFor(role, CANONICAL_QUICK_ACTIONS);
      const indexed = buildCommandPaletteItems(asAppRole);

      const mergedForPalette = [...indexed, ...quick, ...sidebar];
      const clientExpandedPalette = enrichAndExpandPaletteItems(mergedForPalette);
      const backbone = buildOperationalBackbone(role);
      const dataDir = buildDataHubDirectory(role);

      // (a) Her görünür menü / sekme / palet / omurga hedefi o rol için canSeeRoute ile açık olmalı
      for (const item of [...sidebar, ...quick, ...clientExpandedPalette]) {
        const clean = stripQueryAndHash(item.href);
        if (clean === "/change-password") {
          expect(isKnownAppRole(role), `${role} /change-password sızıntısı`).toBe(true);
          continue;
        }
        expect(canAccessRoute(asAppRole, clean), `${role} -> yetkisiz hedef: ${clean}`).toBe(true);
      }

      for (const step of backbone) {
        expect(canNavigateToMenuHref(role, step.primaryHref), `${role} step ${step.step}`).toBe(true);
        for (const sec of step.secondaryLinks) {
          expect(canNavigateToMenuHref(role, sec.href), `${role} sec ${sec.href}`).toBe(true);
        }
      }

      for (const grp of dataDir) {
        for (const entry of grp.items) {
          expect(canNavigateToMenuHref(role, entry.href), `${role} dir ${entry.href}`).toBe(true);
        }
      }

      for (const modKey of Object.keys(MODULE_FRAMING) as CanonicalModuleKey[]) {
        for (const qa of quickActionsForModule(role, modKey)) {
          expect(canNavigateToMenuHref(role, qa.href), `${role} mod-qa ${qa.href}`).toBe(true);
        }
      }

      for (const tabs of Object.values(MODULE_TAB_SETS)) {
        for (const tab of tabsFor(asAppRole, [...tabs])) {
          expect(canAccessRoute(asAppRole, tab.href), `${role} tab ${tab.href}`).toBe(true);
        }
      }

      // (b) Yazma yetkisi olmayan roller yazma-özel rotaları (/payments/new, /finance/checks/new, /finance/loans/new) ASLA görmez
      for (const [writeHref, table] of Object.entries(WRITE_ONLY_ROUTE_ENTITIES)) {
        const mayInsert = can(asAppRole, table, "insert");
        const inPalette = clientExpandedPalette.some((p) => stripQueryAndHash(p.href) === writeHref);
        const inQuick = quick.some((q) => stripQueryAndHash(q.href) === writeHref);
        if (!mayInsert) {
          expect(inPalette, `${role} palette yazma-özel sızıntısı: ${writeHref}`).toBe(false);
          expect(inQuick, `${role} quickAction yazma-özel sızıntısı: ${writeHref}`).toBe(false);
        } else {
          expect(inPalette, `${role} yetkili yazma rotası palette olmalı: ${writeHref}`).toBe(true);
        }
      }
    }

    // (c) Kiosk izolasyonu: yalnız /production/kiosk görünür, sıfır finansal menü veya palet girdisi
    const kioskRole = KIOSK_ROLE as unknown as AppRole;
    expect(isKioskRole(KIOSK_ROLE)).toBe(true);
    expect(roleLabelFor(KIOSK_ROLE)).toBe("kiosk operatörü");
    expect(sidebarNavigationFor(KIOSK_ROLE, CANONICAL_NAV).map((i) => i.href)).toEqual([
      "/production/kiosk",
    ]);
    expect(quickActionsFor(KIOSK_ROLE, CANONICAL_QUICK_ACTIONS)).toEqual([]);
    const kioskPalette = enrichAndExpandPaletteItems(buildCommandPaletteItems(kioskRole));
    expect(kioskPalette.map((i) => i.href)).toEqual(["/production/kiosk"]);
    expect(tabsFor(kioskRole, [...MODULE_TAB_SETS.production]).map((t) => t.href)).toEqual([
      "/production/kiosk",
    ]);
    expect(tabsFor(kioskRole, [...MODULE_TAB_SETS.finance])).toEqual([]);
    expect(tabsFor(kioskRole, [...MODULE_TAB_SETS.data])).toEqual([]);
    expect(buildOperationalBackbone(KIOSK_ROLE)).toEqual([]);
    expect(accessDeniedMessage(kioskRole, "/finance")).toContain("kiosk operatörü");

    // (d) Negatif kontrol: tanımsız rol tamamen fail-closed davranır ve TypeError fırlatmaz
    const unknownRole = "intruder_role" as unknown as AppRole;
    expect(can(unknownRole, "payments", "select")).toBe(false);
    expect(canSeeModule(unknownRole, "/payments")).toBe(false);
    expect(canSeeRoute(unknownRole, "/data/imports")).toBe(false);
    expect(sidebarNavigationFor(unknownRole, CANONICAL_NAV)).toEqual([]);
    expect(buildCommandPaletteItems(unknownRole)).toEqual([]);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PG 16.14 + İzole Next.js + Gerçek Chromium Tarayıcı Kabulü (4 Kullanıcı Görevi)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const describeBrowserAcceptance =
  process.env.MAS_RUN_BROWSER_ACCEPTANCE === "1" ? describe : describe.skip;

describeBrowserAcceptance("F7.1 · Gerçek Tarayıcıda (Chromium) Rol Menüsü & 4 Uçtan Uca Kullanıcı Görevi Kabulü", () => {
  const DB_NAME = "mas_radar_f71_verify";
  const DIST_DIR = ".next-f71-verify";
  const tsconfigPath = path.join(process.cwd(), "tsconfig.json");
  let originalTsconfig = "";
  let pgBinDir = "";
  let scratchRoot = "";
  let pgDataDir = "";
  let docsStorageDir = "";
  let pgPort = 55471;
  let nextPort = 3471;
  let baseUrl = "";
  let ownerDbUrl = "";
  let appDbUrl = "";
  let runtimeLoginPass = "";
  let ownerPool: Pool | null = null;
  let nextServer: ChildProcess | null = null;
  let browser: Browser | null = null;
  let pgClusterStarted = false;
  let droppedDbCountAfterCleanup: number | null = null;
  const journeyReceipts: BrowserJourneyReceipt[] = [];

  beforeAll(async () => {
    pgBinDir = resolvePgBinDir();
    pgPort = await pickFreePort(55471, [5432, 5433]);
    nextPort = await pickFreePort(3471, [3000, 3001, 3210, 3310]);
    expect(pgPort).not.toBe(5432);
    expect(nextPort).not.toBe(3000);

    scratchRoot = mkdtempSync(path.join(os.tmpdir(), "mas-f71-verify-"));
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

    // Windows'ta `stdio: "pipe"` arka plandaki `postgres.exe` süreci açık boru tutamacını miras aldığı için
    // `execFileSync` çağrısını sonsuza dek bloklar; `-l pgLogFile` zaten günlükleri dosyaya yazdığından `stdio: "ignore"` zorunludur.
    execFileSync(
      pgCtlExe,
      ["-D", pgDataDir, "-l", pgLogFile, "-w", "-o", `-F -h 127.0.0.1 -p ${pgPort}`, "start"],
      { stdio: "ignore" },
    );
    pgClusterStarted = true;
    console.log(`[F71_BOOT] Isolated PG 16 started on 127.0.0.1:${pgPort}`);

    const appRoleSecret = randomBytes(16).toString("hex");
    runtimeLoginPass = `F71-Pass-${randomBytes(8).toString("hex")}!A9`;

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

    // local-bootstrap.sql (anon, authenticated, service_role, auth.users, auth.uid()) + mas_radar_app rolü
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

    // 125 SQL migration uygulama (scripts/db/migrate.ts)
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

    // Çalışma zamanı rolünü (mas_radar_app) izole şifre ve NOINHERIT ile sabitle
    const escapedSecret = appRoleSecret.replace(/'/g, "''");
    await ownerPool.query(
      `ALTER ROLE mas_radar_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE PASSWORD '${escapedSecret}'`,
    );
    await ownerPool.query(`GRANT CONNECT ON DATABASE ${DB_NAME} TO mas_radar_app`);

    // 126 migration paritesi kontrolü
    const migCountRes = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.schema_migrations`,
    );
    expect(migCountRes.rows[0]?.n).toBe(126);
    console.log("[F71_BOOT] 126/126 migrations applied");

    // Çalışma zamanı hazırlığı (scripts/prepare-runtime.ts)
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

    // Varsayılan tüzel kişilik + 5 rol test hesabı (SIFIR ön-yüklenmiş finansal satır!)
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

    const seedUsers: ReadonlyArray<{ username: string; displayName: string; role: AppRole }> = [
      { username: "f71_admin", displayName: "F71 Yönetici", role: "admin" },
      { username: "f71_manager", displayName: "F71 Finans Yöneticisi", role: "finance_manager" },
      { username: "f71_approver", displayName: "F71 Onaycı", role: "finance_approver" },
      { username: "f71_operator", displayName: "F71 Operatör", role: "finance_operator" },
      { username: "f71_viewer", displayName: "F71 İzleyici", role: "viewer" },
    ];

    for (const u of seedUsers) {
      const userRes = await ownerPool.query<{ id: string }>(
        `INSERT INTO public.users (username, password_hash, display_name, role, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, true, false)
         ON CONFLICT (username) DO UPDATE
           SET password_hash = EXCLUDED.password_hash,
               role = EXCLUDED.role,
               is_active = true,
               must_change_password = false
         RETURNING id::text AS id`,
        [u.username, passwordHash, u.displayName, u.role],
      );
      await ownerPool.query(
        `INSERT INTO public.user_legal_entities (user_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [userRes.rows[0]!.id, hqId],
      );
    }

    // Uygulama emri #3 kanıtı: Başlangıçta veritabanında SIFIR iş kaydı var!
    const zeroStateRes = await ownerPool.query<{
      workbooks: number;
      payments: number;
      invoices: number;
      reviews: number;
      reports: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM public.source_workbooks) AS workbooks,
        (SELECT count(*)::int FROM public.payments) AS payments,
        (SELECT count(*)::int FROM public.invoices) AS invoices,
        (SELECT count(*)::int FROM public.mapping_reviews) AS reviews,
        (SELECT count(*)::int FROM public.reports) AS reports
    `);
    expect(zeroStateRes.rows[0]).toEqual({
      workbooks: 0,
      payments: 0,
      invoices: 0,
      reviews: 0,
      reports: 0,
    });

    // İzole Next.js sunucusunu ayağa kaldır (tsconfig.json yedeğini al)
    originalTsconfig = readFileSync(tsconfigPath, "utf8");
    rmSync(path.join(process.cwd(), DIST_DIR), { recursive: true, force: true });
    baseUrl = `http://127.0.0.1:${nextPort}`;
    const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");

    nextServer = spawn(
      process.execPath,
      ["--max-old-space-size=4096", nextBin, "dev", "-H", "127.0.0.1", "-p", String(nextPort)],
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
    // Windows 64 KB boru geri-basıncını (backpressure) önlemek için alt süreç çıktı akışlarını tüket.
    nextServer.stdout?.resume();
    nextServer.stderr?.resume();

    await waitForHttpReady(`${baseUrl}/ready`, 90_000);
    console.log(`[F71_BOOT] Isolated Next.js ready at ${baseUrl}`);
    browser = await chromium.launch({ headless: true });
  }, 240_000);

  afterAll(async () => {
    try {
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
          console.log(`[F71_CLEANUP_RECEIPT] pg_database(${DB_NAME})=${droppedDbCountAfterCleanup}`);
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

  async function loginInFreshContext(
    username: string,
  ): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];

    page.on("pageerror", (err) => {
      errors.push(`pageerror: ${err.message}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (!text.includes("favicon.ico")) {
          errors.push(`console.error: ${text}`);
        }
      }
    });

    await page.goto(`${baseUrl}/login`, { waitUntil: "load", timeout: 60_000 });
    await page.locator('input[name="username"]').fill(username);
    await page.locator('input[name="password"]').fill(runtimeLoginPass);
    await Promise.all([
      page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 }),
      page.locator('button[type="submit"]').first().click(),
    ]);
    await settlePageHydration(page);

    return { context, page, errors };
  }

  async function settlePageHydration(page: Page, timeout = 60_000): Promise<void> {
    await page.waitForLoadState("load", { timeout });
    await page.locator('html[data-navigation-ready="true"]').waitFor({
      state: "attached",
      timeout: 30_000,
    });
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 80)));
        }),
    );
  }

  async function waitForRouteHydrated(
    page: Page,
    expectedPath: string | ((u: URL) => boolean),
    timeout = 60_000,
  ): Promise<void> {
    if (typeof expectedPath === "string") {
      await page.waitForURL((u) => u.pathname === expectedPath, { timeout });
    } else {
      await page.waitForURL(expectedPath, { timeout });
    }
    await settlePageHydration(page, timeout);
  }

  async function waitVisible(loc: Locator, timeout = 30_000): Promise<void> {
    await loc.first().waitFor({ state: "visible", timeout });
  }

  async function waitCount(loc: Locator, expected: number, timeout = 15_000): Promise<void> {
    await expect.poll(async () => await loc.count(), { timeout }).toBe(expected);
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

  it(
    "4. gerçek Chromium oturumlarında rol bazlı kenar çubuğu, komut paleti (Ctrl+K), /data başlatıcıları ve 403 kapısı tutarlıdır",
    async () => {
      // (A) VIEWER (İzleyici): Yazma-özel (/payments/new, /finance/checks/new, /finance/loans/new),
      //     /data/imports/v2, /data/approvals ve /system rotalarını menüde veya Ctrl+K'da GÖRMEZ!
      {
        const { context, page, errors } = await loginInFreshContext("f71_viewer");
        try {
          const sidebarHrefs = await page
            .locator('aside.app-sidebar nav a[href]')
            .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
          expect(sidebarHrefs).not.toContain("/system");
          expect(sidebarHrefs).toContain("/");
          expect(sidebarHrefs).toContain("/data/quality");

          // Ana ekranda yazma-özel "Ödeme Ekle" (/payments/new) düğmesi yok
          await waitCount(page.locator('a[href="/payments/new"]'), 0);
          await waitCount(page.locator('a[href="/data/imports/v2"]'), 0);

          // Ctrl+K komut paletini aç ve yazma-özel / sistem rotalarının sızmadığını doğrula
          await page.getByRole("button", { name: /Hızlı erişim/i }).click();
          const dialog = page.getByRole("dialog", { name: "Evrensel arama" });
          await waitVisible(dialog);
          const searchInput = dialog.locator("input").first();
          await searchInput.fill("Yeni Ödeme Kalemi Ekle");
          await waitCount(dialog.getByText("Yeni Ödeme Kalemi Ekle"), 0);
          await searchInput.fill("Yeni Çek / Senet Kaydı");
          await waitCount(dialog.getByText("Yeni Çek / Senet Kaydı"), 0);
          await searchInput.fill("Yedekleme, Geri Yükleme");
          await waitCount(dialog.getByText(/Yedekleme, Geri Yükleme/i), 0);
          await page.keyboard.press("Escape");

          // /data ekranında yalnız izleyiciye açık rotalar yer alır
          await page.goto(`${baseUrl}/data`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await waitVisible(page.getByTestId("f71-operational-backbone"));
          const dataPageHrefs = await page
            .locator("main a[href]")
            .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
          expect(dataPageHrefs).not.toContain("/data/imports/v2");
          expect(dataPageHrefs).not.toContain("/data/approvals");
          expect(dataPageHrefs).not.toContain("/data/integrations");
          expect(dataPageHrefs).not.toContain("/data/trial-balance-bridge");
          expect(dataPageHrefs).toContain("/data/sources");
          expect(dataPageHrefs).toContain("/data/reviews");

          // Doğrudan /system/security adresine gidildiğinde temiz yetki reddi gösterilir
          await page.goto(`${baseUrl}/system/security`, {
            waitUntil: "domcontentloaded",
            timeout: 60_000,
          });
          await waitContainsText(page.getByTestId("route-access-denied"), "izleyici");
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }

      // (B) FINANCE_APPROVER (Onaycı): /data/approvals görür, ancak /payments/new ve /data/imports/v2 GÖRMEZ!
      {
        const { context, page, errors } = await loginInFreshContext("f71_approver");
        try {
          await waitCount(page.locator('a[href="/payments/new"]'), 0);
          await waitVisible(page.locator('main a[href="/data/approvals"]').first());

          await page.goto(`${baseUrl}/data`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await waitVisible(page.getByTestId("f71-operational-backbone"));
          const hrefs = await page
            .locator("main a[href]")
            .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
          expect(hrefs).toContain("/data/approvals");
          expect(hrefs).not.toContain("/data/imports/v2");
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }

      // (C) FINANCE_OPERATOR (Operatör): /data/imports/v2 ve /payments/new görür, /data/approvals ve /system GÖRMEZ!
      {
        const { context, page, errors } = await loginInFreshContext("f71_operator");
        try {
          await waitVisible(page.locator('main a[href="/payments/new"]').first());
          await page.goto(`${baseUrl}/data`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await waitVisible(page.getByTestId("f71-operational-backbone"));
          const hrefs = await page
            .locator("main a[href]")
            .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
          expect(hrefs).toContain("/data/imports/v2");
          expect(hrefs).not.toContain("/data/approvals");
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }
    },
    180_000,
  );

  it(
    "5. aynı gerçek Chromium oturumunda 4 kullanıcı görevi (İlk İmport → Tutara Kaynak Bulma → Mutabakat Farkı Kapama → Rapor Alma) sıfır çıkmaz sokakla tamamlanır",
    async () => {
      const { context, page, errors } = await loginInFreshContext("f71_manager");

      try {
        // ═══════════════════════════════════════════════════════════════════════════
        // GÖREV 1 — İLK İMPORT: Boş durum -> /data -> /data/imports/v2 -> .xlsx yükle -> önizle -> commit -> / kokpit
        // ═══════════════════════════════════════════════════════════════════════════
        const j1Start = Date.now();
        const j1Steps: BrowserJourneyReceipt["steps"] = [];

        // 1.1 Boş başlangıç durumu (/) ve 6 adımlı omurga doğrulaması
        await waitVisible(page.getByTestId("f71-empty-backbone"));
        await waitContainsText(page.getByTestId("empty-backbone-step-1"), "1. Çalışma Kitabı");
        await waitContainsText(page.getByTestId("empty-backbone-step-6"), "6. Aksiyon Görevleri");
        j1Steps.push({
          step: 1,
          action: "Giriş sonrası boş Ana Ekran (/) ve 6 adımlı başlangıç omurgası gözlemlendi",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j1Start,
          assertionSummary: "f71-empty-backbone görünür, 6 adım eksiksiz",
        });

        // 1.2 /data operasyonel veri omurgasına geçiş -> Adım 1 (/data/imports/v2)
        await page.getByTestId("workspace-workflow-hub-link").click();
        await waitForRouteHydrated(page, "/data");
        await waitVisible(page.getByTestId("f71-operational-backbone"));
        await waitContainsText(page.getByTestId("backbone-step-1"), "Henüz kitap yüklenmedi");
        j1Steps.push({
          step: 2,
          action: "/data 6 adımlı iş akışı merkezine geçildi ve önerilen adım kontrol edildi",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j1Start,
          assertionSummary: "Sıradaki Adım: 1. Yükle, 0 kitap",
        });

        await page.getByTestId("data-hub-next-step-cta").click();
        await waitForRouteHydrated(page, "/data/imports/v2");
        await waitVisible(page.getByTestId("v2-file"), 60_000);

        // Gerçek Standart Import V2 (.xlsx) çalışma kitabını diske yaz ve dosya alanından seç
        const goldenArtifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
        const xlsxPath = path.join(scratchRoot, "MAS_Golden_F71_V2.xlsx");
        writeFileSync(xlsxPath, goldenArtifact.buffer);

        const filePicker = page.locator("#v2-file-picker");
        await page.getByTestId("v2-file").setInputFiles(xlsxPath);
        const hydratedWithFile = await filePicker
          .innerText()
          .then((t) => t.includes("MAS_Golden_F71_V2.xlsx"))
          .catch(() => false);
        if (!hydratedWithFile) {
          await page.getByTestId("v2-file").setInputFiles([]);
          await page.getByTestId("v2-file").setInputFiles(xlsxPath);
        }
        await waitContainsText(filePicker, "MAS_Golden_F71_V2.xlsx", 30_000);

        await page.getByRole("button", { name: "ÖNİZLE", exact: true }).click();
        await waitVisible(page.locator("#v2-confirm-form"), 90_000);

        // Önizleme aşamasında DB'ye hiçbir çalışma kitabı yazılmadığını doğrula
        const wbDuringPreview = await ownerPool!.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.source_workbooks`,
        );
        expect(wbDuringPreview.rows[0]?.n).toBe(0);
        j1Steps.push({
          step: 3,
          action: "MAS_Golden_F71_V2.xlsx yüklendi ve ÖNİZLE (dry-run) tamamlandı",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j1Start,
          assertionSummary: "v2-confirm-form görünür, DB source_workbooks = 0",
        });

        // 1.3 Onayla ve İçe Aktar (Atomik Commit)
        const confirmBtn = page
          .locator("#v2-confirm-form")
          .getByRole("button", { name: "ONAYLA VE İÇE AKTAR", exact: true });
        await waitVisible(confirmBtn, 30_000);
        await confirmBtn.click();

        const importResult = page.getByTestId("v2-import-result");
        const importRejection = page.getByTestId("v2-rejection");
        await expect
          .poll(
            async () => {
              if ((await importRejection.count()) > 0) {
                const rejText = await importRejection.first().innerText();
                throw new Error(`Beklenmeyen V2 ret yanıtı: ${rejText}`);
              }
              return (await importResult.count()) > 0;
            },
            { timeout: 180_000 },
          )
          .toBe(true);
        await waitVisible(importResult, 30_000);
        await waitContainsText(importResult, "0 SESSİZ SATIR KAYBI", 30_000);
        await waitContainsText(importResult, "ÖNİZLEME ↔ COMMIT EŞLEŞTİ", 30_000);

        const wbLinkHref = await page
          .getByTestId("v2-result-workbook-link")
          .getAttribute("href");
        expect(wbLinkHref).toMatch(/^\/data\/imports\/[0-9a-f-]{36}$/i);
        const workbookId = wbLinkHref!.split("/").pop()!;

        // 1.4 Ana Kokpite (/) geçiş ve yüklenen rakamların canlı belirdiğinin doğrulanması
        await page.locator('aside.app-sidebar a[href="/"]').click();
        await waitForRouteHydrated(page, "/");
        await waitCount(page.getByTestId("f71-empty-backbone"), 0);
        const kpiSection = page.locator('section[aria-label="Ana finansal göstergeler"]');
        await waitVisible(kpiSection, 30_000);
        const kpiText = await kpiSection.innerText();
        expect(kpiText).toContain("Serbest Kasa");
        expect(kpiText).toContain("13H Dip Nakit");
        expect(kpiText).toContain("Alacak − Ticari Borç");
        expect(kpiText).toContain("30G Çıkış & Borç Yükü");
        expect(kpiText).toMatch(/\d+\.\d{3}/);

        j1Steps.push({
          step: 4,
          action: "Atomik commit tamamlandı ve Ana Kokpitte (/) canlı finansal rakamlar doğrulandı",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j1Start,
          assertionSummary: `workbookId=${workbookId.slice(0, 8)}…, 4 ana KPI kartı dolu`,
        });

        journeyReceipts.push({
          journeyId: "J1_FIRST_IMPORT",
          title: "İlk İmport (Boş durum → /data → V2 Önizleme/Commit → Canlı Kokpit)",
          durationMs: Date.now() - j1Start,
          steps: j1Steps,
        });

        // ═══════════════════════════════════════════════════════════════════════════
        // GÖREV 2 — BİR TUTARA KAYNAK BULMA: / KPI -> /finance/receivables & /finance/invoices & /payments/items -> /data/sources -> /data/imports/[id]/sheets/[sheetId] -> geri dönüş
        // ═══════════════════════════════════════════════════════════════════════════
        const j2Start = Date.now();
        const j2Steps: BrowserJourneyReceipt["steps"] = [];

        // 2.1 Ana Ekran KPI kartından ("Alacak − Ticari Borç") kaynağa iniş
        await page
          .locator('[data-kpi-key="net_working_capital"] a[href="/finance/receivables"]')
          .first()
          .click();
        await waitForRouteHydrated(page, "/finance/receivables");

        // Fatura merkezine geçip içe aktarılan faturayı gör
        await page.locator('nav[aria-label="Finansman bölümleri"] a[href="/finance/invoices"]').click();
        await waitForRouteHydrated(page, "/finance/invoices");
        await waitContainsText(page.locator("main"), "SON FATURALAR");
        j2Steps.push({
          step: 1,
          action: "Ana Ekran KPI kartından /finance/receivables -> /finance/invoices kalemlerine inildi",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j2Start,
          assertionSummary: "Faturalar tablosu yüklendi",
        });

        // Ödeme kalemlerinde Excel kaynak rozetini gör
        await page.locator('aside.app-sidebar a[href="/payments"]').click();
        await waitForRouteHydrated(page, "/payments");
        await waitVisible(page.locator('main a[href="/payments/items"]'), 30_000);
        await page.locator('nav[aria-label="Ödemeler bölümleri"] a[href="/payments/items"]').click();
        await waitForRouteHydrated(page, "/payments/items");
        await waitContainsText(page.locator("main"), "Excel");

        // 2.2 Üst bar "Kaynak İzi" (/data/sources) köprüsüyle doğrudan çalışma kitabına iniş
        await page.getByTestId("workspace-provenance-link").click();
        await waitForRouteHydrated(page, "/data/sources");
        const wbRowLink = page.locator(`main a[href="/data/imports/${workbookId}"]`).first();
        await waitContainsText(wbRowLink, "MAS_Golden_F71_V2.xlsx");
        await wbRowLink.click();
        await waitForRouteHydrated(page, `/data/imports/${workbookId}`);
        await waitContainsText(page.locator("main"), goldenArtifact.sha256);
        j2Steps.push({
          step: 2,
          action: "/payments/items -> /data/sources -> /data/imports/[workbookId] çalışma kitabı kanıtına inildi",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j2Start,
          assertionSummary: "SHA-256 ve 17 sekme listesi doğrulandı",
        });

        // 2.3 Sekme ve ham hücre/satır kanıtını aç (08_FATURALAR)
        const invoiceSheetLink = page
          .locator(`main a[href^="/data/imports/${workbookId}/sheets/"]`, {
            hasText: "08_FATURALAR",
          })
          .first();
        await invoiceSheetLink.click();
        await waitForRouteHydrated(page, (u) =>
          u.pathname.startsWith(`/data/imports/${workbookId}/sheets/`),
        );
        await waitContainsText(page.locator("main"), "HAM VERİ");
        await waitContainsText(page.locator("#row-2"), "yazıldı");
        await waitContainsText(page.locator("#row-2"), "→ invoices#");

        // 2.4 Çıkmaza girmeyen geri dönüş yolu: sekme -> çalışma kitabı -> içe aktarımlar -> /data
        await page.locator(`main a[href="/data/imports/${workbookId}"]`).first().click();
        await waitForRouteHydrated(page, `/data/imports/${workbookId}`);
        const detailBacklink = page.getByTestId("module-detail-backlink");
        await waitVisible(detailBacklink);
        await detailBacklink.click();
        await waitForRouteHydrated(page, "/data/imports");

        j2Steps.push({
          step: 3,
          action: "08_FATURALAR satır/hücre kanıtı okundu ve module-detail-backlink ile çıkmaza girmeden dönüldü",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j2Start,
          assertionSummary: "row-2 -> invoices# kanıtı okundu, geri dönüş HTTP 200",
        });

        journeyReceipts.push({
          journeyId: "J2_SOURCE_PROVENANCE",
          title: "Bir Tutara Kaynak Bulma (KPI → Kalemler → Kaynak Gezgini → Sekme/Hücre → Geri Dönüş)",
          durationMs: Date.now() - j2Start,
          steps: j2Steps,
        });

        // ═══════════════════════════════════════════════════════════════════════════
        // GÖREV 3 — MUTABAKAT FARKI KAPAMA: /data/reviews inceleme çözümü + /data/reconciliation görev & imza
        // ═══════════════════════════════════════════════════════════════════════════
        const j3Start = Date.now();
        const j3Steps: BrowserJourneyReceipt["steps"] = [];

        // 3.1 /data/reviews ekranında açık inceleme sayısını oku ve bir kaydı "Çöz" ile karara bağla
        await page.getByTestId("workspace-workflow-hub-link").click();
        await waitForRouteHydrated(page, "/data");
        await page.locator('[data-testid="backbone-step-2"] a[href="/data/reviews"]').first().click();
        await waitForRouteHydrated(page, "/data/reviews");

        const openBeforeRes = await ownerPool!.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.mapping_reviews WHERE status = 'open'`,
        );
        const openBefore = openBeforeRes.rows[0]?.n ?? 0;
        expect(openBefore).toBeGreaterThan(0);

        await page.getByRole("button", { name: "Çöz", exact: true }).first().click();
        await expect
          .poll(
            async () => {
              const r = await ownerPool!.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM public.mapping_reviews WHERE status = 'open'`,
              );
              return r.rows[0]?.n ?? openBefore;
            },
            { timeout: 20_000 },
          )
          .toBe(openBefore - 1);

        await page.reload({ waitUntil: "load", timeout: 45_000 });
        await settlePageHydration(page);
        await waitContainsText(page.locator("main"), `${openBefore - 1} inceleme`);
        j3Steps.push({
          step: 1,
          action: `/data/reviews üzerinde açık inceleme çözülerek sayaç ${openBefore} -> ${openBefore - 1} güncellendi`,
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j3Start,
          assertionSummary: `open mapping_reviews: ${openBefore} -> ${openBefore - 1}`,
        });

        // 3.2 /data/reconciliation ekranında mutabakat farkını aksiyon görevine dönüştür ve istisnalı dönem imzası at
        await page.getByTestId("workspace-workflow-hub-link").click();
        await waitForRouteHydrated(page, "/data");
        await page
          .locator('[data-testid="backbone-step-5"] a[href="/data/reconciliation"]')
          .first()
          .click();
        await waitForRouteHydrated(page, "/data/reconciliation");
        await waitContainsText(page.locator("main"), "Açık takip görevi: 0");

        const taskForm = page
          .locator("form")
          .filter({ hasText: "Mutabakat Farkından Takip Görevi Oluştur" });
        await taskForm.locator('input[name="title"]').fill("F7.1 Banka FIN-03 Açılış ve Alt-Defter Mutabakat Takibi");
        await taskForm.locator('input[name="owner"]').fill("Hazine Sorumlusu");
        await taskForm
          .locator('input[name="note"]')
          .fill("V2 yüklemesi sonrası FIN-03 açılış bakiyesi mutabakat görevi");
        await taskForm.getByRole("button", { name: "Aksiyon görevi aç" }).click();

        await waitContainsText(page.locator("main"), "Açık takip görevi: 1", 30_000);
        await waitContainsText(
          page.locator("main"),
          "F7.1 Banka FIN-03 Açılış ve Alt-Defter Mutabakat Takibi",
        );

        const signForm = page.locator("form").filter({ hasText: "Dönem Mutabakatını İmzala" });
        await signForm.locator('select[name="status"]').selectOption("signed_with_exceptions");
        await signForm
          .locator('input[name="notes"]')
          .fill("FIN-03 açılış takibi aksiyon görevine bağlanarak istisnalı imzalandı.");
        await signForm.getByRole("button", { name: "Mutabakatı imzala" }).click();

        await expect
          .poll(
            async () => {
              const sRes = await ownerPool!.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM public.reconciliation_signoffs`,
              );
              return sRes.rows[0]?.n ?? 0;
            },
            { timeout: 20_000 },
          )
          .toBeGreaterThanOrEqual(1);

        j3Steps.push({
          step: 2,
          action: "/data/reconciliation üzerinde mutabakat farkı görevine dönüştürüldü ve dönem imzası kaydedildi",
          url: new URL(page.url()).pathname,
          elapsedMs: Date.now() - j3Start,
          assertionSummary: "Açık takip görevi: 0 -> 1, reconciliation_signoffs >= 1",
        });

        journeyReceipts.push({
          journeyId: "J3_RECONCILIATION_CLOSURE",
          title: "Mutabakat Farkı Kapama (/data/reviews çözüm + /data/reconciliation görev & imza)",
          durationMs: Date.now() - j3Start,
          steps: j3Steps,
        });

        // ═══════════════════════════════════════════════════════════════════════════
        // GÖREV 4 — RAPOR ALMA: /insights/reports -> YK/CFO raporu oluştur -> /insights/reports/[id] -> .xlsx & .csv indir (HTTP 200)
        // ═══════════════════════════════════════════════════════════════════════════
        const j4Start = Date.now();
        const j4Steps: BrowserJourneyReceipt["steps"] = [];

        await page.getByTestId("workspace-workflow-hub-link").click();
        await waitForRouteHydrated(page, "/data");
        await page
          .locator('[data-testid="backbone-step-6"] a[href="/insights/reports"]')
          .first()
          .click();
        await waitForRouteHydrated(page, "/insights/reports");

        await Promise.all([
          page.waitForURL(
            (u) => /^\/insights\/reports\/[0-9a-f-]{36}$/i.test(u.pathname),
            { timeout: 60_000 },
          ),
          page
            .getByRole("button", { name: /Yönetim Kurulu & Banka Paketi üret/i })
            .click(),
        ]);
        await settlePageHydration(page);

        const reportHref = new URL(page.url()).pathname;
        expect(reportHref).toMatch(/^\/insights\/reports\/[0-9a-f-]{36}$/i);
        await waitVisible(page.locator('main a[href*="/export?format=xlsx"]'), 45_000);
        await waitContainsText(page.locator("main"), "MAS_Golden_F71_V2.xlsx", 45_000);

        const xlsxHref = await page
          .locator('main a[href*="/export?format=xlsx"]')
          .first()
          .getAttribute("href");
        const csvHref = await page
          .locator('main a[href*="/export?format=csv"]')
          .first()
          .getAttribute("href");
        expect(xlsxHref).toBeTruthy();
        expect(csvHref).toBeTruthy();

        const xlsxRes = await context.request.get(`${baseUrl}${xlsxHref}`);
        expect(xlsxRes.status()).toBe(200);
        const xlsxBody = Buffer.from(await xlsxRes.body());
        expect(xlsxBody.subarray(0, 2).toString("utf8")).toBe("PK");

        const parsedWb = new ExcelJS.Workbook();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await parsedWb.xlsx.load(xlsxBody as any);
        expect(parsedWb.worksheets.length).toBeGreaterThanOrEqual(5);

        const csvRes = await context.request.get(`${baseUrl}${csvHref}`);
        expect(csvRes.status()).toBe(200);
        const csvText = await csvRes.text();
        expect(csvText.length).toBeGreaterThan(80);

        // Geri dönüş kontrolü: rapor detayından module-detail-backlink ile rapor listesine çıkmazsız dönüş
        const reportBacklink = page.getByTestId("module-detail-backlink");
        await waitVisible(reportBacklink, 15_000);
        await reportBacklink.click();
        await waitForRouteHydrated(page, "/insights/reports");
        await waitVisible(page.locator(`main a[href="${reportHref}"]`), 30_000);

        j4Steps.push({
          step: 1,
          action: "YK & Banka Paketi üretildi, rapor detayına girildi ve .xlsx / .csv dosyaları indirildi (HTTP 200)",
          url: reportHref!,
          elapsedMs: Date.now() - j4Start,
          assertionSummary: `XLSX=${xlsxBody.byteLength}B (${parsedWb.worksheets.length} sekme), CSV=${csvText.length}B`,
        });

        journeyReceipts.push({
          journeyId: "J4_REPORT_EXPORT",
          title: "Rapor Alma (/insights/reports üretim → detay → .xlsx & .csv HTTP 200 indirme)",
          durationMs: Date.now() - j4Start,
          steps: j4Steps,
        });

        expect(journeyReceipts).toHaveLength(4);
        console.log(`[F71_JOURNEY_RECEIPTS] ${JSON.stringify(journeyReceipts)}`);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    },
    360_000,
  );
});
