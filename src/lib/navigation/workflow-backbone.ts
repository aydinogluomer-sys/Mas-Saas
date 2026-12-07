// F7.1 — 6 Adımlı Operasyonel İş Akışı Omurgası:
//   1. Yükle (/data/imports/v2)
//   2. İncele (/data/reviews)
//   3. Onayla (/data/approvals & FIN-03 /finance/treasury)
//   4. Kokpit (/)
//   5. Mutabakat Farkı (/data/reconciliation)
//   6. Aksiyon & Rapor (/insights/tasks & /insights/reports)
//
// Tüm birincil ve ikincil bağlantılar `canNavigateToMenuHref(role, href)` ile süzülür:
// - `viewer` veya `finance_approver` yetkisiz `/data/imports/v2` veya yazma-özel rotalara düşmez.
// - `viewer` veya `finance_operator` yetkisiz `/data/approvals` (403) ekranına yönlendirilmez;
//   onun yerine FIN-03 Kasa & Hazine Açılışı (`/finance/treasury`) birincil hedef olur.
// - `kiosk_operator` hiçbir finansal adımı görmez (`[]`).

import {
  can,
  canSeeRoute,
  isKioskRole,
  isKnownAppRole,
  type AppRole,
} from "@/lib/authz/matrix";
import { canNavigateToMenuHref } from "@/lib/navigation/intent-index";

export type BackboneStepNumber = 1 | 2 | 3 | 4 | 5 | 6;

export interface BackboneLinkSpec {
  readonly href: string;
  readonly label: string;
}

export interface BackboneLiveCounts {
  readonly workbookCount: number;
  readonly v2WorkbookCount: number;
  readonly openReviewCount: number;
  readonly pendingApprovalCount: number;
  readonly unknownOpeningCount: number;
  readonly signoffCount: number;
  readonly openTaskCount: number;
  readonly reportCount: number;
}

export type BackboneStepTone = "accent" | "pos" | "warn" | "info" | "neutral";

export interface OperationalBackboneStep {
  readonly step: BackboneStepNumber;
  readonly stepBadge: string;
  readonly shortTitle: string;
  readonly title: string;
  readonly description: string;
  readonly primaryHref: string;
  readonly primaryCta: string;
  readonly secondaryLinks: readonly BackboneLinkSpec[];
  readonly statusLabel: string;
  readonly statusTone: BackboneStepTone;
  readonly isRecommendedNext: boolean;
}

export interface DataHubDirectoryGroup {
  readonly groupTitle: string;
  readonly items: readonly {
    readonly href: string;
    readonly label: string;
    readonly description: string;
  }[];
}

export function resolveRecommendedBackboneStep(
  role: AppRole | string,
  counts?: BackboneLiveCounts,
): BackboneStepNumber {
  if (!counts) return 1;
  if (counts.workbookCount === 0) return 1;
  if (counts.openReviewCount > 0) return 2;
  const canSeeApprovals = isKnownAppRole(role) && canSeeRoute(role, "/data/approvals");
  if ((canSeeApprovals && counts.pendingApprovalCount > 0) || counts.unknownOpeningCount > 0) {
    return 3;
  }
  if (counts.signoffCount === 0) return 5;
  if (counts.openTaskCount > 0 || counts.reportCount === 0) return 6;
  return 4;
}

