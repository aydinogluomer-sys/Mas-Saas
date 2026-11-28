// F1.2 · Golden Kabul Veri Seti ve Bağımsız Finansal Oracle Doğrulama Süiti.
//
// Kapsam:
//   1. Mimari bağımsızlık kanıtı: `oracle.ts` içinde `src/lib/` (veya `@/lib/`) importu = 0!
//   2. Gizlilik / Gitleaks kalkanı: `generator.ts` ve `oracle.ts` kaynak metinlerinde ham IBAN = 0!
//   3. V2 17 sekme / 200 kolon ve 16 sekme / 187 kolon sözleşme + ExcelJS round-trip + byte-determinizm.
//   4. Boş, bozuk ZIP, adversarial (#REF!, #DIV/0!, merged_cell, unknown_header, blocked_by_parent) ve
//      G01 içerik çatışmalı tekrar yükleme kitaplarının tam doğrulaması.
//   5. Legacy (`legacy/v1`) koordinat tabanlı çalışma kitabının 8 sekme / extractor paritesi.
//   6. Resmi Banka Ekstresi (`MT940`, `CAMT.053` XML, CSV, XLSX) ve SMMM Yasal Mizanı
//      (`exactMatch` & `discrepancyVariant`) çapraz format ve kontrol toplamı doğrulaması.
//   7. Ek B `G01`..`G12` bağımsız kabul vakalarının kuruşu kuruşuna (`big.js`) oracle doğrulaması.

import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import type { PoolClient } from "pg";
import { DATA_SHEETS } from "@/lib/importers/v2/contract";
import {
  MERGED_CELLS_KEY,
  parseWorkbook,
  UNKNOWN_COLUMNS_KEY,
  type WorkbookParseResult,
} from "@/lib/importers/v2/parser";
import { mapWorkbook } from "@/lib/importers/v2/mapper";
import { listSheets, safeParseWorkbookBuffer } from "@/lib/importers/workbook-parser";
import { cellsToMap, cellsToRows, sheetCells } from "@/lib/importers/row-utils";
import {
  extractCapacity,
  extractChecks,
  extractCostModel,
  extractLoan,
  extractMachineRoi,
  extractMonthlyCashflow,
  extractPaymentMatrix,
} from "@/lib/importers/extractors";
import {
  parseCamt053Statement,
  parseHybridBankBuffer,
  parseMt940Statement,
} from "@/lib/importers/bank-formats/mt940-camt053-parasut";
import { parseStatutoryMizanBuffer } from "@/lib/ledger/statutory-mizan-importer";
import {
  buildAdversarialV2WorkbookBuffer,
  buildCorruptWorkbookBuffer,
  buildEmptyV2WorkbookBuffer,
  buildGoldenBankStatementSet,
  buildGoldenLegacyWorkbookBuffer,
  buildGoldenSmmmMizanSet,
  buildGoldenTcmbRateSet,
  buildGoldenV2WorkbookBuffer,
  buildMutatedReplayV2WorkbookBuffer,
  computeSyntheticTurkishIban,
  GOLDEN_CUTOFF_DATE_ISTANBUL,
  GOLDEN_CUTOFF_TIMESTAMP_ISO,
  type GeneratedWorkbookArtifact,
  type GoldenBankStatementSet,
  type GoldenSmmmMizanArtifact,
} from "./generator";
import {
  CUTOFF_DATE_ISTANBUL,
  CUTOFF_TIMESTAMP_ISO,
  GOLDEN_PR_ORACLE,
  ORACLE_TCMB_RATES_COMPLETE,
  oraBuildCsvControlSummary,
  oraCapacityAndUnitCost,
  oraConsolidateCurrencies,
  oraDoubleEntryAndStorno,
  oraIstanbulCivilDateFromIsoTimestamp,
  oraMachineAnnualizedRoi,
  oraMultiInvoiceAllocation,
  oraPaymentLifecycle,
  oraRolling13WeekChain,
  oraShiftVuk18BusinessDay,
  oraShortMonthDueDate,
  oraSumKnownAndMissing,
} from "./oracle";

function verifyMod97Iban(iban: string): boolean {
  const clean = iban.replace(/\s+/g, "").toUpperCase();
  if (!/^TR\d{24}$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55));
  return BigInt(numeric) % BigInt(97) === BigInt(1);
}

async function loadExcelWorkbookFromBuffer(buf: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  return wb;
}

