// Runs the real /api/payroll GET and PATCH against the throwaway database.
// Only the sign-in check is stubbed. Uses its own property; nothing live.
import "./guard";
import { expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const B = "22222222-2222-4222-8222-222222222222";
const EMP = "22222222-0000-4000-8000-000000000001";
const SESSION = `${SRC}/server/auth/property-session.ts`;
mock.module(SESSION, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: B, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const { GET, PATCH } = await import(`${SRC}/app/api/payroll/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });

const get = async (query = "") => (await GET(new Request(`http://x/api/payroll${query}`))).json();
const patch = async (body: object) => {
  const response = await PATCH(new Request("http://x/api/payroll", { method: "PATCH", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
const at = (date: string, hour: number) => `${date}T${String(hour).padStart(2, "0")}:00:00-08:00`;

test("setup", async () => {
  for (const table of ["housekeeping_records", "rooms", "room_types", "payroll_advance_allocations", "employee_advances", "payroll_payments", "cash_movements", "ledger_entries", "payroll_entries", "pay_periods", "time_entries", "employees", "business_days", "property_settings"]) await sql.unsafe(`delete from ${table} where property_id=$1`, [B]);
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${B}::text,'name','Payroll Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${B}::uuid,'2026-12-12','open',now())`;
  await sql`insert into property_settings (property_id,key,value) values (${B}::uuid,'application_settings',${sql.json({ property: { state: "CA" }, payroll: { frequency: "Weekly" }, employees: [{ name: "Tess", payFrequency: "Manual" }] })})`;
  await sql`insert into employees (id,property_id,name,job_role,pay_method,hourly_rate_cents,active) values (${EMP}::uuid,${B}::uuid,'Tess','Housekeeper','hourly',1500,true)`;
  const [period] = await sql`insert into pay_periods (property_id,starts_on,ends_on,scheduled_pay_date,status) values (${B}::uuid,'2026-12-01','2026-12-04','2026-12-04','open') returning id`;
  // Paid in cash before the drawer was tracked: no cash source, no movement.
  await sql`insert into payroll_entries (property_id,pay_period_id,employee_id,calculation_type,regular_minutes,overtime_minutes,rate_cents,description,gross_pay_cents,paid,paid_on,payment_method)
    values (${B}::uuid,${period.id}::uuid,${EMP}::uuid,'hourly',120,0,1500,'{"adjustmentCents":0,"status":"Paid"}',3000,true,'2026-12-04','Cash')`;
  for (const [date, from, to] of [["2026-12-02", 9, 11], ["2026-12-06", 9, 11], ["2026-12-09", 9, 12]] as const)
    await sql`insert into time_entries (property_id,employee_id,work_date,clock_in_at,clock_out_at,break_minutes) values (${B}::uuid,${EMP}::uuid,${date}::date,${at(date, from)},${at(date, to)},0)`;
  await sql`insert into time_entries (property_id,employee_id,work_date,clock_in_at,break_minutes) values (${B}::uuid,${EMP}::uuid,'2026-12-10'::date,${at("2026-12-10", 9)},0)`;
});

test("hours owed and the pre-tracking cash payment", async () => {
  const data = await get();
  expect(data.owed).toEqual([{ employeeId: EMP, start: "2026-12-06", end: "2026-12-10", minutes: 300, grossCents: 7500, openShifts: 1 }]);
  const old = data.history.find((entry: { paidOn: string }) => entry.paidOn === "2026-12-04");
  expect(old.paidAmountCents).toBe(3000);
  expect(old.untrackedCash).toBe(true);
});

let entryId = "";
test("paying chosen dates: open shift blocks, then minimum wage needs confirming", async () => {
  const data = await get("?startDate=2026-12-06&endDate=2026-12-10");
  const entry = data.entries.find((item: { employeeId: string }) => item.employeeId === EMP);
  expect(entry.regularMinutes).toBe(300);
  entryId = entry.id;
  const pay = { id: entryId, status: "Paid", paymentMethod: "Other", paidOn: "2026-12-12", paidAmountCents: 7500, withholdingCents: 0, deductionCents: 0, advanceAppliedCents: 0 };
  const blocked = await patch(pay);
  expect(blocked.status).toBe(409);
  expect(blocked.body.error).toContain("no clock-out on 2026-12-10");
  await sql`update time_entries set clock_out_at=${at("2026-12-10", 10)} where property_id=${B}::uuid and work_date='2026-12-10'`;
  const recounted = (await get("?startDate=2026-12-06&endDate=2026-12-10")).entries.find((item: { id: string }) => item.id === entryId);
  expect(recounted.regularMinutes).toBe(360);
  const minimum = await patch({ ...pay, paidAmountCents: 9000 });
  expect(minimum.status).toBe(409);
  expect(minimum.body.code).toBe("below_minimum");
  expect(minimum.body.error).toContain("$15.00/hr is below the $16.90/hr minimum wage");
  const paid = await patch({ ...pay, paidAmountCents: 9000, confirmBelowMinimum: true });
  expect(paid.status).toBe(200);
  expect((await get()).owed).toEqual([]);
});

test("a stale pay for days already paid is refused", async () => {
  // A second range was worked out before the first was paid, so it still counts Dec 9.
  const data = await get("?startDate=2026-12-09&endDate=2026-12-11");
  const second = data.entries.find((item: { employeeId: string }) => item.employeeId === EMP);
  expect(second.regularMinutes).toBe(0); // recount already leaves out the paid days
  await sql`update payroll_entries set regular_minutes=180,gross_pay_cents=4500 where id=${second.id}::uuid`;
  const result = await patch({ id: second.id, status: "Paid", paymentMethod: "Other", paidOn: "2026-12-12", paidAmountCents: 4500, withholdingCents: 0, deductionCents: 0, advanceAppliedCents: 0, confirmBelowMinimum: true });
  expect(result.status).toBe(409);
  expect(result.body.error).toContain("2026-12-09, 2026-12-10 is already paid");
});

test("advance ledger migration moves the amount once", async () => {
  const resource = crypto.randomUUID();
  await sql`insert into ledger_entries (property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values
    (${B}::uuid,'2026-12-04','Payroll Expense',3775,0,'payroll',${resource}::uuid,'Wages settled from employee advance'),
    (${B}::uuid,'2026-12-04','Payroll Withholding & Advances',0,3775,'payroll',${resource}::uuid,'Wages settled from employee advance')`;
  const migration = await Bun.file(`${SRC}/../drizzle-production/0042_payroll_advance_ledger_fix.sql`).text();
  await sql.unsafe(migration);
  await sql.unsafe(migration);
  const balances = await sql`select account, sum(debit_cents-credit_cents)::int as net, count(*)::int as lines, max(business_date)::text as last from ledger_entries where property_id=${B}::uuid and resource_id=${resource}::uuid group by account order by account`;
  expect(balances.map((row) => ({ ...row }))).toEqual([
    { account: "Employee Advances", net: -3775, lines: 1, last: "2026-12-12" },
    { account: "Payroll Expense", net: 3775, lines: 1, last: "2026-12-04" },
    { account: "Payroll Withholding & Advances", net: 0, lines: 2, last: "2026-12-12" },
  ]);
  await sql.end();
});
