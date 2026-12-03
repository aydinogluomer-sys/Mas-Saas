import { NextResponse } from "next/server";
import { z } from "zod";
import { getPool } from "@/lib/db";
import { requireApiSession } from "@/lib/auth";
import { APP_ROLES, canSeeRoute } from "@/lib/authz/matrix";
import { apiError, checkOrigin, withApiHandler } from "@/lib/api-response";
import { CORRELATION_HEADER } from "@/lib/correlation";
import { istanbulDateISO } from "@/lib/reports/rules";
import { ANALYSES } from "@/lib/analytics/registry";
import {
  runAgeingDistribution,
  runCashBridge,
  runParetoConcentration,
  runPeriodOverPeriod,
  runRollingTrend,
  runVarianceDecomposition,
  runWorkingCapitalDecomposition,
} from "@/lib/analytics/engine";
import { loadInsightsHubBundle } from "@/lib/analytics/insights-engine";
import { rowsToCsv, toXlsxBuffer, type SheetSpec } from "@/lib/analytics/export";
import type { PeriodComparison } from "@/lib/analytics/periods";
import { buildStamp, type ReproducibilityStamp } from "@/lib/analytics/reproducibility";

export const dynamic = "force-dynamic";

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_OR_DAY_RE = /^\d{4}-\d{2}(-\d{2})?$/;

const EXPORTABLE_ANALYSES: [string, ...string[]] = [
  "cfo_11_step_cash_bridge",
  ...Object.keys(ANALYSES),
];

// Zod at the boundary: all query parameters come from user input.
const querySchema = z.object({
  analysis: z.enum(EXPORTABLE_ANALYSES),
  format: z.enum(["xlsx", "csv"]),
  asOf: z.string().regex(ISO_DAY_RE).optional(),
  comparison: z.enum(["mom", "qoq", "yoy"]).optional(),
  from: z.string().regex(ISO_MONTH_OR_DAY_RE).optional(),
  to: z.string().regex(ISO_MONTH_OR_DAY_RE).optional(),
  window: z.coerce
    .number()
    .int()
    .refine((w): w is 7 | 30 | 90 | 365 => w === 7 || w === 30 || w === 90 || w === 365)
    .optional(),
  currency: z.enum(["TRY", "USD", "EUR", "GBP"]).optional(),
  source: z.enum(["insights", "cashflow"]).optional(),
});

const cellScalarSchema = z.union([
  z.string().max(4000),
  z.number().finite(),
  z.null(),
]);

const adHocExportSchema = z.object({
  filename: z.string().trim().min(1).max(120),
  sheets: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(64),
        rows: z.array(z.array(cellScalarSchema).max(200)).max(25_000),
      }),
    )
    .min(1)
    .max(12),
});

type Row = (string | number | null)[];

function safeDownloadSlug(raw: string): string {
  const cleaned = raw
    .toLocaleLowerCase("tr-TR")
    .replaceAll(/[^a-z0-9çğıöşü_-]+/gi, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "rapor").slice(0, 80);
}

interface BuildSheetOptions {
  asOf: string;
  comparison?: PeriodComparison;
  from?: string;
  to?: string;
  window?: 7 | 30 | 90 | 365;
  currency?: "TRY" | "USD" | "EUR" | "GBP";
  source?: "insights" | "cashflow";
}

/**
 * Turn one analysis into sheet rows plus its stamp.
 *
 * Unknown values export as an EMPTY cell (`null` -> `""` in CSV, `null` in XLSX), never as `0` —
 * a spreadsheet full of fabricated zeroes is worse than one with gaps, because `SUM()` adds them
 * up without complaint. Measured `0` exports as numeric `0`.
 */
