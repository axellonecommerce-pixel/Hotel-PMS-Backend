import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "property.read");
    // Backfill durable notifications for deposits collected before deposit
    // alerts were stored server-side. A resolved alert is intentionally not
    // recreated while that same deposit remains held.
    await productionSql()`
      insert into notifications (property_id,type,title,message,resource_type,resource_id)
      select distinct on (r.id)
        ${session.propertyId}::uuid,
        'SECURITY_DEPOSIT',
        'Security deposit held',
        concat(g.first_name, ' ', g.last_name, case when room.number is null then '' else concat(' · Room ', room.number) end),
        'reservation',
        r.id
      from security_deposits d
      join reservation_rooms rr on rr.id=d.reservation_room_id
      join reservations r on r.id=rr.reservation_id
      join guests g on g.id=r.main_guest_id
      left join rooms room on room.id=rr.room_id
      where d.property_id=${session.propertyId}::uuid and d.status='held'
        and not exists (
          select 1 from notifications n
          where n.property_id=${session.propertyId}::uuid
            and n.type='SECURITY_DEPOSIT' and n.resource_type='reservation' and n.resource_id=r.id
        )
      order by r.id,d.created_at desc
    `;
    const records = await productionSql()<Array<Record<string, unknown>>>`
      select id,type,title,message,"resource_type" as "resourceType","resource_id" as "resourceId",
        "read_at"::text as "readAt","resolved_at"::text as "resolvedAt","created_at"::text as "createdAt"
      from notifications
      where property_id=${session.propertyId}::uuid and resolved_at is null
        and (recipient_role is null or recipient_role=${session.role})
        and (recipient_membership_id is null or recipient_membership_id in (
          select id from property_memberships
          where property_id=${session.propertyId}::uuid and auth_user_id=${session.authUserId}::uuid and active=true
        ))
      order by created_at desc limit 100
    `;
    return Response.json({ notifications: records }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return propertyAccessResponse(error); }
}

async function routePATCH(request: Request) {
  try {
    const session = await requirePropertySession(request, "property.read");
    const parsed = z.object({ id: z.string().uuid(), action: z.enum(["read", "resolve", "unread"]) }).safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Notification change is invalid." }, { status: 400 });
    const visible = productionSql()`
      property_id=${session.propertyId}::uuid
      and (recipient_role is null or recipient_role=${session.role})
      and (recipient_membership_id is null or recipient_membership_id in (
        select id from property_memberships
        where property_id=${session.propertyId}::uuid and auth_user_id=${session.authUserId}::uuid and active=true
      ))
    `;
    const rows = parsed.data.action === "resolve"
      ? await productionSql()`update notifications set resolved_at=now(),read_at=coalesce(read_at,now()) where id=${parsed.data.id}::uuid and ${visible} returning id`
      : parsed.data.action === "read"
        ? await productionSql()`update notifications set read_at=now() where id=${parsed.data.id}::uuid and ${visible} returning id`
        : await productionSql()`update notifications set read_at=null where id=${parsed.data.id}::uuid and ${visible} returning id`;
    if (!rows.length) return Response.json({ error: "Notification not found." }, { status: 404 });
    return Response.json({ updated: true });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const PATCH = withRequestContext(routePATCH);
