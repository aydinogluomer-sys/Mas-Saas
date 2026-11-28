// Domain eşlemesinin sözleşmeyle örtüştüğünü ve kararların anlamlı olduğunu doğrular.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DATA_SHEETS } from "./contract";
import {
  COLUMN_TARGETS,
  SOURCE_ROW_READERS,
  assertComplete,
  columnResolutionFor,
  domainColumnsFor,
  listColumnResolutions,
  summarizeColumnResolutions,
  targetFor,
} from "./domain-map";
import { FAMILY_WRITERS } from "./mapper";
import { V2_REVENUE_KEY } from "../../production/source-revenue";

describe("Eşleme bütünlüğü", () => {
  // Bu testin tek işi şu: bir kolon eklenip kararı yazılmadığında süit KIRMIZI olsun.
  // Sessiz atlama, kullanıcının doldurduğu bir alanın çöpe gitmesi demek.
  it("her sözleşme kolonunun tam olarak bir kararı var", () => {
    expect(() => assertComplete()).not.toThrow();
    expect(assertComplete().checked).toBe(
      DATA_SHEETS.reduce((n, s) => n + s.columns.length, 0),
    );
  });

  it("eşlemede sözleşmede olmayan kayıt yok", () => {
    const gecerli = new Set(DATA_SHEETS.flatMap((s) => s.columns.map((c) => `${s.name}.${c.key}`)));
    const fazla = Object.keys(COLUMN_TARGETS).filter((k) => !gecerli.has(k));
    expect(fazla).toEqual([]);
  });

  it("her `external_id` kolonu deftere gider, domain kaydına değil", () => {
    for (const sheet of DATA_SHEETS) {
      if (!sheet.columns.some((c) => c.key === "external_id")) continue;
      expect(targetFor(sheet.name, "external_id")?.kind, sheet.name).toBe("ledger");
    }
  });
});

