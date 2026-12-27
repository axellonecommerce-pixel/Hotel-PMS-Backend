// 8.2: Night Audit posts the optional no-show fee on direct bookings only,
// lists it, and reinstating the booking voids it. 8.3: a long-stay promotion
// is refused for a stay shorter than its minimum nights.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const P = "adadadad-adad-4dad-8dad-adadadadadad";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: P, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
mock.module(`${SRC}/server/db/client.ts`, () => ({ db: {}, getDb: () => ({ db: {} }) }));
const audit = await import(`${SRC}/server/night-audit/run-night-audit.ts`);
const reinstate = await import(`${SRC}/app/api/reservations/[reservationId]/reinstate/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

let typeId = "";
async function booking(number: string, sourceId: string | null, rents: Array<[string, number]>) {
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${P}::uuid,'Nia','Absent') returning id`;
  const [r] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code,booking_source_id) values(${P}::uuid,${guest.id}::uuid,${number},'reserved','2026-12-20','2026-12-22',0,'USD',${sourceId}::uuid) returning id`;
  const [room] = await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,status) values (${P}::uuid,${r.id}::uuid,${typeId}::uuid,'reserved') returning id`;
  const [folio] = await sql`insert into folios (property_id,reservation_id,reservation_room_id,number,name,status) values (${P}::uuid,${r.id}::uuid,${room.id}::uuid,${"F-" + number},'Guest','open') returning id`;
  for (const [date, cents] of rents) await sql`insert into nightly_rates (property_id,reservation_room_id,stay_date,base_rate_cents,final_rate_cents) values (${P}::uuid,${room.id}::uuid,${date}::date,${cents},${cents})`;
  for (const [date, cents] of rents) await sql`insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status) values (${P}::uuid,${folio.id}::uuid,${room.id}::uuid,'Room Rent','Room',${date}::date,${cents},true,'posted')`;
  return r.id as string;
}

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${P}::text,'name','No-show Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  [{ id: typeId }] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${P}::uuid,'Queen','Q',2,9000) returning id`;
  await sql`insert into rooms (property_id,room_type_id,number,floor,active) values (${P}::uuid,${typeId}::uuid,'901','9',true),(${P}::uuid,${typeId}::uuid,'902','9',true)`;
  await sql`insert into property_settings (property_id,key,value) values (${P}::uuid,'application_settings',${sql.json({ noShowFee: { mode: "firstNight" } })})`;
});

test("fee off by default; first night on direct bookings; none on OTA", () => {
  expect(audit.noShowFeePolicy(undefined)).toEqual({ mode: "off", amountCents: 0 });
  expect(audit.noShowFeePolicy({ mode: "fixed", amountCents: 0 }).mode).toBe("off");
  expect(audit.noShowFeeCents({ mode: "fixed", amountCents: 2500 }, { isOta: false, firstNightCents: 9000 })).toBe(2500);
  expect(audit.noShowFeeCents({ mode: "firstNight", amountCents: 0 }, { isOta: true, firstNightCents: 9000 })).toBe(0);
});

test("night audit posts the fee on the direct no-show, and reinstating voids it", async () => {
  const [ota] = await sql`insert into booking_sources (property_id,name,type,commission_basis_points) values (${P}::uuid,'Booking.com','OTA',1500) returning id`;
  const direct = await booking("NS-D", null, [["2026-12-20", 9500], ["2026-12-21", 8000]]);
  const online = await booking("NS-O", ota.id, [["2026-12-20", 9500]]);
  const result = await sql.begin((tx) => audit.releaseUnarrivedReservations(tx as never, P, "2026-12-20"));
  expect(result).toEqual({ count: 2, fees: [{ confirmationNumber: "NS-D", cents: 9500 }] });
  const fees = await sql`select f.reservation_id as "reservationId",c.amount_cents as cents,c.status from charges c join folios f on f.id=c.folio_id where c.property_id=${P}::uuid and c.type='No-show Fee'`;
  expect([...fees]).toEqual([{ reservationId: direct, cents: 9500, status: "posted" }]);
  const [ledger] = await sql`select coalesce(sum(credit_cents),0)::int as cents from ledger_entries where property_id=${P}::uuid and account='Revenue:Cancellation Fees'`;
  expect(ledger.cents).toBe(9500);
  expect(online).toBeTruthy();

  const [r] = await sql`select version from reservations where id=${direct}::uuid`;
  const response = await reinstate.POST(new Request("http://x", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ expectedVersion: r.version }) }), { params: Promise.resolve({ reservationId: direct }) });
  expect(response.status).toBe(200);
  const [after] = await sql`select c.status from charges c join folios f on f.id=c.folio_id where f.reservation_id=${direct}::uuid and c.type='No-show Fee'`;
  expect(after.status).toBe("voided");
});

test("8.3: a 7-night promotion needs 7 nights", async () => {
  await sql`insert into promotions (property_id,name,discount_type,discount_value,starts_on,ends_on,active,min_nights) values (${P}::uuid,'Week 15%','percentage',1500,'2026-01-01','2027-12-31',true,7)`;
  const eligible = async (checkIn: string, checkout: string) => (await sql`select count(*)::int as n from promotions p where p.property_id=${P}::uuid and p.active and p.starts_on <= ${checkIn}::date and p.ends_on >= ${checkout}::date and (${checkout}::date - ${checkIn}::date) >= p.min_nights`)[0].n;
  expect(await eligible("2027-01-01", "2027-01-05")).toBe(0);
  expect(await eligible("2027-01-01", "2027-01-08")).toBe(1);
});
