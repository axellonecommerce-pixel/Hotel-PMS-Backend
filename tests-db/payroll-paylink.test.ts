// Employee pay page links on the throwaway database (property set up by payroll-route.test.ts).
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
const links = await import(`${SRC}/app/api/payroll/pay-links/route.ts`);
const page = await import(`${SRC}/app/pay/route.ts`);
const { loadPayPage } = await import(`${SRC}/server/payroll/pay-page.ts`);
const { productionSql } = await import(`${SRC}/server/db/production.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
const json = (method: string, body: unknown) => new Request("http://x/api/payroll/pay-links", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const open = (secret: string) => page.POST(new Request("http://x/pay", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "10.9.9.9" }, body: JSON.stringify({ secret }) }));

test("a pay page link shows her pay read-only, and stops working when turned off or replaced", async () => {
  await sql`delete from employee_pay_links`;
  await sql`delete from payroll_advance_allocations where advance_id in (select id from employee_advances where employee_id=${EMP}::uuid)`;
  await sql`delete from employee_advances where employee_id=${EMP}::uuid`;
  await sql`update property_settings set value=${sql.json({ property: { name: "Test Inn", state: "CA" }, employees: [{ name: "Tess", payFrequency: "Manual", takeBackPerPayCents: 1500 }] })} where property_id=${B}::uuid and key='application_settings'`;
  await sql`insert into employee_advances (property_id,employee_id,advance_type,issued_on,amount_cents,payment_method,allocation_strategy,status) values (${B}::uuid,${EMP}::uuid,'advance','2026-12-21',2000,'Cash','oldest','open')`;

  const made = await (await links.POST(json("POST", { employeeId: EMP }))).json();
  const secret = String(made.url).split("#")[1];
  expect(made.url).toMatch(/\/pay#[A-Za-z0-9_-]{43}$/);
  // Only a fingerprint is stored.
  const [stored] = await sql`select token_hash from employee_pay_links where employee_id=${EMP}::uuid and revoked_at is null`;
  expect(stored.token_hash).not.toContain(secret);
  expect((await (await links.GET(new Request("http://x/api/payroll/pay-links"))).json()).links).toHaveLength(1);

  const data = await loadPayPage(productionSql(), secret);
  expect(data!.employeeName).toBe("Tess");
  expect(data!.owed.advanceCents).toBe(2000);
  // Take-back is capped at $15 a pay.
  const earned = data!.notPaid.earnedCents;
  expect(data!.position.toPayCents).toBe(Math.max(0, earned - Math.min(earned, 1500)));
  const shown = await open(secret);
  expect(shown.status).toBe(200);
  const body = await shown.json();
  expect(body.html).toContain("Tess's pay");
  expect(body.html).toContain("$150.00");
  expect(body.html).toContain("you still owe $5.00; $15.00 comes off each pay");
  // Names are escaped.
  const { payPageHtml } = await import(`${SRC}/server/payroll/pay-page.ts`);
  expect(payPageHtml({ ...data!, employeeName: "<img src=x onerror=alert(1)>" })).not.toContain("<img");
  expect(body.html).toContain("Test Inn");
  expect(body.html).toContain("Left to pay");

  // A new link stops the old one.
  const second = await (await links.POST(json("POST", { employeeId: EMP }))).json();
  expect((await open(secret)).status).toBe(404);
  const secret2 = String(second.url).split("#")[1];
  expect((await open(secret2)).status).toBe(200);
  // Turned off: stops working.
  expect((await (await links.DELETE(json("DELETE", { employeeId: EMP }))).json()).removed).toBe(1);
  expect((await open(secret2)).status).toBe(404);
  // Another motel's employee cannot get a link here.
  expect((await links.POST(json("POST", { employeeId: "99999999-0000-4000-8000-000000000009" }))).status).toBe(404);

  // The page shell has a strict policy and holds no pay data.
  const shell = await page.GET();
  expect(shell.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(await shell.text()).not.toContain("Tess");
  await sql`delete from employee_advances where employee_id=${EMP}::uuid and amount_cents=2000 and issued_on='2026-12-21'`;
  await sql.end();
});
