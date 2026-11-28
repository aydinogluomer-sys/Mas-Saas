import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { dedupeKey } from "@/lib/bank/rules";
import { evaluateUniquenessDimension } from "@/lib/data-quality/remediation-metrics";
import {
  parseCamt053Statement,
  parseMt940Statement,
} from "@/lib/importers/bank-formats/mt940-camt053-parasut";
import { SCHEMA_NAME, SCHEMA_VERSION } from "@/lib/importers/v2/contract";
import {
  ExternalKeyBindingConflictError,
  mapWorkbook,
  StaleExternalKeyBindingError,
  transactionFingerprint,
} from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  computeCrossChannelDedupeHash,
  mapParasutInvoice,
  mapParasutTransaction,
  normalizeParasutCurrency,
} from "@/lib/integrations/parasut/mappers";
import { buildIncludedIndex, type ParasutFetchedRecord } from "@/lib/integrations/parasut/client";
import { parseStatutoryMizanBuffer } from "@/lib/ledger/statutory-mizan-importer";

const REPO_ROOT = process.cwd();
const CONTRACT_JSON_PATH = path.join(
  REPO_ROOT,
  "docs/release-evidence/pr-2026-11-28/F1.3-source-authority-contract.json",
);
const CONTRACT_MD_PATH = path.join(
  REPO_ROOT,
  "docs/release-evidence/pr-2026-11-28/F1.3-source-authority-contract.md",
);

const REQUIRED_PROVENANCE_FIELDS = [
  "source_id",
  "imported_at",
  "as_of",
  "currency",
  "row_count",
  "approved_by",
  "checksum",
  "reconciled_at",
] as const;

const REQUIRED_SOURCE_CHANNELS = [
  "excel_v2_legacy",
  "parasut_v4",
  "official_bank_statement",
  "statutory_cpa_mizan",
  "manual_operator_4eye",
  "tcmb_official_fx",
] as const;

const REQUIRED_ENTITY_GROUPS = [
  "cash_accounts.opening_balance",
  "bank_transactions",
  "invoices",
  "payments_and_instances",
  "checks",
  "loans_and_installments",
  "parties_and_ibans",
  "fx_rates",
  "management_ledger_vs_trial_balance",
] as const;

const provenanceEntrySchema = z.object({
  status: z.enum(["implemented", "derived", "gap_assigned"]),
  db_columns: z.array(z.string().min(3)).min(1),
  notes: z.string().min(10),
  assigned_card: z.string().regex(/^F\d+\.\d+$/).optional(),
});

const sourceChannelSchema = z.object({
  channel_id: z.enum(REQUIRED_SOURCE_CHANNELS),
  label: z.string().min(5),
  requirement_class: z.enum([
    "mandatory_core",
    "conditional_complementary",
    "period_close_mandatory",
  ]),
  formats_and_endpoints: z.array(z.string().min(3)).min(1),
  freshness_sla: z.object({
    max_age_days: z.number().int().min(0),
    stale_behavior: z.string().min(10),
    evidence: z.array(z.string().min(5)).min(1),
  }),
  identity_namespace: z.record(z.string(), z.unknown()),
  provenance_mapping: z.object({
    source_id: provenanceEntrySchema,
    imported_at: provenanceEntrySchema,
    as_of: provenanceEntrySchema,
    currency: provenanceEntrySchema,
    row_count: provenanceEntrySchema,
    approved_by: provenanceEntrySchema,
    checksum: provenanceEntrySchema,
    reconciled_at: provenanceEntrySchema,
  }),
  code_evidence: z.array(z.string().min(5)).min(1),
});

