/**
 * F6.2 · Rapor, Brifing ve Görevler — Çoklu-Döviz Vade Kalkanı (`DEC-F04-02` #3),
 * Gece Nakit & Gap7 Değişim Köprüsü (`RES-F32-01`), Snapshot Determinizmi & Yeni İmport Sonrası
 * Güncel vs Eski Kesit Ayrımı, Kaynağa İniş (Drill-Down), `FND-08` Dinamik Rota/Export Güvenliği,
 * `CSG-04` Çoklu Tüzel Kişilik RLS Yalıtımı ve Görev/Audit Yönetişimi Test Paketi.
 *
 * Kutsal Kural: `127.0.0.1:5432 / mas_radar_dev` canlı veritabanına KESİNLİKLE bağlanmaz (`0` sorgu/yazım).
 * Canlı PG16 entegrasyon testleri yalnız harcanabilir izole `mas_radar_f62_verify` (`127.0.0.1:55462`)
 * kümesinde çalışır.
 */

import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, type AppRole } from "@/lib/authz/matrix";
import { PAGE_GUARDED_ROUTES } from "@/lib/authz/route-access";

const mockRevalidatePath = vi.fn();
const mockRedirect = vi.fn((targetUrl: string): never => {
  const err = new Error(`NEXT_REDIRECT:${targetUrl}`) as Error & { redirectUrl: string };
  err.redirectUrl = targetUrl;
  throw err;
});
const mockNotFound = vi.fn((): never => {
  const err = new Error("NEXT_NOT_FOUND") as Error & { digest: string };
  err.digest = "NEXT_NOT_FOUND";
  throw err;
});

let mockedSessionUser: SessionUser | null | undefined = undefined;

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockRedirect(url),
  notFound: () => mockNotFound(),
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

  const requireSession: typeof actual.requireSession = async (options) => {
    const user = await getRequestUser();
    if (!user) {
      return mockRedirect("/login");
    }
    const allowPending = Boolean(
      options?.allowMustChangePassword || options?.allowPasswordChangePending,
    );
    if (user.mustChangePassword && !allowPending) {
      return mockRedirect("/change-password");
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

  const requireApiSession: typeof actual.requireApiSession = async () => {
    const user = await getRequestUser();
    if (!user) return null;
    return user;
  };

  return {
    ...actual,
    getRequestUser,
    requireSession,
    requireApiSession,
  };
});

import ReportsPage from "@/app/(dashboard)/insights/reports/page";
import ReportDetailPage from "@/app/(dashboard)/insights/reports/[reportId]/page";
import BriefingPage from "@/app/(dashboard)/insights/briefing/page";
import TasksPage from "@/app/(dashboard)/insights/tasks/page";
import { GET as exportReportGet } from "@/app/api/reports/[reportId]/export/route";
import {
  assignActionItemOwner,
  autoCloseSettledActionItems,
  countSettledOpenActionItems,
  createManualActionItem,
  createReportActionItem,
  loadTasksWithOwners,
  transitionActionItemStatus,
} from "@/lib/action-items/engine";
import { loadOvernightDeltaAttribution } from "@/lib/briefing/delta-attribution";
import { generateCfoBriefing } from "@/lib/briefing/engine";
import { getPool, runAsUser } from "@/lib/db";
import { istanbulDateISO } from "@/lib/time/istanbul";
import {
  buildBoardPackExcelBuffer,
  evaluateReportFreshness,
  loadBoardFinancialPackage,
  loadLiveReportSourceState,
  renderExecutiveReportHtml,
  renderReportCsv,
  type BoardFinancialPackage,
} from "@/lib/reports/board-pack";
import {
  generateBoardPackage,
  generateDaily,
  generateMonthly,
  generateWeekly,
  listReports,
  loadDebtOverlay,
  loadReport,
} from "@/lib/reports/engine";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BAĞIMSIZ SAF `BigInt` KURUŞ VE DÖVİZ ÇEVRİM ORACLE'I (`src/lib/**` ARİTMETİĞİNDEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10_000);

function oraKurus(amount: string | number): bigint {
  const s = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [w = "0", fRaw = ""] = clean.split(".");
  const f = (fRaw + "00").slice(0, 2);
  const abs = BigInt(w) * BI_100 + BigInt(f);
  return neg ? -abs : abs;
}

function oraRate4(rateStr: string | number): bigint {
  const s = typeof rateStr === "number" ? rateStr.toFixed(4) : rateStr.trim();
  const [w = "0", fRaw = ""] = s.split(".");
  const f = (fRaw + "0000").slice(0, 4);
  return BigInt(w) * BI_10000 + BigInt(f);
}

