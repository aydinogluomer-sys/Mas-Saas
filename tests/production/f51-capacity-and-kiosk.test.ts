/**
 * F5.1 · Kapasite ve Kiosk — Kanonik Uçtan Uca Doğrulama Test Paketi (`G08` + 5-Rol Kiosk RBAC/RLS + İdempotency)
 *
 * Kapsam (Master Plan §3, §4 F5.1, §5 Sekme 14 ve Ek B `G08`):
 *  1. Parça/Operasyon Süreleri, Makine, Vardiya ve Kapasite/Darboğaz Doğrulaması (`G08`):
 *     - Bağımsız `Big` test oracle'ı ile `14_KAPASITE` (`torna_dk`, `freze_dk`, `diger_operasyon_dk` × `adet`) +
 *       `15_MALIYET` yüklemesi sonrası makine bazlı yük (`270` torna + `180` freze = `450 dk`),
 *       kullanılabilir kapasite (`600 dk`), doluluk oranı (`%75,0` = `0.75`), boş kapasite (`150 dk`) ve
 *       aşırı yük darboğaz bayrağı (`utilization > 1.0`, `over_capacity_minutes > 0`, `Kapasite aşıldı` grafik anotasyonu).
 *     - Vardiya Değişimi (`1` vardiya -> `2` vardiya), çalışma günü (`20 -> 22`) ve verim oranı (`%100 -> %85` / `%80`)
 *       güncellemelerinde hem V2 çalışma kitabı yeniden yüklemesi, hem manuel kapasite parametresi (`upsertCapacityParameterAction`),
 *       hem de canlı iş istasyonları (`work_centers` + `loadWorkOrdersAndOee`) üzerinde kullanılabilir makine dakikasının ve
 *       doluluk oranının deterministik olarak güncellenmesi.
 *     - Eksik Süre (`BLANK != ZERO`): Operasyon süresi `NULL` olan parçada sürenin asla `0` sayılmaması
 *       (`missing_operation_time` / `needs_review` bayrağı ve `null` maliyet/marj korunur).
 *     - Çift Kayıt & Yeniden Yükleme: Aynı çalışma kitabının, parçanın, iş istasyonunun veya iş emrinin tekrar
 *       yüklenmesinde/gönderilmesinde `0` kopya kayıt oluşması (`work_orders.order_no` tekillik kısıtı dahil).
 *  2. Kiosk İşlem Akışı ve Düşük Yetkili Kiosk Rol Sınırları (`/production/kiosk`):
 *     - Tüm 5 rol (`viewer`, `finance_operator`, `finance_approver`, `finance_manager`, `admin`) altında hem
 *       Server Action (`requireActionPermission` -> `FORBIDDEN`, `0` DB sorgusu) hem de gerçek PostgreSQL 16 RLS
 *       (`mas_radar_viewer`, `mas_radar_finance_approver` -> SQLSTATE `42501`) katmanında yazma yetkisiz rollerin
 *       iş emri başlatma / tamamlama / duruş / sağlam-fire kaydı girişimlerinin reddedilmesi ("düşük yetkili kiosk senaryosu").
 *     - Yetkili operatörün (`finance_operator`, `finance_manager`, `admin`) kiosk işlemlerinin:
 *       * iş emri durum geçişini (`planned -> in_progress -> completed`), sağlam/fire miktarını, duruş süresini ve
 *         canlı OEE (`Availability × Performance × Quality`) metriklerini bağımsız oracle ile birebir aynı hesaplaması,
 *       * `public.audit_logs` üzerinde tam `before_data` / `after_data` izi bırakması,
 *       * eşzamanlı çift tıklama (`Promise.all`) ve form tekrar gönderiminde (`idempotencyKey`) mükerrer üretim/fire/duruş
 *         veya ikinci `audit_logs` satırı açmaması (`deduplicated: true`),
 *       * hiçbir finansal defter tablosunu (`payments`, `payment_instances`, `invoices`, `invoice_lines`,
 *         `management_journal_entries`, `management_journal_lines`, `cash_accounts`, `bank_accounts`,
 *         `bank_transactions`, `checks`, `loans`) değiştirmemesi (`0` finansal mutasyon).
 *
 * Güvenlik Kuralı: Yalnız harcanabilir sentetik veritabanına (`isDisposableDatabaseName === true`, `mas_radar_f51_verify`)
 * bağlanır; `mas_radar_dev` canlı veritabanına KESİNLİKLE bağlanmaz.
 */

import Big from "big.js";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, DB_ROLE, can, canSeeRoute, type AppRole } from "@/lib/authz/matrix";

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

  return {
    ...actual,
    getRequestUser,
    requireSession,
    requireActionPermission,
  };
});

import {
  createWorkOrderAction,
  transitionWorkOrderStatusAction,
  upsertCapacityParameterAction,
  upsertProductionPartAction,
  upsertWorkCenterAction,
} from "@/app/(dashboard)/production/actions";
import {
  kioskCompleteWorkOrderAction,
  kioskRecordOutputAndScrapAction,
  kioskReportDowntimeAction,
  kioskStartWorkOrderAction,
} from "@/app/(dashboard)/production/kiosk/actions";
import { capacityModel } from "@/lib/analytics/models";
import { getPool, runAsUser } from "@/lib/db";
import { DomainError } from "@/lib/domain-error";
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
import {
  loadCapacityDemand,
  loadCapacityModels,
  loadCostModels,
  loadMachineMinuteAllocations,
  loadPartProfitability,
  recalculateActivePartProfitability,
} from "@/lib/production/engine";
import {
  computeSingleOrderOee,
  computeWorkCenterCapacity,
  createWorkOrder,
  loadWorkCenters,
  loadWorkOrdersAndOee,
  upsertWorkCenter,
} from "@/lib/production/erp-lite";
import {
  executeKioskCompleteWorkOrder,
  executeKioskRecordOutputAndScrap,
  executeKioskReportDowntime,
  executeKioskStartWorkOrder,
} from "@/lib/production/kiosk-workflow";
import { partProfitability } from "@/lib/production/rules";
import {
  computeAllocationUtilization,
  evaluateCapacityAllocationSummary,
  syncCapacityMinuteAllocations,
} from "@/lib/production/shopfloor-capacity";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { buildGoldenV2WorkbookBuffer } from "../fixtures/pr-golden/generator";
import { GOLDEN_PR_ORACLE, oraCapacityAndUnitCost } from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ── Bağımsız Saf `Big` Test Oracle Yardımcıları (`src/` kodundan tamamen bağımsız) ────────── */

function oraWorkCenterMonthlyCapacity(params: {
  machines: number;
  shiftsPerDay: number;
  shiftMinutes: number;
  workingDays: number;
  targetOeePct: number;
}): { grossMinutes: number; effectiveMinutes: number } {
  const gross = new Big(params.machines)
    .times(params.shiftsPerDay)
    .times(params.shiftMinutes)
    .times(params.workingDays);
  const effective = gross.times(params.targetOeePct).div(100);
  return {
    grossMinutes: Number(gross.round(2, Big.roundHalfUp).toFixed(2)),
    effectiveMinutes: Number(effective.round(2, Big.roundHalfUp).toFixed(2)),
  };
}

