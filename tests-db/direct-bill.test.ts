// B8: a guest who overpaid one folio while another still owes. The company
// invoice must equal what is moved to the company; the overpayment stays on
// its folio as a credit to refund.
import "./guard";
import { afterAll, expect, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");
const { transferBalanceToCompany } = await import(`${SRC}/server/finance/direct-bill.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
const G = "88888888-8888-4888-8888-888888888888";
afterAll(async () => { await sql.end(); });

async function folio(reservationId: string, number: string, chargeCents: number, paidCents: number) {
  const [f] = await sql`insert into folios (property_id,reservation_id,number,name,status) values (${G}::uuid,${reservationId}::uuid,${number},'Guest','open') returning id`;
  await sql`insert into charges (property_id,folio_id,type,description,service_date,amount_cents,status) values (${G}::uuid,${f.id}::uuid,'room','Room','2026-12-20',${chargeCents},'posted')`;
  if (paidCents) {
    const [p] = await sql`insert into payments (property_id,reservation_id,method,amount_cents,currency_code,effective_date) values (${G}::uuid,${reservationId}::uuid,'CASH',${paidCents},'USD','2026-12-20') returning id`;
    await sql`insert into payment_allocations (property_id,payment_id,folio_id,amount_cents) values (${G}::uuid,${p.id}::uuid,${f.id}::uuid,${paidCents})`;
  }
  return f.id as string;
}

test("the invoice equals the amount moved when one folio was overpaid", async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${G}::text,'name','Direct Bill Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  const [company] = await sql`insert into companies (property_id,name,billing_address) values (${G}::uuid,'Acme','{}'::jsonb) returning id`;
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${G}::uuid,'Dee','Bill') returning id`;
  const [reservation] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code,company_id) values(${G}::uuid,${guest.id}::uuid,'PMS-DB-1','checked_out','2026-12-20','2026-12-21',0,'USD',${company.id}::uuid) returning id`;
  const overpaid = await folio(reservation.id, "F-DB-A", 10000, 15000);
  const owing = await folio(reservation.id, "F-DB-B", 10000, 0);
  const [invoice] = await sql`insert into invoices (property_id,company_id,reservation_id,number,status,due_date) values (${G}::uuid,${company.id}::uuid,${reservation.id}::uuid,'INV-DB-1','draft','2027-01-20') returning id`;
  await sql`insert into invoice_lines (property_id,invoice_id,folio_id,charge_id,description,amount_cents)
    select ${G}::uuid,${invoice.id}::uuid,c.folio_id,c.id,c.description,c.amount_cents from charges c join folios f on f.id=c.folio_id where f.reservation_id=${reservation.id}::uuid`;

  const moved = await transferBalanceToCompany(sql as never, { propertyId: G, reservationId: reservation.id, companyId: company.id, invoiceId: invoice.id, invoiceNumber: "INV-DB-1", companyName: "Acme", businessDate: "2026-12-21" });
  expect(moved).toBe(10000);
  const [total] = await sql`select sum(amount_cents)::int as cents from invoice_lines where invoice_id=${invoice.id}::uuid`;
  expect(total.cents).toBe(moved);
  const balance = async (id: string) => (await sql`select (coalesce((select sum(amount_cents) from charges where folio_id=${id}::uuid),0) - coalesce((select sum(amount_cents) from payment_allocations where folio_id=${id}::uuid),0))::int as cents`)[0].cents;
  expect(await balance(owing)).toBe(0);
  // The guest's extra $50 is still on its folio, to refund.
  expect(await balance(overpaid)).toBe(-5000);
});
