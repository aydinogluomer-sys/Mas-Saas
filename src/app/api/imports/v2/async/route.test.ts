import React from "react";
// @ts-expect-error — jsdom ships without bundled TypeScript declarations in devDependencies.
import { JSDOM } from "jsdom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiSession: vi.fn(),
  enqueueAsyncWorkbookPreview: vi.fn(),
  getAsyncPreviewJobStatus: vi.fn(),
  cancelAsyncWorkbookPreviewJob: vi.fn(),
  previewV2Action: vi.fn(),
  confirmV2Action: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  requireApiSession: mocks.requireApiSession,
}));

vi.mock("@/lib/db", () => ({
  getPool: vi.fn(() => ({})),
}));

vi.mock("@/lib/importers/v2/async-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/importers/v2/async-runner")>();
  return {
    ...actual,
    enqueueAsyncWorkbookPreview: mocks.enqueueAsyncWorkbookPreview,
    getAsyncPreviewJobStatus: mocks.getAsyncPreviewJobStatus,
    cancelAsyncWorkbookPreviewJob: mocks.cancelAsyncWorkbookPreviewJob,
  };
});

vi.mock("@/app/(dashboard)/data/imports/v2/actions", () => ({
  previewV2Action: mocks.previewV2Action,
  confirmV2Action: mocks.confirmV2Action,
}));

import { DELETE, GET, POST } from "./route";
import { V2ImportFlow } from "@/components/imports/v2-import-flow";
import type { StoredPreviewReport } from "@/lib/importers/v2/async-runner";

const URL_BASE = "http://localhost:3000/api/imports/v2/async";
const SAME_ORIGIN = { origin: "http://localhost:3000", host: "localhost:3000" };
const JOB_ID = "33333333-3333-4333-8333-333333333333";

function uploadRequest(name: string, bytes = Buffer.from("PK test"), extraFields?: Record<string, string>): Request {
  const formData = new FormData();
  formData.append("file", new File([bytes], name, {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }));
  if (extraFields) {
    for (const [k, v] of Object.entries(extraFields)) formData.append(k, v);
  }
  return new Request(URL_BASE, { method: "POST", headers: SAME_ORIGIN, body: formData });
}

