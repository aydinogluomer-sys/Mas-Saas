import Link from "@/components/ui/app-link";
import { ConcentrationBars } from "@/components/cashflow/charts";
import { Badge } from "@/components/ui/badge";
import { Panel, fmtTL } from "@/components/ui/panel";
import { KpiCard, PageHeader } from "@/components/ui/shell";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { getPool } from "@/lib/db";
import { decimal, moneyOrNull, round2 } from "@/lib/money";
import { formatMoney } from "@/lib/money-format";
import { concentration } from "@/lib/radar/rules";
import { istanbulDateISO } from "@/lib/reports/rules";

export const dynamic = "force-dynamic";

interface ConcentrationSourceRow {
  key: string | null;
  currency: string | null;
  native_amount: string | number | null;
  fx_rate: string | number | null;
}

function partitionConcentrationRows(rows: ConcentrationSourceRow[]): {
  tryItems: Array<{ key: string | null; amount: number | null }>;
  unconvertedByCurrency: Array<{ currency: string; totalNative: number; rowCount: number }>;
  missingFxCurrencies: string[];
} {
  const tryItems: Array<{ key: string | null; amount: number | null }> = [];
  const unconvertedMap = new Map<string, { sum: ReturnType<typeof decimal>; count: number }>();

  for (const r of rows) {
    const ccy = (r.currency ?? "TRY").trim().toUpperCase() || "TRY";
    const native = moneyOrNull(r.native_amount);
    if (native === null) {
      if (ccy === "TRY") {
        tryItems.push({ key: r.key, amount: null });
      }
      continue;
    }
    if (ccy === "TRY") {
      tryItems.push({ key: r.key, amount: native });
      continue;
    }
    const rateNum = r.fx_rate != null ? Number(r.fx_rate) : NaN;
    if (Number.isFinite(rateNum) && rateNum > 0) {
      const converted = round2(decimal(native).times(decimal(String(r.fx_rate))));
      tryItems.push({ key: r.key, amount: converted });
    } else {
      const cur = unconvertedMap.get(ccy) ?? { sum: decimal(0), count: 0 };
      cur.sum = cur.sum.plus(decimal(native).abs());
      cur.count += 1;
      unconvertedMap.set(ccy, cur);
    }
  }

  const unconvertedByCurrency = [...unconvertedMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, v]) => ({
      currency,
      totalNative: round2(v.sum),
      rowCount: v.count,
    }));

  return {
    tryItems,
    unconvertedByCurrency,
    missingFxCurrencies: unconvertedByCurrency.map((u) => u.currency),
  };
}

const LATEST_FX_CTE = `with latest_fx as (
  select distinct on (base_currency) base_currency, rate::text as rate
    from public.fx_rate_snapshots
   where quote_currency = 'TRY'
     and rate > 0
     and rate_date <= $1::date
   order by base_currency, rate_date desc, fetched_at desc
)`;

