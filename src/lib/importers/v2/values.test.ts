// Standart Import V2 — değer normalizasyonu sözleşme testleri.
//
// Bu dosyanın en önemli bloğu "BOŞ ≠ SIFIR". Diğer her şey ondan sonra gelir: bir tarih
// biçimini yanlış okumak tek bir satırı bozar, boş hücreyi 0 saymak bütün finansal tabloyu
// olduğundan iyi gösterir.
import { describe, expect, it } from "vitest";
import {
  EXCEL_DATE1904_OFFSET_DAYS,
  isBlank, parseText, parseNumber, parseNumberString, parseInteger,
  parseDate, parseMonth, parseEnum, parseBoolean, parsePercent, excelSerialToISO, unwrapCell,
} from "./values";

describe("BOŞ ≠ SIFIR — sürüm sözleşmesi", () => {
  const blanks = [null, undefined, "", "   ", "-", "—", "–"];

  it.each(blanks)("boş girdi (%p) 'blank' döner ve değeri null'dır — 0 DEĞİL", (raw) => {
    const r = parseNumber(raw);
    expect(r.status).toBe("blank");
    expect(r.value).toBeNull();
    expect(r.value).not.toBe(0);
  });

  it("açıkça yazılmış 0 'ok' döner ve değeri 0'dır", () => {
    const r = parseNumber(0);
    expect(r.status).toBe("ok");
    expect(r.value).toBe(0);
  });

  it("metin '0' da gerçek sıfırdır", () => {
    expect(parseNumber("0")).toMatchObject({ status: "ok", value: 0 });
    expect(parseNumber("0,00")).toMatchObject({ status: "ok", value: 0 });
  });

  it("boş ile sıfır AYNI sonucu vermez", () => {
    const bos = parseNumber("");
    const sifir = parseNumber("0");
    expect(bos.value).toBeNull();
    expect(sifir.value).toBe(0);
    expect(bos.value).not.toBe(sifir.value);
  });

  it("`Number(v) || 0` tuzağı: boş, 0'a çevrilmiyor", () => {
    // Bu satır kasıtlı: yanlış uygulamanın ne üreteceğini gösterir.
    const yanlis = Number("") || 0;
    expect(yanlis).toBe(0);
    // Doğru uygulama aynı girdide null üretir.
    expect(parseNumber("").value).toBeNull();
  });

  it("isBlank yalnız gerçekten boş sayılan işaretleri kabul eder", () => {
    for (const b of blanks) expect(isBlank(b)).toBe(true);
    expect(isBlank(0)).toBe(false);
    expect(isBlank("0")).toBe(false);
    expect(isBlank(false)).toBe(false);
  });
});

describe("Türkçe ve İngilizce sayı biçimleri", () => {
  it("ayırıcısız tam sayı", () => {
    expect(parseNumberString("35000")).toMatchObject({ status: "ok", value: 35000 });
  });

  it("iki ayırıcı varsa sonuncusu ondalıktır", () => {
    expect(parseNumberString("35.000,50")).toMatchObject({ status: "ok", value: 35000.5 });
    expect(parseNumberString("35,000.50")).toMatchObject({ status: "ok", value: 35000.5 });
    expect(parseNumberString("1.234.567,89")).toMatchObject({ status: "ok", value: 1234567.89 });
  });

  it("tek ayırıcı birden fazla kez geçerse binliktir", () => {
    expect(parseNumberString("1.234.567")).toMatchObject({ status: "ok", value: 1234567 });
    expect(parseNumberString("1,234,567")).toMatchObject({ status: "ok", value: 1234567 });
  });

  it("ardından 3 hane yoksa ondalıktır", () => {
    expect(parseNumberString("35000,5")).toMatchObject({ status: "ok", value: 35000.5 });
    expect(parseNumberString("35000.50")).toMatchObject({ status: "ok", value: 35000.5 });
    expect(parseNumberString("71744,1162")).toMatchObject({ status: "ok", value: 71744.1162 });
  });

  it("tam 3 hane BELİRSİZDİR: değer üretilir ama işaretlenir", () => {
    const r = parseNumberString("35.000");
    expect(r.status).toBe("ambiguous");
    expect(r.value).toBe(35000);
    expect(r.reason).toContain("binlik");
  });

  it("gerçek sayısal hücrede belirsizlik yoktur", () => {
    // Excel numeric cell → doğrudan kullanılır, metin ayrıştırma yoluna girmez.
    expect(parseNumber(35000)).toMatchObject({ status: "ok", value: 35000 });
    expect(parseNumber(35.0)).toMatchObject({ status: "ok", value: 35 });
  });

  it("para birimi işaretleri temizlenir, işaret korunur", () => {
    expect(parseNumberString("35.000,50 TL")).toMatchObject({ value: 35000.5 });
    expect(parseNumberString("₺1.500.000")).toMatchObject({ value: 1500000 });
    expect(parseNumberString("-45000")).toMatchObject({ status: "ok", value: -45000 });
    expect(parseNumberString("$1,234.56")).toMatchObject({ value: 1234.56 });
  });

  it("parantezli muhasebe negatifi", () => {
    expect(parseNumberString("(1.234,50)")).toMatchObject({ value: -1234.5 });
  });

  it("bozuk binlik gruplaması reddedilir", () => {
    expect(parseNumberString("1.23.456").status).toBe("invalid");
  });

  it("sayı olmayan metin reddedilir — 0'a düşmez", () => {
    const r = parseNumber("yok");
    expect(r.status).toBe("invalid");
    expect(r.value).toBeNull();
  });

  it("tam sayı alanında ondalık reddedilir", () => {
    expect(parseInteger("3,5").status).toBe("invalid");
    expect(parseInteger("3")).toMatchObject({ status: "ok", value: 3 });
  });
});

