import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { recordChange } from "@/server/realtime/change-events";
import { withRequestContext } from "@/server/db/request-context";

export const dynamic = "force-dynamic";

type Candidate = { id: string; firstName: string; lastName: string; phone: string | null; email: string | null; guestStatus: string; stays: number; lastStay: string | null; createdAt: string; matchKey: string };

/**
 * 5.1: guests that are probably the same person: the same phone number (last
 * 10 digits) or the same email, whatever the spelling of the name. Two guests
 * cannot share an ID number (the database refuses it), so ID is not a key here.
 */
async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "guests.manage");
    if (!hasProductionDatabase()) return Response.json({ groups: [] });
    const sql = productionSql();
    const rows = await sql<Candidate[]>`
      with active as (
        select g.*, right(regexp_replace(coalesce(g.phone,''),'\\D','','g'),10) as phone_key, nullif(lower(trim(coalesce(g.email,''))),'') as email_key
        from guests g
        where g.property_id=${session.propertyId}::uuid and g.archived_at is null
          and not (g.first_name='Deleted' and g.last_name='Guest' and g.phone is null and g.email is null)
      ), keys as (
        select id, 'phone:'||phone_key as match_key from active where length(phone_key) >= 7
        union select id, 'email:'||email_key from active where email_key is not null
      ), shared as (
        select match_key from keys group by match_key having count(*) > 1
      )
      select a.id, a.first_name as "firstName", a.last_name as "lastName", a.phone, a.email, a.guest_status as "guestStatus",
        a.created_at::text as "createdAt", k.match_key as "matchKey",
        (select count(distinct r.id) from reservations r left join reservation_guests rg on rg.reservation_id=r.id
          where r.property_id=a.property_id and (r.main_guest_id=a.id or rg.guest_id=a.id))::int as stays,
        (select max(r.arrival_date)::text from reservations r where r.property_id=a.property_id and r.main_guest_id=a.id) as "lastStay"
      from keys k join shared s on s.match_key=k.match_key join active a on a.id=k.id
      order by k.match_key, a.created_at
    `;
    // A guest matching on both phone and email shows once, in one group.
    const groups: Array<{ matchKey: string; reason: string; guests: Candidate[] }> = [];
    const placed = new Map<string, (typeof groups)[number]>();
    for (const row of rows) {
      const existing = placed.get(row.id) ?? groups.find((group) => group.matchKey === row.matchKey);
      const group = existing ?? (() => { const created = { matchKey: row.matchKey, reason: row.matchKey.startsWith("phone:") ? "Same phone number" : "Same email", guests: [] as Candidate[] }; groups.push(created); return created; })();
      if (!group.guests.some((guest) => guest.id === row.id)) group.guests.push(row);
      placed.set(row.id, group);
    }
    return Response.json({ groups: groups.filter((group) => group.guests.length > 1).map((group) => ({ ...group, guests: group.guests.map((guest) => ({ ...guest, guestStatus: guest.guestStatus === "do_not_rent" ? "Do Not Rent" : guest.guestStatus })) })) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return propertyAccessResponse(error); }
}

const mergeSchema = z.object({ keepGuestId: z.string().uuid(), mergeGuestIds: z.array(z.string().uuid()).min(1).max(10) });

class MergeError extends Error {}

/**
 * Merge guests into one: every stay, ID, vehicle, card on file, remark and
 * signature moves to the kept guest; the strictest Do Not Rent wins; blank
 * contact details are filled from the others. The merged guests are archived
 * (not deleted) and each change is recorded.
 */
