# F1 Faz Kapısı — Bağımsız CFO QA Sıfırdan Yeniden Hesaplama ve Kaynak Eşiği İmzası

- **Faz Kapısı / Kart:** `F1 Faz Kapısı` · `F1.2-QA` *(Bağımsız CFO QA Denetçisi — İzole Oturum)*
- **Başlangıç Entegrasyon SHA (`base_sha`):** `b777c04e31145d600aeb2ef333e6604601f8b05b` (`release/production-readiness-2026-11-28`)
- **Denetlenen F1 Teslimatları:**
  - `F1.1` (`64cdd69e...`) — `docs/release-evidence/pr-2026-11-28/F1.1-real-workbook-audit.{json,md}`
  - `F1.2` (`b777c04e...`) — `tests/fixtures/pr-golden/{generator,oracle,golden-oracle.test}.ts` & `F1.2-fixtures-and-oracle.{json,md}`
  - `F1.3` (`4f672752...`) — `docs/release-evidence/pr-2026-11-28/F1.3-source-authority-contract.{json,md}` & `tests/contracts/source-authority-contract.test.ts`
  - `F1.4` (`0c54bf91...`) — `scripts/ops/verify-financial-source-readiness.ts` & `F1.4-reconciliation-readiness.{json,md}`
- **Sabit Kesim Zamanı (`CUTOFF_TIMESTAMP_ISO`):** `2026-11-28T09:00:00+03:00` (`CUTOFF_DATE_ISTANBUL = "2026-11-28"`)
- **Veri Sınıfı (`data_class`):** `DISPOSABLE_SYNTHETIC` (`mas_radar_dev` bağlantısı kurulmamış ve `pnpm install` çalıştırılmamıştır)
- **Makinece Okunabilir Kayıt:** `docs/release-evidence/pr-2026-11-28/F1-phase-gate-cfo-qa-signoff.json`
- **Kalıcı Bağımsız QA Test Süiti:** `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts`
- **F1 Faz Kapısı Kararı:** **`PASS`**
  - **Sentetik ve İmplementasyon Hattı (`F2`..`F9`):** **`PASS / UNBLOCKED`**
  - **Gerçek Veri Kabul Hattı (`F10.2`):** **`BLOCKED` (`G-07` & `F14-TASK-01..12` — Finans Sorumlusu / CFO dış resmi belgeleri bekliyor; Master Plan §4 `F1.1` & `F1.4` kuralına tam uygun)**

---

## 1. Rol Ayrımı ve İkinci Matematik Yöntemi Bağımsızlık Kanıtı (Plan §2, §3 & Uygulama Emri #2)

1. **Tam Rol Ayrımı:** `F1.2` fikstür/oracle yazarı (`subagent-F1-2-Fixture-Author`) ile bu denetimi yürüten `F1.2-QA` oturumu (`subagent-F1-2-CFO-QA`) birbirinden izole iki ayrı oturumdur.
2. **Sıfır `oracle.ts` Fonksiyon Çağrısı & Sıfır `big.js` Bağımlılığı:**
   - `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts` içinde `oracle.ts` altındaki hiçbir `ora*` fonksiyonu (`oraConsolidateCurrencies`, `oraRolling13WeekChain`, `oraCapacityAndUnitCost` vb.) **import edilmez ve çağrılmaz** (statik kaynak kodu öz-denetimi ile her koşuda zorlanır).
   - `oracle.ts` yazarının kullandığı `big.js` kütüphanesi yerine ikinci ve tamamen bağımsız bir matematik motoru olarak yerel ECMAScript **`BigInt` tam sayı kuruş (`1 TRY = 100 kuruş`) ve baz-puan (`1,0000 = 10.000 pip4`) Round Half-Up** aritmetiği yazılmıştır.