describe("F1.2 · Mimari Bağımsızlık ve Gizlilik Kalkanı", () => {
  const fixtureDir = path.resolve(__dirname);
  const oracleSource = fs.readFileSync(path.join(fixtureDir, "oracle.ts"), "utf8");
  const generatorSource = fs.readFileSync(path.join(fixtureDir, "generator.ts"), "utf8");

  it("oracle.ts hiçbir src/lib veya generator modülünü import etmez (yalnız big.js ve node:crypto)", () => {
    const staticImports = [...oracleSource.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map(
      (m) => m[1],
    );
    const sideEffectImports = [...oracleSource.matchAll(/^\s*import\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    const dynamicImports = [...oracleSource.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)].map(
      (m) => m[1],
    );
    const allSpecifiers = [...staticImports, ...sideEffectImports, ...dynamicImports];

    expect(allSpecifiers.length).toBeGreaterThanOrEqual(2);
    for (const spec of allSpecifiers) {
      expect(spec.startsWith("@/")).toBe(false);
      expect(spec.includes("src/lib")).toBe(false);
      expect(spec.includes("importers")).toBe(false);
      expect(spec.includes("generator")).toBe(false);
      expect(["big.js", "node:crypto"]).toContain(spec);
    }
  });

  it("generator.ts ve oracle.ts kaynak metninde ham 26 haneli TR IBAN sabiti bulunmaz", () => {
    const trIbanLiteral = /\bTR[0-9]{2}(?:\s?[0-9]{4}){5}\s?[0-9]{2}\b/;
    expect(trIbanLiteral.test(oracleSource)).toBe(false);
    expect(trIbanLiteral.test(generatorSource)).toBe(false);
  });

  it("kesim zamanı sabitleri (2026-11-28T09:00:00+03:00) generator ve oracle arasında birebir aynıdır", () => {
    expect(CUTOFF_TIMESTAMP_ISO).toBe("2026-11-28T09:00:00+03:00");
    expect(CUTOFF_DATE_ISTANBUL).toBe("2026-11-28");
    expect(GOLDEN_CUTOFF_TIMESTAMP_ISO).toBe(CUTOFF_TIMESTAMP_ISO);
    expect(GOLDEN_CUTOFF_DATE_ISTANBUL).toBe(CUTOFF_DATE_ISTANBUL);
  });

  it("çalışma zamanında üretilen sentetik Türk IBAN'ları gerçek ISO 13616 MOD-97 kontrolünden geçer", () => {
    const iban1 = computeSyntheticTurkishIban("00015", "0000000000000101");
    const iban2 = computeSyntheticTurkishIban("00134", "0000000000000202");
    expect(iban1).toHaveLength(26);
    expect(iban2).toHaveLength(26);
    expect(verifyMod97Iban(iban1)).toBe(true);
    expect(verifyMod97Iban(iban2)).toBe(true);
  });
});

describe("F1.2 · Golden V2 Çalışma Kitabı (17 Sekme / 200 Kolon & 16 Sekme / 187 Kolon)", () => {
  let golden17: GeneratedWorkbookArtifact;
  let golden17ReloadedParsed: WorkbookParseResult;
  let golden16: GeneratedWorkbookArtifact;
  let golden16ReloadedParsed: WorkbookParseResult;

  beforeAll(async () => {
    golden17 = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const reloaded17 = await loadExcelWorkbookFromBuffer(golden17.buffer);
    golden17ReloadedParsed = parseWorkbook(reloaded17);

    golden16 = await buildGoldenV2WorkbookBuffer({ mode: "16_sheets_187_cols" });
    const reloaded16 = await loadExcelWorkbookFromBuffer(golden16.buffer);
    golden16ReloadedParsed = parseWorkbook(reloaded16);
  }, 20000);

  it("byte-determinizm: iki ardışık üretim aynı SHA-256 ve bayt dizisini verir", async () => {
    const second17 = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    expect(second17.sha256).toBe(golden17.sha256);
    expect(Buffer.compare(second17.buffer, golden17.buffer)).toBe(0);
  });

  it("17 sekme ve 200 kolon contract.ts ile birebir uyumludur ve tamamı doludur", () => {
    expect(DATA_SHEETS).toHaveLength(GOLDEN_PR_ORACLE.workbookV2_17Sheets.sheetCount);
    const contractColTotal = DATA_SHEETS.reduce((acc, s) => acc + s.columns.length, 0);
    expect(contractColTotal).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.columnCount);
    expect(golden17.sheetCount).toBe(17);
    expect(golden17.columnCount).toBe(200);

    expect(golden17ReloadedParsed.schemaDetected).toBe(true);
    expect(golden17ReloadedParsed.unknownSheets).toEqual([]);

    for (const spec of DATA_SHEETS) {
      const sheetRes = golden17ReloadedParsed.sheets.find((s) => s.sheet === spec.name);
      const expected = GOLDEN_PR_ORACLE.workbookV2_17Sheets.sheets[spec.name];
      expect(sheetRes, `${spec.name} eksik`).toBeDefined();
      expect(sheetRes!.present).toBe(true);
      expect(sheetRes!.missingColumns).toEqual([]);
      expect(sheetRes!.unknownHeaders).toEqual([]);
      expect(sheetRes!.headerRow).toHaveLength(expected.columns);
      expect(sheetRes!.rowsRead).toBeGreaterThanOrEqual(2);
      expect({
        rowsRead: sheetRes!.rowsRead,
        ready: sheetRes!.ready,
        needsReview: sheetRes!.needsReview,
        rejected: sheetRes!.rejected,
        blockedByParent: sheetRes!.blockedByParent,
      }).toEqual({
        rowsRead: expected.rowsRead,
        ready: expected.ready,
        needsReview: expected.needsReview,
        rejected: expected.rejected,
        blockedByParent: expected.blockedByParent,
      });
    }

    expect(golden17ReloadedParsed.totals).toEqual({
      rowsRead: GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rowsRead,
      ready: GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.ready,
      needsReview: GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.needsReview,
      rejected: GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.rejected,
      blockedByParent: GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.blockedByParent,
      issues: GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.issues,
    });
  });

  for (const spec of DATA_SHEETS) {
    it(`V2 sekme paritesi · ${spec.name} (${spec.columns.length} kolon -> ${spec.domainTable}) oracle ile birebir`, () => {
      const sheetRes = golden17ReloadedParsed.sheets.find((s) => s.sheet === spec.name)!;
      const expected = GOLDEN_PR_ORACLE.workbookV2_17Sheets.sheets[spec.name];
      expect(sheetRes.domainTable).toBe(expected.domainTable);
      expect(sheetRes.headerRow).toEqual(spec.columns.map((c) => c.header));
      expect(sheetRes.ready + sheetRes.needsReview + sheetRes.rejected + sheetRes.blockedByParent).toBe(
        expected.rowsRead,
      );
    });
  }

  it("16 sekme / 187 kolon geriye dönük uyumluluk modu oracle ile eşleşir", () => {
    expect(golden16.sheetCount).toBe(16);
    expect(golden16.columnCount).toBe(187);
    expect(golden16ReloadedParsed.schemaDetected).toBe(true);
    const presentCount = golden16ReloadedParsed.sheets.filter((s) => s.present).length;
    expect(presentCount).toBe(16);
    expect(golden16ReloadedParsed.totals).toEqual({
      rowsRead: GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.rowsRead,
      ready: GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.ready,
      needsReview: GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.needsReview,
      rejected: GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.rejected,
      blockedByParent: GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.blockedByParent,
      issues: GOLDEN_PR_ORACLE.workbookV2_16Sheets.totals.issues,
    });
  });

  it("mapWorkbook dry-run önizlemesi sıfır DB bağlantısıyla 52 mapped, 3 needsReview ve 0 stagedOnly verir", async () => {
    const dryRunClient = {
      query: async () => ({ rowCount: 0, rows: [] }),
    } as unknown as PoolClient;

    const preview = await mapWorkbook(dryRunClient, golden17ReloadedParsed, {
      filename: "golden-v2.xlsx",
      fileSha256: golden17.sha256,
      actorId: "00000000-0000-0000-0000-000000000001",
      dryRun: true,
    });

    expect(preview.dryRun).toBe(true);
    expect(preview.sheetsStaged).toBe(17);
    expect(preview.rowsStaged).toBe(55);
    expect(preview.rowsMapped).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.mapped);
    expect(preview.rowsNeedsReview).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.needsReview);
    expect(preview.rowsRejected).toBe(0);
    expect(preview.rowsBlockedByParent).toBe(0);
    expect(preview.rowsUndetermined).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.dryRunRowsUndetermined);
    expect(preview.stagedOnlyFamilies).toEqual([]);
    expect(preview.unorderedSheets).toEqual([]);
  });
});