describe("POST, GET & DELETE /api/imports/v2/async", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiSession.mockResolvedValue({
      id: "admin-1",
      username: "admin",
      displayName: "Admin",
      role: "admin",
    });
  });

  it("oturumu olmayan (ya da zorunlu parola değişikliği bekleyen) isteği 401 ile reddeder", async () => {
    mocks.requireApiSession.mockResolvedValue(null);
    const req = new Request(URL_BASE, { method: "POST", headers: SAME_ORIGIN });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("yetkisiz rolü (viewer) 403 ile reddeder", async () => {
    mocks.requireApiSession.mockResolvedValue({ id: "user-viewer", role: "viewer" });
    const req = new Request(URL_BASE, { method: "POST", headers: SAME_ORIGIN });
    const res = await POST(req);
    expect(res.status).toBe(403);
  });

  it("başka bir kaynaktan (cross-site) gelen yüklemeyi oturuma bakmadan 403 ile reddeder", async () => {
    const req = new Request(URL_BASE, {
      method: "POST",
      headers: { origin: "https://saldirgan.example", host: "localhost:3000" },
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("csrf");
    expect(mocks.requireApiSession).not.toHaveBeenCalled();
    expect(mocks.enqueueAsyncWorkbookPreview).not.toHaveBeenCalled();
  });

  it("Origin başlığı olmayan mutasyonu güvenilmez sayar ve 403 ile reddeder", async () => {
    const req = new Request(URL_BASE, { method: "POST", headers: { host: "localhost:3000" } });
    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(mocks.enqueueAsyncWorkbookPreview).not.toHaveBeenCalled();
  });

  it("oturum kontrolündeki altyapı hatasını 401'e çevirmez (500 döner)", async () => {
    mocks.requireApiSession.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const req = new Request(URL_BASE, { method: "POST", headers: SAME_ORIGIN });
    try {
      const res = await POST(req);
      expect(res.status).toBe(500);
    } finally {
      stderr.mockRestore();
    }
  });

  it("ad/uzantı kapısı baytlar okunmadan çalışır: .xlsx olmayan dosya kuyruğa hiç gitmez", async () => {
    const res = await POST(uploadRequest("rapor.pdf"));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_EXTENSION");
    expect(mocks.enqueueAsyncWorkbookPreview).not.toHaveBeenCalled();
  });

  it("50 MB sınırını aşan dosya arrayBuffer() ve veritabanına ulaşmadan 400 TOO_LARGE ile reddedilir", async () => {
    const fakeFormData = {
      get(key: string) {
        if (key !== "file") return null;
        const huge = new File([Buffer.from("PK")], "elli-mb-ustu.xlsx", {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        });
        Object.defineProperty(huge, "size", { value: 50 * 1024 * 1024 + 10 });
        huge.arrayBuffer = vi.fn(async () => {
          throw new Error("arrayBuffer çağrılmamalıydı");
        });
        return huge;
      },
    };
    const req = new Request(URL_BASE, { method: "POST", headers: SAME_ORIGIN });
    vi.spyOn(req, "formData").mockResolvedValue(fakeFormData as unknown as FormData);

    const res = await POST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("TOO_LARGE");
    expect(mocks.enqueueAsyncWorkbookPreview).not.toHaveBeenCalled();
  });

  it("geçerli yüklemeyi 202 ile ÖNİZLEME kuyruğuna alır; kimlik oturumdan, rol iletilmez", async () => {
    mocks.enqueueAsyncWorkbookPreview.mockResolvedValue({
      ok: true,
      result: {
        jobId: JOB_ID,
        status: "queued",
        sha256: "a".repeat(64),
        filename: "test.xlsx",
        created: true,
      },
    });

    const res = await POST(uploadRequest("test.xlsx"));
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.job.jobId).toBe(JOB_ID);
    expect(body.message).toContain("hiçbir kayıt yazmaz");

    const args = mocks.enqueueAsyncWorkbookPreview.mock.calls[0];
    expect(args).toHaveLength(4);
    expect(args[2]).toBe("test.xlsx");
    expect(args[3]).toBe("admin-1");
  });

  it("idempotent tekrar (created=false) aynı jobId ile 202 döner; forceFresh=1 ise { forceFresh: true } iletir", async () => {
    mocks.enqueueAsyncWorkbookPreview.mockResolvedValue({
      ok: true,
      result: {
        jobId: JOB_ID,
        status: "succeeded",
        sha256: "b".repeat(64),
        filename: "test.xlsx",
        created: false,
      },
    });

    const replayRes = await POST(uploadRequest("test.xlsx"));
    expect(replayRes.status).toBe(202);
    const replayBody = await replayRes.json();
    expect(replayBody.job).toMatchObject({ jobId: JOB_ID, created: false, status: "succeeded" });
    expect(replayBody.message).toContain("mevcut önizleme işi döndürüldü");

    await POST(uploadRequest("test.xlsx", Buffer.from("PK test"), { forceFresh: "1" }));
    expect(mocks.enqueueAsyncWorkbookPreview).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(Buffer),
      "test.xlsx",
      "admin-1",
      { forceFresh: true },
    );
  });

  it("GET oturumsuz isteği 401 ile reddeder", async () => {
    mocks.requireApiSession.mockResolvedValue(null);
    const res = await GET(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "GET" }));
    expect(res.status).toBe(401);
    expect(mocks.getAsyncPreviewJobStatus).not.toHaveBeenCalled();
  });

  it("GET içe aktaramayan katmanı (viewer) 403 ile reddeder", async () => {
    mocks.requireApiSession.mockResolvedValue({ id: "user-viewer", role: "viewer" });
    const res = await GET(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "GET" }));
    expect(res.status).toBe(403);
    expect(mocks.getAsyncPreviewJobStatus).not.toHaveBeenCalled();
  });

  it("GET uuid olmayan jobId'yi veritabanına göndermeden 400 ile reddeder", async () => {
    for (const bad of ["abc", "", "job-999", `${JOB_ID}' or '1'='1`]) {
      const res = await GET(new Request(`${URL_BASE}?jobId=${encodeURIComponent(bad)}`, { method: "GET" }));
      expect(res.status, bad).toBe(400);
    }
    expect(mocks.getAsyncPreviewJobStatus).not.toHaveBeenCalled();
  });

  it("GET operatör yalnız KENDİ işini görür; finans yöneticisi ve yönetici hepsini", async () => {
    mocks.getAsyncPreviewJobStatus.mockResolvedValue(null);
    for (const [role, seeAll] of [["finance_operator", false], ["finance_manager", true], ["admin", true]] as const) {
      mocks.requireApiSession.mockResolvedValue({ id: `u-${role}`, role });
      await GET(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "GET" }));
      expect(mocks.getAsyncPreviewJobStatus).toHaveBeenLastCalledWith(expect.anything(), JOB_ID, { id: `u-${role}`, seeAll });
    }
  });

  it("GET var olmayan ya da başkasına ait iş için 404 döner (ayırt edilmez)", async () => {
    mocks.getAsyncPreviewJobStatus.mockResolvedValue(null);
    const res = await GET(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "GET" }));
    expect(res.status).toBe(404);
  });

  it("GET iş durumunu ve saklanan önizleme raporunu döner", async () => {
    mocks.getAsyncPreviewJobStatus.mockResolvedValue({
      id: JOB_ID,
      jobType: "excel_import",
      status: "succeeded",
      progressPercent: 100,
      previewReport: { counters: { create: 2, reject: 1 } },
    });

    const res = await GET(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "GET" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.job.id).toBe(JOB_ID);
    expect(body.job.previewReport.counters).toEqual({ create: 2, reject: 1 });
  });

  it("DELETE CSRF Origin kapısını, yetkiyi ve 'queued -> cancelled' / 409 çakışma durumlarını uygular", async () => {
    const noOrigin = await DELETE(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "DELETE", headers: { host: "localhost:3000" } }));
    expect(noOrigin.status).toBe(403);

    mocks.cancelAsyncWorkbookPreviewJob.mockResolvedValueOnce({ ok: true, jobId: JOB_ID, status: "cancelled" });
    const okRes = await DELETE(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "DELETE", headers: SAME_ORIGIN }));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, jobId: JOB_ID, status: "cancelled" });

    mocks.cancelAsyncWorkbookPreviewJob.mockResolvedValueOnce({ ok: false, code: "not_cancelable", status: "running" });
    const conflictRes = await DELETE(new Request(`${URL_BASE}?jobId=${JOB_ID}`, { method: "DELETE", headers: SAME_ORIGIN }));
    expect(conflictRes.status).toBe(409);
  });
});

