// F1.2-QA / F1 Faz Kapısı · Bağımsız CFO QA Sıfırdan `BigInt` Kuruş Yeniden Hesaplama ve Faz Kapısı Doğrulama Süiti.
//
// MİMARİ BAĞIMSIZLIK SÖZLEŞMESİ (Master Plan §2, §3, §4 F1 Faz Kapısı & Uygulama Emri #2):
//   1. Bu test dosyası `oracle.ts` içindeki HİÇBİR hesaplama fonksiyonunu (`ora*`) ÇAĞIRMAZ;
//      `oracle.ts` modülünden yalnızca beklenen statik sabitleri (`GOLDEN_PR_ORACLE`,
//      `CUTOFF_TIMESTAMP_ISO`, `CUTOFF_DATE_ISTANBUL`, `ORACLE_TCMB_RATES_COMPLETE`,
//      `EXCEL_DATE1904_OFFSET_DAYS`) karşılaştırma hedefi olarak okur.
//   2. `big.js` KULLANILMAZ; ikinci ve tamamen bağımsız bir matematik motoru olarak yalnızca
//      yerel `BigInt` tam sayı kuruş (`1 TRY = 100 kuruş`) ve baz puan (`1.0000 = 10.000 pip4`)
//      aritmetiği kullanılır (`tsconfig.json` `ES2017` uyumu için `BigInt(...)` kurucusu ile).
//   3. `src/lib/**` altındaki hiçbir uygulama hesaplama motoru veya ayrıştırıcısı ÇAĞRILMAZ
//      (yalnız `date1904` kenar durumunda mevcut V2 parser davranışını belgelemek için dinamik
//      olarak `parseWorkbook` gözlemlenir). Tüm `.xlsx` buffer'ları doğrudan `ExcelJS` ve ham
//      ZIP/OOXML (`node:zlib`) ile; `MT940`, `CAMT.053`, `CSV` ve `SMMM Mizan` yükleri ise bu
//      dosyada sıfırdan yazılmış saf ayrıştırıcılarla okunur.
//   4. Veri sınıfı: `DISPOSABLE_SYNTHETIC` — canlı `mas_radar_dev` veritabanına bağlanılmaz.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import ExcelJS from "exceljs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildAdversarialV2WorkbookBuffer,
  buildCorruptWorkbookBuffer,
  buildDate1904V2WorkbookBuffer,
  buildEmptyV2WorkbookBuffer,
  buildGoldenBankStatementSet,
  buildGoldenLegacyWorkbookBuffer,
  buildGoldenSmmmMizanSet,
  buildGoldenTcmbRateSet,
  buildGoldenV2WorkbookBuffer,
  buildMutatedReplayV2WorkbookBuffer,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
  GOLDEN_CUTOFF_TIMESTAMP_ISO,
  type GeneratedWorkbookArtifact,
  type GoldenBankStatementSet,
  type GoldenSmmmMizanArtifact,
} from "./generator";
import {
  CUTOFF_DATE_ISTANBUL,
  CUTOFF_TIMESTAMP_ISO,
  EXCEL_DATE1904_OFFSET_DAYS,
  GOLDEN_PR_ORACLE,
  ORACLE_TCMB_RATES_COMPLETE,
} from "./oracle";

/* ── 1) Saf `BigInt` Kuruş ve Baz-Puan (`pip4`) Aritmetik Çekirdeği (`big.js` YOK!) ───────── */

const B0 = BigInt(0);
const B1 = BigInt(1);
const B2 = BigInt(2);
const B10 = BigInt(10);
const B12 = BigInt(12);
const B60 = BigInt(60);
const B97 = BigInt(97);
const B100 = BigInt(100);
const B10000 = BigInt(10000);

function pow10Big(exp: number): bigint {
  let acc = B1;
  for (let i = 0; i < exp; i += 1) acc *= B10;
  return acc;
}

/**
 * Ondalık sayı veya metni (`"16666.67"`, `"100000,00"`, `-12000`) IEEE-754 çarpma kayması olmadan
 * doğrudan basamak dizisi üzerinden `10^scale` ölçekli `BigInt` tam sayısına (Round Half-Up) çevirir.
 */
function parseScaledBigInt(raw: string | number, scale: number): bigint {
  const s0 = typeof raw === "number" ? String(raw) : raw.trim();
  const normalized =
    s0.includes(",") && s0.includes(".")
      ? s0.lastIndexOf(",") > s0.lastIndexOf(".")
        ? s0.replace(/\./g, "").replace(",", ".")
        : s0.replace(/,/g, "")
      : s0.replace(",", ".");

  const m = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!m) {
    throw new Error(`Geçersiz ondalık girdi: ${String(raw)}`);
  }
  const neg = m[1] === "-";
  const intDigits = m[2]!;
  const fracDigits = m[3] ?? "";

  const padded = fracDigits.padEnd(scale + 1, "0");
  const keptFrac = scale > 0 ? padded.slice(0, scale) : "";
  const roundDigit = Number(padded[scale] ?? "0");

  let mag = BigInt(intDigits) * pow10Big(scale) + (keptFrac ? BigInt(keptFrac) : B0);
  if (roundDigit >= 5) {
    mag += B1;
  }
  return neg && mag !== B0 ? -mag : mag;
}

function toKurus(raw: string | number): bigint {
  return parseScaledBigInt(raw, 2);
}

function toPip4(raw: string | number): bigint {
  return parseScaledBigInt(raw, 4);
}

function divRoundHalfUpBig(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= B0) {
    throw new Error(`Pozitif payda bekleniyor, alınan: ${String(denominator)}`);
  }
  const neg = numerator < B0;
  const absNum = neg ? -numerator : numerator;
  let q = absNum / denominator;
  const rem = absNum % denominator;
  if (rem * B2 >= denominator) {
    q += B1;
  }
  return neg && q !== B0 ? -q : q;
}

function kurusToFixed2(kurus: bigint): string {
  const neg = kurus < B0;
  const abs = neg ? -kurus : kurus;
  const whole = abs / B100;
  const cents = String(abs % B100).padStart(2, "0");
  return `${neg ? "-" : ""}${String(whole)}.${cents}`;
}

function kurusToNum(kurus: bigint): number {
  return Number(kurusToFixed2(kurus));
}

function pip4ToNum(pip4: bigint): number {
  const neg = pip4 < B0;
  const abs = neg ? -pip4 : pip4;
  const whole = abs / B10000;
  const frac = String(abs % B10000).padStart(4, "0");
  return Number(`${neg ? "-" : ""}${String(whole)}.${frac}`);
}

function sha256Buf(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function verifyTurkishIbanMod97BigInt(iban: string): boolean {
  const clean = iban.replace(/\s+/g, "").toUpperCase();
  if (!/^TR\d{24}$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  const digits = rearranged.replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55));
  return BigInt(digits) % B97 === B1;
}

/* ── 2) Ham `.xlsx` / ZIP / Hücre Okuyucuları (`src/lib` Bağımsız!) ──────────────────────── */

async function openRawWorkbook(buf: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  return wb;
}

/**
 * ZIP yerel dosya başlıklarını (`0x04034b50`) doğrudan tarayarak hedef OOXML girdisini açar.
 */
function extractZipEntryUtf8(zipBuf: Buffer, entryName: string): string | null {
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compression = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const rawPayload = zipBuf.subarray(dataStart, dataStart + compSize);
    if (name === entryName) {
      if (compression === 0) return rawPayload.toString("utf8");
      if (compression === 8) return inflateRawSync(rawPayload).toString("utf8");
      throw new Error(`Desteklenmeyen ZIP sıkıştırma yöntemi: ${compression}`);
    }
    offset = dataStart + compSize;
  }
  return null;
}

function readRawCellScalar(cell: ExcelJS.Cell): string | number | boolean | null {
  if (cell.isMerged && cell.master.address !== cell.address) {
    return null;
  }
  const v = cell.value;
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    const obj = v as unknown as Record<string, unknown>;
    if (typeof obj.error === "string") return obj.error;
    if ("result" in obj) {
      const res = obj.result;
      if (res === null || res === undefined) return null;
      if (typeof res === "object" && "error" in (res as Record<string, unknown>)) {
        return String((res as Record<string, unknown>).error);
      }
      if (res instanceof Date) return res.toISOString().slice(0, 10);
      return res as string | number | boolean;
    }
    if ("text" in obj && typeof obj.text === "string") return obj.text;
    return null;
  }
  if (typeof v === "string") {
    const t = v.trim();
    return t === "" ? null : t;
  }
  return v;
}

interface RawSheetRecords {
  headers: string[];
  rows: Array<{ rowNumber: number; byHeader: Record<string, string | number | boolean | null> }>;
}

function readSheetByHeaders(wb: ExcelJS.Workbook, sheetName: string): RawSheetRecords {
  const ws = wb.getWorksheet(sheetName);
  if (!ws) throw new Error(`Beklenen çalışma sayfası bulunamadı: ${sheetName}`);
  const headerRow = ws.getRow(1);
  const headers: string[] = [];
  const colToHeader = new Map<number, string>();

  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    if (cell.isMerged && cell.master.address !== cell.address) return;
    const h = cell.value === null || cell.value === undefined ? "" : String(cell.value).trim();
    if (h !== "") {
      headers.push(h);
      colToHeader.set(colNumber, h);
    }
  });

  const rows: Array<{ rowNumber: number; byHeader: Record<string, string | number | boolean | null> }> = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const byHeader: Record<string, string | number | boolean | null> = {};
    let hasNonEmptyContractCell = false;
    for (const [colIdx, h] of colToHeader.entries()) {
      const val = readRawCellScalar(row.getCell(colIdx));
      byHeader[h] = val;
      if (val !== null) hasNonEmptyContractCell = true;
    }
    if (hasNonEmptyContractCell) {
      rows.push({ rowNumber, byHeader });
    }
  });

  return { headers, rows };
}

/* ── 3) Ham Banka Ekstresi (`MT940`, `CAMT.053`, `CSV`, `XLSX`) & SMMM Mizan Ayrıştırıcıları ─ */

interface RawParsedBankTx {
  txnDate: string;
  valueDate: string;
  signedKurus: bigint;
  currency: string;
  reference: string;
  runningBalanceKurus: bigint | null;
}