export function buildOperationalBackbone(
  role: AppRole | string,
  counts?: BackboneLiveCounts,
): OperationalBackboneStep[] {
  if (isKioskRole(role) || !isKnownAppRole(role)) {
    return [];
  }

  const canImportV2 = canNavigateToMenuHref(role, "/data/imports/v2", "source_workbooks");
  const canInsertWorkbook = can(role, "source_workbooks", "insert");
  const canOpenApprovals = canNavigateToMenuHref(role, "/data/approvals");
  const recommendedStep = resolveRecommendedBackboneStep(role, counts);

  const filterLinks = (links: readonly BackboneLinkSpec[]): BackboneLinkSpec[] =>
    links.filter((link) => canNavigateToMenuHref(role, link.href));

  // Adım 1 — Yükle
  const step1PrimaryHref = canImportV2
    ? "/data/imports/v2"
    : canInsertWorkbook
      ? "/data/imports"
      : "/data/sources";
  const step1PrimaryCta = canImportV2
    ? "Standart Aktarım (V2)"
    : canInsertWorkbook
      ? "İçe Aktarım Merkezi"
      : "Kaynak Gezginini Aç";
  const step1Status: { label: string; tone: BackboneStepTone } = !counts
    ? { label: canImportV2 ? "Başlangıç adımı" : "Salt okunur kaynak", tone: "info" }
    : counts.workbookCount === 0
      ? {
          label: canImportV2 ? "Henüz kitap yüklenmedi" : "Kayıtlı kitap bekleniyor",
          tone: "warn",
        }
      : {
          label: `${counts.workbookCount} çalışma kitabı (${counts.v2WorkbookCount} V2)`,
          tone: "pos",
        };

  // Adım 2 — İncele
  const step2Status: { label: string; tone: BackboneStepTone } = !counts
    ? { label: "Anomali & hücre kontrolü", tone: "neutral" }
    : counts.openReviewCount > 0
      ? { label: `${counts.openReviewCount} açık inceleme`, tone: "warn" }
      : { label: "Açık inceleme yok", tone: "pos" };

  // Adım 3 — Onayla (4-göz onay kuyruğu & FIN-03 açılış bakiyesi)
  const step3PrimaryHref = canOpenApprovals ? "/data/approvals" : "/finance/treasury";
  const step3PrimaryCta = canOpenApprovals ? "Onay Kuyruğunu Aç" : "FIN-03 Kasa & Hazine";
  const step3Status: { label: string; tone: BackboneStepTone } = !counts
    ? {
        label: canOpenApprovals ? "4-Göz onay & FIN-03" : "FIN-03 açılış doğrulaması",
        tone: "neutral",
      }
    : canOpenApprovals && counts.pendingApprovalCount > 0
      ? { label: `${counts.pendingApprovalCount} bekleyen onay`, tone: "warn" }
      : counts.unknownOpeningCount > 0
        ? { label: `FIN-03 · ${counts.unknownOpeningCount} hesap açılış bekliyor`, tone: "warn" }
        : { label: "Onay & açılış temiz", tone: "pos" };

  // Adım 4 — Kokpit
  const step4Status: { label: string; tone: BackboneStepTone } = !counts
    ? { label: "Canlı CFO görünümü", tone: "info" }
    : counts.workbookCount > 0
      ? { label: "Kokpit verisi hazır", tone: "pos" }
      : { label: "İlk yükleme sonrası canlanır", tone: "neutral" };

  // Adım 5 — Mutabakat Farkı
  const step5Status: { label: string; tone: BackboneStepTone } = !counts
    ? { label: "4-Yönlü TDHP sağlama", tone: "neutral" }
    : counts.signoffCount > 0
      ? { label: `${counts.signoffCount} dönem imzası kayıtlı`, tone: "pos" }
      : { label: "Dönem mutabakat kontrolü", tone: "info" };

  // Adım 6 — Aksiyon & Rapor
  const step6Status: { label: string; tone: BackboneStepTone } = !counts
    ? { label: "Görev & dışa aktarım", tone: "neutral" }
    : counts.openTaskCount > 0
      ? {
          label: `${counts.openTaskCount} açık görev · ${counts.reportCount} rapor`,
          tone: "warn",
        }
      : {
          label: `${counts.reportCount} rapor · açık görev yok`,
          tone: counts.reportCount > 0 ? "pos" : "info",
        };

  const rawSteps: Omit<OperationalBackboneStep, "isRecommendedNext">[] = [
    {
      step: 1,
      stepBadge: "01",
      shortTitle: "1. Yükle",
      title: "1. Çalışma Kitabı veya Ekstre Yükle",
      description: canImportV2
        ? "Standart V2 Excel şablonunu kuru-koşu önizlemeyle yükleyin; her satır ham hücre kanıtıyla mühürlenir."
        : "Yüklenen çalışma kitaplarını, ham sekme/hücre kanıtlarını ve belge kasasını inceleyin.",
      primaryHref: step1PrimaryHref,
      primaryCta: step1PrimaryCta,
      secondaryLinks: filterLinks([
        { href: "/data/imports", label: "Klasik sihirbaz & arşiv" },
        { href: "/data/integrations", label: "Entegrasyonlar" },
        { href: "/data/documents", label: "Belge kasası" },
      ]),
      statusLabel: step1Status.label,
      statusTone: step1Status.tone,
    },
    {
      step: 2,
      stepBadge: "02",
      shortTitle: "2. İncele",
      title: "2. İnceleme Kuyruğu & Kaynak Kanıtı",
      description:
        "Belirsiz satırları, formül uyarılarını ve eksik süre/kur kayıtlarını kaynak hücresiyle inceleyip karara bağlayın.",
      primaryHref: "/data/reviews",
      primaryCta: "İnceleme Kuyruğu",
      secondaryLinks: filterLinks([
        { href: "/data/quality", label: "Veri sağlığı" },
        { href: "/data/sources", label: "Kaynak gezgini" },
      ]),
      statusLabel: step2Status.label,
      statusTone: step2Status.tone,
    },
    {
      step: 3,
      stepBadge: "03",
      shortTitle: "3. Onayla",
      title: "3. Onay Kuyruğu & FIN-03 Kasa Açılışı",
      description: canOpenApprovals
        ? "Maker-checker onay taleplerini sonuçlandırın ve FIN-03 kasa/banka açılış bakiyelerini doğrulayın."
        : "FIN-03 kasa/banka açılış bakiyelerini ve eksik tutarlı yükümlülükleri doğrulayın.",
      primaryHref: step3PrimaryHref,
      primaryCta: step3PrimaryCta,
      secondaryLinks: filterLinks(
        canOpenApprovals
          ? [
              { href: "/finance/treasury", label: "FIN-03 Hazine & kasa" },
              { href: "/finance/bank", label: "Banka açılış & ekstre" },
            ]
          : [
              { href: "/finance/bank", label: "Banka açılış & ekstre" },
              { href: "/payments/missing", label: "Eksik tutarlar" },
            ],
      ),
      statusLabel: step3Status.label,
      statusTone: step3Status.tone,
    },
    {
      step: 4,
      stepBadge: "04",
      shortTitle: "4. Kokpit",
      title: "4. Ana Ekran Kokpiti & 13H Likidite",
      description:
        "Onaylı veri kesiti üzerinden serbest nakit, 13 haftalık dip kasa, alacak-borç dengesi ve ödeme radarını izleyin.",
      primaryHref: "/",
      primaryCta: "Ana Kokpite Git",
      secondaryLinks: filterLinks([
        { href: "/payments", label: "Ödeme radarı" },
        { href: "/cashflow/13-week", label: "13H likidite" },
      ]),
      statusLabel: step4Status.label,
      statusTone: step4Status.tone,
    },
    {
      step: 5,
      stepBadge: "05",
      shortTitle: "5. Mutabakat Farkı",
      title: "5. 4-Yönlü Alt-Defter & Mizan Mutabakatı",
      description:
        "Banka (100/102), cari (120/320), çek (101/103) ve kredi (300/400) farklarını inceleyin, görev açın veya imzalayın.",
      primaryHref: "/data/reconciliation",
      primaryCta: "Mutabakat Masası",
      secondaryLinks: filterLinks([
        { href: "/data/trial-balance-bridge", label: "SMMM mizan köprüsü" },
        { href: "/finance/ledger", label: "TDHP yönetim defteri" },
      ]),
      statusLabel: step5Status.label,
      statusTone: step5Status.tone,
    },
    {
      step: 6,
      stepBadge: "06",
      shortTitle: "6. Aksiyon & Rapor",
      title: "6. Aksiyon Görevleri & CFO Rapor Paketi",
      description:
        "Mutabakat ve kontrol bulgularından açılan görevleri kapatın; Yönetim Kurulu / CFO raporunu (.xlsx / .csv) indirin.",
      primaryHref: "/insights/reports",
      primaryCta: "Rapor & İhraç Merkezi",
      secondaryLinks: filterLinks([
        { href: "/insights/tasks", label: "Aksiyon görevleri" },
        { href: "/insights/briefing", label: "CFO brifingi" },
      ]),
      statusLabel: step6Status.label,
      statusTone: step6Status.tone,
    },
  ];

  return rawSteps.map((s) => ({
    ...s,
    isRecommendedNext: s.step === recommendedStep,
  }));
}

