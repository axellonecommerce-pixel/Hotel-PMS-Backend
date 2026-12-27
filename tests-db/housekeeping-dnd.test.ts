// 3.2: a stayover marked Do Not Disturb is skipped today and keeps its
// cleanliness; any later change (assign, clean) ends it.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: D, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
mock.module(`${SRC}/server/db/client.ts`, () => ({ getDb: () => ({ db: {} }) }));
const route = await import(`${SRC}/app/api/housekeeping/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${D}::text,'name','DND Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  const [type] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${D}::uuid,'Queen','Q',2,8000) returning id`;
  await sql`insert into rooms (property_id,room_type_id,number,floor,cleanliness_status) values (${D}::uuid,${type.id}::uuid,'101','1','dirty')`;
  await sql`insert into employees (property_id,name,job_role) values (${D}::uuid,'Ana','Housekeeper')`;
});

const put = (update: Record<string, unknown>) => route.PUT(new Request("http://x/api/housekeeping", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serviceDate: "2026-12-20", updates: [{ roomNumber: "101", ...update }] }) }));
const record = async () => ((await (await route.GET(new Request("http://x/api/housekeeping?date=2026-12-20"))).json()).records as Array<{ roomNumber: string; status: string; assignedHousekeeper: string | null; service: string | null }>).find((row) => row.roomNumber === "101");

test("Do Not Disturb is saved, unassigned, and keeps the room dirty", async () => {
  await put({ status: "Assigned", assignedHousekeeper: "Ana" });
  expect((await put({ status: "Unassigned", service: "Do Not Disturb" })).status).toBe(200);
  expect(await record()).toMatchObject({ status: "Unassigned", assignedHousekeeper: null, service: "Do Not Disturb" });
  const [room] = await sql`select cleanliness_status from rooms where property_id=${D}::uuid and number='101'`;
  expect(room.cleanliness_status).toBe("dirty");
});

test("assigning the room again ends Do Not Disturb", async () => {
  await put({ status: "Assigned", assignedHousekeeper: "Ana", service: null });
  expect(await record()).toMatchObject({ status: "Assigned", assignedHousekeeper: "Ana", service: null });
});

test("3.1: inspecting needs a clean room; a later change clears the inspection", async () => {
  expect((await put({ status: "Assigned", assignedHousekeeper: "Ana", inspected: true })).status).toBe(409);
  await put({ status: "Clean" });
  expect(await record()).toMatchObject({ status: "Clean", inspected: false });
  await put({ status: "Clean", inspected: true });
  expect(await record()).toMatchObject({ status: "Clean", inspected: true, assignedHousekeeper: "Ana" });
  const [row] = await sql`select inspected_by_auth_user_id::text as who from housekeeping_records h join rooms r on r.id=h.room_id where r.property_id=${D}::uuid and r.number='101'`;
  expect(row.who).toBe("00000000-0000-4000-8000-000000000000");
  await put({ status: "Unassigned" });
  expect(await record()).toMatchObject({ inspected: false });
});
