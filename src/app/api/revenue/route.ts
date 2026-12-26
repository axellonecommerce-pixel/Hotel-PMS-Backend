import { z } from "zod";

import { summarizeRevenueLedger } from "@/server/finance/revenue-summary";
import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";
import { DRAWER_CASH_METHODS } from "@/server/finance/cash-methods";
import { soldRoomRevenueSql } from "@/server/reports/rooms-sold";

const querySchema = z.object({
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).refine((value) => value.start <= value.end, { message: "Date range is invalid." });

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, ["revenue.view", "dashboard.view", "reports.view"]);
    const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) return Response.json({ error: "A valid revenue date range is required." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ records: [] });
    const sql = productionSql();
    const [rows, paymentBreakdown, reservationSources, dailyPayments, soldRevenue, channelCommission] = await Promise.all([
      sql<Array<{ date: string; roomRevenueCents: number; taxCents: number; miscellaneousRevenueCents: number }>>`
      select business_date::text as date,
        coalesce(sum(credit_cents-debit_cents) filter (where account='Room Revenue'),0)::int as "roomRevenueCents",
        coalesce(sum(credit_cents-debit_cents) filter (where account='Tax Payable'),0)::int as "taxCents",
        coalesce(sum(credit_cents-debit_cents) filter (where account like 'Revenue:%'),0)::int as "miscellaneousRevenueCents"
      from ledger_entries
      where property_id=${session.propertyId}::uuid
        and business_date between ${parsed.data.start}::date and ${parsed.data.end}::date
      group by business_date order by business_date desc
      `,
      sql<Array<{ label: string; cents: number; count: number }>>`
        select initcap(coalesce(nullif(replace(x.method,'_',' '),''),'Other')) as label,
          coalesce(sum(x.cents),0)::int as cents,
          count(distinct x.payment_id)::int as count
        from (
          select p.id as payment_id,p.method,p.amount_cents as cents
          from payments p
          where p.property_id=${session.propertyId}::uuid
            and upper(trim(p.method)) not in ('BAD DEBT','OTA COMMISSION')
            and p.effective_date between ${parsed.data.start}::date and ${parsed.data.end}::date
          union all
          select p.id,p.method,-rf.amount_cents
          from refunds rf join payments p on p.id=rf.payment_id
          where rf.property_id=${session.propertyId}::uuid
            and upper(trim(p.method)) not in ('BAD DEBT','OTA COMMISSION')
            and rf.effective_date between ${parsed.data.start}::date and ${parsed.data.end}::date
        ) x
        group by x.method order by cents desc,label
      `,
      sql<Array<{ label: string; cents: number; count: number }>>`
        -- Room revenue earned in the range, by source: posted room rent dated
        -- in the range from every stay (also stays that arrived earlier).
        -- Adds up to the Room Revenue figure on the same page.
        select coalesce(nullif(bs.name,''),'Direct') as label,
          coalesce(sum(c.amount_cents),0)::int as cents,
          count(distinct r.id)::int as count
        from charges c
        join folios f on f.id=c.folio_id
        join reservations r on r.id=f.reservation_id
        left join booking_sources bs on bs.id=r.booking_source_id
        where r.property_id=${session.propertyId}::uuid
          and c.type='Room Rent' and c.status='posted'
          and c.service_date between ${parsed.data.start}::date and ${parsed.data.end}::date
        group by coalesce(nullif(bs.name,''),'Direct') order by cents desc,label
      `,
      // Money taken each day by kind (net of refunds), for the Daily Revenue table.
      sql<Array<{ date: string; cashCents: number; creditCents: number; directBillCents: number; otherPaymentCents: number }>>`
        select x.date,
          coalesce(sum(x.cents) filter (where x.kind='cash'),0)::int as "cashCents",
          coalesce(sum(x.cents) filter (where x.kind='credit'),0)::int as "creditCents",
          coalesce(sum(x.cents) filter (where x.kind='direct'),0)::int as "directBillCents",
          coalesce(sum(x.cents) filter (where x.kind='other'),0)::int as "otherPaymentCents"
        from (
          select p.effective_date::text as date,p.amount_cents as cents,
            case when lower(trim(p.method)) in ${sql(DRAWER_CASH_METHODS)} then 'cash'
              when upper(p.method) like '%DIRECT%' or p.company_id is not null then 'direct'
              when upper(p.method) ~ '(CREDIT|DEBIT|CARD|VISA|MASTER|AMEX|DISCOVER)' then 'credit'
              else 'other' end as kind
          from payments p
          where p.property_id=${session.propertyId}::uuid and upper(trim(p.method)) not in ('BAD DEBT','OTA COMMISSION')
            and p.effective_date between ${parsed.data.start}::date and ${parsed.data.end}::date
          union all
          select rf.effective_date::text,-rf.amount_cents,
            case when lower(trim(p.method)) in ${sql(DRAWER_CASH_METHODS)} then 'cash'
              when upper(p.method) like '%DIRECT%' or p.company_id is not null then 'direct'
              when upper(p.method) ~ '(CREDIT|DEBIT|CARD|VISA|MASTER|AMEX|DISCOVER)' then 'credit'
              else 'other' end
          from refunds rf join payments p on p.id=rf.payment_id
          where rf.property_id=${session.propertyId}::uuid and upper(trim(p.method)) not in ('BAD DEBT','OTA COMMISSION')
            and rf.effective_date between ${parsed.data.start}::date and ${parsed.data.end}::date
        ) x group by x.date
      `,
      // Room revenue of the rooms counted as sold (in house + charged
      // no-shows), the numerator of ADR and RevPAR, so a booking that has not
      // arrived yet never raises them.
      sql<Array<{ date: string; cents: number }>>`
        select day::date::text as date, ${soldRoomRevenueSql(sql, session.propertyId)} as cents
        from generate_series(${parsed.data.start}::date,${parsed.data.end}::date,'1 day'::interval) as days(day)
      `,
      sql<Array<{ id: string; channel: string; reservations: number; grossRoomRevenueCents: number; commissionCents: number; netRoomRevenueCents: number }>>`
        -- Hotel-industry production view: occupied/posted room nights in the
        -- selected service dates, not arrival-date whole-stay estimates.
        with per_reservation as (
          select r.id as reservation_id,coalesce(bs.id::text,'direct') as id,
            coalesce(nullif(bs.name,''),'Direct') as channel,
            count(distinct c.reservation_room_id)::int as rooms,
            sum(c.amount_cents)::int as range_revenue,
            greatest((select coalesce(sum(all_c.amount_cents),0) from charges all_c join folios all_f on all_f.id=all_c.folio_id where all_f.reservation_id=r.id and all_c.type='Room Rent' and all_c.status='posted'),1)::int as stay_revenue,
            coalesce((select sum(le.debit_cents-le.credit_cents) from ledger_entries le where le.property_id=r.property_id and le.resource_type='ota-commission' and le.resource_id=r.id and le.account='OTA Commission Expense'),0)::int as booked_commission
          from charges c join folios f on f.id=c.folio_id join reservations r on r.id=f.reservation_id
          left join booking_sources bs on bs.id=r.booking_source_id
          where c.property_id=${session.propertyId}::uuid and c.type='Room Rent' and c.status='posted'
            and c.service_date between ${parsed.data.start}::date and ${parsed.data.end}::date
          group by r.id,r.property_id,bs.id,bs.name
        ), allocated as (
          select *,round(booked_commission * range_revenue::numeric / stay_revenue)::int as range_commission from per_reservation
        )
        select id,channel,sum(rooms)::int as reservations,sum(range_revenue)::int as "grossRoomRevenueCents",
          sum(range_commission)::int as "commissionCents",sum(range_revenue-range_commission)::int as "netRoomRevenueCents"
        from allocated group by id,channel order by "grossRoomRevenueCents" desc,channel
      `,
    ]);
    const soldByDate = new Map(soldRevenue.map((day) => [day.date, day.cents]));
    // Days with payments but no posted revenue still get a row.
    const byDate = new Map(dailyPayments.map((day) => [day.date, day]));
    const ledgerDates = new Set(rows.map((row) => row.date));
    const allRows = [...rows, ...dailyPayments.filter((day) => !ledgerDates.has(day.date)).map((day) => ({ date: day.date, roomRevenueCents: 0, taxCents: 0, miscellaneousRevenueCents: 0 }))]
      .sort((left, right) => right.date.localeCompare(left.date));
    const records = summarizeRevenueLedger(allRows).map((record) => {
      const day = byDate.get(record.date);
      return { ...record, soldRoomRevenueCents: soldByDate.get(record.date) ?? 0, cashCents: day?.cashCents ?? 0, creditCents: day?.creditCents ?? 0, directBillCents: day?.directBillCents ?? 0, otherPaymentCents: day?.otherPaymentCents ?? 0 };
    });
    return Response.json({ records, paymentBreakdown, reservationSources, channelCommission, soldRoomRevenueCents: soldRevenue.reduce((sum, day) => sum + day.cents, 0) });
  } catch (error) { return propertyAccessResponse(error); }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
