import { z } from "zod";

import { roomInventory } from "@/server/rates/inventory";
import { addDays, RATE_CALENDAR_DAY_COLUMNS, rateCalendarRestriction, soldOutReason, type RateCalendarDay } from "@/server/rates/rate-calendar";
import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { calculateAvailabilityRateCents } from "@/domain/rules/availability";
import { withRequestContext } from "@/server/db/request-context";
import { occupiedUntilSql } from "@/server/reservations/occupied-until";

const querySchema = z.object({
  checkIn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  checkout: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rateCode: z.string().trim().optional(),
  adults: z.coerce.number().int().positive().default(1),
  children: z.coerce.number().int().nonnegative().default(0),
});

type StoredRoomType = {
  id: string;
  name: string;
  shortLabel?: string;
  baseRateCents?: number;
  active?: boolean;
};
type StoredRateCode = {
  name: string;
  active?: boolean;
  rateAdjustmentPercent?: number;
  isAvailabilityDefault?: boolean;
  roomTypeRates?: Record<string, {
    nightlyRateCents?: number;
    additionalAdultCents?: number;
    childCents?: number;
  }>;
};
type StoredSettings = {
  roomTypes?: StoredRoomType[];
  rooms?: Array<{ number: string; roomTypeId: string }>;
  rateCodes?: StoredRateCode[];
  tax?: { percentage?: number };
};

