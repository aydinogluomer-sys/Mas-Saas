// Faz 61 (M-29) — SWIFT MT940 (.mt940 / .sta / .940) & ISO 20022 CAMT.053 (.xml) Bank Statement Parser.
// Outputs normalized AOA rows compatible with `buildWorksheetFromAoa` & `detectStatementColumns`.

import { decimal } from "@/lib/money";
import { decodeTurkishCsvBuffer } from "./csv-parser";

export interface StructuredStatementMeta {
  statementCurrency: string | null;
  accountIban: string | null;
  openingBalance: string | null;
  openingBalanceDate: string | null;
  closingBalance: string | null;
  closingBalanceDate: string | null;
}

export type StructuredStatementParseResult =
  | {
      ok: true;
      rows: string[][];
      format: "mt940" | "camt053";
      statementMeta: StructuredStatementMeta;
    }
  | { ok: false; error: string };

const MAX_STRUCTURED_STATEMENT_BYTES = 32 * 1024 * 1024;

// Keep indices 0..7 unchanged (`turkish-bank-connector.ts` destructures indices 0..7); append "Bakiye" at index 8.
const STATEMENT_HEADER = [
  "Tarih",
  "Valör",
  "Tutar",
  "Para Birimi",
  "Açıklama",
  "Karşı Taraf",
  "Karşı IBAN",
  "Referans",
  "Bakiye",
];

function isValidIsoCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= maxDay;
}

function yymmddToIso(yymmdd: string): string | null {
  if (!/^\d{6}$/.test(yymmdd)) return null;
  const yy = Number(yymmdd.slice(0, 2));
  const mm = Number(yymmdd.slice(2, 4));
  const dd = Number(yymmdd.slice(4, 6));
  const year = yy >= 70 ? 1900 + yy : 2000 + yy;
  if (!isValidIsoCalendarDate(year, mm, dd)) return null;
  return `${year}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

function resolveEntryDateFromMmdd(valueDateIso: string, entryMmdd: string | undefined): string {
  if (!entryMmdd || !/^\d{4}$/.test(entryMmdd)) return valueDateIso;
  const valYear = Number(valueDateIso.slice(0, 4));
  const valMonth = Number(valueDateIso.slice(5, 7));
  const entryMonth = Number(entryMmdd.slice(0, 2));
  const entryDay = Number(entryMmdd.slice(2, 4));

  // Handle year rollover (e.g. booked Dec 31, value date Jan 02 -> entry year = valYear - 1).
  let entryYear = valYear;
  if (valMonth === 1 && entryMonth === 12) entryYear = valYear - 1;
  else if (valMonth === 12 && entryMonth === 1) entryYear = valYear + 1;

  if (!isValidIsoCalendarDate(entryYear, entryMonth, entryDay)) return valueDateIso;
  return `${entryYear}-${String(entryMonth).padStart(2, "0")}-${String(entryDay).padStart(2, "0")}`;
}

/**
 * Format unsigned numeric text (`"1250.50"` or `"1250,50"` or `"125.500"`) with a Turkish decimal
 * comma (`","`) so `parseStatementAmount` in `src/lib/bank/rules.ts` always treats fractional digits
 * as exact decimals (`lastComma > lastDot`) and never confuses 3-decimal ISO/SWIFT amounts with
 * Turkish `.` thousands separators.
 */
function formatSignedDecimalForTurkishSheet(rawUnsigned: string, isPositive: boolean): string {
  const cleaned = rawUnsigned.trim().replace(",", ".");
  const [intPartRaw, fracPart] = cleaned.split(".");
  const intPart = intPartRaw.replace(/^0+(?=\d)/, "") || "0";
  const formattedUnsigned = fracPart !== undefined ? `${intPart},${fracPart}` : intPart;
  const isZero = /^0+(?:,0+)?$/.test(formattedUnsigned);
  if (isZero) return "0,00";
  return `${isPositive ? "" : "-"}${formattedUnsigned}`;
}

function extractIbanFromText(raw: string): string {
  const trMatch = raw.replace(/\s+/g, "").match(/\b(TR\d{24})\b/i);
  if (trMatch) return trMatch[1].toUpperCase();
  const structuredMatch =
    raw.match(/\?31([A-Z]{2}\d{2}[A-Z0-9]{11,30})/i)?.[1] ??
    raw.match(/\/IBAN\/([A-Z]{2}\d{2}[A-Z0-9]{11,30})/i)?.[1];
  return structuredMatch ? structuredMatch.toUpperCase() : "";
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_]+:)?${tagName}>`,
    "i",
  );
  const match = xml.match(re);
  return match ? decodeXmlEntities(match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")) : null;
}

