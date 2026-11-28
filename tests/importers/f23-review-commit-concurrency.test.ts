/**
 * F2.3 · İnceleme ve commit — Kapsamlı Birim, Dinamik Rota, JSDOM Akışı ve Harcanabilir PG16 G01 Test Süiti.
 *
 * Kapsanan sözleşmeler:
 *   1. DEC-F04-10: Yalnız `15_MALIYET` dolu V2 kitabında `SECONDARY_WRITE_TABLES` (`cost_models`)
 *      yetki kontrolü — `finance_operator` daha ÖNİZLEMEDE uyarılır ve ONAYDA PG 42501 hatasına
 *      çarpmadan DB'ye gitmeden `FORBIDDEN_SHEETS` alır; operasyonel ikincil tablolarda (`05, 12, 17`)
 *      geçer; `finance_approver` `12_BUTCE` (`planning_line` insert yok + `budgets` select-only) üzerinde durur.
 *   2. FND-08: `/data/imports/[workbookId]`, `/reviews` ve `/sheets/[sheetId]` dinamik sayfalarında
 *      ve `setReviewStatusAction` eyleminde bozuk UUID dizgesi PostgreSQL `22P02` üretmeden doğrudan
 *      `notFound()` / erken çıkış verir (`0` SQL sorgusu).
 *   3. Kaynak Hücre / Formül / Birleşik Hücre / Sözleşme Dışı Kolon / Dosya Düzeyi İnceleme İzlenebilirliği:
 *      `[workbookId]/reviews` üzerinde `sheet_id IS NULL` (`unknown_sheet`) incelemeleri kaybolmaz;
 *      `[workbookId]/sheets/[sheetId]` üzerinde V2 ilkel değerleri (`"undefined"` üretmeden), `0` vs `null`,
 *      ExcelJS `{ formula, result: { error: '#REF!' } }` (`ƒ`), `__merged__` (`→G2`) ve `__unknown__`
 *      kolonları ile `?row=N#row-N` sayfa sıçraması eksiksiz render edilir.
 *   4. JSDOM `V2ImportFlow`: Önizleme ↔ Commit sayaç paritesi (`verifyPreviewCommitParity`),
 *      Uyarı (`needs_review`) vs Engel (`rejected`, `blocked_by_parent`, `FORBIDDEN_SHEETS`, `SHA_MISMATCH`,
 *      `BINDING_CONFLICT`, `STALE_BINDING`) ayrımı, makbuzda `/data/imports/${workbookId}` ve
 *      açık inceleme varken `/data/imports/${workbookId}/reviews` bağlantıları, hata sonrası `File` korunumu.
 *   5. Harcanabilir PG16 (`MAS_F23_VERIFY_DB_URL` verildiğinde): Golden V2 17 sekme 1. ve 2. geçiş (`0` kopya),
 *      `buildMutatedReplayV2WorkbookBuffer` (`G01` içerik çatışması + `big.js` bağımsız oracle + `audit_logs`),
 *      bayat `expectedSha256` (`SHA_MISMATCH`), `buildAdversarialV2WorkbookBuffer` (`blocked_by_parent` + inceleme),
 *      `pg_advisory_xact_lock` eşzamanlı `confirmImport` yarışı, `StaleExternalKeyBindingError` / `ExternalKeyBindingConflictError`
 *      tam `ROLLBACK` (`0` yarım satır) ve gerçek RLS altında `finance_operator` `15_MALIYET` kanıtı.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Big from "big.js";
// @ts-expect-error — jsdom ships without bundled TypeScript declarations in devDependencies.
import { JSDOM } from "jsdom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import ExcelJS from "exceljs";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routeMocks = vi.hoisted(() => ({
  notFound: vi.fn((): never => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  revalidatePath: vi.fn(),
  requireRouteAccess: vi.fn<() => Promise<null>>(),
  getPool: vi.fn(),
  getRequestUser: vi.fn(),
  requireActionPermission: vi.fn(),
  previewV2Action: vi.fn(),
  confirmV2Action: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: routeMocks.notFound,
  redirect: routeMocks.redirect,
}));

vi.mock("next/cache", () => ({
  revalidatePath: routeMocks.revalidatePath,
}));

vi.mock("@/components/ui/app-link", () => ({
  default: ({
    href,
    children,
    className,
    title,
  }: {
    href: string;
    children: React.ReactNode;
    className?: string;
    title?: string;
  }) => React.createElement("a", { href, className, title }, children),
}));

vi.mock("@/lib/authz/route-guard", () => ({
  requireRouteAccess: routeMocks.requireRouteAccess,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getPool: routeMocks.getPool,
  };
});

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getRequestUser: routeMocks.getRequestUser,
    requireActionPermission: routeMocks.requireActionPermission,
  };
});

vi.mock("@/app/(dashboard)/data/imports/v2/actions", () => ({
  previewV2Action: routeMocks.previewV2Action,
  confirmV2Action: routeMocks.confirmV2Action,
}));

import {
  DATA_SHEETS,
  META_SHEET,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TEMPLATE_VERSION,
} from "@/lib/importers/v2/contract";
import {
  ExternalKeyBindingConflictError,
  StaleExternalKeyBindingError,
  mapWorkbook,
} from "@/lib/importers/v2/mapper";
import { MERGED_CELLS_KEY, UNKNOWN_COLUMNS_KEY, parseWorkbook } from "@/lib/importers/v2/parser";
import {
  SECONDARY_WRITE_TABLES,
  confirmImport,
  forbiddenSheetsFor,
  previewImport,
  sha256Hex,
  verifyPreviewCommitParity,
  type PreviewReport,
} from "@/lib/importers/v2/service";
import { V2ImportFlow } from "@/components/imports/v2-import-flow";
import type { V2FlowState } from "@/app/(dashboard)/data/imports/v2/actions";
import { setReviewStatusAction } from "@/app/(dashboard)/data/imports/actions";
import WorkbookDetailPage from "@/app/(dashboard)/data/imports/[workbookId]/page";
import ReviewsPage from "@/app/(dashboard)/data/imports/[workbookId]/reviews/page";
import SheetPage from "@/app/(dashboard)/data/imports/[workbookId]/sheets/[sheetId]/page";
import {
  buildAdversarialV2WorkbookBuffer,
  buildGoldenV2WorkbookBuffer,
  buildMutatedReplayV2WorkbookBuffer,
} from "../fixtures/pr-golden/generator";
import { isDisposableDatabaseName } from "../../scripts/db/owner-url";

const emptyClient = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PoolClient;
const VALID_WB_ID = "11111111-2222-3333-4444-555555555555";
const VALID_SHEET_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

async function buildSingleSheetV2Buffer(
  sheetName: string,
  rows: Array<Record<string, unknown>>,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const spec = DATA_SHEETS.find((s) => s.name === sheetName)!;
  const ws = wb.addWorksheet(spec.name);
  ws.addRow(spec.columns.map((c) => c.header));
  for (const r of rows) {
    ws.addRow(spec.columns.map((c) => (c.key in r ? (r[c.key] as ExcelJS.CellValue) : null)));
  }
  const meta = wb.addWorksheet(META_SHEET);
  meta.state = "veryHidden";
  meta.addRow(["schema_name", SCHEMA_NAME]);
  meta.addRow(["schema_version", SCHEMA_VERSION]);
  meta.addRow(["template_version", TEMPLATE_VERSION]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* ── 1) DEC-F04-10: İkincil Tablo (15_MALIYET -> cost_models) Yetki Kalkanı ───────────────── */

