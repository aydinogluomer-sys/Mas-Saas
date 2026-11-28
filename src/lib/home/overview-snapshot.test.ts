// F2.4 · DEC-F04-01 & DEC-F04-02 — Genel Bakış (`overview-snapshot.ts`) vade döviz güvenliği testleri.
// Kursuz yabancı para çek/kredi taksitlerinin `computeDualCashRunway`, `debtPressureMonths`
// ve 30 günlük DecisionFacts toplamlarına ASLA 1:1 TRY olarak eklenmediğini, kur varken
// TCMB kuruyla çevrildiğini doğrular.

import { describe, expect, it } from "vitest";
import {
  computeOverviewPrimary,
  computeOverviewSecondary,
  loadOverviewPrimary,
  type OverviewRawPrimary,
  type OverviewRawSecondary,
} from "./overview-snapshot";

function baseRawPrimary(overrides: Partial<OverviewRawPrimary> = {}): OverviewRawPrimary {
  return {
    monthTotalCount: 1,
    monthMissingCount: 0,
    cashMonths: [
      {
        month_start: "2026-11-01",
        opening: "25000.00",
        income: "10000.00",
        expense: "5000.00",
        closing: "30000.00",
      },
      {
        month_start: "2026-12-01",
        opening: "30000.00",
        income: "5000.00",
        expense: "40000.00",
        closing: "-5000.00",
      },
    ],
    activeInstances: [],
    maturities: [
      {
        id: "chk:try-10k",
        due: "2026-12-03",
        amount: "10000.00",
        currency: "TRY",
        direction: "outflow",
        kind: "check",
        label: "AKR ÇELİK SANAYİ",
      },
      {
        id: "chk:usd-1k",
        due: "2026-12-03",
        amount: "1000.00",
        currency: "USD",
        direction: "outflow",
        kind: "check",
        label: "GLOBAL TOOLING GMBH",
      },
      {
        id: "ins:eur-1700",
        due: "2026-12-15",
        amount: "1700.00",
        currency: "EUR",
        direction: "outflow",
        kind: "loan_installment",
        label: "Denizbank İhracat Exim Kredisi EUR",
      },
    ],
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
    treasuryRows: [],
    forecastRows: [],
    checkPortfolio: [],
    ...overrides,
  };
}

function baseRawSecondary(): OverviewRawSecondary {
  return {
    incomeLines: [],
    costModels: [],
    lastReport: null,
    reminderCounts: [],
    approvedExternal: [],
  };
}

describe("overview-snapshot maturities döviz güvenliği (DEC-F04-01 & DEC-F04-02)", () => {
  const TODAY = "2026-11-28";

  it("loadOverviewPrimary SQL CTE'si c.currency, l.currency ve kalan taksit tutarını seçer", async () => {
    const capturedQueries: string[] = [];
    const fakePool = {
      async query(sql: string) {
        capturedQueries.push(sql);
        return { rows: [{}], rowCount: 1 };
      },
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await loadOverviewPrimary(fakePool as any, TODAY);
    expect(capturedQueries).toHaveLength(1);
    const sql = capturedQueries[0]!;
    expect(sql).toContain("coalesce(c.currency, 'TRY') as currency");
    expect(sql).toContain("coalesce(l.currency, 'TRY') as currency");
    expect(sql).toContain("greatest(li.amount - coalesce(li.paid_amount, 0), 0)");
  });

  it("kur yokken 10.000 TRY + 1.000 USD çek dualRunway ve 30G kartlarında ASLA 1:1 toplanmaz; eksik kurlar işaretlenir", () => {
    const primary = computeOverviewPrimary(baseRawPrimary({ fxRates: [] }), TODAY);

    // 25.000 TRY açılış kasası karşısında yalnız 10.000 TRY çek düşülür (kalan +15.000 TRY >= 0).
    expect(primary.dualRunway?.floorBreached).toBe(false);
    expect(primary.dualRunway?.floorRunwayDays).toBe(91);
    expect(primary.maturityMissingFxCurrencies).toEqual(["EUR", "USD"]);
    expect(primary.unconvertedForeignMaturityCount).toBe(2);

    const secondary = computeOverviewSecondary(primary, baseRawSecondary());
    // 2026-12 negatif kasa (-5.000) + 10.000 TRY borç servisi -> debt_pressure aksiyonu üretilir
    const debtProof = secondary.proofByActionKey.debt_pressure ?? [];
    expect(debtProof[0]?.key).toBe("debt_pressure_months");

    // 10.000 TRY + 1.000 USD kur yokken 11.000 TL OLMAMALI -> yalnız 10.000 TL + eksik kur şerhi!
    const rawNoTryCheck = computeOverviewPrimary(
      baseRawPrimary({
        cashMonths: [
          {
            month_start: "2026-12-01",
            opening: "5000.00",
            income: "0.00",
            expense: "0.00",
            closing: "5000.00",
          },
        ],
        fxRates: [],
      }),
      TODAY,
    );
    expect(rawNoTryCheck.dualRunway?.floorBreached).toBe(true); // 5.000 - 10.000 TRY = -5.000 < 0
    expect(rawNoTryCheck.dualRunway?.firstFloorBreachDate).toBe("2026-12-03");
  });

  it("USD=30 ve EUR=33 resmi kuru varken dualRunway 10.000 TRY + 1.000 USD = 40.000 TRY çıkışla tabanı tam gününde deler", () => {
    // 25.000 TRY açılış kasası: kur yokken delinmezken, USD=30 kuru geldiğinde
    // 2026-12-03 (+5. gün) 10.000 + (1.000 × 30) = 40.000 TRY çıkışla 25.000 - 40.000 = -15.000 < 0 olur!
    const primaryWithFx = computeOverviewPrimary(
      baseRawPrimary({
        fxRates: [
          { base_currency: "USD", rate: "30.0000", rate_date: TODAY },
          { base_currency: "EUR", rate: "33.0000", rate_date: TODAY },
        ],
      }),
      TODAY,
    );

    expect(primaryWithFx.maturityMissingFxCurrencies).toEqual([]);
    expect(primaryWithFx.unconvertedForeignMaturityCount).toBe(0);
    expect(primaryWithFx.dualRunway?.floorBreached).toBe(true);
    expect(primaryWithFx.dualRunway?.floorRunwayDays).toBe(5);
    expect(primaryWithFx.dualRunway?.firstFloorBreachDate).toBe("2026-12-03");
  });

  it("sadece 1.000 USD çek varken ve kur yokken 500 TRY açılış kasası 1:1 (-1.000 TRY gibi) delinmez", () => {
    const onlyForeignNoFx = computeOverviewPrimary(
      baseRawPrimary({
        cashMonths: [
          {
            month_start: "2026-11-01",
            opening: "500.00",
            income: "0.00",
            expense: "0.00",
            closing: "500.00",
          },
        ],
        maturities: [
          {
            id: "chk:usd-only",
            due: "2026-12-03",
            amount: "1000.00",
            currency: "USD",
            direction: "outflow",
            kind: "check",
            label: "GLOBAL TOOLING GMBH",
          },
        ],
        fxRates: [],
      }),
      TODAY,
    );

    // Eski 1:1 hatasında 500 TRY - 1.000 = -500 ile deliniyordu; artık kursuz USD 1:1 düşülmez!
    expect(onlyForeignNoFx.dualRunway?.floorBreached).toBe(false);
    expect(onlyForeignNoFx.maturityMissingFxCurrencies).toEqual(["USD"]);
    expect(onlyForeignNoFx.unconvertedForeignMaturityCount).toBe(1);
  });
});
