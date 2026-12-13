/**
 * F5.5 · Optimizasyon & Faz F5 Kapısı — Kanonik Uçtan Uca Doğrulama ve Benchmark Paketi
 *
 * Kapsam (`docs/production-readiness-plan.md` §3, §4 F5.5 ve Faz F5 Kapısı):
 *  1. Bağımsız Saf `BigInt` Kuruş / Rasyonel Test Oracle Mutabakatı (`src/lib/**` aritmetiğinden bağımsız):
 *     - Elle çözülebilir (hand-solvable) nakit tabanı optimizasyon örneklerinde 3 amaç fonksiyonu
 *       (`max_liquidity_buffer`, `min_financing_cost`, `min_late_payment`), erken ödeme iskontosu
 *       (`advance_payment`), atıl nakit geri ödemesi (`repay_facility`), azami vade erteleme sınırı
 *       (`maxDelayDays`), `FIN-03` boş açılış durdurması ve `infeasible` (yetersiz limit / sert vade)
 *       artık açık (`unclosedShortfall`) hesaplamalarının `0,00` kuruş sapmayla doğrulanması.
 *     - Hesaplama süresi (`p50` / `p95` ms) ve veri hacmi sınırlarının (`91g × 150 kalem`, `365g × 600 kalem`
 *       ve `MAX_OPTIMIZATION_CANDIDATES = 2000` hacim muhafızı) ölçülmesi.
 *  2. `/scenarios/optimization` Kusur Kapanışları, 5-Rol RBAC / PG16 RLS (`SQLSTATE 42501`), `G07` & `FND-08`:
 *     - `G07`: `Europe/Istanbul` gece yarısı sınırında (`2026-11-30T21:30:00Z` -> `2026-12-01`) doğru gün kesimi.
 *     - `FND-08`: Bozuk `?runId=` parametresinde **0 SQL sorgusu**, `22P02` sıfırlama ve `optimization-invalid-uuid-banner`;
 *       veritabanı okuma hatasında sessiz `.catch(() => [])` yerine açık `optimization-db-error-banner`.
 *     - 5-Rol RBAC + PG16 RLS: `viewer` ve `finance_approver` rollerinde yazma formları gizlenir
 *       (`optimization-readonly-role-notice`), Server Action çağrıları `0` SQL ile `FORBIDDEN` fırlatır,
 *       PG16 RLS doğrudan yazmaları `SQLSTATE 42501` ile reddeder; yetkili rollerde manifest etiketleri birebir korunur.
 *  3. Eksik Veri (`FIN-03`, `G02`, `DEC-F04-02` / `G06`), Sert Vadeler, Sıfır Canlı Defter Mutasyonu,
 *     Öneri vs Onaylı Finansal Kayıt Ayrımı, 4-Göz Maker-Checker ve Dönem Kilidi (`accounting_periods` / `cashflow_months`):
 *     - Vergi, SGK, maaş (`payroll_tax_accruals` + `payments`), çek ve kredi taksiti gibi sert vadeler ASLA ertelenmez.
 *     - `runOptimization` canlı finansal/defter tablolarında **0 mutasyon** üretir; icra (`executeOptimizationPlan`)
 *       yalnız `approval_status === 'approved'` (`maker <> checker`) ve açık dönem doğrulaması sonrası çalışır.
 *  4. FAZ F5 KAPISI ("Tek iş kitabı maliyeti, kapasiteyi, ROI'yi ve baz senaryoyu besler. Karar grafikleri bağımsız oracle ile karşılaştırılır."):
 *     - Tek bir Golden V2 çalışma kitabı (`17_sheets_200_cols`) yüklenerek aynı oturumda Kapasite (`G08` `%75` +
 *       `capacityModel`), Maliyet & Kârlılık (`15,00` / `13,3333 TRY/dk` + `profitabilityModel`), Makine ROI &
 *       Finansman Tahsisi (`G09` `%20` ROI / `5,0` yıl + `TRY`/`EUR` tahsis) ve Baz/Şok Senaryo + Karar Grafikleri +
 *       Optimizasyon çıktıları bağımsız `BigInt` oracle ile kuruşu kuruşuna doğrulanır.
 *
 * Güvenlik Kuralı (`DISPOSABLE_SYNTHETIC`):
 *   Canlı `mas_radar_dev` veritabanına veya `5432` portuna ASLA bağlanmaz. İzole PG16 kümesini
 *   (`127.0.0.1:55450`) kurar, `mas_radar_f55_verify` üzerinde `125/125` migration uygular ve `afterAll`
 *   bloğunda `DROP DATABASE IF EXISTS mas_radar_f55_verify WITH (FORCE)` (`pg_database = 0`) + `pg_ctl stop` +
 *   geçici dizin silme temizliğini kanıtlar.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Client, Pool } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, DB_ROLE, type AppRole } from "@/lib/authz/matrix";
import { MIGRATIONS_DIR, checksumContent, validateFileSet } from "../../scripts/db/migration-lib";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  buildGoldenV2WorkbookBuffer,
  computeSyntheticTurkishIban,
} from "../fixtures/pr-golden/generator";
import { GOLDEN_PR_ORACLE } from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const INTEGRATION_TEST_TIMEOUT_MS = 180_000;

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF `BigInt` KURUŞ VE SABİT NOKTALI TEST ORACLE (`src/lib/**` KODUNDAN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_12 = BigInt(12);
const BI_100 = BigInt(100);
const FP_SCALE = BigInt("1000000000000"); // 10^12
const FP_PER_KURUS = FP_SCALE / BI_100; // 10^10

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

function oraParseKurus(raw: string | number): bigint {
  return oraParseScaled(raw, 2);
}

function oraParseFp(raw: string | number): bigint {
  return oraParseScaled(raw, 12);
}

function oraDivHalfUp(num: bigint, den: bigint): bigint {
  if (den === BI_0) throw new Error("Oracle: sıfıra bölme");
  const neg = (num < BI_0) !== (den < BI_0);
  const a = num < BI_0 ? -num : num;
  const b = den < BI_0 ? -den : den;
  const q = a / b;
  const r = a % b;
  const rounded = r * BI_2 >= b ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

function oraKurusToNumber(k: bigint): number {
  const neg = k < BI_0;
  const abs = neg ? -k : k;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

function oraAddDaysISO(fromISO: string, days: number): string {
  const ms = Date.parse(`${fromISO}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Kod-noktası (binary) kimlik karşılaştırması — locale'den bağımsız toplam sıra. */
function oraCmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface OraPayment {
  id: string;
  label: string;
  dueDate: string;
  amount: number;
  hard: boolean;
  latestDate?: string | null;
  subjectTable?: string | null;
}

interface OraFacility {
  id: string;
  label: string;
  available: number;
  interestRate: number | null;
}

function oraProjectSeriesKurus(params: {
  anchorDate: string;
  horizonDays: number;
  openingKurus: bigint;
  inflows: ReadonlyArray<{ date: string; amountKurus: bigint }>;
  payments: ReadonlyArray<{ dueDate: string; amountKurus: bigint }>;
}): Array<{ date: string; balanceKurus: bigint }> {
  const byDate = new Map<string, bigint>();
  for (const inf of params.inflows) {
    byDate.set(inf.date, (byDate.get(inf.date) ?? BI_0) + inf.amountKurus);
  }
  for (const pay of params.payments) {
    byDate.set(pay.dueDate, (byDate.get(pay.dueDate) ?? BI_0) - pay.amountKurus);
  }
  const out: Array<{ date: string; balanceKurus: bigint }> = [];
  let running = params.openingKurus;
  for (let i = 0; i < params.horizonDays; i += 1) {
    const dt = oraAddDaysISO(params.anchorDate, i);
    running += byDate.get(dt) ?? BI_0;
    out.push({ date: dt, balanceKurus: running });
  }
  return out;
}

/**
 * Bağımsız saf `BigInt` kuruş optimizasyon oracle'ı (`src/lib/optimization/**` kodundan bağımsız).
 */
function oraHandSolveOptimization(input: {
  objective: "max_liquidity_buffer" | "min_financing_cost" | "min_late_payment";
  anchorDate: string;
  horizonDays: number;
  openingCash: number | null;
  minCashFloor: number;
  maxDelayDays?: number | null;
  inflows: ReadonlyArray<{ date: string; amount: number }>;
  payments: ReadonlyArray<OraPayment>;
  facilities: ReadonlyArray<OraFacility>;
}) {
  if (input.openingCash === null) {
    return {
      status: "halted_missing_data" as const,
      feasible: false,
      worstBalanceBefore: 0,
      worstBalanceAfter: 0,
      unclosedShortfall: 0,
      actions: [] as Array<{
        kind: string;
        subjectId: string | null;
        currentDate: string | null;
        proposedDate: string | null;
        amount: number;
      }>,
    };
  }

  const openingK = oraParseKurus(input.openingCash);
  const floorK = oraParseKurus(input.minCashFloor);
  const workInflows = input.inflows.map((f) => ({
    date: f.date,
    amountKurus: oraParseKurus(f.amount),
  }));
  const workPayments = input.payments.map((p) => ({
    ...p,
    amountKurus: oraParseKurus(p.amount),
  }));
  const workFacs = input.facilities.map((f) => ({
    ...f,
    availKurus: oraParseKurus(f.available),
  }));

  const before = oraProjectSeriesKurus({
    anchorDate: input.anchorDate,
    horizonDays: input.horizonDays,
    openingKurus: openingK,
    inflows: workInflows,
    payments: workPayments,
  });
  let worstBeforeK = before[0]?.balanceKurus ?? BI_0;
  for (const pt of before) {
    if (pt.balanceKurus < worstBeforeK) worstBeforeK = pt.balanceKurus;
  }

  const actions: Array<{
    kind: string;
    subjectId: string | null;
    currentDate: string | null;
    proposedDate: string | null;
    amount: number;
  }> = [];

  if (before.some((pt) => pt.balanceKurus < floorK)) {
    const markers: Array<{ date: string; amountKurus: bigint }> = [];
    const moved = new Set<string>();
    const reportedHard = new Set<string>();

    for (let pass = 0; pass < input.horizonDays + 2; pass += 1) {
      const probe = oraProjectSeriesKurus({
        anchorDate: input.anchorDate,
        horizonDays: input.horizonDays,
        openingKurus: openingK,
        inflows: [...workInflows, ...markers],
        payments: workPayments,
      });
      const breach = probe.find((pt) => pt.balanceKurus < floorK);
      if (!breach) break;

      let gapK = floorK - breach.balanceKurus;

      const runDefer = (smallestFirst: boolean) => {
        const cands = workPayments
          .filter(
            (p) =>
              !p.hard &&
              p.subjectTable !== null &&
              !moved.has(p.id) &&
              p.dueDate <= breach.date,
          )
          .sort((a, b) => {
            if (a.amountKurus !== b.amountKurus) {
              return smallestFirst
                ? a.amountKurus < b.amountKurus
                  ? -1
                  : 1
                : a.amountKurus > b.amountKurus
                  ? -1
                  : 1;
            }
            return oraCmpId(a.id, b.id);
          });

        for (const p of cands) {
          if (gapK <= BI_0) break;
          const without = oraProjectSeriesKurus({
            anchorDate: input.anchorDate,
            horizonDays: input.horizonDays,
            openingKurus: openingK,
            inflows: [...workInflows, ...markers],
            payments: workPayments.filter((x) => x.id !== p.id),
          });
          const maxDelayIso =
            input.maxDelayDays != null && input.maxDelayDays > 0
              ? oraAddDaysISO(p.dueDate, input.maxDelayDays)
              : null;
          const effLatest =
            p.latestDate && maxDelayIso
              ? p.latestDate < maxDelayIso
                ? p.latestDate
                : maxDelayIso
              : p.latestDate ?? maxDelayIso ?? null;

          const suffixMin = new Array<bigint>(without.length);
          let rMin = without[without.length - 1]?.balanceKurus ?? BI_0;
          for (let k = without.length - 1; k >= 0; k -= 1) {
            if (without[k]!.balanceKurus < rMin) rMin = without[k]!.balanceKurus;
            suffixMin[k] = rMin;
          }

          let chosen = -1;
          let fallback = -1;
          for (let idx = 0; idx < without.length; idx += 1) {
            const d = without[idx]!;
            if (d.date <= breach.date || d.date <= p.dueDate) continue;
            if (effLatest && d.date > effLatest) continue;
            if (d.balanceKurus - p.amountKurus >= floorK) {
              if (fallback === -1) fallback = idx;
              if (suffixMin[idx]! - p.amountKurus >= floorK) {
                chosen = idx;
                break;
              }
            }
          }
          const finalIdx = chosen !== -1 ? chosen : fallback;
          if (finalIdx === -1) continue;
          const targetDate = without[finalIdx]!.date;
          actions.push({
            kind: "defer_payment",
            subjectId: p.id,
            currentDate: p.dueDate,
            proposedDate: targetDate,
            amount: oraKurusToNumber(p.amountKurus),
          });
          gapK -= p.amountKurus;
          p.dueDate = targetDate;
          moved.add(p.id);
        }
      };

      const runFacility = () => {
        if (gapK <= BI_0) return;
        const ordered = [...workFacs]
          .filter((f) => f.availKurus > BI_0)
          .sort((a, b) => {
            const ar = a.interestRate ?? Number.POSITIVE_INFINITY;
            const br = b.interestRate ?? Number.POSITIVE_INFINITY;
            return ar - br || oraCmpId(a.id, b.id);
          });
        for (const f of ordered) {
          if (gapK <= BI_0) break;
          const drawK = gapK < f.availKurus ? gapK : f.availKurus;
          if (drawK <= BI_0) continue;
          actions.push({
            kind: "draw_facility",
            subjectId: f.id,
            currentDate: null,
            proposedDate: breach.date,
            amount: oraKurusToNumber(drawK),
          });
          workInflows.push({ date: breach.date, amountKurus: drawK });
          f.availKurus -= drawK;
          gapK -= drawK;
        }
      };

      const runHardHold = () => {
        const hardDue = workPayments
          .filter((p) => p.hard && !reportedHard.has(p.id) && p.dueDate <= breach.date)
          .sort((a, b) =>
            a.amountKurus !== b.amountKurus
              ? a.amountKurus > b.amountKurus
                ? -1
                : 1
              : oraCmpId(a.id, b.id),
          );
        if (gapK > BI_0 && hardDue.length > 0) {
          const h = hardDue[0]!;
          reportedHard.add(h.id);
          actions.push({
            kind: "hold_buffer",
            subjectId: h.subjectTable === null ? null : h.id,
            currentDate: h.dueDate,
            proposedDate: null,
            amount: oraKurusToNumber(h.amountKurus),
          });
        }
      };

      if (input.objective === "min_late_payment") {
        runFacility();
        if (gapK > BI_0) {
          runDefer(false);
          runHardHold();
        }
      } else if (input.objective === "min_financing_cost") {
        runDefer(true);
        runHardHold();
        runFacility();
      } else {
        runDefer(false);
        runHardHold();
        runFacility();
      }

      if (gapK > BI_0) {
        actions.push({
          kind: "hold_buffer",
          subjectId: null,
          currentDate: null,
          proposedDate: breach.date,
          amount: oraKurusToNumber(gapK),
        });
        markers.push({ date: breach.date, amountKurus: gapK });
      }
    }
  }

  const after = oraProjectSeriesKurus({
    anchorDate: input.anchorDate,
    horizonDays: input.horizonDays,
    openingKurus: openingK,
    inflows: workInflows,
    payments: workPayments,
  });
  let worstAfterK = after[0]?.balanceKurus ?? BI_0;
  for (const pt of after) {
    if (pt.balanceKurus < worstAfterK) worstAfterK = pt.balanceKurus;
  }
  const shortfallK = floorK > worstAfterK ? floorK - worstAfterK : BI_0;

  return {
    status: shortfallK === BI_0 ? ("feasible" as const) : ("infeasible" as const),
    feasible: shortfallK === BI_0,
    worstBalanceBefore: oraKurusToNumber(worstBeforeK),
    worstBalanceAfter: oraKurusToNumber(worstAfterK),
    unclosedShortfall: oraKurusToNumber(shortfallK),
    actions,
  };
}

