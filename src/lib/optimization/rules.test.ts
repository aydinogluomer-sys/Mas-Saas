import { describe, expect, it } from "vitest";
import {
  ACTION_KINDS, OBJECTIVES, RULE_CODES, RULE_LABEL,
  UNKNOWN_OPENING_CASH_HALT_REASON,
  addDays, isHardObligation, optimize, projectBalances, resolveRecommendationProvenance, resultDigest,
  type OptimizationInput, type PaymentCandidate,
} from "./rules";

const pay = (
  id: string, dueDate: string, amount: number, hardDeadline = false, latestDate?: string,
): PaymentCandidate => ({ id, label: `P ${id}`, dueDate, amount, hardDeadline, latestDate });

const base: OptimizationInput = {
  objective: "max_liquidity_buffer",
  anchorDate: "2099-01-01",
  horizonDays: 10,
  openingCash: 1000,
  minCashFloor: 0,
  inflows: [],
  payments: [],
  facilities: [],
};

describe("projectBalances", () => {
  it("applies inflows and payments on their dates", () => {
    const s = projectBalances({
      anchorDate: "2099-01-01", horizonDays: 3, openingCash: 100,
      inflows: [{ date: "2099-01-02", amount: 50 }],
      payments: [{ dueDate: "2099-01-03", amount: 30 }],
    });
    expect(s.map((x) => x.balance)).toEqual([100, 150, 120]);
  });

  it("accumulates in decimal, not float", () => {
    const s = projectBalances({
      anchorDate: "2099-01-01", horizonDays: 1, openingCash: "0.10",
      inflows: [{ date: "2099-01-01", amount: 0.2 }], payments: [],
    });
    expect(s[0].balance).toBe(0.3);
  });
});

describe("the solver never proposes moving a hard deadline", () => {
  const input: OptimizationInput = {
    ...base,
    openingCash: 100,
    payments: [pay("a", "2099-01-02", 500, true)],
  };

  it("does not emit a defer_payment for a hard-deadline payment", () => {
    const r = optimize(input);
    const defers = r.recommendations.filter((x) => x.actionKind === "defer_payment");
    expect(defers).toHaveLength(0);
  });

  it("names WHY it could not be moved instead of staying silent", () => {
    const r = optimize(input);
    expect(r.recommendations.some((x) => x.rationaleCodes.includes("sert_vade_ertelenemez"))).toBe(true);
  });
});

describe("deferral", () => {
  const input: OptimizationInput = {
    ...base,
    openingCash: 100,
    minCashFloor: 0,
    payments: [pay("a", "2099-01-02", 500)],
    inflows: [{ date: "2099-01-05", amount: 900 }],
  };

  it("defers to the first date the payment is actually AFFORDABLE, not merely past the breach", () => {
    // Opening 100, payment 500 on 01-02, inflow 900 on 01-05, floor 0.
    // Moving it to 01-03 would leave the balance at -400 and fix nothing; 01-05 is the first day
    // the balance carries it above the floor. An earlier version of the solver moved payments one
    // day past the breach and a test caught that it changed the worst balance not at all.
    const r = optimize(input);
    const d = r.recommendations.find((x) => x.actionKind === "defer_payment");
    expect(d).toBeDefined();
    expect(d?.currentDate).toBe("2099-01-02");
    expect(d?.proposedDate).toBe("2099-01-05");
    expect(d?.rationaleCodes).toEqual(["nakit_tabani_ihlali", "ertelenebilir_odeme"]);
  });

  it("leaves the floor intact after the move it proposes", () => {
    const r = optimize(input);
    expect(r.worstBalanceAfter).toBeGreaterThanOrEqual(input.minCashFloor);
  });

  it("always moves a deferral LATER, never earlier", () => {
    const r = optimize(input);
    for (const rec of r.recommendations.filter((x) => x.actionKind === "defer_payment")) {
      expect(rec.proposedDate! > rec.currentDate!).toBe(true);
    }
  });

  it("respects a payment's latest allowed date", () => {
    const r = optimize({
      ...input,
      payments: [pay("a", "2099-01-02", 500, false, "2099-01-02")],
    });
    // The only candidate cannot move, so timing cannot fix it.
    expect(r.recommendations.filter((x) => x.actionKind === "defer_payment")).toHaveLength(0);
  });

  it("improves the projected worst balance when it defers", () => {
    const r = optimize(input);
    expect(r.worstBalanceBefore).toBeLessThan(0);
    expect(r.worstBalanceAfter).toBeGreaterThan(r.worstBalanceBefore);
  });
});

