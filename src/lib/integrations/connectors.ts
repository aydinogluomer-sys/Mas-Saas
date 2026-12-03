// Faz 37 & Faz 51 (E1) — the four integration connectors (TCMB, Bank API, e-Fatura, Paraşüt API v4).
//
// Each one is INDEPENDENTLY deliverable and reaches the network ONLY via ConnectorContext.http.

import type { Pool } from "pg";
import { audit } from "@/lib/audit";
import { importRates } from "@/lib/fx/engine";
import { providerFor } from "@/lib/fx/provider";
import { parseTcmbXml } from "@/lib/fx/rules";
import { moneyOrNull } from "@/lib/money";
import {
  integratorEInvoiceConnector,
  isGibSpecialIntegratorProvider,
} from "@/lib/integrations/einvoice/integrator-connector";
import {
  applyPain002StatusToPaymentRun,
  parsePain002StatusReport,
} from "@/lib/integrations/open-banking/pain002-status-parser";
import {
  isTurkishOpenBankingProvider,
  turkishBankConnector,
} from "@/lib/integrations/open-banking/turkish-bank-connector";
import {
  isPosSettlementProvider,
  posSettlementConnector,
} from "@/lib/integrations/pos/pos-settlement-connector";
import {
  cleanUuidOrNull,
  inspectAndReconcileNaturalKeyInvoice,
  recordUnmappedExternalBankAccountWarning,
  resolveAccountLegalEntityId,
  resolveActiveIntegrationEntityScope,
} from "./cross-source-guards";
import {
  computeCrossChannelDedupeHash,
  normalizeParasutCurrency,
  parasutConnector,
} from "./parasut/mappers";

export {
  applyPain002StatusToPaymentRun,
  integratorEInvoiceConnector,
  parsePain002StatusReport,
  posSettlementConnector,
  turkishBankConnector,
};
import type {
  ConnectorContext,
  HttpClient,
  IntegrationConnector,
  SyncOutcome,
} from "./types";

/* ═══ 1. TCMB exchange rates ════════════════════════════════════════════════════════════ */

export function tcmbConnector(): IntegrationConnector {
  return {
    kind: "fx_rate",
    provider: "TCMB",
    async authenticate() {
      return { ok: true };
    },
    async sync(ctx: ConnectorContext, pool: Pool, actorId: string | null): Promise<SyncOutcome> {
      const url = typeof ctx.config.baseUrl === "string" ? ctx.config.baseUrl : undefined;
      const currencies = Array.isArray(ctx.config.currencies)
        ? (ctx.config.currencies as string[])
        : undefined;
      const provider = providerFor("tcmb", url, ctx.http);
      const result = await importRates(pool, provider, ctx.asOfISO, actorId ?? "", currencies, {
        connectionId: ctx.connectionId ?? null,
      });
      return {
        ok: result.ok,
        imported: result.ok ? result.inserted : null,
        skipped: result.ok ? result.skipped : null,
        syncRunId: result.syncRunId ?? undefined,
        error: result.error,
        permanent: false,
      };
    },
  };
}

export function parseTcmbBody(xml: string) {
  return parseTcmbXml(xml);
}

/* ═══ 2. Bank API ═══════════════════════════════════════════════════════════════════════ */

export interface BankTransactionPayload {
  externalId: string;
  date: string;
  amount: number | null;
  description: string | null;
  counterparty: string | null;
  currency: string;
  externalAccountId?: string | null;
  iban?: string | null;
}

function numericOrNull(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") return value;
  return null;
}

export function mapBankPayload(raw: unknown): BankTransactionPayload[] {
  if (!raw || typeof raw !== "object") return [];
  const list = Array.isArray((raw as { transactions?: unknown }).transactions)
    ? (raw as { transactions: unknown[] }).transactions
    : [];
  const out: BankTransactionPayload[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id : typeof r.reference === "string" ? r.reference : null;
    const date =
      typeof r.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(r.date) ? r.date.slice(0, 10) : null;
    if (!id || !date) continue;
    const rawIban = typeof r.iban === "string" && r.iban.trim() ? r.iban.replace(/\s+/g, "").toUpperCase() : null;
    out.push({
      externalId: id,
      date,
      amount: moneyOrNull(numericOrNull(r.amount)),
      description: typeof r.description === "string" ? r.description : null,
      counterparty: typeof r.counterparty === "string" ? r.counterparty : null,
      currency: normalizeParasutCurrency(r.currency),
      externalAccountId:
        typeof r.accountId === "string"
          ? r.accountId
          : typeof r.externalAccountId === "string"
            ? r.externalAccountId
            : null,
      iban: rawIban,
    });
  }
  return out;
}

