// Financing domain rules (Phase 5). Pure & deterministic —
// sources: docs/calculation-rules.md §Loan/§Checks + .claude/skills/mas-loan-check-analyst.
// Invariants: null amount stays null (never zero); validators FLAG, never fix.

import { decimal, money, rate, ratioOrNull, toDecimalOrNull, zero, type Decimal } from "@/lib/money";
import { addMonths, dueDateFor, monthStartOf } from "@/lib/radar/rules";

export type FxRateLookup = Record<string, string | number | null | undefined>;

function normalizeCurrencyCode(raw?: string | null): string {
  if (typeof raw !== "string") return "TRY";
  const trimmed = raw.trim().toUpperCase();
  return trimmed === "" ? "TRY" : trimmed;
}

function resolvePositiveFxRate(currency: string, fxRates?: FxRateLookup): Decimal | null {
  if (currency === "TRY") return decimal(1);
  if (!fxRates) return null;
  const raw = fxRates[currency];
  if (raw == null || raw === "") return null;
  try {
    const parsed = toDecimalOrNull(raw);
    return parsed !== null && parsed.gt(0) ? parsed : null;
  } catch {
    return null;
  }
}

/* ── signed amount semantics (calculation-rules §Checks) ── */

export type CheckDirection = "inflow" | "outflow" | "unknown";

/**
 * direction = signed < 0 ? outflow : inflow; amount = |signed|.
 * null stays null/unknown; explicit 0 keeps amount 0 but carries no direction.
 */
export function signedToDirection(signed: number | null): {
  direction: CheckDirection;
  amount: number | null;
} {
  if (signed == null) return { direction: "unknown", amount: null };
  if (signed < 0) return { direction: "outflow", amount: Math.abs(signed) };
  if (signed > 0) return { direction: "inflow", amount: signed };
  return { direction: "unknown", amount: 0 };
}

/* ── maturity calendar (checks + loan installments share one shape) ── */

export interface MaturityItem {
  id: string;
  dueDate: string; // ISO date
  amount: number | null; // absolute value; null = unknown
  currency?: string; // ISO-4217 currency code (default TRY)
  direction: CheckDirection;
  kind: "check" | "loan_installment";
  label: string;
}

export interface MaturityCurrencySlice {
  currency: string;
  count: number;
  knownOutflow: number;
  knownInflow: number;
  missingCount: number;
  fxRate: number | null;
  tryOutflowEquivalent: number | null;
  tryInflowEquivalent: number | null;
}

export interface MaturityBucket {
  key: string; // '2026-W28' (week) | '2026-07' (month)
  from: string;
  to: string; // inclusive range
  count: number;
  knownOutflow: number;
  knownInflow: number;
  pureTryOutflow: number;
  pureTryInflow: number;
  missingCount: number; // unknown amounts — counted & disclosed, never summed as 0
  unknownDirectionCount: number;
  byCurrency: MaturityCurrencySlice[];
  unconvertedForeignCount: number;
  missingFxCurrencies: string[];
  items: MaturityItem[];
}