describe("Kararların anlamı", () => {
  it("hedef alanlar `tablo.kolon` biçiminde", () => {
    for (const [k, t] of Object.entries(COLUMN_TARGETS)) {
      if (t.kind !== "domain" && t.kind !== "parent") continue;
      expect(t.field, k).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
  });

  // Gerekçesiz bir "karşılığı yok" kararı, kararı hiç vermemekle aynı: okuyan kişi bunun
  // bilinçli mi yoksa unutulmuş mu olduğunu ayırt edemez.
  it("her `karşılığı yok` kararının okunabilir bir gerekçesi var", () => {
    for (const [k, t] of Object.entries(COLUMN_TARGETS)) {
      if (t.kind !== "not_persisted") continue;
      expect(t.reason.length, k).toBeGreaterThan(20);
      expect(t.reason, k).toMatch(/\.$/);
    }
  });

  it("domain hedefleri, ait oldukları sayfanın hedef tablosuyla ya da bilinen bir üst tabloyla tutarlı", () => {
    // Üst kayıtlar sayfanın kendi tablosu değildir ama keyfi de değildir: yalnız bu üçü.
    const UST_TABLOLAR = new Set(["cash_accounts", "budgets", "cashflow_months"]);

    for (const sheet of DATA_SHEETS) {
      for (const col of sheet.columns) {
        const t = targetFor(sheet.name, col.key);
        if (!t || (t.kind !== "domain" && t.kind !== "parent")) continue;
        const tablo = t.field.split(".")[0];
        const beklenen = sheet.domainTable;
        expect(
          tablo === beklenen || UST_TABLOLAR.has(tablo),
          `${sheet.name}.${col.key} → ${t.field} (sayfanın hedefi: ${beklenen})`,
        ).toBe(true);
      }
    }
  });
});

describe("Yazıcılar ile eşleme birbirini tutuyor", () => {
  it("domain hedefi olan her ailenin yazıcısı var", () => {
    for (const sheet of DATA_SHEETS) {
      const domainHedefi = Object.keys(domainColumnsFor(sheet.name)).length > 0;
      if (!domainHedefi) continue;
      expect(
        sheet.family in FAMILY_WRITERS,
        `${sheet.name} ailesinin domain hedefi var ama yazıcısı yok`,
      ).toBe(true);
    }
  });

  // Faz 50 (0103) ile 15_MALIYET (`cost_model_items`) ve 17_KREDI_LIMITLERI (`credit_facilities`)
  // dâhil tüm sözleşme sayfalarının domain yazıcısı tamamlandı.
  it("tüm 17 sözleşme sayfasının domain yazıcısı var ve 14/15/16/17 kolonları eksiksiz kalıcı", () => {
    const yazicisiz = DATA_SHEETS
      .filter((s) => s.domainTable !== null && !(s.family in FAMILY_WRITERS))
      .map((s) => s.family);
    expect(yazicisiz).toEqual([]);

    for (const family of ["capacity", "cost", "machine_roi", "credit_facilities"]) {
      const sheet = DATA_SHEETS.find((s) => s.family === family)!;
      for (const col of sheet.columns) {
        const t = targetFor(sheet.name, col.key)!;
        const expectedKind = col.key === "external_id" ? "ledger" : "domain";
        expect(t.kind, `${sheet.name}.${col.key}`).toBe(expectedKind);
      }
    }
  });
});

describe("Migration 0103 (0088 uzantısı) ile aynı tablolardan bahsediyoruz", () => {
  it("eşlemedeki her domain tablosu deftere de kayıt yazabilir", () => {
    const sql = readFileSync(
      path.resolve(
        __dirname,
        "../../../../supabase/migrations/0103_close_operational_loops_and_reconciliation_signoffs.sql",
      ),
      "utf8",
    );
    const block = /constraint import_external_keys_entity_table_check[\s\S]*?check \(entity_table in \(([\s\S]*?)\)\)/.exec(sql);
    expect(block).not.toBeNull();
    const izinli = new Set([...block![1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
    const hedefTablolar = new Set(
      DATA_SHEETS.map((s) => s.domainTable).filter((t): t is string => t !== null),
    );
    for (const t of hedefTablolar) expect(izinli.has(t), `0103 CHECK listesinde yok: ${t}`).toBe(true);
  });
});

describe("F2.1 · 200 kolon (187 + 13) açık 4-durum çözünürlük sınıflandırması", () => {
  const EXPECTED_PENDING_RESOLUTION_IDS = [
    "01_ODEMELER.baslangic_tarihi",
    "01_ODEMELER.bitis_tarihi",
    "04_KREDI_TAKSITLERI.notlar",
    "05_NAKIT_AKISI.kategori",
    "05_NAKIT_AKISI.gerceklesen_planlanan",
    "09_SIPARISLER.siparis_tipi",
    "10_URUNLER.kategori",
    "11_PROJELER.durum",
    "12_BUTCE.karsi_taraf",
    "13_FX_POZISYONU.try_karsiligi",
    "13_FX_POZISYONU.notlar",
  ] as const;

  it("17 sekme / 200 kolon (57 zorunlu, 37 enum) ve 16 sekme / 187 kolon toplamlarını eksiksiz verir", () => {
    const full200 = summarizeColumnResolutions({ include17thSheet: true });
    expect(full200.sheetCount).toBe(17);
    expect(full200.totalColumns).toBe(200);
    expect(full200.requiredColumns).toBe(57);
    expect(full200.enumColumns).toBe(37);
    expect(full200.byTargetKind).toEqual({
      domain: 166,
      parent: 7,
      ledger: 16,
      not_persisted: 11,
    });
    expect(full200.byStatus).toEqual({
      mapped_direct: 56,
      read_from_source: 2,
      supported_optional: 131,
      pending_resolution: 11,
    });
    expect(
      full200.byStatus.mapped_direct +
        full200.byStatus.read_from_source +
        full200.byStatus.supported_optional +
        full200.byStatus.pending_resolution,
    ).toBe(200);

    const classic187 = summarizeColumnResolutions({ include17thSheet: false });
    expect(classic187.sheetCount).toBe(16);
    expect(classic187.totalColumns).toBe(187);
    expect(classic187.requiredColumns).toBe(53);
    expect(classic187.enumColumns).toBe(34);
    expect(classic187.byStatus).toEqual({
      mapped_direct: 52,
      read_from_source: 2,
      supported_optional: 122,
      pending_resolution: 11,
    });
    expect(full200.totalColumns - classic187.totalColumns).toBe(13);
  });

  it("11 adet not_persisted (pending_resolution) kolonun tamamı tek tek doğrulanabilir ve row_json'da korunur", () => {
    const summary = summarizeColumnResolutions();
    expect(summary.pendingResolutionColumns).toHaveLength(11);
    expect(summary.pendingResolutionColumns.map((c) => c.columnId)).toEqual([...EXPECTED_PENDING_RESOLUTION_IDS]);

    for (const id of EXPECTED_PENDING_RESOLUTION_IDS) {
      const [sheet, key] = id.split(".");
      const detail = columnResolutionFor(sheet, key);
      expect(detail, id).toBeDefined();
      expect(detail!.status).toBe("pending_resolution");
      expect(detail!.persistedTo).toBeNull();
      expect(detail!.preservedInRowJson).toBe(true);
      expect(detail!.pendingReason && detail!.pendingReason.length > 20).toBe(true);
    }

    // Yalnız 09_SIPARISLER.siparis_tipi sözleşmede zorunlu iken DB sütunu beklemektedir (F2.5 kapsamı)
    const requiredPending = summary.pendingResolutionColumns.filter((c) => c.required).map((c) => c.columnId);
    expect(requiredPending).toEqual(["09_SIPARISLER.siparis_tipi"]);
  });

  it("read_from_source kolonları (14_KAPASITE.satis_fiyati ve para_birimi) gerçek source-revenue okuyucusuyla hizalıdır", () => {
    expect(V2_REVENUE_KEY).toBe("satis_fiyati");
    const summary = summarizeColumnResolutions();
    expect(summary.readFromSourceColumns.map((c) => c.columnId)).toEqual([
      "14_KAPASITE.satis_fiyati",
      "14_KAPASITE.para_birimi",
    ]);

    const priceRes = columnResolutionFor("14_KAPASITE", "satis_fiyati")!;
    expect(priceRes.status).toBe("read_from_source");
    expect(priceRes.persistedTo).toBe("production_parts.unit_sale_price");
    expect(priceRes.sourceReaders).toEqual(SOURCE_ROW_READERS["14_KAPASITE.satis_fiyati"]);
    expect(priceRes.preservedInRowJson).toBe(true);

    const ccyRes = columnResolutionFor("14_KAPASITE", "para_birimi")!;
    expect(ccyRes.status).toBe("read_from_source");
    expect(ccyRes.persistedTo).toBe("production_parts.currency");
    expect(ccyRes.sourceReaders.length).toBeGreaterThan(0);

    // Tüketici dosyalarının gerçekten depoda var olduğunu ve row_json okuduğunu doğrula
    const sourceRevFile = readFileSync(
      path.resolve(__dirname, "../../production/source-revenue.ts"),
      "utf8",
    );
    expect(sourceRevFile).toContain('V2_REVENUE_KEY = "satis_fiyati"');
    expect(sourceRevFile).toContain("rowJson.para_birimi");
  });

  it("listColumnResolutions her kolon için geçerli hedef veya gerekçe üretir; tanımsız kolon için undefined döner", () => {
    const all = listColumnResolutions();
    expect(all).toHaveLength(200);
    for (const d of all) {
      expect(d.preservedInRowJson).toBe(true);
      if (d.status === "pending_resolution") {
        expect(d.persistedTo).toBeNull();
        expect(d.pendingReason).toBeTruthy();
      } else {
        expect(d.persistedTo).toMatch(/^[a-z_]+\.[a-z_]+$/);
        expect(d.pendingReason).toBeNull();
      }
    }
    expect(columnResolutionFor("99_YOK", "kolon")).toBeUndefined();
    expect(columnResolutionFor("01_ODEMELER", "olmayan_kolon")).toBeUndefined();
  });
});