export function bankApiConnector(provider = "generic"): IntegrationConnector {
  if (isPosSettlementProvider(provider)) {
    return posSettlementConnector(provider);
  }
  if (isTurkishOpenBankingProvider(provider)) {
    return turkishBankConnector(provider);
  }
  return {
    kind: "bank_api",
    provider,
    async authenticate(ctx: ConnectorContext) {
      if (!ctx.credential) {
        return { ok: false, error: "Kimlik bilgisi tanımlı değil", permanent: true };
      }
      const base = typeof ctx.config.baseUrl === "string" ? ctx.config.baseUrl : null;
      if (!base) return { ok: false, error: "baseUrl yapılandırılmamış", permanent: true };
      const res = await ctx.http.send({
        url: `${base.replace(/\/$/, "")}/accounts`,
        headers: { authorization: `Bearer ${ctx.credential}`, accept: "application/json" },
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: `Kimlik doğrulama reddedildi (${res.status})`, permanent: true };
      }
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? `HTTP ${res.status}` };
    },
    async sync(ctx: ConnectorContext, pool: Pool, actorId: string | null): Promise<SyncOutcome> {
      const base = typeof ctx.config.baseUrl === "string" ? ctx.config.baseUrl : null;
      if (!base || !ctx.credential) {
        return { ok: false, imported: null, skipped: null, error: "Yapılandırma eksik", permanent: true };
      }
      const sinceDays = typeof ctx.config.sinceDays === "number" ? ctx.config.sinceDays : 7;
      const since = new Date(Date.parse(`${ctx.asOfISO}T00:00:00Z`) - sinceDays * 86400000)
        .toISOString()
        .slice(0, 10);
      const res = await ctx.http.send({
        url: `${base.replace(/\/$/, "")}/transactions?from=${since}&to=${ctx.asOfISO}`,
        headers: { authorization: `Bearer ${ctx.credential}`, accept: "application/json" },
      });
      if (!res.ok) {
        return {
          ok: false,
          imported: null,
          skipped: null,
          error: res.error ?? `HTTP ${res.status}`,
          permanent: res.status === 401 || res.status === 403,
        };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(res.body);
      } catch {
        return { ok: false, imported: null, skipped: null, error: "Geçersiz JSON", permanent: true };
      }

      const rows = mapBankPayload(payload);
      let imported = 0;
      let skipped = 0;
      const warnings: string[] = [];
      const unmappedAccountsSet = new Set<string>();
      const configuredBankId =
        typeof ctx.config.bankAccountId === "string" ? cleanUuidOrNull(ctx.config.bankAccountId) : null;
      const client = await pool.connect();
      try {
        await client.query("begin");
        const entityScope = await resolveActiveIntegrationEntityScope(client);

        const totalBanksRes = await client.query<{ cash_account_id: string; currency: string; iban: string | null }>(
          `select ba.cash_account_id::text as cash_account_id,
                  ca.currency,
                  ba.iban
             from public.bank_accounts ba
             join public.cash_accounts ca on ca.id = ba.cash_account_id
            where ca.is_active = true
              and (
                $1::uuid is null
                or ca.legal_entity_id = $1::uuid
                or (
                  ca.legal_entity_id is null
                  and exists (
                    select 1 from public.legal_entities le
                     where le.id = $1::uuid and le.is_default = true
                  )
                )
              )`,
          [cleanUuidOrNull(entityScope.legalEntityId)],
        );
        const scopedBanks = totalBanksRes.rows ?? [];
        if (scopedBanks.length === 0 && !configuredBankId) {
          await client.query("rollback");
          return {
            ok: false,
            imported: null,
            skipped: null,
            error: "Tanımlı banka hesabı yok — önce hesap tanımlanmalı",
            permanent: true,
          };
        }

        const providerMappingsRes = await client.query<{
          external_account_id: string;
          external_iban: string | null;
          bank_account_id: string | null;
        }>(
          `select external_account_id, external_iban, bank_account_id::text as bank_account_id
             from public.integration_account_mappings
            where provider = $1 and bank_account_id is not null`,
          [provider],
        );
        const providerMappings = providerMappingsRes.rows ?? [];

        for (const row of rows) {
          if (row.amount == null) {
            skipped++;
            continue;
          }

          // CSG-02: Strict account resolution — NEVER fall back to `ORDER BY created_at ASC LIMIT 1`!
          let accountId: string | null = null;
          if (row.externalAccountId) {
            const byExt = providerMappings.find((m) => m.external_account_id === row.externalAccountId);
            if (byExt?.bank_account_id) {
              accountId = byExt.bank_account_id;
            }
          }
          if (!accountId && row.iban) {
            const normIban = row.iban.replace(/\s+/g, "").toUpperCase();
            const byMapIban = providerMappings.find(
              (m) => (m.external_iban ?? "").replace(/\s+/g, "").toUpperCase() === normIban,
            );
            if (byMapIban?.bank_account_id) {
              accountId = byMapIban.bank_account_id;
            } else {
              const byBankIban = scopedBanks.find(
                (b) => (b.iban ?? "").replace(/\s+/g, "").toUpperCase() === normIban,
              );
              if (byBankIban) {
                accountId = byBankIban.cash_account_id;
              }
            }
          }
          // Only when the external payload carries NO explicit externalAccountId/IBAN may we use
          // an explicit connection `bankAccountId`, a single unambiguous provider mapping, or a
          // strictly unique (`count === 1`) currency-matched bank account.
          if (!accountId && !row.externalAccountId && !row.iban) {
            if (configuredBankId) {
              accountId = configuredBankId;
            } else if (providerMappings.length === 1 && providerMappings[0].bank_account_id) {
              accountId = providerMappings[0].bank_account_id;
            } else if (providerMappings.length === 0) {
              const ccyMatches = scopedBanks.filter((b) => b.currency === row.currency);
              if (ccyMatches.length === 1 && scopedBanks.length === 1) {
                accountId = ccyMatches[0].cash_account_id;
              }
            }
          }

          if (!accountId) {
            const unmappedKey = row.externalAccountId ?? row.iban ?? `${provider}:unmapped`;
            if (!unmappedAccountsSet.has(unmappedKey)) {
              unmappedAccountsSet.add(unmappedKey);
              const warn = await recordUnmappedExternalBankAccountWarning(client, {
                provider,
                externalAccountId: unmappedKey,
                externalIban: row.iban ?? null,
                currency: row.currency,
                legalEntityId: entityScope.legalEntityId,
                actorId,
              });
              warnings.push(warn);
            }
            skipped++;
            continue;
          }

          const hash = `api:${provider}:${row.externalId}`;
          const crossHash = computeCrossChannelDedupeHash({
            bankAccountId: accountId,
            txnDate: row.date,
            amount: row.amount,
            currency: row.currency,
            reference: row.externalId,
          });

          // CSG-02: Bidirectional cross-channel deduplication against V2 / MT940 / camt.053
          const existingCross = await client.query<{ id: string }>(
            `select id::text as id
               from public.bank_transactions
              where bank_account_id = $1::uuid
                and cross_channel_dedupe_hash = $2
              limit 1`,
            [accountId, crossHash],
          );
          if (existingCross.rows?.[0]?.id) {
            skipped++;
            continue;
          }

          const txLegalEntityId = await resolveAccountLegalEntityId(
            client,
            accountId,
            entityScope.legalEntityId,
          );
          const ins = await client.query(
            `insert into public.bank_transactions
               (bank_account_id, txn_date, amount, currency, description,
                counterparty_name_raw, reference_no, channel, status,
                dedupe_hash, cross_channel_dedupe_hash, legal_entity_id)
             values ($1,$2::date,$3,$4,$5,$6,$7,'bank_api','unmatched',$8,$9,coalesce($10::uuid, public.current_legal_entity_id()))
             on conflict do nothing returning id`,
            [
              accountId,
              row.date,
              row.amount,
              row.currency,
              row.description ?? "",
              row.counterparty,
              row.externalId,
              hash,
              crossHash,
              cleanUuidOrNull(txLegalEntityId),
            ],
          );
          if (ins.rowCount) imported++;
          else skipped++;
        }
        await audit(client, {
          actor: actorId,
          action: "bank_api_sync",
          entityTable: "bank_transactions",
          entityId: null,
          after: {
            provider,
            since,
            to: ctx.asOfISO,
            imported,
            skipped,
            offered: rows.length,
            unmappedExternalAccounts: [...unmappedAccountsSet],
            liveTested: false,
          },
        });
        await client.query("commit");
      } catch (e) {
        await client.query("rollback");
        return { ok: false, imported: null, skipped: null, error: (e as Error).message };
      } finally {
        client.release();
      }

      return {
        ok: true,
        imported,
        skipped,
        unmappedExternalAccounts: [...unmappedAccountsSet],
        warnings,
      };
    },
  };
}

