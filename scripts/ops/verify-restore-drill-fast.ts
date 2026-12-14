// Faz 62 + F9.2 — Hızlı İzole Veritabanı + Doküman Kasası (CAS) Geri Yükleme Doğrulama Tatbikatı.
//
// Ne yapar:
//   1. `mas_radar_dev` veritabanından salt-okunur (`default_transaction_read_only=on`) referans
//      şema defteri (`126/0126`, diskteki `supabase/migrations/` ile dinamik doğrulama), RLS tablo sayısı (`132/132`), `security_invoker=true` görünüm
//      sayısı (`91/91`), RPO veri tazeliği damgaları, `attachments` CAS referansları ve finansal
//      toplamları (`payments`, `payment_instances`, `checks`, `loans`, `invoices`, vb.) okur.
//   2. `pg_dump -Fc` ile `backups/dr-verify-<timestamp>.dump` tam yedeğini ve doküman kasası
//      (`data/documents`) deterministik `.tar.gz` + SHA-256 manifest eşlikçilerini alır; TOC
//      okunabilirliğini doğrular ve `<dump>.sha256` + `<dump>.stage07.json` (+ varsa `.enc`) yazar.
//   3. Yalnız harcanabilir hedef veritabanını (varsayılan `mas_radar_dr_verify_test` veya
//      `--disposable-db mas_radar_f92_dr_verify_test`) oluşturur ve yedeği geri yükler (`--no-owner`,
//      ACL/GRANT korunarak).
//   4. Doküman kasası `.tar.gz` arşivini izole geçici bir dizine açar; arşiv SHA-256 özetini,
//      manifest dosya sayısını, her bir dosyanın bayt + SHA-256 bütünlüğünü (`readStored` / `verifyStored`)
//      ve geri yüklenen DB `public.attachments` kayıtlarıyla CAS eşleşmesini doğrular (`G12`).
//   5. Geri yüklenen veritabanında şema defteri (`126/0126`), RLS (`132/132`), `security_invoker`
//      görünümler (`91/91`), satır sayıları, parasal toplamlar ve `mas_radar_app` çalışma zamanı rolü
//      (`NOSUPERUSER + NOBYPASSRLS + NOINHERIT` + `checkSchemaParity`) paritesini doğrular.
//   6. YALNIZ izole harcanabilir veritabanını (`DROP DATABASE IF EXISTS ... WITH (FORCE)`) ve geçici
//      doküman geri yükleme klasörünü temizler; RTO/RPO metriklerini içeren kanıt makbuzunu
//      `backups/latest-restore-drill.json` olarak geri alınabilir atomik yazımla kaydeder.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { Pool } from "pg";
import { checkSchemaParity, readExpectedSchemaManifest } from "../../src/lib/db/schema-parity";
import { readStored, verifyStored } from "../../src/lib/documents/storage";
import { encryptBackupFileAes256Gcm } from "../../src/lib/ops/backup-crypto";
import { readEnvLocal, swapDatabase } from "../db/app-url";
import { createBackupAdapter, withPgRuntimeConfig } from "../db/backup-adapter";
import { isDisposableDatabaseName } from "../db/owner-url";
import {
  createDisposableLocalDb,
  dropDisposableLocalDb,
  dumpDatabaseToFileLocal,
  listDumpLocal,
  psqlLocalSql,
  resolveLocalOwnerUrl,
  restoreIntoDisposableLocalDb,
} from "../db/pg-local-admin";
import {
  archiveDocumentVault,
  formatBytes,
  sha256OfFile,
  writeBufferAtomic,
  writeSha256Sidecar,
  writeStage07Receipt,
  type DocumentManifestEntry,
  type DocumentVaultArchiveResult,
  type Stage07Receipt,
} from "./backup-lib";

const SOURCE_DB = "mas_radar_dev";
const DEFAULT_DISPOSABLE_DB = "mas_radar_dr_verify_test";

export interface AttachmentCasRow {
  storage_path: string;
  file_sha256: string;
  byte_size: number;
}

export interface DocumentVaultRestoreVerification {
  archived: boolean;
  archiveFile: string | null;
  archiveBytes: number;
  archiveSha256: string | null;
  manifestFile: string | null;
  manifestSha256: string | null;
  filesArchived: number;
  filesRestored: number;
  totalRestoredBytes: number;
  allManifestHashesMatched: boolean;
  casReadBackVerifiedCount: number;
  dbAttachmentRowsChecked: number;
  dbAttachmentsPresentInVault: number;
  dbAttachmentsShaMatched: boolean;
  isolatedVaultCleaned: boolean;
  restoreDurationMs: number;
}

interface FinancialSnapshot {
  migrationCount: number;
  latestVersion: string | null;
  checksumDigest: string | null;
  totalTables: number;
  rlsTables: number;
  totalViews: number;
  securityInvokerViews: number;
  counts: Record<string, number>;
  aggregates: Record<string, string>;
  rpoWatermarks: {
    latestValidWorkbookImportAt: string | null;
    latestAuditLogAt: string | null;
    latestDocumentCreatedAt: string | null;
    latestAttachmentUploadedAt: string | null;
  };
  attachments: AttachmentCasRow[];
}

