/**
 * F8.3b · Rota Gecikmesi ve SQL SLO İyileştirmesi (R-F83-01 P1 Kapatma)
 * İş Sonucu Değişmezliği (`0n` BigInt Kuruş Farkı), RLS İzolasyon Eşdeğerliği ve EXPLAIN Plan Kanıtı.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadOpenManualMatchTargets, loadReconciliationSummary } from "@/lib/bank/engine";
import { summariseDay } from "@/lib/briefing/rules";
import { classifyTms7BankTx } from "@/lib/cashflow/live-hybrid";
import { loadControlDashboard } from "@/lib/controls/engine";
import { documentsForEntity, documentsForEntityBatch } from "@/lib/documents/engine";
import {
  computeOverviewPrimary,
  computeOverviewSecondary,
  fetchOverviewSecondaryFast,
  fetchOverviewSecondaryRaw,
  loadOverviewPrimary,
  type OverviewRawPrimary,
} from "@/lib/home/overview-snapshot";
import { loadPayableRunCandidates } from "@/lib/payments/payment-runs";
import { loadPaymentDashboard, overdueOpen } from "@/lib/radar/queries";
import { loadFourWaySubledgerHealth } from "@/lib/reconciliation/four-way-health";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";

const ROOT = process.cwd();
const ZERO = BigInt(0);
const HUNDRED = BigInt(100);

function toKurus(value: unknown): bigint | null {
  if (value == null || value === "") return null;
  const s = typeof value === "number" ? value.toFixed(2) : String(value).trim();
  const m = /^(-)?(\d+)(?:\.(\d{1,2})\d*)?$/.exec(s);
  if (!m) throw new Error(`Kuruşa çevrilemeyen tutar: ${s}`);
  const whole = BigInt(m[2]!);
  const frac = BigInt((m[3] ?? "").padEnd(2, "0") || "0");
  const abs = whole * HUNDRED + frac;
  return m[1] ? -abs : abs;
}

function resolveDisposableVerifyDbUrl(): string | null {
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  if (/\/mas_radar_dev(\?|$)/i.test(rawDb) || /\/mas_radar_dev(\?|$)/i.test(rawMig)) return null;
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (!isDisposableDatabaseName(databaseNameFromUrl(candidate))) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) return null;
  }
  return candidate;
}

const DISPOSABLE_OWNER_URL = resolveDisposableVerifyDbUrl();
const describePg = DISPOSABLE_OWNER_URL ? describe : describe.skip;

interface ExplainPlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Filter?: string;
  "One-Time Filter"?: string;
  "Actual Loops"?: number;
  "Subplan Name"?: string;
  Plans?: ExplainPlanNode[];
}

function walkPlan(node: ExplainPlanNode, visit: (n: ExplainPlanNode) => void): void {
  visit(node);
  for (const child of node.Plans ?? []) walkPlan(child, visit);
}

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * A) SAF STATİK & MİMARİ KORUMA KAPILARI (HER KOŞUDA ÇALIŞIR)
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describe("F8.3b · Statik şema, güvenlik ve DEC-F04-12 eşik değişmezleri", () => {
  const mig0126 = readFileSync(
    path.join(ROOT, "supabase/migrations/0126_f83b_inlinable_rls_and_route_slo_perf.sql"),
    "utf8",
  );

  it("0126 migrasyonu üst-seviye BEGIN/COMMIT ve CONCURRENTLY içermez; tüm görünümlerde security_invoker = true korur", () => {
    const codeOnly = mig0126
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--.*$/gm, "");
    expect(codeOnly).not.toMatch(/^\s*begin\s*;/im);
    expect(codeOnly).not.toMatch(/^\s*commit\s*;/im);
    expect(codeOnly).not.toMatch(/\bconcurrently\b/i);
    expect(codeOnly).not.toMatch(/\bset\s+search_path\b/i);

    const viewCreates = [...codeOnly.matchAll(/create\s+or\s+replace\s+view\s+public\.([a-z0-9_]+)/gi)];
    expect(viewCreates.length).toBe(11);
    const invokerMatches = [...codeOnly.matchAll(/with\s*\(\s*security_invoker\s*=\s*true\s*\)/gi)];
    expect(invokerMatches.length).toBe(viewCreates.length);
  });

  it("uygulama sorgularında satır-başı to_jsonb() darboğazı ve 25× N+1 doküman döngüsü kaldırılmıştır", () => {
    const liveHybrid = readFileSync(path.join(ROOT, "src/lib/cashflow/live-hybrid.ts"), "utf8");
    expect(liveHybrid).not.toContain("to_jsonb(bt)->>'transaction_kind'");
    expect(liveHybrid).toContain("bank_tx_has_tms7_keyword");

    const radarQueries = readFileSync(path.join(ROOT, "src/lib/radar/queries.ts"), "utf8");
    expect(radarQueries).not.toContain("to_jsonb(i)->>'linked_invoice_id'");
    expect(radarQueries).not.toContain("to_jsonb(i)->>'paid_from_account_id'");

    const invoicesPage = readFileSync(
      path.join(ROOT, "src/app/(dashboard)/finance/invoices/page.tsx"),
      "utf8",
    );
    expect(invoicesPage).toContain("documentsForEntityBatch");

    const homePage = readFileSync(path.join(ROOT, "src/app/(dashboard)/page.tsx"), "utf8");
    expect(homePage).toContain("fetchOverviewSecondaryFast");
  });

  it("DEC-F04-12 rota SLO eşikleri (1500 ms TTFB, 2000 ms toplam, 250 ms SQL, 45 sorgu, 8000 ms felaket) gevşetilmemiştir", () => {
    const routeSlo = readFileSync(path.join(ROOT, "scripts/perf/route-slo.ts"), "utf8");
    expect(routeSlo).toContain("const CATASTROPHE_MS = Number(process.env.ROUTE_SLO_CATASTROPHE_MS ?? 8000);");
    expect(routeSlo).toContain("const TTFB_BUDGET_MS = Number(process.env.ROUTE_SLO_TTFB_BUDGET_MS ?? 1500);");
    expect(routeSlo).toContain("const TOTAL_BUDGET_MS = Number(process.env.ROUTE_SLO_TOTAL_BUDGET_MS ?? 2000);");
    expect(routeSlo).toContain("const WARM_SQL_QUERY_BUDGET_MS = Number(process.env.ROUTE_SLO_WARM_SQL_BUDGET_MS ?? 250);");
    expect(routeSlo).toContain("const MAX_QUERIES_PER_ROUTE = Number(process.env.ROUTE_SLO_MAX_QUERIES ?? 45);");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * B) HARCANABİLİR POSTGRESQL 16 — 0 KURUŞ SAPMA VE EXPLAIN PLAN KANITI
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */

