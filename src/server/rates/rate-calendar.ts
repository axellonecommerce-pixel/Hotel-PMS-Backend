import type { Sql, TransactionSql } from "postgres";

type Db = Sql | TransactionSql<Record<string, never>>;

export type RateCalendarDay = { stayDate: string; rateCents: number | null; minStay: number | null; closed: boolean; closedToArrival?: boolean; closedToDeparture?: boolean; maxStay?: number | null };

/** The rate_calendar columns as a RateCalendarDay (shared by every reader). */
export const RATE_CALENDAR_DAY_COLUMNS = `stay_date::text as "stayDate", rate_cents as "rateCents", min_stay as "minStay", closed,
  closed_to_arrival as "closedToArrival", closed_to_departure as "closedToDeparture", max_stay as "maxStay"`;

export function addDays(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** "Dec 31" for 2026-12-31: how staff read a date in a message. */
export function shortDate(date: string) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** Calendar entries for one Settings room type from start through endInclusive (the checkout date, for Closed to Departure). */
export async function rateCalendarDays(db: Db, propertyId: string, roomTypeId: string, start: string, endInclusive: string) {
  const rows = await db<RateCalendarDay[]>`
    select ${db.unsafe(RATE_CALENDAR_DAY_COLUMNS)}
    from rate_calendar
    where property_id=${propertyId}::uuid and room_type_id=${roomTypeId}
      and stay_date >= ${start}::date and stay_date <= ${endInclusive}::date
  `;
  return new Map(rows.map((row) => [row.stayDate, row]));
}

/**
 * HotelKey-style restrictions: a stay cannot include a closed night, cannot
 * arrive on a Closed to Arrival date or check out on a Closed to Departure
 * date, and its length must be within the minimum and maximum stay set for
 * the arrival date. A day-use stay (zero nights) is checked for a closed date
 * and Closed to Arrival only.
 */
export function rateCalendarRestriction(days: Map<string, RateCalendarDay>, checkIn: string, nights: number) {
  const span = Math.max(1, nights);
  for (let night = 0; night < span; night += 1) {
    const date = addDays(checkIn, night);
    if (days.get(date)?.closed) return `Closed to bookings on ${shortDate(date)}.`;
  }
  if (days.get(checkIn)?.closedToArrival) return `Closed to arrival on ${shortDate(checkIn)}.`;
  const checkout = addDays(checkIn, nights);
  if (nights > 0 && days.get(checkout)?.closedToDeparture) return `Closed to departure on ${shortDate(checkout)}.`;
  const minStay = days.get(checkIn)?.minStay;
  if (nights > 0 && minStay && nights < minStay) return `Minimum stay ${minStay} nights for arrivals on ${shortDate(checkIn)}.`;
  const maxStay = days.get(checkIn)?.maxStay;
  if (maxStay && nights > maxStay) return `Maximum stay ${maxStay} night${maxStay === 1 ? "" : "s"} for arrivals on ${shortDate(checkIn)}.`;
  return null;
}

/**
 * Why a room type has no room to sell for a stay, from its nightly inventory:
 * every room out of order, the rooms-to-sell cap reached, or sold out on a
 * night. Null when it has rooms (or the reason is a closed date or minimum
 * stay, which rateCalendarRestriction gives).
 */
export function soldOutReason(nights: Array<{ date: string; rooms: number; outOfOrder: number; sold: number; sellLimit: number | null; available: number }>) {
  const full = nights.filter((night) => night.available <= 0);
  if (!full.length) return null;
  if (full.every((night) => night.rooms > 0 && night.outOfOrder >= night.rooms)) return "Every room of this type is out of order.";
  const first = full[0];
  const capped = first.sellLimit !== null && first.sold >= first.sellLimit && first.sold < first.rooms - first.outOfOrder;
  const when = full.length === 1 ? shortDate(first.date) : `${shortDate(first.date)} (and ${full.length - 1} more night${full.length === 2 ? "" : "s"})`;
  return capped ? `Rooms-to-sell limit reached on ${when}.` : `Sold out on ${when}.`;
}