/** Bağımsız Hamilton (en büyük kalan) kuruş dağıtım oracle'ı (Faz F5 Kapısı `F5.3`). */
function oraHamiltonAllocateKurus(
  totalTry: number,
  weights: ReadonlyArray<{ key: string; weight: number }>,
): Record<string, number> {
  const totalKurus = oraParseKurus(totalTry);
  const sumW = weights.reduce((s, w) => s + w.weight, 0);
  if (sumW <= 0) return Object.fromEntries(weights.map((w) => [w.key, 0]));
  const raw = weights.map((w, idx) => {
    const num = totalKurus * BigInt(Math.round(w.weight * 1_000_000));
    const den = BigInt(Math.round(sumW * 1_000_000));
    const fl = num / den;
    const rem = num % den;
    return { key: w.key, idx, floorK: fl, rem };
  });
  let leftover = totalKurus - raw.reduce((s, r) => s + r.floorK, BI_0);
  const byRem = [...raw].sort((a, b) =>
    a.rem !== b.rem ? (a.rem > b.rem ? -1 : 1) : a.idx - b.idx,
  );
  for (const item of byRem) {
    if (leftover <= BI_0) break;
    item.floorK += BI_1;
    leftover -= BI_1;
  }
  return Object.fromEntries(raw.map((r) => [r.key, oraKurusToNumber(r.floorK)]));
}

/** Bağımsız klasik aylık senaryo oracle'ı (Faz F5 Kapısı `F5.4`). */
function oraClassicScenarioMonths(
  baseline: ReadonlyArray<{
    monthStart: string;
    opening: number | null;
    income: number | null;
    expense: number | null;
    closing: number | null;
  }>,
  params: { revenuePct?: number; loanInterestShockPct?: number; includeDebtService?: boolean },
  debtRows: ReadonlyArray<{ monthStart: string; knownOutflow: number; activePrincipalTry: number }>,
) {
  const revFp = oraParseFp(params.revenuePct ?? 0);
  const shockFp = oraParseFp(params.loanInterestShockPct ?? 0);
  const debtMap = new Map(debtRows.map((d) => [d.monthStart, d]));
  let runningK: bigint | null =
    baseline[0]?.opening != null ? oraParseKurus(baseline[0].opening) : null;

  return baseline.map((m) => {
    const inK =
      m.income == null
        ? null
        : oraDivHalfUp(
            oraDivHalfUp(oraParseFp(m.income) * (FP_SCALE + revFp), FP_SCALE),
            FP_PER_KURUS,
          );
    let outK = m.expense == null ? null : oraParseKurus(m.expense);
    const dRow = debtMap.get(m.monthStart);
    if (outK != null && params.includeDebtService && dRow) {
      outK += oraParseKurus(dRow.knownOutflow);
    }
    if (outK != null && shockFp !== BI_0 && dRow && dRow.activePrincipalTry > 0) {
      const addFp = oraDivHalfUp(
        oraDivHalfUp(oraParseFp(dRow.activePrincipalTry) * shockFp, FP_SCALE) * FP_SCALE,
        BI_12 * FP_SCALE,
      );
      outK += oraDivHalfUp(addFp, FP_PER_KURUS);
    }
    const closeK =
      runningK != null && inK != null && outK != null ? runningK + (inK - outK) : null;
    if (closeK != null) runningK = closeK;
    return {
      monthStart: m.monthStart,
      baseClose: m.closing,
      scenClose: closeK == null ? null : oraKurusToNumber(closeK),
    };
  });
}

function percentile(sortedAsc: ReadonlyArray<number>, p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Number(sortedAsc[idx]!.toFixed(3));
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
  usePathname: () => "/scenarios/optimization",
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

import OptimizationPage from "@/app/(dashboard)/scenarios/optimization/page";
import {
  executeOptimizationPlanAction,
  requestOptimizationApprovalAction,
  runLiquidityOptimizationAction,
  runOptimizationCandidateAction,
} from "@/app/(dashboard)/scenarios/actions";
import { capacityModel, cashTrendModel, profitabilityModel } from "@/lib/analytics/models";
import { decideApproval } from "@/lib/approvals/engine";
import { loadCashMonths } from "@/lib/cashflow/engine";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  lockCashflowPeriod,
  reopenCashflowPeriod,
} from "@/lib/cashflow/period-lock";
import { addIban, createCounterparty } from "@/lib/counterparties/engine";
import { recordRate } from "@/lib/fx/engine";
import { confirmImport, previewImport, verifyPreviewCommitParity } from "@/lib/importers/v2/service";
import {
  executeOptimizationPlan,
  isValidOptimizationUuid,
  loadOptimizationDataQuality,
  loadOptimizationRuns,
  loadRecommendations,
  requestOptimizationApproval,
  runOptimization,
} from "@/lib/optimization/engine";
import {
  MAX_OPTIMIZATION_CANDIDATES,
  optimize,
  resultDigest,
  type PaymentCandidate,
} from "@/lib/optimization/rules";
import {
  buildPartProfitabilityDataset,
  loadActualCostBridge,
} from "@/lib/production/actual-cost-bridge";
import {
  loadCapacityModels,
  loadCostModels,
  loadFinanceCostAllocations,
  loadMachineMinuteAllocations,
  loadMachineRoi,
  loadPartProfitability,
  mapFinanceCostAllocations,
} from "@/lib/production/engine";
import { compareScenarios } from "@/lib/production/rules";
import { istanbulDateISO } from "@/lib/reports/rules";
import { createAndRun, loadScenarioRun, loadUnifiedScenarioWeeks } from "@/lib/scenarios/engine";
import { runUnifiedDynamicScenario } from "@/lib/scenarios/unified-engine";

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

