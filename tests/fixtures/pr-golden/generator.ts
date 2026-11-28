// F1.2 · CFO QA ve Sentetik Kabul Veri Üreteci (DISPOSABLE_SYNTHETIC).
//
// Bu modül diskte ikili (.xlsx) dosya şişirmeden, her test koşusunda bellekte deterministik
// (byte-kanonik ZIP zaman damgalı) Buffer ve metin/XML/CSV kaynak yükleri üretir:
//   1. Golden V2 Tam Kapsam Çalışma Kitabı (`17_sheets_200_cols` ve `16_sheets_187_cols` modları)
//   2. Boş V2 Çalışma Kitabı (`buildEmptyV2WorkbookBuffer`)
//   3. Bozuk / Geçersiz ZIP Bayt Dizisi (`buildCorruptWorkbookBuffer`)
//   4. Adversarial / Kenar Durum V2 Çalışma Kitabı (`buildAdversarialV2WorkbookBuffer`)
//   5. G01 İçerik Çatışmalı Tekrar Yükleme Kitabı (`buildMutatedReplayV2WorkbookBuffer`)
//   6. Legacy (`legacy/v1`) Koordinat Tabanlı Eşdeğer Çalışma Kitabı (`buildGoldenLegacyWorkbookBuffer`)
//   7. Resmi Banka Ekstresi Seti (`MT940`, `CAMT.053` XML, CSV ve `.xlsx` — `stated_balance` kontrollü)
//   8. SMMM Yasal Mizan Seti (`exactMatch` ve `discrepancyVariant` — TDHP hiyerarşili `.xlsx` / CSV / XML)
//   9. TCMB Resmi Kur Seti (`complete`, `missingUsd`, `missingGbp`)
//
// GİZLİLİK KALKANI (.gitleaks.toml `mas-turkish-iban`):
// Kaynak kod metninde ham 26 haneli Türk IBAN sabiti tutulmaz; geçerli ISO 13616 MOD-97
// sentetik IBAN dizgileri çalışma zamanında `computeSyntheticTurkishIban` ile üretilir.

import { createHash } from "node:crypto";
import type ExcelJS from "exceljs";
import {
  DATA_SHEETS,
  EXAMPLES_SHEET,
  META_SHEET,
  README_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
  type SheetSpec,
} from "@/lib/importers/v2/contract";
import {
  canonicalizeZipTimestamps,
  TEMPLATE_ZIP_TIMESTAMP,
} from "@/lib/importers/v2/zip-canonical";

export const GOLDEN_CUTOFF_TIMESTAMP_ISO = "2026-11-28T09:00:00+03:00";
export const GOLDEN_CUTOFF_DATE_ISTANBUL = "2026-11-28";
export const GOLDEN_FIXED_WORKBOOK_UTC = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

export type GoldenV2Mode = "17_sheets_200_cols" | "16_sheets_187_cols";

export interface GeneratedWorkbookArtifact {
  readonly buffer: Buffer;
  readonly workbook: ExcelJS.Workbook;
  readonly sha256: string;
  readonly zipEntries: number;
  readonly sheetCount: number;
  readonly columnCount: number;
  readonly mode?: GoldenV2Mode;
}

export type CorruptWorkbookVariant = "invalid_magic" | "truncated_zip" | "zero_bytes";

export interface GoldenBankStatementSet {
  readonly accountExternalId: string;
  readonly accountIban: string;
  readonly maskedAccountIban: string;
  readonly currency: "TRY";
  readonly openingBalance: number;
  readonly statedClosingBalance: number;
  readonly mt940Text: string;
  readonly mt940Buffer: Buffer;
  readonly camt053Xml: string;
  readonly camt053Buffer: Buffer;
  readonly csvText: string;
  readonly csvBuffer: Buffer;
  readonly xlsxBuffer: Buffer;
  readonly xlsxSha256: string;
}

export interface GoldenMizanRowInput {
  readonly accountCode: string;
  readonly accountName: string;
  readonly debitTotalTry: number;
  readonly creditTotalTry: number;
  readonly debitBalanceTry: number;
  readonly creditBalanceTry: number;
}

export interface GoldenSmmmMizanArtifact {
  readonly variant: "exact_match" | "known_discrepancy";
  readonly asOfDate: string;
  readonly periodLabel: string;
  readonly rows: readonly GoldenMizanRowInput[];
  readonly xlsxBuffer: Buffer;
  readonly xlsxSha256: string;
  readonly csvText: string;
  readonly csvBuffer: Buffer;
  readonly xmlText: string;
  readonly xmlBuffer: Buffer;
}

export interface TcmbRateSnapshotRow {
  readonly rateDate: string;
  readonly currency: "USD" | "EUR" | "GBP";
  readonly rateTry: string;
  readonly source: "TCMB_EVDS_SYNTHETIC";
}

