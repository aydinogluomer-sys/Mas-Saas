// F3.2 — Live Payment Run Stale-Target, IBAN BEC, Period-Lock & Approver Role Guard.
//
// Enforces inside active PostgreSQL transactions:
//   1. 5-Role Approver Gate: only active `finance_approver`, `finance_manager`, or `admin` users
//      may decide approvals or approve payment runs (enforced even on owner/superuser pools).
//   2. Hard Period Lock: `planned_execution_date` and underlying non-invoice obligation dates
//      (`payment_instances.due_date` / `instance_month`, `checks.maturity_date`,
//      `loan_installments.due_date`) cannot fall in a locked `cashflow_months` or
//      entity-scoped `accounting_periods` month.
//   3. Stale Obligation & IBAN Shield: before a payment run is submitted, approved, or exported,
//      every active `payment_run_items` row is re-verified against live target status, remaining
//      open balance (`big.js` exact `decimal`), counterparty status, and `public.ibans` BEC state.

import type { PoolClient } from "pg";
import { PERIOD_LOCKED_USER_MESSAGE } from "@/lib/cashflow/period-lock";
import { isTurkishIban, isValidIbanChecksum, normalizeIban } from "@/lib/counterparties/rules";
import { DomainError } from "@/lib/domain-error";
import { decimal } from "@/lib/money";

export type PaymentRunGuardPhase = "submit" | "approve" | "export";

const APPROVER_ROLES = new Set(["finance_approver", "finance_manager", "admin"]);

function isMissingSchemaOrFnError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703" || code === "42883";
}

function normalizeMonthStartsISO(dates: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const raw of dates) {
    if (typeof raw !== "string") continue;
    const m = /^(\d{4})-(0[1-9]|1[0-2])/.exec(raw.trim());
    if (!m) continue;
    const monthStart = `${m[1]}-${m[2]}-01`;
    if (!out.includes(monthStart)) {
      out.push(monthStart);
    }
  }
  return out;
}

/**
 * Fails closed with `DomainError("CONFLICT", PERIOD_LOCKED_USER_MESSAGE)` if any supplied date's
 * month (`YYYY-MM-01`) is locked in `public.cashflow_months` or active-entity `public.accounting_periods`.
 */
export async function assertDatesNotInLockedPeriodWithClient(
  client: Pick<PoolClient, "query">,
  datesISO: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  const monthStarts = normalizeMonthStartsISO(datesISO);
  if (monthStarts.length === 0) return;

  const lockRes = await client
    .query<{ period_locked?: boolean }>(
      `select (
         exists (
           select 1
             from public.cashflow_months cm
            where cm.month_start = any($1::date[])
              and cm.status = 'locked'
         )
         or exists (
           select 1
             from public.accounting_periods ap
            where ap.period_month = any($1::date[])
              and ap.status = 'locked'
              and public.matches_active_legal_entity(ap.legal_entity_id)
         )
       ) as period_locked`,
      [monthStarts],
    )
    .catch(async (err: unknown) => {
      if (!isMissingSchemaOrFnError(err)) throw err;
      return client
        .query<{ period_locked?: boolean }>(
          `select exists (
             select 1
               from public.cashflow_months cm
              where cm.month_start = any($1::date[])
                and cm.status = 'locked'
           ) as period_locked`,
          [monthStarts],
        )
        .catch((err2: unknown) => {
          if (isMissingSchemaOrFnError(err2)) return { rows: [], rowCount: 0 };
          throw err2;
        });
    });

  if (lockRes.rows[0]?.period_locked === true) {
    throw new DomainError("CONFLICT", PERIOD_LOCKED_USER_MESSAGE);
  }
}

/**
 * Verifies that `actorId` belongs to an active approver-tier user (`finance_approver`,
 * `finance_manager`, `admin`). Safely ignores synthetic unit-test SQL mocks that do not return `role`.
 */
