// Standart Import V2 — çözümlenmiş workbook'u veritabanına yazan katman (§26, §27, §29).
//
// GÖREV SINIRI. Parser karar vermez, bu katman yazar. Ama yazdığı şeyin çoğu FİNANSAL KAYIT
// DEĞİL: bir import'un büyük kısmı hazırlık (staging) ve iz kaydıdır. Sıra şudur:
//
//   1. source_workbooks   — dosyanın kendisi
//   2. source_sheets      — her sayfa
//   3. import_rows        — HER okunan satır, ham hâliyle (row_json NOT NULL)
//   4. mapping_reviews    — insan bakması gereken her şey
//   5. domain tabloları   — YALNIZ "hazır" satırlar (incelemede, reddedilmiş ya da üst
//                           kaydı yüzünden engellenmiş satır yazılmaz)
//   6. import_external_keys — kullanıcının kodu ile yaratılan kaydın bağı (0088)
//
// 3. ADIM 5. ADIMDAN ÖNCE GELİR VE KOŞULSUZDUR. Reddedilmiş bir satır bile ham hâliyle
// saklanır; aksi hâlde kullanıcı "dosyamda 49 satır vardı, sistemde 39 var, 10'u nerede?"
// sorusunu soramaz. CLAUDE.md'nin kuralı da bu: her ham satır normalizasyondan ÖNCE korunur.
//
// TEK İŞLEM (transaction). Yarısı yazılmış bir import, yazılmamış bir import'tan kötüdür:
// domain kaydı var ama iz kaydı yok demek, o kaydın nereden geldiğini bir daha kimsenin
// bilememesi demektir. Çağıran taraf BEGIN/COMMIT'i kendi yönetir; bu modül yalnız client alır.
import type { PoolClient } from "pg";
import { audit } from "../../audit";
import { resolveOrCreateOperatorPartyWithClient } from "../../counterparties/engine";
import {
  computeCrossChannelDedupeHash,
  normalizeRefToken,
} from "../../integrations/parasut/mappers";
import {
  recomputeCostModelRollup,
  syncV2ProductionModelsWithClient,
} from "../../production/engine";
import {
  loadLatestSpotRatesToTry,
  normalizeCurrency,
  type SpotRateMap,
} from "../../production/fx-rates";
import { evaluateMachineAnnualizedRoi } from "../../production/rules";
import { istanbulDateISO } from "../../time/istanbul";
import { toDecimal } from "../../money";
import { sheetByName } from "./contract";
import type { WorkbookParseResult, SheetResult, ParsedRow, Issue, Severity } from "./parser";

/* ── Yapısal bütünlük hataları ───────────────────────────────────────────────────────── */

/**
 * Defterin işaret ettiği domain kaydı YOK.
 *
 * Bu bir kullanıcı verisi hatası değil, KİMLİK ZİNCİRİ KOPUKLUĞU. Kaydın silinmiş olması ya
 * da defterin başka bir veritabanından taşınmış olması gibi yapısal bir sebep var. Bu yüzden
 * satır incelemeye düşürülüp devam edilmez — import DURUR.
 *
 * Otomatik "iyileştirme" (yeni kayıt yaratıp deftere bağlamak) BİLEREK yapılmıyor: o, kopuk
 * zinciri gizler ve kullanıcının güncellediğini sandığı kayıt sessizce ikinci bir kayda
 * dönüşür. Fail closed.
 */
export class StaleExternalKeyBindingError extends Error {
  readonly code = "STALE_EXTERNAL_KEY_BINDING";
  constructor(
    readonly entityTable: string,
    readonly externalId: string,
    readonly entityId: string,
  ) {
    super(
      `STALE_EXTERNAL_KEY_BINDING: '${externalId}' kodu ${entityTable} tablosunda ` +
      `${entityId} kaydına bağlı, ama o kayıt yok. Kimlik zinciri kopuk — import durduruldu.`,
    );
    this.name = "StaleExternalKeyBindingError";
  }
}

/**
 * Bir kod, bağlı olduğundan BAŞKA bir kayda bağlanmaya çalışıldı.
 *
 * `(entity_table, external_id) → TEK entity_id` değişmezi. Bir kodun işaret ettiği kayıt
 * sessizce değişirse, kullanıcının "ODM-KIRA" diye bildiği kayıt geçmişini kaybeder ve eski
 * kayıt sahipsiz kalır. Bu yüzden çakışma sessizce `last_seen_workbook_id` güncellenerek
 * geçiştirilmez.
 */
export class ExternalKeyBindingConflictError extends Error {
  readonly code = "EXTERNAL_KEY_BINDING_CONFLICT";
  constructor(
    readonly entityTable: string,
    readonly externalId: string,
    readonly boundEntityId: string,
    readonly attemptedEntityId: string,
  ) {
    super(
      `EXTERNAL_KEY_BINDING_CONFLICT: '${externalId}' kodu ${entityTable} tablosunda zaten ` +
      `${boundEntityId} kaydına bağlı; ${attemptedEntityId} kaydına bağlanmak istendi. ` +
      "Bir kod tek bir kayda aittir.",
    );
    this.name = "ExternalKeyBindingConflictError";
  }
}

/* ── Sonuç tipleri ───────────────────────────────────────────────────────────────────── */

export interface MapperOptions {
  /** Kullanıcının yüklediği dosyanın adı — iz kaydında görünür. */
  filename: string;
  /** Dosyanın sha256'sı; aynı dosyanın ikinci kez yüklendiğini görmeye yarar. */
  fileSha256?: string | null;
  /** public.users.id — audit ve imported_by için. */
  actorId: string;
  /**
   * ÖNİZLEME KİPİ (§30). Her şey hesaplanır, HİÇBİR ŞEY yazılmaz.
   *
   * Kullanıcıya "bu dosya şunları yapacak" demenin tek dürüst yolu, gerçekten yapacak olan
   * kodu çalıştırıp yazmadan durmaktır. Ayrı bir "tahmin" fonksiyonu yazmak, önizleme ile
   * gerçeğin zamanla ayrışması demekti.
   */
  dryRun?: boolean;
  /**
   * 16_MAKINE_ROI yıllık snapshot baz yılı (`snapshot_year`). Verilmezse cari `Europe/Istanbul`
   * takvim yılı kullanılır (`DEC-F04-05`).
   */
  evaluationYear?: number;
}

export interface TableOutcome {
  inserted: number;
  updated: number;
}

export interface MapperResult {
  dryRun: boolean;
  workbookId: string | null;
  sheetsStaged: number;
  rowsStaged: number;
  reviewsOpened: number;
  /** Domain'e yazılan/güncellenen kayıtlar, tablo bazında. */
  perTable: Record<string, TableOutcome>;
  /** Sözleşmede hedef tablosu olan ama henüz eşleyicisi yazılmamış aileler. */
  stagedOnlyFamilies: string[];
  /** "hazır" olduğu hâlde domain'e yazılmayan satır sayısı (eşleyicisi yok). */
  rowsStagedOnly: number;
  /** Yazma sırasında yeri tanımlanmamış sayfalar — sona alındılar, atlanmadılar. */
  unorderedSheets: string[];
  /**
   * ÖNİZLEMEDE: kullanıcı kodu olmadığı için yeni mi güncelleme mi olduğu belirlenemeyen
   * satır sayısı. Gerçek yazmada her zaman 0'dır — orada cevap ölçülür, tahmin edilmez.
   */
  rowsUndetermined: number;
  rowsMapped: number;
  rowsNeedsReview: number;
  rowsRejected: number;
  /**
   * Üst kaydı (kredi, hesap, proje) AYNI DOSYADA kabul edilmediği için yazılmayan satırlar.
   * Karar parser'da verilir (blocked_by_parent); burada yalnız sayılır ve `import_rows`'a
   * ayrı bir durumla işlenir. Önizleme ve gerçek yazma aynı sayıyı verir.
   */
  rowsBlockedByParent: number;
}

/* ── Şiddet eşlemesi ─────────────────────────────────────────────────────────────────── */

// mapping_reviews.severity: low | medium | high | critical. Parser'ın üç şiddeti var.
// 'critical' bilerek kullanılmıyor: parser'ın gördüğü hiçbir şey "veriyi şimdi durdur"
// düzeyinde değil — en kötü ihtimalle satır yazılmaz ve dosya düzeltilir.
const REVIEW_SEVERITY: Record<Severity, string> = { low: "low", medium: "medium", high: "high" };

export type MapperIssue = Omit<Issue, "type"> & {
  type:
    | Issue["type"]
    | "cross_source_invoice_conflict"
    | "cross_source_opening_balance_conflict"
    | "unknown_cost_category"
    | "unrated_foreign_cost_item"
    | "unrated_foreign_roi_item";
};

/**
 * import_rows.mapping_status — 0089 'rejected', 0091 'blocked_by_parent' üyesini ekledi.
 *
 * 'blocked_by_parent' ayrı bir değer, çünkü 'rejected' YANLIŞ olurdu: satırın kendisi
 * sözleşmeye uyuyor. Kullanıcının yapacağı iş farklı — bu satırı değil, üst kaydı düzeltmek.
 * İkisini aynı kovaya koymak "hangi satırı düzelteyim?" sorusunu cevapsız bırakırdı.
 */
function mappingStatusFor(
  row: ParsedRow,
  wroteDomain: boolean,
  conflictedNeedsReview = false,
): string {
  if (row.status === "rejected") return "rejected";
  if (row.status === "blocked_by_parent") return "blocked_by_parent";
  if (row.status === "needs_review" || conflictedNeedsReview) return "needs_review";
  return wroteDomain ? "mapped" : "unmapped";
}

/* ── Yardımcı çözücüler ──────────────────────────────────────────────────────────────── */

/**
 * İsimden `parties` kaydı bulur, yoksa yaratır.
 *
 * `normalized_name` Türkçe'ye duyarlı küçültme ile üretilir: "İŞ BANKASI" ile "iş bankası"
 * aynı taraftır. `toLowerCase()` yetmez — noktalı İ'yi 'i̇' yapıp iki ayrı taraf üretirdi.
 *
 * BU BİR BİRLEŞTİRME (merge) DEĞİLDİR. Yalnız birebir aynı normalize adı olan kayıtlar
 * eşleşir; "Vakıf" ile "Vakıfbank" ayrı kalır ve öyle kalmalı — benzer isimleri kendiliğinden
 * birleştirmek, iki farklı tedarikçinin borcunu tek kaleme toplamak demektir.
 */
async function resolveParty(
  client: PoolClient, name: unknown, partyType: string,
): Promise<string | null> {
  return resolveOrCreateOperatorPartyWithClient(client, name, partyType);
}

/** Kategori adını `categories`'e çözer; yoksa yaratır. */
async function resolveCategory(
  client: PoolClient, name: unknown, domain: string,
): Promise<string | null> {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed === "") return null;

  const found = await client.query<{ id: string }>(
    "select id from public.categories where name = $1", [trimmed],
  );
  if (found.rowCount && found.rows[0]) return found.rows[0].id;

  const created = await client.query<{ id: string }>(
    `insert into public.categories (name, domain) values ($1, $2)
     on conflict (name) do update set name = public.categories.name
     returning id`,
    [trimmed, domain],
  );
  return created.rows[0].id;
}

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/**
 * `YYYY-AA` biçimindeki dönemi ayın İLK GÜNÜNE çevirir.
 *
 * Sözleşmenin `month` tipi "2026-05" üretiyor; hedef kolonlar (`cashflow_months.month_start`,
 * `budget_lines.period_start`) ise `date`. Postgres "2026-05" değerini tarih olarak kabul
 * etmez. Dönüşüm burada YAPILIR ve gün olarak 1 seçilir — dönem bir aydır, ayın herhangi bir
 * gününü seçmek o aya ait olmayan bir kesinlik uydurmak olurdu.
 */
const monthStart = (v: unknown): string | null =>
  typeof v === "string" && /^\d{4}-\d{2}$/.test(v) ? `${v}-01` : null;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/* ── Aile yazıcıları ─────────────────────────────────────────────────────────────────── */

export interface WriteContext {
  client: PoolClient;
  workbookId: string;
  sheetId: string;
  importRowId: string;
  actorId: string;
  legalEntityId?: string | null;
  spotRates?: SpotRateMap;
  evaluationYear?: number;
  seenBankFingerprints?: Map<string, number>;
  seenCrossChannelBankIds?: Set<string>;
  bankAccountIdsByExternalId?: Map<string, string>;
  seenPartCodes?: Set<string>;
  seenCostItemKeys?: Set<string>;
  seenMachineNames?: Set<string>;
}

/**
 * Bir yazma işleminin sonucu.
 *
 * `created` alanı ŞART: çağıran taraf bunu kendi başına bilemez. Bir süre "defterde kod
 * var mıydı" sorusundan tahmin ediliyordu ve yanlıştı — kullanıcı kodu olmayan satırlar
 * doğal anahtarlarından bulunup GÜNCELLENDİĞİ hâlde rapora "yaratıldı" diye yazılıyordu.
 * Sayı doğruydu ama açıklaması yanlıştı; kullanıcıya "2 yeni taksit eklendi" denecekti.
 */
export interface WriteOutcome {
  id: string;
  created: boolean;
}

/**
 * Bir "hazır" satırı domain tablosuna yazan fonksiyon.
 *
 * `entityId` verildiyse GÜNCELLER (aynı external_id ile ikinci import), yoksa yazıcı önce
 * doğal anahtarla arar; o da bulunmazsa YARATIR.
 */
export type FamilyWriter = (
  ctx: WriteContext, row: ParsedRow, entityId: string | null,
) => Promise<WriteOutcome>;

/**
 * Bir kaydı yazar ya da günceller ve id'sini döndürür.
 *
 * Kolon adları `domain-map.ts`'ten gelen sabit bir sözlükten üretilir, kullanıcı verisinden
 * DEĞİL; değerler her zaman parametre olarak geçer. Bu yüzden SQL metnine kullanıcıdan bir
 * şey karışmıyor.
 *
 * Neden elle yazılmış 15 INSERT yerine tek yardımcı: onbeş ayrı sorgu demek, onbeş yerde
 * kolon sırası ile değer sırasının kayma ihtimali demek. O tür bir kayma tip denetiminden
 * geçer, testten de geçebilir (iki `numeric` kolon yer değiştirdiğinde sayım aynı kalır) ve
 * sessizce yanlış finansal veri üretir.
 */
async function upsertRow(
  client: PoolClient, table: string, entityId: string | null,
  cols: Record<string, unknown>, hasUpdatedAt: boolean,
): Promise<WriteOutcome> {
  const names = Object.keys(cols);
  const values = names.map((n) => cols[n]);

  if (entityId) {
    const sets = names.map((n, i) => `${n} = $${i + 2}`);
    if (hasUpdatedAt) sets.push("updated_at = now()");
    const r = await client.query(
      `update public.${table} set ${sets.join(", ")} where id = $1`,
      [entityId, ...values],
    );

    // ═══ ETKİLENEN SATIR SAYISI KONTROL EDİLİR ═══
    //
    // Bir süre bu sonuç hiç okunmuyordu. `UPDATE ... WHERE id = $1` hiçbir satırı
    // etkilemediğinde Postgres HATA VERMEZ — sessizce 0 satır günceller. Kod "güncelledim"
    // diye döner, rapor "1 kayıt güncellendi" yazar ve ORTADA GÜNCELLENMİŞ BİR ŞEY YOKTUR.
    // Kullanıcı verisinin kaybolduğunu hiçbir yerden anlayamaz.
    //
    // 0 satır = defterin işaret ettiği kayıt yok (bkz. StaleExternalKeyBindingError).
    // 1'den fazla satır birincil anahtar yüzünden mümkün olmamalı; yine de değişmez olarak
    // kontrol ediliyor, çünkü "mümkün değil" varsayımı sessizce yanlış çıkarsa bunu
    // öğrenmenin tek yolu budur.
    if (r.rowCount !== 1) {
      throw new Error(
        `UPDATE public.${table} id=${entityId} → ${r.rowCount} satır etkiledi (1 bekleniyordu).`,
      );
    }
    return { id: entityId, created: false };
  }

  const r = await client.query<{ id: string }>(
    `insert into public.${table} (${names.join(", ")})
     values (${names.map((_, i) => `$${i + 1}`).join(", ")})
     returning id`,
    values,
  );
  return { id: r.rows[0].id, created: true };
}

/**
 * Kullanıcı kodu yoksa kaydı DOĞAL ANAHTARINDAN bulur.
 *
 * Defter (`import_external_keys`) yalnız kullanıcının kendi kodunu bilir. Kod yoksa — ya da
 * o sayfada hiç kod kolonu yoksa, 04_KREDI_TAKSITLERI gibi — ikinci import kaydı tanıyamaz
 * ve yeniden yazmaya çalışır. Veritabanında eşsizlik kısıtı varsa bu bir HATA olarak patlar
 * ve tüm import düşer; kısıt yoksa daha kötüsü olur ve sessizce mükerrer üretilir.
 *
 * Oysa kimlik zaten tanımlı: kredinin 3. taksidi, kodu X olan ürün, aynı hesaptaki aynı
 * parmak izli hareket. Bu fonksiyon o tanımı kullanır. TAHMİN DEĞİL: yalnız veritabanının
 * kendi eşsizlik kısıtlarıyla birebir örtüşen alanlarla sorgulanır.
 */
