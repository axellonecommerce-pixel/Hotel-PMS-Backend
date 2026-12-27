import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { addReviewedBooking, announceImport, lockImportLog, readImportLog, saveImportEntry } from "@/server/email-import/import-booking";
import { withRequestContext } from "@/server/db/request-context";

type Db = Parameters<typeof readImportLog>[0];
type Entry = Awaited<ReturnType<typeof readImportLog>>[number];
const ACTIVE = ["reserved", "checked_in"];

/**
 * The log, with the current state of each booking an email to review is
 * about, so the card can offer to cancel it and warn before Done.
 */
async function importLog(db: Db, propertyId: string) {
  const entries = await readImportLog(db, propertyId);
  const ids = [...new Set(entries.filter((entry) => entry.status === "review" && entry.reservationId).map((entry) => entry.reservationId!))];
  if (!ids.length) return entries;
  const reservations = await db<Array<{ id: string; status: string; version: number; confirmationNumber: string }>>`
    select id, status, version, confirmation_number as "confirmationNumber" from reservations
    where property_id=${propertyId}::uuid and id in ${db(ids)}
  `;
  return entries.map((entry) => {
    const reservation = entry.status === "review" ? reservations.find((item) => item.id === entry.reservationId) : undefined;
    return reservation ? { ...entry, reservationStatus: reservation.status, reservationVersion: reservation.version, confirmationNumber: entry.confirmationNumber ?? reservation.confirmationNumber } : entry;
  });
}

/** A cancellation email whose booking was never cancelled here. */
const stillActiveCancellation = (entry: Entry & { reservationStatus?: string }) =>
  entry.kind === "cancelled" && Boolean(entry.reservationStatus && ACTIVE.includes(entry.reservationStatus));

/** Settings › Online Bookings: imported booking emails and those that need review. */
async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    if (!hasProductionDatabase()) return Response.json({ entries: [] });
    return Response.json({ entries: await importLog(productionSql(), session.propertyId) });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

// anyway: staff saw the warning that the booking is still active and chose Done.
const resolveSchema = z.object({ messageId: z.string().min(1), anyway: z.boolean().optional() });

/** Staff dealt with an email in Needs review. */
async function routePATCH(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    const parsed = resolveSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !hasProductionDatabase()) return Response.json({ error: "Choose an email to mark as done." }, { status: 400 });
    const result = await productionSql().begin(async (tx) => {
      await lockImportLog(tx, session.propertyId);
      const log = await importLog(tx, session.propertyId);
      const entry = log.find((item) => item.messageId === parsed.data.messageId);
      if (entry?.status === "review" && stillActiveCancellation(entry) && !parsed.data.anyway) {
        return { stillActive: true as const, entries: log, confirmationNumber: entry.confirmationNumber };
      }
      if (entry?.status === "review") {
        const { reservationStatus: _status, reservationVersion: _version, ...stored } = entry as typeof entry & { reservationStatus?: string; reservationVersion?: number };
        await saveImportEntry(tx, session.propertyId, { ...stored, status: "resolved" });
      }
      return { entries: await importLog(tx, session.propertyId) };
    });
    if ("stillActive" in result) {
      return Response.json({
        error: `Reservation ${result.confirmationNumber ?? ""} is still active, but this email cancels it. Cancel the reservation first, or mark this done anyway.`.replace("  ", " "),
        stillActive: true,
        entries: result.entries,
      }, { status: 409 });
    }
    return Response.json({ entries: result.entries });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

const addSchema = z.object({
  messageId: z.string().min(1),
  roomTotalCents: z.number().int().positive().max(100_000_000).optional(),
  paymentStatus: z.enum(["Guest Pays Hotel", "Paid Online", "Virtual Card Pending"]).optional(),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
});

/** Add a booking from review to Arrivals with every detail from its email (and what staff filled in). */
async function routePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    const parsed = addSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !hasProductionDatabase()) return Response.json({ error: "Choose a booking to add." }, { status: 400 });
    const { messageId, ...corrections } = parsed.data;
    const result = await addReviewedBooking(productionSql(), session.propertyId, messageId, corrections);
    if (result.error) return Response.json(result, { status: 409 });
    await announceImport(productionSql(), session.propertyId, { status: "imported", message: "", reservationId: result.reservationId });
    return Response.json(result);
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const POST = withRequestContext(routePOST);
export const PATCH = withRequestContext(routePATCH);
