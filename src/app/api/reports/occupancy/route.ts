import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { bookedOvernightRoomsSql, chargedNoShowRoomsSql, compRoomsSql, dayUseRoomsSoldSql, overnightRoomsSoldSql, rentableRoomsSql } from "@/server/reports/rooms-sold";

const querySchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/**
 * Occupancy is calculated from durable room assignments.  Cleanliness and
 * service status are current inventory values; they are intentionally not
 * presented as reconstructed historical housekeeping data.
 */
async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reports.view");
    const input = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!input.success || input.data.startDate > input.data.endDate) {
      return Response.json({ error: "Choose a valid report date range." }, { status: 400 });
    }
    if (!hasProductionDatabase()) {
      return Response.json({ error: "The production reporting database is unavailable." }, { status: 503 });
    }

    const [inventory] = await productionSql()<Array<{ totalRooms: number; rentableRooms: number; dirtyRooms: number }>>`
      select count(*)::int as "totalRooms",
        count(*) filter (where service_status='rentable')::int as "rentableRooms",
        count(*) filter (where cleanliness_status <> 'clean')::int as "dirtyRooms"
      from rooms where property_id=${session.propertyId}::uuid and active=true
    `;
    const daily = await productionSql()<Array<{ date: string; occupied: number; dayUse: number; noShows: number; comp: number; booked: number; arrivals: number; departures: number; cleaned: number; rentable: number }>>`
      select day::date::text as date,
        ${rentableRoomsSql(productionSql(), session.propertyId)} as rentable,
        ${overnightRoomsSoldSql(productionSql(), session.propertyId)} as occupied,
        ${dayUseRoomsSoldSql(productionSql(), session.propertyId)} as "dayUse",
        ${chargedNoShowRoomsSql(productionSql(), session.propertyId)} as "noShows",
        ${compRoomsSql(productionSql(), session.propertyId)} as comp,
        ${bookedOvernightRoomsSql(productionSql(), session.propertyId)} as booked,
        coalesce((select count(*) from reservations r
          where r.property_id=${session.propertyId}::uuid
            and r.arrival_date=day::date
            and r.status in ('reserved','checked_in','checked_out')),0)::int as arrivals,
        -- Rooms that checked out (or are due out) that day, and rooms housekeeping finished that day.
        coalesce((select count(*) from reservation_rooms rr join reservations r on r.id=rr.reservation_id
          where r.property_id=${session.propertyId}::uuid and rr.status in ('checked_in','checked_out','reserved')
            and r.status not in ('cancelled','no_show') and r.departure_date=day::date and r.arrival_date < day::date),0)::int as departures,
        coalesce((select count(*) from housekeeping_records h where h.property_id=${session.propertyId}::uuid and h.service_date=day::date and h.assignment_status='completed'),0)::int as cleaned
      from generate_series(${input.data.startDate}::date,${input.data.endDate}::date,'1 day'::interval) as days(day)
      order by day
    `;
    const totalRooms = inventory?.totalRooms ?? 0;
    const dirtyRooms = inventory?.dirtyRooms ?? 0;
    // Nights before the motel started on InnSeva have no rentable rooms to
    // measure: they are left out, so they do not pull the average down.
    const counted = daily.filter((record) => record.rentable > 0 || record.occupied > 0);
    const rows = counted.map((record) => ({
      id: record.date,
      date: record.date,
      occupied: record.occupied,
      arrival: record.arrivals,
      departures: record.departures,
      cleaned: record.cleaned,
      rentable: record.rentable,
      available: Math.max(0, record.rentable - Math.max(record.occupied, record.booked)),
      dayUse: record.dayUse,
      noShows: record.noShows,
      comp: record.comp,
      occupancyRate: record.rentable ? (record.occupied / record.rentable) * 100 : 0,
    })).reverse();
    const occupiedNights = counted.reduce((sum, record) => sum + record.occupied, 0);
    const rentableNights = counted.reduce((sum, record) => sum + record.rentable, 0);
    return Response.json({
      report: {
        metrics: [
          { label: "Dirty Now", value: dirtyRooms, format: "number" },
          { label: "Rooms Cleaned", value: counted.reduce((total, record) => total + record.cleaned, 0), format: "number" },
          { label: "Average Occupancy", value: rentableNights ? (occupiedNights / rentableNights) * 100 : 0, format: "percent" },
          { label: "Peak Occupied", value: daily.length ? Math.max(...daily.map((record) => record.occupied)) : 0, format: "number" },
          { label: "Total Inventory", value: totalRooms, format: "number" },
        ],
        columns: [
          { key: "date", label: "Date", format: "date" },
          { key: "occupied", label: "Occupied", format: "number", align: "right" },
          { key: "dayUse", label: "Day Use", format: "number", align: "right" },
          { key: "comp", label: "Comp Rooms", format: "number", align: "right" },
          { key: "noShows", label: "Charged No-shows", format: "number", align: "right" },
          { key: "arrival", label: "Scheduled Arrivals", format: "number", align: "right" },
          { key: "departures", label: "Departures", format: "number", align: "right" },
          { key: "cleaned", label: "Rooms Cleaned", format: "number", align: "right" },
          { key: "rentable", label: "Rentable Rooms", format: "number", align: "right" },
          { key: "available", label: "Available to Sell", format: "number", align: "right" },
          { key: "occupancyRate", label: "Occupancy (Rentable)", format: "percent", align: "right" },
        ],
        rows,
        note: "Industry rules (USALI / STR): Occupied = paid overnight rooms in house (checked in or checked out, room rent above $0); occupancy = occupied ÷ rentable rooms that night (rooms out of order that night are not rentable), and Average Occupancy = all occupied nights ÷ all rentable nights. Nights before the motel started on InnSeva are left out. Rooms Cleaned = housekeeping tasks marked done that day, by anyone; Housekeeper Productivity counts only rooms done on days the housekeeper clocked in. Day use, comp rooms and charged no-shows are shown on their own and are not occupied rooms. Bookings that have not arrived are not counted. Available to Sell subtracts every booked room, arrived or not. A guest who checked out early is not counted on the nights after.",
      },
    });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
