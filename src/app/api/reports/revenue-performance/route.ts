import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { ledgerExpenseCondition } from "@/server/finance/ledger-expenses";
import { rentableRoomsSql, roomsSoldSql, soldRoomRevenueSql } from "@/server/reports/rooms-sold";

const querySchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reports.view");
    const input = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!input.success || input.data.startDate > input.data.endDate) return Response.json({ error: "Choose a valid report date range." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "The production reporting database is unavailable." }, { status: 503 });
    const rows = await productionSql()<Array<{ date: string; roomRevenue: number; otherRevenue: number; taxes: number; expenses: number; roomsSold: number; soldRoomRevenue: number; rentable: number }>>`
      select day::date::text as date,
        coalesce((select sum(le.credit_cents-le.debit_cents) from ledger_entries le where le.property_id=${session.propertyId}::uuid and le.business_date=day::date and le.account='Room Revenue'),0)::int as "roomRevenue",
        coalesce((select sum(le.credit_cents-le.debit_cents) from ledger_entries le where le.property_id=${session.propertyId}::uuid and le.business_date=day::date and le.account like 'Revenue:%'),0)::int as "otherRevenue",
        coalesce((select sum(le.credit_cents-le.debit_cents) from ledger_entries le where le.property_id=${session.propertyId}::uuid and le.business_date=day::date and le.account='Tax Payable'),0)::int as taxes,
        coalesce((select sum(le.debit_cents-le.credit_cents) from ledger_entries le where le.property_id=${session.propertyId}::uuid and le.business_date=day::date and ${ledgerExpenseCondition(productionSql())}),0)::int as expenses,
        ${roomsSoldSql(productionSql(), session.propertyId)} as "roomsSold",
        ${rentableRoomsSql(productionSql(), session.propertyId)} as rentable,
        ${soldRoomRevenueSql(productionSql(), session.propertyId)} as "soldRoomRevenue"
      from generate_series(${input.data.startDate}::date,${input.data.endDate}::date,'1 day'::interval) as days(day)
      order by day desc
    `;
    const totalRoomRevenue = rows.reduce((sum, row) => sum + row.roomRevenue, 0);
    const totalOtherRevenue = rows.reduce((sum, row) => sum + row.otherRevenue, 0);
    const totalExpenses = rows.reduce((sum, row) => sum + row.expenses, 0);
    const roomsSold = rows.reduce((sum, row) => sum + row.roomsSold, 0);
    // Rentable rooms each night (none before the motel started on InnSeva).
    const availableRoomNights = rows.reduce((sum, row) => sum + row.rentable, 0);
    return Response.json({ report: {
      metrics: [
        { label: "Gross Revenue", value: totalRoomRevenue + totalOtherRevenue, format: "money" },
        { label: "Expenses", value: totalExpenses, format: "money" },
        { label: "Net Income", value: totalRoomRevenue + totalOtherRevenue - totalExpenses, format: "money" },
        { label: "Occupancy", value: availableRoomNights ? roomsSold / availableRoomNights * 100 : 0, format: "percent" },
      ],
      columns: [
        { key: "date", label: "Date", format: "date" }, { key: "roomRevenue", label: "Room Revenue", format: "money", align: "right" },
        { key: "otherRevenue", label: "Other Revenue", format: "money", align: "right" }, { key: "taxes", label: "Taxes", format: "money", align: "right" },
        { key: "expenses", label: "Expenses", format: "money", align: "right" }, { key: "net", label: "Net Income", format: "money", align: "right" },
        { key: "roomsSold", label: "Rooms Sold", format: "number", align: "right" }, { key: "occupancy", label: "Occupancy", format: "percent", align: "right" },
        { key: "adr", label: "ADR", format: "money", align: "right" }, { key: "revpar", label: "RevPAR", format: "money", align: "right" },
      ],
      rows: rows.map((row) => ({
        id: row.date, date: row.date, roomRevenue: row.roomRevenue, otherRevenue: row.otherRevenue, taxes: row.taxes, expenses: row.expenses,
        net: row.roomRevenue + row.otherRevenue - row.expenses, roomsSold: row.roomsSold,
        occupancy: row.rentable ? row.roomsSold / row.rentable * 100 : 0,
        adr: row.roomsSold ? row.soldRoomRevenue / row.roomsSold : 0, revpar: row.rentable ? row.soldRoomRevenue / row.rentable : 0,
      })),
      note: "Industry rules (USALI / STR): Rooms Sold = paid overnight rooms in house (checked in or checked out). Day use, comp rooms, no-shows and bookings not yet arrived are not rooms sold. ADR = room revenue of stays that arrived (overnight and day use) plus No-show Fees, divided by rooms sold; RevPAR = the same revenue divided by rentable rooms. Revenue and Expenses come from the ledger, so Net Income matches the Trial Balance. Expenses include entered expenses, wages paid, drawer paid outs and OTA commission.",
    } });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
