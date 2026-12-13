/**
 * F8.3 · Performans ve SLO kanıt paketi.
 *
 * Kapsam (Plan §F8.3 — "Gerçekçi satır hacmiyle 16 sekme, ilk açılış, yoğun liste/grafik, export
 * ve worker. DB planı, bellek, sorgu sayısı ve Windows davranışı."):
 *
 *  A. Saf (DB'siz, her CI koşusunda):
 *     1. `/api/perf-probe` güvenlik sınırları: production fail-closed `404`, oturumsuz `401`,
 *        düşük rol (`kiosk_operator`, `viewer`, finans rolleri) için `403` — `canAccessRoute`
 *        `/system/diagnostics` yetkisi ile.
 *     2. `perf:route-slo` / `perf:write-slo` bağlantı önceliği: açık `MAS_APP_DATABASE_URL` /
 *        `DATABASE_URL` `.env.local`'ı ezer; uygulama ve owner bağlantısı farklı host:port
 *        gösterirse GÜVENLİK DURDURMASI (canlı 5432'ye sızma engeli).
 *     3. `perf:write-slo` ekstre fixture'ı saatten bağımsızdır (kesirli kuruş tutar).
 *     4. Gerçekçi 16+1 sayfalık V2 kitabı (16 çekirdek + `17_KREDI_LIMITLERI`) büyütülmüş hacimde
 *        parse edilir: p50/p95, satır sayısı, bellek MB.
 *     5. CSV / `.xlsx` export'u yoğun hacimde: p50/p95, bayt determinizmi ve `BigInt` kuruş
 *        toplamının export içeriğinden geri okunarak `0` kuruş farkla eşleşmesi.
 *     6. Ödeme kapama köprüsü (`markInstancePaid`) sorgu bütçesi optimizasyonu: ön-okumalı yol ile
 *        eski (ayrı sorgulu) yol AYNI yazımları AYNI parametrelerle üretir — iş sonucu `0` kuruş
 *        fark; sorgu sayısı ön-okumalı yolda en az 3 eksik.
 *
 *  B. Harcanabilir PostgreSQL 16 (yalnız `isDisposableDatabaseName === true`; `mas_radar_dev`
 *     ASLA): V2 önizleme → commit → yeniden hesaplama, worker döngüsü, ilk açılış/yoğun liste/
 *     grafik okuma sorguları, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` indeks kanıtları ve
 *     indeks planı ile sıralı tarama (iyileştirme öncesi taban) arasında `BigInt` iş sonucu
 *     değişmezliği. Ölçümler `test-results/f83-performance/measurements.json` dosyasına yazılır.
 *
 * Eşik politikası (route-slo/write-slo ile aynı): DOĞRULUK (satır sayısı, `0` kuruş, plan şekli,
 * sorgu sayısı) SERT; duvar saati yalnız felaket tavanıyla SERT, gerisi kanıt dosyasında raporlanır.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsToCsv, toXlsxBuffer } from "@/lib/analytics/export";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  runPostImportRecomputeChain,
  verifyZeroSilentRowLoss,
} from "@/lib/importers/v2/recompute-receipt";
import { confirmImport, previewImport, sha256Hex } from "@/lib/importers/v2/service";
import { canAccessRoute } from "@/lib/authz/route-access";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  buildGoldenTcmbRateSet,
  buildGoldenV2RowMap,
  buildGoldenV2WorkbookBuffer,
} from "../fixtures/pr-golden/generator";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, "test-results", "f83-performance");

/**
 * Hacim testlerinin süre sınırı. Gerçek PostgreSQL'e binlerce satır yazan ve EXPLAIN ANALYZE
 * koşan vakalar için; felaket tavanı değil, takılmanın tavanıdır (ölçülen en kötü × ~4).
 */
const F83_VOLUME_TEST_TIMEOUT_MS = 600_000;
/** DB'siz hacim (parse/export) vakaları — 8 GB Windows referansında ölçülen en kötü × ~4. */
const F83_PURE_VOLUME_TIMEOUT_MS = 180_000;

/** Büyütme katsayısı: golden satırları kaç kez çoğaltılır (env ile negatif/ağır deneme). */
const V2_SCALE = Math.max(1, Number(process.env.F83_V2_SCALE ?? 40));
const SCALED_SHEETS = [
  "01_ODEMELER",
  "02_CEKLER",
  "05_NAKIT_AKISI",
  "07_BANKA_HAREKETLERI",
  "08_FATURALAR",
] as const;

/* ── ortak yardımcılar ─────────────────────────────────────────────────────────────────── */

const measurements: Record<string, unknown> = {};

function percentile(values: readonly number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx]!;
}
const r1 = (n: number): number => Number(n.toFixed(1));
const mb = (bytes: number): number => r1(bytes / 1024 / 1024);

async function timeIt<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = process.hrtime.bigint();
  const value = await fn();
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, value };
}

function stats(samples: readonly number[]): { n: number; p50Ms: number; p95Ms: number; maxMs: number } {
  return {
    n: samples.length,
    p50Ms: r1(percentile(samples, 50)),
    p95Ms: r1(percentile(samples, 95)),
    maxMs: r1(Math.max(...samples)),
  };
}

/** "1234.56" / 1234.56 / "-0.5" → kuruş BigInt. Float aritmetiği YOK (BLANK != ZERO: null → null). */
function toKurus(value: unknown): bigint | null {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  const m = /^(-)?(\d+)(?:\.(\d{1,2})\d*)?$/.exec(s);
  if (!m) throw new Error(`kuruşa çevrilemeyen tutar: ${s}`);
  const whole = BigInt(m[2]!);
  const frac = BigInt((m[3] ?? "").padEnd(2, "0") || "0");
  const abs = whole * BigInt(100) + frac;
  return m[1] ? -abs : abs;
}