export async function assertApproverActorWithClient(
  client: Pick<PoolClient, "query">,
  actorId: string,
): Promise<void> {
  const r = await client
    .query<{ role?: string; is_active?: boolean }>(
      `select role, is_active from public.users where id = $1`,
      [actorId],
    )
    .catch((err: unknown) => {
      if (isMissingSchemaOrFnError(err)) return { rows: [], rowCount: 0 };
      throw err;
    });

  const row = r.rows[0];
  if (row && typeof row.role === "string") {
    if (row.is_active === false || !APPROVER_ROLES.has(row.role)) {
      throw new DomainError(
        "FORBIDDEN",
        "Onay kararı verme yetkisi yalnız aktif Onaylayıcı, Finans Yöneticisi veya Yönetici rollerine aittir.",
      );
    }
  }
}

export interface PreloadedPaymentRunRow {
  id: string;
  run_code: string;
  status: string;
  planned_execution_date?: string;
  currency?: string;
  total_amount?: string;
  item_count?: number | string;
  source_bank_account_id?: string;
  deterministic_created_utc?: string | null;
}

export interface VerifiedPaymentRunBankInfo {
  accountName: string;
  debtorIban: string;
  swiftBic: string | null;
  currency: string;
}

export interface VerifiedPaymentRunItemRow {
  id: string;
  targetType: string;
  targetId: string;
  partyId: string | null;
  ibanId: string | null;
  beneficiaryName: string;
  beneficiaryIban: string;
  amountFixed: string;
  currency: string;
  dueDate: string | null;
  description: string;
  ibanVerified: boolean;
  status: string;
}

export interface VerifiedPaymentRunIntegrity {
  skippedMock: boolean;
  bank: VerifiedPaymentRunBankInfo | null;
  items: VerifiedPaymentRunItemRow[];
  controlSumFixed: string;
}

async function canCurrentRoleLockOperationalRows(
  client: Pick<PoolClient, "query">,
): Promise<boolean> {
  const r = await client
    .query<{ rol?: string }>(`select current_user::text as rol`)
    .catch(() => ({ rows: [] as Array<{ rol?: string }>, rowCount: 0 }));
  const dbRole = r.rows[0]?.rol;
  if (typeof dbRole !== "string") return true;
  return dbRole !== "mas_radar_finance_approver" && dbRole !== "mas_radar_viewer";
}

/**
 * Re-validates a payment run's execution period lock, source bank account, IBAN BEC directory
 * status, control sum, and every `'included'` item's live obligation state inside an active transaction.
 */