const entityAuthoritySchema = z.object({
  entity_group_id: z.enum(REQUIRED_ENTITY_GROUPS),
  tables: z.array(z.string().startsWith("public.")).min(1),
  primary_authority: z.string().min(3),
  secondary_co_primary_authority: z.string().optional(),
  fallback_source: z.string().min(3),
  forbidden_sources: z.array(z.string().min(5)).min(1),
  freshness_sla: z.string().min(10),
  identity_binding: z.string().min(10),
  period_semantics: z.string().min(10),
  currency_policy: z.string().min(10),
  entity_and_branch_scope: z.string().min(10),
  last_updated_tracking: z.string().min(5),
  status_monotonicity_guard: z.string().min(10),
  field_authorities: z
    .array(
      z.object({
        field: z.string().min(2),
        primary: z.string().min(3),
        fallback: z.string().min(2),
        rule: z.string().min(10),
      }),
    )
    .min(1),
  conflict_policy: z.object({
    principle: z.literal("FLAG_NEVER_MUTATE"),
    flag_artifacts: z.array(z.string().min(3)).min(1),
    human_resolution_trail: z.string().min(10),
  }),
  code_evidence: z.array(z.string().min(5)).min(1),
});

const crossSourceGapSchema = z.object({
  gap_id: z.string().regex(/^CSG-\d{2}$/),
  title: z.string().min(10),
  severity: z.enum(["critical", "high", "medium", "low"]),
  involved_channels: z.array(z.enum(REQUIRED_SOURCE_CHANNELS)).min(1),
  affected_tables: z.array(z.string().startsWith("public.")).min(1),
  current_code_behavior: z.string().min(20),
  duplicate_or_conflict_risk: z.string().min(20),
  code_evidence: z.array(z.string().min(5)).min(1),
  assigned_cards: z
    .array(z.enum(["F2.5", "F2.8", "F3.4", "F4.4", "F4.5"]))
    .min(1),
  binding_acceptance_criteria: z.array(z.string().min(20)).min(1),
});

const contractDocumentSchema = z.object({
  metadata: z.object({
    feature: z.literal("F1.3"),
    title: z.string().min(10),
    generated_at: z.string().min(10),
    base_sha: z.string().regex(/^[0-9a-f]{40}$/),
    review_reference_sha: z.string().regex(/^[0-9a-f]{40}$/),
    master_plan_path: z.literal("docs/production-readiness-plan.md"),
    upstream_contracts: z.array(z.string().min(5)).min(4),
    data_class: z.literal("DISPOSABLE_SYNTHETIC"),
    live_db_touched: z.literal(false),
    pnpm_install_executed: z.literal(false),
    summary_counts: z.object({
      source_channels: z.literal(6),
      mandatory_provenance_fields: z.literal(8),
      core_entity_groups: z.literal(9),
      verified_idempotent_paths: z.number().int().min(5),
      cross_source_gaps_assigned: z.number().int().min(4),
      flag_never_mutate_scenarios: z.number().int().min(5),
    }),
  }),
  mandatory_provenance_fields: z
    .array(
      z.object({
        field: z.enum(REQUIRED_PROVENANCE_FIELDS),
        description: z.string().min(10),
        blank_or_null_rule: z.string().min(10),
      }),
    )
    .length(8),
  source_channels: z.array(sourceChannelSchema).length(6),
  entity_authority_contracts: z.array(entityAuthoritySchema).length(9),
  verified_idempotent_paths: z
    .array(
      z.object({
        path_id: z.string().regex(/^VIP-\d{2}$/),
        description: z.string().min(15),
        code_evidence: z.array(z.string().min(5)).min(1),
      }),
    )
    .min(5),
  cross_source_conflict_and_idempotency_findings: z.array(crossSourceGapSchema).min(4),
  flag_never_mutate_matrix: z
    .array(
      z.object({
        scenario_id: z.string().regex(/^FNM-\d{2}$/),
        conflict_scenario: z.string().min(10),
        automatic_mutation_performed: z.literal(false),
        review_or_alert_record: z.string().min(10),
        human_decision_trail: z.string().min(10),
      }),
    )
    .min(5),
});

/**
 * In-memory deterministic mock client for testing V2 `mapWorkbook` re-run idempotency,
 * status monotonicity (`cleared` / `paid` preservation), and external-key binding conflict guards
 * without touching `mas_radar_dev`.
 */
