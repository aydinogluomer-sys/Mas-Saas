// F2.4 · Ödeme, Çek ve Kredi Eşleme — Bağımsız Oracle (`GOLDEN_PR_ORACLE`) ve Çoklu Döviz Parite Testi.
//
// Kapsam:
//   1. Bellek-içi bağımsız oracle karşılaştırması (her ortamda çalışır, DB gerektirmez):
//      - Golden V2 (17 sekme / 200 kolon) 01..04 & 17 sayımları, G03, G06, G07 EOM kırpması,
//      - Adversarial `blocked_by_parent` (`04->03`) ve `reconciliation_mismatch` (`Flag, Never Mutate`),
//      - `10.000 TRY + 1.000 USD` kursuz iken ASLA `11.000 TRY` üretmemesi; `USD=30` iken `40.000 TRY` konsolide / `10.000 TRY` saf TRY.
//   2. Harcanabilir PostgreSQL (`mas_radar_f24_verify`) gerçek V2 import + dashboard/finansman oracle kanıtı:
//      - `MIGRATION_DATABASE_URL` / `DATABASE_URL` yalnız `isDisposableDatabaseName(...) === true` olduğunda çalışır (`mas_radar_dev` kesinlikle reddedilir).

import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  loadFinanceDashboard,
  loadLoans,
  loadMaturityItems,
} from "@/lib/financing/engine";
import {
  debtServiceByMonth,
  exposureBy,
  groupMaturities,
  maturityWindows,
  type MaturityItem,
} from "@/lib/financing/rules";
import {
  computeKnownOutflow,
  computeOverviewPrimary,
  computeOverviewSecondary,
  loadOverviewPrimary,
  loadOverviewSecondary,
} from "@/lib/home/overview-snapshot";
import { mapWorkbook } from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import { confirmImport, previewImport } from "@/lib/importers/v2/service";
import {
  cancelInstance,
  ensureWindow,
  generateInstancesForMonth,
  markInstancePartial,
  markInstanceUnpaid,
} from "@/lib/radar/engine";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  buildAdversarialV2WorkbookBuffer,
  buildGoldenV2WorkbookBuffer,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
} from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  ORACLE_TCMB_RATES_COMPLETE,
  oraConsolidateCurrencies,
  oraPaymentLifecycle,
  oraShortMonthDueDate,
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

