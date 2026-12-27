// 1.3: once room rent is moved to another folio, later room rent for that
// room follows it; moving it back to the room folio clears the route.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const P = "aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: P, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
mock.module(`${SRC}/server/db/client.ts`, () => ({ getDb: () => ({ db: {} }) }));
const folios = await import(`${SRC}/app/api/reservations/[reservationId]/folios/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });
let reservationId = "", roomId = "", roomFolio = "", companyFolio = "";

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${P}::text,'name','Routing Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  const [guest] = await sql`insert into guests (property_id,first_name,last_name) values (${P}::uuid,'Route','Guest') returning id`;
  const [type] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${P}::uuid,'King','K',2,9000) returning id`;
  [{ id: reservationId }] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${P}::uuid,${guest.id}::uuid,'RT1','checked_in','2026-12-20','2026-12-22',0,'USD') returning id`;
  [{ id: roomId }] = await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,status) values (${P}::uuid,${reservationId}::uuid,${type.id}::uuid,'checked_in') returning id`;
  [{ id: roomFolio }] = await sql`insert into folios (property_id,reservation_id,reservation_room_id,number,name,status) values (${P}::uuid,${reservationId}::uuid,${roomId}::uuid,'F-RT1','Room','open') returning id`;
  [{ id: companyFolio }] = await sql`insert into folios (property_id,reservation_id,number,name,status) values (${P}::uuid,${reservationId}::uuid,'F-RT2','Company','open') returning id`;
  await sql`insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status) values (${P}::uuid,${roomFolio}::uuid,${roomId}::uuid,'Room Rent','n1','2026-12-20',9000,true,'posted')`;
});

const move = (folioId: string) => folios.PATCH(new Request("http://x", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folioId, reservationRoomId: roomId }) }), { params: Promise.resolve({ reservationId }) });
const post = (description: string, type = "Room Rent") => sql`insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status) values (${P}::uuid,${roomFolio}::uuid,${roomId}::uuid,${type},${description},'2026-12-21',9000,true,'posted') returning folio_id`;

test("later room rent follows the route; incidentals do not", async () => {
  const result = await (await move(companyFolio)).json();
  expect(result.routed).toBe(true);
  expect((await post("extended"))[0].folio_id).toBe(companyFolio);
  expect((await post("snacks", "Miscellaneous"))[0].folio_id).toBe(roomFolio);
  const listed = await (await folios.GET(new Request("http://x"), { params: Promise.resolve({ reservationId }) })).json();
  expect(listed.folios.find((folio: { id: string }) => folio.id === companyFolio).routedRoomIds).toEqual([roomId]);
});

test("moving back to the room folio clears the route", async () => {
  const result = await (await move(roomFolio)).json();
  expect(result.routed).toBe(false);
  expect((await post("rate edit"))[0].folio_id).toBe(roomFolio);
});