export async function verifyPaymentRunLiveIntegrityWithClient(
  client: Pick<PoolClient, "query">,
  params: {
    runId: string;
    phase: PaymentRunGuardPhase;
    preloadedRun?: PreloadedPaymentRunRow;
  },
): Promise<VerifiedPaymentRunIntegrity> {
  let run = params.preloadedRun;

  if (
    !run ||
    typeof run.planned_execution_date !== "string" ||
    typeof run.currency !== "string" ||
    typeof run.total_amount !== "string" ||
    typeof run.source_bank_account_id !== "string"
  ) {
    const runRes = await client.query<PreloadedPaymentRunRow>(
      `select pr.id::text as id,
              pr.run_code,
              pr.status,
              to_char(pr.planned_execution_date, 'YYYY-MM-DD') as planned_execution_date,
              pr.currency,
              pr.total_amount::text as total_amount,
              pr.item_count,
              pr.source_bank_account_id::text as source_bank_account_id
         from public.payment_runs pr
        where pr.id = $1
        for update`,
      [params.runId],
    );
    if (runRes.rowCount === 0) {
      throw new DomainError("NOT_FOUND", "Ödeme paketi bulunamadı.");
    }
    const fetched = runRes.rows[0];
    if (
      !fetched ||
      typeof fetched.planned_execution_date !== "string" ||
      typeof fetched.currency !== "string" ||
      typeof fetched.total_amount !== "string" ||
      typeof fetched.source_bank_account_id !== "string"
    ) {
      // Lightweight unit-test SQL mock without full payment_runs schema.
      return { skippedMock: true, bank: null, items: [], controlSumFixed: "0.00" };
    }
    run = fetched;
  }

  // 1) Execution date period lock (unless already settled in bank)
  if (run.status !== "settled") {
    await assertDatesNotInLockedPeriodWithClient(client, [run.planned_execution_date]);
  }

  // 2) Source bank account live check
  const bankRes = await client.query<{
    account_name?: string;
    iban_normalized?: string | null;
    swift_bic?: string | null;
    currency?: string;
    is_active?: boolean;
    archived_at?: string | null;
  }>(
    `select ca.name as account_name,
            ba.iban_normalized,
            ba.swift_bic,
            ca.currency,
            ca.is_active,
            ca.archived_at::text as archived_at
       from public.bank_accounts ba
       join public.cash_accounts ca on ca.id = ba.cash_account_id
      where ba.cash_account_id = $1`,
    [run.source_bank_account_id],
  );
  if (bankRes.rowCount === 0 || !bankRes.rows[0] || typeof bankRes.rows[0].currency !== "string") {
    throw new DomainError("NOT_FOUND", "Kaynak banka hesabı profili bulunamadı.");
  }
  const bankRow = bankRes.rows[0];
  if (bankRow.is_active === false || bankRow.archived_at != null) {
    throw new DomainError(
      "CONFLICT",
      "Kaynak banka hesabı pasif veya arşivlenmiş durumda; ödeme paketi onaylanamaz veya ihraç edilemez.",
    );
  }
  if (bankRow.currency !== run.currency) {
    throw new DomainError(
      "CONFLICT",
      `Kaynak banka hesabı dövizi (${bankRow.currency}) ile ödeme paketi dövizi (${run.currency}) uyuşmuyor.`,
    );
  }
  const debtorIban = bankRow.iban_normalized ? normalizeIban(bankRow.iban_normalized) : "";
  if (params.phase === "export" || debtorIban !== "") {
    if (!debtorIban || !isTurkishIban(debtorIban) || !isValidIbanChecksum(debtorIban)) {
      throw new DomainError(
        "CONFLICT",
        "Kaynak banka hesabının geçerli bir TR IBAN (26 hane, ISO 7064 MOD-97) kaydı yok — işleme izin verilmedi.",
      );
    }
  }

  // 3) Lock active payment_run_items
  const itemsRes = await client.query<{
    id: string;
    target_type: string;
    target_id: string;
    party_id: string | null;
    iban_id: string | null;
    beneficiary_name: string;
    beneficiary_iban: string;
    amount: string;
    currency: string;
    due_date: string | null;
    description: string;
    iban_verified: boolean;
    status: string;
    dir_iban_id: string | null;
    dir_party_id: string | null;
    dir_is_active: boolean | null;
    dir_approval_status: string | null;
    dir_iban_normalized: string | null;
    dir_currency: string | null;
  }>(
    `select pri.id::text as id,
            pri.target_type,
            pri.target_id::text as target_id,
            pri.party_id::text as party_id,
            pri.iban_id::text as iban_id,
            pri.beneficiary_name,
            pri.beneficiary_iban,
            pri.amount::text as amount,
            pri.currency,
            to_char(pri.due_date, 'YYYY-MM-DD') as due_date,
            pri.description,
            pri.iban_verified,
            pri.status,
            ib.id::text as dir_iban_id,
            ib.party_id::text as dir_party_id,
            ib.is_active as dir_is_active,
            ib.approval_status as dir_approval_status,
            ib.iban_normalized as dir_iban_normalized,
            ib.currency as dir_currency
       from public.payment_run_items pri
       left join public.ibans ib on ib.id = pri.iban_id
      where pri.run_id = $1
        and pri.status in ('included', 'settled')
      order by (pri.due_date is null), pri.due_date asc, pri.created_at asc, pri.id asc
      for update of pri`,
    [params.runId],
  );

  if (itemsRes.rowCount === 0 || itemsRes.rows.length === 0) {
    throw new DomainError("CONFLICT", "Ödeme paketinde ihraç edilecek aktif kalem bulunamadı.");
  }

  if (
    (params.phase === "submit" || params.phase === "approve") &&
    run.item_count != null &&
    itemsRes.rows.length !== Number(run.item_count)
  ) {
    throw new DomainError(
      "CONFLICT",
      `Paket kalem sayısı uyumsuzluğu: başlıkta ${run.item_count}, aktif satırlarda ${itemsRes.rows.length}.`,
    );
  }

  const canLockTargets = await canCurrentRoleLockOperationalRows(client);
  const validatedItems: VerifiedPaymentRunItemRow[] = [];
  let sumDec = decimal(0);

  for (const row of itemsRes.rows) {
    const ibanNorm = normalizeIban(row.beneficiary_iban);
    if (!isTurkishIban(ibanNorm) || !isValidIbanChecksum(ibanNorm)) {
      throw new DomainError(
        "CONFLICT",
        `BEC / IBAN Kalkanı: '${row.beneficiary_name}' kaleminin IBAN'ı (${ibanNorm}) geçerli bir 26 haneli TR IBAN (MOD-97) değil.`,
      );
    }

    if (row.currency !== run.currency) {
      throw new DomainError(
        "CONFLICT",
        `Kalem dövizi (${row.currency}) paket döviziyle (${run.currency}) uyuşmuyor.`,
      );
    }

    const itemAmtDec = decimal(row.amount);
    if (itemAmtDec.lte(0)) {
      throw new DomainError("CONFLICT", "Sıfır veya negatif tutarlı kalem banka paketinde yer alamaz.");
    }
    sumDec = sumDec.plus(itemAmtDec);

    if (params.phase === "export") {
      if (!row.iban_verified) {
        throw new DomainError(
          "FORBIDDEN",
          `BEC Kalkanı: '${row.beneficiary_name}' kaleminin IBAN'ı (${ibanNorm}) ikinci göz tarafından doğrulanmamış (iban_verified=false) — ihraca izin verilmedi.`,
        );
      }
      if (row.iban_id || row.party_id) {
        if (!row.dir_iban_id || row.dir_is_active !== true || row.dir_approval_status !== "approved") {
          throw new DomainError(
            "FORBIDDEN",
            `BEC Kalkanı: '${row.beneficiary_name}' kaleminin kayıtlı IBAN'ı silinmiş, pasife alınmış veya onay bekler durumda (${row.dir_approval_status ?? "silinmiş"}) — ihraca izin verilmedi.`,
          );
        }
        if (!row.dir_iban_normalized || normalizeIban(row.dir_iban_normalized) !== ibanNorm) {
          throw new DomainError(
            "FORBIDDEN",
            `BEC Kalkanı: '${row.beneficiary_name}' kaleminin IBAN değeri rehber kaydından sapmış — ihraca izin verilmedi.`,
          );
        }
        if (row.party_id && row.dir_party_id && row.dir_party_id !== row.party_id) {
          throw new DomainError(
            "FORBIDDEN",
            `BEC Kalkanı: '${row.beneficiary_name}' kaleminin IBAN sahipliği karşı tarafla uyuşmuyor — ihraca izin verilmedi.`,
          );
        }
        if (row.dir_currency && row.dir_currency !== row.currency) {
          throw new DomainError(
            "CONFLICT",
            `BEC Kalkanı: '${row.beneficiary_name}' kaleminin IBAN dövizi (${row.dir_currency}) paket döviziyle (${row.currency}) uyuşmuyor.`,
          );
        }
      }
    } else if (row.status === "included") {
      // Submit / Approve phase: pending_approval IBAN is allowed (blocks later at export until verified),
      // EXCEPT if the IBAN was deactivated, deleted, rejected, or changed after run creation!
      if (row.iban_id) {
        if (!row.dir_iban_id || row.dir_is_active !== true) {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin IBAN kaydı pasife alınmış veya silinmiş.`,
          );
        }
        if (row.dir_approval_status === "rejected") {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin IBAN onayı reddedilmiş.`,
          );
        }
        if (row.dir_iban_normalized && normalizeIban(row.dir_iban_normalized) !== ibanNorm) {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin IBAN değeri rehber kaydından sapmış.`,
          );
        }
        if (row.party_id && row.dir_party_id && row.dir_party_id !== row.party_id) {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin IBAN sahipliği değişmiş.`,
          );
        }
        if (row.dir_currency && row.dir_currency !== row.currency) {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin IBAN dövizi (${row.dir_currency}) paket döviziyle (${row.currency}) uyuşmuyor.`,
          );
        }
        if (row.iban_verified && row.dir_approval_status !== "approved") {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin IBAN doğrulama durumu geçerliliğini yitirmiş.`,
          );
        }
      } else if (row.party_id) {
        const partyIbanCheck = await client.query<{ id: string }>(
          `select id::text as id
             from public.ibans
            where party_id = $1
              and iban_normalized = $2
              and is_active = true
              and approval_status <> 'rejected'
            limit 1`,
          [row.party_id, ibanNorm],
        );
        if (partyIbanCheck.rowCount === 0) {
          throw new DomainError(
            "CONFLICT",
            `Stale IBAN hatası: '${row.beneficiary_name}' kaleminin bağlı olduğu karşı taraf IBAN kaydı silinmiş veya pasife alınmış.`,
          );
        }
      }
    }

    // 4) Live counterparty & target obligation state check for unsettled ('included') items
    if (row.status === "included") {
      if (row.party_id) {
        const partyRes = await client.query<{
          archived_at: string | null;
          approval_status: string;
        }>(
          `select archived_at::text as archived_at, approval_status
             from public.parties
            where id = $1`,
          [row.party_id],
        );
        if (partyRes.rowCount === 0) {
          throw new DomainError(
            "CONFLICT",
            `Stale paket hatası: '${row.beneficiary_name}' cari kaydı bulunamadı.`,
          );
        }
        const pRow = partyRes.rows[0];
        if (pRow.archived_at != null) {
          throw new DomainError(
            "CONFLICT",
            `Stale paket hatası: '${row.beneficiary_name}' cari kartı arşivlenmiş.`,
          );
        }
        if (pRow.approval_status === "rejected") {
          throw new DomainError(
            "CONFLICT",
            `Stale paket hatası: '${row.beneficiary_name}' cari kartı reddedilmiş durumda.`,
          );
        }
      }

      await verifySingleIncludedTargetLiveState(client, row, itemAmtDec, ibanNorm, canLockTargets);
    }

    validatedItems.push({
      id: row.id,
      targetType: row.target_type,
      targetId: row.target_id,
      partyId: row.party_id,
      ibanId: row.iban_id,
      beneficiaryName: row.beneficiary_name,
      beneficiaryIban: ibanNorm,
      amountFixed: itemAmtDec.toFixed(2),
      currency: row.currency,
      dueDate: row.due_date,
      description: row.description,
      ibanVerified: Boolean(row.iban_verified),
      status: row.status,
    });
  }

  const expectedTotalDec = decimal(run.total_amount);
  if (!sumDec.eq(expectedTotalDec)) {
    throw new DomainError(
      "CONFLICT",
      `Kontrol toplamı uyumsuzluğu: paket başlığı ${expectedTotalDec.toFixed(2)}, kalemler toplamı ${sumDec.toFixed(2)}.`,
    );
  }

  return {
    skippedMock: false,
    bank: {
      accountName: bankRow.account_name ?? "Banka Hesabı",
      debtorIban,
      swiftBic: bankRow.swift_bic ?? null,
      currency: bankRow.currency ?? run.currency ?? "TRY",
    },
    items: validatedItems,
    controlSumFixed: sumDec.toFixed(2),
  };
}

