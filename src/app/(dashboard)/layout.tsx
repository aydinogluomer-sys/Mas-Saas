import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { logoutAction } from "@/app/login/actions";
import { CommandPaletteTrigger } from "@/components/search/command-palette-trigger";
import { A11yWorkspaceBridge } from "@/components/ui/a11y-workspace-bridge";
import { EntitySwitcher } from "@/components/ui/entity-switcher";
import { HeaderCollabBar, type ExecutiveLocale } from "@/components/ui/header-collab-bar";
import { NavigationFeedbackProvider } from "@/components/ui/navigation-feedback";
import { AppSidebar, type NavItem } from "@/components/ui/nav";
import { fmtDateTR } from "@/components/ui/panel";
import { AppToaster, FlashToaster } from "@/components/ui/primitives/toast";
import { ViewComfortBar } from "@/components/ui/view-comfort-bar";
import Link from "@/components/ui/app-link";
import { requireSession } from "@/lib/auth";
import { isKioskRole, isKnownAppRole, roleLabelFor } from "@/lib/authz/matrix";
import { istanbulDateISO } from "@/lib/time/istanbul";
import {
  listRecentMentionNotifications,
  resolveCommentTargetHref,
} from "@/lib/collaboration/comments";
import { getPool } from "@/lib/db";
import { getActiveEntityScope } from "@/lib/entities/engine";
import {
  WRITE_ONLY_ROUTE_ENTITIES,
  buildCommandPaletteItems,
  canNavigateToMenuHref,
  quickActionsFor,
  sidebarNavigationFor,
  type PaletteCommandItem,
} from "@/lib/navigation/intent-index";

// Financial workspaces must read current PostgreSQL data at request time.
// This also prevents production builds from opening dozens of DB-backed pages
// concurrently during static generation.
export const dynamic = "force-dynamic";

const NAV: NavItem[] = [
  { href: "/", label: "Genel Bakış", description: "Bugün ve öncelikler", icon: "overview", aliases: ["/overview"] },
  { href: "/payments", label: "Ödemeler", description: "Radar, takvim ve kalemler", icon: "payments", aliases: ["/radar", "/calendar"] },
  { href: "/cashflow", label: "Nakit Akışı", description: "Runway ve projeksiyon", icon: "cashflow" },
  { href: "/finance", label: "Finansman", description: "Çek, kredi ve vadeler", icon: "finance", aliases: ["/financing"] },
  { href: "/production", label: "Üretim", description: "Kapasite ve kârlılık", icon: "production" },
  { href: "/scenarios", label: "Senaryolar", description: "What-if ve optimizasyon", icon: "scenarios" },
  { href: "/insights/ask", label: "İçgörüler", description: "Soru, rapor ve görevler", icon: "insights", aliases: ["/insights", "/ask", "/reports", "/reminders"] },
  { href: "/data/quality", label: "Veri Merkezi", description: "Kalite, Excel ve kaynaklar", icon: "data", aliases: ["/data", "/imports", "/data-quality", "/assumptions"] },
  { href: "/system", label: "Sistem", description: "Durum, güvenlik ve denetim", icon: "system", aliases: ["/admin", "/phases"] },
];

const QUICK_ACTIONS: Array<NavItem & { writeEntity?: string }> = [
  { href: "/payments/new", label: "Yeni ödeme ekle", description: "Ödemeler · hızlı işlem", icon: "payments", writeEntity: "payments" },
  { href: "/insights/reports", label: "Rapor oluştur", description: "İçgörüler · hızlı işlem", icon: "insights", writeEntity: "reports" },
  { href: "/data/imports/v2", label: "Excel yükle (V2)", description: "Veri Merkezi · hızlı işlem", icon: "data", writeEntity: "source_workbooks" },
];

export { WRITE_ONLY_ROUTE_ENTITIES };

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();
  const kioskOnly = isKioskRole(session.role) || !isKnownAppRole(session.role);
  const pool = getPool();
  const cookieStore = await cookies();
  const locale: ExecutiveLocale =
    cookieStore.get("mas_locale")?.value === "en" ? "en" : "tr";

  const [entityScope, rawMentions] = kioskOnly
    ? [null, []]
    : await Promise.all([
        getActiveEntityScope(pool),
        listRecentMentionNotifications(pool, session.username, 8),
      ]);

  const mentions = rawMentions
    .map((m) => ({
      ...m,
      targetHref:
        m.entityTable === "control_review"
          ? "/system/controls"
          : resolveCommentTargetHref(m.entityTable, m.entityId),
    }))
    .filter((m) => canNavigateToMenuHref(session.role, m.targetHref));

  const nav = sidebarNavigationFor(session.role, NAV);
  const allowedQuickActions = quickActionsFor(session.role, QUICK_ACTIONS);
  const indexedRoutes = buildCommandPaletteItems(session.role);

  const seenHrefs = new Set<string>();
  const paletteItems: Array<NavItem & Partial<PaletteCommandItem>> = [];
  for (const item of [...indexedRoutes, ...allowedQuickActions, ...nav]) {
    if (!canNavigateToMenuHref(session.role, item.href)) continue;
    if (seenHrefs.has(item.href)) continue;
    seenHrefs.add(item.href);
    paletteItems.push(item);
  }

  return (
    <NavigationFeedbackProvider>
      <div className="app-shell">
        <a href="#main-content" className="skip-to-main">
          Ana içeriğe geç
        </a>
        <A11yWorkspaceBridge />
        <AppSidebar
          items={nav}
          gate={true}
          logoutAction={logoutAction}
          user={{ displayName: session.displayName, roleLabel: roleLabelFor(session.role) }}
        />
        <div className="workspace-shell">
          <header className="workspace-bar">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              {!kioskOnly && entityScope && (
                <>
                  <EntitySwitcher scope={entityScope} />
                  <div className="hidden items-center gap-1.5 lg:flex">
                    <Link
                      href="/data"
                      data-testid="workspace-workflow-hub-link"
                      className="rounded-[var(--radius-control)] border border-line bg-surface-1 px-2 py-0.5 font-mono text-[10.5px] font-medium text-tone-2 transition-colors hover:bg-surface-2"
                    >
                      {locale === "en" ? "6-Step Flow" : "6 Adım Akışı"}
                    </Link>
                    <Link
                      href="/data/sources"
                      data-testid="workspace-provenance-link"
                      className="rounded-[var(--radius-control)] border border-line bg-surface-1 px-2 py-0.5 font-mono text-[10.5px] font-medium text-tone-2 transition-colors hover:bg-surface-2"
                    >
                      {locale === "en" ? "Source Trail" : "Kaynak İzi"}
                    </Link>
                  </div>
                </>
              )}
            </div>
            <div className="workspace-status">
              <CommandPaletteTrigger items={paletteItems} />
              <ViewComfortBar />
              {!kioskOnly && <HeaderCollabBar mentions={mentions} locale={locale} />}
              <span
                className="workspace-date"
                data-testid="workspace-tr-date"
                data-volatile
              >
                {fmtDateTR(istanbulDateISO())}
              </span>
              <span
                className="hidden 2xl:inline-flex items-center gap-1.5 rounded-full border border-line bg-surface-1 px-2.5 py-1 font-mono text-[10.5px] font-medium text-tone-2"
              >
                <span className="status-dot" />
                <span>{locale === "en" ? "Live" : "Canlı"}</span>
              </span>
            </div>
          </header>
          <main id="main-content" tabIndex={-1} className="workspace-content animate-rise">
            {children}
          </main>
        </div>
        <AppToaster />
        <FlashToaster />
      </div>
    </NavigationFeedbackProvider>
  );
}
