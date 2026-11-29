/**
 * F5.2 · Maliyet ve Kârlılık — Kanonik Uçtan Uca Doğrulama Test Paketi
 * (`G08` + `G10` Storno + TDHP `7xx` Fiili Köprü + Kuruş Dağıtım Korunumu + TCMB Döviz Kalkanı +
 *  Ürün/Proje/Cari/Merkez/Parça Kârlılığı + `BLANK != ZERO` + Grafik/Tablo/Dışa Aktarım Birebirliği +
 *  5-Rol RBAC/RLS & Çoklu Tüzel Kişilik İzolasyonu)
 *
 * Güvenlik Kuralı: Yalnız harcanabilir sentetik veritabanına (`isDisposableDatabaseName === true`, `mas_radar_f52_verify`)
 * bağlanır; `mas_radar_dev` canlı veritabanına KESİNLİKLE bağlanmaz.
 */

import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, can, canSeeRoute, type AppRole } from "@/lib/authz/matrix";

const mockRevalidatePath = vi.fn();
const mockRedirect = vi.fn((targetUrl: string): never => {
  const err = new Error(`NEXT_REDIRECT:${targetUrl}`) as Error & { redirectUrl: string };
  err.redirectUrl = targetUrl;
  throw err;
});

let mockedSessionUser: SessionUser | null | undefined = undefined;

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
    if (mockedSessionUser !== undefined) {
      return mockedSessionUser;
    }
    return actual.getRequestUser();
  };

  const requireSession: typeof actual.requireSession = async (options) => {
    const user = await getRequestUser();
    if (!user) {
      return mockRedirect("/login");
    }
    const allowPending = Boolean(
      options?.allowMustChangePassword || options?.allowPasswordChangePending,
    );
    if (user.mustChangePassword && !allowPending) {
      return mockRedirect("/change-password");
    }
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

  const requireApiSession: typeof actual.requireApiSession = async () => {
    const user = await getRequestUser();
    if (!user) return null;
    if (user.mustChangePassword) {
      throw new DomErr(
        "PASSWORD_CHANGE_REQUIRED",
        "Devam etmeden önce şifrenizi değiştirmeniz gerekiyor.",
      );
    }
    return user;
  };

  return {
    ...actual,
    getRequestUser,
    requireSession,
    requireActionPermission,
    requireApiSession,
  };
});

import { updateAllocationRuleAction } from "@/app/(dashboard)/finance/profitability/actions";
import {
  recalculateProfitabilityAction,
  toggleCustomerRateCardAction,
  upsertCatalogProductAction,
  upsertCostModelItemAction,
  upsertCustomerRateCardAction,
  upsertOperationRatesAction,
  upsertProductionPartAction,
} from "@/app/(dashboard)/production/actions";
import { POST as exportAnalyticsPost } from "@/app/api/analytics/export/route";
import { rowsToCsv, toXlsxBuffer } from "@/lib/analytics/export";
import { profitabilityModel } from "@/lib/analytics/models";
import {
  loadAllocationRules,
  loadCostCenterProfitability,
  loadOverheadPoolAndInventorySnapshot,
  loadPartyProfitability,
  loadProductProfitability,
  loadProfitabilityRecomputed,
  loadProjectProfitability,
} from "@/lib/costing/engine";
import {
  allocate,
  allocateCostCenterOverhead,
  allocationTotal,
  profitability,
} from "@/lib/costing/rules";
import { createCounterparty } from "@/lib/counterparties/engine";
import { getPool, runAsUser } from "@/lib/db";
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
import {
  confirmImport,
  previewImport,
  sha256Hex,
  verifyPreviewCommitParity,
} from "@/lib/importers/v2/service";
import { changeInvoiceStatus, createInvoice } from "@/lib/invoices/engine";
import {
  postManualManagementAdjustment,
  reverseManagementEntry,
} from "@/lib/ledger/posting-engine";
import { postPeriodClosing } from "@/lib/ledger/reports";
import {
  buildPartProfitabilityDataset,
  computeActualCostBridge,
  fmtTlPerMin,
  loadActualCostBridge,
  type CostModelBridgeInput,
} from "@/lib/production/actual-cost-bridge";
import {
  calculatePartProfitability,
  loadCatalogProducts,
  loadCostBreakdown,
  loadCostModels,
  loadPartProfitability,
  upsertCostModelManual,
  upsertOperationRatesManual,
  upsertProductionPartManual,
} from "@/lib/production/engine";
import {
  addBomLineAndUpsertHeader,
  upsertCustomerRateCard,
  upsertInventoryItem,
} from "@/lib/production/erp-lite";
import {
  breakEvenTLPerMin,
  compareScenarios,
  effectiveMinutes,
  partProfitability,
} from "@/lib/production/rules";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  oraCapacityAndUnitCost,
  oraDoubleEntryAndStorno,
} from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BAĞIMSIZ SAF `BigInt` KURUŞ VE RASYONEL TEST ORACLE'I (`src/lib/**` ARİTMETİĞİNDEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_100 = BigInt(100);

function oraParseKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = (fracRaw + "00").slice(0, 2);
  const abs = BigInt(whole) * BI_100 + BigInt(frac);
  return neg ? -abs : abs;
}

