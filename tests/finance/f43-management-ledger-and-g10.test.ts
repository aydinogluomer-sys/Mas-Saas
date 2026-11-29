// F4.3 · Yönetim Defteri, Bağımsız BigInt Kuruş Oracle'ı, Ek B G10 Storno, FIN-03 500.99 Açılış Köprüsü,
// Geçici Kur (provisional_fx -> TCMB -> 646/656), F5.2 7xx Maliyet Çıktı Sözleşmesi, Dönem Kilidi ve
// /api/ledger/reconciliation/[runId]/export (FND-08) Doğrulama Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL doğrulamaları `assertDisposableTargetDb`
//   koruması altında yalnız harcanabilir (`mas_radar_f43_verify` vb.) hedef veritabanında çalışır.

import ExcelJS from "exceljs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CORRELATION_HEADER } from "@/lib/correlation";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  evaluatePeriodCloseReadiness,
  lockCashflowPeriod,
  reopenCashflowPeriod,
} from "@/lib/cashflow/period-lock";
import { createCounterparty } from "@/lib/counterparties/engine";
import { DomainError } from "@/lib/domain-error";
import { executeCheckBordroTransition } from "@/lib/financing/check-bordro";
import { runPeriodEndVuk280Revaluation } from "@/lib/financing/fx-ops";
import { createLoanWithAmortization } from "@/lib/financing/loans-amortization";
import { recordRate } from "@/lib/fx/engine";
import { acceptMatch } from "@/lib/bank/engine";
import {
  cancelInvoice,
  changeInvoiceStatus,
  createInvoice,
} from "@/lib/invoices/engine";
import {
  LEDGER_PERIOD_SCHEMA_INCOMPATIBLE_MESSAGE,
  approveDraftManagementEntry,
  loadManagementLedgerOverview,
  postManualManagementAdjustment,
  rebuildOrSyncManagementLedger,
  revalueProvisionalFxEntries,
  reverseManagementEntry,
  syncDomainEventToManagementLedger,
} from "@/lib/ledger/posting-engine";
import {
  loadDateFilteredLedgerReport,
  postPeriodClosing,
  previewPeriodClosing,
} from "@/lib/ledger/reports";
import { importStatutoryMizan } from "@/lib/ledger/statutory-mizan-importer";
import { reconcileTrialBalance } from "@/lib/ledger/trial-balance-bridge";
import { loadActualCostBridge } from "@/lib/production/actual-cost-bridge";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { oraDoubleEntryAndStorno } from "../fixtures/pr-golden/oracle";
import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { ensureSystemActor } from "../../scripts/db/seed-system-actor";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ BIGINT KURUŞ ORACLE'I (SIFIR UYGULAMA ARİTMETİK / LEDGER BAĞIMLILIĞI — Plan §3)
 *    Tüm hesaplamalar saf JavaScript `bigint` (1 TRY = 100n kuruş) üzerinden yürütülür.
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

type OraAccountClass =
  | "asset"
  | "liability"
  | "equity"
  | "revenue"
  | "contra_revenue"
  | "cogs"
  | "opex"
  | "finance_expense"
  | "other_income_expense"
  | "off_balance";

type OraEbitdaBucket =
  | "revenue"
  | "cogs"
  | "opex"
  | "da_addback"
  | "financing"
  | "tax"
  | "non_operating"
  | "balance_sheet";

interface OraAccountMeta {
  readonly code: string;
  readonly rootCode: string;
  readonly accountClass: OraAccountClass;
  readonly ebitdaBucket: OraEbitdaBucket;
}

interface OraPostedLine {
  readonly accountCode: string;
  readonly debitKurus: bigint;
  readonly creditKurus: bigint;
}

interface OraPostedEntry {
  readonly id: string;
  readonly entryDate: string; // YYYY-MM-DD
  readonly sourceType: string;
  readonly status: "draft" | "provisional_fx" | "posted" | "reversed";
  readonly lines: readonly OraPostedLine[];
}

const BI_ZERO = BigInt(0);
const BI_HUNDRED = BigInt(100);

function parseTryToKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [wholePart = "0", fracPartRaw = ""] = clean.split(".");
  const fracPart = (fracPartRaw + "00").slice(0, 2);
  const mag = BigInt(wholePart) * BI_HUNDRED + BigInt(fracPart);
  return neg ? -mag : mag;
}

function kurusToTryNumber(kurus: bigint): number {
  const neg = kurus < BI_ZERO;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_HUNDRED;
  const frac = abs % BI_HUNDRED;
  const str = `${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`;
  return Number(str);
}

