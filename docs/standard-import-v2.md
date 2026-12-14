# Standart Import V2 — Veri Sözleşmesi ve İşletim Kılavuzu

Tek doğruluk kaynağı: `src/lib/importers/v2/contract.ts` ve `src/lib/importers/v2/domain-map.ts`.
Şablon üreteci (`template.ts`), ayrıştırıcı (`parser.ts`), yazıcı (`mapper.ts`) ve kolon çözünürlük
matrisi aynı sözleşmeden okur; bu doküman o sözleşmenin ve gerçek tarayıcı/motor davranışının
güncel, kanıtlı karşılığıdır (`F2.1`–`F2.8` & `F2` Faz Kapısı).

```
schema_name      MAS_NAKIT_RADAR_STANDARD_IMPORT
schema_version   2
template_version 2.0.0
template_id      mas-standard-import-v2
```

Legacy koordinat tabanlı `TEMİZ.xlsx` iş kitabı aktarımı `legacy/v1` (`LEGACY_SCHEMA_VERSION`)
olarak ayrı kolda korunur. Standart V2 tespiti yalnız sekme adına bakarak yapılmaz; gizli
`_MAS_META` sayfasındaki `schema_name`, `schema_version`, `template_version` (`2.x.x` semver) ve
`template_id` alanlarının tamamı doğrulanır (`#REF!`/`#N/A` gibi formül hataları kesin reddedilir).

---

## 1. Neden Adlandırılmış Kolon Sözleşmesi (Legacy vs V2)

Legacy formatta finansal anlam hücre koordinatında gizliydi:

| Kavram | Legacy (`legacy/v1`) Konum | Standart Import V2 |
|---|---|---|
| Kredi anaparası | `faiz hesaplama!B4` | `03_KREDILER.anapara` |
| Aylık kasa | Her ay sayfasında `J1` | `05_NAKIT_AKISI` satırlarından ve kasa zincirinden hesaplanır |
| Ödeme tutarı | `ödeme tablosu!AG` sütunu | `01_ODEMELER.tutar` |
| Vade günü | `B..AF` arası bir hücrede `"X"` işareti | `01_ODEMELER.vade_gunu` (`1–31` tamsayı) |

Legacy formatta bir sütun kaydığında sessizce yanlış veri üretilir. V2'de başlık metni veya açık
alias taşındığı için sütun sırası değişse bile doğru alana eşlenir; sözleşme dışı sütunlar ise
`unknown_header` uyarısı açar ve ham hücrede (`raw.__unknown__`) eksiksiz korunur.

---

## 2. 17 Veri Sekmesi, 200 Kolon ve 4-Durum Çözünürlük Matrisi

Standart V2 şablonu (`templates/MAS_Nakit_Radar_Standart_Import_v2.xlsx` ve
`GET /data/imports/v2/template`) **17 veri sekmesi** (`01_ODEMELER` .. `17_KREDI_LIMITLERI`) +
destek sekmeleri (`00_README`, `99_ORNEKLER`, gizli `_MAS_META`) içerir:

- **Toplam sözleşme kolonu:** **200 kolon** (`57` zorunlu, `37` enum açılır listeli).
- **Klasik 16 sekme geriye dönük uyumluluğu:** `17_KREDI_LIMITLERI` olmadan gelen 16 sekmeli (`187`
  kolon: `53` zorunlu, `34` enum) V2 çalışma kitapları da sıfır şema hatasıyla (`present: false`)
  kabul edilir.

