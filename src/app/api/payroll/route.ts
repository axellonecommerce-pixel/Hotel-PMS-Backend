import type { TransactionSql } from "postgres";
import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { postProductionLedger, propertyBusinessDate } from "@/server/finance/production-finance";
import { BankAccountError, bankAccountFor, CASH_ACCOUNTS, CASH_SOURCES, creditAccountFor, isBankMethod, payOut, reverseCashOut, type CashSource } from "@/server/finance/cash-sources";
import { ShiftRequiredError } from "@/server/finance/shift-guard";
import { grossPayCents, payForPeriod, roomPay, splitWorkedMinutes, type PayChange, type WorkDay } from "@/server/payroll/pay-calculation";
import { roomsCleanedCountSql } from "@/server/housekeeping/rooms-cleaned";
import { hoursOwed } from "@/server/payroll/hours-owed";
import { withIdempotency } from "@/server/http/idempotency";
import { withRequestContext } from "@/server/db/request-context";
import { minimumWageCentsFor, payrollAmounts, payTimeProblems, untrackedPaidCents } from "@/server/payroll/control";

const PAYROLL_PAYMENT_METHODS = ["Cash", "Check", "Direct deposit", "Other"] as const;
const updateSchema = z.union([
  // Checked first. The status update below is strict, so a request with
  // invalid hours is refused instead of being read as a status change.
  // Delete a pay entry entered by mistake. It stays deleted: Payroll does
  // not count that employee in that period again. Paid pay is never deleted.
  z.object({ action: z.literal("delete"), id: z.string().uuid() }),
  // Hours typed in for a pay period the time clock did not record (for
  // example before the employee was set up); null goes back to the clock.
  z.object({
    action: z.literal("hours"),
    id: z.string().uuid(),
    hours: z.object({
      regularMinutes: z.number().int().min(0).max(744 * 60),
      overtimeMinutes: z.number().int().min(0).max(744 * 60),
      doubleTimeMinutes: z.number().int().min(0).max(744 * 60),
    }).nullable(),
  }),
  z.object({
    action: z.literal("advance"),
    id: z.string().uuid(), employeeId: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    amountCents: z.number().int().min(1).max(10_000_000),
    paymentMethod: z.enum(PAYROLL_PAYMENT_METHODS), cashSource: z.enum(CASH_SOURCES).optional(),
    bankAccountId: z.string().uuid().optional(), note: z.string().trim().max(500).optional(),
    advanceType: z.enum(["advance", "overpayment", "partial_pay"]).optional(), allocationStrategy: z.enum(["unallocated", "oldest", "linked"]).optional(), linkedEntryIds: z.array(z.string().uuid()).max(100).optional(),
  }),
  // Money taken before payday: the part she has earned is her pay taken
  // early, the rest an advance. Both are recorded together, or neither.
  z.object({
    action: z.literal("give-money"), employeeId: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    paymentMethod: z.enum(PAYROLL_PAYMENT_METHODS), cashSource: z.enum(CASH_SOURCES).optional(),
    bankAccountId: z.string().uuid().optional(), note: z.string().trim().max(400).optional(),
    earned: z.object({ id: z.string().uuid(), amountCents: z.number().int().min(1).max(10_000_000) }).optional(),
    advance: z.object({ id: z.string().uuid(), amountCents: z.number().int().min(1).max(10_000_000) }).optional(),
  }).refine((value) => value.earned || value.advance, { message: "Enter the amount given." })
    .refine((value) => !value.earned || !value.advance || value.earned.id !== value.advance.id, { message: "Each part needs its own id." }),
  z.object({
    action: z.literal("advance-repayment"), id: z.string().uuid(), employeeId: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    amountCents: z.number().int().min(1).max(10_000_000), paymentMethod: z.enum(PAYROLL_PAYMENT_METHODS),
    cashDestination: z.enum(CASH_SOURCES).optional(), bankAccountId: z.string().uuid().optional(), note: z.string().trim().max(500).optional(), advanceId: z.string().uuid().optional(),
  }),
  z.object({
    id: z.string().uuid(),
    status: z.enum(["Pending", "Approved", "Paid"]).optional(),
    adjustmentCents: z.number().int().min(-10_000_000).max(10_000_000).optional(),
    // Part of adjustmentCents: tips and a bonus paid with this pay (shown as their own lines).
    tipsCents: z.number().int().min(0).max(10_000_000).optional(),
    bonusCents: z.number().int().min(0).max(10_000_000).optional(),
    paymentMethod: z.enum(PAYROLL_PAYMENT_METHODS).optional(),
    paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    // Required when paid in cash: the Cash Drop drawer or the safe.
    cashSource: z.enum(CASH_SOURCES).optional(),
    // Paid by check or direct deposit: the bank account it came out of.
    bankAccountId: z.string().uuid().optional(),
    // What was actually handed over (take-home: gross less withheld tax and
    // advances taken back). Defaults to the gross pay.
    paidAmountCents: z.number().int().min(0).max(10_000_000).optional(),
    withholdingCents: z.number().int().min(0).max(10_000_000).optional(),
    deductionCents: z.number().int().min(0).max(10_000_000).optional(),
    advanceAppliedCents: z.number().int().min(0).max(10_000_000).optional(),
    // The owner confirmed paying a rate below the minimum wage.
    confirmBelowMinimum: z.boolean().optional(),
  }).strict(),
  // Pay setup: hourly (rate × clocked hours) or a fixed salary per pay period.
  z.object({
    action: z.literal("employee"),
    employeeId: z.string().uuid(),
    payType: z.enum(["hourly", "salary"]),
    hourlyRateCents: z.number().int().min(0).max(100_000),
    salaryCents: z.number().int().min(0).max(10_000_000).optional(),
  }),
]);
type StoredPayroll = { payroll?: { frequency?: string; weekStartDay?: number; payDay?: number; localMinimumWageCents?: number }; property?: { state?: string }; employees?: Array<{ name?: string; payChanges?: PayChange[]; startDate?: string; payFrequency?: string; weekStartDay?: number; payDay?: number; roomRateCents?: number }> };
const PAY_FREQUENCIES = ["Manual", "Weekly", "Biweekly", "Semi-monthly", "Monthly"];

type ManualHours = { regularMinutes: number; overtimeMinutes: number; doubleTimeMinutes: number };
/** Room pay worked out with the pay: rooms paid, the rate a room, and the overtime on it (stored so paid pay keeps it). */
type EntryMeta = { adjustmentCents?: number; status?: string; doubleTimeMinutes?: number; manualHours?: ManualHours; removed?: boolean; rooms?: number; roomRateCents?: number; roomPayCents?: number; roomOvertimeCents?: number; tipsCents?: number; bonusCents?: number };
/** Room pay on a pay line, for the screen and the stub (nothing when there is none). */
const roomFields = (meta: EntryMeta) =>
  meta.roomPayCents ? { roomsPaid: meta.rooms ?? 0, roomRateCents: meta.roomRateCents ?? 0, roomPayCents: meta.roomPayCents, roomOvertimeCents: meta.roomOvertimeCents ?? 0 } : {};
/** Tips and bonus inside the adjustment, when there are any. */
const extraFields = (meta: EntryMeta) => ({ ...(meta.tipsCents ? { tipsCents: meta.tipsCents } : {}), ...(meta.bonusCents ? { bonusCents: meta.bonusCents } : {}) });
/** Back-dated start dates create pay periods up to this far back. */
const SCHEDULE_DAYS = 400;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rangeSchema = z.object({ start: isoDate.optional(), end: isoDate.optional() }).refine((value) => {
  if (!value.start && !value.end) return true;
  if (!value.start || !value.end || value.end < value.start) return false;
  return (Date.parse(value.end) - Date.parse(value.start)) / 86_400_000 <= 93;
});