describe("facility drawing", () => {
  const input: OptimizationInput = {
    ...base,
    openingCash: 100,
    payments: [pay("a", "2099-01-02", 500, true)],
    facilities: [
      { id: "f-expensive", label: "Pahalı", available: 1000, interestRate: 0.6 },
      { id: "f-cheap", label: "Ucuz", available: 1000, interestRate: 0.4 },
    ],
  };

  it("draws on the CHEAPEST facility with headroom", () => {
    const r = optimize(input);
    const draw = r.recommendations.find((x) => x.actionKind === "draw_facility");
    expect(draw?.subjectId).toBe("f-cheap");
  });

  it("sorts an unknown rate LAST — an unknown price is not evidence of a good one", () => {
    const r = optimize({
      ...input,
      facilities: [
        { id: "f-unknown", label: "Bilinmiyor", available: 1000, interestRate: null },
        { id: "f-known", label: "Bilinen", available: 1000, interestRate: 0.9 },
      ],
    });
    expect(r.recommendations.find((x) => x.actionKind === "draw_facility")?.subjectId).toBe("f-known");
  });

  it("reports an unclosable gap instead of looking solved", () => {
    const r = optimize({
      ...input,
      facilities: [{ id: "f", label: "Küçük", available: 10, interestRate: 0.4 }],
    });
    expect(r.recommendations.some((x) => x.rationaleCodes.includes("limit_yetersiz"))).toBe(true);
  });

  it("never draws more than the available headroom", () => {
    const r = optimize({
      ...input,
      facilities: [{ id: "f", label: "Küçük", available: 10, interestRate: 0.4 }],
    });
    const draw = r.recommendations.find((x) => x.actionKind === "draw_facility");
    expect(draw?.amount).toBeLessThanOrEqual(10);
  });
});

describe("repayment when cash is idle", () => {
  it("suggests repaying only the amount that keeps the floor intact", () => {
    const r = optimize({
      ...base, openingCash: 5000, minCashFloor: 1000, drawnAmount: 10000,
    });
    const rep = r.recommendations.find((x) => x.actionKind === "repay_facility");
    expect(rep?.amount).toBe(4000);
    expect(rep?.rationaleCodes).toContain("fazla_nakit_geri_odeme");
  });

  it("suggests nothing when there is no drawn balance", () => {
    const r = optimize({ ...base, openingCash: 5000, minCashFloor: 1000 });
    expect(r.recommendations).toHaveLength(0);
  });

  it("never repays below the floor", () => {
    const r = optimize({ ...base, openingCash: 1000, minCashFloor: 1000, drawnAmount: 5000 });
    expect(r.recommendations.filter((x) => x.actionKind === "repay_facility")).toHaveLength(0);
  });
});

describe("determinism — the property the run digest depends on", () => {
  const input: OptimizationInput = {
    ...base,
    openingCash: 100,
    payments: [
      // Two payments with the SAME amount: only the id tiebreak can order them.
      pay("b-second", "2099-01-02", 300),
      pay("a-first", "2099-01-02", 300),
    ],
    inflows: [{ date: "2099-01-06", amount: 900 }],
  };

  it("produces byte-identical output across repeated runs", () => {
    const a = resultDigest(optimize(input));
    const b = resultDigest(optimize(input));
    expect(a).toBe(b);
  });

  it("does NOT depend on the order the inputs were given in", () => {
    // Without a total order in the comparator, reversing the input would reorder equal-amount
    // candidates and change the advice while every number still looked right.
    const reversed = { ...input, payments: [...input.payments].reverse() };
    expect(resultDigest(optimize(input))).toBe(resultDigest(optimize(reversed)));
  });

  it("breaks equal-amount ties by id, deterministically", () => {
    const r = optimize(input);
    const first = r.recommendations.find((x) => x.actionKind === "defer_payment");
    expect(first?.subjectId).toBe("a-first");
  });

  it("changes the digest when the advice actually changes", () => {
    const other = optimize({ ...input, openingCash: 100000 });
    expect(resultDigest(other)).not.toBe(resultDigest(optimize(input)));
  });
});