function summarizeMaturityCurrencies(
  items: ReadonlyArray<MaturityItem>,
  fxRates?: FxRateLookup,
): {
  knownOutflow: number;
  knownInflow: number;
  pureTryOutflow: number;
  pureTryInflow: number;
  byCurrency: MaturityCurrencySlice[];
  unconvertedForeignCount: number;
  missingFxCurrencies: string[];
} {
  const perCcy = new Map<
    string,
    { count: number; out: Decimal; inn: Decimal; missingCount: number; knownAmountCount: number }
  >();

  for (const it of items) {
    const ccy = normalizeCurrencyCode(it.currency);
    let entry = perCcy.get(ccy);
    if (!entry) {
      entry = { count: 0, out: zero(), inn: zero(), missingCount: 0, knownAmountCount: 0 };
      perCcy.set(ccy, entry);
    }
    entry.count++;
    if (it.amount == null) {
      entry.missingCount++;
    } else {
      entry.knownAmountCount++;
      if (it.direction === "outflow") entry.out = entry.out.plus(decimal(it.amount));
      else if (it.direction === "inflow") entry.inn = entry.inn.plus(decimal(it.amount));
    }
  }

  const sortedCurrencies = [...perCcy.keys()].sort((a, b) => {
    if (a === "TRY") return -1;
    if (b === "TRY") return 1;
    return a.localeCompare(b);
  });

  let consolidatedOut = zero();
  let consolidatedIn = zero();
  let pureTryOut = zero();
  let pureTryIn = zero();
  let unconvertedForeignCount = 0;
  const missingFxCurrencies: string[] = [];
  const byCurrency: MaturityCurrencySlice[] = [];

  for (const ccy of sortedCurrencies) {
    const b = perCcy.get(ccy)!;
    const nativeOut = money(b.out);
    const nativeIn = money(b.inn);
    if (ccy === "TRY") {
      pureTryOut = b.out;
      pureTryIn = b.inn;
    }

    const rateDec = resolvePositiveFxRate(ccy, fxRates);
    if (rateDec !== null) {
      const tryOutDec = decimal(money(b.out.times(rateDec)));
      const tryInDec = decimal(money(b.inn.times(rateDec)));
      consolidatedOut = consolidatedOut.plus(tryOutDec);
      consolidatedIn = consolidatedIn.plus(tryInDec);
      byCurrency.push({
        currency: ccy,
        count: b.count,
        knownOutflow: nativeOut,
        knownInflow: nativeIn,
        missingCount: b.missingCount,
        fxRate: rate(rateDec),
        tryOutflowEquivalent: money(tryOutDec),
        tryInflowEquivalent: money(tryInDec),
      });
    } else {
      unconvertedForeignCount += b.knownAmountCount;
      missingFxCurrencies.push(ccy);
      byCurrency.push({
        currency: ccy,
        count: b.count,
        knownOutflow: nativeOut,
        knownInflow: nativeIn,
        missingCount: b.missingCount,
        fxRate: null,
        tryOutflowEquivalent: null,
        tryInflowEquivalent: null,
      });
    }
  }

  return {
    knownOutflow: money(consolidatedOut),
    knownInflow: money(consolidatedIn),
    pureTryOutflow: money(pureTryOut),
    pureTryInflow: money(pureTryIn),
    byCurrency,
    unconvertedForeignCount,
    missingFxCurrencies,
  };
}

export function addDaysISO(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  return new Date(d.getTime() + days * 86400000).toISOString().slice(0, 10);
}

/** ISO-8601 week of a date-only ISO string (dates are already Europe/Istanbul-local). */
export function isoWeekOf(iso: string): { key: string; from: string; to: string } {
  const d = new Date(iso + "T00:00:00Z");
  const mondayOffset = (d.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const monday = new Date(d.getTime() - mondayOffset * 86400000);
  const thursday = new Date(monday.getTime() + 3 * 86400000);
  const isoYear = thursday.getUTCFullYear();
  const week = Math.ceil(((thursday.getTime() - Date.UTC(isoYear, 0, 1)) / 86400000 + 1) / 7);
  return {
    key: `${isoYear}-W${String(week).padStart(2, "0")}`,
    from: monday.toISOString().slice(0, 10),
    to: new Date(monday.getTime() + 6 * 86400000).toISOString().slice(0, 10),
  };
}

/**
 * DEC-F04-01 & DEC-F04-02: Farklı para birimleri asla kur çevrimi olmadan 1:1 toplanmaz.
 * - `currency` belirtilmemiş veya `'TRY'` olanlar TRY kovasına girer.
 * - `'USD' | 'EUR' | 'GBP'` kalemler `fxRates` verilmişse resmi kurla TRY'ye çevrilir;
 *   kur verilmemişse veya eksikse `knownOutflow`/`knownInflow` toplamına 1:1 EKLENMEZ,
 *   ayrı döviz kovalarında (`byCurrency`, `unconvertedForeignCount`, `missingFxCurrencies`) tutulur.
 */
export function groupMaturities(
  items: MaturityItem[],
  granularity: "week" | "month",
  fxRates?: FxRateLookup,
): MaturityBucket[] {
  const map = new Map<string, MaturityBucket>();
  for (const it of [...items].sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1))) {
    const g =
      granularity === "week"
        ? isoWeekOf(it.dueDate)
        : {
            key: it.dueDate.slice(0, 7),
            from: monthStartOf(it.dueDate),
            to: dueDateFor(monthStartOf(it.dueDate), 31).dueDate,
          };
    let b = map.get(g.key);
    if (!b) {
      b = {
        key: g.key,
        from: g.from,
        to: g.to,
        count: 0,
        knownOutflow: 0,
        knownInflow: 0,
        pureTryOutflow: 0,
        pureTryInflow: 0,
        missingCount: 0,
        unknownDirectionCount: 0,
        byCurrency: [],
        unconvertedForeignCount: 0,
        missingFxCurrencies: [],
        items: [],
      };
      map.set(g.key, b);
    }
    b.count++;
    b.items.push(it);
    if (it.amount == null) b.missingCount++;
    else if (it.direction !== "outflow" && it.direction !== "inflow") b.unknownDirectionCount++;
  }
  for (const b of map.values()) {
    const summary = summarizeMaturityCurrencies(b.items, fxRates);
    b.knownOutflow = summary.knownOutflow;
    b.knownInflow = summary.knownInflow;
    b.pureTryOutflow = summary.pureTryOutflow;
    b.pureTryInflow = summary.pureTryInflow;
    b.byCurrency = summary.byCurrency;
    b.unconvertedForeignCount = summary.unconvertedForeignCount;
    b.missingFxCurrencies = summary.missingFxCurrencies;
  }
  return [...map.values()].sort((a, b) => (a.from < b.from ? -1 : 1));
}

