import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { recordChange } from "@/server/realtime/change-events";
import { withRequestContext } from "@/server/db/request-context";

const querySchema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const updateSchema = z.object({
  serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  updates: z.array(z.object({
    roomNumber: z.string().trim().min(1),
    status: z.enum(["Unassigned", "Assigned", "Cleaning", "Clean", "Maintenance Issue"]),
    // Older clients can submit an empty selection when a room is unassigned.
    // Normalize it instead of rejecting the entire housekeeping batch.
    assignedHousekeeper: z.preprocess((value) => typeof value === "string" && !value.trim() ? null : value, z.string().trim().min(1).nullable().optional()),
    // A stayover the guest asked to skip today. Left out: unchanged.
    service: z.enum(["Do Not Disturb", "Service Refused"]).nullable().optional(),
    // 3.1: a clean room checked by a supervisor. Any other change clears it.
    inspected: z.boolean().optional(),
  })).min(1),
});

type RecordRow = { roomNumber: string; status: "Unassigned" | "Assigned" | "Cleaning" | "Clean" | "Maintenance Issue"; assignedHousekeeper: string | null; service: "Do Not Disturb" | "Service Refused" | null; inspected: boolean };

function recordState(status: RecordRow["status"]) {
  if (status === "Clean") return { cleanliness: "clean", assignment: "completed" };
  if (status === "Cleaning") return { cleanliness: "dirty", assignment: "in_progress" };
  if (status === "Assigned") return { cleanliness: "dirty", assignment: "assigned" };
  return { cleanliness: "dirty", assignment: "unassigned" };
}

class HousekeepingRequestError extends Error {}

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "housekeeping.manage");
    const date = querySchema.safeParse({ date: new URL(request.url).searchParams.get("date") });
    if (!date.success) return Response.json({ error: "A valid service date is required." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ records: [] });
    const records = await productionSql()<RecordRow[]>`
      select r.number as "roomNumber",
        case
          when r.cleanliness_status <> 'clean' and h.assignment_status = 'completed' then 'Unassigned'
          when r.cleanliness_status <> 'clean' and h.assignment_status is null then 'Unassigned'
          when h.assignment_status = 'completed' then 'Clean'
          when h.assignment_status = 'in_progress' then 'Cleaning'
          when h.assignment_status = 'assigned' then 'Assigned'
          else 'Unassigned'
        end as status,
        e.name as "assignedHousekeeper",
        case h.service_refusal when 'dnd' then 'Do Not Disturb' when 'refused' then 'Service Refused' end as service,
        (h.inspected_at is not null and h.assignment_status='completed' and r.cleanliness_status='clean') as inspected
      from housekeeping_records h
      join rooms r on r.id=h.room_id
      left join employees e on e.id=h.housekeeper_employee_id
      where h.property_id=${session.propertyId}::uuid and h.service_date=${date.data.date}
      union all
      -- Rooms still assigned when the Night Audit moved the business date keep
      -- their housekeeper, so marking them clean still counts for her.
      select r.number,
        case when h.assignment_status='in_progress' then 'Cleaning' else 'Assigned' end,
        e.name, null, false
      from housekeeping_records h
      join rooms r on r.id=h.room_id
      left join employees e on e.id=h.housekeeper_employee_id
      where h.property_id=${session.propertyId}::uuid and h.service_date=${date.data.date}::date - 1
        and h.assignment_status in ('assigned','in_progress') and h.housekeeper_employee_id is not null
        and r.cleanliness_status <> 'clean'
        and not exists (select 1 from housekeeping_records t where t.room_id=h.room_id and t.service_date=${date.data.date}::date)
    `;
    return Response.json({ records });
  } catch (error) { return propertyAccessResponse(error); }
}

