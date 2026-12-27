// 1.2: an overdue arrival (still Reserved after its day) can be marked No Show;
// a future booking cannot.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const H = "99999999-9999-4999-8999-999999999999";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: H, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
mock.module(`${SRC}/server/db/client.ts`, () => ({ db: {} }));
const release = await import(`${SRC}/app/api/reservations/[reservationId]/release/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

async function booking(number: string, arrival: string, departure: string) {
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${H}::uuid,'Ola','Late') returning id`;
  const [r] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${H}::uuid,${guest.id}::uuid,${number},'reserved',${arrival}::date,${departure}::date,0,'USD') returning id, version`;
  const [type] = await sql`select id from room_types where property_id=${H}::uuid limit 1`;
  await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,status) values (${H}::uuid,${r.id}::uuid,${type.id}::uuid,'reserved')`;
  await sql`insert into folios (property_id,reservation_id,number,name,status) values (${H}::uuid,${r.id}::uuid,${"F-" + number},'Guest','open')`;
  return r as { id: string; version: number };
}
const noShow = async (r: { id: string; version: number }) => {
  const response = await release.POST(new Request("http://x", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ expectedVersion: r.version, action: "no-show" }) }), { params: Promise.resolve({ reservationId: r.id }) });
  return { status: response.status, body: await response.json() as { error?: string; status?: string } };
};

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${H}::text,'name','Overdue Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${H}::uuid,'2026-12-18','open',now())`;
  await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${H}::uuid,'King','K',2,9000)`;
});

test("an overdue arrival can be marked No Show", async () => {
  const result = await noShow(await booking("PMS-LATE-1", "2026-12-14", "2026-12-16"));
  expect(result.status).toBe(200);
  expect(result.body.status).toBe("No Show");
});

test("today's arrival can still be marked No Show", async () => {
  expect((await noShow(await booking("PMS-TODAY-1", "2026-12-18", "2026-12-19"))).status).toBe(200);
});

test("a future booking cannot be marked No Show", async () => {
  const result = await noShow(await booking("PMS-FUTURE-1", "2026-12-20", "2026-12-21"));
  expect(result.status).toBe(409);
  expect(result.body.error).toContain("Cancel it instead");
});
