/**
 * F2.6 · Kapasite ve Maliyet Eşleme — Kanonik Doğrulama Test Paketi
 *
 * Kapsam:
 *  - Golden V2 (`10_URUNLER`, `14_KAPASITE`, `15_MALIYET`) + `G08` oracle mutabakatı:
 *    - `600` kullanılabilir makine dakikası (`10 saat × 60 × %100`), `450` gereken dakika -> `%75` (`0.75`) doluluk ve `150` boş dakika
 *    - Normal maliyet modeli: `9.000 TRY / 600 dk = 15,0000 TRY/dk` birim başabaş
 *    - Mesaili maliyet modeli: `11.200 TRY / 840 dk = 13,3333 TRY/dk` birim başabaş (`mesaili_iyilestiriyor`)
 *    - Parça kârlılığı (`part_profitability_runs`): `MAS-FL-100` (`4.500` maliyet, `7.500` gelir, `3.000` katkı) ve `MAS-ML-200` (`2.250` maliyet, `6.000` gelir, `3.750` katkı) yükleme biter bitmez otomatik hazır!
 *  - `FND-05`: `loadCatalogProducts` üzerinden `10_URUNLER` `unit_cost`, `unit_price`, `currency` okuması (`MAS-KP-300` `NULL` maliyet `null` kalır, `0` olmaz).
 *  - `DEC-F04-04`:
 *    - Kanonik kategori sözlüğü (`CANONICAL_V2_COST_CATEGORIES`) dışında gelen bilinmeyen maliyet kategorisi `unknown_cost_category` (`medium`) incelemesine düşer (`verifyPreviewCommitParity` ile `dryRun === write` paritesi).
 *    - Kursuz yabancı para (`USD`) maliyet kalemi ASLA `1:1` TRY toplamına katılmaz (`unrated_foreign_cost_item` incelemesi + breakdown `missingFxRate: true`, `amount: null`); TCMB kuru eklendiğinde (`fx_rate_snapshots`) gerçek TRY karşılığıyla toplama girer.
 *  - `BOŞ ≠ SIFIR`: `NULL` operasyon süresi veya `NULL` satış fiyatı asla `0` sayılmaz (`confidence = 'needs_review'`, `null` maliyet/marj korunur).
 *  - Doğal anahtarlı (kodsuz) yeniden yükleme + 2. geçiş idempotency ve `mas_radar_finance_manager` RLS uyumu.
 *
 * Güvenlik Kuralı: Yalnız harcanabilir sentetik veritabanına (`isDisposableDatabaseName === true`, ör. `mas_radar_f26_verify`) bağlanır;
 * `mas_radar_dev` canlı veritabanına ASLA bağlanmaz.
 */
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
  sheetByName,
} from "@/lib/importers/v2/contract";
import {
  CANONICAL_V2_COST_CATEGORIES,
  mapWorkbook,
  resolveCanonicalCostCategory,
} from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  confirmImport,
  openWorkbook,
  previewImport,
  sha256Hex,
  verifyPreviewCommitParity,
} from "@/lib/importers/v2/service";
import {
  loadCapacityDemand,
  loadCapacityModels,
  loadCatalogProducts,
  loadCostBreakdown,
  loadCostModels,
  loadMachineMinuteAllocations,
  loadPartProfitability,
  recalculateActivePartProfitability,
  recomputeCostModelRollup,
} from "@/lib/production/engine";
import { compareScenarios } from "@/lib/production/rules";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";
import { GOLDEN_PR_ORACLE } from "../fixtures/pr-golden/oracle";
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