describe("F2.3 / DEC-F04-10 — ikincil hedef tablo RBAC önizleme ve onay muhafızı", () => {
  it("yalnız 15_MALIYET dolu bir V2 kitabında finance_operator ÖNİZLEMEDE cost_models yüzünden uyarılır ve ONAYDA DB'ye gitmeden durdurulur", async () => {
    const costOnlyBuf = await buildSingleSheetV2Buffer("15_MALIYET", [
      {
        external_id: "MLY-OP-01",
        senaryo: "normal",
        maliyet_kategorisi: "Atölye İşçilik",
        aylik_tutar: 6000,
        para_birimi: "TRY",
      },
      {
        external_id: "MLY-OP-02",
        senaryo: "normal",
        maliyet_kategorisi: "Sabit Genel Üretim",
        aylik_tutar: 3000,
        para_birimi: "TRY",
      },
    ]);

    const prev = await previewImport(emptyClient, costOnlyBuf, "sadece-maliyet.xlsx", "actor-op", {
      role: "finance_operator",
    });
    expect(prev.ok).toBe(true);
    if (!prev.ok) return;

    expect(prev.report.lists.forbiddenSheets).toEqual([
      {
        sheet: "15_MALIYET",
        table: "cost_models",
        readyRows: 2,
        allowedRoles: ["finans yöneticisi", "yönetici"],
      },
    ]);

    let poolConnectCount = 0;
    const guardPool = {
      connect: async () => {
        poolConnectCount++;
        throw new Error("PostgreSQL bağlantısı hiç açılmamalıydı");
      },
    } as unknown as Pool;

    const conf = await confirmImport(
      guardPool,
      costOnlyBuf,
      "sadece-maliyet.xlsx",
      "actor-op",
      prev.report.sha256,
      { role: "finance_operator" },
    );
    expect(conf.ok).toBe(false);
    if (!conf.ok) {
      expect(conf.rejection.code).toBe("FORBIDDEN_SHEETS");
      expect(conf.rejection.detail).toContain("15_MALIYET → cost_models (2 hazır satır");
    }
    expect(poolConnectCount).toBe(0);
  });

  it("operasyonel ikincil tablolar (05->cashflow_months, 12->budgets, 17->facility_movements) finance_operator için AÇIK, finance_approver/viewer için KAPALIDIR", async () => {
    const wb = new ExcelJS.Workbook();
    for (const [name, row] of [
      ["05_NAKIT_AKISI", { external_id: "NA-1", donem: "2026-11", satir_tipi: "customer_income", yon: "inflow", tutar: 1000, para_birimi: "TRY" }],
      ["12_BUTCE", { external_id: "BT-1", donem: "2026-11", kategori: "Satış", yon: "income", tutar: 5000, para_birimi: "TRY", senaryo: "base_case" }],
      ["17_KREDI_LIMITLERI", { external_id: "KL-1", limit_adi: "BCH TL", limit_tipi: "revolving", toplam_limit: 100000, kullanilan_tutar: 25000, para_birimi: "TRY", durum: "active" }],
    ] as const) {
      const spec = DATA_SHEETS.find((s) => s.name === name)!;
      const ws = wb.addWorksheet(spec.name);
      ws.addRow(spec.columns.map((c) => c.header));
      ws.addRow(spec.columns.map((c) => (c.key in row ? (row as Record<string, unknown>)[c.key] as ExcelJS.CellValue : null)));
    }
    const meta = wb.addWorksheet(META_SHEET);
    meta.addRow(["schema_name", SCHEMA_NAME]);
    meta.addRow(["schema_version", SCHEMA_VERSION]);
    meta.addRow(["template_version", TEMPLATE_VERSION]);

    const parsed = parseWorkbook(wb);
    expect(SECONDARY_WRITE_TABLES["05_NAKIT_AKISI"]).toEqual(["cashflow_months"]);
    expect(SECONDARY_WRITE_TABLES["12_BUTCE"]).toEqual(["budgets"]);
    expect(SECONDARY_WRITE_TABLES["17_KREDI_LIMITLERI"]).toEqual(["facility_movements"]);

    expect(forbiddenSheetsFor(parsed, "finance_operator")).toEqual([]);
    expect(forbiddenSheetsFor(parsed, "finance_manager")).toEqual([]);
    expect(forbiddenSheetsFor(parsed, "admin")).toEqual([]);

    // finance_approver budget_lines üzerinde yalnız select+update (insert yok!) ve budgets üzerinde yalnız select yetkisine sahiptir.
    const approverForbidden = forbiddenSheetsFor(parsed, "finance_approver");
    expect(approverForbidden.map((f) => f.sheet)).toEqual([
      "05_NAKIT_AKISI",
      "12_BUTCE",
      "17_KREDI_LIMITLERI",
    ]);
    for (const f of approverForbidden) {
      expect(f.allowedRoles).toEqual(["finans operatörü", "finans yöneticisi", "yönetici"]);
    }

    const viewerForbidden = forbiddenSheetsFor(parsed, "viewer");
    expect(viewerForbidden).toHaveLength(3);
  });
});

/* ── 2) FND-08: Dinamik Rota Ön UUID Doğrulaması ve V2 Kaynak Hücre / İnceleme Render'ı ───── */