class StatefulV2ContractFakeClient {
  readonly externalKeys = new Map<string, string>();
  readonly domainRows = new Map<string, Record<string, unknown>>();
  readonly openedReviews: Array<{ issueType: string; severity: string; message: string }> = [];
  forceConflictOnExternalId: { key: string; conflictingEntityId: string } | null = null;
  private seq = 0;

  private rowKey(table: string, id: string): string {
    return `${table}:${id}`;
  }

  async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const sql = text.trim().replace(/\s+/g, " ");
    const lower = sql.toLowerCase();
    const one = (r: unknown): { rows: T[]; rowCount: number } => ({ rows: [r as T], rowCount: 1 });
    const empty = { rows: [] as T[], rowCount: 0 };

    if (lower.startsWith("select pg_advisory_xact_lock")) {
      return one({ pg_advisory_xact_lock: "" });
    }

    if (lower.startsWith("select entity_id from public.import_external_keys")) {
      const bound = this.externalKeys.get(`${String(values[0])}/${String(values[1])}`);
      return bound ? one({ entity_id: bound }) : empty;
    }

    if (lower.startsWith("insert into public.import_external_keys")) {
      const k = `${String(values[0])}/${String(values[1])}`;
      if (this.forceConflictOnExternalId && this.forceConflictOnExternalId.key === k) {
        return one({ entity_id: this.forceConflictOnExternalId.conflictingEntityId });
      }
      const existing = this.externalKeys.get(k);
      const effective = existing ?? String(values[2]);
      this.externalKeys.set(k, effective);
      return one({ entity_id: effective });
    }

    if (lower.startsWith("select 1 from public.")) {
      const m = /^select 1 from public\.([a-z0-9_]+) where ([a-z0-9_]+) = \$1$/i.exec(sql);
      if (m) {
        const [, table] = m;
        const id = String(values[0]);
        return this.domainRows.has(this.rowKey(table, id)) ? one({ "?column?": 1 }) : empty;
      }
      return one({ "?column?": 1 });
    }

    if (lower.startsWith("select status from public.checks where id = $1")) {
      const row = this.domainRows.get(this.rowKey("checks", String(values[0])));
      return row ? one({ status: row.status }) : empty;
    }

    if (lower.startsWith("select paid_amount, status from public.invoices where id = $1")) {
      const row = this.domainRows.get(this.rowKey("invoices", String(values[0])));
      return row ? one({ paid_amount: row.paid_amount ?? 0, status: row.status ?? "draft" }) : empty;
    }

    if (lower.startsWith("select id from public.parties")) {
      return one({ id: "00000000-0000-0000-0000-000000000099" });
    }

    if (lower.startsWith("select id from public.categories")) {
      return one({ id: "00000000-0000-0000-0000-000000000088" });
    }

    if (lower.startsWith("insert into public.mapping_reviews")) {
      this.openedReviews.push({
        issueType: String(values[3]),
        severity: String(values[4]),
        message: String(values[5]),
      });
      return { rows: [], rowCount: 1 };
    }

    if (
      lower.startsWith("insert into public.source_workbooks") ||
      lower.startsWith("insert into public.source_sheets") ||
      lower.startsWith("insert into public.import_rows")
    ) {
      return one({ id: `00000000-0000-0000-0000-${String(++this.seq).padStart(12, "0")}` });
    }

    if (lower.startsWith("update public.import_rows") || lower.startsWith("update public.source_workbooks")) {
      return { rows: [], rowCount: 1 };
    }

    if (lower.startsWith("insert into public.audit_logs")) {
      return one({ id: `00000000-0000-0000-0000-${String(++this.seq).padStart(12, "0")}` });
    }

