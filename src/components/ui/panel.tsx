import { useId, type ReactNode } from "react";
import { moneyOrNull } from "@/lib/money";
import { normalizeCurrencyLabel } from "@/lib/money-format";

export type PanelDensity = "executive" | "analyst";

/**
 * Section panel — Editorial Precision v2 primary paper container.
 * Backward-compatible API ({title, right, children}) plus optional subtitle/accent,
 * `analystOnly` (`html[data-density="executive"]` hides analyst-only panels automatically),
 * and `density` padding standardization.
 */
export function Panel({
  title,
  right,
  subtitle,
  accent,
  analystOnly = false,
  density,
  children,
  className = "",
}: {
  title: ReactNode;
  right?: ReactNode;
  subtitle?: ReactNode;
  accent?: "pos" | "neg" | "warn" | "info" | "accent";
  analystOnly?: boolean;
  density?: PanelDensity;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  const accentColor = accent ? `var(--${accent === "accent" ? "accent" : accent})` : undefined;
  const bodyPadding = density === "analyst" ? "p-2.5 sm:p-3" : "p-3.5";

  return (
    <section
      aria-labelledby={headingId}
      data-analyst-only={analystOnly ? "true" : undefined}
      data-density={density}
      className={`card-hover command-surface min-w-0 max-w-full overflow-hidden border ${className}`}
      style={{
        borderColor: "var(--line-card)",
        borderRadius: "var(--radius-md)",
        borderLeft: accentColor ? `2px solid ${accentColor}` : undefined,
      }}
    >
      <header
        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
        style={{
          background: "var(--panel-head-bg)",
          borderBottom: "1px solid var(--line)",
        }}
      >
        <div className="min-w-0 flex-1">
          <h2
            id={headingId}
            className="leading-snug"
            style={{
              fontFamily: "var(--font-editorial)",
              fontSize: "15.5px",
              fontWeight: 700,
              letterSpacing: "-0.01em",
              color: "var(--text-1)",
            }}
          >
            {title}
          </h2>
          {subtitle && (
            <div className="mt-0.5 text-[11.5px] leading-snug" style={{ color: "var(--text-3)" }}>
              {subtitle}
            </div>
          )}
        </div>
        {right && <div className="min-w-0 max-w-full shrink-0">{right}</div>}
      </header>
      <div className={`${bodyPadding} min-w-0 overflow-x-auto`}>{children}</div>
    </section>
  );
}

export function Num({ children }: { children: ReactNode }) {
  return <span className="tabular-nums font-medium">{children}</span>;
}

/** Turkish-locale rounded currency; null/NaN is disclosed as "TUTAR EKSİK", never rendered as 0. */
export function fmtTL(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "TUTAR EKSİK";
  return new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 0 }).format(n) + " TL";
}

export interface FmtAmountTryOptions {
  currency?: string | null;
  nullLabel?: "—" | "Bilinmiyor" | "TUTAR EKSİK";
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  useIsoCode?: boolean;
}

/**
 * Standart F7.2 kuruş hassasiyetli para gösterimi (`BLANK != ZERO`):
 * - `null` / `undefined` / `""` / geçersiz -> `"—"` (veya `nullLabel`: `"Bilinmiyor"` / `"TUTAR EKSİK"`), ASLA `0,00 TRY` değil!
 * - `0` -> `"0,00 TRY"` (veya `useIsoCode: false` ise `"0,00 TL"`).
 * - Yabancı döviz (`USD`, `EUR`, `GBP`) kendi döviz koduyla biçimlendirilir; para birimi `null` ise `(PB?)` gösterilir.
 */
export function fmtAmountTRY(
  amount: number | string | null | undefined,
  options?: FmtAmountTryOptions,
): string {
  if (amount == null || (typeof amount === "number" && !Number.isFinite(amount))) {
    return options?.nullLabel ?? "—";
  }
  let parsed: number | null;
  try {
    parsed = moneyOrNull(amount);
  } catch {
    parsed = null;
  }
  if (parsed == null || !Number.isFinite(parsed)) {
    return options?.nullLabel ?? "—";
  }
  const minFrac = options?.minimumFractionDigits ?? 2;
  const maxFrac = options?.maximumFractionDigits ?? 2;
  const formatted = new Intl.NumberFormat("tr-TR", {
    minimumFractionDigits: minFrac,
    maximumFractionDigits: Math.max(minFrac, maxFrac),
  }).format(parsed);

  const rawCurrency = options?.currency === undefined ? "TRY" : options.currency;
  const useIso = options?.useIsoCode ?? true;
  let unit: string;
  if (rawCurrency == null || rawCurrency.trim() === "") {
    unit = "(PB?)";
  } else {
    const upper = rawCurrency.trim().toUpperCase();
    unit = upper === "TRY" || upper === "TL" ? (useIso ? "TRY" : "TL") : normalizeCurrencyLabel(upper);
  }
  return `${formatted} ${unit}`;
}

/**
 * Standart F7.2 yerel tarih biçimlendirici (`Europe/Istanbul`, `GG.AA.YYYY`):
 * - `null` / `undefined` / `""` -> `"—"` (veya `nullLabel`: `"Bilinmiyor"`), ASLA epoch tarihi değil!
 * - `"YYYY-MM-DD"` ISO gün dizgelerini saat dilimi kayması olmadan doğrudan `"GG.AA.YYYY"` olarak biçimlendirir.
 */
export function fmtDateTR(
  value: string | Date | null | undefined,
  options?: { nullLabel?: "—" | "Bilinmiyor" },
): string {
  const fallback = options?.nullLabel ?? "—";
  if (value == null) return fallback;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const isoDayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (isoDayMatch) {
      return `${isoDayMatch[3]}.${isoDayMatch[2]}.${isoDayMatch[1]}`;
    }
    const parsedDate = new Date(trimmed);
    if (Number.isNaN(parsedDate.getTime())) return fallback;
    return new Intl.DateTimeFormat("tr-TR", {
      timeZone: "Europe/Istanbul",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(parsedDate);
  }
  if (Number.isNaN(value.getTime())) return fallback;
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(value);
}