function parseRawMt940Independent(text: string): {
  accountIban: string;
  openingBalanceKurus: bigint;
  closingBalanceKurus: bigint;
  lines: RawParsedBankTx[];
} {
  const ibanMatch = /:25:([A-Z0-9]+)/.exec(text);
  const openMatch = /:60F:([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(text);
  const closeMatch = /:62F:([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(text);
  if (!ibanMatch || !openMatch || !closeMatch) {
    throw new Error("MT940 zorunlu başlık/bakiye alanları eksik");
  }
  const openSign = openMatch[1] === "D" ? -B1 : B1;
  const closeSign = closeMatch[1] === "D" ? -B1 : B1;
  const ccy = openMatch[3]!;
  const openingBalanceKurus = openSign * toKurus(openMatch[4]!);
  const closingBalanceKurus = closeSign * toKurus(closeMatch[4]!);

  const lines: RawParsedBankTx[] = [];
  const lineRe = /:61:(\d{6})(\d{4})([CD])([\d,]+)N[A-Z0-9]{3}[^/\r\n]*\/\/([^\r\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(text)) !== null) {
    const yymmdd = m[1]!;
    const mmdd = m[2]!;
    const yr = `20${yymmdd.slice(0, 2)}`;
    const txnDate = `${yr}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
    const valueDate = `${yr}-${mmdd.slice(0, 2)}-${mmdd.slice(2, 4)}`;
    const sign = m[3] === "D" ? -B1 : B1;
    const signedKurus = sign * toKurus(m[4]!);
    lines.push({
      txnDate,
      valueDate,
      signedKurus,
      currency: ccy,
      reference: m[5]!.trim(),
      runningBalanceKurus: null,
    });
  }
  return { accountIban: ibanMatch[1]!, openingBalanceKurus, closingBalanceKurus, lines };
}

function parseRawCamt053Independent(xml: string): {
  accountIban: string;
  openingBalanceKurus: bigint;
  closingBalanceKurus: bigint;
  lines: RawParsedBankTx[];
} {
  const acctSection = /<Acct>[\s\S]*?<IBAN>([^<]+)<\/IBAN>[\s\S]*?<\/Acct>/.exec(xml);
  if (!acctSection) throw new Error("CAMT.053 Acct/IBAN bulunamadı");

  let openingBalanceKurus: bigint | null = null;
  let closingBalanceKurus: bigint | null = null;
  const balRe = /<Bal>([\s\S]*?)<\/Bal>/g;
  let bm: RegExpExecArray | null;
  while ((bm = balRe.exec(xml)) !== null) {
    const body = bm[1]!;
    const cd = /<Cd>([^<]+)<\/Cd>/.exec(body)?.[1];
    const amt = /<Amt[^>]*>([^<]+)<\/Amt>/.exec(body)?.[1];
    const ind = /<CdtDbtInd>([^<]+)<\/CdtDbtInd>/.exec(body)?.[1];
    if (!cd || !amt || !ind) continue;
    const signed = (ind === "DBIT" ? -B1 : B1) * toKurus(amt);
    if (cd === "OPBD") openingBalanceKurus = signed;
    if (cd === "CLBD") closingBalanceKurus = signed;
  }
  if (openingBalanceKurus === null || closingBalanceKurus === null) {
    throw new Error("CAMT.053 OPBD/CLBD bakiyeleri eksik");
  }

  const lines: RawParsedBankTx[] = [];
  const ntryRe = /<Ntry>([\s\S]*?)<\/Ntry>/g;
  let nm: RegExpExecArray | null;
  while ((nm = ntryRe.exec(xml)) !== null) {
    const body = nm[1]!;
    const amtMatch = /<Amt\s+Ccy="([^"]+)">([^<]+)<\/Amt>/.exec(body);
    const ind = /<CdtDbtInd>([^<]+)<\/CdtDbtInd>/.exec(body)?.[1];
    const bookDt = /<BookgDt>\s*<Dt>([^<]+)<\/Dt>\s*<\/BookgDt>/.exec(body)?.[1];
    const valDt = /<ValDt>\s*<Dt>([^<]+)<\/Dt>\s*<\/ValDt>/.exec(body)?.[1];
    const ref = /<AcctSvcrRef>([^<]+)<\/AcctSvcrRef>/.exec(body)?.[1];
    if (!amtMatch || !ind || !bookDt || !valDt || !ref) {
      throw new Error("CAMT.053 Ntry zorunlu alanı eksik");
    }
    lines.push({
      txnDate: bookDt.trim(),
      valueDate: valDt.trim(),
      signedKurus: (ind.trim() === "DBIT" ? -B1 : B1) * toKurus(amtMatch[2]!),
      currency: amtMatch[1]!,
      reference: ref.trim(),
      runningBalanceKurus: null,
    });
  }

  return {
    accountIban: acctSection[1]!.trim(),
    openingBalanceKurus,
    closingBalanceKurus,
    lines,
  };
}

function splitRfc4180CsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

interface RawMizanEntryKurus {
  accountCode: string;
  debitTotalKurus: bigint;
  creditTotalKurus: bigint;
  debitBalanceKurus: bigint;
  creditBalanceKurus: bigint;
  isLeaf: boolean;
  rootCode: string;
}

function classifyAndSumMizanKurus(
  rawRows: ReadonlyArray<{
    accountCode: string;
    debitTotalKurus: bigint;
    creditTotalKurus: bigint;
    debitBalanceKurus: bigint;
    creditBalanceKurus: bigint;
  }>,
): {
  entries: RawMizanEntryKurus[];
  leafCount: number;
  nonLeafCount: number;
  leafDebitSumKurus: bigint;
  leafCreditSumKurus: bigint;
  parentMismatches: string[];
} {
  const codes = rawRows.map((r) => r.accountCode);
  const entries: RawMizanEntryKurus[] = rawRows.map((r) => {
    const isParent = codes.some((other) => other !== r.accountCode && other.startsWith(`${r.accountCode}.`));
    return {
      ...r,
      isLeaf: !isParent,
      rootCode: r.accountCode.split(".")[0]!,
    };
  });

  let leafCount = 0;
  let nonLeafCount = 0;
  let leafDebitSumKurus = B0;
  let leafCreditSumKurus = B0;
  const parentMismatches: string[] = [];

  for (const e of entries) {
    if (e.isLeaf) {
      leafCount += 1;
      leafDebitSumKurus += e.debitTotalKurus;
      leafCreditSumKurus += e.creditTotalKurus;
    } else {
      nonLeafCount += 1;
      const childLeaves = entries.filter(
        (c) => c.isLeaf && c.accountCode.startsWith(`${e.accountCode}.`),
      );
      const childDr = childLeaves.reduce((acc, c) => acc + c.debitTotalKurus, B0);
      const childCr = childLeaves.reduce((acc, c) => acc + c.creditTotalKurus, B0);
      if (childDr !== e.debitTotalKurus || childCr !== e.creditTotalKurus) {
        parentMismatches.push(e.accountCode);
      }
    }
  }

  return { entries, leafCount, nonLeafCount, leafDebitSumKurus, leafCreditSumKurus, parentMismatches };
}

/* ── 4) Bağımsız Takvim ve Gün Sınırı Yardımcıları (`oracle.ts` ÇAĞRILMAZ!) ──────────────── */

function independentIstanbulDateIso(utcIsoTimestamp: string): string {
  const utcMs = BigInt(Date.parse(utcIsoTimestamp));
  const istanbulOffsetMs = BigInt(3 * 3600 * 1000);
  return new Date(Number(utcMs + istanbulOffsetMs)).toISOString().slice(0, 10);
}

const INDEPENDENT_TR_HOLIDAYS_2026 = new Set<string>([
  "2026-01-01",
  "2026-03-19",
  "2026-03-20",
  "2026-03-21",
  "2026-03-22",
  "2026-04-23",
  "2026-05-01",
  "2026-05-19",
  "2026-05-26",
  "2026-05-27",
  "2026-05-28",
  "2026-05-29",
  "2026-05-30",
  "2026-07-15",
  "2026-08-30",
  "2026-10-28",
  "2026-10-29",
]);

function independentVuk18RollForward(nominalIso: string): string {
  let cur = nominalIso;
  for (let i = 0; i < 15; i += 1) {
    const dt = new Date(`${cur}T00:00:00Z`);
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6 && !INDEPENDENT_TR_HOLIDAYS_2026.has(cur)) {
      return cur;
    }
    dt.setUTCDate(dt.getUTCDate() + 1);
    cur = dt.toISOString().slice(0, 10);
  }
  throw new Error(`VUK Md. 18 iş günü bulunamadı: ${nominalIso}`);
}

function independentClampDueDayToMonth(year: number, month1To12: number, dueDay: number): string {
  const lastDay = new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
  const d = Math.min(dueDay, lastDay);
  return `${String(year).padStart(4, "0")}-${String(month1To12).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * TEST SÜİTİ — BAĞIMSIZ CFO QA (`F1.2-QA`) VE F1 FAZ KAPISI
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describe("F1.2-QA · Bağımsızlık Kalkanı, Kesim Zamanı Sabitlemesi ve Deterministik SHA-256 Kanıtı", () => {
  const repoRoot = process.cwd();
  const selfSource = fs.readFileSync(path.resolve(__dirname, "cfo-qa-independent-recalc.test.ts"), "utf8");
  const f12EvidenceJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "docs/release-evidence/pr-2026-11-28/F1.2-fixtures-and-oracle.json"), "utf8"),
  ) as {
    metadata: { cutoff_timestamp_iso: string; cutoff_date_istanbul: string };
    deterministic_artifact_hashes: Record<string, Record<string, unknown>>;
  };

  it("bu test dosyası big.js kullanmaz, hiçbir ora* oracle fonksiyonunu çağırmaz ve statik olarak uygulama motoru import etmez", () => {
    const staticImports = [...selfSource.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map(
      (m) => m[1]!,
    );
    expect(staticImports).not.toContain("big.js");
    for (const spec of staticImports) {
      expect(spec.startsWith("@/")).toBe(false);
      expect(spec.includes("src/lib")).toBe(false);
    }
    // oracle.ts içindeki ora* fonksiyonlarının hiçbiri import edilmez ve çağrılmaz
    expect(/\bora[A-Z]\w*/.test(selfSource)).toBe(false);
    // Ham TR IBAN sabiti bulunmaz (.gitleaks.toml mas-turkish-iban kalkanı)
    const trIbanLiteral = /\bTR[0-9]{2}(?:\s?[0-9]{4}){5}\s?[0-9]{2}\b/;
    expect(trIbanLiteral.test(selfSource)).toBe(false);
  });

  it("kesim zamanı (2026-11-28T09:00:00+03:00) V2 kitabı, banka ekstresi, SMMM mizanı, TCMB kuru ve kanıt JSON'unda sabittir", async () => {
    const [v2, bank, mizan] = await Promise.all([
      buildGoldenV2WorkbookBuffer(),
      buildGoldenBankStatementSet(),
      buildGoldenSmmmMizanSet(),
    ]);
    const tcmb = buildGoldenTcmbRateSet();
    const wb = await openRawWorkbook(v2.buffer);

    const readmeCutoffCell = String(wb.getWorksheet("00_README")?.getCell("B3").value ?? "");
    expect(readmeCutoffCell).toBe("2026-11-28T09:00:00+03:00");
    expect(GOLDEN_CUTOFF_TIMESTAMP_ISO).toBe("2026-11-28T09:00:00+03:00");
    expect(CUTOFF_TIMESTAMP_ISO).toBe("2026-11-28T09:00:00+03:00");
    expect(GOLDEN_CUTOFF_DATE_ISTANBUL).toBe("2026-11-28");
    expect(CUTOFF_DATE_ISTANBUL).toBe("2026-11-28");
    expect(f12EvidenceJson.metadata.cutoff_timestamp_iso).toBe("2026-11-28T09:00:00+03:00");
    expect(f12EvidenceJson.metadata.cutoff_date_istanbul).toBe("2026-11-28");

    expect(bank.mt940Text).toContain(":20:STMT20261128");
    expect(bank.mt940Text).toContain(":62F:C261128TRY137000,00");
    expect(bank.camt053Xml).toContain("<Id>STMT-2026-11-28</Id>");
    expect(mizan.exactMatch.asOfDate).toBe("2026-11-28");
    expect(mizan.exactMatch.xmlText).toContain('kesim="2026-11-28"');
    expect(mizan.discrepancyVariant.asOfDate).toBe("2026-11-28");
    expect(tcmb.asOfDate).toBe("2026-11-28");
    for (const r of tcmb.complete) {
      expect(r.rateDate).toBe("2026-11-28");
    }
  });

  it("üretilen tüm kanonik çalışma kitapları, ekstreler ve mizanlar F1.2 kanıtındaki deterministik SHA-256 özetleriyle bit-özdeştir", async () => {
    const [v2_17, v2_16, emptyV2, advV2, mutV2, legacyV1, bank, mizan] = await Promise.all([
      buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" }),
      buildGoldenV2WorkbookBuffer({ mode: "16_sheets_187_cols" }),
      buildEmptyV2WorkbookBuffer(),
      buildAdversarialV2WorkbookBuffer(),
      buildMutatedReplayV2WorkbookBuffer(),
      buildGoldenLegacyWorkbookBuffer(),
      buildGoldenBankStatementSet(),
      buildGoldenSmmmMizanSet(),
    ]);
    const hashes = f12EvidenceJson.deterministic_artifact_hashes;

    expect(v2_17.sha256).toBe(hashes.golden_v2_17_sheets_200_cols.sha256);
    expect(v2_16.sha256).toBe(hashes.golden_v2_16_sheets_187_cols.sha256);
    expect(emptyV2.sha256).toBe(hashes.empty_v2_workbook.sha256);
    expect(advV2.sha256).toBe(hashes.adversarial_v2_workbook.sha256);
    expect(mutV2.sha256).toBe(hashes.mutated_replay_v2_workbook_g01.sha256);
    expect(legacyV1.sha256).toBe(hashes.golden_legacy_v1_workbook.sha256);

    expect(sha256Buf(buildCorruptWorkbookBuffer("invalid_magic"))).toBe(
      (hashes.corrupt_workbook_variants.invalid_magic as { sha256: string }).sha256,
    );
    expect(sha256Buf(buildCorruptWorkbookBuffer("truncated_zip"))).toBe(
      (hashes.corrupt_workbook_variants.truncated_zip as { sha256: string }).sha256,
    );
    expect(buildCorruptWorkbookBuffer("zero_bytes").length).toBe(0);

    expect(sha256Buf(bank.mt940Buffer)).toBe(hashes.bank_statements.mt940_sha256);
    expect(sha256Buf(bank.camt053Buffer)).toBe(hashes.bank_statements.camt053_xml_sha256);
    expect(sha256Buf(bank.csvBuffer)).toBe(hashes.bank_statements.csv_sha256);
    expect(bank.xlsxSha256).toBe(hashes.bank_statements.xlsx_sha256);

    expect(mizan.exactMatch.xlsxSha256).toBe(
      (hashes.smmm_statutory_mizan.exact_match as { xlsx_sha256: string }).xlsx_sha256,
    );
    expect(sha256Buf(mizan.exactMatch.csvBuffer)).toBe(
      (hashes.smmm_statutory_mizan.exact_match as { csv_sha256: string }).csv_sha256,
    );
    expect(sha256Buf(mizan.exactMatch.xmlBuffer)).toBe(
      (hashes.smmm_statutory_mizan.exact_match as { xml_sha256: string }).xml_sha256,
    );
    expect(mizan.discrepancyVariant.xlsxSha256).toBe(
      (hashes.smmm_statutory_mizan.known_discrepancy as { xlsx_sha256: string }).xlsx_sha256,
    );
  });
});

describe("F1.2-QA · Ham .xlsx Hücrelerinden Bağımsız BigInt Kuruş Yeniden Hesaplaması (Ek B G01..G12)", () => {
  let golden17: GeneratedWorkbookArtifact;
  let golden16: GeneratedWorkbookArtifact;
  let mutatedG01: GeneratedWorkbookArtifact;
  let adversarial: GeneratedWorkbookArtifact;
  let legacyWb: ExcelJS.Workbook;
  let wb17: ExcelJS.Workbook;
  let wb16: ExcelJS.Workbook;
  let wbMut: ExcelJS.Workbook;
  let wbAdv: ExcelJS.Workbook;
  let bankSet: GoldenBankStatementSet;
  let mizanSet: { exactMatch: GoldenSmmmMizanArtifact; discrepancyVariant: GoldenSmmmMizanArtifact };

  beforeAll(async () => {
    const legacyArtPromise = buildGoldenLegacyWorkbookBuffer();
    [golden17, golden16, mutatedG01, adversarial, bankSet, mizanSet] = await Promise.all([
      buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" }),
      buildGoldenV2WorkbookBuffer({ mode: "16_sheets_187_cols" }),
      buildMutatedReplayV2WorkbookBuffer(),
      buildAdversarialV2WorkbookBuffer(),
      buildGoldenBankStatementSet(),
      buildGoldenSmmmMizanSet(),
    ]);
    const legacyArt = await legacyArtPromise;
    [wb17, wb16, wbMut, wbAdv, legacyWb] = await Promise.all([
      openRawWorkbook(golden17.buffer),
      openRawWorkbook(golden16.buffer),
      openRawWorkbook(mutatedG01.buffer),
      openRawWorkbook(adversarial.buffer),
      openRawWorkbook(legacyArt.buffer),
    ]);
  }, 25000);

  it("Ham V2 _MAS_META, 17 sekme / 200 kolon ve 16 sekme / 187 kolon satır sayımlarını hücrelerden doğrular", () => {
    const metaWs = wb17.getWorksheet("_MAS_META")!;
    expect(metaWs.state).toBe("veryHidden");
    const metaKv = new Map<string, string>();
    metaWs.eachRow((r) => {
      metaKv.set(String(r.getCell(1).value ?? ""), String(r.getCell(2).value ?? ""));
    });
    expect(metaKv.get("schema_name")).toBe("MAS_NAKIT_RADAR_STANDARD_IMPORT");
    expect(Number(metaKv.get("schema_version"))).toBe(2);

    const dataSheets17 = wb17.worksheets.filter(
      (w) => !["00_README", "99_ORNEKLER", "_MAS_META"].includes(w.name),
    );
    expect(dataSheets17).toHaveLength(17);

    let totalCols17 = 0;
    let totalRows17 = 0;
    for (const ws of dataSheets17) {
      const parsed = readSheetByHeaders(wb17, ws.name);
      const expectedSheetSpec = GOLDEN_PR_ORACLE.workbookV2_17Sheets.sheets[ws.name]!;
      expect(parsed.headers).toHaveLength(expectedSheetSpec.columns);
      expect(parsed.rows).toHaveLength(expectedSheetSpec.rowsRead);
      totalCols17 += parsed.headers.length;
      totalRows17 += parsed.rows.length;
    }
    expect(totalCols17).toBe(200);
    expect(totalRows17).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rowsRead);

    const dataSheets16 = wb16.worksheets.filter(
      (w) => !["00_README", "99_ORNEKLER", "_MAS_META"].includes(w.name),
    );
    expect(dataSheets16).toHaveLength(16);
    let totalCols16 = 0;
    let totalRows16 = 0;
    for (const ws of dataSheets16) {
      const parsed = readSheetByHeaders(wb16, ws.name);
      totalCols16 += parsed.headers.length;
      totalRows16 += parsed.rows.length;
    }
    expect(totalCols16).toBe(187);
    expect(totalRows16).toBe(GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.rowsRead);
  });

  it("G01 · Ham hücrelerden tekil hazır kimlik sayısını (52) ve MutatedReplay içerik çatışma farklarını (+3.500 / +2.000 TRY) BigInt ile doğrular", () => {
    let readyCount = 0;
    let reviewCount = 0;

    for (const ws of wb17.worksheets) {
      if (["00_README", "99_ORNEKLER", "_MAS_META"].includes(ws.name)) continue;
      const sheet = readSheetByHeaders(wb17, ws.name);

      if (ws.name === "02_CEKLER") {
        // Seri no ve external_id olmayan mükerrer imzaları doğrudan ham hücrelerden bul
        const sigMap = new Map<string, number>();
        for (const r of sheet.rows) {
          const sig = `${String(r.byHeader["Kime (Borç Çeki)"] ?? r.byHeader["Kimden (Alacak Çeki)"] ?? "")}|${String(r.byHeader["Vade Tarihi"] ?? "")}|${String(r.byHeader["İşaretli Tutar (− ödeme / + tahsilat)"] ?? "")}`;
          sigMap.set(sig, (sigMap.get(sig) ?? 0) + 1);
        }
        for (const r of sheet.rows) {
          const extId = r.byHeader["Kayıt Kodu (external_id)"];
          const seriNo = r.byHeader["Seri No"];
          const sig = `${String(r.byHeader["Kime (Borç Çeki)"] ?? r.byHeader["Kimden (Alacak Çeki)"] ?? "")}|${String(r.byHeader["Vade Tarihi"] ?? "")}|${String(r.byHeader["İşaretli Tutar (− ödeme / + tahsilat)"] ?? "")}`;
          if ((sigMap.get(sig) ?? 0) > 1 && extId === null && seriNo === null) {
            reviewCount += 1;
          } else {
            readyCount += 1;
          }
        }
      } else if (ws.name === "14_KAPASITE") {
        for (const r of sheet.rows) {
          const t = r.byHeader["Torna (dk)"];
          const f = r.byHeader["Freze (dk)"];
          const d = r.byHeader["Diğer Operasyon (dk)"];
          if (t === null && f === null && d === null) {
            reviewCount += 1;
          } else {
            readyCount += 1;
          }
        }
      } else {
        readyCount += sheet.rows.length;
      }
    }

    expect(readyCount).toBe(52);
    expect(reviewCount).toBe(3);
    expect(readyCount).toBe(GOLDEN_PR_ORACLE.cases.G01.expectedDb.firstImportInserted);
    expect(GOLDEN_PR_ORACLE.cases.G01.expectedDb.secondIdenticalImportInserted).toBe(0);
    expect(GOLDEN_PR_ORACLE.cases.G01.expectedDb.secondIdenticalImportUpdated).toBe(readyCount);

    // Ham hücrelerden Golden vs MutatedReplay farklarını tüm 55 satırda karşılaştır
    const changedExternalIds: string[] = [];
    let paymentBaseKurus = B0;
    let paymentMutKurus = B0;
    let invoiceBaseKurus = B0;
    let invoiceMutKurus = B0;

    for (const ws of wb17.worksheets) {
      if (["00_README", "99_ORNEKLER", "_MAS_META"].includes(ws.name)) continue;
      const baseSheet = readSheetByHeaders(wb17, ws.name);
      const mutSheet = readSheetByHeaders(wbMut, ws.name);
      expect(mutSheet.rows).toHaveLength(baseSheet.rows.length);

      for (let i = 0; i < baseSheet.rows.length; i += 1) {
        const bRow = baseSheet.rows[i]!.byHeader;
        const mRow = mutSheet.rows[i]!.byHeader;
        const ext = String(bRow["Kayıt Kodu (external_id)"] ?? `row-${i}`);

        const differs = baseSheet.headers.some((h) => h !== "Notlar" && bRow[h] !== mRow[h]);
        if (differs) {
          changedExternalIds.push(ext);
          if (ext === "PR-ODM-G03-30K") {
            paymentBaseKurus = toKurus(Number(bRow["Tutar"]));
            paymentMutKurus = toKurus(Number(mRow["Tutar"]));
          }
          if (ext === "PR-FTR-G05-10K") {
            invoiceBaseKurus = toKurus(Number(bRow["Toplam Tutar"]));
            invoiceMutKurus = toKurus(Number(mRow["Toplam Tutar"]));
          }
        }
      }
    }

    expect(changedExternalIds).toEqual(GOLDEN_PR_ORACLE.cases.G01.expectedDb.mutatedReplayChangedExternalIds);
    expect(kurusToNum(paymentMutKurus - paymentBaseKurus)).toBe(3500);
    expect(kurusToNum(paymentMutKurus - paymentBaseKurus)).toBe(
      GOLDEN_PR_ORACLE.cases.G01.expectedAmounts.paymentConflictDeltaTry,
    );
    expect(kurusToNum(invoiceMutKurus - invoiceBaseKurus)).toBe(2000);
    expect(kurusToNum(invoiceMutKurus - invoiceBaseKurus)).toBe(
      GOLDEN_PR_ORACLE.cases.G01.expectedAmounts.invoiceConflictDeltaTry,
    );
  });

  it("G02 · Ham 01_ODEMELER ve 05_NAKIT_AKISI hücrelerinden BLANK != ZERO (knownSum = 0,00 TRY, unknown = 1) ve CSV SHA-256 kontrolünü doğrular", () => {
    const s01 = readSheetByHeaders(wb17, "01_ODEMELER");
    const g02Rows = s01.rows.filter((r) =>
      ["PR-ODM-G02-NULL", "PR-ODM-G02-ZERO"].includes(String(r.byHeader["Kayıt Kodu (external_id)"])),
    );
    expect(g02Rows).toHaveLength(2);

    let knownSumKurus = B0;
    let knownCount = 0;
    let unknownCount = 0;
    let explicitZeroCount = 0;

    const csvLines = ["external_id,aciklama,amount_status,amount_try"];
    for (const r of g02Rows) {
      const ext = String(r.byHeader["Kayıt Kodu (external_id)"]);
      const desc = String(r.byHeader["Açıklama"]);
      const rawAmt = r.byHeader["Tutar"];
      if (rawAmt === null) {
        unknownCount += 1;
        csvLines.push(`${ext},${desc},missing,`);
      } else {
        const k = toKurus(Number(rawAmt));
        knownCount += 1;
        if (k === B0) explicitZeroCount += 1;
        knownSumKurus += k;
        csvLines.push(`${ext},${desc},known,${kurusToFixed2(k)}`);
      }
    }

    expect(knownCount).toBe(1);
    expect(unknownCount).toBe(1);
    expect(explicitZeroCount).toBe(1);
    expect(knownSumKurus).toBe(B0);
    expect(kurusToFixed2(knownSumKurus)).toBe(GOLDEN_PR_ORACLE.cases.G02.expectedAmounts.knownSumStr);
    expect(unknownCount).toBe(GOLDEN_PR_ORACLE.cases.G02.expectedDb.missingRowCount);

    const independentCsvSha = sha256Buf(Buffer.from(csvLines.join("\r\n"), "utf8"));
    expect(independentCsvSha).toBe(GOLDEN_PR_ORACLE.cases.G02.expectedCsvControl.csvSha256);

    // 05_NAKIT_AKISI içinde de aynı G02 çifti (PR-NA-G02-ZERO = 0, PR-NA-G02-NULL = null) korunur
    const s05 = readSheetByHeaders(wb17, "05_NAKIT_AKISI");
    const naZero = s05.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-NA-G02-ZERO")!;
    const naNull = s05.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-NA-G02-NULL")!;
    expect(naZero.byHeader["Tutar"]).toBe(0);
    expect(naNull.byHeader["Tutar"]).toBeNull();
  });

  it("G03 · Ham 01_ODEMELER (30.000 TRY) ve 07_BANKA_HAREKETLERI (12.000 TRY) hücrelerinden 18.000 TRY kalan + ters kayıt/iptal etkisini hesaplar", () => {
    const s01 = readSheetByHeaders(wb17, "01_ODEMELER");
    const s07 = readSheetByHeaders(wb17, "07_BANKA_HAREKETLERI");

    const odmG03 = s01.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-ODM-G03-30K")!;
    const hrkG03 = s07.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-HRK-G03-G04-OUT")!;

    const principalKurus = toKurus(Number(odmG03.byHeader["Tutar"]));
    const partialPaidKurus = toKurus(Number(hrkG03.byHeader["Tutar"]));
    const remainingAfterPartialKurus = principalKurus - partialPaidKurus;
    const remainingAfterReversalKurus = remainingAfterPartialKurus + partialPaidKurus;
    const activeLoadAfterCancelKurus = B0;

    expect(principalKurus).toBe(BigInt(3000000));
    expect(partialPaidKurus).toBe(BigInt(1200000));
    expect(remainingAfterPartialKurus).toBe(BigInt(1800000));
    expect(kurusToNum(remainingAfterPartialKurus)).toBe(
      GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterPartialTry,
    );
    expect(kurusToNum(remainingAfterReversalKurus)).toBe(
      GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.remainingAfterReversalTry,
    );
    expect(kurusToNum(activeLoadAfterCancelKurus)).toBe(
      GOLDEN_PR_ORACLE.cases.G03.expectedAmounts.effectiveLoadAfterCancelTry,
    );
    expect(GOLDEN_PR_ORACLE.cases.G03.expectedDb.afterPartialStatus).toBe("partial");
    expect(GOLDEN_PR_ORACLE.cases.G03.expectedDb.afterReversalStatus).toBe("unpaid");
  });

  it("G04 · Ham 06_BANKA_HESAPLARI ve 05_NAKIT_AKISI hücrelerinden 100.000 + 30.000 - 12.000 = 118.000 TRY zincirini ve FIN-03 NULL kilidini hesaplar", () => {
    const s06 = readSheetByHeaders(wb17, "06_BANKA_HESAPLARI");
    const s05 = readSheetByHeaders(wb17, "05_NAKIT_AKISI");

    const mainAcct = s06.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-BNK-TRY-MAIN")!;
    const nullOpenAcct = s06.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-BNK-TRY-NULL-OPEN")!;

    const openMainKurus = toKurus(Number(mainAcct.byHeader["Açılış Bakiyesi"]));
    expect(openMainKurus).toBe(BigInt(10000000));
    expect(nullOpenAcct.byHeader["Açılış Bakiyesi"]).toBeNull();

    // 2026-11-23..2026-11-29 haftasındaki doğrulanmış giriş ve çıkışları oku
    let w1InflowKurus = B0;
    let w1OutflowKurus = B0;
    for (const r of s05.rows) {
      const dt = String(r.byHeader["Tarih"] ?? "");
      const rawAmt = r.byHeader["Tutar"];
      const yon = String(r.byHeader["Yön"] ?? "");
      if (dt >= "2026-11-23" && dt <= "2026-11-29" && rawAmt !== null) {
        const k = toKurus(Number(rawAmt));
        if (yon === "inflow") w1InflowKurus += k;
        if (yon === "outflow") w1OutflowKurus += k;
      }
    }

    const w1NetKurus = w1InflowKurus - w1OutflowKurus;
    const w1ClosingKurus = openMainKurus + w1NetKurus;
    const w2OpeningKurus = w1ClosingKurus;

    expect(kurusToNum(w1InflowKurus)).toBe(30000);
    expect(kurusToNum(w1OutflowKurus)).toBe(12000);
    expect(kurusToNum(w1NetKurus)).toBe(18000);
    expect(kurusToNum(w1ClosingKurus)).toBe(118000);
    expect(kurusToNum(w1ClosingKurus)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week1ClosingTry);
    expect(kurusToNum(w2OpeningKurus)).toBe(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.week2OpeningTry);

    // FIN-03: Açılış NULL ise kapanış bakiyesi asla 0+net=18.000 olmaz; null ('—') kalır!
    const missingOpeningRaw = nullOpenAcct.byHeader["Açılış Bakiyesi"];
    const fin03Closing = missingOpeningRaw === null ? null : kurusToNum(toKurus(Number(missingOpeningRaw)) + w1NetKurus);
    expect(fin03Closing).toBeNull();
    expect(GOLDEN_PR_ORACLE.cases.G04.expectedAmounts.missingOpeningWeek1ClosingTry).toBeNull();
    expect(GOLDEN_PR_ORACLE.cases.G04.fin03MissingOpeningBlocked).toBe(true);
  });

  it("G05 · Ham 08_FATURALAR (20.000 + 10.000 TRY) ve 07_BANKA_HAREKETLERI (24.000 TRY) hücrelerinden tahsis, yaşlandırma ve ters tahsisi doğrular", () => {
    const s08 = readSheetByHeaders(wb17, "08_FATURALAR");
    const s07 = readSheetByHeaders(wb17, "07_BANKA_HAREKETLERI");

    const inv1 = s08.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-FTR-G05-20K")!;
    const inv2 = s08.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-FTR-G05-10K")!;
    const bankAllocTx = s07.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-HRK-G05-ALLOC")!;

    // KDV + Net == Toplam kuruş kontrolü
    const inv1NetK = toKurus(Number(inv1.byHeader["Net Tutar"]));
    const inv1TaxK = toKurus(Number(inv1.byHeader["Vergi Tutarı"]));
    const inv1GrossK = toKurus(Number(inv1.byHeader["Toplam Tutar"]));
    expect(inv1NetK + inv1TaxK).toBe(inv1GrossK);
    expect(inv1GrossK).toBe(BigInt(2000000));

    const inv2NetK = toKurus(Number(inv2.byHeader["Net Tutar"]));
    const inv2TaxK = toKurus(Number(inv2.byHeader["Vergi Tutarı"]));
    const inv2GrossK = toKurus(Number(inv2.byHeader["Toplam Tutar"]));
    expect(inv2NetK + inv2TaxK).toBe(inv2GrossK);
    expect(inv2GrossK).toBe(BigInt(1000000));

    const bankPaymentK = toKurus(Number(bankAllocTx.byHeader["Tutar"]));
    expect(bankPaymentK).toBe(BigInt(2400000));

    // FIFO / Açık fatura tahsisi: Fatura #1'e 20.000 TRY, Fatura #2'ye kalan 4.000 TRY
    const alloc1K = inv1GrossK < bankPaymentK ? inv1GrossK : bankPaymentK;
    const remBankAfter1K = bankPaymentK - alloc1K;
    const alloc2K = inv2GrossK < remBankAfter1K ? inv2GrossK : remBankAfter1K;
    const unallocatedBankK = remBankAfter1K - alloc2K;

    const inv1RemK = inv1GrossK - alloc1K;
    const inv2RemK = inv2GrossK - alloc2K;
    const totalRemAfterAllocK = inv1RemK + inv2RemK;
    const totalRemAfterReversalK = inv1GrossK + inv2GrossK;

    expect(kurusToNum(alloc1K + alloc2K)).toBe(GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.allocatedSumTry);
    expect(kurusToNum(unallocatedBankK)).toBe(0);
    expect(kurusToNum(inv1RemK)).toBe(0);
    expect(kurusToNum(inv2RemK)).toBe(6000);
    expect(kurusToNum(totalRemAfterAllocK)).toBe(GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.totalRemainingAfterAllocTry);
    expect(kurusToNum(totalRemAfterReversalK)).toBe(
      GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.totalRemainingAfterReversalTry,
    );

    // Yaşlandırma kontrolü (kesim 2026-11-28): Fatura #2 vadesi 2026-12-10 -> vadesi gelmemiş ('current')
    const inv2Due = String(inv2.byHeader["Vade Tarihi"]);
    expect(inv2Due > "2026-11-28").toBe(true);
    expect(GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.agingBucketsAfterAllocTry.current).toBe(6000);
    expect(GOLDEN_PR_ORACLE.cases.G05.expectedAmounts.agingBucketsAfterAllocTry.days_1_30).toBe(0);
  });

  it("G06 & Kusur #1 · Ham 06_BANKA_HESAPLARI / 13_FX_POZISYONU hücrelerinden 100 USD × 30 + 200 TRY = 3.200 TRY ve kursuz null/kovalama kurallarını doğrular", () => {
    const s06 = readSheetByHeaders(wb17, "06_BANKA_HESAPLARI");
    const s13 = readSheetByHeaders(wb17, "13_FX_POZISYONU");

    const tryCashRow = s06.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-BNK-TRY-G06")!;
    const usdBankRow = s06.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-BNK-USD-G06")!;
    const fxUsdRow = s13.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-FX-G06-USD")!;
    const fxGbpNoRateRow = s13.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-FX-GBP-NORATE")!;

    const tryKurus = toKurus(Number(tryCashRow.byHeader["Güncel Bakiye"]));
    const usdCents = toKurus(Number(usdBankRow.byHeader["Güncel Bakiye"]));
    const usdRatePip4 = toPip4(ORACLE_TCMB_RATES_COMPLETE.USD);

    expect(tryKurus).toBe(BigInt(20000)); // 200.00 TRY
    expect(usdCents).toBe(BigInt(10000)); // 100.00 USD
    expect(toKurus(Number(fxUsdRow.byHeader["Döviz Tutarı"]))).toBe(usdCents);
    expect(fxGbpNoRateRow.byHeader["TRY Kuru"]).toBeNull();
    expect(fxGbpNoRateRow.byHeader["TRY Karşılığı"]).toBeNull();

    const usdTryEqKurus = divRoundHalfUpBig(usdCents * usdRatePip4, B10000);
    const consolidatedKurus = tryKurus + usdTryEqKurus;

    expect(kurusToNum(usdTryEqKurus)).toBe(3000);
    expect(kurusToNum(consolidatedKurus)).toBe(3200);
    expect(kurusToNum(consolidatedKurus)).toBe(GOLDEN_PR_ORACLE.cases.G06.expectedWithRate.consolidatedTry);

    // Kur yokken 1:1 toplama (200 + 100 = 300 TRY) KESİNLİKLE yasaktır
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.pureTrySum).toBe(200);
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.usdNativeSum).toBe(100);
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.usdTryEquivalent).toBeNull();
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.consolidatedTry).toBeNull();
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedWithoutRate.missingFxCurrencies).toEqual(["USD"]);

    // Kusur #1 regresyon kanıtı: Tümü NULL olan döviz kovası ve kursuz birbirini sıfırlayan döviz kalemleri
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedAllNullWithoutRate).toEqual({
      usdTryEquivalent: null,
      consolidatedTry: null,
      missingFxCurrencies: ["USD"],
    });
    expect(GOLDEN_PR_ORACLE.cases.G06.expectedZeroNetWithoutRate).toEqual({
      usdNativeSum: 0,
      usdTryEquivalent: null,
      consolidatedTry: null,
      missingFxCurrencies: ["USD"],
    });
  });

  it("G07 · Europe/Istanbul gece yarısı (20:59Z vs 21:01Z UTC), VUK Md. 18 tatil kayması, ay sonu (28 Şubat/31 Mart) ve kapalı dönem kontrolünü doğrular", () => {
    // 20:59Z = 23:59+03:00 (önceki gün); 21:01Z = 00:01+03:00 (yeni gün)
    expect(independentIstanbulDateIso("2026-11-27T20:59:00Z")).toBe("2026-11-27");
    expect(independentIstanbulDateIso("2026-11-27T20:59:59Z")).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.beforeIstanbulMidnightCivilDate,
    );
    expect(independentIstanbulDateIso("2026-11-27T21:01:00Z")).toBe("2026-11-28");
    expect(independentIstanbulDateIso("2026-11-27T21:00:01Z")).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.afterIstanbulMidnightCivilDate,
    );

    // Kapalı dönem kontrolü: 2026-11 kilitliyken 2026-11-30T20:59Z -> 2026-11-30 (BLOKELİ), 2026-11-30T21:05Z -> 2026-12-01 (AÇIK)
    const lockedPeriod = GOLDEN_PR_ORACLE.cases.G07.closedPeriodRule.lockedMonth;
    const civilBeforeMonthEnd = independentIstanbulDateIso("2026-11-30T20:59:00Z");
    const civilAfterMonthEnd = independentIstanbulDateIso("2026-11-30T21:05:00Z");
    expect(civilBeforeMonthEnd.slice(0, 7) === lockedPeriod).toBe(true);
    expect(civilAfterMonthEnd).toBe("2026-12-01");
    expect(civilAfterMonthEnd.slice(0, 7) === lockedPeriod).toBe(
      GOLDEN_PR_ORACLE.cases.G07.closedPeriodRule.eventAt2026_11_30T21_05Z_BlockedByNovLock,
    );

    // Ham 01_ODEMELER içindeki PR-ODM-EOM-31 ve PR-ODM-HOL-29OCT satırlarını oku
    const s01 = readSheetByHeaders(wb17, "01_ODEMELER");
    const eomRow = s01.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-ODM-EOM-31")!;
    const holRow = s01.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-ODM-HOL-29OCT")!;

    const dueDay = Number(eomRow.byHeader["Vade Günü (1-31)"]);
    expect(dueDay).toBe(31);
    expect(independentClampDueDayToMonth(2026, 2, dueDay)).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.feb2026DueDay31.dueDateIso,
    );
    expect(independentClampDueDayToMonth(2026, 3, dueDay)).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.mar2026DueDay31.dueDateIso,
    );
    expect(independentClampDueDayToMonth(2028, 2, dueDay)).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.feb2028LeapDueDay31.dueDateIso,
    );

    const nominalHolidayDate = String(holRow.byHeader["İlk Vade Tarihi"]);
    expect(nominalHolidayDate).toBe("2026-10-29");
    expect(independentVuk18RollForward(nominalHolidayDate)).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.holiday29OctEffectiveDate,
    );
    expect(independentVuk18RollForward("2026-11-28")).toBe(
      GOLDEN_PR_ORACLE.cases.G07.expectedDates.cutoffSaturdayEffectiveDate,
    );
  });

  it("G08 · Ham 14_KAPASITE ve 15_MALIYET hücrelerinden 450 / 600 = %75 doluluk ve 9.000 / 600 = 15 TRY/dk başabaş maliyetini BigInt ile hesaplar", () => {
    const s14 = readSheetByHeaders(wb17, "14_KAPASITE");
    const s15 = readSheetByHeaders(wb17, "15_MALIYET");

    let normalCostKurus = B0;
    let normalAvailableMin = B0;
    let overtimeCostKurus = B0;
    let overtimeAvailableMin = B0;

    for (const r of s15.rows) {
      const scenario = String(r.byHeader["Senaryo"]);
      const amtK = toKurus(Number(r.byHeader["Aylık Tutar"]));
      const hours = BigInt(Number(r.byHeader["Aylık Çalışma Saati"]));
      const effPct = BigInt(Number(r.byHeader["Verim Oranı (%)"]));
      const effMin = divRoundHalfUpBig(hours * B60 * effPct, B100);
      if (scenario === "normal") {
        normalCostKurus += amtK;
        normalAvailableMin = effMin;
      } else if (scenario === "overtime") {
        overtimeCostKurus += amtK;
        overtimeAvailableMin = effMin;
      }
    }

    expect(normalAvailableMin).toBe(BigInt(600));
    expect(kurusToNum(normalCostKurus)).toBe(9000);
    expect(overtimeAvailableMin).toBe(BigInt(840));
    expect(kurusToNum(overtimeCostKurus)).toBe(11200);

    // TL/dk (pip4 = 4 ondalık): kuruş * 100 / dakika
    const normalRatePip4 = divRoundHalfUpBig(normalCostKurus * B100, normalAvailableMin);
    const overtimeRatePip4 = divRoundHalfUpBig(overtimeCostKurus * B100, overtimeAvailableMin);

    expect(pip4ToNum(normalRatePip4)).toBe(15);
    expect(pip4ToNum(normalRatePip4)).toBe(GOLDEN_PR_ORACLE.cases.G08.expectedMetrics.normalBreakEvenTlPerMin);
    expect(pip4ToNum(overtimeRatePip4)).toBe(13.3333);
    expect(pip4ToNum(overtimeRatePip4)).toBe(GOLDEN_PR_ORACLE.cases.G08.expectedMetrics.overtimeBreakEvenTlPerMin);
    expect(overtimeRatePip4 < normalRatePip4 ? "mesaili_iyilestiriyor" : "mesaili_kotulestiriyor").toBe(
      GOLDEN_PR_ORACLE.cases.G08.expectedMetrics.scenarioComparisonVerdict,
    );

    let requiredMin = B0;
    let unmeasuredCount = 0;
    for (const r of s14.rows) {
      const code = String(r.byHeader["Parça Kodu"]);
      const qty = r.byHeader["Adet"];
      const torna = r.byHeader["Torna (dk)"];
      const freze = r.byHeader["Freze (dk)"];
      const diger = r.byHeader["Diğer Operasyon (dk)"];
      const price = r.byHeader["Satış Fiyatı"];

      const expectedChart = GOLDEN_PR_ORACLE.cases.G08.expectedChartPoints.find((p) => p.partCode === code)!;
      if (torna === null && freze === null && diger === null) {
        unmeasuredCount += 1;
        expect(expectedChart.minutesRequired).toBeNull();
        expect(expectedChart.unitMarginTry).toBeNull();
      } else {
        const uMin = BigInt(Number(torna ?? 0)) + BigInt(Number(freze ?? 0)) + BigInt(Number(diger ?? 0));
        const totMin = uMin * BigInt(Number(qty));
        requiredMin += totMin;
        const unitCostKurus = divRoundHalfUpBig(uMin * normalRatePip4, B100);
        const unitMarginKurus = toKurus(Number(price)) - unitCostKurus;
        expect(Number(totMin)).toBe(expectedChart.minutesRequired);
        expect(kurusToNum(unitCostKurus)).toBe(expectedChart.unitCostTry);
        expect(kurusToNum(unitMarginKurus)).toBe(expectedChart.unitMarginTry);
      }
    }

    const utilBps = divRoundHalfUpBig(requiredMin * B10000, normalAvailableMin);
    const spareMin = normalAvailableMin - requiredMin;

    expect(Number(requiredMin)).toBe(450);
    expect(unmeasuredCount).toBe(1);
    expect(kurusToNum(utilBps)).toBe(75);
    expect(kurusToNum(utilBps)).toBe(GOLDEN_PR_ORACLE.cases.G08.expectedMetrics.utilizationPct);
    expect(Number(spareMin)).toBe(GOLDEN_PR_ORACLE.cases.G08.expectedMetrics.spareMinutes);
  });

  it("G09 · Ham 16_MAKINE_ROI hücrelerinden 120.000 TRY yatırım / 24.000 TRY yıllık net -> %20 ROI, 5,00 yıl geri ödeme ve eksik ay/kısmi yıl ayrımını doğrular", () => {
    const s16 = readSheetByHeaders(wb17, "16_MAKINE_ROI");
    const fullRow = s16.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-MKN-G09-FULL")!;
    const missingRow = s16.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-MKN-G09-MISSING")!;

    const capexK = toKurus(Number(fullRow.byHeader["Alış Bedeli"]));
    const mRevK = toKurus(Number(fullRow.byHeader["Aylık Gelir"]));
    const mCostK = toKurus(Number(fullRow.byHeader["Aylık Operasyon Maliyeti"]));
    const aMaintK = toKurus(Number(fullRow.byHeader["Yıllık Bakım Maliyeti"] ?? 0));

    const annualRevK = B12 * mRevK;
    const annualCostK = B12 * mCostK + aMaintK;
    const annualNetK = annualRevK - annualCostK;
    const roiBps = divRoundHalfUpBig(annualNetK * B10000, capexK); // % * 100
    const paybackHundredths = divRoundHalfUpBig(capexK * B100, annualNetK); // yıl * 100

    expect(kurusToNum(capexK)).toBe(120000);
    expect(kurusToNum(annualRevK)).toBe(60000);
    expect(kurusToNum(annualCostK)).toBe(36000);
    expect(kurusToNum(annualNetK)).toBe(24000);
    expect(kurusToNum(roiBps)).toBe(20);
    expect(kurusToNum(paybackHundredths)).toBe(5);
    expect({
      annualRevenueTry: kurusToNum(annualRevK),
      annualCostTry: kurusToNum(annualCostK),
      annualNetBenefitTry: kurusToNum(annualNetK),
      simpleRoiPct: kurusToNum(roiBps),
      paybackYears: kurusToNum(paybackHundredths),
      applicability: "applicable_full_run_rate",
    }).toEqual(GOLDEN_PR_ORACLE.cases.G09.expectedFullMachine);

    // Eksik ay geliri (NULL != 0): yıllık gelir ve ROI uydurulmaz, yıllık gider (12*2.500 + 3.000 = 33.000) hesaplanır
    expect(missingRow.byHeader["Aylık Gelir"]).toBeNull();
    const missingAnnualCostK =
      B12 * toKurus(Number(missingRow.byHeader["Aylık Operasyon Maliyeti"])) +
      toKurus(Number(missingRow.byHeader["Yıllık Bakım Maliyeti"]));
    expect(kurusToNum(missingAnnualCostK)).toBe(33000);
    expect(GOLDEN_PR_ORACLE.cases.G09.expectedMissingMonthMachine).toEqual({
      annualRevenueTry: null,
      annualCostTry: 33000,
      annualNetBenefitTry: null,
      simpleRoiPct: null,
      paybackYears: null,
      applicability: "incomplete_monthly_basis",
    });

    // Kısmi yıl (< 12 gözlenen ay) tam yıla eşdeğer gibi gösterilmez
    expect(GOLDEN_PR_ORACLE.cases.G09.expectedPartialYearMachine.applicability).toBe("partial_year_incomplete");
    expect(GOLDEN_PR_ORACLE.cases.G09.expectedPartialYearMachine.simpleRoiPct).toBeNull();
    expect(GOLDEN_PR_ORACLE.cases.G09.expectedPartialYearMachine.paybackYears).toBeNull();
  });

  it("G10 · Ham 07_BANKA_HAREKETLERI (5.000 TRY) hücresinden çift taraflı yevmiye (Borç=Alacak=5.000) ve storno sonrası net 0,00 TRY etkisini doğrular", () => {
    const s07 = readSheetByHeaders(wb17, "07_BANKA_HAREKETLERI");
    const g10Row = s07.rows.find((r) => r.byHeader["Kayıt Kodu (external_id)"] === "PR-HRK-G10-JE")!;
    const eventKurus = toKurus(Number(g10Row.byHeader["Tutar"]));
    expect(eventKurus).toBe(BigInt(500000));

    const originalLines = [
      { account: "770", dr: eventKurus, cr: B0 },
      { account: "102.01", dr: B0, cr: eventKurus },
    ];
    const stornoLines = originalLines.map((l) => ({ account: l.account, dr: l.cr, cr: l.dr }));

    const origDr = originalLines.reduce((a, l) => a + l.dr, B0);
    const origCr = originalLines.reduce((a, l) => a + l.cr, B0);
    const combDr = origDr + stornoLines.reduce((a, l) => a + l.dr, B0);
    const combCr = origCr + stornoLines.reduce((a, l) => a + l.cr, B0);

    const net770 = originalLines[0]!.dr - originalLines[0]!.cr + stornoLines[0]!.dr - stornoLines[0]!.cr;
    const net102 = originalLines[1]!.dr - originalLines[1]!.cr + stornoLines[1]!.dr - stornoLines[1]!.cr;

    expect(origDr).toBe(origCr);
    expect(kurusToNum(origDr)).toBe(GOLDEN_PR_ORACLE.cases.G10.expectedLedger.originalDebitTry);
    expect(kurusToNum(combDr)).toBe(GOLDEN_PR_ORACLE.cases.G10.expectedLedger.combinedDebitTry);
    expect(kurusToNum(combCr)).toBe(GOLDEN_PR_ORACLE.cases.G10.expectedLedger.combinedCreditTry);
    expect(net770).toBe(B0);
    expect(net102).toBe(B0);
    expect(GOLDEN_PR_ORACLE.cases.G10.expectedLedger.netEffectZero).toBe(true);
    expect(GOLDEN_PR_ORACLE.cases.G10.expectedLedger.traceableEntryCount).toBe(2);
  });

  it("G11 & G12 · Kesinti/tazelik (>45 gün stale filigranı, 0 çift iş) ve izole restore parite beklentilerini doğrular", () => {
    const g11 = GOLDEN_PR_ORACLE.cases.G11.expectedBehavior;
    expect(g11.staleThresholdDays).toBe(45);
    expect(g11.sampleStaleAgeDays > g11.staleThresholdDays).toBe(true);
    expect(g11.staleWatermarkRequired).toBe(true);
    expect(g11.providerErrorStates).toEqual(["rate_limited_429", "upstream_timeout_504"]);
    expect(g11.workerRestartDuplicateExecution).toBe(0);
    expect(g11.recoveredSyncEntityMultiplier).toBe(1);

    const g12 = GOLDEN_PR_ORACLE.cases.G12.expectedRestoreParity;
    expect(g12.restoredV2MappedRows).toBe(52);
    expect(g12.restoredMainBankClosingTry).toBe(137000);
    expect(g12.restoredMizanBalancedTry).toBe(1035200);
    expect(g12.documentVaultChecksumVerified).toBe(true);
    expect(g12.samePhysicalDiskAcceptedAsOffDevice).toBe(false);
  });

  it("Adversarial V2 ve Legacy (legacy/v1) çalışma kitaplarının ham hücrelerini doğrudan ExcelJS ile doğrular", () => {
    // Adversarial: #REF!, #DIV/0!, birleştirilmiş hücre G2:G3 ve yabancı sekme 98_TANIMSIZ_NOTLAR
    const ws01Adv = wbAdv.getWorksheet("01_ODEMELER")!;
    expect(ws01Adv.getCell("N1").value).toBe("Muhasebe Fişi No");
    const refVal = ws01Adv.getCell("G2").value as { result?: { error?: string } };
    const div0Val = ws01Adv.getCell("G3").value as { result?: { error?: string } };
    expect(refVal.result?.error).toBe("#REF!");
    expect(div0Val.result?.error).toBe("#DIV/0!");

    const ws02Adv = wbAdv.getWorksheet("02_CEKLER")!;
    expect(ws02Adv.getCell("G2").isMerged).toBe(true);
    expect(ws02Adv.getCell("G3").master.address).toBe("G2");
    expect(wbAdv.getWorksheet("98_TANIMSIZ_NOTLAR")).toBeDefined();

    // Legacy: Kasım 2026 kasa özdeşliği (100.000 + 54.000 - 17.000 = 137.000 TRY) ve maliyet/ROI hücreleri
    const wsCf = legacyWb.getWorksheet("Kasım 2026")!;
    const devirK = toKurus(Number(wsCf.getCell("B1").value));
    const gelirK = toKurus(Number(wsCf.getCell("D1").value));
    const giderK = toKurus(Number(wsCf.getCell("F1").value));
    const farkK = toKurus(Number(wsCf.getCell("H1").value));
    const kasaK = toKurus(Number(wsCf.getCell("J1").value));
    expect(gelirK - giderK).toBe(farkK);
    expect(devirK + farkK).toBe(kasaK);
    expect(kurusToNum(kasaK)).toBe(GOLDEN_PR_ORACLE.legacyWorkbook.cashflowNov2026.closing);

    const wsCostN = legacyWb.getWorksheet("maliyet-mastechnic")!;
    const nRatePip4 = divRoundHalfUpBig(
      toKurus(Number(wsCostN.getCell("B7").value)) * B100,
      BigInt(Number(wsCostN.getCell("F6").value)),
    );
    expect(pip4ToNum(nRatePip4)).toBe(GOLDEN_PR_ORACLE.legacyWorkbook.normalBreakEvenTlPerMin);
  });

  it("Banka Ekstresi: MT940, CAMT.053 XML, CSV ve XLSX dört formatın tamamını ham metin/hücrelerden BigInt kuruş ile ayrıştırıp 137.000,00 TRY stated_balance eşitliğini kanıtlar", async () => {
    expect(verifyTurkishIbanMod97BigInt(bankSet.accountIban)).toBe(true);

    const mt = parseRawMt940Independent(bankSet.mt940Text);
    const camt = parseRawCamt053Independent(bankSet.camt053Xml);

    // CSV ayrıştırma
    const csvLinesRaw = bankSet.csvText.split(/\r?\n/).filter(Boolean);
    const csvTx: RawParsedBankTx[] = csvLinesRaw.slice(1).map((line) => {
      const cols = splitRfc4180CsvLine(line);
      return {
        txnDate: cols[0]!,
        valueDate: cols[1]!,
        signedKurus: toKurus(cols[4]!),
        currency: cols[5]!,
        reference: cols[6]!,
        runningBalanceKurus: toKurus(cols[7]!),
      };
    });

    // XLSX ayrıştırma
    const bankWb = await openRawWorkbook(bankSet.xlsxBuffer);
    const bankSheet = readSheetByHeaders(bankWb, "Banka Ekstresi");
    const xlsxTx: RawParsedBankTx[] = bankSheet.rows.map((r) => ({
      txnDate: String(r.byHeader["İşlem Tarihi"]),
      valueDate: String(r.byHeader["Valör Tarihi"]),
      signedKurus: toKurus(Number(r.byHeader["Tutar"])),
      currency: String(r.byHeader["Para Birimi"]),
      reference: String(r.byHeader["Referans No"]),
      runningBalanceKurus: toKurus(Number(r.byHeader["Bakiye"])),
    }));

    expect(mt.accountIban).toBe(bankSet.accountIban);
    expect(camt.accountIban).toBe(bankSet.accountIban);
    expect(mt.openingBalanceKurus).toBe(BigInt(10000000));
    expect(camt.openingBalanceKurus).toBe(BigInt(10000000));
    expect(mt.closingBalanceKurus).toBe(BigInt(13700000));
    expect(camt.closingBalanceKurus).toBe(BigInt(13700000));

    // Dört format satır satır birbirine ve oracle'a kuruşu kuruşuna eşit olmalı
    for (const txList of [mt.lines, camt.lines, csvTx, xlsxTx]) {
      expect(txList).toHaveLength(4);
      expect(txList.map((t) => t.signedKurus)).toEqual([
        BigInt(3000000),
        BigInt(-1200000),
        BigInt(2400000),
        BigInt(-500000),
      ]);
      expect(txList.map((t) => t.reference)).toEqual([
        "BNK-REF-G04-01",
        "BNK-REF-G03-01",
        "BNK-REF-G05-01",
        "BNK-REF-G10-01",
      ]);

      let running = BigInt(10000000);
      const runningSeries: number[] = [];
      let inflowK = B0;
      let outflowK = B0;
      for (const tx of txList) {
        if (tx.signedKurus > B0) inflowK += tx.signedKurus;
        else outflowK += tx.signedKurus;
        running += tx.signedKurus;
        if (tx.runningBalanceKurus !== null) {
          expect(tx.runningBalanceKurus).toBe(running);
        }
        runningSeries.push(kurusToNum(running));
      }

      expect(kurusToNum(inflowK)).toBe(GOLDEN_PR_ORACLE.bankStatements.totalInflowTry);
      expect(kurusToNum(outflowK)).toBe(GOLDEN_PR_ORACLE.bankStatements.totalOutflowTry);
      expect(kurusToNum(inflowK + outflowK)).toBe(GOLDEN_PR_ORACLE.bankStatements.netMovementTry);
      expect(kurusToNum(running)).toBe(GOLDEN_PR_ORACLE.bankStatements.statedClosingBalanceTry);
      expect(kurusToNum(running)).toBe(bankSet.statedClosingBalance);
      expect(runningSeries).toEqual([...GOLDEN_PR_ORACLE.bankStatements.runningBalancesTry]);
    }
  });

  it("SMMM Mizanı: exactMatch (1.035.200,00 TRY) ve discrepancyVariant (980.050,00 TRY) XLSX/CSV/XML formatlarını ve 102/120/103/320 farklarını BigInt kuruş ile doğrular", async () => {
    const parseMizanXlsx = async (buf: Buffer) => {
      const wb = await openRawWorkbook(buf);
      const s = readSheetByHeaders(wb, "Mizan_2026_11");
      return s.rows.map((r) => ({
        accountCode: String(r.byHeader["Hesap Kodu"]),
        debitTotalKurus: toKurus(Number(r.byHeader["Borç Toplamı"])),
        creditTotalKurus: toKurus(Number(r.byHeader["Alacak Toplamı"])),
        debitBalanceKurus: toKurus(Number(r.byHeader["Borç Bakiyesi"])),
        creditBalanceKurus: toKurus(Number(r.byHeader["Alacak Bakiyesi"])),
      }));
    };

    const parseMizanCsv = (csvText: string) =>
      csvText
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(1)
        .map((line) => {
          const c = splitRfc4180CsvLine(line);
          return {
            accountCode: c[0]!,
            debitTotalKurus: toKurus(c[2]!),
            creditTotalKurus: toKurus(c[3]!),
            debitBalanceKurus: toKurus(c[4]!),
            creditBalanceKurus: toKurus(c[5]!),
          };
        });

    const parseMizanXml = (xmlText: string) => {
      const rows: Array<{
        accountCode: string;
        debitTotalKurus: bigint;
        creditTotalKurus: bigint;
        debitBalanceKurus: bigint;
        creditBalanceKurus: bigint;
      }> = [];
      const re = /<MizanSatir>([\s\S]*?)<\/MizanSatir>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(xmlText)) !== null) {
        const b = m[1]!;
        rows.push({
          accountCode: /<HesapKodu>([^<]+)<\/HesapKodu>/.exec(b)![1]!,
          debitTotalKurus: toKurus(/<BorcToplami>([^<]+)<\/BorcToplami>/.exec(b)![1]!),
          creditTotalKurus: toKurus(/<AlacakToplami>([^<]+)<\/AlacakToplami>/.exec(b)![1]!),
          debitBalanceKurus: toKurus(/<BorcBakiyesi>([^<]+)<\/BorcBakiyesi>/.exec(b)![1]!),
          creditBalanceKurus: toKurus(/<AlacakBakiyesi>([^<]+)<\/AlacakBakiyesi>/.exec(b)![1]!),
        });
      }
      return rows;
    };

    const exactXlsx = classifyAndSumMizanKurus(await parseMizanXlsx(mizanSet.exactMatch.xlsxBuffer));
    const exactCsv = classifyAndSumMizanKurus(parseMizanCsv(mizanSet.exactMatch.csvText));
    const exactXml = classifyAndSumMizanKurus(parseMizanXml(mizanSet.exactMatch.xmlText));

    for (const ex of [exactXlsx, exactCsv, exactXml]) {
      expect(ex.entries).toHaveLength(21);
      expect(ex.leafCount).toBe(19);
      expect(ex.nonLeafCount).toBe(2);
      expect(ex.parentMismatches).toEqual([]);
      expect(ex.leafDebitSumKurus).toBe(BigInt(103520000));
      expect(ex.leafCreditSumKurus).toBe(BigInt(103520000));
      expect(kurusToNum(ex.leafDebitSumKurus)).toBe(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.totalDebitTry);
    }

    const discXlsx = classifyAndSumMizanKurus(await parseMizanXlsx(mizanSet.discrepancyVariant.xlsxBuffer));
    const discCsv = classifyAndSumMizanKurus(parseMizanCsv(mizanSet.discrepancyVariant.csvText));
    const discXml = classifyAndSumMizanKurus(parseMizanXml(mizanSet.discrepancyVariant.xmlText));

    for (const dc of [discXlsx, discCsv, discXml]) {
      expect(dc.leafCount).toBe(19);
      expect(dc.nonLeafCount).toBe(2);
      expect(dc.parentMismatches).toEqual([]);
      expect(dc.leafDebitSumKurus).toBe(BigInt(98005000));
      expect(dc.leafCreditSumKurus).toBe(BigInt(98005000));
      expect(kurusToNum(dc.leafDebitSumKurus)).toBe(GOLDEN_PR_ORACLE.smmmMizan.discrepancyVariant.totalDebitTry);
    }

    const leafRootNetKurus = (
      m: ReturnType<typeof classifyAndSumMizanKurus>,
      root: string,
      sign: "dr" | "cr",
    ): bigint =>
      m.entries
        .filter((e) => e.isLeaf && e.rootCode === root)
        .reduce(
          (acc, e) =>
            acc + (sign === "dr" ? e.debitTotalKurus - e.creditTotalKurus : e.creditTotalKurus - e.debitTotalKurus),
          B0,
        );

    const delta102K = leafRootNetKurus(discXlsx, "102", "dr") - leafRootNetKurus(exactXlsx, "102", "dr");
    const delta120K = leafRootNetKurus(discXlsx, "120", "dr") - leafRootNetKurus(exactXlsx, "120", "dr");
    const delta103K = leafRootNetKurus(discXlsx, "103", "cr") - leafRootNetKurus(exactXlsx, "103", "cr");
    const delta320K = leafRootNetKurus(discXlsx, "320", "cr") - leafRootNetKurus(exactXlsx, "320", "cr");

    const expectedDeltas = GOLDEN_PR_ORACLE.smmmMizan.discrepancyVariant.expectedGroupDeltasTry;
    expect(kurusToNum(delta102K)).toBe(-150);
    expect(kurusToNum(delta102K)).toBe(expectedDeltas["102"].deltaTry);
    expect(kurusToNum(delta120K)).toBe(-10000);
    expect(kurusToNum(delta120K)).toBe(expectedDeltas["120"].deltaTry);
    expect(kurusToNum(delta103K)).toBe(-45000);
    expect(kurusToNum(delta103K)).toBe(expectedDeltas["103"].deltaTry);
    expect(kurusToNum(delta320K)).toBe(45000);
    expect(kurusToNum(delta320K)).toBe(expectedDeltas["320"].deltaTry);

    // 103 ve 320 çek bordrosu bacakları birbirini sıfırlar (-45.000 + 45.000 = 0);
    // tüm yaprak hesapların işaretli (Borç - Alacak) fark toplamı çift taraflı muhasebe gereği tam 0 kuruştur!
    expect(delta103K + delta320K).toBe(B0);
    const totalSignedDiffAllLeaves = discXlsx.entries
      .filter((e) => e.isLeaf)
      .reduce((acc, dcLeaf) => {
        const exLeaf = exactXlsx.entries.find((x) => x.accountCode === dcLeaf.accountCode)!;
        return acc + (dcLeaf.debitTotalKurus - dcLeaf.creditTotalKurus) - (exLeaf.debitTotalKurus - exLeaf.creditTotalKurus);
      }, B0);
    expect(totalSignedDiffAllLeaves).toBe(B0);
  });

  it("DATE1904-GUARD (F1.1 Kalıntısı): Mac Excel date1904=true çalışma kitabında 1.462 günlük kaymayı ham OOXML ve BigInt epoch hesabı ile doğrular", async () => {
    const mac1904Art = await buildDate1904V2WorkbookBuffer();
    const reloadedMac = await openRawWorkbook(mac1904Art.buffer);

    // 1. Ham OOXML xl/workbook.xml içinde date1904 özelliğinin açık olduğunu doğrula
    const goldenWorkbookXml = extractZipEntryUtf8(golden17.buffer, "xl/workbook.xml") ?? "";
    const macWorkbookXml = extractZipEntryUtf8(mac1904Art.buffer, "xl/workbook.xml") ?? "";
    expect(Boolean(reloadedMac.properties.date1904)).toBe(true);
    expect(Boolean(wb17.properties.date1904)).toBe(false);
    expect(/date1904="(?:1|true)"/i.test(macWorkbookXml)).toBe(true);
    expect(/date1904="(?:1|true)"/i.test(goldenWorkbookXml)).toBe(false);

    // 2. BigInt milisaniye ile 1904-01-01 ve 1899-12-30 arasındaki tam gün farkı = 1.462 gün
    const msPerDay = BigInt(86400000);
    const epoch1900Ms = BigInt(Date.UTC(1899, 11, 30));
    const epoch1904Ms = BigInt(Date.UTC(1904, 0, 1));
    const target2026Nov30Ms = BigInt(Date.UTC(2026, 10, 30));

    const offsetDays = (epoch1904Ms - epoch1900Ms) / msPerDay;
    const serial1904 = (target2026Nov30Ms - epoch1904Ms) / msPerDay;
    const serial1900 = (target2026Nov30Ms - epoch1900Ms) / msPerDay;

    expect(Number(offsetDays)).toBe(1462);
    expect(Number(offsetDays)).toBe(EXCEL_DATE1904_OFFSET_DAYS);
    expect(Number(serial1904)).toBe(44894);
    expect(Number(serial1900)).toBe(46356);
    expect(Number(serial1900 - serial1904)).toBe(1462);

    const independentIso1904 = new Date(Number(epoch1904Ms + BigInt(44894) * msPerDay)).toISOString().slice(0, 10);
    const independentIso1900 = new Date(Number(epoch1900Ms + BigInt(44894) * msPerDay)).toISOString().slice(0, 10);
    expect(independentIso1904).toBe("2026-11-30");
    expect(independentIso1900).toBe("2022-11-29");
    expect(GOLDEN_PR_ORACLE.date1904Workbook).toEqual({
      date1904Property: true,
      epochOffsetDays: 1462,
      targetIsoDate: "2026-11-30",
      serial1904: 44894,
      serial1900: 46356,
      expectedIsoWhen1904Aware: independentIso1904,
      misreadIsoUnder1900Epoch: independentIso1900,
    });

    // 3. F2.1 DATE1904-GUARD Kalkanı: V2 parser wb.properties.date1904 === true olduğunda sayısal seri
    //    hücresine (44894) +1462 gün ofseti uygulayarak '2026-11-30' okur; 1900 epoch'unda ise aynı seri '2022-11-29' olur.
    const { parseWorkbook } = await import("@/lib/importers/v2/parser");
    const { excelSerialToISO } = await import("@/lib/importers/v2/values");
    expect(excelSerialToISO(44894, false)).toBe(GOLDEN_PR_ORACLE.date1904Workbook.misreadIsoUnder1900Epoch);
    expect(excelSerialToISO(44894, true)).toBe(GOLDEN_PR_ORACLE.date1904Workbook.expectedIsoWhen1904Aware);

    const parsedMac = parseWorkbook(reloadedMac);
    const macRows = parsedMac.sheets.find((s) => s.sheet === "01_ODEMELER")!.rows;
    const serialRow = macRows.find((r) => r.externalId === "MAC1904-SERIAL-44894")!;
    const dateObjRow = macRows.find((r) => r.externalId === "MAC1904-DATE-OBJ")!;
    expect(serialRow.values.ilk_vade_tarihi).toBe(GOLDEN_PR_ORACLE.date1904Workbook.expectedIsoWhen1904Aware);
    expect(dateObjRow.values.ilk_vade_tarihi).toBe(GOLDEN_PR_ORACLE.date1904Workbook.targetIsoDate);
  });
});

