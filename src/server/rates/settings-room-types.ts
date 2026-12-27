import type { TransactionSql } from "postgres";

type Tx = TransactionSql<Record<string, never>>;

/** A room type as Settings configures it ("room-type-…" id). */
export type ConfiguredRoomType = {
  id: string;
  name: string;
  shortLabel?: string;
  maxOccupancy?: number;
  baseRateCents?: number;
  active?: boolean;
};

type RoomTypeRow = { id: string; baseRateCents: number; active: boolean };

/**
 * The database room type for one Settings room type. Each Settings type has
 * its own row, linked by settings_id, so two types with the same name (a
 * smoking and a non-smoking "Standard 1 King") stay apart. A row from before
 * the link existed is claimed by name, once, preferring the same short label.
 */
export async function findSettingsRoomType(tx: Tx, propertyId: string, configured: ConfiguredRoomType): Promise<RoomTypeRow | undefined> {
  const [linked] = await tx<RoomTypeRow[]>`
    select id, base_rate_cents as "baseRateCents", active from room_types
    where property_id=${propertyId}::uuid and settings_id=${configured.id}
    for update
  `;
  if (linked) return linked;
  const [claimed] = await tx<RoomTypeRow[]>`
    update room_types set settings_id=${configured.id}, updated_at=now()
    where id = (
      select id from room_types
      where property_id=${propertyId}::uuid and settings_id is null and name=${configured.name.trim()}
      order by (short_label = ${configured.shortLabel?.trim() ?? ""}) desc, created_at
      limit 1 for update
    )
    returning id, base_rate_cents as "baseRateCents", active
  `;
  return claimed;
}

const label = (configured: ConfiguredRoomType) => configured.shortLabel?.trim() || configured.name.trim();

/** Creates the row for a Settings room type that has none yet. */
export async function insertSettingsRoomType(tx: Tx, propertyId: string, configured: ConfiguredRoomType, sortOrder = 0): Promise<RoomTypeRow> {
  const [created] = await tx<RoomTypeRow[]>`
    insert into room_types (property_id,settings_id,name,short_label,max_occupancy,base_rate_cents,active,sort_order)
    values (${propertyId}::uuid,${configured.id},${configured.name.trim()},${label(configured)},${Math.max(1, configured.maxOccupancy ?? 1)},
      ${Math.max(0, configured.baseRateCents ?? 0)},${configured.active !== false},${sortOrder})
    returning id, base_rate_cents as "baseRateCents", active
  `;
  return created;
}

/** Settings save: create or update the row so it matches Settings. */
export async function saveSettingsRoomType(tx: Tx, propertyId: string, configured: ConfiguredRoomType, sortOrder: number) {
  const existing = await findSettingsRoomType(tx, propertyId, configured);
  if (!existing) return (await insertSettingsRoomType(tx, propertyId, configured, sortOrder)).id;
  await tx`
    update room_types set name=${configured.name.trim()}, short_label=${label(configured)}, max_occupancy=${Math.max(1, configured.maxOccupancy ?? 1)},
      base_rate_cents=${Math.max(0, configured.baseRateCents ?? 0)}, active=${configured.active !== false}, sort_order=${sortOrder}, updated_at=now()
    where id=${existing.id}::uuid
  `;
  return existing.id;
}
