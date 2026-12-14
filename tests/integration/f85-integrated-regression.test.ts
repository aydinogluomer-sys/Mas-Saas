/**
 * F8.5 · Entegre Regresyon ve Faz F8 Kapısı Süiti (Bağımsız Kalite Güvence — QA-INT-F85)
 *
 * Ek B G01..G12 + Faz F8 Kapısı (docs/production-readiness-plan.md satır 184-186) için
 * uygulama içi gerçek yetkili rollerle (`runAsUser` + gerçek GUC'lar + RLS etkin;
 * domain mutasyonlarında yönetici/sahip rolü atlanmadan) baştan sona çok-günlü
 * kesintisiz zincir:
 *
 *   1. Birinci Gün İthalatı (Day 1 Import — G02, G04, G10):
 *      Tam 16+1 sekmeli V2 çalışma kitabı önizleme + onay + resmi banka ekstresi +
 *      FIN-03 açılış bakiyesi (500.99 açılış yevmiyesi), BLANK != ZERO (G02) korunumu,
 *      /overview KPI'ları, 13 haftalık nakit akışı zinciri (G04), aylık nakit akışı,
 *      yönetim defteri çift taraflılığı (G10) ve 4 yönlü alt-defter mutabakatı (0n kuruş).
 *   2. İkinci Gün Tekrar ve Yenileme (Day 2 Replay & Refresh — G01, G06):
 *      Aynı V2 çalışma kitabını 2. kez tekrar yükleme -> 0 mükerrer domain satırı (G01);
 *      2. gün delta V2 güncellemesi + TCMB kur bülteni eşitlemesi (`revalueProvisionalFxEntries`, G06);
 *      1. gün dondurulmuş raporu (`X-Snapshot-Source: frozen`, byte-birebir dışa aktarma) ile
 *      2. gün güncellenmiş raporunun ayrımı.
 *   3. Veri Düzeltme ve Çatışma (Data Correction & Conflict — G03, G05, G10):
 *      Kısmi ödeme + iptal/geri alma (G03), çoklu fatura banka tahsisi & ters tahsis (G05),
 *      yevmiye storno (`reverseManagementEntry`, G10 net etki 0n) ve kanallar arası
 *      tutar/vade çelişkisinde `Flag, Never Mutate` (`mapping_reviews` açılıp mevcut
 *      onaylı satırın sessizce ezilmemesi).
 *   4. Dönem Kapanışı ve Geriye Dönük Yazma Reddi (Period Close — G07):
 *      SMMM yasal mizan köprüsü + 4-göz maker-checker `reconciliation_signoffs` (`signed_clean`) +
 *      `accounting_periods` & `cashflow_months` dönem kilidi; kilitli döneme geriye dönük
 *      ödeme/fatura/yevmiye yazma girişimlerinin veritabanı düzeyinde fail-closed reddi
 *      ve kilitli bakiyelerin 0n değişmezliği.
 *   5. İşçi Kesintisi ve Yeniden Başlatma (Worker Interruption — G11):
 *      `background_jobs` çalışan işçi lease/kalp atışı kesintisi -> reaper kurtarması
 *      (`reapStaleRunningJobs`) -> yeniden yürütme ile tek iş sonucu ve 0 mükerrer mutasyon.
 *   6. Eski Veri Yükseltmesi ve Geri Alma Provası (Legacy Upgrade & Rollback — G12):
 *      `0001..0114` şemalı izole DB + `0115` öncesi veri & CAS doküman dosyası -> pre-upgrade
 *      `pg_dump` -> `0126`'ya yükseltme (`126 / 0126`, checksum parity, 0 UUID/satır/kuruş farkı) ->
 *      temiz DB'ye `pg_restore` + CAS doküman SHA-256 doğrulaması.
 *   7. Faz F8 Kapısı Denetimi:
 *      `ALL_APP_ROUTES` (99/99), `FEATURE_REGISTRY` (0 ["test"], 0 kırık script, 0 açık rota),
 *      `F8.4-ci-and-debt-closure.json` (0 açık `CONFIRMED_DEFECT`) ve canlı DB şema/RLS/view paritesi.
 *
 * Güvenlik ve İzolasyon:
 *   - Yalnız `DISPOSABLE_F85_DB_URL` (veya `MAS_RUN_F85_E2E=1`) tanımlıyken ve hedef
 *     loopback + harcanabilir DB adı taşırken (asla port 5432 / `mas_radar_dev` değil) çalışır.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { ALL_APP_ROUTES, PAGE_GUARDED_ROUTES } from "@/lib/authz/route-access";
import { FEATURE_REGISTRY } from "@/lib/feature-registry";
import {
  buildGoldenBankStatementSet,
  buildGoldenV2RowMap,
  buildGoldenV2WorkbookBuffer,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
} from "../fixtures/pr-golden/generator";
import { isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { validateFileSet, checksumContent } from "../../scripts/db/migration-lib";
import {
  createDisposableLocalDb,
  dropDisposableLocalDb,
  dumpDatabaseToFileLocal,
  psqlLocalFile,
  restoreIntoDisposableLocalDb,
} from "../../scripts/db/pg-local-admin";
import { archiveDocumentVault } from "../../scripts/ops/backup-lib";

const ROOT = process.cwd();
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const MIGRATE_SCRIPT = path.join(ROOT, "scripts", "db", "migrate.ts");
const BOOTSTRAP_SQL = path.join(ROOT, "scripts", "db", "local-bootstrap.sql");
const EXPECTED_SCHEMA_CHECKSUM =
  "fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620";

const DB_SUITE_TIMEOUT_MS = 180_000;
const LEGACY_DRILL_TIMEOUT_MS = 240_000;

/* ── Top-level Next.js / Session Mocks (env.ts import edilmeden önce kurulur) ────────────── */

let mockedSessionUser: SessionUser | null | undefined = undefined;

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: () => undefined,
    set: vi.fn(),
    delete: vi.fn(),
    getAll: () => [],
  })),
  headers: vi.fn(async () => new Headers()),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  const matrix = await vi.importActual<typeof import("@/lib/authz/matrix")>("@/lib/authz/matrix");
  const { DomainError: DomErr } = await vi.importActual<typeof import("@/lib/domain-error")>(
    "@/lib/domain-error",
  );

  const getRequestUser: typeof actual.getRequestUser = async () => {
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.getRequestUser();
  };

  const requireApiSession: typeof actual.requireApiSession = async () => {
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.requireApiSession();
  };

  const requireSession: typeof actual.requireSession = async (options) => {
    const user = mockedSessionUser !== undefined ? mockedSessionUser : await getRequestUser();
    if (!user) throw new Error("UNAUTHORIZED");
    if (!(matrix.APP_ROLES as readonly string[]).includes(user.role)) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    if (options?.routePrefix && !matrix.canSeeRoute(user.role, options.routePrefix)) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    if (
      options?.requiredPermission &&
      !matrix.can(user.role, options.requiredPermission.table, options.requiredPermission.op)
    ) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    return user;
  };

  const requireActionPermission: typeof actual.requireActionPermission = async (
    table,
    op,
    routePrefix,
  ) => requireSession({ requiredPermission: { table, op }, routePrefix });

  return {
    ...actual,
    getSessionUser: vi.fn(async () => mockedSessionUser ?? null),
    getRequestUser,
    requireApiSession,
    requireSession,
    requireActionPermission,
  };
});

/* ── İzole Küme Kapısı (Live 5432 / mas_radar_dev kesinlikle yasak) ────────────────────────── */

function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

function resolveDisposableF85DbUrl(): string | null {
  const explicit = process.env.DISPOSABLE_F85_DB_URL?.trim();
  const optedIn =
    process.env.MAS_RUN_F85_E2E === "1"
      ? process.env.TEST_DATABASE_URL?.trim() ||
        process.env.VERIFY_DATABASE_URL?.trim() ||
        process.env.MIGRATION_DATABASE_URL?.trim() ||
        process.env.DATABASE_URL?.trim()
      : undefined;
  const candidate = explicit || optedIn;
  if (!candidate) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("DISPOSABLE_F85_DB_URL geçerli bir PostgreSQL bağlantı dizesi olmalı.");
  }

  const host = parsed.hostname;
  const port = parsed.port || "5432";
  const dbName = parsed.pathname.replace(/^\/+/, "");

  if (!isLoopbackHostname(host)) {
    throw new Error(`F8.5 izolasyon kapısı: yalnız loopback sunucu kullanılabilir (verilen: ${host}).`);
  }
  if (port === "5432" || dbName === "mas_radar_dev") {
    throw new Error(
      `F8.5 izolasyon kapısı: canlı küme/veritabanı (port=${port}, db=${dbName}) kesinlikle reddedildi.`,
    );
  }
  if (!isDisposableDatabaseName(dbName)) {
    throw new Error(
      `F8.5 izolasyon kapısı: '${dbName}' harcanabilir test veritabanı kuralına uymuyor.`,
    );
  }
  return candidate;
}

const DISPOSABLE_F85_DB_URL = resolveDisposableF85DbUrl();
const describePg = DISPOSABLE_F85_DB_URL ? describe : describe.skip;

/* ── Bağımsız BigInt Kuruş Oracle Yardımcıları ─────────────────────────────────────────────── */

function oraParseToKurus(value: string | number | null | undefined): bigint {
  if (value === null || value === undefined) {
    throw new Error("oraParseToKurus: null/undefined değer kuruşa çevrilemez (BLANK != ZERO).");
  }
  const s = String(value).trim();
  if (!s) throw new Error("oraParseToKurus: boş dize kuruşa çevrilemez.");
  const neg = s.startsWith("-");
  const unsigned = neg || s.startsWith("+") ? s.slice(1) : s;
  const [intPartRaw, fracRaw = ""] = unsigned.split(".");
  const intPart = intPartRaw.replace(/[^0-9]/g, "") || "0";
  const fracPadded = `${fracRaw.replace(/[^0-9]/g, "")}00`.slice(0, 2);
  const kurus = BigInt(intPart) * BigInt(100) + BigInt(fracPadded);
  return neg ? -kurus : kurus;
}

function oraKurusToTryString(kurus: bigint): string {
  const neg = kurus < BigInt(0);
  const abs = neg ? -kurus : kurus;
  const whole = abs / BigInt(100);
  const cents = (abs % BigInt(100)).toString().padStart(2, "0");
  return `${neg ? "-" : ""}${whole.toString()}.${cents}`;
}

function sha256HexBuf(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function listEkAAppRoutesFromDisk(): string[] {
  const appRoot = path.join(ROOT, "src", "app");
  const found: string[] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.name !== "page.tsx" && entry.name !== "route.ts") continue;
      const rel = path.relative(appRoot, path.dirname(full)).replace(/\\/g, "/");
      const segments = rel
        .split("/")
        .filter((seg) => seg.length > 0 && !(seg.startsWith("(") && seg.endsWith(")")));
      found.push(segments.length === 0 ? "/" : `/${segments.join("/")}`);
    }
  }

  walk(appRoot);
  return [...new Set(found)].sort();
}

