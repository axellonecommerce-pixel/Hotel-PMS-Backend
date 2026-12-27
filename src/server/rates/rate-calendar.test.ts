import { describe, expect, test } from "bun:test";
import { rateCalendarRestriction, soldOutReason } from "./rate-calendar";

const night = (date: string, patch: Partial<{ rooms: number; outOfOrder: number; sold: number; sellLimit: number | null; available: number }> = {}) =>
  ({ date, rooms: 5, outOfOrder: 0, sold: 0, sellLimit: null, available: 5, ...patch });

describe("2.3: why a room type has nothing to sell", () => {
  test("rooms left: no reason", () => {
    expect(soldOutReason([night("2026-12-30"), night("2026-12-31", { sold: 4, available: 1 })])).toBeNull();
  });
  test("one full night is named", () => {
    expect(soldOutReason([night("2026-12-30"), night("2026-12-31", { sold: 5, available: 0 })])).toBe("Sold out on Dec 31.");
  });
  test("several full nights", () => {
    expect(soldOutReason([night("2026-12-30", { sold: 5, available: 0 }), night("2026-12-31", { sold: 5, available: 0 })])).toBe("Sold out on Dec 30 (and 1 more night).");
  });
  test("the rooms-to-sell cap", () => {
    expect(soldOutReason([night("2026-12-31", { sold: 2, sellLimit: 2, available: 0 })])).toBe("Rooms-to-sell limit reached on Dec 31.");
  });
  test("every room out of order", () => {
    expect(soldOutReason([night("2026-12-31", { outOfOrder: 5, available: 0 })])).toBe("Every room of this type is out of order.");
  });
  test("closed dates and minimum stays read as short dates", () => {
    expect(rateCalendarRestriction(new Map([["2026-12-31", { stayDate: "2026-12-31", rateCents: null, minStay: null, closed: true }]]), "2026-12-30", 2)).toBe("Closed to bookings on Dec 31.");
    expect(rateCalendarRestriction(new Map([["2026-12-30", { stayDate: "2026-12-30", rateCents: null, minStay: 3, closed: false }]]), "2026-12-30", 2)).toBe("Minimum stay 3 nights for arrivals on Dec 30.");
  });
  test("2.1: Closed to Arrival, Closed to Departure and maximum stay", () => {
    const day = (stayDate: string, patch: Record<string, unknown>) => [stayDate, { stayDate, rateCents: null, minStay: null, closed: false, ...patch }] as const;
    expect(rateCalendarRestriction(new Map([day("2026-12-31", { closedToArrival: true })]), "2026-12-31", 1)).toBe("Closed to arrival on Dec 31.");
    // Closed to arrival does not stop a stay that only passes through.
    expect(rateCalendarRestriction(new Map([day("2026-12-31", { closedToArrival: true })]), "2026-12-30", 3)).toBeNull();
    expect(rateCalendarRestriction(new Map([day("2027-01-01", { closedToDeparture: true })]), "2026-12-30", 2)).toBe("Closed to departure on Jan 1.");
    expect(rateCalendarRestriction(new Map([day("2027-01-01", { closedToDeparture: true })]), "2026-12-30", 3)).toBeNull();
    expect(rateCalendarRestriction(new Map([day("2026-12-30", { maxStay: 3 })]), "2026-12-30", 4)).toBe("Maximum stay 3 nights for arrivals on Dec 30.");
    expect(rateCalendarRestriction(new Map([day("2026-12-30", { maxStay: 3 })]), "2026-12-30", 3)).toBeNull();
  });
});
