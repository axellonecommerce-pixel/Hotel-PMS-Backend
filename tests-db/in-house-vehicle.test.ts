// 5.2: the In-House Balances report shows each guest's vehicle.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const V = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: V, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const frontOffice = await import(`${SRC}/app/api/reports/front-office/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${V}::text,'name','Vehicle Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  for (const [number, plate] of [["PMS-VEH-1", "7ABC123"], ["PMS-VEH-2", null]] as const) {
    const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${V}::uuid,'Val',${number}) returning id`;
    if (plate) await sql`insert into guest_vehicles (property_id,guest_id,plate,make,color) values (${V}::uuid,${guest.id}::uuid,${plate},'Toyota','Silver')`;
    await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${V}::uuid,${guest.id}::uuid,${number},'checked_in','2026-12-19','2026-12-22',0,'USD')`;
  }
});

test("vehicle column: plate · color make, blank without one", async () => {
  const body = await (await frontOffice.GET(new Request("http://x/r?view=in-house-balances&startDate=2026-12-20&endDate=2026-12-20"))).json();
  const rows = body.report.rows as Array<{ guest: string; vehicle: string }>;
  expect(rows.find((row) => row.guest.endsWith("PMS-VEH-1"))?.vehicle).toBe("7ABC123 · Silver Toyota");
  expect(rows.find((row) => row.guest.endsWith("PMS-VEH-2"))?.vehicle).toBe("");
});
