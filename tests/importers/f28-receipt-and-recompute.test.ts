/**
 * F2.8 · İçeri Alım Makbuzu, Yapılandırılmış Türev Yeniden Hesaplama, Worker Kurtarma Zinciri
 * ve Standart Import V2 Sözleşme Dokümanı Parite Test Paketi.
 *
 * Kapsam:
 *  1. Sıfır Sessiz Satır Kaybı (`verifyZeroSilentRowLoss`):
 *     - Golden V2 (`55 = 52 + 3 + 0 + 0 + 0`), Adversarial V2, yalnız hazırlık (`stagedOnly`)
 *       ve negatif/bozuk satır farkı (`zeroSilentLoss = false`) doğrulamaları.
 *  2. CSG-05 Tarih Kesiti / Dönem Özeti (`extractWorkbookAsOfRange`, `extractWorkbookAsOfRangeFromBuffer`):
 *     - Golden V2 (`2026-01-01 → 2027-06-30`), Mac Excel `date1904` (`+1462` gün → `2026-11-30`),
 *       tarihsiz katalog kitabı ve bozuk ZIP tamponu davranışı.
 *  3. Etkilenen Ekranlar & KPI Kısayolları (`resolveAffectedScreens`):
 *     - Yazılan domain tablolarına göre `<= 3` tıklama (`maxClicksFromReceipt = 1`) kısayolları
 *       ve RBAC (`canSeeRoute`) filtrelemesi.
 *  4. 5 Adımlı Türev Yeniden Hesaplama & Worker Kurtarma Zinciri (`runPostImportRecomputeChain`,
 *     `recoverQueuedImportRecomputeJobs`, `syncUpdatedGeneratedPaymentInstances`):
 *     - Geçici hata/zaman aşımı durumunda ana V2 import korunur, hata sessizce yutulmaz,
 *       bağlantı parolaları maskelenir (`postgresql://<redacted>`), `background_jobs`
 *       (`read_model_refresh`) kuyruğuna kurtarma işi bırakılır ve sonraki adımlar çalışmaya devam eder.
 *     - Harcanabilir PostgreSQL 16 üzerinde gerçek kuyruk kurtarması (`queued -> running -> succeeded`),
 *       TDHP yönetim defteri + parça kârlılığı üretimi, idempotensi ve ikinci yüklemede güncellenen
 *       şablonların açık `generated` vade örneklerini senkronlarken `partial`/`paid` örneklere dokunmaması.
 *  5. `docs/standard-import-v2.md` Sözleşme Paritesi:
 *     - `17` sekme (`17_KREDI_LIMITLERI`), `200` kolon (`57` zorunlu, `37` enum) ve `56 / 2 / 131 / 11`
 *       kolon çözünürlük matrisiyle doküman metninin birebir uyumu.
 *
 * Güvenlik Kuralı: Yalnız harcanabilir sentetik veritabanına (`isDisposableDatabaseName === true`)
 * bağlanır; `mas_radar_dev` canlı veritabanına ASLA bağlanmaz.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DATA_SHEETS,
  META_SHEET,
  README_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
} from "@/lib/importers/v2/contract";
import { summarizeColumnResolutions } from "@/lib/importers/v2/domain-map";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  extractWorkbookAsOfRange,
  extractWorkbookAsOfRangeFromBuffer,
  loadWorkbookStagedSheets,
  recoverQueuedImportRecomputeJobs,
  resolveAffectedScreens,
  runPostImportRecomputeChain,
  verifyZeroSilentRowLoss,
} from "@/lib/importers/v2/recompute-receipt";
import { confirmImport, openWorkbook, sha256Hex } from "@/lib/importers/v2/service";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
} from "../../scripts/db/owner-url";
import {
  buildAdversarialV2WorkbookBuffer,
  buildCorruptWorkbookBuffer,
  buildDate1904V2WorkbookBuffer,
  buildGoldenTcmbRateSet,
  buildGoldenV2RowMap,
  buildGoldenV2WorkbookBuffer,
} from "../fixtures/pr-golden/generator";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

function resolveDisposableVerifyDbUrl(): string | null {
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  if (/\/mas_radar_dev(\?|$)/i.test(rawDb) || /\/mas_radar_dev(\?|$)/i.test(rawMig)) {
    return null;
  }
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (!isDisposableDatabaseName(databaseNameFromUrl(candidate))) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) {
      return null;
    }
  }
  return candidate;
}

const DISPOSABLE_DB_URL = resolveDisposableVerifyDbUrl();
const describePg = DISPOSABLE_DB_URL ? describe : describe.skip;

async function buildCatalogOnlyWorkbookBuffer(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet(README_SHEET).addRow(["MAS Nakit Radar — Tarihsiz Katalog Testi"]);
  const meta = wb.addWorksheet(META_SHEET);
  meta.addRow(["Anahtar", "Değer"]);
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  meta.addRow(["template_id", TEMPLATE_ID]);

  const prodSpec = DATA_SHEETS.find((s) => s.name === "10_URUNLER")!;
  const ws = wb.addWorksheet(prodSpec.name);
  ws.addRow(prodSpec.columns.map((c) => c.header));
  ws.addRow(
    prodSpec.columns.map((c) => {
      if (c.key === "external_id") return "CAT-ONLY-01";
      if (c.key === "urun_adi") return "Tarihsiz Katalog Ürünü";
      if (c.key === "para_birimi") return "TRY";
      if (c.key === "aktif") return "EVET";
      return null;
    }),
  );
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("F2.8 · Saf makbuz doğrulamaları (sıfır sessiz satır kaybı, CSG-05 asOf ve kısayollar)", () => {
  it("verifyZeroSilentRowLoss: Golden, staged-only ve negatif/kayıp satır vakalarını kesin ayırır", () => {
    const golden = verifyZeroSilentRowLoss({
      rowsStaged: 55,
      rowsMapped: 52,
      rowsNeedsReview: 3,
      rowsRejected: 0,
      rowsBlockedByParent: 0,
      rowsStagedOnly: 0,
    });
    expect(golden.zeroSilentLoss).toBe(true);
    expect(golden.accountedRows).toBe(55);
    expect(golden.unaccountedRows).toBe(0);
    expect(golden.formula).toBe("55 = 52 + 3 + 0 + 0 + 0");

    const stagedOnlyCase = verifyZeroSilentRowLoss({
      rowsStaged: 12,
      rowsMapped: 4,
      rowsNeedsReview: 2,
      rowsRejected: 1,
      rowsBlockedByParent: 2,
      rowsStagedOnly: 3,
    });
    expect(stagedOnlyCase.zeroSilentLoss).toBe(true);
    expect(stagedOnlyCase.unaccountedRows).toBe(0);

    // Negatif vaka 1: 1 satır sessizce düşmüş
    const silentDrop = verifyZeroSilentRowLoss({
      rowsStaged: 55,
      rowsMapped: 51,
      rowsNeedsReview: 3,
      rowsRejected: 0,
      rowsBlockedByParent: 0,
      rowsStagedOnly: 0,
    });
    expect(silentDrop.zeroSilentLoss).toBe(false);
    expect(silentDrop.unaccountedRows).toBe(1);

    // Negatif vaka 2: eksi sayaç manipülasyonu toplam tutsa bile reddedilir
    const negativeBucket = verifyZeroSilentRowLoss({
      rowsStaged: 10,
      rowsMapped: 11,
      rowsNeedsReview: -1,
      rowsRejected: 0,
      rowsBlockedByParent: 0,
      rowsStagedOnly: 0,
    });
    expect(negativeBucket.zeroSilentLoss).toBe(false);
  });

  it("extractWorkbookAsOfRange: Golden V2, Mac date1904 (+1462g) ve tarihsiz kitapları doğru özetler", async () => {
    const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const parsedGolden = parseWorkbook(golden.workbook);
    const asOfGolden = extractWorkbookAsOfRange(parsedGolden);

    expect(asOfGolden.minDate).toBe("2026-01-01");
    expect(asOfGolden.maxDate).toBe("2027-06-30");
    expect(asOfGolden.minPeriod).toBe("2026-01");
    expect(asOfGolden.maxPeriod).toBe("2027-06");
    expect(asOfGolden.datedRowCount).toBeGreaterThanOrEqual(30);
    expect(asOfGolden.label).toContain("2026-01-01 → 2027-06-30");

    // Mac Excel 1904 seri tarih kalkanı (`44894` -> `2026-11-30`, ASLA `2022-11-29` değil!)
    const mac1904 = await buildDate1904V2WorkbookBuffer();
    const asOfMac = await extractWorkbookAsOfRangeFromBuffer(mac1904.buffer);
    expect(asOfMac.minDate).toBe("2026-11-30");
    expect(asOfMac.maxDate).toBe("2026-11-30");
    expect(asOfMac.datedRowCount).toBe(2);

    // Tarihsiz katalog kitabı
    const catalogBuf = await buildCatalogOnlyWorkbookBuffer();
    const asOfCatalog = await extractWorkbookAsOfRangeFromBuffer(catalogBuf);
    expect(asOfCatalog.minDate).toBeNull();
    expect(asOfCatalog.maxDate).toBeNull();
    expect(asOfCatalog.datedRowCount).toBe(0);
    expect(asOfCatalog.label).toContain("Tarih kesiti yok");

    // Bozuk dosya tamponu -> fırlatmadan güvenli etiket döner
    const corruptBuf = buildCorruptWorkbookBuffer("invalid_magic");
    const asOfCorrupt = await extractWorkbookAsOfRangeFromBuffer(corruptBuf);
    expect(asOfCorrupt.minDate).toBeNull();
    expect(asOfCorrupt.label).toBe("Tarih kesiti okunamadı");
  });

  it("Adversarial V2 kitabında reddedilen tarihler asOf aralığını kirletmez", async () => {
    const adv = await buildAdversarialV2WorkbookBuffer();
    const opened = await openWorkbook(adv.buffer);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const parsed = parseWorkbook(opened.wb);
    const asOfAdv = extractWorkbookAsOfRange(parsed);
    // '01/02/03' gibi geçersiz tarih satırları rejected olduğu için ISO aralığına sızmaz
    for (const p of asOfAdv.distinctPeriods) {
      expect(p).toMatch(/^\d{4}-\d{2}$/);
    }
  });

  it("resolveAffectedScreens: değişen tablolara göre 1-tıklama KPI kısayolları üretir ve ilgisiz ekranları dışlar", () => {
    const scoped = resolveAffectedScreens(
      {
        payments: { inserted: 5, updated: 0 },
        machine_assets: { inserted: 2, updated: 0 },
        products: { inserted: 0, updated: 0 },
      },
      { role: "finance_manager" },
    );

    const hrefs = scoped.map((s) => s.href);
    expect(hrefs).toContain("/payments");
    expect(hrefs).toContain("/payments/items");
    expect(hrefs).toContain("/production/roi");
    expect(hrefs).toContain("/");
    expect(hrefs).not.toContain("/cashflow");
    expect(hrefs).not.toContain("/finance/ledger");
    expect(scoped.every((s) => s.maxClicksFromReceipt === 1)).toBe(true);

    // Tam 17 sekme yüklemesinde tüm ana KPI ekranları kapsanır
    const full = resolveAffectedScreens(
      {
        payments: { inserted: 5, updated: 0 },
        checks: { inserted: 4, updated: 0 },
        loans: { inserted: 2, updated: 0 },
        loan_installments: { inserted: 3, updated: 0 },
        cashflow_lines: { inserted: 4, updated: 0 },
        bank_accounts: { inserted: 4, updated: 0 },
        bank_transactions: { inserted: 4, updated: 0 },
        invoices: { inserted: 4, updated: 0 },
        orders: { inserted: 2, updated: 0 },
        products: { inserted: 3, updated: 0 },
        projects: { inserted: 2, updated: 0 },
        budget_lines: { inserted: 3, updated: 0 },
        fx_positions: { inserted: 3, updated: 0 },
        production_parts: { inserted: 2, updated: 0 },
        cost_model_items: { inserted: 3, updated: 0 },
        machine_assets: { inserted: 2, updated: 0 },
        credit_facilities: { inserted: 2, updated: 0 },
      },
      { role: "admin" },
    );
    const fullHrefs = full.map((s) => s.href);
    for (const expectedHref of [
      "/payments",
      "/cashflow",
      "/finance",
      "/finance/bank",
      "/finance/invoices",
      "/finance/ledger",
      "/production",
      "/production/costs",
      "/production/profitability",
      "/production/roi",
      "/",
    ]) {
      expect(fullHrefs).toContain(expectedHref);
    }
  });
});

describe("F2.8 · Yapılandırılmış türev yeniden hesaplama & hata/kuyruk kurtarma birimleri", () => {
  const dummyPool = {} as unknown as Pool;

  it("tüm tablolar değiştiğinde 5 türev adımı sırayla çalıştırır ve all_succeeded döner", async () => {
    const order: string[] = [];
    const summary = await runPostImportRecomputeChain({
      pool: dummyPool,
      workbookId: "00000000-0000-4000-8000-000000000001",
      actorId: "actor-1",
      todayISO: "2026-11-28",
      perTable: {
        payments: { inserted: 2, updated: 1 },
        cashflow_lines: { inserted: 3, updated: 0 },
        invoices: { inserted: 2, updated: 0 },
        cost_model_items: { inserted: 3, updated: 0 },
      },
      deps: {
        runPaymentWindow: async (_p, _wb, _t, _a, hadUpdates) => {
          order.push(`payment:${hadUpdates}`);
          return "payment ok";
        },
        runCashflowContinuity: async () => {
          order.push("continuity");
          return "continuity ok";
        },
        runManagementLedgerSync: async () => {
          order.push("ledger");
          return "ledger ok";
        },
        runPartProfitability: async () => {
          order.push("profitability");
          return "profitability ok";
        },
        runMetricSnapshots: async () => {
          order.push("snapshots");
          return "snapshots ok";
        },
      },
    });

    expect(order).toEqual([
      "payment:true",
      "continuity",
      "ledger",
      "profitability",
      "snapshots",
    ]);
    expect(summary.overallStatus).toBe("all_succeeded");
    expect(summary.succeededCount).toBe(5);
    expect(summary.queuedCount).toBe(0);
    expect(summary.failedUnqueuedCount).toBe(0);
  });

  it("ilgisiz tablo değişiminde yalnız metric_snapshots çalışır, diğer 4 adım skipped_not_applicable olur", async () => {
    const summary = await runPostImportRecomputeChain({
      pool: dummyPool,
      workbookId: "00000000-0000-4000-8000-000000000002",
      actorId: "actor-1",
      todayISO: "2026-11-28",
      perTable: {
        products: { inserted: 3, updated: 0 },
      },
      deps: {
        runMetricSnapshots: async () => "5 snapshot ok",
      },
    });

    expect(summary.overallStatus).toBe("all_succeeded");
    expect(summary.succeededCount).toBe(1);
    expect(summary.skippedCount).toBe(4);
    expect(summary.steps.find((s) => s.step === "metric_snapshots")?.status).toBe("succeeded");
  });

  it("negatif vaka: türev adım hata verirse sessizce yutmaz, parolayı maskeler, worker kuyruğuna atar ve kalan adımları tamamlar", async () => {
    const enqueuedSpecs: Array<{ step: string; dedupeKey: string; failureReason: string }> = [];

    const summary = await runPostImportRecomputeChain({
      pool: dummyPool,
      workbookId: "00000000-0000-4000-8000-000000000003",
      actorId: "actor-1",
      todayISO: "2026-11-28",
      perTable: {
        payments: { inserted: 5, updated: 0 },
        invoices: { inserted: 4, updated: 0 },
        production_parts: { inserted: 2, updated: 0 },
      },
      deps: {
        runPaymentWindow: async () => "24m ok",
        runManagementLedgerSync: async () => {
          throw new Error("connection timeout to postgresql://admin:topsecret123@127.0.0.1:5432/mas_db");
        },
        runPartProfitability: async () => {
          throw new Error("lock_timeout exceeded while computing profitability");
        },
        runMetricSnapshots: async () => "snapshots still refreshed",
        enqueueRecoveryJob: async (_p, spec) => {
          enqueuedSpecs.push({
            step: spec.step,
            dedupeKey: spec.dedupeKey,
            failureReason: spec.failureReason,
          });
          return { jobId: `job-for-${spec.step}`, created: true };
        },
      },
    });

    expect(summary.overallStatus).toBe("partial_queued_for_worker");
    expect(summary.succeededCount).toBe(2); // payment_window + metric_snapshots
    expect(summary.skippedCount).toBe(1); // cashflow_continuity
    expect(summary.queuedCount).toBe(2); // management_ledger_sync + part_profitability
    expect(summary.failedUnqueuedCount).toBe(0);

    const ledgerStep = summary.steps.find((s) => s.step === "management_ledger_sync")!;
    expect(ledgerStep.status).toBe("queued_for_worker");
    expect(ledgerStep.queuedJobId).toBe("job-for-management_ledger_sync");
    expect(ledgerStep.queuedJobType).toBe("read_model_refresh");
    expect(ledgerStep.error).toContain("postgresql://<redacted>");
    expect(ledgerStep.error).not.toContain("topsecret123");

    const snapStep = summary.steps.find((s) => s.step === "metric_snapshots")!;
    expect(snapStep.status).toBe("succeeded");
    expect(enqueuedSpecs).toHaveLength(2);
  });

  it("negatif vaka: hem türev adım hem kuyruk yazımı çökerse fırlatmadan failed_unqueued olarak raporlar", async () => {
    const summary = await runPostImportRecomputeChain({
      pool: dummyPool,
      workbookId: "00000000-0000-4000-8000-000000000004",
      actorId: "actor-1",
      todayISO: "2026-11-28",
      perTable: {
        payments: { inserted: 1, updated: 0 },
      },
      deps: {
        runPaymentWindow: async () => {
          throw new Error("PG connection terminated");
        },
        runMetricSnapshots: async () => "ok",
        enqueueRecoveryJob: async () => {
          throw new Error("PG pool unreachable for background_jobs");
        },
      },
    });

    expect(summary.overallStatus).toBe("degraded_unqueued");
    expect(summary.failedUnqueuedCount).toBe(1);
    const pw = summary.steps.find((s) => s.step === "payment_window")!;
    expect(pw.status).toBe("failed_unqueued");
    expect(pw.error).toContain("PG connection terminated");
    expect(pw.enqueueError).toContain("PG pool unreachable");
  });
});

describe("F2 Faz Kapısı · docs/standard-import-v2.md sözleşme senkronizasyonu", () => {
  it("doküman canlı contract.ts (17 sekme / 200 kolon) ve domain-map.ts (56/2/131/11) sayılarıyla birebir örtüşür", () => {
    const totalSheets = DATA_SHEETS.length;
    const totalCols = DATA_SHEETS.reduce((sum, s) => sum + s.columns.length, 0);
    const requiredCols = DATA_SHEETS.reduce(
      (sum, s) => sum + s.columns.filter((c) => c.required).length,
      0,
    );
    const enumCols = DATA_SHEETS.reduce(
      (sum, s) => sum + s.columns.filter((c) => c.type === "enum").length,
      0,
    );
    const resolution = summarizeColumnResolutions();

    expect(totalSheets).toBe(17);
    expect(totalCols).toBe(200);
    expect(requiredCols).toBe(57);
    expect(enumCols).toBe(37);
    expect(resolution.byStatus).toEqual({
      mapped_direct: 56,
      read_from_source: 2,
      supported_optional: 131,
      pending_resolution: 11,
    });

    const docPath = path.join(process.cwd(), "docs", "standard-import-v2.md");
    const doc = readFileSync(docPath, "utf8");

    expect(doc).toContain("17 veri sekmesi");
    expect(doc).toContain("17_KREDI_LIMITLERI");
    expect(doc).toContain("200 kolon");
    expect(doc).toContain("`57` zorunlu");
    expect(doc).toContain("`37` enum");
    expect(doc).toContain("`56`");
    expect(doc).toContain("`131`");
    expect(doc).toContain("`11`");
    expect(doc).toContain("cost_model_items");
    expect(doc).toContain("machine_roi_snapshots");
    expect(doc).toContain("date1904");
    expect(doc).toContain("verifyZeroSilentRowLoss");
    expect(doc).toContain("recompute-receipt.ts");

    // Eski bayat iddialar dokümanda kalmamış olmalı
    expect(doc).not.toContain("16 veri sayfası, 187 kolon");
    expect(doc).not.toContain("`15_MALIYET` domain tablosuna henüz bağlanmamıştır");
    expect(doc).not.toContain("Bu turda tamamlanmayanlar");
  });
});

describePg("F2.8 · Harcanabilir PostgreSQL 16 entegrasyon, worker kurtarma ve ikinci yükleme senkronu", () => {
  let pool: Pool;
  let actorId: string;

  const RESET_TABLES = [
    "background_jobs",
    "metric_snapshots",
    "management_journal_lines",
    "management_journal_entries",
    "part_profitability_runs",
    "machine_minute_allocations",
    "capacity_models",
    "machine_roi_snapshots",
    "machine_assets",
    "cost_model_items",
    "cost_models",
    "production_parts",
    "facility_movements",
    "credit_facilities",
    "fx_positions",
    "budget_lines",
    "budgets",
    "orders",
    "invoices",
    "products",
    "projects",
    "bank_transactions",
    "bank_accounts",
    "cash_accounts",
    "cashflow_lines",
    "cashflow_months",
    "loan_installments",
    "loans",
    "checks",
    "payment_instances",
    "payments",
    "import_external_keys",
    "mapping_reviews",
    "import_rows",
    "source_cells",
    "source_sheets",
    "source_workbooks",
  ];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DISPOSABLE_DB_URL!, max: 6 });
    const dbCheck = await pool.query<{ d: string }>("select current_database() as d");
    expect(isDisposableDatabaseName(dbCheck.rows[0]!.d)).toBe(true);

    await pool.query(`truncate ${RESET_TABLES.map((t) => `public.${t}`).join(", ")} cascade`);
    await pool.query("truncate public.parties, public.categories cascade");

    const userRes = await pool.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values ('f28_recompute_admin', 'DISABLED-NOT-A-CREDENTIAL', 'F2.8 Recompute Admin', 'admin', true, false)
       on conflict (username) do update set role = 'admin', is_active = true
       returning id::text as id`,
    );
    actorId = userRes.rows[0]!.id;

    // Golden TCMB kurları (USD=30, EUR=33, GBP=38 — fx_rate_snapshots salt-ekleme tablodur)
    const rates = buildGoldenTcmbRateSet().complete;
    for (const r of rates) {
      await pool.query(
        `insert into public.fx_rate_snapshots (rate_date, base_currency, quote_currency, rate, source, source_ref)
         select $1::date, $2, 'TRY', $3::numeric, 'tcmb', $4
          where not exists (
            select 1 from public.fx_rate_snapshots
             where rate_date = $1::date and base_currency = $2 and quote_currency = 'TRY'
          )`,
        [r.rateDate, r.currency, r.rateTry, r.source],
      );
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) {
      await pool.query("alter table public.fx_rate_snapshots disable trigger user").catch(() => undefined);
      await pool.query("truncate public.fx_rate_snapshots").catch(() => undefined);
      await pool.query("alter table public.fx_rate_snapshots enable trigger user").catch(() => undefined);
      await pool.end();
    }
  });

  it(
    "yarım kalan türev hesaplamalar background_jobs kuyruğuna düşer, ana import korunur ve worker çalıştığında güvenle tamamlanır",
    async () => {
      const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
      const expectedSha = sha256Hex(golden.buffer);

      const committed = await confirmImport(
        pool,
        golden.buffer,
        "golden-f28.xlsx",
        actorId,
        expectedSha,
        { role: "admin" },
      );
      expect(committed.ok).toBe(true);
      if (!committed.ok) return;

      const wbId = committed.outcome.workbookId;
      const res = committed.outcome.result;

      const zrl = verifyZeroSilentRowLoss({
        rowsStaged: res.rowsStaged,
        rowsMapped: res.rowsMapped,
        rowsNeedsReview: res.rowsNeedsReview,
        rowsRejected: res.rowsRejected,
        rowsBlockedByParent: res.rowsBlockedByParent,
        rowsStagedOnly: res.rowsStagedOnly,
      });
      expect(zrl.zeroSilentLoss).toBe(true);
      expect(zrl.rowsStaged).toBe(55);
      expect(zrl.rowsMapped).toBe(52);
      expect(zrl.rowsNeedsReview).toBe(3);

      const stagedSheets = await loadWorkbookStagedSheets(pool, wbId);
      expect(stagedSheets).toHaveLength(17);
      expect(stagedSheets[0]?.sheetName).toBe("01_ODEMELER");
      expect(stagedSheets[0]?.href).toMatch(
        new RegExp(`^/data/imports/${wbId}/sheets/[0-9a-f-]{36}$`),
      );

      // Geçici hata simülasyonu: management_ledger_sync ve part_profitability ilk turda zaman aşımı fırlatır
      const chain = await runPostImportRecomputeChain({
        pool,
        workbookId: wbId,
        perTable: res.perTable,
        actorId,
        todayISO: "2026-11-28",
        deps: {
          runManagementLedgerSync: async () => {
            throw new Error("statement timeout during rebuildOrSyncManagementLedger");
          },
          runPartProfitability: async () => {
            throw new Error("transient connection reset during recalculateActivePartProfitability");
          },
        },
      });

      expect(chain.overallStatus).toBe("partial_queued_for_worker");
      expect(chain.succeededCount).toBe(3); // payment_window, cashflow_continuity, metric_snapshots
      expect(chain.queuedCount).toBe(2);

      // 1) Ana V2 import verileri eksiksiz duruyor olmalı
      const payCount = await pool.query<{ n: number }>("select count(*)::int as n from public.payments");
      expect(payCount.rows[0]!.n).toBe(5);
      const roiSnapCount = await pool.query<{ n: number }>(
        "select count(*)::int as n from public.machine_roi_snapshots",
      );
      expect(roiSnapCount.rows[0]!.n).toBe(2);

      // 2) payment_window ve metric_snapshots gerçek veritabanında tamamlanmış olmalı
      const instCount = await pool.query<{ n: number }>(
        "select count(*)::int as n from public.payment_instances",
      );
      expect(instCount.rows[0]!.n).toBeGreaterThan(0);
      const snapCount = await pool.query<{ n: number }>(
        "select count(*)::int as n from public.metric_snapshots where snapshot_date = '2026-11-28'",
      );
      expect(snapCount.rows[0]!.n).toBeGreaterThan(0);

      // 3) background_jobs içinde 2 adet bekleyen read_model_refresh kurtarma işi ve audit kaydı bulunmalı
      const queuedJobs = await pool.query<{
        id: string;
        status: string;
        failed_step: string;
      }>(
        `select id::text as id, status, payload->>'failedStep' as failed_step
           from public.background_jobs
          where job_type = 'read_model_refresh'
            and payload->>'source' = 'import_v2_recompute_fallback'
          order by priority asc`,
      );
      expect(queuedJobs.rows).toHaveLength(2);
      expect(queuedJobs.rows.map((r) => r.status)).toEqual(["queued", "queued"]);
      expect(queuedJobs.rows.map((r) => r.failed_step)).toEqual([
        "management_ledger_sync",
        "part_profitability",
      ]);

      // 4) Arka plan işçisi (worker) çalıştığında yarım kalan iki türev iş de gerçek motorlarla tamamlanır
      const recovered = await recoverQueuedImportRecomputeJobs(pool, actorId);
      expect(recovered.processedCount).toBe(2);
      expect(recovered.succeededCount).toBe(2);
      expect(recovered.failedCount).toBe(0);
      expect(recovered.recoveredSteps).toEqual([
        "management_ledger_sync",
        "part_profitability",
      ]);

      const postJobs = await pool.query<{ status: string; task: string }>(
        `select status, result->>'task' as task
           from public.background_jobs
          where job_type = 'read_model_refresh'
            and payload->>'source' = 'import_v2_recompute_fallback'`,
      );
      expect(postJobs.rows.every((r) => r.status === "succeeded")).toBe(true);
      expect(postJobs.rows.every((r) => r.task === "import_v2.recompute_recovery")).toBe(true);

      const journalCount = await pool.query<{ n: number }>(
        "select count(*)::int as n from public.management_journal_entries where status = 'posted'",
      );
      expect(journalCount.rows[0]!.n).toBeGreaterThan(0);

      const profRunCount = await pool.query<{ n: number }>(
        "select count(*)::int as n from public.part_profitability_runs",
      );
      expect(profRunCount.rows[0]!.n).toBeGreaterThanOrEqual(2);

      // 5) Worker tekrar çalıştığında kuyruk boştur ve kopya yevmiye fişi üretmez
      const journalBeforeReplay = journalCount.rows[0]!.n;
      const secondWorkerPass = await recoverQueuedImportRecomputeJobs(pool, actorId);
      expect(secondWorkerPass.processedCount).toBe(0);
      const journalAfterReplay = await pool.query<{ n: number }>(
        "select count(*)::int as n from public.management_journal_entries where status = 'posted'",
      );
      expect(journalAfterReplay.rows[0]!.n).toBe(journalBeforeReplay);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "ikinci V2 yüklemesinde güncellenen tutarlar açık generated payment_instances ve ROI snapshot'ı günceller; kısmi ödenmiş örneklere dokunmaz",
    async () => {
      // PR-ODM-EOM-31 (FABRİKA KİRA) Kasım 2026 vade örneğini kısmi ödenmiş ('partial', paid_amount = 20000) yapalım -> ASLA ezilmemeli!
      const partialSetup = await pool.query<{ id: string }>(
        `update public.payment_instances pi
            set status = 'partial',
                paid_amount = 20000
           from public.payments p
          where pi.payment_id = p.id
            and p.name like 'FABRİKA KİRA%'
            and pi.instance_month = '2026-11-01'::date
          returning pi.id::text as id`,
      );
      expect(partialSetup.rowCount).toBe(1);

      // İkinci V2 yüklemesi: PR-ODM-G03-30K (30.000 -> 42.500), PR-ODM-EOM-31 (50.000 -> 55.000),
      // PR-MKN-G09-FULL aylik_gelir (5.000 -> 6.000 => net 36.000 TRY, %30 ROI)
      const baseRows = buildGoldenV2RowMap();
      const updatedPayments = baseRows["01_ODEMELER"].map((r) => {
        if (r.external_id === "PR-ODM-G03-30K") return { ...r, tutar: 42500 };
        if (r.external_id === "PR-ODM-EOM-31") return { ...r, tutar: 55000 };
        return r;
      });
      const updatedMachines = baseRows["16_MAKINE_ROI"].map((r) =>
        r.external_id === "PR-MKN-G09-FULL" ? { ...r, aylik_gelir: 6000 } : r,
      );

      const secondWb = await buildGoldenV2WorkbookBuffer({
        mode: "17_sheets_200_cols",
        rowOverrides: {
          "01_ODEMELER": updatedPayments,
          "16_MAKINE_ROI": updatedMachines,
        },
      });

      const committed2 = await confirmImport(
        pool,
        secondWb.buffer,
        "golden-f28-v2-update.xlsx",
        actorId,
        sha256Hex(secondWb.buffer),
        { role: "admin" },
      );
      expect(committed2.ok).toBe(true);
      if (!committed2.ok) return;

      const chain2 = await runPostImportRecomputeChain({
        pool,
        workbookId: committed2.outcome.workbookId,
        perTable: committed2.outcome.result.perTable,
        actorId,
        todayISO: "2026-11-28",
      });
      expect(chain2.overallStatus).toBe("all_succeeded");

      // Açık generated örnek (PR-ODM-G03-30K) 42.500 TRY olarak güncellenmiş olmalı
      const g03Inst = await pool.query<{ amount: string; status: string }>(
        `select pi.amount::text as amount, pi.status
           from public.payment_instances pi
           join public.payments p on p.id = pi.payment_id
          where p.name like 'TEDARİKÇİ ÇELİK%'`,
      );
      expect(g03Inst.rowCount).toBe(1);
      expect(Number(g03Inst.rows[0]!.amount)).toBe(42500);

      // Kısmi ödenmiş örnek (FABRİKA KİRA 2026-11) Flag, Never Mutate gereği 50.000 TRY ve paid_amount=20000 kalmalı,
      // ancak aynı şablonun açık gelecek örneği (2026-12) 55.000 TRY olarak güncellenmeli!
      const rentNov = await pool.query<{ amount: string; paid_amount: string; status: string }>(
        `select pi.amount::text as amount, pi.paid_amount::text as paid_amount, pi.status
           from public.payment_instances pi
           join public.payments p on p.id = pi.payment_id
          where p.name like 'FABRİKA KİRA%'
            and pi.instance_month = '2026-11-01'::date`,
      );
      expect(rentNov.rowCount).toBe(1);
      expect(Number(rentNov.rows[0]!.amount)).toBe(50000);
      expect(Number(rentNov.rows[0]!.paid_amount)).toBe(20000);
      expect(rentNov.rows[0]!.status).toBe("partial");

      const rentDec = await pool.query<{ amount: string; status: string }>(
        `select pi.amount::text as amount, pi.status
           from public.payment_instances pi
           join public.payments p on p.id = pi.payment_id
          where p.name like 'FABRİKA KİRA%'
            and pi.instance_month = '2026-12-01'::date`,
      );
      expect(rentDec.rowCount).toBe(1);
      expect(Number(rentDec.rows[0]!.amount)).toBe(55000);

      // Audit kaydı yazılmış olmalı
      const syncAudits = await pool.query<{ n: number }>(
        `select count(*)::int as n
           from public.audit_logs
          where action = 'sync_generated_instance_from_import'`,
      );
      expect(syncAudits.rows[0]!.n).toBeGreaterThanOrEqual(1);

      // Makine ROI snapshot kopya üretmeden 36.000 TRY net (%30 ROI) olarak güncellenmiş olmalı
      const roiCheck = await pool.query<{
        total_snaps: number;
        annual_rev: string;
        annual_net: string;
      }>(
        `select (select count(*)::int from public.machine_roi_snapshots) as total_snaps,
                s.revenue::text as annual_rev,
                s.net_after_tax::text as annual_net
           from public.machine_roi_snapshots s
           join public.machine_assets m on m.id = s.machine_asset_id
          where m.name like 'AWEA CNC%'`,
      );
      expect(roiCheck.rows[0]!.total_snaps).toBe(2);
      expect(Number(roiCheck.rows[0]!.annual_rev)).toBe(72000);
      expect(Number(roiCheck.rows[0]!.annual_net)).toBe(36000);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});
