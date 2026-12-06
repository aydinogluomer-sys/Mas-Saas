/**
 * F6.4 · Hatırlatma ve Operatör Kanalları — Kapsamlı Doğrulama Süiti (`IMP-F64`).
 *
 * Kapsam:
 *  1. `G07 · Dönem ve Saat`: `Europe/Istanbul` gece yarısı sınırı (`2026-11-28T20:59:58Z` vs
 *     `2026-11-28T21:00:02Z`), `+3`, `0`, `-1`, `-7`/`-8`, `-30`/`-31` vade/gecikme kovaları.
 *  2. `DEC-F04-01` Çoklu-Döviz (`TRY`, `USD`, `EUR`, `GBP`) + `G02 BLANK != ZERO` (`amount IS NULL`)
 *     + IBAN / Bot Token maskeleme (`scrubSensitiveTelegramText`, `redactBotToken`, `maskNotificationTarget`).
 *  3. Kanal Yönetişimi & Yetkili Canary Kuralı (`getReminderChannelGovernancePosture`) +
 *     Test Kanalı Gönderim Makbuzu (`createTestReceiptTransport`, `probeReminderTestChannel`, `0` dış ağ çıkışı).
 *  4. Outbox Yaşam Döngüsü, `SENDING` Çiti, Retry (`429`/`503` -> `failed_retryable` -> `sent`),
 *     Timeout (`AbortError`/`TimeoutError` -> `delivery_uncertain`, `0` otomatik tekrar!),
 *     Kalıcı Hata (`400` -> `dead_letter`), Tekilleştirme (`0` duplicate) ve
 *     İnsan Çözüm Masası (`resolveOutboxDeliveryByHuman`: `mark_sent_confirmed`, `requeue_retry`,
 *     `cancel_skip` + `audit_logs` + ilişkili `reminder_deliveries` senkronizasyonu).
 *  5. Rol Yetkileri (`viewer`, `finance_approver`, `kiosk_operator` reddi), `/insights/reminders`
 *     SSR GET `0` DB yazımı ve `CSG-04` Tüzel Kişilik Yalıtımı (`MAS-HQ` vs `MAS-SUB`).
 *
 * Kutsal Kural: `127.0.0.1:5432 / mas_radar_dev` canlı veritabanına KESİNLİKLE bağlanmaz (`0` sorgu/yazım).
 * Canlı PG16 entegrasyon testleri yalnız harcanabilir izole `mas_radar_f64_verify` (`127.0.0.1:55464`)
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

import RemindersPage from "@/app/(dashboard)/insights/reminders/page";
import {
  resolveOutboxDeliveryAction,
  runTestChannelProbeAction,
  upsertReminderRuleAction,
} from "@/app/(dashboard)/insights/reminders/actions";
import { getPool, runAsUser } from "@/lib/db";
import {
  deliveryCounts,
  dispatchPending,
  loadActiveRules,
  loadAllRules,
  loadDeliveries,
  loadEscalationRadarSummary,
  probeReminderTestChannel,
  scheduleReminders,
  toggleReminderRule,
  upsertReminderRule,
} from "@/lib/reminders/engine";
import {
  claimAndDispatchOutbox,
  computeNotificationIdempotencyKey,
  enqueueOutboxNotification,
  listOutboxDeliveries,
  loadOutboxStatusCounts,
  resolveOutboxDeliveryByHuman,
} from "@/lib/reminders/outbox";
import {
  buildReminderDigestHtml,
  buildReminderMessage,
  classifyEscalationBucket,
  eligibleDeliveries,
  matchesReminderOffset,
  thresholdPasses,
  type ReminderRule,
  type ReminderTarget,
} from "@/lib/reminders/rules";
import { istanbulDateISO } from "@/lib/reports/rules";
import {
  createTestReceiptTransport,
  getReminderChannelGovernancePosture,
  maskNotificationTarget,
  redactBotToken,
  scrubSensitiveTelegramText,
  sendTelegramChatMessage,
  sendTransactionalEmail,
  type DeliveryResult,
  type Transport,
} from "@/lib/reminders/transport";
import {
  databaseNameFromUrl,
  isDisposableDatabaseName,
  ownerDatabaseUrl,
} from "../../scripts/db/owner-url";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BAĞIMSIZ SAF `BigInt` KURUŞ VE TAKVİM ORACLE'I (`src/lib/**` MOTORUNDAN TAMAMEN BAĞIMSIZ)
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_100 = BigInt(100);

function oraKurus(amount: string | number): bigint {
  const s = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [w = "0", fRaw = ""] = clean.split(".");
  const f = (fRaw + "00").slice(0, 2);
  const abs = BigInt(w) * BI_100 + BigInt(f);
  return neg ? -abs : abs;
}

function oraToMoneyNumber(kurus: bigint): number {
  const neg = kurus < BI_0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_100;
  const frac = String(abs % BI_100).padStart(2, "0");
  return Number(`${neg ? "-" : ""}${whole.toString()}.${frac}`);
}

/** Saf UTC+03:00 (Türkiye sabit saat dilimi) takvim günü oracle'ı (`Intl` / `istanbul.ts` bağımsız). */
function oraIstanbulCalendarDate(utcIsoTimestamp: string): string {
  const utcMs = Date.parse(utcIsoTimestamp);
  const trtMs = utcMs + 3 * 3_600_000;
  const d = new Date(trtMs);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function oraShiftDays(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const shifted = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return (
    `${String(shifted.getUTCFullYear()).padStart(4, "0")}-` +
    `${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-` +
    `${String(shifted.getUTCDate()).padStart(2, "0")}`
  );
}

function makeFormData(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    fd.set(k, v);
  }
  return fd;
}

const RAW_CANDIDATE_DB_URL =
  process.env.TEST_DATABASE_URL?.trim() ||
  process.env.VERIFY_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "";

