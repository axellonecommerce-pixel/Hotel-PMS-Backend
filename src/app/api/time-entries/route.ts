import type { Sql, TransactionSql } from "postgres";
import { z } from "zod";

import { shiftDayOffsets } from "@/server/payroll/shift-times";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { roomsCleanedCountSql, roomsCleanedListSql, roomsCleanedWhere } from "@/server/housekeeping/rooms-cleaned";

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const entrySchema = z.object({
  // The entry being changed; without it a new shift is added (an employee may work several shifts a day).
  id: z.string().uuid().optional(),
  employeeName: z.string().trim().min(1).max(200),
  workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clockIn: timeSchema,
  clockOut: timeSchema.optional(),
  breakStart: timeSchema.optional(),
  breakEnd: timeSchema.optional(),
  breakMinutes: z.number().int().min(0).max(24 * 60),
  correctionNote: z.string().trim().max(1_000).optional(),
  // Rooms the housekeeper cleaned that day (for a day she forgot to use the time clock).
  roomNumbers: z.array(z.string().trim().min(1).max(20)).max(200).optional(),
});

type EntryRow = { id: string; workDate: string; employeeName: string; clockIn: string; clockOut: string | null; breakStart: string | null; breakEnd: string | null; breakMinutes: number; hourlyRateCents: number | null; roomsCleaned: number; rooms: string[]; payStatus: "Paid" | "Approved" | "Pending"; payrollEntryId: string | null };

/** Clock times are entered and shown in the motel's own time zone. */
async function propertyZone(propertyId: string) {
  const [property] = await productionSql()<Array<{ timezone: string | null }>>`select timezone from properties where id=${propertyId}::uuid`;
  return property?.timezone || "America/Los_Angeles";
}

type Db = Sql | TransactionSql<Record<string, never>>;

async function listEntries(propertyId: string, options: { db?: Db; id?: string } = {}) {
  const zone = await propertyZone(propertyId);
  const db = (options.db ?? productionSql()) as Sql;
  return db<EntryRow[]>`
    select te.id,te.work_date::text as "workDate",e.name as "employeeName",
      to_char(te.clock_in_at at time zone ${zone}::text,'HH24:MI') as "clockIn",
      case when te.clock_out_at is null then null else to_char(te.clock_out_at at time zone ${zone}::text,'HH24:MI') end as "clockOut",
      case when te.break_start_at is null then null else to_char(te.break_start_at at time zone ${zone}::text,'HH24:MI') end as "breakStart",
      case when te.break_end_at is null then null else to_char(te.break_end_at at time zone ${zone}::text,'HH24:MI') end as "breakEnd",
      te.break_minutes as "breakMinutes",e.hourly_rate_cents as "hourlyRateCents",
      coalesce((select case when pe.paid then 'Paid' when pe.description like '%\"status\":\"Approved\"%' then 'Approved' else 'Pending' end
        from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
        where pe.employee_id=te.employee_id and te.work_date between pp.starts_on and
          case when pe.paid then least(pp.ends_on,coalesce(pe.paid_on,pp.ends_on)) else pp.ends_on end
        order by pe.paid desc,pp.ends_on desc limit 1),'Pending') as "payStatus",
      (select pe.id::text from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
        where pe.employee_id=te.employee_id and te.work_date between pp.starts_on and
          case when pe.paid then least(pp.ends_on,coalesce(pe.paid_on,pp.ends_on)) else pp.ends_on end
        order by pe.paid desc,pp.ends_on desc limit 1) as "payrollEntryId",
      ${db.unsafe(roomsCleanedCountSql("te"))} as "roomsCleaned",
      ${db.unsafe(roomsCleanedListSql("te"))} as rooms
    from time_entries te join employees e on e.id=te.employee_id
    where te.property_id=${propertyId}::uuid ${options.id ? db`and te.id=${options.id}::uuid` : db``}
    order by te.work_date desc,te.clock_in_at desc
  `;
}

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    if (!hasProductionDatabase()) return Response.json({ entries: [] });
    return Response.json({ entries: await listEntries(session.propertyId) });
  } catch (error) { return propertyAccessResponse(error); }
}