export default async function CashflowConcentration() {
  const denied = await requireRouteAccess("/cashflow/concentration");
  if (denied) return denied;

  const pool = getPool();
  const todayISO = istanbulDateISO();

  const [liveIncomeRes, liveVendorRes] = await Promise.all([
    pool.query<ConcentrationSourceRow>(
      `${LATEST_FX_CTE}
       select coalesce(p.name, 'Bilinmeyen Müşteri') as key,
              coalesce(inv.currency, 'TRY') as currency,
              inv.net_amount::numeric(14,2)::text as native_amount,
              fx.rate as fx_rate
         from public.invoices inv
         left join public.parties p on p.id = inv.party_id
         left join latest_fx fx on fx.base_currency = inv.currency
        where inv.direction = 'sales'
          and inv.status not in ('cancelled', 'draft')
          and inv.archived_at is null
       union all
       select coalesce(bt.counterparty_name_raw, bt.description, 'Eşleşmemiş Banka Girişi') as key,
              coalesce(ca.currency, 'TRY') as currency,
              bt.amount::numeric(14,2)::text as native_amount,
              fx.rate as fx_rate
         from public.bank_transactions bt
         join public.cash_accounts ca on ca.id = bt.bank_account_id
         left join latest_fx fx on fx.base_currency = ca.currency
        where bt.amount > 0
          and bt.status = 'unmatched'
          and coalesce(bt.transaction_kind, '') <> 'own_transfer'`,
      [todayISO],
    ),
    pool.query<ConcentrationSourceRow>(
      `${LATEST_FX_CTE}
       select coalesce(p.name, 'Bilinmeyen Tedarikçi') as key,
              coalesce(inv.currency, 'TRY') as currency,
              inv.net_amount::numeric(14,2)::text as native_amount,
              fx.rate as fx_rate
         from public.invoices inv
         left join public.parties p on p.id = inv.party_id
         left join latest_fx fx on fx.base_currency = inv.currency
        where inv.direction = 'purchase'
          and inv.status not in ('cancelled', 'draft')
          and inv.archived_at is null
       union all
       select coalesce(bt.counterparty_name_raw, bt.description, 'Eşleşmemiş Banka Çıkışı') as key,
              coalesce(ca.currency, 'TRY') as currency,
              abs(bt.amount)::numeric(14,2)::text as native_amount,
              fx.rate as fx_rate
         from public.bank_transactions bt
         join public.cash_accounts ca on ca.id = bt.bank_account_id
         left join latest_fx fx on fx.base_currency = ca.currency
        where bt.amount < 0
          and bt.status = 'unmatched'
          and coalesce(bt.transaction_kind, '') <> 'own_transfer'`,
      [todayISO],
    ),
  ]);

  let rawIncomeRows = liveIncomeRes.rows;
  let rawVendorRows = liveVendorRes.rows;
  let sourceMode = "Canlı Faturalar + Eşleşmemiş Banka Hareketleri (KDV Hariç, TCMB Konsolide TRY)";

  if (rawIncomeRows.length === 0 && rawVendorRows.length === 0) {
    const [fallbackInc, fallbackVen] = await Promise.all([
      pool.query<ConcentrationSourceRow>(
        `${LATEST_FX_CTE}
         select coalesce(p.name, cl.label) as key,
                coalesce(cl.currency, 'TRY') as currency,
                cl.amount::text as native_amount,
                fx.rate as fx_rate
           from public.cashflow_lines cl
           left join public.parties p on p.id = cl.party_id
           left join latest_fx fx on fx.base_currency = coalesce(cl.currency, 'TRY')
          where cl.line_type = 'customer_income'`,
        [todayISO],
      ),
      pool.query<ConcentrationSourceRow>(
        `${LATEST_FX_CTE}
         select coalesce(p.name, cl.label) as key,
                coalesce(cl.currency, 'TRY') as currency,
                cl.amount::text as native_amount,
                fx.rate as fx_rate
           from public.cashflow_lines cl
           left join public.parties p on p.id = cl.party_id
           left join latest_fx fx on fx.base_currency = coalesce(cl.currency, 'TRY')
          where cl.line_type = 'vendor_payment'`,
        [todayISO],
      ),
    ]);
    rawIncomeRows = fallbackInc.rows;
    rawVendorRows = fallbackVen.rows;
    sourceMode = "Tarihsel Nakit Akış Satırları (Canlı fatura/banka kaydı bulunamadığında yedek)";
  }

  const incomePartitioned = partitionConcentrationRows(rawIncomeRows);
  const vendorPartitioned = partitionConcentrationRows(rawVendorRows);
  const missingFxSet = new Set([
    ...incomePartitioned.missingFxCurrencies,
    ...vendorPartitioned.missingFxCurrencies,
  ]);
  const missingFxCurrencies = [...missingFxSet].sort();
  const scopeComplete = missingFxCurrencies.length === 0;

  const income = concentration(incomePartitioned.tryItems);
  const vendor = concentration(vendorPartitioned.tryItems);
  const topCustomer = income.entries[0] ?? null;
  const topVendor = vendor.entries[0] ?? null;
  const hasCritical = income.entries.some((e) => e.flagged) || vendor.entries.some((e) => e.flagged);

  return (
    <>
      <PageHeader
        title="Nakit ve Cari Yoğunlaşma Analizi"
        subtitle="Müşteri gelirlerinin ve tedarikçi harcamalarının tekil karşı taraf bağımlılık riski (%25 izleme, %40 kritik eşik)"
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="blue">{sourceMode}</Badge>
            {!scopeComplete && (
              <Badge tone="amber">
                Kapsam Eksik (G06): {missingFxCurrencies.join(", ")} kuru yok
              </Badge>
            )}
            <Badge tone={hasCritical ? "amber" : "green"} dot>
              {hasCritical ? "Kritik yoğunlaşma tespit edildi" : "Dengeli dağılım"}
            </Badge>
          </div>
        }
      />

      {!scopeComplete && (
        <div
          role="alert"
          className="rounded border border-warn/50 bg-surface-2 px-3 py-2 text-xs text-warn"
        >
          <span className="font-semibold">
            G06 &amp; DEC-F04-02 Çoklu Para Birimi Kalkanı:
          </span>{" "}
          {missingFxCurrencies.join(", ")} için `{todayISO}` veya öncesine ait onaylı TCMB kuru bulunmadığından
          döviz kalemleri asla `1:1` TRY toplamına katılmamıştır (birleşik TRY kapsamı eksik).
          {incomePartitioned.unconvertedByCurrency.length > 0 && (
            <span className="ml-1 font-mono">
              Müşteri döviz kovaları:{" "}
              {incomePartitioned.unconvertedByCurrency
                .map((u) => `${formatMoney(u.totalNative, u.currency)} (${u.rowCount} kayıt)`)
                .join(", ")}
              .
            </span>
          )}
          {vendorPartitioned.unconvertedByCurrency.length > 0 && (
            <span className="ml-1 font-mono">
              Tedarikçi döviz kovaları:{" "}
              {vendorPartitioned.unconvertedByCurrency
                .map((u) => `${formatMoney(u.totalNative, u.currency)} (${u.rowCount} kayıt)`)
                .join(", ")}
              .
            </span>
          )}{" "}
          <Link href="/finance/fx" className="underline underline-offset-2">
            Kur girin →
          </Link>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <KpiCard label="Toplam Müşteri Hacmi" value={fmtTL(income.knownTotal)} tone="info" />
        <KpiCard
          label="En Büyük Müşteri Payı"
          value={topCustomer ? `%${(topCustomer.ratio * 100).toFixed(1)}` : "—"}
          note={topCustomer ? topCustomer.key : "Kayıt yok"}
          tone={topCustomer?.flagged ? "neg" : "pos"}
        />
        <KpiCard label="Toplam Tedarikçi Hacmi" value={fmtTL(vendor.knownTotal)} tone="neutral" />
        <KpiCard
          label="En Büyük Tedarikçi Payı"
          value={topVendor ? `%${(topVendor.ratio * 100).toFixed(1)}` : "—"}
          note={topVendor ? topVendor.key : "Kayıt yok"}
          tone={topVendor?.flagged ? "neg" : "pos"}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="MÜŞTERİ GELİR YOĞUNLAŞMASI"
          subtitle="KDV hariç satış faturaları ve eşleşmemiş banka tahsilatları (virmanlar hariç)"
          right={
            <Link href="/finance/receivables" className="text-xs underline" style={{ color: "var(--accent)" }}>
              Alacaklar →
            </Link>
          }
        >
          <ConcentrationBars entries={income.entries} unknownCount={income.unknownCount} />
        </Panel>
        <Panel
          title="TEDARİKÇİ GİDER YOĞUNLAŞMASI"
          subtitle="KDV hariç alış faturaları ve eşleşmemiş banka ödemeleri (virmanlar hariç)"
          right={
            <Link href="/finance/invoices" className="text-xs underline" style={{ color: "var(--accent)" }}>
              Faturalar →
            </Link>
          }
        >
          <ConcentrationBars entries={vendor.entries} unknownCount={vendor.unknownCount} />
        </Panel>
      </div>
    </>
  );
}
