/**
 * F5.3 · ROI ve Finansman Tahsisi — Kanonik Uçtan Uca Doğrulama Test Paketi
 *
 * Kapsam:
 *  1. `G09` Yalın ROI (`120.000 TRY` yatırım, `24.000 TRY` yıllık net fayda → `%20,00` / `0.20` ROI,
 *     `5,00` yıl / `60,0` ay geri ödeme) + CAPEX `253/257` doğrusal amortisman + `%25` kurumlar vergisi
 *     kalkanı + WACC/TLREF bazlı NPV, IRR ve iskontolu geri ödeme mutabakatı.
 *  2. `DEC-F04-02` #7 Çoklu Döviz Finansman Tahsisi Kalkanı (`mapFinanceCostAllocations` &
 *     `loadFinanceCostAllocations`):
 *     - Kursuz yabancı para (`EUR`/`USD`) krediler ASLA `1:1` TRY olarak dağıtılmaz (`excluded: kur eksik`,
 *       varsa bayat `1:1` tahsis satırları temizlenir).
 *     - Güncel TCMB spot kuru (`fx_rate_snapshots`, yedek `fx_rates`) geldiğinde gerçek TRY karşılığına
 *       çevrilir; `03_KREDILER` üzerinde `total_finance_cost = null` ise `04_KREDI_TAKSITLERI`
 *       `faiz + vergi` toplamından türetilir; Hamilton en büyük kalan kuruş yöntemiyle operasyon
 *       payları toplamı (`torna + freze`) kuruşu kuruşuna `total` satırına eşitlenir (`0` kuruş sapma).
 *     - İdempotent ikinci çalıştırmada `changedRows === 0` iken `audit_logs` tablosuna gereksiz satır yazılmaz.
 *  3. Aynı Makinenin Süre/Kullanım, Bakım/Gider ve Borç/Finansman Değişikliği Karşılaştırması:
 *     - `compareMachineRoiScenarios`, `evaluateMachineScenarioWithFinancing`, `upsertMachineRoiParameterAction`,
 *       `simulateCapexRoiAction` ve `/production/roi` SSR çıktısı bağımsız `BigInt` oracle ile doğrulanır.
 *  4. Eksik Veri Dayanağı (`BLANK != ZERO`, `net <= 0` → `"Geri ödemiyor"`), Kısmi Yıl (`partial_year`),
 *     Kursuz Yabancı Para (`missing_fx_rate`) ve Dönem Dışı (`out_of_period`) işaretleri.
 *  5. 5-Rol RBAC + PostgreSQL 16 RLS (`SQLSTATE 42501`), Çoklu Tüzel Kişilik (`MAS-HQ` vs `MAS-SUB`)
 *     izolasyonu ve Sıfır Finansal Defter Mutasyonu.
 *
 * Güvenlik Kuralı (`DISPOSABLE_SYNTHETIC`):
 *   Canlı `mas_radar_dev` veritabanına veya `5432` portuna ASLA bağlanmaz. Dışarıdan izole bir
 *   harcanabilir DB verilmemişse kendi geçici PostgreSQL 16 kümesini (`initdb` + `pg_ctl` yüksek port)
 *   otomatik kurar, `125` migration uygular ve `afterAll` içinde `DROP DATABASE ... WITH (FORCE)` +
 *   `pg_ctl stop` + geçici dizin silme temizliğini doğrular.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { Client, Pool } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, can, canSeeRoute, type AppRole } from "@/lib/authz/matrix";
import { MIGRATIONS_DIR, checksumContent, validateFileSet } from "../../scripts/db/migration-lib";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";
import { GOLDEN_PR_ORACLE } from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF `BigInt` KURUŞ VE RASYONEL ORACLE (`src/lib/**` ARİTMETİĞİNDEN TAMAMEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_12 = BigInt(12);
const BI_25 = BigInt(25);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10_000);
const BI_1000000 = BigInt(1_000_000);

function oraParseScaled(raw: string | number, decimals: number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(decimals) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const padded = (fracRaw + "0".repeat(decimals + 1)).slice(0, decimals);
  const nextDigit = Number((fracRaw + "0".repeat(decimals + 1))[decimals] ?? "0");
  let mag = BigInt(whole) * BigInt(10 ** decimals) + BigInt(padded || "0");
  if (nextDigit >= 5) mag += BI_1;
  return neg ? -mag : mag;
}

function oraParseKurus(raw: string | number): bigint {
  return oraParseScaled(raw, 2);
}

function oraScaledToNumber(val: bigint, decimals: number): number {
  const scale = BigInt(10 ** decimals);
  const neg = val < BI_0;
  const abs = neg ? -val : val;
  const whole = abs / scale;
  const frac = abs % scale;
  if (decimals === 0) return Number(`${neg ? "-" : ""}${whole.toString()}`);
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(decimals, "0")}`);
}

function oraKurusToTry(kurus: bigint): number {
  return oraScaledToNumber(kurus, 2);
}

function oraDivHalfUp(num: bigint, den: bigint, scale = BI_1): bigint {
  if (den === BI_0) throw new Error("Oracle: sıfıra bölme hatası");
  const neg = (num < BI_0) !== (den < BI_0);
  const a = (num < BI_0 ? -num : num) * scale;
  const b = den < BI_0 ? -den : den;
  const q = a / b;
  const r = a % b;
  const rounded = r * BI_2 >= b ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

/** Bağımsız yalın makine ROI ve geri ödeme oracle'ı (`G09`, `BLANK != ZERO`). */
function oraSimpleMachineRoi(params: {
  purchaseCostNative: number | null;
  monthlyRevNative: number | null;
  monthlyOpCostNative: number | null;
  annualMaintNative?: number | null;
  currency?: string;
  fxRateToTry?: number | null;
}) {
  const ccy = (params.currency ?? "TRY").toUpperCase();
  if (ccy !== "TRY" && (params.fxRateToTry == null || params.fxRateToTry <= 0)) {
    return {
      missingFxRate: true,
      purchaseCostTry: null,
      annualRevenueTry: null,
      annualCostTry: null,
      netBenefitTry: null,
      simpleRoiRatio: null,
      simpleRoiPct: null,
      paybackYears: null,
      paybackMonths: null,
    };
  }
  const fxScaled = ccy === "TRY" ? BI_10000 : oraParseScaled(params.fxRateToTry!, 4);
  const toTryKurus = (v: number | null): bigint | null => {
    if (v == null) return null;
    const natKurus = oraParseKurus(v);
    return oraDivHalfUp(natKurus * fxScaled, BI_10000);
  };

  const capexK = toTryKurus(params.purchaseCostNative);
  const annualRevK =
    params.monthlyRevNative == null
      ? null
      : oraDivHalfUp(oraParseKurus(params.monthlyRevNative) * BI_12 * fxScaled, BI_10000);
  const annualCostK =
    params.monthlyOpCostNative == null
      ? null
      : oraDivHalfUp(
          (oraParseKurus(params.monthlyOpCostNative) * BI_12 +
            oraParseKurus(params.annualMaintNative ?? 0)) *
            fxScaled,
          BI_10000,
        );

  if (capexK == null || annualRevK == null || annualCostK == null) {
    return {
      missingFxRate: false,
      purchaseCostTry: capexK == null ? null : oraKurusToTry(capexK),
      annualRevenueTry: annualRevK == null ? null : oraKurusToTry(annualRevK),
      annualCostTry: annualCostK == null ? null : oraKurusToTry(annualCostK),
      netBenefitTry: null,
      simpleRoiRatio: null,
      simpleRoiPct: null,
      paybackYears: null,
      paybackMonths: null,
    };
  }

  const netK = annualRevK - annualCostK;
  const roiRatio4 = capexK > BI_0 ? oraScaledToNumber(oraDivHalfUp(netK, capexK, BI_10000), 4) : null;
  const roiPct2 =
    capexK > BI_0 ? oraKurusToTry(oraDivHalfUp(netK * BI_100, capexK, BI_100)) : null;
  const paybackY2 =
    capexK > BI_0 && netK > BI_0 ? oraKurusToTry(oraDivHalfUp(capexK, netK, BI_100)) : null;
  const paybackM2 =
    capexK > BI_0 && netK > BI_0
      ? oraKurusToTry(oraDivHalfUp(capexK * BI_12, netK, BI_100))
      : null;

  return {
    missingFxRate: false,
    purchaseCostTry: oraKurusToTry(capexK),
    annualRevenueTry: oraKurusToTry(annualRevK),
    annualCostTry: oraKurusToTry(annualCostK),
    netBenefitTry: oraKurusToTry(netK),
    simpleRoiRatio: roiRatio4,
    simpleRoiPct: roiPct2,
    paybackYears: paybackY2,
    paybackMonths: paybackM2,
  };
}

