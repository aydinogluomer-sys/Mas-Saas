// Standart Import V2 — eşleyicinin veritabanı gerektirmeyen sözleşmeleri.
//
// Uçtan uca kanıt `scripts/import/v2-import-e2e.ts` içinde ve harcanabilir bir veritabanına
// karşı koşuyor. Burada ölçülen şey farklı: eşleyicinin YAZMADAN ÖNCE verdiği kararlar.
// Bunlar sahte bir istemciyle ölçülebilir ve ölçülmeli — çünkü en pahalı hatalar
// (önizlemenin sessizce yazması, bir ailenin sessizce atlanması) tam burada olur.
import { describe, expect, it, beforeAll } from "vitest";
import { computeCrossChannelDedupeHash } from "../../integrations/parasut/mappers";
import { buildFixtureWorkbook, FIXTURE_ORACLE } from "./fixture";
import { parseWorkbook, type WorkbookParseResult } from "./parser";
import {
  mapWorkbook,
  FAMILY_WRITERS,
  CANONICAL_V2_COST_CATEGORIES,
  resolveCanonicalCostCategory,
  type MapperResult,
} from "./mapper";
import { DATA_SHEETS, sheetByName } from "./contract";

class ReadOnlyFakeClient {
  readonly queries: string[] = [];

  async query<T>(text: string, _values?: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    void _values;
    this.queries.push(text);
    if (/^\s*(insert|update|delete|truncate|begin|commit)\b/i.test(text)) {
      throw new Error(`ÖNİZLEME YAZDI: ${text.slice(0, 80)}`);
    }
    return { rows: [], rowCount: 0 };
  }
}

class RecordingFakeClient {
  readonly queries: Array<{ text: string; values: unknown[] }> = [];
  readonly ledger = new Map<string, string>();
  readonly mappingStatuses = new Map<string, string>();
  private seq = 0;