async function findByNaturalKey(
  client: PoolClient, table: string, where: Record<string, unknown>,
): Promise<string | null> {
  const names = Object.keys(where);
  if (names.some((n) => where[n] === null || where[n] === undefined)) return null;
  const r = await client.query<{ id: string }>(
    `select id from public.${table} where ${names.map((n, i) => `${n} = $${i + 1}`).join(" and ")} limit 1`,
    names.map((n) => where[n]),
  );
  return r.rowCount && r.rows[0] ? r.rows[0].id : null;
}

/** Kaynak izini her kayda aynı biçimde ekler (§26). */
const lineage = (ctx: WriteContext, withRow = true): Record<string, unknown> => ({
  source_workbook_id: ctx.workbookId,
  source_sheet_id: ctx.sheetId,
  ...(withRow ? { source_row_id: ctx.importRowId } : {}),
});

/**
 * 0116 & 0122 (CSG-04): Aktif tüzel kişilik kapsamını (`app.current_legal_entity_id`) veya
 * konsolide/CLI modunda varsayılan merkez tüzel kişiliği (`is_default = true`) çözer.
 * İkincil bir tüzel kişilik (`is_default = false`) aktifken `payments`, `checks`, `loans`,
 * `credit_facilities` tablolarına `NULL` yazılması RESTRICTIVE RLS (`matches_active_legal_entity`)
 * tarafından reddedileceği için yeni domain satırları aktif `legal_entity_id` ile bağlanır.
 */
async function resolveActiveLegalEntityId(client: PoolClient): Promise<string | null> {
  try {
    const r = await client.query<{ legal_entity_id: string | null }>(
      `select coalesce(
         public.current_legal_entity_id(),
         (select id from public.legal_entities where is_default = true limit 1)
       )::text as legal_entity_id`,
    );
    return r.rows[0]?.legal_entity_id ?? null;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "42883" || code === "42P01" || code === "42703") return null;
    throw err;
  }
}

const PROGRESSED_CHECK_STATUSES = new Set([
  "paid",
  "collected",
  "cleared",
  "endorsed",
  "discounted",
  "in_portfolio",
  "endorsed_to_vendor",
  "in_bank_collection",
  "in_bank_collateral",
  "issued_to_vendor",
  "bounced",
  "returned",
  "cancelled",
]);

/**
 * DEC-F04-06 (`Flag, Never Mutate`): Kaynak kredi ve taksit bileşen mutabakat farkları
 * sessizce düzeltilmez; kaynak değerler domain'e olduğu gibi yazılır ve fark için
 * `reconciliation_mismatch` incelemesi açılır. Hem `dryRun` hem gerçek yazma aynı kontrolü
 * yürüttüğü için önizleme ve yazma sayaçları birebir eşleşir.
 */
function reconciliationIssuesForReadyRow(
  sheetName: string,
  family: string,
  row: ParsedRow,
): Issue[] {
  if (row.status !== "ready") return [];
  const v = row.values;
  const out: Issue[] = [];

  if (family === "loan_installments") {
    const total = num(v.toplam_tutar);
    const principal = num(v.anapara_bileseni);
    const interest = num(v.faiz_bileseni);
    const tax = num(v.vergi_bileseni);

    if (total !== null && principal !== null && interest !== null) {
      if (tax !== null) {
        const compSum = toDecimal(principal).round(2)
          .plus(toDecimal(interest).round(2))
          .plus(toDecimal(tax).round(2));
        const totalDec = toDecimal(total).round(2);
        const diff = compSum.minus(totalDec);
        if (diff.abs().gt(toDecimal("0.01"))) {
          out.push({
            type: "reconciliation_mismatch",
            severity: "medium",
            sheet: sheetName,
            row: row.rowIndex,
            column: "Toplam Tutar",
            message:
              `Taksit bileşenleri toplamı (${compSum.toFixed(2)}) ≠ toplam tutar (${totalDec.toFixed(2)}), ` +
              `fark ${diff.toFixed(2)}. Kaynak değerler değiştirilmedi; mutabakat için inceleyin.`,
          });
        }
      } else {
        const partialSum = toDecimal(principal).round(2).plus(toDecimal(interest).round(2));
        const totalDec = toDecimal(total).round(2);
        if (partialSum.minus(totalDec).gt(toDecimal("0.01"))) {
          out.push({
            type: "reconciliation_mismatch",
            severity: "medium",
            sheet: sheetName,
            row: row.rowIndex,
            column: "Toplam Tutar",
            message:
              `Anapara + faiz bileşeni (${partialSum.toFixed(2)}) toplam taksit tutarını (${totalDec.toFixed(2)}) aşıyor. ` +
              "Kaynak değerler değiştirilmedi; mutabakat için inceleyin.",
          });
        }
      }
    }
  } else if (family === "loans") {
    const principal = num(v.anapara);
    const totalPayment = num(v.toplam_odeme);
    const financeCost = num(v.finansman_maliyeti);
    if (principal !== null && totalPayment !== null && financeCost !== null) {
      const diff = toDecimal(totalPayment).minus(toDecimal(principal)).minus(toDecimal(financeCost));
      if (diff.abs().gt(1)) {
        out.push({
          type: "reconciliation_mismatch",
          severity: "medium",
          sheet: sheetName,
          row: row.rowIndex,
          column: "Finansman Maliyeti",
          message:
            `Toplam ödeme (${toDecimal(totalPayment).toFixed(2)}) − anapara (${toDecimal(principal).toFixed(2)}) ` +
            `≠ finansman maliyeti (${toDecimal(financeCost).toFixed(2)}), sapma ${diff.round(2).toFixed(2)}. ` +
            "Kaynak değerler değiştirilmedi; mutabakat için inceleyin.",
        });
      }
    }
  }

  return out;
}

/* ── 01 · Ödemeler ───────────────────────────────────────────────────────────────────── */

const writePayment: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  // Tutar boşsa `amount_confidence = 'unknown'`. 0 YAZILMAZ: sıfır "bu ödeme bedelsiz"
  // demektir, oysa burada bilinmeyen bir tutar var.
  const amount = num(v.tutar);
  let preservedStatus = str(v.durum) ?? "active";
  if (entityId && !str(v.durum)) {
    const prevPay = await ctx.client.query<{ status: string }>(
      "select status from public.payments where id = $1",
      [entityId],
    );
    const prevStatus = prevPay.rows[0]?.status;
    if (prevStatus && (prevStatus === "paused" || prevStatus === "archived")) {
      preservedStatus = prevStatus;
    }
  }

  return upsertRow(ctx.client, "payments", entityId, {
    name: str(v.aciklama) ?? "(adsız ödeme)",
    description: str(v.notlar),
    category_id: await resolveCategory(ctx.client, v.kategori, "payment"),
    provider_party_id: await resolveParty(ctx.client, v.karsi_taraf, "provider"),
    recurrence_type: str(v.tekrar_tipi) ?? "monthly",
    due_day: num(v.vade_gunu),
    due_date: v.ilk_vade_tarihi ?? null,
    default_amount: amount,
    currency: str(v.para_birimi) ?? "TRY",
    amount_confidence: amount === null ? "unknown" : "known",
    status: preservedStatus,
    ...(entityId === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
    ...lineage(ctx),
  }, true);
};

/* ── 02 · Çekler ─────────────────────────────────────────────────────────────────────── */

const writeCheck: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const signed = num(v.signed_tutar);

  // İŞARET SÖZLEŞMESİ. `signed_amount` kullanıcının yazdığı gibi korunur; `amount` mutlak
  // değerdir (DB'nin check_amount_sign_consistency kısıtı ikisini bağlıyor). Yön işaretten
  // TÜRETİLİR: eksi = bizden çıkan. Sıfır ne giriş ne çıkış olduğu için 'unknown'.
  const direction = signed === null ? "unknown"
    : signed < 0 ? "outflow" : signed > 0 ? "inflow" : "unknown";

  let preservedStatus = str(v.durum) ?? "planned";
  if (entityId && (!str(v.durum) || str(v.durum) === "planned")) {
    const prevCheck = await ctx.client.query<{ status: string }>(
      "select status from public.checks where id = $1",
      [entityId],
    );
    const prevStatus = prevCheck.rows[0]?.status;
    if (prevStatus && PROGRESSED_CHECK_STATUSES.has(prevStatus)) {
      preservedStatus = prevStatus;
    }
  }

  return upsertRow(ctx.client, "checks", entityId, {
    maturity_date: v.vade_tarihi ?? null,
    serial_no: str(v.seri_no),
    payee_party_id: await resolveParty(ctx.client, v.kime, "company"),
    payer_party_id: await resolveParty(ctx.client, v.kimden, "company"),
    bank_party_id: await resolveParty(ctx.client, v.banka, "bank"),
    counterparty_label: str(v.kime) ?? str(v.kimden),
    amount: signed === null ? null : Math.abs(signed),
    signed_amount: signed,
    direction,
    currency: str(v.para_birimi) ?? "TRY",
    status: preservedStatus,
    notes: str(v.notlar),
    ...(entityId === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
    ...lineage(ctx),
  }, true);
};

/* ── 03 · Krediler ───────────────────────────────────────────────────────────────────── */

const writeLoan: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const principal = num(v.anapara);

  // `loans.principal` NOT NULL ve sözleşme anaparayı zorunlu işaretliyor. Buraya null
  // gelmesi parser'ın bir satırı yanlışlıkla "hazır" saymış olması demek. Sessizce 0
  // yazmıyoruz — 0 anapara "bedelsiz kredi" olurdu.
  if (principal === null) {
    throw new Error(
      `03_KREDILER satır ${row.rowIndex}: anapara boş, ama loans.principal NOT NULL. ` +
      "Sıfır yazmak veriyi uydurmak olurdu.",
    );
  }

  return upsertRow(ctx.client, "loans", entityId, {
    name: str(v.kredi_adi) ?? "(adsız kredi)",
    lender_party_id: await resolveParty(ctx.client, v.banka, "bank"),
    principal,
    currency: str(v.para_birimi) ?? "TRY",
    term_months: num(v.vade_ay),
    first_payment_date: v.ilk_odeme_tarihi ?? null,
    simple_interest_rate: num(v.baz_faiz_orani),
    applied_interest_rate: num(v.uygulanan_faiz_orani),
    monthly_cost_rate: num(v.aylik_maliyet_orani),
    annual_cost_rate: num(v.yillik_maliyet_orani),
    bsmv_rate: num(v.bsmv_orani),
    kkdf_rate: num(v.kkdf_orani),
    installment_amount: num(v.taksit_tutari),
    total_payment: num(v.toplam_odeme),
    total_finance_cost: num(v.finansman_maliyeti),
    status: str(v.durum) ?? "active",
    notes: str(v.notlar),
    ...(entityId === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
    ...lineage(ctx, true),
  }, true);
};

/* ── 04 · Kredi taksitleri ───────────────────────────────────────────────────────────── */

const writeLoanInstallment: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const loanCode = str(v.loan_external_id);

  // Kredi, defter üzerinden bulunur. Parser bulunamayan kodu zaten reddediyor
  // (missing_reference) ve aynı dosyada kabul edilmemiş krediye bağlı taksidi engelliyor
  // (blocked_by_parent); buraya gelen bir satırın kredisi bu dosyada VAR ve KABUL EDİLMİŞ
  // demektir. Yine de sessiz geçmiyoruz: defterde yoksa bu, aynı dosyada kredinin
  // yazılmamış olması gibi bir sıra hatasıdır ve görülmesi gerekir.
  const loanId = loanCode ? await lookupExternalKey(ctx.client, "loans", loanCode) : null;
  if (!loanId) {
    throw new Error(
      `04_KREDI_TAKSITLERI satır ${row.rowIndex}: '${loanCode ?? "(boş)"}' kodlu kredi ` +
      "defterde yok. Taksit, bağlı olduğu kredi olmadan yazılamaz.",
    );
  }

  const amount = num(v.toplam_tutar);
  if (amount === null) {
    throw new Error(
      `04_KREDI_TAKSITLERI satır ${row.rowIndex}: taksit tutarı boş, ama ` +
      "loan_installments.amount NOT NULL.",
    );
  }

  const installmentNo = num(v.taksit_no);
  // `loan_installments` (loan_id, installment_no) üzerinde eşsiz ve bu sayfada kullanıcı
  // kodu kolonu YOK. Kimlik oradan gelir: "şu kredinin şu numaralı taksidi".
  const existing = entityId
    ?? await findByNaturalKey(ctx.client, "loan_installments", { loan_id: loanId, installment_no: installmentNo });

  let preservedStatus = str(v.durum) ?? "planned";
  let preservedPaidAt: unknown = v.odeme_tarihi ?? null;
  if (existing && (!str(v.durum) || str(v.durum) === "planned")) {
    const prevInst = await ctx.client.query<{ status: string; paid_at: string | null }>(
      "select status, paid_at from public.loan_installments where id = $1",
      [existing],
    );
    const prev = prevInst.rows[0];
    if (prev && (prev.status === "paid" || prev.status === "partial" || prev.status === "cancelled")) {
      preservedStatus = prev.status;
      preservedPaidAt = v.odeme_tarihi ?? prev.paid_at ?? null;
    }
  }

  return upsertRow(ctx.client, "loan_installments", existing, {
    loan_id: loanId,
    installment_no: installmentNo,
    due_date: v.vade_tarihi ?? null,
    amount,
    principal_component: num(v.anapara_bileseni),
    interest_component: num(v.faiz_bileseni),
    tax_component: num(v.vergi_bileseni),
    status: preservedStatus,
    paid_at: preservedPaidAt,
  }, false);
};

/* ── 05 · Nakit akışı ────────────────────────────────────────────────────────────────── */

/**
 * Ayı bulur, yoksa yaratır.
 *
 * `cashflow_months.month_start` eşsiz. Satırlar aya bağlanır; ayın devir/kasa alanları bu
 * import tarafından DOLDURULMAZ — onlar ayrı bir kaynaktan gelir ve buradan yazmak,
 * hesaplanmış bir bakiyeyi satır verisiyle ezmek olurdu.
 */
async function resolveCashflowMonth(
  ctx: WriteContext, monthStart_: unknown,
): Promise<string> {
  if (typeof monthStart_ !== "string" || monthStart_ === "") {
    throw new Error("05_NAKIT_AKISI: dönem boş — satır bir aya bağlanamaz.");
  }
  const first = monthStart(monthStart_);
  if (!first) {
    throw new Error(`05_NAKIT_AKISI: dönem '${String(monthStart_)}' YYYY-AA biçiminde değil.`);
  }
  // Var olan ay DOKUNULMADAN bulunur. Eski hâli `on conflict do update set month_start =
  // month_start` idi: "hiçbir şey değiştirmeyen" bir UPDATE — ama `cashflow_months`'un
  // updated_at tetikleyicisi yine ateşlenir ve gerçek yedeğin klonundaki prova (PHASE 6.2)
  // bunu yakaladı: 2026-05 ve 2026-06 aylarının updated_at'i "değişmiş" göründü, finansal
  // alanlar aynıyken. Bir ayın son değişiklik zamanı, o aya dokunmayan bir import yüzünden
  // ilerlememeli. Yarış: iki import aynı yeni ayı aynı anda yaratırsa `on conflict do nothing`
  // birine boş döner; o zaman yeniden okunur.
  const found = await ctx.client.query<{ id: string }>(
    "select id from public.cashflow_months where month_start = $1", [first]);
  if (found.rows[0]) return found.rows[0].id;
  const ins = await ctx.client.query<{ id: string }>(
    `insert into public.cashflow_months (month_start, source_workbook_id, source_sheet_id)
     values ($1, $2, $3)
     on conflict (month_start) do nothing
     returning id`,
    [first, ctx.workbookId, ctx.sheetId],
  );
  if (ins.rows[0]) return ins.rows[0].id;
  const again = await ctx.client.query<{ id: string }>(
    "select id from public.cashflow_months where month_start = $1", [first]);
  if (!again.rows[0]) throw new Error(`05_NAKIT_AKISI: ${first} ayı yaratılamadı ve bulunamadı.`);
  return again.rows[0].id;
}

