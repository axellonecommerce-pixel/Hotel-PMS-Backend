// 2.1: Closed to Arrival, Closed to Departure and maximum stay are saved by
// the bulk tool, read back, cleared, and enforced by the booking check.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const R = "abababab-abab-4bab-8bab-abababababab";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: R, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
mock.module(`${SRC}/server/db/client.ts`, () => ({ getDb: () => ({ db: {} }) }));
const calendar = await import(`${SRC}/app/api/rate-calendar/route.ts`);
const rules = await import(`${SRC}/server/rates/rate-calendar.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${R}::text,'name','Restrictions Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
});

const put = (body: Record<string, unknown>) => calendar.PUT(new Request("http://x/api/rate-calendar", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ roomTypeIds: ["room-type-k"], ...body }) }));
const days = async () => ((await (await calendar.GET(new Request("http://x/r?startDate=2026-12-30&endDate=2027-01-02"))).json()).days as Array<Record<string, unknown>>);

test("bulk save and read back", async () => {
  expect((await put({ startDate: "2026-12-31", endDate: "2026-12-31", closedToArrival: true, maxStay: 2 })).status).toBe(200);
  expect((await put({ startDate: "2027-01-01", endDate: "2027-01-01", closedToDeparture: true })).status).toBe(200);
  const saved = await days();
  expect(saved.find((day) => day.stayDate === "2026-12-31")).toMatchObject({ closedToArrival: true, closedToDeparture: false, maxStay: 2, closed: false });
  expect(saved.find((day) => day.stayDate === "2027-01-01")).toMatchObject({ closedToDeparture: true, closedToArrival: false, maxStay: null });
});

test("the booking check enforces them, including the checkout date", async () => {
  const check = async (checkIn: string, checkout: string, nights: number) => rules.rateCalendarRestriction(await rules.rateCalendarDays(sql, R, "room-type-k", checkIn, checkout), checkIn, nights);
  expect(await check("2026-12-31", "2027-01-02", 2)).toBe("Closed to arrival on Dec 31.");
  expect(await check("2026-12-30", "2027-01-01", 2)).toBe("Closed to departure on Jan 1.");
  expect(await check("2026-12-30", "2027-01-02", 3)).toBeNull();
});

test("max stay shorter than min stay is refused; clearing removes the row", async () => {
  const refused = await put({ startDate: "2026-12-30", endDate: "2026-12-30", minStay: 3, maxStay: 2 });
  expect(refused.status).toBe(400);
  await put({ startDate: "2026-12-31", endDate: "2027-01-01", closedToArrival: false, closedToDeparture: false, maxStay: null });
  expect(await days()).toEqual([]);
});
