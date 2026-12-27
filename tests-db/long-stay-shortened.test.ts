// 8.3: cutting a 7-night stay to 3 nights removes its "7+ nights" promotion
// and puts the nights back to the full rate (less any other promotion).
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
mock.module(`${SRC}/server/db/client.ts`, () => ({ db: {}, getDb: () => ({ db: {} }) }));
const route = await import(`${SRC}/app/api/reservations/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

let reservationId = "";
beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${P}::text,'name','Long Stay Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${P}::uuid,'2027-01-01','open',now())`;
  const [type] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${P}::uuid,'King','K',2,10000) returning id`;
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${P}::uuid,'Wes','Weekly') returning id`;
  const [r] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${P}::uuid,${guest.id}::uuid,'LS-1','reserved','2027-01-05','2027-01-12',1000,'USD') returning id`;
  reservationId = r.id;
  const [room] = await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,status) values (${P}::uuid,${r.id}::uuid,${type.id}::uuid,'reserved') returning id`;
  const [folio] = await sql`insert into folios (property_id,reservation_id,reservation_room_id,number,name,status) values (${P}::uuid,${r.id}::uuid,${room.id}::uuid,'F-LS-1','Guest','open') returning id`;
  const [aaa] = await sql`insert into promotions (property_id,name,discount_type,discount_value,starts_on,ends_on,active) values (${P}::uuid,'AAA 10%','percentage',1000,'2026-01-01','2027-12-31',true) returning id`;
  const [week] = await sql`insert into promotions (property_id,name,discount_type,discount_value,starts_on,ends_on,active,min_nights) values (${P}::uuid,'Weekly 15%','percentage',1500,'2026-01-01','2027-12-31',true,7) returning id`;
  await sql`insert into reservation_promotions (property_id,reservation_id,promotion_id,applied_order) values (${P}::uuid,${r.id}::uuid,${aaa.id}::uuid,1),(${P}::uuid,${r.id}::uuid,${week.id}::uuid,2)`;
  // 10000 less 10% = 9000, less 15% = 7650 a night.
  for (let day = 5; day < 12; day++) {
    const night = `2027-01-${String(day).padStart(2, "0")}`;
    await sql`insert into nightly_rates (property_id,reservation_room_id,stay_date,base_rate_cents,discount_cents,final_rate_cents) values (${P}::uuid,${room.id}::uuid,${night}::date,10000,2350,7650)`;
    const [charge] = await sql`insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status) values (${P}::uuid,${folio.id}::uuid,${room.id}::uuid,'Room Rent','Room',${night}::date,7650,true,'posted') returning id`;
    await sql`insert into charge_taxes (property_id,charge_id,name,rate_basis_points,amount_cents) values (${P}::uuid,${charge.id}::uuid,'Room Tax',1000,765)`;
  }
});

test("shortening to 3 nights removes the weekly promotion and reprices the nights", async () => {
  const [r] = await sql`select version from reservations where id=${reservationId}::uuid`;
  const response = await route.PATCH(new Request("http://x/api/reservations", { method: "PATCH", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ id: reservationId, expectedVersion: r.version, departureDate: "2027-01-08" }) }));
  if (response.status !== 200) console.log(await response.text());
  expect(response.status).toBe(200);
  const rent = await sql`select c.service_date::text as night,c.amount_cents as cents,c.status from charges c join folios f on f.id=c.folio_id where f.reservation_id=${reservationId}::uuid and c.type='Room Rent' order by 1`;
  expect(rent.filter((row) => row.status === "posted").map((row) => [row.night, row.cents])).toEqual([["2027-01-05", 9000], ["2027-01-06", 9000], ["2027-01-07", 9000]]);
  const rates = await sql`select base_rate_cents as base,discount_cents as off,final_rate_cents as final from nightly_rates nr join reservation_rooms rr on rr.id=nr.reservation_room_id where rr.reservation_id=${reservationId}::uuid order by stay_date`;
  expect(rates.map((row) => [row.base, row.off, row.final])).toEqual([[10000, 1000, 9000], [10000, 1000, 9000], [10000, 1000, 9000]]);
  const promotions = await sql`select p.name from reservation_promotions rp join promotions p on p.id=rp.promotion_id where rp.reservation_id=${reservationId}::uuid`;
  expect(promotions.map((row) => row.name)).toEqual(["AAA 10%"]);
  const [tax] = await sql`select coalesce(sum(ct.amount_cents),0)::int as cents from charge_taxes ct join charges c on c.id=ct.charge_id join folios f on f.id=c.folio_id where f.reservation_id=${reservationId}::uuid and c.status='posted'`;
  expect(tax.cents).toBe(2700);
});
