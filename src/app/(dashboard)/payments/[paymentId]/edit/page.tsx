import { notFound } from "next/navigation";
import Link from "@/components/ui/app-link";
import { ActionFeedback } from "@/components/ui/action-feedback";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { requireSession } from "@/lib/auth";
import { canPerform } from "@/lib/authz/matrix";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import { documentsForEntity } from "@/lib/documents/engine";
import { formatMoney } from "@/lib/money-format";
import { getPaymentDetail, isValidPaymentUuid } from "@/lib/payments/engine";
import { PaymentForm, type PaymentFormValues } from "@/components/radar/payment-form";
import { updatePaymentAction } from "../../actions";

export const dynamic = "force-dynamic";

const DOC_TYPE_TR: Record<string, string> = {
  contract: "sözleşme",
  invoice_scan: "fatura taraması",
  bank_statement: "banka ekstresi",
  receipt: "dekont / makbuz",
  tax_document: "vergi belgesi",
  insurance: "sigorta",
  correspondence: "yazışma",
  report: "rapor",
  other: "diğer",
};

const RECURRENCE_LABEL_TR: Record<string, string> = {
  monthly: "Her ay",
  weekly: "Her hafta",
  quarterly: "Üç ayda bir (Çeyreklik)",
  yearly: "Yıllık",
  irregular: "Düzensiz (günsüz)",
  one_off: "Tek seferlik",
};

export default async function EditPaymentPage({
  params,
  searchParams,
}: {
  params: Promise<{ paymentId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const denied = await requireRouteAccess("/payments/[paymentId]/edit");
  if (denied) return denied;

  const { paymentId } = await params;
  // FND-08: Validate UUID format BEFORE opening any PostgreSQL query so malformed IDs
  // trigger Next.js `notFound()` with zero DB calls instead of PG 22P02 500 error.
  if (!isValidPaymentUuid(paymentId)) {
    notFound();
  }

  const [session, sp] = await Promise.all([requireSession(), searchParams]);
  const pool = getPool();
  const [detail, attachedDocs] = await Promise.all([
    getPaymentDetail(pool, paymentId),
    documentsForEntity(pool, "payments", paymentId),
  ]);
  if (!detail) {
    notFound();
  }

  const v: PaymentFormValues = {
    ...detail,
  };
  const canEdit = canPerform(session.role, "edit_payment");

  return (
    <div className="space-y-4">
      {canEdit ? (
        <PaymentForm
          action={updatePaymentAction}
          values={v}
          error={sp.error}
          title={`DÜZENLE — ${detail.name}`}
        />
      ) : (
        <Panel
          title={`ÖDEME KALEMİ DETAYI (SALT-OKUR) — ${detail.name}`}
          subtitle="Rolünüz ödeme şablonlarını görüntüleyebilir; düzenleme veya arşivleme için finans operatörü veya üstü yetki gerekir."
          right={
            <Link href="/payments/items" className="button-ghost px-2.5 py-1 text-xs">
              Ödeme kalemlerine dön
            </Link>
          }
        >
          <ActionFeedback error={sp.error} />
          <dl
            data-testid="payment-readonly-detail"
            className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2"
          >
            <div>
              <dt className="font-mono text-[10px] uppercase tracking-wider text-tone-3">
                Ödeme adı
              </dt>
              <dd className="mt-0.5 text-sm font-medium text-tone-1">{detail.name}</dd>
            </div>
            <div>
              <dt className="font-mono text-[10px] uppercase tracking-wider text-tone-3">
                Tekrar / Vade
              </dt>
              <dd className="mt-0.5 font-mono text-sm text-tone-1">
                {RECURRENCE_LABEL_TR[detail.recurrence_type] ?? detail.recurrence_type}
                {detail.due_day != null ? ` · ${detail.due_day}. gün` : ""}
                {detail.due_date ? ` · ${detail.due_date}` : ""}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[10px] uppercase tracking-wider text-tone-3">
                Varsayılan tutar
              </dt>
              <dd className="mt-0.5 font-mono text-sm text-tone-1">
                {detail.default_amount == null ? (
                  <Badge tone="amber">TUTAR EKSİK — 0 TL varsayılmaz</Badge>
                ) : (
                  formatMoney(detail.default_amount, detail.currency)
                )}
              </dd>
            </div>
            <div>
              <dt className="font-mono text-[10px] uppercase tracking-wider text-tone-3">
                Durum &amp; Öncelik
              </dt>
              <dd className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <Badge tone={detail.status === "active" ? "green" : "neutral"}>
                  {detail.status}
                </Badge>
                <Badge tone="blue">{detail.priority}</Badge>
                <Badge tone="neutral">{detail.currency}</Badge>
              </dd>
            </div>
          </dl>
        </Panel>
      )}

      <Panel
        title={`BAĞLI KANIT BELGELERİ — ${attachedDocs.length}`}
        subtitle="Bu ödeme şablonuna bağlı sözleşme, dekont ve destekleyici kanıt dokümanları"
        right={
          <Link
            href="/data/documents"
            className="rounded border px-2.5 py-1 text-xs font-medium hover:underline"
            style={{
              background: "var(--surface-2)",
              borderColor: "var(--line)",
              color: "var(--text-1)",
            }}
          >
            Belge Merkezini Aç →
          </Link>
        }
      >
        {attachedDocs.length === 0 ? (
          <p className="py-1 text-xs" style={{ color: "var(--text-2)" }}>
            Bu ödemeye henüz bağlı kanıt belgesi bulunmuyor. Belge Merkezinden (`payments` / `{paymentId}`) yeni kanıt bağlayabilirsiniz.
          </p>
        ) : (
          <div className="divide-y text-xs" style={{ borderColor: "var(--line)" }}>
            {attachedDocs.map((doc) => (
              <div
                key={doc.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
                style={{ color: "var(--text-1)" }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{doc.title}</span>
                  <Badge tone="blue">{DOC_TYPE_TR[doc.docType] ?? doc.docType}</Badge>
                  <Badge tone={doc.status === "active" ? "green" : "neutral"}>
                    {doc.currentVersion ? `v${doc.currentVersion}` : "taslak"} · {doc.status}
                  </Badge>
                  {doc.originalFilename ? (
                    <span className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
                      {doc.originalFilename}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {doc.uploadedAt ? (
                    <span className="font-mono text-[11px]" style={{ color: "var(--text-2)" }}>
                      {doc.uploadedAt}
                    </span>
                  ) : null}
                  {doc.currentVersion ? (
                    <a
                      href={`/api/documents/${doc.id}/download`}
                      download
                      data-no-nav-skeleton="true"
                      className="rounded border px-2 py-0.5 font-mono text-[11px] hover:underline"
                      style={{
                        background: "var(--surface-2)",
                        borderColor: "var(--line)",
                        color: "var(--text-1)",
                      }}
                    >
                      İndir
                    </a>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
