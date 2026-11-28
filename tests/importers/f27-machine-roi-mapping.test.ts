/**
 * F2.7 · Makine ROI Eşleme — Kanonik Doğrulama Test Paketi
 *
 * Kapsam:
 *  - `FND-02` & `DEC-F04-05`: V2 `16_MAKINE_ROI` aktarımı `machine_assets` ile birlikte aynı işlemde
 *    tam kaynak soykütüğüyle (`source_workbook_id`, `source_sheet_id`, `source_row_id`, `snapshot_year`)
 *    `machine_roi_snapshots` kaydını üretir; `/production/roi` veri modelleri (`loadMachineRoi` ve
 *    `loadCapexRoiSnapshots`) ve `public.profitability_by_machine` görünümü boş kalmaz.
 *  - `G09` Matematiksel Sözleşme:
 *    - `120.000 TRY` yatırım, `24.000 TRY` yıllık net fayda (`12×5.000 - 12×3.000 = 24.000` ve
 *      `12×12.000 - (12×9.000 + 12.000) = 24.000`) → `%20,00` (`0.20`) yalın ROI ve `5,00` yıl (`60,0` ay)
 *      geri ödeme süresi (`GOLDEN_PR_ORACLE.cases.G09` ile kuruşu kuruşuna birebir).
 *  - `12` Ay Tam Yıl (`full_12m_run_rate`) vs Kısmi Yıl (`partial_year`, yıl içi alış `< 12` aktif ay)
 *    vs Eksik Ay Verisi (`BLANK != ZERO`: `NULL` gelir/gider → `null` ROI, `review_status = 'needs_review'`) ayrımı.
 *  - İdempotensi: Aynı çalışma kitabı ve kodsuz (`external_id = null`) satır tekrar yüklendiğinde
 *    `machine_assets` ve `machine_roi_snapshots` tablolarında `0` mükerrer satır oluşur.
 *  - Çoklu Döviz Kalkanı: Kursuz yabancı para (`USD`) makine satırı `unrated_foreign_roi_item` açar ve
 *    `1:1` TRY toplamına ASLA karışmaz (`null`); TCMB kuru eklendiğinde gerçek TRY karşılığıyla hesaplanır.
 *  - RBAC & RLS: `mas_radar_finance_manager` yazabilir, `finance_operator` için `16_MAKINE_ROI` (`reference`)
 *    `FORBIDDEN_SHEETS` ile reddedilir (`DEC-F04-10`).
 *
 * Güvenlik Kuralı: Yalnız harcanabilir sentetik veritabanına (`isDisposableDatabaseName === true`,
 * ör. `mas_radar_f27_verify`) bağlanır; `mas_radar_dev` canlı veritabanına ASLA bağlanmaz.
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
import { mapWorkbook } from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  confirmImport,
  openWorkbook,
  previewImport,
  sha256Hex,
  verifyPreviewCommitParity,
} from "@/lib/importers/v2/service";
import { loadCapexRoiSnapshots } from "@/lib/production/capex-roi";
import { loadMachineRoi } from "@/lib/production/engine";
import { evaluateMachineAnnualizedRoi } from "@/lib/production/rules";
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
  readme.addRow(["MAS Nakit Radar — F2.7 Makine ROI Doğrulama Şablonu"]);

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

describe("F2.7 · Bellek-içi sözleşme ve GOLDEN_PR_ORACLE G09 mutabakatı", () => {
  it("Golden V2 16_MAKINE_ROI 13 kolonu ve 2 kanonik G09 satırını taşır", async () => {
    const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const ws16 = artifact.workbook.getWorksheet("16_MAKINE_ROI")!;
    expect(ws16).toBeDefined();

    const spec16 = sheetByName("16_MAKINE_ROI")!;
    expect(spec16.columns).toHaveLength(13);
    expect(ws16.rowCount).toBe(3); // 1 başlık + 2 G09 satırı
  });

  it("evaluateMachineAnnualizedRoi GOLDEN_PR_ORACLE.cases.G09 ile kuruşu kuruşuna aynı sonuçları üretir", () => {
    const oraFull = GOLDEN_PR_ORACLE.cases.G09.expectedFullMachine;
    const oraMissing = GOLDEN_PR_ORACLE.cases.G09.expectedMissingMonthMachine;
    const oraPartial = GOLDEN_PR_ORACLE.cases.G09.expectedPartialYearMachine;

    const appFull = evaluateMachineAnnualizedRoi({
      purchaseCost: 120000,
      monthlyRevenue: 5000,
      monthlyOperatingCost: 3000,
      annualMaintenanceCost: 0,
      purchaseDate: "2026-01-15",
      evaluationYear: 2026,
    });
    expect({
      annualRevenueTry: appFull.annualRevenueTry,
      annualCostTry: appFull.annualCostTry,
      annualNetBenefitTry: appFull.annualNetBenefitTry,
      simpleRoiPct: appFull.simpleRoiPct,
      paybackYears: appFull.paybackYears,
      applicability: appFull.applicability,
    }).toEqual(oraFull);
    expect(appFull.simpleRoiRatio).toBe(0.2);

    const appFullWithMaint = evaluateMachineAnnualizedRoi({
      purchaseCost: 120000,
      monthlyRevenue: 12000,
      monthlyOperatingCost: 9000,
      annualMaintenanceCost: 12000,
      purchaseDate: "2025-03-01",
      evaluationYear: 2026,
    });
    expect(appFullWithMaint.annualRevenueTry).toBe(144000);
    expect(appFullWithMaint.annualCostTry).toBe(120000);
    expect(appFullWithMaint.annualNetBenefitTry).toBe(oraFull.annualNetBenefitTry);
    expect(appFullWithMaint.simpleRoiPct).toBe(oraFull.simpleRoiPct);
    expect(appFullWithMaint.paybackYears).toBe(oraFull.paybackYears);

    const appMissing = evaluateMachineAnnualizedRoi({
      purchaseCost: 90000,
      monthlyRevenue: null,
      monthlyOperatingCost: 2500,
      annualMaintenanceCost: 3000,
      purchaseDate: "2026-10-01",
      evaluationYear: 2026,
    });
    expect({
      annualRevenueTry: appMissing.annualRevenueTry,
      annualCostTry: appMissing.annualCostTry,
      annualNetBenefitTry: appMissing.annualNetBenefitTry,
      simpleRoiPct: appMissing.simpleRoiPct,
      paybackYears: appMissing.paybackYears,
      applicability: appMissing.applicability,
    }).toEqual(oraMissing);

    const appPartial = evaluateMachineAnnualizedRoi({
      purchaseCost: 120000,
      monthlyRevenue: 5000,
      monthlyOperatingCost: 3000,
      annualMaintenanceCost: 0,
      observedMonthsCount: 8,
      evaluationYear: 2026,
    });
    expect({
      annualRevenueTry: appPartial.annualRevenueTry,
      annualCostTry: appPartial.annualCostTry,
      annualNetBenefitTry: appPartial.annualNetBenefitTry,
      simpleRoiPct: appPartial.simpleRoiPct,
      paybackYears: appPartial.paybackYears,
      applicability: appPartial.applicability,
    }).toEqual(oraPartial);
  });
});

describePg("F2.7 · Harcanabilir PostgreSQL 16 üzerinde 16_MAKINE_ROI → machine_roi_snapshots, G09, kısmi yıl, idempotensi ve FX kalkanı", () => {
  let adminPool: Pool;
  let ACTOR_FM = "";
  let ACTOR_OP = "";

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

    const dbRes = await adminPool.query<{ d: string }>("select current_database() as d");
    if (!isDisposableDatabaseName(dbRes.rows[0]!.d)) {
      throw new Error(`GÜVENLİK İHLALİ: '${dbRes.rows[0]!.d}' harcanabilir doğrulama veritabanı değil!`);
    }

    const fmRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.users (username, password_hash, display_name, role)
       VALUES ('f27-fm-actor', 'DISABLED-NOT-A-CREDENTIAL', 'F2.7 Finans Müdürü', 'finance_manager')
       ON CONFLICT (username) DO UPDATE SET role = 'finance_manager'
       RETURNING id::text AS id`,
    );
    ACTOR_FM = fmRes.rows[0]!.id;

    const opRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.users (username, password_hash, display_name, role)
       VALUES ('f27-op-actor', 'DISABLED-NOT-A-CREDENTIAL', 'F2.7 Finans Operatörü', 'finance_operator')
       ON CONFLICT (username) DO UPDATE SET role = 'finance_operator'
       RETURNING id::text AS id`,
    );
    ACTOR_OP = opRes.rows[0]!.id;
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await adminPool?.end();
  });

  it(
    "Golden V2 16_MAKINE_ROI aktarımı sonrası loadMachineRoi, loadCapexRoiSnapshots ve profitability_by_machine GOLDEN_PR_ORACLE G09 ile birebir eşleşir",
    async () => {
      await resetProductionAndStaging();
      const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

      const prevClient = await adminPool.connect();
      let preview: Awaited<ReturnType<typeof previewImport>>;
      try {
        preview = await previewImport(prevClient, artifact.buffer, "golden-f27.xlsx", ACTOR_FM, {
          role: "finance_manager",
        });
      } finally {
        prevClient.release();
      }
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error(preview.rejection.message);

      const committed = await confirmImport(
        adminPool,
        artifact.buffer,
        "golden-f27.xlsx",
        ACTOR_FM,
        preview.report.sha256,
        { role: "finance_manager" },
      );
      expect(committed.ok).toBe(true);
      if (!committed.ok) throw new Error(committed.rejection.detail ?? committed.rejection.message);

      const parity = verifyPreviewCommitParity(preview.report, committed.outcome.result);
      expect(parity.matches).toBe(true);
      expect(committed.outcome.result.perTable.machine_assets).toEqual({ inserted: 2, updated: 0 });

      const snapCountRes = await adminPool.query<{ n: number }>(
        "select count(*)::int as n from public.machine_roi_snapshots",
      );
      expect(snapCountRes.rows[0]!.n).toBe(2);

      const [machines, capexRows, viewRes] = await Promise.all([
        loadMachineRoi(adminPool),
        loadCapexRoiSnapshots(adminPool),
        adminPool.query<{
          machine_name: string;
          revenue: string | null;
          cost: string | null;
          margin: string | null;
          roi_rate: string | null;
          confidence: string;
        }>("select machine_name, revenue::text, cost::text, margin::text, roi_rate::text, confidence from public.profitability_by_machine order by machine_name"),
      ]);

      expect(machines).toHaveLength(2);
      expect(capexRows).toHaveLength(2);
      expect(viewRes.rows).toHaveLength(2);

      const g09Ora = GOLDEN_PR_ORACLE.cases.G09;

      // 1) PR-MKN-G09-FULL (AWEA CNC İşleme Merkezi (G09))
      const mFull = machines.find((m) => m.machine_code === "CNC-01")!;
      expect(mFull).toBeDefined();
      expect(mFull.purchase_cost).toBe(120000);
      expect(mFull.revenue).toBe(g09Ora.expectedFullMachine.annualRevenueTry); // 60.000
      expect(mFull.cost).toBe(g09Ora.expectedFullMachine.annualCostTry); // 36.000
      expect(mFull.net).toBe(g09Ora.expectedFullMachine.annualNetBenefitTry); // 24.000
      expect(mFull.simple_roi_ratio).toBe(0.2);
      expect(mFull.simple_roi_pct).toBe(g09Ora.expectedFullMachine.simpleRoiPct); // 20
      expect(mFull.payback_years).toBe(g09Ora.expectedFullMachine.paybackYears); // 5
      expect(mFull.payback_months).toBe(60);
      expect(mFull.period_basis).toBe("full_12m_run_rate");
      expect(mFull.active_months_in_year).toBe(12);
      expect(mFull.missing_fields).toEqual([]);
      expect(mFull.review_status).toBe("ready");
      expect(mFull.applicability).toBe(g09Ora.expectedFullMachine.applicability);
      expect(mFull.source_workbook_id).toBe(committed.outcome.result.workbookId);
      expect(mFull.source_sheet_id).toBeTruthy();
      expect(mFull.source_row_id).toBeTruthy();

      const cFull = capexRows.find((c) => c.machineCode === "CNC-01")!;
      expect(cFull).toBeDefined();
      expect(cFull.purchaseCostTry).toBe(120000);
      expect(cFull.annualRevenueTry).toBe(g09Ora.expectedFullMachine.annualRevenueTry);
      expect(cFull.annualCostTry).toBe(g09Ora.expectedFullMachine.annualCostTry);
      expect(cFull.annualNetBenefitTry).toBe(g09Ora.expectedFullMachine.annualNetBenefitTry);
      expect(cFull.simpleRoiRatio).toBe(0.2);
      expect(cFull.simpleRoiPct).toBe(g09Ora.expectedFullMachine.simpleRoiPct);
      expect(cFull.simplePaybackYears).toBe(g09Ora.expectedFullMachine.paybackYears);
      expect(cFull.paybackMonths).toBe(60);
      expect(cFull.usefulLifeYears).toBe(10);
      expect(cFull.annualDepreciationTry).toBe(12000);
      expect(cFull.taxShieldAmountTry).toBe(3000);
      expect(cFull.npvTry).not.toBeNull();
      expect(cFull.irrPct).not.toBeNull();
      expect(cFull.periodBasis).toBe("full_12m_run_rate");
      expect(cFull.reviewStatus).toBe("ready");
      expect(cFull.sourceRowId).toBe(mFull.source_row_id);

      const vFull = viewRes.rows.find((v) => v.machine_name.includes("AWEA"))!;
      expect(Number(vFull.revenue)).toBe(60000);
      expect(Number(vFull.cost)).toBe(36000);
      expect(Number(vFull.margin)).toBe(24000);
      expect(Number(vFull.roi_rate)).toBe(0.2);

      // 2) PR-MKN-G09-MISSING (DOOSAN Torna Merkezi — BLANK != ZERO)
      const mMiss = machines.find((m) => m.machine_code === "TRN-02")!;
      expect(mMiss).toBeDefined();
      expect(mMiss.purchase_cost).toBe(90000);
      expect(mMiss.revenue).toBeNull();
      expect(mMiss.cost).toBe(g09Ora.expectedMissingMonthMachine.annualCostTry); // 33.000
      expect(mMiss.net).toBeNull();
      expect(mMiss.simple_roi_pct).toBeNull();
      expect(mMiss.payback_years).toBeNull();
      expect(mMiss.period_basis).toBe("partial_year"); // 2026-10-01 -> 3 aktif ay
      expect(mMiss.active_months_in_year).toBe(3);
      expect(mMiss.missing_fields).toEqual(["aylik_gelir"]);
      expect(mMiss.review_status).toBe("needs_review");
      expect(mMiss.confidence).toBe("needs_review");
      expect(mMiss.applicability).toBe(g09Ora.expectedMissingMonthMachine.applicability);

      const cMiss = capexRows.find((c) => c.machineCode === "TRN-02")!;
      expect(cMiss).toBeDefined();
      expect(cMiss.annualRevenueTry).toBeNull();
      expect(cMiss.annualCostTry).toBe(33000);
      expect(cMiss.annualNetBenefitTry).toBeNull();
      expect(cMiss.simpleRoiPct).toBeNull();
      expect(cMiss.simplePaybackYears).toBeNull();
      expect(cMiss.npvTry).toBeNull();
      expect(cMiss.irrPct).toBeNull();
      expect(cMiss.reviewStatus).toBe("needs_review");
      expect(cMiss.missingFields).toEqual(["aylik_gelir"]);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "yıllık bakım dahil G09 varyantını, 12 ay tam yıl vs yıl-içi kısmi yıl ayrımını ve kodlu/kodsuz yeniden yükleme idempotensisini (0 kopya) doğrular",
    async () => {
      await resetProductionAndStaging();
      const buf1 = await buildScopedV2Buffer({
        "16_MAKINE_ROI": [
          {
            external_id: "F27-G09-MAINT",
            makine_adi: "DMG MORI İşleme Merkezi",
            makine_kodu: "DMG-01",
            alis_tarihi: "2024-04-10",
            alis_bedeli: 120000,
            para_birimi: "TRY",
            aylik_gelir: 12000,
            aylik_operasyon_maliyeti: 9000,
            yillik_bakim_maliyeti: 12000,
            kullanim_orani: 80,
            faydali_omur_ay: 120,
            aktif: "EVET",
            notlar: "Bakım dahil G09",
          },
          {
            external_id: null, // Doğal anahtarlı (kodsuz) kısmi yıl makinesi
            makine_adi: "HAAS VF-2SS Yıl İçi Yatırım",
            makine_kodu: "HAAS-02",
            alis_tarihi: "2026-05-01",
            alis_bedeli: 120000,
            para_birimi: "TRY",
            aylik_gelir: 5000,
            aylik_operasyon_maliyeti: 3000,
            yillik_bakim_maliyeti: 0,
            kullanim_orani: 70,
            faydali_omur_ay: 120,
            aktif: "EVET",
            notlar: "Mayıs 2026 alımı",
          },
        ],
      });

      const opened1 = await openWorkbook(buf1);
      expect(opened1.ok).toBe(true);
      if (!opened1.ok) throw new Error(opened1.rejection.message);
      const parsed1 = parseWorkbook(opened1.wb);

      const client = await adminPool.connect();
      try {
        await client.query("begin");
        const first = await mapWorkbook(client, parsed1, {
          filename: "f27-pass1.xlsx",
          fileSha256: sha256Hex(buf1),
          actorId: ACTOR_FM,
          evaluationYear: 2026,
        });
        await client.query("commit");
        expect(first.perTable.machine_assets).toEqual({ inserted: 2, updated: 0 });

        // Aynı dosyanın 2. kez yüklenmesi -> 0 yeni kayıt, 0 kopya snapshot!
        await client.query("begin");
        const second = await mapWorkbook(client, parsed1, {
          filename: "f27-pass2.xlsx",
          fileSha256: sha256Hex(buf1),
          actorId: ACTOR_FM,
          evaluationYear: 2026,
        });
        await client.query("commit");
        expect(second.perTable.machine_assets).toEqual({ inserted: 0, updated: 2 });
      } finally {
        client.release();
      }

      const [assetCnt, snapCnt, machines] = await Promise.all([
        adminPool.query<{ n: number }>("select count(*)::int as n from public.machine_assets"),
        adminPool.query<{ n: number }>("select count(*)::int as n from public.machine_roi_snapshots"),
        loadMachineRoi(adminPool),
      ]);
      expect(assetCnt.rows[0]!.n).toBe(2);
      expect(snapCnt.rows[0]!.n).toBe(2);

      const dmg = machines.find((m) => m.machine_code === "DMG-01")!;
      expect(dmg.revenue).toBe(144000);
      expect(dmg.cost).toBe(120000);
      expect(dmg.net).toBe(24000);
      expect(dmg.simple_roi_pct).toBe(20);
      expect(dmg.payback_years).toBe(5);
      expect(dmg.period_basis).toBe("full_12m_run_rate");
      expect(dmg.active_months_in_year).toBe(12);
      expect(dmg.partial_year_net_try).toBeNull();

      const haas = machines.find((m) => m.machine_code === "HAAS-02")!;
      expect(haas.period_basis).toBe("partial_year");
      expect(haas.active_months_in_year).toBe(8);
      expect(haas.partial_year_revenue_try).toBe(40000);
      expect(haas.partial_year_cost_try).toBe(24000);
      expect(haas.partial_year_net_try).toBe(16000);
      expect(haas.revenue).toBe(60000);
      expect(haas.cost).toBe(36000);
      expect(haas.net).toBe(24000);
      expect(haas.simple_roi_pct).toBe(20);
      expect(haas.payback_years).toBe(5);
      expect(haas.comparison_note).toContain("8/12 aktif ay");
      // Not metni ikinci yüklemede ikiye katlanmamalı
      const noteOccurrences = (haas.notes ?? "").split("Kısmi yıl").length - 1;
      expect(noteOccurrences).toBe(1);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "kursuz yabancı para (USD) makine satırını 1:1 TRY toplamına karıştırmaz (unrated_foreign_roi_item) ve TCMB kuru geldiğinde gerçek TRY'ye çevirir",
    async () => {
      await resetProductionAndStaging();
      const buf = await buildScopedV2Buffer({
        "16_MAKINE_ROI": [
          {
            external_id: "F27-TRY-BASE",
            makine_adi: "Yerli Freze TRY",
            makine_kodu: "FRZ-TRY",
            alis_tarihi: "2025-01-10",
            alis_bedeli: 120000,
            para_birimi: "TRY",
            aylik_gelir: 5000,
            aylik_operasyon_maliyeti: 3000,
            yillik_bakim_maliyeti: 0,
            faydali_omur_ay: 120,
            aktif: "EVET",
          },
          {
            external_id: "F27-USD-IMPORT",
            makine_adi: "İthal CNC USD",
            makine_kodu: "CNC-USD",
            alis_tarihi: "2025-02-01",
            alis_bedeli: 10000,
            para_birimi: "USD",
            aylik_gelir: 1000,
            aylik_operasyon_maliyeti: 500,
            yillik_bakim_maliyeti: 0,
            faydali_omur_ay: 120,
            aktif: "EVET",
          },
        ],
      });

      const prevClient = await adminPool.connect();
      let preview: Awaited<ReturnType<typeof previewImport>>;
      try {
        preview = await previewImport(prevClient, buf, "f27-fx.xlsx", ACTOR_FM, {
          role: "finance_manager",
        });
      } finally {
        prevClient.release();
      }
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error(preview.rejection.message);

      const committed = await confirmImport(
        adminPool,
        buf,
        "f27-fx.xlsx",
        ACTOR_FM,
        preview.report.sha256,
        { role: "finance_manager" },
      );
      expect(committed.ok).toBe(true);
      if (!committed.ok) throw new Error(committed.rejection.detail ?? committed.rejection.message);
      expect(verifyPreviewCommitParity(preview.report, committed.outcome.result).matches).toBe(true);

      const fxReview = await adminPool.query<{ n: number }>(
        "select count(*)::int as n from public.mapping_reviews where issue_type = 'unrated_foreign_roi_item' and status = 'open'",
      );
      expect(fxReview.rows[0]!.n).toBe(1);

      const [machinesNoFx, capexNoFx] = await Promise.all([
        loadMachineRoi(adminPool),
        loadCapexRoiSnapshots(adminPool),
      ]);
      const usdNoFx = machinesNoFx.find((m) => m.machine_code === "CNC-USD")!;
      expect(usdNoFx.currency).toBe("USD");
      expect(usdNoFx.native_purchase_cost).toBe(10000);
      expect(usdNoFx.purchase_cost).toBeNull(); // ASLA 10.000 TRY değil!
      expect(usdNoFx.revenue).toBeNull();
      expect(usdNoFx.cost).toBeNull();
      expect(usdNoFx.net).toBeNull();
      expect(usdNoFx.simple_roi_pct).toBeNull();
      expect(usdNoFx.missing_fx_rate).toBe(true);
      expect(usdNoFx.review_status).toBe("needs_review");
      expect(usdNoFx.applicability).toBe("unrated_foreign_currency");

      const usdCapexNoFx = capexNoFx.find((c) => c.machineCode === "CNC-USD")!;
      expect(usdCapexNoFx.purchaseCostTry).toBeNull();
      expect(usdCapexNoFx.annualRevenueTry).toBeNull();
      expect(usdCapexNoFx.npvTry).toBeNull();
      expect(usdCapexNoFx.missingFxRate).toBe(true);
      expect(usdCapexNoFx.reviewStatus).toBe("needs_review");

      // TCMB USD = 30.0000 TRY kuru eklendiğinde
      await adminPool.query(
        `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source, source_ref)
         values ('USD', 'TRY', 30.0000, '2026-11-28'::date, 'tcmb', 'TCMB_F27_VERIFY')`,
      );

      const [machinesWithFx, capexWithFx] = await Promise.all([
        loadMachineRoi(adminPool),
        loadCapexRoiSnapshots(adminPool),
      ]);
      const usdRated = machinesWithFx.find((m) => m.machine_code === "CNC-USD")!;
      expect(usdRated.missing_fx_rate).toBe(false);
      expect(usdRated.purchase_cost).toBe(300000); // 10.000 × 30
      expect(usdRated.revenue).toBe(360000); // 12 × 1.000 × 30
      expect(usdRated.cost).toBe(180000); // 12 × 500 × 30
      expect(usdRated.net).toBe(180000);
      expect(usdRated.simple_roi_pct).toBe(60);
      expect(usdRated.payback_years).toBe(1.67);
      expect(usdRated.review_status).toBe("ready");

      const usdCapexRated = capexWithFx.find((c) => c.machineCode === "CNC-USD")!;
      expect(usdCapexRated.purchaseCostTry).toBe(300000);
      expect(usdCapexRated.annualRevenueTry).toBe(360000);
      expect(usdCapexRated.annualCostTry).toBe(180000);
      expect(usdCapexRated.annualNetBenefitTry).toBe(180000);
      expect(usdCapexRated.simpleRoiPct).toBe(60);
      expect(usdCapexRated.npvTry).not.toBeNull();
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "RBAC & RLS: finance_operator 16_MAKINE_ROI (reference) sekmesini onaylayamaz; mas_radar_finance_manager RLS altında her iki tabloya yazar",
    async () => {
      await resetProductionAndStaging();
      const buf = await buildScopedV2Buffer({
        "16_MAKINE_ROI": [
          {
            external_id: "F27-RLS-01",
            makine_adi: "RLS Doğrulama Torna",
            makine_kodu: "TRN-RLS",
            alis_tarihi: "2026-01-10",
            alis_bedeli: 120000,
            para_birimi: "TRY",
            aylik_gelir: 5000,
            aylik_operasyon_maliyeti: 3000,
            yillik_bakim_maliyeti: 0,
            faydali_omur_ay: 120,
            aktif: "EVET",
          },
        ],
      });

      const opClient = await adminPool.connect();
      let opPreview: Awaited<ReturnType<typeof previewImport>>;
      try {
        opPreview = await previewImport(opClient, buf, "f27-rls.xlsx", ACTOR_OP, {
          role: "finance_operator",
        });
      } finally {
        opClient.release();
      }
      expect(opPreview.ok).toBe(true);
      if (!opPreview.ok) throw new Error(opPreview.rejection.message);
      expect(opPreview.report.lists.forbiddenSheets.map((f) => f.sheet)).toContain("16_MAKINE_ROI");

      const opCommit = await confirmImport(
        adminPool,
        buf,
        "f27-rls.xlsx",
        ACTOR_OP,
        opPreview.report.sha256,
        { role: "finance_operator" },
      );
      expect(opCommit.ok).toBe(false);
      if (!opCommit.ok) {
        expect(opCommit.rejection.code).toBe("FORBIDDEN_SHEETS");
        expect(opCommit.rejection.detail ?? opCommit.rejection.message).toContain("16_MAKINE_ROI");
      }

      const opened = await openWorkbook(buf);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.rejection.message);
      const parsed = parseWorkbook(opened.wb);
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query(`select set_config('app.current_user_id', $1, true)`, [ACTOR_FM]);
        await client.query("set local role mas_radar_finance_manager");
        const res = await mapWorkbook(client, parsed, {
          filename: "f27-rls.xlsx",
          fileSha256: sha256Hex(buf),
          actorId: ACTOR_FM,
          evaluationYear: 2026,
        });
        await client.query("commit");
        expect(res.perTable.machine_assets).toEqual({ inserted: 1, updated: 0 });
      } finally {
        client.release();
      }

      const rows = await loadMachineRoi(adminPool);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.simple_roi_pct).toBe(20);
      expect(rows[0]!.payback_years).toBe(5);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});
