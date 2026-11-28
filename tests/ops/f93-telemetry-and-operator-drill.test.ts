import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { deliverAlerts, formatAlertMessage, parseAlertChannels } from "@/lib/ops/alert-delivery";
import {
  backupAgeAlert,
  evaluateOffDeviceRunLog,
  importStaleAlert,
  isUnreadableTelemetryValue,
  jobsStuckAlert,
  ledgerAlert,
  outboxUncertainAlert,
  reconciliationAlert,
  runtimeIdentityAlert,
} from "@/lib/ops/telemetry-alerts";
import {
  assertValidIncidentResolutionEvidence,
  evaluateAndRecordOpsIncidents,
  isValidIncidentResolutionEvidence,
  resolveOpsIncidentVerified,
  type IncidentResolutionEvidence,
} from "@/lib/reminders/outbox";
import { mockTransport } from "@/lib/reminders/transport";
import {
  F93_RUNBOOK_AUDIT_FINDINGS,
  computeDrillReceiptSignature,
  extractEnvValueRunbookUnsafe,
  extractEnvValueSafeUnquoted,
} from "../../scripts/ops/run-second-operator-drill";
import { runTelemetryWatch } from "../../scripts/ops/telemetry-watch";
import { SUBPROCESS_TEST_TIMEOUT_MS } from "../setup/test-timeouts";