const writeCashflowLine: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const amount = num(v.tutar);

  return upsertRow(ctx.client, "cashflow_lines", entityId, {
    cashflow_month_id: await resolveCashflowMonth(ctx, v.donem),
    line_type: str(v.satir_tipi) ?? "unknown",
    direction: str(v.yon) ?? "unknown",
    party_id: await resolveParty(ctx.client, v.karsi_taraf, "company"),
    label: str(v.aciklama) ?? str(v.satir_tipi) ?? "(açıklamasız kalem)",
    amount,
    currency: str(v.para_birimi) ?? "TRY",
    // BOŞ ≠ SIFIR'ın bu tablodaki karşılığı. Tutar yoksa 'missing'; 0 yazılmışsa 'known'.
    amount_status: amount === null ? "missing" : "known",
    date_value: v.tarih ?? null,
    notes: str(v.notlar),
    source_row_id: ctx.importRowId,
  }, false);
};

/* ── 06 · Banka hesapları ────────────────────────────────────────────────────────────── */

/**
 * Mevcut banka/kasa hesabını IBAN, (banka adı + hesap no) veya hesap adı üzerinden bulur.
 * `legalEntityId` verildiğinde `0122` RESTRICTIVE tüzel kişilik izolasyonuyla uyumlu arama yapar:
 * ikincil tüzel kişilik (`is_default = false`) yalnız kendi kayıtlarını, merkez tüzel kişilik
 * (`is_default = true`) kendi kayıtlarını ve miras `NULL` kayıtları görür.
 */
async function findExistingBankAccountId(
  client: PoolClient,
  v: Record<string, unknown>,
  legalEntityId: string | null,
): Promise<string | null> {
  const iban = str(v.iban);
  if (iban) {
    const byIban = await client.query<{ id: string }>(
      `select ba.cash_account_id::text as id
         from public.bank_accounts ba
         join public.cash_accounts ca on ca.id = ba.cash_account_id
        where ba.iban is not null
          and ba.iban_normalized = upper(regexp_replace($1, '\s', '', 'g'))
          and (
            $2::uuid is null
            or ca.legal_entity_id = $2::uuid
            or (
              ca.legal_entity_id is null
              and exists (
                select 1 from public.legal_entities le
                 where le.id = $2::uuid and le.is_default = true
              )
            )
          )
        limit 1`,
      [iban, legalEntityId],
    );
    if (byIban.rows[0]?.id) return byIban.rows[0].id;
  }

  const bankName = str(v.banka);
  const accountNo = str(v.hesap_no);
  if (bankName && accountNo) {
    const byAcctNo = await client.query<{ id: string }>(
      `select ba.cash_account_id::text as id
         from public.bank_accounts ba
         join public.cash_accounts ca on ca.id = ba.cash_account_id
        where ba.bank_name is not null
          and ba.account_number is not null
          and lower(btrim(ba.bank_name)) = lower(btrim($1))
          and upper(btrim(ba.account_number)) = upper(btrim($2))
          and (
            $3::uuid is null
            or ca.legal_entity_id = $3::uuid
            or (
              ca.legal_entity_id is null
              and exists (
                select 1 from public.legal_entities le
                 where le.id = $3::uuid and le.is_default = true
              )
            )
          )
        limit 1`,
      [bankName, accountNo, legalEntityId],
    );
    if (byAcctNo.rows[0]?.id) return byAcctNo.rows[0].id;
  }

  const name = str(v.hesap_adi) ?? bankName ?? "(adsız hesap)";
  const byName = await client.query<{ id: string }>(
    `select ca.id::text as id
       from public.cash_accounts ca
      where ca.name = $1
        and (
          $2::uuid is null
          or ca.legal_entity_id = $2::uuid
          or (
            ca.legal_entity_id is null
            and exists (
              select 1 from public.legal_entities le
               where le.id = $2::uuid and le.is_default = true
            )
          )
        )
      limit 1`,
    [name, legalEntityId],
  );
  return byName.rows[0]?.id ?? null;
}

interface ExistingBankAccountSnapshot {
  id: string;
  name: string;
  currency: string;
  opening_balance: string | null;
  opening_journal_entry_id: string | null;
  has_bank_extension: boolean;
}

/**
 * F8.5b (`F85-DEF-01` / `FIN-03`): Hem `dryRun` hem gerçek yazma sırasında salt-okunur olarak
 * mevcut kasa/banka hesabını (`import_external_keys` veya `findExistingBankAccountId`) sorgular
 * ve `FIN-03` açılış otoritesini (`opening_balance` veya `500.99` `opening_journal_entry_id`)
 * 4 durumlu sözleşmeyle korur:
 *   1) Yeni hesap veya açılış otoritesi yok (`!existingCashAccountId || !hasAuthoritativeOpening`): normal yazım.
 *   2) `hasAuthoritativeOpening` + V2 `acilis_bakiyesi` boş (`BLANK != ZERO`) + aynı döviz: mevcut açılış ve 500.99 fişi korunur.
 *   3) `hasAuthoritativeOpening` + birebir eşit tutar (2 ondalık) + aynı döviz: idempotent (`0` inceleme).
 *   4) `hasAuthoritativeOpening` + çelişen tutar veya para birimi: `Flag, Never Mutate` (`cross_source_opening_balance_conflict`, `high`).
 */
async function inspectBankAccountOpeningConflict(
  client: PoolClient,
  sheetName: string,
  row: ParsedRow,
  existingEntityId: string | null,
  legalEntityId: string | null,
): Promise<{
  existingCashAccountId: string | null;
  hasBankExtension: boolean;
  conflictIssue: MapperIssue | null;
}> {
  const existingCashAccountId =
    existingEntityId ?? (await findExistingBankAccountId(client, row.values, legalEntityId));

  if (!existingCashAccountId) {
    return {
      existingCashAccountId: null,
      hasBankExtension: false,
      conflictIssue: null,
    };
  }

  const snapRes = await client.query<ExistingBankAccountSnapshot>(
    `select ca.id::text as id,
            ca.name,
            ca.currency,
            ca.opening_balance::text as opening_balance,
            ca.opening_journal_entry_id::text as opening_journal_entry_id,
            exists (
              select 1 from public.bank_accounts ba where ba.cash_account_id = ca.id
            ) as has_bank_extension
       from public.cash_accounts ca
      where ca.id = $1`,
    [existingCashAccountId],
  );
  const snap = snapRes.rows[0] ?? null;
  const hasBankExtension = snap ? Boolean(snap.has_bank_extension) : Boolean(existingEntityId);

  if (!snap) {
    return {
      existingCashAccountId,
      hasBankExtension,
      conflictIssue: null,
    };
  }

  const incomingOpening = num(row.values.acilis_bakiyesi);
  const incomingCurrency = (str(row.values.para_birimi) ?? "TRY").trim().toUpperCase();
  const existingCurrency = snap.currency.trim().toUpperCase();
  const hasAuthoritativeOpening =
    snap.opening_balance !== null || snap.opening_journal_entry_id !== null;

  // Durum 1: Henüz FIN-03 açılış bakiyesi veya 500.99 fişi işlenmemişse normal yazım sürer.
  if (!hasAuthoritativeOpening) {
    return {
      existingCashAccountId,
      hasBankExtension,
      conflictIssue: null,
    };
  }

  // Durum 2: Boş Excel `acilis_bakiyesi` (`BLANK != ZERO`) ve aynı para birimi -> mevcut otorite korunur.
  if (incomingOpening === null && incomingCurrency === existingCurrency) {
    return {
      existingCashAccountId,
      hasBankExtension,
      conflictIssue: null,
    };
  }

  // Durum 3: Birebir idempotent eşleşme -> 0 inceleme, normal metadata/ekstre güncellemesi sürer.
  const currencyMatches = incomingCurrency === existingCurrency;
  const openingMatches =
    incomingOpening !== null &&
    snap.opening_balance !== null &&
    toDecimal(incomingOpening).round(2).eq(toDecimal(snap.opening_balance).round(2));

  if (currencyMatches && openingMatches) {
    return {
      existingCashAccountId,
      hasBankExtension,
      conflictIssue: null,
    };
  }

  // Durum 4: Çelişen tutar veya para birimi -> `Flag, Never Mutate` (0 domain mutasyonu).
  const diffs: string[] = [];
  if (!currencyMatches) {
    diffs.push(`para birimi (mevcut: ${existingCurrency}, V2: ${incomingCurrency})`);
  }
  const existingOpeningLabel =
    snap.opening_balance !== null
      ? toDecimal(snap.opening_balance).round(2).toFixed(2)
      : "NULL";
  if (
    incomingOpening !== null &&
    (snap.opening_balance === null ||
      !toDecimal(incomingOpening).round(2).eq(toDecimal(snap.opening_balance).round(2)))
  ) {
    const incomingOpeningLabel = toDecimal(incomingOpening).round(2).toFixed(2);
    diffs.push(`açılış bakiyesi (mevcut: ${existingOpeningLabel}, V2: ${incomingOpeningLabel})`);
  } else if (!currencyMatches) {
    diffs.push(
      `açılış bakiyesi korunuyor (mevcut: ${existingOpeningLabel} ${existingCurrency}, V2 dövizi: ${incomingCurrency})`,
    );
  }

  const authorityNote = snap.opening_journal_entry_id
    ? `FIN-03 otoritesi ve 500.99 açılış yevmiye fişi (${snap.opening_journal_entry_id})`
    : "FIN-03 açılış bakiyesi otoritesi";

  return {
    existingCashAccountId,
    hasBankExtension,
    conflictIssue: {
      type: "cross_source_opening_balance_conflict",
      severity: "high",
      sheet: sheetName,
      row: row.rowIndex,
      column: !currencyMatches ? "Para Birimi" : "Açılış Bakiyesi",
      message:
        `'${snap.name}' hesabında ${authorityNote} mevcut ` +
        `(${existingOpeningLabel} ${existingCurrency}); V2 satırı çelişiyor: ${diffs.join("; ")}. ` +
        "Mevcut hesap ve açılış yevmiye fişi değiştirilmedi (Flag, Never Mutate); " +
        "FIN-03 veya V2 çalışma kitabı üzerinden mutabakat sağlayın.",
    },
  };
}

/**
 * `bank_accounts` bağımsız bir tablo DEĞİL: birincil anahtarı `cash_account_id` ve
 * `cash_accounts`'un 1:1 uzantısı. Bu yüzden önce üst kayıt yazılır.
 *
 * Üst kayıt `external_id` defteri, IBAN, (banka + hesap_no) veya hesap adıyla kararlı biçimde
 * eşleşir; yeni kayıtlarda aktif `legal_entity_id` (`CSG-04`) bağlanır.
 */
const writeBankAccount: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const name = str(v.hesap_adi) ?? str(v.banka) ?? "(adsız hesap)";
  const providerPartyId = await resolveParty(ctx.client, v.banka, "bank");
  const accountType = str(v.hesap_tipi) ?? "bank_account";
  const currency = str(v.para_birimi) ?? "TRY";
  const openingBalance = num(v.acilis_bakiyesi);
  const isActive = v.aktif === null || v.aktif === undefined ? true : Boolean(v.aktif);
  const notes = str(v.notlar);

  const existingCashAccountId =
    entityId ?? (await findExistingBankAccountId(ctx.client, v, ctx.legalEntityId ?? null));

  let cashAccountId: string;
  if (existingCashAccountId) {
    const upd = await ctx.client.query(
      `update public.cash_accounts
          set name = case
                when not exists (select 1 from public.cash_accounts c2 where c2.name = $2 and c2.id <> $1)
                then $2
                else name
              end,
              provider_party_id = $3,
              account_type      = $4,
              currency          = $5,
              opening_balance   = coalesce($6, opening_balance),
              is_active         = $7,
              notes             = $8,
              legal_entity_id   = coalesce(legal_entity_id, $9)
        where id = $1`,
      [
        existingCashAccountId,
        name,
        providerPartyId,
        accountType,
        currency,
        openingBalance,
        isActive,
        notes,
        ctx.legalEntityId ?? null,
      ],
    );
    if (upd.rowCount !== 1) {
      throw new Error(
        `UPDATE public.cash_accounts id=${existingCashAccountId} → ${upd.rowCount} satır etkiledi (1 bekleniyordu).`,
      );
    }
    cashAccountId = existingCashAccountId;
  } else if (ctx.legalEntityId) {
    const parent = await ctx.client.query<{ id: string }>(
      `insert into public.cash_accounts (name, provider_party_id, account_type, currency, opening_balance, is_active, notes, legal_entity_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (name) do update set
         provider_party_id = excluded.provider_party_id,
         account_type      = excluded.account_type,
         currency          = excluded.currency,
         opening_balance   = coalesce(excluded.opening_balance, public.cash_accounts.opening_balance),
         is_active         = excluded.is_active,
         notes             = excluded.notes
       returning id`,
      [name, providerPartyId, accountType, currency, openingBalance, isActive, notes, ctx.legalEntityId],
    );
    cashAccountId = parent.rows[0].id;
  } else {
    const parent = await ctx.client.query<{ id: string }>(
      `insert into public.cash_accounts (name, provider_party_id, account_type, currency, opening_balance, is_active, notes)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (name) do update set
         provider_party_id = excluded.provider_party_id,
         account_type      = excluded.account_type,
         currency          = excluded.currency,
         opening_balance   = coalesce(excluded.opening_balance, public.cash_accounts.opening_balance),
         is_active         = excluded.is_active,
         notes             = excluded.notes
       returning id`,
      [name, providerPartyId, accountType, currency, openingBalance, isActive, notes],
    );
    cashAccountId = parent.rows[0].id;
  }

  // Üst kayıt ada göre upsert edildiği için "yeni mi" sorusunun cevabı uzantı satırındadır.
  const before = await ctx.client.query(
    "select 1 from public.bank_accounts where cash_account_id = $1", [cashAccountId]);
  const created = before.rowCount === 0;

  // Uzantı satırı: birincil anahtar üst kaydın id'si olduğu için `upsertRow` kullanılmıyor.
  await ctx.client.query(
    `insert into public.bank_accounts
       (cash_account_id, bank_name, iban, account_number, available_balance, balance_as_of, overdraft_limit, notes)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (cash_account_id) do update set
       bank_name         = excluded.bank_name,
       iban              = excluded.iban,
       account_number    = excluded.account_number,
       available_balance = coalesce(excluded.available_balance, public.bank_accounts.available_balance),
       balance_as_of     = coalesce(excluded.balance_as_of, public.bank_accounts.balance_as_of),
       overdraft_limit   = coalesce(excluded.overdraft_limit, public.bank_accounts.overdraft_limit),
       notes             = excluded.notes,
       updated_at        = now()`,
    [cashAccountId, str(v.banka), str(v.iban), str(v.hesap_no),
      num(v.guncel_bakiye), v.bakiye_tarihi ?? null, num(v.kredi_limiti), str(v.notlar)],
  );
  return { id: cashAccountId, created };
};

/* ── 07 · Banka hareketleri ──────────────────────────────────────────────────────────── */

/**
 * Aynı hareketin iki kez yazılmasını engelleyen parmak izi.
 *
 * `bank_transactions` (bank_account_id, dedupe_hash) üzerinde eşsiz. Parmak izi hareketin
 * KENDİSİNDEN üretilir — tarih, tutar, yön ve açıklama — çünkü ekstreler çoğu zaman kayıt
 * kodu taşımaz. Kullanıcının kendi kodu varsa o kullanılır: kendi kodu daha güvenilirdir.
 */
export function transactionFingerprint(v: Record<string, unknown>, externalId: string | null, occurrenceOrdinal = 1): string {
  if (externalId) return `ext:${externalId}`;
  return ["date:" + String(v.islem_tarihi ?? ""), "amt:" + String(v.tutar ?? ""),
    "dir:" + String(v.yon ?? ""), "desc:" + String(v.aciklama ?? "").trim().toLocaleLowerCase("tr-TR")]
    .join("|") + (occurrenceOrdinal > 1 ? `|ord:${occurrenceOrdinal}` : "");
}

interface BankCrossChannelInfo {
  signedAmount: number;
  currency: string;
  txnDate: string;
  normRef: string;
  crossHash: string;
}

function buildBankCrossChannelInfo(
  bankAccountId: string,
  v: Record<string, unknown>,
): BankCrossChannelInfo | null {
  const amount = num(v.tutar);
  const txnDate = str(v.islem_tarihi);
  if (amount === null || !txnDate) return null;
  const signedAmount = str(v.yon) === "outflow" ? -Math.abs(amount) : Math.abs(amount);
  const currency = str(v.para_birimi) ?? "TRY";
  const reference = str(v.referans_no);
  return {
    signedAmount,
    currency,
    txnDate,
    normRef: normalizeRefToken(reference),
    crossHash: computeCrossChannelDedupeHash({
      bankAccountId,
      txnDate,
      amount: signedAmount,
      currency,
      reference,
    }),
  };
}

/**
 * CSG-02: Aynı banka hesabında MT940 / camt.053 / Paraşüt API / standart banka ekstresinden
 * daha önce gelmiş olan aynı hareketi `cross_channel_dedupe_hash` (`xch:...`) üzerinden bulur.
 * `coalesce(channel, '') <> 'import_v2'` koşulu sayesinde aynı V2 sayfasındaki birden fazla
 * meşru aynı-gün hareketi (`|ord:2`) birbiriyle çarpışmaz; `consumedIds` ise dış ekstreden
 * gelen tek bir satırın en fazla bir V2 satırıyla eşleşmesini garanti eder.
 */
