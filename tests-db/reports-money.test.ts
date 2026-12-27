// Phase 1 report money fixes, on the throwaway database (after the payroll tests).
import "./guard";
import { afterAll, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const B = "22222222-2222-4222-8222-222222222222";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: B, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const revenue = await import(`${SRC}/app/api/reports/revenue-performance/route.ts`);
const expenses = await import(`${SRC}/app/api/reports/expenses/route.ts`);
const detail = await import(`${SRC}/app/api/reports/financial-detail/route.ts`);
const payroll = await import(`${SRC}/app/api/reports/payroll/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
const report = async (handler: { GET: (request: Request) => Promise<Response> }, query: string) => {
  const response = await handler.GET(new Request(`http://x/r?${query}`));
  const body = await response.json();
  if (!body.report) throw new Error(JSON.stringify(body));
  return body.report as { metrics: Array<{ label: string; value: number }>; rows: Array<Record<string, unknown>>; columns: Array<{ key: string }> };
};
const metric = (rep: { metrics: Array<{ label: string; value: number }> }, label: string) => rep.metrics.find((item) => item.label === label)?.value;
const R1 = "33333333-0000-4000-8000-000000000001";
const R2 = "33333333-0000-4000-8000-000000000002";
const R3 = "33333333-0000-4000-8000-000000000003";
const marker = "reports-money-test";

afterAll(async () => {
  await sql`delete from ledger_entries where property_id=${B}::uuid and (description like ${marker + "%"} or resource_id in (${R1}::uuid,${R2}::uuid,${R3}::uuid))`;
  await sql`delete from payment_allocations where property_id=${B}::uuid and folio_id in (select id from folios where number like 'TEST-%')`;
  await sql`delete from payments where property_id=${B}::uuid and note=${marker}`;
  await sql`delete from charges where property_id=${B}::uuid and description=${marker}`;
  await sql`delete from folios where property_id=${B}::uuid and number like 'TEST-%'`;
  await sql`delete from reservations where property_id=${B}::uuid and confirmation_number like 'TEST-%'`;
  await sql`delete from guests where property_id=${B}::uuid and last_name=${marker}`;
  await sql.end();
});

const post = (date: string, debit: string, credit: string, cents: number, resourceType: string, resourceId: string, description: string) => sql`
  insert into ledger_entries(property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values
  (${B}::uuid,${date}::date,${debit},${cents},0,${resourceType},${resourceId}::uuid,${description}),
  (${B}::uuid,${date}::date,${credit},0,${cents},${resourceType},${resourceId}::uuid,${description})`;

test("profit and expenses count every ledger expense, like the Trial Balance", async () => {
  const q = "startDate=2026-11-01&endDate=2026-11-30";
  const ledgerTotal = async () => (await sql`select coalesce(sum(debit_cents-credit_cents),0)::int as c from ledger_entries where property_id=${B}::uuid and business_date between '2026-11-01' and '2026-11-30' and (account like 'Expense:%' or account in ('Payroll Expense','Paid Outs','OTA Commission Expense','Bad Debt Expense','Card Processing Fees','Bank Fees & Adjustments','Cash Over/Short'))`)[0].c;
  const before = await report(revenue, q);
  await post("2026-11-10", "Paid Outs", "Cash", 5000, "paid-out", R1, `${marker} · Paid out to Plumber · Other`);
  await post("2026-11-12", "OTA Commission Expense", "Commission Payable", 1200, "ota-commission", R2, `${marker} Booking commission · Commission payable to OTA · Booking.com`);
  // Booked and reversed the same day: nets to nothing, so no row.
  await post("2026-11-13", "OTA Commission Expense", "Commission Payable", 900, "ota-commission", R3, `${marker} Booking commission · Booking.com`);
  await post("2026-11-13", "Commission Payable", "OTA Commission Expense", 900, "ota-commission", R3, `${marker} No-show commission reversal · Booking.com`);
  const after = await report(revenue, q);
  expect(Number(metric(after, "Expenses")) - Number(metric(before, "Expenses"))).toBe(6200);
  expect(metric(after, "Expenses")).toBe(await ledgerTotal());
  expect(metric(after, "Net Income")).toBe(Number(metric(after, "Gross Revenue")) - Number(metric(after, "Expenses")));
  const listed = await report(expenses, q);
  expect(metric(listed, "Total Expenses")).toBe(await ledgerTotal());
  const paidOut = listed.rows.find((row) => String(row.id).includes(R1))!;
  expect([paidOut.category, paidOut.vendor, paidOut.amount, paidOut.date]).toEqual(["Paid Out", "Plumber", 5000, "2026-11-10"]);
  expect(listed.rows.find((row) => String(row.id).includes(R2))?.category).toBe("OTA Commission");
  expect(listed.rows.some((row) => String(row.id).includes(R3))).toBe(false);
});

test("folios count charges and payments only up to the last date; later nights are booked ahead", async () => {
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${B}::uuid,'Fran',${marker}) returning id`;
  const [reservation] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${B}::uuid,${guest.id}::uuid,'TEST-FOLIO-1','checked_in','2026-12-10','2026-12-13',0,'USD') returning id`;
  const [folio] = await sql`insert into folios(property_id,reservation_id,number,name) values(${B}::uuid,${reservation.id}::uuid,'TEST-FOL-1','Guest') returning id`;
  for (const day of ["2026-12-10", "2026-12-11", "2026-12-12"]) await sql`insert into charges(property_id,folio_id,type,description,service_date,amount_cents,status) values(${B}::uuid,${folio.id}::uuid,'room',${marker},${day}::date,10000,'posted')`;
  const [paidEarly] = await sql`insert into payments(property_id,method,amount_cents,currency_code,effective_date,note) values(${B}::uuid,'Cash',10000,'USD','2026-12-10',${marker}) returning id`;
  const [paidLater] = await sql`insert into payments(property_id,method,amount_cents,currency_code,effective_date,note) values(${B}::uuid,'Cash',5000,'USD','2026-12-12',${marker}) returning id`;
  await sql`insert into payment_allocations(property_id,payment_id,folio_id,amount_cents) values(${B}::uuid,${paidEarly.id}::uuid,${folio.id}::uuid,10000),(${B}::uuid,${paidLater.id}::uuid,${folio.id}::uuid,5000)`;
  const created = (await sql`select (created_at at time zone coalesce((select timezone from properties where id=${B}::uuid),'UTC'))::date::text as d from folios where id=${folio.id}::uuid`)[0].d;
  // As of Dec 11: two nights charged, one payment received, one night ahead.
  const row = async (end: string) => (await report(detail, `view=folios&startDate=${created}&endDate=${end > created ? end : created}`)).rows.find((item) => item.id === folio.id)!;
  await sql`update folios set created_at='2026-12-09 20:00:00+00' where id=${folio.id}::uuid`;
  const mid = (await report(detail, "view=folios&startDate=2026-12-01&endDate=2026-12-11")).rows.find((item) => item.id === folio.id)!;
  expect([mid.total, mid.balance, mid.ahead]).toEqual([20000, 10000, 10000]);
  const end = (await report(detail, "view=folios&startDate=2026-12-01&endDate=2026-12-31")).rows.find((item) => item.id === folio.id)!;
  expect([end.total, end.balance, end.ahead]).toEqual([30000, 15000, 0]);
  void row;
});

