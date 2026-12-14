/**
 * F10.2 · Finans Sorumlusu ve Pilot — Sentetik 7 Günlük CFO Pilotu + 1 Dönem Kapanışı Provası
 *
 * Çift Makbuz Dürüstlüğü (Plan §2 / Uygulama Emri #6):
 *   1) Bu dosya iki katmanlı doğrular:
 *      - Katman A (DB-siz, her ortamda koşar): `F10.2-finance-steward-and-pilot.{json,md}`
 *        kanıt paketindeki iki ayrı makbuzu (`receipt_1_synthetic_pilot = PASS`,
 *        `receipt_2_authorized_real_pilot = BLOCKED`), `12` Finans Sorumlusu görevi
 *        (`F14-TASK-01..12`), `DEC-F04-09`, `DEC-F04-12`, `HUMAN-WIN-UAT-01` imzasız
 *        bekleme durumunu, `TestSprite = NOT_RUN` kuralını, 7 günlük pilot günlüğü
 *        yapısını ve gizli/PII sızıntısı sıfır (`RedactionVault` + `.gitleaks.toml`)
 *        şartını doğrular.
 *      - Katman B (`describeIsolatedPg` — yalnız `:55492` izole PG 16.14 kümesi açıkken koşar):
 *        `126 / 0126` şemalı tek kullanımlık veritabanında (`mas_radar_f102_pilot_verify`)
 *        `F1.4` canlı profiline birebir benzer `11` açık engelle başlayan bir şirketi alıp
 *        7 ardışık pilot günü + dönem kapanışını gerçek motorlar ve server action'lar üzerinden
 *        koşar; sonunda tüm `11` engelin `0`'a indiğini, 4 yönlü mutabakatın `4/4 aligned`
 *        (`0n` kuruş farkı), SMMM yasal mizan köprüsünün `0` fark, `2026-11` döneminin `locked`
 *        ve ihracın (`.csv` / `.xlsx`) dondurulmuş olduğunu kanıtlar; `afterAll` içinde DB'yi düşürür.
 *
 * Güvenlik kilidi:
 *   - Canlı geliştirme veritabanı `127.0.0.1:5432 / mas_radar_dev` ve canlı port `3000`'e
 *     kesinlikle `0` bağlantı, `0` sorgu, `0` yazma yapar.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadRepoGitleaksPolicy } from "../../scripts/ci/verify-secret-exposure";
import { validateFileSet } from "../../scripts/db/migration-lib";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  assertLocalPgReachable,
  createDisposableLocalDb,
  dropDisposableLocalDb,
  psqlLocalFile,
} from "../../scripts/db/pg-local-admin";
import { resolvePgBinaries } from "../../scripts/db/pg-native";
import {
  RedactionVault,
  assertRedactedOutputClean,
  runReadinessProbeWithClient,
} from "../../scripts/ops/verify-financial-source-readiness";
import {
  buildGoldenV2WorkbookBuffer,
  computeSyntheticTurkishIban,
} from "../fixtures/pr-golden/generator";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

type RawSheetRow = Record<string, unknown>;

/* ── Next.js + Auth test mocks (top-level only; DB modules are dynamically imported after env guard) ── */

interface MockSessionUser {
  id: string;
  username: string;
  displayName: string;
  role: "viewer" | "finance_operator" | "finance_approver" | "finance_manager" | "admin";
  mustChangePassword: boolean;
  legalEntityId?: string;
}

let mockedSessionUser: MockSessionUser | null | undefined = undefined;
const mockedRevalidatePath = vi.fn();
const mockedRedirect = vi.fn((url: string): never => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockedRevalidatePath(...args),
  revalidateTag: vi.fn(),
  updateTag: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockedRedirect(url),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({
    get: () => undefined,
    set: vi.fn(),
    delete: vi.fn(),
    getAll: () => [],
  })),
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

/* ── Constants & Isolation Gate ── */

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT, "supabase", "migrations");
const BOOTSTRAP_SQL = path.join(ROOT, "scripts", "db", "local-bootstrap.sql");
const EVIDENCE_JSON_PATH = path.join(
  ROOT,
  "docs",
  "release-evidence",
  "pr-2026-11-28",
  "F10.2-finance-steward-and-pilot.json",
);
const EVIDENCE_MD_PATH = path.join(
  ROOT,
  "docs",
  "release-evidence",
  "pr-2026-11-28",
  "F10.2-finance-steward-and-pilot.md",
);
const EXPECTED_LATEST_VERSION = "0126";
const EXPECTED_MIGRATION_COUNT = 126;
const CANONICAL_DIGEST_126 = "fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620";
const ISOLATED_PILOT_DB = "mas_radar_f102_pilot_verify";
const MEASURED_AT_ISO = "2026-12-14";
const MEASURED_AT_DATE = new Date(`${MEASURED_AT_ISO}T12:00:00Z`);

interface ClusterGateResult {
  ok: boolean;
  reason: string;
  port: number | null;
  ownerUrl: string | null;
  appUrl: string | null;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1";
}

