/**
 * F9.2 — Yedekleme, Bağımsız Fiziksel Hedef (`off-device`), Checksum Fail-Closed,
 * Retention (`sole_verified_backup_protected`) ve DB + Doküman Kasası (CAS) İzole Geri Yükleme
 * Birim & Hata Enjeksiyon Test Paketi.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { storeFile } from "@/lib/documents/storage";
import { resolveDailyBackupConfig } from "../../scripts/ops/backup-daily";
import {
  DEFAULT_RETENTION,
  archiveDocumentVault,
  classifyOffDeviceTarget,
  executePrune,
  listDumps,
  planPrune,
  sha256OfFile,
  writeSha256Sidecar,
  writeStage07Receipt,
  type RetentionPolicy,
  type Stage07Receipt,
} from "../../scripts/ops/backup-lib";
import { assertSourceBackupChecksumsIntact } from "../../scripts/ops/offdevice-copy";
import { decideUsbPhysicalVolume } from "../../scripts/ops/offdevice-topology";
import { verifyOffDeviceBackup } from "../../scripts/ops/verify-offdevice-backup";
import { restoreAndVerifyDocumentVaultArchive } from "../../scripts/ops/verify-restore-drill-fast";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function sampleStage07Receipt(
  dumpPath: string,
  bytes: number,
  sha256: string,
  docOpts: {
    archivePath?: string | null;
    archiveSha256?: string | null;
    manifestPath?: string | null;
    fileCount?: number;
  } = {},
): Stage07Receipt {
  return {
    receiptKind: "mas-stage07-backup-receipt-v1",
    timestamp: "2026-11-28T08:00:00.000Z",
    source_db: "mas_radar_dev",
    system_identifier: "7000000000000000999",
    git_sha: "66c883dc884c438ecbde8fc331bd0471087c0f33",
    schema_ledger: "125/0125",
    file_size: bytes,
    sha256,
    pg_version: "PostgreSQL 16.14",
    pg_dump_version: "pg_dump (PostgreSQL) 16.14",
    git_branch: "release/production-readiness-2026-11-28",
    git_tree_clean: true,
    dump_path: dumpPath,
    strict_receipt_path: null,
    strict_receipt_sha256: null,
    data_class: "REAL_READ_ONLY",
    documents_archive_path: docOpts.archivePath ?? null,
    documents_archive_sha256: docOpts.archiveSha256 ?? null,
    documents_manifest_path: docOpts.manifestPath ?? null,
    documents_file_count: docOpts.fileCount ?? 0,
  };
}

describe("F9.2 — Günlük yedek doküman kasası yolu (storage.ts paritesi) ve bağımsız fiziksel disk kalkanı", () => {
  it("resolveDailyBackupConfig varsayılan olarak data/documents (CAS kökü) ve MAS_DOCUMENT_ROOT sırasını izler", () => {
    const fakeRepo = makeTempDir("mas-f92-cfg-");
    mkdirSync(path.join(fakeRepo, "data", "documents"), { recursive: true });

    const defaultCfg = resolveDailyBackupConfig({}, {}, fakeRepo);
    expect(defaultCfg.documentStorageDir).toBe(path.join(fakeRepo, "data", "documents"));

    const rootFallbackCfg = resolveDailyBackupConfig(
      {},
      { MAS_DOCUMENT_ROOT: path.join(fakeRepo, "custom-doc-root") },
      fakeRepo,
    );
    expect(rootFallbackCfg.documentStorageDir).toBe(path.join(fakeRepo, "custom-doc-root"));

    const primaryOverrideCfg = resolveDailyBackupConfig(
      { MAS_DOCUMENT_STORAGE_DIR: path.join(fakeRepo, "primary-doc-dir") },
      { MAS_DOCUMENT_ROOT: path.join(fakeRepo, "custom-doc-root") },
      fakeRepo,
    );
    expect(primaryOverrideCfg.documentStorageDir).toBe(path.join(fakeRepo, "primary-doc-dir"));
  });

  it("aynı fiziksel diskteki ikinci klasörü (C:\\...) ve aynı disk üzerindeki farklı bölümü off-device olarak reddeder; sahte .offdevice.json üretmez", () => {
    const rootTmp = makeTempDir("mas-f92-same-disk-");
    const sourceDir = path.join(rootTmp, "backups");
    const fakeOffDeviceDir = path.join(rootTmp, "fake-c-drive-offdevice");
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(fakeOffDeviceDir, { recursive: true });

    const dumpPath = path.join(sourceDir, "daily-2026-11-28T04-00-00-000Z.dump");
    writeFileSync(dumpPath, "PGDMP-SYNTHETIC-PAYLOAD-FOR-STANDIN-REJECTION", "utf8");
    writeSha256Sidecar(dumpPath);

    const sameVolClass = classifyOffDeviceTarget(fakeOffDeviceDir, sourceDir);
    expect(sameVolClass.kind).toBe("LOCAL_STANDIN");
    expect(sameVolClass.sameVolumeAsSource).toBe(true);
    expect(sameVolClass.offDeviceSatisfied).toBe(false);

    // Aynı fiziksel disk (diskNumber=0) üzerinde farklı sürücü harfi (ör. E:\ bölümü) de reddedilir.
    const samePhysicalPartitionDecision = decideUsbPhysicalVolume({
      driveType: 3,
      targetRoot: "e:\\",
      sourceRoot: "c:\\",
      sameVolumeAsSource: false,
      targetDisk: {
        diskNumber: 0,
        busType: "RAID",
        isBoot: true,
        isSystem: true,
        operationalStatus: "Online",
        friendlyName: "Internal NVMe/RAID Disk 0",
      },
      sourceDisk: {
        diskNumber: 0,
        busType: "RAID",
        isBoot: true,
        isSystem: true,
        operationalStatus: "Online",
        friendlyName: "Internal NVMe/RAID Disk 0",
      },
    });
    expect(samePhysicalPartitionDecision.cleanupGrade).toBe(false);
    expect(samePhysicalPartitionDecision.blockers.join(" ")).toContain("AYNI fiziksel diskte");

    // CLI subprocess: offdevice-copy.ts aynı C:\ diskindeki farklı klasöre kopya almaz ve .offdevice.json yazmaz.
    let exitCode = 0;
    let stderrText = "";
    try {
      execFileSync(
        process.execPath,
        ["--import", "tsx", "scripts/ops/offdevice-copy.ts", "--dump", dumpPath],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            MAS_BACKUP_DIR: sourceDir,
            MAS_OFFDEVICE_BACKUP_DIR: fakeOffDeviceDir,
          },
          encoding: "utf8",
          stdio: "pipe",
          timeout: SUBPROCESS_TEST_TIMEOUT_MS,
        },
      );
    } catch (err) {
      const e = err as { status?: number; stderr?: string; message?: string };
      exitCode = e.status ?? 1;
      stderrText = `${e.stderr ?? ""}${e.message ?? ""}`;
    }

    expect(exitCode).toBe(1);
    expect(stderrText).toContain("fiziksel olarak ayrı bir aygıt değil");
    expect(existsSync(path.join(fakeOffDeviceDir, path.basename(dumpPath)))).toBe(false);
    expect(existsSync(path.join(fakeOffDeviceDir, `${path.basename(dumpPath)}.offdevice.json`))).toBe(false);
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});

describe("F9.2 — Bozuk checksum'lı .dump ve bozuk CAS belgesinin fail-closed reddi", () => {
  const mockTocOk = () => ({
    restoreListable: true as const,
    tocEntryCount: 2358,
    criticalTablesPresent: {
      paymentInstances: true,
      payments: true,
      auditLogs: true,
      schemaMigrations: true,
    },
  });

  it("disk üzerinde bit-flip uğramış .dump dosyasını hem verifyOffDeviceBackup hem assertSourceBackupChecksumsIntact fail-closed reddeder", () => {
    const now = new Date("2026-11-28T10:00:00.000Z");
    const backupDir = makeTempDir("mas-f92-corrupt-dump-");
    const dumpPath = path.join(backupDir, "daily-2026-11-28T08-00-00-000Z.dump");
    const originalBytes = Buffer.from("PGDMP-INTACT-PAYLOAD-BEFORE-BITROT-0123456789", "utf8");
    writeFileSync(dumpPath, originalBytes);
    const originalSha = sha256OfFile(dumpPath);
    writeSha256Sidecar(dumpPath, originalSha);
    writeStage07Receipt(`${dumpPath}.stage07.json`, sampleStage07Receipt(dumpPath, originalBytes.length, originalSha));

    // Sağlam durumda doğrulama geçer
    expect(() => assertSourceBackupChecksumsIntact(dumpPath)).not.toThrow();
    const cleanReport = verifyOffDeviceBackup({
      localBackupDir: backupDir,
      offDeviceBackupDir: "",
      verifyList: mockTocOk,
      now,
    });
    expect(cleanReport.ok).toBe(true);

    // Aynı boyutta tek bayt bozulma (bit-flip) enjekte et
    const corrupted = Buffer.from(originalBytes);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
    writeFileSync(dumpPath, corrupted);

    expect(() => assertSourceBackupChecksumsIntact(dumpPath)).toThrow(/SHA-256 özeti/);

    const corruptReport = verifyOffDeviceBackup({
      localBackupDir: backupDir,
      offDeviceBackupDir: "",
      verifyList: mockTocOk,
      now,
    });
    expect(corruptReport.ok).toBe(false);
    expect(corruptReport.offDeviceGateStatus).toBe("BLOCKED");
    expect(corruptReport.errors.some((e) => e.includes(".sha256") || e.includes("Stage-07"))).toBe(true);
  });

  it("doküman kasası arşivi (-documents.tar.gz) bozulduğunda veya geri yüklenen CAS dosyası DB attachment SHA-256 ile uyuşmadığında fail-closed reddeder", () => {
    const now = new Date("2026-11-28T10:00:00.000Z");
    const rootTmp = makeTempDir("mas-f92-corrupt-cas-");
    const sourceVaultDir = path.join(rootTmp, "source-vault");
    const backupDir = path.join(rootTmp, "backups");
    const restoreVaultDir = path.join(rootTmp, "restored-vault");
    mkdirSync(sourceVaultDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });

    // Gerçek CAS depolama katmanıyla (storeFile) belge yaz
    const prevEnv = process.env.MAS_DOCUMENT_STORAGE_DIR;
    let storedPdf: ReturnType<typeof storeFile>;
    let storedCsv: ReturnType<typeof storeFile>;
    try {
      process.env.MAS_DOCUMENT_STORAGE_DIR = sourceVaultDir;
      storedPdf = storeFile(Buffer.from("%PDF-1.7\nMAS SENTETIK DEKONT #101\n%%EOF\n", "utf8"), "pdf");
      storedCsv = storeFile(Buffer.from("tarih,tutar,para_birimi\n2026-11-28,125000.00,TRY\n", "utf8"), "csv");
    } finally {
      if (prevEnv === undefined) delete process.env.MAS_DOCUMENT_STORAGE_DIR;
      else process.env.MAS_DOCUMENT_STORAGE_DIR = prevEnv;
    }

    const dumpPath = path.join(backupDir, "daily-2026-11-28T08-30-00-000Z.dump");
    const dumpPayload = Buffer.from("PGDMP-WITH-COMPANION-VAULT-ARCHIVE", "utf8");
    writeFileSync(dumpPath, dumpPayload);
    const dumpSha = sha256OfFile(dumpPath);
    const vaultArchive = archiveDocumentVault(sourceVaultDir, dumpPath);
    writeSha256Sidecar(dumpPath, dumpSha);
    writeStage07Receipt(
      `${dumpPath}.stage07.json`,
      sampleStage07Receipt(dumpPath, dumpPayload.length, dumpSha, {
        archivePath: vaultArchive.archivePath,
        archiveSha256: vaultArchive.archiveSha256,
        manifestPath: vaultArchive.manifestPath,
        fileCount: vaultArchive.fileCount,
      }),
    );

    // 1) Pozitif DB + Doküman Kasası geri yükleme ve CAS SHA-256 doğrulaması
    const restoredOk = restoreAndVerifyDocumentVaultArchive({
      archivePath: vaultArchive.archivePath,
      manifestPath: vaultArchive.manifestPath,
      targetVaultDir: restoreVaultDir,
      expectedDbAttachments: [
        {
          storage_path: storedPdf.storagePath,
          file_sha256: storedPdf.sha256,
          byte_size: storedPdf.byteSize,
        },
        {
          storage_path: storedCsv.storagePath,
          file_sha256: storedCsv.sha256,
          byte_size: storedCsv.byteSize,
        },
      ],
    });
    expect(restoredOk.filesRestored).toBe(2);
    expect(restoredOk.allManifestHashesMatched).toBe(true);
    expect(restoredOk.casReadBackVerifiedCount).toBe(2);
    expect(restoredOk.dbAttachmentsPresentInVault).toBe(2);
    expect(restoredOk.dbAttachmentsShaMatched).toBe(true);

    // 2) Negatif A: Veritabanı attachment kaydı farklı SHA-256 bekliyorsa (bozuk/uyumsuz CAS) fail-closed reddedilir
    const mismatchVaultDir = path.join(rootTmp, "mismatch-vault");
    expect(() =>
      restoreAndVerifyDocumentVaultArchive({
        archivePath: vaultArchive.archivePath,
        manifestPath: vaultArchive.manifestPath,
        targetVaultDir: mismatchVaultDir,
        expectedDbAttachments: [
          {
            storage_path: storedPdf.storagePath,
            file_sha256: "f".repeat(64),
            byte_size: storedPdf.byteSize,
          },
        ],
      }),
    ).toThrow(/uyuşmuyor/);

    // 3) Negatif B: Veritabanında referans verilen CAS dosyası arşivde yoksa fail-closed reddedilir
    const missingRefVaultDir = path.join(rootTmp, "missing-ref-vault");
    expect(() =>
      restoreAndVerifyDocumentVaultArchive({
        archivePath: vaultArchive.archivePath,
        manifestPath: vaultArchive.manifestPath,
        targetVaultDir: missingRefVaultDir,
        expectedDbAttachments: [
          {
            storage_path: `aa/bb/${"a".repeat(64)}.pdf`,
            file_sha256: "a".repeat(64),
            byte_size: 128,
          },
        ],
      }),
    ).toThrow(/eksik/);

    // 4) Negatif C: -documents.tar.gz arşivinde tek bayt bozulma hem restore hem verifyOffDeviceBackup'ı düşürür
    const archiveBytes = readFileSync(vaultArchive.archivePath);
    const tamperedArchive = Buffer.from(archiveBytes);
    tamperedArchive[tamperedArchive.length - 4] = tamperedArchive[tamperedArchive.length - 4]! ^ 0xff;
    writeFileSync(vaultArchive.archivePath, tamperedArchive);

    expect(() =>
      restoreAndVerifyDocumentVaultArchive({
        archivePath: vaultArchive.archivePath,
        manifestPath: vaultArchive.manifestPath,
        targetVaultDir: path.join(rootTmp, "tampered-vault"),
      }),
    ).toThrow(/bütünlük doğrulaması başarısız/);

    const verifyAfterTamper = verifyOffDeviceBackup({
      localBackupDir: backupDir,
      offDeviceBackupDir: "",
      verifyList: mockTocOk,
      now,
    });
    expect(verifyAfterTamper.ok).toBe(false);
    expect(verifyAfterTamper.errors.some((e) => e.includes("Doküman kasası"))).toBe(true);
  });
});

describe("F9.2 — Retention ve tek doğrulanmış yedeğin korunması (sole_verified_backup_protected)", () => {
  it("tüm kovalar doğrulanmamış yeni yedeklerle dolsa veya yaş sınırı aşılsa dahi tek doğrulanmış yedeği ve doküman eşlikçilerini ASLA silmez", () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const backupDir = makeTempDir("mas-f92-retention-sole-");
    const vaultDir = makeTempDir("mas-f92-retention-vault-");
    writeFileSync(path.join(vaultDir, "voucher.csv"), "id,amount\n1,5000\n", "utf8");

    const soleVerifiedDump = path.join(backupDir, "daily-2026-06-01T03-00-00-000Z.dump");
    const newerUnverified1 = path.join(backupDir, "daily-2026-11-26T03-00-00-000Z.dump");
    const olderUnverified2 = path.join(backupDir, "daily-2026-04-01T03-00-00-000Z.dump");

    writeFileSync(soleVerifiedDump, "VERIFIED-SOLE-BACKUP", "utf8");
    writeSha256Sidecar(soleVerifiedDump);
    const soleDocArchive = archiveDocumentVault(vaultDir, soleVerifiedDump);

    writeFileSync(newerUnverified1, "UNVERIFIED-NEWER", "utf8");
    writeFileSync(olderUnverified2, "UNVERIFIED-OLDEST", "utf8");

    for (const [p, iso] of [
      [soleVerifiedDump, "2026-06-01T03:00:00.000Z"],
      [newerUnverified1, "2026-11-26T03:00:00.000Z"],
      [olderUnverified2, "2026-04-01T03:00:00.000Z"],
    ] as const) {
      const dt = new Date(iso);
      utimesSync(p, dt, dt);
    }

    const strictSingleSlotPolicy: RetentionPolicy = {
      ...DEFAULT_RETENTION,
      daily: 1,
      weekly: 1,
      monthly: 1,
      minAgeHours: 24,
    };

    const plan = planPrune(listDumps(backupDir), strictSingleSlotPolicy, now);
    const soleDecision = plan.decisions.find((d) => d.entry.fullPath === soleVerifiedDump);
    expect(soleDecision).toBeDefined();
    expect(soleDecision!.keep).toBe(true);
    expect(soleDecision!.reason).toBe("sole_verified_backup_protected");

    const exec = executePrune(plan);
    expect(exec.deletedDumps).toEqual([olderUnverified2]);
    expect(existsSync(soleVerifiedDump)).toBe(true);
    expect(existsSync(`${soleVerifiedDump}.sha256`)).toBe(true);
    expect(existsSync(soleDocArchive.archivePath)).toBe(true);
    expect(existsSync(soleDocArchive.manifestPath)).toBe(true);
  });
});
