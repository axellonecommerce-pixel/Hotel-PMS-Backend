import { describe, expect, test } from "bun:test";
import { canTransitionPayrollRun, minimumWageCentsFor, paidByLabel, payrollAmounts, payrollExceptions, payTimeProblems, untrackedPaidCents } from "./control";

describe("controlled payroll", () => {
  test("uses one explainable equation", () => {
    expect(payrollAmounts({ regularCents: 10000, overtimeCents: 2000, doubleTimeCents: 0, adjustmentCents: -500, withholdingCents: 1000, deductionCents: 500, advanceAppliedCents: 2500, directPaymentCents: 7000 })).toMatchObject({ grossCents: 11500, takeHomeBeforeAdvanceCents: 10000, netPayCents: 7500, paymentDifferenceCents: -500, reconciled: false });
  });

  test("paid payroll is immutable except for reversal", () => {
    expect(canTransitionPayrollRun("draft", "review")).toBe(true);
    expect(canTransitionPayrollRun("approved", "paid")).toBe(true);
    expect(canTransitionPayrollRun("paid", "draft")).toBe(false);
    expect(canTransitionPayrollRun("paid", "reversed")).toBe(true);
  });

  test("raises focused blocking and variance exceptions", () => {
    const issues = payrollExceptions({ employeeId: "e1", employeeName: "Keyle", regularMinutes: 600, overtimeMinutes: 0, doubleTimeMinutes: 0, hourlyRateCents: 1500, minimumWageCents: 1690, previousMinutes: 300, previousGrossCents: 4500, grossCents: 15000, netPayCents: 15000, advanceAppliedCents: 0, openShiftCount: 1 });
    expect(issues.map((issue) => issue.code)).toEqual(["open-shift", "minimum-wage", "hours-variance", "gross-variance"]);
  });

  test("blocks an advance allocation larger than gross wages", () => {
    const issues = payrollExceptions({ employeeId: "e1", employeeName: "Keyle", regularMinutes: 60, overtimeMinutes: 0, doubleTimeMinutes: 0, hourlyRateCents: 1500, grossCents: 1500, netPayCents: 0, advanceAppliedCents: 1600 });
    expect(issues.some((issue) => issue.code === "advance-too-large" && issue.severity === "blocking")).toBe(true);
  });
});

describe("pay-time checks", () => {
  const base = { employeeName: "Kay", payType: "hourly" as const, rateCents: 1700, minimumWageCents: 1690, openShiftDates: [], alreadyPaidDates: [] };
  test("a clean payment passes", () => {
    expect(payTimeProblems(base)).toEqual({ blocking: [], belowMinimum: undefined });
  });
  test("open shifts and days paid elsewhere block payment", () => {
    const result = payTimeProblems({ ...base, openShiftDates: ["2026-12-09", "2026-12-06", "2026-12-09"], alreadyPaidDates: ["2026-12-01"] });
    expect(result.blocking).toHaveLength(2);
    expect(result.blocking[0]).toContain("2026-12-06, 2026-12-09");
    expect(result.blocking[1]).toContain("2026-12-01");
  });
  test("a rate under the minimum needs confirming, salary does not", () => {
    expect(payTimeProblems({ ...base, rateCents: 1500 }).belowMinimum).toBe("Kay's rate of $15.00/hr is below the $16.90/hr minimum wage.");
    expect(payTimeProblems({ ...base, rateCents: 1500, payType: "salary" }).belowMinimum).toBeUndefined();
    expect(payTimeProblems({ ...base, rateCents: 1500, minimumWageCents: 0 }).belowMinimum).toBeUndefined();
  });
  test("minimum wage: state, or a higher local minimum", () => {
    expect(minimumWageCentsFor("California")).toBe(1690);
    expect(minimumWageCentsFor("CA", 1850)).toBe(1850);
    expect(minimumWageCentsFor("Texas")).toBe(0);
  });
  test("wages paid before payments were recorded", () => {
    expect(untrackedPaidCents({ wagesCents: 26750, advanceAppliedCents: 0, withholdingCents: 0, deductionCents: 0 })).toBe(26750);
    expect(untrackedPaidCents({ wagesCents: 3775, advanceAppliedCents: 3775, withholdingCents: 0, deductionCents: 0 })).toBe(0);
  });
});

test("paid-by wording", () => {
  expect(paidByLabel({ paymentMethod: "Other", paidAmountCents: 0, advanceCents: 3775 })).toBe("Paid from advance");
  expect(paidByLabel({ paymentMethod: "Cash", paidAmountCents: 5000, advanceCents: 1000 })).toBe("Cash + advance");
  expect(paidByLabel({ paymentMethod: "Cash", paidAmountCents: 26750, untrackedCash: true })).toBe("Cash (before drawer tracking)");
  expect(paidByLabel({ paymentMethod: "Other", paidAmountCents: 0 })).toBe("Other");
});