describe("Tarih", () => {
  it("Excel seri numarası doğru çözülür", () => {
    // TEMİZ.xlsx denetiminde ölçülen gerçek değerler.
    expect(excelSerialToISO(46234)).toBe("2026-07-31");
    expect(excelSerialToISO(46265)).toBe("2026-08-31");
    expect(excelSerialToISO(46284)).toBe("2026-09-19");
    expect(excelSerialToISO(46326)).toBe("2026-10-31");
    expect(excelSerialToISO(45583)).toBe("2024-10-18");
  });

  it("ISO biçimi tek okumadır", () => {
    expect(parseDate("2026-05-31")).toMatchObject({ status: "ok", value: "2026-05-31" });
  });

  it("gerçek Date nesnesi gün kaydırmadan okunur", () => {
    expect(parseDate(new Date(Date.UTC(2026, 6, 31)))).toMatchObject({ value: "2026-07-31" });
  });

  it("gün > 12 ise ayırıcılı biçim tek okumadır", () => {
    expect(parseDate("31.07.2026")).toMatchObject({ status: "ok", value: "2026-07-31" });
    expect(parseDate("31/07/2026")).toMatchObject({ status: "ok", value: "2026-07-31" });
  });

  it("ay > 12 ise sıra aa/gg olarak çözülür", () => {
    expect(parseDate("07/31/2026")).toMatchObject({ status: "ok", value: "2026-07-31" });
  });

  it("hem gün hem ay ≤ 12 ise BELİRSİZDİR — işaretlenir", () => {
    const r = parseDate("05.03.2026");
    expect(r.status).toBe("ambiguous");
    expect(r.value).toBe("2026-03-05");
    // Gerekçe HER İKİ okumayı da söylemeli — kullanıcı hangi varsayımın yapıldığını görsün.
    expect(r.reason).toContain("gg/aa");
    expect(r.reason).toContain("aa/gg");
  });

  it("iki haneli yıl TAHMİN EDİLMEZ", () => {
    const r = parseDate("01/02/03");
    expect(r.status).toBe("invalid");
    expect(r.value).toBeNull();
    expect(r.reason).toContain("belirsiz");
  });

  it("var olmayan tarih reddedilir", () => {
    expect(parseDate("2026-02-30").status).toBe("invalid");
    expect(parseDate("31.02.2026").status).toBe("invalid");
  });

  it("boş tarih null'dır", () => {
    expect(parseDate("")).toMatchObject({ status: "blank", value: null });
  });
});

describe("Dönem", () => {
  it("YYYY-AA kabul edilir", () => {
    expect(parseMonth("2026-05")).toMatchObject({ status: "ok", value: "2026-05" });
    expect(parseMonth("2026-5")).toMatchObject({ status: "ok", value: "2026-05" });
  });
  it("tam tarihten dönem türetilir", () => {
    expect(parseMonth("2026-05-31")).toMatchObject({ status: "ok", value: "2026-05" });
  });
  it("geçersiz ay reddedilir", () => {
    expect(parseMonth("2026-13").status).toBe("invalid");
  });
});

describe("Enum ve mantıksal", () => {
  const allowed = ["monthly", "weekly", "irregular"] as const;

  it("büyük/küçük harf duyarsız eşleşir", () => {
    expect(parseEnum("MONTHLY", allowed)).toMatchObject({ status: "ok", value: "monthly" });
  });
  it("listede olmayan değer reddedilir ve izin verilenleri söyler", () => {
    const r = parseEnum("aylik", allowed);
    expect(r.status).toBe("invalid");
    expect(r.reason).toContain("monthly");
  });
  it("boş enum null'dır", () => {
    expect(parseEnum("", allowed)).toMatchObject({ status: "blank", value: null });
  });
  it("EVET/HAYIR ve TRUE/FALSE", () => {
    expect(parseBoolean("EVET")).toMatchObject({ status: "ok", value: true });
    expect(parseBoolean("hayır")).toMatchObject({ status: "ok", value: false });
    expect(parseBoolean(true)).toMatchObject({ status: "ok", value: true });
    expect(parseBoolean(0)).toMatchObject({ status: "ok", value: false });
  });
  it("anlaşılmayan mantıksal değer reddedilir", () => {
    expect(parseBoolean("belki").status).toBe("invalid");
  });
});