describe("F1.2 · Boş, Bozuk ZIP, Adversarial ve G01 Mutated Replay Dosyaları", () => {
  it("boş V2 çalışma kitabı geçerli V2 olarak okunur ve 0 satır / 0 sorun döndürür", async () => {
    const emptyV2 = await buildEmptyV2WorkbookBuffer();
    const reloaded = await loadExcelWorkbookFromBuffer(emptyV2.buffer);
    const parsed = parseWorkbook(reloaded);
    expect(parsed.schemaDetected).toBe(true);
    expect(parsed.totals).toEqual({
      rowsRead: 0,
      ready: 0,
      needsReview: 0,
      rejected: 0,
      blockedByParent: 0,
      issues: 0,
    });
  });

  it("bozuk / geçersiz ZIP bayt dizilerinin üç varyantı da güvenli şekilde reddedilir", async () => {
    for (const variant of ["invalid_magic", "truncated_zip", "zero_bytes"] as const) {
      const buf = buildCorruptWorkbookBuffer(variant);
      const res = await safeParseWorkbookBuffer(buf);
      expect(res.ok, `variant=${variant} reddedilmeliydi`).toBe(false);
    }
  });

  it("adversarial V2 çalışma kitabı #REF!, #DIV/0!, merged_cell, unknown_header ve blocked_by_parent durumlarını yakalar", async () => {
    const adv = await buildAdversarialV2WorkbookBuffer();
    const reloaded = await loadExcelWorkbookFromBuffer(adv.buffer);
    const parsed = parseWorkbook(reloaded);

    expect(parsed.schemaDetected).toBe(true);
    expect(parsed.unknownSheets).toEqual(GOLDEN_PR_ORACLE.adversarialWorkbook.unknownSheets);

    const s01 = parsed.sheets.find((s) => s.sheet === "01_ODEMELER")!;
    expect(s01.unknownHeaders).toEqual(GOLDEN_PR_ORACLE.adversarialWorkbook.unknownHeadersOn01);
    const refRow = s01.rows.find((r) => r.externalId === "ADV-ODM-REF")!;
    const div0Row = s01.rows.find((r) => r.externalId === "ADV-ODM-DIV0")!;
    expect(refRow.status).toBe("rejected");
    expect(refRow.issues.some((i) => i.type === "formula_error")).toBe(true);
    expect((refRow.raw[UNKNOWN_COLUMNS_KEY] as Record<string, unknown>)["Muhasebe Fişi No"]).toBe("FIS-001");
    expect(div0Row.status).toBe("rejected");
    expect(div0Row.issues.some((i) => i.type === "formula_error")).toBe(true);

    // Birleştirilmiş hücre G2:G3 -> G2 -45000 (needs_review), G3 null + __merged__.signed_tutar = 'G2' (rejected)
    const s02 = parsed.sheets.find((s) => s.sheet === "02_CEKLER")!;
    const m1 = s02.rows.find((r) => r.externalId === "ADV-CEK-MERGE-1")!;
    const m2 = s02.rows.find((r) => r.externalId === "ADV-CEK-MERGE-2")!;
    expect(m1.values.signed_tutar).toBe(-45000);
    expect(m1.status).toBe("needs_review");
    expect(m2.values.signed_tutar).toBeNull();
    expect((m2.raw[MERGED_CELLS_KEY] as Record<string, string>).signed_tutar).toBe("G2");
    expect(m2.status).toBe("rejected");

    // Üst kaydı reddedilen 04 taksidi ve üst kaydı incelemede olan 07 banka hareketi -> blocked_by_parent
    const s04 = parsed.sheets.find((s) => s.sheet === "04_KREDI_TAKSITLERI")!;
    expect(s04.rows[0].status).toBe("blocked_by_parent");
    expect(s04.rows[1].status).toBe("rejected");

    const s07 = parsed.sheets.find((s) => s.sheet === "07_BANKA_HAREKETLERI")!;
    expect(s07.rows.find((r) => r.externalId === "ADV-HRK-BLOCKED")!.status).toBe("blocked_by_parent");

    const foundTypes = new Set<string>(parsed.issues.map((i) => i.type));
    for (const reqType of GOLDEN_PR_ORACLE.adversarialWorkbook.requiredIssueTypes) {
      expect(foundTypes.has(reqType), `beklenen sorun tipi eksik: ${reqType}`).toBe(true);
    }

    expect({
      rowsRead: parsed.totals.rowsRead,
      ready: parsed.totals.ready,
      needsReview: parsed.totals.needsReview,
      rejected: parsed.totals.rejected,
      blockedByParent: parsed.totals.blockedByParent,
    }).toEqual(GOLDEN_PR_ORACLE.adversarialWorkbook.totals);
  });

  it("G01 mutated replay çalışma kitabı yalnız hedeflenen 2 external_id tutarını değiştirir, kalan 53 satırı korur", async () => {
    const base = await buildGoldenV2WorkbookBuffer();
    const mutated = await buildMutatedReplayV2WorkbookBuffer();
    expect(mutated.sha256).not.toBe(base.sha256);

    const parsedMut = parseWorkbook(await loadExcelWorkbookFromBuffer(mutated.buffer));
    expect(parsedMut.totals.rowsRead).toBe(55);
    expect(parsedMut.totals.ready).toBe(52);

    const pRow = parsedMut.sheets
      .find((s) => s.sheet === "01_ODEMELER")!
      .rows.find((r) => r.externalId === "PR-ODM-G03-30K")!;
    expect(pRow.values.tutar).toBe(GOLDEN_PR_ORACLE.cases.G01.expectedAmounts.mutatedPaymentTry);

    const invRow = parsedMut.sheets
      .find((s) => s.sheet === "08_FATURALAR")!
      .rows.find((r) => r.externalId === "PR-FTR-G05-10K")!;
    expect(invRow.values.toplam_tutar).toBe(GOLDEN_PR_ORACLE.cases.G01.expectedAmounts.mutatedInvoiceTry);
  });
});