  constructor(seed: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(seed)) this.ledger.set(k, v);
  }

  async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    this.queries.push({ text, values });
    const t = text.trim().toLowerCase();
    const row = (r: unknown): { rows: T[]; rowCount: number } => ({ rows: [r as T], rowCount: 1 });
    const none = { rows: [] as T[], rowCount: 0 };

    if (t.startsWith("select entity_id from public.import_external_keys")) {
      const id = this.ledger.get(`${String(values[0])}/${String(values[1])}`);
      return id ? row({ entity_id: id }) : none;
    }
    if (t.startsWith("insert into public.import_external_keys")) {
      const key = `${String(values[0])}/${String(values[1])}`;
      const bound = this.ledger.get(key) ?? String(values[2]);
      this.ledger.set(key, bound);
      return row({ entity_id: bound });
    }
    if (t.startsWith("update public.import_rows")) {
      this.mappingStatuses.set(String(values[0]), String(values[1]));
      return { rows: [], rowCount: 1 };
    }
    if (t.startsWith("select 1 from public.bank_accounts where cash_account_id")) return none;
    if (t.startsWith("select 1 from public.")) return row({ "?column?": 1 });
    if (t.startsWith("select")) return none;
    if (t.startsWith("insert") && /returning\s+id\b/.test(t)) return row({ id: `id-${++this.seq}` });
    if (t.startsWith("insert") || t.startsWith("update")) return { rows: [], rowCount: 1 };
    return none;
  }

  inserts(table: string): unknown[][] {
    return this.queries
      .filter((q) => q.text.trim().toLowerCase().startsWith(`insert into public.${table}`))
      .map((q) => q.values);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asWriter = (c: RecordingFakeClient): any => c;

let parsed: WorkbookParseResult;

beforeAll(async () => {
  parsed = parseWorkbook(await buildFixtureWorkbook());
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asClient = (c: ReadOnlyFakeClient): any => c;

describe("Önizleme kipi (§30) — hesaplar, yazmaz", () => {
  it("dryRun hiçbir yazma sorgusu çalıştırmaz", async () => {
    const fake = new ReadOnlyFakeClient();
    await expect(mapWorkbook(asClient(fake), parsed, {
      filename: "f.xlsx", actorId: "00000000-0000-0000-0000-000000000001", dryRun: true,
    })).resolves.toBeDefined();

    const yazma = fake.queries.filter((q) => /^\s*(insert|update|delete|truncate)\b/i.test(q));
    expect(yazma).toEqual([]);
  });

  it("dryRun bir workbook kaydı YARATMAZ", async () => {
    const fake = new ReadOnlyFakeClient();
    const r = await mapWorkbook(asClient(fake), parsed, {
      filename: "f.xlsx", actorId: "00000000-0000-0000-0000-000000000001", dryRun: true,
    });
    expect(r.workbookId).toBeNull();
    expect(r.dryRun).toBe(true);
  });

  it("önizleme sayımları gerçek sonuçla aynı sözleşmeyi kullanır", async () => {
    const fake = new ReadOnlyFakeClient();
    const r = await mapWorkbook(asClient(fake), parsed, {
      filename: "f.xlsx", actorId: "00000000-0000-0000-0000-000000000001", dryRun: true,
    });
    expect(r.rowsStaged).toBe(FIXTURE_ORACLE.totals.rowsRead);
    expect(r.rowsRejected).toBe(FIXTURE_ORACLE.totals.rejected);
    expect(r.rowsNeedsReview).toBe(FIXTURE_ORACLE.totals.needsReview);
  });
});

describe("Eşleyicisi olmayan aileler sessizce kaybolmaz", () => {
  it("kanonik 17 sayfanın tamamı yazıcıya sahiptir; yazıcısı olmayan sentetik aile ise ADIYLA raporlanır", async () => {
    const fake = new ReadOnlyFakeClient();
    const r = await mapWorkbook(asClient(fake), parsed, {
      filename: "f.xlsx", actorId: "00000000-0000-0000-0000-000000000001", dryRun: true,
    });

    const hedefiOlan = DATA_SHEETS.filter((s) => s.domainTable !== null);
    const yaziciOlmayan = hedefiOlan
      .filter((s) => !(s.family in FAMILY_WRITERS))
      .map((s) => s.family)
      .sort();

    expect(yaziciOlmayan).toEqual([]);
    expect(r.stagedOnlyFamilies).toEqual([]);
    expect(r.rowsStagedOnly).toBe(0);
    expect(r.rowsMapped + r.rowsNeedsReview + r.rowsRejected + r.rowsBlockedByParent + r.rowsStagedOnly)
      .toBe(r.rowsStaged);

    // Gelecekte yazıcısı henüz eklenmemiş bir sayfa gelirse sessizce kaybolmamalı:
    const sentetik: WorkbookParseResult = {
      ...parsed,
      sheets: [
        ...parsed.sheets,
        {
          sheet: "98_SENTETIK",
          family: "synthetic_unmapped",
          domainTable: null,
          present: true,
          headerRow: ["Kayıt Kodu (external_id)"],
          missingColumns: [],
          unknownHeaders: [],
          rowsRead: 2,
          ready: 2,
          needsReview: 0,
          rejected: 0,
          blockedByParent: 0,
          rows: [
            { rowIndex: 2, status: "ready", externalId: "SYN-1", values: { external_id: "SYN-1" }, raw: { external_id: "SYN-1" }, issues: [] },
            { rowIndex: 3, status: "ready", externalId: "SYN-2", values: { external_id: "SYN-2" }, raw: { external_id: "SYN-2" }, issues: [] },
          ],
          issues: [],
        },
      ],
    };
    const rSentetik = await mapWorkbook(asClient(new ReadOnlyFakeClient()), sentetik, {
      filename: "f.xlsx", actorId: "00000000-0000-0000-0000-000000000001", dryRun: true,
    });
    expect(rSentetik.unorderedSheets).toEqual(["98_SENTETIK"]);
    const unmappedContractSheet: WorkbookParseResult = { ...parsed, sheets: parsed.sheets.map((s) => (s.sheet === "15_MALIYET" ? { ...s, family: "synthetic_unmapped" } : s)) };
    const rUnmapped = await mapWorkbook(asClient(new ReadOnlyFakeClient()), unmappedContractSheet, { filename: "f.xlsx", actorId: "00000000-0000-0000-0000-000000000001", dryRun: true });
    expect(rUnmapped.stagedOnlyFamilies).toEqual(["synthetic_unmapped"]);
    expect(rSentetik.rowsStagedOnly).toBe(2);
    expect(
      rSentetik.rowsMapped +
      rSentetik.rowsNeedsReview +
      rSentetik.rowsRejected +
      rSentetik.rowsBlockedByParent +
      rSentetik.rowsStagedOnly,
    ).toBe(rSentetik.rowsStaged);
  });

  it("yazıcı listesi yalnız sözleşmede tanımlı aileleri içerir", () => {
    const aileler = new Set(DATA_SHEETS.map((s) => s.family));
    for (const f of Object.keys(FAMILY_WRITERS)) expect(aileler.has(f)).toBe(true);
  });
});

describe("Reddedilen kredinin taksitleri: yazılmaz, blocked_by_parent, önizleme = yazma", () => {
  const REJECTED_LOAN = "KREDI-RED-01";
  const OLD_LOAN_ID = "loan-old-rejected-from-previous-import";
  const ACTOR = "00000000-0000-0000-0000-000000000001";

  async function parseWithOrphanedInstallments(): Promise<WorkbookParseResult> {
    const wb = await buildFixtureWorkbook();
    const loanWs = wb.getWorksheet("03_KREDILER")!;
    const loanSpec = sheetByName("03_KREDILER")!;
    const badLoan: Record<string, unknown> = {
      external_id: REJECTED_LOAN, kredi_adi: "Eksik anaparalı kredi", anapara: null, para_birimi: "TRY", vade_ay: 12,
    };
    loanWs.addRow(loanSpec.columns.map((c) => (c.key in badLoan ? badLoan[c.key] : null)));

    const ws = wb.getWorksheet("04_KREDI_TAKSITLERI")!;
    const spec = sheetByName("04_KREDI_TAKSITLERI")!;
    for (const n of [1, 2, 3]) {
      const t: Record<string, unknown> = {
        loan_external_id: REJECTED_LOAN, taksit_no: n, vade_tarihi: `2026-0${n}-15`,
        toplam_tutar: 230, durum: "planned",
      };
      ws.addRow(spec.columns.map((c) => (c.key in t ? t[c.key] : null)));
    }
    return parseWorkbook(wb);
  }

  const counts = (r: MapperResult) => ({
    rowsStaged: r.rowsStaged, rowsMapped: r.rowsMapped, rowsNeedsReview: r.rowsNeedsReview,
    rowsRejected: r.rowsRejected, rowsBlockedByParent: r.rowsBlockedByParent,
    rowsStagedOnly: r.rowsStagedOnly, reviewsOpened: r.reviewsOpened,
  });

  it("gerçek yazma: 0 engellenen taksit yazılır, 3 satır blocked_by_parent işlenir", async () => {
    const p = await parseWithOrphanedInstallments();
    const fake = new RecordingFakeClient({ [`loans/${REJECTED_LOAN}`]: OLD_LOAN_ID });
    const r = await mapWorkbook(asWriter(fake), p, { filename: "f.xlsx", actorId: ACTOR });

    expect(r.rowsBlockedByParent).toBe(3);

    const taksitYazimlari = fake.inserts("loan_installments");
    expect(taksitYazimlari.filter((v) => v[0] === OLD_LOAN_ID)).toEqual([]);
    const vakifId = fake.ledger.get("loans/KREDI-VAKIF-01");
    expect(vakifId).toBeDefined();
    expect(taksitYazimlari.filter((v) => v[0] === vakifId)).toHaveLength(2);
    expect(taksitYazimlari).toHaveLength(2);

    const statuses = [...fake.mappingStatuses.values()];
    expect(statuses.filter((x) => x === "blocked_by_parent")).toHaveLength(3);
    expect(statuses.filter((x) => x === "rejected")).toHaveLength(FIXTURE_ORACLE.totals.rejected + 1);
    expect(statuses).toHaveLength(r.rowsStaged);

    const sebepler = fake.inserts("mapping_reviews").filter((v) => v[3] === "blocked_by_parent");
    expect(sebepler).toHaveLength(3);
    expect(sebepler.every((v) => typeof v[2] === "string")).toBe(true);
  });

  it("önizleme ile gerçek yazma AYNI sayıları verir (bulgu 7 gerilemez)", async () => {
    const p = await parseWithOrphanedInstallments();
    const seed = { [`loans/${REJECTED_LOAN}`]: OLD_LOAN_ID };

    const onizleme = await mapWorkbook(asClient(new ReadOnlyFakeClient()), p,
      { filename: "f.xlsx", actorId: ACTOR, dryRun: true });
    const yazma = await mapWorkbook(asWriter(new RecordingFakeClient(seed)), p,
      { filename: "f.xlsx", actorId: ACTOR });

    expect(counts(onizleme)).toEqual(counts(yazma));
    expect(onizleme.rowsBlockedByParent).toBe(3);
    expect(onizleme.rowsMapped + onizleme.rowsNeedsReview + onizleme.rowsRejected
      + onizleme.rowsBlockedByParent + onizleme.rowsStagedOnly).toBe(onizleme.rowsStaged);
  });

  it("kanonik fixture'ın yazma yolu da engellenen satır üretmez ve önizlemeyle örtüşür", async () => {
    const onizleme = await mapWorkbook(asClient(new ReadOnlyFakeClient()), parsed,
      { filename: "f.xlsx", actorId: ACTOR, dryRun: true });
    const yazma = await mapWorkbook(asWriter(new RecordingFakeClient()), parsed,
      { filename: "f.xlsx", actorId: ACTOR });
    expect(counts(onizleme)).toEqual(counts(yazma));
    expect(yazma.rowsBlockedByParent).toBe(0);
  });
});

describe("V2 olmayan dosya", () => {
  it("şema tanınmazsa yazmaya HİÇ başlanmaz", async () => {
    const fake = new ReadOnlyFakeClient();
    const sahte = { ...parsed, schemaDetected: false, rejectionReason: "META yok" };
    await expect(mapWorkbook(asClient(fake), sahte, {
      filename: "legacy.xlsx", actorId: "00000000-0000-0000-0000-000000000001",
    })).rejects.toThrow(/Standart Import V2 değil/);
    expect(fake.queries).toEqual([]);
  });
});

describe("F2.4 · 01-04 & 17 kredi/taksit mutabakatı, 0102 çek statü monotonluğu ve 0116 legal_entity_id", () => {
  const ACTOR = "00000000-0000-0000-0000-000000000001";

  it("04_KREDI_TAKSITLERI: anapara + faiz + vergi ≠ toplam_tutar farkını düzeltmeden (Flag, Never Mutate) incelemeye açar ve dryRun=write korur", async () => {
    const wb = await buildFixtureWorkbook();
    const ws = wb.getWorksheet("04_KREDI_TAKSITLERI")!;
    const spec = sheetByName("04_KREDI_TAKSITLERI")!;
    const badReconRow: Record<string, unknown> = {
      loan_external_id: "KREDI-VAKIF-01",
      taksit_no: 3,
      vade_tarihi: "2024-12-18",
      anapara_bileseni: 30000,
      faiz_bileseni: 5000,
      vergi_bileseni: 1000, // toplam bileşen = 36.000,00
      toplam_tutar: 37500,  // 1.500,00 fark!
      durum: "planned",
    };
    ws.addRow(spec.columns.map((c) => (c.key in badReconRow ? badReconRow[c.key] : null)));
    const p = parseWorkbook(wb);

    const preview = await mapWorkbook(asClient(new ReadOnlyFakeClient()), p, {
      filename: "recon.xlsx",
      actorId: ACTOR,
      dryRun: true,
    });
    const fakeWrite = new RecordingFakeClient();
    const written = await mapWorkbook(asWriter(fakeWrite), p, {
      filename: "recon.xlsx",
      actorId: ACTOR,
    });

    expect(preview.reviewsOpened).toBe(written.reviewsOpened);
    expect(preview.rowsMapped).toBe(written.rowsMapped);

    const reconReviews = fakeWrite.inserts("mapping_reviews").filter((v) => v[3] === "reconciliation_mismatch");
    expect(reconReviews).toHaveLength(1);
    expect(String(reconReviews[0]![5])).toContain("36000.00");
    expect(String(reconReviews[0]![5])).toContain("37500.00");

    // Kaynak değerler ASLA sessizce düzeltilmez (37500 olduğu gibi yazılır)
    const instInserts = fakeWrite.inserts("loan_installments");
    const row3 = instInserts.find((vals) => vals[1] === 3);
    expect(row3).toBeDefined();
    expect(row3![3]).toBe(37500);
    expect(row3![4]).toBe(30000);
    expect(row3![5]).toBe(5000);
    expect(row3![6]).toBe(1000);
  });

  it("02_CEKLER: counterparty_label korur ve 0102 bordro statülerini (endorsed_to_vendor) yeniden importta ezmez", async () => {
    class EndorsedCheckClient extends RecordingFakeClient {
      override async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
        if (text.trim().toLowerCase().startsWith("select status from public.checks where id = $1")) {
          this.queries.push({ text, values });
          return { rows: [{ status: "endorsed_to_vendor" } as T], rowCount: 1 };
        }
        return super.query<T>(text, values);
      }
    }

    const fake = new EndorsedCheckClient({ "checks/CEK-001": "chk-existing-001" });
    await mapWorkbook(asWriter(fake), parsed, { filename: "reimport.xlsx", actorId: ACTOR });

    const checkUpdates = fake.queries.filter((q) =>
      q.text.trim().toLowerCase().startsWith("update public.checks set"),
    );
    expect(checkUpdates).toHaveLength(1);
    expect(checkUpdates[0]!.text).toContain("counterparty_label");
    expect(checkUpdates[0]!.values).toContain("AKR");
    expect(checkUpdates[0]!.values).toContain("endorsed_to_vendor");
  });

  it("0116 & CSG-04: aktif legal_entity_id çözüldüğünde payments, checks, loans ve credit_facilities kayıtlarına bağlanır", async () => {
    const ENTITY_B = "22222222-2222-4222-8222-222222222222";

    class ActiveEntityClient extends RecordingFakeClient {
      override async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
        if (text.toLowerCase().includes("public.current_legal_entity_id()")) {
          this.queries.push({ text, values });
          return { rows: [{ legal_entity_id: ENTITY_B } as T], rowCount: 1 };
        }
        return super.query<T>(text, values);
      }
    }

    const fake = new ActiveEntityClient();
    await mapWorkbook(asWriter(fake), parsed, { filename: "entity-b.xlsx", actorId: ACTOR });

    for (const table of [
      "payments",
      "checks",
      "loans",
      "credit_facilities",
      "cash_accounts",
      "bank_transactions",
      "invoices",
      "projects",
      "budgets",
    ]) {
      const rows = fake.queries
        .map((q) => {
          const sql = q.text.trim().replace(/\s+/g, " ");
          const m = /^insert into public\.([a-z0-9_]+)\s*\(([^)]+)\)/i.exec(sql);
          if (!m || m[1]!.toLowerCase() !== table) return null;
          return {
            cols: m[2]!.split(",").map((c) => c.trim()),
            values: q.values,
          };
        })
        .filter((x): x is { cols: string[]; values: unknown[] } => x !== null);

      expect(rows.length, `${table} insert sayısı`).toBeGreaterThan(0);
      for (const r of rows) {
        const idx = r.cols.indexOf("legal_entity_id");
        expect(idx, `${table}.legal_entity_id kolonu`).toBeGreaterThanOrEqual(0);
        expect(r.values[idx], `${table}.legal_entity_id değeri`).toBe(ENTITY_B);
      }
    }
  });
});

