import { getRequestUser } from "@/lib/auth";
import { can, ROLE_LABEL } from "@/lib/authz/matrix";
import { requireRouteAccess } from "@/lib/authz/route-guard";
import { ReconciliationTable, type ReconRow } from "@/components/data/reconciliation-table";
import { Badge } from "@/components/ui/badge";
import { Panel, fmtTL } from "@/components/ui/panel";
import { EmptyState, KeyStat, PageHeader, TableShell } from "@/components/ui/shell";
import { loadDataQualityCenter } from "@/lib/data-quality/engine";
import { getPool } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import {
  FOUR_WAY_ROUNDING_TOLERANCE_TRY,
  loadFourWaySubledgerHealth,
} from "@/lib/reconciliation/four-way-health";
import {
  RECONCILIATION_GOVERNANCE_RULES,
  RECONCILIATION_SCOPES,
  RECONCILIATION_SCOPE_LABEL,
  SIGN_OFF_ALLOWED_ROLES,
  canSignOffReconciliation,
  listReconciliationSignoffs,
  listReconciliationTasks,
} from "@/lib/reconciliation/signoffs";
import {
  createReconciliationTaskAction,
  signOffReconciliationAction,
} from "./actions";

export const dynamic = "force-dynamic";

const TASK_STATUS_LABEL: Record<string, string> = {
  open: "Açık",
  in_progress: "İnceleniyor",
  blocked: "Engelli",
  done: "Çözüldü",
  cancelled: "İptal",
};

