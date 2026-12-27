import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { GET as frontOfficeReport } from "@/app/api/reports/front-office/route";
import { DEFAULT_PACK, PACK_REPORTS } from "@/server/reports/night-audit-pack";

export const dynamic = "force-dynamic";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const saveSchema = z.object({ businessDate: date, reportIds: z.array(z.enum(Object.keys(PACK_REPORTS) as [string, ...string[]])).min(1).max(10) });

type Stored = { reportId: string; title: string; report: unknown; savedAt: string };

/**
 * GET ?date=  the saved pack for a closed day.
 * GET         the last 30 closed days and how many reports each has saved.
 */
async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reports.view");
    if (!hasProductionDatabase()) return Response.json({ days: [] });
    const sql = productionSql();
    const requested = new URL(request.url).searchParams.get("date");
    if (requested) {
      if (!date.safeParse(requested).success) return Response.json({ error: "Choose a valid date." }, { status: 400 });
      const reports = await sql<Stored[]>`
        select report_id as "reportId", title, report, saved_at as "savedAt" from night_audit_packs
        where property_id=${session.propertyId}::uuid and business_date=${requested}::date order by saved_at, report_id
      `;
      return Response.json({ businessDate: requested, reports }, { headers: { "Cache-Control": "no-store" } });
    }
    const days = await sql<Array<{ businessDate: string; closedAt: string | null; saved: number }>>`
      select d.business_date::text as "businessDate", d.closed_at as "closedAt",
        (select count(*) from night_audit_packs p where p.property_id=d.property_id and p.business_date=d.business_date)::int as saved
      from business_days d
      where d.property_id=${session.propertyId}::uuid and d.status='closed'
      order by d.business_date desc limit 30
    `;
    return Response.json({ days, reports: PACK_REPORTS, defaultPack: DEFAULT_PACK }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return propertyAccessResponse(error); }
}

/**
 * POST {businessDate, reportIds}: save the chosen reports for a closed day.
 * A report already saved for that day is kept as it was (the first copy is
 * the record). Each report runs with the caller's own access.
 */
async function routePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "reports.view");
    const parsed = saveSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: "Choose a closed day and at least one report." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Production database is unavailable." }, { status: 503 });
    const sql = productionSql();
    const { businessDate, reportIds } = parsed.data;
    const [day] = await sql<Array<{ status: string }>>`select status from business_days where property_id=${session.propertyId}::uuid and business_date=${businessDate}::date`;
    if (day?.status !== "closed") return Response.json({ error: "Only a closed business day has a night audit pack." }, { status: 409 });
    const have = new Set((await sql<Array<{ reportId: string }>>`select report_id as "reportId" from night_audit_packs where property_id=${session.propertyId}::uuid and business_date=${businessDate}::date`).map((row) => row.reportId));
    const failed: string[] = [];
    for (const reportId of reportIds.filter((id) => !have.has(id))) {
      const url = new URL("/api/reports/front-office", request.url);
      url.search = new URLSearchParams({ view: reportId, startDate: businessDate, endDate: businessDate }).toString();
      const response = await frontOfficeReport(new Request(url, { headers: request.headers }));
      const body = await response.json().catch(() => null) as { report?: unknown } | null;
      if (!response.ok || !body?.report) { failed.push(PACK_REPORTS[reportId]); continue; }
      await sql`
        insert into night_audit_packs (property_id,business_date,report_id,title,report,saved_by_auth_user_id)
        values (${session.propertyId}::uuid,${businessDate}::date,${reportId},${PACK_REPORTS[reportId]},${sql.json(body.report as never)},${session.authUserId}::uuid)
        on conflict (property_id,business_date,report_id) do nothing
      `;
    }
    return Response.json({ saved: reportIds.length - failed.length, failed });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const POST = withRequestContext(routePOST);