describe("F2.5 · CSG-01 fatura çapraz-kanal kalkanı, CSG-02 banka cross_channel_dedupe_hash ve 05-13 kuralları", () => {
  const ACTOR = "00000000-0000-0000-0000-000000000001";

  it("CSG-01: Paraşüt'ten gelmiş 'open' fatura ile aynı tutar idempotent bağlanırken, çelişen tutar WRITE_FAILED yerine cross_source_invoice_conflict açar ve dryRun=write paritesini korur", async () => {
    const wb = await buildFixtureWorkbook();
    const ws = wb.getWorksheet("08_FATURALAR")!;
    const spec = sheetByName("08_FATURALAR")!;
    // Satır: FTR-001 (A-1001, 120.000 TRY) aynı tutar, yeni FTR-CONFLICT (A-9999, V2=150.000 TRY vs Paraşüt=120.000 TRY) çelişkili
    const conflictRow: Record<string, unknown> = {
      external_id: "FTR-CONFLICT-01",
      fatura_tipi: "sales",
      fatura_no: "A-9999",
      duzenleme_tarihi: "2026-05-10",
      vade_tarihi: "2026-06-10",
      karsi_taraf: "Müşteri A",
      net_tutar: 125000,
      vergi_tutari: 25000,
      toplam_tutar: 150000,
      para_birimi: "TRY",
      durum: "open",
    };
    ws.addRow(spec.columns.map((c) => (c.key in conflictRow ? conflictRow[c.key] : null)));
    const p = parseWorkbook(wb);

    const existingInvoicesByNo: Record<string, Record<string, unknown>> = {
      "A-1001": {
        id: "inv-parasut-a1001",
        party_id: "party-musteri-a",
        direction: "sales",
        invoice_no: "A-1001",
        issue_date: "2026-05-02",
        due_date: "2026-06-01",
        currency: "TRY",
        net_amount: "100000.00",
        tax_amount: "20000.00",
        gross_amount: "120000.00",
        paid_amount: "0.00",
        status: "open",
        external_key: "parasut:sales_invoices:501",
        ubl_uuid: null,
        legal_entity_id: null,
      },
      "A-9999": {
        id: "inv-parasut-a9999",
        party_id: "party-musteri-a",
        direction: "sales",
        invoice_no: "A-9999",
        issue_date: "2026-05-10",
        due_date: "2026-06-10",
        currency: "TRY",
        net_amount: "100000.00",
        tax_amount: "20000.00",
        gross_amount: "120000.00",
        paid_amount: "0.00",
        status: "open",
        external_key: "parasut:sales_invoices:502",
        ubl_uuid: null,
        legal_entity_id: null,
      },
    };

    class CrossInvoiceReadOnlyClient extends ReadOnlyFakeClient {
      override async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
        const res = await super.query<T>(text, values);
        if (text.toLowerCase().includes("from public.invoices i") && text.toLowerCase().includes("join public.parties p")) {
          const invNo = String(values[1] ?? "").toUpperCase();
          const hit = existingInvoicesByNo[invNo];
          if (hit) return { rows: [hit as T], rowCount: 1 };
        }
        return res;
      }
    }

    class CrossInvoiceWriteClient extends RecordingFakeClient {
      override async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
        if (text.toLowerCase().includes("from public.invoices i") && text.toLowerCase().includes("join public.parties p")) {
          this.queries.push({ text, values });
          const invNo = String(values[1] ?? "").toUpperCase();
          const hit = existingInvoicesByNo[invNo];
          return hit ? { rows: [hit as T], rowCount: 1 } : { rows: [] as T[], rowCount: 0 };
        }
        return super.query<T>(text, values);
      }
    }

    const preview = await mapWorkbook(asClient(new CrossInvoiceReadOnlyClient()), p, {
      filename: "csg01.xlsx",
      actorId: ACTOR,
      dryRun: true,
    });
    const writerFake = new CrossInvoiceWriteClient();
    const written = await mapWorkbook(asWriter(writerFake), p, {
      filename: "csg01.xlsx",
      actorId: ACTOR,
    });

    // Önizleme = Gerçek yazma tam sayaç paritesi
    expect(preview.rowsMapped).toBe(written.rowsMapped);
    expect(preview.rowsNeedsReview).toBe(written.rowsNeedsReview);
    expect(preview.reviewsOpened).toBe(written.reviewsOpened);
    expect(preview.perTable.invoices).toEqual(written.perTable.invoices);

    // FTR-001 (aynı tutar) -> güncellendi (yeni satır açılmadı), FTR-002 -> yaratıldı, FTR-CONFLICT-01 -> yazılmadı!
    expect(written.perTable.invoices).toEqual({ inserted: 1, updated: 1 });
    expect(writerFake.ledger.get("invoices/FTR-001")).toBe("inv-parasut-a1001");
    expect(writerFake.ledger.has("invoices/FTR-CONFLICT-01")).toBe(false);

    const conflictReviews = writerFake.inserts("mapping_reviews").filter((v) => v[3] === "cross_source_invoice_conflict");
    expect(conflictReviews).toHaveLength(1);
    expect(conflictReviews[0]![4]).toBe("high");
    expect(String(conflictReviews[0]![5])).toContain("A-9999");
    expect(String(conflictReviews[0]![5])).toContain("120000.00");
    expect(String(conflictReviews[0]![5])).toContain("150000.00");
  });

  it("CSG-02: 07_BANKA_HAREKETLERI cross_channel_dedupe_hash ('xch:...') üretir ve MT940 satırı mevcutsa çift kayıt açmaz", async () => {
    const VAKIF_ACCT_ID = "acct-vakif-tl-001";
    const mt940CrossHash = computeCrossChannelDedupeHash({
      bankAccountId: VAKIF_ACCT_ID,
      txnDate: "2026-05-03",
      amount: -35000,
      currency: "TRY",
      reference: null,
    });

    class CrossBankReadOnlyClient extends ReadOnlyFakeClient {
      override async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
        const res = await super.query<T>(text, values);
        const low = text.trim().toLowerCase();
        if (low.startsWith("select entity_id from public.import_external_keys")) {
          if (values[0] === "bank_accounts" && values[1] === "BANKA-VAKIF-TL") {
            return { rows: [{ entity_id: VAKIF_ACCT_ID } as T], rowCount: 1 };
          }
        }
        if (low.includes("from public.bank_transactions") && low.includes("cross_channel_dedupe_hash = $2")) {
          if (values[0] === VAKIF_ACCT_ID && values[1] === mt940CrossHash) {
            return { rows: [{ id: "bt-mt940-existing", channel: "mt940", status: "unmatched" } as T], rowCount: 1 };
          }
        }
        return res;
      }
    }

    class CrossBankWriteClient extends RecordingFakeClient {
      override async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
        const low = text.trim().toLowerCase();
        if (low.startsWith("select 1 from public.bank_accounts where cash_account_id")) {
          this.queries.push({ text, values });
          return values[0] === VAKIF_ACCT_ID
            ? { rows: [{ "?column?": 1 } as T], rowCount: 1 }
            : { rows: [] as T[], rowCount: 0 };
        }
        if (low.includes("from public.bank_transactions") && low.includes("cross_channel_dedupe_hash = $2")) {
          this.queries.push({ text, values });
          if (values[0] === VAKIF_ACCT_ID && values[1] === mt940CrossHash) {
            return { rows: [{ id: "bt-mt940-existing", channel: "mt940", status: "unmatched" } as T], rowCount: 1 };
          }
          return { rows: [] as T[], rowCount: 0 };
        }
        return super.query<T>(text, values);
      }
    }

    const preview = await mapWorkbook(asClient(new CrossBankReadOnlyClient()), parsed, {
      filename: "csg02.xlsx",
      actorId: ACTOR,
      dryRun: true,
    });
    const fakeWrite = new CrossBankWriteClient({ "bank_accounts/BANKA-VAKIF-TL": VAKIF_ACCT_ID });
    const written = await mapWorkbook(asWriter(fakeWrite), parsed, {
      filename: "csg02.xlsx",
      actorId: ACTOR,
    });

    // 3 hazır banka hareketinden 1'i MT940 ile eşleşti (updated: 1), kalan 2'si yeni (inserted: 2)
    expect(preview.perTable.bank_transactions).toEqual({ inserted: 2, updated: 1 });
    expect(written.perTable.bank_transactions).toEqual({ inserted: 2, updated: 1 });
    expect(fakeWrite.ledger.get("bank_transactions/HRK-001")).toBe("bt-mt940-existing");

    // Yeni yazılan V2 banka hareketlerinde channel='import_v2' ve cross_channel_dedupe_hash='xch:...' bulunur
    const btInserts = fakeWrite.queries.filter((q) =>
      q.text.trim().toLowerCase().startsWith("insert into public.bank_transactions"),
    );
    expect(btInserts).toHaveLength(2);
    for (const ins of btInserts) {
      const m = /^insert into public\.bank_transactions\s*\(([^)]+)\)/i.exec(ins.text.trim().replace(/\s+/g, " "))!;
      const cols = m[1]!.split(",").map((c) => c.trim());
      const chIdx = cols.indexOf("channel");
      const xchIdx = cols.indexOf("cross_channel_dedupe_hash");
      expect(ins.values[chIdx]).toBe("import_v2");
      expect(String(ins.values[xchIdx])).toMatch(/^xch:[0-9a-f]{40}$/);
    }
  });

  it("07->06 ve 08/09->11 reddedilen üst kayıtlar alt satırları blocked_by_parent yapar ve 13_FX borç işareti negatiftir", async () => {
    const wb = await buildFixtureWorkbook();
    // 06_BANKA_HESAPLARI: zorunlu 'banka' boş -> rejected; bağlı 07 satırı blocked_by_parent
    const ws06 = wb.getWorksheet("06_BANKA_HESAPLARI")!;
    const spec06 = sheetByName("06_BANKA_HESAPLARI")!;
    ws06.addRow(spec06.columns.map((c) => {
      const bad06: Record<string, unknown> = { external_id: "BNK-RED-01", banka: null, hesap_adi: "Eksik Bankalı", para_birimi: "TRY" };
      return c.key in bad06 ? bad06[c.key] : null;
    }));
    const ws07 = wb.getWorksheet("07_BANKA_HAREKETLERI")!;
    const spec07 = sheetByName("07_BANKA_HAREKETLERI")!;
    ws07.addRow(spec07.columns.map((c) => {
      const child07: Record<string, unknown> = { external_id: "HRK-BLK-01", account_external_id: "BNK-RED-01", islem_tarihi: "2026-05-20", yon: "inflow", tutar: 9000, para_birimi: "TRY" };
      return c.key in child07 ? child07[c.key] : null;
    }));

    // 11_PROJELER: zorunlu 'proje_adi' boş -> rejected; bağlı 08 ve 09 satırları blocked_by_parent
    const ws11 = wb.getWorksheet("11_PROJELER")!;
    const spec11 = sheetByName("11_PROJELER")!;
    ws11.addRow(spec11.columns.map((c) => {
      const bad11: Record<string, unknown> = { external_id: "PRJ-RED-01", proje_adi: null, para_birimi: "TRY" };
      return c.key in bad11 ? bad11[c.key] : null;
    }));
    const ws08 = wb.getWorksheet("08_FATURALAR")!;
    const spec08 = sheetByName("08_FATURALAR")!;
    ws08.addRow(spec08.columns.map((c) => {
      const child08: Record<string, unknown> = {
        external_id: "FTR-BLK-01", fatura_tipi: "sales", fatura_no: "BLK-1", duzenleme_tarihi: "2026-05-20",
        karsi_taraf: "Müşteri A", net_tutar: 1000, vergi_tutari: 200, toplam_tutar: 1200, para_birimi: "TRY",
        durum: "open", project_external_id: "PRJ-RED-01",
      };
      return c.key in child08 ? child08[c.key] : null;
    }));
    const ws09 = wb.getWorksheet("09_SIPARISLER")!;
    const spec09 = sheetByName("09_SIPARISLER")!;
    ws09.addRow(spec09.columns.map((c) => {
      const child09: Record<string, unknown> = {
        external_id: "SIP-BLK-01", siparis_tipi: "sales", siparis_no: "SO-BLK-1", siparis_tarihi: "2026-05-20",
        karsi_taraf: "Müşteri A", toplam_tutar: 5000, para_birimi: "TRY", durum: "open", project_external_id: "PRJ-RED-01",
      };
      return c.key in child09 ? child09[c.key] : null;
    }));

    const p = parseWorkbook(wb);
    const seed = {
      "bank_accounts/BNK-RED-01": "stale-old-bank-id",
      "projects/PRJ-RED-01": "stale-old-project-id",
    };
    const preview = await mapWorkbook(asClient(new ReadOnlyFakeClient()), p, { filename: "blk.xlsx", actorId: ACTOR, dryRun: true });
    const fakeWrite = new RecordingFakeClient(seed);
    const written = await mapWorkbook(asWriter(fakeWrite), p, { filename: "blk.xlsx", actorId: ACTOR });

    expect(preview.rowsBlockedByParent).toBe(3);
    expect(written.rowsBlockedByParent).toBe(3);
    expect(preview.reviewsOpened).toBe(written.reviewsOpened);
    expect(fakeWrite.ledger.has("bank_transactions/HRK-BLK-01")).toBe(false);
    expect(fakeWrite.ledger.has("invoices/FTR-BLK-01")).toBe(false);
    expect(fakeWrite.ledger.has("orders/SIP-BLK-01")).toBe(false);

    // 13_FX_POZISYONU: FX-002 ('payable', 20000 EUR) negatif maruziyet (-20000) olarak yazılır
    const fxInserts = fakeWrite.inserts("fx_positions");
    expect(fxInserts).toHaveLength(3);
    const eurPayable = fxInserts.find((vals) => vals[0] === "EUR" && vals[2] === "payable");
    expect(eurPayable).toBeDefined();
    expect(eurPayable![1]).toBe(-20000);
  });
});