const ROOT = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("F9.3 — Fail-closed telemetri alarmları, disk/yedek/işçi tazelik eşikleri ve RG-08 UNKNOWN", () => {
  it("bozuk/okunamayan telemetri değerlerini ('?', PARSE_ERROR, BOZUK KOŞU KAYDI, SNAPSHOT_UNAVAILABLE) asla sağlıklı saymaz", () => {
    for (const bad of ["", "?", "null", "undefined", "NaN", "PARSE_ERROR", "BOZUK KOŞU KAYDI", "SNAPSHOT_UNAVAILABLE"]) {
      expect(isUnreadableTelemetryValue(bad)).toBe(true);
      expect(jobsStuckAlert(bad)).toBe(true);
      expect(outboxUncertainAlert(bad)).toBe(true);
      expect(reconciliationAlert(bad)).toBe(true);
      expect(importStaleAlert(bad, 45)).toBe(true);
      expect(ledgerAlert(bad, "125/0125")).toBe(true);
      expect(ledgerAlert("125/0125", bad)).toBe(true);
    }
    expect(runtimeIdentityAlert("postgres")).toBe(true);
    expect(runtimeIdentityAlert("")).toBe(true);
    expect(runtimeIdentityAlert("mas_radar_app")).toBe(false);
  });

  it(">48 saatlik bayat yedek (ör. 48.1s ve 52s) ile eksik yedekte backupAgeAlert fail-closed ateşler; taze yedekte temizlenir", () => {
    expect(backupAgeAlert(48.1, 36)).toBe(true);
    expect(backupAgeAlert(52, 36)).toBe(true);
    expect(backupAgeAlert(Number.POSITIVE_INFINITY, 36)).toBe(true);
    expect(backupAgeAlert(Number.NaN, 36)).toBe(true);
    expect(backupAgeAlert(4.5, 36)).toBe(false);

    const exit3Status = evaluateOffDeviceRunLog(
      JSON.stringify({ ok: false, exitCode: 3, stage: "offdevice", offDeviceOk: false }),
      null,
    );
    expect(exit3Status.alert).toBe(true);
    expect(exit3Status.value).toContain("TEK KOPYA");
  });

  it("bozuk veya kesik telemetry-latest.json dosyası runTelemetryWatch içinde asla ALL CLEAR dönmez; exit 3 ve [UNKNOWN][P0] üretir", async () => {
    const dir = makeTempDir("f93-watch-corrupt-");
    const stubPath = path.join(dir, "broken-snapshot.ts");
    writeFileSync(
      stubPath,
      [
        'import { writeFileSync } from "node:fs";',
        'const i = process.argv.indexOf("--json");',
        'if (i !== -1 && process.argv[i + 1]) writeFileSync(process.argv[i + 1], "{not-valid-json", "utf8");',
        'console.log("TELEMETRY: ALL CLEAR");',
        "process.exit(0);",
      ].join("\n"),
      "utf8",
    );

    const tg = mockTransport({ channel: "telegram" });
    const sent = tg.sent;
    const prevLog = process.env.MAS_ALERT_LOG;
    process.env.MAS_ALERT_LOG = path.join(dir, "alerts.jsonl");
    try {
      const code = await runTelemetryWatch({
        logDir: dir,
        snapshotScriptPath: stubPath,
        envLocalOverride: {
          MIGRATION_DATABASE_URL: "postgres://postgres:placeholder@127.0.0.1:5432/mas_radar_f93_unit_verify",
          MAS_ALERT_CHANNELS: "log,telegram",
        },
        transports: { telegram: tg },
      });
      expect(code).toBe(3);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("[UNKNOWN][P0]");
      expect(sent[0]).not.toContain("ALL CLEAR");
    } finally {
      if (prevLog === undefined) delete process.env.MAS_ALERT_LOG;
      else process.env.MAS_ALERT_LOG = prevLog;
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  it("formatAlertMessage okunamayan sinyalleri [UNKNOWN] etiketiyle, eşik ihlallerini [OPEN] etiketiyle biçimlendirir", () => {
    const msg = formatAlertMessage("run-f93-1", [
      {
        signal: "disk_free_gb",
        section: "RUNTIME",
        value: "3.69",
        threshold: "eşik >= 5 GiB",
        severity: "P1",
        message: "disk_free_gb = 3.69",
      },
      {
        signal: "worker_heartbeat_age_min",
        section: "RUNTIME",
        value: "PARSE_ERROR",
        threshold: "background-worker-state.json bozuk",
        severity: "P1",
        message: "worker_heartbeat_age_min = PARSE_ERROR",
        unreadable: true,
      },
    ]);
    expect(msg).toContain("[OPEN][P1] disk_free_gb = 3.69");
    expect(msg).toContain("[UNKNOWN][P1] worker_heartbeat_age_min = PARSE_ERROR");
  });
});

describe("F9.3 — Incident yaşam döngüsü (OPEN -> ACKNOWLEDGED -> kanıtsız ret -> kanıtlı RESOLVED)", () => {
  it("kanıtsız veya okunamayan ('?' / 'UNKNOWN') kapatmayı reddeder; yalnız tam IncidentResolutionEvidence ile RESOLVED olur", async () => {
    const dir = makeTempDir("f93-incident-");
    const alertLog = path.join(dir, "alerts.jsonl");
    const stateFile = path.join(dir, "ops-incident-state.json");
    const tg = mockTransport({ channel: "telegram" });
    const delivered = tg.sent;
    const t0 = new Date("2026-11-28T15:00:00.000Z");

    // 1. OPEN
    const rOpen = await deliverAlerts({
      runId: "f93-unit-open",
      logPath: alertLog,
      incidentStatePath: stateFile,
      channels: ["log", "telegram"],
      transports: { telegram: tg },
      now: t0,
      alerts: [
        {
          signal: "outbox_delivery_uncertain",
          section: "APP",
          value: "2",
          threshold: "belirsiz gönderim mutabakatı gerekir",
          severity: "P1",
          message: "outbox_delivery_uncertain = 2",
        },
      ],
    });
    expect(rOpen.allDelivered).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("[OPEN][P1] outbox_delivery_uncertain = 2");

    // 2. ACKNOWLEDGE in local state mirror & verify suppression during cooldown
    const stateJson = JSON.parse(readFileSync(stateFile, "utf8")) as {
      incidents: Record<string, { state: string; acknowledgedAt: string | null }>;
    };
    stateJson.incidents.outbox_delivery_uncertain!.state = "ACKNOWLEDGED";
    stateJson.incidents.outbox_delivery_uncertain!.acknowledgedAt = new Date(t0.getTime() + 60_000).toISOString();
    writeFileSync(stateFile, JSON.stringify(stateJson, null, 2), "utf8");

    const rAckSteady = await evaluateAndRecordOpsIncidents(
      null,
      [{ signal: "outbox_delivery_uncertain", severity: "P1", value: "2", note: "sürüyor" }],
      { now: new Date(t0.getTime() + 120_000), stateFilePath: stateFile },
    );
    expect(rAckSteady.notifications).toHaveLength(0);
    expect(rAckSteady.records.find((r) => r.signalKey === "outbox_delivery_uncertain")?.state).toBe("ACKNOWLEDGED");

    // 3. Reject unverified closures
    expect(isValidIncidentResolutionEvidence(null)).toBe(false);
    expect(
      isValidIncidentResolutionEvidence({
        whatChanged: "mutabakat yapıldı",
        verifiedByCheck: "outbox-check",
        verifiedAtISO: t0.toISOString(),
        measuredValue: "?",
        evidenceSource: "db",
      }),
    ).toBe(false);
    expect(() => assertValidIncidentResolutionEvidence({ whatChanged: "eksik" }, "outbox_delivery_uncertain")).toThrow(
      /Doğrulanmamış olay çözümü reddedildi/,
    );
    await expect(
      resolveOpsIncidentVerified(null, {
        signalKey: "outbox_delivery_uncertain",
        evidence: null,
        stateFilePath: stateFile,
      }),
    ).rejects.toThrow(/Doğrulanmamış olay çözümü reddedildi/);

    // 4. Verified resolution succeeds and emits [RESOLVED]
    const validEvidence: IncidentResolutionEvidence = {
      whatChanged: "2 belirsiz bildirim alıcı kanalda doğrulandı ve durum mutabakatı tamamlandı",
      verifiedByCheck: "ops:telemetry:outbox_delivery_uncertain",
      verifiedAtISO: new Date(t0.getTime() + 600_000).toISOString(),
      measuredValue: "0",
      evidenceSource: "public.notification_outbox",
    };
    const rClose = await deliverAlerts({
      runId: "f93-unit-close",
      logPath: alertLog,
      incidentStatePath: stateFile,
      channels: ["log", "telegram"],
      transports: { telegram: tg },
      now: new Date(t0.getTime() + 600_000),
      alerts: [],
      resolutionEvidenceBySignal: {
        outbox_delivery_uncertain: validEvidence,
      },
    });
    expect(rClose.allDelivered).toBe(true);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("[RESOLVED][P1] outbox_delivery_uncertain");
  });
});

describe("F9.3 — /system/diagnostics kaynak paritesi, telemetri sinyalleri ve ikinci operatör runbook denetimi", () => {
  it("telemetry-snapshot.ts ve /system/diagnostics ekranı disk, işçi, yedek, outbox ve şema sinyallerini eksiksiz içerir", () => {
    const snapshotSrc = readFileSync(path.join(ROOT, "scripts", "ops", "telemetry-snapshot.ts"), "utf8");
    const diagSrc = readFileSync(
      path.join(ROOT, "src", "app", "(dashboard)", "system", "diagnostics", "page.tsx"),
      "utf8",
    );

    for (const signal of [
      "worker_heartbeat_age_min",
      "disk_free_gb",
      "backup_age_hours",
      "offdevice_backup_status",
      "outbox_delivery_uncertain",
      "valid_workbook_imports",
    ]) {
      expect(snapshotSrc).toContain(signal);
      expect(diagSrc).toContain(signal);
    }

    // Diagnostics page must honor configured MAS_ALERT_CHANNELS instead of hardcoding undefined
    expect(diagSrc).toContain("parseAlertChannels(process.env.MAS_ALERT_CHANNELS)");
    expect(diagSrc).not.toContain("parseAlertChannels(undefined)");
    expect(parseAlertChannels("log,telegram").channels).toEqual(["log", "telegram"]);

    // Diagnostics page must check rolinherit === false and exact <> 0 reconciliation mismatch
    expect(diagSrc).toContain("session_rolinherit");
    expect(diagSrc).toContain("coalesce(difference, 0) <> 0");
    expect(diagSrc).toContain("from public.ops_incidents");
  });

  it("ikinci operatör runbook denetimi (F9.4 girdileri) tırnaklı DSN kusurunu, eski 113 şema sayısını ve makbuz imzasını doğrular", () => {
    const envSample = 'MIGRATION_DATABASE_URL="postgres://postgres:placeholder@127.0.0.1:5432/mas_radar_f93_verify"\r\n';
    expect(extractEnvValueRunbookUnsafe(envSample, "MIGRATION_DATABASE_URL")).toBe(
      '"postgres://postgres:placeholder@127.0.0.1:5432/mas_radar_f93_verify"',
    );
    expect(extractEnvValueSafeUnquoted(envSample, "MIGRATION_DATABASE_URL")).toBe(
      "postgres://postgres:placeholder@127.0.0.1:5432/mas_radar_f93_verify",
    );

    expect(F93_RUNBOOK_AUDIT_FINDINGS.length).toBeGreaterThanOrEqual(8);
    expect(F93_RUNBOOK_AUDIT_FINDINGS.some((f) => f.id === "DOC-F93-01")).toBe(true);
    expect(F93_RUNBOOK_AUDIT_FINDINGS.some((f) => f.id === "DOC-F93-05")).toBe(true);

    const sigA = computeDrillReceiptSignature({ b: 2, a: 1, nested: { y: "ok", x: true } });
    const sigB = computeDrillReceiptSignature({ nested: { x: true, y: "ok" }, a: 1, b: 2 });
    const sigTampered = computeDrillReceiptSignature({ nested: { x: false, y: "ok" }, a: 1, b: 2 });
    expect(sigA).toMatch(/^[0-9a-f]{64}$/);
    expect(sigA).toBe(sigB);
    expect(sigA).not.toBe(sigTampered);
  });
});
