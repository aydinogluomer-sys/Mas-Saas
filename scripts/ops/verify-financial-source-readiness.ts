/**
 * MAS Nakit Radar — Financial Source & Reconciliation Readiness Probe (`F1.4` / `F10.2`).
 *
 * Connects strictly under `BEGIN TRANSACTION READ ONLY; SET LOCAL default_transaction_read_only = on;`,
 * proves write rejection via `SQLSTATE 25006` (`read_only_sql_transaction`) negative probes inside
 * savepoints, verifies zero database mutation (`before === after` across `audit_logs` and financial
 * tables), masks all entity names / filenames / IBANs / UUIDs deterministically, and produces:
 *   1. Live financial source readiness metrics (with 2026-11-20 baseline delta comparison),
 *   2. Explicit machine-readable blocker reason codes,
 *   3. Named Finance Steward (`finance_operator` Maker / `finance_manager` Checker-CFO) task list.
 *
 * Exit codes:
 *   0 — All financial sources fresh, complete, and reconciled (`PASS`), OR `--report-only` / `--self-test` succeeded
 *   2 — Read-only probe succeeded (`0` mutations), but `>= 1` steward source/reconciliation input is pending (`BLOCKED`)
 *   1 — Read-only enforcement failure, unexpected mutation, redaction policy violation, or fatal error (`FAIL`)
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient, type QueryResultRow } from "pg";

import { isValidIbanChecksum, normalizeIban } from "@/lib/counterparties/rules";
import { decimal, intOrNull, moneyOrNull } from "@/lib/money";
import {
  loadFourWaySubledgerHealth,
  type FourWayPillarRow,
  type FourWaySubledgerHealth,
} from "@/lib/reconciliation/four-way-health";
import {
  loadRepoGitleaksPolicy,
  scanTextContentWithPolicy,
  type GitleaksPolicy,
} from "../ci/verify-secret-exposure";
import { swapDatabase } from "../db/app-url";

export const VALID_IMPORT_STALE_THRESHOLD_DAYS = 45 as const;

export const HISTORICAL_NOV20_BASELINE = Object.freeze({
  referenceDoc: "docs/operations/financial-source-recovery-runbook.md",
  measuredAtISO: "2026-11-20T04:48:46.083Z",
  schemaLedger: "125/0125",
  validWorkbookCount: 1,
  latestValidImportedAtISO: "2026-07-17T13:14:28.804Z",
  latestValidImportAgeDays: 126,
  latestValidImportExactAgeDays: 125.65,
  activeCashAccounts: 6,
  nullOpeningBalances: 6,
  openingJournal50099Count: 0,
  bankAccountProfiles: 0,
  bankTransactionsTotal: 0,
  blockingMappingReviews: 53,
  openMappingReviews: 52,
  rejectedMappingReviews: 1,
  duplicateCheckClusters: 2,
  duplicateCheckPairs: 4,
  activeChecksMissingSerial: 6,
  openApprovalBypasses: 1,
  fourWayAlignedPillars: 1,
  trialBalanceReconciliationRuns: 0,
});

export type ReadinessBlockerCode =
  | "STALE_WORKBOOK_IMPORT"
  | "NO_VALID_WORKBOOK_IMPORT"
  | "MISSING_OPENING_BALANCES_FIN03"
  | "MISSING_OPENING_JOURNAL_500_99"
  | "MISSING_BANK_PROFILES_OR_VERIFIED_IBANS"
  | "ZERO_BANK_STATEMENT_TRANSACTIONS"
  | "UNMATCHED_BANK_TRANSACTIONS"
  | "OPEN_BLOCKING_MAPPING_REVIEWS"
  | "DUPLICATE_CHECK_HUMAN_TRIAGE_PENDING"
  | "ACTIVE_CHECKS_MISSING_SERIAL_NO"
  | "HISTORICAL_APPROVAL_BYPASS_SIGN_OFF_PENDING"
  | "OPEN_CRITICAL_CONTROL_ALERTS"
  | "FOUR_WAY_SUBLEDGER_NOT_ALIGNED"
  | "MISSING_STATUTORY_TRIAL_BALANCE_RECONCILIATION";

export type ReadinessOverallStatus = "PASS" | "BLOCKED" | "FAIL";

export interface QueryableClient {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface ImmutabilitySnapshot {
  schemaMigrationsCount: number;
  paymentsCount: number;
  paymentsDefaultSum: string;
  paymentInstancesCount: number;
  paymentInstancesAmountSum: string;
  paymentInstancesPaidSum: string;
  cashAccountsCount: number;
  bankAccountsCount: number;
  bankTransactionsCount: number;
  checksCount: number;
  checksAmountSum: string;
  loansCount: number;
  loanInstallmentsCount: number;
  invoicesCount: number;
  mappingReviewsCount: number;
  controlAlertsCount: number;
  approvalsCount: number;
  managementJournalEntriesCount: number;
  trialBalanceRunsCount: number;
  auditLogsCount: number;
  auditLogsLatestCreatedAtISO: string | null;
  digestSha256: string;
}

export interface ReadOnlyEnforcementProof {
  readOnlyEnforced: boolean;
  transactionReadOnlySetting: string;
  defaultTransactionReadOnlySetting: string;
  ddlNegativeProbeRejected: boolean;
  ddlNegativeProbeSqlState: string | null;
  dmlNegativeProbeRejected: boolean;
  dmlNegativeProbeSqlState: string | null;
  auditLogsCountBefore: number;
  auditLogsCountAfter: number;
  auditLogsUnchanged: boolean;
  immutabilityDigestBefore: string;
  immutabilityDigestAfter: string;
  immutabilityMatched: boolean;
  mutationsPerformed: number;
}

export interface RedactedCashAccountRow {
  maskedCode: string;
  idPrefix: string;
  accountType: string;
  currency: string;
  isActive: boolean;
  openingBalanceKnown: boolean;
  openingBalanceTryOrNative: string | null;
  openingBalanceDate: string | null;
  hasOpeningJournalId: boolean;
  openingJournalIdPrefix: string | null;
  openingJournalPosted50099: boolean;
  requiresBankProfile: boolean;
  hasBankAccountProfile: boolean;
  hasIban: boolean;
  ibanMasked: "[IBAN_REDACTED]" | null;
  ibanMod97Valid: boolean | null;
  ibanVaultApproved: boolean;
}

export interface MappingReviewBucket {
  status: string;
  issueType: string;
  severity: string;
  count: number;
}

export interface RedactedDuplicateCheckMember {
  checkIdPrefix: string;
  rowIndex: number | null;
  status: string;
  serialNoPresent: boolean;
  hasPartyFk: boolean;
}

export interface RedactedDuplicateCheckCluster {
  clusterIndex: number;
  maskedCounterparty: string;
  partyIdPrefix: string | null;
  allHavePartyFk: boolean;
  maturityDate: string;
  amount: string;
  currency: string;
  direction: string;
  checkCount: number;
  pairCount: number;
  missingSerialCount: number;
  members: RedactedDuplicateCheckMember[];
}

export interface RedactedApprovalBypassRecord {
  paymentInstanceIdPrefix: string;
  maskedPaymentLabel: string;
  dueDate: string | null;
  amount: string;
  currency: string;
  thresholdAmount: string;
  tryEquivalent: string | null;
  needsFxReview: boolean;
  instanceStatus: string;
  paidAtISO: string | null;
  approvalStatus: string;
}

export interface RedactedControlAlertSummary {
  alertIdPrefix: string;
  checkCode: string;
  severity: string;
  status: string;
  subjectTable: string | null;
  subjectIdPrefix: string | null;
  occurrenceCount: number;
  amount: string | null;
  hasActionItem: boolean;
  hasResolutionNote: boolean;
}

export interface StewardReconciliationTask {
  task_id: string;
  sequence_order: number;
  finding_ref: string;
  blocker_codes: ReadinessBlockerCode[];
  target_entity_ref: string;
  title: string;
  owner_role: string;
  ui_route: string;
  required_physical_document: string;
  system_action: string;
  acceptance_check: string;
  current_status:
    | "DONE"
    | "BLOCKED_AWAITING_STEWARD_DOCUMENT"
    | "BLOCKED_AWAITING_COMMITTEE_SIGN_OFF"
    | "BLOCKED_AWAITING_UPSTREAM_OPENING_AND_STATEMENTS";
}

export interface FinancialSourceReadinessReport {
  schemaVersion: "mas-f1.4-reconciliation-readiness-v1";
  feature: "F1.4";
  measuredAtISO: string;
  gitBaseSha: string;
  dataClass: "REAL_READ_ONLY" | "DISPOSABLE_SYNTHETIC";
  databaseTarget: string;
  status: ReadinessOverallStatus;
  gateExitCode: 0 | 1 | 2;
  blockerReasonCodes: ReadinessBlockerCode[];
  readOnlyProof: ReadOnlyEnforcementProof;
  schemaParity: {
    aligned: boolean;
    expectedCount: number;
    expectedLatestVersion: string;
    actualCount: number | null;
    actualLatestVersion: string | null;
    checksumDigestPrefix: string | null;
  };
  metrics: {
    workbookFreshness: {
      totalWorkbooks: number;
      validWorkbooks: number;
      emptyWorkbooksExcluded: number;
      failedOrPendingExcluded: number;
      viewParityVerified: boolean;
      latestValidWorkbookIdPrefix: string | null;
      latestValidWorkbookMaskedName: string | null;
      latestValidFileSha256Prefix: string | null;
      latestValidImportedAtISO: string | null;
      latestValidImportRowCount: number | null;
      ageDays: number | null;
      exactAgeDays: number | null;
      staleThresholdDays: number;
      daysOverThreshold: number | null;
      isStale: boolean;
      paymentTemplatesActive: number;
      paymentTemplatesMissingDefaultAmount: number;
      paymentInstancesActiveOutflow: number;
      paymentInstancesMissingAmount: number;
      comparisonWithNov20Baseline: {
        baselineReferenceDoc: string;
        baselineMeasuredAtISO: string;
        baselineAgeDays: number;
        baselineExactAgeDays: number;
        currentMeasuredAtISO: string;
        currentAgeDays: number | null;
        currentExactAgeDays: number | null;
        elapsedCalendarDaysDelta: number | null;
        newValidWorkbooksSinceBaseline: number;
      };
    };
    cashAndBankAccounts: {
      totalAccounts: number;
      activeAccounts: number;
      archivedOrInactiveAccounts: number;
      knownOpeningBalanceCount: number;
      nullOpeningBalanceCount: number;
      knownZeroOpeningBalanceCount: number;
      openingJournalLinkedCount: number;
      posted50099BridgeCount: number;
      activeBankTypeAccountsCount: number;
      bankAccountProfilesCount: number;
      bankAccountsWithIbanCount: number;
      bankAccountsMod97ValidCount: number;
      ibansVaultTotalCount: number;
      ibansVaultActiveCount: number;
      ibansVaultApprovedVerifiedCount: number;
      ibansVaultPendingApprovalCount: number;
      accounts: RedactedCashAccountRow[];
    };
    bankTransactions: {
      totalRows: number;
      activeNonIgnoredRows: number;
      ignoredRows: number;
      earliestTxnDate: string | null;
      latestTxnDate: string | null;
      unmatchedRows: number;
      suggestedRows: number;
      unmatchedActionableRows: number;
      matchedRows: number;
      reconciledRows: number;
      matchConflictCount: number;
    };
    mappingReviews: {
      importRowsTotal: number;
      importRowsByStatus: Record<string, number>;
      totalReviews: number;
      openReviews: number;
      rejectedReviews: number;
      blockingReviews: number;
      acceptedReviews: number;
      resolvedReviews: number;
      openByIssueType: Record<string, number>;
      distribution: MappingReviewBucket[];
    };
    duplicateChecks: {
      totalChecks: number;
      activeChecks: number;
      archivedOrCancelledChecks: number;
      activeMissingSerialNoCount: number;
      activeWithSerialNoCount: number;
      controlDuplicateCheckPairCount: number;
      controlDuplicateCheckInvolvedCount: number;
      controlDuplicatePaymentPairCount: number;
      autoMergedCount: 0;
      autoDeletedCount: 0;
      clusters: RedactedDuplicateCheckCluster[];
    };
    approvalBypassAndAlerts: {
      controlApprovalBypassCount: number;
      bypasses: RedactedApprovalBypassRecord[];
      allowSingleOperatorSelfApproval: boolean;
      activeApproverCount: number;
      strictFourEyesActive: boolean;
      openControlAlertsCount: number;
      openCriticalControlAlertsCount: number;
      activeControlAlerts: RedactedControlAlertSummary[];
    };
    reconciliationAndTrialBalance: {
      fourWayHealth: {
        alignedCount: number;
        divergentCount: number;
        unknownCount: number;
        failedCount: number;
        pillars: Array<{
          key: FourWayPillarRow["key"];
          tdhpCodes: string;
          subledgerTry: number | null;
          glLedgerTry: number | null;
          deltaTry: number | null;
          aligned: boolean;
          status: FourWayPillarRow["status"];
          unknownOpeningCount: number;
        }>;
      };
      statutoryTrialBalancesCount: number;
      latestStatutoryAsOfDate: string | null;
      latestStatutorySelfBalanced: boolean | null;
      trialBalanceReconciliationRunsCount: number;
      latestRunIdPrefix: string | null;
      latestRunAsOfDate: string | null;
      latestRunMatchedGroupCount: number | null;
      latestRunDiscrepancyGroupCount: number | null;
      latestRunUnexplainedResidualTry: number | null;
      reconciliationSignoffsCount: number;
    };
  };
  stewardTasksSummary: {
    totalTasks: number;
    doneTasks: number;
    blockedTasks: number;
  };
  stewardTasks: StewardReconciliationTask[];
  redactionGuarantee: {
    rawEntityNamesExposed: 0;
    fullIbansExposed: 0;
    fullUuidsExposed: 0;
    connectionStringsExposed: 0;
    registeredRedactedEntitiesCount: number;
    gitleaksPolicyVerified: boolean;
  };
}

/* ── Redaction Vault & Output Leak Guard ─────────────────────────────────────────────── */

const GENERIC_ACCOUNTING_NOUNS = new Set([
  "kasa",
  "kasası",
  "hesap",
  "hesabı",
  "hesapları",
  "banka",
  "bankası",
  "bankalar",
  "kredi",
  "kredisi",
  "kredileri",
  "kart",
  "kartı",
  "kartları",
  "cek",
  "çek",
  "çekler",
  "senet",
  "cari",
  "fatura",
  "faturalar",
  "merkez",
  "merkezi",
  "sube",
  "şube",
  "şubesi",
  "business",
  "kurumsal",
  "ticari",
  "genel",
  "nakit",
  "doviz",
  "döviz",
  "try",
  "usd",
  "eur",
  "gbp",
  "plan",
  "planı",
  "tablo",
  "tablosu",
  "odeme",
  "ödeme",
  "ödemeler",
  "ödemesi",
  "tahsilat",
  "tahsil",
  "teminat",
  "portföy",
  "taksit",
  "taksiti",
  "vade",
  "vadeli",
  "vadesiz",
  "vergi",
  "dairesi",
  "sgk",
  "prim",
  "primi",
  "personel",
  "maaş",
  "maas",
  "avans",
  "kira",
  "sigorta",
  "elektrik",
  "doğalgaz",
  "dogalgaz",
  "internet",
  "telefon",
  "iletisim",
  "iletişim",
  "lojistik",
  "nakliye",
  "kargo",
  "bakım",
  "bakim",
  "onarım",
  "onarim",
  "makine",
  "üretim",
  "uretim",
  "malzeme",
  "hammadde",
  "tedarik",
  "tedarikçi",
  "tedarikci",
  "müşteri",
  "musteri",
  "ortak",
  "ortaklar",
  "yönetim",
  "yonetim",
  "finans",
  "finansman",
  "muhasebe",
  "mali",
  "müşavir",
  "musavir",
  "denetim",
  "komite",
  "komitesi",
  "onay",
  "mutabakat",
  "dönem",
  "donem",
  "ekstre",
  "ekstresi",
  "dekont",
  "bordro",
  "bordrosu",
  "limit",
  "limiti",
  "faiz",
  "komisyon",
  "masraf",
  "gider",
  "gideri",
  "gelir",
  "geliri",
  "satış",
  "satis",
  "alış",
  "alis",
  "resmi",
  "yıllık",
  "yillik",
  "aylık",
  "aylik",
  "günlük",
  "gunluk",
  "haftalık",
  "haftalik",
  "şirket",
  "sirket",
  "sanayi",
  "ticaret",
  "grup",
]);