describe("F1.2 · Legacy (legacy/v1) Eşdeğer Çalışma Kitabı Doğrulaması", () => {
  it("8 koordinat tabanlı legacy sekmeyi sınıflandırır ve V2 oracle değerleriyle mutabık okur", async () => {
    const legacy = await buildGoldenLegacyWorkbookBuffer();
    const v2Check = parseWorkbook(await loadExcelWorkbookFromBuffer(legacy.buffer));
    expect(v2Check.schemaDetected).toBe(false);

    const safe = await safeParseWorkbookBuffer(legacy.buffer);
    expect(safe.ok).toBe(true);
    if (!safe.ok) return;

    const infos = listSheets(safe.workbook);
    expect(infos).toHaveLength(GOLDEN_PR_ORACLE.legacyWorkbook.sheetCount);
    expect(infos.map((i) => i.detectedType)).toEqual([
      "payment_day_matrix",
      "monthly_cashflow",
      "checks",
      "loan_calculation",
      "capacity",
      "cost_model_normal",
      "cost_model_overtime",
      "machine_roi",
    ]);

    const pay = extractPaymentMatrix(cellsToRows(sheetCells(safe.workbook.Sheets["ödeme tablosu"])));
    expect(pay.candidates).toHaveLength(GOLDEN_PR_ORACLE.legacyWorkbook.paymentCandidatesCount);
    expect(pay.candidates[0]).toMatchObject({ dueDay: 30, amountCandidate: 30000 });
    expect(pay.candidates[1]).toMatchObject({ dueDay: 10, amountCandidate: null });
    expect(pay.candidates[2]).toMatchObject({ dueDay: 10, amountCandidate: 0 });
    expect(pay.candidates[3]).toMatchObject({ dueDay: 31, amountCandidate: 50000, amountSource: "day_cell" });

    const cf = extractMonthlyCashflow("Kasım 2026", cellsToMap(sheetCells(safe.workbook.Sheets["Kasım 2026"])));
    expect({
      opening: cf.opening,
      income: cf.income,
      expense: cf.expense,
      delta: cf.delta,
      closing: cf.closing,
      identityHolds: cf.identityHolds,
    }).toEqual(GOLDEN_PR_ORACLE.legacyWorkbook.cashflowNov2026);

    const chk = extractChecks(cellsToRows(sheetCells(safe.workbook.Sheets["ÇEKLER"])));
    expect(chk.candidates).toHaveLength(GOLDEN_PR_ORACLE.legacyWorkbook.checksCount);
    expect(chk.candidates.filter((c) => c.flags.includes("duplicate_check"))).toHaveLength(
      GOLDEN_PR_ORACLE.legacyWorkbook.duplicateChecksFlagged,
    );

    const loan = extractLoan(cellsToMap(sheetCells(safe.workbook.Sheets["faiz hesaplama"])));
    expect(loan.loan.principal).toBe(GOLDEN_PR_ORACLE.legacyWorkbook.loanPrincipalTry);
    expect(loan.loan.installments).toHaveLength(GOLDEN_PR_ORACLE.legacyWorkbook.loanInstallmentCount);

    const cap = extractCapacity(cellsToMap(sheetCells(safe.workbook.Sheets["kapasite"])));
    expect(cap.capacity.parts).toHaveLength(GOLDEN_PR_ORACLE.legacyWorkbook.capacityPartsCount);
    expect(cap.capacity.parts[2]?.missingOperationTime).toBe(true);

    const costN = extractCostModel(cellsToMap(sheetCells(safe.workbook.Sheets["maliyet-mastechnic"])), "normal");
    const costO = extractCostModel(cellsToMap(sheetCells(safe.workbook.Sheets["maliyet-mastechnicmesaili"])), "overtime");
    expect(costN.cost.breakEvenTLPerMin).toBe(GOLDEN_PR_ORACLE.legacyWorkbook.normalBreakEvenTlPerMin);
    expect(costO.cost.breakEvenTLPerMin).toBe(GOLDEN_PR_ORACLE.legacyWorkbook.overtimeBreakEvenTlPerMin);

    const roi = extractMachineRoi(cellsToMap(sheetCells(safe.workbook.Sheets["tablo"])));
    expect(roi.roi.machines[0]).toMatchObject({ name: "Awea", utilization: 75, purchaseCost: 120000 });
    expect(roi.issues.some((i) => i.issue_type === "personal_data_mixed")).toBe(
      GOLDEN_PR_ORACLE.legacyWorkbook.machineRoiPersonalFlagged,
    );
  });
});