/* ═══ 3. e-Fatura / e-Arşiv ═════════════════════════════════════════════════════════════ */

export interface EInvoicePayload {
  uuid: string;
  invoiceNo: string;
  issueDate: string;
  supplierName: string;
  grossAmount: number | null;
  currency: string;
}

export function mapEInvoicePayload(raw: unknown): EInvoicePayload[] {
  if (!raw || typeof raw !== "object") return [];
  const list = Array.isArray((raw as { invoices?: unknown }).invoices)
    ? (raw as { invoices: unknown[] }).invoices
    : [];
  const out: EInvoicePayload[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const uuid = typeof r.uuid === "string" ? r.uuid : null;
    const invoiceNo = typeof r.invoiceNumber === "string" ? r.invoiceNumber : null;
    const issueDate =
      typeof r.issueDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(r.issueDate)
        ? r.issueDate.slice(0, 10)
        : null;
    if (!uuid || !invoiceNo || !issueDate) continue;
    out.push({
      uuid,
      invoiceNo,
      issueDate,
      supplierName: typeof r.supplierName === "string" ? r.supplierName : "(bilinmeyen tedarikçi)",
      grossAmount: moneyOrNull(numericOrNull(r.payableAmount ?? r.grossAmount)),
      currency: normalizeParasutCurrency(r.currency),
    });
  }
  return out;
}