/**
 * SWIFT MT940 parser (`:60F:` / `:60M:` currency discovery + `:61:` statement lines + `:86:` narrative).
 * Supports both UTF-8 and legacy Turkish `windows-1254` bank exports.
 */
export function parseMt940StatementBuffer(buf: Buffer): StructuredStatementParseResult {
  if (buf.length > MAX_STRUCTURED_STATEMENT_BYTES) {
    return { ok: false, error: "MT940 dosyası izin verilen maksimum boyutu (32 MB) aşıyor." };
  }
  const text = decodeTurkishCsvBuffer(buf)
    .text.replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  if (!/:61:/.test(text)) {
    return { ok: false, error: "MT940 dosyasında hareket satırı (:61:) bulunamadı." };
  }

  // Extract explicit account currency from :60F: / :60M: / :62F: / :62M: (never fabricate 'TRY' when absent)
  const balMatch = text.match(/:6[02][FM]:[CD]\d{6}([A-Z]{3})/);
  const defaultCurrency: string | null = balMatch?.[1] ?? null;

  // Tokenize MT940 tags (`:XX:` or `:XXA:`) at start of line
  const tagRegex = /^:(\d{2}[A-Z]?):(.*)$/gm;
  const fields: { tag: string; value: string }[] = [];
  let match: RegExpExecArray | null;
  let lastIndex = 0;

  while ((match = tagRegex.exec(text)) !== null) {
    if (fields.length > 0 && match.index > lastIndex) {
      const continuation = text.slice(lastIndex, match.index).trim();
      if (continuation) {
        const cleaned = continuation.replace(/-\s*\}[-\s]*$/, "").trim();
        if (cleaned) {
          fields[fields.length - 1].value += " " + cleaned;
        }
      }
    }
    fields.push({ tag: match[1], value: match[2].trim() });
    lastIndex = tagRegex.lastIndex;
  }
  if (fields.length > 0 && lastIndex < text.length) {
    const tail = text.slice(lastIndex).replace(/-\s*\}[-\s\S]*$/, "").trim();
    if (tail) fields[fields.length - 1].value += " " + tail;
  }

  let accountIban: string | null = null;
  let openingBalance: string | null = null;
  let openingBalanceDate: string | null = null;
  let closingBalance: string | null = null;
  let closingBalanceDate: string | null = null;
  let currentCurrency: string | null = defaultCurrency;

  const stagedLines: Array<{
    baseCells: [string, string, string, string, string, string, string, string];
    signedDecStr: string;
  }> = [];

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.tag === "25") {
      const iban = extractIbanFromText(f.value);
      if (iban) accountIban = iban;
      continue;
    }
    if (f.tag === "60F" || f.tag === "60M") {
      const m60 = f.value.match(/^([CD])(\d{6})([A-Z]{3})(\d+(?:[.,]\d+)?)/);
      if (m60) {
        currentCurrency = m60[3];
        if (openingBalance === null || f.tag === "60F") {
          const dt = yymmddToIso(m60[2]);
          const unsigned = m60[4].replace(",", ".");
          const signedBal = decimal(unsigned).times(m60[1] === "D" ? -1 : 1).round(2).toFixed(2);
          if (openingBalance === null) {
            openingBalance = signedBal;
            openingBalanceDate = dt;
          }
        }
      }
      continue;
    }
    if (f.tag === "62F" || f.tag === "62M") {
      const m62 = f.value.match(/^([CD])(\d{6})([A-Z]{3})(\d+(?:[.,]\d+)?)/);
      if (m62) {
        currentCurrency = currentCurrency ?? m62[3];
        const dt = yymmddToIso(m62[2]);
        const unsigned = m62[4].replace(",", ".");
        const signedBal = decimal(unsigned).times(m62[1] === "D" ? -1 : 1).round(2).toFixed(2);
        if (f.tag === "62F" || closingBalance === null) {
          closingBalance = signedBal;
          closingBalanceDate = dt;
        }
      }
      continue;
    }
    if (f.tag !== "61") continue;

    // :61:YYMMDD[MMDD](C|D|RC|RD)[currency_3rd_letter?]amountNtrfRef//bankRef
    const lineMatch = f.value.match(
      /^(\d{6})(\d{4})?(R?[CD])([A-Z])?(\d+(?:[.,]\d+)?)[A-Z][A-Z0-9]{3}([^\n]*)$/,
    );
    if (!lineMatch) continue;

    const valueDate = yymmddToIso(lineMatch[1]);
    if (!valueDate) continue;
    const txDate = resolveEntryDateFromMmdd(valueDate, lineMatch[2]);
    const dcMark = lineMatch[3];
    // C = Credit (+), D = Debit (-), RC = Reversal Credit (-), RD = Reversal Debit (+)
    const isPositive = dcMark === "C" || dcMark === "RD";
    const signedAmount = formatSignedDecimalForTurkishSheet(lineMatch[5], isPositive);
    const signedDecStr = decimal(lineMatch[5].replace(",", "."))
      .times(isPositive ? 1 : -1)
      .toString();

    const refChunk = (lineMatch[6] ?? "").trim();
    const [custRefRaw, bankRefRaw] = refChunk.split("//");
    const reference = (bankRefRaw?.trim() || custRefRaw?.trim() || "").replace(/^NONREF$/i, "");

    let narrative = "";
    if (i + 1 < fields.length && fields[i + 1].tag === "86") {
      narrative = fields[i + 1].value.replace(/\s+/g, " ").trim();
      i += 1;
    }

    // Attempt to extract counterparty name & IBAN from structured :86: subfields (?32 / ?31 / /NAME/)
    const nameSub =
      narrative.match(/\?32([^?]+)/)?.[1]?.trim() ??
      narrative.match(/\/NAME\/([^/]+)/)?.[1]?.trim() ??
      "";
    const counterpartyIban = extractIbanFromText(narrative);
    const description = narrative || reference || `MT940 ${dcMark} hareketi`;

    stagedLines.push({
      baseCells: [
        txDate,
        valueDate,
        signedAmount,
        currentCurrency ?? "",
        description,
        nameSub,
        counterpartyIban,
        reference,
      ],
      signedDecStr,
    });
  }

  if (stagedLines.length === 0) {
    return { ok: false, error: "MT940 dosyasında geçerli tutar/tarih içeren :61: satırı ayrıştırılamadı." };
  }

  let runningBalances: string[] | null = null;
  if (openingBalance !== null) {
    let cur = decimal(openingBalance);
    const computed: string[] = [];
    for (const item of stagedLines) {
      cur = cur.plus(item.signedDecStr).round(2);
      const isPos = cur.gte(0);
      computed.push(formatSignedDecimalForTurkishSheet(cur.abs().toFixed(2), isPos));
    }
    if (closingBalance === null || cur.eq(decimal(closingBalance).round(2))) {
      runningBalances = computed;
    }
  }

  const rows: string[][] = [STATEMENT_HEADER];
  for (let idx = 0; idx < stagedLines.length; idx++) {
    const balCell =
      runningBalances?.[idx] ??
      (idx === stagedLines.length - 1 && closingBalance !== null
        ? formatSignedDecimalForTurkishSheet(
            decimal(closingBalance).abs().toFixed(2),
            decimal(closingBalance).gte(0),
          )
        : "");
    rows.push([...stagedLines[idx].baseCells, balCell]);
  }

  return {
    ok: true,
    rows,
    format: "mt940",
    statementMeta: {
      statementCurrency: currentCurrency ?? defaultCurrency,
      accountIban,
      openingBalance,
      openingBalanceDate,
      closingBalance,
      closingBalanceDate,
    },
  };
}