function allocateFreeHighPort(preferredPort = 55450): Promise<number> {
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

function createCountingSpyPool(backingPool: Pool): {
  pool: Pool;
  getQueryCount: () => number;
  getRecommendationQueryCount: () => number;
} {
  let count = 0;
  let recCount = 0;
  const spyPool = {
    query: (...args: Parameters<Pool["query"]>) => {
      count += 1;
      if (typeof args[0] === "string" && args[0].includes("optimization_recommendation_detail")) {
        recCount += 1;
      }
      return (backingPool.query as (...a: unknown[]) => Promise<unknown>)(...args);
    },
    connect: async () => {
      count += 1;
      return backingPool.connect();
    },
  } as unknown as Pool;
  return {
    pool: spyPool,
    getQueryCount: () => count,
    getRecommendationQueryCount: () => recCount,
  };
}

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
                  const sp = `sp_f55_${++spSeq}`;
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
 * 3) BELLEK-İÇİ BAĞIMSIZ `BigInt` ORACLE & SÜRE / VERİ HACMİ BENCHMARK SÜİTİ
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F5.5 · Bellek-içi bağımsız BigInt oracle mutabakatı, G07 İstanbul kesimi ve p50/p95 hacim benchmarkı", () => {
  it("Elle çözülebilir (hand-solvable) fixture'larda 3 amaç fonksiyonu, maxDelayDays, FIN-03 ve çözümsüzlük (infeasible) bağımsız BigInt oracle ile 0,00 kuruş sapmayla eşleşir", () => {
    const handFixture = {
      anchorDate: "2026-12-01",
      horizonDays: 21,
      openingCash: 180_000,
      minCashFloor: 50_000,
      inflows: [{ date: "2026-12-10", amount: 260_000 }],
      payments: [
        {
          id: "hard-tax-01",
          label: "KDV & Stopaj Tahakkuku",
          dueDate: "2026-12-03",
          amount: 80_000,
          hardDeadline: true,
          hard: true,
        },
        {
          id: "soft-small-01",
          label: "Tedarikçi Ambalaj",
          dueDate: "2026-12-03",
          amount: 45_000,
          hardDeadline: false,
          hard: false,
        },
        {
          id: "soft-med-02",
          label: "Tedarikçi Rulman",
          dueDate: "2026-12-03",
          amount: 55_000,
          hardDeadline: false,
          hard: false,
        },
        {
          id: "soft-large-03",
          label: "Tedarikçi Çelik Sac",
          dueDate: "2026-12-03",
          amount: 110_000,
          hardDeadline: false,
          hard: false,
        },
      ],
      facilities: [
        { id: "fac-expensive", label: "Banka B Rotatif", available: 150_000, interestRate: 0.54 },
        { id: "fac-cheap", label: "Banka A Rotatif", available: 150_000, interestRate: 0.39 },
      ],
    };

    // Kalemle elle çözülmüş (kod çalıştırılmadan türetilmiş) sabit beklentiler — oracle'ın kendisi de bunlara bağlanır:
    //   Açılış 180.000, taban 50.000; 03.12: -80.000 (sert) -45.000 -55.000 -110.000 => -110.000; 10.12: +260.000.
    //   İlk ihlal 03.12, açık = 50.000 - (-110.000) = 160.000.
    //   max_liquidity_buffer (büyükten küçüğe): 110.000 -> 10.12 (kalan 50.000), 55.000 -> 10.12 (kalan -5.000).
    //     Sonra 03.12 = 180.000 - 80.000 - 45.000 = 55.000; 10.12 = 55.000 + 260.000 - 165.000 = 150.000 => en düşük 55.000.
    //   min_financing_cost (küçükten büyüğe, faizsiz erteleme): 45.000, 55.000, 110.000 -> 10.12 (kalan 115.000/60.000/-50.000).
    //     Sonra 03.12 = 100.000; 10.12 = 100.000 + 260.000 - 210.000 = 150.000 => en düşük 100.000.
    //   min_late_payment (önce en ucuz limit): %39 limitten 150.000, %54 limitten 10.000 => 03.12 = 50.000 (tam taban).
    const HAND_EXPECTED = {
      max_liquidity_buffer: {
        worstBalanceAfter: 55_000,
        actions: [
          { kind: "defer_payment", subjectId: "soft-large-03", currentDate: "2026-12-03", proposedDate: "2026-12-10", amount: 110_000 },
          { kind: "defer_payment", subjectId: "soft-med-02", currentDate: "2026-12-03", proposedDate: "2026-12-10", amount: 55_000 },
        ],
      },
      min_financing_cost: {
        worstBalanceAfter: 100_000,
        actions: [
          { kind: "defer_payment", subjectId: "soft-small-01", currentDate: "2026-12-03", proposedDate: "2026-12-10", amount: 45_000 },
          { kind: "defer_payment", subjectId: "soft-med-02", currentDate: "2026-12-03", proposedDate: "2026-12-10", amount: 55_000 },
          { kind: "defer_payment", subjectId: "soft-large-03", currentDate: "2026-12-03", proposedDate: "2026-12-10", amount: 110_000 },
        ],
      },
      min_late_payment: {
        worstBalanceAfter: 50_000,
        actions: [
          { kind: "draw_facility", subjectId: "fac-cheap", currentDate: null, proposedDate: "2026-12-03", amount: 150_000 },
          { kind: "draw_facility", subjectId: "fac-expensive", currentDate: null, proposedDate: "2026-12-03", amount: 10_000 },
        ],
      },
    } as const;

    for (const objective of [
      "max_liquidity_buffer",
      "min_financing_cost",
      "min_late_payment",
    ] as const) {
      const actual = optimize({
        objective,
        anchorDate: handFixture.anchorDate,
        horizonDays: handFixture.horizonDays,
        openingCash: handFixture.openingCash,
        minCashFloor: handFixture.minCashFloor,
        inflows: handFixture.inflows,
        payments: handFixture.payments,
        facilities: handFixture.facilities,
      });
      const expected = oraHandSolveOptimization({
        objective,
        anchorDate: handFixture.anchorDate,
        horizonDays: handFixture.horizonDays,
        openingCash: handFixture.openingCash,
        minCashFloor: handFixture.minCashFloor,
        inflows: handFixture.inflows,
        payments: handFixture.payments,
        facilities: handFixture.facilities,
      });

      expect(actual.status).toBe(expected.status);
      expect(actual.feasible).toBe(expected.feasible);
      expect(actual.worstBalanceBefore).toBe(expected.worstBalanceBefore);
      expect(actual.worstBalanceAfter).toBe(expected.worstBalanceAfter);
      expect(actual.unclosedShortfall).toBe(expected.unclosedShortfall);
      expect(
        actual.recommendations.map((r) => ({
          kind: r.actionKind,
          subjectId: r.subjectId,
          currentDate: r.currentDate,
          proposedDate: r.proposedDate,
          amount: r.amount,
        })),
      ).toEqual(expected.actions);

      // Elle türetilmiş sabitlerle hem çözücü hem oracle birebir eşleşir (oracle'ın aynı hatayı taşıması engellenir).
      const hand = HAND_EXPECTED[objective];
      expect(actual.status).toBe("feasible");
      expect(actual.worstBalanceBefore).toBe(-110_000);
      expect(expected.worstBalanceBefore).toBe(-110_000);
      expect(actual.worstBalanceAfter).toBe(hand.worstBalanceAfter);
      expect(expected.worstBalanceAfter).toBe(hand.worstBalanceAfter);
      expect(actual.unclosedShortfall).toBe(0);
      expect(expected.actions).toEqual(hand.actions);

      // Sert vade ASLA ertelenmez!
      expect(
        actual.recommendations.some(
          (r) => r.actionKind === "defer_payment" && r.subjectId === "hard-tax-01",
        ),
      ).toBe(false);

      // Tekrarlanan koşularda byte-identical digest
      expect(
        resultDigest(
          optimize({
            objective,
            anchorDate: handFixture.anchorDate,
            horizonDays: handFixture.horizonDays,
            openingCash: handFixture.openingCash,
            minCashFloor: handFixture.minCashFloor,
            inflows: handFixture.inflows,
            payments: [...handFixture.payments].reverse(),
            facilities: [...handFixture.facilities].reverse(),
          }),
        ),
      ).toBe(resultDigest(actual));
    }

    // Çözümsüz (infeasible) + maxDelayDays kısıtı: D+4 sınırı D+10 tahsilatına ulaşamaz, limit boşluğu 60.000 < 160.000 açık -> 100.000 artık açık!
    const infeasibleActual = optimize({
      objective: "max_liquidity_buffer",
      anchorDate: handFixture.anchorDate,
      horizonDays: handFixture.horizonDays,
      openingCash: handFixture.openingCash,
      minCashFloor: handFixture.minCashFloor,
      maxDelayDays: 4,
      inflows: handFixture.inflows,
      payments: handFixture.payments,
      facilities: [{ id: "fac-limited", label: "Kısıtlı Limit", available: 60_000, interestRate: 0.4 }],
    });
    const infeasibleExpected = oraHandSolveOptimization({
      objective: "max_liquidity_buffer",
      anchorDate: handFixture.anchorDate,
      horizonDays: handFixture.horizonDays,
      openingCash: handFixture.openingCash,
      minCashFloor: handFixture.minCashFloor,
      maxDelayDays: 4,
      inflows: handFixture.inflows,
      payments: handFixture.payments,
      facilities: [{ id: "fac-limited", label: "Kısıtlı Limit", available: 60_000, interestRate: 0.4 }],
    });

    expect(infeasibleActual.status).toBe("infeasible");
    expect(infeasibleActual.feasible).toBe(false);
    expect(infeasibleActual.unclosedShortfall).toBe(100_000);
    expect(infeasibleActual.unclosedShortfall).toBe(infeasibleExpected.unclosedShortfall);
    expect(infeasibleActual.worstBalanceAfter).toBe(-50_000);
    // Elle: D+4 penceresinde (<= 07.12) hiçbir gün 160.000 açığı kaldırmaz -> 3 esnek kalem ertelenemez;
    // sert vergi kalemi (80.000) açıkça "ertelenemez" olarak işaretlenir, 60.000 limit çekilir, 100.000 artık açık raporlanır.
    expect(
      infeasibleActual.recommendations.map((r) => [r.actionKind, r.subjectId, r.amount, r.rationaleCodes.join("+")]),
    ).toEqual([
      ["hold_buffer", "hard-tax-01", 80_000, "sert_vade_ertelenemez"],
      ["draw_facility", "fac-limited", 60_000, "nakit_tabani_ihlali+limit_cekimi_gerekli"],
      ["hold_buffer", null, 100_000, "limit_yetersiz"],
    ]);
    expect(infeasibleActual.infeasibilityReasons.some((x) => x.startsWith("3 esnek ödeme kalemi azami vade"))).toBe(true);
    expect(infeasibleActual.infeasibilityReasons.some((x) => x.includes("Sert vadeli"))).toBe(true);
  });

  it("G07 İstanbul gün kesimi (`istanbulDateISO('2026-11-30T21:30:00Z') === '2026-12-01'`) ve FND-08 UUID doğrulayıcısı doğru çalışır", () => {
    const utcLateEvening = new Date("2026-11-30T21:30:00Z"); // UTC: 2026-11-30, Istanbul (+03:00): 2026-12-01 00:30
    expect(utcLateEvening.toISOString().slice(0, 10)).toBe("2026-11-30");
    expect(istanbulDateISO(utcLateEvening)).toBe("2026-12-01");

    expect(isValidOptimizationUuid("95c38c9e-0c10-4bb7-b2b7-5f01cd603335")).toBe(true);
    expect(isValidOptimizationUuid("not-a-uuid")).toBe(false);
    expect(isValidOptimizationUuid("../approvals")).toBe(false);
    expect(isValidOptimizationUuid("")).toBe(false);
  });

  it("Performans & Veri Hacmi Sınırı Ölçümü: 91g × 150 yükümlülük ve 365g × 600 yükümlülük p50/p95 ms bütçeleri içinde deterministik çözülür", () => {
    const buildSyntheticWorkload = (horizonDays: number, count: number): PaymentCandidate[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `cand-${String(i + 1).padStart(4, "0")}`,
        label: `Yükümlülük #${i + 1}`,
        dueDate: oraAddDaysISO("2026-12-01", (i % Math.max(1, horizonDays - 10)) + 1),
        amount: 2_500 + ((i * 317) % 18_000),
        hardDeadline: i % 4 === 0,
        subjectTable: i % 4 === 0 ? "loan_installments" : "payment_instances",
      }));

    const inflows91 = Array.from({ length: 13 }, (_, w) => ({
      date: oraAddDaysISO("2026-12-01", (w + 1) * 7 - 1),
      amount: 145_000,
    }));
    const payments91 = buildSyntheticWorkload(91, 150);
    const facilities = [
      { id: "fac-a", label: "BCH A", available: 600_000, interestRate: 0.38 },
      { id: "fac-b", label: "BCH B", available: 600_000, interestRate: 0.46 },
    ];

    const samples91: number[] = [];
    for (let iter = 0; iter < 25; iter += 1) {
      const t0 = performance.now();
      const res = optimize({
        objective: "max_liquidity_buffer",
        anchorDate: "2026-12-01",
        horizonDays: 91,
        openingCash: 250_000,
        minCashFloor: 75_000,
        inflows: inflows91,
        payments: payments91,
        facilities,
      });
      samples91.push(performance.now() - t0);
      expect(res.hardLockedCount + res.deferrableCount).toBe(150);
    }
    samples91.sort((a, b) => a - b);
    const p50_91 = percentile(samples91, 50);
    const p95_91 = percentile(samples91, 95);

    const inflows365 = Array.from({ length: 52 }, (_, w) => ({
      date: oraAddDaysISO("2026-12-01", (w + 1) * 7 - 1),
      amount: 160_000,
    }));
    const payments365 = buildSyntheticWorkload(365, 600);
    const samples365: number[] = [];
    for (let iter = 0; iter < 12; iter += 1) {
      const t0 = performance.now();
      const res = optimize({
        objective: "min_financing_cost",
        anchorDate: "2026-12-01",
        horizonDays: 365,
        openingCash: 400_000,
        minCashFloor: 100_000,
        inflows: inflows365,
        payments: payments365,
        facilities,
      });
      samples365.push(performance.now() - t0);
      expect(res.hardLockedCount + res.deferrableCount).toBe(600);
    }
    samples365.sort((a, b) => a - b);
    const p50_365 = percentile(samples365, 50);
    const p95_365 = percentile(samples365, 95);

    console.info(
      `[F5.5 BENCHMARK] ${JSON.stringify({
        horizon91_items150: { samples: 25, p50Ms: p50_91, p95Ms: p95_91 },
        horizon365_items600: { samples: 12, p50Ms: p50_365, p95Ms: p95_365 },
        maxCandidatesGuard: MAX_OPTIMIZATION_CANDIDATES,
      })}`,
    );

    expect(p95_91).toBeLessThan(150);
    expect(p95_365).toBeLessThan(800);
    expect(MAX_OPTIMIZATION_CANDIDATES).toBe(2000);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 4) GEÇİCİ İZOLE POSTGRESQL 16.14 UÇTAN UCA ENTEGRASYON SÜİTİ (`mas_radar_f55_verify`)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const EXTERNAL_DISPOSABLE_URL = resolveExternalIsolatedDisposableUrl();
const PG16_TOOLS = resolveLocalPg16Tools();
const describePg = EXTERNAL_DISPOSABLE_URL || PG16_TOOLS ? describe : describe.skip;