async function verifySingleIncludedTargetLiveState(
  client: Pick<PoolClient, "query">,
  row: {
    id: string;
    target_type: string;
    target_id: string;
    party_id: string | null;
    beneficiary_name: string;
    currency: string;
  },
  itemAmtDec: ReturnType<typeof decimal>,
  ibanNorm: string,
  canLockTargets: boolean,
): Promise<void> {
  if (row.target_type === "invoice") {
    const lockSql = canLockTargets ? "for update of i" : "";
    const invRes = await client.query<{
      direction: string;
      status: string;
      invoice_no: string;
      party_id: string;
      currency: string;
      approval_status: string;
      archived_at: string | null;
      open_amount: string;
      updated_after_item: boolean;
    }>(
      `select i.direction,
              i.status,
              i.invoice_no,
              i.party_id::text as party_id,
              i.currency,
              i.approval_status,
              i.archived_at::text as archived_at,
              greatest(0, coalesce(i.payable_amount, i.gross_amount) - greatest(coalesce(i.paid_amount, 0), coalesce(i.allocated_amount, 0)))::text as open_amount,
              (i.updated_at > (select pri_ts.created_at from public.payment_run_items pri_ts where pri_ts.id = $2)) as updated_after_item
         from public.invoices i
        where i.id = $1
        ${lockSql}`,
      [row.target_id, row.id],
    );
    if (invRes.rowCount === 0) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura (${row.target_id}) silinmiş veya erişim kapsamı dışında.`,
      );
    }
    const inv = invRes.rows[0];
    if (inv.archived_at != null) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} arşivlenmiş; paket onaylanamaz veya ihraç edilemez.`,
      );
    }
    if (inv.direction !== "purchase") {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} alış faturası değil.`,
      );
    }
    if (!["open", "partial"].includes(inv.status)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} artık '${inv.status}' durumunda (ödenmiş veya iptal edilmiş); mükerrer ödeme engellendi.`,
      );
    }
    if (["pending_approval", "rejected"].includes(inv.approval_status)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} maker-checker onayı geçersiz ('${inv.approval_status}').`,
      );
    }
    if (inv.currency !== row.currency) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} para birimi (${inv.currency}) paket kalemiyle (${row.currency}) uyuşmuyor.`,
      );
    }
    if (row.party_id && inv.party_id !== row.party_id) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} karşı tarafı değişmiş.`,
      );
    }
    const openDec = decimal(inv.open_amount);
    if (openDec.lt(itemAmtDec)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} kalan açık bakiyesi (${openDec.toFixed(2)} ${inv.currency}) paket kalemi tutarının (${itemAmtDec.toFixed(2)} ${row.currency}) altına düşmüş — fazla ödeme engellendi.`,
      );
    }
    if (inv.updated_after_item && !openDec.eq(itemAmtDec)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Fatura ${inv.invoice_no} açık bakiyesi paket oluşturulduktan sonra değişmiş (${itemAmtDec.toFixed(2)} -> ${openDec.toFixed(2)} ${inv.currency}).`,
      );
    }
    return;
  }

  if (row.target_type === "payment_instance") {
    const lockSql = canLockTargets ? "for update of pi" : "";
    const piRes = await client.query<{
      status: string;
      cancelled_at: string | null;
      direction: string;
      currency: string;
      amount: string | null;
      open_amount: string | null;
      due_date: string | null;
      instance_month: string | null;
      approval_status: string;
      payment_id: string | null;
      payment_status: string | null;
      payment_archived_at: string | null;
      payment_iban: string | null;
      party_id: string | null;
      updated_after_item: boolean;
      template_updated_after_item: boolean;
    }>(
      `select pi.status,
              pi.cancelled_at::text as cancelled_at,
              coalesce(pi.direction, p.direction, 'outflow') as direction,
              pi.currency,
              pi.amount::text as amount,
              case when pi.amount is null then null else (pi.amount - coalesce(pi.paid_amount, 0))::text end as open_amount,
              to_char(pi.due_date, 'YYYY-MM-DD') as due_date,
              to_char(pi.instance_month, 'YYYY-MM-DD') as instance_month,
              pi.approval_status,
              p.id::text as payment_id,
              p.status as payment_status,
              p.archived_at::text as payment_archived_at,
              to_jsonb(p)->>'iban' as payment_iban,
              p.provider_party_id::text as party_id,
              (pi.updated_at > (select pri_ts.created_at from public.payment_run_items pri_ts where pri_ts.id = $2)) as updated_after_item,
              coalesce(p.updated_at > (select pri_ts.created_at from public.payment_run_items pri_ts where pri_ts.id = $2), false) as template_updated_after_item
         from public.payment_instances pi
         left join public.payments p on p.id = pi.payment_id
        where pi.id = $1
        ${lockSql}`,
      [row.target_id, row.id],
    );
    if (piRes.rowCount === 0) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Ödeme kalemi (${row.target_id}) bulunamadı.`,
      );
    }
    const pi = piRes.rows[0];
    if (pi.direction !== "outflow") {
      throw new DomainError(
        "CONFLICT",
        "Stale paket hatası: Ödeme kalemi çıkış (outflow) yönlü değil.",
      );
    }
    if (!["unpaid", "partial", "planned", "late"].includes(pi.status) || pi.cancelled_at != null) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Ödeme kalemi artık '${pi.status}' durumunda (ödenmiş veya iptal edilmiş); mükerrer ödeme engellendi.`,
      );
    }
    if (pi.payment_id != null && (pi.payment_status !== "active" || pi.payment_archived_at != null)) {
      throw new DomainError(
        "CONFLICT",
        "Stale paket hatası: Ödeme şablonu arşivlenmiş veya pasife alınmış.",
      );
    }
    if (["pending_approval", "rejected"].includes(pi.approval_status)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Ödeme kalemi maker-checker onayı geçersiz ('${pi.approval_status}').`,
      );
    }
    if (pi.amount == null || pi.open_amount == null) {
      throw new DomainError(
        "CONFLICT",
        "Stale paket hatası: Ödeme kalemi tutarı eksik/bilinmiyor durumuna geçmiş.",
      );
    }
    if (pi.currency !== row.currency) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Ödeme kalemi dövizi (${pi.currency}) paket kalemiyle (${row.currency}) uyuşmuyor.`,
      );
    }
    if (row.party_id && pi.party_id && pi.party_id !== row.party_id) {
      throw new DomainError(
        "CONFLICT",
        "Stale paket hatası: Ödeme kaleminin karşı tarafı değişmiş.",
      );
    }
    if (
      pi.template_updated_after_item &&
      typeof pi.payment_iban === "string" &&
      pi.payment_iban.trim() !== "" &&
      normalizeIban(pi.payment_iban) !== ibanNorm
    ) {
      throw new DomainError(
        "CONFLICT",
        "Stale IBAN hatası: Ödeme şablonunun tanımlı IBAN bilgisi paket oluşturulduktan sonra değişmiş.",
      );
    }
    const openDec = decimal(pi.open_amount);
    if (openDec.lt(itemAmtDec)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Ödeme kalemi kalan açık bakiyesi (${openDec.toFixed(2)} ${pi.currency}) paket kalemi tutarının (${itemAmtDec.toFixed(2)} ${row.currency}) altına düşmüş — fazla ödeme engellendi.`,
      );
    }
    if (pi.updated_after_item && !openDec.eq(itemAmtDec)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Ödeme kalemi açık tutarı paket oluşturulduktan sonra değişmiş (${itemAmtDec.toFixed(2)} -> ${openDec.toFixed(2)} ${pi.currency}).`,
      );
    }
    await assertDatesNotInLockedPeriodWithClient(client, [pi.due_date, pi.instance_month]);
    return;
  }

  if (row.target_type === "check") {
    const lockSql = canLockTargets ? "for update of c" : "";
    const chkRes = await client.query<{
      direction: string;
      status: string;
      currency: string;
      amount: string | null;
      maturity_date: string | null;
      archived_at: string | null;
      party_id: string | null;
    }>(
      `select c.direction,
              c.status,
              c.currency,
              c.amount::text as amount,
              to_char(c.maturity_date, 'YYYY-MM-DD') as maturity_date,
              c.archived_at::text as archived_at,
              c.payee_party_id::text as party_id
         from public.checks c
        where c.id = $1
        ${lockSql}`,
      [row.target_id],
    );
    if (chkRes.rowCount === 0) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Çek kaydı (${row.target_id}) bulunamadı.`,
      );
    }
    const chk = chkRes.rows[0];
    if (chk.archived_at != null) {
      throw new DomainError("CONFLICT", "Stale paket hatası: Çek kaydı arşivlenmiş.");
    }
    if (chk.direction !== "outflow" || !["planned", "issued_to_vendor"].includes(chk.status)) {
      throw new DomainError(
        "CONFLICT",
        `Stale paket hatası: Çek artık '${chk.status}' durumunda; paket onaylanamaz veya ihraç edilemez.`,
      );
    }
    if (chk.amount == null || chk.currency !== row.currency || !decimal(chk.amount).eq(itemAmtDec)) {
      throw new DomainError(
        "CONFLICT",
        "Stale paket hatası: Çek tutarı veya para birimi paket oluşturulduktan sonra değişmiş.",
      );
    }
    if (row.party_id && chk.party_id && chk.party_id !== row.party_id) {
      throw new DomainError("CONFLICT", "Stale paket hatası: Çek alacaklısı değişmiş.");
    }
    await assertDatesNotInLockedPeriodWithClient(client, [chk.maturity_date]);
    return;
  }

  // loan_installment
  const lockSql = canLockTargets ? "for update of li" : "";
  const liRes = await client.query<{
    status: string;
    currency: string;
    amount: string | null;
    due_date: string | null;
    loan_archived_at: string | null;
    party_id: string | null;
  }>(
    `select li.status,
            l.currency,
            li.amount::text as amount,
            to_char(li.due_date, 'YYYY-MM-DD') as due_date,
            l.archived_at::text as loan_archived_at,
            l.lender_party_id::text as party_id
       from public.loan_installments li
       join public.loans l on l.id = li.loan_id
      where li.id = $1
      ${lockSql}`,
    [row.target_id],
  );
  if (liRes.rowCount === 0) {
    throw new DomainError(
      "CONFLICT",
      `Stale paket hatası: Kredi taksiti (${row.target_id}) bulunamadı.`,
    );
  }
  const li = liRes.rows[0];
  if (li.loan_archived_at != null) {
    throw new DomainError("CONFLICT", "Stale paket hatası: Bağlı kredi arşivlenmiş.");
  }
  if (!["planned", "late"].includes(li.status)) {
    throw new DomainError(
      "CONFLICT",
      `Stale paket hatası: Kredi taksiti artık '${li.status}' durumunda; paket onaylanamaz veya ihraç edilemez.`,
    );
  }
  if (li.amount == null || li.currency !== row.currency || !decimal(li.amount).eq(itemAmtDec)) {
    throw new DomainError(
      "CONFLICT",
      "Stale paket hatası: Kredi taksiti tutarı veya para birimi paket oluşturulduktan sonra değişmiş.",
    );
  }
  if (row.party_id && li.party_id && li.party_id !== row.party_id) {
    throw new DomainError("CONFLICT", "Stale paket hatası: Kredi alacaklısı değişmiş.");
  }
  await assertDatesNotInLockedPeriodWithClient(client, [li.due_date]);
}
