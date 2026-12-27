import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { productionSql } from "@/server/db/production";
import { allocateProductionDocumentNumber } from "@/server/finance/production-finance";
import { logReservationActivity } from "@/server/activity/reservation-activity";
import { isUserMessage } from "@/server/http/errors";
import { withIdempotency } from "@/server/http/idempotency";
import { withRequestContext } from "@/server/db/request-context";

const createSchema = z.object({ name: z.string().trim().min(1).max(120).optional() });
const deleteSchema = z.object({ folioId: z.string().uuid() });
const moveRoomChargesSchema = z.object({
  folioId: z.string().uuid(),
  reservationRoomId: z.string().uuid(),
});
const markSentSchema = z.object({
  action: z.literal("send"),
  folioId: z.string().uuid(),
});

function routeParams(context: { params: Promise<{ reservationId: string }> }) {
  return context.params.then(({ reservationId }) => reservationId);
}

async function routeGET(request: Request, context: { params: Promise<{ reservationId: string }> }) {
  try {
    const session = await requirePropertySession(request, "folios.manage");
    const reservationId = await routeParams(context);
    if (!z.string().uuid().safeParse(reservationId).success) return Response.json({ error: "A valid reservation is required." }, { status: 400 });
    const folios = await productionSql()<Array<{ id: string; number: string; name: string; reservationRoomId: string | null; sentAt: string | null; routedRoomIds: string[] }>>`
      select id,number,name,reservation_room_id as "reservationRoomId",sent_at::text as "sentAt",
        (select coalesce(array_agg(rr.id::text), '{}') from reservation_rooms rr where rr.room_charge_folio_id=folios.id) as "routedRoomIds"
      from folios
      where property_id=${session.propertyId}::uuid and reservation_id=${reservationId}::uuid and status <> 'closed'
      order by reservation_room_id nulls last,created_at
    `;
    return Response.json({ folios });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

async function handlePOST(request: Request, context: { params: Promise<{ reservationId: string }> }) {
  try {
    const session = await requirePropertySession(request, "folios.manage");
    const reservationId = await routeParams(context);
    if (!z.string().uuid().safeParse(reservationId).success) return Response.json({ error: "A valid reservation is required." }, { status: 400 });
    const parsed = createSchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Folio details are invalid." }, { status: 400 });
    const folio = await productionSql().begin(async (tx) => {
      const [reservation] = await tx<Array<{ id: string; status: string }>>`
        select id,status from reservations
        where id=${reservationId}::uuid and property_id=${session.propertyId}::uuid
        for update
      `;
      if (!reservation) throw new Error("Reservation not found.");
      if (!["reserved", "checked_in"].includes(reservation.status)) throw new Error("A folio cannot be added to this reservation.");
      const [{ count }] = await tx<Array<{ count: number }>>`
        select count(*)::int as count from folios
        where property_id=${session.propertyId}::uuid and reservation_id=${reservation.id}::uuid and reservation_room_id is null
      `;
      const number = await allocateProductionDocumentNumber(tx, session.propertyId);
      const name = parsed.data.name ?? `Extra Charges Folio ${count + 1}`;
      const [created] = await tx<Array<{ id: string; number: string; name: string }>>`
        insert into folios (property_id,reservation_id,reservation_room_id,number,name,status)
        values (${session.propertyId}::uuid,${reservation.id}::uuid,null,${number},${name},'open')
        returning id,number,name
      `;
      await logReservationActivity(tx, session, reservation.id, "Folio", `Folio added · ${created.number} ${created.name}`);
      return created;
    });
    return Response.json({ folio }, { status: 201 });
  } catch (error) {
    if (isUserMessage(error, /Reservation|folio/i)) return Response.json({ error: error.message }, { status: 409 });
    return propertyAccessResponse(error);
  }
}

async function routeDELETE(request: Request, context: { params: Promise<{ reservationId: string }> }) {
  try {
    const session = await requirePropertySession(request, "folios.manage");
    const reservationId = await routeParams(context);
    const parsed = deleteSchema.safeParse(await request.json());
    if (!z.string().uuid().safeParse(reservationId).success || !parsed.success) return Response.json({ error: "A valid folio is required." }, { status: 400 });
    const deleted = await productionSql().begin(async (tx) => {
      const [folio] = await tx<Array<{ id: string; reservationRoomId: string | null }>>`
        select id,reservation_room_id as "reservationRoomId" from folios
        where id=${parsed.data.folioId}::uuid and reservation_id=${reservationId}::uuid and property_id=${session.propertyId}::uuid and status='open'
        for update
      `;
      if (!folio) throw new Error("Folio not found.");
      if (folio.reservationRoomId) throw new Error("The room and tax folio cannot be deleted.");
      const [activity] = await tx<Array<{ chargeCount: number; paymentCount: number }>>`
        select
          (select count(*)::int from charges where folio_id=${folio.id}::uuid) as "chargeCount",
          (select count(*)::int from payment_allocations where folio_id=${folio.id}::uuid) as "paymentCount"
      `;
      if (activity.chargeCount || activity.paymentCount) throw new Error("This folio has financial activity and cannot be deleted.");
      await tx`delete from folios where id=${folio.id}::uuid and property_id=${session.propertyId}::uuid`;
      await logReservationActivity(tx, session, reservationId, "Folio", "Empty folio removed");
      return true;
    });
    return Response.json({ deleted });
  } catch (error) {
    if (isUserMessage(error, /Folio|folio/i)) return Response.json({ error: error.message }, { status: 409 });
    return propertyAccessResponse(error);
  }
}

/**
 * Room rent is recorded as one charge per stay date and its tax is linked by
 * charge_taxes. Moving the rent charges therefore keeps rent and tax together
 * without rewriting their financial amounts or ledger history.
 */
async function routePATCH(request: Request, context: { params: Promise<{ reservationId: string }> }) {
  try {
    const session = await requirePropertySession(request, "folios.manage");
    const reservationId = await routeParams(context);
    const body = await request.json();
    const send = markSentSchema.safeParse(body);
    if (!z.string().uuid().safeParse(reservationId).success) return Response.json({ error: "A valid reservation is required." }, { status: 400 });
    if (send.success) {
      const folio = await productionSql().begin(async (tx) => {
        const [updated] = await tx<Array<{ id: string; sentAt: string }>>`
          update folios
          set sent_at=now(),updated_at=now()
          where id=${send.data.folioId}::uuid and reservation_id=${reservationId}::uuid
            and property_id=${session.propertyId}::uuid and status='open'
          returning id,sent_at::text as "sentAt"
        `;
        if (!updated) throw new Error("The folio is unavailable.");
        await logReservationActivity(tx, session, reservationId, "Folio", "Folio marked as sent to the guest");
        return updated;
      });
      return Response.json({ folio });
    }
    const parsed = moveRoomChargesSchema.safeParse(body);
    if (!parsed.success) return Response.json({ error: "Room folio details are invalid." }, { status: 400 });
    const result = await productionSql().begin(async (tx) => {
      const [reservation] = await tx<Array<{ id: string }>>`
        select id from reservations
        where id=${reservationId}::uuid and property_id=${session.propertyId}::uuid
        for update
      `;
      if (!reservation) throw new Error("Reservation not found.");
      const [targetFolio] = await tx<Array<{ id: string; number: string; reservationRoomId: string | null }>>`
        select id,number,reservation_room_id as "reservationRoomId" from folios
        where id=${parsed.data.folioId}::uuid and property_id=${session.propertyId}::uuid
          and reservation_id=${reservation.id}::uuid and status='open'
        for update
      `;
      if (!targetFolio) throw new Error("The target folio is unavailable.");
      const [reservationRoom] = await tx<Array<{ id: string }>>`
        select id from reservation_rooms
        where id=${parsed.data.reservationRoomId}::uuid and reservation_id=${reservation.id}::uuid
        for update
      `;
      if (!reservationRoom) throw new Error("The reservation room is unavailable.");
      const charges = await tx<Array<{ id: string }>>`
        select id from charges
        where property_id=${session.propertyId}::uuid and reservation_room_id=${reservationRoom.id}::uuid
          and type='Room Rent' and status='posted'
        for update
      `;
      if (!charges.length) throw new Error("There are no posted room charges to move.");
      await tx`
        update charges set folio_id=${targetFolio.id}::uuid,updated_at=now()
        where id in ${tx(charges.map((charge) => charge.id))}
      `;
      // 1.3: remember the route, so room rent posted later (rate edits,
      // extensions) follows. Back on a room folio, the route is cleared.
      const routed = targetFolio.reservationRoomId === null;
      await tx`update reservation_rooms set room_charge_folio_id=${routed ? targetFolio.id : null} where id=${reservationRoom.id}::uuid`;
      await logReservationActivity(tx, session, reservationId, "Folio", routed
        ? `Room charges moved to folio ${targetFolio.number}; later room rent and tax for this room go there too`
        : `Room charges moved to folio ${targetFolio.number}`);
      return { folioId: targetFolio.id, folioNumber: targetFolio.number, movedChargeIds: charges.map((charge) => charge.id), routed };
    });
    return Response.json(result);
  } catch (error) {
    if (isUserMessage(error, /Reservation|folio|room|charge/i)) return Response.json({ error: error.message }, { status: 409 });
    return propertyAccessResponse(error);
  }
}

/** Repeated with the same Idempotency-Key (double tap, retry), it runs once. */
export const POST = withRequestContext(withIdempotency(handlePOST));

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const PATCH = withRequestContext(routePATCH);
export const DELETE = withRequestContext(routeDELETE);
