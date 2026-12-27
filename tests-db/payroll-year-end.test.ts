// Year-end summary on the throwaway database (property set up by payroll-route.test.ts).
import "./guard";
import { expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const B = "22222222-2222-4222-8222-222222222222";
const EMP = "22222222-0000-4000-8000-000000000001";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: B, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const { GET } = await import(`${SRC}/app/api/reports/payroll/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });

test("one row per employee, by pay date, adding up", async () => {
  await sql`delete from payroll_advance_allocations where property_id=${B}::uuid`;
  await sql`delete from employee_advances where property_id=${B}::uuid`;
  // A wage paid in last year's last week must not count in this year.
  const [lastYear] = await sql`insert into pay_periods (property_id,starts_on,ends_on,scheduled_pay_date,status) values (${B}::uuid,'2025-12-22','2025-12-28','2025-12-29','open') on conflict (property_id,starts_on,ends_on) do update set status='open' returning id`;
  await sql`insert into payroll_entries (property_id,pay_period_id,employee_id,calculation_type,regular_minutes,overtime_minutes,rate_cents,description,gross_pay_cents,paid,paid_on,payment_method)
    values (${B}::uuid,${lastYear.id}::uuid,${EMP}::uuid,'hourly',60,0,1500,'{"status":"Paid","adjustmentCents":0}',1500,true,'2025-12-29','Cash') on conflict do nothing`;
  await sql`insert into employee_advances (property_id,employee_id,issued_on,amount_cents,payment_method,allocation_strategy) values (${B}::uuid,${EMP}::uuid,'2026-12-05',2000,'Cash','oldest')`;
  const response = await GET(new Request("http://x/api/reports/payroll?view=payroll-year-end&startDate=2026-01-01&endDate=2026-12-31&basis=work_period"));
  const { report } = await response.json();
  expect(report.rows).toHaveLength(1);
  const row = report.rows[0];
  // Dec 4 cash before drawer tracking ($30) + Dec 12 paid for chosen dates ($90).
  expect(row).toMatchObject({ employee: "Tess", payments: 2, grossWages: 12000, paid: 12000, advanceTakenBack: 0, withholding: 0, advancesGiven: 2000, advanceBalance: 2000, firstPay: "2026-12-04", lastPay: "2026-12-12" });
  expect(row.hours).toBe(8);
  expect(row.grossWages).toBe(row.paid + row.advanceTakenBack + row.withholding + row.deductions);
  expect(report.note).toContain("by the date they were paid");
  const lastYearReport = (await (await GET(new Request("http://x/api/reports/payroll?view=payroll-year-end&startDate=2025-01-01&endDate=2025-12-31"))).json()).report;
  expect(lastYearReport.rows.map((item: { grossWages: number }) => item.grossWages)).toEqual([1500]);
  await sql.end();
});