function shiftDate(date: string, days: number) {
  const next = new Date(`${date}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

/** Weekly and biweekly periods start on `weekStart` (0 Sunday … 6 Saturday; Monday by default). */
function datesForPeriod(today: string, frequency: string, weekStart = 1) {
  const date = new Date(`${today}T12:00:00Z`);
  const ymd = (value: Date) => value.toISOString().slice(0, 10);
  if (frequency.toLowerCase().includes("semi")) {
    const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() <= 15 ? 1 : 16));
    const end = date.getUTCDate() <= 15 ? new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 15)) : new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
    return { start: ymd(start), end: ymd(end) };
  }
  // Checked after semi-monthly, whose name also contains "monthly".
  if (frequency.toLowerCase().includes("monthly")) {
    const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
    const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
    return { start: ymd(start), end: ymd(end) };
  }
  const days = frequency.toLowerCase().includes("biweekly") ? 14 : 7;
  // 2000-01-02 was a Sunday; Monday (the default) keeps the 2000-01-03 anchor.
  const epoch = Date.UTC(2000, 0, 2 + weekStart);
  const day = Math.floor(date.getTime() / 86_400_000);
  const offset = ((day - Math.floor(epoch / 86_400_000)) % days + days) % days;
  const start = new Date(date.getTime() - offset * 86_400_000);
  const end = new Date(start.getTime() + (days - 1) * 86_400_000);
  return { start: ymd(start), end: ymd(end) };
}

/**
 * Salary for a period, leaving out days before the start date and days
 * already paid in another period. A full period always pays the full salary,
 * whatever the month's length. A part period is prorated on a fixed period
 * length: 30 days a month and 15 a half-month, so a day is worth the same in
 * a 30- or 31-day month (weekly: 7, biweekly: 14).
 */
function salaryNotYetPaid(salaryCents: number, period: { start: string; end: string }, startDate: string | undefined, paid: (date: string) => boolean, frequency: string, fullPeriod = true) {
  let days = 0;
  let owed = 0;
  for (let date = period.start; date <= period.end; date = shiftDate(date, 1)) {
    days += 1;
    if ((!startDate || date >= startDate) && !paid(date)) owed += 1;
  }
  if (owed === days && fullPeriod) return salaryCents;
  const basis = /semi/i.test(frequency) ? 15 : /month/i.test(frequency) ? 30 : days;
  return Math.round(salaryCents * Math.min(1, owed / basis));
}

/**
 * When a period is paid: for weekly and biweekly pay, the first chosen pay day
 * (0 Sunday … 6 Saturday) after the period ends; otherwise 3 days after it.
 */
function payDateFor(end: string, frequency: string, payDay: number | undefined) {
  const weekly = /weekly/i.test(frequency) && !/semi/i.test(frequency);
  if (!weekly || payDay === undefined) return shiftDate(end, 3);
  const endDay = new Date(`${end}T12:00:00Z`).getUTCDay();
  return shiftDate(end, ((payDay - endDay + 6) % 7) + 1);
}
const weekdayOf = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6 ? value : undefined;

/**
 * Columns for wages paid before payments were recorded: whether any payment
 * or cash movement is on file, and what advances and withholding covered.
 */
const UNTRACKED_PAY_SQL = `(exists(select 1 from payroll_payments x where x.payroll_entry_id=pe.id)
    or exists(select 1 from cash_movements cmr where cmr.property_id=pe.property_id and cmr.resource_type='payroll' and cmr.resource_id=pe.id)) as "moneyRecorded",
  greatest(coalesce(pe.advance_applied_cents,0),coalesce((select sum(case when a.allocation_type='reversal' then -a.amount_cents else a.amount_cents end)
    from payroll_advance_allocations a where a.payroll_entry_id=pe.id and a.allocation_type in ('payroll','reversal')),0))::int as "advanceCoveredCents",
  (coalesce(pe.withholding_cents,0)+coalesce(pe.deduction_cents,0))::int as "withheldCents",
  coalesce(pe.withholding_cents,0)::int as "withholdingCents",coalesce(pe.deduction_cents,0)::int as "deductionCents"`;
type UntrackedPay = { withholdingCents: number; deductionCents: number; paid: boolean; paymentMethod: string | null; cashSource: string | null; grossPayCents: number; paidAmountCents: number; moneyRecorded: boolean; advanceCoveredCents: number; withheldCents: number };
/**
 * What was paid, and whether it was cash paid before the drawer and safe
 * were tracked (no source and no cash movement): then the wages less what
 * advances and withholding covered, rather than $0.
 */
function paidAmount(entry: UntrackedPay, adjustmentCents: number) {
  // What paid pay recorded, for pay stubs: advance taken back, tax withheld, deductions.
  const recorded = entry.paid ? { recordedAdvanceCents: entry.advanceCoveredCents, withholdingCents: entry.withholdingCents, deductionCents: entry.deductionCents } : {};
  if (!entry.paid || entry.moneyRecorded) return { ...recorded, paidAmountCents: Math.max(0, entry.paidAmountCents), untrackedCash: false };
  const cents = untrackedPaidCents({ wagesCents: entry.grossPayCents + adjustmentCents, advanceAppliedCents: entry.advanceCoveredCents, withholdingCents: entry.withheldCents, deductionCents: 0 });
  return { ...recorded, paidAmountCents: cents, untrackedCash: cents > 0 && entry.paymentMethod === "Cash" && !entry.cashSource };
}

function parseDescription(value: string | null): EntryMeta {
  try { const parsed = value ? JSON.parse(value) as unknown : {}; return parsed && typeof parsed === "object" ? parsed as EntryMeta : {}; }
  catch { return {}; }
}

type Employee = { id: string; name: string | null; role: string | null; hourlyRateCents: number | null; payType: string | null; salaryCents: number | null; active: boolean };
type Tx = TransactionSql<Record<string, never>>;

type PeriodRow = { id: string; start: string; end: string; status: string };
type PayrollSetup = {
  payChanges: Map<string, PayChange[]>;
  startDates: Map<string, string>;
  /** Each employee's own pay schedule (Settings › Employees, else the motel's). */
  frequencyOf: Map<string, string>;
  /** The period Payroll shows for each employee. */
  shownPeriodOf: Map<string, string>;
  /** Each employee's first day of the workweek and of weekly pay periods (0 Sunday … 6 Saturday). */
  weekStartOf: Map<string, number>;
  /** Pay per room cleaned, by employee name (Settings › Employees); none: no room pay. */
  roomRateOf?: Map<string, number>;
};
/** True when the period is one of the schedule's own periods (not a custom range or another schedule's). */
const onSchedule = (period: { start: string; end: string }, frequency: string, weekStart: number) => {
  const dates = datesForPeriod(period.start, frequency, weekStart);
  return dates.start === period.start && dates.end === period.end;
};
const nameKey = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

/**
 * Unpaid pay nobody has touched: not approved, no adjustment, no hours typed
 * in, not deleted, not in a pay run, and nothing (a payment, advance,
 * allocation or correction) points at it. Payroll worked it out only to show
 * it, so it can be worked out again.
 */
const UNTOUCHED_UNPAID_SQL = `not pe.paid and pe.payroll_run_id is null
  and (case when pe.description ~ '^\\s*\\{' then
    coalesce(pe.description::jsonb->>'status','Pending') <> 'Approved'
    and coalesce((pe.description::jsonb->>'adjustmentCents')::int,0) = 0
    and coalesce(jsonb_typeof(pe.description::jsonb->'manualHours'),'null') <> 'object'
    and not coalesce((pe.description::jsonb->>'removed')::boolean,false)
  else true end)
  and not exists (select 1 from payroll_payments x where x.payroll_entry_id=pe.id)
  and not exists (select 1 from payroll_advance_allocations x where x.payroll_entry_id=pe.id)
  and not exists (select 1 from payroll_corrections x where x.payroll_entry_id=pe.id)
  and not exists (select 1 from employee_advances x where pe.id = any(x.linked_entry_ids))`;

type AdvanceInput = {
  id: string; employeeId: string; date: string; amountCents: number; paymentMethod: (typeof PAYROLL_PAYMENT_METHODS)[number];
  cashSource?: CashSource; bankAccountId?: string; note?: string;
  advanceType?: "advance" | "overpayment" | "partial_pay"; allocationStrategy?: "unallocated" | "oldest" | "linked"; linkedEntryIds?: string[];
};
/** Money handed to an employee ahead of pay: cash out, ledger, and the advance record. A repeated id does nothing. */
async function recordAdvance(tx: Tx, session: { propertyId: string; authUserId?: string }, employeeName: string, input: AdvanceInput) {
  const [exists] = await tx`select 1 from employee_advances where property_id=${session.propertyId}::uuid and (id=${input.id}::uuid or legacy_settings_id=${input.id})`;
  if (exists) return;
  const employee = { name: employeeName };
  const bankAccount = isBankMethod(input.paymentMethod) ? await bankAccountFor(tx, session.propertyId, input.bankAccountId) : null;
  const source = input.cashSource ?? (bankAccount ? "bank" as const : null);
  if (source) await payOut(tx, {
    propertyId: session.propertyId, authUserId: session.authUserId, source, bankAccount,
    amountCents: input.amountCents, kind: "payroll", resourceType: "payroll-advance", resourceId: input.id,
    paidTo: employee.name, reason: "Employee advance", description: `${employee.name} · payroll advance${input.note ? ` · ${input.note}` : ""}`,
  });
  await postProductionLedger(tx, {
    propertyId: session.propertyId, businessDate: input.date, resourceType: "payroll-advance", resourceId: input.id,
    description: `Advance paid to ${employee.name}`, debitAccount: "Employee Advances",
    creditAccount: creditAccountFor(input.paymentMethod, input.cashSource ?? null, bankAccount), amountCents: input.amountCents,
  });
  await tx`
    insert into employee_advances(id,property_id,employee_id,advance_type,issued_on,amount_cents,payment_method,cash_source,bank_account_id,allocation_strategy,linked_entry_ids,note,created_by_auth_user_id,legacy_settings_id)
    values(${input.id}::uuid,${session.propertyId}::uuid,${input.employeeId}::uuid,${input.advanceType ?? "advance"},${input.date}::date,${input.amountCents},${input.paymentMethod},${input.cashSource ?? null},${bankAccount?.id ?? null}::uuid,${input.allocationStrategy ?? "unallocated"},${input.linkedEntryIds ?? []}::uuid[],${input.note ?? null},${session.authUserId ?? null}::uuid,${input.id})
    on conflict(property_id,legacy_settings_id) do nothing
  `;
}

/**
 * A custom date range is only for checking hours (or, for Manual staff,
 * choosing what to pay). Its untouched pay is removed once nobody has looked
 * at it for an hour, with the range itself, so looking leaves nothing behind.
 */
async function clearLooseCustomRanges(tx: Tx, propertyId: string, keepPeriodIds: string[]) {
  await tx`
    delete from payroll_entries pe using pay_periods pp
    where pp.id=pe.pay_period_id and pe.property_id=${propertyId}::uuid and pp.status='custom'
      and not (pp.id = any(${keepPeriodIds}::uuid[])) and pe.updated_at < now() - interval '1 hour'
      and ${tx.unsafe(UNTOUCHED_UNPAID_SQL)}
  `;
  await tx`
    delete from pay_periods pp
    where pp.property_id=${propertyId}::uuid and pp.status='custom' and not (pp.id = any(${keepPeriodIds}::uuid[]))
      and not exists (select 1 from payroll_entries pe where pe.pay_period_id=pp.id)
      and not exists (select 1 from payroll_runs pr where pr.pay_period_id=pp.id)
  `;
}


/**
 * Recount unpaid entries of the given periods from the time clock: regular,
 * overtime and double time by the property's state, or the fixed salary.
 * A paid entry keeps exactly what was paid, and hours typed in for a period
 * replace the time clock for it.
 *
 * Each employee is paid on their own pay schedule. With a start date
 * (Settings › Employees) they have every period of it from that date on and
 * nothing before it; without one, the period Payroll shows and periods where
 * they already have an entry. A custom date range counts for the employees
 * shown in it. Inactive employees get no new pay (what they have is kept),
 * and a deleted entry is never counted again.
 */
async function recountPeriods(tx: Tx, propertyId: string, state: string, employees: Employee[], periods: PeriodRow[], setup: PayrollSetup) {
  if (!periods.length) return;
  const periodIds = periods.map((period) => period.id);
  const existing = await tx<Array<{ periodId: string; employeeId: string; description: string | null; paid: boolean }>>`
    select pay_period_id as "periodId",employee_id as "employeeId",description,paid from payroll_entries
    where property_id=${propertyId}::uuid and pay_period_id = any(${periodIds}::uuid[])
  `;
  const existingByKey = new Map(existing.map((entry) => [`${entry.periodId}|${entry.employeeId}`, entry]));
  // Whole workweeks around the periods, whatever day each employee's week starts.
  const from = shiftDate(periods.reduce((min, period) => period.start < min ? period.start : min, periods[0].start), -6);
  const to = shiftDate(periods.reduce((max, period) => period.end > max ? period.end : max, periods[0].end), 6);
  const worked = await tx<Array<{ employeeId: string; date: string; minutes: number; rooms: number }>>`
    select te.employee_id as "employeeId", te.work_date::text as date,
      sum(greatest(0,extract(epoch from (te.clock_out_at-te.clock_in_at))/60-te.break_minutes))::int as minutes,
      sum(${tx.unsafe(roomsCleanedCountSql("te"))})::int as rooms
    from time_entries te
    where te.property_id=${propertyId}::uuid and te.clock_out_at is not null and te.work_date between ${from}::date and ${to}::date
    group by 1,2
  `;
  const roomsOn = new Map(worked.map((row) => [`${row.employeeId}|${row.date}`, row.rooms] as const));
  // Days already paid in another period (for example after the week start
  // changed) are never paid again: neither their hours nor their salary.
  const paidRanges = await tx<Array<{ employeeId: string; periodId: string; start: string; end: string; description: string | null }>>`
    select pe.employee_id as "employeeId",pe.pay_period_id as "periodId",pp.starts_on::text as start,
      least(pp.ends_on,coalesce(pe.paid_on,pp.ends_on))::text as "end",pe.description
    from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
    where pe.property_id=${propertyId}::uuid and pe.paid and pp.ends_on >= ${from}::date and pp.starts_on <= ${to}::date
  `;
  const paidDay = (employeeId: string, periodId: string, date: string) => paidRanges.some((range) => range.employeeId === employeeId && range.periodId !== periodId && range.start <= date && date <= range.end && !parseDescription(range.description).removed);
  const daysByEmployee = new Map<string, WorkDay[]>();
  for (const row of worked) daysByEmployee.set(row.employeeId, [...(daysByEmployee.get(row.employeeId) ?? []), { date: row.date, minutes: row.minutes }]);
  const notEmployedYet: Array<{ period: string; employee: string }> = [];
  const rows = periods.flatMap((period) => employees.flatMap((employee) => {
    const key = `${period.id}|${employee.id}`;
    const startDate = setup.startDates.get(nameKey(employee.name));
    const current = existingByKey.get(key);
    const shown = setup.shownPeriodOf.get(employee.id) === period.id;
    const meta = parseDescription(current?.description ?? null);
    // An untouched unpaid entry left from an earlier schedule is removed.
    const untouched = current && !current.paid && meta.status !== "Approved" && !meta.adjustmentCents && !meta.manualHours;
    // Deleted pay is never counted again. An inactive employee gets no new
    // pay, and pay they already have is kept as it is (to pay or delete).
    if (meta.removed || !employee.active) return [];
    let counted: boolean;
    if (startDate && startDate > period.end) counted = false;
    else if (period.status === "custom" || period.status === "partial") counted = shown || Boolean(current);
    else if (!onSchedule(period, setup.frequencyOf.get(employee.id) ?? "Semi-monthly", setup.weekStartOf.get(employee.id) ?? 1)) counted = false;
    else counted = shown || Boolean(startDate) || Boolean(current);
    if (!counted) {
      if (current && !current.paid && ((startDate && startDate > period.end) || (period.status !== "custom" && untouched))) notEmployedYet.push({ period: period.id, employee: employee.id });
      return [];
    }
    const pay = payForPeriod(employee, setup.payChanges.get(nameKey(employee.name)), period.start);
    const salaried = pay.payType === "salary";
    const unpaidDays = (daysByEmployee.get(employee.id) ?? []).filter((day) => !paidDay(employee.id, period.id, day.date));
    const split = splitWorkedMinutes(unpaidDays, period.start, period.end, state, setup.weekStartOf.get(employee.id) ?? 1);
    const rate = salaried ? pay.salary : pay.hourly;
    const manual = salaried ? undefined : meta.manualHours;
    // Salaried (exempt) staff are paid the same amount each pay period.
    const hours = salaried ? { regularMinutes: split.regularMinutes + split.overtimeMinutes + split.doubleTimeMinutes, overtimeMinutes: 0, doubleTimeMinutes: 0 } : manual ?? split;
    // Rooms cleaned on her unpaid days in the period (hourly staff with a room rate).
    const roomRate = salaried ? 0 : setup.roomRateOf?.get(nameKey(employee.name)) ?? 0;
    const roomCount = roomRate ? unpaidDays.filter((day) => day.date >= period.start && day.date <= period.end).reduce((sum, day) => sum + (roomsOn.get(`${employee.id}|${day.date}`) ?? 0), 0) : 0;
    const rooms = roomPay(hours, roomCount, roomRate);
    return [{
      period: period.id, employee: employee.id, type: salaried ? "salary" : "hourly", regular: hours.regularMinutes, overtime: hours.overtimeMinutes,
      double: hours.doubleTimeMinutes, rate, gross: salaried ? salaryNotYetPaid(rate, period, startDate, (date) => paidDay(employee.id, period.id, date), period.status === "custom" ? "custom" : setup.frequencyOf.get(employee.id) ?? "Weekly", period.status !== "partial") : grossPayCents(hours, rate) + rooms.roomCents + rooms.overtimeCents,
      rooms: rooms.roomCents ? roomCount : 0, roomRate: rooms.roomCents ? roomRate : 0, roomPay: rooms.roomCents, roomOvertime: rooms.overtimeCents,
    }];
  }));
  // A start date moved later, or a changed pay schedule, removes unpaid pay that no longer applies.
  if (notEmployedYet.length) await tx`
    delete from payroll_entries pe using jsonb_to_recordset(${tx.json(notEmployedYet)}) as x(period uuid,employee uuid)
    where pe.property_id=${propertyId}::uuid and pe.pay_period_id=x.period and pe.employee_id=x.employee and pe.paid=false
  `;
  if (!rows.length) return;
  await tx`
    insert into payroll_entries (property_id,pay_period_id,employee_id,calculation_type,regular_minutes,overtime_minutes,rate_cents,description,gross_pay_cents,paid)
    select ${propertyId}::uuid,x.period,x.employee,x.type,x.regular,x.overtime,x.rate,
      jsonb_build_object('adjustmentCents',0,'status','Pending','doubleTimeMinutes',x.double,'rooms',x.rooms,'roomRateCents',x."roomRate",'roomPayCents',x."roomPay",'roomOvertimeCents',x."roomOvertime")::text,x.gross,false
    from jsonb_to_recordset(${tx.json(rows)}) as x(period uuid,employee uuid,type text,regular int,overtime int,double int,rate int,gross int,rooms int,"roomRate" int,"roomPay" int,"roomOvertime" int)
    on conflict (pay_period_id,employee_id) where payroll_run_id is null do update set calculation_type=excluded.calculation_type,regular_minutes=excluded.regular_minutes,
      overtime_minutes=excluded.overtime_minutes,rate_cents=excluded.rate_cents,gross_pay_cents=excluded.gross_pay_cents,
      description=((case when payroll_entries.description ~ '^\s*\{' then payroll_entries.description else '{}' end)::jsonb || jsonb_build_object('doubleTimeMinutes',(excluded.description::jsonb)->'doubleTimeMinutes',
        'rooms',(excluded.description::jsonb)->'rooms','roomRateCents',(excluded.description::jsonb)->'roomRateCents',
        'roomPayCents',(excluded.description::jsonb)->'roomPayCents','roomOvertimeCents',(excluded.description::jsonb)->'roomOvertimeCents'))::text,
      updated_at=now()
    where payroll_entries.paid=false
  `;
}

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    if (!hasProductionDatabase()) return Response.json({ employees: [], entries: [], history: [] });
    const params = new URL(request.url).searchParams;
    const parsedRange = rangeSchema.safeParse({ start: params.get("startDate") ?? undefined, end: params.get("endDate") ?? undefined });
    if (!parsedRange.success) return Response.json({ error: "Choose a payroll date range of up to 93 days." }, { status: 400 });
    const range = parsedRange.data.start && parsedRange.data.end ? { start: parsedRange.data.start, end: parsedRange.data.end } : null;
    const result = await productionSql().begin(async (tx) => {
      const [configured] = await tx<Array<{ value: StoredPayroll; region: string | null }>>`
        select ps.value,p.region from properties p
        left join property_settings ps on ps.property_id=p.id and ps.key='application_settings'
        where p.id=${session.propertyId}::uuid
      `;
      // The screen sends the schedule it shows, so a change applies before Settings finishes saving.
      const requested = params.get("frequency") ?? "";
      const frequency = PAY_FREQUENCIES.includes(requested) ? requested : configured?.value?.payroll?.frequency ?? "Semi-monthly";
      const manualPayroll = frequency === "Manual";
      // Overtime follows the state the property is registered in.
      const state = configured?.value?.property?.state || configured?.region || "";
      // Week start and pay day: the screen sends what it shows, like the frequency.
      const paramDay = (name: string) => { const raw = params.get(name); return raw === null || raw === "" ? undefined : weekdayOf(Number(raw)); };
      const weekStart = paramDay("weekStart") ?? weekdayOf(configured?.value?.payroll?.weekStartDay) ?? 1;
      const payDay = params.has("payDay") ? paramDay("payDay") : weekdayOf(configured?.value?.payroll?.payDay);
      const today = await propertyBusinessDate(tx, session.propertyId);
      const currentDates = manualPayroll ? range ?? { start: today, end: today } : datesForPeriod(today, frequency, weekStart);
      const previousDates = manualPayroll ? currentDates : datesForPeriod(shiftDate(currentDates.start, -1), frequency, weekStart);
      const sameDates = (one: { start: string; end: string }, two: { start: string; end: string }) => one.start === two.start && one.end === two.end;
      // Staff can run payroll for any dates; This period / Last period show
      // each employee's own current or last period.
      const mode = manualPayroll ? "custom" : !range || sameDates(range, currentDates) ? "current" : sameDates(range, previousDates) ? "previous" : "custom";
      // Keep inactive employees in this response too. Their historical pay
      // entries remain part of payroll and omitting them leaves the frontend
      // with an entry whose employee cannot be resolved.
      // Payroll is for the people added under Settings › Employees. A staff
      // sign-in (Users & Roles) also has an employee record; it is left out
      // unless the same person is added as an employee.
      const settingsEmployees = Array.isArray(configured?.value?.employees) ? configured.value.employees : [];
      const payrollNames = settingsEmployees.map((employee) => nameKey(employee?.name)).filter(Boolean);
      const employees = await tx<Employee[]>`
        select id,name,job_role as role,hourly_rate_cents as "hourlyRateCents",pay_method as "payType",fixed_rate_cents as "salaryCents",active
        from employees where property_id=${session.propertyId}::uuid
          and lower(name) = any(${payrollNames}::text[])
        order by active desc,name
      `;
      const payrollIds = employees.map((employee) => employee.id);
      const settingsByName = new Map(settingsEmployees.filter((employee) => employee?.name).map((employee) => [nameKey(employee.name), employee] as const));
      const payChanges = new Map([...settingsByName].filter(([, employee]) => Array.isArray(employee.payChanges)).map(([name, employee]) => [name, employee.payChanges!] as const));
      const roomRateOf = new Map([...settingsByName]
        .filter(([, employee]) => Number.isInteger(employee.roomRateCents) && employee.roomRateCents! > 0 && employee.roomRateCents! <= 100_000)
        .map(([name, employee]) => [name, employee.roomRateCents!] as const));
      const startDates = new Map([...settingsByName]
        .filter(([, employee]) => typeof employee.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(employee.startDate))
        .map(([name, employee]) => [name, employee.startDate!] as const));
      const frequencyOf = new Map(employees.map((employee) => {
        const own = settingsByName.get(nameKey(employee.name))?.payFrequency;
        return [employee.id, own && PAY_FREQUENCIES.includes(own) ? own : frequency] as const;
      }));
      // Manual payroll is deliberately read-only until staff choose explicit
      // dates or start a controlled run. Opening the screen must never create
      // a pay period for an employee configured as "Manual / no schedule".
      if (manualPayroll && !range) {
        const manualHistory = await tx<Array<{ id: string; employeeId: string; regularMinutes: number; overtimeMinutes: number; hourlyRateCents: number; grossPayCents: number; calculationType: string; description: string | null; paid: boolean; paidOn: string | null; paymentMethod: string | null; paidAmountCents: number; cashSource: string | null; bankAccountId: string | null; moneyRecorded: boolean; advanceCoveredCents: number; withheldCents: number; withholdingCents: number; deductionCents: number; periodId: string; startsOn: string; endsOn: string; payDate: string; periodStatus: string; roomsCleaned: number }>>`
          select pe.id,pe.employee_id as "employeeId",pe.regular_minutes as "regularMinutes",coalesce(pe.overtime_minutes,0)::int as "overtimeMinutes",coalesce(pe.rate_cents,0)::int as "hourlyRateCents",
            pe.gross_pay_cents as "grossPayCents",pe.calculation_type as "calculationType",pe.description,pe.paid,pe.paid_on::text as "paidOn",pe.payment_method as "paymentMethod",
            coalesce((select sum(case when ppmt.status='completed' then ppmt.amount_cents when ppmt.status='reversed' then -ppmt.amount_cents else 0 end) from payroll_payments ppmt where ppmt.payroll_entry_id=pe.id),
              (select sum(case when cm.kind='payroll' then cm.amount_cents when cm.kind='reversal' then -cm.amount_cents else 0 end) from cash_movements cm where cm.property_id=pe.property_id and cm.resource_type='payroll' and cm.resource_id=pe.id),0)::int as "paidAmountCents",
            pe.cash_source as "cashSource",pe.bank_account_id as "bankAccountId",${tx.unsafe(UNTRACKED_PAY_SQL)},pe.pay_period_id as "periodId",pp.starts_on::text as "startsOn",pp.ends_on::text as "endsOn",pp.scheduled_pay_date::text as "payDate",pp.status as "periodStatus",
            (select count(*) from housekeeping_records h where h.property_id=pe.property_id and h.housekeeper_employee_id=pe.employee_id and h.assignment_status='completed' and h.service_date between pp.starts_on and pp.ends_on)::int as "roomsCleaned"
          from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
          where pe.property_id=${session.propertyId}::uuid and pe.employee_id=any(${payrollIds}::uuid[]) and pp.ends_on>=${shiftDate(today, -SCHEDULE_DAYS)}::date
            and (pe.paid or (pe.description like '{%' and pe.description::jsonb->>'status'='Approved'))
          order by pp.ends_on desc limit 1000
        `;
        const manualWeekStart = new Map(employees.map((employee) => [employee.id, weekdayOf(settingsByName.get(nameKey(employee.name))?.weekStartDay) ?? weekStart] as const));
        const owed = await hoursOwed(tx, session.propertyId, state, employees, shiftDate(today, -SCHEDULE_DAYS), { payChanges, startDates, weekStartOf: manualWeekStart, roomRateOf });
        const history = manualHistory.filter((entry) => !parseDescription(entry.description).removed).map((entry) => {
          const meta = parseDescription(entry.description);
          return { id: entry.id,payrollPeriodId: entry.periodId,employeeId: entry.employeeId,regularMinutes: entry.regularMinutes,overtimeMinutes: entry.overtimeMinutes,doubleTimeMinutes: meta.doubleTimeMinutes ?? 0,payType: entry.calculationType === "salary" ? "salary" : "hourly",hourlyRateCents: entry.hourlyRateCents,grossPayCents: entry.grossPayCents,adjustmentCents: meta.adjustmentCents ?? 0,paymentStatus: entry.paid ? "Paid" : "Approved",paidOn: entry.paidOn,paymentMethod: entry.paymentMethod,...paidAmount(entry, meta.adjustmentCents ?? 0),cashSource: entry.cashSource ?? undefined,bankAccountId: entry.bankAccountId ?? undefined,hoursEntered: Boolean(meta.manualHours),roomsCleaned: entry.roomsCleaned,...roomFields(meta),...extraFields(meta),periodLabel: `${entry.startsOn} to ${entry.endsOn}`,periodStart: entry.startsOn,periodEnd: entry.endsOn,payDate: entry.payDate,customRange: entry.periodStatus === "custom" };
        });
        return { frequency,weekStart,payDay: payDay ?? null,state,period: { id: "manual",label: "Manual / no schedule",startDate: today,endDate: today,payDate: "",custom: true },currentPeriod: undefined,previousPeriod: undefined,
          employees: employees.map((employee) => { const role=employee.role?.toLowerCase() ?? ""; return { id: employee.id,hourlyRateCents: employee.hourlyRateCents ?? 0,payType: employee.payType === "salary" ? "salary" : "hourly",salaryCents: employee.salaryCents ?? 0,jobTitle: employee.role ?? "",name: employee.name?.trim() || "Unnamed employee",role: /housekeep/.test(role) ? "Housekeeper" : /(^|[^a-z])(manager|owner)([^a-z]|$)/.test(role) ? "Manager" : "Other Employee",status: employee.active ? "Active" : "Inactive",payFrequency: frequencyOf.get(employee.id),weekStartDay: weekStart }; }),
          entries: [],history,owed };
      }
      // A payroll paid before its scheduled period ends closes only the days
      // through the payment date. The remaining days form a continuation,
      // rather than making the entire week look paid. This also repairs old
      // entries that were saved before partial-week payroll was supported.
      const earlyPaid = await tx<Array<{ employeeId: string; startsOn: string; endsOn: string; paidOn: string }>>`
        select pe.employee_id as "employeeId",pp.starts_on::text as "startsOn",pp.ends_on::text as "endsOn",pe.paid_on::text as "paidOn"
        from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
        where pe.property_id=${session.propertyId}::uuid and pe.paid and pe.paid_on is not null
          and pe.paid_on between pp.starts_on and pp.ends_on - 1
          and pp.ends_on >= ${shiftDate(today, -30)}::date
        order by pe.paid_on desc
      `;
      const scheduleFrom = shiftDate(today, -SCHEDULE_DAYS);
      // Every pay period needed: the motel's current and last period, the
      // custom range, and for each employee their own current and last period
      // and, from a start date before that, every period since (back pay).
      const wanted = new Map<string, { start: string; end: string; payDate: string; status: string }>();
      const want = (dates: { start: string; end: string }, scheduleFrequency: string, schedulePayDay = payDay, status = "open") => {
        const key = `${dates.start}|${dates.end}`;
        if (!wanted.has(key)) wanted.set(key, { ...dates, payDate: payDateFor(dates.end, scheduleFrequency, schedulePayDay), status });
      };
      if (!manualPayroll) { want(currentDates, frequency); want(previousDates, frequency); }
      if (mode === "custom") want(range ?? currentDates, "custom", payDay, "custom");
      // An employee's own week start and pay day (Settings › Employees) win over the motel's.
      const weekStartOf = new Map(employees.map((employee) => [employee.id, weekdayOf(settingsByName.get(nameKey(employee.name))?.weekStartDay) ?? weekStart] as const));
      const shownDates = new Map<string, { start: string; end: string }>();
      for (const employee of employees) {
        const employeeFrequency = frequencyOf.get(employee.id)!;
        const employeeWeekStart = weekStartOf.get(employee.id)!;
        // -1: this employee is paid 3 days after the period ends, whatever the motel's pay day.
        const ownPayDay = settingsByName.get(nameKey(employee.name))?.payDay;
        const employeePayDay = ownPayDay === -1 ? undefined : weekdayOf(ownPayDay) ?? payDay;
        const employeeManual = employeeFrequency === "Manual";
        const current = employeeManual ? range ?? currentDates : datesForPeriod(today, employeeFrequency, employeeWeekStart);
        const previous = employeeManual ? current : datesForPeriod(shiftDate(current.start, -1), employeeFrequency, employeeWeekStart);
        if (!employeeManual) { want(current, employeeFrequency, employeePayDay); want(previous, employeeFrequency, employeePayDay); }
        else if (range) want(current, "custom", employeePayDay, "custom");
        const partial = mode === "current"
          ? earlyPaid.find((paid) => paid.employeeId === employee.id && paid.startsOn >= current.start && paid.endsOn <= current.end)
          : undefined;
        const continuation = partial ? { start: shiftDate(partial.paidOn, 1), end: current.end } : null;
        if (continuation && continuation.start <= continuation.end) want(continuation, employeeFrequency, employeePayDay, "partial");
        if (!employeeManual || range) shownDates.set(employee.id, employeeManual ? current : mode === "custom" && range ? range : mode === "previous" ? previous : continuation ?? current);
        const startDate = startDates.get(nameKey(employee.name));
        if (!employeeManual && startDate && startDate < current.start) {
          for (let dates = previous; dates.end >= startDate && dates.end >= scheduleFrom; dates = datesForPeriod(shiftDate(dates.start, -1), employeeFrequency, employeeWeekStart)) want(dates, employeeFrequency, employeePayDay);
        }
      }
      const periodRows = await tx<Array<PeriodRow & { payDate: string }>>`
        insert into pay_periods (property_id,starts_on,ends_on,scheduled_pay_date,status)
        select ${session.propertyId}::uuid,x.start,x."end",x."payDate",x.status from jsonb_to_recordset(${tx.json([...wanted.values()])}) as x(start date,"end" date,"payDate" date,status text)
        on conflict (property_id,starts_on,ends_on) do update set scheduled_pay_date=excluded.scheduled_pay_date
        returning id,starts_on::text as start,ends_on::text as end,scheduled_pay_date::text as "payDate",status
      `;
      const periodAt = (dates: { start: string; end: string }) => periodRows.find((row) => sameDates(row, dates))!;
      const period = periodAt(mode === "custom" ? range ?? currentDates : mode === "previous" ? previousDates : currentDates);
      const shownPeriodOf = new Map([...shownDates].map(([employeeId, dates]) => [employeeId, periodAt(dates).id] as const));
      const shownIds = [...new Set([period.id, ...shownPeriodOf.values()])];
      // Earlier periods with unpaid entries are recounted too, so time
      // entered after a period ended is included.
      const openPeriods = await tx<PeriodRow[]>`
        select pp.id,pp.starts_on::text as start,pp.ends_on::text as end,pp.status from pay_periods pp
        where pp.property_id=${session.propertyId}::uuid and pp.ends_on >= ${scheduleFrom}::date
          and not (pp.id = any(${periodRows.map((row) => row.id)}::uuid[]))
          and exists (select 1 from payroll_entries pe where pe.pay_period_id=pp.id and pe.paid=false)
          -- A custom date range is recounted while it is on screen, or once
          -- approved; otherwise it is left to clear (see clearLooseCustomRanges).
          and (pp.status<>'custom' or exists (select 1 from payroll_entries pe where pe.pay_period_id=pp.id and pe.paid=false
            and pe.description like '{%' and pe.description::jsonb->>'status'='Approved'))
      `;
      await recountPeriods(tx, session.propertyId, state, employees, [...periodRows, ...openPeriods], { payChanges, startDates, frequencyOf, shownPeriodOf, weekStartOf, roomRateOf });
      await clearLooseCustomRanges(tx, session.propertyId, [...new Set([...shownIds, ...periodRows.map((row) => row.id)])]);
      type EntryRow = { id: string; employeeId: string; regularMinutes: number; overtimeMinutes: number; hourlyRateCents: number | null; grossPayCents: number; calculationType: string; description: string | null; paid: boolean; paidOn: string | null; paymentMethod: string | null; paidAmountCents: number; cashSource: string | null; bankAccountId: string | null; moneyRecorded: boolean; advanceCoveredCents: number; withheldCents: number; withholdingCents: number; deductionCents: number; periodId: string; startsOn: string; endsOn: string; payDate: string; periodStatus: string; roomsCleaned: number };
      // The pay schedule: every pay period of the last ~13 months, with what
      // is paid and what is still to pay. A custom date range only stays once
      // it is approved or paid; empty pay shows only for employees with a
      // start date (back pay still to enter) or the periods shown.
      const startedIds = employees.filter((employee) => startDates.has(nameKey(employee.name))).map((employee) => employee.id);
      const scheduleRows = await tx<EntryRow[]>`
        select pe.id,pe.employee_id as "employeeId",pe.regular_minutes as "regularMinutes",pe.overtime_minutes as "overtimeMinutes",pe.rate_cents as "hourlyRateCents",
          pe.gross_pay_cents as "grossPayCents",pe.calculation_type as "calculationType",pe.description,pe.paid,pe.paid_on::text as "paidOn",pe.payment_method as "paymentMethod",
          coalesce((select sum(case when cm.kind='payroll' then cm.amount_cents when cm.kind='reversal' then -cm.amount_cents else 0 end) from cash_movements cm where cm.property_id=pe.property_id and cm.resource_type='payroll' and cm.resource_id=pe.id),0)::int as "paidAmountCents",
          pe.cash_source as "cashSource",pe.bank_account_id as "bankAccountId",${tx.unsafe(UNTRACKED_PAY_SQL)},
          pe.pay_period_id as "periodId",pp.starts_on::text as "startsOn",pp.ends_on::text as "endsOn",pp.scheduled_pay_date::text as "payDate",pp.status as "periodStatus",
          (select count(*) from housekeeping_records h where h.property_id=pe.property_id and h.housekeeper_employee_id=pe.employee_id
            and h.assignment_status='completed' and h.service_date between pp.starts_on and pp.ends_on)::int as "roomsCleaned"
        from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id join employees e on e.id=pe.employee_id
        where pe.property_id=${session.propertyId}::uuid and (pp.ends_on >= ${scheduleFrom}::date or pp.id = any(${shownIds}::uuid[]))
          and (pp.id = any(${shownIds}::uuid[]) or pp.status<>'custom' or pe.paid or pe.description like '%"Approved"%')
          and (pe.paid or (pe.employee_id = any(${payrollIds}::uuid[])
            and (pp.id = any(${shownIds}::uuid[]) or pe.gross_pay_cents<>0 or pe.regular_minutes<>0 or pe.employee_id = any(${startedIds}::uuid[]))))
        order by pp.ends_on desc,e.name limit 1000
      `.then((rows) => rows.filter((row) => !parseDescription(row.description).removed));
      // A custom date range is for checking hours and pay; it overlaps the
      // pay periods, so it is not part of the schedule unless it was already
      // approved or paid that way.
      const isLooseCustom = (entry: EntryRow) => entry.periodStatus === "custom" && !entry.paid && parseDescription(entry.description).status !== "Approved";
      const history = scheduleRows.filter((entry) => {
        if (isLooseCustom(entry)) return false;
        const employeeManual = frequencyOf.get(entry.employeeId) === "Manual";
        // Manual employees have no automatically scheduled open payroll.
        // Preserve finalized history, and show an approved manual run only
        // after the owner explicitly chose its dates.
        return !employeeManual || entry.paid || (entry.periodStatus === "custom" && parseDescription(entry.description).status === "Approved");
      });
      // The period table: each employee's shown period (paid staff who are no
      // longer on payroll still show in the motel's period).
      const owed = await hoursOwed(tx, session.propertyId, state, employees.filter((employee) => frequencyOf.get(employee.id) === "Manual"), scheduleFrom, { payChanges, startDates, weekStartOf, roomRateOf });
      const entries = scheduleRows.filter((entry) => {
        if (frequencyOf.get(entry.employeeId) === "Manual" && !range) return false;
        return shownPeriodOf.has(entry.employeeId) ? shownPeriodOf.get(entry.employeeId) === entry.periodId : entry.periodId === period.id;
      });
      const mapEntry = (entry: EntryRow) => {
        const meta = parseDescription(entry.description);
        const effectiveEnd = entry.paid && entry.paidOn && entry.paidOn < entry.endsOn ? entry.paidOn : entry.endsOn;
        return {
          id: entry.id, payrollPeriodId: entry.periodId, employeeId: entry.employeeId, regularMinutes: entry.regularMinutes,
          overtimeMinutes: entry.overtimeMinutes ?? 0, doubleTimeMinutes: meta.doubleTimeMinutes ?? 0, payType: entry.calculationType === "salary" ? "salary" : "hourly",
          hourlyRateCents: entry.hourlyRateCents ?? 0, grossPayCents: entry.grossPayCents ?? 0, adjustmentCents: meta.adjustmentCents ?? 0,
          paymentStatus: entry.paid ? "Paid" : meta.status === "Approved" ? "Approved" : "Pending", paidOn: entry.paidOn, paymentMethod: entry.paymentMethod, ...paidAmount(entry, meta.adjustmentCents ?? 0), cashSource: entry.cashSource ?? undefined, bankAccountId: entry.bankAccountId ?? undefined,
          hoursEntered: Boolean(meta.manualHours), roomsCleaned: Number(entry.roomsCleaned), ...roomFields(meta), ...extraFields(meta),
          periodLabel: `${entry.startsOn} to ${effectiveEnd}`, periodStart: entry.startsOn, periodEnd: effectiveEnd, payDate: entry.payDate,
          customRange: entry.periodStatus === "custom",
        };
      };
      return {
        frequency,
        weekStart,
        payDay: payDay ?? null,
        state,
        period: { id: period.id, label: `${period.start} to ${period.end}`, startDate: period.start, endDate: period.end, payDate: period.payDate, custom: period.status === "custom" },
        currentPeriod: manualPayroll ? undefined : currentDates,
        previousPeriod: manualPayroll ? undefined : previousDates,
        employees: employees.map((employee) => {
          const role = employee.role?.toLowerCase() ?? "";
          return {
            id: employee.id,
            hourlyRateCents: employee.hourlyRateCents ?? 0,
            payType: employee.payType === "salary" ? "salary" : "hourly",
            salaryCents: employee.salaryCents ?? 0,
            jobTitle: employee.role ?? "",
            name: employee.name?.trim() || "Unnamed employee",
            // Titles vary ("Owner/Admin", "General Manager").
            role: /housekeep/.test(role) ? "Housekeeper" : /(^|[^a-z])(manager|owner)([^a-z]|$)/.test(role) ? "Manager" : "Other Employee",
            status: employee.active ? "Active" : "Inactive",
            payFrequency: frequencyOf.get(employee.id),
            weekStartDay: weekStartOf.get(employee.id),
          };
        }),
        entries: entries.map(mapEntry),
        history: history.map(mapEntry),
        owed,
      };
    });
    return Response.json(result);
  } catch (error) { return propertyAccessResponse(error); }
}

async function handlePATCH(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    const parsed = updateSchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Payroll update is invalid." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Production database is unavailable." }, { status: 503 });
    const input = parsed.data;
    if ("action" in input && input.action === "delete") {
      const result = await productionSql().begin(async (tx) => {
        const [current] = await tx<Array<{ description: string | null; paid: boolean }>>`
          select description,paid from payroll_entries where id=${input.id}::uuid and property_id=${session.propertyId}::uuid for update
        `;
        if (!current) return "missing" as const;
        if (current.paid) return "paid" as const;
        const description = { ...parseDescription(current.description), removed: true, status: "Pending" };
        await tx`update payroll_entries set description=${tx.json(description)}::text,updated_at=now() where id=${input.id}::uuid and property_id=${session.propertyId}::uuid`;
        return "deleted" as const;
      });
      if (result === "missing") return Response.json({ error: "Payroll entry not found." }, { status: 404 });
      if (result === "paid") return Response.json({ error: "Paid pay cannot be deleted. Mark it Pending first if it was not really paid." }, { status: 409 });
      return Response.json({ deleted: true });
    }
    if ("action" in input && input.action === "hours") {
      const hours = input.hours;
      const result = await productionSql().begin(async (tx) => {
        const [current] = await tx<Array<{ description: string | null; paid: boolean; calculationType: string; rateCents: number | null }>>`
          select description,paid,calculation_type as "calculationType",rate_cents as "rateCents" from payroll_entries
          where id=${input.id}::uuid and property_id=${session.propertyId}::uuid for update
        `;
        if (!current) return "missing" as const;
        if (current.paid) return "paid" as const;
        if (current.calculationType === "salary") return "salary" as const;
        const meta = parseDescription(current.description);
        // Room pay keeps its rooms; the overtime on it follows the hours typed in.
        const rooms = hours ? roomPay(hours, meta.rooms ?? 0, meta.roomRateCents ?? 0) : undefined;
        const description = { ...meta, manualHours: hours ?? undefined, doubleTimeMinutes: hours?.doubleTimeMinutes ?? meta.doubleTimeMinutes ?? 0, ...(rooms ? { roomPayCents: rooms.roomCents, roomOvertimeCents: rooms.overtimeCents } : {}) };
        // With hours typed in, pay is worked out now; back to the time clock,
        // the next payroll load recounts it.
        if (hours) await tx`
          update payroll_entries set regular_minutes=${hours.regularMinutes},overtime_minutes=${hours.overtimeMinutes},
            gross_pay_cents=${grossPayCents(hours, current.rateCents ?? 0) + (rooms?.roomCents ?? 0) + (rooms?.overtimeCents ?? 0)},description=${tx.json(description)}::text,updated_at=now()
          where id=${input.id}::uuid and property_id=${session.propertyId}::uuid
        `;
        else await tx`update payroll_entries set description=${tx.json(description)}::text,updated_at=now() where id=${input.id}::uuid and property_id=${session.propertyId}::uuid`;
        return "updated" as const;
      });
      if (result === "missing") return Response.json({ error: "Payroll entry not found." }, { status: 404 });
      if (result === "paid") return Response.json({ error: "This pay is already marked paid. Mark it Pending to change the hours." }, { status: 409 });
      if (result === "salary") return Response.json({ error: "Salary pay does not depend on hours." }, { status: 400 });
      return Response.json({ updated: true });
    }
    if ("action" in input && input.action === "advance") {
      if (input.paymentMethod === "Cash" && !input.cashSource) return Response.json({ error: "Choose whether the advance came from Cash Drop or Cash in Safe." }, { status: 400 });
      const recorded = await productionSql().begin(async (tx) => {
        const [employee] = await tx<Array<{ name: string }>>`select name from employees where id=${input.employeeId}::uuid and property_id=${session.propertyId}::uuid and active=true`;
        if (!employee) return false;
        await recordAdvance(tx, session, employee.name, input);
        return true;
      });
      if (!recorded) return Response.json({ error: "Active employee not found." }, { status: 404 });
      return Response.json({ recorded: true });
    }
    if ("action" in input && input.action === "give-money") {
      if (input.paymentMethod === "Cash" && !input.cashSource) return Response.json({ error: "Choose whether the money came from Cash Drop or Cash in Safe." }, { status: 400 });
      const recorded = await productionSql().begin(async (tx) => {
        const [employee] = await tx<Array<{ name: string }>>`select name from employees where id=${input.employeeId}::uuid and property_id=${session.propertyId}::uuid and active=true`;
        if (!employee) return false;
        const shared = { employeeId: input.employeeId, date: input.date, paymentMethod: input.paymentMethod, cashSource: input.cashSource, bankAccountId: input.bankAccountId, allocationStrategy: "oldest" as const };
        const note = (label: string) => `${label}${input.note ? ` · ${input.note}` : ""}`;
        if (input.earned) await recordAdvance(tx, session, employee.name, { ...shared, ...input.earned, advanceType: "partial_pay", note: note("Pay taken early") });
        if (input.advance) await recordAdvance(tx, session, employee.name, { ...shared, ...input.advance, advanceType: "advance", note: note("Advance beyond earned pay") });
        return true;
      });
      if (!recorded) return Response.json({ error: "Active employee not found." }, { status: 404 });
      return Response.json({ recorded: true });
    }
    if ("action" in input && input.action === "advance-repayment") {
      const recorded = await productionSql().begin(async (tx) => {
        const [employee] = await tx<Array<{ name: string }>>`select name from employees where id=${input.employeeId}::uuid and property_id=${session.propertyId}::uuid`;
        if (!employee) return false;
        const bankAccount = isBankMethod(input.paymentMethod) ? await bankAccountFor(tx, session.propertyId, input.bankAccountId) : null;
        const destination = bankAccount ? "bank" : input.cashDestination ?? null;
        if (!destination) throw new BankAccountError("Choose where the employee repayment was deposited.");
        await tx`
          insert into cash_movements (property_id,business_date,from_location,to_location,amount_cents,kind,resource_type,resource_id,description,created_by_auth_user_id,bank_account_id)
          values (${session.propertyId}::uuid,${input.date}::date,null,${destination},${input.amountCents},'payroll_repayment','payroll-advance-repayment',${input.id}::uuid,${`Employee advance repayment from ${employee.name}${input.note ? ` · ${input.note}` : ""}`},${session.authUserId ?? null}::uuid,${bankAccount?.id ?? null}::uuid)
        `;
        await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: input.date, resourceType: "payroll-advance-repayment", resourceId: input.id, description: `Employee advance repayment from ${employee.name}`, debitAccount: creditAccountFor(input.paymentMethod, input.cashDestination ?? null, bankAccount), creditAccount: "Employee Advances", amountCents: input.amountCents });
        if (input.advanceId) {
          const [advance] = await tx<Array<{ id: string; remaining: number }>>`
            select ea.id,(ea.amount_cents-coalesce((select sum(case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end) from payroll_advance_allocations paa where paa.advance_id=ea.id),0))::int as remaining
            from employee_advances ea where ea.property_id=${session.propertyId}::uuid and (ea.id=${input.advanceId}::uuid or ea.legacy_settings_id=${input.advanceId}) and ea.employee_id=${input.employeeId}::uuid for update
          `;
          if (!advance || advance.remaining < input.amountCents) throw new BankAccountError("Repayment exceeds the open advance balance.");
          await tx`insert into payroll_advance_allocations(property_id,advance_id,allocation_type,allocation_date,amount_cents,note,created_by_auth_user_id) values(${session.propertyId}::uuid,${advance.id}::uuid,'employee_repayment',${input.date}::date,${input.amountCents},${input.note ?? null},${session.authUserId ?? null}::uuid)`;
          if (advance.remaining === input.amountCents) await tx`update employee_advances set status='settled',updated_at=now() where id=${advance.id}::uuid`;
        }
        return true;
      });
      if (!recorded) return Response.json({ error: "Employee not found." }, { status: 404 });
      return Response.json({ recorded: true });
    }
    if ("action" in input) {
      if (input.payType === "salary" && !input.salaryCents) return Response.json({ error: "Enter the salary paid each pay period." }, { status: 400 });
      if (input.payType === "hourly" && !input.hourlyRateCents) return Response.json({ error: "Enter the hourly rate." }, { status: 400 });
      const saved = await productionSql().begin(async (tx) => {
        const [employee] = await tx<Array<{ name: string }>>`
          update employees set pay_method=${input.payType},hourly_rate_cents=${input.hourlyRateCents},fixed_rate_cents=${input.payType === "salary" ? input.salaryCents ?? 0 : null},updated_at=now()
          where id=${input.employeeId}::uuid and property_id=${session.propertyId}::uuid returning name
        `;
        if (!employee) return false;
        // Settings keeps its own employee list and writes the rate back on
        // save; keep it in step so the new pay is not overwritten.
        await tx`
          update property_settings set value=jsonb_set(value,'{employees}',(
            select coalesce(jsonb_agg(case when lower(item->>'name')=lower(${employee.name})
              then item || jsonb_build_object('hourlyRateCents',${input.hourlyRateCents}::int,'payType',${input.payType}::text,'salaryCents',${input.salaryCents ?? 0}::int)
              else item end),'[]'::jsonb) from jsonb_array_elements(value->'employees') item)),updated_at=now()
          where property_id=${session.propertyId}::uuid and key='application_settings' and jsonb_typeof(value->'employees')='array'
        `;
        return true;
      });
      if (!saved) return Response.json({ error: "Employee not found." }, { status: 404 });
      return Response.json({ updated: true });
    }
    const updated = await productionSql().begin(async (tx) => {
      const [current] = await tx<Array<{ description: string | null; paid: boolean; paidOn: string | null; paymentMethod: string | null; custom: boolean; grossPayCents: number; cashSource: CashSource | null; bankAccountId: string | null; employee: string; employeeId: string; payrollRunId: string | null; withholdingCents: number; deductionCents: number; advanceAppliedCents: number; startsOn: string; endsOn: string; calculationType: string; rateCents: number; regularMinutes: number; overtimeMinutes: number }>>`
        select pe.description,pe.paid,pe.paid_on::text as "paidOn",pe.payment_method as "paymentMethod",pp.status='custom' as custom,
          pe.gross_pay_cents as "grossPayCents",pe.cash_source as "cashSource",pe.bank_account_id as "bankAccountId",coalesce(e.name,'Employee') as employee,
          pe.employee_id as "employeeId",pe.payroll_run_id as "payrollRunId",coalesce(pe.withholding_cents,0)::int as "withholdingCents",
          coalesce(pe.deduction_cents,0)::int as "deductionCents",coalesce(pe.advance_applied_cents,0)::int as "advanceAppliedCents",
          pp.starts_on::text as "startsOn",pp.ends_on::text as "endsOn",pe.calculation_type as "calculationType",coalesce(pe.rate_cents,0)::int as "rateCents",
          pe.regular_minutes as "regularMinutes",coalesce(pe.overtime_minutes,0)::int as "overtimeMinutes"
        from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id left join employees e on e.id=pe.employee_id
        where pe.id=${input.id}::uuid and pe.property_id=${session.propertyId}::uuid for update of pe
      `;
      if (!current) return "missing" as const;
      const meta = parseDescription(current.description);
      const [configured] = await tx<Array<{ value: StoredPayroll | null; region: string | null }>>`
        select ps.value,p.region from properties p left join property_settings ps on ps.property_id=p.id and ps.key='application_settings' where p.id=${session.propertyId}::uuid
      `;
      const settingsEmployee = (Array.isArray(configured?.value?.employees) ? configured.value.employees : []).find((employee) => nameKey(employee?.name) === nameKey(current.employee));
      // Staff on "Manual / no schedule" have no pay periods: the dates chosen
      // are their pay period. The pay-time checks below stop paying a day twice.
      const manualEmployee = (settingsEmployee?.payFrequency ?? configured?.value?.payroll?.frequency) === "Manual";
      // Paying a custom date range would pay hours again that its pay periods
      // already pay. Earlier approved or paid ranges can still be undone.
      if (current.custom && !manualEmployee && !current.paid && meta.status !== "Approved" && (input.status === "Approved" || input.status === "Paid")) return "custom" as const;
      const status = input.status ?? (current.paid ? "Paid" : meta.status === "Approved" ? "Approved" : "Pending");
      if (current.paid && input.adjustmentCents !== undefined && input.adjustmentCents !== (meta.adjustmentCents ?? 0)) return "paid" as const;
      if (current.paid && ((input.tipsCents !== undefined && input.tipsCents !== (meta.tipsCents ?? 0)) || (input.bonusCents !== undefined && input.bonusCents !== (meta.bonusCents ?? 0)))) return "paid" as const;
      const paid = status === "Paid";
      const paymentMethod = paid ? input.paymentMethod ?? current.paymentMethod ?? "Cash" : null;
      const paidOn = paid ? input.paidOn ?? current.paidOn ?? await propertyBusinessDate(tx, session.propertyId) : null;
      if (paid && !current.paid) {
        // Paid early, the pay covers the days up to the payment date.
        const coveredTo = paidOn! < current.endsOn ? paidOn! : current.endsOn;
        const openShifts = await tx<Array<{ date: string }>>`
          select distinct work_date::text as date from time_entries
          where property_id=${session.propertyId}::uuid and employee_id=${current.employeeId}::uuid and clock_out_at is null
            and work_date between ${current.startsOn}::date and ${coveredTo}::date
        `;
        // Clocked days in this pay, and whether another paid pay covers them.
        const days = await tx<Array<{ date: string; minutes: number; paidElsewhere: boolean }>>`
          select te.work_date::text as date,sum(greatest(0,extract(epoch from (te.clock_out_at-te.clock_in_at))/60-te.break_minutes))::int as minutes,
            exists (
              select 1 from payroll_entries other join pay_periods op on op.id=other.pay_period_id
              where other.employee_id=te.employee_id and other.paid and other.id<>${input.id}::uuid
                and not (other.description like '{%' and coalesce((other.description::jsonb->>'removed')::boolean,false))
                and te.work_date between op.starts_on and least(op.ends_on,coalesce(other.paid_on,op.ends_on))
            ) as "paidElsewhere"
          from time_entries te
          where te.property_id=${session.propertyId}::uuid and te.employee_id=${current.employeeId}::uuid and te.clock_out_at is not null
            and te.work_date between ${current.startsOn}::date and ${coveredTo}::date
          group by te.work_date,te.employee_id
        `;
        // Stale pay: it counts more time than the days nobody has paid yet hold
        // (for example another pay covering these days was paid since it was
        // worked out). Hours typed in and salaries are not from the clock.
        const unpaidMinutes = days.filter((day) => !day.paidElsewhere).reduce((sum, day) => sum + day.minutes, 0);
        const entryMinutes = current.regularMinutes + current.overtimeMinutes + (meta.doubleTimeMinutes ?? 0);
        const stale = current.calculationType !== "salary" && !meta.manualHours && entryMinutes > unpaidMinutes;
        const alreadyPaid = stale ? days.filter((day) => day.paidElsewhere) : [];
        const problems = payTimeProblems({
          employeeName: current.employee, payType: current.calculationType === "salary" ? "salary" : "hourly", rateCents: current.rateCents,
          minimumWageCents: minimumWageCentsFor(configured?.value?.property?.state || configured?.region, configured?.value?.payroll?.localMinimumWageCents),
          openShiftDates: openShifts.map((row) => row.date), alreadyPaidDates: alreadyPaid.map((row) => row.date),
        });
        if (problems.blocking.length) return { problem: problems.blocking.join(" ") };
        if (problems.belowMinimum && !input.confirmBelowMinimum) return { problem: `${problems.belowMinimum} Confirm to pay it anyway.`, code: "below_minimum" };
      }
      const description = { ...meta, adjustmentCents: input.adjustmentCents ?? meta.adjustmentCents ?? 0, status, tipsCents: input.tipsCents ?? meta.tipsCents ?? 0, bonusCents: input.bonusCents ?? meta.bonusCents ?? 0 };
      // Tips and bonus are part of the adjustment: it can never be less than them.
      if (description.adjustmentCents < description.tipsCents + description.bonusCents && (input.tipsCents !== undefined || input.bonusCents !== undefined)) return "extras" as const;
      const amountCents = current.grossPayCents + (description.adjustmentCents ?? 0);
      const withholdingCents = paid ? input.withholdingCents ?? current.withholdingCents : 0;
      const deductionCents = paid ? input.deductionCents ?? current.deductionCents : 0;
      const advanceAppliedCents = paid ? input.advanceAppliedCents ?? current.advanceAppliedCents : 0;
      if (withholdingCents + deductionCents + advanceAppliedCents > amountCents) return "breakdown" as const;
      const handedCents = paid ? Math.min(amountCents, input.paidAmountCents ?? Math.max(0, amountCents - withholdingCents - deductionCents - advanceAppliedCents)) : 0;
      const paymentBreakdown = payrollAmounts({ regularCents: amountCents, overtimeCents: 0, doubleTimeCents: 0, adjustmentCents: 0, withholdingCents, deductionCents, advanceAppliedCents, directPaymentCents: handedCents });
      if (paid && !paymentBreakdown.reconciled) return "breakdown" as const;
      // A payroll fully covered by an earlier employee advance still needs to
      // be closed, but no cash moves today. Do not require a drawer/safe (or a
      // bank account) for a zero-dollar settlement.
      const cashSource: CashSource | null = paid && handedCents > 0 && paymentMethod === "Cash" ? input.cashSource ?? current.cashSource ?? null : null;
      if (paid && handedCents > 0 && paymentMethod === "Cash" && !cashSource) return "source" as const;
      // Check and direct deposit pay comes out of a bank account only when
      // money is actually handed over now.
      const bankAccount = paid && handedCents > 0 && isBankMethod(paymentMethod) ? await bankAccountFor(tx, session.propertyId, input.bankAccountId ?? current.bankAccountId) : null;
      const oldAmountCents = current.grossPayCents + (meta.adjustmentCents ?? 0);
      // Money only moves when what was paid changes: paid or not, how, from where, or how much.
      // A wage paid in cash before cash sources existed has no source; naming
      // one now only labels it and must not take the cash out a second time.
      const sourceChanged = (current.cashSource !== null && current.cashSource !== cashSource)
        || (current.bankAccountId !== null && current.bankAccountId !== (bankAccount?.id ?? null));
      const [recordedPayment] = await tx<Array<{ amountCents: number }>>`
        select coalesce(sum(case when status='completed' then amount_cents when status='reversed' then -amount_cents else 0 end),0)::int as "amountCents"
        from payroll_payments where property_id=${session.propertyId}::uuid and payroll_entry_id=${input.id}::uuid
      `;
      const [legacyMovement] = await tx<Array<{ amountCents: number }>>`
        select coalesce(sum(case when kind='payroll' then amount_cents when kind='reversal' then -amount_cents else 0 end),0)::int as "amountCents"
        from cash_movements where property_id=${session.propertyId}::uuid and resource_type='payroll' and resource_id=${input.id}::uuid
      `;
      const oldHandedCents = recordedPayment.amountCents || legacyMovement.amountCents;
      const moneyChanged = current.paid !== paid || (paid && (current.paymentMethod !== paymentMethod || sourceChanged || oldAmountCents !== amountCents || oldHandedCents !== handedCents || current.withholdingCents !== withholdingCents || current.deductionCents !== deductionCents || current.advanceAppliedCents !== advanceAppliedCents));
      if (moneyChanged && current.paid) {
        const today = await propertyBusinessDate(tx, session.propertyId);
        const returned = await reverseCashOut(tx, { propertyId: session.propertyId, authUserId: session.authUserId, resourceType: "payroll", resourceId: input.id, description: `Wages for ${current.employee} un-paid · cash returned` });
        // Reverse whatever the ledger holds for this wage, account by account.
        const lines = await tx<Array<{ account: string; netCents: number }>>`
          select account, sum(debit_cents-credit_cents)::int as "netCents" from ledger_entries
          where property_id=${session.propertyId}::uuid and resource_type='payroll' and resource_id=${input.id}::uuid
          group by account having sum(debit_cents-credit_cents) <> 0
        `;
        for (const line of lines) await tx`
          insert into ledger_entries (property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description)
          values (${session.propertyId}::uuid,${today}::date,${line.account},${line.netCents < 0 ? -line.netCents : 0},${line.netCents > 0 ? line.netCents : 0},'payroll',${input.id}::uuid,${`Wages for ${current.employee} reversed`})
        `;
        // Cash from a closed drawer shift went back into the safe, not the drawer.
        if (returned?.location === "safe" && current.cashSource === "drawer") await postProductionLedger(tx, {
          propertyId: session.propertyId, businessDate: today, resourceType: "payroll", resourceId: input.id,
          description: `Returned wage cash put in the safe`, debitAccount: CASH_ACCOUNTS.safe, creditAccount: CASH_ACCOUNTS.drawer, amountCents: returned.amountCents,
        });
        await tx`update payroll_payments set status='reversed' where property_id=${session.propertyId}::uuid and payroll_entry_id=${input.id}::uuid and status='completed'`;
        const allocations = await tx<Array<{ id: string; advanceId: string; amountCents: number }>>`
          select id,advance_id as "advanceId",amount_cents as "amountCents" from payroll_advance_allocations
          where property_id=${session.propertyId}::uuid and payroll_entry_id=${input.id}::uuid and allocation_type='payroll'
            and not exists(select 1 from payroll_advance_allocations reversal where reversal.reverses_allocation_id=payroll_advance_allocations.id)
        `;
        const reversalDate = await propertyBusinessDate(tx, session.propertyId);
        for (const allocation of allocations) {
          await tx`insert into payroll_advance_allocations(property_id,advance_id,payroll_entry_id,allocation_type,allocation_date,amount_cents,reverses_allocation_id,note,created_by_auth_user_id) values(${session.propertyId}::uuid,${allocation.advanceId}::uuid,${input.id}::uuid,'reversal',${reversalDate}::date,${allocation.amountCents},${allocation.id}::uuid,'Payroll payment reversed',${session.authUserId ?? null}::uuid)`;
          await tx`update employee_advances set status='open',updated_at=now() where id=${allocation.advanceId}::uuid`;
        }
      }
      await tx`
        update payroll_entries set paid=${paid},paid_on=${paidOn}::date,payment_method=${paymentMethod},cash_source=${cashSource},bank_account_id=${bankAccount?.id ?? null}::uuid,
          withholding_cents=${withholdingCents},deduction_cents=${deductionCents},advance_applied_cents=${advanceAppliedCents},
          net_pay_cents=${handedCents},version=version+1,description=${tx.json(description)}::text,updated_at=now()
        where id=${input.id}::uuid and property_id=${session.propertyId}::uuid
      `;
      if (moneyChanged && paid && amountCents > 0) {
        const source = cashSource ?? (bankAccount ? "bank" as const : null);
        // Wages fully covered by advances hand over nothing: no cash out, no wage line.
        if (source && handedCents > 0) await payOut(tx, {
          propertyId: session.propertyId, authUserId: session.authUserId, source, bankAccount, amountCents: handedCents,
          kind: "payroll", resourceType: "payroll", resourceId: input.id, paidTo: current.employee, reason: "Payroll",
          description: `Wages paid to ${current.employee}`,
        });
        if (handedCents > 0) await postProductionLedger(tx, {
          propertyId: session.propertyId, businessDate: paidOn!, resourceType: "payroll", resourceId: input.id,
          description: `Wages paid to ${current.employee} (${paymentMethod}${cashSource ? ` · ${cashSource === "drawer" ? "Cash Drop" : "Safe"}` : bankAccount ? ` · ${bankAccount.name}` : ""})`,
          debitAccount: "Payroll Expense", creditAccount: creditAccountFor(paymentMethod ?? "Cash", cashSource, bankAccount), amountCents: handedCents,
        });
        if (withholdingCents) await postProductionLedger(tx, {
          propertyId: session.propertyId, businessDate: paidOn!, resourceType: "payroll", resourceId: input.id,
          description: `Wages for ${current.employee}: payroll withholding`,
          debitAccount: "Payroll Expense", creditAccount: "Payroll Withholding Payable", amountCents: withholdingCents,
        });
        if (deductionCents) await postProductionLedger(tx, {
          propertyId: session.propertyId, businessDate: paidOn!, resourceType: "payroll", resourceId: input.id,
          description: `Wages for ${current.employee}: payroll deductions`,
          debitAccount: "Payroll Expense", creditAccount: "Payroll Deductions Payable", amountCents: deductionCents,
        });
        if (advanceAppliedCents) await postProductionLedger(tx, {
          propertyId: session.propertyId, businessDate: paidOn!, resourceType: "payroll", resourceId: input.id,
          description: `Wages for ${current.employee}: employee advance applied`,
          debitAccount: "Payroll Expense", creditAccount: "Employee Advances", amountCents: advanceAppliedCents,
        });
        await tx`
          insert into payroll_payments(property_id,payroll_run_id,payroll_entry_id,employee_id,payment_date,amount_cents,payment_method,cash_source,bank_account_id,status,created_by_auth_user_id)
          values(${session.propertyId}::uuid,${current.payrollRunId ?? null}::uuid,${input.id}::uuid,${current.employeeId}::uuid,${paidOn!}::date,${handedCents},${paymentMethod ?? "Other"},${cashSource},${bankAccount?.id ?? null}::uuid,'completed',${session.authUserId ?? null}::uuid)
        `;
        let advanceLeft = Math.max(0, advanceAppliedCents);
        if (advanceLeft) {
          const advances = await tx<Array<{ id: string; remaining: number }>>`
            select ea.id,(ea.amount_cents-coalesce((select sum(case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end) from payroll_advance_allocations paa where paa.advance_id=ea.id),0))::int as remaining
            from employee_advances ea where ea.property_id=${session.propertyId}::uuid and ea.employee_id=${current.employeeId}::uuid and ea.status='open'
              and ea.issued_on<=${paidOn!}::date and ea.allocation_strategy<>'unallocated'
              and (ea.allocation_strategy<>'linked' or ${input.id}::uuid=any(ea.linked_entry_ids))
              -- Pay taken early is her own pay: it comes off first, in full. Advances
              -- after it, oldest first (Payroll may take back only a set amount a pay).
              order by (ea.advance_type='partial_pay') desc,ea.issued_on,ea.created_at for update
          `;
          for (const advance of advances) {
            const applied = Math.min(advanceLeft, Math.max(0, advance.remaining));
            if (!applied) continue;
            await tx`insert into payroll_advance_allocations(property_id,advance_id,payroll_entry_id,allocation_type,allocation_date,amount_cents,created_by_auth_user_id) values(${session.propertyId}::uuid,${advance.id}::uuid,${input.id}::uuid,'payroll',${paidOn!}::date,${applied},${session.authUserId ?? null}::uuid)`;
            if (applied === advance.remaining) await tx`update employee_advances set status='settled',updated_at=now() where id=${advance.id}::uuid`;
            advanceLeft -= applied;
            if (!advanceLeft) break;
          }
          if (advanceLeft) throw new BankAccountError("The selected advance balance changed. Review payroll before paying.");
        }
      }
      return "updated" as const;
    });
    if (typeof updated === "object") return Response.json({ error: updated.problem, ...(updated.code ? { code: updated.code } : {}) }, { status: 409 });
    if (updated === "missing") return Response.json({ error: "Payroll entry not found." }, { status: 404 });
    if (updated === "extras") return Response.json({ error: "Tips and bonus are part of the adjustment: send the adjustment with them." }, { status: 400 });
    if (updated === "paid") return Response.json({ error: "This pay is already marked paid. Mark it Pending to change the adjustment." }, { status: 409 });
    if (updated === "source") return Response.json({ error: "Choose where the cash came from: Cash Drop (front desk drawer) or Cash in Safe." }, { status: 400 });
    if (updated === "breakdown") return Response.json({ error: "Payment must reconcile exactly: gross wages = cash or bank paid + withholding + deductions + advance credit." }, { status: 400 });
    if (updated === "custom") return Response.json({ error: "A custom date range is only for checking hours. Pay each pay period from the Pay Schedule instead." }, { status: 409 });
    return Response.json({ updated: true });
  } catch (error) {
    if (error instanceof ShiftRequiredError || error instanceof BankAccountError) return Response.json({ error: error.message }, { status: 409 });
    return propertyAccessResponse(error);
  }
}

/** Repeated with the same Idempotency-Key (double tap, retry), it runs once. */
export const PATCH = withRequestContext(withIdempotency(handlePATCH));

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
