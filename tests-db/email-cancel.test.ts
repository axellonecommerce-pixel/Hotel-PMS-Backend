// B2: a cancellation email cannot be marked Done while its booking is still
// active, unless staff choose "anyway"; cancelling the booking clears it.
import "./guard";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import postgres from "postgres";
const SRC = import.meta.dir.replace(/\/tests-db$/, "/src");

const F = "66666666-6666-4666-8666-666666666666";
mock.module(`${SRC}/server/auth/property-session.ts`, () => ({
  verifiedAuthUserId: async () => "00000000-0000-4000-8000-000000000000",
  requirePropertySession: async () => ({ propertyId: F, authUserId: "00000000-0000-4000-8000-000000000000", role: "owner" }),
  propertyAccessResponse: (error: unknown) => { console.error(error); return Response.json({ error: String(error) }, { status: 500 }); },
}));
// The local SQLite demo client is not used here (and does not load under Bun).
mock.module(`${SRC}/server/db/client.ts`, () => ({ db: {} }));
const imports = await import(`${SRC}/app/api/email-imports/route.ts`);
const release = await import(`${SRC}/app/api/reservations/[reservationId]/release/route.ts`);
const sql = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });

type Entry = { messageId: string; status: string; reservationStatus?: string; reservationVersion?: number; confirmationNumber?: string };
const call = async (handler: (request: Request, context?: unknown) => Promise<Response>, method: string, body?: unknown, context?: unknown) => {
  const response = await handler(new Request("http://x/api/email-imports", { method, headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: body ? JSON.stringify(body) : undefined }), context);
  return { status: response.status, body: await response.json() as { entries?: Entry[]; stillActive?: boolean; error?: string } };
};
const entry = (entries: Entry[] | undefined, id: string) => entries?.find((item) => item.messageId === id);
let reservationId: string;

async function addEntry(messageId: string, kind: string, reservation: string | null) {
  const value = { messageId, receivedAt: "2026-12-18T18:30:28.000Z", processedAt: "2026-12-18T18:31:00.000Z", status: "review", kind, channel: "Booking.com", provider: "Stayflexi",
    confirmation: `SF-${messageId}`, reason: "Booking.com cancelled booking. Open reservation and cancel it.", reservationId: reservation ?? undefined };
  await sql`insert into email_import_entries (property_id,message_id,status,confirmation,processed_at,entry) values (${F}::uuid,${messageId},'review',${value.confirmation},${value.processedAt}::timestamptz,${sql.json(value)})`;
}

beforeAll(async () => {
  await sql`insert into properties select (jsonb_populate_record(null::properties, to_jsonb(p) || jsonb_build_object('id',${F}::text,'name','Cancel Test'))).* from properties p where p.id='11111111-1111-4111-8111-111111111111' on conflict (id) do nothing`;
  await sql`insert into business_days (property_id,business_date,status,opened_at) values (${F}::uuid,'2026-12-18','open',now())`;
  const [type] = await sql`insert into room_types (property_id,name,short_label,max_occupancy,base_rate_cents) values (${F}::uuid,'King','K',2,9000) returning id`;
  const [guest] = await sql`insert into guests(property_id,first_name,last_name) values(${F}::uuid,'Cam','Cancel') returning id`;
  [{ id: reservationId }] = await sql`insert into reservations(property_id,main_guest_id,confirmation_number,status,arrival_date,departure_date,tax_rate_basis_points,currency_code) values(${F}::uuid,${guest.id}::uuid,'PMS-CANCEL-1','reserved','2026-12-20','2026-12-26',0,'USD') returning id`;
  await sql`insert into reservation_rooms (property_id,reservation_id,room_type_id,status) values (${F}::uuid,${reservationId}::uuid,${type.id}::uuid,'reserved')`;
  await sql`insert into folios (property_id,reservation_id,number,name,status) values (${F}::uuid,${reservationId}::uuid,'F-CANCEL-1','Guest','open')`;
  await addEntry("cancel-active", "cancelled", reservationId);
  await addEntry("cancel-unknown", "cancelled", null);
});

afterAll(async () => { await sql.end(); });

test("the import list says the booking is still reserved", async () => {
  const { body } = await call(imports.GET, "GET");
  const item = entry(body.entries, "cancel-active");
  expect(item?.reservationStatus).toBe("reserved");
  expect(item?.confirmationNumber).toBe("PMS-CANCEL-1");
  expect(item?.reservationVersion).toBeGreaterThan(0);
});

test("Done is refused while the cancelled booking is still active", async () => {
  const { status, body } = await call(imports.PATCH, "PATCH", { messageId: "cancel-active" });
  expect(status).toBe(409);
  expect(body.stillActive).toBe(true);
  expect(body.error).toContain("PMS-CANCEL-1 is still active");
  expect(entry(body.entries, "cancel-active")?.status).toBe("review");
});

