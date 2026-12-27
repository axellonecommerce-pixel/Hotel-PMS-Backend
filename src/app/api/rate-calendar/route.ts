import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { productionSql } from "@/server/db/production";
import { roomInventory } from "@/server/rates/inventory";
import { addDays } from "@/server/rates/rate-calendar";
import { recordChange } from "@/server/realtime/change-events";
import { withRequestContext } from "@/server/db/request-context";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rangeSchema = z.object({ startDate: date, endDate: date });
const updateSchema = z.object({
  roomTypeIds: z.array(z.string().trim().min(1)).max(50).default([]),
  // Bulk prices: a separate nightly rate (or null to clear) per room type.
  ratesByRoomType: z.record(z.string(), z.number().int().nonnegative().nullable()).optional(),
  // Rooms to sell per night (null removes the cap).
  sellLimit: z.number().int().min(0).max(500).nullable().optional(),
  startDate: date,
  endDate: date,
  // 0 = Sunday … 6 = Saturday. Empty means every day.
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
  // undefined leaves a field unchanged; null clears it.
  rateCents: z.number().int().nonnegative().nullable().optional(),
  minStay: z.number().int().min(1).max(60).nullable().optional(),
  closed: z.boolean().optional(),
  closedToArrival: z.boolean().optional(),
  closedToDeparture: z.boolean().optional(),
  maxStay: z.number().int().min(1).max(365).nullable().optional(),
});

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    const parsed = rangeSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success || parsed.data.startDate > parsed.data.endDate) return Response.json({ error: "Choose a valid date range." }, { status: 400 });
    const daysQuery = productionSql()<Array<{ roomTypeId: string; stayDate: string; rateCents: number | null; minStay: number | null; closed: boolean; sellLimit: number | null; closedToArrival: boolean; closedToDeparture: boolean; maxStay: number | null }>>`
      select room_type_id as "roomTypeId", stay_date::text as "stayDate", rate_cents as "rateCents", min_stay as "minStay", closed, sell_limit as "sellLimit",
        closed_to_arrival as "closedToArrival", closed_to_departure as "closedToDeparture", max_stay as "maxStay"
      from rate_calendar
      where property_id=${session.propertyId}::uuid and stay_date between ${parsed.data.startDate}::date and ${parsed.data.endDate}::date
      order by stay_date, room_type_id
    `;
    // Room rent on the books each night (booked, in house or stayed), for ADR:
    // paid rooms only, so a $0 comp or exemption does not pull the average down.
    const nightsQuery = productionSql()<Array<{ stayDate: string; roomRentCents: number; paidRooms: number }>>`
      select nr.stay_date::text as "stayDate", sum(nr.final_rate_cents)::int as "roomRentCents", count(*)::int as "paidRooms"
      from nightly_rates nr
      join reservation_rooms rr on rr.id=nr.reservation_room_id
      join reservations r on r.id=rr.reservation_id
      where nr.property_id=${session.propertyId}::uuid and nr.stay_date between ${parsed.data.startDate}::date and ${parsed.data.endDate}::date
        and r.status in ('reserved','checked_in','checked_out') and rr.status in ('reserved','checked_in','checked_out')
        and nr.final_rate_cents > 0
      group by nr.stay_date
    `;
    // The reads together, not one after the other.
    const [days, inventory, nights] = await Promise.all([daysQuery, roomInventory(productionSql(), session.propertyId, parsed.data.startDate, parsed.data.endDate), nightsQuery]);
    return Response.json({
      days,
      nights,
      inventory: [...inventory.entries()].flatMap(([roomTypeId, byDate]) => [...byDate.entries()].map(([stayDate, day]) => ({ roomTypeId, stayDate, ...day }))),
    });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