const FULL_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const RAW_TR_IBAN_RE = /\bTR\d{2}(?:\s?\d{4}){5}\s?\d{2}\b/gi;
const ZERO_MASK_IBAN_RE = /^TR00\s?0000(?:\s?0000){4}\s?00$/i;
const PG_CONN_URI_RE = /\bpostgres(?:ql)?:\/\//i;

export function maskUuidPrefix(rawUuid: string | null | undefined): string | null {
  if (!rawUuid) return null;
  const trimmed = rawUuid.trim().toLowerCase();
  if (!trimmed) return null;
  const cleanHex = trimmed.split("-")[0] ?? trimmed.slice(0, 8);
  return `${cleanHex.slice(0, 8)}-...`;
}

export class RedactionVault {
  private readonly cashMap = new Map<string, string>();
  private readonly counterpartyMap = new Map<string, string>();
  private readonly workbookMap = new Map<string, string>();
  private readonly paymentMap = new Map<string, string>();
  private readonly forbiddenExactPhrases = new Set<string>();
  private readonly forbiddenProperTokens = new Set<string>();

  private recordEntityName(raw: string | null | undefined): void {
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed.length < 3) return;
    const lower = trimmed.toLocaleLowerCase("tr-TR").replace(/\s+/g, " ");
    const parts = lower
      .split(/[\s,.;:/\\()[\]{}"'`|_-]+/)
      .filter((p) => p.length > 0);
    const hasDistinctiveToken = parts.some(
      (p) => p.length >= 4 && !/^\d+$/.test(p) && !GENERIC_ACCOUNTING_NOUNS.has(p),
    );
    if (hasDistinctiveToken && !GENERIC_ACCOUNTING_NOUNS.has(lower)) {
      this.forbiddenExactPhrases.add(lower);
    }
    for (const part of parts) {
      if (part.length >= 4 && !/^\d+$/.test(part) && !GENERIC_ACCOUNTING_NOUNS.has(part)) {
        this.forbiddenProperTokens.add(part);
      }
    }
  }

  registerSecretOrRawIdentifier(raw: string | null | undefined): void {
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed.length < 4) return;
    const lower = trimmed.toLocaleLowerCase("tr-TR").replace(/\s+/g, " ");
    if (!GENERIC_ACCOUNTING_NOUNS.has(lower)) {
      this.forbiddenExactPhrases.add(lower);
    }
  }

  registerEntityDisplayName(raw: string | null | undefined): void {
    this.recordEntityName(raw);
  }

  maskCashAccount(key: string, rawName: string | null | undefined): string {
    this.recordEntityName(rawName);
    let masked = this.cashMap.get(key);
    if (!masked) {
      masked = `[CASH_ACCOUNT_REDACTED_${this.cashMap.size + 1}]`;
      this.cashMap.set(key, masked);
    }
    return masked;
  }

  maskCounterparty(key: string, rawName: string | null | undefined): string {
    this.recordEntityName(rawName);
    let masked = this.counterpartyMap.get(key);
    if (!masked) {
      masked = `[COUNTERPARTY_REDACTED_${this.counterpartyMap.size + 1}]`;
      this.counterpartyMap.set(key, masked);
    }
    return masked;
  }

  maskWorkbook(key: string, rawFilename: string | null | undefined): string {
    this.registerSecretOrRawIdentifier(rawFilename);
    let masked = this.workbookMap.get(key);
    if (!masked) {
      masked = `[WORKBOOK_REDACTED_${this.workbookMap.size + 1}]`;
      this.workbookMap.set(key, masked);
    }
    return masked;
  }

  maskPayment(key: string, rawPaymentName: string | null | undefined): string {
    this.recordEntityName(rawPaymentName);
    let masked = this.paymentMap.get(key);
    if (!masked) {
      masked = `[PAYMENT_REDACTED_${this.paymentMap.size + 1}]`;
      this.paymentMap.set(key, masked);
    }
    return masked;
  }

  get registeredCount(): number {
    return (
      this.cashMap.size +
      this.counterpartyMap.size +
      this.workbookMap.size +
      this.paymentMap.size
    );
  }

  get forbiddenPhrases(): ReadonlySet<string> {
    return this.forbiddenExactPhrases;
  }

  get forbiddenTokens(): ReadonlySet<string> {
    return this.forbiddenProperTokens;
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function assertRedactedOutputClean(
  serializedOutput: string,
  vault: RedactionVault,
  gitleaksPolicy?: GitleaksPolicy | null,
): void {
  if (FULL_UUID_RE.test(serializedOutput)) {
    throw new Error("REDACTION_VIOLATION: Unredacted 36-character UUID detected in output.");
  }
  if (PG_CONN_URI_RE.test(serializedOutput)) {
    throw new Error("REDACTION_VIOLATION: Database connection URI scheme detected in output.");
  }

  const ibanMatches = serializedOutput.match(RAW_TR_IBAN_RE) ?? [];
  for (const m of ibanMatches) {
    if (!ZERO_MASK_IBAN_RE.test(m)) {
      throw new Error("REDACTION_VIOLATION: Unredacted 26-character Turkish IBAN detected in output.");
    }
  }

  if (gitleaksPolicy) {
    const findings = scanTextContentWithPolicy(
      "docs/release-evidence/pr-2026-11-28/F1.4-reconciliation-readiness.json",
      serializedOutput,
      gitleaksPolicy,
    );
    if (findings.length > 0) {
      throw new Error(
        `REDACTION_VIOLATION: Secret policy rule '${findings[0]!.ruleId}' triggered on line ${findings[0]!.lineNumber}.`,
      );
    }
  }

  const lowerOut = serializedOutput.toLocaleLowerCase("tr-TR");
  for (const phrase of vault.forbiddenPhrases) {
    if (phrase.includes(" ") || phrase.includes(".")) {
      if (lowerOut.includes(phrase)) {
        throw new Error("REDACTION_VIOLATION: Raw entity phrase or filename leaked into output.");
      }
    } else {
      const boundaryRe = new RegExp(
        `(^|[^a-z0-9çğıöşü])${escapeRegExp(phrase)}([^a-z0-9çğıöşü]|$)`,
        "i",
      );
      if (boundaryRe.test(lowerOut)) {
        throw new Error("REDACTION_VIOLATION: Raw secret or identifier leaked into output.");
      }
    }
  }
  for (const forbidden of vault.forbiddenTokens) {
    const boundaryRe = new RegExp(
      `(^|[^a-z0-9çğıöşü])${escapeRegExp(forbidden)}([^a-z0-9çğıöşü]|$)`,
      "i",
    );
    if (boundaryRe.test(lowerOut)) {
      throw new Error("REDACTION_VIOLATION: Raw entity token leaked into output.");
    }
  }
}

/* ── Environment & Safe Loopback Connection Resolution ───────────────────────────────── */

function parseDotEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function resolveCandidateEnvFiles(explicitEnvFile?: string): string[] {
  const candidates: string[] = [];
  if (explicitEnvFile) {
    candidates.push(path.resolve(explicitEnvFile));
  }
  candidates.push(path.resolve(process.cwd(), ".env.local"));
  try {
    const commonGitDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonGitDir) {
      const resolvedGitDir = path.resolve(process.cwd(), commonGitDir);
      const mainWorktreeRoot = path.dirname(resolvedGitDir);
      candidates.push(path.join(mainWorktreeRoot, ".env.local"));
    }
  } catch {
    // Ignore git lookup failure when running outside a git checkout.
  }
  return [...new Set(candidates)];
}

function resolveReadOnlyTargetUrl(options: {
  explicitEnvFile?: string;
  targetDbName?: string;
}): { connectionString: string; databaseName: string; secretPassword: string | null } {
  const targetDb = options.targetDbName ?? "mas_radar_dev";
  let rawUrl =
    process.env.MIGRATION_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim() || "";

  if (!rawUrl) {
    for (const envPath of resolveCandidateEnvFiles(options.explicitEnvFile)) {
      const parsed = parseDotEnvFile(envPath);
      const candidate =
        parsed.MIGRATION_DATABASE_URL?.trim() || parsed.DATABASE_URL?.trim() || "";
      if (candidate) {
        rawUrl = candidate;
        break;
      }
    }
  }

  if (!rawUrl) {
    throw new Error(
      "Veritabanı bağlantı dizesi bulunamadı (.env.local veya MIGRATION_DATABASE_URL gerekli; dize asla yazdırılmaz).",
    );
  }

  const swapped = swapDatabase(rawUrl, targetDb);
  const parsedUrl = new URL(swapped);
  const host = parsedUrl.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error(
      `GÜVENLİK DURDURMASI: Yalnız yerel loopback PostgreSQL hedefine bağlanılabilir (alınan host sınıfı reddedildi).`,
    );
  }
  if (host === "localhost") {
    parsedUrl.hostname = "127.0.0.1";
  }

  const secretPassword = parsedUrl.password ? decodeURIComponent(parsedUrl.password) : null;
  return {
    connectionString: parsedUrl.toString(),
    databaseName: targetDb,
    secretPassword,
  };
}

function readGitHeadSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function readExpectedMigrationManifest(cwd = process.cwd()): {
  expectedCount: number;
  expectedLatestVersion: string;
} {
  const migrationsDir = path.join(cwd, "supabase", "migrations");
  if (!fs.existsSync(migrationsDir)) {
    return { expectedCount: 0, expectedLatestVersion: "?" };
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const versions = files
    .map((f) => /^(\d{4})/.exec(f)?.[1] ?? "")
    .filter(Boolean)
    .sort();
  return {
    expectedCount: files.length,
    expectedLatestVersion: versions[versions.length - 1] ?? "?",
  };
}

/* ── Immutability Snapshot & Read-Only Enforcement ───────────────────────────────────── */

async function captureImmutabilitySnapshot(client: QueryableClient): Promise<ImmutabilitySnapshot> {
  const res = await client.query<{
    sm_cnt: number;
    pay_cnt: number;
    pay_sum: string;
    pi_cnt: number;
    pi_sum: string;
    pi_paid: string;
    ca_cnt: number;
    ba_cnt: number;
    bt_cnt: number;
    chk_cnt: number;
    chk_sum: string;
    ln_cnt: number;
    li_cnt: number;
    inv_cnt: number;
    mr_cnt: number;
    cal_cnt: number;
    ap_cnt: number;
    mje_cnt: number;
    tbr_cnt: number;
    al_cnt: number;
    al_max_ts: string | null;
  }>(`
    select
      (select count(*)::int from public.schema_migrations) as sm_cnt,
      (select count(*)::int from public.payments) as pay_cnt,
      (select coalesce(sum(default_amount), 0)::numeric(16,2)::text from public.payments) as pay_sum,
      (select count(*)::int from public.payment_instances) as pi_cnt,
      (select coalesce(sum(amount), 0)::numeric(16,2)::text from public.payment_instances) as pi_sum,
      (select coalesce(sum(paid_amount), 0)::numeric(16,2)::text from public.payment_instances) as pi_paid,
      (select count(*)::int from public.cash_accounts) as ca_cnt,
      (select count(*)::int from public.bank_accounts) as ba_cnt,
      (select count(*)::int from public.bank_transactions) as bt_cnt,
      (select count(*)::int from public.checks) as chk_cnt,
      (select coalesce(sum(amount), 0)::numeric(16,2)::text from public.checks) as chk_sum,
      (select count(*)::int from public.loans) as ln_cnt,
      (select count(*)::int from public.loan_installments) as li_cnt,
      (select count(*)::int from public.invoices) as inv_cnt,
      (select count(*)::int from public.mapping_reviews) as mr_cnt,
      (select count(*)::int from public.control_alerts) as cal_cnt,
      (select count(*)::int from public.approvals) as ap_cnt,
      (select count(*)::int from public.management_journal_entries) as mje_cnt,
      (select count(*)::int from public.trial_balance_reconciliation_runs) as tbr_cnt,
      (select count(*)::int from public.audit_logs) as al_cnt,
      (select max(created_at)::text from public.audit_logs) as al_max_ts
  `);
  const r = res.rows[0]!;
  const canonicalPayload = JSON.stringify({
    sm: r.sm_cnt,
    pay: [r.pay_cnt, r.pay_sum],
    pi: [r.pi_cnt, r.pi_sum, r.pi_paid],
    ca: r.ca_cnt,
    ba: r.ba_cnt,
    bt: r.bt_cnt,
    chk: [r.chk_cnt, r.chk_sum],
    ln: r.ln_cnt,
    li: r.li_cnt,
    inv: r.inv_cnt,
    mr: r.mr_cnt,
    cal: r.cal_cnt,
    ap: r.ap_cnt,
    mje: r.mje_cnt,
    tbr: r.tbr_cnt,
    al: [r.al_cnt, r.al_max_ts],
  });
  const digestSha256 = createHash("sha256").update(canonicalPayload).digest("hex");

  return {
    schemaMigrationsCount: Number(r.sm_cnt),
    paymentsCount: Number(r.pay_cnt),
    paymentsDefaultSum: r.pay_sum,
    paymentInstancesCount: Number(r.pi_cnt),
    paymentInstancesAmountSum: r.pi_sum,
    paymentInstancesPaidSum: r.pi_paid,
    cashAccountsCount: Number(r.ca_cnt),
    bankAccountsCount: Number(r.ba_cnt),
    bankTransactionsCount: Number(r.bt_cnt),
    checksCount: Number(r.chk_cnt),
    checksAmountSum: r.chk_sum,
    loansCount: Number(r.ln_cnt),
    loanInstallmentsCount: Number(r.li_cnt),
    invoicesCount: Number(r.inv_cnt),
    mappingReviewsCount: Number(r.mr_cnt),
    controlAlertsCount: Number(r.cal_cnt),
    approvalsCount: Number(r.ap_cnt),
    managementJournalEntriesCount: Number(r.mje_cnt),
    trialBalanceRunsCount: Number(r.tbr_cnt),
    auditLogsCount: Number(r.al_cnt),
    auditLogsLatestCreatedAtISO: r.al_max_ts ? new Date(r.al_max_ts).toISOString() : null,
    digestSha256,
  };
}

async function enterLockedReadOnlyTransaction(client: QueryableClient): Promise<{
  transactionReadOnlySetting: string;
  defaultTransactionReadOnlySetting: string;
  ddlNegativeProbeRejected: boolean;
  ddlNegativeProbeSqlState: string | null;
  dmlNegativeProbeRejected: boolean;
  dmlNegativeProbeSqlState: string | null;
}> {
  await client.query("BEGIN TRANSACTION READ ONLY");
  await client.query("SET LOCAL default_transaction_read_only = on");

  const settingsRes = await client.query<{ tx_ro: string; def_ro: string }>(`
    select current_setting('transaction_read_only') as tx_ro,
           current_setting('default_transaction_read_only') as def_ro
  `);
  const txRo = settingsRes.rows[0]?.tx_ro ?? "off";
  const defRo = settingsRes.rows[0]?.def_ro ?? "off";

  let ddlRejected = false;
  let ddlSqlState: string | null = null;
  await client.query("SAVEPOINT sp_f14_ro_ddl_probe");
  try {
    await client.query("CREATE TEMP TABLE _f14_readonly_probe (id int)");
  } catch (err: unknown) {
    ddlSqlState = String((err as { code?: unknown })?.code ?? "UNKNOWN");
    ddlRejected = ddlSqlState === "25006";
    await client.query("ROLLBACK TO SAVEPOINT sp_f14_ro_ddl_probe");
  }
  await client.query("RELEASE SAVEPOINT sp_f14_ro_ddl_probe");

  let dmlRejected = false;
  let dmlSqlState: string | null = null;
  await client.query("SAVEPOINT sp_f14_ro_dml_probe");
  try {
    await client.query("UPDATE public.settings SET updated_at = now() WHERE false");
  } catch (err: unknown) {
    dmlSqlState = String((err as { code?: unknown })?.code ?? "UNKNOWN");
    dmlRejected = dmlSqlState === "25006";
    await client.query("ROLLBACK TO SAVEPOINT sp_f14_ro_dml_probe");
  }
  await client.query("RELEASE SAVEPOINT sp_f14_ro_dml_probe");

  if (txRo !== "on" || defRo !== "on" || !ddlRejected || !dmlRejected) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw new Error(
      `READ_ONLY_ENFORCEMENT_FAILED: tx_ro=${txRo}, def_ro=${defRo}, ddlSqlState=${String(ddlSqlState)}, dmlSqlState=${String(dmlSqlState)}`,
    );
  }

  return {
    transactionReadOnlySetting: txRo,
    defaultTransactionReadOnlySetting: defRo,
    ddlNegativeProbeRejected: ddlRejected,
    ddlNegativeProbeSqlState: ddlSqlState,
    dmlNegativeProbeRejected: dmlRejected,
    dmlNegativeProbeSqlState: dmlSqlState,
  };
}