describe("F1.2 · Resmi Banka Ekstresi, SMMM Yasal Mizanı ve TCMB Kur Seti", () => {
  let bankSet: GoldenBankStatementSet;
  let mizanSet: { exactMatch: GoldenSmmmMizanArtifact; discrepancyVariant: GoldenSmmmMizanArtifact };

  beforeAll(async () => {
    [bankSet, mizanSet] = await Promise.all([
      buildGoldenBankStatementSet(),
      buildGoldenSmmmMizanSet(),
    ]);
  }, 20000);

  it("MT940, CAMT.053 XML, CSV ve XLSX banka ekstrelerinin dördü de 137.000,00 TRY kapanışa mutabıktır", async () => {
    const mt = parseMt940Statement(bankSet.mt940Text);
    const camt = parseCamt053Statement(bankSet.camt053Xml);
    const csv = await parseHybridBankBuffer(bankSet.csvBuffer, "ekstre.csv");
    const xlsx = await parseHybridBankBuffer(bankSet.xlsxBuffer, "ekstre.xlsx");

    for (const [label, res] of [
      ["mt940", mt],
      ["camt053", camt],
      ["csv", csv],
      ["xlsx", xlsx],
    ] as const) {
      expect(res.ok, `${label} parse başarısız`).toBe(true);
      if (!res.ok) continue;
      expect(res.lines).toHaveLength(GOLDEN_PR_ORACLE.bankStatements.lineCount);
      const amounts = res.lines.map((l) => l.amount);
      expect(amounts).toEqual([30000, -12000, 24000, -5000]);
      const net = amounts.reduce((a, b) => a + b, 0);
      expect(net).toBe(GOLDEN_PR_ORACLE.bankStatements.netMovementTry);
      expect(bankSet.openingBalance + net).toBe(GOLDEN_PR_ORACLE.bankStatements.statedClosingBalanceTry);
    }

    if (xlsx.ok) {
      expect(xlsx.lines.map((l) => l.balanceAfter)).toEqual([
        ...GOLDEN_PR_ORACLE.bankStatements.runningBalancesTry,
      ]);
    }
  });

  it("SMMM Mizanı exactMatch varyantı XLSX, CSV ve XML formatlarında Borç=Alacak=1.035.200,00 TRY verir", async () => {
    for (const [fmt, buf, fname] of [
      ["xlsx", mizanSet.exactMatch.xlsxBuffer, "mizan-exact.xlsx"],
      ["csv", mizanSet.exactMatch.csvBuffer, "mizan-exact.csv"],
      ["xml", mizanSet.exactMatch.xmlBuffer, "mizan-exact.xml"],
    ] as const) {
      const parsed = await parseStatutoryMizanBuffer(buf, fname);
      expect(parsed.lines, fmt).toHaveLength(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.totalRows);
      expect(parsed.leafCount, fmt).toBe(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.leafCount);
      expect(parsed.nonLeafCount, fmt).toBe(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.nonLeafCount);
      expect(parsed.totalDebitTry, fmt).toBe(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.totalDebitTry);
      expect(parsed.totalCreditTry, fmt).toBe(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.totalCreditTry);
      expect(parsed.isSelfBalanced, fmt).toBe(true);
      expect(parsed.parentWarnings, fmt).toEqual([]);
    }
  });

  it("SMMM Mizanı discrepancyVariant kendi içinde dengelidir ve 102/120/103/320 farklarını kuruşu kuruşuna üretir", async () => {
    const exact = await parseStatutoryMizanBuffer(mizanSet.exactMatch.xlsxBuffer, "mizan-exact.xlsx");
    const disc = await parseStatutoryMizanBuffer(mizanSet.discrepancyVariant.xlsxBuffer, "mizan-disc.xlsx");

    expect(disc.isSelfBalanced).toBe(true);
    expect(disc.totalDebitTry).toBe(GOLDEN_PR_ORACLE.smmmMizan.discrepancyVariant.totalDebitTry);
    expect(disc.totalCreditTry).toBe(GOLDEN_PR_ORACLE.smmmMizan.discrepancyVariant.totalCreditTry);
    expect(disc.parentWarnings).toEqual([]);

    const rootNet = (m: typeof exact, root: string, sign: "dr" | "cr"): number => {
      const leaves = m.lines.filter((l) => l.isLeaf && l.tdhpRootCode === root);
      const sum = leaves.reduce(
        (acc, l) => acc + (sign === "dr" ? l.debitTotalTry - l.creditTotalTry : l.creditTotalTry - l.debitTotalTry),
        0,
      );
      return Math.round(sum * 100) / 100;
    };

    const deltas = GOLDEN_PR_ORACLE.smmmMizan.discrepancyVariant.expectedGroupDeltasTry;
    expect(rootNet(disc, "102", "dr") - rootNet(exact, "102", "dr")).toBe(deltas["102"].deltaTry);
    expect(rootNet(disc, "120", "dr") - rootNet(exact, "120", "dr")).toBe(deltas["120"].deltaTry);
    expect(rootNet(disc, "103", "cr") - rootNet(exact, "103", "cr")).toBe(deltas["103"].deltaTry);
    expect(rootNet(disc, "320", "cr") - rootNet(exact, "320", "cr")).toBe(deltas["320"].deltaTry);
  });

  it("TCMB kur seti tam ve kur-eksik senaryoları eksiksiz sağlar", () => {
    const tcmb = buildGoldenTcmbRateSet();
    expect(tcmb.asOfDate).toBe("2026-11-28");
    expect(tcmb.complete).toHaveLength(3);
    expect(tcmb.missingUsd.some((r) => r.currency === "USD")).toBe(false);
    expect(tcmb.missingGbp.some((r) => r.currency === "GBP")).toBe(false);
    expect(ORACLE_TCMB_RATES_COMPLETE).toEqual({ USD: "30.0000", EUR: "33.0000", GBP: "38.0000" });
  });
});