describe("Yüzde", () => {
  it("ham sayı olarak saklanır", () => {
    expect(parsePercent("3,14")).toMatchObject({ status: "ok", value: 3.14 });
    expect(parsePercent(3.14)).toMatchObject({ status: "ok", value: 3.14 });
    expect(parsePercent("%3,14")).toMatchObject({ status: "ok", value: 3.14 });
  });
  it("boş yüzde null'dır — 0 değil", () => {
    expect(parsePercent("")).toMatchObject({ status: "blank", value: null });
  });
});

describe("Formül hücreleri (§32)", () => {
  it("son hesaplanmış değer kullanılır", () => {
    expect(parseNumber({ formula: "B9*B5", result: 3443717.58 })).toMatchObject({
      status: "ok", value: 3443717.58,
    });
  });
  it("hesaplanmamış formül bilinmiyor sayılır — 0 değil", () => {
    const r = parseNumber({ formula: "SUM(A1:A9)" });
    expect(r.status).toBe("blank");
    expect(r.value).toBeNull();
  });
  it("zengin metin düz metne indirgenir", () => {
    expect(unwrapCell({ richText: [{ text: "MAS " }, { text: "ELEKTRİK" }] })).toBe("MAS ELEKTRİK");
    expect(parseText({ richText: [{ text: "AKR" }] })).toMatchObject({ status: "ok", value: "AKR" });
  });
});

describe("Metin", () => {
  it("kırpılır, boş metin null olur", () => {
    expect(parseText("  MAS ELEKTRİK  ")).toMatchObject({ status: "ok", value: "MAS ELEKTRİK" });
    expect(parseText("   ")).toMatchObject({ status: "blank", value: null });
  });
});

// Wave 0: incelenmemiş katman (46541d8) bu bloğun yerinde sayı alanındaki hatayı 0, metin
// alanındaki hatayı boş kabul eden iki test taşıyordu — yani regresyonu kilitliyordu. Kural
// tersidir: hata BİLİNMİYOR'dur, değer null, satır reddedilir.
describe("Formül hatası BİLİNMİYOR'dur — asla 0, asla sessiz boş değil", () => {
  const TOKENS = [
    "#REF!", "#DIV/0!", "#VALUE!", "#N/A", "#NAME?", "#NUM!", "#NULL!", "#SPILL!", "#CALC!",
    "#BAŞV!", "#SAYI/0!", "#DEĞER!", "#YOK",
  ];

  it.each(TOKENS)("sayı alanında '%s' → invalid, değer null, belirteç korunur (0 DEĞİL)", (t) => {
    const r = parseNumber(t);
    expect(r).toMatchObject({ status: "invalid", value: null, formulaError: t });
    expect(r.value).not.toBe(0);
    expect(r.reason).toContain("BİLİNMİYOR");
  });

  it("ExcelJS'in gerçek hücre biçimleri: {error}, {formula, result:{error}}, {sharedFormula, result:{error}}", () => {
    expect(parseNumber({ error: "#REF!" })).toMatchObject({ status: "invalid", value: null, formulaError: "#REF!" });
    expect(parseNumber({ formula: "A1/B1", result: { error: "#DIV/0!" } }))
      .toMatchObject({ status: "invalid", value: null, formulaError: "#DIV/0!" });
    expect(parseNumber({ sharedFormula: "C2", result: { error: "#N/A" } }))
      .toMatchObject({ status: "invalid", value: null, formulaError: "#N/A" });
  });

  it("her kolon tipi aynı kuralı uygular — metin ve enum dahil, sessiz boş YOK", () => {
    const e = { error: "#REF!" };
    for (const r of [
      parseInteger(e), parsePercent(e), parseDate(e), parseMonth(e), parseBoolean(e),
      parseEnum(e, ["active"]), parseText(e), parseText("#REF!"),
    ]) {
      expect(r).toMatchObject({ status: "invalid", value: null, formulaError: "#REF!" });
    }
  });

  it("ham hücre olduğu gibi döner — inceleme kaydı ve row_json için", () => {
    const e = { formula: "VLOOKUP(A1,X!A:B,2,0)", result: { error: "#N/A" } };
    expect(parseText(e).raw).toBe(e);
  });

  it("belirteç birebir eşleşmelidir: '#' ile başlayan sıradan metin hata değildir", () => {
    expect(parseText("#12 nolu sipariş")).toMatchObject({ status: "ok", value: "#12 nolu sipariş" });
    expect(parseText("#12 nolu sipariş").formulaError).toBeUndefined();
  });

  it("hesaplanmamış formül hâlâ 'blank' (bilinmiyor) — hata değil, değişmedi", () => {
    expect(parseNumber({ formula: "SUM(A1:A9)" })).toMatchObject({ status: "blank", value: null });
    // Paylaşılan formülün sonucu olmayan kopyası da aynı: '[object Object]' diye okunmaz.
    expect(parseText({ sharedFormula: "C2" })).toMatchObject({ status: "blank", value: null });
  });

  it("belirteci boş bir {error} nesnesi de hatadır, boş hücre sayılmaz", () => {
    const r = parseNumber({ error: "" });
    expect(r.status).toBe("invalid");
    expect(r.value).toBeNull();
    expect(r.formulaError).toBeTruthy();
  });

  it("unwrapCell hata nesnesini belirtece indirir (af210fd'de metin '[object Object]' saklanıyordu)", () => {
    expect(unwrapCell({ error: "#REF!" })).toBe("#REF!");
    expect(unwrapCell({ formula: "1/0", result: { error: "#DIV/0!" } })).toBe("#DIV/0!");
  });
});

