// Standart Import V2 — parser performans, büyük dosya sınırı ve sert SLO kapısı (§46 & DEC-F04-12).
//
// 10k ve 50k satırda p50 (medyan), p95, satır başına maliyet, doğrusal ölçek katsayısı ve heap
// artışı ölçülür; ayrıca UPLOAD_LIMITS (50 MB / 100.000 satır) sert sınırlarının yürürlükte olduğu
// doğrulanır. Herhangi bir SLO bütçesi aşılırsa betik `process.exitCode = 1` ile kırmızı döner.
import ExcelJS from "exceljs";
import { parseWorkbook } from "../../src/lib/importers/v2/parser";
import {
  DATA_SHEETS, META_SHEET, SCHEMA_NAME, SCHEMA_VERSION, TEMPLATE_VERSION,
} from "../../src/lib/importers/v2/contract";
import { UPLOAD_LIMITS, countDataRows, validateUploadMeta } from "../../src/lib/importers/v2/service";

const SHEET = "07_BANKA_HAREKETLERI";
const WARMUP = 1;
const REPEATS = 5;

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * DEC-F04-12 bağlayıcı V2 parser SLO eşikleri (ortam değişkeniyle negatif kapı testi yapılabilir).
 */
export const PARSER_SLO_BUDGETS = Object.freeze({
  maxBytes: 50 * 1024 * 1024,
  maxRows: 100_000,
  max10kP50Ms: envNumber("MAS_BENCH_V2_MAX_10K_P50_MS", 2_500),
  max10kP95Ms: envNumber("MAS_BENCH_V2_MAX_10K_P95_MS", 4_000),
  max50kP50Ms: envNumber("MAS_BENCH_V2_MAX_50K_P50_MS", 12_000),
  max50kP95Ms: envNumber("MAS_BENCH_V2_MAX_50K_P95_MS", 18_000),
  targetLinearScaleRatio: 1.5,
  maxScaleRatio: envNumber("MAS_BENCH_V2_MAX_SCALE_RATIO", 2.5),
  max50kHeapDeltaMB: envNumber("MAS_BENCH_V2_MAX_50K_HEAP_MB", 512),
});

async function buildLarge(rows: number): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  const spec = DATA_SHEETS.find((s) => s.name === SHEET)!;
  const ws = wb.addWorksheet(spec.name);
  ws.addRow(spec.columns.map((c) => c.header));

  // Hesap sayfası: referans bütünlüğü kuralı gerçek yükte de çalışsın.
  const acc = DATA_SHEETS.find((s) => s.name === "06_BANKA_HESAPLARI")!;
  const aws = wb.addWorksheet(acc.name);
  aws.addRow(acc.columns.map((c) => c.header));
  aws.addRow(acc.columns.map((c) =>
    c.key === "external_id" ? "ACC-1" : c.key === "banka" ? "Vakıf" : c.key === "para_birimi" ? "TRY" : null));

  for (let i = 0; i < rows; i++) {
    ws.addRow(spec.columns.map((c) => {
      switch (c.key) {
        case "external_id": return `HRK-${i}`;
        case "account_external_id": return "ACC-1";
        case "islem_tarihi": return "2026-05-03";
        case "aciklama": return `Hareket ${i}`;
        case "yon": return i % 2 === 0 ? "inflow" : "outflow";
        case "tutar": return (i % 977) * 13.5;
        case "para_birimi": return "TRY";
        default: return null;
      }
    }));
  }

  const meta = wb.addWorksheet(META_SHEET);
  meta.state = "veryHidden";
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  return wb;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const percentile95 = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * 0.95) - 1));
  return s[idx];
};

export interface BenchSampleResult {
  rows: number;
  parsedRows: number;
  ready: number;
  rejected: number;
  medianMs: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  usPerRow: number;
  heapDeltaMB: number;
  peakRssMB: number;
}

