import type { Sql, TransactionSql } from "postgres";

import { downloadPrivateBytes, uploadPrivateBytes } from "@/server/storage/private-files";

const tableOrder = [
  "property_settings","loyalty_programs","employees","bank_accounts","card_terminals","card_settlements","property_tasks","room_types","rooms","rate_calendar","maintenance_schedules","guests","guest_remarks","guest_identities","guest_payment_sources","guest_vehicles","loyalty_memberships","loyalty_campaigns","loyalty_campaign_members","loyalty_reminders","loyalty_push_subscriptions",
  "companies","company_contacts","company_room_rates","booking_sources","promotions","promotion_room_types","tax_definitions","charge_types",
  "registration_rule_versions","reservations","reservation_rooms","reservation_guests","dnr_overrides","registration_acceptances","nightly_rates",
  "reservation_promotions","room_moves","reservation_activity","loyalty_rewards","loyalty_transactions","loyalty_wallet_passes","lost_found_items","document_sequences","folios","terminal_payments","charges","charge_taxes",
  "house_accounts","house_account_charges","payments","payment_allocations","refunds","folio_transfers",
  "security_deposits","deposit_transactions","invoices","invoice_lines","invoice_payment_allocations","company_credits","business_days","cash_shifts",
  "cash_drops","cash_shift_transactions","paid_outs","housekeeping_records","maintenance_orders","time_entries","pay_periods","payroll_entries","vendors","expenses","bank_statement_imports","bank_statement_transactions","expense_category_rules",
  "recurring_expenses","night_audit_runs","report_definitions","guest_import_jobs","backup_jobs","retention_tombstones","notifications","attachments","email_import_entries",
  "change_events","ledger_entries","cash_movements",
] as const;

// These records define the property rather than its day-to-day activity. A
// reset must keep them so the motel does not need to be configured again.
const settingsTables = new Set<string>([
  "property_settings", "loyalty_programs", "loyalty_campaigns", "employees", "bank_accounts", "card_terminals", "room_types", "rooms", "booking_sources",
  "promotions", "promotion_room_types", "tax_definitions", "charge_types",
  "registration_rule_versions", "document_sequences", "rate_calendar", "maintenance_schedules",
  "companies", "company_contacts", "company_room_rates",
]);

export type TenantBackup = {
  schemaVersion: "2026-10-16.1";
  propertyId: string;
  createdAt: string;
  property: Record<string, unknown>;
  tables: Record<string, Array<Record<string, unknown>>>;
  files: Array<{ storageKey: string; mimeType: string; base64: string }>;
};

export async function createTenantBackup(sql: Sql, propertyId: string): Promise<TenantBackup> {
  const [property] = await sql<Array<Record<string, unknown>>>`select * from properties where id=${propertyId}::uuid`;
  if (!property) throw new Error("Hotel not found.");
  const tables: TenantBackup["tables"] = {};
  for (const table of tableOrder) {
    const rows = await sql.unsafe<Array<Record<string, unknown>>>(`select * from "${table}" where property_id = $1`, [propertyId]);
    if (table === "guest_identities") {
      tables[table] = rows.map((row) => {
        // Guest ID photos are not kept: a backup holds the ID details only.
        return { ...row, storage_key: null };
      });
    } else tables[table] = rows;
  }
  const keys = new Map<string, string>();
  for (const row of tables.expenses ?? []) if (row.receipt_storage_key) keys.set(String(row.receipt_storage_key), "application/octet-stream");
  for (const row of tables.attachments ?? []) if (row.storage_key) keys.set(String(row.storage_key), String(row.mime_type ?? "application/octet-stream"));
  const files: TenantBackup["files"] = [];
  for (const [storageKey, mimeType] of keys) {
    const bytes = await downloadPrivateBytes(storageKey);
    files.push({ storageKey, mimeType, base64: Buffer.from(bytes).toString("base64") });
  }
  return { schemaVersion: "2026-10-16.1", propertyId, createdAt: new Date().toISOString(), property, tables, files };
}

export function validateTenantBackup(value: unknown, propertyId: string): asserts value is TenantBackup {
  if (!value || typeof value !== "object") throw new Error("Backup file is invalid.");
  const backup = value as Partial<TenantBackup>;
  if (backup.schemaVersion !== "2026-10-16.1" || backup.propertyId !== propertyId || !backup.tables || !Array.isArray(backup.files)) {
    throw new Error("This backup does not match the selected hotel or schema version.");
  }
}