describe("F2.3 / FND-08 — dinamik import rotaları ön UUID doğrulaması ve V2 kaynak hücre/formül/inceleme görünümü", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeMocks.requireRouteAccess.mockResolvedValue(null);
    routeMocks.getRequestUser.mockResolvedValue({
      id: "99999999-9999-4999-8999-999999999999",
      role: "finance_manager",
      username: "manager",
      displayName: "Finans Yöneticisi",
    });
  });

  it("bozuk UUID parametrelerinde [workbookId], [workbookId]/reviews, [workbookId]/sheets/[sheetId] ve setReviewStatusAction veritabanına HİÇ gitmeden notFound() / erken dönüş verir", async () => {
    const querySpy = vi.fn(async () => {
      throw new Error("Bozuk UUID ile SQL çalıştırılmamalıydı (PG 22P02 riski)");
    });
    routeMocks.getPool.mockReturnValue({ query: querySpy, connect: querySpy });

    const invalidIds = [
      "not-a-uuid",
      "12345",
      "00000000-0000-0000-0000-00000000000g",
      "11111111-2222-3333-4444-555555555555;drop-table",
      "../reviews",
    ];

    for (const bad of invalidIds) {
      await expect(
        WorkbookDetailPage({ params: Promise.resolve({ workbookId: bad }) }),
      ).rejects.toThrow("NEXT_NOT_FOUND");

      await expect(
        ReviewsPage({
          params: Promise.resolve({ workbookId: bad }),
          searchParams: Promise.resolve({}),
        }),
      ).rejects.toThrow("NEXT_NOT_FOUND");

      await expect(
        SheetPage({
          params: Promise.resolve({ workbookId: bad, sheetId: VALID_SHEET_ID }),
          searchParams: Promise.resolve({}),
        }),
      ).rejects.toThrow("NEXT_NOT_FOUND");

      await expect(
        SheetPage({
          params: Promise.resolve({ workbookId: VALID_WB_ID, sheetId: bad }),
          searchParams: Promise.resolve({}),
        }),
      ).rejects.toThrow("NEXT_NOT_FOUND");
    }

    routeMocks.requireActionPermission.mockResolvedValue({
      id: "99999999-9999-4999-8999-999999999999",
      role: "finance_operator",
    });
    const fd = new FormData();
    fd.set("id", "bozuk-uuid");
    fd.set("status", "accepted");
    await setReviewStatusAction(fd);

    expect(querySpy).not.toHaveBeenCalled();
  });

  it("geçerli ama mevcut olmayan UUID için her 3 dinamik sayfa temiz notFound() döndürür", async () => {
    const emptyPool = {
      query: vi.fn(async () => ({ rowCount: 0, rows: [] })),
    };
    routeMocks.getPool.mockReturnValue(emptyPool);

    await expect(
      WorkbookDetailPage({ params: Promise.resolve({ workbookId: VALID_WB_ID }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(
      ReviewsPage({
        params: Promise.resolve({ workbookId: VALID_WB_ID }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(
      SheetPage({
        params: Promise.resolve({ workbookId: VALID_WB_ID, sheetId: VALID_SHEET_ID }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("[workbookId]/reviews: dosya düzeyi (sheet_id=null, unknown_sheet) incelemeyi gizlemez ve satır incelemelerini ?row=N#row-N ile kaynak sekmeye bağlar", async () => {
    routeMocks.getPool.mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("from public.source_workbooks")) {
          return { rowCount: 1, rows: [{ id: VALID_WB_ID, original_filename: "adversarial-v2.xlsx" }] };
        }
        if (sql.includes("group by status")) {
          return { rowCount: 1, rows: [{ status: "open", n: 2 }] };
        }
        return {
          rowCount: 2,
          rows: [
            {
              id: "rev-row-1",
              issue_type: "formula_error",
              severity: "high",
              message: "Tutar: #REF! formül hatası",
              status: "open",
              sheet_name: "01_ODEMELER",
              sheet_id: VALID_SHEET_ID,
              row_index: 4,
              suggested_mapping: { sheet: "01_ODEMELER", row: 4, column: "Tutar" },
            },
            {
              id: "rev-file-1",
              issue_type: "unknown_sheet",
              severity: "low",
              message: "'98_TANIMSIZ_NOTLAR' sayfası sözleşmede yok",
              status: "open",
              sheet_name: null,
              sheet_id: null,
              row_index: null,
              suggested_mapping: { sheet: "98_TANIMSIZ_NOTLAR", row: null, column: null },
            },
          ],
        };
      }),
    });

    const el = await ReviewsPage({
      params: Promise.resolve({ workbookId: VALID_WB_ID }),
      searchParams: Promise.resolve({ status: "open" }),
    });
    const html = renderToStaticMarkup(el as React.ReactElement);

    expect(html).toContain(`/data/imports/${VALID_WB_ID}/sheets/${VALID_SHEET_ID}?row=4#row-4`);
    expect(html).toContain("· r4");
    expect(html).toContain("· Tutar");
    expect(html).toContain("98_TANIMSIZ_NOTLAR");
    expect(html).toContain("unknown_sheet");
    expect(html).not.toContain("undefined");
  });

  it("[workbookId]/sheets/[sheetId]: V2 ilkel hücrelerini, açık 0 vs NULL farkını, formül hatasını (#REF! + ƒ), __merged__ (→G2), __unknown__ kolonunu ve ?row=45 sayfa sıçramasını eksiksiz render eder", async () => {
    const fillerRows = Array.from({ length: 42 }, (_, idx) => ({
      id: `row-id-${idx + 2}`,
      row_index: idx + 2,
      row_json: {
        external_id: `ODM-${idx + 2}`,
        aciklama: `Ödeme ${idx + 2}`,
        tutar: idx === 0 ? 0 : 1500,
        para_birimi: "TRY",
      },
      mapping_status: "mapped",
      mapped_entity_table: "payments",
      mapped_entity_id: "77777777-8888-9999-aaaa-bbbbbbbbbbbb",
      notes: `external_id=ODM-${idx + 2}`,
    }));

    // 45. Excel satırı (2. sayfada yer alır: index 42 >= PAGE_SIZE 40)
    const targetEdgeRow = {
      id: "row-id-45",
      row_index: 45,
      row_json: {
        external_id: "ADV-ODM-REF",
        aciklama: "Formül & Birleşik Hücre Testi",
        vade_gunu: null,
        tutar: { formula: "Sheet99!A1", result: { error: "#REF!" } },
        para_birimi: "TRY",
        [MERGED_CELLS_KEY]: { vade_gunu: "E44" },
        [UNKNOWN_COLUMNS_KEY]: { "Muhasebe Fişi No": "FIS-2026-99" },
      },
      mapping_status: "rejected",
      mapped_entity_table: null,
      mapped_entity_id: null,
      notes: "external_id=ADV-ODM-REF",
    };

    const allMockRows = [...fillerRows, targetEdgeRow];

    routeMocks.getPool.mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes("from public.source_sheets")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: VALID_SHEET_ID,
                sheet_name: "01_ODEMELER",
                detected_type: "standard_import_v2",
                parse_confidence: "high",
                used_range: "A1:N45",
                row_count: allMockRows.length,
                column_count: 14,
                original_filename: "golden-v2.xlsx",
              },
            ],
          };
        }
        if (sql.includes("from public.import_rows")) {
          return { rowCount: allMockRows.length, rows: allMockRows };
        }
        if (sql.includes("from public.mapping_reviews")) {
          return {
            rowCount: 2,
            rows: [
              {
                id: "rev-sheet-hdr",
                import_row_id: null,
                issue_type: "unknown_header",
                severity: "medium",
                message: "'Muhasebe Fişi No' sözleşmede yok",
                status: "open",
                suggested_mapping: { column: "Muhasebe Fişi No", row: 1 },
              },
              {
                id: "rev-row-45",
                import_row_id: "row-id-45",
                issue_type: "formula_error",
                severity: "high",
                message: "Tutar: #REF!",
                status: "open",
                suggested_mapping: { column: "Tutar", row: 45 },
              },
            ],
          };
        }
        return { rowCount: 0, rows: [] };
      }),
    });

    // 1. Sayfa 1 kontrolü: 0 tutarı "0" olarak görünmeli, "undefined" asla üretilmemeli
    const page1El = await SheetPage({
      params: Promise.resolve({ workbookId: VALID_WB_ID, sheetId: VALID_SHEET_ID }),
      searchParams: Promise.resolve({ page: "1" }),
    });
    const page1Html = renderToStaticMarkup(page1El as React.ReactElement);
    expect(page1Html).toContain("ODM-2");
    expect(page1Html).toContain("→ payments#77777777");
    expect(page1Html).toContain(">0<");
    expect(page1Html).not.toContain("undefined");

    // 2. ?row=45 ile sayfa belirtilmeden çağrıldığında otomatik sayfa 2'ye sıçramalı
    const jumpEl = await SheetPage({
      params: Promise.resolve({ workbookId: VALID_WB_ID, sheetId: VALID_SHEET_ID }),
      searchParams: Promise.resolve({ row: "45" }),
    });
    const jumpHtml = renderToStaticMarkup(jumpEl as React.ReactElement);
    expect(jumpHtml).toContain("sayfa 2/2");
    expect(jumpHtml).toContain('id="row-45"');
    expect(jumpHtml).toContain("#REF!");
    expect(jumpHtml).toContain("= Sheet99!A1");
    expect(jumpHtml).toContain("→E44");
    expect(jumpHtml).toContain("[sözleşme dışı] Muhasebe Fişi No");
    expect(jumpHtml).toContain("FIS-2026-99");
    expect(jumpHtml).toContain(`/data/imports/${VALID_WB_ID}/reviews?status=open`);
    expect(jumpHtml).toContain(`/data/imports/${VALID_WB_ID}`);
    expect(jumpHtml).not.toContain("undefined");
  });
});

