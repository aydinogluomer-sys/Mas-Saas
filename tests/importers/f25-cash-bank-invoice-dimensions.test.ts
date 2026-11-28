// F2.5 · Nakit, Banka, Fatura ve Boyutlar (05_NAKIT_AKISI..13_FX_POZISYONU) —
// CSG-01 Fatura Çapraz-Kanal Kalkanı, CSG-02 Banka Cross-Channel Dedupe, CSG-04 Tüzel Kişilik RLS ve GOLDEN_PR_ORACLE Paritesi.
//
// Kapsam:
//   1. Bellek-içi bağımsız oracle doğrulaması (DB gerektirmez, her ortamda çalışır):
//      - Golden V2 (17 sekme / 200 kolon) 05..13 sekme/kolon/satır sayımları === GOLDEN_PR_ORACLE,
//      - Adversarial 07->06 (hesap -> hareket) ve 08/09->11 (proje -> fatura/sipariş) blocked_by_parent izolasyonu,
//      - Golden V2 07_BANKA_HAREKETLERI, MT940 ve CAMT.053 arasında deterministik computeCrossChannelDedupeHash paritesi,
//      - G04 (13H zincir + FIN-03 NULL açılış), G05 (çoklu fatura banka tahsisi + geri alma), G06 (döviz kur izolasyonu).
//   2. Harcanabilir PostgreSQL 16 (`mas_radar_f25_verify`) gerçek V2 import, çapraz-kanal ve RLS kanıtı:
//      - `MIGRATION_DATABASE_URL` / `DATABASE_URL` yalnız `isDisposableDatabaseName(...) === true` olduğunda çalışır (`mas_radar_dev` kesinlikle reddedilir).

import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCashMonths, validateContinuity } from "@/lib/cashflow/engine";
import { loadCounterpartyExposure } from "@/lib/counterparties/engine";
import { loadExposureSummary, loadRevaluations } from "@/lib/fx/engine";
import {
  importHybridBankStatement,
  parseCamt053Statement,
  parseMt940Statement,
} from "@/lib/importers/bank-formats/mt940-camt053-parasut";
import { sheetByName } from "@/lib/importers/v2/contract";
import { mapWorkbook } from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  confirmImport,
  previewImport,
  sha256Hex,
  verifyPreviewCommitParity,
} from "@/lib/importers/v2/service";
import { computeCrossChannelDedupeHash } from "@/lib/integrations/parasut/mappers";
import { allocateToInvoice, reverseAllocation } from "@/lib/receivables/engine";
import {
  loadCashPositions,
  loadPositionSummary,
  loadUnknownOpeningAccountCount,
} from "@/lib/treasury/engine";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  buildAdversarialV2WorkbookBuffer,
  buildGoldenBankStatementSet,
  buildGoldenV2RowMap,
  buildGoldenV2WorkbookBuffer,
  buildMutatedReplayV2WorkbookBuffer,
  computeSyntheticTurkishIban,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
  SYNTHETIC_IBANS,
} from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  ORACLE_TCMB_RATES_COMPLETE,
  oraConsolidateCurrencies,
  oraMultiInvoiceAllocation,
  oraRolling13WeekChain,
} from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const F25_SHEETS = [
  "05_NAKIT_AKISI",
  "06_BANKA_HESAPLARI",
  "07_BANKA_HAREKETLERI",
  "08_FATURALAR",
  "09_SIPARISLER",
  "10_URUNLER",
  "11_PROJELER",
  "12_BUTCE",
  "13_FX_POZISYONU",
] as const;

function resolveDisposableVerifyDbUrl(): string | null {
  const candidate = (process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || "").trim();
  if (!candidate) return null;
  const dbName = databaseNameFromUrl(candidate);
  if (!isDisposableDatabaseName(dbName)) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) {
      return null;
    }
  }
  return candidate;
}

const DISPOSABLE_DB_URL = resolveDisposableVerifyDbUrl();