describe("F2.4 · Bellek-içi Bağımsız Oracle (GOLDEN_PR_ORACLE) & Döviz Güvenliği Paritesi", () => {
  it("Golden V2 (01_ODEMELER, 02_CEKLER, 03_KREDILER, 04_KREDI_TAKSITLERI, 17_KREDI_LIMITLERI) parser + dryRun sayımları GOLDEN_PR_ORACLE ile birebir eşleşir", async () => {
    const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const parsed = parseWorkbook(artifact.workbook);
    expect(parsed.schemaDetected).toBe(true);

    for (const sheetName of [
      "01_ODEMELER",
      "02_CEKLER",
      "03_KREDILER",
      "04_KREDI_TAKSITLERI",
      "17_KREDI_LIMITLERI",
    ] as const) {
      const actual = parsed.sheets.find((s) => s.sheet === sheetName)!;
      const expected = GOLDEN_PR_ORACLE.workbookV2_17Sheets.sheets[sheetName];
      expect({
        columns: actual.headerRow.length,
        domainTable: actual.domainTable,
        rowsRead: actual.rowsRead,
        ready: actual.ready,
        needsReview: actual.needsReview,
        rejected: actual.rejected,
        blockedByParent: actual.blockedByParent,
      }).toEqual(expected);
    }

    const dryClient = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pick<PoolClient, "query">;
    const preview = await previewImport(
      dryClient,
      artifact.buffer,
      "golden-f24.xlsx",
      "00000000-0000-0000-0000-000000000001",
      { role: "finance_manager" },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    expect(preview.report.counters.review).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.needsReview);
    expect(preview.report.counters.reject).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rejected);
    expect(preview.report.counters.blockedByParent).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.blockedByParent);
    expect(preview.report.counters.undetermined).toBe(
      GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.dryRunRowsUndetermined,
    );
    expect(preview.report.lists.duplicateSuspects).toHaveLength(2);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("Adversarial V2 kitabında reddedilen üst krediye bağlı 04_KREDI_TAKSITLERI satırı blocked_by_parent olarak engellenir", async () => {
    const adv = await buildAdversarialV2WorkbookBuffer();
    const parsed = parseWorkbook(adv.workbook);
    expect(parsed.totals.blockedByParent).toBe(GOLDEN_PR_ORACLE.adversarialWorkbook.totals.blockedByParent);

    const instSheet = parsed.sheets.find((s) => s.sheet === "04_KREDI_TAKSITLERI")!;
    const blockedRows = instSheet.rows.filter((r) => r.status === "blocked_by_parent");
    expect(blockedRows.length).toBeGreaterThanOrEqual(1);
    expect(blockedRows[0]!.issues.some((i) => i.type === "blocked_by_parent")).toBe(true);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("10.000 TRY + 1.000 USD ve G06 (200 TRY + 100 USD) hem rules.ts hem overview-snapshot.ts üzerinde oraConsolidateCurrencies ile kuruşu kuruşuna eşleşir", () => {
    const oracleNoRate = oraConsolidateCurrencies(
      [
        { amount: 10000, currency: "TRY" },
        { amount: 1000, currency: "USD" },
      ],
      {},
    );
    const oracleWithRate = oraConsolidateCurrencies(
      [
        { amount: 10000, currency: "TRY" },
        { amount: 1000, currency: "USD" },
      ],
      { USD: ORACLE_TCMB_RATES_COMPLETE.USD },
    );

    expect(oracleNoRate.pureTrySum).toBe(10000);
    expect(oracleNoRate.consolidatedTry).toBeNull();
    expect(oracleNoRate.missingFxCurrencies).toEqual(["USD"]);
    expect(oracleWithRate.consolidatedTry).toBe(40000);

    const maturities: MaturityItem[] = [
      { id: "c-try", dueDate: "2026-12-05", amount: 10000, currency: "TRY", direction: "outflow", kind: "check", label: "TL Çek" },
      { id: "c-usd", dueDate: "2026-12-05", amount: 1000, currency: "USD", direction: "outflow", kind: "check", label: "USD Çek" },
    ];

    // Kur yokken ASLA 11.000 TRY dönmez
    const grpNoRate = groupMaturities(maturities, "month");
    const winNoRate = maturityWindows(maturities, GOLDEN_CUTOFF_DATE_ISTANBUL, [30]);
    const expNoRate = exposureBy(
      maturities.map((m) => ({ key: m.label, amount: m.amount, currency: m.currency, direction: m.direction })),
    );
    const debtNoRate = debtServiceByMonth(maturities);

    expect(grpNoRate[0]!.knownOutflow).toBe(oracleNoRate.pureTrySum);
    expect(grpNoRate[0]!.knownOutflow).not.toBe(11000);
    expect(grpNoRate[0]!.missingFxCurrencies).toEqual(oracleNoRate.missingFxCurrencies);
    expect(winNoRate[0]!.knownOutflow).toBe(oracleNoRate.pureTrySum);
    expect(expNoRate.knownTotal).toBe(oracleNoRate.pureTrySum);
    expect(debtNoRate[0]!.knownOutflow).toBe(oracleNoRate.pureTrySum);

    // USD = 30.0000 varken tam 40.000 TRY konsolide + 10.000 TRY saf TRY döner
    const fx = { USD: ORACLE_TCMB_RATES_COMPLETE.USD };
    const grpWithRate = groupMaturities(maturities, "month", fx);
    const winWithRate = maturityWindows(maturities, GOLDEN_CUTOFF_DATE_ISTANBUL, [30], fx);
    const expWithRate = exposureBy(
      maturities.map((m) => ({ key: m.label, amount: m.amount, currency: m.currency, direction: m.direction })),
      0.4,
      fx,
    );
    const debtWithRate = debtServiceByMonth(maturities, fx);

    expect(grpWithRate[0]!.knownOutflow).toBe(oracleWithRate.consolidatedTry);
    expect(grpWithRate[0]!.pureTryOutflow).toBe(oracleWithRate.pureTrySum);
    expect(winWithRate[0]!.knownOutflow).toBe(oracleWithRate.consolidatedTry);
    expect(expWithRate.knownTotal).toBe(oracleWithRate.consolidatedTry);
    expect(debtWithRate[0]!.knownOutflow).toBe(oracleWithRate.consolidatedTry);

    // G06 vakası: 200 TRY + 100 USD @ 30 = 3.200 TRY vs kursuz 200 TRY + ['USD']
    const g06Items: MaturityItem[] = [
      { id: "g06-try", dueDate: "2026-12-01", amount: 200, currency: "TRY", direction: "outflow", kind: "check", label: "G06 TRY" },
      { id: "g06-usd", dueDate: "2026-12-01", amount: 100, currency: "USD", direction: "outflow", kind: "check", label: "G06 USD" },
    ];
    expect(maturityWindows(g06Items, GOLDEN_CUTOFF_DATE_ISTANBUL, [30])[0]!).toMatchObject({
      knownOutflow: GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.pureTrySum,
      missingFxCurrencies: GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.missingFxCurrencies,
    });
    expect(
      maturityWindows(g06Items, GOLDEN_CUTOFF_DATE_ISTANBUL, [30], { USD: ORACLE_TCMB_RATES_COMPLETE.USD })[0]!,
    ).toMatchObject({
      knownOutflow: GOLDEN_PR_ORACLE.cases.G06.expectedWithRate.consolidatedTry,
      pureTryOutflow: GOLDEN_PR_ORACLE.cases.G06.expectedWithRate.pureTrySum,
      missingFxCurrencies: [],
    });

    // Overview snapshot birincil & ikincil okuma yüzeyi paritesi
    const ovNoRate = computeOverviewPrimary(
      {
        monthTotalCount: 0,
        monthMissingCount: 0,
        cashMonths: [{ month_start: "2026-11-01", opening: "25000.00", income: "0", expense: "0", closing: "25000.00" }],
        activeInstances: [],
        maturities: maturities.map((m) => ({
          id: m.id,
          due: m.dueDate,
          amount: String(m.amount),
          currency: m.currency,
          direction: m.direction,
          kind: m.kind,
          label: m.label,
        })),
        dq: {
          openReviewCount: 0,
          highOpenCount: 0,
          reconciliationSignalCount: 0,
          missingAmountCount: 0,
          externalPendingCount: 0,
          capacityTotalCount: 0,
          staleProductionRateCount: 0,
          firstCapacityStale: false,
        },
        fxRates: [],
      },
      GOLDEN_CUTOFF_DATE_ISTANBUL,
    );
    expect(ovNoRate.dualRunway?.floorBreached).toBe(false);
    expect(ovNoRate.maturityMissingFxCurrencies).toEqual(["USD"]);

    const ovSecNoRate = computeOverviewSecondary(ovNoRate, {
      incomeLines: [],
      costModels: [],
      lastReport: null,
      reminderCounts: [],
      approvedExternal: [],
    });
    expect(ovSecNoRate.actions).toBeDefined();
  });
});

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F2.4 · Harcanabilir PostgreSQL (mas_radar_f24_verify) Uçtan Uca V2 Import ve Oracle Mutabakatı",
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
        // fx_rate_snapshots append-only trigger (0066) yalnız harcanabilir test sıfırlamasında devre dışı bırakılır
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
         values ('f24-oracle-admin', 'DISABLED-NOT-A-CREDENTIAL', 'F2.4 Oracle Admin', 'admin')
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
      "Golden V2 import + ensureWindow + G03 kısmi/iptal + EOM 28/29 Şubat + çek/kredi/limit + TCMB kursuz/kurlu dashboard GOLDEN_PR_ORACLE ile kuruşu kuruşuna eşleşir",
      async () => {
        await wipeDomainAndStaging();
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        // 1. Önizleme ve onaylı tek-transaction import
        const client = await pool.connect();
        let previewSha = "";
        try {
          const prev = await previewImport(client, golden.buffer, "golden-v2-f24.xlsx", actorId, {
            role: "finance_manager",
          });
          expect(prev.ok).toBe(true);
          if (!prev.ok) throw new Error(prev.rejection.message);
          previewSha = prev.report.sha256;
        } finally {
          client.release();
        }

        const confirmed = await confirmImport(
          pool,
          golden.buffer,
          "golden-v2-f24.xlsx",
          actorId,
          previewSha,
          { role: "finance_manager" },
        );
        expect(confirmed.ok).toBe(true);
        if (!confirmed.ok) throw new Error(confirmed.rejection.detail ?? confirmed.rejection.message);

        const res = confirmed.outcome.result;
        expect(res.rowsStaged).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rowsRead);
        expect(res.rowsMapped).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.mapped);
        expect(res.rowsNeedsReview).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.needsReview);
        expect(res.rowsRejected).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rejected);
        expect(res.rowsBlockedByParent).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.blockedByParent);

        for (const [tbl, expectedInserted] of Object.entries(
          GOLDEN_PR_ORACLE.workbookV2_17Sheets.perTableInsertedFirstRun,
        )) {
          expect(res.perTable[tbl]?.inserted, `${tbl} inserted`).toBe(expectedInserted);
        }

        // 2. 01_ODEMELER -> ensureWindow ile payment_instances üretimi, EOM 31 -> 28/29 Şubat ve G02 BLANK != ZERO
        await ensureWindow(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, actorId, 24);
        await generateInstancesForMonth(pool, "2026-02-01", actorId);
        await generateInstancesForMonth(pool, "2026-03-01", actorId);

        const eomRows = await pool.query<{ instance_month: string; due_date: string; note: string | null }>(
          `select to_char(pi.instance_month, 'YYYY-MM') as instance_month,
                  to_char(pi.due_date, 'YYYY-MM-DD') as due_date,
                  pi.note
             from public.payment_instances pi
             join public.import_external_keys iek
               on iek.entity_table = 'payments'
              and iek.entity_id = pi.payment_id
            where iek.external_id = 'PR-ODM-EOM-31'
              and pi.instance_month in ('2026-02-01'::date, '2026-03-01'::date, '2028-02-01'::date)
            order by pi.instance_month`,
        );
        expect(eomRows.rows).toEqual([
          {
            instance_month: "2026-02",
            due_date: oraShortMonthDueDate(2026, 2, 31).dueDateIso,
            note: "short_month_adjustment",
          },
          {
            instance_month: "2026-03",
            due_date: oraShortMonthDueDate(2026, 3, 31).dueDateIso,
            note: null,
          },
          {
            instance_month: "2028-02",
            due_date: oraShortMonthDueDate(2028, 2, 31).dueDateIso,
            note: "short_month_adjustment",
          },
        ]);

        // G02: NULL ve 0 ödeme örnekleri
        const g02Inst = await pool.query<{ external_id: string; amount: string | null; amount_status: string }>(
          `select iek.external_id, pi.amount::text as amount, pi.amount_status
             from public.payment_instances pi
             join public.import_external_keys iek
               on iek.entity_table = 'payments'
              and iek.entity_id = pi.payment_id
            where iek.external_id in ('PR-ODM-G02-NULL', 'PR-ODM-G02-ZERO')
              and pi.instance_month = '2026-11-01'::date
            order by iek.external_id`,
        );
        expect(g02Inst.rows).toEqual([
          { external_id: "PR-ODM-G02-NULL", amount: null, amount_status: "missing" },
          { external_id: "PR-ODM-G02-ZERO", amount: "0.00", amount_status: "known" },
        ]);

        // 3. G03: 30.000 TRY anapara -> 12.000 TRY kısmi ödeme -> 18.000 TRY kalan -> geri alma (30.000) -> iptal (0)
        const g03Oracle = oraPaymentLifecycle({ principalTry: 30000, partialPaidTry: 12000 });
        const g03Row = await pool.query<{ id: string; amount: string; status: string }>(
          `select pi.id::text as id, pi.amount::text as amount, pi.status
             from public.payment_instances pi
             join public.import_external_keys iek
               on iek.entity_table = 'payments'
              and iek.entity_id = pi.payment_id
            where iek.external_id = 'PR-ODM-G03-30K'`,
        );
        expect(g03Row.rowCount).toBe(1);
        const g03Id = g03Row.rows[0]!.id;
        expect(Number(g03Row.rows[0]!.amount)).toBe(g03Oracle.initialRemainingTry);

        await markInstancePartial(pool, g03Id, 12000, actorId, { settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL });
        const afterPartial = (
          await pool.query<{ status: string; amount: string; paid_amount: string }>(
            `select status, amount::text, paid_amount::text from public.payment_instances where id = $1`,
            [g03Id],
          )
        ).rows[0]!;
        expect(afterPartial.status).toBe(GOLDEN_PR_ORACLE.cases.G03.expectedDb.afterPartialStatus);
        expect(
          computeKnownOutflow([
            {
              amount: Number(afterPartial.amount),
              paidAmount: Number(afterPartial.paid_amount),
              status: afterPartial.status,
              currency: "TRY",
            },
          ]).total,
        ).toBe(GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterPartialTry);

        await markInstanceUnpaid(pool, g03Id, actorId);
        const afterRev = (
          await pool.query<{ status: string; amount: string; paid_amount: string | null }>(
            `select status, amount::text, paid_amount::text from public.payment_instances where id = $1`,
            [g03Id],
          )
        ).rows[0]!;
        expect(afterRev.status).toBe(GOLDEN_PR_ORACLE.cases.G03.expectedDb.afterReversalStatus);
        expect(afterRev.paid_amount).toBeNull();
        expect(
          computeKnownOutflow([
            { amount: Number(afterRev.amount), paidAmount: null, status: afterRev.status, currency: "TRY" },
          ]).total,
        ).toBe(GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterReversalTry);

        await cancelInstance(pool, g03Id, "G03 test iptali", actorId);
        const afterCancel = (
          await pool.query<{ status: string; cancel_reason: string }>(
            `select status, cancel_reason from public.payment_instances where id = $1`,
            [g03Id],
          )
        ).rows[0]!;
        expect(afterCancel.status).toBe("cancelled");
        expect(
          computeKnownOutflow([
            { amount: 30000, paidAmount: null, status: afterCancel.status, currency: "TRY" },
          ]).total,
        ).toBe(GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.effectiveLoadAfterCancelTry);

        const g03Audits = await pool.query<{ action: string }>(
          `select action from public.audit_logs
            where entity_table = 'payment_instances' and entity_id = $1::uuid
            order by created_at asc`,
          [g03Id],
        );
        expect(g03Audits.rows.map((r) => r.action)).toEqual([
          "mark_partial",
          "mark_unpaid",
          "cancel_instance",
        ]);

        // 4. 02_CEKLER işaret sözleşmesi, seri_no, counterparty_label ve mükerrer şüphe incelemesi
        const checksDb = await pool.query<{
          serial_no: string;
          amount: string;
          signed_amount: string;
          direction: string;
          currency: string;
          counterparty_label: string;
        }>(
          `select serial_no, amount::text, signed_amount::text, direction, currency, counterparty_label
             from public.checks
            order by maturity_date, serial_no`,
        );
        expect(checksDb.rows).toEqual([
          {
            serial_no: "TR-CEK-2026-01",
            amount: "45000.00",
            signed_amount: "-45000.00",
            direction: "outflow",
            currency: "TRY",
            counterparty_label: "AKR ÇELİK SANAYİ",
          },
          {
            serial_no: "TR-CEK-2026-02",
            amount: "60000.00",
            signed_amount: "60000.00",
            direction: "inflow",
            currency: "TRY",
            counterparty_label: "MÜŞTERİ ALFA OTOMOTİV A.Ş.",
          },
          {
            serial_no: "USD-CEK-2026-01",
            amount: "1000.00",
            signed_amount: "-1000.00",
            direction: "outflow",
            currency: "USD",
            counterparty_label: "GLOBAL TOOLING GMBH",
          },
          {
            serial_no: "EUR-CEK-2026-01",
            amount: "2000.00",
            signed_amount: "2000.00",
            direction: "inflow",
            currency: "EUR",
            counterparty_label: "EURO CNC EXPORT AG",
          },
        ]);

        const dupReviews = await pool.query<{ c: number }>(
          `select count(*)::int as c from public.mapping_reviews
            where workbook_id = $1 and issue_type = 'duplicate_check' and status = 'open'`,
          [confirmed.outcome.workbookId],
        );
        expect(Number(dupReviews.rows[0]!.c)).toBe(2);

        // 5. 03_KREDILER, 04_KREDI_TAKSITLERI & 17_KREDI_LIMITLERI mutabakatı
        const loans = await loadLoans(pool);
        expect(loans).toHaveLength(2);
        const tryLoan = loans.find((l) => l.currency === "TRY")!;
        const eurLoan = loans.find((l) => l.currency === "EUR")!;
        expect(tryLoan).toMatchObject({
          principal: 360000,
          paidCount: 1,
          remainingCount: 1,
          remainingAmount: 36000,
        });
        expect(eurLoan).toMatchObject({
          principal: 10000,
          paidCount: 0,
          remainingCount: 1,
          remainingAmount: 1700,
        });

        const facUtil = await pool.query<{
          currency: string;
          limit_amount: string;
          drawn_amount: string;
          available_amount: string;
        }>(
          `select currency, limit_amount::text, drawn_amount::text, available_amount::text
             from public.credit_facility_utilization
            order by currency desc`,
        );
        expect(facUtil.rows).toEqual([
          { currency: "TRY", limit_amount: "500000.00", drawn_amount: "150000.00", available_amount: "350000.00" },
          { currency: "EUR", limit_amount: "50000.00", drawn_amount: "10000.00", available_amount: "40000.00" },
        ]);

        // 6. İlk Dashboard & Finansman Okuma Yüzeyleri: KUR YOKKEN vs TCMB KURU VARKEN
        // 30 gün ([2026-11-28, 2026-12-28)) içindeki açık çıkışlar:
        //   - TR-CEK-2026-01: 45.000 TRY (outflow)
        //   - PR-KRD-TRY-01 taksit #2: 36.000 TRY (outflow) -> saf TRY = 81.000 TRY
        //   - USD-CEK-2026-01: 1.000 USD (outflow)
        //   - PR-KRD-EUR-01 taksit #1: 1.700 EUR (outflow)
        const oracleDue30NoFx = oraConsolidateCurrencies(
          [
            { amount: 45000, currency: "TRY" },
            { amount: 36000, currency: "TRY" },
            { amount: 1000, currency: "USD" },
            { amount: 1700, currency: "EUR" },
          ],
          {},
        );
        const oracleDue30WithFx = oraConsolidateCurrencies(
          [
            { amount: 45000, currency: "TRY" },
            { amount: 36000, currency: "TRY" },
            { amount: 1000, currency: "USD" },
            { amount: 1700, currency: "EUR" },
          ],
          ORACLE_TCMB_RATES_COMPLETE,
        );

        const finNoFx = await loadFinanceDashboard(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(finNoFx.summary.due30).toBe(oracleDue30NoFx.pureTrySum); // 81.000 TRY (ASLA 83.700 DEĞİL!)
        expect(finNoFx.summary.due30ConsolidatedTry).toBe(oracleDue30NoFx.pureTrySum);
        expect([...finNoFx.summary.missingFxCurrencies].sort()).toEqual(["EUR", "USD"]);

        const matItems = await loadMaturityItems(pool);
        const win30NoFx = maturityWindows(matItems, GOLDEN_CUTOFF_DATE_ISTANBUL, [30])[0]!;
        expect(win30NoFx.knownOutflow).toBe(oracleDue30NoFx.pureTrySum);
        expect(win30NoFx.missingFxCurrencies).toEqual(["EUR", "USD"]);

        const ovPrimNoFx = await loadOverviewPrimary(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(ovPrimNoFx.maturityMissingFxCurrencies).toEqual(["EUR", "USD"]);
        expect(ovPrimNoFx.unconvertedForeignMaturityCount).toBe(3); // 1 USD check + 1 EUR check + 1 EUR inst

        // Resmi TCMB kurlarını (USD=30, EUR=33, GBP=38) yükle ve konsolidasyonu doğrula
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

        const finWithFx = await loadFinanceDashboard(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(finWithFx.summary.due30).toBe(oracleDue30WithFx.pureTrySum); // Saf TRY 81.000 TRY korunur
        expect(finWithFx.summary.due30ConsolidatedTry).toBe(oracleDue30WithFx.consolidatedTry); // 167.100 TRY!
        expect(finWithFx.summary.missingFxCurrencies).toEqual([]);

        const win30WithFx = maturityWindows(
          matItems,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          [30],
          ORACLE_TCMB_RATES_COMPLETE,
        )[0]!;
        expect(win30WithFx.knownOutflow).toBe(oracleDue30WithFx.consolidatedTry);
        expect(win30WithFx.missingFxCurrencies).toEqual([]);

        const ovPrimWithFx = await loadOverviewPrimary(pool, GOLDEN_CUTOFF_DATE_ISTANBUL);
        expect(ovPrimWithFx.maturityMissingFxCurrencies).toEqual([]);
        expect(ovPrimWithFx.unconvertedForeignMaturityCount).toBe(0);
        const ovSecWithFx = await loadOverviewSecondary(pool, ovPrimWithFx);
        expect(ovSecWithFx.heroSecondary.facilityAvailableTry).toBe(1670000); // 350.000 TRY + (40.000 EUR × 33 = 1.320.000 TRY)
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "0116 & 0122 (CSG-04): İkincil tüzel kişilik (is_default = false) aktifken RESTRICTIVE RLS altında payments, checks, loans ve credit_facilities doğru legal_entity_id ile yazılır",
      async () => {
        await wipeDomainAndStaging();
        const subEntityRes = await pool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB-F24', 'MAS İkincil İmalat A.Ş.', '6120000099', 'TRY', false, true)
           on conflict (code) do update set is_active = true
           returning id::text as id`,
        );
        const subEntityId = subEntityRes.rows[0]!.id;

        // F2.4 kapsamındaki 5 sekme (01..04 ve 17; 05..16 sekmeleri F2.5/F2.6/F2.7 kapsamındadır)
        const f24OnlyGolden = await buildGoldenV2WorkbookBuffer({
          mode: "17_sheets_200_cols",
          rowOverrides: {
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
          },
        });
        const parsed = parseWorkbook(f24OnlyGolden.workbook);

        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query("set local role mas_radar_finance_manager");
          await client.query(
            "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)",
            [actorId, subEntityId],
          );

          const mapped = await mapWorkbook(client, parsed, {
            filename: "sub-entity-f24.xlsx",
            fileSha256: f24OnlyGolden.sha256,
            actorId,
            dryRun: false,
          });
          // 5 (01) + 4 (02) + 2 (03) + 3 (04) + 2 (17) = 16 domain satırı
          expect(mapped.rowsMapped).toBe(16);
          await client.query("commit");
        } catch (e) {
          await client.query("rollback").catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }

        for (const table of ["payments", "checks", "loans", "credit_facilities"] as const) {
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
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
