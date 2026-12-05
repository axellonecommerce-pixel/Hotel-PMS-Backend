import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";

const querySchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  basis: z.enum(["work_period", "pay_date", "transaction_date"]).optional().default("pay_date"),
  view: z.enum(["payroll", "employee-payroll-reconciliation", "advances-employee-credits", "outstanding-payroll", "payroll-payment-history", "employee-earnings-summary", "payroll-corrections", "payroll-cash-reconciliation"]).optional().default("payroll"),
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
    const payrollNames = savedEmployees.map((employee) => employee.name?.trim().toLowerCase() ?? "").filter(Boolean);
    // Custom date ranges are only for checking hours (Payroll says so); they
    // overlap real pay periods, so counting them would pay the same hours
    // twice. They count only once approved or paid. Deleted pay never counts.
    const records = await productionSql()<Array<{ id: string; period: string; employee: string; category: string; minutes: number; grossCents: number; adjustmentCents: number; withholdingCents: number; deductionCents: number; advanceAppliedCents: number; netPayCents: number; paid: boolean; approved: boolean; paidOn: string | null; method: string | null }>>`
      select pe.id,pp.starts_on::text||' to '||pp.ends_on::text as period,e.name as employee,
        case when lower(coalesce(e.job_role,'')) like '%housekeep%' then 'Housekeeping' else 'Other Employee' end as category,
        (pe.regular_minutes+coalesce(pe.overtime_minutes,0)+coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'doubleTimeMinutes')::int end,0))::int as minutes,
        pe.gross_pay_cents as "grossCents",
        coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'adjustmentCents')::int else 0 end,0)::int as "adjustmentCents",pe.paid,
        coalesce(pe.withholding_cents,0)::int as "withholdingCents",coalesce(pe.deduction_cents,0)::int as "deductionCents",
        coalesce(pe.advance_applied_cents,0)::int as "advanceAppliedCents",coalesce(pe.net_pay_cents,pe.gross_pay_cents)::int as "netPayCents",
        coalesce(pe.description like '{%' and pe.description::jsonb->>'status'='Approved',false) as approved,
        pe.paid_on::text as "paidOn",
        case when pe.paid then pe.payment_method end as method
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
      const rows = records.filter((record) => record.paid).map((record) => ({ id: record.id, employee: record.employee, category: record.category, period: record.period, wagesSettled: finalCents(record), actualPaid: cashPaidByEntry.get(record.id) ?? 0, method: record.method ?? "—", paidOn: record.paidOn ?? "" }));
      return Response.json({ report: { metrics: [{ label: "Wages Settled", value: rows.reduce((sum, row) => sum + row.wagesSettled, 0), format: "money" }, { label: "Actual Cash / Bank Paid", value: rows.reduce((sum, row) => sum + row.actualPaid, 0), format: "money" }, { label: "Payments", value: rows.length, format: "number" }], columns: [{ key: "employee", label: "Employee" }, { key: "category", label: "Category" }, { key: "period", label: "Pay Period" }, { key: "wagesSettled", label: "Wages Settled", format: "money", align: "right" }, { key: "actualPaid", label: "Actual Cash / Bank Paid", format: "money", align: "right" }, { key: "method", label: "Method" }, { key: "paidOn", label: "Paid On", format: "date" }], rows, note: "Actual Cash / Bank Paid is read from cash movements. A lower amount than Wages Settled means withholding or advance credit was applied." } });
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
        const rows = records.filter((record) => record.paid).map((record) => { const wages = finalCents(record); const actualPaid = cashPaidByEntry.get(record.id) ?? 0; const advanceApplied = record.advanceAppliedCents || appliedByEntry.get(record.id) || 0; const otherWithholding = record.withholdingCents + record.deductionCents; const explained = actualPaid + advanceApplied + otherWithholding; return { id: record.id, employee: record.employee, period: record.period, wagesSettled: wages, actualPaid, advanceApplied, otherWithholding, unexplainedDifference: Math.abs(wages - explained), status: wages === explained ? "Reconciled" : "Review" }; });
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
        final: finalCents(record), cashPaid: cashPaidByEntry.get(record.id) ?? 0, status: record.paid ? "Paid" : record.approved ? "Approved" : "Pending", paidOn: record.paidOn ?? "", method: record.method ?? "",
      })),
      note: `Date basis: ${input.data.basis === "work_period" ? "work period" : input.data.basis === "transaction_date" ? "actual payment transaction date" : "scheduled/actual pay date"}. Final Pay is wages settled; Actual Cash / Bank Paid comes from the money-movement ledger and excludes advance credit.`,
    } });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
