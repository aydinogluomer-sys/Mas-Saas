import Link from "@/components/ui/app-link";
import { ActionFeedback } from "@/components/ui/action-feedback";
import { Panel } from "@/components/ui/panel";
import { requireSession } from "@/lib/auth";
import { can } from "@/lib/authz/matrix";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { PaymentForm } from "@/components/radar/payment-form";
import { istanbulDateISO } from "@/lib/time/istanbul";
import { createPaymentAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function NewPaymentPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const denied = await requireRouteAccess("/payments/new");
  if (denied) return denied;
  const [session, sp] = await Promise.all([requireSession(), searchParams]);
  if (!can(session.role, "payments", "insert")) {
    return (
      <Panel
        title="YENİ ÖDEME KALEMİ (SALT-OKUR ROL)"
        subtitle="Mevcut rolünüz yeni ödeme şablonu oluşturamaz; kayıt eklemek için finans operatörü veya üstü yetki gerekir."
        right={
          <Link href="/payments/items" className="button-ghost px-2.5 py-1 text-xs">
            Ödeme kalemlerine dön
          </Link>
        }
      >
        <ActionFeedback error={sp.error} />
        <p className="text-xs text-tone-3" data-testid="payment-new-readonly-notice">
          Ödeme radarını, takvimi ve mevcut şablonları salt-okur olarak inceleyebilirsiniz.
        </p>
      </Panel>
    );
  }
  const today = istanbulDateISO();
  return (
    <PaymentForm
      action={createPaymentAction}
      values={{ due_date: today }}
      error={sp.error}
      title="YENİ ÖDEME KALEMİ"
    />
  );
}