export interface GoldenTcmbRateSet {
  readonly asOfDate: string;
  readonly complete: readonly TcmbRateSnapshotRow[];
  readonly missingUsd: readonly TcmbRateSnapshotRow[];
  readonly missingGbp: readonly TcmbRateSnapshotRow[];
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Çalışma zamanında ISO 13616 / MOD-97 uyumlu 26 karakterlik sentetik Türk IBAN'ı üretir.
 * Kaynak dosyada literal 26 haneli IBAN metni bulundurmadan gerçek MOD-97 doğrulamasından geçer.
 */
export function computeSyntheticTurkishIban(bankCode5: string, accountDigits16: string): string {
  if (!/^\d{5}$/.test(bankCode5)) {
    throw new Error(`Banka kodu 5 haneli rakam olmalıdır: ${bankCode5}`);
  }
  if (!/^\d{16}$/.test(accountDigits16)) {
    throw new Error(`Hesap numarası 16 haneli rakam olmalıdır: ${accountDigits16}`);
  }
  const bban = `${bankCode5}0${accountDigits16}`;
  // 'T' = 29, 'R' = 27, '00' = 00
  const rearrangedNumeric = `${bban}292700`;
  const mod = BigInt(rearrangedNumeric) % BigInt(97);
  const checkDigits = String(BigInt(98) - mod).padStart(2, "0");
  return ["TR", checkDigits, bban].join("");
}

export function maskTurkishIban(iban: string): string {
  const clean = iban.replace(/\s+/g, "");
  if (clean.length < 10) return "TR**REDACTED";
  return `${clean.slice(0, 2)}**...${clean.slice(-4)}`;
}

export const SYNTHETIC_IBANS = Object.freeze({
  get vakifTryMain(): string {
    return computeSyntheticTurkishIban("00015", "0000000000000101");
  },
  get denizUsdG06(): string {
    return computeSyntheticTurkishIban("00134", "0000000000000202");
  },
  get garantiTryNullOpen(): string {
    return computeSyntheticTurkishIban("00062", "0000000000000303");
  },
  get counterpartyAlfa(): string {
    return computeSyntheticTurkishIban("00064", "0000000000000404");
  },
  get counterpartyBeta(): string {
    return computeSyntheticTurkishIban("00046", "0000000000000505");
  },
  get counterpartyCelik(): string {
    return computeSyntheticTurkishIban("00010", "0000000000000606");
  },
});

type RawSheetRow = Record<string, unknown>;

/**
 * 17 V2 veri sayfasının tamamını dolduran kanonik sentetik kabul satırları.
 * Ek B'deki G01..G10 vakalarının tam sayılarını ve F0.4 kararlarını (DEC-F04-01..11) taşır.
 */
export function buildGoldenV2RowMap(): Record<string, RawSheetRow[]> {
  return {
    "01_ODEMELER": [
      {
        external_id: "PR-ODM-G03-30K",
        aciklama: "TEDARİKÇİ ÇELİK Hammadde Ödemesi (G03)",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        kategori: "Hammadde",
        vade_gunu: null,
        ilk_vade_tarihi: "2026-11-30",
        tutar: 30000,
        para_birimi: "TRY",
        tekrar_tipi: "one_off",
        durum: "active",
        baslangic_tarihi: null,
        bitis_tarihi: null,
        notlar: "G03 anapara 30.000 TRY; 12.000 TRY kısmi ödeme sonrası 18.000 TRY kalan.",
      },
      {
        external_id: "PR-ODM-G02-NULL",
        aciklama: "MAS ELEKTRİK Değişken Fatura (G02 Boş)",
        karsi_taraf: "ENERJİSA A.Ş.",
        kategori: "Enerji",
        vade_gunu: 10,
        ilk_vade_tarihi: null,
        tutar: null,
        para_birimi: "TRY",
        tekrar_tipi: "monthly",
        durum: "active",
        baslangic_tarihi: "2026-01-01",
        bitis_tarihi: null,
        notlar: "G02 BLANK != ZERO: tutar henüz bilinmiyor (NULL).",
      },
      {
        external_id: "PR-ODM-G02-ZERO",
        aciklama: "GARANTİ KAPSAMI Bedelsiz Bakım (G02 Sıfır)",
        karsi_taraf: "SERVİS TEKNİK LTD.",
        kategori: "Bakım",
        vade_gunu: 10,
        ilk_vade_tarihi: null,
        tutar: 0,
        para_birimi: "TRY",
        tekrar_tipi: "monthly",
        durum: "active",
        baslangic_tarihi: "2026-01-01",
        bitis_tarihi: null,
        notlar: "G02 gerçek sıfır (0,00 TRY).",
      },
      {
        external_id: "PR-ODM-EOM-31",
        aciklama: "FABRİKA KİRA Ay Sonu Vade (28 Şubat / 31 Mart)",
        karsi_taraf: "ORGANİZE GAYRİMENKUL A.Ş.",
        kategori: "Kira",
        vade_gunu: 31,
        ilk_vade_tarihi: null,
        tutar: 50000,
        para_birimi: "TRY",
        tekrar_tipi: "monthly",
        durum: "active",
        baslangic_tarihi: "2026-01-01",
        bitis_tarihi: null,
        notlar: "Ay sonu taşma testi: Şubat 2026 -> 2026-02-28, Mart 2026 -> 2026-03-31.",
      },
      {
        external_id: "PR-ODM-HOL-29OCT",
        aciklama: "SGK / VERGİ Resmi Tatil Ödemesi (VUK Md. 18)",
        karsi_taraf: "VERGİ DAİRESİ",
        kategori: "Vergi",
        vade_gunu: null,
        ilk_vade_tarihi: "2026-10-29",
        tutar: 15000,
        para_birimi: "TRY",
        tekrar_tipi: "one_off",
        durum: "active",
        baslangic_tarihi: null,
        bitis_tarihi: null,
        notlar: "29 Ekim Cumhuriyet Bayramı -> 2026-10-30 iş gününe VUK Md. 18 kayması.",
      },
    ],
    "02_CEKLER": [
      {
        external_id: "PR-CEK-TRY-OUT",
        seri_no: "TR-CEK-2026-01",
        vade_tarihi: "2026-12-05",
        kime: "AKR ÇELİK SANAYİ",
        kimden: null,
        banka: "Vakıfbank",
        signed_tutar: -45000,
        para_birimi: "TRY",
        durum: "planned",
        notlar: "Verilen TL çek (-45.000 TRY).",
      },
      {
        external_id: "PR-CEK-TRY-IN",
        seri_no: "TR-CEK-2026-02",
        vade_tarihi: "2026-12-10",
        kime: null,
        kimden: "MÜŞTERİ ALFA OTOMOTİV A.Ş.",
        banka: "Garanti BBVA",
        signed_tutar: 60000,
        para_birimi: "TRY",
        durum: "planned",
        notlar: "Alınan müşteri TL çeki (+60.000 TRY).",
      },
      {
        external_id: "PR-CEK-USD-OUT",
        seri_no: "USD-CEK-2026-01",
        vade_tarihi: "2026-12-18",
        kime: "GLOBAL TOOLING GMBH",
        kimden: null,
        banka: "Denizbank",
        signed_tutar: -1000,
        para_birimi: "USD",
        durum: "planned",
        notlar: "DEC-F04-01 USD çek (-1.000 USD @ 30 = -30.000 TRY konsolide).",
      },
      {
        external_id: "PR-CEK-EUR-IN",
        seri_no: "EUR-CEK-2026-01",
        vade_tarihi: "2026-12-22",
        kime: null,
        kimden: "EURO CNC EXPORT AG",
        banka: "Garanti BBVA",
        signed_tutar: 2000,
        para_birimi: "EUR",
        durum: "planned",
        notlar: "DEC-F04-01 EUR çek (+2.000 EUR @ 33 = +66.000 TRY konsolide).",
      },
      {
        external_id: null,
        seri_no: null,
        vade_tarihi: "2026-12-15",
        kime: "ÇAĞDAŞ METAL",
        kimden: null,
        banka: "Denizbank",
        signed_tutar: -25000,
        para_birimi: "TRY",
        durum: "planned",
        notlar: "Mükerrer çek adayı #1 (seri_no ve external_id yok -> needs_review).",
      },
      {
        external_id: null,
        seri_no: null,
        vade_tarihi: "2026-12-15",
        kime: "ÇAĞDAŞ METAL",
        kimden: null,
        banka: "Denizbank",
        signed_tutar: -25000,
        para_birimi: "TRY",
        durum: "planned",
        notlar: "Mükerrer çek adayı #2 (otomatik silinmez/birleştirilmez -> needs_review).",
      },
    ],
    "03_KREDILER": [
      {
        external_id: "PR-KRD-TRY-01",
        kredi_adi: "Vakıfbank Makine Yatırım Kredisi TL",
        banka: "Vakıfbank",
        anapara: 360000,
        para_birimi: "TRY",
        vade_ay: 12,
        baz_faiz_orani: 3.0,
        uygulanan_faiz_orani: 3.6,
        bsmv_orani: 10,
        kkdf_orani: 10,
        ilk_odeme_tarihi: "2026-11-15",
        taksit_tutari: 36000,
        toplam_odeme: 432000,
        finansman_maliyeti: 72000,
        aylik_maliyet_orani: 3.6,
        yillik_maliyet_orani: 43.2,
        durum: "active",
        notlar: "TL yatırım kredisi.",
      },
      {
        external_id: "PR-KRD-EUR-01",
        kredi_adi: "Denizbank İhracat Exim Kredisi EUR",
        banka: "Denizbank",
        anapara: 10000,
        para_birimi: "EUR",
        vade_ay: 6,
        baz_faiz_orani: 0.5,
        uygulanan_faiz_orani: 0.55,
        bsmv_orani: 5,
        kkdf_orani: 0,
        ilk_odeme_tarihi: "2026-12-15",
        taksit_tutari: 1700,
        toplam_odeme: 10200,
        finansman_maliyeti: 200,
        aylik_maliyet_orani: 0.55,
        yillik_maliyet_orani: 6.6,
        durum: "active",
        notlar: "DEC-F04-01 EUR kredi (asla 1:1 TRY toplanmaz).",
      },
    ],
    "04_KREDI_TAKSITLERI": [
      {
        loan_external_id: "PR-KRD-TRY-01",
        taksit_no: 1,
        vade_tarihi: "2026-11-15",
        anapara_bileseni: 30000,
        faiz_bileseni: 5000,
        vergi_bileseni: 1000,
        toplam_tutar: 36000,
        durum: "paid",
        odeme_tarihi: "2026-11-16",
        notlar: "15 Kasım Pazar -> 16 Kasım Pazartesi ödendi.",
      },
      {
        loan_external_id: "PR-KRD-TRY-01",
        taksit_no: 2,
        vade_tarihi: "2026-12-15",
        anapara_bileseni: 30000,
        faiz_bileseni: 5000,
        vergi_bileseni: 1000,
        toplam_tutar: 36000,
        durum: "planned",
        odeme_tarihi: null,
        notlar: "Planlanan 2. TL taksit.",
      },
      {
        loan_external_id: "PR-KRD-EUR-01",
        taksit_no: 1,
        vade_tarihi: "2026-12-15",
        anapara_bileseni: 1650,
        faiz_bileseni: 47.62,
        vergi_bileseni: 2.38,
        toplam_tutar: 1700,
        durum: "planned",
        odeme_tarihi: null,
        notlar: "Planlanan 1. EUR taksit (1.700 EUR @ 33 = 56.100 TRY).",
      },
    ],
    "05_NAKIT_AKISI": [
      {
        external_id: "PR-NA-G04-IN",
        donem: "2026-11",
        tarih: "2026-11-24",
        satir_tipi: "customer_income",
        karsi_taraf: "MÜŞTERİ ALFA OTOMOTİV A.Ş.",
        kategori: "Tahsilat",
        aciklama: "G04 Doğrulanmış Müşteri Tahsilatı",
        yon: "inflow",
        tutar: 30000,
        para_birimi: "TRY",
        gerceklesen_planlanan: "gerceklesen",
        notlar: "G04: +30.000 TRY giriş.",
      },
      {
        external_id: "PR-NA-G04-OUT",
        donem: "2026-11",
        tarih: "2026-11-26",
        satir_tipi: "vendor_payment",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        kategori: "Hammadde",
        aciklama: "G04 Kısmi Tedarikçi Ödemesi",
        yon: "outflow",
        tutar: 12000,
        para_birimi: "TRY",
        gerceklesen_planlanan: "gerceklesen",
        notlar: "G04: -12.000 TRY çıkış (100.000 + 30.000 - 12.000 = 118.000 TRY).",
      },
      {
        external_id: "PR-NA-G02-ZERO",
        donem: "2026-11",
        tarih: "2026-11-27",
        satir_tipi: "adjustment",
        karsi_taraf: null,
        kategori: "Mutabakat",
        aciklama: "G02 Sıfır Etkili Mutabakat Düzeltmesi",
        yon: "balance",
        tutar: 0,
        para_birimi: "TRY",
        gerceklesen_planlanan: "gerceklesen",
        notlar: "Gerçek 0,00 TRY satırı.",
      },
      {
        external_id: "PR-NA-G02-NULL",
        donem: "2026-12",
        tarih: "2026-12-10",
        satir_tipi: "operational_cost",
        karsi_taraf: "ENERJİSA A.Ş.",
        kategori: "Enerji",
        aciklama: "G02 Tutarı Henüz Bilinmeyen Aralık Elektrik Gideri",
        yon: "outflow",
        tutar: null,
        para_birimi: "TRY",
        gerceklesen_planlanan: "planlanan",
        notlar: "Boş hücre -> amount_status = missing.",
      },
    ],
    "06_BANKA_HESAPLARI": [
      {
        external_id: "PR-BNK-TRY-MAIN",
        banka: "Vakıfbank",
        hesap_adi: "Ana Vadesiz TL Hesabı",
        iban: SYNTHETIC_IBANS.vakifTryMain,
        hesap_no: "101-TL",
        para_birimi: "TRY",
        hesap_tipi: "bank_account",
        acilis_bakiyesi: 100000,
        guncel_bakiye: 137000,
        bakiye_tarihi: "2026-11-28",
        kredi_limiti: 250000,
        aktif: "EVET",
        notlar: "G04 açılış 100.000 TRY; 4 hareket sonrası 137.000 TRY.",
      },
      {
        external_id: "PR-BNK-TRY-G06",
        banka: "Merkez Kasa",
        hesap_adi: "Merkez Kasa TRY (G06)",
        iban: null,
        hesap_no: "KASA-01",
        para_birimi: "TRY",
        hesap_tipi: "cash",
        acilis_bakiyesi: 200,
        guncel_bakiye: 200,
        bakiye_tarihi: "2026-11-28",
        kredi_limiti: 0,
        aktif: "EVET",
        notlar: "G06 200 TRY bacağı.",
      },
      {
        external_id: "PR-BNK-USD-G06",
        banka: "Denizbank",
        hesap_adi: "İhracat Vadesiz USD (G06)",
        iban: SYNTHETIC_IBANS.denizUsdG06,
        hesap_no: "202-USD",
        para_birimi: "USD",
        hesap_tipi: "bank_account",
        acilis_bakiyesi: 100,
        guncel_bakiye: 100,
        bakiye_tarihi: "2026-11-28",
        kredi_limiti: 0,
        aktif: "EVET",
        notlar: "G06 100 USD bacağı (@ 30 TRY = 3.000 TRY; + 200 TRY = 3.200 TRY).",
      },
      {
        external_id: "PR-BNK-TRY-NULL-OPEN",
        banka: "Garanti BBVA",
        hesap_adi: "İkincil Tahsilat TL (FIN-03 Açılış Eksik)",
        iban: SYNTHETIC_IBANS.garantiTryNullOpen,
        hesap_no: "303-TL",
        para_birimi: "TRY",
        hesap_tipi: "bank_account",
        acilis_bakiyesi: null,
        guncel_bakiye: null,
        bakiye_tarihi: null,
        kredi_limiti: 0,
        aktif: "EVET",
        notlar: "FIN-03 kilidi: açılış bakiyesi NULL -> serbest kasa bilinmiyor ('—').",
      },
    ],
    "07_BANKA_HAREKETLERI": [
      {
        external_id: "PR-HRK-G04-IN",
        account_external_id: "PR-BNK-TRY-MAIN",
        islem_tarihi: "2026-11-24",
        valor_tarihi: "2026-11-24",
        aciklama: "G04 Müşteri Tahsilatı EFT",
        karsi_taraf: "MÜŞTERİ ALFA OTOMOTİV A.Ş.",
        yon: "inflow",
        tutar: 30000,
        para_birimi: "TRY",
        kategori: "Tahsilat",
        referans_no: "BNK-REF-G04-01",
        notlar: "Bakiye: 130.000,00 TRY.",
      },
      {
        external_id: "PR-HRK-G03-G04-OUT",
        account_external_id: "PR-BNK-TRY-MAIN",
        islem_tarihi: "2026-11-26",
        valor_tarihi: "2026-11-26",
        aciklama: "G03/G04 Tedarikçi Kısmi Ödeme EFT",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        yon: "outflow",
        tutar: 12000,
        para_birimi: "TRY",
        kategori: "Hammadde",
        referans_no: "BNK-REF-G03-01",
        notlar: "G04 haftalık kapanış: 118.000,00 TRY.",
      },
      {
        external_id: "PR-HRK-G05-ALLOC",
        account_external_id: "PR-BNK-TRY-MAIN",
        islem_tarihi: "2026-11-27",
        valor_tarihi: "2026-11-27",
        aciklama: "G05 Çoklu Fatura Tahsilatı FAST (20.000 + 4.000)",
        karsi_taraf: "MÜŞTERİ BETA MAKİNA LTD.",
        yon: "inflow",
        tutar: 24000,
        para_birimi: "TRY",
        kategori: "Tahsilat",
        referans_no: "BNK-REF-G05-01",
        notlar: "G05 tahsis kaynağı: 24.000,00 TRY (bakiye 142.000,00 TRY).",
      },
      {
        external_id: "PR-HRK-G10-JE",
        account_external_id: "PR-BNK-TRY-MAIN",
        islem_tarihi: "2026-11-28",
        valor_tarihi: "2026-11-28",
        aciklama: "G10 Atölye Bakım Hizmet Ödemesi (Çift Taraflı Fiş Kaynağı)",
        karsi_taraf: "SERVİS TEKNİK LTD.",
        yon: "outflow",
        tutar: 5000,
        para_birimi: "TRY",
        kategori: "Bakım",
        referans_no: "BNK-REF-G10-01",
        notlar: "G10 5.000,00 TRY fiş ve storno kaynağı (kapanış 137.000,00 TRY).",
      },
    ],
    "08_FATURALAR": [
      {
        external_id: "PR-FTR-G05-20K",
        fatura_tipi: "sales",
        fatura_no: "GIB2026000000001",
        duzenleme_tarihi: "2026-11-05",
        vade_tarihi: "2026-11-20",
        karsi_taraf: "MÜŞTERİ BETA MAKİNA LTD.",
        net_tutar: 16666.67,
        vergi_tutari: 3333.33,
        toplam_tutar: 20000,
        para_birimi: "TRY",
        durum: "open",
        project_external_id: "PR-PRJ-01",
        notlar: "G05 Fatura #1: 20.000 TRY -> 20.000 tahsis ile kalan 0.",
      },
      {
        external_id: "PR-FTR-G05-10K",
        fatura_tipi: "sales",
        fatura_no: "GIB2026000000002",
        duzenleme_tarihi: "2026-11-10",
        vade_tarihi: "2026-12-10",
        karsi_taraf: "MÜŞTERİ BETA MAKİNA LTD.",
        net_tutar: 8333.33,
        vergi_tutari: 1666.67,
        toplam_tutar: 10000,
        para_birimi: "TRY",
        durum: "open",
        project_external_id: "PR-PRJ-01",
        notlar: "G05 Fatura #2: 10.000 TRY -> 4.000 kısmi tahsis ile kalan 6.000 TRY.",
      },
      {
        external_id: "PR-FTR-PUR-30K",
        fatura_tipi: "purchase",
        fatura_no: "GIB2026000000091",
        duzenleme_tarihi: "2026-11-12",
        vade_tarihi: "2026-11-30",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        net_tutar: 25000,
        vergi_tutari: 5000,
        toplam_tutar: 30000,
        para_birimi: "TRY",
        durum: "open",
        project_external_id: "PR-PRJ-01",
        notlar: "TDHP 710 (25.000) + 191 (5.000) = 320 (30.000) alış faturası.",
      },
      {
        external_id: "PR-FTR-USD-EXP",
        fatura_tipi: "sales",
        fatura_no: "EXP2026000000001",
        duzenleme_tarihi: "2026-10-15",
        vade_tarihi: "2026-10-25",
        karsi_taraf: "EURO CNC EXPORT AG",
        net_tutar: 1000,
        vergi_tutari: 0,
        toplam_tutar: 1000,
        para_birimi: "USD",
        durum: "open",
        project_external_id: "PR-PRJ-02",
        notlar: "İhracat USD faturası (31-60 gün gecikmiş yaşlandırma dilimi).",
      },
    ],
    "09_SIPARISLER": [
      {
        external_id: "PR-SIP-SALES-01",
        siparis_tipi: "sales",
        siparis_no: "SO-2026-101",
        siparis_tarihi: "2026-11-15",
        beklenen_tarih: "2026-12-20",
        karsi_taraf: "MÜŞTERİ ALFA OTOMOTİV A.Ş.",
        toplam_tutar: 90000,
        para_birimi: "TRY",
        durum: "confirmed",
        project_external_id: "PR-PRJ-01",
        notlar: "Onaylı satış siparişi (faturayla çift sayılmaz).",
      },
      {
        external_id: "PR-SIP-PUR-01",
        siparis_tipi: "purchase",
        siparis_no: "PO-2026-201",
        siparis_tarihi: "2026-11-18",
        beklenen_tarih: "2026-12-08",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        toplam_tutar: 40000,
        para_birimi: "TRY",
        durum: "open",
        project_external_id: "PR-PRJ-01",
        notlar: "Açık hammadde satınalma siparişi.",
      },
    ],
    "10_URUNLER": [
      {
        external_id: "PR-URN-100",
        sku: "MAS-FL-100",
        urun_adi: "Hassas Flanş M100",
        kategori: "Otomotiv",
        birim: "adet",
        standart_maliyet: 120,
        satis_fiyati: 250,
        para_birimi: "TRY",
        aktif: "EVET",
        notlar: "Standart seri ürün #1.",
      },
      {
        external_id: "PR-URN-200",
        sku: "MAS-ML-200",
        urun_adi: "Tahrik Mili M200",
        kategori: "Savunma",
        birim: "adet",
        standart_maliyet: 300,
        satis_fiyati: 600,
        para_birimi: "TRY",
        aktif: "EVET",
        notlar: "Standart seri ürün #2.",
      },
      {
        external_id: "PR-URN-300-NULL",
        sku: "MAS-KP-300",
        urun_adi: "Prototip Kapak M300 (Maliyet Bilinmiyor)",
        kategori: "Prototip",
        birim: "adet",
        standart_maliyet: null,
        satis_fiyati: 150,
        para_birimi: "TRY",
        aktif: "EVET",
        notlar: "Standart maliyeti NULL (0 sayılmaz).",
      },
    ],
    "11_PROJELER": [
      {
        external_id: "PR-PRJ-01",
        proje_adi: "Alfa Seri İmalat 2026",
        musteri: "MÜŞTERİ BETA MAKİNA LTD.",
        baslangic_tarihi: "2026-09-01",
        bitis_tarihi: "2027-03-31",
        durum: "active",
        sozlesme_degeri: 500000,
        butce_maliyeti: 350000,
        para_birimi: "TRY",
        notlar: "TL ana imalat projesi.",
      },
      {
        external_id: "PR-PRJ-02",
        proje_adi: "Euro CNC İhracat Paketi",
        musteri: "EURO CNC EXPORT AG",
        baslangic_tarihi: "2026-10-01",
        bitis_tarihi: "2027-06-30",
        durum: "active",
        sozlesme_degeri: 25000,
        butce_maliyeti: 18000,
        para_birimi: "USD",
        notlar: "USD ihracat projesi.",
      },
    ],
    "12_BUTCE": [
      {
        external_id: "PR-BTC-NOV-INC",
        donem: "2026-11",
        kategori: "Satış Geliri",
        karsi_taraf: "MÜŞTERİ ALFA OTOMOTİV A.Ş.",
        yon: "income",
        tutar: 60000,
        para_birimi: "TRY",
        senaryo: "base_case",
        notlar: "Kasım 2026 baz gelir bütçesi (gerçekleşen nakit tahsilat 54.000 TRY).",
      },
      {
        external_id: "PR-BTC-NOV-EXP",
        donem: "2026-11",
        kategori: "Hammadde",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        yon: "expense",
        tutar: 20000,
        para_birimi: "TRY",
        senaryo: "base_case",
        notlar: "Kasım 2026 baz gider bütçesi (gerçekleşen nakit çıkış 17.000 TRY).",
      },
      {
        external_id: "PR-BTC-DEC-INC",
        donem: "2026-12",
        kategori: "Satış Geliri",
        karsi_taraf: null,
        yon: "income",
        tutar: 80000,
        para_birimi: "TRY",
        senaryo: "base_case",
        notlar: "Aralık 2026 baz gelir bütçesi.",
      },
    ],
    "13_FX_POZISYONU": [
      {
        external_id: "PR-FX-G06-USD",
        tarih: "2026-11-28",
        para_birimi: "USD",
        pozisyon_tipi: "bank_balance",
        doviz_tutari: 100,
        try_kuru: 30,
        try_karsiligi: 3000,
        karsi_taraf: "Denizbank",
        referans: "G06-USD-100",
        notlar: "G06: 100 USD @ 30 TRY = 3.000 TRY.",
      },
      {
        external_id: "PR-FX-EUR-PAY",
        tarih: "2026-11-28",
        para_birimi: "EUR",
        pozisyon_tipi: "payable",
        doviz_tutari: 500,
        try_kuru: 33,
        try_karsiligi: 16500,
        karsi_taraf: "GLOBAL TOOLING GMBH",
        referans: "FX-EUR-500",
        notlar: "500 EUR borç @ 33 TRY = 16.500 TRY.",
      },
      {
        external_id: "PR-FX-GBP-NORATE",
        tarih: "2026-11-28",
        para_birimi: "GBP",
        pozisyon_tipi: "receivable",
        doviz_tutari: 250,
        try_kuru: null,
        try_karsiligi: null,
        karsi_taraf: "UK PRECISION LTD",
        referans: "FX-GBP-MISSING-RATE",
        notlar: "Kursuz döviz vakası: try_kuru NULL -> TL karşılığı uydurulmaz.",
      },
    ],
    "14_KAPASITE": [
      {
        external_id: "PR-KAP-G08-A",
        parca_kodu: "MAS-FL-100",
        parca_adi: "Hassas Flanş M100 (G08)",
        adet: 30,
        torna_dk: 6,
        freze_dk: 4,
        diger_operasyon_dk: 0,
        satis_fiyati: 250,
        para_birimi: "TRY",
        verim_orani: 100,
        calisma_gunu: 1,
        vardiya_sayisi: 1,
        notlar: "G08 Parça A: 30 adet × (6 + 4 + 0) dk = 300 dk gereken.",
      },
      {
        external_id: "PR-KAP-G08-B",
        parca_kodu: "MAS-ML-200",
        parca_adi: "Tahrik Mili M200 (G08)",
        adet: 10,
        torna_dk: 9,
        freze_dk: 6,
        diger_operasyon_dk: 0,
        satis_fiyati: 600,
        para_birimi: "TRY",
        verim_orani: 100,
        calisma_gunu: 1,
        vardiya_sayisi: 1,
        notlar: "G08 Parça B: 10 adet × (9 + 6 + 0) dk = 150 dk gereken (toplam 450/600 = %75).",
      },
      {
        external_id: "PR-KAP-UNMEASURED",
        parca_kodu: "MAS-KP-300",
        parca_adi: "Prototip Kapak M300 (Ölçülmemiş Süre)",
        adet: 50,
        torna_dk: null,
        freze_dk: null,
        diger_operasyon_dk: null,
        satis_fiyati: 150,
        para_birimi: "TRY",
        verim_orani: null,
        calisma_gunu: null,
        vardiya_sayisi: null,
        notlar: "Operasyon süreleri NULL -> missing_operation_time (needs_review).",
      },
    ],
    "15_MALIYET": [
      {
        external_id: "PR-MLY-G08-N1",
        senaryo: "normal",
        maliyet_kategorisi: "Atölye İşçilik ve Enerji",
        aciklama: "G08 Normal Vardiya Direkt Dönüşüm Gideri",
        aylik_tutar: 6000,
        para_birimi: "TRY",
        personel_sayisi: 4,
        aylik_calisma_saati: 10,
        verim_orani: 100,
        notlar: "G08 normal gider #1: 6.000 TRY (10 saat × 60 dk = 600 dk etkin kapasite).",
      },
      {
        external_id: "PR-MLY-G08-N2",
        senaryo: "normal",
        maliyet_kategorisi: "Sabit Genel Üretim",
        aciklama: "G08 Normal Vardiya Genel Üretim Gideri",
        aylik_tutar: 3000,
        para_birimi: "TRY",
        personel_sayisi: 4,
        aylik_calisma_saati: 10,
        verim_orani: 100,
        notlar: "G08 normal gider #2: 3.000 TRY (toplam 9.000 TRY / 600 dk = 15 TRY/dk).",
      },
      {
        external_id: "PR-MLY-OT-01",
        senaryo: "overtime",
        maliyet_kategorisi: "Mesaili Toplam Üretim Gideri",
        aciklama: "Mesaili Senaryo Karşılaştırma Kalemi",
        aylik_tutar: 11200,
        para_birimi: "TRY",
        personel_sayisi: 4,
        aylik_calisma_saati: 14,
        verim_orani: 100,
        notlar: "11.200 TRY / 840 dk = 13,3333 TRY/dk (< 15 TRY/dk -> mesaili_iyilestiriyor).",
      },
    ],
    "16_MAKINE_ROI": [
      {
        external_id: "PR-MKN-G09-FULL",
        makine_adi: "AWEA CNC İşleme Merkezi (G09)",
        makine_kodu: "CNC-01",
        alis_tarihi: "2026-01-15",
        alis_bedeli: 120000,
        para_birimi: "TRY",
        aylik_gelir: 5000,
        aylik_operasyon_maliyeti: 3000,
        yillik_bakim_maliyeti: 0,
        kullanim_orani: 75,
        faydali_omur_ay: 120,
        aktif: "EVET",
        notlar: "G09: 120.000 yatırım, yıllık net 12×(5.000-3.000)=24.000 -> %20 ROI, 5 yıl geri ödeme.",
      },
      {
        external_id: "PR-MKN-G09-MISSING",
        makine_adi: "DOOSAN Torna Merkezi (G09 Eksik Ay Verisi)",
        makine_kodu: "TRN-02",
        alis_tarihi: "2026-10-01",
        alis_bedeli: 90000,
        para_birimi: "TRY",
        aylik_gelir: null,
        aylik_operasyon_maliyeti: 2500,
        yillik_bakim_maliyeti: 3000,
        kullanim_orani: null,
        faydali_omur_ay: 120,
        aktif: "EVET",
        notlar: "DEC-F04-05 BLANK != ZERO: aylik_gelir NULL -> yalın ROI uydurulmaz.",
      },
    ],
    "17_KREDI_LIMITLERI": [
      {
        external_id: "PR-KLM-TRY-01",
        limit_adi: "Vakıfbank Rotatif BCH TL",
        banka: "Vakıfbank",
        limit_tipi: "revolving",
        toplam_limit: 500000,
        kullanilan_tutar: 150000,
        para_birimi: "TRY",
        faiz_orani: 45.0,
        komisyon_orani: 1.0,
        baslangic_tarihi: "2026-01-01",
        bitis_tarihi: "2026-12-31",
        durum: "active",
        notlar: "Kullanılabilir TL limit boşluğu: 350.000 TRY.",
      },
      {
        external_id: "PR-KLM-EUR-01",
        limit_adi: "Garanti İhracat Spot EUR",
        banka: "Garanti BBVA",
        limit_tipi: "spot",
        toplam_limit: 50000,
        kullanilan_tutar: 10000,
        para_birimi: "EUR",
        faiz_orani: 6.0,
        komisyon_orani: 0.5,
        baslangic_tarihi: "2026-01-01",
        bitis_tarihi: "2026-12-31",
        durum: "active",
        notlar: "Kullanılabilir EUR limit boşluğu: 40.000 EUR (@ 33 = 1.320.000 TRY).",
      },
    ],
  };
}

function selectSheetsForMode(mode: GoldenV2Mode): readonly SheetSpec[] {
  return mode === "16_sheets_187_cols" ? DATA_SHEETS.slice(0, 16) : DATA_SHEETS;
}

function addV2MetaAndSupportSheets(wb: ExcelJS.Workbook, specs: readonly SheetSpec[]): void {
  const readme = wb.getWorksheet(README_SHEET) ?? wb.addWorksheet(README_SHEET);
  if (readme.rowCount === 0) {
    readme.addRow(["MAS NAKİT RADAR", "F1.2 Golden Kabul Şablonu"]);
    readme.addRow(["Şablon sürümü", TEMPLATE_VERSION]);
    readme.addRow(["Kesim zamanı", GOLDEN_CUTOFF_TIMESTAMP_ISO]);
  }

  const examples = wb.getWorksheet(EXAMPLES_SHEET) ?? wb.addWorksheet(EXAMPLES_SHEET);
  if (examples.rowCount === 0) {
    examples.addRow(["Sayfa", "Kolon", "Örnek"]);
    examples.addRow(["01_ODEMELER", "tutar", "30000 (0 gerçek sıfırdır, boş NULL kabul edilir)"]);
  }

  const meta = wb.addWorksheet(META_SHEET);
  meta.state = "veryHidden";
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  meta.addRow(["template_id", TEMPLATE_ID]);
  meta.addRow(["sheet_count", specs.length]);
}

async function finalizeWorkbookBuffer(
  wb: ExcelJS.Workbook,
  sheetCount: number,
  columnCount: number,
  mode?: GoldenV2Mode,
): Promise<GeneratedWorkbookArtifact> {
  wb.creator = "MAS Nakit Radar F1.2 Fixture Generator";
  wb.lastModifiedBy = "MAS Nakit Radar F1.2 Fixture Generator";
  wb.created = GOLDEN_FIXED_WORKBOOK_UTC;
  wb.modified = GOLDEN_FIXED_WORKBOOK_UTC;

  const rawBuffer = Buffer.from(await wb.xlsx.writeBuffer());
  const { buffer, entries } = canonicalizeZipTimestamps(rawBuffer, TEMPLATE_ZIP_TIMESTAMP);
  return {
    buffer,
    workbook: wb,
    sha256: sha256Hex(buffer),
    zipEntries: entries,
    sheetCount,
    columnCount,
    ...(mode ? { mode } : {}),
  };
}

/**
 * 1) Golden V2 Tam Kapsam Çalışma Kitabı (`17_sheets_200_cols` veya `16_sheets_187_cols`).
 */
export async function buildGoldenV2WorkbookBuffer(
  options: { mode?: GoldenV2Mode; rowOverrides?: Record<string, RawSheetRow[]> } = {},
): Promise<GeneratedWorkbookArtifact> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const mode = options.mode ?? "17_sheets_200_cols";
  const specs = selectSheetsForMode(mode);
  const rowMap = { ...buildGoldenV2RowMap(), ...(options.rowOverrides ?? {}) };

