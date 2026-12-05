export type PayrollRunStatus = "draft" | "review" | "approved" | "paid" | "reversed" | "cancelled";
export type PayrollRunType = "regular" | "manual" | "off_cycle" | "correction";

export type PayrollAmounts = {
  regularCents: number;
  overtimeCents: number;
  doubleTimeCents: number;
  adjustmentCents: number;
  withholdingCents: number;
  deductionCents: number;
  advanceAppliedCents: number;
  directPaymentCents: number;
};

const whole = (value: number) => Math.max(0, Math.round(Number.isFinite(value) ? value : 0));

/** One canonical payroll equation used by the run, payment and report layers. */
export function payrollAmounts(input: PayrollAmounts) {
  const regularCents = whole(input.regularCents);
  const overtimeCents = whole(input.overtimeCents);
  const doubleTimeCents = whole(input.doubleTimeCents);
  const adjustmentCents = Math.round(Number.isFinite(input.adjustmentCents) ? input.adjustmentCents : 0);
  const grossCents = Math.max(0, regularCents + overtimeCents + doubleTimeCents + adjustmentCents);
  const withholdingCents = Math.min(grossCents, whole(input.withholdingCents));
  const deductionCents = Math.min(grossCents - withholdingCents, whole(input.deductionCents));
  const takeHomeBeforeAdvanceCents = grossCents - withholdingCents - deductionCents;
  const advanceAppliedCents = Math.min(takeHomeBeforeAdvanceCents, whole(input.advanceAppliedCents));
  const netPayCents = takeHomeBeforeAdvanceCents - advanceAppliedCents;
  const directPaymentCents = whole(input.directPaymentCents);
  return {
    regularCents, overtimeCents, doubleTimeCents, adjustmentCents, grossCents,
    withholdingCents, deductionCents, takeHomeBeforeAdvanceCents, advanceAppliedCents,
    netPayCents, directPaymentCents,
    paymentDifferenceCents: directPaymentCents - netPayCents,
    reconciled: directPaymentCents === netPayCents,
  };
}

const transitions: Record<PayrollRunStatus, PayrollRunStatus[]> = {
  draft: ["review", "cancelled"],
  review: ["draft", "approved", "cancelled"],
  approved: ["draft", "paid", "cancelled"],
  paid: ["reversed"],
  reversed: [],
  cancelled: [],
};

export function canTransitionPayrollRun(from: PayrollRunStatus, to: PayrollRunStatus) {
  return transitions[from].includes(to);
}

export type PayrollExceptionInput = {
  employeeId: string; employeeName: string; regularMinutes: number; overtimeMinutes: number; doubleTimeMinutes: number;
  hourlyRateCents: number; previousMinutes?: number; previousGrossCents?: number; grossCents: number; netPayCents: number;
  advanceAppliedCents: number; openShiftCount?: number; overlappingShiftCount?: number; minimumWageCents?: number;
};

export type PayrollException = { code: string; severity: "warning" | "blocking"; employeeId: string; title: string; detail: string };

/** Small-motel exception set: high signal, no enterprise-only noise. */
export function payrollExceptions(input: PayrollExceptionInput): PayrollException[] {
  const issues: PayrollException[] = [];
  const add = (code: string, severity: PayrollException["severity"], title: string, detail: string) => issues.push({ code, severity, employeeId: input.employeeId, title, detail });
  const minutes = input.regularMinutes + input.overtimeMinutes + input.doubleTimeMinutes;
  if (input.openShiftCount) add("open-shift", "blocking", "Missing clock-out", `${input.employeeName} has ${input.openShiftCount} open shift${input.openShiftCount === 1 ? "" : "s"}.`);
  if (input.overlappingShiftCount) add("overlap", "blocking", "Overlapping time entries", `${input.employeeName} has overlapping shifts.`);
  if (minutes <= 0 && input.grossCents > 0) add("pay-without-hours", "warning", "Pay without recorded hours", `${input.employeeName} has wages but no recorded time.`);
  if (input.minimumWageCents && input.hourlyRateCents > 0 && input.hourlyRateCents < input.minimumWageCents) add("minimum-wage", "blocking", "Rate below configured minimum", `${input.employeeName}'s hourly rate is below the configured minimum.`);
  if (input.previousMinutes && Math.abs(minutes - input.previousMinutes) / input.previousMinutes >= 0.5) add("hours-variance", "warning", "Hours changed substantially", `${input.employeeName}'s hours differ by at least 50% from the previous run.`);
  if (input.previousGrossCents && Math.abs(input.grossCents - input.previousGrossCents) / input.previousGrossCents >= 0.5) add("gross-variance", "warning", "Gross pay changed substantially", `${input.employeeName}'s gross pay differs by at least 50% from the previous run.`);
  if (input.advanceAppliedCents > input.grossCents) add("advance-too-large", "blocking", "Advance exceeds available pay", `${input.employeeName}'s advance allocation exceeds gross wages.`);
  return issues;
}
