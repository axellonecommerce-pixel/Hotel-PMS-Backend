import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { productionSql } from "@/server/db/production";
import { allocateProductionDocumentNumber, propertyBusinessDate } from "@/server/finance/production-finance";
import { transferBalanceToCompany } from "@/server/finance/direct-bill";
import { logReservationActivity, money } from "@/server/activity/reservation-activity";
import { recordChange } from "@/server/realtime/change-events";
import { isUserMessage } from "@/server/http/errors";
import { withIdempotency } from "@/server/http/idempotency";
import { withRequestContext } from "@/server/db/request-context";
import { syncReservationLoyalty } from "@/server/loyalty/service";

const checkoutSchema = z.object({
  reservationId: z.string().uuid(),
  reservationRoomIds: z.array(z.string().uuid()).min(1),
});

async function handlePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    const parsed = checkoutSchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Select at least one room to check out." }, { status: 400 });
    const input = parsed.data;
    const result = await productionSql().begin(async (tx) => {
      const [reservation] = await tx<Array<{ id: string; companyId: string | null; currencyCode: string }>>`
        select id, company_id as "companyId", currency_code as "currencyCode"
        from reservations
        where id=${input.reservationId}::uuid and property_id=${session.propertyId}::uuid
        for update
      `;
      if (!reservation) throw new Error("Reservation not found.");
      const selectedRooms = await tx<Array<{ id: string; roomId: string | null; status: string }>>`
        select id, room_id as "roomId", status
        from reservation_rooms
        where reservation_id=${reservation.id}::uuid and property_id=${session.propertyId}::uuid
          and id in ${tx(input.reservationRoomIds)}
        for update
      `;
      if (selectedRooms.length !== input.reservationRoomIds.length || selectedRooms.some((room) => room.status !== "checked_in")) {
        throw new Error("Only checked-in rooms can be checked out.");
      }
      const [reservationRoomCount] = await tx<Array<{ count: number }>>`
        select count(*)::int as count from reservation_rooms
        where reservation_id=${reservation.id}::uuid and property_id=${session.propertyId}::uuid
      `;

      const unresolved = await tx<Array<{ reservationRoomId: string; remainingCents: number }>>`
        select d.reservation_room_id as "reservationRoomId",
          greatest(0, d.amount_cents - coalesce(sum(t.amount_cents), 0))::int as "remainingCents"
        from security_deposits d
        left join deposit_transactions t on t.deposit_id=d.id and t.type in ('release','charge')
        where d.property_id=${session.propertyId}::uuid and d.reservation_room_id in ${tx(input.reservationRoomIds)}
        group by d.id
        having greatest(0, d.amount_cents - coalesce(sum(t.amount_cents), 0)) > 0
      `;
      if (unresolved.length) throw new Error("Release or charge every room deposit before checkout.");

      const [groupFolio] = await tx<Array<{ id: string }>>`
        select id from folios
        where reservation_id=${reservation.id}::uuid and reservation_room_id is null
        order by created_at limit 1 for update
      `;
      const checkingOutEntireGroup = selectedRooms.length === reservationRoomCount.count;
      const folioIds: string[] = [];
      if (groupFolio && checkingOutEntireGroup) {
        // An entire group checks out on its original combined folio. Do not
        // manufacture room folios or disturb its single payment history.
        folioIds.push(groupFolio.id);
      } else {
        const splitFolios: Array<{ roomId: string; folioId: string }> = [];
        for (const room of selectedRooms) {
          let [folio] = await tx<Array<{ id: string }>>`
            select id from folios
            where reservation_id=${reservation.id}::uuid and reservation_room_id=${room.id}::uuid
            order by created_at limit 1 for update
          `;
          if (!folio) {
            const number = await allocateProductionDocumentNumber(tx, session.propertyId);
            [folio] = await tx<Array<{ id: string }>>`
              insert into folios (property_id,reservation_id,reservation_room_id,number,name,status)
              values (${session.propertyId}::uuid,${reservation.id}::uuid,${room.id}::uuid,${number},'General Folio','open')
              returning id
            `;
          }
          folioIds.push(folio.id);
          splitFolios.push({ roomId: room.id, folioId: folio.id });
          await tx`
            update charges set folio_id=${folio.id}::uuid, updated_at=now()
            where property_id=${session.propertyId}::uuid and reservation_room_id=${room.id}::uuid
          `;
        }

        // When a pre-paid group checks out one room, carry enough of the
        // shared payment to that room's new folio to settle its room rent,
        // tax, and extras. This preserves the total payment amount, makes the
        // departing folio independently auditable, and leaves all remaining
        // funds on the group folio. Company groups intentionally skip this:
        // their charges are billed together after the last checkout.
        if (groupFolio && !reservation.companyId) {
          const allocations = await tx<Array<{ id: string; paymentId: string; amountCents: number }>>`
            select id,payment_id as "paymentId",amount_cents as "amountCents"
            from payment_allocations where folio_id=${groupFolio.id}::uuid
            order by created_at,id for update
          `;
          for (const destination of splitFolios) {
            const [chargeTotal] = await tx<Array<{ amountCents: number }>>`
              select coalesce(sum(c.amount_cents + coalesce((select sum(ct.amount_cents) from charge_taxes ct where ct.charge_id=c.id),0)),0)::int as "amountCents"
              from charges c where c.folio_id=${destination.folioId}::uuid and c.status='posted'
            `;
            let remainingToTransfer = chargeTotal?.amountCents ?? 0;
            for (const allocation of allocations) {
              if (remainingToTransfer <= 0 || allocation.amountCents <= 0) continue;
              const transferCents = Math.min(remainingToTransfer, allocation.amountCents);
              await tx`insert into payment_allocations (property_id,payment_id,folio_id,amount_cents)
                values (${session.propertyId}::uuid,${allocation.paymentId}::uuid,${destination.folioId}::uuid,${transferCents})`;
              allocation.amountCents -= transferCents;
              remainingToTransfer -= transferCents;
              if (allocation.amountCents === 0) await tx`delete from payment_allocations where id=${allocation.id}::uuid`;
              else await tx`update payment_allocations set amount_cents=${allocation.amountCents} where id=${allocation.id}::uuid`;
            }
          }
        }
      }

      const balances = await tx<Array<{ folioId: string; balanceCents: number }>>`
        select f.id as "folioId", (
          coalesce(sum(distinct_charge.amount_cents + distinct_charge.tax_cents),0)
          - coalesce((select sum(pa.amount_cents) from payment_allocations pa where pa.folio_id=f.id),0)
        )::int as "balanceCents"
        from folios f
        left join lateral (
          select c.id, c.amount_cents, coalesce(sum(ct.amount_cents),0)::int as tax_cents
          from charges c left join charge_taxes ct on ct.charge_id=c.id
          where c.folio_id=f.id and c.status='posted'
          group by c.id
        ) distinct_charge on true
        where f.id in ${tx(folioIds)}
        group by f.id
      `;
      if (!reservation.companyId && balances.some((folio) => folio.balanceCents !== 0)) {
        throw new Error("The selected room folio balance must be zero before checkout.");
      }

      await tx`
        update reservation_rooms set status='checked_out', checked_out_at=now(), updated_at=now()
        where id in ${tx(input.reservationRoomIds)} and property_id=${session.propertyId}::uuid
      `;
      const physicalRoomIds = selectedRooms.flatMap((room) => room.roomId ? [room.roomId] : []);
      if (physicalRoomIds.length) await tx`
        update rooms set cleanliness_status='dirty', updated_at=now()
        where id in ${tx(physicalRoomIds)} and property_id=${session.propertyId}::uuid
      `;
      const [remaining] = await tx<Array<{ count: number }>>`
        select count(*)::int as count from reservation_rooms
        where reservation_id=${reservation.id}::uuid and status <> 'checked_out'
      `;
      let invoiceId: string | null = null;
      let version: number | undefined;
      if (remaining.count === 0) {
        // A new version, so a screen opened before checkout cannot save over it.
        [{ version }] = await tx<Array<{ version: number }>>`update reservations set status='checked_out', version=version+1, updated_at=now() where id=${reservation.id}::uuid returning version`;
        if (reservation.companyId) {
          const businessDate = await propertyBusinessDate(tx, session.propertyId);
          const [company] = await tx<Array<{ name: string; paymentTermsDays: number }>>`
            select name, payment_terms_days as "paymentTermsDays" from companies
            where id=${reservation.companyId}::uuid and property_id=${session.propertyId}::uuid
          `;
          let [invoice] = await tx<Array<{ id: string; number: string }>>`select id, number from invoices where reservation_id=${reservation.id}::uuid limit 1`;
          if (!invoice) {
            const number = await allocateProductionDocumentNumber(tx, session.propertyId);
            [invoice] = await tx<Array<{ id: string; number: string }>>`
              insert into invoices (property_id,company_id,reservation_id,number,status,due_date)
              values (${session.propertyId}::uuid,${reservation.companyId}::uuid,${reservation.id}::uuid,${number},'draft',(${businessDate}::date + ${company?.paymentTermsDays ?? 30}::int))
              returning id, number
            `;
            await tx`
              insert into invoice_lines (property_id,invoice_id,folio_id,charge_id,description,amount_cents)
              select ${session.propertyId}::uuid,${invoice.id}::uuid,c.folio_id,c.id,c.description,
                c.amount_cents + coalesce((select sum(ct.amount_cents) from charge_taxes ct where ct.charge_id=c.id),0)
              from charges c join folios f on f.id=c.folio_id
              where f.reservation_id=${reservation.id}::uuid and c.status='posted'
            `;
          }
          invoiceId = invoice.id;
          const transferredCents = await transferBalanceToCompany(tx, {
            propertyId: session.propertyId, reservationId: reservation.id, companyId: reservation.companyId,
            invoiceId: invoice.id, invoiceNumber: invoice.number, companyName: company?.name ?? "the company", businessDate,
          });
          await logReservationActivity(tx, session, reservation.id, "Billing", `Balance ${money(transferredCents)} transferred to ${company?.name ?? "the company"} invoice ${invoice.number}`);
        }
        await syncReservationLoyalty(tx, {
          propertyId: session.propertyId,
          reservationId: reservation.id,
          actorAuthUserId: session.authUserId,
        });
      }
      const checkedOutNumbers = await tx<Array<{ number: string }>>`select room.number from reservation_rooms rr join rooms room on room.id=rr.room_id where rr.id in ${tx(input.reservationRoomIds)} order by room.number`;
      await logReservationActivity(tx, session, reservation.id, "Status", `Checked out${checkedOutNumbers.length ? ` · Room ${checkedOutNumbers.map((room) => room.number).join(", ")}` : ""}${remaining.count ? ` · ${remaining.count} room(s) still in house` : ""}`);
      return { checkedOutRoomIds: input.reservationRoomIds, reservationCheckedOut: remaining.count === 0, invoiceId, version };
    });
    await recordChange({
      propertyId: session.propertyId,
      actorAuthUserId: session.authUserId,
      entityType: "reservation",
      entityId: input.reservationId,
      action: "updated",
      entityVersion: Date.now(),
      payload: { change: "checkout", checkedOutRoomIds: result.checkedOutRoomIds },
    });
    return Response.json(result);
  } catch (error) {
    if (isUserMessage(error, /check(?:ed)?[- ]?out|checked-in|deposit|balance|reservation|folio/i)) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return propertyAccessResponse(error);
  }
}

/** Repeated with the same Idempotency-Key (double tap, retry), it runs once. */
export const POST = withRequestContext(withIdempotency(handlePOST));
