// Faz 53 (E3) & F4.4 — 12 Kök Nedenli Otomatik Yönetim Defteri ↔ Mali Müşavir Yasal Mizan Mutabakat Köprüsü,
// CSG-04 Tüzel Kişilik İzolasyonu, CSG-06 SHA-256 İdempotent Mizan Yükleme, ±0,05 TRY Yuvarlama Toleransı,
// 4 Fark Sınıfı (Eksik Hareket · Cutoff Kayması · Ters Kayıt/Storno · Döviz Farkı) ve 3 Sekmeli (.xlsx) Paket Üreticisi.
//
// Değişmez Kural ("Flag, Never Mutate"):
//   Hiçbir yönetim yevmiye fişini veya yasal mizan satırını otomatik değiştirmez ve
//   yuvarlama toleransı içindeki farkları 0,00 TRY'ye ezmez.

import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { audit } from "@/lib/audit";
import { DomainError } from "@/lib/domain-error";
import { decimal, money } from "@/lib/money";
import {
  parseStatutoryMizanBuffer,
  type ImportStatutoryMizanInput,
  type ImportedStatutoryMizanResult,
} from "./statutory-mizan-importer";

/**
 * Explicit kuruş rounding tolerance (`±0,05 TRY`) for Management Ledger ↔ Statutory CPA Mizan bridge.
 * Deltas with `0 < |deltaTry| <= 0.05` are classified as `rounding_tolerance` (`withinRoundingTolerance = true`,
 * `rootCauseCode = "MATCHED"`, `severity = "info"`) without mutating `deltaTry`, `managementNetTry`, or `statutoryNetTry`.
 */
export const TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY = 0.05 as const;

export type ReconciliationRootCauseCode =
  | "MATCHED"
  | "CASH_100_INFLATION"
  | "CHECK_ENDORSEMENT_OR_CLEARING_LAG"
  | "UNBOOKED_BANK_TXN_OR_FX"
  | "ISSUED_CHECK_NOT_DELIVERED_TO_CPA"
  | "CUTOFF_UNBILLED_OR_UNALLOCATED_CASH"
  | "PARTNER_ACCOUNT_PLUG"
  | "VAT_TAHAKKUK_UNCLOSED"
  | "LOAN_PRINCIPAL_VS_GROSS_INSTALLMENT"
  | "MISSING_PURCHASE_INVOICE"
  | "PAYROLL_ADVANCE_OR_EXPENSE_GAP"
  | "UNPAID_OR_RESTRUCTURED_TAX_DEBT"
  | "MANAGEMENT_EBITDA_TO_STATUTORY_690_BRIDGE"
  | "OTHER_TDHP_TIMING_GAP";

export type ReconciliationDiscrepancyClass =
  | "exact_match"
  | "rounding_tolerance"
  | "missing_transaction"
  | "cutoff_timing_shift"
  | "reversed_or_sign_flipped"
  | "fx_valuation_difference"
  | "ebitda_690_bridge";

export const DISCREPANCY_CLASS_LABEL: Record<ReconciliationDiscrepancyClass, string> = {
  exact_match: "Tam Mutabık (0,00 TRY)",
  rounding_tolerance: "Yuvarlama Toleransı (±0,05 TRY)",
  missing_transaction: "Eksik Hareket / Belge",
  cutoff_timing_shift: "Dönem Kesim (Cutoff) Kayması",
  reversed_or_sign_flipped: "Ters Kayıt / Storno Farkı",
  fx_valuation_difference: "Döviz Kur Değerleme Farkı",
  ebitda_690_bridge: "Yönetim EBITDA ↔ Yasal 690 Köprüsü",
};

export type ReconciliationSeverity = "match" | "info" | "warning" | "critical";

export interface CandidateEvidenceRecord {
  entityTable: string;
  entityId: string;
  docRef: string;
  docDate: string;
  amountTry: number;
  summary: string;
}

export interface EbitdaTo690BridgeBreakdown {
  managementEbitdaTry: number;
  lessManagementDepreciationTry: number;
  managementEbitTry: number;
  lessManagementFinancingTry: number;
  plusManagementOtherNetTry: number;
  management690EbtTry: number;
  statutoryNetSalesTry: number;
  statutoryCogsAndOpexTry: number;
  statutoryFinancingTry: number;
  statutoryOtherNetTry: number;
  statutory690EbtTry: number;
  revenueTimingGapTry: number;
  expenseTimingGapTry: number;
  financingTimingGapTry: number;
  unexplainedBridgeResidualTry: number;
}

export interface ReconciliationItemRow {
  id: string;
  runId: string;
  tdhpGroupCode: string;
  tdhpGroupName: string;
  managementNetTry: number;
  statutoryNetTry: number;
  deltaTry: number;
  rootCauseCode: ReconciliationRootCauseCode;
  discrepancyClass: ReconciliationDiscrepancyClass;
  withinRoundingTolerance: boolean;
  severity: ReconciliationSeverity;
  explanation: string;
  responsibleOwner: string;
  candidateEvidence: CandidateEvidenceRecord[];
  actionItemId: string | null;
  actionItemOwner: string | null;
  actionItemStatus: "open" | "in_progress" | "blocked" | "done" | "cancelled" | null;
  resolutionEvidence: string | null;
}

export interface ReconciliationRunSummary {
  runId: string;
  statutoryTrialBalanceId: string;
  legalEntityId: string | null;
  fileSha256: string;
  versionNo: number;
  previousTrialBalanceId: string | null;
  roundingToleranceTry: number;
  roundingToleranceGroupCount: number;
  asOfDate: string;
  periodLabel: string;
  sourceSoftware: string | null;
  originalFilename: string;
  isSelfBalanced: boolean;
  managementTotalDebitTry: number;
  managementTotalCreditTry: number;
  statutoryTotalDebitTry: number;
  statutoryTotalCreditTry: number;
  managementEbitdaTry: number;
  statutory690EbtTry: number;
  ebitdaTo690Bridge: EbitdaTo690BridgeBreakdown;
  matchedGroupCount: number;
  discrepancyGroupCount: number;
  items: ReconciliationItemRow[];
  createdAt: string;
}

export interface IdempotentStatutoryMizanResult extends ImportedStatutoryMizanResult {
  legalEntityId: string | null;
  idempotentReplay: boolean;
  versionNo: number;
  previousTrialBalanceId: string | null;
  previousFileSha256: string | null;
}

export interface ImportAndReconcileStatutoryMizanResult {
  imported: IdempotentStatutoryMizanResult;
  run: ReconciliationRunSummary;
  reusedExistingRun: boolean;
}

export interface StatutoryMizanHeaderSummary {
  id: string;
  legalEntityId: string | null;
  asOfDate: string;
  periodLabel: string;
  sourceSoftware: string | null;
  originalFilename: string;
  fileSha256: string;
  versionNo: number;
  previousTrialBalanceId: string | null;
  totalDebitTry: number;
  totalCreditTry: number;
  isSelfBalanced: boolean;
  importedAt: string;
}

interface StoredBridgeRunMeta {
  legalEntityId?: string | null;
  roundingToleranceTry?: number;
  roundingToleranceGroupCount?: number;
  versionNo?: number;
  previousTrialBalanceId?: string | null;
  fileSha256?: string;
  managementFingerprint?: string;
  itemMetaByGroup?: Record<
    string,
    {
      discrepancyClass: ReconciliationDiscrepancyClass;
      withinRoundingTolerance: boolean;
      responsibleOwner: string;
    }
  >;
}

