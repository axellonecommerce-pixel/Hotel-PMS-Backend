// 1.5: the Arrivals report lists each booking's remarks.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const R = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: R, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const frontOffice = await import(`${SRC}/app/api/reports/front-office/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${R}::text,'name','Remarks Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${R}::uuid,'Rae','Marks') returning id`;
  const notes = JSON.stringify({ rateCode: "RACK", remarks: { booking: [{ id: "1", text: "Ground floor please", createdAt: "2026-12-01T10:00:00Z" }], housekeeping: [{ id: "2", text: "Extra towels", createdAt: "2026-12-02T10:00:00Z" }] } });
  for (const [number, value] of [["PMS-REM-1", notes], ["PMS-REM-2", "Late arrival, after 11 PM"], ["PMS-REM-3", null]] as const) {
    await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code,notes) values(${R}::uuid,${guest.id}::uuid,${number},'reserved','2026-12-20','2026-12-21',0,'USD',${value})`;
  }
});

test("remarks come from structured notes and plain notes", async () => {
  const body = await (await frontOffice.GET(new Request("http://x/r?view=arrivals&startDate=2026-12-20&endDate=2026-12-20"))).json();
  const rows = body.report.rows as Array<{ confirmation: string; remarks: string }>;
  const remarks = Object.fromEntries(rows.map((row) => [row.confirmation, row.remarks]));
  expect(remarks["PMS-REM-1"]).toBe("Ground floor please · Extra towels");
  expect(remarks["PMS-REM-2"]).toBe("Late arrival, after 11 PM");
  expect(remarks["PMS-REM-3"]).toBe("");
  expect((body.report.columns as Array<{ key: string }>).some((column) => column.key === "remarks")).toBe(true);
});
