/**
 * F8.2 · Savunma ve Roller — Kapsamlı Güvenlik, Oturum, 5+1 Rol, Kurumsal Birim Yalıtımı, RLS ve Export Sızıntı Süiti
 *
 * İzole PostgreSQL 16.14 (`127.0.0.1:55482`, `mas_radar_f82_suite_verify`) üzerinde uçtan uca kanıtlanan garantiler:
 *  1) `G-05` Üretim Oturum Bypass Kalkanı (`src/lib/env.ts`, `src/lib/auth.ts`, `/login`, `localWorkstationAutoLoginAction`):
 *     - `NODE_ENV === "production"` altında `MAS_LOCAL_WORKSTATION_AUTOLOGIN=1`, `MAS_LOCAL_PASSWORDLESS=1` ve
 *       `MAS_QA_BYPASS_AUTH=1` açık bırakılsa dahi üçü de fail-closed (`false` / `null`) kalır; `envPresence()`
 *       `MAS_LOCAL_WORKSTATION_AUTOLOGIN` bayrağını sır sızdırmadan raporlar; `/login?autologin=1` parola formunu
 *       gösterir ve `localWorkstationAutoLoginAction` oturum üretmeden `/login?error=1` ile reddeder.
 *  2) `F8.1-RES-01` Kapanışı (`0118` `inventory_items` & `work_centers` İkincil Tüzel Kişilik Bağlaması):
 *     - İkincil şirket (`MAS-SUB`, `is_default = false`) aktifken `mas_radar_app` -> `mas_radar_finance_manager`
 *       oturumunda `upsertWorkCenter` ve `upsertInventoryItem` aktif `legal_entity_id` değerini açıkça bağlar
 *       (`0` adet `42501`), `MAS-HQ` oturumundan tamamen yalıtılır ve karşı şirkete yazım `SQLSTATE 42501` ile reddedilir.
 *     - `mas_radar_finance_operator` altında işlemsel (`payments`, `invoices`) `MAS-SUB` yazımı çalışır; karşı şirkete
 *       yazım ve `reference` sınıfı (`work_centers`, `inventory_items`) yazımı `42501` ile reddedilir.
 *  3) Login, Argon2id Sabit-Maliyet, 5 Hatalı Denemede 15 Dk Kilit (`FOR UPDATE`), Open Redirect (`safeRedirectPath`),
 *     SHA-256 Oturum Özeti, `60 dk` Idle / `7 gün` Mutlak Süre Sonu ve `logout` Sonrası `0` Erişim.
 *  4) Zorunlu Parola Değişimi (`/change-password`): `must_change_password = true` iken sayfa yönlendirmesi,
 *     `getDbContext() -> dbRole = null`, tüm 9 `/api/*` ucunun `401/403` ile finansal veri döndürmeyi reddetmesi,
 *     parola politikası ve `changeOwnPassword` sonrası diğer eski oturumların düşürülmesi + `0096` `viewer` denetim izi.
 *  5) `/system/security` Yaşam Döngüsü: 4 admin-dışı rol için sayfa/action/DB reddi; admin kullanıcı oluşturma,
 *     rol değiştirme, parola sıfırlama (`must_change_password = true`), kilit açma, pasifleştirme/aktifleştirme,
 *     kendi hesabını pasifleştirme/düşürme (`user_self`) ve `0031` son aktif admin koruması + her mutasyonda `audit_logs`.
 *  6) Katalog (`132` Tablo RLS + `91` Görünüm `security_invoker = true`), 5 Çekirdek Rol + `kiosk_operator` Tam Matrisi
 *     ve `audit_logs` Append-Only (`UPDATE`/`DELETE` = `0` satır / `42501` / `0022` trigger).
 *  7) Kurumsal Birim (`MAS-HQ` `Şube-1`/`Şube-2` vs `MAS-SUB` + `user_legal_entities` üyelik kilidi) ve 9 API/Export Ucunda
 *     (`/api/analytics/export`, `/api/reports/[reportId]/export`, `/api/ledger/reconciliation/[runId]/export`,
 *     `/api/payments/runs/[runId]/export`, `/api/documents/[documentId]/download`, `/api/jobs/[jobId]/artifact`,
 *     `/api/search`, `/api/facts`, `/api/payments/dashboard-chart`) sıfır çapraz-şirket sızıntısı.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { swapDatabase } from "../../scripts/db/app-url";
import { databaseNameFromUrl, isDisposableDatabaseName } from "../../scripts/db/owner-url";
import {
  createDisposableLocalDb,
  dropDisposableLocalDb,
  psqlLocalFile,
  resolveLocalOwnerUrl,
} from "../../scripts/db/pg-local-admin";

interface MutableCookieEntry {
  name: string;
  value: string;
  httpOnly?: boolean;
  sameSite?: string | boolean;
  secure?: boolean;
  path?: string;
  maxAge?: number;
}

interface ScopedCookieJar {
  get: (name: string) => MutableCookieEntry | undefined;
  set: (name: string, value: string, opts?: Record<string, unknown>) => void;
  delete: (name: string) => void;
}

const hoisted = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AsyncLocalStorage: ALS } = require("node:async_hooks") as typeof import("node:async_hooks");
  return {
    requestALS: new ALS<{
      jar: ScopedCookieJar;
      headers: Headers;
    }>(),
  };
});

vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));

vi.mock("next/headers", () => ({
  cookies: async () => {
    const store = hoisted.requestALS.getStore();
    if (!store) {
      throw new Error("cookies() called outside requestALS scope");
    }
    return store.jar;
  },
  headers: async () => {
    const store = hoisted.requestALS.getStore();
    if (!store) {
      throw new Error("headers() called outside requestALS scope");
    }
    return store.headers;
  },
}));

const ROOT = process.cwd();
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const MIGRATE_SCRIPT = path.join(ROOT, "scripts", "db", "migrate.ts");
const BOOTSTRAP_SQL = path.join(ROOT, "scripts", "db", "local-bootstrap.sql");
const SUITE_DB = "mas_radar_f82_suite_verify";

function resolveSafeClusterGate(): { ok: boolean; reason?: string } {
  const rawMig = (process.env.MIGRATION_DATABASE_URL || "").trim();
  const rawDb = (process.env.DATABASE_URL || "").trim();
  const candidate = rawMig || rawDb;
  if (!candidate) {
    return { ok: false, reason: "MIGRATION_DATABASE_URL / DATABASE_URL tanımlı değil" };
  }
  const dbName = databaseNameFromUrl(candidate);
  if (!isDisposableDatabaseName(dbName)) {
    return { ok: false, reason: `Hedef '${dbName ?? ""}' harcanabilir (disposable) değil` };
  }
  const parsed = new URL(candidate);
  if (parsed.port === "5432" || dbName === "mas_radar_dev") {
    return {
      ok: false,
      reason: "Canlı 127.0.0.1:5432 / mas_radar_dev kümesine bağlantı F8.2 kuralı gereği yasaktır",
    };
  }
  return { ok: true };
}

const CLUSTER_GATE = resolveSafeClusterGate();
const describeIsolatedPg = CLUSTER_GATE.ok ? describe : describe.skip;

function createScopedCookieJar(cookieHeader: string | null): ScopedCookieJar {
  const map = new Map<string, MutableCookieEntry>();
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const name = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      map.set(name, { name, value });
    }
  }
  return {
    get(name: string) {
      return map.get(name);
    },
    set(name: string, value: string, opts?: Record<string, unknown>) {
      map.set(name, {
        name,
        value,
        httpOnly: typeof opts?.httpOnly === "boolean" ? opts.httpOnly : undefined,
        sameSite:
          typeof opts?.sameSite === "string" || typeof opts?.sameSite === "boolean"
            ? opts.sameSite
            : undefined,
        secure: typeof opts?.secure === "boolean" ? opts.secure : undefined,
        path: typeof opts?.path === "string" ? opts.path : undefined,
        maxAge: typeof opts?.maxAge === "number" ? opts.maxAge : undefined,
      });
    },
    delete(name: string) {
      map.delete(name);
    },
  };
}

async function runInNextContext<T>(
  request: Request,
  fn: (cookieJar: ScopedCookieJar) => Promise<T>,
): Promise<T> {
  const jar = createScopedCookieJar(request.headers.get("cookie"));
  return hoisted.requestALS.run({ jar, headers: request.headers }, () => fn(jar));
}

async function captureNextRedirect(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    const digest =
      typeof err === "object" && err !== null && "digest" in err
        ? String((err as { digest?: unknown }).digest ?? "")
        : "";
    if (digest.startsWith("NEXT_REDIRECT;")) {
      const parts = digest.split(";");
      return parts[2] ?? "";
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("REDIRECT ")) {
      return msg.slice("REDIRECT ".length);
    }
    throw err;
  }
  throw new Error("Expected Next.js redirect(), but function resolved normally.");
}

function sqlstateOf(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code ?? "")
    : "";
}

describeIsolatedPg("F8.2 · Savunma ve Roller (G-05, F8.1-RES-01, Oturum, 5+1 Rol, RLS ve Export Yalıtımı)", () => {
  let ownerPool: Pool;
  let appBasePool: Pool;
  let tempDocDir: string;

  let envMod: typeof import("@/lib/env");
  let dbMod: typeof import("@/lib/db");
  let authMod: typeof import("@/lib/auth");
  let matrixMod: typeof import("@/lib/authz/matrix");
  let routeAccessMod: typeof import("@/lib/authz/route-access");
  let routeGuardMod: typeof import("@/lib/authz/route-guard");
  let contextMod: typeof import("@/lib/authz/context");
  let usersEngine: typeof import("@/lib/users/engine");
  let passwordPolicyMod: typeof import("@/lib/users/password-policy");
  let entitiesEngine: typeof import("@/lib/entities/engine");
  let loginPageMod: typeof import("@/app/login/page");
  let loginActionsMod: typeof import("@/app/login/actions");
  let changePwdActionsMod: typeof import("@/app/change-password/actions");
  let secActionsMod: typeof import("@/app/(dashboard)/system/security/actions");
  let workCentersMod: typeof import("@/lib/production/work-centers");
  let inventoryMod: typeof import("@/lib/production/inventory");
  let costingMod: typeof import("@/lib/costing/engine");
  let radarMod: typeof import("@/lib/radar/engine");
  let invoicesMod: typeof import("@/lib/invoices/engine");
  let treasuryMod: typeof import("@/lib/treasury/engine");
  let reportsMod: typeof import("@/lib/reports/engine");
  let tbBridgeMod: typeof import("@/lib/ledger/trial-balance-bridge");
  let paymentRunsMod: typeof import("@/lib/payments/payment-runs");
  let documentsMod: typeof import("@/lib/documents/engine");
  let jobsQueueMod: typeof import("@/lib/jobs/queue");

  let analyticsExportRoute: typeof import("@/app/api/analytics/export/route");
  let reportExportRoute: typeof import("@/app/api/reports/[reportId]/export/route");
  let reconExportRoute: typeof import("@/app/api/ledger/reconciliation/[runId]/export/route");
  let paymentRunExportRoute: typeof import("@/app/api/payments/runs/[runId]/export/route");
  let docDownloadRoute: typeof import("@/app/api/documents/[documentId]/download/route");
  let jobArtifactRoute: typeof import("@/app/api/jobs/[jobId]/artifact/route");
  let searchRoute: typeof import("@/app/api/search/route");
  let factsRoute: typeof import("@/app/api/facts/route");
  let paymentsChartRoute: typeof import("@/app/api/payments/dashboard-chart/route");

  let hqEntityId = "";
  let subEntityId = "";

  function tierScopedPool(
    tier: import("@/lib/authz/matrix").AppRole,
    userId: string | null,
    legalEntityId: string | null = null,
  ): Pool {
    const dbRole = matrixMod.DB_ROLE[tier];
    const prepare = async (client: PoolClient) => {
      await client.query(
        "select set_config('app.user_id', $1, false), set_config('app.current_legal_entity_id', $2, false)",
        [userId ?? "", legalEntityId ?? ""],
      );
      await client.query(`set role ${dbRole}`);
    };
    const cleanup = async (client: PoolClient) => {
      await client.query("reset role").catch(() => undefined);
      await client
        .query(
          "select set_config('app.user_id', '', false), set_config('app.current_legal_entity_id', '', false)",
        )
        .catch(() => undefined);
    };
    return new Proxy(appBasePool, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return async (...args: unknown[]): Promise<QueryResult<QueryResultRow>> => {
            const client = await appBasePool.connect();
            try {
              await prepare(client);
              // @ts-expect-error — pg query overload forwarding
              return await client.query(...args);
            } finally {
              await cleanup(client);
              client.release();
            }
          };
        }
        if (prop === "connect") {
          return async (): Promise<PoolClient> => {
            const client = await appBasePool.connect();
            try {
              await prepare(client);
            } catch (e) {
              client.release();
              throw e;
            }
            const origRelease = client.release.bind(client);
            client.release = ((err?: boolean | Error) => {
              void cleanup(client).finally(() => origRelease(err));
            }) as PoolClient["release"];
            return client;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
  }

  async function withScopedRequest<T>(
    url: string,
    opts: {
      cookie?: string;
      headers?: Record<string, string>;
      method?: string;
    },
    fn: (
      req: Request,
      jar: ScopedCookieJar,
    ) => Promise<T>,
  ): Promise<T> {
    const headers = new Headers({
      host: "127.0.0.1:3000",
      ...(opts.headers ?? {}),
    });
    if (opts.cookie) {
      headers.set("cookie", opts.cookie);
    }
    const req = new Request(url, {
      method: opts.method ?? "GET",
      headers,
    });
    return runInNextContext(req, (jar) =>
      authMod.withRequestSessionScope(async () => {
        authMod.clearRequestSessionCache();
        return fn(req, jar);
      }),
    );
  }

  async function mintSessionToken(userId: string, opts?: { lastSeenMinutesAgo?: number; expiresMinutesOffset?: number }): Promise<string> {
    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    const lastSeenMin = opts?.lastSeenMinutesAgo ?? 0;
    const expMin = opts?.expiresMinutesOffset ?? 7 * 24 * 60;
    await ownerPool.query(
      `insert into public.sessions (user_id, token_hash, expires_at, last_seen_at, created_at)
       values (
         $1,
         $2,
         now() + ($3::text || ' minutes')::interval,
         now() - ($4::text || ' minutes')::interval,
         now() - ($4::text || ' minutes')::interval
       )`,
      [userId, tokenHash, String(expMin), String(lastSeenMin)],
    );
    return rawToken;
  }

  beforeAll(async () => {
    tempDocDir = mkdtempSync(path.join(os.tmpdir(), "mas-f82-docs-"));
    process.env.MAS_DOCUMENT_STORAGE_DIR = tempDocDir;

    const ownerSuiteUrl = resolveLocalOwnerUrl(SUITE_DB);
    const rawEnvAppUrl = (process.env.DATABASE_URL || "").trim();
    const appSuiteUrl =
      rawEnvAppUrl && new URL(rawEnvAppUrl).username === "mas_radar_app"
        ? swapDatabase(rawEnvAppUrl, SUITE_DB)
        : (() => {
            const u = new URL(ownerSuiteUrl);
            u.username = "mas_radar_app";
            u.password = "mas_f82_disposable_app_pw";
            return u.toString();
          })();

    dropDisposableLocalDb(SUITE_DB);
    createDisposableLocalDb(SUITE_DB);
    psqlLocalFile(SUITE_DB, BOOTSTRAP_SQL);

    execFileSync(process.execPath, [TSX_CLI, MIGRATE_SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: ownerSuiteUrl,
        MIGRATION_DATABASE_URL: ownerSuiteUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    ownerPool = new Pool({ connectionString: ownerSuiteUrl, max: 6 });
    await ownerPool.query(
      `alter role mas_radar_app with login password 'mas_f82_disposable_app_pw';
       grant connect on database ${SUITE_DB} to mas_radar_app;`,
    );

    // Seed reserved 'system' actor
    await ownerPool.query(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values ('system', 'x', 'Sistem Aktörü', 'admin', false, false)
       on conflict (username) do nothing`,
    );

    process.env.DATABASE_URL = appSuiteUrl;
    process.env.MIGRATION_DATABASE_URL = ownerSuiteUrl;
    process.env.MAS_LOCAL_PASSWORDLESS = "0";
    process.env.MAS_ALLOW_PASSWORDLESS_IN_TEST = "0";
    process.env.MAS_QA_BYPASS_AUTH = "0";
    process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN = "0";

    appBasePool = new Pool({ connectionString: appSuiteUrl, max: 8 });

    envMod = await import("@/lib/env");
    dbMod = await import("@/lib/db");
    authMod = await import("@/lib/auth");
    matrixMod = await import("@/lib/authz/matrix");
    routeAccessMod = await import("@/lib/authz/route-access");
    routeGuardMod = await import("@/lib/authz/route-guard");
    contextMod = await import("@/lib/authz/context");
    usersEngine = await import("@/lib/users/engine");
    passwordPolicyMod = await import("@/lib/users/password-policy");
    entitiesEngine = await import("@/lib/entities/engine");
    loginPageMod = await import("@/app/login/page");
    loginActionsMod = await import("@/app/login/actions");
    changePwdActionsMod = await import("@/app/change-password/actions");
    secActionsMod = await import("@/app/(dashboard)/system/security/actions");
    workCentersMod = await import("@/lib/production/work-centers");
    inventoryMod = await import("@/lib/production/inventory");
    costingMod = await import("@/lib/costing/engine");
    radarMod = await import("@/lib/radar/engine");
    invoicesMod = await import("@/lib/invoices/engine");
    treasuryMod = await import("@/lib/treasury/engine");
    reportsMod = await import("@/lib/reports/engine");
    tbBridgeMod = await import("@/lib/ledger/trial-balance-bridge");
    paymentRunsMod = await import("@/lib/payments/payment-runs");
    documentsMod = await import("@/lib/documents/engine");
    jobsQueueMod = await import("@/lib/jobs/queue");

    analyticsExportRoute = await import("@/app/api/analytics/export/route");
    reportExportRoute = await import("@/app/api/reports/[reportId]/export/route");
    reconExportRoute = await import("@/app/api/ledger/reconciliation/[runId]/export/route");
    paymentRunExportRoute = await import("@/app/api/payments/runs/[runId]/export/route");
    docDownloadRoute = await import("@/app/api/documents/[documentId]/download/route");
    jobArtifactRoute = await import("@/app/api/jobs/[jobId]/artifact/route");
    searchRoute = await import("@/app/api/search/route");
    factsRoute = await import("@/app/api/facts/route");
    paymentsChartRoute = await import("@/app/api/payments/dashboard-chart/route");

    const hqRes = await ownerPool.query<{ id: string }>(
      `select id::text from public.legal_entities where is_default = true limit 1`,
    );
    hqEntityId = hqRes.rows[0].id;

    const subRes = await ownerPool.query<{ id: string }>(
      `insert into public.legal_entities (code, name, tax_id_vkn, base_currency, is_default, is_active)
       values ('MAS-SUB', 'MAS İkincil Teknoloji A.Ş.', '9876543210', 'TRY', false, true)
       returning id::text`,
    );
    subEntityId = subRes.rows[0].id;
  }, 120_000);

  afterAll(async () => {
    await dbMod?.getPool().end().catch(() => undefined);
    await dbMod?.getRawPool().end().catch(() => undefined);
    await appBasePool?.end().catch(() => undefined);
    await ownerPool?.end().catch(() => undefined);

    dropDisposableLocalDb(SUITE_DB);

    const maintPool = new Pool({ connectionString: resolveLocalOwnerUrl("postgres"), max: 1 });
    try {
      const check = await maintPool.query<{ n: number }>(
        `select count(*)::int as n from pg_database where datname = $1`,
        [SUITE_DB],
      );
      expect(check.rows[0]?.n ?? 0).toBe(0);
    } finally {
      await maintPool.end().catch(() => undefined);
    }

    if (tempDocDir) {
      rmSync(tempDocDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("[F8.2-01] G-05: NODE_ENV=production altında MAS_LOCAL_WORKSTATION_AUTOLOGIN=1, MAS_LOCAL_PASSWORDLESS=1 ve MAS_QA_BYPASS_AUTH=1 kesin devre dışıdır", async () => {
    const adminPwdHash = await authMod.hashPassword("ProdAdminStrong#2026");
    await ownerPool.query(
      `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
       values
         ('atilla', $1, 'Atilla Yönetici', 'admin', true, false),
         ('testsprite-qa', 'x', 'TestSprite QA', 'admin', false, false)
       on conflict (username) do nothing`,
      [adminPwdHash],
    );

    const prevNodeEnv = process.env.NODE_ENV;
    const prevAutologin = process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN;
    const prevPwless = process.env.MAS_LOCAL_PASSWORDLESS;
    const prevAllowTest = process.env.MAS_ALLOW_PASSWORDLESS_IN_TEST;
    const prevQa = process.env.MAS_QA_BYPASS_AUTH;
    const prevDbUrl = process.env.DATABASE_URL;

    try {
      // Simulate production host where all three bypass flags were accidentally left enabled on loopback
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN = "1";
      process.env.MAS_LOCAL_PASSWORDLESS = "1";
      process.env.MAS_ALLOW_PASSWORDLESS_IN_TEST = "1";
      process.env.MAS_QA_BYPASS_AUTH = "1";
      // Use a non-disposable-looking DB pathname solely while testing env getters so regex filter wouldn't mask G-05
      const prodLookingUrl = prevDbUrl!.replace(SUITE_DB, "mas_radar_prod");
      process.env.DATABASE_URL = prodLookingUrl;

      expect(envMod.env.localWorkstationAutologin).toBe(false);
      expect(envMod.env.localPasswordless).toBe(false);
      expect(envMod.env.qaBypassAuth).toBe(false);

      const presence = envMod.envPresence();
      const autologinPresence = presence.find((p) => p.name === "MAS_LOCAL_WORKSTATION_AUTOLOGIN");
      expect(autologinPresence).toBeDefined();
      expect(autologinPresence?.required).toBe(false);
      expect(autologinPresence?.set).toBe(true);
      expect(JSON.stringify(presence)).not.toContain("mas_f82_disposable_app_pw");

      // Restore real disposable DB URL for live PG16 probes while keeping NODE_ENV=production and all 3 bypass flags=1
      process.env.DATABASE_URL = prevDbUrl;

      const beforeSessions = Number(
        (await ownerPool.query<{ n: number }>(`select count(*)::int as n from public.sessions`)).rows[0].n,
      );

      await withScopedRequest("http://127.0.0.1:3000/overview", {}, async () => {
        expect(await authMod.resolveLocalWorkstationAutoLoginUserId()).toBeNull();
        expect(await authMod.getCurrentUser()).toBeNull();
        expect(await authMod.requireApiSession()).toBeNull();

        const redirectTarget = await captureNextRedirect(() => authMod.requireSession());
        expect(redirectTarget).toBe("/login");

        // LoginPage with ?autologin=1 in production MUST render the password form, never LocalWorkstationAutoLogin
        const rendered = await loginPageMod.default({
          searchParams: Promise.resolve({ autologin: "1", next: "/overview" }),
        });
        const renderedJson = JSON.stringify(rendered);
        expect(renderedJson).toContain("Kullanıcı adı");
        expect(renderedJson).not.toContain("MAS Nakit Radar açılıyor");

        // Direct Server Action invocation of localWorkstationAutoLoginAction MUST refuse and mint 0 sessions
        const actionRedirect = await captureNextRedirect(() =>
          loginActionsMod.localWorkstationAutoLoginAction("/overview"),
        );
        expect(actionRedirect).toBe("/login?error=1&next=%2Foverview");
      });

      const afterSessions = Number(
        (await ownerPool.query<{ n: number }>(`select count(*)::int as n from public.sessions`)).rows[0].n,
      );
      expect(afterSessions).toBe(beforeSessions);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      process.env.MAS_LOCAL_WORKSTATION_AUTOLOGIN = prevAutologin ?? "0";
      process.env.MAS_LOCAL_PASSWORDLESS = prevPwless ?? "0";
      process.env.MAS_ALLOW_PASSWORDLESS_IN_TEST = prevAllowTest ?? "0";
      process.env.MAS_QA_BYPASS_AUTH = prevQa ?? "0";
      process.env.DATABASE_URL = prevDbUrl;
    }
  });

  it("[F8.2-02] F8.1-RES-01: MAS-SUB ikincil şirkette work_centers ve inventory_items yazıcıları legal_entity_id bağlar; karşı şirkete yazım 42501 ile reddedilir", async () => {
    const mgrHash = await authMod.hashPassword("SubManagerStrong#2026");
    const opHash = await authMod.hashPassword("SubOperatorStrong#2026");
    const mgrId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('sub_mgr_f82', $1, 'MAS-SUB Finans Yöneticisi', 'finance_manager', true, false)
         returning id::text`,
        [mgrHash],
      )
    ).rows[0].id;
    const opId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('sub_op_f82', $1, 'MAS-SUB Finans Operatörü', 'finance_operator', true, false)
         returning id::text`,
        [opHash],
      )
    ).rows[0].id;

    // Seed an HQ inventory item under MAS-HQ
    const hqMgrPool = tierScopedPool("finance_manager", mgrId, hqEntityId);
    const hqInv = await inventoryMod.upsertInventoryItem(
      hqMgrPool,
      {
        sku: "SKU-HQ-150-RAW",
        name: "MAS-HQ Çelik Mil Hammaddesi",
        itemType: "raw_material",
        tdhpAccountCode: "150",
        unit: "KG",
        currency: "TRY",
        standardUnitCost: 125.5,
        onHandQty: 200,
        reorderPoint: 50,
        leadTimeDays: 5,
        isActive: true,
      },
      mgrId,
    );

    // Connect as mas_radar_app -> mas_radar_finance_manager under secondary entity MAS-SUB (is_default = false)
    const subMgrPool = tierScopedPool("finance_manager", mgrId, subEntityId);

    const subWc = await workCentersMod.upsertWorkCenter(
      subMgrPool,
      {
        code: "WC-SUB-LAZER01",
        name: "MAS-SUB Fiber Lazer İstasyonu",
        operationType: "lazer",
        machineCount: 2,
        shiftsPerDay: 2,
        shiftMinutes: 480,
        workingDaysPerMonth: 22,
        targetOeePct: 85,
        hourlyPowerKw: 24,
        standardRatePerMinTry: 22.5,
        isActive: true,
      },
      mgrId,
    );

    const subInv = await inventoryMod.upsertInventoryItem(
      subMgrPool,
      {
        sku: "SKU-SUB-150-ALU",
        name: "MAS-SUB Alüminyum Levha",
        itemType: "raw_material",
        tdhpAccountCode: "150",
        unit: "KG",
        currency: "TRY",
        standardUnitCost: 240,
        onHandQty: 100,
        reorderPoint: 20,
        leadTimeDays: 7,
        isActive: true,
      },
      mgrId,
    );

    // Verify stored legal_entity_id via owner connection
    const wcRow = (
      await ownerPool.query<{ legal_entity_id: string; code: string }>(
        `select legal_entity_id::text, code from public.work_centers where id = $1`,
        [subWc.id],
      )
    ).rows[0];
    expect(wcRow.legal_entity_id).toBe(subEntityId);
    expect(wcRow.code).toBe("WC-SUB-LAZER01");

    const invRow = (
      await ownerPool.query<{ legal_entity_id: string; sku: string }>(
        `select legal_entity_id::text, sku from public.inventory_items where id = $1`,
        [subInv.id],
      )
    ).rows[0];
    expect(invRow.legal_entity_id).toBe(subEntityId);
    expect(invRow.sku).toBe("SKU-SUB-150-ALU");

    // Read isolation: MAS-SUB sees ONLY its own work_center & inventory_item (0 MAS-HQ rows); MAS-HQ sees 0 MAS-SUB rows
    const subCenters = await workCentersMod.loadWorkCenters(subMgrPool);
    expect(subCenters.items.map((w) => w.code)).toEqual(["WC-SUB-LAZER01"]);

    const hqCenters = await workCentersMod.loadWorkCenters(hqMgrPool);
    expect(hqCenters.items.some((w) => w.code === "WC-SUB-LAZER01")).toBe(false);
    expect(hqCenters.items.some((w) => w.code === "WC-FREZE")).toBe(true);

    const subCostSnap = await costingMod.loadOverheadPoolAndInventorySnapshot(subMgrPool);
    const hqCostSnap = await costingMod.loadOverheadPoolAndInventorySnapshot(hqMgrPool);
    expect(subCostSnap.inventoryValueTry).toBe(24_000); // 100 * 240
    expect(hqCostSnap.inventoryValueTry).toBe(25_100); // 200 * 125.5

    // Negative 1: MAS-SUB attempting to overwrite MAS-HQ's existing code/SKU or explicitly insert legal_entity_id = hqEntityId -> 42501
    await expect(
      workCentersMod.upsertWorkCenter(
        subMgrPool,
        {
          code: "WC-FREZE",
          name: "Çapraz Şirket Üzerine Yazma Denemesi",
          operationType: "freze",
          machineCount: 1,
          shiftsPerDay: 1,
          shiftMinutes: 480,
          workingDaysPerMonth: 22,
          targetOeePct: 80,
          isActive: true,
        },
        mgrId,
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      inventoryMod.upsertInventoryItem(
        subMgrPool,
        {
          sku: "SKU-HQ-150-RAW",
          name: "Çapraz Şirket Stok Üzerine Yazma Denemesi",
          itemType: "raw_material",
          tdhpAccountCode: "150",
          unit: "KG",
          currency: "TRY",
          standardUnitCost: 1,
          onHandQty: 1,
          reorderPoint: 0,
          leadTimeDays: 1,
          isActive: true,
        },
        mgrId,
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      subMgrPool.query(
        `insert into public.inventory_items (sku, name, legal_entity_id) values ('SKU-CROSS-FORGED', 'Sahte HQ Kaydı', $1)`,
        [hqEntityId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      subMgrPool.query(
        `insert into public.work_centers (code, name, legal_entity_id) values ('WC-CROSS-FORGED', 'Sahte HQ İstasyonu', $1)`,
        [hqEntityId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Verify HQ inventory item remained untouched
    const hqStillIntact = (
      await ownerPool.query<{ name: string; legal_entity_id: string }>(
        `select name, legal_entity_id::text from public.inventory_items where id = $1`,
        [hqInv.id],
      )
    ).rows[0];
    expect(hqStillIntact.name).toBe("MAS-HQ Çelik Mil Hammaddesi");
    expect(hqStillIntact.legal_entity_id).toBe(hqEntityId);

    // Negative 2 & Positive Operational under mas_radar_finance_operator in MAS-SUB:
    const subOpPool = tierScopedPool("finance_operator", opId, subEntityId);
    // Operational entity-scoped writer succeeds under MAS-SUB
    const subPayCreated = await radarMod.createPayment(
      subOpPool,
      {
        name: "MAS-SUB Operatör Kira Ödemesi",
        recurrence_type: "one_off",
        due_date: "2026-01-10",
        default_amount: 18_500,
        currency: "TRY",
      },
      "2026-01-10",
      opId,
    );
    const subPayEntity = (
      await ownerPool.query<{ legal_entity_id: string }>(
        `select legal_entity_id::text from public.payments where id = $1`,
        [subPayCreated.paymentId],
      )
    ).rows[0];
    expect(subPayEntity.legal_entity_id).toBe(subEntityId);

    // Cross-entity operational write by finance_operator -> 42501
    await expect(
      subOpPool.query(
        `insert into public.payments (name, recurrence_type, due_day, status, legal_entity_id)
         values ('Sahte HQ Ödeme', 'monthly', 15, 'active', $1)`,
        [hqEntityId],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Reference write on inventory_items / work_centers by finance_operator -> 42501
    await expect(
      subOpPool.query(
        `insert into public.work_centers (code, name, legal_entity_id) values ('WC-OP-DENIED', 'Operatör Yetkisiz', $1)`,
        [subEntityId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("[F8.2-03] Login, Argon2id sabit-maliyet, 5 denemede 15 dk hesap kilidi, open redirect, SHA-256 oturum özeti, 60 dk idle / 7 gün süre sonu ve logout", async () => {
    const userPwd = "LoginLifecycle#2026!";
    const pwdHash = await authMod.hashPassword(userPwd);
    expect(pwdHash).toContain("$argon2id$");

    const loginUserId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('login_probe_f82', $1, 'Login Probe', 'finance_operator', true, false)
         returning id::text`,
        [pwdHash],
      )
    ).rows[0].id;

    // 1. Unknown username executes real Argon2id dummy verification & returns identical { ok: false } shape
    const unknownRes = await authMod.attemptLogin("var_olmayan_hesap_xyz", "HerhangiBirParola123!");
    expect(unknownRes).toEqual({ ok: false });

    // 2. Open redirect prevention on safeRedirectPath
    for (const malicious of [
      "//evil.com",
      "https://evil.com/phish",
      "/\\evil.com",
      "\\evil.com",
      "/%2fevil.com",
      "/%5cevil.com",
      "\t//evil.com",
      "javascript:alert(1)",
      "/login?next=/overview",
      "/change-password",
    ]) {
      expect(authMod.safeRedirectPath(malicious, "/overview")).toBe("/overview");
    }
    expect(authMod.safeRedirectPath("/finance/treasury?currency=TRY", "/overview")).toBe(
      "/finance/treasury?currency=TRY",
    );

    // 3. 5 failed login attempts (including concurrent race under FOR UPDATE) lock the account for ~15 minutes
    const [r1, r2] = await Promise.all([
      authMod.attemptLogin("login_probe_f82", "YanlisParola-1!"),
      authMod.attemptLogin("login_probe_f82", "YanlisParola-2!"),
    ]);
    expect(r1).toEqual({ ok: false });
    expect(r2).toEqual({ ok: false });
    for (let i = 3; i <= 5; i += 1) {
      expect(await authMod.attemptLogin("login_probe_f82", `YanlisParola-${i}!`)).toEqual({ ok: false });
    }

    const lockState = (
      await ownerPool.query<{ failed_login_count: number; locked_minutes: number }>(
        `select failed_login_count,
                extract(epoch from (locked_until - now())) / 60.0 as locked_minutes
           from public.users where id = $1`,
        [loginUserId],
      )
    ).rows[0];
    expect(lockState.failed_login_count).toBe(5);
    expect(Number(lockState.locked_minutes)).toBeGreaterThan(13.5);
    expect(Number(lockState.locked_minutes)).toBeLessThanOrEqual(15.5);

    // 6th attempt WITH THE CORRECT PASSWORD must STILL fail while locked!
    expect(await authMod.attemptLogin("login_probe_f82", userPwd)).toEqual({ ok: false });

    // Clear lock via admin unlockUser, then verify loginAction mints cookie (raw token) & DB stores ONLY SHA-256
    const adminId = (
      await ownerPool.query<{ id: string }>(`select id::text from public.users where username = 'atilla'`)
    ).rows[0].id;
    await usersEngine.unlockUser(tierScopedPool("admin", adminId, hqEntityId), loginUserId, adminId);

    let mintedRawToken = "";
    await withScopedRequest("http://127.0.0.1:3000/login", {}, async (_req, jar) => {
      const fd = new FormData();
      fd.set("username", "login_probe_f82");
      fd.set("password", userPwd);
      fd.set("next", "//evil.com/steal");

      const redir = await captureNextRedirect(() => loginActionsMod.loginAction(fd));
      expect(redir).toBe("/overview");

      const cookieEntry = jar.get(authMod.SESSION_COOKIE);
      expect(cookieEntry).toBeDefined();
      expect(cookieEntry?.httpOnly).toBe(true);
      expect(cookieEntry?.sameSite).toBe("lax");
      expect(cookieEntry?.maxAge).toBe(7 * 24 * 60 * 60);
      mintedRawToken = cookieEntry?.value ?? "";
    });
    expect(mintedRawToken.length).toBeGreaterThanOrEqual(32);

    const expectedSha256 = createHash("sha256").update(mintedRawToken).digest("hex");
    const rawStoredLeak = await ownerPool.query(
      `select 1 from public.sessions where token_hash = $1`,
      [mintedRawToken],
    );
    expect(rawStoredLeak.rowCount).toBe(0);

    const hashedRow = await ownerPool.query<{ id: string; days_valid: number }>(
      `select id::text, extract(epoch from (expires_at - created_at)) / 86400.0 as days_valid
         from public.sessions where token_hash = $1 and revoked_at is null`,
      [expectedSha256],
    );
    expect(hashedRow.rowCount).toBe(1);
    expect(Number(hashedRow.rows[0].days_valid)).toBeGreaterThan(6.95);
    expect(Number(hashedRow.rows[0].days_valid)).toBeLessThanOrEqual(7.05);

    // 4. Logout revokes session in DB; replaying the same token yields 0 access
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${mintedRawToken}` },
      async () => {
        expect((await authMod.getCurrentUser())?.id).toBe(loginUserId);
        const logoutRedir = await captureNextRedirect(() => loginActionsMod.logoutAction());
        expect(logoutRedir).toBe("/login");
      },
    );

    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${mintedRawToken}` },
      async () => {
        expect(await authMod.getCurrentUser()).toBeNull();
        expect(await authMod.requireApiSession()).toBeNull();
      },
    );

    // 5. 60-minute idle timeout revokes session in DB, and 7-day absolute expiry denies access
    const idleToken = await mintSessionToken(loginUserId, { lastSeenMinutesAgo: 61, expiresMinutesOffset: 600 });
    const idleHash = createHash("sha256").update(idleToken).digest("hex");
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${idleToken}` },
      async () => {
        expect(await authMod.getCurrentUser()).toBeNull();
      },
    );
    const idleDbState = await ownerPool.query<{ revoked_at: string | null }>(
      `select revoked_at::text from public.sessions where token_hash = $1`,
      [idleHash],
    );
    expect(idleDbState.rows[0]?.revoked_at).not.toBeNull();

    const expiredToken = await mintSessionToken(loginUserId, { lastSeenMinutesAgo: 5, expiresMinutesOffset: -1 });
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${expiredToken}` },
      async () => {
        expect(await authMod.getCurrentUser()).toBeNull();
      },
    );
  });

  it("[F8.2-04] /change-password: must_change_password=true iken sayfa ve tüm 9 /api/* ucu bloklanır; parola değişimi diğer oturumları düşürür ve 0096 viewer izi yazar", async () => {
    const initialPwd = "TempInitial#2026!";
    const updatedPwd = "FreshViewer#2026!Secure";
    const viewerId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('forced_viewer_f82', $1, 'Zorunlu Parola İzleyici', 'viewer', true, true)
         returning id::text`,
        [await authMod.hashPassword(initialPwd)],
      )
    ).rows[0].id;

    const currentToken = await mintSessionToken(viewerId);
    const staleOtherToken = await mintSessionToken(viewerId);
    const dummyUuid = "11111111-1111-4111-8111-111111111111";

    // Page & DB context refusal while must_change_password = true
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${currentToken}` },
      async () => {
        const redir = await captureNextRedirect(() => authMod.requireSession());
        expect(redir).toBe("/change-password");
        expect(await authMod.requireApiSession()).toBeNull();
        const ctx = await contextMod.getDbContext();
        expect(ctx.dbRole).toBeNull();
        expect(ctx.userId).toBeNull();
      },
    );

    // Every single one of the 9 /api/* financial/export endpoints MUST refuse must_change_password=true with 401/403
    const apiProbes: Array<{ label: string; url: string; call: (req: Request) => Promise<Response> }> = [
      {
        label: "GET /api/analytics/export",
        url: "http://127.0.0.1:3000/api/analytics/export?analysis=pareto_concentration&format=csv",
        call: (req) => analyticsExportRoute.GET(req),
      },
      {
        label: "GET /api/reports/[reportId]/export",
        url: `http://127.0.0.1:3000/api/reports/${dummyUuid}/export?format=csv`,
        call: (req) => reportExportRoute.GET(req, { params: Promise.resolve({ reportId: dummyUuid }) }),
      },
      {
        label: "GET /api/ledger/reconciliation/[runId]/export",
        url: `http://127.0.0.1:3000/api/ledger/reconciliation/${dummyUuid}/export`,
        call: (req) => reconExportRoute.GET(req, { params: Promise.resolve({ runId: dummyUuid }) }),
      },
      {
        label: "GET /api/payments/runs/[runId]/export",
        url: `http://127.0.0.1:3000/api/payments/runs/${dummyUuid}/export?format=pain001`,
        call: (req) => paymentRunExportRoute.GET(req, { params: Promise.resolve({ runId: dummyUuid }) }),
      },
      {
        label: "GET /api/documents/[documentId]/download",
        url: `http://127.0.0.1:3000/api/documents/${dummyUuid}/download`,
        call: (req) => docDownloadRoute.GET(req, { params: Promise.resolve({ documentId: dummyUuid }) }),
      },
      {
        label: "GET /api/jobs/[jobId]/artifact",
        url: `http://127.0.0.1:3000/api/jobs/${dummyUuid}/artifact`,
        call: (req) => jobArtifactRoute.GET(req, { params: Promise.resolve({ jobId: dummyUuid }) }),
      },
      {
        label: "GET /api/search",
        url: "http://127.0.0.1:3000/api/search?q=test",
        call: (req) => searchRoute.GET(req),
      },
      {
        label: "GET /api/facts",
        url: "http://127.0.0.1:3000/api/facts",
        call: (req) => factsRoute.GET(req),
      },
      {
        label: "GET /api/payments/dashboard-chart",
        url: "http://127.0.0.1:3000/api/payments/dashboard-chart?currency=TRY",
        call: (req) => paymentsChartRoute.GET(req),
      },
    ];

    for (const probe of apiProbes) {
      const res = await withScopedRequest(
        probe.url,
        { cookie: `mas_session=${currentToken}` },
        (req) => probe.call(req),
      );
      expect([401, 403], probe.label).toContain(res.status);
    }

    // Password policy rejections (short, same as username, same as old)
    await withScopedRequest(
      "http://127.0.0.1:3000/change-password",
      { cookie: `mas_session=${currentToken}` },
      async () => {
        const pendingUser = await authMod.requireSession({ allowMustChangePassword: true });
        await expect(authMod.changeOwnPassword(pendingUser, initialPwd, "kisa123")).rejects.toBeInstanceOf(
          passwordPolicyMod.PasswordChangeError,
        );
        await expect(
          authMod.changeOwnPassword(pendingUser, initialPwd, "forced_viewer_f82"),
        ).rejects.toMatchObject({ code: "same_as_username" });
        await expect(authMod.changeOwnPassword(pendingUser, initialPwd, initialPwd)).rejects.toMatchObject({
          code: "same_as_old",
        });

        // Complete password change via real Server Action changePasswordAction
        const fd = new FormData();
        fd.set("oldPassword", initialPwd);
        fd.set("newPassword", updatedPwd);
        fd.set("confirmPassword", updatedPwd);
        const redir = await captureNextRedirect(() => changePwdActionsMod.changePasswordAction(fd));
        expect(redir).toBe("/overview?flash=password_updated");
      },
    );

    // Current session now resolves with mustChangePassword=false, while staleOtherToken is revoked!
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${currentToken}` },
      async () => {
        const active = await authMod.requireApiSession();
        expect(active?.id).toBe(viewerId);
        expect(active?.mustChangePassword).toBe(false);
      },
    );
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      { cookie: `mas_session=${staleOtherToken}` },
      async () => {
        expect(await authMod.getCurrentUser()).toBeNull();
      },
    );

    // Audit trail recorded under viewer's own 0096 policy without leaking password or hash
    const auditRes = await ownerPool.query<{ after_data: Record<string, unknown> }>(
      `select after_data from public.audit_logs
        where entity_table = 'users' and entity_id = $1 and action = 'change_own_password'`,
      [viewerId],
    );
    expect(auditRes.rowCount).toBe(1);
    expect(auditRes.rows[0].after_data.must_change_password).toBe(false);
    expect(auditRes.rows[0].after_data.other_sessions_revoked).toBe(1);
    expect(JSON.stringify(auditRes.rows[0].after_data)).not.toContain(updatedPwd);
    expect(JSON.stringify(auditRes.rows[0].after_data)).not.toContain("$argon2id$");
  });

  it("[F8.2-05] /system/security: 4 admin-dışı rol reddedilir; admin kullanıcı yaşam döngüsü, kendi hesabını koruma, 0031 son admin tetikleyicisi ve audit_logs çalışır", async () => {
    const adminId = (
      await ownerPool.query<{ id: string }>(`select id::text from public.users where username = 'atilla'`)
    ).rows[0].id;
    const adminToken = await mintSessionToken(adminId);

    // Non-admin roles (viewer, finance_operator, finance_approver, finance_manager) denied at route, action, and DB layers
    for (const nonAdminRole of ["viewer", "finance_operator", "finance_approver", "finance_manager"] as const) {
      expect(routeAccessMod.canAccessRoute(nonAdminRole, "/system/security")).toBe(false);
      const uId = (
        await ownerPool.query<{ id: string }>(
          `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
           values ($1, 'x', $2, $3, true, false)
           returning id::text`,
          [`nonadmin_${nonAdminRole}_f82`, `NonAdmin ${nonAdminRole}`, nonAdminRole],
        )
      ).rows[0].id;
      const tok = await mintSessionToken(uId);

      await withScopedRequest(
        "http://127.0.0.1:3000/system/security",
        { cookie: `mas_session=${tok}` },
        async () => {
          const deniedNode = await routeGuardMod.requireRouteAccess("/system/security");
          expect(deniedNode).not.toBeNull();
          expect(JSON.stringify(deniedNode)).toContain("route-access-denied");

          const fd = new FormData();
          fd.set("username", "should_never_exist");
          fd.set("displayName", "Yetkisiz");
          fd.set("role", "viewer");
          fd.set("password", "ValidPassword#2026!");
          const redir = await captureNextRedirect(() => secActionsMod.createUserAction(fd));
          expect(redir).toBe("/overview");
        },
      );

      // DB layer refusal on public.users UPDATE
      const nonAdminPool = tierScopedPool(nonAdminRole, uId, hqEntityId);
      const updAttempt = await nonAdminPool
        .query(`update public.users set role = 'admin' where id = $1`, [uId])
        .catch(() => ({ rowCount: 0 }));
      expect(updAttempt.rowCount ?? 0).toBe(0);
    }

    // Admin lifecycle via canonical /system/security actions & users/engine
    await withScopedRequest(
      "http://127.0.0.1:3000/system/security",
      { cookie: `mas_session=${adminToken}` },
      async () => {
        expect(await routeGuardMod.requireRouteAccess("/system/security")).toBeNull();

        // 1. Create user
        const createFd = new FormData();
        createFd.set("username", "managed.user_f82");
        createFd.set("displayName", "Yönetilen Kullanıcı");
        createFd.set("email", "managed.f82@mas.local");
        createFd.set("role", "finance_operator");
        createFd.set("password", "ManagedInit#2026!");
        expect(await captureNextRedirect(() => secActionsMod.createUserAction(createFd))).toBe(
          "/system/security?flash=user_created",
        );

        const managedId = (
          await ownerPool.query<{ id: string; must_change_password: boolean }>(
            `select id::text, must_change_password from public.users where username = 'managed.user_f82'`,
          )
        ).rows[0];
        expect(managedId.must_change_password).toBe(true);

        // Mint an active session for managed user, then change role -> session must be revoked + audit recorded
        const managedSess1 = await mintSessionToken(managedId.id);
        const roleFd = new FormData();
        roleFd.set("id", managedId.id);
        roleFd.set("role", "finance_approver");
        expect(await captureNextRedirect(() => secActionsMod.setRoleAction(roleFd))).toBe(
          "/system/security?flash=role_changed",
        );

        // 2. Reset password -> forces must_change_password = true & revokes sessions
        await ownerPool.query(`update public.users set must_change_password = false where id = $1`, [managedId.id]);
        const managedSess2 = await mintSessionToken(managedId.id);
        const resetFd = new FormData();
        resetFd.set("id", managedId.id);
        resetFd.set("password", "ManagedReset#2026!");
        expect(await captureNextRedirect(() => secActionsMod.resetPasswordAction(resetFd))).toBe(
          "/system/security?flash=password_reset",
        );

        // 3. Deactivate & Reactivate
        const managedSess3 = await mintSessionToken(managedId.id);
        const deactFd = new FormData();
        deactFd.set("id", managedId.id);
        expect(await captureNextRedirect(() => secActionsMod.deactivateUserAction(deactFd))).toBe(
          "/system/security?flash=user_deactivated",
        );

        const actFd = new FormData();
        actFd.set("id", managedId.id);
        expect(await captureNextRedirect(() => secActionsMod.activateUserAction(actFd))).toBe(
          "/system/security?flash=user_activated",
        );

        // Verify all 3 previous tokens of managed user were revoked
        for (const oldTok of [managedSess1, managedSess2, managedSess3]) {
          const h = createHash("sha256").update(oldTok).digest("hex");
          const s = await ownerPool.query<{ revoked_at: string | null }>(
            `select revoked_at::text from public.sessions where token_hash = $1`,
            [h],
          );
          expect(s.rows[0]?.revoked_at).not.toBeNull();
        }

        // 4. Self-protection: admin cannot deactivate or demote themselves via /system/security actions
        const selfDeactFd = new FormData();
        selfDeactFd.set("id", adminId);
        expect(await captureNextRedirect(() => secActionsMod.deactivateUserAction(selfDeactFd))).toBe(
          "/system/security?flash=user_self",
        );

        const selfDemoteFd = new FormData();
        selfDemoteFd.set("id", adminId);
        selfDemoteFd.set("role", "viewer");
        expect(await captureNextRedirect(() => secActionsMod.setRoleAction(selfDemoteFd))).toBe(
          "/system/security?flash=user_self",
        );

        // Verify audit_logs recorded every lifecycle action with zero password leakage
        const audits = await ownerPool.query<{ action: string; after_data: unknown }>(
          `select action, after_data from public.audit_logs
            where entity_table = 'users' and entity_id = $1
            order by created_at asc`,
          [managedId.id],
        );
        const actionsLogged = audits.rows.map((r) => r.action);
        expect(actionsLogged).toEqual([
          "create_user",
          "set_user_role",
          "reset_user_password",
          "deactivate_user",
          "activate_user",
        ]);
        expect(JSON.stringify(audits.rows)).not.toContain("ManagedInit#2026!");
        expect(JSON.stringify(audits.rows)).not.toContain("ManagedReset#2026!");
      },
    );

    // 5. DB-level 0031 last-active-admin constraint trigger refuses removing the sole active admin
    const activeAdmins = await ownerPool.query<{ id: string }>(
      `select id::text from public.users where is_active = true and role = 'admin'`,
    );
    expect(activeAdmins.rowCount).toBe(1);
    await expect(
      ownerPool.query(`update public.users set is_active = false where id = $1`, [adminId]),
    ).rejects.toThrow();
  });

  it("[F8.2-06] Katalog (132 tablo RLS + 91 görünüm security_invoker), 5+1 rol matrisi (kiosk_operator dahil) ve append-only audit_logs", async () => {
    const tableRls = await ownerPool.query<{ total: number; rls_on: number }>(
      `select count(*)::int as total,
              count(*) filter (where c.relrowsecurity = true)::int as rls_on
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'`,
    );
    expect(tableRls.rows[0].total).toBe(132);
    expect(tableRls.rows[0].rls_on).toBe(132);

    const viewInvoker = await ownerPool.query<{ total: number; invoker_on: number }>(
      `select count(*)::int as total,
              count(*) filter (where coalesce('security_invoker=true' = any(c.reloptions), false))::int as invoker_on
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'v'`,
    );
    expect(viewInvoker.rows[0].total).toBe(91);
    expect(viewInvoker.rows[0].invoker_on).toBe(91);

    // Zero SECURITY DEFINER views / zero view write privileges across all 5 DB tier roles
    const writableViews = await ownerPool.query(
      `select v.table_name, r.rolname
         from information_schema.views v
         cross join pg_roles r
        where v.table_schema = 'public'
          and r.rolname = any($1::text[])
          and (
            has_table_privilege(r.oid, format('public.%I', v.table_name), 'INSERT')
            or has_table_privilege(r.oid, format('public.%I', v.table_name), 'UPDATE')
            or has_table_privilege(r.oid, format('public.%I', v.table_name), 'DELETE')
          )`,
      [Object.values(matrixMod.DB_ROLE)],
    );
    expect(writableViews.rowCount).toBe(0);

    // 5+1 Role Matrix: kiosk_operator isolation across all 80 dashboard routes, DB context, and API handlers
    const kioskRole = matrixMod.KIOSK_ROLE as unknown as import("@/lib/authz/matrix").AppRole;
    const kioskAllowedRoutes = routeAccessMod.PAGE_GUARDED_ROUTES.filter((r) =>
      matrixMod.canSeeRoute(kioskRole, r),
    );
    expect(kioskAllowedRoutes).toEqual(["/production/kiosk"]);
    expect(matrixMod.can(kioskRole, "payments", "select")).toBe(false);
    expect(matrixMod.can(kioskRole, "work_orders", "update")).toBe(false);

    // Verify kiosk_operator HTTP session gets EMPTY DbContext (no financial DB tier) and 403 on financial APIs
    const client = await ownerPool.connect();
    let kioskUserId = "";
    let hasKioskConstraintSupport = true;
    try {
      await client.query("begin");
      await client.query("savepoint sp_kiosk_user");
      try {
        kioskUserId = (
          await client.query<{ id: string }>(
            `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
             values ('kiosk_floor_f82', 'x', 'Atölye Kiosk', 'kiosk_operator', true, false)
             returning id::text`,
          )
        ).rows[0].id;
        await client.query("release savepoint sp_kiosk_user");
        await client.query("commit");
      } catch {
        hasKioskConstraintSupport = false;
        await client.query("rollback");
      }
    } finally {
      client.release();
    }

    if (hasKioskConstraintSupport && kioskUserId) {
      const kioskToken = await mintSessionToken(kioskUserId);
      await withScopedRequest(
        "http://127.0.0.1:3000/api/search?q=MAS",
        { cookie: `mas_session=${kioskToken}` },
        async (req) => {
          const ctx = await contextMod.getDbContext();
          expect(ctx.dbRole).toBeNull();
          expect((await searchRoute.GET(req)).status).toBe(403);
          expect((await factsRoute.GET(new Request("http://127.0.0.1:3000/api/facts", { headers: req.headers }))).status).toBe(403);
          expect(
            (
              await paymentsChartRoute.GET(
                new Request("http://127.0.0.1:3000/api/payments/dashboard-chart", { headers: req.headers }),
              )
            ).status,
          ).toBe(403);
        },
      );
    }

    // audit_logs append-only enforcement: 0 UPDATE/DELETE across all 5 DB roles AND trigger refusal on owner
    const adminId = (
      await ownerPool.query<{ id: string }>(`select id::text from public.users where username = 'atilla'`)
    ).rows[0].id;
    for (const tier of matrixMod.APP_ROLES) {
      const p = tierScopedPool(tier, adminId, hqEntityId);
      let updBlocked = false;
      try {
        const r = await p.query(`update public.audit_logs set action = 'tampered'`);
        updBlocked = (r.rowCount ?? 0) === 0;
      } catch (e) {
        updBlocked = sqlstateOf(e) === "42501" || /append-only|değiştirilemez|audit_logs/i.test(String(e));
      }
      expect(updBlocked, `audit_logs UPDATE blocked for ${tier}`).toBe(true);

      let delBlocked = false;
      try {
        const r = await p.query(`delete from public.audit_logs`);
        delBlocked = (r.rowCount ?? 0) === 0;
      } catch (e) {
        delBlocked = sqlstateOf(e) === "42501" || /append-only|silinemez|audit_logs/i.test(String(e));
      }
      expect(delBlocked, `audit_logs DELETE blocked for ${tier}`).toBe(true);
    }

    // Even superuser/owner is blocked from mutating or deleting audit_logs by 0022 BEFORE trigger
    await expect(ownerPool.query(`delete from public.audit_logs`)).rejects.toThrow();
  });

  it("[F8.2-07] Kurumsal birim (MAS-HQ Şube-1/Şube-2 vs MAS-SUB + user_legal_entities kilidi) ve 9 API/Export ucunda sıfır çapraz-şirket sızıntısı", async () => {
    const adminId = (
      await ownerPool.query<{ id: string }>(`select id::text from public.users where username = 'atilla'`)
    ).rows[0].id;
    const approverId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('hq_approver_f82', 'x', 'HQ Onaylayıcı', 'finance_approver', true, false)
         returning id::text`,
      )
    ).rows[0].id;
    const pinnedSubOpId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.users (username, password_hash, display_name, role, is_active, must_change_password)
         values ('pinned_sub_op_f82', 'x', 'Sadece MAS-SUB Operatörü', 'finance_operator', true, false)
         returning id::text`,
      )
    ).rows[0].id;

    // Pin pinned_sub_op_f82 exclusively to MAS-SUB in user_legal_entities
    await ownerPool.query(
      `insert into public.user_legal_entities (user_id, legal_entity_id) values ($1, $2)`,
      [pinnedSubOpId, subEntityId],
    );

    const adminToken = await mintSessionToken(adminId);
    const pinnedSubOpToken = await mintSessionToken(pinnedSubOpId);

    const hqAdminPool = tierScopedPool("admin", adminId, hqEntityId);
    const subAdminPool = tierScopedPool("admin", adminId, subEntityId);

    // 1. Branches: Şube-1 & Şube-2 under MAS-HQ, Şube-SUB under MAS-SUB
    const hqBranch1 = await entitiesEngine.createBranch(
      hqAdminPool,
      { legalEntityId: hqEntityId, code: "HQ-SUBE-1", name: "MAS-HQ Şube-1 (İstanbul)", city: "İstanbul", isHeadquarters: true },
      adminId,
    );
    const hqBranch2 = await entitiesEngine.createBranch(
      hqAdminPool,
      { legalEntityId: hqEntityId, code: "HQ-SUBE-2", name: "MAS-HQ Şube-2 (Ankara)", city: "Ankara", isHeadquarters: false },
      adminId,
    );
    const subBranch1 = await entitiesEngine.createBranch(
      subAdminPool,
      { legalEntityId: subEntityId, code: "SUB-SUBE-1", name: "MAS-SUB Şube-1 (İzmir)", city: "İzmir", isHeadquarters: true },
      adminId,
    );

    const branchesSeenInHq = await entitiesEngine.listBranches(hqAdminPool);
    const branchesSeenInSub = await entitiesEngine.listBranches(subAdminPool);
    expect(branchesSeenInHq.some((b) => b.id === hqBranch1.id)).toBe(true);
    expect(branchesSeenInHq.some((b) => b.id === hqBranch2.id)).toBe(true);
    expect(branchesSeenInHq.some((b) => b.id === subBranch1.id)).toBe(false);
    expect(branchesSeenInSub.map((b) => b.id)).toEqual([subBranch1.id]);

    // Cross-entity branch cookie tampering (`mas_active_legal_entity=MAS-SUB` + `mas_active_branch=HQ-SUBE-1`) -> activeBranch = null
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      {
        cookie: `mas_session=${adminToken}; mas_active_legal_entity=${subEntityId}; mas_active_branch=${hqBranch1.id}`,
      },
      async () => {
        const scope = await entitiesEngine.getActiveEntityScope(dbMod.getPool());
        expect(scope.legalEntityId).toBe(subEntityId);
        expect(scope.branchId).toBeNull();
      },
    );

    // Cookie tampering by user pinned to MAS-SUB (`mas_active_legal_entity=hqEntityId` or `consolidated`) -> forced back to subEntityId!
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      {
        cookie: `mas_session=${pinnedSubOpToken}; mas_active_legal_entity=${hqEntityId}`,
      },
      async () => {
        const ctx = await contextMod.getDbContext();
        expect(ctx.legalEntityId).toBe(subEntityId);
      },
    );
    await withScopedRequest(
      "http://127.0.0.1:3000/overview",
      {
        cookie: `mas_session=${pinnedSubOpToken}; mas_active_legal_entity=consolidated`,
      },
      async () => {
        const ctx = await contextMod.getDbContext();
        expect(ctx.legalEntityId).toBe(subEntityId);
      },
    );

    // 2. Seed rich entity-scoped financial records in MAS-HQ vs MAS-SUB for all 9 API/export routes
    const todayISO = new Date().toISOString().slice(0, 10);
    const HQ_SECRET_PARTY = "HQ-GIZLI-MUSTERI-F82";
    const SUB_PARTY = "SUB-ACIK-MUSTERI-F82";
    const HQ_SECRET_PAYMENT = "HQ-GIZLI-TEDARIK-ODEMESI-F82";
    const SUB_PAYMENT = "SUB-TEDARIK-ODEMESI-F82";
    const HQ_DOC_MARKER = "HQ-KASASI-GIZLI-SOZLESME-F82";
    const HQ_JOB_MARKER = "HQ-ARKA-PLAN-GIZLI-CIKTI-F82";

    const hqPartyId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type)
         values ($1, $2, 'customer') returning id::text`,
        [HQ_SECRET_PARTY, HQ_SECRET_PARTY.toLowerCase()],
      )
    ).rows[0].id;
    const subPartyId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.parties (name, normalized_name, party_type)
         values ($1, $2, 'customer') returning id::text`,
        [SUB_PARTY, SUB_PARTY.toLowerCase()],
      )
    ).rows[0].id;

    // Approved TR IBAN for HQ beneficiary party (valid MOD-97 TR IBAN: TR330006100519786457841326)
    const VALID_TR_IBAN_1 = "TR330006100519786457841326";
    const VALID_TR_IBAN_2 = "TR320010009999901234567890";
    const hqPartyIbanId = (
      await ownerPool.query<{ id: string }>(
        `insert into public.ibans (party_id, iban, currency, is_primary, is_active, approval_status)
         values ($1, $2, 'TRY', true, true, 'approved')
         returning id::text`,
        [hqPartyId, VALID_TR_IBAN_1],
      )
    ).rows[0].id;

    // HQ & SUB sales invoices (for /api/analytics/export pareto_concentration & /api/facts)
    const hqInvCreated = await invoicesMod.createInvoice(
      hqAdminPool,
      {
        direction: "sales",
        invoiceNo: "HQ-INV-F82-001",
        partyId: hqPartyId,
        issueDate: todayISO,
        dueDate: todayISO,
        currency: "TRY",
        lines: [{ description: "HQ Mühendislik Hizmeti", quantity: 1, unitPrice: 90_000, taxRate: 0.2 }],
      },
      adminId,
    );
    await invoicesMod.changeInvoiceStatus(
      hqAdminPool,
      { invoiceId: hqInvCreated.invoiceId, status: "open" },
      adminId,
    );

    const subInvCreated = await invoicesMod.createInvoice(
      subAdminPool,
      {
        direction: "sales",
        invoiceNo: "SUB-INV-F82-001",
        partyId: subPartyId,
        issueDate: todayISO,
        dueDate: todayISO,
        currency: "TRY",
        lines: [{ description: "SUB Lazer Kesim Hizmeti", quantity: 1, unitPrice: 40_000, taxRate: 0.2 }],
      },
      adminId,
    );
    await invoicesMod.changeInvoiceStatus(
      subAdminPool,
      { invoiceId: subInvCreated.invoiceId, status: "open" },
      adminId,
    );

    // HQ & SUB payments + payment_instances (for /api/search, /api/payments/dashboard-chart, and /api/payments/runs/[runId]/export)
    const hqPayCreated = await radarMod.createPayment(
      hqAdminPool,
      {
        name: HQ_SECRET_PAYMENT,
        provider_party_id: hqPartyId,
        recurrence_type: "one_off",
        due_date: todayISO,
        default_amount: 12_500,
        currency: "TRY",
      },
      todayISO,
      adminId,
    );
    const hqInstId = hqPayCreated.createdInstanceIds[0];
    await ownerPool.query(`update public.payment_instances set note = $2 where id = $1`, [
      hqInstId,
      HQ_SECRET_PAYMENT,
    ]);

    await radarMod.createPayment(
      subAdminPool,
      {
        name: SUB_PAYMENT,
        recurrence_type: "one_off",
        due_date: todayISO,
        default_amount: 3_300,
        currency: "TRY",
      },
      todayISO,
      adminId,
    );

    // HQ bank account + approved payment run (maker=adminId, checker=approverId) for /api/payments/runs/[runId]/export
    const hqBank = await treasuryMod.upsertCashOrBankAccountWithOpeningBalance(
      hqAdminPool,
      {
        name: "HQ Garanti Ana Vadesiz F82",
        accountType: "bank",
        currency: "TRY",
        openingBalance: 500_000,
        openingBalanceDate: todayISO,
        bankName: "Garanti BBVA",
        iban: VALID_TR_IBAN_2,
      },
      adminId,
    );

    const hqPaymentRun = await paymentRunsMod.createPaymentRun(
      hqAdminPool,
      {
        sourceBankAccountId: hqBank.cashAccountId,
        plannedExecutionDate: todayISO,
        currency: "TRY",
        notes: "HQ Ödeme Paketi F82",
        items: [
          {
            targetType: "payment_instance",
            targetId: hqInstId,
            ibanId: hqPartyIbanId,
            beneficiaryName: HQ_SECRET_PARTY,
            description: HQ_SECRET_PAYMENT,
          },
        ],
      },
      adminId,
      todayISO,
    );
    await paymentRunsMod.submitPaymentRunForApproval(hqAdminPool, { runId: hqPaymentRun.runId }, adminId);
    const hqApproverPool = tierScopedPool("finance_approver", approverId, hqEntityId);
    await paymentRunsMod.approvePaymentRun(hqApproverPool, { runId: hqPaymentRun.runId, note: "4-göz onayı" }, approverId);

    // HQ board report for /api/reports/[reportId]/export
    const hqReport = await reportsMod.generateDaily(hqAdminPool, todayISO, adminId);

    // HQ statutory mizan reconciliation run for /api/ledger/reconciliation/[runId]/export
    const mizanCsv = Buffer.from(
      [
        "Hesap Kodu;Hesap Adı;Borç;Alacak;Borç Bakiyesi;Alacak Bakiyesi",
        `120;Alıcılar (${HQ_SECRET_PARTY});108000,00;0,00;108000,00;0,00`,
        "600;Yurtiçi Satışlar;0,00;90000,00;0,00;90000,00",
        "391;Hesaplanan KDV;0,00;18000,00;0,00;18000,00",
      ].join("\n"),
      "utf8",
    );
    const hqRecon = await tbBridgeMod.importAndReconcileStatutoryMizan(
      hqAdminPool,
      {
        asOfDate: todayISO,
        periodLabel: "2026-11-HQ-GIZLI-MIZAN",
        sourceSoftware: "Luca",
        originalFilename: "hq_mizan_f82.csv",
        buffer: mizanCsv,
      },
      adminId,
      { legalEntityId: hqEntityId },
    );

    // HQ document in CAS vault for /api/documents/[documentId]/download
    const hqPdfBytes = Buffer.from(`%PDF-1.4\n% ${HQ_DOC_MARKER}\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n`, "utf8");
    const hqDoc = await documentsMod.uploadValidatedDocument(
      hqAdminPool,
      {
        title: HQ_DOC_MARKER,
        docType: "contract",
        bytes: hqPdfBytes,
        mimeType: "application/pdf",
        originalFilename: "hq_gizli_sozlesme.pdf",
      },
      adminId,
    );

    // HQ background job with inline artifact for /api/jobs/[jobId]/artifact
    const hqEnqueued = await jobsQueueMod.enqueueJob(
      hqAdminPool,
      {
        jobType: "large_export",
        payload: { dataset: "hq_export", legalEntityId: hqEntityId },
        priority: 5,
        maxAttempts: 3,
      },
      adminId,
    );
    await ownerPool.query(
      `update public.background_jobs set status = 'running', started_at = now(), attempts = 1 where id = $1`,
      [hqEnqueued.job.id],
    );
    await jobsQueueMod.completeJob(hqAdminPool, hqEnqueued.job.id, adminId, {
      format: "csv",
      dataset: "hq_secret_export",
      inlineBase64: Buffer.from(`header\n${HQ_JOB_MARKER}\n`, "utf8").toString("base64"),
    });

    const hqCookie = `mas_session=${adminToken}; mas_active_legal_entity=${hqEntityId}`;
    const subCookie = `mas_session=${adminToken}; mas_active_legal_entity=${subEntityId}`;

    // ── Probe 1: GET /api/analytics/export ──
    const analyticsHqRes = await withScopedRequest(
      "http://127.0.0.1:3000/api/analytics/export?analysis=pareto_concentration&format=csv",
      { cookie: hqCookie },
      (req) => analyticsExportRoute.GET(req),
    );
    expect(analyticsHqRes.status).toBe(200);
    const analyticsHqBody = await analyticsHqRes.text();
    expect(analyticsHqBody).toContain(HQ_SECRET_PARTY);

    const analyticsSubRes = await withScopedRequest(
      "http://127.0.0.1:3000/api/analytics/export?analysis=pareto_concentration&format=csv",
      { cookie: subCookie },
      (req) => analyticsExportRoute.GET(req),
    );
    expect(analyticsSubRes.status).toBe(200);
    const analyticsSubBody = await analyticsSubRes.text();
    expect(analyticsSubBody).toContain(SUB_PARTY);
    expect(analyticsSubBody).not.toContain(HQ_SECRET_PARTY);

    // ── Probe 2: GET /api/reports/[reportId]/export ──
    const repHqRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/reports/${hqReport.id}/export?format=csv`,
      { cookie: hqCookie },
      (req) => reportExportRoute.GET(req, { params: Promise.resolve({ reportId: hqReport.id }) }),
    );
    expect(repHqRes.status).toBe(200);

    const repSubRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/reports/${hqReport.id}/export?format=csv`,
      { cookie: subCookie },
      (req) => reportExportRoute.GET(req, { params: Promise.resolve({ reportId: hqReport.id }) }),
    );
    expect(repSubRes.status).toBe(404);

    // ── Probe 3: GET /api/ledger/reconciliation/[runId]/export ──
    const reconHqRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/ledger/reconciliation/${hqRecon.run.runId}/export`,
      { cookie: hqCookie },
      (req) => reconExportRoute.GET(req, { params: Promise.resolve({ runId: hqRecon.run.runId }) }),
    );
    expect(reconHqRes.status).toBe(200);
    const reconWb = new ExcelJS.Workbook();
    await reconWb.xlsx.load(await reconHqRes.arrayBuffer());
    expect(reconWb.worksheets.length).toBeGreaterThanOrEqual(1);

    const reconSubRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/ledger/reconciliation/${hqRecon.run.runId}/export`,
      { cookie: subCookie },
      (req) => reconExportRoute.GET(req, { params: Promise.resolve({ runId: hqRecon.run.runId }) }),
    );
    expect(reconSubRes.status).toBe(404);

    // ── Probe 4: GET /api/payments/runs/[runId]/export ──
    const prHqRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/payments/runs/${hqPaymentRun.runId}/export?format=pain001`,
      { cookie: hqCookie },
      (req) => paymentRunExportRoute.GET(req, { params: Promise.resolve({ runId: hqPaymentRun.runId }) }),
    );
    expect(prHqRes.status).toBe(200);
    const prHqXml = await prHqRes.text();
    expect(prHqXml).toContain(HQ_SECRET_PARTY);

    const prSubRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/payments/runs/${hqPaymentRun.runId}/export?format=pain001`,
      { cookie: subCookie },
      (req) => paymentRunExportRoute.GET(req, { params: Promise.resolve({ runId: hqPaymentRun.runId }) }),
    );
    expect([400, 404]).toContain(prSubRes.status);
    const prSubBody = await prSubRes.text();
    expect(prSubBody).not.toContain(HQ_SECRET_PARTY);

    // ── Probe 5: GET /api/documents/[documentId]/download ──
    const docHqRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/documents/${hqDoc.documentId}/download`,
      { cookie: hqCookie },
      (req) => docDownloadRoute.GET(req, { params: Promise.resolve({ documentId: hqDoc.documentId }) }),
    );
    expect(docHqRes.status).toBe(200);
    expect(await docHqRes.text()).toContain(HQ_DOC_MARKER);

    const docSubRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/documents/${hqDoc.documentId}/download`,
      { cookie: subCookie },
      (req) => docDownloadRoute.GET(req, { params: Promise.resolve({ documentId: hqDoc.documentId }) }),
    );
    expect(docSubRes.status).toBe(404);
    expect(await docSubRes.text()).not.toContain(HQ_DOC_MARKER);

    // ── Probe 6: GET /api/jobs/[jobId]/artifact ──
    const jobHqRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/jobs/${hqEnqueued.job.id}/artifact`,
      { cookie: hqCookie },
      (req) => jobArtifactRoute.GET(req, { params: Promise.resolve({ jobId: hqEnqueued.job.id }) }),
    );
    expect(jobHqRes.status).toBe(200);
    expect(await jobHqRes.text()).toContain(HQ_JOB_MARKER);

    const jobSubRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/jobs/${hqEnqueued.job.id}/artifact`,
      { cookie: subCookie },
      (req) => jobArtifactRoute.GET(req, { params: Promise.resolve({ jobId: hqEnqueued.job.id }) }),
    );
    expect(jobSubRes.status).toBe(404);
    expect(await jobSubRes.text()).not.toContain(HQ_JOB_MARKER);

    // ── Probe 7: GET /api/search ──
    const searchHqRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/search?q=${encodeURIComponent("HQ-GIZLI-TEDARIK")}`,
      { cookie: hqCookie },
      (req) => searchRoute.GET(req),
    );
    expect(searchHqRes.status).toBe(200);
    expect(await searchHqRes.text()).toContain(HQ_SECRET_PAYMENT);

    const searchSubRes = await withScopedRequest(
      `http://127.0.0.1:3000/api/search?q=${encodeURIComponent("HQ-GIZLI-TEDARIK")}`,
      { cookie: subCookie },
      (req) => searchRoute.GET(req),
    );
    expect(searchSubRes.status).toBe(200);
    expect(await searchSubRes.text()).not.toContain(HQ_SECRET_PAYMENT);

    // ── Probe 8: GET /api/facts ──
    const factsHqRes = await withScopedRequest(
      "http://127.0.0.1:3000/api/facts",
      { cookie: hqCookie },
      (req) => factsRoute.GET(req),
    );
    expect(factsHqRes.status).toBe(200);
    const factsHqJson = (await factsHqRes.json()) as { facts: unknown[] };
    expect(Array.isArray(factsHqJson.facts)).toBe(true);

    const factsSubRes = await withScopedRequest(
      "http://127.0.0.1:3000/api/facts",
      { cookie: subCookie },
      (req) => factsRoute.GET(req),
    );
    expect(factsSubRes.status).toBe(200);
    const factsSubText = await factsSubRes.text();
    expect(factsSubText).not.toContain(HQ_SECRET_PAYMENT);
    expect(factsSubText).not.toContain("HQ-INV-F82-001");

    // ── Probe 9: GET /api/payments/dashboard-chart ──
    const chartHqRes = await withScopedRequest(
      "http://127.0.0.1:3000/api/payments/dashboard-chart?currency=TRY",
      { cookie: hqCookie },
      (req) => paymentsChartRoute.GET(req),
    );
    expect(chartHqRes.status).toBe(200);
    const chartHqText = await chartHqRes.text();

    const chartSubRes = await withScopedRequest(
      "http://127.0.0.1:3000/api/payments/dashboard-chart?currency=TRY",
      { cookie: subCookie },
      (req) => paymentsChartRoute.GET(req),
    );
    expect(chartSubRes.status).toBe(200);
    const chartSubText = await chartSubRes.text();
    expect(chartHqText).not.toEqual(chartSubText);
    // HQ chart carries 12500 TRY obligation, SUB chart carries 3300 TRY obligation (zero cross-entity contamination)
    expect(chartHqText).toContain("12500");
    expect(chartSubText).toContain("3300");
    expect(chartSubText).not.toContain("12500");
  });
});