export function eInvoiceConnector(provider = "generic"): IntegrationConnector {
  if (isGibSpecialIntegratorProvider(provider)) {
    return integratorEInvoiceConnector(provider);
  }
  return {
    kind: "einvoice",
    provider,
    async authenticate(ctx: ConnectorContext) {
      if (!ctx.credential) {
        return { ok: false, error: "Kimlik bilgisi tanımlı değil", permanent: true };
      }
      const base = typeof ctx.config.baseUrl === "string" ? ctx.config.baseUrl : null;
      if (!base) return { ok: false, error: "baseUrl yapılandırılmamış", permanent: true };
      const res = await ctx.http.send({
        url: `${base.replace(/\/$/, "")}/status`,
        headers: { authorization: `Bearer ${ctx.credential}`, accept: "application/json" },
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: `Kimlik doğrulama reddedildi (${res.status})`, permanent: true };
      }
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? `HTTP ${res.status}` };
    },
    async sync(ctx: ConnectorContext, pool: Pool, actorId: string | null): Promise<SyncOutcome> {
      const base = typeof ctx.config.baseUrl === "string" ? ctx.config.baseUrl : null;
      if (!base || !ctx.credential) {
        return { ok: false, imported: null, skipped: null, error: "Yapılandırma eksik", permanent: true };
      }
      const res = await ctx.http.send({
        url: `${base.replace(/\/$/, "")}/inbox?date=${ctx.asOfISO}`,
        headers: { authorization: `Bearer ${ctx.credential}`, accept: "application/json" },
      });
      if (!res.ok) {
        return {
          ok: false,
          imported: null,
          skipped: null,
          error: res.error ?? `HTTP ${res.status}`,
          permanent: res.status === 401 || res.status === 403,
        };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(res.body);
      } catch {
        return { ok: false, imported: null, skipped: null, error: "Geçersiz JSON", permanent: true };
      }

      const rows = mapEInvoicePayload(payload);
      let imported = 0;
      let skipped = 0;
      let unknownSupplier = 0;
      let conflictCount = 0;
      const warnings: string[] = [];
      const client = await pool.connect();
      try {
        await client.query("begin");
        const entityScope = await resolveActiveIntegrationEntityScope(client);
        for (const row of rows) {
          if (row.grossAmount == null) {
            skipped++;
            continue;
          }
          const party = await client.query(
            `select id from public.parties
              where normalized_name = lower(btrim($1)) and party_type in ('vendor','company','customer')
              limit 1`,
            [row.supplierName],
          );
          if (party.rowCount === 0) {
            skipped++;
            unknownSupplier++;
            continue;
          }
          const extKey = `efatura:${row.uuid}`;
          const existingExt = await client.query<{ id: string }>(
            `select id::text as id from public.invoices where external_key = $1 limit 1`,
            [extKey],
          );
          if ((existingExt.rowCount ?? 0) > 0) {
            skipped++;
            continue;
          }
          const natRes = await inspectAndReconcileNaturalKeyInvoice(client, {
            provider,
            resourceType: "einvoice_inbox",
            externalId: row.uuid,
            externalKey: extKey,
            partyId: String(party.rows[0].id),
            direction: "purchase",
            invoiceNo: row.invoiceNo,
            issueDate: row.issueDate,
            dueDate: null,
            currency: row.currency,
            netAmount: row.grossAmount,
            taxAmount: 0,
            grossAmount: row.grossAmount,
            status: "open",
            payloadId: null,
            legalEntityId: entityScope.legalEntityId,
            actorId,
          });
          if (natRes.action === "linked_compatible") {
            skipped++;
            continue;
          }
          if (natRes.action === "flagged_conflict") {
            conflictCount++;
            if (natRes.warning) warnings.push(natRes.warning);
            skipped++;
            continue;
          }
          const ins = await client.query(
            `insert into public.invoices
               (direction, invoice_no, party_id, issue_date, currency,
                net_amount, tax_amount, gross_amount, status, dedupe_hash, external_key,
                legal_entity_id, branch_id)
             values ('purchase',$1,$2,$3::date,$4,$5,0,$5,'open',$6,$6,$7::uuid,$8::uuid)
             on conflict (external_key) where external_key is not null do nothing
             returning id`,
            [
              row.invoiceNo,
              party.rows[0].id,
              row.issueDate,
              row.currency,
              row.grossAmount,
              extKey,
              cleanUuidOrNull(entityScope.legalEntityId),
              cleanUuidOrNull(entityScope.branchId),
            ],
          );
          if (ins.rowCount) imported++;
          else skipped++;
        }
        await audit(client, {
          actor: actorId,
          action: "einvoice_sync",
          entityTable: "invoices",
          entityId: null,
          after: {
            provider,
            date: ctx.asOfISO,
            imported,
            skipped,
            offered: rows.length,
            unknownSupplier,
            conflictCount,
            liveTested: false,
          },
        });
        await client.query("commit");
      } catch (e) {
        await client.query("rollback");
        return { ok: false, imported: null, skipped: null, error: (e as Error).message };
      } finally {
        client.release();
      }

      return { ok: true, imported, skipped, conflictCount, warnings };
    },
  };
}

