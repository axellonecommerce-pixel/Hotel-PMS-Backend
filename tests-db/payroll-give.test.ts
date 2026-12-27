// Give money and Settle up on the throwaway database (property set up by payroll-route.test.ts).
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
const patch = async (body: object) => {
  const response = await PATCH(new Request("http://x/api/payroll", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
const E = crypto.randomUUID();
const A = crypto.randomUUID();
const give = { action: "give-money", employeeId: EMP, date: "2026-12-12", paymentMethod: "Cash", cashSource: "safe", note: "rent", earned: { id: E, amountCents: 5000 }, advance: { id: A, amountCents: 2500 } };

test("give money records pay taken early and an advance together, once", async () => {
  await sql`delete from payroll_advance_allocations where property_id=${B}::uuid`;
  await sql`delete from employee_advances where property_id=${B}::uuid`;
  const first = await patch(give);
  if (first.status !== 200) console.log("GIVE", first);
  expect(first.status).toBe(200);
  expect((await patch(give)).status).toBe(200);
  const advances = await sql`select id::text, advance_type, amount_cents, allocation_strategy, note from employee_advances where property_id=${B}::uuid order by amount_cents desc`;
  expect(advances.map((row) => [row.id, row.advance_type, row.amount_cents, row.allocation_strategy])).toEqual([[E, "partial_pay", 5000, "oldest"], [A, "advance", 2500, "oldest"]]);
  expect(advances[0].note).toBe("Pay taken early · rent");
  const cash = await sql`select amount_cents from cash_movements where property_id=${B}::uuid and resource_id=any(${[E, A]}::uuid[]) order by amount_cents desc`;
  expect(cash.map((row) => row.amount_cents)).toEqual([5000, 2500]);
  const ledger = await sql`select count(*)::int as n from ledger_entries where property_id=${B}::uuid and resource_id=any(${[E, A]}::uuid[])`;
  expect(ledger[0].n).toBeGreaterThanOrEqual(2);
  const noSource = await patch({ ...give, cashSource: undefined, earned: { id: crypto.randomUUID(), amountCents: 100 }, advance: undefined });
  expect(noSource.status).toBe(400);
  expect((await patch({ ...give, earned: undefined, advance: undefined })).status).toBe(400);
});

test("settle up takes pay taken early back first, then advances oldest first", async () => {
  // An older advance (Dec 10): pay taken early (Dec 12) still comes off first.
  const OLD = crypto.randomUUID();
  expect((await patch({ ...give, date: "2026-12-10", earned: undefined, advance: { id: OLD, amountCents: 1000 } })).status).toBe(200);
  await sql`insert into time_entries (property_id,employee_id,work_date,clock_in_at,clock_out_at,break_minutes) values (${B}::uuid,${EMP}::uuid,'2026-12-12','2026-12-12T08:00:00-08:00','2026-12-12T12:00:00-08:00',0)`;
  const data = await (await GET(new Request("http://x/api/payroll?startDate=2026-12-12&endDate=2026-12-12"))).json();
  const entry = data.entries.find((item: { employeeId: string }) => item.employeeId === EMP);
  expect(entry.grossPayCents).toBe(6000);
  const paid = await patch({ id: entry.id, status: "Paid", paymentMethod: "Other", paidOn: "2026-12-12", paidAmountCents: 500, withholdingCents: 0, deductionCents: 0, advanceAppliedCents: 5500, confirmBelowMinimum: true });
  expect(paid.status).toBe(200);
  const allocations = await sql`select advance_id::text as id, amount_cents from payroll_advance_allocations where property_id=${B}::uuid and payroll_entry_id=${entry.id}::uuid order by amount_cents desc`;
  if (paid.status !== 200) console.log("PAY", paid);
  // $55 taken back: all $50 pay taken early, then $5 of the older advance; the newer advance untouched.
  expect(allocations.map((row) => [row.id, row.amount_cents])).toEqual([[E, 5000], [OLD, 500]]);
  const [left] = await sql`select status from employee_advances where id=${E}::uuid`;
  expect(left.status).toBe("settled");
  await sql.end();
});
