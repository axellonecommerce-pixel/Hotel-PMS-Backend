// Tips & bonus and the weekly manual-schedule pay reminder, on the throwaway database (after payroll-route.test.ts).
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
const { GET, PATCH } = await import(`${SRC}/app/api/payroll/route.ts`);
const reports = await import(`${SRC}/app/api/reports/payroll/route.ts`);
const { addManualPayReminders } = await import(`${SRC}/server/payroll/pay-reminders.ts`);
const { productionSql } = await import(`${SRC}/server/db/production.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
const patch = (body: unknown) => PATCH(new Request("http://x/api/payroll", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
const load = async () => (await (await GET(new Request("http://x/api/payroll?startDate=2026-12-20&endDate=2026-12-20"))).json()).entries.find((item: { employeeId: string }) => item.employeeId === EMP);

test("manual staff get one pay reminder a week while hours wait", async () => {
  await sql`update property_settings set value=${sql.json({ property: { name: "Test Inn", state: "CA" }, employees: [{ name: "Tess", payFrequency: "Manual" }] })} where property_id=${B}::uuid and key='application_settings'`;
  const [day] = await sql`select id,business_date::text as date from business_days where property_id=${B}::uuid and status='open' order by business_date limit 1`;
  await sql`update business_days set business_date='2026-12-28' where id=${day.id}::uuid`;
  try {
    await sql`delete from notifications where property_id=${B}::uuid and type='PAYROLL_REMINDER'`;
    expect(await addManualPayReminders(productionSql())).toBe(1);
    // Not again the same week.
    expect(await addManualPayReminders(productionSql())).toBe(0);
    const sent = await sql`select recipient_role,title,message,resource_type from notifications where property_id=${B}::uuid and type='PAYROLL_REMINDER' order by recipient_role`;
    expect(sent.map((row) => row.recipient_role)).toEqual(["manager", "owner"]);
    expect(sent[0].title).toMatch(/^Pay Tess: \d+h \d{2}m not paid yet$/);
    expect(sent[0].message).toContain("Worked since 2026-12-20");
    expect(sent[0].resource_type).toBe("employee");
  } finally {
    await sql`update business_days set business_date=${day.date}::date where id=${day.id}::uuid`;
  }
});

test("tips and bonus ride inside the adjustment, lock when paid, and show in the year-end summary", async () => {
  const entry = await load();
  const gross = entry.grossPayCents;
  expect((await patch({ id: entry.id, adjustmentCents: 3575, tipsCents: 2000, bonusCents: 1500 })).status).toBe(200);
  const saved = await load();
  expect([saved.adjustmentCents, saved.tipsCents, saved.bonusCents]).toEqual([3575, 2000, 1500]);
  // The adjustment must hold them.
  expect((await patch({ id: entry.id, adjustmentCents: 1000, tipsCents: 2000, bonusCents: 1500 })).status).toBe(400);
  const paid = await patch({ id: entry.id, status: "Paid", paymentMethod: "Cash", cashSource: "safe", paidOn: "2026-12-20", confirmBelowMinimum: true });
  if (paid.status !== 200) console.log("PAY", await paid.clone().text());
  expect(paid.status).toBe(200);
  const [row] = await sql`select paid,net_pay_cents from payroll_entries where id=${entry.id}::uuid`;
  expect(row.paid).toBe(true);
  // Paid: tips are locked.
  expect((await patch({ id: entry.id, adjustmentCents: 3575, tipsCents: 2500, bonusCents: 1500 })).status).toBe(409);
  const report = await (await reports.GET(new Request("http://x/api/reports/payroll?view=payroll-year-end&startDate=2026-01-01&endDate=2026-12-31"))).json();
  const tess = report.report.rows.find((item: { employee: string }) => item.employee === "Tess");
  expect([tess.tips, tess.bonuses]).toEqual([2000, 1500]);
  expect(report.report.columns.map((column: { key: string }) => column.key)).toContain("tips");
  expect(gross + 3575).toBeGreaterThan(gross);
  await sql.end();
});