describe("every recommendation is explainable", () => {
  const inputs: OptimizationInput[] = [
    { ...base, openingCash: 100, payments: [pay("a", "2099-01-02", 500)], inflows: [{ date: "2099-01-05", amount: 900 }] },
    { ...base, openingCash: 100, payments: [pay("a", "2099-01-02", 500, true)], facilities: [{ id: "f", label: "F", available: 1000, interestRate: 0.4 }] },
    { ...base, openingCash: 5000, minCashFloor: 1000, drawnAmount: 10000 },
  ];

  it("names at least one rule on every recommendation", () => {
    for (const input of inputs) {
      for (const rec of optimize(input).recommendations) {
        expect(rec.rationaleCodes.length).toBeGreaterThan(0);
      }
    }
  });

  it("only cites rules that exist in the registry", () => {
    for (const input of inputs) {
      for (const rec of optimize(input).recommendations) {
        for (const code of rec.rationaleCodes) {
          expect(RULE_CODES).toContain(code);
          expect(RULE_LABEL[code].length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("only emits known action kinds and ranks them from 1 without gaps", () => {
    for (const input of inputs) {
      const recs = optimize(input).recommendations;
      recs.forEach((rec, i) => {
        expect(ACTION_KINDS).toContain(rec.actionKind);
        expect(rec.rank).toBe(i + 1);
      });
    }
  });

  it("writes a human sentence, not just codes", () => {
    const r = optimize(inputs[0]);
    expect(r.recommendations[0].rationaleNote.length).toBeGreaterThan(20);
  });
});

describe("registry sanity", () => {
  it("covers the three objectives the plan names", () => {
    expect([...OBJECTIVES]).toEqual(["min_financing_cost", "max_liquidity_buffer", "min_late_payment"]);
  });

  it("labels every rule code", () => {
    for (const c of RULE_CODES) expect(RULE_LABEL[c]).toBeDefined();
  });

  it("adds days across a month boundary", () => {
    expect(addDays("2099-01-30", 3)).toBe("2099-02-02");
  });
});

describe("F5.5 — FIN-03 halt, three objectives, maxDelayDays, hard statutory obligations, infeasibility & provenance", () => {
  it("halts cleanly without fabricating 0 opening cash when openingCash is null (FIN-03)", () => {
    const r = optimize({
      ...base,
      openingCash: null,
      minCashFloor: 25_000,
      payments: [pay("p1", "2099-01-03", 40_000)],
    });
    expect(r.status).toBe("halted_missing_data");
    expect(r.feasible).toBe(false);
    expect(r.haltedReason).toBe(UNKNOWN_OPENING_CASH_HALT_REASON);
    expect(r.recommendations).toEqual([]);
    expect(resultDigest(r)).toBe("halted:unknown_opening_balance");
  });

  it("distinguishes max_liquidity_buffer, min_financing_cost, and min_late_payment on identical inputs", () => {
    // Opening 100, floor 50 -> breach on 01-02 when 80 + 160 = 240 due (balance -140, gap = 190).
    // If large (160) + small (80) are available, or facility headroom 250 @ 42%:
    const common = {
      anchorDate: "2099-01-01",
      horizonDays: 10,
      openingCash: 100,
      minCashFloor: 50,
      inflows: [{ date: "2099-01-06", amount: 500 }],
      payments: [
        pay("small-90", "2099-01-02", 90),
        pay("medium-110", "2099-01-02", 110),
        pay("large-220", "2099-01-02", 220),
      ],
      facilities: [{ id: "fac-1", label: "BCH TL", available: 400, interestRate: 0.42 }],
    };

    // Total outflow on 01-02 is 420 -> balance = 100 - 420 = -320, gap to floor 50 = 370.
    //Wait: if gap is 200 instead (openingCash = 270 -> 270 - 420 = -150, gap to floor 50 = 200):
    // - max_liquidity_buffer (largest_first): defers ONLY `large-220` (1 deferral of 220 >= 200 gap, 0 borrowing)
    // - min_financing_cost (smallest_first): defers `small-90` + `medium-110` (= 200 exact, leaving `large-220` on time, 0 borrowing)
    // - min_late_payment (facility_first): draws 200 from `fac-1`, 0 late supplier payments!
    const tuned = { ...common, openingCash: 270 };

    const maxBuf = optimize({ ...tuned, objective: "max_liquidity_buffer" });
    const minFin = optimize({ ...tuned, objective: "min_financing_cost" });
    const minLate = optimize({ ...tuned, objective: "min_late_payment" });

    expect(maxBuf.recommendations.map((x) => `${x.actionKind}:${x.subjectId}`)).toEqual([
      "defer_payment:large-220",
    ]);
    expect(maxBuf.worstBalanceAfter).toBe(70); // 270 - (90 + 110) = 70 >= 50

    expect(minFin.recommendations.map((x) => `${x.actionKind}:${x.subjectId}`)).toEqual([
      "defer_payment:small-90",
      "defer_payment:medium-110",
    ]);
    expect(minFin.worstBalanceAfter).toBe(50); // 270 - 220 = 50 >= 50

    expect(minLate.recommendations.map((x) => `${x.actionKind}:${x.subjectId}:${x.amount}`)).toEqual([
      "draw_facility:fac-1:200",
    ]);
    expect(minLate.worstBalanceAfter).toBe(50);
  });

  it("enforces maxDelayDays and reports structured infeasible shortfall when window & headroom cannot close deficit", () => {
    const r = optimize({
      ...base,
      openingCash: 100,
      minCashFloor: 50,
      maxDelayDays: 3, // 01-02 + 3d = 01-05, so inflow on 01-08 is out of window!
      payments: [
        {
          id: "tax-sgk",
          label: "SGK 4A Primi",
          dueDate: "2099-01-02",
          amount: 300,
          hardDeadline: false,
          flexibilityClass: "hard",
          subjectTable: null,
        },
        pay("vendor-flex", "2099-01-02", 200),
      ],
      inflows: [{ date: "2099-01-08", amount: 800 }],
      facilities: [{ id: "fac-small", label: "Kısa BCH", available: 150, interestRate: 0.4 }],
    });

    expect(isHardObligation({ hardDeadline: false, flexibilityClass: "hard", subjectTable: null })).toBe(true);
    // Neither tax-sgk (hard, subjectTable=null) nor vendor-flex (maxDelayDays=3 < 01-08) can move!
    expect(r.recommendations.filter((x) => x.actionKind === "defer_payment")).toHaveLength(0);
    // Facility draws all 150, leaving 100 - 500 + 150 = -250 -> shortfall below 50 floor = 300!
    expect(r.feasible).toBe(false);
    expect(r.status).toBe("infeasible");
    expect(r.unclosedShortfall).toBe(300);
    expect(r.remainingFacilityHeadroom).toBe(0);
    expect(r.infeasibilityReasons.length).toBeGreaterThanOrEqual(2);
    // Non-polymorphic statutory accrual emits subjectTable=null, subjectId=null (satisfies DB check constraint)
    const hardHold = r.recommendations.find((x) => x.rationaleCodes.includes("sert_vade_ertelenemez"));
    expect(hardHold?.subjectTable).toBeNull();
    expect(hardHold?.subjectId).toBeNull();
    expect(hardHold?.subjectLabel).toBe("SGK 4A Primi");
  });

  it("prefers a downstream-sustainable deferral date over an intermediate date that would breach the next day", () => {
    // Opening 100, floor 0:
    // 01-02: soft vendor 500
    // 01-05: inflow +900
    // 01-06: hard loan installment -600 (so on 01-06 balance without soft vendor is 100 + 900 - 600 = 400 < 500!)
    // 01-09: inflow +500 (balance without soft vendor becomes 900 >= 500!)
    const r = optimize({
      ...base,
      openingCash: 100,
      minCashFloor: 0,
      payments: [
        pay("vendor-500", "2099-01-02", 500, false),
        {
          id: "loan-600",
          label: "Kredi Taksiti #2",
          dueDate: "2099-01-06",
          amount: 600,
          hardDeadline: true,
          subjectTable: "loan_installments",
        },
      ],
      inflows: [
        { date: "2099-01-05", amount: 900 },
        { date: "2099-01-09", amount: 500 },
      ],
      facilities: [],
    });

    expect(r.feasible).toBe(true);
    expect(r.recommendations).toHaveLength(1);
    expect(r.recommendations[0]?.actionKind).toBe("defer_payment");
    expect(r.recommendations[0]?.proposedDate).toBe("2099-01-09");
    expect(r.worstBalanceAfter).toBe(100);
  });

  it("proposes advance_payment when early supplier discount yield beats facility rate while keeping cash floor intact", () => {
    // 10,000 TRY payment due 2099-01-21 with 3% discount if paid on 2099-01-01 (20 days early -> ~54.75% annualized > 42% facility rate).
    // Discounted amount = 9,700 TRY, saving = 300 TRY; opening 20,000 - 9,700 = 10,300 >= 5,000 floor; remaining spare 5,300 repays drawn 2,000.
    const r = optimize({
      ...base,
      anchorDate: "2099-01-01",
      horizonDays: 25,
      openingCash: 20_000,
      minCashFloor: 5_000,
      drawnAmount: 2_000,
      payments: [
        {
          id: "disc-inv-01",
          label: "İskontolu Tedarikçi Faturası",
          dueDate: "2099-01-21",
          earliestDate: "2099-01-01",
          amount: 10_000,
          hardDeadline: false,
          earlyPaymentDiscountPct: 0.03,
          subjectTable: "invoices",
        },
      ],
      facilities: [{ id: "fac-ref", label: "BCH Referans", available: 50_000, interestRate: 0.42 }],
    });

    expect(r.feasible).toBe(true);
    expect(r.status).toBe("feasible");
    expect(r.recommendations).toHaveLength(2);
    expect(r.recommendations[0]).toMatchObject({
      rank: 1,
      actionKind: "advance_payment",
      subjectTable: "invoices",
      subjectId: "disc-inv-01",
      currentDate: "2099-01-21",
      proposedDate: "2099-01-01",
      amount: 9_700,
      expectedEffect: 300,
      rationaleCodes: ["erken_odeme_iskontosu", "tampon_korunuyor"],
    });
    expect(r.recommendations[1]).toMatchObject({
      rank: 2,
      actionKind: "repay_facility",
      proposedDate: "2099-01-01",
      amount: 2_000,
      expectedEffect: 2_000,
      rationaleCodes: ["fazla_nakit_geri_odeme", "tampon_korunuyor"],
    });
    expect(r.worstBalanceAfter).toBe(10_300);
  });

  it("maps recommendation provenance to canonical routes and short IDs", () => {
    const p1 = resolveRecommendationProvenance({
      subjectTable: "invoices",
      subjectId: "95c38c9e-0c10-4bb7-b2b7-5f01cd603335",
    });
    expect(p1.sourceHref).toBe("/finance/invoices");
    expect(p1.shortSubjectId).toBe("95c38c9e");

    const p2 = resolveRecommendationProvenance({ subjectTable: null, subjectId: null });
    expect(p2.sourceHref).toBe("/finance/treasury");
    expect(p2.shortSubjectId).toBeNull();
  });
});
