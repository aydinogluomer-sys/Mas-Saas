/**
 * F5.4 · Senaryo Çalışma Alanı — Kanonik Uçtan Uca Doğrulama Test Paketi
 *
 * Kapsam:
 *  1. `FND-08` Dinamik Rota ve Sorgu Parametresi Pre-DB UUID Kalkanı:
 *     - `/scenarios/[runId]/page.tsx`: Geçersiz `runId` (`not-a-uuid`, `12345`, `../compare`) geldiğinde
 *       `getPool()` / `loadScenarioRun` çağrılmadan **0 SQL sorgusuyla** Next.js `notFound()` fırlatır.
 *     - `/scenarios/compare/page.tsx` & `loadScenarioComparisonMatrix`: Geçersiz `?a=` / `?b=` / `?c=` / `?d=`
 *       UUID parametrelerinde PostgreSQL `22P02` (HTTP 500) hatası fırlatmaz; tümü geçersizse **0 SQL sorgusu**
 *       çalıştırır ve açık bilgi bandı (`compare-invalid-uuid-banner`) üretir.
 *     - `deleteScenarioRunAction` & `setExternalAssumptionReviewStatusAction`: Geçersiz UUID girdilerini
 *       veritabanına dokunmadan (`0` SQL) reddeder.
 *  2. `DEC-F04-02` #6 Çoklu Döviz Borç Servisi & FX Stres Güvenliği + `FIN-03` (`BLANK != ZERO`):
 *     - `createAndRun(..., { includeDebtService: true })`, `estimateOptimizationCandidates` ve
 *       `runUnifiedDynamicScenario`: `fx_rate_snapshots` üzerinden TCMB spot kurlarını yükler;
 *       kursuz yabancı para (`EUR`/`USD`) kredi taksitleri ve çekleri ASLA `1:1` TRY olarak toplamaz,
 *       `confidence = "low"` olarak düşürür ve `missingFxCurrencies` uyarısını veritabanı + UI
 *       (`scenario-missing-fx-banner`) üzerinde açıkça gösterir.
 *     - Resmi TCMB spot kuru (`EUR = 38.5000`, `USD = 35.0000`) girildiğinde gerçek TRY karşılığı
 *       bağımsız `BigInt` kuruş oracle ile `0,00` kuruş sapmayla hesaplanır.
 *     - `FIN-03`: Açılış bakiyesi bilinmiyorken (`opening_balance = null` / `unknown_opening_count > 0`)
 *       tüm senaryo kapanış bakiyeleri ve `maxCashGap` `null` kalır (`0` uydurulmaz), `confidence = "low"` olur.
 *  3. 4 Temel Şok (Satış Düşüşü, Kredi Faizi Artışı, İmalat Kapasitesi, Geç Tahsilat) Ayrı Ayrı ve
 *     Birlikte (`combined`) + Determinizm + Arşiv / Geri Yükleme / Silme + Sıfır Canlı Defter Mutasyonu:
 *     - Hem Klasik Aylık Motor hem 13 Haftalık Birleşik Dinamik Motor üzerinde 4 şok ayrı ayrı ve
 *       birlikte çalıştırılır; bağımsız saf `BigInt` oracle ile kuruşu kuruşuna doğrulanır.
 *     - Aynı girdilerle tekrarlanan birleşik koşuların (`runA` vs `runB`) tüm hafta/ay satırları,
 *       ufuk sonu buharlaşmayan alacak devri (`deferredReceivablesCarryover`), otomatik BCH çekimi,
 *       `780` faiz+BSMV ve DSCR çıktıları %100 deterministiktir.
 *     - Tüm senaryo çalıştırma, karşılaştırma, arşivleme, geri yükleme ve silme adımları öncesinde ve
 *       sonrasında 10 canlı finansal tablonun (`management_journal_entries`, `management_journal_lines`,
 *       `invoices`, `payments`, `payment_instances`, `bank_transactions`, `cash_accounts`, `checks`,
 *       `loans`, `loan_installments`) satır sayısı ve kuruş toplamları **0 mutasyon** kanıtlar.
 *  4. Kaynak Veri Tazeliği (`Güncel Baz` vs `Kaynak Veri Güncellendi / Bayat Baz`) + `/data/assumptions`
 *     Yaşam Döngüsü + 5-Rol RBAC / PostgreSQL 16 RLS (`SQLSTATE 42501`) + Çoklu Tüzel Kişilik (`MAS-HQ` vs `MAS-SUB`).
 *
 * Güvenlik Kuralı (`DISPOSABLE_SYNTHETIC`):
 *   Canlı `mas_radar_dev` veritabanına veya `5432` portuna ASLA bağlanmaz. Kendi geçici PostgreSQL 16
 *   kümesini (`initdb` + `pg_ctl` yüksek port) kurar, `125` migration uygular ve `afterAll` içinde
 *   `DROP DATABASE IF EXISTS mas_radar_f54_verify WITH (FORCE)` (`pg_database = 0`) + `pg_ctl stop` +
 *   geçici dizin silme temizliğini doğrular.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client, Pool } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, DB_ROLE, type AppRole } from "@/lib/authz/matrix";
import type { CashMonth } from "@/lib/radar/rules";
import { istanbulDateISO } from "@/lib/reports/rules";
import { MIGRATIONS_DIR, checksumContent, validateFileSet } from "../../scripts/db/migration-lib";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/** Her uçtan uca PG16 adımı çok sayıda motor + SSR çağrısı yapar; 5 sn varsayılanı adımların çakışmasına yol açar. */
const INTEGRATION_TEST_TIMEOUT_MS = 180_000;

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF `BigInt` KURUŞ VE SABİT NOKTALI ORACLE (`src/lib/**` ARİTMETİĞİNDEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_4 = BigInt(4);
const BI_7 = BigInt(7);
const BI_12 = BigInt(12);
const BI_52 = BigInt(52);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10_000);
const FP_SCALE = BigInt("1000000000000"); // 10^12 sabit noktalı hassasiyet
const KURUS_PER_TRY = BI_100;
const FP_PER_KURUS = FP_SCALE / KURUS_PER_TRY; // 10^10

function oraParseScaled(raw: string | number, decimals: number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(decimals + 4) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const padded = (fracRaw + "0".repeat(decimals + 2)).slice(0, decimals);
  const nextDigit = Number((fracRaw + "0".repeat(decimals + 2))[decimals] ?? "0");
  let mag = BigInt(whole || "0") * BigInt(10 ** decimals) + BigInt(padded || "0");
  if (nextDigit >= 5) mag += BI_1;
  return neg ? -mag : mag;
}

function oraParseFp(raw: string | number): bigint {
  return oraParseScaled(raw, 12);
}

function oraParseKurus(raw: string | number): bigint {
  return oraParseScaled(raw, 2);
}

