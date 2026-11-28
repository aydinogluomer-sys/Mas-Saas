# Değişiklik Özeti

- **Özellik Kartı (Master Plan):** `F_._` <!-- Örn: F2.4, F3.2, F8.1 -->
- **Temel Entegrasyon SHA (`base_sha`):** ``
- **Veri Sınıfı (`data_class`):** <!-- Yalnız birini bırakın: DISPOSABLE_SYNTHETIC | DISPOSABLE_REDACTED_CLONE | REAL_READ_ONLY | AUTHORIZED_HOST_OPERATION -->
- **Canlı Veritabanı Etkisi:** `mas_radar_dev` yazımı = `0` <!-- Canlı DB mutasyonu kesinlikle yasaktır -->
- **Kapsam Özeti:** <!-- Tek kullanıcı yolculuğu veya tek veri sözleşmesi -->

---

## 1. Zorunlu 8 CI Kapısı (`ci.yml`)

> Merge öncesi aday SHA üzerinde aşağıdaki **8/8** işin tamamı `success` olmalıdır (`CI yeşil != dal korumalı`; tam koşu bağlantısını aşağıya ekleyin).

- **GitHub Actions Koşu URL / Run ID:** `https://github.com/aydinogluomer-sys/Mas-Saas/actions/runs/`
- **Doğrulanan `headSha`:** ``

- [ ] `static` — ESLint, `tsc --noEmit`, Vitest birim testleri, `pnpm boundary:verify`, `pnpm audit --prod --audit-level=high`, `verify-secret-exposure.ts`
- [ ] `database-migration` — `db:verify`, `db:migrate:verify`, telemetri/uyarı kapıları, `perf:gate`, `perf:write-slo`
- [ ] `runtime-role-security` — `mas_radar_app` (`NOSUPERUSER`, `NOBYPASSRLS`), `db:roles:verify`, `db:roles-rls:verify`, `db:export-leakage:verify`, `db:security-matrix:verify`, harcanabilir `RG-01..RG-15`
- [ ] `phase-verifies` — İzole veritabanlarında faz doğrulama betikleri (`run-phase-verifies.sh`)
- [ ] `build` — Tekil üretim derlemesi (`pnpm build`), artifact üretimi ve `phase16:verify` (`/health`, `/ready`, `/version`, CSRF, hız sınırı)
- [ ] `e2e-authz` — Üretim sunucusunda (`QA bypass` kapalı) rota yetkilendirme E2E ve `perf:route-slo` (N+1 / sorgu bütçesi)
- [ ] `legacy-semantic-smoke` — Kritik ekranlar anlamsal duman testi (`legacy-semantic-smoke.spec.ts`)
- [ ] `interaction-gate` — 5 rol gerçek oturum taraması (`interaction:crawl`), gerçek tıklama → DB öncesi/sonrası (`interaction:test`), `interaction:gate` ve `interaction:gate:strict`

---

## 2. Finansal, Güvenlik ve Mimari Değişmezler

- [ ] **`BLANK != ZERO`:** Bilinmeyen/eksik açılış bakiyeleri, tutarlar veya kurlar hiçbir katmanda `0` olarak zorlanmadı (`NULL` semantiği ve blokaj uyarıları korundu).
- [ ] **Kesin Para Aritmetiği (`numeric` / `big.js`):** Parasal hesaplamalarda JavaScript `Number` / kayan nokta (`float8`) kullanılmadı; yalnız PostgreSQL `numeric(p,s)` ve `big.js` kullanıldı.
- [ ] **RLS & `security_invoker = true`:** Yeni/değişen tüm `public` tablolarda RLS politikaları aktif ve tüm `public` görünümlerde (`VIEW`) `with (security_invoker = true)` tanımlı.
- [ ] **Sert Dönem Kilidi (`Period Lock`):** Kilitli muhasebe/nakit dönemlerine (`accounting_periods`, `cashflow_months`) yazma girişimleri hem uygulama katmanında hem PostgreSQL tetikleyicisinde (`isPgPeriodLockedError`) engelleniyor.
- [ ] **Denetim İzi Sırası (`rowCount === 1` → `audit`):** Tüm yazma işlemlerinde aynı veritabanı işlemi (`BEGIN ... COMMIT`) içinde önce beklenen satır etkisi (`rowCount === 1`) doğrulandı, ardından `audit()` kaydı yazıldı.
- [ ] **Ağ ve AI Sınırı (`boundary:verify`):** Dış ağ çağrıları yalnız izinli 4 sınır modülünde; AI katmanı finansal tabloları mutasyona uğratmıyor ve `AI_FORCE_DETERMINISTIC=1` kapalı devre varsayılanına uyuyor.

---

## 3. Gizlilik, Şema ve Etkileşim Senkronu

- [ ] **Gizlilik ve Sır Taraması (`verify-secret-exposure.ts`):** `pnpm exec tsx scripts/ci/verify-secret-exposure.ts` sıfır bulgu (`0 leaks`) ile geçti.
- [ ] **Hassas Şirket Verisi Sınırı:** Kod, test, seed ve `docs/release-evidence/**` dosyalarında gerçek cari/kişi unvanı, maskesiz IBAN (`TR00 0000 0000 0000 0000 0000 00` şablonu hariç), VKN/TCKN, canlı `mas_radar_dev` satır UUID'si, yerel kullanıcı dosya yolu (`C:\Users\...`), parola veya token bulunmuyor.
- [ ] **Veritabanı Şema Belgesi Senkronu:** SQL migration eklendiyse/değiştiyse `docs/database-schema.md` ve migration sıra/hash kayıtları güncellendi *(migration yoksa "Uygulanamaz — şema değişmedi" yazın)*.
- [ ] **Etkileşim Manifestosu Senkronu:** Yeni sayfa, buton, form, sekme veya dışa aktarım kontrolü eklendiyse `tests/interaction/manifest.ts` kuralı ve karşılık gelen testi eklendi *(UI kontrolü değişmediyse "Uygulanamaz — UI kontrolü değişmedi" yazın)*.

---

## 4. Negatif Test, Yetki ve Açık Geri Alma (`Rollback`) Planı

- **Doğrulanan Negatif Senaryo:** <!-- Örn: Yetkisiz rol 403 FORBIDDEN, kilitli dönemde mutasyon reddi, bozuk girdi 400 VALIDATION -->
- **Sahip / Yönetişim Onayı Gereksinimi:** <!-- Depo görünürlüğü, dal koruması, .env.local dış entegrasyon veya canlı host görevi varsa karar referansı; yoksa "Yok" -->
- **Geri Alma (`Rollback`) Komutu ve Veri Etkisi:**
  - **Git Geri Alma Komutu:** `git revert <merge_commit_sha>`
  - **Şema / Veri Etkisi:** <!-- Salt kod/doküman değişikliği (veri etkisi yok) VEYA ileri yönlü telafi migration adımı -->
