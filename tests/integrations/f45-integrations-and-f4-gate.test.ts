// F4.5 · Entegrasyon (CSG-01..CSG-05, G11, Salt-Okunur Paraşüt v4, TCMB XML SHA-256 Kasası,
// Hata/429/Timeout/Partial-Sync/Watermark ve /data/integrations UI)
// + Faz F4 Kapısı (QA-CFO-F4: F4.1 13 Haftalık ↔ F4.2 Aylık ↔ F4.3 Yönetim Defteri ↔ F4.4 SMMM & 4 Yönlü ↔ FIN-03)
// Bağımsız Doğrulama Süiti.
//
// Güvenlik Kuralı (DISPOSABLE_SYNTHETIC):
//   - Canlı `127.0.0.1:5432` (`mas_radar_dev`) veritabanına ASLA bağlanmaz (`assertDisposableTargetDb`).
//   - Kaynak kodda literal 26 haneli Türk IBAN sabiti bulunmaz (`computeSyntheticTurkishIban` kullanılır).
//   - Faz F4 Kapısı oracle matematiği saf JavaScript `BigInt` kuruş (`1 TRY = BigInt(100)`) ile çalışır;
//     oracle fonksiyonları hiçbir `src/lib/**` çalışma-zamanı aritmetik modülünü çağırmaz.

import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import DataIntegrationsPage from "@/app/(dashboard)/data/integrations/page";
import {
  loadHybridCashMonths,
  loadHybridMonthDetail,
} from "@/lib/cashflow/live-hybrid";
import {
  buildAutoSeeded13WeekForecast,
  buildConsolidated13WeekForecast,
  freezeWeekly13wSnapshot,
  listFrozen13wSnapshots,
} from "@/lib/cashflow/rolling-13w-engine";
import { createCounterparty } from "@/lib/counterparties/engine";
import { DomainError } from "@/lib/domain-error";
import {
  importRates,
  loadExposureSummary,
} from "@/lib/fx/engine";
import {
  computeTcmbPayloadSha256,
  mockRateProvider,
  tcmbProvider,
} from "@/lib/fx/provider";
import { importHybridBankStatement } from "@/lib/importers/bank-formats/mt940-camt053-parasut";
import { connectorFor } from "@/lib/integrations/connectors";
import {
  formatIntegrationFreshness,
  manualFallbackForIntegration,
  rankV2PartyCandidates,
  resolveActiveIntegrationEntityScope,
  stripTurkishCorporateSuffixes,
} from "@/lib/integrations/cross-source-guards";
import {
  createConnection,
  enqueueSync,
  listConnections,
  runSyncJob,
} from "@/lib/integrations/engine";
import { turkishBankConnector } from "@/lib/integrations/open-banking/turkish-bank-connector";
import { assertParasutV4GetOnly } from "@/lib/integrations/parasut/client";
import {
  computeCrossChannelDedupeHash,
  linkStagedPartyWithVknAndReplay,
  parasutConnector,
} from "@/lib/integrations/parasut/mappers";
import { clearParasutTokenCache } from "@/lib/integrations/parasut/oauth";
import { persistPosSettlementBatches } from "@/lib/integrations/pos/pos-settlement-connector";
import {
  hasConnectionCredentialConfigured,
  mockHttpClient,
  type HttpRequest,
  type HttpResponse,
} from "@/lib/integrations/types";
import { changeInvoiceStatus, createInvoice } from "@/lib/invoices/engine";
import {
  claimNextJob,
  loadJobWithResult,
  reapStaleRunningJobs,
  requeueDueFailures,
} from "@/lib/jobs/queue";
import {
  loadManagementLedgerOverview,
  rebuildOrSyncManagementLedger,
  revalueProvisionalFxEntries,
} from "@/lib/ledger/posting-engine";
import { loadDateFilteredLedgerReport } from "@/lib/ledger/reports";
import { importAndReconcileStatutoryMizan } from "@/lib/ledger/trial-balance-bridge";
import { allocateToInvoice } from "@/lib/receivables/engine";
import { loadFourWaySubledgerHealth } from "@/lib/reconciliation/four-way-health";
import { signOffReconciliation } from "@/lib/reconciliation/signoffs";
import { upsertCashOrBankAccountWithOpeningBalance } from "@/lib/treasury/engine";
import { assertDisposableTargetDb } from "../../scripts/db/disposable-guard";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { ensureSystemActor } from "../../scripts/db/seed-system-actor";
import { computeSyntheticTurkishIban } from "../fixtures/pr-golden/generator";

const mockedRole = "finance_manager" as const;
let mockedUserId = "00000000-0000-4000-8000-000000000f45";

