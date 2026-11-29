// F3.4 · Banka ve Açılış (FIN-03 4 Yüzey Paritesi, CSG-02 Döviz & Çapraz-Kanal Tekilleştirme,
// CSG-05 Mutabakat Zamanı & Beyan-Türetilen Farkı, 4 Format Ekstre, Valör, Manuel Eşleştirme & Geri Alma).
//
// Kapsam:
//   1. Bellek-içi bağımsız oracle & sözleşme testleri (DB gerektirmez, her ortamda çalışır):
//      - `buildGoldenBankStatementSet` 4 format (`MT940`, `CAMT.053`, `CSV`, `XLSX`) ayrıştırma,
//        bağımsız `stated_balance = 137.000,00 TRY` kontrol toplamı, satır içi `[130000, 118000, 142000, 137000]`
//        bakiye dizisi ve V2 `07_BANKA_HAREKETLERI` ile birebir `computeCrossChannelDedupeHash` (`xch:...`) paritesi.
//      - İşlem tarihi (`txn_date`) ile valör tarihi (`value_date`) ayrımı ve döviz doğrulama kuralları (`BLANK != ZERO`).
//   2. Harcanabilir PostgreSQL 16 (`mas_radar_f34_verify`) gerçek uçtan uca kanıtı:
//      - `FIN-03`: `opening_balance IS NULL` iken Ana Ekran (`overview-snapshot`), Hazine (`/finance/treasury` & `/finance/bank`),
//        Nakit Akışı (`13-week` & `live-hybrid`) ve Yönetim Defteri (`100/102` GL / 4-Way Health) yüzeylerinin tamamının
//        uydurma `0` dönmeyip `null` / `unknownOpeningCount > 0` döndüğü; yetkili `500.99` açılış onayı sonrası
//        dört yüzeyin de kuruşu kuruşuna aynı bakiyede (`152.200,00 TRY` saf TRY, `155.200,00 TRY` konsolide @ USD=30) birleştiği.
//      - 4 resmi ekstre formatının (`MT940`, `CAMT.053`, `CSV`, `XLSX`) `importBankStatement` üzerinden `stated_balance = 137.000,00 TRY`
//        mutabakatı, aynı/farklı format ve V2 `07_BANKA_HAREKETLERI` çapraz yüklemelerinde `0` çoğalma (`CSG-02`).
//      - `USD` banka hesabına `USD` ekstre yüklenmesinde `bank_transactions.currency = 'USD'` korunumu, `TRY` hesabına
//        yabancı para (`USD`/`EUR`) veya geçersiz dövizli ekstre yüklenmesinin `0` yazımla reddedilmesi ve `CSG-04` ikincil tüzel kişilik RLS izolasyonu.
//      - Manuel eşleştirme (`payment_instances`, `invoices`, `checks`, `loan_installments` + `G05` çoklu fatura tahsisi),
//        hesap mutabakatı (`reconciled_at` — `CSG-05`), eşleştirme geri alma (`unmatchTransaction`), yönetim defteri storno,
//        `audit_logs` izi ve kapalı dönem (`period_locked`) reddi.

import Big from "big.js";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ignoreTransaction,
  importBankStatement,
  loadOpenManualMatchTargets,
  loadRecentResolvedBankTransactions,
  loadReconciliationSummary,
  loadUnmatchedQueue,
  manualMatchBankTransaction,
  reconcileBankAccount,
  runMatcher,
  unignoreTransaction,
  unmatchTransaction,
} from "@/lib/bank/engine";
import {
  detectInlineAmountCurrency,
  detectStatementColumns,
  normalizeStatementCurrency,
  parseStatementDate,
  resolveSignedAmount,
  statementColumnsUsable,
} from "@/lib/bank/rules";
import { loadHybridCashMonths } from "@/lib/cashflow/live-hybrid";
import { PERIOD_LOCKED_USER_MESSAGE, reopenCashflowPeriod } from "@/lib/cashflow/period-lock";
import {
  buildAutoSeeded13WeekForecast,
  buildConsolidated13WeekForecast,
} from "@/lib/cashflow/rolling-13w-engine";
import { DomainError } from "@/lib/domain-error";
import {
  loadOverviewCanonicalKpis,
  loadOverviewSnapshot,
} from "@/lib/home/overview-snapshot";
import { cellsToRows, sheetCells } from "@/lib/importers/row-utils";
import { safeParseStatementBuffer } from "@/lib/importers/statement-parser";
import { confirmImport, previewImport, verifyPreviewCommitParity } from "@/lib/importers/v2/service";
import { computeCrossChannelDedupeHash } from "@/lib/integrations/parasut/mappers";
import {
  loadManagementLedgerOverview,
  rebuildOrSyncManagementLedger,
} from "@/lib/ledger/posting-engine";
import { allocateBankTransaction } from "@/lib/receivables/engine";
import { loadFourWaySubledgerHealth } from "@/lib/reconciliation/four-way-health";
import {
  loadCashPositions,
  loadLiquidityGap,
  loadPositionSummary,
  loadUnknownOpeningAccountCount,
  upsertCashOrBankAccountWithOpeningBalance,
} from "@/lib/treasury/engine";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  buildGoldenBankStatementSet,
  buildGoldenV2RowMap,
  buildGoldenV2WorkbookBuffer,
  computeSyntheticTurkishIban,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
  SYNTHETIC_IBANS,
} from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  ORACLE_TCMB_RATES_COMPLETE,
  oraConsolidateCurrencies,
  oraMoneyNum,
  oraMultiInvoiceAllocation,
  oraRolling13WeekChain,
} from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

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