function settingsValue(value: StoredSettings | string | undefined) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as StoredSettings; }
  catch { return undefined; }
}

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    // Equal dates are a day-use (zero-night) stay.
    if (!parsed.success || parsed.data.checkout < parsed.data.checkIn) {
      return Response.json({ error: "Enter a valid check-in and check-out date." }, { status: 400 });
    }
    if (!hasProductionDatabase()) return Response.json({ error: "Production availability is unavailable." }, { status: 503 });

    const [settingsRecord] = await productionSql()<Array<{ value: StoredSettings | string }>>`
      select value from property_settings
      where property_id=${session.propertyId}::uuid and key='application_settings'
      limit 1
    `;
    const settings = settingsValue(settingsRecord?.value) ?? {};
    const roomTypes = (settings.roomTypes ?? []).filter((roomType) => roomType.active !== false);
    const activeRateCodes = (settings.rateCodes ?? []).filter((rateCode) => rateCode.active !== false);
    const selectedRateCode = parsed.data.rateCode
      ? activeRateCodes.find((rateCode) => rateCode.name === parsed.data.rateCode)
      : activeRateCodes.find((rateCode) => rateCode.isAvailabilityDefault)
        // An exemption code is never the silent default: it prices rooms at $0.
        ?? activeRateCodes.find((rateCode) => !/rate (exception|exemption)/i.test(rateCode.name))
        ?? activeRateCodes[0];
    if (parsed.data.rateCode && !selectedRateCode) return Response.json({ error: "Select an active rate code." }, { status: 409 });

    // A day-use stay occupies its arrival date, so overlap checks treat it as
    // ending the next morning, and existing day-use stays likewise.
    const dayUse = parsed.data.checkout === parsed.data.checkIn;
    const occupiedUntil = dayUse ? addDays(parsed.data.checkIn, 1) : parsed.data.checkout;
    const availableRoomsQuery = productionSql()<Array<{ number: string; roomTypeName: string }>>`
      select r.number,rt.name as "roomTypeName"
      from rooms r
      join room_types rt on rt.id=r.room_type_id
      where r.property_id=${session.propertyId}::uuid
        and r.active=true and r.service_status='rentable'
        and not exists (
          select 1 from reservation_rooms rr
          join reservations rs on rs.id=rr.reservation_id
          where rr.room_id=r.id and rr.status in ('reserved','checked_in')
            and rs.status in ('reserved','checked_in')
            and rs.arrival_date < ${occupiedUntil}::date
            and ${productionSql().unsafe(occupiedUntilSql("rs"))} > ${parsed.data.checkIn}::date
        )
        and not exists (
          select 1 from maintenance_orders mo
          where mo.room_id=r.id and mo.rentable=false and mo.status not in ('completed','resolved','cancelled')
            and mo.block_from < ${occupiedUntil}::date
            and mo.block_to >= ${parsed.data.checkIn}::date
        )
      order by r.number
    `;
    // Unassigned bookings hold room-type inventory without a specific room.
    const unassignedQuery = productionSql()<Array<{ settingsId: string | null; roomTypeName: string; count: number }>>`
      select rt.settings_id as "settingsId",rt.name as "roomTypeName",count(*)::int as count
      from reservation_rooms rr
      join reservations rs on rs.id=rr.reservation_id
      join room_types rt on rt.id=rr.room_type_id
      where rr.property_id=${session.propertyId}::uuid and rr.room_id is null
        and rr.status in ('reserved','checked_in') and rs.status in ('reserved','checked_in')
        and rs.arrival_date < ${occupiedUntil}::date and ${productionSql().unsafe(occupiedUntilSql("rs"))} > ${parsed.data.checkIn}::date
      group by rt.settings_id,rt.name
    `;
    // Rate calendar: dated rates, closed dates and minimum stays for these nights.
    // Through the checkout date too, for Closed to Departure.
    const calendarRowsQuery = productionSql()<Array<RateCalendarDay & { roomTypeId: string }>>`
      select room_type_id as "roomTypeId", ${productionSql().unsafe(RATE_CALENDAR_DAY_COLUMNS)}
      from rate_calendar where property_id=${session.propertyId}::uuid and stay_date >= ${parsed.data.checkIn}::date and stay_date <= ${occupiedUntil}::date
    `;
    // Rooms-to-sell caps from the Rate Calendar limit each night's count.
    const inventoryQuery = roomInventory(productionSql(), session.propertyId, parsed.data.checkIn, addDays(occupiedUntil, -1));
    // These reads do not depend on each other: run them together.
    const [availableRooms, unassigned, calendarRows, inventory] = await Promise.all([availableRoomsQuery, unassignedQuery, calendarRowsQuery, inventoryQuery]);
    // Smoking/non-smoking variants share a database type name, so assign
    // rooms to a variant by the room's configured Settings type, and count
    // each unassigned booking against only one variant.
    const configuredTypeByRoom = new Map((settings.rooms ?? []).map((room) => [room.number, room.roomTypeId]));
    // Keyed by the Settings type the booking's room type stands for; older
    // rows not linked yet fall back to the type name.
    const linkedTypeIds = new Set(roomTypes.map((roomType) => roomType.id));
    const unassignedLeft = new Map<string, number>();
    for (const item of unassigned) {
      const key = item.settingsId && linkedTypeIds.has(item.settingsId) ? item.settingsId : item.roomTypeName;
      unassignedLeft.set(key, (unassignedLeft.get(key) ?? 0) + item.count);
    }
    const nights = Math.round((new Date(`${parsed.data.checkout}T12:00:00Z`).getTime() - new Date(`${parsed.data.checkIn}T12:00:00Z`).getTime()) / 86_400_000);
    const taxPercentage = Math.max(0, settings.tax?.percentage ?? 0);
    // Rate calendar: a dated rate replaces the rate plan's price for that
    // night (except on exemption codes, which stay $0), and closed dates or a
    // minimum stay restrict the room type.
    const pricedNights = Math.max(1, nights);
    const exemptionRate = /rate (exception|exemption)/i.test(selectedRateCode?.name ?? "");
    return Response.json({
      checkIn: parsed.data.checkIn,
      checkout: parsed.data.checkout,
      nights,
      rateCode: selectedRateCode?.name ?? null,
      roomTypes: roomTypes.map((roomType) => {
        const planRateCents = calculateAvailabilityRateCents(roomType, selectedRateCode, parsed.data.adults, parsed.data.children);
        const days = new Map(calendarRows.filter((row) => row.roomTypeId === roomType.id).map((row) => [row.stayDate, row]));
        const nightlyRatesCents = Array.from({ length: pricedNights }, (_, night) => {
          const override = days.get(addDays(parsed.data.checkIn, night))?.rateCents;
          return override != null && !exemptionRate ? override : planRateCents;
        });
        const roomRentCents = nightlyRatesCents.reduce((total, rate) => total + rate, 0);
        const rateCents = Math.round(roomRentCents / pricedNights);
        const restriction = rateCalendarRestriction(days, parsed.data.checkIn, nights);
        const taxCents = Math.round(roomRentCents * taxPercentage / 100);
        const availableRoomNumbers = availableRooms
          .filter((room) => configuredTypeByRoom.has(room.number) ? configuredTypeByRoom.get(room.number) === roomType.id : room.roomTypeName === roomType.name)
          .map((room) => room.number);
        const ownHere = Math.min(availableRoomNumbers.length, unassignedLeft.get(roomType.id) ?? 0);
        unassignedLeft.set(roomType.id, (unassignedLeft.get(roomType.id) ?? 0) - ownHere);
        const byName = Math.min(availableRoomNumbers.length - ownHere, unassignedLeft.get(roomType.name) ?? 0);
        unassignedLeft.set(roomType.name, (unassignedLeft.get(roomType.name) ?? 0) - byName);
        const unassignedHere = ownHere + byName;
        const sellable = Math.min(...[...(inventory.get(roomType.id)?.values() ?? [])].map((day) => day.available), Number.POSITIVE_INFINITY);
        const roomCount = Math.max(0, Math.min(availableRoomNumbers.length - unassignedHere, sellable));
        // Why none are left: a sold-out night, the rooms-to-sell cap, or every room out of order.
        const nightStock = [...(inventory.get(roomType.id)?.entries() ?? [])].map(([date, day]) => ({ date, ...day })).sort((left, right) => left.date.localeCompare(right.date));
        const unavailable = roomCount > 0 || restriction ? null : soldOutReason(nightStock) ?? "No room of this type is free for these dates.";
        return {
          roomTypeId: roomType.id,
          name: roomType.name,
          shortLabel: roomType.shortLabel || roomType.name.slice(0, 4).toUpperCase(),
          availableRoomNumbers,
          roomCount,
          unavailable,
          nightlyRateCents: rateCents,
          nightlyRatesCents,
          restriction,
          roomRentCents,
          taxCents,
          totalCents: roomRentCents + taxCents,
        };
      }),
    });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
