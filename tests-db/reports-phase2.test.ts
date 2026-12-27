// Phase 2 report fixes, on the throwaway database (after the payroll tests).
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const B = "22222222-2222-4222-8222-222222222222";
const EMP = "22222222-0000-4000-8000-000000000001";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: B, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const occupancy = await import(`${SRC}/app/api/reports/occupancy/route.ts`);
const revenue = await import(`${SRC}/app/api/reports/revenue-performance/route.ts`);
const frontOffice = await import(`${SRC}/app/api/reports/front-office/route.ts`);
const cashDrops = await import(`${SRC}/app/api/reports/cash-drops/route.ts`);
const ota = await import(`${SRC}/app/api/reports/ota-commission/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
type Report = { metrics: Array<{ label: string; value: number }>; rows: Array<Record<string, unknown>>; note: string };
const report = async (handler: { GET: (request: Request) => Promise<Response> }, query: string) => {
  const body = await (await handler.GET(new Request(`http://x/r?${query}`))).json();
  if (!body.report) throw new Error(JSON.stringify(body));
  return body.report as Report;
};
const metric = (rep: Report, label: string) => rep.metrics.find((item) => item.label === label)?.value;
const marker = "phase2-test";
let openDay: { id: string; date: string };
let closedDayId: string;
let roomId: string;

beforeAll(async () => {
  [openDay] = await sql<Array<{ id: string; date: string }>>`select id,business_date::text as date from business_days where property_id=${B}::uuid and status='open' order by business_date limit 1`;
  await sql`update business_days set business_date='2026-12-14' where id=${openDay.id}::uuid`;
  const [closed] = await sql`insert into business_days(property_id,business_date,status,opened_at) values(${B}::uuid,'2026-12-10','closed',now()) returning id`;
  closedDayId = closed.id;
  await sql`update rooms set active=true, service_status='rentable' where property_id=${B}::uuid`;
  [{ id: roomId }] = await sql<Array<{ id: string }>>`select id from rooms where property_id=${B}::uuid order by number limit 1`;
  // Out of order from Dec 11 (Pacific) until it came back on Dec 12.
  await sql`insert into maintenance_orders(property_id,room_id,priority,problem,status,rentable,created_at,returned_to_service_at) values(${B}::uuid,${roomId}::uuid,'High',${marker},'resolved',false,'2026-12-11 18:00:00+00','2026-12-12 18:00:00+00')`;
});

afterAll(async () => {
  await sql`delete from maintenance_orders where property_id=${B}::uuid and problem=${marker}`;
  await sql`delete from cash_shifts where property_id=${B}::uuid and status='open:${sql.unsafe(marker)}'`.catch(() => {});
  await sql`delete from cash_shifts where property_id=${B}::uuid and opening_cents=4242`;
  await sql`delete from ledger_entries where property_id=${B}::uuid and description like ${marker + "%"}`;
  await sql`delete from reservations where property_id=${B}::uuid and confirmation_number like 'P2-%'`;
  await sql`delete from booking_sources where property_id=${B}::uuid and name=${marker}`;
  await sql`delete from guests where property_id=${B}::uuid and last_name=${marker}`;
  await sql`delete from business_days where id=${closedDayId}::uuid`;
  await sql`update business_days set business_date=${openDay.date}::date where id=${openDay.id}::uuid`;
  await sql.end();
});

test("occupancy leaves out nights before go-live and uses each night's rentable rooms", async () => {
  const [{ rooms }] = await sql`select count(*)::int as rooms from rooms where property_id=${B}::uuid and active`;
  const occ = await report(occupancy, "startDate=2026-12-01&endDate=2026-12-14");
  const byDate = Object.fromEntries(occ.rows.map((row) => [row.date, row.rentable]));
  // Go-live is Dec 10 (first business day): nothing before it.
  expect(Object.keys(byDate).sort()[0]).toBe("2026-12-10");
  expect(byDate["2026-12-10"]).toBe(rooms);
  expect(byDate["2026-12-11"]).toBe(rooms - 1);
  expect(byDate["2026-12-12"]).toBe(rooms);
  expect(byDate["2026-12-14"]).toBe(rooms);
  const rp = await report(revenue, "startDate=2026-12-01&endDate=2026-12-14");
  const days = rp.rows.filter((row) => String(row.date) < "2026-12-10");
  expect(days.every((row) => row.occupancy === 0 && row.revpar === 0)).toBe(true);
});