async function findCrossChannelBankTransaction(
  client: PoolClient,
  bankAccountId: string,
  crossInfo: BankCrossChannelInfo,
  consumedIds: ReadonlySet<string>,
): Promise<{ id: string; channel: string | null; status: string } | null> {
  const r = await client.query<{ id: string; channel: string | null; status: string }>(
    `select id::text as id, channel, status
       from public.bank_transactions
      where bank_account_id = $1
        and not (id = any($3::uuid[]))
        and coalesce(channel, '') <> 'import_v2'
        and (
          cross_channel_dedupe_hash = $2
          or (
            cross_channel_dedupe_hash is null
            and txn_date = $4::date
            and amount = $5::numeric
            and currency = $6
            and (
              ($7::text <> '' and regexp_replace(upper(coalesce(reference_no, '')), '[^A-Z0-9]', '', 'g') = $7::text)
              or ($7::text = '' and coalesce(reference_no, '') = '')
            )
          )
        )
      order by (cross_channel_dedupe_hash = $2) desc, created_at asc
      limit 1`,
    [
      bankAccountId,
      crossInfo.crossHash,
      [...consumedIds],
      crossInfo.txnDate,
      crossInfo.signedAmount,
      crossInfo.currency,
      crossInfo.normRef,
    ],
  );
  return r.rows[0] ?? null;
}

const writeBankTransaction: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const accountCode = str(v.account_external_id);
  const accountId = accountCode
    ? (await lookupExternalKey(ctx.client, "bank_accounts", accountCode)) ??
      ctx.bankAccountIdsByExternalId?.get(accountCode) ??
      null
    : null;
  if (!accountId) {
    throw new Error(
      `07_BANKA_HAREKETLERI satır ${row.rowIndex}: '${accountCode ?? "(boş)"}' kodlu banka ` +
      "hesabı defterde yok. Hareket, hesabı olmadan yazılamaz.",
    );
  }

  const amount = num(v.tutar);
  if (amount === null) {
    throw new Error(
      `07_BANKA_HAREKETLERI satır ${row.rowIndex}: tutar boş, ama bank_transactions.amount NOT NULL.`,
    );
  }

  // ═══ YÖN, İŞARETLE TAŞINIR ═══
  //
  // `bank_transactions.direction` ÜRETİLMİŞ bir kolon: değerini `amount`'un işaretinden
  // alıyor (amount < 0 → outflow, değilse inflow). Şablon ise işaretsiz tutar + ayrı yön
  // kolonu kullanıyor.
  const signedAmount = str(v.yon) === "outflow" ? -Math.abs(amount) : Math.abs(amount);
  const currency = str(v.para_birimi) ?? "TRY";
  const crossInfo = buildBankCrossChannelInfo(accountId, v);
  const crossHash =
    crossInfo?.crossHash ??
    computeCrossChannelDedupeHash({
      bankAccountId: accountId,
      txnDate: String(v.islem_tarihi ?? ""),
      amount: signedAmount,
      currency,
      reference: str(v.referans_no),
    });

  const baseFingerprint = transactionFingerprint(v, row.externalId, 1);
  let ordinal = 1;
  if (!row.externalId && ctx.seenBankFingerprints) {
    const slotKey = `${accountId}|${baseFingerprint}`;
    ordinal = (ctx.seenBankFingerprints.get(slotKey) ?? 0) + 1;
    ctx.seenBankFingerprints.set(slotKey, ordinal);
  }
  const fingerprint = transactionFingerprint(v, row.externalId, ordinal);

  // Parmak izi ve çapraz-kanal tekilleştirme (CSG-02): önce V2 defteri ve V2 doğal parmak izi,
  // bulunamazsa resmi ekstre / Paraşüt API `cross_channel_dedupe_hash` kontrol edilir.
  let existingTxn =
    entityId ??
    (await findByNaturalKey(ctx.client, "bank_transactions", {
      bank_account_id: accountId,
      dedupe_hash: fingerprint,
    }));
  let existingChannel: string | null = null;
  let prevStatus: string | undefined;

  if (existingTxn) {
    const prevTxn = await ctx.client.query<{ status: string; channel: string | null }>(
      "select status, channel from public.bank_transactions where id = $1",
      [existingTxn],
    );
    prevStatus = prevTxn.rows[0]?.status;
    existingChannel = prevTxn.rows[0]?.channel ?? null;
  } else if (crossInfo) {
    const crossMatch = await findCrossChannelBankTransaction(
      ctx.client,
      accountId,
      crossInfo,
      ctx.seenCrossChannelBankIds ?? new Set<string>(),
    );
    if (crossMatch) {
      existingTxn = crossMatch.id;
      existingChannel = crossMatch.channel ?? "external_statement";
      prevStatus = crossMatch.status;
    }
  }

  // Resmi banka ekstresi / entegrasyon kanalı birincil otoritedir (F1.3): mevcut satır başka
  // bir kanaldan geldiyse ikinci kopya yaratılmaz ve ekstre alanları ezilmez; yalnız eksik
  // çapraz-kanal karması ve V2 kaynak izi güvenli biçimde zenginleştirilir.
  if (existingTxn && existingChannel !== null && existingChannel !== "import_v2") {
    ctx.seenCrossChannelBankIds?.add(existingTxn);
    const upd = await ctx.client.query(
      `update public.bank_transactions
          set cross_channel_dedupe_hash = coalesce(cross_channel_dedupe_hash, $2),
              value_date                = coalesce(value_date, $3::date),
              notes                     = coalesce(notes, $4),
              source_workbook_id        = coalesce(source_workbook_id, $5),
              source_sheet_id           = coalesce(source_sheet_id, $6),
              source_row_id             = coalesce(source_row_id, $7),
              legal_entity_id           = coalesce(legal_entity_id, $8),
              updated_at                = now()
        where id = $1`,
      [
        existingTxn,
        crossHash,
        v.valor_tarihi ?? null,
        str(v.notlar),
        ctx.workbookId,
        ctx.sheetId,
        ctx.importRowId,
        ctx.legalEntityId ?? null,
      ],
    );
    if (upd.rowCount !== 1) {
      throw new Error(
        `UPDATE public.bank_transactions id=${existingTxn} → ${upd.rowCount} satır etkiledi (1 bekleniyordu).`,
      );
    }
    return { id: existingTxn, created: false };
  }

  let preservedBankStatus = "unmatched";
  if (prevStatus && ["matched", "reconciled", "ignored"].includes(prevStatus)) {
    preservedBankStatus = prevStatus;
  }

  return upsertRow(ctx.client, "bank_transactions", existingTxn, {
    bank_account_id: accountId,
    txn_date: v.islem_tarihi ?? null,
    value_date: v.valor_tarihi ?? null,
    description: str(v.aciklama) ?? "(açıklamasız hareket)",
    // Ham isim olarak saklanır, taraf kaydına ÇEVRİLMEZ: ekstre açıklamasındaki isim
    // kısaltılmış ve tutarsızdır; ondan taraf üretmek yanlış eşleşme riskidir.
    counterparty_name_raw: str(v.karsi_taraf),
    amount: signedAmount,
    currency,
    // Kategori boşsa 'unknown'. Tahmin edilmez: açıklamadan kategori çıkarmak, kullanıcının
    // görmediği bir sınıflandırmayı finansal rapora sokmak olurdu.
    category: str(v.kategori) ?? "unknown",
    reference_no: str(v.referans_no),
    channel: "import_v2",
    // Eşleştirme bu katmanın işi değil; her hareket eşleşmemiş başlar.
    status: preservedBankStatus,
    dedupe_hash: fingerprint,
    cross_channel_dedupe_hash: crossHash,
    notes: str(v.notlar),
    ...(existingTxn === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
    ...lineage(ctx),
  }, true);
};

/* ── 08 · Faturalar ──────────────────────────────────────────────────────────────────── */

interface ExtractedV2InvoiceValues {
  direction: string;
  explicitInvoiceNo: string | null;
  invoiceNo: string;
  lookupInvoiceNo: string | null;
  normalizedPartyName: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: string;
  net: number;
  tax: number;
  gross: number;
  netDec: ReturnType<typeof toDecimal>;
  taxDec: ReturnType<typeof toDecimal>;
  grossDec: ReturnType<typeof toDecimal>;
}

interface ExistingInvoiceSnapshot {
  id: string;
  party_id: string;
  direction: string;
  invoice_no: string;
  issue_date: string | null;
  due_date: string | null;
  currency: string;
  net_amount: string | null;
  tax_amount: string | null;
  gross_amount: string;
  paid_amount: string;
  status: string;
  external_key: string | null;
  ubl_uuid: string | null;
  legal_entity_id: string | null;
}

function extractV2InvoiceValues(row: ParsedRow): ExtractedV2InvoiceValues | null {
  const v = row.values;
  const n = num(v.net_tutar);
  const t = num(v.vergi_tutari);
  const g = num(v.toplam_tutar);
  const nDec = n !== null ? toDecimal(n).round(2) : null;
  const tDec = t !== null ? toDecimal(t).round(2) : null;
  const gDec = g !== null ? toDecimal(g).round(2) : null;
  const netDec = nDec ?? (gDec !== null && tDec !== null ? gDec.minus(tDec).round(2) : null);
  const taxDec = tDec ?? (gDec !== null && nDec !== null ? gDec.minus(nDec).round(2) : null);
  const grossDec = gDec ?? (netDec !== null && taxDec !== null ? netDec.plus(taxDec).round(2) : null);
  if (!netDec || !taxDec || !grossDec) return null;

  const explicitInvoiceNo = str(v.fatura_no);
  const partyRaw = str(v.karsi_taraf);
  const normalizedPartyName = partyRaw
    ? partyRaw.trim().toLocaleLowerCase("tr-TR").replace(/\s+/g, " ")
    : null;

  return {
    direction: str(v.fatura_tipi) ?? "sales",
    explicitInvoiceNo,
    invoiceNo: explicitInvoiceNo ?? row.externalId ?? `(numarasız-satır-${row.rowIndex})`,
    lookupInvoiceNo: explicitInvoiceNo ?? row.externalId,
    normalizedPartyName,
    issueDate: str(v.duzenleme_tarihi),
    dueDate: str(v.vade_tarihi),
    currency: str(v.para_birimi) ?? "TRY",
    net: Number(netDec.toFixed(2)),
    tax: Number(taxDec.toFixed(2)),
    gross: Number(grossDec.toFixed(2)),
    netDec,
    taxDec,
    grossDec,
  };
}

function computeInvoiceCommercialDiffs(
  invVals: ExtractedV2InvoiceValues,
  existing: ExistingInvoiceSnapshot,
): string[] {
  const diffs: string[] = [];
  if (invVals.currency !== existing.currency) {
    diffs.push(`para birimi (mevcut: ${existing.currency}, V2: ${invVals.currency})`);
  }
  if (!invVals.grossDec.eq(toDecimal(existing.gross_amount).round(2))) {
    diffs.push(
      `toplam tutar (mevcut: ${toDecimal(existing.gross_amount).toFixed(2)}, V2: ${invVals.grossDec.toFixed(2)})`,
    );
  }
  if (existing.net_amount !== null && !invVals.netDec.eq(toDecimal(existing.net_amount).round(2))) {
    diffs.push(
      `net tutar (mevcut: ${toDecimal(existing.net_amount).toFixed(2)}, V2: ${invVals.netDec.toFixed(2)})`,
    );
  }
  if (existing.tax_amount !== null && !invVals.taxDec.eq(toDecimal(existing.tax_amount).round(2))) {
    diffs.push(
      `vergi tutarı (mevcut: ${toDecimal(existing.tax_amount).toFixed(2)}, V2: ${invVals.taxDec.toFixed(2)})`,
    );
  }
  if (invVals.issueDate !== null && existing.issue_date !== null && invVals.issueDate !== existing.issue_date) {
    diffs.push(`düzenleme tarihi (mevcut: ${existing.issue_date}, V2: ${invVals.issueDate})`);
  }
  if (invVals.dueDate !== null && existing.due_date !== null && invVals.dueDate !== existing.due_date) {
    diffs.push(`vade tarihi (mevcut: ${existing.due_date}, V2: ${invVals.dueDate})`);
  }
  return diffs;
}

/**
 * CSG-01: Hem `dryRun` hem gerçek yazma sırasında salt-okunur olarak mevcut faturayı
 * (`import_external_keys` üzerinden veya `(legal_entity_id, party_id/normalized_name, direction, invoice_no)`
 * doğal anahtarıyla) bulur ve kesinleşmiş (`status <> 'draft'`) çapraz-kaynak faturalarda
 * tutar/para birimi/tarih çelişkisini `cross_source_invoice_conflict` (`severity = 'high'`) olarak yakalar.
 */
async function inspectInvoiceMatchAndConflict(
  client: PoolClient,
  sheetName: string,
  row: ParsedRow,
  existingEntityId: string | null,
  legalEntityId: string | null,
): Promise<{
  matched: ExistingInvoiceSnapshot | null;
  matchedViaNaturalKey: boolean;
  diffs: string[];
  conflictIssue: MapperIssue | null;
}> {
  const invVals = extractV2InvoiceValues(row);
  if (!invVals) {
    return { matched: null, matchedViaNaturalKey: false, diffs: [], conflictIssue: null };
  }

  let matched: ExistingInvoiceSnapshot | null = null;
  let matchedViaNaturalKey = false;

  if (existingEntityId) {
    const byId = await client.query<ExistingInvoiceSnapshot>(
      `select i.id::text as id,
              i.party_id::text as party_id,
              i.direction,
              i.invoice_no,
              to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
              to_char(i.due_date, 'YYYY-MM-DD') as due_date,
              i.currency,
              i.net_amount::text as net_amount,
              i.tax_amount::text as tax_amount,
              i.gross_amount::text as gross_amount,
              coalesce(i.paid_amount, 0)::text as paid_amount,
              i.status,
              i.external_key,
              i.ubl_uuid,
              i.legal_entity_id::text as legal_entity_id
         from public.invoices i
        where i.id = $1`,
      [existingEntityId],
    );
    matched = byId.rows[0] ?? null;
  } else if (invVals.lookupInvoiceNo && invVals.normalizedPartyName) {
    const byNatural = await client.query<ExistingInvoiceSnapshot>(
      `select i.id::text as id,
              i.party_id::text as party_id,
              i.direction,
              i.invoice_no,
              to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
              to_char(i.due_date, 'YYYY-MM-DD') as due_date,
              i.currency,
              i.net_amount::text as net_amount,
              i.tax_amount::text as tax_amount,
              i.gross_amount::text as gross_amount,
              coalesce(i.paid_amount, 0)::text as paid_amount,
              i.status,
              i.external_key,
              i.ubl_uuid,
              i.legal_entity_id::text as legal_entity_id
         from public.invoices i
         join public.parties p on p.id = i.party_id
        where i.direction = $1
          and upper(btrim(i.invoice_no)) = upper(btrim($2))
          and i.status <> 'cancelled'
          and i.archived_at is null
          and p.normalized_name = $3
          and (
            $4::uuid is null
            or i.legal_entity_id = $4::uuid
            or (
              i.legal_entity_id is null
              and exists (
                select 1 from public.legal_entities le
                 where le.id = $4::uuid and le.is_default = true
              )
            )
          )
        order by (i.legal_entity_id = $4::uuid) desc nulls last,
                 (i.external_key is not null or i.ubl_uuid is not null) desc,
                 i.created_at asc
        limit 1`,
      [invVals.direction, invVals.lookupInvoiceNo, invVals.normalizedPartyName, legalEntityId],
    );
    matched = byNatural.rows[0] ?? null;
    matchedViaNaturalKey = matched !== null;
  }

  if (!matched || matched.status === "draft") {
    return { matched, matchedViaNaturalKey, diffs: [], conflictIssue: null };
  }

  const diffs = computeInvoiceCommercialDiffs(invVals, matched);
  const isCrossSourceOrNaturalMatch =
    matchedViaNaturalKey || matched.external_key !== null || matched.ubl_uuid !== null;

  if (diffs.length > 0 && isCrossSourceOrNaturalMatch) {
    const sourceLabel =
      matched.external_key ?? (matched.ubl_uuid ? `ubl:${matched.ubl_uuid}` : "mevcut kayıt");
    return {
      matched,
      matchedViaNaturalKey,
      diffs,
      conflictIssue: {
        type: "cross_source_invoice_conflict",
        severity: "high",
        sheet: sheetName,
        row: row.rowIndex,
        column: "Toplam Tutar",
        message:
          `'${matched.invoice_no}' numaralı kesinleşmiş fatura (durum: ${matched.status}, kaynak: ${sourceLabel}) ` +
          `ile V2 satırı çelişiyor: ${diffs.join("; ")}. Mevcut kesinleşmiş fatura değiştirilmedi (Flag, Never Mutate); ` +
          "mutabakat için inceleyin.",
      },
    };
  }

  return { matched, matchedViaNaturalKey, diffs, conflictIssue: null };
}

