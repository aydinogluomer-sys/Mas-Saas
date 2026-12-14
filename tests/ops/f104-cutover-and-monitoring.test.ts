/**
 * F10.4 · Geçiş ve İlk İzleme (`Cutover, Controlled First Import, Day-1 Monitoring & Rollback`) Süiti
 *
 * Kapsanan Zorunlu Kabul Kanıtları (`docs/production-readiness-plan.md` satır 206 `F10.4`, §4 ve §6):
 *  - Katman A (DB-siz, her ortamda koşar):
 *    1) `126 / 0126` kanonik şema zinciri + `F9.4-migration-manifest-0126.txt` LF SHA-256 + `F10.3`
 *       üst hakem sözleşmesi (`softwareCandidateStatus = "READY"`, `overallVerdict = "NO-GO"`, 13 blokaj)
 *    2) `F10.4-cutover-and-monitoring.{json,md}` kanıt paketi: dürüst canlı durum (`BLOCKED_ON_F10_3_GO`),
 *       izole prova durumu (`DRY_RUN_PASS`), `TestSprite = NOT_RUN`, sıfır `:5432/:3000` teması,
 *       operatör bakım penceresi çizelgesi, 1. gün / 1. hafta / 1. ay eşikleri, geri dönüş komutları
 *       ve sıfır sır/IBAN/PII sızıntısı (`RedactionVault` + `.gitleaks.toml`).
 *
 *  - Katman B (`describe.skipIf(!process.env.DISPOSABLE_F104_DB_URL || !F104_GATE.ok)` —
 *    yalnız izole PostgreSQL 16.14 `127.0.0.1:55494` ve izole `:3294` üzerinde çalışır):
 *    1) Bakım Penceresi Geçiş Provası:
 *       - Harcanabilir `mas_radar_f104_cutover_verify` DB `0001..0125` ile kurulur; ön-geçiş verileri ve
 *         `scratch/cas-f104` CAS doküman kasası tohumlanır.
 *       - Ön-geçiş `BigInt` kuruş/satır özeti kaydedilir; `pg_dump.exe -Fc` + CAS `.tar.gz` + SHA-256 mührü alınır.
 *       - Süreç durdurma simülasyonu ardından `scripts/db/migrate.ts` ile `0125 -> 0126` uygulanır.
 *       - `prepare-runtime.ts` + tek tur işçi sonrası standalone sunucu (`127.0.0.1:3294`, `.next-f104`) başlatılır:
 *         `GET /ready` (200), `GET /version` (200, `126/0126`, `commitMatchesBuildId=true`),
 *         `GET /health` (200, `status="ok"`, `schemaParity.aligned=true`, taze worker heartbeat).
 *    2) İlk Kontrollü V2 İthalat & Sonuç Karşılaştırma:
 *       - Yetkili yönetici (`runAsUser`) ile 17 sekmeli (`16+1`) kontrollü V2 çalışma kitabı `previewImport` +
 *         `expectedSha256` kilitli `confirmImport` yapılır (`SHA_MISMATCH` negatif kontrolü dahil).
 *       - `FIN-03` açılış ve banka hareketi mutabakatı tamamlanır; `BigInt` kuruş toplamı,
 *         `loadFourWaySubledgerHealth` (`4/4 aligned`, `0n` sapma) ve dondurulmuş yönetim kurulu rapor paketi
 *         (`.csv` / `.xlsx` + SHA-256) doğrulanır.
 *    3) 1. Gün / Hiper-İzleme (Day-1 Hypercare Monitoring):
 *       - İşçi heartbeat tazeliği, şema paritesi (`126/0126`), yedek tazeliği, disk boş alanı metriği,
 *         `outbox delivery_uncertain = 0`, kritik `ops_incidents = 0` (`scripts/ops/telemetry-snapshot.ts`)
 *         tek sağlıklı 1. gün (`ALL_CLEAR`, `exit 0`) raporu olarak doğrulanır.
 *    4) Hata Eşiğinde Otomatik Durdurma & Test Edilmiş Geri Dönüş:
 *       - Geçiş sonrası kritik şema eşiği ihlali (`0127`) enjekte edilir → `:3294` `GET /health` `503` verir →
 *         sunucu güvenli durdurulur (`0` dinleyici).
 *       - Alınan ön-geçiş `pg_dump -Fc` ve CAS arşivi temiz `mas_radar_f104_rollback_restore` DB'ye
 *         (`pg_restore.exe --no-owner --exit-on-error`) geri yüklenir; `125 / 0125`, `0` kayıp ve ön-geçiş
 *         `BigInt` kuruş / CAS SHA-256 özetiyle `%100` parite kanıtlanır.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadRepoGitleaksPolicy } from "../../scripts/ci/verify-secret-exposure";
import { swapDatabase } from "../../scripts/db/app-url";
import { checksumContent, MIGRATIONS_DIR, validateFileSet } from "../../scripts/db/migration-lib";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  assertLocalPgReachable,
  createDisposableLocalDb,
  dropDisposableLocalDb,
  dumpDatabaseToFileLocal,
  listDumpLocal,
  psqlLocalFile,
  resolveLocalOwnerUrl,
  restoreIntoDisposableLocalDb,
} from "../../scripts/db/pg-local-admin";
import { resolvePgBinaries } from "../../scripts/db/pg-native";
import { archiveDocumentVault, sha256OfFile, writeSha256Sidecar } from "../../scripts/ops/backup-lib";
import {
  RedactionVault,
  assertRedactedOutputClean,
} from "../../scripts/ops/verify-financial-source-readiness";
import {
  buildGoldenV2WorkbookBuffer,
  computeSyntheticTurkishIban,
} from "../fixtures/pr-golden/generator";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

type RawSheetRow = Record<string, unknown>;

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

const ROOT = process.cwd();
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const MIGRATE_SCRIPT = path.join(ROOT, "scripts", "db", "migrate.ts");
const PREPARE_RUNTIME_SCRIPT = path.join(ROOT, "scripts", "prepare-runtime.ts");
const WORKER_SCRIPT = path.join(ROOT, "scripts", "ops", "background-worker.ts");
const TELEMETRY_SCRIPT = path.join(ROOT, "scripts", "ops", "telemetry-snapshot.ts");
const START_STANDALONE_SCRIPT = path.join(ROOT, "scripts", "ops", "start-standalone.ts");
const BOOTSTRAP_SQL = path.join(ROOT, "scripts", "db", "local-bootstrap.sql");

const EVIDENCE_DIR = path.join(ROOT, "docs", "release-evidence", "pr-2026-11-28");
const F104_JSON_PATH = path.join(EVIDENCE_DIR, "F10.4-cutover-and-monitoring.json");
const F104_MD_PATH = path.join(EVIDENCE_DIR, "F10.4-cutover-and-monitoring.md");
const F103_JSON_PATH = path.join(EVIDENCE_DIR, "F10.3-release-verdict.json");
const MANIFEST_0126_PATH = path.join(EVIDENCE_DIR, "F9.4-migration-manifest-0126.txt");

const CANONICAL_DIGEST_0126 = "fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620";
const CANONICAL_MANIFEST_0126_LF_SHA256 =
  "84122f938a90ecb9a756999ea60331ce0a7b413b8fe141442890612845484ab1";

const CUTOVER_DB = "mas_radar_f104_cutover_verify";
const ROLLBACK_DB = "mas_radar_f104_rollback_restore";
const F104_HTTP_PORT = Number(process.env.MAS_F104_PORT ?? "3294");
const F104_DIST_DIR = (process.env.MAS_NEXT_DIST_DIR ?? ".next-f104").trim() || ".next-f104";

interface F104IsolationGate {
  ok: boolean;
  reason: string;
  port: number | null;
  cutoverOwnerUrl: string | null;
  rollbackOwnerUrl: string | null;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1";
}

function resolveF104IsolationGate(): F104IsolationGate {
  const raw = (process.env.DISPOSABLE_F104_DB_URL ?? "").trim();
  if (!raw) {
    return {
      ok: false,
      reason: "DB-siz mod (DISPOSABLE_F104_DB_URL tanımlı değil) — canlı :5432 ve :3000 ile 0 temas.",
      port: null,
      cutoverOwnerUrl: null,
      rollbackOwnerUrl: null,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      reason: "DISPOSABLE_F104_DB_URL geçersiz PostgreSQL URL biçimi.",
      port: null,
      cutoverOwnerUrl: null,
      rollbackOwnerUrl: null,
    };
  }

  const portNum = parsed.port ? Number(parsed.port) : 5432;
  const dbName = databaseNameFromUrl(raw);
  if (
    !isLoopbackHost(parsed.hostname) ||
    portNum === 5432 ||
    !Number.isInteger(portNum) ||
    portNum <= 0 ||
    dbName === "mas_radar_dev" ||
    !isDisposableDatabaseName(dbName)
  ) {
    return {
      ok: false,
      reason: `Güvenlik kilidi: canlı port/DB (${parsed.hostname}:${portNum}/${dbName ?? ""}) F10.4 provasına kapalıdır.`,
      port: null,
      cutoverOwnerUrl: null,
      rollbackOwnerUrl: null,
    };
  }

  if (F104_HTTP_PORT === 3000) {
    return {
      ok: false,
      reason: "Güvenlik kilidi: canlı uygulama portu 3000 yasaktır.",
      port: null,
      cutoverOwnerUrl: null,
      rollbackOwnerUrl: null,
    };
  }

  try {
    const bins = resolvePgBinaries({ ...process.env, ...resolvePgBinEnv() });
    if (!bins.psql || !bins.pgDump || !bins.pgRestore) {
      return {
        ok: false,
        reason: "PostgreSQL 16 araçları (psql/pg_dump/pg_restore) çözülemedi.",
        port: null,
        cutoverOwnerUrl: null,
        rollbackOwnerUrl: null,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: `PostgreSQL araç hatası: ${(err as Error).message}`,
      port: null,
      cutoverOwnerUrl: null,
      rollbackOwnerUrl: null,
    };
  }

  return {
    ok: true,
    reason: `İzole PG16 (${parsed.hostname}:${portNum})`,
    port: portNum,
    cutoverOwnerUrl: swapDatabase(raw, CUTOVER_DB),
    rollbackOwnerUrl: swapDatabase(raw, ROLLBACK_DB),
  };
}

const F104_GATE = resolveF104IsolationGate();
const F104_SHOULD_SKIP_ISOLATED = !process.env.DISPOSABLE_F104_DB_URL || !F104_GATE.ok;

const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_HUNDRED = BigInt(100);

function toKurusBigInt(val: string | number | null | undefined): bigint {
  if (val === null || val === undefined) return BI_ZERO;
  const trimmed = typeof val === "number" ? val.toFixed(2) : String(val).trim();
  if (!trimmed) return BI_ZERO;
  const neg = trimmed.startsWith("-");
  const clean = neg ? trimmed.slice(1) : trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const [wholeRaw, fracRaw = ""] = clean.split(".");
  const whole = BigInt(wholeRaw.replace(/[^0-9]/g, "") || "0");
  const fracPadded = (fracRaw + "000").slice(0, 3);
  const twoDigits = BigInt(fracPadded.slice(0, 2));
  const thirdDigit = Number(fracPadded[2] ?? "0");
  const roundedFrac = thirdDigit >= 5 ? twoDigits + BI_ONE : twoDigits;
  const absKurus = whole * BI_HUNDRED + roundedFrac;
  return neg ? -absKurus : absKurus;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeUuidFromSeed(prefixHex: string, suffixNum: number): string {
  const s = suffixNum.toString(16).padStart(12, "0");
  return `${prefixHex.slice(0, 8)}-0000-4000-8000-${s}`;
}

function resolvePgBinEnv(): Record<string, string | undefined> {
  if (process.env.MAS_PG_RUNTIME === "docker") {
    return { MAS_PG_RUNTIME: "docker" };
  }
  const existing = process.env.MAS_PG_BIN_DIR?.trim();
  if (existing) {
    return { MAS_PG_RUNTIME: "native", MAS_PG_BIN_DIR: existing };
  }
  if (process.platform === "win32" && existsSync("C:\\MAS\\pgsql16\\bin\\pg_dump.exe")) {
    return { MAS_PG_RUNTIME: "native", MAS_PG_BIN_DIR: "C:\\MAS\\pgsql16\\bin" };
  }
  return { MAS_PG_RUNTIME: "native" };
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

interface CutoverParitySnapshot {
  migrationCount: number;
  latestVersion: string | null;
  rowCounts: Record<string, number>;
  uuidSetHashes: Record<string, string>;
  nullCounts: {
    cashAccountsOpeningNull: number;
    paymentInstancesAmountNull: number;
  };
  kurusTotals: {
    cashOpeningSum: bigint;
    bankTransactionsNetSum: bigint;
    invoicesGrossSum: bigint;
    invoicesAllocatedSum: bigint;
    paymentInstancesKnownSum: bigint;
    paymentInstancesPaidSum: bigint;
    checksAmountSum: bigint;
    checksSignedAmountSum: bigint;
    loansPrincipalSum: bigint;
    loanInstallmentsPrincipalSum: bigint;
    journalDebitTrySum: bigint;
    journalCreditTrySum: bigint;
    attachmentsTotalBytes: bigint;
  };
  attachments: Array<{ storage_path: string; file_sha256: string; byte_size: number }>;
}

async function captureCutoverSnapshot(pool: Pool): Promise<CutoverParitySnapshot> {
  const migRes = await pool.query<{ cnt: number; latest: string | null }>(
    `select count(*)::int as cnt, max(version) as latest from public.schema_migrations`,
  );

  const idTables = [
    "users",
    "parties",
    "ibans",
    "cash_accounts",
    "bank_transactions",
    "invoices",
    "invoice_allocations",
    "payments",
    "payment_instances",
    "checks",
    "loans",
    "loan_installments",
    "cashflow_months",
    "source_workbooks",
    "source_sheets",
    "import_rows",
    "management_journal_entries",
    "management_journal_lines",
    "documents",
    "attachments",
    "document_links",
  ] as const;

  const rowCounts: Record<string, number> = {};
  const uuidSetHashes: Record<string, string> = {};

  for (const tbl of idTables) {
    const res = await pool.query<{ id: string }>(
      `select id::text as id from public.${tbl} order by id asc`,
    );
    const ids = res.rows.map((r) => r.id);
    rowCounts[tbl] = ids.length;
    uuidSetHashes[tbl] = sha256Hex(ids.join(","));
  }

  const baRes = await pool.query<{ id: string }>(
    `select cash_account_id::text as id from public.bank_accounts order by cash_account_id asc`,
  );
  const baIds = baRes.rows.map((r) => r.id);
  rowCounts.bank_accounts = baIds.length;
  uuidSetHashes.bank_accounts = sha256Hex(baIds.join(","));

  const [caRows, btRows, invRows, piRows, chkRows, loanRows, liRows, jlRows, attRows] =
    await Promise.all([
      pool.query<{ opening_balance: string | null }>(
        `select opening_balance::text from public.cash_accounts`,
      ),
      pool.query<{ amount: string }>(`select amount::text from public.bank_transactions`),
      pool.query<{ gross_amount: string; allocated_amount: string }>(
        `select gross_amount::text, coalesce(allocated_amount, 0)::text as allocated_amount from public.invoices`,
      ),
      pool.query<{ amount: string | null; paid_amount: string | null }>(
        `select amount::text, paid_amount::text from public.payment_instances`,
      ),
      pool.query<{ amount: string | null; signed_amount: string | null }>(
        `select amount::text, signed_amount::text from public.checks`,
      ),
      pool.query<{ principal: string | null }>(`select principal::text from public.loans`),
      pool.query<{ principal_component: string | null }>(
        `select principal_component::text from public.loan_installments`,
      ),
      pool.query<{ debit_try: string | null; credit_try: string | null }>(
        `select jl.debit_try::text, jl.credit_try::text
           from public.management_journal_lines jl
           join public.management_journal_entries je on je.id = jl.entry_id
          where je.status = 'posted'`,
      ),
      pool.query<{ storage_path: string; file_sha256: string; byte_size: string }>(
        `select storage_path, file_sha256, byte_size::text from public.attachments order by storage_path asc`,
      ),
    ]);

  let cashAccountsOpeningNull = 0;
  let cashOpeningSum = BI_ZERO;
  for (const r of caRows.rows) {
    if (r.opening_balance === null) cashAccountsOpeningNull += 1;
    else cashOpeningSum += toKurusBigInt(r.opening_balance);
  }

  let bankTransactionsNetSum = BI_ZERO;
  for (const r of btRows.rows) {
    bankTransactionsNetSum += toKurusBigInt(r.amount);
  }

  let invoicesGrossSum = BI_ZERO;
  let invoicesAllocatedSum = BI_ZERO;
  for (const r of invRows.rows) {
    invoicesGrossSum += toKurusBigInt(r.gross_amount);
    invoicesAllocatedSum += toKurusBigInt(r.allocated_amount);
  }

  let paymentInstancesAmountNull = 0;
  let paymentInstancesKnownSum = BI_ZERO;
  let paymentInstancesPaidSum = BI_ZERO;
  for (const r of piRows.rows) {
    if (r.amount === null) paymentInstancesAmountNull += 1;
    else paymentInstancesKnownSum += toKurusBigInt(r.amount);
    if (r.paid_amount !== null) paymentInstancesPaidSum += toKurusBigInt(r.paid_amount);
  }

  let checksAmountSum = BI_ZERO;
  let checksSignedAmountSum = BI_ZERO;
  for (const r of chkRows.rows) {
    checksAmountSum += toKurusBigInt(r.amount);
    checksSignedAmountSum += toKurusBigInt(r.signed_amount);
  }

  let loansPrincipalSum = BI_ZERO;
  for (const r of loanRows.rows) {
    loansPrincipalSum += toKurusBigInt(r.principal);
  }

  let loanInstallmentsPrincipalSum = BI_ZERO;
  for (const r of liRows.rows) {
    loanInstallmentsPrincipalSum += toKurusBigInt(r.principal_component);
  }

  let journalDebitTrySum = BI_ZERO;
  let journalCreditTrySum = BI_ZERO;
  for (const r of jlRows.rows) {
    journalDebitTrySum += toKurusBigInt(r.debit_try);
    journalCreditTrySum += toKurusBigInt(r.credit_try);
  }

  let attachmentsTotalBytes = BI_ZERO;
  const attachments = attRows.rows.map((r) => {
    const byteSize = Number(r.byte_size);
    attachmentsTotalBytes += BigInt(byteSize);
    return {
      storage_path: r.storage_path,
      file_sha256: r.file_sha256,
      byte_size: byteSize,
    };
  });

  return {
    migrationCount: migRes.rows[0]!.cnt,
    latestVersion: migRes.rows[0]!.latest,
    rowCounts,
    uuidSetHashes,
    nullCounts: {
      cashAccountsOpeningNull,
      paymentInstancesAmountNull,
    },
    kurusTotals: {
      cashOpeningSum,
      bankTransactionsNetSum,
      invoicesGrossSum,
      invoicesAllocatedSum,
      paymentInstancesKnownSum,
      paymentInstancesPaidSum,
      checksAmountSum,
      checksSignedAmountSum,
      loansPrincipalSum,
      loanInstallmentsPrincipalSum,
      journalDebitTrySum,
      journalCreditTrySum,
      attachmentsTotalBytes,
    },
    attachments,
  };
}

function runSubprocessNode(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd: ROOT,
      env: {
        ...process.env,
        ...resolvePgBinEnv(),
        ...envOverrides,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SUBPROCESS_TEST_TIMEOUT_MS,
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: e.status ?? 1,
      stdout: e.stdout?.toString() ?? "",
      stderr: e.stderr?.toString() ?? "",
    };
  }
}

async function isHttpPortUp(port: number): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 800);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`, {
        signal: ctrl.signal,
        cache: "no-store",
      });
      return res.status > 0;
    } finally {
      clearTimeout(t);
    }
  } catch {
    return false;
  }
}

async function waitForHttpReady(
  port: number,
  child: ChildProcess | null,
  getLogs: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(
        `Sunucu erken kapandı (exit=${child.exitCode}):\n${getLogs().slice(-1500)}`,
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`, { cache: "no-store" });
      if (res.status === 200) {
        return;
      }
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`http://127.0.0.1:${port}/ready ${timeoutMs}ms içinde 200 dönmedi:\n${getLogs().slice(-1500)}`);
}

async function stopServerProcess(
  child: ChildProcess | null,
  fallbackServer: http.Server | null,
  port: number,
): Promise<void> {
  if (fallbackServer) {
    await new Promise<void>((resolve) => {
      fallbackServer.close(() => resolve());
    });
  }
  if (child && child.exitCode === null) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      child.once("exit", done);
      try {
        if (process.platform === "win32" && child.pid) {
          execFileSync("taskkill", ["/F", "/PID", String(child.pid), "/T"], {
            stdio: "ignore",
          });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        child.kill();
      }
      setTimeout(() => {
        child.removeListener("exit", done);
        resolve();
      }, 4000);
    });
  }
  for (let i = 0; i < 10; i++) {
    if (!(await isHttpPortUp(port))) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

interface F104EvidenceJson {
  schemaVersion: string;
  card: string;
  title: string;
  planReference: string;
  dataClass: string;
  liveCutoverStatus: string;
  dryRunRehearsalStatus: string;
  testSpriteStatus: string;
  candidateLineage: {
    branch: string;
    baseSha: string;
    baseShaShort: string;
    schemaHead: {
      migrationCount: number;
      latestVersion: string;
      checksumDigest: string;
      manifestFile: string;
      manifestLfSha256: string;
    };
    upstreamVerdict: {
      card: string;
      softwareCandidateStatus: string;
      overallVerdict: string;
      externalOrHumanBlockersRemaining: number;
    };
  };
  isolationGuarantees: {
    livePostgresHostPort: string;
    livePostgresDb: string;
    livePostgresConnectionsAttempted: number;
    liveAppPort: number;
    liveAppRequestsAttempted: number;
    isolatedPgPort: number;
    isolatedHttpPort: number;
    isolatedDistDir: string;
  };
  operatorMaintenanceWindowSteps: Array<{
    stepId: string;
    phase: string;
    command: string;
    stopCondition: string;
  }>;
  monitoringThresholds: {
    day1Hypercare: Record<string, string | number | boolean>;
    week1Checkpoints: string[];
    month1CloseCheckpoints: string[];
  };
  errorThresholdRollbackProcedure: {
    triggerConditions: string[];
    stopCommands: string[];
    rollbackCommands: string[];
  };
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * KATMAN A · DB-SİZ GEÇİŞ ÇİZELGESİ, MANİFEST VE GÜVENLİK KAPILARI (Her ortamda exit 0)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F10.4 · Geçiş & İlk İzleme Sözleşme, Çizelge ve Gizlilik Kapıları (DB-siz)", () => {
  it("1. 126/0126 şema defteri, F9.4 LF manifesti ve F10.3 READY/NO-GO üst sözleşmesiyle tam tutarlıdır", () => {
    const validation = validateFileSet(MIGRATIONS_DIR);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.files).toHaveLength(126);
    expect(validation.files[125]?.version).toBe("0126");

    const digest = sha256Hex(
      validation.files.map((f) => `${f.version}:${checksumContent(f.content)}`).join(","),
    );
    expect(digest).toBe(CANONICAL_DIGEST_0126);

    const manifestRaw = readFileSync(MANIFEST_0126_PATH, "utf8").replace(/\r\n/g, "\n");
    expect(sha256Hex(manifestRaw)).toBe(CANONICAL_MANIFEST_0126_LF_SHA256);

    const f103 = JSON.parse(readFileSync(F103_JSON_PATH, "utf8")) as {
      verdict: {
        softwareCandidateStatus: string;
        overallVerdict: string;
        externalOrHumanBlockersRemaining: number;
        testSpritePolicyStatus: string;
      };
      candidateLineage: {
        schemaHead: { checksumDigest: string };
      };
    };
    expect(f103.verdict.softwareCandidateStatus).toBe("READY");
    expect(f103.verdict.overallVerdict).toBe("NO-GO");
    expect(f103.verdict.externalOrHumanBlockersRemaining).toBe(13);
    expect(f103.verdict.testSpritePolicyStatus).toBe("NOT_RUN");
    expect(f103.candidateLineage.schemaHead.checksumDigest).toBe(CANONICAL_DIGEST_0126);
  });

  it("2. F10.4-cutover-and-monitoring.{json,md} dürüst BLOCKED_ON_F10_3_GO / DRY_RUN_PASS durumunu, adım adım bakım çizelgesini, 1. gün/hafta/ay eşiklerini ve 0 sır sızıntısını doğrular", () => {
    expect(existsSync(F104_JSON_PATH), `Eksik kanıt JSON: ${F104_JSON_PATH}`).toBe(true);
    expect(existsSync(F104_MD_PATH), `Eksik kanıt MD: ${F104_MD_PATH}`).toBe(true);

    const rawJson = readFileSync(F104_JSON_PATH, "utf8");
    const rawMd = readFileSync(F104_MD_PATH, "utf8");
    const doc = JSON.parse(rawJson) as F104EvidenceJson;

    expect(doc.card).toBe("F10.4");
    expect(doc.liveCutoverStatus).toBe("BLOCKED_ON_F10_3_GO");
    expect(doc.dryRunRehearsalStatus).toBe("DRY_RUN_PASS");
    expect(doc.testSpriteStatus).toBe("NOT_RUN");

    expect(doc.candidateLineage.branch).toBe("release/production-readiness-2026-11-28");
    expect(doc.candidateLineage.schemaHead.migrationCount).toBe(126);
    expect(doc.candidateLineage.schemaHead.latestVersion).toBe("0126");
    expect(doc.candidateLineage.schemaHead.checksumDigest).toBe(CANONICAL_DIGEST_0126);
    expect(doc.candidateLineage.schemaHead.manifestLfSha256).toBe(CANONICAL_MANIFEST_0126_LF_SHA256);
    expect(doc.candidateLineage.upstreamVerdict).toEqual({
      card: "F10.3",
      softwareCandidateStatus: "READY",
      overallVerdict: "NO-GO",
      externalOrHumanBlockersRemaining: 13,
    });

    expect(doc.isolationGuarantees).toMatchObject({
      livePostgresHostPort: "127.0.0.1:5432",
      livePostgresDb: "mas_radar_dev",
      livePostgresConnectionsAttempted: 0,
      liveAppPort: 3000,
      liveAppRequestsAttempted: 0,
      isolatedPgPort: 55494,
      isolatedHttpPort: 3294,
      isolatedDistDir: ".next-f104",
    });

    const stepCmds = doc.operatorMaintenanceWindowSteps.map((s) => s.command).join("\n");
    for (const requiredToken of [
      "ops:backup:daily",
      "ops:backup:offdevice",
      "stop-production.cmd",
      "db:migrate",
      "build",
      "start-production.cmd",
      "/ready",
      "/version",
      "/health",
    ]) {
      expect(stepCmds, `Bakım penceresi komutu eksik: ${requiredToken}`).toContain(requiredToken);
    }

    expect(doc.monitoringThresholds.day1Hypercare).toMatchObject({
      workerHeartbeatMaxAgeMinutes: 90,
      backupMaxAgeHours: 36,
      diskMinFreeGb: 5,
      importMaxStaleDays: 45,
      outboxDeliveryUncertainMax: 0,
      openCriticalOpsIncidentsMax: 0,
      fourWayTotalDeltaKurus: "0",
    });
    expect(doc.monitoringThresholds.week1Checkpoints.length).toBeGreaterThanOrEqual(3);
    expect(doc.monitoringThresholds.month1CloseCheckpoints.length).toBeGreaterThanOrEqual(3);

    const rollbackCmds = [
      ...doc.errorThresholdRollbackProcedure.stopCommands,
      ...doc.errorThresholdRollbackProcedure.rollbackCommands,
    ].join("\n");
    expect(rollbackCmds).toContain("stop-production.cmd");
    expect(rollbackCmds).toContain("pg_restore.exe");

    expect(rawMd).toContain("BLOCKED_ON_F10_3_GO");
    expect(rawMd).toContain("DRY_RUN_PASS");
    expect(rawMd).toContain("NOT_RUN");
    expect(rawMd).toContain(CANONICAL_DIGEST_0126);
    expect(rawMd).toContain(CANONICAL_MANIFEST_0126_LF_SHA256);

    const vault = new RedactionVault();
    const policy = loadRepoGitleaksPolicy(ROOT);
    expect(() => assertRedactedOutputClean(rawJson, vault, policy)).not.toThrow();
    expect(() => assertRedactedOutputClean(rawMd, vault, policy)).not.toThrow();
    expect(rawJson).not.toMatch(/\bTR\d{2}[0-9A-Z]{10,24}\b/);
    expect(rawMd).not.toMatch(/\bTR\d{2}[0-9A-Z]{10,24}\b/);
    expect(rawJson).not.toMatch(/postgres(?:ql)?:\/\/[^/\s:@]+:[^@\s]+@/i);
    expect(rawMd).not.toMatch(/postgres(?:ql)?:\/\/[^/\s:@]+:[^@\s]+@/i);
    expect(rawJson).not.toMatch(/C:\\Users\\/i);
    expect(rawMd).not.toMatch(/C:\\Users\\/i);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * KATMAN B · İZOLE PG16 (55494) + STANDALONE (:3294 / .next-f104) GEÇİŞ, İTHALAT, 1. GÜN & ROLLBACK
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe.skipIf(F104_SHOULD_SKIP_ISOLATED)(
  "F10.4 · İzole PG16 (55494) + Standalone (:3294) Geçiş, İlk Kontrollü İthalat, 1. Gün İzleme & Geri Dönüş Provası",
  () => {
    let workDir = "";
    let casVaultDir = "";
    let casRestoreDir = "";
    let backupDir = "";
    let migrateBackupDir = "";
    let workerLockPath = "";
    let workerStatePath = "";
    let alertLogPath = "";
    let telemetryJsonPath = "";
    let preDumpPath = "";
    let casArchivePath = "";
    let casManifestPath = "";

    let ephemeralAppPw = "";
    let cutoverOwnerUrl = "";
    let cutoverAppUrl = "";
    let headCommitSha = "";

    let adminPool!: Pool;
    let ownerPool!: Pool;
    let appPool!: Pool;
    let rollbackPool: Pool | null = null;

    let serverChild: ChildProcess | null = null;
    let fallbackServer: http.Server | null = null;
    let serverLogs = "";
    let serverMode: "standalone-next-f104" | "route-handler-fallback" = "route-handler-fallback";

    let preCutoverSnap!: CutoverParitySnapshot;
    let postUpgradePreImportSnap!: CutoverParitySnapshot;

    // Dynamically imported app modules (only after DATABASE_URL is locked to :55494)
    let getPoolFn!: typeof import("@/lib/db").getPool;
    let getRawPoolFn!: typeof import("@/lib/db").getRawPool;
    let runAsDbUserFn!: typeof import("@/lib/db").runAsUser;
    let storeFileFn!: typeof import("@/lib/documents/storage").storeFile;
    let previewImportFn!: typeof import("@/lib/importers/v2/service").previewImport;
    let confirmImportFn!: typeof import("@/lib/importers/v2/service").confirmImport;
    let verifyPreviewCommitParityFn!: typeof import("@/lib/importers/v2/service").verifyPreviewCommitParity;
    let runPostImportRecomputeChainFn!: typeof import("@/lib/importers/v2/recompute-receipt").runPostImportRecomputeChain;
    let upsertCashOrBankAccountWithOpeningBalanceFn!: typeof import("@/lib/treasury/engine").upsertCashOrBankAccountWithOpeningBalance;
    let addIbanFn!: typeof import("@/lib/counterparties/engine").addIban;
    let decideApprovalFn!: typeof import("@/lib/approvals/engine").decideApproval;
    let importBankStatementFn!: typeof import("@/lib/bank/engine").importBankStatement;
    let acceptMatchFn!: typeof import("@/lib/bank/engine").acceptMatch;
    let reconcileBankAccountFn!: typeof import("@/lib/bank/engine").reconcileBankAccount;
    let postManualManagementAdjustmentFn!: typeof import("@/lib/ledger/posting-engine").postManualManagementAdjustment;
    let syncDomainEventWithClientFn!: typeof import("@/lib/ledger/posting-engine").syncDomainEventWithClient;
    let rebuildOrSyncManagementLedgerFn!: typeof import("@/lib/ledger/posting-engine").rebuildOrSyncManagementLedger;
    let loadFourWaySubledgerHealthFn!: typeof import("@/lib/reconciliation/four-way-health").loadFourWaySubledgerHealth;
    let generateBoardPackageFn!: typeof import("@/lib/reports/engine").generateBoardPackage;
    let reportExportGetFn!: typeof import("@/app/api/reports/[reportId]/export/route").GET;
    let ensureSystemActorFn!: typeof import("../../scripts/db/seed-system-actor").ensureSystemActor;

    const actors: Record<"admin" | "manager" | "operator" | "approver" | "viewer", MockSessionUser> = {
      admin: {
        id: makeUuidFromSeed("f1040001", 1),
        username: "f104_admin",
        displayName: "F104 Sistem Yöneticisi",
        role: "admin",
        mustChangePassword: false,
      },
      manager: {
        id: makeUuidFromSeed("f1040001", 2),
        username: "f104_manager",
        displayName: "F104 Finans Yöneticisi",
        role: "finance_manager",
        mustChangePassword: false,
      },
      operator: {
        id: makeUuidFromSeed("f1040001", 3),
        username: "f104_operator",
        displayName: "F104 Finans Operatörü",
        role: "finance_operator",
        mustChangePassword: false,
      },
      approver: {
        id: makeUuidFromSeed("f1040001", 4),
        username: "f104_approver",
        displayName: "F104 Finans Onaylayıcısı",
        role: "finance_approver",
        mustChangePassword: false,
      },
      viewer: {
        id: makeUuidFromSeed("f1040001", 5),
        username: "f104_viewer",
        displayName: "F104 İzleyici",
        role: "viewer",
        mustChangePassword: false,
      },
    };

    const domainIds = {
      legalEntityId: "",
      selfPartyId: "",
      customerPartyId: "",
      vendorPartyId: "",
      bankPartyId: "",
      cashMainId: makeUuidFromSeed("f104ca00", 1),
      bankGarantiId: makeUuidFromSeed("f104ca00", 2),
      bankIsPendingId: makeUuidFromSeed("f104ca00", 3),
      preInvoiceSalesId: makeUuidFromSeed("f1041000", 1),
      preInvoicePurchaseId: makeUuidFromSeed("f1041000", 2),
      preCheckInId: makeUuidFromSeed("f104c000", 1),
      preLoanId: makeUuidFromSeed("f1042000", 1),
      garantiIban: computeSyntheticTurkishIban("00062", "0044112233445566"),
      isBankIban: computeSyntheticTurkishIban("00064", "0055223344556677"),
    };

    async function runAsUser<T>(user: MockSessionUser, fn: () => Promise<T>): Promise<T> {
      const prev = mockedSessionUser;
      mockedSessionUser = user;
      try {
        return await runAsDbUserFn(
          {
            id: user.id,
            role: user.role,
            legalEntityId: user.legalEntityId ?? (domainIds.legalEntityId || null),
          },
          fn,
          user.legalEntityId ?? (domainIds.legalEntityId || null),
        );
      } finally {
        mockedSessionUser = prev;
      }
    }

    beforeAll(async () => {
      expect(F104_GATE.ok).toBe(true);
      expect(F104_GATE.port).not.toBeNull();
      expect(F104_GATE.port).not.toBe(5432);
      expect(F104_HTTP_PORT).not.toBe(3000);

      process.env.PGPORT = String(F104_GATE.port);
      process.env.MAS_PG_PORT = String(F104_GATE.port);
      const pgEnv = resolvePgBinEnv();
      if (pgEnv.MAS_PG_BIN_DIR && !process.env.MAS_PG_BIN_DIR) {
        process.env.MAS_PG_BIN_DIR = pgEnv.MAS_PG_BIN_DIR;
      }
      cutoverOwnerUrl = F104_GATE.cutoverOwnerUrl!;

      assertLocalPgReachable();

      adminPool = new Pool({ connectionString: resolveLocalOwnerUrl("postgres"), max: 2 });
      const serverMeta = await adminPool.query<{ port: number; ver: string }>(
        `select inet_server_port()::int as port, version() as ver`,
      );
      expect(serverMeta.rows[0]?.port).toBe(F104_GATE.port);
      expect(serverMeta.rows[0]?.port).not.toBe(5432);
      expect(serverMeta.rows[0]?.ver).toContain("PostgreSQL 16");

      expect(await isHttpPortUp(F104_HTTP_PORT)).toBe(false);

      workDir = mkdtempSync(path.join(os.tmpdir(), "mas-f104-cutover-"));
      casVaultDir = path.join(ROOT, "scratch", "cas-f104");
      rmSync(casVaultDir, { recursive: true, force: true });
      mkdirSync(casVaultDir, { recursive: true });
      casRestoreDir = path.join(workDir, "cas-restored");
      backupDir = path.join(workDir, "backups");
      migrateBackupDir = path.join(workDir, "migrate-backups");
      mkdirSync(backupDir, { recursive: true });
      mkdirSync(migrateBackupDir, { recursive: true });
      workerLockPath = path.join(workDir, "background-worker.lock");
      workerStatePath = path.join(workDir, "background-worker-state.json");
      alertLogPath = path.join(workDir, "alerts.jsonl");
      telemetryJsonPath = path.join(workDir, "day1-telemetry.json");
      preDumpPath = path.join(backupDir, "daily-precutover-0125.dump");

      ephemeralAppPw = `F104App_${randomBytes(12).toString("hex")}`;
      headCommitSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: ROOT,
        encoding: "utf8",
      }).trim();

      dropDisposableLocalDb(CUTOVER_DB);
      dropDisposableLocalDb(ROLLBACK_DB);
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    afterAll(async () => {
      mockedSessionUser = undefined;
      await stopServerProcess(serverChild, fallbackServer, F104_HTTP_PORT);
      serverChild = null;
      fallbackServer = null;

      if (getPoolFn) await getPoolFn().end().catch(() => undefined);
      if (getRawPoolFn) await getRawPoolFn().end().catch(() => undefined);
      if (rollbackPool) await rollbackPool.end().catch(() => undefined);
      if (appPool) await appPool.end().catch(() => undefined);
      if (ownerPool) await ownerPool.end().catch(() => undefined);

      dropDisposableLocalDb(CUTOVER_DB);
      dropDisposableLocalDb(ROLLBACK_DB);

      if (adminPool) {
        const rem = await adminPool.query<{ cnt: number }>(
          `select count(*)::int as cnt from pg_database where datname like 'mas_radar_f104%'`,
        );
        expect(rem.rows[0]?.cnt).toBe(0);
        await adminPool.end().catch(() => undefined);
      }

      rmSync(casVaultDir, { recursive: true, force: true });
      if (workDir && existsSync(workDir)) {
        rmSync(workDir, { recursive: true, force: true });
      }
      delete process.env.MAS_DOCUMENT_STORAGE_DIR;
      delete process.env.MAS_WORKER_STATE_PATH;
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it(
      "1) Bakım Penceresi Geçiş Provası: 0125 + CAS Tohumu -> Ön-Geçiş Yedek/SHA-256 -> Stop -> 0125->0126 -> :3294 /ready, /version, /health",
      async () => {
        createDisposableLocalDb(CUTOVER_DB);
        psqlLocalFile(CUTOVER_DB, BOOTSTRAP_SQL);
        ownerPool = new Pool({ connectionString: cutoverOwnerUrl, max: 4 });

        // 0001..0125 şemasını uygula
        const files0125 = validateFileSet(MIGRATIONS_DIR).files.filter((f) => f.version <= "0125");
        expect(files0125).toHaveLength(125);
        const seedClient = await ownerPool.connect();
        try {
          const preLedger: typeof files0125 = [];
          for (const f of files0125) {
            await seedClient.query("BEGIN");
            await seedClient.query(f.content);
            if (f.version < "0020") {
              preLedger.push(f);
            } else {
              if (f.version === "0020") {
                for (const earlier of preLedger) {
                  await seedClient.query(
                    `insert into public.schema_migrations (version, name, checksum, applied_by)
                     values ($1, $2, $3, 'f104-0125-seed')`,
                    [earlier.version, earlier.name, checksumContent(earlier.content)],
                  );
                }
              }
              await seedClient.query(
                `insert into public.schema_migrations (version, name, checksum, applied_by)
                 values ($1, $2, $3, 'f104-0125-seed')`,
                [f.version, f.name, checksumContent(f.content)],
              );
            }
            await seedClient.query("COMMIT");
          }
        } catch (err) {
          await seedClient.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          seedClient.release();
        }

        // En az ayrıcalıklı mas_radar_app çalışma zamanı parolası + system aktörü
        await ownerPool.query(
          `do $$ begin
             execute format('alter role mas_radar_app with login password %L', '${ephemeralAppPw}');
             execute format('grant connect on database %I to mas_radar_app', current_database());
           end $$`,
        );

        const parsedApp = new URL(cutoverOwnerUrl);
        parsedApp.username = "mas_radar_app";
        parsedApp.password = ephemeralAppPw;
        cutoverAppUrl = parsedApp.toString();

        // Runtime env'i yalnız izole :55494'e sabitle, sonra app modüllerini dinamik yükle
        process.env.DATABASE_URL = cutoverAppUrl;
        process.env.MIGRATION_DATABASE_URL = cutoverOwnerUrl;
        process.env.MAS_DOCUMENT_STORAGE_DIR = casVaultDir;
        process.env.MAS_WORKER_STATE_PATH = workerStatePath;
        process.env.MAS_LOCAL_PASSWORDLESS = "0";
        process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN = "0";

        const [
          dbMod,
          storageMod,
          v2SvcMod,
          v2RecMod,
          treasMod,
          cpMod,
          appMod,
          bnkMod,
          postMod,
          fwMod,
          repMod,
          repExpMod,
          sysActMod,
        ] = await Promise.all([
          import("@/lib/db"),
          import("@/lib/documents/storage"),
          import("@/lib/importers/v2/service"),
          import("@/lib/importers/v2/recompute-receipt"),
          import("@/lib/treasury/engine"),
          import("@/lib/counterparties/engine"),
          import("@/lib/approvals/engine"),
          import("@/lib/bank/engine"),
          import("@/lib/ledger/posting-engine"),
          import("@/lib/reconciliation/four-way-health"),
          import("@/lib/reports/engine"),
          import("@/app/api/reports/[reportId]/export/route"),
          import("../../scripts/db/seed-system-actor"),
        ]);

        getPoolFn = dbMod.getPool;
        getRawPoolFn = dbMod.getRawPool;
        runAsDbUserFn = dbMod.runAsUser;
        storeFileFn = storageMod.storeFile;
        previewImportFn = v2SvcMod.previewImport;
        confirmImportFn = v2SvcMod.confirmImport;
        verifyPreviewCommitParityFn = v2SvcMod.verifyPreviewCommitParity;
        runPostImportRecomputeChainFn = v2RecMod.runPostImportRecomputeChain;
        upsertCashOrBankAccountWithOpeningBalanceFn = treasMod.upsertCashOrBankAccountWithOpeningBalance;
        addIbanFn = cpMod.addIban;
        decideApprovalFn = appMod.decideApproval;
        importBankStatementFn = bnkMod.importBankStatement;
        acceptMatchFn = bnkMod.acceptMatch;
        reconcileBankAccountFn = bnkMod.reconcileBankAccount;
        postManualManagementAdjustmentFn = postMod.postManualManagementAdjustment;
        syncDomainEventWithClientFn = postMod.syncDomainEventWithClient;
        rebuildOrSyncManagementLedgerFn = postMod.rebuildOrSyncManagementLedger;
        loadFourWaySubledgerHealthFn = fwMod.loadFourWaySubledgerHealth;
        generateBoardPackageFn = repMod.generateBoardPackage;
        reportExportGetFn = repExpMod.GET;
        ensureSystemActorFn = sysActMod.ensureSystemActor;

        getPoolFn().on("error", () => undefined);
        getRawPoolFn().on("error", () => undefined);
        appPool = new Pool({ connectionString: cutoverAppUrl, max: 4 });

        const runtimeDbCheck = await getRawPoolFn().query<{ port: number; db: string; u: string }>(
          `select inet_server_port()::int as port, current_database() as db, current_user as u`,
        );
        expect(runtimeDbCheck.rows[0]).toEqual({
          port: F104_GATE.port,
          db: CUTOVER_DB,
          u: "mas_radar_app",
        });

        await ensureSystemActorFn(ownerPool);

        // Ön-geçiş kullanıcıları, taraflar, kasa/banka (1 adet NULL FIN-03 dahil), fatura, çek, kredi, CAS tohumu
        const leRes = await ownerPool.query<{ id: string }>(
          `select id::text as id from public.legal_entities order by is_default desc, created_at asc limit 1`,
        );
        domainIds.legalEntityId = leRes.rows[0]!.id;

        for (const u of Object.values(actors)) {
          u.legalEntityId = domainIds.legalEntityId;
          await ownerPool.query(
            `insert into public.users (id, username, password_hash, display_name, role, is_active, must_change_password)
             values ($1, $2, 'f104-synthetic-hash', $3, $4, true, false)
             on conflict (id) do update set role = excluded.role, is_active = true`,
            [u.id, u.username, u.displayName, u.role],
          );
          await ownerPool.query(
            `insert into public.user_legal_entities (user_id, legal_entity_id)
             values ($1, $2) on conflict do nothing`,
            [u.id, domainIds.legalEntityId],
          );
        }

        const insertParty = async (name: string, partyType: string): Promise<string> => {
          const r = await ownerPool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type)
             values ($1, lower($1), $2)
             on conflict (normalized_name, party_type) do update set name = excluded.name
             returning id::text as id`,
            [name, partyType],
          );
          return r.rows[0]!.id;
        };
        domainIds.selfPartyId = await insertParty("OzSirketCutover A.Ş.", "internal_owner");
        domainIds.customerPartyId = await insertParty("MstGammaTicaret Ltd.", "customer");
        domainIds.vendorPartyId = await insertParty("TedDeltaSanayi A.Ş.", "vendor");
        domainIds.bankPartyId = await insertParty("BnkGarantiCutover", "bank");

        // Bilinen Kasa & Garanti hesapları (FIN-03 + 500.99 ile) + 1 adet NULL açılış bakiyeli İş Bankası hesabı
        await runAsUser(actors.admin, async () => {
          const pool = getPoolFn();
          const cashMainRes = await upsertCashOrBankAccountWithOpeningBalanceFn(
            pool,
            {
              name: "Merkez Kasa TRY",
              kind: "cash",
              currency: "TRY",
              openingBalance: 45000,
              openingBalanceDate: "2026-11-01",
            },
            actors.admin.id,
          );
          domainIds.cashMainId = cashMainRes.cashAccountId;

          const bankGarantiRes = await upsertCashOrBankAccountWithOpeningBalanceFn(
            pool,
            {
              name: "BnkGaranti Ana TRY",
              kind: "bank",
              currency: "TRY",
              openingBalance: 320000,
              openingBalanceDate: "2026-11-01",
              iban: domainIds.garantiIban,
              bankName: "Garanti BBVA",
              branchCode: "001",
            },
            actors.admin.id,
          );
          domainIds.bankGarantiId = bankGarantiRes.cashAccountId;

          const bankIsPendingRes = await upsertCashOrBankAccountWithOpeningBalanceFn(
            pool,
            {
              name: "BnkIsBank Yeni TRY",
              kind: "bank",
              currency: "TRY",
              openingBalance: null,
              openingBalanceDate: "2026-11-01",
              iban: domainIds.isBankIban,
              bankName: "İş Bankası",
              branchCode: "002",
            },
            actors.admin.id,
          );
          domainIds.bankIsPendingId = bankIsPendingRes.cashAccountId;
        });

        // Ön-geçiş fatura, ödeme planı, çek, kredi, nakit akışı ayları & dengeli 500.99 fişleri
        await ownerPool.query(
          `insert into public.invoices
             (id, direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, legal_entity_id)
           values
             ($1, 'sales', 'F104-PRE-SLS-001', $3, '2026-11-02', '2026-11-28', 'TRY', 41666.67, 8333.33, 50000.00, 'open', $5),
             ($2, 'purchase', 'F104-PRE-PUR-001', $4, '2026-11-03', '2026-11-29', 'TRY', 16666.67, 3333.33, 20000.00, 'open', $5)`,
          [
            domainIds.preInvoiceSalesId,
            domainIds.preInvoicePurchaseId,
            domainIds.customerPartyId,
            domainIds.vendorPartyId,
            domainIds.legalEntityId,
          ],
        );

        const payId = makeUuidFromSeed("f1045000", 1);
        await ownerPool.query(
          `insert into public.payments
             (id, name, recurrence_type, due_date, default_amount, currency, amount_confidence, direction, priority, status, provider_party_id, legal_entity_id)
           values ($1, 'Ön-Geçiş Kira Sözleşmesi', 'one_off', '2026-11-15', 25000.00, 'TRY', 'known', 'outflow', 'high', 'active', $2, $3)`,
          [payId, domainIds.vendorPartyId, domainIds.legalEntityId],
        );
        await ownerPool.query(
          `insert into public.payment_instances
             (payment_id, instance_month, due_date, amount, currency, status, paid_amount, paid_at, legal_entity_id)
           values
             ($1, '2026-10-01', '2026-10-15', 15000.00, 'TRY', 'paid', 15000.00, '2026-10-15T10:00:00Z', $2),
             ($1, '2026-11-01', '2026-11-25', 25000.00, 'TRY', 'planned', null, null, $2)`,
          [payId, domainIds.legalEntityId],
        );

        await ownerPool.query(
          `insert into public.checks
             (id, instrument_type, maturity_date, serial_no, payer_party_id, bank_party_id, counterparty_label, amount, signed_amount, currency, direction, status, legal_entity_id)
           values ($1, 'check', '2026-12-05', 'F104-CHK-001', $2, $3, 'MstGammaTicaret Ltd.', 30000.00, 30000.00, 'TRY', 'inflow', 'in_portfolio', $4)`,
          [
            domainIds.preCheckInId,
            domainIds.customerPartyId,
            domainIds.bankPartyId,
            domainIds.legalEntityId,
          ],
        );

        await ownerPool.query(
          `insert into public.loans
             (id, name, lender_party_id, currency, principal, term_months, installment_count, first_payment_date, installment_amount, total_payment, total_finance_cost, status, loan_kind, legal_entity_id)
           values ($1, 'Ön-Geçiş İşletme Kredisi TRY', $2, 'TRY', 120000.00, 2, 2, '2026-12-15', 60000.00, 120000.00, 0, 'active', 'installment', $3)`,
          [domainIds.preLoanId, domainIds.bankPartyId, domainIds.legalEntityId],
        );
        await ownerPool.query(
          `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, tax_component, status)
           values
             ($1, 1, '2026-12-15', 60000.00, 60000.00, 0, 0, 'unpaid'),
             ($1, 2, '2027-01-15', 60000.00, 60000.00, 0, 0, 'unpaid')`,
          [domainIds.preLoanId],
        );

        await ownerPool.query(
          `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, closing_balance, status)
           values
             ('2026-10-01', 320000.00, 0.00, 0.00, 320000.00, 'reviewed'),
             ('2026-11-01', 320000.00, 0.00, 0.00, 320000.00, 'draft')
           on conflict do nothing`,
        );

        await runAsUser(actors.admin, async () => {
          const pool = getPoolFn();
          const c = await pool.connect();
          try {
            await c.query("BEGIN");
            await syncDomainEventWithClientFn(
              c,
              { kind: "invoice", invoiceId: domainIds.preInvoiceSalesId },
              actors.admin.id,
            );
            await syncDomainEventWithClientFn(
              c,
              { kind: "invoice", invoiceId: domainIds.preInvoicePurchaseId },
              actors.admin.id,
            );
            await c.query("COMMIT");
          } catch (err) {
            await c.query("ROLLBACK").catch(() => undefined);
            throw err;
          } finally {
            c.release();
          }
          await postManualManagementAdjustmentFn(
            pool,
            {
              entryDate: "2026-11-01",
              description: "Ön-geçiş portföy çeki (101) ve kredi (300) 500.99 açılış köprüsü",
              currency: "TRY",
              status: "posted",
              idempotencyKey: "f104-precutover-101-300-bridge",
              lines: [
                { accountCode: "101.01", debitNative: 30000, creditNative: 0, memo: "Ön-geçiş portföy çeki" },
                { accountCode: "300", debitNative: 0, creditNative: 120000, memo: "Ön-geçiş kredi anapara" },
                { accountCode: "500.99", debitNative: 90000, creditNative: 0, memo: "Açılış köprüsü 500.99" },
              ],
            },
            actors.admin.id,
          );
        });

        // scratch/cas-f104 CAS doküman kasası tohumu
        const prePdf = storeFileFn(
          Buffer.from("%PDF-1.7\nMAS F10.4 PRECUTOVER BANKA DEKONTU 320000.00 TRY\n%%EOF\n", "utf8"),
          "pdf",
        );
        const preCsv = storeFileFn(
          Buffer.from("tarih,aciklama,tutar\n2026-11-01,Acilis Bakiye,320000.00\n", "utf8"),
          "csv",
        );
        const doc1 = (
          await ownerPool.query<{ id: string }>(
            `insert into public.documents (title, doc_type, original_filename, created_by)
             values ('Ön-Geçiş Banka Açılış Dekontu', 'bank_statement', 'f104-pre-acilis.pdf', $1)
             returning id::text`,
            [actors.admin.id],
          )
        ).rows[0]!.id;
        await ownerPool.query(
          `insert into public.attachments (document_id, version_no, original_filename, storage_path, file_sha256, byte_size, mime_type, uploaded_by)
           values ($1, 1, 'f104-pre-acilis.pdf', $2, $3, $4, 'application/pdf', $5)`,
          [doc1, prePdf.storagePath, prePdf.sha256, prePdf.byteSize, actors.admin.id],
        );
        const doc2 = (
          await ownerPool.query<{ id: string }>(
            `insert into public.documents (title, doc_type, original_filename, created_by)
             values ('Ön-Geçiş Kasa Cetveli', 'other', 'f104-pre-cetvel.csv', $1)
             returning id::text`,
            [actors.admin.id],
          )
        ).rows[0]!.id;
        await ownerPool.query(
          `insert into public.attachments (document_id, version_no, original_filename, storage_path, file_sha256, byte_size, mime_type, uploaded_by)
           values ($1, 1, 'f104-pre-cetvel.csv', $2, $3, $4, 'text/csv', $5)`,
          [doc2, preCsv.storagePath, preCsv.sha256, preCsv.byteSize, actors.admin.id],
        );

        // Ön-geçiş BigInt kuruş & satır özeti
        preCutoverSnap = await captureCutoverSnapshot(ownerPool);
        expect(preCutoverSnap.migrationCount).toBe(125);
        expect(preCutoverSnap.latestVersion).toBe("0125");
        expect(preCutoverSnap.nullCounts.cashAccountsOpeningNull).toBe(1);
        expect(preCutoverSnap.kurusTotals.cashOpeningSum).toBe(BigInt(36500000));
        expect(preCutoverSnap.kurusTotals.journalDebitTrySum).toBe(
          preCutoverSnap.kurusTotals.journalCreditTrySum,
        );
        expect(preCutoverSnap.attachments).toHaveLength(2);

        // Ön-geçiş pg_dump -Fc + SHA-256 + CAS tar.gz arşivi
        dumpDatabaseToFileLocal(cutoverOwnerUrl, preDumpPath);
        const dumpSha = sha256OfFile(preDumpPath);
        writeSha256Sidecar(preDumpPath, dumpSha);
        expect(statSync(preDumpPath).size).toBeGreaterThan(100_000);
        expect(listDumpLocal(preDumpPath)).toContain("schema_migrations");

        const casArc = archiveDocumentVault(casVaultDir, preDumpPath);
        casArchivePath = casArc.archivePath;
        casManifestPath = casArc.manifestPath;
        expect(casArc.fileCount).toBe(2);
        expect(sha256OfFile(casArchivePath)).toBe(casArc.archiveSha256);

        // Süreç durdurma simülasyonu: :3294 boşta ve app bağlantısı havuzu sıfır
        expect(await isHttpPortUp(F104_HTTP_PORT)).toBe(false);
        await appPool.end().catch(() => undefined);
        await getPoolFn().end().catch(() => undefined);

        const openAppConns = await ownerPool.query<{ cnt: number }>(
          `select count(*)::int as cnt from pg_stat_activity
            where datname = $1 and usename = 'mas_radar_app' and pid <> pg_backend_pid()`,
          [CUTOVER_DB],
        );
        expect(openAppConns.rows[0]?.cnt).toBe(0);

        // 0125 -> 0126 geçişi (scripts/db/migrate.ts)
        const migRun = runSubprocessNode([TSX_CLI, MIGRATE_SCRIPT], {
          DATABASE_URL: cutoverOwnerUrl,
          MIGRATION_DATABASE_URL: cutoverOwnerUrl,
          DATABASE_OWNER_URL: cutoverOwnerUrl,
          MAS_BACKUP_OUT_DIR: migrateBackupDir,
        });
        expect(migRun.code, `migrate.ts stderr: ${migRun.stderr}`).toBe(0);
        expect(migRun.stdout).toContain("state=LEDGER_MANAGED");
        expect(migRun.stdout).toContain("0126_f83b_inlinable_rls_and_route_slo_perf.sql");

        const ledgerCheck = await ownerPool.query<{
          migration_count: number;
          latest_version: string;
          checksum_digest: string;
          rls_tables: number;
          public_tables: number;
          invoker_views: number;
          public_views: number;
        }>(`
          select
            (select migration_count::int from public.get_schema_ledger_summary()) as migration_count,
            (select latest_version from public.get_schema_ledger_summary()) as latest_version,
            (select checksum_digest from public.get_schema_ledger_summary()) as checksum_digest,
            (select count(*) filter (where relrowsecurity)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r') as rls_tables,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r') as public_tables,
            (select count(*) filter (where coalesce('security_invoker=true'=any(c.reloptions), false))::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v') as invoker_views,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v') as public_views
        `);
        expect(ledgerCheck.rows[0]).toEqual({
          migration_count: 126,
          latest_version: "0126",
          checksum_digest: CANONICAL_DIGEST_0126,
          rls_tables: 132,
          public_tables: 132,
          invoker_views: 91,
          public_views: 91,
        });

        postUpgradePreImportSnap = await captureCutoverSnapshot(ownerPool);
        expect(postUpgradePreImportSnap.migrationCount).toBe(126);
        expect(postUpgradePreImportSnap.latestVersion).toBe("0126");
        expect(postUpgradePreImportSnap.rowCounts).toEqual(preCutoverSnap.rowCounts);
        expect(postUpgradePreImportSnap.uuidSetHashes).toEqual(preCutoverSnap.uuidSetHashes);
        expect(postUpgradePreImportSnap.kurusTotals).toEqual(preCutoverSnap.kurusTotals);

        // prepare-runtime.ts + 1. tur işçi heartbeat tohumu
        const prepRun = runSubprocessNode([TSX_CLI, PREPARE_RUNTIME_SCRIPT], {
          DATABASE_URL: cutoverAppUrl,
          MIGRATION_DATABASE_URL: cutoverOwnerUrl,
        });
        expect(prepRun.code, `prepare-runtime stderr: ${prepRun.stderr}`).toBe(0);

        const workerRun = runSubprocessNode(
          [
            TSX_CLI,
            WORKER_SCRIPT,
            "--once",
            "--force-maintenance",
            `--lock-path=${workerLockPath}`,
            `--state-path=${workerStatePath}`,
          ],
          {
            DATABASE_URL: cutoverAppUrl,
            MAS_WORKER_STATE_PATH: workerStatePath,
            MAS_LOCAL_PASSWORDLESS: "0",
            MAS_LOCAL_WORKSTATION_AUTOLOGIN: "0",
          },
        );
        expect(workerRun.code, `worker stderr: ${workerRun.stderr}`).toBe(0);
        expect(existsSync(workerStatePath)).toBe(true);

        // Standalone sunucu (:3294, .next-f104) başlat
        const distRequired = path.join(ROOT, F104_DIST_DIR, "required-server-files.json");
        if (process.env.MAS_F104_REQUIRE_STANDALONE === "1") {
          expect(existsSync(distRequired), `Eksik üretim derlemesi: ${distRequired}`).toBe(true);
        }

        if (existsSync(distRequired)) {
          serverMode = "standalone-next-f104";
          const serverEnv: NodeJS.ProcessEnv = {
            ...process.env,
            NODE_ENV: "production",
            HOSTNAME: "127.0.0.1",
            PORT: String(F104_HTTP_PORT),
            MAS_NEXT_DIST_DIR: F104_DIST_DIR,
            DATABASE_URL: cutoverAppUrl,
            MAS_WORKER_STATE_PATH: workerStatePath,
            MAS_DOCUMENT_STORAGE_DIR: casVaultDir,
            MAS_LOCAL_PASSWORDLESS: "0",
            MAS_LOCAL_WORKSTATION_AUTOLOGIN: "0",
            APP_COMMIT_SHA: headCommitSha,
          };
          delete serverEnv.MIGRATION_DATABASE_URL;
          delete serverEnv.DATABASE_OWNER_URL;

          serverChild = spawn(
            process.execPath,
            [
              "--experimental-strip-types",
              "--no-warnings",
              START_STANDALONE_SCRIPT,
              "--port",
              String(F104_HTTP_PORT),
              "--hostname",
              "127.0.0.1",
            ],
            { cwd: ROOT, env: serverEnv, stdio: ["ignore", "pipe", "pipe"] },
          );
          serverChild.stdout?.on("data", (d: Buffer) => {
            serverLogs += d.toString("utf8");
          });
          serverChild.stderr?.on("data", (d: Buffer) => {
            serverLogs += d.toString("utf8");
          });
          await waitForHttpReady(F104_HTTP_PORT, serverChild, () => serverLogs, 45_000);
        } else {
          serverMode = "route-handler-fallback";
          const [{ GET: getReady }, { GET: getVersion }, { GET: getHealth }] = await Promise.all([
            import("@/app/ready/route"),
            import("@/app/version/route"),
            import("@/app/health/route"),
          ]);
          fallbackServer = http.createServer(async (req, res) => {
            const urlPath = (req.url ?? "/").split("?")[0];
            const reqObj = new Request(`http://127.0.0.1:${F104_HTTP_PORT}${req.url ?? "/"}`);
            const nextRes =
              urlPath === "/ready"
                ? await getReady(reqObj)
                : urlPath === "/version"
                  ? await getVersion(reqObj)
                  : await getHealth(reqObj);
            res.statusCode = nextRes.status;
            nextRes.headers.forEach((v, k) => res.setHeader(k, v));
            res.end(await nextRes.text());
          });
          await new Promise<void>((resolve) => {
            fallbackServer!.listen(F104_HTTP_PORT, "127.0.0.1", () => resolve());
          });
        }

        const rdyRes = await fetch(`http://127.0.0.1:${F104_HTTP_PORT}/ready`, { cache: "no-store" });
        expect(rdyRes.status).toBe(200);
        const rdyJson = (await rdyRes.json()) as { status: string; app: string };
        expect(rdyJson.status).toBe("ready");
        expect(rdyJson.app).toBe("up");

        const verRes = await fetch(`http://127.0.0.1:${F104_HTTP_PORT}/version`, {
          cache: "no-store",
        });
        expect(verRes.status).toBe(200);
        const verText = await verRes.text();
        expect(verText).not.toContain(ephemeralAppPw);
        const verJson = JSON.parse(verText) as {
          expectedSchemaLedger: string;
          commit: string;
          buildId: string;
          commitMatchesBuildId: boolean;
        };
        expect(verJson.expectedSchemaLedger).toBe("126/0126");
        expect(verJson.commit).toBe(headCommitSha);
        if (serverMode === "standalone-next-f104") {
          expect(verJson.buildId).toBe(headCommitSha);
          expect(verJson.commitMatchesBuildId).toBe(true);
        }

        const hlthRes = await fetch(`http://127.0.0.1:${F104_HTTP_PORT}/health`, {
          cache: "no-store",
        });
        expect(hlthRes.status).toBe(200);
        const hlthText = await hlthRes.text();
        expect(hlthText).not.toContain(ephemeralAppPw);
        const hlthJson = JSON.parse(hlthText) as {
          status: string;
          telemetryState: string;
          checks: {
            db: string;
            runtimeRoleSafe: boolean;
            workerHeartbeatFresh: boolean | null;
            lastBatchStatus: string | null;
            workerTelemetryState: string;
            schemaParity: {
              aligned: boolean;
              expectedLatestVersion: string;
              actualLatestVersion: string;
              expectedCount: number;
              actualCount: number;
            };
          };
        };
        expect(hlthJson.status).toBe("ok");
        expect(hlthJson.telemetryState).toBe("OK");
        expect(hlthJson.checks.db).toBe("up");
        expect(hlthJson.checks.runtimeRoleSafe).toBe(true);
        expect(hlthJson.checks.workerHeartbeatFresh).toBe(true);
        expect(hlthJson.checks.lastBatchStatus).toBe("ok");
        expect(hlthJson.checks.workerTelemetryState).toBe("OK");
        expect(hlthJson.checks.schemaParity).toEqual({
          aligned: true,
          expectedLatestVersion: "0126",
          actualLatestVersion: "0126",
          expectedCount: 126,
          actualCount: 126,
        });

        console.log(
          "[F10.4_STAGE1_CUTOVER]",
          JSON.stringify({
            serverMode,
            port: F104_HTTP_PORT,
            preDumpBytes: statSync(preDumpPath).size,
            preDumpSha256: dumpSha,
            casArchiveSha256: casArc.archiveSha256,
            casFiles: casArc.fileCount,
            versionBody: verJson,
            healthBody: hlthJson,
          }),
        );
      },
      180_000,
    );

    it(
      "2) İlk Kontrollü V2 İthalat (previewImport + expectedSha256 confirmImport) + FIN-03 + Banka Mutabakatı + 4/4 (0n) + Dondurulmuş Rapor",
      async () => {
        const v2Artifact = await buildGoldenV2WorkbookBuffer({
          mode: "17_sheets_200_cols",
          rowOverrides: {
            ...emptyV2SheetOverrides(),
            "01_ODEMELER": [
              {
                external_id: "F104-CUTOVER-ODM-42K",
                aciklama: "TedDeltaSanayi Bakım Malzemesi",
                karsi_taraf: "TedDeltaSanayi A.Ş.",
                kategori: "Bakım",
                vade_gunu: null,
                ilk_vade_tarihi: "2026-12-10",
                tutar: 42500,
                para_birimi: "TRY",
                tekrar_tipi: "one_off",
                durum: "active",
                baslangic_tarihi: null,
                bitis_tarihi: null,
                notlar: "Geçiş sonrası kontrollü ilk V2 ödeme kalemi.",
              },
            ],
            "08_FATURALAR": [
              {
                external_id: "F104-CUTOVER-SLS-75K",
                fatura_tipi: "sales",
                fatura_no: "GIB2026000009104",
                duzenleme_tarihi: "2026-11-20",
                vade_tarihi: "2026-11-28",
                karsi_taraf: "MstGammaTicaret Ltd.",
                net_tutar: 62500,
                vergi_tutari: 12500,
                toplam_tutar: 75000,
                para_birimi: "TRY",
                durum: "open",
                project_external_id: null,
                notlar: "Geçiş sonrası ilk kontrollü V2 satış faturası.",
              },
            ],
          },
        });

        const filename = "f104-controlled-first-v2.xlsx";

        // Negatif kontrol: yanlış expectedSha256 ile confirmImport hiçbir şey yazmadan reddetmeli
        const badShaConfirm = await runAsUser(actors.admin, () =>
          confirmImportFn(
            getPoolFn(),
            v2Artifact.buffer,
            filename,
            actors.admin.id,
            "0".repeat(64),
            { role: actors.admin.role },
          ),
        );
        expect(badShaConfirm.ok).toBe(false);
        if (!badShaConfirm.ok) {
          expect(badShaConfirm.rejection.code).toBe("SHA_MISMATCH");
        }

        // Pozitif kontrol: previewImport + expectedSha256 kilitli confirmImport (yetkili yönetici)
        const previewRes = await runAsUser(actors.admin, async () => {
          const client = await getPoolFn().connect();
          try {
            return await previewImportFn(client, v2Artifact.buffer, filename, actors.admin.id, {
              role: actors.admin.role,
            });
          } finally {
            client.release();
          }
        });
        expect(previewRes.ok).toBe(true);
        if (!previewRes.ok) throw new Error(previewRes.rejection.message);

        const confirmRes = await runAsUser(actors.admin, () =>
          confirmImportFn(
            getPoolFn(),
            v2Artifact.buffer,
            filename,
            actors.admin.id,
            previewRes.report.sha256,
            { role: actors.admin.role },
          ),
        );
        expect(confirmRes.ok).toBe(true);
        if (!confirmRes.ok) throw new Error(confirmRes.rejection.message);

        const parity = verifyPreviewCommitParityFn(previewRes.report, confirmRes.outcome.result);
        expect(parity.matches, parity.mismatches.join("; ")).toBe(true);

        await runAsUser(actors.admin, () =>
          runPostImportRecomputeChainFn({
            pool: getPoolFn(),
            workbookId: confirmRes.outcome.workbookId,
            perTable: confirmRes.outcome.result.perTable,
            actorId: actors.admin.id,
            todayISO: "2026-11-28",
          }),
        );

        // FIN-03 açılış bakiyesi (BnkIsBank Yeni TRY: NULL -> 180.000,00 TRY) + 4-göz IBAN onayı
        await runAsUser(actors.manager, () =>
          upsertCashOrBankAccountWithOpeningBalanceFn(
            getPoolFn(),
            {
              cashAccountId: domainIds.bankIsPendingId,
              name: "BnkIsBank Yeni TRY",
              kind: "bank",
              currency: "TRY",
              openingBalance: 180000,
              openingBalanceDate: "2026-11-01",
              iban: domainIds.isBankIban,
              bankName: "İş Bankası",
              branchCode: "002",
            },
            actors.manager.id,
          ),
        );

        const ibanApprovalId = await runAsUser(actors.manager, async () => {
          const created = await addIbanFn(
            getPoolFn(),
            {
              partyId: domainIds.selfPartyId,
              iban: domainIds.isBankIban,
              bankName: "İş Bankası",
              accountLabel: "İş Bankası Ana TRY",
              currency: "TRY",
              isPrimary: true,
            },
            actors.manager.id,
          );
          expect(created.approvalId).toBeTruthy();
          return created.approvalId!;
        });
        await runAsUser(actors.admin, () =>
          decideApprovalFn(
            getPoolFn(),
            { approvalId: ibanApprovalId, decision: "approved", note: "F10.4 banka IBAN 4-göz onayı" },
            actors.admin.id,
          ),
        );

        // Banka hareketi ithali (+75.000 TRY) ve yeni V2 satış faturası ile mutabakat
        const csvStmt = [
          "Tarih;Valör Tarihi;Açıklama;Borç;Alacak;Bakiye;Para Birimi;Karşı IBAN;Karşı Taraf;Referans",
          "28.11.2026;28.11.2026;MstGammaTicaret GIB2026000009104 TAHSİLAT;0,00;75.000,00;255.000,00;TRY;;MstGammaTicaret Ltd.;F104-BNK-75K",
        ].join("\r\n");

        const stmtRes = await runAsUser(actors.operator, () =>
          importBankStatementFn(
            getPoolFn(),
            Buffer.from(`\uFEFF${csvStmt}`, "utf8"),
            "isbank-f104-cutover.csv",
            domainIds.bankIsPendingId,
            actors.operator.id,
          ),
        );
        expect(stmtRes.ok).toBe(true);
        expect(stmtRes.inserted).toBe(1);

        const [newInvRow, newTxnRow] = await Promise.all([
          ownerPool.query<{ id: string }>(
            `select id::text as id from public.invoices where invoice_no = 'GIB2026000009104' limit 1`,
          ),
          ownerPool.query<{ id: string }>(
            `select id::text as id from public.bank_transactions where reference_no = 'F104-BNK-75K' limit 1`,
          ),
        ]);
        const importedInvId = newInvRow.rows[0]!.id;
        const importedTxnId = newTxnRow.rows[0]!.id;

        await runAsUser(actors.operator, async () => {
          const pool = getPoolFn();
          await acceptMatchFn(
            pool,
            { transactionId: importedTxnId, targetTable: "invoices", targetId: importedInvId },
            actors.operator.id,
          );
          await reconcileBankAccountFn(pool, domainIds.bankIsPendingId, actors.operator.id);
          await rebuildOrSyncManagementLedgerFn(pool, actors.operator.id);
        });

        // Nakit akışı 2026-11 kapanışını doğrulanmış TRY banka bakiyesiyle (320k + 180k + 75k = 575k) hizala
        await ownerPool.query(
          `update public.cashflow_months
              set opening_balance = 500000.00,
                  projected_income = 75000.00,
                  closing_balance = 575000.00
            where month_start = '2026-11-01'::date`,
        );

        // BigInt kuruş karşılaştırması: ön-geçiş vs ilk kontrollü ithalat sonrası
        const postImportSnap = await captureCutoverSnapshot(ownerPool);
        expect(postImportSnap.nullCounts.cashAccountsOpeningNull).toBe(0);
        expect(postImportSnap.kurusTotals.cashOpeningSum - postUpgradePreImportSnap.kurusTotals.cashOpeningSum).toBe(
          BigInt(18000000),
        );
        expect(
          postImportSnap.kurusTotals.bankTransactionsNetSum -
            postUpgradePreImportSnap.kurusTotals.bankTransactionsNetSum,
        ).toBe(BigInt(7500000));
        expect(
          postImportSnap.kurusTotals.invoicesGrossSum -
            postUpgradePreImportSnap.kurusTotals.invoicesGrossSum,
        ).toBe(BigInt(7500000));
        expect(
          postImportSnap.kurusTotals.invoicesAllocatedSum -
            postUpgradePreImportSnap.kurusTotals.invoicesAllocatedSum,
        ).toBe(BigInt(7500000));
        expect(
          postImportSnap.kurusTotals.paymentInstancesKnownSum -
            postUpgradePreImportSnap.kurusTotals.paymentInstancesKnownSum,
        ).toBe(BigInt(4250000));
        expect(postImportSnap.kurusTotals.journalDebitTrySum).toBe(
          postImportSnap.kurusTotals.journalCreditTrySum,
        );

        // 4-yönlü mutabakat sağlığı: 4/4 aligned, 0n sapma
        const fourWay = await runAsUser(actors.manager, () =>
          loadFourWaySubledgerHealthFn(getPoolFn()),
        );
        expect(fourWay.alignedCount).toBe(4);
        expect(fourWay.divergentCount).toBe(0);
        expect(fourWay.unknownCount).toBe(0);
        expect(fourWay.failedCount).toBe(0);
        for (const p of fourWay.pillars) {
          expect(p.aligned, `Pillar sapmalı: ${p.key} (${p.deltaTry})`).toBe(true);
          expect(toKurusBigInt(p.deltaTry)).toBe(BI_ZERO);
        }

        // Dondurulmuş yönetim kurulu rapor paketi (.csv / .xlsx + SHA-256)
        const boardPack = await runAsUser(actors.manager, () =>
          generateBoardPackageFn(getPoolFn(), "2026-11-30", actors.manager.id),
        );
        const csvResp = await runAsUser(actors.manager, () =>
          reportExportGetFn(
            new Request(`http://127.0.0.1:${F104_HTTP_PORT}/api/reports/${boardPack.id}/export?format=csv`) as unknown as NextRequest,
            { params: Promise.resolve({ reportId: boardPack.id }) },
          ),
        );
        expect(csvResp.status).toBe(200);
        expect(csvResp.headers.get("X-Snapshot-Source")).toBe("frozen");
        const csvBuf = Buffer.from(await csvResp.arrayBuffer());
        const csvSha = csvResp.headers.get("X-Export-Sha256");
        expect(csvSha).toBe(sha256Hex(csvBuf));
        expect(csvBuf.toString("utf8")).toContain("SNAPSHOT_ID");
        expect(csvBuf.toString("utf8")).toContain("CONTENT_SHA256");

        const xlsxResp = await runAsUser(actors.manager, () =>
          reportExportGetFn(
            new Request(`http://127.0.0.1:${F104_HTTP_PORT}/api/reports/${boardPack.id}/export?format=xlsx`) as unknown as NextRequest,
            { params: Promise.resolve({ reportId: boardPack.id }) },
          ),
        );
        expect(xlsxResp.status).toBe(200);
        expect(xlsxResp.headers.get("X-Snapshot-Source")).toBe("frozen");
        const xlsxBuf = Buffer.from(await xlsxResp.arrayBuffer());
        expect(xlsxBuf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
        const xlsxSha = xlsxResp.headers.get("X-Export-Sha256");
        expect(xlsxSha).toBe(sha256Hex(xlsxBuf));

        console.log(
          "[F10.4_STAGE2_CONTROLLED_IMPORT]",
          JSON.stringify({
            workbookSha256: v2Artifact.sha256,
            fin03DeltaKurus: String(
              postImportSnap.kurusTotals.cashOpeningSum -
                postUpgradePreImportSnap.kurusTotals.cashOpeningSum,
            ),
            bankNetDeltaKurus: String(
              postImportSnap.kurusTotals.bankTransactionsNetSum -
                postUpgradePreImportSnap.kurusTotals.bankTransactionsNetSum,
            ),
            invoiceGrossDeltaKurus: String(
              postImportSnap.kurusTotals.invoicesGrossSum -
                postUpgradePreImportSnap.kurusTotals.invoicesGrossSum,
            ),
            fourWayAligned: `${fourWay.alignedCount}/4`,
            boardPackCsvSha256: csvSha,
            boardPackXlsxSha256: xlsxSha,
          }),
        );
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "3) 1. Gün / Hiper-İzleme (Day-1 Hypercare Monitoring): İşçi, Şema 126/0126, Yedek, Disk, Outbox=0, OpsIncidents=0",
      async () => {
        // İşçi tek turunu tazele
        const workerRun = runSubprocessNode(
          [
            TSX_CLI,
            WORKER_SCRIPT,
            "--once",
            "--force-maintenance",
            `--lock-path=${workerLockPath}`,
            `--state-path=${workerStatePath}`,
          ],
          {
            DATABASE_URL: cutoverAppUrl,
            MAS_WORKER_STATE_PATH: workerStatePath,
            MAS_LOCAL_PASSWORDLESS: "0",
            MAS_LOCAL_WORKSTATION_AUTOLOGIN: "0",
          },
        );
        expect(workerRun.code, `worker day-1 stderr: ${workerRun.stderr}`).toBe(0);

        // outbox delivery_uncertain = 0 ve kritik ops_incidents = 0 doğrula
        const dbCheck = await ownerPool.query<{
          uncertain_cnt: number;
          open_crit_incidents: number;
        }>(`
          select
            (select count(*)::int from public.notification_outbox where status = 'delivery_uncertain') as uncertain_cnt,
            (select count(*)::int from public.ops_incidents where state in ('OPEN', 'UNKNOWN') or severity = 'P0') as open_crit_incidents
        `);
        expect(dbCheck.rows[0]).toEqual({
          uncertain_cnt: 0,
          open_crit_incidents: 0,
        });

        // telemetry-snapshot.ts'yi canlı :3294 ve izole :55494 üzerinde çalıştır
        const telRun = runSubprocessNode(
          [TSX_CLI, TELEMETRY_SCRIPT, "--json", telemetryJsonPath],
          {
            MIGRATION_DATABASE_URL: cutoverOwnerUrl,
            DATABASE_URL: cutoverAppUrl,
            MAS_APP_BASE_URL: `http://127.0.0.1:${F104_HTTP_PORT}`,
            MAS_BACKUP_DIR: backupDir,
            MAS_OFFDEVICE_BACKUP_DIR: "",
            MAS_LOCAL_SECONDARY_VAULT_DIR: "",
            MAS_WORKER_STATE_PATH: workerStatePath,
            MAS_ALERT_LOG: alertLogPath,
            MAS_DISK_CHECK_PATH: backupDir,
            APP_COMMIT_SHA: headCommitSha,
          },
        );
        expect(telRun.code, `telemetry stdout:\n${telRun.stdout}\nstderr:\n${telRun.stderr}`).toBe(0);
        expect(telRun.stdout).toContain("TELEMETRY: ALL CLEAR");
        expect(telRun.stdout).toContain("TELEMETRY DELIVERY: OK");

        const rawTelJson = readFileSync(telemetryJsonPath, "utf8");
        const telReport = JSON.parse(rawTelJson) as {
          kind: string;
          verdict: string;
          alertCount: number;
          signalCount: number;
          signals: Array<{ name: string; value: string; alert: boolean }>;
        };
        expect(telReport.verdict).toBe("ALL_CLEAR");
        expect(telReport.alertCount).toBe(0);

        const bySignal = new Map(telReport.signals.map((s) => [s.name, s]));
        expect(bySignal.get("schema_ledger")).toMatchObject({ value: "126/0126", alert: false });
        expect(bySignal.get("runtime_user")).toMatchObject({ value: "mas_radar_app", alert: false });
        expect(bySignal.get("outbox_delivery_uncertain")).toMatchObject({ value: "0", alert: false });
        expect(bySignal.get("reconciliation_mismatch")).toMatchObject({ value: "0", alert: false });
        expect(bySignal.get("jobs_stuck")).toMatchObject({ value: "0", alert: false });
        expect(bySignal.get("latest_import_age_days")).toMatchObject({ value: "0", alert: false });
        expect(bySignal.get("backup_age_hours")?.alert).toBe(false);
        expect(bySignal.get("worker_heartbeat_age_min")?.alert).toBe(false);
        expect(bySignal.get("disk_free_gb")?.alert).toBe(false);
        expect(bySignal.get("probe_liveness")?.value).toContain("HTTP 200");
        expect(bySignal.get("probe_dependency")?.value).toContain("HTTP 200");

        const gitleaksPolicy = loadRepoGitleaksPolicy(ROOT);
        const vault = new RedactionVault();
        vault.registerSecretOrRawIdentifier(ephemeralAppPw);
        expect(() => assertRedactedOutputClean(rawTelJson, vault, gitleaksPolicy)).not.toThrow();

        console.log(
          "[F10.4_STAGE3_DAY1_TELEMETRY]",
          JSON.stringify({
            verdict: telReport.verdict,
            signalCount: telReport.signalCount,
            alertCount: telReport.alertCount,
            diskFreeGb: bySignal.get("disk_free_gb")?.value,
            backupAgeHours: bySignal.get("backup_age_hours")?.value,
            workerHeartbeatAgeMin: bySignal.get("worker_heartbeat_age_min")?.value,
            schemaLedger: bySignal.get("schema_ledger")?.value,
            outboxDeliveryUncertain: bySignal.get("outbox_delivery_uncertain")?.value,
            openCriticalOpsIncidents: dbCheck.rows[0]?.open_crit_incidents,
          }),
        );
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "4) Hata Eşiğinde Otomatik Durdurma (503 + Stop) & Test Edilmiş Geri Dönüş (pg_restore + CAS %100 Parite)",
      async () => {
        // Geçiş sonrası kritik şema bozulması simüle et (0127 ileri sürüm)
        await ownerPool.query(
          `insert into public.schema_migrations (version, name, checksum, applied_by)
           values ('0127', '0127_f104_breach_probe.sql', repeat('b', 64), 'f104-threshold-probe')`,
        );

        interface FaultHealthBody {
          status: string;
          telemetryState: string;
          checks: { schemaParity: { aligned: boolean; actualLatestVersion: string } };
        }
        let health503Status = 0;
        let health503Body: FaultHealthBody | null = null;
        try {
          const res503 = await fetch(`http://127.0.0.1:${F104_HTTP_PORT}/health`, {
            cache: "no-store",
          });
          health503Status = res503.status;
          health503Body = (await res503.json()) as FaultHealthBody;
        } finally {
          await ownerPool.query(`delete from public.schema_migrations where version = '0127'`);
        }

        expect(health503Status).toBe(503);
        expect(health503Body?.status).toBe("degraded");
        expect(health503Body?.checks.schemaParity.aligned).toBe(false);
        expect(health503Body?.checks.schemaParity.actualLatestVersion).toBe("0127");

        // Hata eşiği tetiklendi -> sunucu güvenli durdurulur (0 dinleyici)
        await stopServerProcess(serverChild, fallbackServer, F104_HTTP_PORT);
        serverChild = null;
        fallbackServer = null;
        expect(await isHttpPortUp(F104_HTTP_PORT)).toBe(false);

        // Ön-geçiş pg_dump -Fc -> temiz mas_radar_f104_rollback_restore DB'ye pg_restore --no-owner --exit-on-error
        createDisposableLocalDb(ROLLBACK_DB);
        const restoreRes = restoreIntoDisposableLocalDb(ROLLBACK_DB, preDumpPath, {
          extraArgs: ["--exit-on-error"],
          strict: true,
        });
        expect(restoreRes.warned).toBe(false);

        rollbackPool = new Pool({ connectionString: F104_GATE.rollbackOwnerUrl!, max: 2 });
        const rollbackSnap = await captureCutoverSnapshot(rollbackPool);
        expect(rollbackSnap.migrationCount).toBe(125);
        expect(rollbackSnap.latestVersion).toBe("0125");
        expect(rollbackSnap).toEqual(preCutoverSnap);

        // CAS doküman kasası tar.gz arşivi geri yükleme + SHA-256 parite doğrulaması
        const { restoreAndVerifyDocumentVaultArchive } = await import(
          "../../scripts/ops/verify-restore-drill-fast"
        );
        const casVerify = restoreAndVerifyDocumentVaultArchive({
          archivePath: casArchivePath,
          manifestPath: casManifestPath,
          targetVaultDir: casRestoreDir,
          expectedDbAttachments: rollbackSnap.attachments,
        });
        expect(casVerify.filesRestored).toBe(2);
        expect(casVerify.allManifestHashesMatched).toBe(true);
        expect(casVerify.casReadBackVerifiedCount).toBe(2);
        expect(casVerify.dbAttachmentsPresentInVault).toBe(2);
        expect(casVerify.dbAttachmentsShaMatched).toBe(true);

        console.log(
          "[F10.4_STAGE4_ROLLBACK]",
          JSON.stringify({
            thresholdTriggerStatus: health503Status,
            serverStoppedPortFree: !(await isHttpPortUp(F104_HTTP_PORT)),
            rollbackSchemaCount: rollbackSnap.migrationCount,
            rollbackLatestVersion: rollbackSnap.latestVersion,
            rowAndUuidDeltaVsPreCutover: 0,
            bigIntKurusDeltaVsPreCutover: "0",
            casRestoredFiles: casVerify.filesRestored,
            casShaMatched: casVerify.dbAttachmentsShaMatched,
          }),
        );
      },
      180_000,
    );
  },
);
