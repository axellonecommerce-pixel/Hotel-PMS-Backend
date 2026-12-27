// Stale pay rows: the on-load cleanup and migration 0043, on the throwaway database.
import "./guard";
import { expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const C = "33333333-3333-4333-8333-333333333333";
const EMP = "33333333-0000-4000-8000-000000000001";
const OLD = "33333333-0000-4000-8000-000000000002";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: C, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const { GET } = await import(`${SRC}/app/api/payroll/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
const get = async (query = "") => (await GET(new Request(`http://x/api/payroll${query}`))).json();

const ids: Record<string, string> = {};
async function period(name: string, start: string, end: string, status: string) {
  const [row] = await sql`insert into pay_periods (property_id,starts_on,ends_on,scheduled_pay_date,status,created_at) values (${C}::uuid,${start}::date,${end}::date,${end}::date,${status},now() - interval '2 days') returning id`;
  ids[name] = row.id;
  return row.id as string;
}
async function entry(name: string, periodId: string, fields: { employee?: string; gross?: number; minutes?: number; paid?: boolean; description?: object; fresh?: boolean } = {}) {
  const [row] = await sql`insert into payroll_entries (property_id,pay_period_id,employee_id,calculation_type,regular_minutes,overtime_minutes,rate_cents,description,gross_pay_cents,paid,paid_on,payment_method,updated_at)
    values (${C}::uuid,${periodId}::uuid,${fields.employee ?? EMP}::uuid,'hourly',${fields.minutes ?? 0},0,1700,${JSON.stringify(fields.description ?? { status: "Pending", adjustmentCents: 0 })},${fields.gross ?? 0},${fields.paid ?? false},${fields.paid ? "2026-11-07" : null},${fields.paid ? "Cash" : null},${fields.fresh ? sql`now()` : sql`now() - interval '2 hours'`}) returning id`;
  ids[name] = row.id;
}
const remaining = async () => (await sql`select id from payroll_entries where property_id=${C}::uuid`).map((row) => row.id as string);

test("setup", async () => {
  for (const table of ["payroll_advance_allocations", "employee_advances", "payroll_payments", "payroll_entries", "pay_periods", "time_entries", "employees", "business_days", "property_settings"]) await sql.unsafe(`delete from ${table} where property_id=$1`, [C]);
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${C}::text,'name','Stale Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${C}::uuid,'2026-12-12','open',now())`;
  await sql`insert into property_settings (property_id,key,value) values (${C}::uuid,'application_settings',${sql.json({ property: { state: "CA" }, payroll: { frequency: "Weekly" }, employees: [{ name: "Tess" }] })})`;
  await sql`insert into employees (id,property_id,name,job_role,pay_method,hourly_rate_cents,active) values (${EMP}::uuid,${C}::uuid,'Tess','Housekeeper','hourly',1700,true),(${OLD}::uuid,${C}::uuid,'Gone','Manager','salary',null,false)`;
  const looked = await period("looked", "2026-11-25", "2026-11-29", "custom");
  await entry("looked-tess", looked);
  await entry("looked-salary", looked, { employee: OLD, gross: 230000 });
  const approved = await period("approved", "2026-11-01", "2026-11-03", "custom");
  await entry("approved", approved, { gross: 5100, minutes: 180, description: { status: "Approved", adjustmentCents: 0 } });
  const recent = await period("recent", "2026-12-01", "2026-12-02", "custom");
  await entry("recent", recent, { fresh: true });
  const typed = await period("typed", "2026-10-01", "2026-10-02", "custom");
  await entry("typed", typed, { gross: 1700, minutes: 60, description: { status: "Pending", adjustmentCents: 0, manualHours: { regularMinutes: 60, overtimeMinutes: 0, doubleTimeMinutes: 0 } } });
  const oldWeek = await period("oldWeek", "2026-10-05", "2026-10-11", "open");
  await entry("old-zero", oldWeek);
  const markerWeek = await period("markerWeek", "2026-10-12", "2026-10-18", "open");
  await entry("old-marker", markerWeek, { gross: 5100, minutes: 180, description: { status: "Pending", removed: true } });
  await entry("old-paid", oldWeek, { employee: OLD, gross: 230000, paid: true });
  const advanced = await period("advanced", "2026-11-10", "2026-11-12", "custom");
  await entry("advanced", advanced);
  await sql`insert into employee_advances (property_id,employee_id,issued_on,amount_cents,payment_method,allocation_strategy,linked_entry_ids) values (${C}::uuid,${EMP}::uuid,'2026-11-10',1000,'Cash','linked',${[ids.advanced]}::uuid[])`;
  await period("empty", "2026-09-01", "2026-09-07", "open");
});

test("loading Payroll clears date ranges nobody touched, keeps everything else", async () => {
  const data = await get("?startDate=2026-11-25&endDate=2026-11-29");
  expect(data.error).toBeUndefined();
  const left = await remaining();
  // The range being looked at now stays (it is on screen).
  expect(left).toContain(ids["looked-tess"]);
  for (const kept of ["approved", "recent", "typed", "old-zero", "old-marker", "old-paid", "advanced"]) expect(left).toContain(ids[kept]);
  await get("?startDate=2026-12-07&endDate=2026-12-08");
  // Opened an hour ago only in this test's terms: age the rows, then look elsewhere.
  await sql`update payroll_entries set updated_at=now() - interval '2 hours' where id=any(${[ids["looked-tess"], ids["looked-salary"]]}::uuid[])`;
  await get("?startDate=2026-12-07&endDate=2026-12-08");
  const after = await remaining();
  expect(after).not.toContain(ids["looked-tess"]);
  expect(after).not.toContain(ids["looked-salary"]);
  expect((await sql`select count(*)::int as n from pay_periods where id=${ids.looked}::uuid`)[0].n).toBe(0);
  expect(after).toContain(ids.recent);
  expect(after).toContain(ids.typed);
});

test("migration 0043 removes only untouched rows and empty periods, and re-runs safely", async () => {
  await sql`update payroll_entries set updated_at=now() - interval '2 hours' where property_id=${C}::uuid`;
  const migration = await Bun.file(`${SRC}/../drizzle-production/0043_clear_stale_pay_rows.sql`).text();
  const parts = migration.split("--> statement-breakpoint");
  for (let run = 0; run < 2; run += 1) await sql.begin(async (tx) => { for (const part of parts) await tx.unsafe(part); });
  const left = await remaining();
  for (const gone of ["recent", "old-zero"]) expect(left).not.toContain(ids[gone]);
  for (const kept of ["approved", "typed", "old-marker", "old-paid", "advanced"]) expect(left).toContain(ids[kept]);
  const periods = (await sql`select id from pay_periods where property_id=${C}::uuid`).map((row) => row.id);
  expect(periods).not.toContain(ids.empty);
  expect(periods).not.toContain(ids.recent);
  expect(periods).toContain(ids.oldWeek);
  await sql.end();
});