async function buildScopedV2Buffer(
  sheetsData: Record<string, Array<Record<string, unknown>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const readme = wb.addWorksheet(README_SHEET);
  readme.addRow(["MAS Nakit Radar — F2.6 Kapasite ve Maliyet Doğrulama Şablonu"]);

  const meta = wb.addWorksheet(META_SHEET);
  meta.addRow(["Anahtar", "Değer"]);
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  meta.addRow(["template_id", TEMPLATE_ID]);

  for (const spec of DATA_SHEETS) {
    const rows = sheetsData[spec.name];
    if (!rows) continue;
    const ws = wb.addWorksheet(spec.name);
    ws.addRow(spec.columns.map((c) => c.header));
    for (const r of rows) {
      ws.addRow(spec.columns.map((c) => (c.key in r ? r[c.key] : null)));
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("F2.6 · Bellek-içi sözleşme ve G08 oracle uyumu", () => {
  it("Golden V2 15_MALIYET içindeki tüm maliyet kategorileri CANONICAL_V2_COST_CATEGORIES sözlüğünde tanımlıdır", async () => {
    const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const ws15 = artifact.workbook.getWorksheet("15_MALIYET")!;
    expect(ws15).toBeDefined();

    const spec15 = sheetByName("15_MALIYET")!;
    const catColIdx = spec15.columns.findIndex((c) => c.key === "maliyet_kategorisi") + 1;
    expect(catColIdx).toBeGreaterThan(0);

    const seenCategories: string[] = [];
    for (let r = 2; r <= ws15.rowCount; r++) {
      const val = String(ws15.getRow(r).getCell(catColIdx).value ?? "").trim();
      if (val) seenCategories.push(val);
    }
    expect(seenCategories).toEqual([
      "Atölye İşçilik ve Enerji",
      "Sabit Genel Üretim",
      "Mesaili Toplam Üretim Gideri",
    ]);
    for (const cat of seenCategories) {
      expect(resolveCanonicalCostCategory(cat)).not.toBeNull();
    }
    expect(CANONICAL_V2_COST_CATEGORIES.length).toBeGreaterThanOrEqual(14);
  });

  it("G08 oracle sabitleri normal vs mesaili senaryo karşılaştırmasıyla birebir örtüşür", () => {
    const g08 = GOLDEN_PR_ORACLE.cases.G08.expectedMetrics;
    expect(g08.availableMinutes).toBe(600);
    expect(g08.requiredMinutesKnown).toBe(450);
    expect(g08.utilizationRatio).toBe(0.75);
    expect(g08.utilizationPct).toBe(75);
    expect(g08.spareMinutes).toBe(150);
    expect(g08.normalBreakEvenTlPerMin).toBe(15);
    expect(g08.overtimeBreakEvenTlPerMin).toBe(13.3333);

    const cmp = compareScenarios(
      {
        scenario: "normal",
        effMinutes: g08.availableMinutes,
        monthlyCost: 9000,
        breakEvenTLPerMin: g08.normalBreakEvenTlPerMin,
        efficiency: 1,
      },
      {
        scenario: "overtime",
        effMinutes: 840,
        monthlyCost: 11200,
        breakEvenTLPerMin: g08.overtimeBreakEvenTlPerMin,
        efficiency: 1,
      },
    );
    expect(cmp.minutesDelta).toBe(240);
    expect(cmp.costDelta).toBe(2200);
    expect(cmp.verdict).toBe(g08.scenarioComparisonVerdict);
  });
});

describePg("F2.6 · Harcanabilir PostgreSQL 16 üzerinde 10/14/15, G08, kategori sözlüğü ve FX kalkanı", () => {
  let adminPool: Pool;
  let appPool: Pool;
  let ACTOR_FM = "";

  async function resetProductionAndStaging() {
    const client = await adminPool.connect();
    try {
      await client.query("begin");
      await client.query("alter table public.fx_rate_snapshots disable trigger user");
      await client.query("delete from public.fx_rate_snapshots");
      await client.query("alter table public.fx_rate_snapshots enable trigger user");
      await client.query("alter table public.invoices disable trigger user");
      await client.query("delete from public.invoices");
      await client.query("alter table public.invoices enable trigger user");
      await client.query("delete from public.part_profitability_runs");
      await client.query("delete from public.machine_minute_allocations");
      await client.query("delete from public.finance_cost_allocations");
      await client.query("delete from public.cost_model_items");
      await client.query("delete from public.cost_breakdown_lines");
      await client.query("delete from public.cost_models");
      await client.query("delete from public.production_parts");
      await client.query("delete from public.capacity_models");
      await client.query("delete from public.machine_roi_snapshots");
      await client.query("delete from public.machine_assets");
      await client.query("delete from public.facility_movements");
      await client.query("delete from public.credit_facilities");
      await client.query("delete from public.loan_installments");
      await client.query("delete from public.loans");
      await client.query("delete from public.checks");
      await client.query("delete from public.payments");
      await client.query("delete from public.cashflow_lines");
      await client.query("delete from public.cashflow_months");
      await client.query("delete from public.bank_transactions");
      await client.query("delete from public.bank_accounts");
      await client.query("delete from public.cash_accounts");
      await client.query("delete from public.orders");
      await client.query("delete from public.products");
      await client.query("delete from public.projects");
      await client.query("delete from public.budget_lines");
      await client.query("delete from public.budgets");
      await client.query("delete from public.fx_positions");
      await client.query("delete from public.import_external_keys");
      await client.query("delete from public.mapping_reviews");
      await client.query("delete from public.import_rows");
      await client.query("delete from public.source_sheets");
      await client.query("delete from public.source_workbooks");
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const ownerConn = ownerDatabaseUrl() || DISPOSABLE_DB_URL!;
    adminPool = new Pool({ connectionString: ownerConn, max: 4 });
    appPool = adminPool;

    const dbRes = await adminPool.query<{ d: string }>("select current_database() as d");
    if (!isDisposableDatabaseName(dbRes.rows[0]!.d)) {
      throw new Error(`GÜVENLİK İHLALİ: '${dbRes.rows[0]!.d}' harcanabilir doğrulama veritabanı değil!`);
    }

    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.users (username, password_hash, display_name, role)
       VALUES ('f26-fm-actor', 'DISABLED-NOT-A-CREDENTIAL', 'F2.6 Finans Müdürü', 'finance_manager')
       ON CONFLICT (username) DO UPDATE SET role = 'finance_manager'
       RETURNING id::text AS id`,
    );
    ACTOR_FM = userRes.rows[0]!.id;
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await adminPool?.end();
  });

  it(
    "Golden V2 + G08: 10_URUNLER, 14_KAPASITE ve 15_MALIYET yüklemesi sonrası kapasite (%75), başabaş (15,00 / 13,3333 TRY/dk), parça katkı payı ve katalog fiyatları aynı girdileri gösterir; 2. geçiş idempotenttir",
    async () => {
      await resetProductionAndStaging();
      const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

      // 1. Önizleme (dryRun) + Gerçek Yükleme (confirmImport) finance_manager RLS altında
      const prevClient = await appPool.connect();
      let previewRes: Awaited<ReturnType<typeof previewImport>>;
      try {
        previewRes = await previewImport(prevClient, golden.buffer, "golden-v2-f26.xlsx", ACTOR_FM, {
          role: "finance_manager",
        });
      } finally {
        prevClient.release();
      }
      expect(previewRes.ok).toBe(true);
      if (!previewRes.ok) throw new Error(previewRes.rejection.message);

      const commitRes = await confirmImport(
        appPool,
        golden.buffer,
        "golden-v2-f26.xlsx",
        ACTOR_FM,
        previewRes.report.sha256,
        { role: "finance_manager" },
      );
      expect(commitRes.ok).toBe(true);
      if (!commitRes.ok) throw new Error(commitRes.rejection.detail ?? commitRes.rejection.message);

      // Preview === Commit tam parite
      expect(verifyPreviewCommitParity(previewRes.report, commitRes.outcome.result).matches).toBe(true);
      expect(commitRes.outcome.result.perTable.products).toEqual({ inserted: 3, updated: 0 });
      expect(commitRes.outcome.result.perTable.production_parts).toEqual({ inserted: 2, updated: 0 });
      expect(commitRes.outcome.result.perTable.cost_model_items).toEqual({ inserted: 3, updated: 0 });

      const g08 = GOLDEN_PR_ORACLE.cases.G08.expectedMetrics;
      const g08Fl100 = g08.partEconomics.find((p) => p.code === "MAS-FL-100")!;
      const g08Ml200 = g08.partEconomics.find((p) => p.code === "MAS-ML-200")!;

      // 2. FND-05: 10_URUNLER katalog okuması (unitCost, unitPrice, currency; NULL != 0)
      const catalog = await loadCatalogProducts(appPool);
      expect(catalog).toHaveLength(3);
      const byCode = new Map(catalog.map((p) => [p.code, p]));
      expect(byCode.get("MAS-FL-100")).toMatchObject({
        unitCost: 120,
        unitPrice: 250,
        currency: "TRY",
        unit: "adet",
      });
      expect(byCode.get("MAS-ML-200")).toMatchObject({
        unitCost: 300,
        unitPrice: 600,
        currency: "TRY",
        unit: "adet",
      });
      expect(byCode.get("MAS-KP-300")).toMatchObject({
        unitCost: null, // BOŞ ≠ SIFIR!
        unitPrice: 150,
        currency: "TRY",
        unit: "adet",
      });

      // 3. Kapasite modeli ve makine-dakika tahsisi (G08: 600 mevcut, 450 talep -> %75 doluluk, 150 boş)
      const capModels = await loadCapacityModels(appPool);
      const normalCap = capModels.find((m) => m.scenarioType === "normal");
      const overtimeCap = capModels.find((m) => m.scenarioType === "overtime");
      expect(normalCap).toBeDefined();
      expect(normalCap!.monthlyMinutes).toBe(g08.availableMinutes); // 600
      expect(normalCap!.partCount).toBe(2);
      expect(normalCap!.missingPartCount).toBe(0);
      expect(overtimeCap).toBeDefined();
      expect(overtimeCap!.monthlyMinutes).toBe(840);

      const demand = await loadCapacityDemand(appPool);
      expect(demand.demandMinutesPerYear).toBe(g08.requiredMinutesKnown); // 450
      expect(demand.partCount).toBe(2);

      const allocs = await loadMachineMinuteAllocations(appPool);
      const normalTotalAlloc = allocs.find(
        (a) => a.capacity_model_name === normalCap!.name && a.operation_type === "total",
      );
      expect(normalTotalAlloc).toBeDefined();
      expect(normalTotalAlloc!.available_minutes).toBe(600);
      expect(normalTotalAlloc!.demand_minutes).toBe(450);
      expect(normalTotalAlloc!.utilization_rate).toBe(g08.utilizationRatio); // 0.75 (%75)
      expect(normalTotalAlloc!.idle_minutes).toBe(g08.spareMinutes); // 150
      expect(normalTotalAlloc!.over_capacity_minutes).toBe(0);

      // 4. Maliyet modelleri ve kırılım (G08: normal 9.000 TRY / 600 dk = 15,0000 TRY/dk; mesaili 11.200 / 840 = 13,3333 TRY/dk)
      const costModels = await loadCostModels(appPool);
      const normalCost = costModels.find((m) => m.scenario === "normal")!;
      const overtimeCost = costModels.find((m) => m.scenario === "overtime")!;
      expect(normalCost).toBeDefined();
      expect(normalCost.monthlyCost).toBe(9000);
      expect(normalCost.effectiveMinutes).toBe(g08.availableMinutes); // 600
      expect(normalCost.breakEven).toBe(g08.normalBreakEvenTlPerMin); // 15
      expect(overtimeCost).toBeDefined();
      expect(overtimeCost.monthlyCost).toBe(11200);
      expect(overtimeCost.effectiveMinutes).toBe(840);
      expect(overtimeCost.breakEven).toBe(g08.overtimeBreakEvenTlPerMin); // 13.3333

      const normalBreakdown = await loadCostBreakdown(appPool, normalCost.id);
      expect(normalBreakdown).toHaveLength(2);
      expect(normalBreakdown.reduce((s, b) => s + (b.amount ?? 0), 0)).toBe(9000);

      // 5. FND-06 & G08: Yükleme sonrası manuel tetikleme gerekmeden parça katkı payı otomatik güncel!
      const profRows = await loadPartProfitability(appPool, 20, normalCost.id);
      expect(profRows).toHaveLength(2);
      const profByCode = new Map(profRows.map((r) => [r.part_code, r]));

      // MAS-FL-100: 30 adet × 150 TRY birim maliyet = 4.500 TRY; 30 × 250 = 7.500 TRY gelir; 30 × 100 = 3.000 TRY marj
      expect(profByCode.get("MAS-FL-100")).toMatchObject({
        cost: g08Fl100.unitConversionCostTry! * 30, // 4500
        revenue: 7500,
        margin: g08Fl100.unitMarginTry! * 30, // 3000
        margin_rate: 0.4,
        confidence: "estimated",
        missing_operation_time: false,
      });
      // MAS-ML-200: 10 adet × 225 TRY birim maliyet = 2.250 TRY; 10 × 600 = 6.000 TRY gelir; 10 × 375 = 3.750 TRY marj
      expect(profByCode.get("MAS-ML-200")).toMatchObject({
        cost: g08Ml200.unitConversionCostTry! * 10, // 2250
        revenue: 6000,
        margin: g08Ml200.unitMarginTry! * 10, // 3750
        margin_rate: 0.625,
        confidence: "estimated",
        missing_operation_time: false,
      });

      // Mesaili senaryo kârlılık satırları da otomatik üretilmiştir
      const overtimeProf = await loadPartProfitability(appPool, 20, overtimeCost.id);
      expect(overtimeProf).toHaveLength(2);
      expect(overtimeProf.find((r) => r.part_code === "MAS-FL-100")!.cost).toBe(3999.99);

      // 6. İkinci geçiş idempotency: aynı Golden V2 tekrar yüklendiğinde toplamlar asla ikiye katlanmaz!
      const commit2 = await confirmImport(
        appPool,
        golden.buffer,
        "golden-v2-f26-pass2.xlsx",
        ACTOR_FM,
        golden.sha256,
        { role: "finance_manager" },
      );
      expect(commit2.ok).toBe(true);
      if (!commit2.ok) throw new Error(commit2.rejection.detail ?? commit2.rejection.message);
      expect(commit2.outcome.result.perTable.production_parts).toEqual({ inserted: 0, updated: 2 });
      expect(commit2.outcome.result.perTable.cost_model_items).toEqual({ inserted: 0, updated: 3 });

      const costModelsAfterPass2 = await loadCostModels(appPool);
      expect(costModelsAfterPass2.find((m) => m.scenario === "normal")!.monthlyCost).toBe(9000);
      expect(costModelsAfterPass2.find((m) => m.scenario === "normal")!.breakEven).toBe(15);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "DEC-F04-04: Bilinmeyen maliyet kategorisi unknown_cost_category açar ve kursuz USD maliyet kalemi ASLA 1:1 TRY toplamına karışmaz; kur geldiğinde gerçek TRY karşılığıyla dahil edilir",
    async () => {
      await resetProductionAndStaging();

      const buf = await buildScopedV2Buffer({
        "14_KAPASITE": [
          {
            external_id: "CAP-FX-01",
            parca_kodu: "FX-PART-01",
            parca_adi: "Hidrolik Blok",
            adet: 20,
            torna_dk: 10,
            freze_dk: 5,
            diger_operasyon_dk: 0,
            satis_fiyati: 500,
            para_birimi: "TRY",
            calisma_gunu: 20,
            vardiya_sayisi: 1,
            verim_orani: 100,
          },
        ],
        "15_MALIYET": [
          {
            external_id: "COST-TRY-01",
            senaryo: "normal",
            maliyet_kategorisi: "Kira",
            aciklama: "Atölye kira bedeli",
            aylik_tutar: 6000,
            para_birimi: "TRY",
            aylik_calisma_saati: 10,
            verim_orani: 100,
          },
          {
            external_id: "COST-USD-UNRATED",
            senaryo: "normal",
            maliyet_kategorisi: "Bakım ve Onarım",
            aciklama: "Yıllık lazer kalibrasyon (USD)",
            aylik_tutar: 100,
            para_birimi: "USD",
            aylik_calisma_saati: 10,
            verim_orani: 100,
          },
          {
            external_id: "COST-UNKNOWN-CAT",
            senaryo: "normal",
            maliyet_kategorisi: "Bilinmeyen Fantastik Gider",
            aciklama: "Sözlük dışı kalem",
            aylik_tutar: 5000,
            para_birimi: "TRY",
            aylik_calisma_saati: 10,
            verim_orani: 100,
          },
        ],
      });
      const sha = sha256Hex(buf);

      const prevClient = await appPool.connect();
      let previewRes: Awaited<ReturnType<typeof previewImport>>;
      try {
        previewRes = await previewImport(prevClient, buf, "fx-and-unknown.xlsx", ACTOR_FM, {
          role: "finance_manager",
        });
      } finally {
        prevClient.release();
      }
      expect(previewRes.ok).toBe(true);
      if (!previewRes.ok) throw new Error(previewRes.rejection.message);

      const commitRes = await confirmImport(appPool, buf, "fx-and-unknown.xlsx", ACTOR_FM, sha, {
        role: "finance_manager",
      });
      expect(commitRes.ok).toBe(true);
      if (!commitRes.ok) throw new Error(commitRes.rejection.detail ?? commitRes.rejection.message);

      // dryRun === write tam sayaç paritesi
      expect(verifyPreviewCommitParity(previewRes.report, commitRes.outcome.result).matches).toBe(true);
      expect(commitRes.outcome.result.perTable.cost_model_items).toEqual({ inserted: 2, updated: 0 });

      // İnceleme kayıtlarını doğrula: 1 adet unknown_cost_category + 1 adet unrated_foreign_cost_item
      const reviews = await adminPool.query<{ issue_type: string; severity: string; status: string }>(
        `select issue_type, severity, status
           from public.mapping_reviews
          where workbook_id = $1
          order by issue_type asc`,
        [commitRes.outcome.workbookId],
      );
      expect(reviews.rows).toEqual([
        { issue_type: "unknown_cost_category", severity: "medium", status: "open" },
        { issue_type: "unrated_foreign_cost_item", severity: "medium", status: "open" },
      ]);

      // Bilinmeyen kategori import_rows'da 'needs_review' olarak korunur, domain tablosuna yazılmaz
      const rawUnknown = await adminPool.query<{ mapping_status: string; mapped_entity_id: string | null }>(
        `select mapping_status, mapped_entity_id
           from public.import_rows
          where workbook_id = $1 and row_json::text like '%Bilinmeyen Fantastik Gider%'`,
        [commitRes.outcome.workbookId],
      );
      expect(rawUnknown.rows).toEqual([{ mapping_status: "needs_review", mapped_entity_id: null }]);

      // 100 USD kursuz kalem ASLA 1:1 TRY (6.000 + 100 = 6.100) olarak toplanmaz! Yalnız 6.000 TRY dahil edilir (10,00 TRY/dk)
      const modelsBeforeFx = await loadCostModels(appPool);
      expect(modelsBeforeFx).toHaveLength(1);
      expect(modelsBeforeFx[0]!.monthlyCost).toBe(6000);
      expect(modelsBeforeFx[0]!.effectiveMinutes).toBe(600);
      expect(modelsBeforeFx[0]!.breakEven).toBe(10);

      const breakdownBeforeFx = await loadCostBreakdown(appPool, modelsBeforeFx[0]!.id);
      expect(breakdownBeforeFx).toHaveLength(2);
      const usdLineBefore = breakdownBeforeFx.find((b) => b.currency === "USD")!;
      expect(usdLineBefore.missingFxRate).toBe(true);
      expect(usdLineBefore.amount).toBeNull(); // 1:1 100 TL gösterilmez!

      // Şimdi TCMB kur tablosuna 1 USD = 30,00 TRY ekleyip rollup + kârlılığı yenileyelim:
      // 6.000 TRY + (100 USD × 30,00) = 9.000 TRY -> 9.000 / 600 dk = 15,0000 TRY/dk!
      await adminPool.query(
        `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
         values ('USD', 'TRY', 30.0000, '2026-11-28', 'tcmb')`,
      );
      const client = await adminPool.connect();
      try {
        const rollup = await recomputeCostModelRollup(client, modelsBeforeFx[0]!.id);
        expect(rollup).toEqual({
          totalFixedCostTry: 9000,
          effectiveMonthlyMinutes: 600,
          breakEvenTlPerMin: 15,
          includedItemCount: 2,
          excludedUnratedForeignCount: 0,
          missingFxCurrencies: [],
        });
      } finally {
        client.release();
      }
      await recalculateActivePartProfitability(appPool, modelsBeforeFx[0]!.id);

      const breakdownAfterFx = await loadCostBreakdown(appPool, modelsBeforeFx[0]!.id);
      const usdLineAfter = breakdownAfterFx.find((b) => b.currency === "USD")!;
      expect(usdLineAfter.missingFxRate).toBe(false);
      expect(usdLineAfter.amount).toBe(3000);

      const profAfterFx = await loadPartProfitability(appPool, 10, modelsBeforeFx[0]!.id);
      // 20 adet × (10 + 5) dk = 300 dk × 15 TRY/dk = 4.500 TRY maliyet; 20 × 500 = 10.000 TRY gelir -> 5.500 TRY marj
      expect(profAfterFx[0]).toMatchObject({
        part_code: "FX-PART-01",
        cost: 4500,
        revenue: 10000,
        margin: 5500,
        confidence: "estimated",
      });
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "BOŞ ≠ SIFIR, Sadece Kursuz Döviz Kalkanı ve Doğal Anahtar İdempotency: NULL süre/fiyat 0 sayılmaz; kursuz döviz modeli null kalır; kodsuz yeniden yükleme toplamları şişirmez",
    async () => {
      await resetProductionAndStaging();

      const buf = await buildScopedV2Buffer({
        "14_KAPASITE": [
          {
            external_id: null,
            parca_kodu: "PART-NO-TIME",
            parca_adi: "Süresi Ölçülmemiş Parça",
            adet: 15,
            torna_dk: null,
            freze_dk: null,
            diger_operasyon_dk: null,
            satis_fiyati: 400,
            para_birimi: "TRY",
          },
          {
            external_id: null,
            parca_kodu: "PART-NO-PRICE",
            parca_adi: "Fiyatı Girilmemiş Parça",
            adet: 10,
            torna_dk: 8,
            freze_dk: 2,
            diger_operasyon_dk: 0,
            satis_fiyati: null,
            para_birimi: "TRY",
          },
        ],
        "15_MALIYET": [
          {
            external_id: null,
            senaryo: "normal",
            maliyet_kategorisi: "İşçilik",
            aciklama: "Normal vardiya işçilik",
            aylik_tutar: 6000,
            para_birimi: "TRY",
            aylik_calisma_saati: 10,
            verim_orani: 100,
          },
          {
            external_id: null,
            senaryo: "overtime",
            maliyet_kategorisi: "Enerji",
            aciklama: "Kursuz EUR enerji kalemi",
            aylik_tutar: 500,
            para_birimi: "EUR",
            aylik_calisma_saati: 12,
            verim_orani: 100,
          },
        ],
      });
      const sha = sha256Hex(buf);

      const commitRes = await confirmImport(appPool, buf, "nulls-and-eur.xlsx", ACTOR_FM, sha, {
        role: "finance_manager",
      });
      expect(commitRes.ok).toBe(true);
      if (!commitRes.ok) throw new Error(commitRes.rejection.detail ?? commitRes.rejection.message);

      const costModels = await loadCostModels(appPool);
      const normalModel = costModels.find((m) => m.scenario === "normal")!;
      const overtimeModel = costModels.find((m) => m.scenario === "overtime")!;

      // Overtime modelinde yalnızca kursuz EUR kalemi var -> total_fixed_cost ve breakEven NULL kalır (0 veya 500 değil!)
      expect(overtimeModel.monthlyCost).toBeNull();
      expect(overtimeModel.breakEven).toBeNull();

      // Normal modelde (10 TRY/dk):
      // 1) V2 14_KAPASITE'de tüm operasyon süreleri NULL olan PART-NO-TIME satırı 0 dakika uydurulmaz;
      //    import_rows'da 'needs_review' ve mapping_reviews'da 'missing_operation_time' olarak bekletilir!
      const noTimeReview = await adminPool.query<{ issue_type: string; status: string }>(
        `select issue_type, status
           from public.mapping_reviews
          where workbook_id = $1 and issue_type = 'missing_operation_time'`,
        [commitRes.outcome.workbookId],
      );
      expect(noTimeReview.rows).toEqual([{ issue_type: "missing_operation_time", status: "open" }]);

      // 2) Satış fiyatı NULL parça (PART-NO-PRICE) -> cost = 10 * 10 * 10 = 1000, revenue = null, margin = null, confidence = 'needs_review'
      const profInitial = await loadPartProfitability(appPool, 10, normalModel.id);
      expect(profInitial).toHaveLength(1);
      expect(profInitial[0]).toMatchObject({
        part_code: "PART-NO-PRICE",
        cost: 1000,
        revenue: null,
        margin: null,
        margin_rate: null,
        missing_operation_time: false,
        confidence: "needs_review",
      });

      // Kodsuz (external_id = null) 2. geçişte doğal anahtarla güncellenir; toplam maliyet 12.000'e fırlamaz!
      const commitPass2 = await confirmImport(appPool, buf, "nulls-and-eur-2.xlsx", ACTOR_FM, sha, {
        role: "finance_manager",
      });
      expect(commitPass2.ok).toBe(true);
      if (!commitPass2.ok) throw new Error(commitPass2.rejection.detail ?? commitPass2.rejection.message);
      expect(commitPass2.outcome.result.perTable.production_parts).toEqual({ inserted: 0, updated: 1 });
      expect(commitPass2.outcome.result.perTable.cost_model_items).toEqual({ inserted: 0, updated: 2 });

      const costModelsAfter2 = await loadCostModels(appPool);
      expect(costModelsAfter2.find((m) => m.scenario === "normal")!.monthlyCost).toBe(6000);

      // 3) Doğrudan production_parts tablosunda tüm süreleri NULL bir parça (legacy/manuel kaynak) bulunduğunda
      //    recalculateActivePartProfitability 0 dakika uydurmaz -> cost = null, margin = null, needs_review üretir!
      await adminPool.query(
        `insert into public.production_parts
           (part_code, part_name, quantity, torna_minutes, freze_minutes, other_operation_minutes, unit_sale_price, currency)
         values ('PART-DB-NO-TIME', 'DB Süresiz Parça', 15, null, null, null, 400, 'TRY')`,
      );
      await recalculateActivePartProfitability(appPool, normalModel.id);

      const profWithDbNull = await loadPartProfitability(appPool, 10, normalModel.id);
      const byCode = new Map(profWithDbNull.map((r) => [r.part_code, r]));
      expect(byCode.get("PART-DB-NO-TIME")).toMatchObject({
        cost: null,
        revenue: 6000,
        margin: null,
        margin_rate: null,
        missing_operation_time: true,
        confidence: "needs_review",
      });

      const caps = await loadCapacityModels(appPool);
      const normalCap = caps.find((c) => c.scenarioType === "normal")!;
      expect(normalCap.partCount).toBe(2);
      expect(normalCap.missingPartCount).toBe(1);

      // Canlı RLS kanıtı: mas_radar_finance_manager rolünde 14_KAPASITE + 15_MALIYET + syncV2ProductionModelsWithClient tam yetkiyle çalışır
      const opened = await openWorkbook(buf);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.rejection.message);
      const rlsParsed = parseWorkbook(opened.wb);
      const rlsClient = await adminPool.connect();
      try {
        await rlsClient.query("begin");
        await rlsClient.query(
          "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', '', true)",
          [ACTOR_FM],
        );
        await rlsClient.query("set local role mas_radar_finance_manager");
        const rlsMapped = await mapWorkbook(rlsClient, rlsParsed, {
          filename: "rls-fm-f26.xlsx",
          fileSha256: sha,
          actorId: ACTOR_FM,
        });
        await rlsClient.query("commit");
        expect(rlsMapped.rowsMapped).toBe(3); // 1 hazır 14_KAPASITE + 2 hazır 15_MALIYET; PART-NO-TIME needs_review
        expect(rlsMapped.rowsNeedsReview).toBe(1);
      } catch (err) {
        await rlsClient.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        rlsClient.release();
      }
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});