3. **Ham Kaynaklardan Sıfırdan Okuma:**
   - `.xlsx` çalışma kitapları doğrudan `ExcelJS` ve ham ZIP/OOXML (`node:zlib#inflateRawSync` ile `xl/workbook.xml`) üzerinden hücre hücre okunmuştur.
   - Banka ekstreleri (`MT940`, `CAMT.053` XML, `CSV`, `XLSX`) ve SMMM yasal mizanları (`exactMatch` ve `discrepancyVariant` × `XLSX/CSV/XML`) `src/lib/**` ayrıştırıcıları çağrılmadan test dosyasındaki bağımsız ayrıştırıcılarla çözümlenmiştir.

---

## 2. Tespit Edilen ve Düzeltilen Kusurlar (`generator.ts` & `oracle.ts`)

Bağımsız denetim sırasında mevcut 16 deterministik SHA-256 özetinin **hiçbirini bozmadan** iki gerçek kenar durum / sözleşme kusuru tespit edilmiş ve cerrahi olarak düzeltilmiştir:

| Kusur ID | Dosya & Sembol | Tespit Edilen Kusur (Kök Neden ve Sözleşme İhlali) | Uygulanan Cerrahi Düzeltme & Regresyon Kanıtı |
|---|---|---|---|
| **`DEFECT-F12QA-01`** | `tests/fixtures/pr-golden/oracle.ts` · `oraConsolidateCurrencies` | `b.hasItems = true` ataması `if (it.amount === null)` kontrolünden önce yapıldığı ve `if (!raw.hasItems \|\| raw.sum.eq(0))` kısayolu TCMB kur kontrolünden önce çalıştığı için: **(a)** bir döviz kovasındaki tüm kalemler `null` olduğunda (`[{ amount: null, currency: "USD" }]`, kur yok `{}`) `tryEquivalent = 0` ve `consolidatedTry = 0` dönerek **`G02` (`BLANK != ZERO`) kuralını delmekteydi**; **(b)** kursuz yabancı para biriminde birbirini sıfırlayan hareketler (`+100 USD` ve `-100 USD`, kur yok `{}`) bulunduğunda kur eksikliği (`missingFxCurrencies: ["USD"]`) atlanmaktaydı. | Her döviz kovasında `knownCount` sayacı ayrıştırıldı. `knownCount === 0` iken `tryEquivalent = null` zorunlu kılındı; yabancı para birimlerinde `knownCount > 0` iken toplam `0` olsa dahi önce kur geçerliliği denetlenerek kur yoksa `missingFxCurrencies` ve `consolidatedTry = null` döndürüldü; tüm kalemler `null` iken `consolidatedTry = null` korundu (`cfo-qa-independent-recalc.test.ts` G06 regresyon testiyle doğrulandı). |
| **`DEFECT-F12QA-02`** | `tests/fixtures/pr-golden/generator.ts` & `oracle.ts` · `DATE1904-GUARD` | `F1.1-real-workbook-audit.md` §1.2 (satır 42), Mac Excel `date1904="true"` çalışma kitaplarında sayısal tarih serilerinin **`1.462` gün (`4 yıl + 1 gün`)** kayma riskini belgeleyerek `F1.2` kenar durum paketine `date1904="true"` kontrolü eklenmesini zorunlu kılmış; ancak paralel dal zamanlaması nedeniyle `generator.ts` ve `oracle.ts` içinde bu fikstür eksik kalmıştır. | Mevcut hiçbir kanonik dosyanın SHA-256 özetini değiştirmeden `generator.ts` sonuna `buildDate1904V2WorkbookBuffer()` (`wb.properties.date1904 = true`, `44894` sayısal seri ve OOXML `Date` hücreli V2 kitabı) ve `oracle.ts` içine `EXCEL_DATE1904_OFFSET_DAYS = 1462`, `oraExcelSerialToIso` ve `GOLDEN_PR_ORACLE.date1904Workbook` eklendi. Ayrıca mevcut V2 `parser.ts`/`values.ts` katmanının `date1904=true` kitabındaki sayısal `44894` serisini `2026-11-30` yerine `2022-11-29` (`-1.462` gün) okuduğu kanıtlanarak `F2.1` kartına `DATE1904-GUARD` kabul kriteri olarak devredildi. |

---