const writeInvoice: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const invVals = extractV2InvoiceValues(row);
  if (!invVals) {
    throw new Error(
      `08_FATURALAR satır ${row.rowIndex}: net/vergi/toplam üçlüsü tamamlanamadı. ` +
      "invoices üçünü de NOT NULL istiyor.",
    );
  }

  const projectCode = str(v.project_external_id);
  const projectId = projectCode ? await lookupExternalKey(ctx.client, "projects", projectCode) : null;

  const inspected = await inspectInvoiceMatchAndConflict(
    ctx.client,
    "08_FATURALAR",
    row,
    entityId,
    ctx.legalEntityId ?? null,
  );
  const matched = inspected.matched;

  // Eşleşen kesinleşmiş faturada (`status <> 'draft'`) ticari tutarlar/tarihler/döviz birebir aynıysa
  // ikinci kopya yaratılmaz ve `0044` `invoices_content_immutability_guard` tetiklenmeden yalnız
  // dondurulmamış iz/proje/not alanları idempotent güncellenir.
  if (matched && matched.status !== "draft" && inspected.diffs.length === 0) {
    const upd = await ctx.client.query(
      `update public.invoices
          set project_id         = coalesce($2, project_id),
              notes              = coalesce($3, notes),
              legal_entity_id    = coalesce(legal_entity_id, $4),
              source_workbook_id = $5,
              source_sheet_id    = $6,
              source_row_id      = $7,
              updated_at         = now()
        where id = $1`,
      [
        matched.id,
        projectId,
        str(v.notlar),
        ctx.legalEntityId ?? null,
        ctx.workbookId,
        ctx.sheetId,
        ctx.importRowId,
      ],
    );
    if (upd.rowCount !== 1) {
      throw new Error(
        `UPDATE public.invoices id=${matched.id} → ${upd.rowCount} satır etkiledi (1 bekleniyordu).`,
      );
    }
    return { id: matched.id, created: false };
  }

  const partyId =
    matched?.status === "draft"
      ? matched.party_id
      : await resolveParty(ctx.client, v.karsi_taraf, "company");
  if (!partyId) {
    throw new Error(`08_FATURALAR satır ${row.rowIndex}: karşı taraf boş, ama invoices.party_id NOT NULL.`);
  }

  const targetEntityId = entityId ?? matched?.id ?? null;
  let preservedPaidAmount = 0;
  let preservedInvoiceStatus = str(v.durum) ?? "draft";
  if (matched) {
    const prevPaid = toDecimal(matched.paid_amount).round(2);
    if (prevPaid.gt(0) || matched.status === "paid" || matched.status === "partial") {
      const cappedPaid = prevPaid.gt(invVals.grossDec) ? invVals.grossDec : prevPaid;
      preservedPaidAmount = Number(cappedPaid.toFixed(2));
      if (cappedPaid.gte(invVals.grossDec)) {
        preservedInvoiceStatus = "paid";
      } else if (cappedPaid.gt(0)) {
        preservedInvoiceStatus = "partial";
      } else {
        preservedInvoiceStatus = matched.status;
      }
    } else if (matched.status !== "draft" && (!str(v.durum) || str(v.durum) === "draft")) {
      preservedInvoiceStatus = matched.status;
    }
  } else if (entityId) {
    const prevInv = await ctx.client.query<{ paid_amount: string | number; status: string }>(
      "select paid_amount, status from public.invoices where id = $1",
      [entityId],
    );
    const prevRow = prevInv.rows[0];
    if (prevRow) {
      const prevPaid = toDecimal(prevRow.paid_amount ?? 0).round(2);
      if (prevPaid.gt(0) || prevRow.status === "paid" || prevRow.status === "partial") {
        const cappedPaid = prevPaid.gt(invVals.grossDec) ? invVals.grossDec : prevPaid;
        preservedPaidAmount = Number(cappedPaid.toFixed(2));
        if (cappedPaid.gte(invVals.grossDec)) {
          preservedInvoiceStatus = "paid";
        } else if (cappedPaid.gt(0)) {
          preservedInvoiceStatus = "partial";
        } else {
          preservedInvoiceStatus = prevRow.status;
        }
      } else if (prevRow.status !== "draft" && (!str(v.durum) || str(v.durum) === "draft")) {
        preservedInvoiceStatus = prevRow.status;
      }
    }
  }

  return upsertRow(ctx.client, "invoices", targetEntityId, {
    direction: invVals.direction,
    // Fatura numarası boş olamaz (btrim(invoice_no) <> ''). Kullanıcı kodu varsa o, yoksa
    // satırın kaynağından türetilmiş bir yer tutucu — uydurma bir numara değil, "bu satır
    // numarasız geldi" diyen okunabilir bir işaret.
    invoice_no: invVals.invoiceNo,
    party_id: partyId,
    project_id: projectId,
    issue_date: v.duzenleme_tarihi ?? null,
    due_date: v.vade_tarihi ?? null,
    currency: invVals.currency,
    net_amount: invVals.net,
    tax_amount: invVals.tax,
    gross_amount: invVals.gross,
    // Tahsilat bu import'un konusu değil. 0 yazmak "hiç ödenmedi" demek ve şu an doğru olan
    // tek şey bu: fatura yeni kaydediliyor, tahsilat kaydı ayrı bir olay.
    paid_amount: preservedPaidAmount,
    status: preservedInvoiceStatus,
    notes: str(v.notlar),
    ...(targetEntityId === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
    ...lineage(ctx),
  }, true);
};

/* ── 09 · Siparişler ─────────────────────────────────────────────────────────────────── */

/**
 * `code` NOT NULL ve eşsiz olan tablolar için kod türetir.
 *
 * Sırayla: kullanıcının yazdığı kod, kendi kayıt kodu, son çare olarak addan üretilmiş
 * okunabilir bir kod. Rastgele bir kimlik ÜRETİLMEZ — kullanıcı o kodu ekranda görecek.
 */
function deriveCode(explicit: unknown, externalId: string | null, name: unknown, rowIndex: number): string {
  const e = str(explicit);
  if (e) return e;
  if (externalId) return externalId;
  const n = str(name);
  if (n) {
    const slug = n.trim().toLocaleUpperCase("tr-TR").replace(/\s+/g, "-").slice(0, 40);
    return slug;
  }
  return `SATIR-${rowIndex}`;
}

const writeOrder: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const projectCode = str(v.project_external_id);
  const code = deriveCode(v.siparis_no, row.externalId, v.karsi_taraf, row.rowIndex);
  return upsertRow(ctx.client, "orders",
    entityId ?? await findByNaturalKey(ctx.client, "orders", { code }), {
    code,
    party_id: await resolveParty(ctx.client, v.karsi_taraf, "company"),
    project_id: projectCode ? await lookupExternalKey(ctx.client, "projects", projectCode) : null,
    order_date: v.siparis_tarihi ?? null,
    expected_delivery_date: v.beklenen_tarih ?? null,
    order_amount: num(v.toplam_tutar),
    currency: str(v.para_birimi) ?? "TRY",
    fulfillment_stage: str(v.durum) ?? "open",
    notes: str(v.notlar),
  }, true);
};

/* ── 10 · Ürünler ────────────────────────────────────────────────────────────────────── */

const writeProduct: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const code = deriveCode(v.sku, row.externalId, v.urun_adi, row.rowIndex);
  return upsertRow(ctx.client, "products",
    entityId ?? await findByNaturalKey(ctx.client, "products", { code }), {
    code,
    name: str(v.urun_adi) ?? "(adsız ürün)",
    unit: str(v.birim) ?? "ADET",
    unit_cost: num(v.standart_maliyet),
    unit_price: num(v.satis_fiyati),
    currency: str(v.para_birimi) ?? "TRY",
    is_active: v.aktif === null || v.aktif === undefined ? true : Boolean(v.aktif),
    notes: str(v.notlar),
  }, true);
};

/* ── 11 · Projeler ───────────────────────────────────────────────────────────────────── */

const writeProject: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const code = deriveCode(null, row.externalId, v.proje_adi, row.rowIndex);
  const existingProject = entityId ?? await findByNaturalKey(ctx.client, "projects", { code });
  return upsertRow(ctx.client, "projects", existingProject, {
    code,
    name: str(v.proje_adi) ?? "(adsız proje)",
    party_id: await resolveParty(ctx.client, v.musteri, "customer"),
    contract_value: num(v.sozlesme_degeri),
    budget_cost: num(v.butce_maliyeti),
    currency: str(v.para_birimi) ?? "TRY",
    start_date: v.baslangic_tarihi ?? null,
    end_date: v.bitis_tarihi ?? null,
    notes: str(v.notlar),
    ...(existingProject === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
  }, true);
};

/* ── 12 · Bütçe ──────────────────────────────────────────────────────────────────────── */

/**
 * Senaryo bir SATIR alanı değil, BÜTÇE BAŞLIĞIDIR.
 *
 * `budget_lines` bir `budgets` kaydına bağlı ve o kayıt (ad, mali yıl) ikilisiyle eşsiz.
 * "2026 base_case" bir bütçedir, "2026 worst_case" başkası. Senaryoyu satıra yazmaya
 * çalışmak, aynı bütçe içinde çelişen iki planı karıştırmak olurdu.
 */
async function resolveBudget(
  ctx: WriteContext, scenario: unknown, period: unknown, currency: unknown,
): Promise<string> {
  const name = str(scenario) ?? "import";
  const year = typeof period === "string" && /^\d{4}/.test(period)
    ? Number(period.slice(0, 4))
    : new Date().getUTCFullYear();

  const found = await ctx.client.query<{ id: string }>(
    `select id::text as id
       from public.budgets
      where name = $1
        and fiscal_year = $2
        and (
          $3::uuid is null
          or legal_entity_id = $3::uuid
          or (
            legal_entity_id is null
            and exists (
              select 1 from public.legal_entities le
               where le.id = $3::uuid and le.is_default = true
            )
          )
        )
      limit 1`,
    [name, year, ctx.legalEntityId ?? null],
  );
  if (found.rows[0]?.id) return found.rows[0].id;

  if (ctx.legalEntityId) {
    const r = await ctx.client.query<{ id: string }>(
      `insert into public.budgets (name, fiscal_year, period_kind, currency, legal_entity_id)
       values ($1, $2, $3, $4, $5)
       on conflict (name, fiscal_year) do update set period_kind = public.budgets.period_kind
       returning id`,
      [name, year, "monthly", str(currency) ?? "TRY", ctx.legalEntityId],
    );
    return r.rows[0].id;
  }

  const r = await ctx.client.query<{ id: string }>(
    `insert into public.budgets (name, fiscal_year, period_kind, currency)
     values ($1, $2, $3, $4)
     on conflict (name, fiscal_year) do update set period_kind = public.budgets.period_kind
     returning id`,
    [name, year, "monthly", str(currency) ?? "TRY"],
  );
  return r.rows[0].id;
}

const writeBudgetLine: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const amount = num(v.tutar);
  if (amount === null) {
    throw new Error(`12_BUTCE satır ${row.rowIndex}: tutar boş, ama budget_lines.amount NOT NULL.`);
  }

  return upsertRow(ctx.client, "budget_lines", entityId, {
    budget_id: await resolveBudget(ctx, v.senaryo, v.donem, v.para_birimi),
    period_start: monthStart(v.donem),
    direction: str(v.yon) ?? "expense",
    amount,
    currency: str(v.para_birimi) ?? "TRY",
    category_id: await resolveCategory(ctx.client, v.kategori, "other"),
    // Import edilen bir bütçe taslaktır. Onay ayrı bir eylemdir ve `approved_at`/`approved_by`
    // ister; toplu import kimin onayladığını bilemez.
    version_no: 1,
    version_status: "draft",
    notes: str(v.notlar),
  }, true);
};

/* ── 13 · Döviz pozisyonu ────────────────────────────────────────────────────────────── */

const writeFxPosition: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const amount = num(v.doviz_tutari);
  if (amount === null) {
    throw new Error(`13_FX_POZISYONU satır ${row.rowIndex}: döviz tutarı boş, ama fx_positions.amount NOT NULL.`);
  }
  const positionKind = str(v.pozisyon_tipi) ?? "other";
  // `fx_positions.amount` işaretli döviz maruziyetidir (0066: pozitif = varlık/alacak,
  // negatif = borç/kredi yükümlülüğü); şablonda `payable` ve `loan` satırları işaretsiz
  // girildiğinde borç yönü işarete taşınır, `try_karsiligi` ise saklanmayıp kurla hesaplanır (G06).
  const signedAmount =
    (positionKind === "payable" || positionKind === "loan") && amount > 0
      ? -Math.abs(amount)
      : amount;
  return upsertRow(ctx.client, "fx_positions", entityId, {
    currency: str(v.para_birimi) ?? "USD",
    amount: signedAmount,
    position_kind: positionKind,
    as_of_date: v.tarih ?? null,
    entry_rate: num(v.try_kuru),
    counterparty_party_id: await resolveParty(ctx.client, v.karsi_taraf, "company"),
    source_note: str(v.referans),
  }, true);
};

/* ── 14 · Kapasite (üretim parçaları) ────────────────────────────────────────────────── */

function normRatio(raw: unknown): number | null {
  const n = num(raw);
  if (n === null) return null;
  return n > 2 ? Number(toDecimal(n).div(100).round(4).toFixed(4)) : n;
}

const writeProductionPart: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const partCode = str(v.parca_kodu);
  let resolvedEntityId = entityId;
  if (!resolvedEntityId && partCode) {
    const codeKey = partCode.toLocaleUpperCase("tr-TR");
    const collisionInSameSheet = ctx.seenPartCodes?.has(codeKey) ?? false;
    ctx.seenPartCodes?.add(codeKey);
    if (!collisionInSameSheet) {
      const byCode = await ctx.client.query<{ id: string }>(
        `select id from public.production_parts
          where lower(part_code) = lower($1)
          order by created_at asc
          limit 1`,
        [partCode],
      );
      resolvedEntityId = byCode.rows[0]?.id ?? null;
    }
  } else if (partCode) {
    ctx.seenPartCodes?.add(partCode.toLocaleUpperCase("tr-TR"));
  }

  return upsertRow(ctx.client, "production_parts", resolvedEntityId, {
    part_code: partCode,
    part_name: str(v.parca_adi) ?? partCode ?? "(adsız parça)",
    quantity: num(v.adet),
    // BOŞ ≠ SIFIR burada da geçerli: ölçülmemiş süre null kalır, "0 dakika" yazılmaz.
    torna_minutes: num(v.torna_dk),
    freze_minutes: num(v.freze_dk),
    other_operation_minutes: num(v.diger_operasyon_dk),
    unit_sale_price: num(v.satis_fiyati),
    currency: str(v.para_birimi) ?? "TRY",
    efficiency_rate: normRatio(v.verim_orani),
    work_days_per_month: num(v.calisma_gunu),
    shift_count: num(v.vardiya_sayisi),
    notes: str(v.notlar),
    ...lineage(ctx),
  }, false);
};

/* ── 16 · Makine & Yıllık ROI Snapshot Köprüsü (F2.7 / FND-02 / DEC-F04-05 / G09) ───── */

interface MachineRoiRowInspection {
  unratedFxIssue: MapperIssue | null;
}

function inspectMachineRoiSheetRows(
  sheet: SheetResult,
  spotRates: SpotRateMap,
): Map<ParsedRow, MachineRoiRowInspection> {
  const out = new Map<ParsedRow, MachineRoiRowInspection>();
  if (sheet.family !== "machine_roi") return out;

  for (const row of sheet.rows) {
    if (row.status !== "ready") continue;
    const ccy = normalizeCurrency(str(row.values.para_birimi) ?? "TRY");
    let unratedFxIssue: MapperIssue | null = null;
    if (ccy !== "TRY" && !(spotRates[ccy] && spotRates[ccy].rate > 0)) {
      unratedFxIssue = {
        type: "unrated_foreign_roi_item",
        severity: "medium",
        sheet: sheet.sheet,
        row: row.rowIndex,
        column: "Para Birimi",
        message:
          `16_MAKINE_ROI satır ${row.rowIndex}: '${ccy}' para birimi için güncel TCMB döviz kuru ` +
          "bulunamadı. Makine varlığı kaydedildi ancak yıllık ROI snapshot hesabına 1:1 TRY " +
          "karıştırılmadı (incelemeye alındı); kur güncellendiğinde gerçek TRY karşılığıyla hesaplanacaktır.",
      };
    }
    out.set(row, { unratedFxIssue });
  }
  return out;
}

