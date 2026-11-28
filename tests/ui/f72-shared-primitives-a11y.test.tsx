// @vitest-environment jsdom
/**
 * F7.2 — Ortak Bileşenler & Erişilebilirlik Doğrulama Paketi (UX-01).
 *
 * Kapsanan sözleşmeler:
 * 1. SubmitButton: Senkron `clickLockRef` çift tıklama kalkanı (aynı milisaniyede 2× click -> tam 1× submit),
 *    `useFormStatus().pending` asenkron yaşam döngüsü, `aria-busy`, `select-none` ve işlem bitiminde kilidin açılması.
 * 2. ActionFeedback / FormErrorSummary: Hata belirdiğinde `role="alert"`, `aria-live="assertive"` ve otomatik
 *    `tabIndex={-1}` fokus yönetimi (kullanıcı form girdisini sıfırlamadan); başarı mesajında `role="status"`.
 * 3. fmtAmountTRY / fmtDateTR / FinancialDataGrid: `BLANK != ZERO` (`NULL` -> `"—"` / `"Bilinmiyor"`,
 *    `0` -> `"0,00 TRY"`), `Özet` (`executive`) vs `Analist` (`analyst`) yoğunluk senkronu ve klavye gezintisi.
 * 4. Panel / TableShell / EmptyState / ModuleLoading / PanelSkeleton: Semantik landmark ve `aria-busy="true"`.
 * 5. ChartShell / AnalyticsChart / OverviewCashChart / WaterfallChart / HeatmapChart / TreemapChart:
 *    `role="region"`, `<table className="sr-only">` eşdeğer veri tablosu (`NULL != 0`, toplam/min/maks/eksik veri)
 *    ve klavye ok tuşlarıyla seri/dönem noktaları arasında gezinme.
 * 6. Etkileşim Manifestosu (`tests/interaction/manifest.ts`) sıfır kırılma kilidi.
 */

import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubmitButton } from "@/components/ui/submit-button";
import { ActionFeedback, FormErrorSummary } from "@/components/ui/action-feedback";
import { Panel, fmtAmountTRY, fmtDateTR, fmtTL } from "@/components/ui/panel";
import { ChartShell, EmptyState, TableShell } from "@/components/ui/shell";
import { ModuleLoading } from "@/components/ui/loading-state";
import { PanelSkeleton } from "@/components/ui/panel-skeleton";
import { FinancialDataGrid } from "@/components/ui/financial-data-grid";
import { AnalyticsChart } from "@/components/charts/analytics-chart";
import { HeatmapChart, TreemapChart, WaterfallChart } from "@/components/charts/advanced-charts";
import { OverviewCashChart } from "@/components/home/overview-cash-chart";
import type { ChartModel } from "@/lib/analytics/chart";
import { heatmapModel, treemapModel, waterfallModel } from "@/lib/analytics/chart-types";
import type { OverviewChartCurrency, OverviewCurrencyChartBundle } from "@/lib/home/overview-snapshot";
import { ruleFor } from "../interaction/manifest";

const pushMock = vi.fn();
const prefetchMock = vi.fn();
const stableRouter = { push: pushMock, prefetch: prefetchMock };
const stableSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => stableRouter,
  usePathname: () => "/",
  useSearchParams: () => stableSearchParams,
}));

beforeEach(() => {
  pushMock.mockClear();
  prefetchMock.mockClear();
  document.documentElement.dataset.density = "analyst";
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  cleanup();
});