  const wb = new ExcelJSRuntime.Workbook();
  const readme = wb.addWorksheet(README_SHEET);
  readme.addRow(["MAS NAKİT RADAR", "F1.2 Golden Kabul Şablonu"]);
  readme.addRow(["Şablon sürümü", TEMPLATE_VERSION]);
  readme.addRow(["Kesim zamanı", GOLDEN_CUTOFF_TIMESTAMP_ISO]);

  let columnCount = 0;
  for (const spec of specs) {
    columnCount += spec.columns.length;
    const ws = wb.addWorksheet(spec.name);
    ws.addRow(spec.columns.map((c) => c.header));
    for (const row of rowMap[spec.name] ?? []) {
      ws.addRow(
        spec.columns.map((c) =>
          Object.prototype.hasOwnProperty.call(row, c.key)
            ? (row[c.key] as ExcelJS.CellValue)
            : null,
        ),
      );
    }
  }

  addV2MetaAndSupportSheets(wb, specs);
  return finalizeWorkbookBuffer(wb, specs.length, columnCount, mode);
}

/**
 * 2) Boş V2 Çalışma Kitabı (başlıklar ve `_MAS_META` tam, 0 veri satırı).
 */
export async function buildEmptyV2WorkbookBuffer(
  options: { mode?: GoldenV2Mode } = {},
): Promise<GeneratedWorkbookArtifact> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const mode = options.mode ?? "17_sheets_200_cols";
  const specs = selectSheetsForMode(mode);

  const wb = new ExcelJSRuntime.Workbook();
  wb.addWorksheet(README_SHEET).addRow(["MAS NAKİT RADAR", "Boş V2 Şablonu"]);

  let columnCount = 0;
  for (const spec of specs) {
    columnCount += spec.columns.length;
    const ws = wb.addWorksheet(spec.name);
    ws.addRow(spec.columns.map((c) => c.header));
  }

  addV2MetaAndSupportSheets(wb, specs);
  return finalizeWorkbookBuffer(wb, specs.length, columnCount, mode);
}

