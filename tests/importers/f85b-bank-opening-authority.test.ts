/**
 * F8.5b · V2 `06_BANKA_HESAPLARI` `FIN-03` Açılış Bakiyesi Otoritesi ve Çakışma Kalkanı (`F85-DEF-01`)
 *
 * Doğrulama kapsamı:
 *   1. Bellek-içi deterministik 4 durumlu sözleşme (`inspectBankAccountOpeningConflict` / `mapWorkbook`):
 *      - Durum 1: Yeni hesap veya yetkili `FIN-03` açılışı olmayan hesap → normal yazım (`null` veya sayı)
 *      - Durum 2: `FIN-03` (`opening_balance` / `500.99`) mevcut + boş V2 `acilis_bakiyesi = null` + aynı döviz
 *        → `0` review, `opening_balance` & `opening_journal_entry_id` koşulsuz korunur (`BLANK != ZERO`)
 *      - Durum 3: `FIN-03` mevcut + V2 birebir aynı tutar (2 ondalık) + aynı döviz → idempotent (`0` review)
 *      - Durum 4: `FIN-03` mevcut + çelişen tutar (sıfır `0` dahil) veya çelişen para birimi
 *        → `writeBankAccount` ASLA çağrılmaz (`0` mutasyon), `cross_source_opening_balance_conflict` (`high`)
 *          açılır ve `dryRun === write` sayaç paritesi `%100` korunur (`07_BANKA_HAREKETLERI` dahil).
 *   2. Harcanabilir PostgreSQL 16.14 (`126/0126` şema) canlı tam döngü kanıtı (`DISPOSABLE_DB_URL`):
 *      - Gün 1: `acilis_bakiyesi = null` ile V2 aktarımı (`bank_102 = unknown_opening_balance`, `3/4 aligned`)
 *      - `FIN-03` (`upsertCashOrBankAccountWithOpeningBalance`): `15.000,00 TRY` + `102 <-> 500.99` açılış fişi
 *        + T+1 ekstre `bank_accounts` alanları (`available_balance`, `balance_as_of`, `overdraft_limit`) → `4/4 aligned`
 *      - Gün 2 (`G01` boş tekrar yükleme): `previewImport === confirmImport`, `0` çakışma incelemesi, `15.000,00 TRY`,
 *        `500.99` fiş bağı ve T+1 ekstre bakiyeleri (`coalesce`) korunur, `bank_102 = aligned` (`4/4`) bozulmaz.
 *      - Gün 3a (idempotent eşleşme): V2 `acilis_bakiyesi = 15000.00` ile tekrar yükleme → `0` inceleme, `4/4 aligned`.
 *      - Gün 3b (çelişen tutar & para birimi — `Flag, Never Mutate`): `22.000,00 TRY`, `0,00 TRY`, ve `USD` geldiğinde
 *        `previewImport === confirmImport` paritesi sağlanır, `cross_source_opening_balance_conflict` (`high`) açılır,
 *        `cash_accounts` / `bank_accounts` / `500.99` fişi üzerinde `0` mutasyon olur ve `bank_102 = aligned` (`4/4`) korunur.
 *
 * Güvenlik Kuralı: Yalnız `isDisposableDatabaseName(...) === true` olan harcanabilir veritabanına bağlanır;
 * `mas_radar_dev` (`127.0.0.1:5432`) ile `0` bağlantı kurulur.
 */
import ExcelJS from "exceljs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  META_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
  sheetByName,
} from "@/lib/importers/v2/contract";
import { mapWorkbook, type MapperResult } from "@/lib/importers/v2/mapper";
import { parseWorkbook } from "@/lib/importers/v2/parser";
import {
  confirmImport,
  previewImport,
  verifyPreviewCommitParity,
} from "@/lib/importers/v2/service";
import { loadFourWaySubledgerHealth } from "@/lib/reconciliation/four-way-health";
import {
  loadCashPositions,
  loadUnknownOpeningAccountCount,
  upsertCashOrBankAccountWithOpeningBalance,
} from "@/lib/treasury/engine";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import { computeSyntheticTurkishIban } from "../fixtures/pr-golden/generator";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const ACTOR_ID = "00000000-0000-0000-0000-000000000001";

function resolveDisposableVerifyDbUrl(): string | null {
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  if (/\/mas_radar_dev(\?|$)/i.test(rawDb) || /\/mas_radar_dev(\?|$)/i.test(rawMig)) {
    return null;
  }
  const candidate = rawMig || rawDb;
  if (!candidate) return null;
  if (!isDisposableDatabaseName(databaseNameFromUrl(candidate))) return null;
  for (const extraKey of ["DATABASE_URL", "MAS_APP_DATABASE_URL"] as const) {
    const extra = (process.env[extraKey] || "").trim();
    if (extra && !isDisposableDatabaseName(databaseNameFromUrl(extra))) {
      return null;
    }
  }
  return candidate;
}

const DISPOSABLE_DB_URL = resolveDisposableVerifyDbUrl();

interface BankRowInput {
  external_id?: string | null;
  banka: string;
  hesap_adi: string;
  iban?: string | null;
  hesap_no?: string | null;
  para_birimi: string;
  hesap_tipi?: string | null;
  acilis_bakiyesi?: number | null;
  guncel_bakiye?: number | null;
  bakiye_tarihi?: string | null;
  kredi_limiti?: number | null;
  aktif?: string | null;
  notlar?: string | null;
}

interface BankTxnRowInput {
  external_id?: string | null;
  account_external_id: string;
  islem_tarihi: string;
  aciklama?: string | null;
  yon: "inflow" | "outflow";
  tutar: number;
  para_birimi: string;
}