function swapDbInUrl(baseUrl: string, dbName: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

/* ── Statik Faz F8 Kapısı Denetimleri (DB gerektirmez) ─────────────────────────────────────── */

describe("F8.5 · Faz F8 Kapısı — Statik Rota, Özellik Sicili & Kanıt Bütünlüğü", () => {
  it("Ek A 99/99 rotası ALL_APP_ROUTES ve FEATURE_REGISTRY tarafından eksiksiz kapsanır (0 kırık script, 0 ['test'])", () => {
    const diskRoutes = listEkAAppRoutesFromDisk();
    expect(diskRoutes).toHaveLength(99);

    const routeSet = new Set(ALL_APP_ROUTES);
    const uncoveredByAuthz = diskRoutes.filter((r) => !routeSet.has(r));
    expect(uncoveredByAuthz).toEqual([]);
    expect(ALL_APP_ROUTES).toHaveLength(99);
    expect(PAGE_GUARDED_ROUTES).toHaveLength(82);

    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = new Set(Object.keys(pkg.scripts ?? {}));

    const coveredByRegistry = new Set<string>();
    const placeholderFeatures: string[] = [];
    const brokenScriptRefs: Array<{ id: string; script: string }> = [];

    for (const feat of FEATURE_REGISTRY) {
      expect(feat.implemented).toBe(true);
      if (
        feat.verifiedBy.length === 0 ||
        (feat.verifiedBy.length === 1 && feat.verifiedBy[0] === "test")
      ) {
        placeholderFeatures.push(feat.id);
      }
      for (const s of feat.verifiedBy) {
        if (!scripts.has(s)) {
          brokenScriptRefs.push({ id: feat.id, script: s });
        }
      }
      coveredByRegistry.add(feat.canonicalRoute);
      for (const r of feat.coveredRoutes) coveredByRegistry.add(r);
    }

    expect(placeholderFeatures).toEqual([]);
    expect(brokenScriptRefs).toEqual([]);
    const uncoveredByRegistry = diskRoutes.filter((r) => !coveredByRegistry.has(r));
    expect(uncoveredByRegistry).toEqual([]);
  });

  it("F8.4 kanıt dosyasında 0 açık CONFIRMED_DEFECT ve doğru şema checksum özeti bulunur", () => {
    const f84Path = path.join(
      ROOT,
      "docs",
      "release-evidence",
      "pr-2026-11-28",
      "F8.4-ci-and-debt-closure.json",
    );
    const f84 = JSON.parse(readFileSync(f84Path, "utf8")) as {
      status: string;
      schema_head: {
        migration_count: number;
        latest_version: string;
        checksum_digest: string;
      };
      finding_registry_summary: {
        counts: {
          CONFIRMED_DEFECT: { total: number; closed: number; open: number };
        };
      };
      finding_registry: Array<{ id: string; type: string; status: string }>;
    };

    expect(f84.status).toBe("PASS");
    expect(f84.schema_head).toMatchObject({
      migration_count: 126,
      latest_version: "0126",
      checksum_digest: EXPECTED_SCHEMA_CHECKSUM,
    });
    expect(f84.finding_registry_summary.counts.CONFIRMED_DEFECT.open).toBe(0);
    expect(f84.finding_registry_summary.counts.CONFIRMED_DEFECT).toEqual({
      total: 26,
      closed: 26,
      open: 0,
    });
    const confirmedDefects = f84.finding_registry.filter((d) => d.type === "CONFIRMED_DEFECT");
    expect(confirmedDefects).toHaveLength(26);
    expect(confirmedDefects.find((d) => d.id === "F85-DEF-01")).toMatchObject({
      id: "F85-DEF-01",
      type: "CONFIRMED_DEFECT",
      status: "CLOSED",
    });
    const openConfirmed = f84.finding_registry.filter(
      (d) => d.type === "CONFIRMED_DEFECT" && d.status !== "CLOSED",
    );
    expect(openConfirmed).toEqual([]);
  });
});

/* ── Çok-Günlü Entegre Regresyon (İzole PG16 Kümesi) ───────────────────────────────────────── */

describePg("F8.5 · Entegre Çok-Günlü Regresyon & Faz F8 Kapısı (İzole PG16)", () => {
  const SUITE_DB = "mas_radar_f85_main_verify";
  const UPGRADE_DB = "mas_radar_f85_upgrade_verify";
  const RESTORE_DB = "mas_radar_f85_restore_verify";

  let tempRunDir = "";
  let mainDocVaultDir = "";
  let backupOutDir = "";
  let ownerSuiteUrl = "";
  let appSuiteUrl = "";
  let ephemeralAppPassword = "";
  let parsedClusterPort = "";

  let ownerPool!: Pool;
  let appBasePool!: Pool;

  // Dinamik modül referansları (DATABASE_URL ayarlandıktan sonra yüklenir)
  let envMod!: typeof import("@/lib/env");
  let dbMod!: typeof import("@/lib/db");
  let schemaParityMod!: typeof import("@/lib/db/schema-parity");
  let restoreDrillMod!: typeof import("../../scripts/ops/verify-restore-drill-fast");
  let importerMod!: typeof import("@/lib/importers/v2/service");
  let v2ContractMod!: typeof import("@/lib/importers/v2/contract");
  let recomputeMod!: typeof import("@/lib/importers/v2/recompute-receipt");
  let treasuryMod!: typeof import("@/lib/treasury/engine");
  let bankMod!: typeof import("@/lib/bank/engine");
  let fxMod!: typeof import("@/lib/fx/engine");
  let fxProviderMod!: typeof import("@/lib/fx/provider");
  let overviewMod!: typeof import("@/lib/home/overview-snapshot");
  let rolling13wMod!: typeof import("@/lib/cashflow/rolling-13w-engine");
  let hybridCashMod!: typeof import("@/lib/cashflow/live-hybrid");
  let ledgerMod!: typeof import("@/lib/ledger/posting-engine");
  let fourWayMod!: typeof import("@/lib/reconciliation/four-way-health");
  let signoffMod!: typeof import("@/lib/reconciliation/signoffs");
  let trialBridgeMod!: typeof import("@/lib/ledger/trial-balance-bridge");
  let periodLockMod!: typeof import("@/lib/cashflow/period-lock");
  let radarMod!: typeof import("@/lib/radar/engine");
  let paymentsMod!: typeof import("@/lib/payments/engine");
  let receivablesMod!: typeof import("@/lib/receivables/engine");
  let invoicesMod!: typeof import("@/lib/invoices/engine");
  let counterpartiesMod!: typeof import("@/lib/counterparties/engine");
  let integrationEngMod!: typeof import("@/lib/integrations/engine");
  let integrationTypesMod!: typeof import("@/lib/integrations/types");
  let parasutMod!: typeof import("@/lib/integrations/parasut/mappers");
  let reportsMod!: typeof import("@/lib/reports/engine");
  let exportRouteMod!: typeof import("@/app/api/reports/[reportId]/export/route");
  let reviewsActionsMod!: typeof import("@/app/(dashboard)/data/reviews/actions");
  let jobsQueueMod!: typeof import("@/lib/jobs/queue");
  let docStorageMod!: typeof import("@/lib/documents/storage");

  let savedEnv!: Partial<Record<string, string | undefined>>;

  type TestActor = SessionUser & { legalEntityId: string };

  let hqEntityId = "";
  let subEntityId = "";
  let systemActorId = "";
  let actors!: {
    admin: TestActor;
    finance_manager: TestActor;
    finance_approver: TestActor;
    finance_operator: TestActor;
    viewer: TestActor;
    sub_operator: TestActor;
  };

  // Aşamalar arası paylaşılan çok-günlü durum
  let day1WorkbookBuffer!: Buffer;
  let day1WorkbookSha = "";
  let day1WorkbookId = "";
  let day1ReportId = "";
  let day1CsvSha = "";
  let day1XlsxSha = "";
  let day1HtmlSha = "";
  let mainTryBankId = "";
  let nullOpenAccountId = "";
  let g03PaymentId = "";
  let g03PartialInstId = "";
  let g03CancelInstId = "";
  let g05Inv1Id = "";
  let g05Inv2Id = "";
  let g05BankTxId = "";
  let conflictInvoiceId = "";
  let conflictSupplierId = "";
  let openingConflictReviewId = "";
  let novMonthId = "";

  async function seedActor(
    username: string,
    role: SessionUser["role"],
    legalEntityId: string,
  ): Promise<TestActor> {
    const res = await ownerPool.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values ($1, 'f85-synthetic-hash', $2, $3, true, false)
       returning id::text as id`,
      [username, `F8.5 ${username}`, role],
    );
    const id = res.rows[0]!.id;
    await ownerPool.query(
      `insert into public.user_legal_entities (user_id, legal_entity_id)
       values ($1::uuid, $2::uuid)
       on conflict (user_id, legal_entity_id) do nothing`,
      [id, legalEntityId],
    );
    return {
      id,
      username,
      displayName: `F8.5 ${username}`,
      role,
      legalEntityId,
      mustChangePassword: false,
    };
  }

  function makeTcmbBulletin(entries: ReadonlyArray<[string, number]>, bulletinDate: string) {
    return fxProviderMod.mockRateProvider(
      entries.map(([baseCurrency, rate]) => ({
        baseCurrency,
        rate,
        forexBuying: rate,
        forexSelling: rate,
        banknoteBuying: null,
        banknoteSelling: null,
        unit: 1,
      })),
      { bulletinDate },
    );
  }

  async function buildBankOpeningAuthorityV2Buffer(
    accounts: Array<Record<string, unknown>>,
  ): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const fixed = new Date(Date.UTC(2026, 0, 1));
    wb.created = fixed;
    wb.modified = fixed;

    const spec06 = v2ContractMod.sheetByName("06_BANKA_HESAPLARI")!;
    const ws06 = wb.addWorksheet(spec06.name);
    ws06.addRow(spec06.columns.map((c) => c.header));
    for (const row of accounts) {
      ws06.addRow(
        spec06.columns.map((c) =>
          Object.prototype.hasOwnProperty.call(row, c.key)
            ? (row[c.key] as ExcelJS.CellValue)
            : null,
        ),
      );
    }

    const meta = wb.addWorksheet(v2ContractMod.META_SHEET);
    meta.state = "veryHidden";
    meta.addRow(["schema_name", v2ContractMod.SCHEMA_NAME]);
    meta.addRow(["schema_version", v2ContractMod.SCHEMA_VERSION]);
    meta.addRow(["template_version", v2ContractMod.TEMPLATE_VERSION]);
    meta.addRow(["template_id", v2ContractMod.TEMPLATE_ID]);

    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  async function callExportReport(
    reportId: string,
    format: "csv" | "xlsx" | "html",
  ): Promise<{ status: number; headers: Headers; body: Buffer }> {
    const req = new NextRequest(`http://localhost/api/reports/${reportId}/export?format=${format}`);
    const res = await exportRouteMod.GET(req, {
      params: Promise.resolve({ reportId }),
    });
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body };
  }

  async function countDomainSnapshot(pool: Pool): Promise<Record<string, number>> {
    const tables = [
      "parties",
      "cash_accounts",
      "payments",
      "payment_instances",
      "invoices",
      "bank_transactions",
      "checks",
      "loans",
      "loan_installments",
    ] as const;
    const out: Record<string, number> = {};
    for (const t of tables) {
      const r = await pool.query<{ n: number }>(`select count(*)::int as n from public.${t}`);
      out[t] = r.rows[0]?.n ?? 0;
    }
    return out;
  }

  async function captureLegacyOracleSnapshot(targetUrl: string) {
    const p = new Pool({ connectionString: targetUrl, max: 2 });
    try {
      const ledgerRes = await p.query<{ cnt: number; max_ver: string | null }>(
        `select count(*)::int as cnt, max(version)::text as max_ver from public.schema_migrations`,
      );
      const countRes = await p.query<{
        parties: number;
        cash_accounts: number;
        invoices: number;
        payments: number;
        payment_instances: number;
        checks: number;
        loans: number;
        bank_transactions: number;
        journal_entries: number;
        journal_lines: number;
        documents: number;
        attachments: number;
      }>(`select
            (select count(*)::int from public.parties) as parties,
            (select count(*)::int from public.cash_accounts) as cash_accounts,
            (select count(*)::int from public.invoices) as invoices,
            (select count(*)::int from public.payments) as payments,
            (select count(*)::int from public.payment_instances) as payment_instances,
            (select count(*)::int from public.checks) as checks,
            (select count(*)::int from public.loans) as loans,
            (select count(*)::int from public.bank_transactions) as bank_transactions,
            (select count(*)::int from public.management_journal_entries) as journal_entries,
            (select count(*)::int from public.management_journal_lines) as journal_lines,
            (select count(*)::int from public.documents) as documents,
            (select count(*)::int from public.attachments) as attachments`);

      const sumsRes = await p.query<{
        opening_try: string;
        inv_gross_try: string;
        pay_default_try: string;
        inst_amt_try: string;
        check_amt_try: string;
        bank_amt_try: string;
        je_debit_try: string;
        je_credit_try: string;
      }>(`select
            coalesce((select sum(opening_balance) from public.cash_accounts where currency='TRY'), 0)::numeric(18,2)::text as opening_try,
            coalesce((select sum(gross_amount) from public.invoices where currency='TRY'), 0)::numeric(18,2)::text as inv_gross_try,
            coalesce((select sum(default_amount) from public.payments where currency='TRY'), 0)::numeric(18,2)::text as pay_default_try,
            coalesce((select sum(amount) from public.payment_instances where currency='TRY'), 0)::numeric(18,2)::text as inst_amt_try,
            coalesce((select sum(amount) from public.checks where currency='TRY'), 0)::numeric(18,2)::text as check_amt_try,
            coalesce((select sum(amount) from public.bank_transactions where currency='TRY'), 0)::numeric(18,2)::text as bank_amt_try,
            coalesce((select sum(debit_try) from public.management_journal_lines), 0)::numeric(18,2)::text as je_debit_try,
            coalesce((select sum(credit_try) from public.management_journal_lines), 0)::numeric(18,2)::text as je_credit_try`);

      const uuidsRes = await p.query<{ id: string }>(
        `select id::text from public.parties
         union all select id::text from public.cash_accounts
         union all select id::text from public.invoices
         union all select id::text from public.payments
         union all select id::text from public.checks
         union all select id::text from public.loans
         union all select id::text from public.documents
         union all select id::text from public.attachments
         order by 1`,
      );

      const attRes = await p.query<{ storage_path: string; file_sha256: string; byte_size: string }>(
        `select storage_path, file_sha256, byte_size::text from public.attachments order by id`,
      );

      return {
        migrationCount: ledgerRes.rows[0]!.cnt,
        latestVersion: ledgerRes.rows[0]!.max_ver,
        counts: countRes.rows[0]!,
        kurus: {
          openingTry: oraParseToKurus(sumsRes.rows[0]!.opening_try),
          invGrossTry: oraParseToKurus(sumsRes.rows[0]!.inv_gross_try),
          payDefaultTry: oraParseToKurus(sumsRes.rows[0]!.pay_default_try),
          instAmtTry: oraParseToKurus(sumsRes.rows[0]!.inst_amt_try),
          checkAmtTry: oraParseToKurus(sumsRes.rows[0]!.check_amt_try),
          bankAmtTry: oraParseToKurus(sumsRes.rows[0]!.bank_amt_try),
          jeDebitTry: oraParseToKurus(sumsRes.rows[0]!.je_debit_try),
          jeCreditTry: oraParseToKurus(sumsRes.rows[0]!.je_credit_try),
        },
        uuids: uuidsRes.rows.map((r) => r.id),
        attachments: attRes.rows.map((a) => ({
          storage_path: a.storage_path,
          file_sha256: a.file_sha256,
          byte_size: Number(a.byte_size),
        })),
      };
    } finally {
      await p.end();
    }
  }

  beforeAll(async () => {
    const baseUrl = DISPOSABLE_F85_DB_URL!;
    const parsed = new URL(baseUrl);
    parsedClusterPort = parsed.port || "55485";

    savedEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
      MAS_PG_PORT: process.env.MAS_PG_PORT,
      MAS_PG_BIN_DIR: process.env.MAS_PG_BIN_DIR,
      MAS_DOCUMENT_STORAGE_DIR: process.env.MAS_DOCUMENT_STORAGE_DIR,
      MAS_BACKUP_OUT_DIR: process.env.MAS_BACKUP_OUT_DIR,
      MAS_LOCAL_PASSWORDLESS: process.env.MAS_LOCAL_PASSWORDLESS,
      MAS_ALLOW_PASSWORDLESS_IN_TEST: process.env.MAS_ALLOW_PASSWORDLESS_IN_TEST,
      MAS_QA_BYPASS_AUTH: process.env.MAS_QA_BYPASS_AUTH,
      MAS_LOCAL_WORKSTATION_AUTOLOGIN: process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN,
    };

    const tempRoot = os.tmpdir();
    tempRunDir = mkdtempSync(path.join(tempRoot, "f85-"));
    mainDocVaultDir = path.join(tempRunDir, "vault");
    backupOutDir = path.join(tempRunDir, "mbak");
    mkdirSync(mainDocVaultDir, { recursive: true });
    mkdirSync(backupOutDir, { recursive: true });

    if (!process.env.MAS_PG_BIN_DIR?.trim() && process.platform === "win32" && existsSync("C:\\MAS\\pgsql16\\bin")) {
      process.env.MAS_PG_BIN_DIR = "C:\\MAS\\pgsql16\\bin";
    }
    process.env.MAS_PG_PORT = parsedClusterPort;
    process.env.MAS_BACKUP_OUT_DIR = backupOutDir;

    ownerSuiteUrl = swapDbInUrl(baseUrl, SUITE_DB);
    process.env.MIGRATION_DATABASE_URL = ownerSuiteUrl;

    dropDisposableLocalDb(SUITE_DB);
    createDisposableLocalDb(SUITE_DB);
    psqlLocalFile(SUITE_DB, BOOTSTRAP_SQL);

    execFileSync(process.execPath, [TSX_CLI, MIGRATE_SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: ownerSuiteUrl,
        MIGRATION_DATABASE_URL: ownerSuiteUrl,
        MAS_PG_PORT: parsedClusterPort,
        MAS_BACKUP_OUT_DIR: backupOutDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    ephemeralAppPassword = randomBytes(16).toString("hex");
    ownerPool = new Pool({ connectionString: ownerSuiteUrl, max: 6 });

    // Port & DB izolasyon doğrulaması (asla 5432 / mas_radar_dev değil)
    const idRes = await ownerPool.query<{ port: number; db: string }>(
      `select inet_server_port()::int as port, current_database() as db`,
    );
    expect(idRes.rows[0]!.port).not.toBe(5432);
    expect(idRes.rows[0]!.port).toBe(Number(parsedClusterPort));
    expect(idRes.rows[0]!.db).toBe(SUITE_DB);

    await ownerPool.query(
      `alter role mas_radar_app with login password '${ephemeralAppPassword}';
       grant connect on database ${SUITE_DB} to mas_radar_app;`,
    );

    const appUrlObj = new URL(ownerSuiteUrl);
    appUrlObj.username = "mas_radar_app";
    appUrlObj.password = ephemeralAppPassword;
    appSuiteUrl = appUrlObj.toString();

    process.env.DATABASE_URL = appSuiteUrl;
    process.env.MIGRATION_DATABASE_URL = ownerSuiteUrl;
    process.env.MAS_DOCUMENT_STORAGE_DIR = mainDocVaultDir;
    process.env.MAS_LOCAL_PASSWORDLESS = "0";
    process.env.MAS_ALLOW_PASSWORDLESS_IN_TEST = "0";
    process.env.MAS_QA_BYPASS_AUTH = "0";
    process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN = "0";

    const sysRes = await ownerPool.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values ('system', 'f85-system-reserved', 'Sistem Aktörü', 'admin', false, false)
       on conflict (username) do update set display_name = excluded.display_name
       returning id::text as id`,
    );
    systemActorId = sysRes.rows[0]!.id;

    const hqRes = await ownerPool.query<{ id: string }>(
      `select id::text as id from public.legal_entities where is_default = true limit 1`,
    );
    hqEntityId = hqRes.rows[0]!.id;

    const subRes = await ownerPool.query<{ id: string }>(
      `insert into public.legal_entities (code, name, is_default)
       values ('MAS-SUB-F85', 'MAS Bağlı Ortaklık F8.5 A.Ş.', false)
       on conflict (code) do update set name = excluded.name
       returning id::text as id`,
    );
    subEntityId = subRes.rows[0]!.id;

    actors = {
      admin: await seedActor("f85_admin", "admin", hqEntityId),
      finance_manager: await seedActor("f85_manager", "finance_manager", hqEntityId),
      finance_approver: await seedActor("f85_approver", "finance_approver", hqEntityId),
      finance_operator: await seedActor("f85_operator", "finance_operator", hqEntityId),
      viewer: await seedActor("f85_viewer", "viewer", hqEntityId),
      sub_operator: await seedActor("f85_sub_op", "finance_operator", subEntityId),
    };

    appBasePool = new Pool({ connectionString: appSuiteUrl, max: 6 });

    envMod = await import("@/lib/env");
    expect(envMod.env.databaseUrl).toBe(appSuiteUrl);
    dbMod = await import("@/lib/db");
    schemaParityMod = await import("@/lib/db/schema-parity");
    restoreDrillMod = await import("../../scripts/ops/verify-restore-drill-fast");
    importerMod = await import("@/lib/importers/v2/service");
    v2ContractMod = await import("@/lib/importers/v2/contract");
    recomputeMod = await import("@/lib/importers/v2/recompute-receipt");
    treasuryMod = await import("@/lib/treasury/engine");
    bankMod = await import("@/lib/bank/engine");
    fxMod = await import("@/lib/fx/engine");
    fxProviderMod = await import("@/lib/fx/provider");
    overviewMod = await import("@/lib/home/overview-snapshot");
    rolling13wMod = await import("@/lib/cashflow/rolling-13w-engine");
    hybridCashMod = await import("@/lib/cashflow/live-hybrid");
    ledgerMod = await import("@/lib/ledger/posting-engine");
    fourWayMod = await import("@/lib/reconciliation/four-way-health");
    signoffMod = await import("@/lib/reconciliation/signoffs");
    trialBridgeMod = await import("@/lib/ledger/trial-balance-bridge");
    periodLockMod = await import("@/lib/cashflow/period-lock");
    radarMod = await import("@/lib/radar/engine");
    paymentsMod = await import("@/lib/payments/engine");
    invoicesMod = await import("@/lib/invoices/engine");
    receivablesMod = await import("@/lib/receivables/engine");
    counterpartiesMod = await import("@/lib/counterparties/engine");
    integrationEngMod = await import("@/lib/integrations/engine");
    integrationTypesMod = await import("@/lib/integrations/types");
    parasutMod = await import("@/lib/integrations/parasut/mappers");
    reportsMod = await import("@/lib/reports/engine");
    exportRouteMod = await import("@/app/api/reports/[reportId]/export/route");
    reviewsActionsMod = await import("@/app/(dashboard)/data/reviews/actions");
    jobsQueueMod = await import("@/lib/jobs/queue");
    docStorageMod = await import("@/lib/documents/storage");
  }, DB_SUITE_TIMEOUT_MS);

  afterAll(async () => {
    mockedSessionUser = undefined;
    await appBasePool?.end().catch(() => undefined);
    await ownerPool?.end().catch(() => undefined);
    await dbMod?.getPool?.().end().catch(() => undefined);
    await dbMod?.getRawPool?.().end().catch(() => undefined);

    if (DISPOSABLE_F85_DB_URL) {
      for (const dbName of [SUITE_DB, UPGRADE_DB, RESTORE_DB]) {
        try {
          dropDisposableLocalDb(dbName);
        } catch {
          // Devam eden temizlikte eksik DB yoksayılır
        }
      }
    }

    if (tempRunDir && existsSync(tempRunDir)) {
      rmSync(tempRunDir, { recursive: true, force: true });
    }

    if (savedEnv) {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);

  it(
    "Aşama 1 · Birinci Gün İthalatı (G02, G04, G10): 16+1 V2 ithalatı + ekstre + FIN-03 500.99 açılış + BLANK != ZERO + 4-yönlü 0n kuruş",
    async () => {
      const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
      day1WorkbookBuffer = golden.buffer;
      day1WorkbookSha = golden.sha256;
      expect(golden.sheetCount).toBe(17);

      const stmtSet = await buildGoldenBankStatementSet();

      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();

        // 1A) Önizleme & Onay paritesi
        const cPrev = await pool.connect();
        let previewSha = "";
        let previewReport!: Extract<
          Awaited<ReturnType<typeof importerMod.previewImport>>,
          { ok: true }
        >["report"];
        try {
          const prev = await importerMod.previewImport(
            cPrev,
            day1WorkbookBuffer,
            "f85-day1-golden-v2.xlsx",
            actors.finance_manager.id,
            { role: "finance_manager" },
          );
          expect(prev.ok).toBe(true);
          if (!prev.ok) throw new Error(prev.rejection.message);
          previewSha = prev.report.sha256;
          previewReport = prev.report;
        } finally {
          cPrev.release();
        }

        const confirmed = await importerMod.confirmImport(
          pool,
          day1WorkbookBuffer,
          "f85-day1-golden-v2.xlsx",
          actors.finance_manager.id,
          previewSha,
          { role: "finance_manager" },
        );
        expect(confirmed.ok).toBe(true);
        if (!confirmed.ok) throw new Error(confirmed.rejection.message);
        day1WorkbookId = confirmed.outcome.workbookId;
        expect(
          importerMod.verifyPreviewCommitParity(previewReport, confirmed.outcome.result).matches,
        ).toBe(true);

        const chain1 = await recomputeMod.runPostImportRecomputeChain({
          pool,
          workbookId: day1WorkbookId,
          perTable: confirmed.outcome.result.perTable,
          actorId: actors.finance_manager.id,
          todayISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
        });
        expect(chain1.overallStatus).toBe("all_succeeded");

        // Ana TRY banka hesabı & FIN-03 null-opening hesabı çözümle
        const mainRes = await pool.query<{ entity_id: string }>(
          `select entity_id::text from public.import_external_keys
            where entity_table = 'bank_accounts' and external_id = 'PR-BNK-TRY-MAIN'`,
        );
        mainTryBankId = mainRes.rows[0]!.entity_id;

        const nullRes = await pool.query<{ entity_id: string }>(
          `select entity_id::text from public.import_external_keys
            where entity_table = 'bank_accounts' and external_id = 'PR-BNK-TRY-NULL-OPEN'`,
        );
        nullOpenAccountId = nullRes.rows[0]!.entity_id;

        // 1B) Resmi banka ekstresi CSV yükleme (4 V2 satırı ile tekilleşip balance_after doldurur)
        const bankImp = await bankMod.importBankStatement(
          pool,
          stmtSet.csvBuffer,
          "f85-day1-vakif.csv",
          mainTryBankId,
          actors.finance_manager.id,
        );
        expect(bankImp.ok).toBe(true);
        expect(bankImp.inserted).toBe(0);
        expect(bankImp.duplicates).toBe(4);

        // 1C) G02 BLANK != ZERO doğrulaması: FIN-03 açılışı doldurulmadan önce NULL korunur
        const overviewNull = await overviewMod.loadOverviewSnapshot(
          pool,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
        );
        const r13wNull = await rolling13wMod.buildAutoSeeded13WeekForecast(pool, {
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
          currency: "TRY",
        });
        const hybridNull = await hybridCashMod.loadHybridCashMonths(
          pool,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
        );
        const fourWayNull = await fourWayMod.loadFourWaySubledgerHealth(pool);
        const bankPillarNull = fourWayNull.pillars.find((p) => p.key === "bank_102")!;

        expect(overviewNull.heroPrimary.unknownOpeningCount).toBeGreaterThanOrEqual(1);
        expect(overviewNull.heroPrimary.freeCashTryOnly).toBeNull();
        expect(r13wNull.unknownOpeningCount).toBeGreaterThanOrEqual(1);
        expect(r13wNull.openingCash).toBeNull();
        expect(r13wNull.weeks[0]!.closingBalance).toBeNull();
        expect(hybridNull.hasUnknownOpeningBalances).toBe(true);
        expect(hybridNull.openingBalance).toBeNull();
        expect(bankPillarNull.status).toBe("unknown_opening_balance");
        expect(bankPillarNull.subledgerTry).toBeNull();

        const unknownPaymentRes = await pool.query<{
          amount: string | null;
          amount_status: string;
        }>(
          `select pi.amount::text, pi.amount_status
             from public.payment_instances pi
             join public.import_external_keys k
               on k.entity_table = 'payments' and k.entity_id = pi.payment_id
            where k.external_id = 'PR-ODM-G02-MISSING'
            limit 1`,
        );
        if (unknownPaymentRes.rows.length > 0) {
          expect(unknownPaymentRes.rows[0]!.amount).toBeNull();
          expect(unknownPaymentRes.rows[0]!.amount_status).toBe("missing");
        }

        // 1D) Tarihsel açılış kuru çapası (2026-01-01) + 1. gün kesim kuru (2026-11-28) &
        // FIN-03 açılış bakiyesi + 500.99 açılış yevmiyesi (banka + çek + kredi F14-TASK-01..12)
        await fxMod.importRates(
          pool,
          makeTcmbBulletin(
            [
              ["USD", 30],
              ["EUR", 33],
              ["GBP", 38],
            ],
            "2026-01-01",
          ),
          "2026-01-01",
          actors.finance_manager.id,
        );
        await fxMod.importRates(
          pool,
          makeTcmbBulletin(
            [
              ["USD", 30],
              ["EUR", 33],
              ["GBP", 38],
            ],
            GOLDEN_CUTOFF_DATE_ISTANBUL,
          ),
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          actors.finance_manager.id,
        );

        const fillRes = await treasuryMod.upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            cashAccountId: nullOpenAccountId,
            openingBalance: 15000,
            openingBalanceDate: "2026-11-01",
          },
          actors.finance_manager.id,
        );
        expect(fillRes.openingJournalEntryId).toBeTruthy();

        const openJeLines = await pool.query<{
          account_code: string;
          debit_try: string;
          credit_try: string;
        }>(
          `select ma.code as account_code, jl.debit_try::text, jl.credit_try::text
             from public.management_journal_lines jl
             join public.management_accounts ma on ma.id = jl.account_id
            where jl.entry_id = $1::uuid`,
          [fillRes.openingJournalEntryId!],
        );
        const totalOpenDr = openJeLines.rows.reduce(
          (acc, r) => acc + oraParseToKurus(r.debit_try),
          BigInt(0),
        );
        const totalOpenCr = openJeLines.rows.reduce(
          (acc, r) => acc + oraParseToKurus(r.credit_try),
          BigInt(0),
        );
        expect(totalOpenDr).toBe(BigInt(1_500_000));
        expect(totalOpenCr).toBe(BigInt(1_500_000));
        expect(openJeLines.rows.some((r) => r.account_code === "500.99")).toBe(true);

        // F14-TASK-01..06: V2 ile aktarılan diğer kasa/banka hesaplarını da FIN-03 açılış köprüsünden geçir
        const unbridgedAccounts = await pool.query<{
          id: string;
          opening_balance: string;
          opening_date: string;
        }>(
          `select id::text,
                  opening_balance::numeric(18,2)::text as opening_balance,
                  to_char(coalesce(opening_balance_date, '2026-11-01'::date), 'YYYY-MM-DD') as opening_date
             from public.cash_accounts
            where is_active = true
              and opening_balance is not null
              and opening_journal_entry_id is null
            order by name asc`,
        );
        for (const acc of unbridgedAccounts.rows) {
          const bridgeOut = await treasuryMod.upsertCashOrBankAccountWithOpeningBalance(
            pool,
            {
              cashAccountId: acc.id,
              openingBalance: Number(acc.opening_balance),
              openingBalanceDate: acc.opening_date,
            },
            actors.finance_manager.id,
          );
          if (Number(acc.opening_balance) !== 0) {
            expect(bridgeOut.openingJournalEntryId).toBeTruthy();
          }
        }

        // F14-TASK-12: V2 ile doğrudan çek ve kredi tablosuna gelen açılış pozisyonlarını 500.99 ile denkleştir
        const openCheckTotals = await pool.query<{
          currency: string;
          direction: string;
          total_amt: string;
        }>(
          `select coalesce(currency, 'TRY') as currency,
                  direction,
                  coalesce(sum(amount), 0)::numeric(18,2)::text as total_amt
             from public.checks
            where archived_at is null
              and status in ('planned', 'in_portfolio', 'in_bank_collection', 'in_bank_collateral', 'issued_to_vendor')
            group by coalesce(currency, 'TRY'), direction`,
        );
        for (const row of openCheckTotals.rows) {
          const amt = Number(row.total_amt);
          if (amt <= 0) continue;
          const isIn = row.direction === "inflow";
          await ledgerMod.postManualManagementAdjustment(
            pool,
            {
              entryDate: "2026-11-01",
              description: `V2 Açılış Çek Köprüsü (${row.currency} ${row.direction})`,
              currency: row.currency,
              status: "posted",
              idempotencyKey: `f85-v2-open-checks:${row.currency}:${row.direction}`,
              lines: isIn
                ? [
                    { accountCode: "101", debitNative: amt, creditNative: 0 },
                    { accountCode: "500.99", debitNative: 0, creditNative: amt },
                  ]
                : [
                    { accountCode: "500.99", debitNative: amt, creditNative: 0 },
                    { accountCode: "103", debitNative: 0, creditNative: amt },
                  ],
            },
            actors.finance_manager.id,
          );
        }

        // F14-TASK-12: V2 ile doğrudan çek ve kredi tablosuna gelen açılış pozisyonlarını 500.99 ile denkleştir.
        // Kredi açılışı: ödenmiş taksiti (`paid`) zaten sync edilip 300'e borç düşeceğinden toplam açılış anaparası
        // (`planned/unpaid/late/partial/paid`) baz alınır; böylece paid mahsup sonrası net alacak açık anaparaya eşitlenir.
        const openLoanTotals = await pool.query<{ currency: string; total_principal: string }>(
          `select coalesce(l.currency, 'TRY') as currency,
                  coalesce(sum(coalesce(
                    li.principal_component,
                    greatest(
                      abs(coalesce(li.amount, 0))
                      - coalesce(li.interest_component, 0)
                      - coalesce(li.tax_component, coalesce(li.bsmv_component, 0) + coalesce(li.kkdf_component, 0), 0),
                      0
                    )
                  )), 0)::numeric(18,2)::text as total_principal
             from public.loan_installments li
             join public.loans l on l.id = li.loan_id
            where l.archived_at is null
              and coalesce(l.loan_kind, 'installment') <> 'leasing'
              and li.status in ('planned', 'unpaid', 'late', 'partial', 'paid')
            group by coalesce(l.currency, 'TRY')`,
        );
        for (const row of openLoanTotals.rows) {
          const amt = Number(row.total_principal);
          if (amt <= 0) continue;
          await ledgerMod.postManualManagementAdjustment(
            pool,
            {
              entryDate: "2026-11-01",
              description: `V2 Açılış Kredi Anapara Köprüsü (${row.currency})`,
              currency: row.currency,
              status: "posted",
              idempotencyKey: `f85-v2-open-loans:${row.currency}`,
              lines: [
                { accountCode: "500.99", debitNative: amt, creditNative: 0 },
                { accountCode: "300", debitNative: 0, creditNative: amt },
              ],
            },
            actors.finance_manager.id,
          );
        }

        // Açılış tarihinden önce banka ekstre kaydı olmadan 'paid' aktarılan V2 kredi taksitleri için
        // dönem-öncesi banka denkleştirme köprüsü (102 <-> 500.99), böylece banka GL çift düşmez.
        const preOpeningPaidLoans = await pool.query<{ currency: string; total_paid_amt: string }>(
          `select coalesce(l.currency, 'TRY') as currency,
                  coalesce(sum(coalesce(nullif(li.paid_amount, 0), li.amount, 0)), 0)::numeric(18,2)::text as total_paid_amt
             from public.loan_installments li
             join public.loans l on l.id = li.loan_id
            where l.archived_at is null
              and coalesce(l.loan_kind, 'installment') <> 'leasing'
              and li.status = 'paid'
              and not exists (
                select 1
                  from public.bank_transactions bt
                 where bt.matched_entity_table = 'loan_installments'
                   and bt.matched_entity_id = li.id
              )
            group by coalesce(l.currency, 'TRY')`,
        );
        for (const row of preOpeningPaidLoans.rows) {
          const amt = Number(row.total_paid_amt);
          if (amt <= 0) continue;
          await ledgerMod.postManualManagementAdjustment(
            pool,
            {
              entryDate: "2026-11-01",
              description: `V2 Açılış Öncesi Ödenmiş Kredi Taksiti Banka Köprüsü (${row.currency})`,
              currency: row.currency,
              status: "posted",
              idempotencyKey: `f85-v2-preopen-paid-loan-bank:${row.currency}`,
              lines: [
                { accountCode: "102", debitNative: amt, creditNative: 0 },
                { accountCode: "500.99", debitNative: 0, creditNative: amt },
              ],
            },
            actors.finance_manager.id,
          );
        }

        await radarMod.ensureWindow(
          pool,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          actors.finance_manager.id,
          6,
        );
        await ledgerMod.rebuildOrSyncManagementLedger(pool, actors.finance_manager.id);

        // 1D.2) Eşleşmemiş banka hareketleri önce 102.99 geçici hesabında görünür; ardından
        // F14-TASK-08 gün sonu banka eşleştirmesiyle 102.99 sıfırlanır ve 4 yönlü sağlık 4/4 hizalanır.
        const preMatchSuspense = await pool.query<{ net_try: string }>(
          `select coalesce(sum(jl.debit_try - jl.credit_try), 0)::numeric(18,2)::text as net_try
             from public.management_journal_lines jl
             join public.management_journal_entries je on je.id = jl.entry_id
             join public.management_accounts ma on ma.id = jl.account_id
            where ma.code = '102.99'
              and je.status in ('posted', 'reversed')`,
        );
        expect(oraParseToKurus(preMatchSuspense.rows[0]!.net_try)).toBe(BigInt(-3_700_000));

        const v2TxRows = await pool.query<{ ref: string; id: string }>(
          `select reference_no as ref, id::text as id
             from public.bank_transactions
            where bank_account_id = $1::uuid`,
          [mainTryBankId],
        );
        const txByRef = new Map(v2TxRows.rows.map((r) => [r.ref, r.id]));

        const v2InvRows = await pool.query<{ inv_no: string; id: string; party_id: string }>(
          `select invoice_no as inv_no, id::text as id, party_id::text as party_id
             from public.invoices
            where invoice_no in ('GIB2026000000001', 'GIB2026000000002', 'GIB2026000000091')`,
        );
        const invByNo = new Map(v2InvRows.rows.map((r) => [r.inv_no, r]));

        const g04CustId = invByNo.get("GIB2026000000001")!.party_id;
        const g10VendId = invByNo.get("GIB2026000000091")!.party_id;

        const day1G04InvId = (
          await invoicesMod.createInvoice(
            pool,
            {
              direction: "sales",
              invoiceNo: "F85DAY1G04SLS30",
              partyId: g04CustId,
              issueDate: "2026-11-24",
              dueDate: "2026-11-24",
              currency: "TRY",
              lines: [{ description: "G04 Müşteri Tahsilatı Faturası", quantity: 1, unitPrice: 30000, taxRate: 0 }],
            },
            actors.finance_manager.id,
          )
        ).invoiceId;
        await invoicesMod.changeInvoiceStatus(
          pool,
          { invoiceId: day1G04InvId, status: "open" },
          actors.finance_manager.id,
        );

        const day1G10InvId = (
          await invoicesMod.createInvoice(
            pool,
            {
              direction: "purchase",
              invoiceNo: "F85DAY1G10PUR05",
              partyId: g10VendId,
              issueDate: "2026-11-28",
              dueDate: "2026-11-28",
              currency: "TRY",
              lines: [{ description: "G10 Atölye Bakım Hizmet Faturası", quantity: 1, unitPrice: 5000, taxRate: 0 }],
            },
            actors.finance_manager.id,
          )
        ).invoiceId;
        await invoicesMod.changeInvoiceStatus(
          pool,
          { invoiceId: day1G10InvId, status: "open" },
          actors.finance_manager.id,
        );

        await receivablesMod.allocateBankTransaction(
          pool,
          {
            transactionId: txByRef.get("BNK-REF-G04-01")!,
            lines: [{ invoiceId: day1G04InvId, amount: 30000 }],
          },
          actors.finance_manager.id,
        );
        await receivablesMod.allocateBankTransaction(
          pool,
          {
            transactionId: txByRef.get("BNK-REF-G03-01")!,
            lines: [{ invoiceId: invByNo.get("GIB2026000000091")!.id, amount: 12000 }],
          },
          actors.finance_manager.id,
        );
        await receivablesMod.allocateBankTransaction(
          pool,
          {
            transactionId: txByRef.get("BNK-REF-G05-01")!,
            lines: [
              { invoiceId: invByNo.get("GIB2026000000001")!.id, amount: 20000 },
              { invoiceId: invByNo.get("GIB2026000000002")!.id, amount: 4000 },
            ],
          },
          actors.finance_manager.id,
        );
        await receivablesMod.allocateBankTransaction(
          pool,
          {
            transactionId: txByRef.get("BNK-REF-G10-01")!,
            lines: [{ invoiceId: day1G10InvId, amount: 5000 }],
          },
          actors.finance_manager.id,
        );

        await ledgerMod.rebuildOrSyncManagementLedger(pool, actors.finance_manager.id);
        const postMatchSuspense = await pool.query<{ net_try: string }>(
          `select coalesce(sum(jl.debit_try - jl.credit_try), 0)::numeric(18,2)::text as net_try
             from public.management_journal_lines jl
             join public.management_journal_entries je on je.id = jl.entry_id
             join public.management_accounts ma on ma.id = jl.account_id
            where ma.code = '102.99'
              and je.status in ('posted', 'reversed')`,
        );
        expect(oraParseToKurus(postMatchSuspense.rows[0]!.net_try)).toBe(BigInt(0));

        // 1E) /overview, 13-haftalık nakit akışı (G04), aylık nakit akışı, yönetim defteri (G10) & 4-yönlü mutabakat
        const overview = await overviewMod.loadOverviewSnapshot(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        const canonical = await overviewMod.loadOverviewCanonicalKpis(
          pool,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
        );
        expect(overview.heroPrimary.unknownOpeningCount).toBe(0);
        expect(overview.heroPrimary.freeCashTryOnly).not.toBeNull();
        expect(canonical.cashSourceStatus).toBe("COMPLETE");

        // Bağımsız BigInt kasa oracle doğrulaması
        const tryCashOracleRes = await pool.query<{ total_try: string }>(
          `select (
             coalesce((select sum(opening_balance) from public.cash_accounts where currency = 'TRY' and is_active = true), 0)
             + coalesce((select sum(amount) from public.bank_transactions where currency = 'TRY' and status <> 'ignored'), 0)
           )::numeric(18,2)::text as total_try`,
        );
        const expectedPureTryKurus = oraParseToKurus(tryCashOracleRes.rows[0]!.total_try);
        expect(oraParseToKurus(overview.heroPrimary.freeCashTryOnly)).toBe(expectedPureTryKurus);
        expect(oraParseToKurus(canonical.treasuryCash.availableNowTry)).toBe(expectedPureTryKurus);

        // 13-haftalık nakit akışı sürekliliği (G04) BigInt kuruş zinciri
        const r13w = await rolling13wMod.buildAutoSeeded13WeekForecast(pool, {
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
          currency: "TRY",
        });
        expect(r13w.unknownOpeningCount).toBe(0);
        expect(r13w.weeks).toHaveLength(13);
        expect(oraParseToKurus(r13w.openingCash)).toBe(expectedPureTryKurus);
        for (let i = 0; i < r13w.weeks.length; i++) {
          const w = r13w.weeks[i]!;
          const openK = oraParseToKurus(w.openingBalance);
          const inK = oraParseToKurus(w.inflow);
          const outK = oraParseToKurus(w.outflow);
          const netK = oraParseToKurus(w.netFlow);
          const closeK = oraParseToKurus(w.closingBalance);
          expect(inK - outK).toBe(netK);
          expect(openK + netK).toBe(closeK);
          if (i + 1 < r13w.weeks.length) {
            expect(oraParseToKurus(r13w.weeks[i + 1]!.openingBalance)).toBe(closeK);
          }
        }

        // Aylık nakit akışı (G04): açılış + fiili + planlı nakit denkliği & ay devir sürekliliği
        const hybrid = await hybridCashMod.loadHybridCashMonths(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(hybrid.hasUnknownOpeningBalances).toBe(false);
        expect(hybrid.sourceStatus).toBe("COMPLETE");
        const novHybrid = hybrid.months.find((m) => m.monthStart === "2026-11-01");
        const decHybrid = hybrid.months.find((m) => m.monthStart === "2026-12-01");
        expect(novHybrid).toBeDefined();
        expect(decHybrid).toBeDefined();
        const novOpenK = oraParseToKurus(novHybrid!.opening);
        const novInK = oraParseToKurus(novHybrid!.income);
        const novOutK = oraParseToKurus(novHybrid!.expense);
        const novCloseK = oraParseToKurus(novHybrid!.closing);
        expect(novOpenK + novInK - novOutK).toBe(novCloseK);
        expect(oraParseToKurus(decHybrid!.opening)).toBe(novCloseK);
        const novActualNetK =
          oraParseToKurus(novHybrid!.actualInflow) - oraParseToKurus(novHybrid!.actualOutflow);
        expect(novOpenK + novActualNetK).toBe(expectedPureTryKurus);

        // Yönetim defteri çift taraf denkliği (G10)
        const mgmtOverview = await ledgerMod.loadManagementLedgerOverview(pool);
        expect(oraParseToKurus(mgmtOverview.totalDebitTry)).toBe(
          oraParseToKurus(mgmtOverview.totalCreditTry),
        );
        expect(oraParseToKurus(mgmtOverview.totalDebitTry)).toBeGreaterThan(BigInt(0));

        // 4 yönlü alt defter mutabakatı (0n kuruş sapması)
        const fourWay = await fourWayMod.loadFourWaySubledgerHealth(pool);
        expect(
          fourWay.alignedCount,
          `fourWay=${JSON.stringify(fourWay.pillars.map((p) => ({ key: p.key, sub: p.subledgerTry, gl: p.glLedgerTry, delta: p.deltaTry, status: p.status })))}`,
        ).toBe(4);
        expect(fourWay.divergentCount).toBe(0);
        expect(fourWay.unknownCount).toBe(0);
        expect(fourWay.failedCount).toBe(0);
        for (const pillar of fourWay.pillars) {
          expect(oraParseToKurus(pillar.deltaTry)).toBe(BigInt(0));
        }

        // 1F) 1. gün dondurulmuş yönetim kurulu rapor kesiti + dışa aktarma SHA-256 yakalama
        const day1Pack = await reportsMod.generateBoardPackage(
          pool,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          actors.finance_manager.id,
        );
        day1ReportId = day1Pack.id;
        expect(day1ReportId).toMatch(/^[0-9a-f-]{36}$/i);

        mockedSessionUser = actors.finance_manager;
        const expCsv1 = await callExportReport(day1ReportId, "csv");
        const expXlsx1 = await callExportReport(day1ReportId, "xlsx");
        const expHtml1 = await callExportReport(day1ReportId, "html");
        expect(expCsv1.status).toBe(200);
        expect(expXlsx1.status).toBe(200);
        expect(expHtml1.status).toBe(200);
        expect(expCsv1.headers.get("X-Snapshot-Source")).toBe("frozen");
        expect(expCsv1.headers.get("X-Report-Freshness")).toBe("current");

        day1CsvSha = sha256HexBuf(expCsv1.body);
        day1XlsxSha = sha256HexBuf(expXlsx1.body);
        day1HtmlSha = sha256HexBuf(expHtml1.body);
        expect(expCsv1.headers.get("X-Export-Sha256")).toBe(day1CsvSha);
      });
    },
    DB_SUITE_TIMEOUT_MS,
  );

  it(
    "Aşama 2 · İkinci Gün Tekrar ve Yenileme (G01, G06): Aynı dosya tekrarında 0 mükerrer, delta V2 + TCMB CHF revalue, frozen vs güncel rapor",
    async () => {
      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();
        const countsBeforeReplay = await countDomainSnapshot(pool);

        // 2A) Aynı 1. gün V2 çalışma kitabını 2. kez tekrar yükle -> 0 mükerrer domain satırı (G01)
        const cPrev = await pool.connect();
        let replaySha = "";
        try {
          const prev = await importerMod.previewImport(
            cPrev,
            day1WorkbookBuffer,
            "f85-day2-replay-same.xlsx",
            actors.finance_manager.id,
            { role: "finance_manager" },
          );
          expect(prev.ok).toBe(true);
          if (!prev.ok) throw new Error(prev.rejection.message);
          expect(prev.report.sha256).toBe(day1WorkbookSha);
          replaySha = prev.report.sha256;
        } finally {
          cPrev.release();
        }

        const replayConfirm = await importerMod.confirmImport(
          pool,
          day1WorkbookBuffer,
          "f85-day2-replay-same.xlsx",
          actors.finance_manager.id,
          replaySha,
          { role: "finance_manager" },
        );
        expect(replayConfirm.ok).toBe(true);
        if (!replayConfirm.ok) throw new Error(replayConfirm.rejection.message);

        const countsAfterReplay = await countDomainSnapshot(pool);
        expect(countsAfterReplay).toEqual(countsBeforeReplay);
        for (const stat of Object.values(replayConfirm.outcome.result.perTable)) {
          expect(stat.inserted).toBe(0);
        }

        // G01 / Flag, Never Mutate: Aynı V2 dosyası 2. kez yüklendiğinde Day 1'de doğrulanmış FIN-03 açılış durumunu kaydet;
        // 2B/2C akışını da çalıştırdıktan sonra aşama sonunda CONFIRMED_DEFECT iddiasını doğrula.
        const afterReplayAcct = await pool.query<{
          opening_balance: string | null;
          opening_journal_entry_id: string | null;
        }>(
          `select opening_balance::numeric(18,2)::text, opening_journal_entry_id::text
             from public.cash_accounts
            where id = $1::uuid`,
          [nullOpenAccountId],
        );
        const replayedOpeningBalance = afterReplayAcct.rows[0]!.opening_balance;
        const replayedOpeningJeId = afterReplayAcct.rows[0]!.opening_journal_entry_id;

        // 2B) 2. gün delta V2 güncellemesi (yeni bir operasyonel ödeme ekle) + CHF geçici kur yevmiye fişi
        const baseRows = buildGoldenV2RowMap();
        const day2Payments = [
          ...baseRows["01_ODEMELER"],
          {
            external_id: "PR-ODM-DAY2-DELTA",
            aciklama: "2. Gün Delta Bulut Altyapı Ödemesi",
            karsi_taraf: "ENERJİSA A.Ş.",
            kategori: "Enerji",
            vade_gunu: 29,
            ilk_vade_tarihi: null,
            tutar: 8500,
            para_birimi: "TRY",
            tekrar_tipi: "monthly",
            durum: "active",
            baslangic_tarihi: "2026-11-01",
            bitis_tarihi: null,
            notlar: "F8.5 2. gün delta güncellemesi",
          },
        ];
        const day2DeltaWb = await buildGoldenV2WorkbookBuffer({
          mode: "17_sheets_200_cols",
          rowOverrides: { "01_ODEMELER": day2Payments },
        });
        const deltaConfirm = await importerMod.confirmImport(
          pool,
          day2DeltaWb.buffer,
          "f85-day2-delta-v2.xlsx",
          actors.finance_manager.id,
          day2DeltaWb.sha256,
          { role: "finance_manager" },
        );
        expect(deltaConfirm.ok).toBe(true);
        if (!deltaConfirm.ok) throw new Error(deltaConfirm.rejection.message);
        expect(deltaConfirm.outcome.result.perTable.payments.inserted).toBe(1);

        // Geçici kur (provisional_fx) fişi (CHF henüz TCMB bülteninde yok!)
        const provJe = await ledgerMod.postManualManagementAdjustment(
          pool,
          {
            entryDate: "2026-11-29",
            description: "2. Gün CHF Danışmanlık Geçici Kur Tahakkuku (G06)",
            currency: "CHF",
            status: "posted",
            idempotencyKey: "f85-day2-chf-provisional",
            lines: [
              { accountCode: "770", debitNative: 1000, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 1000 },
            ],
          },
          actors.finance_manager.id,
        );
        expect(provJe.status).toBe("provisional_fx");

        // 2. gün TCMB kur bülteni eşitlemesi (`importRates` + `revalueProvisionalFxEntries`, G06)
        const chfRate = 34.8;
        const rateResult = await fxMod.importRates(
          pool,
          makeTcmbBulletin(
            [
              ["USD", 30.25],
              ["EUR", 33.5],
              ["GBP", 38.6],
              ["CHF", chfRate],
            ],
            "2026-11-29",
          ),
          "2026-11-29",
          actors.finance_manager.id,
          undefined,
          { skipLedgerRevaluation: true },
        );
        expect(rateResult.inserted).toBeGreaterThanOrEqual(4);

        const reval = await ledgerMod.revalueProvisionalFxEntries(pool, actors.finance_manager.id);
        expect(reval.revaluedCount).toBeGreaterThanOrEqual(1);

        const chfAfterRes = await pool.query<{ status: string; dr: string; cr: string }>(
          `select je.status,
                  sum(jl.debit_try)::numeric(18,2)::text as dr,
                  sum(jl.credit_try)::numeric(18,2)::text as cr
             from public.management_journal_entries je
             join public.management_journal_lines jl on jl.entry_id = je.id
            where je.id = $1::uuid
            group by je.status`,
          [provJe.entryId],
        );
        expect(chfAfterRes.rows[0]!.status).toBe("posted");
        expect(oraParseToKurus(chfAfterRes.rows[0]!.dr)).toBe(BigInt(3_480_000));
        expect(oraParseToKurus(chfAfterRes.rows[0]!.cr)).toBe(BigInt(3_480_000));

        // 2C) Dondurulmuş 1. gün raporu (byte-birebir + superseded) vs güncel 2. gün raporu ayrımı
        mockedSessionUser = actors.finance_manager;
        const frozenCsvReplay = await callExportReport(day1ReportId, "csv");
        const frozenXlsxReplay = await callExportReport(day1ReportId, "xlsx");
        const frozenHtmlReplay = await callExportReport(day1ReportId, "html");
        expect(frozenCsvReplay.headers.get("X-Snapshot-Source")).toBe("frozen");
        expect(frozenCsvReplay.headers.get("X-Report-Freshness")).toBe("superseded");
        expect(sha256HexBuf(frozenCsvReplay.body)).toBe(day1CsvSha);
        expect(sha256HexBuf(frozenXlsxReplay.body)).toBe(day1XlsxSha);
        expect(sha256HexBuf(frozenHtmlReplay.body)).toBe(day1HtmlSha);

        const day2Pack = await reportsMod.generateBoardPackage(
          pool,
          "2026-11-29",
          actors.finance_manager.id,
        );
        expect(day2Pack.id).not.toBe(day1ReportId);
        const day2Csv = await callExportReport(day2Pack.id, "csv");
        expect(day2Csv.status).toBe(200);
        expect(day2Csv.headers.get("X-Snapshot-Source")).toBe("frozen");
        expect(day2Csv.headers.get("X-Report-Freshness")).toBe("current");
        expect(sha256HexBuf(day2Csv.body)).not.toBe(day1CsvSha);

        expect(
          replayedOpeningBalance,
          `CONFIRMED_DEFECT (src/lib/importers/v2/mapper.ts:851 writeBankAccount): Day 2 replay overwrote FIN-03 opening_balance=15000.00 back to NULL while leaving opening_journal_entry_id=${replayedOpeningJeId} posted in GL`,
        ).toBe("15000.00");
        expect(replayedOpeningJeId).toBeTruthy();

        // 2D) Pozitif & Negatif Koruma Kontrolü (F85-DEF-01 / Flag, Never Mutate):
        //     - Pozitif: FIN-03 ile birebir aynı non-null açılış bakiyesi (`15000.00`) 0 incelemeyle idempotent geçer.
        //     - Negatif: Çelişen non-null `06_BANKA_HESAPLARI.acilis_bakiyesi` (`27500.00`) gönderildiğinde
        //       `mapping_reviews` içinde `cross_source_opening_balance_conflict` açılır ve FIN-03 onaylı
        //       `opening_balance` (`15000.00`) ile `opening_journal_entry_id` ASLA değişmez.
        const nullOpenBaseRow = baseRows["06_BANKA_HESAPLARI"].find(
          (r) => r.external_id === "PR-BNK-TRY-NULL-OPEN",
        )!;
        const matchingOpeningBuf = await buildBankOpeningAuthorityV2Buffer([
          {
            ...nullOpenBaseRow,
            acilis_bakiyesi: 15000,
          },
        ]);
        const cPrevMatch = await pool.connect();
        let matchSha = "";
        try {
          const prevMatch = await importerMod.previewImport(
            cPrevMatch,
            matchingOpeningBuf,
            "f85-day2-opening-match.xlsx",
            actors.finance_manager.id,
            { role: "finance_manager" },
          );
          expect(prevMatch.ok).toBe(true);
          if (!prevMatch.ok) throw new Error(prevMatch.rejection.message);
          expect(prevMatch.report.counters.review).toBe(0);
          expect(prevMatch.report.counters.reviewsToOpen).toBe(0);
          matchSha = prevMatch.report.sha256;
        } finally {
          cPrevMatch.release();
        }
        const matchConfirm = await importerMod.confirmImport(
          pool,
          matchingOpeningBuf,
          "f85-day2-opening-match.xlsx",
          actors.finance_manager.id,
          matchSha,
          { role: "finance_manager" },
        );
        expect(matchConfirm.ok).toBe(true);
        if (!matchConfirm.ok) throw new Error(matchConfirm.rejection.message);
        expect(matchConfirm.outcome.result.reviewsOpened).toBe(0);

        const conflictingOpeningBuf = await buildBankOpeningAuthorityV2Buffer([
          {
            ...nullOpenBaseRow,
            hesap_adi: "F8.5 Çelişkili Hesap Adı Ezilmemeli",
            acilis_bakiyesi: 27500,
            aktif: "HAYIR",
          },
        ]);
        const cPrevConf = await pool.connect();
        let conflictSha = "";
        let conflictPrevReport!: Extract<
          Awaited<ReturnType<typeof importerMod.previewImport>>,
          { ok: true }
        >["report"];
        try {
          const prevConf = await importerMod.previewImport(
            cPrevConf,
            conflictingOpeningBuf,
            "f85-day2-opening-conflict.xlsx",
            actors.finance_manager.id,
            { role: "finance_manager" },
          );
          expect(prevConf.ok).toBe(true);
          if (!prevConf.ok) throw new Error(prevConf.rejection.message);
          expect(prevConf.report.counters.review).toBe(1);
          expect(prevConf.report.counters.reviewsToOpen).toBe(1);
          expect(prevConf.report.counters.create).toBe(0);
          expect(prevConf.report.counters.update).toBe(0);
          conflictSha = prevConf.report.sha256;
          conflictPrevReport = prevConf.report;
        } finally {
          cPrevConf.release();
        }

        const conflictConfirm = await importerMod.confirmImport(
          pool,
          conflictingOpeningBuf,
          "f85-day2-opening-conflict.xlsx",
          actors.finance_manager.id,
          conflictSha,
          { role: "finance_manager" },
        );
        expect(conflictConfirm.ok).toBe(true);
        if (!conflictConfirm.ok) throw new Error(conflictConfirm.rejection.message);
        expect(
          importerMod.verifyPreviewCommitParity(conflictPrevReport, conflictConfirm.outcome.result)
            .matches,
        ).toBe(true);
        expect(conflictConfirm.outcome.result.reviewsOpened).toBe(1);
        expect(conflictConfirm.outcome.result.rowsMapped).toBe(0);
        expect(conflictConfirm.outcome.result.rowsNeedsReview).toBe(1);
        expect(conflictConfirm.outcome.result.perTable.bank_accounts).toBeUndefined();

        const openConflictRevRes = await pool.query<{
          id: string;
          issue_type: string;
          severity: string;
          status: string;
          mapping_status: string;
        }>(
          `select mr.id::text as id,
                  mr.issue_type,
                  mr.severity,
                  mr.status,
                  ir.mapping_status
             from public.mapping_reviews mr
             join public.import_rows ir on ir.id = mr.import_row_id
            where mr.workbook_id = $1::uuid
              and mr.issue_type = 'cross_source_opening_balance_conflict'`,
          [conflictConfirm.outcome.workbookId],
        );
        expect(openConflictRevRes.rows).toHaveLength(1);
        expect(openConflictRevRes.rows[0]).toMatchObject({
          issue_type: "cross_source_opening_balance_conflict",
          severity: "high",
          status: "open",
          mapping_status: "needs_review",
        });
        openingConflictReviewId = openConflictRevRes.rows[0]!.id;

        const preservedAfterConflict = await pool.query<{
          name: string;
          is_active: boolean;
          opening_balance: string | null;
          opening_journal_entry_id: string | null;
        }>(
          `select name,
                  is_active,
                  opening_balance::numeric(18,2)::text as opening_balance,
                  opening_journal_entry_id::text as opening_journal_entry_id
             from public.cash_accounts
            where id = $1::uuid`,
          [nullOpenAccountId],
        );
        expect(preservedAfterConflict.rows[0]).toEqual({
          name: "İkincil Tahsilat TL (FIN-03 Açılış Eksik)",
          is_active: true,
          opening_balance: "15000.00",
          opening_journal_entry_id: replayedOpeningJeId,
        });

        const openingJeCheck = await pool.query<{
          status: string;
          credit_50099_try: string;
        }>(
          `select je.status,
                  coalesce(sum(jl.credit_try) filter (where ma.code = '500.99'), 0)::numeric(18,2)::text as credit_50099_try
             from public.management_journal_entries je
             join public.management_journal_lines jl on jl.entry_id = je.id
             join public.management_accounts ma on ma.id = jl.account_id
            where je.id = $1::uuid
            group by je.status`,
          [replayedOpeningJeId!],
        );
        expect(openingJeCheck.rows[0]!.status).toBe("posted");
        expect(oraParseToKurus(openingJeCheck.rows[0]!.credit_50099_try)).toBe(BigInt(1_500_000));

        const healthAfterConflict = await fourWayMod.loadFourWaySubledgerHealth(pool);
        expect(healthAfterConflict.alignedCount).toBe(4);
        expect(healthAfterConflict.divergentCount).toBe(0);
        expect(healthAfterConflict.pillars.find((p) => p.key === "bank_102")).toMatchObject({
          status: "aligned",
          deltaTry: 0,
        });
      });
    },
    DB_SUITE_TIMEOUT_MS,
  );

  it(
    "Aşama 3 · Veri Düzeltme ve Çatışma (G03, G05, G10): Kısmi ödeme/iptal, çoklu tahsis/ters, storno net 0n & Flag-Never-Mutate",
    async () => {
      let g05CustId = "";
      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();
        g05CustId = (
          await counterpartiesMod.createCounterparty(
            pool,
            { name: "F8.5 G05 Müşteri A.Ş.", partyType: "customer", taxNumber: "8500100101" },
            actors.finance_manager.id,
          )
        ).partyId;
        conflictSupplierId = (
          await counterpartiesMod.createCounterparty(
            pool,
            { name: "F8.5 Çelişki Tedarikçi Ltd.", partyType: "vendor", taxNumber: "8500200202" },
            actors.finance_manager.id,
          )
        ).partyId;
      });

      // 3A) Kısmi ödeme + geri alma / iptal (G03) & reference tablo RLS negatif kanıtı — gerçek `finance_operator` rolüyle
      await dbMod.runAsUser(actors.finance_operator, async () => {
        const pool = dbMod.getPool();
        await expect(
          counterpartiesMod.createCounterparty(
            pool,
            { name: "Yetkisiz Cari", partyType: "customer", taxNumber: "8500999999" },
            actors.finance_operator.id,
          ),
        ).rejects.toThrow();

        const createdPay = await radarMod.createPayment(
          pool,
          {
            name: "F8.5 G03 Bakım ve Lisans Ödemesi",
            recurrence_type: "monthly",
            due_day: 18,
            default_amount: 12000,
            currency: "TRY",
            status: "active",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          actors.finance_operator.id,
        );
        g03PaymentId = createdPay.paymentId;
        await radarMod.generateInstancesForMonth(pool, "2026-11-01", actors.finance_operator.id);
        await radarMod.generateInstancesForMonth(pool, "2026-12-01", actors.finance_operator.id);

        const instRows = await pool.query<{ id: string; month_s: string }>(
          `select id::text, to_char(instance_month, 'YYYY-MM-DD') as month_s
             from public.payment_instances
            where payment_id = $1::uuid
            order by instance_month asc`,
          [g03PaymentId],
        );
        g03PartialInstId = instRows.rows[0]!.id;
        g03CancelInstId = instRows.rows[1]!.id;

        const p1 = await paymentsMod.recordPaymentInstancePartial(
          pool,
          g03PartialInstId,
          4000,
          actors.finance_operator.id,
          { mode: "accumulate", cashAccountId: mainTryBankId, settledDateISO: "2026-11-29" },
        );
        expect(p1.status).toBe("partial");
        expect(oraParseToKurus(p1.paidAmount)).toBe(BigInt(400_000));

        const p2 = await paymentsMod.recordPaymentInstancePartial(
          pool,
          g03PartialInstId,
          3000,
          actors.finance_operator.id,
          { mode: "accumulate", cashAccountId: mainTryBankId, settledDateISO: "2026-11-29" },
        );
        expect(p2.status).toBe("partial");
        expect(oraParseToKurus(p2.paidAmount)).toBe(BigInt(700_000));

        await radarMod.markInstanceUnpaid(pool, g03PartialInstId, actors.finance_operator.id);
        const revertedInst = await pool.query<{ status: string; paid_amount: string | null }>(
          `select status, paid_amount::text from public.payment_instances where id = $1::uuid`,
          [g03PartialInstId],
        );
        expect(revertedInst.rows[0]!.status).toBe("unpaid");
        expect(revertedInst.rows[0]!.paid_amount).toBeNull();

        await radarMod.cancelInstance(
          pool,
          g03CancelInstId,
          "F8.5 sözleşme yenilemesi kapsamında iptal",
          actors.finance_operator.id,
        );
        const cancelledInst = await pool.query<{ status: string; cancel_reason: string | null }>(
          `select status, cancel_reason from public.payment_instances where id = $1::uuid`,
          [g03CancelInstId],
        );
        expect(cancelledInst.rows[0]!.status).toBe("cancelled");
        expect(cancelledInst.rows[0]!.cancel_reason).toContain("iptal");

        // 3B) Çoklu fatura banka tahsisi & ters tahsis (G05)
        g05Inv1Id = (
          await invoicesMod.createInvoice(
            pool,
            {
              direction: "sales",
              invoiceNo: "F85G05SLS001",
              partyId: g05CustId,
              issueDate: "2026-11-18",
              dueDate: "2026-11-25",
              currency: "TRY",
              lines: [{ description: "Makine Parça 1", quantity: 1, unitPrice: 20000, taxRate: 0 }],
            },
            actors.finance_operator.id,
          )
        ).invoiceId;
        g05Inv2Id = (
          await invoicesMod.createInvoice(
            pool,
            {
              direction: "sales",
              invoiceNo: "F85G05SLS002",
              partyId: g05CustId,
              issueDate: "2026-11-19",
              dueDate: "2026-11-29",
              currency: "TRY",
              lines: [{ description: "Makine Parça 2", quantity: 1, unitPrice: 10000, taxRate: 0 }],
            },
            actors.finance_operator.id,
          )
        ).invoiceId;
        await invoicesMod.changeInvoiceStatus(
          pool,
          { invoiceId: g05Inv1Id, status: "open" },
          actors.finance_operator.id,
        );
        await invoicesMod.changeInvoiceStatus(
          pool,
          { invoiceId: g05Inv2Id, status: "open" },
          actors.finance_operator.id,
        );

        const g05Csv = Buffer.from(
          [
            "Tarih;Valör;Açıklama;Karşı Taraf;Tutar;Para Birimi;Referans;Bakiye",
            "2026-11-29;2026-11-29;G05 Çoklu Fatura Tahsilatı;F8.5 G05 Müşteri A.Ş.;24000.00;TRY;BNK-F85-G05;161000.00",
          ].join("\n"),
          "utf8",
        );
        const g05Imp = await bankMod.importBankStatement(
          pool,
          g05Csv,
          "f85-g05-alloc.csv",
          mainTryBankId,
          actors.finance_operator.id,
        );
        expect(g05Imp.inserted).toBe(1);

        const g05BtRes = await pool.query<{ id: string }>(
          `select id::text from public.bank_transactions where reference_no = 'BNK-F85-G05'`,
        );
        g05BankTxId = g05BtRes.rows[0]!.id;

        const allocRes = await receivablesMod.allocateBankTransaction(
          pool,
          {
            transactionId: g05BankTxId,
            lines: [
              { invoiceId: g05Inv1Id, amount: 20000 },
              { invoiceId: g05Inv2Id, amount: 4000 },
            ],
          },
          actors.finance_operator.id,
        );
        expect(allocRes).toEqual({ allocated: 24000, lineCount: 2 });

        const afterAllocInv = await pool.query<{
          id: string;
          status: string;
          remaining: string;
        }>(
          `select id::text, status, (gross_amount - coalesce(allocated_amount, 0))::numeric(18,2)::text as remaining
             from public.invoices
            where id = any($1::uuid[])`,
          [[g05Inv1Id, g05Inv2Id]],
        );
        const invMapAfter = new Map(afterAllocInv.rows.map((r) => [r.id, r]));
        expect(invMapAfter.get(g05Inv1Id)!.status).toBe("paid");
        expect(oraParseToKurus(invMapAfter.get(g05Inv1Id)!.remaining)).toBe(BigInt(0));
        expect(invMapAfter.get(g05Inv2Id)!.status).toBe("partial");
        expect(oraParseToKurus(invMapAfter.get(g05Inv2Id)!.remaining)).toBe(BigInt(600_000));

        // Ters tahsis: her iki dağıtım geri alındığında açık alacak tam 30.000,00 TRY'ye döner
        const allocRows = await pool.query<{ id: string }>(
          `select id::text from public.invoice_allocations
            where source_table = 'bank_transactions' and source_id = $1::uuid and reversed_at is null`,
          [g05BankTxId],
        );
        expect(allocRows.rows).toHaveLength(2);
        for (const a of allocRows.rows) {
          await receivablesMod.reverseAllocation(
            pool,
            { allocationId: a.id, reason: "F8.5 G05 ters tahsis doğrulaması" },
            actors.finance_operator.id,
          );
        }

        const afterRevInv = await pool.query<{ sum_open: string }>(
          `select sum(gross_amount - coalesce(allocated_amount, 0))::numeric(18,2)::text as sum_open
             from public.invoices
            where id = any($1::uuid[])`,
          [[g05Inv1Id, g05Inv2Id]],
        );
        expect(oraParseToKurus(afterRevInv.rows[0]!.sum_open)).toBe(BigInt(3_000_000));

        // 3D) Kanallar arası çelişki -> Flag, Never Mutate (Paraşüt v4 vs V2 fatura)
        conflictInvoiceId = (
          await invoicesMod.createInvoice(
            pool,
            {
              direction: "purchase",
              invoiceNo: "F85ALIS2026099",
              partyId: conflictSupplierId,
              issueDate: "2026-11-20",
              dueDate: "2026-11-30",
              currency: "TRY",
              lines: [{ description: "Ham Çelik Alımı", quantity: 1, unitPrice: 15000, taxRate: 0.2 }],
            },
            actors.finance_operator.id,
          )
        ).invoiceId;
        await invoicesMod.changeInvoiceStatus(
          pool,
          { invoiceId: conflictInvoiceId, status: "open" },
          actors.finance_operator.id,
        );
        await pool.query(
          `update public.invoices set source_workbook_id = $2::uuid where id = $1::uuid`,
          [conflictInvoiceId, day1WorkbookId],
        );
      });

      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();

        // 3C) Yevmiye Storno (`reverseManagementEntry`, G10 net etki = 0n)
        const origJe = await ledgerMod.postManualManagementAdjustment(
          pool,
          {
            entryDate: "2026-11-29",
            description: "F8.5 G10 Storno Edilecek Genel Yönetim Gideri",
            currency: "TRY",
            status: "posted",
            idempotencyKey: "f85-g10-storno-orig",
            lines: [
              { accountCode: "770", debitNative: 5000, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 5000 },
            ],
          },
          actors.finance_manager.id,
        );
        const revJe = await ledgerMod.reverseManagementEntry(
          pool,
          origJe.entryId,
          "F8.5 G10 storno doğrulaması",
          actors.finance_manager.id,
          "2026-11-29",
        );
        expect(revJe.reversalEntryId).toMatch(/^[0-9a-f-]{36}$/i);

        const netCheck = await pool.query<{ account_code: string; net_try: string }>(
          `select ma.code as account_code,
                  sum(jl.debit_try - jl.credit_try)::numeric(18,2)::text as net_try
             from public.management_journal_lines jl
             join public.management_accounts ma on ma.id = jl.account_id
            where jl.entry_id in ($1::uuid, $2::uuid)
            group by ma.code`,
          [origJe.entryId, revJe.reversalEntryId],
        );
        expect(netCheck.rows).toHaveLength(2);
        for (const r of netCheck.rows) {
          expect(oraParseToKurus(r.net_try)).toBe(BigInt(0));
        }

        // 3D devam) integration_connections yalnız admin yetkisine aittir; admin senkronu V2 faturasını ezemez (Flag, Never Mutate)
        await expect(
          integrationEngMod.createConnection(
            pool,
            {
              integrationKind: "accounting",
              name: "Yetkisiz Bağlantı Denemesi",
              provider: "parasut",
              config: { companyId: "85100" },
            },
            actors.finance_manager.id,
          ),
        ).rejects.toThrow();
      });

      await dbMod.runAsUser(actors.admin, async () => {
        const pool = dbMod.getPool();
        const psConnId = await integrationEngMod.createConnection(
          pool,
          {
            integrationKind: "accounting",
            name: "F8.5 Paraşüt Çatışma Doğrulama",
            provider: "parasut",
            config: { companyId: "85100" },
          },
          actors.admin.id,
        );

        const httpMock = integrationTypesMod.mockHttpClient((req) => {
          if (req.url.endsWith("/oauth/token")) {
            return {
              ok: true,
              status: 200,
              headers: {},
              body: JSON.stringify({ access_token: "f85-mock-tok", expires_in: 3600 }),
            };
          }
          if (req.url.includes("/purchase_bills")) {
            return {
              ok: true,
              status: 200,
              headers: {},
              body: JSON.stringify({
                data: [
                  {
                    id: "ps-f85-bill-99",
                    type: "purchase_bills",
                    attributes: {
                      item_type: "bill",
                      invoice_no: "F85ALIS2026099",
                      issue_date: "2026-11-20",
                      due_date: "2026-12-18", // Çelişkili vade (orijinal: 2026-11-30)
                      currency: "TRL",
                      net_total: "16250.00",
                      total_vat: "3250.00",
                      gross_total: "19500.00", // Çelişkili tutar (orijinal: 18.000,00)
                      total_paid: "0.00",
                      remaining: "19500.00",
                      payment_status: "unpaid",
                      updated_at: "2026-11-29T10:00:00Z",
                    },
                    relationships: { supplier: { data: { id: "ps-f85-sup", type: "contacts" } } },
                  },
                ],
                included: [
                  {
                    id: "ps-f85-sup",
                    type: "contacts",
                    attributes: {
                      name: "F8.5 Çelişki Tedarikçi Ltd.",
                      tax_number: "8500200202",
                      account_type: "supplier",
                    },
                  },
                ],
                meta: { current_page: 1, total_pages: 1 },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
          };
        });

        const syncRes = await parasutMod.parasutConnector().sync(
          {
            connectionId: psConnId,
            config: { companyId: "85100" },
            credential: JSON.stringify({
              companyId: "85100",
              clientId: "f85-cid",
              clientSecret: "f85-csec",
              username: "f85@example.invalid",
              password: "f85-synthetic-login",
            }),
            http: httpMock,
            asOfISO: "2026-11-29",
          },
          pool,
          actors.admin.id,
        );
        expect(syncRes.ok).toBe(true);
        expect(syncRes.conflictCount).toBe(1);
        expect(syncRes.warnings?.some((w) => w.includes("Flag, Never Mutate"))).toBe(true);

        const reviewRes = await pool.query<{ issue_type: string; status: string }>(
          `select issue_type, status from public.mapping_reviews
            where issue_type = 'cross_source_invoice_conflict' and status = 'open'`,
        );
        expect(reviewRes.rows.length).toBeGreaterThanOrEqual(1);

        // Orijinal onaylı fatura ASLA sessizce ezilmemiş olmalı!
        const preservedInv = await pool.query<{ gross_amount: string; due_date: string }>(
          `select gross_amount::numeric(18,2)::text, to_char(due_date, 'YYYY-MM-DD') as due_date
             from public.invoices where id = $1::uuid`,
          [conflictInvoiceId],
        );
        expect(oraParseToKurus(preservedInv.rows[0]!.gross_amount)).toBe(BigInt(1_800_000));
        expect(preservedInv.rows[0]!.due_date).toBe("2026-11-30");
      });
    },
    DB_SUITE_TIMEOUT_MS,
  );

  async function verifyG07PeriodCloseChain(targetMonthId: string): Promise<void> {
    await dbMod.runAsUser(actors.finance_manager, async () => {
      const pool = dbMod.getPool();
      const readyNow = await periodLockMod.evaluatePeriodCloseReadiness(pool, targetMonthId);
      expect(readyNow.blockerCount).toBe(0);
      expect(readyNow.readyToLock).toBe(true);

      // 4C) SMMM Yasal Mizan Köprüsü: canlı yönetim defteriyle birebir uyumlu mizan ithal & mutabakat
      const ledgerTotals = await pool.query<{
        code: string;
        dr: string;
        cr: string;
      }>(
        `select ma.tdhp_root_code as code,
                sum(jl.debit_try)::numeric(18,2)::text as dr,
                sum(jl.credit_try)::numeric(18,2)::text as cr
           from public.management_journal_lines jl
           join public.management_accounts ma on ma.id = jl.account_id
           join public.management_journal_entries je on je.id = jl.entry_id
          where je.status in ('posted', 'reversed')
            and je.entry_date <= '2026-11-30'::date
          group by ma.tdhp_root_code
          order by ma.tdhp_root_code asc`,
      );
      const mizanCsv = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        ...ledgerTotals.rows.map((r) => {
          const dK = oraParseToKurus(r.dr);
          const cK = oraParseToKurus(r.cr);
          return `${r.code};TDHP ${r.code};${oraKurusToTryString(dK).replace(".", ",")};${oraKurusToTryString(cK).replace(".", ",")}`;
        }),
      ].join("\r\n");

      const smmmRes = await trialBridgeMod.importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11",
          sourceSoftware: "Luca",
          originalFilename: "f85-kasim-2026-mizan.csv",
          buffer: Buffer.from(mizanCsv, "utf8"),
        },
        actors.finance_manager.id,
      );
      expect(smmmRes.run.isSelfBalanced).toBe(true);
      expect(smmmRes.run.discrepancyGroupCount).toBe(0);
    });

    // 4D) 4-Göz Maker-Checker `reconciliation_signoffs`: hazırlayan `finance_manager`, imzalayan ayrı aktör `finance_approver`
    await dbMod.runAsUser(actors.viewer, async () => {
      await expect(
        signoffMod.signOffReconciliation(
          dbMod.getPool(),
          { periodMonth: "2026-11", scope: "bank_cash", status: "signed_clean", openExceptionCount: 0 },
          actors.viewer.id,
        ),
      ).rejects.toThrow();
    });

    let cleanBankSignId = "";
    await dbMod.runAsUser(actors.finance_approver, async () => {
      const pool = dbMod.getPool();
      cleanBankSignId = await signoffMod.signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "bank_cash",
          status: "signed_clean",
          openExceptionCount: 0,
          notes: "F8.5 maker-checker bank_cash temiz imzası",
        },
        actors.finance_approver.id,
        { actorRole: "finance_approver" },
      );
      expect(cleanBankSignId).toMatch(/^[0-9a-f-]{36}$/i);
    });

    await dbMod.runAsUser(actors.finance_manager, async () => {
      const pool = dbMod.getPool();
      const tbSignId = await signoffMod.signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "trial_balance",
          status: "signed_clean",
          openExceptionCount: 0,
          notes: "F8.5 SMMM mizan 0 fark ile imzalandı",
        },
        actors.finance_manager.id,
        { actorRole: "finance_manager" },
      );
      expect(tbSignId).toMatch(/^[0-9a-f-]{36}$/i);

      // Append-only kanıt koruması: reconciliation_signoffs UPDATE / DELETE reddedilir
      await expect(
        pool.query(`update public.reconciliation_signoffs set notes = 'tahrif' where id = $1::uuid`, [
          cleanBankSignId,
        ]),
      ).rejects.toThrow();
      await expect(
        pool.query(`delete from public.reconciliation_signoffs where id = $1::uuid`, [
          cleanBankSignId,
        ]),
      ).rejects.toThrow();

      // 4E) Dönem Kilidi (`cashflow_months` & `accounting_periods`)
      const lockOut = await periodLockMod.lockCashflowPeriod(
        pool,
        { monthId: targetMonthId, notes: "F8.5 Kasım 2026 kesin kapanış" },
        { id: actors.finance_manager.id, role: "finance_manager" },
      );
      expect(lockOut.ym).toBe("2026-11");

      const lockState = await pool.query<{ cm_status: string; ap_status: string }>(
        `select
           (select status from public.cashflow_months where month_start = '2026-11-01'::date) as cm_status,
           (select status from public.accounting_periods where period_month = '2026-11-01'::date) as ap_status`,
      );
      expect(lockState.rows[0]!.cm_status).toBe("locked");
      expect(lockState.rows[0]!.ap_status).toBe("locked");

      const lockedBalancesBefore = await pool.query<{
        je_dr: string;
        je_cr: string;
        inv_sum: string;
        pi_paid: string;
      }>(
        `select
           coalesce((select sum(jl.debit_try) from public.management_journal_lines jl join public.management_journal_entries je on je.id = jl.entry_id where je.entry_date >= '2026-11-01' and je.entry_date < '2026-12-01'), 0)::numeric(18,2)::text as je_dr,
           coalesce((select sum(jl.credit_try) from public.management_journal_lines jl join public.management_journal_entries je on je.id = jl.entry_id where je.entry_date >= '2026-11-01' and je.entry_date < '2026-12-01'), 0)::numeric(18,2)::text as je_cr,
           coalesce((select sum(gross_amount) from public.invoices where issue_date >= '2026-11-01' and issue_date < '2026-12-01' and status <> 'cancelled'), 0)::numeric(18,2)::text as inv_sum,
           coalesce((select sum(coalesce(paid_amount, 0)) from public.payment_instances where instance_month = '2026-11-01'), 0)::numeric(18,2)::text as pi_paid`,
      );

      // 4F) Kilitli döneme geriye dönük fatura, ödeme, yevmiye ve ham SQL yazımlarının fail-closed reddi
      await expect(
        invoicesMod.createInvoice(
          pool,
          {
            direction: "purchase",
            invoiceNo: "F85LOCKED202611",
            partyId: conflictSupplierId,
            issueDate: "2026-11-15",
            dueDate: "2026-11-25",
            currency: "TRY",
            lines: [{ description: "Yasaklı Geriye Dönük Fatura", quantity: 1, unitPrice: 1000, taxRate: 0 }],
          },
          actors.finance_manager.id,
        ),
      ).rejects.toThrow();

      await expect(
        paymentsMod.recordPaymentInstancePartial(
          pool,
          g03PartialInstId,
          1000,
          actors.finance_manager.id,
          { mode: "accumulate", cashAccountId: mainTryBankId, settledDateISO: "2026-11-15" },
        ),
      ).rejects.toThrow();

      await expect(
        ledgerMod.postManualManagementAdjustment(
          pool,
          {
            entryDate: "2026-11-15",
            description: "Yasaklı Geriye Dönük Yevmiye",
            currency: "TRY",
            status: "posted",
            idempotencyKey: "f85-locked-period-je-reject",
            lines: [
              { accountCode: "770", debitNative: 500, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 500 },
            ],
          },
          actors.finance_manager.id,
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `insert into public.management_journal_entries (entry_date, source_type, idempotency_key, description, status)
           values ('2026-11-15'::date, 'manual_adjustment', 'f85-direct-sql-locked', 'Ham SQL dönem kilidi denemesi', 'posted')`,
        ),
      ).rejects.toThrow();

      const lockedBalancesAfter = await pool.query<{
        je_dr: string;
        je_cr: string;
        inv_sum: string;
        pi_paid: string;
      }>(
        `select
           coalesce((select sum(jl.debit_try) from public.management_journal_lines jl join public.management_journal_entries je on je.id = jl.entry_id where je.entry_date >= '2026-11-01' and je.entry_date < '2026-12-01'), 0)::numeric(18,2)::text as je_dr,
           coalesce((select sum(jl.credit_try) from public.management_journal_lines jl join public.management_journal_entries je on je.id = jl.entry_id where je.entry_date >= '2026-11-01' and je.entry_date < '2026-12-01'), 0)::numeric(18,2)::text as je_cr,
           coalesce((select sum(gross_amount) from public.invoices where issue_date >= '2026-11-01' and issue_date < '2026-12-01' and status <> 'cancelled'), 0)::numeric(18,2)::text as inv_sum,
           coalesce((select sum(coalesce(paid_amount, 0)) from public.payment_instances where instance_month = '2026-11-01'), 0)::numeric(18,2)::text as pi_paid`,
      );
      expect(lockedBalancesAfter.rows[0]).toEqual(lockedBalancesBefore.rows[0]);
    });
  }

  it(
    "Aşama 4 · Dönem Kapanışı ve Geriye Dönük Yazma Reddi (G07): SMMM mizan + 4-göz maker-checker + dönem kilidi fail-closed",
    async () => {
      // 4A) Açık mapping_reviews engelleyicisi varken kilit reddedilmeli; operatör rolü FORBIDDEN almalı
      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();
        const novRow = await pool.query<{ id: string }>(
          `select id::text from public.cashflow_months where month_start = '2026-11-01' limit 1`,
        );
        novMonthId = novRow.rows[0]!.id;

        const blockedReadiness = await periodLockMod.evaluatePeriodCloseReadiness(pool, novMonthId);
        expect(blockedReadiness.readyToLock).toBe(false);
        expect(blockedReadiness.blockerCount).toBeGreaterThanOrEqual(1);

        await expect(
          periodLockMod.lockCashflowPeriod(
            pool,
            { monthId: novMonthId },
            { id: actors.finance_manager.id, role: "finance_manager" },
          ),
        ).rejects.toMatchObject({ code: "VALIDATION" });
      });

      await dbMod.runAsUser(actors.finance_operator, async () => {
        const pool = dbMod.getPool();
        await expect(
          periodLockMod.lockCashflowPeriod(
            pool,
            { monthId: novMonthId },
            { id: actors.finance_operator.id, role: "finance_operator" },
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      });

      // 4B) Kapanış ön-kontrollerini temizle:
      //     Önce Aşama 2D'de açılan `cross_source_opening_balance_conflict` incelemesini yetkisiz rol reddi +
      //     yetkili operatör akışıyla (`bulkUpdateReviewStatusAction` -> `resolved`) çözümle, kalan açık
      //     incelemeleri yetkili yönetici akışıyla kapat; ardından eksik tutarlı Kasım örneği & banka eşleştirme durumunu tamamla.
      expect(openingConflictReviewId).toMatch(/^[0-9a-f-]{36}$/i);

      await dbMod.runAsUser(actors.viewer, async () => {
        mockedSessionUser = actors.viewer;
        try {
          const deniedRes = await reviewsActionsMod.bulkUpdateReviewStatusAction({
            ids: [openingConflictReviewId],
            status: "resolved",
          });
          expect(deniedRes.ok).toBe(false);
        } finally {
          mockedSessionUser = undefined;
        }
      });

      await dbMod.runAsUser(actors.finance_operator, async () => {
        const pool = dbMod.getPool();
        const stillOpen = await pool.query<{ status: string }>(
          `select status from public.mapping_reviews where id = $1::uuid`,
          [openingConflictReviewId],
        );
        expect(stillOpen.rows[0]!.status).toBe("open");

        mockedSessionUser = actors.finance_operator;
        try {
          const opResolve = await reviewsActionsMod.bulkUpdateReviewStatusAction({
            ids: [openingConflictReviewId],
            status: "resolved",
          });
          expect(opResolve).toEqual({
            ok: true,
            updatedCount: 1,
            updatedIds: [openingConflictReviewId],
            status: "resolved",
          });
        } finally {
          mockedSessionUser = undefined;
        }

        const resolvedCheck = await pool.query<{ status: string; reviewed_by: string | null }>(
          `select status, reviewed_by::text as reviewed_by
             from public.mapping_reviews
            where id = $1::uuid`,
          [openingConflictReviewId],
        );
        expect(resolvedCheck.rows[0]).toEqual({
          status: "resolved",
          reviewed_by: actors.finance_operator.id,
        });

        const revAudit = await pool.query<{ action: string; actor: string | null }>(
          `select action, actor::text as actor
             from public.audit_logs
            where entity_table = 'mapping_reviews'
              and entity_id = $1::uuid
            order by created_at desc
            limit 1`,
          [openingConflictReviewId],
        );
        expect(revAudit.rows[0]).toEqual({
          action: "review_status_change",
          actor: actors.finance_operator.id,
        });
      });

      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();

        const remainingOpen = await pool.query<{ id: string }>(
          `select id::text as id from public.mapping_reviews where status = 'open' order by created_at asc`,
        );
        if (remainingOpen.rows.length > 0) {
          mockedSessionUser = actors.finance_manager;
          try {
            const mgrResolve = await reviewsActionsMod.bulkUpdateReviewStatusAction({
              ids: remainingOpen.rows.map((r) => r.id),
              status: "resolved",
            });
            expect(mgrResolve.ok).toBe(true);
            if (mgrResolve.ok) {
              expect(mgrResolve.updatedCount).toBe(remainingOpen.rows.length);
            }
          } finally {
            mockedSessionUser = undefined;
          }
        }
        const openAfterResolve = await pool.query<{ n: number }>(
          `select count(*)::int as n from public.mapping_reviews where status in ('open', 'rejected')`,
        );
        expect(openAfterResolve.rows[0]!.n).toBe(0);

        await pool.query(
          `update public.invoices
              set status = 'cancelled',
                  cancelled_at = now(),
                  cancel_reason = 'F8.5 dönem kapanışı öncesi taslak temizliği'
            where issue_date >= '2026-11-01'::date
              and issue_date < '2026-12-01'::date
              and status = 'draft'`,
        );

        await pool.query(
          `update public.payment_instances
              set status = 'cancelled',
                  cancelled_at = now(),
                  cancel_reason = 'F8.5 dönem kapanışı öncesi bilinmeyen kalem temizliği'
            where instance_month = '2026-11-01'::date
              and status not in ('cancelled', 'paid')
              and (amount is null or amount_status = 'missing')`,
        );

        // 3. gün ters tahsis provası sonrası açıkta kalan G05 banka tahsilatını kapanış öncesi doğru faturalara yeniden bağla
        await receivablesMod.allocateBankTransaction(
          pool,
          {
            transactionId: g05BankTxId,
            lines: [
              { invoiceId: g05Inv1Id, amount: 20000 },
              { invoiceId: g05Inv2Id, amount: 4000 },
            ],
          },
          actors.finance_manager.id,
        );

        await ledgerMod.rebuildOrSyncManagementLedger(pool, actors.finance_manager.id);
        const healthClean = await fourWayMod.loadFourWaySubledgerHealth(pool);
        expect(
          healthClean.alignedCount,
          `stage4=${JSON.stringify(healthClean.pillars.map((p) => ({ key: p.key, sub: p.subledgerTry, gl: p.glLedgerTry, delta: p.deltaTry, status: p.status })))}`,
        ).toBe(4);
        expect(healthClean.divergentCount).toBe(0);
      });

      await verifyG07PeriodCloseChain(novMonthId);
    },
    DB_SUITE_TIMEOUT_MS,
  );

  it(
    "Aşama 5 · İşçi Kesintisi ve Yeniden Başlatma (G11): Bayat running lease reaper kurtarması + tek iş sonucu / 0 mükerrer mutasyon",
    async () => {
      let jobId = "";
      const dedupeKey = "f85-g11-worker-recovery-report";

      // Yetkili yönetici işi kuyruğa alır; aynı dedupeKey ile 2. enqueue yeni iş açmaz
      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();
        const enq1 = await jobsQueueMod.enqueueJob(
          pool,
          {
            jobType: "report_generation",
            priority: 10,
            maxAttempts: 4,
            dedupeKey,
            payload: { scope: "board_pack", todayISO: "2026-11-29" },
          },
          actors.finance_manager.id,
        );
        expect(enq1.created).toBe(true);
        jobId = enq1.job.id;

        const enqDup = await jobsQueueMod.enqueueJob(
          pool,
          {
            jobType: "report_generation",
            priority: 10,
            maxAttempts: 4,
            dedupeKey,
            payload: { scope: "board_pack", todayISO: "2026-11-29" },
          },
          actors.finance_manager.id,
        );
        expect(enqDup.created).toBe(false);
        expect(enqDup.job.id).toBe(jobId);
      });

      const reportCountBefore = await ownerPool.query<{ n: number }>(
        `select count(*)::int as n from public.reports`,
      );

      await dbMod.runAsSystem(systemActorId, async () => {
        const appPool = dbMod.getPool();

        // İşçi 1 işi devralır ve raporlamadan hemen sonra çöker (started_at & heartbeat_at 45 dk eskir)
        const worker1Claim = await jobsQueueMod.claimNextJob(
          appPool,
          ["report_generation"],
          systemActorId,
        );
        expect(worker1Claim?.id).toBe(jobId);
        expect(worker1Claim?.attempts).toBe(1);

        await ownerPool.query(
          `update public.background_jobs
              set started_at = now() - interval '45 minutes',
                  heartbeat_at = now() - interval '45 minutes'
            where id = $1::uuid`,
          [jobId],
        );

        // Reaper bayat lease'i yakalar ve işi tekrar 'queued' durumuna döndürür
        const reapedCount = await jobsQueueMod.reapStaleRunningJobs(appPool, 30, systemActorId);
        expect(reapedCount).toBe(1);

        const afterReap = await jobsQueueMod.loadJobWithResult(appPool, jobId);
        expect(afterReap?.status).toBe("queued");

        // İşçi 2 kurtarılan işi devralır ve başarıyla tamamlar (tek rapor çıktısı)
        const worker2Claim = await jobsQueueMod.claimNextJob(
          appPool,
          ["report_generation"],
          systemActorId,
        );
        expect(worker2Claim?.id).toBe(jobId);
        expect(worker2Claim?.attempts).toBe(2);

        const generated = await reportsMod.generateBoardPackage(
          appPool,
          "2026-11-29",
          actors.finance_manager.id,
        );
        const completedOk = await jobsQueueMod.completeJob(
          appPool,
          jobId,
          systemActorId,
          { task: "report.generate", reportId: generated.id },
        );
        expect(completedOk).toBe(true);
        const completed = await jobsQueueMod.loadJobWithResult(appPool, jobId);
        expect(completed?.status).toBe("succeeded");
        expect(completed?.attempts).toBe(2);
      });

      const reportCountAfter = await ownerPool.query<{ n: number }>(
        `select count(*)::int as n from public.reports`,
      );
      // Yalnız tek yeni iş sonucu oluşmuş olmalı (G11: 0 mükerrer domain mutasyonu)
      expect(reportCountAfter.rows[0]!.n - reportCountBefore.rows[0]!.n).toBe(1);
    },
    DB_SUITE_TIMEOUT_MS,
  );

  it(
    "Aşama 4b · Dönem Kapanışı Mekanizması (G07 · FIN-03 açılış bakiyesi restorasyonu sonrası izole doğrulama)",
    async () => {
      // QA v2 notu: F85-DEF-01 düzeltmesi (bd184af) sonrası `opening_balance` zaten korunur (0 satır geri yüklenir);
      // Aşama 4 tarafından kilitlenen `2026-11` dönemi için çift kilit reddi (`CONFLICT`) + yetkisiz açma reddi (`FORBIDDEN`) +
      // yetkili yeniden açma (`reopenCashflowPeriod` -> `reviewed`) + tam G07 tekrar kapanış zinciri doğrulanır.
      const restoreRes = await ownerPool.query(
        `update public.cash_accounts
            set opening_balance = 15000.00
          where id = $1::uuid
            and opening_balance is null`,
        [nullOpenAccountId],
      );
      expect(restoreRes.rowCount).toBe(0);

      let targetMonthId = novMonthId;
      await dbMod.runAsUser(actors.finance_operator, async () => {
        const opPool = dbMod.getPool();
        await expect(
          periodLockMod.reopenCashflowPeriod(
            opPool,
            {
              monthId: targetMonthId,
              reason: "Yetkisiz operatör dönem yeniden açma denemesi",
            },
            { id: actors.finance_operator.id, role: "finance_operator" },
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      });

      await dbMod.runAsUser(actors.finance_manager, async () => {
        const pool = dbMod.getPool();
        if (!targetMonthId) {
          const novRow = await pool.query<{ id: string }>(
            `select id::text from public.cashflow_months where month_start = '2026-11-01' limit 1`,
          );
          targetMonthId = novRow.rows[0]!.id;
        }

        const lockState = await pool.query<{ status: string }>(
          `select status from public.cashflow_months where id = $1::uuid`,
          [targetMonthId],
        );
        expect(lockState.rows[0]!.status).toBe("locked");

        await expect(
          periodLockMod.lockCashflowPeriod(
            pool,
            { monthId: targetMonthId },
            { id: actors.finance_manager.id, role: "finance_manager" },
          ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        await expect(
          periodLockMod.reopenCashflowPeriod(
            pool,
            { monthId: targetMonthId, reason: "kısa" },
            { id: actors.finance_manager.id, role: "finance_manager" },
          ),
        ).rejects.toThrow(/10 karakterlik gerekçe/i);

        const reopened = await periodLockMod.reopenCashflowPeriod(
          pool,
          {
            monthId: targetMonthId,
            reason: "F8.5 G07 dönem yeniden açma ve tekrar kapanış doğrulaması",
          },
          { id: actors.finance_manager.id, role: "finance_manager" },
        );
        expect(reopened.ym).toBe("2026-11");

        const reopenedState = await pool.query<{ cm_status: string; ap_status: string }>(
          `select
             (select status from public.cashflow_months where id = $1::uuid) as cm_status,
             (select status from public.accounting_periods where period_month = '2026-11-01'::date) as ap_status`,
          [targetMonthId],
        );
        expect(reopenedState.rows[0]).toEqual({ cm_status: "reviewed", ap_status: "reviewed" });

        await ledgerMod.rebuildOrSyncManagementLedger(pool, actors.finance_manager.id);
        const healthRestored = await fourWayMod.loadFourWaySubledgerHealth(pool);
        expect(
          healthRestored.alignedCount,
          `stage4b=${JSON.stringify(healthRestored.pillars.map((p) => ({ key: p.key, sub: p.subledgerTry, gl: p.glLedgerTry, delta: p.deltaTry, status: p.status })))}`,
        ).toBe(4);
        expect(healthRestored.divergentCount).toBe(0);
      });

      await verifyG07PeriodCloseChain(targetMonthId);
    },
    DB_SUITE_TIMEOUT_MS,
  );

  it(
    "Aşama 6 · Eski Veri Yükseltmesi ve Geri Alma Provası (G12): 0001..0114 -> CAS + pg_dump -> 0126 yükseltme -> pg_restore",
    async () => {
      const legacyVaultDir = path.join(tempRunDir, "legacy-doc-vault");
      const restoreVaultDir = path.join(tempRunDir, "restored-doc-vault");
      const dumpPath = path.join(tempRunDir, "f85-pre-upgrade-0114.dump");
      mkdirSync(legacyVaultDir, { recursive: true });

      const validation = validateFileSet();
      expect(validation.ok).toBe(true);
      const preUpgradeFiles = validation.files.filter((f) => f.version <= "0114");
      expect(preUpgradeFiles).toHaveLength(114);

      const upgradeOwnerUrl = swapDbInUrl(ownerSuiteUrl, UPGRADE_DB);
      const restoreOwnerUrl = swapDbInUrl(ownerSuiteUrl, RESTORE_DB);

      dropDisposableLocalDb(UPGRADE_DB);
      createDisposableLocalDb(UPGRADE_DB);
      psqlLocalFile(UPGRADE_DB, BOOTSTRAP_SQL);

      const upgPool = new Pool({ connectionString: upgradeOwnerUrl, max: 2 });
      const prevStorageDir = process.env.MAS_DOCUMENT_STORAGE_DIR;
      let expectedPreUpgradeSnapshot!: Awaited<ReturnType<typeof captureLegacyOracleSnapshot>>;
      let docVaultArchive!: ReturnType<typeof archiveDocumentVault>;

      try {
        // 6A) 0001..0114 şemasını sırayla uygula ve schema_migrations defterini 0114'e kadar doldur
        const client = await upgPool.connect();
        try {
          const bootstrappedBeforeLedger: typeof preUpgradeFiles = [];
          for (const f of preUpgradeFiles) {
            await client.query("begin");
            await client.query(f.content);
            if (f.version < "0020") {
              bootstrappedBeforeLedger.push(f);
            } else {
              if (f.version === "0020") {
                for (const b of bootstrappedBeforeLedger) {
                  await client.query(
                    `insert into public.schema_migrations(version, name, checksum, applied_by)
                     values ($1, $2, $3, 'f85-legacy-seed')`,
                    [b.version, b.name, checksumContent(b.content)],
                  );
                }
              }
              await client.query(
                `insert into public.schema_migrations(version, name, checksum, applied_by)
                 values ($1, $2, $3, 'f85-legacy-seed')`,
                [f.version, f.name, checksumContent(f.content)],
              );
            }
            await client.query("commit");
          }
        } finally {
          client.release();
        }

        // 6B) 0115 öncesi finansal kayıtlar + CAS doküman dosyası tohumla
        const legacyUserRes = await upgPool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ('f85_legacy_mgr', 'f85-legacy-hash', 'Eski Kurulum Yöneticisi', 'finance_manager', true, false)
           returning id::text as id`,
        );
        const legacyUserId = legacyUserRes.rows[0]!.id;

        const partyId = (
          await upgPool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('F8.5 Eski Dönem Müşteri A.Ş.', 'f8.5 eski donem musteri a.s.', 'customer')
             returning id::text as id`,
          )
        ).rows[0]!.id;

        const cashId = (
          await upgPool.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date)
             values ('F8.5 Eski Vadesiz TRY', 'bank_account', 'TRY', 275432.15, '2026-10-01')
             returning id::text as id`,
          )
        ).rows[0]!.id;

        await upgPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, account_number)
           values ($1::uuid, 'Ziraat Bankası', 'LEG-0114')`,
          [cashId],
        );

        await upgPool.query(
          `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
           values ('sales', 'F85LEG20260001', $1::uuid, '2026-10-12', '2026-11-12', 'TRY', 50000.00, 10000.00, 60000.00, 'open')`,
          [partyId],
        );

        const payId = (
          await upgPool.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, status)
             values ('F8.5 Eski Kira Sözleşmesi', 'monthly', 5, 18500.50, 'TRY', 'active')
             returning id::text as id`,
          )
        ).rows[0]!.id;

        await upgPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, amount_status)
           values ($1::uuid, '2026-10-01', '2026-10-05', 18500.50, 'TRY', 'unpaid', 'known')`,
          [payId],
        );

        await upgPool.query(
          `insert into public.checks (maturity_date, serial_no, payer_party_id, account_id, amount, direction, status, currency)
           values ('2026-12-15', 'LEG-CHK-0114', $1::uuid, $2::uuid, 42000.25, 'inflow', 'planned', 'TRY')`,
          [partyId, cashId],
        );

        await upgPool.query(
          `insert into public.loans (name, lender_party_id, principal, term_months, first_payment_date, simple_interest_rate, status, currency)
           values ('F8.5 Eski Yatırım Kredisi', $1::uuid, 300000.00, 12, '2026-10-01', 42.0, 'active', 'TRY')`,
          [partyId],
        );

        await upgPool.query(
          `insert into public.bank_transactions (bank_account_id, txn_date, value_date, amount, currency, description, reference_no, status, dedupe_hash)
           values ($1::uuid, '2026-10-20', '2026-10-20', 12500.75, 'TRY', 'Eski dönem tahsilat', 'LEG-BNK-0114', 'unmatched', $2)`,
          [cashId, sha256HexBuf("f85-legacy-0114-bnk-1")],
        );

        const acc102 = (
          await upgPool.query<{ id: string }>(
            `select id::text from public.management_accounts where code = '102' limit 1`,
          )
        ).rows[0]!.id;
        const acc50099 = (
          await upgPool.query<{ id: string }>(
            `select id::text from public.management_accounts where code = '500.99' limit 1`,
          )
        ).rows[0]!.id;

        const jeTx = await upgPool.connect();
        try {
          await jeTx.query("begin");
          const jeId = (
            await jeTx.query<{ id: string }>(
              `insert into public.management_journal_entries (entry_date, source_type, idempotency_key, description, status)
               values ('2026-10-01', 'manual_adjustment', 'f85-legacy-0114-je', '0114 açılış kaydı', 'posted')
               returning id::text as id`,
            )
          ).rows[0]!.id;
          await jeTx.query(
            `insert into public.management_journal_lines
               (entry_id, line_no, account_id, native_currency, debit_native, credit_native, fx_rate, debit_try, credit_try)
             values
               ($1::uuid, 1, $2::uuid, 'TRY', 275432.15, 0, 1, 275432.15, 0),
               ($1::uuid, 2, $3::uuid, 'TRY', 0, 275432.15, 1, 0, 275432.15)`,
            [jeId, acc102, acc50099],
          );
          await jeTx.query("commit");
        } catch (err) {
          await jeTx.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          jeTx.release();
        }

        // Gerçek CAS doküman dosyasını legacyVaultDir içine yaz ve documents + attachments kaydet
        process.env.MAS_DOCUMENT_STORAGE_DIR = legacyVaultDir;
        const casPayload = Buffer.from(
          "%PDF-1.7\nMAS F8.5 LEGACY 0114 CAS DEKONT KANITI 275432.15 TRY\n%%EOF\n",
          "utf8",
        );
        const storedCas = docStorageMod.storeFile(casPayload, "pdf");
        const casCheck = docStorageMod.verifyStored(
          storedCas.storagePath,
          storedCas.sha256,
          storedCas.byteSize,
        );
        expect(casCheck.present).toBe(true);
        expect(casCheck.sizeMatches).toBe(true);
        expect(casCheck.hashMatches).toBe(true);

        const docId = (
          await upgPool.query<{ id: string }>(
            `insert into public.documents (title, doc_type, created_by)
             values ('F8.5 0114 CAS Banka Dekontu', 'bank_statement', $1::uuid)
             returning id::text as id`,
            [legacyUserId],
          )
        ).rows[0]!.id;
        await upgPool.query(
          `insert into public.attachments
             (document_id, version_no, original_filename, storage_path, file_sha256, byte_size, mime_type, uploaded_by)
           values ($1::uuid, 1, 'legacy-dekont-0114.pdf', $2, $3, $4, 'application/pdf', $5::uuid)`,
          [docId, storedCas.storagePath, storedCas.sha256, storedCas.byteSize, legacyUserId],
        );

        expectedPreUpgradeSnapshot = await captureLegacyOracleSnapshot(upgradeOwnerUrl);
        expect(expectedPreUpgradeSnapshot.migrationCount).toBe(114);
        expect(expectedPreUpgradeSnapshot.latestVersion).toBe("0114");
        expect(expectedPreUpgradeSnapshot.kurus.openingTry).toBe(BigInt(27_543_215));
        expect(expectedPreUpgradeSnapshot.kurus.jeDebitTry).toBe(
          expectedPreUpgradeSnapshot.kurus.jeCreditTry,
        );

        // 6C) Pre-upgrade `pg_dump -Fc` + CAS doküman arşivi oluştur
        dumpDatabaseToFileLocal(upgradeOwnerUrl, dumpPath);
        docVaultArchive = archiveDocumentVault(legacyVaultDir, dumpPath);
        expect(docVaultArchive.fileCount).toBeGreaterThanOrEqual(1);

        // 6D) Veri taşıyan 0114 veritabanını scripts/db/migrate.ts ile 0126'ya yükselt!
        execFileSync(process.execPath, [TSX_CLI, MIGRATE_SCRIPT], {
          cwd: ROOT,
          env: {
            ...process.env,
            DATABASE_URL: upgradeOwnerUrl,
            MIGRATION_DATABASE_URL: upgradeOwnerUrl,
            MAS_PG_PORT: parsedClusterPort,
            MAS_BACKUP_OUT_DIR: backupOutDir,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });

        const postUpgradeSnapshot = await captureLegacyOracleSnapshot(upgradeOwnerUrl);
        expect(postUpgradeSnapshot.migrationCount).toBe(126);
        expect(postUpgradeSnapshot.latestVersion).toBe("0126");
        expect(postUpgradeSnapshot.counts).toEqual(expectedPreUpgradeSnapshot.counts);
        expect(postUpgradeSnapshot.kurus).toEqual(expectedPreUpgradeSnapshot.kurus);
        expect(postUpgradeSnapshot.uuids).toEqual(expectedPreUpgradeSnapshot.uuids);

        const parityPost = await schemaParityMod.checkSchemaParity(upgPool);
        expect(parityPost.aligned).toBe(true);
        expect(parityPost.actualCount).toBe(126);
        expect(parityPost.actualLatestVersion).toBe("0126");
        expect(parityPost.checksumDigest).toBe(EXPECTED_SCHEMA_CHECKSUM);

        // 6E) Geri alma provası (G12): temiz DB'ye pre-upgrade `pg_restore` + CAS SHA-256 doğrulaması
        dropDisposableLocalDb(RESTORE_DB);
        createDisposableLocalDb(RESTORE_DB);
        restoreIntoDisposableLocalDb(RESTORE_DB, dumpPath);

        const restoredSnapshot = await captureLegacyOracleSnapshot(restoreOwnerUrl);
        expect(restoredSnapshot).toEqual(expectedPreUpgradeSnapshot);

        const casRestoreOutcome = restoreDrillMod.restoreAndVerifyDocumentVaultArchive({
          archivePath: docVaultArchive.archivePath,
          manifestPath: docVaultArchive.manifestPath,
          targetVaultDir: restoreVaultDir,
          expectedDbAttachments: restoredSnapshot.attachments,
        });
        expect(casRestoreOutcome.allManifestHashesMatched).toBe(true);
        expect(casRestoreOutcome.dbAttachmentsShaMatched).toBe(true);
        expect(casRestoreOutcome.dbAttachmentsPresentInVault).toBe(1);
        expect(casRestoreOutcome.casReadBackVerifiedCount).toBeGreaterThanOrEqual(1);
      } finally {
        if (prevStorageDir === undefined) delete process.env.MAS_DOCUMENT_STORAGE_DIR;
        else process.env.MAS_DOCUMENT_STORAGE_DIR = prevStorageDir;
        await upgPool.end().catch(() => undefined);
      }
    },
    LEGACY_DRILL_TIMEOUT_MS,
  );

  it(
    "Aşama 7 · Faz F8 Kapısı (Canlı DB Paritesi): 126/0126 checksum, 132/132 RLS tablo, 91/91 security_invoker görünüm & izole rol koruması",
    async () => {
      const parity = await schemaParityMod.checkSchemaParity(appBasePool);
      expect(parity.aligned).toBe(true);
      expect(parity.expectedCount).toBe(126);
      expect(parity.actualCount).toBe(126);
      expect(parity.actualLatestVersion).toBe("0126");
      expect(parity.checksumDigest).toBe(EXPECTED_SCHEMA_CHECKSUM);

      // 132/132 public tablo RLS etkinliği (şema sürüklenmesi sıfır)
      const rlsAudit = await ownerPool.query<{
        total_tables: number;
        rls_enabled: number;
        unprotected: string[];
      }>(
        `select count(*)::int as total_tables,
                count(*) filter (where c.relrowsecurity)::int as rls_enabled,
                coalesce(array_agg(c.relname::text) filter (where not c.relrowsecurity), '{}'::text[]) as unprotected
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public'
            and c.relkind in ('r', 'p')`,
      );
      expect(rlsAudit.rows[0]!.unprotected).toEqual([]);
      expect(rlsAudit.rows[0]!.total_tables).toBe(132);
      expect(rlsAudit.rows[0]!.rls_enabled).toBe(132);

      // 91/91 public görünüm security_invoker = true doğrulaması
      const viewAudit = await ownerPool.query<{
        total_views: number;
        invoker_true: number;
        non_invoker: string[];
      }>(
        `select count(*)::int as total_views,
                count(*) filter (where 'security_invoker=true' = any(coalesce(c.reloptions, '{}'::text[])))::int as invoker_true,
                coalesce(
                  array_agg(c.relname::text) filter (where not ('security_invoker=true' = any(coalesce(c.reloptions, '{}'::text[])))),
                  '{}'::text[]
                ) as non_invoker
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public'
            and c.relkind = 'v'`,
      );
      expect(viewAudit.rows[0]!.non_invoker).toEqual([]);
      expect(viewAudit.rows[0]!.total_views).toBe(91);
      expect(viewAudit.rows[0]!.invoker_true).toBe(91);

      // mas_radar_app düşük yetki özellikleri ve cross-entity RLS izolasyonu
      const roleFlags = await ownerPool.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolinherit: boolean;
      }>(
        `select rolsuper, rolbypassrls, rolinherit from pg_roles where rolname = 'mas_radar_app'`,
      );
      expect(roleFlags.rows[0]).toEqual({
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
      });

      // İkincil tüzel kişilik (MAS-SUB-F85) HQ fatura veya ödemelerini göremez
      await dbMod.runAsUser(actors.sub_operator, async () => {
        const subPool = dbMod.getPool();
        const leakCheck = await subPool.query<{ n: number }>(
          `select count(*)::int as n from public.invoices where id = $1::uuid`,
          [g05Inv1Id],
        );
        expect(leakCheck.rows[0]!.n).toBe(0);
      });
    },
    DB_SUITE_TIMEOUT_MS,
  );
});
