import type { TransactionSql } from "postgres";

import { roomsCleanedCountSql } from "@/server/housekeeping/rooms-cleaned";
import { grossPayCents, payForPeriod, roomPay, splitWorkedMinutes, type PayChange } from "@/server/payroll/pay-calculation";

type Tx = TransactionSql<Record<string, never>>;
export type OwedEmployee = { id: string; name: string | null; payType: string | null; hourlyRateCents: number | null; salaryCents: number | null; active: boolean };
/** Settings by employee name (lower case): pay increases, start dates, week start (by id) and room rates. */
export type OwedSetup = { payChanges: Map<string, PayChange[]>; startDates: Map<string, string>; weekStartOf: Map<string, number>; roomRateOf?: Map<string, number> };
const nameKey = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

export type HoursOwed = { employeeId: string; start: string; end: string; minutes: number; grossCents: number; openShifts: number };
/**
 * Clocked time no paid pay covers yet, for staff on "Manual / no schedule".
 * They have no pay periods, so without this their unpaid hours appear
 * nowhere. Hourly staff only, from their start date (if any) and at most
 * SCHEDULE_DAYS back.
 */
export async function hoursOwed(tx: Tx, propertyId: string, state: string, employees: OwedEmployee[], from: string, setup: OwedSetup): Promise<HoursOwed[]> {
  const hourly = employees.filter((employee) => employee.active && employee.payType !== "salary");
  if (!hourly.length) return [];
  const rows = await tx<Array<{ employeeId: string; date: string; minutes: number; open: number; rooms: number }>>`
    select te.employee_id as "employeeId",te.work_date::text as date,
      coalesce(sum(greatest(0,extract(epoch from (te.clock_out_at-te.clock_in_at))/60-te.break_minutes)) filter (where te.clock_out_at is not null),0)::int as minutes,
      count(*) filter (where te.clock_out_at is null)::int as open,
      coalesce(sum(${tx.unsafe(roomsCleanedCountSql("te"))}) filter (where te.clock_out_at is not null),0)::int as rooms
    from time_entries te
    where te.property_id=${propertyId}::uuid and te.employee_id=any(${hourly.map((employee) => employee.id)}::uuid[]) and te.work_date >= ${from}::date
      and not exists (
        select 1 from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
        where pe.employee_id=te.employee_id and pe.paid
          and not (pe.description like '{%' and coalesce((pe.description::jsonb->>'removed')::boolean,false))
          and te.work_date between pp.starts_on and least(pp.ends_on,coalesce(pe.paid_on,pp.ends_on))
      )
    group by 1,2 order by 2
  `;
  return hourly.flatMap((employee) => {
    const startDate = setup.startDates.get(nameKey(employee.name));
    const days = rows.filter((row) => row.employeeId === employee.id && (!startDate || row.date >= startDate));
    const minutes = days.reduce((sum, day) => sum + day.minutes, 0);
    const openShifts = days.reduce((sum, day) => sum + day.open, 0);
    if (!minutes && !openShifts) return [];
    const start = days[0].date;
    const end = days[days.length - 1].date;
    const split = splitWorkedMinutes(days.map((day) => ({ date: day.date, minutes: day.minutes })), start, end, state, setup.weekStartOf.get(employee.id) ?? 1);
    const rate = payForPeriod(employee, setup.payChanges.get(nameKey(employee.name)), start).hourly;
    const rooms = roomPay(split, days.reduce((sum, day) => sum + day.rooms, 0), setup.roomRateOf?.get(nameKey(employee.name)) ?? 0);
    return [{ employeeId: employee.id, start, end, minutes, grossCents: grossPayCents(split, rate) + rooms.roomCents + rooms.overtimeCents, openShifts }];
  });
}