const ORA_TDHP_CATALOG: Readonly<Record<string, OraAccountMeta>> = Object.freeze({
  "100":    { code: "100",    rootCode: "100", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "101.01": { code: "101.01", rootCode: "101", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "101.02": { code: "101.02", rootCode: "101", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "102":    { code: "102",    rootCode: "102", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "102.99": { code: "102.99", rootCode: "102", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "103":    { code: "103",    rootCode: "103", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "120":    { code: "120",    rootCode: "120", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "121":    { code: "121",    rootCode: "121", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "191":    { code: "191",    rootCode: "191", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "253":    { code: "253",    rootCode: "253", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "257":    { code: "257",    rootCode: "257", accountClass: "asset",                ebitdaBucket: "balance_sheet" },
  "300":    { code: "300",    rootCode: "300", accountClass: "liability",            ebitdaBucket: "balance_sheet" },
  "320":    { code: "320",    rootCode: "320", accountClass: "liability",            ebitdaBucket: "balance_sheet" },
  "321":    { code: "321",    rootCode: "321", accountClass: "liability",            ebitdaBucket: "balance_sheet" },
  "391":    { code: "391",    rootCode: "391", accountClass: "liability",            ebitdaBucket: "balance_sheet" },
  "400":    { code: "400",    rootCode: "400", accountClass: "liability",            ebitdaBucket: "balance_sheet" },
  "500":    { code: "500",    rootCode: "500", accountClass: "equity",               ebitdaBucket: "balance_sheet" },
  "500.99": { code: "500.99", rootCode: "500", accountClass: "equity",               ebitdaBucket: "balance_sheet" },
  "590":    { code: "590",    rootCode: "590", accountClass: "equity",               ebitdaBucket: "balance_sheet" },
  "591":    { code: "591",    rootCode: "591", accountClass: "equity",               ebitdaBucket: "balance_sheet" },
  "600":    { code: "600",    rootCode: "600", accountClass: "revenue",              ebitdaBucket: "revenue" },
  "611":    { code: "611",    rootCode: "611", accountClass: "contra_revenue",       ebitdaBucket: "revenue" },
  "620":    { code: "620",    rootCode: "620", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "632":    { code: "632",    rootCode: "632", accountClass: "opex",                 ebitdaBucket: "opex" },
  "646":    { code: "646",    rootCode: "646", accountClass: "other_income_expense", ebitdaBucket: "non_operating" },
  "656":    { code: "656",    rootCode: "656", accountClass: "other_income_expense", ebitdaBucket: "non_operating" },
  "660":    { code: "660",    rootCode: "660", accountClass: "finance_expense",      ebitdaBucket: "financing" },
  "690":    { code: "690",    rootCode: "690", accountClass: "other_income_expense", ebitdaBucket: "non_operating" },
  "691":    { code: "691",    rootCode: "691", accountClass: "other_income_expense", ebitdaBucket: "tax" },
  "710":    { code: "710",    rootCode: "710", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "711":    { code: "711",    rootCode: "711", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "720":    { code: "720",    rootCode: "720", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "721":    { code: "721",    rootCode: "721", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "730":    { code: "730",    rootCode: "730", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "731":    { code: "731",    rootCode: "731", accountClass: "cogs",                 ebitdaBucket: "cogs" },
  "770":    { code: "770",    rootCode: "770", accountClass: "opex",                 ebitdaBucket: "opex" },
  "770.99": { code: "770.99", rootCode: "770", accountClass: "opex",                 ebitdaBucket: "da_addback" },
  "771":    { code: "771",    rootCode: "771", accountClass: "opex",                 ebitdaBucket: "opex" },
  "780":    { code: "780",    rootCode: "780", accountClass: "finance_expense",      ebitdaBucket: "financing" },
  "781":    { code: "781",    rootCode: "781", accountClass: "finance_expense",      ebitdaBucket: "financing" },
  "900":    { code: "900",    rootCode: "900", accountClass: "off_balance",          ebitdaBucket: "balance_sheet" },
  "901":    { code: "901",    rootCode: "901", accountClass: "off_balance",          ebitdaBucket: "balance_sheet" },
});

function oraComputeBigIntLedgerStatements(
  entries: readonly OraPostedEntry[],
  filter?: { fromDate?: string | null; toDate?: string | null },
) {
  const fromDate = filter?.fromDate ?? null;
  const toDate = filter?.toDate ?? null;

  const byCode = new Map<string, { openD: bigint; openC: bigint; perD: bigint; perC: bigint }>();
  let grossSalesK = BI_ZERO;
  let salesDiscountsK = BI_ZERO;
  let cogsK = BI_ZERO;
  let opexTotalK = BI_ZERO;
  let daAddbackK = BI_ZERO;
  let otherNetIncomeK = BI_ZERO;
  let financingExpenseK = BI_ZERO;
  let taxExpenseK = BI_ZERO;
  let unclosedNetIncomeK = BI_ZERO;

  const monthly7xx = new Map<
    string,
    {
      prod710_730K: bigint;
      dm710K: bigint;
      shop720_730K: bigint;
      opex760_770ExclDaK: bigint;
      daK: bigint;
      fin780K: bigint;
      nonReversalPostedIds: Set<string>;
    }
  >();

  for (const e of entries) {
    if (e.status !== "posted" && e.status !== "reversed") continue;

    // Assert every posted/reversed entry is strictly self-balanced in kuruş
    let entryD = BI_ZERO;
    let entryC = BI_ZERO;
    for (const l of e.lines) {
      entryD += l.debitKurus;
      entryC += l.creditKurus;
    }
    if (entryD <= BI_ZERO || entryD !== entryC) {
      throw new Error(`Oracle: unbalanced entry ${e.id}: D=${entryD} C=${entryC}`);
    }

    const beforeFrom = fromDate !== null && e.entryDate < fromDate;
    const afterTo = toDate !== null && e.entryDate > toDate;
    const inPeriod = !beforeFrom && !afterTo;
    const upToEnd = !afterTo;
    const periodMonth = `${e.entryDate.slice(0, 7)}-01`;

    for (const l of e.lines) {
      const meta = ORA_TDHP_CATALOG[l.accountCode];
      if (!meta) {
        throw new Error(`Oracle: unknown TDHP account code ${l.accountCode}`);
      }

      const slot = byCode.get(l.accountCode) ?? {
        openD: BI_ZERO,
        openC: BI_ZERO,
        perD: BI_ZERO,
        perC: BI_ZERO,
      };
      if (beforeFrom) {
        slot.openD += l.debitKurus;
        slot.openC += l.creditKurus;
      } else if (inPeriod) {
        slot.perD += l.debitKurus;
        slot.perC += l.creditKurus;
      }
      byCode.set(l.accountCode, slot);

      if (
        upToEnd &&
        (meta.accountClass === "revenue" ||
          meta.accountClass === "contra_revenue" ||
          meta.accountClass === "cogs" ||
          meta.accountClass === "opex" ||
          meta.accountClass === "finance_expense" ||
          meta.accountClass === "other_income_expense")
      ) {
        unclosedNetIncomeK += l.creditKurus - l.debitKurus;
      }

      if (inPeriod && e.sourceType !== "period_closing") {
        if (meta.accountClass === "revenue") {
          grossSalesK += l.creditKurus - l.debitKurus;
        } else if (meta.accountClass === "contra_revenue") {
          salesDiscountsK += l.debitKurus - l.creditKurus;
        } else if (meta.accountClass === "cogs") {
          cogsK += l.debitKurus - l.creditKurus;
        } else if (meta.accountClass === "opex") {
          opexTotalK += l.debitKurus - l.creditKurus;
        } else if (meta.accountClass === "other_income_expense" && meta.ebitdaBucket !== "tax") {
          otherNetIncomeK += l.creditKurus - l.debitKurus;
        } else if (meta.accountClass === "finance_expense") {
          financingExpenseK += l.debitKurus - l.creditKurus;
        }
        if (meta.ebitdaBucket === "da_addback") {
          daAddbackK += l.debitKurus - l.creditKurus;
        }
        if (meta.ebitdaBucket === "tax") {
          taxExpenseK += l.debitKurus - l.creditKurus;
        }
      }

      // F5.2 7xx actual cost bridge bucket aggregation
      if (meta.rootCode.startsWith("7")) {
        const mSlot = monthly7xx.get(periodMonth) ?? {
          prod710_730K: BI_ZERO,
          dm710K: BI_ZERO,
          shop720_730K: BI_ZERO,
          opex760_770ExclDaK: BI_ZERO,
          daK: BI_ZERO,
          fin780K: BI_ZERO,
          nonReversalPostedIds: new Set<string>(),
        };
        const delta = l.debitKurus - l.creditKurus;
        if (meta.ebitdaBucket === "cogs") {
          mSlot.prod710_730K += delta;
          if (meta.rootCode === "710" || meta.rootCode === "711") {
            mSlot.dm710K += delta;
          } else {
            mSlot.shop720_730K += delta;
          }
        } else if (meta.ebitdaBucket === "opex") {
          mSlot.opex760_770ExclDaK += delta;
        } else if (meta.ebitdaBucket === "da_addback") {
          mSlot.daK += delta;
        } else if (meta.ebitdaBucket === "financing") {
          mSlot.fin780K += delta;
        }
        if (e.status === "posted" && e.sourceType !== "reversal") {
          mSlot.nonReversalPostedIds.add(e.id);
        }
        monthly7xx.set(periodMonth, mSlot);
      }
    }
  }

  let totalDebitK = BI_ZERO;
  let totalCreditK = BI_ZERO;
  let totalDebitBalK = BI_ZERO;
  let totalCreditBalK = BI_ZERO;
  let totalAssetsK = BI_ZERO;
  let totalLiabilitiesAndEquityK = BI_ZERO;

  const accountNetTry: Record<string, number> = {};

  for (const [code, slot] of byCode.entries()) {
    const cumD = slot.openD + slot.perD;
    const cumC = slot.openC + slot.perC;
    const net = cumD - cumC;
    totalDebitK += cumD;
    totalCreditK += cumC;
    if (net > BI_ZERO) totalDebitBalK += net;
    if (net < BI_ZERO) totalCreditBalK += -net;
    accountNetTry[code] = kurusToTryNumber(net);

    const meta = ORA_TDHP_CATALOG[code]!;
    if (meta.accountClass === "asset") {
      totalAssetsK += net;
    } else if (meta.accountClass === "liability" || meta.accountClass === "equity") {
      totalLiabilitiesAndEquityK += -net;
    }
  }

  totalLiabilitiesAndEquityK += unclosedNetIncomeK;

  const netSalesK = grossSalesK - salesDiscountsK;
  const grossProfitK = netSalesK - cogsK;
  const opexCashK = opexTotalK - daAddbackK;
  const ebitK = grossProfitK - opexTotalK;
  const ebitdaK = ebitK + daAddbackK;
  const ebtK = ebitK + otherNetIncomeK - financingExpenseK;
  const netIncomeK = ebtK - taxExpenseK;

  const monthly7xxSummary: Record<
    string,
    {
      production710_730Try: number;
      directMaterial710Try: number;
      shopFloor720_730Try: number;
      opex760_770ExclDaTry: number;
      depreciationDaTry: number;
      financing780Try: number;
      postedEntryCount: number;
    }
  > = {};
  for (const [pm, mSlot] of monthly7xx.entries()) {
    if (mSlot.nonReversalPostedIds.size === 0) continue;
    monthly7xxSummary[pm] = {
      production710_730Try: kurusToTryNumber(mSlot.prod710_730K),
      directMaterial710Try: kurusToTryNumber(mSlot.dm710K),
      shopFloor720_730Try: kurusToTryNumber(mSlot.shop720_730K),
      opex760_770ExclDaTry: kurusToTryNumber(mSlot.opex760_770ExclDaK),
      depreciationDaTry: kurusToTryNumber(mSlot.daK),
      financing780Try: kurusToTryNumber(mSlot.fin780K),
      postedEntryCount: mSlot.nonReversalPostedIds.size,
    };
  }

  return {
    trialBalanceBalanced: totalDebitK === totalCreditK && totalDebitBalK === totalCreditBalK,
    balanceSheetBalanced: totalAssetsK === totalLiabilitiesAndEquityK,
    totalDebitTry: kurusToTryNumber(totalDebitK),
    totalCreditTry: kurusToTryNumber(totalCreditK),
    totalDebitBalanceTry: kurusToTryNumber(totalDebitBalK),
    totalCreditBalanceTry: kurusToTryNumber(totalCreditBalK),
    totalAssetsTry: kurusToTryNumber(totalAssetsK),
    totalLiabilitiesAndEquityTry: kurusToTryNumber(totalLiabilitiesAndEquityK),
    unclosedNetIncomeTry: kurusToTryNumber(unclosedNetIncomeK),
    accountNetTry,
    incomeStatement: {
      grossSalesTry: kurusToTryNumber(grossSalesK),
      salesDiscountsTry: kurusToTryNumber(salesDiscountsK),
      netSalesTry: kurusToTryNumber(netSalesK),
      cogsTry: kurusToTryNumber(cogsK),
      grossProfitTry: kurusToTryNumber(grossProfitK),
      opexTotalTry: kurusToTryNumber(opexTotalK),
      daAddbackTry: kurusToTryNumber(daAddbackK),
      opexCashTry: kurusToTryNumber(opexCashK),
      ebitTry: kurusToTryNumber(ebitK),
      managementEbitdaTry: kurusToTryNumber(ebitdaK),
      otherNetIncomeTry: kurusToTryNumber(otherNetIncomeK),
      financingExpenseTry: kurusToTryNumber(financingExpenseK),
      ebtTry: kurusToTryNumber(ebtK),
      taxExpenseTry: kurusToTryNumber(taxExpenseK),
      netIncomeTry: kurusToTryNumber(netIncomeK),
    },
    monthly7xxSummary,
  };
}

function computeSyntheticTurkishIban(bankCode5: string, account16: string): string {
  const bban = `0${bankCode5}${account16}`; // 1 reserve + 5 bank + 16 account = 22 digits
  // Move "TR00" -> "292700" to end for ISO 13616 MOD-97
  const rearranged = `${bban}292700`;
  const mod = BigInt(rearranged) % BigInt(97);
  const check = String(BigInt(98) - mod).padStart(2, "0");
  return `TR${check}${bban}`;
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) BİRİM / MOCK HATASI MATRİSİ: UYGULAMA KATMANI DÖNEM KİLİDİ & FND-08 EXPORT ROUTE KORUMASI
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F4.3 — Uygulama Katmanı Fail-Closed Dönem Kilidi & /api/ledger/reconciliation/[runId]/export (FND-08)", () => {
  it("postManualManagementAdjustment ve reverseManagementEntry kilitli dönem veya 42P01 şema hatasında 0 mutasyon SQL ile fail-closed reddedilir", async () => {
    for (const faultMode of ["locked_ap", "locked_cm", "42P01_schema"] as const) {
      const mutations: string[] = [];
      let commits = 0;
      let rollbacks = 0;

      const queryFn = vi.fn(async (rawSql: string) => {
        const sql = rawSql.replace(/\s+/g, " ").trim().toLowerCase();
        if (sql === "begin") return { rows: [], rowCount: 0 };
        if (sql === "commit") {
          commits++;
          return { rows: [], rowCount: 0 };
        }
        if (sql === "rollback") {
          rollbacks++;
          return { rows: [], rowCount: 0 };
        }
        if (/^(insert|update|delete|truncate)\b/.test(sql)) {
          mutations.push(sql);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("where id = $1") && sql.includes("for update")) {
          return {
            rows: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                entry_no: "42",
                entry_date: "2026-10-15",
                source_type: "manual_adjustment",
                source_id: null,
                status: "posted",
                description: "Kilitli dönem fişi",
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("from public.accounting_periods")) {
          if (faultMode === "42P01_schema") {
            throw Object.assign(new Error('relation "public.accounting_periods" does not exist'), {
              code: "42P01",
            });
          }
          if (faultMode === "locked_ap") {
            return { rows: [{ status: "locked" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("from public.cashflow_months")) {
          if (faultMode === "locked_cm") {
            return { rows: [{ status: "locked" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      });

      const mockPool = {
        connect: vi.fn(async () => ({ query: queryFn, release: vi.fn() }) as unknown as PoolClient),
        query: queryFn,
      } as unknown as Pool;

      await expect(
        postManualManagementAdjustment(
          mockPool,
          {
            entryDate: "2026-10-15",
            description: "Kapalı döneme sızma denemesi",
            currency: "TRY",
            status: "posted",
            idempotencyKey: `f43:mock:${faultMode}`,
            lines: [
              { accountCode: "770", debitNative: 5000, creditNative: 0 },
              { accountCode: "102", debitNative: 0, creditNative: 5000 },
            ],
          },
          "22222222-2222-4222-8222-222222222222",
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message:
          faultMode === "42P01_schema"
            ? LEDGER_PERIOD_SCHEMA_INCOMPATIBLE_MESSAGE
            : PERIOD_LOCKED_USER_MESSAGE,
      });

      await expect(
        reverseManagementEntry(
          mockPool,
          "11111111-1111-4111-8111-111111111111",
          "Kapalı dönemde storno denemesi",
          "22222222-2222-4222-8222-222222222222",
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message:
          faultMode === "42P01_schema"
            ? LEDGER_PERIOD_SCHEMA_INCOMPATIBLE_MESSAGE
            : PERIOD_LOCKED_USER_MESSAGE,
      });

      expect(mutations).toEqual([]);
      expect(commits).toBe(0);
      expect(rollbacks).toBe(2);
    }
  });

  it("FND-08: /api/ledger/reconciliation/[runId]/export rotası 401 / 403 (RBAC + mustChangePassword) / 400 (INVALID_RUN_ID, 0 DB sorgusu) / 404 davranışlarını withApiHandler ile korur", async () => {
    const authMod = await import("@/lib/auth");
    const matrixMod = await import("@/lib/authz/matrix");
    const dbMod = await import("@/lib/db");
    const bridgeMod = await import("@/lib/ledger/trial-balance-bridge");
    const { GET } = await import("@/app/api/ledger/reconciliation/[runId]/export/route");

    const sessionSpy = vi.spyOn(authMod, "requireApiSession");
    const canSpy = vi.spyOn(matrixMod, "can");
    const poolSpy = vi.spyOn(dbMod, "getPool");
    const loadRunSpy = vi.spyOn(bridgeMod, "loadReconciliationRun");

    try {
      const makeReq = (runId: string) =>
        GET(
          new Request(`http://localhost:3000/api/ledger/reconciliation/${encodeURIComponent(runId)}/export`, {
            headers: { [CORRELATION_HEADER]: "req-f43-export-check" },
          }),
          { params: Promise.resolve({ runId }) },
        );

      // 1) 401 UNAUTHORIZED
      sessionSpy.mockResolvedValueOnce(null);
      const res401 = await makeReq("00000000-0000-4000-8000-000000000001");
      expect(res401.status).toBe(401);
      expect(res401.headers.get(CORRELATION_HEADER)).toBe("req-f43-export-check");
      expect(await res401.json()).toEqual({
        error: { message: "Oturum gerekli.", code: "UNAUTHORIZED" },
      });
      expect(poolSpy).not.toHaveBeenCalled();

      // 2) 403 PASSWORD_CHANGE_REQUIRED (withApiHandler yakalar, 500 fırlatmaz)
      sessionSpy.mockRejectedValueOnce(
        new DomainError("PASSWORD_CHANGE_REQUIRED", "Devam etmeden önce şifrenizi değiştirmeniz gerekiyor."),
      );
      const resPwd = await makeReq("00000000-0000-4000-8000-000000000001");
      expect(resPwd.status).toBe(403);
      expect(await resPwd.json()).toEqual({
        error: {
          message: "Devam etmeden önce şifrenizi değiştirmeniz gerekiyor.",
          code: "PASSWORD_CHANGE_REQUIRED",
        },
      });
      expect(poolSpy).not.toHaveBeenCalled();

      // 3) 403 FORBIDDEN (RBAC reddi)
      sessionSpy.mockResolvedValueOnce({
        id: "33333333-3333-4333-8333-333333333333",
        username: "restricted@mas.local",
        displayName: "Restricted",
        role: "viewer",
        mustChangePassword: false,
      });
      canSpy.mockReturnValueOnce(false);
      const res403 = await makeReq("00000000-0000-4000-8000-000000000001");
      expect(res403.status).toBe(403);
      expect(await res403.json()).toEqual({
        error: { message: "Dışa aktarma yetkiniz yok.", code: "FORBIDDEN" },
      });
      expect(poolSpy).not.toHaveBeenCalled();

      // 4) 400 INVALID_RUN_ID — bozuk UUID veritabanına HİÇ gitmez (PG 22P02 -> 500 riski kapalı!)
      for (const badRunId of ["not-a-uuid", "12345", "00000000-0000-0000-0000-00000000000Z"]) {
        sessionSpy.mockResolvedValueOnce({
          id: "44444444-4444-4444-8444-444444444444",
          username: "cfo@mas.local",
          displayName: "CFO",
          role: "finance_manager",
          mustChangePassword: false,
        });
        const res400 = await makeReq(badRunId);
        expect(res400.status).toBe(400);
        expect(res400.headers.get(CORRELATION_HEADER)).toBe("req-f43-export-check");
        expect(await res400.json()).toEqual({
          error: { message: "Geçersiz mutabakat koşusu kimliği.", code: "INVALID_RUN_ID" },
        });
      }
      expect(poolSpy).not.toHaveBeenCalled();
      expect(loadRunSpy).not.toHaveBeenCalled();

      // 5) 404 NOT_FOUND — geçerli UUID fakat koşu yok
      sessionSpy.mockResolvedValueOnce({
        id: "44444444-4444-4444-8444-444444444444",
        username: "cfo@mas.local",
        displayName: "CFO",
        role: "finance_manager",
        mustChangePassword: false,
      });
      poolSpy.mockReturnValueOnce({} as unknown as Pool);
      loadRunSpy.mockResolvedValueOnce(null);
      const res404 = await makeReq("00000000-0000-4000-8000-000000000404");
      expect(res404.status).toBe(404);
      expect(await res404.json()).toEqual({
        error: { message: "Mutabakat koşusu bulunamadı.", code: "NOT_FOUND" },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) CANLI HARCANABİLİR POSTGRESQL 16 DOĞRULAMASI (mas_radar_f43_verify)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const candidateDbUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const hasDisposableDb = isDisposableDatabaseName(databaseNameFromUrl(candidateDbUrl));
const requireDisposableDb = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";

describe.runIf(hasDisposableDb || requireDisposableDb)(
  "F4.3 — Canlı PG16 TDHP Yönetim Defteri, 500.99 Köprüsü, G10 Storno, Geçici FX (646/656), F5.2 Köprüsü ve Dönem Kilidi",
  () => {
    let pool: Pool;
    let actorId = "";
    let customerPartyId = "";
    let vendorPartyId = "";
    let mainBankAccountId = "";
    let eurBankAccountId = "";

    async function readDbOracleEntries(): Promise<OraPostedEntry[]> {
      const jeRes = await pool.query<{
        id: string;
        entry_date: string;
        source_type: string;
        status: "draft" | "provisional_fx" | "posted" | "reversed";
      }>(
        `select id::text as id,
                to_char(entry_date, 'YYYY-MM-DD') as entry_date,
                source_type,
                status
           from public.management_journal_entries
          order by entry_no asc`,
      );
      const jlRes = await pool.query<{
        entry_id: string;
        code: string;
        debit_try: string | null;
        credit_try: string | null;
      }>(
        `select jl.entry_id::text as entry_id,
                ma.code,
                jl.debit_try::text as debit_try,
                jl.credit_try::text as credit_try
           from public.management_journal_lines jl
           join public.management_accounts ma on ma.id = jl.account_id
          order by jl.entry_id, jl.line_no asc`,
      );

      const linesByEntry = new Map<string, OraPostedLine[]>();
      for (const l of jlRes.rows) {
        const list = linesByEntry.get(l.entry_id) ?? [];
        list.push({
          accountCode: l.code,
          debitKurus: l.debit_try == null ? BI_ZERO : parseTryToKurus(l.debit_try),
          creditKurus: l.credit_try == null ? BI_ZERO : parseTryToKurus(l.credit_try),
        });
        linesByEntry.set(l.entry_id, list);
      }

      return jeRes.rows.map((e) => ({
        id: e.id,
        entryDate: e.entry_date,
        sourceType: e.source_type,
        status: e.status,
        lines: linesByEntry.get(e.id) ?? [],
      }));
    }

    beforeAll(async () => {
      const dbTarget = assertDisposableTargetDb(
        undefined,
        "tests/finance/f43-management-ledger-and-g10.test.ts",
      );
      pool = new Pool({ connectionString: dbTarget.url, max: 6 });
      actorId = await ensureSystemActor(pool);

      // Harcanabilir veritabanında temiz başlangıç (tüm ilgili operasyonel + defter tabloları)
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(`alter table public.management_journal_entries disable trigger user`);
        await client.query(`alter table public.management_journal_lines disable trigger user`);
        await client.query(`delete from public.trial_balance_reconciliation_items`);
        await client.query(`delete from public.trial_balance_reconciliation_runs`);
        await client.query(`delete from public.statutory_trial_balance_lines`);
        await client.query(`delete from public.statutory_trial_balances`);
        await client.query(`delete from public.invoice_allocations`);
        await client.query(`delete from public.invoice_lines`);
        await client.query(`delete from public.invoices`);
        await client.query(`delete from public.check_events`);
        await client.query(`delete from public.check_bordros`);
        await client.query(`delete from public.checks`);
        await client.query(`delete from public.loan_installments`);
        await client.query(`delete from public.loans`);
        await client.query(`delete from public.bank_transactions`);
        await client.query(`delete from public.bank_accounts`);
        await client.query(`delete from public.cash_accounts`);
        await client.query(`delete from public.fx_rate_snapshots`);
        await client.query(`delete from public.cashflow_lines`);
        await client.query(`delete from public.cashflow_months`);
        await client.query(`update public.accounting_periods set status = 'open', locked_at = null, locked_by = null`);
        await client.query(`delete from public.management_journal_lines`);
        await client.query(`delete from public.management_journal_entries`);
        await client.query(`alter table public.management_journal_lines enable trigger user`);
        await client.query(`alter table public.management_journal_entries enable trigger user`);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      const cust = await createCounterparty(
        pool,
        {
          name: "F43 Alfa Endüstri A.Ş.",
          partyType: "customer",
          taxNumber: "4343434301",
        },
        actorId,
      );
      customerPartyId = cust.partyId;

      const vend = await createCounterparty(
        pool,
        {
          name: "F43 Beta Çelik Tedarik Ltd.",
          partyType: "vendor",
          taxNumber: "4343434302",
        },
        actorId,
      );
      vendorPartyId = vend.partyId;

      // Seed baseline cost & capacity models for F5.2 7xx actual cost bridge verification
      await pool.query(`delete from public.cost_models`);
      await pool.query(
        `insert into public.cost_models
           (model_name, scenario_type, total_fixed_cost, effective_monthly_minutes, break_even_tl_per_min,
            akon_freze_tl_per_min, akon_torna_tl_per_min)
         values
           ('F43 Normal Maliyet Modeli', 'normal', 90000.00, 6000, 15.00, 22.00, 20.00)`,
      );
    });

    afterAll(async () => {
      await pool?.end();
    });

    it("1) FIN-03 500.99 açılış köprüsü (100/102 ↔ 500.99 & BLANK!=ZERO), tüm kaynak olayları (fatura, banka/kasa, çek/senet bordrosu, kredi/taksit 300/400/780) ve PG16 denge/değişmezlik kısıtlarını doğrular", async () => {
      // A) FIN-03 500.99 Açılış Köprüsü:
      //    1. Kasa (100) 25.000,00 TRY -> Borç 100 / Alacak 500.99
      //    2. Ana Banka (102) 100.000,00 TRY -> Borç 102 / Alacak 500.99
      //    3. Açılışı tanımsız (NULL) İkincil Banka -> BLANK != ZERO (0 adet sahte 500.99 fişi!)
      const cashUpsert = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F43 Merkez Kasa TRY",
          kind: "cash",
          currency: "TRY",
          openingBalance: 25000,
          openingBalanceDate: "2026-10-01",
          isActive: true,
        },
        actorId,
      );
      expect(cashUpsert.cashAccountId).toBeTruthy();
      expect(cashUpsert.accountType).toBe("cash");
      expect(cashUpsert.openingJournalEntryId).toBeTruthy();

      const bankIbanTry = computeSyntheticTurkishIban("00062", "0000430000000101");
      const bankUpsert = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F43 Ana Ticari Banka TRY",
          kind: "bank",
          currency: "TRY",
          openingBalance: 100000,
          openingBalanceDate: "2026-10-01",
          bankName: "Garanti BBVA",
          iban: bankIbanTry,
          isActive: true,
        },
        actorId,
      );
      mainBankAccountId = bankUpsert.cashAccountId;
      expect(bankUpsert.openingJournalEntryId).toBeTruthy();

      const unknownBankIban = computeSyntheticTurkishIban("00064", "0000430000000202");
      const unknownUpsert = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F43 Açılışı Eksik Banka TRY",
          kind: "bank",
          currency: "TRY",
          openingBalance: null,
          openingBalanceDate: "2026-10-01",
          bankName: "İş Bankası",
          iban: unknownBankIban,
          isActive: false, // keep inactive so active FIN-03 checks stay clean unless tested
        },
        actorId,
      );
      expect(unknownUpsert.openingJournalEntryId).toBeNull();

      const eurBankIban = computeSyntheticTurkishIban("00062", "0000430000000303");
      const eurBankUpsert = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F43 İhracat Banka EUR",
          kind: "bank",
          currency: "EUR",
          openingBalance: 0,
          openingBalanceDate: "2026-10-01",
          bankName: "Garanti BBVA",
          iban: eurBankIban,
          isActive: true,
        },
        actorId,
      );
      eurBankAccountId = eurBankUpsert.cashAccountId;
      expect(eurBankUpsert.openingJournalEntryId).toBeNull();

      // Verify 500.99 bridge lines in DB
      const bridge50099 = await pool.query<{ code: string; debit_try: string; credit_try: string }>(
        `select ma.code, jl.debit_try::text, jl.credit_try::text
           from public.management_journal_lines jl
           join public.management_accounts ma on ma.id = jl.account_id
          where jl.entry_id in ($1::uuid, $2::uuid)
          order by jl.entry_id, jl.line_no asc`,
        [cashUpsert.openingJournalEntryId, bankUpsert.openingJournalEntryId],
      );
      expect(bridge50099.rows).toEqual(
        expect.arrayContaining([
          { code: "100", debit_try: "25000.00", credit_try: "0.00" },
          { code: "500.99", debit_try: "0.00", credit_try: "25000.00" },
          { code: "102", debit_try: "100000.00", credit_try: "0.00" },
          { code: "500.99", debit_try: "0.00", credit_try: "100000.00" },
        ]),
      );

      // B) Faturalar: Satış (120 / 600 + 391) ve Alışlar (710, 720, 730, 770 + 191 / 320)
      const salesInv = await pool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, payable_amount, paid_amount, status)
         values ('sales', 'F43-SLS-001', $1, '2026-10-03', '2026-11-03', 'TRY',
                 250000.00, 50000.00, 300000.00, 300000.00, 0, 'open')
         returning id::text`,
        [customerPartyId],
      );
      const salesJe = await syncDomainEventToManagementLedger(
        pool,
        { kind: "invoice", invoiceId: salesInv.rows[0].id },
        actorId,
      );
      expect(salesJe?.created).toBe(true);
      expect(salesJe?.status).toBe("posted");

      const purchaseSpecs: ReadonlyArray<{ no: string; code: string; net: number; tax: number; date: string }> = [
        { no: "F43-PUR-710", code: "710", net: 40000, tax: 8000, date: "2026-10-04" },
        { no: "F43-PUR-720", code: "720", net: 20000, tax: 4000, date: "2026-10-05" },
        { no: "F43-PUR-730", code: "730", net: 30000, tax: 6000, date: "2026-10-06" },
        { no: "F43-PUR-770", code: "770", net: 15000, tax: 3000, date: "2026-10-07" },
      ];
      let purchase710InvId = "";
      let purchase770InvId = "";
      for (const p of purchaseSpecs) {
        const gross = p.net + p.tax;
        const pRes = await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency,
              net_amount, tax_amount, gross_amount, payable_amount, paid_amount, status)
           values ('purchase', $1, $2, $3::date, ($3::date + interval '30 days')::date, 'TRY',
                   $4::numeric, $5::numeric, $6::numeric, $6::numeric, 0, 'open')
           returning id::text`,
          [p.no, vendorPartyId, p.date, p.net, p.tax, gross],
        );
        if (p.code === "710") {
          purchase710InvId = pRes.rows[0].id;
        }
        if (p.code === "770") {
          purchase770InvId = pRes.rows[0].id;
        }
        const pJe = await syncDomainEventToManagementLedger(
          pool,
          { kind: "invoice", invoiceId: pRes.rows[0].id, expenseAccountCode: p.code },
          actorId,
        );
        expect(pJe?.created).toBe(true);
      }

      // C) Banka tahsilatı (102 Borç / 120 Alacak) ve Kasa ödemesi (320 Borç / 100 Alacak)
      const btCollect = await pool.query<{ id: string }>(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, status, dedupe_hash)
         values ($1, '2026-10-08', 60000.00, 'TRY', 'F43-SLS-001 Kısmi Tahsilat', 'unmatched', 'f43-bt-collect-60k')
         returning id::text`,
        [mainBankAccountId],
      );
      await acceptMatch(
        pool,
        { transactionId: btCollect.rows[0].id, targetTable: "invoices", targetId: salesInv.rows[0].id },
        actorId,
      );

      const bankVendorTx = await pool.query<{ id: string }>(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, status, transaction_kind, dedupe_hash)
         values ($1, '2026-10-09', -4000.00, 'TRY', 'Banka Tedarikçi EFT Ödemesi', 'unmatched', 'standard', 'f43-bank-out-4k')
         returning id::text`,
        [mainBankAccountId],
      );
      await acceptMatch(
        pool,
        { transactionId: bankVendorTx.rows[0].id, targetTable: "invoices", targetId: purchase770InvId },
        actorId,
      );
      const bankPayLines = await pool.query<{ code: string; debit_try: string; credit_try: string }>(
        `select ma.code, jl.debit_try::text, jl.credit_try::text
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
           join public.management_accounts ma on ma.id = jl.account_id
          where je.source_type = 'bank_transaction'
            and je.source_id = $1::uuid
            and je.status = 'posted'
          order by jl.line_no asc`,
        [bankVendorTx.rows[0].id],
      );
      expect(bankPayLines.rows).toEqual([
        { code: "320", debit_try: "4000.00", credit_try: "0.00" },
        { code: "102", debit_try: "0.00", credit_try: "4000.00" },
      ]);

      const cashTediyeJe = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-10-09",
          description: "Kasa Tedarikçi Tediye Makbuzu (320 / 100)",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f43:cash_tediye:2000",
          lines: [
            { accountCode: "320", debitNative: 2000, creditNative: 0, partyId: vendorPartyId },
            { accountCode: "100", debitNative: 0, creditNative: 2000 },
          ],
        },
        actorId,
      );
      expect(cashTediyeJe.status).toBe("posted");

      // D) Çek & Senet Bordroları (101.01, 103, 121, 321 + 900/901 Nazım)
      const custChk = await pool.query<{ id: string }>(
        `insert into public.checks
           (direction, instrument_type, status, amount, signed_amount, currency, maturity_date, serial_no, payer_party_id, counterparty_label)
         values ('inflow', 'check', 'planned', 35000.00, 35000.00, 'TRY', '2026-11-15', 'F43-CHK-IN-1', $1, 'F43 Alfa Endüstri')
         returning id::text`,
        [customerPartyId],
      );
      const chkRecBordro = await executeCheckBordroTransition(
        pool,
        {
          operation: "receive_to_portfolio",
          bordroDate: "2026-10-10",
          checkIds: [custChk.rows[0].id],
          targetPartyId: customerPartyId,
        },
        actorId,
      );
      expect(chkRecBordro.nextStatus).toBe("in_portfolio");

      const chkEndorseBordro = await executeCheckBordroTransition(
        pool,
        {
          operation: "endorse_to_vendor",
          bordroDate: "2026-10-11",
          checkIds: [custChk.rows[0].id],
          targetPartyId: vendorPartyId,
          targetInvoiceId: purchase710InvId,
        },
        actorId,
      );
      expect(chkEndorseBordro.nextStatus).toBe("endorsed_to_vendor");

      const ownChk = await pool.query<{ id: string }>(
        `insert into public.checks
           (direction, instrument_type, status, amount, signed_amount, currency, maturity_date, serial_no, payee_party_id, counterparty_label)
         values ('outflow', 'check', 'planned', 18000.00, -18000.00, 'TRY', '2026-11-20', 'F43-CHK-OUT-1', $1, 'F43 Beta Çelik')
         returning id::text`,
        [vendorPartyId],
      );
      await executeCheckBordroTransition(
        pool,
        {
          operation: "issue_own_check",
          bordroDate: "2026-10-12",
          checkIds: [ownChk.rows[0].id],
          targetPartyId: vendorPartyId,
        },
        actorId,
      );

      // Alacak Senedi (121) ve Borç Senedi (321)
      const custNote = await pool.query<{ id: string }>(
        `insert into public.checks
           (direction, instrument_type, status, amount, signed_amount, currency, maturity_date, serial_no, payer_party_id, counterparty_label)
         values ('inflow', 'promissory_note', 'planned', 22000.00, 22000.00, 'TRY', '2026-12-05', 'F43-SNT-IN-1', $1, 'F43 Alfa Endüstri')
         returning id::text`,
        [customerPartyId],
      );
      await executeCheckBordroTransition(
        pool,
        {
          operation: "receive_to_portfolio",
          bordroDate: "2026-10-13",
          checkIds: [custNote.rows[0].id],
          targetPartyId: customerPartyId,
        },
        actorId,
      );

      const ownNote = await pool.query<{ id: string }>(
        `insert into public.checks
           (direction, instrument_type, status, amount, signed_amount, currency, maturity_date, serial_no, payee_party_id, counterparty_label)
         values ('outflow', 'promissory_note', 'planned', 14000.00, -14000.00, 'TRY', '2026-12-10', 'F43-SNT-OUT-1', $1, 'F43 Beta Çelik')
         returning id::text`,
        [vendorPartyId],
      );
      await executeCheckBordroTransition(
        pool,
        {
          operation: "issue_own_check",
          bordroDate: "2026-10-14",
          checkIds: [ownNote.rows[0].id],
          targetPartyId: vendorPartyId,
        },
        actorId,
      );

      // E) Kredi Kullanımı (300 & 400) ve Taksit Ödemesi (300 + 780 / 102) + Amortisman (770.99 / 257)
      const createdLoan = await createLoanWithAmortization(
        pool,
        {
          name: "F43 İşletme Kredisi",
          loanKind: "installment",
          scheduleMethod: "equal_principal",
          interestType: "fixed",
          currency: "TRY",
          principal: 120000,
          annualInterestRatePct: 48,
          bsmvRate: 0.05,
          kkdfRate: 0,
          installmentCount: 4,
          firstPaymentDate: "2026-10-15",
          disbursementDate: "2026-10-02",
          disbursementAccountId: mainBankAccountId,
        },
        actorId,
      );
      expect(createdLoan.loanId).toBeTruthy();

      // Uzun vadeli kredi dilimi (400 Uzun Vadeli Banka Kredileri)
      await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-10-02",
          description: "Uzun Vadeli Yatırım Kredisi Dilimi (102 / 400)",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f43:long_term_loan:400",
          lines: [
            { accountCode: "102", debitNative: 80000, creditNative: 0 },
            { accountCode: "400", debitNative: 0, creditNative: 80000 },
          ],
        },
        actorId,
      );

      // İlk taksiti ödenmiş işaretle ve yönetim defterine senkronla (300 anapara + 780 faiz/BSMV / 102)
      const firstInst = await pool.query<{ id: string }>(
        `update public.loan_installments
            set status = 'paid',
                paid_at = '2026-10-15T09:00:00Z'
          where loan_id = $1::uuid
            and installment_no = 1
          returning id::text`,
        [createdLoan.loanId],
      );
      const instJe = await syncDomainEventToManagementLedger(
        pool,
        { kind: "loan_installment", installmentId: firstInst.rows[0].id },
        actorId,
      );
      expect(instJe?.created).toBe(true);

      // Amortisman tahakkuku (770.99 D&A -> 257): draft -> approve
      const daDraft = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-10-28",
          description: "Ekim 2026 Makine Amortisman Tahakkuku (770.99 / 257)",
          currency: "TRY",
          status: "draft",
          idempotencyKey: "f43:da:2026-10",
          lines: [
            { accountCode: "770.99", debitNative: 10000, creditNative: 0 },
            { accountCode: "257", debitNative: 0, creditNative: 10000 },
          ],
        },
        actorId,
      );
      expect(daDraft.status).toBe("draft");
      await approveDraftManagementEntry(pool, daDraft.entryId, actorId);

      // F) Negatif Kanıt: PostgreSQL DEFERRABLE denge tetikleyicisi & değişmezlik (immutability) kalkanı
      const client = await pool.connect();
      try {
        await client.query("begin");
        const accs = await client.query<{ code: string; id: string }>(
          `select code, id::text from public.management_accounts where code in ('102', '600')`,
        );
        const byCode = new Map(accs.rows.map((r) => [r.code, r.id]));
        const badJe = await client.query<{ id: string }>(
          `insert into public.management_journal_entries
             (entry_date, source_type, idempotency_key, status, description, created_by)
           values ('2026-10-16', 'manual_adjustment', 'f43:unbalanced:neg', 'posted', 'Dengesiz Fiş Negatif Testi', $1)
           returning id::text`,
          [actorId],
        );
        await client.query(
          `insert into public.management_journal_lines
             (entry_id, line_no, account_id, native_currency, debit_native, credit_native, fx_rate, debit_try, credit_try)
           values
             ($1, 1, $2, 'TRY', 5000.00, 0, 1, 5000.00, 0),
             ($1, 2, $3, 'TRY', 0, 4999.99, 1, 0, 4999.99)`,
          [badJe.rows[0].id, byCode.get("102"), byCode.get("600")],
        );
        await expect(client.query("commit")).rejects.toMatchObject({ code: "23514" });
      } finally {
        await client.query("rollback").catch(() => undefined);
        client.release();
      }

      // Kesinleşmiş fişin doğrudan UPDATE / DELETE edilmesi 23514 ile reddedilir
      await expect(
        pool.query(`update public.management_journal_entries set description = 'Değiştirildi' where id = $1`, [
          salesJe!.entryId,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(`delete from public.management_journal_entries where id = $1`, [salesJe!.entryId]),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("2) rebuildOrSyncManagementLedger eşzamanlı (Promise.all 3×) ve ardışık (2×) koşularda 0 mükerrer fiş üretir ve tüm kaynak bağlarını doğrular", async () => {
      // Henüz deftere senkronlanmamış ham operasyonel kayıtlar ekle
      const rawInv = await pool.query<{ id: string }>(
        `insert into public.invoices
           (direction, invoice_no, party_id, issue_date, due_date, currency,
            net_amount, tax_amount, gross_amount, payable_amount, paid_amount, status)
         values ('sales', 'F43-CONC-INV-1', $1, '2026-10-17', '2026-11-17', 'TRY',
                 10000.00, 2000.00, 12000.00, 12000.00, 0, 'open')
         returning id::text`,
        [customerPartyId],
      );
      const rawTx = await pool.query<{ id: string }>(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, status, transaction_kind, dedupe_hash)
         values ($1, '2026-10-17', -1500.00, 'TRY', 'EFT Banka Masrafı', 'unmatched', 'bank_fee', 'f43-conc-fee-1500')
         returning id::text`,
        [mainBankAccountId],
      );
      const rawBordro = await pool.query<{ id: string }>(
        `insert into public.check_bordros
           (bordro_no, bordro_type, bordro_date, target_party_id, currency, total_amount, created_by)
         values ('F43-CONC-BRD-1', 'customer_receipt', '2026-10-17', $1, 'TRY', 8000.00, $2)
         returning id::text`,
        [customerPartyId, actorId],
      );

      // 3 eşzamanlı rebuildOrSyncManagementLedger çağrısı!
      const [c1, c2, c3] = await Promise.all([
        rebuildOrSyncManagementLedger(pool, actorId),
        rebuildOrSyncManagementLedger(pool, actorId),
        rebuildOrSyncManagementLedger(pool, actorId),
      ]);
      const totalCreatedConcurrent = c1.createdCount + c2.createdCount + c3.createdCount;
      expect(totalCreatedConcurrent).toBe(3);

      // Ardışık 2 koşu daha: 0 yeni fiş!
      const seq1 = await rebuildOrSyncManagementLedger(pool, actorId);
      const seq2 = await rebuildOrSyncManagementLedger(pool, actorId);
      expect(seq1.createdCount).toBe(0);
      expect(seq2.createdCount).toBe(0);

      // Mükerrer fiş kontrolü: hiçbir aktif (source_type, source_id) çifti >1 fiş taşımamalı
      const dupRes = await pool.query<{ source_type: string; source_id: string; cnt: number }>(
        `select source_type, source_id::text, count(*)::int as cnt
           from public.management_journal_entries
          where source_id is not null
            and source_type <> 'reversal'
            and status in ('posted', 'provisional_fx')
          group by source_type, source_id
          having count(*) > 1`,
      );
      expect(dupRes.rows).toEqual([]);

      // Kaynak izlenebilirliği: her domain kaynaklı fişin source_id'si kaynak tabloda birebir mevcut olmalı
      const lineageRes = await pool.query<{
        id: string;
        source_type: string;
        source_id: string;
        source_exists: boolean;
      }>(
        `select je.id::text as id,
                je.source_type,
                je.source_id::text as source_id,
                case je.source_type
                  when 'invoice' then exists (select 1 from public.invoices x where x.id = je.source_id)
                  when 'bank_transaction' then exists (select 1 from public.bank_transactions x where x.id = je.source_id)
                  when 'check_bordro' then exists (select 1 from public.check_bordros x where x.id = je.source_id)
                  when 'loan_installment' then exists (select 1 from public.loan_installments x where x.id = je.source_id)
                  when 'loan_disbursement' then exists (select 1 from public.loans x where x.id = je.source_id)
                  when 'manual_adjustment' then (
                    je.source_id is null or exists (select 1 from public.cash_accounts x where x.id = je.source_id)
                  )
                  else true
                end as source_exists
           from public.management_journal_entries je
          where je.source_id is not null
            and je.source_type <> 'reversal'`,
      );
      expect(lineageRes.rows.length).toBeGreaterThanOrEqual(12);
      expect(lineageRes.rows.every((r) => r.source_exists)).toBe(true);
      expect(lineageRes.rows.map((r) => r.source_id)).toEqual(
        expect.arrayContaining([rawInv.rows[0].id, rawTx.rows[0].id, rawBordro.rows[0].id]),
      );
    });

    it("3) Ek B G10 Storno Doğrulaması: 5.000,00 TRY kaynak olayına çift taraflı fiş (borç=5.000, alacak=5.000), storno sonrası net 0,00 TRY mizan etkisi, çift yönlü kaynak bağı ve audit kanıtı", async () => {
      // Mizan baz durumunu al
      const beforeOverview = await loadManagementLedgerOverview(pool);
      const netBeforeByCode = new Map(
        beforeOverview.trialBalance.map((r) => [r.accountCode, r.netBalanceTry]),
      );

      // G10: 5.000,00 TRY bakım faturası (KDV %0 -> 770 Borç 5.000,00 / 320 Alacak 5.000,00) + iptal/storno
      const g10Inv = await createInvoice(
        pool,
        {
          direction: "purchase",
          invoiceNo: "G10-5000-TRY",
          partyId: vendorPartyId,
          issueDate: "2026-10-19",
          dueDate: "2026-10-29",
          currency: "TRY",
          lines: [{ description: "Periyodik CNC bakım hizmeti (G10)", quantity: 1, unitPrice: 5000, taxRate: 0 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: g10Inv.invoiceId, status: "open" }, actorId);

      // Orijinal fiş: borç = 5.000,00 TRY, alacak = 5.000,00 TRY
      const origJeRes = await pool.query<{
        id: string;
        entry_no: string;
        source_type: string;
        source_id: string;
        status: string;
      }>(
        `select id::text, entry_no::text, source_type, source_id::text, status
           from public.management_journal_entries
          where source_type = 'invoice' and source_id = $1::uuid`,
        [g10Inv.invoiceId],
      );
      expect(origJeRes.rowCount).toBe(1);
      const origJe = origJeRes.rows[0];
      expect(origJe.status).toBe("posted");
      expect(origJe.source_id).toBe(g10Inv.invoiceId);

      const origLines = await pool.query<{ code: string; debit_try: string; credit_try: string }>(
        `select ma.code, jl.debit_try::text, jl.credit_try::text
           from public.management_journal_lines jl
           join public.management_accounts ma on ma.id = jl.account_id
          where jl.entry_id = $1::uuid
          order by jl.line_no asc`,
        [origJe.id],
      );
      expect(origLines.rows).toEqual([
        { code: "770", debit_try: "5000.00", credit_try: "0.00" },
        { code: "320", debit_try: "0.00", credit_try: "5000.00" },
      ]);

      // Kaynak olayı iptal et -> otomatik G10 storno ters fişi oluşur
      await cancelInvoice(
        pool,
        { invoiceId: g10Inv.invoiceId, reason: "G10 kabul testi: mükerrer bakım faturası iptali" },
        actorId,
      );

      // İki fişin birbirine (reversed_by_entry_id <-> reversal_of_entry_id) ve kaynak olaya bağlı olduğunu doğrula
      const g10PairRes = await pool.query<{
        orig_id: string;
        orig_status: string;
        orig_source_type: string;
        orig_source_id: string;
        reversed_by_entry_id: string;
        rev_id: string;
        rev_status: string;
        rev_source_type: string;
        reversal_of_entry_id: string;
      }>(
        `select orig.id::text as orig_id,
                orig.status as orig_status,
                orig.source_type as orig_source_type,
                orig.source_id::text as orig_source_id,
                orig.reversed_by_entry_id::text as reversed_by_entry_id,
                rev.id::text as rev_id,
                rev.status as rev_status,
                rev.source_type as rev_source_type,
                rev.reversal_of_entry_id::text as reversal_of_entry_id
           from public.management_journal_entries orig
           join public.management_journal_entries rev on rev.id = orig.reversed_by_entry_id
          where orig.id = $1::uuid`,
        [origJe.id],
      );
      expect(g10PairRes.rowCount).toBe(1);
      const pair = g10PairRes.rows[0];
      expect(pair.orig_status).toBe("reversed");
      expect(pair.orig_source_type).toBe("invoice");
      expect(pair.orig_source_id).toBe(g10Inv.invoiceId);
      expect(pair.rev_status).toBe("posted");
      expect(pair.rev_source_type).toBe("reversal");
      expect(pair.reversal_of_entry_id).toBe(origJe.id);

      const revLines = await pool.query<{ code: string; debit_try: string; credit_try: string }>(
        `select ma.code, jl.debit_try::text, jl.credit_try::text
           from public.management_journal_lines jl
           join public.management_accounts ma on ma.id = jl.account_id
          where jl.entry_id = $1::uuid
          order by jl.line_no asc`,
        [pair.rev_id],
      );
      expect(revLines.rows).toEqual([
        { code: "770", debit_try: "0.00", credit_try: "5000.00" },
        { code: "320", debit_try: "5000.00", credit_try: "0.00" },
      ]);

      // F1.2 Kanonik G10 Oracle & Bağımsız BigInt kuruş sağlama: net mizan etkisi = 0,00 TRY!
      const g10Oracle = oraDoubleEntryAndStorno(g10Inv.invoiceId, [
        { accountCode: "770", debitTry: 5000, creditTry: 0 },
        { accountCode: "320", debitTry: 0, creditTry: 5000 },
      ]);
      expect(g10Oracle.originalDebitTry).toBe(5000);
      expect(g10Oracle.originalCreditTry).toBe(5000);
      expect(g10Oracle.combinedDebitTry).toBe(10000);
      expect(g10Oracle.combinedCreditTry).toBe(10000);
      expect(g10Oracle.netEffectZero).toBe(true);

      const afterOverview = await loadManagementLedgerOverview(pool);
      for (const code of ["770", "320"]) {
        const beforeVal = netBeforeByCode.get(code) ?? 0;
        const afterVal =
          afterOverview.trialBalance.find((r) => r.accountCode === code)?.netBalanceTry ?? 0;
        expect(afterVal).toBe(beforeVal);
      }

      // Audit kanıtı: hem fiş kesimi hem storno (originalSourceType & originalSourceId dahil) audit_logs'ta
      const g10Audit = await pool.query<{ action: string; after_data: Record<string, unknown> }>(
        `select action, after_data
           from public.audit_logs
          where entity_table = 'management_journal_entries'
            and entity_id = $1
          order by created_at asc`,
        [origJe.id],
      );
      expect(g10Audit.rows.map((a) => a.action)).toEqual([
        "post_management_journal_entry",
        "reverse_management_journal_entry",
      ]);
      expect(g10Audit.rows[1].after_data).toMatchObject({
        status: "reversed",
        reversedByEntryId: pair.rev_id,
        originalSourceType: "invoice",
        originalSourceId: g10Inv.invoiceId,
      });
    });

    it("4) Yabancı para kayıtlarda geçici kur (provisional_fx) -> resmi TCMB kuru ile posted dönüşümü ve kur farkı (646/656) değerlemesini doğrular", async () => {
      // 2026-10-20 itibarıyla EUR kuru henüz yok -> BLANK != ZERO: provisional_fx yazılmalı!
      const eurSales = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F43-EUR-SLS-1",
          partyId: customerPartyId,
          issueDate: "2026-10-20",
          dueDate: "2026-11-20",
          currency: "EUR",
          lines: [{ description: "EUR CNC ihracat satışı", quantity: 1, unitPrice: 1000, taxRate: 0 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: eurSales.invoiceId, status: "open" }, actorId);

      const eurPurch = await createInvoice(
        pool,
        {
          direction: "purchase",
          invoiceNo: "F43-EUR-PUR-1",
          partyId: vendorPartyId,
          issueDate: "2026-10-20",
          dueDate: "2026-11-20",
          currency: "EUR",
          lines: [{ description: "EUR kesici takım ithalatı", quantity: 1, unitPrice: 500, taxRate: 0 }],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: eurPurch.invoiceId, status: "open" }, actorId);

      const provCheck = await pool.query<{
        id: string;
        status: string;
        fx_rate: string | null;
        debit_try: string | null;
      }>(
        `select je.id::text, je.status, jl.fx_rate::text, jl.debit_try::text
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id and jl.line_no = 1
          where je.source_type = 'invoice'
            and je.source_id in ($1::uuid, $2::uuid)`,
        [eurSales.invoiceId, eurPurch.invoiceId],
      );
      expect(provCheck.rowCount).toBe(2);
      for (const row of provCheck.rows) {
        expect(row.status).toBe("provisional_fx");
        expect(row.fx_rate).toBeNull();
        expect(row.debit_try).toBeNull();
      }

      // Dönem kapatma hazırlık kontrolü geçici kurlu fiş sayısını (2) gösterir
      const readinessWithProv = await evaluatePeriodCloseReadiness(pool, "2026-10");
      expect(readinessWithProv.provisionalFxEntryCount).toBe(2);

      // Resmi TCMB EUR/TRY = 35,0000 kuru (2026-10-20) geldiğinde otomatik posted olur!
      await recordRate(
        pool,
        {
          baseCurrency: "EUR",
          quoteCurrency: "TRY",
          rateDate: "2026-10-20",
          rate: 35.0,
          source: "tcmb",
        },
        actorId,
      );

      const postedCheck = await pool.query<{
        source_id: string;
        status: string;
        debit_sum: string;
        credit_sum: string;
      }>(
        `select je.source_id::text,
                je.status,
                sum(jl.debit_try)::numeric(16,2)::text as debit_sum,
                sum(jl.credit_try)::numeric(16,2)::text as credit_sum
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
          where je.source_type = 'invoice'
            and je.source_id in ($1::uuid, $2::uuid)
          group by je.id`,
        [eurSales.invoiceId, eurPurch.invoiceId],
      );
      expect(postedCheck.rows).toEqual(
        expect.arrayContaining([
          { source_id: eurSales.invoiceId, status: "posted", debit_sum: "35000.00", credit_sum: "35000.00" },
          { source_id: eurPurch.invoiceId, status: "posted", debit_sum: "17500.00", credit_sum: "17500.00" },
        ]),
      );

      // 2026-10-25'te TCMB kuru 36,2000 iken 1.000 EUR satış faturası tahsil edilir -> 646 Kambiyo Kârı = 1.200,00 TRY!
      await recordRate(
        pool,
        {
          baseCurrency: "EUR",
          quoteCurrency: "TRY",
          rateDate: "2026-10-25",
          rate: 36.2,
          source: "tcmb",
        },
        actorId,
      );
      const eurCollectTx = await pool.query<{ id: string }>(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, status, dedupe_hash)
         values ($1, '2026-10-25', 1000.00, 'EUR', 'F43-EUR-SLS-1 İhracat Bedeli', 'unmatched', 'f43-eur-collect-1k')
         returning id::text`,
        [eurBankAccountId],
      );
      await acceptMatch(
        pool,
        { transactionId: eurCollectTx.rows[0].id, targetTable: "invoices", targetId: eurSales.invoiceId },
        actorId,
      );

      const realizedFxLines = await pool.query<{ code: string; debit_try: string; credit_try: string }>(
        `select ma.code, jl.debit_try::text, jl.credit_try::text
           from public.management_journal_entries je
           join public.management_journal_lines jl on jl.entry_id = je.id
           join public.management_accounts ma on ma.id = jl.account_id
          where je.source_type = 'bank_transaction'
            and je.source_id = $1::uuid
            and je.status = 'posted'
          order by jl.line_no asc`,
        [eurCollectTx.rows[0].id],
      );
      expect(realizedFxLines.rows).toEqual([
        { code: "102", debit_try: "36200.00", credit_try: "0.00" },
        { code: "120", debit_try: "0.00", credit_try: "35000.00" },
        { code: "646", debit_try: "0.00", credit_try: "1200.00" },
      ]);

      // Ay sonu (2026-10-31) VUK 280 Kur Değerleme: TCMB EUR/TRY = 36,8000
      // - 102 EUR Banka (1.000 EUR @ 36,20 -> 36,80): +600,00 TRY -> 646 Kambiyo Kârları Alacak
      // - 320 EUR Satıcılar (-500 EUR @ 35,00 -> 36,80): -900,00 TRY -> 656 Kambiyo Zararları Borç
      await recordRate(
        pool,
        {
          baseCurrency: "EUR",
          quoteCurrency: "TRY",
          rateDate: "2026-10-31",
          rate: 36.8,
          source: "tcmb",
        },
        actorId,
      );
      const vuk280 = await runPeriodEndVuk280Revaluation(pool, { asOfDate: "2026-10-31" }, actorId);
      expect(vuk280.journalEntryId).toBeTruthy();
      expect(vuk280.totalGainTry).toBe(600);
      expect(vuk280.totalLossTry).toBe(900);

      // İdempotent tekrar değerleme: aynı kurda ek fark 0!
      const vuk280Repeat = await runPeriodEndVuk280Revaluation(pool, { asOfDate: "2026-10-31" }, actorId);
      expect(vuk280Repeat.journalEntryId).toBeNull();
      expect(vuk280Repeat.totalGainTry).toBe(0);
      expect(vuk280Repeat.totalLossTry).toBe(0);

      const postRevalCount = await revalueProvisionalFxEntries(pool, actorId);
      expect(postRevalCount.stillProvisionalCount).toBe(0);
    });

    it("5) Bağımsız BigInt kuruş oracle'ı ile Mizan, Bilanço (500.99 dahil), Gelir Tablosu / EBITDA, F5.2 fiili 7xx köprüsü ve 7xx->6xx->690->590 kapanışını doğrular", async () => {
      const dbEntries = await readDbOracleEntries();
      const oracleAll = oraComputeBigIntLedgerStatements(dbEntries);
      expect(oracleAll.trialBalanceBalanced).toBe(true);
      expect(oracleAll.balanceSheetBalanced).toBe(true);

      // 1) SQL Görünüm Tabanlı Genel Bakış (loadManagementLedgerOverview) <-> BigInt Oracle Birebir Mutabakatı
      const overview = await loadManagementLedgerOverview(pool);
      expect(overview.totalDebitTry).toBe(oracleAll.totalDebitTry);
      expect(overview.totalCreditTry).toBe(oracleAll.totalCreditTry);
      expect(overview.totalDebitTry).toBe(overview.totalCreditTry);
      expect(overview.totalDebitBalanceTry).toBe(oracleAll.totalDebitBalanceTry);
      expect(overview.totalCreditBalanceTry).toBe(oracleAll.totalCreditBalanceTry);
      expect(overview.totalAssetsTry).toBe(oracleAll.totalAssetsTry);
      expect(overview.totalLiabilitiesAndEquityTry).toBe(oracleAll.totalLiabilitiesAndEquityTry);
      expect(overview.totalAssetsTry).toBe(overview.totalLiabilitiesAndEquityTry);
      expect(overview.incomeStatement).toEqual(oracleAll.incomeStatement);

      // 500.99 Açılış Bilançosu Denkleştirme Hesabı bilançoda Özkaynak (equity) altında 125.000,00 TRY!
      const bs50099 = overview.balanceSheet.find((b) => b.accountCode === "500.99");
      expect(bs50099).toMatchObject({
        accountCode: "500.99",
        section: "equity",
        amountTry: 125000,
        isDynamicNetIncome: false,
      });

      // 2) Tarih Aralıklı Rapor (loadDateFilteredLedgerReport) <-> BigInt Oracle Birebir Mutabakatı
      const oracleOct = oraComputeBigIntLedgerStatements(dbEntries, {
        fromDate: "2026-10-01",
        toDate: "2026-10-31",
      });
      const filteredReport = await loadDateFilteredLedgerReport(pool, {
        from: "2026-10-01",
        to: "2026-10-31",
      });
      expect(filteredReport.totalDebitTry).toBe(oracleOct.totalDebitTry);
      expect(filteredReport.totalCreditTry).toBe(oracleOct.totalCreditTry);
      expect(filteredReport.totalAssetsTry).toBe(oracleOct.totalAssetsTry);
      expect(filteredReport.totalLiabilitiesAndEquityTry).toBe(oracleOct.totalLiabilitiesAndEquityTry);
      expect(filteredReport.incomeStatement).toEqual(oracleOct.incomeStatement);

      // 3) F5.2 Fiili 7xx Maliyet Köprüsü Çıktı Sözleşmesi (loadActualCostBridge) <-> BigInt Oracle
      const bridge = await loadActualCostBridge(pool, {
        asOfDate: "2026-10-31",
        lookbackMonths: 3,
      });
      expect(bridge.status).toBe("ready");
      expect(bridge.monthCount).toBe(1);
      const oct7xx = bridge.includedMonths.find((m) => m.periodMonth === "2026-10-01");
      const oraOct7xx = oracleAll.monthly7xxSummary["2026-10-01"];
      expect(oct7xx).toBeDefined();
      expect(oraOct7xx).toBeDefined();
      expect({
        production710_730Try: oct7xx!.production710_730Try,
        directMaterial710Try: oct7xx!.directMaterial710Try,
        shopFloor720_730Try: oct7xx!.shopFloor720_730Try,
        opex760_770ExclDaTry: oct7xx!.opex760_770ExclDaTry,
        depreciationDaTry: oct7xx!.depreciationDaTry,
        financing780Try: oct7xx!.financing780Try,
        postedEntryCount: oct7xx!.postedEntryCount,
      }).toEqual(oraOct7xx);

      // ABC Atölye Dönüşüm TL/dk: (720 [20.000] + 730 [30.000] + D&A [10.000]) / 6.000 dk = 60.000 / 6.000 = 10,00 TL/dk
      expect(bridge.abcShopFloorTlPerMin).toBe(10);
      // Nakit 7xx Başabaş: (710+720+730 [90.000] + 770 nakit [15.000 + 17.500 = 32.500]) / 6.000 = 122.500 / 6.000 = 20,42 TL/dk
      expect(bridge.actualCashBreakEvenTlPerMin).toBe(20.42);
      // Tam 7xx (+D&A 10.000) Başabaş: 132.500 / 6.000 = 22,08 TL/dk (> Freze 22.00 & Torna 20.00 -> gizli marj erimesi tespit edilir!)
      expect(bridge.actualFullBreakEvenTlPerMin).toBe(22.08);
      expect(bridge.hiddenErosionRateCount).toBe(2);

      // 4) TDHP 7xx -> 7x1 -> 6xx -> 690 -> 590 Dönem Sonu Yansıtma & Kapanış Sihirbazı
      const closingPreview = await previewPeriodClosing(pool, {
        fromDate: "2026-10-01",
        toDate: "2026-10-31",
      });
      expect(closingPreview.netResultTry).toBe(oracleOct.incomeStatement.netIncomeTry);
      expect(closingPreview.targetEquityAccount).toBe("590");

      const closed = await postPeriodClosing(
        pool,
        { fromDate: "2026-10-01", toDate: "2026-10-31" },
        actorId,
      );
      expect(closed.created).toBe(true);

      const postCloseReport = await loadDateFilteredLedgerReport(pool, {
        from: "2026-10-01",
        to: "2026-10-31",
      });
      expect(postCloseReport.totalDebitTry).toBe(postCloseReport.totalCreditTry);
      expect(postCloseReport.totalAssetsTry).toBe(postCloseReport.totalLiabilitiesAndEquityTry);
      expect(postCloseReport.balanceSheet.find((b) => b.accountCode === "590")?.amountTry).toBe(
        oracleOct.incomeStatement.netIncomeTry,
      );
      // Kapanış fişini geri al (dönem kilidi testinde açık fiş testi yapabilmek için)
      await reverseManagementEntry(pool, closed.entryId, "Dönem kilidi testi öncesi geri alma", actorId);
    });

    it("6) Dönem kilidi (lock) -> kapalı döneme fiş/storno yazma denemesinin uygulama + DB katmanlarında fail-closed reddi -> gerekçeli yeniden açma (reopen) -> audit_logs izini doğrular", async () => {
      // Storno denemesi için 2026-10 içinde kesinleşmiş bir fiş oluştur
      const preLockEntry = await postManualManagementAdjustment(
        pool,
        {
          entryDate: "2026-10-26",
          description: "Kilit öncesi tahakkuk fişi",
          currency: "TRY",
          status: "posted",
          idempotencyKey: "f43:prelock:entry",
          lines: [
            { accountCode: "770", debitNative: 3000, creditNative: 0 },
            { accountCode: "320", debitNative: 0, creditNative: 3000 },
          ],
        },
        actorId,
      );

      // 1) Yetkisiz rol (finance_operator) dönem kilitleyemez
      await expect(
        lockCashflowPeriod(
          pool,
          { monthId: "2026-10", notes: "Yetkisiz kilit denemesi" },
          { id: actorId, role: "finance_operator" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 2) Yetkili rol (finance_manager) 2026-10 dönemini kilitler
      const locked = await lockCashflowPeriod(
        pool,
        { monthId: "2026-10", notes: "Ekim 2026 yönetim defteri kapanışı onaylandı" },
        { id: actorId, role: "finance_manager" },
      );
      expect(locked.ym).toBe("2026-10");
      expect(locked.lockFingerprint).toHaveLength(24);

      const entryCountLocked = Number(
        (await pool.query<{ n: number }>(`select count(*)::int as n from public.management_journal_entries`))
          .rows[0].n,
      );

      // 3) Uygulama katmanında kapalı döneme yeni fiş yazma denemesi fail-closed reddedilir
      await expect(
        postManualManagementAdjustment(
          pool,
          {
            entryDate: "2026-10-27",
            description: "Kilitli döneme fiş sızma denemesi",
            currency: "TRY",
            status: "posted",
            idempotencyKey: "f43:locked:blocked",
            lines: [
              { accountCode: "770", debitNative: 2500, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 2500 },
            ],
          },
          actorId,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: PERIOD_LOCKED_USER_MESSAGE,
      });

      // 4) Uygulama katmanında kapalı dönemdeki fişe storno (reverseManagementEntry) denemesi fail-closed reddedilir
      await expect(
        reverseManagementEntry(
          pool,
          preLockEntry.entryId,
          "Kilitli dönemde storno denemesi",
          actorId,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: PERIOD_LOCKED_USER_MESSAGE,
      });

      // 5) Doğrudan PostgreSQL katmanında INSERT ve UPDATE denemeleri closed_period_lock_guard tarafından P0001 ile reddedilir!
      await expect(
        pool.query(
          `insert into public.management_journal_entries
             (entry_date, source_type, idempotency_key, status, description, created_by)
           values ('2026-10-28', 'manual_adjustment', 'f43:raw_sql:blocked', 'draft', 'Ham SQL Sızma Denemesi', $1)`,
          [actorId],
        ),
      ).rejects.toMatchObject({ code: "P0001" });

      await expect(
        pool.query(
          `update public.management_journal_entries set status = 'reversed' where id = $1`,
          [preLockEntry.entryId],
        ),
      ).rejects.toMatchObject({ code: "P0001" });

      const entryCountAfterAttempts = Number(
        (await pool.query<{ n: number }>(`select count(*)::int as n from public.management_journal_entries`))
          .rows[0].n,
      );
      expect(entryCountAfterAttempts).toBe(entryCountLocked);

      // 6) Eksik gerekçe (<10 karakter) ve yetkisiz rol ile kilit açma reddedilir
      await expect(
        reopenCashflowPeriod(
          pool,
          { monthId: "2026-10", reason: "kısa" },
          { id: actorId, role: "finance_manager" },
        ),
      ).rejects.toThrow();

      await expect(
        reopenCashflowPeriod(
          pool,
          { monthId: "2026-10", reason: "Operatör yetkisiz kilit açma denemesi" },
          { id: actorId, role: "finance_operator" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 7) Yetkili gerekçeyle (finance_manager, >=10 karakter) dönem yeniden açılır
      const reopenReason = "Ekim 2026 düzeltme tahakkuku ve storno işlemi için CFO onayıyla açıldı";
      const reopened = await reopenCashflowPeriod(
        pool,
        { monthId: "2026-10", reason: reopenReason },
        { id: actorId, role: "finance_manager" },
      );
      expect(reopened.ym).toBe("2026-10");

      // Yeniden açıldıktan sonra storno başarıyla çalışır!
      const revAfterReopen = await reverseManagementEntry(
        pool,
        preLockEntry.entryId,
        "Dönem açıldıktan sonra onaylı storno",
        actorId,
      );
      expect(revAfterReopen.reversalEntryId).toBeTruthy();

      // 8) audit_logs izlerinin tam olduğunu doğrula (lock_accounting_period + reopen_accounting_period)
      const periodAudits = await pool.query<{
        action: string;
        before_data: Record<string, unknown> | null;
        after_data: Record<string, unknown> | null;
      }>(
        `select action, before_data, after_data
           from public.audit_logs
          where entity_table = 'accounting_periods'
            and action in ('lock_accounting_period', 'reopen_accounting_period')
          order by created_at asc`,
      );
      expect(periodAudits.rows.map((a) => a.action)).toEqual([
        "lock_accounting_period",
        "reopen_accounting_period",
      ]);
      expect(periodAudits.rows[0].after_data).toMatchObject({
        status: "locked",
        ym: "2026-10",
        lockFingerprint: locked.lockFingerprint,
      });
      expect(periodAudits.rows[1].after_data).toMatchObject({
        status: "reviewed",
        ym: "2026-10",
        reopenReason,
      });
    });

    it("7) /api/ledger/reconciliation/[runId]/export canlı PG16 koşusunda 200 (.xlsx 3 sekme) ve son durumda tam Mizan/Bilanço dengesi döndürür", async () => {
      const mizanCsv = [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "100;KASA;25000,00;4000,00",
        "102;BANKALAR;396200,00;31750,00",
        "120;ALICILAR;347000,00;152000,00",
        "300;BANKA KREDİLERİ;30000,00;120000,00",
        "320;SATICILAR;76000,00;174900,00",
        "500;SERMAYE;0,00;391550,00",
      ].join("\r\n");

      const imported = await importStatutoryMizan(
        pool,
        {
          asOfDate: "2026-10-31",
          periodLabel: "2026-10 Ekim SMMM Mizan",
          sourceSoftware: "Luca",
          originalFilename: "ekim_2026_mizan.csv",
          buffer: Buffer.from(mizanCsv, "utf8"),
        },
        actorId,
      );
      const reconRun = await reconcileTrialBalance(pool, imported.trialBalanceId, actorId);

      const authMod = await import("@/lib/auth");
      const dbMod = await import("@/lib/db");
      const { GET } = await import("@/app/api/ledger/reconciliation/[runId]/export/route");

      const sessionSpy = vi.spyOn(authMod, "requireApiSession").mockResolvedValueOnce({
        id: actorId,
        username: "cfo@mas.local",
        displayName: "CFO",
        role: "finance_manager",
        mustChangePassword: false,
      });
      const poolSpy = vi.spyOn(dbMod, "getPool").mockReturnValueOnce(pool);

      try {
        const res200 = await GET(
          new Request(`http://localhost:3000/api/ledger/reconciliation/${reconRun.runId}/export`, {
            headers: { [CORRELATION_HEADER]: "req-f43-live-xlsx-200" },
          }),
          { params: Promise.resolve({ runId: reconRun.runId }) },
        );
        expect(res200.status).toBe(200);
        expect(res200.headers.get(CORRELATION_HEADER)).toBe("req-f43-live-xlsx-200");
        expect(res200.headers.get("content-type")).toBe(
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );
        expect(res200.headers.get("content-disposition")).toContain(
          "mali_musavir_mutabakat_paketi_2026-10_Ekim_SMMM_Mizan_2026-10-31.xlsx",
        );
        expect(res200.headers.get("cache-control")).toBe("private, no-store");

        const bytes = Buffer.from(await res200.arrayBuffer());
        expect(bytes.subarray(0, 2).toString("ascii")).toBe("PK");

        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer);
        expect(wb.worksheets.length).toBe(3);
      } finally {
        sessionSpy.mockRestore();
        poolSpy.mockRestore();
      }

      // Son durumda tüm yönetim defteri BigInt kuruş oracle'ı ile yeniden doğrulanır
      const finalEntries = await readDbOracleEntries();
      const finalOracle = oraComputeBigIntLedgerStatements(finalEntries);
      const finalOverview = await loadManagementLedgerOverview(pool);
      expect(finalOracle.trialBalanceBalanced).toBe(true);
      expect(finalOracle.balanceSheetBalanced).toBe(true);
      expect(finalOverview.totalDebitTry).toBe(finalOracle.totalDebitTry);
      expect(finalOverview.totalCreditTry).toBe(finalOracle.totalCreditTry);
      expect(finalOverview.totalAssetsTry).toBe(finalOracle.totalAssetsTry);
      expect(finalOverview.totalLiabilitiesAndEquityTry).toBe(finalOracle.totalLiabilitiesAndEquityTry);
    });
  },
);
