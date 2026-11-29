// F3.2 · Onay Kuyruğu, 4-Göz (Maker-Checker), Kontrollü Tek-Operatör Yönetişimi (DEC-F04-08),
// Stale Hedef & Dönem Kilidi Kalkanı, FIN-03 14 Günlük Kasa Tamponu Simülasyonu ve
// ISO 20022 pain.001.001.03 / 4-Banka EFT CSV-XLSX İhracı Doğrulama Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   Canlı `mas_radar_dev` veritabanına ASLA bağlanmaz. Tüm PostgreSQL doğrulamaları
//   `assertDisposableTargetDb` koruması altında yalnız harcanabilir (`mas_radar_f32_verify*`)
//   hedef veritabanında çalışır. Dosyada sıfır sabit (literal) TR IBAN dizgisi bulunur; tüm
//   test IBAN'ları çalışma anında ISO 7064 MOD-97 ile üretilir.

import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import { Pool, type PoolClient } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  decideApproval,
  evaluateSelfApprovalEligibility,
  loadApprovalCounts,
  loadApprovalQueue,
  requestApproval,
  resubmitApproval,
  toggleApprovalRule,
  updateApprovalGovernanceSettings,
  upsertApprovalRule,
} from "@/lib/approvals/engine";
import {
  explain,
  firingRules,
  ruleFires,
  thresholdVerdict,
  type ApprovalRuleConfig,
} from "@/lib/approvals/rules";
import { APP_ROLES, DB_ROLE, can, canSeeRoute, type AppRole } from "@/lib/authz/matrix";
import { upsertBankAccount } from "@/lib/bank/engine";
import { PERIOD_LOCKED_USER_MESSAGE, lockCashflowPeriod } from "@/lib/cashflow/period-lock";
import { addIban, createCounterparty } from "@/lib/counterparties/engine";
import { isTurkishIban, isValidIbanChecksum } from "@/lib/counterparties/rules";
import { cancelInvoice, changeInvoiceStatus, createInvoice, recordInvoicePayment } from "@/lib/invoices/engine";
import { sumDecimal } from "@/lib/money";
import {
  PAYMENT_RUN_EXPORT_FORMATS,
  escapeXml,
  exportPaymentRun,
  sanitizeSpreadsheetText,
} from "@/lib/payments/bank-export";
import { recordPaymentInstancePartial } from "@/lib/payments/engine";
import {
  approvePaymentRun,
  cancelPaymentRun,
  createPaymentRun,
  loadPayableRunCandidates,
  loadPaymentRuns,
  simulatePaymentRun14dLiquidity,
  submitPaymentRunForApproval,
} from "@/lib/payments/payment-runs";
import { cancelInstance, setInstanceAmount } from "@/lib/radar/engine";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ BIGINT KURUŞ, MOD-97 IBAN VE XML/CSV/XLSX AYRIŞTIRICI ORACLE'I (Plan §3)
 *    Uygulamanın `src/lib/**` aritmetik veya XML/CSV üretici fonksiyonlarını KULLANMAZ.
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_ZERO = BigInt(0);
const BI_NINETY_SEVEN = BigInt(97);
const BI_NINETY_EIGHT = BigInt(98);
const BI_HUNDRED = BigInt(100);

function oraParseKurus(raw: string | number): bigint {
  const s = typeof raw === "number" ? raw.toFixed(2) : raw.trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s;
  const [whole = "0", fracRaw = ""] = clean.split(".");
  if (!/^\d+$/.test(whole) || !/^\d{0,2}$/.test(fracRaw)) {
    throw new Error(`Oracle geçersiz kuruş biçimi: '${raw}'`);
  }
  const frac = `${fracRaw}00`.slice(0, 2);
  const mag = BigInt(whole) * BI_HUNDRED + BigInt(frac);
  return neg ? -mag : mag;
}

function oraFormatKurus(kurus: bigint): string {
  const neg = kurus < BI_ZERO;
  const abs = neg ? -kurus : kurus;
  const whole = abs / BI_HUNDRED;
  const frac = abs % BI_HUNDRED;
  return `${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`;
}

function oraKurusToNumber(kurus: bigint): number {
  return Number(oraFormatKurus(kurus));
}

/** Synthesizes a valid 26-char Turkish IBAN dynamically at runtime via pure `BigInt` ISO 7064 MOD-97. */
function oraMakeSyntheticTrIban(bankCode5: string, account17: string): string {
  const b5 = bankCode5.replace(/\D/g, "").padStart(5, "0").slice(0, 5);
  const a17 = account17.replace(/\D/g, "").padStart(17, "0").slice(0, 17);
  const bban = `${b5}${a17}`;
  // Rearranged: BBAN + "TR00" where T=29, R=27 -> "292700"
  const rearrangedNumeric = BigInt(`${bban}292700`);
  const check = BI_NINETY_EIGHT - (rearrangedNumeric % BI_NINETY_SEVEN);
  return `${"T"}${"R"}${check.toString().padStart(2, "0")}${bban}`;
}

function oraVerifyIbanMod97(rawIban: string): boolean {
  const cleaned = rawIban.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{1,30}$/.test(cleaned)) return false;
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);
  let digits = "";
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    digits += code >= 65 && code <= 90 ? String(code - 55) : ch;
  }
  return BigInt(digits) % BI_NINETY_SEVEN === BigInt(1);
}