    const domainIns = /^insert into public\.([a-z0-9_]+)\s*\(([^)]+)\)/i.exec(sql);
    if (domainIns) {
      const table = domainIns[1];
      const cols = domainIns[2].split(",").map((c) => c.trim());
      const id = `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}`;
      const record: Record<string, unknown> = { id };
      cols.forEach((col, i) => {
        record[col] = values[i];
      });
      this.domainRows.set(this.rowKey(table, id), record);
      return one({ id });
    }

    const domainUpd = /^update public\.([a-z0-9_]+) set (.+) where id = \$1$/i.exec(sql);
    if (domainUpd) {
      const table = domainUpd[1];
      const id = String(values[0]);
      const existing = this.domainRows.get(this.rowKey(table, id));
      if (!existing) {
        return { rows: [], rowCount: 0 };
      }
      const assignments = domainUpd[2].split(",").map((s) => s.trim());
      for (const assign of assignments) {
        const paramMatch = /^([a-z0-9_]+)\s*=\s*\$(\d+)$/i.exec(assign);
        if (paramMatch) {
          existing[paramMatch[1]] = values[Number(paramMatch[2]) - 1];
        }
      }
      return { rows: [], rowCount: 1 };
    }

    return empty;
  }

  countDomainRows(table: string): number {
    const prefix = `${table}:`;
    let count = 0;
    for (const key of this.domainRows.keys()) {
      if (key.startsWith(prefix)) count += 1;
    }
    return count;
  }
}

async function buildMinimalV2Workbook(): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  const meta = wb.addWorksheet("_MAS_META");
  meta.addRow(["key", "value"]);
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", String(SCHEMA_VERSION)]);
  meta.addRow(["template_version", "2.0.0"]);

  const checks = wb.addWorksheet("02_CEKLER");
  checks.addRow([
    "Kayıt Kodu (external_id)",
    "Seri No",
    "Yön",
    "Tutar (İşaretli)",
    "Para Birimi",
    "Vade Tarihi",
    "Kime (Lehtar)",
    "Kimden (Keşideci)",
    "Banka",
    "Durum",
    "Notlar",
  ]);
  checks.addRow([
    "CEK-F13-001",
    "SR-9001",
    "outflow",
    -45000,
    "TRY",
    "2026-12-15",
    "Sentetik Tedarik A.Ş.",
    "MAS Makina",
    "Test Bankası",
    "planned",
    "F1.3 idempotency test çeki",
  ]);

  const invoices = wb.addWorksheet("08_FATURALAR");
  invoices.addRow([
    "Kayıt Kodu (external_id)",
    "Fatura Tipi",
    "Fatura No",
    "Karşı Taraf",
    "Düzenleme Tarihi",
    "Vade Tarihi",
    "Para Birimi",
    "Net Tutar",
    "KDV Tutarı",
    "Toplam Tutar",
    "Durum",
    "Proje Kodu (project_external_id)",
    "Notlar",
  ]);
  invoices.addRow([
    "FAT-F13-001",
    "sales",
    "GIB2026000000777",
    "Sentetik Müşteri A.Ş.",
    "2026-11-10",
    "2026-12-10",
    "TRY",
    100000,
    20000,
    120000,
    "draft",
    null,
    "F1.3 idempotency test faturası",
  ]);

  return wb;
}