async function routePUT(request: Request) {
  try {
    const session = await requirePropertySession(request, "housekeeping.manage");
    const parsed = updateSchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Housekeeping changes are invalid." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Production database is unavailable." }, { status: 503 });
    try {
    await productionSql().begin(async (tx) => {
      for (const update of parsed.data.updates) {
        const [room] = await tx<Array<{ id: string }>>`select id from rooms where property_id=${session.propertyId}::uuid and number=${update.roomNumber} limit 1`;
        if (!room) continue;
        let [employee] = update.assignedHousekeeper
          ? await tx<Array<{ id: string }>>`select id from employees where property_id=${session.propertyId}::uuid and lower(name)=lower(${update.assignedHousekeeper}) limit 1`
          : [];
        // Marked clean (or being cleaned) without a name: keep whoever the room
        // was assigned to today, or on the previous business day.
        if (!employee && (update.status === "Clean" || update.status === "Cleaning")) {
          [employee] = await tx<Array<{ id: string }>>`
            select housekeeper_employee_id as id from housekeeping_records
            where room_id=${room.id}::uuid and housekeeper_employee_id is not null
              and (service_date=${parsed.data.serviceDate}::date
                or (service_date=${parsed.data.serviceDate}::date - 1 and assignment_status in ('assigned','in_progress')))
            order by service_date desc limit 1
          `;
        }
        // Do Not Disturb / Service Refused: skip the room today. It is not
        // assigned or cleaned, and its cleanliness stays as it is.
        if (update.service) {
          await tx`
            insert into housekeeping_records (property_id,room_id,housekeeper_employee_id,service_date,service_type,cleanliness_status,assignment_status,service_refusal)
            select ${session.propertyId}::uuid,${room.id}::uuid,null,${parsed.data.serviceDate},'standard',r.cleanliness_status,'unassigned',${update.service === "Do Not Disturb" ? "dnd" : "refused"}
            from rooms r where r.id=${room.id}::uuid
            on conflict (room_id,service_date) do update set housekeeper_employee_id=null, assignment_status='unassigned', completed_at=null, service_refusal=excluded.service_refusal, inspected_at=null, inspected_by_auth_user_id=null
          `;
          continue;
        }
        if (update.inspected && update.status !== "Clean") throw new HousekeepingRequestError(`Room ${update.roomNumber} must be clean before it is inspected.`);
        const inspected = update.status === "Clean" && update.inspected === true;
        const state = recordState(update.status);
        await tx`
          insert into housekeeping_records (property_id,room_id,housekeeper_employee_id,service_date,service_type,cleanliness_status,assignment_status,completed_at,inspected_at,inspected_by_auth_user_id)
          values (${session.propertyId}::uuid,${room.id}::uuid,${employee?.id ?? null}::uuid,${parsed.data.serviceDate},'standard',${state.cleanliness},${state.assignment},${update.status === "Clean" ? new Date().toISOString() : null},${inspected ? new Date().toISOString() : null}::timestamptz,${inspected ? session.authUserId : null}::uuid)
          on conflict (room_id,service_date) do update set
            housekeeper_employee_id=excluded.housekeeper_employee_id,
            cleanliness_status=excluded.cleanliness_status,
            assignment_status=excluded.assignment_status,
            -- Any other change (assign, clean, clear) ends a Do Not Disturb.
            service_refusal=null,
            inspected_at=excluded.inspected_at,
            inspected_by_auth_user_id=excluded.inspected_by_auth_user_id,
            -- Marking an already-clean room clean again keeps its first cleaning time.
            completed_at=case when excluded.assignment_status='completed' and housekeeping_records.assignment_status='completed'
              then coalesce(housekeeping_records.completed_at, excluded.completed_at) else excluded.completed_at end
        `;
        await tx`update rooms set cleanliness_status=${state.cleanliness}, updated_at=now() where id=${room.id}::uuid`;
      }
    });
    } catch (error) {
      if (error instanceof HousekeepingRequestError) return Response.json({ error: error.message }, { status: 409 });
      throw error;
    }
    await recordChange({
      propertyId: session.propertyId,
      actorAuthUserId: session.authUserId,
      entityType: "settings",
      entityId: session.propertyId,
      action: "updated",
      entityVersion: Math.floor(Date.now() / 1000),
      payload: { source: "housekeeping" },
    });
    return GET(new Request(`${new URL(request.url).origin}${new URL(request.url).pathname}?date=${parsed.data.serviceDate}`, { headers: request.headers }));
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const PUT = withRequestContext(routePUT);