describePg("F8.3b · Harcanabilir PG16 — 0 kuruş iş sonucu değişmezliği ve EXPLAIN plan doğrulaması", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DISPOSABLE_OWNER_URL!, max: 4 });
    const idRes = await pool.query<{ db: string; port: number }>(
      "select current_database() as db, inet_server_port()::int as port",
    );
    expect(isDisposableDatabaseName(idRes.rows[0]!.db)).toBe(true);
    expect(idRes.rows[0]!.db).not.toBe("mas_radar_dev");
    expect(idRes.rows[0]!.port).not.toBe(5432);
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  async function withRolledBackClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      return await fn(client);
    } finally {
      await client.query("rollback").catch(() => {});
      await client.query("reset role").catch(() => {});
      client.release();
    }
  }

  it("RLS yardımcılarında proconfig (SET search_path) kalmamıştır; 91/91 görünüm security_invoker=true ve 132/132 tablo RLS açıktır", async () => {
    const procRes = await pool.query<{ proname: string; proconfig: string[] | null; provolatile: string; proparallel: string }>(
      `select p.proname, p.proconfig, p.provolatile::text, p.proparallel::text
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname in (
            'current_app_user',
            'current_app_role',
            'current_legal_entity_id',
            'current_legal_entity_is_default',
            'matches_active_legal_entity',
            'bank_tx_has_tms7_keyword'
          )
        order by p.proname`,
    );
    expect(procRes.rowCount).toBe(6);
    for (const row of procRes.rows) {
      expect(row.proconfig, `${row.proname} proconfig NULL olmalı`).toBeNull();
      expect(row.proparallel, `${row.proname} PARALLEL SAFE olmalı`).toBe("s");
    }

    const posture = await pool.query<{
      total_tbl: number;
      rls_tbl: number;
      total_vw: number;
      invoker_vw: number;
    }>(
      `select
         (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as total_tbl,
         (select count(*) filter (where c.relrowsecurity)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as rls_tbl,
         (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v') as total_vw,
         (select count(*) filter (where 'security_invoker=true' = any(coalesce(c.reloptions, array[]::text[])))::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v') as invoker_vw`,
    );
    expect(posture.rows[0]!.total_tbl).toBe(132);
    expect(posture.rows[0]!.rls_tbl).toBe(132);
    expect(posture.rows[0]!.total_vw).toBe(91);
    expect(posture.rows[0]!.invoker_vw).toBe(91);
  });

  it("Konsolide (NULL), Merkez/HQ (+ legacy NULL satırlar), İkincil tüzel kişilik (CSG-04) ve bilinmeyen UUID bağlamlarında eski vs yeni sorgular 0n kuruş fark üretir", async () => {
    await withRolledBackClient(async (c) => {
      const hqRes = await c.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      const hqId = hqRes.rows[0]!.id;

      const subRes = await c.query<{ id: string }>(
        `insert into public.legal_entities (code, name, is_default, is_active)
         values ('F83B-SUB-VERIFY', 'F8.3b İkincil Tüzel Kişilik A.Ş.', false, true)
         returning id::text as id`,
      );
      const subId = subRes.rows[0]!.id;

      const userRes = await c.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('f83b_invariance_admin', 'DISABLED-NOT-A-SECRET', 'F8.3b Admin', 'admin', true, false)
         on conflict (username) do update set role = 'admin', is_active = true
         returning id::text as id`,
      );
      const actorId = userRes.rows[0]!.id;

      const partyRes = await c.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type)
         values ('F8.3b Test Tedarikçi A.Ş.', 'f83b test tedarikci as', 'vendor')
         returning id::text as id`,
      );
      const partyId = partyRes.rows[0]!.id;

      await c.query(
        `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status)
         values ($1::uuid, 'TR330006100519786457841326', 'TRY', true, true, 'approved')`,
        [partyId],
      );

      // HQ, Secondary, and Legacy (NULL) cash + bank accounts
      const caHq = (
        await c.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F83B HQ Bank', 'bank_account', 'TRY', 125000.50, true, $1::uuid)
           returning id::text as id`,
          [hqId],
        )
      ).rows[0]!.id;
      await c.query(
        `insert into public.bank_accounts (cash_account_id, bank_name, iban, available_balance)
         values ($1::uuid, 'F83B Bank', 'TR560006299999888877776666', 140000.00)`,
        [caHq],
      );

      const caSub = (
        await c.query<{ id: string }>(
          `insert into public.cash_accounts (name, account_type, currency, opening_balance, is_active, legal_entity_id)
           values ('F83B SUB Bank', 'bank_account', 'TRY', 50000.00, true, $1::uuid)
           returning id::text as id`,
          [subId],
        )
      ).rows[0]!.id;
      await c.query(
        `insert into public.bank_accounts (cash_account_id, bank_name, iban, available_balance)
         values ($1::uuid, 'F83B Sub Bank', 'TR120006211111222233334444', 58000.00)`,
        [caSub],
      );

      // Bank transactions covering standard, own_transfer, financing keyword, investing keyword, legacy NULL entity, and sub entity
      await c.query(
        `insert into public.bank_transactions
           (bank_account_id, txn_date, amount, currency, description, counterparty_name_raw, status, transaction_kind, dedupe_hash, legal_entity_id)
         values
           ($1::uuid, current_date - 5,  18450.25, 'TRY', 'Müşteri tahsilatı', 'ACME Ltd', 'unmatched', 'standard', 'f83b-bt-1', $3::uuid),
           ($1::uuid, current_date - 4,  -4320.10, 'TRY', 'Kredi anapara ödemesi', 'Banka A.Ş.', 'unmatched', 'standard', 'f83b-bt-2', null),
           ($1::uuid, current_date - 3, -12500.00, 'TRY', 'CNC makine teçhizat alımı', 'Makine San', 'unmatched', 'standard', 'f83b-bt-3', $3::uuid),
           ($1::uuid, current_date - 2,   5000.00, 'TRY', 'Virman girişi', 'Kendi Hesap', 'unmatched', 'own_transfer', 'f83b-bt-4', null),
           ($2::uuid, current_date - 2,   8750.75, 'TRY', 'Yan sanayi tahsilat', 'Sub Müşteri', 'unmatched', 'standard', 'f83b-bt-5', $4::uuid)`,
        [caHq, caSub, hqId, subId],
      );

      // Invoices covering sales, purchase, same_number duplicate, near_match duplicate,HQ, legacy NULL, and Secondary entity
      const invIds = (
        await c.query<{ id: string }>(
          `insert into public.invoices
             (invoice_no, direction, party_id, issue_date, due_date, currency, net_amount, tax_amount, gross_amount, payable_amount, paid_amount, allocated_amount, status, approval_status, legal_entity_id)
           values
             ('F83B-DUP-001', 'purchase', $1::uuid, current_date - 10, current_date + 5, 'TRY', 10000.00, 2000.40, 12000.40, 12000.40, 0, 0, 'open', 'approved', $2::uuid),
             ('F83B-DUP-001', 'purchase', $1::uuid, current_date - 8,  current_date + 7, 'TRY', 10000.00, 2000.40, 12000.40, 12000.40, 0, 0, 'open', 'approved', $2::uuid),
             ('F83B-NEAR-A',  'purchase', $1::uuid, current_date - 6,  current_date + 9, 'TRY', 15000.00, 3000.00, 18000.00, 18000.00, 0, 0, 'open', 'approved', null),
             ('F83B-NEAR-B',  'purchase', $1::uuid, current_date - 3,  current_date + 12,'TRY', 15000.00, 3000.00, 18000.00, 18000.00, 0, 0, 'open', 'approved', null),
             ('F83B-SUB-01',  'sales',    $1::uuid, current_date - 4,  current_date + 15,'TRY', 25000.00, 5000.55, 30000.55, 30000.55, 0, 0, 'open', 'approved', $3::uuid)
           returning id::text as id`,
          [partyId, hqId, subId],
        )
      ).rows.map((r) => r.id);

      // Document link on first invoice to verify documentsForEntityBatch === documentsForEntity
      const docId = (
        await c.query<{ id: string }>(
          `insert into public.documents (title, doc_type, status, created_by)
           values ('F8.3b Test Fatura PDF', 'invoice_scan', 'active', $1::uuid)
           returning id::text as id`,
          [actorId],
        )
      ).rows[0]!.id;
      await c.query(
        `insert into public.attachments (document_id, version_no, original_filename, mime_type, byte_size, file_sha256, storage_path, uploaded_by)
         values ($1::uuid, 1, 'f83b.pdf', 'application/pdf', 128, repeat('a', 64), 'cas/aa/f83b.pdf', $2::uuid)`,
        [docId, actorId],
      );
      await c.query(
        `insert into public.document_links (document_id, entity_table, entity_id, link_kind, created_by)
         values ($1::uuid, 'invoices', $2::uuid, 'supporting', $3::uuid)`,
        [docId, invIds[0], actorId],
      );

      const unknownEntityId = "00000000-0000-4000-8000-000000000099";

      for (const [ctxLabel, entityGuc] of [
        ["CONSOLIDATED", ""],
        ["HQ_DEFAULT", hqId],
        ["SECONDARY_CSG04", subId],
        ["UNKNOWN_FAIL_CLOSED", unknownEntityId],
      ] as const) {
        await c.query("reset role");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)",
          [actorId, entityGuc],
        );
        await c.query("set local role mas_radar_admin");

        // 1) CSG-04 Isolation check on seeded sub-entity vs HQ/legacy rows
        const subInvVisible = await c.query<{ n: number }>(
          `select count(*)::int as n from public.invoices where invoice_no = 'F83B-SUB-01'`,
        );
        const hqInvVisible = await c.query<{ n: number }>(
          `select count(*)::int as n from public.invoices where invoice_no in ('F83B-DUP-001', 'F83B-NEAR-A')`,
        );
        if (ctxLabel === "CONSOLIDATED") {
          expect(subInvVisible.rows[0]!.n).toBe(1);
          expect(hqInvVisible.rows[0]!.n).toBe(3);
        } else if (ctxLabel === "HQ_DEFAULT") {
          expect(subInvVisible.rows[0]!.n).toBe(0);
          expect(hqInvVisible.rows[0]!.n).toBe(3); // HQ + legacy NULL
        } else if (ctxLabel === "SECONDARY_CSG04") {
          expect(subInvVisible.rows[0]!.n).toBe(1);
          expect(hqInvVisible.rows[0]!.n).toBe(0); // Zero HQ or legacy NULL leak!
        } else {
          expect(subInvVisible.rows[0]!.n).toBe(0);
          expect(hqInvVisible.rows[0]!.n).toBe(0);
        }

        // 2) Old 11-subquery dso_dpo_components vs New 0126 single-pass dso_dpo_components -> 0n kuruş drift!
        const oldDso = (
          await c.query<{
            receivables_open: string;
            payables_open: string;
            sales_365: string;
            purchases_365: string;
            sales_90: string;
            purchases_90: string;
            foreign_currency_count: string;
          }>(
            `select
               (select coalesce(sum(greatest(0, coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0)))), 0)
                  from public.invoices where direction = 'sales' and status in ('open', 'partial') and archived_at is null and bad_debt_at is null and settled_by_check_id is null and currency = 'TRY')::text as receivables_open,
               (select coalesce(sum(greatest(0, coalesce(payable_amount, gross_amount) - greatest(coalesce(allocated_amount, 0), coalesce(paid_amount, 0)))), 0)
                  from public.invoices where direction = 'purchase' and status in ('open', 'partial') and archived_at is null and bad_debt_at is null and settled_by_check_id is null and currency = 'TRY')::text as payables_open,
               (select coalesce(sum(gross_amount), 0) from public.invoices where direction = 'sales' and status not in ('cancelled', 'draft') and archived_at is null and currency = 'TRY' and issue_date >= current_date - 365)::text as sales_365,
               (select coalesce(sum(gross_amount), 0) from public.invoices where direction = 'purchase' and status not in ('cancelled', 'draft') and archived_at is null and currency = 'TRY' and issue_date >= current_date - 365)::text as purchases_365,
               (select coalesce(sum(gross_amount), 0) from public.invoices where direction = 'sales' and status not in ('cancelled', 'draft') and archived_at is null and currency = 'TRY' and issue_date >= current_date - 90)::text as sales_90,
               (select coalesce(sum(gross_amount), 0) from public.invoices where direction = 'purchase' and status not in ('cancelled', 'draft') and archived_at is null and currency = 'TRY' and issue_date >= current_date - 90)::text as purchases_90,
               (select count(*) from public.invoices where status not in ('cancelled', 'draft') and archived_at is null and currency <> 'TRY')::text as foreign_currency_count`,
          )
        ).rows[0]!;
        const newDso = (
          await c.query<{
            receivables_open: string;
            payables_open: string;
            sales_365: string;
            purchases_365: string;
            sales_90: string;
            purchases_90: string;
            foreign_currency_count: string;
          }>(
            `select receivables_open::text, payables_open::text, sales_365::text, purchases_365::text,
                    sales_90::text, purchases_90::text, foreign_currency_count::text
               from public.dso_dpo_components`,
          )
        ).rows[0]!;
        for (const col of ["receivables_open", "payables_open", "sales_365", "purchases_365", "sales_90", "purchases_90"] as const) {
          expect(toKurus(newDso[col])! - toKurus(oldDso[col])!, `${ctxLabel}.${col}`).toBe(ZERO);
        }
        expect(newDso.foreign_currency_count).toBe(oldDso.foreign_currency_count);

        // 3) Old row-by-row TRY bank_transactions TMS-7 aggregation vs New 0126 2-branch pre-aggregation -> 0n kuruş drift!
        const rawBt = (
          await c.query<{
            ym: string;
            amount: string;
            transaction_kind: string | null;
            matched_entity_table: string | null;
            description: string | null;
            counterparty_name: string | null;
          }>(
            `select to_char((date_trunc('month', txn_date)::date), 'YYYY-MM-DD') as ym,
                    amount::text as amount,
                    transaction_kind,
                    matched_entity_table,
                    description,
                    counterparty_name_raw as counterparty_name
               from public.bank_transactions
              where status <> 'ignored' and coalesce(currency, 'TRY') = 'TRY'`,
          )
        ).rows;
        const aggBt = (
          await c.query<{
            ym: string;
            is_agg: boolean;
            pos_amount: string | null;
            neg_amount: string | null;
            net_amount: string;
            transaction_kind: string | null;
            matched_entity_table: string | null;
            description: string | null;
            counterparty_name: string | null;
          }>(
            `select to_char((date_trunc('month', bt.txn_date)::date), 'YYYY-MM-DD') as ym,
                    true as is_agg,
                    coalesce(sum(bt.amount) filter (where bt.amount >= 0), 0)::text as pos_amount,
                    coalesce(sum(abs(bt.amount)) filter (where bt.amount < 0), 0)::text as neg_amount,
                    coalesce(sum(bt.amount), 0)::text as net_amount,
                    bt.transaction_kind,
                    bt.matched_entity_table,
                    null::text as description,
                    null::text as counterparty_name
               from public.bank_transactions bt
              where bt.status <> 'ignored'
                and coalesce(bt.currency, 'TRY') = 'TRY'
                and not public.bank_tx_has_tms7_keyword(bt.description, bt.counterparty_name_raw)
              group by (date_trunc('month', bt.txn_date)::date), bt.transaction_kind, bt.matched_entity_table
             union all
             select to_char((date_trunc('month', bt.txn_date)::date), 'YYYY-MM-DD') as ym,
                    false as is_agg,
                    null::text as pos_amount,
                    null::text as neg_amount,
                    bt.amount::text as net_amount,
                    bt.transaction_kind,
                    bt.matched_entity_table,
                    bt.description,
                    bt.counterparty_name_raw as counterparty_name
               from public.bank_transactions bt
              where bt.status <> 'ignored'
                and coalesce(bt.currency, 'TRY') = 'TRY'
                and public.bank_tx_has_tms7_keyword(bt.description, bt.counterparty_name_raw)`,
          )
        ).rows;

        const sumLegacy = { transfer: ZERO, opIn: ZERO, opOut: ZERO, invIn: ZERO, invOut: ZERO, finIn: ZERO, finOut: ZERO };
        for (const r of rawBt) {
          const k = toKurus(r.amount)!;
          if ((r.transaction_kind ?? "standard") === "own_transfer") {
            sumLegacy.transfer += k;
            continue;
          }
          const cls = classifyTms7BankTx(r);
          if (k >= ZERO) {
            if (cls === "investing") sumLegacy.invIn += k;
            else if (cls === "financing") sumLegacy.finIn += k;
            else sumLegacy.opIn += k;
          } else {
            const ak = -k;
            if (cls === "investing") sumLegacy.invOut += ak;
            else if (cls === "financing") sumLegacy.finOut += ak;
            else sumLegacy.opOut += ak;
          }
        }

        const sumNew = { transfer: ZERO, opIn: ZERO, opOut: ZERO, invIn: ZERO, invOut: ZERO, finIn: ZERO, finOut: ZERO };
        for (const r of aggBt) {
          if ((r.transaction_kind ?? "standard") === "own_transfer") {
            sumNew.transfer += toKurus(r.net_amount)!;
            continue;
          }
          const cls = classifyTms7BankTx(r);
          if (r.is_agg) {
            const p = toKurus(r.pos_amount)!;
            const n = toKurus(r.neg_amount)!;
            if (cls === "investing") { sumNew.invIn += p; sumNew.invOut += n; }
            else if (cls === "financing") { sumNew.finIn += p; sumNew.finOut += n; }
            else { sumNew.opIn += p; sumNew.opOut += n; }
          } else {
            const k = toKurus(r.net_amount)!;
            if (k >= ZERO) {
              if (cls === "investing") sumNew.invIn += k;
              else if (cls === "financing") sumNew.finIn += k;
              else sumNew.opIn += k;
            } else {
              const ak = -k;
              if (cls === "investing") sumNew.invOut += ak;
              else if (cls === "financing") sumNew.finOut += ak;
              else sumNew.opOut += ak;
            }
          }
        }
        for (const bucket of Object.keys(sumLegacy) as Array<keyof typeof sumLegacy>) {
          expect(sumNew[bucket] - sumLegacy[bucket], `${ctxLabel}.tms7.${bucket}`).toBe(ZERO);
        }

        // 4) Old OR-join invoice_duplicate_suspects vs New 0126 decomposed view -> exact row & kuruş parity
        const oldDups = (
          await c.query<{ a: string; b: string; signal: string; gross: string }>(
            `select a.id::text as a, b.id::text as b,
                    case when a.invoice_no = b.invoice_no then 'same_number' else 'near_match' end as signal,
                    a.gross_amount::text as gross
               from public.invoices a
               join public.invoices b
                 on a.party_id = b.party_id and a.direction = b.direction and a.id < b.id
                and a.status <> 'cancelled' and b.status <> 'cancelled'
                and (a.invoice_no = b.invoice_no or (a.gross_amount = b.gross_amount and abs(a.issue_date - b.issue_date) <= 7))
              order by 1, 2`,
          )
        ).rows;
        const newDups = (
          await c.query<{ a: string; b: string; signal: string; gross: string }>(
            `select invoice_id::text as a, other_invoice_id::text as b, signal, gross_amount::text as gross
               from public.invoice_duplicate_suspects
              order by 1, 2`,
          )
        ).rows;
        expect(newDups).toEqual(oldDups);

        // 5) Old self-join control_dashboard vs New 0126 control_dashboard (+ onlyCritical subset)
        const allCtrls = await loadControlDashboard(c as unknown as Pool);
        const critCtrls = await loadControlDashboard(c as unknown as Pool, { onlyCritical: true });
        expect(allCtrls.length).toBe(13);
        expect(critCtrls).toEqual(allCtrls.filter((x) => x.severity === "critical"));
        const dupInvCtrl = allCtrls.find((x) => x.checkCode === "duplicate_invoice")!;
        const oldDupInvCnt = (
          await c.query<{ n: number }>(`select count(*)::int as n from public.control_duplicate_invoices`)
        ).rows[0]!.n;
        expect(dupInvCtrl.findingCount).toBe(oldDupInvCnt);

        // 6) Bank reconciliation summary & Payable run candidates & Four-Way health & Batch documents parity
        const reconNew = await loadReconciliationSummary(c as unknown as Pool);
        const reconView = (
          await c.query<{ bank_account_id: string; net_total: string; derived_balance: string | null }>(
            `select s.bank_account_id::text, s.net_total::text, p.derived_balance::text
               from public.bank_reconciliation_summary s
               left join public.bank_cash_position p on p.cash_account_id = s.bank_account_id
              order by s.account_name`,
          )
        ).rows;
        expect(reconNew.length).toBe(reconView.length);
        for (let idx = 0; idx < reconNew.length; idx += 1) {
          expect(toKurus(reconNew[idx]!.netTotal)! - toKurus(reconView[idx]!.net_total)!).toBe(ZERO);
          const dNew = toKurus(reconNew[idx]!.derivedBalance);
          const dView = toKurus(reconView[idx]!.derived_balance);
          expect(dNew === null ? dView === null : dNew - (dView ?? ZERO) === ZERO).toBe(true);
        }

        const candidates = await loadPayableRunCandidates(c as unknown as Pool, "TRY", 20);
        for (let idx = 1; idx < candidates.length; idx += 1) {
          const prevDue = candidates[idx - 1]!.dueDate ?? "9999-99-99";
          const currDue = candidates[idx]!.dueDate ?? "9999-99-99";
          expect(prevDue <= currDue).toBe(true);
        }

        const fourWay = await loadFourWaySubledgerHealth(c as unknown as Pool);
        expect(fourWay.failedCount).toBe(0);

        // 7) loadOpenManualMatchTargets Top-K index scan vs legacy full-join sort -> 0n kuruş drift!
        const newTargets = await loadOpenManualMatchTargets(c as unknown as Pool, 50);
        const oldTargetsRes = await c.query<{
          target_table: string;
          target_id: string;
          open_amount: string | null;
          due_date: string | null;
        }>(
          `select * from (
             (select 'invoices'::text as target_table,
                     inv.id::text as target_id,
                     greatest(0, coalesce(inv.payable_amount, inv.gross_amount) - greatest(coalesce(inv.paid_amount, 0), coalesce(inv.allocated_amount, 0)))::text as open_amount,
                     to_char(coalesce(inv.due_date, inv.issue_date), 'YYYY-MM-DD') as due_date
                from public.invoices inv
                join public.parties pa on pa.id = inv.party_id
               where inv.status in ('open','partial')
                 and not (inv.direction = 'purchase' and inv.approval_status in ('pending_approval','rejected'))
                 and coalesce(inv.payable_amount, inv.gross_amount) > greatest(coalesce(inv.paid_amount, 0), coalesce(inv.allocated_amount, 0))
               order by coalesce(inv.due_date, inv.issue_date) desc nulls last
               limit 50)
             union all
             (select 'payment_instances'::text as target_table,
                     pi.id::text as target_id,
                     case when pi.amount is null then null else (pi.amount - coalesce(pi.paid_amount, 0))::text end as open_amount,
                     to_char(pi.due_date, 'YYYY-MM-DD') as due_date
                from public.payment_instances pi
                left join public.payments p on p.id = pi.payment_id
                left join public.parties pa on pa.id = p.provider_party_id
               where pi.status in ('unpaid','partial','planned','late')
                 and not (coalesce(pi.direction, p.direction, 'outflow') = 'outflow' and pi.approval_status in ('pending_approval','rejected'))
                 and (pi.amount is null or pi.amount > coalesce(pi.paid_amount, 0))
               order by pi.due_date desc nulls last
               limit 50)
             union all
             (select 'checks'::text as target_table,
                     c.id::text as target_id,
                     c.amount::text as open_amount,
                     to_char(c.maturity_date, 'YYYY-MM-DD') as due_date
                from public.checks c
               where c.status in ('planned','bounced','in_portfolio','in_bank_collection','in_bank_collateral','issued_to_vendor')
                 and c.archived_at is null
               order by c.maturity_date desc nulls last
               limit 50)
             union all
             (select 'loan_installments'::text as target_table,
                     li.id::text as target_id,
                     case when li.amount is null then null else (li.amount - coalesce(li.paid_amount, 0))::text end as open_amount,
                     to_char(li.due_date, 'YYYY-MM-DD') as due_date
                from public.loan_installments li
                join public.loans l on l.id = li.loan_id
               where li.status in ('planned','late','unpaid','partial')
                 and l.archived_at is null
                 and (li.amount is null or li.amount > coalesce(li.paid_amount, 0))
               order by li.due_date desc nulls last
               limit 50)
           ) open_targets
           order by due_date desc nulls last, target_table asc
           limit 50`,
        );
        expect(newTargets.length).toBe(oldTargetsRes.rows.length);
        const newTargetSum = newTargets.reduce((acc, t) => acc + (toKurus(t.openAmount) ?? ZERO), ZERO);
        const oldTargetSum = oldTargetsRes.rows.reduce((acc, t) => acc + (toKurus(t.open_amount) ?? ZERO), ZERO);
        expect(newTargetSum - oldTargetSum, `${ctxLabel}.manualMatchTargetsSum`).toBe(ZERO);

        // 8) loadPaymentDashboard 2-query index-only aggregate vs legacy i.* CTE -> 0n kuruş drift!
        const dashToday = "2026-12-13";
        const dashEnd = "2027-12-13";
        const newDash = await loadPaymentDashboard(c as unknown as Pool, dashToday, dashEnd);
        const oldDashAgg = (
          await c.query<{ known_sum: string; flag_sum: string; total_cnt: number; tmpl_sum: number }>(
            `with active as (
               select i.id, i.payment_id, i.due_date, i.status, i.currency, i.amount,
                      case when i.amount is null then null else greatest(i.amount - coalesce(i.paid_amount, 0), 0) end as remaining,
                      case when p.flexibility_class in ('critical','flexible','optional') then p.flexibility_class
                           when p.priority in ('critical','high') or i.risk_level = 'critical' then 'critical'
                           when p.priority = 'low' then 'optional' else 'unclassified' end as decision_flexibility
                 from public.payment_instances i
                 left join public.payments p on p.id = i.payment_id
                where i.due_date <= $2::date
                  and (i.due_date >= $1::date or i.status in ('unpaid','partial','planned','late'))
                  and i.status in ('unpaid','partial','planned','late','unknown')
                  and i.status <> 'cancelled'
                  and i.cancelled_at is null
             )
             select
               coalesce(sum(remaining) filter (where remaining is not null and currency = 'TRY'), 0)::text as known_sum,
               coalesce(sum(amount) filter (where status in ('unpaid','partial','planned','late') and currency = 'TRY' and amount is not null and amount > 0), 0)::text as flag_sum,
               count(*)::int as total_cnt,
               coalesce((select sum(tc)::int from (select count(distinct coalesce(payment_id, id))::int as tc from active group by decision_flexibility) f), 0) as tmpl_sum
             from active`,
            [dashToday, dashEnd],
          )
        ).rows[0]!;
        const newBucketKnownKurus = newDash.buckets.reduce((s, b) => s + (toKurus(b.knownAmount) ?? ZERO), ZERO);
        const newBucketFlagKurus = newDash.buckets.reduce((s, b) => s + (toKurus(b.flagKnownSum) ?? ZERO), ZERO);
        const newBucketCnt = newDash.buckets.reduce((s, b) => s + b.count, 0);
        const newTmplSum = newDash.flexibility.reduce((s, f) => s + f.templateCount, 0);
        expect(newBucketKnownKurus - toKurus(oldDashAgg.known_sum)!, `${ctxLabel}.dashKnown`).toBe(ZERO);
        expect(newBucketFlagKurus - toKurus(oldDashAgg.flag_sum)!, `${ctxLabel}.dashFlag`).toBe(ZERO);
        expect(newBucketCnt).toBe(oldDashAgg.total_cnt);
        expect(newTmplSum).toBe(oldDashAgg.tmpl_sum);

        // 9) loadOverviewPrimary overdue_agg & maturities_compact vs full row-by-row decode -> 0n kuruş drift!
        const ovNew = await loadOverviewPrimary(c as unknown as Pool, dashToday);
        const rawOverdueRows = (
          await c.query<OverviewRawPrimary["activeInstances"][number]>(
            `select i.id::text as id,
                    to_char(i.due_date, 'YYYY-MM-DD') as due_date,
                    i.amount::text as amount,
                    i.paid_amount::text as paid_amount,
                    i.status,
                    i.currency
               from public.payment_instances i
              where i.cancelled_at is null
                and i.status <> 'cancelled'
                and coalesce(i.direction, 'outflow') = 'outflow'
                and i.due_date < $1::date
                and i.status in ('unpaid', 'partial', 'planned', 'late')`,
            [dashToday],
          )
        ).rows;
        const ovLegacyOverdue = computeOverviewPrimary(
          {
            monthTotalCount: 0,
            monthMissingCount: 0,
            cashMonths: [],
            activeInstances: rawOverdueRows,
            maturities: [],
            dq: {
              openReviewCount: 0,
              highOpenCount: 0,
              reconciliationSignalCount: 0,
              missingAmountCount: 0,
              externalPendingCount: 0,
              capacityTotalCount: 0,
              staleProductionRateCount: 0,
              firstCapacityStale: false,
            },
          },
          dashToday,
        );
        expect(toKurus(ovNew.overdueOutflow.total)! - toKurus(ovLegacyOverdue.overdueOutflow.total)!, `${ctxLabel}.ovOverdueKurus`).toBe(ZERO);
        expect(ovNew.overdueOutflow.count).toBe(ovLegacyOverdue.overdueOutflow.count);
        expect(ovNew.overdueOutflow.missing).toBe(ovLegacyOverdue.overdueOutflow.missing);
        expect(ovNew.overdueOutflow.foreign).toBe(ovLegacyOverdue.overdueOutflow.foreign);
        expect(ovNew.overdueCount).toBe(ovLegacyOverdue.overdueCount);

        const secFast = computeOverviewSecondary(
          ovNew,
          await fetchOverviewSecondaryFast(c as unknown as Pool),
        );
        const secRaw = computeOverviewSecondary(
          ovNew,
          await fetchOverviewSecondaryRaw(c as unknown as Pool),
        );
        expect(
          (toKurus(secFast.heroSecondary.receivablesOpenTry) ?? ZERO) -
            (toKurus(secRaw.heroSecondary.receivablesOpenTry) ?? ZERO),
          `${ctxLabel}.secAr`,
        ).toBe(ZERO);
        expect(
          (toKurus(secFast.heroSecondary.payablesOpenTry) ?? ZERO) -
            (toKurus(secRaw.heroSecondary.payablesOpenTry) ?? ZERO),
          `${ctxLabel}.secAp`,
        ).toBe(ZERO);
        expect(
          (toKurus(secFast.heroSecondary.netWorkingCapitalTry) ?? ZERO) -
            (toKurus(secRaw.heroSecondary.netWorkingCapitalTry) ?? ZERO),
          `${ctxLabel}.secWc`,
        ).toBe(ZERO);

        // 10) overdueOpen({ summaryOnly: true }) + summariseDay vs full row-by-row overdueOpen -> 0n kuruş drift!
        const ovdFull = await overdueOpen(c as unknown as Pool, dashToday);
        const ovdSummary = await overdueOpen(c as unknown as Pool, dashToday, { summaryOnly: true });
        const fxTestRates = { TRY: 1, USD: 34.5678, EUR: 37.1234 };
        const sumFull = summariseDay(
          ovdFull.map((i) => ({
            amount: i.amount,
            direction: i.direction ?? "outflow",
            currency: i.currency ?? null,
          })),
          fxTestRates,
        );
        const sumAgg = summariseDay(
          ovdSummary.map((i) => ({
            amount: i.amount,
            direction: i.direction ?? "outflow",
            currency: (i.currency as string | null) ?? null,
            rowCount: i.rowCount,
          })),
          fxTestRates,
        );
        const aggTotalCount = ovdSummary.reduce((acc, i) => acc + (i.rowCount ?? 1), 0);
        expect(aggTotalCount, `${ctxLabel}.ovdCount`).toBe(ovdFull.length);
        expect(toKurus(sumAgg.knownOutflow)! - toKurus(sumFull.knownOutflow)!, `${ctxLabel}.ovdKnownOut`).toBe(ZERO);
        expect(toKurus(sumAgg.consolidatedOutflowTry)! - toKurus(sumFull.consolidatedOutflowTry)!, `${ctxLabel}.ovdConsOut`).toBe(ZERO);
        expect(sumAgg.unknownCount).toBe(sumFull.unknownCount);
        expect(sumAgg.foreignCount).toBe(sumFull.foreignCount);
        expect(sumAgg.convertedForeignCount).toBe(sumFull.convertedForeignCount);
        expect(sumAgg.unconvertibleForeignCount).toBe(sumFull.unconvertibleForeignCount);

        if (ctxLabel === "CONSOLIDATED" || ctxLabel === "HQ_DEFAULT") {
          const batchDocs = await documentsForEntityBatch(c as unknown as Pool, "invoices", invIds);
          for (const invId of invIds) {
            const singleDocs = await documentsForEntity(c as unknown as Pool, "invoices", invId);
            expect(batchDocs.get(invId) ?? []).toEqual(singleDocs);
          }
          expect((batchDocs.get(invIds[0]!) ?? []).length).toBe(1);
        }
      }
    });
  }, 120_000);

  it("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON): uygulama rolü altında satır-başı matches_active_legal_entity filtresi ve 35× fatura taraması kalkmıştır", async () => {
    await withRolledBackClient(async (c) => {
      const hqRes = await c.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      const hqId = hqRes.rows[0]!.id;
      const userRes = await c.query<{ id: string }>(`select id::text as id from public.users limit 1`);
      const actorId = userRes.rows[0]?.id ?? "00000000-0000-0000-0000-000000000000";

      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', $2, true)",
        [actorId, hqId],
      );
      await c.query("set local role mas_radar_admin");

      // 1) RLS scan over bank_transactions uses InitPlans ($0/$1/$2), NEVER per-row matches_active_legal_entity()
      const btExplain = await c.query<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>(
        `explain (analyze, buffers, format json) select count(*) from public.bank_transactions where status <> 'ignored'`,
      );
      const btPlan = btExplain.rows[0]!["QUERY PLAN"][0]!.Plan;
      let hasPerRowMatchesFn = false;
      let initPlanCount = 0;
      walkPlan(btPlan, (n) => {
        if (n.Filter?.includes("matches_active_legal_entity")) hasPerRowMatchesFn = true;
        if (n["Subplan Name"]?.startsWith("InitPlan")) initPlanCount += 1;
      });
      expect(hasPerRowMatchesFn).toBe(false);
      expect(initPlanCount).toBeGreaterThanOrEqual(2);

      // 2) working_capital_metrics scans invoices at most ONCE (was 35× in 0122)
      const wcExplain = await c.query<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>(
        `explain (analyze, buffers, format json) select * from public.working_capital_metrics`,
      );
      let invoiceScanNodes = 0;
      walkPlan(wcExplain.rows[0]!["QUERY PLAN"][0]!.Plan, (n) => {
        if (n["Relation Name"] === "invoices") invoiceScanNodes += 1;
      });
      expect(invoiceScanNodes).toBeLessThanOrEqual(1);

      // 3) control_dashboard critical filter skips near_duplicate_bank_txn (0 loops on bank_transactions)
      const ctrlExplain = await c.query<{ "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> }>(
        `explain (analyze, buffers, format json)
         select check_code, finding_count, state
           from public.control_dashboard
          where default_severity = 'critical'`,
      );
      let bankTxLoopsInCritical = 0;
      walkPlan(ctrlExplain.rows[0]!["QUERY PLAN"][0]!.Plan, (n) => {
        if (n["Relation Name"] === "bank_transactions") {
          bankTxLoopsInCritical += n["Actual Loops"] ?? 0;
        }
      });
      expect(bankTxLoopsInCritical).toBe(0);
    });
  }, 60_000);
});