interface TdhpGroupSpec {
  groupCode: string;
  groupName: string;
  rootCodes: string[];
  normalSign: "debit_minus_credit" | "credit_minus_debit";
  defaultRootCause: ReconciliationRootCauseCode;
  responsibleOwner: string;
  criticalThresholdTry: number;
  warningThresholdTry: number;
  describeGap: (mgmt: number, stat: number, delta: number) => string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TDHP_BRIDGE_GROUPS: TdhpGroupSpec[] = [
  {
    groupCode: "100",
    groupName: "100 Kasa",
    rootCodes: ["100"],
    normalSign: "debit_minus_credit",
    defaultRootCause: "CASH_100_INFLATION",
    responsibleOwner: "Hazine & Kasa Sorumlusu / SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (mgmt, stat, delta) =>
      stat > mgmt
        ? `Yasal mizanda 100 Kasa bakiyesi MAS gerçek kasasından ${Math.abs(delta).toFixed(2)} TRY daha yüksek — faturasız çıkışlar veya ortak çekimleri yüzünden kasa şişkinliği (adat faizi / vergi inceleme riski).`
        : `MAS gerçek kasa bakiyesi yasal mizandan ${Math.abs(delta).toFixed(2)} TRY farklı — müşavire teslim edilmemiş tahsilat/tediye makbuzları.`,
  },
  {
    groupCode: "101",
    groupName: "101 Alınan Çekler (Portföy / Tahsil / Ciro)",
    rootCodes: ["101"],
    normalSign: "debit_minus_credit",
    defaultRootCause: "CHECK_ENDORSEMENT_OR_CLEARING_LAG",
    responsibleOwner: "Çek Portföy Sorumlusu & SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (_mgmt, _stat, delta) =>
      `Müşteri çekleri (101) bakiyesinde ${Math.abs(delta).toFixed(2)} TRY fark — tedarikçiye ciro edilen çek bordrosunun müşavire gitmemesi veya banka tahsil valör farkı.`,
  },
  {
    groupCode: "102",
    groupName: "102 Bankalar",
    rootCodes: ["102"],
    normalSign: "debit_minus_credit",
    defaultRootCause: "UNBOOKED_BANK_TXN_OR_FX",
    responsibleOwner: "Hazine Operatörü & SMMM",
    criticalThresholdTry: 25000,
    warningThresholdTry: 1000,
    describeGap: (_mgmt, _stat, delta) =>
      `Banka hesapları (102) bakiyesinde ${Math.abs(delta).toFixed(2)} TRY fark — müşavire henüz işlenmemiş banka ekstresi, EFT/POS komisyonu veya dönem sonu döviz kur değerleme farkı.`,
  },
  {
    groupCode: "103",
    groupName: "103 Verilen Çekler ve Ödeme Emirleri (-)",
    rootCodes: ["103"],
    normalSign: "credit_minus_debit",
    defaultRootCause: "ISSUED_CHECK_NOT_DELIVERED_TO_CPA",
    responsibleOwner: "Hazine & Ödeme Sorumlusu / SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (_mgmt, _stat, delta) =>
      `Verilen çekler (103) bakiyesinde ${Math.abs(delta).toFixed(2)} TRY fark — MAS'ta keşide edilen tedarikçi çek bordrosunun / koçanının mali müşavire bildirilmemesi.`,
  },
  {
    groupCode: "120",
    groupName: "120 Alıcılar (Ticari Alacaklar)",
    rootCodes: ["120"],
    normalSign: "debit_minus_credit",
    defaultRootCause: "CUTOFF_UNBILLED_OR_UNALLOCATED_CASH",
    responsibleOwner: "Alacak Muhasebesi & SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (_mgmt, _stat, delta) =>
      `Alıcılar (120) hesabında ${Math.abs(delta).toFixed(2)} TRY fark — dönem sonu e-Fatura kesim kayması (cutoff) veya banka tahsilatının yasal defterde cariye henüz mahsup edilmemesi.`,
  },
  {
    groupCode: "131/331",
    groupName: "131 / 331 Ortaklardan Alacaklar & Ortaklara Borçlar (Net)",
    rootCodes: ["131", "331"],
    normalSign: "debit_minus_credit",
    defaultRootCause: "PARTNER_ACCOUNT_PLUG",
    responsibleOwner: "CFO / Finans Yöneticisi & SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (_mgmt, _stat, delta) =>
      `Ortaklar cari (131/331) net bakiyesinde ${Math.abs(delta).toFixed(2)} TRY fark — müşavirin belgesi eksik banka giriş/çıkışlarını geçici olarak 131/331 hesabına virmanlaması (plug).`,
  },
  {
    groupCode: "190/191/391",
    groupName: "190 / 191 / 391 KDV Hesapları (Devreden / İndirilecek / Hesaplanan Net)",
    rootCodes: ["190", "191", "391"],
    normalSign: "debit_minus_credit",
    defaultRootCause: "VAT_TAHAKKUK_UNCLOSED",
    responsibleOwner: "Vergi Muhasebesi & SMMM",
    criticalThresholdTry: 30000,
    warningThresholdTry: 2500,
    describeGap: (_mgmt, _stat, delta) =>
      `KDV hesaplarında (190+191-391) ${Math.abs(delta).toFixed(2)} TRY fark — ay sonu KDV tahakkuk/mahsup fişinin henüz kesilmemiş olması veya basit gider fişi KDV ayrımı eksikliği.`,
  },
  {
    groupCode: "300/400",
    groupName: "300 / 400 Banka Kredileri (Kısa + Uzun Vadeli Anapara)",
    rootCodes: ["300", "400"],
    normalSign: "credit_minus_debit",
    defaultRootCause: "LOAN_PRINCIPAL_VS_GROSS_INSTALLMENT",
    responsibleOwner: "Finansman Sorumlusu & SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (_mgmt, _stat, delta) =>
      `Banka kredileri (300/400) bakiyesinde ${Math.abs(delta).toFixed(2)} TRY fark — ödenen kredi taksitinde anapara (300) ile faiz+BSMV+KKDF (780) ayrımının yasal mizanda brüt düşülmesi veya tahakkuk farkı.`,
  },
  {
    groupCode: "320",
    groupName: "320 Satıcılar (Ticari Borçlar)",
    rootCodes: ["320"],
    normalSign: "credit_minus_debit",
    defaultRootCause: "MISSING_PURCHASE_INVOICE",
    responsibleOwner: "Satınalma / Borç Muhasebesi & SMMM",
    criticalThresholdTry: 50000,
    warningThresholdTry: 5000,
    describeGap: (_mgmt, _stat, delta) =>
      `Satıcılar (320) hesabında ${Math.abs(delta).toFixed(2)} TRY fark — ödemesi bankadan çıkmış veya MAS'a girilmiş ancak e-Faturası mali müşavire henüz ulaşmamış tedarikçi alımı.`,
  },
  {
    groupCode: "335",
    groupName: "335 Personele Borçlar & İş Avansları (195 Net)",
    rootCodes: ["335", "195"],
    normalSign: "credit_minus_debit",
    defaultRootCause: "PAYROLL_ADVANCE_OR_EXPENSE_GAP",
    responsibleOwner: "İK / Bordro Sorumlusu & SMMM",
    criticalThresholdTry: 25000,
    warningThresholdTry: 2500,
    describeGap: (_mgmt, _stat, delta) =>
      `Personel ve iş avansı (335/195) hesaplarında ${Math.abs(delta).toFixed(2)} TRY fark — maaş tahakkuk bordrosu, çalışan cebinden yapılan harcama (spender) fişi veya iş avansı kapama farkı.`,
  },
  {
    groupCode: "360/361",
    groupName: "360 / 361 Ödenecek Vergi, Stopaj, KDV Tevkifatı ve SGK Primleri",
    rootCodes: ["360", "361"],
    normalSign: "credit_minus_debit",
    defaultRootCause: "UNPAID_OR_RESTRUCTURED_TAX_DEBT",
    responsibleOwner: "Finans Yöneticisi & SMMM",
    criticalThresholdTry: 35000,
    warningThresholdTry: 2500,
    describeGap: (_mgmt, _stat, delta) =>
      `Vergi ve SGK (360/361) hesaplarında ${Math.abs(delta).toFixed(2)} TRY fark — KDV/Muhtasar/SGK tahakkuku, tevkifat mahsubu veya yapılandırma/tecil taksit farkı.`,
  },
];

const TB_ENTITY_SQL = `coalesce(
  (
    select coalesce(
             nullif(al.after_data->>'legalEntityId', '')::uuid,
             al.legal_entity_id
           )
      from public.audit_logs al
     where al.entity_table = 'statutory_trial_balances'
       and al.entity_id = tb.id
       and al.action = 'statutory_mizan_imported'
     order by al.created_at asc, al.id asc
     limit 1
  ),
  (select le.id from public.legal_entities le where le.is_default = true limit 1)
)`;

async function resolveTargetLegalEntity(
  client: PoolClient | Pool,
  explicitLegalEntityId?: string | null,
): Promise<{ legalEntityId: string | null; isDefaultEntity: boolean; activeSessionEntityId: string | null }> {
  const ctxRes = await client.query<{
    active_entity_id: string | null;
    default_entity_id: string | null;
  }>(
    `select public.current_legal_entity_id()::text as active_entity_id,
            (select id::text from public.legal_entities where is_default = true limit 1) as default_entity_id`,
  );
  const activeSessionEntityId = ctxRes.rows[0]?.active_entity_id ?? null;
  const defaultEntityId = ctxRes.rows[0]?.default_entity_id ?? null;

  if (explicitLegalEntityId !== undefined && explicitLegalEntityId !== null && explicitLegalEntityId.trim() !== "") {
    const cleanId = explicitLegalEntityId.trim();
    if (!UUID_RE.test(cleanId)) {
      throw new DomainError("VALIDATION", "Geçersiz tüzel kişilik kimliği (legalEntityId).");
    }
    if (activeSessionEntityId && activeSessionEntityId !== cleanId) {
      throw new DomainError(
        "FORBIDDEN",
        "Aktif tüzel kişilik kapsamı dışında mizan yükleme veya mutabakat işlemi yapılamaz.",
      );
    }
    const leRes = await client.query<{ id: string; is_default: boolean }>(
      `select id::text as id, is_default from public.legal_entities where id = $1::uuid limit 1`,
      [cleanId],
    );
    if (leRes.rowCount !== 1) {
      throw new DomainError("NOT_FOUND", `Tüzel kişilik bulunamadı: ${cleanId}`);
    }
    return {
      legalEntityId: leRes.rows[0].id,
      isDefaultEntity: Boolean(leRes.rows[0].is_default),
      activeSessionEntityId,
    };
  }

  const effectiveId = activeSessionEntityId ?? defaultEntityId;
  return {
    legalEntityId: effectiveId,
    isDefaultEntity: effectiveId !== null && effectiveId === defaultEntityId,
    activeSessionEntityId,
  };
}

async function computeManagementLedgerFingerprint(
  client: PoolClient,
  asOfDate: string,
  legalEntityId: string | null,
  isDefaultEntity: boolean,
): Promise<string> {
  const fpRes = await client.query<{
    entry_count: number;
    max_entry_no: string;
    sum_dr: string;
    sum_cr: string;
  }>(
    `select count(distinct je.id)::int as entry_count,
            coalesce(max(je.entry_no), 0)::text as max_entry_no,
            coalesce(sum(jl.debit_try), 0)::numeric(16,2)::text as sum_dr,
            coalesce(sum(jl.credit_try), 0)::numeric(16,2)::text as sum_cr
       from public.management_journal_entries je
       left join public.management_journal_lines jl on jl.entry_id = je.id
      where je.status in ('posted', 'reversed')
        and je.entry_date <= $1::date
        and ($2::uuid is null or je.legal_entity_id = $2::uuid or ($3::boolean and je.legal_entity_id is null))`,
    [asOfDate, legalEntityId, isDefaultEntity],
  );
  const row = fpRes.rows[0];
  return `${row?.entry_count ?? 0}:${row?.max_entry_no ?? "0"}:${row?.sum_dr ?? "0.00"}:${row?.sum_cr ?? "0.00"}`;
}

/**
 * CSG-04 & CSG-06: Entity-scoped and `(legal_entity_id, as_of_date, file_sha256)` idempotent
 * SMMM statutory mizan importer.
 * - Re-uploading the identical file for the same `(legal_entity_id, as_of_date)` returns the
 *   existing `statutory_trial_balances` header without duplicating header or line rows.
 * - Uploading a revised file with a new `file_sha256` creates a traceable new version (`versionNo = N + 1`,
 *   `previousTrialBalanceId` linked in `audit_logs`).
 */
function isPgPool(poolOrClient: Pool | PoolClient): poolOrClient is Pool {
  return !("release" in poolOrClient && typeof poolOrClient.release === "function");
}

export async function importStatutoryMizanIdempotent(
  poolOrClient: Pool | PoolClient,
  input: ImportStatutoryMizanInput,
  actorId: string,
  options?: { legalEntityId?: string | null },
): Promise<IdempotentStatutoryMizanResult> {
  const parsed = await parseStatutoryMizanBuffer(input.buffer, input.originalFilename);
  const fileSha256 = createHash("sha256").update(input.buffer).digest("hex");

  const isPool = isPgPool(poolOrClient);
  const client = isPool ? await poolOrClient.connect() : poolOrClient;

  try {
    if (isPool) await client.query("begin");

    const entity = await resolveTargetLegalEntity(client, options?.legalEntityId);
    const lockKey = `${entity.legalEntityId ?? "default"}:${input.asOfDate}:${fileSha256}`;
    await client.query(
      `select pg_advisory_xact_lock(hashtext('mas_nakit_radar:statutory_mizan_csg06'), hashtext($1))`,
      [lockKey],
    );

    const existingRes = await client.query<{
      id: string;
      as_of_date: string;
      period_label: string;
      source_software: string | null;
      original_filename: string;
      file_sha256: string;
      total_debit_try: string;
      total_credit_try: string;
      is_self_balanced: boolean;
      version_no: number | null;
      prev_tb_id: string | null;
      prev_sha: string | null;
    }>(
      `select tb.id::text as id,
              to_char(tb.as_of_date, 'YYYY-MM-DD') as as_of_date,
              tb.period_label,
              tb.source_software,
              tb.original_filename,
              tb.file_sha256,
              tb.total_debit_try::text,
              tb.total_credit_try::text,
              tb.is_self_balanced,
              (
                select (al.after_data->>'versionNo')::int
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as version_no,
              (
                select nullif(al.after_data->>'previousTrialBalanceId', '')
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as prev_tb_id,
              (
                select nullif(al.after_data->>'previousFileSha256', '')
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as prev_sha
         from public.statutory_trial_balances tb
        where tb.as_of_date = $1::date
          and tb.file_sha256 = $2
          and (${TB_ENTITY_SQL}) is not distinct from $3::uuid
        order by tb.imported_at asc, tb.id asc
        limit 1`,
      [input.asOfDate, fileSha256, entity.legalEntityId],
    );

    const existing = existingRes.rows[0];
    if (existing) {
      if (isPool) await client.query("commit");
      return {
        trialBalanceId: existing.id,
        legalEntityId: entity.legalEntityId,
        idempotentReplay: true,
        versionNo: existing.version_no ?? 1,
        previousTrialBalanceId: existing.prev_tb_id ?? null,
        previousFileSha256: existing.prev_sha ?? null,
        asOfDate: existing.as_of_date,
        periodLabel: existing.period_label,
        sourceSoftware: existing.source_software,
        originalFilename: existing.original_filename,
        fileSha256: existing.file_sha256,
        leafCount: parsed.leafCount,
        nonLeafCount: parsed.nonLeafCount,
        totalDebitTry: money(existing.total_debit_try),
        totalCreditTry: money(existing.total_credit_try),
        isSelfBalanced: existing.is_self_balanced,
        parentWarnings: parsed.parentWarnings,
      };
    }

    const priorRes = await client.query<{
      id: string;
      file_sha256: string;
    }>(
      `select tb.id::text as id,
              tb.file_sha256
         from public.statutory_trial_balances tb
        where tb.as_of_date = $1::date
          and (${TB_ENTITY_SQL}) is not distinct from $2::uuid
        order by tb.imported_at desc, tb.id desc`,
      [input.asOfDate, entity.legalEntityId],
    );
    const versionNo = priorRes.rows.length + 1;
    const previousTrialBalanceId = priorRes.rows[0]?.id ?? null;
    const previousFileSha256 = priorRes.rows[0]?.file_sha256 ?? null;

    const headerRes = await client.query<{ id: string; is_self_balanced: boolean }>(
      `insert into public.statutory_trial_balances
         (as_of_date, period_label, source_software, original_filename, file_sha256,
          total_debit_try, total_credit_try, imported_by)
       values ($1::date, $2, $3, $4, $5, $6::numeric(16,2), $7::numeric(16,2), $8)
       returning id::text, is_self_balanced`,
      [
        input.asOfDate,
        input.periodLabel.trim(),
        input.sourceSoftware?.trim() || "Luca / Logo / Standart Mizan",
        input.originalFilename.trim(),
        fileSha256,
        parsed.totalDebitTry.toFixed(2),
        parsed.totalCreditTry.toFixed(2),
        actorId,
      ],
    );
    const trialBalanceId = headerRes.rows[0].id;

    for (const line of parsed.lines) {
      await client.query(
        `insert into public.statutory_trial_balance_lines
           (trial_balance_id, account_code, tdhp_root_code, account_name, is_leaf,
            debit_total_try, credit_total_try, debit_balance_try, credit_balance_try)
         values ($1, $2, $3, $4, $5, $6::numeric(16,2), $7::numeric(16,2), $8::numeric(16,2), $9::numeric(16,2))`,
        [
          trialBalanceId,
          line.accountCode,
          line.tdhpRootCode,
          line.accountName,
          line.isLeaf,
          line.debitTotalTry.toFixed(2),
          line.creditTotalTry.toFixed(2),
          line.debitBalanceTry.toFixed(2),
          line.creditBalanceTry.toFixed(2),
        ],
      );
    }

    await audit(client, {
      actor: actorId,
      action: "statutory_mizan_imported",
      entityTable: "statutory_trial_balances",
      entityId: trialBalanceId,
      after: {
        legalEntityId: entity.legalEntityId,
        versionNo,
        previousTrialBalanceId,
        previousFileSha256,
        asOfDate: input.asOfDate,
        periodLabel: input.periodLabel.trim(),
        originalFilename: input.originalFilename.trim(),
        fileSha256,
        leafCount: parsed.leafCount,
        nonLeafCount: parsed.nonLeafCount,
        totalDebitTry: parsed.totalDebitTry,
        totalCreditTry: parsed.totalCreditTry,
        isSelfBalanced: headerRes.rows[0].is_self_balanced,
        parentWarningCount: parsed.parentWarnings.length,
      },
    });

    if (isPool) await client.query("commit");

    return {
      trialBalanceId,
      legalEntityId: entity.legalEntityId,
      idempotentReplay: false,
      versionNo,
      previousTrialBalanceId,
      previousFileSha256,
      asOfDate: input.asOfDate,
      periodLabel: input.periodLabel.trim(),
      sourceSoftware: input.sourceSoftware?.trim() || "Luca / Logo / Standart Mizan",
      originalFilename: input.originalFilename.trim(),
      fileSha256,
      leafCount: parsed.leafCount,
      nonLeafCount: parsed.nonLeafCount,
      totalDebitTry: parsed.totalDebitTry,
      totalCreditTry: parsed.totalCreditTry,
      isSelfBalanced: headerRes.rows[0].is_self_balanced,
      parentWarnings: parsed.parentWarnings,
    };
  } catch (err) {
    if (isPool) await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    if (isPool) client.release();
  }
}

/**
 * CSG-04 & CSG-06 end-to-end entry point for `/data/trial-balance-bridge`:
 * - Identical `(legal_entity_id, as_of_date, file_sha256)` upload with unchanged management ledger
 *   returns the existing statutory mizan AND existing reconciliation run (`reusedExistingRun = true`)
 *   with zero duplicate rows.
 * - Revised file (`new file_sha256`) creates a new versioned statutory mizan + traceable new reconciliation run.
 */
export async function importAndReconcileStatutoryMizan(
  pool: Pool,
  input: ImportStatutoryMizanInput,
  actorId: string,
  options?: { legalEntityId?: string | null; forceNewRun?: boolean },
): Promise<ImportAndReconcileStatutoryMizanResult> {
  const client = await pool.connect();
  let reusedRunId: string | null = null;
  let importedResult: IdempotentStatutoryMizanResult | null = null;
  let freshRunResult: ReconciliationRunSummary | null = null;

  try {
    await client.query("begin");
    const imported = await importStatutoryMizanIdempotent(client, input, actorId, {
      legalEntityId: options?.legalEntityId,
    });
    importedResult = imported;

    if (imported.idempotentReplay && !options?.forceNewRun) {
      const entity = await resolveTargetLegalEntity(
        client,
        options?.legalEntityId ?? imported.legalEntityId,
      );
      const currentFp = await computeManagementLedgerFingerprint(
        client,
        imported.asOfDate,
        entity.legalEntityId,
        entity.isDefaultEntity,
      );
      const existingRunRes = await client.query<{
        id: string;
        bridge_json: Record<string, unknown>;
      }>(
        `select r.id::text as id,
                r.ebitda_to_690_bridge_json as bridge_json
           from public.trial_balance_reconciliation_runs r
          where r.statutory_trial_balance_id = $1::uuid
          order by r.created_at desc, r.id desc
          limit 1`,
        [imported.trialBalanceId],
      );
      const latestRun = existingRunRes.rows[0];
      const storedMeta = (latestRun?.bridge_json?._meta ?? null) as StoredBridgeRunMeta | null;
      if (
        latestRun &&
        (!storedMeta?.managementFingerprint || storedMeta.managementFingerprint === currentFp)
      ) {
        reusedRunId = latestRun.id;
      }
    }

    if (!reusedRunId) {
      freshRunResult = await reconcileTrialBalance(client, imported.trialBalanceId, actorId, {
        legalEntityId: options?.legalEntityId ?? imported.legalEntityId,
      });
    }

    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (reusedRunId && importedResult) {
    const loaded = await loadReconciliationRun(pool, reusedRunId, {
      legalEntityId: options?.legalEntityId ?? importedResult.legalEntityId,
    });
    if (loaded) {
      return { imported: importedResult, run: loaded, reusedExistingRun: true };
    }
    const fallbackRun = await reconcileTrialBalance(
      pool,
      importedResult.trialBalanceId,
      actorId,
      { legalEntityId: options?.legalEntityId ?? importedResult.legalEntityId },
    );
    return { imported: importedResult, run: fallbackRun, reusedExistingRun: false };
  }

  return {
    imported: importedResult!,
    run: freshRunResult!,
    reusedExistingRun: false,
  };
}

export async function listStatutoryTrialBalances(
  pool: Pool,
  options?: { legalEntityId?: string | null; limit?: number },
): Promise<StatutoryMizanHeaderSummary[]> {
  const limit = Math.max(1, Math.min(100, options?.limit ?? 20));
  const explicitEntityId = options?.legalEntityId?.trim() || null;

  const res = await pool.query<{
    id: string;
    legal_entity_id: string | null;
    as_of_date: string;
    period_label: string;
    source_software: string | null;
    original_filename: string;
    file_sha256: string;
    version_no: number | null;
    prev_tb_id: string | null;
    total_debit_try: string;
    total_credit_try: string;
    is_self_balanced: boolean;
    imported_at: string;
  }>(
    `with scoped as (
       select tb.id::text as id,
              (${TB_ENTITY_SQL})::text as legal_entity_id,
              (${TB_ENTITY_SQL}) as legal_entity_uuid,
              to_char(tb.as_of_date, 'YYYY-MM-DD') as as_of_date,
              tb.period_label,
              tb.source_software,
              tb.original_filename,
              tb.file_sha256,
              (
                select (al.after_data->>'versionNo')::int
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as version_no,
              (
                select nullif(al.after_data->>'previousTrialBalanceId', '')
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as prev_tb_id,
              tb.total_debit_try::text,
              tb.total_credit_try::text,
              tb.is_self_balanced,
              tb.imported_at as imported_at_ts,
              to_char(tb.imported_at at time zone 'Europe/Istanbul', 'YYYY-MM-DD HH24:MI') as imported_at
         from public.statutory_trial_balances tb
     )
     select id, legal_entity_id, as_of_date, period_label, source_software, original_filename,
            file_sha256, version_no, prev_tb_id, total_debit_try, total_credit_try, is_self_balanced, imported_at
       from scoped
      where (
              $1::uuid is not null and legal_entity_uuid = $1::uuid
            )
         or (
              $1::uuid is null and coalesce(public.matches_active_legal_entity(legal_entity_uuid), false)
            )
      order by as_of_date desc, imported_at_ts desc
      limit $2`,
    [explicitEntityId, limit],
  );

  return res.rows.map((r) => ({
    id: r.id,
    legalEntityId: r.legal_entity_id,
    asOfDate: r.as_of_date,
    periodLabel: r.period_label,
    sourceSoftware: r.source_software,
    originalFilename: r.original_filename,
    fileSha256: r.file_sha256,
    versionNo: r.version_no ?? 1,
    previousTrialBalanceId: r.prev_tb_id ?? null,
    totalDebitTry: money(r.total_debit_try),
    totalCreditTry: money(r.total_credit_try),
    isSelfBalanced: r.is_self_balanced,
    importedAt: r.imported_at,
  }));
}

interface GroupDiagnosticResult {
  discrepancyClass: ReconciliationDiscrepancyClass;
  rootCauseCode: ReconciliationRootCauseCode;
  explanationPrefix: string | null;
  candidateEvidence: CandidateEvidenceRecord[];
}

async function diagnoseGroupDiscrepancyAndEvidence(params: {
  client: PoolClient;
  spec: TdhpGroupSpec;
  asOfDate: string;
  legalEntityId: string | null;
  isDefaultEntity: boolean;
  mDebit: number;
  mCredit: number;
  sDebit: number;
  sCredit: number;
  mgmtNet: number;
  statNet: number;
  deltaTry: number;
  statutoryTrialBalanceId: string;
}): Promise<GroupDiagnosticResult> {
  const {
    client,
    spec,
    asOfDate,
    legalEntityId,
    isDefaultEntity,
    mDebit,
    mCredit,
    sDebit,
    sCredit,
    mgmtNet,
    statNet,
    deltaTry,
    statutoryTrialBalanceId,
  } = params;

  const absDelta = Math.abs(deltaTry);
  const halfAbsDelta = Number(decimal(absDelta).div(2).round(2).toFixed(2));
  const out: CandidateEvidenceRecord[] = [];
  const seenKeys = new Set<string>();
  const pushUnique = (ev: CandidateEvidenceRecord, front = false) => {
    const k = `${ev.entityTable}:${ev.entityId}`;
    if (seenKeys.has(k)) return;
    seenKeys.add(k);
    if (front) out.unshift(ev);
    else out.push(ev);
  };

  // ── 1) Check Foreign-Currency Valuation Signals (`fx_valuation_difference`) ─────────────────
  const fxJeRes = await client.query<{
    id: string;
    entry_no: string;
    entry_date: string;
    source_type: string;
    status: string;
    description: string;
    native_currency: string;
    net_try: string;
    abs_try: string;
    line_memo: string | null;
  }>(
    `select je.id::text as id,
            je.entry_no::text as entry_no,
            to_char(je.entry_date, 'YYYY-MM-DD') as entry_date,
            je.source_type,
            je.status,
            je.description,
            jl.native_currency,
            (coalesce(jl.debit_try, 0) - coalesce(jl.credit_try, 0))::numeric(16,2)::text as net_try,
            greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0), jl.debit_native, jl.credit_native)::numeric(16,2)::text as abs_try,
            jl.line_memo
       from public.management_journal_entries je
       join public.management_journal_lines jl on jl.entry_id = je.id
       join public.management_accounts ma on ma.id = jl.account_id
      where je.status in ('posted', 'reversed', 'provisional_fx')
        and je.entry_date <= $1::date
        and ma.tdhp_root_code = any($2::text[])
        and ($3::uuid is null or je.legal_entity_id = $3::uuid or ($4::boolean and je.legal_entity_id is null))
        and (
          jl.native_currency <> 'TRY'
          or je.source_type = 'fx_revaluation'
          or coalesce(jl.line_memo, '') ~ '\\[VUK280:[A-Z]{3}\\]'
        )
      order by (je.source_type = 'fx_revaluation') desc, je.entry_date desc
      limit 8`,
    [asOfDate, spec.rootCodes, legalEntityId, isDefaultEntity],
  );
  const statFxLeafRes = await client.query<{
    account_code: string;
    account_name: string;
    debit_total_try: string;
    credit_total_try: string;
  }>(
    `select account_code, account_name, debit_total_try::text, credit_total_try::text
       from public.statutory_trial_balance_lines
      where trial_balance_id = $1::uuid
        and is_leaf = true
        and tdhp_root_code = any($2::text[])`,
    [statutoryTrialBalanceId, spec.rootCodes],
  );

  // Compute pure-TRY management net vs pure-TRY statutory leaf net (when statutory sub-accounts exist)
  let mgmtFxSigned = decimal(0);
  let vuk280Signed = decimal(0);
  for (const r of fxJeRes.rows) {
    if (r.status === "provisional_fx") continue;
    const rawDrMinusCr = decimal(r.net_try);
    const signed =
      spec.normalSign === "debit_minus_credit" ? rawDrMinusCr : rawDrMinusCr.times(-1);
    mgmtFxSigned = mgmtFxSigned.plus(signed);
    if (r.source_type === "fx_revaluation" || (r.line_memo ?? "").includes("[VUK280:")) {
      vuk280Signed = vuk280Signed.plus(signed);
    }
  }
  const mgmtPureTryNet = Number(decimal(mgmtNet).minus(mgmtFxSigned).round(2).toFixed(2));

  const fxNameRe = /\b(USD|EUR|GBP|DOVIZ|DÖVİZ|KUR|FX|EXPORT|İHRACAT|IHRACAT)\b/i;
  const hasExplicitFxStatSubAccounts =
    statFxLeafRes.rows.length > 1 && statFxLeafRes.rows.some((l) => fxNameRe.test(l.account_name));
  let statPureTryNet: number | null = null;
  if (hasExplicitFxStatSubAccounts) {
    let spAcc = decimal(0);
    for (const l of statFxLeafRes.rows) {
      if (fxNameRe.test(l.account_name)) continue;
      const dr = decimal(l.debit_total_try);
      const cr = decimal(l.credit_total_try);
      spAcc =
        spec.normalSign === "debit_minus_credit" ? spAcc.plus(dr.minus(cr)) : spAcc.plus(cr.minus(dr));
    }
    statPureTryNet = Number(spAcc.round(2).toFixed(2));
  }

  const vuk280MatchesDelta =
    !vuk280Signed.eq(0) &&
    decimal(deltaTry).minus(vuk280Signed).abs().lte(TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY);
  const pureTryAlignedWhileFxDiffers =
    fxJeRes.rows.length > 0 &&
    ((statPureTryNet !== null &&
      Math.abs(mgmtPureTryNet - statPureTryNet) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY) ||
      (mgmtPureTryNet === 0 && fxJeRes.rows.length > 0 && !mgmtFxSigned.eq(0)));

  // ── 2) Check Reversed / Sign-Flipped & Missing Storno Signals (`reversed_or_sign_flipped`) ──
  const drDiff = Number(decimal(mDebit).minus(sDebit).round(2).toFixed(2));
  const crDiff = Number(decimal(sCredit).minus(mCredit).round(2).toFixed(2));
  const exactSignMirror =
    Math.abs(mgmtNet) > TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY &&
    Math.abs(statNet) > TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY &&
    Math.sign(mgmtNet) !== Math.sign(statNet) &&
    Math.abs(mgmtNet + statNet) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY;
  const exactDebitCreditTransposition =
    halfAbsDelta > TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY &&
    ((Math.abs(drDiff - halfAbsDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY &&
      Math.abs(crDiff - halfAbsDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY) ||
      (Math.abs(-drDiff - halfAbsDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY &&
        Math.abs(-crDiff - halfAbsDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY));

  const stornoRes = await client.query<{
    id: string;
    entry_no: string;
    entry_date: string;
    source_type: string;
    status: string;
    description: string;
    line_amt: string;
  }>(
    `select je.id::text as id,
            je.entry_no::text as entry_no,
            to_char(je.entry_date, 'YYYY-MM-DD') as entry_date,
            je.source_type,
            je.status,
            je.description,
            coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0)::numeric(16,2)::text as line_amt
       from public.management_journal_entries je
       join public.management_journal_lines jl on jl.entry_id = je.id
       join public.management_accounts ma on ma.id = jl.account_id
      where je.entry_date <= $1::date
        and ma.tdhp_root_code = any($2::text[])
        and ($3::uuid is null or je.legal_entity_id = $3::uuid or ($4::boolean and je.legal_entity_id is null))
        and (
          je.source_type = 'reversal'
          or je.status = 'reversed'
        )
      group by je.id
      order by abs(coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0) - $5::numeric) asc,
               je.entry_date desc
      limit 5`,
    [asOfDate, spec.rootCodes, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
  );

  const matchingStornoRow = stornoRes.rows.find(
    (r) => Math.abs(money(r.line_amt) - absDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
  );

  let transposedJeRow: {
    id: string;
    entry_no: string;
    entry_date: string;
    description: string;
    line_amt: string;
  } | null = null;
  if (exactSignMirror || exactDebitCreditTransposition) {
    const transRes = await client.query<{
      id: string;
      entry_no: string;
      entry_date: string;
      description: string;
      line_amt: string;
    }>(
      `select je.id::text as id,
              je.entry_no::text as entry_no,
              to_char(je.entry_date, 'YYYY-MM-DD') as entry_date,
              je.description,
              coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0)::numeric(16,2)::text as line_amt
         from public.management_journal_entries je
         join public.management_journal_lines jl on jl.entry_id = je.id
         join public.management_accounts ma on ma.id = jl.account_id
        where je.status in ('posted', 'reversed')
          and je.entry_date <= $1::date
          and ma.tdhp_root_code = any($2::text[])
          and ($3::uuid is null or je.legal_entity_id = $3::uuid or ($4::boolean and je.legal_entity_id is null))
        group by je.id
        order by abs(coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0) - $5::numeric) asc,
                 je.entry_date desc
        limit 3`,
      [asOfDate, spec.rootCodes, legalEntityId, isDefaultEntity, halfAbsDelta.toFixed(2)],
    );
    transposedJeRow =
      transRes.rows.find(
        (r) => Math.abs(money(r.line_amt) - halfAbsDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
      ) ?? transRes.rows[0] ?? null;
  }

  // ── 3) Check Post-Cutoff / Same-Amount-Different-Date Window `(asOfDate, asOfDate + 15d]` ───
  const postCutoffJeRes = await client.query<{
    id: string;
    entry_no: string;
    entry_date: string;
    source_type: string;
    source_id: string | null;
    description: string;
    line_amt: string;
  }>(
    `select je.id::text as id,
            je.entry_no::text as entry_no,
            to_char(je.entry_date, 'YYYY-MM-DD') as entry_date,
            je.source_type,
            je.source_id::text as source_id,
            je.description,
            coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0)::numeric(16,2)::text as line_amt
       from public.management_journal_entries je
       join public.management_journal_lines jl on jl.entry_id = je.id
       join public.management_accounts ma on ma.id = jl.account_id
      where je.status = 'posted'
        and je.entry_date > $1::date
        and je.entry_date <= ($1::date + interval '15 days')::date
        and ma.tdhp_root_code = any($2::text[])
        and ($3::uuid is null or je.legal_entity_id = $3::uuid or ($4::boolean and je.legal_entity_id is null))
      group by je.id
      order by abs(coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0) - $5::numeric) asc,
               je.entry_date asc
      limit 5`,
    [asOfDate, spec.rootCodes, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
  );
  const postCutoffMatch = postCutoffJeRes.rows.find(
    (r) => Math.abs(money(r.line_amt) - absDelta) <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
  );

  // Also check post-cutoff invoices in `(asOfDate, asOfDate + 15 days]` so document-level invoice refs appear in candidateEvidence
  let postCutoffDomainEv: CandidateEvidenceRecord | null = null;
  if (spec.groupCode === "120" || spec.groupCode === "320" || spec.groupCode === "190/191/391") {
    const postInv = await client.query<{
      id: string;
      invoice_no: string;
      issue_date: string;
      amt: string;
      party_name: string | null;
    }>(
      `select i.id::text as id,
              i.invoice_no,
              to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
              coalesce(i.payable_amount, i.gross_amount)::numeric(16,2)::text as amt,
              p.name as party_name
         from public.invoices i
         left join public.parties p on p.id = i.party_id
        where i.status <> 'cancelled'
          and i.archived_at is null
          and i.issue_date > $1::date
          and i.issue_date <= ($1::date + interval '15 days')::date
          and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
          and abs(coalesce(i.payable_amount, i.gross_amount) - $4::numeric) <= 0.05
        order by i.issue_date asc
        limit 1`,
      [asOfDate, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    const pRow = postInv.rows[0];
    if (pRow) {
      postCutoffDomainEv = {
        entityTable: "invoices",
        entityId: pRow.id,
        docRef: pRow.invoice_no,
        docDate: pRow.issue_date,
        amountTry: money(pRow.amt),
        summary: `[Cutoff / Dönem Kesim Kanıtı] Aynı tutar farklı tarih (${pRow.issue_date} > ${asOfDate}): ${pRow.invoice_no} (${pRow.party_name ?? "Cari"})`,
      };
    }
  }

  // Check bank value_date > asOfDate cutoff on 102
  let bankValDateCutoffEv: CandidateEvidenceRecord | null = null;
  if (spec.groupCode === "102") {
    const valCutoff = await client.query<{
      id: string;
      tx_date: string;
      val_date: string;
      amt: string;
      reference_no: string | null;
      description: string | null;
    }>(
      `select id::text as id,
              to_char(txn_date, 'YYYY-MM-DD') as tx_date,
              to_char(value_date, 'YYYY-MM-DD') as val_date,
              abs(amount)::numeric(16,2)::text as amt,
              reference_no,
              description
         from public.bank_transactions
        where status <> 'ignored'
          and ($2::uuid is null or legal_entity_id = $2::uuid or ($3::boolean and legal_entity_id is null))
          and (
            (txn_date <= $1::date and value_date > $1::date)
            or (txn_date > $1::date and txn_date <= ($1::date + interval '15 days')::date)
          )
          and abs(abs(amount) - $4::numeric) <= 0.05
        order by txn_date asc
        limit 1`,
      [asOfDate, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    const vRow = valCutoff.rows[0];
    if (vRow) {
      bankValDateCutoffEv = {
        entityTable: "bank_transactions",
        entityId: vRow.id,
        docRef: vRow.reference_no ?? vRow.id.slice(0, 8),
        docDate: vRow.tx_date,
        amountTry: money(vRow.amt),
        summary: `[Cutoff / Valör Kesim Kanıtı] İşlem ${vRow.tx_date} / Valör ${vRow.val_date} (kesim ${asOfDate}): ${vRow.description ?? "Banka hareketi"}`,
      };
    }
  }

  // ── 4) Gather standard group candidate evidence (scoped to entity & prioritizing exact delta) ─
  if (spec.groupCode === "120" || spec.groupCode === "190/191/391") {
    const invRes = await client.query<{
      id: string;
      invoice_no: string;
      issue_date: string;
      gross_amount: string;
      status: string;
      party_name: string | null;
      has_je: boolean;
    }>(
      `select i.id::text,
              i.invoice_no,
              to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
              coalesce(i.payable_amount, i.gross_amount)::numeric(16,2)::text as gross_amount,
              i.status,
              p.name as party_name,
              exists (
                select 1 from public.management_journal_entries je
                 where je.source_type = 'invoice' and je.source_id = i.id and je.status = 'posted'
              ) as has_je
         from public.invoices i
         left join public.parties p on p.id = i.party_id
        where i.direction = 'sales'
          and i.archived_at is null
          and i.issue_date <= $1::date
          and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
        order by
          (abs(coalesce(i.payable_amount, i.gross_amount) - $4::numeric) <= 0.05) desc,
          (i.status = 'cancelled') desc,
          (i.issue_date >= date_trunc('month', $1::date)::date) desc,
          has_je asc,
          i.gross_amount desc,
          i.issue_date desc
        limit 5`,
      [asOfDate, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    for (const r of invRes.rows) {
      pushUnique({
        entityTable: "invoices",
        entityId: r.id,
        docRef: r.invoice_no,
        docDate: r.issue_date,
        amountTry: money(r.gross_amount),
        summary:
          r.status === "cancelled"
            ? `İptal/Storno edilmiş satış faturası (${r.party_name ?? "Müşteri"}): ${r.invoice_no}`
            : `${r.has_je ? "Kesim/Cutoff adayı" : "Yevmiyesiz fatura"} (${r.party_name ?? "Müşteri"}): ${r.invoice_no}`,
      });
    }
  } else if (spec.groupCode === "320" || spec.groupCode === "335") {
    const invRes = await client.query<{
      id: string;
      invoice_no: string;
      issue_date: string;
      gross_amount: string;
      status: string;
      spender_employee_name: string | null;
      party_name: string | null;
      has_je: boolean;
    }>(
      `select i.id::text,
              i.invoice_no,
              to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
              coalesce(i.payable_amount, i.gross_amount)::numeric(16,2)::text as gross_amount,
              i.status,
              i.spender_employee_name,
              p.name as party_name,
              exists (
                select 1 from public.management_journal_entries je
                 where je.source_type = 'invoice' and je.source_id = i.id and je.status = 'posted'
              ) as has_je
         from public.invoices i
         left join public.parties p on p.id = i.party_id
        where i.direction = 'purchase'
          and i.archived_at is null
          and i.issue_date <= $1::date
          and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
        order by
          (abs(coalesce(i.payable_amount, i.gross_amount) - $4::numeric) <= 0.05) desc,
          (i.status = 'cancelled') desc,
          (i.issue_date >= date_trunc('month', $1::date)::date) desc,
          has_je asc,
          i.gross_amount desc,
          i.issue_date desc
        limit 5`,
      [asOfDate, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    for (const r of invRes.rows) {
      pushUnique({
        entityTable: "invoices",
        entityId: r.id,
        docRef: r.invoice_no,
        docDate: r.issue_date,
        amountTry: money(r.gross_amount),
        summary:
          r.status === "cancelled"
            ? `İptal/Storno edilmiş alış faturası (${r.party_name ?? "Tedarikçi"}): ${r.invoice_no}`
            : r.spender_employee_name
              ? `Çalışan harcama fişi (${r.spender_employee_name}): ${r.invoice_no}`
              : `${r.has_je ? "Dönem içi/sonu alış faturası" : "Yevmiyesiz alış faturası"} (${r.party_name ?? "Tedarikçi"}): ${r.invoice_no}`,
      });
    }
  } else if (spec.groupCode === "101" || spec.groupCode === "103") {
    const brdRes = await client.query<{
      id: string;
      bordro_no: string;
      bordro_type: string;
      bordro_date: string;
      total_amount: string;
    }>(
      `select cb.id::text as id,
              cb.bordro_no,
              cb.bordro_type,
              to_char(cb.bordro_date, 'YYYY-MM-DD') as bordro_date,
              cb.total_amount::text
         from public.check_bordros cb
        where cb.bordro_date <= $1::date
          and (
            $2::uuid is null
            or exists (
              select 1
                from public.checks c
               where (
                 c.last_bordro_id = cb.id
                 or exists (select 1 from public.check_events ce where ce.bordro_id = cb.id and ce.check_id = c.id)
               )
                 and (c.legal_entity_id = $2::uuid or ($3::boolean and c.legal_entity_id is null))
            )
          )
        order by
          (abs(cb.total_amount - $4::numeric) <= 0.05) desc,
          (cb.bordro_date >= date_trunc('month', $1::date)::date) desc,
          cb.bordro_date desc
        limit 5`,
      [asOfDate, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    for (const r of brdRes.rows) {
      pushUnique({
        entityTable: "check_bordros",
        entityId: r.id,
        docRef: r.bordro_no,
        docDate: r.bordro_date,
        amountTry: money(r.total_amount),
        summary: `Çek bordrosu (${r.bordro_type}): ${r.bordro_no}`,
      });
    }
  } else if (spec.groupCode === "102") {
    const btRes = await client.query<{
      id: string;
      tx_date: string;
      amount: string;
      description: string | null;
      reference_no: string | null;
      status: string;
    }>(
      `select id::text,
              to_char(txn_date, 'YYYY-MM-DD') as tx_date,
              abs(amount)::numeric(16,2)::text as amount,
              description,
              reference_no,
              status
         from public.bank_transactions
        where txn_date <= $1::date
          and status <> 'ignored'
          and ($2::uuid is null or legal_entity_id = $2::uuid or ($3::boolean and legal_entity_id is null))
        order by
          (abs(abs(amount) - $4::numeric) <= 0.05) desc,
          (status in ('unmatched', 'suggested')) desc,
          (txn_date >= date_trunc('month', $1::date)::date) desc,
          txn_date desc
        limit 5`,
      [asOfDate, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    for (const r of btRes.rows) {
      pushUnique({
        entityTable: "bank_transactions",
        entityId: r.id,
        docRef: r.reference_no ?? r.id.slice(0, 8),
        docDate: r.tx_date,
        amountTry: money(r.amount),
        summary: `Banka hareketi [${r.status}]: ${r.description ?? "Ekstre satırı"}`,
      });
    }
  } else if (spec.groupCode === "300/400") {
    const liRes = await client.query<{
      id: string;
      due_date: string;
      amount: string;
      principal_component: string | null;
      interest_component: string | null;
      tax_component: string | null;
      loan_name: string;
    }>(
      `select li.id::text,
              to_char(li.due_date, 'YYYY-MM-DD') as due_date,
              li.amount::text,
              li.principal_component::text,
              li.interest_component::text,
              li.tax_component::text,
              l.name as loan_name
         from public.loan_installments li
         join public.loans l on l.id = li.loan_id
        where li.due_date <= $1::date
          and ($2::uuid is null or l.legal_entity_id = $2::uuid or ($3::boolean and l.legal_entity_id is null))
        order by li.due_date desc
        limit 5`,
      [asOfDate, legalEntityId, isDefaultEntity],
    );
    for (const r of liRes.rows) {
      pushUnique({
        entityTable: "loan_installments",
        entityId: r.id,
        docRef: r.loan_name,
        docDate: r.due_date,
        amountTry: money(r.amount),
        summary: `Kredi taksiti (${r.loan_name}) — Anapara: ${r.principal_component ?? "0"} / Faiz+Vergi: ${Number(r.interest_component ?? 0) + Number(r.tax_component ?? 0)}`,
      });
    }
  }

  // Fallback / supplementary management journal entries for any group when `out` is empty
  if (out.length === 0) {
    const jeRes = await client.query<{
      id: string;
      entry_no: string;
      entry_date: string;
      description: string;
      amount_try: string;
    }>(
      `select je.id::text,
              je.entry_no::text,
              to_char(je.entry_date, 'YYYY-MM-DD') as entry_date,
              je.description,
              coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0)::numeric(16,2)::text as amount_try
         from public.management_journal_entries je
         join public.management_journal_lines jl on jl.entry_id = je.id
         join public.management_accounts ma on ma.id = jl.account_id
        where je.status in ('posted', 'reversed')
          and je.entry_date <= $1::date
          and ma.tdhp_root_code = any($2::text[])
          and ($3::uuid is null or je.legal_entity_id = $3::uuid or ($4::boolean and je.legal_entity_id is null))
        group by je.id
        order by abs(coalesce(sum(greatest(coalesce(jl.debit_try, 0), coalesce(jl.credit_try, 0))), 0) - $5::numeric) asc,
                 je.entry_date desc
        limit 5`,
      [asOfDate, spec.rootCodes, legalEntityId, isDefaultEntity, absDelta.toFixed(2)],
    );
    for (const r of jeRes.rows) {
      pushUnique({
        entityTable: "management_journal_entries",
        entityId: r.id,
        docRef: `YEV-${r.entry_no}`,
        docDate: r.entry_date,
        amountTry: money(r.amount_try),
        summary: r.description,
      });
    }
  }

  // ── 5) Finalize Discrepancy Class & Prepend Primary Diagnostic Evidence ─────────────────────
  if (vuk280MatchesDelta || pureTryAlignedWhileFxDiffers) {
    for (const fxRow of fxJeRes.rows.slice(0, 3).reverse()) {
      pushUnique(
        {
          entityTable: "management_journal_entries",
          entityId: fxRow.id,
          docRef: `YEV-${fxRow.entry_no}`,
          docDate: fxRow.entry_date,
          amountTry: money(fxRow.abs_try),
          summary: `[Döviz Kur Farkı Kanıtı · ${fxRow.native_currency}] ${fxRow.line_memo ?? fxRow.description}`,
        },
        true,
      );
    }
    return {
      discrepancyClass: "fx_valuation_difference",
      rootCauseCode: spec.defaultRootCause,
      explanationPrefix: `Döviz kur değerleme farkı (${deltaTry.toFixed(2)} TRY): TCMB dönem sonu / VUK 280 kur değerlemesi ile SMMM yasal mizan kuru ayrışıyor.`,
      candidateEvidence: out.slice(0, 6),
    };
  }

  if (exactSignMirror || exactDebitCreditTransposition || matchingStornoRow) {
    if (matchingStornoRow) {
      pushUnique(
        {
          entityTable: "management_journal_entries",
          entityId: matchingStornoRow.id,
          docRef: `YEV-${matchingStornoRow.entry_no}`,
          docDate: matchingStornoRow.entry_date,
          amountTry: money(matchingStornoRow.line_amt),
          summary: `[Ters Kayıt / Storno Kanıtı] ${matchingStornoRow.description}`,
        },
        true,
      );
    } else if (transposedJeRow) {
      pushUnique(
        {
          entityTable: "management_journal_entries",
          entityId: transposedJeRow.id,
          docRef: `YEV-${transposedJeRow.entry_no}`,
          docDate: transposedJeRow.entry_date,
          amountTry: money(transposedJeRow.line_amt),
          summary: `[Ters Kayıt / Borç-Alacak Yön Tersliği · 2×=${absDelta.toFixed(2)} TRY] ${transposedJeRow.description}`,
        },
        true,
      );
    }
    return {
      discrepancyClass: "reversed_or_sign_flipped",
      rootCauseCode: spec.defaultRootCause,
      explanationPrefix: matchingStornoRow
        ? `Ters kayıt / storno farkı (${deltaTry.toFixed(2)} TRY): İptal/storno fişi yalnız tek tarafta işlenmiş.`
        : `Ters kayıt / borç-alacak yön tersliği (${deltaTry.toFixed(2)} TRY = 2 × ${halfAbsDelta.toFixed(2)} TRY): Kayıt karşı yönde muhasebeleştirilmiş.`,
      candidateEvidence: out.slice(0, 6),
    };
  }

  if (postCutoffMatch || postCutoffDomainEv || bankValDateCutoffEv || spec.groupCode === "120") {
    if (bankValDateCutoffEv) {
      pushUnique(bankValDateCutoffEv, true);
    }
    if (postCutoffDomainEv) {
      pushUnique(postCutoffDomainEv, true);
    }
    if (postCutoffMatch) {
      pushUnique(
        {
          entityTable: "management_journal_entries",
          entityId: postCutoffMatch.id,
          docRef: `YEV-${postCutoffMatch.entry_no}`,
          docDate: postCutoffMatch.entry_date,
          amountTry: money(postCutoffMatch.line_amt),
          summary: `[Cutoff / Dönem Kesim Kanıtı] Aynı tutar farklı tarih (${postCutoffMatch.entry_date} > ${asOfDate}): ${postCutoffMatch.description}`,
        },
        true,
      );
    }
    return {
      discrepancyClass: "cutoff_timing_shift",
      rootCauseCode:
        spec.groupCode === "120"
          ? "CUTOFF_UNBILLED_OR_UNALLOCATED_CASH"
          : postCutoffMatch || postCutoffDomainEv || bankValDateCutoffEv
            ? spec.defaultRootCause
            : spec.defaultRootCause,
      explanationPrefix:
        postCutoffMatch || postCutoffDomainEv || bankValDateCutoffEv
          ? `Dönem kesim (cutoff) kayması — aynı tutar farklı tarih (${deltaTry.toFixed(2)} TRY, kesim: ${asOfDate}).`
          : null,
      candidateEvidence: out.slice(0, 6),
    };
  }

  return {
    discrepancyClass: "missing_transaction",
    rootCauseCode: spec.defaultRootCause,
    explanationPrefix: `Eksik hareket / belge farkı (${deltaTry.toFixed(2)} TRY):`,
    candidateEvidence: out.slice(0, 6),
  };
}

/**
 * Runs a deterministic 12-root-cause reconciliation between the MAS Management Ledger (`0105`)
 * as of `statutory_trial_balances.as_of_date` and the imported Statutory CPA Mizan (`0106`).
 *
 * Invariants:
 *   1. Never modifies any management journal entry or statutory mizan line ("Flag, Never Mutate").
 *   2. Enforces `CSG-04` legal entity scoping on both `statutory_trial_balances` access and
 *      management ledger / subledger queries.
 *   3. Classifies deltas `<= 0.05 TRY` as `rounding_tolerance` without zeroing `deltaTry`.
 */
export async function reconcileTrialBalance(
  poolOrClient: Pool | PoolClient,
  statutoryTrialBalanceId: string,
  actorId: string,
  options?: { legalEntityId?: string | null },
): Promise<ReconciliationRunSummary> {
  if (!UUID_RE.test(statutoryTrialBalanceId.trim())) {
    throw new DomainError("VALIDATION", `Geçersiz yasal mizan kimliği: ${statutoryTrialBalanceId}`);
  }

  const isPool = isPgPool(poolOrClient);
  const client = isPool ? await poolOrClient.connect() : poolOrClient;

  try {
    if (isPool) await client.query("begin");

    const explicitEntityId = options?.legalEntityId?.trim() || null;
    if (explicitEntityId && !UUID_RE.test(explicitEntityId)) {
      throw new DomainError("VALIDATION", "Geçersiz tüzel kişilik kimliği (legalEntityId).");
    }

    const tbRes = await client.query<{
      id: string;
      legal_entity_id: string | null;
      is_default_entity: boolean;
      entity_allowed: boolean;
      as_of_date: string;
      period_label: string;
      source_software: string | null;
      original_filename: string;
      file_sha256: string;
      version_no: number | null;
      prev_tb_id: string | null;
      total_debit_try: string;
      total_credit_try: string;
      is_self_balanced: boolean;
    }>(
      `select tb.id::text as id,
              (${TB_ENTITY_SQL})::text as legal_entity_id,
              exists (
                select 1
                  from public.legal_entities le
                 where le.id = (${TB_ENTITY_SQL})
                   and le.is_default = true
              ) as is_default_entity,
              case
                when $2::uuid is not null then ((${TB_ENTITY_SQL}) = $2::uuid)
                else coalesce(public.matches_active_legal_entity((${TB_ENTITY_SQL})), false)
              end as entity_allowed,
              to_char(tb.as_of_date, 'YYYY-MM-DD') as as_of_date,
              tb.period_label,
              tb.source_software,
              tb.original_filename,
              tb.file_sha256,
              (
                select (al.after_data->>'versionNo')::int
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as version_no,
              (
                select nullif(al.after_data->>'previousTrialBalanceId', '')
                  from public.audit_logs al
                 where al.entity_table = 'statutory_trial_balances'
                   and al.entity_id = tb.id
                   and al.action = 'statutory_mizan_imported'
                 order by al.created_at asc, al.id asc
                 limit 1
              ) as prev_tb_id,
              tb.total_debit_try::text,
              tb.total_credit_try::text,
              tb.is_self_balanced
         from public.statutory_trial_balances tb
        where tb.id = $1::uuid`,
      [statutoryTrialBalanceId.trim(), explicitEntityId],
    );
    const tb = tbRes.rows[0];
    if (!tb || !tb.entity_allowed) {
      throw new DomainError(
        "NOT_FOUND",
        `Yasal mizan kaydı bulunamadı veya aktif tüzel kişilik kapsamı dışında: ${statutoryTrialBalanceId}`,
      );
    }

    const tbEntityId = tb.legal_entity_id;
    const isDefaultEntity = Boolean(tb.is_default_entity);
    const managementFingerprint = await computeManagementLedgerFingerprint(
      client,
      tb.as_of_date,
      tbEntityId,
      isDefaultEntity,
    );

    // 1. Load MAS Management Ledger balances up to tb.as_of_date scoped strictly to tbEntityId (CSG-04)
    const mgmtRes = await client.query<{
      tdhp_root_code: string;
      ebitda_bucket: string;
      debit_try: string;
      credit_try: string;
    }>(
      `select ma.tdhp_root_code,
              ma.ebitda_bucket,
              coalesce(sum(jl.debit_try) filter (where je.id is not null), 0)::numeric(16,2)::text as debit_try,
              coalesce(sum(jl.credit_try) filter (where je.id is not null), 0)::numeric(16,2)::text as credit_try
         from public.management_accounts ma
         left join public.management_journal_lines jl on jl.account_id = ma.id
         left join public.management_journal_entries je
           on je.id = jl.entry_id
          and je.status in ('posted', 'reversed')
          and je.entry_date <= $1::date
          and ($2::uuid is null or je.legal_entity_id = $2::uuid or ($3::boolean and je.legal_entity_id is null))
        group by ma.tdhp_root_code, ma.ebitda_bucket`,
      [tb.as_of_date, tbEntityId, isDefaultEntity],
    );

    const mgmtByRoot = new Map<string, { debit: number; credit: number }>();
    let mgmtTotalDebit = decimal(0);
    let mgmtTotalCredit = decimal(0);
    let mgmtRevenue = decimal(0);
    let mgmtCogs = decimal(0);
    let mgmtOpexCash = decimal(0);
    let mgmtDaAddback = decimal(0);
    let mgmtFinancing = decimal(0);
    let mgmtOtherNet = decimal(0);

    for (const r of mgmtRes.rows) {
      const d = money(r.debit_try);
      const c = money(r.credit_try);
      mgmtTotalDebit = mgmtTotalDebit.plus(d);
      mgmtTotalCredit = mgmtTotalCredit.plus(c);

      const prev = mgmtByRoot.get(r.tdhp_root_code) ?? { debit: 0, credit: 0 };
      mgmtByRoot.set(r.tdhp_root_code, {
        debit: Number(decimal(prev.debit).plus(d).round(2).toFixed(2)),
        credit: Number(decimal(prev.credit).plus(c).round(2).toFixed(2)),
      });

      if (r.ebitda_bucket === "revenue") {
        mgmtRevenue = mgmtRevenue.plus(decimal(c).minus(d));
      } else if (r.ebitda_bucket === "cogs") {
        mgmtCogs = mgmtCogs.plus(decimal(d).minus(c));
      } else if (r.ebitda_bucket === "opex") {
        mgmtOpexCash = mgmtOpexCash.plus(decimal(d).minus(c));
      } else if (r.ebitda_bucket === "da_addback") {
        mgmtDaAddback = mgmtDaAddback.plus(decimal(d).minus(c));
      } else if (r.ebitda_bucket === "financing" || r.ebitda_bucket === "interest_financing") {
        mgmtFinancing = mgmtFinancing.plus(decimal(d).minus(c));
      } else if (r.ebitda_bucket === "non_operating") {
        mgmtOtherNet = mgmtOtherNet.plus(decimal(c).minus(d));
      }
    }

    const mgmtGrossProfit = mgmtRevenue.minus(mgmtCogs);
    const mgmtEbit = mgmtGrossProfit.minus(mgmtOpexCash).minus(mgmtDaAddback);
    const mgmtEbitda = mgmtEbit.plus(mgmtDaAddback);
    const mgmt690Ebt = mgmtEbit.plus(mgmtOtherNet).minus(mgmtFinancing);

    // 2. Load Statutory Mizan LEAF lines grouped by tdhp_root_code
    const statRes = await client.query<{
      tdhp_root_code: string;
      debit_try: string;
      credit_try: string;
    }>(
      `select tdhp_root_code,
              coalesce(sum(debit_total_try), 0)::numeric(16,2)::text as debit_try,
              coalesce(sum(credit_total_try), 0)::numeric(16,2)::text as credit_try
         from public.statutory_trial_balance_lines
        where trial_balance_id = $1::uuid
          and is_leaf = true
        group by tdhp_root_code`,
      [statutoryTrialBalanceId],
    );

    const statByRoot = new Map<string, { debit: number; credit: number }>();
    let statRevenue = decimal(0);
    let statCogsAndOpex = decimal(0);
    let statFinancing = decimal(0);
    let statOtherNet = decimal(0);
    let explicitStat690: number | null = null;

    for (const r of statRes.rows) {
      const d = money(r.debit_try);
      const c = money(r.credit_try);
      statByRoot.set(r.tdhp_root_code, { debit: d, credit: c });

      const rootNum = Number(r.tdhp_root_code);
      if (r.tdhp_root_code === "690") {
        explicitStat690 = Number(decimal(c).minus(d).round(2).toFixed(2));
      } else if (rootNum >= 600 && rootNum <= 619) {
        statRevenue = statRevenue.plus(decimal(c).minus(d));
      } else if (
        (rootNum >= 620 && rootNum <= 639) ||
        (rootNum >= 710 && rootNum <= 779)
      ) {
        statCogsAndOpex = statCogsAndOpex.plus(decimal(d).minus(c));
      } else if (rootNum === 660 || rootNum === 661 || rootNum === 780) {
        statFinancing = statFinancing.plus(decimal(d).minus(c));
      } else if (rootNum >= 640 && rootNum <= 689) {
        statOtherNet = statOtherNet.plus(decimal(c).minus(d));
      }
    }

    const derivedStat690 = statRevenue
      .minus(statCogsAndOpex)
      .plus(statOtherNet)
      .minus(statFinancing);
    const statutory690EbtTry =
      explicitStat690 !== null && Math.abs(explicitStat690) > 0.005
        ? explicitStat690
        : Number(derivedStat690.round(2).toFixed(2));

    const managementEbitdaTry = Number(mgmtEbitda.round(2).toFixed(2));
    const lessManagementDepreciationTry = Number(mgmtDaAddback.round(2).toFixed(2));
    const managementEbitTry = Number(mgmtEbit.round(2).toFixed(2));
    const lessManagementFinancingTry = Number(mgmtFinancing.round(2).toFixed(2));
    const plusManagementOtherNetTry = Number(mgmtOtherNet.round(2).toFixed(2));
    const management690EbtTry = Number(mgmt690Ebt.round(2).toFixed(2));

    const statutoryNetSalesTry = Number(statRevenue.round(2).toFixed(2));
    const statutoryCogsAndOpexTry = Number(statCogsAndOpex.round(2).toFixed(2));
    const statutoryFinancingTry = Number(statFinancing.round(2).toFixed(2));
    const statutoryOtherNetTry = Number(statOtherNet.round(2).toFixed(2));

    const revenueTimingGapTry = Number(
      statRevenue.minus(mgmtRevenue).round(2).toFixed(2),
    );
    const expenseTimingGapTry = Number(
      mgmtCogs
        .plus(mgmtOpexCash)
        .plus(mgmtDaAddback)
        .minus(statCogsAndOpex)
        .round(2)
        .toFixed(2),
    );
    const financingTimingGapTry = Number(
      mgmtFinancing.minus(statFinancing).round(2).toFixed(2),
    );
    const unexplainedBridgeResidualTry = Number(
      decimal(statutory690EbtTry)
        .minus(
          decimal(management690EbtTry)
            .plus(revenueTimingGapTry)
            .plus(expenseTimingGapTry)
            .plus(financingTimingGapTry),
        )
        .round(2)
        .toFixed(2),
    );

    const ebitdaTo690Bridge: EbitdaTo690BridgeBreakdown = {
      managementEbitdaTry,
      lessManagementDepreciationTry,
      managementEbitTry,
      lessManagementFinancingTry,
      plusManagementOtherNetTry,
      management690EbtTry,
      statutoryNetSalesTry,
      statutoryCogsAndOpexTry,
      statutoryFinancingTry,
      statutoryOtherNetTry,
      statutory690EbtTry,
      revenueTimingGapTry,
      expenseTimingGapTry,
      financingTimingGapTry,
      unexplainedBridgeResidualTry,
    };

    // 3. Evaluate each of the 11 Balance Sheet TDHP groups + 12th EBITDA <-> 690 Bridge row
    const computedItems: Array<Omit<ReconciliationItemRow, "id" | "runId">> = [];
    let matchedGroupCount = 0;
    let roundingToleranceGroupCount = 0;
    let discrepancyGroupCount = 0;

    for (const spec of TDHP_BRIDGE_GROUPS) {
      let mDebit = decimal(0);
      let mCredit = decimal(0);
      let sDebit = decimal(0);
      let sCredit = decimal(0);

      for (const rc of spec.rootCodes) {
        const m = mgmtByRoot.get(rc);
        if (m) {
          mDebit = mDebit.plus(m.debit);
          mCredit = mCredit.plus(m.credit);
        }
        const s = statByRoot.get(rc);
        if (s) {
          sDebit = sDebit.plus(s.debit);
          sCredit = sCredit.plus(s.credit);
        }
      }

      const mDebitNum = Number(mDebit.round(2).toFixed(2));
      const mCreditNum = Number(mCredit.round(2).toFixed(2));
      const sDebitNum = Number(sDebit.round(2).toFixed(2));
      const sCreditNum = Number(sCredit.round(2).toFixed(2));

      const mgmtNet =
        spec.normalSign === "debit_minus_credit"
          ? Number(mDebit.minus(mCredit).round(2).toFixed(2))
          : Number(mCredit.minus(mDebit).round(2).toFixed(2));
      const statNet =
        spec.normalSign === "debit_minus_credit"
          ? Number(sDebit.minus(sCredit).round(2).toFixed(2))
          : Number(sCredit.minus(sDebit).round(2).toFixed(2));

      const deltaTry = Number(decimal(mgmtNet).minus(statNet).round(2).toFixed(2));
      const absDelta = Math.abs(deltaTry);

      if (absDelta < 0.005) {
        matchedGroupCount += 1;
        computedItems.push({
          tdhpGroupCode: spec.groupCode,
          tdhpGroupName: spec.groupName,
          managementNetTry: mgmtNet,
          statutoryNetTry: statNet,
          deltaTry: 0,
          rootCauseCode: "MATCHED",
          discrepancyClass: "exact_match",
          withinRoundingTolerance: false,
          severity: "match",
          explanation: `${spec.groupName} yönetim defteri ile mali müşavir yasal mizanı arasında kuruşu kuruşuna mutabıktır (Fark: 0,00 TRY).`,
          responsibleOwner: spec.responsibleOwner,
          candidateEvidence: [],
          actionItemId: null,
          actionItemOwner: null,
          actionItemStatus: null,
          resolutionEvidence: null,
        });
      } else if (absDelta <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY) {
        // Explicit rounding tolerance (`0.01 .. 0.05 TRY`) — Flag, Never Mutate!
        matchedGroupCount += 1;
        roundingToleranceGroupCount += 1;
        computedItems.push({
          tdhpGroupCode: spec.groupCode,
          tdhpGroupName: spec.groupName,
          managementNetTry: mgmtNet,
          statutoryNetTry: statNet,
          deltaTry,
          rootCauseCode: "MATCHED",
          discrepancyClass: "rounding_tolerance",
          withinRoundingTolerance: true,
          severity: "info",
          explanation: `${spec.groupName} kaleminde ${deltaTry.toFixed(2)} TRY kuruş yuvarlama farkı tespit edildi — tolere edilen yuvarlama sınırı (±${TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY.toFixed(2)} TRY) içinde olduğundan maddi mutabakat istisnası sayılmaz; "Bayrakla, Asla Sessizce Ezme" kuralı gereği gerçek fark tutarı değiştirilmeden korunmuştur.`,
          responsibleOwner: spec.responsibleOwner,
          candidateEvidence: [],
          actionItemId: null,
          actionItemOwner: null,
          actionItemStatus: null,
          resolutionEvidence: null,
        });
      } else {
        discrepancyGroupCount += 1;
        const severity: ReconciliationSeverity =
          absDelta >= spec.criticalThresholdTry
            ? "critical"
            : absDelta >= spec.warningThresholdTry
              ? "warning"
              : "info";

        const diag = await diagnoseGroupDiscrepancyAndEvidence({
          client,
          spec,
          asOfDate: tb.as_of_date,
          legalEntityId: tbEntityId,
          isDefaultEntity,
          mDebit: mDebitNum,
          mCredit: mCreditNum,
          sDebit: sDebitNum,
          sCredit: sCreditNum,
          mgmtNet,
          statNet,
          deltaTry,
          statutoryTrialBalanceId: tb.id,
        });

        const baseGap = spec.describeGap(mgmtNet, statNet, deltaTry);
        const explanation = diag.explanationPrefix
          ? `${diag.explanationPrefix} ${baseGap}`
          : baseGap;

        computedItems.push({
          tdhpGroupCode: spec.groupCode,
          tdhpGroupName: spec.groupName,
          managementNetTry: mgmtNet,
          statutoryNetTry: statNet,
          deltaTry,
          rootCauseCode: diag.rootCauseCode,
          discrepancyClass: diag.discrepancyClass,
          withinRoundingTolerance: false,
          severity,
          explanation,
          responsibleOwner: spec.responsibleOwner,
          candidateEvidence: diag.candidateEvidence,
          actionItemId: null,
          actionItemOwner: null,
          actionItemStatus: null,
          resolutionEvidence: null,
        });
      }
    }

    // 12th item: MANAGEMENT_EBITDA_TO_STATUTORY_690_BRIDGE
    const ebitdaDeltaTry = Number(
      decimal(managementEbitdaTry).minus(statutory690EbtTry).round(2).toFixed(2),
    );
    const ebtGap = Number(
      decimal(management690EbtTry).minus(statutory690EbtTry).round(2).toFixed(2),
    );
    const ebtGapAbs = Math.abs(ebtGap);
    let bridgeDiscrepancyClass: ReconciliationDiscrepancyClass = "ebitda_690_bridge";
    let bridgeWithinRounding = false;
    let bridgeSeverity: ReconciliationSeverity = "warning";

    if (ebtGapAbs < 0.005) {
      matchedGroupCount += 1;
      bridgeDiscrepancyClass = "exact_match";
      bridgeSeverity = "info";
    } else if (ebtGapAbs <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY) {
      matchedGroupCount += 1;
      roundingToleranceGroupCount += 1;
      bridgeDiscrepancyClass = "rounding_tolerance";
      bridgeWithinRounding = true;
      bridgeSeverity = "info";
    } else {
      discrepancyGroupCount += 1;
      bridgeDiscrepancyClass = "ebitda_690_bridge";
      bridgeSeverity = ebtGapAbs >= 50000 ? "critical" : "warning";
    }

    computedItems.push({
      tdhpGroupCode: "EBITDA_690",
      tdhpGroupName: "600–780 Yönetim EBITDA ↔ Yasal 690 Dönem Kâr/Zararı Köprüsü",
      managementNetTry: managementEbitdaTry,
      statutoryNetTry: statutory690EbtTry,
      deltaTry: ebitdaDeltaTry,
      rootCauseCode: "MANAGEMENT_EBITDA_TO_STATUTORY_690_BRIDGE",
      discrepancyClass: bridgeDiscrepancyClass,
      withinRoundingTolerance: bridgeWithinRounding,
      severity: bridgeSeverity,
      explanation: `Yönetim EBITDA (${managementEbitdaTry.toFixed(2)} TRY) - Amortisman (${lessManagementDepreciationTry.toFixed(2)} TRY) - Finansman (${lessManagementFinancingTry.toFixed(2)} TRY) = Yönetim 690 (${management690EbtTry.toFixed(2)} TRY) vs Yasal 690 (${statutory690EbtTry.toFixed(2)} TRY); Gelir/Gider dönemsellik farkı: ${(statutory690EbtTry - management690EbtTry).toFixed(2)} TRY.`,
      responsibleOwner: "CFO / Finans Yöneticisi & SMMM",
      candidateEvidence: [],
      actionItemId: null,
      actionItemOwner: null,
      actionItemStatus: null,
      resolutionEvidence: null,
    });

    const mgmtTotalDebitTry = Number(mgmtTotalDebit.round(2).toFixed(2));
    const mgmtTotalCreditTry = Number(mgmtTotalCredit.round(2).toFixed(2));
    const statTotalDebitTry = money(tb.total_debit_try);
    const statTotalCreditTry = money(tb.total_credit_try);
    const versionNo = tb.version_no ?? 1;
    const previousTrialBalanceId = tb.prev_tb_id ?? null;

    const itemMetaByGroup: NonNullable<StoredBridgeRunMeta["itemMetaByGroup"]> = {};
    for (const it of computedItems) {
      itemMetaByGroup[it.tdhpGroupCode] = {
        discrepancyClass: it.discrepancyClass,
        withinRoundingTolerance: it.withinRoundingTolerance,
        responsibleOwner: it.responsibleOwner,
      };
    }

    const storedBridgePayload = {
      ...ebitdaTo690Bridge,
      _meta: {
        legalEntityId: tbEntityId,
        roundingToleranceTry: TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
        roundingToleranceGroupCount,
        versionNo,
        previousTrialBalanceId,
        fileSha256: tb.file_sha256,
        managementFingerprint,
        itemMetaByGroup,
      } satisfies StoredBridgeRunMeta,
    };

    const runRes = await client.query<{ id: string; created_at: string }>(
      `insert into public.trial_balance_reconciliation_runs
         (statutory_trial_balance_id, as_of_date,
          management_total_debit_try, management_total_credit_try,
          statutory_total_debit_try, statutory_total_credit_try,
          management_ebitda_try, statutory_690_ebt_try, ebitda_to_690_bridge_json,
          matched_group_count, discrepancy_group_count, created_by)
       values ($1, $2::date, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
       returning id::text, created_at::text`,
      [
        statutoryTrialBalanceId,
        tb.as_of_date,
        mgmtTotalDebitTry.toFixed(2),
        mgmtTotalCreditTry.toFixed(2),
        statTotalDebitTry.toFixed(2),
        statTotalCreditTry.toFixed(2),
        managementEbitdaTry.toFixed(2),
        statutory690EbtTry.toFixed(2),
        JSON.stringify(storedBridgePayload),
        matchedGroupCount,
        discrepancyGroupCount,
        actorId,
      ],
    );
    const runId = runRes.rows[0].id;
    const createdAt = runRes.rows[0].created_at;

    const savedItems: ReconciliationItemRow[] = [];
    for (const item of computedItems) {
      const itemRes = await client.query<{ id: string }>(
        `insert into public.trial_balance_reconciliation_items
           (run_id, tdhp_group_code, tdhp_group_name,
            management_net_try, statutory_net_try, delta_try,
            root_cause_code, severity, explanation, candidate_evidence_json)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
         returning id::text`,
        [
          runId,
          item.tdhpGroupCode,
          item.tdhpGroupName,
          item.managementNetTry.toFixed(2),
          item.statutoryNetTry.toFixed(2),
          item.deltaTry.toFixed(2),
          item.rootCauseCode,
          item.severity,
          item.explanation,
          JSON.stringify(item.candidateEvidence),
        ],
      );
      savedItems.push({
        id: itemRes.rows[0].id,
        runId,
        ...item,
      });
    }

    await audit(client, {
      actor: actorId,
      action: "trial_balance_reconciled",
      entityTable: "trial_balance_reconciliation_runs",
      entityId: runId,
      after: {
        statutoryTrialBalanceId,
        legalEntityId: tbEntityId,
        versionNo,
        previousTrialBalanceId,
        fileSha256: tb.file_sha256,
        asOfDate: tb.as_of_date,
        roundingToleranceTry: TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
        roundingToleranceGroupCount,
        matchedGroupCount,
        discrepancyGroupCount,
        managementEbitdaTry,
        statutory690EbtTry,
      },
    });

    if (isPool) await client.query("commit");

    return {
      runId,
      statutoryTrialBalanceId,
      legalEntityId: tbEntityId,
      fileSha256: tb.file_sha256,
      versionNo,
      previousTrialBalanceId,
      roundingToleranceTry: TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
      roundingToleranceGroupCount,
      asOfDate: tb.as_of_date,
      periodLabel: tb.period_label,
      sourceSoftware: tb.source_software,
      originalFilename: tb.original_filename,
      isSelfBalanced: tb.is_self_balanced,
      managementTotalDebitTry: mgmtTotalDebitTry,
      managementTotalCreditTry: mgmtTotalCreditTry,
      statutoryTotalDebitTry: statTotalDebitTry,
      statutoryTotalCreditTry: statTotalCreditTry,
      managementEbitdaTry,
      statutory690EbtTry,
      ebitdaTo690Bridge,
      matchedGroupCount,
      discrepancyGroupCount,
      items: savedItems,
      createdAt,
    };
  } catch (err) {
    if (isPool) await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    if (isPool) client.release();
  }
}

function extractCleanBridgeBreakdown(raw: unknown): {
  bridge: EbitdaTo690BridgeBreakdown;
  meta: StoredBridgeRunMeta;
} {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const meta = (obj._meta && typeof obj._meta === "object" ? obj._meta : {}) as StoredBridgeRunMeta;
  return {
    bridge: {
      managementEbitdaTry: money(obj.managementEbitdaTry as number | string ?? 0),
      lessManagementDepreciationTry: money(obj.lessManagementDepreciationTry as number | string ?? 0),
      managementEbitTry: money(obj.managementEbitTry as number | string ?? 0),
      lessManagementFinancingTry: money(obj.lessManagementFinancingTry as number | string ?? 0),
      plusManagementOtherNetTry: money(obj.plusManagementOtherNetTry as number | string ?? 0),
      management690EbtTry: money(obj.management690EbtTry as number | string ?? 0),
      statutoryNetSalesTry: money(obj.statutoryNetSalesTry as number | string ?? 0),
      statutoryCogsAndOpexTry: money(obj.statutoryCogsAndOpexTry as number | string ?? 0),
      statutoryFinancingTry: money(obj.statutoryFinancingTry as number | string ?? 0),
      statutoryOtherNetTry: money(obj.statutoryOtherNetTry as number | string ?? 0),
      statutory690EbtTry: money(obj.statutory690EbtTry as number | string ?? 0),
      revenueTimingGapTry: money(obj.revenueTimingGapTry as number | string ?? 0),
      expenseTimingGapTry: money(obj.expenseTimingGapTry as number | string ?? 0),
      financingTimingGapTry: money(obj.financingTimingGapTry as number | string ?? 0),
      unexplainedBridgeResidualTry: money(obj.unexplainedBridgeResidualTry as number | string ?? 0),
    },
    meta,
  };
}

function defaultOwnerForGroup(groupCode: string): string {
  const spec = TDHP_BRIDGE_GROUPS.find((g) => g.groupCode === groupCode);
  return spec?.responsibleOwner ?? "CFO / Finans Yöneticisi & SMMM";
}

function fallbackDiscrepancyClass(
  groupCode: string,
  rootCauseCode: ReconciliationRootCauseCode,
  deltaTry: number,
  explanation: string,
): ReconciliationDiscrepancyClass {
  const absDelta = Math.abs(deltaTry);
  if (rootCauseCode === "MATCHED") {
    return absDelta >= 0.005 ? "rounding_tolerance" : "exact_match";
  }
  if (groupCode === "EBITDA_690" || rootCauseCode === "MANAGEMENT_EBITDA_TO_STATUTORY_690_BRIDGE") {
    return absDelta <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY
      ? absDelta >= 0.005
        ? "rounding_tolerance"
        : "exact_match"
      : "ebitda_690_bridge";
  }
  if (/Ters kayıt|storno farkı/i.test(explanation)) return "reversed_or_sign_flipped";
  if (/Döviz kur değerleme farkı/i.test(explanation)) return "fx_valuation_difference";
  if (rootCauseCode === "CUTOFF_UNBILLED_OR_UNALLOCATED_CASH" || /cutoff/i.test(explanation)) {
    return "cutoff_timing_shift";
  }
  return "missing_transaction";
}

/**
 * Loads an existing reconciliation run by ID (or the latest run for the active legal entity if `runId` is omitted).
 * Enforces `CSG-04` legal entity scoping so runs belonging to another legal entity return `null`.
 */
export async function loadReconciliationRun(
  pool: Pool,
  runId?: string | null,
  options?: { legalEntityId?: string | null },
): Promise<ReconciliationRunSummary | null> {
  const cleanRunId = runId?.trim() || null;
  if (cleanRunId && !UUID_RE.test(cleanRunId)) {
    return null;
  }
  const explicitEntityId = options?.legalEntityId?.trim() || null;

  const runRes = await pool.query<{
    id: string;
    statutory_trial_balance_id: string;
    legal_entity_id: string | null;
    as_of_date: string;
    period_label: string;
    source_software: string | null;
    original_filename: string;
    file_sha256: string;
    version_no: number | null;
    prev_tb_id: string | null;
    is_self_balanced: boolean;
    management_total_debit_try: string;
    management_total_credit_try: string;
    statutory_total_debit_try: string;
    statutory_total_credit_try: string;
    management_ebitda_try: string;
    statutory_690_ebt_try: string;
    ebitda_to_690_bridge_json: unknown;
    matched_group_count: number;
    discrepancy_group_count: number;
    created_at: string;
  }>(
    cleanRunId
      ? `select r.id::text,
                r.statutory_trial_balance_id::text,
                (${TB_ENTITY_SQL})::text as legal_entity_id,
                to_char(r.as_of_date, 'YYYY-MM-DD') as as_of_date,
                tb.period_label,
                tb.source_software,
                tb.original_filename,
                tb.file_sha256,
                (
                  select (al.after_data->>'versionNo')::int
                    from public.audit_logs al
                   where al.entity_table = 'statutory_trial_balances'
                     and al.entity_id = tb.id
                     and al.action = 'statutory_mizan_imported'
                   order by al.created_at asc, al.id asc
                   limit 1
                ) as version_no,
                (
                  select nullif(al.after_data->>'previousTrialBalanceId', '')
                    from public.audit_logs al
                   where al.entity_table = 'statutory_trial_balances'
                     and al.entity_id = tb.id
                     and al.action = 'statutory_mizan_imported'
                   order by al.created_at asc, al.id asc
                   limit 1
                ) as prev_tb_id,
                tb.is_self_balanced,
                r.management_total_debit_try::text,
                r.management_total_credit_try::text,
                r.statutory_total_debit_try::text,
                r.statutory_total_credit_try::text,
                r.management_ebitda_try::text,
                r.statutory_690_ebt_try::text,
                r.ebitda_to_690_bridge_json,
                r.matched_group_count,
                r.discrepancy_group_count,
                r.created_at::text
           from public.trial_balance_reconciliation_runs r
           join public.statutory_trial_balances tb on tb.id = r.statutory_trial_balance_id
          where r.id = $1::uuid
            and (
              ($2::uuid is not null and (${TB_ENTITY_SQL}) = $2::uuid)
              or ($2::uuid is null and coalesce(public.matches_active_legal_entity((${TB_ENTITY_SQL})), false))
            )`
      : `select r.id::text,
                r.statutory_trial_balance_id::text,
                (${TB_ENTITY_SQL})::text as legal_entity_id,
                to_char(r.as_of_date, 'YYYY-MM-DD') as as_of_date,
                tb.period_label,
                tb.source_software,
                tb.original_filename,
                tb.file_sha256,
                (
                  select (al.after_data->>'versionNo')::int
                    from public.audit_logs al
                   where al.entity_table = 'statutory_trial_balances'
                     and al.entity_id = tb.id
                     and al.action = 'statutory_mizan_imported'
                   order by al.created_at asc, al.id asc
                   limit 1
                ) as version_no,
                (
                  select nullif(al.after_data->>'previousTrialBalanceId', '')
                    from public.audit_logs al
                   where al.entity_table = 'statutory_trial_balances'
                     and al.entity_id = tb.id
                     and al.action = 'statutory_mizan_imported'
                   order by al.created_at asc, al.id asc
                   limit 1
                ) as prev_tb_id,
                tb.is_self_balanced,
                r.management_total_debit_try::text,
                r.management_total_credit_try::text,
                r.statutory_total_debit_try::text,
                r.statutory_total_credit_try::text,
                r.management_ebitda_try::text,
                r.statutory_690_ebt_try::text,
                r.ebitda_to_690_bridge_json,
                r.matched_group_count,
                r.discrepancy_group_count,
                r.created_at::text
           from public.trial_balance_reconciliation_runs r
           join public.statutory_trial_balances tb on tb.id = r.statutory_trial_balance_id
          where (
            ($1::uuid is not null and (${TB_ENTITY_SQL}) = $1::uuid)
            or ($1::uuid is null and coalesce(public.matches_active_legal_entity((${TB_ENTITY_SQL})), false))
          )
          order by r.created_at desc, r.id desc
          limit 1`,
    cleanRunId ? [cleanRunId, explicitEntityId] : [explicitEntityId],
  );

  const r = runRes.rows[0];
  if (!r) return null;

  const { bridge, meta } = extractCleanBridgeBreakdown(r.ebitda_to_690_bridge_json);

  const itemsRes = await pool.query<{
    id: string;
    run_id: string;
    tdhp_group_code: string;
    tdhp_group_name: string;
    management_net_try: string;
    statutory_net_try: string;
    delta_try: string;
    root_cause_code: ReconciliationRootCauseCode;
    severity: ReconciliationSeverity;
    explanation: string;
    candidate_evidence_json: CandidateEvidenceRecord[];
    action_item_id: string | null;
    action_owner: string | null;
    action_status: "open" | "in_progress" | "blocked" | "done" | "cancelled" | null;
    action_note: string | null;
    action_archive_reason: string | null;
  }>(
    `select it.id::text as id,
            it.run_id::text as run_id,
            it.tdhp_group_code,
            it.tdhp_group_name,
            it.management_net_try::text,
            it.statutory_net_try::text,
            it.delta_try::text,
            it.root_cause_code,
            it.severity,
            it.explanation,
            it.candidate_evidence_json,
            it.action_item_id::text as action_item_id,
            ai.owner as action_owner,
            ai.status as action_status,
            ai.note as action_note,
            ai.archive_reason as action_archive_reason
       from public.trial_balance_reconciliation_items it
       left join public.action_items ai on ai.id = it.action_item_id
      where it.run_id = $1::uuid
      order by it.tdhp_group_code asc`,
    [r.id],
  );

  const items: ReconciliationItemRow[] = itemsRes.rows.map((it) => {
    const deltaVal = money(it.delta_try);
    const savedItemMeta = meta.itemMetaByGroup?.[it.tdhp_group_code];
    const discrepancyClass =
      savedItemMeta?.discrepancyClass ??
      fallbackDiscrepancyClass(it.tdhp_group_code, it.root_cause_code, deltaVal, it.explanation);
    const withinRoundingTolerance =
      savedItemMeta?.withinRoundingTolerance ?? discrepancyClass === "rounding_tolerance";
    const responsibleOwner =
      savedItemMeta?.responsibleOwner ?? defaultOwnerForGroup(it.tdhp_group_code);
    const resolutionEvidence =
      it.action_item_id !== null
        ? it.action_note ?? it.action_archive_reason ?? `Görev durumu: ${it.action_status ?? "open"}`
        : null;

    return {
      id: it.id,
      runId: it.run_id,
      tdhpGroupCode: it.tdhp_group_code,
      tdhpGroupName: it.tdhp_group_name,
      managementNetTry: money(it.management_net_try),
      statutoryNetTry: money(it.statutory_net_try),
      deltaTry: deltaVal,
      rootCauseCode: it.root_cause_code,
      discrepancyClass,
      withinRoundingTolerance,
      severity: it.severity,
      explanation: it.explanation,
      responsibleOwner,
      candidateEvidence: Array.isArray(it.candidate_evidence_json)
        ? it.candidate_evidence_json
        : [],
      actionItemId: it.action_item_id,
      actionItemOwner: it.action_owner,
      actionItemStatus: it.action_status,
      resolutionEvidence,
    };
  });

  const computedRoundingCount =
    meta.roundingToleranceGroupCount ??
    items.filter((i) => i.withinRoundingTolerance).length;

  return {
    runId: r.id,
    statutoryTrialBalanceId: r.statutory_trial_balance_id,
    legalEntityId: meta.legalEntityId ?? r.legal_entity_id ?? null,
    fileSha256: meta.fileSha256 ?? r.file_sha256,
    versionNo: meta.versionNo ?? r.version_no ?? 1,
    previousTrialBalanceId: meta.previousTrialBalanceId ?? r.prev_tb_id ?? null,
    roundingToleranceTry: meta.roundingToleranceTry ?? TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY,
    roundingToleranceGroupCount: computedRoundingCount,
    asOfDate: r.as_of_date,
    periodLabel: r.period_label,
    sourceSoftware: r.source_software,
    originalFilename: r.original_filename,
    isSelfBalanced: r.is_self_balanced,
    managementTotalDebitTry: money(r.management_total_debit_try),
    managementTotalCreditTry: money(r.management_total_credit_try),
    statutoryTotalDebitTry: money(r.statutory_total_debit_try),
    statutoryTotalCreditTry: money(r.statutory_total_credit_try),
    managementEbitdaTry: money(r.management_ebitda_try),
    statutory690EbtTry: money(r.statutory_690_ebt_try),
    ebitdaTo690Bridge: bridge,
    matchedGroupCount: r.matched_group_count,
    discrepancyGroupCount: r.discrepancy_group_count,
    items,
    createdAt: r.created_at,
  };
}

/**
 * Creates a follow-up `action_items` task from a trial balance reconciliation discrepancy row,
 * recording owner (`sorumlu`) and source link (`source_href`) under `CSG-04` entity isolation.
 */
export async function createActionFromReconciliationItem(
  pool: Pool,
  reconciliationItemId: string,
  actorId: string,
  options?: { owner?: string | null },
): Promise<{ actionItemId: string }> {
  if (!UUID_RE.test(reconciliationItemId.trim())) {
    throw new DomainError("VALIDATION", "Geçersiz mutabakat fark kalemi kimliği.");
  }

  const client = await pool.connect();
  try {
    await client.query("begin");

    const itemRes = await client.query<{
      id: string;
      run_id: string;
      tdhp_group_code: string;
      tdhp_group_name: string;
      delta_try: string;
      root_cause_code: string;
      severity: string;
      explanation: string;
      action_item_id: string | null;
      entity_allowed: boolean;
    }>(
      `select it.id::text as id,
              it.run_id::text as run_id,
              it.tdhp_group_code,
              it.tdhp_group_name,
              it.delta_try::text,
              it.root_cause_code,
              it.severity,
              it.explanation,
              it.action_item_id::text as action_item_id,
              coalesce(public.matches_active_legal_entity((${TB_ENTITY_SQL})), false) as entity_allowed
         from public.trial_balance_reconciliation_items it
         join public.trial_balance_reconciliation_runs r on r.id = it.run_id
         join public.statutory_trial_balances tb on tb.id = r.statutory_trial_balance_id
        where it.id = $1::uuid
        for update of it`,
      [reconciliationItemId.trim()],
    );
    const it = itemRes.rows[0];
    if (!it || !it.entity_allowed) {
      throw new DomainError("NOT_FOUND", "Mutabakat fark kalemi bulunamadı.");
    }
    if (it.action_item_id) {
      await client.query("commit");
      return { actionItemId: it.action_item_id };
    }

    const taskSeverity =
      it.severity === "critical" ? "critical" : it.severity === "warning" ? "high" : "medium";
    const title = `[Mizan Köprüsü ${it.tdhp_group_code}] ${it.root_cause_code} (${it.delta_try} TRY)`;
    const responsibleOwner = options?.owner?.trim() || defaultOwnerForGroup(it.tdhp_group_code);
    const sourceHref = `/data/trial-balance-bridge?runId=${encodeURIComponent(it.run_id)}`;

    const actRes = await client.query<{ id: string }>(
      `insert into public.action_items
         (title, note, owner, severity, status, source_type, source_href,
          related_entity_table, related_entity_id, created_by)
       values ($1, $2, $3, $4, 'open', 'control', $5,
               'trial_balance_reconciliation_items', $6::uuid, $7)
       on conflict (source_type, related_entity_table, related_entity_id)
         where related_entity_id is not null and status in ('open', 'in_progress', 'blocked')
         do nothing
       returning id::text`,
      [title, it.explanation, responsibleOwner, taskSeverity, sourceHref, reconciliationItemId, actorId],
    );
    let actionItemId = actRes.rows[0]?.id ?? null;
    if (!actionItemId) {
      const exRes = await client.query<{ id: string }>(
        `select id::text as id
           from public.action_items
          where source_type = 'control'
            and related_entity_table = 'trial_balance_reconciliation_items'
            and related_entity_id = $1::uuid
            and status in ('open', 'in_progress', 'blocked')
          limit 1`,
        [reconciliationItemId],
      );
      actionItemId = exRes.rows[0]?.id ?? null;
    }
    if (!actionItemId) {
      throw new DomainError("CONFLICT", "Mizan fark kaleminden aksiyon görevi oluşturulamadı.");
    }

    await client.query(
      `update public.trial_balance_reconciliation_items
          set action_item_id = $1::uuid
        where id = $2::uuid`,
      [actionItemId, reconciliationItemId],
    );

    if (actRes.rowCount === 1) {
      await audit(client, {
        actor: actorId,
        action: "trial_balance_reconciliation_task_created",
        entityTable: "trial_balance_reconciliation_items",
        entityId: reconciliationItemId,
        after: {
          actionItemId,
          owner: responsibleOwner,
          tdhpGroupCode: it.tdhp_group_code,
          rootCauseCode: it.root_cause_code,
        },
      });
    }

    await client.query("commit");
    return { actionItemId };
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Generates the 3-sheet ExcelJS workbook buffer for the CPA ("Mali Müşavir Mutabakat Paketi (.xlsx)"):
 *   - `1_Ozet_Fark_Tablosu`
 *   - `2_Eksik_Belge_Kanit_Listesi`
 *   - `3_EBITDA_690_Koprusu`
 */
export async function buildCpaReconciliationPackBuffer(
  summary: ReconciliationRunSummary,
): Promise<Buffer> {
  const ExcelJSImport = await import("exceljs");
  const ExcelJS = ExcelJSImport.default ?? ExcelJSImport;
  const wb = new ExcelJS.Workbook();
  wb.creator = "MAS Nakit Radar";
  wb.created = new Date();

  // Sheet 1: 1_Ozet_Fark_Tablosu
  const ws1 = wb.addWorksheet("1_Ozet_Fark_Tablosu");
  ws1.columns = [
    { header: "TDHP Grup Kodu", key: "code", width: 16 },
    { header: "TDHP Hesap Grubu", key: "name", width: 42 },
    { header: "MAS Yönetim Defteri Net (TRY)", key: "mgmt", width: 24 },
    { header: "SMMM Yasal Mizan Net (TRY)", key: "stat", width: 24 },
    { header: "Fark (MAS - Yasal TRY)", key: "delta", width: 22 },
    { header: "Kök Neden Kodu (12 Sınıf)", key: "rootCause", width: 36 },
    { header: "Önem Derecesi", key: "severity", width: 14 },
    { header: "Teşhis ve Mutabakat Açıklaması", key: "explanation", width: 70 },
    { header: "Fark Sınıfı", key: "discrepancyClass", width: 30 },
    { header: "Yuvarlama Toleransı (±0,05 TRY)", key: "rounding", width: 24 },
    { header: "Sorumlu", key: "owner", width: 28 },
    { header: "Çözüm Durumu / Kanıtı", key: "resolution", width: 36 },
  ];
  for (const item of summary.items) {
    ws1.addRow({
      code: item.tdhpGroupCode,
      name: item.tdhpGroupName,
      mgmt: item.managementNetTry,
      stat: item.statutoryNetTry,
      delta: item.deltaTry,
      rootCause: item.rootCauseCode,
      severity: item.severity,
      explanation: item.explanation,
      discrepancyClass: DISCREPANCY_CLASS_LABEL[item.discrepancyClass] ?? item.discrepancyClass,
      rounding: item.withinRoundingTolerance ? "Tolerans İçinde (Bayraklı)" : "—",
      owner: item.actionItemOwner ?? item.responsibleOwner,
      resolution: item.resolutionEvidence ?? (item.actionItemId ? "Açık görev" : "—"),
    });
  }

  // Sheet 2: 2_Eksik_Belge_Kanit_Listesi
  const ws2 = wb.addWorksheet("2_Eksik_Belge_Kanit_Listesi");
  ws2.columns = [
    { header: "TDHP Grubu", key: "groupCode", width: 16 },
    { header: "Kök Neden Kodu", key: "rootCause", width: 34 },
    { header: "MAS Kaynak Tablo", key: "entityTable", width: 24 },
    { header: "Belge / Bordro Referansı", key: "docRef", width: 24 },
    { header: "Belge Tarihi", key: "docDate", width: 16 },
    { header: "Tutar (TRY)", key: "amountTry", width: 18 },
    { header: "Açıklama", key: "summary", width: 55 },
    { header: "Fark Sınıfı", key: "discrepancyClass", width: 30 },
    { header: "Sorumlu", key: "owner", width: 28 },
  ];
  for (const item of summary.items) {
    for (const ev of item.candidateEvidence) {
      ws2.addRow({
        groupCode: item.tdhpGroupCode,
        rootCause: item.rootCauseCode,
        entityTable: ev.entityTable,
        docRef: ev.docRef,
        docDate: ev.docDate,
        amountTry: ev.amountTry,
        summary: ev.summary,
        discrepancyClass: DISCREPANCY_CLASS_LABEL[item.discrepancyClass] ?? item.discrepancyClass,
        owner: item.actionItemOwner ?? item.responsibleOwner,
      });
    }
  }

  // Sheet 3: 3_EBITDA_690_Koprusu
  const ws3 = wb.addWorksheet("3_EBITDA_690_Koprusu");
  ws3.columns = [
    { header: "Köprü Adımı", key: "step", width: 52 },
    { header: "Tutar (TRY)", key: "amount", width: 22 },
  ];
  const b = summary.ebitdaTo690Bridge;
  ws3.addRow({ step: "1. MAS Yönetim EBITDA (Faaliyet Kârı + Amortisman)", amount: b.managementEbitdaTry });
  ws3.addRow({ step: "2. (-) MAS Amortisman ve İtfa Payları (770.99 / 257)", amount: -b.lessManagementDepreciationTry });
  ws3.addRow({ step: "3. (=) MAS Faaliyet Kârı (EBIT)", amount: b.managementEbitTry });
  ws3.addRow({ step: "4. (-) MAS Finansman Giderleri (780 Faiz + BSMV + KKDF)", amount: -b.lessManagementFinancingTry });
  ws3.addRow({ step: "5. (+) MAS Diğer Olağan Gelir / Gider Net (642-656)", amount: b.plusManagementOtherNetTry });
  ws3.addRow({ step: "6. (=) MAS Yönetim Vergi Öncesi Kârı (690 EBT)", amount: b.management690EbtTry });
  ws3.addRow({ step: "7. (+/-) Satış Gelirleri Dönemsellik / Kesim Farkı (600-619)", amount: b.revenueTimingGapTry });
  ws3.addRow({ step: "8. (+/-) Maliyet ve Faaliyet Giderleri Belge / Tahakkuk Farkı", amount: b.expenseTimingGapTry });
  ws3.addRow({ step: "9. (+/-) Finansman Gideri Kayıt Farkı (780)", amount: b.financingTimingGapTry });
  ws3.addRow({ step: "10. (+/-) Diğer Gelir/Gider & Yuvarlama Farkı", amount: b.unexplainedBridgeResidualTry });
  ws3.addRow({ step: "11. (=) SMMM Yasal Mizan 690 Dönem Kâr / Zararı", amount: b.statutory690EbtTry });

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

export interface SubAccountVknBridgeRow {
  accountCode: string;
  accountName: string;
  tdhpRootCode: "120" | "320";
  statutoryNetTry: number;
  matchedPartyId: string | null;
  matchedPartyName: string | null;
  matchedVkn: string | null;
  matchMethod: "vkn" | "name" | "unmatched";
  masOpenNetTry: number | null;
  deltaTry: number | null;
  aligned: boolean;
  withinRoundingTolerance: boolean;
  missingFxRateCount: number;
}

/**
 * M-63 / F4.4: Sub-account (`120.xx` / `320.xx`) ↔ Counterparty VKN & Normalized Name Reconciliation.
 * Enforces `CSG-04` legal entity scoping, canonical F3.3 open AR/AP formula
 * (`coalesce(payable_amount, gross_amount) - greatest(allocated_amount, paid_amount)`),
 * TCMB FX valuation as of `asOfDate` (`G06` `BLANK != ZERO`: missing FX rate yields `null`, never `0`),
 * and `±0,05 TRY` rounding tolerance.
 */
export async function loadSubAccountCounterpartyBridge(
  pool: Pool,
  statutoryTrialBalanceId: string,
  asOfDate: string,
  options?: { legalEntityId?: string | null },
): Promise<SubAccountVknBridgeRow[]> {
  if (!UUID_RE.test(statutoryTrialBalanceId.trim())) {
    return [];
  }
  const explicitEntityId = options?.legalEntityId?.trim() || null;

  const tbRes = await pool.query<{
    legal_entity_id: string | null;
    is_default_entity: boolean;
    entity_allowed: boolean;
  }>(
    `select (${TB_ENTITY_SQL})::text as legal_entity_id,
            exists (
              select 1
                from public.legal_entities le
               where le.id = (${TB_ENTITY_SQL})
                 and le.is_default = true
            ) as is_default_entity,
            case
              when $2::uuid is not null then ((${TB_ENTITY_SQL}) = $2::uuid)
              else coalesce(public.matches_active_legal_entity((${TB_ENTITY_SQL})), false)
            end as entity_allowed
       from public.statutory_trial_balances tb
      where tb.id = $1::uuid`,
    [statutoryTrialBalanceId.trim(), explicitEntityId],
  );
  const tbMeta = tbRes.rows[0];
  if (!tbMeta || !tbMeta.entity_allowed) {
    return [];
  }

  const [linesRes, partiesRes] = await Promise.all([
    pool.query<{
      account_code: string;
      account_name: string;
      tdhp_root_code: "120" | "320";
      debit_total_try: string;
      credit_total_try: string;
    }>(
      `select account_code, account_name, tdhp_root_code::text as tdhp_root_code,
              debit_total_try::text, credit_total_try::text
         from public.statutory_trial_balance_lines
        where trial_balance_id = $1::uuid
          and is_leaf = true
          and tdhp_root_code in ('120', '320')
        order by account_code asc
        limit 250`,
      [statutoryTrialBalanceId.trim()],
    ),
    pool.query<{
      party_id: string;
      name: string;
      normalized_name: string;
      tax_number: string | null;
      open_ar_try: string;
      open_ap_try: string;
      missing_fx_ar_count: number;
      missing_fx_ap_count: number;
    }>(
      `select p.id::text as party_id,
              p.name,
              p.normalized_name,
              cp.tax_number,
              coalesce((
                select sum(
                         greatest(
                           coalesce(i.payable_amount, i.gross_amount)
                           - greatest(coalesce(i.allocated_amount, 0), coalesce(i.paid_amount, 0)),
                           0
                         )
                         * case
                             when i.currency = 'TRY' then 1::numeric
                             else coalesce((
                               select fr.rate
                                 from public.fx_rate_snapshots fr
                                where fr.base_currency = i.currency
                                  and fr.quote_currency = 'TRY'
                                  and fr.rate_date <= $1::date
                                order by fr.rate_date desc,
                                         case fr.source
                                           when 'tcmb' then 1
                                           when 'bank' then 2
                                           when 'manual' then 3
                                           else 4
                                         end asc,
                                         fr.created_at desc
                                limit 1
                             ), 0::numeric)
                           end
                       )
                  from public.invoices i
                 where i.party_id = p.id
                   and i.direction = 'sales'
                   and i.status in ('open', 'partial')
                   and i.archived_at is null
                   and i.bad_debt_at is null
                   and i.issue_date <= $1::date
                   and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
              ), 0)::numeric(16,2)::text as open_ar_try,
              (
                select count(*)::int
                  from public.invoices i
                 where i.party_id = p.id
                   and i.direction = 'sales'
                   and i.status in ('open', 'partial')
                   and i.archived_at is null
                   and i.bad_debt_at is null
                   and i.issue_date <= $1::date
                   and i.currency <> 'TRY'
                   and greatest(
                         coalesce(i.payable_amount, i.gross_amount)
                         - greatest(coalesce(i.allocated_amount, 0), coalesce(i.paid_amount, 0)),
                         0
                       ) > 0
                   and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
                   and not exists (
                     select 1
                       from public.fx_rate_snapshots fr
                      where fr.base_currency = i.currency
                        and fr.quote_currency = 'TRY'
                        and fr.rate_date <= $1::date
                   )
              ) as missing_fx_ar_count,
              coalesce((
                select sum(
                         greatest(
                           coalesce(i.payable_amount, i.gross_amount)
                           - greatest(coalesce(i.allocated_amount, 0), coalesce(i.paid_amount, 0)),
                           0
                         )
                         * case
                             when i.currency = 'TRY' then 1::numeric
                             else coalesce((
                               select fr.rate
                                 from public.fx_rate_snapshots fr
                                where fr.base_currency = i.currency
                                  and fr.quote_currency = 'TRY'
                                  and fr.rate_date <= $1::date
                                order by fr.rate_date desc,
                                         case fr.source
                                           when 'tcmb' then 1
                                           when 'bank' then 2
                                           when 'manual' then 3
                                           else 4
                                         end asc,
                                         fr.created_at desc
                                limit 1
                             ), 0::numeric)
                           end
                       )
                  from public.invoices i
                 where i.party_id = p.id
                   and i.direction = 'purchase'
                   and (i.spender_employee_name is null or btrim(i.spender_employee_name) = '')
                   and i.status in ('open', 'partial')
                   and i.archived_at is null
                   and i.bad_debt_at is null
                   and i.issue_date <= $1::date
                   and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
              ), 0)::numeric(16,2)::text as open_ap_try,
              (
                select count(*)::int
                  from public.invoices i
                 where i.party_id = p.id
                   and i.direction = 'purchase'
                   and (i.spender_employee_name is null or btrim(i.spender_employee_name) = '')
                   and i.status in ('open', 'partial')
                   and i.archived_at is null
                   and i.bad_debt_at is null
                   and i.issue_date <= $1::date
                   and i.currency <> 'TRY'
                   and greatest(
                         coalesce(i.payable_amount, i.gross_amount)
                         - greatest(coalesce(i.allocated_amount, 0), coalesce(i.paid_amount, 0)),
                         0
                       ) > 0
                   and ($2::uuid is null or i.legal_entity_id = $2::uuid or ($3::boolean and i.legal_entity_id is null))
                   and not exists (
                     select 1
                       from public.fx_rate_snapshots fr
                      where fr.base_currency = i.currency
                        and fr.quote_currency = 'TRY'
                        and fr.rate_date <= $1::date
                   )
              ) as missing_fx_ap_count
         from public.parties p
         left join public.counterparty_profiles cp on cp.party_id = p.id
        where p.is_active = true`,
      [asOfDate, tbMeta.legal_entity_id, tbMeta.is_default_entity],
    ),
  ]);

  const parties = partiesRes.rows.map((p) => ({
    partyId: p.party_id,
    name: p.name,
    norm: p.normalized_name,
    vkn: p.tax_number ? p.tax_number.replace(/\D+/g, "") : null,
    openArTry: money(p.open_ar_try),
    openApTry: money(p.open_ap_try),
    missingFxArCount: Number(p.missing_fx_ar_count ?? 0),
    missingFxApCount: Number(p.missing_fx_ap_count ?? 0),
  }));

  return linesRes.rows.map((line) => {
    const dr = money(line.debit_total_try);
    const cr = money(line.credit_total_try);
    const statutoryNetTry =
      line.tdhp_root_code === "120"
        ? Number(decimal(dr).minus(cr).round(2).toFixed(2))
        : Number(decimal(cr).minus(dr).round(2).toFixed(2));

    const combinedText = `${line.account_code} ${line.account_name}`;
    const vknCandidate = combinedText.match(/\b(\d{10,11})\b/)?.[1] ?? null;
    const normAccountName = line.account_name
      .toLocaleLowerCase("tr-TR")
      .replace(/\(.*?\)/g, " ")
      .replace(/\b(alıcılar|alicilar|satıcılar|saticilar|hesabı|hesabi|tic\.?|ltd\.?|şti\.?|a\.?ş\.?|ag|gmbh)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    let matched = vknCandidate
      ? parties.find((p) => p.vkn && p.vkn === vknCandidate) ?? null
      : null;
    let matchMethod: "vkn" | "name" | "unmatched" = matched ? "vkn" : "unmatched";

    if (!matched && normAccountName.length >= 3) {
      matched =
        parties.find(
          (p) =>
            p.norm === normAccountName ||
            p.norm.includes(normAccountName) ||
            normAccountName.includes(p.norm),
        ) ?? null;
      if (matched) matchMethod = "name";
    }

    const missingFxRateCount = matched
      ? line.tdhp_root_code === "120"
        ? matched.missingFxArCount
        : matched.missingFxApCount
      : 0;
    const masOpenNetTry =
      missingFxRateCount > 0
        ? null
        : matched
          ? line.tdhp_root_code === "120"
            ? matched.openArTry
            : matched.openApTry
          : 0;
    const deltaTry =
      masOpenNetTry === null
        ? null
        : Number(decimal(masOpenNetTry).minus(statutoryNetTry).round(2).toFixed(2));
    const absDelta = deltaTry === null ? null : Math.abs(deltaTry);
    const aligned =
      matched !== null &&
      absDelta !== null &&
      absDelta <= TRIAL_BALANCE_ROUNDING_TOLERANCE_TRY;
    const withinRoundingTolerance = aligned && absDelta !== null && absDelta >= 0.005;

    return {
      accountCode: line.account_code,
      accountName: line.account_name,
      tdhpRootCode: line.tdhp_root_code,
      statutoryNetTry,
      matchedPartyId: matched?.partyId ?? null,
      matchedPartyName: matched?.name ?? null,
      matchedVkn: matched?.vkn ?? vknCandidate,
      matchMethod,
      masOpenNetTry,
      deltaTry,
      aligned,
      withinRoundingTolerance,
      missingFxRateCount,
    };
  });
}