## 3. Ham Hücrelerden Sıfırdan `BigInt` Kuruş Yeniden Hesaplama Özeti (`Ek B G01..G12`, Banka & Mizan)

| Kapsam / Vaka | Ham Kaynak Hücre / Satır | Bağımsız `BigInt` Kuruş / `pip4` Hesabı | `oracle.ts` Beklentisi | Sonuç |
|---|---|---|---|---|
| **Kesim Zamanı** | `00_README!B3`, `06`/`07`/`13`, `MT940`, `CAMT.053`, `Mizan`, `TCMB` | Tüm kaynaklarda `"2026-11-28T09:00:00+03:00"` / `"2026-11-28"` | `"2026-11-28T09:00:00+03:00"` | **PASS** |
| **`G01` · Tekrar & Çatışma** | `17` V2 sekmesi (`55` satır) vs `MutatedReplay` | `52` hazır + `3` inceleme; fark yalnız `PR-ODM-G03-30K` (`+350.000` kr) ve `PR-FTR-G05-10K` (`+200.000` kr) | `52` kayıt (`0` kopya); `+3.500,00` ve `+2.000,00 TRY` | **PASS** |
| **`G02` · `NULL` vs `0`** | `01_ODEMELER` & `05_NAKIT_AKISI` (`PR-ODM-G02-NULL`, `PR-ODM-G02-ZERO`) | `knownSum = 0` kr (`knownCount = 1`, `explicitZero = 1`), `unknown = 1`; CSV SHA-256 `bc510d8e...` | `0,00 TRY`, `missing = 1`, `bc510d8e...` | **PASS** |
| **`G03` · Kısmi Ödeme** | `01_ODEMELER` (`3.000.000` kr) − `07_BANKA` (`1.200.000` kr) | Kalan `1.800.000` kr (`18.000,00 TRY`); ters kayıtta `3.000.000` kr; iptalde aktif yük `0` kr | `18.000,00 TRY` (`partial`), ters `30.000,00`, iptal `0` | **PASS** |
| **`G04` · 13H Zincir & `FIN-03`** | `06_BANKA` (`10.000.000` kr & `NULL`) + `05_NAKIT` (`+3M - 1,2M`) | `10.000.000 + 3.000.000 - 1.200.000 = 11.800.000` kr (`118.000,00 TRY`); `NULL` açılışta `null` | H1 kapanış = H2 açılış = `118.000,00 TRY`; eksik açılış `null` | **PASS** |
| **`G05` · Tahsis & Aging** | `08_FATURALAR` (`2.000.000 + 1.000.000` kr) ← `07_BANKA` (`2.400.000` kr) | Tahsis `2.000.000 + 400.000`; kalan `0 + 600.000 = 600.000` kr (`current`); ters tahsiste `3.000.000` kr | Kalan `6.000,00 TRY`, ters `30.000,00 TRY` | **PASS** |
| **`G06` · Çoklu Döviz** | `06_BANKA` (`20.000` kr TRY + `10.000` ct USD) & `13_FX` (`GBP` kursuz) | Kur varken `20.000 + (10.000 × 300.000 / 10.000) = 320.000` kr (`3.200,00 TRY`); kur yokken `consolidatedTry = null` | `3.200,00 TRY`; kursuz `200 TRY` + `100 USD` ayrı, `null` | **PASS** |
| **`G07` · Saat & Tatil** | `20:59Z` vs `21:01Z` UTC (`+03:00`); `vade_gunu=31`; `2026-10-29` | `2026-11-27` vs `2026-11-28`; `2026-02-28` / `2026-03-31` / `2028-02-29`; VUK 18 -> `2026-10-30`; kapalı dönem kilidi | Birebir eşleşti | **PASS** |
| **`G08` · Kapasite & TL/dk** | `14_KAPASITE` (`30×10 + 10×15 = 450 dk`) & `15_MALIYET` (`900.000` kr / `600 dk`) | Doluluk `450 × 10.000 / 600 = 7.500` bps (`%75,00`); birim maliyet `150.000` pip4 (`15,0000 TRY/dk`); mesaili `133.333` pip4 | `%75`, `15 TRY/dk`, `13,3333 TRY/dk`, `mesaili_iyilestiriyor` | **PASS** |
| **`G09` · Makine ROI** | `16_MAKINE_ROI` (`12.000.000` kr yatırım, `12 × (500k - 300k) = 2.400.000` kr) | ROI `2.400.000 × 10.000 / 12.000.000 = 2.000` bps (`%20,00`); geri ödeme `500` (`5,00` yıl); eksik ay/kısmi yıl `null` | `%20`, `5,00` yıl; eksik ay & `<12` ay `null` | **PASS** |
| **`G10` · Fiş & Storno** | `07_BANKA` (`PR-HRK-G10-JE`: `500.000` kr) + `770` / `102.01` storno | Orijinal `500.000 B = 500.000 A`; birleşik `1.000.000 B = 1.000.000 A`; net hesap bakiyeleri `0` kr | Borç=Alacak=`5.000`, storno net `0,00 TRY`, `2` fiş | **PASS** |
| **`G11` & `G12`** | `58 > 45` gün filigran, `0` çift iş, izole restore paritesi | `52` domain satırı, `13.700.000` kr banka, `103.520.000` kr mizan, aynı disk `false` | Birebir eşleşti | **PASS** |
| **Banka 4 Format** | `MT940`, `CAMT.053` XML, `CSV`, `XLSX` (`TR**...0101`, MOD-97 geçerli) | `10.000.000 + 3.000.000 - 1.200.000 + 2.400.000 - 500.000 = 13.700.000` kr (`137.000,00 TRY`) | 4 format birbirine ve `stated_balance` değerine eşit | **PASS** |
| **SMMM Mizan (`2×3`)** | `exactMatch` & `discrepancyVariant` (`XLSX`, `CSV`, `XML` — `19` yaprak) | Tam: `103.520.000 = 103.520.000` kr; Farklı: `98.005.000 = 98.005.000` kr; grup farkları `102:-150`, `120:-10.000`, `103:-45.000`, `320:+45.000` TRY (tüm yapraklar net `0` kr) | Birebir eşleşti | **PASS** |
| **`DATE1904-GUARD`** | `xl/workbook.xml` `date1904="true"` (`44894` vs `46356` seri) | `(1904-01-01 - 1899-12-30) = 1.462` gün; `44894` Mac = `2026-11-30`, 1900 epoch altında `2022-11-29` | `1.462` gün fark kanıtlandı (`F2.1` koruma girdisi) | **PASS** |