async function buildSheets(
  analysisId: string,
  opts: BuildSheetOptions,
): Promise<{ sheets: SheetSpec[]; stamp: ReproducibilityStamp }> {
  const pool = getPool();
  const { asOf } = opts;

  switch (analysisId) {
    case "variance_decomposition": {
      const { result, stamp } = await runVarianceDecomposition(pool, asOf);
      return {
        stamp,
        sheets: [
          {
            name: "Varyans",
            rows: [
              ["Kalem", "Bütçe", "Gerçekleşen", "Sapma", "Yön", "Pay"],
              ...result.rows.map((r): Row => [
                r.label,
                r.budget,
                r.actual,
                r.value,
                r.direction,
                r.share,
              ]),
            ],
          },
        ],
      };
    }
    case "pareto_concentration": {
      const { result, stamp, summary } = await runParetoConcentration(pool, asOf);
      return {
        stamp,
        sheets: [
          {
            name: "Yogunlasma",
            rows: [
              ["Karşı taraf", "Maruziyet", "Pay", "Kümülatif pay", "Kritik azınlıkta"],
              ...result.rows.map((r): Row => [
                r.label,
                r.value,
                r.share,
                r.cumulativeShare,
                r.inVitalFew ? "evet" : "hayır",
              ]),
              [],
              ["Eşiğe ulaşan karşı taraf sayısı", summary?.vitalFewCount ?? null],
              ["Toplam karşı taraf", summary?.totalCount ?? null],
            ],
          },
        ],
      };
    }
    case "working_capital_decomposition": {
      const { result, stamp, cycleDays } = await runWorkingCapitalDecomposition(pool, asOf);
      return {
        stamp,
        sheets: [
          {
            name: "Isletme sermayesi",
            rows: [
              ["Bileşen", "Gün", "İşaret", "Ölçülemeyiş sebebi"],
              ...result.rows.map((r): Row => [r.label, r.days, r.sign, r.unmeasurableReason]),
              [],
              ["Nakit döngüsü (envanter hariç)", cycleDays],
            ],
          },
        ],
      };
    }
    case "cfo_11_step_cash_bridge": {
      const hub = await loadInsightsHubBundle(pool, asOf);
      const { cfoBridge } = hub;
      const stamp = buildStamp(
        "cash_bridge",
        {
          rowCounts: { cfo_bridge_steps: cfoBridge.steps.length },
          asOf,
          sourceCutoff: null,
        },
        new Date().toISOString(),
      );
      return {
        stamp,
        sheets: [
          {
            name: "CFO Nakit Koprusu",
            rows: [
              ["Adım", "Tür", "Değer", "Kümülatif"],
              ...cfoBridge.steps.map((s): Row => [s.label, s.kind, s.value, s.runningTotal]),
              [],
              ["Net İşletme Nakit Akışı", cfoBridge.netOperatingCashTry],
              [
                "Mutabık mı",
                cfoBridge.reconciles == null ? "—" : cfoBridge.reconciles ? "evet" : "HAYIR",
              ],
              ["Fark", cfoBridge.reconciles == null ? null : cfoBridge.difference],
            ],
          },
        ],
      };
    }
    case "cash_bridge": {
      let fromMonth = opts.from?.slice(0, 7);
      let toMonth = opts.to?.slice(0, 7);
      if (!fromMonth || !toMonth) {
        const months = await pool.query(
          `select to_char(min(month_start),'YYYY-MM') a, to_char(max(month_start),'YYYY-MM') b
             from public.cashflow_months`,
        );
        fromMonth = fromMonth ?? months.rows[0]?.a ?? asOf.slice(0, 7);
        toMonth = toMonth ?? months.rows[0]?.b ?? asOf.slice(0, 7);
      }
      const resolvedFrom: string = fromMonth ?? asOf.slice(0, 7);
      const resolvedTo: string = toMonth ?? asOf.slice(0, 7);
      const { result, stamp, computedEnd, reconciles, difference } = await runCashBridge(
        pool,
        resolvedFrom,
        resolvedTo,
        asOf,
      );
      return {
        stamp,
        sheets: [
          {
            name: "Nakit koprusu",
            rows: [
              ["Adım", "Tür", "Değer", "Kümülatif"],
              ...result.rows.map((r): Row => [r.label, r.kind, r.value, r.runningTotal]),
              [],
              ["Hesaplanan kapanış", computedEnd],
              ["Mutabık mı", reconciles == null ? "—" : reconciles ? "evet" : "HAYIR"],
              ["Fark", difference],
            ],
          },
        ],
      };
    }
    case "ageing_distribution": {
      const currency = opts.currency ?? "TRY";
      const sales = await runAgeingDistribution(pool, "sales", asOf, currency);
      const purchase = await runAgeingDistribution(pool, "purchase", asOf, currency);
      return {
        stamp: sales.stamp,
        sheets: [
          {
            name: "Yaslandirma",
            rows: [
              ["Kova", "Alacak", "Alacak adet", "Borç", "Borç adet"],
              ...sales.result.rows.map((r, i): Row => [
                r.bucketLabel,
                r.amount,
                r.count,
                purchase.result.rows[i]?.amount ?? null,
                purchase.result.rows[i]?.count ?? null,
              ]),
            ],
          },
        ],
      };
    }
    case "period_over_period": {
      const comparison: PeriodComparison = opts.comparison ?? "mom";
      const fromMonth = opts.from?.slice(0, 7);
      const toMonth = opts.to?.slice(0, 7);

      if (opts.source === "cashflow") {
        const { result, stamp } = await runPeriodOverPeriod(pool, comparison, asOf);
        const filteredRows = result.rows.filter(
          (r) => (!fromMonth || r.key >= fromMonth) && (!toMonth || r.key <= toMonth),
        );
        return {
          stamp,
          sheets: [
            {
              name: "Donemsel",
              rows: [
                [
                  "Dönem",
                  "Bu dönem",
                  "Önceki dönem",
                  "Fark",
                  "Değişim oranı",
                  "Ölçülemeyiş sebebi",
                ],
                ...filteredRows.map((r): Row => [
                  r.key,
                  r.current,
                  r.previous,
                  r.delta,
                  r.changeRatio,
                  r.unmeasurableReason,
                ]),
              ],
            },
          ],
        };
      }

      const hub = await loadInsightsHubBundle(pool, asOf, comparison, {
        from: fromMonth,
        to: toMonth,
      });
      const stamp = buildStamp(
        "period_over_period",
        {
          rowCounts: {
            [hub.popSourceLabel]: hub.popRows.length,
          },
          asOf,
          sourceCutoff: null,
        },
        new Date().toISOString(),
      );
      return {
        stamp,
        sheets: [
          {
            name: "Donemsel",
            rows: [
              [
                "Dönem",
                "Bu dönem",
                "Önceki dönem",
                "Fark",
                "Değişim oranı",
                "Ölçülemeyiş sebebi",
              ],
              ...hub.popRows.map((r): Row => [
                r.key,
                r.current,
                r.previous,
                r.delta,
                r.changeRatio,
                r.unmeasurableReason,
              ]),
            ],
          },
        ],
      };
    }
    case "rolling_trend":
    default: {
      const windowDays = opts.window ?? 30;
      const { result, stamp } = await runRollingTrend(pool, windowDays, asOf);
      const filtered = result.rows.filter(
        (r) => (!opts.from || r.key >= opts.from) && (!opts.to || r.key <= opts.to),
      );
      return {
        stamp,
        sheets: [
          {
            name: "Hareketli pencere",
            rows: [
              ["Gün", `${windowDays} günlük toplam`, "Bilinen", "Bilinmeyen", "Kısmi pencere"],
              ...filtered.map((r): Row => [
                r.key,
                r.value,
                r.knownCount,
                r.unknownCount,
                r.partial ? "evet" : "hayır",
              ]),
            ],
          },
        ],
      };
    }
  }
}