async function routePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "guests.manage");
    const parsed = mergeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: "Choose the guest to keep and at least one to merge into it." }, { status: 400 });
    const { keepGuestId } = parsed.data;
    const mergeIds = [...new Set(parsed.data.mergeGuestIds)].filter((id) => id !== keepGuestId);
    if (!mergeIds.length) return Response.json({ error: "Choose a different guest to merge." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Production database is unavailable." }, { status: 503 });
    const propertyId = session.propertyId;
    const all = [keepGuestId, ...mergeIds];
    const result = await productionSql().begin(async (tx) => {
      const guests = await tx<Array<{ id: string; firstName: string; lastName: string; phone: string | null; email: string | null; address: unknown; guestStatus: string; dnrReason: string | null; remarks: string | null }>>`
        select id, first_name as "firstName", last_name as "lastName", phone, email, address, guest_status as "guestStatus", dnr_reason as "dnrReason", remarks
        from guests where property_id=${propertyId}::uuid and id = any(${all}::uuid[]) and archived_at is null for update
      `;
      if (guests.length !== all.length) throw new MergeError("One of these guests was not found or was already merged. Refresh and try again.");
      const cards = await tx<Array<{ guestId: string }>>`select guest_id as "guestId" from loyalty_memberships where property_id=${propertyId}::uuid and guest_id = any(${all}::uuid[]) and status <> 'closed'`;
      if (cards.length > 1) throw new MergeError("More than one of these guests has a loyalty card. Close the extra card first, then merge.");
      const keep = guests.find((guest) => guest.id === keepGuestId)!;
      const others = guests.filter((guest) => guest.id !== keepGuestId);
      const dnr = guests.filter((guest) => guest.guestStatus === "do_not_rent");
      const firstFilled = <T,>(values: T[]) => values.find((value) => value !== null && value !== undefined && value !== "") ?? null;
      const isBlankAddress = (value: unknown) => !value || (typeof value === "object" && !Object.values(value as Record<string, unknown>).some(Boolean));
      const remarks = [...new Set(guests.map((guest) => guest.remarks?.trim()).filter(Boolean))].join("\n") || null;
      await tx`
        update guests set
          phone=${firstFilled([keep.phone, ...others.map((guest) => guest.phone)])},
          email=${firstFilled([keep.email, ...others.map((guest) => guest.email)])},
          address=${tx.json((isBlankAddress(keep.address) ? others.map((guest) => guest.address).find((address) => !isBlankAddress(address)) : keep.address) as never ?? {})},
          guest_status=${dnr.length ? "do_not_rent" : keep.guestStatus},
          dnr_reason=${dnr.length ? [...new Set(dnr.map((guest) => guest.dnrReason?.trim()).filter(Boolean))].join(" / ") || "Do Not Rent" : keep.dnrReason},
          remarks=${remarks}, updated_at=now()
        where id=${keepGuestId}::uuid and property_id=${propertyId}::uuid
      `;
      const moved = await tx<Array<{ count: number }>>`update reservations set main_guest_id=${keepGuestId}::uuid, updated_at=now() where property_id=${propertyId}::uuid and main_guest_id = any(${mergeIds}::uuid[]) returning 1 as count`;
      // A stay that already lists the kept guest keeps one line for them.
      await tx`delete from reservation_guests rg where rg.guest_id = any(${mergeIds}::uuid[]) and exists (select 1 from reservation_guests k where k.reservation_id=rg.reservation_id and k.guest_id=${keepGuestId}::uuid)`;
      await tx`update reservation_guests set guest_id=${keepGuestId}::uuid where guest_id = any(${mergeIds}::uuid[])`;
      for (const table of ["guest_identities", "guest_vehicles", "guest_payment_sources", "guest_remarks", "dnr_overrides", "loyalty_memberships"] as const) {
        await tx.unsafe(`update ${table} set guest_id=$1 where guest_id = any($2::uuid[]) and property_id=$3`, [keepGuestId, mergeIds, propertyId]);
      }
      await tx`update registration_acceptances set signed_by_guest_id=${keepGuestId}::uuid where signed_by_guest_id = any(${mergeIds}::uuid[])`;
      await tx`update attachments set resource_id=${keepGuestId}::uuid where resource_type='guest-id-previous' and resource_id = any(${mergeIds}::uuid[]) and property_id=${propertyId}::uuid`;
      await tx`
        update guests set archived_at=now(), updated_at=now(),
          remarks=concat_ws(E'\n', remarks, ${`Merged into ${keep.firstName} ${keep.lastName}.`}::text)
        where id = any(${mergeIds}::uuid[]) and property_id=${propertyId}::uuid
      `;
      return { keep, others, staysMoved: moved.length, doNotRent: dnr.length > 0 };
    });
    await recordChange({ propertyId, actorAuthUserId: session.authUserId, entityType: "guest", entityId: keepGuestId, action: "updated", entityVersion: 1, payload: { merged: mergeIds, staysMoved: result.staysMoved } });
    for (const other of result.others) {
      await recordChange({ propertyId, actorAuthUserId: session.authUserId, entityType: "guest", entityId: other.id, action: "deleted", entityVersion: 1, payload: { mergedInto: keepGuestId } });
    }
    return Response.json({ keptGuestId: keepGuestId, merged: mergeIds.length, staysMoved: result.staysMoved, doNotRent: result.doNotRent });
  } catch (error) {
    if (error instanceof MergeError) return Response.json({ error: error.message }, { status: 409 });
    return propertyAccessResponse(error);
  }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const POST = withRequestContext(routePOST);