/**
 * 3) Bozuk / Geçersiz ZIP Bayt Dizisi Üreteci (negatif güvenlik/parse kontrolü).
 */
export function buildCorruptWorkbookBuffer(
  variant: CorruptWorkbookVariant = "invalid_magic",
): Buffer {
  if (variant === "zero_bytes") {
    return Buffer.alloc(0);
  }
  if (variant === "truncated_zip") {
    // PK\x03\x04 local header başlangıcı var ancak EOCD ve sıkıştırılmış gövde kesik.
    return Buffer.from([
      0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00,
      0x00, 0x00, 0x21, 0x5c, 0xaa, 0xbb, 0xcc, 0xdd,
    ]);
  }
  return Buffer.from("CORRUPT-NOT-A-ZIP-MAS-F1-2-FIXTURE-PAYLOAD", "utf8");
}

/**
 * 4) Adversarial V2 Çalışma Kitabı:
 *    `formula_error` (`#REF!`, `#DIV/0!`), `merged_cell`, `unknown_header`, `unknown_sheet`,
 *    `duplicate_external_id`, `missing_reference`, `blocked_by_parent` (`04->03` ve `07->06`),
 *    `amount_mismatch`, `invalid_date`, `invalid_enum` ve `personal_data_mixed`.
 */
export async function buildAdversarialV2WorkbookBuffer(): Promise<GeneratedWorkbookArtifact> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const wb = new ExcelJSRuntime.Workbook();
  wb.addWorksheet(README_SHEET).addRow(["MAS NAKİT RADAR", "F1.2 Adversarial V2 Test Kitabı"]);

  let columnCount = 0;
  for (const spec of DATA_SHEETS) {
    columnCount += spec.columns.length;
    const ws = wb.addWorksheet(spec.name);
    const headers = spec.columns.map((c) => c.header);
    if (spec.name === "01_ODEMELER") {
      headers.push("Muhasebe Fişi No");
    }
    ws.addRow(headers);

    const addSpecRow = (rowObj: RawSheetRow, extraTrailingCells: ExcelJS.CellValue[] = []) => {
      const cells = spec.columns.map((c) =>
        Object.prototype.hasOwnProperty.call(rowObj, c.key)
          ? (rowObj[c.key] as ExcelJS.CellValue)
          : null,
      );
      ws.addRow([...cells, ...extraTrailingCells]);
    };

    if (spec.name === "01_ODEMELER") {
      addSpecRow(
        {
          external_id: "ADV-ODM-REF",
          aciklama: "Kırık Formül #REF!",
          vade_gunu: 5,
          tutar: { formula: "Sheet99!A1", result: { error: "#REF!" } } as unknown as ExcelJS.CellValue,
          para_birimi: "TRY",
          tekrar_tipi: "monthly",
        },
        ["FIS-001"],
      );
      addSpecRow(
        {
          external_id: "ADV-ODM-DIV0",
          aciklama: "Sıfıra Bölme #DIV/0!",
          vade_gunu: 12,
          tutar: { formula: "100/0", result: { error: "#DIV/0!" } } as unknown as ExcelJS.CellValue,
          para_birimi: "TRY",
          tekrar_tipi: "monthly",
        },
        ["FIS-002"],
      );
      addSpecRow(
        {
          external_id: "ADV-ODM-DUP",
          aciklama: "İlk Geçerli Kayıt",
          vade_gunu: 15,
          tutar: 5000,
          para_birimi: "TRY",
          tekrar_tipi: "monthly",
        },
        ["FIS-003"],
      );
      addSpecRow(
        {
          external_id: "ADV-ODM-DUP",
          aciklama: "Aynı external_id İkinci Satır",
          vade_gunu: 15,
          tutar: 5000,
          para_birimi: "TRY",
          tekrar_tipi: "monthly",
        },
        ["FIS-004"],
      );
    } else if (spec.name === "02_CEKLER") {
      // G2:G3 birleştirilmiş hücre: G2 master (-45000 -> needs_review), G3 slave (null -> rejected).
      addSpecRow({
        external_id: "ADV-CEK-MERGE-1",
        seri_no: "MRG-01",
        vade_tarihi: "2026-12-10",
        kime: "TEDARİKÇİ X",
        banka: "Vakıfbank",
        signed_tutar: -45000,
        para_birimi: "TRY",
        durum: "planned",
      });
      addSpecRow({
        external_id: "ADV-CEK-MERGE-2",
        seri_no: "MRG-02",
        vade_tarihi: "2026-12-11",
        kime: "TEDARİKÇİ X",
        banka: "Vakıfbank",
        signed_tutar: -45000,
        para_birimi: "TRY",
        durum: "planned",
      });
      ws.mergeCells("G2:G3");
    } else if (spec.name === "03_KREDILER") {
      // vade_ay zorunlu ama boş -> rejected; altındaki 04 taksidini blocked_by_parent yapar!
      addSpecRow({
        external_id: "ADV-KRD-REJECTED-PARENT",
        kredi_adi: "Vadesi Eksik Kredi",
        banka: "Vakıfbank",
        anapara: 200000,
        para_birimi: "TRY",
        vade_ay: null,
        durum: "active",
      });
    } else if (spec.name === "04_KREDI_TAKSITLERI") {
      // Kendi alanları sağlam ama üst kaydı (ADV-KRD-REJECTED-PARENT) reddedildi -> blocked_by_parent
      addSpecRow({
        loan_external_id: "ADV-KRD-REJECTED-PARENT",
        taksit_no: 1,
        vade_tarihi: "2026-12-15",
        toplam_tutar: 20000,
        durum: "planned",
      });
      // Olmayan kredi kodu -> missing_reference (rejected)
      addSpecRow({
        loan_external_id: "ADV-KRD-GHOST",
        taksit_no: 1,
        vade_tarihi: "2026-12-15",
        toplam_tutar: 10000,
        durum: "planned",
      });
    } else if (spec.name === "06_BANKA_HESAPLARI") {
      // Belirsiz tarih '05/06/2026' -> ambiguous_value (medium -> needs_review); altındaki 07 satırını blocked_by_parent yapar!
      addSpecRow({
        external_id: "ADV-BNK-REVIEW-PARENT",
        banka: "Denizbank",
        hesap_adi: "Belirsiz Tarihli Hesap",
        para_birimi: "TRY",
        hesap_tipi: "bank_account",
        acilis_bakiyesi: 50000,
        bakiye_tarihi: "05/06/2026",
        aktif: "EVET",
      });
    } else if (spec.name === "07_BANKA_HAREKETLERI") {
      // Üst hesabı needs_review olduğu için -> blocked_by_parent
      addSpecRow({
        external_id: "ADV-HRK-BLOCKED",
        account_external_id: "ADV-BNK-REVIEW-PARENT",
        islem_tarihi: "2026-11-20",
        yon: "inflow",
        tutar: 15000,
        para_birimi: "TRY",
      });
      // İki haneli yıl '01/02/03' -> invalid_date (rejected)
      addSpecRow({
        external_id: "ADV-HRK-BAD-DATE",
        account_external_id: "ADV-BNK-REVIEW-PARENT",
        islem_tarihi: "01/02/03",
        yon: "outflow",
        tutar: 1000,
        para_birimi: "TRY",
      });
    } else if (spec.name === "08_FATURALAR") {
      // Net (10.000) + Vergi (2.000) != Toplam (15.000) -> amount_mismatch (rejected)
      addSpecRow({
        external_id: "ADV-FTR-MISMATCH",
        fatura_tipi: "sales",
        fatura_no: "ERR-001",
        duzenleme_tarihi: "2026-11-10",
        karsi_taraf: "MÜŞTERİ Z",
        net_tutar: 10000,
        vergi_tutari: 2000,
        toplam_tutar: 15000,
        para_birimi: "TRY",
        durum: "open",
      });
    } else if (spec.name === "12_BUTCE") {
      // Geçersiz enum 'super_optimistic' -> invalid_enum (rejected)
      addSpecRow({
        external_id: "ADV-BTC-BAD-ENUM",
        donem: "2026-11",
        kategori: "Satış",
        yon: "income",
        tutar: 50000,
        para_birimi: "TRY",
        senaryo: "super_optimistic",
      });
    } else if (spec.name === "16_MAKINE_ROI") {
      // Kişisel/aile gideri -> personal_data_mixed (rejected)
      addSpecRow({
        external_id: "ADV-MKN-PERSONAL",
        makine_adi: "Patron şahsi okul taksidi",
        alis_bedeli: 40000,
        para_birimi: "TRY",
        aktif: "EVET",
      });
    } else if (spec.name === "17_KREDI_LIMITLERI") {
      // Kullanılan tutar > toplam limit -> amount_mismatch (rejected)
      addSpecRow({
        external_id: "ADV-KLM-OVERLIMIT",
        limit_adi: "Aşımlı KMH",
        limit_tipi: "overdraft",
        toplam_limit: 100000,
        kullanilan_tutar: 150000,
        para_birimi: "TRY",
        durum: "active",
      });
    }
  }

  // Sözleşme dışı ek sekme -> unknown_sheet (low)
  const extraSheet = wb.addWorksheet("98_TANIMSIZ_NOTLAR");
  extraSheet.addRow(["Not", "Bu sayfa sözleşmede yoktur"]);

  addV2MetaAndSupportSheets(wb, DATA_SHEETS);
  return finalizeWorkbookBuffer(wb, DATA_SHEETS.length, columnCount, "17_sheets_200_cols");
}