| Sayfa | Birincil (+ İkincil) Domain Tablosu | Zorunlu Kolonlar | Üst Sekme Bağı |
|---|---|---|---|
| `01_ODEMELER` | `payments` (+ türev `payment_instances`) | `aciklama`, `para_birimi`, `tekrar_tipi` | — |
| `02_CEKLER` | `checks` | `vade_tarihi`, `signed_tutar`, `para_birimi` | — |
| `03_KREDILER` | `loans` | `kredi_adi`, `anapara`, `para_birimi`, `vade_ay` | — |
| `04_KREDI_TAKSITLERI` | `loan_installments` | `loan_external_id`, `taksit_no`, `vade_tarihi`, `toplam_tutar` | → `03_KREDILER` |
| `05_NAKIT_AKISI` | `cashflow_lines` (+ `cashflow_months`) | `donem`, `satir_tipi`, `yon`, `para_birimi` | — |
| `06_BANKA_HESAPLARI` | `bank_accounts` (+ `cash_accounts`) | `banka`, `para_birimi` | — |
| `07_BANKA_HAREKETLERI` | `bank_transactions` | `account_external_id`, `islem_tarihi`, `yon`, `tutar`, `para_birimi` | → `06_BANKA_HESAPLARI` |
| `08_FATURALAR` | `invoices` | `fatura_tipi`, `duzenleme_tarihi`, `karsi_taraf`, `toplam_tutar`, `para_birimi` | → `11_PROJELER` (ops.) |
| `09_SIPARISLER` | `orders` | `siparis_tipi`, `siparis_tarihi`, `karsi_taraf`, `toplam_tutar`, `para_birimi` | → `11_PROJELER` (ops.) |
| `10_URUNLER` | `products` | `urun_adi` | — |
| `11_PROJELER` | `projects` | `proje_adi` | — |
| `12_BUTCE` | `budget_lines` (+ `budgets`) | `donem`, `kategori`, `yon`, `tutar`, `para_birimi`, `senaryo` | — |
| `13_FX_POZISYONU` | `fx_positions` | `tarih`, `para_birimi`, `pozisyon_tipi`, `doviz_tutari` | — |
| `14_KAPASITE` | `production_parts` (+ `capacity_models`, `machine_minute_allocations`) | `parca_kodu` | — |
| `15_MALIYET` | `cost_model_items` (+ `cost_models`, `part_profitability_runs`) | `senaryo`, `maliyet_kategorisi`, `aylik_tutar`, `para_birimi` | — |
| `16_MAKINE_ROI` | `machine_assets` (+ `machine_roi_snapshots`) | `makine_adi` | — |
| `17_KREDI_LIMITLERI` | `credit_facilities` (+ `facility_movements`) | `limit_adi`, `limit_tipi`, `toplam_limit`, `para_birimi` | — |

### 2.1 Açık 4-Durum Kolon Çözünürlük Dağılımı (`summarizeColumnResolutions`)

`domain-map.ts#assertComplete()` tüm 200 kolonu denetler; kararsız tek bir kolon bile bırakılamaz:

