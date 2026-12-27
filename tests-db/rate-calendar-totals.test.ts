// 2.2: the Rate Calendar returns each night's room rent and paid rooms (ADR)
// next to the inventory (rooms sold and rentable).
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: C, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const calendar = await import(`${SRC}/app/api/rate-calendar/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${C}::text,'name','Calendar Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into property_settings (property_id,key,value) values (${C}::uuid,'application_settings',${sql.json({ roomTypes: [{ id: "room-type-q", name: "Queen", shortLabel: "Q", maxOccupancy: 2, baseRate: 80, active: true }], rooms: ["1", "2", "3", "4"].map((number) => ({ number, roomTypeId: "room-type-q" })) })})`;
  const [type] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents,settings_id) values (${C}::uuid,'Queen','Q',2,8000,'room-type-q') returning id`;
  const rooms = [];
  for (const number of ["1", "2", "3", "4"]) rooms.push((await sql`insert into rooms (property_id,room_type_id,number,floor,service_status) values (${C}::uuid,${type.id}::uuid,${number},'1',${number === "4" ? "non-rentable" : "rentable"}) returning id`)[0].id);
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${C}::uuid,'Cal','Endar') returning id`;
  // Two paid rooms ($90 and $70) and one comp ($0) on Dec 20.
  for (const [index, rate] of [9000, 7000, 0].entries()) {
    const [r] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${C}::uuid,${guest.id}::uuid,${"PMS-CAL-" + index},'reserved','2026-12-20','2026-12-21',0,'USD') returning id`;
    const [rr] = await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,room_id,status) values (${C}::uuid,${r.id}::uuid,${type.id}::uuid,${rooms[index]}::uuid,'reserved') returning id`;
    await sql`insert into nightly_rates (property_id,reservation_room_id,stay_date,base_rate_cents,final_rate_cents) values (${C}::uuid,${rr.id}::uuid,'2026-12-20',${rate},${rate})`;
  }
});

test("room rent and paid rooms per night, beside rooms sold and rentable", async () => {
  const body = await (await calendar.GET(new Request("http://x/r?startDate=2026-12-20&endDate=2026-12-21"))).json();
  const night = body.nights.find((item: { stayDate: string }) => item.stayDate === "2026-12-20");
  expect(night).toEqual({ stayDate: "2026-12-20", roomRentCents: 16000, paidRooms: 2 });
  const stock = body.inventory.find((item: { stayDate: string }) => item.stayDate === "2026-12-20");
  expect([stock.rooms, stock.outOfOrder, stock.sold]).toEqual([4, 1, 3]);
  expect(body.nights.some((item: { stayDate: string }) => item.stayDate === "2026-12-21")).toBe(false);
});