/**
 * 5) G01 Çift Aktarım / İçerik Çatışması Çalışma Kitabı (`same external_id, mutated amount`):
 *    - `PR-ODM-G03-30K` tutarı `30.000 TRY` -> `33.500 TRY` (+3.500 TRY fark)
 *    - `PR-FTR-G05-10K` toplam tutarı `10.000 TRY` -> `12.000 TRY` (net 10.000 + vergi 2.000)
 *    Diğer tüm 53 satır Golden V2 ile birebir aynı kalır.
 */
export async function buildMutatedReplayV2WorkbookBuffer(): Promise<GeneratedWorkbookArtifact> {
  const baseRows = buildGoldenV2RowMap();
  const mutatedPayments = baseRows["01_ODEMELER"].map((r) =>
    r.external_id === "PR-ODM-G03-30K"
      ? { ...r, tutar: 33500, notlar: "G01 içerik çatışması: 30.000 TRY -> 33.500 TRY" }
      : r,
  );
  const mutatedInvoices = baseRows["08_FATURALAR"].map((r) =>
    r.external_id === "PR-FTR-G05-10K"
      ? {
          ...r,
          net_tutar: 10000,
          vergi_tutari: 2000,
          toplam_tutar: 12000,
          notlar: "G01 içerik çatışması: 10.000 TRY -> 12.000 TRY",
        }
      : r,
  );
  return buildGoldenV2WorkbookBuffer({
    mode: "17_sheets_200_cols",
    rowOverrides: {
      "01_ODEMELER": mutatedPayments,
      "08_FATURALAR": mutatedInvoices,
    },
  });
}

