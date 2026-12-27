// 4.2: a closed day's night audit pack is saved once, read back, and an
// open day is refused.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const N = "acacacac-acac-4cac-8cac-acacacacacac";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: N, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const pack = await import(`${SRC}/app/api/night-audit/pack/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${N}::text,'name','Pack Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at,closed_at) values (${N}::uuid,'2026-12-19','closed',now(),now()),(${N}::uuid,'2026-12-20','open',now(),null)`;
  await sql`insert into ledger_entries (property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values (${N}::uuid,'2026-12-19','Room Revenue',0,9000,'charge',gen_random_uuid(),'t'),(${N}::uuid,'2026-12-19','Guest Ledger',9000,0,'charge',gen_random_uuid(),'t')`;
});

const post = (body: unknown) => pack.POST(new Request("http://x/api/night-audit/pack", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

test("save the pack for a closed day, once", async () => {
  const response = await post({ businessDate: "2026-12-19", reportIds: ["trial-balance", "room-status"] });
  expect(await response.json()).toEqual({ saved: 2, failed: [] });
  await sql`insert into ledger_entries (property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values (${N}::uuid,'2026-12-19','Room Revenue',0,1000,'charge',gen_random_uuid(),'late')`;
  await post({ businessDate: "2026-12-19", reportIds: ["trial-balance"] });
  const saved = await (await pack.GET(new Request("http://x/api/night-audit/pack?date=2026-12-19"))).json();
  expect(saved.reports.map((item: { reportId: string }) => item.reportId).sort()).toEqual(["room-status", "trial-balance"]);
  // The first copy is the record: the later ledger entry is not in it.
  const trial = saved.reports.find((item: { reportId: string }) => item.reportId === "trial-balance").report;
  expect(trial.rows.find((row: { id: string }) => row.id === "Room Revenue").creditCents).toBe(9000);
});

test("an open day has no pack; the list shows closed days with their count", async () => {
  expect((await post({ businessDate: "2026-12-20", reportIds: ["tax"] })).status).toBe(409);
  const list = await (await pack.GET(new Request("http://x/api/night-audit/pack"))).json();
  expect(list.days).toEqual([expect.objectContaining({ businessDate: "2026-12-19", saved: 2 })]);
});