describe("1. SubmitButton — senkron çift tıklama kilidi ve aria-busy yaşam döngüsü", () => {
  it("aynı milisaniyede art arda 2× ve 3× fireEvent.click çağrıldığında form.onSubmit tam 1 kez çalışır ve işlem bitince tekrar kullanılabilir", async () => {
    const onSubmit = vi.fn((event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
    });

    render(
      <form onSubmit={onSubmit}>
        <SubmitButton pendingLabel="Kaydediliyor…" lockCooldownMs={20}>
          Ödemeyi kaydet
        </SubmitButton>
      </form>,
    );

    const button = screen.getByRole("button", { name: "Ödemeyi kaydet" });
    expect(button.className).toContain("select-none");
    expect(button.getAttribute("aria-busy")).toBe("false");

    // Aynı milisaniyede senkron 2× ve 3× tıklama:
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // İşlem tamamlandığında (kilit penceresi sıfırlandığında) düğme tekrar etkinleşir:
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.textContent).toBe("Ödemeyi kaydet");

    // Yeni bağımsız gönderim normal çalışır:
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("React 19 <form action={asyncFn}> ve useFormStatus().pending sürerken çift tıklamayı engeller, aria-busy=true yayınlar ve bitince kilidi açar", async () => {
    let resolveAction!: () => void;
    const actionSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAction = resolve;
        }),
    );

    render(
      <form action={actionSpy}>
        <SubmitButton pendingLabel="Sunucuya işleniyor…">Kaydet</SubmitButton>
      </form>,
    );

    const button = screen.getByRole("button", { name: "Kaydet" }) as HTMLButtonElement;

    // Birinci milisaniyede art arda hızlı 2× tıklama (fireEvent kendi senkron act bloğunu çalıştırır):
    fireEvent.click(button);
    fireEvent.click(button);

    expect(actionSpy).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("data-submitting")).toBe("true");
    expect(button.textContent).toBe("Sunucuya işleniyor…");

    // İşlem hâlâ sürerken gelen üçüncü tıklama da engellenir:
    fireEvent.click(button);
    expect(actionSpy).toHaveBeenCalledTimes(1);

    // Sunucu aksiyonu tamamlandığında düğme kilidi açılır ve orijinal duruma döner:
    await act(async () => {
      resolveAction();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.getAttribute("data-submitting")).toBeNull();
    expect(button.textContent).toBe("Kaydet");
  });

  it("ardışık asenkron gönderim döngülerinde her döngüde çift tıklamayı engeller ve işlem bitince tekrar gönderime izin verir", async () => {
    const submitSpy = vi.fn();
    let finishRequest!: () => void;

    function AsyncClientFormHarness() {
      const [saving, setSaving] = useState(false);
      return (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitSpy();
            setSaving(true);
            finishRequest = () => setSaving(false);
          }}
        >
          <SubmitButton isLoading={saving} pendingLabel="İşleniyor…">
            Onaya gönder
          </SubmitButton>
        </form>
      );
    }

    render(<AsyncClientFormHarness />);
    const button = screen.getByRole("button", { name: "Onaya gönder" }) as HTMLButtonElement;

    // 1. döngü: aynı milisaniyede 2× click -> tam 1× submit
    fireEvent.click(button);
    fireEvent.click(button);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");

    act(() => {
      finishRequest();
    });
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("false");

    // 2. döngü: kilit sıfırlandığı için yeni gönderim çalışır ve yine çift tıklamayı engeller
    fireEvent.click(button);
    fireEvent.click(button);
    expect(submitSpy).toHaveBeenCalledTimes(2);
    expect(button.disabled).toBe(true);
    act(() => {
      finishRequest();
    });
    expect(button.disabled).toBe(false);
  });

  it("HTML5 form geçerlilik kontrolü (checkValidity) başarısız olduğunda kilidi takılı bırakmaz", () => {
    const onSubmit = vi.fn((event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
    });

    render(
      <form onSubmit={onSubmit}>
        <input aria-label="Zorunlu tutar" required defaultValue="" />
        <SubmitButton>Gönder</SubmitButton>
      </form>,
    );

    const input = screen.getByLabelText("Zorunlu tutar") as HTMLInputElement;
    const button = screen.getByRole("button", { name: "Gönder" }) as HTMLButtonElement;

    // Boş zorunlu alanla tıklama gönderimi başlatmaz ve düğmeyi kilitlemez:
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(0);
    expect(button.disabled).toBe(false);

    // Kullanıcı girdiyi doldurduğunda hemen gönderebilir:
    fireEvent.change(input, { target: { value: "4500" } });
    fireEvent.click(button);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("2. ActionFeedback & FormErrorSummary — role='alert', fokus yönetimi ve girdi korunumu", () => {
  it("hata belirdiğinde role='alert' ve aria-live='assertive' ile otomatik fokus alır, kullanıcı girdisini sıfırlamaz", () => {
    function StatefulFormHarness() {
      const [amount, setAmount] = useState("125000,50");
      const [error, setError] = useState<string | null>(null);
      return (
        <div>
          <ActionFeedback error={error} />
          <label htmlFor="tutar-input">Ödeme Tutarı</label>
          <input
            id="tutar-input"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <button type="button" onClick={() => setError("Seçilen dönem kilitlidir; kayıt yazılamadı.")}>
            Hatayı Tetikle
          </button>
        </div>
      );
    }

    render(<StatefulFormHarness />);
    const input = screen.getByLabelText("Ödeme Tutarı") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "184250,75" } });
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Hatayı Tetikle" }));

    const alertBox = screen.getByRole("alert");
    expect(alertBox.getAttribute("aria-live")).toBe("assertive");
    expect(alertBox.getAttribute("tabIndex")).toBe("-1");
    expect(alertBox.textContent).toContain("İşlem tamamlanmadı: Seçilen dönem kilitlidir; kayıt yazılamadı.");
    expect(document.activeElement).toBe(alertBox);
    // Kullanıcı girdisi kesinlikle sıfırlanmaz:
    expect(input.value).toBe("184250,75");
  });

  it("yapısal alan hatalarını (FormErrorSummary) listeler ve başarı durumunda role='status' (aria-live='polite') kullanır", () => {
    const { rerender } = render(
      <FormErrorSummary
        status="error"
        errors={[
          { fieldId: "iban", fieldLabel: "Alıcı IBAN", message: "TR kontrol basamakları doğrulanamadı." },
          { fieldId: "due", fieldLabel: "Vade Tarihi", message: "Resmi tatil gününe denk geliyor." },
        ]}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(within(alert).getAllByRole("listitem")).toHaveLength(2);
    expect(alert.textContent).toContain("Alıcı IBAN:");
    expect(alert.textContent).toContain("Vade Tarihi:");

    rerender(<ActionFeedback success="Ödeme paketi taslağı kaydedildi." />);
    expect(screen.queryByRole("alert")).toBeNull();
    const statusBanner = screen.getByRole("status");
    expect(statusBanner.getAttribute("aria-live")).toBe("polite");
    expect(statusBanner.textContent).toBe("Ödeme paketi taslağı kaydedildi.");
  });
});