function oraConvertForeignToTryKurus(nativeAmount: string | number, rate4Str: string | number): bigint {
  const nativeK = oraKurus(nativeAmount);
  const r4 = oraRate4(rate4Str);
  const neg = nativeK < BI_0;
  const prod = (neg ? -nativeK : nativeK) * r4;
  const q = prod / BI_10000;
  const rem = prod % BI_10000;
  const rounded = rem * BI_2 >= BI_10000 ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

function oraToMoneyNumber(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = String(abs % BI_100).padStart(2, "0");
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac}`);
}

function parseCsvRows(csvWithBom: string): string[][] {
  const text = csvWithBom.replace(/^\uFEFF/, "").trim();
  if (!text) return [];
  return text.split(/\r?\n/).map((line) => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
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

function stripQueryAndHash(href: string): string {
  return href.split("#")[0]!.split("?")[0]!;
}

const RAW_CANDIDATE_DB_URL =
  process.env.TEST_DATABASE_URL?.trim() ||
  process.env.VERIFY_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "";

const DISPOSABLE_F62_DB_URL = (() => {
  if (!RAW_CANDIDATE_DB_URL) return null;
  try {
    const parsed = new URL(RAW_CANDIDATE_DB_URL);
    const dbName = databaseNameFromUrl(RAW_CANDIDATE_DB_URL);
    const port = Number(parsed.port || "5432");
    if (dbName === "mas_radar_dev" || port === 5432 || !isDisposableDatabaseName(dbName)) {
      return null;
    }
    return RAW_CANDIDATE_DB_URL;
  } catch {
    return null;
  }
})();

const describePg = DISPOSABLE_F62_DB_URL ? describe : describe.skip;
const PG_TIMEOUT_MS = SUBPROCESS_TEST_TIMEOUT_MS;

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf (DB-Bağımsız) G02 BLANK != ZERO, Determinizm & FND-08 Güvenlik Kalkanları
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F6.2 · Saf Determinizm, G02 BLANK != ZERO ve FND-08 Dinamik Rota/API Kalkanları", () => {
  it("1. G02 BLANK != ZERO ve byte-birebir XLSX/CSV/HTML determinizmi (2sn DOS ZIP sınırını aşsa dahi aynı SHA-256)", async () => {
    const syntheticPack: BoardFinancialPackage = {
      asOf: "2026-12-06",
      generatedAtISO: "2026-12-06T09:15:30.000Z",
      fxRatesAsOf: "2026-12-06",
      unknownOpeningAccountCount: 1,
      cashSourceStatus: "PARTIAL_MISSING_OPENING",
      missingFxCurrencies: ["GBP"],
      provenance: {
        snapshotId: "22222222-2222-4222-8222-222222222222",
        asOfDate: "2026-12-06",
        businessDateISO: "2026-12-06",
        asOfAt: "2026-12-06T09:15:30.000Z",
        schemaVersion: "0125",
        migrationCount: 125,
        sourceWorkbookId: "33333333-3333-4333-8333-333333333333",
        source_id: "33333333-3333-4333-8333-333333333333",
        workbookFileSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        lastWorkbookImportAt: "2026-12-05T14:00:00Z",
        latestValidImportAt: "2026-12-05T14:00:00Z",
        lastWorkbookFilename: "mas_v2_aralik.xlsx",
        workbookStaleDays: 1,
        lastBankTxAt: "2026-12-06",
        contentSha256: "9999999999999999999999999999999999999999999999999999999999999999",
        calculationVersion: "mas-reports-v2.1",
        sourceFreshnessDays: 1,
        isStaleSource: false,
        staleDataWatermark: null,
        cashSourceStatus: "PARTIAL_MISSING_OPENING",
        monetaryBasisByMetric: {
          availableBankCash: "UNKNOWN",
          scheduledOutflows: "PLANNED",
          workbookMonthlyCash: "FORECAST",
          bankReconciledFlows: "RECONCILED",
        },
        missingMaterialInputs: ["FIN-03: Nakit hesap açılış bakiyesi eksik (1 aktif hesap)"],
        reconciliationAligned: true,
        reconciliationStatus: "UNVERIFIED",
        controlAlertsOpenCount: 0,
        confidenceGrade: "UNVERIFIED_CASH_BASIS",
      },
      executiveSummary: {
        consolidatedCashTry: null, // BLANK != ZERO
        netSalesTry: 0, // Measured ZERO
        managementEbitdaTry: null, // BLANK != ZERO
        netIncomeTry: 0, // Measured ZERO
        openArTry: 125_000,
        openApTry: 0,
        dsoDays: 42,
        dioDays: null,
        dpoDays: 30,
        cccDays: 12,
        creditDrawnTry: 100_000,
        creditAvailableTry: 50_000,
        worst13WeekCashTry: null,
        covenantBreachCount: 0,
      },
      incomeStatement: [
        { code: "600", label: "Brüt Satışlar", amountTry: 0 },
        { code: "620-622", label: "Satılan Malın Maliyeti", amountTry: null },
        { code: "EBITDA", label: "Yönetim FAVÖK", amountTry: null, isSubtotal: true },
      ],
      balanceSheet: {
        rows: [{ accountCode: "120", accountName: "Alıcılar", tdhpRootCode: "120", section: "asset", amountTry: 125_000, isDynamicNetIncome: false }],
        totalAssetsTry: 125_000,
        totalLiabilitiesTry: 0,
        totalEquityTry: 125_000,
        balanced: true,
        diffTry: 0,
      },
      liquidity13Week: [
        {
          weekNo: 1,
          weekStart: "2026-12-06",
          weekEnd: "2026-12-12",
          openingCashTry: null,
          inflowTry: 0,
          outflowTry: 25_000,
          netFlowTry: -25_000,
          closingCashTry: null,
        },
      ],
      ageing: [{ bucket: "Güncel (Vadesi Gelmemiş)", arTry: 125_000, apTry: 0, netTry: 125_000, arCount: 1, apCount: 0 }],
      facilities: [
        { name: "TRY Rotatif", facilityType: "revolving", currency: "TRY", totalLimitTry: 150_000, drawnTry: 100_000, availableTry: 50_000 },
        { name: "GBP İhracat Limiti", facilityType: "export", currency: "GBP", totalLimitTry: null, drawnTry: null, availableTry: null },
      ],
      covenants: [
        { facilityName: "TRY Rotatif", metricName: "DSCR", operator: ">=", thresholdValue: 1.2, observedValue: null, headroom: null, status: "active", nextTestDate: "2026-12-31" },
      ],
    };

    const reportMeta = {
      id: "22222222-2222-4222-8222-222222222222",
      report_type: "strategic",
      period_start: "2026-12-01",
      period_end: "2026-12-06",
      body_md: "# YK Paketi Test",
      created_at: "2026-12-06 12:15",
    };

    // CSV BLANK != ZERO: null -> "", measured 0 -> "0"
    const csv1 = renderReportCsv(syntheticPack);
    const csv2 = renderReportCsv(syntheticPack);
    expect(csv1).toBe(csv2);
    const parsedCsv = parseCsvRows(csv1);
    const cashCsvRow = parsedCsv.find((r) => r[0] === "OZET" && r[1] === "CASH")!;
    expect(cashCsvRow[3]).toBe(""); // null -> empty cell!
    expect(cashCsvRow[4]).toBe("BILINMIYOR_FIN03");

    const ebitdaCsvRow = parsedCsv.find((r) => r[0] === "OZET" && r[1] === "EBITDA")!;
    expect(ebitdaCsvRow[3]).toBe("");

    const netIncomeCsvRow = parsedCsv.find((r) => r[0] === "OZET" && r[1] === "NET_INCOME")!;
    expect(netIncomeCsvRow[3]).toBe("0"); // measured 0 -> "0"!

    const gbpFacRow = parsedCsv.find((r) => r[0] === "KREDI_LIMITLERI" && r[1] === "GBP İhracat Limiti")!;
    expect(gbpFacRow[3]).toBe(""); // unconverted GBP -> never 1:1!
    expect(gbpFacRow[4]).toBe("KUR_EKSIK_GBP");

    // HTML determinism
    const html1 = renderExecutiveReportHtml(reportMeta, syntheticPack, false);
    const html2 = renderExecutiveReportHtml(reportMeta, syntheticPack, false);
    expect(html1).toBe(html2);

    // XLSX byte-for-byte determinism across >2.1s DOS timestamp boundary + BLANK != ZERO cells
    const xlsx1 = await buildBoardPackExcelBuffer(reportMeta, syntheticPack);
    await new Promise((resolve) => setTimeout(resolve, 2_150));
    const xlsx2 = await buildBoardPackExcelBuffer(reportMeta, syntheticPack);

    const sha1 = createHash("sha256").update(xlsx1).digest("hex");
    const sha2 = createHash("sha256").update(xlsx2).digest("hex");
    expect(sha1).toBe(sha2);
    expect(Buffer.compare(xlsx1, xlsx2)).toBe(0);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(
      xlsx1.buffer.slice(xlsx1.byteOffset, xlsx1.byteOffset + xlsx1.byteLength) as ArrayBuffer,
    );
    const wsIs = wb.getWorksheet("Gelir Tablosu")!;
    // Row 2 = 600 Brüt Satışlar (measured 0 -> 0), Row 3 = 620-622 (null -> null)
    expect(wsIs.getRow(2).getCell(3).value).toBe(0);
    expect(wsIs.getRow(3).getCell(3).value).toBeNull();

    const wsLiq = wb.getWorksheet("13 Hafta Likidite")!;
    // H1 open (col 4) = null, inflow (col 5) = 0
    expect(wsLiq.getRow(2).getCell(4).value).toBeNull();
    expect(wsLiq.getRow(2).getCell(5).value).toBe(0);
  }, 20_000);

  it("2. FND-08: /api/reports/[reportId]/export ve /insights/reports/[reportId] DB'ye gitmeden 401/403/400/notFound korumalarını uygular", async () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";

    // (a) Oturumsuz -> 401 UNAUTHORIZED (0 SQL)
    mockedSessionUser = null;
    const unauthRes = await exportReportGet(
      new Request(`http://localhost/api/reports/${validUuid}/export?format=csv`),
      { params: Promise.resolve({ reportId: validUuid }) },
    );
    expect(unauthRes.status).toBe(401);
    await expect(unauthRes.json()).resolves.toMatchObject({ error: { code: "UNAUTHORIZED" } });

    // (b) Parola değişimi zorunlu -> 403 PASSWORD_CHANGE_REQUIRED (0 SQL)
    mockedSessionUser = {
      id: validUuid,
      username: "pw-pending",
      displayName: "PW Pending",
      role: "finance_manager",
      mustChangePassword: true,
    };
    const pwRes = await exportReportGet(
      new Request(`http://localhost/api/reports/${validUuid}/export?format=csv`),
      { params: Promise.resolve({ reportId: validUuid }) },
    );
    expect(pwRes.status).toBe(403);
    await expect(pwRes.json()).resolves.toMatchObject({
      error: { code: "PASSWORD_CHANGE_REQUIRED" },
    });

    // (c) Yetkisiz rol (kiosk_operator) -> 403 FORBIDDEN (500 değil, 0 SQL!)
    mockedSessionUser = {
      id: validUuid,
      username: "kiosk-1",
      displayName: "Kiosk",
      role: "kiosk_operator" as unknown as AppRole,
      mustChangePassword: false,
    };
    const kioskRes = await exportReportGet(
      new Request(`http://localhost/api/reports/${validUuid}/export?format=csv`),
      { params: Promise.resolve({ reportId: validUuid }) },
    );
    expect(kioskRes.status).toBe(403);
    await expect(kioskRes.json()).resolves.toMatchObject({ error: { code: "FORBIDDEN" } });

    // (d) Bozuk UUID ("not-a-uuid" ve 36 tire "------------------------------------") -> 400 INVALID_ID (0 SQL, 0 22P02!)
    mockedSessionUser = {
      id: validUuid,
      username: "mgr-1",
      displayName: "Finans Müdürü",
      role: "finance_manager",
      mustChangePassword: false,
    };
    for (const badId of ["not-a-uuid", "------------------------------------", "12345"]) {
      const badIdRes = await exportReportGet(
        new Request(`http://localhost/api/reports/${badId}/export?format=csv`),
        { params: Promise.resolve({ reportId: badId }) },
      );
      expect(badIdRes.status).toBe(400);
      await expect(badIdRes.json()).resolves.toMatchObject({ error: { code: "INVALID_ID" } });
    }

    // (e) Desteklenmeyen format (?format=json, ?format=xml) -> 400 INVALID_FORMAT (sessiz xlsx dönüşü yok!)
    for (const badFmt of ["json", "xml", "exe"]) {
      const badFmtRes = await exportReportGet(
        new Request(`http://localhost/api/reports/${validUuid}/export?format=${badFmt}`),
        { params: Promise.resolve({ reportId: validUuid }) },
      );
      expect(badFmtRes.status).toBe(400);
      await expect(badFmtRes.json()).resolves.toMatchObject({ error: { code: "INVALID_FORMAT" } });
    }

    // (f) /insights/reports/[reportId] sayfası geçersiz UUID'de DB'ye gitmeden notFound() fırlatır
    await expect(
      ReportDetailPage({
        params: Promise.resolve({ reportId: "------------------------------------" }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — Harcanabilir İzole PostgreSQL 16.14 (`mas_radar_f62_verify` @ `127.0.0.1:55462`)
 *           Çoklu-Döviz, RES-F32-01 Gece Deltası, Snapshot Güncellik/Determinizm, RLS & Görevler
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F6.2 · İzole PostgreSQL 16 (mas_radar_f62_verify): Çoklu-Döviz Raporlar, RES-F32-01, Snapshot Kesiti, Export RLS & Görev Yönetişimi",
  () => {
    let adminPool: Pool;
    let defaultEntityId = "";
    const actors: Record<AppRole, SessionUser> = {} as Record<AppRole, SessionUser>;
    let secondOperator: SessionUser;

    async function resetF62Tables() {
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("alter table public.invoice_lines disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_allocations");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.invoice_lines enable trigger user");
        await client.query("delete from public.action_items");
        await client.query("delete from public.reports");
        await client.query("delete from public.approval_steps");
        await client.query("delete from public.approvals");
        await client.query("delete from public.control_alerts");
        await client.query("delete from public.payment_run_items");
        await client.query("delete from public.payment_runs");
        await client.query("delete from public.promise_to_pay");
        await client.query("delete from public.covenant_records");
        await client.query("delete from public.facility_movements");
        await client.query("delete from public.credit_facilities");
        await client.query("delete from public.loan_installments");
        await client.query("delete from public.loans");
        await client.query("delete from public.checks");
        await client.query("delete from public.payment_instances");
        await client.query("delete from public.payments");
        await client.query("delete from public.cashflow_lines");
        await client.query("delete from public.cashflow_months");
        await client.query("delete from public.bank_transactions");
        await client.query("delete from public.bank_accounts");
        await client.query("delete from public.cash_accounts");
        await client.query("delete from public.import_rows");
        await client.query("delete from public.source_sheets");
        await client.query("delete from public.source_workbooks");
        await client.query("delete from public.parties");
        await client.query("delete from public.user_legal_entities");
        // `public.audit_logs` is append-only (`0022`) and references `legal_entities(id)` (`0122`);
        // delete unreferenced secondary entities via savepoint so shared/reused disposable DBs never fail on FK 23503.
        await client.query("savepoint f62_cleanup_le_sp");
        try {
          await client.query(
            `delete from public.legal_entities le
              where le.is_default = false
                and not exists (select 1 from public.audit_logs al where al.legal_entity_id = le.id)`,
          );
          await client.query("release savepoint f62_cleanup_le_sp");
        } catch {
          await client.query("rollback to savepoint f62_cleanup_le_sp");
          await client.query("release savepoint f62_cleanup_le_sp");
        }
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_F62_DB_URL!;
      adminPool = new Pool({
        connectionString: ownerConn,
        max: 4,
        connectionTimeoutMillis: 60_000,
      });

      const infoRes = await adminPool.query<{ d: string; p: number }>(
        "select current_database() as d, inet_server_port()::int as p",
      );
      const currentDb = infoRes.rows[0]!.d;
      const currentPort = infoRes.rows[0]!.p;
      if (!isDisposableDatabaseName(currentDb) || currentDb === "mas_radar_dev" || currentPort === 5432) {
        throw new Error(
          `GÜVENLİK İHLALİ: '${currentDb}' (port ${currentPort}) izole doğrulama kümesi değil!`,
        );
      }

      const leRes = await adminPool.query<{ id: string }>(
        "select id::text as id from public.legal_entities where is_default = true limit 1",
      );
      defaultEntityId = leRes.rows[0]!.id;

      for (const role of APP_ROLES) {
        const uRes = await adminPool.query<{ id: string; username: string; display_name: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-NOT-A-SECRET', $2, $3, true, false)
           on conflict (username) do update
             set role = excluded.role,
                 is_active = true,
                 must_change_password = false
           returning id::text as id, username, display_name`,
          [`f62-${role}`, `F6.2 ${role}`, role],
        );
        actors[role] = {
          id: uRes.rows[0]!.id,
          username: uRes.rows[0]!.username,
          displayName: uRes.rows[0]!.display_name,
          role,
          mustChangePassword: false,
        };
      }

      const op2Res = await adminPool.query<{ id: string; username: string; display_name: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('f62-operator-2', 'DISABLED-SYNTHETIC-NOT-A-SECRET', 'F6.2 Operatör 2', 'finance_operator', true, false)
         on conflict (username) do update set is_active = true
         returning id::text as id, username, display_name`,
      );
      secondOperator = {
        id: op2Res.rows[0]!.id,
        username: op2Res.rows[0]!.username,
        displayName: op2Res.rows[0]!.display_name,
        role: "finance_operator",
        mustChangePassword: false,
      };
    }, PG_TIMEOUT_MS);

    beforeEach(async () => {
      mockedSessionUser = undefined;
      await resetF62Tables();
    }, PG_TIMEOUT_MS);

    afterAll(async () => {
      await resetF62Tables().catch(() => undefined);
      await getPool().end().catch(() => undefined);
      await adminPool?.end();
    }, PG_TIMEOUT_MS);

    it(
      "3. DEC-F04-02 #3: Çoklu-döviz (TRY + USD + EUR + GBP) çek, kredi taksiti ve kredi limitlerinde 1:1 karışma 0'dır; tüm rapor motorları bağımsız BigInt oracle ile 0 kuruş sapmayla örtüşür",
      async () => {
        const TODAY = "2026-12-06";
        const MONTH_START = "2026-12-01";
        const client = await adminPool.connect();
        try {
          await client.query("begin");

          // Kasa hesabı + banka ekstresi (ACTUAL / RECONCILED)
          const caRes = await client.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
             values ('F62 Ana TRY Banka', 'bank_account', 'TRY', 400000.00, true, $1::uuid)
             returning id::text as id`,
            [defaultEntityId],
          );
          const tryBankId = caRes.rows[0]!.id;
          await client.query(
            `insert into public.bank_accounts (cash_account_id, bank_name) values ($1::uuid, 'Garanti BBVA')`,
            [tryBankId],
          );
          await client.query(
            `insert into public.bank_transactions (bank_account_id, txn_date, amount, currency, description, status, transaction_kind, dedupe_hash, legal_entity_id)
             values ($1::uuid, '2026-12-05'::date, 50000.00, 'TRY', 'Müşteri Tahsilatı', 'unmatched', 'standard', 'f62-bt-1', $2::uuid)`,
            [tryBankId, defaultEntityId],
          );

          // cashflow_months (Aralık 2026 TRY kapanış: 200.000 TRY)
          await client.query(
            `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, closing_balance, status)
             values ($1::date, 150000.00, 300000.00, 250000.00, 200000.00, 'draft')`,
            [MONTH_START],
          );

          // Ödeme kalemleri: 35.000 TRY + 4.000 USD
          const payTryRes = await client.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, priority, status, default_amount, currency, legal_entity_id)
             values ('F62 TRY Tedarik Ödemesi', 'monthly', 8, 'high', 'active', 35000.00, 'TRY', $1::uuid)
             returning id::text as id`,
            [defaultEntityId],
          );
          const payUsdRes = await client.query<{ id: string }>(
            `insert into public.payments (name, recurrence_type, due_day, priority, status, default_amount, currency, legal_entity_id)
             values ('F62 USD Yazılım Lisansı', 'monthly', 9, 'normal', 'active', 4000.00, 'USD', $1::uuid)
             returning id::text as id`,
            [defaultEntityId],
          );
          await client.query(
            `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, direction, legal_entity_id)
             values
               ($1::uuid, $3::date, '2026-12-08'::date, 35000.00, 'TRY', 'unpaid', 'outflow', $4::uuid),
               ($2::uuid, $3::date, '2026-12-09'::date, 4000.00, 'USD', 'unpaid', 'outflow', $4::uuid)`,
            [payTryRes.rows[0]!.id, payUsdRes.rows[0]!.id, MONTH_START, defaultEntityId],
          );

          // Çekler: 40.000 TRY + 5.000 USD + 3.000 EUR (hepsi 7G içinde vadesinde)
          await client.query(
            `insert into public.checks (direction, status, maturity_date, amount, currency, counterparty_label, legal_entity_id)
             values
               ('outflow', 'issued_to_vendor', '2026-12-08'::date, 40000.00, 'TRY', 'F62 Çelik A.Ş.', $1::uuid),
               ('outflow', 'issued_to_vendor', '2026-12-09'::date, 5000.00, 'USD', 'F62 Global Tooling', $1::uuid),
               ('outflow', 'issued_to_vendor', '2026-12-10'::date, 3000.00, 'EUR', 'F62 Euro Spindle GmbH', $1::uuid)`,
            [defaultEntityId],
          );

          // Krediler & Taksitler: 60.000 TRY + 2.500 USD + 1.500 GBP
          const loanTry = await client.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, installment_count, first_payment_date, legal_entity_id)
             values ('F62 TRY İşletme Kredisi', 600000.00, 'TRY', 10, '2026-12-11'::date, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          const loanUsd = await client.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, installment_count, first_payment_date, legal_entity_id)
             values ('F62 USD Exim Kredisi', 25000.00, 'USD', 10, '2026-12-11'::date, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          const loanGbp = await client.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, installment_count, first_payment_date, legal_entity_id)
             values ('F62 GBP Makine Kredisi', 15000.00, 'GBP', 10, '2026-12-12'::date, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          await client.query(
            `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, status)
             values
               ($1::uuid, 1, '2026-12-11'::date, 60000.00, 50000.00, 10000.00, 'unpaid'),
               ($2::uuid, 1, '2026-12-11'::date, 2500.00, 2000.00, 500.00, 'unpaid'),
               ($3::uuid, 1, '2026-12-12'::date, 1500.00, 1200.00, 300.00, 'unpaid')`,
            [loanTry.rows[0]!.id, loanUsd.rows[0]!.id, loanGbp.rows[0]!.id],
          );

          // Kredi limiti: TRY (150.000 limit / 50.000 kullanılan) + GBP (10.000 GBP limit / 4.000 GBP kullanılan — henüz GBP kuru yok!)
          const facTryRes = await client.query<{ id: string }>(
            `insert into public.credit_facilities (name, facility_type, currency, limit_amount, status, legal_entity_id)
             values ('F62 TRY KMH', 'overdraft', 'TRY', 150000.00, 'active', $1::uuid)
             returning id::text as id`,
            [defaultEntityId],
          );
          const facGbpRes = await client.query<{ id: string }>(
            `insert into public.credit_facilities (name, facility_type, currency, limit_amount, status, legal_entity_id)
             values ('F62 GBP Kredi Limiti', 'revolving', 'GBP', 10000.00, 'active', $1::uuid)
             returning id::text as id`,
            [defaultEntityId],
          );
          await client.query(
            `insert into public.facility_movements (facility_id, movement_type, amount, currency, movement_date)
             values
               ($1::uuid, 'drawdown', 50000.00, 'TRY', '2026-12-01'::date),
               ($2::uuid, 'drawdown', 4000.00, 'GBP', '2026-12-01'::date)`,
            [facTryRes.rows[0]!.id, facGbpRes.rows[0]!.id],
          );

          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }

        // Bağımsız BigInt Oracle beklentileri (SAF TRY):
        const expectedTryPayments = oraToMoneyNumber(oraKurus("35000.00"));
        const expectedTryCheckOutflow = oraToMoneyNumber(oraKurus("40000.00"));
        const expectedTryInstallmentOutflow = oraToMoneyNumber(oraKurus("60000.00"));
        const expectedTryDebtService = oraToMoneyNumber(
          oraKurus("40000.00") + oraKurus("60000.00"),
        ); // 100.000 TRY (ASLA +5000 USD +3000 EUR +2500 USD +1500 GBP = 112.000 DEĞİL!)

        mockedSessionUser = actors.finance_manager;
        const result = await runAsUser(
          actors.finance_manager,
          async () => {
            const p = getPool();
            const daily = await generateDaily(p, TODAY, actors.finance_manager.id);
            const weekly = await generateWeekly(p, TODAY, actors.finance_manager.id);
            const monthly = await generateMonthly(p, MONTH_START, actors.finance_manager.id);
            const overlay = await loadDebtOverlay(p);
            const boardNoFx = await loadBoardFinancialPackage(p, TODAY);
            return {
              dailyRow: (await loadReport(p, daily.id))!,
              weeklyRow: (await loadReport(p, weekly.id))!,
              monthlyRow: (await loadReport(p, monthly.id))!,
              overlay,
              boardNoFx,
            };
          },
          defaultEntityId,
        );

        // Daily: yalnız 35.000 TRY toplanır; USD ve EUR çekler TL etiketiyle değil kendi döviz koduyla yazılır
        expect(result.dailyRow.meta?.next7KnownTotal).toBe(expectedTryPayments);
        expect(result.dailyRow.meta?.next7ForeignCount).toBe(1);
        expect(result.dailyRow.meta?.checksNext7ForeignCount).toBe(2);
        expect(result.dailyRow.body_md).toContain("· 5.000 USD");
        expect(result.dailyRow.body_md).toContain("· 3.000 EUR");
        expect(result.dailyRow.body_md).not.toContain("· 5.000 TL");
        expect(result.dailyRow.body_md).not.toContain("· 3.000 TL");

        // Weekly: checkLoad = 40.000 TRY (48.000 değil!), installmentLoadWeek = 60.000 TRY (64.000 değil!)
        expect(result.weeklyRow.meta?.knownTotal).toBe(expectedTryPayments);
        expect(result.weeklyRow.meta?.checkLoad).toBe(expectedTryCheckOutflow);
        expect(result.weeklyRow.meta?.checkForeignCount).toBe(2);
        expect(result.weeklyRow.meta?.installmentLoadWeek).toBe(expectedTryInstallmentOutflow);
        expect(result.weeklyRow.meta?.installmentWeekForeignCount).toBe(2);
        expect(result.weeklyRow.meta?.installmentLoadMonth).toBe(expectedTryInstallmentOutflow);
        expect(result.weeklyRow.meta?.installmentMonthForeignCount).toBe(2);

        // Monthly: debtServiceKnown = 100.000 TRY (112.000 değil!)
        expect(result.monthlyRow.meta?.debtServiceKnown).toBe(expectedTryDebtService);
        expect(result.monthlyRow.meta?.debtServiceForeignCount).toBe(4);
        expect(result.monthlyRow.body_md).toContain("4 borç servisi kalemi TRY-dışı — toplamda yok");

        // loadDebtOverlay: 2026-12-01 satırında yalnız 100.000 TRY (50% of 200k -> watch; 1:1 karışsa 112k olurdu) ve debtForeignCount = 4
        const decOverlay = result.overlay.find((r) => r.monthStart === MONTH_START)!;
        expect(decOverlay.debtOutflow).toBe(expectedTryDebtService);
        expect(decOverlay.debtCount).toBe(2);
        expect(decOverlay.debtForeignCount).toBe(4);
        expect(decOverlay.pressure).toBe("watch");

        // Board-Pack (kur yokken): GBP kredi limiti ASLA 1:1 TRY'ye eklenmez!
        expect(result.boardNoFx.missingFxCurrencies).toContain("GBP");
        expect(result.boardNoFx.executiveSummary.creditDrawnTry).toBe(50_000); // 50k + 4k GBP = 54k DEĞİL!
        expect(result.boardNoFx.executiveSummary.creditAvailableTry).toBe(100_000); // 100k + 6k GBP = 106k DEĞİL!
        const gbpFacility = result.boardNoFx.facilities.find((f) => f.currency === "GBP")!;
        expect(gbpFacility.totalLimitTry).toBeNull();
        expect(gbpFacility.drawnTry).toBeNull();
        expect(gbpFacility.availableTry).toBeNull();
      },
      PG_TIMEOUT_MS,
    );

    it(
      "4. Snapshot Determinizmi, Yeni İmport Sonrası Güncel vs Eski Kesit Ayrımı, Drill-Down ve SSR GET 0-Yazım Koruması",
      async () => {
        const TODAY = istanbulDateISO();
        const YESTERDAY = (() => {
          const [y, m, d] = TODAY.split("-").map(Number);
          return new Date(Date.UTC(y!, m! - 1, d! - 1)).toISOString().slice(0, 10);
        })();
        let wb1Id = "";
        let tryBankId = "";

        // İlk çalışma kitabı, banka hesabı ve TCMB kuru yükle
        const c1 = await adminPool.connect();
        try {
          await c1.query("begin");
          const wbRes = await c1.query<{ id: string }>(
            `insert into public.source_workbooks (original_filename, file_sha256, imported_at, status)
             values ('mas_v2_kesit_1.xlsx', '1111111111111111111111111111111111111111111111111111111111111111', $1::timestamptz, 'mapped')
             returning id::text as id`,
            [`${YESTERDAY}T10:00:00Z`],
          );
          wb1Id = wbRes.rows[0]!.id;
          const shRes = await c1.query<{ id: string }>(
            `insert into public.source_sheets (workbook_id, sheet_name, sheet_index) values ($1::uuid, '01_ODEMELER', 0) returning id::text as id`,
            [wb1Id],
          );
          await c1.query(
            `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json) values ($1::uuid, $2::uuid, 2, '{"ok":true}'::jsonb)`,
            [wb1Id, shRes.rows[0]!.id],
          );

          const caRes = await c1.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
             values ('F62 Snapshot TRY', 'bank_account', 'TRY', 300000.00, true, $1::uuid)
             returning id::text as id`,
            [defaultEntityId],
          );
          tryBankId = caRes.rows[0]!.id;
          await c1.query(
            `insert into public.bank_accounts (cash_account_id, bank_name) values ($1::uuid, 'İş Bankası')`,
            [tryBankId],
          );
          await c1.query(
            `insert into public.bank_transactions (bank_account_id, txn_date, amount, currency, description, status, transaction_kind, dedupe_hash, legal_entity_id)
             values ($1::uuid, $3::date, 25000.00, 'TRY', 'İlk Tahsilat', 'unmatched', 'standard', 'f62-snap-bt-1', $2::uuid)`,
            [tryBankId, defaultEntityId, YESTERDAY],
          );
          await c1.query(
            `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
             values ('USD', 'TRY', 34.5000, $1::date, 'tcmb')`,
            [YESTERDAY],
          );
          await c1.query("commit");
        } catch (err) {
          await c1.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          c1.release();
        }

        mockedSessionUser = actors.finance_manager;

        // Kesit #1 raporlarını üret (board_pack + cfo_briefing)
        const snap1 = await runAsUser(
          actors.finance_manager,
          async () => {
            const p = getPool();
            const bp1 = await generateBoardPackage(p, TODAY, actors.finance_manager.id);
            const br1 = await generateCfoBriefing(p, TODAY, actors.finance_manager.id);
            const liveBefore = await loadLiveReportSourceState(p);
            const loadedBp1 = (await loadReport(p, bp1.id))!;
            return {
              bp1Id: bp1.id,
              br1Id: br1.reportId,
              bp1Body: bp1.bodyMd,
              freshnessBefore: evaluateReportFreshness(loadedBp1, liveBefore),
            };
          },
          defaultEntityId,
        );

        expect(snap1.freshnessBefore.status).toBe("current");
        expect(snap1.freshnessBefore.badgeLabel).toBe("Güncel Kaynak Kesiti");

        // İlk export SHA-256 özetlerini al (CSV, XLSX, HTML)
        const export1 = await runAsUser(
          actors.finance_manager,
          async () => {
            const csvRes = await exportReportGet(
              new Request(`http://localhost/api/reports/${snap1.bp1Id}/export?format=csv`),
              { params: Promise.resolve({ reportId: snap1.bp1Id }) },
            );
            const xlsxRes = await exportReportGet(
              new Request(`http://localhost/api/reports/${snap1.bp1Id}/export?format=xlsx`),
              { params: Promise.resolve({ reportId: snap1.bp1Id }) },
            );
            const htmlRes = await exportReportGet(
              new Request(`http://localhost/api/reports/${snap1.bp1Id}/export?format=html`),
              { params: Promise.resolve({ reportId: snap1.bp1Id }) },
            );
            expect(csvRes.status).toBe(200);
            expect(xlsxRes.status).toBe(200);
            expect(htmlRes.status).toBe(200);
            expect(csvRes.headers.get("X-Snapshot-Source")).toBe("frozen");
            expect(csvRes.headers.get("X-Report-Freshness")).toBe("current");
            return {
              csvText: await csvRes.text(),
              csvSha: csvRes.headers.get("X-Export-Sha256"),
              xlsxBytes: Buffer.from(await xlsxRes.arrayBuffer()),
              xlsxSha: xlsxRes.headers.get("X-Export-Sha256"),
              htmlText: await htmlRes.text(),
              htmlSha: htmlRes.headers.get("X-Export-Sha256"),
            };
          },
          defaultEntityId,
        );
        expect(export1.csvText).toContain("325000"); // 300.000 + 25.000 TRY

        // Şimdi YENİ Excel V2 çalışma kitabı + YENİ banka ekstresi + YENİ TCMB kuru yükle!
        const c2 = await adminPool.connect();
        try {
          await c2.query("begin");
          const wb2Res = await c2.query<{ id: string }>(
            `insert into public.source_workbooks (original_filename, file_sha256, imported_at, status)
             values ('mas_v2_kesit_2.xlsx', '2222222222222222222222222222222222222222222222222222222222222222', now() + interval '5 minutes', 'mapped')
             returning id::text as id`,
          );
          const sh2Res = await c2.query<{ id: string }>(
            `insert into public.source_sheets (workbook_id, sheet_name, sheet_index) values ($1::uuid, '01_ODEMELER', 0) returning id::text as id`,
            [wb2Res.rows[0]!.id],
          );
          await c2.query(
            `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json) values ($1::uuid, $2::uuid, 2, '{"ok":true}'::jsonb)`,
            [wb2Res.rows[0]!.id, sh2Res.rows[0]!.id],
          );
          await c2.query(
            `insert into public.bank_transactions (bank_account_id, txn_date, amount, currency, description, status, transaction_kind, dedupe_hash, legal_entity_id)
             values ($1::uuid, $3::date, 175000.00, 'TRY', 'Yeni Tahsilat +175k', 'unmatched', 'standard', 'f62-snap-bt-2', $2::uuid)`,
            [tryBankId, defaultEntityId, TODAY],
          );
          await c2.query(
            `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
             values ('USD', 'TRY', 35.1000, $1::date, 'tcmb')`,
            [TODAY],
          );
          await c2.query("commit");
        } catch (err) {
          await c2.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          c2.release();
        }

        // Yeni rapor (Kesit #2) üret
        const snap2Id = await runAsUser(
          actors.finance_manager,
          async () => (await generateBoardPackage(getPool(), TODAY, actors.finance_manager.id)).id,
          defaultEntityId,
        );

        // SSR GET 0-Yazım + Eski vs Güncel Kesit + Drill-Down Bağlantıları doğrulaması
        const auditBeforeRes = await adminPool.query<{ c: number }>(
          "select count(*)::int as c from public.audit_logs",
        );

        const rendered = await runAsUser(
          actors.finance_manager,
          async () => {
            const listEl = await ReportsPage({ searchParams: Promise.resolve({}) });
            const oldDetailEl = await ReportDetailPage({
              params: Promise.resolve({ reportId: snap1.bp1Id }),
              searchParams: Promise.resolve({}),
            });
            const newDetailEl = await ReportDetailPage({
              params: Promise.resolve({ reportId: snap2Id }),
              searchParams: Promise.resolve({}),
            });
            const briefingEl = await BriefingPage({ searchParams: Promise.resolve({}) });
            const tasksEl = await TasksPage({ searchParams: Promise.resolve({}) });
            return {
              listHtml: renderToStaticMarkup(createElement("div", null, listEl)),
              oldDetailHtml: renderToStaticMarkup(createElement("div", null, oldDetailEl)),
              newDetailHtml: renderToStaticMarkup(createElement("div", null, newDetailEl)),
              briefingHtml: renderToStaticMarkup(createElement("div", null, briefingEl)),
              tasksHtml: renderToStaticMarkup(createElement("div", null, tasksEl)),
            };
          },
          defaultEntityId,
        );

        const auditAfterRes = await adminPool.query<{ c: number }>(
          "select count(*)::int as c from public.audit_logs",
        );
        expect(auditAfterRes.rows[0]!.c).toBe(auditBeforeRes.rows[0]!.c); // 0 DB writes on GET!

        // /insights/reports listesinde hem eski kesit hem güncel kesit rozeti görünür
        expect(rendered.listHtml).toContain("Eski Kesit · Yeni Veri Yüklendi");
        expect(rendered.listHtml).toContain("Güncel Kaynak Kesiti");

        // Eski rapor detayında uyarı bandı görünür, sayılar 325.000 TL olarak donmuş kalır!
        expect(rendered.oldDetailHtml).toContain('data-testid="report-superseded-banner"');
        expect(rendered.oldDetailHtml).toContain("Eski Kesit · Yeni Veri Yüklendi");
        expect(rendered.oldDetailHtml).toContain("325.000");
        expect(rendered.oldDetailHtml).toContain(`/data/imports/${wb1Id}`);

        // Yeni rapor detayında Güncel Kaynak Kesiti görünür ve kasa 500.000 TL'dir (325k + 175k)
        expect(rendered.newDetailHtml).not.toContain('data-testid="report-superseded-banner"');
        expect(rendered.newDetailHtml).toContain("Güncel Kaynak Kesiti");
        expect(rendered.newDetailHtml).toContain("500.000");

        // Drill-down rotalarının tamamı gerçek ve PAGE_GUARDED_ROUTES kapsamındadır (/treasury kırık rotası yok!)
        for (const expectedHref of [
          "/payments/items",
          "/finance/maturities",
          "/finance/invoices",
          "/cashflow/13-week",
          "/finance/bank",
        ]) {
          expect(rendered.oldDetailHtml).toContain(`href="${expectedHref}"`);
          expect(rendered.briefingHtml).toContain(`href="${expectedHref}"`);
          expect(PAGE_GUARDED_ROUTES.includes(stripQueryAndHash(expectedHref))).toBe(true);
        }
        expect(rendered.briefingHtml).toContain('href="/finance/treasury"');
        expect(rendered.briefingHtml).not.toContain('href="/treasury"');
        expect(rendered.tasksHtml).toContain("Görevler");

        // Eski raporun tekrar ihracı yeni veriye rağmen BYTE-BİREBİR aynı SHA-256 üretir!
        const export1AfterNewImport = await runAsUser(
          actors.finance_manager,
          async () => {
            const csvRes = await exportReportGet(
              new Request(`http://localhost/api/reports/${snap1.bp1Id}/export?format=csv`),
              { params: Promise.resolve({ reportId: snap1.bp1Id }) },
            );
            const xlsxRes = await exportReportGet(
              new Request(`http://localhost/api/reports/${snap1.bp1Id}/export?format=xlsx`),
              { params: Promise.resolve({ reportId: snap1.bp1Id }) },
            );
            const htmlRes = await exportReportGet(
              new Request(`http://localhost/api/reports/${snap1.bp1Id}/export?format=html`),
              { params: Promise.resolve({ reportId: snap1.bp1Id }) },
            );
            expect(csvRes.headers.get("X-Report-Freshness")).toBe("superseded");
            expect(csvRes.headers.get("X-Snapshot-Source")).toBe("frozen");
            return {
              csvText: await csvRes.text(),
              csvSha: csvRes.headers.get("X-Export-Sha256"),
              xlsxBytes: Buffer.from(await xlsxRes.arrayBuffer()),
              xlsxSha: xlsxRes.headers.get("X-Export-Sha256"),
              htmlText: await htmlRes.text(),
              htmlSha: htmlRes.headers.get("X-Export-Sha256"),
            };
          },
          defaultEntityId,
        );

        expect(export1AfterNewImport.csvSha).toBe(export1.csvSha);
        expect(export1AfterNewImport.csvText).toBe(export1.csvText);
        expect(export1AfterNewImport.xlsxSha).toBe(export1.xlsxSha);
        expect(Buffer.compare(export1AfterNewImport.xlsxBytes, export1.xlsxBytes)).toBe(0);
        expect(export1AfterNewImport.htmlSha).toBe(export1.htmlSha);
        expect(export1AfterNewImport.htmlText).toBe(export1.htmlText);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "5. RES-F32-01: loadOvernightDeltaAttribution (a) tek-döviz TRY + ilgisiz EUR NULL açılış + own_transfer, (b) çoklu-döviz TCMB kurlu konsolide ve (c) FIN-03 eksik açılış durumlarını 0.00 kuruş farkla doğrular",
      async () => {
        const TODAY = "2026-12-06";
        let eurAccountId = "";

        const client = await adminPool.connect();
        try {
          await client.query("begin");
          const caTry1 = await client.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
             values ('F62 Delta Garanti TRY', 'bank_account', 'TRY', 500000.00, true, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          const caTry2 = await client.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
             values ('F62 Delta İşBank TRY', 'bank_account', 'TRY', 200000.00, true, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          const caUsd = await client.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
             values ('F62 Delta Garanti USD', 'bank_account', 'USD', 10000.00, true, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          const caEur = await client.query<{ id: string }>(
            `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
             values ('F62 Delta YKredi EUR (FIN-03)', 'bank_account', 'EUR', null, true, $1::uuid) returning id::text as id`,
            [defaultEntityId],
          );
          eurAccountId = caEur.rows[0]!.id;

          for (const id of [caTry1.rows[0]!.id, caTry2.rows[0]!.id, caUsd.rows[0]!.id, eurAccountId]) {
            await client.query(
              `insert into public.bank_accounts (cash_account_id, bank_name) values ($1::uuid, 'Banka')`,
              [id],
            );
          }

          // Banka hareketleri (2026-12-06): +180.000 TRY tahsilat, -65.000 TRY ödeme, -40.000/+40.000 TRY own_transfer, +2.000 USD tahsilat
          await client.query(
            `insert into public.bank_transactions (bank_account_id, txn_date, amount, currency, description, counterparty_name_raw, status, transaction_kind, dedupe_hash, legal_entity_id)
             values
               ($1::uuid, '2026-12-06'::date, 180000.00, 'TRY', 'Tahsilat EFT', 'Müşteri A', 'unmatched', 'standard', 'f62-d-1', $4::uuid),
               ($1::uuid, '2026-12-06'::date, -65000.00, 'TRY', 'Tedarik EFT', 'Tedarikçi B', 'unmatched', 'standard', 'f62-d-2', $4::uuid),
               ($1::uuid, '2026-12-06'::date, -40000.00, 'TRY', 'İç Virman Çıkış', 'Kendi Hesabımız', 'unmatched', 'own_transfer', 'f62-d-3', $4::uuid),
               ($2::uuid, '2026-12-06'::date, 40000.00, 'TRY', 'İç Virman Giriş', 'Kendi Hesabımız', 'unmatched', 'own_transfer', 'f62-d-4', $4::uuid),
               ($3::uuid, '2026-12-06'::date, 2000.00, 'USD', 'İhracat Bedeli', 'Global Buyer', 'unmatched', 'standard', 'f62-d-5', $4::uuid)`,
            [caTry1.rows[0]!.id, caTry2.rows[0]!.id, caUsd.rows[0]!.id, defaultEntityId],
          );

          await client.query(
            `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
             values
               ('USD', 'TRY', 34.5000, '2026-12-06'::date, 'tcmb'),
               ('EUR', 'TRY', 37.2000, '2026-12-06'::date, 'tcmb')`,
          );
          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }

        // (a) Tek-döviz TRY çağrısı: ilgisiz EUR NULL açılış TRY deltasını BOZMAZ!
        const tryOnlyDelta = await loadOvernightDeltaAttribution(adminPool, TODAY, {
          currency: "TRY",
        });
        expect(tryOnlyDelta.cashSourceStatus).toBe("COMPLETE");
        expect(tryOnlyDelta.currentAvailableCash).toBe(815_000); // 500k + 200k + 180k - 65k
        expect(tryOnlyDelta.previousAvailableCash).toBe(700_000);
        expect(tryOnlyDelta.realizedBankInflows).toBe(180_000);
        expect(tryOnlyDelta.realizedBankOutflows).toBe(-65_000); // own_transfer 40k hariç!
        expect(tryOnlyDelta.cashDeltaIdentityBalanced).toBe(true);
        expect(tryOnlyDelta.cashDeltaIdentityDiff).toBe(0);

        // (b) Konsolide (multiCurrency) çağrı, EUR opening_balance IS NULL iken -> FIN-03 PARTIAL_MISSING_OPENING (BLANK != ZERO!)
        const consMissingOpening = await loadOvernightDeltaAttribution(adminPool, TODAY, {
          currency: "TRY",
          fxRates: { TRY: 1, USD: 34.5, EUR: 37.2 },
        });
        expect(consMissingOpening.cashSourceStatus).toBe("PARTIAL_MISSING_OPENING");
        expect(consMissingOpening.currentAvailableCash).toBeNull();
        expect(consMissingOpening.deltaAvailableCash).toBeNull();
        expect(consMissingOpening.realizedBankInflows).toBeNull();
        expect(consMissingOpening.realizedBankOutflows).toBeNull();
        expect(consMissingOpening.cashDeltaIdentityBalanced).toBe(false);

        // (c) EUR açılış bakiyesi doğrulandığında (5.000 EUR) konsolide TCMB kurlu delta 0.00 kuruş özdeşliği sağlar!
        await adminPool.query(
          `update public.cash_accounts set opening_balance = 5000.00 where id = $1::uuid`,
          [eurAccountId],
        );

        const expectedConsCurrKurus =
          oraKurus("815000.00") +
          oraConvertForeignToTryKurus("12000.00", "34.5000") + // 10k açılış + 2k tahsilat USD
          oraConvertForeignToTryKurus("5000.00", "37.2000"); // 5k EUR
        const expectedConsInflowKurus =
          oraKurus("180000.00") + oraConvertForeignToTryKurus("2000.00", "34.5000");

        const consVerified = await loadOvernightDeltaAttribution(adminPool, TODAY, {
          currency: "TRY",
          fxRates: { TRY: 1, USD: 34.5, EUR: 37.2 },
        });
        expect(consVerified.cashSourceStatus).toBe("COMPLETE");
        expect(consVerified.currentAvailableCash).toBe(oraToMoneyNumber(expectedConsCurrKurus));
        expect(consVerified.realizedBankInflows).toBe(oraToMoneyNumber(expectedConsInflowKurus));
        expect(consVerified.realizedBankOutflows).toBe(-65_000);
        expect(consVerified.fxAndAdjustmentImpact).toBe(0);
        expect(consVerified.cashDeltaIdentityBalanced).toBe(true);
        expect(consVerified.cashDeltaIdentityDiff).toBe(0);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "6. CSG-04 Tüzel Kişilik (MAS-HQ vs MAS-SUB) Rapor/CSV Yalıtımı ve Görev Yaşam Döngüsü + rowCount===1 Audit Yönetişimi",
      async () => {
        const TODAY = "2026-12-06";

        // İkincil tüzel kişilik (MAS-SUB) oluştur
        const subLeRes = await adminPool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB', 'MAS İkincil Sanayi A.Ş.', '9876543210', 'TRY', false, true)
           on conflict (code) do update
             set name = excluded.name,
                 is_active = true
           returning id::text as id`,
        );
        const subEntityId = subLeRes.rows[0]!.id;

        // HQ için gizli alacak faturası ve rapor üret
        const hqParty = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F62-HQ-OZEL-CARI', 'f62-hq-ozel-cari', 'customer') returning id::text as id`,
        );
        const hqInvRes = await adminPool.query<{ id: string }>(
          `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
           values ($1::uuid, 'F62-HQ-INV-01', 'sales', 'open', '2026-12-01'::date, '2026-12-20'::date, 'TRY', 92000.00, 0, 92000.00, $2::uuid)
           returning id::text as id`,
          [hqParty.rows[0]!.id, defaultEntityId],
        );
        const hqInvoiceId = hqInvRes.rows[0]!.id;

        mockedSessionUser = actors.finance_manager;
        const hqReport = await runAsUser(
          actors.finance_manager,
          async () => generateBoardPackage(getPool(), TODAY, actors.finance_manager.id),
          defaultEntityId,
        );

        // HQ yöneticisi kendi raporunu CSV olarak ihraç edebilir (200)
        const hqCsvRes = await runAsUser(
          actors.finance_manager,
          async () =>
            exportReportGet(
              new Request(`http://localhost/api/reports/${hqReport.id}/export?format=csv`),
              { params: Promise.resolve({ reportId: hqReport.id }) },
            ),
          defaultEntityId,
        );
        expect(hqCsvRes.status).toBe(200);
        const hqCsv = await hqCsvRes.text();
        expect(hqCsv).toContain("92000");

        // MAS-SUB kapsamındaki yönetici HQ raporunu ne listede görebilir ne de CSV/XLSX ihraç edebilir (404, 0 sızıntı!)
        const subLeakCheck = await runAsUser(
          actors.finance_manager,
          async () => {
            const subList = await listReports(getPool());
            const subLoad = await loadReport(getPool(), hqReport.id);
            const subExport = await exportReportGet(
              new Request(`http://localhost/api/reports/${hqReport.id}/export?format=csv`),
              { params: Promise.resolve({ reportId: hqReport.id }) },
            );
            const notExistExport = await exportReportGet(
              new Request("http://localhost/api/reports/99999999-9999-4999-8999-999999999999/export?format=csv"),
              { params: Promise.resolve({ reportId: "99999999-9999-4999-8999-999999999999" }) },
            );
            return {
              subListCount: subList.length,
              subLoad,
              subExportStatus: subExport.status,
              notExistStatus: notExistExport.status,
            };
          },
          subEntityId,
        );
        expect(subLeakCheck.subListCount).toBe(0);
        expect(subLeakCheck.subLoad).toBeUndefined();
        expect(subLeakCheck.subExportStatus).toBe(404);
        expect(subLeakCheck.notExistStatus).toBe(404);

        // ── Görev Oluşturma, Sorumlu Atama, Durum Geçişi, Otomatik Kapama ve Yetki/Şirket Yalıtımı ──
        const taskLifecycle = await runAsUser(
          actors.finance_operator,
          async () => {
            const p = getPool();
            // 1) Manuel görev (faturaya bağlı, autoCloseOnSettlement = true)
            const manualTaskId = await createManualActionItem(
              p,
              {
                title: "F62 HQ Fatura Tahsilat Takibi",
                severity: "high",
                autoCloseOnSettlement: true,
                dueDate: "2026-12-15",
                relatedEntityTable: "invoices",
                relatedEntityId: hqInvoiceId,
              },
              actors.finance_operator.id,
            );
            // 2) Rapordan görev oluşturma
            const reportTaskId = await createReportActionItem(p, hqReport.id, actors.finance_operator.id);
            expect(reportTaskId).toBeTruthy();

            // 3) Kendi oluşturduğu göreve sorumlu ata & durum geçişleri yap
            await assignActionItemOwner(
              p,
              { actionId: manualTaskId, ownerUserId: actors.finance_operator.id },
              actors.finance_operator.id,
            );
            await transitionActionItemStatus(p, manualTaskId, "in_progress", actors.finance_operator.id);
            await transitionActionItemStatus(p, manualTaskId, "blocked", actors.finance_operator.id);
            await transitionActionItemStatus(
              p,
              reportTaskId!,
              "done",
              actors.finance_operator.id,
              "YK raporu incelendi ve onaylandı",
            );
            return { manualTaskId, reportTaskId: reportTaskId! };
          },
          defaultEntityId,
        );

        const auditCountBeforeNegatives = Number(
          (await adminPool.query<{ c: number }>("select count(*)::int as c from public.audit_logs")).rows[0]!.c,
        );

        // Negatif 1: viewer rolü görevi güncelleyemez veya sorumlu atayamaz (FORBIDDEN, 0 audit_logs!)
        await expect(
          runAsUser(
            actors.viewer,
            async () =>
              transitionActionItemStatus(
                getPool(),
                taskLifecycle.manualTaskId,
                "cancelled",
                actors.viewer.id,
              ),
            defaultEntityId,
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Negatif 2: Başka bir finance_operator (secondOperator) başkasının oluşturduğu görevi güncelleyemez (0058 update_own -> FORBIDDEN!)
        await expect(
          runAsUser(
            secondOperator,
            async () =>
              assignActionItemOwner(
                getPool(),
                { actionId: taskLifecycle.manualTaskId, ownerUserId: secondOperator.id },
                secondOperator.id,
              ),
            defaultEntityId,
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Negatif 3: MAS-SUB yöneticisi HQ'ya ait görevi göremez ve güncelleyemez (CSG-04 yalıtımı, 0 audit_logs!)
        const subTasks = await runAsUser(
          actors.finance_manager,
          async () => loadTasksWithOwners(getPool(), { status: "all" }),
          subEntityId,
        );
        expect(subTasks).toHaveLength(0);

        await expect(
          runAsUser(
            actors.finance_manager,
            async () =>
              transitionActionItemStatus(
                getPool(),
                taskLifecycle.manualTaskId,
                "cancelled",
                actors.finance_manager.id,
              ),
            subEntityId,
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        const auditCountAfterNegatives = Number(
          (await adminPool.query<{ c: number }>("select count(*)::int as c from public.audit_logs")).rows[0]!.c,
        );
        expect(auditCountAfterNegatives).toBe(auditCountBeforeNegatives); // Negatif denemelerde 0 audit_logs!

        // Fatura ödendi durumuna geçtiğinde autoCloseSettledActionItems yalnız HQ kapsamındaki görevi otomatik kapatır!
        await adminPool.query(
          `update public.invoices set status = 'paid', paid_amount = gross_amount where id = $1::uuid`,
          [hqInvoiceId],
        );

        // MAS-SUB kapsamında kapanmaya hazır HQ görevi 0 görünür
        const subSettledReady = await runAsUser(
          actors.finance_manager,
          async () => countSettledOpenActionItems(getPool()),
          subEntityId,
        );
        expect(subSettledReady).toBe(0);

        // HQ kapsamında 1 görev hazır görünür ve otomatik kapatılır
        const hqAutoClose = await runAsUser(
          actors.finance_manager,
          async () => {
            const p = getPool();
            const ready = await countSettledOpenActionItems(p);
            expect(ready).toBe(1);
            return autoCloseSettledActionItems(p, actors.finance_manager.id);
          },
          defaultEntityId,
        );
        expect(hqAutoClose.closedCount).toBe(1);
        expect(hqAutoClose.closedIds).toEqual([taskLifecycle.manualTaskId]);

        // Audit izi tam doğrulaması (create_manual_action, create_action_from_report, assign_action_owner, set_action_status, auto_close_settled_action)
        const taskAudits = await adminPool.query<{ action: string; cnt: number }>(
          `select action, count(*)::int as cnt
             from public.audit_logs
            where entity_table = 'action_items'
            group by action`,
        );
        const byAction = new Map(taskAudits.rows.map((r) => [r.action, r.cnt]));
        expect(byAction.get("create_manual_action")).toBe(1);
        expect(byAction.get("create_action_from_report")).toBe(1);
        expect(byAction.get("assign_action_owner")).toBe(1);
        expect(byAction.get("set_action_status")).toBe(3);
        expect(byAction.get("auto_close_settled_action")).toBe(1);
      },
      PG_TIMEOUT_MS,
    );
  },
);