describe("F2.6 · 15_MALIYET kanonik kategori sözlüğü, bilinmeyen kategori incelemesi ve çoklu döviz kalkanı (DEC-F04-04)", () => {
  const ACTOR = "00000000-0000-0000-0000-000000000001";

  it("CANONICAL_V2_COST_CATEGORIES tüm sözleşme/fixture/G08 kategorilerini Türkçe ve ASCII normalize biçimde tanır", () => {
    expect(CANONICAL_V2_COST_CATEGORIES.length).toBeGreaterThanOrEqual(12);
    const validSamples = [
      "Yemek",
      "Servis",
      "sigorta",
      "Atölye İşçilik ve Enerji",
      "Sabit Genel Üretim",
      "Mesaili Toplam Üretim Gideri",
      "İşçilik",
      "Kira",
      "Elektrik / Enerji",
      "Bakım-Onarım",
      "Amortisman",
      "Genel Yönetim",
      "Malzeme & Sarf",
      "Finansman",
      "Diğer Sabit",
      "Diğer Değişken",
    ];
    for (const sample of validSamples) {
      expect(resolveCanonicalCostCategory(sample), `geçerli kategori: ${sample}`).not.toBeNull();
    }
    expect(resolveCanonicalCostCategory("Kripto Spekülasyon Gideri")).toBeNull();
    expect(resolveCanonicalCostCategory("Şahsi Aile Harcaması")).toBeNull();
  });

  it("15_MALIYET bilinmeyen kategori geldiğinde satırı yutmaz veya uydurma sınıfa sokmaz; unknown_cost_category (medium) açar ve dryRun=write paritesini korur", async () => {
    const wb = await buildFixtureWorkbook();
    const ws = wb.getWorksheet("15_MALIYET")!;
    const spec = sheetByName("15_MALIYET")!;
    const unknownRow: Record<string, unknown> = {
      external_id: "MAL-UNKNOWN-01",
      senaryo: "normal",
      maliyet_kategorisi: "Uzay Ar-Ge Deneme Gideri",
      aciklama: "Tanımsız kategori testi",
      aylik_tutar: 4200,
      para_birimi: "TRY",
      aylik_calisma_saati: 198,
      verim_orani: 0.85,
    };
    ws.addRow(spec.columns.map((c) => (c.key in unknownRow ? unknownRow[c.key] : null)));
    const p = parseWorkbook(wb);

    const preview = await mapWorkbook(asClient(new ReadOnlyFakeClient()), p, {
      filename: "unknown-cat.xlsx",
      actorId: ACTOR,
      dryRun: true,
    });
    const fakeWrite = new RecordingFakeClient();
    const written = await mapWorkbook(asWriter(fakeWrite), p, {
      filename: "unknown-cat.xlsx",
      actorId: ACTOR,
    });

    expect(preview.rowsStaged).toBe(written.rowsStaged);
    expect(preview.rowsMapped).toBe(written.rowsMapped);
    expect(preview.rowsNeedsReview).toBe(written.rowsNeedsReview);
    expect(preview.reviewsOpened).toBe(written.reviewsOpened);
    expect(preview.perTable.cost_model_items).toEqual(written.perTable.cost_model_items);

    // Kanonik 3 satır yazıldı, bilinmeyen kategori satırı domain tablosuna YAZILMADI
    expect(written.perTable.cost_model_items).toEqual({ inserted: 3, updated: 0 });
    expect(fakeWrite.ledger.has("cost_model_items/MAL-UNKNOWN-01")).toBe(false);

    const catReviews = fakeWrite
      .inserts("mapping_reviews")
      .filter((v) => v[3] === "unknown_cost_category");
    expect(catReviews).toHaveLength(1);
    expect(catReviews[0]![4]).toBe("medium");
    expect(String(catReviews[0]![5])).toContain("Uzay Ar-Ge Deneme Gideri");
  });

  it("15_MALIYET kursuz yabancı para satırında unrated_foreign_cost_item (medium) açar ve aynı senaryoda saat çelişkisini yakalar (dryRun=write)", async () => {
    const wb = await buildFixtureWorkbook();
    const ws = wb.getWorksheet("15_MALIYET")!;
    const spec = sheetByName("15_MALIYET")!;
    const usdUnratedRow: Record<string, unknown> = {
      external_id: "MAL-USD-01",
      senaryo: "normal",
      maliyet_kategorisi: "Bakım ve Onarım",
      aciklama: "İthal CNC bakım paketi",
      aylik_tutar: 250,
      para_birimi: "USD",
      aylik_calisma_saati: 220, // fixture'daki 198 saat ile çelişiyor!
      verim_orani: 0.85,
    };
    ws.addRow(spec.columns.map((c) => (c.key in usdUnratedRow ? usdUnratedRow[c.key] : null)));
    const p = parseWorkbook(wb);

    const preview = await mapWorkbook(asClient(new ReadOnlyFakeClient()), p, {
      filename: "unrated-usd.xlsx",
      actorId: ACTOR,
      dryRun: true,
    });
    const fakeWrite = new RecordingFakeClient();
    const written = await mapWorkbook(asWriter(fakeWrite), p, {
      filename: "unrated-usd.xlsx",
      actorId: ACTOR,
    });

    expect(preview.rowsMapped).toBe(written.rowsMapped);
    expect(preview.reviewsOpened).toBe(written.reviewsOpened);
    expect(preview.perTable.cost_model_items).toEqual(written.perTable.cost_model_items);

    const fxReviews = fakeWrite
      .inserts("mapping_reviews")
      .filter((v) => v[3] === "unrated_foreign_cost_item");
    expect(fxReviews).toHaveLength(1);
    expect(fxReviews[0]![4]).toBe("medium");
    expect(String(fxReviews[0]![5])).toContain("USD");

    const paramReviews = fakeWrite
      .inserts("mapping_reviews")
      .filter((v) => v[3] === "reconciliation_mismatch");
    expect(paramReviews.some((v) => String(v[5]).includes("15_MALIYET"))).toBe(true);
  });
});

