import { createHash } from "node:crypto";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withRequestContext } from "@/server/db/request-context";

export const dynamic = "force-dynamic";

// Tables added by newer migrations are only fingerprinted once they exist, so
// deploying the API before a migration never breaks live sync on every screen.
let cashMovementsReady = false;
async function hasCashMovements() {
  if (cashMovementsReady) return true;
  const [row] = await productionSql()<Array<{ ready: boolean }>>`select to_regclass('public.cash_movements') is not null and to_regclass('public.bank_accounts') is not null and to_regclass('public.card_settlements') is not null and to_regclass('public.terminal_payments') is not null and to_regclass('public.card_terminals') is not null as ready`;
  cashMovementsReady = row.ready;
  return cashMovementsReady;
}

/**
 * A short fingerprint of the property's operational data. Every screen polls
 * it; when it changes (any user or device saved something), screens reload.
 * Each part is the latest change time and row count of a table, so inserts,
 * edits and deletes all move it. `areas` holds one fingerprint per area so
 * screens reload only what changed; `version` covers them all.
 */
async function routeGET(request: Request) {
  try {
    // Every role can view reports, so every signed-in device can sync.
    const session = await requirePropertySession(request, "property.read");
    if (!hasProductionDatabase()) return Response.json({ version: "local" });
    const id = session.propertyId;
    const sql = productionSql();
    const cashMovements = await hasCashMovements()
      ? sql`(select concat(max(created_at), ':', count(*)) from cash_movements where property_id=${id}::uuid) || '|' || coalesce((select concat(max(updated_at), ':', count(*)) from bank_accounts where property_id=${id}::uuid),'') || '|' || coalesce((select concat(max(created_at), ':', count(*)) from card_settlements where property_id=${id}::uuid),'') || '|' || coalesce((select concat(max(updated_at), ':', count(*)) from terminal_payments where property_id=${id}::uuid),'') || '|' || coalesce((select concat(max(updated_at), ':', count(*)) from card_terminals where property_id=${id}::uuid),'')`
      : sql`''`;
    // One fingerprint per area, so a screen reloads only what changed (a
    // payment does not reload guests, settings or housekeeping).
    const [row] = await sql<Array<Record<string, string | null>>>`
      select
        md5(concat_ws('|',
          (select concat(max(updated_at), ':', count(*)) from reservations where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from reservation_rooms where property_id=${id}::uuid))) as stays,
        md5(coalesce((select concat(max(created_at), ':', count(*)) from reservation_activity where property_id=${id}::uuid), '')) as activity,
        md5(coalesce((select concat(max(greatest(created_at,coalesce(read_at,created_at),coalesce(resolved_at,created_at))), ':', count(*), ':', count(*) filter (where resolved_at is null)) from notifications where property_id=${id}::uuid), '')) as notifications,
        md5(concat_ws('|',
          (select concat(max(created_at), ':', count(*)) from payments where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*), ':', sum(amount_cents)) from payment_allocations where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*)) from refunds where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from charges where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from folios where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from security_deposits where property_id=${id}::uuid))) as folios,
        md5(concat_ws('|',
          (select concat(max(updated_at), ':', count(*)) from guests where property_id=${id}::uuid),
          (select count(*) from guest_identities where property_id=${id}::uuid and deleted_at is null),
          (select concat(max(updated_at), ':', count(*)) from guest_vehicles where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*)) from guest_payment_sources where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from loyalty_memberships where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*), ':', coalesce(sum(nights_delta),0)) from loyalty_transactions where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from loyalty_rewards where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*)) from loyalty_reminders where property_id=${id}::uuid))) as guests,
        md5(concat_ws('|',
          (select concat(max(updated_at), ':', count(*)) from rooms where property_id=${id}::uuid),
          (select count(*) from housekeeping_records where property_id=${id}::uuid))) as rooms,
        md5(concat_ws('|',
          (select max(updated_at)::text from property_settings where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from loyalty_programs where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from loyalty_campaigns where property_id=${id}::uuid),
          (select concat(max(assigned_at), ':', count(*)) from loyalty_campaign_members where property_id=${id}::uuid),
          -- Booking emails (Needs review on Arrivals, room names in Online Bookings).
          (select concat(max(updated_at), ':', count(*)) from email_import_entries where property_id=${id}::uuid))) as settings,
        md5(coalesce((select concat(max(updated_at), ':', count(*)) from maintenance_orders where property_id=${id}::uuid), '')) as maintenance,
        md5(coalesce((select concat(max(updated_at), ':', count(*)) from property_tasks where property_id=${id}::uuid), '')) as tasks,
        md5(concat_ws('|',
          (select concat(max(updated_at), ':', count(*)) from companies where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from invoices where property_id=${id}::uuid))) as companies,
        md5(concat_ws('|',
          (select string_agg(concat(business_date, status), ',' order by business_date) from business_days where property_id=${id}::uuid),
          (select concat(max(started_at), ':', count(*)) from night_audit_runs where property_id=${id}::uuid))) as day,
        md5(concat_ws('|',
          (select string_agg(concat(id, status), ',' order by id) from cash_shifts where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*)) from cash_drops where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*)) from paid_outs where property_id=${id}::uuid),
          ${cashMovements})) as cash,
        md5(concat_ws('|',
          (select concat(max(updated_at), ':', count(*)) from lost_found_items where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from expenses where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from house_accounts where property_id=${id}::uuid),
          (select concat(max(created_at), ':', count(*)) from house_account_charges where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from rate_calendar where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from employees where property_id=${id}::uuid),
          (select concat(max(updated_at), ':', count(*)) from payroll_entries where property_id=${id}::uuid))) as money
    `;
    const areas = Object.fromEntries(Object.entries(row).map(([area, hash]) => [area, hash ?? ""]));
    const version = createHash("md5").update(Object.values(areas).join("|")).digest("hex");
    return Response.json({ version, areas }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