describePg(
  "F5.5 & Faz F5 Kapısı · İzole PostgreSQL 16 (`mas_radar_f55_verify`): Optimizasyon Yönetişimi ve Tek Çalışma Kitabı Uçtan Uca Faz F5 Kapısı Kanıtı",
  () => {
    const DISPOSABLE_DB_NAME = "mas_radar_f55_verify";
    let ephemeralClusterDir: string | null = null;
    let ephemeralStarted = false;
    let ephemeralPort = 0;
    let ownerPool: Pool;
    const usersByRole = {} as Record<AppRole, SessionUser & { id: string }>;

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
         union all select 'invoices', count(*)::int, (coalesce(sum(gross_amount), 0)::numeric(18,2)::text || ':' || coalesce(max(to_char(due_date,'YYYY-MM-DD')), '-')) from public.invoices
         union all select 'payments', count(*)::int, coalesce(sum(default_amount), 0)::numeric(18,2)::text from public.payments
         union all select 'payment_instances', count(*)::int, (coalesce(sum(amount), 0)::numeric(18,2)::text || ':' || coalesce(max(to_char(due_date,'YYYY-MM-DD')), '-')) from public.payment_instances
         union all select 'payment_runs', count(*)::int, coalesce(sum(total_amount), 0)::numeric(18,2)::text from public.payment_runs
         union all select 'bank_transactions', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.bank_transactions
         union all select 'cash_accounts', count(*)::int, (count(*) filter (where opening_balance is null)::text || ':' || coalesce(sum(opening_balance), 0)::numeric(18,2)::text) from public.cash_accounts
         union all select 'checks', count(*)::int, coalesce(sum(signed_amount), 0)::numeric(18,2)::text from public.checks
         union all select 'loans', count(*)::int, coalesce(sum(principal), 0)::numeric(18,2)::text from public.loans
         union all select 'loan_installments', count(*)::int, coalesce(sum(amount), 0)::numeric(18,2)::text from public.loan_installments
         union all select 'payroll_tax_accruals', count(*)::int, coalesce(sum(accrued_amount), 0)::numeric(18,2)::text from public.payroll_tax_accruals
         order by tbl`,
      );
      return { raw: JSON.stringify(res.rows), rows: res.rows };
    }

    async function wipeAllDomainTables(): Promise<void> {
      const client = await ownerPool.connect();
      try {
        await client.query("begin");
        for (const tbl of [
          "fx_rate_snapshots",
          "management_journal_lines",
          "management_journal_entries",
          "invoices",
          "payment_instances",
          "payments",
          "cashflow_lines",
          "cashflow_months",
          "accounting_periods",
          "approval_steps",
          "iban_change_events",
          "check_events",
          "source_cells",
        ]) {
          await client.query(`alter table public.${tbl} disable trigger user`);
        }

        await client.query("delete from public.optimization_recommendations");
        await client.query("delete from public.optimization_runs");
        await client.query("delete from public.payment_run_items");
        await client.query("delete from public.payment_runs");
        await client.query("delete from public.approval_steps");
        await client.query("delete from public.approvals");
        await client.query("delete from public.scenario_comparisons");
        await client.query("delete from public.scenario_run_weeks");
        await client.query("delete from public.scenario_run_lines");
        await client.query("delete from public.scenario_assumptions");
        await client.query("delete from public.scenario_runs");
        await client.query("delete from public.scenarios");
        await client.query("delete from public.external_assumptions");
        await client.query("delete from public.finance_cost_allocations");
        await client.query("delete from public.part_profitability_runs");
        await client.query("delete from public.machine_minute_allocations");
        await client.query("delete from public.machine_roi_snapshots");
        await client.query("delete from public.machine_assets");
        await client.query("delete from public.production_parts");
        await client.query("delete from public.cost_breakdown_lines");
        await client.query("delete from public.cost_model_items");
        await client.query("delete from public.cost_models");
        await client.query("delete from public.capacity_models");
        await client.query("delete from public.payroll_tax_accruals");
        await client.query("delete from public.treasury_policies");
        await client.query("delete from public.covenant_records");
        await client.query("delete from public.collateral_records");
        await client.query("delete from public.facility_movements");
        await client.query("delete from public.credit_facilities");
        await client.query("delete from public.loan_installments");
        await client.query("delete from public.loans");
        await client.query("delete from public.invoice_allocations");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("delete from public.check_events");
        await client.query("delete from public.checks");
        await client.query("delete from public.payment_instances");
        await client.query("delete from public.payments");
        await client.query("delete from public.cashflow_lines");
        await client.query("delete from public.cashflow_months");
        await client.query("delete from public.accounting_periods");
        await client.query("delete from public.bank_transaction_match_candidates");
        await client.query("delete from public.bank_transactions");
        await client.query("delete from public.bank_accounts");
        await client.query("delete from public.cash_accounts");
        await client.query("delete from public.fx_positions");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("delete from public.budget_lines");
        await client.query("delete from public.budgets");
        await client.query("delete from public.orders");
        await client.query("delete from public.products");
        await client.query("delete from public.projects");
        await client.query("delete from public.iban_change_events");
        await client.query("delete from public.ibans");
        await client.query("delete from public.counterparty_profiles");
        await client.query("delete from public.parties");
        await client.query("delete from public.mapping_reviews");
        await client.query("delete from public.import_external_keys");
        await client.query("delete from public.source_cells");
        await client.query("delete from public.import_rows");
        await client.query("delete from public.source_sheets");
        await client.query("delete from public.source_workbooks");
        await client.query("delete from public.management_journal_lines");
        await client.query("delete from public.management_journal_entries");

        for (const tbl of [
          "fx_rate_snapshots",
          "management_journal_lines",
          "management_journal_entries",
          "invoices",
          "payment_instances",
          "payments",
          "cashflow_lines",
          "cashflow_months",
          "accounting_periods",
          "approval_steps",
          "iban_change_events",
          "check_events",
          "source_cells",
        ]) {
          await client.query(`alter table public.${tbl} enable trigger user`);
        }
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
        ephemeralClusterDir = mkdtempSync(path.join(os.tmpdir(), "mas-pg16-f55-verify-"));
        const dataDir = path.join(ephemeralClusterDir, "pgdata");
        const logFile = path.join(ephemeralClusterDir, "postgres.log");
        ephemeralPort = await allocateFreeHighPort(55450);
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
                       values ($1, $2, $3, 'f55-ephemeral-verify')
                       on conflict (version) do nothing`,
                      [prev.version, prev.name, checksumContent(prev.content)],
                    );
                  }
                }
                await migClient.query(
                  `insert into public.schema_migrations (version, name, checksum, applied_by)
                   values ($1, $2, $3, 'f55-ephemeral-verify')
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

      for (const role of APP_ROLES) {
        const uRes = await ownerPool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-HASH', $2, $3, true, false)
           on conflict (username) do update set role = excluded.role, is_active = true, must_change_password = false
           returning id::text as id`,
          [`f55_${role}`, `F5.5 ${role}`, role],
        );
        usersByRole[role] = {
          id: uRes.rows[0]!.id,
          username: `f55_${role}`,
          displayName: `F5.5 ${role}`,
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

    it(
      "1) FND-08 Pre-DB UUID Kalkanı, DB Hata Görünürlüğü (0 sessiz yutma), 5-Rol UI/Action RBAC ve PG16 RLS (SQLSTATE 42501)",
      async () => {
        await wipeAllDomainTables();

        // A) Geçersiz `runId` engine fonksiyonlarında 0 SQL sorgusuyla reddedilir
        const spy = createCountingSpyPool(ownerPool);
        await expect(loadRecommendations(spy.pool, "not-a-uuid")).rejects.toThrow();
        await expect(
          requestOptimizationApproval(spy.pool, "not-a-uuid", usersByRole.finance_operator.id),
        ).rejects.toThrow();
        await expect(
          executeOptimizationPlan(spy.pool, { runId: "../evil" }, usersByRole.finance_manager.id),
        ).rejects.toThrow();
        expect(spy.getQueryCount()).toBe(0);

        // B) Geçersiz `runId` Server Action çağrılarında getPool() sorgusu yapmadan redirect eder
        activeTestAppPool = spy.pool;
        mockedSessionUser = usersByRole.finance_manager;
        const badApproveRedirect = await captureRedirect(() =>
          requestOptimizationApprovalAction(makeFormData({ runId: "not-a-uuid" })),
        );
        expect(badApproveRedirect).toBe("/scenarios/optimization?invalidRunId=1");
        const badExecRedirect = await captureRedirect(() =>
          executeOptimizationPlanAction(makeFormData({ runId: "12345" })),
        );
        expect(badExecRedirect).toBe("/scenarios/optimization?invalidRunId=1");
        expect(spy.getQueryCount()).toBe(0);

        // C) `/scenarios/optimization?runId=not-a-uuid` SSR: `optimization_recommendation_detail` sorgusu 0 kez çalışır ve uyarı bandı basılır
        const pageBadUuid = await OptimizationPage({
          searchParams: Promise.resolve({ runId: "not-a-uuid" }),
        });
        const htmlBadUuid = renderToStaticMarkup(createElement(() => pageBadUuid));
        expect(spy.getRecommendationQueryCount()).toBe(0);
        expect(htmlBadUuid).toContain('data-testid="optimization-invalid-uuid-banner"');
        expect(htmlBadUuid).toContain('data-testid="optimization-proposal-vs-approved-banner"');

        // D) Veritabanı hatası sessizce `.catch(() => [])` ile yutulmaz; `optimization-db-error-banner` gösterilir
        const failingPool = {
          query: async () => {
            throw new Error("SIMULATED_PG_CONNECTION_FAILURE");
          },
          connect: async () => {
            throw new Error("SIMULATED_PG_CONNECTION_FAILURE");
          },
        } as unknown as Pool;
        activeTestAppPool = failingPool;
        const pageDbErr = await OptimizationPage({
          searchParams: Promise.resolve({}),
        });
        const htmlDbErr = renderToStaticMarkup(createElement(() => pageDbErr));
        expect(htmlDbErr).toContain('data-testid="optimization-db-error-banner"');
        expect(htmlDbErr).toContain("SIMULATED_PG_CONNECTION_FAILURE");
        activeTestAppPool = ownerPool;

        // E) 5-Rol Server Action RBAC kapısı (0 SQL ile FORBIDDEN) & SSR form görünürlüğü
        const zeroSqlSpy = createCountingSpyPool(ownerPool);
        activeTestAppPool = zeroSqlSpy.pool;

        for (const lowRole of ["viewer", "finance_approver"] as const) {
          mockedSessionUser = usersByRole[lowRole];
          await expect(
            runLiquidityOptimizationAction(makeFormData({ name: "Yetkisiz Çözücü" })),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });
          await expect(
            requestOptimizationApprovalAction(
              makeFormData({ runId: "95c38c9e-0c10-4bb7-b2b7-5f01cd603335" }),
            ),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });
          await expect(
            executeOptimizationPlanAction(
              makeFormData({ runId: "95c38c9e-0c10-4bb7-b2b7-5f01cd603335" }),
            ),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });
          await expect(
            runOptimizationCandidateAction(makeFormData({ candidateKey: "any" })),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });
        }
        expect(zeroSqlSpy.getQueryCount()).toBe(0);

        activeTestAppPool = ownerPool;
        for (const lowRole of ["viewer", "finance_approver"] as const) {
          mockedSessionUser = usersByRole[lowRole];
          const roNode = await OptimizationPage({ searchParams: Promise.resolve({}) });
          const roHtml = renderToStaticMarkup(createElement(() => roNode));
          expect(roHtml).toContain('data-testid="optimization-readonly-role-notice"');
          expect(roHtml).not.toContain("Çözücüyü Çalıştır");
          expect(roHtml).not.toContain("Çalıştır ve kaydet");
        }

        for (const writeRole of ["finance_operator", "finance_manager", "admin"] as const) {
          mockedSessionUser = usersByRole[writeRole];
          const wrNode = await OptimizationPage({ searchParams: Promise.resolve({}) });
          const wrHtml = renderToStaticMarkup(createElement(() => wrNode));
          expect(wrHtml).toContain("Çözücüyü Çalıştır");
          expect(wrHtml).not.toContain('data-testid="optimization-readonly-role-notice"');
        }

        // F) Gerçek PG16 RLS katmanı (`SQLSTATE 42501`)
        for (const blockedRole of ["viewer", "finance_approver"] as const) {
          await withRoleScopedPool(
            ownerPool,
            { role: blockedRole, userId: usersByRole[blockedRole].id },
            async (scopedPool) => {
              await expect(
                scopedPool.query(
                  `insert into public.optimization_runs (name, objective, anchor_date, horizon_days)
                   values ('RLS Probe', 'max_liquidity_buffer', '2026-12-01', 30)`,
                ),
              ).rejects.toMatchObject({ code: "42501" });
            },
          );
        }

        // `finance_operator` INSERT yapabilir ama `DELETE FROM optimization_runs` satırı silemez (RLS rowCount === 0 veya 42501)
        let createdOpRunId = "";
        await withRoleScopedPool(
          ownerPool,
          { role: "finance_operator", userId: usersByRole.finance_operator.id },
          async (scopedPool) => {
            const ins = await scopedPool.query<{ id: string }>(
              `insert into public.optimization_runs (name, objective, anchor_date, horizon_days)
               values ('Op Run', 'max_liquidity_buffer', '2026-12-01', 30) returning id::text`,
            );
            createdOpRunId = ins.rows[0]!.id;
            let delRowCount = 0;
            try {
              const delRes = await scopedPool.query(
                `delete from public.optimization_runs where id = $1::uuid`,
                [createdOpRunId],
              );
              delRowCount = delRes.rowCount ?? 0;
            } catch (delErr) {
              expect((delErr as { code?: string }).code).toBe("42501");
            }
            expect(delRowCount).toBe(0);
          },
        );
        const stillExists = await ownerPool.query<{ cnt: number }>(
          `select count(*)::int as cnt from public.optimization_runs where id = $1::uuid`,
          [createdOpRunId],
        );
        expect(stillExists.rows[0]!.cnt).toBe(1);

        // G) Veri hacmi sınırı muhafızı (`MAX_OPTIMIZATION_CANDIDATES = 2000`): > 2000 aday olduğunda VALIDATION hatası fırlatır
        const oversizedRows = Array.from({ length: MAX_OPTIMIZATION_CANDIDATES + 1 }, (_, idx) => ({
          id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
          label: `Kalem ${idx + 1}`,
          due_date: "2026-12-05",
          amount: "100.00",
          hard_deadline: false,
          flexibility_class: "flexible",
          subject_table: "payment_instances",
        }));
        const oversizedMockPool = {
          query: async (sql: string) => {
            if (sql.includes("from public.treasury_position_summary")) {
              return {
                rowCount: 1,
                rows: [{ account_count: 1, available_now: "100000.00", unknown_opening_count: 0 }],
              };
            }
            if (sql.includes("select id, label, due_date, amount, hard_deadline")) {
              return { rowCount: oversizedRows.length, rows: oversizedRows };
            }
            return { rowCount: 0, rows: [] };
          },
          connect: async () => {
            throw new Error("Volume guard must fail BEFORE opening write transaction");
          },
        } as unknown as Pool;
        await expect(
          runOptimization(
            oversizedMockPool,
            {
              name: "Aşırı Hacim Testi",
              objective: "max_liquidity_buffer",
              anchorDate: "2026-12-01",
              horizonDays: 91,
              currency: "TRY",
            },
            usersByRole.finance_operator.id,
          ),
        ).rejects.toMatchObject({ code: "VALIDATION" });
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      "2) Eksik Veri (`FIN-03`, `G02`, `DEC-F04-02` / `G06`), Elle Çözülebilir 3-Amaç Oracle Paritesi, Sert Yasal Vadeler, Çözümsüzlük (`infeasible`), Sıfır Canlı Mutasyon ve 4-Göz + Dönem Kilidi Korumalı İcra",
      async () => {
        await wipeAllDomainTables();
        const anchor = "2026-12-01";

        // 1) Tedarikçi & müşteri cari + onaylı IBAN kurulumu (`payment_runs` taslak üretimi için)
        const vendorParty = await createCounterparty(
          ownerPool,
          {
            name: "TEDARİKÇİ SAC METAL A.Ş.",
            kind: "supplier",
            taxNumber: "8110099112",
          },
          usersByRole.finance_manager.id,
        );
        const vendorIbanStr = computeSyntheticTurkishIban("00064", "0000000000099101");
        const addedIban = await addIban(
          ownerPool,
          {
            partyId: vendorParty.partyId,
            iban: vendorIbanStr,
            currency: "TRY",
            isPrimary: true,
          },
          usersByRole.finance_operator.id,
        );
        // 4-göz IBAN onayı (`finance_approver` != `finance_operator`)
        if (addedIban.approvalId) {
          await decideApproval(
            ownerPool,
            {
              approvalId: addedIban.approvalId,
              decision: "approved",
              note: "Tedarikçi IBAN doğrulandı",
            },
            usersByRole.finance_approver.id,
          );
        }
        await ownerPool.query(
          `update public.ibans
              set approval_status = 'approved', verified_at = now(), is_active = true
            where id = $1::uuid`,
          [addedIban.ibanId],
        );

        const customerParty = await createCounterparty(
          ownerPool,
          {
            name: "MÜŞTERİ OTOMOTİV A.Ş.",
            kind: "customer",
            taxNumber: "9220088224",
          },
          usersByRole.finance_manager.id,
        );

        // 2) Kasa/Banka hesapları: Başta `FIN-03` açılışı NULL olan ikincil hesap ekle!
        const mainCashRes = await ownerPool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active)
           values ('Ana Vakıfbank TL', 'bank_account', 'TRY', 120000, '2026-11-01', true)
           returning id::text as id`,
        );
        const mainCashId = mainCashRes.rows[0]!.id;
        await ownerPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, account_number, available_balance, overdraft_limit)
           values ($1::uuid, 'Vakıfbank', 'TL-MAIN-01', 120000, 0)`,
          [mainCashId],
        );

        const nullOpenCashRes = await ownerPool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active)
           values ('Garanti TL İkincil (FIN-03 Boş)', 'bank_account', 'TRY', null, true)
           returning id::text as id`,
        );
        const nullOpenCashId = nullOpenCashRes.rows[0]!.id;
        await ownerPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, account_number)
           values ($1::uuid, 'Garanti BBVA', 'TL-NULL-02')`,
          [nullOpenCashId],
        );

        // USD kasa (ayrı döviz kovası için doğrulanmış 2.000 USD açılış)
        const usdCashRes = await ownerPool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, opening_balance_date, is_active)
           values ('Denizbank İhracat USD', 'bank_account', 'USD', 2000, '2026-11-01', true)
           returning id::text as id`,
        );
        await ownerPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, account_number, available_balance)
           values ($1::uuid, 'Denizbank', 'USD-01', 2000)`,
          [usdCashRes.rows[0]!.id],
        );

        // Hazine asgari kasa tabanı politikası: TRY = 50.000 TRY, USD = 1.000 USD
        await ownerPool.query(
          `insert into public.treasury_policies (code, description, policy_kind, currency, threshold_amount, is_active)
           values ('min_cash_try_f55', 'Asgari TRY kasa tabanı', 'min_cash', 'TRY', 50000, true),
                  ('min_cash_usd_f55', 'Asgari USD kasa tabanı', 'min_cash', 'USD', 1000, true)`,
        );

        // Rotatif kredi limitleri (TRY: ucuz %38 80.000 + pahalı %52 100.000)
        const facCheapRes = await ownerPool.query<{ id: string }>(
          `insert into public.credit_facilities
             (name, facility_type, currency, limit_amount, interest_rate, status)
           values ('BCH Limiti A (Ucuz)', 'revolving', 'TRY', 80000, 0.38, 'active')
           returning id::text as id`,
        );
        const facExpRes = await ownerPool.query<{ id: string }>(
          `insert into public.credit_facilities
             (name, facility_type, currency, limit_amount, interest_rate, status)
           values ('BCH Limiti B (Pahalı)', 'revolving', 'TRY', 100000, 0.52, 'active')
           returning id::text as id`,
        );

        // 3) Sert vadeli yasal / sözleşmesel yükümlülükler (2026-12-04 = D+3):
        //    - payroll_tax_accruals: SGK_4A = 40.000 TRY
        //    - payments (Vergi/KDV, critical): 35.000 TRY
        //    - checks (outflow): 25.000 TRY
        //    - loan_installments: 20.000 TRY
        //    Toplam sert vade = 120.000 TRY!
        await ownerPool.query(
          `insert into public.payroll_tax_accruals
             (period_month, obligation_kind, due_date, accrued_amount, paid_amount, currency, is_paid)
           values ('2026-11-01', 'SGK_4A', '2026-12-04', 40000, 0, 'TRY', false)`,
        );

        const taxPayRes = await ownerPool.query<{ id: string }>(
          `insert into public.payments
             (name, recurrence_type, due_day, default_amount, currency, priority, flexibility_class, direction, status)
           values ('KDV Beyanname Tahakkuku', 'one_off', 4, 35000, 'TRY', 'normal', 'critical', 'outflow', 'active')
           returning id::text as id`,
        );
        const taxPiRes = await ownerPool.query<{ id: string }>(
          `insert into public.payment_instances
             (payment_id, instance_month, due_date, amount, currency, status, direction)
           values ($1::uuid, '2026-12-01', '2026-12-04', 35000, 'TRY', 'unpaid', 'outflow')
           returning id::text as id`,
          [taxPayRes.rows[0]!.id],
        );

        const hardCheckRes = await ownerPool.query<{ id: string }>(
          `insert into public.checks
             (serial_no, direction, maturity_date, amount, signed_amount, currency, status, counterparty_label)
           values ('CHK-F55-HARD-01', 'outflow', '2026-12-04', 25000, -25000, 'TRY', 'planned', 'Çelik Boru A.Ş.')
           returning id::text as id`,
        );

        const tryLoanRes = await ownerPool.query<{ id: string }>(
          `insert into public.loans
             (name, principal, currency, term_months, first_payment_date, installment_amount, status)
           values ('Makine Kredisi TL', 240000, 'TRY', 12, '2026-12-04', 20000, 'active')
           returning id::text as id`,
        );
        const hardLoanInstRes = await ownerPool.query<{ id: string }>(
          `insert into public.loan_installments
             (loan_id, installment_no, due_date, amount, principal_component, interest_component, status)
           values ($1::uuid, 1, '2026-12-04', 20000, 16000, 4000, 'planned')
           returning id::text as id`,
          [tryLoanRes.rows[0]!.id],
        );

        // 4) Esnek (ertelenebilir) tedarikçi yükümlülükleri (2026-12-04):
        //    - payment_instances (Sac Hammadde): 60.000 TRY
        //    - purchase invoice (#INV-F55-SOFT): 30.000 TRY
        const softPayRes = await ownerPool.query<{ id: string }>(
          `insert into public.payments
             (name, provider_party_id, recurrence_type, due_day, default_amount, currency, priority, flexibility_class, direction, status)
           values ('Tedarikçi Sac Ödemesi', $1::uuid, 'one_off', 4, 60000, 'TRY', 'normal', 'flexible', 'outflow', 'active')
           returning id::text as id`,
          [vendorParty.partyId],
        );
        const softPiRes = await ownerPool.query<{ id: string }>(
          `insert into public.payment_instances
             (payment_id, instance_month, due_date, amount, currency, status, direction)
           values ($1::uuid, '2026-12-01', '2026-12-04', 60000, 'TRY', 'unpaid', 'outflow')
           returning id::text as id`,
          [softPayRes.rows[0]!.id],
        );

        const softInvRes = await ownerPool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
           values ('purchase', 'INV-F55-SOFT-30K', $1::uuid, '2026-11-25', '2026-12-04', 'TRY', 25000, 5000, 30000, 'open')
           returning id::text as id`,
          [vendorParty.partyId],
        );

        // 5) G02 Tutarı NULL (eksik) ödeme kalemi + G06 Kursuz USD ve EUR yükümlülükler:
        const g02NullPayRes = await ownerPool.query<{ id: string }>(
          `insert into public.payments
             (name, recurrence_type, due_day, default_amount, currency, priority, direction, status)
           values ('G02 Elektrik Değişken Fatura (NULL)', 'monthly', 8, null, 'TRY', 'normal', 'outflow', 'active')
           returning id::text as id`,
        );
        await ownerPool.query(
          `insert into public.payment_instances
             (payment_id, instance_month, due_date, amount, amount_status, currency, status, direction)
           values ($1::uuid, '2026-12-01', '2026-12-08', null, 'missing', 'TRY', 'unpaid', 'outflow')`,
          [g02NullPayRes.rows[0]!.id],
        );

        // USD esnek tedarikçi ödemesi (1.500 USD @ 2026-12-05) + 2.500 USD müşteri tahsilatı (@ 2026-12-12) + EUR kredi taksiti (800 EUR)
        const usdPayRes = await ownerPool.query<{ id: string }>(
          `insert into public.payments
             (name, recurrence_type, due_day, default_amount, currency, priority, flexibility_class, direction, status)
           values ('İthal Kesici Takım Ödemesi USD', 'one_off', 5, 1500, 'USD', 'normal', 'flexible', 'outflow', 'active')
           returning id::text as id`,
        );
        await ownerPool.query(
          `insert into public.payment_instances
             (payment_id, instance_month, due_date, amount, currency, status, direction)
           values ($1::uuid, '2026-12-01', '2026-12-05', 1500, 'USD', 'unpaid', 'outflow')`,
          [usdPayRes.rows[0]!.id],
        );
        await ownerPool.query(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
           values ('sales', 'EXP-USD-2500', $1::uuid, '2026-11-28', '2026-12-12', 'USD', 2500, 0, 2500, 'open')`,
          [customerParty.partyId],
        );
        const eurLoanRes = await ownerPool.query<{ id: string }>(
          `insert into public.loans
             (name, principal, currency, term_months, first_payment_date, installment_amount, status)
           values ('Exim EUR Kredisi', 4800, 'EUR', 6, '2026-12-15', 800, 'active')
           returning id::text as id`,
        );
        await ownerPool.query(
          `insert into public.loan_installments
             (loan_id, installment_no, due_date, amount, principal_component, interest_component, status)
           values ($1::uuid, 1, '2026-12-15', 800, 750, 50, 'planned')`,
          [eurLoanRes.rows[0]!.id],
        );

        // 6) Sözleşmeli TRY tahsilat girişi (2026-12-11 = +180.000 TRY satış faturası)
        await ownerPool.query(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status)
           values ('sales', 'SLS-F55-180K', $1::uuid, '2026-11-28', '2026-12-11', 'TRY', 150000, 30000, 180000, 'open')`,
          [customerParty.partyId],
        );

        // ── ADIM A: `FIN-03` boş açılış + `G02` NULL tutar + `G06` kursuz USD/EUR tanısı ──
        const haltedRun = await runOptimization(
          ownerPool,
          {
            name: "FIN-03 Korumalı Koşu",
            objective: "max_liquidity_buffer",
            anchorDate: anchor,
            horizonDays: 30,
            currency: "TRY",
          },
          usersByRole.finance_operator.id,
        );
        expect(haltedRun.digest).toBe("halted:unknown_opening_balance");
        expect(haltedRun.result.status).toBe("halted_missing_data");
        expect(haltedRun.result.recommendations).toEqual([]);
        expect(haltedRun.dataQuality.unknownOpeningAccountCount).toBe(1);
        expect(haltedRun.dataQuality.openingCash).toBeNull();
        expect(haltedRun.dataQuality.missingAmountCount).toBe(1);
        expect(haltedRun.dataQuality.excludedForeignCurrencies.map((c) => c.currency)).toEqual([
          "EUR",
          "USD",
        ]);
        expect(haltedRun.dataQuality.missingFxCurrencies).toEqual(["EUR", "USD"]);

        // SSR üzerinde `FIN-03`, `G02` ve `DEC-F04-02 / G06` uyarılarının göründüğünü kanıtla
        mockedSessionUser = usersByRole.finance_operator;
        const haltedPage = await OptimizationPage({
          searchParams: Promise.resolve({ runId: haltedRun.runId }),
        });
        const haltedHtml = renderToStaticMarkup(createElement(() => haltedPage));
        expect(haltedHtml).toContain('data-testid="optimization-data-quality-banner"');
        expect(haltedHtml).toContain("FIN-03");
        expect(haltedHtml).toContain("G02");
        expect(haltedHtml).toContain("DEC-F04-02");

        // ── ADIM B: `FIN-03` ikincil banka açılışını doğrula (`0,00 TRY` gerçek sıfır) ve 16 tablo parmak izini al ──
        await ownerPool.query(
          `update public.cash_accounts
              set opening_balance = 0, opening_balance_date = '2026-11-01'
            where id = $1::uuid`,
          [nullOpenCashId],
        );
        await ownerPool.query(
          `update public.bank_accounts set available_balance = 0 where cash_account_id = $1::uuid`,
          [nullOpenCashId],
        );

        const fpBeforeSolver = await fullFinancialTablesFingerprint();

        // Bağımsız `BigInt` oracle beklenen girdi kümesi (yalnız TRY kovası — USD 1.500 ve EUR 800 ASLA 1:1 karışmaz!)
        const ptaRow = await ownerPool.query<{ id: string }>(
          "select id::text as id from public.payroll_tax_accruals limit 1",
        );
        const oraInputsBase = {
          anchorDate: anchor,
          horizonDays: 30,
          openingCash: 120_000,
          minCashFloor: 50_000,
          inflows: [{ date: "2026-12-11", amount: 180_000 }],
          payments: [
            {
              id: ptaRow.rows[0]!.id,
              label: "SGK 4A",
              dueDate: "2026-12-04",
              amount: 40_000,
              hard: true,
              subjectTable: null,
            },
            {
              id: taxPiRes.rows[0]!.id,
              label: "KDV",
              dueDate: "2026-12-04",
              amount: 35_000,
              hard: true,
              subjectTable: "payment_instances",
            },
            {
              id: hardCheckRes.rows[0]!.id,
              label: "Çek",
              dueDate: "2026-12-04",
              amount: 25_000,
              hard: true,
              subjectTable: "checks",
            },
            {
              id: hardLoanInstRes.rows[0]!.id,
              label: "Kredi Taksiti",
              dueDate: "2026-12-04",
              amount: 20_000,
              hard: true,
              subjectTable: "loan_installments",
            },
            {
              id: softPiRes.rows[0]!.id,
              label: "Sac Ödemesi",
              dueDate: "2026-12-04",
              amount: 60_000,
              hard: false,
              subjectTable: "payment_instances",
            },
            {
              id: softInvRes.rows[0]!.id,
              label: "Alım Faturası",
              dueDate: "2026-12-04",
              amount: 30_000,
              hard: false,
              subjectTable: "invoices",
            },
          ],
          facilities: [
            { id: facCheapRes.rows[0]!.id, label: "Ucuz", available: 80_000, interestRate: 0.38 },
            { id: facExpRes.rows[0]!.id, label: "Pahalı", available: 100_000, interestRate: 0.52 },
          ],
        };

        // 3 amaç fonksiyonunun tamamını çalıştır ve bağımsız BigInt oracle ile karşılaştır:
        // Açılış 120k, 12-04 çıkış = 120k sert + 90k esnek = 210k -> bakiye -90k, taban 50k -> açık = 140k!
        // Esnek 60k + 30k = 90k -> 2026-12-11'e ertelenir; kalan 50k sert açık ucuz BCH (%38) limitten çekilir!
        const runMaxBuf = await runOptimization(
          ownerPool,
          {
            name: "F5.5 Max Tampon",
            objective: "max_liquidity_buffer",
            anchorDate: anchor,
            horizonDays: 30,
            currency: "TRY",
          },
          usersByRole.finance_operator.id,
        );
        const runMinFin = await runOptimization(
          ownerPool,
          {
            name: "F5.5 Min Finansman",
            objective: "min_financing_cost",
            anchorDate: anchor,
            horizonDays: 30,
            currency: "TRY",
          },
          usersByRole.finance_operator.id,
        );
        const runMinLate = await runOptimization(
          ownerPool,
          {
            name: "F5.5 Min Gecikme",
            objective: "min_late_payment",
            anchorDate: anchor,
            horizonDays: 30,
            currency: "TRY",
          },
          usersByRole.finance_operator.id,
        );

        for (const [actualRun, obj] of [
          [runMaxBuf, "max_liquidity_buffer"],
          [runMinFin, "min_financing_cost"],
          [runMinLate, "min_late_payment"],
        ] as const) {
          const ora = oraHandSolveOptimization({ ...oraInputsBase, objective: obj });
          expect(actualRun.result.status).toBe("feasible");
          expect(actualRun.result.worstBalanceBefore).toBe(ora.worstBalanceBefore); // -90.000 TRY
          expect(actualRun.result.worstBalanceAfter).toBe(ora.worstBalanceAfter); // 50.000 TRY
          expect(
            actualRun.result.recommendations.map((r) => ({
              kind: r.actionKind,
              subjectId: r.subjectId,
              currentDate: r.currentDate,
              proposedDate: r.proposedDate,
              amount: r.amount,
            })),
          ).toEqual(ora.actions);

          // Sert vadeler (SGK, KDV, çek, kredi taksiti) ASLA defer_payment almaz!
          const hardIds = new Set([
            ptaRow.rows[0]!.id,
            taxPiRes.rows[0]!.id,
            hardCheckRes.rows[0]!.id,
            hardLoanInstRes.rows[0]!.id,
          ]);
          for (const rec of actualRun.result.recommendations) {
            if (rec.actionKind === "defer_payment") {
              expect(hardIds.has(rec.subjectId ?? "")).toBe(false);
            }
          }
        }

        // Ayrıca USD kovası ayrı koşulduğunda: 2.000 USD açılış - 1.500 USD ödeme = 500 USD < 1.000 USD taban
        // -> 1.500 USD ödeme 2026-12-12 (+2.500 USD tahsilat) gününe ertelenir; TRY kalemleri ASLA karışmaz!
        const runUsd = await runOptimization(
          ownerPool,
          {
            name: "F5.5 USD Kovası",
            objective: "max_liquidity_buffer",
            anchorDate: anchor,
            horizonDays: 30,
            currency: "USD",
          },
          usersByRole.finance_operator.id,
        );
        expect(runUsd.result.status).toBe("feasible");
        expect(runUsd.result.worstBalanceBefore).toBe(500);
        expect(runUsd.result.worstBalanceAfter).toBe(2000);
        expect(runUsd.result.recommendations).toHaveLength(1);
        expect(runUsd.result.recommendations[0]?.proposedDate).toBe("2026-12-12");
        expect(runUsd.result.recommendations[0]?.amount).toBe(1500);

        // Çözümsüz (infeasible) koşu: `maxDelayDays: 3` -> 12-04 + 3g = 12-07 < 12-11 tahsilatı!
        // Esnek ödemeler ertelenemez; 80k + 100k = 180k limit çekimiyle -90k + 180k = +90k?
        // Kredi limitlerini geçici olarak 30.000 TRY'ye düşürerek 110.000 TRY kapatılamayan açık oluştur!
        await ownerPool.query(`update public.credit_facilities set limit_amount = 15000`); // 2 × 15k = 30k toplam limit
        const runInfeasible = await runOptimization(
          ownerPool,
          {
            name: "F5.5 Çözümsüz (Yetersiz Limit)",
            objective: "max_liquidity_buffer",
            anchorDate: anchor,
            horizonDays: 30,
            currency: "TRY",
            maxDelayDays: 3,
          },
          usersByRole.finance_operator.id,
        );
        expect(runInfeasible.result.status).toBe("infeasible");
        expect(runInfeasible.result.feasible).toBe(false);
        expect(runInfeasible.result.unclosedShortfall).toBe(110_000); // 140k açık - 30k limit = 110k artık açık!
        expect(
          runInfeasible.result.recommendations.some((r) =>
            r.rationaleCodes.includes("limit_yetersiz"),
          ),
        ).toBe(true);
        // Limitleri eski haline getir ve parmak izini doğrula!
        await ownerPool.query(
          `update public.credit_facilities set limit_amount = 80000 where id = $1::uuid`,
          [facCheapRes.rows[0]!.id],
        );
        await ownerPool.query(
          `update public.credit_facilities set limit_amount = 100000 where id = $1::uuid`,
          [facExpRes.rows[0]!.id],
        );

        // KRİTİK KANIT: 5 ayrı `runOptimization` koşusu sonunda 16 canlı finansal/defter tablosunda 0 MUTASYON!
        const fpAfterSolver = await fullFinancialTablesFingerprint();
        expect(fpAfterSolver.raw).toBe(fpBeforeSolver.raw);

        // SSR üzerinde provenance (`Kaynağa Git →`), kısıt özeti ve çözümsüzlük bandını doğrula
        const pageInfeasible = await OptimizationPage({
          searchParams: Promise.resolve({ runId: runInfeasible.runId }),
        });
        const htmlInfeasible = renderToStaticMarkup(createElement(() => pageInfeasible));
        expect(htmlInfeasible).toContain('data-testid="optimization-infeasible-banner"');
        expect(htmlInfeasible).toContain('data-testid="optimization-constraints-summary"');
        expect(htmlInfeasible).toContain('data-testid="optimization-perf-volume-summary"');

        const recsLoaded = await loadRecommendations(ownerPool, runMaxBuf.runId);
        expect(recsLoaded.some((r) => r.provenance.sourceHref === "/payments/items")).toBe(true);
        expect(recsLoaded.some((r) => r.provenance.sourceHref === "/finance/invoices")).toBe(true);
        expect(recsLoaded.some((r) => r.provenance.sourceHref === "/finance/facilities")).toBe(
          true,
        );

        // ── ADIM C: Öneri vs Onaylı Finansal Kayıt Ayrımı, 4-Göz Maker-Checker ve Dönem Kilidi ──
        // 1) Onaysız plan icra edilemez (`CONFLICT`, 0 mutasyon)
        await expect(
          executeOptimizationPlan(
            ownerPool,
            { runId: runMaxBuf.runId },
            usersByRole.finance_manager.id,
          ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await fullFinancialTablesFingerprint()).raw).toBe(fpBeforeSolver.raw);

        // 2) `finance_operator` onaya gönderir (`pending`)
        mockedSessionUser = usersByRole.finance_operator;
        const submitRedirect = await captureRedirect(() =>
          requestOptimizationApprovalAction(makeFormData({ runId: runMaxBuf.runId })),
        );
        expect(submitRedirect).toBe(`/scenarios/optimization?runId=${runMaxBuf.runId}`);

        const appRowRes = await ownerPool.query<{ id: string }>(
          `select id::text as id from public.approvals
            where subject_table = 'optimization_runs' and subject_id = $1::uuid`,
          [runMaxBuf.runId],
        );
        const approvalId = appRowRes.rows[0]!.id;

        // `pending` iken icra edilemez
        await expect(
          executeOptimizationPlan(
            ownerPool,
            { runId: runMaxBuf.runId },
            usersByRole.finance_manager.id,
          ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        // 3) 4-Göz Maker-Checker: `finance_operator` (maker) kendi talebini onaylayamaz (`FORBIDDEN`)
        await withRoleScopedPool(
          ownerPool,
          { role: "finance_operator", userId: usersByRole.finance_operator.id },
          async (scopedPool) => {
            await expect(
              decideApproval(
                scopedPool,
                { approvalId, decision: "approved", note: "Kendi kendime onay denemesi" },
                usersByRole.finance_operator.id,
              ),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });
          },
        );

        // 4) Bağımsız onaycı (`finance_approver`) onaylar — onay tek başına canlı vadeleri değiştirmez!
        await withRoleScopedPool(
          ownerPool,
          { role: "finance_approver", userId: usersByRole.finance_approver.id },
          async (scopedPool) => {
            await decideApproval(
              scopedPool,
              { approvalId, decision: "approved", note: "4-göz likidite planı onaylandı" },
              usersByRole.finance_approver.id,
            );
          },
        );
        expect((await fullFinancialTablesFingerprint()).raw).toBe(fpBeforeSolver.raw);

        // SSR üzerinde "4-Göz Onaylı · İcraya Hazır (Canlı Kayda Henüz Yazılmadı)" rozeti + icra düğmesi görünür
        mockedSessionUser = usersByRole.finance_manager;
        const pageApproved = await OptimizationPage({
          searchParams: Promise.resolve({ runId: runMaxBuf.runId }),
        });
        const htmlApproved = renderToStaticMarkup(createElement(() => pageApproved));
        expect(htmlApproved).toContain("4-Göz Onaylı · İcraya Hazır");
        expect(htmlApproved).toContain(
          "✓ Onaylı Planı İcra Et (Vade Revizyonu + Ödeme Paketi)",
        );

        // 5) Dönem Kilidi Kalkanı (`2026-12` dönemi kilitlendiğinde onaylı dahi olsa icra reddedilir!)
        // Not: ön-kontrolde `G02` NULL kalemi geçici olarak dolduralım ki `lockCashflowPeriod` kapanışa izin versin
        await ownerPool.query(
          `update public.payment_instances set amount = 1000, amount_status = 'known'
            where payment_id = $1::uuid`,
          [g02NullPayRes.rows[0]!.id],
        );
        const lockedPeriod = await lockCashflowPeriod(
          ownerPool,
          { monthId: "2026-12", notes: "F5.5 dönem kilidi testi", asOfDate: "2026-12-31" },
          { id: usersByRole.finance_manager.id, role: "finance_manager" },
        );
        expect(lockedPeriod.ym).toBe("2026-12");

        await expect(
          executeOptimizationPlan(
            ownerPool,
            { runId: runMaxBuf.runId },
            usersByRole.finance_manager.id,
          ),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          message: PERIOD_LOCKED_USER_MESSAGE,
        });

        // 6) Dönem kilidini gerekçeli olarak aç ve onaylı planı icra et!
        await reopenCashflowPeriod(
          ownerPool,
          {
            monthId: "2026-12",
            reason: "Onaylı F5.5 likidite vade revizyonunun uygulanması için açıldı",
          },
          { id: usersByRole.finance_manager.id, role: "finance_manager" },
        );

        mockedSessionUser = usersByRole.finance_manager;
        const execRedirect = await captureRedirect(() =>
          executeOptimizationPlanAction(makeFormData({ runId: runMaxBuf.runId })),
        );
        expect(execRedirect).toBe(
          `/scenarios/optimization?runId=${runMaxBuf.runId}&executed=1`,
        );

        // Esnek vadeler `2026-12-11` tarihine taşındı, sert vadeler `2026-12-04` tarihinde sabit kaldı ve taslak `payment_runs` üretildi!
        const piDates = await ownerPool.query<{ id: string; due_date: string; due_day: number }>(
          `select id::text as id, to_char(due_date, 'YYYY-MM-DD') as due_date, due_day
             from public.payment_instances
            where id = any($1::uuid[])`,
          [[taxPiRes.rows[0]!.id, softPiRes.rows[0]!.id]],
        );
        const taxPiAfter = piDates.rows.find((r) => r.id === taxPiRes.rows[0]!.id);
        const softPiAfter = piDates.rows.find((r) => r.id === softPiRes.rows[0]!.id);
        expect(taxPiAfter?.due_date).toBe("2026-12-04");
        expect(taxPiAfter?.due_day).toBe(4);
        expect(softPiAfter?.due_date).toBe("2026-12-11");
        expect(softPiAfter?.due_day).toBe(11);

        // VUK / `0044`+`0104` `invoices_content_immutability_guard`: düzenlenmiş (`open`) e-Fatura belgesinin
        // kendi `due_date` kolonu yasal değişmezlik gereği `2026-12-04` olarak korunur; hazine ödeme planlaması
        // taslak `payment_run_items.due_date = '2026-12-11'` olarak üretilir!
        const invDate = await ownerPool.query<{ due_date: string }>(
          `select to_char(due_date, 'YYYY-MM-DD') as due_date from public.invoices where id = $1::uuid`,
          [softInvRes.rows[0]!.id],
        );
        expect(invDate.rows[0]?.due_date).toBe("2026-12-04");

        const prItems = await ownerPool.query<{
          target_type: string;
          target_id: string;
          due_date: string;
          amount: string;
        }>(
          `select target_type, target_id::text, to_char(due_date, 'YYYY-MM-DD') as due_date, amount::text
             from public.payment_run_items
            order by target_type`,
        );
        expect(prItems.rows).toEqual([
          {
            target_type: "invoice",
            target_id: softInvRes.rows[0]!.id,
            due_date: "2026-12-11",
            amount: "30000.00",
          },
          {
            target_type: "payment_instance",
            target_id: softPiRes.rows[0]!.id,
            due_date: "2026-12-11",
            amount: "60000.00",
          },
        ]);

        const prRows = await ownerPool.query<{
          id: string;
          run_code: string;
          status: string;
          total_amount: string;
          item_count: number;
        }>(`select id::text, run_code, status, total_amount::text, item_count from public.payment_runs`);
        expect(prRows.rows).toHaveLength(1);
        expect(prRows.rows[0]?.status).toBe("draft");
        expect(prRows.rows[0]?.run_code).toMatch(/^OPT-/);
        expect(Number(prRows.rows[0]?.total_amount)).toBe(90_000); // 60.000 + 30.000 TRY
        expect(Number(prRows.rows[0]?.item_count)).toBe(2);

        // İkinci kez icra çağrısı idempotent (`alreadyExecuted: true`) — yeni `payment_runs` kopyası açmaz!
        const secondExec = await executeOptimizationPlan(
          ownerPool,
          { runId: runMaxBuf.runId },
          usersByRole.finance_manager.id,
        );
        expect(secondExec.alreadyExecuted).toBe(true);
        const prCountAfter = await ownerPool.query<{ n: number }>(
          `select count(*)::int as n from public.payment_runs`,
        );
        expect(prCountAfter.rows[0]!.n).toBe(1);

        const runsAfterExec = await loadOptimizationRuns(ownerPool, 10);
        const executedRunSummary = runsAfterExec.find((r) => r.runId === runMaxBuf.runId)!;
        expect(executedRunSummary.isExecuted).toBe(true);
        expect(executedRunSummary.executedPaymentRunCode).toBe(prRows.rows[0]!.run_code);
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it(
      "3) FAZ F5 KAPISI: Tek bir Golden V2 çalışma kitabı aynı oturumda Kapasite (F5.1), Maliyet & Kârlılık (F5.2), Makine ROI & Finansman Tahsisi (F5.3) ve Baz/Şok Senaryo + Karar Grafikleri + Optimizasyon (F5.4 & F5.5) motorlarını besler ve bağımsız BigInt oracle ile mutabık kalır",
      async () => {
        await wipeAllDomainTables();
        const cutoff = "2026-11-28";

        // 1) TEK İŞ KİTABI: Golden V2 (`17_sheets_200_cols`) önizleme + commit
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
        const prevClient = await ownerPool.connect();
        let preview: Awaited<ReturnType<typeof previewImport>>;
        try {
          preview = await previewImport(
            prevClient,
            golden.buffer,
            "faz-f5-gate-single-workbook.xlsx",
            usersByRole.finance_manager.id,
            { role: "finance_manager" },
          );
        } finally {
          prevClient.release();
        }
        expect(preview.ok).toBe(true);
        if (!preview.ok) throw new Error(preview.rejection.message);

        const committed = await confirmImport(
          ownerPool,
          golden.buffer,
          "faz-f5-gate-single-workbook.xlsx",
          usersByRole.finance_manager.id,
          preview.report.sha256,
          { role: "finance_manager" },
        );
        expect(committed.ok).toBe(true);
        if (!committed.ok) throw new Error(committed.rejection.detail ?? committed.rejection.message);
        expect(verifyPreviewCommitParity(preview.report, committed.outcome.result).matches).toBe(
          true,
        );
        const workbookId = committed.outcome.workbookId;

        // Resmi TCMB spot kurlarını (`USD=30`, `EUR=33`, `GBP=38`) ve `FIN-03` eksik banka açılışını (`0,00 TRY`) tamamla
        for (const [ccy, rate] of [
          ["USD", 30],
          ["EUR", 33],
          ["GBP", 38],
        ] as const) {
          await recordRate(
            ownerPool,
            {
              baseCurrency: ccy,
              quoteCurrency: "TRY",
              rateDate: cutoff,
              rate,
              source: "tcmb",
            },
            usersByRole.finance_manager.id,
          );
        }

        // İlk anda Golden V2'deki `PR-BNK-TRY-NULL-OPEN` nedeniyle `FIN-03` kilidinin aktif olduğunu doğrula, ardından doğrulanmış açılışı gir
        const dqBeforeOpening = await loadOptimizationDataQuality(ownerPool, {
          anchorDate: cutoff,
          horizonDays: 91,
          currency: "TRY",
        });
        expect(dqBeforeOpening.unknownOpeningAccountCount).toBe(1);
        expect(dqBeforeOpening.openingCash).toBeNull();
        expect(dqBeforeOpening.missingFxCurrencies).toEqual([]);

        await ownerPool.query(
          `update public.cash_accounts
              set opening_balance = 0, opening_balance_date = '2026-11-01'
            where opening_balance is null`,
        );

        // ═════════════════════════════════════════════════════════════════════════
        // AYAĞI 1 (F5.1): KAPASİTE MODELİ & KARAR GRAFİĞİ (`capacityModel`) — G08
        // ═════════════════════════════════════════════════════════════════════════
        const g08Ora = GOLDEN_PR_ORACLE.cases.G08.expectedMetrics;
        const capModels = await loadCapacityModels(ownerPool);
        const normalCap = capModels.find((m) => m.scenarioType === "normal")!;
        const overtimeCap = capModels.find((m) => m.scenarioType === "overtime")!;
        expect(normalCap.monthlyMinutes).toBe(g08Ora.availableMinutes); // 600 dk
        expect(overtimeCap.monthlyMinutes).toBe(840);

        const allocRows = await loadMachineMinuteAllocations(ownerPool);
        const normalAllocRows = allocRows.filter((a) => a.capacity_model_name === normalCap.name);
        expect(normalAllocRows.find((a) => a.operation_type === "torna")?.utilization_rate).toBe(
          0.45,
        );
        expect(normalAllocRows.find((a) => a.operation_type === "freze")?.utilization_rate).toBe(
          0.3,
        );
        expect(normalAllocRows.find((a) => a.operation_type === "total")?.utilization_rate).toBe(
          g08Ora.utilizationRatio, // 0.75 (%75)
        );

        const capChart = capacityModel(normalAllocRows, cutoff);
        expect(
          capChart.series[0]!.points.map((pt) => ({
            op: pt.key.split(":")[1],
            val: pt.value,
          })),
        ).toEqual([
          { op: "torna", val: 0.45 },
          { op: "freze", val: 0.3 },
          { op: "total", val: 0.75 },
        ]);

        // ═════════════════════════════════════════════════════════════════════════
        // AYAĞI 2 (F5.2): MALİYET, BAŞABAŞ (`TL/dk`) & KÂRLILIK KARAR GRAFİĞİ (`profitabilityModel`)
        // ═════════════════════════════════════════════════════════════════════════
        const costModels = await loadCostModels(ownerPool);
        const normalCost = costModels.find((c) => c.scenario === "normal")!;
        const overtimeCost = costModels.find((c) => c.scenario === "overtime")!;
        expect(normalCost.monthlyCost).toBe(9_000);
        expect(normalCost.breakEven).toBe(g08Ora.normalBreakEvenTlPerMin); // 15.0000 TRY/dk
        expect(overtimeCost.monthlyCost).toBe(11_200);
        expect(overtimeCost.breakEven).toBe(g08Ora.overtimeBreakEvenTlPerMin); // 13.3333 TRY/dk
        expect(
          compareScenarios(
            {
              scenario: "normal",
              effMinutes: normalCost.effectiveMinutes,
              monthlyCost: normalCost.monthlyCost,
              breakEvenTLPerMin: normalCost.breakEven,
              efficiency: 1,
            },
            {
              scenario: "overtime",
              effMinutes: overtimeCost.effectiveMinutes,
              monthlyCost: overtimeCost.monthlyCost,
              breakEvenTLPerMin: overtimeCost.breakEven,
              efficiency: 1,
            },
          ).verdict,
        ).toBe(g08Ora.scenarioComparisonVerdict); // "mesaili_iyilestiriyor"

        const partRows = await loadPartProfitability(ownerPool, 50, normalCost.id);
        const actualBridge = await loadActualCostBridge(ownerPool);
        const partDs = buildPartProfitabilityDataset({
          storedRows: partRows,
          bridge: actualBridge,
          costModels,
          activeModelId: normalCost.id,
          basis: "estimated",
        });
        // MAS-FL-100: 30 × 250 = 7.500 gelir, 300 dk × 15 = 4.500 maliyet -> +3.000 TRY marj (%40 = 0.40)
        // MAS-ML-200: 10 × 600 = 6.000 gelir, 150 dk × 15 = 2.250 maliyet -> +3.750 TRY marj (%62,5 = 0.625)
        expect(partDs.totalMarginTry).toBe(6_750);
        const profChart = profitabilityModel(partDs.rows, cutoff);
        expect(profChart.series[0]!.points.find((p) => p.key === "MAS-FL-100")?.value).toBe(0.4);
        expect(profChart.series[0]!.points.find((p) => p.key === "MAS-ML-200")?.value).toBe(0.625);

        // ═════════════════════════════════════════════════════════════════════════
        // AYAĞI 3 (F5.3): MAKİNE ROI (`G09`) & ÇOKLU DÖVİZ FİNANSMAN TAHSİSİ (`DEC-F04-02` #7)
        // ═════════════════════════════════════════════════════════════════════════
        const g09Ora = GOLDEN_PR_ORACLE.cases.G09.expectedFullMachine;
        const machines = await loadMachineRoi(ownerPool, { evaluationYear: 2026 });
        const cnc01 = machines.find((m) => m.machine_code === "CNC-01")!;
        const trn02 = machines.find((m) => m.machine_code === "TRN-02")!;
        expect(cnc01.purchase_cost).toBe(120_000);
        expect(cnc01.operating_net).toBe(g09Ora.annualNetBenefitTry); // 24.000 TRY
        expect(cnc01.simple_roi_pct).toBe(g09Ora.simpleRoiPct); // %20,00
        expect(cnc01.payback_years).toBe(g09Ora.paybackYears); // 5,00 yıl
        expect(trn02.simple_roi_pct).toBeNull(); // BLANK != ZERO
        expect(trn02.review_status).toBe("needs_review");

        const finAllocRes = await mapFinanceCostAllocations(
          ownerPool,
          workbookId,
          usersByRole.finance_manager.id,
          { evaluationYear: 2026 },
        );
        expect(finAllocRes.excluded).toEqual([]);
        const finRows = await loadFinanceCostAllocations(ownerPool, { evaluationYear: 2026 });
        const normalFinTotals = finRows.filter(
          (r) => r.capacity_scenario_type === "normal" && r.operation_type !== "total",
        );
        // TRY kredi (72.000 TRY) + EUR kredi (200 EUR × 33 = 6.600 TRY) = 78.600 TRY toplam finansman tahsisi!
        // Torna (%60 = 270/450): 43.200 + 3.960 = 47.160 TRY; Freze (%40 = 180/450): 28.800 + 2.640 = 31.440 TRY
        const expectedTrySplit = oraHamiltonAllocateKurus(72_000, [
          { key: "torna", weight: 270 },
          { key: "freze", weight: 180 },
        ]);
        const expectedEurSplit = oraHamiltonAllocateKurus(6_600, [
          { key: "torna", weight: 270 },
          { key: "freze", weight: 180 },
        ]);
        const tornaSum = normalFinTotals
          .filter((r) => r.operation_type === "torna")
          .reduce((s, r) => s + (r.allocated_finance_cost ?? 0), 0);
        const frezeSum = normalFinTotals
          .filter((r) => r.operation_type === "freze")
          .reduce((s, r) => s + (r.allocated_finance_cost ?? 0), 0);
        expect(tornaSum).toBe(expectedTrySplit.torna! + expectedEurSplit.torna!); // 47.160 TRY
        expect(frezeSum).toBe(expectedTrySplit.freze! + expectedEurSplit.freze!); // 31.440 TRY
        expect(tornaSum + frezeSum).toBe(78_600);

        // ═════════════════════════════════════════════════════════════════════════
        // AYAĞI 4 (F5.4 & F5.5): BAZ NAKİT EĞİLİMİ, SENARYO KARAR GRAFİKLERİ VE OPTİMİZASYON
        // ═════════════════════════════════════════════════════════════════════════
        const fpBeforeScenariosAndOpt = await fullFinancialTablesFingerprint();

        const baselineMonths = await loadCashMonths(ownerPool);
        expect(baselineMonths.length).toBeGreaterThanOrEqual(1);
        const cashChart = cashTrendModel(baselineMonths, cutoff);
        expect(cashChart.series.find((s) => s.id === "opening")?.points.map((p) => p.value)).toEqual(
          baselineMonths.map((m) => m.opening),
        );
        expect(cashChart.series.find((s) => s.id === "closing")?.points.map((p) => p.value)).toEqual(
          baselineMonths.map((m) => m.closing),
        );

        // Klasik aylık şok senaryosu (`-%20` gelir şoku) -> karar grafiği çizgilerini bağımsız BigInt oracle ile doğrula
        const classicRun = await createAndRun(
          ownerPool,
          {
            name: "Faz F5 Kapısı Klasik Senaryo (-%20 Gelir)",
            scenarioType: "revenue_up_down_percent",
            assumptions: { revenuePct: -0.2, includeDebtService: false },
            useExternalAssumptions: false,
          },
          usersByRole.finance_operator.id,
        );
        const loadedClassic = await loadScenarioRun(ownerPool, classicRun.runId);
        expect(loadedClassic).not.toBeNull();
        const oraClassicLines = oraClassicScenarioMonths(
          baselineMonths,
          { revenuePct: -0.2, includeDebtService: false },
          [],
        );
        expect(
          loadedClassic!.lines.map((l) => ({
            monthStart: l.month_start,
            baseClose: l.base_close,
            scenClose: l.scen_close,
          })),
        ).toEqual(oraClassicLines);

        // 13 Haftalık Birleşik Dinamik Senaryo -> karar grafiği haftalık serisi ve determinizm
        const unifiedRun1 = await runUnifiedDynamicScenario(
          ownerPool,
          {
            name: "Faz F5 Kapısı 13H Birleşik Senaryo",
            fxShockPct: 10,
            collectionDelayDays: 7,
            paymentDelayDays: 0,
            revenueDeltaPct: -10,
            passThroughPct: 50,
            loanInterestShockPct: 5,
            capacityUtilizationDeltaPct: -10,
            autoDrawFacility: true,
            useExternalAssumptions: false,
          },
          usersByRole.finance_operator.id,
        );
        const unifiedRun2 = await runUnifiedDynamicScenario(
          ownerPool,
          {
            name: "Faz F5 Kapısı 13H Birleşik Senaryo (Tekrar)",
            fxShockPct: 10,
            collectionDelayDays: 7,
            paymentDelayDays: 0,
            revenueDeltaPct: -10,
            passThroughPct: 50,
            loanInterestShockPct: 5,
            capacityUtilizationDeltaPct: -10,
            autoDrawFacility: true,
            useExternalAssumptions: false,
          },
          usersByRole.finance_operator.id,
        );
        const uWeeks1 = await loadUnifiedScenarioWeeks(ownerPool, unifiedRun1.runId);
        const uWeeks2 = await loadUnifiedScenarioWeeks(ownerPool, unifiedRun2.runId);
        expect(uWeeks1).toHaveLength(13);
        expect(uWeeks1).toEqual(uWeeks2);

        // Optimizasyon çözücüsü: aynı Golden V2 veri kesiti üzerinde (`137.200 TRY` doğrulanmış kasa açılışı,
        // `150.000 TRY` asgari kasa tabanı tanımlandığında) deterministik likidite çözümü üretir ve 0 canlı mutasyon yapar!
        await ownerPool.query(
          `insert into public.treasury_policies (code, description, policy_kind, currency, threshold_amount, is_active)
           values ('min_cash_gate_try', 'Faz F5 Kapısı TRY asgari kasa tabanı', 'min_cash', 'TRY', 150000, true)`,
        );
        const fpWithPolicy = await fullFinancialTablesFingerprint();
        // Senaryo koşuları (klasik + 13H) da canlı finansal tablolara 0 satır yazmış olmalı (treasury_policies parmak izinde yok).
        expect(fpWithPolicy.raw).toBe(fpBeforeScenariosAndOpt.raw);

        // Çözücünün DB'den okuduğu ham satırları yakala → bağımsız BigInt oracle'a aynı girdiyi besle.
        const captured = {
          candidates: [] as Array<Record<string, unknown>>,
          payroll: [] as Array<Record<string, unknown>>,
          inflows: [] as Array<Record<string, unknown>>,
          facilities: [] as Array<Record<string, unknown>>,
          position: [] as Array<Record<string, unknown>>,
        };
        const capturePool = {
          query: async (...args: Parameters<Pool["query"]>) => {
            const res = (await (ownerPool.query as (...a: unknown[]) => Promise<unknown>)(...args)) as {
              rows: Array<Record<string, unknown>>;
            };
            const sql = typeof args[0] === "string" ? args[0] : "";
            if (sql.includes("select id, label, due_date, amount, hard_deadline")) captured.candidates = res.rows;
            else if (sql.includes("from public.payroll_tax_accruals pta") && sql.includes("rem_amount")) captured.payroll = res.rows;
            else if (sql.includes("from public.liquidity_forecast_daily")) captured.inflows = res.rows;
            else if (sql.includes("from public.credit_facility_utilization") && sql.includes("available_amount > 0")) captured.facilities = res.rows;
            else if (sql.includes("from public.treasury_position_summary")) captured.position = res.rows;
            return res;
          },
          connect: () => ownerPool.connect(),
        } as unknown as Pool;

        const gateOpt = await runOptimization(
          capturePool,
          {
            name: "Faz F5 Kapısı 91G Likidite Optimizasyonu",
            objective: "max_liquidity_buffer",
            anchorDate: cutoff,
            horizonDays: 91,
            currency: "TRY",
            scenarioRunId: unifiedRun1.runId,
          },
          usersByRole.finance_operator.id,
        );

        expect(gateOpt.result.status).toBe("feasible");
        expect(gateOpt.result.worstBalanceAfter).toBeGreaterThanOrEqual(150_000);
        // Golden V2 `PR-ODM-G02-NULL` / `PR-NA-G02-NULL` eksik tutar ve `USD`/`EUR` döviz ayrımı raporlanır
        expect(gateOpt.dataQuality.missingAmountCount).toBeGreaterThanOrEqual(1);
        expect(gateOpt.dataQuality.excludedForeignCurrencies.map((c) => c.currency)).toEqual([
          "EUR",
          "USD",
        ]);
        // Golden V2'deki `17_KREDI_LIMITLERI` (`350.000 TRY` boşluklu Vakıfbank Rotatif BCH) çözücüye beslenmiştir!
        expect(gateOpt.result.totalFacilityHeadroom).toBe(350_000);

        // Bağımsız BigInt kuruş oracle'ı: çözücünün okuduğu aynı ham satırlardan karar serisini yeniden çözer.
        expect(captured.position).toHaveLength(1);
        expect(captured.candidates.length + captured.payroll.length).toBe(
          gateOpt.result.hardLockedCount + gateOpt.result.deferrableCount,
        );
        const gateOraPayments: OraPayment[] = [
          ...captured.candidates.map((r) => {
            const flex = (r.flexibility_class as string | null) ?? null;
            const tbl = r.subject_table as string;
            return {
              id: String(r.id),
              label: String(r.label),
              dueDate: String(r.due_date),
              amount: Number(r.amount),
              hard:
                Boolean(r.hard_deadline) ||
                flex === "hard" ||
                flex === "critical" ||
                tbl === "checks" ||
                tbl === "loan_installments",
              subjectTable: tbl,
            };
          }),
          ...captured.payroll.map((r) => ({
            id: String(r.id),
            label: String(r.obligation_kind),
            dueDate: String(r.due_date),
            amount: Number(r.rem_amount),
            hard: true,
            subjectTable: null,
          })),
        ].sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : oraCmpId(a.id, b.id)));
        const gateOracle = oraHandSolveOptimization({
          objective: "max_liquidity_buffer",
          anchorDate: cutoff,
          horizonDays: 91,
          openingCash: Number(captured.position[0]!.available_now),
          minCashFloor: 150_000,
          inflows: captured.inflows.map((r) => ({ date: String(r.flow_date), amount: Number(r.amount) })),
          payments: gateOraPayments,
          facilities: captured.facilities.map((r) => ({
            id: String(r.facility_id),
            label: String(r.facility_name),
            available: Number(r.available_amount),
            interestRate: r.interest_rate == null ? null : Number(r.interest_rate),
          })),
        });
        expect(gateOpt.dataQuality.openingCash).toBe(Number(captured.position[0]!.available_now));
        expect(gateOpt.result.status).toBe(gateOracle.status);
        expect(gateOpt.result.worstBalanceBefore).toBe(gateOracle.worstBalanceBefore);
        expect(gateOpt.result.worstBalanceAfter).toBe(gateOracle.worstBalanceAfter);
        expect(gateOpt.result.unclosedShortfall).toBe(gateOracle.unclosedShortfall);
        expect(
          gateOpt.result.recommendations.map((r) => ({
            kind: r.actionKind,
            subjectId: r.subjectId,
            currentDate: r.currentDate,
            proposedDate: r.proposedDate,
            amount: r.amount,
          })),
        ).toEqual(gateOracle.actions);
        // Kalıcı öneri satırları da dönen sonuçla kuruşu kuruşuna aynı (BigInt toplam)
        const persistedRecs = await loadRecommendations(ownerPool, gateOpt.runId);
        const sumK = (xs: Array<number | null>) => xs.reduce<bigint>((acc, v) => acc + oraParseKurus(v ?? 0), BI_0);
        expect(persistedRecs).toHaveLength(gateOpt.result.recommendations.length);
        expect(sumK(persistedRecs.map((r) => r.amount))).toBe(
          sumK(gateOpt.result.recommendations.map((r) => r.amount)),
        );
        console.info(
          `[F5 GATE OPTIMIZATION] ${JSON.stringify({
            openingCash: gateOpt.dataQuality.openingCash,
            minCashFloor: gateOpt.dataQuality.minCashFloor,
            candidates: captured.candidates.length + captured.payroll.length,
            inflowDays: captured.inflows.length,
            status: gateOpt.result.status,
            worstBalanceBefore: gateOpt.result.worstBalanceBefore,
            worstBalanceAfter: gateOpt.result.worstBalanceAfter,
            recommendations: gateOracle.actions,
            totalFacilityHeadroom: gateOpt.result.totalFacilityHeadroom,
            remainingFacilityHeadroom: gateOpt.result.remainingFacilityHeadroom,
            computeMs: gateOpt.computeMs,
            missingAmountCount: gateOpt.dataQuality.missingAmountCount,
            excludedForeignCurrencies: gateOpt.dataQuality.excludedForeignCurrencies,
          })}`,
        );

        // Tekrar çalıştırıldığında %100 aynı `resultDigest`
        const gateOptReplay = await runOptimization(
          ownerPool,
          {
            name: "Faz F5 Kapısı 91G Likidite Optimizasyonu (Tekrar)",
            objective: "max_liquidity_buffer",
            anchorDate: cutoff,
            horizonDays: 91,
            currency: "TRY",
            scenarioRunId: unifiedRun1.runId,
          },
          usersByRole.finance_operator.id,
        );
        expect(gateOptReplay.digest).toBe(gateOpt.digest);

        // Tüm senaryo ve optimizasyon koşuları boyunca 16 canlı finansal/defter tablosunda 0 MUTASYON!
        expect((await fullFinancialTablesFingerprint()).raw).toBe(fpWithPolicy.raw);
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );
  },
);