function oraShopfloorOee(params: {
  plannedQty: number;
  goodQty: number;
  scrapQty: number;
  plannedMinutes: number;
  actualRunMinutes: number;
  downtimeMinutes: number;
}): {
  availabilityPct: number;
  performancePct: number;
  qualityPct: number;
  oeePct: number;
} {
  const run = new Big(params.actualRunMinutes);
  const down = new Big(params.downtimeMinutes);
  const totalScheduled = run.plus(down);
  const good = new Big(params.goodQty);
  const totalOutput = good.plus(params.scrapQty);
  const idealCycle = new Big(params.plannedMinutes).div(params.plannedQty);

  const availRaw = run.div(totalScheduled);
  const avail = availRaw.gt(1) ? new Big(1) : availRaw;
  const perfRaw = totalOutput.times(idealCycle).div(run);
  const perf = perfRaw.gt(1) ? new Big(1) : perfRaw;
  const qualRaw = good.div(totalOutput);
  const qual = qualRaw.gt(1) ? new Big(1) : qualRaw;
  const oee = avail.times(perf).times(qual);

  return {
    availabilityPct: Number(avail.times(100).round(2, Big.roundHalfUp).toFixed(2)),
    performancePct: Number(perf.times(100).round(2, Big.roundHalfUp).toFixed(2)),
    qualityPct: Number(qual.times(100).round(2, Big.roundHalfUp).toFixed(2)),
    oeePct: Number(oee.times(100).round(2, Big.roundHalfUp).toFixed(2)),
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

async function buildScopedV2Buffer(
  sheetsData: Record<string, Array<Record<string, unknown>>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const readme = wb.addWorksheet(README_SHEET);
  readme.addRow(["MAS Nakit Radar — F5.1 Kapasite, Vardiya ve Darboğaz Doğrulama Şablonu"]);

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

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf Bağımsız Oracle & 5-Rol Server Action RBAC Kapısı (Bellek-İçi Deterministik)
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describe("F5.1 · Bağımsız Oracle Mutabakatı (G08, Vardiya 1->2, Darboğaz, OEE ve BLANK != ZERO)", () => {
  beforeEach(() => {
    mockedSessionUser = undefined;
    mockRevalidatePath.mockClear();
    mockRedirect.mockClear();
  });

  it("G08 kapasite (%75 = 450/600 dk, 150 dk boş), aşırı yük darboğazı (>1.0) ve diger_operasyon_dk hesabını bağımsız oracle ile doğrular", () => {
    const g08Ora = oraCapacityAndUnitCost({
      availableMinutes: 600,
      distributableCostTry: 9000,
      parts: [
        { code: "MAS-FL-100", quantity: 30, tornaMin: 6, frezeMin: 4, otherMin: 0, unitSalePriceTry: 250 },
        { code: "MAS-ML-200", quantity: 10, tornaMin: 9, frezeMin: 6, otherMin: 0, unitSalePriceTry: 600 },
        { code: "MAS-KP-300", quantity: 50, tornaMin: null, frezeMin: null, otherMin: null, unitSalePriceTry: 150 },
      ],
    });

    expect(g08Ora.requiredMinutesKnown).toBe(450);
    expect(g08Ora.unmeasuredPartCount).toBe(1);
    expect(g08Ora.utilizationRatio).toBe(0.75);
    expect(g08Ora.utilizationPct).toBe(75);
    expect(g08Ora.spareMinutes).toBe(150);

    const g08Util = computeAllocationUtilization(450, 600);
    expect(g08Util).toEqual({
      utilization: 0.75,
      idle: 150,
      over: 0,
      isOverloaded: false,
    });

    // Aşırı yük (darboğaz): diger_operasyon_dk dahil 750 dk talep / 600 dk mevcut -> 1.25 (%125), +150 dk aşım
    const overOra = oraCapacityAndUnitCost({
      availableMinutes: 600,
      distributableCostTry: 9000,
      parts: [
        { code: "MAS-OVR-01", quantity: 30, tornaMin: 10, frezeMin: 8, otherMin: 7, unitSalePriceTry: 500 },
      ],
    });
    expect(overOra.requiredMinutesKnown).toBe(750);
    expect(overOra.utilizationRatio).toBe(1.25);
    expect(overOra.utilizationPct).toBe(125);
    expect(overOra.spareMinutes).toBe(-150);

    const overSummary = evaluateCapacityAllocationSummary([
      {
        operation_type: "torna",
        machine_count: 1,
        demand_minutes: 300,
        available_minutes: 600,
        utilization_rate: 0.5,
        idle_minutes: 300,
        over_capacity_minutes: 0,
        capacity_model_name: "Standart Kapasite Modeli (normal)",
        source_workbook_id: null,
        source_sheet_id: null,
      },
      {
        operation_type: "freze",
        machine_count: 1,
        demand_minutes: 240,
        available_minutes: 600,
        utilization_rate: 0.4,
        idle_minutes: 360,
        over_capacity_minutes: 0,
        capacity_model_name: "Standart Kapasite Modeli (normal)",
        source_workbook_id: null,
        source_sheet_id: null,
      },
      {
        operation_type: "total",
        machine_count: 2,
        demand_minutes: 750,
        available_minutes: 600,
        utilization_rate: 1.25,
        idle_minutes: 0,
        over_capacity_minutes: 150,
        capacity_model_name: "Standart Kapasite Modeli (normal)",
        source_workbook_id: null,
        source_sheet_id: null,
      },
    ]);
    expect(overSummary.isOverCapacityBottleneck).toBe(true);
    expect(overSummary.overCapacityMinutes).toBe(150);
    expect(overSummary.idleMinutes).toBe(0);
    expect(overSummary.utilizationPct).toBe(125);
    expect(overSummary.overloadedOperations).toEqual(["total"]);

    const chart = capacityModel(
      [
        {
          operation_type: "total",
          utilization_rate: 1.25,
          capacity_model_name: "Standart Kapasite Modeli (normal)",
        },
      ],
      "2026-11-28",
    );
    expect(chart.annotations).toEqual([
      {
        pointKey: "Standart Kapasite Modeli (normal):total",
        label: "Kapasite aşıldı",
        severity: "critical",
      },
    ]);
  });

  it("Vardiya (1 -> 2 vardiya), çalışma günü ve hedef OEE değişiminde iş istasyonu kapasitesini ve canlı OEE hesabını bağımsız oracle ile doğrular", () => {
    const ora1Shift = oraWorkCenterMonthlyCapacity({
      machines: 2,
      shiftsPerDay: 1,
      shiftMinutes: 480,
      workingDays: 22,
      targetOeePct: 80,
    });
    const app1Shift = computeWorkCenterCapacity({
      machineCount: 2,
      shiftsPerDay: 1,
      shiftMinutes: 480,
      workingDaysPerMonth: 22,
      targetOeePct: 80,
      hourlyPowerKw: 15,
      standardRatePerMinTry: 20,
    });
    expect(app1Shift.grossMonthlyMinutes).toBe(ora1Shift.grossMinutes); // 21120
    expect(app1Shift.targetEffectiveMinutes).toBe(ora1Shift.effectiveMinutes); // 16896

    const ora2Shift = oraWorkCenterMonthlyCapacity({
      machines: 2,
      shiftsPerDay: 2,
      shiftMinutes: 480,
      workingDays: 22,
      targetOeePct: 80,
    });
    const app2Shift = computeWorkCenterCapacity({
      machineCount: 2,
      shiftsPerDay: 2,
      shiftMinutes: 480,
      workingDaysPerMonth: 22,
      targetOeePct: 80,
      hourlyPowerKw: 15,
      standardRatePerMinTry: 20,
    });
    expect(app2Shift.grossMonthlyMinutes).toBe(ora2Shift.grossMinutes); // 42240 (tam 2x)
    expect(app2Shift.targetEffectiveMinutes).toBe(ora2Shift.effectiveMinutes); // 33792 (tam 2x)

    // OEE bağımsız oracle: 50 planlanan (250 dk -> 5 dk/ad), 45 sağlam + 5 fire = 50 çıktı, 225 dk çalışma, 25 dk duruş
    const oraOee = oraShopfloorOee({
      plannedQty: 50,
      goodQty: 45,
      scrapQty: 5,
      plannedMinutes: 250,
      actualRunMinutes: 225,
      downtimeMinutes: 25,
    });
    const appOee = computeSingleOrderOee({
      plannedQty: 50,
      goodQty: 45,
      scrapQty: 5,
      plannedMinutes: 250,
      actualRunMinutes: 225,
      downtimeMinutes: 25,
      status: "in_progress",
    });
    expect(appOee).toEqual(oraOee);
    expect(appOee).toEqual({
      availabilityPct: 90,
      performancePct: 100,
      qualityPct: 90,
      oeePct: 81,
    });

    // BLANK != ZERO: tüm operasyon süreleri NULL olan parçada süre 0 sayılmaz
    const nullTimePart = partProfitability(
      {
        code: "MAS-KP-300",
        name: "Süresiz Parça",
        quantity: 50,
        tornaMinutesPerUnit: null,
        frezeMinutesPerUnit: null,
        otherOperationMinutesPerUnit: null,
        revenue: 7500,
      },
      15,
      15,
      15,
    );
    expect(nullTimePart.missingOperationTime).toBe(true);
    expect(nullTimePart.estimatedTotalCost).toBeNull();
    expect(nullTimePart.estimatedMargin).toBeNull();
    expect(nullTimePart.confidence).toBe("needs_review");
  });

  it("Düşük yetkili kiosk RBAC matrisi: 5 rolün tamamında /production/kiosk görünürlük ve Server Action yazma sınırlarını (viewer & finance_approver -> FORBIDDEN, 0 DB sorgusu) doğrular", async () => {
    // 1. Statik matris doğrulaması (5 rol)
    for (const role of APP_ROLES) {
      expect(canSeeRoute(role, "/production")).toBe(true);
      expect(canSeeRoute(role, "/production/capacity")).toBe(true);
      expect(canSeeRoute(role, "/production/kiosk")).toBe(true);
      expect(can(role, "work_orders", "select")).toBe(true);
    }

    expect(can("viewer", "work_orders", "update")).toBe(false);
    expect(can("finance_approver", "work_orders", "update")).toBe(false);
    expect(can("finance_operator", "work_orders", "update")).toBe(true);
    expect(can("finance_manager", "work_orders", "update")).toBe(true);
    expect(can("admin", "work_orders", "update")).toBe(true);

    // 2. Düşük yetkili roller (viewer, finance_approver) Server Action katmanında DB'ye hiç gitmeden FORBIDDEN alır
    const connectSpy = vi.spyOn(Pool.prototype, "connect");
    const querySpy = vi.spyOn(Pool.prototype, "query");
    try {
      for (const lowRole of ["viewer", "finance_approver"] as const) {
        mockedSessionUser = {
          id: "00000000-0000-4000-8000-000000000091",
          username: `kiosk-${lowRole}`,
          displayName: `Kiosk ${lowRole}`,
          role: lowRole,
        };

        const woId = "11111111-1111-4111-8111-111111111111";

        const fdStart = new FormData();
        fdStart.set("workOrderId", woId);
        await expect(kioskStartWorkOrderAction(fdStart)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });

        const fdDown = new FormData();
        fdDown.set("workOrderId", woId);
        fdDown.set("addedDowntimeMinutes", "15");
        fdDown.set("downtimeReason", "Tezgâh arızası");
        await expect(kioskReportDowntimeAction(fdDown)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });

        const fdOut = new FormData();
        fdOut.set("workOrderId", woId);
        fdOut.set("addedGoodQty", "5");
        fdOut.set("addedScrapQty", "1");
        fdOut.set("addedRunMinutes", "20");
        await expect(kioskRecordOutputAndScrapAction(fdOut)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });

        const fdDone = new FormData();
        fdDone.set("workOrderId", woId);
        await expect(kioskCompleteWorkOrderAction(fdDone)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });

        await expect(createWorkOrderAction(fdStart)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(transitionWorkOrderStatusAction(fdStart)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }

      // Reference sınıfı (capacity_models, work_centers): finance_operator dahil ilk 3 rol FORBIDDEN alır
      for (const nonRefRole of ["viewer", "finance_operator", "finance_approver"] as const) {
        mockedSessionUser = {
          id: "00000000-0000-4000-8000-000000000092",
          username: `cap-${nonRefRole}`,
          displayName: `Cap ${nonRefRole}`,
          role: nonRefRole,
        };
        const fdCap = new FormData();
        fdCap.set("name", "Yetkisiz Vardiya Modeli");
        await expect(upsertCapacityParameterAction(fdCap)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await expect(upsertWorkCenterAction(fdCap)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }

      expect(connectSpy).not.toHaveBeenCalled();
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      connectSpy.mockRestore();
      querySpy.mockRestore();
    }
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — Harcanabilir PostgreSQL 16 (`mas_radar_f51_verify`) Canlı Entegrasyon & RLS Paketi
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F5.1 · Harcanabilir PostgreSQL 16 (mas_radar_f51_verify): Kapasite/Vardiya/Darboğaz (G08) ve 5-Rol Kiosk RLS + İdempotency + Sıfır Finansal Mutasyon",
  () => {
    let adminPool: Pool;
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
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.management_journal_lines disable trigger user");
        await client.query("alter table public.management_journal_entries disable trigger user");
        await client.query("delete from public.management_journal_lines");
        await client.query("delete from public.management_journal_entries");
        await client.query("alter table public.management_journal_entries enable trigger user");
        await client.query("alter table public.management_journal_lines enable trigger user");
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
        await client.query("delete from public.projects");
        await client.query("delete from public.budget_lines");
        await client.query("delete from public.budgets");
        await client.query("delete from public.fx_positions");
        await client.query("delete from public.import_external_keys");
        await client.query("delete from public.mapping_reviews");
        await client.query("delete from public.import_rows");
        await client.query("delete from public.source_sheets");
        await client.query("delete from public.source_workbooks");
        // Varsayılan 4 iş istasyonunu deterministik baz değerlerine sıfırla
        await client.query("delete from public.work_centers where code not in ('WC-FREZE', 'WC-TORNA', 'WC-TASLAMA', 'WC-MONTAJ')");
        await client.query(`
          update public.work_centers
             set machine_count = case code when 'WC-FREZE' then 3 when 'WC-TORNA' then 2 else 1 end,
                 shifts_per_day = case when code in ('WC-FREZE', 'WC-TORNA') then 2 else 1 end,
                 shift_minutes = 480,
                 working_days_per_month = 22,
                 target_oee_pct = case code
                   when 'WC-FREZE' then 82.00
                   when 'WC-TORNA' then 84.00
                   when 'WC-TASLAMA' then 78.00
                   else 88.00
                 end,
                 is_active = true
        `);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_DB_URL!;
      adminPool = new Pool({
        connectionString: ownerConn,
        max: 2,
        connectionTimeoutMillis: 90_000,
      });

      const dbRes = await adminPool.query<{ d: string }>("select current_database() as d");
      const currentDb = dbRes.rows[0]!.d;
      if (!isDisposableDatabaseName(currentDb) || currentDb === "mas_radar_dev") {
        throw new Error(`GÜVENLİK İHLALİ: '${currentDb}' harcanabilir doğrulama veritabanı değil!`);
      }

      for (const role of APP_ROLES) {
        const uRes = await adminPool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-NOT-A-SECRET', $2, $3, true, false)
           on conflict (username) do update
             set role = excluded.role,
                 is_active = true,
                 must_change_password = false
           returning id::text as id`,
          [`f51-${role}`, `F5.1 ${role}`, role],
        );
        actors[role] = uRes.rows[0]!.id;
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    beforeEach(() => {
      mockedSessionUser = undefined;
      mockRevalidatePath.mockClear();
      mockRedirect.mockClear();
    });

    afterAll(async () => {
      await getPool().end().catch(() => undefined);
      await adminPool?.end();
    });

    it(
      "1) G08 Kapasite, Operasyon Süreleri (torna/freze/diger × adet), Boş Kapasite (150 dk), Eksik Süre (BLANK != ZERO) ve 2. Geçiş Sıfır Kopya Doğrulaması",
      async () => {
        await resetDomainTables();
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        const prevClient = await adminPool.connect();
        let previewRes: Awaited<ReturnType<typeof previewImport>>;
        try {
          previewRes = await previewImport(
            prevClient,
            golden.buffer,
            "f51-golden-pass1.xlsx",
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
          "f51-golden-pass1.xlsx",
          actors.finance_manager,
          previewRes.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit1.ok).toBe(true);
        if (!commit1.ok) throw new Error(commit1.rejection.detail ?? commit1.rejection.message);
        expect(verifyPreviewCommitParity(previewRes.report, commit1.outcome.result).matches).toBe(true);

        const g08 = GOLDEN_PR_ORACLE.cases.G08.expectedMetrics;

        // Bağımsız SQL + Big oracle mutabakatı
        const rawParts = await adminPool.query<{
          part_code: string;
          quantity: number;
          torna_minutes: string | null;
          freze_minutes: string | null;
          other_operation_minutes: string | null;
        }>(
          `select part_code, quantity, torna_minutes::text, freze_minutes::text, other_operation_minutes::text
             from public.production_parts
            order by part_code asc`,
        );
        expect(rawParts.rows).toHaveLength(2); // MAS-KP-300 tüm süreleri NULL olduğu için domain'e 0 dk olarak yazılmaz!

        const independentTornaMin = rawParts.rows.reduce(
          (acc, r) => acc.plus(new Big(r.quantity).times(r.torna_minutes ?? 0)),
          new Big(0),
        );
        const independentFrezeMin = rawParts.rows.reduce(
          (acc, r) => acc.plus(new Big(r.quantity).times(r.freze_minutes ?? 0)),
          new Big(0),
        );
        const independentTotalMin = independentTornaMin.plus(independentFrezeMin);
        expect(Number(independentTornaMin.toFixed(2))).toBe(270); // 30*6 + 10*9
        expect(Number(independentFrezeMin.toFixed(2))).toBe(180); // 30*4 + 10*6
        expect(Number(independentTotalMin.toFixed(2))).toBe(g08.requiredMinutesKnown); // 450

        const capModels = await loadCapacityModels(adminPool);
        const normalCap = capModels.find((m) => m.scenarioType === "normal")!;
        const overtimeCap = capModels.find((m) => m.scenarioType === "overtime")!;
        expect(normalCap.monthlyMinutes).toBe(600);
        expect(overtimeCap.monthlyMinutes).toBe(840);

        const demand = await loadCapacityDemand(adminPool);
        expect(demand.demandMinutesPerYear).toBe(450);
        expect(demand.partCount).toBe(2);

        const allocs = await loadMachineMinuteAllocations(adminPool);
        const normalAllocs = allocs.filter((a) => a.capacity_model_name === normalCap.name);
        expect(normalAllocs.find((a) => a.operation_type === "torna")).toMatchObject({
          demand_minutes: 270,
          available_minutes: 600,
          utilization_rate: 0.45,
          idle_minutes: 330,
          over_capacity_minutes: 0,
        });
        expect(normalAllocs.find((a) => a.operation_type === "freze")).toMatchObject({
          demand_minutes: 180,
          available_minutes: 600,
          utilization_rate: 0.3,
          idle_minutes: 420,
          over_capacity_minutes: 0,
        });
        expect(normalAllocs.find((a) => a.operation_type === "total")).toMatchObject({
          demand_minutes: 450,
          available_minutes: 600,
          utilization_rate: 0.75,
          idle_minutes: 150,
          over_capacity_minutes: 0,
        });

        const evalSummary = evaluateCapacityAllocationSummary(normalAllocs, normalCap.sheetId);
        expect(evalSummary).toMatchObject({
          totalDemandMinutes: 450,
          totalAvailableMinutes: 600,
          utilizationRate: 0.75,
          utilizationPct: 75,
          idleMinutes: 150,
          overCapacityMinutes: 0,
          isOverCapacityBottleneck: false,
          horizonBasis: "monthly_plan",
        });

        // BLANK != ZERO doğrulaması: MAS-KP-300 (50 adet, NULL süreler) missing_operation_time olarak incelemede bekler
        const kp300Review = await adminPool.query<{ issue_type: string; status: string }>(
          `select issue_type, status
             from public.mapping_reviews
            where workbook_id = $1 and issue_type = 'missing_operation_time'`,
          [commit1.outcome.workbookId],
        );
        expect(kp300Review.rows).toEqual([{ issue_type: "missing_operation_time", status: "open" }]);

        // Yeniden yükleme idempotency: aynı çalışma kitabı tekrar yüklendiğinde 0 kopya parça / kapasite modeli oluşur
        const commit2 = await confirmImport(
          adminPool,
          golden.buffer,
          "f51-golden-pass2.xlsx",
          actors.finance_manager,
          golden.sha256,
          { role: "finance_manager" },
        );
        expect(commit2.ok).toBe(true);
        if (!commit2.ok) throw new Error(commit2.rejection.detail ?? commit2.rejection.message);
        expect(commit2.outcome.result.perTable.production_parts).toEqual({ inserted: 0, updated: 2 });
        expect(commit2.outcome.result.perTable.cost_model_items).toEqual({ inserted: 0, updated: 3 });

        const countsAfterPass2 = await adminPool.query<{
          parts: number;
          cap_models: number;
          alloc_rows: number;
        }>(
          `select
             (select count(*)::int from public.production_parts) as parts,
             (select count(*)::int from public.capacity_models) as cap_models,
             (select count(*)::int from public.machine_minute_allocations) as alloc_rows`,
        );
        expect(countsAfterPass2.rows[0]).toEqual({
          parts: 2,
          cap_models: 2, // normal + overtime
          alloc_rows: 6, // 3 (torna/freze/total) × 2 model
        });
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "2) Darboğaz (utilization > 1.0), diger_operasyon_dk, Eksik Süreli DB Parçası ve Vardiya Değişimi (1 Vardiya -> 2 Vardiya / Gün / Verim) Senkronizasyonu",
      async () => {
        await resetDomainTables();

        // Aşama A: 1 vardiya (10 saat × 60 × %100 = 600 dk) üzerinde diger_operasyon_dk dahil 750 dk talep -> %125 darboğaz!
        const bufShift1 = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F51-PART-MULTI",
              parca_kodu: "MAS-SHAFT-500",
              parca_adi: "Üç Operasyonlu Kardan Mili",
              adet: 30,
              torna_dk: 10,
              freze_dk: 8,
              diger_operasyon_dk: 7, // 30 × (10 + 8 + 7) = 750 dk toplam talep!
              satis_fiyati: 600,
              para_birimi: "TRY",
              calisma_gunu: 20,
              vardiya_sayisi: 1,
              verim_orani: 100,
            },
          ],
          "15_MALIYET": [
            {
              external_id: "F51-COST-SHIFT",
              senaryo: "normal",
              maliyet_kategorisi: "İşçilik",
              aciklama: "1 Vardiya Atölye İşçilik",
              aylik_tutar: 9000,
              para_birimi: "TRY",
              aylik_calisma_saati: 10,
              verim_orani: 100,
            },
          ],
        });

        const c1 = await confirmImport(
          adminPool,
          bufShift1,
          "f51-shift1-overload.xlsx",
          actors.finance_manager,
          sha256Hex(bufShift1),
          { role: "finance_manager" },
        );
        expect(c1.ok).toBe(true);

        const allocsShift1 = await loadMachineMinuteAllocations(adminPool);
        const totalShift1 = allocsShift1.find((a) => a.operation_type === "total")!;
        expect(totalShift1).toMatchObject({
          demand_minutes: 750, // 300 torna + 240 freze + 210 diger
          available_minutes: 600,
          utilization_rate: 1.25, // %125 > 1.0 darboğaz!
          idle_minutes: 0,
          over_capacity_minutes: 150,
        });
        expect(evaluateCapacityAllocationSummary(allocsShift1).isOverCapacityBottleneck).toBe(true);

        // Aşama B: V2 çalışma kitabında 1 vardiya -> 2 vardiya (10 saat -> 20 saat = 1.200 dk) yeniden yükleme
        const bufShift2 = await buildScopedV2Buffer({
          "14_KAPASITE": [
            {
              external_id: "F51-PART-MULTI",
              parca_kodu: "MAS-SHAFT-500",
              parca_adi: "Üç Operasyonlu Kardan Mili",
              adet: 30,
              torna_dk: 10,
              freze_dk: 8,
              diger_operasyon_dk: 7,
              satis_fiyati: 600,
              para_birimi: "TRY",
              calisma_gunu: 20,
              vardiya_sayisi: 2,
              verim_orani: 100,
            },
          ],
          "15_MALIYET": [
            {
              external_id: "F51-COST-SHIFT",
              senaryo: "normal",
              maliyet_kategorisi: "İşçilik",
              aciklama: "2 Vardiya Atölye İşçilik",
              aylik_tutar: 14400,
              para_birimi: "TRY",
              aylik_calisma_saati: 20,
              verim_orani: 100,
            },
          ],
        });

        const c2 = await confirmImport(
          adminPool,
          bufShift2,
          "f51-shift2-resolved.xlsx",
          actors.finance_manager,
          sha256Hex(bufShift2),
          { role: "finance_manager" },
        );
        expect(c2.ok).toBe(true);
        if (!c2.ok) throw new Error(c2.rejection.detail ?? c2.rejection.message);
        expect(c2.outcome.result.perTable.production_parts).toEqual({ inserted: 0, updated: 1 });
        expect(c2.outcome.result.perTable.cost_model_items).toEqual({ inserted: 0, updated: 1 });

        const allocsShift2 = await loadMachineMinuteAllocations(adminPool);
        const totalShift2 = allocsShift2.find((a) => a.operation_type === "total")!;
        expect(totalShift2).toMatchObject({
          demand_minutes: 750,
          available_minutes: 1200, // 2 vardiya: 600 -> 1.200 dk!
          utilization_rate: 0.625, // %62,5 (darboğaz kalktı!)
          idle_minutes: 450,
          over_capacity_minutes: 0,
        });
        expect(evaluateCapacityAllocationSummary(allocsShift2).isOverCapacityBottleneck).toBe(false);
        expect((await loadCostModels(adminPool))[0]!.breakEven).toBe(12); // 14.400 / 1.200 = 12 TRY/dk

        // Aşama C: Server Action (upsertCapacityParameterAction & upsertProductionPartAction) ile vardiya/gün/verim ve NULL süre testi
        mockedSessionUser = {
          id: actors.finance_manager,
          username: "f51-finance_manager",
          displayName: "F5.1 FM",
          role: "finance_manager",
        };

        await runAsUser({ id: actors.finance_manager, role: "finance_manager" }, async () => {
          // 1) Manuel kapasite parametresi: 1 vardiya (8 saat × 20 gün × %80 verim = 7.680 dk) -> ardından 2 vardiya (16 saat × 22 gün × %85 verim = 17.952 dk)
          const fdCap1 = new FormData();
          fdCap1.set("name", "Standart Kapasite Modeli (normal)");
          fdCap1.set("scenarioType", "normal");
          fdCap1.set("workDaysPerMonth", "20");
          fdCap1.set("hoursPerDay", "8");
          fdCap1.set("efficiencyRate", "0.80");
          fdCap1.set("backTo", "/production");
          let red1: unknown;
          try {
            await upsertCapacityParameterAction(fdCap1);
          } catch (e) {
            red1 = e;
          }
          expect(expectRedirectUrl(red1).searchParams.get("result")).toBe("kapasite-kaydedildi");

          const afterManualShift1 = (await loadMachineMinuteAllocations(getPool())).find(
            (a) => a.operation_type === "total",
          )!;
          // Bağımsız oracle: 20 * 8 * 60 * 0.80 = 7680 dk; 750 / 7680 = 0.097656
          const oraManual1 = Number(new Big(20).times(8).times(60).times("0.80").toFixed(2));
          expect(oraManual1).toBe(7680);
          expect(afterManualShift1.available_minutes).toBe(7680);
          expect(afterManualShift1.idle_minutes).toBe(6930);

          const fdCap2 = new FormData();
          fdCap2.set("name", "Standart Kapasite Modeli (normal)");
          fdCap2.set("scenarioType", "normal");
          fdCap2.set("workDaysPerMonth", "22");
          fdCap2.set("hoursPerDay", "16"); // 2 vardiya!
          fdCap2.set("efficiencyRate", "0.85");
          fdCap2.set("backTo", "/production");
          let red2: unknown;
          try {
            await upsertCapacityParameterAction(fdCap2);
          } catch (e) {
            red2 = e;
          }
          expect(expectRedirectUrl(red2).searchParams.get("result")).toBe("kapasite-kaydedildi");

          const oraManual2 = Number(new Big(22).times(16).times(60).times("0.85").toFixed(2));
          expect(oraManual2).toBe(17952);
          const afterManualShift2 = (await loadMachineMinuteAllocations(getPool())).find(
            (a) => a.operation_type === "total",
          )!;
          expect(afterManualShift2.available_minutes).toBe(17952);
          expect(afterManualShift2.idle_minutes).toBe(17202);

          // 2) Manuel parça ekleme (tüm süreler boş -> BLANK != ZERO: 0 dk maliyet uydurulmaz, missingPartCount = 1 olur)
          const fdNullPart = new FormData();
          fdNullPart.set("partCode", "MAS-NULL-OP");
          fdNullPart.set("partName", "Operasyon Süresi Henüz Ölçülmemiş Parça");
          fdNullPart.set("quantity", "25");
          fdNullPart.set("tornaMinutes", "");
          fdNullPart.set("frezeMinutes", "");
          fdNullPart.set("otherOperationMinutes", "");
          fdNullPart.set("unitSalePrice", "300");
          fdNullPart.set("currency", "TRY");
          fdNullPart.set("backTo", "/production/costs");
          let redPart: unknown;
          try {
            await upsertProductionPartAction(fdNullPart);
          } catch (e) {
            redPart = e;
          }
          expect(expectRedirectUrl(redPart).searchParams.get("result")).toBe(
            "parca-ve-karlilik-guncellendi",
          );

          // Aynı parça kodu tekrar gönderildiğinde yeni kopya açılmaz (upsert idempotency)
          try {
            await upsertProductionPartAction(fdNullPart);
          } catch {
            // expected redirect
          }

          const capModelsNow = await loadCapacityModels(getPool());
          const normNow = capModelsNow.find((m) => m.scenarioType === "normal")!;
          expect(normNow.partCount).toBe(2); // MAS-SHAFT-500 + MAS-NULL-OP (tekrarda kopya yok!)
          expect(normNow.missingPartCount).toBe(1);

          await recalculateActivePartProfitability(getPool());
          const profNow = await loadPartProfitability(getPool(), 10);
          const nullProf = profNow.find((p) => p.part_code === "MAS-NULL-OP")!;
          expect(nullProf).toMatchObject({
            cost: null,
            revenue: 7500,
            margin: null,
            missing_operation_time: true,
            confidence: "needs_review",
          });
        });

        // Aşama D: İş İstasyonları (work_centers) üzerinde 1 vardiya -> 2 vardiya geçişi ve canlı iş emri darboğazı
        await runAsUser({ id: actors.finance_manager, role: "finance_manager" }, async () => {
          // Diğer istasyonları pasife çekip yalnız WC-TORNA üzerinde 1 vardiya (2 makine × 1 × 480 × 22 × %80 = 16.896 dk) kuralım
          const wcInitial = await loadWorkCenters(getPool());
          for (const wc of wcInitial.items) {
            if (wc.code !== "WC-TORNA") {
              await adminPool.query("update public.work_centers set is_active = false where id = $1", [
                wc.id,
              ]);
            }
          }

          const tornaWc = await upsertWorkCenter(
            getPool(),
            {
              code: "WC-TORNA",
              name: "CNC Torna Hücresi",
              operationType: "torna",
              machineCount: 2,
              shiftsPerDay: 1,
              shiftMinutes: 480,
              workingDaysPerMonth: 22,
              targetOeePct: 80,
              hourlyPowerKw: 15,
              standardRatePerMinTry: 20,
              isActive: true,
            },
            actors.finance_manager,
          );

          // 21.120 dk planlı iş emri -> 1 vardiyada 21.120 / 16.896 = %125,00 yük (Darboğaz!)
          await createWorkOrder(
            getPool(),
            {
              orderNo: "WO-F51-SHIFT-01",
              workCenterId: tornaWc.id,
              plannedQty: 100,
              plannedMinutes: 21120,
              dueDate: "2026-12-15",
            },
            actors.finance_manager,
          );

          // Aynı order_no ile ikinci kez iş emri açma girişimi unique kısıta (23505) takılır -> 0 kopya iş emri!
          await expect(
            createWorkOrder(
              getPool(),
              {
                orderNo: "wo-f51-shift-01",
                workCenterId: tornaWc.id,
                plannedQty: 100,
                plannedMinutes: 21120,
              },
              actors.finance_manager,
            ),
          ).rejects.toMatchObject({ code: "23505" });

          const oee1Shift = await loadWorkOrdersAndOee(getPool());
          const st1 = oee1Shift.stationOee.find((s) => s.workCenterCode === "WC-TORNA")!;
          expect(st1.targetEffectiveMinutes).toBe(16896);
          expect(st1.capacityLoadPct).toBe(125);
          expect(st1.isBottleneck).toBe(true);
          expect(oee1Shift.plantOee.bottleneckWorkCenterCode).toBe("WC-TORNA");

          // Şimdi WC-TORNA vardiya sayısını 1 -> 2 yapalım (aynı kodla upsert -> 0 kopya istasyon, 33.792 dk etkin kapasite!)
          await upsertWorkCenter(
            getPool(),
            {
              code: "WC-TORNA",
              name: "CNC Torna Hücresi",
              operationType: "torna",
              machineCount: 2,
              shiftsPerDay: 2,
              shiftMinutes: 480,
              workingDaysPerMonth: 22,
              targetOeePct: 80,
              hourlyPowerKw: 15,
              standardRatePerMinTry: 20,
              isActive: true,
            },
            actors.finance_manager,
          );

          const oee2Shift = await loadWorkOrdersAndOee(getPool());
          const st2 = oee2Shift.stationOee.find((s) => s.workCenterCode === "WC-TORNA")!;
          expect(st2.targetEffectiveMinutes).toBe(33792); // tam 2x!
          expect(st2.capacityLoadPct).toBe(62.5); // %125 -> %62,5!

          const wcCount = await adminPool.query<{ n: number }>(
            "select count(*)::int as n from public.work_centers where code = 'WC-TORNA'",
          );
          expect(wcCount.rows[0]!.n).toBe(1);
        });

        await syncCapacityMinuteAllocations(adminPool);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "3) Kiosk 5-Rol PostgreSQL RLS Matrisi: viewer ve finance_approver hem yardımcı fonksiyon hem doğrudan SQL katmanında (42501) reddedilir; finance_operator silme ve istasyon yazmada reddedilir",
      async () => {
        await resetDomainTables();

        const wcRes = await adminPool.query<{ id: string }>(
          "select id::text from public.work_centers where code = 'WC-FREZE' limit 1",
        );
        const frezeWcId = wcRes.rows[0]!.id;

        const seededWo = await adminPool.query<{ id: string }>(
          `insert into public.work_orders
             (order_no, work_center_id, planned_qty, planned_minutes, status, created_by)
           values ('WO-F51-RLS-01', $1::uuid, 40, 200, 'planned', $2::uuid)
           returning id::text`,
          [frezeWcId, actors.finance_manager],
        );
        const workOrderId = seededWo.rows[0]!.id;

        // 5 rolün tamamı kiosk saha görünümünü okuyabilir (SELECT izinli)
        for (const role of APP_ROLES) {
          const rows = await runAsUser({ id: actors[role], role }, async () => {
            const r = await getPool().query<{ order_no: string; status: string }>(
              "select order_no, status from public.work_orders where id = $1::uuid",
              [workOrderId],
            );
            return r.rows;
          });
          expect(rows).toEqual([{ order_no: "WO-F51-RLS-01", status: "planned" }]);
          expect(DB_ROLE[role]).toMatch(/^mas_radar_/);
        }

        // Düşük yetkili kiosk rolleri (viewer & finance_approver): Server Action katmanı atlanıp doğrudan
        // PostgreSQL RLS havuzuyla çağrılsa bile tüm kiosk mutasyonları ve doğrudan SQL yazmaları 42501 ile reddedilir!
        for (const deniedRole of ["viewer", "finance_approver"] as const) {
          await runAsUser({ id: actors[deniedRole], role: deniedRole }, async () => {
            await expect(
              executeKioskStartWorkOrder(
                getPool(),
                { workOrderId, idempotencyKey: `rls-start-${deniedRole}` },
                actors[deniedRole],
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              executeKioskReportDowntime(
                getPool(),
                {
                  workOrderId,
                  addedDowntimeMinutes: 10,
                  downtimeReason: "Yetkisiz duruş denemesi",
                  idempotencyKey: `rls-down-${deniedRole}`,
                },
                actors[deniedRole],
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              executeKioskRecordOutputAndScrap(
                getPool(),
                {
                  workOrderId,
                  addedGoodQty: 5,
                  addedScrapQty: 1,
                  addedRunMinutes: 25,
                  idempotencyKey: `rls-out-${deniedRole}`,
                },
                actors[deniedRole],
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              executeKioskCompleteWorkOrder(
                getPool(),
                { workOrderId, idempotencyKey: `rls-done-${deniedRole}` },
                actors[deniedRole],
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              getPool().query(
                "insert into public.work_orders (order_no, work_center_id, planned_qty, planned_minutes) values ('WO-HACK', $1::uuid, 1, 10)",
                [frezeWcId],
              ),
            ).rejects.toMatchObject({ code: "42501" });

            await expect(
              getPool().query("delete from public.work_orders where id = $1::uuid", [workOrderId]),
            ).rejects.toMatchObject({ code: "42501" });
          });
        }

        // finance_operator iş emri güncelleyebilir ama DELETE yapamaz ve reference sınıfı work_centers'a yazamaz
        await runAsUser({ id: actors.finance_operator, role: "finance_operator" }, async () => {
          await expect(
            getPool().query("delete from public.work_orders where id = $1::uuid", [workOrderId]),
          ).rejects.toMatchObject({ code: "42501" });

          await expect(
            getPool().query(
              "update public.work_centers set shifts_per_day = 3 where id = $1::uuid",
              [frezeWcId],
            ),
          ).rejects.toMatchObject({ code: "42501" });
        });

        // İş emrinin hâlâ dokunulmamış 'planned' ve 0 üretimde olduğunu doğrula
        const untouched = await adminPool.query<{
          status: string;
          good_qty: string;
          scrap_qty: string;
          downtime_minutes: string;
        }>(
          "select status, good_qty::text, scrap_qty::text, downtime_minutes::text from public.work_orders where id = $1::uuid",
          [workOrderId],
        );
        expect(untouched.rows[0]).toEqual({
          status: "planned",
          good_qty: "0.00",
          scrap_qty: "0.00",
          downtime_minutes: "0.00",
        });

        // Yetkili kalan 3 rolün (finance_operator, finance_manager, admin) her biri kendi iş emrini RLS altında yürütebilir
        for (const allowedRole of ["finance_operator", "finance_manager", "admin"] as const) {
          const roleWo = await adminPool.query<{ id: string }>(
            `insert into public.work_orders
               (order_no, work_center_id, planned_qty, planned_minutes, status, created_by)
             values ($1, $2::uuid, 10, 50, 'planned', $3::uuid)
             returning id::text`,
            [`WO-ALLOW-${allowedRole.toUpperCase()}`, frezeWcId, actors[allowedRole]],
          );
          const roleWoId = roleWo.rows[0]!.id;

          await runAsUser({ id: actors[allowedRole], role: allowedRole }, async () => {
            const started = await executeKioskStartWorkOrder(
              getPool(),
              { workOrderId: roleWoId, idempotencyKey: `allow-start-${allowedRole}` },
              actors[allowedRole],
            );
            expect(started.status).toBe("in_progress");
            expect(started.deduplicated).toBe(false);
          });
        }
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "4) Yetkili Operatör Kiosk Tam Yaşam Döngüsü (Server Action), Eşzamanlı Çift Tıklama İdempotency, Canlı OEE, Audit İzi ve Sıfır Finansal Defter Mutasyonu Kanıtı",
      async () => {
        await resetDomainTables();

        // Finansal defter tablolarına kontrol verisi ekle: kiosk işlemleri bunların hiçbirine DOKUNMAMALIDIR!
        const partyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type, is_active)
           values ('F51 Kontrol Müşteri A.Ş.', 'f51_kontrol_musteri_as', 'customer', true)
           on conflict (normalized_name, party_type) do update set name = excluded.name
           returning id::text`,
        );
        const partyId = partyRes.rows[0]!.id;

        const cashRes = await adminPool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active)
           values ('F51 Kontrol Banka TL', 'bank_account', 'TRY', 250000.00, true)
           returning id::text`,
        );
        const cashAccountId = cashRes.rows[0]!.id;

        await adminPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name, account_number, available_balance)
           values ($1::uuid, 'Kontrol Bankası', 'F51-CTRL-001', 250000.00)`,
          [cashAccountId],
        );

        const payRes = await adminPool.query<{ id: string }>(
          `insert into public.payments (name, recurrence_type, due_day, default_amount, currency)
           values ('F51 Kontrol Ödeme Şablonu', 'monthly', 15, 30000.00, 'TRY')
           returning id::text`,
        );
        await adminPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, paid_amount, currency, status)
           values ($1::uuid, '2026-12-01', '2026-12-15', 30000.00, 12000.00, 'TRY', 'partial')`,
          [payRes.rows[0]!.id],
        );

        await adminPool.query(
          `insert into public.invoices
             (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, paid_amount, status)
           values ('F51-INV-001', 'sales', $1::uuid, '2026-11-10', '2026-12-10', 'TRY', 20000.00, 4000.00, 24000.00, 0.00, 'open')`,
          [partyId],
        );

        const acct102 = await adminPool.query<{ id: string }>(
          "select id::text from public.management_accounts where code = '102' limit 1",
        );
        const acct600 = await adminPool.query<{ id: string }>(
          "select id::text from public.management_accounts where code = '600' limit 1",
        );

        const jeClient = await adminPool.connect();
        try {
          await jeClient.query("begin");
          const jeRes = await jeClient.query<{ id: string }>(
            `insert into public.management_journal_entries
               (entry_date, source_type, idempotency_key, status, description, created_by)
             values ('2026-11-20', 'manual_adjustment', 'je-f51-ctrl-01', 'posted', 'F51 Kontrol Yevmiye Fişi', $1::uuid)
             returning id::text`,
            [actors.finance_manager],
          );
          await jeClient.query(
            `insert into public.management_journal_lines
               (entry_id, line_no, account_id, native_currency, debit_native, credit_native, debit_try, credit_try)
             values
               ($1::uuid, 1, $2::uuid, 'TRY', 5000.00, 0.00, 5000.00, 0.00),
               ($1::uuid, 2, $3::uuid, 'TRY', 0.00, 5000.00, 0.00, 5000.00)`,
            [jeRes.rows[0]!.id, acct102.rows[0]!.id, acct600.rows[0]!.id],
          );
          await jeClient.query("commit");
        } catch (err) {
          await jeClient.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          jeClient.release();
        }

        async function snapshotFinancialLedger() {
          const r = await adminPool.query<{
            payments_cnt: number;
            payments_sum: string;
            pi_cnt: number;
            pi_paid_sum: string;
            inv_cnt: number;
            inv_gross_sum: string;
            inv_lines_cnt: number;
            je_cnt: number;
            jl_cnt: number;
            jl_debit_sum: string;
            cash_cnt: number;
            cash_bal_sum: string;
            bank_cnt: number;
            bank_avail_sum: string;
            btx_cnt: number;
            checks_cnt: number;
            loans_cnt: number;
          }>(`
            select
              (select count(*)::int from public.payments) as payments_cnt,
              coalesce((select sum(default_amount) from public.payments), 0)::text as payments_sum,
              (select count(*)::int from public.payment_instances) as pi_cnt,
              coalesce((select sum(paid_amount) from public.payment_instances), 0)::text as pi_paid_sum,
              (select count(*)::int from public.invoices) as inv_cnt,
              coalesce((select sum(gross_amount) from public.invoices), 0)::text as inv_gross_sum,
              (select count(*)::int from public.invoice_lines) as inv_lines_cnt,
              (select count(*)::int from public.management_journal_entries) as je_cnt,
              (select count(*)::int from public.management_journal_lines) as jl_cnt,
              coalesce((select sum(debit_try) from public.management_journal_lines), 0)::text as jl_debit_sum,
              (select count(*)::int from public.cash_accounts) as cash_cnt,
              coalesce((select sum(opening_balance) from public.cash_accounts), 0)::text as cash_bal_sum,
              (select count(*)::int from public.bank_accounts) as bank_cnt,
              coalesce((select sum(available_balance) from public.bank_accounts), 0)::text as bank_avail_sum,
              (select count(*)::int from public.bank_transactions) as btx_cnt,
              (select count(*)::int from public.checks) as checks_cnt,
              (select count(*)::int from public.loans) as loans_cnt
          `);
          return r.rows[0]!;
        }

        const ledgerBefore = await snapshotFinancialLedger();

        // Kiosk iş emri ve parça kurulumu
        const partRes = await adminPool.query<{ id: string }>(
          `insert into public.production_parts
             (part_code, part_name, quantity, torna_minutes, freze_minutes, other_operation_minutes, unit_sale_price, currency)
           values ('MAS-KIOSK-100', 'CNC Hidrolik Valf Gövdesi', 50, 2, 3, 0, 400, 'TRY')
           returning id::text`,
        );
        const wcRes = await adminPool.query<{ id: string }>(
          "select id::text from public.work_centers where code = 'WC-FREZE' limit 1",
        );
        const woRes = await adminPool.query<{ id: string }>(
          `insert into public.work_orders
             (order_no, part_id, work_center_id, planned_qty, planned_minutes, status, due_date, created_by)
           values ('WO-F51-KIOSK-01', $1::uuid, $2::uuid, 50, 250, 'planned', '2026-12-20', $3::uuid)
           returning id::text`,
          [partRes.rows[0]!.id, wcRes.rows[0]!.id, actors.finance_manager],
        );
        const workOrderId = woRes.rows[0]!.id;

        const auditBaselineRes = await adminPool.query<{ n: number }>(
          "select count(*)::int as n from public.audit_logs",
        );
        const auditBaselineCount = auditBaselineRes.rows[0]!.n;

        // Yetkili operatör oturumu (finance_operator)
        mockedSessionUser = {
          id: actors.finance_operator,
          username: "f51-finance_operator",
          displayName: "F5.1 Atölye Operatörü",
          role: "finance_operator",
        };

        await runAsUser({ id: actors.finance_operator, role: "finance_operator" }, async () => {
          // 1) İş Emrini Başlat (Server Action) + Eşzamanlı / Art arda Çift Tıklama
          const fdStart = new FormData();
          fdStart.set("workOrderId", workOrderId);
          fdStart.set("codeFilter", "WO-F51-KIOSK-01");
          fdStart.set("idempotencyKey", "idem-start-wo-f51-001");

          const [s1, s2] = await Promise.allSettled([
            kioskStartWorkOrderAction(fdStart),
            kioskStartWorkOrderAction(fdStart),
          ]);
          expect(s1.status).toBe("rejected");
          expect(s2.status).toBe("rejected");
          if (s1.status === "rejected") {
            expect(expectRedirectUrl(s1.reason).searchParams.get("result")).toContain(
              "WO-F51-KIOSK-01 tezgâhta üretime alındı.",
            );
          }

          // İdempotency anahtarı olmasa bile zaten in_progress olan iş emrinde tekrar başlatma 0 ek audit yazar
          const noKeyDup = await executeKioskStartWorkOrder(
            getPool(),
            { workOrderId },
            actors.finance_operator,
          );
          expect(noKeyDup.deduplicated).toBe(true);

          // 2) Sağlam Adet + Fire + Çalışma Süresi Kaydı (+45 sağlam, +5 fire, +225 dk) — Eşzamanlı Çift Tıklama!
          const fdOut = new FormData();
          fdOut.set("workOrderId", workOrderId);
          fdOut.set("codeFilter", "WO-F51-KIOSK-01");
          fdOut.set("addedGoodQty", "45");
          fdOut.set("addedScrapQty", "5");
          fdOut.set("addedRunMinutes", "225");
          fdOut.set("operatorNote", "CMM ilk parça onayı alındı");
          fdOut.set("idempotencyKey", "idem-output-wo-f51-001");

          const [o1, o2] = await Promise.allSettled([
            kioskRecordOutputAndScrapAction(fdOut),
            kioskRecordOutputAndScrapAction(fdOut),
          ]);
          expect(o1.status).toBe("rejected");
          expect(o2.status).toBe("rejected");

          // Üçüncü kez form yenileme (replay) denemesi -> hâlâ 45 sağlam / 5 fire / 225 dk (ikiye/üçe katlanmaz!)
          let o3Err: unknown;
          try {
            await kioskRecordOutputAndScrapAction(fdOut);
          } catch (e) {
            o3Err = e;
          }
          expect(expectRedirectUrl(o3Err).searchParams.get("result")).toContain(
            "sağlam 45 adet · fire 5 adet",
          );

          // 3) Tezgâh Duruşu Bildirimi (+25 dk) — Eşzamanlı Çift Tıklama!
          const fdDown = new FormData();
          fdDown.set("workOrderId", workOrderId);
          fdDown.set("codeFilter", "WO-F51-KIOSK-01");
          fdDown.set("addedDowntimeMinutes", "25");
          fdDown.set("downtimeReason", "Takım değişimi / uç kırılması");
          fdDown.set("operatorNote", "Karbür parmak freze yenilendi");
          fdDown.set("idempotencyKey", "idem-down-wo-f51-001");

          const [d1, d2] = await Promise.allSettled([
            kioskReportDowntimeAction(fdDown),
            kioskReportDowntimeAction(fdDown),
          ]);
          expect(d1.status).toBe("rejected");
          expect(d2.status).toBe("rejected");
          if (d1.status === "rejected") {
            expect(expectRedirectUrl(d1.reason).searchParams.get("result")).toContain("toplam 25 dk");
          }

          // Canlı OEE doğrulaması (tamamlama öncesi in_progress durumunda):
          // Availability = 225 / (225 + 25) = %90, Performance = min(1, 50*5 / 225) = %100, Quality = 45/50 = %90 -> OEE = %81
          const liveOee = await loadWorkOrdersAndOee(getPool());
          const liveOrder = liveOee.orders.find((o) => o.id === workOrderId)!;
          const expectedOee = oraShopfloorOee({
            plannedQty: 50,
            goodQty: 45,
            scrapQty: 5,
            plannedMinutes: 250,
            actualRunMinutes: 225,
            downtimeMinutes: 25,
          });
          expect(liveOrder).toMatchObject({
            orderNo: "WO-F51-KIOSK-01",
            status: "in_progress",
            goodQty: 45,
            scrapQty: 5,
            actualRunMinutes: 225,
            downtimeMinutes: 25,
            ...expectedOee,
          });

          // 4) İş Emrini Tamamla + Çift Tıklama / Replay İdempotency
          const fdComplete = new FormData();
          fdComplete.set("workOrderId", workOrderId);
          fdComplete.set("codeFilter", "WO-F51-KIOSK-01");
          fdComplete.set("idempotencyKey", "idem-complete-wo-f51-001");

          const [c1Res, c2Res] = await Promise.allSettled([
            kioskCompleteWorkOrderAction(fdComplete),
            kioskCompleteWorkOrderAction(fdComplete),
          ]);
          expect(c1Res.status).toBe("rejected");
          expect(c2Res.status).toBe("rejected");
          if (c1Res.status === "rejected") {
            expect(expectRedirectUrl(c1Res.reason).searchParams.get("result")).toContain(
              "WO-F51-KIOSK-01 tamamlandı (45 sağlam adet).",
            );
          }

          // Kapanmış (completed) iş emrine YENİ bir istekle üretim, duruş, başlatma veya tamamlama denemesi CONFLICT döner!
          await expect(
            executeKioskStartWorkOrder(
              getPool(),
              { workOrderId, idempotencyKey: "new-distinct-start-after-close" },
              actors.finance_operator,
            ),
          ).rejects.toBeInstanceOf(DomainError);

          await expect(
            executeKioskRecordOutputAndScrap(
              getPool(),
              {
                workOrderId,
                addedGoodQty: 1,
                addedScrapQty: 0,
                addedRunMinutes: 5,
                idempotencyKey: "new-distinct-out-after-close",
              },
              actors.finance_operator,
            ),
          ).rejects.toMatchObject({ code: "CONFLICT" });

          await expect(
            executeKioskReportDowntime(
              getPool(),
              {
                workOrderId,
                addedDowntimeMinutes: 5,
                downtimeReason: "Kapalı emre duruş",
                idempotencyKey: "new-distinct-down-after-close",
              },
              actors.finance_operator,
            ),
          ).rejects.toMatchObject({ code: "CONFLICT" });

          await expect(
            executeKioskCompleteWorkOrder(
              getPool(),
              { workOrderId, idempotencyKey: "new-distinct-complete-after-close" },
              actors.finance_operator,
            ),
          ).rejects.toMatchObject({ code: "CONFLICT" });
        });

        // DB son durum kontrolü: hiçbiri ikiye katlanmadı!
        const finalWo = await adminPool.query<{
          status: string;
          good_qty: string;
          scrap_qty: string;
          actual_run_minutes: string;
          downtime_minutes: string;
          downtime_reason: string | null;
          operator_note: string | null;
          started_at: string | null;
          completed_at: string | null;
          last_kiosk_event_at: string | null;
        }>(
          `select status, good_qty::text, scrap_qty::text, actual_run_minutes::text,
                  downtime_minutes::text, downtime_reason, operator_note,
                  started_at::text, completed_at::text, last_kiosk_event_at::text
             from public.work_orders
            where id = $1::uuid`,
          [workOrderId],
        );
        expect(finalWo.rows[0]).toMatchObject({
          status: "completed",
          good_qty: "45.00",
          scrap_qty: "5.00",
          actual_run_minutes: "225.00",
          downtime_minutes: "25.00",
          downtime_reason: "Takım değişimi / uç kırılması",
          operator_note: "Karbür parmak freze yenilendi",
        });
        expect(finalWo.rows[0]!.started_at).not.toBeNull();
        expect(finalWo.rows[0]!.completed_at).not.toBeNull();
        expect(finalWo.rows[0]!.last_kiosk_event_at).not.toBeNull();

        // Denetim izi (audit_logs) doğrulaması: çift tıklamalara rağmen TAM 4 adet tekil denetim satırı!
        const auditRows = await adminPool.query<{
          actor: string;
          action: string;
          entity_table: string;
          after_data: Record<string, unknown>;
        }>(
          `select actor::text, action, entity_table, after_data
             from public.audit_logs
            where entity_table = 'work_orders' and entity_id = $1::uuid
            order by created_at asc, id asc`,
          [workOrderId],
        );
        expect(auditRows.rows.map((r) => r.action)).toEqual([
          "kiosk_start_work_order",
          "kiosk_record_output_and_scrap",
          "kiosk_report_downtime",
          "kiosk_complete_work_order",
        ]);
        for (const r of auditRows.rows) {
          expect(r.actor).toBe(actors.finance_operator);
          expect(r.entity_table).toBe("work_orders");
        }

        const totalAuditAfterRes = await adminPool.query<{ n: number }>(
          "select count(*)::int as n from public.audit_logs",
        );
        // Yalnız bu 4 kiosk audit satırı eklendi; finansal tablolara ait tek bir audit satırı bile oluşmadı!
        expect(totalAuditAfterRes.rows[0]!.n - auditBaselineCount).toBe(4);

        // SIFIR FİNANSAL DEFTER MUTASYONU KANITI
        const ledgerAfter = await snapshotFinancialLedger();
        expect(ledgerAfter).toEqual(ledgerBefore);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