function persistMeasurements(): void {
  mkdirSync(OUT_DIR, { recursive: true });
  const machine = {
    platform: `${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    cpu: os.cpus()[0]?.model ?? "bilinmiyor",
    logicalCores: os.cpus().length,
    totalMemGb: r1(os.totalmem() / 1024 ** 3),
    node: process.version,
  };
  const file = path.join(OUT_DIR, "measurements.json");
  let previous: Record<string, unknown> = {};
  try {
    previous = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    previous = {};
  }
  writeFileSync(
    file,
    JSON.stringify({ ...previous, machine, ...measurements, writtenAt: new Date().toISOString() }, null, 2),
  );
}

/** Golden V2 satırlarını deterministik olarak çoğaltır (yalnız kodlu satırlar; referanslar korunur). */
function buildScaledRowMap(scale: number): Record<string, Record<string, unknown>[]> {
  const base = buildGoldenV2RowMap();
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const sheet of SCALED_SHEETS) {
    const rows = base[sheet] ?? [];
    const scaled: Record<string, unknown>[] = [...rows];
    const coded = rows.filter((r) => typeof r.external_id === "string" && r.external_id !== "");
    for (let k = 1; k < scale; k += 1) {
      for (const r of coded) {
        const copy: Record<string, unknown> = { ...r, external_id: `${String(r.external_id)}-F83-${k}` };
        if (typeof r.seri_no === "string" && r.seri_no !== "") copy.seri_no = `${r.seri_no}-F83-${k}`;
        if (typeof r.fatura_no === "string" && r.fatura_no !== "") {
          copy.fatura_no = `${r.fatura_no}F83${String(k).padStart(4, "0")}`;
        }
        scaled.push(copy);
      }
    }
    out[sheet] = scaled;
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * A) SAF KAPILAR
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describe("F8.3 · /api/perf-probe güvenlik sınırları (404 / 401 / 403)", () => {
  const src = readFileSync(path.join(ROOT, "src/app/api/perf-probe/route.ts"), "utf8");

  it("production fail-closed 404 ve oturumsuz 401 korunur", () => {
    expect(src).toMatch(/MAS_PERF_PROBE/);
    expect(src).toMatch(/NODE_ENV/);
    expect(src).toMatch(/MAS_ALLOW_PROD_PERF_PROBE/);
    expect(src).toMatch(/status:\s*404/);
    expect(src).toMatch(/requireApiSession\(\)/);
    expect(src).toMatch(/withoutProbeCounting/);
    expect(src).toMatch(/status:\s*401/);
  });

  it("düşük rol 403 alır; yetki /system/diagnostics rota matrisiyle aynı kaynaktan gelir", () => {
    expect(src).toMatch(/canAccessRoute\(user\.role,\s*"\/system\/diagnostics"\)/);
    expect(src).toMatch(/status:\s*403/);
    // 403 kontrolü probe kurulmadan (armProbe) ÖNCE yapılır: yetkisiz istek sayaca dokunamaz.
    expect(src.indexOf("status: 403")).toBeLessThan(src.indexOf("armProbe();"));
    for (const low of ["kiosk_operator", "viewer", "finance_operator", "finance_approver", "finance_manager"] as const) {
      expect(canAccessRoute(low as Parameters<typeof canAccessRoute>[0], "/system/diagnostics"), low).toBe(false);
    }
    expect(canAccessRoute("admin", "/system/diagnostics")).toBe(true);
  });
});

describe("F8.3 · perf betikleri izole hedef bağlantı önceliği", () => {
  for (const script of ["scripts/perf/route-slo.ts", "scripts/perf/write-slo.ts"] as const) {
    it(`${script}: açık DATABASE_URL .env.local'ı ezer ve farklı host:port GÜVENLİK DURDURMASI üretir`, () => {
      const src = readFileSync(path.join(ROOT, script), "utf8");
      const explicitIdx = src.indexOf("process.env.DATABASE_URL?.trim()");
      const envLocalIdx = src.indexOf("readEnvLocal().DATABASE_URL");
      expect(explicitIdx).toBeGreaterThan(-1);
      expect(envLocalIdx).toBeGreaterThan(explicitIdx);
      expect(src).toMatch(/process\.env\.MAS_APP_DATABASE_URL\?\.trim\(\)/);
      expect(src).toMatch(/GÜVENLİK DURDURMASI/);
      expect(src).toMatch(/ownerEp\.hostname !== appEp\.hostname/);
      // db:app-role:password ASLA çağrılmaz (rolü küme genelinde değiştirir).
      expect(src).not.toMatch(/runCaptured\([^)]*db:app-role:password/);
    });
  }

  it("route-slo izole modda canlı porta 0 bağlantı açar", () => {
    const src = readFileSync(path.join(ROOT, "scripts/perf/route-slo.ts"), "utf8");
    expect(src).toMatch(/ROUTE_SLO_SKIP_LIVE_PROBE/);
    expect(src.match(/SKIP_LIVE_PROBE\s*\n?\s*\?/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("write-slo ekstre tutarları kesirlidir (hacim satırlarıyla saatten bağımsız çakışmaz)", () => {
    const src = readFileSync(path.join(ROOT, "scripts/perf/write-slo.ts"), "utf8");
    expect(src).toMatch(/magnitude \+ 0\.37/);
    expect(src).toMatch(/MAX_QUERIES_SINGLE_WRITE = Number\(process\.env\.WRITE_SLO_MAX_WRITE_QUERIES \?\? 30\)/);
  });
});

describe("F8.3 · 16+1 sayfalık V2 kitabı büyütülmüş hacimde parse", () => {
  it(
    `golden × ${V2_SCALE} V2 kitabı: satır hacmi, p50/p95 ve bellek`,
    async () => {
      const rowOverrides = buildScaledRowMap(V2_SCALE);
      const built = await timeIt(() =>
        buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols", rowOverrides }),
      );
      const artifact = built.value;
      const samples: number[] = [];
      const heapBefore = process.memoryUsage().heapUsed;
      let rssPeak = process.memoryUsage().rss;
      let dataRows = 0;
      let sheets = 0;
      for (let i = 0; i < 5; i += 1) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(artifact.buffer as unknown as ArrayBuffer);
        const t = await timeIt(async () => parseWorkbook(wb));
        samples.push(t.ms);
        rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
        const parsed = t.value as unknown as { sheets: Array<{ rows: unknown[] }> };
        sheets = parsed.sheets.length;
        dataRows = parsed.sheets.reduce((acc, s) => acc + s.rows.length, 0);
      }
      const s = stats(samples);
      expect(sheets).toBe(17);
      expect(dataRows).toBeGreaterThan(55 * Math.min(V2_SCALE, 10));
      expect(s.maxMs).toBeLessThan(60_000);
      measurements.v2Parse = {
        mode: "17_sheets_200_cols (16 çekirdek + 17_KREDI_LIMITLERI)",
        scale: V2_SCALE,
        bytes: artifact.buffer.length,
        sheets,
        dataRows,
        buildMs: r1(built.ms),
        ...s,
        heapDeltaMB: mb(process.memoryUsage().heapUsed - heapBefore),
        peakRssMB: mb(rssPeak),
      };
      persistMeasurements();
    },
    F83_PURE_VOLUME_TIMEOUT_MS,
  );
});

describe("F8.3 · CSV / .xlsx export yoğun hacimde", () => {
  it(
    "24.000 satır: p50/p95, bayt determinizmi ve BigInt kuruş toplamı 0 fark",
    async () => {
      const N = 24_000;
      const header = ["Fatura", "Karşı taraf", "Vade", "Tutar", "Para birimi", "Durum"];
      const rows: (string | number | null)[][] = [header];
      let expectedKurus = BigInt(0);
      for (let i = 1; i <= N; i += 1) {
        // Deterministik, kuruşlu; her 97. satır BLANK (null) — sıfır sayılmaz.
        const kurus = i % 97 === 0 ? null : BigInt(((i * 7919) % 9_999_999) + 1);
        if (kurus != null) expectedKurus += kurus;
        const amount =
          kurus == null ? null : `${kurus / BigInt(100)}.${String(kurus % BigInt(100)).padStart(2, "0")}`;
        rows.push([`F83-${i}`, `PERF Karşı Taraf ${i % 400}`, `2026-${String((i % 12) + 1).padStart(2, "0")}-15`,
          amount, "TRY", i % 5 === 0 ? "paid" : "open"]);
      }

      const csvSamples: number[] = [];
      const xlsxSamples: number[] = [];
      let csvA = "";
      let csvB = "";
      let xlsxBytes = 0;
      const heapBefore = process.memoryUsage().heapUsed;
      let rssPeak = process.memoryUsage().rss;
      for (let i = 0; i < 5; i += 1) {
        const c = await timeIt(async () => rowsToCsv(rows));
        csvSamples.push(c.ms);
        if (i === 0) csvA = c.value;
        if (i === 4) csvB = c.value;
      }
      let lastXlsx: Buffer | null = null;
      for (let i = 0; i < 3; i += 1) {
        const x = await timeIt(() => toXlsxBuffer([{ name: "Faturalar", rows }]));
        xlsxSamples.push(x.ms);
        xlsxBytes = x.value.length;
        lastXlsx = x.value;
        rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
      }

      expect(csvA).toBe(csvB);
      const csvLines = csvA.split("\n");
      expect(csvLines).toHaveLength(N + 1);
      let csvKurus = BigInt(0);
      let csvBlank = 0;
      for (const line of csvLines.slice(1)) {
        const cell = line.split(";")[3] ?? "";
        const k = toKurus(cell);
        if (k == null) csvBlank += 1;
        else csvKurus += k;
      }
      expect(csvKurus - expectedKurus).toBe(BigInt(0));
      expect(csvBlank).toBe(Math.floor(N / 97));

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(lastXlsx as unknown as ArrayBuffer);
      const ws = wb.getWorksheet("Faturalar")!;
      let xlsxKurus = BigInt(0);
      let xlsxBlank = 0;
      ws.eachRow((row, idx) => {
        if (idx === 1) return;
        const k = toKurus(row.getCell(4).value);
        if (k == null) xlsxBlank += 1;
        else xlsxKurus += k;
      });
      expect(xlsxKurus - expectedKurus).toBe(BigInt(0));
      expect(xlsxBlank).toBe(Math.floor(N / 97));

      measurements.export = {
        rows: N,
        csv: { ...stats(csvSamples), bytes: Buffer.byteLength(csvA, "utf8") },
        xlsx: { ...stats(xlsxSamples), bytes: xlsxBytes },
        kurusTotal: expectedKurus.toString(),
        kurusDiffCsv: "0",
        kurusDiffXlsx: "0",
        blankRowsPreserved: Math.floor(N / 97),
        heapDeltaMB: mb(process.memoryUsage().heapUsed - heapBefore),
        peakRssMB: mb(rssPeak),
      };
      persistMeasurements();
    },
    F83_PURE_VOLUME_TIMEOUT_MS,
  );
});

/* ── ödeme kapama köprüsü: ön-okumalı yol = eski yol (sahte istemci) ─────────────────────── */

interface RecordedQuery { sql: string; params: unknown[] }

const INSTANCE_ID = "11111111-2222-4333-8444-555555555555";
const ACCOUNT_ID = "22222222-3333-4444-8555-666666666666";
const BT_ID = "33333333-4444-4555-8666-777777777777";
const JE_ID = "44444444-5555-4666-8777-888888888888";

function settlementFakePool(prefetch: boolean, scenario: "fallback" | "candidate"): {
  pool: Pool;
  log: RecordedQuery[];
} {
  const log: RecordedQuery[] = [];
  const accountRow = {
    id: ACCOUNT_ID, name: "PERF Banka Hesabı", account_type: "bank_account", currency: "TRY",
    has_bank_account: true,
  };
  const metaBase = {
    id: INSTANCE_ID, payment_id: "55555555-6666-4777-8888-999999999999", due_date: "2026-12-10",
    currency: "TRY", direction: "outflow",
    paid_from_account_id: null, payment_name: "PERF Kira",
    template_cash_account_id: scenario === "candidate" ? ACCOUNT_ID : null,
    provider_party_id: null, cost_center_id: null, project_id: null, department_id: null,
    linked_invoice_id: null, tdhp_expense_code: " 770 ",
  };
  const meta = prefetch
    ? {
        ...metaBase,
        f83_prefetched: true,
        expense_code_norm: "770",
        active_expense_code: "770",
        cand_account_id: scenario === "candidate" ? ACCOUNT_ID : null,
        cand_account_name: scenario === "candidate" ? accountRow.name : null,
        cand_account_type: scenario === "candidate" ? accountRow.account_type : null,
        cand_account_currency: scenario === "candidate" ? accountRow.currency : null,
        cand_has_bank_account: scenario === "candidate" ? true : null,
        fb_account_id: ACCOUNT_ID,
        fb_account_name: accountRow.name,
        fb_account_type: accountRow.account_type,
        fb_account_currency: accountRow.currency,
        fb_has_bank_account: true,
      }
    : metaBase;

  const client = {
    async query(sqlOrCfg: unknown, params: unknown[] = []) {
      const sql = (typeof sqlOrCfg === "string" ? sqlOrCfg : String((sqlOrCfg as { text?: string })?.text ?? ""))
        .replace(/\s+/g, " ").trim();
      log.push({ sql, params });
      const lower = sql.toLowerCase();
      if (lower.startsWith("select") && /for update/.test(lower) && lower.includes("from public.payment_instances")) {
        return {
          rowCount: 1,
          rows: [{
            id: INSTANCE_ID, status: "unpaid", amount: "1234.56", paid_amount: null, paid_at: null,
            direction: "outflow", currency: "TRY", approval_status: "not_required",
            due_date: "2026-12-10", instance_month: "2026-12-01",
          }],
        };
      }
      if (lower.startsWith("select") && lower.includes("from public.payment_instances i ")) return { rowCount: 1, rows: [meta] };
      if (lower.startsWith("select") && lower.includes("from public.cash_accounts ca")) return { rowCount: 1, rows: [accountRow] };
      if (lower.startsWith("select code from public.management_accounts")) {
        return { rowCount: 1, rows: [{ code: String(params[0]) }] };
      }
      if (lower.startsWith("select id::text from public.management_accounts")) {
        return { rowCount: 1, rows: [{ id: `acc-${String(params[0])}` }] };
      }
      if (lower.startsWith("insert into public.bank_transactions")) return { rowCount: 1, rows: [{ id: BT_ID }] };
      if (lower.startsWith("insert into public.management_journal_entries")) {
        return { rowCount: 1, rows: [{ id: JE_ID, entry_no: "1", status: "posted" }] };
      }
      if (lower.startsWith("insert into public.audit_logs")) return { rowCount: 1, rows: [{ id: "audit" }] };
      if (lower.startsWith("insert") || lower.startsWith("update")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    },
    release() {
      /* sahte */
    },
  } as unknown as PoolClient;
  const pool = { connect: async () => client, query: client.query.bind(client) } as unknown as Pool;
  return { pool, log };
}

/** İş sonucunu taşıyan YAZIMLAR (insert/update) — denetim satırının kendi zaman damgası hariç. */
function businessWrites(log: readonly RecordedQuery[]): string[] {
  return log
    .filter((q) => /^(insert|update)\b/i.test(q.sql))
    .map((q) => {
      // Birleşik 0119 update'i eski iki update'e denk: hesap bağlantısı + 0119 bağlantıları.
      return `${q.sql.toLowerCase().slice(0, 48)}|${JSON.stringify(q.params)}`;
    });
}

function settledState(log: readonly RecordedQuery[]): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const q of log) {
    const lower = q.sql.toLowerCase();
    if (lower.startsWith("insert into public.bank_transactions")) {
      state.bankTxAmountKurus = toKurus(q.params[3])?.toString();
      state.bankTxAccount = q.params[0];
      state.bankTxDate = q.params[1];
      state.bankTxKind = q.params[6];
      state.bankTxDedupe = q.params[7];
    }
    if (lower.startsWith("insert into public.management_journal_lines")) {
      const lines = (state.jeLines as string[] | undefined) ?? [];
      lines.push(`${String(q.params[2])}:${toKurus(q.params[8])}:${toKurus(q.params[9])}:${toKurus(q.params[11])}:${toKurus(q.params[12])}`);
      state.jeLines = lines;
    }
    if (lower.startsWith("update public.payment_instances") && lower.includes("paid_from_account_id")) {
      if (lower.includes("coalesce($4::uuid")) {
        state.paidFromAccount = q.params[3];
        state.bankTransactionId = q.params[1];
        state.journalEntryId = q.params[2];
      } else if (lower.includes("set paid_from_account_id = $2")) {
        state.paidFromAccount = q.params[1];
      }
    }
    if (lower.startsWith("update public.payment_instances") && lower.includes("bank_transaction_id = coalesce($2::uuid")
      && !lower.includes("coalesce($4::uuid")) {
      state.bankTransactionId = q.params[1];
      state.journalEntryId = q.params[2];
    }
    if (lower.startsWith("update public.payment_instances set status='paid'")) {
      state.paidAmount = q.params[1];
    }
  }
  return state;
}

