import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { paidByLabel, untrackedPaidCents } from "@/server/payroll/control";
import { manualStaffPages } from "@/server/payroll/pay-reminders";

const querySchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  basis: z.enum(["work_period", "pay_date", "transaction_date"]).optional().default("pay_date"),
  view: z.enum(["payroll", "employee-payroll-reconciliation", "advances-employee-credits", "outstanding-payroll", "payroll-payment-history", "employee-earnings-summary", "payroll-corrections", "payroll-cash-reconciliation", "payroll-year-end", "payroll-accountant-export"]).optional().default("payroll"),
});

type StoredAdvance = { id?: string; date?: string; amountCents?: number; method?: string; note?: string; allocationStrategy?: string; linkedEntryIds?: string[]; repayments?: Array<{ entryId?: string; cents?: number; date?: string }> };
type StoredEmployee = { name?: string; advances?: StoredAdvance[] };

/** Read-only payroll history. Payroll calculation and approval remain in Payroll. */
async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reports.view");
    const input = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!input.success || input.data.startDate > input.data.endDate) return Response.json({ error: "Choose a valid report date range." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "The production reporting database is unavailable." }, { status: 503 });
    const [settingsRow] = await productionSql()<Array<{ value: { employees?: StoredEmployee[] } | string }>>`
      select value from property_settings where property_id=${session.propertyId}::uuid and key='application_settings'
    `;
    const settings = typeof settingsRow?.value === "string" ? JSON.parse(settingsRow.value) as { employees?: StoredEmployee[] } : settingsRow?.value;
    const savedEmployees = Array.isArray(settings?.employees) ? settings.employees : [];
    // The year-end summary counts wages by the day they were paid, like a W-2.
    if (input.data.view === "payroll-year-end" || input.data.view === "payroll-accountant-export") input.data.basis = "transaction_date";
    const payrollNames = savedEmployees.map((employee) => employee.name?.trim().toLowerCase() ?? "").filter(Boolean);
    // Custom date ranges are only for checking hours (Payroll says so); they
    // overlap real pay periods, so counting them would pay the same hours
    // twice. They count only once approved or paid. Deleted pay never counts.
    const records = await productionSql()<Array<{ id: string; period: string; employee: string; category: string; minutes: number; grossCents: number; adjustmentCents: number; tipsCents: number; bonusCents: number; withholdingCents: number; deductionCents: number; advanceAppliedCents: number; advanceAllocatedCents: number; extraMinutes: number; netPayCents: number; paid: boolean; approved: boolean; paidOn: string | null; method: string | null; cashSource: string | null }>>`
      select pe.id,pp.starts_on::text||' to '||pp.ends_on::text as period,e.name as employee,
        case when lower(coalesce(e.job_role,'')) like '%housekeep%' then 'Housekeeping' else 'Other Employee' end as category,
        (pe.regular_minutes+coalesce(pe.overtime_minutes,0)+coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'doubleTimeMinutes')::int end,0))::int as minutes,
        pe.gross_pay_cents as "grossCents",
        (coalesce(pe.overtime_minutes,0)+coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'doubleTimeMinutes')::int end,0))::int as "extraMinutes",
        coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'adjustmentCents')::int else 0 end,0)::int as "adjustmentCents",pe.paid,
        coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'tipsCents')::int else 0 end,0)::int as "tipsCents",
        coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'bonusCents')::int else 0 end,0)::int as "bonusCents",
        coalesce(pe.withholding_cents,0)::int as "withholdingCents",coalesce(pe.deduction_cents,0)::int as "deductionCents",
        coalesce(pe.advance_applied_cents,0)::int as "advanceAppliedCents",coalesce(pe.net_pay_cents,pe.gross_pay_cents)::int as "netPayCents",
        coalesce((select sum(case when a.allocation_type='reversal' then -a.amount_cents else a.amount_cents end) from payroll_advance_allocations a
          where a.payroll_entry_id=pe.id and a.allocation_type in ('payroll','reversal')),0)::int as "advanceAllocatedCents",
        coalesce(pe.description like '{%' and pe.description::jsonb->>'status'='Approved',false) as approved,
        pe.paid_on::text as "paidOn",
        case when pe.paid then pe.payment_method end as method,pe.cash_source as "cashSource"
      from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id join employees e on e.id=pe.employee_id
      where pe.property_id=${session.propertyId}::uuid
        and (
          (${input.data.basis}='work_period' and pp.starts_on >= ${input.data.startDate}::date and pp.ends_on <= ${input.data.endDate}::date)
          or (${input.data.basis}='pay_date' and coalesce(pe.paid_on,pp.scheduled_pay_date) between ${input.data.startDate}::date and ${input.data.endDate}::date)
          or (${input.data.basis}='transaction_date' and pe.paid and pe.paid_on between ${input.data.startDate}::date and ${input.data.endDate}::date)
        )
        and not coalesce(pe.description like '{%' and (pe.description::jsonb->>'removed')::boolean, false)
        and (lower(e.name) = any(${payrollNames}::text[]) or pe.paid or (pe.description like '{%' and pe.description::jsonb->>'status'='Approved'))
        and (pp.status <> 'custom' or pe.paid or (pe.description like '{%' and pe.description::jsonb->>'status'='Approved'))
        and (pe.gross_pay_cents <> 0 or pe.paid)
      order by pp.ends_on desc,e.name
    `;
    const finalCents = (record: (typeof records)[number]) => record.grossCents + record.adjustmentCents;
    // "Paid from advance" rather than "Other" for wages an advance covered.
    const paidBy = (record: (typeof records)[number]) => record.paid ? paidByLabel({
      paymentMethod: record.method, paidAmountCents: cashPaidByEntry.get(record.id) ?? 0,
      advanceCents: Math.max(record.advanceAppliedCents, record.advanceAllocatedCents),
      untrackedCash: record.method === "Cash" && !trackedIds.has(record.id) && (cashPaidByEntry.get(record.id) ?? 0) > 0,
    }) : "";
    const sumOf = (list: ReadonlyArray<(typeof records)[number]>, value: (record: (typeof records)[number]) => number) => list.reduce((sum, record) => sum + value(record), 0);
    const paid = records.filter((record) => record.paid);
    const paymentMovements = records.length ? await productionSql()<Array<{ entryId: string; cashPaidCents: number }>>`
      select resource_id::text as "entryId",
        coalesce(sum(case when kind='payroll' then amount_cents when kind='reversal' then -amount_cents else 0 end),0)::int as "cashPaidCents"
      from cash_movements
      where property_id=${session.propertyId}::uuid and resource_type='payroll' and resource_id=any(${records.map((record) => record.id)}::uuid[])
      group by resource_id
    ` : [];
    const normalizedPayments = records.length ? await productionSql()<Array<{ entryId: string; paidCents: number }>>`
      select payroll_entry_id as "entryId",coalesce(sum(case when status='completed' then amount_cents when status='reversed' then -amount_cents else 0 end),0)::int as "paidCents"
      from payroll_payments where property_id=${session.propertyId}::uuid and payroll_entry_id=any(${records.map((record) => record.id)}::uuid[]) group by payroll_entry_id
    ` : [];
    const normalizedPaidByEntry = new Map(normalizedPayments.map((payment) => [payment.entryId, Math.max(0, payment.paidCents)]));
    const cashPaidByEntry = new Map(paymentMovements.map((movement) => [movement.entryId, normalizedPaidByEntry.get(movement.entryId) ?? Math.max(0, movement.cashPaidCents)]));
    for (const [entryId, cents] of normalizedPaidByEntry) cashPaidByEntry.set(entryId, cents);
    const trackedIds = new Set(cashPaidByEntry.keys());
    // Wages paid before payments were recorded have no payment or cash
    // movement on file: count what was handed over, not $0.
    for (const record of paid) if (!cashPaidByEntry.has(record.id)) cashPaidByEntry.set(record.id, untrackedPaidCents({
      wagesCents: finalCents(record), advanceAppliedCents: Math.max(record.advanceAppliedCents, record.advanceAllocatedCents),
      withholdingCents: record.withholdingCents, deductionCents: record.deductionCents,
    }));
    // Staff on "Manual / no schedule" have no pay row for hours since their
    // last pay; Payroll works them out from the time clock. Count them as
    // not paid yet (as of today), the same as Payroll shows, unless a pay row
    // was already approved for them. Wages-paid views are unaffected.
    if (input.data.basis !== "transaction_date") {
      for (const { page } of await manualStaffPages(productionSql(), session.propertyId)) {
        const name = page.employeeName;
        const since = page.notPaid.since;
        if (!since || page.notPaid.earnedCents <= 0 || since > input.data.endDate) continue;
        if (records.some((record) => record.employee === name && !record.paid && record.approved)) continue;
        records.push({
          id: `not-paid-${name}`, period: `${since} to ${page.today} (no pay schedule)`, employee: name,
          category: records.find((record) => record.employee === name)?.category ?? "Other Employee",
          minutes: page.notPaid.minutes, grossCents: page.notPaid.earnedCents, adjustmentCents: 0, tipsCents: 0, bonusCents: 0,
          withholdingCents: 0, deductionCents: 0, advanceAppliedCents: 0, advanceAllocatedCents: 0, extraMinutes: 0, netPayCents: page.notPaid.earnedCents,
          paid: false, approved: false, paidOn: null, method: null, cashSource: null,
        });
      }
    }
    const normalizedAdvances = await productionSql()<Array<{ id: string; employee: string; date: string; issued: number; openingBalance: number; appliedInRange: number; appliedThroughEnd: number; balance: number; method: string; allocation: string; status: string; note: string }>>`
      select ea.id,e.name as employee,ea.issued_on::text as date,ea.amount_cents::int as issued,
        case when ea.issued_on < ${input.data.startDate}::date then greatest(0,ea.amount_cents-coalesce(sum(case when paa.allocation_date < ${input.data.startDate}::date then case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end else 0 end),0)) else 0 end::int as "openingBalance",
        coalesce(sum(case when paa.allocation_date between ${input.data.startDate}::date and ${input.data.endDate}::date then case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end else 0 end),0)::int as "appliedInRange",
        coalesce(sum(case when paa.allocation_date <= ${input.data.endDate}::date then case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end else 0 end),0)::int as "appliedThroughEnd",
        greatest(0,ea.amount_cents-coalesce(sum(case when paa.allocation_date <= ${input.data.endDate}::date then case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end else 0 end),0))::int as balance,
        ea.payment_method as method,case ea.allocation_strategy when 'linked' then 'Linked to selected payroll' when 'oldest' then 'Oldest unpaid payroll' else 'Unallocated' end as allocation,
        case when greatest(0,ea.amount_cents-coalesce(sum(case when paa.allocation_date <= ${input.data.endDate}::date then case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end else 0 end),0))=0 then 'Settled' when coalesce(sum(case when paa.allocation_date <= ${input.data.endDate}::date then case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end else 0 end),0)>0 then 'Partially applied' else 'Open' end as status,
        coalesce(ea.note,'') as note
      from employee_advances ea join employees e on e.id=ea.employee_id left join payroll_advance_allocations paa on paa.advance_id=ea.id
      where ea.property_id=${session.propertyId}::uuid and ea.issued_on <= ${input.data.endDate}::date and ea.status <> 'void'
      group by ea.id,e.name
      order by ea.issued_on desc,e.name
    `;
    if (input.data.view === "outstanding-payroll") {
      const rows = records.filter((record) => !record.paid).map((record) => ({ id: record.id, employee: record.employee, category: record.category, period: record.period, hours: record.minutes / 60, earned: finalCents(record), status: record.approved ? "Approved" : "Pending" }));
      return Response.json({ report: { metrics: [{ label: "Outstanding Wages", value: rows.reduce((sum, row) => sum + row.earned, 0), format: "money" }, { label: "Employees Owed", value: new Set(rows.map((row) => row.employee)).size, format: "number" }, { label: "Open Pay Records", value: rows.length, format: "number" }], columns: [{ key: "employee", label: "Employee" }, { key: "category", label: "Category" }, { key: "period", label: "Pay Period" }, { key: "hours", label: "Hours", format: "hours", align: "right" }, { key: "earned", label: "Wages Outstanding", format: "money", align: "right" }, { key: "status", label: "Status", format: "status" }], rows, note: "Earned payroll that has not been finalized as paid. Employee advance credit is shown separately in Employee Payroll Reconciliation." } });
    }
    if (input.data.view === "payroll-payment-history") {
      const rows = records.filter((record) => record.paid).map((record) => ({ id: record.id, employee: record.employee, category: record.category, period: record.period, wagesSettled: finalCents(record), actualPaid: cashPaidByEntry.get(record.id) ?? 0, method: paidBy(record), paidOn: record.paidOn ?? "" }));
      return Response.json({ report: { metrics: [{ label: "Wages Settled", value: rows.reduce((sum, row) => sum + row.wagesSettled, 0), format: "money" }, { label: "Actual Cash / Bank Paid", value: rows.reduce((sum, row) => sum + row.actualPaid, 0), format: "money" }, { label: "Payments", value: rows.length, format: "number" }], columns: [{ key: "employee", label: "Employee" }, { key: "category", label: "Category" }, { key: "period", label: "Pay Period" }, { key: "wagesSettled", label: "Wages Settled", format: "money", align: "right" }, { key: "actualPaid", label: "Actual Cash / Bank Paid", format: "money", align: "right" }, { key: "method", label: "Method" }, { key: "paidOn", label: "Paid On", format: "date" }], rows, note: "Actual Cash / Bank Paid is read from cash movements. A lower amount than Wages Settled means withholding or advance credit was applied." } });
    }
    if (input.data.view === "payroll-year-end") {
      const paidRecords = records.filter((record) => record.paid);
      const key = (name: string) => name.trim().toLowerCase();
      const names = [...new Set([...paidRecords.map((record) => record.employee), ...normalizedAdvances.filter((advance) => advance.date >= input.data.startDate).map((advance) => advance.employee)])].sort((a, b) => a.localeCompare(b));
      const rows = names.map((employee, index) => {
        const own = paidRecords.filter((record) => key(record.employee) === key(employee));
        const ownAdvances = normalizedAdvances.filter((advance) => key(advance.employee) === key(employee));
        const payDates = own.map((record) => record.paidOn ?? "").filter(Boolean).sort();
        return {
          id: `year-end-${index}`, employee, category: own[0]?.category ?? "Other Employee", payments: own.length,
          hours: sumOf(own, (record) => record.minutes) / 60, overtimeHours: sumOf(own, (record) => record.extraMinutes) / 60,
          grossWages: sumOf(own, finalCents), tips: sumOf(own, (record) => record.tipsCents), bonuses: sumOf(own, (record) => record.bonusCents), withholding: sumOf(own, (record) => record.withholdingCents), deductions: sumOf(own, (record) => record.deductionCents),
          advanceTakenBack: sumOf(own, (record) => Math.max(record.advanceAppliedCents, record.advanceAllocatedCents)),
          paid: sumOf(own, (record) => cashPaidByEntry.get(record.id) ?? 0),
          advancesGiven: ownAdvances.filter((advance) => advance.date >= input.data.startDate).reduce((sum, advance) => sum + advance.issued, 0),
          advanceBalance: ownAdvances.reduce((sum, advance) => sum + advance.balance, 0),
          firstPay: payDates[0] ?? "—", lastPay: payDates[payDates.length - 1] ?? "—",
        };
      });
      const total = (field: "grossWages" | "paid" | "withholding" | "advanceTakenBack") => rows.reduce((sum, row) => sum + row[field], 0);
      return Response.json({ report: {
        metrics: [{ label: "Gross Wages Paid", value: total("grossWages"), format: "money" }, { label: "Cash / Bank Paid", value: total("paid"), format: "money" }, { label: "Advances Taken Back", value: total("advanceTakenBack"), format: "money" }, { label: "Tax Withheld", value: total("withholding"), format: "money" }, { label: "Employees", value: rows.length, format: "number" }],
        columns: [{ key: "employee", label: "Employee" }, { key: "category", label: "Category" }, { key: "payments", label: "Payments", format: "number", align: "right" }, { key: "hours", label: "Hours", format: "hours", align: "right" }, { key: "overtimeHours", label: "Overtime Hours", format: "hours", align: "right" }, { key: "grossWages", label: "Gross Wages", format: "money", align: "right" }, { key: "tips", label: "Tips (in Gross)", format: "money", align: "right" }, { key: "bonuses", label: "Bonuses (in Gross)", format: "money", align: "right" }, { key: "withholding", label: "Tax Withheld", format: "money", align: "right" }, { key: "deductions", label: "Deductions", format: "money", align: "right" }, { key: "advanceTakenBack", label: "Advances Taken Back", format: "money", align: "right" }, { key: "paid", label: "Cash / Bank Paid", format: "money", align: "right" }, { key: "advancesGiven", label: "Advances Given", format: "money", align: "right" }, { key: "advanceBalance", label: "Advance Owed at End", format: "money", align: "right" }, { key: "firstPay", label: "First Pay" }, { key: "lastPay", label: "Last Pay" }],
        rows,
        note: `Wages by the date they were paid, ${input.data.startDate} to ${input.data.endDate}. Gross Wages = Cash / Bank Paid + Advances Taken Back + Tax Withheld + Deductions. For your accountant's year-end and W-2 work; InnSeva does not file payroll taxes or W-2s.`,
      } });
    }
    if (input.data.view === "payroll-accountant-export") {
      // Every payroll money event in the dates, oldest first: wages paid, money
      // given before payday, advances taken back or paid back, and pay undone.
      const [events, undone] = await Promise.all([
        productionSql()<Array<{ id: string; date: string; employee: string; type: string; amountCents: number; method: string | null; cashSource: string | null; note: string | null; allocation: string | null }>>`
          select ea.id::text,ea.issued_on::text as date,e.name as employee,ea.advance_type as type,ea.amount_cents::int as "amountCents",ea.payment_method as method,ea.cash_source as "cashSource",ea.note,null::text as allocation
          from employee_advances ea join employees e on e.id=ea.employee_id
          where ea.property_id=${session.propertyId}::uuid and ea.status<>'void' and ea.issued_on between ${input.data.startDate}::date and ${input.data.endDate}::date
          union all
          select paa.id::text,paa.allocation_date::text,e.name,ea.advance_type,paa.amount_cents::int,null,null,paa.note,paa.allocation_type
          from payroll_advance_allocations paa join employee_advances ea on ea.id=paa.advance_id join employees e on e.id=ea.employee_id
          where paa.property_id=${session.propertyId}::uuid and paa.allocation_type='employee_repayment' and paa.allocation_date between ${input.data.startDate}::date and ${input.data.endDate}::date
        `,
        productionSql()<Array<{ id: string; date: string; employee: string; amountCents: number; method: string | null; cashSource: string | null; note: string | null }>>`
          select pp.id::text,pp.payment_date::text as date,e.name as employee,pp.amount_cents::int as "amountCents",pp.payment_method as method,pp.cash_source as "cashSource",pp.note
          from payroll_payments pp join employees e on e.id=pp.employee_id
          where pp.property_id=${session.propertyId}::uuid and pp.reversal_of_id is not null and pp.payment_date between ${input.data.startDate}::date and ${input.data.endDate}::date
        `,
      ]);
      const from = (cashSource: string | null, method: string | null) => cashSource === "drawer" ? "Front desk drawer" : cashSource === "safe" ? "Safe" : method && method !== "Cash" && method !== "Other" ? "Bank" : "";
      const advanceLabel: Record<string, string> = { partial_pay: "Pay taken early", advance: "Advance given", overpayment: "Overpayment given" };
      const blank = { period: "", hours: 0, wages: 0, tips: 0, bonus: 0, tax: 0, deductions: 0, takenBack: 0, cashPaid: 0, given: 0, paidBack: 0 };
      const rows = [
        ...paid.map((record) => ({
          ...blank, id: `pay-${record.id}`, date: record.paidOn ?? "", employee: record.employee, type: "Wages paid", period: record.period,
          hours: record.minutes / 60, wages: finalCents(record), tips: record.tipsCents, bonus: record.bonusCents, tax: record.withholdingCents, deductions: record.deductionCents,
          takenBack: Math.max(record.advanceAppliedCents, record.advanceAllocatedCents), cashPaid: cashPaidByEntry.get(record.id) ?? 0,
          method: paidBy(record), from: from(record.cashSource, record.method), note: "",
        })),
        ...events.map((event) => event.allocation
          ? { ...blank, id: `repay-${event.id}`, date: event.date, employee: event.employee, type: "Paid back by employee", paidBack: event.amountCents, method: "", from: "", note: event.note ?? "" }
          : { ...blank, id: `advance-${event.id}`, date: event.date, employee: event.employee, type: advanceLabel[event.type] ?? "Advance given", given: event.amountCents, method: event.method ?? "", from: from(event.cashSource, event.method), note: event.note ?? "" }),
        ...undone.map((payment) => ({ ...blank, id: `undo-${payment.id}`, date: payment.date, employee: payment.employee, type: "Pay undone (cash back)", cashPaid: -payment.amountCents, method: payment.method ?? "", from: from(payment.cashSource, payment.method), note: payment.note ?? "" })),
      ].sort((a, b) => a.date.localeCompare(b.date) || a.employee.localeCompare(b.employee) || a.type.localeCompare(b.type));
      const total = (field: "wages" | "cashPaid" | "given" | "paidBack" | "takenBack" | "tax") => rows.reduce((sum, row) => sum + row[field], 0);
      const metrics = [{ label: "Wages Paid", value: total("wages"), format: "money" }, { label: "Cash / Bank Paid for Wages", value: total("cashPaid"), format: "money" }, { label: "Given Before Payday", value: total("given"), format: "money" }, { label: "Taken Back from Pay", value: total("takenBack"), format: "money" }, { label: "Paid Back by Employees", value: total("paidBack"), format: "money" }, { label: "Tax Withheld", value: total("tax"), format: "money" }];
      // Amounts that do not apply to a row (0) are left blank.
      const shown = rows.map((row) => Object.fromEntries(Object.entries(row).map(([field, value]) => [field, value === 0 ? "" : value])));
      return Response.json({ report: {
        metrics, rows: shown,
        columns: [{ key: "date", label: "Date" }, { key: "employee", label: "Employee" }, { key: "type", label: "Type" }, { key: "period", label: "Pay Period" }, { key: "hours", label: "Hours", format: "hours", align: "right" }, { key: "wages", label: "Gross Wages", format: "money", align: "right" }, { key: "tips", label: "Tips (in Gross)", format: "money", align: "right" }, { key: "bonus", label: "Bonus (in Gross)", format: "money", align: "right" }, { key: "tax", label: "Tax Withheld", format: "money", align: "right" }, { key: "deductions", label: "Deductions", format: "money", align: "right" }, { key: "takenBack", label: "Advance Taken Back", format: "money", align: "right" }, { key: "cashPaid", label: "Cash / Bank Paid", format: "money", align: "right" }, { key: "given", label: "Given Before Payday", format: "money", align: "right" }, { key: "paidBack", label: "Paid Back", format: "money", align: "right" }, { key: "method", label: "Paid By" }, { key: "from", label: "Paid From" }, { key: "note", label: "Note" }],
        note: `Every payroll money event from ${input.data.startDate} to ${input.data.endDate}, by the date it happened. On a Wages row, Gross Wages = Cash / Bank Paid + Advance Taken Back + Tax Withheld + Deductions; money given before payday is its own row and is taken back on a later Wages row. For your accountant; InnSeva does not file payroll taxes or W-2s.`,
      } });
    }
    if (input.data.view === "employee-earnings-summary") {
      const names = [...new Set(records.map((record) => record.employee))];
      const rows = names.map((employee, index) => { const own = records.filter((record) => record.employee === employee); return { id: `earning-${index}`, employee, category: own[0]?.category ?? "Other Employee", hours: sumOf(own, (record) => record.minutes) / 60, gross: sumOf(own, (record) => record.grossCents), adjustments: sumOf(own, (record) => record.adjustmentCents), final: sumOf(own, finalCents), actualPaid: own.reduce((sum, record) => sum + (cashPaidByEntry.get(record.id) ?? 0), 0) }; });
      return Response.json({ report: { metrics: [{ label: "Total Earnings", value: rows.reduce((sum, row) => sum + row.final, 0), format: "money" }, { label: "Total Hours", value: rows.reduce((sum, row) => sum + row.hours, 0), format: "hours" }, { label: "Employees", value: rows.length, format: "number" }], columns: [{ key: "employee", label: "Employee" }, { key: "category", label: "Category" }, { key: "hours", label: "Hours", format: "hours", align: "right" }, { key: "gross", label: "Gross", format: "money", align: "right" }, { key: "adjustments", label: "Adjustments", format: "money", align: "right" }, { key: "final", label: "Final Earnings", format: "money", align: "right" }, { key: "actualPaid", label: "Actual Paid", format: "money", align: "right" }], rows } });
    }
    if (input.data.view === "payroll-corrections") {
      const rows = records.filter((record) => record.adjustmentCents !== 0).map((record) => ({ id: record.id, employee: record.employee, period: record.period, gross: record.grossCents, adjustment: record.adjustmentCents, correctedTotal: finalCents(record), status: record.paid ? "Finalized" : record.approved ? "Approved" : "Pending" }));
      return Response.json({ report: { metrics: [{ label: "Net Adjustments", value: rows.reduce((sum, row) => sum + row.adjustment, 0), format: "money" }, { label: "Corrected Records", value: rows.length, format: "number" }], columns: [{ key: "employee", label: "Employee" }, { key: "period", label: "Pay Period" }, { key: "gross", label: "Original Gross", format: "money", align: "right" }, { key: "adjustment", label: "Correction", format: "money", align: "right" }, { key: "correctedTotal", label: "Corrected Total", format: "money", align: "right" }, { key: "status", label: "Status", format: "status" }], rows, note: "Finalized payroll cannot be edited directly. Reverse it first so the audit trail keeps the original payment and its correction." } });
    }
    if (["employee-payroll-reconciliation", "advances-employee-credits", "payroll-cash-reconciliation"].includes(input.data.view)) {
      if (input.data.view === "payroll-cash-reconciliation") {
        const appliedByEntry = new Map<string, number>();
        for (const employee of savedEmployees) for (const advance of employee.advances ?? []) for (const repayment of advance.repayments ?? []) appliedByEntry.set(repayment.entryId ?? "", (appliedByEntry.get(repayment.entryId ?? "") ?? 0) + Math.max(0, repayment.cents ?? 0));
        const rows = records.filter((record) => record.paid).map((record) => { const wages = finalCents(record); const actualPaid = cashPaidByEntry.get(record.id) ?? 0; const advanceApplied = record.advanceAppliedCents || record.advanceAllocatedCents || appliedByEntry.get(record.id) || 0; const otherWithholding = record.withholdingCents + record.deductionCents; const explained = actualPaid + advanceApplied + otherWithholding; return { id: record.id, employee: record.employee, period: record.period, wagesSettled: wages, actualPaid, advanceApplied, otherWithholding, unexplainedDifference: Math.abs(wages - explained), status: wages === explained ? "Reconciled" : "Review" }; });
        return Response.json({ report: { metrics: [{ label: "Wages Settled", value: rows.reduce((sum, row) => sum + row.wagesSettled, 0), format: "money" }, { label: "Direct Payroll Cash", value: rows.reduce((sum, row) => sum + row.actualPaid, 0), format: "money" }, { label: "Advance Applied", value: rows.reduce((sum, row) => sum + row.advanceApplied, 0), format: "money" }, { label: "Needs Review", value: rows.filter((row) => row.status === "Review").length, format: "number" }], columns: [{ key: "employee", label: "Employee" }, { key: "period", label: "Pay Period" }, { key: "wagesSettled", label: "Wages Settled", format: "money", align: "right" }, { key: "actualPaid", label: "Direct Payroll Cash", format: "money", align: "right" }, { key: "advanceApplied", label: "Advance Applied", format: "money", align: "right" }, { key: "otherWithholding", label: "Other Withholding", format: "money", align: "right" }, { key: "unexplainedDifference", label: "Unexplained Difference", format: "money", align: "right" }, { key: "status", label: "Status", format: "status" }], rows, note: "This report reconciles finalized payroll entries. Direct Payroll Cash excludes separately recorded advances; those appear in Advances & Employee Credits and Employee Payroll Reconciliation." } });
      }
      if (input.data.view === "advances-employee-credits") {
        const legacyRows = savedEmployees.flatMap((employee) => (employee.advances ?? []).filter((advance) => (advance.date ?? "") >= input.data.startDate && (advance.date ?? "") <= input.data.endDate).map((advance, index) => {
          const applied = (advance.repayments ?? []).filter((repayment) => (repayment.date ?? "") <= input.data.endDate).reduce((sum, repayment) => sum + Math.max(0, repayment.cents ?? 0), 0);
          const balance = Math.max(0, (advance.amountCents ?? 0) - applied);
          return { id: advance.id ?? `${employee.name}-${index}`, employee: employee.name ?? "Employee", date: advance.date ?? "", issued: advance.amountCents ?? 0, applied, balance, method: advance.method ?? "—", allocation: advance.linkedEntryIds?.length ? "Linked to selected payroll" : advance.allocationStrategy === "oldest" ? "Oldest unpaid payroll" : "Unallocated", status: balance === 0 ? "Settled" : applied ? "Partially applied" : "Open", note: advance.note ?? "" };
        }));
        const rows = normalizedAdvances.length ? normalizedAdvances.filter((advance) => advance.date >= input.data.startDate).map((advance) => ({ ...advance, applied: advance.appliedThroughEnd })) : legacyRows;
        return Response.json({ report: {
          metrics: [
            { label: "Advances Issued", value: rows.reduce((sum, row) => sum + row.issued, 0), format: "money" },
            { label: "Applied to Payroll", value: rows.reduce((sum, row) => sum + row.applied, 0), format: "money" },
            { label: "Open Employee Credit", value: rows.reduce((sum, row) => sum + row.balance, 0), format: "money" },
            { label: "Open Advances", value: rows.filter((row) => row.balance > 0).length, format: "number" },
          ],
          columns: [
            { key: "employee", label: "Employee" }, { key: "date", label: "Date Given", format: "date" }, { key: "issued", label: "Issued", format: "money", align: "right" },
            { key: "applied", label: "Applied", format: "money", align: "right" }, { key: "balance", label: "Balance", format: "money", align: "right" },
            { key: "method", label: "Paid By" }, { key: "allocation", label: "Allocation" }, { key: "status", label: "Status", format: "status" }, { key: "note", label: "Note" },
          ], rows,
          note: "Every advance is separate from earned wages until it is applied to payroll. Unallocated balances remain employee credit and never silently reduce a pay run.",
        } });
      }
      const employeeNames = new Set([...records.map((record) => record.employee), ...normalizedAdvances.map((advance) => advance.employee), ...savedEmployees.map((employee) => employee.name ?? "").filter(Boolean)]);
      const rows = [...employeeNames].sort().map((employee, index) => {
        const employeeRecords = records.filter((record) => record.employee === employee);
        const advances = savedEmployees.find((item) => item.name?.trim().toLowerCase() === employee.trim().toLowerCase())?.advances ?? [];
        const normalizedOwnAdvances = normalizedAdvances.filter((advance) => advance.employee.trim().toLowerCase() === employee.trim().toLowerCase());
        const openingAdvanceBalance = normalizedOwnAdvances.length ? normalizedOwnAdvances.reduce((sum, advance) => sum + advance.openingBalance, 0) : advances.filter((advance) => (advance.date ?? "") < input.data.startDate).reduce((sum, advance) => sum + Math.max(0, (advance.amountCents ?? 0) - (advance.repayments ?? []).filter((repayment) => (repayment.date ?? "") < input.data.startDate).reduce((total, repayment) => total + Math.max(0, repayment.cents ?? 0), 0)), 0);
        const advancesIssued = normalizedOwnAdvances.length ? normalizedOwnAdvances.filter((advance) => advance.date >= input.data.startDate).reduce((sum, advance) => sum + advance.issued, 0) : advances.filter((advance) => (advance.date ?? "") >= input.data.startDate && (advance.date ?? "") <= input.data.endDate).reduce((sum, advance) => sum + Math.max(0, advance.amountCents ?? 0), 0);
        const advancesApplied = normalizedOwnAdvances.length ? normalizedOwnAdvances.reduce((sum, advance) => sum + advance.appliedInRange, 0) : advances.reduce((sum, advance) => sum + (advance.repayments ?? []).filter((repayment) => (repayment.date ?? "") >= input.data.startDate && (repayment.date ?? "") <= input.data.endDate).reduce((total, repayment) => total + Math.max(0, repayment.cents ?? 0), 0), 0);
        const advanceBalance = normalizedOwnAdvances.length ? normalizedOwnAdvances.reduce((sum, advance) => sum + advance.balance, 0) : advances.filter((advance) => (advance.date ?? "") <= input.data.endDate).reduce((sum, advance) => sum + Math.max(0, (advance.amountCents ?? 0) - (advance.repayments ?? []).filter((repayment) => (repayment.date ?? "") <= input.data.endDate).reduce((total, repayment) => total + Math.max(0, repayment.cents ?? 0), 0)), 0);
        const earned = sumOf(employeeRecords, finalCents);
        const payrollSettled = sumOf(employeeRecords.filter((record) => record.paid), finalCents);
        const cashPaid = employeeRecords.reduce((sum, record) => sum + (cashPaidByEntry.get(record.id) ?? 0), 0);
        const wagesOutstanding = sumOf(employeeRecords.filter((record) => !record.paid), finalCents);
        const netCashDue = Math.max(0, wagesOutstanding - advanceBalance);
        const totalCashGiven = cashPaid + advancesIssued;
        return { id: `employee-${index}`, employee, category: employeeRecords[0]?.category ?? "Other Employee", hours: sumOf(employeeRecords, (record) => record.minutes) / 60, earned, payrollSettled, cashPaid, openingAdvanceBalance, advancesIssued, totalCashGiven, advancesApplied, advanceBalance, wagesOutstanding, netCashDue, status: netCashDue > 0 ? "Payment due" : advanceBalance > 0 ? "Advance carried forward" : wagesOutstanding > 0 ? "Covered by advance" : "Reconciled" };
      });
      const total = (key: "earned" | "payrollSettled" | "cashPaid" | "openingAdvanceBalance" | "advancesIssued" | "totalCashGiven" | "advancesApplied" | "advanceBalance" | "wagesOutstanding" | "netCashDue") => rows.reduce((sum, row) => sum + row[key], 0);
      return Response.json({ report: {
        metrics: [
          { label: "Earned Wages", value: total("earned"), format: "money" },
          { label: "Opening Advance Balance", value: total("openingAdvanceBalance"), format: "money" },
          { label: "Total Cash Given", value: total("totalCashGiven"), format: "money" },
          { label: "Open Advance Balance", value: total("advanceBalance"), format: "money" },
          { label: "Net Cash Due", value: total("netCashDue"), format: "money" },
        ],
        columns: [
          { key: "employee", label: "Employee" }, { key: "category", label: "Category" }, { key: "hours", label: "Hours", format: "hours", align: "right" },
          { key: "earned", label: "Earned Wages", format: "money", align: "right" }, { key: "payrollSettled", label: "Payroll Settled", format: "money", align: "right" },
          { key: "cashPaid", label: "Direct Payroll Cash", format: "money", align: "right" },
          { key: "openingAdvanceBalance", label: "Opening Advance Balance", format: "money", align: "right" },
          { key: "advancesIssued", label: "Advances / Overpayments Given", format: "money", align: "right" }, { key: "totalCashGiven", label: "Total Cash Given", format: "money", align: "right" }, { key: "advancesApplied", label: "Advances Applied", format: "money", align: "right" },
          { key: "advanceBalance", label: "Advance Balance", format: "money", align: "right" }, { key: "wagesOutstanding", label: "Wages Outstanding", format: "money", align: "right" },
          { key: "netCashDue", label: "Net Cash Due", format: "money", align: "right" }, { key: "status", label: "Reconciliation Status", format: "status" },
        ], rows,
        note: "Two equations make the period reproducible: Payroll Settled = Direct Payroll Cash + Advances Applied + withholding/deductions; Ending Advance Balance = Opening Advance Balance + Advances Issued − Advances Applied/repayments. Total Cash Given = Direct Payroll Cash + advances issued during this range.",
      } });
    }
    return Response.json({ report: {
      metrics: [
        { label: "Final Payroll", value: sumOf(records, finalCents), format: "money" },
        { label: "Paid", value: sumOf(paid, finalCents), format: "money" },
        { label: "Actual Cash / Bank Paid", value: records.reduce((sum, record) => sum + (cashPaidByEntry.get(record.id) ?? 0), 0), format: "money" },
        { label: "Not Yet Paid", value: sumOf(records.filter((record) => !record.paid), finalCents), format: "money" },
      ],
      columns: [
        { key: "period", label: "Pay Period" }, { key: "employee", label: "Employee" }, { key: "hours", label: "Hours", format: "hours", align: "right" },
        { key: "gross", label: "Gross Pay", format: "money", align: "right" }, { key: "adjustment", label: "Adjustment", format: "money", align: "right" },
        { key: "final", label: "Final Pay", format: "money", align: "right" }, { key: "cashPaid", label: "Actual Cash / Bank Paid", format: "money", align: "right" }, { key: "status", label: "Status", format: "status" },
        { key: "paidOn", label: "Paid On", format: "date" }, { key: "method", label: "Paid By" },
      ],
      rows: records.map((record) => ({
        id: record.id, period: record.period, employee: record.employee, hours: record.minutes / 60, gross: record.grossCents, adjustment: record.adjustmentCents,
        final: finalCents(record), cashPaid: cashPaidByEntry.get(record.id) ?? 0, status: record.paid ? "Paid" : record.approved ? "Approved" : "Pending", paidOn: record.paidOn ?? "", method: paidBy(record),
      })),
      note: `Date basis: ${input.data.basis === "work_period" ? "work period" : input.data.basis === "transaction_date" ? "actual payment transaction date" : "scheduled/actual pay date"}. Final Pay is wages settled; Actual Cash / Bank Paid comes from the money-movement ledger and excludes advance credit.`,
    } });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