test("a cancellation for a booking not found here can still be marked Done", async () => {
  const { status, body } = await call(imports.PATCH, "PATCH", { messageId: "cancel-unknown" });
  expect(status).toBe(200);
  expect(entry(body.entries, "cancel-unknown")?.status).toBe("resolved");
});

test("after cancelling the booking, Done goes through", async () => {
  const listed = entry((await call(imports.GET, "GET")).body.entries, "cancel-active")!;
  const cancelled = await call(release.POST, "POST", { expectedVersion: listed.reservationVersion, action: "cancel", note: "Booking.com cancelled by email." }, { params: Promise.resolve({ reservationId }) });
  expect(cancelled.status).toBe(200);
  const [reservation] = await sql`select status from reservations where id=${reservationId}::uuid`;
  expect(reservation.status).toBe("cancelled");
  const { status, body } = await call(imports.PATCH, "PATCH", { messageId: "cancel-active" });
  expect(status).toBe(200);
  const done = entry(body.entries, "cancel-active");
  expect(done?.status).toBe("resolved");
  // The stored entry keeps no copy of the booking's live state.
  const [stored] = await sql`select entry from email_import_entries where property_id=${F}::uuid and message_id='cancel-active'`;
  expect(stored.entry.reservationStatus).toBeUndefined();
});

test("Mark done anyway resolves even while the booking is active", async () => {
  await sql`update reservations set status='reserved' where id=${reservationId}::uuid`;
  await sql`update email_import_entries set status='review', entry=entry || '{"status":"review"}'::jsonb where property_id=${F}::uuid and message_id='cancel-active'`;
  expect((await call(imports.PATCH, "PATCH", { messageId: "cancel-active" })).status).toBe(409);
  const { status, body } = await call(imports.PATCH, "PATCH", { messageId: "cancel-active", anyway: true });
  expect(status).toBe(200);
  expect(entry(body.entries, "cancel-active")?.status).toBe("resolved");
});

// B3: an Expedia email whose guest name could not be read is added with the
// name staff type in (read from Expedia Partner Central).
test("a booking with no readable name is added with the typed name", async () => {
  await sql`insert into property_settings (property_id,key,value) values (${F}::uuid,'application_settings',${sql.json({ roomTypes: [{ id: "room-type-k", name: "King", shortLabel: "K", maxOccupancy: 2, baseRate: 90, active: true }], rooms: [{ number: "201", roomTypeId: "room-type-k" }] })}) on conflict (property_id,key) do update set value=excluded.value`;
  await sql`insert into booking_sources (property_id,name,type) values (${F}::uuid,'Expedia','OTA') on conflict do nothing`;
  const [king] = await sql`select id from room_types where property_id=${F}::uuid and name='King'`;
  await sql`update room_types set settings_id='room-type-k' where id=${king.id}::uuid`;
  await sql`insert into rooms (property_id,room_type_id,number,floor) values (${F}::uuid,${king.id}::uuid,'201','2')`;
  const booking = { provider: "Expedia", kind: "new", channel: "Expedia", confirmation: "2628000001", firstName: "", lastName: "", checkIn: "2026-12-21", checkout: "2026-12-23",
    adults: 1, children: 0, rooms: 1, roomTypeName: "King", nightlyRatesCents: [9000, 9000], subtotalCents: 18000 };
  const value = { messageId: "expedia-noname", receivedAt: "2026-12-18T18:30:28.000Z", processedAt: "2026-12-18T18:31:00.000Z", status: "review", kind: "new", channel: "Expedia", provider: "Expedia",
    confirmation: "2628000001", reason: "The guest's name could not be read.", booking };
  await sql`insert into email_import_entries (property_id,message_id,status,confirmation,processed_at,entry) values (${F}::uuid,'expedia-noname','review','2628000001',${value.processedAt}::timestamptz,${sql.json(value)})`;

  const refused = await call(imports.POST, "POST", { messageId: "expedia-noname" });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain("name");

  const added = await call(imports.POST, "POST", { messageId: "expedia-noname", firstName: " Pat ", lastName: "Lee" });
  expect(added.status).toBe(200);
  expect(entry(added.body.entries, "expedia-noname")?.status).toBe("imported");
  const [guest] = await sql`select g.first_name, g.last_name from reservations r join guests g on g.id=r.main_guest_id where r.property_id=${F}::uuid and r.id=${(added.body as { reservationId?: string }).reservationId!}::uuid`;
  expect([guest.first_name, guest.last_name]).toEqual(["Pat", "Lee"]);
});