test("migration 0045 moves drawer money to Cash, once", async () => {
  const resource = "33333333-0000-4000-8000-0000000000a5";
  await sql`insert into ledger_entries(property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values
    (${B}::uuid,'2026-12-04','Employee Advances',10500,0,'payroll-advance',${resource}::uuid,${marker + " overpayment"}),
    (${B}::uuid,'2026-12-04','Cash on Hand - Drawer',0,10500,'payroll-advance',${resource}::uuid,${marker + " overpayment"})`;
  const migration = readFileSync(`${SRC}/../drizzle-production/0045_drawer_account_fix.sql`, "utf8");
  await sql.unsafe(migration);
  await sql.unsafe(migration);
  const lines = await sql`select account,debit_cents::int as dr,credit_cents::int as cr,business_date::text as d from ledger_entries where resource_id=${resource}::uuid and description='Correction: front desk drawer money belongs in Cash' order by account`;
  expect(lines.map((line) => [line.account, line.dr, line.cr])).toEqual([["Cash", 0, 10500], ["Cash on Hand - Drawer", 10500, 0]]);
  expect(lines[0].d).toBe((await sql`select business_date::text as d from business_days where property_id=${B}::uuid and status='open' order by business_date limit 1`)[0].d);
  const [left] = await sql`select coalesce(sum(credit_cents-debit_cents),0)::int as c from ledger_entries where property_id=${B}::uuid and account='Cash on Hand - Drawer'`;
  expect(left.c).toBe(0);
  await sql`delete from ledger_entries where resource_id=${resource}::uuid`;
});

test("payroll reports count manual-schedule hours not paid yet, like Payroll", async () => {
  await sql`update property_settings set value=${sql.json({ property: { name: "Test Inn", state: "CA" }, employees: [{ name: "Tess", payFrequency: "Manual" }] })} where property_id=${B}::uuid and key='application_settings'`;
  const [day] = await sql`select id,business_date::text as date from business_days where property_id=${B}::uuid and status='open' order by business_date limit 1`;
  await sql`update business_days set business_date='2026-12-28' where id=${day.id}::uuid`;
  const [shift] = await sql`insert into time_entries (property_id,employee_id,work_date,clock_in_at,clock_out_at,break_minutes) values (${B}::uuid,'22222222-0000-4000-8000-000000000001'::uuid,'2026-12-27','2026-12-27T08:00:00-08:00','2026-12-27T12:00:00-08:00',0) returning id`;
  try {
    const outstanding = await report(payroll, "view=outstanding-payroll&startDate=2026-01-01&endDate=2026-12-28");
    const tess = outstanding.rows.find((row) => row.employee === "Tess" && String(row.period).includes("no pay schedule"));
    expect(tess).toBeTruthy();
    expect(Number(tess!.earned)).toBeGreaterThan(0);
    const summary = await report(payroll, "view=payroll&startDate=2026-01-01&endDate=2026-12-28");
    expect(Number(metric(summary, "Not Yet Paid"))).toBeGreaterThanOrEqual(Number(tess!.earned));
    const reconciliation = await report(payroll, "view=employee-payroll-reconciliation&startDate=2026-01-01&endDate=2026-12-28");
    const row = reconciliation.rows.find((item) => item.employee === "Tess")!;
    expect(row.netCashDue).toBe(Math.max(0, Number(row.wagesOutstanding) - Number(row.advanceBalance)));
    expect(Number(row.wagesOutstanding)).toBeGreaterThanOrEqual(Number(tess!.earned));
    // Wages-paid views never show unpaid hours.
    const yearEnd = await report(payroll, "view=payroll-accountant-export&startDate=2026-01-01&endDate=2026-12-28");
    expect(yearEnd.rows.some((item) => String(item.period ?? "").includes("no pay schedule"))).toBe(false);
  } finally {
    await sql`delete from time_entries where id=${shift.id}::uuid`;
    await sql`update business_days set business_date=${day.date}::date where id=${day.id}::uuid`;
  }
});