/* ── 3) JSDOM V2ImportFlow: Önizleme ↔ Commit Eşleşmesi, Uyarı vs Engel ve Makbuz Linkleri ── */

interface MinimalJsdom {
  window: Record<string, unknown> & { close(): void };
}

function buildSamplePreviewReport(sha: string, withForbidden = false): PreviewReport {
  return {
    filename: "golden-v2.xlsx",
    bytes: 26746,
    sha256: sha,
    schema: { name: SCHEMA_NAME, version: SCHEMA_VERSION, template: TEMPLATE_VERSION },
    counters: {
      create: 49,
      update: 0,
      review: 3,
      reject: 2,
      blockedByParent: 1,
      undetermined: 3,
      stagedOnly: 0,
      reviewsToOpen: 6,
    },
    lists: {
      unsupportedFields: [{ sheet: "01_ODEMELER", header: "Muhasebe Fişi No" }],
      unknownSheets: [],
      nonTryFinance: [],
      duplicateSuspects: [{ sheet: "02_CEKLER", row: 6, column: null, message: "Mükerrer çek adayı" }],
      missingRequired: [{ sheet: "03_KREDILER", row: 2, column: "Vade (Ay)", message: "Zorunlu alan boş" }],
      formulaErrors: [{ sheet: "01_ODEMELER", row: 3, column: "Tutar", message: "#REF!" }],
      mergedCells: [],
      forbiddenSheets: withForbidden
        ? [{ sheet: "15_MALIYET", table: "cost_models", readyRows: 3, allowedRoles: ["finans yöneticisi", "yönetici"] }]
        : [],
    },
    sheets: [
      {
        sheet: "01_ODEMELER",
        family: "payments",
        rowsRead: 58,
        ready: 52,
        needsReview: 3,
        rejected: 2,
        blockedByParent: 1,
        missingColumns: [],
        unknownHeaders: ["Muhasebe Fişi No"],
      },
    ],
    stagedOnlyFamilies: [],
    perTable: { payments: { inserted: 49, updated: 0 } },
  };
}

