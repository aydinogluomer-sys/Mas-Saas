# Telemetri alarm teslimatı ve zamanlaması (AŞAMA 09)

Rehber §14 (`MAS_SaaS_Production_Readiness_Gap_Closure_Rehberi.md`) tek cümleyle şunu söylüyor:

> Ama "script exit 1 veriyor" tek başına production alerting sayılmaz.

Bu belge, alarmın operatöre **nasıl ulaştığını** ve periyodik koşunun **nasıl açılacağını** anlatır.

## 1. Kanallar

| Kanal | Durum | Nerede |
|---|---|---|
| **Yerel kalıcı alert log** | **Her zaman açık — birincil** | `logs/alerts.jsonl` (`MAS_ALERT_LOG` ile değiştirilebilir) |
| Telegram | İsteğe bağlı | `MAS_ALERT_CHANNELS=log,telegram` + `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` |
| E-posta (HTTP ucu) | İsteğe bağlı | `MAS_ALERT_CHANNELS=log,email` + `EMAIL_API_URL` + `EMAIL_TO` (+ `EMAIL_API_KEY`) |

Birincil kanalın yerel dosya olması bilinçli: bu makinede dışa ağ yok ve hiçbir kanal kimlik
bilgisi tanımlı değil. Ağ kanalını birincil yapmak, alarmın her koşuda "iletilemedi" demesi —
yani hiç alarm olmaması — anlamına gelirdi. `log` kanalı `MAS_ALERT_CHANNELS` ile **kapatılamaz**;
yazılmasa da listeye eklenir.

Ağ kanalları yalnız **gerçek bir uyarı varken** denenir. Her koşuda "her şey yolunda" bildirimi
göndermek, kanalı sessize alınacak hâle getirir.

## 2. Alert log biçimi

JSONL — her satır bağımsız bir kayıt (`backups/daily-runs.jsonl` ile aynı desen).

```jsonc
{"ts":"…","runId":"…","kind":"alert","signal":"backup_age_hours","section":"DB",
 "severity":"P1","value":"YEDEK YOK","threshold":"eşik 36s","message":"…"}
{"ts":"…","runId":"…","kind":"delivery","channel":"log","ok":true,"message":"kanal log: iletildi"}
{"ts":"…","runId":"…","kind":"heartbeat","message":"telemetri tamam — uyaran sinyal yok"}
```

- `alert` — bir sinyal eşiği aştı. `severity` rehber §31 sınıflandırması (P0/P1/P2).
- `delivery` — **her kanal denemesinin sonucu**, başarısız olanlar dâhil. Teslimat başarısızlığı
  yalnız çıkış kodunda kalmaz; kalıcı olarak buraya da yazılır.
- `heartbeat` — uyarı yokken yazılır. Sessiz bir log "sorun yok" ile "toplayıcı hiç koşmadı"yı
  ayırt edemez; heartbeat bu ikisini ayırır.

`logs/` **gitignore'dadır**: içerik operasyonel veridir (hangi hesap kilitli, hangi içe aktarım
bayat, veritabanı ne kadar büyük) ve depoya ait değildir.

## 3. Çıkış kodları

`pnpm ops:telemetry` ve `pnpm ops:telemetry:watch`:

| Kod | Anlam |
|---|---|
| 0 | Uyarı yok, teslimat tamam |
| 1 | Uyarı var **ve teslim edildi** |
| 2 | **ALARM TESLİMATI BAŞARISIZ** — alarm borusu kırık; bir uyarının kendisinden daha kötüdür |
| 3 | (yalnız `watch`) anlık görüntü hiç koşamadı veya `[UNKNOWN][P0]` kritik kör nokta tespit edildi (ör. `offdevice_backup_status` / `disk_free_gb` kritik eşiği) — hiçbir şey bilmiyoruz |

Teslimat başarısızlığının ayrı bir kod alması kasıtlıdır: "uyarı var" (1) ile "uyarıları kimse göremeyecek" (2) ve "sistem kör noktada / `[UNKNOWN][P0]` (`exit 3`)" (3) aynı arıza değildir.

## 3b. Sinyal Envanteri (`F9.3`) ve `ops_incidents` Yaşam Döngüsü

`scripts/ops/telemetry-snapshot.ts` ve `scripts/ops/telemetry-watch.ts` aşağıdaki operasyonel sinyalleri değerlendirir:

| Sinyal | Eşik / Ortam Değişkeni | Severity / Çıkış | Açıklama |
|---|---|---|---|
| `disk_free_gb` | `MAS_DISK_MIN_FREE_GB=5` (uyarı `< 5 GB`, kritik `< 2 GB`) | `WARN` / `P0` (`exit 3`) | Ana makine diski doluluk emniyeti (`db-full.md`) |
| `worker_heartbeat_age_min` | `MAS_WORKER_MAX_AGE_MINUTES=90` | `P1` / `P0` | `MAS-Background-Worker` kalp atışı tazeliği |
| `offdevice_backup_status` | `MAS_BACKUP_MAX_AGE_HOURS=36` | `P1` / `[UNKNOWN][P0]` (`exit 3`) | Harici yedek & makbuz tazeliği; ölçülemezse `UNKNOWN` → `exit 3` |
| `outbox_delivery_uncertain` | `notification_outbox.status = 'delivery_uncertain'` (`> 0`) | `P1` | Sağlayıcı yanıtı kopan / zaman aşımına uğrayan bildirimler (`incident.md` §7b) |
| `backup_age_hours` · `jobs_stuck` · `auth_locked_accounts` · `stale_import_days` | Politika eşikleri (`<= 36s`, `0`, `0`, `<= 45g`) | `P0` / `P1` | Çekirdek veritabanı yedek, kuyruk, kimlik kilidi ve tazelik sinyalleri |

- **`ops_incidents` durum geçişleri:** Yeni açılan olaylar `OPEN` durumundadır; operatör sahiplendiğinde `ACKNOWLEDGED` yapılır; kapanış (`RESOLVED`) için kök neden ve doğrulama kanıtını içeren **`IncidentResolutionEvidence`** zorunludur (ayrıntılı salt-okunur sorgu: [incident.md](incident.md) §7b).

## 4. Zamanlama

Rehber §14'ün istediği dört kontrol — telemetry snapshot, backup-age, stale-data, queue —
tek işte koşar: `scripts/ops/telemetry-watch.ts`.

```bash
# elle bir koşu
pnpm ops:telemetry:watch

# zamanlanmış görevi İNCELE (hiçbir şey kaydetmez — varsayılan what-if)
pnpm ops:telemetry:schedule status
pnpm ops:telemetry:schedule install

# GERÇEKTEN kaydet (operatör kararı)
pnpm exec tsx scripts/ops/schedule-windows.ts install --job telemetry --apply
pnpm exec tsx scripts/ops/schedule-windows.ts uninstall --job telemetry --apply
```

Varsayılan periyot **07:00'den itibaren 6 saatte bir**. Günde bir koşu, takılı bir kuyruğu
24 saat görmeden bırakırdı; kuyruk süpürücüsü 30 dakikada bir çalışıyor.

Görev kaydı operatörün açık `install --apply` onayıyla Windows Görev Zamanlayıcı'ya (`MAS-Nakit-Radar-Telemetri-Gozetim`) yazılır. Kapalı çevrim arka plan işçisi (`MAS-Background-Worker`) için de aynı zamanlayıcı aracı `pnpm ops:worker:schedule` komutuyla kullanılır (`Get-ScheduledTask -TaskName "MAS-Nakit-Radar-Telemetri-Gozetim", "MAS-Background-Worker"`).

Koşu kayıtları: `logs/telemetry-runs.jsonl` · son anlık görüntü: `logs/telemetry-latest.json` ·
görev çıktısı: `logs/telemetry-watch-task.log`.

## 5. Sır politikası

Alarm çıktısına sır yazılmaz. İki katman:

1. **Şekil maskeleme** — parolalı bağlantı dizesi, `/bot<token>/`, `Bearer …`, `token=…`
   kalıpları `***` ile değiştirilir.
2. **Değer maskeleme** — ortamda tanımlı olan gerçek sır değerleri (Telegram token'ı, e-posta
   anahtarı, bağlantı dizeleri) tam eşleşmeyle maskelenir.

Kapı bunu her koşuda doğruluyor: `pnpm ops:telemetry:alerting:verify` tüm stdout'u ve yazılan
her alert log dosyasını tarar ve tarayıcının kör olmadığını pozitif kontrolle kanıtlar.

## 6. Kapılar

```bash
# uyarı ateşliyor mu / temizleniyor mu (Faz 12)
MIGRATION_DATABASE_URL=…mas_radar_telemetry_verify pnpm ops:telemetry:verify

# uyarı bir yere ULAŞIYOR mu + zamanlama (AŞAMA 09)
MIGRATION_DATABASE_URL=…mas_radar_alerting_verify pnpm ops:telemetry:alerting:verify
```

İkisi de **harcanabilir** bir veritabanı ister (`verify`, `test`, `clone`, … işaretlerinden biri).
`mas_radar_dev` hedef olarak reddedilir.