export async function restoreTenantBackup(tx: TransactionSql<Record<string, never>>, backup: TenantBackup) {
  const excluded = new Set(["property_memberships", "backup_jobs"]);
  for (const table of [...tableOrder].reverse()) {
    if (excluded.has(table)) continue;
    await tx.unsafe(`delete from "${table}" where property_id = $1`, [backup.propertyId]);
  }
  for (const table of tableOrder) {
    if (excluded.has(table)) continue;
    const rows = backup.tables[table] ?? [];
    if (!rows.length) continue;
    const validColumns = await tx<Array<{ columnName: string }>>`
      select column_name as "columnName" from information_schema.columns where table_schema='public' and table_name=${table}
    `;
    const allowed = new Set(validColumns.map((column) => column.columnName));
    // Every restored row belongs to this hotel, whatever the file says: an
    // edited backup must never write into another hotel's data.
    const sanitized = rows
      .filter((row) => row && typeof row === "object" && (row.property_id === undefined || row.property_id === backup.propertyId))
      .map((row) => {
        const clean: Record<string, unknown> = { ...Object.fromEntries(Object.entries(row).filter(([key]) => allowed.has(key))), ...(allowed.has("property_id") ? { property_id: backup.propertyId } : {}) };
        // A file reference outside this hotel's folder is dropped.
        for (const key of ["storage_key", "receipt_storage_key"]) if (clean[key] != null && !ownStorageKey(backup.propertyId, clean[key])) clean[key] = null;
        // An older backup's guest ID photos are never brought back.
        if (table === "guest_identities") clean.storage_key = null;
        if (table === "attachments" && typeof clean.resource_type === "string" && clean.resource_type.startsWith("guest-id")) return null;
        // The card terminal connection (and its key) is never part of a backup.
        if (table === "terminal_payments") clean.connection_id = null;
        return clean;
      })
      .filter((row): row is Record<string, unknown> => row !== null);
    if (!sanitized.length) continue;
    await tx`insert into ${tx(table)} ${tx(sanitized)}`;
  }
}

export async function resetTenantOperationalData(tx: TransactionSql<Record<string, never>>, propertyId: string) {
  for (const table of [...tableOrder].reverse()) {
    if (settingsTables.has(table)) continue;
    await tx.unsafe(`delete from "${table}" where property_id = $1`, [propertyId]);
  }

  // Rooms and their map positions are setup data, but their service and
  // cleanliness states are operational data. Resetting only the operational
  // tables previously left an OOO/dirty room embedded in both the rooms table
  // and the saved settings JSON, so the dashboard still showed stale counts.
  await tx`update rooms set service_status='rentable', cleanliness_status='clean', updated_at=now() where property_id=${propertyId}::uuid`;
  await tx`
    update property_settings
    set value=jsonb_set(
      value,
      '{rooms}',
      coalesce((
        select jsonb_agg(
          jsonb_set(
            jsonb_set(room, '{serviceStatus}', '"rentable"'::jsonb, true),
            '{housekeepingStatus}', '"clean"'::jsonb, true
          )
        )
        from jsonb_array_elements(coalesce(value->'rooms', '[]'::jsonb)) as room
      ), '[]'::jsonb),
      true
    ),
    updated_at=now()
    where property_id=${propertyId}::uuid and key='application_settings'
  `;
}

/** A stored file path that belongs to this hotel's own folder. */
const ownStorageKey = (propertyId: string, key: unknown) => typeof key === "string" && key.startsWith(`${propertyId}/`) && !key.includes("..") && !key.includes("\\");

export async function restoreTenantFiles(backup: TenantBackup) {
  for (const file of backup.files) {
    if (!ownStorageKey(backup.propertyId, file.storageKey)) continue;
    if (!["image/jpeg", "image/png", "image/webp", "application/pdf", "application/octet-stream"].includes(file.mimeType)) continue;
    await uploadPrivateBytes(file.storageKey, Uint8Array.from(Buffer.from(file.base64, "base64")), file.mimeType);
  }
}