describe("3. Tarih/TRY Biçimlendirme (BLANK != ZERO) ve FinancialDataGrid Yoğunluk/Klavye", () => {
  it("fmtAmountTRY, fmtDateTR ve fmtTL NULL değerleri asla 0 olarak göstermez; 0 değerini 0,00 TRY olarak biçimlendirir", () => {
    expect(fmtAmountTRY(null)).toBe("—");
    expect(fmtAmountTRY(undefined, { nullLabel: "Bilinmiyor" })).toBe("Bilinmiyor");
    expect(fmtAmountTRY("", { nullLabel: "TUTAR EKSİK" })).toBe("TUTAR EKSİK");
    expect(fmtAmountTRY(Number.NaN)).toBe("—");

    expect(fmtAmountTRY(0)).toBe("0,00 TRY");
    expect(fmtAmountTRY("0")).toBe("0,00 TRY");
    expect(fmtAmountTRY(12500.5, { currency: "TRY" })).toBe("12.500,50 TRY");
    expect(fmtAmountTRY("1000", { currency: "USD" })).toBe("1.000,00 USD");
    expect(fmtAmountTRY(450, { currency: null })).toBe("450,00 (PB?)");

    expect(fmtTL(null)).toBe("TUTAR EKSİK");
    expect(fmtTL(0)).toBe("0 TL");

    expect(fmtDateTR(null)).toBe("—");
    expect(fmtDateTR("", { nullLabel: "Bilinmiyor" })).toBe("Bilinmiyor");
    expect(fmtDateTR("2026-11-28")).toBe("28.11.2026");
  });

  it("FinancialDataGrid NULL vs 0,00 TRY hücrelerini ayırır, klavye gezintisini çalıştırır ve Özet/Analist yoğunluğuna uyum sağlar", async () => {
    interface SampleRow {
      id: string;
      counterparty: string;
      dueDate: string | null;
      amount: number | null;
      currency: string;
      auditCode: string | null;
    }

    const sampleRows: SampleRow[] = [
      { id: "r1", counterparty: "Alfa Çelik A.Ş.", dueDate: "2026-11-28", amount: 0, currency: "TRY", auditCode: "AUD-01" },
      { id: "r2", counterparty: "Beta Lojistik Ltd.", dueDate: null, amount: null, currency: "TRY", auditCode: null },
      { id: "r3", counterparty: "Gamma Makine GmbH", dueDate: "2026-12-05", amount: 2400.5, currency: "EUR", auditCode: "AUD-03" },
    ];

    const cols: ColumnDef<SampleRow>[] = [
      { accessorKey: "counterparty", header: "Cari" },
      { accessorKey: "dueDate", header: "Vade", meta: { format: "date", nullLabel: "Bilinmiyor" } as never },
      { accessorKey: "amount", header: "Tutar", meta: { format: "currency", align: "right" } as never },
      { accessorKey: "auditCode", header: "Denetim Kodu", meta: { analystOnly: true } as never },
    ];

    const onActivate = vi.fn();

    render(
      <FinancialDataGrid
        columns={cols}
        data={sampleRows}
        getRowId={(r) => r.id}
        selectable
        onRowActivate={onActivate}
      />,
    );

    const gridRoot = screen.getByTestId("financial-data-grid");
    expect(gridRoot.getAttribute("data-density")).toBe("analyst");

    // Analist modunda tüm 4 veri kolonu + seçim kolonu görünür:
    expect(screen.getByText("Denetim Kodu")).toBeTruthy();
    // 0 tutar -> "0,00 TRY", NULL tutar -> "—", NULL vade -> "Bilinmiyor", EUR tutar -> "2.400,50 EUR"
    expect(screen.getByText("0,00 TRY")).toBeTruthy();
    expect(screen.getByText("28.11.2026")).toBeTruthy();
    expect(screen.getByText("Bilinmiyor")).toBeTruthy();
    expect(screen.getByText("2.400,50 EUR")).toBeTruthy();
    expect(gridRoot.querySelectorAll('[data-null-cell="true"]').length).toBeGreaterThanOrEqual(2);

    // Klavye kaydırma bölgesi (role="region", tabIndex=0) ve ok tuşlarıyla satır gezintisi:
    const viewport = screen.getByRole("region", { name: /Finansal veri tablosu/i });
    expect(viewport.getAttribute("tabIndex")).toBe("0");

    fireEvent.keyDown(viewport, { key: "ArrowDown" });
    fireEvent.keyDown(viewport, { key: "Enter" });
    expect(onActivate).toHaveBeenCalledWith(sampleRows[1]);

    // Özet (executive) yoğunluk moduna geçildiğinde analystOnly kolon gizlenir:
    await act(async () => {
      document.documentElement.dataset.density = "executive";
      await Promise.resolve();
    });
    expect(gridRoot.getAttribute("data-density")).toBe("executive");
    expect(screen.queryByText("Denetim Kodu")).toBeNull();
  });
});