describe("F1 Faz Kapısı · Zorunlu ve Koşullu Kaynak Kabul Eşikleri & Somut Test Dosyaları Denetimi", () => {
  const repoRoot = process.cwd();

  it("F1.1, F1.2, F1.3 ve F1.4 kanıt dosyalarının tamamı mevcuttur ve beklenen durum/sözleşme alanlarını taşır", () => {
    const f11 = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "docs/release-evidence/pr-2026-11-28/F1.1-real-workbook-audit.json"), "utf8"),
    ) as {
      metadata: { status: string; track_status: { real_data_acceptance: string; synthetic_fixture_and_v2_pipeline: string } };
      freshness_and_blocker_verdict: { freshness_threshold_days: number };
    };
    const f12 = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "docs/release-evidence/pr-2026-11-28/F1.2-fixtures-and-oracle.json"), "utf8"),
    ) as {
      metadata: { oracle_independence_verified: { app_engine_imports_count: number } };
      v2_sheet_oracle_summary: { totals_17_sheets: { sheets: number; columns: number; ready_mapped: number } };
    };
    const f13 = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "docs/release-evidence/pr-2026-11-28/F1.3-source-authority-contract.json"),
        "utf8",
      ),
    ) as {
      source_channels: Array<{ channel_id: string; requirement_class: string; freshness_sla: { max_age_days: number } }>;
      mandatory_provenance_fields: Array<{ field: string }>;
    };
    const f14 = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "docs/release-evidence/pr-2026-11-28/F1.4-reconciliation-readiness.json"),
        "utf8",
      ),
    ) as {
      status: string;
      readOnlyProof: { readOnlyEnforced: boolean; mutationsPerformed: number };
      metrics: { workbookFreshness: { staleThresholdDays: number } };
      stewardTasksSummary: { totalTasks: number };
    };

    expect(f11.metadata.track_status.real_data_acceptance).toBe("BLOCKED");
    expect(f11.metadata.track_status.synthetic_fixture_and_v2_pipeline).toBe("UNBLOCKED");
    expect(f11.freshness_and_blocker_verdict.freshness_threshold_days).toBe(45);

    expect(f12.metadata.oracle_independence_verified.app_engine_imports_count).toBe(0);
    expect(f12.v2_sheet_oracle_summary.totals_17_sheets).toMatchObject({
      sheets: 17,
      columns: 200,
      ready_mapped: 52,
    });

    expect(f13.mandatory_provenance_fields).toHaveLength(8);
    expect(f13.source_channels).toHaveLength(6);

    expect(f14.status).toBe("BLOCKED");
    expect(f14.readOnlyProof.readOnlyEnforced).toBe(true);
    expect(f14.readOnlyProof.mutationsPerformed).toBe(0);
    expect(f14.metrics.workbookFreshness.staleThresholdDays).toBe(45);
    expect(f14.stewardTasksSummary.totalTasks).toBe(12);
  });

  it("Her zorunlu ve koşullu kaynak için F1.3/F1.4 açık kabul eşiği ve depoda somut test dosyaları mevcuttur", () => {
    const f13 = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "docs/release-evidence/pr-2026-11-28/F1.3-source-authority-contract.json"),
        "utf8",
      ),
    ) as {
      source_channels: Array<{
        channel_id: string;
        requirement_class: string;
        freshness_sla: { max_age_days: number; stale_behavior: string };
      }>;
    };
    const byChannel = new Map(f13.source_channels.map((c) => [c.channel_id, c]));

    const requiredSourceGateMatrix: ReadonlyArray<{
      sourceKey: string;
      channelId: string;
      expectedRequirementClass: string;
      expectedMaxAgeDays: number;
      requiredTestFiles: readonly string[];
    }> = [
      {
        sourceKey: "excel_workbook_v2_and_legacy",
        channelId: "excel_v2_legacy",
        expectedRequirementClass: "mandatory_core",
        expectedMaxAgeDays: 45,
        requiredTestFiles: [
          "tests/fixtures/pr-golden/golden-oracle.test.ts",
          "tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts",
          "src/lib/importers/v2/parser.test.ts",
          "src/lib/importers/v2/mapper.test.ts",
          "src/lib/importers/extractors.test.ts",
        ],
      },
      {
        sourceKey: "fin03_opening_balance_and_4eye",
        channelId: "manual_operator_4eye",
        expectedRequirementClass: "mandatory_core",
        expectedMaxAgeDays: 0,
        requiredTestFiles: [
          "tests/financial/view-math-and-fin03.test.ts",
          "tests/financial/unknown-zero-source-integrity.test.ts",
          "tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts",
        ],
      },
      {
        sourceKey: "official_bank_statement",
        channelId: "official_bank_statement",
        expectedRequirementClass: "mandatory_core",
        expectedMaxAgeDays: 1,
        requiredTestFiles: [
          "src/lib/importers/bank-formats/mt940-camt053-parasut.test.ts",
          "tests/importers/statement-mt940-camt053-and-financing.test.ts",
          "src/lib/bank/rules.test.ts",
          "tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts",
        ],
      },
      {
        sourceKey: "tcmb_official_fx_rates",
        channelId: "tcmb_official_fx",
        expectedRequirementClass: "mandatory_core",
        expectedMaxAgeDays: 1,
        requiredTestFiles: [
          "src/lib/fx/rules.test.ts",
          "tests/financial/currency-policy-tier2.test.ts",
          "tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts",
        ],
      },
      {
        sourceKey: "conditional_smmm_statutory_mizan",
        channelId: "statutory_cpa_mizan",
        expectedRequirementClass: "period_close_mandatory",
        expectedMaxAgeDays: 35,
        requiredTestFiles: [
          "tests/financial/statutory-mizan-bridge.test.ts",
          "tests/financial/management-ledger-tdhp.test.ts",
          "tests/contracts/source-authority-contract.test.ts",
          "tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts",
        ],
      },
      {
        sourceKey: "conditional_parasut_v4_and_ubl",
        channelId: "parasut_v4",
        expectedRequirementClass: "conditional_complementary",
        expectedMaxAgeDays: 1,
        requiredTestFiles: [
          "tests/integrations/parasut-v4-and-hybrid-bank.test.ts",
          "src/lib/integrations/einvoice/ubl-tr-parser.test.ts",
          "tests/contracts/source-authority-contract.test.ts",
        ],
      },
    ];

    for (const entry of requiredSourceGateMatrix) {
      const ch = byChannel.get(entry.channelId);
      expect(ch, `Kanal eksik: ${entry.channelId}`).toBeDefined();
      expect(ch!.requirement_class).toBe(entry.expectedRequirementClass);
      expect(ch!.freshness_sla.max_age_days).toBe(entry.expectedMaxAgeDays);
      expect(ch!.freshness_sla.stale_behavior.length).toBeGreaterThan(15);

      for (const relTestPath of entry.requiredTestFiles) {
        const abs = path.join(repoRoot, relTestPath);
        expect(fs.existsSync(abs), `${entry.sourceKey} için test dosyası eksik: ${relTestPath}`).toBe(true);
      }
    }
  });
});
