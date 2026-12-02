// F3.5 · Çek/Senet Bordro Yaşam Döngüsü, Karşılıksız Rücu, Fiziksel Belge Uyuşmazlığı İncelemesi,
// Ticari Kredi / Leasing Amortismanı (BSMV/KKDF/780), Kredi Limitleri (17_KREDI_LIMITLERI),
// Teminat LTV / Margin-Call, Banka & Karşı Taraf Yoğunlaşması (/finance/exposure > %40, Ek B G06, DEC-F04-02),
// Nakit DSCR & Kovenant Radarı (BLANK != ZERO), FND-08 Dinamik Rota UUID Muhafızı,
// Çapraz Yüzey Kuruş Paritesi (/finance/loans == /finance/maturities == Aylık == 13 Haftalık),
// Eşzamanlı Çift Ödeme Koruması (FOR UPDATE), Dönem Kilidi (0 Yazım), 5 Rol RLS (42501) ve
// Çoklu Tüzel Kişilik (CSG-04 legal_entity_id) Doğrulama Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL doğrulamaları yalnız harcanabilir
//   (`mas_radar_f35_verify`) hedef veritabanında çalışır.

import { renderToStaticMarkup } from "react-dom/server";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import NewCheck from "@/app/(dashboard)/finance/checks/new/page";
import LoanDetailPage from "@/app/(dashboard)/finance/loans/[loanId]/page";
import NewLoan from "@/app/(dashboard)/finance/loans/new/page";
import LoansPage from "@/app/(dashboard)/finance/loans/page";
import * as authMod from "@/lib/auth";
import { APP_ROLES, DB_ROLE, can, type AppRole } from "@/lib/authz/matrix";
import * as routeGuardMod from "@/lib/authz/route-guard";
import { loadHybridCashMonths } from "@/lib/cashflow/live-hybrid";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  lockCashflowPeriod,
  reopenCashflowPeriod,
} from "@/lib/cashflow/period-lock";
import { buildAutoSeeded13WeekForecast } from "@/lib/cashflow/rolling-13w-engine";
import { createPromise } from "@/lib/collections/promises-engine";
import { createCounterparty } from "@/lib/counterparties/engine";
import * as dbMod from "@/lib/db";
import {
  createCheckWithBordroAndSettlement,
  executeCheckBordroTransition,
  inspectCheckPhysicalDocument,
  loadCheckPortfolioSummary,
} from "@/lib/financing/check-bordro";
import {
  computeCashDscrWindow,
  evaluateCovenantThreshold,
  loadCovenantAndDscrRadar,
} from "@/lib/financing/covenants-and-dscr";
import {
  cancelCheck,
  cancelLoanInstallment,
  classifyUnknownCheck,
  isValidFinancingUuid,
  loadFinanceDashboard,
  loadLoanById,
  loadLoanInstallments,
  loadLoans,
  loadMaturityItems,
  markInstallmentPaid,
  recordPartialLoanInstallment,
} from "@/lib/financing/engine";
import {
  accrueFacilityInterest,
  addCollateral,
  calculateFacilityAdatAccrual,
  calculateGuaranteeQuarterlyCommission,
  createFacility,
  createLetterOfGuarantee,
  evaluateFacilityHeadroomAndCollateral,
  loadFacilityAccrualsAndGuarantees,
  recordFacilityMovement,
  returnLetterOfGuarantee,
  utilization,
} from "@/lib/financing/facilities";
import { loadExposureMatrixWorkspace } from "@/lib/financing/fx-consolidation";
import {
  createLoanWithAmortization,
  generateLoanAmortizationSchedule,
  type LoanInterestType,
  type LoanScheduleMethod,
} from "@/lib/financing/loans-amortization";
import {
  debtServiceByMonth,
  exposureBy,
  groupMaturities,
  maturityWindows,
} from "@/lib/financing/rules";
import { recordRate } from "@/lib/fx/engine";
import { changeInvoiceStatus, createInvoice } from "@/lib/invoices/engine";
import {
  postJournalEntryWithClient,
  type PostJournalEntrySpec,
} from "@/lib/ledger/posting-engine";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ & BAZ PUAN ORACLE'I (SIFIR `src/lib/**` ARİTMETİK BAĞIMLILIĞI)
 *    Tüm beklenen tutarlar, amortisman taksitleri, BSMV/KKDF, LTV, Adat ve DSCR oranları saf
 *    JavaScript `bigint` ile hesaplanır (1 para birimi = 100n kuruş; 1 oran birimi = 10^12n ölçek).
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_4 = BigInt(4);
const BI_12 = BigInt(12);
const BI_100 = BigInt(100);
const BI_360 = BigInt(360);
const BI_10000 = BigInt(10_000);
const BI_SCALE_12 = BigInt("1000000000000"); // 10^12

function oraParseKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}00`.slice(0, 2);
  const mag = BigInt(whole) * BI_100 + BigInt(frac);
  return neg ? -mag : mag;
}

function oraKurusToNumber(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function oraParseDecimalScaled12(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toString() : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}000000000000`.slice(0, 12);
  const mag = BigInt(whole) * BI_SCALE_12 + BigInt(frac);
  return neg ? -mag : mag;
}

function oraDivRoundHalfUp(num: bigint, den: bigint): bigint {
  if (den <= BI_0) throw new Error("Zero/negative denominator in oracle");
  const sign = num < BI_0 ? -BI_1 : BI_1;
  const absNum = num < BI_0 ? -num : num;
  const q = (absNum * BI_2 + den) / (den * BI_2);
  return sign * q;
}

function oraPowScaled12(baseS12: bigint, exp: number): bigint {
  let acc = BI_SCALE_12;
  for (let i = 0; i < exp; i++) {
    acc = oraDivRoundHalfUp(acc * baseS12, BI_SCALE_12);
  }
  return acc;
}

interface OraAmortRow {
  no: number;
  principalKurus: bigint;
  interestKurus: bigint;
  bsmvKurus: bigint;
  kkdfKurus: bigint;
  taxKurus: bigint;
  installmentKurus: bigint;
  closingKurus: bigint;
}

function oraComputeAmortization(params: {
  principal: string | number;
  installmentCount: number;
  scheduleMethod: LoanScheduleMethod;
  interestType: LoanInterestType;
  annualInterestRatePct: number;
  referenceRatePct?: number | null;
  spreadBps?: number | null;
  bsmvRate?: number;
  kkdfRate?: number;
}) {
  const principalK = oraParseKurus(params.principal);
  const isSpot = params.scheduleMethod === "spot";
  const n = isSpot ? 1 : params.installmentCount;
  const spotMonths = isSpot ? BigInt(Math.max(1, params.installmentCount)) : BI_1;
  const bsmvS12 =
    params.scheduleMethod === "leasing" ? BI_0 : oraParseDecimalScaled12(params.bsmvRate ?? 0.05);
  const kkdfS12 =
    params.scheduleMethod === "leasing" ? BI_0 : oraParseDecimalScaled12(params.kkdfRate ?? 0);

  const effAnnualPctS12 =
    params.interestType === "fixed"
      ? oraParseDecimalScaled12(params.annualInterestRatePct)
      : oraParseDecimalScaled12(params.referenceRatePct ?? params.annualInterestRatePct) +
        oraDivRoundHalfUp(BigInt(params.spreadBps ?? 0) * BI_SCALE_12, BI_100);

  const rMonthlyS12 = oraDivRoundHalfUp(effAnnualPctS12, BI_100 * BI_12);
  const taxMultS12 = BI_SCALE_12 + bsmvS12 + kkdfS12;
  const rEffMonthlyS12 = oraDivRoundHalfUp(rMonthlyS12 * taxMultS12, BI_SCALE_12);

  let fixedAnnuityK = BI_0;
  if ((params.scheduleMethod === "annuity" || params.scheduleMethod === "leasing") && n > 1) {
    if (rEffMonthlyS12 === BI_0) {
      fixedAnnuityK = oraDivRoundHalfUp(principalK, BigInt(n));
    } else {
      const factorS12 = oraPowScaled12(BI_SCALE_12 + rEffMonthlyS12, n);
      const num = principalK * oraDivRoundHalfUp(rEffMonthlyS12 * factorS12, BI_SCALE_12);
      fixedAnnuityK = oraDivRoundHalfUp(num, factorS12 - BI_SCALE_12);
    }
  }

  const equalPrinSliceK =
    params.scheduleMethod === "equal_principal" ? oraDivRoundHalfUp(principalK, BigInt(n)) : BI_0;

  let remainingK = principalK;
  const rows: OraAmortRow[] = [];
  let sumPrinK = BI_0;
  let sumIntK = BI_0;
  let sumBsmvK = BI_0;
  let sumKkdfK = BI_0;
  let sumTaxK = BI_0;
  let sumPayK = BI_0;

  for (let i = 0; i < n; i++) {
    const isLast = i === n - 1;
    const periodRateS12 = isSpot ? rMonthlyS12 * spotMonths : rMonthlyS12;
    const interestK = oraDivRoundHalfUp(remainingK * periodRateS12, BI_SCALE_12);
    const bsmvK = oraDivRoundHalfUp(interestK * bsmvS12, BI_SCALE_12);
    const kkdfK = oraDivRoundHalfUp(interestK * kkdfS12, BI_SCALE_12);
    const taxK = bsmvK + kkdfK;

    let prinSliceK: bigint;
    if (isLast || isSpot) {
      prinSliceK = remainingK;
    } else if (params.scheduleMethod === "equal_principal") {
      prinSliceK = equalPrinSliceK;
    } else {
      const cand = fixedAnnuityK - interestK - taxK;
      prinSliceK = cand > BI_0 ? (cand > remainingK ? remainingK : cand) : BI_0;
    }

    const instK = prinSliceK + interestK + taxK;
    const closeK = remainingK - prinSliceK;
    remainingK = closeK;

    sumPrinK += prinSliceK;
    sumIntK += interestK;
    sumBsmvK += bsmvK;
    sumKkdfK += kkdfK;
    sumTaxK += taxK;
    sumPayK += instK;

    rows.push({
      no: i + 1,
      principalKurus: prinSliceK,
      interestKurus: interestK,
      bsmvKurus: bsmvK,
      kkdfKurus: kkdfK,
      taxKurus: taxK,
      installmentKurus: instK,
      closingKurus: closeK,
    });
  }

  return {
    rows,
    totalPrincipalKurus: sumPrinK,
    totalInterestKurus: sumIntK,
    totalBsmvKurus: sumBsmvK,
    totalKkdfKurus: sumKkdfK,
    totalTaxKurus: sumTaxK,
    totalFinanceCostKurus: sumIntK + sumTaxK,
    totalPaymentKurus: sumPayK,
  };
}

function oraFacilityAdat(params: {
  avgBal: string | number;
  days: number;
  annualRatePct: number;
  bsmvRate: number;
  kkdfRate: number;
}) {
  const avgK = oraParseKurus(params.avgBal);
  const rateBps = BigInt(Math.round(params.annualRatePct * 100)); // 54% -> 5400 bps
  const interestK = oraDivRoundHalfUp(avgK * rateBps * BigInt(params.days), BI_10000 * BI_360);
  const bsmvBps = BigInt(Math.round(params.bsmvRate * 10_000));
  const kkdfBps = BigInt(Math.round(params.kkdfRate * 10_000));
  const bsmvK = oraDivRoundHalfUp(interestK * bsmvBps, BI_10000);
  const kkdfK = oraDivRoundHalfUp(interestK * kkdfBps, BI_10000);
  return {
    interestKurus: interestK,
    bsmvKurus: bsmvK,
    kkdfKurus: kkdfK,
    totalKurus: interestK + bsmvK + kkdfK,
  };
}

function oraRatio4dpOrNull(numKurus: bigint, denKurus: bigint): number | null {
  if (denKurus <= BI_0) return null;
  const scaled = oraDivRoundHalfUp(numKurus * BI_10000, denKurus);
  return Number(scaled) / 10_000;
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) HARCANABİLİR VERİTABANI BAĞLANTISI VE GÜVENLİK MUHAFIZI
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const REQUIRE_DB = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";
const rawDbUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const targetDbName = rawDbUrl ? databaseNameFromUrl(rawDbUrl) : "";
const CAN_RUN_DB = Boolean(rawDbUrl) && isDisposableDatabaseName(targetDbName);