async function run(rows: number): Promise<BenchSampleResult> {
  const wb = await buildLarge(rows);

  for (let i = 0; i < WARMUP; i++) parseWorkbook(wb);

  const samples: number[] = [];
  let last = parseWorkbook(wb);
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  let peakRss = process.memoryUsage().rss;

  for (let i = 0; i < REPEATS; i++) {
    const t0 = performance.now();
    last = parseWorkbook(wb);
    samples.push(performance.now() - t0);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  const after = process.memoryUsage().heapUsed;
  const p50 = median(samples);
  const p95 = percentile95(samples);

  return {
    rows,
    parsedRows: last.totals.rowsRead,
    ready: last.totals.ready,
    rejected: last.totals.rejected,
    medianMs: Math.round(p50),
    p50Ms: Math.round(p50),
    p95Ms: Math.round(p95),
    minMs: Math.round(Math.min(...samples)),
    maxMs: Math.round(Math.max(...samples)),
    usPerRow: Math.round((p50 * 1000) / Math.max(1, last.totals.rowsRead)),
    heapDeltaMB: Math.round(((after - before) / 1048576) * 10) / 10,
    peakRssMB: Math.round((peakRss / 1048576) * 10) / 10,
  };
}

function verifyHardUploadLimits(): {
  maxBytes: number;
  maxRows: number;
  overBytesCode: string | null;
  atBytesLimitAccepted: boolean;
  overRowLimitDetected: boolean;
  countedOverLimitRows: number;
} {
  const overBytes = validateUploadMeta({ name: "buyuk.xlsx", size: PARSER_SLO_BUDGETS.maxBytes + 1 });
  const exactBytes = validateUploadMeta({ name: "sinirda.xlsx", size: PARSER_SLO_BUDGETS.maxBytes });

  const overRowWb = new ExcelJS.Workbook();
  const spec = DATA_SHEETS[0];
  const ws = overRowWb.addWorksheet(spec.name);
  ws.getCell(1, 1).value = spec.columns[0].header;
  ws.getCell(PARSER_SLO_BUDGETS.maxRows + 2, 1).value = "SATIR-SINIR-USTU";
  // ExcelJS sparse `actualRowCount` yalnız dolu hücreleri sayar; ardışık sınır kanıtı için 100.001 veri satırı eklenir.
  const denseWb = new ExcelJS.Workbook();
  const dws = denseWb.addWorksheet(spec.name);
  dws.addRow([spec.columns[0].header]);
  for (let i = 0; i < PARSER_SLO_BUDGETS.maxRows + 1; i++) {
    dws.addRow([`R-${i}`]);
  }
  const counted = countDataRows(denseWb);

  return {
    maxBytes: UPLOAD_LIMITS.maxBytes,
    maxRows: UPLOAD_LIMITS.maxRows,
    overBytesCode: overBytes?.code ?? null,
    atBytesLimitAccepted: exactBytes === null,
    overRowLimitDetected: counted > UPLOAD_LIMITS.maxRows,
    countedOverLimitRows: counted,
  };
}

async function main(): Promise<void> {
  const out: BenchSampleResult[] = [];
  for (const n of [10_000, 50_000]) {
    const r = await run(n);
    out.push(r);
    console.log(
      `${String(r.rows).padStart(6)} satır → p50 ${String(r.p50Ms).padStart(5)} ms / p95 ${String(r.p95Ms).padStart(5)} ms ` +
      `(min ${r.minMs} / maks ${r.maxMs}) · ${String(r.usPerRow).padStart(4)} µs/satır ` +
      `· heap +${r.heapDeltaMB} MB · rss ${r.peakRssMB} MB · okunan ${r.parsedRows}`,
    );
  }
  const [r10k, r50k] = out;
  const scale = r50k.usPerRow / Math.max(1, r10k.usPerRow);
  const limits = verifyHardUploadLimits();

  console.log(`\nsatır başına maliyet oranı (50k / 10k): ${scale.toFixed(2)}×  [${REPEATS} tekrarın medyanı]`);
  console.log(scale < PARSER_SLO_BUDGETS.targetLinearScaleRatio
    ? "→ doğrusal: satır başına maliyet ölçekle artmıyor"
    : scale < PARSER_SLO_BUDGETS.maxScaleRatio
      ? "→ hafif süper-doğrusal (üst sınır 2.50× altında)"
      : "→ İHLAL: satır başına maliyet 2.50× tavanını aştı");

  const failures: string[] = [];
  if (limits.maxBytes !== PARSER_SLO_BUDGETS.maxBytes) {
    failures.push(`UPLOAD_LIMITS.maxBytes=${limits.maxBytes} beklenen=${PARSER_SLO_BUDGETS.maxBytes}`);
  }
  if (limits.maxRows !== PARSER_SLO_BUDGETS.maxRows) {
    failures.push(`UPLOAD_LIMITS.maxRows=${limits.maxRows} beklenen=${PARSER_SLO_BUDGETS.maxRows}`);
  }
  if (limits.overBytesCode !== "TOO_LARGE" || !limits.atBytesLimitAccepted) {
    failures.push(`50 MB sınır kapısı hatalı (overBytesCode=${limits.overBytesCode}, atLimit=${limits.atBytesLimitAccepted})`);
  }
  if (!limits.overRowLimitDetected || limits.countedOverLimitRows !== PARSER_SLO_BUDGETS.maxRows + 1) {
    failures.push(`100.000 satır sınır sayımı hatalı (counted=${limits.countedOverLimitRows})`);
  }
  if (r10k.parsedRows !== 10_001 || r10k.rejected !== 0) {
    failures.push(`10k doğruluk hatası: parsedRows=${r10k.parsedRows}, rejected=${r10k.rejected}`);
  }
  if (r50k.parsedRows !== 50_001 || r50k.rejected !== 0) {
    failures.push(`50k doğruluk hatası: parsedRows=${r50k.parsedRows}, rejected=${r50k.rejected}`);
  }
  if (r10k.p50Ms > PARSER_SLO_BUDGETS.max10kP50Ms) {
    failures.push(`10k p50=${r10k.p50Ms}ms > bütçe=${PARSER_SLO_BUDGETS.max10kP50Ms}ms`);
  }
  if (r10k.p95Ms > PARSER_SLO_BUDGETS.max10kP95Ms) {
    failures.push(`10k p95=${r10k.p95Ms}ms > bütçe=${PARSER_SLO_BUDGETS.max10kP95Ms}ms`);
  }
  if (r50k.p50Ms > PARSER_SLO_BUDGETS.max50kP50Ms) {
    failures.push(`50k p50=${r50k.p50Ms}ms > bütçe=${PARSER_SLO_BUDGETS.max50kP50Ms}ms`);
  }
  if (r50k.p95Ms > PARSER_SLO_BUDGETS.max50kP95Ms) {
    failures.push(`50k p95=${r50k.p95Ms}ms > bütçe=${PARSER_SLO_BUDGETS.max50kP95Ms}ms`);
  }
  if (scale >= PARSER_SLO_BUDGETS.maxScaleRatio) {
    failures.push(`50k/10k ölçek oranı=${scale.toFixed(2)}× >= tavan=${PARSER_SLO_BUDGETS.maxScaleRatio.toFixed(2)}×`);
  }
  if (r50k.heapDeltaMB > PARSER_SLO_BUDGETS.max50kHeapDeltaMB) {
    failures.push(`50k heapDeltaMB=${r50k.heapDeltaMB}MB > tavan=${PARSER_SLO_BUDGETS.max50kHeapDeltaMB}MB`);
  }

  const summary = {
    sloGate: failures.length === 0 ? "PASS" : "FAIL",
    scaleRatio50kTo10k: Number(scale.toFixed(2)),
    budgets: PARSER_SLO_BUDGETS,
    limits,
    samples: out,
    failures,
  };
  console.log(JSON.stringify(summary));

  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`SLO İHLALİ: ${f}`);
    }
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