/**
 * 6) Legacy (`legacy/v1`) Koordinat Tabanlı Eşdeğer Çalışma Kitabı:
 *    `_MAS_META` içermez; `ödeme tablosu`, `Kasım 2026`, `ÇEKLER`, `faiz hesaplama`,
 *    `kapasite`, `maliyet-mastechnic`, `maliyet-mastechnicmesaili` ve `tablo` sekmelerini
 *    `extractors.ts` hücre koordinatlarıyla birebir doldurur.
 */
export async function buildGoldenLegacyWorkbookBuffer(): Promise<GeneratedWorkbookArtifact> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const wb = new ExcelJSRuntime.Workbook();

  // 1. ödeme tablosu (B..AF = gün 1..31, AG = tutar)
  const wsPay = wb.addWorksheet("ödeme tablosu");
  const payHeader: Array<string | number> = ["ÖDEME ADI"];
  for (let d = 1; d <= 31; d++) payHeader.push(d);
  payHeader.push("TUTAR");
  wsPay.addRow(payHeader);

  // Satır 2: G03 30.000 TRY, gün 30 (AE sütunu = 1 + 30 = 31. sütun)
  wsPay.getCell("A2").value = "TEDARİKÇİ ÇELİK Hammadde (G03)";
  wsPay.getCell("AE2").value = "X";
  wsPay.getCell("AG2").value = 30000;

  // Satır 3: G02 NULL (gün 10 = K sütunu, AG boş)
  wsPay.getCell("A3").value = "MAS ELEKTRİK Değişken Fatura (G02 Boş)";
  wsPay.getCell("K3").value = "X";

  // Satır 4: G02 ZERO (gün 10 = K sütunu, AG = 0)
  wsPay.getCell("A4").value = "GARANTİ Bedelsiz Bakım (G02 Sıfır)";
  wsPay.getCell("K4").value = "X";
  wsPay.getCell("AG4").value = 0;

  // Satır 5: Kira gün 31 (AF sütununda sayısal değer = hem gün 31 hem tutar 50.000)
  wsPay.getCell("A5").value = "FABRİKA KİRA Ay Sonu";
  wsPay.getCell("AF5").value = 50000;

  // 2. Kasım 2026 (aylık nakit akışı: B1 devir, D1 gelir, F1 gider, H1 fark, J1 kasa)
  const wsCf = wb.addWorksheet("Kasım 2026");
  wsCf.getCell("A1").value = "DEVİR";
  wsCf.getCell("B1").value = 100000;
  wsCf.getCell("C1").value = "GELİR";
  wsCf.getCell("D1").value = 54000;
  wsCf.getCell("E1").value = "GİDER";
  wsCf.getCell("F1").value = 17000;
  wsCf.getCell("G1").value = "FARK";
  wsCf.getCell("H1").value = 37000;
  wsCf.getCell("I1").value = "KASA";
  wsCf.getCell("J1").value = 137000;

  wsCf.getCell("A3").value = "MÜŞTERİ ALFA OTOMOTİV (G04)";
  wsCf.getCell("B3").value = 30000;
  wsCf.getCell("A4").value = "MÜŞTERİ BETA MAKİNA (G05)";
  wsCf.getCell("B4").value = 24000;

  wsCf.getCell("F3").value = "CARİ ÖDEMELER";
  wsCf.getCell("F4").value = "TEDARİKÇİ ÇELİK Kısmi (G03/G04)";
  wsCf.getCell("G4").value = 12000;

  wsCf.getCell("F25").value = "SERVİS TEKNİK Bakım (G10)";
  wsCf.getCell("G25").value = 5000;

  wsCf.getCell("J3").value = "bankalar";
  wsCf.getCell("J4").value = "Vakıfbank Ana Vadesiz TL";
  wsCf.getCell("K4").value = 137000;

  // 3. ÇEKLER
  const wsChk = wb.addWorksheet("ÇEKLER");
  wsChk.addRow(["tarih", "seri", "kime", "kimden", "deniz", "tutar"]);
  wsChk.addRow(["2026-12-05", "TR-CEK-2026-01", "AKR ÇELİK SANAYİ", null, null, -45000]);
  wsChk.addRow(["2026-12-10", "TR-CEK-2026-02", null, "MÜŞTERİ ALFA OTOMOTİV A.Ş.", null, 60000]);
  wsChk.addRow(["2026-12-15", null, "ÇAĞDAŞ METAL", null, -25000, null]);
  wsChk.addRow(["2026-12-15", null, "ÇAĞDAŞ METAL", null, -25000, null]);

  // 4. faiz hesaplama
  const wsLoan = wb.addWorksheet("faiz hesaplama");
  wsLoan.getCell("A4").value = "Kredi Tutarı";
  wsLoan.getCell("B4").value = 360000;
  wsLoan.getCell("B5").value = 12;
  wsLoan.getCell("B6").value = 3.0;
  wsLoan.getCell("B7").value = 10;
  wsLoan.getCell("B8").value = 10;
  wsLoan.getCell("B9").value = 36000;
  wsLoan.getCell("B10").value = 432000;
  wsLoan.getCell("B11").value = 72000;
  wsLoan.getCell("B12").value = 432000;
  wsLoan.getCell("F1").value = 12;
  wsLoan.getCell("F4").value = "2026-11-15";
  wsLoan.getCell("F6").value = 3.6;
  wsLoan.getCell("F7").value = 3.6;
  wsLoan.getCell("F8").value = 43.2;
  for (let i = 1; i <= 12; i++) {
    const r = 13 + i;
    wsLoan.getCell(`A${r}`).value = i;
    wsLoan.getCell(`B${r}`).value = 36000;
    wsLoan.getCell(`C${r}`).value = 30000;
    wsLoan.getCell(`D${r}`).value = 5000;
    wsLoan.getCell(`E${r}`).value = 500;
    wsLoan.getCell(`F${r}`).value = 500;
  }

  // 5. kapasite (G08: 30×10 + 10×15 = 450 dk + 1 ölçülmemiş parça)
  const wsCap = wb.addWorksheet("kapasite");
  wsCap.getCell("B1").value = "2026 TL/DK TARİFE";
  wsCap.getCell("C1").value = 15;
  wsCap.getCell("C2").value = 15;
  wsCap.getCell("B3").value = 1.0;
  wsCap.getCell("I8").value = 13500;
  wsCap.getCell("K8").value = 13500;
  wsCap.getCell("L2").value = 60;
  wsCap.getCell("M2").value = 1;
  wsCap.getCell("N2").value = 10;

  wsCap.getCell("A10").value = "MAS-FL-100";
  wsCap.getCell("B10").value = "Hassas Flanş M100";
  wsCap.getCell("C10").value = 30;
  wsCap.getCell("D10").value = 6;
  wsCap.getCell("E10").value = 4;
  wsCap.getCell("I10").value = 7500;

  wsCap.getCell("A11").value = "MAS-ML-200";
  wsCap.getCell("B11").value = "Tahrik Mili M200";
  wsCap.getCell("C11").value = 10;
  wsCap.getCell("D11").value = 9;
  wsCap.getCell("E11").value = 6;
  wsCap.getCell("I11").value = 6000;

  wsCap.getCell("A12").value = "MAS-KP-300";
  wsCap.getCell("B12").value = "Prototip Kapak M300";
  wsCap.getCell("C12").value = 50;
  wsCap.getCell("I12").value = 7500;

  // 6. maliyet-mastechnic (normal: 9.000 TRY / 600 dk = 15 TRY/dk)
  const wsCostN = wb.addWorksheet("maliyet-mastechnic");
  wsCostN.getCell("A2").value = 600;
  wsCostN.getCell("B2").value = 10;
  wsCostN.getCell("A6").value = 1;
  wsCostN.getCell("B6").value = 4;
  wsCostN.getCell("C6").value = 0;
  wsCostN.getCell("E6").value = 1;
  wsCostN.getCell("F6").value = 600;
  wsCostN.getCell("G6").value = 15;
  wsCostN.getCell("B7").value = 9000;
  wsCostN.getCell("K2").value = 25;
  wsCostN.getCell("K4").value = 25;
  wsCostN.getCell("A8").value = "Atölye İşçilik ve Enerji";
  wsCostN.getCell("B8").value = 6000;
  wsCostN.getCell("A9").value = "Sabit Genel Üretim";
  wsCostN.getCell("B9").value = 3000;

  // 7. maliyet-mastechnicmesaili (overtime: 11.200 TRY / 840 dk = 13,3333 TRY/dk)
  const wsCostO = wb.addWorksheet("maliyet-mastechnicmesaili");
  wsCostO.getCell("A2").value = 840;
  wsCostO.getCell("B2").value = 14;
  wsCostO.getCell("A6").value = 1;
  wsCostO.getCell("B6").value = 4;
  wsCostO.getCell("C6").value = 0;
  wsCostO.getCell("E6").value = 1;
  wsCostO.getCell("F6").value = 840;
  wsCostO.getCell("G6").value = 13.3333;
  wsCostO.getCell("B7").value = 11200;
  wsCostO.getCell("A8").value = "Mesaili Toplam Üretim Gideri";
  wsCostO.getCell("B8").value = 11200;

  // 8. tablo (G09 makine ROI + E8 kişisel veri izolasyonu kontrolü)
  const wsRoi = wb.addWorksheet("tablo");
  wsRoi.getCell("A1").value = 75;
  wsRoi.getCell("B1").value = "Awea";
  wsRoi.getCell("C1").value = 24000;
  wsRoi.getCell("A4").value = 15;
  wsRoi.getCell("B4").value = 15;
  wsRoi.getCell("F4").value = 2026;
  wsRoi.getCell("G4").value = 60000;
  wsRoi.getCell("H4").value = 36000;
  wsRoi.getCell("I4").value = 24000;
  wsRoi.getCell("J4").value = 0;
  wsRoi.getCell("K4").value = 24000;
  wsRoi.getCell("A10").value = "Awea";
  wsRoi.getCell("B10").value = 120000;
  wsRoi.getCell("E8").value = "Şahsi market harcaması";

  return finalizeWorkbookBuffer(wb, 8, 0);
}

/**
 * 7) Resmi Banka Ekstresi Seti (`MT940`, `CAMT.053` XML, CSV ve `.xlsx` — `stated_balance = 137.000,00 TRY`).
 */