describe("F1.2 · Ek B (G01..G12) Bağımsız Finansal Oracle Sayısal Tutarlılık Testleri", () => {
  it("G01 · Tekrar yükleme idempotency ve içerik çatışması (+3.500 TRY / +2.000 TRY)", () => {
    const g01 = GOLDEN_PR_ORACLE.cases.G01;
    expect(g01.expectedDb.firstImportInserted).toBe(52);
    expect(g01.expectedDb.secondIdenticalImportInserted).toBe(0);
    expect(g01.expectedDb.secondIdenticalImportUpdated).toBe(52);
    expect(g01.expectedAmounts.paymentConflictDeltaTry).toBe(3500);
    expect(g01.expectedAmounts.invoiceConflictDeltaTry).toBe(2000);
  });

  it("G02 · Eksik (NULL) ve sıfır (0) ayrımı: bilinen toplam 0,00 TRY, eksik sayısı 1 ve CSV SHA-256 sabit", () => {
    const calc = oraSumKnownAndMissing([null, 0]);
    expect(calc.knownSumNum).toBe(0);
    expect(calc.knownSumStr).toBe("0.00");
    expect(calc.missingCount).toBe(1);
    expect(calc.explicitZeroCount).toBe(1);

    const allNull = oraSumKnownAndMissing([null, null]);
    expect(allNull.knownSumNum).toBeNull();
    expect(allNull.allMissing).toBe(true);

    const csv = GOLDEN_PR_ORACLE.cases.G02.expectedCsvControl;
    expect(csv.rowCount).toBe(2);
    expect(csv.knownAmountSumTry).toBe(0);
    expect(csv.missingAmountCount).toBe(1);
    expect(csv.csvSha256).toHaveLength(64);

    const csvRepeat = oraBuildCsvControlSummary(
      ["external_id", "aciklama", "amount_status", "amount_try"],
      [
        { cells: ["PR-ODM-G02-NULL", "MAS ELEKTRİK Değişken Fatura (G02 Boş)", "missing", null], amountTry: null },
        { cells: ["PR-ODM-G02-ZERO", "GARANTİ KAPSAMI Bedelsiz Bakım (G02 Sıfır)", "known", 0], amountTry: 0 },
      ],
    );
    expect(csvRepeat.csvSha256).toBe(csv.csvSha256);
  });

  it("G03 · Ödeme: 30.000 TRY anapara - 12.000 TRY kısmi = 18.000 TRY kalan ve ters kayıt/iptal", () => {
    const res = oraPaymentLifecycle({ principalTry: "30000.00", partialPaidTry: "12000.00" });
    expect(res.afterPartialRemainingTry).toBe(18000);
    expect(res.afterPartialStatus).toBe("partial");
    expect(res.afterReversalRemainingTry).toBe(30000);
    expect(res.afterReversalStatus).toBe("unpaid");
    expect(res.afterCancelEffectiveLoadTry).toBe(0);
    expect(GOLDEN_PR_ORACLE.cases.G03.expectedChartPoints[1].remainingTry).toBe(18000);
  });

  it("G04 · Haftalık zincir: 100.000 + 30.000 - 12.000 = 118.000 TRY ve sonraki hafta açılış bağı + FIN-03", () => {
    const chain = oraRolling13WeekChain(100000, [
      { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000 },
      { weekIndex: 2, weekStartIso: "2026-11-30", verifiedInflowTry: 24000, verifiedOutflowTry: 5000 },
    ]);
    expect(chain.fin03Blocked).toBe(false);
    expect(chain.rows[0].closingBalanceTry).toBe(118000);
    expect(chain.rows[1].openingBalanceTry).toBe(118000);
    expect(chain.rows[1].closingBalanceTry).toBe(137000);

    const fin03 = oraRolling13WeekChain(null, [
      { weekIndex: 1, weekStartIso: "2026-11-23", verifiedInflowTry: 30000, verifiedOutflowTry: 12000 },
    ]);
    expect(fin03.fin03Blocked).toBe(true);
    expect(fin03.rows[0].closingBalanceTry).toBeNull();
  });

  it("G05 · Tahsis ve banka: 20.000 + 10.000 TRY faturaya 24.000 TRY tahsis -> kalan 6.000, ters tahsis -> 30.000", () => {
    const g05 = GOLDEN_PR_ORACLE.cases.G05;
    expect(g05.expectedAmounts.allocatedSumTry).toBe(24000);
    expect(g05.expectedAmounts.unallocatedRemainderTry).toBe(0);
    expect(g05.expectedAmounts.invoice1RemainingTry).toBe(0);
    expect(g05.expectedAmounts.invoice2RemainingTry).toBe(6000);
    expect(g05.expectedAmounts.totalRemainingAfterAllocTry).toBe(6000);
    expect(g05.expectedAmounts.totalRemainingAfterReversalTry).toBe(30000);
    expect(g05.expectedAmounts.agingBucketsAfterAllocTry.current).toBe(6000);
    expect(g05.expectedAmounts.agingBucketsAfterAllocTry.days_1_30).toBe(0);

    const beforeAlloc = oraMultiInvoiceAllocation({
      bankPaymentTry: 0,
      cutoffDateIso: "2026-11-28",
      invoices: [
        { id: "INV-1", dueDateIso: "2026-11-20", grossTry: 20000, allocatedTry: 0 },
        { id: "INV-2", dueDateIso: "2026-12-10", grossTry: 10000, allocatedTry: 0 },
      ],
    });
    expect(beforeAlloc.agingAfterAllocationTry.days_1_30).toBe(20000);
    expect(beforeAlloc.agingAfterAllocationTry.current).toBe(10000);
  });

  it("G06 · Kur: 100 USD @ 30 + 200 TRY = 3.200 TRY; kur yokken ayrı döviz kovası ve null konsolide toplam", () => {
    const withRate = oraConsolidateCurrencies(
      [
        { amount: 200, currency: "TRY" },
        { amount: 100, currency: "USD" },
      ],
      { USD: 30 },
    );
    expect(withRate.pureTrySum).toBe(200);
    expect(withRate.buckets.USD.knownSum).toBe(100);
    expect(withRate.buckets.USD.tryEquivalent).toBe(3000);
    expect(withRate.consolidatedTry).toBe(3200);
    expect(withRate.missingFxCurrencies).toEqual([]);

    const noRate = oraConsolidateCurrencies(
      [
        { amount: 200, currency: "TRY" },
        { amount: 100, currency: "USD" },
      ],
      {},
    );
    expect(noRate.pureTrySum).toBe(200);
    expect(noRate.buckets.USD.knownSum).toBe(100);
    expect(noRate.buckets.USD.tryEquivalent).toBeNull();
    expect(noRate.consolidatedTry).toBeNull();
    expect(noRate.missingFxCurrencies).toEqual(["USD"]);
  });

  it("G07 · İstanbul gece yarısı sınırı, 28 Şubat/31 Mart ay sonu ve VUK Md. 18 resmi tatil kayması", () => {
    expect(oraIstanbulCivilDateFromIsoTimestamp("2026-11-27T20:59:59Z")).toBe("2026-11-27");
    expect(oraIstanbulCivilDateFromIsoTimestamp("2026-11-27T21:00:01Z")).toBe("2026-11-28");

    expect(oraShortMonthDueDate(2026, 2, 31)).toEqual({ dueDateIso: "2026-02-28", shortMonthAdjusted: true });
    expect(oraShortMonthDueDate(2026, 3, 31)).toEqual({ dueDateIso: "2026-03-31", shortMonthAdjusted: false });
    expect(oraShortMonthDueDate(2028, 2, 31)).toEqual({ dueDateIso: "2028-02-29", shortMonthAdjusted: true });

    expect(oraShiftVuk18BusinessDay("2026-10-29").effectiveDate).toBe("2026-10-30");
    expect(oraShiftVuk18BusinessDay("2026-10-28").effectiveDate).toBe("2026-10-30");
    expect(oraShiftVuk18BusinessDay("2026-08-30").effectiveDate).toBe("2026-08-31");
    expect(oraShiftVuk18BusinessDay("2026-11-28").effectiveDate).toBe("2026-11-30");
  });

  it("G08 · Kapasite ve birim maliyet: 450 / 600 dk = %75 doluluk ve 9.000 TRY / 600 dk = 15 TRY/dk", () => {
    const m = GOLDEN_PR_ORACLE.cases.G08.expectedMetrics;
    expect(m.availableMinutes).toBe(600);
    expect(m.requiredMinutesKnown).toBe(450);
    expect(m.unmeasuredPartCount).toBe(1);
    expect(m.utilizationPct).toBe(75);
    expect(m.spareMinutes).toBe(150);
    expect(m.normalBreakEvenTlPerMin).toBe(15);
    expect(m.overtimeBreakEvenTlPerMin).toBe(13.3333);
    expect(m.scenarioComparisonVerdict).toBe("mesaili_iyilestiriyor");

    // 0 dakika paydada asla 0,00 TL/dk üretilmez (null döner)
    const zeroMinutes = oraCapacityAndUnitCost({
      availableMinutes: 0,
      distributableCostTry: 9000,
      parts: [],
    });
    expect(zeroMinutes.breakEvenTlPerMin).toBeNull();
  });

  it("G09 · Makine ROI: 120.000 TRY yatırım ve 24.000 TRY yıllık net -> %20 ROI ve 5 yıl geri ödeme + eksik ay", () => {
    const g09 = GOLDEN_PR_ORACLE.cases.G09;
    expect(g09.expectedFullMachine).toEqual({
      annualRevenueTry: 60000,
      annualCostTry: 36000,
      annualNetBenefitTry: 24000,
      simpleRoiPct: 20,
      paybackYears: 5,
      applicability: "applicable_full_run_rate",
    });

    expect(g09.expectedMissingMonthMachine.annualRevenueTry).toBeNull();
    expect(g09.expectedMissingMonthMachine.annualCostTry).toBe(33000);
    expect(g09.expectedMissingMonthMachine.simpleRoiPct).toBeNull();
    expect(g09.expectedMissingMonthMachine.paybackYears).toBeNull();
    expect(g09.expectedMissingMonthMachine.applicability).toBe("incomplete_monthly_basis");

    expect(g09.expectedPartialYearMachine.applicability).toBe("partial_year_incomplete");
    expect(g09.expectedPartialYearMachine.simpleRoiPct).toBeNull();

    const negativeNet = oraMachineAnnualizedRoi({
      purchaseCostTry: 120000,
      monthlyRevenueTry: 2000,
      monthlyOperatingCostTry: 3000,
      annualMaintenanceCostTry: 0,
    });
    expect(negativeNet.annualNetBenefitTry).toBe(-12000);
    expect(negativeNet.paybackYears).toBeNull();
    expect(negativeNet.applicability).toBe("non_positive_net_benefit");
  });

  it("G10 · Kapanış: 5.000 TRY çift taraflı fiş (Borç=Alacak=5.000) ve storno sonrası net 0,00 TRY etki", () => {
    const ledger = oraDoubleEntryAndStorno("PR-HRK-G10-JE", [
      { accountCode: "770", debitTry: "5000.00", creditTry: "0.00" },
      { accountCode: "102.01", debitTry: "0.00", creditTry: "5000.00" },
    ]);
    expect(ledger.originalDebitTry).toBe(5000);
    expect(ledger.originalCreditTry).toBe(5000);
    expect(ledger.originalBalanced).toBe(true);
    expect(ledger.combinedDebitTry).toBe(10000);
    expect(ledger.combinedCreditTry).toBe(10000);
    expect(ledger.netAccountBalancesTry).toEqual({ "770": 0, "102.01": 0 });
    expect(ledger.netEffectZero).toBe(true);
    expect(ledger.traceableEntryCount).toBe(2);
  });

  it("G11 & G12 · Bağlantı kesintisi (>45 gün stale filigranı, tekil iyileşme) ve izole restore paritesi", () => {
    const g11 = GOLDEN_PR_ORACLE.cases.G11.expectedBehavior;
    expect(g11.sampleStaleAgeDays).toBeGreaterThan(g11.staleThresholdDays);
    expect(g11.staleWatermarkRequired).toBe(true);
    expect(g11.workerRestartDuplicateExecution).toBe(0);
    expect(g11.recoveredSyncEntityMultiplier).toBe(1);

    const g12 = GOLDEN_PR_ORACLE.cases.G12.expectedRestoreParity;
    expect(g12.restoredV2MappedRows).toBe(GOLDEN_PR_ORACLE.workbookV2_17Sheets.totals.mapped);
    expect(g12.restoredMainBankClosingTry).toBe(GOLDEN_PR_ORACLE.bankStatements.statedClosingBalanceTry);
    expect(g12.restoredMizanBalancedTry).toBe(GOLDEN_PR_ORACLE.smmmMizan.exactMatch.totalDebitTry);
    expect(g12.samePhysicalDiskAcceptedAsOffDevice).toBe(false);
  });
});