/* ── Tarayıcı akışı (JSDOM): V2ImportFlow gerçek async kuyruk + durum + kurtarma ─────────── */

function sampleStoredReport(sha256: string, filename = "is-kitabi.xlsx"): StoredPreviewReport {
  return {
    filename,
    bytes: 24576,
    sha256,
    schema: { name: "MAS_NAKIT_RADAR_STANDARD_IMPORT", version: 2, template: "2.0.0" },
    counters: {
      create: 12,
      update: 3,
      review: 1,
      reject: 2,
      blockedByParent: 0,
      undetermined: 0,
      stagedOnly: 0,
      reviewsToOpen: 1,
    },
    lists: {
      unsupportedFields: [],
      unknownSheets: [],
      nonTryFinance: [],
      duplicateSuspects: [],
      missingRequired: [],
      formulaErrors: [
        { sheet: "01_ODEMELER", row: 4, column: "Tutar", message: "#REF!" },
        { sheet: "01_ODEMELER", row: 8, column: "Tutar", message: "#VALUE!" },
      ],
      mergedCells: [],
      forbiddenSheets: [],
    },
    listTotals: {
      unsupportedFields: 0,
      unknownSheets: 0,
      nonTryFinance: 0,
      duplicateSuspects: 0,
      missingRequired: 0,
      formulaErrors: 65,
      mergedCells: 0,
      forbiddenSheets: 0,
    },
    sheets: [
      {
        sheet: "01_ODEMELER",
        family: "payments",
        rowsRead: 17,
        ready: 15,
        needsReview: 1,
        rejected: 2,
        blockedByParent: 0,
        missingColumns: [],
        unknownHeaders: [],
      },
    ],
    stagedOnlyFamilies: [],
    perTable: { payments: { inserted: 12, updated: 3 } },
  };
}