const writeMachineAsset: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const name = str(v.makine_adi) ?? "(adsız makine)";
  const nameKey = name.trim().toLocaleLowerCase("tr-TR");
  // `machine_assets.name` eşsizdir (0010). Kod bağlaması yoksa doğal anahtardan (büyük/küçük
  // harf duyarsız ad eşleşmesiyle) bulunur ve bağlanır — aynı dosyada aynı ad çakışması hariç.
  let resolvedEntityId = entityId;
  if (!resolvedEntityId) {
    const collisionInSameSheet = ctx.seenMachineNames?.has(nameKey) ?? false;
    ctx.seenMachineNames?.add(nameKey);
    if (!collisionInSameSheet) {
      const byLower = await ctx.client.query<{ id: string }>(
        `select id from public.machine_assets where lower(name) = lower($1) order by created_at asc limit 1`,
        [name],
      );
      resolvedEntityId =
        byLower.rows[0]?.id ?? (await findByNaturalKey(ctx.client, "machine_assets", { name }));
    }
  } else {
    ctx.seenMachineNames?.add(nameKey);
  }

  const purchaseCost = num(v.alis_bedeli);
  const purchaseDate = str(v.alis_tarihi);
  const currency = normalizeCurrency(str(v.para_birimi) ?? "TRY");
  const monthlyRevenue = num(v.aylik_gelir);
  const monthlyOperatingCost = num(v.aylik_operasyon_maliyeti);
  const annualMaintenanceCost = num(v.yillik_bakim_maliyeti);
  const usefulLifeMonths = num(v.faydali_omur_ay);
  const rawNotes = str(v.notlar);

  const assetOutcome = await upsertRow(
    ctx.client,
    "machine_assets",
    resolvedEntityId,
    {
      name,
      purchase_cost: purchaseCost,
      machine_code: str(v.makine_kodu),
      purchase_date: purchaseDate,
      currency,
      monthly_revenue: monthlyRevenue,
      monthly_operating_cost: monthlyOperatingCost,
      annual_maintenance_cost: annualMaintenanceCost,
      utilization_rate: normRatio(v.kullanim_orani),
      useful_life_months: usefulLifeMonths,
      is_active: v.aktif === null || v.aktif === undefined ? true : Boolean(v.aktif),
      notes: rawNotes,
    },
    false,
  );

  // DEC-F04-05 & FND-02: V2 `16_MAKINE_ROI` kaydıyla aynı işlem içinde `machine_roi_snapshots`
  // yıllık baz kaydı üretilir/güncellenir (`(machine_asset_id, snapshot_year)` üzerinde tekil).
  const snapshotYear = ctx.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
  const fxRateToTry =
    currency === "TRY" ? 1 : ctx.spotRates?.[currency]?.rate ?? null;
  const evalRoi = evaluateMachineAnnualizedRoi({
    purchaseCost,
    monthlyRevenue,
    monthlyOperatingCost,
    annualMaintenanceCost,
    purchaseDate,
    evaluationYear: snapshotYear,
    currency,
    fxRateToTry,
  });

  const derivedYears =
    usefulLifeMonths !== null && usefulLifeMonths > 0
      ? Math.round(usefulLifeMonths / 12)
      : null;
  const usefulLifeYears =
    derivedYears !== null ? Math.min(30, Math.max(1, derivedYears)) : null;

  const snapshotNotes =
    [rawNotes, evalRoi.comparisonNote].filter((part): part is string => Boolean(part)).join(" · ") ||
    null;

  await ctx.client.query(
    `insert into public.machine_roi_snapshots
       (machine_asset_id, snapshot_year, revenue, cost, remaining, tax, net_after_tax,
        confidence, source_workbook_id, source_sheet_id, notes,
        useful_life_years, discount_rate_pct, annual_depreciation, tax_shield_amount,
        npv_try, irr_pct, discounted_payback_months)
     values ($1, $2, $3, $4, $5, null, $5, $6, $7, $8, $9, $10, null, null, null, null, null, null)
     on conflict (machine_asset_id, snapshot_year) do update
       set revenue = excluded.revenue,
           cost = excluded.cost,
           remaining = excluded.remaining,
           tax = null,
           net_after_tax = excluded.net_after_tax,
           confidence = excluded.confidence,
           source_workbook_id = excluded.source_workbook_id,
           source_sheet_id = excluded.source_sheet_id,
           notes = excluded.notes,
           useful_life_years = excluded.useful_life_years,
           discount_rate_pct = null,
           annual_depreciation = null,
           tax_shield_amount = null,
           npv_try = null,
           irr_pct = null,
           discounted_payback_months = null`,
    [
      assetOutcome.id,
      snapshotYear,
      evalRoi.annualRevenueTry,
      evalRoi.annualCostTry,
      evalRoi.annualOperatingNetTry,
      evalRoi.snapshotConfidence,
      ctx.workbookId,
      ctx.sheetId,
      snapshotNotes,
      usefulLifeYears,
    ],
  );

  return assetOutcome;
};

/* ── 15 · Sabit maliyet kalemleri & kanonik kategori sözlüğü (DEC-F04-04 / F2.6) ────── */

export interface CanonicalCostCategorySpec {
  readonly code: string;
  readonly label: string;
  readonly aliases: readonly string[];
}

export const CANONICAL_V2_COST_CATEGORIES: readonly CanonicalCostCategorySpec[] = Object.freeze([
  {
    code: "labor",
    label: "İşçilik ve Personel",
    aliases: [
      "iscilik",
      "atolye iscilik",
      "atolye iscilik ve enerji",
      "iscilik ve enerji",
      "iscilik ve personel",
      "personel",
      "personel gideri",
      "personel giderleri",
      "maas",
      "maas ve sgk",
      "ucret",
      "sgk",
      "direkt iscilik",
      "endirekt iscilik",
      "fazla mesai",
      "mesai",
      "mesai iscilik",
    ],
  },
  {
    code: "food",
    label: "Yemek ve İaşe",
    aliases: ["yemek", "yemek gideri", "personel yemek", "iase", "yemek ve iase"],
  },
  {
    code: "shuttle",
    label: "Servis ve Ulaşım",
    aliases: ["servis", "servis gideri", "personel servis", "ulasim", "servis ve ulasim", "nakliye"],
  },
  {
    code: "insurance",
    label: "Sigorta ve İSG",
    aliases: [
      "sigorta",
      "saglik sigortasi",
      "makine sigortasi",
      "isyeri sigortasi",
      "kasko",
      "isg",
      "is sagligi ve guvenligi",
      "sigorta ve isg",
    ],
  },
  {
    code: "rent",
    label: "Kira",
    aliases: ["kira", "kira gideri", "fabrika kirasi", "atolye kirasi", "isyeri kirasi", "depo kirasi", "stopaj"],
  },
  {
    code: "energy",
    label: "Elektrik ve Enerji",
    aliases: [
      "elektrik",
      "enerji",
      "elektrik ve enerji",
      "elektrik enerji",
      "dogalgaz",
      "su",
      "yakit",
      "endustriyel enerji",
    ],
  },
  {
    code: "maintenance",
    label: "Bakım ve Onarım",
    aliases: [
      "bakim",
      "onarim",
      "bakim onarim",
      "bakim ve onarim",
      "makine bakim",
      "makine bakim onarim",
      "periyodik bakim",
      "kalibrasyon",
    ],
  },
  {
    code: "depreciation",
    label: "Amortisman",
    aliases: ["amortisman", "makine amortismani", "ekipman amortismani", "yipranma"],
  },
  {
    code: "manufacturing_overhead",
    label: "Sabit Genel Üretim",
    aliases: [
      "genel uretim",
      "sabit genel uretim",
      "genel uretim gideri",
      "genel uretim giderleri",
      "mesaili toplam uretim gideri",
      "toplam uretim gideri",
      "uretim genel gider",
      "atolye genel gider",
    ],
  },
  {
    code: "admin_overhead",
    label: "Genel Yönetim",
    aliases: [
      "genel yonetim",
      "genel yonetim gideri",
      "genel yonetim giderleri",
      "idari gider",
      "idari giderler",
      "muhasebe",
      "musavirlik",
      "iletisim",
      "internet",
      "ofis giderleri",
      "vergi resim harc",
    ],
  },
  {
    code: "consumables",
    label: "Malzeme ve Sarf",
    aliases: [
      "malzeme",
      "sarf",
      "malzeme sarf",
      "malzeme ve sarf",
      "sarf malzeme",
      "sarf malzemesi",
      "kesici takim",
      "takim",
      "sogutma sivisi",
      "yag",
      "ambalaj",
      "yardimci malzeme",
    ],
  },
  {
    code: "financing",
    label: "Finansman",
    aliases: [
      "finansman",
      "finansman gideri",
      "finansman giderleri",
      "kredi faizi",
      "leasing",
      "banka komisyonu",
    ],
  },
  {
    code: "other_fixed",
    label: "Diğer Sabit",
    aliases: [
      "diger sabit",
      "diger sabit gider",
      "diger sabit giderler",
      "diger sabit maliyet",
      "sabit diger",
    ],
  },
  {
    code: "other_variable",
    label: "Diğer Değişken",
    aliases: [
      "diger degisken",
      "diger degisken gider",
      "diger degisken giderler",
      "diger degisken maliyet",
      "degisken diger",
    ],
  },
]);

export function normalizeCostCategoryKey(raw: string): string {
  return raw
    .trim()
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/[â]/g, "a")
    .replace(/[î]/g, "i")
    .replace(/[û]/g, "u")
    .replace(/[/\\,&+\-_.()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const COST_CATEGORY_LOOKUP: ReadonlyMap<string, CanonicalCostCategorySpec> = (() => {
  const map = new Map<string, CanonicalCostCategorySpec>();
  for (const spec of CANONICAL_V2_COST_CATEGORIES) {
    map.set(normalizeCostCategoryKey(spec.label), spec);
    for (const alias of spec.aliases) {
      map.set(normalizeCostCategoryKey(alias), spec);
    }
  }
  return map;
})();

export function resolveCanonicalCostCategory(raw: unknown): CanonicalCostCategorySpec | null {
  if (typeof raw !== "string") return null;
  const key = normalizeCostCategoryKey(raw);
  if (!key) return null;
  return COST_CATEGORY_LOOKUP.get(key) ?? null;
}

interface CostRowInspection {
  unknownCategoryIssue: MapperIssue | null;
  unratedFxIssue: MapperIssue | null;
  scenarioParamConflictIssue: MapperIssue | null;
}

function inspectCostSheetRows(
  sheet: SheetResult,
  spotRates: SpotRateMap,
): Map<ParsedRow, CostRowInspection> {
  const out = new Map<ParsedRow, CostRowInspection>();
  if (sheet.family !== "cost") return out;

  const scenarioParams = new Map<string, { hours: number | null; eff: number | null; firstRow: number }>();

  for (const row of sheet.rows) {
    if (row.status !== "ready") continue;
    const rawCat = str(row.values.maliyet_kategorisi);
    const canonical = resolveCanonicalCostCategory(rawCat);
    if (!canonical) {
      out.set(row, {
        unknownCategoryIssue: {
          type: "unknown_cost_category",
          severity: "medium",
          sheet: sheet.sheet,
          row: row.rowIndex,
          column: "Maliyet Kategorisi",
          message:
            `15_MALIYET satır ${row.rowIndex}: '${rawCat ?? ""}' kanonik maliyet kategori sözlüğünde ` +
            "tanımlı değil. Satır uydurma bir sınıfa sokulmadı ve başabaş toplamına eklenmedi; " +
            "kategori eşlemesini inceleyin.",
        },
        unratedFxIssue: null,
        scenarioParamConflictIssue: null,
      });
      continue;
    }

    const scenario = str(row.values.senaryo) ?? "normal";
    const rowHours = num(row.values.aylik_calisma_saati);
    const rowEff = normRatio(row.values.verim_orani);
    let scenarioParamConflictIssue: MapperIssue | null = null;

    const prev = scenarioParams.get(scenario);
    if (!prev) {
      scenarioParams.set(scenario, {
        hours: rowHours,
        eff: rowEff,
        firstRow: row.rowIndex,
      });
    } else {
      const hoursMismatch =
        rowHours !== null && prev.hours !== null && Math.abs(rowHours - prev.hours) > 1e-6;
      const effMismatch =
        rowEff !== null && prev.eff !== null && Math.abs(rowEff - prev.eff) > 1e-6;
      if (hoursMismatch || effMismatch) {
        scenarioParamConflictIssue = {
          type: "reconciliation_mismatch",
          severity: "medium",
          sheet: sheet.sheet,
          row: row.rowIndex,
          column: hoursMismatch ? "Aylık Çalışma Saati" : "Verim Oranı",
          message:
            `15_MALIYET '${scenario}' senaryosunda satır ${row.rowIndex} kapasite parametresi ` +
            `(saat=${rowHours ?? "—"}, verim=${rowEff ?? "—"}) satır ${prev.firstRow} ` +
            `(saat=${prev.hours ?? "—"}, verim=${prev.eff ?? "—"}) ile çelişiyor. ` +
            "Kaynak değerler değiştirilmedi; senaryo parametre tutarlılığını inceleyin.",
        };
      }
      if (prev.hours === null && rowHours !== null) prev.hours = rowHours;
      if (prev.eff === null && rowEff !== null) prev.eff = rowEff;
    }

    const ccy = normalizeCurrency(str(row.values.para_birimi) ?? "TRY");
    let unratedFxIssue: MapperIssue | null = null;
    if (ccy !== "TRY" && !(spotRates[ccy] && spotRates[ccy].rate > 0)) {
      unratedFxIssue = {
        type: "unrated_foreign_cost_item",
        severity: "medium",
        sheet: sheet.sheet,
        row: row.rowIndex,
        column: "Para Birimi",
        message:
          `15_MALIYET satır ${row.rowIndex}: '${ccy}' para birimi için güncel TCMB döviz kuru ` +
          "bulunamadı. Kalem 1:1 TRY toplamına katılmadı (başabaş hesabından hariç tutuldu); " +
          "kur güncellendiğinde otomatik dahil edilecektir.",
      };
    }

    out.set(row, {
      unknownCategoryIssue: null,
      unratedFxIssue,
      scenarioParamConflictIssue,
    });
  }

  return out;
}

const writeCostModelItem: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const scenario = str(v.senaryo) ?? "normal";
  const category = str(v.maliyet_kategorisi);
  if (!category) {
    throw new Error(`15_MALIYET satır ${row.rowIndex}: maliyet kategorisi boş.`);
  }
  const monthlyAmount = num(v.aylik_tutar);
  if (monthlyAmount === null) {
    throw new Error(`15_MALIYET satır ${row.rowIndex}: aylık tutar boş, ama cost_model_items.monthly_amount NOT NULL.`);
  }

  const existingModel = await ctx.client.query<{ id: string }>(
    `select id from public.cost_models
      where scenario_type = $1 and source_sheet_id is null
      order by created_at asc limit 1`,
    [scenario],
  );
  let costModelId: string;
  if ((existingModel.rowCount ?? 0) > 0) {
    costModelId = existingModel.rows[0].id;
  } else {
    const capRes = await ctx.client.query<{ id: string }>(
      `select id from public.capacity_models
        where coalesce(scenario_type, 'normal') = $1
        order by (source_sheet_id is null) desc, created_at desc
        limit 1`,
      [scenario],
    );
    const insModel = await ctx.client.query<{ id: string }>(
      `insert into public.cost_models
         (capacity_model_id, model_name, scenario_type, source_workbook_id)
       values ($1, $2, $3, $4)
       returning id`,
      [capRes.rows[0]?.id ?? null, `Maliyet Modeli (${scenario})`, scenario, ctx.workbookId],
    );
    costModelId = insModel.rows[0].id;
  }

  const desc = str(v.aciklama);
  let resolvedEntityId = entityId;
  const naturalSlotKey = `${costModelId}|${scenario}|${normalizeCostCategoryKey(category)}|${(desc ?? "").toLocaleLowerCase("tr-TR")}`;
  if (!resolvedEntityId) {
    const collisionInSameSheet = ctx.seenCostItemKeys?.has(naturalSlotKey) ?? false;
    ctx.seenCostItemKeys?.add(naturalSlotKey);
    if (!collisionInSameSheet) {
      const byNat = await ctx.client.query<{ id: string }>(
        `select id from public.cost_model_items
          where cost_model_id = $1
            and scenario_type = $2
            and lower(cost_category) = lower($3)
            and coalesce(lower(description), '') = coalesce(lower($4), '')
          order by created_at asc
          limit 1`,
        [costModelId, scenario, category, desc],
      );
      resolvedEntityId = byNat.rows[0]?.id ?? null;
    }
  } else {
    ctx.seenCostItemKeys?.add(naturalSlotKey);
  }

  const res = await upsertRow(ctx.client, "cost_model_items", resolvedEntityId, {
    cost_model_id: costModelId,
    scenario_type: scenario,
    cost_category: category,
    description: desc,
    monthly_amount: monthlyAmount,
    currency: str(v.para_birimi) ?? "TRY",
    staff_count: num(v.personel_sayisi),
    monthly_work_hours: num(v.aylik_calisma_saati),
    efficiency_rate: normRatio(v.verim_orani),
    notes: str(v.notlar),
    created_by: ctx.actorId,
    ...lineage(ctx),
  }, true);

  await recomputeCostModelRollup(ctx.client, costModelId);
  return res;
};

/* ── 17 · Rotatif kredi limitleri (0103 credit_facilities + facility_movements senkronu) ─ */

const writeCreditFacility: FamilyWriter = async (ctx, row, entityId) => {
  const v = row.values;
  const name = str(v.limit_adi);
  if (!name) {
    throw new Error(`17_KREDI_LIMITLERI satır ${row.rowIndex}: limit adı boş, ama credit_facilities.name NOT NULL.`);
  }
  const limitAmount = num(v.toplam_limit);
  if (limitAmount === null) {
    throw new Error(`17_KREDI_LIMITLERI satır ${row.rowIndex}: toplam limit boş, ama credit_facilities.limit_amount NOT NULL.`);
  }
  const currency = str(v.para_birimi) ?? "TRY";
  const targetStatus = str(v.durum) ?? "active";
  const drawnTarget = num(v.kullanilan_tutar);
  const lenderPartyId = await resolveParty(ctx.client, v.banka, "bank");

  // Yeni limitte başlangıç kullanımı > 0 ve hedef durum aktif değilse (örn. dondurulmuş limit),
  // önce aktif açıp hareketi işledikten sonra hedef duruma geçiriyoruz ki trigger kalkanı korunsun.
  const needsDeferredStatus = !entityId && drawnTarget !== null && drawnTarget > 0 && targetStatus !== "active";

  const upserted = await upsertRow(ctx.client, "credit_facilities", entityId, {
    name,
    lender_party_id: lenderPartyId,
    facility_type: str(v.limit_tipi) ?? "revolving",
    limit_amount: limitAmount,
    currency,
    interest_rate: num(v.faiz_orani),
    commission_rate: num(v.komisyon_orani),
    start_date: v.baslangic_tarihi ?? null,
    expiry_date: v.bitis_tarihi ?? null,
    status: needsDeferredStatus ? "active" : targetStatus,
    notes: str(v.notlar),
    ...(entityId === null && ctx.legalEntityId ? { legal_entity_id: ctx.legalEntityId } : {}),
  }, true);

  if (drawnTarget !== null) {
    const prevDrawnRes = await ctx.client.query<{ drawn_amount: string | number; status: string }>(
      `select drawn_amount, status from public.credit_facilities where id = $1`,
      [upserted.id],
    );
    const currentDrawn = Number(prevDrawnRes.rows[0]?.drawn_amount ?? 0);
    const currentStatus = prevDrawnRes.rows[0]?.status ?? "active";
    const delta = toDecimal(drawnTarget).minus(toDecimal(currentDrawn)).round(2);
    const movementDate = (typeof v.baslangic_tarihi === "string" && v.baslangic_tarihi)
      ? v.baslangic_tarihi
      : new Date().toISOString().slice(0, 10);

    if (delta.gt(0) && currentStatus === "active") {
      await ctx.client.query(
        `insert into public.facility_movements
           (facility_id, movement_type, movement_date, amount, currency, notes, created_by)
         values ($1, 'drawdown', $2::date, $3, $4, $5, $6)`,
        [
          upserted.id,
          movementDate,
          Number(delta.toFixed(2)),
          currency,
          "Standart Import V2 bakiye senkronizasyonu (kullanım)",
          ctx.actorId,
        ],
      );
    } else if (delta.lt(0)) {
      await ctx.client.query(
        `insert into public.facility_movements
           (facility_id, movement_type, movement_date, amount, currency, notes, created_by)
         values ($1, 'repayment', $2::date, $3, $4, $5, $6)`,
        [
          upserted.id,
          movementDate,
          Number(delta.abs().toFixed(2)),
          currency,
          "Standart Import V2 bakiye senkronizasyonu (geri ödeme)",
          ctx.actorId,
        ],
      );
    }
  }

  if (needsDeferredStatus) {
    await ctx.client.query(
      `update public.credit_facilities set status = $2 where id = $1`,
      [upserted.id, targetStatus],
    );
  }

  return upserted;
};

export const FAMILY_WRITERS: Readonly<Record<string, FamilyWriter>> = Object.freeze({
  payments: writePayment,
  checks: writeCheck,
  loans: writeLoan,
  loan_installments: writeLoanInstallment,
  cashflow: writeCashflowLine,
  bank_accounts: writeBankAccount,
  bank_transactions: writeBankTransaction,
  invoices: writeInvoice,
  orders: writeOrder,
  products: writeProduct,
  projects: writeProject,
  budget: writeBudgetLine,
  fx: writeFxPosition,
  capacity: writeProductionPart,
  cost: writeCostModelItem,
  machine_roi: writeMachineAsset,
  credit_facilities: writeCreditFacility,
});

/**
 * Sayfaların YAZILMA sırası — numara sırası değil, BAĞIMLILIK sırası.
 *
 * Bir satır başka bir sayfanın kaydına atıf yaparsa (fatura → proje, taksit → kredi,
 * hareket → hesap), atıf edilen kayıt DEFTERDE olmalı; yoksa arama boş döner ve bağ
 * kurulamaz. Numara sırası bunu garanti etmiyor: 08_FATURALAR projeye atıf yapıyor ama
 * projeler 11. sayfada.
 *
 * Bu yüzden önce atıf EDİLENLER yazılır.
 */
export const SHEET_WRITE_ORDER: readonly string[] = Object.freeze([
  "10_URUNLER",            // kimseye atıf yapmaz
  "11_PROJELER",           // 08 ve 09 buna atıf yapıyor
  "06_BANKA_HESAPLARI",    // 07 buna atıf yapıyor
  "03_KREDILER",           // 04 buna atıf yapıyor
  "01_ODEMELER",
  "02_CEKLER",
  "04_KREDI_TAKSITLERI",
  "05_NAKIT_AKISI",
  "07_BANKA_HAREKETLERI",
  "08_FATURALAR",
  "09_SIPARISLER",
  "12_BUTCE",
  "13_FX_POZISYONU",
  "14_KAPASITE",
  "15_MALIYET",
  "16_MAKINE_ROI",
  "17_KREDI_LIMITLERI",
]);

/* ── Hazırlık katmanı ────────────────────────────────────────────────────────────────── */

async function stageWorkbook(
  client: PoolClient, opts: MapperOptions, parsed: WorkbookParseResult,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `insert into public.source_workbooks (original_filename, file_sha256, imported_by, status, notes)
     values ($1, $2, $3, 'parsed', $4) returning id`,
    [opts.filename, opts.fileSha256 ?? null, opts.actorId,
      `Standart Import V2 · şema ${parsed.schemaName} v${parsed.schemaVersion} · şablon ${parsed.templateVersion ?? "?"}`],
  );
  return r.rows[0].id;
}