describe("F3.4 · Bellek-içi Bağımsız Ekstre Kontrol Toplamı, 4 Format Paritesi, Valör ve Döviz Kuralları", () => {
  it("buildGoldenBankStatementSet içindeki MT940, CAMT.053, CSV ve XLSX formatlarının tamamı stated_balance = 137.000,00 TRY ve aynı xch:... karmasını üretir", async () => {
    const stmtSet = await buildGoldenBankStatementSet();
    const v2BankRows = buildGoldenV2RowMap()["07_BANKA_HAREKETLERI"]!;
    const syntheticAccountId = "00000000-0000-4000-8000-00000000f340";

    const v2CrossHashes = v2BankRows.map((r) => {
      const signed = r.yon === "outflow" ? -Math.abs(Number(r.tutar)) : Math.abs(Number(r.tutar));
      return computeCrossChannelDedupeHash({
        bankAccountId: syntheticAccountId,
        txnDate: String(r.islem_tarihi),
        amount: signed,
        currency: String(r.para_birimi),
        reference: String(r.referans_no),
      });
    });

    const formatInputs = [
      { label: "mt940", filename: "vakif-2026-11.mt940", buf: stmtSet.mt940Buffer },
      { label: "camt053", filename: "vakif-2026-11.xml", buf: stmtSet.camt053Buffer },
      { label: "csv", filename: "vakif-2026-11.csv", buf: stmtSet.csvBuffer },
      { label: "xlsx", filename: "vakif-2026-11.xlsx", buf: stmtSet.xlsxBuffer },
    ] as const;

    for (const fmt of formatInputs) {
      const parsed = await safeParseStatementBuffer(fmt.buf, fmt.filename);
      expect(parsed.ok, `${fmt.label} parse ok`).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.format).toBe(fmt.label);

      const ws = parsed.workbook.Sheets[parsed.workbook.SheetNames[0]!]!;
      const rows = cellsToRows(sheetCells(ws));
      expect(rows.length, `${fmt.label} header + 4 data rows`).toBe(5);

      const header: Record<string, string> = {};
      for (const [col, c] of Object.entries(rows[0]!.cells)) {
        header[col] = String(c.w ?? c.v);
      }
      const cols = detectStatementColumns(header);
      expect(statementColumnsUsable(cols), `${fmt.label} usable cols`).toBe(true);
      expect(cols.currency, `${fmt.label} currency col`).toBeDefined();
      expect(cols.balance, `${fmt.label} balance col`).toBeDefined();

      let runningOracle = new Big(GOLDEN_PR_ORACLE.bankStatements.openingBalanceTry);
      let inflowOracle = new Big(0);
      let outflowOracle = new Big(0);
      const parsedRunningBalances: number[] = [];
      const parsedCrossHashes: string[] = [];

      for (let i = 1; i < rows.length; i++) {
        const c = rows[i]!.cells;
        const txnDate = parseStatementDate(c[cols.txn_date!]?.w ?? c[cols.txn_date!]?.v);
        const valDate = parseStatementDate(c[cols.value_date!]?.w ?? c[cols.value_date!]?.v);
        const signed = resolveSignedAmount({ amount: c[cols.amount!]?.w ?? c[cols.amount!]?.v });
        const rowCcy = normalizeStatementCurrency(c[cols.currency!]?.w ?? c[cols.currency!]?.v);
        const rowBal = resolveSignedAmount({ amount: c[cols.balance!]?.w ?? c[cols.balance!]?.v });
        const ref = String(c[cols.reference!]?.w ?? c[cols.reference!]?.v ?? "").trim();

        expect(txnDate).toBeTruthy();
        expect(valDate).toBe(txnDate);
        expect(signed).toBeTruthy();
        expect(rowCcy).toBe("TRY");
        expect(rowBal).toBeTruthy();

        const amtBig = new Big(signed!);
        if (amtBig.gt(0)) inflowOracle = inflowOracle.plus(amtBig);
        else outflowOracle = outflowOracle.plus(amtBig);
        runningOracle = runningOracle.plus(amtBig);

        parsedRunningBalances.push(oraMoneyNum(rowBal!));
        parsedCrossHashes.push(
          computeCrossChannelDedupeHash({
            bankAccountId: syntheticAccountId,
            txnDate: txnDate!,
            amount: signed!,
            currency: rowCcy,
            reference: ref,
          }),
        );
      }

      expect(oraMoneyNum(inflowOracle)).toBe(GOLDEN_PR_ORACLE.bankStatements.totalInflowTry);
      expect(oraMoneyNum(outflowOracle)).toBe(GOLDEN_PR_ORACLE.bankStatements.totalOutflowTry);
      expect(oraMoneyNum(runningOracle)).toBe(GOLDEN_PR_ORACLE.bankStatements.statedClosingBalanceTry);
      expect(parsedRunningBalances).toEqual([...GOLDEN_PR_ORACLE.bankStatements.runningBalancesTry]);
      expect(parsedCrossHashes).toEqual(v2CrossHashes);

      if (parsed.statementMeta) {
        expect(parsed.statementMeta.statementCurrency).toBe("TRY");
        expect(oraMoneyNum(parsed.statementMeta.openingBalance!)).toBe(100000);
        expect(oraMoneyNum(parsed.statementMeta.closingBalance!)).toBe(137000);
        expect(parsed.statementMeta.closingBalanceDate).toBe("2026-11-28");
      }
    }
  });

  it("işlem tarihi (txn_date) ile valör tarihi (value_date) ayrımını MT940, CAMT.053 ve CSV'de korur; döviz uydurmaz", async () => {
    const valLagIban = SYNTHETIC_IBANS.vakifTryMain;
    // MT940 :61:YYMMDDMMDD -> Valör 261201 (2026-12-01), İşlem 1128 (2026-11-28)
    const mtLag = Buffer.from(
      [
        ":20:STMTVAL01",
        `:25:${valLagIban}`,
        ":60F:C261128TRY50000,00",
        ":61:2612011128C15000,00NTRFCUSTVAL//REF-VAL-01",
        ":86:CUMA POS TAHSILATI PAZARTESI VALORLU",
        ":62F:C261128TRY65000,00",
        "-}",
      ].join("\r\n"),
      "utf8",
    );
    const parsedMt = await safeParseStatementBuffer(mtLag, "valor-farki.mt940");
    expect(parsedMt.ok).toBe(true);
    if (parsedMt.ok) {
      const rows = cellsToRows(sheetCells(parsedMt.workbook.Sheets.Sheet1!));
      const header: Record<string, string> = {};
      for (const [col, c] of Object.entries(rows[0]!.cells)) header[col] = String(c.w ?? c.v);
      const cols = detectStatementColumns(header);
      const dRow = rows[1]!.cells;
      expect(parseStatementDate(dRow[cols.txn_date!]?.v)).toBe("2026-11-28");
      expect(parseStatementDate(dRow[cols.value_date!]?.v)).toBe("2026-12-01");
    }

    const camtLag = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
      <Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
        <BkToCstmrStmt><Stmt>
          <Acct><Id><IBAN>${valLagIban}</IBAN></Id><Ccy>USD</Ccy></Acct>
          <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="USD">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-11-01</Dt></Dt></Bal>
          <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="USD">350.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-11-28</Dt></Dt></Bal>
          <Ntry>
            <Amt Ccy="USD">250.00</Amt>
            <CdtDbtInd>CRDT</CdtDbtInd>
            <BookgDt><Dt>2026-11-28</Dt></BookgDt>
            <ValDt><Dt>2026-12-02</Dt></ValDt>
            <AcctSvcrRef>SWIFT-USD-01</AcctSvcrRef>
            <NtryDtls><TxDtls><RmtInf><Ustrd>USD Ihracat Bedeli T+2 Valor</Ustrd></RmtInf></TxDtls></NtryDtls>
          </Ntry>
        </Stmt></BkToCstmrStmt>
      </Document>`,
      "utf8",
    );
    const parsedCamt = await safeParseStatementBuffer(camtLag, "usd-valor.xml");
    expect(parsedCamt.ok).toBe(true);
    if (parsedCamt.ok) {
      expect(parsedCamt.statementMeta?.statementCurrency).toBe("USD");
      expect(parsedCamt.statementMeta?.closingBalance).toBe("350.00");
      const rows = cellsToRows(sheetCells(parsedCamt.workbook.Sheets.Sheet1!));
      const header: Record<string, string> = {};
      for (const [col, c] of Object.entries(rows[0]!.cells)) header[col] = String(c.w ?? c.v);
      const cols = detectStatementColumns(header);
      const dRow = rows[1]!.cells;
      expect(parseStatementDate(dRow[cols.txn_date!]?.v)).toBe("2026-11-28");
      expect(parseStatementDate(dRow[cols.value_date!]?.v)).toBe("2026-12-02");
      expect(normalizeStatementCurrency(dRow[cols.currency!]?.v)).toBe("USD");
    }

    expect(normalizeStatementCurrency("")).toBeNull();
    expect(normalizeStatementCurrency("XAU_GOLD")).toBe("INVALID:XAU_GOLD");
    expect(detectInlineAmountCurrency("15.000,00 EUR")).toBe("EUR");
  });
});

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F3.4 · Harcanabilir PostgreSQL 16 (mas_radar_f34_verify) FIN-03 4 Yüzey Paritesi, CSG-02, CSG-05 ve Manuel Eşleştirme Kanıtı",
  () => {
    const DB_TEST_TIMEOUT_MS = Math.max(SUBPROCESS_TEST_TIMEOUT_MS, 300_000);
    let pool: Pool;
    let actorId: string;

    const RESET_TABLES = [
      "import_external_keys",
      "mapping_reviews",
      "import_rows",
      "source_cells",
      "source_sheets",
      "bank_transaction_match_candidates",
      "bank_transactions",
      "bank_accounts",
      "cash_accounts",
      "payment_run_items",
      "payment_runs",
      "payment_instances",
      "payments",
      "check_events",
      "check_bordros",
      "checks",
      "loan_installments",
      "loans",
      "cashflow_lines",
      "cashflow_months",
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
      "management_journal_lines",
      "management_journal_entries",
      "source_workbooks",
      "parties",
      "categories",
    ];

    async function wipeDomainAndStaging(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("set local session_replication_role = 'replica'");
        await client.query(
          `update public.accounting_periods
              set status = 'open',
                  locked_at = null,
                  locked_by = null,
                  lock_fingerprint = null,
                  reopened_at = null,
                  reopened_by = null,
                  reopen_reason = null
            where status <> 'open'`,
        );
        await client.query(
          `do $$
           declare
             v_tbl text;
             v_has_rows boolean;
           begin
             foreach v_tbl in array $q$${`{${RESET_TABLES.join(",")}}`}$q$::text[] loop
               execute format('select exists (select 1 from public.%I limit 1)', v_tbl) into v_has_rows;
               if v_has_rows then
                 execute format('delete from public.%I', v_tbl);
               end if;
             end loop;
           end $$`,
        );
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      pool = new Pool({
        connectionString: DISPOSABLE_DB_URL!,
        max: 2,
        idleTimeoutMillis: 300_000,
      });
      const dbRes = await pool.query<{ d: string }>("select current_database() as d");
      const currentDb = dbRes.rows[0]!.d;
      if (!isDisposableDatabaseName(currentDb)) {
        throw new Error(`GÜVENLİK İHLALİ: '${currentDb}' harcanabilir doğrulama veritabanı değil!`);
      }
      const userRes = await pool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role)
         values ('f34-cfo-admin', 'DISABLED-NOT-A-CREDENTIAL', 'F3.4 CFO Admin', 'admin')
         on conflict (username) do update set role = 'admin'
         returning id::text as id`,
      );
      actorId = userRes.rows[0]!.id;
    }, DB_TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (pool) {
        await pool.end();
      }
    }, DB_TEST_TIMEOUT_MS);

    it(
      "1) FIN-03 4 Yüzey Paritesi & G04/G06: opening_balance IS NULL iken 4 yüzeyin tamamı null döner; 500.99 açılış onayı sonrası Ana Ekran, Hazine, Nakit Akışı (13H + Live-Hybrid) ve Yönetim Defteri (100/102 GL) kuruşu kuruşuna aynı bakiyeyi verir",
      async () => {
        await wipeDomainAndStaging();

        // A) Açılış bakiyesi NULL olan Garanti BBVA hesabı dahil 4 hesabı oluştur:
        //    1) Vakıfbank Ana Vadesiz TL: 100.000,00 TRY açılış (500.99 işli) + resmi ekstre (+37.000 net -> 137.000,00 TRY)
        //    2) Merkez Kasa TRY (G06): 200,00 TRY açılış (500.99 işli)
        //    3) Denizbank İhracat USD (G06): 100,00 USD açılış (kur yokken provisional_fx, TCMB USD=30 sonrası 3.000,00 TRY)
        //    4) Garanti BBVA İkincil TL: openingBalance = null (FIN-03 kilidi!)
        const mainBank = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Ana Vadesiz TL Hesabı",
            kind: "bank",
            currency: "TRY",
            openingBalance: 100000,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.vakifTryMain,
            bankName: "Vakıfbank",
            accountNumber: "101-TL",
            overdraftLimit: 250000,
          },
          actorId,
        );
        expect(mainBank.openingJournalEntryId).toBeTruthy();

        const cashG06 = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Merkez Kasa TRY (G06)",
            kind: "cash",
            currency: "TRY",
            openingBalance: 200,
            openingBalanceDate: "2026-11-01",
          },
          actorId,
        );
        expect(cashG06.openingJournalEntryId).toBeTruthy();

        // G06: Önce TCMB kuru YOKKEN USD hesabı aç -> provisional_fx, kur uydurulmaz!
        const usdG06BeforeRate = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "İhracat Vadesiz USD (G06)",
            kind: "bank",
            currency: "USD",
            openingBalance: 100,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.denizUsdG06,
            bankName: "Denizbank",
            accountNumber: "202-USD",
          },
          actorId,
        );
        expect(usdG06BeforeRate.openingJournalEntryId).toBeTruthy();

        const nullOpenTry = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "İkincil Tahsilat TL (FIN-03 Açılış Eksik)",
            kind: "bank",
            currency: "TRY",
            openingBalance: null,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.garantiTryNullOpen,
            bankName: "Garanti BBVA",
            accountNumber: "303-TL",
          },
          actorId,
        );
        expect(nullOpenTry.openingBalance).toBeNull();
        expect(nullOpenTry.openingJournalEntryId).toBeNull();

        // Resmi MT940 ekstresini Ana Vadesiz TL hesabına yükle (+30.000 -12.000 +24.000 -5.000 = +37.000 TRY)
        const stmtSet = await buildGoldenBankStatementSet();
        const mtImp = await importBankStatement(
          pool,
          stmtSet.mt940Buffer,
          "vakif-2026-11.mt940",
          mainBank.cashAccountId,
          actorId,
        );
        expect(mtImp.ok).toBe(true);
        expect(mtImp.inserted).toBe(4);
        expect(mtImp.statedClosingBalance).toBe(137000);

        // ── KANIT 1A: opening_balance IS NULL iken 4 yüzeyin HİÇBİRİ 0 uydurmaz! ──
        const unknownCountBefore = await loadUnknownOpeningAccountCount(pool);
        expect(unknownCountBefore).toEqual({
          totalUnknown: 1,
          byCurrency: [{ currency: "TRY", count: 1 }],
        });

        // Yüzey 1: Ana Ekran (overview-snapshot + canonical-kpis)
        const overviewBefore = await loadOverviewSnapshot(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        const canonicalBefore = await loadOverviewCanonicalKpis(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(overviewBefore.heroPrimary.unknownOpeningCount).toBe(1);
        expect(overviewBefore.heroPrimary.freeCashTryOnly).toBeNull();
        expect(overviewBefore.heroPrimary.freeCashConsolidatedTry).toBeNull();
        expect(canonicalBefore.treasuryCash.unknownOpeningCountTry).toBe(1);
        expect(canonicalBefore.treasuryCash.availableNowTry).toBeNull();
        expect(canonicalBefore.cashSourceStatus).toBe("PARTIAL_MISSING_OPENING");

        // Yüzey 2: Hazine & Banka (/finance/treasury & /finance/bank)
        const posSummaryBefore = await loadPositionSummary(pool);
        const tryPosBefore = posSummaryBefore.find((s) => s.currency === "TRY")!;
        const usdPosBefore = posSummaryBefore.find((s) => s.currency === "USD")!;
        expect(tryPosBefore.unknownOpeningCount).toBe(1);
        expect(tryPosBefore.availableNow).toBeNull();
        expect(tryPosBefore.totalDerived).toBeNull();
        expect(usdPosBefore.unknownOpeningCount).toBe(0);
        expect(usdPosBefore.availableNow).toBe(100);

        const gapsBefore = await loadLiquidityGap(pool);
        for (const g of gapsBefore.filter((x) => x.currency === "TRY")) {
          expect(g.status).toBe("unknown_opening_balance");
          expect(g.availableNow).toBeNull();
          expect(g.projectedContracted).toBeNull();
        }

        const bankReconBefore = await loadReconciliationSummary(pool);
        const nullBankRecon = bankReconBefore.find((r) => r.bankAccountId === nullOpenTry.cashAccountId)!;
        expect(nullBankRecon.openingKnown).toBe(false);
        expect(nullBankRecon.derivedBalance).toBeNull();
        expect(nullBankRecon.statedMinusDerived).toBeNull();

        // Yüzey 3: Nakit Akışı (13-Week Rolling + Live-Hybrid)
        const r13wTryBefore = await buildAutoSeeded13WeekForecast(pool, {
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
          currency: "TRY",
        });
        const r13wConsBefore = await buildConsolidated13WeekForecast(pool, {
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
        });
        const hybridBefore = await loadHybridCashMonths(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(r13wTryBefore.unknownOpeningCount).toBe(1);
        expect(r13wTryBefore.openingCash).toBeNull();
        expect(r13wTryBefore.weeks[0]!.closingBalance).toBeNull();
        expect(r13wConsBefore.forecast.unknownOpeningCount).toBeGreaterThanOrEqual(1);
        expect(r13wConsBefore.forecast.openingCash).toBeNull();
        expect(hybridBefore.unknownOpeningCount).toBe(1);
        expect(hybridBefore.hasUnknownOpeningBalances).toBe(true);
        expect(hybridBefore.openingBalance).toBeNull();
        expect(hybridBefore.sourceStatus).toBe("PARTIAL_MISSING_OPENING");
        expect(hybridBefore.epistemicBasis).toBe("UNKNOWN");

        // Yüzey 4: Yönetim Defteri & 4-Yönlü Sağlık
        const fourWayBefore = await loadFourWaySubledgerHealth(pool);
        const bankPillarBefore = fourWayBefore.pillars.find((p) => p.key === "bank_102")!;
        expect(bankPillarBefore.status).toBe("unknown_opening_balance");
        expect(bankPillarBefore.subledgerTry).toBeNull();
        expect(bankPillarBefore.unknownOpeningCount).toBe(1);

        // ── KANIT 1B: Yetkili operatör FIN-03 açılışını tamamlar (önce 10.000 -> sonra 15.000 güncellemesiyle
        //    eski 500.99 fişinin storno edilip yeni 500.99 fişi kesildiğini de doğrular) + TCMB USD=30.0000 ──
        await pool.query(
          `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source, source_ref)
           values ('USD', 'TRY', $1::numeric, '2026-11-01'::date, 'tcmb', 'TCMB_EVDS_SYNTHETIC'),
                  ('USD', 'TRY', $1::numeric, $2::date, 'tcmb', 'TCMB_EVDS_SYNTHETIC')`,
          [ORACLE_TCMB_RATES_COMPLETE.USD, GOLDEN_CUTOFF_DATE_ISTANBUL],
        );

        // USD hesabının provisional_fx açılış fişini resmi TCMB kuruyla değerle / yenile
        await rebuildOrSyncManagementLedger(pool, actorId);

        const firstFill = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            cashAccountId: nullOpenTry.cashAccountId,
            openingBalance: 10000,
            openingBalanceDate: "2026-11-01",
          },
          actorId,
        );
        expect(firstFill.openingJournalEntryId).toBeTruthy();

        const updatedFill = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            cashAccountId: nullOpenTry.cashAccountId,
            openingBalance: 15000,
            openingBalanceDate: "2026-11-01",
          },
          actorId,
        );
        expect(updatedFill.openingJournalEntryId).toBeTruthy();
        expect(updatedFill.openingJournalEntryId).not.toBe(firstFill.openingJournalEntryId);

        // Eski 10.000 TRY açılış fişi 'reversed' olmalı, yeni 15.000 TRY fişi 'posted' olmalı
        const oldJe = await pool.query<{ status: string }>(
          "select status from public.management_journal_entries where id = $1",
          [firstFill.openingJournalEntryId],
        );
        const newJe = await pool.query<{ status: string }>(
          "select status from public.management_journal_entries where id = $1",
          [updatedFill.openingJournalEntryId],
        );
        expect(oldJe.rows[0]?.status).toBe("reversed");
        expect(newJe.rows[0]?.status).toBe("posted");

        // Banka hareketlerini yönetim defterine senkronize et (102 <-> 102.99 geçici fişleri)
        await rebuildOrSyncManagementLedger(pool, actorId);

        // Bağımsız Oracle Hesabı (Big.js, üretim motorundan tamamen bağımsız):
        //   Saf TRY: 100.000 (Ana açılış) + 37.000 (4 ekstre hareketi) + 200 (Kasa G06) + 15.000 (Garanti açılış) = 152.200,00 TRY
        //   USD @ TCMB 30: 100 USD × 30,0000 = 3.000,00 TRY
        //   Konsolide Toplam: 152.200,00 + 3.000,00 = 155.200,00 TRY
        const oraclePureTry = oraMoneyNum(
          new Big(100000).plus(30000).minus(12000).plus(24000).minus(5000).plus(200).plus(15000),
        );
        const oracleConsolidated = oraConsolidateCurrencies(
          [
            { amount: oraclePureTry, currency: "TRY" },
            { amount: 100, currency: "USD" },
          ],
          { USD: ORACLE_TCMB_RATES_COMPLETE.USD },
        );
        expect(oraclePureTry).toBe(152200);
        expect(oracleConsolidated.consolidatedTry).toBe(155200);

        // Yüzey 1: Ana Ekran (overview-snapshot + canonical-kpis)
        const overviewAfter = await loadOverviewSnapshot(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        const canonicalAfter = await loadOverviewCanonicalKpis(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(overviewAfter.heroPrimary.unknownOpeningCount).toBe(0);
        expect(overviewAfter.heroPrimary.freeCashTryOnly).toBe(oraclePureTry);
        expect(overviewAfter.heroPrimary.fxCashTryEquivalent).toBe(3000);
        expect(overviewAfter.heroPrimary.freeCashConsolidatedTry).toBe(oracleConsolidated.consolidatedTry);
        expect(canonicalAfter.treasuryCash.unknownOpeningCountTry).toBe(0);
        expect(canonicalAfter.treasuryCash.availableNowTry).toBe(oraclePureTry);
        expect(canonicalAfter.treasuryCash.foreignBuckets).toEqual([
          expect.objectContaining({
            currency: "USD",
            availableNow: 100,
            unknownOpeningCount: 0,
          }),
        ]);
        expect(canonicalAfter.cashSourceStatus).toBe("COMPLETE");

        // Yüzey 2: Hazine & Banka (/finance/treasury & /finance/bank)
        const posSummaryAfter = await loadPositionSummary(pool);
        const tryPosAfter = posSummaryAfter.find((s) => s.currency === "TRY")!;
        const usdPosAfter = posSummaryAfter.find((s) => s.currency === "USD")!;
        expect(tryPosAfter.unknownOpeningCount).toBe(0);
        expect(tryPosAfter.availableNow).toBe(oraclePureTry);
        expect(tryPosAfter.totalDerived).toBe(oraclePureTry);
        expect(usdPosAfter.unknownOpeningCount).toBe(0);
        expect(usdPosAfter.availableNow).toBe(100);

        const cashPositionsAfter = await loadCashPositions(pool);
        const mainPosAfter = cashPositionsAfter.find((p) => p.cashAccountId === mainBank.cashAccountId)!;
        expect(mainPosAfter).toMatchObject({
          openingKnown: true,
          statedBalance: 137000,
          derivedBalance: 137000,
          statedMinusDerived: 0,
        });

        // Yüzey 3: Nakit Akışı (13-Week Rolling + Live-Hybrid)
        const r13wTryAfter = await buildAutoSeeded13WeekForecast(pool, {
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
          currency: "TRY",
        });
        const r13wConsAfter = await buildConsolidated13WeekForecast(pool, {
          asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
        });
        const hybridAfter = await loadHybridCashMonths(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);

        expect(r13wTryAfter.unknownOpeningCount).toBe(0);
        expect(r13wTryAfter.openingCash).toBe(oraclePureTry);
        expect(r13wConsAfter.forecast.unknownOpeningCount).toBe(0);
        expect(r13wConsAfter.forecast.openingCash).toBe(oracleConsolidated.consolidatedTry);
        expect(hybridAfter.unknownOpeningCount).toBe(0);
        expect(hybridAfter.hasUnknownOpeningBalances).toBe(false);
        expect(hybridAfter.sourceStatus).toBe("COMPLETE");
        const novHybrid = hybridAfter.months.find((m) => m.monthStart === "2026-11-01")!;
        expect(novHybrid.closing).toBe(oraclePureTry);

        // Yüzey 4: Yönetim Defteri (TDHP 100 Kasa + 102 Bankalar + 500.99 Açılış Denkleştirme)
        const ledgerOverview = await loadManagementLedgerOverview(pool);
        expect(ledgerOverview.totalDebitTry).toBe(ledgerOverview.totalCreditTry);
        const tb100 = ledgerOverview.trialBalance.find((r) => r.accountCode === "100")!;
        const tb102 = ledgerOverview.trialBalance.find((r) => r.accountCode === "102")!;
        const tb50099 = ledgerOverview.trialBalance.find((r) => r.accountCode === "500.99")!;
        expect(tb100.netBalanceTry).toBe(200);
        // 102: 100.000 (Ana TL açılış) + 37.000 (4 banka hareketi) + 3.000 (100 USD @ 30 açılış) + 15.000 (Garanti TL açılış) = 155.000 TRY
        expect(tb102.netBalanceTry).toBe(155000);
        expect(oraMoneyNum(new Big(tb100.netBalanceTry).plus(tb102.netBalanceTry))).toBe(
          oracleConsolidated.consolidatedTry,
        );
        // 500.99 Alacak bakiyesi: 100.000 + 200 + 3.000 + 15.000 = 118.200,00 TRY (storno edilen 10.000 net 0 etkide!)
        expect(tb50099.creditBalanceTry).toBe(118200);

        // G04: Haftalık zincir kontrolü (100.000 + 30.000 - 12.000 = 118.000 TRY)
        const g04Oracle = oraRolling13WeekChain(100000, [
          { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000 },
          { weekIndex: 2, weekStartIso: "2026-11-30", verifiedInflowTry: 0, verifiedOutflowTry: 0 },
        ]);
        expect(g04Oracle.rows[0]!.closingBalanceTry).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1ClosingTry);
        expect(g04Oracle.rows[1]!.openingBalanceTry).toBe(118000);
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "2) 4 Resmi Ekstre Formatı (MT940, CAMT.053, CSV, XLSX): stated_balance = 137.000,00 TRY, aynı/çapraz format ve V2 07_BANKA_HAREKETLERI çift yönlü 0 çoğalma, stated_minus_derived fark görünürlüğü ve valör ayrımı",
      async () => {
        const stmtSet = await buildGoldenBankStatementSet();
        const formats = [
          { name: "mt940", filename: "stmt.mt940", buf: stmtSet.mt940Buffer },
          { name: "camt053", filename: "stmt.xml", buf: stmtSet.camt053Buffer },
          { name: "csv", filename: "stmt.csv", buf: stmtSet.csvBuffer },
          { name: "xlsx", filename: "stmt.xlsx", buf: stmtSet.xlsxBuffer },
        ] as const;

        // A) Her bir formatı izole hesapta tek başına + aynı format tekrarı + diğer 3 formatla çapraz yükle
        for (const primary of formats) {
          await wipeDomainAndStaging();
          const acct = await upsertCashOrBankAccountWithOpeningBalance(
            pool,
            {
              name: "Ana Vadesiz TL Hesabı",
              kind: "bank",
              currency: "TRY",
              openingBalance: 100000,
              openingBalanceDate: "2026-11-01",
              iban: SYNTHETIC_IBANS.vakifTryMain,
              bankName: "Vakıfbank",
              accountNumber: "101-TL",
            },
            actorId,
          );

          const firstRun = await importBankStatement(
            pool,
            primary.buf,
            primary.filename,
            acct.cashAccountId,
            actorId,
          );
          expect(firstRun.ok, `${primary.name} 1st import`).toBe(true);
          expect(firstRun.format).toBe(primary.name);
          expect(firstRun.inserted).toBe(4);
          expect(firstRun.duplicates).toBe(0);
          expect(firstRun.currency).toBe("TRY");
          expect(firstRun.statedClosingBalance).toBe(137000);

          // Kapanış bakiyesi (stated_balance = 137.000,00 TRY) ve türetilen bakiye (100.000 + 37.000 = 137.000,00 TRY) tam mutabık
          const recon1 = (await loadReconciliationSummary(pool)).find(
            (r) => r.bankAccountId === acct.cashAccountId,
          )!;
          expect(recon1).toMatchObject({
            currency: "TRY",
            transactionCount: 4,
            inflowTotal: 54000,
            outflowTotal: -17000,
            netTotal: 37000,
            availableBalance: 137000,
            derivedBalance: 137000,
            openingKnown: true,
            statedMinusDerived: 0,
            foreignCurrencyCount: 0,
            lastStatementDate: "2026-11-28",
          });

          const dbBalances = await pool.query<{
            amount: string;
            currency: string;
            balance_after: string;
            xch: string;
            channel: string;
          }>(
            `select amount::text, currency, balance_after::text,
                    cross_channel_dedupe_hash as xch, channel
               from public.bank_transactions
              where bank_account_id = $1
              order by txn_date asc, created_at asc`,
            [acct.cashAccountId],
          );
          expect(dbBalances.rows.map((r) => Number(r.balance_after))).toEqual([130000, 118000, 142000, 137000]);
          for (const r of dbBalances.rows) {
            expect(r.currency).toBe("TRY");
            expect(r.channel).toBe(primary.name);
            expect(r.xch).toMatch(/^xch:[0-9a-f]{40}$/);
          }

          // Aynı dosyanın 2. kez yüklenmesi -> 0 yeni satır, 4 duplicate
          const secondRun = await importBankStatement(
            pool,
            primary.buf,
            primary.filename,
            acct.cashAccountId,
            actorId,
          );
          expect(secondRun.ok).toBe(true);
          expect(secondRun.inserted).toBe(0);
          expect(secondRun.duplicates).toBe(4);

          // Diğer 3 formatın aynı hesaba yüklenmesi -> 0 yeni satır, 4 duplicate (CSG-02 cross_channel_dedupe_hash!)
          for (const other of formats) {
            if (other.name === primary.name) continue;
            const crossRun = await importBankStatement(
              pool,
              other.buf,
              other.filename,
              acct.cashAccountId,
              actorId,
            );
            expect(crossRun.ok, `${primary.name} -> ${other.name}`).toBe(true);
            expect(crossRun.inserted, `${primary.name} -> ${other.name} inserted`).toBe(0);
            expect(crossRun.duplicates, `${primary.name} -> ${other.name} duplicates`).toBe(4);
          }

          const finalCnt = await pool.query<{ c: number }>(
            "select count(*)::int as c from public.bank_transactions where bank_account_id = $1",
            [acct.cashAccountId],
          );
          expect(finalCnt.rows[0]!.c).toBe(4);
        }

        // B) V2 07_BANKA_HAREKETLERI ↔ importBankStatement (CSV & XLSX & MT940 & CAMT.053) Çift Yönlü Tekilleştirme
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        // Yön 1: Önce importBankStatement (CSV), Sonra Golden V2
        await wipeDomainAndStaging();
        const seededMain = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Ana Vadesiz TL Hesabı",
            kind: "bank",
            currency: "TRY",
            openingBalance: 100000,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.vakifTryMain,
            bankName: "Vakıfbank",
            accountNumber: "101-TL",
          },
          actorId,
        );
        const csvFirst = await importBankStatement(
          pool,
          stmtSet.csvBuffer,
          "vakif-2026-11.csv",
          seededMain.cashAccountId,
          actorId,
        );
        expect(csvFirst.inserted).toBe(4);

        const cPrev = await pool.connect();
        const prevV2 = await previewImport(cPrev, golden.buffer, "golden-after-csv.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev.release();
        expect(prevV2.ok).toBe(true);
        if (!prevV2.ok) throw new Error(prevV2.rejection.message);
        expect(prevV2.report.perTable.bank_transactions).toEqual({ inserted: 0, updated: 4 });

        const commitV2AfterCsv = await confirmImport(
          pool,
          golden.buffer,
          "golden-after-csv.xlsx",
          actorId,
          prevV2.report.sha256,
          { role: "finance_manager" },
        );
        expect(commitV2AfterCsv.ok).toBe(true);
        if (!commitV2AfterCsv.ok) throw new Error(commitV2AfterCsv.rejection.message);
        expect(verifyPreviewCommitParity(prevV2.report, commitV2AfterCsv.outcome.result).matches).toBe(true);
        expect(commitV2AfterCsv.outcome.result.perTable.bank_transactions).toEqual({ inserted: 0, updated: 4 });

        // Yön 2: Önce Golden V2, Sonra importBankStatement (XLSX, MT940, CAMT.053, CSV)
        await wipeDomainAndStaging();
        const commitV2First = await confirmImport(
          pool,
          golden.buffer,
          "golden-before-statements.xlsx",
          actorId,
          golden.sha256,
          { role: "finance_manager" },
        );
        expect(commitV2First.ok).toBe(true);
        const v2MainId = (
          await pool.query<{ entity_id: string }>(
            `select entity_id::text from public.import_external_keys where entity_table = 'bank_accounts' and external_id = 'PR-BNK-TRY-MAIN'`,
          )
        ).rows[0]!.entity_id;

        for (const fmt of formats) {
          const afterV2 = await importBankStatement(pool, fmt.buf, fmt.filename, v2MainId, actorId);
          expect(afterV2.ok).toBe(true);
          expect(afterV2.inserted).toBe(0);
          expect(afterV2.duplicates).toBe(4);
        }
        const txCountAfterAll = await pool.query<{ c: number; with_bal: number }>(
          `select count(*)::int as c,
                  count(*) filter (where balance_after is not null)::int as with_bal
             from public.bank_transactions
            where bank_account_id = $1`,
          [v2MainId],
        );
        // V2'de olmayan satır sonu bakiyeleri (balance_after) resmi ekstreden geri dolduruldu ve toplam satır 4 kaldı!
        expect(txCountAfterAll.rows[0]).toEqual({ c: 4, with_bal: 4 });

        // C) CSG-05 stated_minus_derived sapma görünürlüğü + valör tarihi (value_date != txn_date) korunumu
        const gapCsv = Buffer.from(
          [
            "İşlem Tarihi,Valör Tarihi,Açıklama,Karşı Taraf,Tutar,Para Birimi,Referans No,Bakiye",
            '2026-11-29,2026-12-02,"Cuma POS Tahsilatı T+3 Valör","MÜŞTERİ ALFA",8000.00,TRY,REF-VAL-T3,147500.00',
          ].join("\r\n"),
          "utf8",
        );
        const gapImp = await importBankStatement(pool, gapCsv, "gap-and-valor.csv", v2MainId, actorId);
        expect(gapImp.ok).toBe(true);
        expect(gapImp.inserted).toBe(1);

        // Türetilen bakiye: 137.000 + 8.000 = 145.000 TRY; Banka beyanı: 147.500 TRY -> stated_minus_derived = +2.500,00 TRY!
        const reconGap = (await loadReconciliationSummary(pool)).find((r) => r.bankAccountId === v2MainId)!;
        const posGap = (await loadCashPositions(pool)).find((p) => p.cashAccountId === v2MainId)!;
        expect(reconGap.derivedBalance).toBe(145000);
        expect(reconGap.availableBalance).toBe(147500);
        expect(reconGap.statedMinusDerived).toBe(2500);
        expect(posGap.statedMinusDerived).toBe(2500);

        const queueWithValor = await loadUnmatchedQueue(pool, 50, 0);
        const valRow = queueWithValor.find((q) => q.description?.includes("T+3 Valör"))!;
        expect(valRow.txnDate).toBe("2026-11-29");
        expect(valRow.valueDate).toBe("2026-12-02");
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "3) CSG-02 Dövizli (USD) Ekstre Saklama, TRY Hesabına Yanlış/Geçersiz Dövizli Ekstre Reddi (Negatif Vakalar) ve CSG-04 İkincil Tüzel Kişilik RLS",
      async () => {
        await wipeDomainAndStaging();

        const tryBank = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Vakıfbank Ticari TRY",
            kind: "bank",
            currency: "TRY",
            openingBalance: 50000,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.vakifTryMain,
            bankName: "Vakıfbank",
          },
          actorId,
        );
        const usdBank = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Denizbank İhracat USD",
            kind: "bank",
            currency: "USD",
            openingBalance: 1000,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.denizUsdG06,
            bankName: "Denizbank",
          },
          actorId,
        );

        const usdMt940 = Buffer.from(
          [
            ":20:USDSTMT202611",
            `:25:${SYNTHETIC_IBANS.denizUsdG06}`,
            ":60F:C261101USD1000,00",
            ":61:2611201119C2500,50NTRFCUSTUSD1//SWIFT-USD-101",
            ":86:EXPORT COLLECTION EURO CNC AG",
            ":61:2611251125D500,50NTRFVENRUSD2//SWIFT-USD-102",
            ":86:TOOLING IMPORT PAYMENT GMBH",
            ":62F:C261125USD3000,00",
            "-}",
          ].join("\r\n"),
          "utf8",
        );

        const usdXlsxWb = new ExcelJS.Workbook();
        const wsUsd = usdXlsxWb.addWorksheet("USD Ekstre");
        wsUsd.addRow(["İşlem Tarihi", "Valör Tarihi", "Açıklama", "Tutar", "Para Birimi", "Referans No", "Bakiye"]);
        wsUsd.addRow(["2026-11-19", "2026-11-20", "Export Collection", 2500.5, "USD", "SWIFT-USD-101", 3500.5]);
        const usdXlsxBuf = Buffer.from(await usdXlsxWb.xlsx.writeBuffer());

        // NEGATİF VAKA 1: TRY hesabına USD MT940, USD XLSX, satır içi '$400.00' CSV ve geçersiz 'ALTIN' CSV yüklenmesi REDDEDİLİR!
        const rejMt = await importBankStatement(pool, usdMt940, "wrong-usd.mt940", tryBank.cashAccountId, actorId);
        expect(rejMt.ok).toBe(false);
        expect(rejMt.inserted).toBe(0);
        expect(rejMt.error).toContain("Para birimi uyumsuzluğu");

        const rejXlsx = await importBankStatement(pool, usdXlsxBuf, "wrong-usd.xlsx", tryBank.cashAccountId, actorId);
        expect(rejXlsx.ok).toBe(false);
        expect(rejXlsx.inserted).toBe(0);
        expect(rejXlsx.error).toContain("USD");

        const inlineUsdCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar\r\n2026-11-20,SWIFT Gelen,$400.00\r\n",
          "utf8",
        );
        const rejInline = await importBankStatement(
          pool,
          inlineUsdCsv,
          "inline-usd.csv",
          tryBank.cashAccountId,
          actorId,
        );
        expect(rejInline.ok).toBe(false);
        expect(rejInline.inserted).toBe(0);

        const invalidCcyCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar,Para Birimi\r\n2026-11-20,Gram Altın,10,ALTIN\r\n",
          "utf8",
        );
        const rejInvalid = await importBankStatement(
          pool,
          invalidCcyCsv,
          "invalid-ccy.csv",
          tryBank.cashAccountId,
          actorId,
        );
        expect(rejInvalid.ok).toBe(false);
        expect(rejInvalid.error).toContain("Geçersiz ekstre para birimi");

        // NEGATİF VAKA 2: USD hesabına TRY CSV yüklenmesi REDDEDİLİR!
        const tryCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar,Para Birimi\r\n2026-11-20,TL Havale,5000.00,TRY\r\n",
          "utf8",
        );
        const rejTryOnUsd = await importBankStatement(pool, tryCsv, "wrong-try.csv", usdBank.cashAccountId, actorId);
        expect(rejTryOnUsd.ok).toBe(false);
        expect(rejTryOnUsd.inserted).toBe(0);

        // Reddedilen 5 yüklemenin hiçbirinden bank_transactions tablosuna tek bir satır dahi sızmamalı!
        const zeroLeaked = await pool.query<{ c: number }>("select count(*)::int as c from public.bank_transactions");
        expect(zeroLeaked.rows[0]!.c).toBe(0);

        // POZİTİF VAKA: USD hesabına USD MT940 + para birimi kolonsuz CSV yüklendiğinde currency='USD' olarak saklanır!
        const okUsdMt = await importBankStatement(pool, usdMt940, "deniz-usd.mt940", usdBank.cashAccountId, actorId);
        expect(okUsdMt.ok).toBe(true);
        expect(okUsdMt.inserted).toBe(2);
        expect(okUsdMt.currency).toBe("USD");
        expect(okUsdMt.statedClosingBalance).toBe(3000);

        // USD XLSX çapraz tekrarı -> 0 yeni satır, 1 duplicate
        const dupUsdXlsx = await importBankStatement(
          pool,
          usdXlsxBuf,
          "deniz-usd.xlsx",
          usdBank.cashAccountId,
          actorId,
        );
        expect(dupUsdXlsx.ok).toBe(true);
        expect(dupUsdXlsx.inserted).toBe(0);
        expect(dupUsdXlsx.duplicates).toBe(1);

        // Para birimi kolonu olmayan yalın CSV -> hesabın dövizi ('USD') ile kaydedilir (asla 'TRY' olmaz!)
        const plainUsdFeeCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar,Referans,Bakiye\r\n2026-11-26,SWIFT MASRAFI,-25.00,SWIFT-FEE-01,2975.00\r\n",
          "utf8",
        );
        const okPlainUsd = await importBankStatement(
          pool,
          plainUsdFeeCsv,
          "plain-usd-fee.csv",
          usdBank.cashAccountId,
          actorId,
        );
        expect(okPlainUsd.ok).toBe(true);
        expect(okPlainUsd.inserted).toBe(1);

        const usdRows = await pool.query<{ currency: string; amount: string }>(
          `select currency, amount::text from public.bank_transactions where bank_account_id = $1 order by txn_date, id`,
          [usdBank.cashAccountId],
        );
        expect(usdRows.rows).toEqual([
          { currency: "USD", amount: "2500.50" },
          { currency: "USD", amount: "-500.50" },
          { currency: "USD", amount: "-25.00" },
        ]);

        const posSummary = await loadPositionSummary(pool);
        expect(posSummary.find((s) => s.currency === "TRY")?.availableNow).toBe(50000);
        expect(posSummary.find((s) => s.currency === "USD")?.availableNow).toBe(2975);

        // CSG-04: İkincil tüzel kişilik (is_default = false) banka ekstresi izolasyonu
        const hqId = (
          await pool.query<{ id: string }>("select id::text as id from public.legal_entities where is_default = true limit 1")
        ).rows[0]!.id;
        const subEntityId = (
          await pool.query<{ id: string }>(
            `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
             values ('MAS-SUB-F34', 'MAS İkincil Banka A.Ş.', '6120000344', 'TRY', false, true)
             on conflict (code) do update set is_active = true
             returning id::text as id`,
          )
        ).rows[0]!.id;

        const subIban = computeSyntheticTurkishIban("00067", "0000000000000707");
        const subCashRes = await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('İkincil Şirket Yapı Kredi TL', 'bank_account', 'TRY', 10000, true, $1)
           returning id::text as id`,
          [subEntityId],
        );
        const subBankId = subCashRes.rows[0]!.id;
        await pool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, iban) values ($1, 'Yapı Kredi', $2)`,
          [subBankId, subIban],
        );

        const subCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar,Para Birimi,Referans\r\n2026-11-22,İkincil Şirket Tahsilatı,7500.00,TRY,SUB-REF-01\r\n",
          "utf8",
        );
        const subImp = await importBankStatement(pool, subCsv, "sub.csv", subBankId, actorId);
        expect(subImp.ok).toBe(true);
        expect(subImp.inserted).toBe(1);

        const subTxEntity = await pool.query<{ legal_entity_id: string }>(
          "select legal_entity_id::text from public.bank_transactions where bank_account_id = $1",
          [subBankId],
        );
        expect(subTxEntity.rows[0]?.legal_entity_id).toBe(subEntityId);

        // HQ tüzel kişiliği aktifken ikincil tüzel kişiliğin banka hareketi RESTRICTIVE RLS ile 0 görünür
        const rlsClient = await pool.connect();
        try {
          await rlsClient.query("begin");
          await rlsClient.query("set local role mas_radar_finance_manager");
          await rlsClient.query(
            "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)",
            [actorId, hqId],
          );
          const leaked = await rlsClient.query<{ c: number }>(
            "select count(*)::int as c from public.bank_transactions where bank_account_id = $1",
            [subBankId],
          );
          expect(leaked.rows[0]!.c).toBe(0);
          await rlsClient.query("commit");
        } finally {
          await rlsClient.query("rollback").catch(() => undefined);
          rlsClient.release();
        }
      },
      DB_TEST_TIMEOUT_MS,
    );

    it(
      "4) Manuel Eşleştirme (payment_instances, invoices, checks, loan_installments + G05 Çoklu Fatura), Mutabakat (reconciled_at), Eşleştirme Geri Alma (Unmatch), Yönetim Defteri Storno, Audit ve Kapalı Dönem Reddi",
      async () => {
        await wipeDomainAndStaging();

        // 1. Ana banka hesabını 200.000 TRY açılışla kur (500.99 işli)
        const bank = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            name: "Vakıfbank Operasyon TL",
            kind: "bank",
            currency: "TRY",
            openingBalance: 200000,
            openingBalanceDate: "2026-11-01",
            iban: SYNTHETIC_IBANS.vakifTryMain,
            bankName: "Vakıfbank",
          },
          actorId,
        );

        // 2. Karşı taraflar ve 4 hedef tablo kayıtları (payment_instances, invoices + G05, checks, loan_installments)
        const partiesRes = await pool.query<{ name: string; id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('TEDARİKÇİ ÇELİK A.Ş.', 'tedarikçi çelik a.ş.', 'vendor'),
                  ('MÜŞTERİ BETA MAKİNA LTD.', 'müşteri beta makina ltd.', 'customer'),
                  ('MÜŞTERİ ALFA OTOMOTİV A.Ş.', 'müşteri alfa otomotiv a.ş.', 'customer'),
                  ('VAKIFBANK GENEL MÜDÜRLÜK', 'vakifbank genel müdürlük', 'bank')
           returning name, id::text as id`,
        );
        const partyByName = new Map(partiesRes.rows.map((r) => [r.name, r.id]));

        // Hedef A: payment_instances (G03: 30.000 TRY anapara, -12.000 TRY kısmi ödeme -> 18.000 TRY kalan)
        const payRes = await pool.query<{ id: string }>(
          `insert into public.payments (name, provider_party_id, direction, default_amount, currency, recurrence_type, status)
           values ('G03 Hammadde Ödemesi', $1, 'outflow', 30000, 'TRY', 'one_off', 'active')
           returning id::text as id`,
          [partyByName.get("TEDARİKÇİ ÇELİK A.Ş.")!],
        );
        const piRes = await pool.query<{ id: string }>(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, direction, status, approval_status)
           values ($1, '2026-11-01', '2026-11-30', 30000, 'TRY', 'outflow', 'unpaid', 'approved')
           returning id::text as id`,
          [payRes.rows[0]!.id],
        );
        const paymentInstanceId = piRes.rows[0]!.id;

        // Hedef B: invoices (G05: 20.000 + 10.000 TRY iki satış faturası + 15.000 TRY tekil satış faturası)
        const invSeed = await pool.query<{ invoice_no: string; id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, payable_amount, paid_amount, status)
           values
             ('sales', 'GIB2026000000001', $1, '2026-11-05', '2026-11-20', 'TRY', 16666.67, 3333.33, 20000, 20000, 0, 'open'),
             ('sales', 'GIB2026000000002', $1, '2026-11-10', '2026-12-10', 'TRY', 8333.33, 1666.67, 10000, 10000, 0, 'open'),
             ('sales', 'GIB2026000000003', $2, '2026-11-12', '2026-11-25', 'TRY', 12500.00, 2500.00, 15000, 15000, 0, 'open')
           returning invoice_no, id::text as id`,
          [partyByName.get("MÜŞTERİ BETA MAKİNA LTD.")!, partyByName.get("MÜŞTERİ ALFA OTOMOTİV A.Ş.")!],
        );
        const invByNo = new Map(invSeed.rows.map((r) => [r.invoice_no, r.id]));

        // Hedef C: checks (-45.000 TRY verilen çek)
        const chkRes = await pool.query<{ id: string }>(
          `insert into public.checks (serial_no, maturity_date, payee_party_id, counterparty_label, amount, signed_amount, direction, currency, status)
           values ('TR-CEK-F34-01', '2026-11-27', $1, 'TEDARİKÇİ ÇELİK A.Ş.', 45000, -45000, 'outflow', 'TRY', 'issued_to_vendor')
           returning id::text as id`,
          [partyByName.get("TEDARİKÇİ ÇELİK A.Ş.")!],
        );
        const checkId = chkRes.rows[0]!.id;

        // Hedef D: loan_installments (-36.000 TRY = 30.000 anapara + 5.000 faiz + 1.000 BSMV/KKDF)
        const loanRes = await pool.query<{ id: string }>(
          `insert into public.loans (name, lender_party_id, principal, currency, term_months, status)
           values ('Vakıfbank Yatırım Kredisi', $1, 360000, 'TRY', 12, 'active')
           returning id::text as id`,
          [partyByName.get("VAKIFBANK GENEL MÜDÜRLÜK")!],
        );
        const liRes = await pool.query<{ id: string }>(
          `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, tax_component, status)
           values ($1, 1, '2026-11-28', 36000, 30000, 5000, 1000, 'planned')
           returning id::text as id`,
          [loanRes.rows[0]!.id],
        );
        const loanInstallmentId = liRes.rows[0]!.id;

        // 3. 6 satırlık banka ekstresi yükle (5 eşleştirilecek + 1 yok sayılıp geri açılacak masraf satırı)
        const stmtCsv = Buffer.from(
          [
            "İşlem Tarihi,Valör Tarihi,Açıklama,Karşı Taraf,Tutar,Para Birimi,Referans No,Bakiye",
            '2026-11-25,2026-11-25,"Alfa Tekil Fatura Tahsilatı","MÜŞTERİ ALFA OTOMOTİV A.Ş.",15000.00,TRY,REF-F34-INV,215000.00',
            '2026-11-26,2026-11-26,"G03 Kısmi Hammadde Ödemesi","TEDARİKÇİ ÇELİK A.Ş.",-12000.00,TRY,REF-F34-PI,203000.00',
            '2026-11-27,2026-11-27,"G05 Çoklu Fatura Tahsilatı","MÜŞTERİ BETA MAKİNA LTD.",24000.00,TRY,REF-F34-G05,227000.00',
            '2026-11-27,2026-11-27,"Keşide Çek Ödemesi TR-CEK-F34-01","TEDARİKÇİ ÇELİK A.Ş.",-45000.00,TRY,REF-F34-CHK,182000.00',
            '2026-11-28,2026-11-28,"Kredi 1. Taksit Tahsilatı","VAKIFBANK",-36000.00,TRY,REF-F34-LI,146000.00',
            '2026-11-28,2026-11-28,"EFT İşlem Ücreti","VAKIFBANK",-50.00,TRY,REF-F34-FEE,145950.00',
          ].join("\r\n"),
          "utf8",
        );
        const imp = await importBankStatement(pool, stmtCsv, "kasim-2026.csv", bank.cashAccountId, actorId);
        expect(imp.ok).toBe(true);
        expect(imp.inserted).toBe(6);

        // Otomatik aday puanlayıcı + açık manuel hedef listesi doğrulaması
        const matcherRun = await runMatcher(pool, actorId);
        expect(matcherRun.scanned).toBe(6);
        expect(matcherRun.suggested).toBeGreaterThanOrEqual(3);

        const openTargetsBefore = await loadOpenManualMatchTargets(pool, 50);
        expect(openTargetsBefore.map((t) => t.targetTable)).toEqual(
          expect.arrayContaining(["invoices", "payment_instances", "checks", "loan_installments"]),
        );

        const txRows = await pool.query<{ reference_no: string; id: string }>(
          "select reference_no, id::text as id from public.bank_transactions where bank_account_id = $1",
          [bank.cashAccountId],
        );
        const txByRef = new Map(txRows.rows.map((r) => [r.reference_no, r.id]));

        // 4A. Tekil satış faturası manuel eşleştirmesi (invoices)
        await manualMatchBankTransaction(
          pool,
          {
            transactionId: txByRef.get("REF-F34-INV")!,
            targetKey: `invoices:${invByNo.get("GIB2026000000003")!}`,
          },
          actorId,
        );

        // 4B. Ödeme kalemi kısmi manuel eşleştirmesi (payment_instances — G03: 30.000 - 12.000 = 18.000 kalan)
        await manualMatchBankTransaction(
          pool,
          {
            transactionId: txByRef.get("REF-F34-PI")!,
            targetTable: "payment_instances",
            targetId: paymentInstanceId,
          },
          actorId,
        );

        // 4C. Çek manuel eşleştirmesi (checks -> cleared)
        await manualMatchBankTransaction(
          pool,
          {
            transactionId: txByRef.get("REF-F34-CHK")!,
            targetTable: "checks",
            targetId: checkId,
          },
          actorId,
        );

        // 4D. Kredi taksiti manuel eşleştirmesi (loan_installments -> paid)
        await manualMatchBankTransaction(
          pool,
          {
            transactionId: txByRef.get("REF-F34-LI")!,
            targetTable: "loan_installments",
            targetId: loanInstallmentId,
          },
          actorId,
        );

        // 4E. G05 Çoklu Fatura Tahsisi (24.000 TRY -> 20.000 + 4.000 -> kalan 0 ve 6.000 TRY)
        const g05TxId = txByRef.get("REF-F34-G05")!;
        const g05Alloc = await allocateBankTransaction(
          pool,
          {
            transactionId: g05TxId,
            lines: [
              { invoiceId: invByNo.get("GIB2026000000001")!, amount: 20000 },
              { invoiceId: invByNo.get("GIB2026000000002")!, amount: 4000 },
            ],
          },
          actorId,
        );
        expect(g05Alloc).toEqual({ allocated: 24000, lineCount: 2 });
        await pool.query(
          `update public.bank_transactions
              set status = 'matched',
                  matched_entity_table = 'invoices',
                  matched_entity_id = $2::uuid,
                  match_confidence = 1,
                  matched_at = now(),
                  settled_at = now(),
                  settled_by = $3::uuid
            where id = $1::uuid`,
          [g05TxId, invByNo.get("GIB2026000000001")!, actorId],
        );

        // G05 bağımsız oracle karşılaştırması
        const g05Oracle = oraMultiInvoiceAllocation({
          bankPaymentTry: 24000,
          cutoffDateIso: GOLDEN_CUTOFF_DATE_ISTANBUL,
          invoices: [
            { id: "GIB2026000000001", dueDateIso: "2026-11-20", grossTry: 20000, allocatedTry: 20000 },
            { id: "GIB2026000000002", dueDateIso: "2026-12-10", grossTry: 10000, allocatedTry: 4000 },
          ],
        });
        const g05Db = await pool.query<{ invoice_no: string; status: string; remaining: string }>(
          `select invoice_no, status, (gross_amount - coalesce(allocated_amount, 0))::text as remaining
             from public.invoices
            where invoice_no in ('GIB2026000000001', 'GIB2026000000002')
            order by invoice_no`,
        );
        expect(g05Db.rows).toEqual([
          { invoice_no: "GIB2026000000001", status: "paid", remaining: "0.00" },
          { invoice_no: "GIB2026000000002", status: "partial", remaining: "6000.00" },
        ]);
        expect(Number(g05Db.rows[1]!.remaining)).toBe(g05Oracle.totalRemainingAfterAllocationTry);

        // Diğer 3 hedefin kapanış durumları
        const piAfterMatch = await pool.query<{ status: string; paid_amount: string; remaining: string }>(
          `select status, paid_amount::text, (amount - coalesce(paid_amount, 0))::text as remaining
             from public.payment_instances where id = $1`,
          [paymentInstanceId],
        );
        expect(piAfterMatch.rows[0]).toEqual({ status: "partial", paid_amount: "12000.00", remaining: "18000.00" });

        const chkAfterMatch = await pool.query<{ status: string }>("select status from public.checks where id = $1", [
          checkId,
        ]);
        expect(chkAfterMatch.rows[0]?.status).toBe("cleared");

        const liAfterMatch = await pool.query<{ status: string; paid_amount: string }>(
          "select status, paid_amount::text from public.loan_installments where id = $1",
          [loanInstallmentId],
        );
        expect(liAfterMatch.rows[0]).toEqual({ status: "paid", paid_amount: "36000.00" });

        // 4F. Yok sayma (ignore) -> bakiye yenileme -> yok saymayı kaldırma (unignore)
        const feeTxId = txByRef.get("REF-F34-FEE")!;
        await ignoreTransaction(pool, { transactionId: feeTxId, reason: "Banka masrafı ayrı izlenecek" }, actorId);
        // -50 TRY yok sayıldığında derived_balance 145.950 -> 146.000 TRY olur, stated_minus_derived = -50 TRY görünür!
        const posWhileIgnored = (await loadCashPositions(pool)).find((p) => p.cashAccountId === bank.cashAccountId)!;
        expect(posWhileIgnored.derivedBalance).toBe(146000);
        expect(posWhileIgnored.statedMinusDerived).toBe(-50);

        await unignoreTransaction(pool, { transactionId: feeTxId }, actorId);
        const posAfterUnignore = (await loadCashPositions(pool)).find((p) => p.cashAccountId === bank.cashAccountId)!;
        expect(posAfterUnignore.derivedBalance).toBe(145950);
        expect(posAfterUnignore.statedMinusDerived).toBe(0);

        // 5. Hesap mutabakatı (reconcileBankAccount) ve CSG-05 reconciled_at görünürlüğü
        const recRes = await reconcileBankAccount(pool, bank.cashAccountId, actorId);
        expect(recRes.reconciledCount).toBe(5);
        expect(recRes.reconciledAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

        const reconAfter = (await loadReconciliationSummary(pool)).find(
          (r) => r.bankAccountId === bank.cashAccountId,
        )!;
        expect(reconAfter.reconciledCount).toBe(5);
        expect(reconAfter.lastReconciledAt).toBeTruthy();

        const resolvedList = await loadRecentResolvedBankTransactions(pool, 25);
        expect(resolvedList.filter((r) => r.status === "reconciled")).toHaveLength(5);
        expect(resolvedList.find((r) => r.id === g05TxId)?.reconciledAt).toBeTruthy();

        // 6. Eşleştirmeyi Geri Alma (unmatchTransaction) — 5 hedefin tamamı geri alınır ve storno edilir!
        for (const ref of ["REF-F34-INV", "REF-F34-PI", "REF-F34-G05", "REF-F34-CHK", "REF-F34-LI"] as const) {
          await unmatchTransaction(
            pool,
            { transactionId: txByRef.get(ref)!, reason: `F3.4 geri alma testi (${ref})` },
            actorId,
          );
        }

        // G05 faturaları yeniden 'open' ve toplam 30.000,00 TRY açık alacak!
        const g05AfterUnmatch = await pool.query<{ invoice_no: string; status: string; remaining: string }>(
          `select invoice_no, status, (gross_amount - coalesce(allocated_amount, 0))::text as remaining
             from public.invoices
            where invoice_no in ('GIB2026000000001', 'GIB2026000000002', 'GIB2026000000003')
            order by invoice_no`,
        );
        expect(g05AfterUnmatch.rows).toEqual([
          { invoice_no: "GIB2026000000001", status: "open", remaining: "20000.00" },
          { invoice_no: "GIB2026000000002", status: "open", remaining: "10000.00" },
          { invoice_no: "GIB2026000000003", status: "open", remaining: "15000.00" },
        ]);

        const piAfterUnmatch = await pool.query<{ status: string; paid_amount: string | null }>(
          "select status, paid_amount::text from public.payment_instances where id = $1",
          [paymentInstanceId],
        );
        expect(piAfterUnmatch.rows[0]).toEqual({ status: "unpaid", paid_amount: null });

        const chkAfterUnmatch = await pool.query<{ status: string }>("select status from public.checks where id = $1", [
          checkId,
        ]);
        expect(chkAfterUnmatch.rows[0]?.status).toBe("issued_to_vendor");

        const liAfterUnmatch = await pool.query<{ status: string; paid_amount: string | null }>(
          "select status, paid_amount::text from public.loan_installments where id = $1",
          [loanInstallmentId],
        );
        expect(liAfterUnmatch.rows[0]).toEqual({ status: "planned", paid_amount: null });

        // Yönetim defteri storno dengesi: toplam borç === toplam alacak ve 5 eşleşme fişi 'reversed' durumunda!
        const ledgerAfterUnmatch = await loadManagementLedgerOverview(pool);
        expect(ledgerAfterUnmatch.totalDebitTry).toBe(ledgerAfterUnmatch.totalCreditTry);
        const reversedEntries = await pool.query<{ c: number }>(
          "select count(*)::int as c from public.management_journal_entries where status = 'reversed'",
        );
        expect(reversedEntries.rows[0]!.c).toBeGreaterThanOrEqual(5);

        // Audit izleri eksiksiz kaydedilmiş olmalı
        const auditActions = await pool.query<{ action: string; cnt: number }>(
          `select action, count(*)::int as cnt
             from public.audit_logs
            where action in (
              'import_bank_statement',
              'manual_match_bank_transaction',
              'allocate_bank_transaction',
              'ignore_bank_transaction',
              'unignore_bank_transaction',
              'reconcile_bank_account',
              'unmatch_bank_transaction'
            )
            group by action`,
        );
        const auditMap = new Map(auditActions.rows.map((r) => [r.action, r.cnt]));
        expect(auditMap.get("import_bank_statement")).toBeGreaterThanOrEqual(1);
        expect(auditMap.get("manual_match_bank_transaction")).toBe(4);
        expect(auditMap.get("allocate_bank_transaction")).toBe(1);
        expect(auditMap.get("ignore_bank_transaction")).toBe(1);
        expect(auditMap.get("unignore_bank_transaction")).toBe(1);
        expect(auditMap.get("reconcile_bank_account")).toBe(1);
        expect(auditMap.get("unmatch_bank_transaction")).toBe(5);

        // 7. Kapalı Dönem Kilidi (2026-11 Kilitli -> Kasım ekstre & eşleştirme reddedilir; Aralık açık kalır!)
        await pool.query(
          `with upd as (
             update public.accounting_periods
                set status = 'locked',
                    locked_at = now(),
                    locked_by = $1::uuid,
                    lock_fingerprint = 'f34-nov-lock-fp',
                    updated_at = now()
              where period_month = '2026-11-01'::date
                and (
                  legal_entity_id is null
                  or legal_entity_id = (select id from public.legal_entities where is_default = true limit 1)
                )
             returning id
           )
           insert into public.accounting_periods (legal_entity_id, period_month, status, locked_at, locked_by, lock_fingerprint)
           select
             (select id from public.legal_entities where is_default = true limit 1),
             '2026-11-01'::date,
             'locked',
             now(),
             $1::uuid,
             'f34-nov-lock-fp'
           where not exists (select 1 from upd)`,
          [actorId],
        );

        const lockedNovCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar,Para Birimi,Referans\r\n2026-11-29,Kilitli Dönem Hareketi,1000.00,TRY,LOCKED-NOV-01\r\n",
          "utf8",
        );
        await expect(
          importBankStatement(pool, lockedNovCsv, "locked-nov.csv", bank.cashAccountId, actorId),
        ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

        await expect(
          manualMatchBankTransaction(
            pool,
            {
              transactionId: txByRef.get("REF-F34-INV")!,
              targetKey: `invoices:${invByNo.get("GIB2026000000003")!}`,
            },
            actorId,
          ),
        ).rejects.toThrow(DomainError);

        await expect(
          ignoreTransaction(pool, { transactionId: feeTxId, reason: "Kilitli dönem denemesi" }, actorId),
        ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

        // Açık dönem (2026-12) hareketi ise engellenmez!
        const openDecCsv = Buffer.from(
          "İşlem Tarihi,Açıklama,Tutar,Para Birimi,Referans\r\n2026-12-02,Açık Aralık Hareketi,5000.00,TRY,OPEN-DEC-01\r\n",
          "utf8",
        );
        const decImp = await importBankStatement(pool, openDecCsv, "open-dec.csv", bank.cashAccountId, actorId);
        expect(decImp.ok).toBe(true);
        expect(decImp.inserted).toBe(1);

        // Gerekçeli dönem kilidi açma (reopenCashflowPeriod) sonrası Kasım işlemi yeniden izinli olur
        const reopened = await reopenCashflowPeriod(
          pool,
          { monthId: "2026-11", reason: "F3.4 mutabakat düzeltmesi için dönem kilidi açıldı" },
          { id: actorId, role: "admin" },
        );
        expect(reopened.ym).toBe("2026-11");

        const novAfterReopen = await importBankStatement(
          pool,
          lockedNovCsv,
          "reopened-nov.csv",
          bank.cashAccountId,
          actorId,
        );
        expect(novAfterReopen.ok).toBe(true);
        expect(novAfterReopen.inserted).toBe(1);
      },
      DB_TEST_TIMEOUT_MS,
    );
  },
);