test("arrivals and departures mark a booking still Reserved after its day as overdue", async () => {
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${B}::uuid,'Owen',${marker}) returning id`;
  await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values
    (${B}::uuid,${guest.id}::uuid,'P2-OLD','reserved','2026-12-11','2026-12-12',0,'USD'),
    (${B}::uuid,${guest.id}::uuid,'P2-TODAY','reserved','2026-12-14','2026-12-15',0,'USD')`;
  const arrivals = await report(frontOffice, "view=arrivals&startDate=2026-12-01&endDate=2026-12-14");
  const status = (conf: string) => arrivals.rows.find((row) => row.confirmation === conf)?.status;
  expect(status("P2-OLD")).toBe("Overdue (never checked in)");
  expect(status("P2-TODAY")).not.toBe("Overdue (never checked in)");
  expect(metric(arrivals, "Overdue")).toBe(1);
  expect(arrivals.rows.filter((row) => String(row.confirmation).startsWith("P2-")).length).toBe(2);
  const departures = await report(frontOffice, "view=departures&startDate=2026-12-01&endDate=2026-12-14");
  expect(departures.rows.find((row) => row.confirmation === "P2-OLD")?.status).toBe("Overdue (never checked in)");
});

test("cash drop warns about a drawer shift left open more than a day", async () => {
  const quiet = await report(cashDrops, "startDate=2026-12-01&endDate=2026-12-14");
  expect(quiet.note.startsWith("Warning")).toBe(false);
  await sql`insert into cash_shifts(property_id,business_day_id,employee_id,opened_at,opening_cents,drawer_float_cents,status) values(${B}::uuid,${openDay.id}::uuid,${EMP}::uuid,now()-interval '3 days 2 hours',4242,0,'open:Shift')`;
  const loud = await report(cashDrops, "startDate=2026-12-01&endDate=2026-12-14");
  expect(loud.note).toMatch(/^Warning: a drawer shift \(Tess\) has been open since .+, 3 days/);
  expect(metric(loud, "Open Shift Cash In (not counted)")).toBe(0);
});

test("OTA commission counts only up to the last date and shows net rates", async () => {
  const [source] = await sql`insert into booking_sources(property_id,name,type,commission_basis_points) values(${B}::uuid,${marker},'ota',1500) returning id`;
  const [guest] = await sql`select id from guests where property_id=${B}::uuid and last_name=${marker} limit 1`;
  const [booked] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code,booking_source_id,ota_payment_status) values
    (${B}::uuid,${guest.id}::uuid,'P2-OTA','checked_out','2026-12-11','2026-12-12',0,'USD',${source.id}::uuid,'Guest Pays Hotel') returning id`;
  await sql`insert into ledger_entries(property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values
    (${B}::uuid,'2026-12-11','OTA Commission Expense',1200,0,'ota-commission',${booked.id}::uuid,${marker + " booked"}),
    (${B}::uuid,'2026-12-11','Commission Payable',0,1200,'ota-commission',${booked.id}::uuid,${marker + " booked"}),
    (${B}::uuid,'2026-12-20','OTA Commission Expense',300,0,'ota-commission',${booked.id}::uuid,${marker + " changed"}),
    (${B}::uuid,'2026-12-20','Commission Payable',0,300,'ota-commission',${booked.id}::uuid,${marker + " changed"})`;
  const row = async (end: string) => (await report(ota, `startDate=2026-12-01&endDate=${end}`)).rows.find((item) => item.confirmation === "P2-OTA")!;
  expect((await row("2026-12-14")).commission).toBe(1200);
  expect((await row("2026-12-31")).commission).toBe(1500);
});
