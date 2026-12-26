import postgres from "postgres";

import { databaseNeedsTls } from "../src/server/db/tls";

/**
 * Read-only report of past records touched by the bugs fixed in December 2026
 * (check-out date edits, Hotel Pay Cash, Cash App in the drawer count, staff
 * given Backup & Restore). It changes nothing: every query runs in a read-only
 * transaction. The owner decides what, if anything, to correct.
 * Run with: bun --env-file=.env.local scripts/past-damage-report.ts
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required (use --env-file=.env.local).");
const sql = postgres(databaseUrl, { ssl: databaseNeedsTls(databaseUrl) ? "require" : false, prepare: false, max: 1, onnotice: () => undefined });

const section = (title: string, explain: string, rows: Record<string, unknown>[]) => {
  console.log(`\n== ${title} (${rows.length}) ==\n${explain}`);
  if (rows.length) console.table(rows); else console.log("Nothing found.");
};

try {
  await sql.begin("read only", async (tx) => {
    section("1. Room nights on or after check-out",
      "Posted Room Rent for a night the stay no longer covers — usually a check-out date changed after the stay was cancelled, a no-show or checked out.",
      await tx`
        select p.name as motel, r.confirmation_number as "conf", r.status, r.departure_date::text as "checkOut",
          c.service_date::text as night, c.amount_cents as cents, c.created_at::date::text as "postedOn"
        from charges c join folios f on f.id=c.folio_id join reservations r on r.id=f.reservation_id join properties p on p.id=r.property_id
        where c.type='Room Rent' and c.status='posted' and c.service_date >= r.departure_date and p.status <> 'deleted'
        order by p.name, r.confirmation_number, c.service_date`);

    section("2. Room nights voided after their day was closed",
      "A night the night audit had already closed was later voided — usually an in-house check-out moved to an earlier date. Some may be deliberate corrections.",
      await tx`
        select p.name as motel, r.confirmation_number as "conf", r.status, c.service_date::text as night, c.amount_cents as cents,
          bd.closed_at::date::text as "dayClosedOn", a.occurred_at::date::text as "voidedOn", a.actor_label as "by"
        from audit_log a
        join charges c on c.id::text=a.row_id
        join folios f on f.id=c.folio_id join reservations r on r.id=f.reservation_id join properties p on p.id=r.property_id
        join business_days bd on bd.property_id=c.property_id and bd.business_date=c.service_date and bd.closed_at is not null
        where a.table_name='charges' and lower(a.action)='update' and a.before->>'status'='posted' and a.after->>'status'='voided'
          and c.type='Room Rent' and a.occurred_at > bd.closed_at and p.status <> 'deleted'
        order by p.name, a.occurred_at`);

    section("3. Hotel Pay Cash payments",
      "These were booked as card/check money (\"Card & Check Receipts\") and could be added to a card deposit. They are drawer cash from now on; past ones keep their old ledger lines until corrected.",
      await tx`
        select p.name as motel, r.confirmation_number as "conf", pay.effective_date::text as date, pay.amount_cents as cents,
          (select string_agg(distinct le.account, ', ') from ledger_entries le where le.resource_type='payment' and le.resource_id=pay.id and le.debit_cents>0) as "bookedTo",
          (pay.settlement_id is not null) as "inCardDeposit"
        from payments pay join properties p on p.id=pay.property_id left join reservations r on r.id=pay.reservation_id
        where lower(trim(pay.method))='hotel pay cash' and p.status <> 'deleted'
        order by p.name, pay.created_at`);

    section("4. Shifts that expected Cash App (or similar) money in the drawer",
      "The old drawer count took any method with \"cash\" in its name. These payments were never drawer cash, so the shift's expected cash was too high by this amount (a shortage that wasn't real).",
      await tx`
        select p.name as motel, e.name as clerk, cs.opened_at::date::text as "shiftDate", string_agg(distinct pay.method, ', ') as methods,
          sum(pay.amount_cents)::int as "overstatedCents", cs.expected_cents as "expectedCents", cs.counted_cents as "countedCents"
        from cash_shifts cs join properties p on p.id=cs.property_id left join employees e on e.id=cs.employee_id
        join payments pay on pay.property_id=cs.property_id and pay.created_at >= cs.opened_at and pay.created_at < coalesce(cs.closed_at, now())
        where lower(pay.method) like '%cash%' and lower(trim(pay.method)) not in ('cash','hotel pay cash') and p.status <> 'deleted'
        group by p.name, e.name, cs.id order by p.name, cs.opened_at`);

    section("5. Staff who were given Backup & Restore",
      "Backup & Restore is owner-only now; these grants stop working when the update goes live.",
      await tx`
        select p.name as motel, g.kind, g.who
        from property_settings ps join properties p on p.id=ps.property_id
        cross join lateral (
          select 'role' as kind, k as who, v as access from jsonb_each(coalesce(ps.value->'roles','{}'::jsonb)) as r(k, v)
          union all select 'custom role', c->>'name', c->'access' from jsonb_array_elements(coalesce(ps.value->'customRoles','[]'::jsonb)) c
          union all select 'login', coalesce(m.display, k), v from jsonb_each(coalesce(ps.value->'users','{}'::jsonb)) as u(k, v)
            left join lateral (select u2.email as display from auth.users u2 where u2.id::text=k) m on true
        ) g
        where ps.key='staff_access' and jsonb_typeof(ps.value)='object' and g.access->'permissions' ? 'backups.manage' and p.status <> 'deleted'
        order by p.name, g.kind`);
  });
  console.log("\nRead-only: nothing was changed.");
} finally {
  await sql.end();
}