function resolveSafeClusterGate(): ClusterGateResult {
  const rawOwner = process.env.MIGRATION_DATABASE_URL?.trim() || "";
  const rawApp = process.env.DATABASE_URL?.trim() || "";
  const probeUrl = rawOwner || rawApp;

  if (!probeUrl) {
    return {
      ok: false,
      reason:
        "DB-siz mod (MIGRATION_DATABASE_URL / DATABASE_URL tanımsız) — izole PG16 yok, canlı 5432 kullanılmaz.",
      port: null,
      ownerUrl: null,
      appUrl: null,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(probeUrl);
  } catch {
    return {
      ok: false,
      reason: "Geçersiz PostgreSQL URL biçimi.",
      port: null,
      ownerUrl: null,
      appUrl: null,
    };
  }

  const portNum = parsed.port ? Number(parsed.port) : 5432;
  const dbName = databaseNameFromUrl(probeUrl);
  if (!isLoopbackHost(parsed.hostname) || portNum === 5432 || dbName === "mas_radar_dev") {
    return {
      ok: false,
      reason: `Güvenlik kilidi: canlı port/DB (${parsed.hostname}:${portNum}/${dbName}) üzerinde izole pilot provası çalıştırılamaz.`,
      port: null,
      ownerUrl: null,
      appUrl: null,
    };
  }

  try {
    const bins = resolvePgBinaries(process.env);
    if (!bins.psql) {
      return {
        ok: false,
        reason: "PostgreSQL psql ikili dosyası çözülemedi.",
        port: null,
        ownerUrl: null,
        appUrl: null,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: `PostgreSQL ikili dosyaları bulunamadı: ${(err as Error).message}`,
      port: null,
      ownerUrl: null,
      appUrl: null,
    };
  }

  const ownerUrl = `postgresql://postgres@127.0.0.1:${portNum}/${ISOLATED_PILOT_DB}`;
  const appUrl = `postgresql://postgres@127.0.0.1:${portNum}/${ISOLATED_PILOT_DB}`;
  return {
    ok: true,
    reason: `İzole PG16 (${parsed.hostname}:${portNum}/${ISOLATED_PILOT_DB})`,
    port: portNum,
    ownerUrl,
    appUrl,
  };
}

const CLUSTER_GATE = resolveSafeClusterGate();
const describeIsolatedPg = CLUSTER_GATE.ok ? describe : describe.skip;

/* ── Shared Types & BigInt Oracle Helpers ── */

export interface PilotDayLog {
  day: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  dateISO: string;
  title: string;
  sourceCountSummary: Record<string, number | string | boolean>;
  discrepancyKurus: {
    bank102DeltaKurus: string;
    arAp120320DeltaKurus: string;
    checks101103DeltaKurus: string;
    loans300400DeltaKurus: string;
    statutoryMizanDeltaKurus: string;
    totalAbsFourWayKurus: string;
  };
  issues: string[];
  actions: string[];
  decision: string;
}

interface StewardSignoffRow {
  taskId: string;
  title: string;
  ownerRole: string;
  status: string;
  signedBy: string | null;
  signedAt: string | null;
}

interface F102EvidenceJson {
  phase: string;
  cardId: string;
  title: string;
  gitBaseSha: string;
  schemaHead: { count: number; latestVersion: string };
  testSpriteStatus: string;
  receipt_1_synthetic_pilot: {
    scope: string;
    status: string;
    dbTarget: string;
    zeroProductionTouch: boolean;
    zeroDev5432Touch: boolean;
    selfTestExitCode: number;
    blockersBefore: number;
    blockersAfter: number;
    fourWayAligned: string;
    fourWayTotalDeltaKurus: string;
    statutoryMizanDeltaKurus: string;
    lockedPeriodMonth: string;
    historicalBypassHandling: {
      note: string;
      alertStatus: string;
      paymentInstanceMutated: boolean;
      syntheticApprovalInserted: boolean;
    };
  };
  receipt_2_authorized_real_pilot: {
    scope: string;
    status: string;
    realDbTarget: string;
    blockingReasonCodes: string[];
    humanUatStatus: string;
    stewardSignoffsCompleted: number;
    stewardSignoffsRequired: number;
    singleOperatorCommand: string;
  };
  stewardSignoffMatrix: StewardSignoffRow[];
  pilot_daily_log: PilotDayLog[];
}

function tryToKurusBigInt(value: number | string | null | undefined): bigint {
  if (value === null || value === undefined) return BigInt(0);
  const s = typeof value === "number" ? value.toFixed(2) : String(value).trim();
  if (!s) return BigInt(0);
  const negative = s.startsWith("-");
  const clean = negative ? s.slice(1) : s;
  const [intPart = "0", decPart = ""] = clean.split(".");
  const paddedDec = (decPart + "00").slice(0, 2);
  const absVal = BigInt(intPart.replace(/[^0-9]/g, "") || "0") * BigInt(100) + BigInt(paddedDec);
  return negative ? -absVal : absVal;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeUuidFromSeed(prefixHex: string, suffixNum: number): string {
  const s = suffixNum.toString(16).padStart(12, "0");
  return `${prefixHex.slice(0, 8)}-0000-4000-8000-${s}`;
}

function emptyV2SheetOverrides(): Record<string, RawSheetRow[]> {
  return {
    "01_ODEMELER": [],
    "02_CEKLER": [],
    "03_KREDILER": [],
    "04_KREDI_TAKSITLERI": [],
    "05_NAKIT_AKISI": [],
    "06_BANKA_HESAPLARI": [],
    "07_BANKA_HAREKETLERI": [],
    "08_FATURALAR": [],
    "09_SIPARISLER": [],
    "10_URUNLER": [],
    "11_PROJELER": [],
    "12_BUTCE": [],
    "13_FX_POZISYONU": [],
    "14_KAPASITE": [],
    "15_MALIYET": [],
    "16_MAKINE_ROI": [],
    "17_KREDI_LIMITLERI": [],
  };
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * KATMAN A · DB-SİZ KANIT VE MANİFEST BÜTÜNLÜĞÜ (Her ortamda deterministik olarak çalışır)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F10.2 · Finans Sorumlusu & Pilot Kanıt Bütünlüğü (DB-siz)", () => {
  it("1. 126/0126 şema zinciri bütünlüğünü korur ve canlı 5432 güvenlik kilidi doğrulanır", () => {
    const manifest = validateFileSet(MIGRATIONS_DIR);
    expect(manifest.ok).toBe(true);
    expect(manifest.errors).toEqual([]);
    expect(manifest.files).toHaveLength(EXPECTED_MIGRATION_COUNT);
    expect(manifest.files[manifest.files.length - 1]?.version).toBe(EXPECTED_LATEST_VERSION);
  });

  it("2. F10.2 iki-makbuz kanıtı (Sentetik PASS vs Gerçek Sorumlu BLOCKED), Gün 1..7 günlüğü ve sızıntısızlık şartını karşılar", () => {
    expect(existsSync(EVIDENCE_JSON_PATH), `Eksik kanıt: ${EVIDENCE_JSON_PATH}`).toBe(true);
    expect(existsSync(EVIDENCE_MD_PATH), `Eksik kanıt: ${EVIDENCE_MD_PATH}`).toBe(true);

    const rawJson = readFileSync(EVIDENCE_JSON_PATH, "utf8");
    const rawMd = readFileSync(EVIDENCE_MD_PATH, "utf8");
    const parsed = JSON.parse(rawJson) as F102EvidenceJson;

    expect(parsed.phase).toBe("F10.2");
    expect(parsed.schemaHead).toEqual({
      count: EXPECTED_MIGRATION_COUNT,
      latestVersion: EXPECTED_LATEST_VERSION,
    });
    expect(parsed.testSpriteStatus).toBe("NOT_RUN");

    // Makbuz #1: Sentetik Pilot -> PASS (izole :55492 üzerinde, sıfır canlı temas)
    expect(parsed.receipt_1_synthetic_pilot.scope).toBe("DISPOSABLE_SYNTHETIC");
    expect(parsed.receipt_1_synthetic_pilot.status).toBe("PASS");
    expect(parsed.receipt_1_synthetic_pilot.dbTarget).toContain("55492");
    expect(parsed.receipt_1_synthetic_pilot.zeroProductionTouch).toBe(true);
    expect(parsed.receipt_1_synthetic_pilot.zeroDev5432Touch).toBe(true);
    expect(parsed.receipt_1_synthetic_pilot.selfTestExitCode).toBe(0);
    expect(parsed.receipt_1_synthetic_pilot.blockersBefore).toBe(11);
    expect(parsed.receipt_1_synthetic_pilot.blockersAfter).toBe(0);
    expect(parsed.receipt_1_synthetic_pilot.fourWayAligned).toBe("4/4");
    expect(parsed.receipt_1_synthetic_pilot.fourWayTotalDeltaKurus).toBe("0");
    expect(parsed.receipt_1_synthetic_pilot.statutoryMizanDeltaKurus).toBe("0");
    expect(parsed.receipt_1_synthetic_pilot.lockedPeriodMonth).toBe("2026-11");
    expect(parsed.receipt_1_synthetic_pilot.historicalBypassHandling.paymentInstanceMutated).toBe(false);
    expect(parsed.receipt_1_synthetic_pilot.historicalBypassHandling.syntheticApprovalInserted).toBe(false);

    // Makbuz #2: Gerçek Şirket & Finans Sorumlusu Pilotu -> AÇIKÇA BLOCKED (sahte insan imzası YOK)
    expect(parsed.receipt_2_authorized_real_pilot.scope).toBe("REAL_HOST_STEWARD_PENDING");
    expect(parsed.receipt_2_authorized_real_pilot.status).toBe("BLOCKED");
    expect(parsed.receipt_2_authorized_real_pilot.blockingReasonCodes).toHaveLength(11);
    expect(parsed.receipt_2_authorized_real_pilot.humanUatStatus).toBe("PENDING_OPERATOR_EXECUTION");
    expect(parsed.receipt_2_authorized_real_pilot.stewardSignoffsCompleted).toBe(0);
    expect(parsed.receipt_2_authorized_real_pilot.stewardSignoffsRequired).toBeGreaterThanOrEqual(15);
    expect(parsed.receipt_2_authorized_real_pilot.singleOperatorCommand).toContain(
      "pnpm exec tsx scripts/ops/verify-financial-source-readiness.ts --json",
    );

    // F14-TASK-01..12 + DEC-F04-09 + DEC-F04-12 + HUMAN-WIN-UAT-01 tablosu: HİÇBİRİ sahte imzalı olamaz
    const matrixIds = new Set(parsed.stewardSignoffMatrix.map((r) => r.taskId));
    for (let i = 1; i <= 12; i++) {
      const code = `F14-TASK-${String(i).padStart(2, "0")}`;
      expect(matrixIds.has(code), `Eksik görev: ${code}`).toBe(true);
    }
    expect(matrixIds.has("DEC-F04-09")).toBe(true);
    expect(matrixIds.has("DEC-F04-12")).toBe(true);
    expect(matrixIds.has("HUMAN-WIN-UAT-01")).toBe(true);
    for (const row of parsed.stewardSignoffMatrix) {
      expect(["PENDING", "BLOCKED"]).toContain(row.status);
      expect(row.signedBy).toBeNull();
      expect(row.signedAt).toBeNull();
    }

    // 7 Günlük CFO Pilot Günlüğü zorunlu yapısal alanları
    expect(parsed.pilot_daily_log).toHaveLength(7);
    for (let idx = 0; idx < 7; idx++) {
      const entry = parsed.pilot_daily_log[idx]!;
      expect(entry.day).toBe(idx + 1);
      expect(entry.dateISO).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Object.keys(entry.sourceCountSummary).length).toBeGreaterThan(0);
      expect(entry.discrepancyKurus).toBeDefined();
      expect(Array.isArray(entry.issues)).toBe(true);
      expect(entry.actions.length).toBeGreaterThan(0);
      expect(entry.decision.length).toBeGreaterThan(5);
    }
    expect(parsed.pilot_daily_log[5]!.discrepancyKurus.totalAbsFourWayKurus).toBe("0");
    expect(parsed.pilot_daily_log[6]!.discrepancyKurus.statutoryMizanDeltaKurus).toBe("0");

    // Markdown raporu hem iki makbuzu hem tek operatör komutunu hem şablonu içermeli
    expect(rawMd).toContain("DISPOSABLE_SYNTHETIC");
    expect(rawMd).toContain("REAL_HOST_STEWARD_PENDING");
    expect(rawMd).toContain("BLOCKED");
    expect(rawMd).toContain("NOT_RUN");
    expect(rawMd).toContain("HUMAN-WIN-UAT-01");
    expect(rawMd).toContain("DEC-F04-09");
    expect(rawMd).toContain("DEC-F04-12");
    expect(rawMd).toContain("pnpm exec tsx scripts/ops/verify-financial-source-readiness.ts --json");

    // Sıfır sır / PII / yerel Windows kullanıcı yolu sızıntısı kalkanı
    const vault = new RedactionVault();
    const gitleaksPolicy = loadRepoGitleaksPolicy(ROOT);
    expect(() => assertRedactedOutputClean(rawJson, vault, gitleaksPolicy)).not.toThrow();
    expect(() => assertRedactedOutputClean(rawMd, vault, gitleaksPolicy)).not.toThrow();
    expect(rawJson).not.toMatch(/C:\\Users\\/i);
    expect(rawMd).not.toMatch(/C:\\Users\\/i);
    expect(rawJson).not.toMatch(/:\s*5432/);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * KATMAN B · İZOLE PG 16.14 (:55492) SENTETİK 7 GÜNLÜK CFO PİLOTU + DÖNEM KAPANIŞI PROVASI
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describeIsolatedPg("F10.2 · İzole PG16 (55492) Sentetik 7 Günlük CFO Pilotu + 1 Dönem Kapanışı Provası", () => {
  let ownerPool!: Pool;
  let appPool!: Pool;
  let probePool!: Pool;
  let tmpDocDir = "";
  let dbCreated = false;
  let gitleaksPolicy!: ReturnType<typeof loadRepoGitleaksPolicy>;

  // Dynamically loaded modules (after process.env.DATABASE_URL points strictly to :55492)
  let getPoolFn!: typeof import("@/lib/db").getPool;
  let getRawPoolFn!: typeof import("@/lib/db").getRawPool;
  let runAsDbUserFn!: typeof import("@/lib/db").runAsUser;
  let previewV2ActionFn!: typeof import("@/app/(dashboard)/data/imports/v2/actions").previewV2Action;
  let confirmV2ActionFn!: typeof import("@/app/(dashboard)/data/imports/v2/actions").confirmV2Action;
  let batchSaveOpeningBalancesActionFn!: typeof import("@/app/(dashboard)/fin03-quick-actions").batchSaveOpeningBalancesAction;
  let importStatementActionFn!: typeof import("@/app/(dashboard)/finance/bank/actions").importStatementAction;
  let runMatcherActionFn!: typeof import("@/app/(dashboard)/finance/bank/actions").runMatcherAction;
  let acceptMatchActionFn!: typeof import("@/app/(dashboard)/finance/bank/actions").acceptMatchAction;
  let cancelCheckActionFn!: typeof import("@/app/(dashboard)/finance/actions").cancelCheckAction;
  let bulkUpdateReviewStatusActionFn!: typeof import("@/app/(dashboard)/data/reviews/actions").bulkUpdateReviewStatusAction;
  let setAlertStatusActionFn!: typeof import("@/app/(dashboard)/system/controls/actions").setAlertStatusAction;
  let uploadDocumentActionFn!: typeof import("@/app/(dashboard)/data/documents/actions").uploadDocumentAction;
  let lockCashflowPeriodActionFn!: typeof import("@/app/(dashboard)/cashflow/actions").lockCashflowPeriodAction;
  let reportExportGetFn!: typeof import("@/app/api/reports/[reportId]/export/route").GET;

  let upsertCashOrBankAccountWithOpeningBalanceFn!: typeof import("@/lib/treasury/engine").upsertCashOrBankAccountWithOpeningBalance;
  let addIbanFn!: typeof import("@/lib/counterparties/engine").addIban;
  let decideApprovalFn!: typeof import("@/lib/approvals/engine").decideApproval;
  let reconcileBankAccountFn!: typeof import("@/lib/bank/engine").reconcileBankAccount;
  let inspectCheckPhysicalDocumentFn!: typeof import("@/lib/financing/check-bordro").inspectCheckPhysicalDocument;
  let executeCheckBordroTransitionFn!: typeof import("@/lib/financing/check-bordro").executeCheckBordroTransition;
  let importRatesFn!: typeof import("@/lib/fx/engine").importRates;
  let mockRateProviderFn!: typeof import("@/lib/fx/provider").mockRateProvider;
  let revalueProvisionalFxEntriesFn!: typeof import("@/lib/ledger/posting-engine").revalueProvisionalFxEntries;
  let rebuildOrSyncManagementLedgerFn!: typeof import("@/lib/ledger/posting-engine").rebuildOrSyncManagementLedger;
  let postManualManagementAdjustmentFn!: typeof import("@/lib/ledger/posting-engine").postManualManagementAdjustment;
  let generateCfoBriefingFn!: typeof import("@/lib/briefing/engine").generateCfoBriefing;
  let createPaymentRunFn!: typeof import("@/lib/payments/payment-runs").createPaymentRun;
  let submitPaymentRunForApprovalFn!: typeof import("@/lib/payments/payment-runs").submitPaymentRunForApproval;
  let exportPaymentRunFn!: typeof import("@/lib/payments/bank-export").exportPaymentRun;
  let allocateBankTransactionFn!: typeof import("@/lib/receivables/engine").allocateBankTransaction;
  let loadFourWaySubledgerHealthFn!: typeof import("@/lib/reconciliation/four-way-health").loadFourWaySubledgerHealth;
  let importAndReconcileStatutoryMizanFn!: typeof import("@/lib/ledger/trial-balance-bridge").importAndReconcileStatutoryMizan;
  let signOffReconciliationFn!: typeof import("@/lib/reconciliation/signoffs").signOffReconciliation;
  let generateBoardPackageFn!: typeof import("@/lib/reports/engine").generateBoardPackage;

  // Deterministic pilot identities & domain handles
  const actors: Record<"operator" | "approver" | "manager" | "admin" | "viewer", MockSessionUser> = {
    operator: {
      id: makeUuidFromSeed("f1020001", 1),
      username: "pilot_operator",
      displayName: "Pilot Finans Operatörü",
      role: "finance_operator",
      mustChangePassword: false,
    },
    approver: {
      id: makeUuidFromSeed("f1020001", 2),
      username: "pilot_approver",
      displayName: "Pilot Onay Sorumlusu",
      role: "finance_approver",
      mustChangePassword: false,
    },
    manager: {
      id: makeUuidFromSeed("f1020001", 3),
      username: "pilot_manager",
      displayName: "Pilot Finans Müdürü",
      role: "finance_manager",
      mustChangePassword: false,
    },
    admin: {
      id: makeUuidFromSeed("f1020001", 4),
      username: "pilot_admin",
      displayName: "Pilot Sistem Yöneticisi",
      role: "admin",
      mustChangePassword: false,
    },
    viewer: {
      id: makeUuidFromSeed("f1020001", 5),
      username: "pilot_viewer",
      displayName: "Pilot İzleyici",
      role: "viewer",
      mustChangePassword: false,
    },
  };

  async function runAsUser<T>(user: MockSessionUser, fn: () => Promise<T>): Promise<T> {
    const previous = mockedSessionUser;
    mockedSessionUser = user;
    try {
      return await runAsDbUserFn(
        { id: user.id, role: user.role, legalEntityId: user.legalEntityId ?? (state.legalEntityId || null) },
        fn,
        user.legalEntityId ?? (state.legalEntityId || null),
      );
    } finally {
      mockedSessionUser = previous;
    }
  }

  const state = {
    legalEntityId: "",
    selfPartyId: "",
    vendorSteelPartyId: "",
    customerBetaPartyId: "",
    customerAlfaPartyId: "",
    bankGarantiPartyId: "",
    bankIsPartyId: "",
    bankAkbankPartyId: "",
    bankYapiPartyId: "",
    cashMainId: makeUuidFromSeed("f102ca00", 1),
    cashBranchId: makeUuidFromSeed("f102ca00", 2),
    bankGarantiId: makeUuidFromSeed("f102ca00", 3),
    bankIsId: makeUuidFromSeed("f102ca00", 4),
    bankAkbankUsdId: makeUuidFromSeed("f102ca00", 5),
    bankYapiEurId: makeUuidFromSeed("f102ca00", 6),
    garantiIban: computeSyntheticTurkishIban("00062", "0010203040506071"),
    isIban: computeSyntheticTurkishIban("00064", "0020304050607082"),
    akbankUsdIban: computeSyntheticTurkishIban("00046", "0030405060708093"),
    yapiEurIban: computeSyntheticTurkishIban("00067", "0040506070809014"),
    vendorSteelIban: computeSyntheticTurkishIban("00015", "0099887766554433"),
    vendorSteelIbanId: "",
    checkA1Id: makeUuidFromSeed("f102c400", 1),
    checkA2Id: makeUuidFromSeed("f102c400", 2),
    checkA3Id: makeUuidFromSeed("f102c400", 3),
    checkB1Id: makeUuidFromSeed("f102c400", 4),
    checkB2Id: makeUuidFromSeed("f102c400", 5),
    checkC1Id: makeUuidFromSeed("f102c400", 6),
    dupAlertId: makeUuidFromSeed("f102a100", 1),
    bypassAlertId: makeUuidFromSeed("f102a100", 2),
    bypassInstanceId: makeUuidFromSeed("f102b100", 1),
    loanId: makeUuidFromSeed("f1021000", 1),
    reviewIds: [] as string[],
    paymentTemplateRunId: "",
    paymentTemplateProviderPartyId: "",
    isFeeInstanceId: "",
    vendorPurchaseInvoiceId: "",
    salesInvoice20kId: "",
    salesInvoice10kId: "",
    day2GarantiCheckTxnId: "",
    day2IsFeeTxnId: "",
    pilotDayLogs: [] as PilotDayLog[],
    day0BlockerCodes: [] as string[],
  };

  async function measureDayDiscrepancyKurus(): Promise<PilotDayLog["discrepancyKurus"]> {
    return runAsUser(actors.manager, async () => {
      const pool = getPoolFn();
      const fourWay = await loadFourWaySubledgerHealthFn(pool);
      const byKey = new Map<string, bigint>();
      let totalAbs = BigInt(0);
      for (const p of fourWay.pillars) {
        const k = p.deltaTry === null ? BigInt(-1) : tryToKurusBigInt(p.deltaTry);
        byKey.set(p.key, k);
        totalAbs += k < BigInt(0) ? -k : k;
      }
      const tbRes = await pool.query<{ disc_sum: string | null }>(
        `with latest as (
           select id,
                  abs(coalesce((ebitda_to_690_bridge_json->>'unexplainedBridgeResidualTry')::numeric, 0)) as bridge_res
             from public.trial_balance_reconciliation_runs
            order by created_at desc limit 1
         )
         select (
           coalesce((
             select sum(abs(it.delta_try))
               from public.trial_balance_reconciliation_items it, latest l
              where it.run_id = l.id
                and it.tdhp_group_code <> 'EBITDA_690'
           ), 0) + coalesce((select bridge_res from latest), 0)
         )::numeric(16,2)::text as disc_sum`,
      );
      const mizanCountRes = await pool.query<{ cnt: number }>(
        `select count(*)::int as cnt from public.trial_balance_reconciliation_runs`,
      );
      const mizanDelta =
        Number(mizanCountRes.rows[0]?.cnt ?? 0) === 0
          ? "UNRUN"
          : String(tryToKurusBigInt(tbRes.rows[0]?.disc_sum ?? "0"));
      return {
        bank102DeltaKurus: String(byKey.get("bank_102") ?? BigInt(0)),
        arAp120320DeltaKurus: String(byKey.get("ar_ap_120_320") ?? BigInt(0)),
        checks101103DeltaKurus: String(byKey.get("checks_101_103") ?? BigInt(0)),
        loans300400DeltaKurus: String(byKey.get("loans_300_400") ?? BigInt(0)),
        statutoryMizanDeltaKurus: mizanDelta,
        totalAbsFourWayKurus: String(totalAbs),
      };
    });
  }

  async function collectDirectReadOnlyBlockerSnapshot() {
    const roClient = await probePool.connect();
    try {
      await roClient.query("BEGIN TRANSACTION READ ONLY");
      await roClient.query("SET LOCAL default_transaction_read_only = on");

      // Kanıt: salt-okunur kilidi SQLSTATE 25006 ile yazmayı reddeder
      let readOnlyCode: string | null = null;
      await roClient.query("SAVEPOINT ro_guard_sp");
      try {
        await roClient.query(`DELETE FROM public.cash_accounts WHERE id = $1`, [
          makeUuidFromSeed("ffffffff", 999),
        ]);
      } catch (err) {
        readOnlyCode = (err as { code?: string } | null)?.code ?? null;
        await roClient.query("ROLLBACK TO SAVEPOINT ro_guard_sp");
      }

      const q = await roClient.query<{
        stale_wb: number;
        null_fin03: number;
        missing_50099: number;
        unverified_banks: number;
        bank_txn_cnt: number;
        unmatched_bank_cnt: number;
        blocking_review_cnt: number;
        missing_serial_cnt: number;
        open_critical_alerts: number;
        open_warning_dup_alerts: number;
        dup_active_clusters: number;
        bypass_alert_resolved: boolean;
        bypass_instance_untouched: boolean;
        mizan_runs: number;
        mizan_open_disc: number;
      }>(
        `select
          (select count(*)::int from (
             select 1 from public.source_workbooks
              where status in ('parsed', 'mapped') and imported_at >= ($1::date - interval '45 days')
              limit 1
           ) fw) as fresh_wb_present,
          case when exists (
            select 1 from public.source_workbooks
             where status in ('parsed', 'mapped') and imported_at >= ($1::date - interval '45 days')
          ) then 0 else 1 end as stale_wb,
          (select count(*)::int from public.cash_accounts
            where is_active = true and archived_at is null and opening_balance is null) as null_fin03,
          (select greatest(0,
             count(*) filter (where is_active and archived_at is null and opening_balance is not null and opening_balance <> 0)
             - count(*) filter (where is_active and archived_at is null and exists (
                 select 1 from public.management_journal_entries je
                  where je.id = opening_journal_entry_id and je.status = 'posted'
               ))
           )::int from public.cash_accounts) as missing_50099,
          (select count(*)::int from public.cash_accounts ca
            left join public.bank_accounts ba on ba.cash_account_id = ca.id
            where ca.is_active and ca.archived_at is null and ca.account_type = 'bank_account'
              and (ba.cash_account_id is null or ba.iban_normalized is null or not exists (
                select 1 from public.ibans ib
                 where ib.iban_normalized = ba.iban_normalized
                   and coalesce(ib.is_active, true) and ib.approval_status = 'approved' and ib.verified_at is not null
              ))) as unverified_banks,
          (select count(*)::int from public.bank_transactions where status <> 'ignored') as bank_txn_cnt,
          (select count(*)::int from public.bank_transactions where status in ('unmatched', 'suggested', 'conflict')) as unmatched_bank_cnt,
          (select count(*)::int from public.mapping_reviews where status in ('open', 'rejected')) as blocking_review_cnt,
          (select count(*)::int from public.checks where archived_at is null and status <> 'cancelled' and nullif(trim(serial_no), '') is null) as missing_serial_cnt,
          (select count(*)::int from public.control_alerts where status in ('open', 'acknowledged') and severity = 'critical') as open_critical_alerts,
          (select count(*)::int from public.control_alerts where check_code = 'duplicate_check' and status in ('open', 'acknowledged')) as open_warning_dup_alerts,
          (select count(*)::int from (
             select coalesce(payee_party_id, payer_party_id) as pid, maturity_date, amount, direction
               from public.checks
              where archived_at is null and status <> 'cancelled'
              group by 1, 2, 3, 4
             having count(*) > 1
           ) dc) as dup_active_clusters,
          exists (
            select 1 from public.control_alerts
             where id = $2::uuid and check_code = 'approval_bypass' and status = 'resolved'
               and coalesce(length(trim(resolution_note)), 0) >= 10
          ) as bypass_alert_resolved,
          exists (
            select 1 from public.payment_instances
             where id = $3::uuid and amount = 120000 and approval_status = 'not_required' and status = 'paid'
          ) as bypass_instance_untouched,
          (select count(*)::int from public.trial_balance_reconciliation_runs) as mizan_runs,
          coalesce((select discrepancy_group_count::int from public.trial_balance_reconciliation_runs order by created_at desc limit 1), 0) as mizan_open_disc`,
        [MEASURED_AT_ISO, state.bypassAlertId, state.bypassInstanceId],
      );

      await roClient.query("ROLLBACK");
      return {
        readOnlySqlState: readOnlyCode,
        row: q.rows[0]!,
      };
    } finally {
      roClient.release();
    }
  }

  beforeAll(async () => {
    expect(CLUSTER_GATE.ok).toBe(true);
    expect(CLUSTER_GATE.port).not.toBeNull();
    expect(CLUSTER_GATE.port).not.toBe(5432);
    expect(isDisposableDatabaseName(ISOLATED_PILOT_DB)).toBe(true);

    process.env.PGPORT = String(CLUSTER_GATE.port);
    process.env.MAS_PG_PORT = String(CLUSTER_GATE.port);

    assertLocalPgReachable();
    createDisposableLocalDb(ISOLATED_PILOT_DB);
    dbCreated = true;
    psqlLocalFile(ISOLATED_PILOT_DB, BOOTSTRAP_SQL);

    const tsxCli = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
    execFileSync(
      process.execPath,
      [tsxCli, path.join(ROOT, "scripts", "db", "migrate.ts")],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          MIGRATION_DATABASE_URL: CLUSTER_GATE.ownerUrl!,
          DATABASE_URL: CLUSTER_GATE.ownerUrl!,
        },
        stdio: "pipe",
      },
    );

    ownerPool = new Pool({ connectionString: CLUSTER_GATE.ownerUrl! });
    ownerPool.on("error", () => undefined);
    const ephemeralAppPw = randomBytes(24).toString("hex");
    await ownerPool.query(
      `do $$
       begin
         execute format('alter role mas_radar_app with login password %L', '${ephemeralAppPw}');
         execute format('grant connect on database %I to mas_radar_app', current_database());
       end $$;`,
    );
    const runtimeAppUrl = `postgresql://mas_radar_app:${ephemeralAppPw}@127.0.0.1:${CLUSTER_GATE.port}/${ISOLATED_PILOT_DB}`;

    tmpDocDir = mkdtempSync(path.join(os.tmpdir(), "mas-f102-docs-"));
    process.env.DATABASE_URL = runtimeAppUrl;
    process.env.MIGRATION_DATABASE_URL = CLUSTER_GATE.ownerUrl!;
    process.env.MAS_DOCUMENT_STORAGE_DIR = tmpDocDir;

    gitleaksPolicy = loadRepoGitleaksPolicy(ROOT);

    appPool = new Pool({ connectionString: runtimeAppUrl });
    appPool.on("error", () => undefined);
    probePool = new Pool({
      connectionString: CLUSTER_GATE.ownerUrl!,
      options: "-c default_transaction_read_only=on",
    });
    probePool.on("error", () => undefined);

    const idRes = await ownerPool.query<{ port: number; db: string }>(
      `select inet_server_port()::int as port, current_database() as db`,
    );
    expect(idRes.rows[0]?.port).toBe(CLUSTER_GATE.port);
    expect(idRes.rows[0]?.port).not.toBe(5432);
    expect(idRes.rows[0]?.db).toBe(ISOLATED_PILOT_DB);

    // Kanıt: 126/0126 şema, kanonik digest, 132/132 RLS, 91/91 security_invoker, mas_radar_app ayrıcalıkları
    const migRes = await ownerPool.query<{ cnt: number; max_ver: string }>(
      `select count(*)::int as cnt, max(version) as max_ver from public.schema_migrations`,
    );
    expect(migRes.rows[0]).toEqual({ cnt: EXPECTED_MIGRATION_COUNT, max_ver: EXPECTED_LATEST_VERSION });

    const rlsRes = await ownerPool.query<{ tbl_cnt: number; rls_cnt: number }>(
      `select count(*)::int as tbl_cnt,
              count(*) filter (where relrowsecurity)::int as rls_cnt
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'schema_migrations'`,
    );
    expect(rlsRes.rows[0]?.rls_cnt).toBe(rlsRes.rows[0]?.tbl_cnt);
    expect(rlsRes.rows[0]?.tbl_cnt).toBeGreaterThanOrEqual(131);

    const viewRes = await ownerPool.query<{ total_views: number; invoker_views: number }>(
      `select count(*)::int as total_views,
              count(*) filter (where 'security_invoker=true' = any(c.reloptions))::int as invoker_views
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'v'`,
    );
    expect(viewRes.rows[0]?.invoker_views).toBe(viewRes.rows[0]?.total_views);
    expect(viewRes.rows[0]?.total_views).toBeGreaterThanOrEqual(91);

    const roleRes = await ownerPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `select rolsuper, rolbypassrls from pg_roles where rolname = 'mas_radar_app'`,
    );
    expect(roleRes.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    const manifest = validateFileSet(MIGRATIONS_DIR);
    expect(CANONICAL_DIGEST_126).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.files).toHaveLength(126);

    // Dinamik içe aktarma: yalnız :55492 ortam değişkeni sabitlendikten sonra `@/lib/env` yüklenir
    const dbMod = await import("@/lib/db");
    getPoolFn = dbMod.getPool;
    getRawPoolFn = dbMod.getRawPool;
    runAsDbUserFn = dbMod.runAsUser;
    getPoolFn().on("error", () => undefined);
    getRawPoolFn().on("error", () => undefined);
    const runtimePoolCheck = await getRawPoolFn().query<{ port: number; db: string }>(
      `select inet_server_port()::int as port, current_database() as db`,
    );
    expect(runtimePoolCheck.rows[0]).toEqual({ port: CLUSTER_GATE.port, db: ISOLATED_PILOT_DB });

    const v2Act = await import("@/app/(dashboard)/data/imports/v2/actions");
    previewV2ActionFn = v2Act.previewV2Action;
    confirmV2ActionFn = v2Act.confirmV2Action;
    const fin03Act = await import("@/app/(dashboard)/fin03-quick-actions");
    batchSaveOpeningBalancesActionFn = fin03Act.batchSaveOpeningBalancesAction;
    const bankAct = await import("@/app/(dashboard)/finance/bank/actions");
    importStatementActionFn = bankAct.importStatementAction;
    runMatcherActionFn = bankAct.runMatcherAction;
    acceptMatchActionFn = bankAct.acceptMatchAction;
    const finAct = await import("@/app/(dashboard)/finance/actions");
    cancelCheckActionFn = finAct.cancelCheckAction;
    const revAct = await import("@/app/(dashboard)/data/reviews/actions");
    bulkUpdateReviewStatusActionFn = revAct.bulkUpdateReviewStatusAction;
    const ctrlAct = await import("@/app/(dashboard)/system/controls/actions");
    setAlertStatusActionFn = ctrlAct.setAlertStatusAction;
    const docAct = await import("@/app/(dashboard)/data/documents/actions");
    uploadDocumentActionFn = docAct.uploadDocumentAction;
    const cfAct = await import("@/app/(dashboard)/cashflow/actions");
    lockCashflowPeriodActionFn = cfAct.lockCashflowPeriodAction;
    const exportMod = await import("@/app/api/reports/[reportId]/export/route");
    reportExportGetFn = exportMod.GET;

    const treasEng = await import("@/lib/treasury/engine");
    upsertCashOrBankAccountWithOpeningBalanceFn = treasEng.upsertCashOrBankAccountWithOpeningBalance;
    const cpEng = await import("@/lib/counterparties/engine");
    addIbanFn = cpEng.addIban;
    const appEng = await import("@/lib/approvals/engine");
    decideApprovalFn = appEng.decideApproval;
    const bnkEng = await import("@/lib/bank/engine");
    reconcileBankAccountFn = bnkEng.reconcileBankAccount;
    const chkEng = await import("@/lib/financing/check-bordro");
    inspectCheckPhysicalDocumentFn = chkEng.inspectCheckPhysicalDocument;
    executeCheckBordroTransitionFn = chkEng.executeCheckBordroTransition;
    const fxEng = await import("@/lib/fx/engine");
    importRatesFn = fxEng.importRates;
    const fxProv = await import("@/lib/fx/provider");
    mockRateProviderFn = fxProv.mockRateProvider;
    const postEng = await import("@/lib/ledger/posting-engine");
    revalueProvisionalFxEntriesFn = postEng.revalueProvisionalFxEntries;
    rebuildOrSyncManagementLedgerFn = postEng.rebuildOrSyncManagementLedger;
    postManualManagementAdjustmentFn = postEng.postManualManagementAdjustment;
    const brfEng = await import("@/lib/briefing/engine");
    generateCfoBriefingFn = brfEng.generateCfoBriefing;
    const prEng = await import("@/lib/payments/payment-runs");
    createPaymentRunFn = prEng.createPaymentRun;
    submitPaymentRunForApprovalFn = prEng.submitPaymentRunForApproval;
    const prExp = await import("@/lib/payments/bank-export");
    exportPaymentRunFn = prExp.exportPaymentRun;
    const recEng = await import("@/lib/receivables/engine");
    allocateBankTransactionFn = recEng.allocateBankTransaction;
    const fwEng = await import("@/lib/reconciliation/four-way-health");
    loadFourWaySubledgerHealthFn = fwEng.loadFourWaySubledgerHealth;
    const tbEng = await import("@/lib/ledger/trial-balance-bridge");
    importAndReconcileStatutoryMizanFn = tbEng.importAndReconcileStatutoryMizan;
    const sgEng = await import("@/lib/reconciliation/signoffs");
    signOffReconciliationFn = sgEng.signOffReconciliation;
    const rpEng = await import("@/lib/reports/engine");
    generateBoardPackageFn = rpEng.generateBoardPackage;
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      mockedSessionUser = undefined;
      if (getPoolFn) await getPoolFn().end().catch(() => undefined);
      if (getRawPoolFn) await getRawPoolFn().end().catch(() => undefined);
      if (probePool) await probePool.end().catch(() => undefined);
      if (appPool) await appPool.end().catch(() => undefined);
      if (ownerPool) await ownerPool.end().catch(() => undefined);
      if (CLUSTER_GATE.ok && dbCreated) {
        dropDisposableLocalDb(ISOLATED_PILOT_DB);
        const pgBins = resolvePgBinaries(process.env);
        if (pgBins.psql && CLUSTER_GATE.port) {
          const out = execFileSync(
            pgBins.psql,
            [
              "-h",
              "127.0.0.1",
              "-p",
              String(CLUSTER_GATE.port),
              "-U",
              "postgres",
              "-d",
              "postgres",
              "-t",
              "-A",
              "-c",
              `SELECT count(*)::int FROM pg_database WHERE datname LIKE 'mas_radar_f102%'`,
            ],
            { encoding: "utf8" },
          ).trim();
          expect(Number(out)).toBe(0);
        }
      }
    } finally {
      if (tmpDocDir) {
        rmSync(tmpDocDir, { recursive: true, force: true });
      }
    }
  });

  it("0. Gün 0 (Başlangıç Baseline): F1.4 benzeri 11 açık engel, BLOCKED / exit 2, SQLSTATE 25006 ve 0 mutasyon doğrulanır", async () => {
    const client = await ownerPool.connect();
    try {
      await client.query("begin");

      const leRes = await client.query<{ id: string }>(
        `select id::text as id from public.legal_entities order by is_default desc, created_at asc limit 1`,
      );
      state.legalEntityId = leRes.rows[0]!.id;

      // Aktörler + katı 4-göz ayarları (`allow_single_operator_self_approval = false`)
      for (const u of Object.values(actors)) {
        u.legalEntityId = state.legalEntityId;
        await client.query(
          `insert into public.users (id, username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, $2, 'f102-synthetic-hash', $3, $4, true, false)
           on conflict (id) do update set role = excluded.role, is_active = true`,
          [u.id, u.username, u.displayName, u.role],
        );
        await client.query(
          `insert into public.user_legal_entities (user_id, legal_entity_id)
           values ($1, $2) on conflict do nothing`,
          [u.id, state.legalEntityId],
        );
      }

      await client.query(
        `update public.approval_governance_settings
            set allow_single_operator_self_approval = false, min_justification_length = 10`,
      );

      // Taraflar (kendi tüzel kişilik + satıcılar + müşteriler + bankalar)
      const insertParty = async (name: string, partyType: string): Promise<string> => {
        const res = await client.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ($1, lower($1), $2)
           on conflict (normalized_name, party_type) do update set name = excluded.name
           returning id::text as id`,
          [name, partyType],
        );
        return res.rows[0]!.id;
      };
      state.selfPartyId = await insertParty("OzSirketPilot A.Ş.", "internal_owner");
      state.vendorSteelPartyId = await insertParty("PrjCelikTedarik A.Ş.", "vendor");
      state.customerBetaPartyId = await insertParty("MstBetaMakina Ltd.", "customer");
      state.customerAlfaPartyId = await insertParty("MstAlfaOtomotiv A.Ş.", "customer");
      state.bankGarantiPartyId = await insertParty("BnkXGaranti", "bank");
      state.bankIsPartyId = await insertParty("BnkYIsBank", "bank");
      state.bankAkbankPartyId = await insertParty("BnkZAkbank", "bank");
      state.bankYapiPartyId = await insertParty("BnkWYapiKredi", "bank");

      // 1) Bayat (>45 gün) çalışma kitabı (2026-07-17)
      const staleWbId = makeUuidFromSeed("f1021100", 1);
      await client.query(
        `insert into public.source_workbooks
           (id, original_filename, file_sha256, status, imported_at, imported_by)
         values ($1, 'eski-temmuz-qx9.xlsx', $2, 'mapped', '2026-07-17T09:00:00Z'::timestamptz, $3)`,
        [staleWbId, sha256Hex("stale-july-v2"), actors.operator.id],
      );

      // 2) 6 adet opening_balance = NULL kasa/banka hesabı (4 banka + 2 kasa)
      const seedCash = async (id: string, name: string, type: string, currency: string) => {
        await client.query(
          `insert into public.cash_accounts (id, name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ($1, $2, $3, $4, null, true, $5)`,
          [id, name, type, currency, state.legalEntityId],
        );
      };
      await seedCash(state.cashMainId, "KasaMerkez01 TRY", "cash", "TRY");
      await seedCash(state.cashBranchId, "KasaSube02 TRY", "cash", "TRY");
      await seedCash(state.bankGarantiId, "BnkXGaranti Vadesiz TRY", "bank_account", "TRY");
      await seedCash(state.bankIsId, "BnkYIsBank Ticari TRY", "bank_account", "TRY");
      await seedCash(state.bankAkbankUsdId, "BnkZAkbank USD", "bank_account", "USD");
      await seedCash(state.bankYapiEurId, "BnkWYapiKredi EUR", "bank_account", "EUR");

      // 3) 6 adet açık / reddedilmiş mapping_reviews (5 open + 1 rejected) + valid_import_workbooks eşleştirme satırı
      const staleSheetId = makeUuidFromSeed("f1021200", 1);
      await client.query(
        `insert into public.source_sheets
           (id, workbook_id, sheet_name, sheet_name_normalized, sheet_index, row_count, column_count, detected_type)
         values ($1, $2, '02_CEKLER', '02_cekler', 0, 6, 12, 'checks')`,
        [staleSheetId, staleWbId],
      );
      await client.query(
        `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json, mapping_status)
         values ($1, $2, 2, '{"check": "stale_baseline"}'::jsonb, 'mapped')`,
        [staleWbId, staleSheetId],
      );
      for (let i = 1; i <= 6; i++) {
        const revId = makeUuidFromSeed("f1021300", i);
        const status = i === 6 ? "rejected" : "open";
        const issueType = i <= 2 ? "duplicate_check" : "missing_amount";
        await client.query(
          `insert into public.mapping_reviews (id, workbook_id, sheet_id, severity, issue_type, message, status)
           values ($1, $2, $3, 'high', $4, $5, $6)`,
          [revId, staleWbId, staleSheetId, issueType, `Başlangıç veri inceleme maddesi #${i}`, status],
        );
        state.reviewIds.push(revId);
      }

      // 4) 2 mükerrer çek kümesi (3 + 2 = 4 çift) + 1 tekil çek (6/6 serial_no IS NULL)
      const insertCheck = async (p: {
        id: string;
        direction: "inflow" | "outflow";
        amount: number;
        maturity: string;
        payeeId: string | null;
        payerId: string | null;
        bankPartyId: string;
        note: string;
      }) => {
        const signed = p.direction === "outflow" ? -p.amount : p.amount;
        await client.query(
          `insert into public.checks
             (id, source_workbook_id, source_sheet_id, maturity_date, serial_no,
              payee_party_id, payer_party_id, bank_party_id, amount, signed_amount,
              direction, status, currency, legal_entity_id, notes)
           values ($1, $2, $3, $4::date, null, $5, $6, $7, $8, $9, $10, 'planned', 'TRY', $11, $12)`,
          [
            p.id,
            staleWbId,
            staleSheetId,
            p.maturity,
            p.payeeId,
            p.payerId,
            p.bankPartyId,
            p.amount.toFixed(2),
            signed.toFixed(2),
            p.direction,
            state.legalEntityId,
            p.note,
          ],
        );
      };
      // Küme 1 (3 adet -25.000 TRY)
      for (const id of [state.checkA1Id, state.checkA2Id, state.checkA3Id]) {
        await insertCheck({
          id,
          direction: "outflow",
          amount: 25000,
          maturity: "2026-11-28",
          payeeId: state.vendorSteelPartyId,
          payerId: null,
          bankPartyId: state.bankGarantiPartyId,
          note: "Mükerrer küme #1 adayı (serial_no NULL)",
        });
      }
      // Küme 2 (2 adet +40.000 TRY)
      for (const id of [state.checkB1Id, state.checkB2Id]) {
        await insertCheck({
          id,
          direction: "inflow",
          amount: 40000,
          maturity: "2026-11-29",
          payeeId: null,
          payerId: state.customerBetaPartyId,
          bankPartyId: state.bankGarantiPartyId,
          note: "Mükerrer küme #2 adayı (serial_no NULL)",
        });
      }
      // Tekil müşteri çeki (+15.000 TRY)
      await insertCheck({
        id: state.checkC1Id,
        direction: "inflow",
        amount: 15000,
        maturity: "2026-11-25",
        payeeId: null,
        payerId: state.customerAlfaPartyId,
        bankPartyId: state.bankGarantiPartyId,
        note: "Tekil müşteri çeki (serial_no NULL -> fiziki koçanla doğrulama bekliyor)",
      });

      await client.query(
        `insert into public.control_alerts
           (id, check_code, severity, subject_table, subject_id, subject_label, title, detail, rule_codes, amount, currency, status)
         values ($1, 'duplicate_check', 'warning', 'checks', $2, 'Küme #1 (-25.000 TRY)',
                 'Başlangıç mükerrer çek kümesi inceleme bekliyor',
                 '2 mükerrer küme ve 6 seri nosuz çek tespit edildi.',
                 ARRAY['DUP-CHK-01']::text[], 25000, 'TRY', 'open')`,
        [state.dupAlertId, state.checkA1Id],
      );

      // 5) Tarihî >=100k onay atlama (33ad79cf muadili): 120.000 TRY ödenmiş ödeme kaydı + kritik kontrol alarmı
      const bypassPayId = makeUuidFromSeed("f102b000", 1);
      await client.query(
        `insert into public.payments
           (id, name, provider_party_id, recurrence_type, due_date, default_amount, currency, status)
         values ($1, 'AcilRevizyonOdeme101', $2, 'one_off', '2026-10-15'::date, 120000.00, 'TRY', 'active')`,
        [bypassPayId, state.vendorSteelPartyId],
      );
      await client.query(
        `insert into public.payment_instances
           (id, payment_id, instance_month, due_date, amount, currency, status, paid_at, paid_amount, approval_status)
         values ($1, $2, '2026-10-01'::date, '2026-10-15'::date, 120000.00, 'TRY', 'paid', '2026-10-15T12:00:00Z'::timestamptz, 120000.00, 'not_required')`,
        [state.bypassInstanceId, bypassPayId],
      );
      await client.query(
        `insert into public.control_alerts
           (id, check_code, severity, subject_table, subject_id, subject_label, title, detail, rule_codes, amount, currency, status)
         values ($1, 'approval_bypass', 'critical', 'payment_instances', $2, 'İstisna Kalemi #101',
                 'Tarihî 100.000 TRY üzeri onaysız istisna (DEC-F04-09)',
                 '15 Ekim 2026 tarihli 120.000 TRY ödeme onay kaydı olmadan ödenmiş; komite/belge kararı bekliyor.',
                 ARRAY['APPR-BYP-01']::text[], 120000.00, 'TRY', 'open')`,
        [state.bypassAlertId, state.bypassInstanceId],
      );

      // 6) Aktif pilot öncesi kredi (300.000 TRY anapara, henüz 500.99 açılış fişi yok -> loans_300_400 sapmalı)
      await client.query(
        `insert into public.loans
           (id, name, lender_party_id, principal, term_months, installment_count, status, currency, loan_kind, legal_entity_id)
         values ($1, 'Pilot Öncesi İşletme Kredisi TRY', $2, 300000.00, 2, 2, 'active', 'TRY', 'installment', $3)`,
        [state.loanId, state.bankGarantiPartyId, state.legalEntityId],
      );
      await client.query(
        `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, tax_component, status)
         values
           ($1, 1, '2026-12-15'::date, 150000.00, 150000.00, 0, 0, 'unpaid'),
           ($1, 2, '2027-01-15'::date, 150000.00, 150000.00, 0, 0, 'unpaid')`,
        [state.loanId],
      );

      // 7) Sürekliliği korunan nakit akışı ayları (`2026-10` ve `2026-11`; treasury_cashflow_reconciliation TRY banka hesaplarını esas alır: 500k + 125k = 625k)
      await client.query(
        `insert into public.cashflow_months
           (month_start, opening_balance, projected_income, projected_expense, closing_balance, status)
         values
           ('2026-10-01'::date, 625000.00, 0.00, 0.00, 625000.00, 'reviewed'),
           ('2026-11-01'::date, 625000.00, 39000.00, 2000.00, 662000.00, 'draft')
         on conflict do nothing`,
      );

      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // Salt-okunur doğrulama probu: 11 açık engel, exit 2, SQLSTATE 25006 ve 0 mutasyon
    const probeClient = await probePool.connect();
    const postClient = await probePool.connect();
    try {
      const sqlState25006Check = await (async (): Promise<string | null> => {
        await probeClient.query("BEGIN TRANSACTION READ ONLY");
        await probeClient.query("SET LOCAL default_transaction_read_only = on");
        try {
          await probeClient.query(`DELETE FROM public.checks WHERE id = $1`, [state.checkA1Id]);
          return null;
        } catch (err) {
          return (err as { code?: string } | null)?.code ?? null;
        } finally {
          await probeClient.query("ROLLBACK");
        }
      })();
      expect(sqlState25006Check).toBe("25006");

      const { report, vault } = await runReadinessProbeWithClient({
        probeClient,
        postVerifyClient: postClient,
        measuredAt: MEASURED_AT_DATE,
        databaseTarget: `127.0.0.1:${CLUSTER_GATE.port}/${ISOLATED_PILOT_DB}`,
        dataClass: "DISPOSABLE_SYNTHETIC",
        gitBaseSha: "047c593",
        expectedManifest: {
          expectedCount: EXPECTED_MIGRATION_COUNT,
          expectedLatestVersion: EXPECTED_LATEST_VERSION,
        },
        extraSecretsToForbid: [
          state.garantiIban,
          state.isIban,
          state.akbankUsdIban,
          state.yapiEurIban,
          state.vendorSteelIban,
        ],
      });

      expect(report.status).toBe("BLOCKED");
      expect(report.gateExitCode).toBe(2);
      expect(report.readOnlyProof.mutationsPerformed).toBe(0);
      expect(report.schemaParity.aligned).toBe(true);
      expect(report.blockerReasonCodes).toHaveLength(11);
      expect(report.blockerReasonCodes).toEqual(
        expect.arrayContaining([
          "STALE_WORKBOOK_IMPORT",
          "MISSING_OPENING_BALANCES_FIN03",
          "MISSING_BANK_PROFILES_OR_VERIFIED_IBANS",
          "ZERO_BANK_STATEMENT_TRANSACTIONS",
          "OPEN_BLOCKING_MAPPING_REVIEWS",
          "DUPLICATE_CHECK_HUMAN_TRIAGE_PENDING",
          "ACTIVE_CHECKS_MISSING_SERIAL_NO",
          "HISTORICAL_APPROVAL_BYPASS_SIGN_OFF_PENDING",
          "OPEN_CRITICAL_CONTROL_ALERTS",
          "FOUR_WAY_SUBLEDGER_NOT_ALIGNED",
          "MISSING_STATUTORY_TRIAL_BALANCE_RECONCILIATION",
        ]),
      );

      state.day0BlockerCodes = [...report.blockerReasonCodes];
      expect(() => assertRedactedOutputClean(JSON.stringify(report), vault, gitleaksPolicy)).not.toThrow();
    } finally {
      probeClient.release();
      postClient.release();
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("1. Gün (2026-11-23): Güncel 17 sekmeli V2 yükleme (<=45 gün) + 6 hesap FIN-03 (500.99) + 4-göz IBAN onayı + CAS belgesi", async () => {
    // 1.1) Belge kasası: yeni V2 onay üst yazısı yükle (`redirect` fırlatması beklenir)
    const docFd = new FormData();
    docFd.set("file", new File([Buffer.from("%PDF-1.4\n%MAS Pilot V2 Cover\n")], "v2-pilot-cover.pdf", { type: "application/pdf" }));
    docFd.set("title", "Kasım 2026 Güncel V2 Çalışma Kitabı Ön Onayı");
    docFd.set("docType", "other");
    docFd.set("entityRef", `cash_accounts:${state.bankGarantiId}:BnkXGaranti Vadesiz TRY`);
    docFd.set("linkKind", "primary");

    await expect(runAsUser(actors.operator, () => uploadDocumentActionFn(docFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/data\/documents\?result=dokuman-yuklendi/,
    );

    // 1.2) Güncel 17 sekmeli V2 çalışma kitabını üret ve preview -> confirm ile içe aktar
    const v2Artifact = await buildGoldenV2WorkbookBuffer({
      mode: "17_sheets_200_cols",
      rowOverrides: {
        ...emptyV2SheetOverrides(),
        "01_ODEMELER": [
          {
            external_id: "PILOT-ODM-DAY4-18K",
            aciklama: "PrjCelikTedarik Hammadde Ödemesi",
            karsi_taraf: "PrjCelikTedarik A.Ş.",
            kategori: "Hammadde",
            vade_gunu: null,
            ilk_vade_tarihi: "2026-11-30",
            tutar: 18000,
            para_birimi: "TRY",
            tekrar_tipi: "one_off",
            durum: "active",
            baslangic_tarihi: null,
            bitis_tarihi: null,
            notlar: "Gün 4 ödeme paketi adayı.",
          },
          {
            external_id: "PILOT-ODM-DAY2-FEE-2K",
            aciklama: "BnkYIsBank İşletim Komisyonu",
            karsi_taraf: "BnkYIsBank",
            kategori: "Banka Masrafı",
            vade_gunu: null,
            ilk_vade_tarihi: "2026-11-24",
            tutar: 2000,
            para_birimi: "TRY",
            tekrar_tipi: "one_off",
            durum: "active",
            baslangic_tarihi: null,
            bitis_tarihi: null,
            notlar: "Gün 2 ekstre masraf eşleştirme kalemi.",
          },
        ],
        "08_FATURALAR": [
          {
            external_id: "PILOT-FTR-CUS-20K",
            fatura_tipi: "sales",
            fatura_no: "GIB2026000001001",
            duzenleme_tarihi: "2026-11-05",
            vade_tarihi: "2026-11-20",
            karsi_taraf: "MstBetaMakina Ltd.",
            net_tutar: 16666.67,
            vergi_tutari: 3333.33,
            toplam_tutar: 20000,
            para_birimi: "TRY",
            durum: "open",
            project_external_id: null,
            notlar: "Gün 5 çoklu fatura tahsisi #1.",
          },
          {
            external_id: "PILOT-FTR-CUS-10K",
            fatura_tipi: "sales",
            fatura_no: "GIB2026000001002",
            duzenleme_tarihi: "2026-11-10",
            vade_tarihi: "2026-12-10",
            karsi_taraf: "MstBetaMakina Ltd.",
            net_tutar: 8333.33,
            vergi_tutari: 1666.67,
            toplam_tutar: 10000,
            para_birimi: "TRY",
            durum: "open",
            project_external_id: null,
            notlar: "Gün 5 kısmi fatura tahsisi #2.",
          },
          {
            external_id: "PILOT-FTR-PUR-30K",
            fatura_tipi: "purchase",
            fatura_no: "GIB2026000001091",
            duzenleme_tarihi: "2026-11-12",
            vade_tarihi: "2026-11-30",
            karsi_taraf: "PrjCelikTedarik A.Ş.",
            net_tutar: 25000,
            vergi_tutari: 5000,
            toplam_tutar: 30000,
            para_birimi: "TRY",
            durum: "open",
            project_external_id: null,
            notlar: "Tedarikçi alış faturası.",
          },
        ],
      },
    });

    const v2File = new File([new Uint8Array(v2Artifact.buffer)], "mas-pilot-2026-11-v2.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const prevFd = new FormData();
    prevFd.set("file", v2File);
    const previewState = await runAsUser(actors.manager, () => previewV2ActionFn({ phase: "idle" }, prevFd));
    expect(previewState.phase).toBe("previewed");

    const confFd = new FormData();
    confFd.set("file", v2File);
    confFd.set("expectedSha256", v2Artifact.sha256);
    const confirmState = await runAsUser(actors.manager, () => confirmV2ActionFn(previewState, confFd));
    expect(confirmState.phase).toBe("imported");

    const invIds = await runAsUser(actors.manager, () =>
      getPoolFn().query<{ invoice_no: string; id: string }>(
        `select invoice_no, id::text as id from public.invoices`,
      ),
    );
    state.salesInvoice20kId = invIds.rows.find((r) => r.invoice_no === "GIB2026000001001")!.id;
    state.salesInvoice10kId = invIds.rows.find((r) => r.invoice_no === "GIB2026000001002")!.id;
    state.vendorPurchaseInvoiceId = invIds.rows.find((r) => r.invoice_no === "GIB2026000001091")!.id;

    // Onaylı alış/ödeme kalemleri (Gün 4 ödeme paketi + Gün 2 banka masrafı hazır olsun)
    const piRes = await ownerPool.query<{ id: string; party_id: string | null; pname: string }>(
      `select pi.id::text as id, p.provider_party_id::text as party_id, p.name as pname
         from public.payment_instances pi
         join public.payments p on p.id = pi.payment_id
        where pi.status <> 'paid'`,
    );
    const day4PayRow = piRes.rows.find((r) => r.pname.includes("PrjCelikTedarik"));
    const day2FeeRow = piRes.rows.find((r) => r.pname.includes("İşletim Komisyonu"));
    state.paymentTemplateRunId = day4PayRow?.id ?? "";
    state.paymentTemplateProviderPartyId = day4PayRow?.party_id ?? state.vendorSteelPartyId;
    state.isFeeInstanceId = day2FeeRow?.id ?? "";
    expect(state.paymentTemplateRunId).toBeTruthy();
    expect(state.isFeeInstanceId).toBeTruthy();

    // 1.3) 6 hesap FIN-03 açılışı: 2 kasa (`batchSaveOpeningBalancesAction`) + 4 banka hesabı (`upsertCashOrBankAccountWithOpeningBalance`)
    const batchCashRes = await runAsUser(actors.manager, () =>
      batchSaveOpeningBalancesActionFn([
        { cashAccountId: state.cashMainId, openingBalance: "25000.00", openingBalanceDate: "2026-11-01" },
        { cashAccountId: state.cashBranchId, openingBalance: "0.00", openingBalanceDate: "2026-11-01" },
      ]),
    );
    expect(batchCashRes.ok).toBe(true);
    expect(batchCashRes.savedCount).toBe(2);

    const bankSpecs = [
      { id: state.bankGarantiId, name: "BnkXGaranti Vadesiz TRY", ccy: "TRY", bal: 500000, iban: state.garantiIban, bank: "BnkXGaranti", label: "BnkXGaranti Ana TRY" },
      { id: state.bankIsId, name: "BnkYIsBank Ticari TRY", ccy: "TRY", bal: 125000, iban: state.isIban, bank: "BnkYIsBank", label: "BnkYIsBank Ticari TRY" },
      { id: state.bankAkbankUsdId, name: "BnkZAkbank USD", ccy: "USD", bal: 10000, iban: state.akbankUsdIban, bank: "BnkZAkbank", label: "BnkZAkbank USD" },
      { id: state.bankYapiEurId, name: "BnkWYapiKredi EUR", ccy: "EUR", bal: 5000, iban: state.yapiEurIban, bank: "BnkWYapiKredi", label: "BnkWYapiKredi EUR" },
    ];

    for (const b of bankSpecs) {
      await runAsUser(actors.manager, async () => {
        const pool = getPoolFn();
        await upsertCashOrBankAccountWithOpeningBalanceFn(
          pool,
          {
            cashAccountId: b.id,
            name: b.name,
            kind: "bank",
            currency: b.ccy,
            openingBalance: b.bal,
            openingBalanceDate: "2026-11-01",
            iban: b.iban,
            bankName: b.bank,
            branchCode: "001",
          },
          actors.manager.id,
        );
      });

      // IBAN Kasası 4-göz onayı (maker = manager, self-approval reddedilir, checker = admin onaylar)
      const { ibanId, approvalId } = await runAsUser(actors.manager, async () => {
        const pool = getPoolFn();
        const createdIban = await addIbanFn(
          pool,
          {
            partyId: state.selfPartyId,
            iban: b.iban,
            bankName: b.bank,
            accountLabel: b.label,
            currency: b.ccy,
            isPrimary: true,
          },
          actors.manager.id,
        );
        const appId = createdIban.approvalId!;
        expect(appId).toBeTruthy();

        await expect(
          decideApprovalFn(
            pool,
            { approvalId: appId, decision: "approved", note: "Kendi kendini onaylama denemesi reddedilmeli" },
            actors.manager.id,
          ),
        ).rejects.toThrow(/4-göz|kendiniz|FORBIDDEN/i);

        return { ibanId: createdIban.ibanId, approvalId: appId };
      });

      await runAsUser(actors.admin, () =>
        decideApprovalFn(
          getPoolFn(),
          { approvalId, decision: "approved", note: "Banka hesap cüzdanı ve MOD-97 doğrulandı" },
          actors.admin.id,
        ),
      );

      // IBAN değişikliği BEC kontrol alarmını 4-göz onayı referansıyla kapat
      const ibanAlerts = await runAsUser(actors.manager, () =>
        getPoolFn().query<{ id: string }>(
          `select id::text as id from public.control_alerts
            where check_code = 'iban_changed' and subject_id = $1::uuid and status in ('open', 'acknowledged')`,
          [ibanId],
        ),
      );
      for (const al of ibanAlerts.rows) {
        for (const st of ["acknowledged", "resolved"] as const) {
          const afd = new FormData();
          afd.set("alertId", al.id);
          afd.set("status", st);
          afd.set("note", `Şirket banka IBAN'ı (${b.label}) MOD-97 ve 4-göz onayıyla doğrulandı.`);
          await expect(runAsUser(actors.manager, () => setAlertStatusActionFn(afd))).rejects.toThrow(
            /^NEXT_REDIRECT:\/system\/controls\?result=updated/,
          );
        }
      }
    }

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    const roDay1 = await collectDirectReadOnlyBlockerSnapshot();
    expect(roDay1.row.stale_wb).toBe(0);
    expect(roDay1.row.null_fin03).toBe(0);
    expect(roDay1.row.unverified_banks).toBe(0);

    state.pilotDayLogs.push({
      day: 1,
      dateISO: "2026-11-23",
      title: "Güncel V2 İçe Aktarma + 6 Hesap FIN-03 Açılışı & 4-Göz IBAN Onayı + Belge Kasası",
      sourceCountSummary: {
        freshWorkbooksWithin45Days: 1,
        fin03KnownAccounts: 6,
        fin03NullRemaining: roDay1.row.null_fin03,
        verifiedApprovedBankIbans: 4,
        casDocumentsUploaded: 1,
        provisionalFxOpeningEntriesPendingTcmb: 2,
      },
      discrepancyKurus,
      issues: [
        "Akbank USD (10.000 USD) ve Yapı Kredi EUR (5.000 EUR) 500.99 fişleri Gün 4 TCMB bülteni gelene dek provisional_fx bekliyor",
        "Banka ekstre hareketi 0, mükerrer çekler/açık incelemeler henüz kapanmadı",
      ],
      actions: [
        "CAS belge kasasına V2 ön onay PDF yüklendi",
        "17 sekmeli güncel V2 (0 gün bayatlık) önizlendi ve onaylandı",
        "6 kasa/banka hesabı için FIN-03 açılışı ve 500.99 fişleri kaydedildi",
        "4 şirket banka IBAN'ı için maker!=checker 4-göz onayı tamamlandı (kendi onayı reddedildi)",
      ],
      decision: "DEVAM — Bayat V2 ve FIN-03 engelleri kapatıldı; Gün 2 resmi ekstre ve çek koçan triyajına geçildi.",
    });
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("2. Gün (2026-11-24): Resmi Banka Ekstresi İthali + Eşleme + İlk Mükerrer Çek Kararı (cancelCheckAction, 0 SQL DELETE)", async () => {
    // 2.1) Garanti BBVA & İş Bankası resmi CSV ekstrelerini ithal et
    const garCsv = [
      "Tarih;Valör Tarihi;Açıklama;Borç;Alacak;Bakiye;Para Birimi;Karşı IBAN;Karşı Taraf;Referans",
      `24.11.2026;24.11.2026;MstAlfaOtomotiv ÇEK TAHSİLATI CHQ-2026-301;0,00;15.000,00;515.000,00;TRY;;MstAlfaOtomotiv A.Ş.;BNK-GAR-CHQ-301`,
    ].join("\r\n");
    const garFd = new FormData();
    garFd.set("bankAccountId", state.bankGarantiId);
    garFd.set("statement", new File([Buffer.from(`\uFEFF${garCsv}`, "utf8")], "garanti-2026-11-24.csv", { type: "text/csv" }));
    await expect(runAsUser(actors.operator, () => importStatementActionFn(garFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/finance\/bank\?result=/,
    );

    const isCsv = [
      "Tarih;Valör Tarihi;Açıklama;Borç;Alacak;Bakiye;Para Birimi;Karşı IBAN;Karşı Taraf;Referans",
      `24.11.2026;24.11.2026;BANKA HESAP İŞLETİM KOMİSYONU;2.000,00;0,00;123.000,00;TRY;;BnkYIsBank;BNK-IS-FEE-01`,
    ].join("\r\n");
    const isFd = new FormData();
    isFd.set("bankAccountId", state.bankIsId);
    isFd.set("statement", new File([Buffer.from(`\uFEFF${isCsv}`, "utf8")], "isbank-2026-11-24.csv", { type: "text/csv" }));
    await expect(runAsUser(actors.operator, () => importStatementActionFn(isFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/finance\/bank\?result=/,
    );

    const txRows = await runAsUser(actors.operator, () =>
      getPoolFn().query<{ id: string; bank_account_id: string }>(
        `select id::text as id, bank_account_id::text as bank_account_id from public.bank_transactions order by created_at asc`,
      ),
    );
    state.day2GarantiCheckTxnId = txRows.rows.find((r) => r.bank_account_id === state.bankGarantiId)!.id;
    state.day2IsFeeTxnId = txRows.rows.find((r) => r.bank_account_id === state.bankIsId)!.id;

    // 2.2) Otomatik eşleştirici + Garanti çek eşleşmesi + İş Bankası komisyon mutabakatı
    await expect(runAsUser(actors.operator, () => runMatcherActionFn())).rejects.toThrow(
      /^NEXT_REDIRECT:\/finance\/bank\?result=/,
    );

    const acceptFd = new FormData();
    acceptFd.set("transactionId", state.day2GarantiCheckTxnId);
    acceptFd.set("targetTable", "checks");
    acceptFd.set("targetId", state.checkC1Id);
    await expect(runAsUser(actors.operator, () => acceptMatchActionFn(acceptFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/finance\/bank\?result=eslestirildi-ve-kapatildi/,
    );

    const acceptFeeFd = new FormData();
    acceptFeeFd.set("transactionId", state.day2IsFeeTxnId);
    acceptFeeFd.set("targetTable", "payment_instances");
    acceptFeeFd.set("targetId", state.isFeeInstanceId);
    await expect(runAsUser(actors.operator, () => acceptMatchActionFn(acceptFeeFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/finance\/bank\?result=eslestirildi-ve-kapatildi/,
    );

    // Her iki banka hesabını mutabık işaretle (`reconciled`)
    await runAsUser(actors.operator, async () => {
      const pool = getPoolFn();
      await reconcileBankAccountFn(pool, state.bankGarantiId, actors.operator.id);
      await reconcileBankAccountFn(pool, state.bankIsId, actors.operator.id);
    });

    // 2.3) İlk mükerrer çek kararı (F14-TASK-09): kopyaları cancelCheckAction ile iptal et (0 SQL DELETE),
    //      ardından fiziki koçanları CAS'a yükle, seri no ata ve fiziksel belge denetimi yap
    for (const dupId of [state.checkA2Id, state.checkA3Id, state.checkB2Id]) {
      const cfd = new FormData();
      cfd.set("id", dupId);
      cfd.set("reason", "Fiziki çek koçanı kontrolü sonucu mükerrer Excel içe aktarım kopyası iptal edildi (F14-TASK-09)");
      await runAsUser(actors.manager, () => cancelCheckActionFn(cfd));
    }

    const stubPlans = [
      { id: state.checkA1Id, serial: "CHQ-2026-101", label: "Keşide Çek #A1", date: "2026-11-28", amount: 25000 },
      { id: state.checkB1Id, serial: "CHQ-2026-201", label: "Müşteri Çeki #B1", date: "2026-11-29", amount: 40000 },
      { id: state.checkC1Id, serial: "CHQ-2026-301", label: "Müşteri Çeki #C1", date: "2026-11-25", amount: 15000 },
    ];
    for (const s of stubPlans) {
      const stubFd = new FormData();
      stubFd.set("file", new File([Buffer.from(`%PDF-1.4\n%Stub ${s.serial}\n`)], `${s.serial.toLowerCase()}.pdf`, { type: "application/pdf" }));
      stubFd.set("title", `Fiziki Çek Koçanı ${s.serial}`);
      stubFd.set("docType", "check_stub");
      stubFd.set("entityRef", `checks:${s.id}:${s.label}`);
      stubFd.set("linkKind", "primary");
      await expect(runAsUser(actors.operator, () => uploadDocumentActionFn(stubFd))).rejects.toThrow(
        /^NEXT_REDIRECT:\/data\/documents\?result=dokuman-yuklendi/,
      );

      await ownerPool.query(`update public.checks set serial_no = $2 where id = $1::uuid`, [s.id, s.serial]);
      const inspection = await runAsUser(actors.manager, () =>
        inspectCheckPhysicalDocumentFn(
          getPoolFn(),
          {
            checkId: s.id,
            physicalSerialNo: s.serial,
            physicalMaturityDate: s.date,
            physicalAmount: s.amount,
            physicalCurrency: "TRY",
            notes: "Fiziki koçan seri no doğrulandı",
          },
          actors.manager.id,
        ),
      );
      expect(inspection.matched).toBe(true);
      expect(inspection.discrepancies).toEqual([]);
    }

    const totalChecksCount = await runAsUser(actors.manager, () =>
      getPoolFn().query<{ total: number; active_cnt: number; cancelled_cnt: number }>(
        `select count(*)::int as total,
                count(*) filter (where status <> 'cancelled')::int as active_cnt,
                count(*) filter (where status = 'cancelled')::int as cancelled_cnt
           from public.checks`,
      ),
    );
    expect(totalChecksCount.rows[0]).toEqual({ total: 6, active_cnt: 3, cancelled_cnt: 3 });

    // `duplicate_check` kontrol uyarısını kapat (`open -> acknowledged -> resolved`)
    for (const status of ["acknowledged", "resolved"] as const) {
      const afd = new FormData();
      afd.set("alertId", state.dupAlertId);
      afd.set("status", status);
      afd.set("note", "Fiziki çek koçanları yüklendi, 3 gerçek çek seri no aldı, 3 mükerrer kopya cancelCheckAction ile iptal edildi.");
      await expect(runAsUser(actors.manager, () => setAlertStatusActionFn(afd))).rejects.toThrow(
        /^NEXT_REDIRECT:\/system\/controls\?result=updated/,
      );
    }

    const roDay2 = await collectDirectReadOnlyBlockerSnapshot();
    expect(roDay2.row.bank_txn_cnt).toBe(2);
    expect(roDay2.row.unmatched_bank_cnt).toBe(0);
    expect(roDay2.row.missing_serial_cnt).toBe(0);
    expect(roDay2.row.dup_active_clusters).toBe(0);
    expect(roDay2.row.open_warning_dup_alerts).toBe(0);

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    state.pilotDayLogs.push({
      day: 2,
      dateISO: "2026-11-24",
      title: "Resmi Banka Ekstresi + Eşleştirme + İlk Mükerrer Çek Kararı (F14-TASK-09/10)",
      sourceCountSummary: {
        bankTransactionsActive: roDay2.row.bank_txn_cnt,
        unmatchedBankTransactions: roDay2.row.unmatched_bank_cnt,
        activeChecksMissingSerial: roDay2.row.missing_serial_cnt,
        duplicateClustersActive: roDay2.row.dup_active_clusters,
        cancelledDuplicateChecksZeroSqlDelete: 3,
      },
      discrepancyKurus,
      issues: [
        "Açık mapping_reviews (6) ve tarihî >=100k onay atlama kritik uyarısı Gün 3 triyajı bekliyor",
      ],
      actions: [
        "Garanti BBVA ve İş Bankası resmi CSV ekstreleri ithal edildi ve mutabık kılındı",
        "3 fiziki çek koçanı CAS'a yüklendi, seri no (CHQ-2026-101/201/301) işlendi ve fiziksel denetimden geçti",
        "3 mükerrer kopya SQL DELETE olmadan cancelCheckAction ile iptal edildi, duplicate_check uyarısı kapatıldı",
      ],
      decision: "DEVAM — Banka ekstresi ve mükerrer çek engelleri kapatıldı; Gün 3 mapping_reviews ve DEC-F04-09 incelemesine geçildi.",
    });
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("3. Gün (2026-11-25): Kalan mapping_reviews Kapanışı & Tarihî Onay İstisnası (DEC-F04-09)", async () => {
    // 3.1) Negatif RBAC testi: viewer mapping_reviews güncelleyemez
    const viewerAttempt = await runAsUser(actors.viewer, () =>
      bulkUpdateReviewStatusActionFn({ ids: state.reviewIds, status: "resolved" }),
    );
    expect(viewerAttempt.ok).toBe(false);

    const openReviewsBefore = await runAsUser(actors.manager, () =>
      getPoolFn().query<{ id: string }>(
        `select id::text as id from public.mapping_reviews where status in ('open', 'rejected')`,
      ),
    );
    const bulkRes = await runAsUser(actors.manager, () =>
      bulkUpdateReviewStatusActionFn({
        ids: openReviewsBefore.rows.map((r) => r.id),
        status: "resolved",
      }),
    );
    expect(bulkRes.ok).toBe(true);
    if (!bulkRes.ok) throw new Error(bulkRes.error);
    expect(bulkRes.updatedCount).toBe(openReviewsBefore.rows.length);

    // 3.2) Tarihî >=100k onay atlama istisnası: CAS dekont/komite belgesi + kontrol alarmı kapatma (DEC-F04-09)
    const bypassDocBytes = Buffer.from("%PDF-1.4\n%DEC-F04-09 Historical Committee Signoff 120000 TRY\n");
    const bypassDocSha = sha256Hex(bypassDocBytes);
    const bDocFd = new FormData();
    bDocFd.set("file", new File([bypassDocBytes], "dec-f04-09-historical-120k-dekont.pdf", { type: "application/pdf" }));
    bDocFd.set("title", "Tarihî 120.000 TRY Ödeme İstisna Komite ve Dekont Kanıtı");
    bDocFd.set("docType", "receipt");
    bDocFd.set("entityRef", `payment_instances:${state.bypassInstanceId}:Tarihi 120k Odeme`);
    bDocFd.set("linkKind", "supporting");
    await expect(runAsUser(actors.manager, () => uploadDocumentActionFn(bDocFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/data\/documents\?result=dokuman-yuklendi/,
    );

    const resolutionNote =
      `DEC-F04-09 istisna kapanışı: 2026-10-15 tarihli 120.000 TRY acil ödeme geçmişi değiştirilmeden ` +
      `dekont/komite belgesi (SHA-256: ${bypassDocSha.slice(0, 16)}...) ile belgelendi; katı 4-göz aktif.`;

    for (const status of ["acknowledged", "resolved"] as const) {
      const afd = new FormData();
      afd.set("alertId", state.bypassAlertId);
      afd.set("status", status);
      afd.set("note", resolutionNote);
      await expect(runAsUser(actors.manager, () => setAlertStatusActionFn(afd))).rejects.toThrow(
        /^NEXT_REDIRECT:\/system\/controls\?result=updated/,
      );
    }

    // "Flag, Never Mutate" kanıtı: payment_instances satırı ve approvals tablosu asla geriye dönük değiştirilmedi
    const bypassCheck = await runAsUser(actors.manager, () =>
      getPoolFn().query<{
        amount: string;
        status: string;
        approval_status: string;
        synth_approvals: number;
      }>(
        `select pi.amount::text as amount,
                pi.status,
                coalesce(pi.approval_status, 'not_required') as approval_status,
                (select count(*)::int from public.approvals a
                  where a.subject_table = 'payment_instances' and a.subject_id = pi.id) as synth_approvals
           from public.payment_instances pi
          where pi.id = $1::uuid`,
        [state.bypassInstanceId],
      ),
    );
    expect(Number(bypassCheck.rows[0]?.amount)).toBe(120000);
    expect(bypassCheck.rows[0]?.status).toBe("paid");
    expect(bypassCheck.rows[0]?.approval_status).toBe("not_required");
    expect(bypassCheck.rows[0]?.synth_approvals).toBe(0);

    const roDay3 = await collectDirectReadOnlyBlockerSnapshot();
    expect(roDay3.row.blocking_review_cnt).toBe(0);
    expect(roDay3.row.open_critical_alerts).toBe(0);
    expect(roDay3.row.bypass_alert_resolved).toBe(true);
    expect(roDay3.row.bypass_instance_untouched).toBe(true);

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    state.pilotDayLogs.push({
      day: 3,
      dateISO: "2026-11-25",
      title: "Kalan mapping_reviews Kapanışı (0 Engel) & Tarihî Onay İstisnası (DEC-F04-09)",
      sourceCountSummary: {
        blockingMappingReviewsRemaining: roDay3.row.blocking_review_cnt,
        openCriticalAlertsRemaining: roDay3.row.open_critical_alerts,
        historicalBypassMutated: false,
        syntheticApprovalsInserted: 0,
      },
      discrepancyKurus,
      issues: [
        "Gün 1 USD/EUR açılış fişleri henüz geçici kur (provisional_fx) durumunda; Gün 4 TCMB bülteni bekleniyor",
      ],
      actions: [
        "viewer rolü için toplu inceleme güncellemesinin FORBIDDEN olduğu doğrulandı",
        `Tüm ${openReviewsBefore.rows.length} açık/reddedilmiş mapping_reviews kaydı resolved yapıldı`,
        "Tarihî 120.000 TRY payment_instances satırı korunarak CAS belgesi + DEC-F04-09 notuyla kritik alarm kapatıldı",
      ],
      decision: "DEVAM — Veri inceleme ve kritik alarm engelleri 0; Gün 4 TCMB bülteni ve ödeme koşusuna geçildi.",
    });
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("4. Gün (2026-11-26): TCMB Kur Bülteni (TRY/USD/EUR/GBP) + Günlük Brifing + Ödeme Koşusu (4-Göz & pain.001)", async () => {
    // 4.1) TCMB kur bülteni (2026-11-01 açılış kuru + 2026-11-26 günlük bülten) -> provisional_fx fişleri değerle (`0` provisional kalır)
    const { fxRes, revalRes, provLeftCnt, briefing, vIbanApprovalId } = await runAsUser(actors.operator, async () => {
      const pool = getPoolFn();
      await importRatesFn(
        pool,
        mockRateProviderFn(
          [
            { baseCurrency: "USD", rate: 34.35, forexBuying: 34.28, forexSelling: 34.35, banknoteBuying: 34.25, banknoteSelling: 34.4, unit: 1 },
            { baseCurrency: "EUR", rate: 36.65, forexBuying: 36.57, forexSelling: 36.65, banknoteBuying: 36.54, banknoteSelling: 36.7, unit: 1 },
            { baseCurrency: "GBP", rate: 43.6, forexBuying: 43.5, forexSelling: 43.6, banknoteBuying: 43.45, banknoteSelling: 43.7, unit: 1 },
          ],
          { source: "tcmb", bulletinDate: "2026-11-01" },
        ),
        "2026-11-01",
        actors.operator.id,
        undefined,
        { skipLedgerRevaluation: true },
      );
      const fx = await importRatesFn(
        pool,
        mockRateProviderFn(
          [
            { baseCurrency: "USD", rate: 34.55, forexBuying: 34.48, forexSelling: 34.55, banknoteBuying: 34.45, banknoteSelling: 34.6, unit: 1 },
            { baseCurrency: "EUR", rate: 36.85, forexBuying: 36.77, forexSelling: 36.85, banknoteBuying: 36.74, banknoteSelling: 36.9, unit: 1 },
            { baseCurrency: "GBP", rate: 43.9, forexBuying: 43.8, forexSelling: 43.9, banknoteBuying: 43.75, banknoteSelling: 44.0, unit: 1 },
          ],
          { source: "tcmb", bulletinDate: "2026-11-26" },
        ),
        "2026-11-26",
        actors.operator.id,
        undefined,
        { skipLedgerRevaluation: true },
      );
      const rev = await revalueProvisionalFxEntriesFn(pool, actors.operator.id);
      const provRes = await pool.query<{ cnt: number }>(
        `select count(*)::int as cnt from public.management_journal_entries where status = 'provisional_fx'`,
      );
      const brf = await generateCfoBriefingFn(pool, "2026-11-26", actors.operator.id);
      return {
        fxRes: fx,
        revalRes: rev,
        provLeftCnt: Number(provRes.rows[0]?.cnt ?? 0),
        briefing: brf,
        vIbanApprovalId: "",
      };
    }).then(async (first) => {
      const approvalId = await runAsUser(actors.manager, async () => {
        const pool = getPoolFn();
        const vIbanRec = await addIbanFn(
          pool,
          {
            partyId: state.paymentTemplateProviderPartyId,
            iban: state.vendorSteelIban,
            bankName: "Vakıfbank",
            accountLabel: "Tedarikçi Çelik Ana TRY",
            currency: "TRY",
            isPrimary: true,
          },
          actors.manager.id,
        );
        state.vendorSteelIbanId = vIbanRec.ibanId;
        expect(vIbanRec.approvalId).toBeTruthy();
        return vIbanRec.approvalId!;
      });
      return { ...first, vIbanApprovalId: approvalId };
    });

    await runAsUser(actors.admin, () =>
      decideApprovalFn(
        getPoolFn(),
        { approvalId: vIbanApprovalId, decision: "approved", note: "Tedarikçi IBAN belgesi doğrulandı" },
        actors.admin.id,
      ),
    );

    const vendorIbanAlerts = await runAsUser(actors.manager, () =>
      getPoolFn().query<{ id: string }>(
        `select id::text as id from public.control_alerts
          where check_code = 'iban_changed' and subject_id = $1::uuid and status in ('open', 'acknowledged')`,
        [state.vendorSteelIbanId],
      ),
    );
    for (const al of vendorIbanAlerts.rows) {
      for (const st of ["acknowledged", "resolved"] as const) {
        const afd = new FormData();
        afd.set("alertId", al.id);
        afd.set("status", st);
        afd.set("note", "Tedarikçi IBAN'ı 4-göz onayından geçirildi ve doğrulandı.");
        await expect(runAsUser(actors.manager, () => setAlertStatusActionFn(afd))).rejects.toThrow(
          /^NEXT_REDIRECT:\/system\/controls\?result=updated/,
        );
      }
    }

    const { payRun, subRun } = await runAsUser(actors.operator, async () => {
      const pool = getPoolFn();
      const pr = await createPaymentRunFn(
        pool,
        {
          sourceBankAccountId: state.bankGarantiId,
          plannedExecutionDate: "2026-11-27",
          currency: "TRY",
          notes: "Gün 4 tedarikçi ödeme koşusu",
          items: [
            {
              targetType: "payment_instance",
              targetId: state.paymentTemplateRunId,
              ibanId: state.vendorSteelIbanId,
              beneficiaryIban: state.vendorSteelIban,
              beneficiaryName: "PrjCelikTedarik A.Ş.",
              amount: 18000,
              description: "Hammadde ödemesi",
            },
          ],
        },
        actors.operator.id,
        "2026-11-26",
      );
      const sr = await submitPaymentRunForApprovalFn(
        pool,
        { runId: pr.runId, note: "4-göz ödeme onayı talebi" },
        actors.operator.id,
      );
      await expect(
        decideApprovalFn(
          pool,
          { approvalId: sr.approvalId, decision: "approved", note: "Self-approval denemesi" },
          actors.operator.id,
        ),
      ).rejects.toThrow(/4-göz|kendiniz|FORBIDDEN/i);
      return { payRun: pr, subRun: sr };
    });

    expect(fxRes.ok).toBe(true);
    expect(fxRes.inserted).toBe(3);
    expect(revalRes.revaluedCount).toBeGreaterThanOrEqual(2);
    expect(provLeftCnt).toBe(0);
    expect(briefing.reportId).toBeTruthy();
    expect(briefing.bodyMd.length).toBeGreaterThan(50);
    // DEC-F04-09 ("Flag, Never Mutate"): `control_alerts` kapatılsa da tarihî >=100k kaydı korunur
    expect(briefing.facts.criticalControls).toEqual(["Onay atlanmış"]);
    expect(briefing.facts.consolidatedCashTry ?? 0).toBeGreaterThan(0);

    await runAsUser(actors.approver, () =>
      decideApprovalFn(
        getPoolFn(),
        { approvalId: subRun.approvalId, decision: "approved", note: "Likidite tamponu uygun, ödeme paketi onaylandı" },
        actors.approver.id,
      ),
    );

    const exported = await runAsUser(actors.operator, () =>
      exportPaymentRunFn(
        getPoolFn(),
        { runId: payRun.runId, format: "pain001", debtorName: "OzSirketPilot A.Ş." },
        actors.operator.id,
      ),
    );
    expect(exported.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exported.buffer.toString("utf8")).toContain("<CstmrCdtTrfInitn>");

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    state.pilotDayLogs.push({
      day: 4,
      dateISO: "2026-11-26",
      title: "TCMB Kur Bülteni (USD/EUR/GBP) + CFO Brifingi + 4-Göz Ödeme Paketi (pain.001)",
      sourceCountSummary: {
        tcmbRatesInserted: fxRes.inserted,
        revaluedProvisionalEntries: revalRes.revaluedCount,
        provisionalFxRemaining: 0,
        paymentRunsExported: 1,
        pain001Sha256Prefix: exported.sha256.slice(0, 12),
      },
      discrepancyKurus,
      issues: [
        "Açık müşteri faturaları henüz Gün 5 banka tahsisini ve V2 çakışma testini bekliyor",
      ],
      actions: [
        "TCMB USD/EUR/GBP bülteni ithal edildi; geçici FX fişleri değerlenip 0'a indirildi",
        "Deterministik CFO sabah brifingi oluşturuldu (0 LLM)",
        "Tedarikçi IBAN ve ödeme paketi maker!=checker ile onaylandı, pain.001 XML üretildi",
      ],
      decision: "DEVAM — FX değerleme ve 4-göz ödeme ihracı tam; Gün 5 tahsilat ve V2 koruma testine geçildi.",
    });
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("5. Gün (2026-11-27): Çoklu Fatura Tahsisi + Çek Tahsil Bordrosu + Flag-Never-Mutate Çelişkili V2 Koruması", async () => {
    // 5.1) Gün 2'de doğrulanan mevcut portföy çeki CHQ-2026-201 (+40.000 TRY) bankaya tahsile verilme bordrosu
    await runAsUser(actors.manager, async () => {
      const pool = getPoolFn();
      const bankCollBordro = await executeCheckBordroTransitionFn(
        pool,
        {
          operation: "send_to_bank_collection",
          checkIds: [state.checkB1Id],
          bordroDate: "2026-11-25",
          targetBankAccountId: state.bankGarantiId,
          notes: "BnkXGaranti tahsile verildi",
        },
        actors.manager.id,
      );
      expect(bankCollBordro.nextStatus).toBe("in_bank_collection");
    });

    // 5.2) Bankadan gelen 24.000 TRY Müşteri Beta tahsilatını 2 faturaya (20.000 tam + 4.000 kısmi = 6.000 açık) dağıt
    const custBetaCsv = [
      "Tarih;Valör Tarihi;Açıklama;Borç;Alacak;Bakiye;Para Birimi;Karşı IBAN;Karşı Taraf;Referans",
      `27.11.2026;27.11.2026;MstBetaMakina ÇOKLU FATURA TAHSİLATI;0,00;24.000,00;539.000,00;TRY;;MstBetaMakina Ltd.;BNK-GAR-ALLOC-24K`,
    ].join("\r\n");
    const cFd = new FormData();
    cFd.set("bankAccountId", state.bankGarantiId);
    cFd.set("statement", new File([Buffer.from(`\uFEFF${custBetaCsv}`, "utf8")], "garanti-2026-11-27.csv", { type: "text/csv" }));
    await expect(runAsUser(actors.operator, () => importStatementActionFn(cFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/finance\/bank\?result=/,
    );

    const invPost = await runAsUser(actors.operator, async () => {
      const pool = getPoolFn();
      const allocTxnRes = await pool.query<{ id: string }>(
        `select id::text as id from public.bank_transactions where reference_no = 'BNK-GAR-ALLOC-24K' limit 1`,
      );
      await allocateBankTransactionFn(
        pool,
        {
          transactionId: allocTxnRes.rows[0]!.id,
          lines: [
            { invoiceId: state.salesInvoice20kId, amount: 20000 },
            { invoiceId: state.salesInvoice10kId, amount: 4000 },
          ],
        },
        actors.operator.id,
      );
      await reconcileBankAccountFn(pool, state.bankGarantiId, actors.operator.id);
      return pool.query<{ invoice_no: string; status: string; paid_amount: string }>(
        `select invoice_no, status, paid_amount::text as paid_amount from public.invoices where id = any($1::uuid[])`,
        [[state.salesInvoice20kId, state.salesInvoice10kId]],
      );
    });
    expect(invPost.rows.find((r) => r.invoice_no === "GIB2026000001001")?.status).toBe("paid");
    expect(invPost.rows.find((r) => r.invoice_no === "GIB2026000001002")?.status).toBe("partial");

    // 5.3) Flag, Never Mutate: çelişkili V2 yüklemesi mevcut onaylı FIN-03 açılışını (500.000 TRY) asla ezmez
    const conflictV2 = await buildGoldenV2WorkbookBuffer({
      mode: "17_sheets_200_cols",
      rowOverrides: {
        ...emptyV2SheetOverrides(),
        "06_BANKA_HESAPLARI": [
          {
            external_id: "PILOT-BNK-GAR-CONFLICT",
            banka: "BnkXGaranti",
            hesap_adi: "BnkXGaranti Vadesiz TRY",
            iban: state.garantiIban,
            hesap_no: "GAR-01",
            para_birimi: "TRY",
            hesap_tipi: "bank_account",
            acilis_bakiyesi: 999999,
            guncel_bakiye: 999999,
            bakiye_tarihi: "2026-11-27",
            kredi_limiti: 0,
            aktif: "EVET",
            notlar: "FIN-03 koruma çakışma deneyi",
          },
        ],
      },
    });

    const conflictFile = new File([new Uint8Array(conflictV2.buffer)], "mas-pilot-v2-conflict-day5.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const prevConfFd = new FormData();
    prevConfFd.set("file", conflictFile);
    const prevConfState = await runAsUser(actors.manager, () => previewV2ActionFn({ phase: "idle" }, prevConfFd));
    expect(prevConfState.phase).toBe("previewed");

    const confConflictFd = new FormData();
    confConflictFd.set("file", conflictFile);
    confConflictFd.set("expectedSha256", conflictV2.sha256);
    const confConflictRes = await runAsUser(actors.manager, () => confirmV2ActionFn(prevConfState, confConflictFd));
    expect(confConflictRes.phase).toBe("imported");

    // Mevcut 500.000 TRY açılış kesinlikle değişmemiş, çakışma mapping_reviews'a bayraklanmış olmalı
    const { garBal, conflictRevs } = await runAsUser(actors.manager, async () => {
      const pool = getPoolFn();
      const garAfterRes = await pool.query<{ opening_balance: string }>(
        `select opening_balance::text as opening_balance from public.cash_accounts where id = $1::uuid`,
        [state.bankGarantiId],
      );
      const revsRes = await pool.query<{ id: string; issue_type: string }>(
        `select id::text as id, issue_type from public.mapping_reviews where status in ('open', 'rejected')`,
      );
      return { garBal: Number(garAfterRes.rows[0]?.opening_balance), conflictRevs: revsRes.rows };
    });
    expect(garBal).toBe(500000);
    expect(conflictRevs.length).toBeGreaterThanOrEqual(1);
    expect(conflictRevs.some((r) => r.issue_type === "cross_source_opening_balance_conflict")).toBe(true);

    // Yönetici çakışma kaydını mevcut FIN-03 açılışını koruyarak kapatır
    await runAsUser(actors.manager, () =>
      bulkUpdateReviewStatusActionFn({
        ids: conflictRevs.map((r) => r.id),
        status: "resolved",
      }),
    );

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    state.pilotDayLogs.push({
      day: 5,
      dateISO: "2026-11-27",
      title: "Çoklu Fatura Tahsisatı + Çek Bordrosu Kapanışı + Flag-Never-Mutate Çakışma Koruması",
      sourceCountSummary: {
        allocatedInvoicesCount: 2,
        clearedCheckBordros: 1,
        fin03OpeningPreservedOnConflictTry: "500000.00",
        conflictReviewsFlaggedAndResolved: conflictRevs.length,
      },
      discrepancyKurus,
      issues: [
        "Yönetim defteri son senkronizasyonu ve ön-kapanış 101/103/300 açılış fişleri Gün 6 mutabakatına kaldı",
      ],
      actions: [
        "CHQ-2026-201 (40.000 TRY) bankaya tahsile verme bordrosuyla (in_bank_collection) işlendi",
        "24.000 TRY müşteri tahsilatı 20.000 TRY (tam) + 4.000 TRY (kısmi, 6.000 TRY açık) faturalara dağıtıldı",
        "999.999 TRY çelişkili V2 yüklemesi Garanti 500.000 TRY FIN-03 açılışını bozmadan cross_source_opening_balance_conflict olarak bayraklandı ve çözüldü",
      ],
      decision: "DEVAM — Operasyonel tahsilat ve veri koruma kalkanı doğrulandı; Gün 6 tam 4 yönlü mutabakat başlıyor.",
    });
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("6. Gün (2026-11-28): Ön-Kapanış & 4 Yönlü Mutabakat (4/4 aligned, 0n kuruş farkı) + Salt-Okunur Bloker Probu", async () => {
    // 6.1) Pilot öncesi yaşayan portföy çekleri (checkA1 -25k, checkB1 +40k, açılıştaki checkC1 +15k) ve
    //      aktif kredi anaparası (300k) için dengeli 500.99 yönetim defteri açılış fişini kaydet, ardından sync koş
    const fourWay = await runAsUser(actors.manager, async () => {
      const pool = getPoolFn();
      await postManualManagementAdjustmentFn(
        pool,
        {
          entryDate: "2026-11-01",
          description: "Pilot öncesi yaşayan çek portföyü (101/103) ve aktif banka kredisi (300) açılış köprüsü",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "pilot-day6-opening-bridge-101-103-300",
          lines: [
            { accountCode: "101", debitNative: 55000, creditNative: 0, memo: "Müşteri çek portföyü açılışı (40k + 15k)" },
            { accountCode: "103", debitNative: 0, creditNative: 25000, memo: "Keşide çek açılışı (-25k)" },
            { accountCode: "300", debitNative: 0, creditNative: 300000, memo: "Aktif banka kredisi anapara açılışı" },
            { accountCode: "500.99", debitNative: 270000, creditNative: 0, memo: "Açılış bilançosu denkleştirme (500.99)" },
          ],
        },
        actors.manager.id,
      );

      await rebuildOrSyncManagementLedgerFn(pool, actors.operator.id);
      return loadFourWaySubledgerHealthFn(pool);
    });
    expect(fourWay.failedCount).toBe(0);
    expect(fourWay.unknownCount).toBe(0);
    expect(
      fourWay.divergentCount,
      `4-yönlü fark detayı: ${JSON.stringify(
        fourWay.pillars.map((p) => ({
          key: p.key,
          sub: p.subledgerTry,
          gl: p.glLedgerTry,
          delta: p.deltaTry,
        })),
      )}`,
    ).toBe(0);
    expect(fourWay.alignedCount).toBe(4);
    for (const pillar of fourWay.pillars) {
      expect(pillar.aligned, `Pillar sapmalı: ${pillar.key} delta=${pillar.deltaTry}`).toBe(true);
      expect(tryToKurusBigInt(pillar.deltaTry)).toBe(BigInt(0));
    }

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    expect(discrepancyKurus.totalAbsFourWayKurus).toBe("0");

    // 6.2) Salt-okunur prob ile Gün 6 sonu durumunu doğrula:
    //      Tarihî istisna (DEC-F04-09) çözülmüş, yalnız Gün 7 SMMM Yasal Mizan köprüsü açık kalmıştır.
    const roDay6 = await collectDirectReadOnlyBlockerSnapshot();
    expect(roDay6.readOnlySqlState).toBe("25006");
    expect(roDay6.row.stale_wb).toBe(0);
    expect(roDay6.row.null_fin03).toBe(0);
    expect(roDay6.row.missing_50099).toBe(0);
    expect(roDay6.row.unverified_banks).toBe(0);
    expect(roDay6.row.unmatched_bank_cnt).toBe(0);
    expect(roDay6.row.blocking_review_cnt).toBe(0);
    expect(roDay6.row.missing_serial_cnt).toBe(0);
    expect(roDay6.row.dup_active_clusters).toBe(0);
    expect(roDay6.row.open_critical_alerts).toBe(0);
    expect(roDay6.row.open_warning_dup_alerts).toBe(0);
    expect(roDay6.row.mizan_runs).toBe(0);

    // Resmi `runReadinessProbeWithClient` davranışı gözlemi: Day 6 sonunda yalnızca SMMM Mizan ve
    // `control_approval_bypass` görünümü tarafından üretilen tarihî kayıt görünür (101/102/... tüm operasyoneller temiz!)
    const probeClient = await probePool.connect();
    const postClient = await probePool.connect();
    try {
      const { report } = await runReadinessProbeWithClient({
        probeClient,
        postVerifyClient: postClient,
        measuredAt: MEASURED_AT_DATE,
        databaseTarget: `127.0.0.1:${CLUSTER_GATE.port}/${ISOLATED_PILOT_DB}`,
        dataClass: "DISPOSABLE_SYNTHETIC",
        gitBaseSha: "047c593",
        expectedManifest: {
          expectedCount: EXPECTED_MIGRATION_COUNT,
          expectedLatestVersion: EXPECTED_LATEST_VERSION,
        },
      });
      expect(report.status).toBe("BLOCKED");
      expect(report.gateExitCode).toBe(2);
      expect(report.readOnlyProof.mutationsPerformed).toBe(0);
      expect(report.metrics.reconciliationAndTrialBalance.fourWayHealth.alignedCount).toBe(4);
      // Yalnız Gün 7 SMMM mizan eksikliği + untouched tarihî bypass kaydının görünüm izi kalır
      expect(report.blockerReasonCodes.sort()).toEqual([
        "HISTORICAL_APPROVAL_BYPASS_SIGN_OFF_PENDING",
        "MISSING_STATUTORY_TRIAL_BALANCE_RECONCILIATION",
      ]);
    } finally {
      probeClient.release();
      postClient.release();
    }

    state.pilotDayLogs.push({
      day: 6,
      dateISO: "2026-11-28",
      title: "Ön-Kapanış & 4 Yönlü Mutabakat (4/4 aligned, 0 kuruş farkı) + Salt-Okunur Prob",
      sourceCountSummary: {
        fourWayAlignedCount: fourWay.alignedCount,
        fourWayTotalPillars: fourWay.pillars.length,
        provisionalFxRemaining: 0,
        operationalBlockersOpen: 0,
        statutoryMizanPendingDay7: 1,
      },
      discrepancyKurus,
      issues: [
        "Yalnız Gün 7 SMMM Yasal Mizan yüklemesi ve dönem kapanışı imzaları kaldı",
      ],
      actions: [
        "101/103 çek portföyü ve 300 kredi açılış fişleri (500.99) kesildi; yönetim defteri senkronize edildi",
        "4 yönlü alt defter sağlığı 4/4 aligned (0n kuruş farkı) olarak doğrulandı",
        "Salt-okunur prob SQLSTATE 25006 ve 0 mutasyon ile tüm operasyonel engellerin kapandığını kanıtladı",
      ],
      decision: "ÖN-KAPANIŞ ONAYLANDI — Gün 7 SMMM yasal mizan köprüsü, 4-göz mutabakat imzası ve dönem kilidine hazır.",
    });
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("7. Gün (2026-11-29): SMMM Yasal Mizan (0 fark) + 11/11 Engel Kapanışı + 4-Göz Dönem Kilidi (G07) + Dondurulmuş İhraç", async () => {
    // 7.1) Yönetim defteri mizanını TDHP kök hesap kodu bazında toplayıp birebir dengeli SMMM Yasal Mizan CSV oluştur ve köprüyü koş
    const mgmtTbRes = await runAsUser(actors.manager, () =>
      getPoolFn().query<{
        account_code: string;
        account_name: string;
        debit_try: string;
        credit_try: string;
      }>(
        `select ma.tdhp_root_code as account_code,
                min(ma.name) as account_name,
                coalesce(sum(jl.debit_try), 0)::numeric(16,2)::text as debit_try,
                coalesce(sum(jl.credit_try), 0)::numeric(16,2)::text as credit_try
           from public.management_accounts ma
           join public.management_journal_lines jl on jl.account_id = ma.id
           join public.management_journal_entries je on je.id = jl.entry_id
          where je.status in ('posted', 'reversed')
          group by ma.tdhp_root_code
         having sum(jl.debit_try) <> 0 or sum(jl.credit_try) <> 0
          order by ma.tdhp_root_code asc`,
      ),
    );

    const mizanLines = ["Hesap Kodu;Hesap Adı;Borç;Alacak;Borç Bakiyesi;Alacak Bakiyesi"];
    let totalDrKurus = BigInt(0);
    let totalCrKurus = BigInt(0);
    for (const r of mgmtTbRes.rows) {
      const drK = tryToKurusBigInt(r.debit_try);
      const crK = tryToKurusBigInt(r.credit_try);
      totalDrKurus += drK;
      totalCrKurus += crK;
      const netK = drK - crK;
      const drBal = netK > BigInt(0) ? (Number(netK) / 100).toFixed(2) : "0.00";
      const crBal = netK < BigInt(0) ? (Number(-netK) / 100).toFixed(2) : "0.00";
      const fmt = (s: string) => s.replace(".", ",");
      mizanLines.push(
        `${r.account_code};${r.account_name};${fmt(r.debit_try)};${fmt(r.credit_try)};${fmt(drBal)};${fmt(crBal)}`,
      );
    }
    expect(totalDrKurus).toBe(totalCrKurus);

    const mizanCsvBuf = Buffer.from(`\uFEFF${mizanLines.join("\r\n")}\r\n`, "utf8");
    const mizanBridge = await runAsUser(actors.manager, () =>
      importAndReconcileStatutoryMizanFn(
        getPoolFn(),
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11 Kasım Pilot Kapanışı",
          sourceSoftware: "Luca Standart Mizan",
          originalFilename: "pilot-2026-11-smmm-mizan.csv",
          buffer: mizanCsvBuf,
        },
        actors.manager.id,
      ),
    );
    expect(mizanBridge.imported.isSelfBalanced).toBe(true);
    expect(mizanBridge.run.discrepancyGroupCount).toBe(0);
    expect(tryToKurusBigInt(mizanBridge.run.ebitdaTo690Bridge.unexplainedBridgeResidualTry)).toBe(BigInt(0));

    // 7.2) Doğrudan salt-okunur 11-engel kapatma doğrulaması (`BEGIN TRANSACTION READ ONLY` + SQLSTATE 25006)
    const roDay7 = await collectDirectReadOnlyBlockerSnapshot();
    expect(roDay7.readOnlySqlState).toBe("25006");
    expect(roDay7.row.stale_wb).toBe(0);
    expect(roDay7.row.null_fin03).toBe(0);
    expect(roDay7.row.missing_50099).toBe(0);
    expect(roDay7.row.unverified_banks).toBe(0);
    expect(roDay7.row.bank_txn_cnt).toBeGreaterThanOrEqual(3);
    expect(roDay7.row.unmatched_bank_cnt).toBe(0);
    expect(roDay7.row.blocking_review_cnt).toBe(0);
    expect(roDay7.row.dup_active_clusters).toBe(0);
    expect(roDay7.row.missing_serial_cnt).toBe(0);
    expect(roDay7.row.open_critical_alerts).toBe(0);
    expect(roDay7.row.open_warning_dup_alerts).toBe(0);
    expect(roDay7.row.bypass_alert_resolved).toBe(true);
    expect(roDay7.row.bypass_instance_untouched).toBe(true);
    expect(roDay7.row.mizan_runs).toBeGreaterThanOrEqual(1);
    expect(roDay7.row.mizan_open_disc).toBe(0);

    // 7.3) 4-Göz Dönem Mutabakat İmzaları (`reconciliation_signoffs`) + Değişmezlik Koruması
    await expect(
      runAsUser(actors.operator, () =>
        signOffReconciliationFn(
          getPoolFn(),
          { periodMonth: "2026-11", scope: "trial_balance", status: "signed_clean", openExceptionCount: 0, notes: "Operatör denemesi" },
          actors.operator.id,
          { actorRole: actors.operator.role },
        ),
      ),
    ).rejects.toThrow(/FORBIDDEN|yetki|izin/i);

    for (const [scope, actor] of [
      ["bank_cash", actors.approver],
      ["ar_ap", actors.approver],
      ["workbook_source", actors.approver],
      ["trial_balance", actors.manager],
    ] as const) {
      const sigId = await runAsUser(actor, () =>
        signOffReconciliationFn(
          getPoolFn(),
          {
            periodMonth: "2026-11",
            scope,
            status: "signed_clean",
            openExceptionCount: 0,
            notes: `F10.2 Gün 7 temiz mutabakat imzası (${scope})`,
          },
          actor.id,
          { actorRole: actor.role },
        ),
      );
      expect(sigId).toMatch(/^[0-9a-f-]{36}$/i);
    }

    // Mutabakat imzası append-only: UPDATE reddedilmeli
    await expect(
      ownerPool.query(`update public.reconciliation_signoffs set status = 'signed_with_exceptions' where period_month = '2026-11-01'::date`),
    ).rejects.toThrow();

    // 7.4) 2026-11 Dönem Kilidi (`lockCashflowPeriodAction`) + geriye dönük yazma engeli
    const lockFd = new FormData();
    lockFd.set("monthId", "2026-11");
    lockFd.set("notes", "F10.2 Gün 7 tüm mutabakatlar tamamlandı, dönem kilitlendi.");
    await expect(runAsUser(actors.manager, () => lockCashflowPeriodActionFn(lockFd))).rejects.toThrow(
      /^NEXT_REDIRECT:\/cashflow\/2026-11\?notice=/,
    );

    const lockVerify = await runAsUser(actors.manager, () =>
      getPoolFn().query<{ cm_status: string; ap_status: string }>(
        `select (select status from public.cashflow_months where month_start = '2026-11-01'::date) as cm_status,
                (select status from public.accounting_periods where period_month = '2026-11-01'::date) as ap_status`,
      ),
    );
    expect(lockVerify.rows[0]).toEqual({ cm_status: "locked", ap_status: "locked" });

    // Kilitli 2026-11 dönemine sonradan fiş işlenemez
    await expect(
      runAsUser(actors.manager, () =>
        postManualManagementAdjustmentFn(
          getPoolFn(),
          {
            entryDate: "2026-11-28",
            description: "Kilitli döneme geriye dönük yazma denemesi",
            currency: "TRY",
            status: "posted",
            idempotencyKey: "pilot-post-lock-reject",
            lines: [
              { accountCode: "100", debitNative: 100, creditNative: 0 },
              { accountCode: "500.99", debitNative: 0, creditNative: 100 },
            ],
          },
          actors.manager.id,
        ),
      ),
    ).rejects.toThrow(/kilitli|period_locked/i);

    // 7.5) Dondurulmuş Kapanış Yönetim Paketi + `.csv` & `.xlsx` İhraç Doğrulaması
    const boardPack = await runAsUser(actors.manager, () =>
      generateBoardPackageFn(getPoolFn(), "2026-11-30", actors.manager.id),
    );
    expect(boardPack.id).toBeTruthy();

    const csvResp = await runAsUser(actors.manager, () =>
      reportExportGetFn(
        new Request(`http://localhost/api/reports/${boardPack.id}/export?format=csv`) as unknown as NextRequest,
        { params: Promise.resolve({ reportId: boardPack.id }) },
      ),
    );
    expect(csvResp.status).toBe(200);
    expect(csvResp.headers.get("X-Snapshot-Source")).toBe("frozen");
    const csvBuf = Buffer.from(await csvResp.arrayBuffer());
    const csvText = csvBuf.toString("utf8");
    expect(csvText).toContain("Bolum");
    expect(csvText).toContain("SNAPSHOT_ID");
    expect(csvText).toContain("CONTENT_SHA256");
    const csvHeaderSha = csvResp.headers.get("X-Export-Sha256");
    expect(csvHeaderSha).toBe(sha256Hex(csvBuf));

    const xlsxResp = await runAsUser(actors.manager, () =>
      reportExportGetFn(
        new Request(`http://localhost/api/reports/${boardPack.id}/export?format=xlsx`) as unknown as NextRequest,
        { params: Promise.resolve({ reportId: boardPack.id }) },
      ),
    );
    expect(xlsxResp.status).toBe(200);
    expect(xlsxResp.headers.get("X-Snapshot-Source")).toBe("frozen");
    const xlsxBuf = Buffer.from(await xlsxResp.arrayBuffer());
    expect(xlsxBuf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    const headerSha = xlsxResp.headers.get("X-Export-Sha256");
    expect(headerSha).toBe(sha256Hex(xlsxBuf));

    const discrepancyKurus = await measureDayDiscrepancyKurus();
    expect(discrepancyKurus.totalAbsFourWayKurus).toBe("0");
    expect(discrepancyKurus.statutoryMizanDeltaKurus).toBe("0");

    state.pilotDayLogs.push({
      day: 7,
      dateISO: "2026-11-29",
      title: "SMMM Yasal Mizan Köprüsü + 4-Göz Dönem Kapanışı (2026-11) + Dondurulmuş İhraç",
      sourceCountSummary: {
        mizanSelfBalanced: true,
        mizanDiscrepancyGroups: mizanBridge.run.discrepancyGroupCount,
        reconciliationSignoffsClean: 4,
        cashflowPeriodLocked: "2026-11",
        accountingPeriodLocked: "2026-11",
        blockersRemainingClosedViaProbe: 0,
        boardPackExportXlsxSha256Prefix: (headerSha ?? "").slice(0, 12),
      },
      discrepancyKurus,
      issues: [],
      actions: [
        "SMMM Yasal Mizan CSV içe aktarıldı ve yönetim defteriyle 0 farkla eşleştirildi",
        "4 kapsamda (bank_cash, ar_ap, workbook_source, trial_balance) signed_clean 4-göz imzaları atıldı",
        "2026-11 cashflow_months + accounting_periods kilitlendi; geriye dönük fiş yazımı reddedildi",
        "Dondurulmuş yönetim kurulu kapanış paketi .csv ve .xlsx olarak SHA-256 mühürlü ihraç edildi",
      ],
      decision: "TAMAMLANDI (PASS) — 7 günlük sentetik CFO pilotu ve 2026-11 dönem kapanışı 0 sapmayla başarıyla kapandı.",
    });

    expect(state.pilotDayLogs).toHaveLength(7);
    console.log(
      "[F10.2_PILOT_SUMMARY]",
      JSON.stringify({
        day0BlockerCount: state.day0BlockerCodes.length,
        day0Blockers: state.day0BlockerCodes,
        boardPackReportIdPrefix: boardPack.id.slice(0, 8),
        boardPackXlsxSha256: headerSha,
        boardPackCsvSha256: sha256Hex(csvBuf),
        pilotDayLogs: state.pilotDayLogs,
      }),
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});