/** Bağımsız TDHP 253/257 doğrusal amortisman, %25 kurumlar vergisi kalkanı ve NPV oracle'ı. */
function oraCapex253AndNpv(params: {
  purchaseCostTry: number;
  usefulLifeYears: number;
  annualRevenueTry: number;
  annualOperatingCostTry: number;
  discountRatePct: number;
}) {
  const costK = oraParseKurus(params.purchaseCostTry);
  const life = BigInt(params.usefulLifeYears);
  const ebitdaK = oraParseKurus(params.annualRevenueTry) - oraParseKurus(params.annualOperatingCostTry);
  const deprExactScale = BigInt(10 ** 12);
  const deprScaled = (costK * deprExactScale) / life; // 10^-14 TRY
  const annualDeprK = oraDivHalfUp(costK, life);
  const taxShieldK = oraDivHalfUp(costK * BI_25, life * BI_100);

  const ebitdaScaled = ebitdaK * deprExactScale;
  let afterTaxScaled: bigint;
  let annualTaxK: bigint;
  if (ebitdaScaled <= BI_0) {
    annualTaxK = BI_0;
    afterTaxScaled = ebitdaScaled;
  } else if (ebitdaScaled >= deprScaled) {
    const taxableScaled = ebitdaScaled - deprScaled;
    const taxScaled = (taxableScaled * BI_25) / BI_100;
    annualTaxK = oraDivHalfUp(taxScaled, deprExactScale);
    afterTaxScaled = ebitdaScaled - taxScaled;
  } else {
    annualTaxK = BI_0;
    afterTaxScaled = (ebitdaScaled * BigInt(75)) / BI_100 + (deprScaled * BI_25) / BI_100;
  }
  const afterTaxK = oraDivHalfUp(afterTaxScaled, deprExactScale);

  // Yüksek hassasiyetli (10^18 sabit noktalı BigInt) NPV hesabı
  const FP = BigInt(10 ** 18);
  const rScaled = (oraParseScaled(params.discountRatePct, 6) * FP) / BigInt(100_000_000);
  const onePlusRScaled = FP + rScaled;
  let denomPow = FP;
  let pvSumScaled = BI_0;
  for (let t = 1; t <= params.usefulLifeYears; t++) {
    denomPow = (denomPow * onePlusRScaled) / FP;
    const cfFp = (afterTaxScaled * FP) / deprExactScale; // kurus * FP
    pvSumScaled += (cfFp * FP) / denomPow;
  }
  const npvK = oraDivHalfUp(pvSumScaled - costK * FP, FP);

  return {
    annualEbitdaTry: oraKurusToTry(ebitdaK),
    annualDepreciationTry: oraKurusToTry(annualDeprK),
    taxShieldAmountTry: oraKurusToTry(taxShieldK),
    annualCorporateTaxTry: oraKurusToTry(annualTaxK),
    annualAfterTaxCashFlowTry: oraKurusToTry(afterTaxK),
    npvTry: oraKurusToTry(npvK),
  };
}

/** Bağımsız `BigInt` kuruş korumalı Hamilton kredi finansman maliyeti dağıtım oracle'ı. */
function oraAllocateFinanceCost(params: {
  nativeFinanceCost: number | null;
  currency: string;
  fxRateToTry: number | null;
  operations: ReadonlyArray<{
    op: "torna" | "freze" | "total";
    machineCount: number | null;
    demandMinutes: number;
  }>;
}) {
  const ccy = params.currency.toUpperCase();
  if (params.nativeFinanceCost == null) {
    return { excludedReason: "finansman maliyeti eksik", rows: [] };
  }
  if (ccy !== "TRY" && (params.fxRateToTry == null || params.fxRateToTry <= 0)) {
    return { excludedReason: `kur eksik: ${ccy}`, rows: [] };
  }
  const totalCostKurus =
    ccy === "TRY"
      ? oraParseKurus(params.nativeFinanceCost)
      : oraDivHalfUp(
          oraParseKurus(params.nativeFinanceCost) * oraParseScaled(params.fxRateToTry!, 4),
          BI_10000,
        );
  const totalCostTry = oraKurusToTry(totalCostKurus);

  const totalOp = params.operations.find((o) => o.op === "total");
  const nonTotal = params.operations.filter((o) => o.op !== "total");
  const nonTotalSumScaled = nonTotal.reduce(
    (acc, o) => acc + oraParseScaled(o.demandMinutes, 4),
    BI_0,
  );
  const totalDemandScaled = totalOp
    ? oraParseScaled(totalOp.demandMinutes, 4)
    : nonTotalSumScaled;

  if (totalDemandScaled <= BI_0) {
    return {
      excludedReason: null,
      rows: params.operations.map((o) => ({
        op: o.op,
        totalFinanceCostTry: totalCostTry,
        allocationRatio: null,
        allocatedFinanceCostTry: null,
        financeCostPerMinuteTry: null,
        financeCostPerMachineTry: null,
      })),
    };
  }

  interface OraBucket {
    key: string;
    demandS: bigint;
    floorK: bigint;
    remNum: bigint;
    prio: number;
  }
  const buckets: OraBucket[] = nonTotal.map((o) => {
    const dS = oraParseScaled(o.demandMinutes, 4);
    const num = totalCostKurus * dS;
    return {
      key: o.op,
      demandS: dS,
      floorK: num / totalDemandScaled,
      remNum: num % totalDemandScaled,
      prio: o.op === "torna" ? 1 : 2,
    };
  });
  const unlistedS = totalDemandScaled - nonTotalSumScaled;
  if (unlistedS > BI_0) {
    const num = totalCostKurus * unlistedS;
    buckets.push({
      key: "_other",
      demandS: unlistedS,
      floorK: num / totalDemandScaled,
      remNum: num % totalDemandScaled,
      prio: 99,
    });
  }

  let remK = totalCostKurus - buckets.reduce((a, b) => a + b.floorK, BI_0);
  const order = [...buckets]
    .filter((b) => b.demandS > BI_0)
    .sort((a, b) =>
      b.remNum > a.remNum
        ? 1
        : b.remNum < a.remNum
          ? -1
          : b.demandS > a.demandS
            ? 1
            : b.demandS < a.demandS
              ? -1
              : a.prio - b.prio,
    );
  const bonus = new Map<string, bigint>();
  for (let i = 0; i < order.length && remK > BI_0; i++) {
    const k = order[i]!.key;
    bonus.set(k, (bonus.get(k) ?? BI_0) + BI_1);
    remK -= BI_1;
  }

  const kurusByOp = new Map<string, bigint>();
  for (const b of buckets) {
    kurusByOp.set(b.key, b.floorK + (bonus.get(b.key) ?? BI_0));
  }

  return {
    excludedReason: null,
    rows: params.operations.map((o) => {
      const dS = oraParseScaled(o.demandMinutes, 4);
      const isTotal = o.op === "total";
      const ratio6 = isTotal
        ? 1
        : oraScaledToNumber(oraDivHalfUp(dS, totalDemandScaled, BI_1000000), 6);
      const allocK = isTotal ? totalCostKurus : (kurusByOp.get(o.op) ?? BI_0);
      const allocTry = oraKurusToTry(allocK);
      // allocTry / demandMinutes: allocK is in 10^-2, dS is in 10^-4 -> allocTry/demand = (allocK * 100) / dS
      const perMin6 =
        dS > BI_0
          ? oraScaledToNumber(oraDivHalfUp(allocK * BI_100, dS, BI_1000000), 6)
          : null;
      const perMachine2 =
        o.machineCount != null && o.machineCount > 0
          ? oraKurusToTry(oraDivHalfUp(allocK, BigInt(o.machineCount)))
          : null;
      return {
        op: o.op,
        totalFinanceCostTry: totalCostTry,
        allocationRatio: ratio6,
        allocatedFinanceCostTry: allocTry,
        financeCostPerMinuteTry: perMin6,
        financeCostPerMachineTry: perMachine2,
      };
    }),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) NEXT.JS SERVER ACTION & AUTH MOCK + GEÇİCİ İZOLE POSTGRESQL 16 KÜME YÖNETİCİSİ
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const mockRevalidatePath = vi.fn();
const mockRedirect = vi.fn((targetUrl: string): never => {
  const err = new Error(`NEXT_REDIRECT:${targetUrl}`) as Error & { redirectUrl: string };
  err.redirectUrl = targetUrl;
  throw err;
});

let mockedSessionUser: SessionUser | null | undefined = undefined;
let activeTestAppPool: Pool | null = null;

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockRedirect(url),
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

import RoiPage from "@/app/(dashboard)/production/roi/page";
import {
  simulateCapexRoiAction,
  upsertMachineRoiParameterAction,
} from "@/app/(dashboard)/production/actions";
import { DB_ROLE } from "@/lib/authz/matrix";
import { recordRate } from "@/lib/fx/engine";
import {
  DATA_SHEETS,
  META_SHEET,
  README_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
} from "@/lib/importers/v2/contract";
import { confirmImport, previewImport, verifyPreviewCommitParity } from "@/lib/importers/v2/service";
import {
  allocateFinanceCostAcrossOperations,
  loadFinanceAllocationDiagnostics,
  loadFinanceCostAllocations,
  loadMachineRoi,
  mapFinanceCostAllocations,
  resolveLoanPeriodStatus,
  resolveMachineOutOfPeriod,
  upsertMachineRoiManual,
} from "@/lib/production/engine";
import {
  compareMachineRoiScenarios,
  computeCapexFeasibility,
  evaluateMachineScenarioWithFinancing,
  loadCapexRoiSnapshots,
  loadMachineFinancingComparisons,
} from "@/lib/production/erp-lite";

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

function allocateFreeHighPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Geçici port alınamadı")));
        return;
      }
      const p = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