function oraKurusToTry(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = abs % BI_100;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

/** `num / den` rasyonel değerini `scale` (örn. 1 = tam sayı, 100 = 2 dp) ile half-up yuvarlar. */
function oraDivHalfUp(num: bigint, den: bigint, scale: bigint): bigint {
  if (den === BI_0) throw new Error("Oracle: zero denominator");
  const neg = (num < BI_0) !== (den < BI_0);
  const a = (num < BI_0 ? -num : num) * scale;
  const b = den < BI_0 ? -den : den;
  const q = a / b;
  const r = a % b;
  const rounded = r * BI_2 >= b ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

function oraScaledToNumber(val: bigint, decimals: number): number {
  const scale = BigInt(10 ** decimals);
  const neg = val < BI_0;
  const abs = neg ? -val : val;
  const whole = abs / scale;
  const frac = abs % scale;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(decimals, "0")}`);
}

/**
 * Bağımsız Hamilton (en büyük kalan) kuruş dağıtım oracle'ı:
 * `SUM(amountKurus) === poolKurus` değişmezini kuruş hassasiyetinde (`0` kuruş fark) garanti eder.
 */
function oraHamiltonAllocateKurus(
  poolKurus: bigint,
  targets: ReadonlyArray<{ id: string; weightScaled: bigint }>,
): Array<{ id: string; kurus: bigint; tryAmount: number }> {
  if (poolKurus <= BI_0 || targets.length === 0) {
    return targets.map((t) => ({ id: t.id, kurus: BI_0, tryAmount: 0 }));
  }
  const clean = targets.map((t) => ({
    id: t.id,
    w: t.weightScaled > BI_0 ? t.weightScaled : BI_0,
  }));
  let sumW = BI_0;
  for (const c of clean) sumW += c.w;
  if (sumW <= BI_0) return [];

  const ordered = [...clean].sort((a, b) =>
    b.w > a.w ? 1 : b.w < a.w ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  const items = ordered.map((o) => {
    const prod = poolKurus * o.w;
    const floorK = prod / sumW;
    const rem = prod % sumW;
    return { id: o.id, w: o.w, kurus: floorK, rem };
  });

  let distributed = BI_0;
  for (const it of items) distributed += it.kurus;
  const leftover = Number(poolKurus - distributed);

  const byRem = [...items].sort((a, b) =>
    b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : b.w > a.w ? 1 : b.w < a.w ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  for (let i = 0; i < leftover; i++) {
    byRem[i % byRem.length]!.kurus += BI_1;
  }

  let checkSum = BI_0;
  for (const it of items) checkSum += it.kurus;
  if (checkSum !== poolKurus) {
    throw new Error(`Oracle conservation failure: ${checkSum} !== ${poolKurus}`);
  }

  return items.map((it) => ({
    id: it.id,
    kurus: it.kurus,
    tryAmount: oraKurusToTry(it.kurus),
  }));
}

interface OraLedger7xxEntry {
  id: string;
  periodMonth: string; // YYYY-MM-01
  sourceType: string;
  status: "draft" | "provisional_fx" | "posted" | "reversed";
  lines: ReadonlyArray<{
    rootCode: string;
    ebitdaBucket: "cogs" | "opex" | "da_addback" | "financing" | "balance_sheet" | "revenue";
    debitKurus: bigint;
    creditKurus: bigint;
    costCenterId?: string | null;
  }>;
}

/**
 * Bağımsız TDHP `7xx` Yönetim Defteri -> Fiili Dakika Başabaş Oracle'ı.
 * `status in ('posted','reversed')` ve `sourceType !== 'period_closing'` kurallarını saf `BigInt` ile uygular:
 * - `abcShopFloorTlPerMin = (720 + 730 + D&A) / effectiveMinutes` (2 dp half-up)
 * - `actualCashBreakEvenTlPerMin = (710 + 720 + 730 + OPEX) / effectiveMinutes` (2 dp half-up)
 * - `actualFullBreakEvenTlPerMin = (710 + 720 + 730 + OPEX + D&A) / effectiveMinutes` (2 dp half-up)
 * - `financing780TlPerMin = 780 / effectiveMinutes` (ayrı raporlanır, başabaşa katılmaz)
 */
function oraCompute7xxBridgeFromEntries(params: {
  entries: ReadonlyArray<OraLedger7xxEntry>;
  effectiveMinutes: number;
  bookBreakEvenTlPerMin: number;
}) {
  const byMonth = new Map<
    string,
    {
      prodK: bigint;
      dm710K: bigint;
      shop720_730K: bigint;
      opexK: bigint;
      daK: bigint;
      fin780K: bigint;
      unallocatedIndirectK: bigint;
      postedNonReversalCount: number;
    }
  >();

  for (const e of params.entries) {
    if (e.status !== "posted" && e.status !== "reversed") continue;
    if (e.sourceType === "period_closing") continue;

    let bucket = byMonth.get(e.periodMonth);
    if (!bucket) {
      bucket = {
        prodK: BI_0,
        dm710K: BI_0,
        shop720_730K: BI_0,
        opexK: BI_0,
        daK: BI_0,
        fin780K: BI_0,
        unallocatedIndirectK: BI_0,
        postedNonReversalCount: 0,
      };
      byMonth.set(e.periodMonth, bucket);
    }
    if (e.status === "posted" && e.sourceType !== "reversal") {
      bucket.postedNonReversalCount += 1;
    }

    for (const l of e.lines) {
      const netK = l.debitKurus - l.creditKurus;
      if (l.rootCode.startsWith("7")) {
        if (l.ebitdaBucket === "cogs") {
          bucket.prodK += netK;
          if (l.rootCode === "710" || l.rootCode === "711") {
            bucket.dm710K += netK;
          } else {
            bucket.shop720_730K += netK;
          }
        } else if (l.ebitdaBucket === "opex") {
          bucket.opexK += netK;
        } else if (l.ebitdaBucket === "da_addback") {
          bucket.daK += netK;
        } else if (l.ebitdaBucket === "financing") {
          bucket.fin780K += netK;
        }

        if (
          !l.costCenterId &&
          (l.rootCode === "730" || l.rootCode === "760" || l.rootCode === "770")
        ) {
          bucket.unallocatedIndirectK += netK;
        }
      }
    }
  }

  const activeMonths = [...byMonth.entries()]
    .filter(
      ([, m]) =>
        m.postedNonReversalCount > 0 &&
        (m.prodK > BI_0 || m.opexK > BI_0 || m.daK > BI_0 || m.fin780K > BI_0),
    )
    .map(([, m]) => m);

  const monthCount = BigInt(activeMonths.length);
  if (monthCount === BI_0 || params.effectiveMinutes <= 0) {
    return null;
  }

  let sumProdK = BI_0;
  let sumDmK = BI_0;
  let sumShopK = BI_0;
  let sumOpexK = BI_0;
  let sumDaK = BI_0;
  let sumFinK = BI_0;
  let sumUnallocPoolK = BI_0;

  for (const m of activeMonths) {
    sumProdK += m.prodK;
    sumDmK += m.dm710K;
    sumShopK += m.shop720_730K;
    sumOpexK += m.opexK;
    sumDaK += m.daK;
    sumFinK += m.fin780K;
    sumUnallocPoolK += m.unallocatedIndirectK;
  }

  // `effMinScaled = effectiveMinutes * 100` => `sumKurus / (monthCount * effMinScaled)` tam TL/dk rasyonel değeridir;
  // `BI_100` ile çarpıp half-up böldüğümüzde 2 ondalık kuruş/dk verir.
  const effMinScaled = BigInt(Math.round(params.effectiveMinutes * 100));
  const denRate = monthCount * effMinScaled;

  const abcShop2 = oraDivHalfUp(sumShopK + sumDaK, denRate, BI_100);
  const cashBe2 = oraDivHalfUp(sumProdK + sumOpexK, denRate, BI_100);
  const fullBe2 = oraDivHalfUp(sumProdK + sumOpexK + sumDaK, denRate, BI_100);
  const finBe2 = oraDivHalfUp(sumFinK, denRate, BI_100);

  const bookBe2 = BigInt(Math.round(params.bookBreakEvenTlPerMin * 100));
  const drift2 = fullBe2 - bookBe2;
  const driftPct2 = bookBe2 > BI_0 ? oraDivHalfUp(drift2 * BI_100, bookBe2, BI_100) : null;

  return {
    avgProdTry: oraScaledToNumber(oraDivHalfUp(sumProdK, monthCount, BI_1), 2),
    avgDm710Try: oraScaledToNumber(oraDivHalfUp(sumDmK, monthCount, BI_1), 2),
    avgShop720_730Try: oraScaledToNumber(oraDivHalfUp(sumShopK, monthCount, BI_1), 2),
    avgOpexExclDaTry: oraScaledToNumber(oraDivHalfUp(sumOpexK, monthCount, BI_1), 2),
    avgOperatingExclDaTry: oraScaledToNumber(oraDivHalfUp(sumProdK + sumOpexK, monthCount, BI_1), 2),
    avgDaTry: oraScaledToNumber(oraDivHalfUp(sumDaK, monthCount, BI_1), 2),
    avgFullInclDaTry: oraScaledToNumber(oraDivHalfUp(sumProdK + sumOpexK + sumDaK, monthCount, BI_1), 2),
    avgFin780Try: oraScaledToNumber(oraDivHalfUp(sumFinK, monthCount, BI_1), 2),
    unallocatedIndirectPoolTry: oraKurusToTry(sumUnallocPoolK),
    abcShopFloorTlPerMin: oraScaledToNumber(abcShop2, 2),
    actualCashBreakEvenTlPerMin: oraScaledToNumber(cashBe2, 2),
    actualFullBreakEvenTlPerMin: oraScaledToNumber(fullBe2, 2),
    financing780TlPerMin: oraScaledToNumber(finBe2, 2),
    rateDriftTlPerMin: oraScaledToNumber(drift2, 2),
    rateDriftPct: driftPct2 !== null ? oraScaledToNumber(driftPct2, 2) : null,
  };
}

function resolveDisposableVerifyDbUrl(): string | null {
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  if (/\/mas_radar_dev(\?|$)/i.test(rawDb) || /\/mas_radar_dev(\?|$)/i.test(rawMig)) {
    return null;
  }
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (!isDisposableDatabaseName(databaseNameFromUrl(candidate))) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) {
      return null;
    }
  }
  return candidate;
}

const DISPOSABLE_DB_URL = resolveDisposableVerifyDbUrl();
const describePg = DISPOSABLE_DB_URL ? describe : describe.skip;
const PG_TEST_TIMEOUT_MS = Math.max(SUBPROCESS_TEST_TIMEOUT_MS, 240_000);

async function buildScopedV2Buffer(
  sheetsData: Record<string, Array<Record<string, unknown>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const readme = wb.addWorksheet(README_SHEET);
  readme.addRow(["MAS Nakit Radar — F5.2 Maliyet ve Kârlılık Doğrulama Şablonu"]);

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

function expectRedirectUrl(err: unknown): URL {
  expect(err).toBeInstanceOf(Error);
  const redirectUrl = (err as { redirectUrl?: string }).redirectUrl;
  expect(redirectUrl, `Expected NEXT_REDIRECT error, got: ${(err as Error).message}`).toBeDefined();
  return new URL(redirectUrl!, "http://localhost");
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf Deterministik Oracle Mutabakatı, Kuruş Korunumu, BLANK != ZERO, Grafik/Dışa Aktarım
 *           ve 5-Rol Server Action RBAC Kapısı (Bellek-İçi)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F5.2 · Bağımsız Kuruş Oracle'ı, Gider Dağıtım Korunumu, BLANK != ZERO ve Grafik/Dışa Aktarım Birebirliği", () => {
  beforeEach(() => {
    mockedSessionUser = undefined;
    mockRevalidatePath.mockClear();
    mockRedirect.mockClear();
  });

  it("G08 kitabi başabaş (15,0000 TRY/dk normal vs 13,3333 TRY/dk mesai) ve senaryo karşılaştırmasını bağımsız oracle ile doğrular", () => {
    const effNormal = effectiveMinutes(1, 1200, 0.5); // 1 tezgâh * 1200 dk * 0.5 = 600 dk
    const effOvertime = effectiveMinutes(1, 1680, 0.5); // 1 tezgâh * 1680 dk * 0.5 = 840 dk
    expect(effNormal).toBe(600);
    expect(effOvertime).toBe(840);

    const beNormal = breakEvenTLPerMin(9000, effNormal);
    const beOvertime = breakEvenTLPerMin(11200, effOvertime);
    expect(beNormal).toBe(15);
    expect(beOvertime).toBe(13.3333);

    const cmp = compareScenarios(
      {
        scenario: "normal",
        effMinutes: effNormal,
        monthlyCost: 9000,
        breakEvenTLPerMin: beNormal,
        efficiency: 0.5,
      },
      {
        scenario: "overtime",
        effMinutes: effOvertime,
        monthlyCost: 11200,
        breakEvenTLPerMin: beOvertime,
        efficiency: 0.5,
      },
    );
    expect(cmp).toEqual({
      minutesDelta: 240,
      costDelta: 2200,
      breakEvenDelta: -1.6667,
      verdict: "mesaili_iyilestiriyor",
    });

    // Efektif dakika 0 ise başabaş asla 0 veya Infinity olmaz -> null (BLANK != ZERO)
    expect(breakEvenTLPerMin(9000, 0)).toBeNull();
  });

  it("Toplam gider dağıtımı tüm sürücülerde (revenue_share, direct_cost, machine_minutes, equal_split, headcount, fixed_percent) kaynakla kuruşu kuruşuna eşittir", () => {
    const centers = [
      {
        costCenterId: "cc-1-torna",
        code: "CC-TORNA",
        name: "CNC Torna Merkezi",
        revenue: 120000,
        directCost: 70000,
        margin: 50000,
        marginRate: 0.4167,
        machineMinutes: 1850,
        headcount: 5,
      },
      {
        costCenterId: "cc-2-freze",
        code: "CC-FREZE",
        name: "5 Eksen Freze Merkezi",
        revenue: 80000,
        directCost: 55000,
        margin: 25000,
        marginRate: 0.3125,
        machineMinutes: 1420,
        headcount: 4,
      },
      {
        costCenterId: "cc-3-kalite",
        code: "CC-KALITE",
        name: "Kalite & CMM (Fiyatsız)",
        revenue: null, // BLANK != ZERO: geliri bilinmeyen merkez
        directCost: 15000,
        margin: null,
        marginRate: null,
        machineMinutes: 330,
        headcount: 2,
      },
    ];

    // 1) 100,00 TRY eşit bölüşüm (33,34 + 33,33 + 33,33 = 100,00 TRY) -> Bağımsız BigInt oracle mutabakatı
    const eq100 = allocateCostCenterOverhead(100, centers, { basis: "equal_split" });
    const oraEq100 = oraHamiltonAllocateKurus(BigInt(10000), [
      { id: "cc-1-torna", weightScaled: BigInt(10000) },
      { id: "cc-2-freze", weightScaled: BigInt(10000) },
      { id: "cc-3-kalite", weightScaled: BigInt(10000) },
    ]);
    expect(eq100.allocatedTotalTry).toBe(100);
    expect(eq100.rows.map((r) => ({ id: r.costCenterId, amt: r.allocatedOverhead }))).toEqual(
      oraEq100.map((o) => ({ id: o.id, amt: o.tryAmount })),
    );
    // BLANK != ZERO: margin=null olan CC-KALITE pay alır fakat fullMargin ve fullMarginRate uydurulmaz (null kalır)!
    const kaliteRow = eq100.rows.find((r) => r.costCenterId === "cc-3-kalite")!;
    expect(kaliteRow.allocatedOverhead).toBe(33.33);
    expect(kaliteRow.fullCost).toBe(15033.33);
    expect(kaliteRow.fullMargin).toBeNull();
    expect(kaliteRow.fullMarginRate).toBeNull();

    // 2) Tüm dağıtım anahtarları altında bölünemeyen 1.000,01 TRY havuz için 0,00 kuruş kayıp kontrolü
    for (const basis of [
      "revenue_share",
      "direct_cost",
      "machine_minutes",
      "equal_split",
      "headcount",
      "fixed_percent",
    ] as const) {
      const dist = allocateCostCenterOverhead(1000.01, centers, {
        basis,
        fixedPercent: basis === "fixed_percent" ? 0.25 : null,
      });
      expect(dist.allocatedTotalTry).toBe(1000.01);
      const sumKurus = dist.rows.reduce(
        (acc, r) => acc + oraParseKurus(r.allocatedOverhead),
        BI_0,
      );
      expect(sumKurus).toBe(BigInt(100001));
      for (const r of dist.rows) {
        expect(r.allocatedOverhead).toBeGreaterThanOrEqual(0);
      }
    }

    // 3) Merkez bazlı sabit yüzde ağırlıkları (%50 / %30 / %20) ve alt-kuruş (0,04 TRY / 8 hedef) kenar durumu
    const perCenterPct = allocateCostCenterOverhead(100, centers, {
      basis: "fixed_percent",
      centerRules: [
        { costCenterId: "cc-1-torna", allocationBasis: "fixed_percent", fixedPercent: 0.5, isActive: true },
        { costCenterId: "cc-2-freze", allocationBasis: "fixed_percent", fixedPercent: 0.3, isActive: true },
        { costCenterId: "cc-3-kalite", allocationBasis: "fixed_percent", fixedPercent: 0.2, isActive: true },
      ],
    });
    expect(perCenterPct.allocatedTotalTry).toBe(100);
    expect(perCenterPct.rows.map((r) => r.allocatedOverhead)).toEqual([50, 30, 20]);

    const subCentTargets = Array.from({ length: 8 }, (_, idx) => ({
      id: `t-${idx + 1}`,
      label: `Hedef ${idx + 1}`,
      driver: 0.125,
    }));
    const subCentShares = allocate(0.04, subCentTargets);
    expect(allocationTotal(subCentShares)).toBe(0.04);
    expect(subCentShares.every((s) => s.amount >= 0)).toBe(true);
    expect(subCentShares.filter((s) => s.amount === 0.01)).toHaveLength(4);
    expect(subCentShares.filter((s) => s.amount === 0)).toHaveLength(4);
  });

  it("BLANK != ZERO (tüm satırlar null iken totalMarginTry = null, gerçek 0 başabaşta = 0) ve Grafik / Tablo / CSV / XLSX fiili-tahmini-senaryo birebirliğini doğrular", async () => {
    const costModels: CostModelBridgeInput[] = [
      {
        id: "cm-normal",
        name: "Standart Normal",
        scenario: "normal",
        monthlyCost: 9000,
        effectiveMinutes: 600,
        breakEven: 15,
        akonFreze: null,
        akonTorna: null,
        workbookId: null,
      },
      {
        id: "cm-overtime",
        name: "Fazla Mesai",
        scenario: "overtime",
        monthlyCost: 11200,
        effectiveMinutes: 840,
        breakEven: 13.3333,
        akonFreze: null,
        akonTorna: null,
        workbookId: null,
      },
    ];

    const bridge = computeActualCostBridge({
      monthlyLedger7xx: [
        {
          periodMonth: "2026-10-01",
          production710_730Try: 9000,
          directMaterial710Try: 1800,
          shopFloor720_730Try: 7200,
          opex760_770ExclDaTry: 3000,
          depreciationDaTry: 1500,
          financing780Try: 900,
          postedEntryCount: 3,
        },
      ],
      costModels,
      parts: [
        {
          id: "part-1",
          code: "MAS-FL-100",
          name: "Hidrolik Flanş",
          quantity: 30,
          tornaMinutesPerUnit: 6,
          frezeMinutesPerUnit: 4,
          otherOperationMinutesPerUnit: 0,
          unitMaterialCostTry: null,
          revenue: 6000, // Kitabi maliyet: 300 dk * 15 = 4.500 (+1.500 kâr); Fiili tam: 300 dk * 22.5 = 6.750 (-750 zarar!)
        },
        {
          id: "part-2",
          code: "MAS-KP-300",
          name: "Süresi Boş Kapak",
          quantity: 50,
          tornaMinutesPerUnit: null,
          frezeMinutesPerUnit: null,
          otherOperationMinutesPerUnit: null,
          unitMaterialCostTry: null,
          revenue: null, // Satış fiyatı da boş!
        },
      ],
    });

    expect(bridge.status).toBe("ready");
    expect(bridge.actualFullBreakEvenTlPerMin).toBe(22.5); // (9000 + 3000 + 1500) / 600 = 22.50 TL/dk
    expect(bridge.hiddenErosionPartCount).toBe(1);

    const storedNormalRows = [
      {
        part_id: "part-1",
        part_code: "MAS-FL-100",
        part_name: "Hidrolik Flanş",
        quantity: 30,
        currency: "TRY",
        unit_sale_price: 200,
        cost_model_id: "cm-normal",
        scenario_type: "normal",
        cost: 4500,
        revenue: 6000,
        margin: 1500,
        margin_rate: 0.25,
        confidence: "estimated",
        missing_operation_time: false,
      },
      {
        part_id: "part-2",
        part_code: "MAS-KP-300",
        part_name: "Süresi Boş Kapak",
        quantity: 50,
        currency: "TRY",
        unit_sale_price: null, // BLANK != ZERO: fiyatsız ve süresiz parça
        cost_model_id: "cm-normal",
        scenario_type: "normal",
        cost: null,
        revenue: null,
        margin: null,
        margin_rate: null,
        confidence: "needs_review",
        missing_operation_time: true,
      },
    ];

    // A) Tahmini (Kitabi Model · normal) veri seti, grafik ve dışa aktarım
    const dsEstimated = buildPartProfitabilityDataset({
      storedRows: storedNormalRows,
      bridge,
      costModels,
      activeModelId: "cm-normal",
      basis: "estimated",
    });
    expect(dsEstimated.basis).toBe("estimated");
    expect(dsEstimated.scenario).toBe("normal");
    expect(dsEstimated.totalMarginTry).toBe(1500);
    expect(dsEstimated.lossPartCount).toBe(0);
    expect(dsEstimated.chartSourceLabel).toBe("Tahmini (Kitabi Model) · Senaryo: normal");

    // B) Fiili (7xx Yönetim Defteri · normal) veri seti, grafik ve dışa aktarım
    const dsActual = buildPartProfitabilityDataset({
      storedRows: storedNormalRows,
      bridge,
      costModels,
      activeModelId: "cm-normal",
      basis: "actual",
    });
    expect(dsActual.basis).toBe("actual");
    expect(dsActual.scenario).toBe("normal");
    expect(dsActual.totalMarginTry).toBe(-750); // 6.000 - 6.750 = -750 TL!
    expect(dsActual.lossPartCount).toBe(1);
    expect(dsActual.chartSourceLabel).toBe("Fiili (7xx Yönetim Defteri) · Senaryo: normal");

    // C) Fiili (7xx Yönetim Defteri · overtime) senaryo geçişi: 13.500 / 840 = 16.07 TL/dk -> 300 * 16.07 = 4.821 -> marj +1.179 TL
    const dsActualOvertime = buildPartProfitabilityDataset({
      storedRows: storedNormalRows.map((r) => ({ ...r, cost_model_id: "cm-overtime", scenario_type: "overtime" })),
      bridge,
      costModels,
      activeModelId: "cm-overtime",
      basis: "actual",
    });
    expect(dsActualOvertime.scenario).toBe("overtime");
    expect(dsActualOvertime.totalMarginTry).toBe(1179);
    expect(dsActualOvertime.chartSourceLabel).toBe("Fiili (7xx Yönetim Defteri) · Senaryo: overtime");

    // D) Grafik (profitabilityModel), CSV ve XLSX birebirlik + null birim fiyatın -1 veya 0 olmaması
    const chartEst = profitabilityModel(dsEstimated.rows, "2026-11-28");
    const chartAct = profitabilityModel(dsActual.rows, "2026-11-28");
    expect(chartEst.series[0]!.points.find((p) => p.key === "MAS-FL-100")?.value).toBe(0.25);
    expect(chartEst.series[0]!.points.find((p) => p.key === "MAS-KP-300")?.value).toBeNull();
    expect(chartAct.series[0]!.points.find((p) => p.key === "MAS-FL-100")?.value).toBe(-0.125);
    expect(chartAct.series[0]!.points.find((p) => p.key === "MAS-KP-300")?.value).toBeNull();

    const csvAct = rowsToCsv(dsActual.exportSheetRows);
    expect(csvAct).toContain("Fiili (7xx Defter) · normal");
    expect(csvAct).toContain("-750");
    expect(csvAct).toContain("MAS-KP-300 · Süresi Boş Kapak;Fiili (7xx Defter) · normal;;;;;;;needs_review");
    expect(csvAct).not.toContain(";-1;"); // Eski `unit_sale_price ?? -1` hatası kesin olarak kapalı!

    const xlsxBuf = await toXlsxBuffer([
      { name: "Parça Kârlılık", rows: dsActual.exportSheetRows },
    ]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ExcelJS.Buffer);
    const ws = wb.getWorksheet("Parça Kârlılık")!;
    expect(ws.getRow(2).getCell(2).value).toBe("Fiili (7xx Defter) · normal");
    expect(ws.getRow(2).getCell(6).value).toBe(-750);
    expect(ws.getRow(3).getCell(3).value).toBeNull();
    expect(ws.getRow(3).getCell(4).value).toBeNull();
    expect(ws.getRow(3).getCell(6).value).toBeNull();

    // E) Tüm satırları ölçülemez (margin === null) olan veri setinde totalMarginTry === null (BLANK != ZERO!)
    const dsAllUnknown = buildPartProfitabilityDataset({
      storedRows: [storedNormalRows[1]!],
      bridge,
      costModels,
      basis: "estimated",
    });
    expect(dsAllUnknown.rows).toHaveLength(1);
    expect(dsAllUnknown.measuredMarginCount).toBe(0);
    expect(dsAllUnknown.totalMarginTry).toBeNull();

    // F) Pozitif kontrol: Gerçek 0 başabaş (revenue = 4500, cost = 4500 -> margin = 0, totalMarginTry = 0)
    const zeroMarginPart = partProfitability(
      {
        code: "MAS-BE-000",
        name: "Tam Başabaş Parça",
        quantity: 30,
        tornaMinutesPerUnit: 6,
        frezeMinutesPerUnit: 4,
        revenue: 4500,
      },
      15,
      15,
    );
    expect(zeroMarginPart.estimatedMargin).toBe(0);
    expect(zeroMarginPart.marginRate).toBe(0);

    const dsTrueZero = buildPartProfitabilityDataset({
      storedRows: [
        {
          part_id: "part-zero",
          part_code: "MAS-BE-000",
          part_name: "Tam Başabaş Parça",
          quantity: 30,
          currency: "TRY",
          unit_sale_price: 150,
          cost_model_id: "cm-normal",
          scenario_type: "normal",
          cost: 4500,
          revenue: 4500,
          margin: 0,
          margin_rate: 0,
          confidence: "estimated",
          missing_operation_time: false,
        },
      ],
      bridge,
      costModels,
      basis: "estimated",
    });
    expect(dsTrueZero.measuredMarginCount).toBe(1);
    expect(dsTrueZero.totalMarginTry).toBe(0);
    expect(fmtTlPerMin(null)).toBe("—");
    expect(fmtTlPerMin(0)).toBe("0,00 TL/dk");
  });

  it("5-Rol Server Action RBAC Kapısı: yetkisiz roller maliyet, parça, katalog, tarife ve dağıtım kurallarını DB'ye hiç gitmeden FORBIDDEN ile reddeder", async () => {
    for (const role of APP_ROLES) {
      expect(canSeeRoute(role, "/production/costs")).toBe(true);
      expect(canSeeRoute(role, "/production/profitability")).toBe(true);
      expect(canSeeRoute(role, "/finance/profitability")).toBe(true);
      expect(can(role, "cost_models", "select")).toBe(true);
      expect(can(role, "cost_allocation_rules", "select")).toBe(true);
    }

    // cost_allocation_rules `config` sınıfındadır -> yalnız `admin` güncelleyebilir!
    expect(can("finance_manager", "cost_allocation_rules", "update")).toBe(false);
    expect(can("admin", "cost_allocation_rules", "update")).toBe(true);

    const connectSpy = vi.spyOn(Pool.prototype, "connect");
    const querySpy = vi.spyOn(Pool.prototype, "query");
    try {
      for (const nonRefRole of ["viewer", "finance_operator", "finance_approver"] as const) {
        mockedSessionUser = {
          id: "00000000-0000-4000-8000-000000000052",
          username: `f52-${nonRefRole}`,
          displayName: `F5.2 ${nonRefRole}`,
          role: nonRefRole,
        };
        const fd = new FormData();
        fd.set("costCategory", "elektrik");
        fd.set("monthlyAmount", "5000");

        await expect(upsertCostModelItemAction(fd)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(upsertOperationRatesAction(fd)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(upsertProductionPartAction(fd)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(upsertCatalogProductAction(fd)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(upsertCustomerRateCardAction(fd)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(toggleCustomerRateCardAction(fd)).rejects.toMatchObject({ code: "FORBIDDEN" });
      }

      // `part_profitability_runs` (`derived` sınıfı): `viewer` ve `finance_approver` FORBIDDEN alır
      for (const nonDerivedRole of ["viewer", "finance_approver"] as const) {
        mockedSessionUser = {
          id: "00000000-0000-4000-8000-000000000054",
          username: `f52-drv-${nonDerivedRole}`,
          displayName: `F5.2 Derived ${nonDerivedRole}`,
          role: nonDerivedRole,
        };
        const fdDrv = new FormData();
        await expect(recalculateProfitabilityAction(fdDrv)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }

      // Dağıtım kuralı güncellemesi: finance_manager dahil admin olmayan 4 rol FORBIDDEN alır!
      for (const nonAdminRole of [
        "viewer",
        "finance_operator",
        "finance_approver",
        "finance_manager",
      ] as const) {
        mockedSessionUser = {
          id: "00000000-0000-4000-8000-000000000053",
          username: `f52-cfg-${nonAdminRole}`,
          displayName: `F5.2 Config ${nonAdminRole}`,
          role: nonAdminRole,
        };
        const fdRule = new FormData();
        fdRule.set("code", "ORTAK-GENEL");
        fdRule.set("allocationBasis", "revenue_share");
        await expect(updateAllocationRuleAction(fdRule)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }

      expect(connectSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      connectSpy.mockRestore();
      querySpy.mockRestore();
    }
  }, 30_000);
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — Harcanabilir PostgreSQL 16 (`mas_radar_f52_verify`) Uçtan Uca Entegrasyon & RLS Paketi
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F5.2 · Harcanabilir PostgreSQL 16 (mas_radar_f52_verify): Golden V2, TDHP 7xx Köprüsü, G10 Storno, Kuruş Korunumu, TCMB Döviz Kalkanı ve RLS/Tüzel Kişilik İzolasyonu",
  () => {
    let adminPool: Pool;
    let defaultEntityId = "";
    const actors: Record<AppRole, string> = {
      viewer: "",
      finance_operator: "",
      finance_approver: "",
      finance_manager: "",
      admin: "",
    };

    async function resetDomainTables() {
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("alter table public.invoice_lines disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.invoice_lines enable trigger user");
        await client.query("alter table public.management_journal_lines disable trigger user");
        await client.query("alter table public.management_journal_entries disable trigger user");
        await client.query("delete from public.management_journal_lines");
        await client.query("delete from public.management_journal_entries");
        await client.query("alter table public.management_journal_entries enable trigger user");
        await client.query("alter table public.management_journal_lines enable trigger user");
        await client.query("delete from public.accounting_periods");
        await client.query("delete from public.inventory_movements");
        await client.query("delete from public.bom_lines");
        await client.query("delete from public.bom_headers");
        await client.query("delete from public.work_orders");
        await client.query("delete from public.inventory_items");
        await client.query("delete from public.customer_rate_cards");
        await client.query("delete from public.part_profitability_runs");
        await client.query("delete from public.machine_minute_allocations");
        await client.query("delete from public.finance_cost_allocations");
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
        await client.query("delete from public.cost_allocation_rules where code like 'F52-%'");
        await client.query("delete from public.budget_lines");
        await client.query("delete from public.budgets");
        await client.query("delete from public.fx_positions");
        await client.query("delete from public.projects");
        await client.query("delete from public.cost_centers");
        await client.query("delete from public.import_external_keys");
        await client.query("delete from public.mapping_reviews");
        await client.query("delete from public.import_rows");
        await client.query("delete from public.source_sheets");
        await client.query("delete from public.source_workbooks");
        await client.query("delete from public.user_legal_entities");
        await client.query("delete from public.branches where code like 'F52-%'");
        await client.query("delete from public.legal_entities where is_default = false");
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    async function loadDb7xxEntriesForOracle(legalEntityFilter?: string): Promise<OraLedger7xxEntry[]> {
      const jeRes = await adminPool.query<{
        id: string;
        period_month: string;
        source_type: string;
        status: "draft" | "provisional_fx" | "posted" | "reversed";
        legal_entity_id: string | null;
      }>(
        `select id::text as id,
                to_char(period_month, 'YYYY-MM-DD') as period_month,
                source_type,
                status,
                legal_entity_id::text as legal_entity_id
           from public.management_journal_entries
          where ($1::uuid is null or legal_entity_id = $1::uuid)
          order by entry_no asc`,
        [legalEntityFilter ?? null],
      );

      const jlRes = await adminPool.query<{
        entry_id: string;
        tdhp_root_code: string;
        ebitda_bucket: "cogs" | "opex" | "da_addback" | "financing" | "balance_sheet" | "revenue";
        debit_try: string | null;
        credit_try: string | null;
        cost_center_id: string | null;
      }>(
        `select jl.entry_id::text as entry_id,
                coalesce(ma.tdhp_root_code, substring(ma.code from 1 for 3)) as tdhp_root_code,
                ma.ebitda_bucket,
                jl.debit_try::text as debit_try,
                jl.credit_try::text as credit_try,
                jl.cost_center_id::text as cost_center_id
           from public.management_journal_lines jl
           join public.management_accounts ma on ma.id = jl.account_id
          order by jl.entry_id, jl.line_no asc`,
      );

      const linesByEntry = new Map<string, OraLedger7xxEntry["lines"][number][]>();
      for (const l of jlRes.rows) {
        const list = linesByEntry.get(l.entry_id) ?? [];
        list.push({
          rootCode: l.tdhp_root_code,
          ebitdaBucket: l.ebitda_bucket,
          debitKurus: l.debit_try == null ? BI_0 : oraParseKurus(l.debit_try),
          creditKurus: l.credit_try == null ? BI_0 : oraParseKurus(l.credit_try),
          costCenterId: l.cost_center_id,
        });
        linesByEntry.set(l.entry_id, list);
      }

      return jeRes.rows.map((e) => ({
        id: e.id,
        periodMonth: e.period_month,
        sourceType: e.source_type,
        status: e.status,
        lines: linesByEntry.get(e.id) ?? [],
      }));
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_DB_URL!;
      adminPool = new Pool({
        connectionString: ownerConn,
        max: 4,
        connectionTimeoutMillis: 120_000,
      });

      const dbRes = await adminPool.query<{ d: string }>("select current_database() as d");
      const currentDb = dbRes.rows[0]!.d;
      if (!isDisposableDatabaseName(currentDb) || currentDb === "mas_radar_dev") {
        throw new Error(`GÜVENLİK İHLALİ: '${currentDb}' harcanabilir doğrulama veritabanı değil!`);
      }

      const leRes = await adminPool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      defaultEntityId = leRes.rows[0]!.id;

      for (const role of APP_ROLES) {
        const uRes = await adminPool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-NOT-A-SECRET', $2, $3, true, false)
           on conflict (username) do update
             set role = excluded.role,
                 is_active = true,
                 must_change_password = false
           returning id::text as id`,
          [`f52-${role}`, `F5.2 ${role}`, role],
        );
        actors[role] = uRes.rows[0]!.id;
      }
    }, PG_TEST_TIMEOUT_MS);

    beforeEach(() => {
      mockedSessionUser = undefined;
      mockRevalidatePath.mockClear();
      mockRedirect.mockClear();
    });

    afterAll(async () => {
      await resetDomainTables().catch(() => undefined);
      await getPool().end().catch(() => undefined);
      await adminPool?.end();
    }, PG_TEST_TIMEOUT_MS);

    it(
      "1) Golden V2 (10_URUNLER, 11_PROJELER, 08_FATURALAR, 14_KAPASITE, 15_MALIYET), G08 Kitabi Başabaş (15,00 vs 13,3333 TRY/dk), Bilinmeyen Kategori ve Yabancı Para Maliyet Kalkanı (DEC-F04-04)",
      async () => {
        await resetDomainTables();
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        const prevClient = await adminPool.connect();
        let previewRes: Awaited<ReturnType<typeof previewImport>>;
        try {
          previewRes = await previewImport(
            prevClient,
            golden.buffer,
            "f52-golden-pass1.xlsx",
            actors.finance_manager,
            { role: "finance_manager" },
          );
        } finally {
          prevClient.release();
        }
        expect(previewRes.ok).toBe(true);
        if (!previewRes.ok) throw new Error(previewRes.rejection.message);

        const commit1 = await confirmImport(
          adminPool,
          golden.buffer,
          "f52-golden-pass1.xlsx",
          actors.finance_manager,
          previewRes.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit1.ok).toBe(true);
        if (!commit1.ok) throw new Error(commit1.rejection.detail ?? commit1.rejection.message);
        expect(verifyPreviewCommitParity(previewRes.report, commit1.outcome.result).matches).toBe(true);

        // 2. geçiş idempotency: sıfır kopya maliyet/parça/ürün/proje
        const commit2 = await confirmImport(
          adminPool,
          golden.buffer,
          "f52-golden-pass2.xlsx",
          actors.finance_manager,
          golden.sha256,
          { role: "finance_manager" },
        );
        expect(commit2.ok).toBe(true);
        if (!commit2.ok) throw new Error(commit2.rejection.detail ?? commit2.rejection.message);
        expect(commit2.outcome.result.perTable.production_parts).toEqual({ inserted: 0, updated: 2 });
        expect(commit2.outcome.result.perTable.cost_model_items).toEqual({ inserted: 0, updated: 3 });

        const g08 = GOLDEN_PR_ORACLE.cases.G08.expectedMetrics;
        const g08Ora = oraCapacityAndUnitCost({
          availableMinutes: 600,
          distributableCostTry: 9000,
          parts: [
            { code: "MAS-FL-100", quantity: 30, tornaMin: 6, frezeMin: 4, otherMin: 0, unitSalePriceTry: 250 },
            { code: "MAS-ML-200", quantity: 10, tornaMin: 9, frezeMin: 6, otherMin: 0, unitSalePriceTry: 600 },
            { code: "MAS-KP-300", quantity: 50, tornaMin: null, frezeMin: null, otherMin: null, unitSalePriceTry: 150 },
          ],
        });

        const costModels = await loadCostModels(adminPool);
        const normalCm = costModels.find((m) => m.scenario === "normal")!;
        const overtimeCm = costModels.find((m) => m.scenario === "overtime")!;
        expect(normalCm.monthlyCost).toBe(9000);
        expect(normalCm.effectiveMinutes).toBe(g08.availableMinutes); // 600 dk
        expect(normalCm.breakEven).toBe(g08.normalBreakEvenTlPerMin); // 15.0000 TRY/dk
        expect(overtimeCm.monthlyCost).toBe(11200);
        expect(overtimeCm.effectiveMinutes).toBe(840);
        expect(overtimeCm.breakEven).toBe(g08.overtimeBreakEvenTlPerMin); // 13.3333 TRY/dk

        // Parça kârlılığı (`MAS-FL-100`, `MAS-ML-200` + `MAS-KP-300` missing_operation_time incelemesi)
        const qtyByCode: Record<string, number> = { "MAS-FL-100": 30, "MAS-ML-200": 10 };
        const storedParts = await loadPartProfitability(adminPool, 50, normalCm.id);
        for (const expPart of g08Ora.partEconomics.filter((pe) => pe.measurable)) {
          const qty = qtyByCode[expPart.code]!;
          const dbRow = storedParts.find((p) => p.part_code === expPart.code)!;
          expect(dbRow).toBeDefined();
          expect(dbRow.missing_operation_time).toBe(false);
          expect(dbRow.cost).toBe(expPart.unitConversionCostTry! * qty);
          expect(dbRow.margin).toBe(expPart.unitMarginTry! * qty);
        }

        // 10_URUNLER (`MAS-KP-300` unitCost = null BLANK != ZERO) ve 11_PROJELER + 08_FATURALAR
        const catalogProducts = await loadCatalogProducts(adminPool);
        expect(catalogProducts.length).toBeGreaterThanOrEqual(3);
        expect(catalogProducts.find((p) => p.code === "MAS-KP-300")?.unitCost).toBeNull();
        const projects = await loadProjectProfitability(adminPool);
        expect(projects.length).toBeGreaterThanOrEqual(1);

        // Henüz 7xx yönetim defteri boşken `insufficient_ledger_actuals` -> null (asla 0.00 TL/dk değil!)
        const emptyBridge = await loadActualCostBridge(adminPool);
        expect(emptyBridge.status).toBe("insufficient_ledger_actuals");
        expect(emptyBridge.actualFullBreakEvenTlPerMin).toBeNull();
        expect(emptyBridge.abcShopFloorTlPerMin).toBeNull();
        expect(emptyBridge.actualCashBreakEvenTlPerMin).toBeNull();

        // 15_MALIYET üzerinde bilinmeyen kategori (`unknown_cost_category`) ve kursuz USD maliyet kalemi (`DEC-F04-04`)
        const fxShieldBuffer = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F52-CAP-FX-01",
              parca_kodu: "F52-PRT-FX",
              parca_adi: "Döviz Kalkan Test Parçası",
              adet: 10,
              torna_dk: 10,
              freze_dk: 5,
              diger_operasyon_dk: 0,
              satis_fiyati: 500,
              para_birimi: "TRY",
              calisma_gunu: 20,
              vardiya_sayisi: 1,
              verim_orani: 100,
            },
          ],
          "15_MALIYET": [
            {
              external_id: "F52-TRY-ELEK",
              senaryo: "normal",
              maliyet_kategorisi: "Elektrik",
              aciklama: "Atölye Elektrik",
              aylik_tutar: 6000,
              para_birimi: "TRY",
              aylik_calisma_saati: 10,
              verim_orani: 100,
            },
            {
              external_id: "F52-USD-BAKIM",
              senaryo: "normal",
              maliyet_kategorisi: "Bakım ve Onarım",
              aciklama: "USD CNC Spindle Bakımı",
              aylik_tutar: 100,
              para_birimi: "USD",
              aylik_calisma_saati: 10,
              verim_orani: 100,
            },
            {
              external_id: "F52-UNK-CAT",
              senaryo: "normal",
              maliyet_kategorisi: "Uzay Mekiği Yakıtı",
              aciklama: "Sözlük Dışı Gider",
              aylik_tutar: 2500,
              para_birimi: "TRY",
              aylik_calisma_saati: 10,
              verim_orani: 100,
            },
          ],
        });
        const fxSha = sha256Hex(fxShieldBuffer);

        await resetDomainTables();
        const prevFx = await (async () => {
          const c = await adminPool.connect();
          try {
            return await previewImport(c, fxShieldBuffer, "f52-fx-shield.xlsx", actors.finance_manager, {
              role: "finance_manager",
            });
          } finally {
            c.release();
          }
        })();
        expect(prevFx.ok).toBe(true);
        if (!prevFx.ok) throw new Error(prevFx.rejection.message);

        const commitFx = await confirmImport(
          adminPool,
          fxShieldBuffer,
          "f52-fx-shield.xlsx",
          actors.finance_manager,
          fxSha,
          { role: "finance_manager" },
        );
        expect(commitFx.ok).toBe(true);
        if (!commitFx.ok) throw new Error(commitFx.rejection.detail ?? commitFx.rejection.message);

        const reviews = await adminPool.query<{ issue_type: string; status: string }>(
          `select issue_type, status
             from public.mapping_reviews
            where workbook_id = $1
            order by issue_type asc`,
          [commitFx.outcome.workbookId],
        );
        expect(reviews.rows).toEqual([
          { issue_type: "unknown_cost_category", status: "open" },
          { issue_type: "unrated_foreign_cost_item", status: "open" },
        ]);

        // TCMB USD kuru yokken: 100 USD asla 100 TRY olarak eklenmez ve bilinmeyen kategori katılmaz -> yalnız 6.000 TRY!
        const cmBeforeFx = (await loadCostModels(adminPool)).find((m) => m.scenario === "normal")!;
        expect(cmBeforeFx.monthlyCost).toBe(6000);
        const bdBeforeFx = await loadCostBreakdown(adminPool, cmBeforeFx.id);
        const usdLineBefore = bdBeforeFx.find((b) => b.currency === "USD")!;
        expect(usdLineBefore.missingFxRate).toBe(true);
        expect(usdLineBefore.amount).toBeNull();

        // TCMB USD = 30.0000 kuru kaydedilip yeniden içe aktarıldığında: 100 USD = 3.000 TRY -> toplam = 6.000 + 3.000 = 9.000 TRY!
        await recordRate(
          adminPool,
          { baseCurrency: "USD", quoteCurrency: "TRY", rateDate: "2026-10-15", rate: 30, source: "tcmb" },
          actors.finance_manager,
        );
        const commitFxRated = await confirmImport(
          adminPool,
          fxShieldBuffer,
          "f52-fx-rated.xlsx",
          actors.finance_manager,
          fxSha,
          { role: "finance_manager" },
        );
        expect(commitFxRated.ok).toBe(true);

        const cmAfterFx = (await loadCostModels(adminPool)).find((m) => m.scenario === "normal")!;
        expect(cmAfterFx.monthlyCost).toBe(9000);
      },
      PG_TEST_TIMEOUT_MS,
    );

    it(
      "2) TDHP 7xx Yönetim Defteri Fiili Maliyet Köprüsü (710 vs 720+730 vs 760+770 vs 770.99 D&A vs 780 Finansman, G10 Storno 0.00, draft/provisional_fx dışlama ve postPeriodClosing sonrası korunum)",
      async () => {
        await resetDomainTables();

        // Baz modeller: normal (600 dk, kitabi 15,00 TL/dk), overtime (840 dk, kitabi 13,3333 TL/dk) ve custom (0 dk -> unknown_effective_minutes)
        await upsertCostModelManual(
          adminPool,
          { scenarioType: "normal", costCategory: "personel", monthlyAmount: 9000 },
          actors.finance_manager,
        );
        await upsertOperationRatesManual(
          adminPool,
          { scenarioType: "normal", effectiveMonthlyMinutes: 600, tornaRateTLPerMin: 15, frezeRateTLPerMin: 15 },
          actors.finance_manager,
        );
        await upsertCostModelManual(
          adminPool,
          { scenarioType: "overtime", costCategory: "personel", monthlyAmount: 11200 },
          actors.finance_manager,
        );
        await upsertOperationRatesManual(
          adminPool,
          { scenarioType: "overtime", effectiveMonthlyMinutes: 840, tornaRateTLPerMin: 13.3333, frezeRateTLPerMin: 13.3333 },
          actors.finance_manager,
        );
        await adminPool.query(
          `insert into public.cost_models (model_name, scenario_type, total_fixed_cost, effective_monthly_minutes, break_even_tl_per_min)
           values ('Sıfır Dakika Özel Model', 'custom', 5000.00, 0, null)`,
        );

        // Parçalar:
        // 1) BOM'lu parça (`F52-BOM-100`): 10 adet, 6 dk torna + 4 dk freze = 100 dk toplam, birim satış = 1.000 TRY (toplam gelir = 10.000 TRY),
        //    BOM 710 malzeme = 2 kg × 50 TRY = 100 TRY/adet (toplam 1.000 TRY).
        //    Kitabi maliyet = 100 dk × 15 + 1.000 BOM = 2.500 TRY (+7.500 kâr).
        //    Fiili BOM'lu dönüşüm+OPEX+D&A (710 çift sayılmadan): (36.000 + 18.000 + 9.000) / 600 = 105,00 TL/dk -> 100 dk × 105 + 1.000 BOM = 11.500 TRY -> -1.500 TRY GİZLİ ZARAR!
        const bomPartId = await upsertProductionPartManual(
          adminPool,
          {
            partCode: "F52-BOM-100",
            partName: "BOMlu Hidrolik Gövde",
            quantity: 10,
            tornaMinutes: 6,
            frezeMinutes: 4,
            otherOperationMinutes: 0,
            unitSalePrice: 1000,
            currency: "TRY",
          },
          actors.finance_manager,
        );
        const rawMat = await upsertInventoryItem(
          adminPool,
          {
            sku: "RM-4140-CELIK",
            name: "4140 Islah Çeliği",
            itemType: "raw_material",
            unit: "kg",
            onHandQty: 100,
            minStockLevel: 10,
            standardUnitCost: 50,
            currency: "TRY",
          },
          actors.finance_manager,
        );
        await addBomLineAndUpsertHeader(
          adminPool,
          {
            partId: bomPartId,
            versionCode: "REV-A",
            rawMaterialItemId: rawMat.id,
            materialLabel: "4140 Islah Çeliği",
            qtyPerUnit: 2,
            scrapPct: 0,
            currency: "TRY",
          },
          actors.finance_manager,
        );

        // 2) Süresi boş parça (`F52-NULL-200`) -> BLANK != ZERO
        await upsertProductionPartManual(
          adminPool,
          {
            partCode: "F52-NULL-200",
            partName: "Süresi Eksik Flanş",
            quantity: 20,
            tornaMinutes: null,
            frezeMinutes: null,
            otherOperationMinutes: null,
            unitSalePrice: 300,
            currency: "TRY",
          },
          actors.finance_manager,
        );

        // Müşteri tarife kartları: 1) 25,00 TRY/dk (kitabi 15'in üstünde ama fiili 145'in altında -> gizli erime!) 2) Kursuz GBP tarife kartı
        await upsertCustomerRateCard(
          adminPool,
          {
            customerLabel: "Alfa Savunma A.Ş.",
            operationType: "torna",
            ratePerMinute: 25,
            currency: "TRY",
            isActive: true,
          },
          actors.finance_manager,
        );
        await upsertCustomerRateCard(
          adminPool,
          {
            customerLabel: "UK Aerospace Ltd.",
            operationType: "freze",
            ratePerMinute: 4,
            currency: "GBP",
            isActive: true,
          },
          actors.finance_manager,
        );

        // TDHP 7xx Yönetim Defteri Fişleri (2026-10 dönemi):
        await postManualManagementAdjustment(
          adminPool,
          {
            entryDate: "2026-10-10",
            description: "Ekim 2026 Üretim, OPEX, Amortisman ve Finansman Gider Tahakkuku",
            status: "posted",
            lines: [
              { accountCode: "710", debitNative: 24000, creditNative: 0 },
              { accountCode: "720", debitNative: 15000, creditNative: 0 },
              { accountCode: "730", debitNative: 21000, creditNative: 0 },
              { accountCode: "770", debitNative: 18000, creditNative: 0 },
              { accountCode: "770.99", debitNative: 9000, creditNative: 0 },
              { accountCode: "780", debitNative: 5400, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 92400 },
            ],
          },
          actors.finance_manager,
        );

        // Ek B G10 Storno Fişi: 5.000 TRY 770 yazılıp `reverseManagementEntry` ile terslenir -> net etki = 0,00 TRY!
        const g10Orig = await postManualManagementAdjustment(
          adminPool,
          {
            entryDate: "2026-10-12",
            description: "G10 Hatalı Danışmanlık Faturası (Storno Edilecek)",
            status: "posted",
            lines: [
              { accountCode: "770", debitNative: 5000, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 5000 },
            ],
          },
          actors.finance_manager,
        );
        const g10Rev = await reverseManagementEntry(
          adminPool,
          g10Orig.entryId,
          "Ek B G10 storno doğrulaması",
          actors.finance_manager,
          "2026-10-13",
        );
        expect(g10Rev.reversalEntryId).toBeTruthy();
        const g10Ora = oraDoubleEntryAndStorno(g10Orig.entryId, [
          { accountCode: "770", debitTry: 5000, creditTry: 0 },
          { accountCode: "320", debitTry: 0, creditTry: 5000 },
        ]);
        expect(g10Ora.netEffectZero).toBe(true);

        // `draft` 730 fişi (12.000 TRY) -> Dışlanmalı!
        await postManualManagementAdjustment(
          adminPool,
          {
            entryDate: "2026-10-14",
            description: "Taslak 730 Bakım Fişi (Onaysız)",
            status: "draft",
            lines: [
              { accountCode: "730", debitNative: 12000, creditNative: 0 },
              { accountCode: "320", debitNative: 0, creditNative: 12000 },
            ],
          },
          actors.finance_manager,
        );

        // `provisional_fx` EUR 770 faturası (EUR kuru yok -> `provisional_fx`) -> Dışlanmalı!
        const vendor = await createCounterparty(
          adminPool,
          { name: "F52 EUR Yazılım Tedarik", partyType: "vendor", taxNumber: "5252525201" },
          actors.finance_manager,
        );
        const eurDraftInv = await createInvoice(
          adminPool,
          {
            direction: "purchase",
            invoiceNo: "F52-PROV-EUR-01",
            partyId: vendor.partyId,
            issueDate: "2026-10-15",
            dueDate: "2026-11-15",
            currency: "EUR",
            lines: [{ description: "CAM Lisans Bakımı EUR", quantity: 1, unitPrice: 1000, taxRate: 0 }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(
          adminPool,
          { invoiceId: eurDraftInv.invoiceId, status: "open" },
          actors.finance_manager,
        );

        // Bağımsız BigInt Oracle Hesabı vs `loadActualCostBridge`
        const dbEntries = await loadDb7xxEntriesForOracle();
        const oraNormal = oraCompute7xxBridgeFromEntries({
          entries: dbEntries,
          effectiveMinutes: 600,
          bookBreakEvenTlPerMin: 15,
        })!;
        expect(oraNormal).not.toBeNull();

        const bridge = await loadActualCostBridge(adminPool, { asOfDate: "2026-10-31", lookbackMonths: 3 });
        expect(bridge.status).toBe("ready");
        expect(bridge.monthCount).toBe(1);
        expect(bridge.avgMonthlyDirectMaterial710Try).toBe(oraNormal.avgDm710Try); // 24.000
        expect(bridge.avgMonthlyShopFloor720_730Try).toBe(oraNormal.avgShop720_730Try); // 36.000
        expect(bridge.avgMonthlyProduction710_730Try).toBe(oraNormal.avgProdTry); // 60.000
        expect(bridge.avgMonthlyOpex760_770ExclDaTry).toBe(oraNormal.avgOpexExclDaTry); // 18.000 (G10 5.000 netleşti, draft/provisional_fx dışlandı!)
        expect(bridge.avgMonthlyDepreciationDaTry).toBe(oraNormal.avgDaTry); // 9.000
        expect(bridge.avgMonthlyFull7xxInclDaTry).toBe(oraNormal.avgFullInclDaTry); // 87.000
        expect(bridge.avgMonthlyFinancing780Try).toBe(oraNormal.avgFin780Try); // 5.400 (ayrı!)

        expect(bridge.abcShopFloorTlPerMin).toBe(oraNormal.abcShopFloorTlPerMin); // (36.000 + 9.000) / 600 = 75.00 TL/dk
        expect(bridge.actualCashBreakEvenTlPerMin).toBe(oraNormal.actualCashBreakEvenTlPerMin); // 130.00 TL/dk
        expect(bridge.actualFullBreakEvenTlPerMin).toBe(oraNormal.actualFullBreakEvenTlPerMin); // 145.00 TL/dk
        expect(bridge.rateDriftTlPerMin).toBe(oraNormal.rateDriftTlPerMin); // +130.00 TL/dk
        expect(bridge.rateDriftPct).toBe(oraNormal.rateDriftPct);

        const normModel = bridge.models.find((m) => m.scenario === "normal")!;
        expect(normModel.financing780TlPerMin).toBe(oraNormal.financing780TlPerMin); // 9.00 TL/dk (başabaşa katılmadı!)
        const customZeroModel = bridge.models.find((m) => m.scenario === "custom")!;
        expect(customZeroModel.modelStatus).toBe("unknown_effective_minutes");
        expect(customZeroModel.actualFullBreakEvenTlPerMin).toBeNull();

        // Gizli marj erimesi: BOM'lu parça kitabi +7.500 TL kârlı iken fiili 7xx'te (710 çift sayılmadan: 105 TL/dk * 100 dk + 1.000 BOM = 11.500 maliyet) -1.500 TL zararda!
        expect(bridge.unmeasurablePartCount).toBe(1); // F52-NULL-200
        expect(bridge.hiddenErosionPartCount).toBe(1);
        expect(bridge.hiddenErosionParts[0]).toMatchObject({
          partCode: "F52-BOM-100",
          bookMarginTry: 7500,
          actualFullCostTry: 11500,
          actualFullMarginTry: -1500,
          marginDeltaTry: -9000,
        });

        // Tarife kartları: TRY 25 TL/dk kartta hiddenMarginErosion = true; kursuz GBP kartta priceTlPerMin = null
        const tryCard = normModel.rateCardComparisons.find((rc) => rc.currency === "TRY")!;
        expect(tryCard.hiddenMarginErosion).toBe(true);
        const gbpCard = normModel.rateCardComparisons.find((rc) => rc.currency === "GBP")!;
        expect(gbpCard.priceTlPerMin).toBeNull();
        expect(gbpCard.actualFullMarginTlPerMin).toBeNull();

        // KRİTİK DEFECT KANITI: `postPeriodClosing` (`7xx -> 7x1 -> 6xx`, `source_type = 'period_closing'`) çalıştırıldığında
        // kapalı ayın fiili 7xx maliyet köprüsü ve dağıtılacak ortak gider havuzu sıfırlanmamalı!
        await recordRate(
          adminPool,
          { baseCurrency: "EUR", quoteCurrency: "TRY", rateDate: "2026-10-15", rate: 35, source: "tcmb" },
          actors.finance_manager,
        );
        const bridgeBeforeClose = await loadActualCostBridge(adminPool, {
          asOfDate: "2026-10-31",
          lookbackMonths: 3,
        });
        const poolBeforeClose = await loadOverheadPoolAndInventorySnapshot(adminPool);
        expect(poolBeforeClose.indirectOverheadPoolTry).toBeGreaterThan(0);

        const closeRes = await postPeriodClosing(
          adminPool,
          { fromDate: "2026-10-01", toDate: "2026-10-31", entryDate: "2026-10-31" },
          actors.finance_manager,
        );
        expect(closeRes.entryId).toBeTruthy();

        const bridgeAfterClose = await loadActualCostBridge(adminPool, {
          asOfDate: "2026-10-31",
          lookbackMonths: 3,
        });
        const poolAfterClose = await loadOverheadPoolAndInventorySnapshot(adminPool);

        expect(bridgeAfterClose.status).toBe("ready");
        expect(bridgeAfterClose.actualFullBreakEvenTlPerMin).toBe(
          bridgeBeforeClose.actualFullBreakEvenTlPerMin,
        );
        expect(bridgeAfterClose.abcShopFloorTlPerMin).toBe(bridgeBeforeClose.abcShopFloorTlPerMin);
        expect(poolAfterClose.indirectOverheadPoolTry).toBe(
          poolBeforeClose.indirectOverheadPoolTry,
        );
      },
      PG_TEST_TIMEOUT_MS,
    );

    it(
      "3) Ürün (10_URUNLER), Proje (11_PROJELER + 08_FATURALAR), Cari, Maliyet Merkezi ve Parça Kârlılığı + Çoklu Döviz TCMB Kalkanı + 100,00 TRY / 3 Ortak Gider Havuzu Kuruş Korunumu + /api/analytics/export XLSX",
      async () => {
        await resetDomainTables();

        const ccRes = await adminPool.query<{ id: string; code: string }>(
          `insert into public.cost_centers (code, name, legal_entity_id)
           values ('CC-A', 'Merkez A Torna', $1::uuid),
                  ('CC-B', 'Merkez B Freze', $1::uuid),
                  ('CC-C', 'Merkez C İhracat Montaj', $1::uuid)
           returning id::text as id, code`,
          [defaultEntityId],
        );
        const ccA = ccRes.rows.find((r) => r.code === "CC-A")!.id;
        const ccB = ccRes.rows.find((r) => r.code === "CC-B")!.id;
        const ccC = ccRes.rows.find((r) => r.code === "CC-C")!.id;

        const prjRes = await adminPool.query<{ id: string; code: string }>(
          `insert into public.projects (code, name, is_active, legal_entity_id)
           values ('PRJ-TRY-01', 'Yurtiçi Savunma Projesi', true, $1::uuid),
                  ('PRJ-USD-02', 'İhracat CNC Otomasyon Projesi', true, $1::uuid)
           returning id::text as id, code`,
          [defaultEntityId],
        );
        const prjTry = prjRes.rows.find((r) => r.code === "PRJ-TRY-01")!.id;
        const prjUsd = prjRes.rows.find((r) => r.code === "PRJ-USD-02")!.id;

        const prodRes = await adminPool.query<{ id: string; code: string }>(
          `insert into public.products (code, name, unit, unit_cost, unit_price, currency, is_active)
           values ('PRD-TRY-100', 'Standart Mil TRY', 'adet', 400.00, 650.00, 'TRY', true),
                  ('PRD-USD-200', 'İhracat Valf Gövdesi USD', 'adet', 50.00, 90.00, 'USD', true),
                  ('PRD-BLANK-300', 'Fiyatsız Ar-Ge Prototip', 'adet', 300.00, null, 'TRY', true)
           returning id::text as id, code`,
        );
        const prdTry = prodRes.rows.find((r) => r.code === "PRD-TRY-100")!.id;
        const prdUsd = prodRes.rows.find((r) => r.code === "PRD-USD-200")!.id;

        const cust = await createCounterparty(
          adminPool,
          { name: "F52 Global Müşteri A.Ş.", partyType: "customer", taxNumber: "5252525301" },
          actors.finance_manager,
        );
        const supp = await createCounterparty(
          adminPool,
          { name: "F52 Çelik Tedarik A.Ş.", partyType: "vendor", taxNumber: "5252525302" },
          actors.finance_manager,
        );

        const invSalesA = await createInvoice(
          adminPool,
          {
            direction: "sales",
            invoiceNo: "F52-SLS-A",
            partyId: cust.partyId,
            issueDate: "2026-10-05",
            dueDate: "2026-11-05",
            currency: "TRY",
            costCenterId: ccA,
            projectId: prjTry,
            lines: [{ description: "Standart Mil Satışı", productId: prdTry, quantity: 100, unitPrice: 600, taxRate: 20, costCenterId: ccA, projectId: prjTry }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: invSalesA.invoiceId, status: "open" }, actors.finance_manager);

        const invPurA = await createInvoice(
          adminPool,
          {
            direction: "purchase",
            invoiceNo: "F52-PUR-A",
            partyId: supp.partyId,
            issueDate: "2026-10-06",
            dueDate: "2026-11-06",
            currency: "TRY",
            costCenterId: ccA,
            projectId: prjTry,
            lines: [{ description: "Hammadde Alışı A", productId: prdTry, quantity: 100, unitPrice: 350, taxRate: 20, costCenterId: ccA, projectId: prjTry }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: invPurA.invoiceId, status: "open" }, actors.finance_manager);

        const invSalesB = await createInvoice(
          adminPool,
          {
            direction: "sales",
            invoiceNo: "F52-SLS-B",
            partyId: cust.partyId,
            issueDate: "2026-10-07",
            dueDate: "2026-11-07",
            currency: "TRY",
            costCenterId: ccB,
            projectId: prjTry,
            lines: [{ description: "Freze İşçilik Satışı", quantity: 40, unitPrice: 1000, taxRate: 20, costCenterId: ccB, projectId: prjTry }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: invSalesB.invoiceId, status: "open" }, actors.finance_manager);

        const invPurB = await createInvoice(
          adminPool,
          {
            direction: "purchase",
            invoiceNo: "F52-PUR-B",
            partyId: supp.partyId,
            issueDate: "2026-10-08",
            dueDate: "2026-11-08",
            currency: "TRY",
            costCenterId: ccB,
            projectId: prjTry,
            lines: [{ description: "Takım Alışı B", quantity: 25, unitPrice: 1000, taxRate: 20, costCenterId: ccB, projectId: prjTry }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: invPurB.invoiceId, status: "open" }, actors.finance_manager);

        const invSalesCUsd = await createInvoice(
          adminPool,
          {
            direction: "sales",
            invoiceNo: "F52-SLS-C-USD",
            partyId: cust.partyId,
            issueDate: "2026-10-09",
            dueDate: "2026-11-09",
            currency: "USD",
            costCenterId: ccC,
            projectId: prjUsd,
            lines: [{ description: "İhracat Valf Satışı USD", productId: prdUsd, quantity: 20, unitPrice: 100, taxRate: 0, costCenterId: ccC, projectId: prjUsd }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: invSalesCUsd.invoiceId, status: "open" }, actors.finance_manager);

        const invPurCTry = await createInvoice(
          adminPool,
          {
            direction: "purchase",
            invoiceNo: "F52-PUR-C-TRY",
            partyId: supp.partyId,
            issueDate: "2026-10-10",
            dueDate: "2026-11-10",
            currency: "TRY",
            costCenterId: ccC,
            projectId: prjUsd,
            lines: [{ description: "İhracat Paketleme ve Kaplama TRY", productId: prdUsd, quantity: 20, unitPrice: 500, taxRate: 20, costCenterId: ccC, projectId: prjUsd }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: invPurCTry.invoiceId, status: "open" }, actors.finance_manager);

        // Ortak 770 genel yönetim gider havuzu (cost_center_id IS NULL): tam 100,00 TRY (kuruş bölünmezliği testi: 100,00 / 3!)
        await postManualManagementAdjustment(
          adminPool,
          {
            entryDate: "2026-10-11",
            description: "Ortak 770 Genel Yönetim Havuzu 100,00 TRY",
            status: "posted",
            lines: [
              { accountCode: "770", debitNative: 100, creditNative: 0 },
              { accountCode: "100", debitNative: 0, creditNative: 100 },
            ],
          },
          actors.finance_manager,
        );

        await upsertCostModelManual(
          adminPool,
          { scenarioType: "normal", costCategory: "personel", monthlyAmount: 9000 },
          actors.finance_manager,
        );
        await upsertOperationRatesManual(
          adminPool,
          { scenarioType: "normal", effectiveMonthlyMinutes: 600, tornaRateTLPerMin: 15, frezeRateTLPerMin: 15 },
          actors.finance_manager,
        );
        await upsertProductionPartManual(
          adminPool,
          {
            partCode: "F52-EXP-USD",
            partName: "İhracat Valf Parçası USD",
            quantity: 10,
            tornaMinutes: 6,
            frezeMinutes: 4,
            unitSalePrice: 20,
            currency: "USD",
          },
          actors.finance_manager,
        );

        // ── ADIM A: TCMB USD Kuru YOKKEN (DEC-F04-04 Kalkanı & BLANK != ZERO) ──
        const ccBeforeFx = await loadCostCenterProfitability(adminPool);
        expect(ccBeforeFx).toHaveLength(3);
        const ccCBefore = ccBeforeFx.find((c) => c.code === "CC-C")!;
        expect(ccCBefore.missingFxRate).toBe(true);
        expect(ccCBefore.missingFxCurrencies).toEqual(["USD"]);
        expect(ccCBefore.revenue).toBeNull();
        expect(ccCBefore.directCost).toBe(10000);
        expect(ccCBefore.margin).toBeNull();
        expect(ccCBefore.confidence).toBe("needs_review");

        const prjBeforeFx = await loadProjectProfitability(adminPool);
        const prjUsdBefore = prjBeforeFx.find((p) => p.code === "PRJ-USD-02")!;
        expect(prjUsdBefore.missingFxRate).toBe(true);
        expect(prjUsdBefore.revenue).toBeNull();
        expect(prjUsdBefore.margin).toBeNull();

        const prdBeforeFx = await loadProductProfitability(adminPool);
        const prdUsdBefore = prdBeforeFx.find((p) => p.code === "PRD-USD-200")!;
        expect(prdUsdBefore.missingFxRate).toBe(true);
        expect(prdUsdBefore.unitCostTry).toBeNull();
        expect(prdUsdBefore.unitPriceTry).toBeNull();
        expect(prdUsdBefore.unitMarginTry).toBeNull();
        expect(prdUsdBefore.invoicedRevenueTry).toBeNull();
        const prdBlank = prdBeforeFx.find((p) => p.code === "PRD-BLANK-300")!;
        expect(prdBlank.unitCostTry).toBe(300);
        expect(prdBlank.unitPriceTry).toBeNull();
        expect(prdBlank.unitMarginTry).toBeNull();

        const partsBeforeFx = await loadPartProfitability(adminPool, 20);
        const expPartBefore = partsBeforeFx.find((p) => p.part_code === "F52-EXP-USD")!;
        expect(expPartBefore.revenue).toBeNull();
        expect(expPartBefore.margin).toBeNull();
        expect(expPartBefore.confidence).toBe("needs_review");

        const ovhSnap = await loadOverheadPoolAndInventorySnapshot(adminPool);
        expect(ovhSnap.indirectOverheadPoolTry).toBe(100);
        const eqDistBefore = allocateCostCenterOverhead(ovhSnap.indirectOverheadPoolTry, ccBeforeFx, {
          basis: "equal_split",
        });
        expect(eqDistBefore.allocatedTotalTry).toBe(100);
        expect(eqDistBefore.rows.find((r) => r.code === "CC-C")?.fullMargin).toBeNull();

        // ── ADIM B: TCMB USD = 30.0000 Kuru Kaydedildiğinde Birebir TRY Konsolidasyonu ──
        await recordRate(
          adminPool,
          { baseCurrency: "USD", quoteCurrency: "TRY", rateDate: "2026-10-09", rate: 30, source: "tcmb" },
          actors.finance_manager,
        );
        await calculatePartProfitability(adminPool);

        const ccAfterFx = await loadCostCenterProfitability(adminPool);
        const ccCAfter = ccAfterFx.find((c) => c.code === "CC-C")!;
        expect(ccCAfter.missingFxRate).toBe(false);
        expect(ccCAfter.revenue).toBe(60000);
        expect(ccCAfter.directCost).toBe(10000);
        expect(ccCAfter.margin).toBe(50000);
        expect(ccCAfter.marginRate).toBe(0.8333333333);

        const recomputed = await loadProfitabilityRecomputed(adminPool);
        for (const r of recomputed) {
          expect(r.sql.margin).toBe(r.ts.margin);
          expect(r.sql.marginRate).toBe(r.ts.marginRate);
        }

        const prjAfterFx = await loadProjectProfitability(adminPool);
        const prjTryAfter = prjAfterFx.find((p) => p.code === "PRJ-TRY-01")!;
        expect(prjTryAfter.revenue).toBe(100000);
        expect(prjTryAfter.directCost).toBe(60000);
        expect(prjTryAfter.margin).toBe(40000);
        const prjUsdAfter = prjAfterFx.find((p) => p.code === "PRJ-USD-02")!;
        expect(prjUsdAfter.revenue).toBe(60000);
        expect(prjUsdAfter.directCost).toBe(10000);
        expect(prjUsdAfter.margin).toBe(50000);

        const partiesAfterFx = await loadPartyProfitability(adminPool);
        const custAfter = partiesAfterFx.find((p) => p.partyId === cust.partyId)!;
        expect(custAfter.revenue).toBe(160000);

        const prdAfterFx = await loadProductProfitability(adminPool);
        const prdTryAfter = prdAfterFx.find((p) => p.code === "PRD-TRY-100")!;
        expect(prdTryAfter.unitMarginTry).toBe(250);
        expect(prdTryAfter.invoicedRevenueTry).toBe(60000);
        expect(prdTryAfter.invoicedCostTry).toBe(35000);
        expect(prdTryAfter.invoicedMarginTry).toBe(25000);

        const prdUsdAfter = prdAfterFx.find((p) => p.code === "PRD-USD-200")!;
        expect(prdUsdAfter.unitCostTry).toBe(1500);
        expect(prdUsdAfter.unitPriceTry).toBe(2700);
        expect(prdUsdAfter.unitMarginTry).toBe(1200);
        expect(prdUsdAfter.invoicedRevenueTry).toBe(60000);
        expect(prdUsdAfter.invoicedCostTry).toBe(10000);
        expect(prdUsdAfter.invoicedMarginTry).toBe(50000);

        const partsAfterFx = await loadPartProfitability(adminPool, 20);
        const expPartAfter = partsAfterFx.find((p) => p.part_code === "F52-EXP-USD")!;
        expect(expPartAfter.revenue).toBe(6000);
        expect(expPartAfter.cost).toBe(1500);
        expect(expPartAfter.margin).toBe(4500);

        // `admin` rolüyle `updateAllocationRuleAction` üzerinden ortak dağıtım kuralı güncellemesi + denetim izi
        const rulesBefore = await loadAllocationRules(adminPool);
        let commonRuleCode = rulesBefore.find((r) => r.costKind === "common" && !r.costCenterId)?.code;
        if (!commonRuleCode) {
          commonRuleCode = "F52-ORTAK-GENEL";
          await adminPool.query(
            `insert into public.cost_allocation_rules (code, description, cost_kind, allocation_basis, is_active)
             values ($1, 'F5.2 Ortak Gider Dağıtımı', 'common', 'equal_split', true)`,
            [commonRuleCode],
          );
        }
        const origCommonRule = rulesBefore.find((r) => r.code === commonRuleCode) ?? null;

        await runAsUser({ id: actors.admin, role: "admin" }, async () => {
          mockedSessionUser = {
            id: actors.admin,
            username: "f52-admin",
            displayName: "F5.2 Admin",
            role: "admin",
          };
          const fdRule = new FormData();
          fdRule.set("code", commonRuleCode!);
          fdRule.set("allocationBasis", "fixed_percent");
          fdRule.set("fixedPercentPct", "33.33");
          fdRule.set("isActive", "true");
          fdRule.set("notes", "F5.2 sabit yüzde kuruş korunumu testi");

          let redirectErr: unknown;
          try {
            await updateAllocationRuleAction(fdRule);
          } catch (e) {
            redirectErr = e;
          }
          const url = expectRedirectUrl(redirectErr);
          expect(url.searchParams.get("result")).toBe("kural-guncellendi");
        });

        const rulesAfter = await loadAllocationRules(adminPool);
        const updatedRule = rulesAfter.find((r) => r.code === commonRuleCode)!;
        expect(updatedRule.allocationBasis).toBe("fixed_percent");
        expect(updatedRule.fixedPercent).toBe(0.3333);

        const fixedDist = allocateCostCenterOverhead(100, ccAfterFx, {
          basis: updatedRule.allocationBasis,
          fixedPercent: updatedRule.fixedPercent,
          centerRules: rulesAfter,
        });
        expect(fixedDist.allocatedTotalTry).toBe(100);
        for (const r of fixedDist.rows) {
          expect(r.fullMargin).toBe(
            profitability(r.revenue, (r.directCost ?? 0) + r.allocatedOverhead).margin,
          );
        }

        const ruleAudit = await adminPool.query<{ action: string }>(
          `select action from public.audit_logs
            where entity_table = 'cost_allocation_rules' and entity_id = $1`,
          [updatedRule.id],
        );
        expect(ruleAudit.rows.map((r) => r.action)).toContain("update_cost_allocation_rule");

        // Varsayılan kural durumunu geri yükle (phase30-verify uyumu için)
        if (origCommonRule) {
          await adminPool.query(
            `update public.cost_allocation_rules
                set allocation_basis = $2,
                    fixed_percent = $3::numeric,
                    is_active = $4
              where code = $1`,
            [
              origCommonRule.code,
              origCommonRule.allocationBasis,
              origCommonRule.fixedPercent,
              origCommonRule.isActive,
            ],
          );
        }

        // `/api/analytics/export` POST uç noktası üzerinden gerçek HTTP XLSX üretimi ve geri okuma doğrulaması
        mockedSessionUser = {
          id: actors.finance_manager,
          username: "f52-finance_manager",
          displayName: "F5.2 FM",
          role: "finance_manager",
        };
        const bridgeNow = await loadActualCostBridge(adminPool);
        const costModelsNow = await loadCostModels(adminPool);
        const dsExport = buildPartProfitabilityDataset({
          storedRows: partsAfterFx,
          bridge: bridgeNow,
          costModels: costModelsNow,
          basis: "actual",
        });
        const expReq = new Request("http://localhost/api/analytics/export", {
          method: "POST",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            filename: "f52-parca-karlilik-fiili",
            sheets: [{ name: "Parça Kârlılık", rows: dsExport.exportSheetRows }],
          }),
        });
        const expRes = await exportAnalyticsPost(expReq);
        expect(expRes.status).toBe(200);
        const expBytes = Buffer.from(await expRes.arrayBuffer());
        const expWb = new ExcelJS.Workbook();
        await expWb.xlsx.load(expBytes as unknown as ExcelJS.Buffer);
        const expWs = expWb.getWorksheet("Parça Kârlılık")!;
        expect(expWs.getRow(1).getCell(2).value).toBe("Baz & Senaryo");
        expect(expWs.getRow(2).getCell(2).value).toBe("Fiili (7xx Defter) · normal");
      },
      PG_TEST_TIMEOUT_MS,
    );

    it(
      "4) Gerçek PostgreSQL 16 5-Rol RLS (`42501`) ve Çoklu Tüzel Kişilik (`MAS-HQ` vs `MAS-SUB`) RESTRICTIVE Veri İzolasyonu",
      async () => {
        await resetDomainTables();

        for (const role of ["viewer", "finance_operator", "finance_approver"] as const) {
          await runAsUser({ id: actors[role], role }, async () => {
            const p = getPool();
            await expect(
              p.query(
                `insert into public.cost_models (model_name, scenario_type, total_fixed_cost)
                 values ('Yetkisiz Model', 'normal', 1000)`,
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              p.query(
                `insert into public.production_parts (part_code, part_name, quantity)
                 values ('UNAUTH-1', 'Yetkisiz Parça', 1)`,
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              p.query(
                `insert into public.products (code, name, is_active)
                 values ('UNAUTH-PRD', 'Yetkisiz Ürün', true)`,
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              p.query(
                `insert into public.customer_rate_cards (customer_label, operation_type, rate_per_minute, currency)
                 values ('Yetkisiz Tarife', 'torna', 10, 'TRY')`,
              ),
            ).rejects.toMatchObject({ code: "42501" });
          });
        }

        await runAsUser({ id: actors.finance_manager, role: "finance_manager" }, async () => {
          await expect(
            getPool().query(
              `insert into public.cost_allocation_rules (code, description, cost_kind, allocation_basis, is_active)
               values ('UNAUTH-RULE', 'FM Yetkisiz Kural', 'common', 'equal_split', true)`,
            ),
          ).rejects.toMatchObject({ code: "42501" });
        });

        const subEntityRes = await adminPool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB', 'MAS İhracat Yan Sanayi A.Ş.', '6120009999', 'TRY', false, true)
           returning id::text as id`,
        );
        const subEntityId = subEntityRes.rows[0]!.id;

        const ccHqRes = await adminPool.query<{ id: string }>(
          `insert into public.cost_centers (code, name, legal_entity_id)
           values ('CC-HQ', 'HQ Ana Merkez', $1::uuid) returning id::text as id`,
          [defaultEntityId],
        );
        const prjHqRes = await adminPool.query<{ id: string }>(
          `insert into public.projects (code, name, is_active, legal_entity_id)
           values ('PRJ-HQ', 'HQ Savunma Projesi', true, $1::uuid) returning id::text as id`,
          [defaultEntityId],
        );
        const partyRes = await createCounterparty(
          adminPool,
          { name: "Grup Ortak Müşteri", partyType: "customer", taxNumber: "5252525401" },
          actors.finance_manager,
        );

        // MAS-HQ ve MAS-SUB için tüzel kişilik etiketli fatura ve 770 yönetim defteri kayıtlarını hazırla
        const hqInv = await createInvoice(
          adminPool,
          {
            direction: "sales",
            invoiceNo: "HQ-INV-01",
            partyId: partyRes.partyId,
            issueDate: "2026-10-10",
            dueDate: "2026-11-10",
            currency: "TRY",
            costCenterId: ccHqRes.rows[0]!.id,
            projectId: prjHqRes.rows[0]!.id,
            lines: [{ description: "HQ Satış", quantity: 1, unitPrice: 50000, taxRate: 0, costCenterId: ccHqRes.rows[0]!.id, projectId: prjHqRes.rows[0]!.id }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: hqInv.invoiceId, status: "open" }, actors.finance_manager);
        await adminPool.query(`alter table public.invoices disable trigger user`);
        await adminPool.query(`update public.invoices set legal_entity_id = $1::uuid where id = $2::uuid`, [
          defaultEntityId,
          hqInv.invoiceId,
        ]);
        await adminPool.query(`alter table public.invoices enable trigger user`);

        const hqJe = await postManualManagementAdjustment(
          adminPool,
          {
            entryDate: "2026-10-12",
            description: "HQ 770 Ortak Gider 30.000 TRY",
            status: "posted",
            lines: [
              { accountCode: "770", debitNative: 30000, creditNative: 0 },
              { accountCode: "100", debitNative: 0, creditNative: 30000 },
            ],
          },
          actors.finance_manager,
        );
        await adminPool.query(`alter table public.management_journal_entries disable trigger user`);
        await adminPool.query(
          `update public.management_journal_entries set legal_entity_id = $1::uuid where legal_entity_id is null or id = $2::uuid`,
          [defaultEntityId, hqJe.entryId],
        );
        await adminPool.query(`alter table public.management_journal_entries enable trigger user`);

        const ccSubRes = await adminPool.query<{ id: string }>(
          `insert into public.cost_centers (code, name, legal_entity_id)
           values ('CC-SUB', 'SUB İhracat Merkezi', $1::uuid) returning id::text as id`,
          [subEntityId],
        );
        const prjSubRes = await adminPool.query<{ id: string }>(
          `insert into public.projects (code, name, is_active, legal_entity_id)
           values ('PRJ-SUB', 'SUB Otomasyon Projesi', true, $1::uuid) returning id::text as id`,
          [subEntityId],
        );

        const subInv = await createInvoice(
          adminPool,
          {
            direction: "sales",
            invoiceNo: "SUB-INV-01",
            partyId: partyRes.partyId,
            issueDate: "2026-10-10",
            dueDate: "2026-11-10",
            currency: "TRY",
            costCenterId: ccSubRes.rows[0]!.id,
            projectId: prjSubRes.rows[0]!.id,
            lines: [{ description: "SUB Satış", quantity: 1, unitPrice: 20000, taxRate: 0, costCenterId: ccSubRes.rows[0]!.id, projectId: prjSubRes.rows[0]!.id }],
          },
          actors.finance_manager,
        );
        await changeInvoiceStatus(adminPool, { invoiceId: subInv.invoiceId, status: "open" }, actors.finance_manager);
        await adminPool.query(`alter table public.invoices disable trigger user`);
        await adminPool.query(`update public.invoices set legal_entity_id = $1::uuid where id = $2::uuid`, [
          subEntityId,
          subInv.invoiceId,
        ]);
        await adminPool.query(`alter table public.invoices enable trigger user`);

        const subJe = await postManualManagementAdjustment(
          adminPool,
          {
            entryDate: "2026-10-12",
            description: "SUB 770 Ortak Gider 12.000 TRY",
            status: "posted",
            lines: [
              { accountCode: "770", debitNative: 12000, creditNative: 0 },
              { accountCode: "100", debitNative: 0, creditNative: 12000 },
            ],
          },
          actors.finance_manager,
        );
        await adminPool.query(`alter table public.management_journal_entries disable trigger user`);
        await adminPool.query(
          `update public.management_journal_entries
              set legal_entity_id = $1::uuid
            where id = $2::uuid or source_id = $3::uuid`,
          [subEntityId, subJe.entryId, subInv.invoiceId],
        );
        await adminPool.query(`alter table public.management_journal_entries enable trigger user`);

        await upsertCostModelManual(
          adminPool,
          { scenarioType: "normal", costCategory: "personel", monthlyAmount: 9000 },
          actors.finance_manager,
        );
        await upsertOperationRatesManual(
          adminPool,
          { scenarioType: "normal", effectiveMonthlyMinutes: 600, tornaRateTLPerMin: 15, frezeRateTLPerMin: 15 },
          actors.finance_manager,
        );

        // A) MAS-SUB aktif tüzel kişilik oturumu: yalnız MAS-SUB verileri görünür, MAS-HQ sızmaz!
        await runAsUser(
          { id: actors.finance_manager, role: "finance_manager" },
          async () => {
            const p = getPool();
            const subCenters = await loadCostCenterProfitability(p);
            expect(subCenters.map((c) => c.code)).toEqual(["CC-SUB"]);
            expect(subCenters[0]!.revenue).toBe(20000);

            const subProjects = await loadProjectProfitability(p);
            expect(subProjects.map((pr) => pr.code)).toEqual(["PRJ-SUB"]);
            expect(subProjects[0]!.revenue).toBe(20000);

            const subPool = await loadOverheadPoolAndInventorySnapshot(p);
            expect(subPool.indirectOverheadPoolTry).toBe(12000);

            const subBridge = await loadActualCostBridge(p, { asOfDate: "2026-10-31", lookbackMonths: 3 });
            expect(subBridge.avgMonthlyOpex760_770ExclDaTry).toBe(12000);
            expect(subBridge.actualFullBreakEvenTlPerMin).toBe(20); // 12.000 / 600 = 20,00 TL/dk

            await expect(
              p.query(
                `insert into public.cost_centers (code, name, legal_entity_id)
                 values ('CROSS-ENTITY-HACK', 'Yetkisiz HQ Merkez', $1::uuid)`,
                [defaultEntityId],
              ),
            ).rejects.toMatchObject({ code: "42501" });
          },
          subEntityId,
        );

        // B) MAS-HQ aktif tüzel kişilik oturumu: yalnız MAS-HQ verileri görünür, MAS-SUB sızmaz!
        await runAsUser(
          { id: actors.finance_manager, role: "finance_manager" },
          async () => {
            const p = getPool();
            const hqCenters = await loadCostCenterProfitability(p);
            expect(hqCenters.map((c) => c.code)).toEqual(["CC-HQ"]);
            expect(hqCenters[0]!.revenue).toBe(50000);

            const hqPool = await loadOverheadPoolAndInventorySnapshot(p);
            expect(hqPool.indirectOverheadPoolTry).toBe(30000);

            const hqBridge = await loadActualCostBridge(p, { asOfDate: "2026-10-31", lookbackMonths: 3 });
            expect(hqBridge.avgMonthlyOpex760_770ExclDaTry).toBe(30000);
            expect(hqBridge.actualFullBreakEvenTlPerMin).toBe(50); // 30.000 / 600 = 50,00 TL/dk
          },
          defaultEntityId,
        );

        await runAsUser(
          { id: actors.finance_manager, role: "finance_manager" },
          async () => {
            const p = getPool();
            const allCenters = await loadCostCenterProfitability(p);
            expect(allCenters.map((c) => c.code).sort()).toEqual(["CC-HQ", "CC-SUB"]);
            const allPool = await loadOverheadPoolAndInventorySnapshot(p);
            expect(allPool.indirectOverheadPoolTry).toBe(42000);
          },
          null,
        );
      },
      PG_TEST_TIMEOUT_MS,
    );
  },
);
