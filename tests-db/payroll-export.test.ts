// Accountant export on the throwaway database (after the other payroll tests).
import "./guard";
import { expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const B = "22222222-2222-4222-8222-222222222222";
const EMP = "22222222-0000-4000-8000-000000000001";
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: B, authUserId: null, role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
const reports = await import(`${SRC}/app/api/reports/payroll/route.ts`);
const get = async (view: string) => (await (await reports.GET(new Request(`http://x/api/reports/payroll?view=${view}&startDate=2025-01-01&endDate=2026-12-31`))).json()).report;

test("the accountant export lists every money event and agrees with the year-end summary", async () => {
  const [given] = await sql`insert into employee_advances (property_id,employee_id,advance_type,issued_on,amount_cents,payment_method,cash_source,allocation_strategy,status,note) values (${B}::uuid,${EMP}::uuid,'partial_pay','2026-12-22',4000,'Cash','drawer','oldest','open','=SUM(A1)') returning id`;
  const report = await get("payroll-accountant-export");
  const yearEnd = await get("payroll-year-end");
  const rows = report.rows as Array<Record<string, number | string>>;
  expect(rows.length).toBeGreaterThan(0);
  // Oldest first.
  expect(rows.map((row) => row.date)).toEqual([...rows.map((row) => row.date)].sort());
  const types = new Set(rows.map((row) => row.type));
  expect(types.has("Wages paid")).toBe(true);
  const early = rows.find((row) => row.id === `advance-${given.id}`)!;
  expect([early.type, early.given, early.from, early.date]).toEqual(["Pay taken early", 4000, "Front desk drawer", "2026-12-22"]);
  // Wages rows add up like the year-end summary.
  const sum = (list: Array<Record<string, number | string>>, key: string) => list.reduce((total, row) => total + Number(row[key] ?? 0), 0);
  const wages = rows.filter((row) => row.type === "Wages paid");
  expect(sum(wages, "wages")).toBe(sum(yearEnd.rows, "grossWages"));
  expect(sum(wages, "cashPaid")).toBe(sum(yearEnd.rows, "paid"));
  expect(sum(wages, "tips")).toBe(sum(yearEnd.rows, "tips"));
  // Each Wages row balances.
  for (const row of wages) expect(Number(row.wages)).toBe(Number(row.cashPaid) + Number(row.takenBack) + Number(row.tax) + Number(row.deductions));
});