describe("F1.3 · Kaynak Otoritesi, 8-Alan Provenance ve Çapraz-Kaynak Çakışma Sözleşmesi", () => {
  it("F1.3-source-authority-contract.json şema tamlığını, 6 kanalı, 8 provenance alanını, 9 varlık grubunu ve tüm dosya kanıtlarını doğrular", () => {
    expect(fs.existsSync(CONTRACT_JSON_PATH)).toBe(true);
    expect(fs.existsSync(CONTRACT_MD_PATH)).toBe(true);

    const rawJson = JSON.parse(fs.readFileSync(CONTRACT_JSON_PATH, "utf8")) as unknown;
    const contract = contractDocumentSchema.parse(rawJson);
    const mdText = fs.readFileSync(CONTRACT_MD_PATH, "utf8");

    // 1. All 8 mandatory provenance fields exist in canonical definition and in every channel
    const definedFields = contract.mandatory_provenance_fields.map((f) => f.field);
    expect(new Set(definedFields)).toEqual(new Set(REQUIRED_PROVENANCE_FIELDS));

    const channelIds = contract.source_channels.map((c) => c.channel_id);
    expect(new Set(channelIds)).toEqual(new Set(REQUIRED_SOURCE_CHANNELS));

    for (const channel of contract.source_channels) {
      for (const field of REQUIRED_PROVENANCE_FIELDS) {
        const entry = channel.provenance_mapping[field];
        expect(entry.db_columns.length).toBeGreaterThan(0);
        if (entry.status === "gap_assigned") {
          expect(entry.assigned_card).toBeDefined();
        }
      }
    }

    // 2. All 9 core entity groups exist and enforce FLAG_NEVER_MUTATE
    const entityIds = contract.entity_authority_contracts.map((e) => e.entity_group_id);
    expect(new Set(entityIds)).toEqual(new Set(REQUIRED_ENTITY_GROUPS));

    // 3. Cross-source gaps bind concrete acceptance criteria to F2.5, F3.4, F4.4, and F4.5
    const assignedCardsAcrossGaps = new Set(
      contract.cross_source_conflict_and_idempotency_findings.flatMap((g) => g.assigned_cards),
    );
    expect(assignedCardsAcrossGaps.has("F2.5")).toBe(true);
    expect(assignedCardsAcrossGaps.has("F3.4")).toBe(true);
    expect(assignedCardsAcrossGaps.has("F4.4")).toBe(true);
    expect(assignedCardsAcrossGaps.has("F4.5")).toBe(true);

    for (const gap of contract.cross_source_conflict_and_idempotency_findings) {
      expect(mdText).toContain(gap.gap_id);
    }
    expect(mdText).toContain("DEC-F04-06");
    expect(mdText).toContain("DEC-F04-07");

    // 4. Every code_evidence file path cited in the contract actually exists in the repository
    const allCitations = [
      ...contract.source_channels.flatMap((c) => [
        ...c.code_evidence,
        ...c.freshness_sla.evidence,
      ]),
      ...contract.entity_authority_contracts.flatMap((e) => e.code_evidence),
      ...contract.verified_idempotent_paths.flatMap((p) => p.code_evidence),
      ...contract.cross_source_conflict_and_idempotency_findings.flatMap((g) => g.code_evidence),
    ];

    expect(allCitations.length).toBeGreaterThan(25);
    for (const citation of allCitations) {
      const relFile = citation.split(":")[0]!;
      const absFile = path.join(REPO_ROOT, relFile);
      expect(fs.existsSync(absFile), `Eksik kanıt dosyası: ${relFile}`).toBe(true);
    }
  });

  it("Standart Import V2 tekrar koşusunda veri artışı üretmez (idempotency), kapanmış statüleri geri çevirmez ve bayat/çakışan kimlik bağında fail-closed durur", async () => {
    const parsed = parseWorkbook(await buildMinimalV2Workbook());
    expect(parsed.schemaDetected).toBe(true);

    const db = new StatefulV2ContractFakeClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = db as any;

    // 1. First import creates 1 check and 1 invoice
    const firstRun = await mapWorkbook(client, parsed, {
      filename: "f13-v2.xlsx",
      fileSha256: "a".repeat(64),
      actorId: "00000000-0000-0000-0000-000000000001",
      dryRun: false,
    });
    expect(firstRun.perTable.checks).toEqual({ inserted: 1, updated: 0 });
    expect(firstRun.perTable.invoices).toEqual({ inserted: 1, updated: 0 });
    expect(db.countDomainRows("checks")).toBe(1);
    expect(db.countDomainRows("invoices")).toBe(1);

    // Simulate downstream treasury settlement before re-importing the same Excel workbook
    const checkId = db.externalKeys.get("checks/CEK-F13-001")!;
    const invoiceId = db.externalKeys.get("invoices/FAT-F13-001")!;
    db.domainRows.get(`checks:${checkId}`)!.status = "cleared";
    db.domainRows.get(`invoices:${invoiceId}`)!.status = "paid";
    db.domainRows.get(`invoices:${invoiceId}`)!.paid_amount = 120000;

    // 2. Second import with identical external_id updates in place (0 row growth) and preserves 'cleared' & 'paid'
    const secondRun = await mapWorkbook(client, parsed, {
      filename: "f13-v2.xlsx",
      fileSha256: "a".repeat(64),
      actorId: "00000000-0000-0000-0000-000000000001",
      dryRun: false,
    });
    expect(secondRun.perTable.checks).toEqual({ inserted: 0, updated: 1 });
    expect(secondRun.perTable.invoices).toEqual({ inserted: 0, updated: 1 });
    expect(db.countDomainRows("checks")).toBe(1);
    expect(db.countDomainRows("invoices")).toBe(1);
    expect(db.domainRows.get(`checks:${checkId}`)!.status).toBe("cleared");
    expect(db.domainRows.get(`invoices:${invoiceId}`)!.status).toBe("paid");
    expect(db.domainRows.get(`invoices:${invoiceId}`)!.paid_amount).toBe(120000);

    // 3. Binding conflict raises ExternalKeyBindingConflictError instead of silently re-pointing
    db.forceConflictOnExternalId = {
      key: "checks/CEK-F13-001",
      conflictingEntityId: "00000000-0000-4000-8000-999999999999",
    };
    await expect(
      mapWorkbook(client, parsed, {
        filename: "f13-v2.xlsx",
        fileSha256: "a".repeat(64),
        actorId: "00000000-0000-0000-0000-000000000001",
        dryRun: false,
      }),
    ).rejects.toThrow(ExternalKeyBindingConflictError);
    db.forceConflictOnExternalId = null;

    // 4. Stale external_id pointing to a missing domain row raises StaleExternalKeyBindingError
    db.domainRows.delete(`checks:${checkId}`);
    await expect(
      mapWorkbook(client, parsed, {
        filename: "f13-v2.xlsx",
        fileSha256: "a".repeat(64),
        actorId: "00000000-0000-0000-0000-000000000001",
        dryRun: false,
      }),
    ).rejects.toThrow(StaleExternalKeyBindingError);
  });

  it("MT940, camt.053 ve Paraşüt API banka hareketleri cross_channel_dedupe_hash ile tekilleşirken V2/standart ekstre hash farkını (CSG-02) deterministik olarak kanıtlar", () => {
    const bankAccountId = "00000000-0000-4000-8000-000000000102";

    const mt940Sample = [
      ":20:STMT20261110",
      ":25:TR000000000000000000000000",
      ":60F:C261110TRY250000,00",
      ":61:2611101110D15750,50NTRFNONREF//BNKREF202677",
      ":86:TEDARIKCI EFT ODEMESI",
      ":62F:C261110TRY234249,50",
    ].join("\n");

    const camt053Sample = `<?xml version="1.0" encoding="UTF-8"?>
      <Document>
        <BkToCstmrStmt>
          <Stmt>
            <Acct><Id><IBAN>TR000000000000000000000000</IBAN></Id><Ccy>TRY</Ccy></Acct>
            <Ntry>
              <Amt Ccy="TRY">15750.50</Amt>
              <CdtDbtInd>DBIT</CdtDbtInd>
              <BookgDt><Dt>2026-11-10</Dt></BookgDt>
              <ValDt><Dt>2026-11-10</Dt></ValDt>
              <AcctSvcrRef>BNKREF202677</AcctSvcrRef>
              <AddtlNtryInf>FARKLI KANAL ACIKLAMASI</AddtlNtryInf>
            </Ntry>
          </Stmt>
        </BkToCstmrStmt>
      </Document>`;

    const mtParsed = parseMt940Statement(mt940Sample);
    const camtParsed = parseCamt053Statement(camt053Sample);
    expect(mtParsed.ok).toBe(true);
    expect(camtParsed.ok).toBe(true);
    if (!mtParsed.ok || !camtParsed.ok) return;

    const mtLine = mtParsed.lines[0]!;
    const camtLine = camtParsed.lines[0]!;

    const parasutTxRecord: ParasutFetchedRecord = {
      resource: "transactions",
      item: {
        id: "98811",
        type: "transactions",
        attributes: {
          date: "2026-11-10",
          amount: 15750.5,
          currency: "TRL",
          description: "Paraşüt Tahsilat/Ödeme Açıklaması",
          reference_no: "bnk-ref 2026/77",
        },
        relationships: {
          credit_account: { data: { id: "acc-1", type: "accounts" } },
        },
      },
      includedIndex: buildIncludedIndex([]),
      rawJson: {},
      payloadSha256: "b".repeat(64),
      externalUpdatedAt: "2026-11-10T10:00:00Z",
    };

    const parasutLegs = mapParasutTransaction(parasutTxRecord, new Set(["acc-1"]));
    expect(parasutLegs).toHaveLength(1);
    const parasutLeg = parasutLegs[0]!;

    const hashMt940 = computeCrossChannelDedupeHash({
      bankAccountId,
      txnDate: mtLine.txnDate,
      amount: mtLine.amount,
      currency: mtLine.currency,
      reference: mtLine.referenceNo,
    });
    const hashCamt053 = computeCrossChannelDedupeHash({
      bankAccountId,
      txnDate: camtLine.txnDate,
      amount: camtLine.amount,
      currency: camtLine.currency,
      reference: camtLine.referenceNo,
    });
    const hashParasut = computeCrossChannelDedupeHash({
      bankAccountId,
      txnDate: parasutLeg.date,
      amount: parasutLeg.amount,
      currency: parasutLeg.currency,
      reference: parasutLeg.referenceNo,
    });

    // Different descriptions & TRL vs TRY still resolve to the exact same cross-channel hash!
    expect(hashMt940).toBe(hashCamt053);
    expect(hashCamt053).toBe(hashParasut);
    expect(hashMt940.startsWith("xch:")).toBe(true);

    // Statement dedupeKey is idempotent across repeated runs of the same statement line
    const stmtKey1 = dedupeKey({
      txnDate: mtLine.txnDate,
      amount: String(mtLine.amount),
      description: mtLine.description,
      reference: mtLine.referenceNo,
    });
    const stmtKey2 = dedupeKey({
      txnDate: mtLine.txnDate,
      amount: "-15750.5",
      description: "  tedarıkcı   eft odemesı ",
      reference: "bnkref202677",
    });
    expect(stmtKey1).toBe(stmtKey2);

    // V2 transactionFingerprint preserves distinct same-day ordinal occurrences without colliding with crossHash (CSG-02 proof)
    const v2Row = {
      islem_tarihi: "2026-11-10",
      tutar: 15750.5,
      yon: "outflow",
      aciklama: "Tedarikçi EFT Ödemesi",
    };
    const v2Fp1 = transactionFingerprint(v2Row, null, 1);
    const v2Fp2 = transactionFingerprint(v2Row, null, 2);
    expect(v2Fp1).not.toBe(v2Fp2);
    expect(v2Fp2).toContain("|ord:2");
    expect(v2Fp1).not.toBe(stmtKey1);
  });

  it("Paraşüt v4 fatura eşleyicisi S-1..S-6 değişmezlerini (TRL->TRY, estimate filtresi, draft GİB numarasız fatura, satırsız fişte BLANK != ZERO) ve CSG-01 ad alanını doğrular", () => {
    expect(normalizeParasutCurrency("TRL")).toBe("TRY");
    expect(normalizeParasutCurrency("tl")).toBe("TRY");
    expect(normalizeParasutCurrency("USD")).toBe("USD");

    // 1. Estimate quote is excluded from open AR/AP
    const estimateRec: ParasutFetchedRecord = {
      resource: "sales_invoices",
      item: {
        id: "101",
        type: "sales_invoices",
        attributes: { item_type: "estimate", issue_date: "2026-11-15", gross_total: 50000 },
      },
      includedIndex: buildIncludedIndex([]),
      rawJson: {},
      payloadSha256: "c".repeat(64),
      externalUpdatedAt: null,
    };
    expect(mapParasutInvoice(estimateRec)?.isEstimate).toBe(true);

    // 2. Line-less unformalized simple expense bill keeps netAmount = null, taxAmount = null, status = 'draft'
    const simpleExpenseRec: ParasutFetchedRecord = {
      resource: "purchase_bills",
      item: {
        id: "202",
        type: "purchase_bills",
        attributes: {
          item_type: "bill",
          issue_date: "2026-11-16",
          gross_total: "4250.75",
          currency: "TRL",
        },
      },
      includedIndex: buildIncludedIndex([]),
      rawJson: {},
      payloadSha256: "d".repeat(64),
      externalUpdatedAt: null,
    };
    const mappedSimple = mapParasutInvoice(simpleExpenseRec);
    expect(mappedSimple).not.toBeNull();
    expect(mappedSimple?.currency).toBe("TRY");
    expect(mappedSimple?.netAmount).toBeNull();
    expect(mappedSimple?.taxAmount).toBeNull();
    expect(mappedSimple?.grossAmount).toBe(4250.75);
    expect(mappedSimple?.status).toBe("draft");
    expect(mappedSimple?.invoiceNo).toBe("TASLAK-PARASUT-202");
    expect(mappedSimple?.externalKey).toBe("parasut:purchase_bills:202");
  });

  it("Flag, Never Mutate: şüpheli mükerrer çek kümeleri ve dengesiz SMMM mizanları otomatik düzeltilmeden/birleştirilmeden bayraklanır", async () => {
    // 1. Duplicate checks without serial numbers -> flagged for human document review, zero auto-merge/delete
    const uniqueness = evaluateUniquenessDimension({
      checks: [
        {
          id: "00000000-0000-4000-8000-000000000301",
          counterparty: "ÇAĞDAŞ METAL A.Ş.",
          maturityDate: "2026-12-20",
          amount: 85000,
          currency: "TRY",
          direction: "outflow",
          status: "in_portfolio",
          serialNo: null,
        },
        {
          id: "00000000-0000-4000-8000-000000000302",
          counterparty: "  çağdaş metal a.ş. ",
          maturityDate: "2026-12-20",
          amount: "85000.00",
          currency: "TRY",
          direction: "outflow",
          status: "in_portfolio",
          serialNo: null,
        },
      ],
    });

    expect(uniqueness.autoMergedCount).toBe(0);
    expect(uniqueness.autoDeletedCount).toBe(0);
    expect(uniqueness.mutationsPerformed).toBe(0);
    expect(uniqueness.humanReviewRequiredCount).toBe(1);
    expect(uniqueness.duplicateCheckHumanReviewCandidates[0]?.reviewStatus).toBe(
      "PENDING_HUMAN_DOCUMENT_REVIEW",
    );

    // 2. Unbalanced statutory CPA mizan with parent/child mismatch -> parsed & flagged (isSelfBalanced = false, parentWarnings > 0)
    const unbalancedMizanCsv = Buffer.from(
      [
        "Hesap Kodu;Hesap Adı;Borç Toplamı;Alacak Toplamı",
        "102;BANKALAR;150.000,00;20.000,00",
        "102.01;Vadesiz TL;140.000,00;20.000,00",
        "320.01;Satıcılar TL;0,00;110.000,00",
      ].join("\n"),
      "utf8",
    );
    const mizan = await parseStatutoryMizanBuffer(unbalancedMizanCsv, "smmm-kasim-2026.csv");
    expect(mizan.leafCount).toBe(2);
    expect(mizan.nonLeafCount).toBe(1);
    expect(mizan.totalDebitTry).toBe(140000);
    expect(mizan.totalCreditTry).toBe(130000);
    expect(mizan.isSelfBalanced).toBe(false);
    expect(mizan.parentWarnings).toHaveLength(1);
    expect(mizan.parentWarnings[0]?.parentCode).toBe("102");
  });
});