const DISPOSABLE_F64_DB_URL = (() => {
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

const describePg = DISPOSABLE_F64_DB_URL ? describe : describe.skip;
const PG_TIMEOUT_MS = SUBPROCESS_TEST_TIMEOUT_MS;

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 1 — Saf (DB-Bağımsız) G07 İstanbul Günü, Çoklu-Döviz, Makbuz/Maskeleme & Canary Yönetişimi
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F6.4 · Saf G07 Europe/Istanbul Sınırı, Çoklu-Döviz/Null Kalkanı, Makbuz & Canary Kuralları", () => {
  beforeEach(() => {
    mockedSessionUser = undefined;
    mockRedirect.mockClear();
    mockNotFound.mockClear();
  });

  it("1. G07 · Europe/Istanbul gece yarısı sınırında (20:59:58Z vs 21:00:02Z) +3, 0, -1, -7/-8 ve -30/-31 vade kuralları UTC gününe değil İstanbul gününe bağlanır", () => {
    const preMidnightUtc = "2026-11-28T20:59:58Z"; // İstanbul: 2026-11-28 23:59:58
    const postMidnightUtc = "2026-11-28T21:00:02Z"; // İstanbul: 2026-11-29 00:00:02 (UTC hâlâ 2026-11-28!)

    const trtBefore = istanbulDateISO(new Date(preMidnightUtc));
    const trtAfter = istanbulDateISO(new Date(postMidnightUtc));

    expect(trtBefore).toBe(oraIstanbulCalendarDate(preMidnightUtc));
    expect(trtBefore).toBe("2026-11-28");
    expect(trtAfter).toBe(oraIstanbulCalendarDate(postMidnightUtc));
    expect(trtAfter).toBe("2026-11-29");

    const rules: ReminderRule[] = [
      { id: "r-plus-3", name: "+3G", targetKind: "invoice", offsetDays: 3, channel: "telegram", minAmount: null, isActive: true },
      { id: "r-zero", name: "Bugün", targetKind: "invoice", offsetDays: 0, channel: "telegram", minAmount: null, isActive: true },
      { id: "r-neg-1", name: "1-7G", targetKind: "invoice", offsetDays: -1, channel: "telegram", minAmount: null, isActive: true },
      { id: "r-neg-7-custom", name: "Tam 7G", targetKind: "invoice", offsetDays: -7, channel: "email", minAmount: null, isActive: true },
      { id: "r-neg-8", name: "8-30G", targetKind: "invoice", offsetDays: -8, channel: "telegram", minAmount: null, isActive: true },
      { id: "r-neg-30-custom", name: "Tam 30G", targetKind: "invoice", offsetDays: -30, channel: "email", minAmount: null, isActive: true },
      { id: "r-neg-31", name: "31+G", targetKind: "invoice", offsetDays: -31, channel: "telegram", minAmount: null, isActive: true },
    ];

    // Vadesi 2026-12-02 olan fatura: 28 Kasım 23:59:58 TRT'de +4G (ateşlemez), 4 sn sonra 29 Kasım 00:00:02 TRT'de +3G (ateşler!)
    const invPlus3On29: ReminderTarget = {
      entityTable: "invoices",
      entityId: "10000000-0000-4000-8000-000000000001",
      name: "[Ödeme] Anadolu Çelik (INV-301)",
      dueDate: oraShiftDays("2026-11-29", 3), // 2026-12-02
      currency: "TRY",
      amount: 40_000,
      status: "open",
      owner: "Anadolu Çelik",
      provider: "Anadolu Çelik",
      riskReasons: [],
    };
    expect(eligibleDeliveries(rules, [invPlus3On29], trtBefore)).toHaveLength(0);
    expect(eligibleDeliveries(rules, [invPlus3On29], trtAfter).map((d) => d.ruleId)).toEqual(["r-plus-3"]);

    // Vadesi 2026-11-28 olan fatura: 20:59:58Z'de "Bugün ödeme" (0), 4 sn sonra 21:00:02Z'de "1-7 Gün Gecikmiş" (-1)!
    const invDue28: ReminderTarget = {
      ...invPlus3On29,
      entityId: "10000000-0000-4000-8000-000000000002",
      dueDate: "2026-11-28",
    };
    expect(eligibleDeliveries(rules, [invDue28], trtBefore).map((d) => d.ruleId)).toEqual(["r-zero"]);
    expect(classifyEscalationBucket(invDue28.dueDate, trtBefore)).toBe("upcoming");
    expect(eligibleDeliveries(rules, [invDue28], trtAfter).map((d) => d.ruleId)).toEqual(["r-neg-1"]);
    expect(classifyEscalationBucket(invDue28.dueDate, trtAfter)).toBe("overdue_1_7");

    // 7 gün -> 8 gün gecikme sınırı (vade 2026-11-21): 28 Kasım'da 7g gecikmiş (-1 ve özel -7), 29 Kasım'da 8g gecikmiş (-8)!
    expect(matchesReminderOffset(-7, "2026-11-21", trtBefore)).toBe(true);
    expect(matchesReminderOffset(-8, "2026-11-21", trtBefore)).toBe(false);
    expect(matchesReminderOffset(-7, "2026-11-21", trtAfter)).toBe(false);
    expect(matchesReminderOffset(-8, "2026-11-21", trtAfter)).toBe(true);

    // 30 gün -> 31+ gün eskalasyon sınırı (vade 2026-10-29): 28 Kasım'da 30g (-8 ve özel -30), 29 Kasım'da 31g (-31)!
    expect(matchesReminderOffset(-30, "2026-10-29", trtBefore)).toBe(true);
    expect(matchesReminderOffset(-31, "2026-10-29", trtBefore)).toBe(false);
    expect(classifyEscalationBucket("2026-10-29", trtBefore)).toBe("overdue_8_30");
    expect(matchesReminderOffset(-30, "2026-10-29", trtAfter)).toBe(false);
    expect(matchesReminderOffset(-31, "2026-10-29", trtAfter)).toBe(true);
    expect(classifyEscalationBucket("2026-10-29", trtAfter)).toBe("overdue_30_plus");
  });

  it("2. DEC-F04-01 Çoklu-Döviz + G02 BLANK != ZERO + Telegram/E-posta IBAN/Token Maskeleme ve Test Makbuzu", async () => {
    const sampleRule: ReminderRule = {
      id: "r-ccy",
      name: "Vade Kontrolü",
      targetKind: "invoice",
      offsetDays: 0,
      channel: "telegram",
      minAmount: 50_000, // TRY eşiği yabancı parayı ve null tutarı asla sessizce elemez!
      isActive: true,
    };

    expect(thresholdPasses(50_000, 2_500, "USD")).toBe(true);
    expect(thresholdPasses(50_000, 1_800, "EUR")).toBe(true);
    expect(thresholdPasses(50_000, 900, "GBP")).toBe(true);
    expect(thresholdPasses(50_000, null, "TRY")).toBe(true);
    expect(thresholdPasses(50_000, 12_000, "TRY")).toBe(false);

    const usdMsg = buildReminderMessage(
      sampleRule,
      {
        entityTable: "invoices",
        entityId: "20000000-0000-4000-8000-000000000001",
        name: "Global CNC Tedarik TR330006100519786457841326",
        dueDate: "2026-11-28",
        currency: "USD",
        amount: 6_000,
        originalAmount: 10_000,
        paidAmount: 4_000,
        outstandingAmount: 6_000,
        status: "partial",
        owner: "MAS",
        provider: "Global CNC",
        riskReasons: [],
      },
      "2026-11-28",
    );
    expect(usdMsg).toContain("kalan 6.000 USD (asıl: 10.000 USD · ödenen: 4.000 USD)");
    expect(usdMsg).not.toContain("TL");
    expect(usdMsg).not.toContain("TR330006100519786457841326");
    expect(usdMsg).toContain("TR** **** **** **** **** **26");

    const nullMsg = buildReminderMessage(
      sampleRule,
      {
        entityTable: "payment_instances",
        entityId: "20000000-0000-4000-8000-000000000002",
        name: "Tutar Belirsiz Elektrik",
        dueDate: "2026-11-28",
        currency: "TRY",
        amount: null,
        status: "unpaid",
        owner: "MAS",
        provider: null,
        riskReasons: ["missing_amount"],
      },
      "2026-11-28",
    );
    expect(nullMsg).toContain("tutar: tutar eksik");
    expect(nullMsg).not.toContain("0 TL");

    // Toplu özet (buildReminderDigestHtml): BigInt kuruş oracle ile saf TRY + yabancı para ayrımı
    const expectedTryTotal = oraToMoneyNumber(oraKurus("30000.00") + oraKurus("20000.00")); // 50.000 TL
    expect(expectedTryTotal).toBe(50_000);

    const digest = buildReminderDigestHtml(
      [
        { entityTable: "invoices", name: "Yurt İçi A", dueDate: "2026-11-20", currency: "TRY", amount: 30_000, status: "open" },
        { entityTable: "invoices", name: "Yurt İçi B", dueDate: "2026-11-22", currency: "TRY", amount: 20_000, status: "open" },
        { entityTable: "checks", name: "İhracat Çeki USD", dueDate: "2026-11-22", currency: "USD", amount: 7_500, status: "issued_to_vendor" },
        { entityTable: "loan_installments", name: "Exim EUR Taksit", dueDate: "2026-11-23", currency: "EUR", amount: 4_200, status: "unpaid" },
        { entityTable: "invoices", name: "İngiltere GBP Fatura", dueDate: "2026-11-24", currency: "GBP", amount: 1_500, status: "open" },
        { entityTable: "payment_instances", name: "Eksik Fatura", dueDate: "2026-11-25", currency: "TRY", amount: null, status: "unpaid" },
      ],
      "2026-11-28",
    );
    expect(digest).toContain("50.000 TL");
    expect(digest).toContain("7.500 USD");
    expect(digest).toContain("4.200 EUR");
    expect(digest).toContain("1.500 GBP");
    expect(digest).toContain("tutar eksik: <b>1</b> kalem");
    // 50.000 + 7.500 + 4.200 + 1.500 = 63.200 TL ASLA üretilmez!
    expect(digest).not.toContain("63.200");

    // Yetkisiz Telegram chat_id canary/allowlist tarafından engellenir (0 HTTP çağrısı!)
    let tgHttpCalls = 0;
    const blockedTg = await sendTelegramChatMessage("-100999888777", "Deneme mesajı", {
      token: "123456:SYNTHETIC_TEST_ONLY_TOKEN",
      allowedChatIds: ["-100111222333"],
      fetchImpl: async () => {
        tgHttpCalls += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      },
    });
    expect(blockedTg.ok).toBe(false);
    expect(blockedTg.failureKind).toBe("permission_failure");
    expect(tgHttpCalls).toBe(0);

    // E-posta kanalı: IBAN + Bearer/Bot token maskelemesi, HTML folyo üretimi, providerMessageId makbuzu ve Timeout -> uncertainOutcome: true
    let capturedEmailBody = "";
    const emailOk = await sendTransactionalEmail(
      {
        to: "finans@ornekfirma.com.tr",
        subject: "Ödeme IBAN TR330006100519786457841399",
        text: "Gizli bot987654:SYNTHETIC_SECRET ve TR330006100519786457841399",
      },
      {
        apiUrl: "https://api.resend.example.com/emails",
        apiKey: "SYNTHETIC_EMAIL_KEY",
        fetchImpl: async (_url, init) => {
          capturedEmailBody = String(init?.body ?? "");
          return new Response(JSON.stringify({ id: "re_msg_778899" }), { status: 200 });
        },
      },
    );
    expect(emailOk.ok).toBe(true);
    expect(emailOk.providerMessageId).toBe("re_msg_778899");
    expect(emailOk.providerMessageIds).toEqual(["re_msg_778899"]);
    expect(capturedEmailBody).not.toContain("TR330006100519786457841399");
    expect(capturedEmailBody).not.toContain("SYNTHETIC_SECRET");
    expect(capturedEmailBody).toContain("TR** **** **** **** **** **99");
    expect(capturedEmailBody).toContain("bot[REDACTED]");

    const emailTimeout = await sendTransactionalEmail(
      {
        to: "finans@ornekfirma.com.tr",
        subject: "Zaman aşımı testi",
        text: "İçerik",
      },
      {
        apiUrl: "https://api.resend.example.com/emails",
        fetchImpl: async () => {
          const abortErr = new Error("The operation was aborted due to timeout");
          abortErr.name = "TimeoutError";
          throw abortErr;
        },
      },
    );
    expect(emailTimeout.ok).toBe(false);
    expect(emailTimeout.uncertainOutcome).toBe(true);
    expect(emailTimeout.failureKind).toBe("timeout");

    // Maskeleme yardımcıları hiçbir ham jeton veya tam hedef sızdırmaz
    expect(redactBotToken("https://api.telegram.org/bot111222:SYNTH_ABC/sendMessage")).toContain("bot[REDACTED]");
    expect(scrubSensitiveTelegramText("IBAN: TR12 0001 0002 0003 0004 0005 88")).toBe(
      "IBAN: TR** **** **** **** **** **88",
    );
    expect(maskNotificationTarget("email", "hazine@masmakina.com.tr")).toBe("ha***@ma***.tr");
    expect(maskNotificationTarget("telegram", "-100192837465")).toBe("-100***65");
  });

  it("3. Kanal yönetişimi (getReminderChannelGovernancePosture) hiçbir secret sızdırmadan canary kapısını raporlar", async () => {
    const closedPosture = await getReminderChannelGovernancePosture({});
    expect(closedPosture.realChannelPolicy).toBe("authorized_canary_only");
    expect(closedPosture.telegram.configured).toBe(false);
    expect(closedPosture.email.configured).toBe(false);
    expect(closedPosture.badgeTone).toBe("green");

    const rawSyntheticBotSecret = "999888777:SUPER_SENSITIVE_SYNTHETIC_BOT_SECRET";
    const rawSyntheticEmailKey = "re_live_SUPER_SENSITIVE_SYNTHETIC_EMAIL_SECRET";
    const activePosture = await getReminderChannelGovernancePosture({
      telegramBotToken: rawSyntheticBotSecret,
      telegramChatId: "-100987654321",
      emailApiUrl: "https://api.resend.example.com/emails",
      emailApiKey: rawSyntheticEmailKey,
      emailTo: "operasyon@masmakina.com.tr",
    });

    expect(activePosture.telegram.configured).toBe(true);
    expect(activePosture.telegram.mode).toBe("configured_canary_gated");
    expect(activePosture.telegram.maskedTarget).toBe("-100***21");
    expect(activePosture.email.configured).toBe(true);
    expect(activePosture.email.mode).toBe("configured_canary_gated");
    expect(activePosture.email.maskedTarget).toBe("op***@ma***.tr");

    const serialized = JSON.stringify(activePosture);
    expect(serialized).not.toContain(rawSyntheticBotSecret);
    expect(serialized).not.toContain(rawSyntheticEmailKey);
    expect(serialized).not.toContain("-100987654321");
    expect(serialized).not.toContain("operasyon@masmakina.com.tr");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════════
 * BÖLÜM 2 — İzole PostgreSQL 16.14 (`mas_radar_f64_verify` / Port 55464) Tam Uç Entegrasyon Süiti
 * ═══════════════════════════════════════════════════════════════════════════════════════════════ */

describePg(
  "F6.4 · İzole PostgreSQL 16.14 Kanıt Süiti (Outbox Yaşam Döngüsü, SENDING Çiti, İnsan Çözümü, Çoklu-Döviz & CSG-04)",
  () => {
    let adminPool: Pool;
    let defaultEntityId: string;
    const actors = {} as Record<AppRole, SessionUser>;

    async function resetF64Tables(): Promise<void> {
      const client = await adminPool.connect();
      try {
        await client.query("begin");
        await client.query("delete from public.reminder_deliveries");
        await client.query("delete from public.notification_outbox");
        await client.query("delete from public.ops_incidents");
        await client.query("delete from public.promise_to_pay");
        await client.query("delete from public.covenant_records");
        await client.query("delete from public.loan_installments");
        await client.query("delete from public.loans");
        await client.query("delete from public.checks");
        await client.query("alter table public.invoice_lines disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("delete from public.invoice_allocations");
        await client.query("delete from public.invoice_lines");
        await client.query("delete from public.invoices");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.invoice_lines enable trigger user");
        await client.query("delete from public.payment_instances");
        await client.query("delete from public.payments");
        await client.query("delete from public.parties");
        await client.query("delete from public.reminders");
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
         order by tbl`,
      );
      return JSON.stringify(res.rows);
    }

    beforeAll(async () => {
      const ownerConn = ownerDatabaseUrl() || DISPOSABLE_F64_DB_URL!;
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
          [`f64-${role}`, `F6.4 ${role}`, role],
        );
        actors[role] = {
          id: uRes.rows[0]!.id,
          username: uRes.rows[0]!.username,
          displayName: uRes.rows[0]!.display_name,
          role,
          mustChangePassword: false,
        };
      }
    }, PG_TIMEOUT_MS);

    beforeEach(async () => {
      mockedSessionUser = undefined;
      mockRedirect.mockClear();
      mockNotFound.mockClear();
      await resetF64Tables();
    }, PG_TIMEOUT_MS);

    afterAll(async () => {
      if (adminPool) {
        await adminPool.end().catch(() => undefined);
      }
      await getPool().end().catch(() => undefined);
    });

    it(
      "4. Test Kanalı Gönderim Makbuzu (Telegram & HTML E-posta Dry-Run Canary) + SSR GET Render 0 DB Yazımı",
      async () => {
        const fpBefore = await captureFinancialFingerprint();
        mockedSessionUser = actors.finance_operator;

        // Server Action üzerinden Telegram test kanalı makbuzu
        const tgActionErr = await runAsUser(
          actors.finance_operator,
          async () => {
            try {
              await runTestChannelProbeAction(
                makeFormData({
                  channel: "telegram",
                  note: "Canary deneme TR330006100519786457841377",
                }),
              );
              return null;
            } catch (e) {
              return e as { redirectUrl?: string };
            }
          },
          defaultEntityId,
        );
        expect(decodeURIComponent(tgActionErr?.redirectUrl ?? "")).toContain("canary-probe-rcpt-telegram-");

        // Doğrudan HTML E-posta test kanalı makbuzu
        const emailProbe = await runAsUser(
          actors.finance_operator,
          async () =>
            probeReminderTestChannel(getPool(), {
              channel: "email",
              actorId: actors.finance_operator.id,
              actorRole: "finance_operator",
              note: "Folyo kontrol TR330006100519786457841388",
            }),
          defaultEntityId,
        );
        expect(emailProbe.status).toBe("sent");
        expect(emailProbe.providerMessageId).toContain("canary-probe-rcpt-email-");
        expect(emailProbe.renderedHtml).toContain("<!DOCTYPE html>");
        expect(emailProbe.renderedHtml).not.toContain("TR330006100519786457841388");
        expect(emailProbe.renderedHtml).toContain("TR** **** **** **** **** **88");

        const outboxCounts = await runAsUser(
          actors.finance_operator,
          async () => loadOutboxStatusCounts(getPool()),
          defaultEntityId,
        );
        expect(outboxCounts.sent).toBe(2);
        expect(outboxCounts.total).toBe(2);

        // SSR GET Render (/insights/reminders): 0 DB yazımı!
        const auditBeforeGet = Number(
          (await adminPool.query<{ n: number }>("select count(*)::int as n from public.audit_logs")).rows[0]!.n,
        );
        const outboxBeforeGet = Number(
          (await adminPool.query<{ n: number }>("select count(*)::int as n from public.notification_outbox")).rows[0]!.n,
        );

        const ssrHtml = await runAsUser(
          actors.finance_operator,
          async () => {
            const el = await RemindersPage({ searchParams: Promise.resolve({}) });
            return renderToStaticMarkup(createElement("div", null, el));
          },
          defaultEntityId,
        );
        expect(ssrHtml).toContain("Kanal Yönetişimi:");
        expect(ssrHtml).toContain(emailProbe.providerMessageId);

        const auditAfterGet = Number(
          (await adminPool.query<{ n: number }>("select count(*)::int as n from public.audit_logs")).rows[0]!.n,
        );
        const outboxAfterGet = Number(
          (await adminPool.query<{ n: number }>("select count(*)::int as n from public.notification_outbox")).rows[0]!.n,
        );
        expect(auditAfterGet).toBe(auditBeforeGet);
        expect(outboxAfterGet).toBe(outboxBeforeGet);
        expect(await captureFinancialFingerprint()).toBe(fpBefore);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "5. G07 Canlı DB İstanbul Gece Yarısı Sınırı (20:59:58Z vs 21:00:02Z) + Mükerrer Tarama ve Eşzamanlı Gönderimde 0 Duplicate",
      async () => {
        const beforeMidnightISO = istanbulDateISO(new Date("2026-11-28T20:59:58Z")); // 2026-11-28
        const afterMidnightISO = istanbulDateISO(new Date("2026-11-28T21:00:02Z")); // 2026-11-29

        await runAsUser(
          actors.finance_manager,
          async () => {
            const p = getPool();
            await upsertReminderRule(
              p,
              { name: "Fatura +3G", targetKind: "invoice", offsetDays: 3, channel: "telegram", isActive: true },
              actors.finance_manager.id,
            );
            await upsertReminderRule(
              p,
              { name: "Çek Bugün", targetKind: "check", offsetDays: 0, channel: "email", isActive: true },
              actors.finance_manager.id,
            );
            await upsertReminderRule(
              p,
              { name: "Çek 1-7G Gecikme", targetKind: "check", offsetDays: -1, channel: "telegram", isActive: true },
              actors.finance_manager.id,
            );
          },
          defaultEntityId,
        );

        const partyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('F64 Müşteri A.Ş.', 'f64 musteri a.s.', 'customer')
           returning id::text as id`,
        );
        const partyId = partyRes.rows[0]!.id;

        // 1) Vade 2026-12-02: 28 Kasım gecesi +4G (planlanmaz), 29 Kasım 00:00:02'de +3G (planlanır!)
        await adminPool.query(
          `insert into public.invoices (party_id, invoice_no, direction, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, payable_amount, status, legal_entity_id)
           values ($1::uuid, 'F64-INV-DEC02', 'sales', '2026-11-15'::date, '2026-12-02'::date, 'TRY', 100000, 20000, 120000, 120000, 'open', $2::uuid)`,
          [partyId, defaultEntityId],
        );

        // 2) Vade 2026-11-28 olan çek: 28 Kasım 23:59:58'de "Bugün" (email), 29 Kasım 00:00:02'de "1-7G Gecikme" (telegram)!
        await adminPool.query(
          `insert into public.checks (maturity_date, amount, signed_amount, direction, status, currency, counterparty_label, legal_entity_id)
           values ('2026-11-28'::date, 75000, -75000, 'outflow', 'issued_to_vendor', 'TRY', 'F64 Gece Yarısı Çeki', $1::uuid)`,
          [defaultEntityId],
        );

        // 20:59:58Z (2026-11-28 TRT): yalnız çekin offset=0 kuralı eşleşir!
        const sched28First = await runAsUser(
          actors.finance_operator,
          async () => scheduleReminders(getPool(), beforeMidnightISO),
          defaultEntityId,
        );
        expect(sched28First).toEqual({ eligible: 1, inserted: 1, duplicatesSkipped: 0 });

        // Aynı gün tekrar çağrıda 0 duplicate!
        const sched28Second = await runAsUser(
          actors.finance_operator,
          async () => scheduleReminders(getPool(), beforeMidnightISO),
          defaultEntityId,
        );
        expect(sched28Second).toEqual({ eligible: 1, inserted: 0, duplicatesSkipped: 1 });

        // 4 saniye sonra 21:00:02Z (2026-11-29 TRT): faturanın +3G kuralı VE çekin -1 gecikme kuralı eşleşir!
        const sched29First = await runAsUser(
          actors.finance_operator,
          async () => scheduleReminders(getPool(), afterMidnightISO),
          defaultEntityId,
        );
        expect(sched29First).toEqual({ eligible: 2, inserted: 2, duplicatesSkipped: 0 });

        // Eşzamanlı (concurrent) dispatchPending çağrısında FOR UPDATE SKIP LOCKED + SENDING çiti ile 0 mükerrer ileti!
        const tgTest = createTestReceiptTransport("telegram", { receiptPrefix: "f64-tg" });
        const emTest = createTestReceiptTransport("email", { receiptPrefix: "f64-em" });
        const resolver = (ch: Transport["channel"]) => (ch === "email" ? emTest : tgTest);

        const [dispA, dispB] = await Promise.all([
          runAsUser(
            actors.finance_operator,
            async () => dispatchPending(getPool(), resolver, afterMidnightISO),
            defaultEntityId,
          ),
          runAsUser(
            actors.finance_manager,
            async () => dispatchPending(getPool(), resolver, afterMidnightISO),
            defaultEntityId,
          ),
        ]);

        // 28 Kasım vadeli offset=0 (email) kaydı 29 Kasım'da canlı hedefte artık vade geçtiği için 'superseded_or_closed' (skipped) olur;
        // 29 Kasım'ın 2 aktif kaydı (fatura +3G ve çek -1G) tam 1'er kez gönderilir!
        expect(dispA.sent + dispB.sent).toBe(2);
        expect(tgTest.receipts).toHaveLength(2);
        expect(emTest.receipts).toHaveLength(0);

        // Tekrar dispatch çağrısında 0 gönderim!
        const dispAfter = await runAsUser(
          actors.finance_operator,
          async () => dispatchPending(getPool(), resolver, afterMidnightISO),
          defaultEntityId,
        );
        expect(dispAfter.sent).toBe(0);
        expect(tgTest.receipts).toHaveLength(2);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "6. Outbox Durum Makinesi: 429/503 Retry -> sent, Timeout -> delivery_uncertain (0 Otomatik Tekrar!) -> İnsan Çözümü (mark_sent_confirmed, requeue_retry, cancel_skip + audit_logs + reminder_deliveries Senkron) ve 400 -> dead_letter",
      async () => {
        const TODAY = "2026-11-28";

        // (A) 429 geçici hata -> failed_retryable -> backoff sonrası tek gönderim ('sent') + 400 kalıcı hata -> 'dead_letter'
        await runAsUser(
          actors.finance_operator,
          async () => {
            const p = getPool();
            await enqueueOutboxNotification(p, {
              stream: "reminder_digest",
              channel: "telegram",
              idempotencyKey: computeNotificationIdempotencyKey(["f64-retry-429", TODAY]),
              bodyText: "429 retry testi",
              legalEntityId: defaultEntityId,
            });
            await enqueueOutboxNotification(p, {
              stream: "reminder_digest",
              channel: "email",
              idempotencyKey: computeNotificationIdempotencyKey(["f64-perm-400", TODAY]),
              bodyText: "400 geçersiz alıcı testi",
              legalEntityId: defaultEntityId,
            });
          },
          defaultEntityId,
        );

        let tgAttempts = 0;
        const firstPass = await runAsUser(
          actors.finance_operator,
          async () =>
            claimAndDispatchOutbox(getPool(), {
              transportResolver: (ch): Transport => ({
                channel: ch,
                async send(): Promise<DeliveryResult> {
                  if (ch === "telegram") {
                    tgAttempts += 1;
                    return {
                      ok: false,
                      failureKind: "rate_limited",
                      retryAfterSeconds: 45,
                      error: "telegram HTTP 429",
                    };
                  }
                  return {
                    ok: false,
                    failureKind: "permanent_config_failure",
                    error: "e-posta HTTP 400: geçersiz alıcı adresi",
                  };
                },
              }),
            }),
          defaultEntityId,
        );
        expect(firstPass).toEqual({
          claimed: 2,
          sent: 0,
          retried: 1,
          deadLettered: 1,
          skipped: 0,
          uncertain: 0,
        });
        expect(tgAttempts).toBe(1);

        // Backoff dolmadan tekrar çağrıldığında 0 satır claim edilir; dead_letter ASLA otomatik denenmez!
        const beforeBackoff = await runAsUser(
          actors.finance_operator,
          async () =>
            claimAndDispatchOutbox(getPool(), {
              transportResolver: () => createTestReceiptTransport("telegram"),
            }),
          defaultEntityId,
        );
        expect(beforeBackoff.claimed).toBe(0);

        // next_retry_at'i şimdiye çekip tekrar koşturduğumuzda yalnız failed_retryable olan 'sent' olur; dead_letter dokunulmadan kalır!
        await adminPool.query(
          `update public.notification_outbox set next_retry_at = now() - interval '1 second' where status = 'failed_retryable'`,
        );
        const retryRcpt = createTestReceiptTransport("telegram", { receiptPrefix: "retry-ok" });
        const secondPass = await runAsUser(
          actors.finance_operator,
          async () =>
            claimAndDispatchOutbox(getPool(), {
              transportResolver: () => retryRcpt,
            }),
          defaultEntityId,
        );
        expect(secondPass.sent).toBe(1);
        expect(secondPass.deadLettered).toBe(0);
        expect(retryRcpt.receipts).toHaveLength(1);

        // (B) Timeout -> SENDING çiti -> delivery_uncertain (0 otomatik tekrar!) -> İnsan Çözümü (3 karar türü + audit_logs + reminder_deliveries senkron)
        await runAsUser(
          actors.finance_manager,
          async () => {
            await upsertReminderRule(
              getPool(),
              { name: "Ödeme Bugün", targetKind: "payment_instance", offsetDays: 0, channel: "telegram", isActive: true },
              actors.finance_manager.id,
            );
          },
          defaultEntityId,
        );

        const payPlan = await adminPool.query<{ id: string }>(
          `insert into public.payments (name, recurrence_type, due_day, default_amount, currency, status, legal_entity_id)
           values ('F64 Tedarik Ödemesi', 'monthly', 28, 95000, 'TRY', 'active', $1::uuid)
           returning id::text as id`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, amount_status, currency, status, legal_entity_id)
           values
             ($1::uuid, '2026-10-01'::date, '2026-11-28'::date, 95000, 'known', 'TRY', 'unpaid', $2::uuid),
             ($1::uuid, '2026-11-01'::date, '2026-11-28'::date, 64000, 'known', 'TRY', 'unpaid', $2::uuid)`,
          [payPlan.rows[0]!.id, defaultEntityId],
        );

        const schedUncertain = await runAsUser(
          actors.finance_operator,
          async () => scheduleReminders(getPool(), TODAY),
          defaultEntityId,
        );
        expect(schedUncertain.inserted).toBe(2);

        let timeoutTransportCalls = 0;
        const timeoutTransport: Transport = {
          channel: "telegram",
          async send() {
            timeoutTransportCalls += 1;
            const err = new Error("Socket hang up after HTTP POST body flushed");
            err.name = "TimeoutError";
            throw err;
          },
        };

        const uncertainDisp = await runAsUser(
          actors.finance_operator,
          async () => dispatchPending(getPool(), timeoutTransport, TODAY),
          defaultEntityId,
        );
        expect(uncertainDisp.uncertain).toBe(2);
        expect(uncertainDisp.sent).toBe(0);
        expect(timeoutTransportCalls).toBe(2);

        // Körlemesine otomatik tekrar = 0! Hem dispatchPending hem claimAndDispatchOutbox 0 dış çağrı yapar!
        let postUncertainCalls = 0;
        const spyTransport: Transport = {
          channel: "telegram",
          async send() {
            postUncertainCalls += 1;
            return { ok: true };
          },
        };
        const autoRetry1 = await runAsUser(
          actors.finance_operator,
          async () => dispatchPending(getPool(), spyTransport, TODAY),
          defaultEntityId,
        );
        const autoRetry2 = await runAsUser(
          actors.finance_operator,
          async () => claimAndDispatchOutbox(getPool(), { transportResolver: () => spyTransport }),
          defaultEntityId,
        );
        expect(autoRetry1.sent).toBe(0);
        expect(autoRetry2.claimed).toBe(0);
        expect(postUncertainCalls).toBe(0);

        const uncertainItems = await runAsUser(
          actors.finance_operator,
          async () => listOutboxDeliveries(getPool(), { statuses: ["delivery_uncertain"] }),
          defaultEntityId,
        );
        expect(uncertainItems).toHaveLength(2);

        // Kısa gerekçe (< 5 karakter) VALIDATION hatasıyla reddedilir!
        await expect(
          runAsUser(
            actors.finance_operator,
            async () =>
              resolveOutboxDeliveryByHuman(getPool(), {
                outboxId: uncertainItems[0]!.id,
                resolution: "mark_sent_confirmed",
                reason: "ok",
                actorId: actors.finance_operator.id,
                actorRole: "finance_operator",
              }),
            defaultEntityId,
          ),
        ).rejects.toMatchObject({ code: "VALIDATION" });

        // Çözüm #1 (Server Action): mark_sent_confirmed -> outbox='sent' + reminder_deliveries='sent' + audit_logs
        mockedSessionUser = actors.finance_operator;
        const resAction1 = await runAsUser(
          actors.finance_operator,
          async () => {
            try {
              await resolveOutboxDeliveryAction(
                makeFormData({
                  outboxId: uncertainItems[0]!.id,
                  resolution: "mark_sent_confirmed",
                  reason: "Hazine Telegram grubunda mesajın ulaştığı görsel olarak doğrulandı.",
                }),
              );
              return null;
            } catch (e) {
              return e as { redirectUrl?: string };
            }
          },
          defaultEntityId,
        );
        expect(decodeURIComponent(resAction1?.redirectUrl ?? "")).toContain("delivery_uncertain → sent");
        expect(decodeURIComponent(resAction1?.redirectUrl ?? "")).toContain("1 teslimat satırı senkron güncellendi");

        // Çözüm #2: requeue_retry -> outbox='pending' + reminder_deliveries='pending' -> kontrollü tek gönderim ('sent')!
        const resRequeue = await runAsUser(
          actors.finance_manager,
          async () =>
            resolveOutboxDeliveryByHuman(getPool(), {
              outboxId: uncertainItems[1]!.id,
              resolution: "requeue_retry",
              reason: "Telegram kanalında mesajın düşmediği teyit edildi, tek kontrollü tekrar açıldı.",
              actorId: actors.finance_manager.id,
              actorRole: "finance_manager",
            }),
          defaultEntityId,
        );
        expect(resRequeue.nextStatus).toBe("pending");
        expect(resRequeue.syncedDeliveryIds).toHaveLength(1);

        const controlledRetryTransport = createTestReceiptTransport("telegram", { receiptPrefix: "requeue-rcpt" });
        const controlledDisp = await runAsUser(
          actors.finance_operator,
          async () => dispatchPending(getPool(), controlledRetryTransport, TODAY),
          defaultEntityId,
        );
        expect(controlledDisp.sent).toBe(1);
        expect(controlledRetryTransport.receipts).toHaveLength(1);

        // Çözüm #3: dead_letter kaydını cancel_skip ile kapatma
        const deadLetters = await runAsUser(
          actors.finance_operator,
          async () => listOutboxDeliveries(getPool(), { statuses: ["dead_letter"] }),
          defaultEntityId,
        );
        expect(deadLetters).toHaveLength(1);
        const resCancel = await runAsUser(
          actors.admin,
          async () =>
            resolveOutboxDeliveryByHuman(getPool(), {
              outboxId: deadLetters[0]!.id,
              resolution: "cancel_skip",
              reason: "Geçersiz test e-posta adresi iptal edilerek kuyruktan düşürüldü.",
              actorId: actors.admin.id,
              actorRole: "admin",
            }),
          defaultEntityId,
        );
        expect(resCancel.nextStatus).toBe("skipped");

        // Audit izi kanıtı: 3 manuel çözümün tamamı append-only audit_logs tablosunda kayıtlı!
        const auditRes = await adminPool.query<{ n: number }>(
          `select count(*)::int as n from public.audit_logs where action = 'resolve_outbox_delivery'`,
        );
        expect(Number(auditRes.rows[0]!.n)).toBe(3);

        const finalCounts = await runAsUser(
          actors.finance_operator,
          async () => loadOutboxStatusCounts(getPool()),
          defaultEntityId,
        );
        expect(finalCounts.delivery_uncertain).toBe(0);
        expect(finalCounts.dead_letter).toBe(0);
        expect(finalCounts.sent).toBe(3); // 1 retry-429 + 1 mark_sent_confirmed + 1 requeue_retry
        expect(finalCounts.skipped).toBe(1);
      },
      PG_TIMEOUT_MS,
    );

    it(
      "7. DEC-F04-01 Çoklu-Döviz (TRY/USD/EUR/GBP) + G02 BLANK != ZERO Canlı Eskalasyon Radarı ve Gönderim Doğruluğu",
      async () => {
        const TODAY = "2026-11-28";

        await runAsUser(
          actors.finance_manager,
          async () => {
            const p = getPool();
            await upsertReminderRule(
              p,
              { name: "Çek 1-7G", targetKind: "check", offsetDays: -1, channel: "telegram", minAmount: 50_000, isActive: true },
              actors.finance_manager.id,
            );
            await upsertReminderRule(
              p,
              { name: "Ödeme 1-7G", targetKind: "payment_instance", offsetDays: -1, channel: "telegram", minAmount: 50_000, isActive: true },
              actors.finance_manager.id,
            );
          },
          defaultEntityId,
        );

        // 1-7 gün gecikmiş (vade 2026-11-25) çoklu-döviz çekler: 60.000 TRY, 8.000 USD, 5.500 EUR, 3.000 GBP
        await adminPool.query(
          `insert into public.checks (maturity_date, amount, signed_amount, direction, status, currency, counterparty_label, legal_entity_id)
           values
             ('2026-11-25'::date, 60000.00, -60000.00, 'outflow', 'issued_to_vendor', 'TRY', 'Çek TRY Cari', $1::uuid),
             ('2026-11-25'::date, 8000.00, -8000.00, 'outflow', 'issued_to_vendor', 'USD', 'Çek USD Cari', $1::uuid),
             ('2026-11-25'::date, 5500.00, -5500.00, 'outflow', 'issued_to_vendor', 'EUR', 'Çek EUR Cari', $1::uuid),
             ('2026-11-25'::date, 3000.00, -3000.00, 'outflow', 'issued_to_vendor', 'GBP', 'Çek GBP Cari', $1::uuid)`,
          [defaultEntityId],
        );

        // G02 BLANK != ZERO: amount IS NULL ödeme satırı (vade 2026-11-25 -> overdue_1_7, ve yalnız null tutarlı overdue_8_30)
        const pRes = await adminPool.query<{ id: string }>(
          `insert into public.payments (name, recurrence_type, due_day, default_amount, amount_confidence, currency, status, legal_entity_id)
           values ('Tutar Eksik Doğalgaz', 'monthly', 15, null, 'unknown', 'TRY', 'active', $1::uuid)
           returning id::text as id`,
          [defaultEntityId],
        );
        await adminPool.query(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, amount_status, currency, status, risk_reasons, legal_entity_id)
           values
             ($1::uuid, '2026-11-01'::date, '2026-11-25'::date, null, 'missing', 'TRY', 'unpaid', array['missing_amount'], $2::uuid),
             ($1::uuid, '2026-10-01'::date, '2026-10-15'::date, null, 'missing', 'TRY', 'unpaid', array['missing_amount'], $2::uuid)`,
          [pRes.rows[0]!.id, defaultEntityId],
        );

        const buckets = await runAsUser(
          actors.finance_operator,
          async () => loadEscalationRadarSummary(getPool(), TODAY),
          defaultEntityId,
        );
        const b17 = buckets.find((b) => b.bucket === "overdue_1_7")!;
        const b30p = buckets.find((b) => b.bucket === "overdue_30_plus")!;

        // BigInt kuruş oracle: 60.000 TL (8.000 USD + 5.500 EUR + 3.000 GBP = 16.500 ASLA TL'ye eklenmez -> 76.500 olmaz!)
        expect(b17.knownAmountTry).toBe(oraToMoneyNumber(oraKurus("60000.00")));
        expect(b17.knownAmountTry).not.toBe(76_500);
        expect(b17.foreignCount).toBe(3);
        expect(b17.missingAmountCount).toBe(1);
        expect(b17.foreignTotalsByCurrency).toEqual({ USD: 8_000, EUR: 5_500, GBP: 3_000 });

        // 31+g kovasında yalnız amount=null kayıt var: knownTryCount === 0, missingAmountCount === 1
        expect(b30p.knownTryCount).toBe(0);
        expect(b30p.missingAmountCount).toBe(1);

        // Gönderilen mesajlarda USD/EUR/GBP asla TL etiketi almaz; null tutar 'tutar eksik' olarak çıkar
        await runAsUser(
          actors.finance_operator,
          async () => scheduleReminders(getPool(), TODAY),
          defaultEntityId,
        );
        const rcpt = createTestReceiptTransport("telegram", { receiptPrefix: "fx-null" });
        const disp = await runAsUser(
          actors.finance_operator,
          async () => dispatchPending(getPool(), rcpt, TODAY),
          defaultEntityId,
        );
        expect(disp.sent).toBe(5); // 4 çek + 1 null tutarlı 1-7g ödeme
        const allSentText = rcpt.sent.join("\n---\n");
        expect(allSentText).toContain("60.000 TL");
        expect(allSentText).toContain("8.000 USD");
        expect(allSentText).toContain("5.500 EUR");
        expect(allSentText).toContain("3.000 GBP");
        expect(allSentText).toContain("tutar: tutar eksik");
        expect(allSentText).not.toContain("8.000 TL");
        expect(allSentText).not.toContain("5.500 TL");
        expect(allSentText).not.toContain("3.000 TL");

        // SSR ekranında 8-30g kovası "0 TL" yerine "TUTAR EKSİK" ve döviz şerhi gösterir
        mockedSessionUser = actors.finance_operator;
        const html = await runAsUser(
          actors.finance_operator,
          async () => {
            const el = await RemindersPage({ searchParams: Promise.resolve({}) });
            return renderToStaticMarkup(createElement("div", null, el));
          },
          defaultEntityId,
        );
        expect(html).toContain("TUTAR EKSİK");
        expect(html).toContain("3 kalem TRY-dışı — toplamda yok");
      },
      PG_TIMEOUT_MS,
    );

    it(
      "8. Rol Yetki Sınırları (viewer / finance_approver / kiosk_operator Reddi) ve CSG-04 Tüzel Kişilik Yalıtımı (MAS-HQ vs MAS-SUB)",
      async () => {
        const TODAY = "2026-11-28";

        // viewer salt-okunur görüntüleyebilir ancak yazamaz; kiosk_operator ise kanonik rol matrisi dışındadır
        expect(canSeeRoute("viewer", "/insights/reminders")).toBe(true);

        // MAS-HQ kapsamında kural, fatura, teslimat ve belirsiz (delivery_uncertain) outbox kaydı oluştur
        const hqRuleId = await runAsUser(
          actors.finance_manager,
          async () =>
            upsertReminderRule(
              getPool(),
              { name: "MAS-HQ Özel Fatura Kuralı", targetKind: "invoice", offsetDays: 0, channel: "telegram", isActive: true },
              actors.finance_manager.id,
            ),
          defaultEntityId,
        );

        const partyRes = await adminPool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type)
           values ('MAS-HQ Gizli Müşteri', 'mas-hq gizli musteri', 'customer')
           returning id::text as id`,
        );
        await adminPool.query(
          `insert into public.invoices (party_id, invoice_no, direction, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, payable_amount, status, legal_entity_id)
           values ($1::uuid, 'HQ-SECRET-INV-01', 'sales', '2026-11-01'::date, '2026-11-28'::date, 'TRY', 100000, 20000, 120000, 120000, 'open', $2::uuid)`,
          [partyRes.rows[0]!.id, defaultEntityId],
        );

        await runAsUser(
          actors.finance_operator,
          async () => scheduleReminders(getPool(), TODAY),
          defaultEntityId,
        );

        // MAS-HQ için ayrıca bir delivery_uncertain outbox kaydı oluştur
        const hqUncertainId = (
          await adminPool.query<{ id: string }>(
            `insert into public.notification_outbox
               (stream, channel, recipient_target, idempotency_key, body_text, status, uncertain_at, last_error, legal_entity_id, metadata)
             values
               ('reminder_digest', 'telegram', '-100777888999', 'hq-uncertain-key-1', 'HQ gizli bildirim', 'delivery_uncertain', now(), 'TimeoutError', $1::uuid, '{"dispatchPhase":"delivery_uncertain","requiresOperatorReconciliation":true}'::jsonb)
             returning id::text as id`,
            [defaultEntityId],
          )
        ).rows[0]!.id;

        // (A) Rol yetkisi kontrolleri: viewer, finance_approver ve kiosk_operator yazma/çözümleme yapamaz!
        for (const deniedRole of ["viewer", "finance_approver"] as const) {
          await expect(
            runAsUser(
              actors[deniedRole],
              async () =>
                resolveOutboxDeliveryByHuman(getPool(), {
                  outboxId: hqUncertainId,
                  resolution: "mark_sent_confirmed",
                  reason: "Yetkisiz rol çözüm denemesi",
                  actorId: actors[deniedRole].id,
                  actorRole: deniedRole,
                }),
              defaultEntityId,
            ),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });

          await expect(
            runAsUser(
              actors[deniedRole],
              async () =>
                probeReminderTestChannel(getPool(), {
                  channel: "telegram",
                  actorId: actors[deniedRole].id,
                  actorRole: deniedRole,
                }),
              defaultEntityId,
            ),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });
        }

        // kiosk_operator (matris dışı dar profil) DB'ye bile gitmeden FORBIDDEN ile reddedilir!
        const kioskRole = "kiosk_operator" as unknown as AppRole;
        await expect(
          resolveOutboxDeliveryByHuman(getPool(), {
            outboxId: hqUncertainId,
            resolution: "mark_sent_confirmed",
            reason: "Kiosk operatör çözüm denemesi",
            actorId: actors.viewer.id,
            actorRole: kioskRole,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(
          probeReminderTestChannel(getPool(), {
            channel: "telegram",
            actorId: actors.viewer.id,
            actorRole: kioskRole,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        mockedSessionUser = actors.viewer;
        const viewerRuleAttempt = await runAsUser(
          actors.viewer,
          async () => {
            try {
              await upsertReminderRuleAction(
                makeFormData({
                  name: "Viewer Yasak Kural",
                  targetKind: "check",
                  offsetDays: "3",
                  channel: "telegram",
                }),
              );
              return null;
            } catch (e) {
              return e as { redirectUrl?: string };
            }
          },
          defaultEntityId,
        );
        expect(decodeURIComponent(viewerRuleAttempt?.redirectUrl ?? "")).toContain("?error=");

        // (B) CSG-04 Tüzel Kişilik Yalıtımı: MAS-SUB ikincil şirket oluştur
        const subLeRes = await adminPool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB', 'MAS İkincil Yan Sanayi A.Ş.', '5554443332', 'TRY', false, true)
           returning id::text as id`,
        );
        const subEntityId = subLeRes.rows[0]!.id;

        mockedSessionUser = actors.finance_operator;
        const subReadScope = await runAsUser(
          actors.finance_operator,
          async () => {
            const p = getPool();
            const el = await RemindersPage({ searchParams: Promise.resolve({}) });
            const html = renderToStaticMarkup(createElement("div", null, el));
            return {
              allRules: await loadAllRules(p),
              activeRules: await loadActiveRules(p),
              deliveries: await loadDeliveries(p),
              delivCounts: await deliveryCounts(p),
              outboxCounts: await loadOutboxStatusCounts(p),
              outboxList: await listOutboxDeliveries(p),
              escalation: await loadEscalationRadarSummary(p, TODAY),
              html,
            };
          },
          subEntityId,
        );

        expect(subReadScope.allRules).toHaveLength(0);
        expect(subReadScope.activeRules).toHaveLength(0);
        expect(subReadScope.deliveries).toHaveLength(0);
        expect(subReadScope.delivCounts.pending).toBe(0);
        expect(subReadScope.outboxCounts.total).toBe(0);
        expect(subReadScope.outboxCounts.delivery_uncertain).toBe(0);
        expect(subReadScope.outboxList).toHaveLength(0);
        expect(subReadScope.escalation.every((b) => b.count === 0)).toBe(true);
        expect(subReadScope.html).not.toContain("MAS-HQ Özel Fatura Kuralı");
        expect(subReadScope.html).not.toContain("MAS-HQ Gizli Müşteri");
        expect(subReadScope.html).not.toContain("HQ-SECRET-INV-01");

        // MAS-SUB operatörü MAS-HQ kuralını değiştiremez ve MAS-HQ belirsiz outbox kaydını çözümleyemez (NOT_FOUND!)
        await expect(
          runAsUser(
            actors.finance_operator,
            async () => toggleReminderRule(getPool(), { id: hqRuleId }, actors.finance_operator.id),
            subEntityId,
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        await expect(
          runAsUser(
            actors.finance_operator,
            async () =>
              resolveOutboxDeliveryByHuman(getPool(), {
                outboxId: hqUncertainId,
                resolution: "mark_sent_confirmed",
                reason: "MAS-SUB operatörü MAS-HQ kaydına erişememeli",
                actorId: actors.finance_operator.id,
                actorRole: "finance_operator",
              }),
            subEntityId,
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        // MAS-SUB operatörü dispatchPending çalıştırdığında MAS-HQ'nun bekleyen teslimatına ASLA dokunamaz!
        const subRcpt = createTestReceiptTransport("telegram", { receiptPrefix: "sub-only" });
        const subDisp = await runAsUser(
          actors.finance_operator,
          async () => dispatchPending(getPool(), subRcpt, TODAY),
          subEntityId,
        );
        expect(subDisp.attempted).toBe(0);
        expect(subRcpt.receipts).toHaveLength(0);

        // MAS-HQ'nun bekleyen teslimatı ve belirsiz outbox kaydı hâlâ olduğu gibi duruyor!
        const hqCountsStillIntact = await runAsUser(
          actors.finance_operator,
          async () => ({
            deliv: await deliveryCounts(getPool()),
            outbox: await loadOutboxStatusCounts(getPool()),
          }),
          defaultEntityId,
        );
        expect(hqCountsStillIntact.deliv.pending).toBe(1);
        expect(hqCountsStillIntact.outbox.delivery_uncertain).toBe(1);
      },
      PG_TIMEOUT_MS,
    );
  },
);