async function buildBankV2Workbook(opts: {
  accounts: BankRowInput[];
  transactions?: BankTxnRowInput[];
}): Promise<{ workbook: ExcelJS.Workbook; buffer: Buffer }> {
  const wb = new ExcelJS.Workbook();
  const fixed = new Date(Date.UTC(2026, 0, 1));
  wb.created = fixed;
  wb.modified = fixed;

  const spec06 = sheetByName("06_BANKA_HESAPLARI")!;
  const ws06 = wb.addWorksheet(spec06.name);
  ws06.addRow(spec06.columns.map((c) => c.header));
  for (const row of opts.accounts) {
    const rec = row as unknown as Record<string, unknown>;
    ws06.addRow(spec06.columns.map((c) => (c.key in rec ? (rec[c.key] as ExcelJS.CellValue) : null)));
  }

  if (opts.transactions && opts.transactions.length > 0) {
    const spec07 = sheetByName("07_BANKA_HAREKETLERI")!;
    const ws07 = wb.addWorksheet(spec07.name);
    ws07.addRow(spec07.columns.map((c) => c.header));
    for (const tx of opts.transactions) {
      const rec = tx as unknown as Record<string, unknown>;
      ws07.addRow(spec07.columns.map((c) => (c.key in rec ? (rec[c.key] as ExcelJS.CellValue) : null)));
    }
  }

  const meta = wb.addWorksheet(META_SHEET);
  meta.state = "veryHidden";
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  meta.addRow(["template_id", TEMPLATE_ID]);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { workbook: wb, buffer };
}

interface MockCashAccountRow {
  id: string;
  name: string;
  currency: string;
  opening_balance: string | null;
  opening_journal_entry_id: string | null;
  has_bank_extension: boolean;
  iban_normalized: string | null;
  available_balance: string | null;
  balance_as_of: string | null;
  overdraft_limit: string | null;
  legal_entity_id: string | null;
}

class BankAuthorityFakeClient {
  readonly readOnly: boolean;
  readonly externalKeys = new Map<string, string>();
  readonly accounts = new Map<string, MockCashAccountRow>();
  readonly reviews: Array<{
    issueType: string;
    severity: string;
    message: string;
    suggestedMapping: Record<string, unknown>;
  }> = [];
  readonly mappingStatuses = new Map<string, string>();
  readonly cashAccountUpdates: Array<{ sql: string; values: unknown[] }> = [];
  readonly bankAccountUpserts: Array<{ sql: string; values: unknown[] }> = [];
  readonly cashAccountInserts: Array<{ sql: string; values: unknown[] }> = [];
  readonly bankTxnInserts: unknown[][] = [];
  private seq = 0;

  constructor(opts: {
    readOnly: boolean;
    externalKeys?: Record<string, string>;
    accounts?: MockCashAccountRow[];
  }) {
    this.readOnly = opts.readOnly;
    for (const [k, v] of Object.entries(opts.externalKeys ?? {})) {
      this.externalKeys.set(k, v);
    }
    for (const acct of opts.accounts ?? []) {
      this.accounts.set(acct.id, { ...acct });
    }
  }