export async function GET(request: Request) {
  return withApiHandler(request, async ({ requestId }) => {
    const user = await requireApiSession();
    if (!user) return apiError(401, "Yetkisiz.", { code: "unauthorized", requestId });
    if (
      !(APP_ROLES as readonly string[]).includes(user.role) ||
      !canSeeRoute(user.role, "/insights/analysis")
    ) {
      return apiError(403, "Bu işlem için yetkiniz yok.", { code: "forbidden", requestId });
    }

    const url = new URL(request.url);
    const rawParams: Record<string, string | undefined> = {
      analysis: url.searchParams.get("analysis") ?? "",
      format: url.searchParams.get("format") ?? "",
      asOf: url.searchParams.get("asOf") ?? undefined,
      comparison: url.searchParams.get("comparison") ?? undefined,
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      window: url.searchParams.get("window") ?? undefined,
      currency: url.searchParams.get("currency") ?? undefined,
      source: url.searchParams.get("source") ?? undefined,
    };

    const parsed = querySchema.safeParse(rawParams);
    if (!parsed.success) {
      return apiError(400, "Geçersiz analiz veya biçim.", { code: "bad_request", requestId });
    }

    const asOf = parsed.data.asOf ?? istanbulDateISO();
    const { sheets, stamp } = await buildSheets(parsed.data.analysis, {
      asOf,
      comparison: parsed.data.comparison,
      from: parsed.data.from,
      to: parsed.data.to,
      window: parsed.data.window,
      currency: parsed.data.currency,
      source: parsed.data.source,
    });
    const compSuffix = parsed.data.comparison ? `-${parsed.data.comparison}` : "";
    const base = `${parsed.data.analysis}${compSuffix}-${asOf}`;

    if (parsed.data.format === "csv") {
      const csv = rowsToCsv([
        ...sheets[0].rows,
        [],
        [
          `# ${stamp.analysisId} · sürüm ${stamp.versionFingerprint} · ${stamp.input.asOf} · özet ${stamp.digest}`,
        ],
      ]);
      return new NextResponse("\ufeff" + csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${base}.csv"`,
          [CORRELATION_HEADER]: requestId,
        },
      });
    }

    const buffer = await toXlsxBuffer(sheets, stamp);
    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${base}.xlsx"`,
        [CORRELATION_HEADER]: requestId,
      },
    });
  });
}

/**
 * Faz 41 (B1): Server-side XLSX rendering for client tables (`DataTable`) and charts (`AnalyticsChart`)
 * so NO Excel library (`xlsx` or `exceljs`) ever ships into the browser bundle, while preserving
 * Faz 36's single-export-endpoint invariant (`/api/analytics/export`).
 */
export async function POST(request: Request) {
  return withApiHandler(request, async ({ requestId }) => {
    const forbidden = checkOrigin(request, requestId);
    if (forbidden) return forbidden;

    const user = await requireApiSession();
    if (!user) return apiError(401, "Yetkisiz.", { code: "unauthorized", requestId });
    if (
      !(APP_ROLES as readonly string[]).includes(user.role) ||
      !canSeeRoute(user.role, "/insights/analysis")
    ) {
      return apiError(403, "Bu işlem için yetkiniz yok.", { code: "forbidden", requestId });
    }

    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return apiError(400, "Geçersiz JSON gövdesi.", { code: "bad_request", requestId });
    }

    const parsed = adHocExportSchema.safeParse(json);
    if (!parsed.success) {
      return apiError(400, "Geçersiz dışa aktarma verisi.", { code: "bad_request", requestId });
    }

    const slug = safeDownloadSlug(parsed.data.filename);
    const buffer = await toXlsxBuffer(parsed.data.sheets);
    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${slug}.xlsx"`,
        [CORRELATION_HEADER]: requestId,
      },
    });
  });
}