describe("DATE1904-GUARD (F2.1) — Mac Excel 1904 tarih sistemi (+1462 gün ofseti) ve Türkçe I/ı büyük harf", () => {
  it("EXCEL_DATE1904_OFFSET_DAYS = 1462 sabiti ve 44894 seri numarasının 1900 vs 1904 dönüşümü", () => {
    expect(EXCEL_DATE1904_OFFSET_DAYS).toBe(1462);
    expect(excelSerialToISO(44894, false)).toBe("2022-11-29");
    expect(excelSerialToISO(44894, true)).toBe("2026-11-30");
    expect(excelSerialToISO(46356, false)).toBe("2026-11-30");
  });

  it("1900 ve 1904 tarih sistemlerinin alt/üst seri sınırlarını korur", () => {
    // 1900 sistemi: 1..2958465
    expect(excelSerialToISO(0, false)).toBeNull();
    expect(excelSerialToISO(1, false)).toBe("1899-12-31");
    expect(excelSerialToISO(2958465, false)).toBe("9999-12-31");
    expect(excelSerialToISO(2958466, false)).toBeNull();

    // 1904 sistemi: 0..2957003 (0 -> 1904-01-01, 2957003 -> 9999-12-31)
    expect(excelSerialToISO(-1, true)).toBeNull();
    expect(excelSerialToISO(0, true)).toBe("1904-01-01");
    expect(excelSerialToISO(2957003, true)).toBe("9999-12-31");
    expect(excelSerialToISO(2957004, true)).toBeNull();
  });

  it("parseDate ve parseMonth sayısal seri ve önbellekli formül serilerinde date1904 bayrağını uygular; Date nesnesini çift kaydırmaz", () => {
    expect(parseDate(44894, { date1904: false })).toMatchObject({ status: "ok", value: "2022-11-29" });
    expect(parseDate(44894, { date1904: true })).toMatchObject({ status: "ok", value: "2026-11-30" });
    expect(parseDate({ formula: "A1+10", result: 44894 }, { date1904: true })).toMatchObject({
      status: "ok",
      value: "2026-11-30",
    });
    expect(parseDate(new Date(Date.UTC(2026, 10, 30)), { date1904: true })).toMatchObject({
      status: "ok",
      value: "2026-11-30",
    });

    expect(parseMonth(44894, { date1904: false })).toMatchObject({ status: "ok", value: "2022-11" });
    expect(parseMonth(44894, { date1904: true })).toMatchObject({ status: "ok", value: "2026-11" });
  });

  it("Türkçe I/İ büyük harf tuzağı: İngilizce enum ve mantıksal değerler BÜYÜK HARFLE yazıldığında da eşleşir", () => {
    expect(parseEnum("ACTIVE", ["active", "paused", "archived"])).toMatchObject({ status: "ok", value: "active" });
    expect(parseEnum("INFLOW", ["inflow", "outflow"])).toMatchObject({ status: "ok", value: "inflow" });
    expect(parseEnum("IRREGULAR", ["monthly", "irregular"])).toMatchObject({ status: "ok", value: "irregular" });
    expect(parseEnum("PAID", ["planned", "paid"])).toMatchObject({ status: "ok", value: "paid" });
    expect(parseBoolean("AKTİF")).toMatchObject({ status: "ok", value: true });
    expect(parseBoolean("AKTIF")).toMatchObject({ status: "ok", value: true });
    expect(parseBoolean("PASİF")).toMatchObject({ status: "ok", value: false });
    expect(parseBoolean("PASIF")).toMatchObject({ status: "ok", value: false });
  });
});