describe("4. Panel, TableShell, EmptyState, ModuleLoading ve PanelSkeleton erişilebilirliği", () => {
  it("semantik başlık bağlarını, klavye kaydırma bölgesini ve aria-busy='true' skeleton durumlarını sağlar", () => {
    const { container } = render(
      <div>
        <Panel title="Hazine Özeti" subtitle="Günlük kasa" analystOnly density="analyst">
          <TableShell label="Hazine kasa tablosu">
            <table>
              <tbody>
                <tr>
                  <td>10.000,00 TRY</td>
                </tr>
              </tbody>
            </table>
          </TableShell>
        </Panel>
        <EmptyState title="Henüz kayıt yok" description="Yeni çalışma kitabı yükleyin." />
        <ModuleLoading kind="table" label="Tablo verisi yükleniyor" />
        <PanelSkeleton title="13 Haftalık Nakit Ufku" rows={3} />
      </div>,
    );

    const panelRegion = screen.getByRole("region", { name: "Hazine Özeti" });
    expect(panelRegion.getAttribute("data-analyst-only")).toBe("true");
    expect(panelRegion.getAttribute("data-density")).toBe("analyst");

    const tableRegion = screen.getByRole("region", { name: "Hazine kasa tablosu" });
    expect(tableRegion.getAttribute("tabIndex")).toBe("0");

    const loadingSection = screen.getByTestId("module-loading");
    expect(loadingSection.getAttribute("aria-busy")).toBe("true");
    expect(loadingSection.textContent).toContain("Tablo verisi yükleniyor");

    const panelSkeleton = screen.getByTestId("panel-skeleton");
    expect(panelSkeleton.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(3);
  });
});

const SAMPLE_CHART_MODEL: ChartModel = {
  title: "13 Haftalık Likidite Projeksiyonu",
  description: "Doğrulanmış nakit hareketleri ve eksik açılış ayrımı",
  sourceLabel: "Nakit Akış Motoru",
  asOf: "2026-11-28",
  timeDirection: "forward",
  summaryMode: "sum",
  unknownCount: 1,
  currencyCode: "TRY",
  availableGranularities: ["month"],
  defaultGranularityByPeriod: { "3m": "month", all: "month" },
  series: [
    {
      id: "net",
      label: "Net hareket",
      tone: "info",
      format: "currency",
      points: [
        { key: "2026-11", label: "Kas 2026", value: 150000, href: "/cashflow/2026-11" },
        { key: "2026-12", label: "Ara 2026", value: 0, href: "/cashflow/2026-12" },
        {
          key: "2027-01",
          label: "Oca 2027",
          value: null,
          meta: { unknownAmountCount: 1 },
        },
      ],
    },
  ],
};

describe("5. Grafik Erişilebilirliği — sr-only eşdeğer tablolar, NULL != 0 ayrımı ve klavye gezintisi", () => {
  it("AnalyticsChart role='region', sr-only eşdeğer veri tablosu (toplam/min/maks/eksik NULL) ve klavye ok tuşu gezintisi sunar", () => {
    const { container } = render(
      <AnalyticsChart model={SAMPLE_CHART_MODEL} kind="line" defaultPeriod="all" />,
    );

    const chartRegion = screen.getByRole("region", { name: "13 Haftalık Likidite Projeksiyonu" });
    expect(chartRegion).toBeTruthy();

    // Kapalı <details> açılmadan da ekran okuyucunun erişebildiği sr-only eşdeğer tablo mevcut olmalı:
    const srOnlyTable = container.querySelector("table.sr-only") as HTMLTableElement | null;
    expect(srOnlyTable).not.toBeNull();
    expect(srOnlyTable!.textContent).toContain("Kas 2026");
    expect(srOnlyTable!.textContent).toContain("150.000 TL");
    // 0 değeri "0 TL" olarak gösterilirken NULL değer kesinlikle "0 TL" değil "TUTAR EKSİK" olarak ayrılır:
    expect(srOnlyTable!.textContent).toContain("0 TL");
    expect(srOnlyTable!.textContent).toContain("TUTAR EKSİK · tutar eksik");
    expect(srOnlyTable!.querySelectorAll('[data-null-point="true"]')).toHaveLength(1);
    // Seri özeti (Bilinen Toplam = 150.000 TL, Min = 0 TL, Maks = 150.000 TL, Eksik NULL = 1):
    expect(srOnlyTable!.textContent).toContain("Bilinen Toplam: 150.000 TL");
    expect(srOnlyTable!.textContent).toContain("Min: 0 TL");
    expect(srOnlyTable!.textContent).toContain("Maks: 150.000 TL");
    expect(srOnlyTable!.textContent).toContain("Eksik (NULL): 1");

    // Klavye ok tuşlarıyla SVG odak noktasında dönemler arası gezinme ve Enter ile drill-down:
    const svg = container.querySelector("svg[role='img']") as SVGSVGElement;
    expect(svg.getAttribute("tabindex")).toBe("0");

    fireEvent.keyDown(svg, { key: "ArrowRight" });
    expect(chartRegion.textContent).toContain("Kas 2026");
    fireEvent.keyDown(svg, { key: "Enter" });
    expect(pushMock).toHaveBeenCalledWith("/cashflow/2026-11");

    // Eksik veri noktasına (Oca 2027) klavyeyle gelindiğinde "TUTAR EKSİK" okunur:
    fireEvent.keyDown(svg, { key: "End" });
    expect(chartRegion.textContent).toContain("Oca 2027");
    expect(chartRegion.textContent).toContain("TUTAR EKSİK");
  });

  it("ChartShell, OverviewCashChart, WaterfallChart, HeatmapChart ve TreemapChart sr-only veri tablosu ve klavye erişimi sunar", () => {
    const bundle: OverviewCurrencyChartBundle = {
      pressureChart: SAMPLE_CHART_MODEL,
      balanceChart: { ...SAMPLE_CHART_MODEL, title: "13H Kümülatif Kasa Ufku Grafiği", summaryMode: "endpoint" },
    };
    const chartsByCurrency: Record<OverviewChartCurrency, OverviewCurrencyChartBundle> = {
      CONSOLIDATED: bundle,
      TRY: bundle,
      USD: bundle,
      EUR: bundle,
    };

    const wf = waterfallModel({
      title: "Nakit Köprüsü Şelalesi",
      description: "Açılış -> Tahsilat -> Ödeme -> Kapanış",
      format: "currency",
      asOf: "2026-11-28",
      sourceLabel: "13H Motoru",
      unknownCount: 2,
      steps: [
        { key: "open", label: "Açılış", value: 200000, kind: "start" },
        { key: "in", label: "Tahsilat", value: 80000, kind: "increase" },
        { key: "out", label: "Ödemeler", value: -50000, kind: "decrease" },
        { key: "close", label: "Kapanış", value: 230000, kind: "end" },
      ],
    });

    const hm = heatmapModel({
      title: "Alacak Yaşlandırma Matrisi",
      description: "Cari × Vade Dilimi",
      format: "currency",
      asOf: "2026-11-28",
      sourceLabel: "Fatura Defteri",
      rows: [{ key: "c1", label: "Alfa A.Ş." }],
      columns: [
        { key: "0-30", label: "0-30 Gün" },
        { key: "90+", label: "90+ Gün" },
      ],
      values: [
        { rowKey: "c1", columnKey: "0-30", value: 45000 },
        { rowKey: "c1", columnKey: "90+", value: null },
      ],
    });

    const tm = treemapModel({
      title: "Gider Yoğunlaşma Haritası",
      description: "Kategori payları",
      format: "currency",
      asOf: "2026-11-28",
      sourceLabel: "Yönetim Defteri",
      items: [
        { key: "raw", label: "Hammadde", value: 75000, tone: "negative" },
        { key: "energy", label: "Enerji", value: 25000, tone: "warning" },
        { key: "unknown", label: "Eksik Kalem", value: null, tone: "neutral" },
      ],
    });

    const { container } = render(
      <div>
        <ChartShell
          title="Senaryo Karşılaştırma Özeti"
          summary="Baz kasa 200.000 TRY, senaryo 180.000 TRY."
          rows={[
            { period: "H1", value: 200000, currency: "TRY" },
            { period: "H2", value: 0, currency: "TRY" },
            { period: "H3", value: null, currency: "TRY" },
          ]}
        >
          <div>iç grafik</div>
        </ChartShell>
        <OverviewCashChart chartsByCurrency={chartsByCurrency} fxRateSummary="USD 34,50 · EUR 37,20" />
        <WaterfallChart model={wf} exportKey="cash-bridge" />
        <HeatmapChart model={hm} exportKey="ar-ageing" />
        <TreemapChart model={tm} exportKey="cost-pareto" />
      </div>,
    );

    expect(screen.getByRole("region", { name: "Senaryo Karşılaştırma Özeti" })).toBeTruthy();
    expect(screen.getByRole("region", { name: /Ana Ekran Nakit ve Vade Grafiği/i })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Nakit Köprüsü Şelalesi" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Alacak Yaşlandırma Matrisi" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Gider Yoğunlaşma Haritası" })).toBeTruthy();

    const srTables = Array.from(container.querySelectorAll("table.sr-only"));
    // ChartShell (1) + OverviewCashChart->AnalyticsChart (1) + Waterfall (1) + Heatmap (1) + Treemap (1) = 5 sr-only tablo:
    expect(srTables.length).toBe(5);
    expect(srTables[0].textContent).toContain("0,00 TRY");
    expect(srTables[0].textContent).toContain("TUTAR EKSİK (Bilinmiyor)");
    expect(srTables[2].textContent).toContain("Eksik (NULL): 2 kayıt (sıfır kabul edilmedi)");
    expect(srTables[3].textContent).toContain("TUTAR EKSİK");

    // Waterfall klavye gezintisi durum kartını günceller:
    const wfSvg = screen.getByRole("img", { name: "Nakit Köprüsü Şelalesi şelale grafiği" });
    fireEvent.keyDown(wfSvg, { key: "ArrowRight" });
    expect(screen.getByText(/Açılış Bakiyesi/)).toBeTruthy();

    // OverviewCashChart içindeki tüm görünür etkileşimli kontrollerin manifest.ts kurallarıyla %100 eşleşmesi:
    const overviewRegion = screen.getByRole("region", { name: /Ana Ekran Nakit ve Vade Grafiği/i });
    const interactiveControls = Array.from(
      overviewRegion.querySelectorAll("button, a[href], summary"),
    );
    expect(interactiveControls.length).toBeGreaterThan(5);
    for (const node of interactiveControls) {
      const label = (node.textContent ?? "").replace(/\s+/g, " ").trim() || node.getAttribute("aria-label") || "";
      const matched = ruleFor({
        route: "/",
        label,
        tag: node.tagName.toLowerCase(),
        href: node.getAttribute("href"),
      });
      expect(matched, `Kontrol manifest eşleşmesi kırıldı: <${node.tagName.toLowerCase()}> "${label}"`).not.toBeNull();
    }
  });
});
