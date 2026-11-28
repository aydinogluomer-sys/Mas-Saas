// F2.8 — Standart Import V2 içeri alım makbuzu, türev yeniden hesaplama,
// arka plan işçisi (worker) kurtarma zinciri, sıfır sessiz satır kaybı ve CSG-05 asOf özeti.
//
// MİMARİ SINIR:
//   1. Saf fonksiyonlar (`verifyZeroSilentRowLoss`, `extractWorkbookAsOfRange`, `resolveAffectedScreens`)
//      üst düzeyde veritabanı veya Node sunucu modülü yüklemez; hem sunucuda hem istemcide güvenlidir.
//   2. Veritabanı ve kuyruk fonksiyonları (`runPostImportRecomputeChain`, `recoverQueuedImportRecomputeJobs`,
//      `loadWorkbookStagedSheets`, `extractWorkbookAsOfRangeFromBuffer`) sunucu motorlarını tembel (`await import`)
//      yükler.
//   3. Ana V2 import transaction'ı (`confirmImport`) COMMIT edildikten sonra türev adımlardan biri
//      hata verirse ana import GERİ ALINMAZ, ANCAK hata sessizce yutulmaz: `background_jobs`
//      (`read_model_refresh`) kuyruğuna kurtarma işi bırakılır ve makbuzda adım adım raporlanır.

import type { Pool } from "pg";
import { canSeeRoute, type AppRole } from "@/lib/authz/matrix";
import { sheetByName } from "./contract";
import type { MapperResult, TableOutcome } from "./mapper";
import type { WorkbookParseResult } from "./parser";

/* ── 1) Sıfır Sessiz Satır Kaybı Doğrulaması ───────────────────────────────────────────── */

export interface ZeroSilentRowLossInput {
  rowsStaged: number;
  rowsMapped: number;
  rowsNeedsReview: number;
  rowsRejected: number;
  rowsBlockedByParent: number;
  rowsStagedOnly: number;
}

export interface ZeroSilentRowLossSummary extends ZeroSilentRowLossInput {
  accountedRows: number;
  unaccountedRows: number;
  zeroSilentLoss: boolean;
  formula: string;
}

export function verifyZeroSilentRowLoss(input: ZeroSilentRowLossInput): ZeroSilentRowLossSummary {
  const {
    rowsStaged,
    rowsMapped,
    rowsNeedsReview,
    rowsRejected,
    rowsBlockedByParent,
    rowsStagedOnly,
  } = input;

  const buckets = [rowsMapped, rowsNeedsReview, rowsRejected, rowsBlockedByParent, rowsStagedOnly];
  const nonNegativeInts =
    Number.isInteger(rowsStaged) &&
    rowsStaged >= 0 &&
    buckets.every((n) => Number.isInteger(n) && n >= 0);

  const accountedRows =
    rowsMapped + rowsNeedsReview + rowsRejected + rowsBlockedByParent + rowsStagedOnly;
  const unaccountedRows = rowsStaged - accountedRows;
  const zeroSilentLoss = nonNegativeInts && unaccountedRows === 0;

  return {
    rowsStaged,
    rowsMapped,
    rowsNeedsReview,
    rowsRejected,
    rowsBlockedByParent,
    rowsStagedOnly,
    accountedRows,
    unaccountedRows,
    zeroSilentLoss,
    formula: `${rowsStaged} = ${rowsMapped} + ${rowsNeedsReview} + ${rowsRejected} + ${rowsBlockedByParent} + ${rowsStagedOnly}`,
  };
}

/* ── 2) CSG-05 İş Kitabı Tarih Kesiti / Dönem Aralığı (`asOfRange`) ────────────────────── */

