# MAS Nakit Radar — Üretime Hazırlık ve Uygulama Planı

**28 Kasım 2026 · Hedef depo:** `aydinogluomer-sys/Mas-Saas`  
**İnceleme referansı:** `master @ 6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58`  
**Teslim biçimi:** Fazlar → kısa feature görevleri → ayrı subagent oturumları → ölçülebilir kabul kanıtı.

## 1. Hedef ve bitiş koşulu

MAS'ın yetkili operatörü gerçek iş kitabını yükler. Uygulama neyi tanıdığını, hangi satırın onay beklediğini ve hangi finansal kaynağın ayrıca gerektiğini gösterir. Onaylanan veriler doğru kimliklere bağlı olarak kaydedilir. Ödeme radarı, nakit tahmini, hazine, finansman, yönetim defteri, üretim, senaryolar, grafikler, dışa aktarımlar ve arka plan işleri aynı onaylı veri kesitini kullanır. Her önemli tutarın kaynağı, iş kuralı ve veri tarihi izlenebilir. Günlük kullanım, hata sonrası kurtarma ve ikinci operatöre devir prova edilir.

Bir çalışma kitabında banka açılış bakiyesi, gerçek ekstre, güncel kur, SMMM mizanı veya yetkili entegrasyon kaydı yoksa bu veri ayrıca sağlanır. Arayüz hangi kararın neden engellendiğini söyler, ilgili ekrana yönlendirir ve kaynak geldiğinde durumu günceller. Sentetik başarı bağımsız bir kabul adımıdır. Gerçek veriyle kabul ve gerçek Windows kurulumuyla operasyon kabulü kendi kanıtlarını gerektirir.

**Kapsam:** Tek şirketlik yerel Windows/PostgreSQL 16 CFO aracı, mevcut iç şirket/birim yetki ayrımı, mevcut repo özellikleri ve bunların çalışmasını sağlayan veri/operasyon katmanları. Ürün sınırları gereği ödeme paketi oluşturulur, banka ödeme emrinin icrası ayrıca yetkili operatörün sorumluluğundadır. SMMM mizanı ile yönetim defteri arasında mutabakat yapılır. Mevcut manuel ve hazır bağlantı yolları korunur. Yeni müşteri SaaS ürünü, abonelik veya pazarlama çalışması bu planın kapsamına girmez.

### Kanıt ve başlangıç durumu