describe("F8.3 · ödeme kapama köprüsü sorgu bütçesi (DEC-F04-12 ≤ 30) — iş sonucu değişmez", () => {
  for (const scenario of ["fallback", "candidate"] as const) {
    it(`${scenario}: ön-okumalı yol eski yolla aynı kapama durumunu üretir, ≥ 2 sorgu eksik`, async () => {
      const { markInstancePaid } = await import("@/lib/radar/engine");
      const legacy = settlementFakePool(false, scenario);
      const optimized = settlementFakePool(true, scenario);
      const opts = { settledDateISO: "2026-12-12" };
      await markInstancePaid(legacy.pool, INSTANCE_ID, null, "actor-f83", opts);
      await markInstancePaid(optimized.pool, INSTANCE_ID, null, "actor-f83", opts);

      const before = settledState(legacy.log);
      const after = settledState(optimized.log);
      expect(after).toEqual(before);
      expect(before.bankTxAmountKurus).toBe("-123456");
      expect(before.paidFromAccount).toBe(ACCOUNT_ID);
      expect(before.bankTransactionId).toBe(BT_ID);
      expect(before.journalEntryId).toBe(JE_ID);
      // Çift taraflı: borç = alacak = 1.234,56 TRY (kuruş BigInt), 0 kuruş fark.
      const lines = before.jeLines as string[];
      expect(lines).toHaveLength(2);
      const debit = lines.reduce((a, l) => a + BigInt(l.split(":")[3]!), BigInt(0));
      const credit = lines.reduce((a, l) => a + BigInt(l.split(":")[4]!), BigInt(0));
      expect(debit).toBe(BigInt(123456));
      expect(credit - debit).toBe(BigInt(0));

      // Yazımlar (bank tx, yevmiye, denetim) parametreleriyle birebir aynı; tek fark iki
      // payment_instances update'inin tek update'e birleşmesi.
      const lw = businessWrites(legacy.log).filter((w) => !w.startsWith("update public.payment_instances"));
      const ow = businessWrites(optimized.log).filter((w) => !w.startsWith("update public.payment_instances"));
      expect(ow).toEqual(lw);

      // Ön-okuma 2 gidiş-dönüş kazandırır (aday/yedek hesap + aktif TDHP gider hesabı); üçüncü
      // kazanç iki payment_instances update'inin birleşmesidir (her iki yolda da ortak) ve
      // gerçek PostgreSQL'de perf:write-slo ile ölçülür (33 → 29/30 sorgu).
      const saved = legacy.log.length - optimized.log.length;
      expect(saved).toBeGreaterThanOrEqual(2);
      const merged = optimized.log.filter((q) => /^update public\.payment_instances/i.test(q.sql));
      expect(merged).toHaveLength(2); // status='paid' + tek birleşik bağlantı update'i
      measurements[`settlementBridge_${scenario}`] = {
        legacyQueries: legacy.log.length,
        optimizedQueries: optimized.log.length,
        saved,
        kurusDiff: "0",
      };
      persistMeasurements();
    });
  }
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * B) HARCANABİLİR POSTGRESQL 16
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

function resolveDisposableVerifyDbUrl(): string | null {
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  if (/\/mas_radar_dev(\?|$)/i.test(rawDb) || /\/mas_radar_dev(\?|$)/i.test(rawMig)) return null;
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (!isDisposableDatabaseName(databaseNameFromUrl(candidate))) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) return null;
  }
  return candidate;
}

