// B1: Settings room types that share a name (smoking variants) each get their
// own database row. The migration splits rows that were merged before.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const D = "44444444-4444-4444-8444-444444444444";
const E = "55555555-5555-4555-8555-555555555555";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: D, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const availability = await import(`${SRC}/app/api/availability/route.ts`);
const frontOffice = await import(`${SRC}/app/api/reports/front-office/route.ts`);
const { saveSettingsRoomType } = await import(`${SRC}/server/rates/settings-room-types.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });

const SMOKING = "room-type-smoking-king";
const KING = "room-type-king";
const DELUXE = "room-type-deluxe";
const settings = {
  roomTypes: [
    // Smoking first, as at Sun Star: it must not take the merged row's history.
    { id: SMOKING, name: "Standard 1 King", shortLabel: "S1KS", maxOccupancy: 2, baseRateCents: 9000, active: true, smokingAllowed: true },
    { id: KING, name: "Standard 1 King", shortLabel: "S1K", maxOccupancy: 2, baseRateCents: 9000, active: true },
    { id: DELUXE, name: "Deluxe 1 King", shortLabel: "D1K", maxOccupancy: 2, baseRateCents: 10000, active: true },
  ],
  rooms: [
    ...["101", "102"].map((number) => ({ number, roomTypeId: SMOKING })),
    ...["103", "104", "105"].map((number) => ({ number, roomTypeId: KING })),
    { number: "201", roomTypeId: DELUXE },
  ],
};
let mergedId: string;
let deluxeId: string;
let assignedRoomLine: string;
let unassignedRoomLine: string;

const migrationStatements = async () =>
  (await Bun.file(`${SRC}/../drizzle-production/0047_room_types_by_settings_id.sql`).text())
    .split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
const runMigration = async () => { for (const statement of await migrationStatements()) await sql.unsafe(statement); };
const typeOf = async (number: string) =>
  (await sql<Array<{ label: string }>>`select rt.short_label as label from rooms r join room_types rt on rt.id=r.room_type_id where r.property_id=${D}::uuid and r.number=${number}`)[0]?.label;

beforeAll(async () => {
  for (const [id, name] of [[D, "Split Test"], [E, "New Motel"]]) {
    await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${id}::text,'name',${name}::text))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  }
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${D}::uuid,'2026-12-20','open',now())`;
  await sql`insert into property_settings (property_id,key,value) values (${D}::uuid,'application_settings',${sql.json(settings)})`;
  // The state before the fix: both kings merged into one row labelled S1K.
  [{ id: mergedId }] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${D}::uuid,'Standard 1 King','S1K',2,9000) returning id`;
  [{ id: deluxeId }] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${D}::uuid,'Deluxe 1 King','D1K',2,10000) returning id`;
  await sql`insert into rooms (property_id,room_type_id,number,floor) select ${D}::uuid,${mergedId}::uuid,n,'1' from unnest(array['101','102','103','104','105']) n`;
  await sql`insert into rooms (property_id,room_type_id,number,floor) values (${D}::uuid,${deluxeId}::uuid,'201','2')`;
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${D}::uuid,'Sam','Split') returning id`;
  const [assigned] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${D}::uuid,${guest.id}::uuid,'SPLIT-1','reserved','2026-12-20','2026-12-21',0,'USD') returning id`;
  const [unassigned] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${D}::uuid,${guest.id}::uuid,'SPLIT-2','reserved','2026-12-20','2026-12-21',0,'USD') returning id`;
  [{ id: assignedRoomLine }] = await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,room_id,status) select ${D}::uuid,${assigned.id}::uuid,${mergedId}::uuid,r.id,'reserved' from rooms r where r.property_id=${D}::uuid and r.number='101' returning id`;
  [{ id: unassignedRoomLine }] = await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,status) values (${D}::uuid,${unassigned.id}::uuid,${mergedId}::uuid,'reserved') returning id`;
  const [company] = await sql`insert into companies (property_id,name,billing_address) values (${D}::uuid,'Split Co','{}'::jsonb) returning id`;
  await sql`insert into company_room_rates (property_id,company_id,room_type_id,rate_cents) values (${D}::uuid,${company.id}::uuid,${mergedId}::uuid,8000)`;
  await runMigration();
});

afterAll(async () => { await sql.end(); });

test("the migration gives the smoking king its own row and leaves the merged row with S1K", async () => {
  const types = await sql<Array<{ id: string; settingsId: string; label: string }>>`select id, settings_id as "settingsId", short_label as label from room_types where property_id=${D}::uuid order by short_label`;
  expect(types.map((type) => [type.label, type.settingsId])).toEqual([["D1K", DELUXE], ["S1K", KING], ["S1KS", SMOKING]]);
  expect(types.find((type) => type.label === "S1K")!.id).toBe(mergedId);
  expect(await typeOf("101")).toBe("S1KS");
  expect(await typeOf("102")).toBe("S1KS");
  expect(await typeOf("103")).toBe("S1K");
  expect(await typeOf("201")).toBe("D1K");
  const lines = await sql<Array<{ id: string; label: string }>>`select rr.id, rt.short_label as label from reservation_rooms rr join room_types rt on rt.id=rr.room_type_id where rr.property_id=${D}::uuid`;
  expect(lines.find((line) => line.id === assignedRoomLine)!.label).toBe("S1KS"); // booked in smoking room 101
  expect(lines.find((line) => line.id === unassignedRoomLine)!.label).toBe("S1K"); // no room yet: unchanged
  const rates = await sql`select rt.short_label as label, cr.rate_cents as rate from company_room_rates cr join room_types rt on rt.id=cr.room_type_id where cr.property_id=${D}::uuid order by 1`;
  expect(rates.map((rate) => [rate.label, rate.rate])).toEqual([["S1K", 8000], ["S1KS", 8000]]);
});

test("running the migration again changes nothing", async () => {
  const before = await sql`select id, settings_id, short_label from room_types where property_id=${D}::uuid order by id`;
  await runMigration();
  expect(await sql`select id, settings_id, short_label from room_types where property_id=${D}::uuid order by id`).toEqual(before);
});

test("availability counts each king type on its own", async () => {
  const body = await (await availability.GET(new Request("http://x/a?checkIn=2026-12-20&checkout=2026-12-21&adults=1"))).json();
  const of = (id: string) => body.roomTypes.find((type: { roomTypeId: string }) => type.roomTypeId === id);
  expect(of(SMOKING).availableRoomNumbers).toEqual(["102"]);
  expect(of(SMOKING).roomCount).toBe(1);
  expect(of(KING).availableRoomNumbers).toEqual(["103", "104", "105"]);
  expect(of(KING).roomCount).toBe(2); // one held by the unassigned booking
});

test("Revenue by Room Type shows the two kings apart", async () => {
  const body = await (await frontOffice.GET(new Request("http://x/r?view=revenue-by-room-type&startDate=2026-12-20&endDate=2026-12-20"))).json();
  const names = body.report.rows.map((row: { roomType: string }) => row.roomType);
  expect(names).toContain("Standard 1 King (S1K)");
  expect(names).toContain("Standard 1 King (S1KS)");
  expect(names).toContain("Deluxe 1 King");
});

test("saving Settings keeps same-name types apart, for an existing and a new motel", async () => {
  await sql.begin(async (tx) => {
    const ids = [];
    for (const [index, type] of settings.roomTypes.entries()) ids.push(await saveSettingsRoomType(tx as never, D, type, index));
    expect(new Set(ids).size).toBe(3);
    expect(ids[1]).toBe(mergedId);
    const fresh = [];
    for (const [index, type] of settings.roomTypes.entries()) fresh.push(await saveSettingsRoomType(tx as never, E, type, index));
    expect(new Set(fresh).size).toBe(3);
    const labels = await tx`select short_label from room_types where property_id=${E}::uuid order by short_label`;
    expect(labels.map((row) => row.short_label)).toEqual(["D1K", "S1K", "S1KS"]);
  });
});
