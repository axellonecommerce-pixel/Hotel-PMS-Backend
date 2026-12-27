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
  if (input.minimumWageCents && input.hourlyRateCents > 0 && input.hourlyRateCents < input.minimumWageCents) add("minimum-wage", "warning", "Rate below configured minimum", `${input.employeeName}'s hourly rate is below the configured minimum.`);
  if (input.previousMinutes && Math.abs(minutes - input.previousMinutes) / input.previousMinutes >= 0.5) add("hours-variance", "warning", "Hours changed substantially", `${input.employeeName}'s hours differ by at least 50% from the previous run.`);
  if (input.previousGrossCents && Math.abs(input.grossCents - input.previousGrossCents) / input.previousGrossCents >= 0.5) add("gross-variance", "warning", "Gross pay changed substantially", `${input.employeeName}'s gross pay differs by at least 50% from the previous run.`);
  if (input.advanceAppliedCents > input.grossCents) add("advance-too-large", "blocking", "Advance exceeds available pay", `${input.employeeName}'s advance allocation exceeds gross wages.`);
  return issues;
}

/**
 * State minimum wage the server enforces, in cents an hour. Only California
 * is listed so far; a city or county minimum (Settings › Payroll) wins when higher.
 */
const STATE_MINIMUM_WAGE_CENTS: Record<string, number> = { ca: 1690, california: 1690 };
export function minimumWageCentsFor(state: string | null | undefined, localMinimumCents?: number | null) {
  return Math.max(STATE_MINIMUM_WAGE_CENTS[(state ?? "").trim().toLowerCase()] ?? 0, localMinimumCents ?? 0);
}

/**
 * What was handed over for a wage paid before cash and bank payments were
 * recorded (no payment and no cash movement on file): the wages less what
 * advances, withholding and deductions covered.
 */
export function untrackedPaidCents(input: { wagesCents: number; advanceAppliedCents: number; withholdingCents: number; deductionCents: number }) {
  return Math.max(0, input.wagesCents - input.advanceAppliedCents - input.withholdingCents - input.deductionCents);
}

export type PayTimeCheckInput = {
  employeeName: string; payType: "hourly" | "salary"; rateCents: number; minimumWageCents: number;
  /** Work dates in the pay period with a shift that has no clock-out. */
  openShiftDates: string[];
  /** Work dates in the pay period with clocked time that another paid pay already covers. */
  alreadyPaidDates: string[];
};
export type PayTimeProblems = { blocking: string[]; belowMinimum?: string };

/**
 * Checks before a wage is marked paid. Open shifts and days paid elsewhere
 * block the payment; a rate under the minimum wage needs the owner to confirm.
 */
export function payTimeProblems(input: PayTimeCheckInput): PayTimeProblems {
  const blocking: string[] = [];
  const dates = (list: string[]) => [...new Set(list)].sort().join(", ");
  if (input.openShiftDates.length) blocking.push(`${input.employeeName} has a shift with no clock-out on ${dates(input.openShiftDates)}. Add the clock-out time first.`);
  if (input.alreadyPaidDates.length) blocking.push(`${input.employeeName}'s time on ${dates(input.alreadyPaidDates)} is already paid in another pay period. Reload Payroll so those hours are not paid twice.`);
  const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  const belowMinimum = input.payType === "hourly" && input.minimumWageCents > 0 && input.rateCents > 0 && input.rateCents < input.minimumWageCents
    ? `${input.employeeName}'s rate of ${money(input.rateCents)}/hr is below the ${money(input.minimumWageCents)}/hr minimum wage.`
    : undefined;
  return { blocking, belowMinimum };
}

/**
 * How a paid wage was paid, in words. Wages an advance fully covered were
 * saved as "Other" with no cash moved; they read "Paid from advance".
 * The frontend has the same rule (lib/payroll/paid-by.ts).
 */
export function paidByLabel(pay: { paymentMethod?: string | null; paidAmountCents?: number; advanceCents?: number; untrackedCash?: boolean }) {
  const handed = pay.paidAmountCents ?? 0;
  const advance = pay.advanceCents ?? 0;
  if (pay.untrackedCash) return "Cash (before drawer tracking)";
  if (handed === 0 && advance > 0) return "Paid from advance";
  const method = pay.paymentMethod || "—";
  return advance > 0 ? `${method} + advance` : method;
}