export interface MaturityWindow {
  days: number;
  from: string;
  toExclusive: string;
  count: number;
  knownOutflow: number;
  knownInflow: number;
  pureTryOutflow: number;
  pureTryInflow: number;
  missingCount: number;
  byCurrency: MaturityCurrencySlice[];
  unconvertedForeignCount: number;
  missingFxCurrencies: string[];
}

/**
 * Forward-looking windows [today, today+days). Overdue items are NOT window members.
 * DEC-F04-01 & DEC-F04-02: Never mixes foreign currency 1:1 into TRY `knownOutflow`/`knownInflow`.
 */
export function maturityWindows(
  items: MaturityItem[],
  todayISO: string,
  windows: number[] = [7, 14, 30],
  fxRates?: FxRateLookup,
): MaturityWindow[] {
  return windows.map((days) => {
    const toExclusive = addDaysISO(todayISO, days);
    const win = items.filter((i) => i.dueDate >= todayISO && i.dueDate < toExclusive);
    const missingCount = win.reduce((n, i) => (i.amount == null ? n + 1 : n), 0);
    const summary = summarizeMaturityCurrencies(win, fxRates);
    return {
      days,
      from: todayISO,
      toExclusive,
      count: win.length,
      knownOutflow: summary.knownOutflow,
      knownInflow: summary.knownInflow,
      pureTryOutflow: summary.pureTryOutflow,
      pureTryInflow: summary.pureTryInflow,
      missingCount,
      byCurrency: summary.byCurrency,
      unconvertedForeignCount: summary.unconvertedForeignCount,
      missingFxCurrencies: summary.missingFxCurrencies,
    };
  });
}

/* ── bank / counterparty exposure (calculation-rules threshold 0.40) ── */

export interface ExposureEntry {
  key: string;
  outflowSum: number;
  inflowSum: number;
  total: number; // |amount| both directions
  ratio: number; // total / knownTotal
  flagged: boolean;
}

export interface CurrencyExposureSummary {
  entries: ExposureEntry[];
  knownTotal: number;
  unknownCount: number;
}

function finalizeExposureMap(
  acc: Map<string, { out: Decimal; inn: Decimal }>,
  knownTotal: Decimal,
  unknownCount: number,
  flagRatio: number,
): CurrencyExposureSummary {
  const entries = [...acc.entries()]
    .map(([key, e]) => {
      const total = e.out.plus(e.inn);
      return {
        key,
        outflowSum: money(e.out),
        inflowSum: money(e.inn),
        total: money(total),
        ratio: ratioOrNull(total, knownTotal) ?? 0,
        flagged: false,
      };
    })
    .sort((a, b) => b.total - a.total)
    .map((e) => ({ ...e, flagged: e.ratio > flagRatio }));
  return { entries, knownTotal: money(knownTotal), unknownCount };
}

/**
 * QA-F2 & DEC-F04-02: Ondalık birikim + çoklu döviz yalıtımı (`> 0.40` yoğunlaşma eşiği dahil).
 * - `currency` belirtilmemiş veya `'TRY'` olanlar doğrudan TRY kovasına girer.
 * - Yabancı para kalemleri `fxRates` verilmişse resmi kurla TRY'ye çevrilerek konsolide yoğunlaşmaya
 *   katılır; kur verilmemişse asla `1:1` TRY yoğunlaşmasına eklenmez, `byCurrency`,
 *   `unconvertedForeignCount` ve `missingFxCurrencies` altında ayrı raporlanır.
 */