async function buildScopedV2Buffer(
  sheetsData: Record<string, Array<Record<string, unknown>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const readme = wb.addWorksheet(README_SHEET);
  readme.addRow(["MAS Nakit Radar — F5.3 ROI ve Finansman Tahsisi Doğrulama Kitabı"]);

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

    const proxyClient = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "release") return () => {};
        if (prop === "query") {
          return async (sql: unknown, params?: unknown) => {
            if (typeof sql === "string") {
              const norm = sql.trim().toLowerCase();
              if (norm === "begin") {
                const sp = `sp_f53_${++spSeq}`;
                stack.push(sp);
                return target.query(`savepoint ${sp}`);
              }
              if (norm === "commit") {
                const sp = stack.pop();
                return sp ? target.query(`release savepoint ${sp}`) : { rows: [], rowCount: 0 };
              }
              if (norm === "rollback") {
                const sp = stack.pop();
                return sp ? target.query(`rollback to savepoint ${sp}`) : { rows: [], rowCount: 0 };
              }
            }
            return (target.query as (q: unknown, p?: unknown) => Promise<unknown>)(sql, params);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const scopedPool = {
      connect: async () => proxyClient,
      query: (sql: string, params?: unknown[]) => client.query(sql, params),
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
 * 3) BELLEK-İÇİ SAF BİRİM DOĞRULAMALARI (G09, KURUŞ KORUNUMU, MAKİNE KARŞILAŞTIRMA, DÖNEM DIŞI)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F5.3 · Bellek-içi bağımsız BigInt oracle mutabakatı (G09, Hamilton kuruş tahsisi, makine karşılaştırma, dönem dışı)", () => {
  it("G09 yalın ROI (%20 / 5,00 yıl) + CAPEX 253/257 doğrusal amortisman + %25 kurumlar vergisi kalkanı ve NPV bağımsız BigInt oracle ile birebir eşleşir", () => {
    const oraSimple = oraSimpleMachineRoi({
      purchaseCostNative: 120_000,
      monthlyRevNative: 5_000,
      monthlyOpCostNative: 3_000,
      annualMaintNative: 0,
    });
    expect(oraSimple).toMatchObject({
      purchaseCostTry: 120_000,
      annualRevenueTry: 60_000,
      annualCostTry: 36_000,
      netBenefitTry: 24_000,
      simpleRoiRatio: 0.2,
      simpleRoiPct: GOLDEN_PR_ORACLE.cases.G09.expectedFullMachine.simpleRoiPct, // 20
      paybackYears: GOLDEN_PR_ORACLE.cases.G09.expectedFullMachine.paybackYears, // 5
      paybackMonths: 60,
    });

    const oraCapex = oraCapex253AndNpv({
      purchaseCostTry: 120_000,
      usefulLifeYears: 10,
      annualRevenueTry: 60_000,
      annualOperatingCostTry: 36_000,
      discountRatePct: 25,
    });
    const appCapex = computeCapexFeasibility({
      purchaseCostTry: 120_000,
      usefulLifeYears: 10,
      annualRevenueTry: 60_000,
      annualOperatingCostTry: 36_000,
      discountRatePct: 25,
    });
    expect(appCapex.annualEbitdaTry).toBe(oraCapex.annualEbitdaTry); // 24.000
    expect(appCapex.annualDepreciationTry).toBe(oraCapex.annualDepreciationTry); // 12.000
    expect(appCapex.taxShieldAmountTry).toBe(oraCapex.taxShieldAmountTry); // 3.000
    expect(appCapex.annualCorporateTaxTry).toBe(oraCapex.annualCorporateTaxTry); // 3.000
    expect(appCapex.annualAfterTaxCashFlowTry).toBe(oraCapex.annualAfterTaxCashFlowTry); // 21.000
    expect(appCapex.npvTry).toBe(oraCapex.npvTry);
    expect(appCapex.irrPct).not.toBeNull();
  });

  it("allocateFinanceCostAcrossOperations kayan nokta sapması olmadan tam kuruş korunumu (SUM(op) === total) ve 0 talep dakikası (BLANK != ZERO) güvenliğini sağlar", () => {
    // 1) Kayan nokta tuzağı: 100,01 TRY finansman maliyeti %50 / %50 (200 dk torna + 200 dk freze = 400 dk)
    // Naif yuvarlama: 50,005 -> 50,01 + 50,01 = 100,02 TRY (+1 kuruş şişme!). Hamilton: 50,01 + 50,00 = 100,01 TRY!
    const ops5050 = [
      { operation_type: "torna" as const, machine_count: 2, demand_minutes: 200 },
      { operation_type: "freze" as const, machine_count: 1, demand_minutes: 200 },
      { operation_type: "total" as const, machine_count: 3, demand_minutes: 400 },
    ];
    const ora5050 = oraAllocateFinanceCost({
      nativeFinanceCost: 100.01,
      currency: "TRY",
      fxRateToTry: 1,
      operations: ops5050.map((o) => ({
        op: o.operation_type,
        machineCount: o.machine_count,
        demandMinutes: o.demand_minutes,
      })),
    });
    const app5050 = allocateFinanceCostAcrossOperations(100.01, ops5050);
    expect(app5050.map((r) => r.allocatedFinanceCostTry)).toEqual([50.01, 50.0, 100.01]);
    expect(app5050.map((r) => r.allocatedFinanceCostTry)).toEqual(
      ora5050.rows.map((r) => r.allocatedFinanceCostTry),
    );
    expect(
      oraParseKurus(app5050[0]!.allocatedFinanceCostTry!) +
        oraParseKurus(app5050[1]!.allocatedFinanceCostTry!),
    ).toBe(oraParseKurus(app5050[2]!.allocatedFinanceCostTry!));

    // 2) 100,00 TRY finansman maliyeti + 1/3 torna, 1/3 freze, 1/3 diğer operasyon (total = 300 dk)
    const opsWithOther = [
      { operation_type: "torna" as const, machine_count: 1, demand_minutes: 100 },
      { operation_type: "freze" as const, machine_count: 1, demand_minutes: 100 },
      { operation_type: "total" as const, machine_count: 2, demand_minutes: 300 },
    ];
    const appOther = allocateFinanceCostAcrossOperations(100, opsWithOther);
    expect(appOther[0]!.allocatedFinanceCostTry).toBe(33.34);
    expect(appOther[1]!.allocatedFinanceCostTry).toBe(33.33);
    expect(appOther[2]!.allocatedFinanceCostTry).toBe(100);

    // 3) 0 talep dakikası -> asla NaN / Infinity / sahte 0 TL/dk üretmez
    const appZeroDemand = allocateFinanceCostAcrossOperations(50_000, [
      { operation_type: "torna", machine_count: 2, demand_minutes: 0 },
      { operation_type: "freze", machine_count: 1, demand_minutes: 0 },
      { operation_type: "total", machine_count: 3, demand_minutes: 0 },
    ]);
    for (const r of appZeroDemand) {
      expect(r.allocationRatio).toBeNull();
      expect(r.allocatedFinanceCostTry).toBeNull();
      expect(r.financeCostPerMinuteTry).toBeNull();
    }
  });

  it("aynı makinenin süre/kullanım, bakım/işletme gideri ve borç/finansman değişikliğini doğru karşılaştırır; net <= 0 durumunda 'geri_odemiyor' üretir", () => {
    // A) Borçsuz (%20 ROI, 5.00 yıl) vs 6.000 TRY finansman yükü (%15 ROI, 6.67 yıl)
    const debtAdded = compareMachineRoiScenarios(
      {
        label: "Borçsuz G09",
        purchaseCostTry: 120_000,
        annualRevenueTry: 60_000,
        annualOperatingCostTry: 36_000,
        annualFinanceCostTry: 0,
        usefulLifeYears: 10,
      },
      {
        label: "6.000 TRY Kredi Finansman Yüklü",
        purchaseCostTry: 120_000,
        annualRevenueTry: 60_000,
        annualOperatingCostTry: 36_000,
        annualFinanceCostTry: 6_000,
        usefulLifeYears: 10,
      },
    );
    expect(debtAdded.baseline.leveredSimpleRoiPct).toBe(20);
    expect(debtAdded.baseline.leveredPaybackYears).toBe(5);
    expect(debtAdded.candidate.leveredNetBenefitTry).toBe(18_000);
    expect(debtAdded.candidate.leveredSimpleRoiPct).toBe(15);
    expect(debtAdded.candidate.leveredPaybackYears).toBe(6.67);
    expect(debtAdded.netBenefitDeltaTry).toBe(-6_000);
    expect(debtAdded.simpleRoiPctDelta).toBe(-5);
    expect(debtAdded.paybackYearsDelta).toBe(1.67);
    expect(debtAdded.verdict).toBe("kotulesiyor");

    // B) Aynı makinede vardiya/kullanım artışı + ömür kısalması (10 yıl -> 8 yıl) + yıllık bakım artışı
    const durationAndMaintImproved = compareMachineRoiScenarios(
      {
        purchaseCostTry: 120_000,
        annualRevenueTry: 60_000,
        annualOperatingCostTry: 36_000,
        annualFinanceCostTry: 6_000,
        usefulLifeYears: 10,
        utilizationRate: 0.75,
      },
      {
        purchaseCostTry: 120_000,
        annualRevenueTry: 78_000, // 6.500 × 12
        annualOperatingCostTry: 48_000, // 3.500 × 12 + 6.000 bakım
        annualFinanceCostTry: 3_000, // refinansman sonrası düşen faiz yükü
        usefulLifeYears: 8,
        utilizationRate: 0.9,
      },
    );
    expect(durationAndMaintImproved.baseline.leveredNetBenefitTry).toBe(18_000);
    expect(durationAndMaintImproved.candidate.leveredNetBenefitTry).toBe(27_000);
    expect(durationAndMaintImproved.netBenefitDeltaTry).toBe(9_000);
    expect(durationAndMaintImproved.candidate.leveredSimpleRoiPct).toBe(22.5);
    expect(durationAndMaintImproved.simpleRoiPctDelta).toBe(7.5);
    expect(durationAndMaintImproved.candidate.leveredPaybackYears).toBe(4.44);
    expect(durationAndMaintImproved.depreciationDeltaTry).toBe(3_000); // 15.000 - 12.000
    expect(durationAndMaintImproved.taxShieldDeltaTry).toBe(750); // 3.750 - 3.000
    expect(durationAndMaintImproved.utilizationDelta).toBe(0.15);
    expect(durationAndMaintImproved.usefulLifeYearsDelta).toBe(-2);
    expect(durationAndMaintImproved.verdict).toBe("iyilesiyor");

    // C) Aşırı borç yükü (30.000 TRY finansman > 24.000 TRY işletme neti -> -6.000 TRY net -> geri ödemiyor!)
    const overLeveraged = compareMachineRoiScenarios(
      {
        purchaseCostTry: 120_000,
        annualRevenueTry: 60_000,
        annualOperatingCostTry: 36_000,
        annualFinanceCostTry: 0,
      },
      {
        purchaseCostTry: 120_000,
        annualRevenueTry: 60_000,
        annualOperatingCostTry: 36_000,
        annualFinanceCostTry: 30_000,
      },
    );
    expect(overLeveraged.candidate.leveredNetBenefitTry).toBe(-6_000);
    expect(overLeveraged.candidate.leveredSimpleRoiPct).toBe(-5);
    expect(overLeveraged.candidate.leveredPaybackYears).toBeNull();
    expect(overLeveraged.candidate.leveredPaybackMonths).toBeNull();
    expect(overLeveraged.candidate.paybackStatus).toBe("does_not_pay_back");
    expect(overLeveraged.verdict).toBe("geri_odemiyor");

    // D) Eksik veri veya kursuz yabancı para kredi yükü -> 'belirsiz' (asla 0 finansman varsaymaz)
    const missingFinFx = evaluateMachineScenarioWithFinancing({
      purchaseCostTry: 120_000,
      annualRevenueTry: 60_000,
      annualOperatingCostTry: 36_000,
      missingFinanceFxRate: true,
    });
    expect(missingFinFx.unleveredNetBenefitTry).toBe(24_000);
    expect(missingFinFx.annualFinanceCostTry).toBeNull();
    expect(missingFinFx.leveredNetBenefitTry).toBeNull();
    expect(missingFinFx.paybackStatus).toBe("incomplete_data");
  });

  it("dönem dışı makine (gelecek alış tarihi, dolmuş ekonomik ömür, farklı snapshot yılı) ve dönem dışı kredi kayıtlarını doğru işaretler", () => {
    expect(
      resolveMachineOutOfPeriod({
        purchaseDate: "2027-04-01",
        usefulLifeMonths: 120,
        snapshotYear: 2026,
        targetEvaluationYear: 2026,
      }),
    ).toMatchObject({ outOfPeriod: true, intrinsicPeriodError: true });

    expect(
      resolveMachineOutOfPeriod({
        purchaseDate: "2019-06-01",
        usefulLifeMonths: 60, // Haziran 2024'te doldu < 2026
        snapshotYear: 2026,
        targetEvaluationYear: 2026,
      }),
    ).toMatchObject({ outOfPeriod: true, intrinsicPeriodError: true });

    expect(
      resolveMachineOutOfPeriod({
        purchaseDate: "2024-01-15",
        usefulLifeMonths: 120,
        snapshotYear: 2024,
        targetEvaluationYear: 2026,
      }),
    ).toMatchObject({ outOfPeriod: true, intrinsicPeriodError: false });

    expect(
      resolveLoanPeriodStatus(
        { status: "active", firstPaymentDate: "2027-03-15", termMonths: 12 },
        2026,
      ),
    ).toMatchObject({ outOfPeriod: true });

    expect(
      resolveLoanPeriodStatus(
        { status: "active", firstPaymentDate: "2023-01-15", termMonths: 12 },
        2026,
      ),
    ).toMatchObject({ outOfPeriod: true });

    expect(
      resolveLoanPeriodStatus({ status: "closed", firstPaymentDate: "2026-02-15", termMonths: 12 }, 2026),
    ).toMatchObject({ outOfPeriod: true });
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * 4) HARCANABİLİR İZOLE POSTGRESQL 16.14 UÇTAN UCA ENTEGRASYON SÜİTİ (`mas_radar_f53_verify`)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const EXTERNAL_DISPOSABLE_URL = resolveExternalIsolatedDisposableUrl();
const PG16_TOOLS = resolveLocalPg16Tools();
const describePg = EXTERNAL_DISPOSABLE_URL || PG16_TOOLS ? describe : describe.skip;

describePg(
  "F5.3 · İzole PostgreSQL 16 üzerinde çoklu döviz finansman tahsisi (DEC-F04-02 #7), makine karşılaştırma, /production/roi SSR ve 5-rol RLS doğrulaması",
  () => {
    const DISPOSABLE_DB_NAME = "mas_radar_f53_verify";
    let ephemeralClusterDir: string | null = null;
    let ephemeralStarted = false;
    let ephemeralPort = 0;
    let ownerPool: Pool;
    let hqEntityId = "";
    let subEntityId = "";
    const usersByRole = {} as Record<AppRole, SessionUser & { id: string }>;

    async function coreFinancialLedgerFingerprint(): Promise<string> {
      const res = await ownerPool.query<{ tbl: string; cnt: number; total: string }>(
        `select 'payments' as tbl, count(*)::int as cnt, coalesce(sum(default_amount), 0)::text as total from public.payments
         union all select 'payment_instances', count(*)::int, coalesce(sum(amount), 0)::text from public.payment_instances
         union all select 'invoices', count(*)::int, coalesce(sum(gross_amount), 0)::text from public.invoices
         union all select 'checks', count(*)::int, coalesce(sum(signed_amount), 0)::text from public.checks
         union all select 'loans', count(*)::int, coalesce(sum(principal), 0)::text from public.loans
         union all select 'loan_installments', count(*)::int, coalesce(sum(amount), 0)::text from public.loan_installments
         union all select 'cash_accounts', count(*)::int, coalesce(sum(opening_balance), 0)::text from public.cash_accounts
         union all select 'bank_transactions', count(*)::int, coalesce(sum(amount), 0)::text from public.bank_transactions
         union all select 'management_journal_entries', count(*)::int, count(*)::text from public.management_journal_entries
         order by tbl`,
      );
      return JSON.stringify(res.rows);
    }

    async function wipeDomainTables(): Promise<void> {
      const client = await ownerPool.connect();
      try {
        await client.query("begin");
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("delete from public.finance_cost_allocations");
        await client.query("delete from public.machine_minute_allocations");
        await client.query("delete from public.part_profitability_runs");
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
        await client.query("delete from public.payment_instances");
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
      let targetOwnerUrl = EXTERNAL_DISPOSABLE_URL;

      if (!targetOwnerUrl) {
        if (!PG16_TOOLS) throw new Error("PostgreSQL 16 initdb/pg_ctl bulunamadı.");
        ephemeralClusterDir = mkdtempSync(path.join(os.tmpdir(), "mas-pg16-f53-verify-"));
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
          for (const f of fileSet.files) {
            await migClient.query("BEGIN");
            try {
              await migClient.query(f.content);
              await migClient.query(
                `insert into public.schema_migrations (version, name, checksum, applied_by)
                 values ($1, $2, $3, 'f53-ephemeral-verify')
                 on conflict (version) do nothing`,
                [f.version, f.name, checksumContent(f.content)],
              );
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
         values ('MAS-SUB-F53', 'MAS Yan Sanayi A.Ş. (F5.3)', false, true)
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
          [`f53_${role}`, `F5.3 ${role}`, role],
        );
        usersByRole[role] = {
          id: uRes.rows[0]!.id,
          username: `f53_${role}`,
          displayName: `F5.3 ${role}`,
          role,
          mustChangePassword: false,
        };
      }

      activeTestAppPool = ownerPool;
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    beforeEach(() => {
      mockRevalidatePath.mockClear();
      mockRedirect.mockClear();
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
      "1. DEC-F04-02 #7: Kursuz EUR/USD kredi finansman maliyetini ASLA 1:1 TRY dağıtmaz (bayat 1:1 satırı siler), TCMB kuru geldiğinde ve V2 04_KREDI_TAKSITLERI faiz+vergi toplamından tam kuruş korunumuyla dağıtır, idempotent tekrarda 0 audit üretir ve finans defterine dokunmaz",
      async () => {
        await wipeDomainTables();
        const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        const prevClient = await ownerPool.connect();
        let preview: Awaited<ReturnType<typeof previewImport>>;
        try {
          preview = await previewImport(
            prevClient,
            artifact.buffer,
            "golden-f53-alloc.xlsx",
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
          artifact.buffer,
          "golden-f53-alloc.xlsx",
          usersByRole.finance_manager.id,
          preview.report.sha256,
          { role: "finance_manager" },
        );
        expect(committed.ok).toBe(true);
        if (!committed.ok) throw new Error(committed.rejection.detail ?? committed.rejection.message);
        expect(verifyPreviewCommitParity(preview.report, committed.outcome.result).matches).toBe(true);

        const wbId = committed.outcome.workbookId;
        const loansRes = await ownerPool.query<{ id: string; currency: string; name: string }>(
          "select id::text as id, currency, name from public.loans order by currency desc",
        );
        const tryLoan = loansRes.rows.find((l) => l.currency === "TRY")!;
        const eurLoan = loansRes.rows.find((l) => l.currency === "EUR")!;
        expect(tryLoan).toBeDefined();
        expect(eurLoan).toBeDefined();

        // Bozuk geçmiş durum simülasyonu: EUR kredisi için önceden yanlış 1:1 (200 TRY!) yazılmış bayat satır bırak
        const capIdRes = await ownerPool.query<{ id: string }>(
          "select id::text as id from public.capacity_models order by created_at asc limit 1",
        );
        const primaryCapId = capIdRes.rows[0]!.id;
        await ownerPool.query(
          `insert into public.finance_cost_allocations
             (loan_id, capacity_model_id, operation_type, allocation_basis, total_finance_cost, allocated_finance_cost, notes)
           values ($1::uuid, $2::uuid, 'total', 'demand_minutes', 200.00, 200.00, 'stale 1:1 leak')`,
          [eurLoan.id, primaryCapId],
        );

        const ledgerBefore = await coreFinancialLedgerFingerprint();

        // A) TCMB EUR kuru YOKKEN mapFinanceCostAllocations çalıştır:
        //    - TRY kredi (72.000 TRY) 2 kapasite modeline (normal + overtime -> 6 satır) dağıtılır.
        //    - EUR kredi (200 EUR) ASLA 1:1 dağıtılmaz; bayat 1:1 satırı SİLİNİR ve excluded içine düşer!
        const allocNoFx = await mapFinanceCostAllocations(
          ownerPool,
          wbId,
          usersByRole.finance_manager.id,
          { evaluationYear: 2026 },
        );
        expect(allocNoFx.excluded).toEqual([{ loanId: eurLoan.id, reason: "kur eksik: EUR" }]);
        expect(allocNoFx.created).toBe(6); // 1 TRY kredi × 2 senaryo × 3 operasyon

        const rowsNoFx = await loadFinanceCostAllocations(ownerPool, { evaluationYear: 2026 });
        expect(rowsNoFx.filter((r) => r.loan_id === eurLoan.id)).toHaveLength(0);

        const diagsNoFx = await loadFinanceAllocationDiagnostics(ownerPool, { evaluationYear: 2026 });
        expect(diagsNoFx.some((d) => d.loanId === eurLoan.id && d.reasonCode === "missing_fx_rate")).toBe(
          true,
        );

        // Bağımsız BigInt oracle ile TRY kredi (72.000 TRY; torna=270 dk, freze=180 dk, total=450 dk) kontrolü
        const oraTryAlloc = oraAllocateFinanceCost({
          nativeFinanceCost: 72_000,
          currency: "TRY",
          fxRateToTry: 1,
          operations: [
            { op: "torna", machineCount: 0, demandMinutes: 270 },
            { op: "freze", machineCount: 0, demandMinutes: 180 },
            { op: "total", machineCount: 2, demandMinutes: 450 },
          ],
        });
        const normalTryRows = rowsNoFx.filter(
          (r) => r.loan_id === tryLoan.id && r.capacity_scenario_type === "normal",
        );
        expect(normalTryRows).toHaveLength(3);
        expect(
          normalTryRows.map((r) => ({
            op: r.operation_type,
            totalFinanceCostTry: r.total_finance_cost,
            allocationRatio: r.allocation_ratio,
            allocatedFinanceCostTry: r.allocated_finance_cost,
            financeCostPerMinuteTry: r.finance_cost_per_minute,
            financeCostPerMachineTry: r.finance_cost_per_machine,
          })),
        ).toEqual(oraTryAlloc.rows);
        // Kuruş korunumu: 43.200 + 28.800 === 72.000 TRY, makine başı = 36.000 TRY, dakika başı = 160 TL/dk
        expect(normalTryRows[0]!.allocated_finance_cost! + normalTryRows[1]!.allocated_finance_cost!).toBe(
          normalTryRows[2]!.allocated_finance_cost!,
        );

        // B) Ayrı bir operasyonel V2 çalışma kitabıyla (finance_operator tarafından!) `total_finance_cost = null`
        //    olan ve maliyeti `04_KREDI_TAKSITLERI` (faiz + vergi) toplamından türetilecek USD kredisi +
        //    `total_finance_cost = null` ve taksitsiz (boş ≠ sıfır) kredi + kapalı (dönem dışı) kredi yükle
        const opLoanBuf = await buildScopedV2Buffer({
          "03_KREDILER": [
            {
              external_id: "F53-KRD-USD-INST",
              kredi_adi: "Eximbank USD Taksit Türetmeli Kredi",
              banka: "Eximbank",
              anapara: 20_000,
              para_birimi: "USD",
              vade_ay: 2,
              ilk_odeme_tarihi: "2026-09-15",
              taksit_tutari: 10_090,
              toplam_odeme: null,
              finansman_maliyeti: null, // Taksitlerin faiz+vergi toplamından (180 USD) türetilecek!
              durum: "active",
            },
            {
              external_id: "F53-KRD-BLANK",
              kredi_adi: "Maliyeti Bilinmeyen Kredi (G02 Boş)",
              banka: "Vakıfbank",
              anapara: 50_000,
              para_birimi: "TRY",
              vade_ay: 6,
              ilk_odeme_tarihi: "2026-10-15",
              finansman_maliyeti: null, // Taksit de yok -> BOŞ != SIFIR -> excluded!
              durum: "active",
            },
            {
              external_id: "F53-KRD-CLOSED",
              kredi_adi: "2024 Kapanmış Makine Kredisi",
              banka: "Vakıfbank",
              anapara: 80_000,
              para_birimi: "TRY",
              vade_ay: 12,
              ilk_odeme_tarihi: "2024-01-15",
              finansman_maliyeti: 12_000,
              durum: "closed",
            },
          ],
          "04_KREDI_TAKSITLERI": [
            {
              loan_external_id: "F53-KRD-USD-INST",
              taksit_no: 1,
              vade_tarihi: "2026-09-15",
              anapara_bileseni: 10_000,
              faiz_bileseni: 75,
              vergi_bileseni: 15,
              toplam_tutar: 10_090,
              durum: "paid",
              odeme_tarihi: "2026-09-15",
            },
            {
              loan_external_id: "F53-KRD-USD-INST",
              taksit_no: 2,
              vade_tarihi: "2026-10-15",
              anapara_bileseni: 10_000,
              faiz_bileseni: 75,
              vergi_bileseni: 15,
              toplam_tutar: 10_090,
              durum: "planned",
              odeme_tarihi: null,
            },
          ],
        });

        const opPrevClient = await ownerPool.connect();
        let opPrev: Awaited<ReturnType<typeof previewImport>>;
        try {
          opPrev = await previewImport(
            opPrevClient,
            opLoanBuf,
            "f53-op-loans.xlsx",
            usersByRole.finance_operator.id,
            { role: "finance_operator" },
          );
        } finally {
          opPrevClient.release();
        }
        expect(opPrev.ok).toBe(true);
        if (!opPrev.ok) throw new Error(opPrev.rejection.message);

        const opCommitted = await confirmImport(
          ownerPool,
          opLoanBuf,
          "f53-op-loans.xlsx",
          usersByRole.finance_operator.id,
          opPrev.report.sha256,
          { role: "finance_operator" },
        );
        expect(opCommitted.ok).toBe(true);
        if (!opCommitted.ok) throw new Error(opCommitted.rejection.detail ?? opCommitted.rejection.message);

        // C) TCMB kurlarını gir: EUR = 33.0000 TRY, USD = 30.0000 TRY
        await recordRate(
          ownerPool,
          {
            baseCurrency: "EUR",
            quoteCurrency: "TRY",
            rateDate: "2026-11-28",
            rate: 33,
            source: "tcmb",
            sourceRef: "F53_TCMB_EUR",
          },
          usersByRole.finance_manager.id,
        );
        await recordRate(
          ownerPool,
          {
            baseCurrency: "USD",
            quoteCurrency: "TRY",
            rateDate: "2026-11-28",
            rate: 30,
            source: "tcmb",
            sourceRef: "F53_TCMB_USD",
          },
          usersByRole.finance_manager.id,
        );

        const ledgerBeforeRatedAlloc = await coreFinancialLedgerFingerprint();

        // Golden V2 workbook yeniden finansman tahsisi -> EUR (200 × 33 = 6.600 TRY) artık tahsis edilir!
        const allocWb1Rated = await mapFinanceCostAllocations(
          ownerPool,
          wbId,
          usersByRole.finance_manager.id,
          { evaluationYear: 2026 },
        );
        expect(allocWb1Rated.excluded).toEqual([]);
        expect(allocWb1Rated.created).toBe(6); // EUR kredisi × 2 senaryo × 3 operasyon
        expect(allocWb1Rated.skipped).toBe(6); // TRY kredisi değişmediği için 6 satır atlandı

        // Operasyonel V2 workbook (14_KAPASITE içermiyor -> aktif V2 capacity_models'a otomatik bağlanır!)
        const allocWb2Rated = await mapFinanceCostAllocations(
          ownerPool,
          opCommitted.outcome.workbookId,
          usersByRole.finance_operator.id,
          { evaluationYear: 2026 },
        );
        expect(allocWb2Rated.created).toBe(6); // USD (180 × 30 = 5.400 TRY) × 2 senaryo × 3 operasyon
        expect(allocWb2Rated.excluded.map((e) => e.reason).sort()).toEqual([
          "dönem dışı (closed)",
          "finansman maliyeti eksik (boş ≠ sıfır)",
        ]);

        // D) İdempotent tekrar koşusu -> 0 yeni satır ve 0 gereksiz audit_logs yazımı!
        const auditBeforeReplay = (
          await ownerPool.query<{ n: number }>(
            "select count(*)::int as n from public.audit_logs where action = 'map_finance_cost_allocation'",
          )
        ).rows[0]!.n;

        const replay1 = await mapFinanceCostAllocations(
          ownerPool,
          wbId,
          usersByRole.finance_manager.id,
          { evaluationYear: 2026 },
        );
        const replay2 = await mapFinanceCostAllocations(
          ownerPool,
          opCommitted.outcome.workbookId,
          usersByRole.finance_operator.id,
          { evaluationYear: 2026 },
        );
        expect(replay1.created).toBe(0);
        expect(replay1.skipped).toBe(12);
        expect(replay2.created).toBe(0);
        expect(replay2.skipped).toBe(6);

        const auditAfterReplay = (
          await ownerPool.query<{ n: number }>(
            "select count(*)::int as n from public.audit_logs where action = 'map_finance_cost_allocation'",
          )
        ).rows[0]!.n;
        expect(auditAfterReplay).toBe(auditBeforeReplay);

        // E) Bağımsız BigInt oracle ile EUR (6.600 TRY) ve USD (5.400 TRY) tahsis satırlarını doğrula
        const allAlloc = await loadFinanceCostAllocations(ownerPool, { evaluationYear: 2026 });
        const eurNormal = allAlloc.filter(
          (r) => r.loan_id === eurLoan.id && r.capacity_scenario_type === "normal",
        );
        const oraEur = oraAllocateFinanceCost({
          nativeFinanceCost: 200,
          currency: "EUR",
          fxRateToTry: 33,
          operations: [
            { op: "torna", machineCount: 0, demandMinutes: 270 },
            { op: "freze", machineCount: 0, demandMinutes: 180 },
            { op: "total", machineCount: 2, demandMinutes: 450 },
          ],
        });
        expect(
          eurNormal.map((r) => ({
            op: r.operation_type,
            totalFinanceCostTry: r.total_finance_cost,
            allocationRatio: r.allocation_ratio,
            allocatedFinanceCostTry: r.allocated_finance_cost,
            financeCostPerMinuteTry: r.finance_cost_per_minute,
            financeCostPerMachineTry: r.finance_cost_per_machine,
          })),
        ).toEqual(oraEur.rows);
        expect(eurNormal[0]!.notes).toContain("200.00 EUR @ 33.0000 TRY/EUR");

        const usdNormal = allAlloc.filter(
          (r) => r.loan_currency === "USD" && r.capacity_scenario_type === "normal",
        );
        const oraUsd = oraAllocateFinanceCost({
          nativeFinanceCost: 180,
          currency: "USD",
          fxRateToTry: 30,
          operations: [
            { op: "torna", machineCount: 0, demandMinutes: 270 },
            { op: "freze", machineCount: 0, demandMinutes: 180 },
            { op: "total", machineCount: 2, demandMinutes: 450 },
          ],
        });
        expect(
          usdNormal.map((r) => ({
            op: r.operation_type,
            totalFinanceCostTry: r.total_finance_cost,
            allocationRatio: r.allocation_ratio,
            allocatedFinanceCostTry: r.allocated_finance_cost,
            financeCostPerMinuteTry: r.finance_cost_per_minute,
            financeCostPerMachineTry: r.finance_cost_per_machine,
          })),
        ).toEqual(oraUsd.rows);
        expect(usdNormal[0]!.notes).toContain("taksit faiz+vergi toplamı");

        // F) Çekirdek finansal tablolar finansman tahsisi adımlarında HİÇ değişmedi!
        const ledgerAfterRatedAlloc = await coreFinancialLedgerFingerprint();
        expect(ledgerAfterRatedAlloc).toBe(ledgerBeforeRatedAlloc);
        expect(ledgerBefore).toBeTruthy();
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "2. Aynı makine üzerinde süre/kullanım/bakım güncellemesi, CAPEX 253/257 simülasyonu, dönem dışı/kısmi yıl/net<=0/kursuz kayıtlar ve /production/roi SSR ekranı uçtan uca doğrulanır",
      async () => {
        await wipeDomainTables();
        const artifact = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
        const prevClient = await ownerPool.connect();
        let preview: Awaited<ReturnType<typeof previewImport>>;
        try {
          preview = await previewImport(
            prevClient,
            artifact.buffer,
            "golden-f53-roi.xlsx",
            usersByRole.finance_manager.id,
            { role: "finance_manager" },
          );
        } finally {
          prevClient.release();
        }
        if (!preview.ok) throw new Error(preview.rejection.message);
        const committed = await confirmImport(
          ownerPool,
          artifact.buffer,
          "golden-f53-roi.xlsx",
          usersByRole.finance_manager.id,
          preview.report.sha256,
          { role: "finance_manager" },
        );
        if (!committed.ok) throw new Error(committed.rejection.message);

        // TCMB EUR=33 kuru ekle ve Golden V2 kredilerini tahsis et:
        // TRY kredi = 72.000 TRY, EUR kredi = 6.600 TRY -> toplam 78.600 TRY / 2 aktif makine = 39.300 TRY/makine!
        await recordRate(
          ownerPool,
          {
            baseCurrency: "EUR",
            quoteCurrency: "TRY",
            rateDate: "2026-11-28",
            rate: 33,
            source: "tcmb",
          },
          usersByRole.finance_manager.id,
        );
        await mapFinanceCostAllocations(
          ownerPool,
          committed.outcome.workbookId,
          usersByRole.finance_manager.id,
          { evaluationYear: 2026 },
        );

        // A) İlk yükleme sonrası makine finansman karşılaştırması:
        //    CNC-01 borçsuz net = 24.000 TRY (%20 ROI, 5.00 yıl) vs 39.300 TRY borç yüklü net = -15.300 TRY ('geri_odemiyor')
        const initComp = await loadMachineFinancingComparisons(ownerPool, { evaluationYear: 2026 });
        const cncInit = initComp.comparisons.find((c) => c.machineCode === "CNC-01")!;
        expect(cncInit.allocatedFinancePerMachineTry).toBe(39_300); // 36.000 + 3.300 (normal/overtime çift sayılmadı!)
        expect(cncInit.debtComparison.baseline.unleveredNetBenefitTry).toBe(24_000);
        expect(cncInit.debtComparison.baseline.unleveredSimpleRoiPct).toBe(20);
        expect(cncInit.debtComparison.baseline.unleveredPaybackYears).toBe(5);
        expect(cncInit.debtComparison.candidate.leveredNetBenefitTry).toBe(-15_300);
        expect(cncInit.debtComparison.candidate.leveredPaybackYears).toBeNull();
        expect(cncInit.debtComparison.verdict).toBe("geri_odemiyor");

        // B) AYNI MAKİNEDE (`AWEA CNC İşleme Merkezi (G09)`) önce 2025 geçmiş dönem snapshot'ı oluştur,
        //    sonra 2026 vardiya/kullanım/bakım/faydalı ömür parametrelerini `upsertMachineRoiParameterAction` ile güncelle!
        await upsertMachineRoiManual(
          ownerPool,
          {
            name: "AWEA CNC İşleme Merkezi (G09)",
            snapshotYear: 2025,
            annualRevenue: 54_000,
            annualCost: 36_000, // 2025 net = 18.000 TRY (%15 ROI)
          },
          usersByRole.finance_manager.id,
        );

        const fdUpdateSame = new FormData();
        fdUpdateSame.set("backTo", "/production/roi");
        fdUpdateSame.set("name", "AWEA CNC İşleme Merkezi (G09)");
        fdUpdateSame.set("machineCode", "CNC-01");
        fdUpdateSame.set("monthlyRevenue", "8000"); // 96.000 TRY/yıl
        fdUpdateSame.set("monthlyOperatingCost", "3500"); // 42.000 TRY/yıl
        fdUpdateSame.set("annualMaintenanceCost", "6000"); // + 6.000 = 48.000 TRY/yıl -> borçsuz net = 48.000 TRY (%40 ROI, 2.50 yıl!)
        fdUpdateSame.set("utilizationRate", "90");
        fdUpdateSame.set("usefulLifeMonths", "96"); // 8 yıl -> 257 amortisman = 15.000, vergi kalkanı = 3.750 TRY
        fdUpdateSame.set("snapshotYear", "2026");

        await expect(upsertMachineRoiParameterAction(fdUpdateSame)).rejects.toThrow(
          "NEXT_REDIRECT:/production/roi?result=makine-kaydedildi",
        );

        // Makine sayısı artmadı (aynı makine güncellendi!), 2025 ve 2026 iki ayrı dönem olarak korundu
        const assetCountAfterUpdate = (
          await ownerPool.query<{ n: number }>("select count(*)::int as n from public.machine_assets")
        ).rows[0]!.n;
        expect(assetCountAfterUpdate).toBe(2);

        const [machinesUpdated, capexUpdated, compUpdated] = await Promise.all([
          loadMachineRoi(ownerPool, { evaluationYear: 2026 }),
          loadCapexRoiSnapshots(ownerPool),
          loadMachineFinancingComparisons(ownerPool, { evaluationYear: 2026 }),
        ]);

        const cncUpdated = machinesUpdated.find((m) => m.machine_code === "CNC-01")!;
        expect(cncUpdated.revenue).toBe(96_000);
        expect(cncUpdated.cost).toBe(48_000);
        expect(cncUpdated.net).toBe(48_000);
        expect(cncUpdated.simple_roi_pct).toBe(40);
        expect(cncUpdated.payback_years).toBe(2.5);
        expect(cncUpdated.utilization_rate).toBe(0.9);
        expect(cncUpdated.useful_life_months).toBe(96);

        const cncCapex2026 = capexUpdated.find(
          (c) => c.machineCode === "CNC-01" && c.snapshotYear === 2026,
        )!;
        expect(cncCapex2026.annualDepreciationTry).toBe(15_000);
        expect(cncCapex2026.taxShieldAmountTry).toBe(3_750);

        const cncCompUpdated = compUpdated.comparisons.find((c) => c.machineCode === "CNC-01")!;
        // Borçsuz 48.000 TRY - 39.300 TRY finansman = +8.700 TRY borç sonrası pozitif net (%7.25 ROI, 13.79 yıl geri ödeme!)
        expect(cncCompUpdated.debtComparison.baseline.unleveredNetBenefitTry).toBe(48_000);
        expect(cncCompUpdated.debtComparison.candidate.leveredNetBenefitTry).toBe(8_700);
        expect(cncCompUpdated.debtComparison.candidate.leveredSimpleRoiPct).toBe(7.25);
        expect(cncCompUpdated.debtComparison.candidate.leveredPaybackYears).toBe(13.79);
        // 2025 -> 2026 karşılaştırması: 18.000 -> 48.000 TRY (+30.000 TRY, +25.00 puan ROI!)
        expect(cncCompUpdated.priorSnapshotYear).toBe(2025);
        expect(cncCompUpdated.priorYearComparison?.netBenefitDeltaTry).toBe(30_000);
        expect(cncCompUpdated.priorYearComparison?.simpleRoiPctDelta).toBe(25);

        // C) CAPEX Simülatörü (`simulateCapexRoiAction`) + Kenar durum makineleri (kısmi yıl, kursuz USD, dönem dışı ömrü dolmuş, net <= 0)
        const fdSim = new FormData();
        fdSim.set("backTo", "/production/roi");
        fdSim.set("machineName", "5 Eksen Otomasyon Hücresi F5.3");
        fdSim.set("machineCode", "AUTO-05");
        fdSim.set("purchaseDate", "2026-06-01"); // Kısmi yıl (7/12 aktif ay)
        fdSim.set("purchaseCostTry", "120000");
        fdSim.set("usefulLifeYears", "5");
        fdSim.set("discountRatePct", "25");
        fdSim.set("snapshotYear", "2026");
        fdSim.set("annualRevenueTry", "60000");
        fdSim.set("annualOperatingCostTry", "36000");
        fdSim.set("notes", "F5.3 CAPEX simülasyon kanıtı");

        await expect(simulateCapexRoiAction(fdSim)).rejects.toThrow(/NEXT_REDIRECT:\/production\/roi\?result=/);

        // Ömrü dolmuş dönem dışı makine + zarar eden (net <= 0 -> "Geri ödemiyor") makine + kursuz GBP makine ekle
        await upsertMachineRoiManual(
          ownerPool,
          {
            name: "Eski Torna 2018 (Ömrü Dolmuş)",
            machineCode: "OLD-18",
            purchaseDate: "2018-03-01",
            purchaseCost: 60_000,
            monthlyRevenue: 2_000,
            monthlyOperatingCost: 2_500, // Yıllık -6.000 TRY net -> Geri ödemiyor + dönem dışı!
            usefulLifeMonths: 60, // 2023'te doldu < 2026
            snapshotYear: 2026,
          },
          usersByRole.finance_manager.id,
        );
        await upsertMachineRoiManual(
          ownerPool,
          {
            name: "İthal Taşlama GBP (Kursuz)",
            machineCode: "GRD-GBP",
            currency: "GBP",
            purchaseDate: "2026-02-01",
            purchaseCost: 25_000,
            monthlyRevenue: 1_500,
            monthlyOperatingCost: 800,
            usefulLifeMonths: 120,
            snapshotYear: 2026,
          },
          usersByRole.finance_manager.id,
        );

        // D) Gerçek `/production/roi` Server Component SSR çıktısını (`RoiPage`) render et ve tüm göstergeleri doğrula!
        const pageElement = await RoiPage({
          searchParams: Promise.resolve({
            evalYear: "2026",
            compareMachineId: "CNC-01",
            altAnnualFinanceCostTry: "12000",
            altUsefulLifeYears: "6",
          }),
        });
        const html = renderToStaticMarkup(createElement("div", null, pageElement));

        // Etkileşim manifestosu (tests/interaction/manifest.ts) düğme ve çekmece etiketleri birebir korunmuş olmalı:
        expect(html).toContain("NPV / IRR Hesapla ve Kaydet");
        expect(html).toContain("+ Klasik makine / yıllık ROI kaydı ekle veya güncelle");
        expect(html).toContain("Makineyi kaydet");

        // G09, kısmi yıl, eksik veri, kursuz döviz, dönem dışı, geri ödemiyor ve aynı makine karşılaştırma kanıtları:
        expect(html).toContain("AWEA CNC İşleme Merkezi (G09)");
        expect(html).toContain("5 Eksen Otomasyon Hücresi F5.3");
        expect(html).toContain("Kısmi yıl (7/12 ay");
        expect(html).toContain("Eksik veri (aylik_gelir)");
        expect(html).toContain("Kur eksik (GBP)");
        expect(html).toContain("Dönem dışı");
        expect(html).toContain("Geri ödemiyor");
        expect(html).toContain("EUR → TRY TCMB kuruyla çevrildi");
        expect(html).toContain("roi-machine-comparison-table");
        expect(html).toContain("roi-whatif-comparison-banner");
        expect(html).toContain("2025 → 2026");
        expect(html).not.toContain("NaN");
        expect(html).not.toContain("Infinity");
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "3. 5-Rol Server Action RBAC + Gerçek PostgreSQL 16 RLS (SQLSTATE 42501) ve Çoklu Tüzel Kişilik (MAS-HQ vs MAS-SUB) İzolasyonu",
      async () => {
        await wipeDomainTables();

        // A) Server Action RBAC: viewer, finance_operator ve finance_approver `machine_assets` (`reference`) yazamaz!
        for (const deniedRole of ["viewer", "finance_operator", "finance_approver"] as const) {
          expect(can(deniedRole, "machine_assets", "insert")).toBe(false);
          mockedSessionUser = usersByRole[deniedRole];

          const fd = new FormData();
          fd.set("name", `Yetkisiz Makine ${deniedRole}`);
          fd.set("purchaseCost", "100000");
          await expect(upsertMachineRoiParameterAction(fd)).rejects.toMatchObject({
            code: "FORBIDDEN",
          });

          const fdCapex = new FormData();
          fdCapex.set("machineName", `Yetkisiz CAPEX ${deniedRole}`);
          fdCapex.set("purchaseCostTry", "100000");
          fdCapex.set("annualRevenueTry", "40000");
          fdCapex.set("annualOperatingCostTry", "20000");
          await expect(simulateCapexRoiAction(fdCapex)).rejects.toMatchObject({
            code: "FORBIDDEN",
          });
        }
        const countAfterDenied = (
          await ownerPool.query<{ n: number }>("select count(*)::int as n from public.machine_assets")
        ).rows[0]!.n;
        expect(countAfterDenied).toBe(0);

        // B) Gerçek PostgreSQL 16 RLS (`SET LOCAL ROLE mas_radar_*`):
        //    - viewer, finance_operator, finance_approver -> `machine_assets` INSERT = 42501
        for (const deniedDbRole of ["viewer", "finance_operator", "finance_approver"] as const) {
          await expect(
            withRoleScopedPool(
              ownerPool,
              { role: deniedDbRole, userId: usersByRole[deniedDbRole].id, legalEntityId: hqEntityId },
              (scoped) =>
                scoped.query(
                  `insert into public.machine_assets (name, purchase_cost) values ($1, 50000)`,
                  [`RLS-DENIED-${deniedDbRole}`],
                ),
            ),
          ).rejects.toMatchObject({ code: "42501" });
        }

        //    - viewer & finance_approver -> `finance_cost_allocations` (`operational`) INSERT = 42501
        const seedLoanId = (
          await ownerPool.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, total_finance_cost, status, legal_entity_id)
             values ('HQ Kredi RLS', 300000, 'TRY', 60000, 'active', $1)
             returning id::text as id`,
            [hqEntityId],
          )
        ).rows[0]!.id;
        const seedCapId = (
          await ownerPool.query<{ id: string }>(
            `insert into public.capacity_models (name, scenario_type, monthly_minutes)
             values ('HQ Kapasite RLS', 'normal', 600)
             returning id::text as id`,
          )
        ).rows[0]!.id;
        await ownerPool.query(
          `insert into public.machine_minute_allocations (capacity_model_id, operation_type, machine_count, demand_minutes, available_minutes)
           values ($1, 'total', 2, 450, 600)`,
          [seedCapId],
        );

        for (const readOnlyRole of ["viewer", "finance_approver"] as const) {
          await expect(
            withRoleScopedPool(
              ownerPool,
              { role: readOnlyRole, userId: usersByRole[readOnlyRole].id, legalEntityId: hqEntityId },
              (scoped) =>
                scoped.query(
                  `insert into public.finance_cost_allocations
                     (loan_id, capacity_model_id, operation_type, allocation_basis, total_finance_cost, allocated_finance_cost)
                   values ($1, $2, 'total', 'demand_minutes', 60000, 60000)`,
                  [seedLoanId, seedCapId],
                ),
            ),
          ).rejects.toMatchObject({ code: "42501" });
        }

        //    - finance_operator -> `finance_cost_allocations` INSERT/UPDATE izinli,
        //      DELETE politikası olmadığından PG16 RLS USING filtresi `rowCount === 0` döndürür ve satırı korur!
        await withRoleScopedPool(
          ownerPool,
          {
            role: "finance_operator",
            userId: usersByRole.finance_operator.id,
            legalEntityId: hqEntityId,
          },
          async (scoped) => {
            await scoped.query(
              `insert into public.finance_cost_allocations
                 (loan_id, capacity_model_id, operation_type, allocation_basis, total_finance_cost, allocated_finance_cost)
               values ($1, $2, 'total', 'demand_minutes', 60000, 60000)`,
              [seedLoanId, seedCapId],
            );
          },
        );
        const blockedOpDelete = await withRoleScopedPool(
          ownerPool,
          {
            role: "finance_operator",
            userId: usersByRole.finance_operator.id,
            legalEntityId: hqEntityId,
          },
          (scoped) =>
            scoped.query(`delete from public.finance_cost_allocations where loan_id = $1`, [
              seedLoanId,
            ]),
        );
        expect(blockedOpDelete.rowCount).toBe(0);
        const preservedAfterBlockedDelete = await ownerPool.query<{ n: number }>(
          `select count(*)::int as n from public.finance_cost_allocations where loan_id = $1`,
          [seedLoanId],
        );
        expect(preservedAfterBlockedDelete.rows[0]!.n).toBe(1);

        //    - Çapraz tüzel kişilik yazımı (`MAS-HQ` oturumunda `MAS-SUB` tüzel kişiliğine yazma) = SQLSTATE 42501!
        await expect(
          withRoleScopedPool(
            ownerPool,
            {
              role: "finance_manager",
              userId: usersByRole.finance_manager.id,
              legalEntityId: hqEntityId,
            },
            (scoped) =>
              scoped.query(
                `insert into public.loans (name, principal, currency, total_finance_cost, status, legal_entity_id)
                 values ('Çapraz Entity Sızma Denemesi', 50000, 'TRY', 5000, 'active', $1)`,
                [subEntityId],
              ),
          ),
        ).rejects.toMatchObject({ code: "42501" });

        // C) RESTRICTIVE Tüzel Kişilik İzolasyonu (`loans` -> `loadFinanceCostAllocations`):
        //    MAS-SUB altında 36.000 TRY finansman maliyetli ayrı bir kredi oluştur ve tahsis et;
        //    MAS-HQ kapsamındaki oturum yalnız 60.000 TRY HQ kredisini görür, MAS-SUB verisi sızmaz!
        const subLoanId = (
          await ownerPool.query<{ id: string }>(
            `insert into public.loans (name, principal, currency, total_finance_cost, status, legal_entity_id)
             values ('SUB Kredi İzole', 180000, 'TRY', 36000, 'active', $1)
             returning id::text as id`,
            [subEntityId],
          )
        ).rows[0]!.id;
        await ownerPool.query(
          `insert into public.finance_cost_allocations
             (loan_id, capacity_model_id, operation_type, allocation_basis, total_finance_cost, allocated_finance_cost)
           values ($1, $2, 'total', 'demand_minutes', 36000, 36000)`,
          [subLoanId, seedCapId],
        );

        const hqVisibleAllocations = await withRoleScopedPool(
          ownerPool,
          { role: "finance_manager", userId: usersByRole.finance_manager.id, legalEntityId: hqEntityId },
          (scoped) => loadFinanceCostAllocations(scoped, { evaluationYear: 2026 }),
        );
        expect(hqVisibleAllocations.map((a) => a.loan_name)).toEqual(["HQ Kredi RLS"]);

        const subVisibleAllocations = await withRoleScopedPool(
          ownerPool,
          { role: "finance_manager", userId: usersByRole.finance_manager.id, legalEntityId: subEntityId },
          (scoped) => loadFinanceCostAllocations(scoped, { evaluationYear: 2026 }),
        );
        expect(subVisibleAllocations.map((a) => a.loan_name)).toEqual(["SUB Kredi İzole"]);

        // Route erişim kontrolü: 5 rol de /production/roi ekranını salt-okunur görebilir,
        // yalnız finance_manager ve admin düzenleme formlarını görür.
        for (const r of APP_ROLES) {
          expect(canSeeRoute(r, "/production/roi")).toBe(true);
        }
        mockedSessionUser = usersByRole.viewer;
        const viewerHtml = renderToStaticMarkup(
          createElement("div", null, await RoiPage({ searchParams: Promise.resolve({}) })),
        );
        expect(viewerHtml).not.toContain("NPV / IRR Hesapla ve Kaydet");
        expect(viewerHtml).not.toContain("Makineyi kaydet");
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