if (REQUIRE_DB && !CAN_RUN_DB) {
  throw new Error(
    `MAS_REQUIRE_DISPOSABLE_DB_TEST=1 aktif ancak geçerli bir harcanabilir DB URL'si verilmedi (bulunan: '${targetDbName || "boş"}').`,
  );
}

const describeDb = CAN_RUN_DB ? describe : describe.skip;

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) BÖLÜM A — FND-08 DİNAMİK ROTA UUID MUHAFIZI, RBAC GÖRÜNÜM KALKANI & SAF ORACLE KONTROLLERİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F3.5 · Bölüm A: FND-08 Dinamik Rota UUID Muhafızı, RBAC Form Kalkanı & Saf BigInt Oracle", () => {
  it("1) FND-08 & RBAC: /finance/loans/[loanId] geçersiz UUID girdilerinde 0 SQL sorgusuyla notFound() fırlatır; salt-okunur rollerde yazma formlarını gizler ve operatör/yöneticide tüm etiketleri korur", async () => {
    expect(isValidFinancingUuid("not-a-uuid")).toBe(false);
    expect(isValidFinancingUuid("12345")).toBe(false);
    expect(isValidFinancingUuid("../new")).toBe(false);
    expect(isValidFinancingUuid("00000000-0000-4000-8000-000000000001")).toBe(true);

    let sqlQueryCount = 0;
    let getPoolCallCount = 0;
    const fakeLoanId = "11111111-2222-4333-8444-555555555555";
    const fakeInstallmentId = "66666666-7777-4888-8999-aaaaaaaaaaaa";

    const spyPool = {
      query: vi.fn(async (sql: string) => {
        sqlQueryCount += 1;
        if (sql.includes("from public.loans l") && sql.includes("where l.id = $1::uuid")) {
          return {
            rows: [
              {
                id: fakeLoanId,
                name: "Test Kredi FND-08",
                principal: "100000.00",
                currency: "TRY",
                loan_kind: "installment",
                interest_type: "fixed",
                bsmv_rate: "0.0500",
                kkdf_rate: "0.0000",
                term_months: 12,
                installment_count: 12,
                first_payment_date: "2026-12-15",
                installment_amount: "10500.00",
                total_payment: "126000.00",
                total_finance_cost: "26000.00",
                applied_rate: "0.0400",
                monthly_cost_rate: "0.0420",
                source_workbook_id: null,
                source_sheet_id: null,
                installments_loaded: 1,
                paid_count: 0,
                remaining_count: 1,
                remaining_amount: "10500.00",
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("from public.loan_installments where loan_id=$1")) {
          return {
            rows: [
              {
                id: fakeInstallmentId,
                no: 1,
                due_date: "2026-12-15",
                amount: "10500.00",
                principal: "6300.00",
                interest: "4000.00",
                tax: "200.00",
                bsmv: "200.00",
                kkdf: "0.00",
                status: "planned",
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as Pool;

    expect(await loadLoanById(spyPool, "not-a-uuid")).toBeNull();
    expect(await loadLoanInstallments(spyPool, "../new")).toEqual([]);
    expect(sqlQueryCount).toBe(0);

    const guardSpy = vi.spyOn(routeGuardMod, "requireRouteAccess").mockResolvedValue(null);
    const getPoolSpy = vi.spyOn(dbMod, "getPool").mockImplementation(() => {
      getPoolCallCount += 1;
      return spyPool;
    });
    const userSpy = vi.spyOn(authMod, "getRequestUser");

    try {
      for (const badId of ["not-a-uuid", "12345", "../new", "00000000-0000-0000-0000-zzzzzzzzzzzz"]) {
        userSpy.mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000010",
          username: "operator",
          displayName: "Operator",
          role: "finance_operator",
        });
        await expect(
          LoanDetailPage({ params: Promise.resolve({ loanId: badId }) }),
        ).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
      }
      expect(getPoolCallCount).toBe(0);
      expect(sqlQueryCount).toBe(0);

      // Geçerli biçimli ancak veritabanında bulunmayan UUID -> notFound()
      const emptyPool = {
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      } as unknown as Pool;
      getPoolSpy.mockImplementationOnce(() => emptyPool);
      await expect(
        LoanDetailPage({
          params: Promise.resolve({ loanId: "99999999-9999-4999-8999-999999999999" }),
        }),
      ).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);

      // Salt okunur roller (viewer, finance_approver) taksit ödeme formunu ("ödendi") göremez
      for (const roRole of ["viewer", "finance_approver"] as const) {
        userSpy.mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000020",
          username: roRole,
          displayName: roRole,
          role: roRole,
        });
        const detailJsx = await LoanDetailPage({
          params: Promise.resolve({ loanId: fakeLoanId }),
        });
        const detailHtml = renderToStaticMarkup(detailJsx);
        expect(detailHtml).not.toContain("<form");
        expect(detailHtml).not.toContain(">ödendi</button>");

        const newLoanHtml = renderToStaticMarkup(await NewLoan({ searchParams: Promise.resolve({}) }));
        expect(newLoanHtml).toContain("Salt Okunur Erişim");
        expect(newLoanHtml).not.toContain("<form");

        const newCheckHtml = renderToStaticMarkup(await NewCheck());
        expect(newCheckHtml).toContain("Salt Okunur Erişim");
        expect(newCheckHtml).not.toContain("<form");
      }

      // Yazma yetkili roller (finance_operator, finance_manager, admin) manifest buton etiketlerini birebir görür
      for (const wrRole of ["finance_operator", "finance_manager", "admin"] as const) {
        userSpy.mockResolvedValue({
          id: "00000000-0000-4000-8000-000000000030",
          username: wrRole,
          displayName: wrRole,
          role: wrRole,
        });
        const detailHtml = renderToStaticMarkup(
          await LoanDetailPage({ params: Promise.resolve({ loanId: fakeLoanId }) }),
        );
        expect(detailHtml).toContain("<form");
        expect(detailHtml).toContain(">ödendi</button>");

        const loansListPool = {
          query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
        } as unknown as Pool;
        getPoolSpy.mockImplementationOnce(() => loansListPool);
        const loansPageHtml = renderToStaticMarkup(await LoansPage());
        expect(loansPageHtml).toContain("Yeni kredi");

        const newLoanHtml = renderToStaticMarkup(await NewLoan({ searchParams: Promise.resolve({}) }));
        expect(newLoanHtml).toContain("Krediyi ve Amortisman Planını Oluştur");

        const newCheckHtml = renderToStaticMarkup(await NewCheck());
        expect(newCheckHtml).toContain("Çeki / Senedi Kaydet");
      }
    } finally {
      guardSpy.mockRestore();
      getPoolSpy.mockRestore();
      userSpy.mockRestore();
    }
  });

  it("2) Saf BigInt Oracle: Annuity, Eşit Anapara, Spot, Leasing, TLREF+Spread, BSMV/KKDF, BCH Adat, LTV/Margin-Call, G06 ve DSCR (BLANK != ZERO) kuruşu kuruşuna doğrulanır", () => {
    const oraAnnuity = oraComputeAmortization({
      principal: "300000.00",
      installmentCount: 6,
      scheduleMethod: "annuity",
      interestType: "fixed",
      annualInterestRatePct: 48,
      bsmvRate: 0.05,
      kkdfRate: 0,
    });
    const libAnnuity = generateLoanAmortizationSchedule({
      principal: 300_000,
      installmentCount: 6,
      firstPaymentDate: "2026-12-15",
      scheduleMethod: "annuity",
      interestType: "fixed",
      annualInterestRatePct: 48,
      bsmvRate: 0.05,
      kkdfRate: 0,
    });
    expect(libAnnuity.totalPrincipal).toBe(oraKurusToNumber(oraAnnuity.totalPrincipalKurus));
    expect(libAnnuity.totalInterest).toBe(oraKurusToNumber(oraAnnuity.totalInterestKurus));
    expect(libAnnuity.totalBsmv).toBe(oraKurusToNumber(oraAnnuity.totalBsmvKurus));
    expect(libAnnuity.totalFinanceCost).toBe(oraKurusToNumber(oraAnnuity.totalFinanceCostKurus));
    expect(libAnnuity.totalPayment).toBe(oraKurusToNumber(oraAnnuity.totalPaymentKurus));
    expect(libAnnuity.rows[5]!.closingPrincipal).toBe(0);
    for (let i = 0; i < 6; i++) {
      expect(libAnnuity.rows[i]!.installmentAmount).toBe(
        oraKurusToNumber(oraAnnuity.rows[i]!.installmentKurus),
      );
      expect(libAnnuity.rows[i]!.bsmvComponent).toBe(
        oraKurusToNumber(oraAnnuity.rows[i]!.bsmvKurus),
      );
    }

    const oraFloating = oraComputeAmortization({
      principal: "180000.00",
      installmentCount: 4,
      scheduleMethod: "equal_principal",
      interestType: "floating_tlref",
      annualInterestRatePct: 0,
      referenceRatePct: 45.5,
      spreadBps: 350,
      bsmvRate: 0.05,
      kkdfRate: 0.15,
    });
    const libFloating = generateLoanAmortizationSchedule({
      principal: 180_000,
      installmentCount: 4,
      firstPaymentDate: "2027-01-20",
      scheduleMethod: "equal_principal",
      interestType: "floating_tlref",
      annualInterestRatePct: 0,
      referenceRatePct: 45.5,
      spreadBps: 350,
      bsmvRate: 0.05,
      kkdfRate: 0.15,
    });
    expect(libFloating.effectiveAnnualRatePct).toBe(49);
    expect(libFloating.totalPayment).toBe(oraKurusToNumber(oraFloating.totalPaymentKurus));
    expect(libFloating.totalKkdf).toBe(oraKurusToNumber(oraFloating.totalKkdfKurus));

    const oraSpot = oraComputeAmortization({
      principal: "200000.00",
      installmentCount: 3,
      scheduleMethod: "spot",
      interestType: "fixed",
      annualInterestRatePct: 42,
      bsmvRate: 0.05,
      kkdfRate: 0,
    });
    const libSpot = generateLoanAmortizationSchedule({
      principal: 200_000,
      installmentCount: 3,
      firstPaymentDate: "2027-03-10",
      scheduleMethod: "spot",
      interestType: "fixed",
      annualInterestRatePct: 42,
      bsmvRate: 0.05,
      kkdfRate: 0,
    });
    expect(libSpot.rows).toHaveLength(1);
    expect(libSpot.totalPayment).toBe(oraKurusToNumber(oraSpot.totalPaymentKurus));

    const libLeasing = generateLoanAmortizationSchedule({
      principal: 150_000,
      installmentCount: 5,
      firstPaymentDate: "2027-02-01",
      scheduleMethod: "leasing",
      interestType: "fixed",
      annualInterestRatePct: 36,
      bsmvRate: 0.05,
      kkdfRate: 0.15,
    });
    expect(libLeasing.totalBsmv).toBe(0);
    expect(libLeasing.totalKkdf).toBe(0);

    const oraAdat = oraFacilityAdat({
      avgBal: "900000.00",
      days: 28,
      annualRatePct: 54,
      bsmvRate: 0.05,
      kkdfRate: 0,
    });
    const libAdat = calculateFacilityAdatAccrual({
      averageUtilizedBalance: 900_000,
      daysInPeriod: 28,
      annualRatePct: 54,
      bsmvRate: 0.05,
      kkdfRate: 0,
    });
    expect(libAdat.interestAmount).toBe(oraKurusToNumber(oraAdat.interestKurus));
    expect(libAdat.bsmvAmount).toBe(oraKurusToNumber(oraAdat.bsmvKurus));
    expect(libAdat.totalCharge).toBe(oraKurusToNumber(oraAdat.totalKurus));
    expect(calculateGuaranteeQuarterlyCommission(600_000, 0.02)).toBe(
      oraKurusToNumber(oraDivRoundHalfUp(oraParseKurus("600000.00") * BigInt(200), BI_10000 * BI_4)),
    );

    const headroom = evaluateFacilityHeadroomAndCollateral({
      limitAmount: 500_000,
      movements: [{ amount: 450_000, currency: "TRY" }, { amount: 20_000, currency: "USD" }],
      facilityCurrency: "TRY",
      collaterals: [{ valueAmount: 500_000, currency: "TRY", ltvRatio: 0.8 }],
    });
    expect(headroom.drawnAmount).toBe(450_000);
    expect(headroom.foreignMovementCount).toBe(1);
    expect(headroom.headroomState).toBe("near_limit");
    expect(headroom.borrowingBaseLtvAmount).toBe(400_000);
    expect(headroom.marginCallRequired).toBe(true);
    expect(headroom.collateralShortfallAmount).toBe(50_000);

    const zeroDebtWin = computeCashDscrWindow({
      horizon: "forward_3m",
      label: "Gelecek 3 Ay",
      periodStart: "2026-12-01",
      periodEnd: "2027-03-01",
      operationalInflows: [250_000, null],
      operationalOutflowsBeforeDebtService: [100_000],
      installments: [],
    });
    expect(zeroDebtWin.cfads).toBe(150_000);
    expect(zeroDebtWin.totalDebtService).toBe(0);
    expect(zeroDebtWin.dscr).toBeNull();
    expect(zeroDebtWin.confidence).toBe("partial_confidence");
    expect(zeroDebtWin.unknownComponentCount).toBe(1);

    const activeDscrWin = computeCashDscrWindow({
      horizon: "forward_12m",
      label: "Gelecek 12 Ay",
      periodStart: "2026-12-01",
      periodEnd: "2027-12-01",
      operationalInflows: [500_000],
      operationalOutflowsBeforeDebtService: [248_000],
      installments: [
        {
          amount: 200_000,
          principalComponent: 150_000,
          interestComponent: 47_619.05,
          taxComponentBsmvKkdf: 2_380.95,
        },
      ],
    });
    expect(activeDscrWin.dscr).toBe(
      oraRatio4dpOrNull(oraParseKurus("252000.00"), oraParseKurus("200000.00")),
    );
    const dscrWarn = evaluateCovenantThreshold({
      comparison: ">=",
      thresholdValue: 1.2,
      measuredValue: activeDscrWin.dscr,
      covenantType: "dscr",
    });
    expect(dscrWarn.state).toBe("warning");
    expect(dscrWarn.headroomPct).toBe(5);

    const negEbitdaBreach = evaluateCovenantThreshold({
      comparison: "<=",
      thresholdValue: 3.5,
      measuredValue: null,
      covenantType: "ebitda_multiple",
      netDebt: 400_000,
      managementEbitda: -25_000,
    });
    expect(negEbitdaBreach.state).toBe("breached");

    const nullNotTested = evaluateCovenantThreshold({
      comparison: ">=",
      thresholdValue: 1.2,
      measuredValue: null,
      covenantType: "dscr",
    });
    expect(nullNotTested.state).toBe("not_tested");

    const g06Items = [
      { id: "c-try", dueDate: "2026-12-03", amount: 200, currency: "TRY", direction: "outflow" as const, kind: "check" as const, label: "TRY Çek" },
      { id: "c-usd", dueDate: "2026-12-04", amount: 100, currency: "USD", direction: "outflow" as const, kind: "loan_installment" as const, label: "USD Taksit" },
    ];
    const [w7NoFx] = maturityWindows(g06Items, "2026-12-01", [7]);
    expect(w7NoFx!.knownOutflow).toBe(200);
    expect(w7NoFx!.missingFxCurrencies).toEqual(["USD"]);
    const [w7Fx] = maturityWindows(g06Items, "2026-12-01", [7], { USD: 34.5 });
    expect(w7Fx!.knownOutflow).toBe(3650);

    const expNoFx = exposureBy(
      [
        { key: "GARANTİ", amount: 100_000, currency: "TRY", direction: "outflow" },
        { key: "İŞ BANKASI", amount: 10_000, currency: "USD", direction: "outflow" },
      ],
      0.4,
    );
    expect(expNoFx.knownTotal).toBe(100_000);
    expect(expNoFx.missingFxCurrencies).toEqual(["USD"]);
    expect(
      utilization(500_000, [{ amount: 100_000, currency: "TRY" }, { amount: 50_000, currency: "EUR" }], "TRY")
        .drawnAmount,
    ).toBe(100_000);
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 4) BÖLÜM B — CANLI HARCANABİLİR PG16 (`mas_radar_f35_verify`) UÇTAN UCA DOĞRULAMA SÜİTİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const RESET_TABLES = [
  "management_journal_lines",
  "management_journal_entries",
  "facility_interest_accruals",
  "letter_of_guarantees",
  "facility_movements",
  "facility_drawdowns",
  "covenant_records",
  "collateral_records",
  "check_events",
  "check_bordros",
  "checks",
  "loan_installments",
  "loans",
  "credit_facilities",
  "invoice_allocations",
  "promise_to_pay",
  "invoice_lines",
  "invoices",
  "payment_instances",
  "payments",
  "bank_transactions",
  "bank_accounts",
  "cash_accounts",
  "fx_rate_snapshots",
  "control_alerts",
  "mapping_reviews",
  "import_rows",
  "source_sheets",
  "source_workbooks",
  "cashflow_lines",
  "cashflow_months",
  "accounting_periods",
  "ibans",
  "iban_change_events",
  "parties",
] as const;

describeDb("F3.5 · Bölüm B: Canlı PG16 Bordro, Rücu, Fiziksel İnceleme, Kredi Paritesi, Limit, DSCR, Dönem Kilidi & RLS", () => {
  let pool: Pool;
  let adminUserId: string;
  let managerUserId: string;
  let operatorUserId: string;
  let approverUserId: string;
  let viewerUserId: string;

  async function resetDomainTables(): Promise<void> {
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
             if to_regclass('public.' || v_tbl) is not null then
               execute format('select exists (select 1 from public.%I limit 1)', v_tbl) into v_has_rows;
               if v_has_rows then
                 execute format('delete from public.%I', v_tbl);
               end if;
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

  async function createPartyId(input: {
    name: string;
    partyType: "customer" | "vendor" | "lender" | "bank" | "other";
    taxNumber?: string;
    creditLimit?: number;
  }): Promise<string> {
    const mappedType =
      input.partyType === "lender"
        ? "bank"
        : input.partyType === "other"
          ? "company"
          : input.partyType;
    const res = await createCounterparty(
      pool,
      {
        name: input.name,
        partyType: mappedType,
        countryCode: "TR",
        taxNumber: input.taxNumber,
        creditLimit: input.creditLimit,
      },
      operatorUserId,
    );
    return res.partyId;
  }

  async function createOpenInvoiceId(input: {
    direction: "sales" | "purchase";
    invoiceNo: string;
    partyId: string;
    issueDate: string;
    dueDate: string;
    currency?: string;
    grossAmount: number;
  }): Promise<string> {
    const inv = await createInvoice(
      pool,
      {
        direction: input.direction,
        invoiceNo: input.invoiceNo,
        partyId: input.partyId,
        issueDate: input.issueDate,
        dueDate: input.dueDate,
        currency: input.currency ?? "TRY",
        lines: [
          {
            description: `${input.invoiceNo} kalemi`,
            quantity: 1,
            unitPrice: input.grossAmount,
            taxRate: 0,
          },
        ],
      },
      operatorUserId,
    );
    await changeInvoiceStatus(pool, { invoiceId: inv.invoiceId, status: "open" }, operatorUserId);
    return inv.invoiceId;
  }

  async function postManualJournal(spec: PostJournalEntrySpec): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await postJournalEntryWithClient(client, spec, operatorUserId);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: rawDbUrl, max: 6 });

    const roleSeeds: Array<{ username: string; displayName: string; role: AppRole }> = [
      { username: "f35_admin", displayName: "F35 Admin", role: "admin" },
      { username: "f35_manager", displayName: "F35 Finance Manager", role: "finance_manager" },
      { username: "f35_operator", displayName: "F35 Finance Operator", role: "finance_operator" },
      { username: "f35_approver", displayName: "F35 Finance Approver", role: "finance_approver" },
      { username: "f35_viewer", displayName: "F35 Viewer", role: "viewer" },
    ];

    const ids: Record<string, string> = {};
    for (const u of roleSeeds) {
      const r = await pool.query<{ id: string }>(
        `insert into public.users (username, display_name, password_hash, role, is_active)
         values ($1, $2, 'argon2$f35$synthetic', $3, true)
         on conflict (username) do update set role = excluded.role, is_active = true
         returning id::text as id`,
        [u.username, u.displayName, u.role],
      );
      ids[u.role] = r.rows[0]!.id;
    }
    adminUserId = ids.admin!;
    managerUserId = ids.finance_manager!;
    operatorUserId = ids.finance_operator!;
    approverUserId = ids.finance_approver!;
    viewerUserId = ids.viewer!;
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  it(
    "3) Çek & Senet Bordro Yaşam Döngüsü, Ciro Karşılıksız Rücu (320 Yeniden Açılış + 900/901 Nazım + P0 Uyarı), Faktoring (780), Teminat LTV, Faz 44 Çift Sayım Kalkanı ve İptal",
    async () => {
      await resetDomainTables();

      const customerId = await createPartyId({
        name: "Anadolu Çelik Sanayi A.Ş.",
        partyType: "customer",
        taxNumber: "6120000008",
      });
      const vendorId = await createPartyId({
        name: "Marmara Rulman Ticaret Ltd.",
        partyType: "vendor",
        taxNumber: "1234567899",
      });
      const bankPartyId = await createPartyId({
        name: "Garanti BBVA Kurumsal",
        partyType: "bank",
      });
      const tryBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "Garanti TRY Ticari Vadesiz",
          kind: "bank",
          currency: "TRY",
          openingBalance: 500_000,
          openingBalanceDate: "2026-11-01",
          bankName: "Garanti BBVA",
        },
        operatorUserId,
      );
      const tryFacilityId = await createFacility(
        pool,
        {
          name: "Garanti TRY Teminat Karşılığı Rotatif Limit",
          lenderPartyId: bankPartyId,
          facilityType: "revolving",
          limitAmount: 1_000_000,
          currency: "TRY",
          startDate: "2026-01-01",
          expiryDate: "2027-12-31",
        },
        operatorUserId,
      );

      const salesInvId = await createOpenInvoiceId({
        direction: "sales",
        invoiceNo: "SAT-F35-001",
        partyId: customerId,
        issueDate: "2026-11-10",
        dueDate: "2026-12-20",
        grossAmount: 30_000,
      });
      const promiseId = await createPromise(
        pool,
        {
          partyId: customerId,
          invoiceId: salesInvId,
          promisedDate: "2026-12-20",
          promisedAmount: 30_000,
          currency: "TRY",
          channel: "phone",
        },
        operatorUserId,
      );

      const purchInvEndorseId = await createOpenInvoiceId({
        direction: "purchase",
        invoiceNo: "ALIS-F35-001",
        partyId: vendorId,
        issueDate: "2026-11-12",
        dueDate: "2026-12-22",
        grossAmount: 30_000,
      });
      const purchInvOwnCheckId = await createOpenInvoiceId({
        direction: "purchase",
        invoiceNo: "ALIS-F35-002",
        partyId: vendorId,
        issueDate: "2026-11-14",
        dueDate: "2026-12-24",
        grossAmount: 20_000,
      });
      const purchInvPendingId = await createOpenInvoiceId({
        direction: "purchase",
        invoiceNo: "ALIS-F35-PENDING",
        partyId: vendorId,
        issueDate: "2026-11-15",
        dueDate: "2026-12-25",
        grossAmount: 12_000,
      });
      await pool.query(
        `update public.invoices set approval_status = 'pending_approval' where id = $1::uuid`,
        [purchInvPendingId],
      );

      // 3A. Müşteri çeki #1 (30.000 TRY) -> satış faturasını kapatır, sözü 'kept' yapar, 101.01 / 120 fişi keser
      const chk1 = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "inflow",
          maturityDate: "2026-12-28",
          issueDate: "2026-11-20",
          issuePlace: "İstanbul",
          drawerTaxNo: "6120000008",
          serialNo: "CHK-F35-0001",
          amount: 30_000,
          currency: "TRY",
          partyId: customerId,
          bankPartyId,
          settledInvoiceId: salesInvId,
        },
        operatorUserId,
      );
      const salesAfterReceipt = await pool.query<{ status: string; allocated_amount: string }>(
        `select status, allocated_amount::text from public.invoices where id = $1::uuid`,
        [salesInvId],
      );
      expect(salesAfterReceipt.rows[0]).toEqual({ status: "paid", allocated_amount: "30000.00" });

      const promAfterReceipt = await pool.query<{ status: string }>(
        `select status from public.promise_to_pay where id = $1::uuid`,
        [promiseId],
      );
      expect(promAfterReceipt.rows[0]?.status).toBe("kept");

      // Faz 44 Çift Sayım Kalkanı
      const lfPortfolio = await pool.query<{ source_kind: string; amount_signed: string }>(
        `select source_kind, amount_signed::text
           from public.liquidity_forecast_daily
          where source_id in ($1::uuid, $2::uuid)`,
        [chk1.checkId, salesInvId],
      );
      expect(lfPortfolio.rows).toEqual([{ source_kind: "check", amount_signed: "30000.00" }]);

      // Maker-checker bekleyen alış faturasına ciro reddedilmelidir
      await expect(
        executeCheckBordroTransition(
          pool,
          {
            operation: "endorse_to_vendor",
            checkIds: [chk1.checkId],
            bordroDate: "2026-11-22",
            targetInvoiceId: purchInvPendingId,
          },
          operatorUserId,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 3B. Müşteri çeki #1 -> Tedarikçiye ciro (320 / 101.01 + 900 / 901 nazım rücu riski)
      const endorseRes = await executeCheckBordroTransition(
        pool,
        {
          operation: "endorse_to_vendor",
          checkIds: [chk1.checkId],
          bordroDate: "2026-11-22",
          targetInvoiceId: purchInvEndorseId,
        },
        operatorUserId,
      );
      expect(endorseRes.nextStatus).toBe("endorsed_to_vendor");
      expect(endorseRes.settledAllocationIds).toHaveLength(1);

      const lfEndorsed = await pool.query(
        `select source_kind from public.liquidity_forecast_daily where source_id in ($1::uuid, $2::uuid)`,
        [chk1.checkId, purchInvEndorseId],
      );
      expect(lfEndorsed.rowCount).toBe(0);

      const summaryEndorsed = await loadCheckPortfolioSummary(pool);
      const trySumEndorsed = summaryEndorsed.find((s) => s.currency === "TRY")!;
      expect(trySumEndorsed.contingentRecourseAmount).toBe(30_000);

      const nazimEndorse = await pool.query<{ account_code: string; debit_try: string; credit_try: string }>(
        `select a.code as account_code, l.debit_try::text, l.credit_try::text
           from public.management_journal_lines l
           join public.management_journal_entries e on e.id = l.entry_id
           join public.management_accounts a on a.id = l.account_id
          where e.source_type = 'check_bordro' and e.source_id = $1::uuid
          order by a.code`,
        [endorseRes.bordroId],
      );
      expect(nazimEndorse.rows).toEqual([
        { account_code: "101.01", debit_try: "0.00", credit_try: "30000.00" },
        { account_code: "320", debit_try: "30000.00", credit_try: "0.00" },
        { account_code: "900", debit_try: "30000.00", credit_try: "0.00" },
        { account_code: "901", debit_try: "0.00", credit_try: "30000.00" },
      ]);

      // 3C. Ciro edilen çek vadesinde KARŞILIKSIZ (bounced / rücu) -> Alış faturası yeniden 'open' olur, 120/320 + 901/900 kesilir, P0 uyarı üretilir!
      const bounceRes = await executeCheckBordroTransition(
        pool,
        {
          operation: "mark_bounced",
          checkIds: [chk1.checkId],
          bordroDate: "2026-12-28",
        },
        operatorUserId,
      );
      expect(bounceRes.nextStatus).toBe("bounced");
      expect(bounceRes.reversedAllocationIds).toHaveLength(2);
      expect(bounceRes.raisedAlertIds).toHaveLength(1);

      const purchAfterBounce = await pool.query<{ status: string; allocated_amount: string }>(
        `select status, allocated_amount::text from public.invoices where id = $1::uuid`,
        [purchInvEndorseId],
      );
      expect(purchAfterBounce.rows[0]).toEqual({ status: "open", allocated_amount: "0.00" });

      const salesAfterBounce = await pool.query<{ status: string; allocated_amount: string }>(
        `select status, allocated_amount::text from public.invoices where id = $1::uuid`,
        [salesInvId],
      );
      expect(salesAfterBounce.rows[0]).toEqual({ status: "open", allocated_amount: "0.00" });

      const recourseAlert = await pool.query<{ check_code: string; severity: string; status: string }>(
        `select check_code, severity, status from public.control_alerts where id = $1::uuid`,
        [bounceRes.raisedAlertIds[0]],
      );
      expect(recourseAlert.rows[0]).toEqual({
        check_code: "endorsed_check_bounced_recourse",
        severity: "critical",
        status: "open",
      });

      const bounceJeLines = await pool.query<{ account_code: string; debit_try: string; credit_try: string }>(
        `select a.code as account_code, l.debit_try::text, l.credit_try::text
           from public.management_journal_lines l
           join public.management_journal_entries e on e.id = l.entry_id
           join public.management_accounts a on a.id = l.account_id
          where e.source_type = 'check_bordro' and e.source_id = $1::uuid
          order by a.code`,
        [bounceRes.bordroId],
      );
      expect(bounceJeLines.rows).toEqual([
        { account_code: "120", debit_try: "30000.00", credit_try: "0.00" },
        { account_code: "320", debit_try: "0.00", credit_try: "30000.00" },
        { account_code: "900", debit_try: "0.00", credit_try: "30000.00" },
        { account_code: "901", debit_try: "30000.00", credit_try: "0.00" },
      ]);

      // 3D. Müşteri çeki #2 (40.000 TRY): Portföy -> Banka Teminat (%80 LTV = 32.000 TRY) -> Banka Tahsil -> Faktoring (1.500 TRY komisyon)
      const chk2 = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "inflow",
          maturityDate: "2027-01-15",
          issueDate: "2026-11-21",
          serialNo: "CHK-F35-0002",
          amount: 40_000,
          currency: "TRY",
          partyId: customerId,
          bankPartyId,
        },
        operatorUserId,
      );
      const pledgeRes = await executeCheckBordroTransition(
        pool,
        {
          operation: "pledge_to_bank_collateral",
          checkIds: [chk2.checkId],
          bordroDate: "2026-11-23",
          targetFacilityId: tryFacilityId,
          ltvRatio: 0.8,
        },
        operatorUserId,
      );
      expect(pledgeRes.createdCollateralIds).toHaveLength(1);
      const sumCol = (await loadCheckPortfolioSummary(pool)).find((s) => s.currency === "TRY")!;
      expect(sumCol.inCollateralAmount).toBe(40_000);
      expect(sumCol.collateralBorrowingValue).toBe(32_000);

      const colToCollRes = await executeCheckBordroTransition(
        pool,
        {
          operation: "send_to_bank_collection",
          checkIds: [chk2.checkId],
          bordroDate: "2026-11-25",
          targetBankAccountId: tryBank.cashAccountId,
        },
        operatorUserId,
      );
      expect(colToCollRes.releasedCollateralIds).toEqual(pledgeRes.createdCollateralIds);

      const factorRes = await executeCheckBordroTransition(
        pool,
        {
          operation: "factor_checks",
          checkIds: [chk2.checkId],
          bordroDate: "2026-11-26",
          targetBankAccountId: tryBank.cashAccountId,
          discountFeeAmount: 1_500,
        },
        operatorUserId,
      );
      expect(factorRes.nextStatus).toBe("cleared");
      const factorBankTx = await pool.query<{ amount: string }>(
        `select amount::text from public.bank_transactions where matched_entity_table = 'checks' and matched_entity_id = $1::uuid`,
        [chk2.checkId],
      );
      expect(factorBankTx.rows[0]?.amount).toBe("38500.00");

      // 3E. Kendi keşide çekimiz #3 (20.000 TRY) -> Alış faturasını kapatır -> cancelCheck ile fatura 'open' olur ve 103 yevmiyesi storno edilir!
      const chkOwnCancel = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "outflow",
          maturityDate: "2027-01-20",
          issueDate: "2026-11-24",
          serialNo: "OWN-F35-0003",
          amount: 20_000,
          currency: "TRY",
          partyId: vendorId,
          settledInvoiceId: purchInvOwnCheckId,
        },
        operatorUserId,
      );
      const purchPaidByOwn = await pool.query<{ status: string }>(
        `select status from public.invoices where id = $1::uuid`,
        [purchInvOwnCheckId],
      );
      expect(purchPaidByOwn.rows[0]?.status).toBe("paid");

      await cancelCheck(pool, chkOwnCancel.checkId, "Sözleşme revizyonu nedeniyle çek iade alındı", operatorUserId);

      const purchReopened = await pool.query<{ status: string; allocated_amount: string }>(
        `select status, allocated_amount::text from public.invoices where id = $1::uuid`,
        [purchInvOwnCheckId],
      );
      expect(purchReopened.rows[0]).toEqual({ status: "open", allocated_amount: "0.00" });

      const ownCheckNet103 = await pool.query<{ net_103: string }>(
        `select coalesce(sum(l.credit_try - l.debit_try), 0)::numeric(14,2)::text as net_103
           from public.management_journal_lines l
           join public.management_journal_entries e on e.id = l.entry_id
           join public.management_accounts a on a.id = l.account_id
          where a.code = '103'
            and e.status in ('posted', 'reversed')`,
      );
      expect(ownCheckNet103.rows[0]?.net_103).toBe("0.00");

      // 3F. Bilinmeyen ('unknown') çek sınıflandırması & Emre muharrer senet (321) ödemesi
      const unkIns = await pool.query<{ id: string }>(
        `insert into public.checks (maturity_date, serial_no, amount, currency, direction, status, legal_entity_id)
         values ('2027-01-25', 'UNK-F35-01', 8000, 'TRY', 'unknown', 'unknown',
                 (select id from public.legal_entities where is_default = true limit 1))
         returning id::text as id`,
      );
      await classifyUnknownCheck(pool, unkIns.rows[0]!.id, "in_portfolio", operatorUserId);
      const unkAfter = await pool.query<{ status: string; direction: string; signed_amount: string }>(
        `select status, direction, signed_amount::text from public.checks where id = $1::uuid`,
        [unkIns.rows[0]!.id],
      );
      expect(unkAfter.rows[0]).toEqual({
        status: "in_portfolio",
        direction: "inflow",
        signed_amount: "8000.00",
      });

      const ownNote = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "promissory_note",
          direction: "outflow",
          maturityDate: "2027-01-28",
          issueDate: "2026-11-26",
          serialNo: "SNT-F35-0004",
          amount: 15_000,
          currency: "TRY",
          partyId: vendorId,
        },
        operatorUserId,
      );
      const clearNote = await executeCheckBordroTransition(
        pool,
        {
          operation: "mark_cleared",
          checkIds: [ownNote.checkId],
          bordroDate: "2027-01-28",
          targetBankAccountId: tryBank.cashAccountId,
        },
        operatorUserId,
      );
      expect(clearNote.nextStatus).toBe("cleared");
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "4) Fiziksel Belge Seri / Vade / Tutar Uyuşmazlığı ve Mükerrer Çek İncelemesi (Flag, Never Mutate)",
    async () => {
      await resetDomainTables();

      const customerId = await createPartyId({
        name: "Ege Tekstil A.Ş.",
        partyType: "customer",
        taxNumber: "6120000008",
      });
      const bankPartyId = await createPartyId({
        name: "Akbank Ticari",
        partyType: "bank",
      });

      const wbRes = await pool.query<{ id: string }>(
        `insert into public.source_workbooks (original_filename, file_sha256, imported_by, status)
         values ('f35-cek-import.xlsx', 'sha256-f35-physical-test', $1::uuid, 'mapped')
         returning id::text as id`,
        [operatorUserId],
      );
      const workbookId = wbRes.rows[0]!.id;
      const shRes = await pool.query<{ id: string }>(
        `insert into public.source_sheets (workbook_id, sheet_name, sheet_index, detected_type, row_count)
         values ($1::uuid, '02_CEKLER', 1, 'checks', 1)
         returning id::text as id`,
        [workbookId],
      );
      const sheetId = shRes.rows[0]!.id;
      const irRes = await pool.query<{ id: string }>(
        `insert into public.import_rows (workbook_id, sheet_id, row_index, row_json, row_hash, mapping_status)
         values ($1::uuid, $2::uuid, 2, '{"A":"2027-02-10","B":"SR-99001","C":25000}'::jsonb, 'hash-row-2', 'mapped')
         returning id::text as id`,
        [workbookId, sheetId],
      );
      const importRowId = irRes.rows[0]!.id;

      const importedChkRes = await pool.query<{ id: string }>(
        `insert into public.checks
           (source_workbook_id, source_sheet_id, source_row_id, maturity_date, serial_no,
            payer_party_id, bank_party_id, counterparty_label, drawer_tax_no,
            amount, signed_amount, currency, direction, status, legal_entity_id)
         values ($1::uuid, $2::uuid, $3::uuid, '2027-02-10', 'SR-99001',
                 $4::uuid, $5::uuid, 'Ege Tekstil A.Ş.', '6120000008',
                 25000.00, 25000.00, 'TRY', 'inflow', 'in_portfolio',
                 (select id from public.legal_entities where is_default = true limit 1))
         returning id::text as id`,
        [workbookId, sheetId, importRowId, customerId, bankPartyId],
      );
      const importedCheckId = importedChkRes.rows[0]!.id;

      const inspection = await inspectCheckPhysicalDocument(
        pool,
        {
          checkId: importedCheckId,
          physicalSerialNo: "SR-99009-FARKLI",
          physicalMaturityDate: "2027-02-18",
          physicalAmount: 25_750,
          physicalCurrency: "TRY",
          physicalDrawerTaxNo: "6120000008",
          notes: "Kasa sayımında fiziksel çek kupürü kontrol edildi",
        },
        operatorUserId,
      );

      expect(inspection.matched).toBe(false);
      expect(inspection.discrepancies).toEqual([
        { field: "serialNo", recorded: "SR-99001", physical: "SR-99009-FARKLI" },
        { field: "maturityDate", recorded: "2027-02-10", physical: "2027-02-18" },
        { field: "amount", recorded: 25_000, physical: 25_750 },
      ]);
      expect(inspection.mismatchAlertId).not.toBeNull();
      expect(inspection.mappingReviewId).not.toBeNull();

      const storedAfter = await pool.query<{
        serial_no: string;
        maturity_date: string;
        amount: string;
      }>(
        `select serial_no, to_char(maturity_date, 'YYYY-MM-DD') as maturity_date, amount::text
           from public.checks
          where id = $1::uuid`,
        [importedCheckId],
      );
      expect(storedAfter.rows[0]).toEqual({
        serial_no: "SR-99001",
        maturity_date: "2027-02-10",
        amount: "25000.00",
      });

      const mrCheck = await pool.query<{ issue_type: string; status: string }>(
        `select issue_type, status from public.mapping_reviews where id = $1::uuid`,
        [inspection.mappingReviewId],
      );
      expect(mrCheck.rows[0]).toEqual({ issue_type: "physical_check_mismatch", status: "open" });

      const caCheck = await pool.query<{ check_code: string; status: string }>(
        `select check_code, status from public.control_alerts where id = $1::uuid`,
        [inspection.mismatchAlertId],
      );
      expect(caCheck.rows[0]).toEqual({ check_code: "physical_check_mismatch", status: "open" });

      const dupCreate = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "inflow",
          maturityDate: "2027-02-11",
          issueDate: "2026-11-28",
          drawerTaxNo: "6120000008",
          serialNo: "SR-99001",
          amount: 25_000,
          currency: "TRY",
          partyId: customerId,
          bankPartyId,
        },
        operatorUserId,
      );
      expect(dupCreate.duplicateAlertId).toBeTruthy();

      const dupView = await pool.query(
        `select check_id, duplicate_of_check_id from public.control_duplicate_checks`,
      );
      expect(dupView.rowCount).toBeGreaterThanOrEqual(1);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "5) Kredi/Leasing Amortismanı, Kısmi & Tam Taksit Ödemesi ve Çapraz Yüzey Kuruş Paritesi (/finance/loans == /finance/maturities == Aylık == 13 Haftalık)",
    async () => {
      await resetDomainTables();

      const asOfIso = "2027-03-01";
      await recordRate(
        pool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rateDate: "2027-02-28", rate: 34.5, source: "tcmb" },
        operatorUserId,
      );

      const lenderId = await createPartyId({
        name: "İş Bankası Kurumsal Şube",
        partyType: "lender",
      });
      const customerId = await createPartyId({
        name: "Trakya Ambalaj A.Ş.",
        partyType: "customer",
      });
      const vendorId = await createPartyId({
        name: "Bursa Çelik Tedarik A.Ş.",
        partyType: "vendor",
      });

      const tryBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "İş Bankası TRY Kredi Hesabı",
          kind: "bank",
          currency: "TRY",
          openingBalance: 400_000,
          openingBalanceDate: "2027-02-01",
          bankName: "İş Bankası",
        },
        operatorUserId,
      );
      const usdBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "İş Bankası USD Hesabı",
          kind: "bank",
          currency: "USD",
          openingBalance: 50_000,
          openingBalanceDate: "2027-02-01",
          bankName: "İş Bankası",
        },
        operatorUserId,
      );

      const tryLoan = await createLoanWithAmortization(
        pool,
        {
          name: "İş Bankası CNC Yatırım Kredisi",
          lenderPartyId: lenderId,
          currency: "TRY",
          loanKind: "installment",
          scheduleMethod: "annuity",
          interestType: "fixed",
          principal: 120_000,
          installmentCount: 3,
          disbursementDate: "2027-02-15",
          firstPaymentDate: "2027-03-15",
          annualInterestRatePct: 48,
          bsmvRate: 0.05,
          kkdfRate: 0,
          disbursementAccountId: tryBank.cashAccountId,
        },
        operatorUserId,
      );
      expect(tryLoan.installmentsCreated).toBe(3);
      expect(tryLoan.openingJournalEntryId).toBeTruthy();

      const tryLease = await createLoanWithAmortization(
        pool,
        {
          name: "İş Leasing Lazer Kesim Hattı",
          lenderPartyId: lenderId,
          currency: "TRY",
          loanKind: "leasing",
          scheduleMethod: "leasing",
          interestType: "fixed",
          principal: 60_000,
          installmentCount: 2,
          disbursementDate: "2027-02-20",
          firstPaymentDate: "2027-03-20",
          annualInterestRatePct: 36,
          bsmvRate: 0,
          kkdfRate: 0,
        },
        operatorUserId,
      );
      expect(tryLease.openingJournalEntryId).toBeTruthy();

      const usdLoan = await createLoanWithAmortization(
        pool,
        {
          name: "Exim/USD SOFR İhracat Kredisi",
          lenderPartyId: lenderId,
          currency: "USD",
          loanKind: "installment",
          scheduleMethod: "equal_principal",
          interestType: "floating_sofr",
          principal: 12_000,
          installmentCount: 2,
          disbursementDate: "2027-02-18",
          firstPaymentDate: "2027-03-18",
          annualInterestRatePct: 0,
          referenceRatePct: 5.0,
          spreadBps: 250,
          bsmvRate: 0,
          kkdfRate: 0,
          disbursementAccountId: usdBank.cashAccountId,
        },
        operatorUserId,
      );

      const tryLoanInsts = await loadLoanInstallments(pool, tryLoan.loanId);
      const leaseInsts = await loadLoanInstallments(pool, tryLease.loanId);
      const usdLoanInsts = await loadLoanInstallments(pool, usdLoan.loanId);

      const partialRes = await recordPartialLoanInstallment(
        pool,
        tryLoanInsts[0]!.id,
        15_000,
        "2027-03-02T10:00:00Z",
        operatorUserId,
        { cashAccountId: tryBank.cashAccountId },
      );
      expect(partialRes.status).toBe("partial");
      expect(partialRes.paidAmount).toBe(15_000);

      await markInstallmentPaid(
        pool,
        leaseInsts[0]!.id,
        "2027-03-02T11:00:00Z",
        operatorUserId,
        { cashAccountId: tryBank.cashAccountId },
      );

      await cancelLoanInstallment(
        pool,
        tryLoanInsts[2]!.id,
        "Erken anapara mahsubu nedeniyle son taksit iptal edildi",
        operatorUserId,
      );

      await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "inflow",
          maturityDate: "2027-03-25",
          issueDate: "2027-02-25",
          serialNo: "PAR-TRY-IN-01",
          amount: 25_000,
          currency: "TRY",
          partyId: customerId,
        },
        operatorUserId,
      );
      await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "outflow",
          maturityDate: "2027-04-10",
          issueDate: "2027-02-25",
          serialNo: "PAR-TRY-OUT-01",
          amount: 18_000,
          currency: "TRY",
          partyId: vendorId,
        },
        operatorUserId,
      );
      await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "outflow",
          maturityDate: "2027-04-12",
          issueDate: "2027-02-25",
          serialNo: "PAR-USD-OUT-01",
          amount: 2_000,
          currency: "USD",
          partyId: vendorId,
        },
        operatorUserId,
      );

      const oraTrySchedule = oraComputeAmortization({
        principal: "120000.00",
        installmentCount: 3,
        scheduleMethod: "annuity",
        interestType: "fixed",
        annualInterestRatePct: 48,
        bsmvRate: 0.05,
        kkdfRate: 0,
      });
      const oraLeaseSchedule = oraComputeAmortization({
        principal: "60000.00",
        installmentCount: 2,
        scheduleMethod: "leasing",
        interestType: "fixed",
        annualInterestRatePct: 36,
      });
      const oraUsdSchedule = oraComputeAmortization({
        principal: "12000.00",
        installmentCount: 2,
        scheduleMethod: "equal_principal",
        interestType: "floating_sofr",
        annualInterestRatePct: 0,
        referenceRatePct: 5.0,
        spreadBps: 250,
        bsmvRate: 0,
        kkdfRate: 0,
      });

      const oraTryInst1RemK = oraTrySchedule.rows[0]!.installmentKurus - oraParseKurus("15000.00");
      const oraTryInst2RemK = oraTrySchedule.rows[1]!.installmentKurus;
      const oraLeaseInst2RemK = oraLeaseSchedule.rows[1]!.installmentKurus;
      const oraTryOpenLoanTotalK = oraTryInst1RemK + oraTryInst2RemK + oraLeaseInst2RemK;

      const oraTryOutflowCheckK = oraParseKurus("18000.00");
      const oraTryInflowCheckK = oraParseKurus("25000.00");
      const oraTryTotalDebtOutflowK = oraTryOpenLoanTotalK + oraTryOutflowCheckK;

      const oraUsdOpenLoanTotalK =
        oraUsdSchedule.rows[0]!.installmentKurus + oraUsdSchedule.rows[1]!.installmentKurus;
      const oraUsdOutflowCheckK = oraParseKurus("2000.00");
      const oraUsdTotalDebtOutflowK = oraUsdOpenLoanTotalK + oraUsdOutflowCheckK;

      // YÜZEY 1: /finance/loans (`loadLoans`)
      const loansRows = await loadLoans(pool);
      const tryLoansRemK = loansRows
        .filter((l) => l.currency === "TRY")
        .reduce((acc, l) => acc + oraParseKurus(l.remainingAmount ?? 0), BI_0);
      const usdLoansRemK = loansRows
        .filter((l) => l.currency === "USD")
        .reduce((acc, l) => acc + oraParseKurus(l.remainingAmount ?? 0), BI_0);
      expect(tryLoansRemK).toBe(oraTryOpenLoanTotalK);
      expect(usdLoansRemK).toBe(oraUsdOpenLoanTotalK);
      expect(usdLoanInsts).toHaveLength(2);

      // YÜZEY 2: /finance/maturities (`loadMaturityItems` + `groupMaturities` + `debtServiceByMonth`)
      const matItems = await loadMaturityItems(pool);
      const matTryLoanK = matItems
        .filter((m) => m.currency === "TRY" && m.kind === "loan_installment")
        .reduce((acc, m) => acc + oraParseKurus(m.amount ?? 0), BI_0);
      const matTryCheckOutK = matItems
        .filter((m) => m.currency === "TRY" && m.kind === "check" && m.direction === "outflow")
        .reduce((acc, m) => acc + oraParseKurus(m.amount ?? 0), BI_0);
      const matTryCheckInK = matItems
        .filter((m) => m.currency === "TRY" && m.kind === "check" && m.direction === "inflow")
        .reduce((acc, m) => acc + oraParseKurus(m.amount ?? 0), BI_0);
      expect(matTryLoanK).toBe(oraTryOpenLoanTotalK);
      expect(matTryCheckOutK).toBe(oraTryOutflowCheckK);
      expect(matTryCheckInK).toBe(oraTryInflowCheckK);

      const dsmNoFx = debtServiceByMonth(matItems);
      const dsmPureTryK = dsmNoFx.reduce((acc, m) => acc + oraParseKurus(m.pureTryOutflow), BI_0);
      expect(dsmPureTryK).toBe(oraTryTotalDebtOutflowK);
      expect(dsmNoFx.reduce((acc, m) => acc + oraParseKurus(m.knownOutflow), BI_0)).toBe(
        oraTryTotalDebtOutflowK,
      );

      const dsmWithFx = debtServiceByMonth(matItems, { USD: "34.5000" });
      const dsmConsolidatedK = dsmWithFx.reduce((acc, m) => acc + oraParseKurus(m.knownOutflow), BI_0);
      const oraConsolidatedDebtK =
        oraTryTotalDebtOutflowK +
        oraDivRoundHalfUp(oraUsdTotalDebtOutflowK * BigInt(345_000), BI_10000);
      expect(dsmConsolidatedK).toBe(oraConsolidatedDebtK);

      const finDash = await loadFinanceDashboard(pool, asOfIso);
      expect(oraParseKurus(finDash.summary.remainingAmount)).toBe(oraTryOpenLoanTotalK);
      expect(oraParseKurus(finDash.summary.remainingConsolidatedTry)).toBe(
        oraTryOpenLoanTotalK + oraDivRoundHalfUp(oraUsdOpenLoanTotalK * BigInt(345_000), BI_10000),
      );

      const weekGroups = groupMaturities(
        matItems.filter((m) => m.currency === "TRY"),
        "week",
      );
      expect(weekGroups.reduce((acc, w) => acc + oraParseKurus(w.knownOutflow), BI_0)).toBe(
        oraTryTotalDebtOutflowK,
      );
      expect(weekGroups.reduce((acc, w) => acc + oraParseKurus(w.knownInflow), BI_0)).toBe(
        oraTryInflowCheckK,
      );

      // YÜZEY 3: Aylık Hibrit Nakit Akışı (`loadHybridCashMonths`)
      const hybrid = await loadHybridCashMonths(pool, "2027-03-03");
      const marMonth = hybrid.months.find((m) => m.monthStart === "2027-03-01")!;
      const aprMonth = hybrid.months.find((m) => m.monthStart === "2027-04-01")!;
      expect(oraParseKurus(marMonth.forecastOutflow) + oraParseKurus(aprMonth.forecastOutflow)).toBe(
        oraTryTotalDebtOutflowK,
      );
      expect(oraParseKurus(marMonth.forecastInflow) + oraParseKurus(aprMonth.forecastInflow)).toBe(
        oraTryInflowCheckK,
      );

      // YÜZEY 4: Haftalık 13 Haftalık Nakit Tahmini (`buildAutoSeeded13WeekForecast`)
      const forecast13wTry = await buildAutoSeeded13WeekForecast(pool, {
        asOfDate: asOfIso,
        currency: "TRY",
      });
      const f13TryLoanK = forecast13wTry.weeks.reduce(
        (acc, w) => acc + oraParseKurus(w.outflowByCategory.loan_installment),
        BI_0,
      );
      const f13TryChkOutK = forecast13wTry.weeks.reduce(
        (acc, w) => acc + oraParseKurus(w.outflowByCategory.check_maturity),
        BI_0,
      );
      const f13TryChkInK = forecast13wTry.weeks.reduce(
        (acc, w) => acc + oraParseKurus(w.inflowByCategory.check_maturity),
        BI_0,
      );
      expect(f13TryLoanK).toBe(oraTryOpenLoanTotalK);
      expect(f13TryChkOutK).toBe(oraTryOutflowCheckK);
      expect(f13TryChkInK).toBe(oraTryInflowCheckK);

      const forecast13wUsd = await buildAutoSeeded13WeekForecast(pool, {
        asOfDate: asOfIso,
        currency: "USD",
      });
      const f13UsdLoanK = forecast13wUsd.weeks.reduce(
        (acc, w) => acc + oraParseKurus(w.outflowByCategory.loan_installment),
        BI_0,
      );
      const f13UsdChkOutK = forecast13wUsd.weeks.reduce(
        (acc, w) => acc + oraParseKurus(w.outflowByCategory.check_maturity),
        BI_0,
      );
      expect(f13UsdLoanK).toBe(oraUsdOpenLoanTotalK);
      expect(f13UsdChkOutK).toBe(oraUsdOutflowCheckK);

      // Kısmi ödenmiş taksiti tam 'paid' durumuna yükselttiğimizde (`markInstallmentPaid`) ara fiş terslenir ve paid_amount = amount olur!
      await markInstallmentPaid(
        pool,
        tryLoanInsts[0]!.id,
        "2027-03-15T10:00:00Z",
        operatorUserId,
        { cashAccountId: tryBank.cashAccountId },
      );
      const inst1AfterFull = await pool.query<{ status: string; paid_amount: string; amount: string }>(
        `select status, paid_amount::text, amount::text from public.loan_installments where id = $1::uuid`,
        [tryLoanInsts[0]!.id],
      );
      expect(inst1AfterFull.rows[0]?.status).toBe("paid");
      expect(inst1AfterFull.rows[0]?.paid_amount).toBe(inst1AfterFull.rows[0]?.amount);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "6) Kredi Limitleri (17_KREDI_LIMITLERI), Teminat LTV / Margin-Call, BCH Adat (780/300), 910/911 Teminat Mektubu ve /finance/exposure >%40 Konsantrasyon (G06 & DEC-F04-02)",
    async () => {
      await resetDomainTables();

      await recordRate(
        pool,
        { baseCurrency: "EUR", quoteCurrency: "TRY", rateDate: "2026-11-28", rate: 36, source: "tcmb" },
        operatorUserId,
      );

      const bankPartyId = await createPartyId({
        name: "Yapı Kredi Kurumsal",
        partyType: "lender",
      });
      const bigCustId = await createPartyId({
        name: "Dominant Müşteri A.Ş.",
        partyType: "customer",
        creditLimit: 500_000,
      });
      const smallCustId = await createPartyId({
        name: "İkincil Müşteri Ltd.",
        partyType: "customer",
        creditLimit: 500_000,
      });

      const tryBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "Yapı Kredi TRY Vadesiz",
          kind: "bank",
          currency: "TRY",
          openingBalance: 300_000,
          openingBalanceDate: "2026-11-01",
          bankName: "Yapı Kredi Kurumsal",
        },
        operatorUserId,
      );

      const tryFacId = await createFacility(
        pool,
        {
          name: "Yapı Kredi BCH Rotatif Limit",
          lenderPartyId: bankPartyId,
          facilityType: "revolving",
          limitAmount: 500_000,
          currency: "TRY",
          interestRate: 54,
          startDate: "2026-01-01",
          expiryDate: "2027-06-30",
        },
        operatorUserId,
      );
      const eurFacId = await createFacility(
        pool,
        {
          name: "Yapı Kredi EUR Akreditif Limiti",
          lenderPartyId: bankPartyId,
          facilityType: "letter_of_credit",
          limitAmount: 50_000,
          currency: "EUR",
          startDate: "2026-01-01",
          expiryDate: "2027-06-30",
        },
        operatorUserId,
      );

      const movDraw = await recordFacilityMovement(
        pool,
        {
          facilityId: tryFacId,
          movementType: "drawdown",
          movementDate: "2026-11-10",
          amount: 440_000,
          currency: "TRY",
          cashAccountId: tryBank.cashAccountId,
        },
        operatorUserId,
      );
      expect(movDraw.drawnAmount).toBe(440_000);

      const movRepay = await recordFacilityMovement(
        pool,
        {
          facilityId: tryFacId,
          movementType: "repayment",
          movementDate: "2026-11-20",
          amount: 40_000,
          currency: "TRY",
          cashAccountId: tryBank.cashAccountId,
        },
        operatorUserId,
      );
      expect(movRepay.drawnAmount).toBe(400_000);

      await recordFacilityMovement(
        pool,
        {
          facilityId: eurFacId,
          movementType: "drawdown",
          movementDate: "2026-11-15",
          amount: 20_000,
          currency: "EUR",
        },
        operatorUserId,
      );

      const facUtilRes = await pool.query<{
        currency: string;
        limit_amount: string;
        drawn_amount: string;
        available_amount: string;
      }>(
        `select currency, limit_amount::text, drawn_amount::text, available_amount::text
           from public.credit_facility_utilization
          order by currency`,
      );
      expect(facUtilRes.rows).toEqual([
        { currency: "EUR", limit_amount: "50000.00", drawn_amount: "20000.00", available_amount: "30000.00" },
        { currency: "TRY", limit_amount: "500000.00", drawn_amount: "400000.00", available_amount: "100000.00" },
      ]);

      const adatRes = await accrueFacilityInterest(
        pool,
        {
          facilityId: tryFacId,
          accrualMonth: "2026-11",
          averageUtilizedBalance: 400_000,
          daysInPeriod: 30,
          annualRatePct: 54,
          bsmvRate: 0.05,
          kkdfRate: 0,
        },
        operatorUserId,
      );
      expect(adatRes.breakdown).toEqual({
        interestAmount: 18_000,
        bsmvAmount: 900,
        kkdfAmount: 0,
        totalCharge: 18_900,
      });

      const colId = await addCollateral(
        pool,
        {
          facilityId: tryFacId,
          collateralType: "mortgage",
          description: "Fabrika binası 1. derece ipotek",
          valueAmount: 600_000,
          currency: "TRY",
          valuationDate: "2026-11-01",
          valuationSource: "independent",
        },
        operatorUserId,
      );
      expect(colId).toBeTruthy();

      const lgActive = await createLetterOfGuarantee(
        pool,
        {
          facilityId: tryFacId,
          beneficiaryName: "TEDAŞ Genel Müdürlüğü",
          guaranteeType: "kesin",
          referenceNo: "TM-F35-001",
          amount: 150_000,
          currency: "TRY",
          commissionRateAnnual: 0.02,
          issueDate: "2026-11-05",
          expiryDate: "2027-11-05",
        },
        operatorUserId,
      );
      expect(lgActive.quarterlyCommissionAmount).toBe(750);

      const lgToReturn = await createLetterOfGuarantee(
        pool,
        {
          facilityId: tryFacId,
          beneficiaryName: "BOTAŞ İhale Komisyonu",
          guaranteeType: "gecici",
          referenceNo: "TM-F35-002",
          amount: 50_000,
          currency: "TRY",
          commissionRateAnnual: 0.02,
          issueDate: "2026-11-06",
        },
        operatorUserId,
      );
      await returnLetterOfGuarantee(pool, lgToReturn.id, "2026-11-25", operatorUserId);

      const accAndGuar = await loadFacilityAccrualsAndGuarantees(pool);
      expect(accAndGuar.accruals).toHaveLength(1);
      expect(accAndGuar.guarantees.filter((g) => g.isActive)).toHaveLength(1);

      await createOpenInvoiceId({
        direction: "sales",
        invoiceNo: "EXP-DOM-01",
        partyId: bigCustId,
        issueDate: "2026-11-10",
        dueDate: "2026-12-15",
        grossAmount: 600_000,
      });
      await createOpenInvoiceId({
        direction: "sales",
        invoiceNo: "EXP-SUB-01",
        partyId: smallCustId,
        issueDate: "2026-11-10",
        dueDate: "2026-12-15",
        grossAmount: 200_000,
      });

      const exposureWs = await loadExposureMatrixWorkspace(pool, "2026-11-28");
      expect(exposureWs.totals.totalReceivablesTry).toBe(800_000);
      expect(exposureWs.totals.topCounterpartyConcentrationPct).toBe(75);
      expect(exposureWs.totals.overLimitCounterpartyCount).toBe(1);
      expect(exposureWs.totals.totalGuaranteesTry).toBe(150_000);
      expect(exposureWs.totals.totalBankDebtTry).toBe(1_120_000);
      expect(exposureWs.totals.totalFacilityHeadroomTry).toBe(1_180_000);

      const domRow = exposureWs.counterparties.find((c) => c.partyId === bigCustId)!;
      expect(domRow.shareOfReceivablesPct).toBe(75);
      expect(domRow.overCreditLimit).toBe(true);
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "7) Nakit DSCR, CFADS Köprüsü ve Kovenant Erken Uyarı Radarı (BLANK != ZERO, FIN-03 Null Nakit ve DEC-F04-02 Kur Güvenliği)",
    async () => {
      await resetDomainTables();

      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "Açılışı Bilinmeyen TRY Hesabı",
          kind: "bank",
          currency: "TRY",
          openingBalance: null,
        },
        operatorUserId,
      );
      const radarNullOpening = await loadCovenantAndDscrRadar(pool, {
        asOfDate: "2026-11-28",
        currency: "TRY",
      });
      expect(radarNullOpening.availableCash).toBeNull();
      expect(radarNullOpening.netDebt).toBeNull();
      expect(radarNullOpening.dscrWindows.forward12m.dscr).toBeNull();
      expect(radarNullOpening.dscrWindows.forward12m.confidence).toBe("partial_confidence");

      await resetDomainTables();
      const lenderId = await createPartyId({
        name: "QNB Kurumsal",
        partyType: "lender",
      });
      const custId = await createPartyId({
        name: "DSCR Müşteri A.Ş.",
        partyType: "customer",
      });
      const vendId = await createPartyId({
        name: "DSCR Tedarikçi A.Ş.",
        partyType: "vendor",
      });

      await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "QNB TRY Ana Hesap",
          kind: "bank",
          currency: "TRY",
          openingBalance: 100_000,
          openingBalanceDate: "2026-11-01",
          bankName: "QNB",
        },
        operatorUserId,
      );

      const loanRes = await createLoanWithAmortization(
        pool,
        {
          name: "QNB İşletme Kredisi",
          lenderPartyId: lenderId,
          currency: "TRY",
          loanKind: "installment",
          scheduleMethod: "equal_principal",
          interestType: "fixed",
          principal: 200_000,
          installmentCount: 2,
          disbursementDate: "2026-11-15",
          firstPaymentDate: "2026-12-15",
          annualInterestRatePct: 48,
          bsmvRate: 0.05,
          kkdfRate: 0,
        },
        operatorUserId,
      );

      await postManualJournal({
        entryDate: "2026-11-20",
        sourceType: "manual_adjustment",
        idempotencyKey: "f35-dscr-ebitda-seed",
        description: "F3.5 DSCR EBITDA ve Sermaye Tohum Fişi",
        currency: "TRY",
        lines: [
          { accountCode: "102", debitNative: 700_000, memo: "Tahsilat ve sermaye" },
          { accountCode: "770", debitNative: 200_000, memo: "Faaliyet gideri" },
          { accountCode: "600", creditNative: 500_000, memo: "Yurtiçi satışlar" },
          { accountCode: "500", creditNative: 400_000, memo: "Ödenmiş sermaye" },
        ],
      });

      // createOpenInvoiceId aynı zamanda fatura tahakkuk yevmiyesi (120/600 ve 770/320) de kesebilir;
      // bu nedenle yönetim EBITDA'sını post-invoice gerçek mizan üzerinden oracle ile doğruluyoruz!
      await createOpenInvoiceId({
        direction: "sales",
        invoiceNo: "DSCR-S-01",
        partyId: custId,
        issueDate: "2026-11-25",
        dueDate: "2027-01-10",
        grossAmount: 360_000,
      });
      await createOpenInvoiceId({
        direction: "purchase",
        invoiceNo: "DSCR-P-01",
        partyId: vendId,
        issueDate: "2026-11-25",
        dueDate: "2027-01-12",
        grossAmount: 100_000,
      });

      const isViewRes = await pool.query<{ ebit_try: string; da_addback_try: string }>(
        `select ebit_try::text, coalesce(da_addback_try, 0)::text as da_addback_try
           from public.management_income_statement_v
          limit 1`,
      );
      const expectedEbitdaK =
        oraParseKurus(isViewRes.rows[0]?.ebit_try ?? 0) +
        oraParseKurus(isViewRes.rows[0]?.da_addback_try ?? 0);

      await pool.query(
        `insert into public.covenant_records
           (loan_id, covenant_type, description, comparison, threshold_value, status, created_by)
         values
           ($1::uuid, 'dscr', 'Min DSCR 1.10x', 'gte', 1.10, 'active', $2::uuid),
           ($1::uuid, 'dscr', 'Hedef DSCR 1.20x (%10 tampon testi)', 'gte', 1.20, 'active', $2::uuid),
           ($1::uuid, 'ebitda_multiple', 'Max Net Borç / EBITDA 0.05x', 'lte', 0.05, 'active', $2::uuid),
           ($1::uuid, 'dscr', 'Banka Muafiyetli DSCR', 'gte', 2.50, 'waived', $2::uuid)`,
        [loanRes.loanId, operatorUserId],
      );

      const oraQnb = oraComputeAmortization({
        principal: "200000.00",
        installmentCount: 2,
        scheduleMethod: "equal_principal",
        interestType: "fixed",
        annualInterestRatePct: 48,
        bsmvRate: 0.05,
        kkdfRate: 0,
      });
      const expectedDebtServiceK = oraQnb.totalPaymentKurus;
      const expectedCfadsK = oraParseKurus("260000.00");
      const expectedDscr = oraRatio4dpOrNull(expectedCfadsK, expectedDebtServiceK);
      const expectedNetDebtK = oraParseKurus("100000.00");
      const expectedLeverage = oraRatio4dpOrNull(expectedNetDebtK, expectedEbitdaK);

      const radar = await loadCovenantAndDscrRadar(pool, {
        asOfDate: "2026-11-28",
        currency: "TRY",
      });
      expect(radar.totalLoanPrincipalRemaining).toBe(200_000);
      expect(radar.availableCash).toBe(100_000);
      expect(radar.netDebt).toBe(100_000);
      expect(radar.managementEbitda).toBe(oraKurusToNumber(expectedEbitdaK));
      expect(radar.netDebtToEbitda).toBe(expectedLeverage);
      expect(radar.dscrWindows.forward12m.cfads).toBe(260_000);
      expect(radar.dscrWindows.forward12m.totalDebtService).toBe(oraKurusToNumber(expectedDebtServiceK));
      expect(radar.dscrWindows.forward12m.dscr).toBe(expectedDscr);
      expect(radar.compliantCount).toBe(1);
      expect(radar.warningCount).toBe(1);
      expect(radar.breachedCount).toBe(1);
      expect(radar.covenants.find((c) => c.description.includes("Muafiyetli"))?.state).toBe("waived");

      // DEC-F04-02: Kur kaydı olmayan EUR çağrısında TRY Yönetim EBITDA'sı ASLA 1:1 EUR kabul edilmez (`null` döner)!
      const radarEurNoFx = await loadCovenantAndDscrRadar(pool, {
        asOfDate: "2026-11-28",
        currency: "EUR",
      });
      expect(radarEurNoFx.managementEbitda).toBeNull();
      expect(radarEurNoFx.totalEquity).toBeNull();

      await recordRate(
        pool,
        { baseCurrency: "EUR", quoteCurrency: "TRY", rateDate: "2026-11-28", rate: 30, source: "tcmb" },
        operatorUserId,
      );
      const radarEurWithFx = await loadCovenantAndDscrRadar(pool, {
        asOfDate: "2026-11-28",
        currency: "EUR",
      });
      expect(radarEurWithFx.managementEbitda).toBe(
        oraKurusToNumber(oraDivRoundHalfUp(expectedEbitdaK, BigInt(30))),
      );
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "8) Eşzamanlı Çift Ödeme Koruması (SELECT ... FOR UPDATE), Kilitli Dönem Kalkanı (0 Yazım), 5 Rol RLS (42501) ve CSG-04 Çoklu Tüzel Kişilik İzolasyonu",
    async () => {
      await resetDomainTables();

      const lenderId = await createPartyId({
        name: "Halkbank Kurumsal",
        partyType: "lender",
      });
      const custId = await createPartyId({
        name: "Yarış Test Müşteri A.Ş.",
        partyType: "customer",
      });
      const tryBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "Halkbank TRY Vadesiz",
          kind: "bank",
          currency: "TRY",
          openingBalance: 250_000,
          openingBalanceDate: "2026-10-01",
          bankName: "Halkbank",
        },
        operatorUserId,
      );

      // 8A. Eşzamanlı Çift Taksit Ödeme Yarışı
      const raceLoan = await createLoanWithAmortization(
        pool,
        {
          name: "Eşzamanlılık Kredisi",
          lenderPartyId: lenderId,
          currency: "TRY",
          loanKind: "installment",
          scheduleMethod: "annuity",
          interestType: "fixed",
          principal: 50_000,
          installmentCount: 2,
          disbursementDate: "2026-11-01",
          firstPaymentDate: "2026-12-01",
          annualInterestRatePct: 36,
          bsmvRate: 0.05,
          kkdfRate: 0,
        },
        operatorUserId,
      );
      const raceInsts = await loadLoanInstallments(pool, raceLoan.loanId);

      const raceSettled = await Promise.allSettled([
        markInstallmentPaid(pool, raceInsts[0]!.id, "2026-12-01T09:00:00Z", operatorUserId, {
          cashAccountId: tryBank.cashAccountId,
        }),
        markInstallmentPaid(pool, raceInsts[0]!.id, "2026-12-01T09:00:01Z", operatorUserId, {
          cashAccountId: tryBank.cashAccountId,
        }),
      ]);
      expect(raceSettled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(raceSettled.filter((r) => r.status === "rejected")).toHaveLength(1);

      const raceBankTxCount = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.bank_transactions where matched_entity_id = $1::uuid`,
        [raceInsts[0]!.id],
      );
      expect(raceBankTxCount.rows[0]?.n).toBe(1);

      // Eşzamanlı Çek Bordro Tahsil Yarışı
      const raceCheck = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "inflow",
          maturityDate: "2026-12-10",
          issueDate: "2026-11-10",
          serialNo: "RACE-CHK-01",
          amount: 22_000,
          currency: "TRY",
          partyId: custId,
        },
        operatorUserId,
      );
      const chkRace = await Promise.allSettled([
        executeCheckBordroTransition(
          pool,
          {
            operation: "mark_cleared",
            checkIds: [raceCheck.checkId],
            bordroDate: "2026-12-10",
            targetBankAccountId: tryBank.cashAccountId,
          },
          operatorUserId,
        ),
        executeCheckBordroTransition(
          pool,
          {
            operation: "mark_cleared",
            checkIds: [raceCheck.checkId],
            bordroDate: "2026-12-10",
            targetBankAccountId: tryBank.cashAccountId,
          },
          operatorUserId,
        ),
      ]);
      expect(chkRace.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(chkRace.filter((r) => r.status === "rejected")).toHaveLength(1);

      // 8B. Kilitli Dönem Kalkanı (`2026-10` kilitlenir -> tüm F3.5 yazma yolları `PERIOD_LOCKED_USER_MESSAGE` ile reddedilir ve 0 yazım olur!)
      const octChk = await createCheckWithBordroAndSettlement(
        pool,
        {
          instrumentType: "check",
          direction: "inflow",
          maturityDate: "2026-10-18",
          issueDate: "2026-10-02",
          serialNo: "OCT-LOCK-CHK",
          amount: 14_000,
          currency: "TRY",
          partyId: custId,
        },
        operatorUserId,
      );
      const octLoan = await createLoanWithAmortization(
        pool,
        {
          name: "Ekim Kilit Test Kredisi",
          lenderPartyId: lenderId,
          currency: "TRY",
          loanKind: "installment",
          scheduleMethod: "spot",
          interestType: "fixed",
          principal: 30_000,
          installmentCount: 1,
          disbursementDate: "2026-10-03",
          firstPaymentDate: "2026-10-20",
          annualInterestRatePct: 36,
          bsmvRate: 0.05,
          kkdfRate: 0,
        },
        operatorUserId,
      );
      const octInsts = await loadLoanInstallments(pool, octLoan.loanId);
      const octFacId = await createFacility(
        pool,
        {
          name: "Ekim Kilit Test Limiti",
          lenderPartyId: lenderId,
          facilityType: "revolving",
          limitAmount: 200_000,
          currency: "TRY",
        },
        operatorUserId,
      );

      await lockCashflowPeriod(
        pool,
        { monthId: "2026-10", allowWarnings: true },
        { id: managerUserId, role: "finance_manager" },
      );

      const snapshotCountsBeforeLock = await pool.query<{
        checks_n: number;
        bordros_n: number;
        fac_mov_n: number;
        inst_status: string;
      }>(
        `select
           (select count(*)::int from public.checks) as checks_n,
           (select count(*)::int from public.check_bordros) as bordros_n,
           (select count(*)::int from public.facility_movements) as fac_mov_n,
           (select status from public.loan_installments where id = $1::uuid) as inst_status`,
        [octInsts[0]!.id],
      );

      await expect(
        createCheckWithBordroAndSettlement(
          pool,
          {
            instrumentType: "check",
            direction: "inflow",
            maturityDate: "2026-10-25",
            issueDate: "2026-10-10",
            serialNo: "LOCKED-NEW",
            amount: 9_000,
            currency: "TRY",
            partyId: custId,
          },
          operatorUserId,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        cancelCheck(pool, octChk.checkId, "Kilitli dönemde iptal denemesi", operatorUserId),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        executeCheckBordroTransition(
          pool,
          {
            operation: "mark_cleared",
            checkIds: [octChk.checkId],
            bordroDate: "2026-10-18",
            targetBankAccountId: tryBank.cashAccountId,
          },
          operatorUserId,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        markInstallmentPaid(pool, octInsts[0]!.id, "2026-10-20T10:00:00Z", operatorUserId),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        cancelLoanInstallment(pool, octInsts[0]!.id, "Kilitli dönemde taksit iptali", operatorUserId),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        recordFacilityMovement(
          pool,
          {
            facilityId: octFacId,
            movementType: "drawdown",
            movementDate: "2026-10-15",
            amount: 50_000,
            currency: "TRY",
          },
          operatorUserId,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        accrueFacilityInterest(
          pool,
          {
            facilityId: octFacId,
            accrualMonth: "2026-10",
            averageUtilizedBalance: 50_000,
            daysInPeriod: 30,
            annualRatePct: 48,
          },
          operatorUserId,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      await expect(
        createLetterOfGuarantee(
          pool,
          {
            facilityId: octFacId,
            beneficiaryName: "Kilitli Dönem Kurumu",
            guaranteeType: "kesin",
            referenceNo: "TM-LOCKED-01",
            amount: 25_000,
            currency: "TRY",
            issueDate: "2026-10-12",
          },
          operatorUserId,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT", message: PERIOD_LOCKED_USER_MESSAGE });

      const snapshotCountsWhileLocked = await pool.query<{
        checks_n: number;
        bordros_n: number;
        fac_mov_n: number;
        inst_status: string;
      }>(
        `select
           (select count(*)::int from public.checks) as checks_n,
           (select count(*)::int from public.check_bordros) as bordros_n,
           (select count(*)::int from public.facility_movements) as fac_mov_n,
           (select status from public.loan_installments where id = $1::uuid) as inst_status`,
        [octInsts[0]!.id],
      );
      expect(snapshotCountsWhileLocked.rows[0]).toEqual(snapshotCountsBeforeLock.rows[0]);

      await reopenCashflowPeriod(
        pool,
        {
          monthId: "2026-10",
          reason: "F3.5 doğrulama testi kapsamında kredi taksit kapanışı için dönem açıldı.",
        },
        { id: managerUserId, role: "finance_manager" },
      );
      await markInstallmentPaid(pool, octInsts[0]!.id, "2026-10-20T12:00:00Z", operatorUserId);
      const octInstPaid = await pool.query<{ status: string }>(
        `select status from public.loan_installments where id = $1::uuid`,
        [octInsts[0]!.id],
      );
      expect(octInstPaid.rows[0]?.status).toBe("paid");

      // 8C. 5 Rol Veritabanı RLS & GRANT Matrisi (`42501`)
      expect(APP_ROLES).toHaveLength(5);
      expect(can("viewer", "checks", "insert")).toBe(false);
      expect(can("finance_approver", "loan_installments", "update")).toBe(false);
      expect(can("finance_operator", "loan_installments", "update")).toBe(true);
      expect(can("finance_operator", "credit_facilities", "delete")).toBe(false);
      expect(can("finance_manager", "credit_facilities", "delete")).toBe(true);

      const withDbRole = async <T>(role: AppRole, fn: (c: PoolClient) => Promise<T>): Promise<T> => {
        const c = await pool.connect();
        try {
          await c.query("begin");
          await c.query(`set local role ${DB_ROLE[role]}`);
          return await fn(c);
        } finally {
          await c.query("rollback").catch(() => {});
          c.release();
        }
      };

      for (const roRole of ["viewer", "finance_approver"] as const) {
        await withDbRole(roRole, async (c) => {
          const sel = await c.query(`select count(*)::int as n from public.checks`);
          expect(sel.rows[0]?.n).toBeGreaterThan(0);

          for (const insertSql of [
            `insert into public.checks (maturity_date, amount, currency, direction, status) values ('2027-06-01', 1000, 'TRY', 'inflow', 'planned')`,
            `insert into public.loans (name, principal, status) values ('Yetkisiz Kredi', 10000, 'active')`,
            `insert into public.loan_installments (loan_id, installment_no, due_date, amount, status) values ('${octLoan.loanId}'::uuid, 99, '2027-06-01', 1000, 'planned')`,
            `insert into public.credit_facilities (name, facility_type, limit_amount, currency) values ('Yetkisiz Limit', 'revolving', 50000, 'TRY')`,
          ]) {
            await c.query("savepoint rls_ro_sp");
            let code: string | undefined;
            try {
              await c.query(insertSql);
            } catch (err) {
              code = (err as { code?: string })?.code;
              await c.query("rollback to savepoint rls_ro_sp");
            }
            expect(code).toBe("42501");
          }

          // UPDATE politikası bulunmayan salt-okunur rolde ya 42501 fırlatılır ya da RLS USING(false) ile 0 satır etkilenir
          await c.query("savepoint rls_ro_upd_sp");
          let updBlocked = false;
          try {
            const updRes = await c.query(
              `update public.loan_installments set cancel_reason = 'yetkisiz' where id = $1::uuid`,
              [octInsts[0]!.id],
            );
            updBlocked = (updRes.rowCount ?? 0) === 0;
          } catch (err) {
            updBlocked = (err as { code?: string })?.code === "42501";
            await c.query("rollback to savepoint rls_ro_upd_sp");
          }
          expect(updBlocked).toBe(true);
        });
      }

      await withDbRole("finance_operator", async (c) => {
        const insFac = await c.query<{ id: string }>(
          `insert into public.credit_facilities (name, facility_type, limit_amount, currency, legal_entity_id)
           values ('Operatör Test Limiti', 'revolving', 75000, 'TRY',
                   (select id from public.legal_entities where is_default = true limit 1))
           returning id::text as id`,
        );
        expect(insFac.rowCount).toBe(1);

        await c.query("savepoint op_del_sp");
        let delBlocked = false;
        try {
          const delAttempt = await c.query(`delete from public.credit_facilities where id = $1::uuid`, [
            insFac.rows[0]!.id,
          ]);
          delBlocked = (delAttempt.rowCount ?? 0) === 0;
        } catch (err) {
          delBlocked = (err as { code?: string })?.code === "42501";
          await c.query("rollback to savepoint op_del_sp");
        }
        expect(delBlocked).toBe(true);
        const stillExists = await c.query<{ n: number }>(
          `select count(*)::int as n from public.credit_facilities where id = $1::uuid`,
          [insFac.rows[0]!.id],
        );
        expect(stillExists.rows[0]?.n).toBe(1);
      });

      for (const mgrRole of ["finance_manager", "admin"] as const) {
        await withDbRole(mgrRole, async (c) => {
          const insFac = await c.query<{ id: string }>(
            `insert into public.credit_facilities (name, facility_type, limit_amount, currency, legal_entity_id)
             values ('Yönetici Silme Testi', 'revolving', 50000, 'TRY',
                     (select id from public.legal_entities where is_default = true limit 1))
             returning id::text as id`,
          );
          const delRes = await c.query(`delete from public.credit_facilities where id = $1::uuid`, [
            insFac.rows[0]!.id,
          ]);
          expect(delRes.rowCount).toBe(1);
        });
      }

      // 8D. CSG-04 Çoklu Tüzel Kişilik (`legal_entity_id`) İzolasyonu
      const hqEntityRes = await pool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      const hqEntityId = hqEntityRes.rows[0]!.id;

      const subEntityRes = await pool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-SUB-F35', 'MAS İştirak Finansman A.Ş.', '1234567899', 'TRY', false, true)
         on conflict (code) do update set is_active = true
         returning id::text as id`,
      );
      const subEntityId = subEntityRes.rows[0]!.id;

      const subClient = await pool.connect();
      let subCheckId = "";
      let subLoanId = "";
      let subFacilityId = "";
      try {
        await subClient.query("begin");
        await subClient.query(`select set_config('app.current_legal_entity_id', $1, true)`, [subEntityId]);
        await subClient.query(`set local role ${DB_ROLE.finance_operator}`);

        const sc = await subClient.query<{ id: string }>(
          `insert into public.checks
             (maturity_date, serial_no, amount, signed_amount, currency, direction, status, legal_entity_id)
           values ('2027-07-01', 'SUB-CHK-01', 99000, 99000, 'TRY', 'inflow', 'in_portfolio',
                   coalesce(public.current_legal_entity_id(), (select id from public.legal_entities where is_default = true limit 1)))
           returning id::text as id`,
        );
        subCheckId = sc.rows[0]!.id;

        const sl = await subClient.query<{ id: string }>(
          `insert into public.loans
             (name, principal, currency, status, legal_entity_id)
           values ('MAS-SUB Kredisi', 250000, 'TRY', 'active',
                   coalesce(public.current_legal_entity_id(), (select id from public.legal_entities where is_default = true limit 1)))
           returning id::text as id`,
        );
        subLoanId = sl.rows[0]!.id;

        const sf = await subClient.query<{ id: string }>(
          `insert into public.credit_facilities
             (name, facility_type, limit_amount, currency, status, legal_entity_id)
           values ('MAS-SUB Rotatif Limit', 'revolving', 400000, 'TRY', 'active',
                   coalesce(public.current_legal_entity_id(), (select id from public.legal_entities where is_default = true limit 1)))
           returning id::text as id`,
        );
        subFacilityId = sf.rows[0]!.id;

        await subClient.query("commit");
      } finally {
        subClient.release();
      }

      const hqClient = await pool.connect();
      try {
        await hqClient.query("begin");
        await hqClient.query(`select set_config('app.current_legal_entity_id', $1, true)`, [hqEntityId]);
        await hqClient.query(`set local role ${DB_ROLE.finance_manager}`);

        const leaked = await hqClient.query<{
          chk_leak: number;
          loan_leak: number;
          fac_leak: number;
        }>(
          `select
             (select count(*)::int from public.checks where id = $1::uuid) as chk_leak,
             (select count(*)::int from public.loans where id = $2::uuid) as loan_leak,
             (select count(*)::int from public.credit_facilities where id = $3::uuid) as fac_leak`,
          [subCheckId, subLoanId, subFacilityId],
        );
        expect(leaked.rows[0]).toEqual({ chk_leak: 0, loan_leak: 0, fac_leak: 0 });
        await hqClient.query("rollback");
      } finally {
        hqClient.release();
      }

      expect(adminUserId).toBeTruthy();
      expect(approverUserId).toBeTruthy();
      expect(viewerUserId).toBeTruthy();
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  );
});
