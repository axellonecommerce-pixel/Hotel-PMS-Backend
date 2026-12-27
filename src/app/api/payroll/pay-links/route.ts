import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { withIdempotency } from "@/server/http/idempotency";
import { publicCardOrigin } from "@/server/loyalty/public-card-url";
import { newPayLinkSecret, payLinkHash } from "@/server/payroll/pay-page";

/**
 * Private pay page links (Payroll › her card › Pay page link). A new link
 * turns off the one before; the link is shown only in the answer that makes it.
 */
const employeeSchema = z.object({ employeeId: z.string().uuid() });

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    if (!hasProductionDatabase()) return Response.json({ links: [] });
    const links = await productionSql()<Array<{ employeeId: string; createdAt: string; lastOpenedAt: string | null }>>`
      select employee_id as "employeeId",created_at::text as "createdAt",last_opened_at::text as "lastOpenedAt"
      from employee_pay_links where property_id=${session.propertyId}::uuid and revoked_at is null
    `;
    return Response.json({ links });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

async function routePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    if (!hasProductionDatabase()) return Response.json({ error: "Pay page links need the live database." }, { status: 503 });
    const parsed = employeeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: "Choose the employee." }, { status: 400 });
    const secret = newPayLinkSecret();
    const made = await productionSql().begin(async (tx) => {
      const [employee] = await tx`select id from employees where id=${parsed.data.employeeId}::uuid and property_id=${session.propertyId}::uuid for update`;
      if (!employee) return false;
      await tx`update employee_pay_links set revoked_at=now() where employee_id=${parsed.data.employeeId}::uuid and property_id=${session.propertyId}::uuid and revoked_at is null`;
      await tx`insert into employee_pay_links (property_id,employee_id,token_hash,created_by_auth_user_id) values (${session.propertyId}::uuid,${parsed.data.employeeId}::uuid,${payLinkHash(secret)},${session.authUserId ?? null}::uuid)`;
      return true;
    });
    if (!made) return Response.json({ error: "Employee not found." }, { status: 404 });
    return Response.json({ url: `${publicCardOrigin(request.url)}/pay#${secret}` }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

async function routeDELETE(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    if (!hasProductionDatabase()) return Response.json({ removed: 0 });
    const parsed = employeeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: "Choose the employee." }, { status: 400 });
    const removed = await productionSql()`update employee_pay_links set revoked_at=now() where employee_id=${parsed.data.employeeId}::uuid and property_id=${session.propertyId}::uuid and revoked_at is null`;
    return Response.json({ removed: removed.count });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

export const GET = withRequestContext(routeGET);
/** A repeated request with the same Idempotency-Key (double tap) makes one link. */
export const POST = withRequestContext(withIdempotency(routePOST));
export const DELETE = withRequestContext(routeDELETE);
