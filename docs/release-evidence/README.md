> [!WARNING]
> **TARİHSEL ARŞİV (Historical Archive)**
> Bu dizindeki kök belgeler, `migration-manifest.txt` (`093573e`, `87` migration) ve `final-production-readiness/` klasörü geçmiş sürüm hazırlık turlarına (`2026-08`..`2026-11-11`) aittir.
>
> **Güncel Tek Yetkili Kanıt ve Manifest Dizini:** [`docs/release-evidence/pr-2026-11-28/`](pr-2026-11-28/)
> - Kanonik şema başı: **`126 / 0126`** (`public.get_schema_ledger_summary().checksum_digest = fb9de45fa2fa198f37428b45d6b45cd326f770c8005ee4e59af5e744374e5620`)
> - Kanonik `0001..0126` manifest: [`pr-2026-11-28/F9.4-migration-manifest-0126.txt`](pr-2026-11-28/F9.4-migration-manifest-0126.txt)
> - Tek açık/kapalı Faz F9 & işletim özeti: [`pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.md`](pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.md)

# Release Evidence Arşiv Rehberi (`docs/release-evidence/`)

## 1. Güncel Yetkili Paket (`pr-2026-11-28/`)
- Tüm Faz `F0..F9` üretim adayı kanıtları yalnızca [`docs/release-evidence/pr-2026-11-28/`](pr-2026-11-28/) altında toplanmıştır.

## 2. Tarihsel Arşiv ve Bilinen Sapmalar (`DOC-10`)
- **`docs/release-evidence/migration-manifest.txt` (`DOC-10`):** Orijinal tarih `2026-08-24`, `master` / `release/production-readiness-hardening` tabanı `093573e30f451bb8857bed777352e80838e2e80e` için üretilmiş **`87` dosyalık** (`0001..0087`) tarihsel manifesttir; `0088..0126` migration'larını içermez ve SHA-256 arşiv bütünlüğü için değiştirilmeden saklanır. Güncel manifest [`pr-2026-11-28/F9.4-migration-manifest-0126.txt`](pr-2026-11-28/F9.4-migration-manifest-0126.txt) dosyasıdır.
- **`docs/release-evidence/2026-08-24-baseline.md`, `cutover-checklist.md`, `v5-readiness-board.md` ve kök `.md` dosyaları:** Sırasıyla `093573e` (`0087`) ve `9bc77bc` (`0108`, `2026-11-11`) tarihsel turlarının kayıtlarıdır; üstlerinde `TARİHSEL ARŞİV` bandı ile işaretlenmiştir.
- **`docs/release-evidence/final-production-readiness/`:** Eski 21 aşamalı / v2-v6 hazırlık turlarının kanıt klasörüdür (`writer-surface-audit/` ve `p24b-*` / `p1-*` alt kanıtları otomatik denetim bütünlüğü için değiştirilmeden korunur).