const RAW_DATA_HUB_DIRECTORY: readonly {
  readonly groupTitle: string;
  readonly items: readonly {
    readonly href: string;
    readonly label: string;
    readonly description: string;
    readonly writeEntity?: string;
  }[];
}[] = [
  {
    groupTitle: "1 · Aktarım & Bağlantı",
    items: [
      {
        href: "/data/imports/v2",
        label: "Standart aktarım (V2)",
        description: "17 sekmeli şablon, kuru-koşu önizleme ve tek işlem (atomic) commit.",
        writeEntity: "source_workbooks",
      },
      {
        href: "/data/imports",
        label: "İçe aktarımlar & arşiv",
        description: "Yüklenen tüm çalışma kitapları ve 3 adımlı klasik sütun eşleştirme sihirbazı.",
      },
      {
        href: "/data/integrations",
        label: "Entegrasyonlar",
        description: "TCMB kur, Paraşüt salt-okunur hat, UBL-TR e-Fatura ve hibrit banka ekstresi.",
      },
      {
        href: "/data/documents",
        label: "Dokümanlar (SHA-256 Kasa)",
        description: "Fatura, sözleşme ve dekont PDF/XML dosyaları için içerik-adresli kanıt arşivi.",
      },
    ],
  },
  {
    groupTitle: "2 · Mutabakat & Mizan",
    items: [
      {
        href: "/data/quality",
        label: "Veri sağlığı",
        description: "Karar güveni skoru, eksik tutarlar, tazelik ve anomali kontrol merkezi.",
      },
      {
        href: "/data/reconciliation",
        label: "Mutabakat",
        description: "4-yönlü alt-defter ↔ TDHP yönetim defteri mutabakatı, görev açma ve dönem imzası.",
      },
      {
        href: "/data/trial-balance-bridge",
        label: "Mizan köprüsü",
        description: "SMMM yasal mizanı ile operasyonel alt-defter bakiyelerinin karşılaştırması.",
      },
    ],
  },
  {
    groupTitle: "3 · İnceleme & Onay",
    items: [
      {
        href: "/data/reviews",
        label: "İnceleme kuyruğu",
        description: "Belirsiz satırları grup bazında kabul/red/çözüm ile kapatın veya göreve dönüştürün.",
      },
      {
        href: "/data/approvals",
        label: "Onay kuyruğu",
        description: "4-göz (maker-checker) ödeme paketi, bütçe ve eşik üstü işlem onay masası.",
      },
    ],
  },
  {
    groupTitle: "4 · Kaynak & Varsayım",
    items: [
      {
        href: "/data/sources",
        label: "Kaynak gezgini",
        description: "Her tutarın geldiği çalışma kitabı, sekme, satır ve formül (ƒ) kanıtına inin.",
      },
      {
        href: "/data/assumptions",
        label: "Dış varsayımlar",
        description: "Bütçe ve stres senaryolarında kullanılan onaylı kur, faiz ve enflasyon parametreleri.",
      },
    ],
  },
];

export function buildDataHubDirectory(role: AppRole | string): DataHubDirectoryGroup[] {
  if (isKioskRole(role) || !isKnownAppRole(role)) {
    return [];
  }
  return RAW_DATA_HUB_DIRECTORY.map((group) => ({
    groupTitle: group.groupTitle,
    items: group.items
      .filter((item) => canNavigateToMenuHref(role, item.href, item.writeEntity))
      .map(({ href, label, description }) => ({ href, label, description })),
  })).filter((group) => group.items.length > 0);
}