| Kapsam | Sekme | Toplam Kolon | Zorunlu | Enum | `mapped_direct` | `read_from_source` | `supported_optional` | `pending_resolution` (`not_persisted`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Tam V2 (`01..17`)** | `17` | **`200`** | `57` | `37` | **`56`** | **`2`** | **`131`** | **`11`** |
| **Klasik V2 (`01..16`)** | `16` | **`187`** | `53` | `34` | **`52`** | **`2`** | **`122`** | **`11`** |
| **17. Sekme (`17_KREDI_LIMITLERI`)** | `1` | **`13`** | `4` | `3` | **`4`** | **`0`** | **`9`** | **`0`** |

- **`mapped_direct` (`56` kolon):** Zorunlu olan ve doğrudan domain veya üst tabloya yazılan kolonlar.
- **`read_from_source` (`2` kolon):** `14_KAPASITE.satis_fiyati` (`production_parts.unit_sale_price`) ve `14_KAPASITE.para_birimi` (`production_parts.currency`). Hem domain tablosuna yazılır hem de Legacy/V2 çift biçim kaynak gelir uyumluluğu için `src/lib/production/source-revenue.ts#readSourceRevenue` tarafından `import_rows.row_json` üzerinden okunur.
- **`supported_optional` (`131` kolon):** Opsiyonel olup dolu geldiğinde domain tablosuna, üst tabloya (`cash_accounts`, `cashflow_months`, `budgets`) veya `import_external_keys` defterine yazılan kolonlar.
- **`pending_resolution` (`11` `not_persisted` kolon — tamamı `import_rows.row_json` içinde ham olarak korunur):**
  1. `01_ODEMELER.baslangic_tarihi` — `payments` tablosu tarih aralığı taşımaz (dönemli sözleşmeler kredi/taksit ile modellenir).
  2. `01_ODEMELER.bitis_tarihi` — `payments` tablosunda bitiş tarihi kolonu yok.
  3. `04_KREDI_TAKSITLERI.notlar` — `loan_installments` tablosunda serbest not kolonu yok; ham satırda korunur.
  4. `05_NAKIT_AKISI.kategori` — `cashflow_lines` ayrımı `line_type` üzerinden yapılır.
  5. `05_NAKIT_AKISI.gerceklesen_planlanan` — Güven düzeyi satırda değil `cashflow_months.confidence` alanında tutulur.
  6. `09_SIPARISLER.siparis_tipi` — `orders` tablosunda yön/tip kolonu henüz yok; ham satırda korunur.
  7. `10_URUNLER.kategori` — `products` tablosunda kategori kolonu yok (`unit_cost`, `unit_price`, `currency` tam kalıcıdır).
  8. `11_PROJELER.durum` — `projects` tablosunda yalnız `is_active` bulunur.
  9. `12_BUTCE.karsi_taraf` — `budget_lines` taraf kolonu taşımaz; kategori ve senaryo üzerinden izlenir.
  10. `13_FX_POZISYONU.try_karsiligi` — Sabit saklanmaz; kur değiştiğinde çelişki olmaması için `tutar × kur` ile dinamik hesaplanır.
  11. `13_FX_POZISYONU.notlar` — `fx_positions` tablosunda yalnız `source_note` (`referans`) kolonu vardır; serbest not ham satırda korunur.

---

## 3. `15_MALIYET` ve `16_MAKINE_ROI` Domain Eşleme Sözleşmeleri

### 3.1 `15_MALIYET` → `cost_model_items` + `cost_models` + Parça Kârlılığı (`F2.6` / `DEC-F04-04`)
- Uzun biçimli `15_MALIYET` satırları doğrudan `public.cost_model_items` tablosuna yazılır ve aynı transaction içinde `recomputeCostModelRollup` ile senaryo bazlı (`normal`, `overtime`, `custom`) `public.cost_models` toplamlarını ve başabaş `break_even_tl_per_min` değerini günceller.
- **14 Sınıflı Kanonik Kategori Sözlüğü (`CANONICAL_V2_COST_CATEGORIES`):** İşçilik/personel, yemek/iaşe, servis/ulaşım, sigorta/İSG, kira, elektrik/enerji, bakım/onarım, amortisman, sabit genel üretim, genel yönetim, malzeme/sarf, finansman, diğer sabit ve diğer değişken kategorileri deterministik Türkçe/ASCII normalizasyonla tanınır (bulanık tahmin yapılmaz). Tanınmayan kategori `cost_model_items` tablosuna uydurma sınıfla yazılmaz; `import_rows` üzerinde `needs_review` olarak korunur ve `unknown_cost_category` incelemesi açar.
- **Çoklu Döviz Kalkanı:** `currency <> 'TRY'` olan maliyet kalemlerinde `fx_rate_snapshots` üzerinde geçerli TCMB kuru varsa `big.js` ile TRY karşılığına çevrilir; kur yoksa **asla `1:1` TRY toplamına katılmaz**, `unrated_foreign_cost_item` incelemesi açılır ve kursuz senaryoda `break_even_tl_per_min = null` kalır.
- **Otomatik Üretim Senkronu (`FND-06`):** `14_KAPASITE` veya `15_MALIYET` yazıldığında `syncV2ProductionModelsWithClient` kapasite modelini, makine-dakika tahsislerini (`machine_minute_allocations`) ve `part_profitability_runs` kayıtlarını aynı transaction içinde üretir; commit sonrasında da `recalculateActivePartProfitability` çalıştırılır.

### 3.2 `16_MAKINE_ROI` → `machine_assets` + `machine_roi_snapshots` (`F2.7` / `DEC-F04-05`)
- `writeMachineAsset`, `public.machine_assets` kaydıyla **aynı transaction içinde** yıllıklandırılmış `public.machine_roi_snapshots` kaydını (`(machine_asset_id, snapshot_year)` üzerinde idempotent `ON CONFLICT DO UPDATE`) üretir; tekrar yüklemede kopya oluşmaz.
- **Matematiksel Yıllıklandırma (`evaluateMachineAnnualizedRoi`, `BLANK ≠ ZERO`):**
  - `aylik_gelir !== null` ise `annual_revenue = 12 × aylik_gelir`, boşsa `null` (`0` uydurulmaz).
  - `aylik_operasyon_maliyeti !== null` ise `annual_cost = 12 × aylik_operasyon_maliyeti + coalesce(yillik_bakim_maliyeti, 0)`, boşsa `null`.
  - Örnek (`G09`): `120.000 TRY` yatırım, `5.000 TRY` aylık gelir (`60.000 TRY/yıl`), `3.000 TRY` aylık gider (`36.000 TRY/yıl`), `0 TRY` bakım → `24.000 TRY/yıl` net fayda, **`%20,00` yalın ROI** ve **`5,00` yıl (`60,0` ay) geri ödeme**.
- **`12` Ay Tam Yıl vs Kısmi Yıl vs Eksik Veri:** Baz yıl öncesinde veya Ocak ayında alınan makineler `full_12m_run_rate` (`12/12` ay), baz yıl içinde Şubat–Aralık'ta alınanlar `partial_year` (`< 12` aktif ay; dönem içi tahmini net + TDHP 253/257 amortismanıyla karşılaştırılabilir yıllık çalışma hızı birlikte raporlanır), zorunlu aylık girdisi boş olanlar ise `incomplete_monthly_basis` (`review_status = 'needs_review'`) olarak işaretlenir.
- **Kursuz Yabancı Para Kalkanı:** `para_birimi <> 'TRY'` olup TCMB kuru bulunmayan makine satırları `unrated_foreign_roi_item` incelemesi açar ve TRY ROI alanlarını `null` (`missingFxRate = true`) tutar.

---

## 4. Çoklu Para Birimi Politikası (`TRY`, `USD`, `EUR`, `GBP`)

1. **Kabul ve Kalıcılık (`DEC-F04-01`):** `01_ODEMELER`..`12_BUTCE` ve `14_KAPASITE`..`17_KREDI_LIMITLERI` sekmelerinde `TRY`, `USD`, `EUR` ve `GBP` para birimleri kabul edilir ve satırın kendi `currency` kolonuna yazılır. `13_FX_POZISYONU` tanım gereği yalnız yabancı para (`USD`, `EUR`, `GBP`) alır (`currency <> 'TRY'`).
2. **`1:1` Karışık Toplama Yasağı (`DEC-F04-02` & `pnpm import:currency-safety:v2`):**
   - Hiçbir okuma modeli farklı para birimlerini kursuz `sum(amount)` ile toplamaz (`10.000 TRY + 1.000 USD` asla `11.000 TRY` döndürmez).
   - Resmi TCMB kuru (`fx_rate_snapshots`) mevcutsa `big.js` ile kuruş hassasiyetinde `TRY` karşılığı hesaplanır (`USD = 30,0000` iken konsolide toplam `40.000,00 TRY`, saf TRY kovası `10.000,00 TRY`).
   - Kur mevcut değilse yabancı para kalemleri kendi döviz kovalarında (`byCurrency`) tutulur, konsolide TRY toplamından hariç bırakılır ve `missingFxCurrencies` / `unconvertedForeignCount` alanlarıyla kullanıcıya açıkça gösterilir.

---

## 5. `NULL / ZERO`, İşaret, Formül, Birleştirilmiş Hücre ve Mac `date1904` Kuralları

### 5.1 `NULL ≠ ZERO` Sözleşmesi
```
boş hücre / "-"   → NULL   "bilinmiyor" · toplamlara KATILMAZ · eksik veri sayacına girer
0 yazılmış        → 0      "gerçekten sıfır" · hesaplamaya 0 olarak girer
formül hatası     → NULL   "hesaplanamadı" · formula_error (yüksek) · satır REDDEDİLİR (asla 0 olmaz)
(#REF!, #DIV/0!, #N/A, #VALUE!, #BAŞV!, #SAYI/0!, #DEĞER!, #YOK…)
```

### 5.2 İşaret Sözleşmesi (`02_CEKLER.signed_tutar`)
- Eksi (`−`) = `outflow` (ödeyeceğiniz çek), artı (`+`) = `inflow` (tahsil edeceğiniz çek). `signed_amount` işaretiyle korunur.

### 5.3 Formül ve Birleştirilmiş Hücre Politikası
- Excel formülleri çalıştırılmaz; önbellekte hesaplanmış sonuç varsa okunur, sonuçsuz formül `NULL` kabul edilir, hata üreten formül `formula_error` ile reddedilir.
- Birleştirilmiş hücre aralığında değer yalnız sol-üst ana hücreden okunur; diğer hücreler `NULL` kalır, kaynak adresi `raw.__merged__[kolon]` altında saklanır ve aralığa değen satırlar insan kararı olmadan domain'e yazılmaz (`merged_cell` incelemesi; zorunlu kolonda diğer hücre boş sayıldığı için `missing_required_field` ile reddedilir).

### 5.4 Mac Excel `date1904` Seri Tarih Kalkanı (`DATE1904-GUARD`)
- Mac Excel'de `1904` tarih sistemiyle kaydedilmiş çalışma kitaplarında (`wb.properties.date1904 === true`), sayısal seri tarih hücreleri `1900` epoch'una göre `1.462` gün eksik görünür (`44894` serisi `2026-11-30` yerine yanlışlıkla `2022-11-29` okunurdu).
- `values.ts` (`EXCEL_DATE1904_OFFSET_DAYS = 1462`) ve `parser.ts`, `date1904 === true` olduğunda sayısal `date` ve `month` serilerine otomatik `+1.462` gün uygular; ExcelJS'in zaten dönüştürdüğü OOXML `Date` nesneleri ise çift kaydırılmaz.

### 5.5 Başlık Normalizasyonu ve Türkçe `I/ı` Koruması
- Yalnız açıkça tanımlanmış Türkçe başlıklar, kanonik anahtarlar ve `aliases` listesi kabul edilir (`tr-TR` ve ASCII tam eşleşme kontrolüyle `EXTERNAL_ID` / `PARA_BIRIMI` / `ACTIVE` büyük-küçük harf sapmaları önlenir). Tanınmayan sütun `unknown_header` uyarısı açar ve `raw.__unknown__` içinde saklanır.

---

## 6. Kimlik Zinciri, Çapraz-Kanal Koruması ve Eşzamanlılık

1. **İşlem Kapsamlı Danışma Kilidi:** `pg_advisory_xact_lock(hashtext(tablo), hashtext(external_id))` altında `import_external_keys` okunur; iki eşzamanlı onay aynı `external_id` için kopya üretemez (`pnpm import:concurrency:v2` — 18/18 kontrol).
2. **Bağlama Değişmezi ve Bayat Bağ Fail-Closed:** `(entity_table, external_id)` tek bir `entity_id`'ye aittir (`EXTERNAL_KEY_BINDING_CONFLICT`). Hedef kayıt silinmişse import sessizce yeni kayıt açmaz; `STALE_EXTERNAL_KEY_BINDING` ile tüm transaction'ı geri alır.
3. **Dosya-Yerel Üst Kayıt Kabulü (`blocked_by_parent`):** Üst satır (`03_KREDILER`, `06_BANKA_HESAPLARI`, `11_PROJELER`) bu dosyada reddedildiyse veya incelemedeyse alt satırlar `blocked_by_parent` olur ve yazılmaz.
4. **Çapraz-Kanal Tekilleştirme ve İmmutability Kalkanı (`CSG-01`, `CSG-02`, `CSG-04`):**
   - `07_BANKA_HAREKETLERI` `cross_channel_dedupe_hash` (`xch:...`) üreterek MT940 / `camt.053` / Paraşüt hareketleriyle çift kaydı önler.
   - `08_FATURALAR` Paraşüt/UBL kaynaklı kesinleşmiş (`status <> 'draft'`) faturayla tutar/tarih çelişkisi yaşadığında tüm dosyayı düşürmek yerine mevcut kaydı korur (`Flag, Never Mutate`) ve `cross_source_invoice_conflict` incelemesi açar.
   - Aktif tüzel kişilik (`legal_entity_id`) tüm çekirdek yazıcılara bağlanarak `0122` `RESTRICTIVE` RLS altında tam izolasyon sağlar.

---

## 7. Tarayıcı Akışı: Senkron / Asenkron Önizleme → SHA-256 Kilitli Onay → İçeri Alım Makbuzu ve Yeniden Hesaplama

1. **Şablon İndirme (`/data/imports/v2/template`):** `finance_operator`, `finance_manager` ve `admin` rollerine açıktır (`viewer` ve `finance_approver` → `403`). Her indirmede deterministik ZIP zaman damgasıyla aynı `X-Template-SHA256` özetini üretir.
2. **Senkron (`ÖNİZLE`) ve Asenkron (`ARKA PLANDA ÇÖZÜMLE (ASYNC)`) Kuru-Çalıştırma:**
   - Senkron `previewV2Action` veya `POST /api/imports/v2/async` (`excel_import` kuyruğu + `GET ?jobId=` canlı takip + `DELETE` iptal + `reapStuckImportPreviewJobs` çökme kurtarması) veritabanına **hiçbir finansal kayıt yazmadan** `PreviewReport` üretir.
   - `SECONDARY_WRITE_TABLES` (`15_MALIYET → cost_models`, `06_BANKA_HESAPLARI → cash_accounts` vb.) yetki kontrolü daha önizlemede çalışır; `finance_operator` yetki dışı referans sekmesi yüklediğinde `FORBIDDEN_SHEETS` uyarısını onaydan önce görür.
3. **SHA-256 Kilitli Tek-İşlem Onayı (`ONAYLA VE İÇE AKTAR`):**
   - `confirmV2Action`, önizlemedeki `expectedSha256` ile yüklenen dosyanın `SHA-256` özetini karşılaştırır; farklıysa veritabanına gitmeden `SHA_MISMATCH` döndürür.
   - Onaylanan veri tek PostgreSQL transaction'ında (`source_workbooks` → `source_sheets` → `import_rows` → `mapping_reviews` → domain tabloları → `import_external_keys` → `audit_logs`) yazılır.
4. **İçeri Alım Makbuzu (`v2-import-result`), 3 Tıklama Erişimi ve Türev Yeniden Hesaplama (`F2.8`):**
   - **Sıfır Sessiz Satır Kaybı (`verifyZeroSilentRowLoss`):** `rowsStaged === rowsMapped + rowsNeedsReview + rowsRejected + rowsBlockedByParent + rowsStagedOnly` eşitliği ve `verifyPreviewCommitParity` (Önizleme ↔ Commit paritesi) makbuzda açıkça doğrulanır.
   - **`CSG-05` Veri Kesiti (`asOfRange`):** Yüklenen çalışma kitabındaki tarih ve dönem aralığı (`minDate → maxDate`, dönem sayısı) makbuz başlığında gösterilir.
   - **Etkilenen Ekranlar & Kaynak Kısayolları (`<= 3` Tıklama):** Değişen tablolara göre ilgili KPI ekranları (`/payments`, `/payments/items`, `/cashflow`, `/finance`, `/finance/bank`, `/finance/invoices`, `/finance/ledger`, `/production`, `/production/costs`, `/production/profitability`, `/production/roi`, `/`) ve her kaynak sekme (`/data/imports/[workbookId]/sheets/[sheetId]`) doğrudan tıklanabilir kısayol olarak listelenir.
   - **5 Adımlı Türev Yeniden Hesaplama ve Otomatik Worker Kurtarması (`recompute-receipt.ts`):**
     1. `payments` değiştiyse → güncellenen şablonların üretilmiş açık örnek senkronu (`syncUpdatedGeneratedPaymentInstances`) + `ensureWindow` (`24` ay vade/risk penceresi),
     2. `cashflow_months` / `cashflow_lines` değiştiyse → `validateContinuity`,
     3. `invoices` / `checks` / `loans` / `loan_installments` / `bank_transactions` / `bank_accounts` / `cash_accounts` değiştiyse → `rebuildOrSyncManagementLedger`,
     4. `production_parts` / `cost_model_items` değiştiyse → `recalculateActivePartProfitability`,
     5. Her durumda → `refreshMetricSnapshots`.
     - Bu türev adımlardan herhangi biri geçici bağlantı/zaman aşımı hatası verirse ana V2 import geri alınmaz; hata sessizce yutulmak yerine `enqueueJob("read_model_refresh", ...)` ile `background_jobs` kuyruğuna kurtarma işi bırakılır, makbuzda hangi adımın tamamlandığı (`TAMAMLANDI`) ve hangisinin işçi kuyruğunda beklediği (`İŞÇİ KUYRUĞUNDA` + `jobId` + hata mesajı) gösterilir. Arka plan işçisi tekrar çalıştığında yarım kalan türev hesaplama idempotent olarak tamamlanır.

---

## 8. Kapanan Boşluklar ve Sonraki Fazlara Devredilen Sınırlar

### F2 Fazında Kapatılan Eski Bekleyen Maddeler
- **`15_MALIYET` domain eşlemesi (`F2.6`):** `cost_model_items` + 14 sınıflı kategori sözlüğü + `cost_models` rollup + kursuz döviz kalkanı + otomatik parça kârlılığı ile kapatıldı.
- **`16_MAKINE_ROI` yıllık snapshot köprüsü (`F2.7`):** Atomik `machine_assets` + `machine_roi_snapshots` (`12` ay tam yıl / kısmi yıl / eksik veri ayrımı) ile kapatıldı.
- **Şablon indirme ucu, senkron/asenkron önizleme ekranı, SHA-256 kilitli onay ve makbuz/yeniden hesaplama zinciri (`F2.1`–`F2.3`, `F2.8`):** Uçtan uca tarayıcı ve harcanabilir PG16 kapılarıyla kapatıldı.
- **Çek, kredi, maliyet ve ROI çoklu para birimi güvenliği (`F2.4`–`F2.7`):** TCMB kurlu `big.js` dönüşümü ve kursuz döviz kalkanıyla (`0` adet `1:1` döviz toplama sızıntısı) kapatıldı.

### Sonraki Fazlarda (`F3`–`F9`) Ele Alınacak Açık Sınırlar
- **`pending_resolution` (`11` `not_persisted` kolon):** Yukarıda §2.1 altında listelenen 11 alan veritabanı şemasında ayrı kolon açılana kadar `import_rows.row_json` içinde kayıpsız ham kanıt olarak tutulur.
- **Alt akış rapor/senaryo döviz yüzeyleri (`F3.5`, `F5.4`, `F6.1`–`F6.3`):** Senaryo, CFO raporu ve brifing paketlerindeki ek döviz konsolidasyon yüzeyleri ilgili domain fazlarında **kapatıldı** (0121..0126 şema serisi + `golden-end-to-end-cfo-suite`).
- **Windows Görev Zamanlayıcısı (`F6.5` / `F9.1`):** `MAS-Background-Worker` (`pnpm ops:worker:schedule install --apply`, Yönetici PowerShell / S4U) zamanlayıcı sözleşmesi `F9.1` ve `F9.3`'te doğrulandı; canlı host aktivasyonu Faz F9 fiziksel operatör kapısında ([F9.4-operations-handbook-and-f9-gate.md](release-evidence/pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.md)) izlenir.
- **Güncel Şema Paritesi (`0126`):** `126 / 0126` kanonik şema (`fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620`, `132` RLS tablo, `91` `security_invoker` görünüm) üzerinde V2 `17` sekme / `200` kolon (`56` direct, `2` read_from_source, `131` supported_optional, `11` pending_resolution) sözleşmesi değişmezdir.

Doğrulama kapıları: `pnpm import:template:v2`, `pnpm import:enum-parity:v2`, `pnpm import:e2e:v2`, `pnpm import:currency-safety:v2`, `pnpm import:concurrency:v2`.