describe("F2.7 · 16_MAKINE_ROI → machine_assets + machine_roi_snapshots köprüsü ve unrated_foreign_roi_item kalkanı", () => {
  const ACTOR = "00000000-0000-0000-0000-000000000001";

  it("16_MAKINE_ROI hazır makine satırında machine_assets ile birlikte 12x yıllık machine_roi_snapshots üretir ve perTable sözleşmesini korur", async () => {
    const fakeWrite = new RecordingFakeClient();
    const written = await mapWorkbook(asWriter(fakeWrite), parsed, {
      filename: "f27-roi.xlsx",
      actorId: ACTOR,
      evaluationYear: 2026,
    });

    expect(written.perTable.machine_assets).toEqual({ inserted: 1, updated: 0 });
    expect("machine_roi_snapshots" in written.perTable).toBe(false);

    const roiSnaps = fakeWrite.inserts("machine_roi_snapshots");
    expect(roiSnaps).toHaveLength(1);
    // Awea in fixture: monthly_revenue=40000 (12x=480000), monthly_operating_cost=12000 (12x=144000), net=336000
    const snapVals = roiSnaps[0]!;
    expect(snapVals[1]).toBe(2026);
    expect(snapVals[2]).toBe(480000);
    expect(snapVals[3]).toBe(144000);
    expect(snapVals[4]).toBe(336000);
    expect(snapVals[5]).toBe("calculated");
    expect(snapVals[9]).toBe(10); // 120 ay / 12 = 10 yıl
  });

  it("16_MAKINE_ROI kursuz yabancı para (USD) satırında unrated_foreign_roi_item açar, 1:1 TRY snapshot üretmez ve dryRun=write paritesini korur", async () => {
    const wb = await buildFixtureWorkbook();
    const ws = wb.getWorksheet("16_MAKINE_ROI")!;
    const spec = sheetByName("16_MAKINE_ROI")!;
    const usdRow: Record<string, unknown> = {
      external_id: "MKN-USD-NORATE",
      makine_adi: "Mazak 5 Eksen USD",
      makine_kodu: "MZK-USD-01",
      alis_tarihi: "2026-06-01",
      alis_bedeli: 100000,
      para_birimi: "USD",
      aylik_gelir: 8000,
      aylik_operasyon_maliyeti: 3000,
      yillik_bakim_maliyeti: 2000,
      faydali_omur_ay: 120,
      aktif: "EVET",
    };
    ws.addRow(spec.columns.map((c) => (c.key in usdRow ? usdRow[c.key] : null)));
    const p = parseWorkbook(wb);

    const preview = await mapWorkbook(asClient(new ReadOnlyFakeClient()), p, {
      filename: "unrated-roi.xlsx",
      actorId: ACTOR,
      dryRun: true,
      evaluationYear: 2026,
    });
    const fakeWrite = new RecordingFakeClient();
    const written = await mapWorkbook(asWriter(fakeWrite), p, {
      filename: "unrated-roi.xlsx",
      actorId: ACTOR,
      evaluationYear: 2026,
    });

    expect(preview.rowsMapped).toBe(written.rowsMapped);
    expect(preview.reviewsOpened).toBe(written.reviewsOpened);
    expect(preview.perTable.machine_assets).toEqual(written.perTable.machine_assets);

    const fxRoiReviews = fakeWrite
      .inserts("mapping_reviews")
      .filter((v) => v[3] === "unrated_foreign_roi_item");
    expect(fxRoiReviews).toHaveLength(1);
    expect(fxRoiReviews[0]![4]).toBe("medium");
    expect(String(fxRoiReviews[0]![5])).toContain("USD");

    const roiSnaps = fakeWrite.inserts("machine_roi_snapshots");
    expect(roiSnaps).toHaveLength(2);
    const usdSnap = roiSnaps[1]!;
    expect(usdSnap[2]).toBeNull(); // revenue TRY = null (asla 1:1 96.000 değil!)
    expect(usdSnap[3]).toBeNull(); // cost TRY = null
    expect(usdSnap[4]).toBeNull(); // remaining TRY = null
    expect(usdSnap[5]).toBe("needs_review");
  });
});