function oraSimulate14dLiquidityKurus(params: {
  todayISO: string;
  plannedExecutionDate: string;
  openingAvailableKurus: bigint | null;
  minCashFloorKurus: bigint | null;
  runTotalKurus: bigint;
  selectedKeys: ReadonlySet<string>;
  forecastRows: ReadonlyArray<{
    flowDate: string;
    sourceKind: string;
    sourceId: string;
    amountSigned: string;
  }>;
}) {
  if (params.openingAvailableKurus === null) {
    return {
      preRunCash: null,
      postRunImmediateCash: null,
      projected14dMinCash: null,
      breachesCashFloor: false,
      unknownOpeningBalance: true,
    };
  }

  const addDays = (iso: string, d: number) =>
    new Date(Date.parse(`${iso}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);

  const postRunImmediateK = params.openingAvailableKurus - params.runTotalKurus;
  const windowEndExclusive = addDays(params.todayISO, 14);
  const effectiveExec =
    params.plannedExecutionDate < params.todayISO ? params.todayISO : params.plannedExecutionDate;
  const horizonEnd =
    effectiveExec >= windowEndExclusive ? addDays(effectiveExec, 1) : windowEndExclusive;

  const netByDay = new Map<string, bigint>();
  for (const r of params.forecastRows) {
    if (r.flowDate < params.todayISO || r.flowDate >= horizonEnd) continue;
    if (params.selectedKeys.has(`${r.sourceKind}:${r.sourceId}`)) continue;
    netByDay.set(r.flowDate, (netByDay.get(r.flowDate) ?? BI_ZERO) + oraParseKurus(r.amountSigned));
  }
  netByDay.set(effectiveExec, (netByDay.get(effectiveExec) ?? BI_ZERO) - params.runTotalKurus);

  let running = params.openingAvailableKurus;
  let minRunning: bigint | null = null;
  let cursor = params.todayISO;
  while (cursor < horizonEnd) {
    running += netByDay.get(cursor) ?? BI_ZERO;
    if (minRunning === null || running < minRunning) {
      minRunning = running;
    }
    cursor = addDays(cursor, 1);
  }

  const projectedMinK = minRunning ?? postRunImmediateK;
  const floorK = params.minCashFloorKurus ?? BI_ZERO;
  return {
    preRunCash: oraKurusToNumber(params.openingAvailableKurus),
    postRunImmediateCash: oraKurusToNumber(postRunImmediateK),
    projected14dMinCash: oraKurusToNumber(projectedMinK),
    breachesCashFloor: projectedMinK < floorK || postRunImmediateK < floorK,
    unknownOpeningBalance: false,
  };
}

function oraDecodeXmlText(encoded: string): string {
  // Decode `&amp;` LAST so `&amp;lt;` does not double-decode into `<`.
  return encoded
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

interface OraParsedPain001 {
  xmlns: string;
  grpMsgId: string;
  grpCreDtTm: string;
  grpNbOfTxs: number;
  grpCtrlSumKurus: bigint;
  grpCtrlSumRaw: string;
  initgPtyNm: string;
  pmtNbOfTxs: number;
  pmtCtrlSumKurus: bigint;
  pmtCtrlSumRaw: string;
  reqdExctnDt: string;
  debtorNm: string;
  debtorIban: string;
  debtorCcy: string;
  txs: Array<{
    endToEndId: string;
    ccy: string;
    amountRaw: string;
    amountKurus: bigint;
    creditorName: string;
    creditorIban: string;
    remittanceText: string;
  }>;
}

function oraParsePain001Xml(xmlBuf: Buffer): OraParsedPain001 {
  const xml = xmlBuf.toString("utf8");
  const extractOne = (block: string, tag: string): string => {
    const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(block);
    if (!m) throw new Error(`pain.001 oracle eksik etiket: <${tag}>`);
    return m[1]!;
  };

  const nsMatch = /<Document\s+xmlns="([^"]+)"/.exec(xml);
  if (!nsMatch) throw new Error("pain.001 oracle <Document xmlns=...> bulunamadı");

  const grpHdr = /<GrpHdr>([\s\S]*?)<\/GrpHdr>/.exec(xml)?.[1];
  const pmtInf = /<PmtInf>([\s\S]*?)<\/PmtInf>/.exec(xml)?.[1];
  if (!grpHdr || !pmtInf) throw new Error("pain.001 oracle GrpHdr veya PmtInf eksik");

  const pmtHeaderOnly = pmtInf.split("<CdtTrfTxInf>")[0]!;
  const initgBlk = /<InitgPty>([\s\S]*?)<\/InitgPty>/.exec(grpHdr)?.[1] ?? "";
  const dbtrBlk = /<Dbtr>([\s\S]*?)<\/Dbtr>/.exec(pmtHeaderOnly)?.[1] ?? "";
  const dbtrAcctBlk = /<DbtrAcct>([\s\S]*?)<\/DbtrAcct>/.exec(pmtHeaderOnly)?.[1] ?? "";

  const txMatches = [...pmtInf.matchAll(/<CdtTrfTxInf>([\s\S]*?)<\/CdtTrfTxInf>/g)];
  const txs = txMatches.map((m) => {
    const body = m[1]!;
    const amtMatch = /<InstdAmt\s+Ccy="([^"]+)">([^<]+)<\/InstdAmt>/.exec(body);
    if (!amtMatch) throw new Error("pain.001 oracle <InstdAmt> bulunamadı");
    const cdtrBlk = /<Cdtr>([\s\S]*?)<\/Cdtr>/.exec(body)?.[1] ?? "";
    const cdtrAcctBlk = /<CdtrAcct>([\s\S]*?)<\/CdtrAcct>/.exec(body)?.[1] ?? "";
    const rmtBlk = /<RmtInf>([\s\S]*?)<\/RmtInf>/.exec(body)?.[1] ?? "";

    // Verify no raw unescaped `<` or bare `&` existed inside text elements
    const rawNm = extractOne(cdtrBlk, "Nm");
    const rawUstrd = extractOne(rmtBlk, "Ustrd");
    if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(rawNm) || /&(?!(amp;|lt;|gt;|quot;|apos;))/.test(rawUstrd)) {
      throw new Error("pain.001 XML içinde kaçırılmamış '&' varlığı bulundu");
    }

    return {
      endToEndId: oraDecodeXmlText(extractOne(body, "EndToEndId")),
      ccy: oraDecodeXmlText(amtMatch[1]!),
      amountRaw: amtMatch[2]!,
      amountKurus: oraParseKurus(amtMatch[2]!),
      creditorName: oraDecodeXmlText(rawNm),
      creditorIban: oraDecodeXmlText(extractOne(cdtrAcctBlk, "IBAN")),
      remittanceText: oraDecodeXmlText(rawUstrd),
    };
  });

  const grpCtrlSumRaw = extractOne(grpHdr, "CtrlSum");
  const pmtCtrlSumRaw = extractOne(pmtHeaderOnly, "CtrlSum");

  return {
    xmlns: nsMatch[1]!,
    grpMsgId: oraDecodeXmlText(extractOne(grpHdr, "MsgId")),
    grpCreDtTm: oraDecodeXmlText(extractOne(grpHdr, "CreDtTm")),
    grpNbOfTxs: Number(extractOne(grpHdr, "NbOfTxs")),
    grpCtrlSumRaw,
    grpCtrlSumKurus: oraParseKurus(grpCtrlSumRaw),
    initgPtyNm: oraDecodeXmlText(extractOne(initgBlk, "Nm")),
    pmtNbOfTxs: Number(extractOne(pmtHeaderOnly, "NbOfTxs")),
    pmtCtrlSumRaw,
    pmtCtrlSumKurus: oraParseKurus(pmtCtrlSumRaw),
    reqdExctnDt: oraDecodeXmlText(extractOne(pmtHeaderOnly, "ReqdExctnDt")),
    debtorNm: oraDecodeXmlText(extractOne(dbtrBlk, "Nm")),
    debtorIban: oraDecodeXmlText(extractOne(dbtrAcctBlk, "IBAN")),
    debtorCcy: oraDecodeXmlText(extractOne(dbtrAcctBlk, "Ccy")),
    txs,
  };
}

/** Independent RFC-4180 CSV parser supporting UTF-8 BOM and quoted fields with `""` escapes. */
function oraParseRfc4180Csv(buf: Buffer): { hasUtf8Bom: boolean; headers: string[]; rows: string[][] } {
  const raw = buf.toString("utf8");
  const hasUtf8Bom = raw.startsWith("\uFEFF");
  const text = hasUtf8Bom ? raw.slice(1) : raw;

  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      records.push(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n") {
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  if (records.length === 0) {
    return { hasUtf8Bom, headers: [], rows: [] };
  }
  return { hasUtf8Bom, headers: records[0]!, rows: records.slice(1) };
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

/** Wraps a single PostgreSQL client switched into a real tier role (`SET LOCAL ROLE` + `app.user_id` + optional `app.current_legal_entity_id`) as a `Pool` using SAVEPOINTs. */
async function withRoleScopedPool<T>(
  ownerPool: Pool,
  opts: { role: AppRole; userId: string; legalEntityId?: string | null },
  fn: (scopedPool: Pool, rawClient: PoolClient) => Promise<T>,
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
                const sp = `sp_f32_${++spSeq}`;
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

    const result = await fn(scopedPool, client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) BELLEK-İÇİ SAF BİRİM KALKANLARI VE FND-08 (/api/payments/runs/[runId]/export) KAPI TESTLERİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F3.2 · Bellek-İçi Bağımsız BigInt Oracle, Eşik Kuralları, MOD-97 IBAN ve FND-08 Export API Kapısı", () => {
  it("MAS_REQUIRE_DISPOSABLE_DB_TEST=1 iken harcanabilir DB bağlantısı zorunludur", () => {
    if (REQUIRE_DISPOSABLE_DB) {
      expect(DISPOSABLE_DB_URL).not.toBeNull();
    }
  });

  it("100.000,00 TRY eşiği, BLANK != ZERO ve DEC-F04-02 fail-closed döviz kuralları kuruşu kuruşuna çalışır", () => {
    const tryThresholdRule: ApprovalRuleConfig = {
      code: "amount_over_100k",
      description: "100.000 TL ve üzeri",
      triggerKind: "amount_threshold",
      thresholdAmount: 100_000,
      currency: "TRY",
      appliesTo: ["invoices", "payment_instances", "payment_runs"],
      isActive: true,
    };

    // 99.999,99 TRY -> eşik altı
    expect(
      thresholdVerdict(tryThresholdRule, {
        subjectTable: "payment_instances",
        amount: "99999.99",
        currency: "TRY",
      }),
    ).toBe("not_met");
    expect(
      ruleFires(tryThresholdRule, {
        subjectTable: "payment_instances",
        amount: "99999.99",
        currency: "TRY",
      }),
    ).toBe(false);

    // Kayan nokta tuzağı: "99999.98" + "0.01" + "0.01" -> sumDecimal ile tam 100.000,00 TRY -> tetiklenir
    const exact100k = sumDecimal(["99999.98", "0.01", "0.01"]);
    expect(
      ruleFires(tryThresholdRule, {
        subjectTable: "payment_instances",
        amount: exact100k,
        currency: "TRY",
      }),
    ).toBe(true);

    // BLANK != ZERO: null tutar 0 varsayılmaz, amount_unknown döner
    expect(
      thresholdVerdict(tryThresholdRule, {
        subjectTable: "payment_instances",
        amount: null,
        currency: "TRY",
      }),
    ).toBe("amount_unknown");
    expect(
      ruleFires(tryThresholdRule, {
        subjectTable: "payment_instances",
        amount: null,
        currency: "TRY",
      }),
    ).toBe(false);

    // DEC-F04-02 fail-closed: yabancı para (USD/EUR) veya bilinmeyen para birimi eşiği atlayamaz, onay ister
    const usdInput = { subjectTable: "invoices", amount: "2500.00", currency: "USD" };
    expect(thresholdVerdict(tryThresholdRule, usdInput)).toBe("currency_mismatch");
    expect(ruleFires(tryThresholdRule, usdInput)).toBe(true);
    expect(explain(firingRules([tryThresholdRule], usdInput), usdInput)).toContain(
      "eşik TRY, kayıt USD",
    );
  });

  it("Bağımsız BigInt MOD-97 IBAN oracle'ı, XML varlık kaçışı ve CSV formül enjeksiyon kalkanı tam uyumludur", () => {
    const validGaranti = oraMakeSyntheticTrIban("00062", "00012345678901234");
    const validIsbank = oraMakeSyntheticTrIban("00064", "00098765432109876");

    expect(oraVerifyIbanMod97(validGaranti)).toBe(true);
    expect(isTurkishIban(validGaranti)).toBe(true);
    expect(isValidIbanChecksum(validGaranti)).toBe(true);
    expect(isValidIbanChecksum(validIsbank)).toBe(true);

    // Tek basamak bozulması ve 25/27 hane uzunluk ihlali
    const badCheck = `${validGaranti.slice(0, 2)}${validGaranti.slice(2, 4) === "98" ? "97" : "98"}${validGaranti.slice(4)}`;
    expect(oraVerifyIbanMod97(badCheck)).toBe(false);
    expect(isValidIbanChecksum(badCheck)).toBe(false);
    expect(isTurkishIban(validGaranti.slice(0, 25))).toBe(false);
    expect(isTurkishIban(`${validGaranti}0`)).toBe(false);

    // XML 1.0 kontrol karakteri temizliği + 5 özel varlık kaçışı
    expect(escapeXml("MAS\x00 & Öz <Çelik> \"A.Ş.\" 'Merkez'")).toBe(
      "MAS &amp; Öz &lt;Çelik&gt; &quot;A.Ş.&quot; &apos;Merkez&apos;",
    );

    // OWASP CSV/XLSX formül enjeksiyonu etkisizleştirmesi
    expect(sanitizeSpreadsheetText("=HYPERLINK(\"http://evil\")")).toBe("'=HYPERLINK(\"http://evil\")");
    expect(sanitizeSpreadsheetText("+SUM(B2:B9)")).toBe("'+SUM(B2:B9)");
    expect(sanitizeSpreadsheetText("-cmd|'/C notepad'!A1")).toBe("'-cmd|'/C notepad'!A1");
    expect(sanitizeSpreadsheetText("@IMPORTDATA(\"http://evil\")")).toBe("'@IMPORTDATA(\"http://evil\")");
    expect(sanitizeSpreadsheetText("Normal Tedarikçi Ödemesi")).toBe("Normal Tedarikçi Ödemesi");
  });

  it("FND-08: /api/payments/runs/[runId]/export rotası 401, 403 (mustChangePassword & rol), 400 INVALID_RUN_ID ve 400 INVALID_FORMAT kontrollerini 0 SQL sorgusuyla uygular", async () => {
    vi.resetModules();

    const getPoolSpy = vi.fn<() => Pool>(() => {
      throw new Error("Geçersiz/yetkisiz çağrıda getPool() çağrılmamalıydı!");
    });
    const requireApiSessionMock = vi.fn();
    const getRequestUserMock = vi.fn();

    vi.doMock("@/lib/db", () => ({
      getPool: getPoolSpy,
    }));
    vi.doMock("@/lib/auth", () => ({
      requireApiSession: requireApiSessionMock,
      getRequestUser: getRequestUserMock,
    }));

    try {
      const { GET } = await import("@/app/api/payments/runs/[runId]/export/route");
      const validUuid = "11111111-2222-4333-8444-555555555555";

      // 1) Oturumsuz çağrı -> 401 UNAUTHORIZED (0 SQL)
      requireApiSessionMock.mockResolvedValue(null);
      getRequestUserMock.mockResolvedValue(null);
      const res401 = await GET(
        new Request(`http://localhost:3000/api/payments/runs/${validUuid}/export`),
        { params: Promise.resolve({ runId: validUuid }) },
      );
      expect(res401.status).toBe(401);
      expect((await res401.json()).error.code).toBe("UNAUTHORIZED");

      // 2) mustChangePassword=true (gerçek auth.ts davranışı: requireApiSession null, getRequestUser mustChangePassword=true) -> 403 PASSWORD_CHANGE_REQUIRED (0 SQL)
      requireApiSessionMock.mockResolvedValue(null);
      getRequestUserMock.mockResolvedValue({
        id: validUuid,
        username: "forced-pw",
        displayName: "Parola Değişecek Operatör",
        role: "finance_manager",
        mustChangePassword: true,
      });
      const resPw1 = await GET(
        new Request(`http://localhost:3000/api/payments/runs/${validUuid}/export`),
        { params: Promise.resolve({ runId: validUuid }) },
      );
      expect(resPw1.status).toBe(403);
      expect((await resPw1.json()).error.code).toBe("PASSWORD_CHANGE_REQUIRED");

      // 2b) mustChangePassword=true doğrudan requireApiSession üzerinden gelse de -> 403 PASSWORD_CHANGE_REQUIRED
      requireApiSessionMock.mockResolvedValue({
        id: validUuid,
        username: "forced-pw-direct",
        displayName: "Parola Değişecek Admin",
        role: "admin",
        mustChangePassword: true,
      });
      const resPw2 = await GET(
        new Request(`http://localhost:3000/api/payments/runs/${validUuid}/export`),
        { params: Promise.resolve({ runId: validUuid }) },
      );
      expect(resPw2.status).toBe(403);
      expect((await resPw2.json()).error.code).toBe("PASSWORD_CHANGE_REQUIRED");

      // 3) viewer ve finance_approver rolleri -> 403 FORBIDDEN (0 SQL)
      for (const deniedRole of ["viewer", "finance_approver"] as const) {
        requireApiSessionMock.mockResolvedValue({
          id: validUuid,
          username: deniedRole,
          displayName: deniedRole,
          role: deniedRole,
          mustChangePassword: false,
        });
        const res403 = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${validUuid}/export`),
          { params: Promise.resolve({ runId: validUuid }) },
        );
        expect(res403.status).toBe(403);
        expect((await res403.json()).error.code).toBe("FORBIDDEN");
      }

      // 4) Yetkili rol ama bozuk runId -> 400 INVALID_RUN_ID (0 SQL)
      requireApiSessionMock.mockResolvedValue({
        id: validUuid,
        username: "cfo",
        displayName: "CFO",
        role: "finance_manager",
        mustChangePassword: false,
      });
      for (const badId of [
        "not-a-uuid",
        "12345",
        "00000000-0000-0000-0000-00000000000Z",
        "------------------------------------",
        "../secret",
        "",
      ]) {
        const resBadId = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${encodeURIComponent(badId || "x")}/export`),
          { params: Promise.resolve({ runId: badId }) },
        );
        expect(resBadId.status).toBe(400);
        expect((await resBadId.json()).error.code).toBe("INVALID_RUN_ID");
      }

      // 5) Yetkili rol + geçerli UUID ama geçersiz ?format=bogus -> 400 INVALID_FORMAT (0 SQL)
      for (const badFmt of ["bogus", "mt940", "pdf", "xml", "garanti_pdf"]) {
        const resBadFmt = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${validUuid}/export?format=${badFmt}`),
          { params: Promise.resolve({ runId: validUuid }) },
        );
        expect(resBadFmt.status).toBe(400);
        expect((await resBadFmt.json()).error.code).toBe("INVALID_FORMAT");
      }

      expect(getPoolSpy).toHaveBeenCalledTimes(0);
    } finally {
      vi.doUnmock("@/lib/db");
      vi.doUnmock("@/lib/auth");
      vi.resetModules();
    }
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) HARCANABİLİR POSTGRESQL 16 (DISPOSABLE_SYNTHETIC) UÇTAN UCA KABUL SÜİTİ
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F3.2 · Harcanabilir PostgreSQL 16 (DISPOSABLE_SYNTHETIC) Onay Matrisi, Çift Onay, Stale Güncelleme, 14g Simülasyon ve Banka İhracı",
  { timeout: 60_000 },
  () => {
    let pool: Pool;
    let usersByRole: Record<AppRole, string>;
    let hqEntityId: string;
    let subEntityId: string;

    const RESET_TABLES = [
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
      "bank_transaction_match_candidates",
      "bank_transactions",
      "bank_accounts",
      "cash_accounts",
      "invoice_allocations",
      "invoice_lines",
      "invoices",
      "ibans",
      "counterparty_profiles",
      "parties",
      "treasury_policies",
    ];

    async function wipeF32Tables(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("alter table public.management_journal_entries disable trigger user");
        await client.query("alter table public.management_journal_lines disable trigger user");
        await client.query("alter table public.cashflow_months disable trigger user");
        await client.query("alter table public.accounting_periods disable trigger user");
        await client.query("alter table public.invoices disable trigger user");
        await client.query("alter table public.parties disable trigger user");
        await client.query("alter table public.cash_accounts disable trigger user");
        await client.query("alter table public.payments disable trigger user");
        await client.query(
          `truncate ${RESET_TABLES.map((t) => `public.${t}`).join(", ")} cascade`,
        );
        await client.query("alter table public.payments enable trigger user");
        await client.query("alter table public.cash_accounts enable trigger user");
        await client.query("alter table public.parties enable trigger user");
        await client.query("alter table public.invoices enable trigger user");
        await client.query("alter table public.accounting_periods enable trigger user");
        await client.query("alter table public.cashflow_months enable trigger user");
        await client.query("alter table public.management_journal_lines enable trigger user");
        await client.query("alter table public.management_journal_entries enable trigger user");

        // Varsayılan yönetişim ve onay kurallarını deterministik başlangıç durumuna getir
        await client.query(
          `insert into public.approval_governance_settings
             (singleton_id, allow_single_operator_self_approval, min_justification_length)
           values (true, false, 10)
           on conflict (singleton_id) do update
             set allow_single_operator_self_approval = false,
                 min_justification_length = 10`,
        );
        await client.query(
          `update public.approval_rules
              set is_active = true, threshold_amount = 100000, currency = 'TRY'
            where code = 'amount_over_100k'`,
        );
        await client.query(
          `update public.approval_rules
              set is_active = true
            where code = 'new_iban_requires_approval'`,
        );
        await client.query(
          `update public.users set is_active = true where username like 'f32_%'`,
        );
        await client.query(
          `update public.users set is_active = false where username not like 'f32_%' and username <> 'system'`,
        );
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      assertDisposableTargetDb(undefined, "F3.2 approvals and bank export verification suite");

      pool = new Pool({ connectionString: DISPOSABLE_DB_URL!, max: 8 });
      const liveDb = await pool.query<{ d: string }>("select current_database() as d");
      expect(isDisposableDatabaseName(liveDb.rows[0]!.d)).toBe(true);

      // Tüzel kişilikleri hazırla (MAS-HQ varsayılan + MAS-SUB-B ikincil tüzel kişilik)
      const hqRes = await pool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      if (hqRes.rowCount === 1) {
        hqEntityId = hqRes.rows[0]!.id;
      } else {
        hqEntityId = (
          await pool.query<{ id: string }>(
            `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
             values ('MAS-HQ', 'MAS Makina A.Ş.', '6120000001', 'TRY', true, true)
             returning id::text as id`,
          )
        ).rows[0]!.id;
      }

      subEntityId = (
        await pool.query<{ id: string }>(
          `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
           values ('MAS-SUB-B', 'MAS İkincil Sanayi A.Ş.', '6120000099', 'TRY', false, true)
           on conflict (code) do update set is_active = true
           returning id::text as id`,
        )
      ).rows[0]!.id;

      // 5 uygulama rolünün tamamı için gerçek kullanıcılar
      const map = {} as Record<AppRole, string>;
      for (const role of APP_ROLES) {
        const uname = `f32_${role}`;
        const uRes = await pool.query<{ id: string }>(
          `insert into public.users (username, display_name, password_hash, role, is_active, must_change_password)
           values ($1, $2, 'argon2-synthetic-hash-not-a-secret', $3, true, false)
           on conflict (username) do update
             set role = excluded.role, is_active = true, must_change_password = false
           returning id::text as id`,
          [uname, `F3.2 ${role}`, role],
        );
        map[role] = uRes.rows[0]!.id;
      }
      usersByRole = map;
      await wipeF32Tables();
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    afterAll(async () => {
      await pool?.end();
    });

    it("1. 5-Rol × Durum Geçiş Matrisi, RLS İzolasyonu ve /data/approvals Ekran/Kural Yönetişimi eksiksiz çalışır", async () => {
      await wipeF32Tables();

      // Rota görünürlüğü matrisi: viewer ve finance_operator /data/approvals göremez; approver, manager, admin görür
      expect(canSeeRoute("viewer", "/data/approvals")).toBe(false);
      expect(canSeeRoute("finance_operator", "/data/approvals")).toBe(false);
      expect(canSeeRoute("finance_approver", "/data/approvals")).toBe(true);
      expect(canSeeRoute("finance_manager", "/data/approvals")).toBe(true);
      expect(canSeeRoute("admin", "/data/approvals")).toBe(true);

      // Banka ihracı tablo yetki matrisi: viewer ve finance_approver ihraç edemez; operator, manager, admin edebilir
      expect(can("viewer", "payment_runs", "update")).toBe(false);
      expect(can("finance_approver", "payment_runs", "update")).toBe(false);
      expect(can("finance_operator", "payment_runs", "update")).toBe(true);
      expect(can("finance_manager", "payment_runs", "update")).toBe(true);
      expect(can("admin", "payment_runs", "update")).toBe(true);

      // Operatör cari + >= 100.000 TRY alış faturası oluşturur -> otomatik onay talebi doğar
      const { partyId: vendorId } = await withRoleScopedPool(
        pool,
        { role: "finance_manager", userId: usersByRole.finance_manager, legalEntityId: hqEntityId },
        (scopedPool) =>
          createCounterparty(
            scopedPool,
            { name: "F3.2 Rol Matrisi Tedarikçi A.Ş.", partyType: "vendor", taxNumber: "3216549870" },
            usersByRole.finance_manager,
          ),
      );

      // Yeni cari kuralı tetiklenmişse onaylayıcı onaylasın
      const partyApp = await pool.query<{ id: string }>(
        `select id::text as id from public.approvals where subject_table = 'parties' and subject_id = $1 and status = 'pending'`,
        [vendorId],
      );
      if (partyApp.rowCount === 1) {
        await withRoleScopedPool(
          pool,
          { role: "finance_approver", userId: usersByRole.finance_approver, legalEntityId: hqEntityId },
          (scopedPool) =>
            decideApproval(
              scopedPool,
              { approvalId: partyApp.rows[0]!.id, decision: "approved", note: "Cari onaylandı" },
              usersByRole.finance_approver,
            ),
        );
      }

      const { invoiceId } = await withRoleScopedPool(
        pool,
        { role: "finance_operator", userId: usersByRole.finance_operator, legalEntityId: hqEntityId },
        async (scopedPool) => {
          const created = await createInvoice(
            scopedPool,
            {
              direction: "purchase",
              invoiceNo: "F32-MAT-150K",
              partyId: vendorId,
              issueDate: "2026-11-10",
              dueDate: "2026-11-25",
              currency: "TRY",
              lines: [{ description: "CNC Hidrolik Ünite", quantity: 1, unitPrice: 150_000, taxRate: 0 }],
            },
            usersByRole.finance_operator,
          );
          await changeInvoiceStatus(scopedPool, { invoiceId: created.invoiceId, status: "open" }, usersByRole.finance_operator);
          return created;
        },
      );

      const invApprovalId = (
        await pool.query<{ approval_id: string }>(
          `select approval_id::text as approval_id from public.invoices where id = $1`,
          [invoiceId],
        )
      ).rows[0]!.approval_id;
      expect(invApprovalId).toBeTruthy();

      // viewer ve finance_operator onay kararı VEREMEZ (hem motor kapısı hem PG RLS, 0 mutasyon)
      for (const deniedRole of ["viewer", "finance_operator"] as const) {
        await expect(
          withRoleScopedPool(
            pool,
            { role: deniedRole, userId: usersByRole[deniedRole], legalEntityId: hqEntityId },
            (scopedPool) =>
              decideApproval(
                scopedPool,
                { approvalId: invApprovalId, decision: "approved", note: "Yetkisiz onay" },
                usersByRole[deniedRole],
              ),
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }

      // Owner pool üzerinde doğrudan çağrılsa dahi finance_operator ve viewer FORBIDDEN alır!
      await expect(
        decideApproval(
          pool,
          { approvalId: invApprovalId, decision: "approved", note: "Owner pool operatör denemesi" },
          usersByRole.finance_operator,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // finance_manager dahi onay kuralı eşiğini değiştiremez (yalnız admin değiştirebilir)
      await expect(
        withRoleScopedPool(
          pool,
          { role: "finance_manager", userId: usersByRole.finance_manager, legalEntityId: hqEntityId },
          (scopedPool) =>
            upsertApprovalRule(
              scopedPool,
              {
                code: "manager_tamper_rule",
                description: "Yetkisiz kural",
                triggerKind: "amount_threshold",
                thresholdAmount: 999_999_999,
                currency: "TRY",
                appliesTo: ["invoices"],
              },
              usersByRole.finance_manager,
            ),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Tam durum geçiş döngüsü: pending -> reworked (finance_approver) -> resubmit -> pending -> approved (finance_manager)
      await withRoleScopedPool(
        pool,
        { role: "finance_approver", userId: usersByRole.finance_approver, legalEntityId: hqEntityId },
        (scopedPool) =>
          decideApproval(
            scopedPool,
            { approvalId: invApprovalId, decision: "reworked", note: "İrsaliye numarası eklensin" },
            usersByRole.finance_approver,
          ),
      );

      // Revizyondaki kayıt tekrar revizyona gönderilemez (CONFLICT)
      await expect(
        decideApproval(
          pool,
          { approvalId: invApprovalId, decision: "reworked", note: "Çift revizyon" },
          usersByRole.finance_approver,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Yeniden onaya gönderim (reworked -> pending)
      await withRoleScopedPool(
        pool,
        { role: "finance_manager", userId: usersByRole.finance_manager, legalEntityId: hqEntityId },
        (scopedPool) =>
          resubmitApproval(
            scopedPool,
            { approvalId: invApprovalId, note: "İrsaliye eklendi, yeniden onaya sunuldu" },
            usersByRole.finance_manager,
          ),
      );

      // /data/approvals RSC ekranı render doğrulaması (tests/interaction/manifest.ts etiket korunumu)
      vi.resetModules();
      vi.doMock("@/lib/authz/route-guard", () => ({
        requireRouteAccess: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/auth", () => ({
        getCurrentUser: vi.fn(async () => ({
          id: usersByRole.admin,
          username: "f32_admin",
          displayName: "F3.2 admin",
          role: "admin",
        })),
      }));
      vi.doMock("@/lib/db", () => ({
        getPool: () => pool,
      }));
      try {
        const { default: ApprovalsPage } = await import("@/app/(dashboard)/data/approvals/page");
        const html = renderToStaticMarkup(
          await ApprovalsPage({ searchParams: Promise.resolve({}) }),
        );
        expect(html).toContain("Onay Kuyruğu &amp; 4-Göz Yönetişimi");
        expect(html).toContain("Politikayı kaydet");
        expect(html).toContain("Onayla");
        expect(html).toContain("Reddet");
        expect(html).toContain("Revizyon");
        expect(html).toContain("Kural ekle");
        expect(html).toContain("Eşiği kaydet");
        expect(html).toContain("F32-MAT-150K");
      } finally {
        vi.doUnmock("@/lib/authz/route-guard");
        vi.doUnmock("@/lib/auth");
        vi.doUnmock("@/lib/db");
        vi.resetModules();
      }

      // finance_manager onaylar (maker = finance_operator <> checker = finance_manager)
      await withRoleScopedPool(
        pool,
        { role: "finance_manager", userId: usersByRole.finance_manager, legalEntityId: hqEntityId },
        (scopedPool) =>
          decideApproval(
            scopedPool,
            { approvalId: invApprovalId, decision: "approved", note: "İrsaliye ve sözleşme mutabık" },
            usersByRole.finance_manager,
          ),
      );

      // Terminal durum koruması: onaylanmış kayıt tekrar reddedilemez
      await expect(
        decideApproval(
          pool,
          { approvalId: invApprovalId, decision: "rejected", note: "Geri alma denemesi" },
          usersByRole.admin,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const counts = await loadApprovalCounts(pool);
      expect(counts.approved).toBeGreaterThanOrEqual(1);
      const steps = await pool.query<{ cnt: number }>(
        `select count(*)::int as cnt from public.approval_steps where approval_id = $1`,
        [invApprovalId],
      );
      // requested -> reworked -> resubmitted -> approved = 4 append-only adım
      expect(steps.rows[0]!.cnt).toBe(4);

      // Admin kural ekleme ve aç/kapat (toggleApprovalRule)
      const { ruleId } = await withRoleScopedPool(
        pool,
        { role: "admin", userId: usersByRole.admin, legalEntityId: hqEntityId },
        (scopedPool) =>
          upsertApprovalRule(
            scopedPool,
            {
              code: "f32_custom_usd_rule",
              description: "25.000 USD ve üzeri",
              triggerKind: "amount_threshold",
              thresholdAmount: 25_000,
              currency: "USD",
              appliesTo: ["invoices"],
              isActive: true,
            },
            usersByRole.admin,
          ),
      );
      await withRoleScopedPool(
        pool,
        { role: "admin", userId: usersByRole.admin, legalEntityId: hqEntityId },
        (scopedPool) => toggleApprovalRule(scopedPool, ruleId, false, usersByRole.admin),
      );
      const toggled = await pool.query<{ is_active: boolean }>(
        `select is_active from public.approval_rules where id = $1`,
        [ruleId],
      );
      expect(toggled.rows[0]!.is_active).toBe(false);
    });

    it("2. Çift Onay (Eşzamanlı Yarış SELECT ... FOR UPDATE), Maker==Checker Reddi ve DEC-F04-08 Kontrollü Tek-Operatör Admin Öz-Onayı doğrulanır", async () => {
      await wipeF32Tables();

      const debtorIban = oraMakeSyntheticTrIban("00062", "00011122233344455");
      const vendorIban = oraMakeSyntheticTrIban("00064", "00055566677788899");

      const sourceBankId = (
        await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F3.2 Ana TRY Hesabı', 'bank_account', 'TRY', 600000.00, true, $1)
           returning id::text as id`,
          [hqEntityId],
        )
      ).rows[0]!.id;
      await upsertBankAccount(
        pool,
        { cashAccountId: sourceBankId, iban: debtorIban, bankName: "Garanti BBVA", swiftBic: "TGBATRISXXX" },
        usersByRole.finance_manager,
      );

      const vendorId = (
        await pool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type, approval_status)
           values ('F3.2 Yarış Tedarikçi Ltd.', 'f3.2 yarış tedarikçi ltd.', 'vendor', 'approved')
           returning id::text as id`,
        )
      ).rows[0]!.id;
      await pool.query(
        `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status, verified_by, verified_at)
         values ($1, $2, 'TRY', true, true, 'approved', $3, now())`,
        [vendorId, vendorIban, usersByRole.finance_approver],
      );

      // A) >= 2 aktif onaycı varken (approver + manager + admin = 3):
      //    - Tek operatör öz-onay politikası açılamaz (FORBIDDEN)
      //    - Admin dahil hiç kimse kendi talebini veya kendi ödeme paketini onaylayamaz
      await expect(
        updateApprovalGovernanceSettings(
          pool,
          { allowSingleOperatorSelfApproval: true, minJustificationLength: 12 },
          usersByRole.admin,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const invRace1 = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-RACE-INV-1', $1, '2026-11-10', '2026-11-20', 'TRY', 40000.00, 0, 40000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;

      const runRace1 = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-20",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invRace1 }],
        },
        usersByRole.admin,
        "2026-11-10",
      );
      const subRace1 = await submitPaymentRunForApproval(
        pool,
        { runId: runRace1.runId },
        usersByRole.admin,
      );

      // 3 aktif onaycı varken admin kendi paketini NE decideApproval NE approvePaymentRun ile onaylayabilir
      await expect(
        decideApproval(
          pool,
          {
            approvalId: subRace1.approvalId,
            decision: "approved",
            justification: "Çoklu onaycı varken admin öz-onay denemesi reddedilmeli",
          },
          usersByRole.admin,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        approvePaymentRun(
          pool,
          {
            runId: runRace1.runId,
            justification: "Çoklu onaycı varken admin approvePaymentRun öz-onay denemesi",
          },
          usersByRole.admin,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // B) EŞZAMANLI ÇİFT ONAY YARIŞI 1: İki farklı onaycı (approver + manager) aynı anda `decideApproval` çağırır
      const auditBeforeRace1 = Number(
        (
          await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where action = 'decide_approval' and entity_id = $1`,
            [subRace1.approvalId],
          )
        ).rows[0]!.n,
      );

      const race1Outcomes = await Promise.allSettled([
        decideApproval(
          pool,
          { approvalId: subRace1.approvalId, decision: "approved", note: "Onaycı 1 eşzamanlı onay" },
          usersByRole.finance_approver,
        ),
        decideApproval(
          pool,
          { approvalId: subRace1.approvalId, decision: "approved", note: "Onaycı 2 eşzamanlı onay" },
          usersByRole.finance_manager,
        ),
      ]);

      expect(race1Outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      const race1Rejected = race1Outcomes.filter(
        (o): o is PromiseRejectedResult => o.status === "rejected",
      );
      expect(race1Rejected).toHaveLength(1);
      expect(race1Rejected[0]!.reason).toMatchObject({ code: "CONFLICT" });

      const auditAfterRace1 = Number(
        (
          await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where action = 'decide_approval' and entity_id = $1`,
            [subRace1.approvalId],
          )
        ).rows[0]!.n,
      );
      expect(auditAfterRace1 - auditBeforeRace1).toBe(1);

      // C) EŞZAMANLI ÇİFT ONAY YARIŞI 2: İki farklı onaycı aynı anda `approvePaymentRun` çağırır
      const invRace2 = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-RACE-INV-2', $1, '2026-11-10', '2026-11-21', 'TRY', 55000.00, 0, 55000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;
      const runRace2 = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-21",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invRace2 }],
        },
        usersByRole.finance_operator,
        "2026-11-10",
      );
      await submitPaymentRunForApproval(pool, { runId: runRace2.runId }, usersByRole.finance_operator);

      const race2Outcomes = await Promise.allSettled([
        approvePaymentRun(
          pool,
          { runId: runRace2.runId, note: "Onaycı 1 paket onayı" },
          usersByRole.finance_approver,
        ),
        approvePaymentRun(
          pool,
          { runId: runRace2.runId, note: "Onaycı 2 paket onayı" },
          usersByRole.finance_manager,
        ),
      ]);
      expect(race2Outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      expect(race2Outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);

      const approveAuditCount = Number(
        (
          await pool.query<{ n: number }>(
            `select count(*)::int as n from public.audit_logs where action = 'approve_payment_run' and entity_id = $1`,
            [runRace2.runId],
          )
        ).rows[0]!.n,
      );
      expect(approveAuditCount).toBe(1);

      // D) DEC-F04-08 KONTROLLÜ TEK-OPERATÖR ADMİN ÖZ-ONAY İSTİSNASI (activeApproverCount === 1)
      await pool.query(
        `update public.users set is_active = false where id = any($1::uuid[])`,
        [[usersByRole.finance_approver, usersByRole.finance_manager]],
      );

      const invSolo = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-SOLO-INV', $1, '2026-11-10', '2026-11-22', 'TRY', 75000.00, 0, 75000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;
      const runSolo = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-22",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invSolo }],
        },
        usersByRole.admin,
        "2026-11-10",
      );
      await submitPaymentRunForApproval(pool, { runId: runSolo.runId }, usersByRole.admin);

      // Politika kapalıyken (allowSingleOperatorSelfApproval = false) admin öz-onayı FORBIDDEN alır
      await expect(
        approvePaymentRun(
          pool,
          {
            runId: runSolo.runId,
            justification: "Politika kapalıyken uzun gerekçe yazılsa bile reddedilmeli.",
          },
          usersByRole.admin,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Admin politikayı minJustificationLength = 18 ile açar (activeApproverCount === 1 olduğu için izinli)
      await withRoleScopedPool(
        pool,
        { role: "admin", userId: usersByRole.admin, legalEntityId: hqEntityId },
        (scopedPool) =>
          updateApprovalGovernanceSettings(
            scopedPool,
            { allowSingleOperatorSelfApproval: true, minJustificationLength: 18 },
            usersByRole.admin,
          ),
      );

      // Kısa gerekçe (< 18 krk) -> VALIDATION hatası
      await expect(
        approvePaymentRun(
          pool,
          { runId: runSolo.runId, justification: "Çok kısa not" },
          usersByRole.admin,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });

      // Geçerli gerekçe + gerçek mas_radar_admin RLS rolü altında öz-onay -> PASS + audit_logs izi!
      const justificationText =
        "Şirkette tek aktif yönetici olarak kritik tedarikçi ödemesini onaylıyorum.";
      const soloRes = await withRoleScopedPool(
        pool,
        { role: "admin", userId: usersByRole.admin, legalEntityId: hqEntityId },
        (scopedPool) =>
          approvePaymentRun(
            scopedPool,
            { runId: runSolo.runId, justification: justificationText },
            usersByRole.admin,
          ),
      );
      expect(soloRes).toEqual({
        runId: runSolo.runId,
        status: "approved",
        selfApprovedOverride: true,
      });

      const soloDbRow = (
        await pool.query<{
          status: string;
          self_approved_override: boolean;
          self_approval_justification: string;
        }>(
          `select status, self_approved_override, self_approval_justification
             from public.payment_runs where id = $1`,
          [runSolo.runId],
        )
      ).rows[0]!;
      expect(soloDbRow.status).toBe("approved");
      expect(soloDbRow.self_approved_override).toBe(true);
      expect(soloDbRow.self_approval_justification).toBe(justificationText);

      const queueRows = await loadApprovalQueue(pool, { status: "approved" });
      const soloQueueHit = queueRows.find((q) => q.subjectId === runSolo.runId);
      expect(soloQueueHit?.selfApprovedOverride).toBe(true);
      expect(soloQueueHit?.selfApprovalJustification).toBe(justificationText);

      // evaluateSelfApprovalEligibility birim doğrulaması
      const clientCheck = await pool.connect();
      try {
        const elig = await evaluateSelfApprovalEligibility(
          clientCheck,
          usersByRole.admin,
          justificationText,
        );
        expect(elig.allowed).toBe(true);
        expect(elig.activeApproverCount).toBe(1);
      } finally {
        clientCheck.release();
      }
    });

    it("3. Stale Güncelleme & Dönem Kilidi Senaryoları: Kısmi ödeme, tam ödeme/iptal, tutar değişimi, IBAN iptali/silinmesi ve kilitli dönem tutarsız onay/ihracı engeller", async () => {
      await wipeF32Tables();

      const debtorIban = oraMakeSyntheticTrIban("00062", "00022233344455566");
      const vendorIban = oraMakeSyntheticTrIban("00046", "00077788899900011");

      const sourceBankId = (
        await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F3.2 Stale Test Banka', 'bank_account', 'TRY', 800000.00, true, $1)
           returning id::text as id`,
          [hqEntityId],
        )
      ).rows[0]!.id;
      await upsertBankAccount(
        pool,
        { cashAccountId: sourceBankId, iban: debtorIban, bankName: "Garanti BBVA", swiftBic: "TGBATRISXXX" },
        usersByRole.finance_manager,
      );

      const vendorId = (
        await pool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type, approval_status)
           values ('F3.2 Stale Tedarikçi A.Ş.', 'f3.2 stale tedarikçi a.ş.', 'vendor', 'approved')
           returning id::text as id`,
        )
      ).rows[0]!.id;
      const ibanId = (
        await pool.query<{ id: string }>(
          `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status, verified_by, verified_at)
           values ($1, $2, 'TRY', true, true, 'approved', $3, now())
           returning id::text as id`,
          [vendorId, vendorIban, usersByRole.finance_approver],
        )
      ).rows[0]!.id;

      // ── SENARYO 3A: 30.000 TRY payment_instance pakete alındıktan sonra ONAY ÖNCESİ 12.000 TRY kısmi ödenirse (kalan 18.000 < 30.000) ──
      const payTemplateId = (
        await pool.query<{ id: string }>(
          `insert into public.payments (name, recurrence_type, default_amount, currency, due_date, direction, status, provider_party_id, legal_entity_id)
           values ('F3.2 Fabrika Kira', 'one_off', 30000.00, 'TRY', '2026-11-18', 'outflow', 'active', $1, $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;
      const piStalePartialId = (
        await pool.query<{ id: string }>(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, amount_status, status, direction, legal_entity_id)
           values ($1, '2026-11-01', '2026-11-18', 30000.00, 'TRY', 'known', 'unpaid', 'outflow', $2)
           returning id::text as id`,
          [payTemplateId, hqEntityId],
        )
      ).rows[0]!.id;

      const runPartialStale = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-18",
          currency: "TRY",
          items: [{ targetType: "payment_instance", targetId: piStalePartialId }],
        },
        usersByRole.finance_operator,
        "2026-11-10",
      );
      const subPartialStale = await submitPaymentRunForApproval(
        pool,
        { runId: runPartialStale.runId },
        usersByRole.finance_operator,
      );

      // F3.1 kısmi ödeme motoruyla 12.000 TRY ödenir -> kalan açık tutar 18.000 TRY (< 30.000 TRY paket kalemi!)
      await recordPaymentInstancePartial(
        pool,
        piStalePartialId,
        12_000,
        usersByRole.finance_operator,
        { cashAccountId: sourceBankId, settledDateISO: "2026-11-10" },
      );

      // Hem approvePaymentRun hem decideApproval fazla ödemeyi CONFLICT ile reddetmelidir!
      await expect(
        approvePaymentRun(
          pool,
          { runId: runPartialStale.runId, note: "Stale kısmi ödeme onayı denemesi" },
          usersByRole.finance_approver,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("18000.00"),
      });

      await expect(
        decideApproval(
          pool,
          { approvalId: subPartialStale.approvalId, decision: "approved", note: "Stale kuyruk onayı" },
          usersByRole.finance_manager,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("18000.00"),
      });

      await cancelPaymentRun(
        pool,
        { runId: runPartialStale.runId, reason: "Kısmi ödeme nedeniyle yenilenecek" },
        usersByRole.finance_operator,
      );

      // ── SENARYO 3B: Paket ONAYLANDIKTAN SONRA ve İHRAÇ ÖNCESİ faturaya kısmi ödeme / iptal gelirse ihracat engellenir ──
      const invStaleExportId = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-STALE-EXP-40K', $1, '2026-11-10', '2026-11-19', 'TRY', 40000.00, 0, 40000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;

      const runExportStale = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-19",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invStaleExportId }],
        },
        usersByRole.finance_operator,
        "2026-11-10",
      );
      await submitPaymentRunForApproval(
        pool,
        { runId: runExportStale.runId },
        usersByRole.finance_operator,
      );
      await approvePaymentRun(
        pool,
        { runId: runExportStale.runId, note: "Fatura açıkken onaylandı" },
        usersByRole.finance_approver,
      );

      // İhraçtan hemen önce faturaya 15.000 TRY manuel ödeme işlenir (kalan 25.000 TRY < 40.000 TRY)
      await recordInvoicePayment(
        pool,
        { invoiceId: invStaleExportId, amount: 15_000, cashAccountId: sourceBankId },
        usersByRole.finance_operator,
      );

      await expect(
        exportPaymentRun(
          pool,
          { runId: runExportStale.runId, format: "pain001" },
          usersByRole.finance_manager,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("25000.00"),
      });

      // Fatura tamamen iptal edilirse de ihracat CONFLICT ile reddedilir
      await cancelPaymentRun(
        pool,
        { runId: runExportStale.runId, reason: "Fatura kısmi ödendi" },
        usersByRole.finance_operator,
      );

      const invCancelStaleId = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-STALE-CANCEL-20K', $1, '2026-11-10', '2026-11-19', 'TRY', 20000.00, 0, 20000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;
      const runCancelStale = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-19",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invCancelStaleId }],
        },
        usersByRole.finance_operator,
        "2026-11-10",
      );
      await submitPaymentRunForApproval(pool, { runId: runCancelStale.runId }, usersByRole.finance_operator);
      await approvePaymentRun(pool, { runId: runCancelStale.runId }, usersByRole.finance_approver);
      await cancelInvoice(
        pool,
        { invoiceId: invCancelStaleId, reason: "Tedarikçi iade faturası kesti" },
        usersByRole.finance_manager,
      );

      await expect(
        exportPaymentRun(
          pool,
          { runId: runCancelStale.runId, format: "isbank_csv" },
          usersByRole.finance_manager,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("cancelled"),
      });
      await cancelPaymentRun(
        pool,
        { runId: runCancelStale.runId, reason: "İptal edilen fatura" },
        usersByRole.finance_operator,
      );

      // ── SENARYO 3C: Ödeme kalemi tutarı YUKARI değiştirilirse (25.000 -> 35.000 TRY) veya iptal edilirse ──
      const piUpwardId = (
        await pool.query<{ id: string }>(
          `insert into public.payment_instances (payment_id, instance_month, due_date, amount, currency, amount_status, status, direction, legal_entity_id)
           values ($1, '2026-12-01', '2026-12-18', 25000.00, 'TRY', 'known', 'unpaid', 'outflow', $2)
           returning id::text as id`,
          [payTemplateId, hqEntityId],
        )
      ).rows[0]!.id;
      const runUpward = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-12-18",
          currency: "TRY",
          items: [{ targetType: "payment_instance", targetId: piUpwardId }],
        },
        usersByRole.finance_operator,
        "2026-11-10",
      );
      await submitPaymentRunForApproval(pool, { runId: runUpward.runId }, usersByRole.finance_operator);

      // Tutar 25.000 -> 35.000 TRY olarak değiştirilir
      await setInstanceAmount(pool, piUpwardId, 35_000, usersByRole.finance_operator);

      await expect(
        approvePaymentRun(pool, { runId: runUpward.runId }, usersByRole.finance_approver),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("35000.00"),
      });

      // Kalem iptal edilirse de reddedilir
      await cancelInstance(pool, piUpwardId, "Hizmet iptali", usersByRole.finance_operator);
      await expect(
        approvePaymentRun(pool, { runId: runUpward.runId }, usersByRole.finance_approver),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("cancelled"),
      });
      await cancelPaymentRun(
        pool,
        { runId: runUpward.runId, reason: "Kalem tutarı/durumu değişti" },
        usersByRole.finance_operator,
      );

      // ── SENARYO 3D: Karşı taraf IBAN'ı onay sonrası pasife alınırsa veya silinirse (ON DELETE SET NULL) BEC kalkanı ihracı durdurur ──
      const invIbanRevokeId = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-IBAN-REVOKE-30K', $1, '2026-11-10', '2026-11-24', 'TRY', 30000.00, 0, 30000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;
      const runIbanRevoke = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-11-24",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invIbanRevokeId }],
        },
        usersByRole.finance_operator,
        "2026-11-10",
      );
      await submitPaymentRunForApproval(pool, { runId: runIbanRevoke.runId }, usersByRole.finance_operator);
      await approvePaymentRun(pool, { runId: runIbanRevoke.runId }, usersByRole.finance_approver);

      // 1) IBAN pasife alınır -> ihracat FORBIDDEN (BEC Kalkanı)
      await pool.query(`update public.ibans set is_active = false where id = $1`, [ibanId]);
      await expect(
        exportPaymentRun(pool, { runId: runIbanRevoke.runId, format: "pain001" }, usersByRole.finance_manager),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 2) IBAN kaydı tamamen silinir (pri.iban_id -> NULL olur, ama pri.party_id dolu!) -> ihracat FORBIDDEN!
      await pool.query(`delete from public.ibans where id = $1`, [ibanId]);
      await expect(
        exportPaymentRun(pool, { runId: runIbanRevoke.runId, format: "pain001" }, usersByRole.finance_manager),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await cancelPaymentRun(
        pool,
        { runId: runIbanRevoke.runId, reason: "IBAN iptal edildi" },
        usersByRole.finance_operator,
      );

      // Yeni onaylı IBAN ekle ve dönem kilidi testine geç
      const freshVendorIban = oraMakeSyntheticTrIban("00067", "00033344455566677");
      await pool.query(
        `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status, verified_by, verified_at)
         values ($1, $2, 'TRY', true, true, 'approved', $3, now())`,
        [vendorId, freshVendorIban, usersByRole.finance_approver],
      );

      // ── SENARYO 3E: Dönem Kilidi (2026-09 kilitlendiğinde onay, ihracat ve yeni paket oluşturma reddedilir) ──
      const invLockPeriodId = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-PERIOD-LOCK-22K', $1, '2026-09-05', '2026-09-20', 'TRY', 22000.00, 0, 22000.00, 'open', 'not_required', $2)
           returning id::text as id`,
          [vendorId, hqEntityId],
        )
      ).rows[0]!.id;

      // 2026-09 henüz açıkken paket oluşturulup onaya sunulur
      const runPeriodLock = await createPaymentRun(
        pool,
        {
          sourceBankAccountId: sourceBankId,
          plannedExecutionDate: "2026-09-20",
          currency: "TRY",
          items: [{ targetType: "invoice", targetId: invLockPeriodId }],
        },
        usersByRole.finance_operator,
        "2026-09-10",
      );
      await submitPaymentRunForApproval(
        pool,
        { runId: runPeriodLock.runId },
        usersByRole.finance_operator,
      );

      // Finans yöneticisi 2026-09 dönemini kilitler
      await pool.query(
        `insert into public.cashflow_months
           (month_start, opening_balance, projected_income, projected_expense, monthly_delta, closing_balance, status)
         values ('2026-09-01', 500000, 100000, 50000, 50000, 550000, 'reviewed')`,
      );
      await lockCashflowPeriod(
        pool,
        { monthId: "2026-09", allowWarnings: true, notes: "Eylül 2026 kapanışı" },
        { id: usersByRole.finance_manager, role: "finance_manager" },
      );

      // Kilitli dönemde bekleyen paket ONAYLANAMAZ -> PERIOD_LOCKED_USER_MESSAGE
      await expect(
        approvePaymentRun(pool, { runId: runPeriodLock.runId }, usersByRole.finance_approver),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: PERIOD_LOCKED_USER_MESSAGE,
      });

      // Kilitli döneme yeni paket OLUŞTURULAMAZ -> PERIOD_LOCKED_USER_MESSAGE
      await cancelPaymentRun(
        pool,
        { runId: runPeriodLock.runId, reason: "Eylül kapandı, açık aya taşınacak" },
        usersByRole.finance_operator,
      );
      await expect(
        createPaymentRun(
          pool,
          {
            sourceBankAccountId: sourceBankId,
            plannedExecutionDate: "2026-09-25",
            currency: "TRY",
            items: [{ targetType: "invoice", targetId: invLockPeriodId }],
          },
          usersByRole.finance_operator,
          "2026-09-10",
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: PERIOD_LOCKED_USER_MESSAGE,
      });
    });

    it("4. FIN-03 Null-Duyarlı 14 Günlük Asgari Kasa Tamponu Simülasyonu bağımsız BigInt yörünge oracle'ı ile birebir eşleşir", async () => {
      await wipeF32Tables();

      const bankIban1 = oraMakeSyntheticTrIban("00062", "00060070080090010");
      const bankIban2 = oraMakeSyntheticTrIban("00064", "00060070080090020");

      // 1) FIN-03 eksik açılış (opening_balance = NULL) -> preRunCash = null, projected14dMinCash = null (ASLA 0 değil!)
      const knownCashId = (
        await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F3.2 Bilinen Banka', 'bank_account', 'TRY', 500000.00, true, $1)
           returning id::text as id`,
          [hqEntityId],
        )
      ).rows[0]!.id;
      await upsertBankAccount(pool, { cashAccountId: knownCashId, iban: bankIban1 }, usersByRole.finance_manager);

      const unknownCashId = (
        await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F3.2 Açılışı Eksik Banka', 'bank_account', 'TRY', null, true, $1)
           returning id::text as id`,
          [hqEntityId],
        )
      ).rows[0]!.id;
      await upsertBankAccount(pool, { cashAccountId: unknownCashId, iban: bankIban2 }, usersByRole.finance_manager);

      await pool.query(
        `insert into public.treasury_policies (code, description, policy_kind, currency, threshold_amount, is_active)
         values ('f32_min_cash_try', 'Asgari 250k Tampon', 'min_cash', 'TRY', 250000.00, true)`,
      );

      const client = await pool.connect();
      try {
        const simUnknown = await simulatePaymentRun14dLiquidity(client, {
          plannedExecutionDate: "2026-11-15",
          runTotal: "120000.00",
          currency: "TRY",
          todayISO: "2026-11-10",
        });
        const oraUnknown = oraSimulate14dLiquidityKurus({
          todayISO: "2026-11-10",
          plannedExecutionDate: "2026-11-15",
          openingAvailableKurus: null,
          minCashFloorKurus: oraParseKurus("250000.00"),
          runTotalKurus: oraParseKurus("120000.00"),
          selectedKeys: new Set(),
          forecastRows: [],
        });

        expect(simUnknown.unknownOpeningBalance).toBe(true);
        expect(simUnknown.preRunCash).toBeNull();
        expect(simUnknown.postRunImmediateCash).toBeNull();
        expect(simUnknown.projected14dMinCash).toBeNull();
        expect(simUnknown.minCashFloor).toBe(250_000);
        expect({
          preRunCash: simUnknown.preRunCash,
          postRunImmediateCash: simUnknown.postRunImmediateCash,
          projected14dMinCash: simUnknown.projected14dMinCash,
          breachesCashFloor: simUnknown.breachesCashFloor,
          unknownOpeningBalance: simUnknown.unknownOpeningBalance,
        }).toEqual(oraUnknown);

        // 2) Eksik açılış tamamlandığında (100.000,00 TRY -> toplam açılış 600.000,00 TRY):
        //    - Seçilen fatura (180.000,00 TRY, vade 2026-11-14) + pakette OLMAYAN diğer açık çek (190.000,00 TRY, vade 2026-11-18)
        //    - Seçilen fatura liquidity_forecast_daily içinde çift sayılmaz!
        //    - Günlük yörünge: 600.000 - 180.000 (2026-11-14) = 420.000; 420.000 - 190.000 (2026-11-18) = 230.000 (< 250.000 taban -> breachesCashFloor = true!)
        await client.query(`update public.cash_accounts set opening_balance = 100000.00 where id = $1`, [
          unknownCashId,
        ]);

        const vendorId = (
          await client.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type, approval_status)
             values ('F3.2 Sim Tedarikçi', 'f3.2 sim tedarikçi', 'vendor', 'approved')
             returning id::text as id`,
          )
        ).rows[0]!.id;
        const selectedInvId = (
          await client.query<{ id: string }>(
            `insert into public.invoices
               (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
             values ('purchase', 'F32-SIM-180K', $1, '2026-11-10', '2026-11-14', 'TRY', 180000.00, 0, 180000.00, 'open', 'approved', $2)
             returning id::text as id`,
            [vendorId, hqEntityId],
          )
        ).rows[0]!.id;
        await client.query(
          `insert into public.checks
             (direction, serial_no, maturity_date, amount, signed_amount, currency, status, counterparty_label, legal_entity_id)
           values ('outflow', 'F32-SIM-CHK-190K', '2026-11-18', 190000.00, -190000.00, 'TRY', 'issued_to_vendor', 'Diğer Alacaklı', $1)`,
          [hqEntityId],
        );

        const rawFlows = await client.query<{
          flow_date: string;
          source_kind: string;
          source_id: string;
          amount_signed: string;
        }>(
          `select to_char(flow_date, 'YYYY-MM-DD') as flow_date,
                  source_kind,
                  source_id::text as source_id,
                  amount_signed::text as amount_signed
             from public.liquidity_forecast_daily
            where currency = 'TRY'
              and flow_date >= '2026-11-10'::date
              and flow_date < '2026-11-24'::date`,
        );

        const simKnown = await simulatePaymentRun14dLiquidity(client, {
          plannedExecutionDate: "2026-11-14",
          runTotal: "180000.00",
          currency: "TRY",
          todayISO: "2026-11-10",
          selectedTargets: [{ targetType: "invoice", targetId: selectedInvId }],
        });

        const oraKnown = oraSimulate14dLiquidityKurus({
          todayISO: "2026-11-10",
          plannedExecutionDate: "2026-11-14",
          openingAvailableKurus: oraParseKurus("600000.00"),
          minCashFloorKurus: oraParseKurus("250000.00"),
          runTotalKurus: oraParseKurus("180000.00"),
          selectedKeys: new Set([`invoice:${selectedInvId}`]),
          forecastRows: rawFlows.rows.map((r) => ({
            flowDate: r.flow_date,
            sourceKind: r.source_kind,
            sourceId: r.source_id,
            amountSigned: r.amount_signed,
          })),
        });

        expect({
          preRunCash: simKnown.preRunCash,
          postRunImmediateCash: simKnown.postRunImmediateCash,
          projected14dMinCash: simKnown.projected14dMinCash,
          breachesCashFloor: simKnown.breachesCashFloor,
          unknownOpeningBalance: simKnown.unknownOpeningBalance,
        }).toEqual(oraKnown);
        expect(simKnown.projected14dMinCash).toBe(230_000);
        expect(simKnown.breachesCashFloor).toBe(true);
      } finally {
        client.release();
      }
    });

    it("5. pain.001.001.03 XML + 4-Banka CSV/XLSX Gerçek Rota İhracı, Bağımsız BigInt/XML/CSV/XLSX Mutabakatı ve Yetkisiz / Onaysız / Çapraz Tüzel Kişilik Reddi", async () => {
      await wipeF32Tables();

      // Kaynak banka: Garanti BBVA (00062)
      const debtorIban = oraMakeSyntheticTrIban("00062", "00090080070060050");
      const sourceBankId = (
        await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('MAS Garanti Merkez & Hazine Hesabı', 'bank_account', 'TRY', 950000.00, true, $1)
           returning id::text as id`,
          [hqEntityId],
        )
      ).rows[0]!.id;
      await upsertBankAccount(
        pool,
        { cashAccountId: sourceBankId, iban: debtorIban, bankName: "Garanti BBVA", swiftBic: "TGBATRISXXX" },
        usersByRole.finance_manager,
      );

      // 3 Alacaklı:
      //   1) Garanti BBVA (00062 -> HAVALE), XML özel karakterli ad: `Anadolu & Toros <Çelik> "A.Ş."`
      //   2) İş Bankası (00064 -> EFT), formül enjeksiyonlu açıklama: `=CMD|' /C calc'!A0 Sac Kesim`
      //   3) Akbank (00046 -> EFT), kesirli kuruş hassasiyeti
      // Tutarlar: 42.315,37 + 38.410,28 + 29.274,35 = tam 110.000,00 TRY (11.000.000n kuruş)
      const iban1SameBank = oraMakeSyntheticTrIban("00062", "00010020030040001");
      const iban2Isbank = oraMakeSyntheticTrIban("00064", "00010020030040002");
      const iban3Akbank = oraMakeSyntheticTrIban("00046", "00010020030040003");

      const specs = [
        {
          name: 'Anadolu & Toros <Çelik> "A.Ş."',
          iban: iban1SameBank,
          invoiceNo: "F32-EXP-001",
          amountStr: "42315.37",
          amountNum: 42_315.37,
          dueDate: "2026-11-16",
          desc: "Lazer & Sac <Kesim> 'Parti-1'",
          expectedChannel: "HAVALE",
        },
        {
          name: "+Başkent Rulman San. Ltd.",
          iban: iban2Isbank,
          invoiceNo: "F32-EXP-002",
          amountStr: "38410.28",
          amountNum: 38_410.28,
          dueDate: "2026-11-17",
          desc: "=CMD|' /C calc'!A0 Rulman Bedeli",
          expectedChannel: "EFT",
        },
        {
          name: "Ege Hidrolik Otomasyon A.Ş.",
          iban: iban3Akbank,
          invoiceNo: "F32-EXP-003",
          amountStr: "29274.35",
          amountNum: 29_274.35,
          dueDate: "2026-11-18",
          desc: "@IMPORTXML() Valf Grubu Ödemesi",
          expectedChannel: "EFT",
        },
      ] as const;

      const invoiceIds: string[] = [];
      for (const s of specs) {
        const pid = (
          await pool.query<{ id: string }>(
            `insert into public.parties (name, normalized_name, party_type, approval_status)
             values ($1, lower($1), 'vendor', 'approved')
             returning id::text as id`,
            [s.name],
          )
        ).rows[0]!.id;

        // Yeni IBAN addIban ile eklenir -> BEC onayı bekler, ardından finance_approver onaylar
        await addIban(
          pool,
          { partyId: pid, iban: s.iban, currency: "TRY", isPrimary: true },
          usersByRole.finance_manager,
        );
        const ibApp = (
          await pool.query<{ approval_id: string }>(
            `select approval_id::text as approval_id from public.ibans where party_id = $1`,
            [pid],
          )
        ).rows[0]!;
        await decideApproval(
          pool,
          { approvalId: ibApp.approval_id, decision: "approved", note: "Banka antetli IBAN teyidi alındı" },
          usersByRole.finance_approver,
        );

        const invId = (
          await pool.query<{ id: string }>(
            `insert into public.invoices
               (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
             values ('purchase', $1, $2, '2026-11-10', $3::date, 'TRY', $4::numeric, 0, $4::numeric, 'open', 'not_required', $5)
             returning id::text as id`,
            [s.invoiceNo, pid, s.dueDate, s.amountStr, hqEntityId],
          )
        ).rows[0]!.id;
        invoiceIds.push(invId);
      }

      // Bağımsız BigInt oracle toplamı: 42315.37 + 38410.28 + 29274.35 = 110000.00 TRY
      const oraExpectedTotalKurus = specs.reduce(
        (acc, s) => acc + oraParseKurus(s.amountStr),
        BI_ZERO,
      );
      expect(oraFormatKurus(oraExpectedTotalKurus)).toBe("110000.00");

      const candidates = await loadPayableRunCandidates(pool, "TRY", 20);
      expect(candidates.filter((c) => invoiceIds.includes(c.targetId) && c.eligibleForRun)).toHaveLength(3);

      const createdRun = await withRoleScopedPool(
        pool,
        { role: "finance_operator", userId: usersByRole.finance_operator, legalEntityId: hqEntityId },
        (scopedPool) =>
          createPaymentRun(
            scopedPool,
            {
              sourceBankAccountId: sourceBankId,
              plannedExecutionDate: "2026-11-20",
              currency: "TRY",
              items: specs.map((s, idx) => ({
                targetType: "invoice" as const,
                targetId: invoiceIds[idx]!,
                description: s.desc,
              })),
            },
            usersByRole.finance_operator,
            "2026-11-10",
          ),
      );
      expect(createdRun.itemCount).toBe(3);
      expect(createdRun.unverifiedIbanCount).toBe(0);
      expect(oraParseKurus(createdRun.totalAmount)).toBe(oraExpectedTotalKurus);

      // İkincil tüzel kişilikte (MAS-SUB-B) ayrı bir onaylı ödeme paketi oluştur (çapraz entity testi için)
      const subBankIban = oraMakeSyntheticTrIban("00015", "00088877766655544");
      const subBankId = (
        await pool.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('MAS-SUB-B Banka', 'bank_account', 'TRY', 200000.00, true, $1)
           returning id::text as id`,
          [subEntityId],
        )
      ).rows[0]!.id;
      await upsertBankAccount(pool, { cashAccountId: subBankId, iban: subBankIban }, usersByRole.finance_manager);
      const subInvId = (
        await pool.query<{ id: string }>(
          `insert into public.invoices
             (direction, invoice_no, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, status, approval_status, legal_entity_id)
           values ('purchase', 'F32-SUB-ENTITY-INV', (select id from public.parties limit 1), '2026-11-10', '2026-11-20', 'TRY', 15000.00, 0, 15000.00, 'open', 'not_required', $1)
           returning id::text as id`,
          [subEntityId],
        )
      ).rows[0]!.id;
      const subEntityRun = await withRoleScopedPool(
        pool,
        { role: "finance_operator", userId: usersByRole.finance_operator, legalEntityId: subEntityId },
        async (scopedPool) => {
          const r = await createPaymentRun(
            scopedPool,
            {
              sourceBankAccountId: subBankId,
              plannedExecutionDate: "2026-11-20",
              currency: "TRY",
              items: [{ targetType: "invoice", targetId: subInvId }],
            },
            usersByRole.finance_operator,
            "2026-11-10",
          );
          await submitPaymentRunForApproval(scopedPool, { runId: r.runId }, usersByRole.finance_operator);
          return r;
        },
      );
      await withRoleScopedPool(
        pool,
        { role: "finance_approver", userId: usersByRole.finance_approver, legalEntityId: subEntityId },
        (scopedPool) => approvePaymentRun(scopedPool, { runId: subEntityRun.runId }, usersByRole.finance_approver),
      );

      // Gerçek HTTP Route Handler üzerinden ihraç ve negatif yetki testleri
      vi.resetModules();
      let activePoolForRoute: Pool = pool;
      const sessionRef: {
        user: {
          id: string;
          username: string;
          displayName: string;
          role: AppRole;
          mustChangePassword?: boolean;
        } | null;
      } = {
        user: {
          id: usersByRole.finance_manager,
          username: "f32_finance_manager",
          displayName: "F3.2 CFO",
          role: "finance_manager",
          mustChangePassword: false,
        },
      };

      vi.doMock("@/lib/db", () => ({
        getPool: () => activePoolForRoute,
      }));
      vi.doMock("@/lib/auth", () => ({
        requireApiSession: async () =>
          sessionRef.user && !sessionRef.user.mustChangePassword ? sessionRef.user : null,
        getRequestUser: async () => sessionRef.user,
      }));

      try {
        const { GET } = await import("@/app/api/payments/runs/[runId]/export/route");

        // A) Onaylanmamış ('draft') paketin ihracı -> 403 FORBIDDEN
        const resDraft = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${createdRun.runId}/export?format=pain001`),
          { params: Promise.resolve({ runId: createdRun.runId }) },
        );
        expect(resDraft.status).toBe(403);

        // Onaya gönder ('pending_approval') -> hâlâ onaylanmadı -> 403 FORBIDDEN
        const subMain = await submitPaymentRunForApproval(
          pool,
          { runId: createdRun.runId },
          usersByRole.finance_operator,
        );
        const resPending = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${createdRun.runId}/export?format=pain001`),
          { params: Promise.resolve({ runId: createdRun.runId }) },
        );
        expect(resPending.status).toBe(403);

        // B) Çapraz tüzel kişilik ihracı: aktif kapsam MAS-HQ iken MAS-SUB-B paketini ihraç denemesi -> RESTRICTIVE RLS ile 404 NOT_FOUND (0 veri sızıntısı!)
        await withRoleScopedPool(
          pool,
          { role: "finance_manager", userId: usersByRole.finance_manager, legalEntityId: hqEntityId },
          async (hqScopedPool) => {
            activePoolForRoute = hqScopedPool;
            const resCrossEntity = await GET(
              new Request(`http://localhost:3000/api/payments/runs/${subEntityRun.runId}/export?format=pain001`),
              { params: Promise.resolve({ runId: subEntityRun.runId }) },
            );
            expect(resCrossEntity.status).toBe(404);
            expect((await resCrossEntity.json()).error.code).toBe("NOT_FOUND");
          },
        );
        activePoolForRoute = pool;

        // C) Onaylayıcı 4-göz onayını tamamlar ('approved')
        await withRoleScopedPool(
          pool,
          { role: "finance_approver", userId: usersByRole.finance_approver, legalEntityId: hqEntityId },
          (scopedPool) =>
            decideApproval(
              scopedPool,
              { approvalId: subMain.approvalId, decision: "approved", note: "3 kalem 110.000,00 TRY onaylandı" },
              usersByRole.finance_approver,
            ),
        );

        // D) Varsayılan format (format parametresi verilmeden -> pain001) + deterministik SHA-256 + güvenlik başlıkları
        const resPain1 = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${createdRun.runId}/export`),
          { params: Promise.resolve({ runId: createdRun.runId }) },
        );
        expect(resPain1.status).toBe(200);
        expect(resPain1.headers.get("Cache-Control")).toBe("private, no-store");
        expect(resPain1.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(resPain1.headers.get("Content-Type")).toContain("application/xml");

        const painBuf1 = Buffer.from(await resPain1.arrayBuffer());
        const painSha1 = createHash("sha256").update(painBuf1).digest("hex");
        expect(resPain1.headers.get("X-Export-Sha256")).toBe(painSha1);

        // İkinci kez pain001 indirildiğinde birebir aynı deterministik SHA-256 üretilir!
        const resPain2 = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${createdRun.runId}/export?format=pain001`),
          { params: Promise.resolve({ runId: createdRun.runId }) },
        );
        expect(resPain2.status).toBe(200);
        const painBuf2 = Buffer.from(await resPain2.arrayBuffer());
        expect(resPain2.headers.get("X-Export-Sha256")).toBe(painSha1);
        expect(Buffer.compare(painBuf1, painBuf2)).toBe(0);

        // Bağımsız pain.001 XML + BigInt Kuruş Oracle mutabakatı
        const parsedXml = oraParsePain001Xml(painBuf1);
        expect(parsedXml.xmlns).toBe("urn:iso:std:iso:20022:tech:xsd:pain.001.001.03");
        expect(parsedXml.grpMsgId).toBe(createdRun.runCode);
        expect(parsedXml.grpNbOfTxs).toBe(3);
        expect(parsedXml.pmtNbOfTxs).toBe(3);
        expect(parsedXml.txs).toHaveLength(3);
        expect(parsedXml.grpCtrlSumRaw).toBe("110000.00");
        expect(parsedXml.pmtCtrlSumRaw).toBe("110000.00");
        expect(parsedXml.grpCtrlSumKurus).toBe(oraExpectedTotalKurus);
        expect(parsedXml.pmtCtrlSumKurus).toBe(oraExpectedTotalKurus);
        expect(parsedXml.reqdExctnDt).toBe("2026-11-20");
        expect(parsedXml.debtorIban).toBe(debtorIban);
        expect(parsedXml.debtorCcy).toBe("TRY");
        expect(parsedXml.debtorNm).toBe("MAS Garanti Merkez & Hazine Hesabı");

        const xmlTxSumKurus = parsedXml.txs.reduce((acc, tx) => acc + tx.amountKurus, BI_ZERO);
        expect(xmlTxSumKurus).toBe(oraExpectedTotalKurus);

        for (let i = 0; i < specs.length; i++) {
          const expected = specs[i]!;
          const actual = parsedXml.txs[i]!;
          expect(actual.endToEndId).toBe(`${createdRun.runCode}-00${i + 1}`);
          expect(actual.ccy).toBe("TRY");
          expect(actual.amountRaw).toBe(expected.amountStr);
          expect(actual.amountKurus).toBe(oraParseKurus(expected.amountStr));
          expect(actual.creditorName).toBe(expected.name);
          expect(actual.creditorIban).toBe(expected.iban);
          expect(actual.remittanceText).toBe(expected.desc);
        }

        // E) Tüm 8 CSV ve XLSX banka şablonunun (Garanti, İş Bankası, Yapı Kredi, Akbank) kuruşu kuruşuna oracle mutabakatı
        for (const fmt of PAYMENT_RUN_EXPORT_FORMATS) {
          if (fmt === "pain001") continue;
          const resBank = await GET(
            new Request(`http://localhost:3000/api/payments/runs/${createdRun.runId}/export?format=${fmt}`),
            { params: Promise.resolve({ runId: createdRun.runId }) },
          );
          expect(resBank.status).toBe(200);
          expect(resBank.headers.get("Cache-Control")).toBe("private, no-store");
          expect(resBank.headers.get("X-Content-Type-Options")).toBe("nosniff");

          const buf = Buffer.from(await resBank.arrayBuffer());
          const expectedSha = createHash("sha256").update(buf).digest("hex");
          expect(resBank.headers.get("X-Export-Sha256")).toBe(expectedSha);

          if (fmt.endsWith("_csv")) {
            const csv = oraParseRfc4180Csv(buf);
            expect(csv.hasUtf8Bom).toBe(true);
            expect(csv.headers).toHaveLength(9);
            expect(csv.rows).toHaveLength(3);

            let csvSumKurus = BI_ZERO;
            for (let i = 0; i < specs.length; i++) {
              const r = csv.rows[i]!;
              const s = specs[i]!;
              expect(r[0]).toBe(String(i + 1));
              expect(r[1]).toBe(s.expectedChannel);
              expect(r[3]).toBe(s.iban);
              expect(r[4]).toBe(s.amountStr);
              expect(r[5]).toBe("TRY");
              expect(r[6]).toBe("2026-11-20");
              expect(r[8]).toBe(`${createdRun.runCode}-00${i + 1}`);
              csvSumKurus += oraParseKurus(r[4]!);
            }
            expect(csvSumKurus).toBe(oraExpectedTotalKurus);
            // CSV formül enjeksiyonu önek kontrolü ('+Başkent..., '=CMD..., '@IMPORTXML...)
            expect(csv.rows[1]![2]).toBe(`'${specs[1].name}`);
            expect(csv.rows[1]![7]).toMatch(/^'=CMD/);
            expect(csv.rows[2]![7]).toMatch(/^'@IMPORTXML/);
          } else {
            const wb = new ExcelJS.Workbook();
            await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
            const ws = wb.worksheets[0]!;
            expect(ws.rowCount).toBe(4); // 1 başlık + 3 işlem satırı

            let xlsxSumKurus = BI_ZERO;
            for (let i = 0; i < specs.length; i++) {
              const row = ws.getRow(i + 2);
              const s = specs[i]!;
              expect(row.getCell(1).value).toBe(i + 1);
              expect(row.getCell(2).value).toBe(s.expectedChannel);
              expect(row.getCell(4).value).toBe(s.iban);
              const numVal = Number(row.getCell(5).value);
              expect(numVal).toBe(s.amountNum);
              xlsxSumKurus += oraParseKurus(numVal);
              expect(row.getCell(6).value).toBe("TRY");
              expect(row.getCell(7).value).toBe("2026-11-20");
              expect(row.getCell(9).value).toBe(`${createdRun.runCode}-00${i + 1}`);
            }
            expect(xlsxSumKurus).toBe(oraExpectedTotalKurus);
            expect(String(ws.getRow(3).getCell(3).value)).toBe(`'${specs[1].name}`);
            expect(String(ws.getRow(3).getCell(8).value)).toMatch(/^'=CMD/);
            expect(String(ws.getRow(4).getCell(8).value)).toMatch(/^'@IMPORTXML/);
          }
        }

        // F) loadPaymentRuns özet görünümü ile DB durumu mutabık ('exported')
        const runsSummary = await loadPaymentRuns(pool, 10);
        const exportedSummary = runsSummary.find((r) => r.id === createdRun.runId);
        expect(exportedSummary?.status).toBe("exported");
        expect(exportedSummary?.itemCount).toBe(3);
        expect(exportedSummary?.unverifiedIbanCount).toBe(0);
        expect(oraParseKurus(exportedSummary?.totalAmount ?? 0)).toBe(oraExpectedTotalKurus);

        // G) İptal edilmiş ('cancelled') paketin ihracı -> 403 FORBIDDEN
        await cancelPaymentRun(
          pool,
          { runId: createdRun.runId, reason: "İptal sonrası ihraç engeli testi" },
          usersByRole.finance_manager,
        );
        const resCancelled = await GET(
          new Request(`http://localhost:3000/api/payments/runs/${createdRun.runId}/export?format=pain001`),
          { params: Promise.resolve({ runId: createdRun.runId }) },
        );
        expect(resCancelled.status).toBe(403);
      } finally {
        vi.doUnmock("@/lib/db");
        vi.doUnmock("@/lib/auth");
        vi.resetModules();
      }
    });

    it("6. requestApproval doğrudan onay talebi açma ve bekleyen talep çakışması (CONFLICT) kuralını doğrular", async () => {
      await wipeF32Tables();

      const partyId = (
        await pool.query<{ id: string }>(
          `insert into public.parties (name, normalized_name, party_type, approval_status)
           values ('F3.2 Doğrudan Talep Cari', 'f3.2 doğrudan talep cari', 'vendor', 'pending_approval')
           returning id::text as id`,
        )
      ).rows[0]!.id;

      const { approvalId } = await requestApproval(
        pool,
        {
          subjectTable: "parties",
          subjectId: partyId,
          subjectLabel: "F3.2 Doğrudan Talep Cari",
          requestKind: "new_counterparty",
          ruleCode: "new_counterparty_requires_approval",
          note: "Yeni tedarikçi doğrulaması",
        },
        usersByRole.finance_operator,
      );
      expect(approvalId).toBeTruthy();

      // Aynı kayıt için bekleyen bir onay varken ikinci kez requestApproval -> CONFLICT
      await expect(
        requestApproval(
          pool,
          {
            subjectTable: "parties",
            subjectId: partyId,
            requestKind: "new_counterparty",
          },
          usersByRole.finance_operator,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });
  },
);