async function routePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    const parsed = entrySchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Time entry details are invalid." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Production database is unavailable." }, { status: 503 });
    const input = parsed.data;
    // A time earlier than clock-in is the next morning (a night shift).
    const offsets = shiftDayOffsets(input);
    if ("error" in offsets) return Response.json({ error: offsets.error }, { status: 400 });
    const zone = await propertyZone(session.propertyId);
    const entry = await productionSql().begin(async (tx) => {
      const [employee] = await tx<Array<{ id: string }>>`
        select id from employees where property_id=${session.propertyId}::uuid and active=true and lower(name)=lower(${input.employeeName}) limit 1 for update
      `;
      if (!employee) return null;
      // Each time as an instant in the motel's time zone, on the work date or the morning after.
      const instant = (time: string | undefined, days: number) => time
        ? tx`((${input.workDate}::date + ${days}::int) + ${time}::time) at time zone ${zone}::text`
        : tx`null::timestamptz`;
      const clockInAt = instant(input.clockIn, 0);
      const clockOutAt = instant(input.clockOut, offsets.clockOut);
      const breakStartAt = instant(input.breakStart, offsets.breakStart);
      const breakEndAt = instant(input.breakEnd, offsets.breakEnd);
      // Two shifts of one person cannot overlap (an open shift counts up to 16 hours, as for rooms cleaned).
      const [overlap] = await tx<Array<{ workDate: string }>>`
        select o.work_date::text as "workDate" from time_entries o
        where o.property_id=${session.propertyId}::uuid and o.employee_id=${employee.id}::uuid and o.id is distinct from ${input.id ?? null}::uuid
          and tstzrange(o.clock_in_at, coalesce(o.clock_out_at, o.clock_in_at + interval '16 hours'))
            && tstzrange(${clockInAt}, coalesce(${clockOutAt}, ${clockInAt} + interval '16 hours'))
        limit 1
      `;
      if (overlap) return { overlap: overlap.workDate };
      const [timeEntry] = input.id
        ? await tx<Array<{ id: string; doneAt: string }>>`
            update time_entries set employee_id=${employee.id}::uuid, work_date=${input.workDate}::date,
              clock_in_at=${clockInAt}, clock_out_at=${clockOutAt}, break_start_at=${breakStartAt}, break_end_at=${breakEndAt},
              lunch_taken=${Boolean(input.breakStart && input.breakEnd)}, break_minutes=${input.breakMinutes}, correction_note=${input.correctionNote ?? null}
            where id=${input.id}::uuid and property_id=${session.propertyId}::uuid
            returning id, coalesce(clock_out_at, clock_in_at)::text as "doneAt"
          `
        : await tx<Array<{ id: string; doneAt: string }>>`
            insert into time_entries (property_id,employee_id,work_date,clock_in_at,clock_out_at,break_start_at,break_end_at,lunch_taken,break_minutes,correction_note)
            values (
              ${session.propertyId}::uuid,${employee.id}::uuid,${input.workDate},
              ${clockInAt}, ${clockOutAt}, ${breakStartAt}, ${breakEndAt},
              ${Boolean(input.breakStart && input.breakEnd)},${input.breakMinutes},${input.correctionNote ?? null}
            )
            returning id, coalesce(clock_out_at, clock_in_at)::text as "doneAt"
          `;
      if (!timeEntry) return { missing: true as const };
      if (input.roomNumbers) {
        const rooms = await tx<Array<{ id: string }>>`select id from rooms where property_id=${session.propertyId}::uuid and number = any(${input.roomNumbers})`;
        const roomIds = rooms.map((room) => room.id);
        // Rooms no longer ticked stop counting for her; their clean/dirty status is left alone.
        // "Counting for this shift" uses the same rule as the Rooms Cleaned column.
        await tx`
          update housekeeping_records h set assignment_status='unassigned', housekeeper_employee_id=null, completed_at=null
          from time_entries te
          where te.id=${timeEntry.id}::uuid and ${tx.unsafe(roomsCleanedWhere("te"))}
            and not (h.room_id = any(${roomIds}::uuid[]))
        `;
        for (const roomId of roomIds) {
          // Already counted for this shift (e.g. cleaned after the Night Audit moved the date): leave it.
          const [counted] = await tx`
            select 1 from housekeeping_records h, time_entries te
            where te.id=${timeEntry.id}::uuid and h.room_id=${roomId}::uuid and ${tx.unsafe(roomsCleanedWhere("te"))}
          `;
          if (counted) continue;
          await tx`
            insert into housekeeping_records (property_id,room_id,housekeeper_employee_id,service_date,service_type,cleanliness_status,assignment_status,completed_at)
            values (${session.propertyId}::uuid,${roomId}::uuid,${employee.id}::uuid,${input.workDate}::date,'standard','clean','completed',${timeEntry.doneAt}::timestamptz)
            on conflict (room_id,service_date) do update set housekeeper_employee_id=excluded.housekeeper_employee_id, assignment_status='completed',
              completed_at=coalesce(housekeeping_records.completed_at, excluded.completed_at),
              cleanliness_status=case when ${input.workDate}::date < current_date then 'clean' else housekeeping_records.cleanliness_status end
          `;
        }
      }
      const [saved] = await listEntries(session.propertyId, { db: tx, id: timeEntry.id });
      return { saved };
    });
    if (!entry) return Response.json({ error: "Select an active employee from this property." }, { status: 404 });
    if ("missing" in entry) return Response.json({ error: "That time entry was not found. Reload and try again." }, { status: 404 });
    if ("overlap" in entry) return Response.json({ error: `This overlaps another shift of this employee (work date ${entry.overlap}). Change the times or edit that shift.` }, { status: 409 });
    return Response.json({ entry: entry.saved });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Delete a time entry entered by mistake. */
async function routeDELETE(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    const parsed = z.object({ id: z.string().uuid() }).safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Choose a time entry to delete." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Production database is unavailable." }, { status: 503 });
    const deleted = await productionSql()`delete from time_entries where id=${parsed.data.id}::uuid and property_id=${session.propertyId}::uuid returning id`;
    if (!deleted.length) return Response.json({ error: "Time entry not found." }, { status: 404 });
    return Response.json({ deleted: true });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const POST = withRequestContext(routePOST);
export const DELETE = withRequestContext(routeDELETE);