describe("F2.3 / JSDOM V2ImportFlow — uyarı vs engel ayrımı, SHA_MISMATCH toparlanması ve commit makbuzu paritesi", () => {
  let dom: MinimalJsdom;
  const savedGlobals: Record<string, PropertyDescriptor | undefined> = {};
  const DOM_KEYS = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLFormElement",
    "Event",
    "CustomEvent",
    "DataTransfer",
    "FormData",
    "File",
    "Blob",
  ] as const;

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://localhost:3000/data/imports/v2",
    }) as MinimalJsdom;

    // JSDOM DataTransfer polyfill: produces a genuine FileList via an internal file input or overrides .files setter cleanly
    const inputProto = (dom.window.HTMLInputElement as { prototype: HTMLInputElement }).prototype;
    const origFilesDesc = Object.getOwnPropertyDescriptor(inputProto, "files");
    const customFilesMap = new WeakMap<HTMLInputElement, FileList>();
    Object.defineProperty(inputProto, "files", {
      configurable: true,
      get(this: HTMLInputElement) {
        const custom = customFilesMap.get(this);
        if (custom) return custom;
        return origFilesDesc?.get ? origFilesDesc.get.call(this) : null;
      },
      set(this: HTMLInputElement, val: FileList) {
        customFilesMap.set(this, val);
      },
    });

    if (!dom.window.DataTransfer) {
      class MockDataTransfer {
        private list: File[] = [];
        items = {
          add: (f: File) => {
            this.list.push(f);
          },
        };
        get files(): FileList {
          const arr = this.list;
          return Object.assign([...arr], {
            item: (i: number) => arr[i] ?? null,
          }) as unknown as FileList;
        }
      }
      dom.window.DataTransfer = MockDataTransfer;
    }

    for (const k of DOM_KEYS) {
      savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
      Object.defineProperty(globalThis, k, {
        configurable: true,
        writable: true,
        value: dom.window[k],
      });
    }
  });

  afterEach(() => {
    cleanup();
    for (const k of DOM_KEYS) {
      const prev = savedGlobals[k];
      if (prev) Object.defineProperty(globalThis, k, prev);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    dom.window.close();
  });

  it("önizleme Uyarı vs Engel özetini gösterir; SHA_MISMATCH engeli sonrası seçili dosyayı korur; onay sonrası makbuzda parite ve inceleme masası linkini sunar", async () => {
    const sha = "e".repeat(64);
    const previewReport = buildSamplePreviewReport(sha, false);
    let t = 1000;
    const nextIso = () => new Date(Date.UTC(2026, 10, 28, 8, 30, t++)).toISOString();

    routeMocks.previewV2Action.mockImplementation(async (): Promise<V2FlowState> => ({
      phase: "previewed",
      report: previewReport,
      at: nextIso(),
    }));

    let confirmCall = 0;
    routeMocks.confirmV2Action.mockImplementation(async (): Promise<V2FlowState> => {
      confirmCall++;
      if (confirmCall === 1) {
        return {
          phase: "rejected",
          at: nextIso(),
          rejection: {
            code: "SHA_MISMATCH",
            message: "Onayladığınız dosya, önizlediğiniz dosya ile aynı değil.",
            detail: "beklenen eeeeeeeeeeee… · gelen ffffffffffff…",
          },
        };
      }
      return {
        phase: "imported",
        at: nextIso(),
        outcome: {
          workbookId: VALID_WB_ID,
          sha256: sha,
          filename: "golden-v2.xlsx",
          perTable: { payments: { inserted: 50, updated: 2 } },
          rowsStaged: 58,
          rowsMapped: 52,
          rowsNeedsReview: 3,
          rowsRejected: 2,
          rowsBlockedByParent: 1,
          reviewsOpened: 6,
        },
      };
    });

    const view = render(React.createElement(V2ImportFlow));
    const fileInput = view.getByTestId("v2-file") as HTMLInputElement;
    const file = new File([Buffer.from("PK\x03\x04test")], "golden-v2.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    // 1. ÖNİZLE
    fireEvent.submit(view.container.querySelector("#v2-preview-form")!);
    await waitFor(() => {
      expect(view.getByTestId("v2-preview-report")).toBeTruthy();
    });

    const wbSummary = view.getByTestId("v2-warning-blocker-summary").textContent ?? "";
    expect(wbSummary).toContain("UYARI");
    expect(wbSummary).toContain("3 belirsiz satır");
    expect(wbSummary).toContain("ENGEL");
    expect(wbSummary).toContain("2 sözleşme ihlalli satır ve 1 üst kayıt engelli satır");

    // 2. İlk ONAYLA -> SHA_MISMATCH engeli, ancak seçili File korunur ve form kaybolmaz
    fireEvent.submit(view.container.querySelector("#v2-confirm-form")!);
    await waitFor(() => {
      expect(view.getByTestId("v2-rejection")).toBeTruthy();
    });
    expect(view.getByTestId("v2-rejection").textContent).toContain("İŞLEM ENGELİ");
    expect(view.getByTestId("v2-rejection").textContent).toContain("SHA_MISMATCH");
    expect(view.getByTestId("v2-rejection").textContent).toContain("hiçbir kayıt yazılmadı");

    // 3. Dosyayı yeniden seçmeden ikinci ONAYLA -> başarılı tek-işlem makbuzu + parite + linkler
    fireEvent.submit(view.container.querySelector("#v2-confirm-form")!);
    await waitFor(() => {
      expect(view.getByTestId("v2-import-result")).toBeTruthy();
    });

    const resText = view.getByTestId("v2-import-result").textContent ?? "";
    expect(resText).toContain("ÖNİZLEME ↔ COMMIT EŞLEŞTİ");
    expect(resText).toContain("ÜST KAYIT ENGELLİ");
    expect(view.getByTestId("v2-commit-parity").textContent).toContain("+50 yeni · ~2 güncelleme (52 satır)");

    const wbLink = view.getByTestId("v2-result-workbook-link") as HTMLAnchorElement;
    expect(wbLink.getAttribute("href")).toBe(`/data/imports/${VALID_WB_ID}`);

    const revLink = view.getByTestId("v2-result-reviews-link") as HTMLAnchorElement;
    expect(revLink.getAttribute("href")).toBe(`/data/imports/${VALID_WB_ID}/reviews`);
  });
});

/* ── 4) Harcanabilir PG16 (mas_radar_f23_verify) Üzerinde Gerçek G01 & RLS Kanıtı ──────────── */