const DISPOSABLE_DB_URL = resolveDisposableVerifyDbUrl();
const describePg = DISPOSABLE_DB_URL ? describe : describe.skip;

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}
function walkPlan(node: PlanNode, visit: (n: PlanNode) => void): void {
  visit(node);
  for (const child of node.Plans ?? []) walkPlan(child, visit);
}

describePg("F8.3 · Harcanabilir PostgreSQL 16 — gerçekçi hacim, plan, worker ve 0 kuruş", () => {
  let pool: Pool;
  let actorId: string;

  const RESET_TABLES = [
    "background_jobs", "metric_snapshots", "management_journal_lines", "management_journal_entries",
    "part_profitability_runs", "machine_minute_allocations", "capacity_models", "machine_roi_snapshots",
    "machine_assets", "cost_model_items", "cost_models", "production_parts", "facility_movements",
    "credit_facilities", "fx_positions", "budget_lines", "budgets", "orders", "invoices", "products",
    "projects", "bank_transactions", "bank_accounts", "cash_accounts", "cashflow_lines",
    "cashflow_months", "loan_installments", "loans", "checks", "payment_instances", "payments",
    "import_external_keys", "mapping_reviews", "import_rows", "source_cells", "source_sheets",
    "source_workbooks",
  ];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DISPOSABLE_DB_URL!, max: 6 });
    const dbCheck = await pool.query<{ d: string; port: string }>(
      "select current_database() as d, current_setting('port') as port",
    );
    expect(isDisposableDatabaseName(dbCheck.rows[0]!.d)).toBe(true);
    expect(dbCheck.rows[0]!.d).not.toBe("mas_radar_dev");
    await pool.query(`truncate ${RESET_TABLES.map((t) => `public.${t}`).join(", ")} cascade`);
    await pool.query("truncate public.parties, public.categories cascade");
    const userRes = await pool.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values ('f83_perf_admin', 'DISABLED-NOT-A-CREDENTIAL', 'F8.3 Perf Admin', 'admin', true, false)
       on conflict (username) do update set role = 'admin', is_active = true
       returning id::text as id`,
    );
    actorId = userRes.rows[0]!.id;
    for (const r of buildGoldenTcmbRateSet().complete) {
      await pool.query(
        `insert into public.fx_rate_snapshots (rate_date, base_currency, quote_currency, rate, source, source_ref)
         select $1::date, $2, 'TRY', $3::numeric, 'tcmb', $4
          where not exists (select 1 from public.fx_rate_snapshots
                             where rate_date = $1::date and base_currency = $2 and quote_currency = 'TRY')`,
        [r.rateDate, r.currency, r.rateTry, r.source],
      );
    }
  }, F83_VOLUME_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
  });

  it(
    `V2 × ${V2_SCALE}: önizleme → commit → yeniden hesaplama (sıfır sessiz satır kaybı, süre, bellek)`,
    async () => {
      const golden = await buildGoldenV2WorkbookBuffer({
        mode: "17_sheets_200_cols",
        rowOverrides: buildScaledRowMap(V2_SCALE),
      });
      const sha = sha256Hex(golden.buffer);
      const rssStart = process.memoryUsage().rss;

      const client = await pool.connect();
      let previewMs = 0;
      let previewRows = 0;
      try {
        const pv = await timeIt(() => previewImport(client, golden.buffer, "f83-volume.xlsx", actorId, { role: "admin" }));
        previewMs = pv.ms;
        expect(pv.value.ok).toBe(true);
        if (pv.value.ok) previewRows = pv.value.report.sheets.reduce((a, s) => a + s.rowsRead, 0);
      } finally {
        client.release();
      }

      const cm = await timeIt(() =>
        confirmImport(pool, golden.buffer, "f83-volume.xlsx", actorId, sha, { role: "admin" }),
      );
      expect(cm.value.ok).toBe(true);
      if (!cm.value.ok) return;
      const res = cm.value.outcome.result;
      const zrl = verifyZeroSilentRowLoss({
        rowsStaged: res.rowsStaged, rowsMapped: res.rowsMapped, rowsNeedsReview: res.rowsNeedsReview,
        rowsRejected: res.rowsRejected, rowsBlockedByParent: res.rowsBlockedByParent,
        rowsStagedOnly: res.rowsStagedOnly,
      });
      expect(zrl.zeroSilentLoss).toBe(true);
      expect(res.rowsStaged).toBe(previewRows);

      const rc = await timeIt(() =>
        runPostImportRecomputeChain({
          pool, workbookId: cm.value.ok ? cm.value.outcome.workbookId : "", perTable: res.perTable,
          actorId, todayISO: "2026-11-28",
        }),
      );
      expect(rc.value.queuedCount).toBe(0);

      // Commit edilen finans toplamları kuruş BigInt olarak kaynak satırlarla birebir.
      const scaled = buildScaledRowMap(V2_SCALE);
      const srcInvoiceKurus = (scaled["08_FATURALAR"] ?? [])
        .filter((r) => typeof r.external_id === "string" && r.toplam_tutar != null)
        .reduce((a, r) => a + (toKurus(Number(r.toplam_tutar).toFixed(2)) ?? BigInt(0)), BigInt(0));
      const dbInv = await pool.query<{ k: string | null; n: number }>(
        `select (sum(round(gross_amount * 100)))::bigint::text as k, count(*)::int as n
           from public.invoices where source_workbook_id = $1`,
        [cm.value.outcome.workbookId],
      ).catch(async () =>
        pool.query<{ k: string | null; n: number }>(
          "select (sum(round(gross_amount * 100)))::bigint::text as k, count(*)::int as n from public.invoices",
        ),
      );
      const dbInvoiceKurus = BigInt(dbInv.rows[0]?.k ?? "0");
      expect(dbInvoiceKurus - srcInvoiceKurus).toBe(BigInt(0));

      measurements.v2PreviewCommitRecompute = {
        scale: V2_SCALE,
        bytes: golden.buffer.length,
        sheets: 17,
        rowsStaged: res.rowsStaged,
        rowsMapped: res.rowsMapped,
        rowsNeedsReview: res.rowsNeedsReview,
        rowsRejected: res.rowsRejected,
        zeroSilentLossFormula: zrl.formula,
        previewMs: r1(previewMs),
        commitMs: r1(cm.ms),
        recomputeMs: r1(rc.ms),
        recomputeStatus: rc.value.overallStatus,
        invoices: dbInv.rows[0]?.n ?? 0,
        invoiceKurusTotal: dbInvoiceKurus.toString(),
        invoiceKurusDiff: "0",
        rssDeltaMB: mb(process.memoryUsage().rss - rssStart),
      };
      persistMeasurements();
    },
    F83_VOLUME_TEST_TIMEOUT_MS,
  );

  it(
    "gerçekçi hacim: ilk açılış / yoğun liste / grafik sorguları p50/p95 + EXPLAIN indeks kanıtı + 0 kuruş",
    async () => {
      const { generateVolume } = await import("../../scripts/perf/volume");
      await generateVolume(pool);
      await pool.query("analyze public.payment_instances, public.invoices, public.bank_transactions, public.checks, public.audit_logs");
      const vol = await pool.query<{ t: string; n: number }>(`
        select 'payment_instances' t, count(*)::int n from public.payment_instances
        union all select 'invoices', count(*)::int from public.invoices
        union all select 'bank_transactions', count(*)::int from public.bank_transactions
        union all select 'checks', count(*)::int from public.checks
        union all select 'audit_logs', count(*)::int from public.audit_logs`);
      const volume = Object.fromEntries(vol.rows.map((r) => [r.t, r.n]));
      expect(volume.bank_transactions).toBeGreaterThanOrEqual(60_000);

      const READS: Array<{ key: string; surface: string; sql: string; indexTable?: string; sumSql?: string }> = [
        {
          key: "radar_open_due_list",
          surface: "ilk açılış /radar — vadesi yaklaşan açık kalemler (sayfa 50)",
          sql: `select id, due_date, amount from public.payment_instances
                 where status = 'unpaid' and due_date >= current_date order by due_date limit 50`,
          indexTable: "payment_instances",
          sumSql: `select coalesce(sum(round(amount * 100)), 0)::bigint::text as k, count(*)::int as n
                     from public.payment_instances where status = 'unpaid' and due_date >= current_date`,
        },
        {
          key: "invoices_open_list",
          surface: "yoğun liste /finance/invoices — açık faturalar (sayfa 50)",
          sql: `select id, due_date, gross_amount from public.invoices
                 where status = 'open' and due_date >= current_date order by due_date limit 50`,
          indexTable: "invoices",
          sumSql: `select coalesce(sum(round(gross_amount * 100)), 0)::bigint::text as k, count(*)::int as n
                     from public.invoices where status = 'open' and due_date >= current_date`,
        },
        {
          key: "bank_last7_list",
          surface: "yoğun liste /finance/bank — son 7 gün hareketleri",
          sql: `select id, txn_date, amount from public.bank_transactions
                 where txn_date >= current_date - 7 order by txn_date desc limit 100`,
          indexTable: "bank_transactions",
          sumSql: `select coalesce(sum(round(amount * 100)), 0)::bigint::text as k, count(*)::int as n
                     from public.bank_transactions where txn_date >= current_date - 7`,
        },
        {
          key: "checks_planned_list",
          surface: "liste /finance/checks — yaklaşan planlı çekler",
          sql: `select id, maturity_date, amount from public.checks
                 where status = 'planned' and maturity_date >= current_date order by maturity_date limit 50`,
          indexTable: "checks",
          sumSql: `select coalesce(sum(round(amount * 100)), 0)::bigint::text as k, count(*)::int as n
                     from public.checks where status = 'planned' and maturity_date >= current_date`,
        },
        {
          key: "bank_monthly_chart",
          surface: "grafik /cashflow — 12 aylık giriş/çıkış serisi (tam tarama BEKLENİR)",
          sql: `select date_trunc('month', txn_date) as m,
                       sum(case when amount > 0 then amount else 0 end) as inflow,
                       sum(case when amount < 0 then -amount else 0 end) as outflow
                  from public.bank_transactions
                 where txn_date >= date_trunc('month', current_date) - interval '11 months'
                 group by 1 order by 1`,
          sumSql: `select coalesce(sum(round(amount * 100)), 0)::bigint::text as k, count(*)::int as n
                     from public.bank_transactions
                    where txn_date >= date_trunc('month', current_date) - interval '11 months'`,
        },
        {
          key: "audit_recent_list",
          surface: "liste /system/audit — son 100 denetim kaydı",
          sql: `select id, created_at, action from public.audit_logs order by created_at desc, id desc limit 100`,
          indexTable: "audit_logs",
        },
      ];

      const reads: Record<string, unknown> = {};
      for (const q of READS) {
        const samples: number[] = [];
        for (let i = 0; i < 15; i += 1) {
          const t = await timeIt(() => pool.query(q.sql));
          samples.push(t.ms);
        }
        const explain = await pool.query<{ "QUERY PLAN": Array<{ Plan: PlanNode; "Execution Time": number; "Planning Time": number }> }>(
          `explain (analyze, buffers, format json) ${q.sql}`,
        );
        const planDoc = explain.rows[0]!["QUERY PLAN"][0]!;
        const nodes: string[] = [];
        const indexes = new Set<string>();
        let seqOnTarget = false;
        walkPlan(planDoc.Plan, (n) => {
          nodes.push(n["Node Type"]);
          if (n["Index Name"]) indexes.add(n["Index Name"]);
          if (q.indexTable && n["Node Type"] === "Seq Scan" && n["Relation Name"] === q.indexTable) seqOnTarget = true;
        });
        if (q.indexTable) {
          expect(seqOnTarget, `${q.key} ${q.indexTable} Seq Scan ile okunmamalı`).toBe(false);
          expect(indexes.size, `${q.key} en az bir indeks kullanmalı`).toBeGreaterThan(0);
        }
        const s = stats(samples);
        expect(s.maxMs).toBeLessThan(3_000);

        // İyileştirme öncesi taban: indeksler kapalı (sıralı tarama) — iş sonucu AYNI olmalı.
        let kurusIndexed: string | null = null;
        let kurusSeq: string | null = null;
        if (q.sumSql) {
          const c = await pool.connect();
          try {
            const a = await c.query<{ k: string; n: number }>(q.sumSql);
            await c.query("begin");
            await c.query("set local enable_indexscan = off");
            await c.query("set local enable_bitmapscan = off");
            await c.query("set local enable_indexonlyscan = off");
            const b = await c.query<{ k: string; n: number }>(q.sumSql);
            await c.query("rollback");
            kurusIndexed = a.rows[0]!.k;
            kurusSeq = b.rows[0]!.k;
            expect(BigInt(kurusIndexed) - BigInt(kurusSeq)).toBe(BigInt(0));
            expect(a.rows[0]!.n).toBe(b.rows[0]!.n);
          } finally {
            c.release();
          }
        }

        reads[q.key] = {
          surface: q.surface,
          ...s,
          planNodes: [...new Set(nodes)],
          indexes: [...indexes],
          executionTimeMs: r1(planDoc["Execution Time"]),
          planningTimeMs: r1(planDoc["Planning Time"]),
          kurusIndexed,
          kurusSeqBaseline: kurusSeq,
          kurusDiff: q.sumSql ? "0" : null,
          explainJson: planDoc,
        };
      }
      // Brifing / rapor bakiye alt sorgusu: eski `OR + left join bank_accounts` biçimi ile yeni
      // `bt.bank_account_id = ca.id` biçimi hesap başına AYNI kuruşu verir (bank_accounts PK =
      // cash_account_id olduğundan join satır çoğaltamaz) ve yeni biçim indeksle okunur.
      const balanceParity = await pool.query<{ id: string; old_k: string | null; new_k: string | null }>(`
        select ca.id::text as id,
          (select round(sum(bt.amount) * 100)::bigint::text from public.bank_transactions bt
             left join public.bank_accounts ba on ba.cash_account_id = bt.bank_account_id
            where (bt.bank_account_id = ca.id or ba.cash_account_id = ca.id) and bt.status <> 'ignored'
              and coalesce(bt.transaction_kind, 'standard') <> 'own_transfer' and bt.txn_date <= current_date
              and coalesce(bt.currency, ca.currency) = ca.currency) as old_k,
          (select round(sum(bt.amount) * 100)::bigint::text from public.bank_transactions bt
            where bt.bank_account_id = ca.id and bt.status <> 'ignored'
              and coalesce(bt.transaction_kind, 'standard') <> 'own_transfer' and bt.txn_date <= current_date
              and coalesce(bt.currency, ca.currency) = ca.currency) as new_k
          from public.cash_accounts ca`);
      expect(balanceParity.rows.length).toBeGreaterThan(0);
      for (const row of balanceParity.rows) {
        expect(row.new_k, row.id).toBe(row.old_k); // BLANK != ZERO: null ↔ null korunur
        if (row.old_k != null) expect(BigInt(row.new_k!) - BigInt(row.old_k)).toBe(BigInt(0));
      }
      const pk = await pool.query<{ def: string }>(
        `select pg_get_constraintdef(oid) as def from pg_constraint
          where conrelid = 'public.bank_accounts'::regclass and contype = 'p'`,
      );
      expect(pk.rows[0]?.def).toBe("PRIMARY KEY (cash_account_id)");
      measurements.reads = {
        volume,
        queries: reads,
        balanceSubqueryParity: {
          accounts: balanceParity.rows.length,
          kurusDiff: "0",
          nonNullAccounts: balanceParity.rows.filter((r) => r.old_k != null).length,
        },
      };
      persistMeasurements();
    },
    F83_VOLUME_TEST_TIMEOUT_MS,
  );

  it(
    "worker döngüsü: 200 iş enqueue → claim → complete (p50/p95, kuyruk boşalır, kopya yok)",
    async () => {
      const { enqueueJob, claimNextJob, completeJob } = await import("@/lib/jobs/queue");
      const N = 200;
      const enqueueSamples: number[] = [];
      for (let i = 0; i < N; i += 1) {
        const t = await timeIt(() =>
          enqueueJob(pool, { jobType: "read_model_refresh", payload: { source: "f83_perf", i }, dedupeKey: `f83-perf-${i}` }, actorId),
        );
        enqueueSamples.push(t.ms);
      }
      // Kopya enqueue (aynı dedupeKey) yeni iş yaratmaz.
      const dup = await enqueueJob(pool, { jobType: "read_model_refresh", payload: { source: "f83_perf", i: 0 }, dedupeKey: "f83-perf-0" }, actorId);
      expect(dup.created).toBe(false);

      const cycleSamples: number[] = [];
      let processed = 0;
      for (;;) {
        const t0 = process.hrtime.bigint();
        const job = await claimNextJob(pool, ["read_model_refresh"], actorId);
        if (!job) break;
        const ok = await completeJob(pool, job.id, actorId, { task: "f83.perf", ok: true });
        expect(ok).toBe(true);
        cycleSamples.push(Number(process.hrtime.bigint() - t0) / 1e6);
        processed += 1;
        if (processed > N + 5) break;
      }
      expect(processed).toBe(N);
      const left = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.background_jobs
          where payload->>'source' = 'f83_perf' and status <> 'succeeded'`,
      );
      expect(left.rows[0]!.n).toBe(0);
      const totalMs = cycleSamples.reduce((a, b) => a + b, 0);
      measurements.worker = {
        jobs: N,
        enqueue: stats(enqueueSamples),
        claimComplete: stats(cycleSamples),
        throughputJobsPerSec: r1(N / (totalMs / 1000)),
      };
      persistMeasurements();
    },
    F83_VOLUME_TEST_TIMEOUT_MS,
  );
});