vi.mock("@/lib/authz/route-guard", () => ({
  requireRouteAccess: vi.fn(async () => null),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getRequestUser: vi.fn(async () => ({
      id: mockedUserId,
      username: "f45-cfo-qa",
      displayName: "F4.5 & F4 Kapısı Denetçisi",
      role: mockedRole,
      mustChangePassword: false,
    })),
  };
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 1) BAĞIMSIZ SAF BIGINT KURUŞ ORACLE'I (SIFIR `src/lib/**` ARİTMETİK BAĞIMLILIĞI)
 *    1 TRY / döviz = 100n kuruş/sent; kur = 10_000n ölçekli (4 ondalık).
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

const BI_0 = BigInt(0);
const BI_1 = BigInt(1);
const BI_2 = BigInt(2);
const BI_100 = BigInt(100);
const BI_10000 = BigInt(10000);

function oraParseToKurus(raw: string | number): bigint {
  const s = String(raw).trim();
  const neg = s.startsWith("-");
  const clean = neg ? s.slice(1) : s.startsWith("+") ? s.slice(1) : s;
  const [intPart = "0", fracPart = ""] = clean.split(".");
  const paddedFrac = (fracPart + "000").slice(0, 3);
  const twoDigits = paddedFrac.slice(0, 2);
  const thirdDigit = Number(paddedFrac[2] ?? "0");
  let kurus = BigInt(intPart || "0") * BI_100 + BigInt(twoDigits || "0");
  if (thirdDigit >= 5) {
    kurus += BI_1;
  }
  return neg ? -kurus : kurus;
}

function oraParseRateScaled4(raw: string | number): bigint {
  const s = String(raw).trim();
  const [intPart = "0", fracPart = ""] = s.split(".");
  const padded = (fracPart + "0000").slice(0, 4);
  return BigInt(intPart || "0") * BI_10000 + BigInt(padded || "0");
}

function oraMulCentsByRate4HalfUp(cents: bigint, rateScaled4: bigint): bigint {
  const neg = cents < BI_0;
  const absProd = (neg ? -cents : cents) * rateScaled4;
  const half = BI_10000 / BI_2;
  const rounded = (absProd + half) / BI_10000;
  return neg ? -rounded : rounded;
}

function oraKurusToNumber(kurus: bigint): number {
  return Number(kurus) / 100;
}

function oraRoll13WeeksKurus(
  openingKurus: bigint,
  weeklyInflowsKurus: ReadonlyArray<bigint>,
  weeklyOutflowsKurus: ReadonlyArray<bigint>,
): Array<{
  weekIndex: number;
  openingKurus: bigint;
  inflowKurus: bigint;
  outflowKurus: bigint;
  netKurus: bigint;
  closingKurus: bigint;
}> {
  const out: Array<{
    weekIndex: number;
    openingKurus: bigint;
    inflowKurus: bigint;
    outflowKurus: bigint;
    netKurus: bigint;
    closingKurus: bigint;
  }> = [];
  let runOpen = openingKurus;
  for (let i = 0; i < 13; i += 1) {
    const inf = weeklyInflowsKurus[i] ?? BI_0;
    const outf = weeklyOutflowsKurus[i] ?? BI_0;
    const net = inf - outf;
    const close = runOpen + net;
    out.push({
      weekIndex: i + 1,
      openingKurus: runOpen,
      inflowKurus: inf,
      outflowKurus: outf,
      netKurus: net,
      closingKurus: close,
    });
    runOpen = close;
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 2) TEST YARDIMCILARI (SENTETİK UBL-TR, CAMT.053, TCMB XML, WORKSPACE TEMİZLİĞİ)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

function buildSyntheticUblTrXml(params: {
  ettnUuid: string;
  invoiceNo: string;
  issueDate: string;
  dueDate: string;
  supplierVkn: string;
  supplierName: string;
  customerVkn: string;
  customerName: string;
  currency: string;
  netAmount: string;
  taxAmount: string;
  grossAmount: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>TR1.2</cbc:CustomizationID>
  <cbc:ProfileID>TICARIFATURA</cbc:ProfileID>
  <cbc:ID>${params.invoiceNo}</cbc:ID>
  <cbc:UUID>${params.ettnUuid}</cbc:UUID>
  <cbc:IssueDate>${params.issueDate}</cbc:IssueDate>
  <cbc:InvoiceTypeCode>SATIS</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>${params.currency}</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="VKN">${params.supplierVkn}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName><cbc:Name>${params.supplierName}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="VKN">${params.customerVkn}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName><cbc:Name>${params.customerName}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:PaymentMeans>
    <cbc:PaymentMeansCode>42</cbc:PaymentMeansCode>
    <cbc:PaymentDueDate>${params.dueDate}</cbc:PaymentDueDate>
  </cac:PaymentMeans>
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${params.currency}">${params.taxAmount}</cbc:TaxAmount>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${params.currency}">${params.netAmount}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${params.currency}">${params.netAmount}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${params.currency}">${params.grossAmount}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${params.currency}">${params.grossAmount}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:InvoicedQuantity unitCode="C62">1</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="${params.currency}">${params.netAmount}</cbc:LineExtensionAmount>
    <cac:TaxTotal>
      <cbc:TaxAmount currencyID="${params.currency}">${params.taxAmount}</cbc:TaxAmount>
      <cac:TaxSubtotal>
        <cbc:Percent>20</cbc:Percent>
        <cbc:TaxAmount currencyID="${params.currency}">${params.taxAmount}</cbc:TaxAmount>
      </cac:TaxSubtotal>
    </cac:TaxTotal>
    <cac:Item><cbc:Name>Endüstriyel Hizmet Kalemi</cbc:Name></cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="${params.currency}">${params.netAmount}</cbc:PriceAmount></cac:Price>
  </cac:InvoiceLine>
</Invoice>`;
}

function buildSyntheticCamt053Xml(params: {
  iban: string;
  currency: string;
  bookingDate: string;
  amountAbs: string;
  creditDebit: "CRDT" | "DBIT";
  ref: string;
  counterpartyName: string;
  remittance: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">
  <BkToCstmrStmt>
    <Stmt>
      <Id>STMT-${params.ref}</Id>
      <Acct>
        <Id><IBAN>${params.iban}</IBAN></Id>
        <Ccy>${params.currency}</Ccy>
      </Acct>
      <Ntry>
        <Amt Ccy="${params.currency}">${params.amountAbs}</Amt>
        <CdtDbtInd>${params.creditDebit}</CdtDbtInd>
        <BookgDt><Dt>${params.bookingDate}</Dt></BookgDt>
        <ValDt><Dt>${params.bookingDate}</Dt></ValDt>
        <AcctSvcrRef>${params.ref}</AcctSvcrRef>
        <NtryDtls>
          <TxDtls>
            <Refs><EndToEndId>${params.ref}</EndToEndId></Refs>
            <RltdPties>
              <Dbtr><Nm>${params.counterpartyName}</Nm></Dbtr>
              <Cdtr><Nm>${params.counterpartyName}</Nm></Cdtr>
            </RltdPties>
            <RmtInf><Ustrd>${params.remittance}</Ustrd></RmtInf>
          </TxDtls>
        </NtryDtls>
      </Ntry>
    </Stmt>
  </BkToCstmrStmt>
</Document>`;
}

function buildSyntheticTcmbBulletinXml(params: {
  tarihDdMmYyyy: string;
  usdSelling: string;
  eurSelling: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Tarih_Date Tarih="${params.tarihDdMmYyyy}" Bulten_No="2026/225">
  <Currency CrossOrder="0" Kod="USD" CurrencyCode="USD">
    <Unit>1</Unit>
    <Isim>ABD DOLARI</Isim>
    <ForexBuying>34.4000</ForexBuying>
    <ForexSelling>${params.usdSelling}</ForexSelling>
  </Currency>
  <Currency CrossOrder="9" Kod="EUR" CurrencyCode="EUR">
    <Unit>1</Unit>
    <Isim>EURO</Isim>
    <ForexBuying>37.1000</ForexBuying>
    <ForexSelling>${params.eurSelling}</ForexSelling>
  </Currency>
</Tarih_Date>`;
}

const candidateDbUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
const hasDisposableDb = isDisposableDatabaseName(databaseNameFromUrl(candidateDbUrl));
const requireDisposableDb = process.env.MAS_REQUIRE_DISPOSABLE_DB_TEST === "1";

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 3) DB-BAĞIMSIZ BİRİM & SÖZLEŞME DOĞRULAMALARI
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe("F4.5 Birim Kalkanları — Salt-Okunur Paraşüt v4, BLANK ≠ ZERO Tazelik, V2 Unvan Benzerliği ve Yerel Ortam", () => {
  it("Paraşüt v4 istemcisi salt-okunur GET kuralını ve api.parasut.com alan adı sınırını zorlar", () => {
    expect(() =>
      assertParasutV4GetOnly("https://api.parasut.com/v4/10500/sales_invoices?page[number]=1", "GET"),
    ).not.toThrow();
    expect(() =>
      assertParasutV4GetOnly("https://attacker.example.com/v4/10500/sales_invoices", "GET"),
    ).toThrow(/yalnız https:\/\/api\.parasut\.com/);
    for (const forbiddenMethod of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      expect(() =>
        assertParasutV4GetOnly(
          "https://api.parasut.com/v4/10500/sales_invoices",
          forbiddenMethod as unknown as "GET",
        ),
      ).toThrow(/yalnız GET/);
    }
  });

  it("BLANK ≠ ZERO: lastSuccessAt = null iken asla '0 dk' uydurmaz ve manuel yedek yolları döndürür", () => {
    const neverSynced = formatIntegrationFreshness({
      status: "enabled",
      lastSuccessAt: null,
      minutesSinceSuccess: null,
      isOverdue: true,
      syncIntervalMinutes: 60,
    });
    expect(neverSynced.neverSynced).toBe(true);
    expect(neverSynced.ageLabel).toBe("Henüz senkronize edilmedi");
    expect(neverSynced.ageLabel).not.toContain("0 dk");

    const erroredAfterSuccess = formatIntegrationFreshness({
      status: "error",
      lastSuccessAt: "2026-11-20T08:00:00Z",
      minutesSinceSuccess: 135,
      isOverdue: true,
      syncIntervalMinutes: 60,
    });
    expect(erroredAfterSuccess.tone).toBe("red");
    expect(erroredAfterSuccess.ageLabel).toContain("2 sa 15 dk önce");

    expect(manualFallbackForIntegration("accounting", "parasut").map((x) => x.href)).toContain(
      "/data/imports/v2",
    );
    expect(manualFallbackForIntegration("bank_api", "garanti").map((x) => x.href)).toContain(
      "/finance/bank",
    );
    expect(manualFallbackForIntegration("fx_rate", "tcmb").map((x) => x.href)).toContain(
      "/finance/fx",
    );
  });

  it("CSG-03 çekirdek unvan normalizasyonu A.Ş. / LTD. ŞTİ. / SAN. VE TİC. eklerini soyar ve VKN'siz V2 carisini öne alır", () => {
    expect(stripTurkishCorporateSuffixes("ANADOLU HASSAS METAL SAN. VE TİC. A.Ş.")).toBe(
      "anadolu hassas metal",
    );
    expect(stripTurkishCorporateSuffixes("Anadolu Hassas Metal İthalat ve İhracat Ltd. Şti.")).toBe(
      "anadolu hassas metal",
    );

    const ranked = rankV2PartyCandidates("ANADOLU HASSAS METAL SAN. VE TİC. A.Ş.", [
      { id: "p-with-vkn", name: "Anadolu Hassas Metal Ltd.", taxNumber: "1112223334" },
      { id: "p-v2-no-vkn", name: "Anadolu Hassas Metal", taxNumber: null },
      { id: "p-other", name: "Marmara Lojistik A.Ş.", taxNumber: null },
    ]);
    expect(ranked[0]?.id).toBe("p-v2-no-vkn");
    expect(ranked[0]?.isVknMissing).toBe(true);
    expect(ranked[0]?.matchReason).toBe("exact_core_vkn_missing");
    expect(ranked[0]?.score).toBe(100);
  });

  it("yerel çalışma ortamında PARASUT_* kimlik bilgisi tanımlı değildir ve hasConnectionCredentialConfigured doğru raporlar", () => {
    const parasutConfigured = hasConnectionCredentialConfigured({
      integrationKind: "accounting",
      provider: "parasut",
      credentialEnvVar: null,
    });
    expect(parasutConfigured).toBe(false);

    const tcmbConfigured = hasConnectionCredentialConfigured({
      integrationKind: "fx_rate",
      provider: "tcmb",
      credentialEnvVar: null,
    });
    expect(tcmbConfigured).toBe(true);
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════════
 * 4) CANLI HARCANABİLİR POSTGRESQL 16.14 ENTEGRASYON SÜİTİ (`F4.5` + `FAZ F4 KAPISI`)
 * ══════════════════════════════════════════════════════════════════════════════════════════════ */

describe.runIf(hasDisposableDb || requireDisposableDb)(
  "F4.5 · Entegrasyon (CSG-01..CSG-05, G11, Hata/Partial-Sync, TCMB Canlı Yoklama) & Faz F4 Kapısı (QA-CFO-F4)",
  () => {
    let pool!: Pool;
    let actorId = "";
    let hqEntityId = "";
    let subEntityId = "";
    let subOperatorId = "";
    let approverUserId = "";
    let bankAId = "";
    let bankBId = "";
    let bankAIban = "";
    let bankBIban = "";
    let unmappedIban = "";
    let subBankIban = "";

    async function wipeWorkspaceForCleanGate(p: Pool): Promise<void> {
      const client = await p.connect();
      try {
        await client.query("begin");
        await client.query(`set local session_replication_role = 'replica'`);
        await client.query(`delete from public.trial_balance_reconciliation_items`);
        await client.query(`delete from public.trial_balance_reconciliation_runs`);
        await client.query(`delete from public.statutory_trial_balance_lines`);
        await client.query(`delete from public.statutory_trial_balances`);
        await client.query(`delete from public.reconciliation_signoffs`);
        await client.query(`delete from public.forecast_snapshot_13w_lines`);
        await client.query(`delete from public.forecast_snapshots_13w`);
        await client.query(`delete from public.pos_settlement_batches`);
        await client.query(`delete from public.corporate_card_statements`);
        await client.query(`delete from public.payroll_tax_accruals`);
        await client.query(`delete from public.orders`);
        await client.query(`delete from public.invoice_allocations`);
        await client.query(`delete from public.invoice_lines`);
        await client.query(`delete from public.payment_instances`);
        await client.query(`delete from public.payments`);
        await client.query(`delete from public.promise_to_pay`);
        await client.query(`delete from public.check_events`);
        await client.query(`delete from public.check_bordros`);
        await client.query(`delete from public.checks`);
        await client.query(`delete from public.loan_installments`);
        await client.query(`delete from public.loans`);
        await client.query(`delete from public.bank_transactions`);
        await client.query(`delete from public.bank_accounts`);
        await client.query(`delete from public.cash_accounts`);
        await client.query(`delete from public.invoices`);
        await client.query(`delete from public.fx_positions`);
        await client.query(`delete from public.fx_rate_snapshots`);
        await client.query(`delete from public.management_journal_lines`);
        await client.query(`delete from public.management_journal_entries`);
        await client.query(`delete from public.accounting_periods`);
        await client.query(`delete from public.cashflow_lines`);
        await client.query(`delete from public.cashflow_months`);
        await client.query(`delete from public.counterparty_profiles`);
        await client.query(`delete from public.parties`);
        await client.query("commit");
      } catch (e) {
        await client.query("rollback").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      const dbTarget = assertDisposableTargetDb(undefined, "f45-integrations-and-f4-gate.test");
      // Kutsal kural: canlı 5432 / mas_radar_dev asla hedef olamaz
      expect(dbTarget.dbName).not.toBe("mas_radar_dev");
      expect(dbTarget.url).not.toContain(":5432/");

      pool = new Pool({ connectionString: dbTarget.url, max: 4 });
      actorId = await ensureSystemActor(pool);
      mockedUserId = actorId;

      bankAIban = computeSyntheticTurkishIban("00062", "0000045000000001");
      bankBIban = computeSyntheticTurkishIban("00064", "0000045000000002");
      unmappedIban = computeSyntheticTurkishIban("00015", "0000045000000099");
      subBankIban = computeSyntheticTurkishIban("00111", "0000045000000077");

      const hqRes = await pool.query<{ id: string }>(
        `select id::text as id from public.legal_entities where is_default = true limit 1`,
      );
      hqEntityId = hqRes.rows[0]?.id ?? "";
      expect(hqEntityId).toMatch(/^[0-9a-f-]{36}$/i);

      const subRes = await pool.query<{ id: string }>(
        `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
         values ('MAS-SUB-F45', 'MAS İkincil Sanayi A.Ş.', '4500450045', 'TRY', false, true)
         on conflict (code) do update set is_active = true
         returning id::text as id`,
      );
      subEntityId = subRes.rows[0].id;

      const opRes = await pool.query<{ id: string }>(
        `insert into public.users (username, display_name, email, role, password_hash, is_active, must_change_password)
         values ('f45_sub_operator', 'F4.5 Alt Şirket Operatörü', 'f45-sub-op@example.invalid', 'finance_operator', 'scrypt$00$00', true, false)
         on conflict (username) do update set role = 'finance_operator', is_active = true
         returning id::text as id`,
      );
      subOperatorId = opRes.rows[0].id;

      const appRes = await pool.query<{ id: string }>(
        `insert into public.users (username, display_name, email, role, password_hash, is_active, must_change_password)
         values ('f45_cfo_approver', 'F4.5 CFO Onaylayıcı', 'f45-approver@example.invalid', 'finance_manager', 'scrypt$00$00', true, false)
         on conflict (username) do update set role = 'finance_manager', is_active = true
         returning id::text as id`,
      );
      approverUserId = appRes.rows[0].id;

      await pool.query(
        `insert into public.user_legal_entities (user_id, legal_entity_id)
         values ($1::uuid, $2::uuid)
         on conflict (user_id, legal_entity_id) do nothing`,
        [subOperatorId, subEntityId],
      );

      await wipeWorkspaceForCleanGate(pool);

      const caA = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F45 Garanti Ana TRY",
          accountType: "bank",
          currency: "TRY",
          openingBalance: 150000,
          openingBalanceAsOf: "2026-11-01",
          bankName: "Garanti BBVA",
          iban: bankAIban,
        },
        actorId,
      );
      bankAId = caA.cashAccountId;

      const caB = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F45 İş Bankası İkinci TRY",
          accountType: "bank",
          currency: "TRY",
          openingBalance: 80000,
          openingBalanceAsOf: "2026-11-01",
          bankName: "Türkiye İş Bankası",
          iban: bankBIban,
        },
        actorId,
      );
      bankBId = caB.cashAccountId;
    });

    afterAll(async () => {
      clearParasutTokenCache();
      if (pool) {
        await pool.end();
      }
    });

    it("CSG-01: V2 faturası üzerine gelen uyumlu Paraşüt & e-Fatura mükerrer satır/fiş üretmez; çelişkili tutar/vade/dövizde Flag, Never Mutate uygular", async () => {
      // Sentetik V2 source_workbooks referansı oluştur (mapping_reviews FK'sı source_workbooks tablosuna bağlıdır)
      const wbRes = await pool.query<{ id: string }>(
        `insert into public.source_workbooks (original_filename, file_sha256, status, imported_by)
         values ('F45_V2_08_FATURALAR.xlsx', repeat('a', 64), 'parsed', $1::uuid)
         returning id::text as id`,
        [actorId],
      );
      const v2WorkbookId = wbRes.rows[0].id;

      const cust = await createCounterparty(
        pool,
        {
          name: "F45 Uyumlu Müşteri A.Ş.",
          partyType: "customer",
          taxNumber: "4510001001",
        },
        actorId,
      );
      const vend = await createCounterparty(
        pool,
        {
          name: "F45 Çelişkili Tedarikçi Ltd.",
          partyType: "vendor",
          taxNumber: "4520002002",
        },
        actorId,
      );

      // 1) Önce V2 08_FATURALAR'dan yüklenmiş iki kesinleşmiş ('open') fatura oluştur
      const salesInv = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F45GIB2026000101",
          partyId: cust.partyId,
          issueDate: "2026-11-05",
          dueDate: "2026-11-25",
          currency: "TRY",
          lines: [
            {
              description: "Endüstriyel Hizmet Kalemi",
              quantity: 1,
              unitPrice: 20000,
              taxRate: 0.2,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: salesInv.invoiceId, status: "open" }, actorId);
      await pool.query(
        `update public.invoices set source_workbook_id = $2::uuid where id = $1::uuid`,
        [salesInv.invoiceId, v2WorkbookId],
      );

      const purchInv = await createInvoice(
        pool,
        {
          direction: "purchase",
          invoiceNo: "F45ALIS202600202",
          partyId: vend.partyId,
          issueDate: "2026-11-06",
          dueDate: "2026-11-30",
          currency: "TRY",
          lines: [
            {
              description: "Hammadde Tedariği",
              quantity: 1,
              unitPrice: 15000,
              taxRate: 0.2,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: purchInv.invoiceId, status: "open" }, actorId);
      await pool.query(
        `update public.invoices set source_workbook_id = $2::uuid where id = $1::uuid`,
        [purchInv.invoiceId, v2WorkbookId],
      );

      await rebuildOrSyncManagementLedger(pool, actorId);
      const beforeJeCountRes = await pool.query<{ n: number }>(
        `select count(*)::int as n
           from public.management_journal_entries
          where source_type = 'invoice' and source_id in ($1::uuid, $2::uuid)`,
        [salesInv.invoiceId, purchInv.invoiceId],
      );
      expect(beforeJeCountRes.rows[0].n).toBe(2);

      // 2) Paraşüt v4 üzerinden:
      //    - F45GIB2026000101 uyumlu (24.000 TRY) -> mevcut faturaya bağlanmalı (0 yeni satır!)
      //    - F45ALIS202600202 çelişkili (19.500 TRY & vade 2026-12-15) -> Flag, Never Mutate!
      //    - F45GIB2026000103 yeni fatura (12.000 TRY) -> aynı koşuda sorunsuz içeri alınmalı!
      const parasutConnId = await createConnection(
        pool,
        {
          integrationKind: "accounting",
          name: "F45 CSG-01 Paraşüt",
          provider: "parasut",
          config: { companyId: "45100" },
        },
        actorId,
      );

      const observedMethods: string[] = [];
      const httpParasut = mockHttpClient((req: HttpRequest): HttpResponse => {
        if (!req.url.endsWith("/oauth/token")) {
          observedMethods.push(req.method ?? "GET");
        }
        if (req.url.endsWith("/oauth/token")) {
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({ access_token: "tok-csg01", expires_in: 7200 }),
          };
        }
        if (req.url.includes("/sales_invoices")) {
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: [
                {
                  id: "ps-inv-101",
                  type: "sales_invoices",
                  attributes: {
                    item_type: "invoice",
                    invoice_no: "f45gib2026000101",
                    issue_date: "2026-11-05",
                    due_date: "2026-11-25",
                    currency: "TRL",
                    net_total: "20000.00",
                    total_vat: "4000.00",
                    gross_total: "24000.00",
                    total_paid: "0.00",
                    remaining: "24000.00",
                    payment_status: "unpaid",
                    updated_at: "2026-11-05T12:00:00Z",
                  },
                  relationships: { contact: { data: { id: "ps-c-1", type: "contacts" } } },
                },
                {
                  id: "ps-inv-103",
                  type: "sales_invoices",
                  attributes: {
                    item_type: "invoice",
                    invoice_no: "F45GIB2026000103",
                    issue_date: "2026-11-07",
                    due_date: "2026-11-27",
                    currency: "TRL",
                    net_total: "10000.00",
                    total_vat: "2000.00",
                    gross_total: "12000.00",
                    total_paid: "0.00",
                    remaining: "12000.00",
                    payment_status: "unpaid",
                    updated_at: "2026-11-07T12:00:00Z",
                  },
                  relationships: { contact: { data: { id: "ps-c-1", type: "contacts" } } },
                },
              ],
              included: [
                {
                  id: "ps-c-1",
                  type: "contacts",
                  attributes: {
                    name: "F45 Uyumlu Müşteri A.Ş.",
                    tax_number: "4510001001",
                    account_type: "customer",
                  },
                },
              ],
              meta: { current_page: 1, total_pages: 1 },
            }),
          };
        }
        if (req.url.includes("/purchase_bills")) {
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: [
                {
                  id: "ps-bill-202",
                  type: "purchase_bills",
                  attributes: {
                    item_type: "bill",
                    invoice_no: "F45ALIS202600202",
                    issue_date: "2026-11-06",
                    due_date: "2026-12-15", // ÇELİŞKİLİ VADE
                    currency: "TRL",
                    net_total: "16250.00",
                    total_vat: "3250.00",
                    gross_total: "19500.00", // ÇELİŞKİLİ TUTAR (mevcut: 18.000)
                    total_paid: "0.00",
                    remaining: "19500.00",
                    payment_status: "unpaid",
                    updated_at: "2026-11-06T14:00:00Z",
                  },
                  relationships: { supplier: { data: { id: "ps-v-2", type: "contacts" } } },
                },
              ],
              included: [
                {
                  id: "ps-v-2",
                  type: "contacts",
                  attributes: {
                    name: "F45 Çelişkili Tedarikçi Ltd.",
                    tax_number: "4520002002",
                    account_type: "supplier",
                  },
                },
              ],
              meta: { current_page: 1, total_pages: 1 },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: {},
          body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
        };
      });

      const psOut = await parasutConnector({
        limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
      }).sync(
        {
          connectionId: parasutConnId,
          config: { companyId: "45100" },
          credential: JSON.stringify({
            companyId: "45100",
            clientId: "cid",
            clientSecret: "csec",
            username: "u@example.invalid",
            password: "pw",
          }),
          http: httpParasut,
          asOfISO: "2026-11-10",
        },
        pool,
        actorId,
      );

      expect(psOut.ok).toBe(true);
      expect(observedMethods.every((m) => m === "GET")).toBe(true);
      expect(psOut.imported).toBe(1); // Yalnız F45GIB2026000103 yeni eklendi
      expect(psOut.conflictCount).toBe(1);
      expect(psOut.warnings?.some((w) => w.includes("Flag, Never Mutate"))).toBe(true);

      // 3) Özel Entegratör UBL-TR üzerinden de aynı F45GIB2026000101 uyumlu ve F45ALIS202600202 döviz çelişkili gelsin
      const einvConnId = await createConnection(
        pool,
        {
          integrationKind: "einvoice",
          name: "F45 CSG-01 FitBulut",
          provider: "fitbulut",
          config: { baseUrl: "https://api.fitbulut.example.invalid/ubl", ownTaxNumber: "9999999999" },
        },
        actorId,
      );

      const ettn101 = "10100000-0000-4000-8000-000000000101";
      const ettn202 = "20200000-0000-4000-8000-000000000202";
      const xml101 = buildSyntheticUblTrXml({
        ettnUuid: ettn101,
        invoiceNo: "F45GIB2026000101",
        issueDate: "2026-11-05",
        dueDate: "2026-11-25",
        supplierVkn: "9999999999",
        supplierName: "MAS Ana Şirket A.Ş.",
        customerVkn: "4510001001",
        customerName: "F45 Uyumlu Müşteri A.Ş.",
        currency: "TRY",
        netAmount: "20000.00",
        taxAmount: "4000.00",
        grossAmount: "24000.00",
      });
      const xml202Conflict = buildSyntheticUblTrXml({
        ettnUuid: ettn202,
        invoiceNo: "F45ALIS202600202",
        issueDate: "2026-11-06",
        dueDate: "2026-11-30",
        supplierVkn: "4520002002",
        supplierName: "F45 Çelişkili Tedarikçi Ltd.",
        customerVkn: "9999999999",
        customerName: "MAS Ana Şirket A.Ş.",
        currency: "USD", // ÇELİŞKİLİ PARA BİRİMİ (mevcut: TRY)
        netAmount: "15000.00",
        taxAmount: "3000.00",
        grossAmount: "18000.00",
      });

      const httpEinv = mockHttpClient(() => ({
        ok: true,
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invoices: [
            { uuid: ettn101, direction: "sales", xml: xml101 },
            { uuid: ettn202, direction: "purchase", xml: xml202Conflict },
          ],
        }),
      }));

      const einvOut = await connectorFor("einvoice", "fitbulut")!.sync(
        {
          connectionId: einvConnId,
          config: { baseUrl: "https://api.fitbulut.example.invalid/ubl", ownTaxNumber: "9999999999" },
          credential: "tok-einv",
          http: httpEinv,
          asOfISO: "2026-11-10",
        },
        pool,
        actorId,
      );
      expect(einvOut.ok).toBe(true);
      expect(einvOut.imported).toBe(0);
      expect(einvOut.conflictCount).toBe(1);

      // Kanıt A: F45GIB2026000101 tek satır kaldı, hem external_key hem ubl_uuid bağlandı, mükerrer yevmiye fişi yok!
      const check101 = await pool.query<{
        id: string;
        external_key: string | null;
        ubl_uuid: string | null;
        gross_amount: string;
      }>(
        `select id::text as id, external_key, ubl_uuid, gross_amount::text as gross_amount
           from public.invoices
          where upper(invoice_no) = 'F45GIB2026000101'`,
      );
      expect(check101.rowCount).toBe(1);
      expect(check101.rows[0].id).toBe(salesInv.invoiceId);
      expect(check101.rows[0].external_key).toBe("parasut:sales_invoices:ps-inv-101");
      expect(check101.rows[0].ubl_uuid).toBe(ettn101);

      await rebuildOrSyncManagementLedger(pool, actorId);
      const afterJe101 = await pool.query<{ n: number }>(
        `select count(*)::int as n
           from public.management_journal_entries
          where source_type = 'invoice' and source_id = $1::uuid`,
        [salesInv.invoiceId],
      );
      expect(afterJe101.rows[0].n).toBe(1);

      // Kanıt B: F45ALIS202600202 ASLA mutasyona uğramadı (18.000 TRY, 2026-11-30) ve uyarılar açıldı!
      const check202 = await pool.query<{
        gross_amount: string;
        currency: string;
        due_date: string;
      }>(
        `select gross_amount::text as gross_amount, currency, to_char(due_date, 'YYYY-MM-DD') as due_date
           from public.invoices
          where id = $1::uuid`,
        [purchInv.invoiceId],
      );
      expect(Number(check202.rows[0].gross_amount)).toBe(18000);
      expect(check202.rows[0].currency).toBe("TRY");
      expect(check202.rows[0].due_date).toBe("2026-11-30");

      const alertRes = await pool.query<{ occurrence_count: number }>(
        `select occurrence_count
           from public.control_alerts
          where check_code = 'cross_source_invoice_conflict'
            and subject_id = $1::uuid
            and status = 'open'`,
        [purchInv.invoiceId],
      );
      expect(alertRes.rowCount).toBe(1);
      expect(alertRes.rows[0].occurrence_count).toBeGreaterThanOrEqual(2);

      const revRes = await pool.query<{ n: number }>(
        `select count(*)::int as n
           from public.mapping_reviews
          where workbook_id = $1::uuid
            and issue_type = 'cross_source_invoice_conflict'
            and status = 'open'`,
        [v2WorkbookId],
      );
      expect(revRes.rows[0].n).toBe(1);
    });

    it("CSG-02: Eşlenmemiş banka hesabı ilk hesaba rastgele yazılmaz; çift yönlü xch:... tekilleştirmesi tek satır bırakır", async () => {
      const beforeCountRes = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.bank_transactions`,
      );
      const beforeCount = beforeCountRes.rows[0].n;

      // 1) Paraşüt'ten eşlenmemiş harici hesap ('ps-unmapped-77') hareketi
      const psConn = await createConnection(
        pool,
        {
          integrationKind: "accounting",
          name: "F45 CSG-02 Paraşüt",
          provider: "parasut",
          config: { companyId: "45200" },
        },
        actorId,
      );
      const psOut = await parasutConnector({
        limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
      }).sync(
        {
          connectionId: psConn,
          config: { companyId: "45200" },
          credential: JSON.stringify({
            companyId: "45200",
            clientId: "cid",
            clientSecret: "csec",
            username: "u@example.invalid",
            password: "pw",
          }),
          http: mockHttpClient((req) => {
            if (req.url.endsWith("/oauth/token")) {
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({ access_token: "tok-csg02", expires_in: 7200 }),
              };
            }
            if (req.url.includes("/transactions")) {
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({
                  data: [
                    {
                      id: "tx-unmapped-77",
                      type: "transactions",
                      attributes: {
                        date: "2026-11-08",
                        amount_in_trl: "9250.00",
                        currency: "TRL",
                        description: "Eşlenmemiş Hesap Tahsilatı",
                        updated_at: "2026-11-08T10:00:00Z",
                      },
                      relationships: {
                        debit_account: { data: { id: "ps-unmapped-77", type: "accounts" } },
                      },
                    },
                  ],
                  included: [],
                  meta: { current_page: 1, total_pages: 1 },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              headers: {},
              body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
            };
          }),
          asOfISO: "2026-11-10",
        },
        pool,
        actorId,
      );
      expect(psOut.ok).toBe(true);
      expect(psOut.unmappedExternalAccounts).toContain("ps-unmapped-77");

      // 2) Generic bankApiConnector ve Turkish Open Banking üzerinden eşlenmemiş IBAN hareketi
      const genBankConn = await createConnection(
        pool,
        {
          integrationKind: "bank_api",
          name: "F45 CSG-02 Generic Bank",
          provider: "testbank",
          config: { baseUrl: "https://api.testbank.example.invalid/tx" },
        },
        actorId,
      );
      const genBankOut = await connectorFor("bank_api", "testbank")!.sync(
        {
          connectionId: genBankConn,
          config: { baseUrl: "https://api.testbank.example.invalid/tx" },
          credential: "tok-bank",
          http: mockHttpClient(() => ({
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({
              transactions: [
                {
                  id: "gen-unmapped-1",
                  date: "2026-11-08",
                  amount: -4200,
                  currency: "TRY",
                  iban: unmappedIban,
                },
                {
                  id: "gen-unmapped-2",
                  date: "2026-11-08",
                  amount: -1500,
                  currency: "TRY",
                  externalAccountId: "ext-bank-unmapped-88",
                },
              ],
            }),
          })),
          asOfISO: "2026-11-10",
        },
        pool,
        actorId,
      );
      expect(genBankOut.ok).toBe(true);
      expect(genBankOut.imported).toBe(0);
      expect(genBankOut.unmappedExternalAccounts).toContain(unmappedIban);
      expect(genBankOut.unmappedExternalAccounts).toContain("ext-bank-unmapped-88");

      const trBankConn = await createConnection(
        pool,
        {
          integrationKind: "bank_api",
          name: "F45 CSG-02 Garanti OpenBanking",
          provider: "garanti",
          config: { baseUrl: "https://ob.garanti.example.invalid/camt" },
        },
        actorId,
      );
      const unmappedCamt = buildSyntheticCamt053Xml({
        iban: unmappedIban,
        currency: "TRY",
        bookingDate: "2026-11-08",
        amountAbs: "7100.00",
        creditDebit: "CRDT",
        ref: "UNMAPREF99",
        counterpartyName: "Bilinmeyen Gönderici",
        remittance: "Eşlenmemiş IBAN Havalesi",
      });
      const trBankOut = await turkishBankConnector("garanti").sync(
        {
          connectionId: trBankConn,
          config: { baseUrl: "https://ob.garanti.example.invalid/camt" },
          credential: "tok-garanti",
          http: mockHttpClient(() => ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/xml" },
            body: unmappedCamt,
          })),
          asOfISO: "2026-11-10",
        },
        pool,
        actorId,
      );
      expect(trBankOut.ok).toBe(true);
      expect(trBankOut.imported).toBe(0);
      expect(trBankOut.unmappedExternalAccounts).toContain(unmappedIban);

      const afterUnmappedCountRes = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.bank_transactions`,
      );
      // Sıfır rastgele ilk hesaba yazım!
      expect(afterUnmappedCountRes.rows[0].n).toBe(beforeCount);

      const unmappedAlertRes = await pool.query<{ n: number }>(
        `select count(*)::int as n
           from public.control_alerts
          where check_code = 'unmapped_external_bank_account' and status = 'open'`,
      );
      expect(unmappedAlertRes.rows[0].n).toBeGreaterThanOrEqual(3);

      // 3) Çift yönlü banka tekilleştirmesi (A: CAMT.053 -> Paraşüt & OpenBanking; B: Paraşüt -> CAMT.053)
      await pool.query(
        `insert into public.integration_account_mappings
           (provider, external_account_id, external_account_name, external_iban, external_currency, cash_account_id, bank_account_id)
         values ('parasut', 'ps-mapped-bankA', 'F45 Garanti Ana TRY', $1, 'TRY', $2::uuid, $2::uuid)
         on conflict (provider, external_account_id) do update
           set cash_account_id = excluded.cash_account_id, bank_account_id = excluded.bank_account_id`,
        [bankAIban, bankAId],
      );

      // Yön A: Önce CAMT.053 dosyası yükle (+45.000 TRY, ref F45XCH001), sonra Paraşüt & Açık Bankacılık API
      const camtOrderA = buildSyntheticCamt053Xml({
        iban: bankAIban,
        currency: "TRY",
        bookingDate: "2026-11-10",
        amountAbs: "45000.00",
        creditDebit: "CRDT",
        ref: "F45XCH001",
        counterpartyName: "Müşteri Havale A",
        remittance: "Fatura Tahsilatı F45XCH001",
      });
      const hybA = await importHybridBankStatement(pool, {
        buf: Buffer.from(camtOrderA, "utf8"),
        filename: "order_a_camt053.xml",
        bankAccountId: bankAId,
        actorId,
      });
      expect(hybA.ok).toBe(true);
      expect(hybA.inserted).toBe(1);

      const obReplayA = await turkishBankConnector("garanti").sync(
        {
          connectionId: trBankConn,
          config: { baseUrl: "https://ob.garanti.example.invalid/camt" },
          credential: "tok-garanti",
          http: mockHttpClient(() => ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/xml" },
            body: camtOrderA,
          })),
          asOfISO: "2026-11-11",
        },
        pool,
        actorId,
      );
      expect(obReplayA.ok).toBe(true);
      expect(obReplayA.imported).toBe(0);

      // Yön B: Önce Paraşüt API (-13.500 TRY, 2026-11-12, ref F45XCH002), sonra CAMT.053 dosyası
      const psOrderB = await parasutConnector({
        limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
      }).sync(
        {
          connectionId: psConn,
          config: { companyId: "45200" },
          credential: JSON.stringify({
            companyId: "45200",
            clientId: "cid",
            clientSecret: "csec",
            username: "u@example.invalid",
            password: "pw",
          }),
          http: mockHttpClient((req) => {
            if (req.url.endsWith("/oauth/token")) {
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({ access_token: "tok-csg02-b", expires_in: 7200 }),
              };
            }
            if (req.url.includes("/transactions")) {
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({
                  data: [
                    {
                      id: "tx-order-a-dup",
                      type: "transactions",
                      attributes: {
                        date: "2026-11-10",
                        amount_in_trl: "45000.00",
                        currency: "TRL",
                        description: "Fatura Tahsilatı F45XCH001",
                        reference_no: "F45XCH001",
                        updated_at: "2026-11-10T15:00:00Z",
                      },
                      relationships: {
                        debit_account: { data: { id: "ps-mapped-bankA", type: "accounts" } },
                      },
                    },
                    {
                      id: "tx-order-b-first",
                      type: "transactions",
                      attributes: {
                        date: "2026-11-12",
                        amount_in_trl: "13500.00",
                        currency: "TRL",
                        description: "Tedarikçi EFT F45XCH002",
                        reference_no: "F45XCH002",
                        updated_at: "2026-11-12T15:00:00Z",
                      },
                      relationships: {
                        credit_account: { data: { id: "ps-mapped-bankA", type: "accounts" } },
                      },
                    },
                  ],
                  included: [],
                  meta: { current_page: 1, total_pages: 1 },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              headers: {},
              body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
            };
          }),
          asOfISO: "2026-11-13",
        },
        pool,
        actorId,
      );
      expect(psOrderB.ok).toBe(true);
      expect(psOrderB.imported).toBe(1); // Yalnız tx-order-b-first yeni, tx-order-a-dup tekilleştirildi!

      const camtOrderB = buildSyntheticCamt053Xml({
        iban: bankAIban,
        currency: "TRY",
        bookingDate: "2026-11-12",
        amountAbs: "13500.00",
        creditDebit: "DBIT",
        ref: "F45XCH002",
        counterpartyName: "Tedarikçi B",
        remittance: "Tedarikçi EFT F45XCH002",
      });
      const hybB = await importHybridBankStatement(pool, {
        buf: Buffer.from(camtOrderB, "utf8"),
        filename: "order_b_camt053.xml",
        bankAccountId: bankAId,
        actorId,
      });
      expect(hybB.ok).toBe(true);
      expect(hybB.inserted).toBe(0);
      expect(hybB.duplicates).toBe(1);

      const expectedHashA = computeCrossChannelDedupeHash({
        bankAccountId: bankAId,
        txnDate: "2026-11-10",
        amount: 45000,
        currency: "TRY",
        reference: "F45XCH001",
      });
      const expectedHashB = computeCrossChannelDedupeHash({
        bankAccountId: bankAId,
        txnDate: "2026-11-12",
        amount: -13500,
        currency: "TRY",
        reference: "F45XCH002",
      });

      const finalBankRows = await pool.query<{
        txn_date: string;
        amount: string;
        cross_channel_dedupe_hash: string | null;
      }>(
        `select to_char(txn_date, 'YYYY-MM-DD') as txn_date,
                amount::text as amount,
                cross_channel_dedupe_hash
           from public.bank_transactions
          where bank_account_id = $1::uuid
          order by txn_date asc`,
        [bankAId],
      );
      expect(finalBankRows.rowCount).toBe(2);
      expect(finalBankRows.rows[0].cross_channel_dedupe_hash).toBe(expectedHashA);
      expect(finalBankRows.rows[1].cross_channel_dedupe_hash).toBe(expectedHashB);

      // Bank B tamamen dokunulmamış olmalı
      const bankBCount = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.bank_transactions where bank_account_id = $1::uuid`,
        [bankBId],
      );
      expect(bankBCount.rows[0].n).toBe(0);
    });

    it("CSG-03: VKN'siz V2 carisi S-10 incelemesinde suggested_party_id olarak önerilir; linked kararında VKN bağlanır ve faturalar kopyasız tek caride toplanır", async () => {
      // VKN'siz mevcut V2 carisi + 1 mevcut V2 faturası
      const v2Party = await createCounterparty(
        pool,
        {
          name: "Anadolu Hassas Metal",
          partyType: "customer",
        },
        actorId,
      );
      const otherWithVkn = await createCounterparty(
        pool,
        {
          name: "Başka VKN'li Şirket A.Ş.",
          partyType: "customer",
          taxNumber: "9998887776",
        },
        actorId,
      );

      const v2ExistingInv = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F45ANADOLU001",
          partyId: v2Party.partyId,
          issueDate: "2026-11-03",
          dueDate: "2026-11-23",
          currency: "TRY",
          lines: [
            {
              description: "Lazer Kesim Hizmeti",
              quantity: 1,
              unitPrice: 30000,
              taxRate: 0.2,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: v2ExistingInv.invoiceId, status: "open" }, actorId);

      // Paraşüt'ten VKN'li ("6120445566") "ANADOLU HASSAS METAL SAN. VE TİC. A.Ş." ve 2 fatura (001 mevcut + 002 yeni)
      const csg03Conn = await createConnection(
        pool,
        {
          integrationKind: "accounting",
          name: "F45 CSG-03 Paraşüt",
          provider: "parasut",
          config: { companyId: "45300" },
        },
        actorId,
      );
      const sync1 = await parasutConnector({
        limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
      }).sync(
        {
          connectionId: csg03Conn,
          config: { companyId: "45300" },
          credential: JSON.stringify({
            companyId: "45300",
            clientId: "cid",
            clientSecret: "csec",
            username: "u@example.invalid",
            password: "pw",
          }),
          http: mockHttpClient((req) => {
            if (req.url.endsWith("/oauth/token")) {
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({ access_token: "tok-csg03", expires_in: 7200 }),
              };
            }
            if (req.url.includes("/sales_invoices")) {
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({
                  data: [
                    {
                      id: "ps-ana-001",
                      type: "sales_invoices",
                      attributes: {
                        item_type: "invoice",
                        invoice_no: "F45ANADOLU001",
                        issue_date: "2026-11-03",
                        due_date: "2026-11-23",
                        currency: "TRL",
                        net_total: "30000.00",
                        total_vat: "6000.00",
                        gross_total: "36000.00",
                        total_paid: "0.00",
                        remaining: "36000.00",
                        payment_status: "unpaid",
                        updated_at: "2026-11-03T11:00:00Z",
                      },
                      relationships: { contact: { data: { id: "ps-c-anadolu", type: "contacts" } } },
                    },
                    {
                      id: "ps-ana-002",
                      type: "sales_invoices",
                      attributes: {
                        item_type: "invoice",
                        invoice_no: "F45ANADOLU002",
                        issue_date: "2026-11-09",
                        due_date: "2026-11-29",
                        currency: "TRL",
                        net_total: "40000.00",
                        total_vat: "8000.00",
                        gross_total: "48000.00",
                        total_paid: "0.00",
                        remaining: "48000.00",
                        payment_status: "unpaid",
                        updated_at: "2026-11-09T11:00:00Z",
                      },
                      relationships: { contact: { data: { id: "ps-c-anadolu", type: "contacts" } } },
                    },
                  ],
                  included: [
                    {
                      id: "ps-c-anadolu",
                      type: "contacts",
                      attributes: {
                        name: "ANADOLU HASSAS METAL SAN. VE TİC. A.Ş.",
                        tax_number: "6120445566",
                        account_type: "customer",
                      },
                    },
                  ],
                  meta: { current_page: 1, total_pages: 1 },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              headers: {},
              body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
            };
          }),
          asOfISO: "2026-11-10",
        },
        pool,
        actorId,
      );
      expect(sync1.ok).toBe(true);
      expect(sync1.imported).toBe(0);
      expect(sync1.stagedParties).toBe(1);

      const stagedRowRes = await pool.query<{
        id: string;
        status: string;
        suggested_party_id: string | null;
      }>(
        `select id::text as id, status, suggested_party_id::text as suggested_party_id
           from public.integration_staged_parties
          where provider = 'parasut' and external_contact_id = 'ps-c-anadolu'`,
      );
      expect(stagedRowRes.rowCount).toBe(1);
      expect(stagedRowRes.rows[0].status).toBe("pending");
      expect(stagedRowRes.rows[0].suggested_party_id).toBe(v2Party.partyId);

      // Negatif kalkan: Farklı VKN'li cariye bağlama denemesi reddedilmeli (Flag, Never Mutate)
      await expect(
        linkStagedPartyWithVknAndReplay(pool, {
          stagedId: stagedRowRes.rows[0].id,
          targetPartyId: otherWithVkn.partyId,
          actorId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Operatör önerilen VKN'siz V2 carisine 'link' kararı verir
      const linked = await linkStagedPartyWithVknAndReplay(pool, {
        stagedId: stagedRowRes.rows[0].id,
        targetPartyId: v2Party.partyId,
        actorId,
      });
      expect(linked.resolvedPartyId).toBe(v2Party.partyId);
      expect(linked.boundTaxNumber).toBe("6120445566");
      expect(linked.replayedUpserted).toBe(1); // F45ANADOLU002 oluşturuldu, F45ANADOLU001 CSG-01 ile bağlandı!
      expect(linked.stillDeferred).toBe(0);

      // VKN profilde bağlı, kopya cari yok, kopya fatura yok!
      const profCheck = await pool.query<{ tax_number: string | null }>(
        `select tax_number from public.counterparty_profiles where party_id = $1::uuid`,
        [v2Party.partyId],
      );
      expect(profCheck.rows[0]?.tax_number).toBe("6120445566");

      const partyCountCheck = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.parties where lower(name) like '%anadolu hassas metal%'`,
      );
      expect(partyCountCheck.rows[0].n).toBe(1);

      const anadoluInvs = await pool.query<{ invoice_no: string; external_key: string | null }>(
        `select invoice_no, external_key
           from public.invoices
          where party_id = $1::uuid
          order by invoice_no asc`,
        [v2Party.partyId],
      );
      expect(anadoluInvs.rowCount).toBe(2);
      expect(anadoluInvs.rows[0].invoice_no).toBe("F45ANADOLU001");
      expect(anadoluInvs.rows[0].external_key).toBe("parasut:sales_invoices:ps-ana-001");
      expect(anadoluInvs.rows[1].invoice_no).toBe("F45ANADOLU002");
      expect(anadoluInvs.rows[1].external_key).toBe("parasut:sales_invoices:ps-ana-002");
    });

    it("CSG-04: İkincil tüzel kişilik (is_default = false) aktifken RESTRICTIVE RLS altında senkronizasyonlar hatasız çalışır ve HQ'ya sızmaz", async () => {
      // İkincil şirkete ait banka hesabı ve cari oluştur
      const subAcctRes = await pool.query<{ id: string }>(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance, legal_entity_id)
         values ('MAS-SUB Akbank TRY', 'bank_account', 'TRY', 60000.00, $1::uuid)
         returning id::text as id`,
        [subEntityId],
      );
      const subBankId = subAcctRes.rows[0].id;
      await pool.query(
        `insert into public.bank_accounts (cash_account_id, bank_name, iban)
         values ($1::uuid, 'Akbank', $2)`,
        [subBankId, subBankIban],
      );

      const subPartyRes = await pool.query<{ id: string }>(
        `insert into public.parties (party_type, name, normalized_name)
         values ('customer', 'MAS-SUB Müşteri A.Ş.', 'mas sub musteri a s')
         returning id::text as id`,
      );
      const subPartyId = subPartyRes.rows[0].id;
      await pool.query(
        `insert into public.counterparty_profiles (party_id, tax_number)
         values ($1::uuid, '4540004004')`,
        [subPartyId],
      );

      const subPsConn = await createConnection(
        pool,
        {
          integrationKind: "accounting",
          name: "F45 SUB Paraşüt",
          provider: "parasut",
          config: { companyId: "45400" },
        },
        actorId,
      );
      const subObConn = await createConnection(
        pool,
        {
          integrationKind: "bank_api",
          name: "F45 SUB Akbank",
          provider: "akbank",
          config: { baseUrl: "https://ob.akbank.example.invalid/camt" },
        },
        actorId,
      );
      const subPosConn = await createConnection(
        pool,
        {
          integrationKind: "bank_api",
          name: "F45 SUB iyzico POS",
          provider: "iyzico",
          config: { cashAccountId: subBankId },
        },
        actorId,
      );

      // Tek bir bağlantı üzerinde RESTRICTIVE RLS (`mas_radar_finance_operator` + `app.current_legal_entity_id = subEntityId`) açarak çalıştır
      const rlsClient = await pool.connect();
      let queue: Promise<unknown> = Promise.resolve();
      const enqueue = <R>(work: () => Promise<R>): Promise<R> => {
        const next = queue.then(work, work);
        queue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      };
      const proxyClient = new Proxy(rlsClient, {
        get(target, prop, receiver) {
          if (prop === "release") return () => undefined;
          if (prop === "query") {
            return (sql: string, params?: unknown[]) =>
              enqueue(() =>
                params !== undefined ? target.query(sql, params) : target.query(sql),
              );
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      }) as PoolClient;
      const subScopedPool = {
        query: (sql: string, params?: unknown[]) =>
          enqueue(() =>
            params !== undefined ? rlsClient.query(sql, params) : rlsClient.query(sql),
          ),
        connect: async () => proxyClient,
      } as unknown as Pool;

      try {
        await rlsClient.query(`select set_config('app.current_user_id', $1, false)`, [subOperatorId]);
        await rlsClient.query(`select set_config('app.current_user_role', 'finance_operator', false)`);
        await rlsClient.query(`select set_config('app.current_legal_entity_id', $1, false)`, [subEntityId]);
        await rlsClient.query(`set role mas_radar_finance_operator`);

        const scopeCheck = await resolveActiveIntegrationEntityScope(proxyClient);
        expect(scopeCheck.legalEntityId).toBe(subEntityId);

        const subPsOut = await parasutConnector({
          limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
        }).sync(
          {
            connectionId: subPsConn,
            config: { companyId: "45400" },
            credential: JSON.stringify({
              companyId: "45400",
              clientId: "cid",
              clientSecret: "csec",
              username: "u@example.invalid",
              password: "pw",
            }),
            http: mockHttpClient((req) => {
              if (req.url.endsWith("/oauth/token")) {
                return {
                  ok: true,
                  status: 200,
                  headers: {},
                  body: JSON.stringify({ access_token: "tok-sub", expires_in: 7200 }),
                };
              }
              if (req.url.includes("/sales_invoices")) {
                return {
                  ok: true,
                  status: 200,
                  headers: {},
                  body: JSON.stringify({
                    data: [
                      {
                        id: "sub-inv-1",
                        type: "sales_invoices",
                        attributes: {
                          item_type: "invoice",
                          invoice_no: "SUB202600001",
                          issue_date: "2026-11-11",
                          due_date: "2026-11-28",
                          currency: "TRL",
                          net_total: "25000.00",
                          total_vat: "5000.00",
                          gross_total: "30000.00",
                          total_paid: "0.00",
                          remaining: "30000.00",
                          payment_status: "unpaid",
                          updated_at: "2026-11-11T10:00:00Z",
                        },
                        relationships: { contact: { data: { id: "sub-c-1", type: "contacts" } } },
                      },
                    ],
                    included: [
                      {
                        id: "sub-c-1",
                        type: "contacts",
                        attributes: {
                          name: "MAS-SUB Müşteri A.Ş.",
                          tax_number: "4540004004",
                          account_type: "customer",
                        },
                      },
                    ],
                    meta: { current_page: 1, total_pages: 1 },
                  }),
                };
              }
              return {
                ok: true,
                status: 200,
                headers: {},
                body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
              };
            }),
            asOfISO: "2026-11-12",
          },
          subScopedPool,
          subOperatorId,
        );
        expect(subPsOut.ok).toBe(true);
        expect(subPsOut.imported).toBe(1);

        const subCamt = buildSyntheticCamt053Xml({
          iban: subBankIban,
          currency: "TRY",
          bookingDate: "2026-11-12",
          amountAbs: "17500.00",
          creditDebit: "CRDT",
          ref: "SUBREF001",
          counterpartyName: "MAS-SUB Müşteri A.Ş.",
          remittance: "Alt Şirket Tahsilatı",
        });
        const subObOut = await turkishBankConnector("akbank").sync(
          {
            connectionId: subObConn,
            config: { baseUrl: "https://ob.akbank.example.invalid/camt" },
            credential: "tok-sub-ob",
            http: mockHttpClient(() => ({
              ok: true,
              status: 200,
              headers: { "content-type": "application/xml" },
              body: subCamt,
            })),
            asOfISO: "2026-11-12",
          },
          subScopedPool,
          subOperatorId,
        );
        expect(subObOut.ok).toBe(true);
        expect(subObOut.imported).toBe(1);

        const posRaw = { id: "sub-pos-1", gross: 10000, net: 9800 };
        const subPosOut = await persistPosSettlementBatches(subScopedPool, {
          provider: "iyzico",
          cashAccountId: null, // Otomatik olarak yalnız subEntityId içindeki tek bankayı seçmeli!
          connectionId: subPosConn,
          asOfISO: "2026-11-12",
          actorId: subOperatorId,
          batches: [
            {
              externalId: "sub-pos-1",
              terminalOrProvider: "iyzico-SUB",
              settlementDate: "2026-11-12",
              valueDate: "2026-11-13",
              currency: "TRY",
              grossAmount: 10000,
              commissionRate: 0.02,
              commissionAmount: 200,
              bsmvAmount: 0,
              netAmount: 9800,
              expectedNetAmount: 9800,
              discrepancyAmount: 0,
              hasDiscrepancy: false,
              payloadSha256: createHash("sha256").update(JSON.stringify(posRaw)).digest("hex"),
              rawRow: posRaw,
            },
          ],
        });
        expect(subPosOut.ok).toBe(true);
        expect(subPosOut.imported).toBe(1);
      } finally {
        await rlsClient.query(`reset role`).catch(() => undefined);
        await rlsClient.query(`select set_config('app.current_legal_entity_id', '', false)`).catch(() => undefined);
        await rlsClient.query(`select set_config('app.current_user_id', '', false)`).catch(() => undefined);
        await rlsClient.query(`select set_config('app.current_user_role', '', false)`).catch(() => undefined);
        rlsClient.release();
      }

      // Kayıtların legal_entity_id kolonu kesin olarak subEntityId olmalı
      const subInvVerify = await pool.query<{ legal_entity_id: string | null }>(
        `select legal_entity_id::text as legal_entity_id from public.invoices where invoice_no = 'SUB202600001'`,
      );
      expect(subInvVerify.rows[0]?.legal_entity_id).toBe(subEntityId);

      const subTxVerify = await pool.query<{ legal_entity_id: string | null }>(
        `select legal_entity_id::text as legal_entity_id from public.bank_transactions where bank_account_id = $1::uuid`,
        [subBankId],
      );
      expect(subTxVerify.rows[0]?.legal_entity_id).toBe(subEntityId);

      // HQ aktifken RESTRICTIVE RLS altında alt şirket faturası 0 görünmeli
      const hqClient = await pool.connect();
      try {
        await hqClient.query("begin");
        await hqClient.query(
          `insert into public.user_legal_entities (user_id, legal_entity_id)
           values ($1::uuid, $2::uuid)
           on conflict (user_id, legal_entity_id) do nothing`,
          [approverUserId, hqEntityId],
        );
        await hqClient.query(`select set_config('app.current_user_id', $1, true)`, [approverUserId]);
        await hqClient.query(`select set_config('app.current_user_role', 'finance_manager', true)`);
        await hqClient.query(`select set_config('app.current_legal_entity_id', $1, true)`, [hqEntityId]);
        await hqClient.query(`set local role mas_radar_finance_manager`);

        const leakRes = await hqClient.query<{ n: number }>(
          `select count(*)::int as n from public.invoices where invoice_no = 'SUB202600001'`,
        );
        expect(leakRes.rows[0].n).toBe(0);
        await hqClient.query("rollback");
      } finally {
        hqClient.release();
      }
    });

    it(
      "CSG-05: TCMB ham XML payload_sha256 kasaya idempotent yazılır, source_ref & audit_logs'a işlenir ve canlı today.xml kontrollü yoklanır",
      async () => {
      const bulletinXml = buildSyntheticTcmbBulletinXml({
        tarihDdMmYyyy: "18.11.2026",
        usdSelling: "34.6500",
        eurSelling: "37.4200",
      });
      const expectedSha256 = createHash("sha256").update(bulletinXml, "utf8").digest("hex");
      expect(computeTcmbPayloadSha256(bulletinXml)).toBe(expectedSha256);
      expect(expectedSha256).toMatch(/^[0-9a-f]{64}$/);

      const tcmbConnId = await createConnection(
        pool,
        {
          integrationKind: "fx_rate",
          name: "F45 CSG-05 TCMB Bülteni",
          provider: "tcmb",
          config: { url: "https://www.tcmb.gov.tr/kurlar/today.xml" },
        },
        actorId,
      );

      // 1) İlk çekim
      const fxOut1 = await connectorFor("fx_rate", "tcmb")!.sync(
        {
          connectionId: tcmbConnId,
          config: { url: "https://www.tcmb.gov.tr/kurlar/today.xml" },
          credential: null,
          http: mockHttpClient(() => ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/xml" },
            body: bulletinXml,
          })),
          asOfISO: "2026-11-18",
        },
        pool,
        actorId,
      );
      expect(fxOut1.ok).toBe(true);
      expect(fxOut1.imported).toBe(2);

      // 2) Aynı bültenin ikinci çekimi -> ON CONFLICT (resource_type, external_id, payload_sha256) DO NOTHING
      const fxOut2 = await connectorFor("fx_rate", "tcmb")!.sync(
        {
          connectionId: tcmbConnId,
          config: { url: "https://www.tcmb.gov.tr/kurlar/today.xml" },
          credential: null,
          http: mockHttpClient(() => ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/xml" },
            body: bulletinXml,
          })),
          asOfISO: "2026-11-18",
        },
        pool,
        actorId,
      );
      expect(fxOut2.ok).toBe(true);
      expect(fxOut2.imported).toBe(0);
      expect(fxOut2.skipped).toBe(2);

      const rawVaultRes = await pool.query<{
        external_id: string;
        payload_sha256: string;
        provider: string | null;
      }>(
        `select external_id, payload_sha256, payload_json->>'provider' as provider
           from public.integration_raw_payloads
          where resource_type = 'tcmb_bulletin' and external_id = '2026-11-18'`,
      );
      expect(rawVaultRes.rowCount).toBe(1);
      expect(rawVaultRes.rows[0].payload_sha256).toBe(expectedSha256);
      expect(rawVaultRes.rows[0].provider).toBe("tcmb");

      const snapRefRes = await pool.query<{ source_ref: string | null }>(
        `select source_ref
           from public.fx_rate_snapshots
          where source = 'tcmb' and rate_date = '2026-11-18'::date and base_currency = 'USD'`,
      );
      expect(snapRefRes.rows[0]?.source_ref).toContain(`sha256=${expectedSha256}`);

      const auditRefRes = await pool.query<{ sha: string | null }>(
        `select after_data->>'payloadSha256' as sha
           from public.audit_logs
          where action = 'import_fx_rates'
          order by created_at desc
          limit 1`,
      );
      expect(auditRefRes.rows[0]?.sha).toBe(expectedSha256);

      // 3) Kamuya açık https://www.tcmb.gov.tr/kurlar/today.xml kontrollü canlı yoklama
      await pool.query(
        `insert into public.fx_positions (currency, amount, position_kind, as_of_date, entry_rate, is_active)
         values ('USD', 1000.00, 'receivable', '2026-11-18'::date, 34.0000, true)`,
      );

      const liveProbe = await tcmbProvider("https://www.tcmb.gov.tr/kurlar/today.xml").fetchRates(
        "2026-11-19",
      );
      if (liveProbe.ok) {
        expect(liveProbe.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(liveProbe.rawXml).toContain("<Tarih_Date");
        const liveImport = await importRates(
          pool,
          {
            source: "tcmb",
            fetchRates: async () => liveProbe,
          },
          liveProbe.bulletinDate ?? "2026-11-19",
          actorId,
        );
        expect(liveImport.ok).toBe(true);
        const expAfterLive = await loadExposureSummary(pool, liveProbe.bulletinDate ?? "2026-11-19");
        const usdExp = expAfterLive.find((x) => x.currency === "USD");
        expect(usdExp?.positionsWithoutRate).toBe(0);
        expect(usdExp?.netValueTry).not.toBeNull();
      } else {
        // Ağ kısıtlıysa dahi kontrolsüz istisna fırlamaz ve deterministik kur yansıtması doğrulanır
        expect(typeof liveProbe.error).toBe("string");
        expect((liveProbe.error ?? "").length).toBeGreaterThan(3);
        const expDeterministic = await loadExposureSummary(pool, "2026-11-18");
        const usdExp = expDeterministic.find((x) => x.currency === "USD");
        expect(usdExp?.positionsWithoutRate).toBe(0);
        expect(usdExp?.netValueTry).toBe(34650);
      }

      // 4) /data/integrations SSR HTML doğrulaması (TCMB SHA-256 kartı, Manuel Yedek Yollar ve Guard Paneli)
      const html = renderToStaticMarkup(await DataIntegrationsPage({ searchParams: Promise.resolve({}) }));
      expect(html).toContain('data-testid="tcmb-bulletin-sha256-card"');
      expect(html).toContain('data-testid="integrations-manual-fallback-banner"');
      expect(html).toContain('data-testid="integrations-guard-alerts-panel"');
      expect(html).toContain("/data/imports/v2");
      expect(html).toContain("/finance/fx");
      },
      30_000,
    );

    it("Kısmi Sync (2. sayfa kesintisi), Timeout/Bozuk Payload ve G11 (Worker kesintisi + 429 + eski snapshot + tek sonuç kurtarma) kanıtı", async () => {
      const g11Cust = await createCounterparty(
        pool,
        {
          name: "F45 G11 Kurtarma Müşteri A.Ş.",
          partyType: "customer",
          taxNumber: "4560006006",
        },
        actorId,
      );
      expect(g11Cust.partyId).toMatch(/^[0-9a-f-]{36}$/i);

      // 1) Eski 13H dondurulmuş snapshot üret (G11'de entegrasyon hata verirken eski snapshot yaşının göründüğünü kanıtlamak için)
      const oldSnap = await freezeWeekly13wSnapshot(pool, {
        asOfDate: "2026-11-09",
        currency: "TRY",
        actor: actorId,
      });
      const snaps = await listFrozen13wSnapshots(pool, "TRY");
      expect(snaps.some((s) => s.id === oldSnap.snapshotId)).toBe(true);

      // 2) Kimlik bilgisi olmayan Paraşüt bağlantısı runSyncJob çağrısında kalıcı (permanent) ve 0 ağ çağrısıyla hata kaydeder
      const noCredConnId = await createConnection(
        pool,
        {
          integrationKind: "accounting",
          name: "F45 Kimliksiz Paraşüt",
          provider: "parasut",
          credentialEnvVar: "PARASUT_NON_EXISTENT_SECRET_F45",
          config: { companyId: "45999" },
        },
        actorId,
      );
      await pool.query(
        `update public.integration_connections set status = 'enabled' where id = $1::uuid`,
        [noCredConnId],
      );
      const noCredEnq = await enqueueSync(pool, noCredConnId, actorId, "2026-11-20");
      expect(noCredEnq?.created).toBe(true);
      const noCredClaimed = await claimNextJob(pool, ["accounting_sync"], actorId);
      expect(noCredClaimed?.id).toBe(noCredEnq?.jobId);

      let networkCallsOnMissingCred = 0;
      const noCredOut = await runSyncJob(
        pool,
        noCredClaimed!,
        mockHttpClient(() => {
          networkCallsOnMissingCred += 1;
          throw new Error("Kimliksiz bağlantıda ağa çıkılmamalı");
        }),
        actorId,
      );
      expect(noCredOut.ok).toBe(false);
      expect(noCredOut.permanent).toBe(true);
      expect(networkCallsOnMissingCred).toBe(0);

      // 3) 2 Sayfalık Kısmi Sync (Sayfa 1 başarılı, Sayfa 2 HTTP 504 / timeout -> status = 'partial', watermark_to = NULL!)
      const partialConnId = await createConnection(
        pool,
        {
          integrationKind: "accounting",
          name: "F45 Partial Sync Paraşüt",
          provider: "parasut",
          config: { companyId: "45600" },
        },
        actorId,
      );
      let failPage2 = true;
      const partialHttp = mockHttpClient((req) => {
        if (req.url.endsWith("/oauth/token")) {
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({ access_token: "tok-part", expires_in: 7200 }),
          };
        }
        if (req.url.includes("/sales_invoices")) {
          if (req.url.includes("page%5Bnumber%5D=2") || req.url.includes("page[number]=2")) {
            if (failPage2) {
              return {
                ok: false,
                status: 504,
                headers: {},
                body: "",
                error: "İstek zaman aşımına uğradı (sayfa 2)",
              };
            }
            return {
              ok: true,
              status: 200,
              headers: {},
              body: JSON.stringify({
                data: [
                  {
                    id: "ps-part-2",
                    type: "sales_invoices",
                    attributes: {
                      item_type: "invoice",
                      invoice_no: "F45PART002",
                      issue_date: "2026-11-15",
                      due_date: "2026-11-30",
                      currency: "TRL",
                      net_total: "5000.00",
                      total_vat: "1000.00",
                      gross_total: "6000.00",
                      total_paid: "0.00",
                      remaining: "6000.00",
                      payment_status: "unpaid",
                      updated_at: "2026-11-15T11:00:00Z",
                    },
                    relationships: { contact: { data: { id: "c-g11", type: "contacts" } } },
                  },
                ],
                included: [
                  {
                    id: "c-g11",
                    type: "contacts",
                    attributes: {
                      name: "F45 G11 Kurtarma Müşteri A.Ş.",
                      tax_number: "4560006006",
                      account_type: "customer",
                    },
                  },
                ],
                meta: { current_page: 2, total_pages: 2 },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: [
                {
                  id: "ps-part-1",
                  type: "sales_invoices",
                  attributes: {
                    item_type: "invoice",
                    invoice_no: "F45PART001",
                    issue_date: "2026-11-15",
                    due_date: "2026-11-29",
                    currency: "TRL",
                    net_total: "4000.00",
                    total_vat: "800.00",
                    gross_total: "4800.00",
                    total_paid: "0.00",
                    remaining: "4800.00",
                    payment_status: "unpaid",
                    updated_at: "2026-11-15T10:00:00Z",
                  },
                  relationships: { contact: { data: { id: "c-g11", type: "contacts" } } },
                },
              ],
              included: [
                {
                  id: "c-g11",
                  type: "contacts",
                  attributes: {
                    name: "F45 G11 Kurtarma Müşteri A.Ş.",
                    tax_number: "4560006006",
                    account_type: "customer",
                  },
                },
              ],
              meta: { current_page: 1, total_pages: 2 },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: {},
          body: JSON.stringify({ data: [], included: [], meta: { current_page: 1, total_pages: 1 } }),
        };
      });

      const partAttempt1 = await parasutConnector({
        limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
      }).sync(
        {
          connectionId: partialConnId,
          config: { companyId: "45600" },
          credential: JSON.stringify({
            companyId: "45600",
            clientId: "cid",
            clientSecret: "csec",
            username: "u@example.invalid",
            password: "pw",
          }),
          http: partialHttp,
          asOfISO: "2026-11-16",
        },
        pool,
        actorId,
      );
      expect(partAttempt1.ok).toBe(false);
      expect(partAttempt1.partial).toBe(true);

      const partialRunRow = await pool.query<{ status: string; watermark_to: string | null }>(
        `select status, watermark_to::text as watermark_to
           from public.integration_sync_runs
          where id = $1::uuid`,
        [partAttempt1.syncRunId],
      );
      expect(partialRunRow.rows[0].status).toBe("partial");
      expect(partialRunRow.rows[0].watermark_to).toBeNull(); // Cursor ASLA ilerlemedi!

      const zeroPartialInv = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.invoices where invoice_no in ('F45PART001', 'F45PART002')`,
      );
      expect(zeroPartialInv.rows[0].n).toBe(0);

      // Sayfa 2 düzeldiğinde her iki sayfa eksiksiz ve 0 mükerrer ile yazılır, watermark_to ilerler
      failPage2 = false;
      const partAttempt2 = await parasutConnector({
        limiterOptions: { maxRequestsPerWindow: 100, windowMs: 10 },
      }).sync(
        {
          connectionId: partialConnId,
          config: { companyId: "45600" },
          credential: JSON.stringify({
            companyId: "45600",
            clientId: "cid",
            clientSecret: "csec",
            username: "u@example.invalid",
            password: "pw",
          }),
          http: partialHttp,
          asOfISO: "2026-11-16",
        },
        pool,
        actorId,
      );
      expect(partAttempt2.ok).toBe(true);
      expect(partAttempt2.imported).toBe(2);

      const fullRunRow = await pool.query<{ status: string; watermark_to: string | null }>(
        `select status, to_char(watermark_to at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as watermark_to
           from public.integration_sync_runs
          where id = $1::uuid`,
        [partAttempt2.syncRunId],
      );
      expect(fullRunRow.rows[0].status).toBe("succeeded");
      expect(fullRunRow.rows[0].watermark_to).toBe("2026-11-15T11:00:00Z");

      // 4) G11 Uçtan Uca Kabul Vakası:
      //    Enqueue -> Worker 1 çöküşü (heartbeat aşımı -> reapStaleRunningJobs) ->
      //    Worker 2 sağlayıcı HTTP 429 fırtınası (status = 'error', eski tazelik görünür) ->
      //    requeueDueFailures -> Worker 3 kurtarma (status = 'error' -> 'enabled', TEK İŞ SONUCU!)
      process.env.EINVOICE_F45_TEST_TOKEN = "synthetic-g11-token";
      try {
        const g11ConnId = await createConnection(
          pool,
          {
            integrationKind: "einvoice",
            name: "F45 G11 İzibiz Hattı",
            provider: "izibiz",
            credentialEnvVar: "EINVOICE_F45_TEST_TOKEN",
            config: { baseUrl: "https://api.izibiz.example.invalid/ubl", ownTaxNumber: "9999999999" },
          },
          actorId,
        );
        await pool.query(
          `update public.integration_connections set status = 'enabled' where id = $1::uuid`,
          [g11ConnId],
        );

        const enq1 = await enqueueSync(pool, g11ConnId, actorId, "2026-11-20");
        expect(enq1?.created).toBe(true);
        const enqDup = await enqueueSync(pool, g11ConnId, actorId, "2026-11-20");
        expect(enqDup?.created).toBe(false);
        expect(enqDup?.jobId).toBe(enq1?.jobId);

        // Worker 1 işi alır ve çöker (started_at 45 dk geriye çekilir)
        const worker1Claim = await claimNextJob(pool, ["einvoice_sync"], actorId);
        expect(worker1Claim?.id).toBe(enq1?.jobId);
        await pool.query(
          `update public.background_jobs
              set started_at = now() - interval '45 minutes',
                  heartbeat_at = now() - interval '45 minutes'
            where id = $1::uuid`,
          [worker1Claim!.id],
        );
        const reaped = await reapStaleRunningJobs(pool, 30, actorId);
        expect(reaped).toBe(1);

        // Worker 2 işi alır fakat sağlayıcı 429 Rate Limit döndürür
        const worker2Claim = await claimNextJob(pool, ["einvoice_sync"], actorId);
        expect(worker2Claim?.id).toBe(enq1?.jobId);
        const out429 = await runSyncJob(
          pool,
          worker2Claim!,
          mockHttpClient(() => ({
            ok: false,
            status: 429,
            headers: { "retry-after": "2" },
            body: "Too Many Requests",
          })),
          actorId,
        );
        expect(out429.ok).toBe(false);

        const connDuringOutage = (await listConnections(pool)).find((c) => c.id === g11ConnId)!;
        expect(connDuringOutage.status).toBe("error");
        expect(formatIntegrationFreshness(connDuringOutage).ageLabel).toBe(
          "Henüz senkronize edilmedi",
        );

        // Backoff süresi dolar -> requeueDueFailures işi tekrar 'queued' yapar -> Worker 3 başarıyla tamamlar!
        await pool.query(
          `update public.background_jobs set next_run_at = now() - interval '1 second' where id = $1::uuid`,
          [enq1!.jobId],
        );
        const requeued = await requeueDueFailures(pool);
        expect(requeued).toBe(1);

        const worker3Claim = await claimNextJob(pool, ["einvoice_sync"], actorId);
        expect(worker3Claim?.id).toBe(enq1?.jobId);

        const g11Ettn = "61100000-0000-4000-8000-000000000611";
        const g11Xml = buildSyntheticUblTrXml({
          ettnUuid: g11Ettn,
          invoiceNo: "F45G11REC001",
          issueDate: "2026-11-18",
          dueDate: "2026-12-02",
          supplierVkn: "9999999999",
          supplierName: "MAS Ana Şirket A.Ş.",
          customerVkn: "4560006006",
          customerName: "F45 G11 Kurtarma Müşteri A.Ş.",
          currency: "TRY",
          netAmount: "10000.00",
          taxAmount: "2000.00",
          grossAmount: "12000.00",
        });

        const g11HealthyHttp = mockHttpClient(() => ({
          ok: true,
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            invoices: [{ uuid: g11Ettn, direction: "sales", xml: g11Xml }],
          }),
        }));

        const outRecovered = await runSyncJob(pool, worker3Claim!, g11HealthyHttp, actorId);
        expect(outRecovered.ok).toBe(true);
        expect(outRecovered.imported).toBe(1);

        // Bağlantı 'error' -> 'enabled' durumuna temiz geçti (23514 ihlali yok!) ve iş 'succeeded' oldu
        const connAfterRecovery = (await listConnections(pool)).find((c) => c.id === g11ConnId)!;
        expect(connAfterRecovery.status).toBe("enabled");
        expect(connAfterRecovery.lastError).toBeNull();
        expect(connAfterRecovery.lastSuccessAt).not.toBeNull();

        const finalJob = await loadJobWithResult(pool, enq1!.jobId);
        expect(finalJob?.status).toBe("succeeded");

        // İdempotent tekrar çalıştırma -> 0 yeni kayıt, TEK İŞ SONUCU!
        const replayAgain = await connectorFor("einvoice", "izibiz")!.sync(
          {
            connectionId: g11ConnId,
            config: { baseUrl: "https://api.izibiz.example.invalid/ubl", ownTaxNumber: "9999999999" },
            credential: "tok-izibiz",
            http: g11HealthyHttp,
            asOfISO: "2026-11-20",
          },
          pool,
          actorId,
        );
        expect(replayAgain.ok).toBe(true);
        expect(replayAgain.imported).toBe(0);

        const g11InvCount = await pool.query<{ n: number }>(
          `select count(*)::int as n from public.invoices where ubl_uuid = $1`,
          [g11Ettn],
        );
        expect(g11InvCount.rows[0].n).toBe(1);
      } finally {
        delete process.env.EINVOICE_F45_TEST_TOKEN;
      }
    });

    it("FAZ F4 KAPISI (QA-CFO-F4): F4.1 13H ↔ F4.2 Aylık ↔ F4.3 Yönetim Defteri ↔ F4.4 SMMM & 4 Yönlü ↔ FIN-03 çapraz mutabakatı 0 kuruş sapma ile doğrulanır", async () => {
      // İzole, tertemiz bir kesim veri setiyle tüm F4 motorlarını saf BigInt kuruş oracle'ı karşısında denetle
      await wipeWorkspaceForCleanGate(pool);

      const cutoffDate = "2026-11-09"; // Pazartesi (Hafta 1: 2026-11-09..2026-11-15, tamamı 2026-11 ayı içinde)
      const gateIban = computeSyntheticTurkishIban("00062", "0000044000000001");

      // 1) Doğrulanmış banka açılışı (FIN-03: 200.000,00 TRY -> TDHP 102 Borç / 500.99 Alacak)
      const gateBank = await upsertCashOrBankAccountWithOpeningBalance(
        pool,
        {
          name: "F4 Kapı Ana Banka TRY",
          accountType: "bank",
          currency: "TRY",
          openingBalance: 200000,
          openingBalanceDate: "2026-11-01",
          bankName: "Garanti BBVA",
          iban: gateIban,
        },
        actorId,
      );

      const gateCust = await createCounterparty(
        pool,
        {
          name: "F4 Kapı Müşteri A.Ş.",
          partyType: "customer",
          taxNumber: "4400000001",
        },
        actorId,
      );
      const gateVend = await createCounterparty(
        pool,
        {
          name: "F4 Kapı Tedarikçi Ltd.",
          partyType: "vendor",
          taxNumber: "4400000002",
        },
        actorId,
      );

      // 2) Satış Faturası #1 (60.000 TRY brüt = 50.000 net + 10.000 KDV, vade 2026-11-18) +
      //    2026-11-04 tarihli +50.000 TRY CAMT.053 banka tahsilatı ve fatura tahsisatı (kalan açık AR = 10.000 TRY)
      const sales1 = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F4GATE-SATIS-001",
          partyId: gateCust.partyId,
          issueDate: "2026-11-02",
          dueDate: "2026-11-18",
          currency: "TRY",
          lines: [
            {
              description: "Endüstriyel Üretim Teslimi",
              quantity: 1,
              unitPrice: 50000,
              taxRate: 0.2,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: sales1.invoiceId, status: "open" }, actorId);

      const gateCamt = buildSyntheticCamt053Xml({
        iban: gateIban,
        currency: "TRY",
        bookingDate: "2026-11-04",
        amountAbs: "50000.00",
        creditDebit: "CRDT",
        ref: "F4GATE-TAHSIL-001",
        counterpartyName: "F4 Kapı Müşteri A.Ş.",
        remittance: "F4GATE-SATIS-001 kısmi tahsilat",
      });
      const gateHyb = await importHybridBankStatement(pool, {
        buf: Buffer.from(gateCamt, "utf8"),
        filename: "f4_gate_nov_camt053.xml",
        bankAccountId: gateBank.cashAccountId,
        actorId,
      });
      expect(gateHyb.ok).toBe(true);
      expect(gateHyb.inserted).toBe(1);

      const gateBankTxRes = await pool.query<{ id: string }>(
        `select id::text as id
           from public.bank_transactions
          where bank_account_id = $1::uuid and txn_date = '2026-11-04'::date
          limit 1`,
        [gateBank.cashAccountId],
      );
      const gateBankTxId = gateBankTxRes.rows[0].id;

      await allocateToInvoice(
        pool,
        {
          invoiceId: sales1.invoiceId,
          sourceTable: "bank_transactions",
          sourceId: gateBankTxId,
          amount: 50000,
          allocatedOn: "2026-11-04",
        },
        actorId,
      );

      // 3) Alış Faturası #1 (36.000 TRY brüt = 30.000 net + 6.000 KDV, vade 2026-11-20 -> açık AP = 36.000 TRY)
      const purch1 = await createInvoice(
        pool,
        {
          direction: "purchase",
          invoiceNo: "F4GATE-ALIS-001",
          partyId: gateVend.partyId,
          issueDate: "2026-11-05",
          dueDate: "2026-11-20",
          currency: "TRY",
          lines: [
            {
              description: "Operasyonel Hizmet Alımı",
              quantity: 1,
              unitPrice: 30000,
              taxRate: 0.2,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: purch1.invoiceId, status: "open" }, actorId);

      // 4) Kur yokken girilen 1.000 USD satış faturası -> provisional_fx -> TCMB 34,5000 kuru sonrası posted!
      const usdSales = await createInvoice(
        pool,
        {
          direction: "sales",
          invoiceNo: "F4GATE-USD-001",
          partyId: gateCust.partyId,
          issueDate: "2026-11-06",
          dueDate: "2026-11-24",
          currency: "USD",
          lines: [
            {
              description: "İhracat Mühendislik Hizmeti",
              quantity: 1,
              unitPrice: 1000,
              taxRate: 0,
            },
          ],
        },
        actorId,
      );
      await changeInvoiceStatus(pool, { invoiceId: usdSales.invoiceId, status: "open" }, actorId);

      await rebuildOrSyncManagementLedger(pool, actorId);

      // TCMB kuru gelmeden önce USD faturası 'provisional_fx' durumunda olmalı (BLANK ≠ ZERO: asla 1:1 çevrilmez!)
      const provBeforeRes = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.management_journal_entries where status = 'provisional_fx'`,
      );
      expect(provBeforeRes.rows[0].n).toBe(1);

      // TCMB bülten kurunu (USD = 34.5000 TRY) CSG-05 importRates üzerinden yükle ve provisional_fx fişini değerle
      const fxGateRes = await importRates(
        pool,
        mockRateProvider(
          [
            {
              baseCurrency: "USD",
              unit: 1,
              rate: 34.5,
              forexBuying: 34.4,
              forexSelling: 34.5,
              banknoteBuying: null,
              banknoteSelling: null,
            },
            {
              baseCurrency: "EUR",
              unit: 1,
              rate: 37.2,
              forexBuying: 37.1,
              forexSelling: 37.2,
              banknoteBuying: null,
              banknoteSelling: null,
            },
          ],
          {
            bulletinDate: "2026-11-06",
            rawXml: buildSyntheticTcmbBulletinXml({
              tarihDdMmYyyy: "06.11.2026",
              usdSelling: "34.5000",
              eurSelling: "37.2000",
            }),
          },
        ),
        "2026-11-06",
        actorId,
      );
      expect(fxGateRes.ok).toBe(true);
      expect(fxGateRes.revaluedCount).toBe(1);

      // İkinci kez çağrıldığında zaten 'posted' olduğundan ek yeniden değerleme 0 olmalıdır (idempotensi)
      const revalRes = await revalueProvisionalFxEntries(pool, actorId);
      expect(revalRes.revaluedCount).toBe(0);

      const provAfterRes = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.management_journal_entries where status = 'provisional_fx'`,
      );
      expect(provAfterRes.rows[0].n).toBe(0);

      // ── BAĞIMSIZ SAF BIGINT KURUŞ ORACLE HESAPLAMALARI (SIFIR `src/lib/**` BAĞIMLILIĞI) ──
      const oraOpeningBankKurus = oraParseToKurus("200000.00"); // 20.000.000 kuruş
      const oraCollectedNovKurus = oraParseToKurus("50000.00"); // 5.000.000 kuruş
      const oraAvailableCashAtCutoffKurus = oraOpeningBankKurus + oraCollectedNovKurus; // 250.000,00 TRY = 25.000.000 kuruş
      const oraOpenTryArKurus = oraParseToKurus("60000.00") - oraCollectedNovKurus; // 10.000,00 TRY = 1.000.000 kuruş
      const oraOpenTryApKurus = oraParseToKurus("36000.00"); // 36.000,00 TRY = 3.600.000 kuruş
      const oraOpenUsdArTryKurus = oraMulCentsByRate4HalfUp(
        oraParseToKurus("1000.00"),
        oraParseRateScaled4("34.5000"),
      ); // 34.500,00 TRY = 3.450.000 kuruş

      // ── KAPI KONTROL 1: F4.1 13 Haftalık Nakit Tahmini & Konsolide Çoklu Para Birimi ──
      const f13Try = await buildAutoSeeded13WeekForecast(pool, {
        asOfDate: cutoffDate,
        currency: "TRY",
      });
      expect(f13Try.unknownOpeningCount).toBe(0);
      expect(oraParseToKurus(f13Try.openingCash!)).toBe(oraAvailableCashAtCutoffKurus);

      const weekInflowsKurus = f13Try.weeks.map((w) => oraParseToKurus(w.inflow));
      const weekOutflowsKurus = f13Try.weeks.map((w) => oraParseToKurus(w.outflow));
      const ora13Chain = oraRoll13WeeksKurus(
        oraAvailableCashAtCutoffKurus,
        weekInflowsKurus,
        weekOutflowsKurus,
      );

      for (let i = 0; i < 13; i += 1) {
        const wActual = f13Try.weeks[i];
        const wOra = ora13Chain[i];
        expect(oraParseToKurus(wActual.openingBalance!)).toBe(wOra.openingKurus);
        expect(oraParseToKurus(wActual.netFlow)).toBe(wOra.netKurus);
        expect(oraParseToKurus(wActual.closingBalance!)).toBe(wOra.closingKurus);
        if (i + 1 < 13) {
          expect(oraParseToKurus(f13Try.weeks[i + 1].openingBalance!)).toBe(
            oraParseToKurus(wActual.closingBalance!),
          );
        }
      }
      expect(oraParseToKurus(f13Try.endingCash!)).toBe(ora13Chain[12].closingKurus);

      // Açık TRY AR (10.000) ve açık TRY AP (36.000) tam olarak 1 kez 13 haftalık akışta yer almalı
      const seededArTotalKurus = f13Try.weeks
        .flatMap((w) => w.lines)
        .filter((l) => l.sourceEntityTable === "invoices" && l.direction === "inflow")
        .reduce((acc, l) => acc + oraParseToKurus(l.amount), BI_0);
      const seededApTotalKurus = f13Try.weeks
        .flatMap((w) => w.lines)
        .filter((l) => l.sourceEntityTable === "invoices" && l.direction === "outflow")
        .reduce((acc, l) => acc + oraParseToKurus(l.amount), BI_0);
      expect(seededArTotalKurus).toBe(oraOpenTryArKurus);
      expect(seededApTotalKurus).toBe(oraOpenTryApKurus);

      const f13Cons = await buildConsolidated13WeekForecast(pool, {
        asOfDate: cutoffDate,
      });
      expect(f13Cons.scopeComplete).toBe(true);
      expect(f13Cons.missingFxCurrencies).toEqual([]);
      expect(oraParseToKurus(f13Cons.forecast.totalInflow)).toBe(
        oraParseToKurus(f13Try.totalInflow) + oraOpenUsdArTryKurus,
      );

      // ── KAPI KONTROL 2: F4.2 Aylık Nakit Akışı & Ortak Ay (2026-11) Tekil Sayım Tutarlılığı ──
      const hybMonths = await loadHybridCashMonths(pool, cutoffDate);
      expect(hybMonths.hasUnknownOpeningBalances).toBe(false);
      expect(oraParseToKurus(hybMonths.openingBalance!)).toBe(oraOpeningBankKurus);

      const novMonth = hybMonths.months.find((m) => m.ym === "2026-11")!;
      expect(novMonth).toBeDefined();
      expect(oraParseToKurus(novMonth.opening!)).toBe(oraOpeningBankKurus);
      expect(oraParseToKurus(novMonth.actualInflow)).toBe(oraCollectedNovKurus);

      const novDetail = await loadHybridMonthDetail(pool, "2026-11", cutoffDate);
      expect(novDetail).not.toBeNull();
      expect(oraParseToKurus(novDetail!.opening!)).toBe(oraOpeningBankKurus);
      expect(oraParseToKurus(novDetail!.closing!)).toBe(
        oraParseToKurus(novDetail!.opening!) + oraParseToKurus(novDetail!.delta!),
      );
      // 50.000 TRY banka tahsilatı novDetail.liveLines içinde tek kez yer alır (çift sayım yok!)
      const novActualBankLines = novDetail!.liveLines.filter((l) => l.origin === "bank_actual");
      expect(novActualBankLines.length).toBe(1);
      expect(oraParseToKurus(novActualBankLines[0].amountSigned)).toBe(oraCollectedNovKurus);

      // ── KAPI KONTROL 3: F4.3 Yönetim Defteri Çift Taraflı Mizan & Bağımsız SQL/BigInt Mutabakatı ──
      const ledgerOverview = await loadManagementLedgerOverview(pool);
      expect(oraParseToKurus(ledgerOverview.totalDebitTry)).toBe(
        oraParseToKurus(ledgerOverview.totalCreditTry),
      );

      const sqlLedgerLines = await pool.query<{
        code: string;
        debit_try: string;
        credit_try: string;
      }>(
        `select ma.code,
                coalesce(sum(jl.debit_try), 0)::numeric(18,2)::text as debit_try,
                coalesce(sum(jl.credit_try), 0)::numeric(18,2)::text as credit_try
           from public.management_journal_lines jl
           join public.management_journal_entries je on je.id = jl.entry_id
           join public.management_accounts ma on ma.id = jl.account_id
          where je.status = 'posted'
          group by ma.code
          order by ma.code`,
      );

      let sqlTotalDebitKurus = BI_0;
      let sqlTotalCreditKurus = BI_0;
      const sqlNetByRoot = new Map<string, bigint>();
      for (const r of sqlLedgerLines.rows) {
        const d = oraParseToKurus(r.debit_try);
        const c = oraParseToKurus(r.credit_try);
        sqlTotalDebitKurus += d;
        sqlTotalCreditKurus += c;
        const root = r.code.split(".")[0];
        sqlNetByRoot.set(root, (sqlNetByRoot.get(root) ?? BI_0) + (d - c));
      }
      expect(sqlTotalDebitKurus).toBe(sqlTotalCreditKurus);
      expect(oraParseToKurus(ledgerOverview.totalDebitTry)).toBe(sqlTotalDebitKurus);

      // 102 Bankalar = 250.000,00 TRY Borç; 500 (500.99) = 200.000,00 TRY Alacak
      expect(sqlNetByRoot.get("102")).toBe(oraAvailableCashAtCutoffKurus);
      expect(sqlNetByRoot.get("500")).toBe(-oraOpeningBankKurus);
      // 120 Alıcılar = 10.000 TRY + 34.500 TRY (1.000 USD @ 34,50) = 44.500,00 TRY
      expect(sqlNetByRoot.get("120")).toBe(oraOpenTryArKurus + oraOpenUsdArTryKurus);
      // 320 Satıcılar = -36.000,00 TRY (Alacak bakiyesi)
      expect(sqlNetByRoot.get("320")).toBe(-oraOpenTryApKurus);

      const dateFiltered = await loadDateFilteredLedgerReport(pool, {
        from: "2026-11-01",
        to: "2026-11-30",
      });
      expect(oraParseToKurus(dateFiltered.totalDebitTry)).toBe(sqlTotalDebitKurus);
      expect(oraParseToKurus(dateFiltered.totalCreditTry)).toBe(sqlTotalCreditKurus);

      // ── KAPI KONTROL 4: F4.4 Dört Yönlü Alt-Defter ↔ TDHP Mutabakatı & SMMM Yasal Mizan Köprüsü ──
      const fourWay = await loadFourWaySubledgerHealth(pool);
      expect(fourWay.alignedCount).toBe(4);
      expect(fourWay.divergentCount).toBe(0);
      expect(fourWay.unknownCount).toBe(0);
      expect(fourWay.failedCount).toBe(0);

      const bankPillar = fourWay.pillars.find((p) => p.key === "bank_102")!;
      expect(oraParseToKurus(bankPillar.subledgerTry!)).toBe(oraAvailableCashAtCutoffKurus);
      expect(oraParseToKurus(bankPillar.glLedgerTry!)).toBe(oraAvailableCashAtCutoffKurus);
      expect(oraParseToKurus(bankPillar.deltaTry!)).toBe(BI_0);

      const arApPillar = fourWay.pillars.find((p) => p.key === "ar_ap_120_320")!;
      // Saf TRY net cari = +10.000 (AR) - 36.000 (AP) = -26.000,00 TRY; USD cari fxBuckets altında ayrı izlenir!
      expect(oraParseToKurus(arApPillar.subledgerTry!)).toBe(oraOpenTryArKurus - oraOpenTryApKurus);
      expect(oraParseToKurus(arApPillar.glLedgerTry!)).toBe(oraOpenTryArKurus - oraOpenTryApKurus);
      expect(oraParseToKurus(arApPillar.deltaTry!)).toBe(BI_0);
      const usdBucket = arApPillar.fxBuckets.find((b) => b.currency === "USD")!;
      expect(oraParseToKurus(usdBucket.glBookTry)).toBe(oraOpenUsdArTryKurus);

      // SMMM Yasal Mizan CSV oluştur (canlı yönetim defteri yaprak bakiyeleriyle birebir uyumlu) ve CSG-06 idempotensi doğrula
      const mizanCsvLines = [
        "Hesap Kodu;Hesap Adı;Borç;Alacak;Borç Bakiyesi;Alacak Bakiyesi",
        ...sqlLedgerLines.rows.map((r) => {
          const d = oraParseToKurus(r.debit_try);
          const c = oraParseToKurus(r.credit_try);
          const db = d > c ? oraKurusToNumber(d - c).toFixed(2) : "0.00";
          const cb = c > d ? oraKurusToNumber(c - d).toFixed(2) : "0.00";
          return `${r.code};TDHP ${r.code};${oraKurusToNumber(d).toFixed(2)};${oraKurusToNumber(c).toFixed(2)};${db};${cb}`;
        }),
      ].join("\n");

      const mizanRun1 = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11",
          sourceSoftware: "Luca",
          originalFilename: "f4_gate_mizan_2026_11.csv",
          buffer: Buffer.from(mizanCsvLines, "utf8"),
        },
        actorId,
      );
      const mizanRun2 = await importAndReconcileStatutoryMizan(
        pool,
        {
          asOfDate: "2026-11-30",
          periodLabel: "2026-11",
          sourceSoftware: "Luca",
          originalFilename: "f4_gate_mizan_2026_11_replay.csv",
          buffer: Buffer.from(mizanCsvLines, "utf8"),
        },
        actorId,
      );
      expect(mizanRun1.imported.trialBalanceId).toBe(mizanRun2.imported.trialBalanceId);
      expect(mizanRun1.run.runId).toBe(mizanRun2.run.runId);
      expect(mizanRun1.run.discrepancyGroupCount).toBe(0);
      expect(mizanRun1.run.isSelfBalanced).toBe(true);

      // Temiz durumda finance_manager ile 'signed_clean' dönem mutabakat imzası kabul edilir
      const cleanSignoffId = await signOffReconciliation(
        pool,
        {
          periodMonth: "2026-11",
          scope: "bank_cash",
          status: "signed_clean",
          openExceptionCount: 0,
          notes: "Faz F4 Kapısı 4 yönlü ve SMMM mizan mutabakatı 0 kuruş farkla doğrulandı.",
        },
        approverUserId,
        { actorRole: "finance_manager" },
      );
      expect(cleanSignoffId).toMatch(/^[0-9a-f-]{36}$/i);

      // ── KAPI KONTROL 5: FIN-03 Eksik Açılış Çapası (`opening_balance IS NULL`) Karar Kapısı ──
      // Açılış bakiyesi tanımsız bir banka hesabı eklendiğinde hiçbir motor NULL'u 0'a çeviremez
      // ve 'signed_clean' imzası sunucu doğrulamasıyla reddedilir!
      await pool.query(
        `insert into public.cash_accounts (name, account_type, currency, opening_balance)
         values ('F4 FIN-03 Tanımsız Banka TRY', 'bank_account', 'TRY', null)`,
      );

      const f13WithMissingAnchor = await buildAutoSeeded13WeekForecast(pool, {
        asOfDate: cutoffDate,
        currency: "TRY",
      });
      expect(f13WithMissingAnchor.unknownOpeningCount).toBeGreaterThan(0);
      expect(f13WithMissingAnchor.openingCash).toBeNull();
      expect(f13WithMissingAnchor.endingCash).toBeNull();
      expect(f13WithMissingAnchor.weeks[0].openingBalance).toBeNull();
      expect(f13WithMissingAnchor.weeks[0].closingBalance).toBeNull();

      const hybWithMissingAnchor = await loadHybridCashMonths(pool, cutoffDate);
      expect(hybWithMissingAnchor.hasUnknownOpeningBalances).toBe(true);
      expect(hybWithMissingAnchor.openingBalance).toBeNull();
      const novMissing = hybWithMissingAnchor.months.find((m) => m.ym === "2026-11")!;
      expect(novMissing.opening).toBeNull();
      expect(novMissing.closing).toBeNull();

      const fourWayMissing = await loadFourWaySubledgerHealth(pool);
      expect(fourWayMissing.unknownCount).toBeGreaterThan(0);
      const bankPillarMissing = fourWayMissing.pillars.find((p) => p.key === "bank_102")!;
      expect(bankPillarMissing.status).toBe("unknown_opening_balance");
      expect(bankPillarMissing.subledgerTry).toBeNull();
      expect(bankPillarMissing.deltaTry).toBeNull();

      let fin03RejectedError: unknown = null;
      try {
        await signOffReconciliation(
          pool,
          {
            periodMonth: "2026-12",
            scope: "bank_cash",
            status: "signed_clean",
            openExceptionCount: 0,
            notes: "Sahte temiz imza denemesi",
          },
          approverUserId,
          { actorRole: "finance_manager" },
        );
      } catch (err) {
        fin03RejectedError = err;
      }
      expect(fin03RejectedError).toBeInstanceOf(DomainError);
      expect((fin03RejectedError as DomainError).code).toBe("VALIDATION");
    });
  },
);