async function stageSheet(
  client: PoolClient, workbookId: string, sheet: SheetResult, index: number,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `insert into public.source_sheets
       (workbook_id, sheet_name, sheet_name_normalized, sheet_index, row_count, column_count,
        detected_type, parse_confidence)
     values ($1,$2,$3,$4,$5,$6,'standard_import_v2','high') returning id`,
    // Aile adı buraya yazılır: `detected_type` sözlüğü legacy tespit edicinin tahminleri için
    // yazılmış ve 16 V2 ailesini taşımıyor (bkz. 0089).
    [workbookId, sheet.sheet, sheet.family, index, sheet.rowsRead, sheet.headerRow.length],
  );
  return r.rows[0].id;
}

async function stageRow(
  client: PoolClient, workbookId: string, sheetId: string, family: string, row: ParsedRow,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `insert into public.import_rows
       (workbook_id, sheet_id, row_index, row_json, detected_entity_type, mapping_status, notes)
     values ($1,$2,$3,$4,$5,'unmapped',$6) returning id`,
    [workbookId, sheetId, row.rowIndex, JSON.stringify(row.raw), family,
      row.externalId ? `external_id=${row.externalId}` : null],
  );
  return r.rows[0].id;
}

async function openReview(
  client: PoolClient, workbookId: string, sheetId: string | null,
  importRowId: string | null, issue: MapperIssue,
): Promise<void> {
  await client.query(
    `insert into public.mapping_reviews
       (workbook_id, sheet_id, import_row_id, issue_type, severity, message, suggested_mapping, status)
     values ($1,$2,$3,$4,$5,$6,$7,'open')`,
    [workbookId, sheetId, importRowId, issue.type, REVIEW_SEVERITY[issue.severity], issue.message,
      JSON.stringify({ sheet: issue.sheet, row: issue.row ?? null, column: issue.column ?? null })],
  );
}

/* ── external_id defteri (0088) ──────────────────────────────────────────────────────── */

/**
 * Bir domain tablosunun kimlik kolonu.
 *
 * Neredeyse hepsinde `id`, ama `bank_accounts` istisna: o bağımsız bir tablo değil,
 * `cash_accounts`'un 1:1 uzantısı ve birincil anahtarı `cash_account_id`. Varsayılanı her
 * yere uygulamak, bayat bağlama kontrolünü tam da o tabloda "kolon yok" hatasıyla düşürürdü.
 */
const IDENTITY_COLUMN: Readonly<Record<string, string>> = Object.freeze({
  bank_accounts: "cash_account_id",
});
const identityColumn = (table: string): string => IDENTITY_COLUMN[table] ?? "id";

/**
 * Bir `(entity_table, external_id)` anahtarını İŞLEM SÜRESİNCE kilitler.
 *
 * ═══ NEDEN GEREKLİ ═══
 *
 * Kilitsiz akış şuydu:
 *
 *     defterde ara → bulunamadı → domain INSERT → defter INSERT
 *
 * İki import aynı anda koştuğunda ikisi de "bulunamadı" görür, ikisi de kayıt yaratır ve
 * ikisi de deftere yazmayı dener. Sonuç: aynı koda karşılık İKİ domain kaydı; biri deftere
 * bağlı, diğeri sahipsiz. `external_id` vaadi ("aynı kodla tekrar import mükerrer üretmez")
 * tam olarak burada kırılıyordu.
 *
 * ═══ NEDEN ADVISORY LOCK ═══
 *
 * Kilitlenecek satır HENÜZ YOK; `SELECT ... FOR UPDATE` kilitleyecek bir şey bulamaz.
 * Advisory lock var olmayan bir şeyi — bir ANAHTARI — kilitleyebilir.
 *
 * `pg_advisory_xact_lock` işlem kapsamlı: COMMIT ya da ROLLBACK ile kendiliğinden bırakılır.
 * Elle serbest bırakma yok, dolayısıyla hata yolunda unutulan kilit de yok.
 *
 * ═══ ANAHTAR TÜRETİMİ ═══
 *
 * İki argümanlı biçim (`classid`, `objid`) kullanılıyor: tablo adı ayrı bir ad alanı
 * oluşturuyor, yani `checks/EXT-1` ile `loans/EXT-1` birbirini BEKLETMEZ.
 *
 * Hash Postgres'in kendi `hashtext`'i ile SQL tarafında hesaplanıyor. JavaScript tarafında
 * 64-bit hash üretmeye çalışmak `Number`'ın 53-bit hassasiyeti yüzünden sessizce yanlış
 * anahtar üretebilirdi. Değerler parametre olarak geçiyor; SQL metnine hiçbir kullanıcı
 * verisi karışmıyor.
 *
 * Hash çakışması yalnız GEREKSİZ SERİLEŞTİRME yaratır — iki alakasız anahtar sırayla işlenir.
 * Doğruluk bozulmaz; kilit doğruluğun kaynağı değil, kilit ALTINDA yapılan yeniden arama
 * doğruluğun kaynağıdır.
 */
async function lockExternalKey(
  client: PoolClient, entityTable: string, externalId: string,
): Promise<void> {
  await client.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
    [entityTable, externalId]);
}

async function lookupExternalKey(
  client: PoolClient, entityTable: string, externalId: string,
): Promise<string | null> {
  const r = await client.query<{ entity_id: string }>(
    "select entity_id from public.import_external_keys where entity_table = $1 and external_id = $2",
    [entityTable, externalId],
  );
  return r.rowCount && r.rows[0] ? r.rows[0].entity_id : null;
}

async function lookupExternalKeyByEntity(
  client: PoolClient, entityTable: string, entityId: string,
): Promise<string | null> {
  const r = await client.query<{ external_id: string }>(
    "select external_id from public.import_external_keys where entity_table = $1 and entity_id = $2 limit 1",
    [entityTable, entityId],
  );
  return r.rowCount && r.rows[0] ? r.rows[0].external_id : null;
}

/**
 * Bağlamayı yazar ve DEĞİŞMEZİ KORUR: bir kod tek bir kayda aittir.
 *
 * Çakışma durumunda eskiden yalnız `last_seen_workbook_id` güncellenip devam ediliyordu.
 * Bu, kodun işaret ettiği kaydın SESSİZCE DEĞİŞMESİNE izin veriyordu: kullanıcının
 * "ODM-KIRA" diye bildiği kayıt geçmişini kaybeder, eski kayıt sahipsiz kalırdı.
 *
 * Artık çakışmada mevcut bağlama okunur ve aynı kayda mı işaret ettiği doğrulanır. Değilse
 * hata verilir ve işlem geri alınır — bağlama DEĞİŞMEZ.
 */
async function recordExternalKey(
  client: PoolClient, entityTable: string, externalId: string,
  entityId: string, workbookId: string,
): Promise<void> {
  const r = await client.query<{ entity_id: string }>(
    `insert into public.import_external_keys
       (entity_table, external_id, entity_id, first_seen_workbook_id, last_seen_workbook_id)
     values ($1,$2,$3,$4,$4)
     on conflict (entity_table, external_id)
       do update set last_seen_workbook_id = excluded.last_seen_workbook_id
     returning entity_id`,
    [entityTable, externalId, entityId, workbookId],
  );

  // `returning` çakışmada MEVCUT satırın entity_id'sini verir; eşit değilse bağlama
  // değiştirilmek isteniyor demektir.
  const bound = r.rows[0]?.entity_id;
  if (bound !== entityId) {
    throw new ExternalKeyBindingConflictError(entityTable, externalId, bound ?? "(okunamadı)", entityId);
  }
}

/**
 * Bir sayfanın YALNIZ sayfa düzeyi sorunları — satır sorunları hariç.
 *
 * `SheetResult.issues` hem sayfa düzeyi sorunları hem de o sayfanın tüm satır sorunlarını
 * biriktiriyor. Ayrım nesne kimliğiyle yapılır, alanlara bakarak değil: satır sorunları
 * `row.issues` ile `sheet.issues` arasında AYNI nesnelerdir. Alan karşılaştırması
 * (`row === undefined` gibi) yanlış olurdu — bilinmeyen başlık sayfa düzeyi bir sorun
 * olduğu hâlde `row: 1` taşıyor.
 */
function sheetLevelIssues(sheet: SheetResult): Issue[] {
  const satirSorunlari = new Set<Issue>(sheet.rows.flatMap((r) => r.issues));
  return sheet.issues.filter((i) => !satirSorunlari.has(i));
}

/**
 * Sayfaları YAZILMA sırasına dizer.
 *
 * `SHEET_WRITE_ORDER`'da olmayan bir sayfa (sözleşmeye yeni eklenmiş ve sıraya yazılmamış)
 * sessizce atlanmaz — sona alınır ve `unorderedSheets` ile raporlanır. Sessiz atlama, o
 * ailenin verisinin kaybolması demekti.
 */
function inWriteOrder(sheets: SheetResult[]): { ordered: SheetResult[]; unordered: string[] } {
  const rank = new Map(SHEET_WRITE_ORDER.map((n, i) => [n, i]));
  const unordered = sheets.filter((s) => !rank.has(s.sheet)).map((s) => s.sheet);
  const ordered = [...sheets].sort(
    (a, b) => (rank.get(a.sheet) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.sheet) ?? Number.MAX_SAFE_INTEGER),
  );
  return { ordered, unordered };
}

/* ── Ana akış ────────────────────────────────────────────────────────────────────────── */

/**
 * Çözümlenmiş bir workbook'u yazar.
 *
 * Çağıran taraf işlemi (transaction) yönetir. `dryRun` verildiğinde hiçbir sorgu çalışmaz;
 * sonuç yalnız sayımlardan oluşur.
 */
