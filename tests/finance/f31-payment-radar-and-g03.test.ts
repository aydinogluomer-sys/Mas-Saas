// F3.1 · Ödeme Radarı, 3-Yüzey Paritesi (/payments, /payments/items, /payments/calendar),
// Ek B G02 (BLANK != ZERO) & G03 (Kısmi Ödeme / Ters Kayıt / İptal), FND-08 (/payments/[paymentId]/edit UUID Guard),
// DEC-F04-02 Çoklu Döviz İzolasyonu, Dönem Kilidi, Eşzamanlı Kısmi Ödeme / Çift Tıklama ve RLS Doğrulama Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL doğrulamaları `assertDisposableTargetDb`
//   koruması altında yalnız harcanabilir (`mas_radar_f31_verify_*`) hedef veritabanında çalışır.

import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { Pool, type PoolClient } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listArchive } from "@/lib/archive/engine";
import { getTurkishHoliday } from "@/lib/calendar/tr-holidays";
import {
  PERIOD_LOCKED_USER_MESSAGE,
  lockCashflowPeriod,
  reopenCashflowPeriod,
} from "@/lib/cashflow/period-lock";
import { recordRate } from "@/lib/fx/engine";
import { confirmImport, previewImport } from "@/lib/importers/v2/service";
import {
  getPaymentDetail,
  isValidPaymentUuid,
  loadCalendarMonthInstances,
  parseFlexibleMoneyInput,
  recordPaymentInstancePartial,
  restoreArchivedPayment,
  shiftPaymentInstancesDueDate,
} from "@/lib/payments/engine";
import {
  archivePaymentWithCascade,
  cancelInstance,
  createPayment,
  ensureWindow,
  generateInstancesForMonth,
  markInstancePaid,
  markInstanceUnpaid,
  setInstanceAmount,
  updatePaymentWithCascade,
} from "@/lib/radar/engine";
import {
  allMissingAmountInstances,
  loadPaymentDashboard,
  loadPaymentDashboardForCurrency,
  monthSummary,
  paymentHistoryCounts,
  paymentHistoryEvents,
} from "@/lib/radar/queries";
import { dayFlags } from "@/lib/radar/rules";
import {
  buildGoldenV2WorkbookBuffer,
  computeSyntheticTurkishIban,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
} from "../fixtures/pr-golden/generator";
import {
  GOLDEN_PR_ORACLE,
  ORACLE_TCMB_RATES_COMPLETE,
  oraConsolidateCurrencies,
  oraPaymentLifecycle,
  oraShiftVuk18BusinessDay,
  oraShortMonthDueDate,
  oraSumKnownAndMissing,
} from "../fixtures/pr-golden/oracle";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ BIGINT KURUŞ ORACLE'I (SIFIR `src/lib/**` ARİTMETİK BAĞIMLILIĞI — Plan §3)
 *    Tüm beklenen tutarlar saf JavaScript `bigint` (1 TRY = 100n kuruş) üzerinden hesaplanır.
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_ZERO = BigInt(0);
const BI_HUNDRED = BigInt(100);
const BI_TEN_THOUSAND = BigInt(10_000);
const BI_HALF_TEN_THOUSAND = BigInt(5_000);

function oraParseKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  const frac = `${fracRaw}00`.slice(0, 2);
  const mag = BigInt(whole) * BI_HUNDRED + BigInt(frac);
  return neg ? -mag : mag;
}