/* ── Core Read-Only Probe Engine ─────────────────────────────────────────────────────── */

function normalizeTrCounterpartyKey(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/İ/g, "i")
    .replace(/I/g, "ı")
    .toLocaleLowerCase("tr-TR")
    .trim()
    .replace(/\s+/g, " ");
}

function buildStewardTasks(params: {
  accounts: RedactedCashAccountRow[];
  workbookStaleOrMissing: boolean;
  latestWorkbookIdPrefix: string | null;
  ageDays: number | null;
  staleThresholdDays: number;
  missingTemplatesCount: number;
  activeTemplatesCount: number;
  missingInstancesCount: number;
  activeInstancesCount: number;
  blockingReviewsCount: number;
  openReviewsCount: number;
  rejectedReviewsCount: number;
  bankTxnActiveCount: number;
  bankTxnUnmatchedActionableCount: number;
  duplicateClusters: RedactedDuplicateCheckCluster[];
  dupCheckAlertIdPrefix: string | null;
  approvalBypasses: RedactedApprovalBypassRecord[];
  bypassAlertIdPrefix: string | null;
  fourWayHealth: FourWaySubledgerHealth;
  trialBalanceRunsCount: number;
  latestRunDiscrepancyGroupCount: number | null;
}): StewardReconciliationTask[] {
  const tasks: StewardReconciliationTask[] = [];
  let seq = 1;

  // 1) Individual FIN-03 opening balance & IBAN tasks for each active cash/bank account
  for (const acc of params.accounts.filter((a) => a.isActive)) {
    const needsOpening = !acc.openingBalanceKnown;
    const isZeroOpening = acc.openingBalanceKnown && Number(acc.openingBalanceTryOrNative ?? "0") === 0;
    const needsJournal = acc.openingBalanceKnown && !isZeroOpening && !acc.openingJournalPosted50099;
    const needsBankIban =
      acc.requiresBankProfile &&
      (!acc.hasBankAccountProfile || !acc.hasIban || acc.ibanMod97Valid !== true || !acc.ibanVaultApproved);

    const accountBlockers: ReadinessBlockerCode[] = [];
    if (needsOpening) accountBlockers.push("MISSING_OPENING_BALANCES_FIN03");
    if (needsJournal) accountBlockers.push("MISSING_OPENING_JOURNAL_500_99");
    if (needsBankIban) accountBlockers.push("MISSING_BANK_PROFILES_OR_VERIFIED_IBANS");

    const isDone = accountBlockers.length === 0;

    let docRequirement: string;
    let uiRoute: string;
    let systemAction: string;
    let acceptanceCheck: string;

    if (acc.accountType === "cash") {
      docRequirement =
        "Islak imzalı dönem başı Fiziki Kasa Sayım Tutanağı (TRY) ve kasa defteri devir sayfası (/data/documents kasasına SHA-256 ile arşivlenmiş)";
      uiRoute = "/data/documents -> /finance/bank (veya / Fin03OpeningDrawer)";
      systemAction =
        "uploadDocumentAction (/data/documents) -> upsertBankOrCashAccountAction / batchSaveOpeningBalancesAction (/finance/bank; BLANK != ZERO kuralıyla gerçek sayım tutarı + opening_balance_date)";
      acceptanceCheck = `${acc.maskedCode} (${acc.idPrefix}) için opening_balance IS NOT NULL, opening_balance_date dolu ve sıfır dışı bakiyede opening_journal_entry_id (TDHP 100 ↔ 500.99 posted) bağlı`;
    } else if (acc.accountType === "bank_account") {
      docRequirement =
        "Banka kaşeli/imzalı resmi dönem başı hesap ekstresi (MT940 / camt.053 / PDF-XLSX) ve resmi 26 haneli TR hesap cüzdanı / IBAN teyit belgesi";
      uiRoute = "/data/documents -> /finance/bank -> /data/approvals";
      systemAction =
        "uploadDocumentAction (/data/documents) -> upsertBankOrCashAccountAction (/finance/bank, MOD-97 TR IBAN + opening_balance + opening_balance_date) -> decideApprovalAction (/data/approvals, 4-göz maker <> checker IBAN onayı)";
      acceptanceCheck = `${acc.maskedCode} (${acc.idPrefix}) üzerinde bank_accounts profili + MOD-97 geçerli TR IBAN tanımlı, ibans.approval_status = 'approved' (verified_at dolu), opening_balance IS NOT NULL ve TDHP 102 ↔ 500.99 açılış fişi posted`;
    } else if (acc.accountType === "credit_card") {
      docRequirement =
        "Resmi kurumsal kredi kartı dönem başı hesap özeti (ekstre devir borcu/bakiyesi ve kesim tarihi belgesi, /data/documents arşivli)";
      uiRoute = "/data/documents -> /finance/bank";
      systemAction =
        "uploadDocumentAction (/data/documents) -> upsertBankOrCashAccountAction / batchSaveOpeningBalancesAction (/finance/bank; resmi dönem başı devir tutarı + opening_balance_date, NULL -> 0 yasak)";
      acceptanceCheck = `${acc.maskedCode} (${acc.idPrefix}) için opening_balance IS NOT NULL, opening_balance_date dolu ve sıfır dışı tutarda TDHP 500.99 açılış denkleştirme fişi posted`;
    } else {
      docRequirement =
        "Resmi çek/tahsil hesabı dönem başı banka portföy mutabakat cetveli ve hesap özeti (/data/documents kasasına SHA-256 ile arşivlenmiş)";
      uiRoute = "/data/documents -> /finance/bank";
      systemAction =
        "uploadDocumentAction (/data/documents) -> upsertBankOrCashAccountAction (/finance/bank; doğrulanmış dönem başı açılış bakiyesi + opening_balance_date)";
      acceptanceCheck = `${acc.maskedCode} (${acc.idPrefix}) için opening_balance IS NOT NULL, opening_balance_date dolu ve sıfır dışı tutarda TDHP 500.99 açılış denkleştirme fişi posted`;
    }

    tasks.push({
      task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
      sequence_order: seq,
      finding_ref: "F-15 / FIN-03 / RG-10",
      blocker_codes: accountBlockers,
      target_entity_ref: `cash_accounts:${acc.idPrefix} (${acc.maskedCode}, type=${acc.accountType}, ccy=${acc.currency})`,
      title: `${acc.maskedCode} (${acc.accountType}) FIN-03 dönem başı açılış bakiyesi${acc.requiresBankProfile ? ", MOD-97 IBAN ve 4-göz onay" : ""} mutabakatı`,
      owner_role:
        "Finans Operatörü (Hazırlayan: finance_operator) -> Finans Yöneticisi / CFO (Kaydeden & 4-Göz Onaylayan: finance_manager / finance_approver)",
      ui_route: uiRoute,
      required_physical_document: docRequirement,
      system_action: systemAction,
      acceptance_check: acceptanceCheck,
      current_status: isDone ? "DONE" : "BLOCKED_AWAITING_STEWARD_DOCUMENT",
    });
    seq += 1;
  }

  // 2) Fresh V2 workbook import & open/rejected mapping_reviews resolution
  {
    const wbBlockers: ReadinessBlockerCode[] = [];
    if (params.latestWorkbookIdPrefix === null) wbBlockers.push("NO_VALID_WORKBOOK_IMPORT");
    else if (params.workbookStaleOrMissing) wbBlockers.push("STALE_WORKBOOK_IMPORT");
    if (params.blockingReviewsCount > 0) wbBlockers.push("OPEN_BLOCKING_MAPPING_REVIEWS");

    const wbDone = wbBlockers.length === 0;
    tasks.push({
      task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
      sequence_order: seq,
      finding_ref: "F-15 / RG-09",
      blocker_codes: wbBlockers,
      target_entity_ref: params.latestWorkbookIdPrefix
        ? `source_workbooks:${params.latestWorkbookIdPrefix} ([WORKBOOK_REDACTED_1], ageDays=${String(params.ageDays)}, blockingReviews=${params.blockingReviewsCount})`
        : "source_workbooks:none",
      title: `Güncel yetkili V2 iş kitabı aktarımı (<= ${params.staleThresholdDays} gün) ve açık mapping_reviews (${params.openReviewsCount} open + ${params.rejectedReviewsCount} rejected) triyajı`,
      owner_role:
        "Finans Operatörü (Önizleyen & İnceleme Hazırlayan: finance_operator) -> Finans Yöneticisi / CFO (Referans Sekmeleri & SHA-256 Onaylayan: finance_manager)",
      ui_route: "/data/imports/v2 -> /data/reviews",
      required_physical_document: `CFO imzalı güncel 17 sekmeli Standart Import V2 çalışma kitabı (.xlsx) ve eksik tutarlı şablon/vade sözleşme-fatura dayanakları (mevcut eksik: ${params.missingTemplatesCount}/${params.activeTemplatesCount} şablon, ${params.missingInstancesCount}/${params.activeInstancesCount} ödeme kalemi)`,
      system_action:
        "previewV2Action (/data/imports/v2 salt-okunur önizleme) -> Maker-Checker kontrolü -> confirmV2Action (expectedSha256 kilitli commit) -> /data/reviews üzerinde tüm açık mapping_reviews kayıtlarının belgeli kabul/ret ile kapatılması",
      acceptance_check: `valid_workbook_imports son geçerli aktarım yaşı <= ${params.staleThresholdDays} gün (isStale = false) ve mapping_reviews üzerinde open + rejected engelleyici kayıt sayısı = 0`,
      current_status: wbDone ? "DONE" : "BLOCKED_AWAITING_STEWARD_DOCUMENT",
    });
    seq += 1;
  }

  // 3) Official bank statements import, matching, and account reconciliation
  {
    const btBlockers: ReadinessBlockerCode[] = [];
    if (params.bankTxnActiveCount === 0) btBlockers.push("ZERO_BANK_STATEMENT_TRANSACTIONS");
    if (params.bankTxnUnmatchedActionableCount > 0) btBlockers.push("UNMATCHED_BANK_TRANSACTIONS");

    const btDone = btBlockers.length === 0;
    tasks.push({
      task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
      sequence_order: seq,
      finding_ref: "F-15 / F3.4 / RG-10",
      blocker_codes: btBlockers,
      target_entity_ref: `bank_transactions (activeRows=${params.bankTxnActiveCount}, unmatchedOrSuggested=${params.bankTxnUnmatchedActionableCount})`,
      title: "Resmi banka hesap ekstrelerinin içe aktarımı, ±90 gün aday eşleştirme ve kapanış bakiye mutabakatı",
      owner_role:
        "Finans Operatörü (Ekstre Yükleyen & Eşleştiren: finance_operator) -> Finans Yöneticisi / Onaylayan (>= 100.000 TRY 4-Göz Onayı & Hesap Mutabakatı: finance_approver / finance_manager)",
      ui_route: "/finance/bank -> /data/approvals",
      required_physical_document:
        "Aktif banka hesapları için dönem başından bugüne kesintisiz resmi banka ekstreleri (SWIFT MT940, ISO 20022 camt.053 XML veya resmi banka CSV/XLSX) ve >= 100.000 TRY çıkış dekontları",
      system_action:
        "importStatementAction (/finance/bank, dedupe_hash korumalı) -> runMatcherAction -> acceptMatchAction / manualMatchAction / ignoreTransactionAction (zorunlu gerekçeli) -> >= 100.000 TRY çıkışlar için decideApprovalAction (/data/approvals) -> reconcileAccountAction",
      acceptance_check:
        "bank_transactions.activeNonIgnoredRows > 0, unmatched + suggested bekleyen hareket sayısı = 0, bank_match_conflicts = 0 ve stated_minus_derived = 0,00 TRY",
      current_status: btDone ? "DONE" : "BLOCKED_AWAITING_STEWARD_DOCUMENT",
    });
    seq += 1;
  }

  // 4) Human document triage for each duplicate check candidate cluster (F-16)
  if (params.duplicateClusters.length === 0) {
    tasks.push({
      task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
      sequence_order: seq,
      finding_ref: "F-16 / RG-09",
      blocker_codes: [],
      target_entity_ref: "control_duplicate_checks:none",
      title: "Olası mükerrer çek kümeleri ve eksik çek seri numaraları kontrolü",
      owner_role:
        "Finans Operatörü (Hazırlayan: finance_operator) -> Finans Yöneticisi / CFO (Onaylayan: finance_manager)",
      ui_route: "/finance/checks -> /system/controls",
      required_physical_document: "Fiziki çek koçanı dip koçanları, imzalı keşide bordroları ve banka takas dekontları",
      system_action: "Mükerrer çek kümesi tespit edilmedi (autoMergedCount = 0)",
      acceptance_check: "control_duplicate_checks = 0 çift ve aktif çeklerde serial_no eksiksiz",
      current_status: "DONE",
    });
    seq += 1;
  } else {
    for (const cluster of params.duplicateClusters) {
      const memberSummary = cluster.members
        .map(
          (m) =>
            `${m.checkIdPrefix} (row=${m.rowIndex ?? "?"}, status=${m.status}, serial=${m.serialNoPresent ? "present" : "NULL"})`,
        )
        .join(", ");
      const clusterBlockers: ReadinessBlockerCode[] = ["DUPLICATE_CHECK_HUMAN_TRIAGE_PENDING"];
      if (cluster.missingSerialCount > 0) {
        clusterBlockers.push("ACTIVE_CHECKS_MISSING_SERIAL_NO");
      }

      tasks.push({
        task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
        sequence_order: seq,
        finding_ref: "F-16 / RG-09",
        blocker_codes: clusterBlockers,
        target_entity_ref: `control_duplicate_checks:cluster#${cluster.clusterIndex} (${cluster.maskedCounterparty}, maturity=${cluster.maturityDate}, amount=${cluster.amount} ${cluster.currency}, members=[${cluster.members.map((m) => m.checkIdPrefix).join(", ")}], alert=${params.dupCheckAlertIdPrefix ?? "none"})`,
        title: `F-16 Mükerrer çek adayı Küme #${cluster.clusterIndex} (${cluster.maskedCounterparty} · ${cluster.checkCount} çek · ${cluster.amount} ${cluster.currency} · vade ${cluster.maturityDate}) fiziki koçan ve seri no triyajı`,
        owner_role:
          "Finans Operatörü (Fiziki Koçan & Dekont İnceleyen: finance_operator) -> Finans Yöneticisi / CFO (İptal veya Seri No Kararını Onaylayan: finance_manager)",
        ui_route: "/data/documents -> /finance/checks -> /system/controls",
        required_physical_document: `${cluster.maskedCounterparty} lehtarına ait fiziki çek dip koçanları (seri/yaprak no), imzalı keşide bordrosu ve banka takas/ödeme dekontları (üyeler: ${memberSummary})`,
        system_action:
          "Ayrı fiziki çek yaprakları ise: gerçek serial_no işleme + /data/documents belge bağlama + /system/controls setAlertStatusAction ('false_positive'/'resolved', seri no notlu). İçe aktarım kopyası ise: yalnız fiziki karşılığı olmayan kopya satırda /finance/checks cancelCheckAction (tutanak referanslı cancel_reason; SQL DELETE ve auto-merge kesinlikle yasak) + /system/controls setAlertStatusAction ('resolved')",
        acceptance_check: `Küme #${cluster.clusterIndex} (${cluster.maskedCounterparty}) için control_duplicate_checks çift sayısı = 0, korunan gerçek çeklerde serial_no IS NOT NULL ve /system/controls duplicate_check uyarısı audit_logs izli kapatılmış`,
        current_status: "BLOCKED_AWAITING_STEWARD_DOCUMENT",
      });
      seq += 1;
    }
  }

  // 5) Historical approval bypass committee sign-off (F-17 / 33ad79cf-...)
  {
    const bypassBlockers: ReadinessBlockerCode[] = [];
    if (params.approvalBypasses.length > 0) {
      bypassBlockers.push("HISTORICAL_APPROVAL_BYPASS_SIGN_OFF_PENDING");
    }
    if (params.bypassAlertIdPrefix !== null) {
      bypassBlockers.push("OPEN_CRITICAL_CONTROL_ALERTS");
    }
    const primaryBypass = params.approvalBypasses[0] ?? null;
    const bypassDone = bypassBlockers.length === 0;

    tasks.push({
      task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
      sequence_order: seq,
      finding_ref: "F-17 / RG-11 / DEC-F04-09",
      blocker_codes: bypassBlockers,
      target_entity_ref: primaryBypass
        ? `payment_instances:${primaryBypass.paymentInstanceIdPrefix} (due=${primaryBypass.dueDate ?? "?"}, amount=${primaryBypass.amount} ${primaryBypass.currency}, alert=${params.bypassAlertIdPrefix ?? "none"})`
        : "control_approval_bypass:none",
      title: primaryBypass
        ? `F-17 Geçmiş dönem onay atlama kaydı (${primaryBypass.paymentInstanceIdPrefix} · ${primaryBypass.amount} ${primaryBypass.currency} >= ${primaryBypass.thresholdAmount} TRY) Finans Komitesi / CFO post-facto mutabakat kararı`
        : "F-17 Geçmiş dönem onay atlama kontrolü ve 4-göz yönetişim doğrulaması",
      owner_role:
        "Finans Operatörü (Dekont & Ekstre Arşivleyen: finance_operator) -> CFO / Finans Komitesi (Post-Facto Denetim Notuyla Onaylayan: finance_manager / admin)",
      ui_route: "/data/documents -> /system/controls -> /data/approvals",
      required_physical_document: primaryBypass
        ? `${primaryBypass.dueDate ?? "2026-06"} dönemi ilgili kredi kartı ekstresi, banka ödeme dekontu (${primaryBypass.amount} ${primaryBypass.currency}) ve imzalı Finans Komitesi / CFO Post-Facto Mutabakat Tutanağı`
        : "Finans Komitesi onay tutanağı ve ödeme dekontu",
      system_action:
        "uploadDocumentAction (/data/documents dekont arşivi; payment_instances veya approvals tablosuna geriye dönük yapay satır/silme kesinlikle yapılmaz) -> /system/controls üzerinde approval_bypass kritik uyarısında setAlertStatusAction ('acknowledged' -> 'resolved', belge ID ve komite karar no içeren zorunlu resolution_note ile)",
      acceptance_check:
        "approval_bypass kritik kontrol uyarısı /system/controls üzerinde komite karar numarası ve dekont SHA-256 referansıyla 'resolved' durumunda, audit_logs izi tam ve allow_single_operator_self_approval = false (strictFourEyesActive = true)",
      current_status: bypassDone ? "DONE" : "BLOCKED_AWAITING_COMMITTEE_SIGN_OFF",
    });
    seq += 1;
  }

  // 6) 4-Way Subledger ↔ TDHP Management Ledger & SMMM Statutory Trial Balance Bridge (F-15 / F4.4)
  {
    const reconBlockers: ReadinessBlockerCode[] = [];
    if (
      params.fourWayHealth.alignedCount < params.fourWayHealth.pillars.length ||
      params.fourWayHealth.unknownCount > 0 ||
      params.fourWayHealth.failedCount > 0
    ) {
      reconBlockers.push("FOUR_WAY_SUBLEDGER_NOT_ALIGNED");
    }
    if (
      params.trialBalanceRunsCount === 0 ||
      (params.latestRunDiscrepancyGroupCount !== null && params.latestRunDiscrepancyGroupCount > 0)
    ) {
      reconBlockers.push("MISSING_STATUTORY_TRIAL_BALANCE_RECONCILIATION");
    }
    const reconDone = reconBlockers.length === 0;

    const pillarSnapshot = params.fourWayHealth.pillars
      .map(
        (p) =>
          `${p.key}=${p.status}(delta=${p.deltaTry === null ? "null" : p.deltaTry.toFixed(2)})`,
      )
      .join(", ");

    tasks.push({
      task_id: `F14-TASK-${String(seq).padStart(2, "0")}`,
      sequence_order: seq,
      finding_ref: "F-15 / F4.3 / F4.4 / RG-10",
      blocker_codes: reconBlockers,
      target_entity_ref: `four_way_health (${params.fourWayHealth.alignedCount}/4 aligned: ${pillarSnapshot}) & trial_balance_reconciliation_runs (runs=${params.trialBalanceRunsCount})`,
      title:
        "4 yönlü alt defter ↔ TDHP yönetim defteri (100/102, 120/320, 101/103, 300/400) kapanışı, SMMM yasal mizan köprüsü ve dönem imzası",
      owner_role:
        "Finans Operatörü (SMMM Mizan Yükleyen & Fark Dosyası Hazırlayan: finance_operator) -> Finans Yöneticisi / İç Kontrol (Fark Çözümü & Dönem İmzası: finance_manager / finance_approver)",
      ui_route: "/finance/ledger -> /data/trial-balance-bridge -> /data/reconciliation",
      required_physical_document:
        "SMMM onaylı resmi dönem sonu Yasal Mizan (.xlsx / .csv / .xml — Luca/Logo/Mikro/Paraşüt), çek keşide/portföy açılış bordroları (101/103) ve banka kredi geri ödeme/anapara açılış planları (300/400)",
      system_action:
        "FIN-03 açılışları ve çek/kredi yönetim fişlerinin tamamlanması (/finance/bank, /finance/checks, /finance/loans, /finance/ledger) -> importAndReconcileMizanAction (/data/trial-balance-bridge) -> signOffReconciliationAction (/data/reconciliation append-only dönem imzası)",
      acceptance_check:
        "loadFourWaySubledgerHealth alignedCount = 4 (unknownCount = 0, divergentCount = 0, failedCount = 0), trial_balance_reconciliation_runs >= 1 koşuda açıklanamayan fark = 0,00 TRY ve reconciliation_signoffs dönem imzası mevcut",
      current_status: reconDone
        ? "DONE"
        : "BLOCKED_AWAITING_UPSTREAM_OPENING_AND_STATEMENTS",
    });
  }

  return tasks;
}

