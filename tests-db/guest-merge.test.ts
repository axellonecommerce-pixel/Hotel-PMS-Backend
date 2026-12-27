// 5.1: duplicate guests are found by phone/email and merged: stays move, the
// strictest Do Not Rent wins, the duplicate is archived.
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
mock.module(`${SRC}/server/db/client.ts`, () => ({ getDb: () => ({ db: {} }) }));
const route = await import(`${SRC}/app/api/guests/duplicates/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });
let keep = "", dup = "", other = "";

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${P}::text,'name','Merge Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  [{ id: keep }] = await sql`insert into guests (property_id,first_name,last_name,phone,email) values (${P}::uuid,'Jon','Smith','(555) 010-2030',null) returning id`;
  [{ id: dup }] = await sql`insert into guests (property_id,first_name,last_name,phone,email,guest_status,dnr_reason) values (${P}::uuid,'John','Smyth','+1 555 010 2030','js@example.test','do_not_rent','Damaged room') returning id`;
  [{ id: other }] = await sql`insert into guests (property_id,first_name,last_name,phone) values (${P}::uuid,'Ann','Other','5550999999') returning id`;
  await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${P}::uuid,${dup}::uuid,'MRG1','checked_out','2026-11-01','2026-11-02',0,'USD')`;
  await sql`insert into guest_vehicles (property_id,guest_id,plate) values (${P}::uuid,${dup}::uuid,'ABC123')`;
});

test("finds the two spellings that share a phone", async () => {
  const { groups } = await (await route.GET(new Request("http://x/api/guests/duplicates"))).json();
  expect(groups).toHaveLength(1);
  expect(groups[0].reason).toBe("Same phone number");
  expect(groups[0].guests.map((guest: { id: string }) => guest.id).sort()).toEqual([keep, dup].sort());
});

test("merge moves stays, keeps Do Not Rent and fills the email", async () => {
  const response = await route.POST(new Request("http://x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keepGuestId: keep, mergeGuestIds: [dup] }) }));
  expect(await response.json()).toEqual({ keptGuestId: keep, merged: 1, staysMoved: 1, doNotRent: true });
  const [kept] = await sql`select guest_status, dnr_reason, email from guests where id=${keep}::uuid`;
  expect(kept).toEqual({ guest_status: "do_not_rent", dnr_reason: "Damaged room", email: "js@example.test" });
  const [stay] = await sql`select main_guest_id from reservations where confirmation_number='MRG1' and property_id=${P}::uuid`;
  expect(stay.main_guest_id).toBe(keep);
  const [vehicle] = await sql`select guest_id from guest_vehicles where plate='ABC123' and property_id=${P}::uuid`;
  expect(vehicle.guest_id).toBe(keep);
  const [archived] = await sql`select archived_at from guests where id=${dup}::uuid`;
  expect(archived.archived_at).not.toBeNull();
  const { groups } = await (await route.GET(new Request("http://x/api/guests/duplicates"))).json();
  expect(groups).toHaveLength(0);
  // Merging an archived guest again is refused.
  const again = await route.POST(new Request("http://x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keepGuestId: other, mergeGuestIds: [dup] }) }));
  expect(again.status).toBe(409);
});
