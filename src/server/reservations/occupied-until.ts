/**
 * The day a stay gives its room back (exclusive), as a SQL expression on a
 * `reservations` row.
 *
 * Normally that is the checkout date (a day-use stay holds its arrival day).
 * A guest still checked in after their checkout date (an overdue departure)
 * is still in the room: it stays taken through tonight, the open business
 * day, until the front desk checks them out or extends the stay. Without
 * this, an overdue guest's room was offered as available and could be sold
 * twice.
 *
 * `alias` is the reservations alias in the surrounding query (for example
 * "rs"); it is a code constant, never user input.
 */
export function occupiedUntilSql(alias: string) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  return `greatest(${alias}.departure_date, ${alias}.arrival_date + 1, (
    select bd.business_date + 1 from business_days bd
    where bd.property_id=${alias}.property_id and bd.status='open'
      and ${alias}.status='checked_in' and ${alias}.departure_date < bd.business_date
    order by bd.business_date limit 1
  ))`;
}