export interface WorkbookAsOfSummary {
  minDate: string | null;
  maxDate: string | null;
  minPeriod: string | null;
  maxPeriod: string | null;
  distinctPeriods: string[];
  datedRowCount: number;
  label: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-\d{2}$/;

export function extractWorkbookAsOfRange(
  workbook: Pick<WorkbookParseResult, "sheets">,
): WorkbookAsOfSummary {
  let minDate: string | null = null;
  let maxDate: string | null = null;
  const periodSet = new Set<string>();
  let datedRowCount = 0;

  for (const sheet of workbook.sheets) {
    if (!sheet.present) continue;
    const spec = sheetByName(sheet.sheet);
    if (!spec) continue;

    const dateKeys = spec.columns.filter((c) => c.type === "date").map((c) => c.key);
    const monthKeys = spec.columns.filter((c) => c.type === "month").map((c) => c.key);
    if (dateKeys.length === 0 && monthKeys.length === 0) continue;

    for (const row of sheet.rows) {
      if (row.status === "rejected") continue;
      let rowHasTemporal = false;

      for (const dk of dateKeys) {
        const val = row.values[dk];
        if (typeof val === "string" && ISO_DATE_RE.test(val)) {
          rowHasTemporal = true;
          if (minDate === null || val < minDate) minDate = val;
          if (maxDate === null || val > maxDate) maxDate = val;
          periodSet.add(val.slice(0, 7));
        }
      }

      for (const mk of monthKeys) {
        const val = row.values[mk];
        if (typeof val === "string" && ISO_MONTH_RE.test(val)) {
          rowHasTemporal = true;
          periodSet.add(val);
          const monthFirstDay = `${val}-01`;
          if (minDate === null || monthFirstDay < minDate) minDate = monthFirstDay;
          if (maxDate === null || monthFirstDay > maxDate) maxDate = monthFirstDay;
        }
      }

      if (rowHasTemporal) datedRowCount += 1;
    }
  }

  const distinctPeriods = [...periodSet].sort();
  const minPeriod = distinctPeriods.length > 0 ? distinctPeriods[0]! : null;
  const maxPeriod =
    distinctPeriods.length > 0 ? distinctPeriods[distinctPeriods.length - 1]! : null;

  let label: string;
  if (minDate && maxDate) {
    const dateSpan = minDate === maxDate ? minDate : `${minDate} → ${maxDate}`;
    label = `${dateSpan} (${distinctPeriods.length} dönem · ${datedRowCount} tarihli satır)`;
  } else if (minPeriod && maxPeriod) {
    const periodSpan = minPeriod === maxPeriod ? minPeriod : `${minPeriod} → ${maxPeriod}`;
    label = `${periodSpan} (${distinctPeriods.length} dönem · ${datedRowCount} tarihli satır)`;
  } else {
    label = "Tarih kesiti yok (yalnız dönemsiz referans / katalog satırları)";
  }

  return {
    minDate,
    maxDate,
    minPeriod,
    maxPeriod,
    distinctPeriods,
    datedRowCount,
    label,
  };
}

export async function extractWorkbookAsOfRangeFromBuffer(buf: Buffer): Promise<WorkbookAsOfSummary> {
  try {
    const [{ openWorkbook }, { parseWorkbook }] = await Promise.all([
      import("./service"),
      import("./parser"),
    ]);
    const opened = await openWorkbook(buf);
    if (!opened.ok) {
      return {
        minDate: null,
        maxDate: null,
        minPeriod: null,
        maxPeriod: null,
        distinctPeriods: [],
        datedRowCount: 0,
        label: "Tarih kesiti okunamadı",
      };
    }
    return extractWorkbookAsOfRange(parseWorkbook(opened.wb));
  } catch {
    return {
      minDate: null,
      maxDate: null,
      minPeriod: null,
      maxPeriod: null,
      distinctPeriods: [],
      datedRowCount: 0,
      label: "Tarih kesiti okunamadı",
    };
  }
}

/* ── 3) Etkilenen Ekranlar & KPI Kısayolları (`<= 3` Tıklama Erişimi) ──────────────────── */

export interface AffectedScreenShortcut {
  id: string;
  href: string;
  label: string;
  kpiHint: string;
  sourceTables: string[];
  changedRows: number;
  maxClicksFromReceipt: 1;
}

interface ScreenRuleSpec {
  id: string;
  href: string;
  label: string;
  kpiHint: string;
  tables: readonly string[];
}

const SCREEN_RULES: readonly ScreenRuleSpec[] = Object.freeze([
  {
    id: "payments-radar",
    href: "/payments",
    label: "Ödeme Radarı",
    kpiHint: "Vade kovaları, 14g nakit yoğunluğu ve öncelikli ödemeler",
    tables: ["payments"],
  },
  {
    id: "payments-items",
    href: "/payments/items",
    label: "Ödeme Kalemleri",
    kpiHint: "Şablon tutarları, tekrar tipi ve vade kuralları",
    tables: ["payments"],
  },
  {
    id: "cashflow",
    href: "/cashflow",
    label: "Nakit Akışı",
    kpiHint: "Aylık kasa projeksiyonu ve süreklilik zinciri",
    tables: ["cashflow_lines", "cashflow_months"],
  },
  {
    id: "cashflow-budget",
    href: "/cashflow/budget",
    label: "Bütçe & Tahmin",
    kpiHint: "Senaryo bazlı bütçe ve gerçekleşen sapması",
    tables: ["budget_lines", "budgets"],
  },
  {
    id: "finance-overview",
    href: "/finance",
    label: "Finansman Özeti",
    kpiHint: "30g vade çıkışı, borç servisi ve çek/kredi yoğunlaşması",
    tables: ["checks", "loans", "loan_installments", "credit_facilities"],
  },
  {
    id: "finance-checks",
    href: "/finance/checks",
    label: "Çek Portföyü",
    kpiHint: "Alınan/verilen çekler ve vade/döviz kırılımı",
    tables: ["checks"],
  },
  {
    id: "finance-loans",
    href: "/finance/loans",
    label: "Krediler & Taksitler",
    kpiHint: "Anapara, taksit takvimi ve kalan borç servisi",
    tables: ["loans", "loan_installments"],
  },
  {
    id: "finance-facilities",
    href: "/finance/facilities",
    label: "Kredi Limitleri",
    kpiHint: "Rotatif limit tavanları ve kullanılabilir likidite tamponu",
    tables: ["credit_facilities", "facility_movements"],
  },
  {
    id: "finance-bank",
    href: "/finance/bank",
    label: "Banka & Ekstre",
    kpiHint: "Hesap açılış/güncel bakiyeleri ve gerçekleşen hareketler",
    tables: ["bank_accounts", "cash_accounts", "bank_transactions"],
  },
  {
    id: "finance-invoices",
    href: "/finance/invoices",
    label: "Faturalar & Yaşlandırma",
    kpiHint: "Satış/alış faturaları, tahsisat ve vade yaşlandırması",
    tables: ["invoices", "orders", "projects"],
  },
  {
    id: "finance-fx",
    href: "/finance/fx",
    label: "Döviz (FX) Pozisyonu",
    kpiHint: "Yabancı para kovaları ve TCMB kur duyarlılığı",
    tables: ["fx_positions"],
  },
  {
    id: "finance-ledger",
    href: "/finance/ledger",
    label: "Yönetim Defteri (TDHP)",
    kpiHint: "Çift taraflı yevmiye fişleri, mizan ve yönetim EBITDA",
    tables: ["invoices", "checks", "loans", "loan_installments", "bank_transactions", "bank_accounts", "cash_accounts"],
  },
  {
    id: "production-capacity",
    href: "/production",
    label: "Üretim & Kapasite",
    kpiHint: "Makine dakika doluluğu (%75 G08) ve darboğaz",
    tables: ["production_parts"],
  },
  {
    id: "production-costs",
    href: "/production/costs",
    label: "Maliyet & Ürün Kataloğu",
    kpiHint: "Başabaş TL/dk, senaryo maliyetleri ve standart ürünler",
    tables: ["cost_model_items", "cost_models", "products", "production_parts"],
  },
  {
    id: "production-profitability",
    href: "/production/profitability",
    label: "Parça Kârlılığı",
    kpiHint: "Birim dönüşüm maliyeti, katkı payı ve marj analizi",
    tables: ["production_parts", "cost_model_items"],
  },
  {
    id: "production-roi",
    href: "/production/roi",
    label: "Makine Yatırım ROI",
    kpiHint: "Yıllıklandırılmış yalın ROI (%20 G09), geri ödeme ve CAPEX",
    tables: ["machine_assets"],
  },
]);

function tableChangedCount(perTable: Record<string, TableOutcome>, table: string): number {
  const entry = perTable[table];
  if (!entry) return 0;
  return (entry.inserted ?? 0) + (entry.updated ?? 0);
}

export function resolveAffectedScreens(
  perTable: Record<string, TableOutcome>,
  opts: { role?: AppRole } = {},
): AffectedScreenShortcut[] {
  const out: AffectedScreenShortcut[] = [];
  const allChangedTables = Object.keys(perTable).filter((t) => tableChangedCount(perTable, t) > 0);
  const totalChanged = allChangedTables.reduce((acc, t) => acc + tableChangedCount(perTable, t), 0);

  for (const rule of SCREEN_RULES) {
    if (opts.role && !canSeeRoute(opts.role, rule.href)) continue;
    const matchedTables = rule.tables.filter((t) => tableChangedCount(perTable, t) > 0);
    if (matchedTables.length === 0) continue;
    const changedRows = matchedTables.reduce((acc, t) => acc + tableChangedCount(perTable, t), 0);
    out.push({
      id: rule.id,
      href: rule.href,
      label: rule.label,
      kpiHint: rule.kpiHint,
      sourceTables: matchedTables,
      changedRows,
      maxClicksFromReceipt: 1,
    });
  }

  if (totalChanged > 0 && (!opts.role || canSeeRoute(opts.role, "/"))) {
    out.push({
      id: "home-overview",
      href: "/",
      label: "Genel Bakış (Ana Ekran)",
      kpiHint: "Konsolide likidite nabzı, karar kartları ve metrik özetleri",
      sourceTables: allChangedTables,
      changedRows: totalChanged,
      maxClicksFromReceipt: 1,
    });
  }

  return out;
}

/* ── 4) Kaynak Sekme Kısayolları (`/data/imports/[workbookId]/sheets/[sheetId]`) ───────── */

export interface StagedSheetShortcut {
  sheetId: string;
  sheetName: string;
  rowCount: number;
  mappedRows: number;
  reviewRows: number;
  href: string;
}

export async function loadWorkbookStagedSheets(
  pool: Pick<Pool, "query">,
  workbookId: string,
): Promise<StagedSheetShortcut[]> {
  try {
    const res = await pool.query<{
      id: string;
      sheet_name: string;
      row_count: number;
      mapped_rows: number;
      review_rows: number;
    }>(
      `select s.id::text as id,
              s.sheet_name,
              s.row_count::int as row_count,
              (select count(*)::int from public.import_rows r where r.sheet_id = s.id and r.mapping_status = 'mapped') as mapped_rows,
              (select count(*)::int from public.import_rows r where r.sheet_id = s.id and r.mapping_status = 'needs_review') as review_rows
         from public.source_sheets s
        where s.workbook_id = $1
        order by s.sheet_name asc, s.sheet_index asc`,
      [workbookId],
    );
    return res.rows.map((r) => ({
      sheetId: r.id,
      sheetName: r.sheet_name,
      rowCount: Number(r.row_count ?? 0),
      mappedRows: Number(r.mapped_rows ?? 0),
      reviewRows: Number(r.review_rows ?? 0),
      href: `/data/imports/${workbookId}/sheets/${r.id}`,
    }));
  } catch {
    return [];
  }
}

/* ── 5) İkinci Yüklemede Güncellenen Şablonların Üretilmiş `payment_instances` Senkronu ─ */

/**
 * V2 ile bir `payments` şablonunun `default_amount`, `currency`, `due_day` veya `due_date`
 * alanları güncellendiğinde (`payments.updated > 0`), daha önce otomatik üretilmiş
 * (`amount_source = 'generated'`), henüz ödenmemiş/iptal edilmemiş (`status in ('planned','unpaid')`,
 * `paid_amount = 0`, `cancelled_at is null`, kilitli olmayan dönem) vade örneklerini günceller.
 *
 * Kısmi ödenmiş (`partial`), kapatılmış (`paid`), iptal edilmiş (`cancelled`) veya operatörün
 * elle tutar girdiği (`amount_source <> 'generated'`) örneklere ASLA dokunulmaz (`Flag, Never Mutate`).
 */
export async function syncUpdatedGeneratedPaymentInstances(
  pool: Pool,
  workbookId: string,
  todayISO: string,
  actorId: string,
): Promise<{ syncedCount: number }> {
  const [{ audit }, { computeInstanceScheduleForMonth, refreshRiskFlags, tierMayMaintainInstances }] =
    await Promise.all([import("@/lib/audit"), import("@/lib/radar/engine")]);

  if (!(await tierMayMaintainInstances(pool))) {
    return { syncedCount: 0 };
  }

  const client = await pool.connect();
  let syncedCount = 0;
  try {
    await client.query("begin");
    const candidates = await client.query<{
      instance_id: string;
      instance_month: string;
      old_due_date: string;
      old_amount: string | null;
      old_currency: string;
      old_amount_status: string;
      payment_id: string;
      recurrence_type: string;
      source_notes: string | null;
      due_day: number | null;
      due_date: string | null;
      created_iso: string;
      default_amount: string | null;
      payment_currency: string;
      amount_confidence: string;
    }>(
      `select pi.id::text as instance_id,
              to_char(pi.instance_month, 'YYYY-MM-DD') as instance_month,
              to_char(pi.due_date, 'YYYY-MM-DD') as old_due_date,
              pi.amount::text as old_amount,
              pi.currency as old_currency,
              pi.amount_status as old_amount_status,
              p.id::text as payment_id,
              p.recurrence_type,
              p.source_notes,
              p.due_day,
              to_char(p.due_date, 'YYYY-MM-DD') as due_date,
              to_char(p.created_at, 'YYYY-MM-DD') as created_iso,
              p.default_amount::text as default_amount,
              coalesce(p.currency, 'TRY') as payment_currency,
              p.amount_confidence
         from public.payment_instances pi
         join public.payments p on p.id = pi.payment_id
        where p.source_workbook_id = $1
          and p.status = 'active'
          and p.archived_at is null
          and pi.amount_source = 'generated'
          and pi.status in ('planned', 'unpaid')
          and pi.cancelled_at is null
          and coalesce(pi.paid_amount, 0) = 0
          and pi.linked_invoice_id is null
          and not exists (
            select 1 from public.cashflow_months cm
             where cm.month_start = pi.instance_month and cm.status = 'locked'
          )
          and not exists (
            select 1 from public.accounting_periods ap
             where ap.period_month = pi.instance_month and ap.status = 'locked'
          )
        order by pi.due_date asc, pi.id asc
        for update of pi`,
      [workbookId],
    );

    for (const row of candidates.rows) {
      const sched = computeInstanceScheduleForMonth(
        {
          recurrence_type: row.recurrence_type,
          source_notes: row.source_notes,
          due_day: row.due_day,
          due_date: row.due_date,
          created_iso: row.created_iso,
          default_amount: row.default_amount,
        },
        row.instance_month,
      );
      if (!sched) continue;

      const nextAmount = sched.amount;
      const nextCurrency = row.payment_currency.trim().toUpperCase() || "TRY";
      const nextAmountStatus =
        nextAmount == null
          ? "missing"
          : row.amount_confidence === "variable"
            ? "variable"
            : "known";

      const oldNum = row.old_amount == null ? null : Number(row.old_amount);
      const amountChanged =
        (oldNum === null) !== (nextAmount === null) ||
        (oldNum !== null && nextAmount !== null && Math.abs(oldNum - nextAmount) > 0.0001);
      const metaChanged =
        row.old_due_date !== sched.dueDate ||
        row.old_currency !== nextCurrency ||
        row.old_amount_status !== nextAmountStatus;

      if (!amountChanged && !metaChanged) continue;

      const upd = await client.query(
        `update public.payment_instances
            set due_date = $2::date,
                amount = $3::numeric,
                currency = $4,
                amount_status = $5,
                note = $6
          where id = $1`,
        [row.instance_id, sched.dueDate, nextAmount, nextCurrency, nextAmountStatus, sched.note],
      );
      if (upd.rowCount === 1) {
        syncedCount += 1;
        await audit(client, {
          actor: actorId,
          action: "sync_generated_instance_from_import",
          entityTable: "payment_instances",
          entityId: row.instance_id,
          before: {
            dueDate: row.old_due_date,
            amount: oldNum,
            currency: row.old_currency,
            amountStatus: row.old_amount_status,
          },
          after: {
            dueDate: sched.dueDate,
            amount: nextAmount,
            currency: nextCurrency,
            amountStatus: nextAmountStatus,
            workbookId,
          },
        });
      }
    }

    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (syncedCount > 0) {
    await refreshRiskFlags(pool, todayISO);
  }

  return { syncedCount };
}

/* ── 6) Yapılandırılmış Türev Yeniden Hesaplama ve Worker Kurtarma Zinciri ─────────────── */

export type RecomputationStepKey =
  | "payment_window"
  | "cashflow_continuity"
  | "management_ledger_sync"
  | "part_profitability"
  | "metric_snapshots";

export type RecomputationStepStatus =
  | "succeeded"
  | "skipped_not_applicable"
  | "queued_for_worker"
  | "failed_unqueued";

export interface RecomputationStepOutcome {
  step: RecomputationStepKey;
  label: string;
  triggeredByTables: string[];
  applicable: boolean;
  status: RecomputationStepStatus;
  durationMs: number;
  detail: string | null;
  error: string | null;
  queuedJobId: string | null;
  queuedJobType: "read_model_refresh" | null;
  queuedDedupeKey: string | null;
  enqueueError: string | null;
}

export interface RecomputationChainSummary {
  overallStatus: "all_succeeded" | "partial_queued_for_worker" | "degraded_unqueued";
  succeededCount: number;
  skippedCount: number;
  queuedCount: number;
  failedUnqueuedCount: number;
  steps: RecomputationStepOutcome[];
}

export interface RecomputeDependencies {
  runPaymentWindow?: (pool: Pool, workbookId: string, todayISO: string, actorId: string, hadUpdates: boolean) => Promise<string>;
  runCashflowContinuity?: (pool: Pool) => Promise<string>;
  runManagementLedgerSync?: (pool: Pool, actorId: string) => Promise<string>;
  runPartProfitability?: (pool: Pool) => Promise<string>;
  runMetricSnapshots?: (pool: Pool, actorId: string, todayISO: string) => Promise<string>;
  enqueueRecoveryJob?: (
    pool: Pool,
    spec: {
      step: RecomputationStepKey;
      workerTask: string;
      workbookId: string;
      todayISO: string;
      dedupeKey: string;
      priority: number;
      failureReason: string;
    },
    actorId: string,
  ) => Promise<{ jobId: string; created: boolean }>;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Olası bağlantı dizgelerini maskele (verify-secret-exposure uyumu)
  const masked = raw.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://<redacted>");
  return masked.trim().slice(0, 300) || "Bilinmeyen türev hesaplama hatası";
}

const LEDGER_TRIGGER_TABLES = [
  "invoices",
  "checks",
  "loans",
  "loan_installments",
  "bank_transactions",
  "bank_accounts",
  "cash_accounts",
] as const;

const CASHFLOW_TRIGGER_TABLES = ["cashflow_months", "cashflow_lines"] as const;
const PRODUCTION_TRIGGER_TABLES = ["production_parts", "cost_model_items"] as const;

async function defaultRunPaymentWindow(
  pool: Pool,
  workbookId: string,
  todayISO: string,
  actorId: string,
  hadUpdates: boolean,
): Promise<string> {
  const { ensureWindow } = await import("@/lib/radar/engine");
  let synced = 0;
  if (hadUpdates) {
    const syncRes = await syncUpdatedGeneratedPaymentInstances(pool, workbookId, todayISO, actorId);
    synced = syncRes.syncedCount;
  }
  const generated = await ensureWindow(pool, todayISO, actorId, 24);
  const created = generated.reduce((acc, item) => acc + item.created, 0);
  return `24 ay vade penceresi güncellendi (+${created} yeni örnek${synced > 0 ? `, ~${synced} güncellenen örnek` : ""})`;
}

async function defaultRunCashflowContinuity(pool: Pool): Promise<string> {
  const { validateContinuity } = await import("@/lib/cashflow/engine");
  const res = await validateContinuity(pool);
  return `Devir zinciri kontrol edildi (${res.breaks} kopukluk, ${res.gaps} ay boşluğu)`;
}

async function defaultRunManagementLedgerSync(pool: Pool, actorId: string): Promise<string> {
  const { rebuildOrSyncManagementLedger } = await import("@/lib/ledger/posting-engine");
  const res = await rebuildOrSyncManagementLedger(pool, actorId);
  return `TDHP yönetim defteri senkronlandı (+${res.createdCount} fiş, ${res.skippedCount} mevcut, ${res.revaluedCount} kur değerleme)`;
}

async function defaultRunPartProfitability(pool: Pool): Promise<string> {
  const { recalculateActivePartProfitability } = await import("@/lib/production/engine");
  const res = await recalculateActivePartProfitability(pool);
  return `Parça kârlılığı yenilendi (${res.runsCreated} hesaplanan, ${res.needsReview} inceleme gerektiren)`;
}

async function defaultRunMetricSnapshots(
  pool: Pool,
  actorId: string,
  todayISO: string,
): Promise<string> {
  const { refreshMetricSnapshots } = await import("@/lib/analytics/snapshots");
  const count = await refreshMetricSnapshots(pool, actorId, todayISO);
  return `${count} KPI anlık görüntüsü (${todayISO}) tazelendi`;
}

async function defaultEnqueueRecoveryJob(
  pool: Pool,
  spec: {
    step: RecomputationStepKey;
    workerTask: string;
    workbookId: string;
    todayISO: string;
    dedupeKey: string;
    priority: number;
    failureReason: string;
  },
  actorId: string,
): Promise<{ jobId: string; created: boolean }> {
  const { enqueueJob } = await import("@/lib/jobs/queue");
  const enq = await enqueueJob(
    pool,
    {
      jobType: "read_model_refresh",
      priority: spec.priority,
      dedupeKey: spec.dedupeKey,
      payload: {
        task: spec.workerTask,
        todayISO: spec.todayISO,
        source: "import_v2_recompute_fallback",
        recoveryForWorkbookId: spec.workbookId,
        failedStep: spec.step,
        initialError: spec.failureReason,
      },
    },
    actorId,
  );
  return { jobId: enq.job.id, created: enq.created };
}

export async function runPostImportRecomputeChain(params: {
  pool: Pool;
  workbookId: string;
  perTable: MapperResult["perTable"];
  actorId: string;
  todayISO: string;
  deps?: RecomputeDependencies;
}): Promise<RecomputationChainSummary> {
  const { pool, workbookId, perTable, actorId, todayISO, deps } = params;

  const runPayment = deps?.runPaymentWindow ?? defaultRunPaymentWindow;
  const runContinuity = deps?.runCashflowContinuity ?? defaultRunCashflowContinuity;
  const runLedger = deps?.runManagementLedgerSync ?? defaultRunManagementLedgerSync;
  const runProfitability = deps?.runPartProfitability ?? defaultRunPartProfitability;
  const runSnapshots = deps?.runMetricSnapshots ?? defaultRunMetricSnapshots;
  const enqueueRecovery = deps?.enqueueRecoveryJob ?? defaultEnqueueRecoveryJob;

  const paymentTriggers = ["payments"].filter((t) => tableChangedCount(perTable, t) > 0);
  const cashflowTriggers = CASHFLOW_TRIGGER_TABLES.filter((t) => tableChangedCount(perTable, t) > 0);
  const ledgerTriggers = LEDGER_TRIGGER_TABLES.filter((t) => tableChangedCount(perTable, t) > 0);
  const prodTriggers = PRODUCTION_TRIGGER_TABLES.filter((t) => tableChangedCount(perTable, t) > 0);
  const allTouched = Object.keys(perTable).filter((t) => tableChangedCount(perTable, t) > 0);

  const plan: Array<{
    step: RecomputationStepKey;
    label: string;
    triggeredByTables: string[];
    applicable: boolean;
    workerTask: string;
    priority: number;
    execute: () => Promise<string>;
  }> = [
    {
      step: "payment_window",
      label: "Ödeme Vade & Risk Penceresi (ensureWindow)",
      triggeredByTables: paymentTriggers,
      applicable: paymentTriggers.length > 0,
      workerTask: "maintenance.daily_rollover",
      priority: 20,
      execute: () =>
        runPayment(
          pool,
          workbookId,
          todayISO,
          actorId,
          (perTable.payments?.updated ?? 0) > 0,
        ),
    },
    {
      step: "cashflow_continuity",
      label: "Nakit Akışı Dönem Sürekliliği (validateContinuity)",
      triggeredByTables: cashflowTriggers,
      applicable: cashflowTriggers.length > 0,
      workerTask: "overview.refresh",
      priority: 25,
      execute: () => runContinuity(pool),
    },
    {
      step: "management_ledger_sync",
      label: "TDHP Yönetim Defteri Senkronu (rebuildOrSyncManagementLedger)",
      triggeredByTables: ledgerTriggers,
      applicable: ledgerTriggers.length > 0,
      workerTask: "overview.refresh",
      priority: 30,
      execute: () => runLedger(pool, actorId),
    },
    {
      step: "part_profitability",
      label: "Aktif Parça Kârlılığı (recalculateActivePartProfitability)",
      triggeredByTables: prodTriggers,
      applicable: prodTriggers.length > 0,
      workerTask: "overview.refresh",
      priority: 35,
      execute: () => runProfitability(pool),
    },
    {
      step: "metric_snapshots",
      label: "Analitik KPI Anlık Görüntüleri (refreshMetricSnapshots)",
      triggeredByTables: allTouched.length > 0 ? allTouched : ["source_workbooks"],
      applicable: true,
      workerTask: "overview.refresh",
      priority: 40,
      execute: () => runSnapshots(pool, actorId, todayISO),
    },
  ];

  const steps: RecomputationStepOutcome[] = [];

  for (const item of plan) {
    if (!item.applicable) {
      steps.push({
        step: item.step,
        label: item.label,
        triggeredByTables: [],
        applicable: false,
        status: "skipped_not_applicable",
        durationMs: 0,
        detail: "İlgili domain tablosunda değişiklik yok",
        error: null,
        queuedJobId: null,
        queuedJobType: null,
        queuedDedupeKey: null,
        enqueueError: null,
      });
      continue;
    }

    const started = Date.now();
    try {
      const detail = await item.execute();
      steps.push({
        step: item.step,
        label: item.label,
        triggeredByTables: item.triggeredByTables,
        applicable: true,
        status: "succeeded",
        durationMs: Math.max(0, Date.now() - started),
        detail,
        error: null,
        queuedJobId: null,
        queuedJobType: null,
        queuedDedupeKey: null,
        enqueueError: null,
      });
    } catch (stepErr) {
      const errText = sanitizeErrorMessage(stepErr);
      const dedupeKey = `v2-recompute:${item.step}:${workbookId}`;
      try {
        const queued = await enqueueRecovery(
          pool,
          {
            step: item.step,
            workerTask: item.workerTask,
            workbookId,
            todayISO,
            dedupeKey,
            priority: item.priority,
            failureReason: errText,
          },
          actorId,
        );
        steps.push({
          step: item.step,
          label: item.label,
          triggeredByTables: item.triggeredByTables,
          applicable: true,
          status: "queued_for_worker",
          durationMs: Math.max(0, Date.now() - started),
          detail: queued.created
            ? `Arka plan işçisine (background_jobs) kurtarma işi bırakıldı`
            : `Mevcut bekleyen arka plan kurtarma işine bağlandı`,
          error: errText,
          queuedJobId: queued.jobId,
          queuedJobType: "read_model_refresh",
          queuedDedupeKey: dedupeKey,
          enqueueError: null,
        });
      } catch (enqErr) {
        const enqText = sanitizeErrorMessage(enqErr);
        steps.push({
          step: item.step,
          label: item.label,
          triggeredByTables: item.triggeredByTables,
          applicable: true,
          status: "failed_unqueued",
          durationMs: Math.max(0, Date.now() - started),
          detail: "Türev hesaplama ve kuyruk yazımı bağlantı hatası nedeniyle tamamlanamadı; ana veri korundu",
          error: errText,
          queuedJobId: null,
          queuedJobType: null,
          queuedDedupeKey: dedupeKey,
          enqueueError: enqText,
        });
      }
    }
  }

  const succeededCount = steps.filter((s) => s.status === "succeeded").length;
  const skippedCount = steps.filter((s) => s.status === "skipped_not_applicable").length;
  const queuedCount = steps.filter((s) => s.status === "queued_for_worker").length;
  const failedUnqueuedCount = steps.filter((s) => s.status === "failed_unqueued").length;

  const overallStatus: RecomputationChainSummary["overallStatus"] =
    failedUnqueuedCount > 0
      ? "degraded_unqueued"
      : queuedCount > 0
        ? "partial_queued_for_worker"
        : "all_succeeded";

  return {
    overallStatus,
    succeededCount,
    skippedCount,
    queuedCount,
    failedUnqueuedCount,
    steps,
  };
}

/**
 * Kuyrukta (`background_jobs`, `job_type = 'read_model_refresh'`) bekleyen yarım kalmış V2
 * türev hesaplama kurtarma işlerini (`payload.source === 'import_v2_recompute_fallback'`)
 * ve diğer standart `read_model_refresh` işlerini çalıştırıp tamamlar (`queued -> running -> succeeded`).
 */
export async function recoverQueuedImportRecomputeJobs(
  pool: Pool,
  systemActorId: string,
  opts: { maxJobs?: number; deps?: Omit<RecomputeDependencies, "enqueueRecoveryJob"> } = {},
): Promise<{
  processedCount: number;
  succeededCount: number;
  failedCount: number;
  recoveredSteps: RecomputationStepKey[];
}> {
  const [{ JobDispatcher, createConfiguredDispatcher }, { requeueDueFailures }, { istanbulDateISO }] =
    await Promise.all([
      import("@/lib/jobs/dispatcher"),
      import("@/lib/jobs/queue"),
      import("@/lib/reports/rules"),
    ]);

  await requeueDueFailures(pool);

  const runPayment = opts.deps?.runPaymentWindow ?? defaultRunPaymentWindow;
  const runContinuity = opts.deps?.runCashflowContinuity ?? defaultRunCashflowContinuity;
  const runLedger = opts.deps?.runManagementLedgerSync ?? defaultRunManagementLedgerSync;
  const runProfitability = opts.deps?.runPartProfitability ?? defaultRunPartProfitability;
  const runSnapshots = opts.deps?.runMetricSnapshots ?? defaultRunMetricSnapshots;

  const fallbackDispatcher = createConfiguredDispatcher();
  const recoveredSteps: RecomputationStepKey[] = [];

  const dispatcher = new JobDispatcher();
  dispatcher.register("read_model_refresh", async (ctx) => {
    const { job } = ctx;
    const failedStep = job.payload.failedStep as RecomputationStepKey | undefined;
    const workbookId =
      typeof job.payload.recoveryForWorkbookId === "string"
        ? job.payload.recoveryForWorkbookId
        : "";
    const todayISO =
      typeof job.payload.todayISO === "string" && ISO_DATE_RE.test(job.payload.todayISO)
        ? job.payload.todayISO
        : istanbulDateISO();

    if (job.payload.source === "import_v2_recompute_fallback" && failedStep) {
      await ctx.reportProgress(0, 1);
      let detail: string;
      if (failedStep === "payment_window") {
        detail = await runPayment(pool, workbookId, todayISO, systemActorId, Boolean(workbookId));
      } else if (failedStep === "cashflow_continuity") {
        detail = await runContinuity(pool);
      } else if (failedStep === "management_ledger_sync") {
        detail = await runLedger(pool, systemActorId);
      } else if (failedStep === "part_profitability") {
        detail = await runProfitability(pool);
      } else {
        detail = await runSnapshots(pool, systemActorId, todayISO);
      }
      await ctx.reportProgress(1, 1);
      recoveredSteps.push(failedStep);
      return {
        success: true,
        resultPayload: {
          task: "import_v2.recompute_recovery",
          recoveredStep: failedStep,
          workbookId: workbookId || null,
          todayISO,
          detail,
          recoveredAt: new Date().toISOString(),
        },
      };
    }

    // Standart `read_model_refresh` işleri için yerleşik akışı koru
    const [{ validateContinuity }, { loadOverviewSnapshot }] = await Promise.all([
      import("@/lib/cashflow/engine"),
      import("@/lib/home/overview-snapshot"),
    ]);
    if (job.payload.task === "maintenance.daily_rollover") {
      const [{ ensureWindow }, { detectBrokenPromises }] = await Promise.all([
        import("@/lib/radar/engine"),
        import("@/lib/collections/promises-engine"),
      ]);
      const generated = await ensureWindow(pool, todayISO, systemActorId, 24);
      const broken = await detectBrokenPromises(pool, todayISO, systemActorId);
      return {
        success: true,
        resultPayload: {
          task: "maintenance.daily_rollover",
          todayISO,
          instancesCreated: generated.reduce((s, r) => s + r.created, 0),
          promisesMarkedBroken: broken.markedBroken,
        },
      };
    }
    await validateContinuity(pool);
    await loadOverviewSnapshot(pool, todayISO);
    void fallbackDispatcher;
    return {
      success: true,
      resultPayload: {
        task: typeof job.payload.task === "string" ? job.payload.task : "overview.refresh",
        todayISO,
        refreshedAt: new Date().toISOString(),
      },
    };
  });

  const batch = await dispatcher.processBatch(pool, systemActorId, opts.maxJobs ?? 10);
  return {
    processedCount: batch.length,
    succeededCount: batch.filter((b) => b.status === "succeeded").length,
    failedCount: batch.filter((b) => b.status !== "succeeded").length,
    recoveredSteps,
  };
}