export function exposureBy(
  items: Array<{
    key: string | null;
    amount: number | null;
    currency?: string | null;
    direction: CheckDirection;
  }>,
  flagRatio = 0.4,
  fxRates?: FxRateLookup,
): {
  entries: ExposureEntry[];
  knownTotal: number;
  unknownCount: number;
  byCurrency: Record<string, CurrencyExposureSummary>;
  unconvertedForeignCount: number;
  missingFxCurrencies: string[];
} {
  const perCcyAcc = new Map<
    string,
    { acc: Map<string, { out: Decimal; inn: Decimal }>; knownTotal: Decimal; unknownCount: number; knownItemCount: number }
  >();
  let totalUnknownCount = 0;

  for (const it of items) {
    const ccy = normalizeCurrencyCode(it.currency);
    let bucket = perCcyAcc.get(ccy);
    if (!bucket) {
      bucket = { acc: new Map(), knownTotal: zero(), unknownCount: 0, knownItemCount: 0 };
      perCcyAcc.set(ccy, bucket);
    }

    if (it.amount == null) {
      totalUnknownCount++;
      bucket.unknownCount++;
      continue;
    }

    const v = decimal(it.amount).abs();
    if (v.eq(0)) continue;

    bucket.knownItemCount++;
    bucket.knownTotal = bucket.knownTotal.plus(v);
    const k = it.key ?? "(atanmadı)";
    const e = bucket.acc.get(k) ?? { out: zero(), inn: zero() };
    if (it.direction === "outflow") e.out = e.out.plus(v);
    else if (it.direction === "inflow") e.inn = e.inn.plus(v);
    bucket.acc.set(k, e);
  }

  const sortedCurrencies = [...perCcyAcc.keys()].sort((a, b) => {
    if (a === "TRY") return -1;
    if (b === "TRY") return 1;
    return a.localeCompare(b);
  });

  const byCurrency: Record<string, CurrencyExposureSummary> = {};
  const consolidatedAcc = new Map<string, { out: Decimal; inn: Decimal }>();
  let consolidatedKnownTotal = zero();
  let unconvertedForeignCount = 0;
  const missingFxCurrencies: string[] = [];

  for (const ccy of sortedCurrencies) {
    const b = perCcyAcc.get(ccy)!;
    byCurrency[ccy] = finalizeExposureMap(b.acc, b.knownTotal, b.unknownCount, flagRatio);

    const rateDec = resolvePositiveFxRate(ccy, fxRates);
    if (rateDec !== null) {
      for (const [key, native] of b.acc.entries()) {
        const tryOut = ccy === "TRY" ? native.out : decimal(money(native.out.times(rateDec)));
        const tryIn = ccy === "TRY" ? native.inn : decimal(money(native.inn.times(rateDec)));
        const cur = consolidatedAcc.get(key) ?? { out: zero(), inn: zero() };
        cur.out = cur.out.plus(tryOut);
        cur.inn = cur.inn.plus(tryIn);
        consolidatedAcc.set(key, cur);
        consolidatedKnownTotal = consolidatedKnownTotal.plus(tryOut).plus(tryIn);
      }
    } else if (b.knownItemCount > 0 || b.unknownCount > 0) {
      unconvertedForeignCount += b.knownItemCount;
      missingFxCurrencies.push(ccy);
    }
  }

  const consolidated = finalizeExposureMap(
    consolidatedAcc,
    consolidatedKnownTotal,
    totalUnknownCount,
    flagRatio,
  );
  return {
    ...consolidated,
    byCurrency,
    unconvertedForeignCount,
    missingFxCurrencies,
  };
}

/* ── loan installment schedule (derived due dates; amounts always from source) ── */

export interface ScheduledInstallment {
  no: number;
  dueDate: string;
  shortMonthAdjusted: boolean;
}

/**
 * Faz 46: Compute `firstPaymentDateISO + monthOffset` while preserving the original anchor day
 * across short months (e.g. `2026-01-31` -> `+1m` = `2026-02-28`, `+2m` = `2026-03-31`,
 * `+3m` = `2026-04-30`, `+25m` = `2028-02-29`), never permanently locking subsequent months to 28.
 */