export async function buildGoldenBankStatementSet(): Promise<GoldenBankStatementSet> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const mainIban = SYNTHETIC_IBANS.vakifTryMain;
  const alfaIban = SYNTHETIC_IBANS.counterpartyAlfa;
  const celikIban = SYNTHETIC_IBANS.counterpartyCelik;
  const betaIban = SYNTHETIC_IBANS.counterpartyBeta;

  const mt940Text = [
    ":20:STMT20261128",
    `:25:${mainIban}`,
    ":28C:00011/001",
    ":60F:C261101TRY100000,00",
    ":61:2611241124C30000,00NTRFCUSTG04//BNK-REF-G04-01",
    `:86:G04 MUSTERI TAHSILATI EFT MUSTERI ALFA OTOMOTIV ${alfaIban}`,
    ":61:2611261126D12000,00NTRFVENRG03//BNK-REF-G03-01",
    `:86:G03 G04 TEDARIKCI KISMI ODEME EFT TEDARIKCI CELIK ${celikIban}`,
    ":61:2611271127C24000,00NTRFCUSTG05//BNK-REF-G05-01",
    `:86:G05 COKLU FATURA TAHSILATI FAST MUSTERI BETA MAKINA ${betaIban}`,
    ":61:2611281128D5000,00NTRFVENRG10//BNK-REF-G10-01",
    ":86:G10 ATOLYE BAKIM HIZMET ODEMESI SERVIS TEKNIK LTD",
    ":62F:C261128TRY137000,00",
    "-}",
  ].join("\r\n");

  const camt053Xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt>
    <Stmt>
      <Id>STMT-2026-11-28</Id>
      <Acct>
        <Id><IBAN>${mainIban}</IBAN></Id>
        <Ccy>TRY</Ccy>
      </Acct>
      <Bal>
        <Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp>
        <Amt Ccy="TRY">100000.00</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <Dt><Dt>2026-11-01</Dt></Dt>
      </Bal>
      <Bal>
        <Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp>
        <Amt Ccy="TRY">137000.00</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <Dt><Dt>2026-11-28</Dt></Dt>
      </Bal>
      <Ntry>
        <Amt Ccy="TRY">30000.00</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <BookgDt><Dt>2026-11-24</Dt></BookgDt>
        <ValDt><Dt>2026-11-24</Dt></ValDt>
        <AcctSvcrRef>BNK-REF-G04-01</AcctSvcrRef>
        <NtryDtls><TxDtls>
          <RltdPties>
            <Dbtr><Nm>MÜŞTERİ ALFA OTOMOTİV A.Ş.</Nm></Dbtr>
            <DbtrAcct><Id><IBAN>${alfaIban}</IBAN></Id></DbtrAcct>
          </RltdPties>
          <RmtInf><Ustrd>G04 Müşteri Tahsilatı EFT</Ustrd></RmtInf>
        </TxDtls></NtryDtls>
      </Ntry>
      <Ntry>
        <Amt Ccy="TRY">12000.00</Amt>
        <CdtDbtInd>DBIT</CdtDbtInd>
        <BookgDt><Dt>2026-11-26</Dt></BookgDt>
        <ValDt><Dt>2026-11-26</Dt></ValDt>
        <AcctSvcrRef>BNK-REF-G03-01</AcctSvcrRef>
        <NtryDtls><TxDtls>
          <RltdPties>
            <Cdtr><Nm>TEDARİKÇİ ÇELİK A.Ş.</Nm></Cdtr>
            <CdtrAcct><Id><IBAN>${celikIban}</IBAN></Id></CdtrAcct>
          </RltdPties>
          <RmtInf><Ustrd>G03/G04 Tedarikçi Kısmi Ödeme EFT</Ustrd></RmtInf>
        </TxDtls></NtryDtls>
      </Ntry>
      <Ntry>
        <Amt Ccy="TRY">24000.00</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd>
        <BookgDt><Dt>2026-11-27</Dt></BookgDt>
        <ValDt><Dt>2026-11-27</Dt></ValDt>
        <AcctSvcrRef>BNK-REF-G05-01</AcctSvcrRef>
        <NtryDtls><TxDtls>
          <RltdPties>
            <Dbtr><Nm>MÜŞTERİ BETA MAKİNA LTD.</Nm></Dbtr>
            <DbtrAcct><Id><IBAN>${betaIban}</IBAN></Id></DbtrAcct>
          </RltdPties>
          <RmtInf><Ustrd>G05 Çoklu Fatura Tahsilatı FAST (20.000 + 4.000)</Ustrd></RmtInf>
        </TxDtls></NtryDtls>
      </Ntry>
      <Ntry>
        <Amt Ccy="TRY">5000.00</Amt>
        <CdtDbtInd>DBIT</CdtDbtInd>
        <BookgDt><Dt>2026-11-28</Dt></BookgDt>
        <ValDt><Dt>2026-11-28</Dt></ValDt>
        <AcctSvcrRef>BNK-REF-G10-01</AcctSvcrRef>
        <NtryDtls><TxDtls>
          <RltdPties>
            <Cdtr><Nm>SERVİS TEKNİK LTD.</Nm></Cdtr>
          </RltdPties>
          <RmtInf><Ustrd>G10 Atölye Bakım Hizmet Ödemesi</Ustrd></RmtInf>
        </TxDtls></NtryDtls>
      </Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`;

  const statementRows: ReadonlyArray<readonly [string, string, string, string, number, string, string, number]> = [
    ["2026-11-24", "2026-11-24", "G04 Müşteri Tahsilatı EFT", "MÜŞTERİ ALFA OTOMOTİV A.Ş.", 30000.0, "TRY", "BNK-REF-G04-01", 130000.0],
    ["2026-11-26", "2026-11-26", "G03/G04 Tedarikçi Kısmi Ödeme EFT", "TEDARİKÇİ ÇELİK A.Ş.", -12000.0, "TRY", "BNK-REF-G03-01", 118000.0],
    ["2026-11-27", "2026-11-27", "G05 Çoklu Fatura Tahsilatı FAST (20.000 + 4.000)", "MÜŞTERİ BETA MAKİNA LTD.", 24000.0, "TRY", "BNK-REF-G05-01", 142000.0],
    ["2026-11-28", "2026-11-28", "G10 Atölye Bakım Hizmet Ödemesi", "SERVİS TEKNİK LTD.", -5000.0, "TRY", "BNK-REF-G10-01", 137000.0],
  ];

  const csvHeader = "İşlem Tarihi,Valör Tarihi,Açıklama,Karşı Taraf,Tutar,Para Birimi,Referans No,Bakiye";
  const csvLines = statementRows.map(
    ([dt, valDt, desc, cp, amt, ccy, ref, bal]) =>
      `${dt},${valDt},"${desc}","${cp}",${amt.toFixed(2)},${ccy},${ref},${bal.toFixed(2)}`,
  );
  const csvText = [csvHeader, ...csvLines].join("\r\n");

  const wb = new ExcelJSRuntime.Workbook();
  const ws = wb.addWorksheet("Banka Ekstresi");
  ws.addRow(["İşlem Tarihi", "Valör Tarihi", "Açıklama", "Karşı Taraf", "Tutar", "Para Birimi", "Referans No", "Bakiye"]);
  for (const r of statementRows) {
    ws.addRow([...r]);
  }
  const xlsxArtifact = await finalizeWorkbookBuffer(wb, 1, 8);

  return {
    accountExternalId: "PR-BNK-TRY-MAIN",
    accountIban: mainIban,
    maskedAccountIban: maskTurkishIban(mainIban),
    currency: "TRY",
    openingBalance: 100000,
    statedClosingBalance: 137000,
    mt940Text,
    mt940Buffer: Buffer.from(mt940Text, "utf8"),
    camt053Xml,
    camt053Buffer: Buffer.from(camt053Xml, "utf8"),
    csvText,
    csvBuffer: Buffer.from(csvText, "utf8"),
    xlsxBuffer: xlsxArtifact.buffer,
    xlsxSha256: xlsxArtifact.sha256,
  };
}

function makeMizanRow(
  accountCode: string,
  accountName: string,
  debitTotalTry: number,
  creditTotalTry: number,
): GoldenMizanRowInput {
  const net = Math.round((debitTotalTry - creditTotalTry) * 100) / 100;
  return {
    accountCode,
    accountName,
    debitTotalTry,
    creditTotalTry,
    debitBalanceTry: net > 0 ? net : 0,
    creditBalanceTry: net < 0 ? Math.abs(net) : 0,
  };
}

async function serializeMizanFormats(
  variant: "exact_match" | "known_discrepancy",
  rows: readonly GoldenMizanRowInput[],
): Promise<GoldenSmmmMizanArtifact> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const wb = new ExcelJSRuntime.Workbook();
  const ws = wb.addWorksheet("Mizan_2026_11");
  ws.addRow(["Hesap Kodu", "Hesap Adı", "Borç Toplamı", "Alacak Toplamı", "Borç Bakiyesi", "Alacak Bakiyesi"]);
  for (const r of rows) {
    ws.addRow([
      r.accountCode,
      r.accountName,
      r.debitTotalTry,
      r.creditTotalTry,
      r.debitBalanceTry,
      r.creditBalanceTry,
    ]);
  }
  const xlsxArtifact = await finalizeWorkbookBuffer(wb, 1, 6);

  const csvHeader = "Hesap Kodu,Hesap Adı,Borç Toplamı,Alacak Toplamı,Borç Bakiyesi,Alacak Bakiyesi";
  const csvBody = rows.map(
    (r) =>
      `${r.accountCode},"${r.accountName}",${r.debitTotalTry.toFixed(2)},${r.creditTotalTry.toFixed(2)},${r.debitBalanceTry.toFixed(2)},${r.creditBalanceTry.toFixed(2)}`,
  );
  const csvText = [csvHeader, ...csvBody].join("\r\n");

  const xmlItems = rows
    .map(
      (r) =>
        `  <MizanSatir>` +
        `<HesapKodu>${r.accountCode}</HesapKodu>` +
        `<HesapAdi>${r.accountName}</HesapAdi>` +
        `<BorcToplami>${r.debitTotalTry.toFixed(2)}</BorcToplami>` +
        `<AlacakToplami>${r.creditTotalTry.toFixed(2)}</AlacakToplami>` +
        `<BorcBakiyesi>${r.debitBalanceTry.toFixed(2)}</BorcBakiyesi>` +
        `<AlacakBakiyesi>${r.creditBalanceTry.toFixed(2)}</AlacakBakiyesi>` +
        `</MizanSatir>`,
    )
    .join("\n");
  const xmlText = `<?xml version="1.0" encoding="UTF-8"?>\n<Mizan donem="2026-11" kesim="${GOLDEN_CUTOFF_DATE_ISTANBUL}">\n${xmlItems}\n</Mizan>`;

  return {
    variant,
    asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
    periodLabel: "2026-11",
    rows,
    xlsxBuffer: xlsxArtifact.buffer,
    xlsxSha256: xlsxArtifact.sha256,
    csvText,
    csvBuffer: Buffer.from(csvText, "utf8"),
    xmlText,
    xmlBuffer: Buffer.from(xmlText, "utf8"),
  };
}

/**
 * 8) SMMM Yasal Mizan Seti (`exactMatch` ve `discrepancyVariant`):
 *    TDHP `100, 101, 102 (102.01, 102.02), 103, 120 (120.01, 120.02), 191, 253, 300, 320, 391, 500.99, 600, 710, 720, 730, 770, 780`.
 */
export async function buildGoldenSmmmMizanSet(): Promise<{
  exactMatch: GoldenSmmmMizanArtifact;
  discrepancyVariant: GoldenSmmmMizanArtifact;
}> {
  // Varyant A: Yönetim defteri ile kuruşu kuruşuna tam mutabık yasal mizan (Yaprak Borç = Alacak = 1.035.200,00 TRY)
  const exactRows: GoldenMizanRowInput[] = [
    makeMizanRow("100", "100 Merkez Kasa TRY (G06)", 200, 0),
    makeMizanRow("101", "101 Alınan Çekler Portföyü (TL + EUR)", 126000, 0),
    makeMizanRow("102", "102 Bankalar (Ana Hesap)", 157000, 17000),
    makeMizanRow("102.01", "Vakıfbank Ana Vadesiz TL", 154000, 17000),
    makeMizanRow("102.02", "Denizbank İhracat USD (100 USD @ 30)", 3000, 0),
    makeMizanRow("103", "103 Verilen Çekler ve Ödeme Emirleri (TL + USD)", 0, 75000),
    makeMizanRow("120", "120 Alıcılar (Ana Hesap)", 60000, 24000),
    makeMizanRow("120.01", "Müşteri Beta Makina Ltd. (G05)", 30000, 24000),
    makeMizanRow("120.02", "Euro CNC Export AG (1.000 USD @ 30)", 30000, 0),
    makeMizanRow("191", "191 İndirilecek KDV", 5000, 0),
    makeMizanRow("253", "253 Tesis Makine ve Cihazlar", 550000, 0),
    makeMizanRow("300", "300 Banka Kredileri (TL + EUR Anapara)", 30000, 690000),
    makeMizanRow("320", "320 Satıcılar (Tedarikçi Çelik + AKR Çelik)", 57000, 75000),
    makeMizanRow("391", "391 Hesaplanan KDV", 0, 5000),
    makeMizanRow("500.99", "500.99 Açılış ve Sermaye Denkleştirme Köprüsü", 0, 89200),
    makeMizanRow("600", "600 Yurtiçi ve Yurtdışı Satışlar", 0, 55000),
    makeMizanRow("710", "710 Direkt İlk Madde ve Malzeme Giderleri", 25000, 0),
    makeMizanRow("720", "720 Direkt İşçilik Giderleri (G08)", 6000, 0),
    makeMizanRow("730", "730 Genel Üretim Giderleri (G08)", 3000, 0),
    makeMizanRow("770", "770 Genel Yönetim ve Bakım Giderleri (G10 + Storno)", 10000, 5000),
    makeMizanRow("780", "780 Finansman Giderleri", 6000, 0),
  ];

  // Varyant B: Bilinen 3 kök nedenli fark taşıyan ama kendi içinde dengeli yasal mizan (Yaprak Borç = Alacak = 980.050,00 TRY):
  //   1) 102.02 USD hesabı 28,50 eski kurla değerlenmiş (-150 TRY kur farkı -> UNBOOKED_BANK_TXN_OR_FX)
  //   2) 120.01 10.000 TRY satış faturası Aralık ayına kaymış (-10.000 TRY -> CUTOFF_UNBILLED_OR_UNALLOCATED_CASH)
  //   3) 103 / 320 45.000 TRY verilen çek bordrosu SMMM'ye ulaşmamış (-45.000 TRY -> ISSUED_CHECK_NOT_DELIVERED_TO_CPA & MISSING_PURCHASE_INVOICE)
  const discrepancyRows: GoldenMizanRowInput[] = [
    makeMizanRow("100", "100 Merkez Kasa TRY (G06)", 200, 0),
    makeMizanRow("101", "101 Alınan Çekler Portföyü (TL + EUR)", 126000, 0),
    makeMizanRow("102", "102 Bankalar (Ana Hesap)", 156850, 17000),
    makeMizanRow("102.01", "Vakıfbank Ana Vadesiz TL", 154000, 17000),
    makeMizanRow("102.02", "Denizbank İhracat USD (100 USD @ 28,50 Eski Kur)", 2850, 0),
    makeMizanRow("103", "103 Verilen Çekler ve Ödeme Emirleri (Bordro Eksik)", 0, 30000),
    makeMizanRow("120", "120 Alıcılar (Ana Hesap)", 50000, 24000),
    makeMizanRow("120.01", "Müşteri Beta Makina Ltd. (Cutoff Kayması)", 20000, 24000),
    makeMizanRow("120.02", "Euro CNC Export AG (1.000 USD @ 30)", 30000, 0),
    makeMizanRow("191", "191 İndirilecek KDV", 5000, 0),
    makeMizanRow("253", "253 Tesis Makine ve Cihazlar", 550000, 0),
    makeMizanRow("300", "300 Banka Kredileri (TL + EUR Anapara)", 30000, 690000),
    makeMizanRow("320", "320 Satıcılar (Çek Çıkışı İşlenmemiş)", 12000, 75000),
    makeMizanRow("391", "391 Hesaplanan KDV", 0, 3333.33),
    makeMizanRow("500.99", "500.99 Açılış ve Sermaye Denkleştirme Köprüsü", 0, 89050),
    makeMizanRow("600", "600 Yurtiçi ve Yurtdışı Satışlar", 0, 46666.67),
    makeMizanRow("710", "710 Direkt İlk Madde ve Malzeme Giderleri", 25000, 0),
    makeMizanRow("720", "720 Direkt İşçilik Giderleri (G08)", 6000, 0),
    makeMizanRow("730", "730 Genel Üretim Giderleri (G08)", 3000, 0),
    makeMizanRow("770", "770 Genel Yönetim ve Bakım Giderleri (G10 + Storno)", 10000, 5000),
    makeMizanRow("780", "780 Finansman Giderleri", 6000, 0),
  ];

  const [exactMatch, discrepancyVariant] = await Promise.all([
    serializeMizanFormats("exact_match", exactRows),
    serializeMizanFormats("known_discrepancy", discrepancyRows),
  ]);

  return { exactMatch, discrepancyVariant };
}

/**
 * 9) TCMB Resmi Kur Seti (`USD = 30.0000`, `EUR = 33.0000`, `GBP = 38.0000` + eksik kur varyantları).
 */
export function buildGoldenTcmbRateSet(): GoldenTcmbRateSet {
  const complete: readonly TcmbRateSnapshotRow[] = Object.freeze([
    { rateDate: GOLDEN_CUTOFF_DATE_ISTANBUL, currency: "USD", rateTry: "30.0000", source: "TCMB_EVDS_SYNTHETIC" },
    { rateDate: GOLDEN_CUTOFF_DATE_ISTANBUL, currency: "EUR", rateTry: "33.0000", source: "TCMB_EVDS_SYNTHETIC" },
    { rateDate: GOLDEN_CUTOFF_DATE_ISTANBUL, currency: "GBP", rateTry: "38.0000", source: "TCMB_EVDS_SYNTHETIC" },
  ]);
  return Object.freeze({
    asOfDate: GOLDEN_CUTOFF_DATE_ISTANBUL,
    complete,
    missingUsd: Object.freeze(complete.filter((r) => r.currency !== "USD")),
    missingGbp: Object.freeze(complete.filter((r) => r.currency !== "GBP")),
  });
}

/**
 * 10) Mac Excel 1904 Tarih Sistemi (`wb.properties.date1904 = true`) Kenar Durum Kitabı (`F1.1` `DATE1904-GUARD`):
 *     - `MAC1904-SERIAL-44894`: Sayısal seri numarası `44894` (Mac 1904 epoch'unda `2026-11-30`,
 *       ancak Windows 1900 epoch'unda `1.462` gün kayarak `2022-11-29` okunur!).
 *     - `MAC1904-DATE-OBJ`: Doğrudan OOXML `Date` nesnesi (`2026-11-30T00:00:00Z`).
 */
export async function buildDate1904V2WorkbookBuffer(): Promise<GeneratedWorkbookArtifact> {
  const { default: ExcelJSRuntime } = await import("exceljs");
  const wb = new ExcelJSRuntime.Workbook();
  wb.properties.date1904 = true;
  wb.addWorksheet(README_SHEET).addRow(["MAS NAKİT RADAR", "F1.1/F1.2 Mac date1904=true Kenar Durum Kitabı"]);

  let columnCount = 0;
  for (const spec of DATA_SHEETS) {
    columnCount += spec.columns.length;
    const ws = wb.addWorksheet(spec.name);
    ws.addRow(spec.columns.map((c) => c.header));

    if (spec.name === "01_ODEMELER") {
      const addPaymentRow = (rowObj: RawSheetRow) => {
        ws.addRow(
          spec.columns.map((c) =>
            Object.prototype.hasOwnProperty.call(rowObj, c.key)
              ? (rowObj[c.key] as ExcelJS.CellValue)
              : null,
          ),
        );
      };
      addPaymentRow({
        external_id: "MAC1904-SERIAL-44894",
        aciklama: "Mac 1904 Sayısal Seri 44894 (Gerçek: 2026-11-30 vs 1900 Kayması: 2022-11-29)",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        kategori: "Hammadde",
        ilk_vade_tarihi: 44894,
        tutar: 30000,
        para_birimi: "TRY",
        tekrar_tipi: "one_off",
        durum: "active",
      });
      addPaymentRow({
        external_id: "MAC1904-DATE-OBJ",
        aciklama: "Mac 1904 OOXML Date Hücresi (2026-11-30)",
        karsi_taraf: "TEDARİKÇİ ÇELİK A.Ş.",
        kategori: "Hammadde",
        ilk_vade_tarihi: new Date(Date.UTC(2026, 10, 30)),
        tutar: 15000,
        para_birimi: "TRY",
        tekrar_tipi: "one_off",
        durum: "active",
      });
    }
  }

  addV2MetaAndSupportSheets(wb, DATA_SHEETS);
  return finalizeWorkbookBuffer(wb, DATA_SHEETS.length, columnCount, "17_sheets_200_cols");
}
