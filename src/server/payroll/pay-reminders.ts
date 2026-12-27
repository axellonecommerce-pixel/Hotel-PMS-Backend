// Pay reminders for staff on "Manual / no schedule": they have no pay dates,
// so the daily job's payday reminder never reaches them. Once a week, while
// hours worked a week or more ago are still unpaid, the owner and managers get
// "Keyle: 24h 30m not paid since Dec 6".
import type { Sql } from "postgres";

import { payPageFor } from "@/server/payroll/pay-page";

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const hours = (minutes: number) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
const key = (name: unknown) => String(name ?? "").trim().toLowerCase();

type Stored = { payroll?: { frequency?: string }; employees?: Array<{ name?: string; payFrequency?: string }> };

/** The reminder for one employee, or null when nothing has waited a week. */
export function manualPayReminder(input: { name: string; today: string; since?: string; minutes: number; earnedCents: number; givenCents: number; toPayCents: number; openShifts: number }) {
  if (!input.since || input.earnedCents <= 0 || daysBetween(input.since, input.today) < 7) return null;
  const given = input.givenCents ? ` ${money(input.givenCents)} given early comes off, so ${money(input.toPayCents)} is left to pay.` : "";
  const open = input.openShifts ? ` ${input.openShifts} shift${input.openShifts === 1 ? " has" : "s have"} no clock-out yet.` : "";
  return {
    title: `Pay ${input.name}: ${hours(input.minutes)} not paid yet`,
    message: `Worked since ${input.since}, earned ${money(input.earnedCents)}.${given}${open} Open Payroll and press Settle up.`,
  };
}

/** Adds this week's reminders; returns how many were added. One motel's problem never stops another's. */
/**
 * Staff on "Manual / no schedule" (hourly, listed in Settings › Employees),
 * each with her pay page: the hours since her last pay that no pay row holds
 * yet. Reads only. Pass a property to look at one motel.
 */
export async function manualStaffPages(sql: Sql, propertyId?: string) {
  const staff = await sql<Array<{ propertyId: string; employeeId: string; name: string; settings: Stored | null }>>`
    select e.property_id as "propertyId",e.id as "employeeId",e.name,ps.value as settings
    from employees e join property_settings ps on ps.property_id=e.property_id and ps.key='application_settings'
    where e.active and coalesce(e.pay_method,'hourly')<>'salary'
      ${propertyId ? sql`and e.property_id=${propertyId}::uuid` : sql``}
  `;
  const pages: Array<{ propertyId: string; employeeId: string; page: NonNullable<Awaited<ReturnType<typeof payPageFor>>> }> = [];
  for (const person of staff) {
    const stored = (typeof person.settings === "string" ? JSON.parse(person.settings) : person.settings) as Stored | null ?? {};
    const mine = (Array.isArray(stored.employees) ? stored.employees : []).find((employee) => key(employee?.name) === key(person.name));
    // Only staff Payroll lists (added in Settings › Employees) on a manual schedule.
    if (!mine || (mine.payFrequency ?? stored.payroll?.frequency) !== "Manual") continue;
    const page = await sql.begin("read only", (tx) => payPageFor(tx as never, person.propertyId, person.employeeId));
    if (page) pages.push({ propertyId: person.propertyId, employeeId: person.employeeId, page });
  }
  return pages;
}

export async function addManualPayReminders(sql: Sql) {
  const staff = await sql<Array<{ propertyId: string; employeeId: string; name: string; settings: Stored | null }>>`
    select e.property_id as "propertyId",e.id as "employeeId",e.name,ps.value as settings
    from employees e join property_settings ps on ps.property_id=e.property_id and ps.key='application_settings'
    where e.active and coalesce(e.pay_method,'hourly')<>'salary'
  `;
  let added = 0;
  for (const person of staff) {
    try {
      const stored = person.settings ?? {};
      const mine = (Array.isArray(stored.employees) ? stored.employees : []).find((employee) => key(employee?.name) === key(person.name));
      // Only staff Payroll lists (added in Settings › Employees) on a manual schedule.
      if (!mine || (mine.payFrequency ?? stored.payroll?.frequency) !== "Manual") continue;
      const page = await sql.begin("read only", (tx) => payPageFor(tx as never, person.propertyId, person.employeeId));
      if (!page) continue;
      const reminder = manualPayReminder({
        name: page.employeeName,
        today: page.today,
        since: page.notPaid.since,
        minutes: page.notPaid.minutes,
        earnedCents: page.notPaid.earnedCents,
        givenCents: page.owed.earlyCents + page.owed.advanceCents,
        toPayCents: page.position.toPayCents,
        openShifts: page.notPaid.openShifts,
      });
      if (!reminder) continue;
      const inserted = await sql`
        insert into notifications (property_id,recipient_role,type,title,message,resource_type,resource_id)
        select ${person.propertyId}::uuid,role,'PAYROLL_REMINDER',${reminder.title},${reminder.message},'employee',${person.employeeId}::uuid from unnest(array['owner','manager']) as role
        where not exists (select 1 from notifications n where n.property_id=${person.propertyId}::uuid and n.type='PAYROLL_REMINDER'
          and n.resource_type='employee' and n.resource_id=${person.employeeId}::uuid and n.created_at > now() - interval '6 days 12 hours')
        returning id
      `;
      if (inserted.length) added += 1;
    } catch (error) {
      console.error("Pay reminder failed", person.propertyId, error instanceof Error ? error.message : "unknown error");
    }
  }
  return added;
}