| Durum | Kanıt | Planın sonucu |
|---|---|---|
| CI | [28 Kasım CI](https://github.com/aydinogluomer-sys/Mas-Saas/actions/runs/46107551790) başarılı. [V2 release kararı](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/docs/remediation/release-verdict.json) önceki ürün SHA'sında 8/8 iş, 14/15 release kapısı ve NO-GO kaydediyor. | Bu kanıtı başlangıç olarak al. Yeni adayın SHA'sı için yenile. |
| Görünürlük | GitHub meta verisi inceleme sırasında public ve master/main korumasızdı. Dallar aynı SHA'yı gösteriyordu. README özel görünürlük bekliyor. | F0.3 güncel durumu teyit eder, sahip kararı ve CI erişimiyle kapatır. |
| Veri ve felaket kurtarma | 20 Kasım kanıtı 126 günlük son geçerli aktarım, 6 boş açılış bakiyesi, 0 banka hareketi, 2 olası mükerrer çek kümesi, 1 tarihî onay uyarısı ve bağlı olmayan bağımsız yedek hedefi kaydediyor. | Rakamlar tarihsel ölçümdür. F1 ve F9 yeniden ölçer. F10 yalnız gerçek kanıtla GO verebilir. |
| İçe aktarım | [V2 sözleşmesi](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/docs/standard-import-v2.md) 16 sekme, 187 kolon, TRY dışı çek/kredi incelemesi ve maliyet/ROI eşleme boşlukları belgeliyor. Kaynak ağacında V2 sayfası, şablon ve async önizleme uçları mevcut. | Belgedeki eski durum ifadelerini gerçek tarayıcı akışıyla karşılaştır. F2 maliyet, ROI ve para birimi sözleşmesini kapatır. |
| Şema ve envanter | Kaynak ağacında 125 SQL migration var. Son dosya adı `0125_perf_fk_covering_indexes.sql`; V2 durum metni başka bir 0125 adı veriyor. README 0115'te kalmış. Feature registry elle tutuluyor ve `import:v2:verify` referansının package.json'da karşılığı bulunmadı. | F0.2 ve F9.4 canlı ledger → dosya hash'i → kanıt → doküman zincirini doğrular. Migration geçmişinde sessiz değişiklik yapma. |

## 2. Ajan işletim modeli

**Orkestratör O-00** ürün kapsamı, görev kuyruğu, bağımlılıklar, ortak sözleşmeler ve entegrasyon commit'inden sorumludur. Her feature için aşağıda adı verilen uzman profiliyle **yeni bir subagent oturumu** açar. Aynı profil tekrar kullanılabilir, her feature yeni ajan kimliği ve temiz bağlam alır. Implementasyon ajanı aynı feature için bağımsız QA imzası vermez. Bir feature bir iş oturumuna sığmıyorsa iş mantığı, arayüz veya kanıt sınırından böl ve bir sonraki parçayı yeni ajana ver. O-00 tam sohbet geçmişini ileri taşımaz.

1. O-00 geçerli `AGENTS.md` ve ilgili alt yönergeleri okur. Ajan başlangıç SHA'sını ve yazma yetkili yolları görür. Her ajan izole worktree ve dal kullanır. Çok büyük repoyu her görev için ayrı klonlamak yerine ortak Git deposundan worktree açılır.
2. Ajan girdisi bu dosyanın tamamı yerine ilgili feature kartı, en fazla iki bağımlılık özeti, en güncel kararlar, gerekli kaynak yolları ve test veri sınıfıdır. Test loglarının özeti ve dosya yolu iletilir.
3. Ortak migration kuyruğu, lockfile, CI, ortak UI bileşenleri ve kabul fixture'larının her birinin tek yazarı bulunur. Domain ajanı migration taslağını ve doğrulama senaryosunu verir. DB ajanı numarayı ayırır, boş ve veri taşıyan kopyada doğrular. Aynı dosyada iki yazma işi açılmaz. Ortak API değişirse tüketiciler aynı kartta geçiş yapar veya geçici uyumluluk sözleşmesi alır.
4. Feature sonucunda küçük commit, değişen dosyalar, başarısızlık yolu, test, kanıt ve kalan işler teslim edilir. O-00 diff'i kontrol edip sırayla entegre eder. Bağımlı ajan, worktree üzerindeki geliştirme SHA'sını değil, entegre SHA'yı kullanır.
5. Ajan, bağlamı büyütmek yerine anlamlı bir durakta işi devreder. Çalışma hedefi tek kullanıcı yolculuğu veya tek veri sözleşmesidir. Yeni kusur ayrı kart açar. Sonuçlar `PASS / FAIL / BLOCKED / NOT_RUN` olarak yazılır. Dış kaynak engellerinde diğer bağımsız kartlar devam eder.
6. Test ortamları `DISPOSABLE_SYNTHETIC`, `DISPOSABLE_REDACTED_CLONE`, `REAL_READ_ONLY` ve `AUTHORIZED_HOST_OPERATION` olarak kayda geçer. Sentetik veri, test oturumu, test bildirimleri ve yük testi yalnız harcanabilir hedefte çalışır. Klon erişimi ve gerçek sistem işlemleri yetkili operatörle yürütülür. TestSprite kapsamına giren feature/fix için repo yönergelerindeki hedef, kimlik doğrulama ve kanıt adımları uygulanır. Finans verili yerel host dış test hizmetine açılmaz. Uygun test hedefi yoksa bu kontrolün durumu ayrı kaydedilir.

### Ajan devir paketi

```yaml
feature: F2.5
base_sha: <entegrasyon SHA>
scope: <tek hedef ve kullanıcı akışı>
upstream_contracts: [<dosya veya karar>]
write_paths: [<atanan dosya sınırları>]
data_class: DISPOSABLE_SYNTHETIC
status: PASS | FAIL | BLOCKED | NOT_RUN
result_commit: <SHA>
checks: [{command: <komut>, exit: <kod>, assertions: <sayı>, evidence: <yol>}]
negative_case: <beklenti ve ölçülen sonuç>
residuals: [<iş ID veya engel>]
rollback: <geri alma yöntemi ve veri etkisi>
next_input: <sonraki ajanın kullanacağı en fazla birkaç satır>
```

### Bağımlılık ve paralel çalışma

`F0 → F1 → F2 → {F3, F4, F5} → F6 → F7 → F8 → F10`. F4'ün hazine kısmı F3.4'ü, F5'in fiili maliyet kısmı F4.3'ü bekler. F7 bileşen taslağı erken başlayabilir, final ekran kabulü domain çıktılarını bekler. F9.1–F9.3 F0 sonrasında paralel açılır. F9.4 release adayıyla tamamlanır. F10 öncesi tüm zorunlu bloklar kapanır.

| Paralel şerit | Yazma sahibi | Çakışma çözümü |
|---|---|---|
| Import | Import ajanları, kart başına bir sahip | Ortak contract değişikliği F2.1 tarafından duyurulur. Sekme eşleme ve UI değişiklikleri ayrı dosyalarda yürür. |
| Finans | Banka, ödeme, nakit akışı, defter ajanları | Banka verisi ve ödeme olayları sürümlü sözleşmeyle paylaşılır. Şema sırayla birleştirilir. |
| Üretim | Üretim ajanları | Güvenilir maliyet girdisi için defter köprüsünün çıktı sözleşmesi kullanılır. |
| Arayüz | UX/erişilebilirlik ajanları | Domain işi tamamlanmış ekranlar paket paket ele alınır. Ortak bileşen yazarı F7.2'dir. |
| QA / operasyon | Ayrı doğrulama ajanları | QA fixture ve oracle sahipliği uygulama kodundan ayrıdır. Windows görevi kanıtı ile Linux CI ayrı tutulur. |

## 3. Her feature için ortak kabul

- Kullanıcı normal giriş noktasından başlar. Tam uç testte sayfa → action/API → rol/iş kuralı → transaction → kayıt ve audit → yeniden yüklenen ekran → grafik/rapor/dışa aktarım izlenir. Salt okuma özelliklerinde SQL/motor girdisi ile görüntülenen veri karşılaştırılır.
- Beklenen sonuç bir test oracle'ında bağımsız hesaplanır. Aynı motoru iki defa çağırmak mutabakat sayılmaz. Eski kayıtlar, boş ve eksik değer, tekrar, eşzamanlılık, zaman dilimi, yetki reddi ve hata sonrası devam senaryoları özelliğe göre dahil edilir.
- Para hesabı PostgreSQL `numeric` ve TS `big.js` prensiplerine uyar. Null ve sıfır, tahmin ve gerçekleşen, valör ve işlem günü, TRY ve döviz, geçici kur ve onaylı kur ayrı gösterilir. Grafik verisi, tablo ve dışa aktarım aynı filtre ve veri anını taşır. Grafik çiziminde gereken sayı dönüşümü hesaplama kaynağını değiştirmez.
- Veri yazan işlemlerde aktif şirket/birim, rol, kayıt durumu ve dönem kilidi doğrulanır. İptal, storno ve yeniden açma işlemleri iz bırakır. Yenileme ile işlem tekrar tetiklenirse idempotency davranışı sınanır.
- UI için loading, veri yok, kısmi veri, gecikmiş veri, yetki yok, hata ve kurtarma durumları ayrı kanıtlanır. Kullanıcı girdi kaybetmeden hatayı düzeltebilmeli. Yalnız tıklanabiliyor veya HTTP 200 dönüyor sonucu kabul edilmez.
- Geçerli repo komutları kullanılır. Entegrasyon kapılarında `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm boundary:verify`, `pnpm phase17:verify`, `pnpm phase18:verify`, `pnpm build` ve ilgili DB/Playwright kapıları koşulur. Test çıktısında hedef DB, SHA, ortam, tarih, komut, çıkış kodu ve sayısal sonuç bulunur.

## 4. Fazlar ve kısa feature görevleri

### F0 — Baz çizgisi ve iş kapsamı

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F0.1 · Repo envanteri | Ek A'daki sayfa ve API yollarını `src/lib/feature-registry.ts`, menü, server actions, SQL, iş planlayıcı, manifest, dışa aktarım ve entegrasyonlarla eşleştir. Route dışındaki yetenekleri de tanımla. | Her satırda özellik sahibi, veri kaynağı, birincil ekran, roller, fiilî test, kabul kartı ve durum. Her mevcut özellik ve görünür kontrol bir karta bağlanır. |
| F0.2 · Şema ve test altyapısı | `master`, lockfile, Node/pnpm, 0001–0125 migration dosyaları, runtime şema paritesi ve release kanıtı arasındaki farkları dondur. 0125 adı ve registry'deki komut farklarını izle. | Tek başlangıç manifesti, gerçek script listesi ve yanlış dokümantasyon kaydı. Boş DB migration ve en az bir veri taşıyan kopya için komutların çalıştırılacağı ortam çağrısı hazır. |
| F0.3 · Depo yönetişimi | Görünürlük, branch kuralları, public kanıt içeriği, erişim, CI kotası, ortam değişkenleri ve AI dış veri politikası için sahip kararı al. Zorunlu PR kontrol listesi, yetki ve geri alma kaydı oluştur. | Güncel görünürlük, koruma/ruleset ve zorunlu check kanıtı. Eski raporlar ile yeni kanıt dosyalarında hassas şirket verisi örneklerini yetkili sınırda tut. Açık karar varsa BLOCKED. |
| F0.4 · İş akışı ve karar kaydı | CFO, finans operatörü, onaylayan, yönetici için görevleri çıkar. Hangi kaynaklar zorunlu, hangileri koşullu, hangi tarih ufku ve para birimi kabul edilecek, hangi entegrasyonlar gerçekten kullanılacak belirle. | Onaylı kapsam matrisi. TRY dışı çek/kredi, maliyet dağıtımı, aylık/yıllık ROI, veri önceliği ve tek operatör istisnaları için açık karar veya atanmış bloke kaydı. |

**Faz kapısı:** Envanterde sahipsiz yetenek kalmaz. Mevcut kanıt, tarihsel bulgu ve yeni kabul ölçümü birbirine karışmaz.

### F1 — Excel ve bağımsız finansal kabul verisi

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F1.1 · Veri sorumlusu | Gerçek dosyayı yetkili ortamda salt okunur incele. Sekme/kolon, dönem, formül, tarih hücresi, para birimi, satır sayısı, dış anahtar ve kişisel veri sınıfını çıkar. | Maskelenmiş rapor, hash, Excel tarih sistemi, kolon sözlüğü, kabul edilmeyen biçimler. Gerçek dosya yoksa sentetik hat ilerler ve gerçek kabul BLOCKED kalır. |
| F1.2 · CFO QA ve fixture | V2 tam kapsam dosyası, legacy eşdeğeri, banka ekstresi, SMMM mizanı, kur ve üretim örneği üret. Saf örneklere beklenen DB satırı, tutar, grafik noktası ve rapor değerlerini ayrı oracle olarak yaz. | 16 sekme dolu kontrol; boş ve bozuk dosya; kısmi ödeme, mükerrer, USD/EUR, ay sonu, tatil, açılış eksiği, geri işleme ve çift aktarım örneği. |
| F1.3 · Kaynak sözleşmesi | Excel/Paraşüt/banka/SMMM/manuel onay için alan bazında kaynak otoritesi, tazelik ve çakışma politikası çıkar. Kimlik, dönem, para birimi, kapsam, son güncelleme ve provenance sözleşmesini tanımla. | Aynı hareket Excel ve entegrasyondan geldiğinde tek iş olayı. Kaynak çelişkisinde fark ve yetkili karar; tekrar koşuda veri artışı yok. |
| F1.4 · Mutabakat hazırlığı | Gerçek hostta yetkili salt okunur yeniden ölçüm için veri hazır oluş kontrolü hazırla. Çek seri incelemesi, geçmiş onay uyarısı ve banka hesap başlangıç mutabakatı için iş listesi oluştur. | Son geçerli import yaşı, eksik açılış, ekstre kapsaması, açık incelemeler ve kaynak sahipleri isimli görev olarak kayda girer. |

**Faz kapısı:** Fixture ve oracle başka bir ajan tarafından elle kontrol edilir. Her zorunlu kaynak için açık kabul eşiği ve test dosyası bulunur.

### F2 — İş kitabı yüklemeden motor girdisine

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F2.1 · Contract ve format | Legacy/V2 tespitini, V2 şablon üretimini ve `_MAS_META` kontrolünü doğrula. 187 kolon için doğrudan eşlenir, kaynaktan okunur, destekli opsiyonel veya çözüm bekliyor durumlarını kodla. | Başlık sırası değişikliği, Türkçe başlık, zorunlu alan, tarih, ondalık, formül önbelleği, boş/sıfır ve bozuk paket örnekleri doğru karar verir. İndirilen dosya tekrar yüklenebilir. |
| F2.2 · Upload ve async job | V2 yükleme, async önizleme, durum takibi, yeniden yükleme ve hata sonrası toparlanmayı gerçek tarayıcıdan bağla. Büyük dosya sınırlarını ve worker geri dönüşünü ölç. | Aynı isteğin tekrarı aynı işi gösterir. Worker durup kalkınca durum anlaşılır. Bozuk/limit üstü dosya yarım domain kaydı bırakmaz. |
| F2.3 · İnceleme ve commit | Satır/fark özeti, uyarı ve engel ayrımı, kaynak hücre bağlantısı, onay/ret, snapshot hash ve yetki kontrolü. Parent/child, eşzamanlı onay ve rollback yolunu doğrula. | Önizlemedeki sayı commit sonucu ve satır makbuzuyla eşleşir. Aynı external ID, farklı içerik ve eski önizleme için doğru davranış. Sayfa yenilenince bildirim, audit ve veriler korunur. |
| F2.4 · Ödeme, çek ve kredi eşleme | 01–04 sekmelerinin ödeme tanımı/taksit/vade, çek ve kredi/taksit bağları ile ilk dashboard sorgularına erişimini doğrula. TRY dışı politikayı F0.4 kararıyla uygula. | Kısmi, iptal, karşı taraf çakışması, taşan vade günü, eksik üst kayıt ve desteklenen para birimlerinin görünümü oracle ile aynı. |
| F2.5 · Nakit, banka, fatura ve boyutlar | 05–13 sekmelerinde nakit, banka hesap/hareket, fatura/sipariş, ürün/proje, bütçe ve FX bağlantılarını kur veya onar. | Her satır domain veya görünür inceleme durumuna gider. Boş hareket ve eksik açılış durumu ayrı, banka kimliği kararlı, fatura/proje ilişkisi izlenebilir. |
| F2.6 · Kapasite ve maliyet eşleme | 14–15 sekmelerinde miktar, süre, verim, satış fiyatı ve maliyet kategori/dönem/para birimini tüketen modelle bağla. Uzun maliyet tablosundan modele dönüşüm için versiyon, kategori sözlüğü ve çakışma kuralı tanımla. | Maliyet hazırlık katmanından hesaplamaya geçer. Bilinmeyen kategori incelemeye düşer. Kapasite grafiği, maliyet modeli, başabaş ve katkı payı yüklemeden sonra aynı girdileri gösterir. |
| F2.7 · Makine ROI eşleme | 16. sekmede makine kimliği, yatırım, gider, kullanım, dönem ve kaynak bağlantısı. Aylık girdiyi onaylı yöntemle yıllık snapshot'a bağla veya dönem bilgisini koruyan sürümlü model kur. | 12 ay ile kısmi yıl ayrılır. Aynı makine/dönem tekrar yüklenince kopya olmaz. Yıllık ROI ve nakit geri dönüş oracle ile aynı. Eksik aylar görünür. |
| F2.8 · İçeri alım makbuzu ve yeniden hesaplama | Import sonrası etkilenen hesaplamaları, cache invalidation ve worker zincirini listele. Makbuzda kabul/ret, etkilenen ekranlar, bekleyen hesaplama ve bağlantı hatası göster. | Kullanıcı ilk yüklemeden üç tıklama içinde ilgili KPI ve kaynak satıra erişir. Yeniden yükleme tutarları günceller. Yarım kalmış türev işler güvenle devam eder. |

**Faz kapısı:** `import:template:v2`, `import:enum-parity:v2`, `import:e2e:v2`, `import:currency-safety:v2`, `import:concurrency:v2` ve iki biçimin tarayıcıdan commit testi. V2 dokümanındaki “bekleyen” maddeleri ekran kanıtı ve alan matrisiyle güncelle. Sonuç ekranında sıfır sessiz satır kaybı.

### F3 — Ödeme, tahsilat ve hazine

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F3.1 · Ödeme radarı | Düzenli/tek seferlik, instance üretimi, beklenen/ödenen/kalan, tarih, arşiv/geri alma, geçmiş, eksik tutar ve takvim. | Excel'den gelen kalem 3 yüzeyde aynı. Kısmi ödeme kalanını değiştirir. İptal, vade kayması, kapalı dönem, tekrar ve hızlı art arda tıklama istenen kayıt etkisini verir. |
| F3.2 · Onay ve banka paketi | Hazırlayan/onaylayan ayrımı, eşikler, tek operatör gerekçesi, IBAN doğrulaması, simülasyon, ödeme koşusu ve pain.001/EFT çıktısı. | Yetki durum matrisi, çift onay ve stale update senaryosu. Çıktıdaki tutar/alıcı/kayıt sayısı onaylı koşuyla eşleşir. Yetkisiz export reddi. |
| F3.3 · Alacak ve tahsilat | Fatura ve cari, yaşlandırma, ödeme vadesi, tahsilat sözleri, kısmi tahsis, ters işlem, kalan tutar ve dönem görünümü. | Fatura–tahsis–banka bağı izlenebilir. Bir ödeme iki faturaya dağıtılır ve geri alınır. Aging, konsantrasyon ve CSV aynı tutarları verir. |
| F3.4 · Banka ve açılış | FIN-03, banka/kasa hesabı açılışı, MT940/camt.053 ve kullanılan Excel formatı, valör, manuel eşleştirme ve veri yenileme. | Bağımsız ekstre kontrol toplamı. Tekrarda çoğalma yok. Açılış eksikse net kasa bilinmiyor; onayla tamamlanınca dashboard, nakit ve defter aynı bazdan hesaplar. |
| F3.5 · Çek/senet ve finansman | Bordro ve vade yaşam döngüsü, tahsil/red/ciro/rücu, banka ve çek yoğunlaşması, kredi/taksit, limit/teminat ve DSCR/kovenant. | Fiziksel belge uyuşmazlığı incelemeye düşer. Taksit toplamı ve borç servisi, aylık ve haftalık görünümle mutabık. Limit ve eşik uyarıları doğrulanır. |
| F3.6 · Döviz ve vergi takvimi | FX kovaları, kur tarihi ve geçici değerleme, İstanbul gün sınırı, tatil takvimi ve vade kuralının kaynak sürümü. | Yıl sonu, tatil, ay sonu, kur yokluğu ve farklı para birimi testleri. Vergi takvimi iş kuralı güncel kaynak ve yetkili finans incelemesiyle kabul edilir. |

**Faz kapısı:** İş kitabındaki bir ödeme ve bir tahsilat baştan sona gezilir. Banka mutabakatı, muhasebe olayları, günlük radar ve rapor aynı iş olayını kullanır.

### F4 — Likidite, yönetim defteri, mutabakat

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F4.1 · 13 hafta | Açılış bakiyesi, gerçekleşen/beklenen giriş-çıkış, vergi/SGK, tatil, kur/vade sapması, varyans snapshot. | Her hafta açılış + doğrulanmış net hareket = kapanış. Son kapanış sonraki haftayla bağlı. Bilinmeyen kalem etkisi, tablo ve grafikte ayrı. |
| F4.2 · Aylık, bütçe ve kapanış | 36 aylık ufuk, ay detayı, bütçe/gerçekleşen, nakit konsantrasyonu, dönem kontrolü ve kapanış. | Kaynak aylık toplamlarıyla bağımsız karşılaştırma. Aylık ve haftalık ortak günlerde aynı iş olayını bir kez sayar. Dondurulan dönem tekrar üretimde aynı değer. |
| F4.3 · Yönetim defteri | TDHP eşleme, çift taraf fiş, açılış ve 500.99 köprüsü, mizan, bilanço, gelir tablosu/EBITDA, storno ve geçici FX. | Borç/alacak dengeli, kaynak olayına geri izlenebilir, mükerrer fiş yok. Dönem kapat/yeniden aç akışı ve audit kanıtı tamam. |
| F4.4 · SMMM ve dört yönlü mutabakat | Kaynak/banka/alt defter/yönetim defteri ile yasal mizan köprüsünün eşleme ve fark yönetimini doğrula. Eşleşme kuralları, tolere edilen yuvarlama ve fark çözümü görünür olsun. | Eksik hareket, aynı tutar farklı tarih, ters kayıt ve döviz farkı tespit edilir. Her farkta tutar, kaynak, sorumlu ve çözüm kanıtı. Tolerans ve onayın sınırları belgelenir. |
| F4.5 · Entegrasyon | Paraşüt salt okunur hattı, TCMB, ham payload hash, cursor, zaman aşımı, retry, rate limit, kısmi sync ve çift kaynak davranışı. | Mock ile bütün durumlar, izinli ortamda gerçek bağlanma ve rapora yansıyan güncelleme. Kapalı sağlayıcıda manuel yol ve veri yaşı anlaşılır. |

**Faz kapısı:** CFO QA kendi SQL ve çalışma tablosuyla aynı zaman, şirket, kur ve kesim tarihindeki sonuçları doğrular. Nakit dayanağı eksikse karar engeli görünür.

### F5 — Üretim, maliyet ve senaryo motorları

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F5.1 · Kapasite ve kiosk | Parça ve operasyon süreleri, makine, vardiya, kapasite/darboğaz, kiosk işlem akışı ve ilgili yetkiler. | Üretim planı yüklenince yük/doluluk doğru. Vardiya değişimi, eksik süre, çift kayıt, yeniden yükleme ve düşük yetkili kiosk senaryosu geçer. |
| F5.2 · Maliyet ve kârlılık | Fiili 7xx gideri, maliyet sınıfı, dağıtım sürücüsü, TL/dk, ürün/proje ve parça kârlılığı, başabaş. | Toplam gider dağıtımı kaynakla eşit. Boş satış fiyatı/süre uydurulmaz. Grafik ve dışa aktarım aynı fiili, tahmini ve senaryo ayrımını gösterir. |
| F5.3 · ROI ve finansman tahsisi | Yatırım, yıllık/aylık dönem, kullanım, gider, bakım, geri ödeme ve finansman tahsisinin bağımsız doğrulanması. | Aynı makinenin süre/borç ve finansman değişikliği doğru karşılaştırılır. Eksik veri dayanağı ve dönem dışı kayıtlar işaretlenir. |
| F5.4 · Senaryo çalışma alanı | Baz snapshot, şok/varsayım, sonuç, geçmiş, karşılaştırma ve arşiv. Aynı girdilerde deterministik sonuç, kaynak veri güncellenince açık tazelik bilgisi. | Satış düşüşü, kredi faizi, imalat kapasitesi ve geç tahsilat senaryoları ayrı ve birlikte çalışır. Canlı deftere finansal kayıt yazılmaz. |
| F5.5 · Optimizasyon | Amaç, limit, vade, kısıt, çözümsüzlük ve seçili sonucun kaynağını görünür kıl. Hesaplama süre ve veri limitlerini ölç. | Elle çözülebilir fixture aynı sonucu verir. Çözümsüz/eksik veri/limit aşımı açıklanır. Üretilen öneri ve onaylı finansal kayıt UI'da ayrı davranır. |

**Faz kapısı:** Tek iş kitabı maliyeti, kapasiteyi, ROI'yi ve baz senaryoyu besler. Karar grafikleri bağımsız oracle ile karşılaştırılır.

### F6 — CFO görünümü, raporlar ve arka plan işleri

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F6.1 · Ana ekran ve analitik | Kanonik KPI sözlüğü, bütün grafik veri kaynakları, navigasyon ve drill-down. Filtre, para birimi, dönem, veri tarihi ve güven derecesi ortak gösterim. | Her ana KPI'nın formülü, sahibinin onayı, tablo ve grafik tutarlılığı. Boş değer grafikte boşluk veya açıklama, ölçülmüş sıfır ayrı. |
| F6.2 · Rapor, brifing ve görevler | Günlük/haftalık/aylık rapor, geçmiş, dışa aktarım, brifing, aksiyon/görev sorumlusu, durum ve audit. | Aynı snapshot aynı raporu verir. Rapor kaynağa iner, CSV yanlış rol/şirket verisi göstermez, yeni import sonrası güncel ve eski rapor birbirinden ayırt edilir. |
| F6.3 · Asistan ve DecisionFacts | Deterministik soru-cevap ve dayanaklar, sohbet geçmişi/erişimi, AI çıkışı izinliyse veri azaltma ve kaynak kontrollü cevap, sağlayıcı hatası fallback. | Bilinen ve bilinmeyen soruların cevap/dayanak doğruluğu. Finansal mutasyon yetkisinin yokluğu ve dış veri ayarının hedef hostta ölçümü. |
| F6.4 · Hatırlatma ve operatör kanalları | Telegram/e-posta kullanılan kanallar, zamanlama, İstanbul günü, outbox durumları, delivery_uncertain ve insan çözüm ekranı. | Test kanalıyla gönderim makbuzu, retry/timeout, duplicate önleme, manuel çözüm kaydı. Gerçek kanal yalnız yetkili canary ile kabul edilir. |
| F6.5 · Worker ve sistem işleri | İş durumları, tekrar başlatma, ölü mektup, artifact erişimi, Windows görev zamanlayıcısı bağlantısı ve kullanıcıya feedback. | Worker iki kere başlatıldığında çift yürütme yok. Yeniden başlatınca iş devam eder. İptal ve zaman aşımında kullanıcı doğru durumu görür. |
| F6.6 · Arama, belge ve kalite | Arama/filtre/saved views, kaynak dosya ve belge kasası, export, veri kalite merkezi, inceleme ve arşiv. | Yetkili arama doğru kayda iner. Filtre kapsamı export ile aynı. Belge restore sonrası açılır. Kalite uyarısı kaynağa ve çözüm işlemine bağlanır. |

**Faz kapısı:** Yeni importtan sonra günlük CFO döngüsü bir iş oturumunda tamamlanır. Worker ve entegrasyon hata senaryoları gözlemlenir. Rapor ve grafiklerin bağlı olduğu kaynak matrisi güncellenir.

### F7 — UI/UX kabulü

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F7.1 · İş akışları ve bilgi mimarisi | İlk açılış → yükle → incele → onay → dashboard → fark/aksiyon rotasını sadeleştir. Yönetici ve operatör menülerini yetkiye göre kontrol et. | Dört kullanıcı görevi gözlemlenir: ilk import, bir tutara kaynak bulma, mutabakat farkı kapama, rapor alma. Her kritik yön kaybı ve çıkmaz giderilir. |
| F7.2 · Ortak bileşenler | Form hatası, tablo yoğunluğu, filtre, tarih/TRY, grafik erişimi, skeleton, boşluk durumu ve geri bildirim bileşenlerini standardize et. | Submit çift tıklanınca yazı kopyalanmaz. Fokus ve hata özeti doğru. Grafikler klavye/ekran okuyucu için veri özeti veya eşdeğer tablo sunar. |
| F7.3 · Responsive ve erişilebilirlik | Mevcut editoryal tasarım sistemini koruyarak dashboard, tablolar ve form/çekmeceleri masaüstü/tablet/mobilde kontrol et. | 360, 768, 1280 ve 1440 pikselde örnek akışlar. Klavye, görünür fokus, zoom, kontrast, reduced motion, yerel tarih/ondalık, ekran okuyucu manuel kontrolü. En az Chromium ve Windows hedef tarayıcısı. |
| F7.4 · Grafik ve veri etiketi | Tooltip, legend, filtre senkronu, sözlük, büyük veri, eksik veri gösterimi, negatif tutar, kur ve tazelik. | Grafiğe tıklayınca filtreli tabloya inilir. Grafik/veri tablosu/baskı veya export toplamları eşleşir. Yükleme ve hatalı kaynağın görsel kanıtı var. |
| F7.5 · Ekran paketi QA | Ek A'yı rol, cihaz ve veri durumuna göre doğrula. Son hydration, tablo performansı ve navigasyon düzeltmelerini üretim derlemesinde geriye dönük kontrol et. | Hata veren hydration, kritik konsol hatası, bozuk bağlantı, ulaşılamayan gerekli düğme, kesilen kritik metin veya engelleyici ekran akışı kapanır. Arayüz senaryoları mevcut interaction manifestine bağlanır. |

**Faz kapısı:** `interaction:crawl`, `interaction:test`, `interaction:gate`, `interaction:gate:strict`; mevcut kapsam eşiği düşürülmez. Odak ve ekran okuyucu kontrolü ayrıca kaydedilir. Yerel Windows ekranlarında en az bir gerçek kullanıcı kabul oturumu yapılır.

### F8 — Teknik borç ve sistem kabulü

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F8.1 · Veri mimarisi | Aktif migration/loader, tek doğruluk kaynakları, transaction sınırı, dönem kilidi, audit ve invalidate yolları. Eski bağlantı ve çift hesaplayan yolları çağıranlarla birlikte incele. | Boş DB kurulumu ve veri taşıyan kopyada yükseltme. Eski veride mali toplam, kimlik, kayıt/satır ve kısıtlar korunur. Çelişen hesap ya kaldırılır ya tek hesapla uzlaştırılır. |
| F8.2 · Savunma ve roller | Login/oturum/parola, 5 rol, API/export, kurumsal birim yalıtımı, RLS, görünüm ve izinler, gizli bilgi yönetimi. | Mevcut savunma testleri ve uygulamanın normal erişim yollarıyla rol matrisi. `db:roles:verify`, `db:roles-rls:verify`, `db:security-matrix:verify`, `db:export-leakage:verify` harcanabilir DB'de geçer. |
| F8.3 · Performans | Gerçekçi satır hacmiyle 16 sekme, ilk açılış, yoğun liste/grafik, export ve worker. DB planı, bellek, sorgu sayısı ve Windows davranışı. | `perf:gate`, `perf:route-slo`, `perf:write-slo`, `import:bench:v2` ölçümleri. p50/p95, ölçüm hacmi ve referans donanım kayıtlı. İyileştirme sonrası aynı iş sonucu. |
| F8.4 · CI ve borç kapatma | Yanlış script referansları, kullanılmayan kod, stale TODO, kaynak tekrarları, paket riski, flaky ve skip edilmiş kritik testler. | Bulgu sicilinde her doğrulanmış kusur kapalı. Tasarım kararı veya dış bağımlılık olanlar gerekçeli ve kabul tablosunda açık. CI temiz runner kanıtı. Depo yönergeleri ve mevcut gate komutları eşleşir. |
| F8.5 · Entegre regresyon | Birinci gün import, ikinci gün tekrar/yenileme, veri düzeltme, dönem kapanışı, worker kesintisi, eski veri yükseltmesi ve geri alma. | İşletim ortamı, DB, kanaat ve kullanıcı sonuçları sabitlenmiş kanıt. Uygulamayı yazmayan ajan kritik akışları doğrular. |

**Faz kapısı:** Route listesi ve özellik sicilinde kapsamsız kayıt, açık üretim kusuru veya doğrulanmış teknik borç kalmaz. Açık iş varsa GO kararı yerine iş kartı ve tekrar kabul koşulu yazılır.

### F9 — Windows işletimi, yedekleme ve devir

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F9.1 · Kurulum ve yeniden başlatma | Windows PostgreSQL 16, owner/runtime rol ayrımı, environment kaynakları, port, service account, build ve startup. Temiz host ve mevcut host geçişi. | Tek yöntemle kurulum, reboot sonrası PG/app/worker; `/ready`, `/health`, `/version` beklenen davranış. Güncel schema/commit paritesi ve dry run. |
| F9.2 · Yedek ve felaket kurtarma | Günlük DB ve doküman kasası yedeği, ayrı fiziksel hedef, checksum, retention ve izole tam geri yükleme. Aynı diskteki farklı bölüm bağımsız hedef sayılmaz. | `ops:backup:daily`, `ops:backup:offdevice`, `backup:offdevice:verify`, ilgili restore kapıları. Hedef kopyadan DB ve doküman restore, kayıt ve finans toplamı, süre ve geri dönülebilen veri anı ölçülür. |
| F9.3 · İzleme ve ikinci operatör | Telemetri alarmları, iş/backup tazeliği, disk, süreç arızası, incident aç/kapat, görev ve iletişim kanalı. İkinci insan sadece runbook ile işlem yapar. | Start/stop, disposable restore, kullanıcı yönetimi ve olay raporu tatbikatı. Her işlem için komut, süre ve sonuç içeren makbuz. İki bağımsız operatör kaydı. |
| F9.4 · Tek güncel işletim rehberi | README, şema, import, runbook, yeniden kurulum ve release manifestini sürüm bilgisine bağla. Önceki tarihsel kanıtları tarih/commit ile arşiv olarak işaretle. | Aynı SHA ve migration hash'i operasyon belgeleri ve release kaydında. Açık/kapalı koşul tek yerde okunabilir. |

**Faz kapısı:** Gerçek Windows makinesinde kurulumu, izlemeyi ve bağımsız ortamdan geri dönüşü makbuzla doğrula. `docs/operations/financial-source-recovery-runbook.md` içindeki güncel komutları package.json ile çapraz kontrol et.

### F10 — Gerçek veri pilotu ve GO

| Kart · yeni ajan | Uygulama | Kabul / devir |
|---|---|---|
| F10.1 · Yükseltme provası | Adayı temiz ortam ve yetkili veri klonunda çalıştır. İşletim sürümü, şema, sürüm provenance, hash, backout noktası ve önce/sonra mutabakat. | Gerçek veri yapısındaki eski kayıtlarla yükselt ve veri tutarlılığını doğrula. Önceki çalışma sürümüne dönüş denendi. Migration sonrası sürüm uyumsuzluğunda güvenli duruş kanıtı. |
| F10.2 · Finans sorumlusu ve pilot | Yetkili güncel Excel'i doğrula, gerekli açılış ve ekstreyi al, mükerrer adayları belgeyle sonuçlandır, tarihî onay uyarısını değerlendir. Gerçek CFO pilotunda en az bir haftalık döngü ve bir kapanış provası. | Her pilot günü kaynak miktarı, fark, sorun, eylem ve karar kaydı. Gerçek kayıtlar için finans sorumlusu onayı ve mutabakat. |
| F10.3 · Release hakemi | CI, off-device restore, görünürlük/onay, veri tazeliği, güvenlik, UI, finansal doğruluk, pilot ve operatör devrini aynı release adayı üzerinde toplar. | Tüm zorunlu kapılar PASS ise GO. FAIL/BLOCKED/NOT_RUN varsa NO-GO ve kalan işler. Şifre ve gerçek finans detayları yayımlanmaz. |
| F10.4 · Geçiş ve ilk izleme | Yetkili bakım penceresinde yedek, süreç durdurma, sürüm yükseltme, health, ilk kontrollü import ve sonuç karşılaştırma. Sonrasında günlük kontrol adımlarını işletime ver. | Son SHA, DB şeması, yedek ve hızlı kabul kanıtı. Hata eşiğinde dur ve önceden denenmiş dönüş yolunu uygula. |

## 5. Excel sekmesi → pratik sonuç

| Sekme | Kabul edilmesi gereken sonuç |
|---|---|
| 01 Ödemeler | Radar + öğeler + takvim + 13 haftalık çıkış, aynı örnek ödeme tutarı/vadesi. |
| 02 Çekler | Çek listesi, vade/finansman ve risk; yalnız onaylı döviz politikasıyla toplama. |
| 03 Krediler | Kredi detayı, bakiye, limit ve DSCR için doğru kaynak. |
| 04 Taksitler | Krediye bağlı vade dizisi, borç servisi ve nakit akışı. |
| 05 Nakit Akışı | Ay/hafta hesabı, dönem detayları, bütçe karşılaştırması ve dönemler arası zincir. |
| 06 Banka Hesapları | Doğru hesap/para birimi; doğrulanmış açılış ve banka sahipliği ayrı alan. |
| 07 Banka Hareketleri | Ekstre, eşleştirme, mutabakat ve gerçekleşen nakit. |
| 08 Faturalar | Alacak/borç, yaşlandırma, tahsis, cari ve defter köprüsü. |
| 09 Siparişler | Kabul edilen ticari taahhüt, kaynak ve tahmin girdisi sözleşmesi; faturayla çift sayım yok. |
| 10 Ürünler | Ürün kimliği, gelir/maliyet sınıflaması ve kârlılık kırılımı. |
| 11 Projeler | Fatura/sipariş bağlantısı ve proje bazlı rapor filtresi. |
| 12 Bütçe | Dönem/kategori/senaryo ile bütçe–gerçekleşen ve senaryo karşılaştırması. |
| 13 FX Pozisyonu | Yerel döviz kovaları ve kur tarihli TRY gösterimi. |
| 14 Kapasite | Parça, miktar, makine süresi, yük ve darboğaz. |
| 15 Maliyet | Domain eşlemesi sonrası kategori/dönem maliyeti, TL/dk, başabaş ve kârlılık. |
| 16 Makine ROI | Makine varlığı ve dönem temelli ROI, geri ödeme ve finansman etkisi. |

Her satırın kabul kanıtı en az bir gerçek kullanıcı ekranı ve bağımsız kontrol değeri içerir. F0.1 her sekmeye gerçek ekran, API/action, SQL/TS motoru ve test kimliklerini ekler. 09–11 gibi referans veriler için etkili bir filtre veya belgelenen tüketicinin çalışması gösterilir.

## 6. Release karar tablosu

| Kapı | GO için gereken |
|---|---|
| Fonksiyon | Mevcut bütün yetenekler ve UI yolları envantere bağlı. Kabul kanıtı eksik kritik akış sıfır. |
| Finans | Onaylı gerçek kaynak tazeliği, doğrulanmış açılış ve ekstre, fark klasifikasyonu, bağımsız oracle; doğrulanmış tutarsızlık sıfır. |
| CI | Aday SHA'da tüm gerekli işler başarılı. Harcanabilir e2e ve gerçek host ayrı kanıt. Skip veya gevşetilen kapı varsa sorumlusu ve etkisi değerlendirilir. |
| Operasyon | Bağımsız fiziksel kopyadan kapsamlı restore, ikinci operatör, Windows restart ve alarm kanıtı. |
| Yönetişim | Depo görünürlüğü ve dal koruması kararı uygulanmış ve ölçülmüş. Dış kaynak ve AI açık/kapalı kararı host üzerinde doğrulanmış. |
| Performans | Golden hacim ve hedef Windows'ta kabul edilen p95, işlem bütçesi ve bellek değerleri karşılanmış. F0.4 ürün sahibi eşikleri kabul eder. |
| Erişilebilirlik | Kritik işlemler klavye ile ve gerekli ekran boyutlarında tamamlanır. Engelleyici erişim ve UI kusuru sıfır. |
| Sürüm | Ürün SHA, migration checksum, CI, host/klon kanıtı ve sahip onayı tek manifestte. |

### Claude Code veya Codex başlangıç komutu

> Bu Markdown uygulanacak master plandır. Önce `F0.1` envanterine başla ve yalnız bu görevi yeni bir subagent'a ver. Hedef dalın güncel SHA'sını doğrula. F0.1 devir çıktısını aldıktan sonra yeni ajanlarla F0.2–F0.4'ü aç. Her feature için ayrı oturum ve write scope kullan. Uygulama ve bağımsız QA görevlerini ayır. Her fazda ilgili kabul testlerini tamamla, kanıtı kaydet ve bağımlılıklar hazır olduğunda sıradaki feature'ı başlat. Yetkili insan, gerçek kaynak veya fiziksel yedek gereken işi BLOCKED olarak sahibine ata ve diğer işleri sürdür. İlk üretim işlemi için gerçek veriyi ve sürüm adayını kullanan onaylı geçiş takvimine uy.

## 7. Birincil depo belgeleri

- [README ve ürün kapsamı](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/README.md)
- [Standart Import V2](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/docs/standard-import-v2.md)
- [Finansal kaynak kurtarma runbook'u](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/docs/operations/financial-source-recovery-runbook.md)
- [CI tanımı](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/.github/workflows/ci.yml)
- [V2 release değerlendirmesi](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/docs/remediation/final-status.md)
- [Özellik sicili](https://github.com/aydinogluomer-sys/Mas-Saas/blob/6c0b70c9a9d17db526926e6f1ac4ecad61bbfa58/src/lib/feature-registry.ts)

## Ek A — Kaynak ağacındaki sayfa ve API envanteri

Bu 99 dosya inceleme SHA'sındaki `page.tsx` ve `route.ts` girişlerinden çıkarıldı. Kart eşlemesi uygulama sırasını gösterir. F0.1 buna server actions, menü, yönlendirmeler, özellik bayrakları, worker görevleri ve yazdırılan programları ekler. Dinamik rotalarda geçerli, bulunmayan ve yetkisiz kayıt ayrı gözlemlenir.

| Rota | Kaynak | Birincil kabul kartı |
|---|---|---|
| `/` | `src/app/(dashboard)/page.tsx` | F6.1 |
| `/api/analytics/export` | `src/app/api/analytics/export/route.ts` | F6.1 |
| `/api/documents/[documentId]/download` | `src/app/api/documents/[documentId]/download/route.ts` | F6.6 |
| `/api/facts` | `src/app/api/facts/route.ts` | F6.3 |
| `/api/imports/v2/async` | `src/app/api/imports/v2/async/route.ts` | F2.2 |
| `/api/jobs/[jobId]/artifact` | `src/app/api/jobs/[jobId]/artifact/route.ts` | F6.5 |
| `/api/ledger/reconciliation/[runId]/export` | `src/app/api/ledger/reconciliation/[runId]/export/route.ts` | F4.3 |
| `/api/payments/dashboard-chart` | `src/app/api/payments/dashboard-chart/route.ts` | F6.1 |
| `/api/payments/runs/[runId]/export` | `src/app/api/payments/runs/[runId]/export/route.ts` | F3.2 |
| `/api/perf-probe` | `src/app/api/perf-probe/route.ts` | F8.3 |
| `/api/reports/[reportId]/export` | `src/app/api/reports/[reportId]/export/route.ts` | F6.2 |
| `/api/search` | `src/app/api/search/route.ts` | F6.6 |
| `/cashflow` | `src/app/(dashboard)/cashflow/page.tsx` | F4.2 |
| `/cashflow/[monthId]` | `src/app/(dashboard)/cashflow/[monthId]/page.tsx` | F4.2 |
| `/cashflow/13-week` | `src/app/(dashboard)/cashflow/13-week/page.tsx` | F4.1 |
| `/cashflow/budget` | `src/app/(dashboard)/cashflow/budget/page.tsx` | F4.2 |
| `/cashflow/close` | `src/app/(dashboard)/cashflow/close/page.tsx` | F4.2 |
| `/cashflow/concentration` | `src/app/(dashboard)/cashflow/concentration/page.tsx` | F4.2 |
| `/cashflow/controls` | `src/app/(dashboard)/cashflow/controls/page.tsx` | F4.2 |
| `/cashflow/monthly` | `src/app/(dashboard)/cashflow/monthly/page.tsx` | F4.2 |
| `/change-password` | `src/app/change-password/page.tsx` | F8.2 |
| `/data` | `src/app/(dashboard)/data/page.tsx` | F7.1 |
| `/data/approvals` | `src/app/(dashboard)/data/approvals/page.tsx` | F3.2 |
| `/data/assumptions` | `src/app/(dashboard)/data/assumptions/page.tsx` | F5.4 |
| `/data/documents` | `src/app/(dashboard)/data/documents/page.tsx` | F6.6 |
| `/data/imports` | `src/app/(dashboard)/data/imports/page.tsx` | F2.3 |
| `/data/imports/[workbookId]` | `src/app/(dashboard)/data/imports/[workbookId]/page.tsx` | F2.3 |
| `/data/imports/[workbookId]/reviews` | `src/app/(dashboard)/data/imports/[workbookId]/reviews/page.tsx` | F2.3 |
| `/data/imports/[workbookId]/sheets/[sheetId]` | `src/app/(dashboard)/data/imports/[workbookId]/sheets/[sheetId]/page.tsx` | F2.3 |
| `/data/imports/v2` | `src/app/(dashboard)/data/imports/v2/page.tsx` | F2.3 |
| `/data/imports/v2/template` | `src/app/(dashboard)/data/imports/v2/template/route.ts` | F2.1 |
| `/data/integrations` | `src/app/(dashboard)/data/integrations/page.tsx` | F4.5 |
| `/data/quality` | `src/app/(dashboard)/data/quality/page.tsx` | F6.6 |
| `/data/reconciliation` | `src/app/(dashboard)/data/reconciliation/page.tsx` | F4.4 |
| `/data/reviews` | `src/app/(dashboard)/data/reviews/page.tsx` | F6.6 |
| `/data/sources` | `src/app/(dashboard)/data/sources/page.tsx` | F6.6 |
| `/data/trial-balance-bridge` | `src/app/(dashboard)/data/trial-balance-bridge/page.tsx` | F4.4 |
| `/finance` | `src/app/(dashboard)/finance/page.tsx` | F6.1 |
| `/finance/archive` | `src/app/(dashboard)/finance/archive/page.tsx` | F6.6 |
| `/finance/bank` | `src/app/(dashboard)/finance/bank/page.tsx` | F3.4 |
| `/finance/calendar` | `src/app/(dashboard)/finance/calendar/page.tsx` | F3.6 |
| `/finance/checks` | `src/app/(dashboard)/finance/checks/page.tsx` | F3.5 |
| `/finance/checks/new` | `src/app/(dashboard)/finance/checks/new/page.tsx` | F3.5 |
| `/finance/collections` | `src/app/(dashboard)/finance/collections/page.tsx` | F3.3 |
| `/finance/counterparties` | `src/app/(dashboard)/finance/counterparties/page.tsx` | F3.3 |
| `/finance/exposure` | `src/app/(dashboard)/finance/exposure/page.tsx` | F3.5 |
| `/finance/facilities` | `src/app/(dashboard)/finance/facilities/page.tsx` | F3.5 |
| `/finance/fx` | `src/app/(dashboard)/finance/fx/page.tsx` | F3.6 |
| `/finance/invoices` | `src/app/(dashboard)/finance/invoices/page.tsx` | F3.3 |
| `/finance/ledger` | `src/app/(dashboard)/finance/ledger/page.tsx` | F4.3 |
| `/finance/loans` | `src/app/(dashboard)/finance/loans/page.tsx` | F3.5 |
| `/finance/loans/[loanId]` | `src/app/(dashboard)/finance/loans/[loanId]/page.tsx` | F3.5 |
| `/finance/loans/new` | `src/app/(dashboard)/finance/loans/new/page.tsx` | F3.5 |
| `/finance/maturities` | `src/app/(dashboard)/finance/maturities/page.tsx` | F3.5 |
| `/finance/profitability` | `src/app/(dashboard)/finance/profitability/page.tsx` | F5.2 |
| `/finance/promises` | `src/app/(dashboard)/finance/promises/page.tsx` | F3.3 |
| `/finance/receivables` | `src/app/(dashboard)/finance/receivables/page.tsx` | F3.3 |
| `/finance/treasury` | `src/app/(dashboard)/finance/treasury/page.tsx` | F3.4 |
| `/health` | `src/app/health/route.ts` | F9.1–F9.2 |
| `/insights` | `src/app/(dashboard)/insights/page.tsx` | F6.1 |
| `/insights/analysis` | `src/app/(dashboard)/insights/analysis/page.tsx` | F6.1 |
| `/insights/ask` | `src/app/(dashboard)/insights/ask/page.tsx` | F6.3 |
| `/insights/ask/[responseId]` | `src/app/(dashboard)/insights/ask/[responseId]/page.tsx` | F6.3 |
| `/insights/briefing` | `src/app/(dashboard)/insights/briefing/page.tsx` | F6.2 |
| `/insights/reminders` | `src/app/(dashboard)/insights/reminders/page.tsx` | F6.4 |
| `/insights/reports` | `src/app/(dashboard)/insights/reports/page.tsx` | F6.2 |
| `/insights/reports/[reportId]` | `src/app/(dashboard)/insights/reports/[reportId]/page.tsx` | F6.2 |
| `/insights/tasks` | `src/app/(dashboard)/insights/tasks/page.tsx` | F6.2 |
| `/login` | `src/app/login/page.tsx` | F8.2 |
| `/payments` | `src/app/(dashboard)/payments/page.tsx` | F3.1 |
| `/payments/[paymentId]/edit` | `src/app/(dashboard)/payments/[paymentId]/edit/page.tsx` | F3.1 |
| `/payments/archive` | `src/app/(dashboard)/payments/archive/page.tsx` | F3.1 |
| `/payments/calendar` | `src/app/(dashboard)/payments/calendar/page.tsx` | F3.1 |
| `/payments/history` | `src/app/(dashboard)/payments/history/page.tsx` | F3.1 |
| `/payments/items` | `src/app/(dashboard)/payments/items/page.tsx` | F3.1 |
| `/payments/missing` | `src/app/(dashboard)/payments/missing/page.tsx` | F3.1 |
| `/payments/new` | `src/app/(dashboard)/payments/new/page.tsx` | F3.1 |
| `/production` | `src/app/(dashboard)/production/page.tsx` | F5.1 |
| `/production/capacity` | `src/app/(dashboard)/production/capacity/page.tsx` | F5.1 |
| `/production/costs` | `src/app/(dashboard)/production/costs/page.tsx` | F5.2 |
| `/production/kiosk` | `src/app/(dashboard)/production/kiosk/page.tsx` | F5.1 |
| `/production/profitability` | `src/app/(dashboard)/production/profitability/page.tsx` | F5.2 |
| `/production/roi` | `src/app/(dashboard)/production/roi/page.tsx` | F5.3 |
| `/ready` | `src/app/ready/route.ts` | F9.1–F9.2 |
| `/scenarios` | `src/app/(dashboard)/scenarios/page.tsx` | F5.4 |
| `/scenarios/[runId]` | `src/app/(dashboard)/scenarios/[runId]/page.tsx` | F5.4 |
| `/scenarios/compare` | `src/app/(dashboard)/scenarios/compare/page.tsx` | F5.4 |
| `/scenarios/history` | `src/app/(dashboard)/scenarios/history/page.tsx` | F5.4 |
| `/scenarios/optimization` | `src/app/(dashboard)/scenarios/optimization/page.tsx` | F5.5 |
| `/system` | `src/app/(dashboard)/system/page.tsx` | F0.1 |
| `/system/archive` | `src/app/(dashboard)/system/archive/page.tsx` | F6.6 |
| `/system/audit` | `src/app/(dashboard)/system/audit/page.tsx` | F6.6 |
| `/system/backup` | `src/app/(dashboard)/system/backup/page.tsx` | F9.1–F9.2 |
| `/system/controls` | `src/app/(dashboard)/system/controls/page.tsx` | F6.6 |
| `/system/diagnostics` | `src/app/(dashboard)/system/diagnostics/page.tsx` | F9.3 |
| `/system/features` | `src/app/(dashboard)/system/features/page.tsx` | F0.1 |
| `/system/jobs` | `src/app/(dashboard)/system/jobs/page.tsx` | F6.5 |
| `/system/security` | `src/app/(dashboard)/system/security/page.tsx` | F8.2 |
| `/version` | `src/app/version/route.ts` | F9.1–F9.2 |

## Ek B — Bağımsız kabul vakaları

Aşağıdaki tutarlar sentetiktir. Fixture QA ajanı her testin tam çalışma kitabını, beklenen satır kimliklerini, kur kaynağını, tarih kesimini ve ilgili ekran/export hücrelerini üretir. Gerçek workbook provasında finans sorumlusu kendi kontrol tablosunu kullanır.

| Vaka | Örnek girdi ve beklenen | Kanıt yüzeyleri |
|---|---|---|
| G01 · Tekrar | Aynı dosya 2 kez, sonra aynı external ID ile iki eşzamanlı iş. Tek domain kaydı ve beklenen kaynak izi. Farklı içerik aynı kimliğe bağlanırsa sözleşmedeki çatışma veya onay yolu. | Önizleme, DB, audit, job, etkilenen ekran. |
| G02 · Eksik ve sıfır | İki satırdan biri boş, diğeri 0. Bilinen toplam 0, eksik sayısı 1. İkisinin de veri dayanağı ayrı. | Makbuz, KPI, grafik, rapor ve CSV. |
| G03 · Ödeme | 30.000 TRY anapara, 12.000 TRY kısmi ödeme. Kalan 18.000 TRY. Sonraki iptal/ters kayıtta etkili durum ve audit doğrulanır. | Radar, takvim, kalan listesi, cashflow, DB. |
| G04 · Haftalık zincir | Açılış 100.000, tahsilat 30.000, ödeme 12.000 TRY. Bu örnekte bütün tutarlar aynı dönem ve doğrulanmış ise kapanış 118.000 TRY. Sonraki haftanın açılışı aynı. | 13 hafta, aylık ortak dönem kontrolü, dışa aktarım. |
| G05 · Tahsis ve banka | 20.000 ve 10.000 TRY iki faturaya 24.000 TRY bankadan 20.000 + 4.000 tahsis. Kalan 6.000. Ters tahsis ile yeniden 30.000. | Ekstre, aging, müşteri, defter ve audit. |
| G06 · Kur | 100 USD ve 200 TRY. USD kuru 30 TRY ise açıkça çevrilen toplam 3.200 TRY. Kur yoksa 200 TRY ve 100 USD ayrı, birleşik toplamın kapsamı eksik. | FX, hazine, grafik ve CFO raporu. |
| G07 · Dönem ve saat | İstanbul gece yarısından önce/sonra iki olay. Vade/hatırlatma günü ve kapalı dönem hatası işlemin kendi iş gününe bağlı. | UI, kuyruk, DB izleri ve denetim. |
| G08 · Kapasite ve birim maliyet | Örnek 600 kullanılabilir makine dakikası ve 450 gereken dakika. Doluluk %75. Aynı kapsamda 9.000 TRY dağıtılabilir gider ve onaylı 600 dakika paydası kullanılıyorsa 15 TRY/dk. | Üretim, maliyet, kapasite grafiği, maliyet girdisi. |
| G09 · ROI | Karar kaydında yöntem yalın ROI ise 120.000 TRY yatırım ve 24.000 TRY yıllık net fayda → %20 yalın ROI ve sabit akış varsayımında 5 yıl geri ödeme. Eksik aylarda yöntem uygulanabilirliği ayrı. | ROI, yatırım detayı, senaryo raporu. |
| G10 · Kapanış | 5.000 TRY kaynak olayına çift taraf fiş. Borç ve alacak 5.000. Storno sonrası net etki sıfır ve iki fişin kaynağı izlenebilir. | Yönetim defteri, mizan, kaynak ve dönem kilidi. |
| G11 · Bağlantı kesintisi | Mock sağlayıcı limit ve zaman aşımı, worker yeniden başlatma, eski snapshot. Kullanıcı hata ve veri tazeliğini görür. Tekrar başarılı olunca tek iş sonucu. | Entegrasyon, diagnostics, job, finansal ekran. |
| G12 · Kurtarma | Onaylanmış yedek kopyasından izole restore. Uygulama login olur, belge açılır, grafikte aynı onaylı değer, kaynak ve hash görünür. | Yedek makbuzu, restore ölçümü, Windows ve UI. |

### Uygulama emrinin ayrıntısı

1. F0.1 envanteri şunları her özellik için ayrı sütunda tutar: kaynak bağlamı, tetikleyici, başarılı işlem, başarısız işlem, yetkili rol, veri sınıfı, hesap motoru, mutation/audit, tablo, grafik, export, işçi, test ve kapanış SHA'sı. Mevcut metin araması ve route listesi, tarayıcı doğrulamasının ön adımıdır.
2. F1.2 fixture yazarının beklediği sayıları bağımsız CFO QA tekrar hesaplar. Snapshot için kesim zamanı sabitlenir. Baseline ile aday ölçümünün farklı bağlamda çalıştığı durumda fark kaydına ölçüm sınıfı yazılır.
3. F2 sonrası tarayıcı testleri yalnız seed edilmiş hazır sonuçlarla geçilemez. İş kitabı gerçekten yüklenir, onay verilir ve aynı oturumda ekran çıktısı okunur. Sonraki fazlar aynı zincirin domain kapsamını artırır.
4. F8.4 bulgu türleri `CONFIRMED_DEFECT`, `MISSING_EVIDENCE`, `PRODUCT_DECISION` ve `EXTERNAL_BLOCKER`. Her kayıtta davranış, kaynak, kullanıcı etkisi, kart, sorumlu ve tekrar kontrolü var. Demo çıktısı veya eski PASS rozeti güncel kanıtın yerini almaz.
5. F7 erişilebilirlik ve F9 işletim kanıtları arasında iki farklı sorumlu kullanılır. F7 erişilebilirlik testi kullanıcı etkileşimini, F9 operasyon testi hizmet kurtarma kabiliyetini doğrular.
6. F10 nihai seti, iş kitabının yüklenmesi ve rapora kadar zincirin iki bağımsız kabul makbuzunu korur: doğrulanmış sentetik sonuç ve yetkili gerçek veri/Windows sonucu. Gerçek kaynak koşulları eksikse pilot ve üretim kararı ayrı ayrı bekler.
