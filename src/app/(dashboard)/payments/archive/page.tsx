import Link from "@/components/ui/app-link";
import { ActionFeedback } from "@/components/ui/action-feedback";
import { getPool } from "@/lib/db";
import { listArchive } from "@/lib/archive/engine";
import { ArchiveList } from "@/components/archive/archive-list";
import { Panel } from "@/components/ui/panel";
import { PageHeader } from "@/components/ui/shell";
import { requireRouteAccess } from "@/lib/authz/route-guard";

export const dynamic = "force-dynamic";
export default async function PaymentArchive({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string; flash?: string }>;
}) {
  const denied = await requireRouteAccess("/payments/archive");
  if (denied) return denied;
  const sp = (await searchParams) ?? {};
  const rows = await listArchive(getPool(), "payments");
  return (
    <>
      <PageHeader
        title="Ödeme Arşivi"
        subtitle="Arşivlenen kalemler yeni vade üretmez; geçmiş ödeme ve denetim kayıtları korunur."
        action={
          <Link href="/payments/items" className="button-accent px-3 py-2">
            Ödeme kalemlerine git
          </Link>
        }
      />
      <ActionFeedback error={sp.error} />
      {sp.flash === "restored" && (
        <div
          role="status"
          className="mb-3 rounded-[var(--radius-control)] border px-3 py-2 text-xs"
          style={{
            borderColor: "color-mix(in srgb, var(--pos) 40%, var(--line))",
            background: "color-mix(in srgb, var(--pos) 8%, var(--surface-2))",
            color: "var(--text-1)",
          }}
        >
          Ödeme şablonu arşivden geri yüklendi.
        </div>
      )}
      <Panel title={`${rows.length} arşivlenmiş kalem`}>
        <ArchiveList rows={rows} backTo="/payments/archive" />
      </Panel>
    </>
  );
}
