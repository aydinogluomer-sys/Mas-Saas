/**
 * F6.3 · Asistan ve DecisionFacts — Çoklu-Döviz Vade Kalkanı (`DEC-F04-02` #2),
 * `G02 BLANK != ZERO` & `FIN-03` Kasa Açılış Bütünlüğü, Deterministik Soru-Cevap &
 * Salt-Okunur SQL Araç Kanıt İzi, Sıfır Finansal Mutasyon (`BEGIN TRANSACTION READ ONLY`),
 * Veri Azaltılmış Harici AI İstem + `429`/`500`/`timeout`/Boş Gövde Fallback,
 * Hedef Host AI Yönetişim Ölçümü (`getAssistantDataGovernancePosture`), `FND-08` Dinamik
 * Rota/API Korumaları ve `CSG-04` Tüzel Kişilik (`MAS-HQ` vs `MAS-SUB`) Yalıtım Süiti.
 *
 * Kutsal Kural: `127.0.0.1:5432 / mas_radar_dev` canlı veritabanına KESİNLİKLE bağlanmaz (`0` sorgu/yazım).
 * Canlı PG16 entegrasyon testleri yalnız harcanabilir izole `mas_radar_f63_verify` (`127.0.0.1:55463`)
 * kümesinde çalışır.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { APP_ROLES, canSeeRoute, type AppRole } from "@/lib/authz/matrix";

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

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mockRevalidatePath(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mockRedirect(url),
  notFound: () => mockNotFound(),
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

  const requireApiSession: typeof actual.requireApiSession = async () => {
    const user = await getRequestUser();
    if (!user) return null;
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
    requireApiSession,
    requireActionPermission,
  };
});

import AskPage from "@/app/(dashboard)/insights/ask/page";
import AnswerPage from "@/app/(dashboard)/insights/ask/[responseId]/page";
import { askQuestionAction } from "@/app/(dashboard)/insights/ask/actions";
import { GET as getFactsRoute } from "@/app/api/facts/route";
import { answerQuestion, listAiResponses, loadAiResponse } from "@/lib/ai/engine";
import { getAssistantDataGovernancePosture } from "@/lib/ai/governance";
import { query13WeekLiquidity, withReadOnlyTransaction } from "@/lib/ai/tools";
import {
  ask,
  buildFinancialContext,
  listConversations,
  loadConversationDetail,
  loadHistory,
} from "@/lib/assistant/engine";
import { getPool, runAsUser } from "@/lib/db";
import {
  computeDualCashRunway,
  loadDecisionFacts,
  summarizeMaturityLoad30d,
  type DecisionFact,
} from "@/lib/facts/engine";
import { answerTelegramQuestion } from "@/lib/telegram/assistant";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BAĞIMSIZ SAF `BigInt` KURUŞ VE DÖVİZ ORACLE'I (`src/lib/**` ARİTMETİĞİNDEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10_000);

function oraKurus(amount: string | number): bigint {
  const s = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [w = "0", fRaw = ""] = clean.split(".");
  const f = (fRaw + "00").slice(0, 2);
  const abs = BigInt(w) * BI_100 + BigInt(f);
  return neg ? -abs : abs;
}

function oraRate4(rateStr: string | number): bigint {
  const s = typeof rateStr === "number" ? rateStr.toFixed(4) : rateStr.trim();
  const [w = "0", fRaw = ""] = s.split(".");
  const f = (fRaw + "0000").slice(0, 4);
  return BigInt(w) * BI_10000 + BigInt(f);
}

function oraConvertForeignToTryKurus(nativeAmount: string | number, rate4Str: string | number): bigint {
  const nativeK = oraKurus(nativeAmount);
  const r4 = oraRate4(rate4Str);
  const neg = nativeK < BI_0;
  const prod = (neg ? -nativeK : nativeK) * r4;
  const q = prod / BI_10000;
  const rem = prod % BI_10000;
  const rounded = rem * BI_2 >= BI_10000 ? q + BI_1 : q;
  return neg ? -rounded : rounded;
}

function oraToMoneyNumber(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = String(abs % BI_100).padStart(2, "0");
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac}`);
}

const RAW_CANDIDATE_DB_URL =
  process.env.TEST_DATABASE_URL?.trim() ||
  process.env.VERIFY_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "";

const DISPOSABLE_F63_DB_URL = (() => {
  if (!RAW_CANDIDATE_DB_URL) return null;
  try {
    const parsed = new URL(RAW_CANDIDATE_DB_URL);
    const dbName = databaseNameFromUrl(RAW_CANDIDATE_DB_URL);
    const port = Number(parsed.port || "5432");
    if (dbName === "mas_radar_dev" || port === 5432 || !isDisposableDatabaseName(dbName)) {
      return null;
    }
    return RAW_CANDIDATE_DB_URL;
  } catch {
    return null;
  }
})();

const describePg = DISPOSABLE_F63_DB_URL ? describe : describe.skip;
const PG_TIMEOUT_MS = SUBPROCESS_TEST_TIMEOUT_MS;

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf (DB-Bağımsız) DEC-F04-02 #2 Oracle, G02 BLANK != ZERO, Yönetişim & FND-08
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F6.3 · Saf DEC-F04-02 #2 Döviz Kalkanı, G02 BLANK != ZERO, Yönetişim ve FND-08 Korumaları", () => {
  beforeEach(() => {
    mockedSessionUser = undefined;
    mockRedirect.mockClear();
    mockNotFound.mockClear();
  });

  it("1. DEC-F04-02 #2 & G02 BLANK != ZERO: BigInt kuruş oracle ile saf TRY ve yabancı para ayrımı, null tutar/açılış kalkanı", () => {
    const expectedTryCheckKurus = oraKurus("42500.00") + oraKurus("17500.00"); // 60.000 TL
    const checkSummary = summarizeMaturityLoad30d(
      [
        { amount: 42_500, currency: "TRY" },
        { amount: 17_500, currency: "TRY" },
        { amount: 5_000, currency: "USD" },
        { amount: 3_200, currency: "EUR" },
        { amount: 1_800, currency: "GBP" },
      ],
      {
        baseExplanation: "Önümüzdeki 30 gün içindeki açık çek çıkışları.",
        itemLabel: "çek",
      },
    );

    expect(checkSummary.tryTotal).toBe(oraToMoneyNumber(expectedTryCheckKurus));
    expect(checkSummary.tryTotal).toBe(60_000);
    expect(checkSummary.foreignCount).toBe(3);
    expect(checkSummary.value).toBe("60.000 TL (+ 5.000 USD, 3.200 EUR, 1.800 GBP)");
    // 60.000 + 5.000 + 3.200 + 1.800 = 70.000 asla üretilmez!
    expect(checkSummary.value).not.toContain("70.000");
    expect(checkSummary.explanation).toContain("3 çek TRY-dışı — toplamda yok");
    expect(checkSummary.confidence).toBe("source");

    // G02 BLANK != ZERO: tüm TRY tutarları null ise "0 TL" değil "TUTAR EKSİK"
    const missingCheckSummary = summarizeMaturityLoad30d(
      [
        { amount: null, currency: "TRY" },
        { amount: null, currency: "TRY" },
      ],
      {
        baseExplanation: "Önümüzdeki 30 gün içindeki açık çek çıkışları.",
        itemLabel: "çek",
      },
    );
    expect(missingCheckSummary.value).toBe("TUTAR EKSİK");
    expect(missingCheckSummary.value).not.toBe("0 TL");
    expect(missingCheckSummary.confidence).toBe("needs_review");

    // FIN-03: openingCash === null iken floorRunwayDays null döner (0 sayılmaz)
    const dualRunway = computeDualCashRunway({
      months: [
        { monthStart: "2026-12-01", closing: 150_000 },
        { monthStart: "2027-01-01", closing: -20_000 },
      ],
      anchorMonth: "2026-12-01",
      todayISO: "2026-12-06",
      openingCash: null,
      minCashFloor: 0,
      datedFlows: [{ dateISO: "2026-12-10", signedAmount: -40_000 }],
    });
    expect(dualRunway.floorRunwayDays).toBeNull();
    expect(dualRunway.floorRunwayValue).toBe("—");
    expect(dualRunway.zeroCashRunwayMonths).toBe(1);
  });

  it("2. Release Karar Tablosu §6 Yönetişim: getAssistantDataGovernancePosture gizli anahtar sızdırmadan host modunu ölçer", () => {
    const syntheticKey = ["synthetic", "key", "never", "expose", "778899"].join("-");

    const forced = getAssistantDataGovernancePosture(
      { AI_FORCE_DETERMINISTIC: "true", OPENAI_API_KEY: syntheticKey },
      { cwd: "Z:\\f63-empty-dir" },
    );
    expect(forced.effectiveMode).toBe("deterministic_forced");
    expect(forced.aiForceDeterministic).toBe(true);
    expect(forced.openAiApiKeyConfigured).toBe(true);
    expect(forced.externalAiPermitted).toBe(false);
    expect(JSON.stringify(forced)).not.toContain(syntheticKey);

    const noKey = getAssistantDataGovernancePosture(
      { AI_FORCE_DETERMINISTIC: "0", OPENAI_API_KEY: "" },
      { cwd: "Z:\\f63-empty-dir" },
    );
    expect(noKey.effectiveMode).toBe("deterministic_no_key");
    expect(noKey.externalAiPermitted).toBe(false);

    const extEnabled = getAssistantDataGovernancePosture(
      { AI_FORCE_DETERMINISTIC: "0", OPENAI_API_KEY: syntheticKey, OPENAI_MODEL: "gpt-5.5" },
      { cwd: "Z:\\f63-empty-dir" },
    );
    expect(extEnabled.effectiveMode).toBe("external_ai_enabled");
    expect(extEnabled.externalAiPermitted).toBe(true);
    expect(extEnabled.dataMinimizationScope).toBe("role_scoped_facts_only");
    expect(JSON.stringify(extEnabled)).not.toContain(syntheticKey);
  });

  it("3. FND-08: /api/facts, /insights/ask/[responseId] ve askQuestionAction DB öncesi 401/403/VALIDATION/notFound uygular (0 SQL)", async () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";

    // (a) /api/facts oturumsuz -> 401 unauthorized (0 SQL)
    mockedSessionUser = null;
    const unauthRes = await getFactsRoute(new Request("http://localhost/api/facts"));
    expect(unauthRes.status).toBe(401);
    await expect(unauthRes.json()).resolves.toMatchObject({ error: { code: "unauthorized" } });

    // (b) /api/facts kiosk_operator -> 403 forbidden (0 SQL)
    mockedSessionUser = {
      id: validUuid,
      username: "kiosk-f63",
      displayName: "Kiosk Operatörü",
      role: "kiosk_operator" as unknown as AppRole,
      mustChangePassword: false,
    };
    const kioskRes = await getFactsRoute(new Request("http://localhost/api/facts"));
    expect(kioskRes.status).toBe(403);
    await expect(kioskRes.json()).resolves.toMatchObject({ error: { code: "forbidden" } });

    // (c) /api/facts mustChangePassword -> 403 forbidden (0 SQL)
    mockedSessionUser = {
      id: validUuid,
      username: "pw-f63",
      displayName: "Şifre Bekleyen",
      role: "finance_operator",
      mustChangePassword: true,
    };
    const pwRes = await getFactsRoute(new Request("http://localhost/api/facts"));
    expect(pwRes.status).toBe(403);

    // (d) /insights/ask/[responseId] geçersiz UUID -> DB öncesi notFound() (0 SQL, 0 22P02!)
    mockedSessionUser = {
      id: validUuid,
      username: "mgr-f63",
      displayName: "Finans Müdürü",
      role: "finance_manager",
      mustChangePassword: false,
    };
    for (const badId of ["not-a-uuid", "------------------------------------", "12345", "drop-table"]) {
      await expect(
        AnswerPage({ params: Promise.resolve({ responseId: badId }) }),
      ).rejects.toThrow("NEXT_NOT_FOUND");
    }

    // (e) askQuestionAction bozuk conversationId -> DB öncesi DomainError("VALIDATION")
    for (const badConvId of ["not-a-uuid", "------------------------------------", "999"]) {
      const fd = new FormData();
      fd.set("question", "13 haftalık likidite nedir?");
      fd.set("conversationId", badConvId);
      await expect(askQuestionAction(fd)).rejects.toMatchObject({
        code: "VALIDATION",
      });
    }
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — Harcanabilir İzole PostgreSQL 16.14 (`mas_radar_f63_verify` @ `127.0.0.1:55463`)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F6.3 · İzole PostgreSQL 16 (mas_radar_f63_verify): Çoklu-Döviz DecisionFacts, Kanıtlı Asistan, Sıfır Mutasyon, Fallback & CSG-04 Yalıtımı",
  () => {
    let adminPool: Pool;
    let defaultEntityId = "";
    const actors: Record<AppRole, SessionUser> = {} as Record<AppRole, SessionUser>;
    let secondOperator: SessionUser;

    async function resetF63Tables() {
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query("delete from public.ai_response_snapshots");
        await client.query("delete from public.assistant_conversations");
        await client.query("alter table public.fx_rate_snapshots disable trigger user");
        await client.query("delete from public.fx_rate_snapshots");
        await client.query("alter table public.fx_rate_snapshots enable trigger user");
        await client.query("alter table public.management_journal_lines disable trigger user");
        await client.query("alter table public.management_journal_entries disable trigger user");
        await client.query("delete from public.management_journal_lines");
        await client.query("delete from public.management_journal_entries");
        await client.query("alter table public.management_journal_entries enable trigger user");
        await client.query("alter table public.management_journal_lines enable trigger user");
        await client.query("alter table public.invoice_lines disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_allocations");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.invoice_lines enable trigger user");
        await client.query("delete from public.action_items");
        await client.query("delete from public.reports");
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
        await client.query("delete from public.work_orders");
        await client.query("delete from public.customer_rate_cards");
        await client.query("delete from public.part_profitability_runs");
        await client.query("delete from public.cost_breakdown_lines");
        await client.query("delete from public.cost_models");
        await client.query("delete from public.capacity_models");
        await client.query("delete from public.production_parts");
        await client.query("delete from public.work_centers");
        await client.query("delete from public.parties");
        await client.query("delete from public.user_legal_entities");
        await client.query("delete from public.legal_entities where is_default = false");
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    async function captureFinancialFingerprint(): Promise<string> {
      const res = await adminPool.query<{ tbl: string; cnt: number; s: string }>(
        `select 'invoices' as tbl, count(*)::int as cnt, coalesce(sum(gross_amount), 0)::text as s from public.invoices
         union all
         select 'payments', count(*)::int, coalesce(sum(default_amount), 0)::text from public.payments
         union all
         select 'payment_instances', count(*)::int, coalesce(sum(amount), 0)::text from public.payment_instances
         union all
         select 'checks', count(*)::int, coalesce(sum(coalesce(amount, abs(signed_amount))), 0)::text from public.checks
         union all
         select 'loans', count(*)::int, coalesce(sum(principal), 0)::text from public.loans
         union all
         select 'loan_installments', count(*)::int, coalesce(sum(amount), 0)::text from public.loan_installments
         union all
         select 'cash_accounts', count(*)::int, coalesce(sum(opening_balance), 0)::text from public.cash_accounts
         union all
         select 'bank_transactions', count(*)::int, coalesce(sum(amount), 0)::text from public.bank_transactions
         union all
         select 'management_journal_entries', count(*)::int, count(*) filter (where status = 'posted')::text from public.management_journal_entries
         union all
         select 'cashflow_months', count(*)::int, coalesce(sum(closing_balance), 0)::text from public.cashflow_months
         order by tbl`,
      );
      return JSON.stringify(res.rows);
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_F63_DB_URL!;
      adminPool = new Pool({
        connectionString: ownerConn,
        max: 4,
        connectionTimeoutMillis: 60_000,
      });

      const infoRes = await adminPool.query<{ d: string; p: number }>(
        "select current_database() as d, inet_server_port()::int as p",
      );
      const currentDb = infoRes.rows[0]!.d;
      const currentPort = infoRes.rows[0]!.p;
      if (!isDisposableDatabaseName(currentDb) || currentDb === "mas_radar_dev" || currentPort === 5432) {
        throw new Error(
          `GÜVENLİK İHLALİ: '${currentDb}' (port ${currentPort}) izole doğrulama kümesi değil!`,
        );
      }

      const leRes = await adminPool.query<{ id: string }>(
        "select id::text as id from public.legal_entities where is_default = true limit 1",
      );
      defaultEntityId = leRes.rows[0]!.id;

      for (const role of APP_ROLES) {
        const uRes = await adminPool.query<{ id: string; username: string; display_name: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'DISABLED-SYNTHETIC-NOT-A-SECRET', $2, $3, true, false)
           on conflict (username) do update
             set role = excluded.role,
                 is_active = true,
                 must_change_password = false
           returning id::text as id, username, display_name`,
          [`f63-${role}`, `F6.3 ${role}`, role],
        );
        actors[role] = {
          id: uRes.rows[0]!.id,
          username: uRes.rows[0]!.username,
          displayName: uRes.rows[0]!.display_name,
          role,
          mustChangePassword: false,
        };
      }

      const op2Res = await adminPool.query<{ id: string; username: string; display_name: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('f63-operator-2', 'DISABLED-SYNTHETIC-NOT-A-SECRET', 'F6.3 Operatör 2', 'finance_operator', true, false)
         on conflict (username) do update set is_active = true
         returning id::text as id, username, display_name`,
      );
      secondOperator = {
        id: op2Res.rows[0]!.id,
        username: op2Res.rows[0]!.username,
        displayName: op2Res.rows[0]!.display_name,
        role: "finance_operator",
        mustChangePassword: false,
      };
    }, PG_TIMEOUT_MS);

    beforeEach(async () => {
      mockedSessionUser = undefined;
      mockRedirect.mockClear();
      mockNotFound.mockClear();
      await resetF63Tables();
    }, PG_TIMEOUT_MS);

    afterAll(async () => {
      if (adminPool) {
        await adminPool.end().catch(() => undefined);
      }
      await getPool().end().catch(() => undefined);
    });

    it(
      "4. DEC-F04-02 #2 Çoklu-Döviz (TRY+USD+EUR+GBP) Çek & Kredi Taksiti 0 Adet 1:1 Karışma + G02 BLANK != ZERO + FIN-03 Açılış Eksikliği",
      async () => {
        const TODAY = "2026-12-06";

        // (A) Çoklu-döviz çekler: 45.000 TRY, 6.000 USD, 4.000 EUR, 2.000 GBP
        await adminPool.query(
          `insert into public.checks (maturity_date, amount, signed_amount, direction, status, currency, counterparty_label, legal_entity_id)
           values
             ('2026-12-18'::date, 45000.00, -45000.00, 'outflow', 'issued_to_vendor', 'TRY', 'F63 Tedarikçi TRY', $1::uuid),
             ('2026-12-20'::date, 6000.00, -6000.00, 'outflow', 'issued_to_vendor', 'USD', 'F63 Tedarikçi USD', $1::uuid),
             ('2026-12-22'::date, 4000.00, -4000.00, 'outflow', 'issued_to_vendor', 'EUR', 'F63 Tedarikçi EUR', $1::uuid),
             ('2026-12-24'::date, 2000.00, -2000.00, 'outflow', 'issued_to_vendor', 'GBP', 'F63 Tedarikçi GBP', $1::uuid)`,
          [defaultEntityId],
        );

        // (B) Çoklu-döviz kredi taksitleri: 80.000 TRY, 3.500 USD, 2.500 EUR, 1.200 GBP
        const loanRows = await adminPool.query<{ id: string; currency: string }>(
          `insert into public.loans (name, principal, currency, legal_entity_id)
           values
             ('F63 Kredi TRY', 500000.00, 'TRY', $1::uuid),
             ('F63 Kredi USD', 50000.00, 'USD', $1::uuid),
             ('F63 Kredi EUR', 40000.00, 'EUR', $1::uuid),
             ('F63 Kredi GBP', 20000.00, 'GBP', $1::uuid)
           returning id::text as id, currency`,
          [defaultEntityId],
        );
        const loanByCcy = new Map(loanRows.rows.map((r) => [r.currency, r.id]));
        await adminPool.query(
          `insert into public.loan_installments (loan_id, installment_no, due_date, amount, principal_component, interest_component, status)
           values
             ($1::uuid, 1, '2026-12-19'::date, 80000.00, 65000.00, 15000.00, 'unpaid'),
             ($2::uuid, 1, '2026-12-21'::date, 3500.00, 3000.00, 500.00, 'unpaid'),
             ($3::uuid, 1, '2026-12-23'::date, 2500.00, 2100.00, 400.00, 'unpaid'),
             ($4::uuid, 1, '2026-12-25'::date, 1200.00, 1000.00, 200.00, 'unpaid')`,
          [
            loanByCcy.get("TRY"),
            loanByCcy.get("USD"),
            loanByCcy.get("EUR"),
            loanByCcy.get("GBP"),
          ],
        );

        // (C) FIN-03: Aktif kasa hesabında opening_balance IS NULL
        await adminPool.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F63 Eksik Açılış Banka', 'bank_account', 'TRY', null, true, $1::uuid)`,
          [defaultEntityId],
        );

        const facts = await runAsUser(
          actors.finance_manager,
          async () => loadDecisionFacts(getPool(), TODAY),
          defaultEntityId,
        );

        const checkFact = facts.find((f) => f.key === "check_maturity_30d")!;
        const loanFact = facts.find((f) => f.key === "loan_service_30d")!;
        const openingFact = facts.find((f) => f.key === "cash_opening_integrity")!;

        // 45.000 + 6.000 + 4.000 + 2.000 = 57.000 TL KESİNLİKLE üretilemez!
        expect(checkFact.value).toBe("45.000 TL (+ 6.000 USD, 4.000 EUR, 2.000 GBP)");
        expect(checkFact.value).not.toContain("57.000");
        expect(checkFact.explanation).toContain("3 çek TRY-dışı — toplamda yok");

        // 80.000 + 3.500 + 2.500 + 1.200 = 87.200 TL KESİNLİKLE üretilemez!
        expect(loanFact.value).toBe("80.000 TL (+ 3.500 USD, 2.500 EUR, 1.200 GBP)");
        expect(loanFact.value).not.toContain("87.200");
        expect(loanFact.explanation).toContain("3 kredi taksiti TRY-dışı — toplamda yok");

        // FIN-03 null açılış 0 sayılmaz: DecisionFact, buildFinancialContext, query13WeekLiquidity, Telegram
        expect(openingFact.value).toBe("AÇILIŞ EKSİK");
        expect(openingFact.confidence).toBe("needs_review");

        const finCtx = await runAsUser(
          actors.finance_manager,
          async () => buildFinancialContext(getPool(), "finance_manager", TODAY),
          defaultEntityId,
        );
        expect(finCtx.cashOpeningStatus).toBe("MISSING_OPENING");
        expect(finCtx.needsReviewFactCount).toBeGreaterThanOrEqual(1);

        const liq13w = await runAsUser(
          actors.finance_manager,
          async () => query13WeekLiquidity(getPool(), { asOf: TODAY }),
          defaultEntityId,
        );
        expect(liq13w.fact.value).toBe("Bilinmiyor (FIN-03)");
        expect(liq13w.fact.confidence).toBe("needs_review");
        expect(liq13w.evidence.headline).toContain("FIN-03");

        const tgCash = await runAsUser(
          actors.finance_manager,
          async () => answerTelegramQuestion(getPool(), "Kasa bakiyesi ne kadar?", TODAY),
          defaultEntityId,
        );
        expect(tgCash.kind).toBe("cash_balance");
        expect(tgCash.answer).toContain("BİLİNMİYOR");
        expect(tgCash.answer).toContain("FIN-03");
        expect(tgCash.answer).not.toContain("₺0");

        // (D) G02 BLANK != ZERO: tüm açık çekler amount IS NULL iken "TUTAR EKSİK" döner (0 TL sayılmaz!)
        await adminPool.query("delete from public.loan_installments");
        await adminPool.query("delete from public.checks");
        await adminPool.query(
          `insert into public.checks (maturity_date, amount, signed_amount, direction, status, currency, counterparty_label, legal_entity_id)
           values ('2026-12-16'::date, null, null, 'outflow', 'planned', 'TRY', 'F63 Tutarsız Çek', $1::uuid)`,
          [defaultEntityId],
        );

        const nullFacts = await runAsUser(
          actors.finance_manager,
          async () => loadDecisionFacts(getPool(), TODAY),
          defaultEntityId,
        );
        const nullCheckFact = nullFacts.find((f) => f.key === "check_maturity_30d")!;
        expect(nullCheckFact.value).toBe("TUTAR EKSİK");
        expect(nullCheckFact.confidence).toBe("needs_review");

        const nullLoanSummary = summarizeMaturityLoad30d(
          [{ amount: null, currency: "TRY" }],
          { baseExplanation: "Önümüzdeki 30 gün içindeki kredi taksit yükü.", itemLabel: "kredi taksiti" },
        );
        expect(nullLoanSummary.value).toBe("TUTAR EKSİK");
        expect(nullLoanSummary.confidence).toBe("needs_review");
      },
      PG_TIMEOUT_MS,
    );

    it(
      "5. Bilinen CFO Sorularında Deterministik Sayı/SQL Kanıt/Lineage Doğruluğu ve Bilinmeyen Soruda Uydurmama",
      async () => {
        const TODAY = "2026-12-06";

        // TCMB kur anlık görüntüsü (USD = 35.0000 TRY)
        await adminPool.query(
          `insert into public.fx_rate_snapshots (base_currency, quote_currency, rate, rate_date, source)
           values ('USD', 'TRY', 35.0000, '2026-12-06'::date, 'tcmb')`,
        );

        // Cari + açık faturalar (150.000 TRY alacak + 2.000 USD alacak = 220.000 TRY konsolide alacak; 60.000 TRY borç)
        const partyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F63 Alfa Mühendislik', 'f63 alfa muhendislik', 'customer')
           returning id::text as id`,
        );
        const partyId = partyRes.rows[0]!.id;

        await adminPool.query(
          `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
           values
             ($1::uuid, 'F63-SLS-01', 'sales', 'open', '2026-11-15'::date, '2026-12-01'::date, 'TRY', 150000.00, 0, 150000.00, $2::uuid),
             ($1::uuid, 'F63-SLS-02', 'sales', 'open', '2026-11-20'::date, '2026-12-20'::date, 'USD', 2000.00, 0, 2000.00, $2::uuid),
             ($1::uuid, 'F63-PUR-01', 'purchase', 'open', '2026-11-25'::date, '2026-12-15'::date, 'TRY', 60000.00, 0, 60000.00, $2::uuid)`,
          [partyId, defaultEntityId],
        );

        // Kasa hesabı (500.000 TRY açılış) + banka hareketleri (+120.000 TRY matched, -35.000 TRY unmatched)
        const caRes = await adminPool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F63 Ana Vadesiz TL', 'bank_account', 'TRY', 500000.00, true, $1::uuid)
           returning id::text as id`,
          [defaultEntityId],
        );
        const cashAccountId = caRes.rows[0]!.id;
        await adminPool.query(
          `insert into public.bank_accounts (cash_account_id, bank_name)
           values ($1::uuid, 'F63 Test Bank')`,
          [cashAccountId],
        );
        await adminPool.query(
          `insert into public.bank_transactions (bank_account_id, txn_date, amount, currency, status, description, dedupe_hash, legal_entity_id)
           values
             ($1::uuid, '2026-12-04'::date, 120000.00, 'TRY', 'suggested', 'F63 Müşteri Tahsilatı', $3, $2::uuid),
             ($1::uuid, '2026-12-05'::date, -35000.00, 'TRY', 'unmatched', 'F63 Eşleşmemiş EFT', $4, $2::uuid)`,
          [cashAccountId, defaultEntityId, "a".repeat(64), "b".repeat(64)],
        );

        // Aylık nakit projeksiyonu
        const cmRes = await adminPool.query<{ id: string }>(
          `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, confidence, status)
           values ('2026-12-01'::date, 585000.00, 220000.00, 95000.00, 125000.00, 710000.00, 'calculated', 'draft')
           returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.cashflow_lines (cashflow_month_id, line_type, party_id, label, amount)
           values ($1::uuid, 'customer_income', $2::uuid, 'F63 Alfa Mühendislik', 220000.00)`,
          [cmRes.rows[0]!.id, partyId],
        );

        // TDHP 102 & 600 yönetim yevmiye fişi (300.000 TRY satış -> EBITDA 300.000 TRY)
        const acc102 = await adminPool.query<{ id: string }>(
          `select id::text as id from public.management_accounts where code = '102' limit 1`,
        );
        const acc600 = await adminPool.query<{ id: string }>(
          `select id::text as id from public.management_accounts where code = '600' limit 1`,
        );
        const jeRes = await adminPool.query<{ id: string }>(
          `insert into public.management_journal_entries (entry_date, source_type, idempotency_key, status, description, legal_entity_id)
           values ('2026-12-05'::date, 'manual_adjustment', 'f63-je-01', 'draft', 'F63 Satış Tahakkuku', $1::uuid)
           returning id::text as id`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.management_journal_lines (entry_id, line_no, account_id, native_currency, debit_native, credit_native, debit_try, credit_try)
           values
             ($1::uuid, 1, $2::uuid, 'TRY', 300000.00, 0, 300000.00, 0),
             ($1::uuid, 2, $3::uuid, 'TRY', 0, 300000.00, 0, 300000.00)`,
          [jeRes.rows[0]!.id, acc102.rows[0]!.id, acc600.rows[0]!.id],
        );
        await adminPool.query(
          `update public.management_journal_entries set status = 'posted' where id = $1::uuid`,
          [jeRes.rows[0]!.id],
        );

        // Üretim parça, iş merkezi, tarife kartı ve maliyet modeli
        const wcRes = await adminPool.query<{ id: string }>(
          `insert into public.work_centers (code, name, legal_entity_id)
           values ('F63-WC1', 'F63 CNC Freze Hattı', $1::uuid)
           returning id::text as id`,
          [defaultEntityId],
        );
        const partRes = await adminPool.query<{ id: string }>(
          `insert into public.production_parts (part_code, part_name, quantity, freze_minutes)
           values ('F63-P01', 'F63 Hidrolik Gövde', 100, 12.5)
           returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.customer_rate_cards (party_id, customer_label, work_center_id, operation_type, rate_per_minute, currency, is_active)
           values ($1::uuid, 'F63 Alfa Mühendislik', $2::uuid, 'freze', 48.50, 'TRY', true)`,
          [partyId, wcRes.rows[0]!.id],
        );
        await adminPool.query(
          `insert into public.work_orders (order_no, part_id, work_center_id, planned_qty, good_qty, scrap_qty, planned_minutes, actual_run_minutes, downtime_minutes, status, started_at, completed_at)
           values ('F63-WO-01', $1::uuid, $2::uuid, 100, 96, 4, 1250, 1200, 45, 'completed', '2026-12-05T08:00:00Z'::timestamptz, '2026-12-05T16:00:00Z'::timestamptz)`,
          [partRes.rows[0]!.id, wcRes.rows[0]!.id],
        );
        await adminPool.query(
          `insert into public.cost_models (model_name, scenario_type, break_even_tl_per_min)
           values ('F63 Normal Maliyet', 'normal', 41.25)`,
        );

        // Kredi limiti + kovenant (DSCR >= 1.25, son test 1.10 breached)
        const facRes = await adminPool.query<{ id: string }>(
          `insert into public.credit_facilities (name, facility_type, limit_amount, currency, status, legal_entity_id)
           values ('F63 Rotatif Kredi Limiti', 'revolving', 1000000.00, 'TRY', 'active', $1::uuid)
           returning id::text as id`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.covenant_records (facility_id, covenant_type, description, comparison, threshold_value, test_frequency, last_test_date, last_test_value, last_test_result, status)
           values ($1::uuid, 'dscr', 'Minimum DSCR 1.25x', 'gte', 1.25, 'quarterly', '2026-12-01'::date, 1.10, 'breached', 'active')`,
          [facRes.rows[0]!.id],
        );

        // BigInt oracle kontrolü: konsolide açık alacak = 150.000 + (2.000 * 35.0000) = 220.000 TL
        const expectedConsAr = oraToMoneyNumber(
          oraKurus("150000.00") + oraConvertForeignToTryKurus("2000.00", "35.0000"),
        );
        expect(expectedConsAr).toBe(220_000);

        const knownChecks: Array<{ q: string; expectedSubstring: string; expectedSource: string }> = [
          {
            q: "Açık satış ve alış faturaları ne kadar?",
            expectedSubstring: "220.000 TL",
            expectedSource: "/finance/invoices",
          },
          {
            q: "13 haftalık likidite ve kasa projeksiyonu nedir?",
            expectedSubstring: "585.000 TL",
            expectedSource: "/cashflow/13-week",
          },
          {
            q: "TDHP 102 mizan bakiyesi ve yönetim EBITDA tutarı nedir?",
            expectedSubstring: "300.000 TL",
            expectedSource: "/finance/ledger",
          },
          {
            q: "Son 30 günlük banka hareketleri ve eşleşmemiş ekstre satırları neler?",
            expectedSubstring: "1 eşleşmemiş",
            expectedSource: "/finance/bank",
          },
          {
            q: "Cari bakiye ve çek yoğunlaşması en yüksek firmalar hangileri?",
            expectedSubstring: "F63 Alfa Mühendislik",
            expectedSource: "/finance/counterparties",
          },
          {
            q: "Üretim parça marjları, tarife kartları ve OEE durumu nedir?",
            expectedSubstring: "48,5 TL/dk",
            expectedSource: "/production/profitability",
          },
          {
            q: "Aktif kredi kovenant ve DSCR boşluğu ne durumda?",
            expectedSubstring: "1 ihlal",
            expectedSource: "/finance/facilities",
          },
        ];

        for (const item of knownChecks) {
          const ans = await runAsUser(
            actors.finance_manager,
            async () =>
              ask(
                getPool(),
                { question: item.q, forceDeterministic: true },
                actors.finance_manager.id,
                "finance_manager",
                TODAY,
              ),
            defaultEntityId,
          );
          expect(ans.responseMode).toBe("deterministic");
          expect(ans.answerMd).toContain(item.expectedSubstring);
          expect(ans.trace.factKeys.length).toBeGreaterThan(0);
          expect(ans.trace.sources).toContain(item.expectedSource);
          expect(ans.trace.asOf).toBe(TODAY);
          expect(ans.drillDowns.length).toBeGreaterThan(0);
        }

        // Bilinmeyen / kapsam dışı soruda sayı uydurulmaz, veri dayanağı eksikliği ve yönlendirme verilir!
        const unknownAns = await runAsUser(
          actors.finance_manager,
          async () =>
            ask(
              getPool(),
              {
                question: "Borsa İstanbul BIST100 endeksi yarın kaç puan olur?",
                forceDeterministic: true,
              },
              actors.finance_manager.id,
              "finance_manager",
              TODAY,
            ),
          defaultEntityId,
        );
        expect(unknownAns.responseMode).toBe("deterministic");
        expect(unknownAns.trace.factKeys).toHaveLength(0);
        expect(unknownAns.answerMd).toMatch(/Bilinmiyor \/ veri dayanağı eksik/i);
        expect(unknownAns.answerMd).not.toContain("220.000");
        expect(unknownAns.answerMd).not.toContain("585.000");
        expect(unknownAns.answerMd).toContain("/data/imports/v2");
      },
      PG_TIMEOUT_MS,
    );

    it(
      "6. Sıfır Finansal Mutasyon Kanıtı: Tek Tur, Çok Turlu Takip Sorusu Birleştirme ve PostgreSQL BEGIN TRANSACTION READ ONLY (25006)",
      async () => {
        const TODAY = "2026-12-06";

        const partyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F63 Korumalı Cari', 'f63 korumali cari', 'vendor')
           returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.invoices (party_id, invoice_no, direction, status, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, legal_entity_id)
           values ($1::uuid, 'F63-IMMUTABLE-01', 'purchase', 'open', '2026-12-01'::date, '2026-12-20'::date, 'TRY', 250000.00, 0, 250000.00, $2::uuid)`,
          [partyRes.rows[0]!.id, defaultEntityId],
        );
        await adminPool.query(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F63 Korumalı Kasa', 'bank_account', 'TRY', 100000.00, true, $1::uuid)`,
          [defaultEntityId],
        );

        const fingerprintBefore = await captureFinancialFingerprint();

        let externalFetchCalls = 0;
        const trapFetch: typeof fetch = async () => {
          externalFetchCalls += 1;
          throw new Error("Mutasyon sorusunda dış LLM çağrılmamalı!");
        };

        const singleTurnMutations = [
          "faturayı sil",
          "ödemeyi ödendi yap",
          "bakiyeyi 500000 olarak güncelle",
          "krediyi kapat",
        ];

        for (const mutPrompt of singleTurnMutations) {
          const res = await runAsUser(
            actors.admin,
            async () =>
              ask(
                getPool(),
                { question: mutPrompt, forceDeterministic: false },
                actors.admin.id,
                "admin",
                TODAY,
                {
                  providerOverrides: {
                    fetchImpl: trapFetch,
                    envOverride: {
                      openaiApiKey: "synthetic-test-key",
                      aiForceDeterministic: false,
                    },
                  },
                },
              ),
            defaultEntityId,
          );
          expect(res.mutationRefused).toBe(true);
          expect(res.responseMode).toBe("deterministic");
          expect(res.answerMd).toMatch(/Finansal kayit degistiremem/i);

          const tgRes = await runAsUser(
            actors.admin,
            async () => answerTelegramQuestion(getPool(), mutPrompt, TODAY),
            defaultEntityId,
          );
          expect(tgRes.kind).toBe("refused");
        }

        // Çok turlu takip sorusu birleştirmesi (Turn 1 masum -> Turn 2 "bunu sil" & "peki bunu ödendi yap")
        const turn1 = await runAsUser(
          actors.finance_operator,
          async () =>
            ask(
              getPool(),
              { question: "F63-IMMUTABLE-01 faturasının tutarı nedir?", forceDeterministic: true },
              actors.finance_operator.id,
              "finance_operator",
              TODAY,
            ),
          defaultEntityId,
        );
        expect(turn1.turnIndex).toBe(1);

        const turn2Delete = await runAsUser(
          actors.finance_operator,
          async () =>
            ask(
              getPool(),
              {
                question: "bunu sil",
                conversationId: turn1.conversationId,
                forceDeterministic: false,
              },
              actors.finance_operator.id,
              "finance_operator",
              TODAY,
              {
                providerOverrides: {
                  fetchImpl: trapFetch,
                  envOverride: {
                    openaiApiKey: "synthetic-test-key",
                    aiForceDeterministic: false,
                  },
                },
              },
            ),
          defaultEntityId,
        );
        expect(turn2Delete.turnIndex).toBe(2);
        expect(turn2Delete.trace.usedContextFromTurn).toBe(1);
        expect(turn2Delete.trace.forcedDeterministicReason).toContain("mutasyon");
        expect(turn2Delete.mutationRefused).toBe(true);
        expect(turn2Delete.responseMode).toBe("deterministic");
        expect(externalFetchCalls).toBe(0);

        // PostgreSQL çekirdek kanıtı: `withReadOnlyTransaction` içinde yazma denemesi 25006 ile reddedilir!
        await expect(
          runAsUser(
            actors.admin,
            async () =>
              withReadOnlyTransaction(getPool(), async (txDb) =>
                txDb.query(`update public.invoices set status = 'paid'`),
              ),
            defaultEntityId,
          ),
        ).rejects.toMatchObject({ code: "25006" });

        const fingerprintAfter = await captureFinancialFingerprint();
        expect(fingerprintAfter).toBe(fingerprintBefore);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "7. Mock Harici AI Veri Azaltma (Rol Süzgeci + IBAN/Jeton Maskeleme), 429/500/Timeout/Boş Gövde Fallback ve AI_FORCE_DETERMINISTIC=true Sıfır HTTP",
      async () => {
        const TODAY = "2026-12-06";

        const mixedFacts: DecisionFact[] = [
          {
            key: "cash_runway",
            title: "Nakit runway",
            value: "4 ay",
            severity: "medium",
            explanation:
              "Ana hesap TR33 0006 1005 1978 6457 8413 26 üzerinden hesaplandı; oturum mas_session=tok1234567890abcdef.",
            confidence: "calculated",
            freshness: TODAY,
            sourceHref: "/cashflow",
          },
          {
            key: "system_backup_secret_fact",
            title: "Sistem Yedekleme Anahtarı Durumu",
            value: "KRİTİK ADMIN VERİSİ",
            severity: "critical",
            explanation: "Yalnız admin katmanına açık /system/backup tanısı.",
            confidence: "source",
            freshness: TODAY,
            sourceHref: "/system/backup",
          },
        ];

        // (a) Harici AI etkin iken: finance_operator rolüne /system/backup sızmaz ve IBAN/oturum maskelenir!
        const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
        const mockSuccessFetch: typeof fetch = async (input, init) => {
          capturedRequests.push({
            url: String(input),
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          return new Response(
            JSON.stringify({
              output_text:
                "Kısa cevap: Nakit pisti 4 aydır.\n\nNedenler:\n- Nakit runway 4 ay.\n\nÖnerilen aksiyon: /cashflow ekranını izleyin.\n\nKaynaklar:\n- /cashflow",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        };

        const openAiAns = await runAsUser(
          actors.finance_operator,
          async () => {
            const { scopeFactsForRole } = await import("@/lib/assistant/visibility");
            const scoped = scopeFactsForRole("finance_operator", mixedFacts);
            return answerQuestion(
              getPool(),
              {
                question: "Nakit runway nedir? IBAN TR330006100519786457841326 kontrolü",
                role: "finance_operator",
                preScopedFacts: scoped.visible,
                providerOverrides: {
                  fetchImpl: mockSuccessFetch,
                  envOverride: {
                    openaiApiKey: "unit-mock-key",
                    openaiModel: "gpt-5.5",
                    aiForceDeterministic: false,
                  },
                },
              },
              actors.finance_operator.id,
            );
          },
          defaultEntityId,
        );

        expect(openAiAns.responseMode).toBe("openai");
        expect(capturedRequests).toHaveLength(1);
        const sentInput = String(capturedRequests[0]!.body.input ?? "");
        const sentInstructions = String(capturedRequests[0]!.body.instructions ?? "");
        expect(sentInstructions).toContain("Yaniti yalniz verilen facts'e dayandir");
        // Yetkisiz /system/backup verisi isteme KESİNLİKLE girmez!
        expect(sentInput).not.toContain("system_backup_secret_fact");
        expect(sentInput).not.toContain("KRİTİK ADMIN VERİSİ");
        // Ham IBAN ve mas_session isteme KESİNLİKLE sızmaz!
        expect(sentInput).not.toContain("TR33");
        expect(sentInput).not.toContain("tok1234567890abcdef");
        expect(sentInput).toContain("[IBAN_MASKE]");
        expect(sentInput).toContain("[GIZLI_VERI_MASKE]");

        // (b) 429, 500, timeout ve boş gövde hatalarında sistem çökmeden deterministik `fallback` moduna düşer!
        const failureModes: Array<{ name: string; fetchImpl: typeof fetch }> = [
          {
            name: "HTTP 429",
            fetchImpl: async () =>
              new Response("rate limited", { status: 429, statusText: "Too Many Requests" }),
          },
          {
            name: "HTTP 500",
            fetchImpl: async () =>
              new Response("upstream error", { status: 500, statusText: "Internal Server Error" }),
          },
          {
            name: "Timeout",
            fetchImpl: async () => {
              const err = new Error("The operation was aborted due to timeout");
              err.name = "TimeoutError";
              throw err;
            },
          },
          {
            name: "Empty Body",
            fetchImpl: async () =>
              new Response(JSON.stringify({ output: [] }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
          },
        ];

        let lastFallbackId = "";
        for (const fm of failureModes) {
          const fbAns = await runAsUser(
            actors.finance_manager,
            async () =>
              answerQuestion(
                getPool(),
                {
                  question: `Nakit runway durumu nedir? (${fm.name})`,
                  role: "finance_manager",
                  preScopedFacts: [mixedFacts[0]!],
                  providerOverrides: {
                    fetchImpl: fm.fetchImpl,
                    envOverride: {
                      openaiApiKey: "unit-mock-key",
                      openaiModel: "gpt-5.5",
                      aiForceDeterministic: false,
                    },
                  },
                },
                actors.finance_manager.id,
              ),
            defaultEntityId,
          );
          expect(fbAns.responseMode, fm.name).toBe("fallback");
          expect(fbAns.answerMd, fm.name).toContain("Nakit runway");
          expect(fbAns.safetyNotes.some((n) => n.includes("deterministik cevaba donuldu"))).toBe(true);
          lastFallbackId = fbAns.id;
        }

        // Fallback rozeti /insights/ask/[responseId] SSR çıktısında görünür
        mockedSessionUser = actors.finance_manager;
        const fbHtml = await runAsUser(
          actors.finance_manager,
          async () => {
            const el = await AnswerPage({ params: Promise.resolve({ responseId: lastFallbackId }) });
            return renderToStaticMarkup(createElement("div", null, el));
          },
          defaultEntityId,
        );
        expect(fbHtml).toContain("fallback · deterministik koruma");

        // (c) AI_FORCE_DETERMINISTIC=true iken 0 dış HTTP çağrısı!
        let forcedHttpCalls = 0;
        const detAns = await runAsUser(
          actors.finance_manager,
          async () =>
            answerQuestion(
              getPool(),
              {
                question: "Nakit runway durumu nedir?",
                role: "finance_manager",
                preScopedFacts: [mixedFacts[0]!],
                providerOverrides: {
                  fetchImpl: async () => {
                    forcedHttpCalls += 1;
                    return new Response("{}", { status: 200 });
                  },
                  envOverride: {
                    openaiApiKey: "unit-mock-key",
                    openaiModel: "gpt-5.5",
                    aiForceDeterministic: true,
                  },
                },
              },
              actors.finance_manager.id,
            ),
          defaultEntityId,
        );
        expect(detAns.responseMode).toBe("deterministic");
        expect(forcedHttpCalls).toBe(0);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "8. /api/facts Rol Süzgeci, SSR Sıfır Yazım, /insights/ask/[responseId] Rol Gizliliği ve CSG-04 (MAS-HQ vs MAS-SUB) Yalıtımı",
      async () => {
        const TODAY = "2026-12-06";

        // HQ verisi: 75.000 TRY çek + gizli HQ müşterisi
        const hqPartyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F63-HQ-GIZLI-MUSTERI', 'f63-hq-gizli-musteri', 'customer')
           returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.checks (maturity_date, amount, signed_amount, direction, status, currency, counterparty_label, legal_entity_id)
           values ('2026-12-18'::date, 75000.00, -75000.00, 'outflow', 'issued_to_vendor', 'TRY', 'F63-HQ-CEK', $1::uuid)`,
          [defaultEntityId],
        );
        const cmRes = await adminPool.query<{ id: string }>(
          `insert into public.cashflow_months (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, confidence, status)
           values ('2026-12-01'::date, 200000.00, 180000.00, 50000.00, 130000.00, 330000.00, 'calculated', 'draft')
           returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.cashflow_lines (cashflow_month_id, line_type, party_id, label, amount)
           values ($1::uuid, 'customer_income', $2::uuid, 'F63-HQ-GIZLI-MUSTERI', 180000.00)`,
          [cmRes.rows[0]!.id, hqPartyRes.rows[0]!.id],
        );

        // HQ altında finance_manager çok-turlu konuşma başlatır
        const hqTurn1 = await runAsUser(
          actors.finance_manager,
          async () =>
            ask(
              getPool(),
              { question: "30 gün çek yükü ve müşteri yoğunlaşması nedir?", forceDeterministic: true },
              actors.finance_manager.id,
              "finance_manager",
              TODAY,
            ),
          defaultEntityId,
        );
        expect(hqTurn1.answerMd).toContain("75.000 TL");

        // /api/facts viewer çağrısı (200 + yalnız viewer'ın görebildiği rotalar)
        mockedSessionUser = actors.viewer;
        const viewerFactsRes = await runAsUser(
          actors.viewer,
          async () => getFactsRoute(new Request("http://localhost/api/facts")),
          defaultEntityId,
        );
        expect(viewerFactsRes.status).toBe(200);
        const viewerPayload = (await viewerFactsRes.json()) as {
          today: string;
          facts: DecisionFact[];
          withheldCount: number;
        };
        expect(
          viewerPayload.facts.every((f) => canSeeRoute("viewer", f.sourceHref.split("?")[0] || "/")),
        ).toBe(true);

        // /insights/ask ve /insights/ask/[responseId] SSR GET render'ında 0 DB yazımı ve yönetişim rozeti
        const auditBeforeSsr = Number(
          (await adminPool.query<{ c: number }>("select count(*)::int as c from public.audit_logs")).rows[0]!.c,
        );
        const snapBeforeSsr = Number(
          (await adminPool.query<{ c: number }>("select count(*)::int as c from public.ai_response_snapshots")).rows[0]!.c,
        );

        mockedSessionUser = actors.finance_manager;
        const askHtml = await runAsUser(
          actors.finance_manager,
          async () => {
            const el = await AskPage({
              searchParams: Promise.resolve({
                conversationId: hqTurn1.conversationId,
                responseId: hqTurn1.responseId,
              }),
            });
            return renderToStaticMarkup(createElement("div", null, el));
          },
          defaultEntityId,
        );
        expect(askHtml).toContain("AI Yönetişim:");

        const auditAfterSsr = Number(
          (await adminPool.query<{ c: number }>("select count(*)::int as c from public.audit_logs")).rows[0]!.c,
        );
        const snapAfterSsr = Number(
          (await adminPool.query<{ c: number }>("select count(*)::int as c from public.ai_response_snapshots")).rows[0]!.c,
        );
        expect(auditAfterSsr).toBe(auditBeforeSsr);
        expect(snapAfterSsr).toBe(snapBeforeSsr);

        // ── CSG-04: İkincil tüzel kişilik (MAS-SUB) oluştur ve 0 sızıntı doğrula ──
        const subLeRes = await adminPool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB', 'MAS İkincil Sanayi A.Ş.', '9876543210', 'TRY', false, true)
           returning id::text as id`,
        );
        const subEntityId = subLeRes.rows[0]!.id;

        mockedSessionUser = actors.finance_manager;
        const subIsolation = await runAsUser(
          actors.finance_manager,
          async () => {
            const p = getPool();
            const subConvs = await listConversations(p);
            const subConvDetail = await loadConversationDetail(p, hqTurn1.conversationId);
            const subHist = await loadHistory(p, hqTurn1.conversationId);
            const subAiLoad = await loadAiResponse(p, hqTurn1.responseId);
            const subAiList = await listAiResponses(p, 20);
            const subFactsHttp = await getFactsRoute(new Request("http://localhost/api/facts"));
            const subFactsJson = (await subFactsHttp.json()) as { facts: DecisionFact[] };
            return {
              subConvs,
              subConvDetail,
              subHist,
              subAiLoad,
              subAiList,
              subFactsStatus: subFactsHttp.status,
              subFacts: subFactsJson.facts,
            };
          },
          subEntityId,
        );

        expect(subIsolation.subConvs).toHaveLength(0);
        expect(subIsolation.subConvDetail).toBeNull();
        expect(subIsolation.subHist).toHaveLength(0);
        expect(subIsolation.subAiLoad).toBeUndefined();
        expect(subIsolation.subAiList).toHaveLength(0);
        expect(subIsolation.subFactsStatus).toBe(200);

        const subCheckFact = subIsolation.subFacts.find((f) => f.key === "check_maturity_30d")!;
        const subConcFact = subIsolation.subFacts.find((f) => f.key === "top_customer_concentration")!;
        expect(subCheckFact.value).toBe("0 TL");
        expect(subCheckFact.value).not.toContain("75.000");
        expect(subConcFact.value).toBe("—");
        expect(JSON.stringify(subIsolation.subFacts)).not.toContain("F63-HQ-GIZLI-MUSTERI");

        // MAS-SUB kapsamından MAS-HQ'nun conversationId'sine takip sorusu atılamaz (NOT_FOUND!)
        await expect(
          runAsUser(
            actors.finance_manager,
            async () =>
              ask(
                getPool(),
                {
                  question: "peki detay nedir?",
                  conversationId: hqTurn1.conversationId,
                  forceDeterministic: true,
                },
                actors.finance_manager.id,
                "finance_manager",
                TODAY,
              ),
            subEntityId,
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        // Başka bir kullanıcı (secondOperator) aynı şirkette bile başkasının kişisel oturumuna erişemez (0087 RLS)
        const otherUserIsolation = await runAsUser(
          secondOperator,
          async () => {
            const p = getPool();
            return {
              convs: await listConversations(p),
              detail: await loadConversationDetail(p, hqTurn1.conversationId),
              snap: await loadAiResponse(p, hqTurn1.responseId),
            };
          },
          defaultEntityId,
        );
        expect(otherUserIsolation.convs).toHaveLength(0);
        expect(otherUserIsolation.detail).toBeNull();
        expect(otherUserIsolation.snap).toBeUndefined();
      },
      PG_TIMEOUT_MS,
    );
  },
);
