import { ArrowUpRight } from "lucide-react";
import Link from "@/components/ui/app-link";
import { ActionSubBar } from "@/components/ui/action-sub-bar";
import { Badge, type Tone } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { requireSession } from "@/lib/auth";
import { ROLE_LABEL, roleLabelFor } from "@/lib/authz/matrix";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import {
  buildDataHubDirectory,
  buildOperationalBackbone,
  type BackboneLiveCounts,
  type BackboneStepTone,
} from "@/lib/navigation/workflow-backbone";

export const dynamic = "force-dynamic";

const STEP_BADGE_TONE: Record<BackboneStepTone, Tone> = {
  accent: "amber",
  pos: "green",
  warn: "amber",
  info: "blue",
  neutral: "neutral",
};

interface DataHubSummaryRow {
  workbook_count: number;
  v2_workbook_count: number;
  open_review_count: number;
  pending_approval_count: number;
  unknown_opening_count: number;
  signoff_count: number;
  open_task_count: number;
  report_count: number;
}

export default async function Page() {
  const denied = await requireRouteAccess("/data");
  if (denied) return denied;

  const session = await requireSession();
  const pool = getPool();

  const summaryRes = await pool.query<DataHubSummaryRow>(`
    select
      (select count(*)::int from public.source_workbooks) as workbook_count,
      (select count(*)::int from public.source_workbooks where notes like 'Standart Import V2%') as v2_workbook_count,
      (select count(*)::int from public.mapping_reviews where status = 'open') as open_review_count,
      (select count(*)::int from public.approvals where status in ('pending', 'reworked')) as pending_approval_count,
      (select count(*)::int from public.cash_accounts where is_active = true and opening_balance is null) as unknown_opening_count,
      (select count(*)::int from public.reconciliation_signoffs) as signoff_count,
      (select count(*)::int from public.action_items where status in ('open', 'in_progress', 'blocked')) as open_task_count,
      (select count(*)::int from public.reports) as report_count
  `);

  const raw = summaryRes.rows[0];
  const counts: BackboneLiveCounts = {
    workbookCount: raw?.workbook_count ?? 0,
    v2WorkbookCount: raw?.v2_workbook_count ?? 0,
    openReviewCount: raw?.open_review_count ?? 0,
    pendingApprovalCount: raw?.pending_approval_count ?? 0,
    unknownOpeningCount: raw?.unknown_opening_count ?? 0,
    signoffCount: raw?.signoff_count ?? 0,
    openTaskCount: raw?.open_task_count ?? 0,
    reportCount: raw?.report_count ?? 0,
  };

  const backboneSteps = buildOperationalBackbone(session.role, counts);
  const directoryGroups = buildDataHubDirectory(session.role);
  const nextStep = backboneSteps.find((s) => s.isRecommendedNext) ?? backboneSteps[0] ?? null;
  const activeRoleLabel = ROLE_LABEL[session.role] ?? roleLabelFor(session.role);

  return (
    <div className="space-y-4">
      <ActionSubBar
        eyebrow="6 ADIMLI İŞ AKIŞI"
        title="Operasyonel Veri Omurgası"
        subtitle="Yükle → İncele → Onayla → Kokpit → Mutabakat Farkı → Aksiyon & Rapor"
        meta={
          <>
            <Badge tone="neutral">{activeRoleLabel}</Badge>
            {nextStep && (
              <Badge tone="amber" dot>
                Sıradaki Adım: {nextStep.shortTitle}
              </Badge>
            )}
          </>
        }
        action={
          nextStep ? (
            <Link
              href={nextStep.primaryHref}
              data-testid="data-hub-next-step-cta"
              className="button-accent inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold"
            >
              <span>{nextStep.primaryCta}</span>
              <ArrowUpRight size={13} strokeWidth={1.85} aria-hidden />
            </Link>
          ) : null
        }
      />

      <section
        aria-label="6 Adımlı Operasyonel Veri Akışı"
        data-testid="f71-operational-backbone"
        className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3"
      >
        {backboneSteps.map((step) => (
          <article
            key={step.step}
            data-testid={`backbone-step-${step.step}`}
            data-recommended={step.isRecommendedNext ? "true" : "false"}
            className="card-hover command-surface flex min-w-0 flex-col justify-between border p-3.5"
            style={{
              borderColor: step.isRecommendedNext
                ? "color-mix(in srgb, var(--accent) 45%, var(--line-card))"
                : "var(--line-card)",
              borderRadius: "var(--radius-md)",
            }}
          >
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.07em] text-tone-3">
                  ADIM {step.stepBadge} · {step.shortTitle}
                </span>
                <div className="flex items-center gap-1.5" data-volatile>
                  {step.isRecommendedNext && <Badge tone="blue">Önerilen</Badge>}
                  <Badge tone={STEP_BADGE_TONE[step.statusTone]}>{step.statusLabel}</Badge>
                </div>
              </div>

              <Link href={step.primaryHref} className="mt-1.5 block hover:underline">
                <h2
                  className="text-[14.5px] font-bold leading-snug text-tone-1"
                  style={{ fontFamily: "var(--font-editorial)" }}
                >
                  {step.title}
                </h2>
              </Link>

              <p className="mt-1 text-[12px] leading-relaxed text-tone-3">{step.description}</p>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-faint pt-2.5">
              <Link
                href={step.primaryHref}
                className="inline-flex items-center gap-1 text-xs font-semibold text-accent-tone hover:underline"
              >
                <span>{step.primaryCta}</span>
                <ArrowUpRight size={12.5} strokeWidth={1.85} aria-hidden />
              </Link>

              {step.secondaryLinks.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {step.secondaryLinks.map((sec) => (
                    <Link
                      key={sec.href}
                      href={sec.href}
                      className="rounded-[var(--radius-control)] border border-line bg-surface-2 px-2 py-0.5 text-[10.5px] font-medium text-tone-2 transition-colors hover:bg-surface-3"
                    >
                      {sec.label}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </article>
        ))}
      </section>

      <Panel
        title="Veri Merkezi Ekran Dizini (Yetkiye Göre Süzülmüş)"
        subtitle="Oturum rolünüzün görüntülemeye ve işlem yapmaya yetkili olduğu Veri Merkezi ekranları"
      >
        <div
          data-testid="f71-data-hub-directory"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          {directoryGroups.map((group) => (
            <div
              key={group.groupTitle}
              className="rounded-[var(--radius-md)] border border-line bg-surface-2 p-3"
            >
              <div className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-tone-3">
                {group.groupTitle}
              </div>
              <div className="mt-2 space-y-2">
                {group.items.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="block rounded-[var(--radius-control)] border border-line-faint bg-surface-1 p-2 transition-colors hover:border-line-strong"
                  >
                    <div className="flex items-center justify-between gap-1 text-xs font-semibold text-tone-1">
                      <span>{item.label}</span>
                      <ArrowUpRight size={12} strokeWidth={1.8} className="shrink-0 text-tone-3" aria-hidden />
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-tone-3">
                      {item.description}
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