function parseOctalField(buf: Buffer, offset: number, length: number): number {
  const raw = buf
    .subarray(offset, offset + length)
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (raw === "") return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Geçersiz tar oktal başlık alanı: '${raw}'`);
  }
  return parsed;
}

function isZeroTarBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function assertContainedRelativeVaultPath(rootDir: string, relPosixPath: string): string {
  const cleaned = relPosixPath.replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  if (
    !cleaned ||
    cleaned.includes("\0") ||
    cleaned.startsWith("/") ||
    /^[A-Za-z]:/.test(cleaned) ||
    cleaned.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new Error(`GÜVENLİK DURDURMASI: Geçersiz veya dizin dışına çıkan tar girişi reddedildi: '${relPosixPath}'`);
  }
  const rootResolved = path.resolve(rootDir);
  const candidate = path.resolve(rootResolved, ...cleaned.split("/"));
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : `${rootResolved}${path.sep}`;
  if (!candidate.startsWith(prefix)) {
    throw new Error(`GÜVENLİK DURDURMASI: Dizin sınırı ihlali engellendi: '${relPosixPath}'`);
  }
  return candidate;
}

function collectRelativeFilesRecursive(rootDir: string, curDir: string, out: string[]): void {
  for (const entry of readdirSync(curDir, { withFileTypes: true })) {
    const full = path.join(curDir, entry.name);
    if (entry.isDirectory()) {
      collectRelativeFilesRecursive(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).split(path.sep).join("/"));
    }
  }
}

/**
 * `archiveDocumentVault` tarafından üretilen deterministik `.tar.gz` + `-documents.manifest.json`
 * çiftini izole bir hedef klasöre açar, her dosyanın bayt + SHA-256 sağlamasını diskten yeniden
 * okuyarak doğrular ve `src/lib/documents/storage.ts` (`verifyStored` + `readStored`) üzerinden
 * CAS okuma bütünlüğünü (`G12`) uçtan uca kanıtlar. Bozuk arşiv, bozuk tek bayt veya eksik CAS
 * dosyasında fail-closed hata fırlatır.
 */
export function restoreAndVerifyDocumentVaultArchive(opts: {
  archivePath: string;
  manifestPath: string;
  targetVaultDir: string;
  expectedDbAttachments?: readonly AttachmentCasRow[];
}): Omit<DocumentVaultRestoreVerification, "isolatedVaultCleaned"> {
  const t0 = Date.now();
  const { archivePath, manifestPath, targetVaultDir } = opts;
  if (!existsSync(archivePath)) {
    throw new Error(`Doküman kasası arşivi bulunamadı: ${archivePath}`);
  }
  if (!existsSync(manifestPath)) {
    throw new Error(`Doküman kasası manifesti bulunamadı: ${manifestPath}`);
  }

  const parsedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    manifestKind?: string;
    archiveFile?: string;
    archiveBytes?: number;
    archiveSha256?: string;
    fileCount?: number;
    totalSourceBytes?: number;
    files?: DocumentManifestEntry[];
  };
  if (parsedManifest.manifestKind !== "mas-document-vault-manifest-v1" || !Array.isArray(parsedManifest.files)) {
    throw new Error(`Geçersiz doküman kasası manifest şeması: ${manifestPath}`);
  }

  const diskArchiveBytes = statSync(archivePath).size;
  const diskArchiveSha256 = sha256OfFile(archivePath);
  if (diskArchiveBytes !== parsedManifest.archiveBytes || diskArchiveSha256 !== parsedManifest.archiveSha256) {
    throw new Error(
      `Doküman kasası arşivi bütünlük doğrulaması başarısız (${archivePath}): ` +
        `beklenen=${String(parsedManifest.archiveBytes)}B/${String(parsedManifest.archiveSha256 ?? "").slice(0, 12)}…, ` +
        `diskte=${diskArchiveBytes}B/${diskArchiveSha256.slice(0, 12)}…`,
    );
  }
  const manifestSha256 = sha256OfFile(manifestPath);

  mkdirSync(targetVaultDir, { recursive: true });
  const tarBuf = gunzipSync(readFileSync(archivePath));
  if (tarBuf.length % 512 !== 0) {
    throw new Error(`Bozuk tar akışı (512 bayt blok hizası bozuk): ${archivePath}`);
  }

  let offset = 0;
  let pendingLongLink: string | null = null;
  let extractedCount = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;
    if (isZeroTarBlock(header)) break;

    let storedSum = 0;
    const chksumRaw = header
      .subarray(148, 156)
      .toString("ascii")
      .replace(/\0.*$/, "")
      .trim();
    storedSum = Number.parseInt(chksumRaw, 8);
    let computedSum = 0;
    for (let i = 0; i < 512; i += 1) {
      computedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    if (!Number.isFinite(storedSum) || storedSum !== computedSum) {
      throw new Error(`Tar başlık sağlama toplamı (checksum) bozuk: ${archivePath}`);
    }

    const size = parseOctalField(header, 124, 12);
    const typeFlagChar = String.fromCharCode(header[156] || 0x30);
    const dataEnd = offset + size;
    if (dataEnd > tarBuf.length) {
      throw new Error(`Bozuk/kesik tar veri bloğu: ${archivePath}`);
    }
    const payload = tarBuf.subarray(offset, dataEnd);
    const paddedAdvance = Math.ceil(size / 512) * 512;
    offset += paddedAdvance;

    if (typeFlagChar === "L") {
      pendingLongLink = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const entryName =
      pendingLongLink ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    pendingLongLink = null;

    if (typeFlagChar === "0" || typeFlagChar === "\0") {
      const destFile = assertContainedRelativeVaultPath(targetVaultDir, entryName);
      mkdirSync(path.dirname(destFile), { recursive: true });
      writeFileSync(destFile, payload);
      extractedCount += 1;
    }
  }

  const restoredRelFiles: string[] = [];
  collectRelativeFilesRecursive(targetVaultDir, targetVaultDir, restoredRelFiles);
  restoredRelFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (extractedCount !== parsedManifest.files.length || restoredRelFiles.length !== parsedManifest.files.length) {
    throw new Error(
      `Geri yüklenen doküman sayısı manifestle eşleşmiyor: beklenen=${parsedManifest.files.length}, çıkarılan=${restoredRelFiles.length}`,
    );
  }

  const prevStorageEnv = process.env.MAS_DOCUMENT_STORAGE_DIR;
  process.env.MAS_DOCUMENT_STORAGE_DIR = targetVaultDir;
  let totalRestoredBytes = 0;
  let casReadBackVerifiedCount = 0;
  let dbAttachmentsPresentInVault = 0;
  let dbAttachmentsShaMatched = true;

  try {
    for (const expectedEntry of parsedManifest.files) {
      const integrity = verifyStored(expectedEntry.relativePath, expectedEntry.sha256, expectedEntry.bytes);
      if (!integrity.present || integrity.sizeMatches !== true || integrity.hashMatches !== true) {
        throw new Error(
          `Doküman kasası geri yükleme SHA-256/boyut doğrulaması başarısız: ${expectedEntry.relativePath}`,
        );
      }
      const bytes = readStored(expectedEntry.relativePath, expectedEntry.sha256);
      const rereadSha = createHash("sha256").update(bytes).digest("hex");
      if (bytes.byteLength !== expectedEntry.bytes || rereadSha !== expectedEntry.sha256) {
        throw new Error(`CAS readStored doğrulaması başarısız: ${expectedEntry.relativePath}`);
      }
      totalRestoredBytes += bytes.byteLength;
      casReadBackVerifiedCount += 1;
    }

    const dbAttachments = opts.expectedDbAttachments ?? [];
    for (const att of dbAttachments) {
      const normalizedRel = att.storage_path.replace(/\\/g, "/").replace(/^\/+/, "");
      const report = verifyStored(normalizedRel, att.file_sha256, att.byte_size);
      if (report.present) {
        dbAttachmentsPresentInVault += 1;
        if (report.sizeMatches !== true || report.hashMatches !== true) {
          dbAttachmentsShaMatched = false;
          throw new Error(
            `Veritabanı attachment kaydı ile geri yüklenen CAS dosyası uyuşmuyor: ${normalizedRel}`,
          );
        }
        readStored(normalizedRel, att.file_sha256);
      } else {
        dbAttachmentsShaMatched = false;
        throw new Error(
          `Veritabanı public.attachments kaydının referans verdiği CAS dosyası geri yüklenen kasada eksik: ${normalizedRel}`,
        );
      }
    }

    return {
      archived: true,
      archiveFile: path.basename(archivePath),
      archiveBytes: diskArchiveBytes,
      archiveSha256: diskArchiveSha256,
      manifestFile: path.basename(manifestPath),
      manifestSha256,
      filesArchived: parsedManifest.files.length,
      filesRestored: restoredRelFiles.length,
      totalRestoredBytes,
      allManifestHashesMatched: true,
      casReadBackVerifiedCount,
      dbAttachmentRowsChecked: dbAttachments.length,
      dbAttachmentsPresentInVault,
      dbAttachmentsShaMatched,
      restoreDurationMs: Date.now() - t0,
    };
  } finally {
    if (prevStorageEnv === undefined) {
      delete process.env.MAS_DOCUMENT_STORAGE_DIR;
    } else {
      process.env.MAS_DOCUMENT_STORAGE_DIR = prevStorageEnv;
    }
  }
}

async function readFinancialSnapshot(pool: Pool): Promise<FinancialSnapshot> {
  const client = await pool.connect();
  try {
    const summaryRes = await client.query<{
      migration_count: number;
      latest_version: string | null;
      checksum_digest: string | null;
      total_tables: number;
      rls_tables: number;
      total_views: number;
      invoker_views: number;
      payments_cnt: number;
      payments_sum_default: string;
      instances_cnt: number;
      instances_sum_amount: string;
      instances_sum_paid: string;
      invoices_cnt: number;
      invoices_sum_gross: string;
      checks_cnt: number;
      checks_sum_amount: string;
      loans_cnt: number;
      loans_sum_principal: string;
      installments_cnt: number;
      installments_sum_amount: string;
      cashflow_cnt: number;
      cashflow_sum_closing: string;
      cash_accounts_cnt: number;
      cash_accounts_sum_opening: string;
      bank_cnt: number;
      bank_sum_amount: string;
      audit_cnt: number;
      audit_latest: string | null;
      docs_cnt: number;
      docs_latest: string | null;
      wb_latest: string | null;
    }>(`
      select
        (select count(*)::int from public.schema_migrations) as migration_count,
        (select max(version)::text from public.schema_migrations) as latest_version,
        (select checksum_digest from public.get_schema_ledger_summary()) as checksum_digest,
        (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as total_tables,
        (select count(*) filter (where c.relrowsecurity)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as rls_tables,
        (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v') as total_views,
        (select count(*) filter (where 'security_invoker=true' = any(coalesce(c.reloptions, array[]::text[])))::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v') as invoker_views,
        (select count(*)::int from public.payments) as payments_cnt,
        (select coalesce(sum(default_amount), 0)::text from public.payments) as payments_sum_default,
        (select count(*)::int from public.payment_instances) as instances_cnt,
        (select coalesce(sum(amount), 0)::text from public.payment_instances) as instances_sum_amount,
        (select coalesce(sum(paid_amount), 0)::text from public.payment_instances) as instances_sum_paid,
        (select count(*)::int from public.invoices) as invoices_cnt,
        (select coalesce(sum(gross_amount), 0)::text from public.invoices) as invoices_sum_gross,
        (select count(*)::int from public.checks) as checks_cnt,
        (select coalesce(sum(amount), 0)::text from public.checks) as checks_sum_amount,
        (select count(*)::int from public.loans) as loans_cnt,
        (select coalesce(sum(principal), 0)::text from public.loans) as loans_sum_principal,
        (select count(*)::int from public.loan_installments) as installments_cnt,
        (select coalesce(sum(amount), 0)::text from public.loan_installments) as installments_sum_amount,
        (select count(*)::int from public.cashflow_months) as cashflow_cnt,
        (select coalesce(sum(closing_balance), 0)::text from public.cashflow_months) as cashflow_sum_closing,
        (select count(*)::int from public.cash_accounts) as cash_accounts_cnt,
        (select coalesce(sum(opening_balance), 0)::text from public.cash_accounts) as cash_accounts_sum_opening,
        (select count(*)::int from public.bank_transactions) as bank_cnt,
        (select coalesce(sum(amount), 0)::text from public.bank_transactions) as bank_sum_amount,
        (select count(*)::int from public.audit_logs) as audit_cnt,
        (select max(created_at)::text from public.audit_logs) as audit_latest,
        (select count(*)::int from public.documents) as docs_cnt,
        (select max(created_at)::text from public.documents) as docs_latest,
        (select max(imported_at)::text from public.valid_workbook_imports) as wb_latest
    `);

    const attachmentsRes = await client.query<{
      storage_path: string;
      file_sha256: string;
      byte_size: string;
      uploaded_at: string | null;
    }>(
      `select storage_path, file_sha256, byte_size::text as byte_size, uploaded_at::text as uploaded_at
         from public.attachments
        order by id asc`,
    );

    const s = summaryRes.rows[0]!;
    const attachmentRows = attachmentsRes.rows.map((r) => ({
      storage_path: r.storage_path,
      file_sha256: r.file_sha256,
      byte_size: Number(r.byte_size),
    }));
    const attachmentBytesSum = String(
      attachmentsRes.rows.reduce((acc, r) => acc + Number(r.byte_size), 0),
    );
    const latestAttachmentUploadedAt = attachmentsRes.rows.reduce<string | null>(
      (maxIso, r) => (r.uploaded_at && (!maxIso || r.uploaded_at > maxIso) ? r.uploaded_at : maxIso),
      null,
    );

    return {
      migrationCount: s.migration_count ?? 0,
      latestVersion: s.latest_version ?? null,
      checksumDigest: s.checksum_digest ?? null,
      totalTables: s.total_tables ?? 0,
      rlsTables: s.rls_tables ?? 0,
      totalViews: s.total_views ?? 0,
      securityInvokerViews: s.invoker_views ?? 0,
      counts: {
        payments: s.payments_cnt ?? 0,
        payment_instances: s.instances_cnt ?? 0,
        invoices: s.invoices_cnt ?? 0,
        checks: s.checks_cnt ?? 0,
        loans: s.loans_cnt ?? 0,
        loan_installments: s.installments_cnt ?? 0,
        cashflow_months: s.cashflow_cnt ?? 0,
        cash_accounts: s.cash_accounts_cnt ?? 0,
        bank_transactions: s.bank_cnt ?? 0,
        audit_logs: s.audit_cnt ?? 0,
        documents: s.docs_cnt ?? 0,
        attachments: attachmentRows.length,
      },
      aggregates: {
        "payments.default_amount": s.payments_sum_default ?? "0",
        "payment_instances.amount": s.instances_sum_amount ?? "0",
        "payment_instances.paid_amount": s.instances_sum_paid ?? "0",
        "invoices.gross_amount": s.invoices_sum_gross ?? "0",
        "checks.amount": s.checks_sum_amount ?? "0",
        "loans.principal": s.loans_sum_principal ?? "0",
        "loan_installments.amount": s.installments_sum_amount ?? "0",
        "cashflow_months.closing_balance": s.cashflow_sum_closing ?? "0",
        "cash_accounts.opening_balance": s.cash_accounts_sum_opening ?? "0",
        "bank_transactions.amount": s.bank_sum_amount ?? "0",
        "attachments.byte_size": attachmentBytesSum,
      },
      rpoWatermarks: {
        latestValidWorkbookImportAt: s.wb_latest ?? null,
        latestAuditLogAt: s.audit_latest ?? null,
        latestDocumentCreatedAt: s.docs_latest ?? null,
        latestAttachmentUploadedAt,
      },
      attachments: attachmentRows,
    };
  } finally {
    client.release();
  }
}

export function writeDrillReceiptAtomic(
  filePath: string,
  payload: unknown,
  opts: { renameImpl?: (oldPath: string, newPath: string) => void } = {},
): void {
  const resolved = path.resolve(filePath);
  const buf = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  writeBufferAtomic(resolved, buf, { renameImpl: opts.renameImpl });
}

function readGitState(): { sha: string; branch: string; clean: boolean } {
  const run = (args: string[]): string => {
    try {
      return execFileSync("git", args, { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  return {
    sha: run(["rev-parse", "HEAD"]) || "(git yok)",
    branch: run(["rev-parse", "--abbrev-ref", "HEAD"]) || "(git yok)",
    clean: run(["status", "--porcelain"]) === "",
  };
}

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

export interface FastRestoreDrillOptions {
  disposableDb?: string;
  backupDir?: string;
  documentStorageDir?: string;
}

export async function runFastRestoreDrill(opts: FastRestoreDrillOptions = {}): Promise<void> {
  const envLocal = (() => {
    try {
      return readEnvLocal();
    } catch {
      return {};
    }
  })();

  const disposableDb = (
    opts.disposableDb ??
    argValue("--disposable-db") ??
    process.env.MAS_RESTORE_DRILL_DB ??
    DEFAULT_DISPOSABLE_DB
  ).trim();

  if (disposableDb === SOURCE_DB || !isDisposableDatabaseName(disposableDb)) {
    throw new Error(
      `GÜVENLİK DURDURMASI: '${disposableDb}' geçerli bir harcanabilir veritabanı adı değil (kaynak '${SOURCE_DB}' koruma altında).`,
    );
  }

  const startedAt = Date.now();

  const expectedManifest = readExpectedSchemaManifest();
  const expectedLedger = `${expectedManifest.expectedCount}/${expectedManifest.expectedLatestVersion}`;
  const sourceOwnerUrl = resolveLocalOwnerUrl(SOURCE_DB);
  const disposableOwnerUrl = resolveLocalOwnerUrl(disposableDb);

  const backupDir = path.resolve(
    opts.backupDir ??
      argValue("--backup-dir") ??
      process.env.MAS_BACKUP_DIR?.trim() ??
      envLocal.MAS_BACKUP_DIR?.trim() ??
      "backups",
  );
  mkdirSync(backupDir, { recursive: true });

  const resolvedDocStorageDir = path.resolve(
    opts.documentStorageDir ??
      argValue("--document-dir") ??
      process.env.MAS_DOCUMENT_STORAGE_DIR?.trim() ??
      envLocal.MAS_DOCUMENT_STORAGE_DIR?.trim() ??
      process.env.MAS_DOCUMENT_ROOT?.trim() ??
      envLocal.MAS_DOCUMENT_ROOT?.trim() ??
      path.join(process.cwd(), "data", "documents"),
  );

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dumpFileName = `dr-verify-${stamp}.dump`;
  const dumpPath = path.join(backupDir, dumpFileName);
  const drillReceiptPath = path.join(backupDir, "latest-restore-drill.json");

  const sourcePool = new Pool({
    connectionString: sourceOwnerUrl,
    max: 1,
    connectionTimeoutMillis: 120_000,
    options: "-c default_transaction_read_only=on",
  });

  let disposableCreated = false;
  let disposableDropped = false;
  let isolatedVaultTempDir: string | null = null;

  try {
    console.log(`=== MAS Hızlı İzole DR Geri Yükleme Doğrulaması (DB + Doküman Kasası) ===`);
    console.log(`Kaynak (salt-okunur) : ${SOURCE_DB}`);
    console.log(`İzole harcanabilir DB: ${disposableDb}`);
    console.log(`Doküman kasası       : ${existsSync(resolvedDocStorageDir) ? "MEVCUT (CAS)" : "YOK (sentetik doğrulama atlandı)"}`);
    console.log(`Beklenen şema defteri: ${expectedLedger}`);

    const srcMetaRes = await sourcePool.query<{ db: string; sysid: string; ver: string }>(
      `select current_database() as db,
              (select system_identifier::text from pg_control_system()) as sysid,
              version() as ver`,
    );
    const srcSnap = await readFinancialSnapshot(sourcePool);
    const srcMeta = srcMetaRes.rows[0]!;
    if (srcMeta.db !== SOURCE_DB) {
      throw new Error(`Beklenen kaynak '${SOURCE_DB}', bağlanılan '${srcMeta.db}'.`);
    }

    const srcLedger = `${srcSnap.migrationCount}/${srcSnap.latestVersion ?? "yok"}`;
    if (
      srcSnap.migrationCount !== expectedManifest.expectedCount ||
      srcSnap.latestVersion !== expectedManifest.expectedLatestVersion
    ) {
      throw new Error(
        `Kaynak veritabanı şema defteri (${srcLedger}) beklenen manifestle (${expectedLedger}) eşleşmiyor.`,
      );
    }

    console.log(`\n[1/6] pg_dump -Fc + doküman kasası arşivi ile tam yedek alınıyor: ${dumpFileName}`);
    const dumpStartMs = Date.now();
    dumpDatabaseToFileLocal(sourceOwnerUrl, dumpPath);
    const dumpDurationMs = Date.now() - dumpStartMs;
    const backupCreatedAt = new Date().toISOString();

    if (!existsSync(dumpPath)) {
      throw new Error(`Yedek dosyası üretilemedi: ${dumpPath}`);
    }
    const dumpBytes = statSync(dumpPath).size;
    if (dumpBytes <= 0) {
      throw new Error(`Yedek dosyası boş (0 bayt): ${dumpPath}`);
    }
    const dumpSha256 = sha256OfFile(dumpPath);
    const tocRaw = listDumpLocal(dumpPath);
    const tocLines = tocRaw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith(";"));
    if (tocLines.length === 0) {
      throw new Error("pg_restore --list sıfır TOC girdisi döndürdü.");
    }

    let docArchive: DocumentVaultArchiveResult | null = null;
    if (existsSync(resolvedDocStorageDir)) {
      docArchive = archiveDocumentVault(resolvedDocStorageDir, dumpPath);
    }

    const pgEnv = withPgRuntimeConfig(process.env, envLocal);
    const adapter = createBackupAdapter({ ownerUrl: sourceOwnerUrl, env: pgEnv });
    const toolVersions = adapter.readToolVersions(SOURCE_DB);
    const git = readGitState();

    const stage07Receipt: Stage07Receipt = {
      receiptKind: "mas-stage07-backup-receipt-v1",
      timestamp: backupCreatedAt,
      source_db: SOURCE_DB,
      system_identifier: srcMeta.sysid,
      git_sha: git.sha,
      schema_ledger: srcLedger,
      file_size: dumpBytes,
      sha256: dumpSha256,
      pg_version: toolVersions.pgVersion,
      pg_dump_version: toolVersions.pgDumpVersion,
      git_branch: git.branch,
      git_tree_clean: git.clean,
      dump_path: path.resolve(dumpPath),
      strict_receipt_path: null,
      strict_receipt_sha256: null,
      data_class: "REAL_READ_ONLY",
      backup_source: adapter.sourceLabel,
      documents_archive_path: docArchive?.archivePath ?? null,
      documents_archive_sha256: docArchive?.archiveSha256 ?? null,
      documents_manifest_path: docArchive?.manifestPath ?? null,
      documents_file_count: docArchive?.fileCount ?? 0,
    };
    writeStage07Receipt(`${dumpPath}.stage07.json`, stage07Receipt);
    writeSha256Sidecar(dumpPath, dumpSha256);

    const encryptionKey = (process.env.BACKUP_ENCRYPTION_KEY ?? envLocal.BACKUP_ENCRYPTION_KEY ?? "").trim();
    if (encryptionKey.length >= 16) {
      encryptBackupFileAes256Gcm(dumpPath, `${dumpPath}.enc`, encryptionKey);
    }

    console.log(
      `      Yedek hazır: ${formatBytes(dumpBytes)} · sha256=${dumpSha256.slice(0, 16)}… · TOC=${tocLines.length} satır · süre=${dumpDurationMs}ms`,
    );
    if (docArchive) {
      console.log(
        `      Doküman arşivi: ${docArchive.fileCount} CAS dosyası (${formatBytes(docArchive.archiveBytes)}, sha256=${docArchive.archiveSha256.slice(0, 16)}…)`,
      );
    }

    console.log(`[2/6] İzole '${disposableDb}' veritabanı hazırlanıyor...`);
    dropDisposableLocalDb(disposableDb);
    createDisposableLocalDb(disposableDb);
    disposableCreated = true;

    console.log(`[3/6] '${disposableDb}' içine pg_restore uygulanıyor (RTO ölçümü)...`);
    const dbRestoreStartMs = Date.now();
    const restoreOutcome = restoreIntoDisposableLocalDb(disposableDb, dumpPath);
    const dbRestoreDurationMs = Date.now() - dbRestoreStartMs;
    if (restoreOutcome.warned) {
      console.log(`      (pg_restore bilgi uyarısıyla tamamlandı · ${dbRestoreDurationMs}ms)`);
    }

    console.log(`[4/6] Geri yüklenen şema, RLS, security_invoker görünümler ve finansal toplamlar doğrulanıyor...`);
    const restoredPool = new Pool({
      connectionString: disposableOwnerUrl,
      max: 1,
      connectionTimeoutMillis: 120_000,
    });
    let dstSnap: FinancialSnapshot;
    try {
      dstSnap = await readFinancialSnapshot(restoredPool);
    } finally {
      await restoredPool.end();
    }

    let docRestoreVerification: DocumentVaultRestoreVerification = {
      archived: false,
      archiveFile: null,
      archiveBytes: 0,
      archiveSha256: null,
      manifestFile: null,
      manifestSha256: null,
      filesArchived: 0,
      filesRestored: 0,
      totalRestoredBytes: 0,
      allManifestHashesMatched: true,
      casReadBackVerifiedCount: 0,
      dbAttachmentRowsChecked: dstSnap.attachments.length,
      dbAttachmentsPresentInVault: 0,
      dbAttachmentsShaMatched: dstSnap.attachments.length === 0,
      isolatedVaultCleaned: true,
      restoreDurationMs: 0,
    };

    if (docArchive) {
      console.log(`[5/6] Doküman kasası izole geçici klasöre geri yükleniyor ve CAS SHA-256 okunabilirliği doğrulanıyor...`);
      isolatedVaultTempDir = mkdtempSync(path.join(os.tmpdir(), "mas-f92-doc-vault-restore-"));
      const verifiedVault = restoreAndVerifyDocumentVaultArchive({
        archivePath: docArchive.archivePath,
        manifestPath: docArchive.manifestPath,
        targetVaultDir: isolatedVaultTempDir,
        expectedDbAttachments: dstSnap.attachments,
      });
      rmSync(isolatedVaultTempDir, { recursive: true, force: true });
      const cleanedOk = !existsSync(isolatedVaultTempDir);
      isolatedVaultTempDir = null;
      docRestoreVerification = {
        ...verifiedVault,
        isolatedVaultCleaned: cleanedOk,
      };
      console.log(
        `      Doküman kasası doğrulandı: ${docRestoreVerification.filesRestored}/${docRestoreVerification.filesArchived} dosya · ` +
          `${docRestoreVerification.dbAttachmentsPresentInVault}/${docRestoreVerification.dbAttachmentRowsChecked} DB attachment eşleşti · ` +
          `süre=${docRestoreVerification.restoreDurationMs}ms`,
      );
    } else if (dstSnap.attachments.length > 0) {
      throw new Error(
        `Veritabanında ${dstSnap.attachments.length} attachment kaydı var ancak doküman kasası dizini (${resolvedDocStorageDir}) bulunamadı.`,
      );
    }

    let runtimeRoleParityVerified = false;
    const rawRuntimeUrl = (process.env.DATABASE_URL ?? envLocal.DATABASE_URL ?? "").trim();
    if (rawRuntimeUrl) {
      const restoredAppUrl = swapDatabase(rawRuntimeUrl, disposableDb);
      const restoredAppPool = new Pool({
        connectionString: restoredAppUrl,
        max: 1,
        connectionTimeoutMillis: 120_000,
      });
      try {
        const parity = await checkSchemaParity(restoredAppPool);
        const roleCheck = await restoredAppPool.query<{
          session_user: string;
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolinherit: boolean;
        }>(
          `select session_user, r.rolsuper, r.rolbypassrls, r.rolinherit
             from pg_roles r
            where r.rolname = session_user`,
        );
        const roleRow = roleCheck.rows[0];
        runtimeRoleParityVerified =
          parity.aligned &&
          roleRow?.session_user === "mas_radar_app" &&
          roleRow.rolsuper === false &&
          roleRow.rolbypassrls === false &&
          roleRow.rolinherit === false;
      } finally {
        await restoredAppPool.end();
      }
    }

    const dstLedger = `${dstSnap.migrationCount}/${dstSnap.latestVersion ?? "yok"}`;
    const ledgerMatched =
      dstSnap.migrationCount === expectedManifest.expectedCount &&
      dstSnap.latestVersion === expectedManifest.expectedLatestVersion &&
      dstSnap.checksumDigest !== null &&
      dstSnap.checksumDigest === srcSnap.checksumDigest;

    const rlsMatched =
      dstSnap.totalTables === srcSnap.totalTables &&
      dstSnap.rlsTables === dstSnap.totalTables &&
      dstSnap.rlsTables >= 132;

    const viewsMatched =
      dstSnap.totalViews === srcSnap.totalViews &&
      dstSnap.securityInvokerViews === dstSnap.totalViews &&
      dstSnap.securityInvokerViews >= 91;

    const countMismatches = Object.keys(srcSnap.counts).filter(
      (k) => srcSnap.counts[k] !== dstSnap.counts[k],
    );
    const aggregateMismatches = Object.keys(srcSnap.aggregates).filter(
      (k) => srcSnap.aggregates[k] !== dstSnap.aggregates[k],
    );

    const countsMatched = countMismatches.length === 0;
    const aggregatesMatched = aggregateMismatches.length === 0;
    const documentsMatched =
      docRestoreVerification.allManifestHashesMatched &&
      docRestoreVerification.dbAttachmentsShaMatched &&
      docRestoreVerification.isolatedVaultCleaned;

    console.log(`      Şema defteri   : ${dstLedger} (checksum=${dstSnap.checksumDigest?.slice(0, 16) ?? "?"}…)`);
    console.log(`      Tablo & RLS    : ${dstSnap.totalTables} tablo / ${dstSnap.rlsTables} RLS aktif`);
    console.log(`      Görünümler     : ${dstSnap.totalViews} görünüm / ${dstSnap.securityInvokerViews} security_invoker=true`);
    console.log(
      `      payments       : ${dstSnap.counts.payments} satır · toplam=${dstSnap.aggregates["payments.default_amount"]}`,
    );
    console.log(
      `      payment_inst.  : ${dstSnap.counts.payment_instances} satır · tutar=${dstSnap.aggregates["payment_instances.amount"]} · ödenen=${dstSnap.aggregates["payment_instances.paid_amount"]}`,
    );
    console.log(
      `      Runtime rolü   : ${runtimeRoleParityVerified ? "DOĞRULANDI (mas_radar_app NOSUPERUSER+NOBYPASSRLS+NOINHERIT)" : "ATLANDI/BAŞARISIZ"}`,
    );

    console.log(`[6/6] Yalnız harcanabilir '${disposableDb}' veritabanı DROP DATABASE ... WITH (FORCE) ile temizleniyor...`);
    psqlLocalSql(
      "postgres",
      `DROP DATABASE IF EXISTS "${disposableDb.replace(/"/g, '""')}" WITH (FORCE);`,
      { allowMaintenancePostgres: true },
    );
    const remainingDbCount = Number(
      psqlLocalSql(
        "postgres",
        `SELECT count(*)::int FROM pg_database WHERE datname = '${disposableDb.replace(/'/g, "''")}';`,
        { allowMaintenancePostgres: true, readOnly: true },
      ).trim(),
    );
    disposableDropped = remainingDbCount === 0;

    const passed =
      ledgerMatched &&
      rlsMatched &&
      viewsMatched &&
      countsMatched &&
      aggregatesMatched &&
      documentsMatched &&
      disposableDropped &&
      (rawRuntimeUrl === "" || runtimeRoleParityVerified);

    const verifiedAtIso = new Date().toISOString();
    const durationMs = Date.now() - startedAt;
    const restoreDurationMs = dbRestoreDurationMs + docRestoreVerification.restoreDurationMs;
    const rpoAgeSeconds = Number(
      Math.max(0, (new Date(verifiedAtIso).getTime() - new Date(backupCreatedAt).getTime()) / 1000).toFixed(3),
    );

    const drillReceipt = {
      receiptKind: "mas-fast-restore-drill-v1",
      verifiedAt: verifiedAtIso,
      backupCreatedAt,
      sourceDb: SOURCE_DB,
      isolatedDb: disposableDb,
      isolatedDbDropped: disposableDropped,
      dumpFile: dumpFileName,
      dumpBytes,
      dumpSha256,
      tocEntryCount: tocLines.length,
      schemaLedger: dstLedger,
      checksumDigest: dstSnap.checksumDigest,
      tablesVerified: dstSnap.totalTables,
      rlsTablesVerified: dstSnap.rlsTables,
      viewsVerified: dstSnap.totalViews,
      securityInvokerViewsVerified: dstSnap.securityInvokerViews,
      countsMatched,
      aggregatesMatched,
      runtimeRoleParityVerified,
      documentVaultRestore: docRestoreVerification,
      rpoMetrics: {
        backupCreatedAt,
        rpoAgeSecondsAtDrillCompletion: rpoAgeSeconds,
        latestValidWorkbookImportAt: dstSnap.rpoWatermarks.latestValidWorkbookImportAt,
        latestAuditLogAt: dstSnap.rpoWatermarks.latestAuditLogAt,
        latestDocumentCreatedAt: dstSnap.rpoWatermarks.latestDocumentCreatedAt,
        latestAttachmentUploadedAt: dstSnap.rpoWatermarks.latestAttachmentUploadedAt,
      },
      rtoMetrics: {
        dumpDurationMs,
        dbRestoreDurationMs,
        documentRestoreDurationMs: docRestoreVerification.restoreDurationMs,
        restoreDurationMs,
        endToEndDrillDurationMs: durationMs,
      },
      counts: dstSnap.counts,
      aggregates: dstSnap.aggregates,
      restoreDurationMs,
      durationMs,
      passed,
    };

    writeDrillReceiptAtomic(drillReceiptPath, drillReceipt);
    console.log(`\nMakbuz yazıldı: ${drillReceiptPath}`);

    if (!passed) {
      const reasons: string[] = [];
      if (!ledgerMatched) reasons.push(`şema defteri uyumsuz (${dstLedger} vs ${expectedLedger})`);
      if (!rlsMatched) reasons.push(`RLS tablo sayısı uyumsuz (${dstSnap.rlsTables}/${dstSnap.totalTables})`);
      if (!viewsMatched) {
        reasons.push(`security_invoker görünüm sayısı uyumsuz (${dstSnap.securityInvokerViews}/${dstSnap.totalViews})`);
      }
      if (!countsMatched) reasons.push(`satır sayısı farkı: ${countMismatches.join(", ")}`);
      if (!aggregatesMatched) reasons.push(`toplam farkı: ${aggregateMismatches.join(", ")}`);
      if (!documentsMatched) reasons.push("doküman kasası CAS geri yükleme doğrulaması başarısız");
      if (!disposableDropped) reasons.push(`harcanabilir DB (${disposableDb}) silinemedi`);
      if (rawRuntimeUrl !== "" && !runtimeRoleParityVerified) {
        reasons.push("mas_radar_app şema/rol paritesi doğrulanamadı");
      }
      throw new Error(`DR geri yükleme doğrulaması BAŞARISIZ: ${reasons.join("; ")}`);
    }

    console.log(
      `FAST RESTORE DRILL: PASS (RTO=${restoreDurationMs}ms · toplam=${durationMs}ms · ${dstLedger} · ${dstSnap.rlsTables} RLS tablo · ${docRestoreVerification.filesRestored} CAS dosya)`,
    );
  } finally {
    await sourcePool.end().catch(() => undefined);
    if (isolatedVaultTempDir && existsSync(isolatedVaultTempDir)) {
      try {
        rmSync(isolatedVaultTempDir, { recursive: true, force: true });
      } catch {
        /* best effort temp cleanup */
      }
    }
    if (disposableCreated && !disposableDropped) {
      try {
        dropDisposableLocalDb(disposableDb);
        console.log(`Harcanabilir DB temizlendi (finally): ${disposableDb}`);
      } catch (cleanupErr) {
        console.error(
          `Harcanabilir DB temizlenemedi (${disposableDb}): ${
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          }`,
        );
      }
    }
  }
}

const isDirectRun = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  runFastRestoreDrill().catch((err) => {
    console.error("FAST RESTORE DRILL FAIL:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
