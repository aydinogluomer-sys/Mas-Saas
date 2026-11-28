/**
 * F2.8 & F2 Faz Kapısı — İki Biçimin (Standart V2 & Legacy v1) Gerçek Tarayıcıdan Commit,
 * Makbuz (`0` Sessiz Satır Kaybı, `CSG-05` `asOf`, Türev Hesaplama Zinciri), `<= 3` Tıklama KPI /
 * Kaynak Satır Erişimi ve Yeniden Yükleme Güncelleme Testi (Uygulama Emri #3).
 *
 * KATI KURALLAR:
 *  1. Yalnız seed edilmiş hazır sonuçlarla GEÇİLMEZ (Uygulama Emri #3): çalışma kitapları gerçek
 *     Chromium tarayıcısında dosya seçiciye yüklenir, önizlenir, onaylanır ve aynı oturumda ekran
 *     çıktıları okunur.
 *  2. QA auth bypass (`MAS_QA_BYPASS_AUTH`), parolasız giriş (`MAS_LOCAL_PASSWORDLESS`) veya
 *     otomatik iş istasyonu girişi (`MAS_LOCAL_WORKSTATION_AUTOLOGIN`) KAPALIDIR; gerçek `/login`
 *     formundan Argon2 parola doğrulaması ve `mas_session` çerezi ile giriş yapılır.
 *  3. Yalnız harcanabilir (`isDisposableDatabaseName === true`, ör. `mas_radar_f28_e2e_verify`)
 *     PostgreSQL 16 hedefine bağlanır; `mas_radar_dev` canlı veritabanına ASLA dokunmaz.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { hash as argon2Hash } from "@node-rs/argon2";
import { Pool } from "pg";
import { importWorkbook } from "../../src/lib/importers/workbook-importer";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  buildGoldenLegacyWorkbookBuffer,
  buildGoldenTcmbRateSet,
  buildGoldenV2RowMap,
  buildGoldenV2WorkbookBuffer,
} from "../fixtures/pr-golden/generator";
import { resolveOwnerSeedUrl, verifyOwnerSeedPoolIdentity } from "../visual/global-setup";

// Herhangi bir üst Playwright yapılandırmasındaki `.auth/*.json` beklentisini devre dışı bırak;
// her test gerçek `/login` formundan kendi oturumunu açar ve diskte `.auth` izi bırakmaz.
test.use({ storageState: { cookies: [], origins: [] } });

const ARGON2_OPTIONS = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const E2E_PASSWORD = "f28-browser-gate-disposable-only";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const RESET_TABLES = [
  "background_jobs",
  "metric_snapshots",
  "management_journal_lines",
  "management_journal_entries",
  "part_profitability_runs",
  "machine_minute_allocations",
  "capacity_models",
  "machine_roi_snapshots",
  "machine_assets",
  "cost_model_items",
  "cost_models",
  "production_parts",
  "facility_movements",
  "credit_facilities",
  "fx_positions",
  "budget_lines",
  "budgets",
  "orders",
  "invoices",
  "products",
  "projects",
  "bank_transactions",
  "bank_accounts",
  "cash_accounts",
  "cashflow_lines",
  "cashflow_months",
  "loan_installments",
  "loans",
  "checks",
  "payment_instances",
  "payments",
  "import_external_keys",
  "mapping_reviews",
  "import_rows",
  "source_cells",
  "source_sheets",
  "source_workbooks",
];

let pool: Pool | null = null;
let adminActorId = "";

function ensurePool(): Pool {
  if (!pool) {
    const rawAppUrl = (process.env.MAS_E2E_DATABASE_URL ?? process.env.DATABASE_URL ?? "").trim();
    const ownerUrl = resolveOwnerSeedUrl(rawAppUrl);
    pool = new Pool({ connectionString: ownerUrl, max: 4 });
  }
  return pool;
}

async function resetDomainAndSeedRates(): Promise<void> {
  const p = ensurePool();
  await p.query(`truncate ${RESET_TABLES.map((t) => `public.${t}`).join(", ")} cascade`);
  await p.query("truncate public.parties, public.categories cascade");

  const rates = buildGoldenTcmbRateSet().complete;
  for (const r of rates) {
    await p.query(
      `insert into public.fx_rate_snapshots (rate_date, base_currency, quote_currency, rate, source, source_ref)
       select $1::date, $2, 'TRY', $3::numeric, 'tcmb', $4
        where not exists (
          select 1 from public.fx_rate_snapshots
           where rate_date = $1::date and base_currency = $2 and quote_currency = 'TRY'
        )`,
      [r.rateDate, r.currency, r.rateTry, r.source],
    );
  }
}

function attachRuntimeErrorGuards(page: Page, bucket: { pageErrors: string[]; server5xx: string[] }): void {
  page.on("pageerror", (err) => {
    bucket.pageErrors.push(err.message);
  });
  page.on("response", (res) => {
    if (res.status() >= 500) {
      bucket.server5xx.push(`${res.status()} ${res.url()}`);
    }
  });
}

async function attachHydratedFile(
  page: Page,
  inputTestId: string,
  payload: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  const input = page.getByTestId(inputTestId);
  await expect(input).toBeVisible({ timeout: 60_000 });

  for (let attempt = 1; attempt <= 6; attempt++) {
    await input.setInputFiles(payload);
    try {
      await expect(page.locator("body")).toContainText(payload.name, { timeout: 4_000 });
      return;
    } catch {
      await input.setInputFiles([]);
      await page.waitForTimeout(800);
    }
  }
  await input.setInputFiles(payload);
  await expect(page.locator("body")).toContainText(payload.name, { timeout: 10_000 });
}

async function loginThroughRealForm(
  page: Page,
  context: BrowserContext,
  username: string,
  nextPath: string,
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(`/login?next=${encodeURIComponent(nextPath)}`, { waitUntil: "networkidle" });
    if (!new URL(page.url()).pathname.startsWith("/login")) break;
    await expect(page.locator('input[name="username"]')).toBeVisible({ timeout: 60_000 });
    await page.fill('input[name="username"]', username);
    await page.fill('input[name="password"]', E2E_PASSWORD);

    await Promise.all([
      page
        .waitForURL((u) => !u.pathname.startsWith("/login") || u.searchParams.has("error"), {
          waitUntil: "domcontentloaded",
          timeout: 60_000,
        })
        .catch(() => undefined),
      page.click('button[type="submit"]'),
    ]);

    const checkUrl = new URL(page.url());
    if (!checkUrl.pathname.startsWith("/login")) break;
    await page.waitForTimeout(1_000);
  }

  const currentUrl = new URL(page.url());
  expect(
    currentUrl.pathname.startsWith("/login"),
    `Gerçek /login girişi başarısız oldu: ${currentUrl.pathname}${currentUrl.search}`,
  ).toBe(false);

  const cookies = await context.cookies();
  const sessionCookie = cookies.find((c) => c.name === "mas_session");
  expect(sessionCookie?.value).toBeTruthy();
}

test.beforeAll(async () => {
  if (process.env.MAS_QA_BYPASS_AUTH) {
    throw new Error("GÜVENLİK DURDURMASI: MAS_QA_BYPASS_AUTH açıkken F2.8 tarayıcı kapısı çalıştırılamaz.");
  }

  const rawAppUrl = (process.env.MAS_E2E_DATABASE_URL ?? process.env.DATABASE_URL ?? "").trim();
  const dbName = databaseNameFromUrl(rawAppUrl);
  if (!dbName || !isDisposableDatabaseName(dbName) || dbName === "mas_radar_dev") {
    throw new Error(
      `GÜVENLİK DURDURMASI: '${dbName ?? "(boş)"}' harcanabilir bir E2E veritabanı değil.`,
    );
  }

  const p = ensurePool();
  await verifyOwnerSeedPoolIdentity(p, dbName);

  const pwHash = await argon2Hash(E2E_PASSWORD, ARGON2_OPTIONS);
  for (const [username, role, displayName] of [
    ["f28_finance_manager", "finance_manager", "F2.8 Finans Müdürü"],
    ["f28_admin", "admin", "F2.8 Sistem Yöneticisi"],
  ] as const) {
    const u = await p.query<{ id: string }>(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values ($1, $2, $3, $4, true, false)
       on conflict (username) do update
         set password_hash = excluded.password_hash,
             role = excluded.role,
             is_active = true,
             failed_login_count = 0,
             locked_until = null,
             must_change_password = false
       returning id::text as id`,
      [username, pwHash, displayName, role],
    );
    if (role === "admin") adminActorId = u.rows[0]!.id;
  }
});

test.afterAll(async () => {
  if (pool) {
    await pool.end().catch(() => undefined);
    pool = null;
  }
});

test.describe("F2.8 & F2 Faz Kapısı — Gerçek Tarayıcıdan İki Biçim (V2 & Legacy) Commit Kanıtı", () => {
  test(
    "1) Standart V2 Akışı: /data/imports/v2 yükleme → ÖNİZLE (0 yazım) → ONAYLA → makbuz (0 sessiz kayıp + asOf + 5 türev adım) → <=3 tıklama ile /payments, /production/roi ve kaynak hücre → 2. yüklemede KPI güncellemesi",
    async ({ browser, baseURL }) => {
      await resetDomainAndSeedRates();

      const context = await browser.newContext({ baseURL });
      const page = await context.newPage();
      const runtimeErrors = { pageErrors: [] as string[], server5xx: [] as string[] };
      attachRuntimeErrorGuards(page, runtimeErrors);

      try {
        // ── Adım 1: Gerçek /login formundan giriş yapıp doğrudan /data/imports/v2 ekranına in ──
        await loginThroughRealForm(page, context, "f28_finance_manager", "/data/imports/v2");
        const goldenV2 = await buildGoldenV2WorkbookBuffer({ mode: "17_sheets_200_cols" });

        await attachHydratedFile(page, "v2-file", {
          name: "golden-v2-f28.xlsx",
          mimeType: XLSX_MIME,
          buffer: goldenV2.buffer,
        });

        await page.getByRole("button", { name: "ÖNİZLE", exact: true }).click();
        const previewPanel = page.getByTestId("v2-preview-report");
        await expect(previewPanel).toBeVisible({ timeout: 30_000 });
        await expect(previewPanel).toContainText("golden-v2-f28.xlsx");

        // Önizleme veritabanına HİÇBİR kayıt yazmamış olmalı
        const wbCountAfterPreview = await ensurePool().query<{ n: number }>(
          "select count(*)::int as n from public.source_workbooks",
        );
        expect(wbCountAfterPreview.rows[0]!.n).toBe(0);

        // ── Adım 2: ONAYLA VE İÇE AKTAR → Makbuz doğrulamaları ──
        await page.getByRole("button", { name: "ONAYLA VE İÇE AKTAR" }).click();
        const receipt = page.getByTestId("v2-import-result");
        await expect(receipt).toBeVisible({ timeout: 120_000 });

        await expect(receipt).toContainText("0 SESSİZ SATIR KAYBI");
        await expect(receipt).toContainText("ÖNİZLEME ↔ COMMIT EŞLEŞTİ");
        await expect(receipt).toContainText("TÜREV HESAPLAMALAR TAMAMLANDI");

        await expect(page.getByTestId("v2-zero-row-loss")).toContainText(
          "55 okunan = 52 alana yazılan + 3 inceleme + 0 reddedilen + 0 üst-engelli + 0 yalnız hazırlık · 0 sessiz satır kaybı doğrulandı",
        );
        await expect(page.getByTestId("v2-asof-range")).toContainText("2026-01-01 → 2027-06-30");

        for (const stepKey of [
          "payment_window",
          "cashflow_continuity",
          "management_ledger_sync",
          "part_profitability",
          "metric_snapshots",
        ]) {
          await expect(page.getByTestId(`v2-recompute-step-${stepKey}`)).toContainText("TAMAMLANDI");
        }

        // Etkilenen ekran ve kaynak sekme kısayolları makbuzda görünür olmalı
        const paymentsShortcut = page.getByTestId("v2-shortcut-payments-radar");
        const roiShortcut = page.getByTestId("v2-shortcut-production-roi");
        const sheet01Shortcut = page.getByTestId("v2-sheet-link-01_ODEMELER");
        await expect(paymentsShortcut).toHaveAttribute("href", "/payments");
        await expect(roiShortcut).toHaveAttribute("href", "/production/roi");
        await expect(sheet01Shortcut).toBeVisible();

        // ── Adım 3A: Makbuzdan 1. tıklama ile /production/roi KPI doğrulaması (`<= 3` tıklama!) ──
        const [roiPage] = await Promise.all([
          context.waitForEvent("page"),
          roiShortcut.click({ modifiers: ["Control"] }),
        ]);
        attachRuntimeErrorGuards(roiPage, runtimeErrors);
        await roiPage.waitForURL((u) => u.pathname === "/production/roi", {
          waitUntil: "domcontentloaded",
          timeout: 90_000,
        });
        await expect(roiPage.locator("body")).toContainText("AWEA CNC İşleme Merkezi (G09)", {
          timeout: 60_000,
        });
        await expect(roiPage.locator("body")).toContainText("120.000");
        await expect(roiPage.locator("body")).toContainText("24.000");
        await expect(roiPage.locator("body")).toContainText("%20.00");
        await roiPage.close();

        // ── Adım 3B: Makbuzdan 1. tıklama ile kaynak satır (/data/imports/[wbId]/sheets/[sheetId]) ──
        const [sheetPage] = await Promise.all([
          context.waitForEvent("page"),
          sheet01Shortcut.click({ modifiers: ["Control"] }),
        ]);
        attachRuntimeErrorGuards(sheetPage, runtimeErrors);
        await sheetPage.waitForURL(
          (u) => /^\/data\/imports\/[0-9a-f-]{36}\/sheets\/[0-9a-f-]{36}$/.test(u.pathname),
          { waitUntil: "domcontentloaded", timeout: 90_000 },
        );
        await expect(sheetPage.locator("body")).toContainText("01_ODEMELER", { timeout: 60_000 });
        await expect(sheetPage.locator("body")).toContainText("PR-ODM-G03-30K");
        await expect(sheetPage.locator("body")).toContainText("TEDARİKÇİ ÇELİK Hammadde Ödemesi (G03)");
        await expect(sheetPage.locator("body")).toContainText("30000");
        await expect(sheetPage.locator("body")).toContainText("yazıldı");
        await sheetPage.close();

        // ── Adım 3C: Makbuzdan normal sol tıklama (1. tıklama) ile /payments KPI ekranına git ──
        await Promise.all([
          page.waitForURL((u) => u.pathname === "/payments", {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          paymentsShortcut.click(),
        ]);
        await expect(page.locator("body")).toContainText("80.000 TL", { timeout: 60_000 });
        await expect(page.locator("body")).toContainText("1.295.000 TL");

        // 2. tıklama ile /payments/items ekranında G03 (30.000 TRY) şablon satırını doğrula (`<= 3` tıklama!)
        await Promise.all([
          page.waitForURL((u) => u.pathname === "/payments/items", {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          page.getByRole("link", { name: "Tüm Ödeme Kalemleri" }).click(),
        ]);
        await expect(page.locator("body")).toContainText("TEDARİKÇİ ÇELİK Hammadde Ödemesi (G03)", {
          timeout: 60_000,
        });
        await expect(page.locator("body")).toContainText("30.000");

        // ── Adım 4: Aynı oturumda tutarları değiştirilmiş 2. V2 yüklemesi → KPI güncellenmeli! ──
        const baseRows = buildGoldenV2RowMap();
        const mutatedV2 = await buildGoldenV2WorkbookBuffer({
          mode: "17_sheets_200_cols",
          rowOverrides: {
            "01_ODEMELER": baseRows["01_ODEMELER"].map((r) =>
              r.external_id === "PR-ODM-G03-30K" ? { ...r, tutar: 42500 } : r,
            ),
            "16_MAKINE_ROI": baseRows["16_MAKINE_ROI"].map((r) =>
              r.external_id === "PR-MKN-G09-FULL" ? { ...r, aylik_gelir: 6000 } : r,
            ),
          },
        });

        await page.goto("/data/imports/v2", { waitUntil: "domcontentloaded" });
        await attachHydratedFile(page, "v2-file", {
          name: "golden-v2-f28-mutated.xlsx",
          mimeType: XLSX_MIME,
          buffer: mutatedV2.buffer,
        });
        await page.getByRole("button", { name: "ÖNİZLE", exact: true }).click();
        await expect(page.getByTestId("v2-preview-report")).toContainText("golden-v2-f28-mutated.xlsx", {
          timeout: 90_000,
        });

        await page.getByRole("button", { name: "ONAYLA VE İÇE AKTAR" }).click();
        const receipt2 = page.getByTestId("v2-import-result");
        await expect(receipt2).toBeVisible({ timeout: 120_000 });
        await expect(receipt2).toContainText("golden-v2-f28-mutated.xlsx");
        await expect(page.getByTestId("v2-zero-row-loss")).toContainText("0 sessiz satır kaybı doğrulandı");

        // Kopya domain satırı oluşmamış olmalı (payments=5, machine_assets=2, machine_roi_snapshots=2)
        const postUpdateCounts = await ensurePool().query<{
          payments: number;
          machines: number;
          roi_snaps: number;
        }>(
          `select (select count(*)::int from public.payments) as payments,
                  (select count(*)::int from public.machine_assets) as machines,
                  (select count(*)::int from public.machine_roi_snapshots) as roi_snaps`,
        );
        expect(postUpdateCounts.rows[0]).toEqual({ payments: 5, machines: 2, roi_snaps: 2 });

        // Makbuzdan 1. tıklamayla /payments ekranına in: 7g çıkış 80.000 -> 92.500 TL, portföy 1.295.000 -> 1.307.500 TL!
        await Promise.all([
          page.waitForURL((u) => u.pathname === "/payments", {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          page.getByTestId("v2-shortcut-payments-radar").click(),
        ]);
        await expect(page.locator("body")).toContainText("92.500 TL", { timeout: 60_000 });
        await expect(page.locator("body")).toContainText("1.307.500 TL");

        // 2. tıklamayla /payments/items ekranında G03 şablon tutarının 42.500 TRY olduğunu doğrula
        await Promise.all([
          page.waitForURL((u) => u.pathname === "/payments/items", {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          page.getByRole("link", { name: "Tüm Ödeme Kalemleri" }).click(),
        ]);
        await expect(page.locator("body")).toContainText("42.500", { timeout: 60_000 });

        // Aynı oturumda /production/roi ekranında yıllık netin 36.000 TRY ve yalın ROI'nin %30.00 olduğunu oku
        await page.goto("/production/roi", { waitUntil: "domcontentloaded" });
        await expect(page.locator("body")).toContainText("36.000", { timeout: 60_000 });
        await expect(page.locator("body")).toContainText("%30.00");

        expect(runtimeErrors.pageErrors).toEqual([]);
        expect(runtimeErrors.server5xx).toEqual([]);
      } finally {
        await context.close();
      }
    },
  );

  test(
    "2) Legacy (v1) Akışı: /data/imports sihirbazından gerçek Legacy dosya yükleme + klasik koordinat tabanlı çalışma kitabı eşleme aksiyonları ve ekran çıktısı doğrulaması",
    async ({ browser, baseURL }) => {
      await resetDomainAndSeedRates();

      const context = await browser.newContext({ baseURL });
      const page = await context.newPage();
      const runtimeErrors = { pageErrors: [] as string[], server5xx: [] as string[] };
      attachRuntimeErrorGuards(page, runtimeErrors);

      try {
        const legacyArtifact = await buildGoldenLegacyWorkbookBuffer();

        // ── Bölüm 2A: Gerçek /login formundan giriş yapıp doğrudan /data/imports ekranına in ──
        await loginThroughRealForm(page, context, "f28_admin", "/data/imports");
        await attachHydratedFile(page, "wizard-file-input", {
          name: "golden-legacy-wizard.xlsx",
          mimeType: XLSX_MIME,
          buffer: legacyArtifact.buffer,
        });

        await page.getByRole("button", { name: "1 · Sütunları Analiz Et" }).click();
        await expect(page.locator("body")).toContainText("2 · KOLON EŞLEŞTİRME HARİTASI", {
          timeout: 90_000,
        });
        await expect(page.locator("body")).toContainText("Serbest .XLSX Sütun Eşleştirme");

        // Legacy kitaptaki 'tablo' sekmesini 16_MAKINE_ROI hedef modülüne bağla
        await page.getByLabel("Kaynak Sekme:").selectOption("tablo");
        await page.getByLabel("Hedef V2 Modülü:").selectOption("16_MAKINE_ROI");
        await page.getByRole("button", { name: "Başlıkları Yeniden Eşle" }).click();
        await expect(page.locator("th", { hasText: "Hedef V2 Alanı (16_MAKINE_ROI)" })).toBeVisible({
          timeout: 60_000,
        });

        // Kolon 0 -> makine_adi ('Awea'), Kolon 1 -> alis_bedeli (120000)
        const mappingSelects = page.locator("table tbody select");
        await expect(mappingSelects.first()).toBeVisible();
        await mappingSelects.nth(0).selectOption("makine_adi");
        await mappingSelects.nth(1).selectOption("alis_bedeli");

        await page.getByRole("button", { name: "2 · Eşleştirmeyi Doğrula & Satırları Önizle" }).click();
        await expect(page.locator("body")).toContainText("3 · ATOMİK ÖNİZLEME RAPORU", {
          timeout: 90_000,
        });

        await page.getByRole("button", { name: "3 · Onayla ve Atomik Olarak İçe Aktar" }).click();
        const wizardResult = page.getByTestId("wizard-import-result");
        await expect(wizardResult).toBeVisible({ timeout: 60_000 });
        await expect(wizardResult).toContainText("machine_assets:");

        // Çalışma kitabı detayına git ve kaynak izini doğrula
        await Promise.all([
          page.waitForURL((u) => /^\/data\/imports\/[0-9a-f-]{36}$/.test(u.pathname), {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          wizardResult.getByRole("link", { name: /Kaynak İzi & Workbook Detayını Aç/ }).click(),
        ]);
        await expect(page.locator("body")).toContainText("golden-legacy-wizard.xlsx", {
          timeout: 60_000,
        });
        await expect(page.locator("body")).toContainText("16_MAKINE_ROI");

        // Aynı oturumda /production/roi ekranında 'Awea' ve 120.000 TRY yatırım tutarını doğrula
        await page.goto("/production/roi", { waitUntil: "domcontentloaded" });
        await expect(page.locator("body")).toContainText("Awea", { timeout: 60_000 });
        await expect(page.locator("body")).toContainText("120.000");

        // ── Bölüm 2B: Klasik koordinat tabanlı Legacy (v1, status='parsed') çalışma kitabı detay eşleme aksiyonu ──
        const stagedLegacy = await importWorkbook(
          ensurePool(),
          legacyArtifact.buffer,
          "golden-legacy-classic-v1.xlsx",
          adminActorId,
        );
        expect(stagedLegacy.ok).toBe(true);
        expect(stagedLegacy.sheets).toBe(8);

        await page.goto("/data/imports", { waitUntil: "domcontentloaded" });
        const classicLink = page.getByRole("link", { name: "golden-legacy-classic-v1.xlsx" });
        await expect(classicLink).toBeVisible({ timeout: 60_000 });

        await Promise.all([
          page.waitForURL((u) => u.pathname === `/data/imports/${stagedLegacy.workbookId}`, {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          classicLink.click(),
        ]);
        await expect(page.locator("body")).toContainText("ödeme tablosu", { timeout: 60_000 });
        await expect(page.locator("body")).toContainText("kapasite");

        // Klasik Legacy ödeme matrisi aktarım aksiyonunu tarayıcıdan tetikle (/payments?mapped=... yönlendirmesi)
        await Promise.all([
          page.waitForURL((u) => u.pathname === "/payments" && u.searchParams.has("mapped"), {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          page.getByRole("button", { name: /kabul edilenleri radar'a aktar/i }).click(),
        ]);
        await expect(page.locator("body")).toContainText("80.000 TL", { timeout: 60_000 });

        await page.goto("/payments/items", { waitUntil: "domcontentloaded" });
        await expect(page.locator("body")).toContainText("TEDARİKÇİ ÇELİK Hammadde (G03)", {
          timeout: 60_000,
        });
        await expect(page.locator("body")).toContainText("30.000");
        await expect(page.locator("body")).toContainText("FABRİKA KİRA Ay Sonu");
        await expect(page.locator("body")).toContainText("50.000");

        // Çalışma kitabı detayına dön, klasik üretim analitiği aktarımını tetikle ve çıktıyı doğrula
        await page.goto(`/data/imports/${stagedLegacy.workbookId}`, { waitUntil: "domcontentloaded" });
        await Promise.all([
          page.waitForURL((u) => u.pathname.startsWith("/production"), {
            waitUntil: "domcontentloaded",
            timeout: 90_000,
          }),
          page.getByRole("button", { name: /üretim analitiğini aktar/i }).click(),
        ]);
        await page.goto("/production/costs", { waitUntil: "domcontentloaded" });
        await expect(page.locator("body")).toContainText("15", { timeout: 60_000 });

        expect(runtimeErrors.pageErrors).toEqual([]);
        expect(runtimeErrors.server5xx).toEqual([]);
      } finally {
        await context.close();
      }
    },
  );
});
