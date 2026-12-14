> [!WARNING]
> **TARİHSEL ARŞİV (Historical Archive — `remediation/v2-hardening`)**
> - **Orijinal Tarih / Dal / Commit:** `2026-11-20` · `remediation/v2-hardening` (`65f29251ad9a98b4a87d50b25a807c5f00da631a`, eşlikçi `release-verdict.json` @ `94812f025b38b6668ae926e6f4e2e33328066d0d`).
> - **Güncel Tek Yetkili Kanıt & Manifest Dizini:** [`docs/release-evidence/pr-2026-11-28/`](../release-evidence/pr-2026-11-28/) — kanonik şema **`126 / 0126`**, [`F9.4-migration-manifest-0126.txt`](../release-evidence/pr-2026-11-28/F9.4-migration-manifest-0126.txt) ve [`F9.4-operations-handbook-and-f9-gate.md`](../release-evidence/pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.md).

# V2 Remediation Arşiv İndeksi (`docs/remediation/`)

Bu dizindeki belgeler (`final-status.md`, `release-verdict.json`, `v2-agent*.md`, `integration-report.md`, `qa-release-gates.md` vb.) `2026-11-20` tarihli V2 Remediation dalının tarihsel kanıtları olarak salt-okunur korunmaktadır.

- **`DOC-05` (`final-status.md:8`):** `0001_source_layer.sql .. 0125_perf_fk_covering_indexes.sql` uç dosya adları için tarihsel not [final-status.md](final-status.md) başına eklenmiştir.
- **`DOC-06` (`final-status.md:58`):** Eski metindeki `pnpm ops:backup:verify-offdevice` adı güncel `package.json` içinde `pnpm backup:offdevice:verify` olarak adlandırılır.
- **`DOC-07` (`release-verdict.json`):** JSON şema bütünlüğünü bozmamak için `release-verdict.json` dosyası değiştirilmeden arşivlenmiştir (`verifiedCommitSha = 94812f025b38b6668ae926e6f4e2e33328066d0d`, `schemaChecksumDigest = e72837330855c2a4...` = `125/0125` ön-entegrasyon özeti). Güncel makine-okunur kapı özeti için [`F9.4-operations-handbook-and-f9-gate.json`](../release-evidence/pr-2026-11-28/F9.4-operations-handbook-and-f9-gate.json) dosyasını kullanın.