/**
 * ISO 20022 CAMT.053 (`BkToCstmrStmt` / `<Stmt>` / `<Ntry>`) XML bank statement parser.
 */
export function parseCamt053StatementBuffer(buf: Buffer): StructuredStatementParseResult {
  if (buf.length > MAX_STRUCTURED_STATEMENT_BYTES) {
    return { ok: false, error: "CAMT.053 XML dosyası izin verilen maksimum boyutu (32 MB) aşıyor." };
  }
  const xml = decodeTurkishCsvBuffer(buf).text.replace(/^\uFEFF/, "");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    return { ok: false, error: "Güvenlik politikası gereği DTD/ENTITY içeren XML dosyaları reddedildi." };
  }
  if (/<(?:[a-zA-Z0-9_]+:)?Invoice\b/i.test(xml) && !/<(?:[a-zA-Z0-9_]+:)?BkToCstmrStmt\b/i.test(xml)) {
    return {
      ok: false,
      error:
        "Bu dosya bir UBL-TR e-Fatura XML belgesidir; banka ekstresi yerine /data/integrations ekranından yükleyin.",
    };
  }
  if (!/<(?:[a-zA-Z0-9_]+:)?(?:BkToCstmrStmt|Stmt|Ntry)\b/i.test(xml)) {
    return {
      ok: false,
      error: "Geçerli bir ISO 20022 CAMT.053 banka ekstresi (<BkToCstmrStmt> / <Ntry>) bulunamadı.",
    };
  }

  const acctSection =
    xml.match(/<(?:[a-zA-Z0-9_]+:)?Acct(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?Acct>/i)?.[1] ?? "";
  const accountIbanRaw = extractXmlTag(acctSection, "IBAN");
  const accountIban = accountIbanRaw ? accountIbanRaw.replace(/\s+/g, "").toUpperCase() : null;
  let stmtCurrency: string | null =
    acctSection.match(/<(?:[a-zA-Z0-9_]+:)?Ccy>\s*([A-Z]{3})\s*<\/(?:[a-zA-Z0-9_]+:)?Ccy>/i)?.[1] ?? null;

  let openingBalance: string | null = null;
  let openingBalanceDate: string | null = null;
  let closingBalance: string | null = null;
  let closingBalanceDate: string | null = null;
  let hasClbd = false;

  const balRegex = /<(?:[a-zA-Z0-9_]+:)?Bal(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?Bal>/gi;
  let balMatch: RegExpExecArray | null;
  while ((balMatch = balRegex.exec(xml)) !== null) {
    const balBlock = balMatch[1];
    const tpCode = (extractXmlTag(balBlock, "Cd") ?? extractXmlTag(balBlock, "Prtry") ?? "").toUpperCase();
    const balAmtMatch = balBlock.match(
      /<(?:[a-zA-Z0-9_]+:)?Amt(?:\s+[^>]*Ccy=["']([A-Z]{3})["'][^>]*)?>\s*([0-9]+(?:[.,][0-9]+)?)\s*<\/(?:[a-zA-Z0-9_]+:)?Amt>/i,
    );
    if (!balAmtMatch) continue;
    if (!stmtCurrency && balAmtMatch[1]) {
      stmtCurrency = balAmtMatch[1];
    }
    const balCdtDbt = (extractXmlTag(balBlock, "CdtDbtInd") ?? "CRDT").toUpperCase();
    const isBalCredit = !balCdtDbt.startsWith("DBIT");
    const signedBal = decimal(balAmtMatch[2].replace(",", "."))
      .times(isBalCredit ? 1 : -1)
      .round(2)
      .toFixed(2);
    const balDate =
      balBlock.match(/<(?:[a-zA-Z0-9_]+:)?Dt(?:\s[^>]*)?>\s*(\d{4}-\d{2}-\d{2})\b/i)?.[1] ??
      balBlock.match(/<(?:[a-zA-Z0-9_]+:)?DtTm(?:\s[^>]*)?>\s*(\d{4}-\d{2}-\d{2})/i)?.[1] ??
      null;

    if ((tpCode === "OPBD" || tpCode === "PRCD") && openingBalance === null) {
      openingBalance = signedBal;
      openingBalanceDate = balDate;
    } else if (tpCode === "CLBD" || (tpCode === "CLAV" && !hasClbd)) {
      closingBalance = signedBal;
      closingBalanceDate = balDate;
      if (tpCode === "CLBD") hasClbd = true;
    }
  }

  const entryRegex = /<(?:[a-zA-Z0-9_]+:)?Ntry(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?Ntry>/gi;
  const stagedLines: Array<{
    baseCells: [string, string, string, string, string, string, string, string];
    signedDecStr: string;
  }> = [];
  let entryMatch: RegExpExecArray | null;

  while ((entryMatch = entryRegex.exec(xml)) !== null) {
    const block = entryMatch[1];
    const amtTagMatch = block.match(
      /<(?:[a-zA-Z0-9_]+:)?Amt(?:\s+[^>]*Ccy=["']([A-Z]{3})["'][^>]*)?>\s*([0-9]+(?:[.,][0-9]+)?)\s*<\/(?:[a-zA-Z0-9_]+:)?Amt>/i,
    );
    if (!amtTagMatch) continue;

    const currency = amtTagMatch[1] || stmtCurrency || "";
    if (!stmtCurrency && amtTagMatch[1]) {
      stmtCurrency = amtTagMatch[1];
    }
    const cdtDbt = extractXmlTag(block, "CdtDbtInd")?.toUpperCase() ?? "CRDT";
    const rvsl = extractXmlTag(block, "RvslInd")?.toLowerCase() === "true";
    const isCredit = cdtDbt.startsWith("CRDT") ? !rvsl : rvsl;
    const signedAmount = formatSignedDecimalForTurkishSheet(amtTagMatch[2], isCredit);
    const signedDecStr = decimal(amtTagMatch[2].replace(",", "."))
      .times(isCredit ? 1 : -1)
      .toString();

    const bookgBlock =
      block.match(/<(?:[a-zA-Z0-9_]+:)?BookgDt>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?BookgDt>/i)?.[1] ?? "";
    const valBlock =
      block.match(/<(?:[a-zA-Z0-9_]+:)?ValDt>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?ValDt>/i)?.[1] ?? "";
    const txDateRaw =
      extractXmlTag(bookgBlock, "Dt") ??
      extractXmlTag(bookgBlock, "DtTm")?.slice(0, 10) ??
      extractXmlTag(valBlock, "Dt") ??
      extractXmlTag(valBlock, "DtTm")?.slice(0, 10);
    if (!txDateRaw) continue;
    const txDate = txDateRaw.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(txDate)) continue;
    const valDateCandidate = (
      extractXmlTag(valBlock, "Dt") ??
      extractXmlTag(valBlock, "DtTm")?.slice(0, 10) ??
      txDate
    ).slice(0, 10);
    const valDate = /^\d{4}-\d{2}-\d{2}$/.test(valDateCandidate) ? valDateCandidate : txDate;

    const acctSvcrRef = extractXmlTag(block, "AcctSvcrRef") ?? extractXmlTag(block, "EndToEndId") ?? "";
    const ustrd = extractXmlTag(block, "Ustrd") ?? extractXmlTag(block, "AddtlNtryInf") ?? "";
    const dbtrBlock =
      block.match(/<(?:[a-zA-Z0-9_]+:)?Dbtr>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?Dbtr>/i)?.[1] ?? "";
    const cdtrBlock =
      block.match(/<(?:[a-zA-Z0-9_]+:)?Cdtr>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?Cdtr>/i)?.[1] ?? "";
    const dbtrAcctBlock =
      block.match(/<(?:[a-zA-Z0-9_]+:)?DbtrAcct>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?DbtrAcct>/i)?.[1] ?? "";
    const cdtrAcctBlock =
      block.match(/<(?:[a-zA-Z0-9_]+:)?CdtrAcct>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?CdtrAcct>/i)?.[1] ?? "";

    const dbtrName = extractXmlTag(dbtrBlock, "Nm");
    const cdtrName = extractXmlTag(cdtrBlock, "Nm");
    const dbtrIban = extractXmlTag(dbtrAcctBlock, "IBAN");
    const cdtrIban = extractXmlTag(cdtrAcctBlock, "IBAN");

    const counterparty = (isCredit ? dbtrName : cdtrName) ?? dbtrName ?? cdtrName ?? "";
    const counterpartyIban =
      ((isCredit ? dbtrIban : cdtrIban) ?? dbtrIban ?? cdtrIban ?? "").replace(/\s+/g, "").toUpperCase();
    const description = ustrd || counterparty || acctSvcrRef || `CAMT.053 ${cdtDbt}`;

    stagedLines.push({
      baseCells: [
        txDate,
        valDate,
        signedAmount,
        currency,
        description,
        counterparty,
        counterpartyIban,
        acctSvcrRef === "NOTPROVIDED" ? "" : acctSvcrRef,
      ],
      signedDecStr,
    });
  }

  if (stagedLines.length === 0) {
    return { ok: false, error: "CAMT.053 XML içinde ayrıştırılabilir <Ntry> banka hareketi bulunamadı." };
  }

  let runningBalances: string[] | null = null;
  if (openingBalance !== null) {
    let cur = decimal(openingBalance);
    const computed: string[] = [];
    for (const item of stagedLines) {
      cur = cur.plus(item.signedDecStr).round(2);
      const isPos = cur.gte(0);
      computed.push(formatSignedDecimalForTurkishSheet(cur.abs().toFixed(2), isPos));
    }
    if (closingBalance === null || cur.eq(decimal(closingBalance).round(2))) {
      runningBalances = computed;
    }
  }

  const rows: string[][] = [STATEMENT_HEADER];
  for (let idx = 0; idx < stagedLines.length; idx++) {
    const balCell =
      runningBalances?.[idx] ??
      (idx === stagedLines.length - 1 && closingBalance !== null
        ? formatSignedDecimalForTurkishSheet(
            decimal(closingBalance).abs().toFixed(2),
            decimal(closingBalance).gte(0),
          )
        : "");
    rows.push([...stagedLines[idx].baseCells, balCell]);
  }

  return {
    ok: true,
    rows,
    format: "camt053",
    statementMeta: {
      statementCurrency: stmtCurrency,
      accountIban,
      openingBalance,
      openingBalanceDate,
      closingBalance,
      closingBalanceDate,
    },
  };
}