export function addMonthsPreservingAnchorDay(
  firstPaymentDateISO: string,
  monthOffset: number,
): { dueDate: string; shortMonthAdjusted: boolean } {
  const anchorDay = Number(firstPaymentDateISO.slice(8, 10));
  const m0 = monthStartOf(firstPaymentDateISO);
  return dueDateFor(addMonths(m0, monthOffset), anchorDay);
}

/**
 * Source sheet has NO per-row dates; due dates derive deterministically from
 * first_payment_date + (no−1) months on the same anchor day (short months clamp — dueDateFor).
 */
export function scheduleDueDates(firstPaymentISO: string, count: number): ScheduledInstallment[] {
  return Array.from({ length: count }, (_, i) => {
    const d = addMonthsPreservingAnchorDay(firstPaymentISO, i);
    return { no: i + 1, dueDate: d.dueDate, shortMonthAdjusted: d.shortMonthAdjusted };
  });
}

/* ── loan reconciliation (calculation-rules §Loan; ±1 TL) — FLAGS ONLY ── */

export interface LoanReconIssue {
  code: "installment_sum_mismatch" | "finance_cost_mismatch" | "missing_totals";
  message: string;
  diff: number | null;
}

/** Σtaksit ≈ toplam ödeme; toplam − anapara ≈ fark. Mismatch is flagged, values NEVER adjusted. */
export function reconcileLoan(input: {
  installmentSum: number | null; // source Σ cell (B12)
  totalPayment: number | null; // B10
  principal: number | null; // B4
  financeCost: number | null; // B11
  toleranceTry?: number;
}): { ok: boolean; issues: LoanReconIssue[] } {
  const tol = input.toleranceTry ?? 1;
  const issues: LoanReconIssue[] = [];
  const missing = (
    [
      ["installmentSum", input.installmentSum],
      ["totalPayment", input.totalPayment],
      ["principal", input.principal],
      ["financeCost", input.financeCost],
    ] as const
  )
    .filter(([, v]) => v == null)
    .map(([k]) => k);
  if (missing.length > 0) {
    issues.push({
      code: "missing_totals",
      message: `Kaynakta eksik mutabakat alanları: ${missing.join(", ")}`,
      diff: null,
    });
  }
  if (input.installmentSum != null && input.totalPayment != null) {
    const diff = money(decimal(input.installmentSum).minus(decimal(input.totalPayment)));
    if (Math.abs(diff) > tol) {
      issues.push({
        code: "installment_sum_mismatch",
        message: `Σtaksit ${input.installmentSum.toFixed(2)} ≠ toplam ödeme ${input.totalPayment.toFixed(2)} (fark ${diff.toFixed(2)})`,
        diff,
      });
    }
  }
  if (input.totalPayment != null && input.principal != null && input.financeCost != null) {
    const diff = money(
      decimal(input.totalPayment).minus(decimal(input.principal)).minus(decimal(input.financeCost)),
    );
    if (Math.abs(diff) > tol) {
      issues.push({
        code: "finance_cost_mismatch",
        message: `toplam − anapara ≠ fark (sapma ${diff.toFixed(2)})`,
        diff,
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

/* ── debt-service monthly load (checks + installments) ── */

export interface DebtServiceMonth {
  monthStart: string;
  count: number;
  knownOutflow: number;
  knownInflow: number;
  pureTryOutflow: number;
  pureTryInflow: number;
  missingCount: number;
  byCurrency: MaturityCurrencySlice[];
  unconvertedForeignCount: number;
  missingFxCurrencies: string[];
}

export function debtServiceByMonth(
  items: MaturityItem[],
  fxRates?: FxRateLookup,
): DebtServiceMonth[] {
  return groupMaturities(items, "month", fxRates).map((b) => ({
    monthStart: b.from,
    count: b.count,
    knownOutflow: b.knownOutflow,
    knownInflow: b.knownInflow,
    pureTryOutflow: b.pureTryOutflow,
    pureTryInflow: b.pureTryInflow,
    missingCount: b.missingCount,
    byCurrency: b.byCurrency,
    unconvertedForeignCount: b.unconvertedForeignCount,
    missingFxCurrencies: b.missingFxCurrencies,
  }));
}
