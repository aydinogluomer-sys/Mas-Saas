/**
 * F10.1 · Yükseltme Provası, Backout Geri Dönüş & Sürüm Uyumsuzluğunda Güvenli Duruş (`Safe-Stop`) Süiti
 *
 * Kapsanan Zorunlu Kabul Kanıtları (`docs/production-readiness-plan.md` satır 203 `F10.1`, §2 ve §6):
 *  1) Temiz Ortam Kurulumu & Provenance (`/ready`, `/version`, `/health`):
 *     - `local-bootstrap.sql` + `scripts/db/migrate.ts` (`126 / 0126`, `fb9de45fa2fa198f...`), idempotent ikinci geçiş,
 *       `132/132` RLS tablo, `91/91` `security_invoker = true` görünüm, `0` `NOT VALID` kısıt ve
 *       `mas_radar_app` en az ayrıcalık (`rolcanlogin=true, rolsuper=false, rolbypassrls=false, rolinherit=false`).
 *     - `/ready` (`200`), `/version` (`200`, `expectedSchemaLedger="126/0126"`, `commitMatchesBuildId=true`, `0` secret),
 *       `/health` (`200`, `status="ok"`, `schemaParity.aligned=true`).
 *  2) Gerçek Veri Yapısındaki (`F1.4` Profili) Eski Kayıt Klonunun Yükseltilmesi (`0114 -> 0126`) + Backout Noktası:
 *     - `0001..0114` şeması üzerine `NULL` açılış bakiyeleri, `NULL` & bilinen ödeme tutarları (`BLANK != ZERO`),
 *       `2` mükerrer çek kümesi (`serial_no IS NULL`), açık/reddedilmiş `mapping_reviews`, geçmiş onay atlama kaydı,
 *       posted yönetim defteri fişleri, kilitli dönem (`cashflow_months`) ve CAS doküman kasası (`documents`/`attachments`)
 *       tohumlanır (sıfır gerçek PII).
 *     - `preUpgradeSnapshot` (`BigInt` kuruş toplamları + satır sayıları + UUID kümeleri) alınır, `pg_dump -Fc` + `.sha256`
 *       backout noktası üretilir, `scripts/db/migrate.ts` ile `0115..0126` uygulanır (`126 / 0126`).
 *     - `postUpgradeSnapshot` karşılaştırması: `0` satır kaybı, `0` UUID sapması, `0n` BigInt kuruş farkı, `NULL` korunumu,
 *       `132/132` RLS, `91/91` `security_invoker`, `mas_radar_app`, `MAS-HQ` backfill, `accounting_periods = locked` ve
 *       `F1.4` kontrol sinyallerinin korunduğu kanıtlanır.
 *  3) Önceki Çalışma Sürümüne Geri Dönüş (`Backout / pg_restore`) Provası:
 *     - Üçüncü temiz DB üzerine `pg_restore` ile `0114` backout yedeği geri yüklenir; `114 / 0114`, CAS dosyaları
 *       SHA-256 sağlaması ve `postBackoutSnapshot === preUpgradeSnapshot` (`0` kuruş/UUID/satır farkı) doğrulanır.
 *  4) Sürüm Uyumsuzluğunda Güvenli Duruş (`Safe-Stop`) Kanıtları:
 *     - Test 4A: `125/0125` vs `126/0126` veya `127/0127` ileri şema uyumsuzluğunda `assertSchemaParity()` hata fırlatır
 *       (`fail-closed`) ve `/health` **`503`** döner (0 ham DB/şifre sızıntısı).
 *     - Test 4B: `schema_migrations` içinde `checksum` değiştirildiğinde `scripts/db/migrate.ts` sessizce atlamaz,
 *       `checksum uyuşmuyor` hatasıyla (`exit 1`) fail-closed durur.
 *     - Test 4C: `buildId !== commit` durumunda `/version` `commitMatchesBuildId === false` tespitini döndürür.
 *
 * Güvenlik ve İzolasyon:
 *  - Canlı `127.0.0.1:5432 / mas_radar_dev` ve port `3000` ile `0` bağlantı; DB testleri yalnız harcanabilir
 *    izole PostgreSQL 16 hedefi (`MIGRATION_DATABASE_URL` / `DATABASE_URL`) verildiğinde çalışır.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL ||=
    "postgresql://unit_test_no_connect:x@127.0.0.1:5432/mas_radar_unit_dummy";
});

const mockProbePoolRef = vi.hoisted(() => ({
  current: null as Pick<Pool, "query"> | null,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getRawPool: vi.fn(() => mockProbePoolRef.current ?? actual.getRawPool()),
    getPool: vi.fn(() => mockProbePoolRef.current ?? actual.getPool()),
  };
});

import { GET as getHealth } from "@/app/health/route";
import { GET as getReady } from "@/app/ready/route";
import { GET as getVersion } from "@/app/version/route";
import { assertSchemaParity, checkSchemaParity, readExpectedSchemaManifest } from "@/lib/db/schema-parity";
import { storeFile, verifyStored } from "@/lib/documents/storage";
import { resetVersionGitHeadCacheForTests } from "@/lib/ops/version-provenance";
import { swapDatabase } from "../../scripts/db/app-url";
import { checksumContent, MIGRATIONS_DIR, validateFileSet } from "../../scripts/db/migration-lib";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  createDisposableLocalDb,
  dropDisposableLocalDb,
  dumpDatabaseToFileLocal,
  listDumpLocal,
  psqlLocalFile,
  resolveLocalOwnerUrl,
  restoreIntoDisposableLocalDb,
} from "../../scripts/db/pg-local-admin";
import { SOURCE_SCAN_TEST_TIMEOUT_MS, SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const ROOT = process.cwd();
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const MIGRATE_SCRIPT = path.join(ROOT, "scripts", "db", "migrate.ts");
const BOOTSTRAP_SQL = path.join(ROOT, "scripts", "db", "local-bootstrap.sql");

const EXPECTED_CANONICAL_DIGEST =
  "fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620";

const CLEAN_DB = "mas_radar_f101_clean_verify";
const LEGACY_DB = "mas_radar_f101_legacy_clone";
const BACKOUT_DB = "mas_radar_f101_backout_restore";

function resolveSafeClusterGate(): { ok: boolean; reason?: string } {
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const candidate = rawMig || rawDb;
  if (!candidate || candidate.includes("unit_test_no_connect")) {
    return { ok: false, reason: "İzole MIGRATION_DATABASE_URL / DATABASE_URL tanımlı değil" };
  }
  const dbName = databaseNameFromUrl(candidate);
  if (!isDisposableDatabaseName(dbName)) {
    return { ok: false, reason: `Hedef '${dbName ?? ""}' harcanabilir (disposable) değil` };
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.port === "5432" || parsed.port === "" || dbName === "mas_radar_dev") {
      return {
        ok: false,
        reason: "Canlı 127.0.0.1:5432 / mas_radar_dev kümesine bağlantı F10.1 kuralı gereği yasaktır",
      };
    }
  } catch {
    return { ok: false, reason: "Geçersiz bağlantı dizesi" };
  }
  return { ok: true };
}

const CLUSTER_GATE = resolveSafeClusterGate();
const describeIsolatedPg = CLUSTER_GATE.ok ? describe : describe.skip;

const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);
const BI_HUNDRED = BigInt(100);

function toKurusBigInt(val: string | number | null | undefined): bigint {
  if (val === null || val === undefined) return BI_ZERO;
  const trimmed = String(val).trim();
  if (!trimmed) return BI_ZERO;
  const neg = trimmed.startsWith("-");
  const clean = neg ? trimmed.slice(1) : trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const [wholeRaw, fracRaw = ""] = clean.split(".");
  const whole = BigInt(wholeRaw || "0");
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

function runMigrateCli(
  targetOwnerUrl: string,
  backupOutDir: string,
): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [TSX_CLI, MIGRATE_SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...resolvePgBinEnv(),
        DATABASE_URL: targetOwnerUrl,
        MIGRATION_DATABASE_URL: targetOwnerUrl,
        DATABASE_OWNER_URL: targetOwnerUrl,
        MAS_BACKUP_OUT_DIR: backupOutDir,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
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

interface UpgradeRehearsalSnapshot {
  migrationCount: number;
  latestVersion: string | null;
  rowCounts: Record<string, number>;
  uuidsByTable: Record<string, string[]>;
  uuidSetHashes: Record<string, string>;
  nullCounts: {
    cashAccountsOpeningNull: number;
    paymentsDefaultAmountNull: number;
    paymentInstancesAmountNull: number;
    checksSerialNoNull: number;
  };
  kurusTotals: {
    cashOpeningSum: bigint;
    bankTransactionsNetSum: bigint;
    bankTransactionsInflowSum: bigint;
    bankTransactionsOutflowAbsSum: bigint;
    invoicesGrossSum: bigint;
    invoicesAllocatedSum: bigint;
    invoicesActiveOpenSum: bigint;
    paymentInstancesKnownSum: bigint;
    paymentInstancesPaidSum: bigint;
    paymentInstancesActiveRemainingSum: bigint;
    checksAmountSum: bigint;
    checksSignedAmountSum: bigint;
    loansPrincipalSum: bigint;
    loansTotalPaymentSum: bigint;
    loanInstallmentsAmountSum: bigint;
    loanInstallmentsPrincipalSum: bigint;
    loanInstallmentsInterestSum: bigint;
    journalDebitTrySum: bigint;
    journalCreditTrySum: bigint;
    attachmentsTotalBytes: bigint;
  };
  f14Signals: {
    duplicateCheckPairs: number;
    approvalBypassCount: number;
    openMappingReviewsCount: number;
    rejectedMappingReviewsCount: number;
    lockedCashflowMonthsCount: number;
    postedJournalEntriesCount: number;
    openCriticalControlAlertsCount: number;
  };
  attachments: Array<{ storage_path: string; file_sha256: string; byte_size: number }>;
}

async function captureUpgradeSnapshot(pool: Pool): Promise<UpgradeRehearsalSnapshot> {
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
    "invoice_reversals",
    "payments",
    "payment_instances",
    "checks",
    "loans",
    "loan_installments",
    "cashflow_months",
    "source_workbooks",
    "source_sheets",
    "import_rows",
    "mapping_reviews",
    "management_journal_entries",
    "management_journal_lines",
    "control_alerts",
    "documents",
    "attachments",
    "document_links",
  ] as const;

  const rowCounts: Record<string, number> = {};
  const uuidsByTable: Record<string, string[]> = {};
  const uuidSetHashes: Record<string, string> = {};

  for (const tbl of idTables) {
    const res = await pool.query<{ id: string }>(`select id::text as id from public.${tbl} order by id asc`);
    const ids = res.rows.map((r) => r.id);
    rowCounts[tbl] = ids.length;
    uuidsByTable[tbl] = ids;
    uuidSetHashes[tbl] = sha256Hex(ids.join(","));
  }

  const baRes = await pool.query<{ id: string }>(
    `select cash_account_id::text as id from public.bank_accounts order by cash_account_id asc`,
  );
  const baIds = baRes.rows.map((r) => r.id);
  rowCounts.bank_accounts = baIds.length;
  uuidsByTable.bank_accounts = baIds;
  uuidSetHashes.bank_accounts = sha256Hex(baIds.join(","));

  const [caRows, btRows, invRows, payRows, piRows, chkRows, loanRows, liRows, jlRows, attRows] =
    await Promise.all([
      pool.query<{ opening_balance: string | null }>(`select opening_balance::text from public.cash_accounts`),
      pool.query<{ amount: string }>(`select amount::text from public.bank_transactions`),
      pool.query<{ status: string; gross_amount: string; allocated_amount: string }>(
        `select status, gross_amount::text, coalesce(allocated_amount, 0)::text as allocated_amount from public.invoices`,
      ),
      pool.query<{ default_amount: string | null }>(`select default_amount::text from public.payments`),
      pool.query<{ status: string; amount: string | null; paid_amount: string | null }>(
        `select status, amount::text, paid_amount::text from public.payment_instances`,
      ),
      pool.query<{ amount: string | null; signed_amount: string | null; serial_no: string | null }>(
        `select amount::text, signed_amount::text, serial_no from public.checks`,
      ),
      pool.query<{ principal: string | null; total_payment: string | null }>(
        `select principal::text, total_payment::text from public.loans`,
      ),
      pool.query<{ amount: string | null; principal_component: string | null; interest_component: string | null }>(
        `select amount::text, principal_component::text, interest_component::text from public.loan_installments`,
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
  let bankTransactionsInflowSum = BI_ZERO;
  let bankTransactionsOutflowAbsSum = BI_ZERO;
  for (const r of btRows.rows) {
    const k = toKurusBigInt(r.amount);
    bankTransactionsNetSum += k;
    if (k > BI_ZERO) bankTransactionsInflowSum += k;
    if (k < BI_ZERO) bankTransactionsOutflowAbsSum += -k;
  }

  let invoicesGrossSum = BI_ZERO;
  let invoicesAllocatedSum = BI_ZERO;
  let invoicesActiveOpenSum = BI_ZERO;
  for (const r of invRows.rows) {
    const g = toKurusBigInt(r.gross_amount);
    const a = toKurusBigInt(r.allocated_amount);
    invoicesGrossSum += g;
    invoicesAllocatedSum += a;
    if (r.status === "open" || r.status === "partial") {
      const rem = g - a;
      if (rem > BI_ZERO) invoicesActiveOpenSum += rem;
    }
  }

  let paymentsDefaultAmountNull = 0;
  for (const r of payRows.rows) {
    if (r.default_amount === null) paymentsDefaultAmountNull += 1;
  }

  let paymentInstancesAmountNull = 0;
  let paymentInstancesKnownSum = BI_ZERO;
  let paymentInstancesPaidSum = BI_ZERO;
  let paymentInstancesActiveRemainingSum = BI_ZERO;
  for (const r of piRows.rows) {
    if (r.amount === null) {
      paymentInstancesAmountNull += 1;
    } else {
      const amt = toKurusBigInt(r.amount);
      paymentInstancesKnownSum += amt;
      const paid = toKurusBigInt(r.paid_amount);
      if (r.status === "unpaid" || r.status === "partial" || r.status === "planned" || r.status === "late") {
        const rem = r.status === "partial" ? amt - paid : amt;
        if (rem > BI_ZERO) paymentInstancesActiveRemainingSum += rem;
      }
    }
    if (r.paid_amount !== null) paymentInstancesPaidSum += toKurusBigInt(r.paid_amount);
  }

  let checksAmountSum = BI_ZERO;
  let checksSignedAmountSum = BI_ZERO;
  let checksSerialNoNull = 0;
  for (const r of chkRows.rows) {
    if (r.serial_no === null) checksSerialNoNull += 1;
    checksAmountSum += toKurusBigInt(r.amount);
    checksSignedAmountSum += toKurusBigInt(r.signed_amount);
  }

  let loansPrincipalSum = BI_ZERO;
  let loansTotalPaymentSum = BI_ZERO;
  for (const r of loanRows.rows) {
    loansPrincipalSum += toKurusBigInt(r.principal);
    loansTotalPaymentSum += toKurusBigInt(r.total_payment);
  }

  let loanInstallmentsAmountSum = BI_ZERO;
  let loanInstallmentsPrincipalSum = BI_ZERO;
  let loanInstallmentsInterestSum = BI_ZERO;
  for (const r of liRows.rows) {
    loanInstallmentsAmountSum += toKurusBigInt(r.amount);
    loanInstallmentsPrincipalSum += toKurusBigInt(r.principal_component);
    loanInstallmentsInterestSum += toKurusBigInt(r.interest_component);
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

  const sigRes = await pool.query<{
    dup_pairs: number;
    bypass_cnt: number;
    mr_open: number;
    mr_rejected: number;
    cm_locked: number;
    je_posted: number;
    ca_open_crit: number;
  }>(`
    select
      (
        select count(*)::int
        from public.checks c1
        join public.checks c2
          on c2.direction = c1.direction
         and c2.currency = c1.currency
         and c2.amount = c1.amount
         and c2.maturity_date >= c1.maturity_date - 3
         and c2.maturity_date <= c1.maturity_date + 3
         and c1.id > c2.id
        where c1.archived_at is null
          and c2.archived_at is null
          and c1.status not in ('cancelled', 'returned')
          and c2.status not in ('cancelled', 'returned')
          and coalesce(c1.payee_party_id::text, lower(btrim(coalesce(c1.counterparty_label, ''))))
              = coalesce(c2.payee_party_id::text, lower(btrim(coalesce(c2.counterparty_label, ''))))
          and (
            nullif(btrim(coalesce(c1.serial_no, '')), '') is null
            or nullif(btrim(coalesce(c2.serial_no, '')), '') is null
            or lower(btrim(c1.serial_no)) = lower(btrim(c2.serial_no))
          )
      ) as dup_pairs,
      (select count(*)::int from public.control_approval_bypass) as bypass_cnt,
      (select count(*)::int from public.mapping_reviews where status = 'open') as mr_open,
      (select count(*)::int from public.mapping_reviews where status = 'rejected') as mr_rejected,
      (select count(*)::int from public.cashflow_months where status = 'locked') as cm_locked,
      (select count(*)::int from public.management_journal_entries where status = 'posted') as je_posted,
      (select count(*)::int from public.control_alerts where status = 'open' and severity = 'critical') as ca_open_crit
  `);

  return {
    migrationCount: migRes.rows[0]!.cnt,
    latestVersion: migRes.rows[0]!.latest,
    rowCounts,
    uuidsByTable,
    uuidSetHashes,
    nullCounts: {
      cashAccountsOpeningNull,
      paymentsDefaultAmountNull,
      paymentInstancesAmountNull,
      checksSerialNoNull,
    },
    kurusTotals: {
      cashOpeningSum: cashOpeningSum,
      bankTransactionsNetSum,
      bankTransactionsInflowSum,
      bankTransactionsOutflowAbsSum,
      invoicesGrossSum,
      invoicesAllocatedSum,
      invoicesActiveOpenSum,
      paymentInstancesKnownSum,
      paymentInstancesPaidSum,
      paymentInstancesActiveRemainingSum,
      checksAmountSum,
      checksSignedAmountSum,
      loansPrincipalSum,
      loansTotalPaymentSum,
      loanInstallmentsAmountSum,
      loanInstallmentsPrincipalSum,
      loanInstallmentsInterestSum,
      journalDebitTrySum,
      journalCreditTrySum,
      attachmentsTotalBytes,
    },
    f14Signals: {
      duplicateCheckPairs: sigRes.rows[0]!.dup_pairs,
      approvalBypassCount: sigRes.rows[0]!.bypass_cnt,
      openMappingReviewsCount: sigRes.rows[0]!.mr_open,
      rejectedMappingReviewsCount: sigRes.rows[0]!.mr_rejected,
      lockedCashflowMonthsCount: sigRes.rows[0]!.cm_locked,
      postedJournalEntriesCount: sigRes.rows[0]!.je_posted,
      openCriticalControlAlertsCount: sigRes.rows[0]!.ca_open_crit,
    },
    attachments,
  };
}

async function seed0114WithF14Profile(pool: Pool, casVaultDir: string): Promise<void> {
  const files0114 = validateFileSet(MIGRATIONS_DIR).files.filter((f) => f.version <= "0114");
  expect(files0114).toHaveLength(114);

  const client = await pool.connect();
  try {
    const preLedger: typeof files0114 = [];
    for (const f of files0114) {
      await client.query("BEGIN");
      await client.query(f.content);
      if (f.version < "0020") {
        preLedger.push(f);
      } else {
        if (f.version === "0020") {
          for (const earlier of preLedger) {
            await client.query(
              `insert into public.schema_migrations (version, name, checksum, applied_by)
               values ($1, $2, $3, 'f101-0114-seed')`,
              [earlier.version, earlier.name, checksumContent(earlier.content)],
            );
          }
        }
        await client.query(
          `insert into public.schema_migrations (version, name, checksum, applied_by)
           values ($1, $2, $3, 'f101-0114-seed')`,
          [f.version, f.name, checksumContent(f.content)],
        );
      }
      await client.query("COMMIT");
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  const cfoId = (
    await pool.query<{ id: string }>(
      `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
       values ('f101_legacy_cfo', 'Sentetik Finans Yöneticisi', '$argon2id$v=19$m=19456,t=2,p=1$f101salt$f101hash', 'finance_manager', true, false)
       returning id::text`,
    )
  ).rows[0]!.id;
  await pool.query(
    `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
     values ('f101_legacy_op', 'Sentetik Finans Operatörü', '$argon2id$v=19$m=19456,t=2,p=1$f101salt2$f101hash2', 'finance_operator', true, false)`,
  );

  const pCust1 = (
    await pool.query<{ id: string }>(
      `insert into public.parties (name, normalized_name, party_type)
       values ('Sentetik Müşteri A A.Ş.', 'sentetik musteri a as', 'customer') returning id::text`,
    )
  ).rows[0]!.id;
  const pSupp1 = (
    await pool.query<{ id: string }>(
      `insert into public.parties (name, normalized_name, party_type)
       values ('Sentetik Tedarikçi X Ltd.', 'sentetik tedarikci x ltd', 'vendor') returning id::text`,
    )
  ).rows[0]!.id;
  const pBank = (
    await pool.query<{ id: string }>(
      `insert into public.parties (name, normalized_name, party_type)
       values ('Sentetik Banka A.Ş.', 'sentetik banka as', 'bank') returning id::text`,
    )
  ).rows[0]!.id;

  await pool.query(
    `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status, verified_at, verified_by)
     values ($1, 'TR330006100519786457841326', 'TRY', true, true, 'approved', now(), $2)`,
    [pSupp1, cfoId],
  );

  // Cash accounts: 2 known + 2 NULL opening (BLANK != ZERO)
  const caMain = (
    await pool.query<{ id: string }>(
      `insert into public.cash_accounts (name, provider_party_id, account_type, currency, opening_balance, opening_balance_date, is_active)
       values ('Sentetik Ana Banka TRY', $1, 'bank_account', 'TRY', 250000.00, '2026-10-01', true) returning id::text`,
      [pBank],
    )
  ).rows[0]!.id;
  await pool.query(
    `insert into public.bank_accounts (cash_account_id, bank_name, iban)
     values ($1, 'Sentetik Banka', 'TR120006400000112345678901')`,
    [caMain],
  );
  await pool.query(
    `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active)
     values ('Sentetik Merkez Kasa TRY', 'cash', 'TRY', 18450.75, '2026-10-01', true)`,
  );
  await pool.query(
    `insert into public.cash_accounts (name, provider_party_id, account_type, currency, opening_balance, opening_balance_date, is_active)
     values
       ('Sentetik Açılışı Boş TRY Hesap', $1, 'bank_account', 'TRY', null, '2026-11-12', true),
       ('Sentetik Açılışı Boş USD Hesap', $1, 'bank_account', 'USD', null, '2026-11-12', true)`,
    [pBank],
  );

  // Bank transactions
  const btIn = (
    await pool.query<{ id: string }>(
      `insert into public.bank_transactions (bank_account_id, txn_date, value_date, amount, currency, description, reference_no, dedupe_hash, status)
       values ($1, '2026-11-05', '2026-11-05', 88500.00, 'TRY', 'Sentetik Tahsilat', 'F101-BT-1', 'f101-bt-hash-1', 'unmatched')
       returning id::text`,
      [caMain],
    )
  ).rows[0]!.id;
  await pool.query(
    `insert into public.bank_transactions (bank_account_id, txn_date, value_date, amount, currency, description, reference_no, dedupe_hash, status)
     values
       ($1, '2026-11-06', '2026-11-06', -34200.50, 'TRY', 'Sentetik Tedarik Ödeme', 'F101-BT-2', 'f101-bt-hash-2', 'unmatched'),
       ($1, '2026-11-06', '2026-11-06', -125.25, 'TRY', 'Sentetik EFT Masrafı', 'F101-BT-3', 'f101-bt-hash-3', 'unmatched')`,
    [caMain],
  );

  // Invoices (open, partial+allocation, draft, cancelled+reversal)
  await pool.query(
    `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
     values ('sales', 'F101-SLS-001', $1, '2026-11-02', '2026-11-25', 'TRY', 100000.00, 18000.00, 118000.00, 'open')`,
    [pCust1],
  );
  const invPartial = (
    await pool.query<{ id: string }>(
      `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
       values ('sales', 'F101-SLS-002', $1, '2026-11-03', '2026-11-20', 'TRY', 50000.00, 10000.00, 60000.00, 'draft')
       returning id::text`,
      [pCust1],
    )
  ).rows[0]!.id;
  await pool.query(`update public.invoices set status = 'open' where id = $1`, [invPartial]);
  await pool.query(
    `insert into public.invoice_allocations (invoice_id, source_table, source_id, allocated_amount, allocated_on, created_by)
     values ($1, 'bank_transactions', $2, 25000.00, '2026-11-05', $3)`,
    [invPartial, btIn, cfoId],
  );
  await pool.query(`update public.invoices set status = 'partial' where id = $1 and status <> 'partial'`, [
    invPartial,
  ]);

  await pool.query(
    `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
     values
       ('purchase', 'F101-PUR-001', $1, '2026-11-04', '2026-11-28', 'TRY', 40000.00, 7200.00, 47200.00, 'open'),
       ('purchase', 'F101-PUR-DRAFT', $1, '2026-11-07', '2026-11-29', 'TRY', 12500.00, 2500.00, 15000.00, 'draft')`,
    [pSupp1],
  );

  const invCancel = (
    await pool.query<{ id: string }>(
      `insert into public.invoices (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
       values ('sales', 'F101-SLS-CAN', $1, '2026-10-15', '2026-10-30', 'TRY', 82500.00, 16500.00, 99000.00, 'draft')
       returning id::text`,
      [pCust1],
    )
  ).rows[0]!.id;
  await pool.query(`update public.invoices set status = 'open' where id = $1`, [invCancel]);
  await pool.query(
    `insert into public.invoice_reversals (invoice_id, reversal_type, reason, reversed_amount, snapshot, created_by)
     values ($1, 'cancellation', 'Sentetik iptal testi', 99000.00, '{"f101":true}'::jsonb, $2)`,
    [invCancel, cfoId],
  );
  await pool.query(
    `update public.invoices set status = 'cancelled', cancelled_at = '2026-10-16T10:00:00Z', cancel_reason = 'Sentetik iptal testi' where id = $1`,
    [invCancel],
  );

  // Payments & payment_instances: fixed, partial, NULL (BLANK != ZERO), and past approval bypass (>= 100k paid with no approval)
  const payFixed = (
    await pool.query<{ id: string }>(
      `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status, provider_party_id)
       values ('Sentetik Kira Gideri', 'monthly', 10, 42000.00, 'TRY', 'known', 'outflow', 'critical', 'active', $1) returning id::text`,
      [pSupp1],
    )
  ).rows[0]!.id;
  const payNull = (
    await pool.query<{ id: string }>(
      `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status)
       values ('Sentetik Tutar Bekleyen Fatura', 'monthly', 22, null, 'TRY', 'unknown', 'outflow', 'high', 'active') returning id::text`,
    )
  ).rows[0]!.id;
  const payBypass = (
    await pool.query<{ id: string }>(
      `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, amount_confidence, direction, priority, status, provider_party_id)
       values ('Sentetik Geçmiş Onay Atlayan Ödeme', 'one_off', null, 120000.00, 'TRY', 'known', 'outflow', 'critical', 'active', $1) returning id::text`,
      [pSupp1],
    )
  ).rows[0]!.id;

  await pool.query(
    `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, paid_amount, paid_at)
     values
       ($1, '2026-10-01', '2026-10-10', 42000.00, 'TRY', 'paid', 42000.00, '2026-10-10T10:00:00Z'),
       ($1, '2026-11-01', '2026-11-18', 50000.00, 'TRY', 'partial', 20000.00, '2026-11-10T09:30:00Z'),
       ($1, '2026-12-01', '2026-12-10', 31500.50, 'TRY', 'planned', null, null)`,
    [payFixed],
  );
  await pool.query(
    `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, amount_status, status)
     values ($1, '2026-11-01', '2026-11-22', null, 'TRY', 'missing', 'unpaid')`,
    [payNull],
  );
  const piBypassId = (
    await pool.query<{ id: string }>(
      `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, status, paid_amount, paid_at)
       values ($1, '2026-06-01', '2026-06-09', 120000.00, 'TRY', 'paid', 120000.00, '2026-07-17T13:14:33Z')
       returning id::text`,
      [payBypass],
    )
  ).rows[0]!.id;

  await pool.query(
    `insert into public.control_alerts (check_code, severity, subject_table, subject_id, subject_label, title, detail, rule_codes, amount, currency, status, occurrence_count)
     values ('approval_bypass', 'critical', 'payment_instances', $1, 'Sentetik Geçmiş Onay Atlayan Ödeme', 'Onay eşiği üstü geçmiş ödeme', 'F1.4 tarihsel onay atlama kaydı', array['THRESHOLD_100K'], 120000.00, 'TRY', 'open', 10)`,
    [piBypassId],
  );

  // Checks: 2 duplicate check clusters with serial_no IS NULL (3 rows -> 3 pairs, 2 rows -> 1 pair = 4 pairs)
  await pool.query(
    `insert into public.checks (instrument_type, maturity_date, serial_no, payee_party_id, counterparty_label, amount, signed_amount, currency, direction, status)
     values
       ('check', '2026-08-31', null, $1, 'Sentetik Tedarikçi X Ltd.', 100000.00, -100000.00, 'TRY', 'outflow', 'planned'),
       ('check', '2026-08-31', null, $1, 'Sentetik Tedarikçi X Ltd.', 100000.00, -100000.00, 'TRY', 'outflow', 'planned'),
       ('check', '2026-08-31', null, $1, 'Sentetik Tedarikçi X Ltd.', 100000.00, -100000.00, 'TRY', 'outflow', 'planned'),
       ('check', '2026-07-31', null, null, 'Sentetik Çek Lehtarı B', 45000.00, -45000.00, 'TRY', 'outflow', 'cleared'),
       ('check', '2026-07-31', null, null, 'Sentetik Çek Lehtarı B', 45000.00, -45000.00, 'TRY', 'outflow', 'planned')`,
    [pSupp1],
  );
  await pool.query(
    `insert into public.checks (instrument_type, maturity_date, serial_no, payer_party_id, counterparty_label, amount, signed_amount, currency, direction, status)
     values ('check', '2026-11-27', 'F101-CHK-IN-1', $1, 'Sentetik Müşteri A A.Ş.', 64000.00, 64000.00, 'TRY', 'inflow', 'in_portfolio')`,
    [pCust1],
  );

  // Loans & installments
  const loanId = (
    await pool.query<{ id: string }>(
      `insert into public.loans (name, lender_party_id, currency, principal, term_months, installment_count, first_payment_date, installment_amount, total_payment, total_finance_cost, status)
       values ('Sentetik İşletme Kredisi', $1, 'TRY', 360000.00, 12, 3, '2026-10-15', 33000.00, 396000.00, 36000.00, 'active') returning id::text`,
      [pBank],
    )
  ).rows[0]!.id;
  await pool.query(
    `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, status, paid_amount, paid_at)
     values
       ($1, 1, '2026-10-15', 33000.00, 30000.00, 3000.00, 'paid', 33000.00, '2026-10-15T09:00:00Z'),
       ($1, 2, '2026-11-15', 33000.00, 30000.00, 3000.00, 'planned', null, null),
       ($1, 3, '2026-12-15', 33000.00, 30000.00, 3000.00, 'planned', null, null)`,
    [loanId],
  );

  // Workbooks, import_rows & open/rejected mapping_reviews
  const wbId = (
    await pool.query<{ id: string }>(
      `insert into public.source_workbooks (original_filename, file_sha256, imported_by, imported_at, status)
       values ('sentetik-f14-workbook.xlsx', $1, $2, '2026-07-17T13:14:28Z', 'mapped') returning id::text`,
      [sha256Hex("sentetik-f14-wb"), cfoId],
    )
  ).rows[0]!.id;
  const shId = (
    await pool.query<{ id: string }>(
      `insert into public.source_sheets (workbook_id, sheet_name, sheet_index, row_count, column_count, detected_type, parse_confidence)
       values ($1, '01_ODEMELER', 0, 10, 12, 'payment_day_matrix', 'high') returning id::text`,
      [wbId],
    )
  ).rows[0]!.id;
  const ir1 = (
    await pool.query<{ id: string }>(
      `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json, mapping_status)
       values ($1, $2, 1, '{"name":"Sentetik Satır 1"}'::jsonb, 'needs_review') returning id::text`,
      [wbId, shId],
    )
  ).rows[0]!.id;
  const ir2 = (
    await pool.query<{ id: string }>(
      `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json, mapping_status)
       values ($1, $2, 2, '{"name":"Sentetik Satır 2"}'::jsonb, 'needs_review') returning id::text`,
      [wbId, shId],
    )
  ).rows[0]!.id;

  await pool.query(
    `insert into public.mapping_reviews (workbook_id, sheet_id, import_row_id, issue_type, severity, message, status)
     values
       ($1, $2, $3, 'unlabeled_side_tracker', 'medium', 'Sentetik açık inceleme #1', 'open'),
       ($1, $2, $4, 'orphan_amount', 'high', 'Sentetik açık inceleme #2', 'open'),
       ($1, $2, $4, 'amount_alignment', 'high', 'Sentetik reddedilmiş inceleme #3', 'rejected')`,
    [wbId, shId, ir1, ir2],
  );

  // Cashflow months: 1 locked + 1 draft
  await pool.query(
    `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status, locked_at, locked_by)
     values
       ('2026-09-01', 200000.00, 150000.00, 100000.00, 50000.00, 250000.00, 'locked', '2026-10-05T15:00:00Z', $1),
       ('2026-11-01', 268450.75, 88500.00, 34325.75, 54174.25, 322625.00, 'draft', null, null)`,
    [cfoId],
  );

  // Posted management journal entries
  const acc102 = (await pool.query<{ id: string }>(`select id::text from public.management_accounts where code='102' limit 1`)).rows[0]!.id;
  const acc500 = (await pool.query<{ id: string }>(`select id::text from public.management_accounts where code='500' limit 1`)).rows[0]!.id;
  const acc120 = (await pool.query<{ id: string }>(`select id::text from public.management_accounts where code='120' limit 1`)).rows[0]!.id;
  const acc600 = (await pool.query<{ id: string }>(`select id::text from public.management_accounts where code='600' limit 1`)).rows[0]!.id;

  const jeTx = await pool.connect();
  try {
    await jeTx.query("BEGIN");
    const je1 = (
      await jeTx.query<{ id: string }>(
        `insert into public.management_journal_entries (entry_date, source_type, idempotency_key, description, status, approved_by, approved_at, created_by)
         values ('2026-10-01', 'manual_adjustment', 'f101-je-opening-0114', '0114 açılış yevmiyesi', 'posted', $1, '2026-10-01T10:00:00Z', $1)
         returning id::text`,
        [cfoId],
      )
    ).rows[0]!.id;
    await jeTx.query(
      `insert into public.management_journal_lines (entry_id, line_no, account_id, native_currency, debit_native, credit_native, fx_rate, debit_try, credit_try)
       values
         ($1, 1, $2, 'TRY', 268450.75, 0, 1, 268450.75, 0),
         ($1, 2, $3, 'TRY', 0, 268450.75, 1, 0, 268450.75)`,
      [je1, acc102, acc500],
    );

    const je2 = (
      await jeTx.query<{ id: string }>(
        `insert into public.management_journal_entries (entry_date, source_type, idempotency_key, description, status, approved_by, approved_at, created_by)
         values ('2026-11-02', 'invoice', 'f101-je-sales-0114', '0114 satış faturası fişi', 'posted', $1, '2026-11-02T10:00:00Z', $1)
         returning id::text`,
        [cfoId],
      )
    ).rows[0]!.id;
    await jeTx.query(
      `insert into public.management_journal_lines (entry_id, line_no, account_id, party_id, native_currency, debit_native, credit_native, fx_rate, debit_try, credit_try)
       values
         ($1, 1, $2, $4, 'TRY', 118000.00, 0, 1, 118000.00, 0),
         ($1, 2, $3, $4, 'TRY', 0, 118000.00, 1, 0, 118000.00)`,
      [je2, acc120, acc600, pCust1],
    );
    await jeTx.query("COMMIT");
  } catch (err) {
    await jeTx.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    jeTx.release();
  }

  // CAS files paired with documents & attachments
  mkdirSync(casVaultDir, { recursive: true });
  process.env.MAS_DOCUMENT_STORAGE_DIR = casVaultDir;
  const pdfFile = storeFile(Buffer.from("%PDF-1.7\nMAS F10.1 SENTETIK BANKA DEKONTU 250000.00 TRY\n%%EOF\n", "utf8"), "pdf");
  const csvFile = storeFile(Buffer.from("tarih,aciklama,tutar\n2026-11-05,Sentetik Tahsilat,88500.00\n", "utf8"), "csv");

  const doc1 = (
    await pool.query<{ id: string }>(
      `insert into public.documents (title, doc_type, original_filename, created_by)
       values ('Sentetik Banka Açılış Dekontu', 'bank_statement', 'sentetik-acilis.pdf', $1) returning id::text`,
      [cfoId],
    )
  ).rows[0]!.id;
  await pool.query(
    `insert into public.attachments (document_id, version_no, original_filename, storage_path, file_sha256, byte_size, mime_type, uploaded_by)
     values ($1, 1, 'sentetik-acilis.pdf', $2, $3, $4, 'application/pdf', $5)`,
    [doc1, pdfFile.storagePath, pdfFile.sha256, pdfFile.byteSize, cfoId],
  );
  await pool.query(
    `insert into public.document_links (document_id, entity_table, entity_id, link_kind, created_by)
     values ($1, 'bank_transactions', $2, 'proof_of_payment', $3)`,
    [doc1, btIn, cfoId],
  );

  const doc2 = (
    await pool.query<{ id: string }>(
      `insert into public.documents (title, doc_type, original_filename, created_by)
       values ('Sentetik Ekstre CSV', 'bank_statement', 'sentetik-ekstre.csv', $1) returning id::text`,
      [cfoId],
    )
  ).rows[0]!.id;
  await pool.query(
    `insert into public.attachments (document_id, version_no, original_filename, storage_path, file_sha256, byte_size, mime_type, uploaded_by)
     values ($1, 1, 'sentetik-ekstre.csv', $2, $3, $4, 'text/csv', $5)`,
    [doc2, csvFile.storagePath, csvFile.sha256, csvFile.byteSize, cfoId],
  );
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  mockProbePoolRef.current = null;
  delete process.env.MAS_WORKER_STATE_PATH;
  delete process.env.MAS_NEXT_DIST_DIR;
  delete process.env.MAS_PROJECT_ROOT;
  delete process.env.APP_COMMIT_SHA;
  delete process.env.APP_BUILD_TIME;
  delete process.env.APP_EXPECTED_MIGRATION_COUNT;
  delete process.env.APP_EXPECTED_LATEST_MIGRATION;
  delete process.env.MAS_DOCUMENT_STORAGE_DIR;
  resetVersionGitHeadCacheForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — DB-siz Sürüm Provenance, Şema Paritesi & Safe-Stop Kontrolleri (Her Zaman Çalışır)
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describe("F10.1 · Sürüm Provenance, Manifest Paritesi & Safe-Stop Sözleşme Kontrolleri", () => {
  it("126/0126 migration dosya kümesi F9.4 kanonik manifesti ve checksum_digest ile birebir örtüşür", () => {
    const validation = validateFileSet(MIGRATIONS_DIR);
    expect(validation.ok).toBe(true);
    expect(validation.files).toHaveLength(126);
    expect(validation.files[0]?.version).toBe("0001");
    expect(validation.files[125]?.version).toBe("0126");

    const digestParts = validation.files.map((f) => `${f.version}:${checksumContent(f.content)}`);
    const ledgerDigest = sha256Hex(digestParts.join(","));
    expect(ledgerDigest).toBe(EXPECTED_CANONICAL_DIGEST);

    const manifest = readExpectedSchemaManifest();
    expect(manifest.expectedCount).toBe(126);
    expect(manifest.expectedLatestVersion).toBe("0126");
  });

  it("Test 4A & 4C (Birim): assertSchemaParity + /health 503 (şema uyumsuzluğu/DB kapalı, 0 sızıntı) ve /version stale buildId tespiti", async () => {
    const fakeRoot = makeTempDir("mas-f101-unit-");
    const customDist = ".next-f101-unit";
    const commitSha = "74b90a7dbcdc82a94fb407799f5891bf98a875b5";
    const staleBuildSha = "ae9414871aadf4ef56d185388ebfad13e84591c3";
    mkdirSync(path.join(fakeRoot, customDist), { recursive: true });
    writeFileSync(path.join(fakeRoot, customDist, "BUILD_ID"), `${commitSha}\n`, "utf8");

    process.env.MAS_PROJECT_ROOT = fakeRoot;
    process.env.MAS_NEXT_DIST_DIR = customDist;
    process.env.APP_COMMIT_SHA = commitSha;
    process.env.APP_BUILD_TIME = "2026-12-14T00:00:00.000Z";
    resetVersionGitHeadCacheForTests();

    // /ready (200)
    const readyRes = await getReady(new Request("http://127.0.0.1:3291/ready"));
    expect(readyRes.status).toBe(200);
    expect((await readyRes.json()).status).toBe("ready");

    // /version aligned vs stale buildId (Test 4C)
    const vAligned = await (await getVersion()).json();
    expect(vAligned.commit).toBe(commitSha);
    expect(vAligned.buildId).toBe(commitSha);
    expect(vAligned.commitMatchesBuildId).toBe(true);
    expect(vAligned.provenance).toBe("BUILD_EMBEDDED");
    expect(vAligned.expectedSchemaLedger).toBe("126/0126");

    writeFileSync(path.join(fakeRoot, customDist, "BUILD_ID"), `${staleBuildSha}\n`, "utf8");
    const vStale = await (await getVersion()).json();
    expect(vStale.commit).toBe(commitSha);
    expect(vStale.buildId).toBe(staleBuildSha);
    expect(vStale.commitMatchesBuildId).toBe(false);

    // Test 4A-i: old app (125/0125 fallback when supabase/migrations is absent in cwd/parents) vs 126/0126 DB -> fail-closed + 503
    const emptyUnitAppRoot = makeTempDir("mas-f101-empty-unit-");
    process.env.MAS_PROJECT_ROOT = emptyUnitAppRoot;
    process.env.APP_EXPECTED_MIGRATION_COUNT = "125";
    process.env.APP_EXPECTED_LATEST_MIGRATION = "0125";
    const db126Pool = {
      query: (async (sql: string) => {
        if (sql.includes("from pg_roles")) {
          return {
            rows: [{ current_user: "mas_radar_app", session_user: "mas_radar_app", rolsuper: false, rolbypassrls: false, rolinherit: false }],
            rowCount: 1,
          };
        }
        return {
          rows: [{ migration_count: 126, latest_version: "0126", checksum_digest: EXPECTED_CANONICAL_DIGEST, last_applied_at: "2026-12-14T00:00:00Z" }],
          rowCount: 1,
        };
      }) as Pool["query"],
    };
    mockProbePoolRef.current = db126Pool;
    const prevUnitCwd = process.cwd();
    process.chdir(emptyUnitAppRoot);
    try {
      await expect(assertSchemaParity(db126Pool)).rejects.toThrow(/beklenen: 125\/0125, veritabanı: 126\/0126/);
      const resOldApp = await getHealth();
      expect(resOldApp.status).toBe(503);
      const jsonOldApp = await resOldApp.json();
      expect(jsonOldApp.status).toBe("degraded");
      expect(jsonOldApp.checks.schemaParity.aligned).toBe(false);
    } finally {
      process.chdir(prevUnitCwd);
    }

    // Test 4A-ii: 126/0126 app vs lagging 125/0125 DB -> fail-closed + 503
    delete process.env.MAS_PROJECT_ROOT;
    delete process.env.APP_EXPECTED_MIGRATION_COUNT;
    delete process.env.APP_EXPECTED_LATEST_MIGRATION;
    const db125Pool = {
      query: (async (sql: string) => {
        if (sql.includes("from pg_roles")) {
          return {
            rows: [{ current_user: "mas_radar_app", session_user: "mas_radar_app", rolsuper: false, rolbypassrls: false, rolinherit: false }],
            rowCount: 1,
          };
        }
        return {
          rows: [{ migration_count: 125, latest_version: "0125", checksum_digest: "e72837330855c2a463ae6b1079c7bafdcf3c90e6bcaeb0dd23ba3b7b76723e1b", last_applied_at: "2026-12-14T00:00:00Z" }],
          rowCount: 1,
        };
      }) as Pool["query"],
    };
    mockProbePoolRef.current = db125Pool;
    await expect(assertSchemaParity(db125Pool)).rejects.toThrow(/beklenen: 126\/0126, veritabanı: 125\/0125/);
    const resLaggingDb = await getHealth();
    expect(resLaggingDb.status).toBe(503);

    // Test 4A-iii: DB down -> 503 & 0 secret leakage on raw driver error
    const dummySecret = ["DummyProbe", "NotASecret_F101!"].join("");
    mockProbePoolRef.current = {
      query: (async () => {
        throw new Error(`connect ECONNREFUSED 127.0.0.1:55491 password=${dummySecret}`);
      }) as Pool["query"],
    };
    const resDown = await getHealth();
    expect(resDown.status).toBe(503);
    const bodyDownStr = JSON.stringify(await resDown.json());
    expect(bodyDownStr).not.toContain(dummySecret);
    expect(bodyDownStr).not.toContain("ECONNREFUSED");
    expect(bodyDownStr).not.toContain("55491");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PG16 Canlı Yükseltme (0114 -> 0126), Backout (pg_restore) & Safe-Stop Provası
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describeIsolatedPg(
  "F10.1 · İzole PG16 Temiz Kurulum, Gerçek Şekilli 0114->0126 Yükseltme, Backout & Safe-Stop",
  () => {
    let workDir = "";
    let casVaultDir = "";
    let backupOutDir = "";
    let dumpPath = "";
    let adminPool: Pool | null = null;
    let cleanOwnerPool: Pool | null = null;
    let cleanAppPool: Pool | null = null;
    let legacyOwnerPool: Pool | null = null;
    let backoutOwnerPool: Pool | null = null;
    let ephemeralAppPw = "";

    beforeAll(async () => {
      workDir = mkdtempSync(path.join(os.tmpdir(), "mas-f101-pg-"));
      casVaultDir = path.join(workDir, "cas-vault-f101");
      backupOutDir = path.join(workDir, "migrate-backups");
      dumpPath = path.join(workDir, "pre-upgrade-0114.dump");
      ephemeralAppPw = `F101App_${randomBytes(12).toString("hex")}`;

      adminPool = new Pool({ connectionString: resolveLocalOwnerUrl("postgres"), max: 2 });
      const portRes = await adminPool.query<{ port: number }>(`select inet_server_port()::int as port`);
      expect(portRes.rows[0]?.port).not.toBe(5432);

      dropDisposableLocalDb(CLEAN_DB);
      dropDisposableLocalDb(LEGACY_DB);
      dropDisposableLocalDb(BACKOUT_DB);
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (cleanAppPool) await cleanAppPool.end().catch(() => undefined);
      if (cleanOwnerPool) await cleanOwnerPool.end().catch(() => undefined);
      if (legacyOwnerPool) await legacyOwnerPool.end().catch(() => undefined);
      if (backoutOwnerPool) await backoutOwnerPool.end().catch(() => undefined);

      dropDisposableLocalDb(CLEAN_DB);
      dropDisposableLocalDb(LEGACY_DB);
      dropDisposableLocalDb(BACKOUT_DB);

      if (adminPool) {
        const rem = await adminPool.query<{ cnt: number }>(
          `select count(*)::int as cnt from pg_database where datname in ($1, $2, $3)`,
          [CLEAN_DB, LEGACY_DB, BACKOUT_DB],
        );
        expect(rem.rows[0]?.cnt).toBe(0);
        await adminPool.end().catch(() => undefined);
      }

      if (workDir && existsSync(workDir)) {
        rmSync(workDir, { recursive: true, force: true });
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it(
      "1) Temiz Kurulum (clean_install): 126/0126 kurulum, idempotency, RLS/view/rol paritesi ve canlı PG16 /ready · /version · /health",
      async () => {
        createDisposableLocalDb(CLEAN_DB);
        psqlLocalFile(CLEAN_DB, BOOTSTRAP_SQL);

        const cleanOwnerUrl = resolveLocalOwnerUrl(CLEAN_DB);
        const r1 = runMigrateCli(cleanOwnerUrl, backupOutDir);
        expect(r1.code, `clean migrate 1 stderr: ${r1.stderr}`).toBe(0);
        expect(r1.stdout).toContain("state=EMPTY");

        const r2 = runMigrateCli(cleanOwnerUrl, backupOutDir);
        expect(r2.code, `clean migrate 2 stderr: ${r2.stderr}`).toBe(0);
        expect(r2.stdout).toContain("state=LEDGER_MANAGED");
        expect(r2.stdout).toContain("Değişiklik yok — DB zaten güncel.");

        cleanOwnerPool = new Pool({ connectionString: cleanOwnerUrl, max: 4 });
        const summary = await cleanOwnerPool.query<{
          migration_count: number;
          latest_version: string;
          checksum_digest: string;
          public_tables: number;
          rls_tables: number;
          public_views: number;
          invoker_views: number;
          not_valid_cnt: number;
        }>(`
          select
            (select migration_count::int from public.get_schema_ledger_summary()) as migration_count,
            (select latest_version from public.get_schema_ledger_summary()) as latest_version,
            (select checksum_digest from public.get_schema_ledger_summary()) as checksum_digest,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r') as public_tables,
            (select count(*) filter (where relrowsecurity)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r') as rls_tables,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v') as public_views,
            (select count(*) filter (where coalesce('security_invoker=true'=any(c.reloptions), false))::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v') as invoker_views,
            (select count(*)::int from pg_constraint con join pg_class cls on cls.oid=con.conrelid join pg_namespace nsp on nsp.oid=cls.relnamespace where nsp.nspname='public' and con.contype in ('c','f') and not con.convalidated) as not_valid_cnt
        `);
        expect(summary.rows[0]).toEqual({
          migration_count: 126,
          latest_version: "0126",
          checksum_digest: EXPECTED_CANONICAL_DIGEST,
          public_tables: 132,
          rls_tables: 132,
          public_views: 91,
          invoker_views: 91,
          not_valid_cnt: 0,
        });

        await cleanOwnerPool.query(
          `do $$ begin
             execute format('alter role mas_radar_app with login password %L', '${ephemeralAppPw}');
             execute format('grant connect on database %I to mas_radar_app', current_database());
           end $$`,
        );

        const roleRes = await cleanOwnerPool.query<{
          rolcanlogin: boolean;
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolinherit: boolean;
        }>(`select rolcanlogin, rolsuper, rolbypassrls, rolinherit from pg_roles where rolname = 'mas_radar_app'`);
        expect(roleRes.rows[0]).toEqual({
          rolcanlogin: true,
          rolsuper: false,
          rolbypassrls: false,
          rolinherit: false,
        });

        const parsedApp = new URL(cleanOwnerUrl);
        parsedApp.username = "mas_radar_app";
        parsedApp.password = ephemeralAppPw;
        cleanAppPool = new Pool({
          connectionString: swapDatabase(parsedApp.toString(), CLEAN_DB),
          max: 4,
        });

        // Probe /ready, /version, /health against real mas_radar_app pool
        mockProbePoolRef.current = cleanAppPool;
        const fakeDistRoot = makeTempDir("mas-f101-clean-dist-");
        const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
        mkdirSync(path.join(fakeDistRoot, ".next-f101-probe"), { recursive: true });
        writeFileSync(path.join(fakeDistRoot, ".next-f101-probe", "BUILD_ID"), `${commitSha}\n`, "utf8");
        process.env.MAS_PROJECT_ROOT = fakeDistRoot;
        process.env.MAS_NEXT_DIST_DIR = ".next-f101-probe";
        process.env.APP_COMMIT_SHA = commitSha;
        process.env.MAS_WORKER_STATE_PATH = path.join(workDir, "no-worker.json");
        resetVersionGitHeadCacheForTests();

        const rdy = await getReady(new Request("http://127.0.0.1:3291/ready"));
        expect(rdy.status).toBe(200);

        const ver = await getVersion(new Request("http://127.0.0.1:3291/version"));
        expect(ver.status).toBe(200);
        const verBody = await ver.json();
        expect(verBody.expectedSchemaLedger).toBe("126/0126");
        expect(verBody.commit).toBe(commitSha);
        expect(verBody.buildId).toBe(commitSha);
        expect(verBody.commitMatchesBuildId).toBe(true);
        expect(JSON.stringify(verBody)).not.toContain(ephemeralAppPw);

        const hlth = await getHealth(new Request("http://127.0.0.1:3291/health"));
        expect(hlth.status).toBe(200);
        const hlthBody = await hlth.json();
        expect(hlthBody.status).toBe("ok");
        expect(hlthBody.checks.runtimeRoleSafe).toBe(true);
        expect(hlthBody.checks.schemaParity).toEqual({
          aligned: true,
          expectedLatestVersion: "0126",
          actualLatestVersion: "0126",
          actualCount: 126,
          expectedCount: 126,
        });
      },
      SOURCE_SCAN_TEST_TIMEOUT_MS,
    );

    it(
      "2 & 3) Gerçek Şekilli 0114 Klonu (F1.4 Profili) -> Backout pg_dump -> 0126 Yükseltme (0n kuruş/UUID/satır sapması) -> pg_restore Geri Dönüş",
      async () => {
        createDisposableLocalDb(LEGACY_DB);
        psqlLocalFile(LEGACY_DB, BOOTSTRAP_SQL);

        const legacyOwnerUrl = resolveLocalOwnerUrl(LEGACY_DB);
        legacyOwnerPool = new Pool({ connectionString: legacyOwnerUrl, max: 4 });

        await seed0114WithF14Profile(legacyOwnerPool, casVaultDir);
        const preSnap = await captureUpgradeSnapshot(legacyOwnerPool);
        expect(preSnap.migrationCount).toBe(114);
        expect(preSnap.latestVersion).toBe("0114");
        expect(preSnap.nullCounts).toEqual({
          cashAccountsOpeningNull: 2,
          paymentsDefaultAmountNull: 1,
          paymentInstancesAmountNull: 1,
          checksSerialNoNull: 5,
        });
        expect(preSnap.f14Signals).toEqual({
          duplicateCheckPairs: 4,
          approvalBypassCount: 1,
          openMappingReviewsCount: 2,
          rejectedMappingReviewsCount: 1,
          lockedCashflowMonthsCount: 1,
          postedJournalEntriesCount: 2,
          openCriticalControlAlertsCount: 1,
        });
        expect(preSnap.kurusTotals.journalDebitTrySum).toBe(preSnap.kurusTotals.journalCreditTrySum);

        // Pre-upgrade binary backout point + SHA-256
        dumpDatabaseToFileLocal(legacyOwnerUrl, dumpPath);
        const dumpSha = sha256Hex(readFileSync(dumpPath));
        writeFileSync(`${dumpPath}.sha256`, `${dumpSha} *pre-upgrade-0114.dump\n`, "utf8");
        expect(statSync(dumpPath).size).toBeGreaterThan(100_000);
        expect(listDumpLocal(dumpPath)).toContain("schema_migrations");

        // Upgrade 0114 -> 0126
        const upgRes = runMigrateCli(legacyOwnerUrl, backupOutDir);
        expect(upgRes.code, `upgrade stderr: ${upgRes.stderr}`).toBe(0);
        expect(upgRes.stdout).toContain("state=LEDGER_MANAGED");
        expect(upgRes.stdout).toContain("0126_f83b_inlinable_rls_and_route_slo_perf.sql");

        const postSnap = await captureUpgradeSnapshot(legacyOwnerPool);
        expect(postSnap.migrationCount).toBe(126);
        expect(postSnap.latestVersion).toBe("0126");
        expect(postSnap.rowCounts).toEqual(preSnap.rowCounts);
        expect(postSnap.uuidsByTable).toEqual(preSnap.uuidsByTable);
        expect(postSnap.uuidSetHashes).toEqual(preSnap.uuidSetHashes);
        expect(postSnap.nullCounts).toEqual(preSnap.nullCounts);
        expect(postSnap.f14Signals).toEqual(preSnap.f14Signals);
        for (const k of Object.keys(preSnap.kurusTotals) as Array<
          keyof UpgradeRehearsalSnapshot["kurusTotals"]
        >) {
          expect(postSnap.kurusTotals[k] - preSnap.kurusTotals[k], `${k} delta`).toBe(BI_ZERO);
        }

        // Post-upgrade catalog parity, MAS-HQ backfill, accounting_periods lock, and control views
        const postCatalog = await legacyOwnerPool.query<{
          checksum_digest: string;
          rls_tables: number;
          public_tables: number;
          invoker_views: number;
          public_views: number;
          dup_checks_view: number;
          bypass_view: number;
          locked_ap: string | null;
          null_le_cnt: number;
          rolcanlogin: boolean;
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolinherit: boolean;
        }>(`
          select
            (select checksum_digest from public.get_schema_ledger_summary()) as checksum_digest,
            (select count(*) filter (where relrowsecurity)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r') as rls_tables,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r') as public_tables,
            (select count(*) filter (where coalesce('security_invoker=true'=any(c.reloptions), false))::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v') as invoker_views,
            (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='v') as public_views,
            (select count(*)::int from public.control_duplicate_checks) as dup_checks_view,
            (select count(*)::int from public.control_approval_bypass) as bypass_view,
            (select status from public.accounting_periods where period_month = '2026-09-01'::date) as locked_ap,
            (select count(*)::int from public.cash_accounts where legal_entity_id is null) as null_le_cnt,
            r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolinherit
          from pg_roles r where r.rolname = 'mas_radar_app'
        `);
        expect(postCatalog.rows[0]).toEqual({
          checksum_digest: EXPECTED_CANONICAL_DIGEST,
          rls_tables: 132,
          public_tables: 132,
          invoker_views: 91,
          public_views: 91,
          dup_checks_view: 4,
          bypass_view: 1,
          locked_ap: "locked",
          null_le_cnt: 0,
          rolcanlogin: true,
          rolsuper: false,
          rolbypassrls: false,
          rolinherit: false,
        });

        // Step 3: Backout / pg_restore to third clean DB
        createDisposableLocalDb(BACKOUT_DB);
        const restoreRes = restoreIntoDisposableLocalDb(BACKOUT_DB, dumpPath, { strict: true });
        expect(restoreRes.warned).toBe(false);

        backoutOwnerPool = new Pool({ connectionString: resolveLocalOwnerUrl(BACKOUT_DB), max: 2 });
        const backoutSnap = await captureUpgradeSnapshot(backoutOwnerPool);
        expect(backoutSnap.migrationCount).toBe(114);
        expect(backoutSnap.latestVersion).toBe("0114");
        expect(backoutSnap).toEqual(preSnap);

        // Verify CAS files intact on disk against restored attachments
        process.env.MAS_DOCUMENT_STORAGE_DIR = casVaultDir;
        expect(backoutSnap.attachments).toHaveLength(2);
        for (const att of backoutSnap.attachments) {
          const check = verifyStored(att.storage_path, att.file_sha256, att.byte_size);
          expect(check.present).toBe(true);
          expect(check.sizeMatches).toBe(true);
          expect(check.hashMatches).toBe(true);
        }
      },
      180_000,
    );

    it(
      "4) Canlı İzole PG16 Safe-Stop Kanıtları (4A İleri/Geri Şema 503 + 4B Checksum Drift Fail-Closed)",
      async () => {
        expect(cleanOwnerPool).not.toBeNull();
        expect(cleanAppPool).not.toBeNull();
        const owner = cleanOwnerPool!;
        const appPool = cleanAppPool!;
        mockProbePoolRef.current = appPool;
        process.env.MAS_WORKER_STATE_PATH = path.join(workDir, "no-worker.json");

        // 4A-i: Forward schema drift (127/0127 DB vs 126/0126 app)
        await owner.query(
          `insert into public.schema_migrations (version, name, checksum, applied_by)
           values ('0127', '0127_f101_drift_probe.sql', repeat('a', 64), 'f101-test')`,
        );
        try {
          await expect(assertSchemaParity(appPool)).rejects.toThrow(
            /beklenen: 126\/0126, veritabanı: 127\/0127/,
          );
          const healthForward = await getHealth(new Request("http://127.0.0.1:3291/health"));
          expect(healthForward.status).toBe(503);
          const bodyForward = await healthForward.json();
          expect(bodyForward.status).toBe("degraded");
          expect(bodyForward.checks.schemaParity).toEqual({
            aligned: false,
            expectedLatestVersion: "0126",
            actualLatestVersion: "0127",
            actualCount: 127,
            expectedCount: 126,
          });
          expect(JSON.stringify(bodyForward)).not.toContain(ephemeralAppPw);
        } finally {
          await owner.query(`delete from public.schema_migrations where version = '0127'`);
        }

        const recovered = await getHealth(new Request("http://127.0.0.1:3291/health"));
        expect(recovered.status).toBe(200);

        // 4A-ii: Old app build (125/0125) vs 126/0126 DB (no migrations dir in cwd/parents)
        const emptyAppRoot = makeTempDir("mas-f101-oldapp-");
        process.env.MAS_PROJECT_ROOT = emptyAppRoot;
        process.env.APP_EXPECTED_MIGRATION_COUNT = "125";
        process.env.APP_EXPECTED_LATEST_MIGRATION = "0125";
        const prevPgTestCwd = process.cwd();
        process.chdir(emptyAppRoot);
        try {
          const parityOld = await checkSchemaParity(appPool);
          expect(parityOld.aligned).toBe(false);
          await expect(assertSchemaParity(appPool)).rejects.toThrow(
            /beklenen: 125\/0125, veritabanı: 126\/0126/,
          );
          const healthOldApp = await getHealth();
          expect(healthOldApp.status).toBe(503);
        } finally {
          process.chdir(prevPgTestCwd);
          delete process.env.MAS_PROJECT_ROOT;
          delete process.env.APP_EXPECTED_MIGRATION_COUNT;
          delete process.env.APP_EXPECTED_LATEST_MIGRATION;
        }

        // 4B: Corrupted migration checksum in schema_migrations -> migrate.ts fails closed
        const origRow = await owner.query<{ checksum: string }>(
          `select checksum from public.schema_migrations where version = '0126'`,
        );
        const origChecksum = origRow.rows[0]!.checksum;
        await owner.query(
          `update public.schema_migrations set checksum = repeat('f', 64) where version = '0126'`,
        );
        try {
          const driftRun = runMigrateCli(resolveLocalOwnerUrl(CLEAN_DB), backupOutDir);
          expect(driftRun.code).not.toBe(0);
          expect(driftRun.stderr).toContain("checksum uyuşmuyor");
          expect(driftRun.stderr).toContain("hiçbir yeni SQL çalıştırılmadı");
        } finally {
          await owner.query(
            `update public.schema_migrations set checksum = $1 where version = '0126'`,
            [origChecksum],
          );
        }
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