  async query<T>(text: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const sql = text.trim().replace(/\s+/g, " ");
    const lower = sql.toLowerCase();
    const one = (r: unknown): { rows: T[]; rowCount: number } => ({ rows: [r as T], rowCount: 1 });
    const empty = { rows: [] as T[], rowCount: 0 };

    if (
      this.readOnly &&
      /^(insert|update|delete|truncate|begin|commit|rollback)\b/i.test(lower)
    ) {
      throw new Error(`DRY_RUN_WRITE_FORBIDDEN: ${sql.slice(0, 90)}`);
    }

    if (lower.startsWith("select pg_advisory_xact_lock")) {
      return one({ pg_advisory_xact_lock: "" });
    }
    if (lower.startsWith("select public.current_legal_entity_id()")) {
      return one({ legal_entity_id: null });
    }
    if (lower.startsWith("select entity_id from public.import_external_keys")) {
      const hit = this.externalKeys.get(`${String(values[0])}/${String(values[1])}`);
      return hit ? one({ entity_id: hit }) : empty;
    }
    if (lower.startsWith("select external_id from public.import_external_keys")) {
      for (const [k, v] of this.externalKeys.entries()) {
        if (k.startsWith(`${String(values[0])}/`) && v === String(values[1])) {
          return one({ external_id: k.slice(`${String(values[0])}/`.length) });
        }
      }
      return empty;
    }
    if (lower.startsWith("insert into public.import_external_keys")) {
      const k = `${String(values[0])}/${String(values[1])}`;
      const existing = this.externalKeys.get(k);
      const effective = existing ?? String(values[2]);
      this.externalKeys.set(k, effective);
      return one({ entity_id: effective });
    }

    if (lower.startsWith("select 1 from public.bank_accounts where cash_account_id = $1")) {
      const acct = this.accounts.get(String(values[0]));
      return acct && acct.has_bank_extension ? one({ "?column?": 1 }) : empty;
    }

    if (lower.startsWith("select ba.cash_account_id::text as id from public.bank_accounts ba")) {
      if (lower.includes("ba.iban_normalized")) {
        const norm = String(values[0] ?? "").replace(/\s+/g, "").toUpperCase();
        const hit = [...this.accounts.values()].find(
          (a) => a.has_bank_extension && a.iban_normalized === norm,
        );
        return hit ? one({ id: hit.id }) : empty;
      }
      return empty;
    }

    if (lower.startsWith("select ca.id::text as id from public.cash_accounts ca where ca.name = $1")) {
      const hit = [...this.accounts.values()].find((a) => a.name === String(values[0]));
      return hit ? one({ id: hit.id }) : empty;
    }

    if (
      lower.startsWith("select ca.id::text as id, ca.name, ca.currency, ca.opening_balance::text")
    ) {
      const hit = this.accounts.get(String(values[0]));
      if (!hit) return empty;
      return one({
        id: hit.id,
        name: hit.name,
        currency: hit.currency,
        opening_balance: hit.opening_balance,
        opening_journal_entry_id: hit.opening_journal_entry_id,
        has_bank_extension: hit.has_bank_extension,
      });
    }

    if (lower.startsWith("select id from public.parties")) {
      return one({ id: "00000000-0000-0000-0000-000000000099" });
    }

    if (lower.startsWith("update public.cash_accounts")) {
      this.cashAccountUpdates.push({ sql, values });
      const id = String(values[0]);
      const acct = this.accounts.get(id);
      if (!acct) return { rows: [], rowCount: 0 };
      const incomingOpening = values[5] as number | null;
      if (incomingOpening !== null && incomingOpening !== undefined) {
        acct.opening_balance = Number(incomingOpening).toFixed(2);
      }
      acct.currency = String(values[4]);
      return { rows: [], rowCount: 1 };
    }

    if (lower.startsWith("insert into public.cash_accounts")) {
      this.cashAccountInserts.push({ sql, values });
      const id = `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}`;
      const openingVal = values[4] as number | null;
      this.accounts.set(id, {
        id,
        name: String(values[0]),
        currency: String(values[3]),
        opening_balance: openingVal != null ? Number(openingVal).toFixed(2) : null,
        opening_journal_entry_id: null,
        has_bank_extension: false,
        iban_normalized: null,
        available_balance: null,
        balance_as_of: null,
        overdraft_limit: null,
        legal_entity_id: values[7] ? String(values[7]) : null,
      });
      return one({ id });
    }

    if (lower.startsWith("insert into public.bank_accounts")) {
      this.bankAccountUpserts.push({ sql, values });
      const id = String(values[0]);
      const acct = this.accounts.get(id);
      if (acct) {
        acct.has_bank_extension = true;
        if (values[4] !== null && values[4] !== undefined) {
          acct.available_balance = Number(values[4]).toFixed(2);
        }
        if (values[5] !== null && values[5] !== undefined) {
          acct.balance_as_of = String(values[5]);
        }
        if (values[6] !== null && values[6] !== undefined) {
          acct.overdraft_limit = Number(values[6]).toFixed(2);
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (lower.startsWith("insert into public.bank_transactions")) {
      this.bankTxnInserts.push(values);
      return one({ id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}` });
    }

    if (lower.startsWith("insert into public.mapping_reviews")) {
      this.reviews.push({
        issueType: String(values[3]),
        severity: String(values[4]),
        message: String(values[5]),
        suggestedMapping: JSON.parse(String(values[6])) as Record<string, unknown>,
      });
      return { rows: [], rowCount: 1 };
    }

    if (
      lower.startsWith("insert into public.source_workbooks") ||
      lower.startsWith("insert into public.source_sheets") ||
      lower.startsWith("insert into public.import_rows") ||
      lower.startsWith("insert into public.audit_logs")
    ) {
      return one({ id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}` });
    }

    if (lower.startsWith("update public.import_rows")) {
      this.mappingStatuses.set(String(values[0]), String(values[1]));
      return { rows: [], rowCount: 1 };
    }

    if (lower.startsWith("update public.source_workbooks")) {
      return { rows: [], rowCount: 1 };
    }

    return empty;
  }
}

const mapCounters = (r: MapperResult) => ({
  rowsStaged: r.rowsStaged,
  rowsMapped: r.rowsMapped,
  rowsNeedsReview: r.rowsNeedsReview,
  rowsRejected: r.rowsRejected,
  rowsBlockedByParent: r.rowsBlockedByParent,
  rowsUndetermined: r.rowsUndetermined,
  reviewsOpened: r.reviewsOpened,
  perTable: r.perTable,
});

describe("F8.5b · Bellek-İçi 4 Durumlu 06_BANKA_HESAPLARI Açılış Otoritesi ve dryRun=write Paritesi", () => {
  const IBAN_TL = computeSyntheticTurkishIban("00015", "0000000000085001");

  it("Durum 1 & 2: FIN-03 açılışı olmayan hesap normal yazılır; FIN-03 (15.000 TRY + 500.99) varken boş V2 tekrarı 0 review ile açılışı ve T+1 alanlarını korur", async () => {
    const newWb = await buildBankV2Workbook({
      accounts: [
        {
          external_id: "BNK-NEW-NULL",
          banka: "Vakıfbank",
          hesap_adi: "Yeni Vadesiz TL",
          iban: IBAN_TL,
          para_birimi: "TRY",
          acilis_bakiyesi: null,
        },
      ],
    });
    const parsedNew = parseWorkbook(newWb.workbook);

    const dryNew = await mapWorkbook(
      new BankAuthorityFakeClient({ readOnly: true }) as unknown as Parameters<typeof mapWorkbook>[0],
      parsedNew,
      { filename: "day1.xlsx", actorId: ACTOR_ID, dryRun: true },
    );
    const writeNewFake = new BankAuthorityFakeClient({ readOnly: false });
    const writeNew = await mapWorkbook(
      writeNewFake as unknown as Parameters<typeof mapWorkbook>[0],
      parsedNew,
      { filename: "day1.xlsx", actorId: ACTOR_ID, dryRun: false },
    );
    expect(mapCounters(dryNew)).toEqual(mapCounters(writeNew));
    expect(writeNew.reviewsOpened).toBe(0);
    expect(writeNew.perTable.bank_accounts).toEqual({ inserted: 1, updated: 0 });
    const newAcctId = writeNewFake.externalKeys.get("bank_accounts/BNK-NEW-NULL")!;
    expect(writeNewFake.accounts.get(newAcctId)?.opening_balance).toBeNull();

    // Durum 2: FIN-03 sonrasında açılış bakiyesi (15000.00) + opening_journal_entry_id + T+1 ekstre bakiyesi mevcut.
    const fin03SeedAccount: MockCashAccountRow = {
      id: "00000000-0000-4000-8000-000000000601",
      name: "Yeni Vadesiz TL",
      currency: "TRY",
      opening_balance: "15000.00",
      opening_journal_entry_id: "00000000-0000-4000-9000-000000000599",
      has_bank_extension: true,
      iban_normalized: IBAN_TL,
      available_balance: "22500.00",
      balance_as_of: "2026-11-29T18:00:00.000Z",
      overdraft_limit: "50000.00",
      legal_entity_id: null,
    };
    const drySeed = new BankAuthorityFakeClient({
      readOnly: true,
      externalKeys: { "bank_accounts/BNK-NEW-NULL": fin03SeedAccount.id },
      accounts: [fin03SeedAccount],
    });
    const writeSeed = new BankAuthorityFakeClient({
      readOnly: false,
      externalKeys: { "bank_accounts/BNK-NEW-NULL": fin03SeedAccount.id },
      accounts: [fin03SeedAccount],
    });

    const dryDay2 = await mapWorkbook(
      drySeed as unknown as Parameters<typeof mapWorkbook>[0],
      parsedNew,
      { filename: "day2-blank-replay.xlsx", actorId: ACTOR_ID, dryRun: true },
    );
    const writeDay2 = await mapWorkbook(
      writeSeed as unknown as Parameters<typeof mapWorkbook>[0],
      parsedNew,
      { filename: "day2-blank-replay.xlsx", actorId: ACTOR_ID, dryRun: false },
    );

    expect(mapCounters(dryDay2)).toEqual(mapCounters(writeDay2));
    expect(writeDay2.reviewsOpened).toBe(0);
    expect(writeDay2.rowsNeedsReview).toBe(0);
    expect(writeDay2.perTable.bank_accounts).toEqual({ inserted: 0, updated: 1 });

    // SQL coalesce koruması ve opening_balance / 500.99 / T+1 bakiyelerinin korunumu
    expect(writeSeed.cashAccountUpdates).toHaveLength(1);
    expect(writeSeed.cashAccountUpdates[0]!.sql.toLowerCase()).toContain(
      "opening_balance = coalesce($6, opening_balance)",
    );
    expect(writeSeed.bankAccountUpserts[0]!.sql.toLowerCase()).toContain(
      "available_balance = coalesce(excluded.available_balance, public.bank_accounts.available_balance)",
    );
    const preserved = writeSeed.accounts.get(fin03SeedAccount.id)!;
    expect(preserved.opening_balance).toBe("15000.00");
    expect(preserved.opening_journal_entry_id).toBe("00000000-0000-4000-9000-000000000599");
    expect(preserved.available_balance).toBe("22500.00");
    expect(preserved.balance_as_of).toBe("2026-11-29T18:00:00.000Z");
    expect(preserved.overdraft_limit).toBe("50000.00");
  });

  it("Durum 3: Aynı tutar (15.000,00 TRY) geldiğinde idempotent eşleşir (0 inceleme)", async () => {
    const fin03SeedAccount: MockCashAccountRow = {
      id: "00000000-0000-4000-8000-000000000602",
      name: "Ana TL",
      currency: "TRY",
      opening_balance: "15000.00",
      opening_journal_entry_id: "00000000-0000-4000-9000-000000000599",
      has_bank_extension: true,
      iban_normalized: IBAN_TL,
      available_balance: "22500.00",
      balance_as_of: "2026-11-29T18:00:00.000Z",
      overdraft_limit: "50000.00",
      legal_entity_id: null,
    };

    const sameAmountWb = await buildBankV2Workbook({
      accounts: [
        {
          external_id: "BNK-MATCH",
          banka: "Vakıfbank",
          hesap_adi: "Ana TL",
          iban: IBAN_TL,
          para_birimi: "TRY",
          acilis_bakiyesi: 15000,
        },
      ],
    });
    const parsed = parseWorkbook(sameAmountWb.workbook);

    const dry = await mapWorkbook(
      new BankAuthorityFakeClient({
        readOnly: true,
        externalKeys: { "bank_accounts/BNK-MATCH": fin03SeedAccount.id },
        accounts: [fin03SeedAccount],
      }) as unknown as Parameters<typeof mapWorkbook>[0],
      parsed,
      { filename: "day3-match.xlsx", actorId: ACTOR_ID, dryRun: true },
    );
    const writeFake = new BankAuthorityFakeClient({
      readOnly: false,
      externalKeys: { "bank_accounts/BNK-MATCH": fin03SeedAccount.id },
      accounts: [fin03SeedAccount],
    });
    const written = await mapWorkbook(
      writeFake as unknown as Parameters<typeof mapWorkbook>[0],
      parsed,
      { filename: "day3-match.xlsx", actorId: ACTOR_ID, dryRun: false },
    );

    expect(mapCounters(dry)).toEqual(mapCounters(written));
    expect(written.reviewsOpened).toBe(0);
    expect(written.rowsMapped).toBe(1);
    expect(written.perTable.bank_accounts).toEqual({ inserted: 0, updated: 1 });
  });

  it("Durum 4: Çelişen tutar (22.000 / 0) veya para birimi (USD) writeBankAccount'u ASLA çağırmaz, cross_source_opening_balance_conflict açar ve 07_BANKA_HAREKETLERI dahil pariteyi korur", async () => {
    const IBAN_USD_CONFLICT = computeSyntheticTurkishIban("00015", "0000000000085002");
    const acctA: MockCashAccountRow = {
      id: "00000000-0000-4000-8000-000000000603",
      name: "FIN03 Çelişki Tutar Hesabı",
      currency: "TRY",
      opening_balance: "15000.00",
      opening_journal_entry_id: "00000000-0000-4000-9000-000000000599",
      has_bank_extension: true,
      iban_normalized: IBAN_TL,
      available_balance: "22500.00",
      balance_as_of: null,
      overdraft_limit: null,
      legal_entity_id: null,
    };
    const acctB: MockCashAccountRow = {
      id: "00000000-0000-4000-8000-000000000604",
      name: "FIN03 Çelişki Döviz Hesabı",
      currency: "TRY",
      opening_balance: "8000.00",
      opening_journal_entry_id: "00000000-0000-4000-9000-000000000600",
      has_bank_extension: true,
      iban_normalized: IBAN_USD_CONFLICT,
      available_balance: null,
      balance_as_of: null,
      overdraft_limit: null,
      legal_entity_id: null,
    };

    const conflictWb = await buildBankV2Workbook({
      accounts: [
        {
          // İlk kez V2 ile gelen ama FIN-03'te IBAN ile zaten var olan hesap + çelişen tutar + bağlı 07 hareketi
          external_id: "BNK-CONFLICT-AMT",
          banka: "Vakıfbank",
          hesap_adi: "FIN03 Çelişki Tutar Hesabı",
          iban: IBAN_TL,
          para_birimi: "TRY",
          acilis_bakiyesi: 22000,
        },
        {
          // Mevcut TRY hesap ama V2 para birimi USD (acilis_bakiyesi boş olsa bile çelişir!)
          external_id: "BNK-CONFLICT-CCY",
          banka: "Garanti",
          hesap_adi: "FIN03 Çelişki Döviz Hesabı",
          iban: IBAN_USD_CONFLICT,
          para_birimi: "USD",
          acilis_bakiyesi: null,
        },
      ],
      transactions: [
        {
          external_id: "HRK-CONFLICT-01",
          account_external_id: "BNK-CONFLICT-AMT",
          islem_tarihi: "2026-11-30",
          aciklama: "Müşteri EFT",
          yon: "inflow",
          tutar: 4500,
          para_birimi: "TRY",
        },
      ],
    });
    const parsed = parseWorkbook(conflictWb.workbook);

    const dry = await mapWorkbook(
      new BankAuthorityFakeClient({
        readOnly: true,
        accounts: [acctA, acctB],
      }) as unknown as Parameters<typeof mapWorkbook>[0],
      parsed,
      { filename: "conflict.xlsx", actorId: ACTOR_ID, dryRun: true },
    );
    const writeFake = new BankAuthorityFakeClient({
      readOnly: false,
      accounts: [acctA, acctB],
    });
    const written = await mapWorkbook(
      writeFake as unknown as Parameters<typeof mapWorkbook>[0],
      parsed,
      { filename: "conflict.xlsx", actorId: ACTOR_ID, dryRun: false },
    );

    expect(mapCounters(dry)).toEqual(mapCounters(written));
    expect(written.rowsNeedsReview).toBe(2);
    expect(written.reviewsOpened).toBe(2);
    expect(written.rowsMapped).toBe(1); // Yalnız 07_BANKA_HAREKETLERI yazıldı
    expect(written.perTable.bank_accounts).toBeUndefined();
    expect(written.perTable.bank_transactions).toEqual({ inserted: 1, updated: 0 });

    // writeBankAccount HİÇ çağrılmadı (0 cash_accounts/bank_accounts mutasyonu!)
    expect(writeFake.cashAccountUpdates).toHaveLength(0);
    expect(writeFake.cashAccountInserts).toHaveLength(0);
    expect(writeFake.bankAccountUpserts).toHaveLength(0);
    expect(writeFake.externalKeys.has("bank_accounts/BNK-CONFLICT-AMT")).toBe(false);
    expect(writeFake.externalKeys.has("bank_accounts/BNK-CONFLICT-CCY")).toBe(false);
    expect(writeFake.bankTxnInserts).toHaveLength(1);

    expect(writeFake.reviews).toHaveLength(2);
    expect(writeFake.reviews[0]).toMatchObject({
      issueType: "cross_source_opening_balance_conflict",
      severity: "high",
      suggestedMapping: { sheet: "06_BANKA_HESAPLARI", row: 2, column: "Açılış Bakiyesi" },
    });
    expect(writeFake.reviews[0]!.message).toContain("FIN-03");
    expect(writeFake.reviews[0]!.message).toContain("Flag, Never Mutate");

    expect(writeFake.reviews[1]).toMatchObject({
      issueType: "cross_source_opening_balance_conflict",
      severity: "high",
      suggestedMapping: { sheet: "06_BANKA_HESAPLARI", row: 3, column: "Para Birimi" },
    });
    expect([...writeFake.mappingStatuses.values()].filter((s) => s === "needs_review")).toHaveLength(2);
  });
});

describe.runIf(DISPOSABLE_DB_URL !== null)(
  "F8.5b · Harcanabilir PostgreSQL 16.14 (126/0126) Üzerinde FIN-03 + 500.99 + 4 Yönlü Sağlık + preview=confirm Kanıtı",
  () => {
    let pool: Pool;
    let actorId: string;

    const RESET_TABLES = [
      "import_external_keys",
      "mapping_reviews",
      "import_rows",
      "source_cells",
      "source_sheets",
      "bank_transaction_match_candidates",
      "bank_transactions",
      "bank_accounts",
      "cash_accounts",
      "payment_run_items",
      "payment_runs",
      "payment_instances",
      "payments",
      "check_events",
      "check_bordros",
      "checks",
      "loan_installments",
      "loans",
      "cashflow_lines",
      "cashflow_months",
      "invoice_allocations",
      "invoices",
      "orders",
      "products",
      "projects",
      "budget_lines",
      "budgets",
      "fx_positions",
      "fx_rate_snapshots",
      "production_parts",
      "cost_model_items",
      "cost_models",
      "machine_assets",
      "facility_movements",
      "credit_facilities",
      "management_journal_lines",
      "management_journal_entries",
      "source_workbooks",
      "parties",
      "categories",
    ];

    async function wipeBankAndStaging(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("set local session_replication_role = 'replica'");
        await client.query(
          `update public.accounting_periods
              set status = 'open',
                  locked_at = null,
                  locked_by = null,
                  lock_fingerprint = null,
                  reopened_at = null,
                  reopened_by = null,
                  reopen_reason = null
            where status <> 'open'`,
        );
        await client.query(
          `do $$
           declare
             v_tbl text;
             v_has_rows boolean;
           begin
             foreach v_tbl in array $q$${`{${RESET_TABLES.join(",")}}`}$q$::text[] loop
               execute format('select exists (select 1 from public.%I limit 1)', v_tbl) into v_has_rows;
               if v_has_rows then
                 execute format('delete from public.%I', v_tbl);
               end if;
             end loop;
           end $$`,
        );
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    beforeAll(async () => {
      pool = new Pool({
        connectionString: DISPOSABLE_DB_URL!,
        max: 2,
      });
      const dbRes = await pool.query<{ d: string }>("select current_database() as d");
      const currentDb = dbRes.rows[0]!.d;
      if (!isDisposableDatabaseName(currentDb)) {
        throw new Error(`GÜVENLİK İHLALİ: '${currentDb}' harcanabilir doğrulama DB'si değil!`);
      }
      const userRes = await pool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role)
         values ('f85b-finance-mgr', 'DISABLED-NOT-A-CREDENTIAL', 'F8.5b Finance Manager', 'finance_manager')
         on conflict (username) do update set role = 'finance_manager'
         returning id::text as id`,
      );
      actorId = userRes.rows[0]!.id;
    }, SUBPROCESS_TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (pool) {
        await pool.end();
      }
    });

    it(
      "F85-DEF-01 tam döngüsü: Gün 1 boş V2 -> FIN-03 (15.000 TRY + 500.99) + T+1 -> Gün 2 boş tekrar (0 mutasyon, 4/4 aligned) -> idempotent -> çelişen tutar & döviz (Flag, Never Mutate)",
      async () => {
        await wipeBankAndStaging();
        const ibanMain = computeSyntheticTurkishIban("00015", "0000000000085101");

        // ── GÜN 1: V2 06_BANKA_HESAPLARI acilis_bakiyesi = null (BLANK != ZERO) ─────────────────
        const day1Wb = await buildBankV2Workbook({
          accounts: [
            {
              external_id: "F85B-BNK-MAIN",
              banka: "Vakıfbank",
              hesap_adi: "F85b Ana Vadesiz TL",
              iban: ibanMain,
              hesap_no: "85101-TL",
              para_birimi: "TRY",
              hesap_tipi: "bank_account",
              acilis_bakiyesi: null,
              guncel_bakiye: null,
              bakiye_tarihi: null,
              kredi_limiti: null,
              aktif: "EVET",
            },
          ],
        });

        const cPrev1 = await pool.connect();
        const prev1 = await previewImport(cPrev1, day1Wb.buffer, "day1-v2.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev1.release();
        expect(prev1.ok).toBe(true);
        if (!prev1.ok) throw new Error(prev1.rejection.message);

        const commit1 = await confirmImport(
          pool,
          day1Wb.buffer,
          "day1-v2.xlsx",
          actorId,
          prev1.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit1.ok).toBe(true);
        if (!commit1.ok) throw new Error(commit1.rejection.detail ?? commit1.rejection.message);
        expect(verifyPreviewCommitParity(prev1.report, commit1.outcome.result).matches).toBe(true);

        const unknownAfterDay1 = await loadUnknownOpeningAccountCount(pool);
        expect(unknownAfterDay1.totalUnknown).toBe(1);
        const healthAfterDay1 = await loadFourWaySubledgerHealth(pool);
        expect(healthAfterDay1.pillars.find((p) => p.key === "bank_102")?.status).toBe(
          "unknown_opening_balance",
        );
        expect(healthAfterDay1.alignedCount).toBe(3);

        const cashAcctId = (
          await pool.query<{ entity_id: string }>(
            `select entity_id::text from public.import_external_keys
              where entity_table = 'bank_accounts' and external_id = 'F85B-BNK-MAIN'`,
          )
        ).rows[0]!.entity_id;

        // ── FIN-03 + T+1 Ekstre: 15.000,00 TRY + 500.99 açılış fişi + ekstre bakiyesi ──────────
        const fin03Res = await upsertCashOrBankAccountWithOpeningBalance(
          pool,
          {
            cashAccountId: cashAcctId,
            name: "F85b Ana Vadesiz TL",
            kind: "bank",
            currency: "TRY",
            openingBalance: 15000.0,
            openingBalanceDate: "2026-11-01",
            iban: ibanMain,
            bankName: "Vakıfbank",
            accountNumber: "85101-TL",
            overdraftLimit: 50000.0,
          },
          actorId,
        );
        expect(fin03Res.openingBalance).toBe(15000);
        expect(fin03Res.openingJournalEntryId).toBeTruthy();

        // T+1 banka ekstresinden gelmiş güncel bakiye & tarih
        await pool.query(
          `update public.bank_accounts
              set available_balance = 22500.00,
                  balance_as_of = '2026-11-29T18:00:00Z'::timestamptz
            where cash_account_id = $1`,
          [cashAcctId],
        );

        const healthAfterFin03 = await loadFourWaySubledgerHealth(pool);
        const bankPillarFin03 = healthAfterFin03.pillars.find((p) => p.key === "bank_102")!;
        expect(bankPillarFin03.status).toBe("aligned");
        expect(bankPillarFin03.subledgerTry).toBe(15000);
        expect(bankPillarFin03.glLedgerTry).toBe(15000);
        expect(bankPillarFin03.deltaTry).toBe(0);
        expect(healthAfterFin03.alignedCount).toBe(4);

        // ── GÜN 2 (G01): Aynı boş V2 dosyasının yeniden yüklenmesi ───────────────────────────────
        const cPrev2 = await pool.connect();
        const prev2 = await previewImport(cPrev2, day1Wb.buffer, "day2-v2-reupload.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev2.release();
        expect(prev2.ok).toBe(true);
        if (!prev2.ok) throw new Error(prev2.rejection.message);
        expect(prev2.report.counters.review).toBe(0);
        expect(prev2.report.counters.reviewsToOpen).toBe(0);
        expect(prev2.report.perTable.bank_accounts).toEqual({ inserted: 0, updated: 1 });

        const commit2 = await confirmImport(
          pool,
          day1Wb.buffer,
          "day2-v2-reupload.xlsx",
          actorId,
          prev2.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit2.ok).toBe(true);
        if (!commit2.ok) throw new Error(commit2.rejection.detail ?? commit2.rejection.message);
        const parity2 = verifyPreviewCommitParity(prev2.report, commit2.outcome.result);
        expect(parity2.matches, parity2.mismatches.join(" | ")).toBe(true);

        // FIN-03 opening_balance, 500.99 opening_journal_entry_id ve T+1 bank_accounts korunmalı!
        const snapAfterDay2 = (
          await pool.query<{
            opening_balance: string | null;
            opening_journal_entry_id: string | null;
            currency: string;
            available_balance: string | null;
            balance_as_of: string | null;
            overdraft_limit: string | null;
          }>(
            `select ca.opening_balance::text,
                    ca.opening_journal_entry_id::text,
                    ca.currency,
                    ba.available_balance::text,
                    to_char(ba.balance_as_of at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as balance_as_of,
                    ba.overdraft_limit::text
               from public.cash_accounts ca
               join public.bank_accounts ba on ba.cash_account_id = ca.id
              where ca.id = $1`,
            [cashAcctId],
          )
        ).rows[0]!;
        expect(snapAfterDay2).toEqual({
          opening_balance: "15000.00",
          opening_journal_entry_id: fin03Res.openingJournalEntryId,
          currency: "TRY",
          available_balance: "22500.00",
          balance_as_of: "2026-11-29T18:00:00Z",
          overdraft_limit: "50000.00",
        });

        // 500.99 fişi hâlâ posted ve dengeli
        const jeAfterDay2 = (
          await pool.query<{ status: string; eq_50099_credit: string }>(
            `select je.status,
                    coalesce(sum(jl.credit_try) filter (where ma.code = '500.99'), 0)::numeric(16,2)::text as eq_50099_credit
               from public.management_journal_entries je
               join public.management_journal_lines jl on jl.entry_id = je.id
               join public.management_accounts ma on ma.id = jl.account_id
              where je.id = $1::uuid
              group by je.status`,
            [fin03Res.openingJournalEntryId],
          )
        ).rows[0]!;
        expect(jeAfterDay2).toEqual({ status: "posted", eq_50099_credit: "15000.00" });

        const healthAfterDay2 = await loadFourWaySubledgerHealth(pool);
        expect(healthAfterDay2.alignedCount).toBe(4);
        expect(healthAfterDay2.pillars.find((p) => p.key === "bank_102")?.status).toBe("aligned");

        // ── GÜN 3A (Durum 3): Birebir aynı 15.000,00 TRY tutar ile idempotent eşleşme ───────────
        const day3MatchWb = await buildBankV2Workbook({
          accounts: [
            {
              external_id: "F85B-BNK-MAIN",
              banka: "Vakıfbank",
              hesap_adi: "F85b Ana Vadesiz TL",
              iban: ibanMain,
              hesap_no: "85101-TL",
              para_birimi: "TRY",
              hesap_tipi: "bank_account",
              acilis_bakiyesi: 15000.0,
              aktif: "EVET",
            },
          ],
        });
        const cPrev3a = await pool.connect();
        const prev3a = await previewImport(cPrev3a, day3MatchWb.buffer, "day3-match.xlsx", actorId, {
          role: "finance_manager",
        });
        cPrev3a.release();
        expect(prev3a.ok).toBe(true);
        if (!prev3a.ok) throw new Error(prev3a.rejection.message);
        expect(prev3a.report.counters.review).toBe(0);

        const commit3a = await confirmImport(
          pool,
          day3MatchWb.buffer,
          "day3-match.xlsx",
          actorId,
          prev3a.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit3a.ok).toBe(true);
        if (!commit3a.ok) throw new Error(commit3a.rejection.detail ?? commit3a.rejection.message);
        expect(verifyPreviewCommitParity(prev3a.report, commit3a.outcome.result).matches).toBe(true);
        expect(commit3a.outcome.result.reviewsOpened).toBe(0);

        // ── GÜN 3B (Durum 4): Çelişen tutar (22.000 / 0) ve çelişen döviz (USD) ──────────────
        // 1) Çelişen tutar (22.000,00 TRY vs 15.000,00 TRY)
        const conflictAmountWb = await buildBankV2Workbook({
          accounts: [
            {
              external_id: "F85B-BNK-MAIN",
              banka: "Vakıfbank",
              hesap_adi: "F85b DEĞİŞTİRİLMEMELİ",
              iban: ibanMain,
              hesap_no: "85101-TL",
              para_birimi: "TRY",
              hesap_tipi: "bank_account",
              acilis_bakiyesi: 22000.0,
              guncel_bakiye: 99999.0,
              aktif: "HAYIR",
            },
          ],
        });
        const cPrev3bAmt = await pool.connect();
        const prev3bAmt = await previewImport(
          cPrev3bAmt,
          conflictAmountWb.buffer,
          "day3-conflict-amt.xlsx",
          actorId,
          { role: "finance_manager" },
        );
        cPrev3bAmt.release();
        expect(prev3bAmt.ok).toBe(true);
        if (!prev3bAmt.ok) throw new Error(prev3bAmt.rejection.message);
        expect(prev3bAmt.report.counters.review).toBe(1);
        expect(prev3bAmt.report.counters.reviewsToOpen).toBe(1);
        expect(prev3bAmt.report.counters.create).toBe(0);
        expect(prev3bAmt.report.counters.update).toBe(0);

        const commit3bAmt = await confirmImport(
          pool,
          conflictAmountWb.buffer,
          "day3-conflict-amt.xlsx",
          actorId,
          prev3bAmt.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit3bAmt.ok).toBe(true);
        if (!commit3bAmt.ok) throw new Error(commit3bAmt.rejection.detail ?? commit3bAmt.rejection.message);
        const parity3bAmt = verifyPreviewCommitParity(prev3bAmt.report, commit3bAmt.outcome.result);
        expect(parity3bAmt.matches, parity3bAmt.mismatches.join(" | ")).toBe(true);

        // 2) Sıfır (`0`, BLANK != ZERO) tutar çelişkisi + 3) Para birimi (`USD`) çelişkisi
        const conflictZeroAndCcyWb = await buildBankV2Workbook({
          accounts: [
            {
              external_id: "F85B-BNK-MAIN",
              banka: "Vakıfbank",
              hesap_adi: "F85b SIFIR ÇELİŞKİ",
              iban: ibanMain,
              hesap_no: "85101-TL",
              para_birimi: "TRY",
              hesap_tipi: "bank_account",
              acilis_bakiyesi: 0,
              aktif: "EVET",
            },
            {
              // Yeni external_id ile ama IBAN üzerinden eşleşip USD döviz çelişkisini tetiklemeli
              external_id: "F85B-BNK-CCY-NEWKEY",
              banka: "Vakıfbank",
              hesap_adi: "F85b DÖVİZ ÇELİŞKİ",
              iban: ibanMain,
              hesap_no: "85101-TL",
              para_birimi: "USD",
              hesap_tipi: "bank_account",
              acilis_bakiyesi: null,
              aktif: "EVET",
            },
          ],
        });
        const cPrev3bCcy = await pool.connect();
        const prev3bCcy = await previewImport(
          cPrev3bCcy,
          conflictZeroAndCcyWb.buffer,
          "day3-conflict-zero-ccy.xlsx",
          actorId,
          { role: "finance_manager" },
        );
        cPrev3bCcy.release();
        expect(prev3bCcy.ok).toBe(true);
        if (!prev3bCcy.ok) throw new Error(prev3bCcy.rejection.message);
        expect(prev3bCcy.report.counters.review).toBe(2);

        const commit3bCcy = await confirmImport(
          pool,
          conflictZeroAndCcyWb.buffer,
          "day3-conflict-zero-ccy.xlsx",
          actorId,
          prev3bCcy.report.sha256,
          { role: "finance_manager" },
        );
        expect(commit3bCcy.ok).toBe(true);
        if (!commit3bCcy.ok) throw new Error(commit3bCcy.rejection.detail ?? commit3bCcy.rejection.message);
        expect(
          verifyPreviewCommitParity(prev3bCcy.report, commit3bCcy.outcome.result).matches,
        ).toBe(true);

        // Çakışan yeni external_id deftere bağlanmamış olmalı
        const newKeyBound = await pool.query(
          `select 1 from public.import_external_keys where entity_table = 'bank_accounts' and external_id = 'F85B-BNK-CCY-NEWKEY'`,
        );
        expect(newKeyBound.rowCount).toBe(0);

        // Tüm çelişki denemelerinden sonra hesap, bakiye, 500.99 fişi ve 4 yönlü sağlık 0 mutasyonla korunmuş olmalı!
        const finalSnap = (
          await pool.query<{
            name: string;
            currency: string;
            opening_balance: string | null;
            opening_journal_entry_id: string | null;
            is_active: boolean;
            available_balance: string | null;
            overdraft_limit: string | null;
          }>(
            `select ca.name,
                    ca.currency,
                    ca.opening_balance::text,
                    ca.opening_journal_entry_id::text,
                    ca.is_active,
                    ba.available_balance::text,
                    ba.overdraft_limit::text
               from public.cash_accounts ca
               join public.bank_accounts ba on ba.cash_account_id = ca.id
              where ca.id = $1`,
            [cashAcctId],
          )
        ).rows[0]!;
        expect(finalSnap).toEqual({
          name: "F85b Ana Vadesiz TL",
          currency: "TRY",
          opening_balance: "15000.00",
          opening_journal_entry_id: fin03Res.openingJournalEntryId,
          is_active: true,
          available_balance: "22500.00",
          overdraft_limit: "50000.00",
        });

        const cashPositions = await loadCashPositions(pool);
        expect(cashPositions).toHaveLength(1);
        expect(cashPositions[0]).toMatchObject({
          cashAccountId: cashAcctId,
          openingKnown: true,
          derivedBalance: 15000,
          statedBalance: 22500,
          overdraftLimit: 50000,
        });

        const healthFinal = await loadFourWaySubledgerHealth(pool);
        expect(healthFinal.alignedCount).toBe(4);
        expect(healthFinal.pillars.find((p) => p.key === "bank_102")).toMatchObject({
          status: "aligned",
          subledgerTry: 15000,
          glLedgerTry: 15000,
          deltaTry: 0,
        });

        // Açılan inceleme kayıtlarını doğrula
        const revRows = await pool.query<{
          issue_type: string;
          severity: string;
          status: string;
          col: string | null;
          mapping_status: string;
        }>(
          `select mr.issue_type,
                  mr.severity,
                  mr.status,
                  mr.suggested_mapping->>'column' as col,
                  ir.mapping_status
             from public.mapping_reviews mr
             join public.import_rows ir on ir.id = mr.import_row_id
            where mr.issue_type = 'cross_source_opening_balance_conflict'
            order by mr.created_at asc, ir.row_index asc`,
        );
        expect(revRows.rows).toEqual([
          {
            issue_type: "cross_source_opening_balance_conflict",
            severity: "high",
            status: "open",
            col: "Açılış Bakiyesi",
            mapping_status: "needs_review",
          },
          {
            issue_type: "cross_source_opening_balance_conflict",
            severity: "high",
            status: "open",
            col: "Açılış Bakiyesi",
            mapping_status: "needs_review",
          },
          {
            issue_type: "cross_source_opening_balance_conflict",
            severity: "high",
            status: "open",
            col: "Para Birimi",
            mapping_status: "needs_review",
          },
        ]);
      },
      SUBPROCESS_TEST_TIMEOUT_MS,
    );
  },
);