function oraKurusToNumber(kurus: bigint): number {
  const neg = kurus < BI_ZERO;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_HUNDRED;
  const frac = abs % BI_HUNDRED;
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`);
}

interface OraSurfaceItem {
  readonly code: string;
  readonly dueDate: string;
  readonly amountTry: number | string | null;
  readonly paidTry: number | string | null;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly status: "unpaid" | "planned" | "partial" | "paid" | "late" | "cancelled";
}

function oraEvaluatePaymentSurfaceKurus(
  items: readonly OraSurfaceItem[],
  ratesTry4dp?: Partial<Record<"USD" | "EUR" | "GBP", string>>,
) {
  let tryScheduledKurus = BI_ZERO;
  let tryRemainingKurus = BI_ZERO;
  let tryPaidKurus = BI_ZERO;
  let missingCount = 0;
  let explicitZeroCount = 0;
  let foreignActiveCount = 0;
  let activeCount = 0;
  let cancelledCount = 0;
  let cancelledKnownTryKurus = BI_ZERO;
  let consolidatedRemainingKurus = BI_ZERO;
  let unconvertibleForeignCount = 0;

  for (const item of items) {
    if (item.status === "cancelled") {
      cancelledCount += 1;
      if (item.currency === "TRY" && item.amountTry !== null) {
        cancelledKnownTryKurus += oraParseKurus(item.amountTry);
      }
      continue;
    }

    activeCount += 1;

    if (item.amountTry === null) {
      missingCount += 1;
      if (item.currency !== "TRY") {
        foreignActiveCount += 1;
        if (!ratesTry4dp?.[item.currency]) {
          unconvertibleForeignCount += 1;
        }
      }
      continue;
    }

    const amtK = oraParseKurus(item.amountTry);
    const paidK = item.paidTry === null ? BI_ZERO : oraParseKurus(item.paidTry);
    const remK =
      item.status === "paid"
        ? BI_ZERO
        : amtK > paidK
          ? amtK - paidK
          : BI_ZERO;

    if (amtK === BI_ZERO) {
      explicitZeroCount += 1;
    }

    if (item.currency === "TRY") {
      tryScheduledKurus += amtK;
      if (item.status !== "paid") {
        tryRemainingKurus += remK;
        consolidatedRemainingKurus += remK;
      }
      if (item.status === "paid") {
        tryPaidKurus += item.paidTry === null ? amtK : paidK;
      } else if (item.status === "partial") {
        tryPaidKurus += paidK;
      }
    } else {
      foreignActiveCount += 1;
      const rateStr = ratesTry4dp?.[item.currency];
      if (!rateStr) {
        unconvertibleForeignCount += 1;
      } else if (item.status !== "paid") {
        const [rWhole = "0", rFracRaw = ""] = rateStr.trim().split(".");
        const rateScaled =
          BigInt(rWhole) * BI_TEN_THOUSAND + BigInt(`${rFracRaw}0000`.slice(0, 4));
        const convertedK =
          (remK * rateScaled + BI_HALF_TEN_THOUSAND) / BI_TEN_THOUSAND;
        consolidatedRemainingKurus += convertedK;
      }
    }
  }

  return {
    tryScheduled: oraKurusToNumber(tryScheduledKurus),
    tryRemaining: oraKurusToNumber(tryRemainingKurus),
    tryPaid: oraKurusToNumber(tryPaidKurus),
    missingCount,
    explicitZeroCount,
    foreignActiveCount,
    activeCount,
    cancelledCount,
    cancelledKnownTry: oraKurusToNumber(cancelledKnownTryKurus),
    consolidatedRemaining:
      unconvertibleForeignCount > 0
        ? null
        : oraKurusToNumber(consolidatedRemainingKurus),
    consolidatedKnownOnly: oraKurusToNumber(consolidatedRemainingKurus),
    unconvertibleForeignCount,
  };
}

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
const REQUIRE_DISPOSABLE_DB = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) BELLEK-İÇİ BAĞIMSIZ ORACLE, MONEY PARSER VE FND-08 (/payments/[paymentId]/edit) TESTLERİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F3.1 · Bellek-İçi Bağımsız BigInt Oracle, Money Parser & FND-08 UUID Guard", () => {
  it("MAS_REQUIRE_DISPOSABLE_DB_TEST=1 iken harcanabilir DB bağlantısı zorunludur", () => {
    if (REQUIRE_DISPOSABLE_DB) {
      expect(DISPOSABLE_DB_URL).not.toBeNull();
    }
  });

  it("Bağımsız BigInt kuruş oracle'ı GOLDEN_PR_ORACLE (G02, G03, G06, EOM, VUK Md. 18) ile birebir örtüşür", () => {
    const g02 = oraSumKnownAndMissing([null, 0]);
    expect({
      knownRowCount: g02.knownCount,
      missingRowCount: g02.missingCount,
      explicitZeroRowCount: g02.explicitZeroCount,
    }).toEqual(GOLDEN_PR_ORACLE.cases.G02.expectedDb);
    expect({
      knownSumTry: g02.knownSumNum,
      knownSumStr: g02.knownSumStr,
    }).toEqual(GOLDEN_PR_ORACLE.cases.G02.expectedAmounts);

    const g03 = oraPaymentLifecycle({ principalTry: 30_000, partialPaidTry: 12_000 });
    expect({
      afterPartialStatus: g03.afterPartialStatus,
      afterReversalStatus: g03.afterReversalStatus,
      auditEventsExpected: g03.auditEventsExpected,
    }).toEqual(GOLDEN_PR_ORACLE.cases.G03.expectedDb);
    expect(g03.afterPartialRemainingTry).toBe(
      GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterPartialTry,
    );
    expect(g03.afterReversalRemainingTry).toBe(
      GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterReversalTry,
    );
    expect(g03.afterCancelEffectiveLoadTry).toBe(
      GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.effectiveLoadAfterCancelTry,
    );

    const surface = oraEvaluatePaymentSurfaceKurus([
      {
        code: "PR-ODM-G03-30K",
        dueDate: "2026-11-30",
        amountTry: 30_000,
        paidTry: 12_000,
        currency: "TRY",
        status: "partial",
      },
      {
        code: "PR-ODM-G02-NULL",
        dueDate: "2026-11-10",
        amountTry: null,
        paidTry: null,
        currency: "TRY",
        status: "unpaid",
      },
      {
        code: "PR-ODM-G02-ZERO",
        dueDate: "2026-11-10",
        amountTry: 0,
        paidTry: null,
        currency: "TRY",
        status: "unpaid",
      },
      {
        code: "PR-ODM-EOM-31",
        dueDate: "2026-11-30",
        amountTry: 50_000,
        paidTry: null,
        currency: "TRY",
        status: "unpaid",
      },
      {
        code: "SYN-USD-1K",
        dueDate: "2026-11-20",
        amountTry: 1_000,
        paidTry: null,
        currency: "USD",
        status: "unpaid",
      },
    ]);

    expect(surface.tryScheduled).toBe(80_000);
    expect(surface.tryRemaining).toBe(68_000);
    expect(surface.tryPaid).toBe(12_000);
    expect(surface.missingCount).toBe(1);
    expect(surface.explicitZeroCount).toBe(1);
    expect(surface.foreignActiveCount).toBe(1);
    expect(surface.consolidatedRemaining).toBeNull();
    expect(surface.unconvertibleForeignCount).toBe(1);

    const surfaceWithFx = oraEvaluatePaymentSurfaceKurus(
      [
        {
          code: "PR-ODM-G03-30K",
          dueDate: "2026-11-30",
          amountTry: 30_000,
          paidTry: 12_000,
          currency: "TRY",
          status: "partial",
        },
        {
          code: "SYN-USD-1K",
          dueDate: "2026-11-20",
          amountTry: 1_000,
          paidTry: null,
          currency: "USD",
          status: "unpaid",
        },
      ],
      { USD: ORACLE_TCMB_RATES_COMPLETE.USD },
    );
    expect(surfaceWithFx.tryRemaining).toBe(18_000);
    expect(surfaceWithFx.consolidatedRemaining).toBe(48_000);

    expect(oraShortMonthDueDate(2026, 2, 31)).toEqual({
      dueDateIso: "2026-02-28",
      shortMonthAdjusted: true,
    });
    expect(oraShortMonthDueDate(2026, 3, 31)).toEqual({
      dueDateIso: "2026-03-31",
      shortMonthAdjusted: false,
    });
    expect(oraShortMonthDueDate(2028, 2, 31)).toEqual({
      dueDateIso: "2028-02-29",
      shortMonthAdjusted: true,
    });
    expect(oraShiftVuk18BusinessDay("2026-10-29")).toEqual({
      nominalDate: "2026-10-29",
      effectiveDate: "2026-10-30",
      shifted: true,
      reasons: ["Cumhuriyet Bayramı"],
    });
  });

  it("parseFlexibleMoneyInput big.js ile BLANK != ZERO, Türkçe binlik/kuruş ayracı ve negatif ret kurallarını uygular", () => {
    expect(parseFlexibleMoneyInput(null)).toEqual({ ok: true, value: null });
    expect(parseFlexibleMoneyInput("")).toEqual({ ok: true, value: null });
    expect(parseFlexibleMoneyInput("   ")).toEqual({ ok: true, value: null });
    expect(parseFlexibleMoneyInput("0")).toEqual({ ok: true, value: 0 });
    expect(parseFlexibleMoneyInput("0,00")).toEqual({ ok: true, value: 0 });
    expect(parseFlexibleMoneyInput("12.000")).toEqual({ ok: true, value: 12_000 });
    expect(parseFlexibleMoneyInput("12.000,50")).toEqual({ ok: true, value: 12_000.5 });
    expect(parseFlexibleMoneyInput("12,000.50")).toEqual({ ok: true, value: 12_000.5 });
    expect(parseFlexibleMoneyInput("30000.75 TRY")).toEqual({ ok: true, value: 30_000.75 });
    expect(parseFlexibleMoneyInput("-100").ok).toBe(false);
    expect(parseFlexibleMoneyInput("abc").ok).toBe(false);
    expect(parseFlexibleMoneyInput("12,34,56").ok).toBe(false);
  });

  it("FND-08: bozuk paymentId değerlerinde getPaymentDetail ve /payments/[paymentId]/edit sıfır SQL sorgusuyla notFound() döner", async () => {
    const malformedIds = [
      "not-a-uuid",
      "12345",
      "00000000-0000-0000-0000-00000000000Z",
      "------------------------------------",
      "../archive",
      "",
    ];

    const querySpy = vi.fn(async () => {
      throw new Error("PostgreSQL 22P02 tetiklenmemeliydi!");
    });
    const spyPool = { query: querySpy } as unknown as Pick<Pool, "query">;

    for (const badId of malformedIds) {
      expect(isValidPaymentUuid(badId)).toBe(false);
      const detail = await getPaymentDetail(spyPool, badId);
      expect(detail).toBeNull();
    }
    expect(querySpy).toHaveBeenCalledTimes(0);

    vi.resetModules();
    const getPoolSpy = vi.fn<() => Pool>(() => {
      throw new Error("Bozuk UUID için getPool() çağrılmamalıydı!");
    });
    const notFoundErr = Object.assign(new Error("NEXT_NOT_FOUND"), {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });

    vi.doMock("next/navigation", () => ({
      notFound: () => {
        throw notFoundErr;
      },
      redirect: (url: string) => {
        throw Object.assign(new Error(`NEXT_REDIRECT:${url}`), {
          digest: `NEXT_REDIRECT;replace;${url};307;`,
        });
      },
    }));
    vi.doMock("@/lib/authz/route-guard", () => ({
      requireRouteAccess: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/auth", () => ({
      requireSession: vi.fn(async () => ({
        id: "00000000-0000-0000-0000-000000000001",
        username: "viewer-user",
        displayName: "Salt Okur İzleyici",
        role: "viewer",
      })),
    }));
    vi.doMock("@/lib/db", () => ({
      getPool: getPoolSpy,
    }));
    vi.doMock("@/lib/documents/engine", () => ({
      documentsForEntity: vi.fn(async () => []),
    }));

    try {
      const { default: EditPaymentPage } = await import(
        "@/app/(dashboard)/payments/[paymentId]/edit/page"
      );

      // 1) Malformed ID -> 404 notFound() BEFORE getPool()
      for (const badId of ["not-a-uuid", "12345", "------------------------------------"]) {
        await expect(
          EditPaymentPage({
            params: Promise.resolve({ paymentId: badId }),
            searchParams: Promise.resolve({}),
          }),
        ).rejects.toThrow("NEXT_NOT_FOUND");
      }
      expect(getPoolSpy).toHaveBeenCalledTimes(0);

      // 2) Valid UUID that does not exist in DB -> 404 notFound()
      const emptyPool = {
        query: vi.fn(async () => ({ rowCount: 0, rows: [] })),
      };
      getPoolSpy.mockImplementation(() => emptyPool as unknown as Pool);
      await expect(
        EditPaymentPage({
          params: Promise.resolve({ paymentId: "00000000-0000-0000-0000-000000000099" }),
          searchParams: Promise.resolve({}),
        }),
      ).rejects.toThrow("NEXT_NOT_FOUND");
      expect(emptyPool.query).toHaveBeenCalledTimes(1);

      // 3) Valid UUID + read-only `viewer` role -> renders read-only detail panel, NO edit/archive mutation forms
      const existingPool = {
        query: vi.fn(async () => ({
          rowCount: 1,
          rows: [
            {
              id: "11111111-2222-4333-8444-555555555555",
              name: "MAS Elektrik Şablonu",
              recurrence_type: "monthly",
              source_notes: null,
              due_day: 10,
              due_date: null,
              default_amount: null,
              currency: "TRY",
              amount_confidence: "unknown",
              direction: "outflow",
              priority: "high",
              flexibility_class: "critical",
              status: "active",
              category_id: null,
              provider_party_id: null,
              owner_party_id: null,
              cash_account_id: null,
              cost_center_id: null,
              project_id: null,
              department_id: null,
              description: "G02 eksik tutar",
              iban: null,
              tdhp_expense_code: "770",
              auto_match_vkn: null,
            },
          ],
        })),
      };
      getPoolSpy.mockImplementation(() => existingPool as unknown as Pool);

      const element = await EditPaymentPage({
        params: Promise.resolve({ paymentId: "11111111-2222-4333-8444-555555555555" }),
        searchParams: Promise.resolve({}),
      });
      const html = renderToStaticMarkup(element);
      expect(html).toContain('data-testid="payment-readonly-detail"');
      expect(html).toContain("TUTAR EKSİK — 0 TL varsayılmaz");
      expect(html).not.toContain('data-testid="payment-edit-form"');
      expect(html).not.toContain('data-testid="payment-archive-form"');

      // 4) `/payments/new` + read-only `viewer` role -> renders read-only notice instead of active form
      const { default: NewPaymentPage } = await import(
        "@/app/(dashboard)/payments/new/page"
      );
      const newElement = await NewPaymentPage({
        searchParams: Promise.resolve({}),
      });
      const newHtml = renderToStaticMarkup(newElement);
      expect(newHtml).toContain('data-testid="payment-new-readonly-notice"');
      expect(newHtml).not.toContain('data-testid="payment-edit-form"');
    } finally {
      vi.doUnmock("next/navigation");
      vi.doUnmock("@/lib/authz/route-guard");
      vi.doUnmock("@/lib/auth");
      vi.doUnmock("@/lib/db");
      vi.doUnmock("@/lib/documents/engine");
      vi.resetModules();
    }
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) HARCANABİLİR POSTGRESQL 16 UÇTAN UCA ÖDEME RADARI, 3-YÜZEY PARİTE, G02 & G03 KABUL SÜİTİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F3.1 · Harcanabilir PostgreSQL (DISPOSABLE_SYNTHETIC) 3-Yüzey Parite, G02/G03, Dönem Kilidi, Eşzamanlılık ve RLS",
  () => {
    let pool: Pool;
    let adminActorId: string;
    let managerActorId: string;
    let operatorActorId: string;
    let viewerActorId: string;

    const RESET_TABLES = [
      "import_external_keys",
      "mapping_reviews",
      "import_rows",
      "source_cells",
      "source_sheets",
      "payment_run_items",
      "payment_runs",
      "approvals",
      "management_journal_lines",
      "management_journal_entries",
      "payment_instances",
      "payments",
      "check_events",
      "checks",
      "loan_installments",
      "loans",
      "cashflow_lines",
      "cashflow_months",
      "accounting_periods",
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

    async function wipeDomainTables(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("alter table public.management_journal_entries disable trigger user");
        await client.query("alter table public.management_journal_lines disable trigger user");
        await client.query(
          `truncate ${RESET_TABLES.map((t) => `public.${t}`).join(", ")} cascade`,
        );
        await client.query("alter table public.management_journal_lines enable trigger user");
        await client.query("alter table public.management_journal_entries enable trigger user");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("truncate public.parties, public.categories cascade");
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      assertDisposableTargetDb(undefined, "F3.1 payment radar verification suite");

      pool = new Pool({ connectionString: DISPOSABLE_DB_URL!, max: 6 });
      const liveDb = await pool.query<{ d: string }>("select current_database() as d");
      expect(isDisposableDatabaseName(liveDb.rows[0]!.d)).toBe(true);

      await wipeDomainTables();

      const seedUser = async (
        username: string,
        displayName: string,
        role: "admin" | "finance_manager" | "finance_operator" | "viewer",
      ): Promise<string> => {
        const res = await pool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active)
           values ($1, 'DISABLED-SYNTHETIC-HASH', $2, $3, true)
           on conflict (username) do update set role = excluded.role, is_active = true
           returning id::text as id`,
          [username, displayName, role],
        );
        return res.rows[0]!.id;
      };

      adminActorId = await seedUser("f31-admin", "F3.1 Admin", "admin");
      managerActorId = await seedUser("f31-manager", "F3.1 Finans Müdürü", "finance_manager");
      operatorActorId = await seedUser("f31-operator", "F3.1 Operatör", "finance_operator");
      viewerActorId = await seedUser("f31-viewer", "F3.1 İzleyici", "viewer");
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (pool) {
        await pool.end();
      }
    });

    it(
      "1) Golden V2 01_ODEMELER uçtan uca import -> /payments, /payments/items ve /payments/calendar 3-yüzey paritesi, EOM (28/29 Şubat & 31 Mart) ve VUK Md. 18 tatil uyumu",
      async () => {
        await wipeDomainTables();
        const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        const client = await pool.connect();
        let previewSha = "";
        try {
          const prev = await previewImport(
            client,
            golden.buffer,
            "golden-v2-f31.xlsx",
            managerActorId,
            { role: "finance_manager" },
          );
          expect(prev.ok).toBe(true);
          if (!prev.ok) throw new Error(prev.rejection.message);
          previewSha = prev.report.sha256;
        } finally {
          client.release();
        }

        const confirmed = await confirmImport(
          pool,
          golden.buffer,
          "golden-v2-f31.xlsx",
          managerActorId,
          previewSha,
          { role: "finance_manager" },
        );
        expect(confirmed.ok).toBe(true);

        // Generate instances for window around 2026-11-28 + Feb/Mar 2026 + Leap Feb 2028
        await ensureWindow(pool, GOLDEN_CUTOFF_DATE_ISTANBUL, managerActorId, 6);
        const feb2026 = await generateInstancesForMonth(pool, "2026-02-01", managerActorId);
        const mar2026 = await generateInstancesForMonth(pool, "2026-03-01", managerActorId);
        const feb2028 = await generateInstancesForMonth(pool, "2028-02-01", managerActorId);

        expect(feb2026.shortMonthAdjusted).toBe(1);
        expect(mar2026.shortMonthAdjusted).toBe(0);
        expect(feb2028.shortMonthAdjusted).toBe(1);

        // Idempotent re-generation creates 0 duplicates and 0 extra generate_instances audits
        const auditBeforeIdem = await pool.query<{ n: number }>(
          `select count(*)::int as n from public.audit_logs where action = 'generate_instances'`,
        );
        const feb2026Repeat = await generateInstancesForMonth(pool, "2026-02-01", managerActorId);
        const auditAfterIdem = await pool.query<{ n: number }>(
          `select count(*)::int as n from public.audit_logs where action = 'generate_instances'`,
        );
        expect(feb2026Repeat.created).toBe(0);
        expect(auditAfterIdem.rows[0]!.n).toBe(auditBeforeIdem.rows[0]!.n);

        // Surface 2 (/payments/items): Active templates match 01_ODEMELER
        const itemsRes = await pool.query<{
          id: string;
          name: string;
          recurrence_type: string;
          due_day: number | null;
          due_date: string | null;
          default_amount: string | null;
          currency: string;
          amount_confidence: string;
          status: string;
        }>(
          `select id::text as id,
                  name,
                  recurrence_type,
                  due_day,
                  to_char(due_date, 'YYYY-MM-DD') as due_date,
                  default_amount::text as default_amount,
                  coalesce(currency, 'TRY') as currency,
                  amount_confidence,
                  status
             from public.payments
            where status <> 'archived'
            order by name asc`,
        );
        expect(itemsRes.rows).toHaveLength(5);

        const g02NullTpl = itemsRes.rows.find((r) => r.name.includes("G02 Boş"))!;
        const g02ZeroTpl = itemsRes.rows.find((r) => r.name.includes("G02 Sıfır"))!;
        const g03Tpl = itemsRes.rows.find((r) => r.name.includes("G03"))!;
        const eomTpl = itemsRes.rows.find((r) => r.name.includes("Ay Sonu Vade"))!;
        const holTpl = itemsRes.rows.find((r) => r.name.includes("VUK Md. 18"))!;

        expect(g02NullTpl.default_amount).toBeNull();
        expect(g02NullTpl.amount_confidence).toBe("unknown");
        expect(Number(g02ZeroTpl.default_amount)).toBe(0);
        expect(g02ZeroTpl.amount_confidence).toBe("known");
        expect(Number(g03Tpl.default_amount)).toBe(30_000);
        expect(Number(eomTpl.default_amount)).toBe(50_000);
        expect(Number(holTpl.default_amount)).toBe(15_000);

        // Verify EOM clamping on 2026-02-28, 2026-03-31, and 2028-02-29 against independent oracle
        const eomInstRes = await pool.query<{
          instance_month: string;
          due_date: string;
          note: string | null;
        }>(
          `select to_char(instance_month, 'YYYY-MM-DD') as instance_month,
                  to_char(due_date, 'YYYY-MM-DD') as due_date,
                  note
             from public.payment_instances
            where payment_id = $1::uuid
              and instance_month in ('2026-02-01', '2026-03-01', '2028-02-01')
            order by instance_month asc`,
          [eomTpl.id],
        );
        expect(eomInstRes.rows).toEqual([
          {
            instance_month: "2026-02-01",
            due_date: oraShortMonthDueDate(2026, 2, 31).dueDateIso,
            note: "short_month_adjustment",
          },
          {
            instance_month: "2026-03-01",
            due_date: oraShortMonthDueDate(2026, 3, 31).dueDateIso,
            note: null,
          },
          {
            instance_month: "2028-02-01",
            due_date: oraShortMonthDueDate(2028, 2, 31).dueDateIso,
            note: "short_month_adjustment",
          },
        ]);

        // Verify October 29 Republic Day holiday item on calendar & VUK Md. 18 shift oracle
        const octCal = await loadCalendarMonthInstances(pool, "2026-10-01", "2026-10-31");
        const holInst = octCal.find((r) => r.payment_id === holTpl.id)!;
        expect(holInst.due_date).toBe("2026-10-29");
        expect(holInst.amount).toBe(15_000);
        const trHoliday = getTurkishHoliday("2026-10-29");
        expect(trHoliday?.halfDay).toBe(false);
        expect(oraShiftVuk18BusinessDay(holInst.due_date).effectiveDate).toBe("2026-10-30");

        // Independent BigInt kuruş oracle for November 2026 (2026-11-01 .. 2026-11-30)
        const expectedNovOracle = oraEvaluatePaymentSurfaceKurus([
          {
            code: "PR-ODM-G03-30K",
            dueDate: "2026-11-30",
            amountTry: 30_000,
            paidTry: null,
            currency: "TRY",
            status: "unpaid",
          },
          {
            code: "PR-ODM-G02-NULL",
            dueDate: "2026-11-10",
            amountTry: null,
            paidTry: null,
            currency: "TRY",
            status: "unpaid",
          },
          {
            code: "PR-ODM-G02-ZERO",
            dueDate: "2026-11-10",
            amountTry: 0,
            paidTry: null,
            currency: "TRY",
            status: "unpaid",
          },
          {
            code: "PR-ODM-EOM-31",
            dueDate: oraShortMonthDueDate(2026, 11, 31).dueDateIso,
            amountTry: 50_000,
            paidTry: null,
            currency: "TRY",
            status: "unpaid",
          },
        ]);
        expect(expectedNovOracle.tryScheduled).toBe(80_000);
        expect(expectedNovOracle.tryRemaining).toBe(80_000);
        expect(expectedNovOracle.missingCount).toBe(1);
        expect(expectedNovOracle.explicitZeroCount).toBe(1);
        expect(expectedNovOracle.activeCount).toBe(4);

        // Surface 1: /payments radar (loadPaymentDashboard bounded to Nov 2026 + monthSummary)
        const radarNov = await loadPaymentDashboard(pool, "2026-11-01", "2026-11-30");
        const radarNovBuckets = radarNov.buckets.filter(
          (b) => b.dueDate >= "2026-11-01" && b.dueDate <= "2026-11-30",
        );
        const radarNovKnownSum = radarNovBuckets.reduce((acc, b) => acc + b.knownAmount, 0);
        const radarNovMissing = radarNovBuckets.reduce((acc, b) => acc + b.unknownCount, 0);
        const radarNovCount = radarNovBuckets.reduce((acc, b) => acc + b.count, 0);
        const summaryNov = await monthSummary(pool, "2026-11-01");

        // Surface 2: /payments/items templates active in Nov 2026
        const itemsNovActive = itemsRes.rows.filter(
          (t) =>
            t.recurrence_type === "monthly" ||
            (t.recurrence_type === "one_off" && t.due_date?.startsWith("2026-11")),
        );
        const itemsNovOracle = oraSumKnownAndMissing(
          itemsNovActive.map((t) => t.default_amount),
        );

        // Surface 3: /payments/calendar (loadCalendarMonthInstances)
        const calNov = await loadCalendarMonthInstances(pool, "2026-11-01", "2026-11-30");
        const calNovOracle = oraSumKnownAndMissing(
          calNov.map((r) => r.remaining_amount ?? null),
        );

        // Assert strict 3-surface parity against independent BigInt oracle
        expect(radarNovKnownSum).toBe(expectedNovOracle.tryRemaining);
        expect(summaryNov.known_total).toBe(expectedNovOracle.tryScheduled);
        expect(summaryNov.known_remaining).toBe(expectedNovOracle.tryRemaining);
        expect(itemsNovOracle.knownSumNum).toBe(expectedNovOracle.tryScheduled);
        expect(calNovOracle.knownSumNum).toBe(expectedNovOracle.tryRemaining);

        expect(radarNovMissing).toBe(expectedNovOracle.missingCount);
        expect(summaryNov.missing_count).toBe(expectedNovOracle.missingCount);
        expect(itemsNovOracle.missingCount).toBe(expectedNovOracle.missingCount);
        expect(calNovOracle.missingCount).toBe(expectedNovOracle.missingCount);
        expect(calNovOracle.explicitZeroCount).toBe(expectedNovOracle.explicitZeroCount);

        expect(radarNovCount).toBe(expectedNovOracle.activeCount);
        expect(itemsNovActive).toHaveLength(expectedNovOracle.activeCount);
        expect(calNov).toHaveLength(expectedNovOracle.activeCount);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "2) Ek B G02 (BLANK != ZERO) tamamlama + Ek B G03 (30.000 -> 12.000 kısmi -> 18.000 kalan -> geri al -> iptal), hızlı çift tıklama ve eşzamanlı kısmi dilim güvenliği",
      async () => {
        // ── A. Ek B G02: Missing vs Zero separation & completion ──
        const missingBefore = await allMissingAmountInstances(pool);
        expect(missingBefore.length).toBeGreaterThanOrEqual(1);
        expect(missingBefore.every((m) => m.amount === null && m.amount_status === "missing")).toBe(
          true,
        );
        expect(missingBefore.some((m) => m.name.includes("G02 Sıfır"))).toBe(false);

        const novMissing = missingBefore.find((m) => m.due_date === "2026-11-10")!;
        expect(novMissing).toBeDefined();

        // Fill November missing amount with 8.750,50 TRY
        await setInstanceAmount(pool, novMissing.id, 8_750.5, operatorActorId);
        const afterFillSummary = await monthSummary(pool, "2026-11-01");
        expect(afterFillSummary.missing_count).toBe(0);
        expect(afterFillSummary.known_total).toBe(88_750.5);

        // Re-setting identical manual amount is a true no-op (0 duplicate audit rows)
        const setAmtAuditBefore = await pool.query<{ n: number }>(
          `select count(*)::int as n from public.audit_logs where entity_id = $1::uuid and action = 'set_instance_amount'`,
          [novMissing.id],
        );
        await setInstanceAmount(pool, novMissing.id, 8_750.5, operatorActorId);
        const setAmtAuditAfter = await pool.query<{ n: number }>(
          `select count(*)::int as n from public.audit_logs where entity_id = $1::uuid and action = 'set_instance_amount'`,
          [novMissing.id],
        );
        expect(setAmtAuditBefore.rows[0]!.n).toBe(1);
        expect(setAmtAuditAfter.rows[0]!.n).toBe(1);

        // ── B. Ek B G03: 30.000 TRY principal -> 12.000 TRY partial (with rapid double-click!) ──
        const g03InstRes = await pool.query<{ id: string }>(
          `select i.id::text as id
             from public.payment_instances i
             join public.payments p on p.id = i.payment_id
            where p.name like '%G03%'
              and i.due_date = '2026-11-30'
            limit 1`,
        );
        const g03Id = g03InstRes.rows[0]!.id;

        // Fire two simultaneous rapid double-clicks submitting "12.000,00" and 12000
        const [clickA, clickB] = await Promise.all([
          recordPaymentInstancePartial(pool, g03Id, "12.000,00", operatorActorId, {
            settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
            mode: "set",
          }),
          recordPaymentInstancePartial(pool, g03Id, 12_000, operatorActorId, {
            settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
            mode: "set",
          }),
        ]);

        const noopCount = [clickA, clickB].filter((r) => r.idempotentNoop).length;
        const appliedCount = [clickA, clickB].filter((r) => !r.idempotentNoop).length;
        expect(appliedCount).toBe(1);
        expect(noopCount).toBe(1);
        expect(clickA.paidAmount).toBe(12_000);
        expect(clickA.remainingAmount).toBe(
          GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterPartialTry,
        );
        expect(clickB.remainingAmount).toBe(18_000);

        // Verify 0 duplicate audit rows & balanced management journal entry
        const partialAudits = await pool.query<{ n: number }>(
          `select count(*)::int as n
             from public.audit_logs
            where entity_table = 'payment_instances'
              and entity_id = $1::uuid
              and action = 'mark_partial'`,
          [g03Id],
        );
        expect(partialAudits.rows[0]!.n).toBe(1);

        const g03Journal = await pool.query<{
          id: string;
          status: string;
          debit_sum: string;
          credit_sum: string;
        }>(
          `select e.id::text as id,
                  e.status,
                  coalesce(sum(l.debit_try), 0)::text as debit_sum,
                  coalesce(sum(l.credit_try), 0)::text as credit_sum
             from public.management_journal_entries e
             join public.management_journal_lines l on l.entry_id = e.id
            where e.source_id = $1::uuid
            group by e.id, e.status`,
          [g03Id],
        );
        expect(g03Journal.rows).toHaveLength(1);
        expect(g03Journal.rows[0]!.status).toBe("posted");
        expect(Number(g03Journal.rows[0]!.debit_sum)).toBe(12_000);
        expect(Number(g03Journal.rows[0]!.credit_sum)).toBe(12_000);

        // Verify remaining = 18.000 TRY across /payments radar, /payments/calendar, and /payments/history
        const calAfterPartial = await loadCalendarMonthInstances(
          pool,
          "2026-11-01",
          "2026-11-30",
        );
        const g03OnCal = calAfterPartial.find((r) => r.id === g03Id)!;
        expect(g03OnCal.status).toBe("partial");
        expect(g03OnCal.paid_amount).toBe(12_000);
        expect(g03OnCal.remaining_amount).toBe(18_000);

        const radarAfterPartial = await loadPaymentDashboard(
          pool,
          "2026-11-01",
          "2026-11-30",
        );
        const radarPartialBucket = radarAfterPartial.buckets.find(
          (b) => b.dueDate === "2026-11-30" && b.status === "partial",
        )!;
        expect(radarPartialBucket.knownAmount).toBe(18_000);

        const summaryAfterPartial = await monthSummary(pool, "2026-11-01");
        // 88.750,50 total - 12.000,00 paid = 76.750,50 remaining
        expect(summaryAfterPartial.paid_known).toBe(12_000);
        expect(summaryAfterPartial.known_remaining).toBe(76_750.5);
        expect(summaryAfterPartial.unexplainedGapTry).toBe(0);

        // ── C. Ek B G03 Reversal (`markInstanceUnpaid`) -> 30.000 TRY remaining ──
        await markInstanceUnpaid(pool, g03Id, operatorActorId);
        const calAfterReversal = await loadCalendarMonthInstances(
          pool,
          "2026-11-01",
          "2026-11-30",
        );
        const g03Reopened = calAfterReversal.find((r) => r.id === g03Id)!;
        expect(g03Reopened.status).toBe(
          GOLDEN_PR_ORACLE.cases.G03.expectedDb.afterReversalStatus,
        );
        expect(g03Reopened.paid_amount).toBeNull();
        expect(g03Reopened.remaining_amount).toBe(
          GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterReversalTry,
        );

        // Verify journal storno net balance = 0.00 TRY
        const journalNetAfterReversal = await pool.query<{ net_try: string }>(
          `select coalesce(sum(l.debit_try - l.credit_try) filter (where ma.code = '770'), 0)::text as net_try
             from public.management_journal_entries e
             join public.management_journal_lines l on l.entry_id = e.id
             join public.management_accounts ma on ma.id = l.account_id
            where e.source_id = $1::uuid
               or e.reversal_of_entry_id in (select id from public.management_journal_entries where source_id = $1::uuid)`,
          [g03Id],
        );
        expect(Number(journalNetAfterReversal.rows[0]!.net_try)).toBe(0);

        // ── D. Ek B G03 Cancellation (`cancelInstance`) -> 0 TRY effective load + history & audit ──
        await cancelInstance(pool, g03Id, "G03 tedarikçi mutabakat iptali", operatorActorId);

        const calAfterCancel = await loadCalendarMonthInstances(
          pool,
          "2026-11-01",
          "2026-11-30",
        );
        expect(calAfterCancel.some((r) => r.id === g03Id)).toBe(false);

        const summaryAfterCancel = await monthSummary(pool, "2026-11-01");
        // 88.750,50 - 30.000,00 cancelled = 58.750,50 active remaining
        expect(summaryAfterCancel.known_total).toBe(58_750.5);
        expect(summaryAfterCancel.known_remaining).toBe(58_750.5);
        expect(summaryAfterCancel.cancelledCount).toBe(1);
        expect(summaryAfterCancel.cancelledKnownTotal).toBe(30_000);

        // Duplicate cancel click is cleanly rejected with 0 extra audit rows
        await expect(
          cancelInstance(pool, g03Id, "tekrar iptal denemesi", operatorActorId),
        ).rejects.toThrow(/durumundan iptal edilemez/);

        // Verify /payments/history timeline & audit trail for G03 (partial, reopened, cancelled = 3 events)
        const historyG03 = await paymentHistoryEvents(pool, { q: "G03" });
        const eventTypes = historyG03.map((e) => e.eventType);
        expect(eventTypes).toEqual(expect.arrayContaining(["partial", "reopened", "cancelled"]));
        expect(historyG03).toHaveLength(
          GOLDEN_PR_ORACLE.cases.G03.expectedDb.auditEventsExpected,
        );
        const histCounts = await paymentHistoryCounts(pool, { q: "G03" });
        expect(histCounts).toEqual({
          total: 3,
          paid: 0,
          partial: 1,
          reopened: 1,
          cancelled: 1,
        });

        // ── E. Concurrent Multi-Tranche Partial Payments under FOR UPDATE (`mode: "accumulate"`) ──
        const concCreated = await createPayment(
          pool,
          {
            name: "Eşzamanlı Dilim Testi 30K",
            recurrence_type: "one_off",
            due_date: "2026-11-25",
            default_amount: 30_000,
            currency: "TRY",
            iban: computeSyntheticTurkishIban("00015", "0000000000000777"),
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const concInstId = concCreated.createdInstanceIds[0]!;

        // Two concurrent partial tranches: 12.000 + 10.000 -> serialized via FOR UPDATE to 22.000 paid, 8.000 remaining
        const [tranche1, tranche2] = await Promise.all([
          recordPaymentInstancePartial(pool, concInstId, 12_000, operatorActorId, {
            settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
            mode: "accumulate",
          }),
          recordPaymentInstancePartial(pool, concInstId, 10_000, operatorActorId, {
            settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
            mode: "accumulate",
          }),
        ]);
        expect([tranche1.paidAmount, tranche2.paidAmount].sort((a, b) => a - b)).toEqual([
          12_000,
          22_000,
        ]);

        const afterTwoTranches = await pool.query<{
          status: string;
          paid_amount: string;
        }>(`select status, paid_amount::text from public.payment_instances where id = $1::uuid`, [
          concInstId,
        ]);
        expect(afterTwoTranches.rows[0]!.status).toBe("partial");
        expect(Number(afterTwoTranches.rows[0]!.paid_amount)).toBe(22_000);

        // Overpayment tranche (20.000 when 8.000 remains) rejects without corrupting paid_amount
        await expect(
          recordPaymentInstancePartial(pool, concInstId, 20_000, operatorActorId, {
            settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
            mode: "accumulate",
          }),
        ).rejects.toThrow(/toplam tutarı aşamaz/);

        const afterRejectedOverpay = await pool.query<{
          status: string;
          paid_amount: string;
        }>(`select status, paid_amount::text from public.payment_instances where id = $1::uuid`, [
          concInstId,
        ]);
        expect(afterRejectedOverpay.rows[0]!.status).toBe("partial");
        expect(Number(afterRejectedOverpay.rows[0]!.paid_amount)).toBe(22_000);

        // Final 8.000 tranche transitions cleanly to `paid` (remaining = 0)
        const finalTranche = await recordPaymentInstancePartial(
          pool,
          concInstId,
          8_000,
          operatorActorId,
          {
            settledDateISO: GOLDEN_CUTOFF_DATE_ISTANBUL,
            mode: "accumulate",
          },
        );
        expect(finalTranche.status).toBe("paid");
        expect(finalTranche.paidAmount).toBe(30_000);
        expect(finalTranche.remainingAmount).toBe(0);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "3) Çoklu Döviz İzolasyonu (DEC-F04-02), Tekrar Sıklıkları (weekly/quarterly/yearly), Ay Sınırı Vade Kayması (+7d) ve Arşiv/Geri Yükleme",
      async () => {
        // ── A. Foreign currency (1.000 USD) isolation vs TCMB rate consolidation ──
        const usdCreated = await createPayment(
          pool,
          {
            name: "Yurtdışı Bulut Lisansı USD",
            recurrence_type: "one_off",
            due_date: "2026-11-29",
            default_amount: 1_000,
            currency: "USD",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const usdInstId = usdCreated.createdInstanceIds[0]!;

        // Pure TRY calendar dayFlags & radar NEVER sum 1.000 USD 1:1 into TRY
        const calNov29 = (await loadCalendarMonthInstances(pool, "2026-11-01", "2026-11-30")).filter(
          (r) => r.due_date === "2026-11-29",
        );
        const flagsNov29 = dayFlags(
          calNov29.map((r) => ({
            id: r.id,
            dueDate: r.due_date,
            amount: r.amount,
            status: r.status,
            currency: r.currency ?? null,
          })),
          { large: 50_000, critical: 100_000, clusterCount: 3 },
        );
        expect(flagsNov29.knownSum).toBe(0);
        expect(flagsNov29.foreignCount).toBe(1);

        // CONSOLIDATED without USD TCMB rate flags unconvertibleForeignCount >= 1
        const consolNoRate = await loadPaymentDashboardForCurrency(
          pool,
          "2026-11-29",
          "2026-11-29",
          "CONSOLIDATED",
        );
        const nov29NoRateBucket = consolNoRate.buckets.find((b) => b.dueDate === "2026-11-29")!;
        expect(consolNoRate.unconvertibleForeignCount).toBeGreaterThanOrEqual(1);
        expect(nov29NoRateBucket.knownAmount).toBe(0);
        expect(nov29NoRateBucket.foreignCurrencyCount).toBe(1);

        // Record TCMB USD = 30.0000 -> CONSOLIDATED converts 1.000 USD -> 30.000 TRY
        await recordRate(
          pool,
          {
            baseCurrency: "USD",
            quoteCurrency: "TRY",
            rate: Number(ORACLE_TCMB_RATES_COMPLETE.USD),
            rateDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
            source: "tcmb",
          },
          managerActorId,
        );
        const consolWithRate = await loadPaymentDashboardForCurrency(
          pool,
          "2026-11-29",
          "2026-11-29",
          "CONSOLIDATED",
        );
        const expectedFxOracle = oraConsolidateCurrencies(
          [{ amount: 1_000, currency: "USD" }],
          { USD: ORACLE_TCMB_RATES_COMPLETE.USD },
        );
        const nov29WithRateBucket = consolWithRate.buckets.find(
          (b) => b.dueDate === "2026-11-29",
        )!;
        expect(consolWithRate.unconvertibleForeignCount).toBe(0);
        expect(nov29WithRateBucket.knownAmount).toBe(expectedFxOracle.consolidatedTry);
        expect(nov29WithRateBucket.knownAmount).toBe(30_000);

        // Pure TRY mode STILL excludes 1.000 USD even when TCMB rate exists
        const pureTryMode = await loadPaymentDashboardForCurrency(
          pool,
          "2026-11-29",
          "2026-11-29",
          "TRY",
        );
        const nov29PureTryBucket = pureTryMode.buckets.find((b) => b.dueDate === "2026-11-29")!;
        expect(nov29PureTryBucket.knownAmount).toBe(0);
        expect(nov29PureTryBucket.foreignCurrencyCount).toBe(1);

        // Clean up USD test instance so downstream counts stay deterministic
        await cancelInstance(pool, usdInstId, "USD izolasyon testi tamamlandı", operatorActorId);

        // ── B. Weekly, Quarterly & Yearly schedule generation + template edit reconciliation ──
        const weeklyTpl = await createPayment(
          pool,
          {
            name: "Haftalık Atölye Servis Ödemesi",
            recurrence_type: "weekly",
            due_day: 2,
            default_amount: 2_500,
            currency: "TRY",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const novWeeklyRes = await pool.query<{ amount: string; note: string }>(
          `select amount::text as amount, note
             from public.payment_instances
            where payment_id = $1::uuid and instance_month = '2026-11-01'`,
          [weeklyTpl.paymentId],
        );
        // Days 2, 9, 16, 23, 30 in 30-day Nov 2026 -> 5 weeks * 2.500 = 12.500 TRY
        expect(Number(novWeeklyRes.rows[0]!.amount)).toBe(12_500);
        expect(novWeeklyRes.rows[0]!.note).toBe("weekly_x5");

        const quarterlyTpl = await createPayment(
          pool,
          {
            name: "Çeyreklik Geçici Vergi",
            recurrence_type: "quarterly",
            due_day: 17,
            due_date: "2026-11-17",
            default_amount: 40_000,
            currency: "TRY",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const qMonths = await pool.query<{ instance_month: string }>(
          `select to_char(instance_month, 'YYYY-MM-DD') as instance_month
             from public.payment_instances
            where payment_id = $1::uuid
            order by instance_month asc`,
          [quarterlyTpl.paymentId],
        );
        expect(qMonths.rows.map((r) => r.instance_month)).toEqual(["2026-11-01", "2027-02-01"]);

        // Template update cascades to open future generated instances (`2027-02-01`)
        await updatePaymentWithCascade(
          pool,
          quarterlyTpl.paymentId,
          {
            name: "Çeyreklik Geçici Vergi (Güncel)",
            recurrence_type: "quarterly",
            due_day: 17,
            due_date: "2026-11-17",
            default_amount: 45_000,
            currency: "TRY",
            amount_confidence: "known",
            direction: "outflow",
            priority: "high",
            flexibility_class: "critical",
            status: "active",
            category_id: null,
            provider_party_id: null,
            owner_party_id: null,
            cash_account_id: null,
            description: null,
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const feb2027Q = await pool.query<{ amount: string }>(
          `select amount::text as amount
             from public.payment_instances
            where payment_id = $1::uuid and instance_month = '2027-02-01'`,
          [quarterlyTpl.paymentId],
        );
        expect(Number(feb2027Q.rows[0]!.amount)).toBe(45_000);

        // ── C. Cross-month Vade Kayması (+7d) & 3-Surface Calendar Parity ──
        const shiftTpl = await createPayment(
          pool,
          {
            name: "Vade Kaydırma Parite Testi",
            recurrence_type: "one_off",
            due_date: "2026-11-26",
            default_amount: 9_000,
            currency: "TRY",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const shiftInstId = shiftTpl.createdInstanceIds[0]!;
        await pool.query(`update public.payment_instances set status = 'late' where id = $1::uuid`, [
          shiftInstId,
        ]);

        // Shift +7 days: 2026-11-26 -> 2026-12-03 (crosses Nov -> Dec boundary!)
        const shifted = await shiftPaymentInstancesDueDate(
          pool,
          [shiftInstId],
          7,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        expect(shifted.shiftedCount).toBe(1);
        expect(shifted.rows[0]).toEqual({
          id: shiftInstId,
          previousDueDate: "2026-11-26",
          dueDate: "2026-12-03",
          status: "late", // Preserves 0027_status_transition_guard status while refreshing risk_reasons!
        });

        const shiftedDbRow = await pool.query<{
          rescheduled_from_date: string | null;
          risk_reasons: string[];
        }>(
          `select to_char(rescheduled_from_date, 'YYYY-MM-DD') as rescheduled_from_date,
                  risk_reasons
             from public.payment_instances where id = $1::uuid`,
          [shiftInstId],
        );
        expect(shiftedDbRow.rows[0]!.rescheduled_from_date).toBe("2026-11-26");
        expect(shiftedDbRow.rows[0]!.risk_reasons).not.toContain("overdue");

        // Nov calendar NO LONGER has it; Dec calendar HAS it on Dec 3 (matching /payments radar!)
        const novCalAfterShift = await loadCalendarMonthInstances(
          pool,
          "2026-11-01",
          "2026-11-30",
        );
        const decCalAfterShift = await loadCalendarMonthInstances(
          pool,
          "2026-12-01",
          "2026-12-31",
        );
        expect(novCalAfterShift.some((r) => r.id === shiftInstId)).toBe(false);
        expect(
          decCalAfterShift.some((r) => r.id === shiftInstId && r.due_date === "2026-12-03"),
        ).toBe(true);

        // ── D. Archive Cascade & Controlled Restore (RBAC gated) ──
        const archiveRes = await archivePaymentWithCascade(
          pool,
          weeklyTpl.paymentId,
          { reason: "Sözleşme sona erdi", archivedByLabel: "F3.1 Operatör" },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        expect(archiveRes.cancelledCount).toBeGreaterThanOrEqual(1);

        const archiveRows = await listArchive(pool, "payments");
        expect(archiveRows.some((r) => r.id === weeklyTpl.paymentId)).toBe(true);

        // Operator CANNOT restore from archive (admin / finance_manager only!)
        await expect(
          restoreArchivedPayment(
            pool,
            weeklyTpl.paymentId,
            GOLDEN_CUTOFF_DATE_ISTANBUL,
            operatorActorId,
          ),
        ).rejects.toThrow(/admin veya finans müdürü/);

        // Finance manager CAN restore from archive -> status = active + audit('restore_record')
        const restored = await restoreArchivedPayment(
          pool,
          weeklyTpl.paymentId,
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          managerActorId,
        );
        expect(restored.restoredId).toBe(weeklyTpl.paymentId);

        const restoreAudit = await pool.query<{ n: number }>(
          `select count(*)::int as n
             from public.audit_logs
            where entity_table = 'payments'
              and entity_id = $1::uuid
              and action = 'restore_record'`,
          [weeklyTpl.paymentId],
        );
        expect(restoreAudit.rows[0]!.n).toBe(1);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );

    it(
      "4) Kapalı Dönem Reddi (0 SQL Mutasyonu), PostgreSQL Rol Bazlı RLS (viewer / finance_approver) ve Çoklu Tüzel Kişilik (legal_entity_id) İzolasyonu",
      async () => {
        // Create two open obligations: one in 2026-09 (to be locked) and one on 2026-08-29 (to test shifting INTO locked 2026-09)
        const sepCreated = await createPayment(
          pool,
          {
            name: "Eylül Kapalı Dönem Test Ödemesi",
            recurrence_type: "one_off",
            due_date: "2026-09-15",
            default_amount: 14_000,
            currency: "TRY",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const sepInstId = sepCreated.createdInstanceIds[0]!;

        const augCreated = await createPayment(
          pool,
          {
            name: "Ağustos Sonu Kilitli Eylül'e Kayma Testi",
            recurrence_type: "one_off",
            due_date: "2026-08-29",
            default_amount: 6_500,
            currency: "TRY",
          },
          GOLDEN_CUTOFF_DATE_ISTANBUL,
          operatorActorId,
        );
        const augInstId = augCreated.createdInstanceIds[0]!;

        // Lock September 2026 period
        await lockCashflowPeriod(
          pool,
          { monthId: "2026-09", allowWarnings: true, notes: "F3.1 kapalı dönem testi" },
          { id: adminActorId, role: "admin" },
        );

        try {
          const snapBefore = await pool.query(
            `select id::text as id, status, to_char(due_date, 'YYYY-MM-DD') as due_date, amount::text as amount, paid_amount::text as paid_amount
               from public.payment_instances
              where id = any($1::uuid[])
              order by id asc`,
            [[sepInstId, augInstId]],
          );
          const auditCountBefore = await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where entity_id = any($1::uuid[])`,
            [[sepInstId, augInstId]],
          );

          // All 5 mutations on locked 2026-09-01 MUST fail-closed with PERIOD_LOCKED_USER_MESSAGE
          await expect(
            markInstancePaid(pool, sepInstId, 14_000, operatorActorId, {
              settledDateISO: "2026-09-15",
            }),
          ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

          await expect(
            recordPaymentInstancePartial(pool, sepInstId, 5_000, operatorActorId, {
              settledDateISO: "2026-09-15",
            }),
          ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

          await expect(
            setInstanceAmount(pool, sepInstId, 15_000, operatorActorId),
          ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

          await expect(
            cancelInstance(pool, sepInstId, "kapalı dönem iptal denemesi", operatorActorId),
          ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

          // Shifting 2026-08-29 + 7d -> 2026-09-05 (INTO locked September!) MUST also fail-closed!
          await expect(
            shiftPaymentInstancesDueDate(
              pool,
              [augInstId],
              7,
              GOLDEN_CUTOFF_DATE_ISTANBUL,
              operatorActorId,
            ),
          ).rejects.toThrow(PERIOD_LOCKED_USER_MESSAGE);

          const snapAfter = await pool.query(
            `select id::text as id, status, to_char(due_date, 'YYYY-MM-DD') as due_date, amount::text as amount, paid_amount::text as paid_amount
               from public.payment_instances
              where id = any($1::uuid[])
              order by id asc`,
            [[sepInstId, augInstId]],
          );
          const auditCountAfter = await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where entity_id = any($1::uuid[])`,
            [[sepInstId, augInstId]],
          );

          // ZERO SQL mutations & ZERO audit rows emitted!
          expect(snapAfter.rows).toEqual(snapBefore.rows);
          expect(auditCountAfter.rows[0]!.n).toBe(auditCountBefore.rows[0]!.n);
        } finally {
          await reopenCashflowPeriod(
            pool,
            { monthId: "2026-09", reason: "F3.1 kapalı dönem doğrulama testi tamamlandı." },
            { id: adminActorId, role: "admin" },
          );
        }

        // ── B. PostgreSQL DB Role RLS: `mas_radar_viewer` & `mas_radar_finance_approver` denied writes ──
        for (const roRole of ["mas_radar_viewer", "mas_radar_finance_approver"] as const) {
          const roClient = await pool.connect();
          try {
            await roClient.query("begin");
            await roClient.query(`set local role ${roRole}`);

            const canRead = await roClient.query(
              `select id from public.payment_instances where id = $1::uuid`,
              [augInstId],
            );
            expect(canRead.rowCount).toBe(1);

            // UPDATE under RLS either raises 42501 or updates 0 rows (RESTRICTIVE/PERMISSIVE policy)
            let blocked = false;
            try {
              const upd = await roClient.query(
                `update public.payment_instances set amount = 99999 where id = $1::uuid`,
                [augInstId],
              );
              blocked = (upd.rowCount ?? 0) === 0;
            } catch (err) {
              blocked = (err as { code?: string }).code === "42501";
            }
            expect(blocked).toBe(true);

            await expect(
              roClient.query(
                `insert into public.payments (name, recurrence_type, due_day, status) values ('Yetkisiz', 'monthly', 5, 'active')`,
              ),
            ).rejects.toMatchObject({ code: "42501" });
          } finally {
            await roClient.query("rollback").catch(() => undefined);
            roClient.release();
          }
        }
        expect(viewerActorId).toBeTruthy();

        // ── C. Multi-Entity (`legal_entity_id`) RESTRICTIVE RLS Isolation ──
        const entitiesRes = await pool.query<{ id: string }>(
          `select id::text as id from public.legal_entities where is_active = true order by is_default desc, created_at asc limit 1`,
        );
        const entityAId = entitiesRes.rows[0]!.id;

        const entityBRes = await pool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, base_currency, is_default, is_active)
           values ('MAS-ENT-B-F31', 'MAS İkincil Tüzel Kişilik F3.1', 'TRY', false, true)
           on conflict (code) do update set is_active = true
           returning id::text as id`,
        );
        const entityBId = entityBRes.rows[0]!.id;

        const entityBPaymentRes = await pool.query<{ id: string }>(
          `insert into public.payments
             (name, recurrence_type, due_date, default_amount, currency, amount_confidence, direction, priority, status, legal_entity_id)
           values ('Entity B Gizli Ödeme Şablonu', 'one_off', '2026-11-22', 77000, 'TRY', 'known', 'outflow', 'high', 'active', $1::uuid)
           returning id::text as id`,
          [entityBId],
        );
        const entityBPaymentId = entityBPaymentRes.rows[0]!.id;

        await pool.query(
          `insert into public.payment_instances
             (payment_id, instance_month, due_date, amount, currency, amount_status, direction, status, legal_entity_id)
           values ($1::uuid, '2026-11-01', '2026-11-22', 77000, 'TRY', 'known', 'outflow', 'unpaid', $2::uuid)`,
          [entityBPaymentId, entityBId],
        );

        const scopedClient: PoolClient = await pool.connect();
        try {
          await scopedClient.query("begin");
          await scopedClient.query("set local role mas_radar_finance_operator");
          await scopedClient.query(
            "select set_config('app.current_legal_entity_id', $1, true)",
            [entityAId],
          );

          // Entity A operator CANNOT see Entity B template via getPaymentDetail (-> notFound() on /payments/[paymentId]/edit)
          const leakedDetail = await getPaymentDetail(scopedClient, entityBPaymentId);
          expect(leakedDetail).toBeNull();

          // Entity A operator CANNOT see Entity B instances on /payments/calendar
          const scopedNovCal = await loadCalendarMonthInstances(
            scopedClient,
            "2026-11-01",
            "2026-11-30",
          );
          expect(scopedNovCal.some((r) => r.payment_id === entityBPaymentId)).toBe(false);
        } finally {
          await scopedClient.query("rollback").catch(() => undefined);
          scopedClient.release();
        }
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
