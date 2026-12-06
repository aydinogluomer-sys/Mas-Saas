/**
 * F6.6 · Arama, Belge ve Kalite + Faz F6 Kapısı — Kapsamlı Doğrulama Süiti (`IMP-F66` / `QA-F6-GATE`).
 *
 * Kapsam:
 *  1. Saf Deterministik Sözleşmeler (`G02 BLANK != ZERO`, `resolveControlSourceHref`, Kanonik KPI & Grafik/Rapor Kaynak Matrisi):
 *     - `documentsToCsv`, `reviewsToCsv`, `auditLogsToCsv`, `archiveRecordsToCsv`, `controlAlertsToCsv`, `qualityFindingsToCsv`
 *       çıktılarında `null -> ""` ve `0 -> "0"` birebirliği,
 *     - `CANONICAL_KPI_DICTIONARY` (13 KPI), `ANALYSES` (7 analiz) ve 7 grafik modelinin kaynağa iniş & `G02` kuralları.
 *  2. Yetkili Arama (`/api/search`) ve Kayıtlı Görünümler (`saved_views`):
 *     - `401` (oturumsuz), `403` (`kiosk_operator`, `0` SQL), `mutationIntent` reddi (`refused: true`, `0` yazım),
 *     - `canSeeRoute` süzgeci (`viewer`/`finance_operator`/`finance_approver` `/system/audit` sonuçlarını görmez, `finance_manager`/`admin` görür),
 *     - `CSG-04` (`MAS-HQ` vs `MAS-SUB`): karşı şirketin fatura, ödeme, çek, kredi, cari, doküman, söz ve denetim kayıtlarında `0` sızıntı,
 *     - `saved_views`: sahiplik RLS, paylaşılan görünümde `CSG-04` yalıtımı, geçersiz UUID ve rota koruması, `audit_logs` izi.
 *  3. Belge Kasası (`/data/documents`, `/api/documents/[documentId]/download`), `FND-08` ve `G12` İzole Yedek & Restore Kanıtı:
 *     - `401` (oturumsuz), `403` (`kiosk_operator`, `0` SQL), `400` (`"------------------------------------"`, `0` SQL / `0` PG `22P02`), `404` (`CSG-04` karşı tüzel kişilik, `0` byte sızıntı),
 *     - `G12`: PDF + XLSX kaynak belgesi yükleme & faturaya bağlama (`linkDocument`), `pg_dump.exe` + CAS kopyası alma,
 *       tamamen ayrı `mas_radar_f66_restored` veritabanı + `<scratch_docs_restored>` dizinine `pg_restore.exe` ile geri yükleme,
 *       restore sonrası `sweepIntegrity` (`missing=0, corrupt=0`) + `/api/documents/[id]/download` (`200`, byte-for-byte aynı `X-Document-Sha256`),
 *       diskteki CAS dosyasında 1 bayt bozulduğunda `sweepIntegrity` (`corrupt=1`) ve indirmede `409 DocumentIntegrityError`.
 *  4. Filtre == Export Kapsamı (`8` yüzey), Kalite/Kontrol -> Kaynak & Görev Bağlantısı, Arşiv Yaşam Döngüsü ve `0`-Yazımlı SSR GET:
 *     - `/data/reviews`, `/system/audit`, `/finance/archive`, `/system/archive`, `/data/documents`, `/data/quality`, `/system/controls`, `/data/sources`
 *       filtreli satır kümesi == CSV satır kümesi (`1:1`),
 *     - Kalite ve kontrol uyarılarının kaynak ekrana ve `/insights/tasks` görevine (`createActionFromReview`, `raiseActionItemForAlert`) bağlanması,
 *     - `archiveRecord` & `restoreRecord`: rol yetkisi, kilitli dönem (`CONFLICT`), `CSG-04` yalıtımı, `documents` (`status='archived'`) ve `audit_logs`,
 *     - Tüm 8 SSR `page.tsx` ekranının `GET` render'ında `0` DB yazımı.
 *  5. **Faz F6 Kapısı (`QA-F6-GATE`)**:
 *     - Tek iş oturumunda Standart Import V2 iş kitabı yükleme + önizleme/commit paritesi + recompute ->
 *       `F6.1` Kanonik KPI & Ana Ekran güncellenmesi (`BigInt` kuruş oracle ile `0` sapma) ->
 *       `F6.2` Sabah CFO Brifingi + Günlük Rapor + YK Paketi (`.xlsx` ZIP determinizmi `Buffer.compare === 0`) ->
 *       `F6.3` Kanıtlı CFO Asistanı (`ask`) + `/api/facts` sorgulama (`0` mali tablo mutasyonu) ->
 *       `F6.4` Hatırlatma planlama + test kanalı makbuzu + `delivery_uncertain` insan çözümü ->
 *       `F6.6` Yetkili `/api/search` ile yeni yüklenen faturaya/cariye iniş, kalite/kontrol uyarısını göreve bağlama ve belge kasası bütünlüğü ->
 *       `F6.5` `JobDispatcher` zaman aşımı / `dead_letter` + `replayJob` kurtarması & `F4.5` Entegrasyon `HTTP 429` / `timeout` tazelik geri bildirimi.
 *
 * Kutsal Kural: `127.0.0.1:5432 / mas_radar_dev` ve canlı `var/documents` ASLA kullanılmaz (`0` sorgu/yazım).
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import ExcelJS from "exceljs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { canSeeRoute, type AppRole } from "@/lib/authz/matrix";

const execFileAsync = promisify(execFile);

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

type ExtendedSessionUser = SessionUser & { legalEntityId?: string | null };
let mockedSessionUser: ExtendedSessionUser | null | undefined = undefined;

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

  const requireApiSession: typeof actual.requireApiSession = async () => {
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.requireApiSession();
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
    getRequestUser,
    requireApiSession,
    requireSession,
    requireActionPermission,
  };
});

import DocumentsPage from "@/app/(dashboard)/data/documents/page";
import QualityPage from "@/app/(dashboard)/data/quality/page";
import ReviewsPage from "@/app/(dashboard)/data/reviews/page";
import { bulkUpdateReviewStatusAction } from "@/app/(dashboard)/data/reviews/actions";
import SourcesPage from "@/app/(dashboard)/data/sources/page";
import FinanceArchivePage from "@/app/(dashboard)/finance/archive/page";
import {
  applySavedViewAction,
  deleteSavedViewAction,
  saveCurrentViewAction,
} from "@/app/(dashboard)/saved-views-actions";
import SystemArchivePage from "@/app/(dashboard)/system/archive/page";
import AuditPage from "@/app/(dashboard)/system/audit/page";
import ControlsPage from "@/app/(dashboard)/system/controls/page";
import { GET as downloadDocumentGet } from "@/app/api/documents/[documentId]/download/route";
import { GET as getFactsRoute } from "@/app/api/facts/route";
import { GET as searchGet } from "@/app/api/search/route";
import {
  capacityModel,
  cashTrendModel,
  debtServiceModel,
  incomeExpenseModel,
  metricHistoryModel,
  paymentPressureModel,
  profitabilityModel,
} from "@/lib/analytics/models";
import { ANALYSES, lineageOf } from "@/lib/analytics/registry";
import {
  archiveRecord,
  archiveRecordsToCsv,
  listArchive,
  restoreRecord,
} from "@/lib/archive/engine";
import { ask } from "@/lib/assistant/engine";
import { generateCfoBriefing } from "@/lib/briefing/engine";
import {
  controlAlertsToCsv,
  filterControlAlerts,
  loadAlerts,
  raiseActionItemForAlert,
  raiseAlert,
  setAlertStatus,
} from "@/lib/controls/engine";
import { resolveControlSourceHref } from "@/lib/controls/rules";
import { createActionFromReview, loadDataQualityCenter } from "@/lib/data-quality/engine";
import {
  auditLogsToCsv,
  filterQualityBlockers,
  loadFilteredAuditLogs,
  loadFilteredReviews,
  loadFilteredSourceWorkbooks,
  qualityFindingsToCsv,
  reviewsToCsv,
  sourceWorkbooksToCsv,
} from "@/lib/data-quality/filtered-exports";
import { getPool, runAsUser } from "@/lib/db";
import {
  documentsForEntity,
  documentsToCsv,
  filterDocuments,
  linkDocument,
  listDocuments,
  loadVerifiedDocumentDownload,
  sweepIntegrity,
  uploadValidatedDocument,
} from "@/lib/documents/engine";
import { storagePathFor } from "@/lib/documents/storage";
import { loadOverviewPrimary } from "@/lib/home/overview-snapshot";
import {
  DATA_SHEETS,
  META_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
} from "@/lib/importers/v2/contract";
import { runPostImportRecomputeChain } from "@/lib/importers/v2/recompute-receipt";
import {
  confirmImport,
  previewImport,
  verifyPreviewCommitParity,
} from "@/lib/importers/v2/service";
import { formatIntegrationFreshness } from "@/lib/integrations/cross-source-guards";
import {
  createConnection,
  enqueueSync,
  listConnections,
  runSyncJob,
} from "@/lib/integrations/engine";
import { mockHttpClient } from "@/lib/integrations/types";
import { JobDispatcher } from "@/lib/jobs/dispatcher";
import { claimNextJob, enqueueJob, loadJobWithResult, replayJob } from "@/lib/jobs/queue";
import { loadCanonicalKpis } from "@/lib/metrics/canonical-kpis";
import { CANONICAL_KPI_DICTIONARY, CANONICAL_KPI_LIST } from "@/lib/metrics/kpi-dictionary";
import { dispatchPending, scheduleReminders } from "@/lib/reminders/engine";
import {
  claimAndDispatchOutbox,
  enqueueOutboxNotification,
  listOutboxDeliveries,
  resolveOutboxDeliveryByHuman,
} from "@/lib/reminders/outbox";
import { createTestReceiptTransport } from "@/lib/reminders/transport";
import { buildBoardPackExcelBuffer, loadBoardFinancialPackage } from "@/lib/reports/board-pack";
import { generateBoardPackage, generateDaily, loadReport } from "@/lib/reports/engine";
import {
  defaultViewFor,
  deleteView,
  listSavedViews,
  saveView,
} from "@/lib/ui/saved-views";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BAĞIMSIZ SAF `BigInt` KURUŞ, SHA-256 VE CSV AYRIŞTIRICI ORACLE'I
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_100 = BigInt(100);

function oraKurus(amount: string | number): bigint {
  const s = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [w = "0", fRaw = ""] = clean.split(".");
  const f = (fRaw + "00").slice(0, 2);
  const abs = BigInt(w) * BI_100 + BigInt(f);
  return neg ? -abs : abs;
}

function oraToMoney(kurus: bigint): number {
  const neg = kurus < BigInt(0);
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = String(abs % BI_100).padStart(2, "0");
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac}`);
}

function oracleSha256Hex(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function parseSemicolonCsv(csv: string): string[][] {
  const clean = csv.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ";") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

function makeFormData(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    fd.set(k, v);
  }
  return fd;
}

async function buildCustomV2WorkbookBuffer(
  sheetsData: Record<string, Array<Record<string, unknown>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const fixed = new Date(Date.UTC(2026, 11, 1));
  wb.created = fixed;
  wb.modified = fixed;

  for (const spec of DATA_SHEETS) {
    const ws = wb.addWorksheet(spec.name);
    ws.addRow(spec.columns.map((c) => c.header));
    for (const row of sheetsData[spec.name] ?? []) {
      ws.addRow(spec.columns.map((c) => (c.key in row ? (row[c.key] as ExcelJS.CellValue) : null)));
    }
  }

  const meta = wb.addWorksheet(META_SHEET);
  meta.state = "veryHidden";
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  meta.addRow(["template_id", TEMPLATE_ID]);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

const RAW_CANDIDATE_DB_URL =
  process.env.TEST_DATABASE_URL?.trim() ||
  process.env.VERIFY_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "";

const DISPOSABLE_F66_DB_URL = (() => {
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

const describePg = DISPOSABLE_F66_DB_URL ? describe : describe.skip;
const PG_TIMEOUT_MS = Math.max(SUBPROCESS_TEST_TIMEOUT_MS, 120_000);

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf Deterministik Kontroller (G02 CSV Paritesi, Kontrol Kaynak Href & Matris)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F6.6 & F6 Gate · Saf Deterministik Sözleşmeler (G02 CSV, Kontrol Kaynak Href & Grafik/KPI Matrisi)", () => {
  it("1. Tüm F6.6 CSV dışa aktarıcıları G02 BLANK != ZERO kuralını (null -> '', 0 -> '0') ve kontrol kaynak rotalarını korur", () => {
    // a) Documents CSV: null vs 0
    const docsCsv = parseSemicolonCsv(
      documentsToCsv([
        {
          id: "00000000-0000-4000-8000-000000000001",
          title: "Sıfır Tutarlı Bedelsiz Sözleşme",
          docType: "contract",
          tags: [],
          status: "active",
          versionCount: 1,
          currentVersion: 1,
          originalFilename: "bedelsiz.pdf",
          fileSha256: "a".repeat(64),
          byteSize: 0,
          mimeType: "application/pdf",
          uploadedAt: "2026-12-06 10:00",
          storageBackend: "local_cas",
          extractedMetadata: { detectedAmount: 0 },
        },
        {
          id: "00000000-0000-4000-8000-000000000002",
          title: "Tutarı Bilinmeyen Taslak",
          docType: "other",
          tags: [],
          status: "active",
          versionCount: 0,
          currentVersion: null,
          originalFilename: null,
          fileSha256: null,
          byteSize: null,
          mimeType: null,
          uploadedAt: null,
          storageBackend: "local_cas",
          extractedMetadata: null,
        },
      ]),
    );
    expect(docsCsv).toHaveLength(3);
    expect(docsCsv[1]![8]).toBe("0"); // byteSize = 0 -> "0"
    expect(docsCsv[1]![9]).toBe("0"); // detectedAmount = 0 -> "0"
    expect(docsCsv[2]![6]).toBe(""); // currentVersion = null -> ""
    expect(docsCsv[2]![8]).toBe(""); // byteSize = null -> ""
    expect(docsCsv[2]![9]).toBe(""); // detectedAmount = null -> ""

    // b) Reviews CSV: row_index 0 vs null
    const revCsv = parseSemicolonCsv(
      reviewsToCsv([
        {
          id: "00000000-0000-4000-8000-000000000011",
          workbook_id: "00000000-0000-4000-8000-000000000091",
          workbook_name: "wb.xlsx",
          sheet_id: null,
          sheet_name: "01_ODEMELER",
          row_index: 0,
          issue_type: "header_check",
          severity: "low",
          message: "Satır 0 kontrolü",
          status: "open",
          source_href: "/data/imports/00000000-0000-4000-8000-000000000091/reviews",
        },
        {
          id: "00000000-0000-4000-8000-000000000012",
          workbook_id: "00000000-0000-4000-8000-000000000091",
          workbook_name: "wb.xlsx",
          sheet_id: null,
          sheet_name: null,
          row_index: null,
          issue_type: "month_gap",
          severity: "high",
          message: "Genel kitap uyarısı",
          status: "open",
          source_href: "/data/imports/00000000-0000-4000-8000-000000000091/reviews",
        },
      ]),
    );
    expect(revCsv[1]![3]).toBe("0");
    expect(revCsv[2]![2]).toBe("");
    expect(revCsv[2]![3]).toBe("");

    // c) Controls, Quality, Audit, Archive CSVs: null -> "", 0 -> "0"
    const ctrlCsv = parseSemicolonCsv(
      controlAlertsToCsv([
        {
          id: "00000000-0000-4000-8000-000000000021",
          checkCode: "iban_changed",
          severity: "critical",
          subjectTable: "parties",
          subjectId: "00000000-0000-4000-8000-000000000031",
          subjectLabel: "Akon",
          sourceHref: "/finance/counterparties?party=00000000-0000-4000-8000-000000000031",
          title: "IBAN değişti",
          detail: null,
          ruleCodes: ["iban_changed"],
          anomalyScore: 0,
          amount: null,
          currency: "TRY",
          status: "open",
          snoozeUntil: null,
          firstSeenAt: "2026-12-06T00:00:00Z",
          occurrenceCount: 1,
          actionItemId: null,
          resolutionNote: null,
        },
      ]),
    );
    expect(ctrlCsv[1]![5]).toBe("0"); // anomalyScore = 0 -> "0"
    expect(ctrlCsv[1]![6]).toBe(""); // amount = null -> ""
    expect(ctrlCsv[1]![10]).toBe(""); // actionItemId = null -> ""

    const qualCsv = parseSemicolonCsv(
      qualityFindingsToCsv([], [
        {
          key: "bank_102",
          title: "102 Banka",
          tdhpCodes: "100 / 102",
          subledgerTry: null,
          glLedgerTry: 0,
          deltaTry: null,
          aligned: false,
          sourceHref: "/finance/bank",
        },
      ]),
    );
    expect(qualCsv[1]![5]).toBe(""); // subledgerTry = null -> ""
    expect(qualCsv[1]![6]).toBe("0"); // glLedgerTry = 0 -> "0"
    expect(qualCsv[1]![7]).toBe(""); // deltaTry = null -> ""

    const auditCsv = parseSemicolonCsv(
      auditLogsToCsv([
        {
          id: "00000000-0000-4000-8000-000000000041",
          actor: "admin",
          action: "create_document",
          entityTable: "documents",
          entityId: null,
          entityLabel: "documents",
          createdAt: "2026-12-06 10:00",
          beforeJson: null,
          afterJson: '{"version":0}',
        },
      ]),
    );
    expect(auditCsv[1]![4]).toBe(""); // entityId = null -> ""
    expect(auditCsv[1]![5]).toBe(""); // beforeJson = null -> ""
    expect(auditCsv[1]![6]).toBe('{"version":0}');

    const archCsv = parseSemicolonCsv(
      archiveRecordsToCsv([
        {
          entityTable: "invoices",
          id: "00000000-0000-4000-8000-000000000051",
          label: "INV-01",
          archivedAt: "2026-12-06 11:00",
          reason: null,
          sourceLinked: false,
          restoreHref: "/finance/archive",
        },
      ]),
    );
    expect(archCsv[1]![4]).toBe(""); // reason = null -> ""
    expect(archCsv[1]![5]).toBe("0"); // sourceLinked = false -> 0 -> "0"

    // d) Control source href mapping
    const sampleUuid = "11111111-2222-4333-8444-555555555555";
    expect(resolveControlSourceHref("duplicate_invoice", "invoices", sampleUuid)).toBe(
      `/finance/invoices?invoice=${sampleUuid}`,
    );
    expect(resolveControlSourceHref("large_payment", "payment_instances", sampleUuid)).toBe(
      `/payments/calendar?instance=${sampleUuid}`,
    );
    expect(resolveControlSourceHref("unmatched_bank_txn_aged", "bank_transactions", sampleUuid)).toBe(
      `/finance/bank?txn=${sampleUuid}`,
    );
    expect(resolveControlSourceHref("closed_period_mutation")).toBe("/cashflow/close");
    expect(resolveControlSourceHref("missing_source_document")).toBe("/data/documents");

    // e) Canonical KPI & Chart Source Matrix structural completeness
    expect(CANONICAL_KPI_LIST).toHaveLength(13);
    for (const entry of CANONICAL_KPI_LIST) {
      expect(CANONICAL_KPI_DICTIONARY[entry.key]).toBeDefined();
      expect(entry.drillDownHref.startsWith("/")).toBe(true);
      expect(entry.nullVsZeroRule.length).toBeGreaterThan(5);
      expect(entry.currencyPolicy.length).toBeGreaterThan(3);
    }
    expect(Object.keys(ANALYSES)).toHaveLength(7);
    expect(lineageOf("pareto_concentration")).toContain("invoices");
    expect(lineageOf("cash_bridge")).toContain("cashflow_months");
    expect(lineageOf("working_capital_decomposition")).toContain("working_capital_metrics");

    const asOf = "2026-12-06";
    const ct = cashTrendModel(
      [{ monthStart: "2026-12-01", opening: null, income: 0, expense: 0, closing: 0 }],
      asOf,
    );
    expect(ct.series[0]!.points[0]!.value).toBeNull();
    expect(ct.series[1]!.points[0]!.value).toBe(0);
    expect(incomeExpenseModel([], asOf).sourceHref).toBe("/data/sources");
    expect(paymentPressureModel([], asOf).sourceHref).toBe("/payments/items");
    expect(debtServiceModel([], asOf).sourceHref).toBe("/finance/maturities");
    expect(capacityModel([], asOf).sourceHref).toBe("/production/capacity");
    expect(profitabilityModel([{ part_code: "P-1", part_name: "Parça", margin_rate: null }], asOf).series[0]!.points[0]!.value).toBeNull();
    expect(metricHistoryModel([], "Tarihçe", "currency", asOf).sourceHref).toBe("/system/audit");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PostgreSQL 16.14 + CAS Kasa Entegrasyon & Faz F6 Kapısı Doğrulaması
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg("F6.6 & Faz F6 Kapısı · Canlı PG16 (mas_radar_app) Entegrasyon, G12 Restore & CFO Oturumu", () => {
  let ownerPool: Pool;
  let primaryDocsDir = "";
  let backupScratchDir = "";
  let restoredDocsDir = "";

  let hqEntityId = "";
  let subEntityId = "";
  let adminUser: ExtendedSessionUser;
  let managerUser: ExtendedSessionUser;
  let operatorA: ExtendedSessionUser;
  let operatorB: ExtendedSessionUser;
  let viewerUser: ExtendedSessionUser;
  let subManagerUser: ExtendedSessionUser;
  let kioskUser: ExtendedSessionUser;

  beforeAll(async () => {
    const ownerUrl = ownerDatabaseUrl()!;
    const dbName = databaseNameFromUrl(ownerUrl);
    if (!dbName || dbName === "mas_radar_dev" || !isDisposableDatabaseName(dbName)) {
      throw new Error(`Güvenlik durdurması: harcanabilir olmayan DB hedefi (${String(dbName)})`);
    }

    ownerPool = new Pool({ connectionString: ownerUrl, max: 6 });
    primaryDocsDir = await mkdtemp(path.join(os.tmpdir(), "mas-f66-docs-primary-"));
    backupScratchDir = await mkdtemp(path.join(os.tmpdir(), "mas-f66-backup-"));
    restoredDocsDir = await mkdtemp(path.join(os.tmpdir(), "mas-f66-docs-restored-"));
    process.env.MAS_DOCUMENT_STORAGE_ROOT = primaryDocsDir;

    // 1) Tüzel kişilikler: MAS-HQ (varsayılan) ve MAS-SUB (ikincil tüzel kişilik)
    const hqRes = await ownerPool.query<{ id: string }>(
      `select id::text as id from public.legal_entities where is_default = true limit 1`,
    );
    if (hqRes.rowCount && hqRes.rows[0]?.id) {
      hqEntityId = hqRes.rows[0].id;
    } else {
      const insHq = await ownerPool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-HQ', 'MAS Ana Merkez A.Ş.', '1111111114', 'TRY', true, true)
         returning id::text as id`,
      );
      hqEntityId = insHq.rows[0]!.id;
    }

    const insSub = await ownerPool.query<{ id: string }>(
      `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
       values ('MAS-SUB', 'MAS İkincil İmalat A.Ş.', '2222222226', 'TRY', false, true)
       on conflict (code) do update set is_active = true
       returning id::text as id`,
    );
    subEntityId = insSub.rows[0]!.id;

    // 2) Test aktörleri (5 standart katman + ikincil şirket müdürü + kiosk_operator)
    const mkActor = async (
      username: string,
      displayName: string,
      role: AppRole,
      legalEntityId: string,
    ): Promise<ExtendedSessionUser> => {
      const r = await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ($1, 'argon2-test-hash-not-used', $2, $3, true, false)
         on conflict (username) do update set role = excluded.role, is_active = true
         returning id::text as id`,
        [username, displayName, role],
      );
      const id = r.rows[0]!.id;
      await ownerPool.query(
        `insert into public.user_legal_entities (user_id, legal_entity_id)
         values ($1::uuid, $2::uuid)
         on conflict do nothing`,
        [id, legalEntityId],
      );
      return { id, username, displayName, role, legalEntityId };
    };

    adminUser = await mkActor("f66_admin", "F66 Yönetici", "admin", hqEntityId);
    managerUser = await mkActor("f66_manager", "F66 Finans Müdürü", "finance_manager", hqEntityId);
    operatorA = await mkActor("f66_op_a", "F66 Operatör A", "finance_operator", hqEntityId);
    operatorB = await mkActor("f66_op_b", "F66 Operatör B", "finance_operator", hqEntityId);
    viewerUser = await mkActor("f66_viewer", "F66 İzleyici", "viewer", hqEntityId);
    subManagerUser = await mkActor("f66_sub_mgr", "F66 SUB Müdürü", "finance_manager", subEntityId);
    kioskUser = {
      id: "00000000-0000-4000-8000-000000009991",
      username: "f66_kiosk",
      displayName: "F66 Kiosk Operatörü",
      role: "kiosk_operator" as unknown as AppRole,
      legalEntityId: hqEntityId,
    };
  }, PG_TIMEOUT_MS);

  beforeEach(() => {
    mockedSessionUser = undefined;
    mockRevalidatePath.mockClear();
    mockRedirect.mockClear();
    mockNotFound.mockClear();
    process.env.MAS_DOCUMENT_STORAGE_ROOT = primaryDocsDir;
  });

  afterAll(async () => {
    await getPool().end().catch(() => {});
    await ownerPool?.end().catch(() => {});
    if (primaryDocsDir) await rm(primaryDocsDir, { recursive: true, force: true }).catch(() => {});
    if (backupScratchDir) await rm(backupScratchDir, { recursive: true, force: true }).catch(() => {});
    if (restoredDocsDir) await rm(restoredDocsDir, { recursive: true, force: true }).catch(() => {});
  }, PG_TIMEOUT_MS);

  it(
    "2. /api/search & Saved Views: 401/403 (kiosk_operator), mutasyon reddi (0 yazım), canSeeRoute süzgeci ve CSG-04 tüzel kişilik yalıtımı (0 sızıntı)",
    async () => {
      // a) 401 unauthenticated & 403 kiosk_operator
      mockedSessionUser = null;
      const res401 = await searchGet(new Request("http://localhost/api/search?q=fatura"));
      expect(res401.status).toBe(401);

      mockedSessionUser = kioskUser;
      const res403 = await searchGet(new Request("http://localhost/api/search?q=fatura"));
      expect(res403.status).toBe(403);

      // b) Mutation intent refusal -> 200 refused: true, 0 audit_logs writes
      const auditBeforeMut = Number(
        (await ownerPool.query(`select count(*)::int as n from public.audit_logs`)).rows[0].n,
      );
      mockedSessionUser = operatorA;
      const resMut = await runAsUser(
        { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
        async () =>
          searchGet(new Request("http://localhost/api/search?q=bu+faturayi+sil+ve+odemeyi+onayla")),
      );
      expect(resMut.status).toBe(200);
      const mutBody = (await resMut.json()) as { refused: boolean; hits: unknown[] };
      expect(mutBody.refused).toBe(true);
      expect(mutBody.hits).toEqual([]);
      const auditAfterMut = Number(
        (await ownerPool.query(`select count(*)::int as n from public.audit_logs`)).rows[0].n,
      );
      expect(auditAfterMut).toBe(auditBeforeMut);

      // c) Seed distinct MAS-HQ vs MAS-SUB records across entities
      const token = "CSG04SRCH";
      const hq = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => {
          const pool = getPool();
          const p = await pool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ($1, $2, 'customer') returning id::text as id`,
            [`${token} HQ Merkez Müşteri`, `${token.toLowerCase()} hq merkez musteri`],
          );
          const partyId = p.rows[0]!.id;
          await pool.query(
            `insert into public.audit_logs (actor, action, entity_table, entity_id, after_data)
             values ($1::uuid, 'create_party', 'parties', $2::uuid, '{"scope":"HQ"}'::jsonb)`,
            [managerUser.id, partyId],
          );
          const inv = await pool.query<{ id: string }>(
            `insert into public.invoices
               (party_id, direction, invoice_no, issue_date, due_date, net_amount, tax_amount, gross_amount, currency, status, legal_entity_id)
             values ($1::uuid, 'sales', $2, '2026-12-01', '2026-12-20', 50000, 10000, 60000, 'TRY', 'open', $3::uuid)
             returning id::text as id`,
            [partyId, `${token}-HQ-INV-01`, hqEntityId],
          );
          const chk = await pool.query<{ id: string }>(
            `insert into public.checks (direction, serial_no, counterparty_label, maturity_date, amount, currency, status, legal_entity_id)
             values ('outflow', $1, 'HQ Lehtar', '2026-12-25', -25000, 'TRY', 'planned', $2::uuid)
             returning id::text as id`,
            [`${token}-HQ-CHK-01`, hqEntityId],
          );
          const ln = await pool.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, status, legal_entity_id)
             values ($1, 300000, 'TRY', 'active', $2::uuid) returning id::text as id`,
            [`${token} HQ Yatırım Kredisi`, hqEntityId],
          );
          const pdfBytes = Buffer.from(`%PDF-1.4\n% ${token} HQ Belge\n1 0 obj\n<<>>\nendobj\n%%EOF\n`);
          const docUp = await uploadValidatedDocument(
            pool,
            {
              title: `${token} HQ Sözleşme`,
              docType: "contract",
              bytes: pdfBytes,
              mimeType: "application/pdf",
              originalFilename: "hq-contract.pdf",
              entityTable: "invoices",
              entityId: inv.rows[0]!.id,
            },
            managerUser.id,
          );
          return {
            partyId,
            invoiceId: inv.rows[0]!.id,
            checkId: chk.rows[0]!.id,
            loanId: ln.rows[0]!.id,
            docId: docUp.documentId,
          };
        },
      );

      const subSeeded = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () => {
          const pool = getPool();
          const p = await pool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ($1, $2, 'customer') returning id::text as id`,
            [`${token} SUB İmalat Müşteri`, `${token.toLowerCase()} sub imalat musteri`],
          );
          const partyId = p.rows[0]!.id;
          await pool.query(
            `insert into public.audit_logs (actor, action, entity_table, entity_id, after_data)
             values ($1::uuid, 'create_party', 'parties', $2::uuid, '{"scope":"SUB"}'::jsonb)`,
            [subManagerUser.id, partyId],
          );
          const inv = await pool.query<{ id: string }>(
            `insert into public.invoices
               (party_id, direction, invoice_no, issue_date, due_date, net_amount, tax_amount, gross_amount, currency, status, legal_entity_id)
             values ($1::uuid, 'sales', $2, '2026-12-02', '2026-12-22', 20000, 4000, 24000, 'TRY', 'open', $3::uuid)
             returning id::text as id`,
            [partyId, `${token}-SUB-INV-01`, subEntityId],
          );
          const pdfBytes = Buffer.from(`%PDF-1.4\n% ${token} SUB Belge\n1 0 obj\n<<>>\nendobj\n%%EOF\n`);
          const docUp = await uploadValidatedDocument(
            pool,
            {
              title: `${token} SUB Sözleşme`,
              docType: "contract",
              bytes: pdfBytes,
              mimeType: "application/pdf",
              originalFilename: "sub-contract.pdf",
              entityTable: "invoices",
              entityId: inv.rows[0]!.id,
            },
            subManagerUser.id,
          );
          return { partyId, invoiceId: inv.rows[0]!.id, docId: docUp.documentId };
        },
      );

      // d) Search under MAS-SUB -> sees ONLY MAS-SUB hits, ZERO MAS-HQ hits!
      mockedSessionUser = subManagerUser;
      const subSearchRes = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () => searchGet(new Request(`http://localhost/api/search?q=${token}`)),
      );
      expect(subSearchRes.status).toBe(200);
      const subSearchJson = (await subSearchRes.json()) as {
        hits: Array<{ id: string; entityKey: string; href: string; title: string }>;
      };
      const subIds = new Set(subSearchJson.hits.map((h) => h.id));
      expect(subIds.has(subSeeded.partyId)).toBe(true);
      expect(subIds.has(subSeeded.invoiceId)).toBe(true);
      expect(subIds.has(subSeeded.docId)).toBe(true);
      expect(subIds.has(hq.partyId)).toBe(false);
      expect(subIds.has(hq.invoiceId)).toBe(false);
      expect(subIds.has(hq.checkId)).toBe(false);
      expect(subIds.has(hq.loanId)).toBe(false);
      expect(subIds.has(hq.docId)).toBe(false);

      // Search under MAS-HQ -> sees MAS-HQ party, invoice, check, loan, doc, and ZERO MAS-SUB hits!
      mockedSessionUser = managerUser;
      const hqSearchRes = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => searchGet(new Request(`http://localhost/api/search?q=${token}`)),
      );
      expect(hqSearchRes.status).toBe(200);
      const hqSearchJson = (await hqSearchRes.json()) as {
        hits: Array<{ id: string; entityKey: string; href: string }>;
      };
      const hqIds = new Set(hqSearchJson.hits.map((h) => h.id));
      expect(hqIds.has(hq.partyId)).toBe(true);
      expect(hqIds.has(hq.invoiceId)).toBe(true);
      expect(hqIds.has(hq.checkId)).toBe(true);
      expect(hqIds.has(hq.loanId)).toBe(true);
      expect(hqIds.has(hq.docId)).toBe(true);
      expect(hqIds.has(subSeeded.partyId)).toBe(false);
      expect(hqIds.has(subSeeded.invoiceId)).toBe(false);
      expect(hqIds.has(subSeeded.docId)).toBe(false);

      // e) Search under MAS-HQ + role route filter (viewer vs finance_manager on /system/audit)
      mockedSessionUser = viewerUser;
      const viewerAuditSearch = await runAsUser(
        { id: viewerUser.id, role: viewerUser.role, legalEntityId: hqEntityId },
        async () => searchGet(new Request("http://localhost/api/search?q=create_document")),
      );
      const viewerAuditJson = (await viewerAuditSearch.json()) as {
        hits: Array<{ entityKey: string; href: string }>;
      };
      expect(canSeeRoute("viewer", "/system/audit")).toBe(false);
      expect(viewerAuditJson.hits.some((h) => h.entityKey === "audit_logs")).toBe(false);

      mockedSessionUser = managerUser;
      const mgrAuditSearch = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => searchGet(new Request("http://localhost/api/search?q=create_document")),
      );
      const mgrAuditJson = (await mgrAuditSearch.json()) as {
        hits: Array<{ entityKey: string; href: string }>;
      };
      expect(mgrAuditJson.hits.some((h) => h.entityKey === "audit_logs" && h.href.startsWith("/system/audit?entry="))).toBe(true);

      // f) Saved Views: ownership RLS + CSG-04 shared view isolation + audit_logs
      const privateView = await runAsUser(
        { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
        async () =>
          saveView(
            getPool(),
            {
              name: "F66 Özel Görünüm A",
              moduleKey: "invoices",
              filters: { datePreset: "last_30", query: "HQ" },
              isShared: false,
              isDefault: true,
            },
            operatorA.id,
          ),
      );
      const sharedHqView = await runAsUser(
        { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
        async () =>
          saveView(
            getPool(),
            {
              name: "F66 HQ Paylaşılan Görünüm",
              moduleKey: "invoices",
              filters: { datePreset: "this_month", currency: "TRY" },
              isShared: true,
              isDefault: false,
            },
            operatorA.id,
          ),
      );

      // Operator B in HQ sees sharedHqView, NOT privateView, and cannot delete Operator A's view
      const opBViews = await runAsUser(
        { id: operatorB.id, role: operatorB.role, legalEntityId: hqEntityId },
        async () => listSavedViews(getPool(), "invoices", operatorB.id),
      );
      expect(opBViews.some((v) => v.id === sharedHqView.id)).toBe(true);
      expect(opBViews.some((v) => v.id === privateView.id)).toBe(false);

      const opBDeleteAttempt = await runAsUser(
        { id: operatorB.id, role: operatorB.role, legalEntityId: hqEntityId },
        async () => deleteView(getPool(), sharedHqView.id, operatorB.id),
      );
      expect(opBDeleteAttempt).toBe(false);

      // MAS-SUB manager does NOT see HQ's shared view (CSG-04!)
      const subViews = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () => listSavedViews(getPool(), "invoices", subManagerUser.id),
      );
      expect(subViews.some((v) => v.id === sharedHqView.id)).toBe(false);

      // Default view & server action redirect safety + owner delete + audit trail
      const defView = await runAsUser(
        { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
        async () => defaultViewFor(getPool(), "invoices", operatorA.id),
      );
      expect(defView?.id).toBe(privateView.id);

      mockedSessionUser = operatorA;
      await expect(
        runAsUser(
          { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
          async () =>
            applySavedViewAction(
              makeFormData({
                view_id: privateView.id,
                module_key: "invoices",
                base_path: "/system/security", // forbidden for finance_operator -> falls back to "/"
              }),
            ),
        ),
      ).rejects.toThrow(/NEXT_REDIRECT:\/\?/);

      // Invalid UUID on deleteSavedViewAction does not crash with PG 22P02
      await expect(
        runAsUser(
          { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
          async () =>
            deleteSavedViewAction(
              makeFormData({
                view_id: "------------------------------------",
                return_path: "/finance/invoices",
              }),
            ),
        ),
      ).rejects.toThrow(/NEXT_REDIRECT:\/finance\/invoices/);

      // Owner deletes privateView -> true + delete_view audit entry
      const deletedOk = await runAsUser(
        { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
        async () => deleteView(getPool(), privateView.id, operatorA.id),
      );
      expect(deletedOk).toBe(true);
      const svAudit = await ownerPool.query(
        `select action from public.audit_logs where entity_table = 'saved_views' and entity_id = $1::uuid order by created_at asc`,
        [privateView.id],
      );
      expect(svAudit.rows.map((r) => r.action)).toEqual(["save_view", "delete_view"]);

      // Viewer cannot save a view
      mockedSessionUser = viewerUser;
      await expect(
        saveCurrentViewAction(
          makeFormData({ name: "Yasak", module_key: "invoices", return_path: "/finance/invoices" }),
        ),
      ).rejects.toThrow(/yetkiniz yok/i);
    },
    PG_TIMEOUT_MS,
  );

  it(
    "3. FND-08, Belge Kasası CSG-04/RBAC ve G12 İzole Yedek (pg_dump + CAS) -> mas_radar_f66_restored Geri Yükleme & 409 Bozulma Kanıtı",
    async () => {
      // a) FND-08 & RBAC on /api/documents/[documentId]/download
      mockedSessionUser = null;
      const r401 = await downloadDocumentGet(new Request("http://localhost/api/documents/x/download"), {
        params: Promise.resolve({ documentId: "00000000-0000-4000-8000-000000000001" }),
      });
      expect(r401.status).toBe(401);

      mockedSessionUser = kioskUser;
      const r403 = await downloadDocumentGet(new Request("http://localhost/api/documents/x/download"), {
        params: Promise.resolve({ documentId: "00000000-0000-4000-8000-000000000001" }),
      });
      expect(r403.status).toBe(403);

      mockedSessionUser = viewerUser;
      for (const badId of ["------------------------------------", "not-a-uuid", "12345"]) {
        const r400 = await downloadDocumentGet(
          new Request(`http://localhost/api/documents/${badId}/download`),
          { params: Promise.resolve({ documentId: badId }) },
        );
        expect(r400.status).toBe(400);
      }

      // b) Upload PDF + XLSX in MAS-HQ and attach to an HQ invoice
      const pdfPayload = Buffer.from(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% G12-RESTORE-PROOF-PDF-2026\n%%EOF\n",
        "utf8",
      );
      const xlsxWb = new ExcelJS.Workbook();
      xlsxWb.addWorksheet("Kaynak").addRow(["FaturaNo", "TutarTRY"]);
      xlsxWb.getWorksheet("Kaynak")!.addRow(["G12-INV-2026", 148500.25]);
      const xlsxPayload = Buffer.from(await xlsxWb.xlsx.writeBuffer());

      const expectedPdfSha = oracleSha256Hex(pdfPayload);
      const expectedXlsxSha = oracleSha256Hex(xlsxPayload);

      const g12Seed = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => {
          const pool = getPool();
          const party = await pool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('G12 Kurtarma Tedarik A.Ş.', 'g12 kurtarma tedarik a.s.', 'vendor')
             returning id::text as id`,
          );
          const inv = await pool.query<{ id: string }>(
            `insert into public.invoices
               (party_id, direction, invoice_no, issue_date, due_date, net_amount, tax_amount, gross_amount, currency, status)
             values ($1::uuid, 'purchase', 'G12-INV-2026', '2026-12-03', '2026-12-28', 123750.21, 24750.04, 148500.25, 'TRY', 'open')
             returning id::text as id`,
            [party.rows[0]!.id],
          );
          const invoiceId = inv.rows[0]!.id;

          const pdfDoc = await uploadValidatedDocument(
            pool,
            {
              title: "G12 Fatura PDF Kanıtı",
              docType: "invoice_scan",
              tags: ["g12", "fatura"],
              bytes: pdfPayload,
              mimeType: "application/pdf",
              originalFilename: "g12-fatura-kanit.pdf",
              entityTable: "invoices",
              entityId: invoiceId,
              entityLabel: "Fatura G12-INV-2026",
              linkKind: "supporting",
            },
            managerUser.id,
          );

          const xlsxDoc = await uploadValidatedDocument(
            pool,
            {
              title: "G12 Ek Mutabakat Tablosu",
              docType: "report",
              tags: ["g12", "xlsx"],
              bytes: xlsxPayload,
              mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              originalFilename: "g12-mutabakat.xlsx",
            },
            managerUser.id,
          );
          await linkDocument(
            pool,
            {
              documentId: xlsxDoc.documentId,
              entityTable: "invoices",
              entityId: invoiceId,
              entityLabel: "Fatura G12-INV-2026",
              linkKind: "supporting",
            },
            managerUser.id,
          );

          return {
            invoiceId,
            pdfDocId: pdfDoc.documentId,
            pdfStoragePath: pdfDoc.version.storagePath,
            xlsxDocId: xlsxDoc.documentId,
          };
        },
      );

      // c) CSG-04: MAS-SUB cannot see or download MAS-HQ's G12 documents (404, 0 byte leak!)
      mockedSessionUser = subManagerUser;
      const subDownloadAttempt = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () =>
          downloadDocumentGet(
            new Request(`http://localhost/api/documents/${g12Seed.pdfDocId}/download`),
            { params: Promise.resolve({ documentId: g12Seed.pdfDocId }) },
          ),
      );
      expect(subDownloadAttempt.status).toBe(404);
      const subListDocs = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () => listDocuments(getPool(), 100),
      );
      expect(subListDocs.some((d) => d.id === g12Seed.pdfDocId || d.id === g12Seed.xlsxDocId)).toBe(
        false,
      );

      // d) G12 Isolated Backup (`pg_dump.exe` + CAS copy) -> `mas_radar_f66_restored` + `<restoredDocsDir>`
      const ownerUrlObj = new URL(ownerDatabaseUrl()!);
      const pgHost = ownerUrlObj.hostname;
      const pgPort = ownerUrlObj.port || "55466";
      const pgSuperUser = decodeURIComponent(ownerUrlObj.username || "postgres");
      const pgSuperPass = decodeURIComponent(ownerUrlObj.password || "");
      const primaryDbName = databaseNameFromUrl(ownerUrlObj.toString())!;
      const restoredDbName = "mas_radar_f66_restored";

      const pgBinDir = "C:\\MAS\\pgsql16\\bin";
      const pgDumpExe = path.join(pgBinDir, "pg_dump.exe");
      const pgRestoreExe = path.join(pgBinDir, "pg_restore.exe");
      expect(existsSync(pgDumpExe)).toBe(true);
      expect(existsSync(pgRestoreExe)).toBe(true);

      const dumpFilePath = path.join(backupScratchDir, "mas_radar_f66_verify.dump");
      const backupCasDir = path.join(backupScratchDir, "cas_vault");
      const pgEnv = { ...process.env, PGPASSWORD: pgSuperPass };

      let restoredAppPool: Pool | null = null;
      try {
        await execFileAsync(
          pgDumpExe,
          [
            "-h",
            pgHost,
            "-p",
            pgPort,
            "-U",
            pgSuperUser,
            "-Fc",
            "-f",
            dumpFilePath,
            primaryDbName,
          ],
          { env: pgEnv, timeout: 60_000, windowsHide: true },
        );
        await cp(primaryDocsDir, backupCasDir, { recursive: true });

        await ownerPool.query(`drop database if exists ${restoredDbName} with (force)`);
        await ownerPool.query(`create database ${restoredDbName}`);

        await execFileAsync(
          pgRestoreExe,
          [
            "-h",
            pgHost,
            "-p",
            pgPort,
            "-U",
            pgSuperUser,
            "-d",
            restoredDbName,
            "--no-owner",
            dumpFilePath,
          ],
          { env: pgEnv, timeout: 60_000, windowsHide: true },
        );
        await cp(backupCasDir, restoredDocsDir, { recursive: true });

        // Connect low-privilege mas_radar_app to mas_radar_f66_restored and switch CAS root to restoredDocsDir!
        const runtimeUrlObj = new URL(DISPOSABLE_F66_DB_URL!);
        runtimeUrlObj.pathname = `/${restoredDbName}`;
        restoredAppPool = new Pool({ connectionString: runtimeUrlObj.toString(), max: 4 });
        process.env.MAS_DOCUMENT_STORAGE_ROOT = restoredDocsDir;

        const client = await restoredAppPool.connect();
        try {
          await client.query(
            `select set_config('app.user_id', $1, false), set_config('app.current_legal_entity_id', $2, false)`,
            [managerUser.id, hqEntityId],
          );
          await client.query(`set role mas_radar_finance_manager`);
          const proxyPool = {
            query: (sql: string, params?: unknown[]) => client.query(sql, params),
          } as unknown as Pool;

          const sweepOk = await sweepIntegrity(proxyPool, 200);
          expect(sweepOk.checked).toBeGreaterThanOrEqual(2);
          expect(sweepOk.missing).toEqual([]);
          expect(sweepOk.corrupt).toEqual([]);

          const restoredPdf = await loadVerifiedDocumentDownload(
            proxyPool,
            g12Seed.pdfDocId,
            undefined,
            hqEntityId,
          );
          expect(restoredPdf.sha256).toBe(expectedPdfSha);
          expect(Buffer.compare(restoredPdf.bytes, pdfPayload)).toBe(0);

          const restoredXlsx = await loadVerifiedDocumentDownload(
            proxyPool,
            g12Seed.xlsxDocId,
            undefined,
            hqEntityId,
          );
          expect(restoredXlsx.sha256).toBe(expectedXlsxSha);
          expect(Buffer.compare(restoredXlsx.bytes, xlsxPayload)).toBe(0);

          const linkedOnRestored = await documentsForEntity(
            proxyPool,
            "invoices",
            g12Seed.invoiceId,
          );
          expect(linkedOnRestored.map((d) => d.id).sort()).toEqual(
            [g12Seed.pdfDocId, g12Seed.xlsxDocId].sort(),
          );

          // Corrupt 1 byte in restored CAS vault -> sweepIntegrity detects hash mismatch & download returns 409!
          const restoredPdfDiskPath = path.join(restoredDocsDir, g12Seed.pdfStoragePath);
          const originalDiskBytes = await readFile(restoredPdfDiskPath);
          const corruptedBytes = Buffer.from(originalDiskBytes);
          corruptedBytes[corruptedBytes.length - 2] ^= 0xff;
          await writeFile(restoredPdfDiskPath, corruptedBytes);

          const sweepCorrupt = await sweepIntegrity(proxyPool, 200);
          expect(sweepCorrupt.corrupt).toHaveLength(1);
          expect(sweepCorrupt.corrupt[0]!.hashMatches).toBe(false);

          // Verify HTTP route returns 409 on corrupt CAS file (with MAS_DOCUMENT_STORAGE_ROOT = restoredDocsDir)
          mockedSessionUser = managerUser;
          const res409 = await runAsUser(
            { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
            async () =>
              downloadDocumentGet(
                new Request(`http://localhost/api/documents/${g12Seed.pdfDocId}/download`),
                { params: Promise.resolve({ documentId: g12Seed.pdfDocId }) },
              ),
          );
          expect(res409.status).toBe(409);

          // Restore clean bytes -> HTTP route returns 200 with exact X-Document-Sha256!
          await writeFile(restoredPdfDiskPath, originalDiskBytes);
          const res200 = await runAsUser(
            { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
            async () =>
              downloadDocumentGet(
                new Request(`http://localhost/api/documents/${g12Seed.pdfDocId}/download`),
                { params: Promise.resolve({ documentId: g12Seed.pdfDocId }) },
              ),
          );
          expect(res200.status).toBe(200);
          expect(res200.headers.get("X-Document-Sha256")).toBe(expectedPdfSha);
          const dlBuf = Buffer.from(await res200.arrayBuffer());
          expect(Buffer.compare(dlBuf, pdfPayload)).toBe(0);
          expect(storagePathFor(expectedPdfSha, "pdf")).toBe(g12Seed.pdfStoragePath);
        } finally {
          await client.query("reset role").catch(() => {});
          client.release();
        }
      } finally {
        process.env.MAS_DOCUMENT_STORAGE_ROOT = primaryDocsDir;
        await restoredAppPool?.end().catch(() => {});
        await ownerPool.query(`drop database if exists ${restoredDbName} with (force)`);
        const checkRestoredGone = await ownerPool.query<{ n: number }>(
          `select count(*)::int as n from pg_database where datname = $1`,
          [restoredDbName],
        );
        expect(checkRestoredGone.rows[0]!.n).toBe(0);
      }
    },
    PG_TIMEOUT_MS,
  );

  it(
    "4. Filtre == CSV Export Birebirliği (8 yüzey), Kalite/Kontrol -> Kaynak & Görev Bağlantısı, Arşiv Dönem Kilidi/RBAC/CSG-04 ve 0-Yazımlı SSR GET",
    async () => {
      // a) Seed workbook + mapping_reviews (with row_index = 0 and row_index = null) + control_alerts + archive items
      const seeded = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => {
          const pool = getPool();
          const wbRes = await pool.query<{ id: string }>(
            `insert into public.source_workbooks (original_filename, imported_by, status, notes)
             values ('f66-kalite-test.xlsx', $1::uuid, 'mapped', 'F66 kalite testi')
             returning id::text as id`,
            [managerUser.id],
          );
          const wbId = wbRes.rows[0]!.id;
          await pool.query(
            `insert into public.audit_logs (actor, action, entity_table, entity_id, after_data)
             values ($1::uuid, 'import_v2_map', 'source_workbooks', $2::uuid, '{"scope":"HQ"}'::jsonb)`,
            [managerUser.id, wbId],
          );

          const shRes = await pool.query<{ id: string }>(
            `insert into public.source_sheets (workbook_id, sheet_name, sheet_name_normalized, sheet_index, row_count, column_count, detected_type, parse_confidence)
             values ($1::uuid, '01_ODEMELER', '01_ODEMELER', 0, 2, 5, 'standard_import_v2', 'high')
             returning id::text as id`,
            [wbId],
          );
          const sheetId = shRes.rows[0]!.id;
          const row0Res = await pool.query<{ id: string }>(
            `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json, detected_entity_type, mapping_status)
             values ($1::uuid, $2::uuid, 0, '{"tutar":null}'::jsonb, '01_ODEMELER', 'needs_review')
             returning id::text as id`,
            [wbId, sheetId],
          );

          const rev1 = await pool.query<{ id: string }>(
            `insert into public.mapping_reviews (workbook_id, sheet_id, import_row_id, issue_type, severity, message, status)
             values ($1::uuid, $2::uuid, $3::uuid, 'missing_amount_f66', 'high', 'F66PARITY eksik tutar satır 0', 'open')
             returning id::text as id`,
            [wbId, sheetId, row0Res.rows[0]!.id],
          );
          const rev2 = await pool.query<{ id: string }>(
            `insert into public.mapping_reviews (workbook_id, sheet_id, import_row_id, issue_type, severity, message, status)
             values ($1::uuid, null, null, 'continuity_break', 'critical', 'F66PARITY devir farkı', 'open')
             returning id::text as id`,
            [wbId],
          );

          // Control alert -> acknowledge -> raise task
          const party = await pool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ('F66 Kontrol Cari Ltd.', 'f66 kontrol cari ltd.', 'vendor')
             returning id::text as id`,
          );
          const invOpen = await pool.query<{ id: string }>(
            `insert into public.invoices
               (party_id, direction, invoice_no, issue_date, due_date, net_amount, tax_amount, gross_amount, currency, status, legal_entity_id)
             values ($1::uuid, 'purchase', 'F66-ARCH-INV-01', '2026-12-05', '2026-12-25', 10000, 2000, 12000, 'TRY', 'open', $2::uuid)
             returning id::text as id`,
            [party.rows[0]!.id, hqEntityId],
          );
          const invLockedMonth = await pool.query<{ id: string }>(
            `insert into public.invoices
               (party_id, direction, invoice_no, issue_date, due_date, net_amount, tax_amount, gross_amount, currency, status, legal_entity_id)
             values ($1::uuid, 'purchase', 'F66-LOCKED-INV-01', '2026-08-10', '2026-08-25', 5000, 1000, 6000, 'TRY', 'open', $2::uuid)
             returning id::text as id`,
            [party.rows[0]!.id, hqEntityId],
          );

          const alertId = await raiseAlert(
            pool,
            {
              checkCode: "duplicate_invoice",
              severity: "critical",
              subjectTable: "invoices",
              subjectId: invOpen.rows[0]!.id,
              subjectLabel: "F66-ARCH-INV-01",
              title: "F66PARITY Olası Mükerrer Fatura",
              ruleCodes: ["round_number"],
              amount: 12000,
            },
            managerUser.id,
          );

          const docForArchive = await uploadValidatedDocument(
            pool,
            {
              title: "F66PARITY Arşivlenecek Belge",
              docType: "other",
              bytes: Buffer.from("%PDF-1.4\n% archive doc\n%%EOF\n"),
              mimeType: "application/pdf",
              originalFilename: "f66-arch.pdf",
            },
            managerUser.id,
          );

          return {
            wbId,
            sheetId,
            rev1Id: rev1.rows[0]!.id,
            rev2Id: rev2.rows[0]!.id,
            invOpenId: invOpen.rows[0]!.id,
            invLockedId: invLockedMonth.rows[0]!.id,
            alertId,
            docArchiveId: docForArchive.documentId,
          };
        },
      );

      // b) Quality & Control alerts -> source href + concrete action item in /insights/tasks
      const reviewTaskId = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => createActionFromReview(getPool(), seeded.rev1Id, managerUser.id),
      );
      expect(reviewTaskId).toBeTruthy();

      const controlTaskId = await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => {
          await setAlertStatus(
            getPool(),
            { alertId: seeded.alertId, status: "acknowledged", note: "İnceleniyor" },
            managerUser.id,
          );
          return raiseActionItemForAlert(getPool(), seeded.alertId, managerUser.id);
        },
      );
      expect(controlTaskId).toBeTruthy();

      const tasksCheck = await ownerPool.query<{ id: string; source_type: string; source_href: string }>(
        `select id::text as id, source_type, source_href from public.action_items where id = any($1::uuid[])`,
        [[reviewTaskId, controlTaskId]],
      );
      expect(tasksCheck.rowCount).toBe(2);
      expect(
        tasksCheck.rows.find((t) => t.id === reviewTaskId)?.source_href,
      ).toBe(`/data/imports/${seeded.wbId}/sheets/${seeded.sheetId}`);
      expect(
        tasksCheck.rows.find((t) => t.id === controlTaskId)?.source_href,
      ).toBe(`/finance/invoices?invoice=${seeded.invOpenId}`);

      // CSG-04 on bulkUpdateReviewStatusAction: MAS-SUB cannot mutate MAS-HQ reviews
      mockedSessionUser = subManagerUser;
      const subBulkAttempt = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () => bulkUpdateReviewStatusAction({ ids: [seeded.rev1Id], status: "resolved" }),
      );
      expect(subBulkAttempt.ok).toBe(false);

      // c) Archive lifecycle: RBAC, Period Lock, CSG-04, Documents status='archived', and Controlled Restore
      // Lock 2026-08 period via accounting_periods + cashflow_months so locked-period trigger fires!
      await ownerPool.query(
        `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status, locked_at)
         values ('2026-08-01', 0, 0, 0, 0, 0, 'locked', now())
         on conflict (month_start) do update set status = 'locked', locked_at = now()`,
      );
      await ownerPool.query(
        `insert into public.accounting_periods (legal_entity_id, period_month, status, locked_at, locked_by)
         values ($1::uuid, '2026-08-01', 'locked', now(), $2::uuid)
         on conflict do nothing`,
        [hqEntityId, adminUser.id],
      );

      // Archiving an invoice in locked period 2026-08 is rejected with DomainError('CONFLICT')!
      await expect(
        runAsUser(
          { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
          async () =>
            archiveRecord(
              getPool(),
              "invoices",
              seeded.invLockedId,
              "Kilitli dönem testi",
              managerUser.id,
              managerUser.displayName,
            ),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Archive open invoice + document in open period 2026-12
      await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => {
          await archiveRecord(
            getPool(),
            "invoices",
            seeded.invOpenId,
            "F66PARITY fatura arşivi",
            managerUser.id,
            managerUser.displayName,
          );
          await archiveRecord(
            getPool(),
            "documents",
            seeded.docArchiveId,
            "F66PARITY doküman arşivi",
            managerUser.id,
            managerUser.displayName,
          );
        },
      );

      // Finance operator is forbidden from restoreRecord
      await expect(
        runAsUser(
          { id: operatorA.id, role: operatorA.role, legalEntityId: hqEntityId },
          async () => restoreRecord(getPool(), "invoices", seeded.invOpenId, operatorA.id),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // MAS-SUB manager cannot see or restore MAS-HQ archived invoice or document (CSG-04!)
      const subArchList = await runAsUser(
        { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
        async () => listArchive(getPool(), undefined, "F66PARITY"),
      );
      expect(subArchList).toHaveLength(0);
      await expect(
        runAsUser(
          { id: subManagerUser.id, role: subManagerUser.role, legalEntityId: subEntityId },
          async () => restoreRecord(getPool(), "invoices", seeded.invOpenId, subManagerUser.id),
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // d) Filter Scope == CSV Export Scope across all 8 surfaces!
      await runAsUser(
        { id: adminUser.id, role: adminUser.role, legalEntityId: hqEntityId },
        async () => {
          const pool = getPool();

          // 1. /data/reviews (status=open, q=F66PARITY)
          const revRows = await loadFilteredReviews(pool, {
            status: "open",
            severity: "all",
            q: "F66PARITY",
          });
          const revCsvRows = parseSemicolonCsv(reviewsToCsv(revRows));
          expect(revRows.length).toBe(2);
          expect(revCsvRows.length - 1).toBe(revRows.length);
          // row_index 0 -> "0", null -> ""
          const r1Csv = revCsvRows.find((r) => r[0] === seeded.rev1Id)!;
          const r2Csv = revCsvRows.find((r) => r[0] === seeded.rev2Id)!;
          expect(r1Csv[3]).toBe("0");
          expect(r2Csv[3]).toBe("");

          // 2. /system/audit (entityTable=invoices, action=archive_record)
          const auditFiltered = await loadFilteredAuditLogs(pool, {
            entityTable: "invoices",
            action: "archive_record",
          });
          const auditCsvRows = parseSemicolonCsv(auditLogsToCsv(auditFiltered.rows));
          expect(auditFiltered.rows.length).toBeGreaterThanOrEqual(1);
          expect(auditCsvRows.length - 1).toBe(auditFiltered.rows.length);

          // 3. /finance/archive (entity=invoices, q=F66-ARCH)
          const finArchRows = await listArchive(pool, "invoices", "F66-ARCH");
          const finArchCsvRows = parseSemicolonCsv(archiveRecordsToCsv(finArchRows));
          expect(finArchRows.length).toBe(1);
          expect(finArchCsvRows.length - 1).toBe(finArchRows.length);

          // 4. /system/archive (type=documents, q=F66PARITY)
          const sysArchRows = await listArchive(pool, "documents", "F66PARITY");
          const sysArchCsvRows = parseSemicolonCsv(archiveRecordsToCsv(sysArchRows));
          expect(sysArchRows.length).toBe(1);
          expect(sysArchCsvRows.length - 1).toBe(sysArchRows.length);

          // 5. /data/documents (docType=invoice_scan)
          const docRows = filterDocuments(await listDocuments(pool, 200), {
            docType: "invoice_scan",
          });
          const docCsvRows = parseSemicolonCsv(documentsToCsv(docRows));
          expect(docRows.length).toBeGreaterThanOrEqual(1);
          expect(docCsvRows.length - 1).toBe(docRows.length);

          // 6. /data/quality (severity=critical, q=F66PARITY)
          const dq = await loadDataQualityCenter(pool);
          const qualRows = filterQualityBlockers(dq.allOpenReviews, {
            severity: "critical",
            q: "F66PARITY",
          });
          const qualCsvRows = parseSemicolonCsv(qualityFindingsToCsv(qualRows, []));
          expect(qualRows.length).toBe(1);
          expect(qualCsvRows.length - 1).toBe(qualRows.length);

          // 7. /system/controls (status=acknowledged, q=F66PARITY)
          const ctrlRows = filterControlAlerts(await loadAlerts(pool, 100), {
            status: "acknowledged",
            q: "F66PARITY",
          });
          const ctrlCsvRows = parseSemicolonCsv(controlAlertsToCsv(ctrlRows));
          expect(ctrlRows.length).toBe(1);
          expect(ctrlCsvRows.length - 1).toBe(ctrlRows.length);

          // 8. /data/sources (q=f66-kalite-test)
          const srcRows = await loadFilteredSourceWorkbooks(pool, { q: "f66-kalite-test" });
          const srcCsvRows = parseSemicolonCsv(sourceWorkbooksToCsv(srcRows));
          expect(srcRows.length).toBe(1);
          expect(srcCsvRows.length - 1).toBe(srcRows.length);
        },
      );

      // Restore archived invoice cleanly as finance_manager and verify audit_logs
      await runAsUser(
        { id: managerUser.id, role: managerUser.role, legalEntityId: hqEntityId },
        async () => restoreRecord(getPool(), "invoices", seeded.invOpenId, managerUser.id),
      );
      const restoreAudit = await ownerPool.query(
        `select action from public.audit_logs where entity_table = 'invoices' and entity_id = $1::uuid order by created_at asc`,
        [seeded.invOpenId],
      );
      expect(restoreAudit.rows.map((r) => r.action)).toContain("restore_record");

      // e) SSR GET render of all 8 F6.6 pages -> ZERO DB writes (`audit_logs` delta = 0)!
      mockedSessionUser = adminUser;
      const auditCountBeforeSsr = Number(
        (await ownerPool.query(`select count(*)::int as n from public.audit_logs`)).rows[0].n,
      );

      const renderedHtmls = await runAsUser(
        { id: adminUser.id, role: adminUser.role, legalEntityId: hqEntityId },
        async () => {
          const pages = [
            await DocumentsPage({ searchParams: Promise.resolve({ q: "G12" }) }),
            await QualityPage({ searchParams: Promise.resolve({ q: "F66PARITY" }) }),
            await ReviewsPage({ searchParams: Promise.resolve({ status: "open", severity: "all", q: "F66PARITY" }) }),
            await SourcesPage({ searchParams: Promise.resolve({ q: "f66-kalite" }) }),
            await FinanceArchivePage({ searchParams: Promise.resolve({}) }),
            await SystemArchivePage({ searchParams: Promise.resolve({ type: "documents" }) }),
            await AuditPage({ searchParams: Promise.resolve({ entityTable: "invoices" }) }),
            await ControlsPage({ searchParams: Promise.resolve({ status: "acknowledged" }) }),
          ];
          return pages.map((el) => renderToStaticMarkup(createElement("div", null, el)));
        },
      );

      const auditCountAfterSsr = Number(
        (await ownerPool.query(`select count(*)::int as n from public.audit_logs`)).rows[0].n,
      );
      expect(auditCountAfterSsr).toBe(auditCountBeforeSsr);
      for (const html of renderedHtmls) {
        expect(html).toContain(">CSV<");
      }
      expect(renderedHtmls[1]).toContain("Görev oluştur"); // /data/quality action link
      expect(renderedHtmls[7]).toContain("Kaynağa git"); // /system/controls source link
    },
    PG_TIMEOUT_MS,
  );

  it(
    "5. FAZ F6 KAPISI (QA-F6-GATE): Yeni Standart Import V2 Sonrası Tek İş Oturumunda Günlük CFO Döngüsü + Worker & Entegrasyon Hata Gözlemi",
    async () => {
      // İzole yeni tüzel kişilik ("MAS-CFO-GATE") açalım ki rakamlar kuruşu kuruşuna saf BigInt oracle ile örtüşsün!
      const gateEntityRes = await ownerPool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-CFO-GATE', 'MAS Faz F6 Kapı Sanayi A.Ş.', '3333333338', 'TRY', false, true)
         on conflict (code) do update set is_active = true
         returning id::text as id`,
      );
      const gateEntityId = gateEntityRes.rows[0]!.id;
      await ownerPool.query(
        `insert into public.user_legal_entities (user_id, legal_entity_id)
         values ($1::uuid, $2::uuid) on conflict do nothing`,
        [adminUser.id, gateEntityId],
      );
      const cfoSessionUser: ExtendedSessionUser = { ...adminUser, legalEntityId: gateEntityId };
      mockedSessionUser = cfoSessionUser;

      const todayISO = "2026-12-06";

      await runAsUser(
        { id: cfoSessionUser.id, role: cfoSessionUser.role, legalEntityId: gateEntityId },
        async () => {
          const pool = getPool();

          // ── ADIM 1: Standart Import V2 İş Kitabı Yükle -> Önizle -> Commit -> Recompute ──
          const v2Buffer = await buildCustomV2WorkbookBuffer({
            "06_BANKA_HESAPLARI": [
              {
                external_id: "F6GATE-BANK-TL",
                banka: "Vakıfbank",
                hesap_adi: "F6Gate Ana Vadesiz TL",
                para_birimi: "TRY",
                hesap_tipi: "bank_account",
                acilis_bakiyesi: 500000,
                guncel_bakiye: 500000,
                bakiye_tarihi: "2026-12-06",
                aktif: "EVET",
              },
            ],
            "01_ODEMELER": [
              {
                external_id: "F6GATE-ODM-01",
                aciklama: "F6Gate Fabrika Kira Ödemesi",
                karsi_taraf: "F6GATE Gayrimenkul A.Ş.",
                vade_gunu: 10,
                tutar: 45000,
                para_birimi: "TRY",
                tekrar_tipi: "monthly",
                durum: "active",
              },
            ],
            "02_CEKLER": [
              // Seri numarasız ve external_id'siz mükerrer aday çift -> V2 kuralları gereği `mapping_reviews` incelemesi açar!
              {
                vade_tarihi: "2026-12-28",
                kime: "F6GATE Çift Çek Adayı",
                banka: "Vakıfbank",
                signed_tutar: -25000,
                para_birimi: "TRY",
              },
              {
                vade_tarihi: "2026-12-28",
                kime: "F6GATE Çift Çek Adayı",
                banka: "Vakıfbank",
                signed_tutar: -25000,
                para_birimi: "TRY",
              },
              {
                external_id: "F6GATE-CEK-USD",
                seri_no: "F6G-USD-99",
                vade_tarihi: "2026-12-22",
                kime: "F6GATE Global Lojistik",
                banka: "Vakıfbank",
                signed_tutar: -2500,
                para_birimi: "USD",
                durum: "planned",
              },
            ],
            "08_FATURALAR": [
              {
                external_id: "F6GATE-FTR-SALES",
                fatura_tipi: "sales",
                fatura_no: "F6G-S-2026-001",
                duzenleme_tarihi: "2026-12-02",
                vade_tarihi: "2026-12-09",
                karsi_taraf: "F6GATE Kuzey Hassas Makine A.Ş.",
                net_tutar: 150000,
                vergi_tutari: 30000,
                toplam_tutar: 180000,
                para_birimi: "TRY",
                durum: "open",
              },
              {
                external_id: "F6GATE-FTR-PURCH",
                fatura_tipi: "purchase",
                fatura_no: "F6G-P-2026-002",
                duzenleme_tarihi: "2026-12-03",
                vade_tarihi: "2026-12-11",
                karsi_taraf: "F6GATE Çelik Tedarik Ltd.",
                net_tutar: 70000,
                vergi_tutari: 14000,
                toplam_tutar: 84000,
                para_birimi: "TRY",
                durum: "open",
              },
            ],
          });

          const previewClient = await pool.connect();
          let previewRes: Awaited<ReturnType<typeof previewImport>>;
          try {
            previewRes = await previewImport(
              previewClient,
              v2Buffer,
              "f6-gate-gunluk-cfo.xlsx",
              cfoSessionUser.id,
              { role: cfoSessionUser.role },
            );
          } finally {
            previewClient.release();
          }
          expect(previewRes.ok).toBe(true);
          if (!previewRes.ok) throw new Error(previewRes.rejection.message);

          const commitRes = await confirmImport(
            pool,
            v2Buffer,
            "f6-gate-gunluk-cfo.xlsx",
            cfoSessionUser.id,
            previewRes.report.sha256,
            { role: cfoSessionUser.role },
          );
          expect(commitRes.ok).toBe(true);
          if (!commitRes.ok) throw new Error(commitRes.rejection.message);

          const parity = verifyPreviewCommitParity(previewRes.report, commitRes.outcome.result);
          expect(parity.matches).toBe(true);
          expect(commitRes.outcome.result.reviewsOpened).toBeGreaterThanOrEqual(1);

          await runPostImportRecomputeChain({
            pool,
            workbookId: commitRes.outcome.workbookId,
            perTable: commitRes.outcome.result.perTable,
            actorId: cfoSessionUser.id,
            todayISO,
          });

          // ── ADIM 2 (F6.1): Ana Ekran & Kanonik KPI Rakamlarının Güncellenmesi (`BigInt` Oracle) ──
          const oracleCashTry = oraToMoney(oraKurus("500000.00"));
          const oracleOpenReceivablesTry = oraToMoney(oraKurus("180000.00"));
          const oracleOpenPayablesTry = oraToMoney(oraKurus("84000.00"));

          const kpis = await loadCanonicalKpis(pool, todayISO);
          const overview = await loadOverviewPrimary(pool, todayISO);
          expect(kpis.treasuryCash.availableNowTry).toBe(oracleCashTry);
          expect(kpis.openReceivables.tryTotal).toBe(oracleOpenReceivablesTry);
          expect(kpis.openPayables.tryTotal).toBe(oracleOpenPayablesTry);
          expect(overview.heroPrimary.freeCashTryOnly).toBe(oracleCashTry);
          expect(overview.heroPrimary.cashByCurrency.TRY).toBe(oracleCashTry);

          // ── ADIM 3 (F6.2): Sabah CFO Brifingi + Günlük Rapor + YK Paketi (.xlsx Determinizmi) ──
          const briefing = await generateCfoBriefing(pool, todayISO, cfoSessionUser.id);
          expect(briefing.reportId).toBeTruthy();

          const dailyReport = await generateDaily(pool, todayISO, cfoSessionUser.id);
          expect(dailyReport.id).toBeTruthy();
          const loadedDaily = await loadReport(pool, dailyReport.id);
          expect(loadedDaily).not.toBeNull();

          const boardReport = await generateBoardPackage(pool, todayISO, cfoSessionUser.id);
          expect(boardReport.id).toBeTruthy();
          const boardPkg = await loadBoardFinancialPackage(pool, todayISO);
          const boardMeta = {
            id: boardReport.id,
            report_type: "strategic",
            period_start: "2026-12-01",
            period_end: todayISO,
            body_md: boardReport.bodyMd,
          };
          const xlsx1 = await buildBoardPackExcelBuffer(boardMeta, boardPkg);
          const xlsx2 = await buildBoardPackExcelBuffer(boardMeta, boardPkg);
          expect(Buffer.compare(xlsx1, xlsx2)).toBe(0);

          // ── ADIM 4 (F6.3): Kanıtlı CFO Asistanı (`ask`) + `/api/facts` (0 Mali Mutasyon) ──
          const askReply = await ask(
            pool,
            { question: "Hazır kasa ve açık alacak toplamı nedir?", forceDeterministic: true },
            cfoSessionUser.id,
            cfoSessionUser.role,
            todayISO,
          );
          expect(askReply.responseMode).toBe("deterministic");
          expect(askReply.trace.factKeys.length).toBeGreaterThan(0);
          expect(askReply.drillDowns.length).toBeGreaterThan(0);

          const factsRes = await getFactsRoute(new Request(`http://localhost/api/facts?today=${todayISO}`));
          expect(factsRes.status).toBe(200);
          const factsJson = (await factsRes.json()) as { facts: Array<{ key: string }> };
          expect(factsJson.facts.length).toBeGreaterThan(0);

          // ── ADIM 5 (F6.4): Hatırlatma Planlama + Test Makbuzu + `delivery_uncertain` İnsan Çözümü ──
          await scheduleReminders(pool, todayISO);
          const testTransport = createTestReceiptTransport("telegram");
          const dispatchRes = await dispatchPending(pool, testTransport, todayISO);
          expect(dispatchRes.failed).toBe(0);

          const uncertainOutbox = await enqueueOutboxNotification(pool, {
            stream: "cfo_briefing",
            channel: "telegram",
            recipientTarget: "100200300",
            idempotencyKey: `f6gate-uncertain-${Date.now()}`,
            subject: "F6 Gate Sabah Özeti",
            bodyText: "Sabah CFO brifingi hazır.",
          });
          expect(uncertainOutbox.id).toBeTruthy();

          await claimAndDispatchOutbox(pool, {
            batchSize: 5,
            channel: "telegram",
            stream: "cfo_briefing",
            transportResolver: () => ({
              channel: "telegram",
              async send() {
                const timeoutErr = new Error("Request timed out after 5000ms");
                timeoutErr.name = "AbortError";
                throw timeoutErr;
              },
            }),
          });

          const outboxRows = await listOutboxDeliveries(pool, {
            statuses: ["delivery_uncertain"],
          });
          expect(outboxRows.some((o) => o.id === uncertainOutbox.id)).toBe(true);

          const humanRes = await resolveOutboxDeliveryByHuman(pool, {
            outboxId: uncertainOutbox.id!,
            resolution: "mark_sent_confirmed",
            reason: "Operatör Telegram kanalında mesajın ulaştığını doğruladı.",
            actorId: cfoSessionUser.id,
            actorRole: cfoSessionUser.role,
          });
          expect(humanRes.nextStatus).toBe("sent");

          // ── ADIM 6 (F6.6): Yetkili `/api/search` İnişi + Kalite/Kontrol Görevi + Belge Kasası ──
          const gateInvSearchRes = await searchGet(
            new Request("http://localhost/api/search?q=F6G-S-2026-001"),
          );
          expect(gateInvSearchRes.status).toBe(200);
          const gateInvSearchJson = (await gateInvSearchRes.json()) as {
            hits: Array<{ id: string; entityKey: string; href: string }>;
          };
          const invHit = gateInvSearchJson.hits.find((h) => h.entityKey === "invoices");
          expect(invHit?.href).toMatch(/^\/finance\/invoices\?invoice=/);

          const gatePartySearchRes = await searchGet(
            new Request("http://localhost/api/search?q=F6GATE+Kuzey"),
          );
          expect(gatePartySearchRes.status).toBe(200);
          const gatePartySearchJson = (await gatePartySearchRes.json()) as {
            hits: Array<{ id: string; entityKey: string; href: string }>;
          };
          const partyHit = gatePartySearchJson.hits.find((h) => h.entityKey === "parties");
          expect(partyHit?.href).toMatch(/^\/finance\/counterparties\?party=/);

          // Yeni importun açtığı inceleme kaydını /data/quality üzerinden + kontrol uyarısını /system/controls üzerinden aksiyon görevine bağla
          const gateReviews = await loadFilteredReviews(pool, { status: "open" });
          expect(gateReviews.length).toBeGreaterThanOrEqual(2);
          const gateTaskFromReview = await createActionFromReview(
            pool,
            gateReviews[0]!.id,
            cfoSessionUser.id,
          );
          expect(gateTaskFromReview).toBeTruthy();

          const gateAlertId = await raiseAlert(
            pool,
            {
              checkCode: "high_value_invoice_review",
              severity: "warning",
              subjectTable: "invoices",
              subjectId: invHit!.id,
              subjectLabel: "F6G-S-2026-001",
              title: "F6 Gate Yüksek Tutarlı Satış Faturası Kontrolü",
              ruleCodes: ["round_number"],
              amount: 180000,
            },
            cfoSessionUser.id,
          );
          const gateTaskFromControl = await raiseActionItemForAlert(
            pool,
            gateAlertId,
            cfoSessionUser.id,
          );
          expect(gateTaskFromControl).toBeTruthy();

          // Faturaya PDF kaynak belgesi iliştir ve kasa bütünlüğünü doğrula
          const gateDoc = await uploadValidatedDocument(
            pool,
            {
              title: "F6G-S-2026-001 Satış Faturası PDF",
              docType: "invoice_scan",
              bytes: Buffer.from("%PDF-1.4\n% F6G-S-2026-001\n%%EOF\n"),
              mimeType: "application/pdf",
              originalFilename: "F6G-S-2026-001.pdf",
              entityTable: "invoices",
              entityId: invHit!.id,
            },
            cfoSessionUser.id,
          );
          const gateIntegrity = await sweepIntegrity(pool, 50);
          expect(gateIntegrity.missing).toEqual([]);
          expect(gateIntegrity.corrupt).toEqual([]);
          const gateDl = await downloadDocumentGet(
            new Request(`http://localhost/api/documents/${gateDoc.documentId}/download`),
            { params: Promise.resolve({ documentId: gateDoc.documentId }) },
          );
          expect(gateDl.status).toBe(200);
          expect(gateDl.headers.get("X-Document-Sha256")).toBe(gateDoc.version.sha256);

          // ── ADIM 7 (F6.5 + F4.5): Worker Zaman Aşımı/dead_letter/replayJob & Entegrasyon 429/Timeout ──
          const { job: timeoutJob } = await enqueueJob(
            pool,
            {
              jobType: "report_generation",
              payload: { reportType: "daily", todayISO, legalEntityId: gateEntityId },
              maxAttempts: 1,
            },
            cfoSessionUser.id,
          );

          const slowDispatcher = new JobDispatcher({
            jobTimeoutMs: 50,
          });
          slowDispatcher.register("report_generation", async (ctx) => {
            await new Promise<void>((_resolve, reject) => {
              ctx.signal?.addEventListener("abort", () =>
                reject(new Error("AbortError: handler aborted")),
              );
            });
            return { success: true };
          });
          const firstRun = await slowDispatcher.processNext(pool, cfoSessionUser.id);
          expect(firstRun.processed).toBe(true);
          expect(firstRun.status).toBe("failed");
          expect(firstRun.timedOut).toBe(true);

          const deadJob = await loadJobWithResult(pool, timeoutJob.id);
          expect(deadJob?.status).toBe("dead_letter");
          expect(deadJob?.deadLetterReason).toMatch(/Zaman aşımı/i);

          const replayed = await replayJob(pool, timeoutJob.id, cfoSessionUser.id);
          expect(replayed).toBe(true);

          const healthyDispatcher = new JobDispatcher({
            jobTimeoutMs: 10_000,
          });
          healthyDispatcher.register("report_generation", async () => ({
            success: true,
            resultPayload: {
              recovered: true,
              reportDate: todayISO,
            },
          }));
          const secondRun = await healthyDispatcher.processNext(pool, cfoSessionUser.id);
          expect(secondRun.processed).toBe(true);
          expect(secondRun.jobId).toBe(timeoutJob.id);
          expect(secondRun.status).toBe("succeeded");

          // Entegrasyon HTTP 429 & Timeout -> durum + veri tazeliği geri bildirimi
          const connId = await createConnection(
            pool,
            {
              integrationKind: "fx_rate",
              name: "F6 Gate TCMB Kur Hattı",
              provider: "tcmb",
              config: { url: "https://www.tcmb.gov.tr/kurlar/today.xml" },
              syncIntervalMinutes: 60,
            },
            cfoSessionUser.id,
          );
          await pool.query(
            `update public.integration_connections set status = 'enabled' where id = $1::uuid`,
            [connId],
          );
          const syncEnq = await enqueueSync(pool, connId, cfoSessionUser.id, todayISO);
          expect(syncEnq?.jobId).toBeTruthy();

          const claimedSync429 = await claimNextJob(pool, ["fx_rate_sync"], cfoSessionUser.id);
          expect(claimedSync429?.id).toBe(syncEnq!.jobId);

          const rateLimitedHttp = mockHttpClient(() => ({
            ok: false,
            status: 429,
            headers: { "retry-after": "60" },
            body: "Too Many Requests",
          }));
          const sync429Outcome = await runSyncJob(
            pool,
            { id: claimedSync429!.id, payload: claimedSync429!.payload },
            rateLimitedHttp,
            cfoSessionUser.id,
          );
          expect(sync429Outcome.ok).toBe(false);
          expect(sync429Outcome.permanent).toBeFalsy();

          // Re-enable connection after 429 marked status='error' and test HTTP timeout on next day sync
          await pool.query(
            `update public.integration_connections set status = 'enabled' where id = $1::uuid`,
            [connId],
          );
          const timeoutSyncEnq = await enqueueSync(pool, connId, cfoSessionUser.id, "2026-12-07");
          expect(timeoutSyncEnq?.jobId).toBeTruthy();
          const claimedSyncTimeout = await claimNextJob(pool, ["fx_rate_sync"], cfoSessionUser.id);
          expect(claimedSyncTimeout?.id).toBeTruthy();

          const timeoutHttp = mockHttpClient(() => ({
            ok: false,
            status: 0,
            headers: {},
            body: "",
            error: "The operation was aborted due to timeout",
          }));
          const syncTimeoutOutcome = await runSyncJob(
            pool,
            { id: claimedSyncTimeout!.id, payload: claimedSyncTimeout!.payload },
            timeoutHttp,
            cfoSessionUser.id,
          );
          expect(syncTimeoutOutcome.ok).toBe(false);
          expect(syncTimeoutOutcome.permanent).toBeFalsy();

          const connsAfterFailure = await listConnections(pool);
          const gateConn = connsAfterFailure.find((c) => c.id === connId)!;
          expect(gateConn.status).toBe("error");
          expect(gateConn.lastError).toBeTruthy();

          // BLANK != ZERO: neverSynced connection never renders as "0 dk önce"
          const freshnessNeverSynced = formatIntegrationFreshness(gateConn);
          expect(freshnessNeverSynced.neverSynced).toBe(true);
          expect(freshnessNeverSynced.ageLabel).toBe("Henüz senkronize edilmedi");

          // Previously synced connection now in status='error' surfaces red error age feedback
          const freshnessAfterPriorSync = formatIntegrationFreshness({
            status: gateConn.status,
            lastSuccessAt: "2026-12-06T09:00:00Z",
            minutesSinceSuccess: 75,
            isOverdue: true,
            syncIntervalMinutes: gateConn.syncIntervalMinutes,
          });
          expect(freshnessAfterPriorSync.tone).toBe("red");
          expect(freshnessAfterPriorSync.ageLabel).toContain("Hata · Son başarı");
        },
      );
    },
    PG_TIMEOUT_MS,
  );
});