interface MinimalJsdom {
  window: Record<string, unknown> & { close(): void };
}

describe("tarayıcı akışı — V2ImportFlow async yükleme, polling, işçi kurtarma ve onaya devir", () => {
  let dom: MinimalJsdom;
  const origFetch = globalThis.fetch;
  const savedGlobals: Record<string, PropertyDescriptor | undefined> = {};
  const DOM_KEYS = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Event", "CustomEvent"] as const;

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://localhost:3000/data/imports/v2",
    }) as MinimalJsdom;
    for (const k of DOM_KEYS) {
      savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
      Object.defineProperty(globalThis, k, {
        configurable: true,
        writable: true,
        value: dom.window[k],
      });
    }
    mocks.previewV2Action.mockImplementation(async () => ({ phase: "idle" }));
    mocks.confirmV2Action.mockImplementation(async () => ({ phase: "idle" }));
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    for (const k of DOM_KEYS) {
      const prev = savedGlobals[k];
      if (prev) Object.defineProperty(globalThis, k, prev);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    dom.window.close();
  });

  it("queued gecikmesi → takılı running kurtarması → succeeded önizleme raporu → expectedSha256 ile ONAYLA devri", async () => {
    const expectedSha = "c".repeat(64);
    const report = sampleStoredReport(expectedSha, "buyuk-kitap.xlsx");
    let pollStep = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url === "/api/imports/v2/async") {
        return new Response(
          JSON.stringify({
            ok: true,
            job: {
              jobId: JOB_ID,
              status: "queued",
              sha256: expectedSha,
              filename: "buyuk-kitap.xlsx",
              created: false,
            },
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith(`/api/imports/v2/async?jobId=${JOB_ID}`)) {
        pollStep += 1;
        if (pollStep === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              job: {
                id: JOB_ID,
                jobType: "excel_import",
                status: "queued",
                attempts: 0,
                maxAttempts: 3,
                progressDone: 0,
                progressTotal: null,
                progressPercent: null,
                lastError: null,
                deadLetterReason: null,
                createdAt: "2026-11-28 10:00:00",
                startedAt: null,
                heartbeatAt: null,
                finishedAt: null,
                queuedAgeSeconds: 25,
                staleRunningSeconds: null,
                retryInSeconds: 0,
                workerHealth: "queue_delayed",
                previewReport: null,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (pollStep === 2) {
          return new Response(
            JSON.stringify({
              ok: true,
              job: {
                id: JOB_ID,
                jobType: "excel_import",
                status: "running",
                attempts: 1,
                maxAttempts: 3,
                progressDone: 1,
                progressTotal: 3,
                progressPercent: 33.3,
                lastError: "İşçi yanıt vermedi (bayat kilit/heartbeat), önizleme işi yeniden kuyruğa alındı",
                deadLetterReason: null,
                createdAt: "2026-11-28 10:00:00",
                startedAt: "2026-11-28 10:00:25",
                heartbeatAt: "2026-11-28 10:00:26",
                finishedAt: null,
                queuedAgeSeconds: 160,
                staleRunningSeconds: 135,
                retryInSeconds: 0,
                workerHealth: "stale_running",
                previewReport: null,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            job: {
              id: JOB_ID,
              jobType: "excel_import",
              status: "succeeded",
              attempts: 2,
              maxAttempts: 3,
              progressDone: 3,
              progressTotal: 3,
              progressPercent: 100,
              lastError: null,
              deadLetterReason: null,
              createdAt: "2026-11-28 10:00:00",
              startedAt: "2026-11-28 10:02:45",
              heartbeatAt: "2026-11-28 10:02:47",
              finishedAt: "2026-11-28 10:02:48",
              queuedAgeSeconds: 168,
              staleRunningSeconds: null,
              retryInSeconds: 0,
              workerHealth: "terminal_ok",
              previewReport: report,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Beklenmeyen fetch: ${url}`);
    }) as typeof fetch;

    const view = render(React.createElement(V2ImportFlow));

    const fileInput = view.getByTestId("v2-file") as HTMLInputElement;
    const picked = new File([Buffer.from("PK\x03\x04dummy")], "buyuk-kitap.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    fireEvent.change(fileInput, { target: { files: [picked] } });

    fireEvent.click(view.getByTestId("v2-async-preview-btn"));

    // 1. Adım: Kuyrukta gecikmeli + idempotent tekrar rozeti görünür.
    await waitFor(() => {
      expect(view.getByTestId("v2-async-queue-warning")).toBeTruthy();
    });
    expect(view.getByTestId("v2-async-status").textContent).toContain("AYNI DOSYA · MEVCUT İŞ");

    // 2. Adım: "DURUMU SORGULA" ile takılı işçi (stale_running) kurtarma uyarısı görünür.
    fireEvent.click(view.getByRole("button", { name: "DURUMU SORGULA" }));
    await waitFor(() => {
      expect(view.getByTestId("v2-async-stale-warning")).toBeTruthy();
    });

    // 3. Adım: İşçi toparlanıp tamamladığında aynı önizleme ekranı + expectedSha256 ile ONAYLA formu açılır.
    fireEvent.click(view.getByRole("button", { name: "DURUMU SORGULA" }));
    await waitFor(() => {
      expect(view.getByTestId("v2-preview-report")).toBeTruthy();
    });
    expect(view.getByTestId("v2-preview-report").textContent).toContain("65");
    const confirmForm = view.container.querySelector("#v2-confirm-form") as HTMLFormElement;
    expect(confirmForm).toBeTruthy();
    const hiddenSha = confirmForm.querySelector('input[name="expectedSha256"]') as HTMLInputElement;
    expect(hiddenSha.value).toBe(expectedSha);
  });

  it("dead_letter / hata sonrasında seçili File kaybolmaz; kullanıcı dosyayı yeniden seçmeden tekrar kuyruğa alabilir", async () => {
    let postCalls = 0;
    const postFormDatas: FormData[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url === "/api/imports/v2/async") {
        postCalls += 1;
        postFormDatas.push(init.body as FormData);
        return new Response(
          JSON.stringify({
            ok: true,
            job: {
              jobId: JOB_ID,
              status: "queued",
              sha256: "d".repeat(64),
              filename: "bozuk-sema.xlsx",
              created: true,
            },
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          job: {
            id: JOB_ID,
            jobType: "excel_import",
            status: "dead_letter",
            attempts: 1,
            maxAttempts: 3,
            progressDone: 1,
            progressTotal: 3,
            progressPercent: 33.3,
            lastError: "NOT_V2_SCHEMA: Dosya V2 şeması değil (_MAS_META eksik)",
            deadLetterReason: "Kalıcı hata: NOT_V2_SCHEMA: Dosya V2 şeması değil (_MAS_META eksik)",
            createdAt: "2026-11-28 10:05:00",
            startedAt: "2026-11-28 10:05:01",
            heartbeatAt: "2026-11-28 10:05:01",
            finishedAt: "2026-11-28 10:05:02",
            queuedAgeSeconds: 2,
            staleRunningSeconds: null,
            retryInSeconds: 0,
            workerHealth: "terminal_error",
            previewReport: null,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const view = render(React.createElement(V2ImportFlow));
    const fileInput = view.getByTestId("v2-file") as HTMLInputElement;
    const picked = new File([Buffer.from("PK\x03\x04bad")], "bozuk-sema.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    fireEvent.change(fileInput, { target: { files: [picked] } });
    fireEvent.click(view.getByTestId("v2-async-preview-btn"));

    await waitFor(() => {
      expect(view.getByTestId("v2-rejection").textContent).toContain("NOT_V2_SCHEMA");
    });

    // Dosya yeniden seçilmeden "YENİDEN KUYRUĞA AL (ASYNC)" tıklanır → aynı File + forceFresh=1 gönderilir.
    fireEvent.click(view.getByRole("button", { name: "YENİDEN KUYRUĞA AL (ASYNC)" }));
    await waitFor(() => {
      expect(postCalls).toBe(2);
    });
    const retryFile = postFormDatas[1].get("file") as File;
    expect(retryFile.name).toBe("bozuk-sema.xlsx");
    expect(postFormDatas[1].get("forceFresh")).toBe("1");
  });
});