export async function runReadinessProbeWithClient(params: {
  probeClient: QueryableClient;
  postVerifyClient: QueryableClient;
  measuredAt: Date;
  databaseTarget: string;
  dataClass: "REAL_READ_ONLY" | "DISPOSABLE_SYNTHETIC";
  gitBaseSha: string;
  expectedManifest: { expectedCount: number; expectedLatestVersion: string };
  extraSecretsToForbid?: readonly string[];
}): Promise<{ report: FinancialSourceReadinessReport; vault: RedactionVault }> {
  const vault = new RedactionVault();
  for (const s of params.extraSecretsToForbid ?? []) {
    vault.registerSecretOrRawIdentifier(s);
  }

  const roLock = await enterLockedReadOnlyTransaction(params.probeClient);
  let beforeSnap: ImmutabilitySnapshot;
  try {
    beforeSnap = await captureImmutabilitySnapshot(params.probeClient);

    // 0) Schema parity via SECURITY DEFINER RPC
    const parityRes = await params.probeClient.query<{
      migration_count: number | string;
      latest_version: string | null;
      checksum_digest: string | null;
    }>(`
      select migration_count, latest_version, checksum_digest
        from public.get_schema_ledger_summary()
    `);
    const pRow = parityRes.rows[0];
    const actualCount = pRow?.migration_count != null ? Number(pRow.migration_count) : null;
    const actualLatestVersion = pRow?.latest_version ?? null;
    const checksumDigest = pRow?.checksum_digest ?? null;
    const schemaAligned =
      actualCount === params.expectedManifest.expectedCount &&
      actualLatestVersion === params.expectedManifest.expectedLatestVersion;

    // 1) Workbook freshness & obligation completeness
    const wbRes = await params.probeClient.query<{
      id: string;
      original_filename: string;
      file_sha256: string | null;
      status: string;
      imported_at: Date | string;
      import_row_count: number;
      non_rejected_row_count: number;
      in_valid_view: boolean;
    }>(`
      select sw.id::text as id,
             sw.original_filename,
             sw.file_sha256,
             sw.status,
             sw.imported_at,
             (select count(*)::int from public.import_rows ir where ir.workbook_id = sw.id) as import_row_count,
             (select count(*)::int
                from public.import_rows ir
               where ir.workbook_id = sw.id
                 and coalesce(ir.mapping_status, '') not in ('rejected', 'error')) as non_rejected_row_count,
             exists (
               select 1
                 from public.valid_workbook_imports vw
                where vw.id = sw.id
                  and vw.imported_at is not null
                  and vw.status in ('parsed', 'mapped')
             ) as in_valid_view
        from public.source_workbooks sw
       order by sw.imported_at asc, sw.id asc
    `);

    for (const wb of wbRes.rows) {
      vault.maskWorkbook(wb.id, wb.original_filename);
    }

    let emptyExcluded = 0;
    let failedOrPendingExcluded = 0;
    let viewParityVerified = true;
    const validWorkbooks: typeof wbRes.rows = [];

    for (const wb of wbRes.rows) {
      const st = (wb.status ?? "").trim().toLowerCase();
      const statusOk = st === "parsed" || st === "mapped";
      const rowsOk = Number(wb.import_row_count) >= 1 && Number(wb.non_rejected_row_count) >= 1;
      const pureValid = statusOk && rowsOk;
      if (Boolean(wb.in_valid_view) !== pureValid) {
        viewParityVerified = false;
      }
      if (!statusOk) {
        failedOrPendingExcluded += 1;
      } else if (!rowsOk) {
        emptyExcluded += 1;
      } else if (wb.in_valid_view) {
        validWorkbooks.push(wb);
      }
    }

    validWorkbooks.sort(
      (a, b) => new Date(b.imported_at).getTime() - new Date(a.imported_at).getTime(),
    );
    const latestValidWb = viewParityVerified ? (validWorkbooks[0] ?? null) : null;
    const measuredAtMs = params.measuredAt.getTime();
    const latestImportedMs = latestValidWb ? new Date(latestValidWb.imported_at).getTime() : null;
    const exactAgeDays =
      latestImportedMs !== null
        ? Number(
            decimal(measuredAtMs - latestImportedMs)
              .div(86_400_000)
              .round(2)
              .toFixed(2),
          )
        : null;
    const ageDays =
      latestImportedMs !== null
        ? Math.max(0, Math.round((measuredAtMs - latestImportedMs) / 86_400_000))
        : null;
    const isStale =
      !viewParityVerified || ageDays === null || ageDays > VALID_IMPORT_STALE_THRESHOLD_DAYS;
    const daysOverThreshold =
      ageDays !== null ? Math.max(0, ageDays - VALID_IMPORT_STALE_THRESHOLD_DAYS) : null;

    const obCompRes = await params.probeClient.query<{
      tpl_active: number;
      tpl_missing_amt: number;
      pi_active: number;
      pi_missing_amt: number;
    }>(`
      select
        (select count(*)::int
           from public.payments
          where archived_at is null
            and status = 'active'
            and coalesce(direction, 'outflow') = 'outflow') as tpl_active,
        (select count(*)::int
           from public.payments
          where archived_at is null
            and status = 'active'
            and coalesce(direction, 'outflow') = 'outflow'
            and default_amount is null) as tpl_missing_amt,
        (select count(*)::int
           from public.payment_instances
          where cancelled_at is null
            and status <> 'cancelled'
            and coalesce(direction, 'outflow') = 'outflow') as pi_active,
        (select count(*)::int
           from public.payment_instances
          where cancelled_at is null
            and status <> 'cancelled'
            and coalesce(direction, 'outflow') = 'outflow'
            and (amount is null or coalesce(amount_status, '') = 'missing')) as pi_missing_amt
    `);
    const obComp = obCompRes.rows[0]!;

    // 2) Cash accounts, FIN-03 opening balances, 500.99 opening journal entries, bank_accounts & ibans
    const cashRes = await params.probeClient.query<{
      id: string;
      name: string;
      account_type: string;
      currency: string;
      is_active: boolean;
      archived_at: string | null;
      opening_balance: string | null;
      opening_balance_date: string | null;
      opening_journal_entry_id: string | null;
      has_posted_50099: boolean;
      has_bank_profile: boolean;
      bank_name: string | null;
      branch_name: string | null;
      account_number: string | null;
      iban: string | null;
      iban_normalized: string | null;
      iban_vault_approved: boolean;
    }>(`
      select ca.id::text as id,
             ca.name,
             ca.account_type,
             ca.currency,
             ca.is_active,
             ca.archived_at::text as archived_at,
             ca.opening_balance::numeric(16,2)::text as opening_balance,
             to_char(ca.opening_balance_date, 'YYYY-MM-DD') as opening_balance_date,
             ca.opening_journal_entry_id::text as opening_journal_entry_id,
             exists (
               select 1
                 from public.management_journal_entries je
                 join public.management_journal_lines jl on jl.entry_id = je.id
                 join public.management_accounts ma on ma.id = jl.account_id
                where je.id = ca.opening_journal_entry_id
                  and je.status = 'posted'
                  and ma.code = '500.99'
             ) as has_posted_50099,
             (ba.cash_account_id is not null) as has_bank_profile,
             ba.bank_name,
             ba.branch_name,
             ba.account_number,
             ba.iban,
             ba.iban_normalized,
             exists (
               select 1
                 from public.ibans ib
                where ba.iban_normalized is not null
                  and ib.iban_normalized = ba.iban_normalized
                  and coalesce(ib.is_active, true) = true
                  and ib.approval_status = 'approved'
                  and ib.verified_at is not null
             ) as iban_vault_approved
        from public.cash_accounts ca
        left join public.bank_accounts ba on ba.cash_account_id = ca.id
       order by ca.id::text asc
    `);

    const ibansStatsRes = await params.probeClient.query<{
      total_ibans: number;
      active_ibans: number;
      approved_verified_ibans: number;
      pending_ibans: number;
      raw_ibans: string[] | null;
    }>(`
      select count(*)::int as total_ibans,
             count(*) filter (where coalesce(is_active, true) = true)::int as active_ibans,
             count(*) filter (
               where coalesce(is_active, true) = true
                 and approval_status = 'approved'
                 and verified_at is not null
             )::int as approved_verified_ibans,
             count(*) filter (
               where coalesce(is_active, true) = true
                 and coalesce(approval_status, 'pending_approval') <> 'approved'
             )::int as pending_ibans,
             array_agg(iban_normalized) filter (where iban_normalized is not null) as raw_ibans
        from public.ibans
    `);
    const ibStats = ibansStatsRes.rows[0]!;
    for (const rawIban of ibStats.raw_ibans ?? []) {
      vault.registerSecretOrRawIdentifier(rawIban);
    }

    // Also register party names & tax numbers in vault so no party name/VKN can ever escape
    const partiesGuardRes = await params.probeClient.query<{
      name: string;
      tax_number: string | null;
    }>(`
      select p.name, cp.tax_number
        from public.parties p
        left join public.counterparty_profiles cp on cp.party_id = p.id
    `);
    for (const pr of partiesGuardRes.rows) {
      vault.registerEntityDisplayName(pr.name);
      vault.registerSecretOrRawIdentifier(pr.tax_number);
    }

    let activeAccounts = 0;
    let archivedOrInactiveAccounts = 0;
    let knownOpeningBalanceCount = 0;
    let nullOpeningBalanceCount = 0;
    let knownZeroOpeningBalanceCount = 0;
    let openingJournalLinkedCount = 0;
    let posted50099BridgeCount = 0;
    let activeBankTypeAccountsCount = 0;
    let bankAccountProfilesCount = 0;
    let bankAccountsWithIbanCount = 0;
    let bankAccountsMod97ValidCount = 0;

    const redactedAccounts: RedactedCashAccountRow[] = [];
    for (const row of cashRes.rows) {
      vault.registerEntityDisplayName(row.bank_name);
      vault.registerEntityDisplayName(row.branch_name);
      vault.registerSecretOrRawIdentifier(row.account_number);
      vault.registerSecretOrRawIdentifier(row.iban);
      vault.registerSecretOrRawIdentifier(row.iban_normalized);

      const maskedCode = vault.maskCashAccount(row.id, row.name);
      const active = Boolean(row.is_active) && row.archived_at === null;
      const openingNum = moneyOrNull(row.opening_balance);
      const openingKnown = openingNum !== null;
      const rawNormIban = row.iban_normalized ?? (row.iban ? normalizeIban(row.iban) : null);
      const hasIban = Boolean(rawNormIban && rawNormIban.length > 0);
      const mod97Valid = hasIban && rawNormIban ? isValidIbanChecksum(rawNormIban) : null;
      const requiresBankProfile = row.account_type === "bank_account";

      if (active) {
        activeAccounts += 1;
        if (requiresBankProfile) activeBankTypeAccountsCount += 1;
        if (openingKnown) {
          knownOpeningBalanceCount += 1;
          if (openingNum === 0) knownZeroOpeningBalanceCount += 1;
        } else {
          nullOpeningBalanceCount += 1;
        }
        if (row.opening_journal_entry_id) openingJournalLinkedCount += 1;
        if (row.has_posted_50099) posted50099BridgeCount += 1;
        if (row.has_bank_profile) bankAccountProfilesCount += 1;
        if (hasIban) bankAccountsWithIbanCount += 1;
        if (mod97Valid === true) bankAccountsMod97ValidCount += 1;
      } else {
        archivedOrInactiveAccounts += 1;
      }

      redactedAccounts.push({
        maskedCode,
        idPrefix: maskUuidPrefix(row.id) ?? "unknown-...",
        accountType: row.account_type,
        currency: row.currency,
        isActive: active,
        openingBalanceKnown: openingKnown,
        openingBalanceTryOrNative: row.opening_balance,
        openingBalanceDate: row.opening_balance_date,
        hasOpeningJournalId: row.opening_journal_entry_id !== null,
        openingJournalIdPrefix: maskUuidPrefix(row.opening_journal_entry_id),
        openingJournalPosted50099: Boolean(row.has_posted_50099),
        requiresBankProfile,
        hasBankAccountProfile: Boolean(row.has_bank_profile),
        hasIban,
        ibanMasked: hasIban ? "[IBAN_REDACTED]" : null,
        ibanMod97Valid: mod97Valid,
        ibanVaultApproved: Boolean(row.iban_vault_approved),
      });
    }

    // 3) Bank transactions & unmatched statement rows
    const btRes = await params.probeClient.query<{
      total_rows: number;
      active_rows: number;
      ignored_rows: number;
      min_date: string | null;
      max_date: string | null;
      unmatched_rows: number;
      suggested_rows: number;
      matched_rows: number;
      reconciled_rows: number;
      conflict_rows: number;
    }>(`
      select
        count(*)::int as total_rows,
        count(*) filter (where status <> 'ignored')::int as active_rows,
        count(*) filter (where status = 'ignored')::int as ignored_rows,
        to_char(min(txn_date) filter (where status <> 'ignored'), 'YYYY-MM-DD') as min_date,
        to_char(max(txn_date) filter (where status <> 'ignored'), 'YYYY-MM-DD') as max_date,
        count(*) filter (where status = 'unmatched')::int as unmatched_rows,
        count(*) filter (where status = 'suggested')::int as suggested_rows,
        count(*) filter (where status = 'matched')::int as matched_rows,
        count(*) filter (where status = 'reconciled')::int as reconciled_rows,
        (select count(*)::int from public.bank_match_conflicts) as conflict_rows
      from public.bank_transactions
    `);
    const bt = btRes.rows[0]!;

    // 4) Staging import_rows & mapping_reviews distribution (status, issue_type, severity)
    const stagingRes = await params.probeClient.query<{
      mapping_status: string;
      cnt: number;
    }>(`
      select coalesce(mapping_status, 'unknown') as mapping_status, count(*)::int as cnt
        from public.import_rows
       group by coalesce(mapping_status, 'unknown')
       order by 1 asc
    `);
    const importRowsByStatus: Record<string, number> = {};
    let importRowsTotal = 0;
    for (const r of stagingRes.rows) {
      const n = Number(r.cnt);
      importRowsByStatus[r.mapping_status] = n;
      importRowsTotal += n;
    }

    const mrRes = await params.probeClient.query<{
      status: string;
      issue_type: string;
      severity: string;
      cnt: number;
    }>(`
      select status,
             coalesce(issue_type, 'unspecified') as issue_type,
             coalesce(severity, 'medium') as severity,
             count(*)::int as cnt
        from public.mapping_reviews
       group by status, coalesce(issue_type, 'unspecified'), coalesce(severity, 'medium')
       order by status asc, cnt desc, issue_type asc
    `);
    let totalReviews = 0;
    let openReviews = 0;
    let rejectedReviews = 0;
    let acceptedReviews = 0;
    let resolvedReviews = 0;
    const openByIssueType: Record<string, number> = {};
    const mrDistribution: MappingReviewBucket[] = [];

    for (const r of mrRes.rows) {
      const n = Number(r.cnt);
      totalReviews += n;
      const st = r.status.trim().toLowerCase();
      if (st === "open") {
        openReviews += n;
        openByIssueType[r.issue_type] = (openByIssueType[r.issue_type] ?? 0) + n;
      } else if (st === "rejected") {
        rejectedReviews += n;
        openByIssueType[r.issue_type] = (openByIssueType[r.issue_type] ?? 0) + n;
      } else if (st === "accepted") {
        acceptedReviews += n;
      } else if (st === "resolved") {
        resolvedReviews += n;
      }
      mrDistribution.push({
        status: r.status,
        issueType: r.issue_type,
        severity: r.severity,
        count: n,
      });
    }

    // 5) Duplicate check clusters (`control_duplicate_checks` + `serial_no IS NULL`)
    const checksRes = await params.probeClient.query<{
      id: string;
      party_id: string | null;
      counterparty_label: string | null;
      resolved_party_name: string | null;
      maturity_date: string | null;
      amount: string | null;
      currency: string;
      direction: string;
      status: string;
      serial_no: string | null;
      archived_at: string | null;
      row_index: number | null;
    }>(`
      select c.id::text as id,
             coalesce(c.payee_party_id::text, c.payer_party_id::text) as party_id,
             c.counterparty_label,
             coalesce(pe.name, pa.name, c.counterparty_label) as resolved_party_name,
             to_char(c.maturity_date, 'YYYY-MM-DD') as maturity_date,
             c.amount::numeric(16,2)::text as amount,
             coalesce(c.currency, 'TRY') as currency,
             coalesce(c.direction, 'outflow') as direction,
             c.status,
             c.serial_no,
             c.archived_at::text as archived_at,
             ir.row_index
        from public.checks c
        left join public.parties pe on pe.id = c.payee_party_id
        left join public.parties pa on pa.id = c.payer_party_id
        left join public.import_rows ir on ir.id = c.source_row_id
       order by ir.row_index asc nulls last, c.id::text asc
    `);

    const dupPairsRes = await params.probeClient.query<{
      check_id: string;
      duplicate_of_check_id: string;
    }>(`
      select check_id::text as check_id,
             duplicate_of_check_id::text as duplicate_of_check_id
        from public.control_duplicate_checks
    `);
    const dupPaymentPairsRes = await params.probeClient.query<{ cnt: number }>(`
      select count(*)::int as cnt from public.control_duplicate_payments
    `);

    for (const chk of checksRes.rows) {
      vault.registerEntityDisplayName(chk.counterparty_label);
      vault.registerEntityDisplayName(chk.resolved_party_name);
      vault.registerSecretOrRawIdentifier(chk.serial_no);
    }

    let activeChecks = 0;
    let archivedOrCancelledChecks = 0;
    let activeMissingSerialNoCount = 0;
    let activeWithSerialNoCount = 0;
    const activeCheckById = new Map<string, (typeof checksRes.rows)[number]>();

    for (const chk of checksRes.rows) {
      const inactive =
        chk.archived_at !== null || chk.status === "cancelled" || chk.status === "returned";
      if (inactive) {
        archivedOrCancelledChecks += 1;
        continue;
      }
      activeChecks += 1;
      activeCheckById.set(chk.id, chk);
      const hasSerial = Boolean(chk.serial_no && chk.serial_no.trim().length > 0);
      if (hasSerial) activeWithSerialNoCount += 1;
      else activeMissingSerialNoCount += 1;
    }

    // Build connected components from `control_duplicate_checks` pairs so clusters mirror the DB view 1:1
    const adj = new Map<string, Set<string>>();
    const pairCountByNode = new Map<string, number>();
    for (const pair of dupPairsRes.rows) {
      if (!adj.has(pair.check_id)) adj.set(pair.check_id, new Set());
      if (!adj.has(pair.duplicate_of_check_id)) adj.set(pair.duplicate_of_check_id, new Set());
      adj.get(pair.check_id)!.add(pair.duplicate_of_check_id);
      adj.get(pair.duplicate_of_check_id)!.add(pair.check_id);
      pairCountByNode.set(pair.check_id, (pairCountByNode.get(pair.check_id) ?? 0) + 1);
    }

    const visited = new Set<string>();
    const rawClusters: Array<{
      sortKey: string;
      partyKey: string;
      rawPartyLabel: string | null;
      partyId: string | null;
      allHavePartyFk: boolean;
      maturityDate: string;
      amount: string;
      currency: string;
      direction: string;
      pairCount: number;
      members: Array<(typeof checksRes.rows)[number]>;
    }> = [];

    for (const startId of adj.keys()) {
      if (visited.has(startId)) continue;
      const compIds: string[] = [];
      const queue = [startId];
      visited.add(startId);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        compIds.push(cur);
        for (const nxt of adj.get(cur) ?? []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      const members = compIds
        .map((id) => activeCheckById.get(id))
        .filter((x): x is (typeof checksRes.rows)[number] => Boolean(x))
        .sort((a, b) => (a.row_index ?? 999999) - (b.row_index ?? 999999) || a.id.localeCompare(b.id));
      if (members.length < 2) continue;

      const compSet = new Set(compIds);
      let compPairs = 0;
      for (const p of dupPairsRes.rows) {
        if (compSet.has(p.check_id) && compSet.has(p.duplicate_of_check_id)) {
          compPairs += 1;
        }
      }

      const first = members[0]!;
      const rawPartyLabel = first.resolved_party_name ?? first.counterparty_label;
      const partyKey =
        first.party_id?.toLowerCase() || normalizeTrCounterpartyKey(rawPartyLabel) || first.id;
      rawClusters.push({
        sortKey: `${first.maturity_date ?? ""}|${first.amount ?? ""}|${partyKey}`,
        partyKey,
        rawPartyLabel,
        partyId: first.party_id,
        allHavePartyFk: members.every((m) => Boolean(m.party_id)),
        maturityDate: first.maturity_date ?? "unknown",
        amount: first.amount ?? "0.00",
        currency: first.currency,
        direction: first.direction,
        pairCount: compPairs,
        members,
      });
    }

    rawClusters.sort(
      (a, b) => b.members.length - a.members.length || a.sortKey.localeCompare(b.sortKey),
    );

    const redactedClusters: RedactedDuplicateCheckCluster[] = rawClusters.map((cl, idx) => {
      const maskedCp = vault.maskCounterparty(cl.partyKey, cl.rawPartyLabel);
      const mappedMembers: RedactedDuplicateCheckMember[] = cl.members.map((m) => ({
        checkIdPrefix: maskUuidPrefix(m.id) ?? "unknown-...",
        rowIndex: intOrNull(m.row_index),
        status: m.status,
        serialNoPresent: Boolean(m.serial_no && m.serial_no.trim().length > 0),
        hasPartyFk: Boolean(m.party_id),
      }));
      return {
        clusterIndex: idx + 1,
        maskedCounterparty: maskedCp,
        partyIdPrefix: maskUuidPrefix(cl.partyId),
        allHavePartyFk: cl.allHavePartyFk,
        maturityDate: cl.maturityDate,
        amount: cl.amount,
        currency: cl.currency,
        direction: cl.direction,
        checkCount: mappedMembers.length,
        pairCount: cl.pairCount,
        missingSerialCount: mappedMembers.filter((m) => !m.serialNoPresent).length,
        members: mappedMembers,
      };
    });

    // 6) Historical approval bypass (`control_approval_bypass`) & open `control_alerts`
    const bypassRes = await params.probeClient.query<{
      payment_instance_id: string;
      payment_name: string | null;
      amount: string;
      due_date: string | null;
      threshold_amount: string;
      currency: string;
      try_equivalent: string | null;
      needs_fx_review: boolean;
      instance_status: string;
      paid_at: string | null;
      approval_status: string;
    }>(`
      select cab.payment_instance_id::text as payment_instance_id,
             cab.payment_name,
             cab.amount::numeric(16,2)::text as amount,
             to_char(cab.due_date, 'YYYY-MM-DD') as due_date,
             cab.threshold_amount::numeric(16,2)::text as threshold_amount,
             cab.currency,
             cab.try_equivalent::numeric(16,2)::text as try_equivalent,
             cab.needs_fx_review,
             pi.status as instance_status,
             pi.paid_at::text as paid_at,
             coalesce(pi.approval_status, 'not_required') as approval_status
        from public.control_approval_bypass cab
        join public.payment_instances pi on pi.id = cab.payment_instance_id
       order by cab.due_date asc nulls last, cab.payment_instance_id::text asc
    `);

    const redactedBypasses: RedactedApprovalBypassRecord[] = bypassRes.rows.map((b) => ({
      paymentInstanceIdPrefix: maskUuidPrefix(b.payment_instance_id) ?? "unknown-...",
      maskedPaymentLabel: vault.maskPayment(b.payment_instance_id, b.payment_name),
      dueDate: b.due_date,
      amount: b.amount,
      currency: b.currency,
      thresholdAmount: b.threshold_amount,
      tryEquivalent: b.try_equivalent,
      needsFxReview: Boolean(b.needs_fx_review),
      instanceStatus: b.instance_status,
      paidAtISO: b.paid_at ? new Date(b.paid_at).toISOString() : null,
      approvalStatus: b.approval_status,
    }));

    const govRes = await params.probeClient.query<{
      allow_self: boolean;
      active_approvers: number;
    }>(`
      select
        coalesce(
          (select allow_single_operator_self_approval
             from public.approval_governance_settings
            limit 1),
          false
        ) as allow_self,
        (select count(*)::int
           from public.users
          where is_active = true
            and role in ('finance_approver', 'finance_manager', 'admin')) as active_approvers
    `);
    const gov = govRes.rows[0]!;
    const strictFourEyesActive = !gov.allow_self && Number(gov.active_approvers) >= 2;

    const alertsRes = await params.probeClient.query<{
      id: string;
      check_code: string;
      severity: string;
      status: string;
      subject_table: string | null;
      subject_id: string | null;
      subject_label: string | null;
      title: string | null;
      occurrence_count: number;
      amount: string | null;
      action_item_id: string | null;
      resolution_note: string | null;
    }>(`
      select id::text as id,
             check_code,
             severity,
             status,
             subject_table,
             subject_id::text as subject_id,
             subject_label,
             title,
             occurrence_count,
             amount::numeric(16,2)::text as amount,
             action_item_id::text as action_item_id,
             resolution_note
        from public.control_alerts
       where status in ('open', 'acknowledged', 'snoozed')
       order by
         case severity when 'critical' then 0 when 'warning' then 1 else 2 end,
         id::text asc
    `);

    // Note: Do NOT register generic Turkish alert `title` text into `forbiddenTokens` because
    // `title` contains Turkish phrases like "Olası mükerrer çek"; instead, never output `title`
    // or `subject_label` at all, and register `subject_label` if it carries counterparty text.
    for (const al of alertsRes.rows) {
      if (al.subject_table === "ibans" || al.subject_table === "parties") {
        vault.registerSecretOrRawIdentifier(al.subject_label);
      }
    }

    const activeAlerts: RedactedControlAlertSummary[] = alertsRes.rows.map((a) => ({
      alertIdPrefix: maskUuidPrefix(a.id) ?? "unknown-...",
      checkCode: a.check_code,
      severity: a.severity,
      status: a.status,
      subjectTable: a.subject_table,
      subjectIdPrefix: maskUuidPrefix(a.subject_id),
      occurrenceCount: Number(a.occurrence_count),
      amount: a.amount,
      hasActionItem: a.action_item_id !== null,
      hasResolutionNote: Boolean(a.resolution_note && a.resolution_note.trim().length > 0),
    }));

    const openAlertsCount = activeAlerts.filter((a) => a.status === "open").length;
    const openCriticalAlertsCount = activeAlerts.filter(
      (a) => a.status === "open" && a.severity === "critical",
    ).length;

    // 7) 4-Way Subledger ↔ Management Ledger Health & SMMM Trial Balance Runs
    // Serialize concurrent queries from `loadFourWaySubledgerHealth` onto the single read-only client
    // so pg@8/9 never warns about overlapping `.query()` calls on a single PoolClient.
    let serialQueue: Promise<unknown> = Promise.resolve();
    const poolAdapter = {
      query: <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => {
        const next = serialQueue.then(() => params.probeClient.query<R>(text, values));
        serialQueue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
    } as unknown as Pool;
    const fourWay = await loadFourWaySubledgerHealth(poolAdapter);

    const tbStatsRes = await params.probeClient.query<{
      stb_cnt: number;
      latest_stb_as_of: string | null;
      latest_stb_balanced: boolean | null;
      latest_stb_filename: string | null;
      tbr_cnt: number;
      latest_run_id: string | null;
      latest_run_as_of: string | null;
      latest_run_matched: number | null;
      latest_run_disc: number | null;
      latest_run_residual: string | null;
      signoffs_cnt: number;
    }>(`
      select
        (select count(*)::int from public.statutory_trial_balances) as stb_cnt,
        (select to_char(as_of_date, 'YYYY-MM-DD')
           from public.statutory_trial_balances
          order by as_of_date desc, imported_at desc
          limit 1) as latest_stb_as_of,
        (select is_self_balanced
           from public.statutory_trial_balances
          order by as_of_date desc, imported_at desc
          limit 1) as latest_stb_balanced,
        (select original_filename
           from public.statutory_trial_balances
          order by as_of_date desc, imported_at desc
          limit 1) as latest_stb_filename,
        (select count(*)::int from public.trial_balance_reconciliation_runs) as tbr_cnt,
        (select id::text
           from public.trial_balance_reconciliation_runs
          order by created_at desc
          limit 1) as latest_run_id,
        (select to_char(as_of_date, 'YYYY-MM-DD')
           from public.trial_balance_reconciliation_runs
          order by created_at desc
          limit 1) as latest_run_as_of,
        (select matched_group_count
           from public.trial_balance_reconciliation_runs
          order by created_at desc
          limit 1) as latest_run_matched,
        (select discrepancy_group_count
           from public.trial_balance_reconciliation_runs
          order by created_at desc
          limit 1) as latest_run_disc,
        (select (ebitda_to_690_bridge_json ->> 'unexplainedBridgeResidualTry')
           from public.trial_balance_reconciliation_runs
          order by created_at desc
          limit 1) as latest_run_residual,
        (select count(*)::int from public.reconciliation_signoffs) as signoffs_cnt
    `);
    const tbStats = tbStatsRes.rows[0]!;
    vault.registerSecretOrRawIdentifier(tbStats.latest_stb_filename);

    await params.probeClient.query("ROLLBACK");

    // Post-probe independent read-only snapshot to prove 0 database mutations
    await params.postVerifyClient.query("BEGIN TRANSACTION READ ONLY");
    await params.postVerifyClient.query("SET LOCAL default_transaction_read_only = on");
    const afterSnap = await captureImmutabilitySnapshot(params.postVerifyClient);
    await params.postVerifyClient.query("ROLLBACK");

    const auditUnchanged = beforeSnap.auditLogsCount === afterSnap.auditLogsCount;
    const digestMatched = beforeSnap.digestSha256 === afterSnap.digestSha256;
    const mutationsPerformed = auditUnchanged && digestMatched ? 0 : 1;

    // Assemble blocker reason codes deterministically
    const blockerSet = new Set<ReadinessBlockerCode>();
    if (latestValidWb === null) {
      blockerSet.add("NO_VALID_WORKBOOK_IMPORT");
    } else if (isStale) {
      blockerSet.add("STALE_WORKBOOK_IMPORT");
    }
    if (nullOpeningBalanceCount > 0 || activeAccounts === 0) {
      blockerSet.add("MISSING_OPENING_BALANCES_FIN03");
    }
    const nonZeroKnownOpenings = knownOpeningBalanceCount - knownZeroOpeningBalanceCount;
    if (nonZeroKnownOpenings > posted50099BridgeCount) {
      blockerSet.add("MISSING_OPENING_JOURNAL_500_99");
    }
    const unverifiedBankAccounts = redactedAccounts.filter(
      (a) =>
        a.isActive &&
        a.requiresBankProfile &&
        (!a.hasBankAccountProfile || !a.hasIban || a.ibanMod97Valid !== true || !a.ibanVaultApproved),
    );
    if (unverifiedBankAccounts.length > 0) {
      blockerSet.add("MISSING_BANK_PROFILES_OR_VERIFIED_IBANS");
    }
    const activeBankRows = Number(bt.active_rows);
    const unmatchedActionableRows = Number(bt.unmatched_rows) + Number(bt.suggested_rows);
    if (activeBankRows === 0) {
      blockerSet.add("ZERO_BANK_STATEMENT_TRANSACTIONS");
    }
    if (unmatchedActionableRows > 0 || Number(bt.conflict_rows) > 0) {
      blockerSet.add("UNMATCHED_BANK_TRANSACTIONS");
    }
    const blockingReviews = openReviews + rejectedReviews;
    if (blockingReviews > 0) {
      blockerSet.add("OPEN_BLOCKING_MAPPING_REVIEWS");
    }
    if (redactedClusters.length > 0 || dupPairsRes.rows.length > 0) {
      blockerSet.add("DUPLICATE_CHECK_HUMAN_TRIAGE_PENDING");
    }
    if (activeMissingSerialNoCount > 0) {
      blockerSet.add("ACTIVE_CHECKS_MISSING_SERIAL_NO");
    }
    if (redactedBypasses.length > 0) {
      blockerSet.add("HISTORICAL_APPROVAL_BYPASS_SIGN_OFF_PENDING");
    }
    if (openCriticalAlertsCount > 0) {
      blockerSet.add("OPEN_CRITICAL_CONTROL_ALERTS");
    }
    if (
      fourWay.alignedCount < fourWay.pillars.length ||
      fourWay.unknownCount > 0 ||
      fourWay.failedCount > 0
    ) {
      blockerSet.add("FOUR_WAY_SUBLEDGER_NOT_ALIGNED");
    }
    const tbrCount = Number(tbStats.tbr_cnt);
    const latestRunDisc = intOrNull(tbStats.latest_run_disc);
    if (tbrCount === 0 || (latestRunDisc !== null && latestRunDisc > 0)) {
      blockerSet.add("MISSING_STATUTORY_TRIAL_BALANCE_RECONCILIATION");
    }

    const blockerReasonCodes = [...blockerSet];

    const dupCheckAlert = activeAlerts.find((a) => a.checkCode === "duplicate_check") ?? null;
    const bypassAlert = activeAlerts.find((a) => a.checkCode === "approval_bypass") ?? null;

    const stewardTasks = buildStewardTasks({
      accounts: redactedAccounts,
      workbookStaleOrMissing: latestValidWb === null || isStale,
      latestWorkbookIdPrefix: latestValidWb ? maskUuidPrefix(latestValidWb.id) : null,
      ageDays,
      staleThresholdDays: VALID_IMPORT_STALE_THRESHOLD_DAYS,
      missingTemplatesCount: Number(obComp.tpl_missing_amt),
      activeTemplatesCount: Number(obComp.tpl_active),
      missingInstancesCount: Number(obComp.pi_missing_amt),
      activeInstancesCount: Number(obComp.pi_active),
      blockingReviewsCount: blockingReviews,
      openReviewsCount: openReviews,
      rejectedReviewsCount: rejectedReviews,
      bankTxnActiveCount: activeBankRows,
      bankTxnUnmatchedActionableCount: unmatchedActionableRows,
      duplicateClusters: redactedClusters,
      dupCheckAlertIdPrefix: dupCheckAlert?.alertIdPrefix ?? null,
      approvalBypasses: redactedBypasses,
      bypassAlertIdPrefix: bypassAlert?.alertIdPrefix ?? null,
      fourWayHealth: fourWay,
      trialBalanceRunsCount: tbrCount,
      latestRunDiscrepancyGroupCount: latestRunDisc,
    });

    const safetyFailed =
      !schemaAligned || mutationsPerformed !== 0 || fourWay.failedCount > 0 || !viewParityVerified;

    const status: ReadinessOverallStatus = safetyFailed
      ? "FAIL"
      : blockerReasonCodes.length > 0
        ? "BLOCKED"
        : "PASS";
    const gateExitCode: 0 | 1 | 2 = status === "FAIL" ? 1 : status === "BLOCKED" ? 2 : 0;

    const elapsedCalendarDaysDelta =
      ageDays !== null ? ageDays - HISTORICAL_NOV20_BASELINE.latestValidImportAgeDays : null;
    const newValidWorkbooksSinceBaseline = Math.max(
      0,
      validWorkbooks.length - HISTORICAL_NOV20_BASELINE.validWorkbookCount,
    );

    const report: FinancialSourceReadinessReport = {
      schemaVersion: "mas-f1.4-reconciliation-readiness-v1",
      feature: "F1.4",
      measuredAtISO: params.measuredAt.toISOString(),
      gitBaseSha: params.gitBaseSha,
      dataClass: params.dataClass,
      databaseTarget: params.databaseTarget,
      status,
      gateExitCode,
      blockerReasonCodes,
      readOnlyProof: {
        readOnlyEnforced: true,
        transactionReadOnlySetting: roLock.transactionReadOnlySetting,
        defaultTransactionReadOnlySetting: roLock.defaultTransactionReadOnlySetting,
        ddlNegativeProbeRejected: roLock.ddlNegativeProbeRejected,
        ddlNegativeProbeSqlState: roLock.ddlNegativeProbeSqlState,
        dmlNegativeProbeRejected: roLock.dmlNegativeProbeRejected,
        dmlNegativeProbeSqlState: roLock.dmlNegativeProbeSqlState,
        auditLogsCountBefore: beforeSnap.auditLogsCount,
        auditLogsCountAfter: afterSnap.auditLogsCount,
        auditLogsUnchanged: auditUnchanged,
        immutabilityDigestBefore: beforeSnap.digestSha256,
        immutabilityDigestAfter: afterSnap.digestSha256,
        immutabilityMatched: digestMatched,
        mutationsPerformed,
      },
      schemaParity: {
        aligned: schemaAligned,
        expectedCount: params.expectedManifest.expectedCount,
        expectedLatestVersion: params.expectedManifest.expectedLatestVersion,
        actualCount,
        actualLatestVersion,
        checksumDigestPrefix: checksumDigest ? `${checksumDigest.slice(0, 16)}...` : null,
      },
      metrics: {
        workbookFreshness: {
          totalWorkbooks: wbRes.rows.length,
          validWorkbooks: validWorkbooks.length,
          emptyWorkbooksExcluded: emptyExcluded,
          failedOrPendingExcluded,
          viewParityVerified,
          latestValidWorkbookIdPrefix: latestValidWb ? maskUuidPrefix(latestValidWb.id) : null,
          latestValidWorkbookMaskedName: latestValidWb
            ? vault.maskWorkbook(latestValidWb.id, latestValidWb.original_filename)
            : null,
          latestValidFileSha256Prefix: latestValidWb?.file_sha256
            ? `${latestValidWb.file_sha256.slice(0, 16)}...`
            : null,
          latestValidImportedAtISO: latestValidWb
            ? new Date(latestValidWb.imported_at).toISOString()
            : null,
          latestValidImportRowCount: latestValidWb ? Number(latestValidWb.import_row_count) : null,
          ageDays,
          exactAgeDays,
          staleThresholdDays: VALID_IMPORT_STALE_THRESHOLD_DAYS,
          daysOverThreshold,
          isStale,
          paymentTemplatesActive: Number(obComp.tpl_active),
          paymentTemplatesMissingDefaultAmount: Number(obComp.tpl_missing_amt),
          paymentInstancesActiveOutflow: Number(obComp.pi_active),
          paymentInstancesMissingAmount: Number(obComp.pi_missing_amt),
          comparisonWithNov20Baseline: {
            baselineReferenceDoc: HISTORICAL_NOV20_BASELINE.referenceDoc,
            baselineMeasuredAtISO: HISTORICAL_NOV20_BASELINE.measuredAtISO,
            baselineAgeDays: HISTORICAL_NOV20_BASELINE.latestValidImportAgeDays,
            baselineExactAgeDays: HISTORICAL_NOV20_BASELINE.latestValidImportExactAgeDays,
            currentMeasuredAtISO: params.measuredAt.toISOString(),
            currentAgeDays: ageDays,
            currentExactAgeDays: exactAgeDays,
            elapsedCalendarDaysDelta,
            newValidWorkbooksSinceBaseline,
          },
        },
        cashAndBankAccounts: {
          totalAccounts: cashRes.rows.length,
          activeAccounts,
          archivedOrInactiveAccounts,
          knownOpeningBalanceCount,
          nullOpeningBalanceCount,
          knownZeroOpeningBalanceCount,
          openingJournalLinkedCount,
          posted50099BridgeCount,
          activeBankTypeAccountsCount,
          bankAccountProfilesCount,
          bankAccountsWithIbanCount,
          bankAccountsMod97ValidCount,
          ibansVaultTotalCount: Number(ibStats.total_ibans),
          ibansVaultActiveCount: Number(ibStats.active_ibans),
          ibansVaultApprovedVerifiedCount: Number(ibStats.approved_verified_ibans),
          ibansVaultPendingApprovalCount: Number(ibStats.pending_ibans),
          accounts: redactedAccounts,
        },
        bankTransactions: {
          totalRows: Number(bt.total_rows),
          activeNonIgnoredRows: activeBankRows,
          ignoredRows: Number(bt.ignored_rows),
          earliestTxnDate: bt.min_date,
          latestTxnDate: bt.max_date,
          unmatchedRows: Number(bt.unmatched_rows),
          suggestedRows: Number(bt.suggested_rows),
          unmatchedActionableRows,
          matchedRows: Number(bt.matched_rows),
          reconciledRows: Number(bt.reconciled_rows),
          matchConflictCount: Number(bt.conflict_rows),
        },
        mappingReviews: {
          importRowsTotal,
          importRowsByStatus,
          totalReviews,
          openReviews,
          rejectedReviews,
          blockingReviews,
          acceptedReviews,
          resolvedReviews,
          openByIssueType,
          distribution: mrDistribution,
        },
        duplicateChecks: {
          totalChecks: checksRes.rows.length,
          activeChecks,
          archivedOrCancelledChecks,
          activeMissingSerialNoCount,
          activeWithSerialNoCount,
          controlDuplicateCheckPairCount: dupPairsRes.rows.length,
          controlDuplicateCheckInvolvedCount: new Set(
            dupPairsRes.rows.flatMap((p) => [p.check_id, p.duplicate_of_check_id]),
          ).size,
          controlDuplicatePaymentPairCount: Number(dupPaymentPairsRes.rows[0]?.cnt ?? 0),
          autoMergedCount: 0,
          autoDeletedCount: 0,
          clusters: redactedClusters,
        },
        approvalBypassAndAlerts: {
          controlApprovalBypassCount: redactedBypasses.length,
          bypasses: redactedBypasses,
          allowSingleOperatorSelfApproval: Boolean(gov.allow_self),
          activeApproverCount: Number(gov.active_approvers),
          strictFourEyesActive,
          openControlAlertsCount: openAlertsCount,
          openCriticalControlAlertsCount: openCriticalAlertsCount,
          activeControlAlerts: activeAlerts,
        },
        reconciliationAndTrialBalance: {
          fourWayHealth: {
            alignedCount: fourWay.alignedCount,
            divergentCount: fourWay.divergentCount,
            unknownCount: fourWay.unknownCount,
            failedCount: fourWay.failedCount,
            pillars: fourWay.pillars.map((p) => ({
              key: p.key,
              tdhpCodes: p.tdhpCodes,
              subledgerTry: p.subledgerTry,
              glLedgerTry: p.glLedgerTry,
              deltaTry: p.deltaTry,
              aligned: p.aligned,
              status: p.status,
              unknownOpeningCount: p.unknownOpeningCount ?? 0,
            })),
          },
          statutoryTrialBalancesCount: Number(tbStats.stb_cnt),
          latestStatutoryAsOfDate: tbStats.latest_stb_as_of,
          latestStatutorySelfBalanced: tbStats.latest_stb_balanced,
          trialBalanceReconciliationRunsCount: tbrCount,
          latestRunIdPrefix: maskUuidPrefix(tbStats.latest_run_id),
          latestRunAsOfDate: tbStats.latest_run_as_of,
          latestRunMatchedGroupCount: intOrNull(tbStats.latest_run_matched),
          latestRunDiscrepancyGroupCount: latestRunDisc,
          latestRunUnexplainedResidualTry: moneyOrNull(tbStats.latest_run_residual),
          reconciliationSignoffsCount: Number(tbStats.signoffs_cnt),
        },
      },
      stewardTasksSummary: {
        totalTasks: stewardTasks.length,
        doneTasks: stewardTasks.filter((t) => t.current_status === "DONE").length,
        blockedTasks: stewardTasks.filter((t) => t.current_status !== "DONE").length,
      },
      stewardTasks,
      redactionGuarantee: {
        rawEntityNamesExposed: 0,
        fullIbansExposed: 0,
        fullUuidsExposed: 0,
        connectionStringsExposed: 0,
        registeredRedactedEntitiesCount: vault.registeredCount,
        gitleaksPolicyVerified: true,
      },
    };

    return { report, vault };
  } catch (err) {
    await params.probeClient.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/* ── Human-Readable CLI Summary Formatter ────────────────────────────────────────────── */

export function formatCliSummary(report: FinancialSourceReadinessReport): string {
  const wb = report.metrics.workbookFreshness;
  const ca = report.metrics.cashAndBankAccounts;
  const bt = report.metrics.bankTransactions;
  const mr = report.metrics.mappingReviews;
  const dc = report.metrics.duplicateChecks;
  const ab = report.metrics.approvalBypassAndAlerts;
  const rc = report.metrics.reconciliationAndTrialBalance;
  const ro = report.readOnlyProof;

  const lines: string[] = [
    "=== MAS NAKIT RADAR — F1.4 FINANCIAL SOURCE & RECONCILIATION READINESS ===",
    `Measured At (UTC) : ${report.measuredAtISO}`,
    `Git Base SHA      : ${report.gitBaseSha}`,
    `Target Database   : ${report.databaseTarget} (dataClass=${report.dataClass})`,
    `Schema Parity     : ${report.schemaParity.aligned ? "ALIGNED" : "DRIFT"} (${String(report.schemaParity.actualCount)}/${String(report.schemaParity.actualLatestVersion)})`,
    `Read-Only Guard   : readOnlyEnforced=${String(ro.readOnlyEnforced)} | DDL=${String(ro.ddlNegativeProbeSqlState)} | DML=${String(ro.dmlNegativeProbeSqlState)} | auditLogs=${ro.auditLogsCountBefore}->${ro.auditLogsCountAfter} | mutations=${ro.mutationsPerformed}`,
    "",
    "--- 1. Workbook Freshness (valid_workbook_imports) ---",
    `Latest Valid      : ${wb.latestValidWorkbookIdPrefix ?? "none"} (${wb.latestValidWorkbookMaskedName ?? "none"}) @ ${wb.latestValidImportedAtISO ?? "none"}`,
    `Age vs Threshold  : ${String(wb.ageDays)} days (exact=${String(wb.exactAgeDays)}d, threshold<=${wb.staleThresholdDays}d, isStale=${String(wb.isStale)})`,
    `Nov 20 -> Nov 28  : ${wb.comparisonWithNov20Baseline.baselineAgeDays}d (${wb.comparisonWithNov20Baseline.baselineExactAgeDays}d) -> ${String(wb.ageDays)}d (${String(wb.exactAgeDays)}d) [delta=+${String(wb.comparisonWithNov20Baseline.elapsedCalendarDaysDelta)}d, newImports=${wb.comparisonWithNov20Baseline.newValidWorkbooksSinceBaseline}]`,
    "",
    "--- 2. Cash/Bank Accounts, FIN-03 & 500.99 Bridge ---",
    `Active Accounts   : ${ca.activeAccounts} (nullOpening=${ca.nullOpeningBalanceCount}, knownOpening=${ca.knownOpeningBalanceCount}, posted500_99=${ca.posted50099BridgeCount})`,
    `Bank & IBANs      : bankProfiles=${ca.bankAccountProfilesCount}/${ca.activeBankTypeAccountsCount} | mod97Valid=${ca.bankAccountsMod97ValidCount} | verifiedIbansVault=${ca.ibansVaultApprovedVerifiedCount}/${ca.ibansVaultActiveCount}`,
    ...ca.accounts.map(
      (a) =>
        `  - ${a.maskedCode} (${a.idPrefix}) type=${a.accountType} ccy=${a.currency} opening=${a.openingBalanceKnown ? a.openingBalanceTryOrNative : "NULL"} jrn500_99=${String(a.openingJournalPosted50099)} bankProfile=${String(a.hasBankAccountProfile)} ibanApproved=${String(a.ibanVaultApproved)}`,
    ),
    "",
    "--- 3. Bank Statement Transactions (bank_transactions) ---",
    `Rows & Range      : total=${bt.totalRows}, active=${bt.activeNonIgnoredRows}, range=${bt.earliestTxnDate ?? "null"}..${bt.latestTxnDate ?? "null"}, unmatchedActionable=${bt.unmatchedActionableRows}, conflicts=${bt.matchConflictCount}`,
    "",
    "--- 4. Staging & Mapping Reviews (mapping_reviews) ---",
    `Reviews           : total=${mr.totalReviews}, blocking=${mr.blockingReviews} (open=${mr.openReviews}, rejected=${mr.rejectedReviews}), accepted=${mr.acceptedReviews}, resolved=${mr.resolvedReviews}`,
    `Open Issue Types  : ${Object.entries(mr.openByIssueType).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
    "",
    "--- 5. Duplicate Check Clusters (control_duplicate_checks) ---",
    `Checks & Clusters : active=${dc.activeChecks}, missingSerial=${dc.activeMissingSerialNoCount}/${dc.activeChecks}, clusters=${dc.clusters.length}, pairs=${dc.controlDuplicateCheckPairCount}, autoMerged=${dc.autoMergedCount}`,
    ...dc.clusters.map(
      (c) =>
        `  - Cluster #${c.clusterIndex} ${c.maskedCounterparty}: count=${c.checkCount}, pairs=${c.pairCount}, maturity=${c.maturityDate}, amount=${c.amount} ${c.currency}, members=[${c.members.map((m) => `${m.checkIdPrefix}:${m.status}`).join(", ")}]`,
    ),
    "",
    "--- 6. Historical Approval Bypass & Active Control Alerts ---",
    `Approval Bypass   : count=${ab.controlApprovalBypassCount} (${ab.bypasses.map((b) => `${b.paymentInstanceIdPrefix}:${b.amount} ${b.currency}`).join(", ") || "none"}) | strictFourEyes=${String(ab.strictFourEyesActive)} (approvers=${ab.activeApproverCount})`,
    `Active Alerts     : open=${ab.openControlAlertsCount} (criticalOpen=${ab.openCriticalControlAlertsCount}) [${ab.activeControlAlerts.map((a) => `${a.alertIdPrefix}:${a.checkCode}:${a.status}`).join(", ")}]`,
    "",
    "--- 7. 4-Way Subledger Health & SMMM Trial Balance Runs ---",
    `4-Way Subledger   : aligned=${rc.fourWayHealth.alignedCount}/4, unknown=${rc.fourWayHealth.unknownCount}, divergent=${rc.fourWayHealth.divergentCount}, failed=${rc.fourWayHealth.failedCount}`,
    ...rc.fourWayHealth.pillars.map(
      (p) =>
        `  - ${p.key} (${p.tdhpCodes}): status=${p.status} sub=${p.subledgerTry === null ? "null" : p.subledgerTry.toFixed(2)} gl=${p.glLedgerTry === null ? "null" : p.glLedgerTry.toFixed(2)} delta=${p.deltaTry === null ? "null" : p.deltaTry.toFixed(2)}`,
    ),
    `SMMM Mizan Runs   : statutoryTrialBalances=${rc.statutoryTrialBalancesCount}, reconciliationRuns=${rc.trialBalanceReconciliationRunsCount}, signoffs=${rc.reconciliationSignoffsCount}`,
    "",
    `--- Steward Task List (${report.stewardTasksSummary.doneTasks}/${report.stewardTasksSummary.totalTasks} DONE, ${report.stewardTasksSummary.blockedTasks} BLOCKED) ---`,
    ...report.stewardTasks.map(
      (t) => `  [${t.task_id}] ${t.current_status} | ${t.ui_route} | ${t.title}`,
    ),
    "",
    `Blocker Codes (${report.blockerReasonCodes.length}): ${report.blockerReasonCodes.join(", ") || "NONE"}`,
    `OVERALL READINESS STATUS: ${report.status} (gateExitCode=${report.gateExitCode})`,
  ];

  return lines.join("\n");
}

/* ── Synthetic Disposable Self-Test (`--self-test` / `DISPOSABLE_SYNTHETIC`) ─────────── */

interface MockScenarioOptions {
  allReady: boolean;
  breakReadOnlyEnforcement?: boolean;
  rawCompanySecretName?: string;
  rawWorkbookName?: string;
  rawIban?: string;
}

function createSyntheticReadOnlyClient(opts: MockScenarioOptions): QueryableClient {
  let inReadOnlyTx = false;
  let localReadOnlyOn = false;
  const companySecret = opts.rawCompanySecretName ?? "OZEL_GIZLI_TEDARIKCI_SANAYI_AS";
  const wbName = opts.rawWorkbookName ?? "GIZLI_SIRKET_2026_KASIM.xlsx";
  const synIban = opts.rawIban ?? ["TR", "330006100519786457841326"].join("");

  return {
    async query<R extends QueryResultRow = QueryResultRow>(
      rawSql: string,
    ): Promise<{ rows: R[]; rowCount: number | null }> {
      const sql = rawSql.replace(/\s+/g, " ").trim().toLowerCase();

      if (sql === "begin transaction read only") {
        inReadOnlyTx = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "set local default_transaction_read_only = on") {
        localReadOnlyOn = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("savepoint ") || sql.startsWith("rollback to savepoint ") || sql.startsWith("release savepoint ")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql === "rollback") {
        inReadOnlyTx = false;
        localReadOnlyOn = false;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("current_setting('transaction_read_only')")) {
        const val = inReadOnlyTx && localReadOnlyOn && !opts.breakReadOnlyEnforcement ? "on" : "off";
        return { rows: [{ tx_ro: val, def_ro: val } as unknown as R], rowCount: 1 };
      }
      if (sql.startsWith("create temp table") || sql.startsWith("update public.settings")) {
        if (!opts.breakReadOnlyEnforcement && inReadOnlyTx && localReadOnlyOn) {
          throw Object.assign(new Error("cannot execute in a read-only transaction"), {
            code: "25006",
          });
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("al_max_ts")) {
        return {
          rows: [
            {
              sm_cnt: 125,
              pay_cnt: 4,
              pay_sum: "80000.00",
              pi_cnt: 4,
              pi_sum: "80000.00",
              pi_paid: "20000.00",
              ca_cnt: 2,
              ba_cnt: opts.allReady ? 1 : 0,
              bt_cnt: opts.allReady ? 3 : 0,
              chk_cnt: 2,
              chk_sum: "50000.00",
              ln_cnt: 0,
              li_cnt: 0,
              inv_cnt: 0,
              mr_cnt: opts.allReady ? 0 : 3,
              cal_cnt: opts.allReady ? 0 : 1,
              ap_cnt: 2,
              mje_cnt: 4,
              tbr_cnt: opts.allReady ? 1 : 0,
              al_cnt: 42,
              al_max_ts: "2026-11-28T06:00:00.000Z",
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.get_schema_ledger_summary()")) {
        return {
          rows: [
            {
              migration_count: 125,
              latest_version: "0125",
              checksum_digest: "e72837330855c2a463ae6b1079c7bafdcf3c90e6bcaeb0dd23ba3b7b76723e1b",
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.source_workbooks sw")) {
        return {
          rows: [
            {
              id: "aaaaaaaa-1111-4111-8111-111111111111",
              original_filename: wbName,
              file_sha256: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
              status: "mapped",
              imported_at: opts.allReady ? "2026-11-25T10:00:00.000Z" : "2026-07-17T13:14:28.804Z",
              import_row_count: 120,
              non_rejected_row_count: 120,
              in_valid_view: true,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("as tpl_active")) {
        return {
          rows: [
            {
              tpl_active: 4,
              tpl_missing_amt: opts.allReady ? 0 : 2,
              pi_active: 4,
              pi_missing_amt: opts.allReady ? 0 : 2,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.cash_accounts ca") && sql.includes("has_posted_50099")) {
        return {
          rows: [
            {
              id: "11111111-2222-4333-8444-555555555555",
              name: "Merkez Kasa",
              account_type: "cash",
              currency: "TRY",
              is_active: true,
              archived_at: null,
              opening_balance: opts.allReady ? "25000.00" : null,
              opening_balance_date: opts.allReady ? "2026-11-01" : null,
              opening_journal_entry_id: opts.allReady
                ? "99999999-1111-4111-8111-111111111111"
                : null,
              has_posted_50099: opts.allReady,
              has_bank_profile: false,
              bank_name: null,
              branch_name: null,
              account_number: null,
              iban: null,
              iban_normalized: null,
              iban_vault_approved: false,
            },
            {
              id: "22222222-3333-4444-8555-666666666666",
              name: "Kurumsal Banka Hesabı",
              account_type: "bank_account",
              currency: "TRY",
              is_active: true,
              archived_at: null,
              opening_balance: opts.allReady ? "75000.00" : null,
              opening_balance_date: opts.allReady ? "2026-11-01" : null,
              opening_journal_entry_id: opts.allReady
                ? "99999999-2222-4222-8222-222222222222"
                : null,
              has_posted_50099: opts.allReady,
              has_bank_profile: opts.allReady,
              bank_name: " SentetikBank ",
              branch_name: "Organize Sanayi",
              account_number: "99887766",
              iban: opts.allReady ? synIban : null,
              iban_normalized: opts.allReady ? synIban : null,
              iban_vault_approved: opts.allReady,
            },
          ] as unknown as R[],
          rowCount: 2,
        };
      }
      if (sql.includes("from public.ibans")) {
        return {
          rows: [
            {
              total_ibans: opts.allReady ? 1 : 0,
              active_ibans: opts.allReady ? 1 : 0,
              approved_verified_ibans: opts.allReady ? 1 : 0,
              pending_ibans: 0,
              raw_ibans: opts.allReady ? [synIban] : [],
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.parties p")) {
        return {
          rows: [{ name: companySecret, tax_number: "1234567890" } as unknown as R],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.bank_transactions") && sql.includes("conflict_rows")) {
        return {
          rows: [
            {
              total_rows: opts.allReady ? 3 : 0,
              active_rows: opts.allReady ? 3 : 0,
              ignored_rows: 0,
              min_date: opts.allReady ? "2026-11-02" : null,
              max_date: opts.allReady ? "2026-11-26" : null,
              unmatched_rows: 0,
              suggested_rows: 0,
              matched_rows: 0,
              reconciled_rows: opts.allReady ? 3 : 0,
              conflict_rows: 0,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.import_rows") && sql.includes("group by")) {
        return {
          rows: [{ mapping_status: "mapped", cnt: 120 } as unknown as R],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.mapping_reviews")) {
        return {
          rows: opts.allReady
            ? []
            : ([
                { status: "open", issue_type: "missing_amount", severity: "high", cnt: 3 },
              ] as unknown as R[]),
          rowCount: opts.allReady ? 0 : 1,
        };
      }
      if (sql.includes("from public.checks c") && sql.includes("resolved_party_name")) {
        return {
          rows: opts.allReady
            ? ([
                {
                  id: "cccccccc-1111-4111-8111-111111111111",
                  party_id: "dddddddd-1111-4111-8111-111111111111",
                  counterparty_label: companySecret,
                  resolved_party_name: companySecret,
                  maturity_date: "2026-12-15",
                  amount: "50000.00",
                  currency: "TRY",
                  direction: "outflow",
                  status: "issued_to_vendor",
                  serial_no: "CHK-2026-0091",
                  archived_at: null,
                  row_index: 4,
                },
              ] as unknown as R[])
            : ([
                {
                  id: "cccccccc-1111-4111-8111-111111111111",
                  party_id: "dddddddd-1111-4111-8111-111111111111",
                  counterparty_label: companySecret,
                  resolved_party_name: companySecret,
                  maturity_date: "2026-12-15",
                  amount: "50000.00",
                  currency: "TRY",
                  direction: "outflow",
                  status: "planned",
                  serial_no: null,
                  archived_at: null,
                  row_index: 4,
                },
                {
                  id: "cccccccc-2222-4222-8222-222222222222",
                  party_id: "dddddddd-1111-4111-8111-111111111111",
                  counterparty_label: companySecret,
                  resolved_party_name: companySecret,
                  maturity_date: "2026-12-15",
                  amount: "50000.00",
                  currency: "TRY",
                  direction: "outflow",
                  status: "planned",
                  serial_no: null,
                  archived_at: null,
                  row_index: 5,
                },
              ] as unknown as R[]),
          rowCount: opts.allReady ? 1 : 2,
        };
      }
      if (sql.includes("from public.control_duplicate_checks")) {
        return {
          rows: opts.allReady
            ? []
            : ([
                {
                  check_id: "cccccccc-2222-4222-8222-222222222222",
                  duplicate_of_check_id: "cccccccc-1111-4111-8111-111111111111",
                },
              ] as unknown as R[]),
          rowCount: opts.allReady ? 0 : 1,
        };
      }
      if (sql.includes("from public.control_duplicate_payments")) {
        return { rows: [{ cnt: 0 } as unknown as R], rowCount: 1 };
      }
      if (sql.includes("from public.control_approval_bypass")) {
        return {
          rows: opts.allReady
            ? []
            : ([
                {
                  payment_instance_id: "33ad79cf-d017-4fc1-9b58-f7772a4e577a",
                  payment_name: companySecret,
                  amount: "120000.00",
                  due_date: "2026-06-09",
                  threshold_amount: "100000.00",
                  currency: "TRY",
                  try_equivalent: "120000.00",
                  needs_fx_review: false,
                  instance_status: "paid",
                  paid_at: "2026-07-17T13:14:33.000Z",
                  approval_status: "not_required",
                },
              ] as unknown as R[]),
          rowCount: opts.allReady ? 0 : 1,
        };
      }
      if (sql.includes("allow_single_operator_self_approval")) {
        return {
          rows: [{ allow_self: false, active_approvers: 2 } as unknown as R],
          rowCount: 1,
        };
      }
      if (sql.includes("from public.control_alerts")) {
        return {
          rows: opts.allReady
            ? []
            : ([
                {
                  id: "759f030b-1111-4111-8111-111111111111",
                  check_code: "approval_bypass",
                  severity: "critical",
                  status: "open",
                  subject_table: "payment_instances",
                  subject_id: "33ad79cf-d017-4fc1-9b58-f7772a4e577a",
                  subject_label: companySecret,
                  title: "Onay atlanmış",
                  occurrence_count: 1,
                  amount: "120000.00",
                  action_item_id: null,
                  resolution_note: null,
                },
              ] as unknown as R[]),
          rowCount: opts.allReady ? 0 : 1,
        };
      }
      // loadFourWaySubledgerHealth queries
      if (sql.includes("from public.management_accounts ma")) {
        return {
          rows: opts.allReady
            ? ([
                { tdhp_root_code: "100", debit_try: "25000.00", credit_try: "0.00" },
                { tdhp_root_code: "102", debit_try: "75000.00", credit_try: "0.00" },
                { tdhp_root_code: "103", debit_try: "0.00", credit_try: "50000.00" },
              ] as unknown as R[])
            : [],
          rowCount: opts.allReady ? 3 : 0,
        };
      }
      if (sql.includes("from public.cash_accounts ca") && sql.includes("sub_try")) {
        return {
          rows: [
            {
              active_n: 2,
              unknown_n: opts.allReady ? 0 : 2,
              sub_try: opts.allReady ? "100000.00" : null,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("net_ar_ap_try")) {
        return { rows: [{ net_ar_ap_try: "0.00" } as unknown as R], rowCount: 1 };
      }
      if (sql.includes("net_checks_try")) {
        return { rows: [{ net_checks_try: "-50000.00" } as unknown as R], rowCount: 1 };
      }
      if (sql.includes("loans_try")) {
        return { rows: [{ loans_try: "0.00" } as unknown as R], rowCount: 1 };
      }
      if (sql.includes("statutory_trial_balances") && sql.includes("signoffs_cnt")) {
        return {
          rows: [
            {
              stb_cnt: opts.allReady ? 1 : 0,
              latest_stb_as_of: opts.allReady ? "2026-11-28" : null,
              latest_stb_balanced: opts.allReady ? true : null,
              latest_stb_filename: opts.allReady ? wbName : null,
              tbr_cnt: opts.allReady ? 1 : 0,
              latest_run_id: opts.allReady ? "eeeeeeee-1111-4111-8111-111111111111" : null,
              latest_run_as_of: opts.allReady ? "2026-11-28" : null,
              latest_run_matched: opts.allReady ? 11 : null,
              latest_run_disc: opts.allReady ? 0 : null,
              latest_run_residual: opts.allReady ? "0.00" : null,
              signoffs_cnt: opts.allReady ? 1 : 0,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      throw new Error(`Unhandled synthetic SQL in self-test: ${sql.slice(0, 100)}`);
    },
  };
}

export async function runReadinessSelfTest(): Promise<{
  ok: boolean;
  assertions: number;
  details: string[];
}> {
  const details: string[] = [];
  let assertions = 0;
  const policy = loadRepoGitleaksPolicy(process.cwd());
  const measuredAt = new Date("2026-11-28T06:45:00.000Z");
  const expectedManifest = { expectedCount: 125, expectedLatestVersion: "0125" };

  // Case 1: Fully reconciled synthetic target -> PASS (gateExitCode = 0)
  {
    const c1 = createSyntheticReadOnlyClient({ allReady: true });
    const c2 = createSyntheticReadOnlyClient({ allReady: true });
    const { report, vault } = await runReadinessProbeWithClient({
      probeClient: c1,
      postVerifyClient: c2,
      measuredAt,
      databaseTarget: "mas_radar_f14_synthetic_verify",
      dataClass: "DISPOSABLE_SYNTHETIC",
      gitBaseSha: "3163ed8",
      expectedManifest,
    });
    const jsonText = JSON.stringify(report, null, 2);
    assertRedactedOutputClean(jsonText, vault, policy);
    assertions += 1;

    if (
      report.status !== "PASS" ||
      report.gateExitCode !== 0 ||
      report.blockerReasonCodes.length !== 0 ||
      report.stewardTasksSummary.blockedTasks !== 0
    ) {
      throw new Error(
        `SELF_TEST_FAIL (READY_CASE): expected PASS/0, got ${report.status}/${report.gateExitCode} (${report.blockerReasonCodes.join(",")})`,
      );
    }
    assertions += 4;
    details.push("PASS synthetic-ready-case -> status=PASS, gateExitCode=0, blockers=0, redaction=clean");
  }

  // Case 2: Blocked steward inputs -> BLOCKED (gateExitCode = 2) with explicit reason codes & 0 leaks
  {
    const c1 = createSyntheticReadOnlyClient({ allReady: false });
    const c2 = createSyntheticReadOnlyClient({ allReady: false });
    const { report, vault } = await runReadinessProbeWithClient({
      probeClient: c1,
      postVerifyClient: c2,
      measuredAt,
      databaseTarget: "mas_radar_f14_synthetic_verify",
      dataClass: "DISPOSABLE_SYNTHETIC",
      gitBaseSha: "3163ed8",
      expectedManifest,
    });
    const jsonText = JSON.stringify(report, null, 2);
    const cliText = formatCliSummary(report);
    assertRedactedOutputClean(jsonText, vault, policy);
    assertRedactedOutputClean(cliText, vault, policy);
    assertions += 2;

    if (report.status !== "BLOCKED" || report.gateExitCode !== 2) {
      throw new Error(
        `SELF_TEST_FAIL (BLOCKED_CASE): expected BLOCKED/2, got ${report.status}/${report.gateExitCode}`,
      );
    }
    const expectedBlockers: ReadinessBlockerCode[] = [
      "STALE_WORKBOOK_IMPORT",
      "MISSING_OPENING_BALANCES_FIN03",
      "ZERO_BANK_STATEMENT_TRANSACTIONS",
      "OPEN_BLOCKING_MAPPING_REVIEWS",
      "DUPLICATE_CHECK_HUMAN_TRIAGE_PENDING",
      "HISTORICAL_APPROVAL_BYPASS_SIGN_OFF_PENDING",
      "FOUR_WAY_SUBLEDGER_NOT_ALIGNED",
      "MISSING_STATUTORY_TRIAL_BALANCE_RECONCILIATION",
    ];
    for (const code of expectedBlockers) {
      if (!report.blockerReasonCodes.includes(code)) {
        throw new Error(`SELF_TEST_FAIL (BLOCKED_CASE): missing blocker code '${code}'`);
      }
      assertions += 1;
    }
    details.push(
      `PASS synthetic-blocked-case -> status=BLOCKED, gateExitCode=2, blockers=${report.blockerReasonCodes.length}, tasks=${report.stewardTasks.length}`,
    );

    // Case 3: Negative redaction leak detector MUST reject raw company name, full UUID, raw IBAN, and PG URI
    const leakSamples = [
      `${jsonText}\n"leaked": "OZEL_GIZLI_TEDARIKCI_SANAYI_AS"`,
      `${jsonText}\n"leakedUuid": "33ad79cf-d017-4fc1-9b58-f7772a4e577a"`,
      `${jsonText}\n"leakedIban": "${["TR", "33 0006 1005 1978 6457 8413 26"].join("")}"`,
      `${jsonText}\n"leakedUri": "${["postgres://", "u:p@127.0.0.1:5432/db"].join("")}"`,
    ];
    for (const sample of leakSamples) {
      let caught = false;
      try {
        assertRedactedOutputClean(sample, vault, policy);
      } catch {
        caught = true;
      }
      if (!caught) {
        throw new Error("SELF_TEST_FAIL (REDACTION_NEGATIVE): leak sample was not blocked!");
      }
      assertions += 1;
    }
    details.push("PASS synthetic-redaction-negative-case -> 4/4 deliberate leaks blocked");
  }

  // Case 4: Negative read-only enforcement failure MUST reject immediately
  {
    const brokenClient = createSyntheticReadOnlyClient({
      allReady: true,
      breakReadOnlyEnforcement: true,
    });
    let rejectedBrokenRo = false;
    try {
      await runReadinessProbeWithClient({
        probeClient: brokenClient,
        postVerifyClient: brokenClient,
        measuredAt,
        databaseTarget: "mas_radar_f14_synthetic_verify",
        dataClass: "DISPOSABLE_SYNTHETIC",
        gitBaseSha: "3163ed8",
        expectedManifest,
      });
    } catch (err) {
      rejectedBrokenRo =
        err instanceof Error && err.message.includes("READ_ONLY_ENFORCEMENT_FAILED");
    }
    if (!rejectedBrokenRo) {
      throw new Error("SELF_TEST_FAIL (READONLY_NEGATIVE): broken read-only session was not rejected!");
    }
    assertions += 1;
    details.push("PASS synthetic-readonly-breach-negative-case -> rejected missing SQLSTATE 25006");
  }

  return { ok: true, assertions, details };
}

/* ── CLI Entrypoint ──────────────────────────────────────────────────────────────────── */

interface CliArgs {
  json: boolean;
  reportOnly: boolean;
  selfTest: boolean;
  asOf?: string;
  envFile?: string;
  outJson?: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {
    json: false,
    reportOnly: false,
    selfTest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") out.json = true;
    else if (arg === "--report-only") out.reportOnly = true;
    else if (arg === "--self-test") out.selfTest = true;
    else if (arg === "--as-of" && argv[i + 1]) {
      out.asOf = argv[++i]!;
    } else if (arg.startsWith("--as-of=")) {
      out.asOf = arg.slice("--as-of=".length);
    } else if (arg === "--env-file" && argv[i + 1]) {
      out.envFile = argv[++i]!;
    } else if (arg.startsWith("--env-file=")) {
      out.envFile = arg.slice("--env-file=".length);
    } else if (arg === "--out-json" && argv[i + 1]) {
      out.outJson = argv[++i]!;
    } else if (arg.startsWith("--out-json=")) {
      out.outJson = arg.slice("--out-json=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: tsx scripts/ops/verify-financial-source-readiness.ts [--json] [--report-only] [--out-json <path>] [--as-of <ISO>] [--env-file <path>] [--self-test]",
      );
      process.exit(0);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.selfTest) {
    const res = await runReadinessSelfTest();
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log("=== F1.4 READINESS PROBE SELF-TEST (DISPOSABLE_SYNTHETIC) ===");
      for (const line of res.details) console.log(`  ${line}`);
      console.log(`SELF-TEST ALL PASS (${res.assertions} assertions)`);
    }
    process.exit(0);
  }

  const measuredAt = args.asOf ? new Date(args.asOf) : new Date();
  if (Number.isNaN(measuredAt.getTime())) {
    throw new Error(`Geçersiz --as-of zaman damgası: ${String(args.asOf)}`);
  }

  const target = resolveReadOnlyTargetUrl({ explicitEnvFile: args.envFile });
  const gitleaksPolicy = loadRepoGitleaksPolicy(process.cwd());
  const expectedManifest = readExpectedMigrationManifest(process.cwd());
  const gitBaseSha = readGitHeadSha();

  const roPool = new Pool({
    connectionString: target.connectionString,
    max: 2,
    connectionTimeoutMillis: 30_000,
    options: "-c default_transaction_read_only=on",
  });

  let probeClient: PoolClient | null = null;
  let postVerifyClient: PoolClient | null = null;
  try {
    probeClient = await roPool.connect();
    postVerifyClient = await roPool.connect();

    const { report, vault } = await runReadinessProbeWithClient({
      probeClient,
      postVerifyClient,
      measuredAt,
      databaseTarget: target.databaseName,
      dataClass: "REAL_READ_ONLY",
      gitBaseSha,
      expectedManifest,
      extraSecretsToForbid: target.secretPassword ? [target.secretPassword] : [],
    });

    const jsonText = `${JSON.stringify(report, null, 2)}\n`;
    const cliText = formatCliSummary(report);

    assertRedactedOutputClean(jsonText, vault, gitleaksPolicy);
    assertRedactedOutputClean(cliText, vault, gitleaksPolicy);

    if (args.outJson) {
      const resolvedJson = path.resolve(args.outJson);
      fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
      fs.writeFileSync(resolvedJson, jsonText, "utf8");
    }

    if (args.json) {
      process.stdout.write(jsonText);
    } else {
      console.log(cliText);
    }

    if (report.status === "FAIL") {
      process.exit(1);
    }
    if (args.reportOnly) {
      process.exit(0);
    }
    process.exit(report.gateExitCode);
  } finally {
    probeClient?.release();
    postVerifyClient?.release();
    await roPool.end().catch(() => undefined);
  }
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  void main().catch((err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    // Strip any accidental URI fragment from error messages
    const safeMsg = rawMsg.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_PG_URI]");
    console.error(`F1.4 READINESS PROBE FATAL: ${safeMsg}`);
    process.exit(1);
  });
}
