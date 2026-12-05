import { describe, expect, test } from "bun:test";
import { canTransitionPayrollRun, payrollAmounts, payrollExceptions } from "./control";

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