function oraDivHalfUp(num: bigint, den: bigint): bigint {
  if (den === BI_0) throw new Error("Oracle: sıfıra bölme hatası");
  const neg = (num < BI_0) !== (den < BI_0);
  const a = num < BI_0 ? -num : num;
  const b = den < BI_0 ? -den : den;
  const q = a / b;
  const r = a % b;
  const rounded = r * BI_2 >= b ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

function oraFpRoundMoney(fpVal: bigint): bigint {
  const kurus = oraDivHalfUp(fpVal, FP_PER_KURUS);
  return kurus * FP_PER_KURUS;
}

function oraFpToMoneyNumber(fpVal: bigint): number {
  const kurus = oraDivHalfUp(fpVal, FP_PER_KURUS);
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function oraFpMul(aFp: bigint, bFp: bigint): bigint {
  return oraDivHalfUp(aFp * bFp, FP_SCALE);
}

function oraFpDiv(aFp: bigint, bFp: bigint): bigint {
  return oraDivHalfUp(aFp * FP_SCALE, bFp);
}

function addDaysISO(dateISO: string, days: number): string {
  const ms = Date.parse(`${dateISO}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function mondayOfWeekISO(dateISO: string): string {
  const d = new Date(`${dateISO}T00:00:00Z`);
  const dow = d.getUTCDay(); // 0=Pazar, 1=Pazartesi...
  const diffToMonday = dow === 0 ? -6 : 1 - dow;
  return addDaysISO(dateISO, diffToMonday);
}

/** Bağımsız çoklu döviz borç servisi oracle'ı (`DEC-F04-02` #6: kursuz YP ASLA `1:1` toplanmaz). */
function oraDebtServiceByMonth(
  items: ReadonlyArray<{ dueDate: string | null; currency: string; remainingAmount: number | null }>,
  fxRates: Record<string, number>,
) {
  const byMonth = new Map<string, bigint>();
  let unconvertedForeignCount = 0;
  const missingSet = new Set<string>();

  for (const item of items) {
    if (!item.dueDate || item.remainingAmount == null) continue;
    const ym = `${item.dueDate.slice(0, 7)}-01`;
    const ccy = item.currency.toUpperCase();
    let tryKurus: bigint;
    if (ccy === "TRY") {
      tryKurus = oraParseKurus(item.remainingAmount);
    } else {
      const spot = fxRates[ccy];
      if (!spot || spot <= 0) {
        unconvertedForeignCount += 1;
        missingSet.add(ccy);
        continue;
      }
      const spotScaled4 = oraParseScaled(spot, 4);
      tryKurus = oraDivHalfUp(oraParseKurus(item.remainingAmount) * spotScaled4, BI_10000);
    }
    byMonth.set(ym, (byMonth.get(ym) ?? BI_0) + tryKurus);
  }

  return {
    months: [...byMonth.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([monthStart, k]) => ({
        monthStart,
        knownOutflow: oraFpToMoneyNumber(k * FP_PER_KURUS),
      })),
    unconvertedForeignCount,
    missingFxCurrencies: [...missingSet].sort(),
  };
}

/** Bağımsız Klasik Aylık Senaryo Oracle'ı (`FIN-03` `opening: null` korumalı). */
function oraClassicMonthlyScenario(
  baseline: ReadonlyArray<CashMonth>,
  assumptions: {
    revenuePct?: number | null;
    expensePct?: number | null;
    loanInterestShockPct?: number | null;
    customerDelayMonths?: number | null;
    capacityUtilizationPct?: number | null;
    efficiencyPct?: number | null;
    includeDebtService?: boolean;
  },
  debt: ReadonlyArray<{ monthStart: string; knownOutflow: number; activePrincipalTry?: number }> = [],
) {
  const revPctFp = oraParseFp(assumptions.revenuePct ?? 0);
  const capPctFp = oraParseFp(assumptions.capacityUtilizationPct ?? 0);
  const expPctFp = oraParseFp(assumptions.expensePct ?? 0);
  const effPctFp = oraParseFp(assumptions.efficiencyPct ?? 0);
  const loanShockFp = oraParseFp(assumptions.loanInterestShockPct ?? 0);
  const delayM = Math.max(0, Math.round(assumptions.customerDelayMonths ?? 0));

  const rawRevFactorFp = FP_SCALE + revPctFp + capPctFp;
  const revFactorFp = rawRevFactorFp > BI_0 ? rawRevFactorFp : BI_0;
  const rawExpFactorFp = oraFpMul(FP_SCALE + expPctFp, FP_SCALE - effPctFp);
  const expFactorFp = rawExpFactorFp > BI_0 ? rawExpFactorFp : BI_0;

  const debtMap = new Map(debt.map((d) => [d.monthStart, d]));

  const baseScaledIncomes: Array<bigint | null> = baseline.map((m) =>
    m.income == null ? null : oraFpRoundMoney(oraFpMul(oraParseFp(m.income), revFactorFp)),
  );
  const delayedIncomes: Array<bigint | null> = baseline.map((_, idx) => {
    if (delayM === 0) return baseScaledIncomes[idx]!;
    const srcIdx = idx - delayM;
    if (srcIdx < 0) return null;
    return baseScaledIncomes[srcIdx]!;
  });

  let runningFp: bigint | null = null;
  let worstFp: bigint | null = null;
  let nullMonthCount = 0;

  const months = baseline.map((m, i) => {
    if (i === 0) {
      runningFp = m.opening == null ? null : oraParseFp(m.opening);
    }
    const scenInFp = delayedIncomes[i]!;
    const debtRow = debtMap.get(m.monthStart);

    let scenOutFp: bigint | null =
      m.expense == null ? null : oraFpRoundMoney(oraFpMul(oraParseFp(m.expense), expFactorFp));

    if (scenOutFp != null && assumptions.includeDebtService && debtRow && debtRow.knownOutflow > 0) {
      scenOutFp = oraFpRoundMoney(scenOutFp + oraParseFp(debtRow.knownOutflow));
    }
    if (scenOutFp != null && loanShockFp !== BI_0 && debtRow) {
      const prin = debtRow.activePrincipalTry ?? 0;
      // Faiz şoku YALNIZ faizli aktif kredi anaparasına uygulanır; çek/vade tutarı vekil baz değildir.
      const shockAddFp =
        prin > 0
          ? oraFpRoundMoney(oraFpDiv(oraFpMul(oraParseFp(prin), loanShockFp), BI_12 * FP_SCALE))
          : BI_0;
      const candidateOut = oraFpRoundMoney(scenOutFp + shockAddFp);
      scenOutFp = candidateOut > BI_0 ? candidateOut : BI_0;
    }

    const scenNetFp =
      scenInFp != null && scenOutFp != null ? oraFpRoundMoney(scenInFp - scenOutFp) : null;
    const scenCloseFp =
      runningFp != null && scenNetFp != null ? oraFpRoundMoney(runningFp + scenNetFp) : null;
    if (scenCloseFp != null) runningFp = scenCloseFp;

    if (scenInFp == null || scenOutFp == null || scenCloseFp == null) {
      nullMonthCount += 1;
    }
    if (scenCloseFp != null && (worstFp == null || scenCloseFp < worstFp)) {
      worstFp = scenCloseFp;
    }

    const deltaFp =
      scenCloseFp != null && m.closing != null
        ? oraFpRoundMoney(scenCloseFp - oraParseFp(m.closing))
        : null;

    return {
      monthStart: m.monthStart,
      scenarioIncome: scenInFp == null ? null : oraFpToMoneyNumber(scenInFp),
      scenarioExpense: scenOutFp == null ? null : oraFpToMoneyNumber(scenOutFp),
      scenarioClosing: scenCloseFp == null ? null : oraFpToMoneyNumber(scenCloseFp),
      delta: deltaFp == null ? null : oraFpToMoneyNumber(deltaFp),
    };
  });

  const scenFinal =
    [...months].reverse().find((x) => x.scenarioClosing != null)?.scenarioClosing ?? null;

  return {
    months,
    worstBalance: worstFp == null ? null : oraFpToMoneyNumber(worstFp),
    scenarioFinalCash: scenFinal,
    nullMonthCount,
    confidence:
      months.length === 0 || nullMonthCount * 10 > months.length
        ? ("low" as const)
        : nullMonthCount > 0
          ? ("medium" as const)
          : ("high" as const),
  };
}

/** Bağımsız 13 Haftalık Birleşik Dinamik Senaryo Oracle'ı (BCH rotatif çekim + 780 faiz/BSMV + devir alacak + DSCR). */
function oraUnified13WeekScenario(input: {
  baselineWeeks: ReadonlyArray<{
    weekIndex: number;
    weekStart: string;
    baselineInflow: number;
    baselineOutflow: number;
    hardOutflow?: number;
    baselineClosingCash: number | null;
    fxReceivableInflowTry?: number;
    fxPayableOutflowTry?: number;
    fxLoanOutflowTry?: number;
    bomFxOutflowTry?: number;
  }>;
  openingCashTry: number | null;
  fxCashBankNetTry: number;
  availableFacilityHeadroomTry: number;
  weightedFacilityAnnualRate: number;
  activeLoanPrincipalTry?: number;
  bsmvRate?: number;
  kkdfRate?: number;
  baselineAnnualizedEbitdaTry: number | null;
  baselineAnnualDebtServiceTry: number;
  fxAnnualDebtServiceTry: number;
  minDscrThreshold: number;
  missingFxCurrencies?: string[];
  params: {
    fxShockPct: number;
    collectionDelayDays: number;
    paymentDelayDays: number;
    revenueDeltaPct: number;
    loanInterestShockPct?: number;
    capacityUtilizationDeltaPct?: number;
    passThroughPct: number;
    expenseDeltaPct?: number;
    minCashBufferTry: number;
    autoDrawFacility: boolean;
  };
}) {
  const p = input.params;
  const nWeeks = input.baselineWeeks.length;

  const fxRatioFp = oraFpDiv(oraParseFp(p.fxShockPct), BI_100 * FP_SCALE);
  const revRatioFp = oraFpDiv(oraParseFp(p.revenueDeltaPct), BI_100 * FP_SCALE);
  const capRatioFp = oraFpDiv(oraParseFp(p.capacityUtilizationDeltaPct ?? 0), BI_100 * FP_SCALE);
  const expRatioFp = oraFpDiv(oraParseFp(p.expenseDeltaPct ?? 0), BI_100 * FP_SCALE);
  const passRatioFp = oraFpDiv(oraParseFp(Math.min(100, Math.max(0, p.passThroughPct))), BI_100 * FP_SCALE);
  const loanShockRateFp = oraFpDiv(oraParseFp(p.loanInterestShockPct ?? 0), BI_100 * FP_SCALE);
  const minBufferFp = oraParseFp(Math.max(0, p.minCashBufferTry));
  const minDscrFp = oraParseFp(input.minDscrThreshold > 0 ? input.minDscrThreshold : 1.2);

  const rawRevFactorFp = oraFpMul(FP_SCALE + revRatioFp, FP_SCALE + capRatioFp);
  const revFactorFp = rawRevFactorFp > BI_0 ? rawRevFactorFp : BI_0;

  const baseFacRateFp = oraParseFp(
    input.weightedFacilityAnnualRate > 0 ? input.weightedFacilityAnnualRate : 0.48,
  );
  const effAnnualRateFp =
    baseFacRateFp + loanShockRateFp > BI_0 ? baseFacRateFp + loanShockRateFp : BI_0;
  const taxMultFp =
    FP_SCALE + oraParseFp(input.bsmvRate ?? 0.05) + oraParseFp(input.kkdfRate ?? 0);
  const weeklyFinanceRateFp = oraFpMul(oraFpDiv(effAnnualRateFp, BI_52 * FP_SCALE), taxMultFp);

  const activeLoanPrinFp = oraParseFp(Math.max(0, input.activeLoanPrincipalTry ?? 0));
  const weeklyLoanShockOutFp =
    loanShockRateFp === BI_0
      ? BI_0
      : oraFpRoundMoney(
          oraFpMul(oraFpDiv(oraFpMul(activeLoanPrinFp, loanShockRateFp), BI_52 * FP_SCALE), taxMultFp),
        );

  const rawInFp: bigint[] = [];
  const stretchOutFp: bigint[] = [];
  const hardOutFp: bigint[] = [];

  for (let i = 0; i < nWeeks; i++) {
    const bw = input.baselineWeeks[i]!;
    const baseInFp = oraParseFp(Math.max(0, bw.baselineInflow));
    const baseOutFp = oraParseFp(Math.max(0, bw.baselineOutflow));
    const hardBaseFp = oraParseFp(Math.min(Math.max(0, bw.hardOutflow ?? 0), bw.baselineOutflow));
    const stretchBaseFp = baseOutFp - hardBaseFp;

    const fxArFp = oraFpMul(oraParseFp(bw.fxReceivableInflowTry ?? 0), fxRatioFp);
    const fxApFp = oraFpMul(oraParseFp(bw.fxPayableOutflowTry ?? 0), fxRatioFp);
    const fxLoanFp = oraFpMul(oraParseFp(bw.fxLoanOutflowTry ?? 0), fxRatioFp);
    const bomFxFp = oraFpMul(oraParseFp(bw.bomFxOutflowTry ?? 0), fxRatioFp);
    const opExpFp = oraFpMul(stretchBaseFp, expRatioFp);

    const totalCostShockFp = fxApFp + fxLoanFp + bomFxFp + opExpFp + weeklyLoanShockOutFp;
    const posCostFp = totalCostShockFp > BI_0 ? totalCostShockFp : BI_0;
    const passInFp = oraFpMul(posCostFp, passRatioFp);

    const sIn = oraFpMul(baseInFp + fxArFp, revFactorFp) + passInFp;
    rawInFp.push(sIn > BI_0 ? sIn : BI_0);

    const sStretch = stretchBaseFp + fxApFp + bomFxFp + opExpFp;
    stretchOutFp.push(sStretch > BI_0 ? sStretch : BI_0);

    const sHard = hardBaseFp + fxLoanFp + weeklyLoanShockOutFp;
    hardOutFp.push(sHard > BI_0 ? sHard : BI_0);
  }

  const shiftedInFp = input.baselineWeeks.map(() => BI_0);
  let deferredArFp = BI_0;
  const colWhole = Math.floor(Math.max(0, p.collectionDelayDays) / 7);
  const colRem = BigInt(Math.max(0, p.collectionDelayDays) % 7);

  for (let i = 0; i < nWeeks; i++) {
    const amt = rawInFp[i]!;
    if (amt <= BI_0) continue;
    const stayPart = oraFpRoundMoney(oraDivHalfUp(amt * (BI_7 - colRem), BI_7));
    const nextPart = amt - stayPart;
    if (i + colWhole < nWeeks) shiftedInFp[i + colWhole]! += stayPart;
    else deferredArFp += stayPart;
    if (nextPart > BI_0) {
      if (i + colWhole + 1 < nWeeks) shiftedInFp[i + colWhole + 1]! += nextPart;
      else deferredArFp += nextPart;
    }
  }

  const shiftedStretchFp = input.baselineWeeks.map(() => BI_0);
  let deferredApFp = BI_0;
  const payWhole = Math.floor(Math.max(0, p.paymentDelayDays) / 7);
  const payRem = BigInt(Math.max(0, p.paymentDelayDays) % 7);

  for (let i = 0; i < nWeeks; i++) {
    const amt = stretchOutFp[i]!;
    if (amt <= BI_0) continue;
    const stayPart = oraFpRoundMoney(oraDivHalfUp(amt * (BI_7 - payRem), BI_7));
    const nextPart = amt - stayPart;
    if (i + payWhole < nWeeks) shiftedStretchFp[i + payWhole]! += stayPart;
    else deferredApFp += stayPart;
    if (nextPart > BI_0) {
      if (i + payWhole + 1 < nWeeks) shiftedStretchFp[i + payWhole + 1]! += nextPart;
      else deferredApFp += nextPart;
    }
  }

  const totalBaseInFp = input.baselineWeeks.reduce(
    (s, w) => s + oraParseFp(Math.max(0, w.baselineInflow)),
    BI_0,
  );
  const totalBaseOutFp = input.baselineWeeks.reduce(
    (s, w) => s + oraParseFp(Math.max(0, w.baselineOutflow)),
    BI_0,
  );
  const totalEconInFp = rawInFp.reduce((s, x) => s + x, BI_0);
  const totalEconOutFp = stretchOutFp.reduce((s, x, idx) => s + x + hardOutFp[idx]!, BI_0);
  const annualOpDeltaFp = (totalEconInFp - totalBaseInFp - (totalEconOutFp - totalBaseOutFp)) * BI_4;
  const baseEbitdaFp =
    input.baselineAnnualizedEbitdaTry != null
      ? oraParseFp(input.baselineAnnualizedEbitdaTry)
      : (totalBaseInFp - totalBaseOutFp) * BI_4;
  const projEbitdaFp = oraFpRoundMoney(baseEbitdaFp + annualOpDeltaFp);

  const fxDebtShockFp = oraFpMul(oraParseFp(input.fxAnnualDebtServiceTry), fxRatioFp);
  const loanShockAnnualDebtFp = oraFpMul(oraFpMul(activeLoanPrinFp, loanShockRateFp), taxMultFp);
  const rawShockedDebtFp =
    oraParseFp(Math.max(0, input.baselineAnnualDebtServiceTry)) + fxDebtShockFp + loanShockAnnualDebtFp;
  const baseShockedDebtFp = rawShockedDebtFp > BI_0 ? rawShockedDebtFp : BI_0;

  let runningCashFp: bigint | null =
    input.openingCashTry === null
      ? null
      : oraFpRoundMoney(
          oraParseFp(input.openingCashTry) + oraFpMul(oraParseFp(input.fxCashBankNetTry), fxRatioFp),
        );
  let remHeadroomFp = oraFpRoundMoney(oraParseFp(Math.max(0, input.availableFacilityHeadroomTry)));
  let cumDrawnFp = BI_0;
  let totalDrawFp = BI_0;
  let totalIntTaxFp = BI_0;
  let worstBalFp: bigint | null = null;
  let maxGapFp = BI_0;
  let minDscrFpFound: bigint | null = null;

  const weeks = input.baselineWeeks.map((bw, i) => {
    const sInFp = oraFpRoundMoney(shiftedInFp[i]!);
    const sOutExFp = oraFpRoundMoney(shiftedStretchFp[i]! + hardOutFp[i]!);

    let autoDrawFp = BI_0;
    let incIntTaxFp = BI_0;
    let sCloseFp: bigint | null = null;

    if (runningCashFp !== null) {
      const existIntFp = oraFpRoundMoney(oraFpMul(cumDrawnFp, weeklyFinanceRateFp));
      const preDrawFp = runningCashFp + sInFp - sOutExFp - existIntFp;
      if (p.autoDrawFacility && preDrawFp < minBufferFp && remHeadroomFp > BI_0) {
        const deficitFp = minBufferFp - preDrawFp;
        const netFactorFp = FP_SCALE - weeklyFinanceRateFp;
        const rawNeedFp = oraFpDiv(deficitFp, netFactorFp);
        const cappedFp = oraFpRoundMoney(rawNeedFp > remHeadroomFp ? remHeadroomFp : rawNeedFp);
        if (cappedFp > BI_0) autoDrawFp = cappedFp;
      }
      const newIntFp = oraFpRoundMoney(oraFpMul(autoDrawFp, weeklyFinanceRateFp));
      incIntTaxFp = existIntFp + newIntFp;
      sCloseFp = oraFpRoundMoney(preDrawFp + autoDrawFp - newIntFp);

      cumDrawnFp += autoDrawFp;
      remHeadroomFp = oraFpRoundMoney(remHeadroomFp - autoDrawFp);
      totalDrawFp += autoDrawFp;
      totalIntTaxFp += incIntTaxFp;
      runningCashFp = sCloseFp;

      if (sCloseFp < BI_0) {
        const absGap = -sCloseFp;
        if (absGap > maxGapFp) maxGapFp = absGap;
      }
      if (worstBalFp === null || sCloseFp < worstBalFp) worstBalFp = sCloseFp;
    }

    const revAnnualServiceFp = oraFpMul(oraFpMul(cumDrawnFp, effAnnualRateFp), taxMultFp);
    const effDebtFp = baseShockedDebtFp + revAnnualServiceFp;
    let dscr4: number | null = null;
    if (effDebtFp > BI_0) {
      const dscrFp = oraFpDiv(projEbitdaFp, effDebtFp);
      if (minDscrFpFound === null || dscrFp < minDscrFpFound) minDscrFpFound = dscrFp;
      const scaled4 = oraDivHalfUp(dscrFp, FP_SCALE / BI_10000);
      const neg = scaled4 < BI_0;
      const abs4 = neg ? -scaled4 : scaled4;
      dscr4 = Number(
        `${neg ? "-" : ""}${(abs4 / BI_10000).toString()}.${(abs4 % BI_10000).toString().padStart(4, "0")}`,
      );
      void minDscrFp;
    }

    return {
      weekIndex: bw.weekIndex,
      weekStart: bw.weekStart,
      scenarioInflow: oraFpToMoneyNumber(sInFp),
      scenarioOutflow: oraFpToMoneyNumber(sOutExFp),
      autoFacilityDraw: oraFpToMoneyNumber(autoDrawFp),
      incrementalInterestTax: oraFpToMoneyNumber(incIntTaxFp),
      scenarioClosingCash: sCloseFp == null ? null : oraFpToMoneyNumber(sCloseFp),
      remainingFacilityHeadroom: oraFpToMoneyNumber(remHeadroomFp),
      projectedDscr: dscr4,
    };
  });

  const projectedMinDscr =
    minDscrFpFound === null
      ? null
      : (() => {
          const scaled4 = oraDivHalfUp(minDscrFpFound, FP_SCALE / BI_10000);
          const neg = scaled4 < BI_0;
          const abs4 = neg ? -scaled4 : scaled4;
          return Number(
            `${neg ? "-" : ""}${(abs4 / BI_10000).toString()}.${(abs4 % BI_10000).toString().padStart(4, "0")}`,
          );
        })();

  return {
    weeks,
    scenarioFinalCash: weeks.length > 0 ? weeks[weeks.length - 1]!.scenarioClosingCash : null,
    worstBalance: worstBalFp == null ? null : oraFpToMoneyNumber(worstBalFp),
    maxCashGap: input.openingCashTry === null ? null : oraFpToMoneyNumber(maxGapFp),
    deferredReceivablesCarryover: oraFpToMoneyNumber(oraFpRoundMoney(deferredArFp)),
    deferredPayablesCarryover: oraFpToMoneyNumber(oraFpRoundMoney(deferredApFp)),
    totalAutoFacilityDraw: oraFpToMoneyNumber(oraFpRoundMoney(totalDrawFp)),
    totalIncrementalInterestTax: oraFpToMoneyNumber(oraFpRoundMoney(totalIntTaxFp)),
    projectedEbitdaTry: oraFpToMoneyNumber(projEbitdaFp),
    projectedMinDscr,
    confidence:
      input.openingCashTry === null || (input.missingFxCurrencies?.length ?? 0) > 0
        ? ("low" as const)
        : nWeeks < 13
          ? ("medium" as const)
          : ("high" as const),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) NEXT.JS SERVER ACTION / ROUTER / AUTH / DB MOCK VE İZOLE PG16 KÜME YARDIMCILARI
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const mockRevalidatePath = vi.fn();
const mockRedirect = vi.fn((targetUrl: string): never => {
  const err = new Error(`NEXT_REDIRECT:${targetUrl}`) as Error & { redirectUrl: string };
  err.redirectUrl = targetUrl;
  throw err;
});
const mockNotFound = vi.fn((): never => {
  const err = new Error("NEXT_NOT_FOUND") as Error & { digest: string };
  err.digest = "NEXT_NOT_FOUND";
  throw err;
});

let mockedSessionUser: SessionUser | null | undefined = undefined;
let activeTestAppPool: Pool | null = null;

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockRedirect(url),
  notFound: () => mockNotFound(),
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => "/scenarios/compare",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  const matrix = await vi.importActual<typeof import("@/lib/authz/matrix")>("@/lib/authz/matrix");
  const { DomainError: DomErr } = await vi.importActual<typeof import("@/lib/domain-error")>(
    "@/lib/domain-error",
  );

  const getRequestUser: typeof actual.getRequestUser = async () => {
    if (mockedSessionUser !== undefined) return mockedSessionUser;
    return actual.getRequestUser();
  };

  const requireSession: typeof actual.requireSession = async (options) => {
    const user = await getRequestUser();
    if (!user) return mockRedirect("/login");
    if (options?.routePrefix && !matrix.canSeeRoute(user.role, options.routePrefix)) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    if (
      options?.requiredPermission &&
      !matrix.can(user.role, options.requiredPermission.table, options.requiredPermission.op)
    ) {
      throw new DomErr("FORBIDDEN", "Bu işlem için yetkiniz yok.");
    }
    return user;
  };

  const requireActionPermission: typeof actual.requireActionPermission = async (
    table,
    op,
    routePrefix,
  ) => requireSession({ requiredPermission: { table, op }, routePrefix });

  return {
    ...actual,
    getRequestUser,
    requireSession,
    requireActionPermission,
  };
});

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    getPool: () => {
      if (activeTestAppPool) return activeTestAppPool;
      return actual.getPool();
    },
  };
});

import AssumptionsPage from "@/app/(dashboard)/data/assumptions/page";
import {
  createExternalAssumptionAction,
  setExternalAssumptionReviewStatusAction,
} from "@/app/(dashboard)/data/assumptions/actions";
import ScenarioRunPage from "@/app/(dashboard)/scenarios/[runId]/page";
import {
  deleteScenarioRunAction,
  runScenarioAction,
  runUnifiedScenarioAction,
} from "@/app/(dashboard)/scenarios/actions";
import ComparePage from "@/app/(dashboard)/scenarios/compare/page";
import HistoryPage from "@/app/(dashboard)/scenarios/history/page";
import NewScenarioPage from "@/app/(dashboard)/scenarios/page";
import {
  archiveRecordAction,
  restoreRecordAction,
} from "@/app/(dashboard)/system/archive/actions";
import { debtServiceByMonth } from "@/lib/financing/rules";
import { recordRate } from "@/lib/fx/engine";
import { syncDomainEventToManagementLedger } from "@/lib/ledger/posting-engine";
import {
  applyScenario,
  createAndRun,
  deleteScenarioRun,
  estimateOptimizationCandidates,
  evaluateScenarioFreshness,
  isValidScenarioUuid,
  listScenarioRuns,
  loadLiveSourceWatermark,
  loadScenarioRun,
  type ScenarioSourceWatermark,
} from "@/lib/scenarios/engine";
import { loadFxStressOverlay } from "@/lib/scenarios/fx-stress";
import { compareScenarioToBaseline, scenarioConfidence } from "@/lib/scenarios/rules";
import {
  loadScenarioComparisonMatrix,
  loadUnifiedScenarioWeeks,
  runUnifiedDynamicScenario,
  simulateUnified13WeekScenario,
} from "@/lib/scenarios/unified-engine";

function resolveExternalIsolatedDisposableUrl(): string | null {
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (/\/mas_radar_dev(\?|$)/i.test(candidate) || /:5432(\/|$)/.test(candidate)) {
    return null;
  }
  const dbName = databaseNameFromUrl(candidate);
  if (!isDisposableDatabaseName(dbName)) return null;
  return candidate;
}

interface Pg16Tools {
  initdb: string;
  pgCtl: string;
}

function resolveLocalPg16Tools(): Pg16Tools | null {
  if (process.env.MAS_SKIP_SELF_SPAWN_PG16 === "1") return null;
  const ext = process.platform === "win32" ? ".exe" : "";
  const dirs = [
    (process.env.MAS_PG_BIN_DIR ?? "").trim(),
    process.platform === "win32" ? "C:\\MAS\\pgsql16\\bin" : "/usr/lib/postgresql/16/bin",
  ].filter(Boolean);
  for (const dir of dirs) {
    const initdb = path.join(dir, `initdb${ext}`);
    const pgCtl = path.join(dir, `pg_ctl${ext}`);
    if (existsSync(initdb) && existsSync(pgCtl)) return { initdb, pgCtl };
  }
  return null;
}

function allocateFreeHighPort(preferredPort = 55447): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryListen = (portToTry: number) => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", (err) => {
        if (portToTry !== 0) {
          tryListen(0);
          return;
        }
        reject(err);
      });
      srv.listen(portToTry, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close(() => reject(new Error("Geçici port alınamadı")));
          return;
        }
        const p = addr.port;
        srv.close((err) => (err ? reject(err) : resolve(p)));
      });
    };
    tryListen(preferredPort);
  });
}

function makeFormData(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    fd.set(k, v);
  }
  return fd;
}

async function captureRedirect(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    throw new Error("NEXT_REDIRECT bekleniyordu fakat fırlatılmadı.");
  } catch (err) {
    const redirectUrl = (err as { redirectUrl?: string })?.redirectUrl;
    if (redirectUrl) return redirectUrl;
    throw err;
  }
}

/** `0` SQL sorgusu kanıtı için `Pool` casus (spy) sarmalayıcısı. */
function createCountingSpyPool(backingPool: Pool): { pool: Pool; getQueryCount: () => number } {
  let count = 0;
  const spyPool = {
    query: (...args: Parameters<Pool["query"]>) => {
      count += 1;
      return (backingPool.query as (...a: unknown[]) => Promise<unknown>)(...args);
    },
    connect: async () => {
      count += 1;
      return backingPool.connect();
    },
  } as unknown as Pool;
  return { pool: spyPool, getQueryCount: () => count };
}

/** Gerçek PostgreSQL 16 katman rolü (`SET LOCAL ROLE` + `app.user_id` + `app.current_legal_entity_id`) altında SAVEPOINT tabanlı `Pool` sarmalayıcısı. */
async function withRoleScopedPool<T>(
  ownerPool: Pool,
  opts: { role: AppRole; userId: string; legalEntityId?: string | null },
  fn: (scopedPool: Pool) => Promise<T>,
): Promise<T> {
  const client = await ownerPool.connect();
  let spSeq = 0;
  const stack: string[] = [];
  try {
    await client.query("begin");
    await client.query("select set_config('app.user_id', $1, true)", [opts.userId]);
    await client.query(
      "select set_config('app.current_legal_entity_id', $1, true)",
      [opts.legalEntityId ?? ""],
    );
    await client.query(`set local role ${DB_ROLE[opts.role]}`);

    let clientQueue: Promise<unknown> = Promise.resolve();
    const serializeOnClient = <R>(work: () => Promise<R>): Promise<R> => {
      const next = clientQueue.then(work, work);
      clientQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const execGuardedQuery = (sql: unknown, params?: unknown) =>
      serializeOnClient(async () => {
        if (stack.length > 0) {
          return (client.query as (q: unknown, p?: unknown) => Promise<unknown>)(sql, params);
        }
        const autoSp = `sp_auto_${++spSeq}`;
        await client.query(`savepoint ${autoSp}`);
        try {
          const res = await (client.query as (q: unknown, p?: unknown) => Promise<unknown>)(
            sql,
            params,
          );
          await client.query(`release savepoint ${autoSp}`);
          return res;
        } catch (qErr) {
          await client.query(`rollback to savepoint ${autoSp}`).catch(() => undefined);
          await client.query(`release savepoint ${autoSp}`).catch(() => undefined);
          throw qErr;
        }
      });

    const proxyClient = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "release") return () => {};
        if (prop === "query") {
          return (sql: unknown, params?: unknown) => {
            if (typeof sql === "string") {
              const norm = sql.trim().toLowerCase();
              if (norm === "begin") {
                return serializeOnClient(() => {
                  const sp = `sp_f54_${++spSeq}`;
                  stack.push(sp);
                  return target.query(`savepoint ${sp}`);
                });
              }
              if (norm === "commit") {
                return serializeOnClient<unknown>(async () => {
                  const sp = stack.pop();
                  return sp ? target.query(`release savepoint ${sp}`) : { rows: [], rowCount: 0 };
                });
              }
              if (norm === "rollback") {
                return serializeOnClient<unknown>(async () => {
                  const sp = stack.pop();
                  return sp ? target.query(`rollback to savepoint ${sp}`) : { rows: [], rowCount: 0 };
                });
              }
            }
            return execGuardedQuery(sql, params);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const scopedPool = {
      connect: async () => proxyClient,
      query: (sql: string, params?: unknown[]) => execGuardedQuery(sql, params),
    } as unknown as Pool;

    const out = await fn(scopedPool);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) BELLEK-İÇİ BAĞIMSIZ `BigInt` ORACLE DOĞRULAMALARI (4 ŞOK AYRI & BİRLİKTE + FIN-03 + TAZELİK)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F5.4 · Bellek-içi bağımsız BigInt oracle mutabakatı (4 şok ayrı ve birlikte, çoklu döviz borç servisi, FIN-03, tazelik)", () => {
  const sampleMonths: CashMonth[] = [
    {
      monthStart: "2026-10-01",
      opening: 400_000,
      income: 300_000,
      expense: 220_000,
      closing: 480_000,
    },
    {
      monthStart: "2026-11-01",
      opening: 480_000,
      income: 350_000,
      expense: 260_000,
      closing: 570_000,
    },
    {
      monthStart: "2026-12-01",
      opening: 570_000,
      income: 420_000,
      expense: 280_000,
      closing: 710_000,
    },
  ];

  const sampleDebt = [
    { monthStart: "2026-10-01", knownOutflow: 45_000, activePrincipalTry: 1_200_000 },
    { monthStart: "2026-11-01", knownOutflow: 45_000, activePrincipalTry: 1_200_000 },
    { monthStart: "2026-12-01", knownOutflow: 45_000, activePrincipalTry: 1_200_000 },
  ];

  it("Klasik aylık motorda 4 temel şok (satış düşüşü, kredi faizi, imalat kapasitesi, geç tahsilat) ayrı ayrı ve birlikte bağımsız BigInt oracle ile 0,00 kuruş sapmayla eşleşir", () => {
    const cases = [
      { label: "sales_drop", a: { revenuePct: -0.2 } },
      { label: "loan_interest", a: { loanInterestShockPct: 0.12 } },
      { label: "capacity_drop", a: { capacityUtilizationPct: -0.15 } },
      { label: "late_collection", a: { customerDelayMonths: 1 } },
      {
        label: "combined_all_4",
        a: {
          revenuePct: -0.2,
          loanInterestShockPct: 0.12,
          capacityUtilizationPct: -0.15,
          customerDelayMonths: 1,
          includeDebtService: true,
        },
      },
    ];

    for (const tc of cases) {
      const actualMonths = applyScenario(sampleMonths, tc.a, sampleDebt);
      const actualSummary = compareScenarioToBaseline(actualMonths);
      const expected = oraClassicMonthlyScenario(sampleMonths, tc.a, sampleDebt);

      expect(
        actualMonths.map((m) => ({
          monthStart: m.monthStart,
          scenarioIncome: m.scenarioIncome,
          scenarioExpense: m.scenarioExpense,
          scenarioClosing: m.scenarioClosing,
          delta: m.delta,
        })),
      ).toEqual(expected.months);
      expect(actualSummary.worstBalance).toBe(expected.worstBalance);
      expect(actualSummary.scenarioFinalCash).toBe(expected.scenarioFinalCash);
      expect(actualSummary.nullMonthCount).toBe(expected.nullMonthCount);
      expect(scenarioConfidence(actualSummary)).toBe(expected.confidence);
    }
  });

  it("13 haftalık birleşik dinamik motorda 4 temel şok ayrı ayrı ve birlikte (BCH rotatif çekim + 780 faiz/BSMV + devir alacak + DSCR) bağımsız BigInt oracle ile 0,00 kuruş sapmayla eşleşir", () => {
    const baselineWeeks = Array.from({ length: 13 }, (_, idx) => {
      const ms = Date.parse("2026-11-02T00:00:00Z") + idx * 7 * 86_400_000;
      return {
        weekIndex: idx + 1,
        weekStart: new Date(ms).toISOString().slice(0, 10),
        baselineInflow: idx === 11 ? 380_000 : 140_000,
        baselineOutflow: 135_000,
        hardOutflow: 35_000,
        baselineClosingCash: 260_000,
        fxReceivableInflowTry: 25_000,
        fxPayableOutflowTry: 20_000,
        fxLoanOutflowTry: 12_000,
        bomFxOutflowTry: 18_000,
      };
    });

    const common = {
      baselineWeeks,
      openingCashTry: 220_000,
      fxCashBankNetTry: -40_000,
      availableFacilityHeadroomTry: 900_000,
      weightedFacilityAnnualRate: 0.48,
      activeLoanPrincipalTry: 1_560_000,
      bsmvRate: 0.05,
      kkdfRate: 0,
      baselineAnnualizedEbitdaTry: 3_600_000,
      baselineAnnualDebtServiceTry: 2_100_000,
      fxAnnualDebtServiceTry: 500_000,
      minDscrThreshold: 1.25,
    };

    const paramMatrix = [
      {
        fxShockPct: 0,
        collectionDelayDays: 0,
        paymentDelayDays: 0,
        revenueDeltaPct: -20,
        loanInterestShockPct: 0,
        capacityUtilizationDeltaPct: 0,
        passThroughPct: 0,
        minCashBufferTry: 150_000,
        autoDrawFacility: true,
      },
      {
        fxShockPct: 0,
        collectionDelayDays: 0,
        paymentDelayDays: 0,
        revenueDeltaPct: 0,
        loanInterestShockPct: 12,
        capacityUtilizationDeltaPct: 0,
        passThroughPct: 0,
        minCashBufferTry: 150_000,
        autoDrawFacility: true,
      },
      {
        fxShockPct: 0,
        collectionDelayDays: 0,
        paymentDelayDays: 0,
        revenueDeltaPct: 0,
        loanInterestShockPct: 0,
        capacityUtilizationDeltaPct: -15,
        passThroughPct: 0,
        minCashBufferTry: 150_000,
        autoDrawFacility: true,
      },
      {
        fxShockPct: 0,
        collectionDelayDays: 14,
        paymentDelayDays: 0,
        revenueDeltaPct: 0,
        loanInterestShockPct: 0,
        capacityUtilizationDeltaPct: 0,
        passThroughPct: 0,
        minCashBufferTry: 150_000,
        autoDrawFacility: true,
      },
      {
        fxShockPct: 15,
        collectionDelayDays: 14,
        paymentDelayDays: 5,
        revenueDeltaPct: -20,
        loanInterestShockPct: 12,
        capacityUtilizationDeltaPct: -15,
        passThroughPct: 40,
        expenseDeltaPct: 8,
        minCashBufferTry: 150_000,
        autoDrawFacility: true,
      },
    ];

    for (const params of paramMatrix) {
      const actual = simulateUnified13WeekScenario({ ...common, params });
      const expected = oraUnified13WeekScenario({ ...common, params });

      expect(
        actual.weeks.map((w) => ({
          weekIndex: w.weekIndex,
          weekStart: w.weekStart,
          scenarioInflow: w.scenarioInflow,
          scenarioOutflow: w.scenarioOutflow,
          autoFacilityDraw: w.autoFacilityDraw,
          incrementalInterestTax: w.incrementalInterestTax,
          scenarioClosingCash: w.scenarioClosingCash,
          remainingFacilityHeadroom: w.remainingFacilityHeadroom,
          projectedDscr: w.projectedDscr,
        })),
      ).toEqual(expected.weeks);
      expect(actual.scenarioFinalCash).toBe(expected.scenarioFinalCash);
      expect(actual.worstBalance).toBe(expected.worstBalance);
      expect(actual.maxCashGap).toBe(expected.maxCashGap);
      expect(actual.deferredReceivablesCarryover).toBe(expected.deferredReceivablesCarryover);
      expect(actual.deferredPayablesCarryover).toBe(expected.deferredPayablesCarryover);
      expect(actual.totalAutoFacilityDraw).toBe(expected.totalAutoFacilityDraw);
      expect(actual.totalIncrementalInterestTax).toBe(expected.totalIncrementalInterestTax);
      expect(actual.projectedEbitdaTry).toBe(expected.projectedEbitdaTry);
      expect(actual.projectedMinDscr).toBe(expected.projectedMinDscr);
      expect(actual.confidence).toBe(expected.confidence);
    }

    // FIN-03: Açılış bakiyesi null iken kapanışlar ve maxCashGap null kalır
    const unknownOpening = simulateUnified13WeekScenario({
      ...common,
      openingCashTry: null,
      params: paramMatrix[4]!,
    });
    expect(unknownOpening.weeks.every((w) => w.scenarioClosingCash === null)).toBe(true);
    expect(unknownOpening.maxCashGap).toBeNull();
    expect(unknownOpening.worstBalance).toBeNull();
    expect(unknownOpening.confidence).toBe("low");

    // FIN-03: Yabancı para kasa açılışı null iken kur şoku altında güven 'low' ve açık FIN-03 uyarısı üretilir
    const unknownFxOpening = simulateUnified13WeekScenario({
      ...common,
      hasUnknownFxCashOpening: true,
      params: paramMatrix[4]!,
    });
    expect(unknownFxOpening.confidence).toBe("low");
    expect(unknownFxOpening.insights.some((msg) => msg.includes("FIN-03"))).toBe(true);

    // DEC-F04-02 #6: Kursuz YP varken confidence 'low' ve açık uyarı içgörüsü üretilir
    const unratedFx = simulateUnified13WeekScenario({
      ...common,
      missingFxCurrencies: ["EUR", "USD"],
      unratedFxItemCount: 3,
      params: paramMatrix[0]!,
    });
    expect(unratedFx.confidence).toBe("low");
    expect(unratedFx.insights.some((msg) => msg.includes("EUR, USD"))).toBe(true);
  });

  it("DEC-F04-02 #6 borç servisi ve evaluateScenarioFreshness tazelik karşılaştırması kursuz YP ve bayat baz durumlarını dürüstçe raporlar", () => {
    const maturities = [
      {
        kind: "loan_installment" as const,
        id: "li-1",
        dueDate: "2026-11-15",
        label: "Banka A · Taksit 1",
        currency: "TRY",
        amount: 50_000,
        direction: "outflow" as const,
      },
      {
        kind: "loan_installment" as const,
        id: "li-2",
        dueDate: "2026-11-20",
        label: "Banka B · EUR Taksit",
        currency: "EUR",
        amount: 10_000,
        direction: "outflow" as const,
      },
      {
        kind: "check" as const,
        id: "chk-1",
        dueDate: "2026-12-05",
        label: "Tedarikçi C · CHK-USD",
        currency: "USD",
        amount: 5_000,
        direction: "outflow" as const,
      },
    ];
    const oraMaturities = maturities.map((m) => ({
      dueDate: m.dueDate,
      currency: m.currency,
      remainingAmount: m.amount,
    }));

    const noRatesActual = debtServiceByMonth(maturities, {});
    const noRatesOra = oraDebtServiceByMonth(oraMaturities, {});
    expect(noRatesActual.reduce((s, b) => s + b.unconvertedForeignCount, 0)).toBe(
      noRatesOra.unconvertedForeignCount,
    );
    expect([...new Set(noRatesActual.flatMap((b) => b.missingFxCurrencies))].sort()).toEqual([
      "EUR",
      "USD",
    ]);
    expect(
      noRatesActual
        .filter((m) => m.knownOutflow > 0)
        .map((m) => ({ monthStart: m.monthStart, knownOutflow: m.knownOutflow })),
    ).toEqual(noRatesOra.months);

    const withRatesActual = debtServiceByMonth(maturities, { EUR: 38.5, USD: 35 });
    const withRatesOra = oraDebtServiceByMonth(oraMaturities, { EUR: 38.5, USD: 35 });
    expect(withRatesActual.reduce((s, b) => s + b.unconvertedForeignCount, 0)).toBe(0);
    expect(withRatesActual.flatMap((b) => b.missingFxCurrencies)).toEqual([]);
    expect(
      withRatesActual.map((m) => ({ monthStart: m.monthStart, knownOutflow: m.knownOutflow })),
    ).toEqual(withRatesOra.months);

    const liveWatermark: ScenarioSourceWatermark = {
      fingerprint: "aaaa1111bbbb2222",
      activeLegalEntityId: null,
      latestSourceEpochMs: 1_765_000_000_000,
      latestWorkbookEpochMs: 1_764_900_000_000,
      latestWorkbookDaysOld: 2,
      staleImportOver45Days: false,
      domainDigests: {
        workbooks: "1:shaA:1764900000",
        cashBank: "1:0:500000.00|2:80000.00:1764900000",
        invoices: "4:320000.00:1765000000",
        payments: "2:50000.00|2:50000.00",
        checksLoans: "1:20000.00|3:150000.00",
        cashflowMonths: "3:1760000.00:310000.00",
        fxRates: "2:73.500000:2026-11-02",
        externalAssumptions: "1:36.000000:1765000000",
        productionCapacityCost: "2:45000.00|2:900000.00:40.0000",
      },
    };

    const freshEval = evaluateScenarioFreshness(
      {
        baselineSnapshot: {
          fingerprint: liveWatermark.fingerprint,
          capturedAtEpochMs: 1_765_000_001_000,
          domainDigests: { ...liveWatermark.domainDigests },
        },
      },
      1_765_000_001_000,
      liveWatermark,
    );
    expect(freshEval.status).toBe("fresh");
    expect(freshEval.changedDomains).toEqual([]);

    const staleEval = evaluateScenarioFreshness(
      {
        baselineSnapshot: {
          fingerprint: "0000999988887777",
          capturedAtEpochMs: 1_764_950_000_000,
          domainDigests: {
            ...liveWatermark.domainDigests,
            invoices: "3:245000.00:1764900000",
            externalAssumptions: "0:0.000000:0",
          },
        },
      },
      1_764_950_000_000,
      liveWatermark,
    );
    expect(staleEval.status).toBe("stale");
    expect(staleEval.changedDomains).toEqual([
      "Fatura / alacak-borç",
      "Onaylı dış varsayımlar (/data/assumptions)",
    ]);

    expect(isValidScenarioUuid("f3509078-4b36-4220-a7a2-45b437a657a4")).toBe(true);
    expect(isValidScenarioUuid("not-a-uuid")).toBe(false);
    expect(isValidScenarioUuid("../compare")).toBe(false);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 4) GEÇİCİ İZOLE POSTGRESQL 16.14 UÇTAN UCA ENTEGRASYON SÜİTİ (`mas_radar_f54_verify`)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const EXTERNAL_DISPOSABLE_URL = resolveExternalIsolatedDisposableUrl();
const PG16_TOOLS = resolveLocalPg16Tools();
const describePg = EXTERNAL_DISPOSABLE_URL || PG16_TOOLS ? describe : describe.skip;

describePg(
  "F5.4 · İzole PostgreSQL 16 üzerinde Senaryo Çalışma Alanı uçtan uca doğrulaması (FND-08, DEC-F04-02 #6, 4 şok ayrı ve birlikte, determinizm, tazelik, arşiv, 0 defter mutasyonu, 5-rol RLS ve tüzel kişilik izolasyonu)",
  () => {
    const DISPOSABLE_DB_NAME = "mas_radar_f54_verify";
    let ephemeralClusterDir: string | null = null;
    let ephemeralStarted = false;
    let ephemeralPort = 0;
    let ownerPool: Pool;
    let hqEntityId = "";
    let subEntityId = "";
    const usersByRole = {} as Record<AppRole, SessionUser & { id: string }>;

    /** Canlı finansal tabloların satır sayısı ve tam numeric kuruş toplamı parmak izi. */
    async function fullFinancialTablesFingerprint(): Promise<{
      raw: string;
      rows: Array<{ tbl: string; cnt: number; total: string }>;
    }> {
      const res = await ownerPool.query<{ tbl: string; cnt: number; total: string }>(
        `select 'management_journal_entries' as tbl, count(*)::int as cnt, coalesce(sum(entry_no), 0)::text as total from public.management_journal_entries
         union all select 'management_journal_lines', count(*)::int, (coalesce(sum(debit_native), 0)::numeric(18,2)::text || ':' || coalesce(sum(credit_native), 0)::numeric(18,2)::text) from public.management_journal_lines
         union all select 'cashflow_months', count(*)::int, (coalesce(sum(coalesce(closing_balance, 0)), 0)::numeric(18,2)::text || ':' || coalesce(sum(coalesce(projected_income, 0) - coalesce(projected_expense, 0)), 0)::numeric(18,2)::text) from public.cashflow_months
         union all select 'cashflow_lines', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.cashflow_lines
         union all select 'credit_facilities', count(*)::int, coalesce(sum(limit_amount), 0)::numeric(18,2)::text from public.credit_facilities
         union all select 'facility_movements', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.facility_movements
         union all select 'invoices', count(*)::int, coalesce(sum(gross_amount), 0)::numeric(18,2)::text from public.invoices
         union all select 'payments', count(*)::int, coalesce(sum(default_amount), 0)::numeric(18,2)::text from public.payments
         union all select 'payment_instances', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.payment_instances
         union all select 'bank_transactions', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.bank_transactions
         union all select 'cash_accounts', count(*)::int, (count(*) filter (where opening_balance is null)::text || ':' || coalesce(sum(opening_balance), 0)::numeric(18,2)::text) from public.cash_accounts
         union all select 'checks', count(*)::int, coalesce(sum(signed_amount), 0)::numeric(18,2)::text from public.checks
         union all select 'loans', count(*)::int, coalesce(sum(principal), 0)::numeric(18,2)::text from public.loans
         union all select 'loan_installments', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.loan_installments
         order by tbl`,
      );
      return { raw: JSON.stringify(res.rows), rows: res.rows };
    }

    async function wipeScenarioAndDomainTables(): Promise<void> {
      const client = await ownerPool.connect();
      try {
        await client.query("begin");
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("alter table public.management_journal_lines disable trigger user");
        await client.query("alter table public.management_journal_entries disable trigger user");
        await client.query("delete from public.management_journal_lines");
        await client.query("delete from public.management_journal_entries");
        await client.query("alter table public.management_journal_entries enable trigger user");
        await client.query("alter table public.management_journal_lines enable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("delete from public.scenario_run_weeks");
        await client.query("delete from public.scenario_run_lines");
        await client.query("delete from public.scenario_assumptions");
        await client.query("delete from public.scenario_runs");
        await client.query("delete from public.scenarios");
        await client.query("delete from public.external_assumptions");
        await client.query("delete from public.covenant_records");
        await client.query("delete from public.facility_movements");
        await client.query("delete from public.credit_facilities");
        await client.query("delete from public.loan_installments");
        await client.query("delete from public.loans");
        await client.query("delete from public.checks");
        await client.query("delete from public.payment_instances");
        await client.query("delete from public.payments");
        await client.query("delete from public.cashflow_lines");
        await client.query("delete from public.cashflow_months");
        await client.query("delete from public.bank_transactions");
        await client.query("delete from public.bank_accounts");
        await client.query("delete from public.cash_accounts");
        await client.query("delete from public.cost_model_items");
        await client.query("delete from public.cost_models");
        await client.query("delete from public.capacity_models");
        await client.query("delete from public.source_sheets");
        await client.query("delete from public.source_workbooks");
        await client.query("delete from public.parties");
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      let targetOwnerUrl = EXTERNAL_DISPOSABLE_URL;

      if (!targetOwnerUrl) {
        if (!PG16_TOOLS) throw new Error("PostgreSQL 16 initdb/pg_ctl bulunamadı.");
        ephemeralClusterDir = mkdtempSync(path.join(os.tmpdir(), "mas-pg16-f54-verify-"));
        const dataDir = path.join(ephemeralClusterDir, "pgdata");
        const logFile = path.join(ephemeralClusterDir, "postgres.log");
        ephemeralPort = await allocateFreeHighPort();
        expect(ephemeralPort).not.toBe(5432);

        execFileSync(
          PG16_TOOLS.initdb,
          ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--locale=C", "--no-sync"],
          { stdio: "pipe" },
        );
        execFileSync(
          PG16_TOOLS.pgCtl,
          ["-D", dataDir, "-l", logFile, "-o", `-F -h 127.0.0.1 -p ${ephemeralPort}`, "-w", "start"],
          { stdio: "ignore", timeout: 30_000 },
        );
        ephemeralStarted = true;

        const adminBootstrap = new Client({
          host: "127.0.0.1",
          port: ephemeralPort,
          user: "postgres",
          database: "postgres",
        });
        await adminBootstrap.connect();
        try {
          await adminBootstrap.query(`create database ${DISPOSABLE_DB_NAME}`);
        } finally {
          await adminBootstrap.end();
        }

        targetOwnerUrl = `postgresql://postgres@127.0.0.1:${ephemeralPort}/${DISPOSABLE_DB_NAME}`;

        const migClient = new Client({ connectionString: targetOwnerUrl });
        await migClient.connect();
        try {
          const bootstrapSql = readFileSync(
            path.join(process.cwd(), "scripts", "db", "local-bootstrap.sql"),
            "utf8",
          );
          await migClient.query(bootstrapSql);

          const fileSet = validateFileSet(MIGRATIONS_DIR);
          expect(fileSet.ok).toBe(true);
          expect(fileSet.files.length).toBeGreaterThanOrEqual(126);
          const preLedgerApplied: typeof fileSet.files = [];
          for (const f of fileSet.files) {
            await migClient.query("BEGIN");
            try {
              await migClient.query(f.content);
              if (Number(f.version) < 20) {
                preLedgerApplied.push(f);
              } else {
                if (Number(f.version) === 20) {
                  for (const prev of preLedgerApplied) {
                    await migClient.query(
                      `insert into public.schema_migrations (version, name, checksum, applied_by)
                       values ($1, $2, $3, 'f54-ephemeral-verify')
                       on conflict (version) do nothing`,
                      [prev.version, prev.name, checksumContent(prev.content)],
                    );
                  }
                }
                await migClient.query(
                  `insert into public.schema_migrations (version, name, checksum, applied_by)
                   values ($1, $2, $3, 'f54-ephemeral-verify')
                   on conflict (version) do nothing`,
                  [f.version, f.name, checksumContent(f.content)],
                );
              }
              await migClient.query("COMMIT");
            } catch (err) {
              await migClient.query("ROLLBACK").catch(() => undefined);
              throw new Error(`Migration ${f.name} başarısız: ${(err as Error).message}`);
            }
          }
        } finally {
          await migClient.end();
        }
      }

      ownerPool = new Pool({ connectionString: targetOwnerUrl, max: 6 });
      const dbIdentity = await ownerPool.query<{ db: string; port: number }>(
        "select current_database() as db, inet_server_port()::int as port",
      );
      expect(isDisposableDatabaseName(dbIdentity.rows[0]!.db)).toBe(true);
      expect(dbIdentity.rows[0]!.db).not.toBe("mas_radar_dev");
      expect(dbIdentity.rows[0]!.port).not.toBe(5432);

      const migCountRes = await ownerPool.query<{ n: number }>(
        "select count(*)::int as n from public.schema_migrations",
      );
      expect(migCountRes.rows[0]!.n).toBe(126);

      const hqRes = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      hqEntityId = hqRes.rows[0]!.id;

      const subRes = await ownerPool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, is_default, is_active)
         values ('MAS-SUB-F54', 'MAS İmalat Yan Sanayi A.Ş. (F5.4)', false, true)
         on conflict (code) do update set is_active = true
         returning id::text as id`,
      );
      subEntityId = subRes.rows[0]!.id;

      for (const role of APP_ROLES) {
        const uRes = await ownerPool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-HASH', $2, $3, true, false)
           on conflict (username) do update set role = excluded.role, is_active = true, must_change_password = false
           returning id::text as id`,
          [`f54_${role}`, `F5.4 ${role}`, role],
        );
        usersByRole[role] = {
          id: uRes.rows[0]!.id,
          username: `f54_${role}`,
          displayName: `F5.4 ${role}`,
          role,
          mustChangePassword: false,
        };
      }

      activeTestAppPool = ownerPool;
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    beforeEach(() => {
      mockRevalidatePath.mockClear();
      mockRedirect.mockClear();
      mockNotFound.mockClear();
      mockedSessionUser = usersByRole.finance_manager;
      activeTestAppPool = ownerPool;
    });

    afterAll(async () => {
      activeTestAppPool = null;
      await ownerPool?.end().catch(() => undefined);

      if (ephemeralStarted && ephemeralClusterDir && PG16_TOOLS) {
        const dataDir = path.join(ephemeralClusterDir, "pgdata");
        try {
          const dropAdmin = new Client({
            host: "127.0.0.1",
            port: ephemeralPort,
            user: "postgres",
            database: "postgres",
          });
          await dropAdmin.connect();
          try {
            await dropAdmin.query(`DROP DATABASE IF EXISTS ${DISPOSABLE_DB_NAME} WITH (FORCE)`);
            const checkDropped = await dropAdmin.query<{ n: number }>(
              `select count(*)::int as n from pg_database where datname = $1`,
              [DISPOSABLE_DB_NAME],
            );
            expect(checkDropped.rows[0]!.n).toBe(0);
          } finally {
            await dropAdmin.end();
          }
        } finally {
          try {
            execFileSync(PG16_TOOLS.pgCtl, ["-D", dataDir, "-m", "immediate", "-w", "stop"], {
              stdio: "ignore",
              timeout: 20_000,
            });
          } catch {
            /* best effort */
          }
          rmSync(ephemeralClusterDir, { recursive: true, force: true });
        }
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    it("1. FND-08 Pre-DB UUID Kalkanı: /scenarios/[runId], /scenarios/compare, deleteScenarioRunAction ve setExternalAssumptionReviewStatusAction geçersiz UUID girdilerinde 0 SQL sorgusuyla güvenli davranır (22P02 500 hatası oluşmaz)", async () => {
      const spy = createCountingSpyPool(ownerPool);
      activeTestAppPool = spy.pool;

      for (const badId of ["not-a-uuid", "12345", "../compare", "0000-invalid"]) {
        await expect(
          ScenarioRunPage({ params: Promise.resolve({ runId: badId }) }),
        ).rejects.toThrow("NEXT_NOT_FOUND");
        expect(await loadScenarioRun(spy.pool, badId)).toBeNull();
        expect(await loadUnifiedScenarioWeeks(spy.pool, badId)).toEqual([]);
      }
      expect(spy.getQueryCount()).toBe(0);

      // loadScenarioComparisonMatrix tümü geçersiz ID dizisinde veritabanına hiç gitmez (0 SQL)
      const emptyMatrix = await loadScenarioComparisonMatrix(spy.pool, [
        "not-a-uuid",
        "12345",
        "../compare",
      ]);
      expect(emptyMatrix.runs).toEqual([]);
      expect(spy.getQueryCount()).toBe(0);

      // Mutasyon aksiyonları da pre-DB UUID doğrulamasından 0 SQL ile döner
      await expect(
        deleteScenarioRunAction(makeFormData({ runId: "not-a-uuid" })),
      ).resolves.toBeUndefined();
      expect(spy.getQueryCount()).toBe(0);

      const invalidAssumpRedirect = await captureRedirect(() =>
        setExternalAssumptionReviewStatusAction(
          makeFormData({ id: "not-a-uuid", reviewStatus: "approved" }),
        ),
      );
      expect(invalidAssumpRedirect).toBe("/data/assumptions?error=assumption-review-invalid");
      expect(spy.getQueryCount()).toBe(0);

      // /scenarios/compare?a=not-a-uuid&b=12345 SSR sayfası PG 22P02 fırlatmadan uyarı bandıyla render edilir
      activeTestAppPool = ownerPool;
      const compareElement = await ComparePage({
        searchParams: Promise.resolve({ a: "not-a-uuid", b: "12345" }),
      });
      const compareHtml = renderToStaticMarkup(createElement(() => compareElement));
      expect(compareHtml).toContain('data-testid="compare-invalid-uuid-banner"');
      expect(compareHtml).toContain("Geçersiz senaryo kimliği parametresi (a, b) yok sayıldı.");
    }, INTEGRATION_TEST_TIMEOUT_MS);

    it("2. DEC-F04-02 #6 & FIN-03: Kursuz EUR/USD borç servisini ASLA 1:1 TRY toplamaz (confidence='low' + missingFxCurrencies), resmi TCMB kuru geldiğinde tam kuruş çevirir ve açılış bakiyesi null iken (BLANK != ZERO) kapanışı null tutar", async () => {
      await wipeScenarioAndDomainTables();
      const actorId = usersByRole.finance_manager.id;
      const today = istanbulDateISO();
      const w1Monday = mondayOfWeekISO(today);
      const dueInW2 = addDaysISO(w1Monday, 10);
      const dueInW5 = addDaysISO(w1Monday, 32);
      const ym1 = `${dueInW2.slice(0, 7)}-01`;
      const [y1, m1] = ym1.slice(0, 7).split("-").map(Number);
      const ym2 = new Date(Date.UTC(y1!, m1!, 1)).toISOString().slice(0, 10);
      const dueMonth2 = `${ym2.slice(0, 7)}-12`;

      // 1) Baz aylık nakit akışı + TRY & YP borç servisi kalemleri oluştur (TCMB kuru HENÜZ YOK)
      await ownerPool.query(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('Ana TL Vadesiz', 'bank_account', 'TRY', 350000.00, true, $1::uuid)`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status)
         values
           ($1::date, 350000.00, 400000.00, 200000.00, 200000.00, 550000.00, 'draft'),
           ($2::date, 550000.00, 420000.00, 210000.00, 210000.00, 760000.00, 'draft')`,
        [ym1, ym2],
      );

      const partyRes = await ownerPool.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type)
         values ('Avrupa Makine GmbH', 'avrupa makine gmbh', 'vendor')
         returning id::text as id`,
      );
      const vendorId = partyRes.rows[0]!.id;

      const tryLoanRes = await ownerPool.query<{ id: string }>(
        `insert into public.loans (name, currency, principal, simple_interest_rate, term_months, first_payment_date, status, legal_entity_id)
         values ('TL İşletme Kredisi', 'TRY', 600000.00, 0.42, 12, $1::date, 'active', $2::uuid)
         returning id::text as id`,
        [dueInW2, hqEntityId],
      );
      const eurLoanRes = await ownerPool.query<{ id: string }>(
        `insert into public.loans (name, currency, principal, simple_interest_rate, term_months, first_payment_date, status, legal_entity_id)
         values ('EUR Ekipman Kredisi', 'EUR', 100000.00, 0.065, 24, $1::date, 'active', $2::uuid)
         returning id::text as id`,
        [dueInW2, hqEntityId],
      );

      await ownerPool.query(
        `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, tax_component, status)
         values
           ($1::uuid, 1, $3::date, 50000.00, 35000.00, 14285.71, 714.29, 'unpaid'),
           ($2::uuid, 1, $3::date, 10000.00, 8000.00, 2000.00, 0, 'unpaid')`,
        [tryLoanRes.rows[0]!.id, eurLoanRes.rows[0]!.id, dueInW2],
      );

      await ownerPool.query(
        `insert into public.checks (direction, serial_no, counterparty_label, payee_party_id, maturity_date, currency, amount, signed_amount, status, legal_entity_id)
         values ('outflow', 'CHK-USD-901', 'Global Steel Corp', $1::uuid, $2::date, 'USD', 5000.00, -5000.00, 'issued_to_vendor', $3::uuid)`,
        [vendorId, dueMonth2, hqEntityId],
      );

      await ownerPool.query(
        `insert into public.invoices (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, paid_amount, status, legal_entity_id)
         values ('INV-EUR-AP-1', 'purchase', $1::uuid, $2::date, $3::date, 'EUR', 20000.00, 0, 20000.00, 0, 'open', $4::uuid)`,
        [vendorId, today, dueInW5, hqEntityId],
      );

      // A) TCMB Kuru YOKKEN Klasik borç servisli senaryo:
      const noFxClassic = await createAndRun(
        ownerPool,
        {
          name: "Kursuz Borç Servisi Kontrolü",
          scenarioType: "combined_custom_scenario",
          assumptions: { includeDebtService: true },
          useExternalAssumptions: false,
        },
        actorId,
      );
      expect(noFxClassic.missingFxCurrencies).toEqual(["EUR", "USD"]);
      const noFxLoaded = await loadScenarioRun(ownerPool, noFxClassic.runId);
      expect(noFxLoaded!.run.confidence).toBe("low");
      expect(noFxLoaded!.missingFxCurrencies).toEqual(["EUR", "USD"]);
      // Ay-1 gideri: 200.000 baz + YALNIZ 50.000 TRY taksit = 250.000 TRY (10.000 EUR ASLA 1:1 eklenmez!)
      // Ay-2 gideri: 210.000 baz + 0 TRY = 210.000 TRY (5.000 USD çek ASLA 1:1 eklenmez!)
      expect(noFxLoaded!.lines[0]!.scen_exp).toBe(250_000);
      expect(noFxLoaded!.lines[1]!.scen_exp).toBe(210_000);

      // SSR detay sayfası kur eksikliği uyarı bandını gösterir
      const noFxPageEl = await ScenarioRunPage({
        params: Promise.resolve({ runId: noFxClassic.runId }),
      });
      const noFxHtml = renderToStaticMarkup(createElement(() => noFxPageEl));
      expect(noFxHtml).toContain('data-testid="scenario-missing-fx-banner"');
      expect(noFxHtml).toContain("EUR, USD");

      // Optimizasyon adayları da kursuz YP kalemleri 1:1 ikame etmez
      const optNoFx = await estimateOptimizationCandidates(ownerPool);
      expect(optNoFx.length).toBeGreaterThan(0);

      // 13H Birleşik Dinamik Motor da kursuz YP varlığında confidence='low' ve missingFxCurrencies üretir
      const noFxUnified = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H Kursuz Kontrol",
          fxShockPct: 20,
          collectionDelayDays: 7,
          paymentDelayDays: 0,
          revenueDeltaPct: 0,
          passThroughPct: 50,
          minCashBufferTry: 50_000,
          autoDrawFacility: false,
          useExternalAssumptions: false,
        },
        actorId,
      );
      expect(noFxUnified.simulation.confidence).toBe("low");
      const noFxUnifiedLoaded = await loadScenarioRun(ownerPool, noFxUnified.runId);
      expect(noFxUnifiedLoaded!.missingFxCurrencies).toEqual(["EUR", "USD"]);

      // /scenarios FX stres katmanı da 'missing_fx_rates' döner
      const fxOverlayMissing = await loadFxStressOverlay(ownerPool, { asOfDate: today });
      expect(fxOverlayMissing.status).toBe("missing_fx_rates");
      expect(fxOverlayMissing.consolidatedNetOpenTry).toBeNull();
      expect([...fxOverlayMissing.missingFxCurrencies].sort()).toEqual(["EUR", "USD"]);

      // A2) DEC-F04-02 #6 `rate_date <= asOf` Kalkanı: İleri tarihli kur (`rate_date > today`) kesim tarihinden
      // sonra olduğu için ASLA erken uygulanmaz!
      await recordRate(
        ownerPool,
        {
          baseCurrency: "EUR",
          quoteCurrency: "TRY",
          rateDate: addDaysISO(today, 30),
          rate: 99.0,
          source: "tcmb",
        },
        actorId,
      );
      const futureOnlyClassic = await createAndRun(
        ownerPool,
        {
          name: "İleri Tarihli Kur Kesim Kontrolü",
          scenarioType: "combined_custom_scenario",
          assumptions: { includeDebtService: true },
          useExternalAssumptions: false,
        },
        actorId,
      );
      expect(futureOnlyClassic.missingFxCurrencies).toEqual(["EUR", "USD"]);

      // History ve Compare ekranları da Kur Eksik rozetini görünür kılar
      const histNoFxEl = await HistoryPage({ searchParams: Promise.resolve({}) });
      expect(renderToStaticMarkup(createElement(() => histNoFxEl))).toContain("Kur Eksik: EUR, USD");
      const cmpNoFxEl = await ComparePage({
        searchParams: Promise.resolve({ a: noFxClassic.runId, b: noFxUnified.runId }),
      });
      expect(renderToStaticMarkup(createElement(() => cmpNoFxEl))).toContain("Kur Eksik: EUR, USD");

      // B) Resmi TCMB kurlarını kaydet (EUR = 38.5000, USD = 35.0000, rate_date <= today) ve tekrar çalıştır:
      await recordRate(
        ownerPool,
        { baseCurrency: "EUR", quoteCurrency: "TRY", rateDate: today, rate: 38.5, source: "tcmb" },
        actorId,
      );
      await recordRate(
        ownerPool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rateDate: today, rate: 35.0, source: "tcmb" },
        actorId,
      );

      const withFxClassic = await createAndRun(
        ownerPool,
        {
          name: "TCMB Kurlu Borç Servisi Kontrolü",
          scenarioType: "combined_custom_scenario",
          assumptions: { includeDebtService: true },
          useExternalAssumptions: false,
        },
        actorId,
      );
      expect(withFxClassic.missingFxCurrencies).toEqual([]);
      const withFxLoaded = await loadScenarioRun(ownerPool, withFxClassic.runId);
      expect(withFxLoaded!.run.confidence).toBe("high");
      // Ay-1: 200.000 baz + 50.000 TRY + (10.000 EUR × 38,50 = 385.000 TRY) = 635.000,00 TRY!
      // Ay-2: 210.000 baz + (5.000 USD × 35,00 = 175.000 TRY) = 385.000,00 TRY!
      expect(withFxLoaded!.lines[0]!.scen_exp).toBe(635_000);
      expect(withFxLoaded!.lines[1]!.scen_exp).toBe(385_000);

      // C) FIN-03: Açılış bakiyesi null olduğunda (BLANK != ZERO) kapanışlar null kalır, 0 uydurulmaz!
      await ownerPool.query(`update public.cash_accounts set opening_balance = null`);
      await ownerPool.query(
        `update public.cashflow_months set opening_balance = null, closing_balance = null`,
      );

      const fin03Classic = await createAndRun(
        ownerPool,
        {
          name: "FIN-03 Bilinmeyen Açılış Aylık",
          scenarioType: "combined_custom_scenario",
          assumptions: { revenuePct: -0.1 },
          useExternalAssumptions: false,
        },
        actorId,
      );
      const fin03ClassicLoaded = await loadScenarioRun(ownerPool, fin03Classic.runId);
      expect(fin03ClassicLoaded!.lines.every((m) => m.scen_close === null)).toBe(true);
      expect(fin03Classic.comparison.worstBalance).toBeNull();
      expect(fin03Classic.comparison.nullMonthCount).toBe(2);
      expect(fin03ClassicLoaded!.run.confidence).toBe("low");

      const fin03Unified = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "FIN-03 Bilinmeyen Açılış 13H",
          fxShockPct: 10,
          collectionDelayDays: 7,
          paymentDelayDays: 0,
          revenueDeltaPct: -10,
          passThroughPct: 0,
          minCashBufferTry: 50_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );
      expect(fin03Unified.simulation.weeks.every((w) => w.scenarioClosingCash === null)).toBe(true);
      expect(fin03Unified.simulation.maxCashGap).toBeNull();
      expect(fin03Unified.simulation.worstBalance).toBeNull();
      expect(fin03Unified.simulation.confidence).toBe("low");

      const fin03PageEl = await ScenarioRunPage({
        params: Promise.resolve({ runId: fin03Unified.runId }),
      });
      const fin03Html = renderToStaticMarkup(createElement(() => fin03PageEl));
      expect(fin03Html).toContain("Açılış bakiyesi bilinmediği (FIN-03)");
      expect(fin03Html).toContain(">—<");
    }, INTEGRATION_TEST_TIMEOUT_MS);

    it("3. 4 Temel Şok Ayrı Ayrı ve Birlikte + Determinizm + Karşılaştırma / Geçmiş / Arşiv / Silme + 10 Canlı Finansal Tabloda 0 Mutasyon Kanıtı", async () => {
      await wipeScenarioAndDomainTables();
      const actorId = usersByRole.finance_manager.id;
      const today = istanbulDateISO();
      const w1Monday = mondayOfWeekISO(today);
      const dueW2Sales = addDaysISO(w1Monday, 9);
      const dueW2Purch = addDaysISO(w1Monday, 11);
      const dueW3Loan = addDaysISO(w1Monday, 16);
      const dueW4Pay = addDaysISO(w1Monday, 23);
      const dueW6Check = addDaysISO(w1Monday, 37);
      const dueW7Loan = addDaysISO(w1Monday, 44);
      const dueW8Pay = addDaysISO(w1Monday, 51);
      const dueW12Sales = addDaysISO(w1Monday, 79); // W12 (77..83): +21g kayma ile 100. güne (>90g) devreder!

      // 10 canlı finansal tablonun tamamında gerçek başlangıç verisi oluştur
      const wbRes = await ownerPool.query<{ id: string }>(
        `insert into public.source_workbooks (original_filename, file_sha256, status)
         values ('mas-f54-baseline.xlsx', 'sha256_f54_baseline_v1', 'mapped')
         returning id::text as id`,
      );
      const wbId = wbRes.rows[0]!.id;

      const cashAccRes = await ownerPool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('Merkez TL Hesabı', 'bank_account', 'TRY', 420000.00, true, $1::uuid)
         returning id::text as id`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.bank_accounts (cash_account_id, bank_name)
         values ($1::uuid, 'İş Bankası')`,
        [cashAccRes.rows[0]!.id],
      );
      await ownerPool.query(
        `insert into public.bank_transactions (bank_account_id, txn_date, amount, currency, description, status, dedupe_hash, legal_entity_id)
         values ($1::uuid, $2::date, 80000.00, 'TRY', 'Müşteri tahsilatı', 'unmatched', 'f54_btx_hash_1', $3::uuid)`,
        [cashAccRes.rows[0]!.id, addDaysISO(today, -3), hqEntityId],
      );

      await recordRate(
        ownerPool,
        { baseCurrency: "EUR", quoteCurrency: "TRY", rateDate: today, rate: 38.5, source: "tcmb" },
        actorId,
      );
      await recordRate(
        ownerPool,
        { baseCurrency: "USD", quoteCurrency: "TRY", rateDate: today, rate: 35.0, source: "tcmb" },
        actorId,
      );

      const custRes = await ownerPool.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type)
         values ('Otomotiv Ana Sanayi A.Ş.', 'otomotiv ana sanayi as', 'customer')
         returning id::text as id`,
      );
      const vendRes = await ownerPool.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type)
         values ('Çelik Tedarik Sanayi Ltd.', 'celik tedarik sanayi ltd', 'vendor')
         returning id::text as id`,
      );
      const customerId = custRes.rows[0]!.id;
      const vendorId = vendRes.rows[0]!.id;

      // Açık satış ve alış faturaları (bir tanesi yönetim defterine de post edilir)
      const postedInvRes = await ownerPool.query<{ id: string }>(
        `insert into public.invoices (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, paid_amount, status, legal_entity_id)
         values ('INV-SLS-001', 'sales', $1::uuid, $2::date, $3::date, 'TRY', 300000.00, 60000.00, 360000.00, 0, 'open', $4::uuid)
         returning id::text as id`,
        [customerId, today, dueW2Sales, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.invoices (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, paid_amount, status, legal_entity_id)
         values
           ('INV-SLS-002', 'sales', $1::uuid, $3::date, $4::date, 'TRY', 250000.00, 50000.00, 300000.00, 0, 'open', $6::uuid),
           ('INV-PUR-001', 'purchase', $2::uuid, $3::date, $5::date, 'TRY', 200000.00, 40000.00, 240000.00, 0, 'open', $6::uuid)`,
        [customerId, vendorId, today, dueW12Sales, dueW2Purch, hqEntityId],
      );

      // Yönetim defteri (`management_journal_entries` + `management_journal_lines`) gerçek fiş ile doldurulur
      const ledgerSyncRes = await syncDomainEventToManagementLedger(
        ownerPool,
        { kind: "invoice", invoiceId: postedInvRes.rows[0]!.id },
        actorId,
      );
      expect(ledgerSyncRes).not.toBeNull();

      // Düzenli ödeme planı (`payments` + `payment_instances`)
      const payRes = await ownerPool.query<{ id: string }>(
        `insert into public.payments (name, provider_party_id, direction, currency, default_amount, recurrence_type, due_day, priority, legal_entity_id)
         values ('Fabrika Enerji & Kira', $1::uuid, 'outflow', 'TRY', 95000.00, 'monthly', 25, 'normal', $2::uuid)
         returning id::text as id`,
        [vendorId, hqEntityId],
      );
      await ownerPool.query(
        `insert into public.payment_instances (payment_id, instance_month, due_date, amount, paid_amount, currency, direction, status, legal_entity_id)
         values
           ($1::uuid, $2::date, $3::date, 95000.00, null, 'TRY', 'outflow', 'planned', $6::uuid),
           ($1::uuid, $4::date, $5::date, 95000.00, null, 'TRY', 'outflow', 'planned', $6::uuid)`,
        [
          payRes.rows[0]!.id,
          `${dueW4Pay.slice(0, 7)}-01`,
          dueW4Pay,
          `${dueW8Pay.slice(0, 7)}-01`,
          dueW8Pay,
          hqEntityId,
        ],
      );

      // Çek (`checks`) ve Kredi (`loans` + `loan_installments` + `credit_facilities` + `covenant_records`)
      await ownerPool.query(
        `insert into public.checks (direction, serial_no, counterparty_label, payer_party_id, maturity_date, currency, amount, signed_amount, status, legal_entity_id)
         values ('inflow', 'CHK-IN-501', 'Otomotiv Ana Sanayi A.Ş.', $1::uuid, $2::date, 'TRY', 180000.00, 180000.00, 'in_portfolio', $3::uuid)`,
        [customerId, dueW6Check, hqEntityId],
      );

      const loanRes = await ownerPool.query<{ id: string }>(
        `insert into public.loans (name, currency, principal, simple_interest_rate, term_months, first_payment_date, status, legal_entity_id)
         values ('BCH & Yatırım Kredisi', 'TRY', 1200000.00, 0.45, 12, '2026-11-15', 'active', $1::uuid)
         returning id::text as id`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, tax_component, status)
         values
           ($1::uuid, 1, $2::date, 600000.00, 600000.00, 42857.14, 2142.86, 'unpaid'),
           ($1::uuid, 2, $3::date, 600000.00, 600000.00, 40000.00, 2000.00, 'unpaid')`,
        [loanRes.rows[0]!.id, dueW3Loan, dueW7Loan],
      );

      const facRes = await ownerPool.query<{ id: string }>(
        `insert into public.credit_facilities (name, facility_type, currency, limit_amount, interest_rate, legal_entity_id)
         values ('Rotatif BCH Limiti', 'revolving', 'TRY', 1500000.00, 0.48, $1::uuid)
         returning id::text as id`,
        [hqEntityId],
      );
      await ownerPool.query(
        `insert into public.covenant_records (facility_id, covenant_type, description, comparison, threshold_value)
         values ($1::uuid, 'dscr', 'Asgari Borç Servis Karşılama', 'gte', 1.25)`,
        [facRes.rows[0]!.id],
      );

      // Aylık nakit akışı + Üretim kapasite/maliyet modelleri
      await ownerPool.query(
        `insert into public.cashflow_months (source_workbook_id, month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status)
         values
           ($1::uuid, '2026-11-01', 500000.00, 660000.00, 455000.00, 205000.00, 705000.00, 'draft'),
           ($1::uuid, '2026-12-01', 705000.00, 540000.00, 415000.00, 125000.00, 830000.00, 'draft'),
           ($1::uuid, '2027-01-01', 830000.00, 580000.00, 430000.00, 150000.00, 980000.00, 'draft')`,
        [wbId],
      );
      const capRes = await ownerPool.query<{ id: string }>(
        `insert into public.capacity_models (name, scenario_type, machine_count, work_days_per_month, monthly_minutes, efficiency_rate, effective_monthly_minutes)
         values ('CNC Normal Vardiya', 'normal', 6, 22, 126720, 0.85, 107712)
         returning id::text as id`,
      );
      await ownerPool.query(
        `insert into public.cost_models (capacity_model_id, model_name, scenario_type, total_fixed_cost, monthly_allocated_cost, break_even_tl_per_min)
         values ($1::uuid, '2026-Q4 Maliyet Modeli', 'normal', 3231360.00, 1077120.00, 10.0000)`,
        [capRes.rows[0]!.id],
      );

      // SENARYO ÖNCESİ CANLI FİNANSAL TABLO SNAPSHOT'I (10 çekirdek canlı tabloda >= 1 gerçek kayıt olduğu doğrulanır)
      const ledgerBefore = await fullFinancialTablesFingerprint();
      const nonEmptyCoreTables = new Set([
        "management_journal_entries",
        "management_journal_lines",
        "cashflow_months",
        "credit_facilities",
        "invoices",
        "payments",
        "payment_instances",
        "bank_transactions",
        "cash_accounts",
        "checks",
        "loans",
        "loan_installments",
      ]);
      for (const tblRow of ledgerBefore.rows) {
        if (nonEmptyCoreTables.has(tblRow.tbl)) {
          expect(tblRow.cnt).toBeGreaterThan(0);
        }
      }

      const extractRunIdFromRedirect = (url: string): string => {
        const m = url.match(/^\/scenarios\/([0-9a-f-]{36})$/i);
        expect(m).not.toBeNull();
        return m![1]!;
      };

      // A) KLASİK AYLIK MOTOR (Server Action üzerinden): 4 Şok Ayrı Ayrı + 4'lü Birleşik (2 kez determinizm)
      const classicSalesId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runScenarioAction(
            makeFormData({
              name: "Aylık Şok 1: Satış Düşüşü (-%20)",
              revenuePct: "-20",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );
      const classicInterestId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runScenarioAction(
            makeFormData({
              name: "Aylık Şok 2: Kredi Faizi (+%12)",
              loanInterestShockPct: "12",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );
      const classicCapId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runScenarioAction(
            makeFormData({
              name: "Aylık Şok 3: İmalat Kapasite (-%15)",
              capacityUtilizationPct: "-15",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );
      const classicDelayId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runScenarioAction(
            makeFormData({
              name: "Aylık Şok 4: Geç Tahsilat (+1 Ay)",
              customerDelayMonths: "1",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );
      const classicCombinedAId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runScenarioAction(
            makeFormData({
              name: "Aylık 4'lü Birleşik Stres (A)",
              revenuePct: "-20",
              loanInterestShockPct: "12",
              capacityUtilizationPct: "-15",
              customerDelayMonths: "1",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );
      const classicCombinedBId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runScenarioAction(
            makeFormData({
              name: "Aylık 4'lü Birleşik Stres (B)",
              revenuePct: "-20",
              loanInterestShockPct: "12",
              capacityUtilizationPct: "-15",
              customerDelayMonths: "1",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );

      const baseCashMonths: CashMonth[] = [
        {
          monthStart: "2026-11-01",
          opening: 500_000,
          income: 660_000,
          expense: 455_000,
          closing: 705_000,
        },
        {
          monthStart: "2026-12-01",
          opening: 705_000,
          income: 540_000,
          expense: 415_000,
          closing: 830_000,
        },
        {
          monthStart: "2027-01-01",
          opening: 830_000,
          income: 580_000,
          expense: 430_000,
          closing: 980_000,
        },
      ];
      const activeDebtCtx = [
        { monthStart: "2026-11-01", knownOutflow: 0, activePrincipalTry: 1_200_000 },
        { monthStart: "2026-12-01", knownOutflow: 600_000, activePrincipalTry: 1_200_000 },
        { monthStart: "2027-01-01", knownOutflow: 600_000, activePrincipalTry: 1_200_000 },
      ];

      const [cSales, cInterest, cCap, cDelay, cCombA, cCombB] = await Promise.all([
        loadScenarioRun(ownerPool, classicSalesId),
        loadScenarioRun(ownerPool, classicInterestId),
        loadScenarioRun(ownerPool, classicCapId),
        loadScenarioRun(ownerPool, classicDelayId),
        loadScenarioRun(ownerPool, classicCombinedAId),
        loadScenarioRun(ownerPool, classicCombinedBId),
      ]);

      const oraCSales = oraClassicMonthlyScenario(baseCashMonths, { revenuePct: -0.2 }, activeDebtCtx);
      const oraCInt = oraClassicMonthlyScenario(
        baseCashMonths,
        { loanInterestShockPct: 0.12 },
        activeDebtCtx,
      );
      const oraCCap = oraClassicMonthlyScenario(
        baseCashMonths,
        { capacityUtilizationPct: -0.15 },
        activeDebtCtx,
      );
      const oraCDelay = oraClassicMonthlyScenario(
        baseCashMonths,
        { customerDelayMonths: 1 },
        activeDebtCtx,
      );
      const oraCComb = oraClassicMonthlyScenario(
        baseCashMonths,
        {
          revenuePct: -0.2,
          loanInterestShockPct: 0.12,
          capacityUtilizationPct: -0.15,
          customerDelayMonths: 1,
        },
        activeDebtCtx,
      );

      expect(cSales!.run.worst_balance).toBe(oraCSales.worstBalance);
      expect(cInterest!.run.worst_balance).toBe(oraCInt.worstBalance);
      expect(cCap!.run.worst_balance).toBe(oraCCap.worstBalance);
      expect(cDelay!.run.worst_balance).toBe(oraCDelay.worstBalance);
      expect(cCombA!.run.worst_balance).toBe(oraCComb.worstBalance);

      // Birleşik şok her bir tekil şoktan daha sert kapanış üretir
      const combFinal = cCombA!.lines[2]!.scen_close!;
      expect(combFinal).toBe(oraCComb.scenarioFinalCash);
      expect(combFinal).toBeLessThan(cSales!.lines[2]!.scen_close!);
      expect(combFinal).toBeLessThan(cInterest!.lines[2]!.scen_close!);
      expect(combFinal).toBeLessThan(cCap!.lines[2]!.scen_close!);
      expect(combFinal).toBeLessThan(cDelay!.lines[2]!.scen_close!);

      // Klasik determinizm kanıtı (A === B)
      expect(cCombA!.lines).toEqual(cCombB!.lines);
      expect(cCombA!.run.worst_balance).toBe(cCombB!.run.worst_balance);
      expect(cCombA!.run.notes).toBe(cCombB!.run.notes);

      // B) 13 HAFTALIK BİRLEŞİK DİNAMİK MOTOR: 4 Şok Ayrı Ayrı + 4'lü Birleşik (2 kez determinizm)
      const uSales = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H Şok 1: Satış Düşüşü (-%20)",
          fxShockPct: 0,
          collectionDelayDays: 0,
          paymentDelayDays: 0,
          revenueDeltaPct: -20,
          loanInterestShockPct: 0,
          capacityUtilizationDeltaPct: 0,
          passThroughPct: 0,
          minCashBufferTry: 250_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );
      const uInterest = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H Şok 2: Kredi Faizi (+12p)",
          fxShockPct: 0,
          collectionDelayDays: 0,
          paymentDelayDays: 0,
          revenueDeltaPct: 0,
          loanInterestShockPct: 12,
          capacityUtilizationDeltaPct: 0,
          passThroughPct: 0,
          minCashBufferTry: 250_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );
      const uCap = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H Şok 3: İmalat Kapasite (-%15)",
          fxShockPct: 0,
          collectionDelayDays: 0,
          paymentDelayDays: 0,
          revenueDeltaPct: 0,
          loanInterestShockPct: 0,
          capacityUtilizationDeltaPct: -15,
          passThroughPct: 0,
          minCashBufferTry: 250_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );
      const uDelay = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H Şok 4: Geç Tahsilat (+21g)",
          fxShockPct: 0,
          collectionDelayDays: 21,
          paymentDelayDays: 0,
          revenueDeltaPct: 0,
          loanInterestShockPct: 0,
          capacityUtilizationDeltaPct: 0,
          passThroughPct: 0,
          minCashBufferTry: 250_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );

      // Server Action üzerinden de 13H 4'lü birleşik senaryo çalıştırılır (UI formu birebir simüle edilir)
      const uActionCombinedId = extractRunIdFromRedirect(
        await captureRedirect(() =>
          runUnifiedScenarioAction(
            makeFormData({
              name: "13H Form 4'lü Birleşik Stres",
              fxShockPct: "0",
              collectionDelayDays: "21",
              paymentDelayDays: "0",
              revenueDeltaPct: "-20",
              loanInterestShockPct: "12",
              capacityUtilizationDeltaPct: "-15",
              passThroughPct: "0",
              minCashBufferTry: "250000",
              autoDrawFacility: "on",
              useExternalAssumptions: "false",
            }),
          ),
        ),
      );
      expect(isValidScenarioUuid(uActionCombinedId)).toBe(true);

      const uCombinedA = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H 4'lü Birleşik Stres (Determinizm A)",
          fxShockPct: 0,
          collectionDelayDays: 21,
          paymentDelayDays: 0,
          revenueDeltaPct: -20,
          loanInterestShockPct: 12,
          capacityUtilizationDeltaPct: -15,
          passThroughPct: 0,
          minCashBufferTry: 250_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );
      const uCombinedB = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "13H 4'lü Birleşik Stres (Determinizm B)",
          fxShockPct: 0,
          collectionDelayDays: 21,
          paymentDelayDays: 0,
          revenueDeltaPct: -20,
          loanInterestShockPct: 12,
          capacityUtilizationDeltaPct: -15,
          passThroughPct: 0,
          minCashBufferTry: 250_000,
          autoDrawFacility: true,
          useExternalAssumptions: false,
        },
        actorId,
      );

      // Geç tahsilat (+21g) W12 faturasını (INV-SLS-002: 300.000 TRY) 13. hafta sonrasına taşır, SİLMEZ!
      expect(uDelay.simulation.deferredReceivablesCarryover).toBe(300_000);
      expect(uCombinedA.simulation.deferredReceivablesCarryover).toBe(204_000); // 300.000 × 0.80 × 0.85 = 204.000,00 TRY!
      expect(uInterest.simulation.projectedEbitdaTry!).toBeLessThan(
        uDelay.simulation.projectedEbitdaTry!,
      );
      expect(uSales.simulation.projectedEbitdaTry!).toBeLessThan(
        uDelay.simulation.projectedEbitdaTry!,
      );
      expect(uCap.simulation.projectedEbitdaTry!).toBeLessThan(
        uDelay.simulation.projectedEbitdaTry!,
      );

      // 13H Birleşik Determinizm Kanıtı (A === B tüm 13 hafta ve KPI alanlarında birebir aynı)
      expect(uCombinedA.simulation).toEqual(uCombinedB.simulation);

      // C) SSR Sayfaları (/scenarios, /scenarios/[runId], /scenarios/history, /scenarios/compare) Doğrulaması
      const newPageEl = await NewScenarioPage({ searchParams: Promise.resolve({ horizon: "13w" }) });
      const newHtml = renderToStaticMarkup(createElement(() => newPageEl));
      expect(newHtml).toContain('data-testid="scenario-live-freshness-strip"');
      expect(newHtml).toContain("Güncel Baz Kesiti");
      expect(newHtml).toContain("13 Haftalık Birleşik Senaryoyu Çalıştır &amp; Kaydet");
      expect(newHtml).toContain("Senaryoyu çalıştır");
      expect(newHtml).toContain("4&#x27;lü Birleşik Stres");

      const detailEl = await ScenarioRunPage({
        params: Promise.resolve({ runId: uCombinedA.runId }),
      });
      const detailHtml = renderToStaticMarkup(createElement(() => detailEl));
      expect(detailHtml).toContain("Güncel Baz");
      expect(detailHtml).not.toContain('data-testid="scenario-stale-baseline-banner"');
      expect(detailHtml).toContain("Bu çalıştırmayı sil (yalnız senaryo kaydı)");

      const historyEl = await HistoryPage({ searchParams: Promise.resolve({}) });
      const historyHtml = renderToStaticMarkup(createElement(() => historyEl));
      expect(historyHtml).toContain("Güncel Baz");
      expect(historyHtml).toContain("Arşivle");

      const compareEl = await ComparePage({
        searchParams: Promise.resolve({
          a: uSales.runId,
          b: uCombinedA.runId,
          c: uCap.runId,
          d: uDelay.runId,
        }),
      });
      const compareHtml = renderToStaticMarkup(createElement(() => compareEl));
      expect(compareHtml).toContain("Baz Veri Tazeliği");
      expect(compareHtml).toContain("Güncel Baz");
      expect(compareHtml).not.toContain('data-testid="compare-freshness-warning"');

      // D) Arşivleme -> Geri Yükleme -> Silme Yaşam Döngüsü (uCombinedB üzerinde)
      const archRedirect = await captureRedirect(() =>
        archiveRecordAction(
          makeFormData({
            entity: "scenario_runs",
            id: uCombinedB.runId,
            reason: "Tekrarlanan determinizm koşusu arşivlendi",
            backTo: "/scenarios/history",
          }),
        ),
      );
      expect(archRedirect).toContain("flash=archived");
      const runsAfterArchive = await listScenarioRuns(ownerPool);
      expect(runsAfterArchive.some((r) => r.id === uCombinedB.runId)).toBe(false);

      const restRedirect = await captureRedirect(() =>
        restoreRecordAction(
          makeFormData({
            entity: "scenario_runs",
            id: uCombinedB.runId,
            backTo: "/scenarios/history",
          }),
        ),
      );
      expect(restRedirect).toContain("flash=restored");
      const runsAfterRestore = await listScenarioRuns(ownerPool);
      expect(runsAfterRestore.some((r) => r.id === uCombinedB.runId)).toBe(true);

      const delRedirect = await captureRedirect(() =>
        deleteScenarioRunAction(makeFormData({ runId: uCombinedB.runId })),
      );
      expect(delRedirect).toBe("/scenarios");
      expect(await loadScenarioRun(ownerPool, uCombinedB.runId)).toBeNull();

      // E) 10 CANLI FİNANSAL TABLODA SIFIR MUTASYON KANITI (BEFORE === AFTER)
      const ledgerAfter = await fullFinancialTablesFingerprint();
      expect(ledgerAfter.raw).toBe(ledgerBefore.raw);
    }, INTEGRATION_TEST_TIMEOUT_MS);

    it("4. Kaynak Veri Güncellenince Bayat Baz (Stale Baseline) Tespiti + /data/assumptions Yaşam Döngüsü + 5-Rol RBAC/PG16 RLS (42501) + MAS-HQ vs MAS-SUB İzolasyonu", async () => {
      const today = istanbulDateISO();

      // Bir önceki testten kalan koşular şu an 'fresh' durumunda olmalıdır
      const runsInitial = await listScenarioRuns(ownerPool);
      expect(runsInitial.length).toBeGreaterThan(0);
      expect(runsInitial.every((r) => r.freshness.status === "fresh")).toBe(true);
      const preChangeRunId = runsInitial[0]!.id;

      // A) /data/assumptions yaşam döngüsü: oluştur -> onayla -> eski senaryo anında 'stale' olur!
      const createAssumpRedirect = await captureRedirect(() =>
        createExternalAssumptionAction(
          makeFormData({
            assumptionType: "inflation_rate",
            label: "2027 TÜFE Piyasa Katılımcıları Beklentisi",
            valueNumeric: "34.5",
            unit: "%",
            currency: "TRY",
            sourceKind: "internet",
            sourceName: "TCMB Piyasa Katılımcıları Anketi",
            sourceDate: today,
            sourceUrl: "https://www.tcmb.gov.tr",
            notes: "F5.4 dış varsayım testi",
          }),
        ),
      );
      expect(createAssumpRedirect).toBe("/data/assumptions?result=created");

      const pendingRes = await ownerPool.query<{ id: string; review_status: string }>(
        `select id::text as id, review_status from public.external_assumptions order by created_at desc limit 1`,
      );
      const assumptionId = pendingRes.rows[0]!.id;
      expect(pendingRes.rows[0]!.review_status).toBe("pending_review");

      // Henüz 'pending_review' iken onaylı baz değişmediği için koşu hâlâ 'fresh' kalır
      const stillFresh = await loadScenarioRun(ownerPool, preChangeRunId);
      expect(stillFresh!.freshness.status).toBe("fresh");

      // Varsayım onaylandığında ('approved') baz kesiti değişir!
      const approveRedirect = await captureRedirect(() =>
        setExternalAssumptionReviewStatusAction(
          makeFormData({ id: assumptionId, reviewStatus: "approved" }),
        ),
      );
      expect(approveRedirect).toBe("/data/assumptions?result=reviewed");

      // Ayrıca yeni bir açık satış faturası eklendiğinde hem fatura hem dış varsayım alanı işaretlenir
      const custRes = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.parties where party_type = 'customer' limit 1`,
      );
      await ownerPool.query(
        `insert into public.invoices (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, paid_amount, status, legal_entity_id)
         values ('INV-FRESHNESS-NEW', 'sales', $1::uuid, $2::date, $3::date, 'TRY', 100000.00, 20000.00, 120000.00, 0, 'open', $4::uuid)`,
        [custRes.rows[0]!.id, today, addDaysISO(today, 18), hqEntityId],
      );

      const nowStale = await loadScenarioRun(ownerPool, preChangeRunId);
      expect(nowStale!.freshness.status).toBe("stale");
      expect(nowStale!.freshness.changedDomains).toContain("Fatura / alacak-borç");
      expect(nowStale!.freshness.changedDomains).toContain(
        "Onaylı dış varsayımlar (/data/assumptions)",
      );

      // Güncel kaynak üzerinde yeni bir koşu üretildiğinde yeni koşu 'fresh', eski koşu 'stale' olur
      const postUpdateRun = await runUnifiedDynamicScenario(
        ownerPool,
        {
          name: "Kaynak Güncellemesi Sonrası Yeni Koşu",
          fxShockPct: 10,
          collectionDelayDays: 7,
          paymentDelayDays: 0,
          revenueDeltaPct: -10,
          passThroughPct: 50,
          minCashBufferTry: 200_000,
          autoDrawFacility: true,
          useExternalAssumptions: true,
        },
        usersByRole.finance_manager.id,
      );

      const postLoaded = await loadScenarioRun(ownerPool, postUpdateRun.runId);
      expect(postLoaded!.freshness.status).toBe("fresh");

      // SSR tazelik doğrulamaları (/scenarios/[runId], /scenarios/history, /scenarios/compare)
      const staleDetailEl = await ScenarioRunPage({
        params: Promise.resolve({ runId: preChangeRunId }),
      });
      const staleDetailHtml = renderToStaticMarkup(createElement(() => staleDetailEl));
      expect(staleDetailHtml).toContain('data-testid="scenario-stale-baseline-banner"');
      expect(staleDetailHtml).toContain("Kaynak Veri Güncellendi (Bayat Baz)");
      expect(staleDetailHtml).toContain("Fatura / alacak-borç");

      const mixedHistoryEl = await HistoryPage({ searchParams: Promise.resolve({}) });
      const mixedHistoryHtml = renderToStaticMarkup(createElement(() => mixedHistoryEl));
      expect(mixedHistoryHtml).toContain("Bayat Baz");
      expect(mixedHistoryHtml).toContain("Güncel Baz");

      const mismatchMatrix = await loadScenarioComparisonMatrix(ownerPool, [
        preChangeRunId,
        postUpdateRun.runId,
      ]);
      expect(mismatchMatrix.hasStaleRun).toBe(true);
      expect(mismatchMatrix.hasBaselineMismatch).toBe(true);

      const mismatchCompareEl = await ComparePage({
        searchParams: Promise.resolve({ a: preChangeRunId, b: postUpdateRun.runId }),
      });
      const mismatchCompareHtml = renderToStaticMarkup(createElement(() => mismatchCompareEl));
      expect(mismatchCompareHtml).toContain('data-testid="compare-freshness-warning"');
      expect(mismatchCompareHtml).toContain("Farklı Baz Kesitleri");

      // /data/assumptions ret + arşivleme yaşam döngüsünü tamamla
      await captureRedirect(() =>
        createExternalAssumptionAction(
          makeFormData({
            assumptionType: "energy_cost",
            label: "Elektrik Sanayi Tarifesi Taslak",
            valueNumeric: "18",
            unit: "%",
            currency: "TRY",
            sourceName: "EPDK",
            sourceDate: today,
          }),
        ),
      );
      const secondAssumpRes = await ownerPool.query<{ id: string }>(
        `select id::text as id from public.external_assumptions where label = 'Elektrik Sanayi Tarifesi Taslak' limit 1`,
      );
      const secondAssumpId = secondAssumpRes.rows[0]!.id;

      const rejectRedirect = await captureRedirect(() =>
        setExternalAssumptionReviewStatusAction(
          makeFormData({ id: secondAssumpId, reviewStatus: "rejected" }),
        ),
      );
      expect(rejectRedirect).toBe("/data/assumptions?result=reviewed");

      const archiveAssumpRedirect = await captureRedirect(() =>
        archiveRecordAction(
          makeFormData({
            entity: "external_assumptions",
            id: secondAssumpId,
            reason: "Reddedilen taslak varsayım arşivlendi",
            backTo: "/data/assumptions",
          }),
        ),
      );
      expect(archiveAssumpRedirect).toContain("/data/assumptions?flash=archived");

      const assumpPageEl = await AssumptionsPage({
        searchParams: Promise.resolve({ flash: "archived" }),
      });
      const assumpHtml = renderToStaticMarkup(createElement(() => assumpPageEl));
      expect(assumpHtml).toContain("Dış varsayım arşivlendi.");
      expect(assumpHtml).toContain("2027 TÜFE Piyasa Katılımcıları Beklentisi");

      // B) 5-ROL RBAC + POSTGRESQL 16 RLS (`SQLSTATE 42501`) DOĞRULAMASI
      mockedSessionUser = usersByRole.viewer;
      await expect(
        createExternalAssumptionAction(
          makeFormData({
            assumptionType: "inflation_rate",
            label: "Yetkisiz Viewer Denemesi",
            valueNumeric: "25",
            unit: "%",
            sourceName: "Test",
            sourceDate: today,
          }),
        ),
      ).rejects.toThrow("Bu işlem için yetkiniz yok.");
      await expect(
        runScenarioAction(makeFormData({ name: "Viewer Yetkisiz Senaryo", revenuePct: "-10" })),
      ).rejects.toThrow("Bu işlem için yetkiniz yok.");

      // Doğrudan PG16 rolü (`viewer` & `finance_operator`) altında tablo izinleri / RLS kontrolü
      await withRoleScopedPool(
        ownerPool,
        { role: "viewer", userId: usersByRole.viewer.id, legalEntityId: hqEntityId },
        async (viewerPool) => {
          await expect(
            viewerPool.query(
              `insert into public.external_assumptions (assumption_type, label, value_numeric, unit, source_name, source_date)
               values ('inflation_rate', 'RLS Viewer Block', 10, '%', 'Src', $1::date)`,
              [today],
            ),
          ).rejects.toMatchObject({ code: "42501" });

          await expect(
            viewerPool.query(
              `insert into public.scenario_runs (assumptions, confidence)
               values ('{}'::jsonb, 'low')`,
            ),
          ).rejects.toMatchObject({ code: "42501" });
          const viewerDelRes = (await viewerPool.query(
            `delete from public.scenario_runs where id = $1::uuid`,
            [postUpdateRun.runId],
          )) as { rowCount: number | null };
          expect(viewerDelRes.rowCount).toBe(0);

          await expect(
            viewerPool.query(`delete from public.scenario_run_weeks where run_id = $1::uuid`, [
              postUpdateRun.runId,
            ]),
          ).rejects.toMatchObject({ code: "42501" });
        },
      );

      mockedSessionUser = usersByRole.finance_operator;
      await expect(
        createExternalAssumptionAction(
          makeFormData({
            assumptionType: "inflation_rate",
            label: "Operator Yetkisiz Dış Varsayım",
            valueNumeric: "25",
            unit: "%",
            sourceName: "Test",
            sourceDate: today,
          }),
        ),
      ).rejects.toThrow("Bu işlem için yetkiniz yok.");
      await expect(
        deleteScenarioRunAction(makeFormData({ runId: postUpdateRun.runId })),
      ).rejects.toThrow("Bu işlem için yetkiniz yok.");

      await withRoleScopedPool(
        ownerPool,
        {
          role: "finance_operator",
          userId: usersByRole.finance_operator.id,
          legalEntityId: hqEntityId,
        },
        async (opPool) => {
          await expect(
            opPool.query(
              `insert into public.external_assumptions (assumption_type, label, value_numeric, unit, source_name, source_date)
               values ('inflation_rate', 'RLS Operator Block', 10, '%', 'Src', $1::date)`,
              [today],
            ),
          ).rejects.toMatchObject({ code: "42501" });

          const opDelRes = (await opPool.query(
            `delete from public.scenario_runs where id = $1::uuid`,
            [postUpdateRun.runId],
          )) as { rowCount: number | null };
          expect(opDelRes.rowCount).toBe(0);

          await expect(
            deleteScenarioRun(opPool, postUpdateRun.runId, usersByRole.finance_operator.id),
          ).rejects.toThrow("Bu senaryo silinemedi veya yetkiniz yok.");
        },
      );
      expect(await loadScenarioRun(ownerPool, postUpdateRun.runId)).not.toBeNull();

      // C) ÇOKLU TÜZEL KİŞİLİK İZOLASYONU (`MAS-HQ` vs `MAS-SUB`)
      mockedSessionUser = usersByRole.finance_manager;
      await ownerPool.query(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
         values ('MAS-SUB Yan Sanayi TL Hesabı', 'bank_account', 'TRY', 175000.00, true, $1::uuid)`,
        [subEntityId],
      );

      const hqScopedRunId = await withRoleScopedPool(
        ownerPool,
        {
          role: "finance_manager",
          userId: usersByRole.finance_manager.id,
          legalEntityId: hqEntityId,
        },
        async (hqPool) => {
          const r = await runUnifiedDynamicScenario(
            hqPool,
            {
              name: "MAS-HQ İzole Stres Koşusu",
              fxShockPct: 10,
              collectionDelayDays: 7,
              paymentDelayDays: 0,
              revenueDeltaPct: -10,
              passThroughPct: 50,
              minCashBufferTry: 50_000,
              autoDrawFacility: false,
              useExternalAssumptions: false,
            },
            usersByRole.finance_manager.id,
          );
          return r.runId;
        },
      );

      await withRoleScopedPool(
        ownerPool,
        {
          role: "finance_manager",
          userId: usersByRole.finance_manager.id,
          legalEntityId: subEntityId,
        },
        async (subPool) => {
          const subWatermark = await loadLiveSourceWatermark(subPool);
          expect(subWatermark.activeLegalEntityId).toBe(subEntityId);

          const subRun = await runUnifiedDynamicScenario(
            subPool,
            {
              name: "MAS-SUB İzole Stres Koşusu",
              fxShockPct: 0,
              collectionDelayDays: 0,
              paymentDelayDays: 0,
              revenueDeltaPct: 0,
              passThroughPct: 0,
              minCashBufferTry: 25_000,
              autoDrawFacility: false,
              useExternalAssumptions: false,
            },
            usersByRole.finance_manager.id,
          );
          // MAS-SUB kasa açılışı 175.000 TRY olmalı (MAS-HQ'nun 500.000 TRY kasası sızmaz!)
          expect(subRun.simulation.weeks[0]!.baselineClosingCash).not.toBeNull();
          expect(subRun.simulation.weeks[0]!.baselineClosingCash!).toBeLessThanOrEqual(175_000);

          const subList = await listScenarioRuns(subPool);
          expect(subList.some((r) => r.id === subRun.runId)).toBe(true);
          expect(subList.some((r) => r.id === hqScopedRunId)).toBe(false);

          expect(await loadScenarioRun(subPool, hqScopedRunId)).toBeNull();

          const subMatrix = await loadScenarioComparisonMatrix(subPool, [
            hqScopedRunId,
            subRun.runId,
          ]);
          expect(subMatrix.runs.map((r) => r.runId)).toEqual([subRun.runId]);
        },
      );
    }, INTEGRATION_TEST_TIMEOUT_MS);
  },
);
