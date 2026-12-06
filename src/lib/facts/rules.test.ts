import { describe, expect, it } from "vitest";
import { summarizeMaturityLoad30d } from "./engine";
import { countSeverity, ratioSeverity, sortBySeverity } from "./rules";

describe("facts severity helpers", () => {
  it("grades counts without treating zero as risk", () => {
    expect(countSeverity(0, 1, 5)).toBe("low");
    expect(countSeverity(1, 1, 5)).toBe("high");
    expect(countSeverity(5, 1, 5)).toBe("critical");
  });

  it("grades ratios with explicit null handling", () => {
    expect(ratioSeverity(null, 0.4, 0.6)).toBe("low");
    expect(ratioSeverity(0.2, 0.4, 0.6)).toBe("medium");
    expect(ratioSeverity(0.45, 0.4, 0.6)).toBe("high");
    expect(ratioSeverity(0.7, 0.4, 0.6)).toBe("critical");
  });

  it("sorts facts by decision severity", () => {
    const sorted = sortBySeverity([
      { severity: "low" as const, key: "routine" },
      { severity: "critical" as const, key: "overdue" },
      { severity: "high" as const, key: "cash" },
    ]);
    expect(sorted.map((x) => x.key)).toEqual(["overdue", "cash", "routine"]);
  });
});

describe("summarizeMaturityLoad30d — DEC-F04-02 #2 & G02 BLANK != ZERO", () => {
  it("never mixes USD/EUR/GBP into TRY 1:1 and reports per-currency buckets", () => {
    const res = summarizeMaturityLoad30d(
      [
        { amount: 40_000, currency: "TRY" },
        { amount: 5_000, currency: "USD" },
        { amount: 3_000, currency: "EUR" },
        { amount: 1_500, currency: "GBP" },
      ],
      { baseExplanation: "Önümüzdeki 30 gün içindeki açık çek çıkışları.", itemLabel: "çek" },
    );

    expect(res.tryTotal).toBe(40_000);
    expect(res.foreignCount).toBe(3);
    expect(res.value).toBe("40.000 TL (+ 5.000 USD, 3.000 EUR, 1.500 GBP)");
    expect(res.value).not.toContain("49.500");
    expect(res.explanation).toContain("3 çek TRY-dışı — toplamda yok");
    expect(res.explanation).toContain("5.000 USD (1 kalem)");
    expect(res.explanation).toContain("3.000 EUR (1 kalem)");
    expect(res.explanation).toContain("1.500 GBP (1 kalem)");
    expect(res.confidence).toBe("source");
  });

  it("returns TUTAR EKSİK with needs_review when open TRY items all have null amounts (G02 BLANK != ZERO)", () => {
    const res = summarizeMaturityLoad30d(
      [
        { amount: null, currency: "TRY" },
        { amount: null, currency: "TRY" },
      ],
      { baseExplanation: "Önümüzdeki 30 gün içindeki kredi taksit yükü.", itemLabel: "kredi taksiti" },
    );

    expect(res.value).toBe("TUTAR EKSİK");
    expect(res.confidence).toBe("needs_review");
    expect(res.severity).toBe("medium");
    expect(res.explanation).toContain("G02 BLANK ≠ ZERO");
  });
});