---

## 4. F1 Faz Kapısı — Zorunlu ve Koşullu Kaynak Kabul Eşiği & Somut Test Dosyaları Matrisi

| Kaynak Kanalı | Sınıf (`F0.4` / `F1.3`) | Açık Kabul Eşiği (`F1.3` & `F1.4`) | Doğrulanan Somut Test Dosyaları | Kapı Durumu |
|---|---|---|---|---|
| **1. İş Kitabı V2 (`17` sekme / `200` kolon) & Legacy** | `mandatory_core` | `valid_workbook_imports` yaş `<= 45` gün; `_MAS_META` `schema_version = 2`; `expectedSha256` önizleme=onay kilidi; `06,09,10,11,14,16` referans sekmeleri yalnız `finance_manager`/`admin`; açık/reddedilmiş engelleyici `mapping_reviews = 0`; `0` sessiz satır kaybı. | `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts`, `tests/fixtures/pr-golden/golden-oracle.test.ts`, `src/lib/importers/v2/parser.test.ts`, `src/lib/importers/v2/mapper.test.ts`, `src/lib/importers/extractors.test.ts` | **PASS** |
| **2. `FIN-03` Açılış Bakiyesi & 4-Göz Onayı** | `mandatory_core` | Aktif tüm `cash_accounts` için `opening_balance IS NOT NULL` (`BLANK != ZERO`; eksikse serbest kasa ve 13H kapanış `null`); sıfır dışı açılışta `TDHP 100/102 ↔ 500.99` `posted` fiş; tüm `bank_account` hesaplarda MOD-97 + 4-göz `approved` IBAN; `>= 2` aktif onaycıda mutlak `maker <> checker`. | `tests/financial/view-math-and-fin03.test.ts`, `tests/financial/unknown-zero-source-integrity.test.ts`, `tests/security/v2-rls-maker-checker.test.ts`, `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts` | **PASS** |
| **3. Resmi Banka Ekstresi (`MT940`, `camt.053`, CSV/XLSX)** | `mandatory_core` | Günlük / `T+1` iş günü (`max_age_days <= 1`); `stated_minus_derived == 0,00 TRY`; `UNIQUE(bank_account_id, dedupe_hash)` + `cross_channel_dedupe_hash` (`xch:...`); `txn_date` ve `value_date` ayrımı; `unmatched + suggested = 0`. | `src/lib/importers/bank-formats/mt940-camt053-parasut.test.ts`, `tests/importers/statement-mt940-camt053-and-financing.test.ts`, `src/lib/bank/rules.test.ts`, `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts` | **PASS** |
| **4. TCMB Resmi Döviz Kuru** | `mandatory_core` | İş günlerinde günlük bülten, tatilde `<= 7` gün resmi arşiv (`bulletinDate` korunur); `fx_rate_snapshots` append-only (`0066`); kur yoksa asla `1:1` toplanmaz (`tryEquivalent = null`, `missingFxCurrencies`, `provisional_fx -> posted`). | `src/lib/fx/rules.test.ts`, `tests/financial/currency-policy-tier2.test.ts`, `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts` | **PASS** |
| **5. SMMM Yasal Mizanı** | `period_close_mandatory` | Dönem sonu kapanışında zorunlu (`max_age_days <= 35`, `as_of_date` kesiti); yalnız yaprak hesap (`is_leaf = true`) toplamı ve `total_debit_try == total_credit_try`; `Flag, Never Mutate` (`0` otomatik plug fişi); 12 kök nedenli mutabakat + append-only `reconciliation_signoffs`. | `tests/financial/statutory-mizan-bridge.test.ts`, `tests/financial/management-ledger-tdhp.test.ts`, `tests/contracts/source-authority-contract.test.ts`, `tests/fixtures/pr-golden/cfo-qa-independent-recalc.test.ts` | **PASS** |
| **6. Paraşüt API v4 & GİB UBL-TR** | `conditional_complementary` | `max_age_days <= 1` (kapalı sağlayıcıda veri yaşı görünür + manuel V2/ekstre hattı devrede); `TRL/TL -> TRY`, `estimate` dışlama, satırsız fişte `BLANK != ZERO`; `S-10` bilinmeyen cari karantinası (`integration_staged_parties`). | `tests/integrations/parasut-v4-and-hybrid-bank.test.ts`, `src/lib/integrations/einvoice/ubl-tr-parser.test.ts`, `tests/contracts/source-authority-contract.test.ts` | **PASS** |

---

## 5. Çalıştırılan Doğrulama Kapıları (`ALL PASS`)

- **`eslint`:** `0` hata, `0` uyarı (`exit = 0`)
- **`tsc --noEmit`:** `0` tip hatası (`exit = 0`, `ES2017` uyumlu)
- **`vitest run` (F1 Paketi):** `3 / 3` dosya, **`71 / 71` test PASS** (`21` `cfo-qa-independent-recalc` + `45` `golden-oracle` + `5` `source-authority-contract`, `exit = 0`)
- **`vitest run` (Tam Depo Regresyonu):** `175` geçen dosya (`6` DB-koşullu skip), **`3.192` geçen test, `0` hata** (`exit = 0`)
- **`verify-secret-exposure.ts` (`.gitleaks.toml`):** Öz-test `8/8` pozitif, `5/5` negatif kontrol PASS, **`0` sızıntı / ham IBAN bulgusu** (`exit = 0`)
- **`boundary-verify.ts`:** `8/8` mimari ağ/sınır/salt-okunur entegrasyon kontrolü **`ALL PASS`** (`exit = 0`)