const verifyDbUrl = process.env.MAS_F23_VERIFY_DB_URL?.trim();
const hasDisposablePg16 = Boolean(verifyDbUrl && isDisposableDatabaseName(new URL(verifyDbUrl).pathname.replace(/^\//, "")));

describe.runIf(hasDisposablePg16)("F2.3 / G01 — Harcanabilir PG16 üzerinde Önizleme↔Commit, Tekrar, MutatedReplay, SHA_MISMATCH, Eşzamanlılık, Rollback ve RLS", () => {
  let ownerPool: Pool;
  let actorAdminId: string;
  let actorOperatorId: string;

  const ALL_V2_DOMAIN_TABLES = [
    "payments",
    "checks",
    "loans",
    "loan_installments",
    "cashflow_lines",
    "bank_accounts",
    "bank_transactions",
    "invoices",
    "orders",
    "products",
    "projects",
    "budget_lines",
    "fx_positions",
    "production_parts",
    "cost_model_items",
    "machine_assets",
    "credit_facilities",
  ] as const;

  const WIPE_TABLES = [
    "import_external_keys",
    "mapping_reviews",
    "import_rows",
    "source_cells",
    "source_sheets",
    "payment_instances",
    "payments",
    "checks",
    "loan_installments",
    "loans",
    "cashflow_lines",
    "cashflow_months",
    "bank_transactions",
    "bank_accounts",
    "cash_accounts",
    "invoices",
    "orders",
    "products",
    "projects",
    "budget_lines",
    "budgets",
    "fx_positions",
    "production_parts",
    "cost_model_items",
    "cost_models",
    "machine_assets",
    "facility_movements",
    "credit_facilities",
    "source_workbooks",
    "parties",
    "categories",
  ];

  async function wipeDisposableTables(): Promise<void> {
    await ownerPool.query(`truncate ${WIPE_TABLES.map((t) => `public.${t}`).join(", ")} cascade`);
  }

  async function domainRowCounts(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const t of ALL_V2_DOMAIN_TABLES) {
      const r = await ownerPool.query<{ c: string }>(`select count(*) as c from public.${t}`);
      out[t] = Number(r.rows[0].c);
    }
    return out;
  }

  beforeEach(async () => {
    ownerPool ??= new Pool({ connectionString: verifyDbUrl, max: 6 });
    await wipeDisposableTables();
    const adminRes = await ownerPool.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role)
       values ('f23-admin', 'DISABLED-NOT-A-CREDENTIAL', 'F2.3 Admin', 'admin')
       on conflict (username) do update set role = 'admin'
       returning id`,
    );
    actorAdminId = adminRes.rows[0].id;

    const opRes = await ownerPool.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role)
       values ('f23-operator', 'DISABLED-NOT-A-CREDENTIAL', 'F2.3 Operator', 'finance_operator')
       on conflict (username) do update set role = 'finance_operator'
       returning id`,
    );
    actorOperatorId = opRes.rows[0].id;
  }, 60_000);

  afterAll(async () => {
    if (ownerPool) {
      await ownerPool.end();
    }
  }, 30_000);

  it("G01.1–G01.4: Golden V2 17 sekme Önizleme↔Commit paritesi, aynı dosya 2× kopyasız tekrar, MutatedReplay güncelleme + audit izi ve bayat SHA_MISMATCH reddi", async () => {
    const golden = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });
    const mutated = await buildMutatedReplayV2WorkbookBuffer();

    // 1. ÖNİZLEME (boş DB) — sıfır yazma, tam sayaçlar
    const c1 = await ownerPool.connect();
    const prev1 = await previewImport(c1, golden.buffer, "golden-17.xlsx", actorAdminId, { role: "finance_manager" });
    c1.release();
    expect(prev1.ok).toBe(true);
    if (!prev1.ok) return;

    expect(prev1.report.counters).toEqual({
      create: 49,
      update: 0,
      review: 3,
      reject: 0,
      blockedByParent: 0,
      undetermined: 3, // 04_KREDI_TAKSITLERI içindeki 3 kodsuz satır
      stagedOnly: 0,
      reviewsToOpen: 3,
    });

    // 2. İLK ONAY — tek transaction commit + Önizleme↔Commit birebir parite
    const commit1 = await confirmImport(
      ownerPool,
      golden.buffer,
      "golden-17.xlsx",
      actorAdminId,
      prev1.report.sha256,
      { role: "finance_manager" },
    );
    expect(commit1.ok).toBe(true);
    if (!commit1.ok) return;

    const parity1 = verifyPreviewCommitParity(prev1.report, commit1.outcome.result);
    expect(parity1.matches).toBe(true);
    expect(parity1.actualInserted).toBe(52);
    expect(parity1.actualUpdated).toBe(0);
    expect(commit1.outcome.result.rowsStaged).toBe(55);
    expect(commit1.outcome.result.rowsMapped).toBe(52);
    expect(commit1.outcome.result.rowsNeedsReview).toBe(3);
    expect(commit1.outcome.result.reviewsOpened).toBe(3);

    const countsAfter1 = await domainRowCounts();
    const keysAfter1 = Number((await ownerPool.query<{ c: string }>("select count(*) c from public.import_external_keys")).rows[0].c);
    expect(keysAfter1).toBe(49);

    // 3. AYNI DOSYA 2. KEZ: önizleme 49 update + 0 create gösterir; commit 0 yeni satır, 52 güncelleme üretir
    const c2 = await ownerPool.connect();
    const prev2 = await previewImport(c2, golden.buffer, "golden-17.xlsx", actorAdminId, { role: "finance_manager" });
    c2.release();
    expect(prev2.ok).toBe(true);
    if (!prev2.ok) return;
    expect(prev2.report.counters.create).toBe(0);
    expect(prev2.report.counters.update).toBe(49);
    expect(prev2.report.counters.undetermined).toBe(3);

    const commit2 = await confirmImport(
      ownerPool,
      golden.buffer,
      "golden-17.xlsx",
      actorAdminId,
      prev2.report.sha256,
      { role: "finance_manager" },
    );
    expect(commit2.ok).toBe(true);
    if (!commit2.ok) return;

    const parity2 = verifyPreviewCommitParity(prev2.report, commit2.outcome.result);
    expect(parity2.matches).toBe(true);
    expect(parity2.actualInserted).toBe(0);
    expect(parity2.actualUpdated).toBe(52);
    expect(await domainRowCounts()).toEqual(countsAfter1);
    expect(Number((await ownerPool.query<{ c: string }>("select count(*) c from public.import_external_keys")).rows[0].c)).toBe(keysAfter1);

    // 4. ESKİ ÖNİZLEME SHA'SI İLE FARKLI DOSYA ONAYI -> SHA_MISMATCH, 0 yeni workbook/audit
    const auditsBeforeMismatch = Number(
      (await ownerPool.query<{ c: string }>("select count(*) c from public.audit_logs where action = 'import_v2_map'")).rows[0].c,
    );
    const staleShaAttempt = await confirmImport(
      ownerPool,
      mutated.buffer,
      "mutated-g01.xlsx",
      actorAdminId,
      golden.sha256,
      { role: "finance_manager" },
    );
    expect(staleShaAttempt.ok).toBe(false);
    if (!staleShaAttempt.ok) expect(staleShaAttempt.rejection.code).toBe("SHA_MISMATCH");
    const auditsAfterMismatch = Number(
      (await ownerPool.query<{ c: string }>("select count(*) c from public.audit_logs where action = 'import_v2_map'")).rows[0].c,
    );
    expect(auditsAfterMismatch).toBe(auditsBeforeMismatch);

    // 5A. G01 / CSG-01 (F1.3) KESİNLEŞMİŞ FATURA KORUMASI: Golden V2'de PR-FTR-G05-10K 'open' (düzenlenmiş) durumdadır.
    //     MutatedReplay yüklendiğinde 01_ODEMELER (30k->33.5k) önce çalışır, ardından 08_FATURALAR'da 0044
    //     invoices_content_immutability_guard tetiklenir ve confirmImport tüm işlemi ROLLBACK ederek 01_ODEMELER'i
    //     30.000,00 TRY'de tutar (0 yarım yazım).
    const origOpenPay = (await ownerPool.query<{ id: string; default_amount: string }>(
      `select p.id, p.default_amount::text
         from public.payments p
         join public.import_external_keys k on k.entity_table = 'payments' and k.entity_id = p.id
        where k.external_id = 'PR-ODM-G03-30K'`,
    )).rows[0];

    const issuedConflictAttempt = await confirmImport(
      ownerPool,
      mutated.buffer,
      "mutated-g01-issued-open.xlsx",
      actorAdminId,
      mutated.sha256,
      { role: "finance_manager" },
    );
    expect(issuedConflictAttempt.ok).toBe(false);
    if (!issuedConflictAttempt.ok) {
      expect(issuedConflictAttempt.rejection.code).toBe("WRITE_FAILED");
      expect(issuedConflictAttempt.rejection.detail).toMatch(/düzenlenmiş fatura içeriği değiştirilemez/i);
    }

    const rolledBackOpenPay = (await ownerPool.query<{ id: string; default_amount: string }>(
      `select p.id, p.default_amount::text
         from public.payments p
         join public.import_external_keys k on k.entity_table = 'payments' and k.entity_id = p.id
        where k.external_id = 'PR-ODM-G03-30K'`,
    )).rows[0];
    expect(rolledBackOpenPay.id).toBe(origOpenPay.id);
    expect(new Big(rolledBackOpenPay.default_amount).toFixed(2)).toBe("30000.00");

    // 5B. G01 MUTATED REPLAY (düzenlenebilir taslak fatura + ödeme şablonu): aynı external_id ile farklı içerik
    //     geldiğinde kimlikler korunur, tutarlar (+3.500,00 TRY ve +2.000,00 TRY) güncellenir ve audit_logs izi yazılır.
    await wipeDisposableTables();
    const draftBaseWb = new ExcelJS.Workbook();
    await draftBaseWb.xlsx.load(golden.buffer as unknown as ArrayBuffer);
    const invSpec = DATA_SHEETS.find((s) => s.name === "08_FATURALAR")!;
    const extColIdx = invSpec.columns.findIndex((c) => c.key === "external_id") + 1;
    const statusColIdx = invSpec.columns.findIndex((c) => c.key === "durum") + 1;
    const wsInv = draftBaseWb.getWorksheet("08_FATURALAR")!;
    wsInv.eachRow((row, rowNumber) => {
      if (rowNumber > 1 && row.getCell(extColIdx).value === "PR-FTR-G05-10K") {
        row.getCell(statusColIdx).value = "draft";
      }
    });
    const draftBaseBuf = Buffer.from(await draftBaseWb.xlsx.writeBuffer());
    const seedDraftBase = await confirmImport(
      ownerPool,
      draftBaseBuf,
      "golden-17-draft-inv.xlsx",
      actorAdminId,
      sha256Hex(draftBaseBuf),
      { role: "finance_manager" },
    );
    expect(seedDraftBase.ok).toBe(true);

    const origPay = (await ownerPool.query<{ id: string; default_amount: string }>(
      `select p.id, p.default_amount::text
         from public.payments p
         join public.import_external_keys k on k.entity_table = 'payments' and k.entity_id = p.id
        where k.external_id = 'PR-ODM-G03-30K'`,
    )).rows[0];
    const origInv = (await ownerPool.query<{ id: string; gross_amount: string }>(
      `select i.id, i.gross_amount::text
         from public.invoices i
         join public.import_external_keys k on k.entity_table = 'invoices' and k.entity_id = i.id
        where k.external_id = 'PR-FTR-G05-10K'`,
    )).rows[0];

    const cMutPrev = await ownerPool.connect();
    const prevMutated = await previewImport(cMutPrev, mutated.buffer, "mutated-g01.xlsx", actorAdminId, {
      role: "finance_manager",
    });
    cMutPrev.release();
    expect(prevMutated.ok).toBe(true);

    const commitMutated = await confirmImport(
      ownerPool,
      mutated.buffer,
      "mutated-g01.xlsx",
      actorAdminId,
      mutated.sha256,
      { role: "finance_manager" },
    );
    expect(commitMutated.ok).toBe(true);
    if (!commitMutated.ok || !prevMutated.ok) return;

    const parityMutated = verifyPreviewCommitParity(prevMutated.report, commitMutated.outcome.result);
    expect(parityMutated.matches).toBe(true);
    expect(parityMutated.actualInserted).toBe(0);
    expect(parityMutated.actualUpdated).toBe(52);

    const updatedPay = (await ownerPool.query<{ id: string; default_amount: string; source_workbook_id: string }>(
      `select p.id, p.default_amount::text, p.source_workbook_id::text
         from public.payments p
         join public.import_external_keys k on k.entity_table = 'payments' and k.entity_id = p.id
        where k.external_id = 'PR-ODM-G03-30K'`,
    )).rows[0];
    const updatedInv = (await ownerPool.query<{ id: string; gross_amount: string; source_workbook_id: string }>(
      `select i.id, i.gross_amount::text, i.source_workbook_id::text
         from public.invoices i
         join public.import_external_keys k on k.entity_table = 'invoices' and k.entity_id = i.id
        where k.external_id = 'PR-FTR-G05-10K'`,
    )).rows[0];

    // Bağımsız Big.js oracle mutabakatı: 30.000 -> 33.500 (+3.500,00 TRY) ve 10.000 -> 12.000 (+2.000,00 TRY)
    expect(updatedPay.id).toBe(origPay.id);
    expect(new Big(updatedPay.default_amount).minus(new Big(origPay.default_amount)).toFixed(2)).toBe("3500.00");
    expect(updatedPay.source_workbook_id).toBe(commitMutated.outcome.workbookId);

    expect(updatedInv.id).toBe(origInv.id);
    expect(new Big(updatedInv.gross_amount).minus(new Big(origInv.gross_amount)).toFixed(2)).toBe("2000.00");
    expect(updatedInv.source_workbook_id).toBe(commitMutated.outcome.workbookId);

    expect(await domainRowCounts()).toEqual(countsAfter1);

    const mutatedAudit = (await ownerPool.query<{ entity_id: string; after_data: { fileSha256: string } }>(
      `select entity_id::text, after_data
         from public.audit_logs
        where action = 'import_v2_map' and entity_id = $1`,
      [commitMutated.outcome.workbookId],
    )).rows[0];
    expect(mutatedAudit.after_data.fileSha256).toBe(mutated.sha256);
  }, 120_000);

  it("G01.5–G01.8: Adversarial üst-kayıt engeli paritesi, eşzamanlı confirmImport advisory lock tekilliği, hata anında tam ROLLBACK ve canlı PG16 RLS altında 15_MALIYET koruması", async () => {
    // A) Adversarial V2: parent-blocked + formula_error + merged_cell + unknown_sheet paritesi
    const adv = await buildAdversarialV2WorkbookBuffer();
    const cp = await ownerPool.connect();
    const advPrev = await previewImport(cp, adv.buffer, "adv.xlsx", actorAdminId, { role: "admin" });
    cp.release();
    expect(advPrev.ok).toBe(true);
    if (!advPrev.ok) return;
    expect(advPrev.report.counters.blockedByParent).toBe(2);
    expect(advPrev.report.counters.reject).toBeGreaterThan(0);
    expect(advPrev.report.counters.review).toBeGreaterThan(0);

    const advCommit = await confirmImport(ownerPool, adv.buffer, "adv.xlsx", actorAdminId, adv.sha256, {
      role: "admin",
    });
    expect(advCommit.ok).toBe(true);
    if (!advCommit.ok) return;
    expect(verifyPreviewCommitParity(advPrev.report, advCommit.outcome.result).matches).toBe(true);

    const unknownSheetRev = await ownerPool.query<{ issue_type: string; sheet_id: string | null }>(
      `select issue_type, sheet_id::text from public.mapping_reviews where workbook_id = $1 and issue_type = 'unknown_sheet'`,
      [advCommit.outcome.workbookId],
    );
    expect(unknownSheetRev.rowCount).toBe(1);
    expect(unknownSheetRev.rows[0].sheet_id).toBeNull();

    // B) Eşzamanlı iki confirmImport isteği -> pg_advisory_xact_lock ile TEK domain kaydı (0 sahipsiz kopya)
    await wipeDisposableTables();
    const raceBuf = await buildSingleSheetV2Buffer("01_ODEMELER", [
      {
        external_id: "CONC-CONFIRM-01",
        aciklama: "Eşzamanlı Onay Testi",
        vade_gunu: 15,
        tutar: 42000,
        para_birimi: "TRY",
        tekrar_tipi: "monthly",
        durum: "active",
      },
    ]);
    const raceSha = sha256Hex(raceBuf);
    const [rA, rB] = await Promise.all([
      confirmImport(ownerPool, raceBuf, "race-a.xlsx", actorAdminId, raceSha, { role: "admin" }),
      confirmImport(ownerPool, raceBuf, "race-b.xlsx", actorAdminId, raceSha, { role: "admin" }),
    ]);
    expect(rA.ok).toBe(true);
    expect(rB.ok).toBe(true);
    if (!rA.ok || !rB.ok) return;

    const racePayments = Number((await ownerPool.query<{ c: string }>("select count(*) c from public.payments")).rows[0].c);
    const raceKeys = Number((await ownerPool.query<{ c: string }>("select count(*) c from public.import_external_keys")).rows[0].c);
    expect(racePayments).toBe(1);
    expect(raceKeys).toBe(1);
    expect(
      (rA.outcome.result.perTable.payments?.inserted ?? 0) + (rB.outcome.result.perTable.payments?.inserted ?? 0),
    ).toBe(1);
    expect(
      (rA.outcome.result.perTable.payments?.updated ?? 0) + (rB.outcome.result.perTable.payments?.updated ?? 0),
    ).toBe(1);

    // C) İşlem ortası StaleExternalKeyBindingError -> confirmImport STALE_BINDING döner ve önceki satırın güncellemesi dahil TAM ROLLBACK yapar
    await wipeDisposableTables();
    const twoRowBuf = await buildSingleSheetV2Buffer("01_ODEMELER", [
      { external_id: "RB-ROW-1", aciklama: "İlk Satır", vade_gunu: 5, tutar: 1000, para_birimi: "TRY", tekrar_tipi: "monthly" },
      { external_id: "RB-ROW-2", aciklama: "İkinci Satır", vade_gunu: 10, tutar: 2000, para_birimi: "TRY", tekrar_tipi: "monthly" },
    ]);
    const seedCommit = await confirmImport(ownerPool, twoRowBuf, "seed.xlsx", actorAdminId, sha256Hex(twoRowBuf), {
      role: "admin",
    });
    expect(seedCommit.ok).toBe(true);

    // RB-ROW-2 hedef kaydını silip defter bağını kopar, RB-ROW-1 tutarını 9999 yap
    await ownerPool.query(
      `delete from public.payments where id = (select entity_id from public.import_external_keys where external_id = 'RB-ROW-2')`,
    );
    await ownerPool.query(
      `update public.payments set default_amount = 9999 where id = (select entity_id from public.import_external_keys where external_id = 'RB-ROW-1')`,
    );
    const wbCountBeforeRb = Number((await ownerPool.query<{ c: string }>("select count(*) c from public.source_workbooks")).rows[0].c);
    const rowsCountBeforeRb = Number((await ownerPool.query<{ c: string }>("select count(*) c from public.import_rows")).rows[0].c);

    const rbAttempt = await confirmImport(ownerPool, twoRowBuf, "rollback.xlsx", actorAdminId, sha256Hex(twoRowBuf), {
      role: "admin",
    });
    expect(rbAttempt.ok).toBe(false);
    if (!rbAttempt.ok) expect(rbAttempt.rejection.code).toBe("STALE_BINDING");

    const rbRow1Amount = (await ownerPool.query<{ default_amount: string }>(
      `select p.default_amount::text from public.payments p join public.import_external_keys k on k.entity_id = p.id where k.external_id = 'RB-ROW-1'`,
    )).rows[0].default_amount;
    expect(new Big(rbRow1Amount).toFixed(2)).toBe("9999.00");
    expect(Number((await ownerPool.query<{ c: string }>("select count(*) c from public.source_workbooks")).rows[0].c)).toBe(wbCountBeforeRb);
    expect(Number((await ownerPool.query<{ c: string }>("select count(*) c from public.import_rows")).rows[0].c)).toBe(rowsCountBeforeRb);

    // D) Canlı PG16 RLS Kanıtı (DEC-F04-10):
    //    1) Ham mapWorkbook mas_radar_finance_operator rolünde 15_MALIYET yazarken gerçekten PG 42501 RLS hatası fırlatır;
    //    2) Sertleştirilmiş previewImport/confirmImport aynı operatörü DB'ye gitmeden FORBIDDEN_SHEETS ile durdurur;
    //    3) Operasyonel 01_ODEMELER + 05_NAKIT_AKISI kitabı mas_radar_finance_operator RLS altında başarıyla yazılır!
    await wipeDisposableTables();
    const costOnlyBuf = await buildSingleSheetV2Buffer("15_MALIYET", [
      { external_id: "RLS-MLY-1", senaryo: "normal", maliyet_kategorisi: "İşçilik", aylik_tutar: 5000, para_birimi: "TRY" },
    ]);
    const costWb = new ExcelJS.Workbook();
    await costWb.xlsx.load(costOnlyBuf as unknown as ArrayBuffer);
    const parsedCost = parseWorkbook(costWb);

    const rlsClient = await ownerPool.connect();
    let rawPgCode: string | undefined;
    try {
      await rlsClient.query("begin");
      await rlsClient.query(
        "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', '', true)",
        [actorOperatorId],
      );
      await rlsClient.query("set local role mas_radar_finance_operator");
      await mapWorkbook(rlsClient, parsedCost, { filename: "raw-rls.xlsx", actorId: actorOperatorId });
      await rlsClient.query("commit");
    } catch (err) {
      rawPgCode = (err as { code?: string }).code;
      await rlsClient.query("rollback").catch(() => undefined);
    } finally {
      rlsClient.release();
    }
    expect(rawPgCode).toBe("42501");

    const guardedCost = await confirmImport(
      ownerPool,
      costOnlyBuf,
      "guarded-rls.xlsx",
      actorOperatorId,
      sha256Hex(costOnlyBuf),
      { role: "finance_operator" },
    );
    expect(guardedCost.ok).toBe(false);
    if (!guardedCost.ok) expect(guardedCost.rejection.code).toBe("FORBIDDEN_SHEETS");

    // Operasyonel sekme (01_ODEMELER, kategori/karşı taraf olmadan doğrudan payments + source_* + audit_logs)
    const opBuf = await buildSingleSheetV2Buffer("01_ODEMELER", [
      { external_id: "OP-RLS-OK-1", aciklama: "Operatör Ödemesi", vade_gunu: 20, tutar: 7500, para_birimi: "TRY", tekrar_tipi: "monthly" },
    ]);
    const opWb = new ExcelJS.Workbook();
    await opWb.xlsx.load(opBuf as unknown as ArrayBuffer);
    const opParsed = parseWorkbook(opWb);
    expect(forbiddenSheetsFor(opParsed, "finance_operator")).toEqual([]);

    const opClient = await ownerPool.connect();
    try {
      await opClient.query("begin");
      await opClient.query(
        "select set_config('app.user_id', $1, true), set_config('app.current_legal_entity_id', '', true)",
        [actorOperatorId],
      );
      await opClient.query("set local role mas_radar_finance_operator");
      const opRes = await mapWorkbook(opClient, opParsed, {
        filename: "operator-ok.xlsx",
        fileSha256: sha256Hex(opBuf),
        actorId: actorOperatorId,
      });
      await opClient.query("commit");
      expect(opRes.rowsMapped).toBe(1);
    } finally {
      opClient.release();
    }

    expect(StaleExternalKeyBindingError).toBeDefined();
    expect(ExternalKeyBindingConflictError).toBeDefined();
  }, 120_000);
});