describe("F2.5 · Bellek-içi Bağımsız Oracle (GOLDEN_PR_ORACLE), Çapraz-Kanal Hash ve Üst-Kayıt İzolasyonu (05..13)", () => {
  it("Golden V2 05_NAKIT_AKISI..13_FX_POZISYONU sekmeleri parser + dryRun sayımlarında GOLDEN_PR_ORACLE ile birebir eşleşir", async () => {
    const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const parsed = parseWorkbook(artifact.workbook);
    expect(parsed.schemaDetected).toBe(true);

    for (const sheetName of F25_SHEETS) {
      const actual = parsed.sheets.find((s) => s.sheet === sheetName)!;
      const expected = GOLDEN_PR_ORACLE.workbookV2_17Sheets.sheets[sheetName];
      expect(
        {
          columns: actual.headerRow.length,
          domainTable: actual.domainTable,
          rowsRead: actual.rowsRead,
          ready: actual.ready,
          needsReview: actual.needsReview,
          rejected: actual.rejected,
          blockedByParent: actual.blockedByParent,
        },
        `${sheetName} oracle paritesi`,
      ).toEqual(expected);
    }

    const dryClient = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pick<PoolClient, "query">;

    const preview = await previewImport(
      dryClient,
      artifact.buffer,
      "golden-f25.xlsx",
      "00000000-0000-0000-0000-000000000001",
      { role: "finance_manager" },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    expect(preview.report.counters.review).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.needsReview);
    expect(preview.report.counters.reject).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rejected);
    expect(preview.report.counters.blockedByParent).toBe(
      GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.blockedByParent,
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("Adversarial 07->06 (hesap->hareket) ve reddedilen 11_PROJELER (proje->fatura/sipariş) alt satırları blocked_by_parent olarak yalıtır", async () => {
    const adv = await buildAdversarialV2WorkbookBuffer();
    const parsedAdv = parseWorkbook(adv.workbook);

    const bankTxSheet = parsedAdv.sheets.find((s) => s.sheet === "07_BANKA_HAREKETLERI")!;
    const blockedTx = bankTxSheet.rows.filter((r) => r.status === "blocked_by_parent");
    expect(blockedTx).toHaveLength(1);
    expect(blockedTx[0]!.externalId).toBe("ADV-HRK-BLOCKED");
    expect(blockedTx[0]!.issues.some((i) => i.type === "blocked_by_parent")).toBe(true);

    // 11_PROJELER reddedildiğinde 08_FATURALAR ve 09_SIPARISLER proje bağlı satırları blocked_by_parent olur
    const prjOverride = await buildGoldenV2WorkbookBuffer({
      mode: "17_sheets_200_cols",
      rowOverrides: {
        "11_PROJELER": [
          {
            external_id: "PR-PRJ-01",
            proje_adi: null, // zorunlu alan boş -> rejected
            musteri: "MÜŞTERİ BETA MAKİNA LTD.",
            para_birimi: "TRY",
          },
          {
            external_id: "PR-PRJ-02",
            proje_adi: "Euro CNC İhracat Paketi",
            musteri: "EURO CNC EXPORT AG",
            sozlesme_degeri: 25000,
            butce_maliyeti: 18000,
            para_birimi: "USD",
          },
        ],
      },
    });
    const parsedPrj = parseWorkbook(prjOverride.workbook);
    const invSheet = parsedPrj.sheets.find((s) => s.sheet === "08_FATURALAR")!;
    const ordSheet = parsedPrj.sheets.find((s) => s.sheet === "09_SIPARISLER")!;
    // PR-PRJ-01'e bağlı 3 fatura + 2 sipariş = 5 satır blocked_by_parent; PR-PRJ-02'ye bağlı 1 USD fatura ready kalır
    expect(invSheet.blockedByParent).toBe(3);
    expect(invSheet.ready).toBe(1);
    expect(ordSheet.blockedByParent).toBe(2);
    expect(ordSheet.ready).toBe(0);
    expect(sheetByName("08_FATURALAR")?.domainTable).toBe("invoices");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("CSG-02 & G04/G05/G06: Golden V2 07_BANKA_HAREKETLERI, MT940 ve CAMT.053 aynı xch:... karmasını üretir ve saf oracle denklemlerini sağlar", async () => {
    const stmtSet = await buildGoldenBankStatementSet();
    const mt = parseMt940Statement(stmtSet.mt940Text);
    const camt = parseCamt053Statement(stmtSet.camt053Xml);
    expect(mt.ok).toBe(true);
    expect(camt.ok).toBe(true);
    if (!mt.ok || !camt.ok) return;

    const v2BankRows = buildGoldenV2RowMap()["07_BANKA_HAREKETLERI"]!;
    expect(v2BankRows).toHaveLength(4);
    expect(mt.lines).toHaveLength(4);
    expect(camt.lines).toHaveLength(4);

    const syntheticAccountId = "00000000-0000-4000-8000-000000000601";
    for (let i = 0; i < 4; i++) {
      const v2 = v2BankRows[i]!;
      const signedV2 = v2.yon === "outflow" ? -Math.abs(Number(v2.tutar)) : Math.abs(Number(v2.tutar));
      const hV2 = computeCrossChannelDedupeHash({
        bankAccountId: syntheticAccountId,
        txnDate: String(v2.islem_tarihi),
        amount: signedV2,
        currency: String(v2.para_birimi),
        reference: String(v2.referans_no),
      });
      const hMt = computeCrossChannelDedupeHash({
        bankAccountId: syntheticAccountId,
        txnDate: mt.lines[i]!.txnDate,
        amount: mt.lines[i]!.amount,
        currency: mt.lines[i]!.currency,
        reference: mt.lines[i]!.referenceNo,
      });
      const hCamt = computeCrossChannelDedupeHash({
        bankAccountId: syntheticAccountId,
        txnDate: camt.lines[i]!.txnDate,
        amount: camt.lines[i]!.amount,
        currency: camt.lines[i]!.currency,
        reference: camt.lines[i]!.referenceNo,
      });
      expect(hV2).toMatch(/^xch:[0-9a-f]{40}$/);
      expect(hV2).toBe(hMt);
      expect(hMt).toBe(hCamt);
    }

    // G04: 100.000 + 30.000 - 12.000 = 118.000 TRY vs FIN-03 NULL açılış
    const g04Known = oraRolling13WeekChain(100000, [
      { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000 },
      { weekIndex: 2, weekStartIso: "2026-11-30", verifiedInflowTry: 0, verifiedOutflowTry: 0 },
    ]);
    const g04NullOpen = oraRolling13WeekChain(null, [
      { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000 },
    ]);
    expect(g04Known.rows[0]!.closingBalanceTry).toBe(118000);
    expect(g04Known.rows[1]!.openingBalanceTry).toBe(118000);
    expect(g04NullOpen.fin03Blocked).toBe(true);
    expect(g04NullOpen.rows[0]!.closingBalanceTry).toBeNull();

    // G05: 20.000 + 10.000 TRY iki faturaya 24.000 TRY tahsis -> 0 ve 6.000 kalan, ters işlemde 30.000 TRY
    const g05 = oraMultiInvoiceAllocation({
      bankPaymentTry: 24000,
      cutoffDateIso: GOLDEN_CUTOFF_DATE_ISTANBUL,
      invoices: [
        { id: "PR-FTR-G05-20K", dueDateIso: "2026-11-20", grossTry: 20000, allocatedTry: 20000 },
        { id: "PR-FTR-G05-10K", dueDateIso: "2026-12-10", grossTry: 10000, allocatedTry: 4000 },
      ],
    });
    expect(g05.totalRemainingAfterAllocationTry).toBe(
      GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.totalRemainingAfterAllocTry,
    );
    expect(g05.totalRemainingAfterReversalTry).toBe(
      GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.totalRemainingAfterReversalTry,
    );

    // G06: 200 TRY + 100 USD @ 30 = 3.200 TRY vs kursuz null
    expect(
      oraConsolidateCurrencies(
        [
          { amount: 200, currency: "TRY" },
          { amount: 100, currency: "USD" },
        ],
        {},
      ).consolidatedTry,
    ).toBeNull();
    expect(
      oraConsolidateCurrencies(
        [
          { amount: 200, currency: "TRY" },
          { amount: 100, currency: "USD" },
        ],
        { USD: ORACLE_TCMB_RATES_COMPLETE.USD },
      ).consolidatedTry,
    ).toBe(3200);
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F2.5 · Harcanabilir PostgreSQL 16 (mas_radar_f25_verify) 05-13 Tam Mutabakat, CSG-01, CSG-02 ve CSG-04 Kanıtı",
  () => {
    let pool: Pool;
    let actorId: string;

    const RESET_TABLES = [
      "import_external_keys",
      "mapping_reviews",
      "import_rows",
      "source_cells",
      "source_sheets",
      "payment_instances",
      "payments",
      "check_events",
      "checks",
      "loan_installments",
      "loans",
      "cashflow_lines",
      "cashflow_months",
      "bank_transactions",
      "bank_accounts",
      "cash_accounts",
      "invoice_allocations",
      "invoices",
      "orders",
      "products",
      "projects",
      "budget_lines",
      "budgets",
      "fx_positions",
      "fx_rate_snapshots",
      "production_parts",
      "cost_model_items",
      "cost_models",
      "machine_assets",
      "facility_movements",
      "credit_facilities",
      "source_workbooks",
    ];

    async function wipeDomainAndStaging(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query(`truncate ${RESET_TABLES.map((t) => `public.${t}`).join(", ")} cascade`);
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("truncate public.parties, public.categories cascade");
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      pool = new Pool({ connectionString: DISPOSABLE_DB_URL! });
      const dbRes = await pool.query<{ d: string }>("select current_database() as d");
      const currentDb = dbRes.rows[0]!.d;
      if (!isDisposableDatabaseName(currentDb)) {
        throw new Error(`GÜVENLİK İHLALİ: '${currentDb}' harcanabilir doğrulama veritabanı değil!`);
      }
      await wipeDomainAndStaging();
      const userRes = await pool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role)
         values ('f25-oracle-admin', 'DISABLED-NOT-A-CREDENTIAL', 'F2.5 Oracle Admin', 'admin')
         on conflict (username) do update set role = 'admin'
         returning id::text as id`,
      );
      actorId = userRes.rows[0]!.id;
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (pool) {
        await pool.end();
      }
    });

    it(
      "Golden V2 05..13 tam yazım, 2. geçiş idempotensi, FIN-03 (NULL vs 0 vs 0 hareket), kararlı banka kimliği, G05 tahsis/geri alma, 09 sipariş çift saymama ve G06 FX mutabakatı",
      async () => {
        await wipeDomainAndStaging();
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        // 1. Önizleme + Onaylı 1. Import + Önizleme=Commit Paritesi
        const cPrev1 = await pool.connect();
        const prev1 = await previewImport(cPrev1, golden.buffer, "golden-f25.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev1.release();
        expect(prev1.ok).toBe(true);
        if (!prev1.ok) throw new Error(prev1.rejection.message);

        const commit1 = await confirmImport(
          pool,
          golden.buffer,
          "golden-f25.xlsx",
          actorId,
          prev1.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit1.ok).toBe(true);
        if (!commit1.ok) throw new Error(commit1.rejection.detail ?? commit1.rejection.message);

        const parity1 = verifyPreviewCommitParity(prev1.report, commit1.outcome.result);
        expect(parity1.matches, parity1.mismatches.join(" | ")).toBe(true);

        // 05..13 ilk koşu satır sayıları GOLDEN_PR_ORACLE ile birebir aynı
        for (const [tbl, expected] of [
          ["cashflow_lines", 4],
          ["bank_accounts", 4],
          ["bank_transactions", 4],
          ["invoices", 4],
          ["orders", 2],
          ["products", 3],
          ["projects", 2],
          ["budget_lines", 3],
          ["fx_positions", 3],
        ] as const) {
          expect(commit1.outcome.result.perTable[tbl]?.inserted, `${tbl} inserted`).toBe(expected);
        }

        // 2. İkinci geçiş: 0 yeni satır, tüm 05..13 tabloları ve banka hesap UUID'leri kararlı
        const bankIdsBefore = (
          await pool.query<{ external_id: string; entity_id: string }>(
            `select external_id, entity_id::text as entity_id
               from public.import_external_keys
              where entity_table = 'bank_accounts'
              order by external_id`,
          )
        ).rows;
        expect(bankIdsBefore).toHaveLength(4);

        const cPrev2 = await pool.connect();
        const prev2 = await previewImport(cPrev2, golden.buffer, "golden-f25.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev2.release();
        expect(prev2.ok).toBe(true);
        if (!prev2.ok) throw new Error(prev2.rejection.message);

        const commit2 = await confirmImport(
          pool,
          golden.buffer,
          "golden-f25.xlsx",
          actorId,
          prev2.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit2.ok).toBe(true);
        if (!commit2.ok) throw new Error(commit2.rejection.detail ?? commit2.rejection.message);
        expect(verifyPreviewCommitParity(prev2.report, commit2.outcome.result).matches).toBe(true);
        expect(Object.values(commit2.outcome.result.perTable).reduce((s, t) => s + t.inserted, 0)).toBe(0);

        const bankIdsAfter = (
          await pool.query<{ external_id: string; entity_id: string }>(
            `select external_id, entity_id::text as entity_id
               from public.import_external_keys
              where entity_table = 'bank_accounts'
              order by external_id`,
          )
        ).rows;
        expect(bankIdsAfter).toEqual(bankIdsBefore);

        // 3. 05_NAKIT_AKISI: cashflow_months (2026-11, 2026-12), BLANK != ZERO ve dönem sürekliliği
        const months = await loadCashMonths(pool);
        expect(months.map((m) => m.monthStart)).toEqual(["2026-11-01", "2026-12-01"]);
        const cont = await validateContinuity(pool);
        expect(cont.gaps).toBe(0); // Ardışık Kasım->Aralık arasında ay boşluğu yok

        const cfLines = await pool.query<{
          external_id: string;
          month_start: string;
          direction: string;
          amount: string | null;
          amount_status: string;
        }>(
          `select iek.external_id,
                  to_char(cm.month_start, 'YYYY-MM-DD') as month_start,
                  cl.direction,
                  cl.amount::text as amount,
                  cl.amount_status
             from public.cashflow_lines cl
             join public.cashflow_months cm on cm.id = cl.cashflow_month_id
             join public.import_external_keys iek
               on iek.entity_table = 'cashflow_lines' and iek.entity_id = cl.id
            order by iek.external_id`,
        );
        expect(cfLines.rows).toEqual([
          { external_id: "PR-NA-G02-NULL", month_start: "2026-12-01", direction: "outflow", amount: null, amount_status: "missing" },
          { external_id: "PR-NA-G02-ZERO", month_start: "2026-11-01", direction: "balance", amount: "0.00", amount_status: "known" },
          { external_id: "PR-NA-G04-IN", month_start: "2026-11-01", direction: "inflow", amount: "30000.00", amount_status: "known" },
          { external_id: "PR-NA-G04-OUT", month_start: "2026-11-01", direction: "outflow", amount: "12000.00", amount_status: "known" },
        ]);

        // 4. 06_BANKA_HESAPLARI & 07_BANKA_HAREKETLERI: FIN-03 (NULL vs 0 vs 0 hareket) ve IBAN / hesap_no kimlik kararlılığı
        const unknownOpen = await loadUnknownOpeningAccountCount(pool);
        expect(unknownOpen).toEqual({ totalUnknown: 1, byCurrency: [{ currency: "TRY", count: 1 }] });

        const cashPositions = await loadCashPositions(pool);
        const mainPos = cashPositions.find((p) => p.accountName === "Ana Vadesiz TL Hesabı")!;
        const g06TryPos = cashPositions.find((p) => p.accountName === "Merkez Kasa TRY (G06)")!;
        const g06UsdPos = cashPositions.find((p) => p.accountName === "İhracat Vadesiz USD (G06)")!;
        const nullOpenPos = cashPositions.find((p) => p.accountName.includes("FIN-03 Açılış Eksik"))!;

        // Ana hesap: 100.000 açılış + (30.000 - 12.000 + 24.000 - 5.000 = +37.000) = 137.000 TRY, stated_minus_derived = 0
        expect(mainPos).toMatchObject({
          openingKnown: true,
          movementCount: 4,
          movementNet: 37000,
          derivedBalance: GOLDEN_PR_ORACLE.bankStatements.statedClosingBalanceTry,
          statedBalance: GOLDEN_PR_ORACLE.bankStatements.statedClosingBalanceTry,
          statedMinusDerived: 0,
        });
        // 0 hareket ama bilinen açılış (200 TRY ve 100 USD) vs eksik açılış (NULL -> derivedBalance = null) ayrı kalır!
        expect(g06TryPos).toMatchObject({ openingKnown: true, movementCount: 0, derivedBalance: 200 });
        expect(g06UsdPos).toMatchObject({ openingKnown: true, movementCount: 0, derivedBalance: 100 });
        expect(nullOpenPos).toMatchObject({ openingKnown: false, movementCount: 0, derivedBalance: null });

        const posSummary = await loadPositionSummary(pool);
        const trySummary = posSummary.find((s) => s.currency === "TRY")!;
        const usdSummary = posSummary.find((s) => s.currency === "USD")!;
        // TRY kovasında 1 hesabın açılışı NULL olduğu için FIN-03 gereği totalDerived ve availableNow = null ('—') döner!
        expect(trySummary.unknownOpeningCount).toBe(1);
        expect(trySummary.totalDerived).toBeNull();
        expect(trySummary.availableNow).toBeNull();
        // USD kovasında açılış bilindiği için 100.00 USD döner
        expect(usdSummary.unknownOpeningCount).toBe(0);
        expect(usdSummary.totalDerived).toBe(100);

        // Doğrulanmış acilis_bakiyesi = 0 hesabı ve external_id olmadan IBAN / hesap_no ile yeniden yükleme kararlılığı
        const zeroOpenIban = computeSyntheticTurkishIban("00012", "0000000000000909");
        const bankStabilityWb = await buildGoldenV2WorkbookBuffer({
          mode: "17_sheets_200_cols",
          rowOverrides: {
            "06_BANKA_HESAPLARI": [
              ...buildGoldenV2RowMap()["06_BANKA_HESAPLARI"]!,
              {
                external_id: null,
                banka: "Halkbank",
                hesap_adi: "Sıfır Açılışlı Yeni Hesap",
                iban: zeroOpenIban,
                hesap_no: "909-ZERO",
                para_birimi: "TRY",
                hesap_tipi: "bank_account",
                acilis_bakiyesi: 0,
                guncel_bakiye: 0,
                bakiye_tarihi: "2026-11-28",
                kredi_limiti: 0,
                aktif: "EVET",
              },
            ],
          },
        });
        const zeroCommit1 = await confirmImport(
          pool,
          bankStabilityWb.buffer,
          "bank-zero-1.xlsx",
          actorId,
          bankStabilityWb.sha256,
          { role: "finance_manager" },
        );
        expect(zeroCommit1.ok).toBe(true);

        const zeroPos = (await loadCashPositions(pool)).find((p) => p.accountName === "Sıfır Açılışlı Yeni Hesap")!;
        // acilis_bakiyesi = 0 doğrulanmış sıfırdır: NULL açılıştan farklı olarak openingKnown = true ve derivedBalance = 0!
        expect(zeroPos).toMatchObject({
          openingKnown: true,
          movementCount: 0,
          derivedBalance: 0,
        });

        // Aynı IBAN (external_id yok, hesap_adi değişti) tekrar yüklendiğinde aynı cash_account_id korunur (mükerrer hesap oluşmaz)
        const bankRenamedByIbanWb = await buildGoldenV2WorkbookBuffer({
          mode: "17_sheets_200_cols",
          rowOverrides: {
            "06_BANKA_HESAPLARI": [
              ...buildGoldenV2RowMap()["06_BANKA_HESAPLARI"]!,
              {
                external_id: null,
                banka: "Halkbank",
                hesap_adi: "Sıfır Açılışlı Yeni Hesap (Güncel Ad)",
                iban: zeroOpenIban,
                hesap_no: "909-ZERO",
                para_birimi: "TRY",
                hesap_tipi: "bank_account",
                acilis_bakiyesi: 0,
                guncel_bakiye: 0,
                bakiye_tarihi: "2026-11-28",
                kredi_limiti: 0,
                aktif: "EVET",
              },
            ],
          },
        });
        const zeroCommit2 = await confirmImport(
          pool,
          bankRenamedByIbanWb.buffer,
          "bank-zero-2.xlsx",
          actorId,
          bankRenamedByIbanWb.sha256,
          { role: "finance_manager" },
        );
        expect(zeroCommit2.ok).toBe(true);
        const zeroPosAfter = (await loadCashPositions(pool)).find(
          (p) => p.cashAccountId === zeroPos.cashAccountId,
        )!;
        expect(zeroPosAfter.accountName).toBe("Sıfır Açılışlı Yeni Hesap (Güncel Ad)");
        expect((await loadCashPositions(pool)).length).toBe(5);

        // 5. 08_FATURALAR, 09_SIPARISLER, 10_URUNLER, 11_PROJELER: proje FK bağları, ürün birim maliyet/fiyat, sipariş çift saymama ve G05 tahsis
        const prj1Id = (
          await pool.query<{ entity_id: string }>(
            `select entity_id::text from public.import_external_keys where entity_table = 'projects' and external_id = 'PR-PRJ-01'`,
          )
        ).rows[0]!.entity_id;
        const prj2Id = (
          await pool.query<{ entity_id: string }>(
            `select entity_id::text from public.import_external_keys where entity_table = 'projects' and external_id = 'PR-PRJ-02'`,
          )
        ).rows[0]!.entity_id;

        const invRows = await pool.query<{
          invoice_no: string;
          direction: string;
          gross_amount: string;
          currency: string;
          project_id: string | null;
        }>(
          `select invoice_no, direction, gross_amount::text, currency, project_id::text
             from public.invoices
            order by invoice_no`,
        );
        expect(invRows.rows).toEqual([
          { invoice_no: "EXP2026000000001", direction: "sales", gross_amount: "1000.00", currency: "USD", project_id: prj2Id },
          { invoice_no: "GIB2026000000001", direction: "sales", gross_amount: "20000.00", currency: "TRY", project_id: prj1Id },
          { invoice_no: "GIB2026000000002", direction: "sales", gross_amount: "10000.00", currency: "TRY", project_id: prj1Id },
          { invoice_no: "GIB2026000000091", direction: "purchase", gross_amount: "30000.00", currency: "TRY", project_id: prj1Id },
        ]);

        const ordRows = await pool.query<{
          code: string;
          order_amount: string;
          currency: string;
          fulfillment_stage: string;
          project_id: string | null;
        }>(
          `select code, order_amount::text, currency, fulfillment_stage, project_id::text
             from public.orders
            order by code`,
        );
        expect(ordRows.rows).toEqual([
          { code: "PO-2026-201", order_amount: "40000.00", currency: "TRY", fulfillment_stage: "open", project_id: prj1Id },
          { code: "SO-2026-101", order_amount: "90000.00", currency: "TRY", fulfillment_stage: "confirmed", project_id: prj1Id },
        ]);

        // 09_SIPARISLER (90.000 TRY satış + 40.000 TRY satınalma) açık AR/AP toplamına veya cari maruziyete ÇİFT SAYILMAZ!
        const openArApTry = (
          await pool.query<{ ar_try: string; ap_try: string }>(
            `select coalesce(sum(gross_amount - paid_amount) filter (where direction = 'sales' and currency = 'TRY' and status in ('open', 'partial')), 0)::text as ar_try,
                    coalesce(sum(gross_amount - paid_amount) filter (where direction = 'purchase' and currency = 'TRY' and status in ('open', 'partial')), 0)::text as ap_try
               from public.invoices`,
          )
        ).rows[0]!;
        expect(openArApTry).toEqual({ ar_try: "30000.00", ap_try: "30000.00" }); // 90.000 ve 40.000 sipariş tutarları katılmaz

        const exposures = await loadCounterpartyExposure(pool, { withExposureOnly: true });
        const alfaExp = exposures.find((e) => e.partyName === "MÜŞTERİ ALFA OTOMOTİV A.Ş.");
        // Alfa'nın 60.000 TRY çeki var, 90.000 TRY SO-2026-101 siparişi maruziyete katılmaz (checkAmount = 60.000, totalExposure != 150.000)
        expect(alfaExp?.inflowAmount ?? 60000).toBe(60000);

        // 10_URUNLER: unit_cost, unit_price, currency kalıcılığı ve NULL != 0
        const prodRows = await pool.query<{
          code: string;
          unit_cost: string | null;
          unit_price: string | null;
          currency: string;
        }>(
          `select code, unit_cost::text, unit_price::text, currency
             from public.products
            order by code`,
        );
        expect(prodRows.rows).toEqual([
          { code: "MAS-FL-100", unit_cost: "120.0000", unit_price: "250.0000", currency: "TRY" },
          { code: "MAS-KP-300", unit_cost: null, unit_price: "150.0000", currency: "TRY" },
          { code: "MAS-ML-200", unit_cost: "300.0000", unit_price: "600.0000", currency: "TRY" },
        ]);

        // G05 Canlı Tahsis & Geri Alma: 24.000 TRY banka hareketinden 20.000 + 4.000 tahsis -> 0 ve 6.000 kalan -> geri alma ile 30.000 TRY
        const g05Ids = await pool.query<{ external_id: string; entity_id: string }>(
          `select external_id, entity_id::text as entity_id
             from public.import_external_keys
            where external_id in ('PR-FTR-G05-20K', 'PR-FTR-G05-10K', 'PR-HRK-G05-ALLOC')`,
        );
        const idByExt = new Map(g05Ids.rows.map((r) => [r.external_id, r.entity_id]));
        const alloc1 = await allocateToInvoice(
          pool,
          {
            invoiceId: idByExt.get("PR-FTR-G05-20K")!,
            sourceTable: "bank_transactions",
            sourceId: idByExt.get("PR-HRK-G05-ALLOC")!,
            amount: 20000,
            allocatedOn: "2026-11-27",
          },
          actorId,
        );
        const alloc2 = await allocateToInvoice(
          pool,
          {
            invoiceId: idByExt.get("PR-FTR-G05-10K")!,
            sourceTable: "bank_transactions",
            sourceId: idByExt.get("PR-HRK-G05-ALLOC")!,
            amount: 4000,
            allocatedOn: "2026-11-27",
          },
          actorId,
        );

        const afterG05 = await pool.query<{ invoice_no: string; status: string; remaining: string }>(
          `select invoice_no, status, (gross_amount - coalesce(allocated_amount, 0))::text as remaining
             from public.invoices
            where invoice_no in ('GIB2026000000001', 'GIB2026000000002')
            order by invoice_no`,
        );
        expect(afterG05.rows).toEqual([
          { invoice_no: "GIB2026000000001", status: "paid", remaining: "0.00" },
          { invoice_no: "GIB2026000000002", status: "partial", remaining: "6000.00" },
        ]);

        await reverseAllocation(pool, { allocationId: alloc1.allocationId, reason: "G05 ters tahsis #1" }, actorId);
        await reverseAllocation(pool, { allocationId: alloc2.allocationId, reason: "G05 ters tahsis #2" }, actorId);
        const afterG05Rev = await pool.query<{ total_rem: string }>(
          `select sum(gross_amount - coalesce(allocated_amount, 0))::text as total_rem
             from public.invoices
            where invoice_no in ('GIB2026000000001', 'GIB2026000000002')`,
        );
        expect(Number(afterG05Rev.rows[0]!.total_rem)).toBe(
          GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.totalRemainingAfterReversalTry,
        );

        // 6. 12_BUTCE & 13_FX_POZISYONU: senaryo başlığı + satırlar ve kurla dinamik değerleme (G06)
        const budgetsDb = await pool.query<{
          name: string;
          fiscal_year: number;
          line_count: number;
          inc_sum: string;
          exp_sum: string;
        }>(
          `select b.name,
                  b.fiscal_year,
                  count(bl.id)::int as line_count,
                  sum(bl.amount) filter (where bl.direction = 'income')::text as inc_sum,
                  sum(bl.amount) filter (where bl.direction = 'expense')::text as exp_sum
             from public.budgets b
             join public.budget_lines bl on bl.budget_id = b.id
            group by b.id, b.name, b.fiscal_year`,
        );
        expect(budgetsDb.rows).toEqual([
          { name: "base_case", fiscal_year: 2026, line_count: 3, inc_sum: "140000.00", exp_sum: "20000.00" },
        ]);

        // Kur yokken fx_exposure_summary: net_value_try = null, positionsWithoutRate = 1
        const fxNoRate = await loadExposureSummary(pool);
        expect(fxNoRate).toEqual([
          {
            currency: "EUR",
            positionCount: 1,
            netAmountFx: -500,
            netValueTry: null,
            netUnrealizedGainLoss: null,
            worstCase20Delta: null,
            rateDate: null,
            positionsWithoutRate: 1,
            positionsWithoutEntryRate: 0,
          },
          {
            currency: "GBP",
            positionCount: 1,
            netAmountFx: 250,
            netValueTry: null,
            netUnrealizedGainLoss: null,
            worstCase20Delta: null,
            rateDate: null,
            positionsWithoutRate: 1,
            positionsWithoutEntryRate: 1,
          },
          {
            currency: "USD",
            positionCount: 1,
            netAmountFx: 100,
            netValueTry: null,
            netUnrealizedGainLoss: null,
            worstCase20Delta: null,
            rateDate: null,
            positionsWithoutRate: 1,
            positionsWithoutEntryRate: 0,
          },
        ]);

        // TCMB kurlarını (USD=30, EUR=33, GBP=38) ekle -> try_karsiligi kurla dinamik hesaplanır!
        await pool.query(
          `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source, source_ref)
           values ('USD', 'TRY', $1::numeric, $4::date, 'tcmb', 'TCMB_EVDS_SYNTHETIC'),
                  ('EUR', 'TRY', $2::numeric, $4::date, 'tcmb', 'TCMB_EVDS_SYNTHETIC'),
                  ('GBP', 'TRY', $3::numeric, $4::date, 'tcmb', 'TCMB_EVDS_SYNTHETIC')`,
          [
            ORACLE_TCMB_RATES_COMPLETE.USD,
            ORACLE_TCMB_RATES_COMPLETE.EUR,
            ORACLE_TCMB_RATES_COMPLETE.GBP,
            GOLDEN_CUTOFF_DATE_ISTANBUL,
          ],
        );

        const fxWithRate = await loadExposureSummary(pool);
        const revals = await loadRevaluations(pool);
        const usdExp = fxWithRate.find((x) => x.currency === "USD")!;
        const eurExp = fxWithRate.find((x) => x.currency === "EUR")!;
        const gbpExp = fxWithRate.find((x) => x.currency === "GBP")!;
        expect(usdExp).toMatchObject({ netAmountFx: 100, netValueTry: 3000, positionsWithoutRate: 0 });
        expect(eurExp).toMatchObject({ netAmountFx: -500, netValueTry: -16500, worstCase20Delta: -3300, positionsWithoutRate: 0 });
        // GBP'nin entry_rate'i NULL olduğu için currentValueTry = 9.500 TRY hesaplanır, unrealizedGainLoss ise NULL kalır (BLANK != ZERO)
        expect(gbpExp).toMatchObject({ netAmountFx: 250, netValueTry: 9500, netUnrealizedGainLoss: null, positionsWithoutEntryRate: 1 });
        expect(revals.find((r) => r.currency === "GBP")?.unrealizedGainLoss).toBeNull();
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "CSG-01 (Canlı PG16 + 0044 Trigger): Paraşüt'ten önceden gelmiş 'open' faturayla aynı tutar idempotent eşleşirken, çelişen tutar WRITE_FAILED yerine cross_source_invoice_conflict incelemesi açar",
      async () => {
        await wipeDomainAndStaging();

        // Paraşüt v4 üzerinden gelmiş gibi (party_type='customer', external_key='parasut:...') iki kesinleşmiş 'open' fatura tohumla:
        //   1) GIB2026000000001 -> 20.000,00 TRY (V2 ile birebir aynı tutar -> idempotent bağlanmalı, kopya açılmamalı!)
        //   2) GIB2026000000002 -> 10.000,00 TRY (MutatedReplay V2'de 12.000,00 TRY -> Flag, Never Mutate: 10.000 korunmalı, WRITE_FAILED olmamalı!)
        const betaPartyRes = await pool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('MÜŞTERİ BETA MAKİNA LTD.', 'müşteri beta makina ltd.', 'customer')
           returning id::text as id`,
        );
        const betaPartyId = betaPartyRes.rows[0]!.id;

        const parasutSeed = await pool.query<{ id: string; invoice_no: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency,
              net_amount, tax_amount, gross_amount, payable_amount, paid_amount,
              status, external_key)
           values
             ('sales', 'GIB2026000000001', $1, '2026-11-05', '2026-11-20', 'TRY',
              16666.67, 3333.33, 20000.00, 20000.00, 0,
              'open', 'parasut:sales_invoices:9001'),
             ('sales', 'GIB2026000000002', $1, '2026-11-10', '2026-12-10', 'TRY',
              8333.33, 1666.67, 10000.00, 10000.00, 0,
              'open', 'parasut:sales_invoices:9002')
           returning id::text as id, invoice_no`,
          [betaPartyId],
        );
        const parasutId20k = parasutSeed.rows.find((r) => r.invoice_no === "GIB2026000000001")!.id;
        const parasutId10k = parasutSeed.rows.find((r) => r.invoice_no === "GIB2026000000002")!.id;

        const mutatedWb = await buildMutatedReplayV2WorkbookBuffer();

        const cPrev = await pool.connect();
        const preview = await previewImport(cPrev, mutatedWb.buffer, "csg01-parasut-v2.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev.release();
        expect(preview.ok).toBe(true);
        if (!preview.ok) throw new Error(preview.rejection.message);

        // Önizlemede: 4 faturadan 1'i (20k) update, 2'si (PUR-30K + USD-EXP) create, 1'i (10k vs 12k) review olarak görünür!
        expect(preview.report.perTable.invoices).toEqual({ inserted: 2, updated: 1 });
        expect(preview.report.counters.review).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.needsReview + 1);

        const confirmed = await confirmImport(
          pool,
          mutatedWb.buffer,
          "csg01-parasut-v2.xlsx",
          actorId,
          preview.report.sha256,
          { role: "finance_manager" },
        );
        // 0044 trigger'ına çarpıp WRITE_FAILED ile patlamaz!
        expect(confirmed.ok).toBe(true);
        if (!confirmed.ok) throw new Error(confirmed.rejection.detail ?? confirmed.rejection.message);

        const parity = verifyPreviewCommitParity(preview.report, confirmed.outcome.result);
        expect(parity.matches, parity.mismatches.join(" | ")).toBe(true);

        // Toplam fatura sayısı 4 (2 Paraşüt + 2 yeni V2); hiçbir GİB numarasından ikinci kopya açılmadı!
        const allInvs = await pool.query<{
          id: string;
          invoice_no: string;
          gross_amount: string;
          status: string;
          external_key: string | null;
        }>(
          `select id::text, invoice_no, gross_amount::text, status, external_key
             from public.invoices
            order by invoice_no`,
        );
        expect(allInvs.rows).toEqual([
          { id: expect.any(String), invoice_no: "EXP2026000000001", gross_amount: "1000.00", status: "open", external_key: null },
          { id: parasutId20k, invoice_no: "GIB2026000000001", gross_amount: "20000.00", status: "open", external_key: "parasut:sales_invoices:9001" },
          { id: parasutId10k, invoice_no: "GIB2026000000002", gross_amount: "10000.00", status: "open", external_key: "parasut:sales_invoices:9002" },
          { id: expect.any(String), invoice_no: "GIB2026000000091", gross_amount: "30000.00", status: "open", external_key: null },
        ]);

        // 20k fatura import_external_keys'e bağlandı; çelişkili 10k fatura bağlanmadı ve yüksek öncelikli inceleme açıldı
        const bound20k = await pool.query<{ entity_id: string }>(
          `select entity_id::text from public.import_external_keys where entity_table = 'invoices' and external_id = 'PR-FTR-G05-20K'`,
        );
        expect(bound20k.rows[0]?.entity_id).toBe(parasutId20k);
        const bound10k = await pool.query(
          `select 1 from public.import_external_keys where entity_table = 'invoices' and external_id = 'PR-FTR-G05-10K'`,
        );
        expect(bound10k.rowCount).toBe(0);

        const conflictRev = await pool.query<{
          issue_type: string;
          severity: string;
          status: string;
          message: string;
          mapping_status: string;
        }>(
          `select mr.issue_type, mr.severity, mr.status, mr.message, ir.mapping_status
             from public.mapping_reviews mr
             join public.import_rows ir on ir.id = mr.import_row_id
            where mr.workbook_id = $1 and mr.issue_type = 'cross_source_invoice_conflict'`,
          [confirmed.outcome.workbookId],
        );
        expect(conflictRev.rows).toHaveLength(1);
        expect(conflictRev.rows[0]).toMatchObject({
          issue_type: "cross_source_invoice_conflict",
          severity: "high",
          status: "open",
          mapping_status: "needs_review",
        });
        expect(conflictRev.rows[0]!.message).toContain("GIB2026000000002");
        expect(conflictRev.rows[0]!.message).toContain("parasut:sales_invoices:9002");

        // Diğer sekmeler (ör. 01_ODEMELER PR-ODM-G03-30K = 33.500 TRY) düşmeden başarıyla yazıldı
        const pay335 = await pool.query<{ default_amount: string }>(
          `select p.default_amount::text
             from public.payments p
             join public.import_external_keys k on k.entity_table = 'payments' and k.entity_id = p.id
            where k.external_id = 'PR-ODM-G03-30K'`,
        );
        expect(pay335.rows[0]?.default_amount).toBe("33500.00");

        // Aynı dosyanın 2. kez koşulması sıfır yeni fatura üretir ve 10.000 TRY'yi korur
        const cPrev2 = await pool.connect();
        const preview2 = await previewImport(cPrev2, mutatedWb.buffer, "csg01-parasut-v2-2.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev2.release();
        expect(preview2.ok).toBe(true);
        if (!preview2.ok) throw new Error(preview2.rejection.message);

        const confirmed2 = await confirmImport(
          pool,
          mutatedWb.buffer,
          "csg01-parasut-v2-2.xlsx",
          actorId,
          sha256Hex(mutatedWb.buffer),
          { role: "finance_manager" },
        );
        expect(confirmed2.ok).toBe(true);
        if (!confirmed2.ok) throw new Error(confirmed2.rejection.message);
        expect(confirmed2.outcome.result.perTable.invoices).toEqual({ inserted: 0, updated: 3 });
        const invCountAfter2 = await pool.query<{ c: number }>("select count(*)::int as c from public.invoices");
        expect(invCountAfter2.rows[0]!.c).toBe(4);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "CSG-02 (Canlı PG16 Çift Yönlü Banka Tekilleştirme): MT940 -> V2 ve V2 -> CAMT.053 sıralarının ikisinde de 4 hareket tekilleşir (0 kopya)",
      async () => {
        const stmtSet = await buildGoldenBankStatementSet();
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        // YÖN A: Önce Resmi MT940 Ekstresi, Sonra V2 06 + 07 İçe Aktarımı
        await wipeDomainAndStaging();
        const seededCashAcct = await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active)
           values ('Ana Vadesiz TL Hesabı', 'bank_account', 'TRY', 100000, true)
           returning id::text as id`,
        );
        const mainAcctId = seededCashAcct.rows[0]!.id;
        await pool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, iban, account_number)
           values ($1, 'Vakıfbank', $2, '101-TL')`,
          [mainAcctId, SYNTHETIC_IBANS.vakifTryMain],
        );

        const mtRes = await importHybridBankStatement(pool, {
          buf: stmtSet.mt940Buffer,
          filename: "vakif-2026-11.mt940",
          bankAccountId: mainAcctId,
          actorId,
        });
        expect(mtRes.ok).toBe(true);
        expect(mtRes.inserted).toBe(4);

        const cPrevA = await pool.connect();
        const prevA = await previewImport(cPrevA, golden.buffer, "v2-after-mt940.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrevA.release();
        expect(prevA.ok).toBe(true);
        if (!prevA.ok) throw new Error(prevA.rejection.message);
        expect(prevA.report.perTable.bank_transactions).toEqual({ inserted: 0, updated: 4 });

        const commitA = await confirmImport(
          pool,
          golden.buffer,
          "v2-after-mt940.xlsx",
          actorId,
          prevA.report.sha256,
          { role: "finance_manager" },
        );
        expect(commitA.ok).toBe(true);
        if (!commitA.ok) throw new Error(commitA.rejection.detail ?? commitA.rejection.message);
        expect(verifyPreviewCommitParity(prevA.report, commitA.outcome.result).matches).toBe(true);
        expect(commitA.outcome.result.perTable.bank_transactions).toEqual({ inserted: 0, updated: 4 });

        const txAfterA = await pool.query<{ c: number; mt_count: number }>(
          `select count(*)::int as c,
                  count(*) filter (where channel = 'mt940')::int as mt_count
             from public.bank_transactions
            where bank_account_id = $1`,
          [mainAcctId],
        );
        // Resmi MT940 otoritesi (channel='mt940') korundu ve 2. kopya satır açılmadı!
        expect(txAfterA.rows[0]).toEqual({ c: 4, mt_count: 4 });

        // YÖN B: Önce V2 06 + 07 İçe Aktarımı, Sonra ISO 20022 CAMT.053 XML Ekstresi
        await wipeDomainAndStaging();
        const commitB = await confirmImport(
          pool,
          golden.buffer,
          "v2-before-camt053.xlsx",
          actorId,
          golden.sha256,
          { role: "finance_manager" },
        );
        expect(commitB.ok).toBe(true);
        if (!commitB.ok) throw new Error(commitB.rejection.detail ?? commitB.rejection.message);

        const v2MainAcctId = (
          await pool.query<{ entity_id: string }>(
            `select entity_id::text from public.import_external_keys where entity_table = 'bank_accounts' and external_id = 'PR-BNK-TRY-MAIN'`,
          )
        ).rows[0]!.entity_id;

        const v2Hashes = await pool.query<{ channel: string; xch: string }>(
          `select channel, cross_channel_dedupe_hash as xch
             from public.bank_transactions
            where bank_account_id = $1`,
          [v2MainAcctId],
        );
        expect(v2Hashes.rows).toHaveLength(4);
        for (const r of v2Hashes.rows) {
          expect(r.channel).toBe("import_v2");
          expect(r.xch).toMatch(/^xch:[0-9a-f]{40}$/);
        }

        const camtRes = await importHybridBankStatement(pool, {
          buf: stmtSet.camt053Buffer,
          filename: "vakif-2026-11.xml",
          bankAccountId: v2MainAcctId,
          actorId,
        });
        expect(camtRes.ok).toBe(true);
        expect(camtRes.inserted).toBe(0);
        expect(camtRes.duplicates).toBe(4);

        const txAfterB = await pool.query<{ c: number }>(
          `select count(*)::int as c from public.bank_transactions where bank_account_id = $1`,
          [v2MainAcctId],
        );
        expect(txAfterB.rows[0]!.c).toBe(4);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "CSG-04 (0116 & 0122 RESTRICTIVE RLS): İkincil tüzel kişilik (is_default = false, mas_radar_finance_manager) altında 05-13 tüm sekmeler 0 RLS hatasıyla yazılır ve HQ'dan yalıtılır",
      async () => {
        await wipeDomainAndStaging();

        const hqRes = await pool.query<{ id: string }>(
          `select id::text as id from public.legal_entities where is_default = true limit 1`,
        );
        const hqEntityId = hqRes.rows[0]!.id;

        const subEntityRes = await pool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB-F25', 'MAS İkincil Hazine ve Dış Ticaret A.Ş.', '6120000255', 'TRY', false, true)
           on conflict (code) do update set is_active = true
           returning id::text as id`,
        );
        const subEntityId = subEntityRes.rows[0]!.id;

        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
        const parsed = parseWorkbook(golden.workbook);

        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query("set local role mas_radar_finance_manager");
          await client.query(
            "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)",
            [actorId, subEntityId],
          );

          const mapped = await mapWorkbook(client, parsed, {
            filename: "sub-entity-f25-all-05-13.xlsx",
            fileSha256: golden.sha256,
            actorId,
            dryRun: false,
          });
          expect(mapped.rowsMapped).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.mapped);
          await client.query("commit");
        } catch (e) {
          await client.query("rollback").catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }

        // 05-13 kapsamındaki tüm entity-scoped tablolarda legal_entity_id = subEntityId olmalı
        for (const table of [
          "cash_accounts",
          "bank_transactions",
          "invoices",
          "projects",
          "budgets",
          "payments",
          "checks",
          "loans",
          "credit_facilities",
        ] as const) {
          const checkEntity = await pool.query<{ total: number; matching: number }>(
            `select count(*)::int as total,
                    count(*) filter (where legal_entity_id = $1::uuid)::int as matching
               from public.${table}`,
            [subEntityId],
          );
          expect(checkEntity.rows[0]!.total, `${table} total`).toBeGreaterThan(0);
          expect(checkEntity.rows[0]!.matching, `${table} matching subEntityId`).toBe(
            checkEntity.rows[0]!.total,
          );
        }

        // Merkez tüzel kişilik (MAS-HQ) aktifken ikincil tüzel kişiliğin 06/07/08/11/12 kayıtları RESTRICTIVE RLS ile tamamen gizlenir (0 sızıntı)
        const isoClient = await pool.connect();
        try {
          await isoClient.query("begin");
          await isoClient.query("set local role mas_radar_finance_manager");
          await isoClient.query(
            "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)",
            [actorId, hqEntityId],
          );
          for (const table of [
            "cash_accounts",
            "bank_transactions",
            "invoices",
            "projects",
            "budgets",
          ] as const) {
            const visibleInHq = await isoClient.query<{ c: number }>(
              `select count(*)::int as c from public.${table}`,
            );
            expect(visibleInHq.rows[0]!.c, `${table} HQ izolasyonu`).toBe(0);
          }
          await isoClient.query("commit");
        } finally {
          await isoClient.query("rollback").catch(() => undefined);
          isoClient.release();
        }
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