/* ═══ 4. Accounting software — Paraşüt API v4 (Read-Only) + unselected guard ════════════ */

export const ACCOUNTING_VENDOR_CANDIDATES = ["parasut", "logo", "mikro", "luca"] as const;
export type AccountingVendorCandidate = (typeof ACCOUNTING_VENDOR_CANDIDATES)[number];

export const ACCOUNTING_PENDING_REASON =
  "Muhasebe yazılımı seçimi kullanıcı onayı bekliyor — vendor seçilmeden senkron çalıştırılmaz.";

export function accountingConnector(provider = "unselected"): IntegrationConnector {
  if (provider.trim().toLowerCase() === "parasut") {
    return parasutConnector();
  }
  return {
    kind: "accounting",
    provider,
    async authenticate() {
      return { ok: false, error: ACCOUNTING_PENDING_REASON, permanent: true };
    },
    async sync(): Promise<SyncOutcome> {
      return {
        ok: false,
        imported: null,
        skipped: null,
        error: ACCOUNTING_PENDING_REASON,
        permanent: true,
      };
    },
  };
}

/* ── registry ───────────────────────────────────────────────────────────────────────────── */

export function connectorFor(kind: string, provider?: string): IntegrationConnector | null {
  switch (kind) {
    case "fx_rate":
      return tcmbConnector();
    case "bank_api":
      return bankApiConnector(provider ?? "generic");
    case "pos_settlement":
      return posSettlementConnector(provider ?? "iyzico");
    case "einvoice":
      return eInvoiceConnector(provider ?? "generic");
    case "accounting":
      return accountingConnector(provider ?? "unselected");
    default:
      return null;
  }
}

export const NETWORK_SEAM: keyof ConnectorContext = "http";
export type { HttpClient };
