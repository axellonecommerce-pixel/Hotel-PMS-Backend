// Pay per room cleaned on the throwaway database (property set up by payroll-route.test.ts).
import "./guard";
import { expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const B = "22222222-2222-4222-8222-222222222222";
const EMP = "22222222-0000-4000-8000-000000000001";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: B, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const { GET, PATCH } = await import(`${SRC}/app/api/payroll/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
const load = async () => (await (await GET(new Request("http://x/api/payroll?startDate=2026-12-20&endDate=2026-12-20"))).json()).entries.find((item: { employeeId: string }) => item.employeeId === EMP);

test("rooms cleaned in her shift are paid on top of hours, with overtime on them", async () => {
  await sql`update property_settings set value=${sql.json({ property: { state: "CA" }, payroll: { frequency: "Weekly" }, employees: [{ name: "Tess", payFrequency: "Manual", roomRateCents: 300 }] })} where property_id=${B}::uuid and key='application_settings'`;
  const [type] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${B}::uuid,'Queen','Q',2,9000) returning id`;
  const rooms = await sql`insert into rooms (property_id,room_type_id,number,floor) select ${B}::uuid,${type.id}::uuid,n::text,'1' from unnest(array[101,102,103,104]) n returning id`;
  // 10 hours in California: 8 regular, 2 overtime.
  await sql`insert into time_entries (property_id,employee_id,work_date,clock_in_at,clock_out_at,break_minutes) values (${B}::uuid,${EMP}::uuid,'2026-12-20','2026-12-20T08:00:00-08:00','2026-12-20T18:00:00-08:00',0)`;
  // 3 rooms cleaned during the shift; 1 still in progress does not count.
  for (const [index, room] of rooms.entries())
    await sql`insert into housekeeping_records (property_id,room_id,service_date,service_type,cleanliness_status,assignment_status,housekeeper_employee_id,completed_at)
      values (${B}::uuid,${room.id}::uuid,'2026-12-20','checkout','clean',${index < 3 ? "completed" : "assigned"},${EMP}::uuid,${index < 3 ? "2026-12-20T12:00:00-08:00" : null})`;
  const entry = await load();
  // Hours: 8 × $15 + 2 × $22.50 = $165. Rooms: 3 × $3 = $9, plus $9 × (120 × 0.5) / 600 = $0.90 overtime on it.
  expect([entry.grossPayCents, entry.roomsPaid, entry.roomRateCents, entry.roomPayCents, entry.roomOvertimeCents]).toEqual([16500 + 900 + 90, 3, 300, 900, 90]);
  // Hours typed in by hand (8 h, no overtime): room pay stays, its overtime goes.
  const edited = await PATCH(new Request("http://x/api/payroll", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "hours", id: entry.id, hours: { regularMinutes: 480, overtimeMinutes: 0, doubleTimeMinutes: 0 } }) }));
  expect(edited.status).toBe(200);
  const [row] = await sql`select gross_pay_cents, description from payroll_entries where id=${entry.id}::uuid`;
  expect(row.gross_pay_cents).toBe(12000 + 900);
  expect(JSON.parse(row.description).roomOvertimeCents).toBe(0);
  await sql.end();
});
