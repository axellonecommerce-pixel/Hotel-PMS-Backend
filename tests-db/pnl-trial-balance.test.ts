// 6.2: the P&L returns the Trial Balance's revenue and tax for the same
// dates, so the page can show whether they match.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const P = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: P, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const pnl = await import(`${SRC}/app/api/reports/profit-loss/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
afterAll(async () => { await sql.end(); });

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${P}::text,'name','PnL Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${P}::uuid,'2026-12-20','open',now())`;
  const entries: Array<[string, string, number, number, string]> = [
    ["2026-12-10", "Room Revenue", 0, 10000, "charge"],
    ["2026-12-10", "Tax Payable", 0, 1200, "charge"],
    ["2026-12-11", "Revenue:Laundry", 0, 500, "misc-revenue"],
    ["2026-12-11", "Room Revenue", 2000, 0, "charge"],
    ["2026-12-10", "Guest Ledger", 11700, 0, "charge"],
    ["2026-11-30", "Room Revenue", 0, 9999, "charge"],
  ];
  for (const [date, account, debit, credit, type] of entries) {
    await sql`insert into ledger_entries (property_id,business_date,account,debit_cents,credit_cents,resource_type,resource_id,description) values (${P}::uuid,${date},${account},${debit},${credit},${type},gen_random_uuid(),'test')`;
  }
});

test("statement revenue and tax equal the Trial Balance totals for the same dates", async () => {
  const body = await (await pnl.GET(new Request("http://x/r?start=2026-12-01&end=2026-12-31"))).json();
  expect(body.trialBalance).toEqual({ revenueCents: 8500, taxCents: 1200 });
  const rows = body.rows as Array<{ source: string; cents: number }>;
  const revenue = rows.filter((row) => ["room", "folio", "misc"].includes(row.source)).reduce((total, row) => total + row.cents, 0);
  const tax = rows.filter((row) => row.source === "tax").reduce((total, row) => total + row.cents, 0);
  expect([revenue, tax]).toEqual([8500, 1200]);
});