export async function mapWorkbook(
  client: PoolClient, parsed: WorkbookParseResult, opts: MapperOptions,
): Promise<MapperResult> {
  const dryRun = opts.dryRun === true;

  const result: MapperResult = {
    dryRun, workbookId: null, sheetsStaged: 0, rowsStaged: 0, reviewsOpened: 0,
    perTable: {}, stagedOnlyFamilies: [], rowsStagedOnly: 0, unorderedSheets: [],
    rowsUndetermined: 0,
    rowsMapped: 0, rowsNeedsReview: 0, rowsRejected: 0, rowsBlockedByParent: 0,
  };

  if (!parsed.schemaDetected) {
    throw new Error(
      `Bu dosya Standart Import V2 değil: ${parsed.rejectionReason ?? "sebep bilinmiyor"}`,
    );
  }

  const stagedOnly = new Set<string>();
  const bump = (table: string, kind: keyof TableOutcome): void => {
    const t = (result.perTable[table] ??= { inserted: 0, updated: 0 });
    t[kind]++;
  };

  const { ordered, unordered } = inWriteOrder(parsed.sheets);
  result.unorderedSheets = unordered;

  if (dryRun) {
    // Yazmadan sayım. Yazıcısı olan ailelerde "kaç kayıt yaratılır/güncellenir" sorusunun
    // cevabı defterin ve çapraz-kaynak tablolarının mevcut hâline bağlı olduğu için burada
    // YALNIZ okuma yapılır (`CSG-01` ve `CSG-02` dahil tam önizleme = yazma paritesi).
    const dryLegalEntityId = await resolveActiveLegalEntityId(client);
    const dryBankAccountIds = new Map<string, string>();
    const hasForeignProductionRows = ordered.some(
      (s) =>
        s.present &&
        (s.family === "cost" || s.family === "machine_roi") &&
        s.rows.some(
          (r) =>
            r.status === "ready" &&
            normalizeCurrency(str(r.values.para_birimi) ?? "TRY") !== "TRY",
        ),
    );
    const drySpotRates: SpotRateMap = hasForeignProductionRows
      ? await loadLatestSpotRatesToTry(client)
      : { TRY: { currency: "TRY", rate: 1, rateDate: null } };

    for (const sheet of ordered) {
      if (!sheet.present) continue;
      result.sheetsStaged++;
      const spec = sheetByName(sheet.sheet);
      const table = spec?.domainTable ?? null;
      const writer = FAMILY_WRITERS[sheet.family];
      if (table && !writer) stagedOnly.add(sheet.family);
      const seenDryBankFingerprints = new Map<string, number>();
      const seenDryCrossChannelBankIds = new Set<string>();
      const costInspections = inspectCostSheetRows(sheet, drySpotRates);
      const roiInspections = inspectMachineRoiSheetRows(sheet, drySpotRates);

      for (const row of sheet.rows) {
        result.rowsStaged++;
        if (row.status === "rejected") { result.rowsRejected++; continue; }
        if (row.status === "blocked_by_parent") { result.rowsBlockedByParent++; continue; }
        if (row.status === "needs_review") { result.rowsNeedsReview++; continue; }
        if (!table || !writer) { result.rowsStagedOnly++; continue; }

        if (sheet.family === "cost") {
          const costCheck = costInspections.get(row);
          if (costCheck?.unknownCategoryIssue) {
            result.rowsNeedsReview++;
            result.reviewsOpened++;
            continue;
          }
          if (costCheck?.scenarioParamConflictIssue) {
            result.reviewsOpened++;
          }
          if (costCheck?.unratedFxIssue) {
            result.reviewsOpened++;
          }
        } else if (sheet.family === "machine_roi") {
          const roiCheck = roiInspections.get(row);
          if (roiCheck?.unratedFxIssue) {
            result.reviewsOpened++;
          }
        }

        const existing = row.externalId ? await lookupExternalKey(client, table, row.externalId) : null;

        if (sheet.family === "bank_accounts") {
          const bankCheck = await inspectBankAccountOpeningConflict(
            client,
            sheet.sheet,
            row,
            existing,
            dryLegalEntityId,
          );
          if (row.externalId && bankCheck.existingCashAccountId) {
            dryBankAccountIds.set(row.externalId, bankCheck.existingCashAccountId);
          }
          if (bankCheck.conflictIssue) {
            result.rowsNeedsReview++;
            result.reviewsOpened++;
            continue;
          }
          if (row.externalId) {
            bump(table, bankCheck.hasBankExtension ? "updated" : "inserted");
          } else {
            result.rowsUndetermined++;
          }
          result.rowsMapped++;
          continue;
        }

        if (sheet.family === "bank_transactions") {
          const baseFp = transactionFingerprint(row.values, row.externalId, 1);
          let ord = 1;
          const accountCode = str(row.values.account_external_id);
          const accountId = accountCode
            ? (await lookupExternalKey(client, "bank_accounts", accountCode)) ??
              dryBankAccountIds.get(accountCode) ??
              null
            : null;
          if (!row.externalId && accountId) {
            const slotKey = `${accountId}|${baseFp}`;
            ord = (seenDryBankFingerprints.get(slotKey) ?? 0) + 1;
            seenDryBankFingerprints.set(slotKey, ord);
          }
          let matchedExisting = Boolean(existing);
          if (!matchedExisting && accountId) {
            const fp = transactionFingerprint(row.values, row.externalId, ord);
            const byNat = await findByNaturalKey(client, "bank_transactions", {
              bank_account_id: accountId,
              dedupe_hash: fp,
            });
            if (byNat) {
              matchedExisting = true;
            } else {
              const crossInfo = buildBankCrossChannelInfo(accountId, row.values);
              if (crossInfo) {
                const crossMatch = await findCrossChannelBankTransaction(
                  client,
                  accountId,
                  crossInfo,
                  seenDryCrossChannelBankIds,
                );
                if (crossMatch) {
                  seenDryCrossChannelBankIds.add(crossMatch.id);
                  matchedExisting = true;
                }
              }
            }
          }
          if (row.externalId) {
            bump(table, matchedExisting ? "updated" : "inserted");
          } else {
            result.rowsUndetermined++;
          }
          result.rowsMapped++;
          continue;
        }

        if (sheet.family === "invoices") {
          const invCheck = await inspectInvoiceMatchAndConflict(
            client,
            sheet.sheet,
            row,
            existing,
            dryLegalEntityId,
          );
          if (invCheck.conflictIssue) {
            result.rowsNeedsReview++;
            result.reviewsOpened++;
            continue;
          }
          if (row.externalId) {
            bump(table, existing || invCheck.matched ? "updated" : "inserted");
          } else {
            result.rowsUndetermined++;
          }
          result.rowsMapped++;
          continue;
        }

        if (row.externalId) {
          bump(table, existing ? "updated" : "inserted");
        } else {
          result.rowsUndetermined++;
        }
        result.rowsMapped++;
      }
      // Gerçek yazmayla AYNI sayım: satır sorunları satırlarıyla, sayfa düzeyi sorunlar
      // bir kez, mutabakat farkları (Flag, Never Mutate) her hazır satır için.
      result.reviewsOpened += sheet.rows.reduce(
        (n, r) => n + r.issues.length + reconciliationIssuesForReadyRow(sheet.sheet, sheet.family, r).length,
        0,
      );
      result.reviewsOpened += sheetLevelIssues(sheet).length;
    }
    result.reviewsOpened += parsed.issues.filter((i) => i.type === "unknown_sheet").length;
    result.stagedOnlyFamilies = [...stagedOnly].sort();
    return result;
  }

  const legalEntityId = await resolveActiveLegalEntityId(client);
  const workbookId = await stageWorkbook(client, opts, parsed);
  result.workbookId = workbookId;
  const evaluationYear = opts.evaluationYear ?? Number(istanbulDateISO().slice(0, 4));
  const hasForeignProductionRows = ordered.some(
    (s) =>
      s.present &&
      (s.family === "cost" || s.family === "machine_roi") &&
      s.rows.some(
        (r) =>
          r.status === "ready" &&
          normalizeCurrency(str(r.values.para_birimi) ?? "TRY") !== "TRY",
      ),
  );
  const writeSpotRates: SpotRateMap = hasForeignProductionRows
    ? await loadLatestSpotRatesToTry(client)
    : { TRY: { currency: "TRY", rate: 1, rateDate: null } };
  const confirmedBankAccountIds = new Map<string, string>();

  let sheetIndex = 0;
  for (const sheet of ordered) {
    if (!sheet.present) continue;
    const sheetId = await stageSheet(client, workbookId, sheet, sheetIndex++);
    result.sheetsStaged++;

    const spec = sheetByName(sheet.sheet);
    const table = spec?.domainTable ?? null;
    const writer = FAMILY_WRITERS[sheet.family];
    if (table && !writer) stagedOnly.add(sheet.family);
    const seenBankFingerprints = new Map<string, number>();
    const seenCrossChannelBankIds = new Set<string>();
    const seenPartCodes = new Set<string>();
    const seenCostItemKeys = new Set<string>();
    const seenMachineNames = new Set<string>();
    const costInspections = inspectCostSheetRows(sheet, writeSpotRates);
    const roiInspections = inspectMachineRoiSheetRows(sheet, writeSpotRates);

    // ── SAYFA DÜZEYİ SORUNLAR — SATIR SORUNLARI HARİÇ ────────────────────────────────
    for (const issue of sheetLevelIssues(sheet)) {
      await openReview(client, workbookId, sheetId, null, issue);
      result.reviewsOpened++;
    }

    for (const row of sheet.rows) {
      const importRowId = await stageRow(client, workbookId, sheetId, sheet.family, row);
      result.rowsStaged++;

      for (const issue of row.issues) {
        await openReview(client, workbookId, sheetId, importRowId, issue);
        result.reviewsOpened++;
      }
      for (const reconIssue of reconciliationIssuesForReadyRow(sheet.sheet, sheet.family, row)) {
        await openReview(client, workbookId, sheetId, importRowId, reconIssue);
        result.reviewsOpened++;
      }

      let entityId: string | null = null;
      let wroteDomain = false;
      let conflictedNeedsReview = false;

      if (row.status === "ready" && table && writer) {
        if (sheet.family === "cost") {
          const costCheck = costInspections.get(row);
          if (costCheck?.unknownCategoryIssue) {
            await openReview(client, workbookId, sheetId, importRowId, costCheck.unknownCategoryIssue);
            result.reviewsOpened++;
            result.rowsNeedsReview++;
            conflictedNeedsReview = true;
          } else {
            if (costCheck?.scenarioParamConflictIssue) {
              await openReview(client, workbookId, sheetId, importRowId, costCheck.scenarioParamConflictIssue);
              result.reviewsOpened++;
            }
            if (costCheck?.unratedFxIssue) {
              await openReview(client, workbookId, sheetId, importRowId, costCheck.unratedFxIssue);
              result.reviewsOpened++;
            }
          }
        } else if (sheet.family === "machine_roi") {
          const roiCheck = roiInspections.get(row);
          if (roiCheck?.unratedFxIssue) {
            await openReview(client, workbookId, sheetId, importRowId, roiCheck.unratedFxIssue);
            result.reviewsOpened++;
          }
        }

        let existing: string | null = null;
        if (!conflictedNeedsReview && row.externalId) {
          await lockExternalKey(client, table, row.externalId);
          existing = await lookupExternalKey(client, table, row.externalId);

          if (existing) {
            const alive = await client.query(
              `select 1 from public.${table} where ${identityColumn(table)} = $1`, [existing]);
            if (alive.rowCount !== 1) {
              throw new StaleExternalKeyBindingError(table, row.externalId, existing);
            }
          }
        }

        // F8.5b (F85-DEF-01 / FIN-03): Mevcut kasa/banka hesabında FIN-03 açılış bakiyesi
        // veya 500.99 yevmiye fişi varken V2 çelişirse mutasyon yapılmaz (`Flag, Never Mutate`).
        if (!conflictedNeedsReview && sheet.family === "bank_accounts") {
          const bankCheck = await inspectBankAccountOpeningConflict(
            client,
            sheet.sheet,
            row,
            existing,
            legalEntityId,
          );
          if (row.externalId && bankCheck.existingCashAccountId) {
            confirmedBankAccountIds.set(row.externalId, bankCheck.existingCashAccountId);
          }
          if (bankCheck.conflictIssue) {
            await openReview(client, workbookId, sheetId, importRowId, bankCheck.conflictIssue);
            result.reviewsOpened++;
            result.rowsNeedsReview++;
            conflictedNeedsReview = true;
          }
        }

        // CSG-01: Kesinleşmiş (`status <> 'draft'`) çapraz-kaynak fatura çelişkisinde
        // mevcut kayda dokunulmaz (`Flag, Never Mutate`), `WRITE_FAILED` yerine inceleme açılır.
        if (!conflictedNeedsReview && sheet.family === "invoices") {
          const invCheck = await inspectInvoiceMatchAndConflict(
            client,
            sheet.sheet,
            row,
            existing,
            legalEntityId,
          );
          if (invCheck.conflictIssue) {
            await openReview(client, workbookId, sheetId, importRowId, invCheck.conflictIssue);
            result.reviewsOpened++;
            result.rowsNeedsReview++;
            conflictedNeedsReview = true;
          }
        }

        if (!conflictedNeedsReview) {
          const outcome = await writer(
            {
              client,
              workbookId,
              sheetId,
              importRowId,
              actorId: opts.actorId,
              legalEntityId,
              spotRates: writeSpotRates,
              evaluationYear,
              seenBankFingerprints,
              seenCrossChannelBankIds,
              bankAccountIdsByExternalId: confirmedBankAccountIds,
              seenPartCodes,
              seenCostItemKeys,
              seenMachineNames,
            },
            row,
            existing,
          );
          entityId = outcome.id;
          bump(table, outcome.created ? "inserted" : "updated");
          wroteDomain = true;
          result.rowsMapped++;

          if (row.externalId) {
            const existingBoundKey = existing
              ? row.externalId
              : await lookupExternalKeyByEntity(client, table, entityId);
            if (!existingBoundKey || existingBoundKey === row.externalId) {
              await recordExternalKey(client, table, row.externalId, entityId, workbookId);
            }
          }
        }
      } else if (row.status === "ready") {
        // Hazır ama yazıcısı yok — hazırlık katmanında kalır ve raporda ADIYLA görünür.
        result.rowsStagedOnly++;
      }

      if (row.status === "needs_review") result.rowsNeedsReview++;
      if (row.status === "rejected") result.rowsRejected++;
      // Üst kaydı bu dosyada kabul edilmemiş satır: yazıcıya HİÇ gitmedi (yalnız "ready"
      // gider), sebebi `row.issues` üzerinden inceleme kaydı olarak yukarıda açıldı.
      if (row.status === "blocked_by_parent") result.rowsBlockedByParent++;

      const status = mappingStatusFor(row, wroteDomain, conflictedNeedsReview);
      await client.query(
        `update public.import_rows
            set mapping_status = $2, mapped_entity_table = $3, mapped_entity_id = $4
          where id = $1`,
        [importRowId, status, wroteDomain ? table : null, entityId],
      );
    }
  }

  // Dosya düzeyi sorunlar (bilinmeyen sayfa) hiçbir sayfaya ait değildir.
  for (const issue of parsed.issues.filter((i) => i.type === "unknown_sheet")) {
    await openReview(client, workbookId, null, null, issue);
    result.reviewsOpened++;
  }

  // F2.6 (FND-06 & G08) + F8.1 (ITEM-03): 14_KAPASITE veya 15_MALIYET yazıldığında V2 kapasite modeli,
  // makine-dakika tahsisi ve tüm maliyet senaryoları için parça kârlılığı tek doğruluk kaynağından yenilenir.
  const partWritesCount =
    (result.perTable.production_parts?.inserted ?? 0) +
    (result.perTable.production_parts?.updated ?? 0);
  const costItemWritesCount =
    (result.perTable.cost_model_items?.inserted ?? 0) +
    (result.perTable.cost_model_items?.updated ?? 0);
  if (partWritesCount + costItemWritesCount > 0) {
    await syncV2ProductionModelsWithClient(client, workbookId, {
      partsUpdated: partWritesCount > 0,
      costItemsUpdated: costItemWritesCount > 0,
    });
  }

  const wbUpd = await client.query("update public.source_workbooks set status = 'mapped' where id = $1", [workbookId]);
  if (wbUpd.rowCount !== 1) {
    throw new Error(`UPDATE public.source_workbooks id=${workbookId} başarısız oldu.`);
  }

  result.stagedOnlyFamilies = [...stagedOnly].sort();

  await audit(client, {
    actor: opts.actorId,
    action: "import_v2_map",
    entityTable: "source_workbooks",
    entityId: workbookId,
    before: null,
    after: {
      filename: opts.filename,
      // PHASE 4 §4.5 "source provenance = present": dosya özeti audit satırında da durur —
      // source_workbooks silinse/değişse bile iz kaydı hangi baytların yazıldığını söyler.
      fileSha256: opts.fileSha256 ?? null,
      schema: { name: parsed.schemaName, version: parsed.schemaVersion, template: parsed.templateVersion },
      sheets: result.sheetsStaged,
      rowsStaged: result.rowsStaged,
      rowsMapped: result.rowsMapped,
      rowsNeedsReview: result.rowsNeedsReview,
      rowsRejected: result.rowsRejected,
      rowsBlockedByParent: result.rowsBlockedByParent,
      rowsStagedOnly: result.rowsStagedOnly,
      stagedOnlyFamilies: result.stagedOnlyFamilies,
      unorderedSheets: result.unorderedSheets,
      reviewsOpened: result.reviewsOpened,
      perTable: result.perTable,
    },
  });

  return result;
}