async function routePUT(request: Request) {
  try {
    const session = await requirePropertySession(request, "rates.manage");
    const parsed = updateSchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Choose room types, dates, and a rate or restriction to set." }, { status: 400 });
    const input = parsed.data;
    if (input.startDate > input.endDate) return Response.json({ error: "The end date must be on or after the start date." }, { status: 400 });
    const perTypeRates = input.ratesByRoomType ? Object.entries(input.ratesByRoomType) : [];
    const roomTypeIds = perTypeRates.length ? perTypeRates.map(([id]) => id) : input.roomTypeIds;
    if (!roomTypeIds.length) return Response.json({ error: "Choose at least one room type." }, { status: 400 });
    if (input.rateCents === undefined && input.minStay === undefined && input.closed === undefined && input.sellLimit === undefined
      && input.closedToArrival === undefined && input.closedToDeparture === undefined && input.maxStay === undefined && !perTypeRates.length) {
      return Response.json({ error: "Set a rate, a minimum stay, or open/close the dates." }, { status: 400 });
    }
    const dates: string[] = [];
    for (let day = input.startDate; day <= input.endDate; day = addDays(day, 1)) {
      if (!input.weekdays.length || input.weekdays.includes(new Date(`${day}T12:00:00Z`).getUTCDay())) dates.push(day);
      if (dates.length > 400) return Response.json({ error: "Update at most 400 days at a time." }, { status: 400 });
    }
    if (!dates.length) return Response.json({ error: "No dates in that range match the selected weekdays." }, { status: 400 });
    const rows = roomTypeIds.flatMap((roomTypeId) => dates.map((stayDate) => ({
      room_type_id: roomTypeId, stay_date: stayDate,
      rate_cents: perTypeRates.length ? input.ratesByRoomType![roomTypeId] : input.rateCents ?? null,
    })));
    const setRate = input.rateCents !== undefined || perTypeRates.length > 0;
    const setSellLimit = input.sellLimit !== undefined;
    const setMinStay = input.minStay !== undefined;
    const setClosed = input.closed !== undefined;
    const setCta = input.closedToArrival !== undefined;
    const setCtd = input.closedToDeparture !== undefined;
    const setMaxStay = input.maxStay !== undefined;
    const minStayValue = setMinStay ? input.minStay ?? null : undefined;
    const maxStayValue = setMaxStay ? input.maxStay ?? null : undefined;
    if (minStayValue && maxStayValue && maxStayValue < minStayValue) return Response.json({ error: "The maximum stay must not be shorter than the minimum stay." }, { status: 400 });
    await productionSql().begin(async (tx) => {
      await tx`
        insert into rate_calendar (property_id, room_type_id, stay_date, rate_cents, min_stay, closed, sell_limit, closed_to_arrival, closed_to_departure, max_stay)
        select ${session.propertyId}::uuid, x.room_type_id, x.stay_date::date,
          case when ${setRate} then x.rate_cents else null end, ${setMinStay ? input.minStay ?? null : null}::int, ${input.closed ?? false},
          ${setSellLimit ? input.sellLimit ?? null : null}::int, ${input.closedToArrival ?? false}, ${input.closedToDeparture ?? false},
          ${setMaxStay ? input.maxStay ?? null : null}::int
        from jsonb_to_recordset(${tx.json(rows)}) as x(room_type_id text, stay_date text, rate_cents int)
        on conflict (property_id, room_type_id, stay_date) do update set
          rate_cents = case when ${setRate} then excluded.rate_cents else rate_calendar.rate_cents end,
          min_stay = case when ${setMinStay} then excluded.min_stay else rate_calendar.min_stay end,
          closed = case when ${setClosed} then excluded.closed else rate_calendar.closed end,
          sell_limit = case when ${setSellLimit} then excluded.sell_limit else rate_calendar.sell_limit end,
          closed_to_arrival = case when ${setCta} then excluded.closed_to_arrival else rate_calendar.closed_to_arrival end,
          closed_to_departure = case when ${setCtd} then excluded.closed_to_departure else rate_calendar.closed_to_departure end,
          max_stay = case when ${setMaxStay} then excluded.max_stay else rate_calendar.max_stay end,
          updated_at = now()
      `;
      // A day with no override, restriction, or closure is the same as no row.
      await tx`delete from rate_calendar where property_id=${session.propertyId}::uuid and rate_cents is null and min_stay is null and closed=false and sell_limit is null
        and closed_to_arrival=false and closed_to_departure=false and max_stay is null`;
    });
    await recordChange({ propertyId: session.propertyId, actorAuthUserId: session.authUserId, entityType: "settings", entityId: session.propertyId, action: "updated", entityVersion: Math.floor(Date.now() / 1000), payload: { source: "rate-calendar" } });
    return Response.json({ updatedDays: rows.length });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const PUT = withRequestContext(routePUT);