export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string; result?: string }>;
}) {
  const denied = await requireRouteAccess("/data/reconciliation");
  if (denied) return denied;
  const sp = (await searchParams) ?? {};
  const session = await getRequestUser();
  const canSign = session ? canSignOffReconciliation(session.role) : false;
  const canTask = session ? can(session.role, "action_items", "insert") : false;

  const pool = getPool();
  const [d, signoffs, treasuryRecon, fourWay, reconTasks] = await Promise.all([
    loadDataQualityCenter(pool),
    listReconciliationSignoffs(pool, 30),
    pool.query(
      `select to_char(month_start, 'YYYY-MM') as month_ym,
              cashflow_closing,
              treasury_closing,
              difference,
              reconciliation_status
         from public.treasury_cashflow_reconciliation
        order by month_start desc
        limit 24`,
    ),
    loadFourWaySubledgerHealth(pool),
    listReconciliationTasks(pool, 25),
  ]);

  const rows: ReconRow[] = d.cashflowReconciliation.map((r) => ({
    month: r.month_start.slice(0, 7),
    app_opening: r.app_opening,
    source_opening: r.source_opening,
    app_closing: r.app_closing,
    source_closing: r.source_closing,
  }));

  const divergentMonths = treasuryRecon.rows.filter((r) => r.reconciliation_status === "divergent");
  const currentYm = new Date().toISOString().slice(0, 7);
  const liveBlockingCount =
    fourWay.divergentCount +
    fourWay.unknownCount +
    fourWay.failedCount +
    fourWay.fxSummary.fxUnknownOpeningCount +
    (fourWay.fxSummary.provisionalFxEntryCount > 0 ? 1 : 0);
  const hasAnyIssue = divergentMonths.length > 0 || liveBlockingCount > 0;
  const signOffAllowedLabel = SIGN_OFF_ALLOWED_ROLES.map((r) => ROLE_LABEL[r]).join(" · ");

  return (
    <>
      <PageHeader
        title="Mutabakat ve Dönem İmzalama"
        subtitle="4 yönlü TDHP alt-defter mutabakatı (banka ↔ 100/102, cari ↔ 120/320, çek ↔ 101/103/121/321, kredi ↔ 300/400), yabancı para (FX) ayrıştırması ve değiştirilemez (append-only) dönem imzası"
        meta={
          <Badge tone={hasAnyIssue ? "amber" : "green"} dot>
            {hasAnyIssue
              ? `${divergentMonths.length} ay / ${liveBlockingCount} canlı kontrol fark veya engel içeriyor`
              : fourWay.withinRoundingCount > 0
                ? `4 yönlü mutabakat temiz (${fourWay.withinRoundingCount} kalem ±${formatMoney(FOUR_WAY_ROUNDING_TOLERANCE_TRY)} TRY toleransında)`
                : "4 yönlü mutabakat temiz"}
          </Badge>
        }
      />

      {sp.error ? (
        <div className="mb-3 rounded border border-neg/40 bg-neg/10 px-3 py-2 text-xs text-neg">{sp.error}</div>
      ) : null}
      {sp.result ? (
        <div className="mb-3 rounded border border-pos/40 bg-pos/10 px-3 py-2 text-xs text-pos">
          İşlem tamamlandı: {sp.result}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <KeyStat
          label="4 Yönlü TDHP Uyum"
          value={`${fourWay.alignedCount} / ${fourWay.pillars.length}`}
          sub={
            fourWay.withinRoundingCount > 0
              ? `${fourWay.withinRoundingCount} kalem ±${formatMoney(FOUR_WAY_ROUNDING_TOLERANCE_TRY)} TRY yuvarlama bandında`
              : `Tolerans: ±${formatMoney(FOUR_WAY_ROUNDING_TOLERANCE_TRY)} TRY (Bayrakla, Asla Ezme)`
          }
          tone={liveBlockingCount > 0 ? "warn" : "pos"}
        />
        <KeyStat
          label="Yabancı Para (FX) Defter İzleme"
          value={
            fourWay.fxSummary.activeCurrencies.length > 0
              ? fourWay.fxSummary.activeCurrencies.join(" · ")
              : "Yalnız TRY"
          }
          sub={
            fourWay.fxSummary.activeCurrencies.length > 0
              ? `FX defter neti: ${fmtTL(fourWay.fxSummary.totalFxGlBookTry)}${
                  fourWay.fxSummary.provisionalFxEntryCount > 0
                    ? ` · ${fourWay.fxSummary.provisionalFxEntryCount} geçici kur`
                    : ""
                }`
              : "DEC-F04-02 · VUK 280 ayrışık"
          }
          tone={
            fourWay.fxSummary.fxUnknownOpeningCount > 0 ||
            fourWay.fxSummary.provisionalFxEntryCount > 0
              ? "warn"
              : "info"
          }
        />
        <KeyStat
          label="Hazine ↔ Nakit Akışı Farklı Ay"
          value={divergentMonths.length}
          tone={divergentMonths.length > 0 ? "warn" : "pos"}
        />
        <KeyStat
          label="Kayıtlı Dönem İmzası"
          value={signoffs.length}
          sub={`Açık takip görevi: ${reconTasks.filter((t) => t.status !== "done" && t.status !== "cancelled").length}`}
          tone="info"
        />
      </div>

      <Panel
        title="EŞLEŞME KURALLARI, TOLERANS VE ONAY SINIRLARI"
        subtitle="Kaynak ↔ Banka ↔ Alt-Defter ↔ Yönetim Defteri mutabakat sözleşmesi (F4.4)"
      >
        <div className="grid gap-2 text-xs text-tone-2 md:grid-cols-3">
          <div className="rounded border border-line bg-surface-2 p-2.5">
            <div className="font-semibold text-tone-1">1. Eşleşme ve Döviz Ayrıştırma Kuralı</div>
            <p className="mt-1 leading-relaxed">
              Saf TRY alt-defter bakiyeleri (F3.3 tevkifat/kısmi tahsilat formülü ve F3.5 kısmi kredi
              anapara dilimi dahil) yalnız saf TRY TDHP yevmiye satırlarıyla karşılaştırılır.{" "}
              <span className="font-mono">USD/EUR</span> kayıtları ve{" "}
              <span className="font-mono">VUK 280 (646/656)</span> değerleme fişleri sahte fark üretmeden
              ayrı FX sütununda izlenir; eksik TCMB kuru asla sıfır yazılmaz (<span className="font-mono">G06</span>).
            </p>
          </div>
          <div className="rounded border border-line bg-surface-2 p-2.5">
            <div className="font-semibold text-tone-1">
              2. Yuvarlama Toleransı (±{formatMoney(FOUR_WAY_ROUNDING_TOLERANCE_TRY)} TRY · Flag, Never Mutate)
            </div>
            <p className="mt-1 leading-relaxed">
              Kuruş yuvarlamasından kaynaklanan{" "}
              <span className="font-mono">
                0,00 &lt; |fark| ≤ {formatMoney(FOUR_WAY_ROUNDING_TOLERANCE_TRY)} TRY
              </span>{" "}
              sapmalar maddi fark sayılmaz; ancak defter veya fark tutarı kesinlikle{" "}
              <span className="font-mono">0,00 TRY</span> olarak ezilmez ve tabloda{" "}
              <strong>Yuvarlama Toleransı</strong> rozetiyle şeffaf gösterilir.
            </p>
          </div>
          <div className="rounded border border-line bg-surface-2 p-2.5">
            <div className="font-semibold text-tone-1">3. Dönem İmzası ve Rol Sınırları</div>
            <p className="mt-1 leading-relaxed">
              İmza yetkisi yalnız <strong>{signOffAllowedLabel}</strong> rollerindedir (İzleyici ve
              Finans Operatörü imzalayamaz). {RECONCILIATION_GOVERNANCE_RULES.cleanSignOffRule}
            </p>
          </div>
        </div>
      </Panel>

      <Panel
        title="CANLI 4 YÖNLÜ ALT-DEFTER ↔ TDHP YÖNETİM DEFTERİ MUTABAKATI"
        subtitle="Banka (100/102), Cari Faturalar (120/320), Çek Portföyü (101/103/121/321) ve Banka Kredileri (300/400) çapraz sağlaması"
      >
        <TableShell>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-line text-left font-mono text-[10px] uppercase tracking-wider text-tone-3">
                <th className="py-1.5 pr-2">Alt-Defter &amp; Kural</th>
                <th className="py-1.5 pr-2">TDHP</th>
                <th className="py-1.5 pr-2 text-right">Alt-Defter (Saf TRY)</th>
                <th className="py-1.5 pr-2 text-right">Yönetim Defteri (Saf TRY)</th>
                <th className="py-1.5 pr-2 text-right">FX Defter (TRY)</th>
                <th className="py-1.5 pr-2 text-right">Fark (TRY)</th>
                <th className="py-1.5 pr-2">Sorumlu</th>
                <th className="py-1.5 pr-2">Durum</th>
                <th className="py-1.5 text-right">Aksiyon</th>
              </tr>
            </thead>
            <tbody>
              {fourWay.pillars.map((p) => (
                <tr key={p.key} className="border-b border-line-faint align-top">
                  <td className="py-2 pr-2">
                    <div className="font-medium text-tone-1">{p.title}</div>
                    <div className="text-[11px] text-tone-3">{p.detail}</div>
                    <div className="mt-0.5 text-[10px] text-tone-3">Kural: {p.matchingRuleSummary}</div>
                    {p.fxBuckets.length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {p.fxBuckets.map((b) => (
                          <span
                            key={`${p.key}-${b.currency}`}
                            className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-tone-2"
                          >
                            {b.currency}: alt{" "}
                            {b.subledgerNative == null ? "FIN-03" : formatMoney(b.subledgerNative)} / GL{" "}
                            {formatMoney(b.glNative)} ({fmtTL(b.glBookTry)})
                            {b.spotRateTry == null ? " · Kur Yok (G06)" : ` · kur ${b.spotRateTry.toFixed(4)}`}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </td>
                  <td className="py-2 pr-2 font-mono text-tone-2">{p.tdhpCodes}</td>
                  <td className="py-2 pr-2 text-right font-mono tabular-nums">{fmtTL(p.subledgerTry)}</td>
                  <td className="py-2 pr-2 text-right font-mono tabular-nums">{fmtTL(p.glLedgerTry)}</td>
                  <td className="py-2 pr-2 text-right font-mono tabular-nums text-tone-2">
                    {p.fxBuckets.length > 0 || (p.fxGlBookTry != null && Math.abs(p.fxGlBookTry) >= 0.005)
                      ? fmtTL(p.fxGlBookTry)
                      : "—"}
                  </td>
                  <td
                    className={`py-2 pr-2 text-right font-mono font-semibold tabular-nums ${
                      p.withinRoundingTolerance
                        ? "text-tone-1"
                        : p.aligned
                          ? "text-pos"
                          : "text-warn"
                    }`}
                  >
                    {fmtTL(p.deltaTry)}
                  </td>
                  <td className="py-2 pr-2 text-[11px] text-tone-2">{p.responsibleOwner}</td>
                  <td className="py-2 pr-2">
                    <Badge
                      tone={
                        p.withinRoundingTolerance
                          ? "blue"
                          : p.aligned
                            ? "green"
                            : p.status === "query_failed"
                              ? "red"
                              : "amber"
                      }
                    >
                      {p.withinRoundingTolerance
                        ? `Yuvarlama Toleransı (±${formatMoney(p.roundingToleranceTry)} TRY)`
                        : p.aligned
                          ? "Mutabık"
                          : p.status === "query_failed"
                            ? "Sorgu Hatası"
                            : p.status === "unknown_opening_balance" ||
                                p.subledgerTry == null ||
                                p.glLedgerTry == null
                              ? "Bilinmiyor · FIN-03"
                              : "Fark Var"}
                    </Badge>
                  </td>
                  <td className="py-2 text-right">
                    {canTask && !p.aligned ? (
                      <form action={createReconciliationTaskAction} className="inline">
                        <input type="hidden" name="returnTo" value="/data/reconciliation" />
                        <input type="hidden" name="title" value={`${p.title} (${p.tdhpCodes}) mutabakat farkı`} />
                        <input type="hidden" name="severity" value="high" />
                        <input type="hidden" name="owner" value={p.responsibleOwner} />
                        <input type="hidden" name="relatedEntityTable" value={p.key} />
                        <input
                          type="hidden"
                          name="note"
                          value={`Kaynak: ${p.title} (${p.tdhpCodes}) · Fark: ${fmtTL(p.deltaTry)} · ${p.detail}`}
                        />
                        <button className="button-ghost px-2 py-0.5 text-xs">Görev üret</button>
                      </form>
                    ) : (
                      <span className="text-tone-3">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableShell>
      </Panel>

      {canSign || canTask ? (
        <Panel
          title="DÖNEM MUTABAKAT İMZALAMA VE GÖREV ÜRETİMİ"
          subtitle="imzalanan mutabakat kayıtları kanıt (evidence) sınıfındadır; sonradan değiştirilemez veya silinemez"
        >
          <div className="grid gap-3 lg:grid-cols-2">
            {canSign ? (
              <form
                action={signOffReconciliationAction}
                className="grid grid-cols-2 gap-2 rounded border border-line bg-surface-2 p-3 text-xs"
              >
                <div className="col-span-2 font-medium text-tone-1">Dönem Mutabakatını İmzala</div>
                <input
                  name="periodMonth"
                  type="month"
                  defaultValue={currentYm}
                  required
                  className="field-control px-2 py-1.5 text-xs"
                />
                <select name="scope" className="field-control px-2 py-1.5 text-xs">
                  {RECONCILIATION_SCOPES.map((s) => (
                    <option key={s} value={s}>{RECONCILIATION_SCOPE_LABEL[s]}</option>
                  ))}
                </select>
                <select name="status" className="field-control px-2 py-1.5 text-xs">
                  <option value="signed_clean">Temiz imzalandı (0 fark)</option>
                  <option value="signed_with_exceptions">İstisnalı imzalandı (fark gerekçeli)</option>
                </select>
                <input
                  name="openExceptionCount"
                  type="number"
                  min={0}
                  defaultValue={divergentMonths.length + liveBlockingCount}
                  className="field-control px-2 py-1.5 font-mono text-xs tabular-nums"
                  placeholder="Açık fark adedi"
                />
                <input
                  name="notes"
                  placeholder="Mutabakat notu / istisna gerekçesi"
                  className="field-control col-span-2 px-2 py-1.5 text-xs"
                />
                <button className="button-primary col-span-2 px-3 py-1.5 text-xs font-medium">
                  Mutabakatı imzala
                </button>
              </form>
            ) : (
              <div className="rounded border border-line bg-surface-2 p-3 text-xs text-tone-2">
                <div className="font-medium text-tone-1">Dönem İmza Sınırı (İkinci Göz Onayı)</div>
                <p className="mt-1 leading-relaxed">
                  Aktif rolünüz (<strong>{session ? ROLE_LABEL[session.role] : "—"}</strong>) farklardan
                  takip görevi üretebilir ancak dönem mutabakat imzası (append-only kanıt) yalnız{" "}
                  <strong>{signOffAllowedLabel}</strong> rolleri tarafından atılabilir.
                </p>
              </div>
            )}

            {canTask ? (
              <form
                action={createReconciliationTaskAction}
                className="grid grid-cols-2 gap-2 rounded border border-line bg-surface-2 p-3 text-xs"
              >
                <input type="hidden" name="returnTo" value="/data/reconciliation" />
                <div className="col-span-2 font-medium text-tone-1">Mutabakat Farkından Takip Görevi Oluştur</div>
                <input
                  name="title"
                  required
                  placeholder={`Ör. ${currentYm} banka kapanış farkı incelemesi`}
                  className="field-control col-span-2 px-2 py-1.5 text-xs"
                />
                <select name="severity" className="field-control px-2 py-1.5 text-xs">
                  <option value="high">Yüksek öncelik</option>
                  <option value="critical">Kritik</option>
                  <option value="medium">Normal</option>
                </select>
                <input
                  name="owner"
                  placeholder="Sorumlu (ör. SMMM / Hazine Sorumlusu)"
                  className="field-control px-2 py-1.5 text-xs"
                />
                <input
                  name="note"
                  placeholder="Fark tutarı / kaynak / çözüm kanıtı"
                  className="field-control col-span-2 px-2 py-1.5 text-xs"
                />
                <button className="button-accent col-span-2 px-3 py-1.5 text-xs font-medium">
                  Aksiyon görevi aç
                </button>
              </form>
            ) : null}
          </div>
        </Panel>
      ) : null}

      <Panel
        title="MUTABAKAT FARK GÖREVLERİ (KAYNAK · SORUMLU · ÇÖZÜM KANITI)"
        subtitle="Alt-defter, hazine veya yasal mizan farklarından üretilen aksiyon kayıtları ve çözüm kanıtları"
      >
        {reconTasks.length === 0 ? (
          <EmptyState>Henüz mutabakat farkından açılmış takip görevi bulunmuyor.</EmptyState>
        ) : (
          <TableShell>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left font-mono text-[10px] uppercase tracking-wider text-tone-3">
                  <th className="py-1.5 pr-2">Görev Başlığı</th>
                  <th className="py-1.5 pr-2">Kaynak</th>
                  <th className="py-1.5 pr-2">Sorumlu</th>
                  <th className="py-1.5 pr-2">Öncelik</th>
                  <th className="py-1.5 pr-2">Durum</th>
                  <th className="py-1.5 pr-2">Tutar &amp; Çözüm Kanıtı</th>
                  <th className="py-1.5 text-right">Güncelleme</th>
                </tr>
              </thead>
              <tbody>
                {reconTasks.map((t) => (
                  <tr key={t.id} className="border-b border-line-faint">
                    <td className="py-1.5 pr-2 font-medium text-tone-1">{t.title}</td>
                    <td className="py-1.5 pr-2 font-mono text-[11px] text-tone-2">
                      {t.relatedEntityTable ?? t.sourceHref ?? "control"}
                    </td>
                    <td className="py-1.5 pr-2 text-tone-2">{t.owner}</td>
                    <td className="py-1.5 pr-2">
                      <Badge
                        tone={
                          t.severity === "critical"
                            ? "red"
                            : t.severity === "high"
                              ? "amber"
                              : "neutral"
                        }
                      >
                        {t.severity}
                      </Badge>
                    </td>
                    <td className="py-1.5 pr-2">
                      <Badge tone={t.status === "done" ? "green" : t.status === "blocked" ? "red" : "amber"}>
                        {TASK_STATUS_LABEL[t.status] ?? t.status}
                      </Badge>
                    </td>
                    <td className="py-1.5 pr-2 text-tone-2">{t.resolutionEvidence ?? "—"}</td>
                    <td className="py-1.5 text-right font-mono text-[11px] text-tone-3">{t.updatedAt}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      {treasuryRecon.rows.length > 0 ? (
        <Panel title="HAZİNE (BANKA) ↔ NAKİT AKIŞI AYLIK MUTABAKATI" subtitle="fark içeren aylardan tek tıkla görev üretin">
          <TableShell>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-tone-3">
                  <th className="py-1">Dönem</th>
                  <th className="text-right">Nakit Akışı Kapanış</th>
                  <th className="text-right">Banka Hazine Kapanış</th>
                  <th className="text-right">Fark</th>
                  <th>Durum</th>
                  <th className="text-right">Görev</th>
                </tr>
              </thead>
              <tbody>
                {treasuryRecon.rows.map((r) => (
                  <tr key={r.month_ym} className="border-t border-line-faint">
                    <td className="py-1.5 font-mono text-xs">{r.month_ym}</td>
                    <td className="text-right font-mono tabular-nums">
                      {r.cashflow_closing == null ? "—" : fmtTL(Number(r.cashflow_closing))}
                    </td>
                    <td className="text-right font-mono tabular-nums">
                      {r.treasury_closing == null ? "—" : fmtTL(Number(r.treasury_closing))}
                    </td>
                    <td className="text-right font-mono tabular-nums">
                      {r.difference == null ? "—" : fmtTL(Number(r.difference))}
                    </td>
                    <td>
                      <Badge tone={r.reconciliation_status === "aligned" ? "green" : "amber"}>
                        {r.reconciliation_status}
                      </Badge>
                    </td>
                    <td className="text-right">
                      {canTask && r.reconciliation_status !== "aligned" ? (
                        <form action={createReconciliationTaskAction} className="inline">
                          <input type="hidden" name="returnTo" value="/data/reconciliation" />
                          <input
                            type="hidden"
                            name="title"
                            value={`${r.month_ym as string} hazine-nakit mutabakat farkı (${r.reconciliation_status as string})`}
                          />
                          <input type="hidden" name="severity" value="high" />
                          <input type="hidden" name="owner" value="Hazine & Nakit Akışı Sorumlusu" />
                          <input type="hidden" name="relatedEntityTable" value="treasury_cashflow_reconciliation" />
                          <input
                            type="hidden"
                            name="note"
                            value={`Fark: ${r.difference == null ? "bilinmiyor" : fmtTL(Number(r.difference))}`}
                          />
                          <button className="button-ghost px-2 py-0.5 text-xs">
                            Görev üret
                          </button>
                        </form>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        </Panel>
      ) : null}

      <Panel title="İMZALANMIŞ DÖNEM MUTABAKATLARI">
        {signoffs.length === 0 ? (
          <EmptyState>Henüz imzalanmış dönem mutabakatı yok.</EmptyState>
        ) : (
          <TableShell>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-tone-3">
                  <th className="py-1">Dönem</th>
                  <th>Kapsam</th>
                  <th>Durum</th>
                  <th className="text-right">Açık Fark</th>
                  <th>Not</th>
                  <th>İmza Zamanı</th>
                </tr>
              </thead>
              <tbody>
                {signoffs.map((s) => (
                  <tr key={s.id} className="border-t border-line-faint">
                    <td className="py-1.5 font-mono text-xs">{s.periodMonth}</td>
                    <td className="text-xs">{RECONCILIATION_SCOPE_LABEL[s.scope] ?? s.scope}</td>
                    <td>
                      <Badge tone={s.status === "signed_clean" ? "green" : "amber"}>
                        {s.status === "signed_clean" ? "temiz imzalandı" : "istisnalı imzalandı"}
                      </Badge>
                    </td>
                    <td className="text-right font-mono tabular-nums">{s.openExceptionCount}</td>
                    <td className="text-xs text-tone-2">{s.notes ?? "—"}</td>
                    <td className="font-mono text-xs text-tone-3">{s.signedAt}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableShell>
        )}
      </Panel>

      <Panel title="Excel sürüm farkı">
        <p className="text-sm">
          Karşılaştırma: {d.workbookDiff.ready ? "hazır" : "en az iki çalışma kitabı gerekli"}
        </p>
        {d.workbookDiff.changedSheets.map((s) => (
          <div key={`${s.sheet_name}-${s.side}`} className="border-t border-line-faint py-2 text-sm">
            {s.sheet_name} · {s.side} · {s.impact}
          </div>
        ))}
      </Panel>

      <Panel title="Nakit akışı mutabakatı" subtitle="En büyük uygulama-kaynak farkı üstte">
        <ReconciliationTable rows={rows} />
      </Panel>
    </>
  );
}
