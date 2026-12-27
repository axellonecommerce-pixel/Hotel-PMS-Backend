import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { TransactionSql } from "postgres";

import { db } from "@/server/db/client";
import { calculateCommissionCents, calculateOtaBreakdown, otaCommissionApplies, otaCommissionRules } from "@/domain/rules/commission";
import { applyStackedPromotions, closedCheckInMessage, type Promotion } from "@/domain/rules/reservation-lifecycle";
import { canUseRateCode } from "@/domain/rules/rate-code";
import { calculateTaxCents } from "@/domain/rules/tax";
import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { bookingChannels, companies, guests, reservationCharges, reservationRooms, reservations, rooms, roomTypes } from "@/server/db/schema";
import { profileDate } from "@/server/guests/profile-dates";
import { recordChange } from "@/server/realtime/change-events";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import type { PropertySession } from "@/server/auth/authorization";
import { allocateProductionDocumentNumber, postProductionLedger, propertyBusinessDate, reversalBusinessDate } from "@/server/finance/production-finance";
import { readReservationCommission, setReservationCommission } from "@/server/finance/ota-commission";
import { depositView, type DepositRecord, type DepositTransactionRecord } from "@/server/deposits/deposit-view";
import { addDays, rateCalendarDays, rateCalendarRestriction } from "@/server/rates/rate-calendar";
import { roomInventory } from "@/server/rates/inventory";
import { describeNoteChanges, logReservationActivity, money } from "@/server/activity/reservation-activity";
import { withRequestContext } from "@/server/db/request-context";
import { occupiedUntilSql } from "@/server/reservations/occupied-until";
import { findSettingsRoomType, insertSettingsRoomType } from "@/server/rates/settings-room-types";

/**
 * The operational UI needs a real property-scoped read model after refresh.
 * This intentionally returns the compact list shape used by the front desk;
 * details remain loaded by the reservation workspace as that API expands.
 */
async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "reservations.manage");
    if (hasProductionDatabase()) {
      // ?since=<time>: only stays touched after that time (the screen already
      // holds the rest), instead of the motel's whole history on every change.
      // Reservations are never deleted, so merging by id is complete.
      const sinceParam = new URL(request.url).searchParams.get("since");
      const since = sinceParam && !Number.isNaN(Date.parse(sinceParam)) ? new Date(Date.parse(sinceParam)).toISOString() : null;
      const sql = productionSql();
      const [{ syncedAt }] = await sql<Array<{ syncedAt: string }>>`select now()::text as "syncedAt"`;
      const touched = since ? sql`and (
          r.updated_at > ${since}::timestamptz
          or g.updated_at > ${since}::timestamptz
          or exists (select 1 from reservation_rooms x where x.reservation_id=r.id and x.updated_at > ${since}::timestamptz)
          or exists (select 1 from reservation_activity x where x.reservation_id=r.id and x.created_at > ${since}::timestamptz)
          or exists (select 1 from folios f where f.reservation_id=r.id and (f.updated_at > ${since}::timestamptz
                or exists (select 1 from charges c where c.folio_id=f.id and c.updated_at > ${since}::timestamptz)
                or exists (select 1 from payment_allocations pa where pa.folio_id=f.id and pa.created_at > ${since}::timestamptz)))
          or exists (select 1 from payments p where p.reservation_id=r.id and (p.created_at > ${since}::timestamptz
                or exists (select 1 from refunds rf where rf.payment_id=p.id and rf.created_at > ${since}::timestamptz)))
          or exists (select 1 from reservation_rooms x join security_deposits d on d.reservation_room_id=x.id where x.reservation_id=r.id
                and (d.updated_at > ${since}::timestamptz or exists (select 1 from deposit_transactions dt where dt.deposit_id=d.id and dt.created_at > ${since}::timestamptz)))
          or exists (select 1 from reservation_guests rg join guests eg on eg.id=rg.guest_id where rg.reservation_id=r.id and eg.updated_at > ${since}::timestamptz)
          or exists (select 1 from ledger_entries le where le.property_id=r.property_id and le.resource_id=r.id and le.created_at > ${since}::timestamptz)
        )` : sql``;
      const records = await sql<Array<{
        id: string; version: number; confirmationNumber: string; guestId: string; firstName: string; lastName: string; phone: string | null; room: string | null; companyId: string | null; companyName: string | null;
        checkInDate: string; checkoutDate: string; source: string | null; status: string; rateCode: string | null; otaPaymentStatus: string | null;
        taxRateBasisPoints: number; taxExempt: boolean; adults: number; children: number; petCount: number; servicePetCount: number; roomRentCents: number; roomTaxCents: number | null; balanceCents: number; checkedOutDate: string | null; bookedDate: string; rawNotes: string | null; commissionBasisPoints: number; commissionCents: number; commissionPaidCents: number; collectedCents: number; noShowFeeCents: number;
        deposit: (DepositRecord & { transactions: DepositTransactionRecord[] }) | null;
        reservationRooms: Array<{ id: string; roomNumber: string | null; roomTypeId: string; roomTypeSettingsId: string | null; roomTypeName: string | null; status: string; guestId: string | null; guestName: string | null }>;
        extraGuests: Array<{ id: string; name: string; driverLicenseNumber: string | null }>;
      }>>`
        select r.id,r.version,r.confirmation_number as "confirmationNumber",r.main_guest_id as "guestId",r.company_id as "companyId",(select c.name from companies c where c.id=r.company_id) as "companyName",g.first_name as "firstName",g.last_name as "lastName",g.phone,
          rr.room_number as room,r.arrival_date::text as "checkInDate",r.departure_date::text as "checkoutDate",
          (select to_char(max(rrx.checked_out_at at time zone p.timezone),'YYYY-MM-DD') from reservation_rooms rrx join properties p on p.id=r.property_id where rrx.reservation_id=r.id) as "checkedOutDate",
          (select to_char(r.created_at at time zone p.timezone,'YYYY-MM-DD') from properties p where p.id=r.property_id) as "bookedDate",
          r.notes as "rawNotes",
          coalesce(bs.name,case when r.notes like '{%' then r.notes::jsonb->>'source' end,'Direct') as source,
          case when r.notes like '{%' then r.notes::jsonb->>'rateCode' end as "rateCode",
          r.status,r.ota_payment_status as "otaPaymentStatus",r.tax_rate_basis_points as "taxRateBasisPoints",r.tax_exempt as "taxExempt",coalesce(bs.commission_basis_points,0)::int as "commissionBasisPoints",
          coalesce((case when r.notes like '{%' then r.notes::jsonb->>'adults' end)::int,1) as adults,coalesce((case when r.notes like '{%' then r.notes::jsonb->>'children' end)::int,0) as children,
          coalesce((case when r.notes like '{%' then r.notes::jsonb->>'petCount' end)::int,0) as "petCount",coalesce((case when r.notes like '{%' then r.notes::jsonb->>'servicePetCount' end)::int,0) as "servicePetCount",
          coalesce((select sum(nr.final_rate_cents) from nightly_rates nr join reservation_rooms rrx on rrx.id=nr.reservation_room_id where rrx.reservation_id=r.id),0)::int as "roomRentCents",
          -- Tax actually posted on each night's room charge (rounded per night).
          (select sum(ct.amount_cents) from charge_taxes ct join charges c on c.id=ct.charge_id join reservation_rooms rrt on rrt.id=c.reservation_room_id
            where rrt.reservation_id=r.id and c.type='Room Rent' and c.status='posted')::int as "roomTaxCents",
          coalesce((select sum(le.debit_cents-le.credit_cents) from ledger_entries le where le.property_id=r.property_id and le.resource_type='ota-commission' and le.resource_id=r.id and le.account='OTA Commission Expense'),0)::int as "commissionCents",
          coalesce((select sum(le.debit_cents) from ledger_entries le where le.property_id=r.property_id and le.resource_type='ota-commission-paid' and le.resource_id=r.id and le.account='Commission Payable'),0)::int as "commissionPaidCents",
          -- Latest security deposit and its charges / releases.
          (select json_build_object('id',d.id,'amountCents',d.amount_cents,'method',d.method,'status',d.status,'createdAt',d.created_at::text,
              'transactions',coalesce((select json_agg(json_build_object('id',dt.id,'type',dt.type,'amountCents',dt.amount_cents,'reason',dt.reason,'note',dt.note,'createdAt',dt.created_at::text) order by dt.created_at) from deposit_transactions dt where dt.deposit_id=d.id),'[]'::json))
            from security_deposits d join reservation_rooms rrd on rrd.id=d.reservation_room_id
            where rrd.reservation_id=r.id order by d.created_at desc limit 1) as deposit,
          -- Money actually collected for the stay (not the OTA's own commission settlement).
          coalesce((select sum(pa.amount_cents) from payment_allocations pa join folios f on f.id=pa.folio_id join payments pay on pay.id=pa.payment_id
            where f.reservation_id=r.id and upper(pay.method)<>'OTA COMMISSION'),0)::int as "collectedCents",
          coalesce((select sum(c.amount_cents) from charges c join folios f on f.id=c.folio_id where f.reservation_id=r.id and c.type='No-show Fee' and c.status='posted'),0)::int as "noShowFeeCents",
          (coalesce((select sum(c.amount_cents+coalesce((select sum(ct.amount_cents) from charge_taxes ct where ct.charge_id=c.id),0)) from charges c join folios f on f.id=c.folio_id where f.reservation_id=r.id and c.status='posted'),0)
            - coalesce((select sum(pa.amount_cents) from payment_allocations pa join folios f on f.id=pa.folio_id where f.reservation_id=r.id),0))::int as "balanceCents",
          coalesce((select json_agg(json_build_object('id',rrx.id,'roomNumber',room.number,'roomTypeId',rrx.room_type_id,'roomTypeSettingsId',rt.settings_id,'roomTypeName',rt.name,'status',rrx.status,
              'guestId',(select rg.guest_id from reservation_guests rg where rg.reservation_room_id=rrx.id order by rg."primary" desc, rg.id limit 1),
              'guestName',(select concat(g.first_name,' ',g.last_name) from reservation_guests rg join guests g on g.id=rg.guest_id where rg.reservation_room_id=rrx.id order by rg."primary" desc, rg.id limit 1)) order by rrx.created_at)
            from reservation_rooms rrx left join rooms room on room.id=rrx.room_id left join room_types rt on rt.id=rrx.room_type_id where rrx.reservation_id=r.id),'[]'::json) as "reservationRooms"
          ,coalesce((select json_agg(json_build_object('id',extra_guest.id,'name',concat(extra_guest.first_name,' ',extra_guest.last_name),'driverLicenseNumber',identity.id_number) order by reservation_guest.id)
            from reservation_guests reservation_guest
            join guests extra_guest on extra_guest.id=reservation_guest.guest_id
            left join guest_identities identity on identity.guest_id=extra_guest.id and identity.deleted_at is null
            where reservation_guest.reservation_id=r.id and reservation_guest."primary"=false),'[]'::json) as "extraGuests"
        from reservations r
        join guests g on g.id=r.main_guest_id
        left join booking_sources bs on bs.id=r.booking_source_id
        left join lateral (select coalesce(room.number,'Unassigned') as room_number from reservation_rooms rrx left join rooms room on room.id=rrx.room_id where rrx.reservation_id=r.id order by rrx.created_at limit 1) rr on true
        where r.property_id=${session.propertyId}::uuid ${touched} order by r.created_at desc
      `;
      // The client compares room types with Settings ids ("room-type-…"), not
      // database uuids. Map each room through its configured room (exact,
      // including smoking variants) and fall back to the type name.
      const [settingsRecord] = await productionSql()<Array<{ value: StoredApplicationSettings | string }>>`
        select value from property_settings where property_id=${session.propertyId}::uuid and key='application_settings'
      `;
      const configured = storedSettings(settingsRecord?.value);
      const settingsRoomTypeId = (room: { roomNumber: string | null; roomTypeId: string; roomTypeSettingsId: string | null; roomTypeName: string | null }) =>
        configured?.rooms?.find((item) => item.number === room.roomNumber)?.roomTypeId
        ?? configured?.roomTypes?.find((type) => type.id === room.roomTypeSettingsId)?.id
        ?? configured?.roomTypes?.find((type) => type.name === room.roomTypeName)?.id
        ?? room.roomTypeId;
      return Response.json({ syncedAt, partial: Boolean(since), reservations: records.map((record) => {
        const nights = Math.max(0, Math.round((new Date(`${record.checkoutDate}T12:00:00Z`).getTime() - new Date(`${record.checkInDate}T12:00:00Z`).getTime()) / 86_400_000));
        const taxCents = record.taxExempt ? 0 : record.roomTaxCents ?? Math.round(record.roomRentCents * record.taxRateBasisPoints / 10_000);
        const status = record.status === "reserved" ? "Reserved" : record.status === "checked_in" ? "Checked In" : record.status === "checked_out" ? "Checked Out" : record.status === "no_show" ? "No Show" : record.status === "cancelled" ? "Cancelled" : record.status;
        const roomStatus = (value: string) => value === "reserved" ? "Reserved" : value === "checked_in" ? "Checked In" : value === "checked_out" ? "Checked Out" : value === "no_show" ? "No Show" : "Cancelled";
        const reservationRooms = (record.reservationRooms ?? []).map((room) => ({ id: room.id, roomNumber: room.roomNumber ?? undefined, roomTypeId: settingsRoomTypeId(room), status: roomStatus(room.status), nightlyRatesCents: [], guestId: room.guestId ?? undefined, guestName: room.guestName ?? undefined }));
        const extraGuests = (record.extraGuests ?? []).map((guest) => ({
          id: guest.id,
          name: guest.name,
          driverLicenseNumber: guest.driverLicenseNumber ?? undefined,
        }));
        const otaPaymentStatus = record.otaPaymentStatus === "Guest Pays Hotel" || record.otaPaymentStatus === "Paid Online" || record.otaPaymentStatus === "Virtual Card Pending"
          ? record.otaPaymentStatus
          : undefined;
        const commissionCents = record.commissionCents;
        // Department remarks saved through PATCH { remark } live in notes.
        let remarks: Record<string, Array<{ id: string; text: string; createdAt: string }>> = {};
        // The website or OTA booking it came from (imported booking email).
        let onlineBooking: unknown;
        try {
          const parsedNotes = record.rawNotes ? JSON.parse(record.rawNotes) : null;
          if (parsedNotes?.remarks && typeof parsedNotes.remarks === "object") remarks = parsedNotes.remarks;
          if (parsedNotes?.online && typeof parsedNotes.online === "object") onlineBooking = parsedNotes.online;
        } catch {
          // Legacy plain-text notes have no structured remarks.
        }
        return {
          onlineBooking,
          bookingRemarkEntries: remarks.booking ?? [], stayRemarkEntries: remarks.stay ?? [],
          housekeepingRemarkEntries: remarks.housekeeping ?? [], otherRemarkEntries: remarks.other ?? [], id: record.id, version: record.version, confirmationNumber: record.confirmationNumber, guestId: record.guestId, firstName: record.firstName, lastName: record.lastName, phone: record.phone ?? "", room: record.room ?? "Unassigned", groupReservation: reservationRooms.length > 1, reservationRooms, extraGuests, checkInDate: record.checkInDate, checkoutDate: record.checkoutDate, checkedOutDate: record.checkedOutDate ?? undefined, bookedDate: record.bookedDate, checkInTime: "3:00 PM", nights, source: record.source ?? "Direct", paymentType: record.companyId ? "Direct Bill" : "Not entered", companyId: record.companyId ?? undefined, company: record.companyName ?? undefined, roomRentCents: record.roomRentCents, taxCents, totalCents: record.roomRentCents + taxCents, balanceCents: record.balanceCents, status, rateCode: record.rateCode ?? undefined, otaPaymentStatus, commissionPercent: record.commissionBasisPoints / 100, commissionCents, commissionPaidCents: record.commissionPaidCents, collectedCents: record.collectedCents, noShowFeeCents: record.noShowFeeCents || undefined, ...depositView(record.deposit, record.deposit?.transactions ?? []), taxRatePercentage: record.taxRateBasisPoints / 100, taxExempt: record.taxExempt, adults: record.adults, children: record.children, petCount: record.petCount, servicePetCount: record.servicePetCount };
      }) });
    }
    const records = await db.query.reservations.findMany({
      where: eq(reservations.propertyId, session.propertyId),
      orderBy: (table, { desc }) => [desc(table.createdAt)],
    });
    const guestIds = records.map((record) => record.guestId);
    const roomIds = records.flatMap((record) => (record.roomId ? [record.roomId] : []));
    const [reservationGuests, reservationRooms] = await Promise.all([
      guestIds.length
        ? db.query.guests.findMany({ where: inArray(guests.id, guestIds) })
        : Promise.resolve([]),
      roomIds.length
        ? db.query.rooms.findMany({ where: inArray(rooms.id, roomIds) })
        : Promise.resolve([]),
    ]);
    const guestsById = new Map(reservationGuests.map((guest) => [guest.id, guest]));
    const roomsById = new Map(reservationRooms.map((room) => [room.id, room]));
    return Response.json({
      reservations: records.map((record) => {
        const guest = guestsById.get(record.guestId);
        const room = record.roomId ? roomsById.get(record.roomId) : undefined;
        const nights = Math.max(0, Math.round((new Date(`${record.departureDate}T12:00:00Z`).getTime() - new Date(`${record.arrivalDate}T12:00:00Z`).getTime()) / 86_400_000));
        const roomRentCents = record.roomRateCents * nights;
        const taxCents = Math.round(roomRentCents * record.taxRateBasisPoints / 10_000);
        return {
          id: record.id,
          version: record.version,
          firstName: guest?.firstName ?? "Unknown",
          lastName: guest?.lastName ?? "Guest",
          phone: guest?.phone ?? "",
          room: room?.number ?? "Unassigned",
          groupReservation: false,
          checkInDate: record.arrivalDate,
          checkoutDate: record.departureDate,
          checkInTime: "3:00 PM",
          nights,
          source: record.source,
          paymentType: record.paymentArrangement === "Credit" ? "Not entered" : record.paymentArrangement,
          roomRentCents,
          taxCents: record.taxExempt ? 0 : taxCents,
          totalCents: roomRentCents + (record.taxExempt ? 0 : taxCents),
          balanceCents: roomRentCents + (record.taxExempt ? 0 : taxCents),
          status: record.status,
          rateCode: record.rateCode ?? undefined,
          taxRatePercentage: record.taxRateBasisPoints / 100,
          taxExempt: record.taxExempt,
          notes: record.notes ?? undefined,
          adults: record.adultCount,
          children: record.childCount,
          petCount: record.petCount,
          servicePetCount: record.servicePetCount,
        };
      }),
    });
  } catch (error) {
    return propertyAccessResponse(error);
  }
}

const cents = z.number().int().nonnegative().max(100_000_000);
export const onlineBookingSchema = z.object({
  provider: z.string().max(40),
  channel: z.string().max(80),
  confirmation: z.string().max(120),
  channelConfirmation: z.string().max(120).optional(),
  /** The room category the guest booked online. */
  roomTypeName: z.string().max(120).optional(),
  bookedAt: z.string().max(80).optional(),
  ratePlan: z.string().max(120).optional(),
  rateCode: z.string().max(80).optional(),
  specialRequest: z.string().max(1000).optional(),
  paymentInstructions: z.string().max(500).optional(),
  /** False until staff confirm or change the PMS room type (the online category did not match one). */
  roomTypeConfirmed: z.boolean(),
  rooms: z.number().int().positive().max(50),
  nightlyRatesCents: z.array(cents).max(400),
  subtotalCents: cents.optional(),
  taxCents: cents.optional(),
  totalCents: cents.optional(),
  commissionCents: cents.optional(),
  netCents: cents.optional(),
  paidCents: cents.optional(),
  receivedAt: z.string().max(40).optional(),
});
export type OnlineBooking = z.infer<typeof onlineBookingSchema>;

const payloadSchema = z.object({
  idType: z.enum(["US Driver License", "Passport", "Other"]),
  idNumber: z.string().trim().min(1),
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  // Only name and ID are required; the rest of the profile is optional.
  dateOfBirth: z.string().default(""),
  idExpires: z.string().default(""),
  addressLine1: z.string().optional(),
  postalCode: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),
  countryCode: z.string().default("+1"),
  phone: z.string().trim().default(""),
  secondaryPhone: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  secondaryEmail: z.string().email().optional().or(z.literal("")),
  companyId: z.string().optional(),
  roomTypeId: z.string().trim().min(1),
  roomCount: z.number().int().positive(),
  roomNumbers: z.array(z.string().trim().min(1)).default([]),
  // A group can mix room types: each extra line is a room type with its own
  // rooms and nightly rates (the main room type is the line above).
  additionalRooms: z.array(z.object({
    roomTypeId: z.string().trim().min(1),
    roomCount: z.number().int().positive().max(50),
    roomNumbers: z.array(z.string().trim().min(1)).default([]),
    baseNightlyRatesCents: z.array(z.number().int().nonnegative()).min(1),
    nightlyRatesCents: z.array(z.number().int().nonnegative()).min(1),
  })).max(49).default([]),
  nightlyExtras: z.array(z.object({
    chargeTypeName: z.string().trim().min(1).max(200),
    amountCents: z.number().int().positive().max(100_000_000),
    /** Null posts to the shared folio; otherwise this is the room's zero-based order. */
    roomIndex: z.number().int().nonnegative().max(49).nullable(),
  })).max(100).default([]),
  dnrOverrideReason: z.string().trim().optional(),
  checkInDate: z.string().min(1),
  checkoutDate: z.string().min(1),
  adults: z.number().int().positive(),
  children: z.number().int().nonnegative(),
  petCount: z.number().int().nonnegative().default(0),
  servicePetCount: z.number().int().nonnegative().default(0),
  rateCode: z.string().trim().min(1),
  baseNightlyRatesCents: z.array(z.number().int().nonnegative()).min(1),
  nightlyRatesCents: z.array(z.number().int().nonnegative()).min(1),
  fixedRateCents: z.number().int().nonnegative().optional(),
  promotionIds: z.array(z.string().trim().min(1)).default([]),
  taxRatePercentage: z.number().nonnegative().max(100),
  taxExempt: z.boolean().default(false),
  taxExemptionReason: z.string().trim().optional(),
  taxExemptionCertificate: z.string().trim().optional(),
  otaPaymentStatus: z.enum(["Guest Pays Hotel", "Paid Online", "Virtual Card Pending"]).optional(),
  // The exact commission from the OTA extranet, replacing the percentage.
  commissionCents: z.number().int().nonnegative().optional(),
  source: z.string().trim().min(1),
  // The website or OTA booking an imported booking email described: its
  // confirmation numbers, room category and price breakdown (kept in notes).
  online: onlineBookingSchema.optional(),
});

function normalizeId(idNumber: string) {
  return idNumber.replace(/\s/g, "").toUpperCase();
}

function normalizePhone(phone: string) {
  return phone.replace(/\D/g, "");
}

/** Compare the stable first/last parts while allowing middle names or suffixes. */
function guestNameKey(firstName: string, lastName: string) {
  const word = (value: string) => value.toLowerCase().match(/[a-z0-9]+/)?.[0] ?? "";
  return `${word(firstName)}|${word(lastName)}`;
}

/**
 * Settings created by older versions used names such as "Walk Inn", while
 * the reservation UI has always used "Walk-In" (and "Motel Website" for
 * Website).  A booking source is a user-facing label, so punctuation or the
 * legacy alias must never make an otherwise valid reservation fail.
 */
function bookingSourceKey(value: string) {
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact === "walkin" || compact === "walkinn") return "walkin";
  if (compact === "website" || compact === "motelwebsite") return "website";
  return compact;
}

export class ReservationRequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type ReservationPayload = z.infer<typeof payloadSchema>;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type StoredRoomType = { id: string; name: string; shortLabel?: string; maxOccupancy?: number; baseRateCents?: number; active?: boolean };
type StoredRoom = { number: string; roomTypeId: string; floor?: number; buildingId?: string; smokingAllowed?: boolean; serviceStatus?: string; housekeepingStatus?: string; mapColumn?: number; mapRow?: number; mapWidth?: number; mapHeight?: number };
type StoredRateCode = { name: string; active?: boolean; roomTypeRates?: Record<string, { nightlyRateCents?: number; additionalAdultCents?: number; childCents?: number }> };
type StoredApplicationSettings = { roomTypes?: StoredRoomType[]; rooms?: StoredRoom[]; rateCodes?: StoredRateCode[] };

function storedSettings(value: StoredApplicationSettings | string | undefined) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as StoredApplicationSettings; }
  catch { return undefined; }
}

async function productionRoomTypeForSettingsId(tx: TransactionSql, propertyId: string, roomTypeId: string) {
  if (uuidPattern.test(roomTypeId)) {
    const [existing] = await tx<Array<{ id: string; baseRateCents: number; active: boolean }>>`select id,base_rate_cents as "baseRateCents",active from room_types where id=${roomTypeId}::uuid and property_id=${propertyId}::uuid for update`;
    if (existing) return existing;
  }
  const [settingsRecord] = await tx<Array<{ value: StoredApplicationSettings | string }>>`select value from property_settings where property_id=${propertyId}::uuid and key='application_settings' for update`;
  const settings = storedSettings(settingsRecord?.value);
  const configuredType = settings?.roomTypes?.find((type) => type.id === roomTypeId);
  if (!configuredType) throw new ReservationRequestError("The selected room type is no longer configured.", 409);
  // Each Settings type has its own row (linked by settings_id), so smoking
  // and non-smoking variants with the same name stay apart.
  const roomType = await findSettingsRoomType(tx, propertyId, configuredType) ?? await insertSettingsRoomType(tx, propertyId, configuredType);
  const configuredRooms = settings?.rooms?.filter((room) => room.roomTypeId === configuredType.id) ?? [];
  for (const room of configuredRooms) {
    // Settings describe the room, but cleanliness and service status are live
    // operational state. Creating a reservation must never turn a dirty room
    // clean or reopen a room that maintenance has blocked.
    await tx`insert into rooms (property_id,room_type_id,number,floor,section,cleanliness_status,service_status,smoking_allowed,active,map_data) values (${propertyId}::uuid,${roomType.id}::uuid,${room.number},${String(room.floor ?? 1)},${room.buildingId || null},${room.housekeepingStatus || 'clean'},${room.serviceStatus === 'non-rentable' ? 'non-rentable' : 'rentable'},${Boolean(room.smokingAllowed)},true,${tx.json({ mapColumn: room.mapColumn, mapRow: room.mapRow, mapWidth: room.mapWidth, mapHeight: room.mapHeight })}) on conflict (property_id,number) do update set room_type_id=excluded.room_type_id,floor=excluded.floor,section=excluded.section,smoking_allowed=excluded.smoking_allowed,map_data=excluded.map_data,updated_at=now()`;
  }
  return roomType;
}

async function validateProductionRateCode(tx: TransactionSql, propertyId: string, rateCodeName: string) {
  const [settingsRecord] = await tx<Array<{ value: StoredApplicationSettings | string }>>`
    select value from property_settings where property_id=${propertyId}::uuid and key='application_settings' for update
  `;
  const rateCodes = storedSettings(settingsRecord?.value)?.rateCodes ?? [];
  // Legacy properties may not have created configurable rate codes yet. RACK
  // is the only safe fallback in that state; every configured rate code must
  // be active and must belong to this property.
  if (!canUseRateCode(rateCodeName, rateCodes)) {
    throw new ReservationRequestError(rateCodes.length ? "Select an active rate code." : "The selected rate code is no longer configured.", 409);
  }
}

async function validatedPromotions(
  tx: TransactionSql,
  propertyId: string,
  roomTypeId: string,
  checkInDate: string,
  checkoutDate: string,
  promotionIds: string[],
): Promise<Promotion[]> {
  if (new Set(promotionIds).size !== promotionIds.length) {
    throw new ReservationRequestError("Select each promotion only once.", 409);
  }
  const selected: Promotion[] = [];
  for (const promotionId of promotionIds) {
    if (!uuidPattern.test(promotionId)) throw new ReservationRequestError("A selected promotion is no longer configured.", 409);
    const [promotion] = await tx<Array<{ id: string; discountType: string; discountValue: number }>>`
      select p.id,p.discount_type as "discountType",p.discount_value as "discountValue"
      from promotions p
      where p.id=${promotionId}::uuid and p.property_id=${propertyId}::uuid and p.active=true
        and p.starts_on <= ${checkInDate}::date and p.ends_on >= ${checkoutDate}::date
        and (${checkoutDate}::date - ${checkInDate}::date) >= p.min_nights
        and (
          not exists (select 1 from promotion_room_types prt where prt.property_id=${propertyId}::uuid and prt.promotion_id=p.id)
          or exists (select 1 from promotion_room_types prt where prt.property_id=${propertyId}::uuid and prt.promotion_id=p.id and prt.room_type_id=${roomTypeId}::uuid)
        )
      for update
    `;
    if (!promotion) throw new ReservationRequestError("A selected promotion is no longer eligible for this stay.", 409);
    if (promotion.discountType === "fixed") selected.push({ type: "fixed", valueCents: promotion.discountValue });
    else if (promotion.discountType === "percentage") selected.push({ type: "percentage", valueBasisPoints: promotion.discountValue });
    else throw new ReservationRequestError("A selected promotion has an invalid discount type.", 409);
  }
  return selected;
}

async function createProductionReservation(request: Request, session: PropertySession) {
  const parsed = payloadSchema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: "Required guest and stay details are missing." }, { status: 400 });
  const payload = parsed.data;
  if (payload.checkoutDate < payload.checkInDate) return Response.json({ error: "Check-out cannot be before check-in." }, { status: 400 });
  if (payload.taxExempt && (!payload.taxExemptionReason || !payload.taxExemptionCertificate)) {
    return Response.json({ error: "Tax-exempt stays require a reason and certificate number." }, { status: 400 });
  }
  try {
    const result = await productionSql().begin(async (tx) => createProductionReservationTransaction(tx, session, payload));
    // A reservation is already durable once the transaction commits. Realtime
    // refresh is a best-effort notification and must never make the client
    // believe that a successfully-created reservation failed.
    try {
      await recordChange({ propertyId: session.propertyId, actorAuthUserId: session.authUserId, entityType: "reservation", entityId: result.reservationId, action: "created", entityVersion: result.version, payload: {} });
    } catch (error) {
      console.error("Reservation change event failed", { propertyId: session.propertyId, reservationId: result.reservationId, error });
    }
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof ReservationRequestError) return Response.json({ error: error.message }, { status: error.status });
    console.error("Production reservation creation failed", { propertyId: session.propertyId, error });
    return Response.json({ error: "Reservation could not be created. Please verify the room and guest details, then try again." }, { status: 500 });
  }
}

type RoomLine = { roomTypeId: string; roomCount: number; roomNumbers: string[]; baseNightlyRatesCents: number[]; nightlyRatesCents: number[] };

/**
 * Check one room-type line of a booking (availability, sell limits, rate
 * calendar, room numbers and promotion pricing) and lock its free rooms.
 * `strictPromotions` rejects a promotion that does not fit the room type;
 * extra group lines simply skip it.
 */
async function checkRoomLine(tx: TransactionSql, session: PropertySession, payload: ReservationPayload, line: RoomLine, strictPromotions: boolean, alreadySold = false) {
  const roomType = await productionRoomTypeForSettingsId(tx, session.propertyId, line.roomTypeId);
  if (!roomType?.active) throw new ReservationRequestError("Select an active room type.", 409);
  const dayUse = payload.checkoutDate === payload.checkInDate;
  const occupiedUntil = dayUse ? addDays(payload.checkInDate, 1) : payload.checkoutDate;
  const stayNights = Math.round((new Date(`${payload.checkoutDate}T12:00:00Z`).getTime() - new Date(`${payload.checkInDate}T12:00:00Z`).getTime()) / 86_400_000);
  const restriction = rateCalendarRestriction(await rateCalendarDays(tx, session.propertyId, line.roomTypeId, payload.checkInDate, occupiedUntil), payload.checkInDate, stayNights);
  // A booking already sold elsewhere (an imported email) is recorded even on a
  // closed date; free rooms are still checked below.
  if (restriction && !alreadySold) throw new ReservationRequestError(restriction, 409);
  // Rooms-to-sell caps set on the Rate Calendar.
  const inventory = (await roomInventory(tx, session.propertyId, payload.checkInDate, addDays(occupiedUntil, -1))).get(line.roomTypeId);
  for (const [date, day] of inventory ?? []) {
    if (!alreadySold && day.sellLimit !== null && day.sold + line.roomCount > day.sellLimit) {
      throw new ReservationRequestError(`Only ${Math.max(0, day.sellLimit - day.sold)} room(s) of this type can be sold on ${date}.`, 409);
    }
  }
  let promotions: Promotion[] = [];
  if (strictPromotions) promotions = await validatedPromotions(tx, session.propertyId, roomType.id, payload.checkInDate, payload.checkoutDate, payload.promotionIds);
  else for (const promotionId of payload.promotionIds) {
    const valid = await validatedPromotions(tx, session.propertyId, roomType.id, payload.checkInDate, payload.checkoutDate, [promotionId]).catch(() => []);
    promotions.push(...valid);
  }
  const roomsForType = await tx<Array<{ id: string; number: string }>>`
    select r.id, r.number from rooms r
    where r.property_id=${session.propertyId}::uuid and r.room_type_id=${roomType.id}::uuid
      and r.active=true and r.service_status='rentable'
      and not exists (
        select 1 from reservation_rooms rr join reservations rs on rs.id=rr.reservation_id
        where rr.room_id=r.id and rr.status in ('reserved','checked_in') and rs.status in ('reserved','checked_in')
          and rs.arrival_date < ${occupiedUntil}::date and ${tx.unsafe(occupiedUntilSql("rs"))} > ${payload.checkInDate}::date
      ) and not exists (
        select 1 from maintenance_orders mo
        where mo.room_id=r.id and mo.rentable=false and mo.status not in ('completed','resolved','cancelled')
          and mo.block_from < ${occupiedUntil}::date
          and mo.block_to >= ${payload.checkInDate}::date
      ) order by r.number for update
  `;
  const selectedRooms = line.roomNumbers.map((number) => roomsForType.find((room) => room.number === number));
  // Rooms may be assigned later (FR-RES-001), so 0..roomCount numbers are valid.
  if (line.roomNumbers.length > line.roomCount || new Set(line.roomNumbers).size !== line.roomNumbers.length || selectedRooms.some((room) => !room)) throw new ReservationRequestError("Select unique rentable room numbers, no more than the rooms requested.", 409);
  // Unassigned bookings hold room-type inventory without a room, so they must
  // be subtracted from the free rooms or the type could be overbooked.
  const [unassigned] = await tx<Array<{ count: number }>>`
    select count(*)::int as count from reservation_rooms rr join reservations rs on rs.id=rr.reservation_id
    where rr.property_id=${session.propertyId}::uuid and rr.room_type_id=${roomType.id}::uuid and rr.room_id is null
      and rr.status in ('reserved','checked_in') and rs.status in ('reserved','checked_in')
      and rs.arrival_date < ${occupiedUntil}::date and ${tx.unsafe(occupiedUntilSql("rs"))} > ${payload.checkInDate}::date
  `;
  if (roomsForType.length - unassigned.count < line.roomCount) throw new ReservationRequestError("That room type no longer has enough inventory for those dates.", 409);
  // A day-use stay is priced as one room charge for its arrival date.
  const nights = dayUse ? 1 : stayNights;
  if (line.baseNightlyRatesCents.length !== nights || line.nightlyRatesCents.length !== nights) throw new ReservationRequestError(dayUse ? "Enter the day-use room rate." : "Enter one nightly rate for every night of the stay.");
  const serverNightlyRatesCents = line.baseNightlyRatesCents.map((rate) => applyStackedPromotions(rate, promotions));
  if (serverNightlyRatesCents.some((rate, index) => rate !== line.nightlyRatesCents[index])) {
    throw new ReservationRequestError("Promotion pricing changed. Review the nightly rates and try again.", 409);
  }
  return { roomType, selectedRooms: selectedRooms as Array<{ id: string; number: string }>, promotions, availableCount: roomsForType.length - unassigned.count, inventory };
}

/**
 * `alreadySold`: the stay was sold by a website or OTA (an imported booking
 * email), so Rate Calendar closings and rooms-to-sell caps do not apply.
 */
export async function createProductionReservationTransaction(tx: TransactionSql, session: PropertySession, payload: ReservationPayload, options: { alreadySold?: boolean } = {}) {
  const closedCheckIn = closedCheckInMessage(payload.checkInDate, await propertyBusinessDate(tx, session.propertyId));
  if (closedCheckIn) throw new ReservationRequestError(closedCheckIn, 409);
  await validateProductionRateCode(tx, session.propertyId, payload.rateCode);
  // Equal dates are a day-use stay: one room charge, and the room is held for
  // its arrival date. Overlap checks treat every day-use stay the same way.
  const dayUse = payload.checkoutDate === payload.checkInDate;
  const stayNights = Math.round((new Date(`${payload.checkoutDate}T12:00:00Z`).getTime() - new Date(`${payload.checkInDate}T12:00:00Z`).getTime()) / 86_400_000);
  const lines: RoomLine[] = [{ roomTypeId: payload.roomTypeId, roomCount: payload.roomCount, roomNumbers: payload.roomNumbers, baseNightlyRatesCents: payload.baseNightlyRatesCents, nightlyRatesCents: payload.nightlyRatesCents }, ...payload.additionalRooms];
  // Lines represent individual rooms, not unique room types. Two rooms of
  // the same type may have different assigned numbers and nightly prices.
  const checkedLines = [];
  for (const [index, line] of lines.entries()) checkedLines.push({ ...line, ...(await checkRoomLine(tx, session, payload, line, index === 0, options.alreadySold)) });
  const assignedRoomIds = checkedLines.flatMap((line) => line.selectedRooms.map((room) => room.id));
  if (new Set(assignedRoomIds).size !== assignedRoomIds.length) throw new ReservationRequestError("Select each room number only once in the group.", 409);
  const requestedByType = new Map<string, number>();
  for (const line of checkedLines) requestedByType.set(line.roomType.id, (requestedByType.get(line.roomType.id) ?? 0) + line.roomCount);
  for (const [roomTypeId, requested] of requestedByType) {
    const matchingLine = checkedLines.find((line) => line.roomType.id === roomTypeId);
    const available = matchingLine?.availableCount ?? 0;
    if (requested > available) throw new ReservationRequestError(`Only ${available} room${available === 1 ? " is" : "s are"} available in one of the selected room types.`, 409);
    for (const [date, day] of matchingLine?.inventory ?? []) {
      if (!options.alreadySold && day.sellLimit !== null && day.sold + requested > day.sellLimit) {
        throw new ReservationRequestError(`Only ${Math.max(0, day.sellLimit - day.sold)} room(s) of this type can be sold on ${date}.`, 409);
      }
    }
  }
  const { roomType } = checkedLines[0];
  const totalRoomCount = lines.reduce((sum, line) => sum + line.roomCount, 0);
  if (payload.companyId) {
    const [company] = await tx<Array<{ id: string; status: string }>>`select id,status from companies where id=${payload.companyId}::uuid and property_id=${session.propertyId}::uuid`;
    if (!company || company.status !== "active") throw new ReservationRequestError("Select an active company for Direct Bill.");
  }
  const normalizedId = normalizeId(payload.idNumber);
  const [identity] = await tx<Array<{ guestId: string; guestStatus: string; firstName: string; lastName: string; roomPreferences: unknown; address: unknown }>>`
    select gi.guest_id as "guestId",g.guest_status as "guestStatus",g.first_name as "firstName",g.last_name as "lastName",g.room_preferences as "roomPreferences",g.address
    from guest_identities gi join guests g on g.id=gi.guest_id
    where gi.property_id=${session.propertyId}::uuid and gi.id_type=${payload.idType}
      and gi.normalized_id_number=${normalizedId} and gi.deleted_at is null for update
  `;
  if (identity && guestNameKey(identity.firstName, identity.lastName) !== guestNameKey(payload.firstName, payload.lastName)) {
    throw new ReservationRequestError(`This scanned ID belongs to ${identity.firstName} ${identity.lastName}. Use that guest or scan ${payload.firstName} ${payload.lastName}'s own ID; the existing guest and reservations were not changed.`, 409);
  }
  if (identity?.guestStatus === "do_not_rent" && !payload.dnrOverrideReason) throw new ReservationRequestError("Enter a reason to override the Do Not Rent warning.", 403);
  let guestId = identity?.guestId;
  const asRecord = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  // A returning guest keeps saved details for anything left blank this time.
  const enteredAddress = { addressLine1: payload.addressLine1, city: payload.city, state: payload.state, postalCode: payload.postalCode, country: payload.country, countryCode: payload.countryCode };
  const address = {
    ...{ addressLine1: "", city: "", state: "", postalCode: "", country: "" },
    ...asRecord(identity?.address),
    ...Object.fromEntries(Object.entries(enteredAddress).filter(([, value]) => value?.trim())),
  };
  const existingPreferences = asRecord(identity?.roomPreferences);
  const guestPreferences = {
    ...existingPreferences,
    // Stored as YYYY-MM-DD so the guest profile can be saved again later.
    ...(payload.dateOfBirth ? { dateOfBirth: profileDate(payload.dateOfBirth) ?? payload.dateOfBirth } : {}),
    ...(payload.idExpires ? { idExpires: profileDate(payload.idExpires) ?? payload.idExpires } : {}),
    ...(payload.fixedRateCents !== undefined ? { fixedRateCents: payload.fixedRateCents } : {}),
  };
  if (guestId) await tx`update guests set first_name=${payload.firstName},last_name=${payload.lastName},phone=coalesce(${normalizePhone(payload.phone) || null},phone),email=coalesce(${payload.email || null},email),address=${tx.json(address as never)},room_preferences=${tx.json(guestPreferences as never)},updated_at=now() where id=${guestId}::uuid`;
  else {
    const [guest] = await tx<Array<{ id: string }>>`insert into guests (property_id,first_name,last_name,phone,email,address,guest_status,room_preferences) values (${session.propertyId}::uuid,${payload.firstName},${payload.lastName},${normalizePhone(payload.phone) || null},${payload.email || null},${tx.json(address as never)},'active',${tx.json(guestPreferences as never)}) returning id`;
    guestId = guest.id;
    await tx`insert into guest_identities (property_id,guest_id,id_type,id_number,normalized_id_number,delete_after) values (${session.propertyId}::uuid,${guestId}::uuid,${payload.idType},${payload.idNumber},${normalizedId},'9999-12-31T00:00:00Z'::timestamptz) on conflict (property_id,id_type,normalized_id_number) do update set guest_id=excluded.guest_id,id_number=excluded.id_number,deleted_at=null,captured_at=now(),delete_after=excluded.delete_after`;
  }
  // A day-use stay is priced as one room charge for its arrival date.
  const nights = dayUse ? 1 : stayNights;
  // Booking sources are configured in Settings. Resolve the active record
  // here rather than recreating it with a zero commission on every booking.
  const bookingSources = await tx<Array<{ id: string; name: string; type: string; commissionBasisPoints: number }>>`
    select id,name,type,commission_basis_points as "commissionBasisPoints"
    from booking_sources
    where property_id=${session.propertyId}::uuid and active=true
    for update
  `;
  const bookingSource = bookingSources.find((source) => bookingSourceKey(source.name) === bookingSourceKey(payload.source));
  if (!bookingSource) throw new ReservationRequestError("Select an active booking source configured in Settings.", 409);
  const otaPaymentStatus = bookingSource.type.toLowerCase() === "ota" ? payload.otaPaymentStatus ?? "Guest Pays Hotel" : null;
  const confirmationNumber = `PMS-${Date.now().toString().slice(-8)}-${Math.floor(Math.random() * 900 + 100)}`;
  const [reservation] = await tx<Array<{ id: string }>>`insert into reservations (property_id,main_guest_id,company_id,confirmation_number,booking_source_id,status,arrival_date,departure_date,group_reservation,tax_rate_basis_points,tax_exempt,tax_exemption_reference,currency_code,ota_payment_status,notes) values (${session.propertyId}::uuid,${guestId}::uuid,${payload.companyId || null}::uuid,${confirmationNumber},${bookingSource.id}::uuid,'reserved',${payload.checkInDate}::date,${payload.checkoutDate}::date,${totalRoomCount > 1},${Math.round(payload.taxRatePercentage * 100)},${payload.taxExempt},${payload.taxExemptionCertificate || null},'USD',${otaPaymentStatus},${tx.json({ adults: payload.adults, children: payload.children, petCount: payload.petCount, servicePetCount: payload.servicePetCount, rateCode: payload.rateCode, source: bookingSource.name, ...(payload.online ? { online: payload.online } : {}) })}::text) returning id`;
  for (const [appliedOrder, promotionId] of payload.promotionIds.entries()) {
    await tx`insert into reservation_promotions (property_id,reservation_id,promotion_id,applied_order) values (${session.propertyId}::uuid,${reservation.id}::uuid,${promotionId}::uuid,${appliedOrder})`;
  }
  await tx`insert into reservation_guests (property_id,reservation_id,guest_id,"primary") values (${session.propertyId}::uuid,${reservation.id}::uuid,${guestId}::uuid,true) on conflict (reservation_id,guest_id) do update set "primary"=true`;
  if (identity?.guestStatus === "do_not_rent" && payload.dnrOverrideReason) {
    // Keep the reason with the specific stay. A guest profile may later be
    // changed, but the approval decision for this reservation must remain an
    // immutable operational record.
    await tx`insert into dnr_overrides (property_id,reservation_id,guest_id,reason)
      values (${session.propertyId}::uuid,${reservation.id}::uuid,${guestId}::uuid,${payload.dnrOverrideReason})`;
  }
  const reservationRoomsCreated: Array<{ id: string; roomNumber: number; label: string; baseNightlyRatesCents: number[]; nightlyRatesCents: number[] }> = [];
  for (const line of checkedLines) {
    for (let index = 0; index < line.roomCount; index += 1) {
      const room = line.selectedRooms[index];
      const [reservationRoom] = await tx<Array<{ id: string }>>`insert into reservation_rooms (property_id,reservation_id,room_type_id,room_id,status) values (${session.propertyId}::uuid,${reservation.id}::uuid,${line.roomType.id}::uuid,${room?.id || null}::uuid,'reserved') returning id`;
      reservationRoomsCreated.push({ id: reservationRoom.id, roomNumber: reservationRoomsCreated.length + 1, label: room?.number ?? String(reservationRoomsCreated.length + 1), baseNightlyRatesCents: line.baseNightlyRatesCents, nightlyRatesCents: line.nightlyRatesCents });
    }
  }
  // The main guest stays in the first room until staff assign rooms to guests.
  await tx`update reservation_guests set reservation_room_id=${reservationRoomsCreated[0].id}::uuid where reservation_id=${reservation.id}::uuid and "primary"=true`;
  // A group starts with one shared folio. This is important: it lets the
  // front desk collect one payment for the complete stay, while checkout can
  // later split a departing room into its own folio. Single-room stays keep
  // their room-specific folio as before.
  let sharedGroupFolioId: string | null = null;
  let primaryFolioId: string | null = null;
  if (totalRoomCount > 1) {
    const folioNumber = await allocateProductionDocumentNumber(tx, session.propertyId);
    const [folio] = await tx<Array<{ id: string }>>`
      insert into folios (property_id,reservation_id,reservation_room_id,number,name,status)
      values (${session.propertyId}::uuid,${reservation.id}::uuid,null,${folioNumber},'Group Folio','open')
      returning id
    `;
    sharedGroupFolioId = folio.id;
  }
  for (const reservationRoom of reservationRoomsCreated) {
    let folioId = sharedGroupFolioId;
    if (!folioId) {
      const folioNumber = await allocateProductionDocumentNumber(tx, session.propertyId);
      const [folio] = await tx<Array<{ id: string }>>`
        insert into folios (property_id,reservation_id,reservation_room_id,number,name,status)
        values (${session.propertyId}::uuid,${reservation.id}::uuid,${reservationRoom.id}::uuid,${folioNumber},'Room & Tax Folio','open')
        returning id
      `;
      folioId = folio.id;
    }
    primaryFolioId ??= folioId;
    for (let night = 0; night < nights; night += 1) {
      const date = new Date(`${payload.checkInDate}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + night);
      const stayDate = date.toISOString().slice(0, 10);
      const baseRate = reservationRoom.baseNightlyRatesCents[night];
      const rate = reservationRoom.nightlyRatesCents[night];
      await tx`insert into nightly_rates (property_id,reservation_room_id,stay_date,base_rate_cents,discount_cents,final_rate_cents) values (${session.propertyId}::uuid,${reservationRoom.id}::uuid,${stayDate}::date,${baseRate},${baseRate - rate},${rate})`;
      const [charge] = await tx<Array<{ id: string }>>`
        insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status)
        values (${session.propertyId}::uuid,${folioId}::uuid,${reservationRoom.id}::uuid,'Room Rent',${`Room ${reservationRoom.label} · ${dayUse ? "Day use · " : ""}${stayDate}`},${stayDate}::date,${rate},${!payload.taxExempt},'posted')
        returning id
      `;
      // Initial room rent is a financial posting just like a manually added
      // folio charge. Keeping both entries in this transaction means a
      // created reservation is immediately represented in Revenue and can
      // never leave an unbalanced partial ledger behind.
      // A zero-dollar rate is a valid configured rate (for example, a
      // complimentary or rate-exempt stay).  Keep the charge as an auditable
      // stay record, but do not attempt a zero-value double-entry posting:
      // accounting correctly rejects those entries.
      if (rate > 0) await postProductionLedger(tx, {
        propertyId: session.propertyId,
        businessDate: stayDate,
        resourceType: "charge",
        resourceId: charge.id,
        description: `Room rent · ${stayDate}`,
        debitAccount: "Guest Receivable",
        creditAccount: "Room Revenue",
        amountCents: rate,
      });
      if (!payload.taxExempt) {
        const taxCents = calculateTaxCents(rate, payload.taxRatePercentage / 100);
        await tx`insert into charge_taxes (property_id,charge_id,name,rate_basis_points,amount_cents) values (${session.propertyId}::uuid,${charge.id}::uuid,'Room Tax',${Math.round(payload.taxRatePercentage * 100)},${taxCents})`;
        if (taxCents > 0) await postProductionLedger(tx, {
          propertyId: session.propertyId,
          businessDate: stayDate,
          resourceType: "charge-tax",
          resourceId: charge.id,
          description: `Room rent tax · ${stayDate}`,
          debitAccount: "Guest Receivable",
          creditAccount: "Tax Payable",
          amountCents: taxCents,
        });
      }
    }
  }
  let extraChargeCents = 0;
  let extraTaxCents = 0;
  for (const extra of payload.nightlyExtras) {
    const targetRoom = extra.roomIndex === null ? null : reservationRoomsCreated[extra.roomIndex];
    if (extra.roomIndex !== null && !targetRoom) throw new ReservationRequestError("Choose a room in this group for every room-specific nightly charge.", 409);
    const [definition] = await tx<Array<{ id: string; name: string; revenueCategory: string; taxable: boolean }>>`
      select id,name,revenue_category as "revenueCategory",taxable
      from charge_types where property_id=${session.propertyId}::uuid and name=${extra.chargeTypeName} and active=true
      for update
    `;
    if (!definition || /room rent/i.test(definition.name)) throw new ReservationRequestError("Choose an active extra charge type.", 409);
    for (let night = 0; night < nights; night += 1) {
      const serviceDate = addDays(payload.checkInDate, night);
      const description = `${definition.name}${targetRoom ? ` · room ${targetRoom.label}` : totalRoomCount > 1 ? " · group" : ""}`;
      const [charge] = await tx<Array<{ id: string }>>`
        insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status)
        values (${session.propertyId}::uuid,${primaryFolioId}::uuid,${targetRoom?.id ?? null}::uuid,${definition.name},${description},${serviceDate}::date,${extra.amountCents},${definition.taxable && !payload.taxExempt},'posted')
        returning id
      `;
      const tax = definition.taxable && !payload.taxExempt ? calculateTaxCents(extra.amountCents, payload.taxRatePercentage / 100) : 0;
      if (tax > 0) await tx`insert into charge_taxes (property_id,charge_id,name,rate_basis_points,amount_cents) values (${session.propertyId}::uuid,${charge.id}::uuid,'Tax',${Math.round(payload.taxRatePercentage * 100)},${tax})`;
      const revenueAccount = /room/i.test(definition.revenueCategory) ? "Room Revenue" : `Revenue:${definition.name}`;
      await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: serviceDate, resourceType: "charge", resourceId: charge.id, description, debitAccount: "Guest Receivable", creditAccount: revenueAccount, amountCents: extra.amountCents });
      if (tax > 0) await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: serviceDate, resourceType: "charge-tax", resourceId: charge.id, description: `${description} tax`, debitAccount: "Guest Receivable", creditAccount: "Tax Payable", amountCents: tax });
      extraChargeCents += extra.amountCents;
      extraTaxCents += tax;
    }
  }
  const roomRentCents = checkedLines.reduce((sum, line) => sum + line.nightlyRatesCents.reduce((nightSum, rate) => nightSum + rate, 0) * line.roomCount, 0);
  // The same per-night rounding as the posted charge taxes.
  const taxCents = payload.taxExempt ? 0 : checkedLines.reduce((sum, line) => sum + line.nightlyRatesCents.reduce((nightSum, rate) => nightSum + calculateTaxCents(rate, payload.taxRatePercentage / 100), 0) * line.roomCount, 0);
  // Settings decide per OTA payment category whether the entered amount has
  // commission deducted or is already net to the hotel.
  const [ruleSettings] = await tx<Array<{ rules: unknown }>>`
    select (case when jsonb_typeof(value)='object' then value else (value#>>'{}')::jsonb end)->'otaCommissionRules' as rules
    from property_settings where property_id=${session.propertyId}::uuid and key='application_settings'
  `;
  const ota = calculateOtaBreakdown({ roomRentCents, taxCents, commissionPercent: bookingSource.commissionBasisPoints / 100, paymentStatus: otaPaymentStatus, rules: otaCommissionRules(ruleSettings?.rules) });
  const commissionApplies = otaCommissionApplies(otaPaymentStatus, otaCommissionRules(ruleSettings?.rules));
  const commissionCents = payload.commissionCents !== undefined && commissionApplies && bookingSource.commissionBasisPoints > 0
    ? Math.min(ota.grossCents, payload.commissionCents)
    : ota.commissionCents;
  // Commission is an expense (FR-REV-001). When the OTA collected the stay it
  // keeps the commission, so the helper settles it on the folio and the guest
  // balance becomes the net the OTA remits.
  await setReservationCommission(tx, {
    propertyId: session.propertyId,
    reservationId: reservation.id,
    targetCents: commissionCents,
    businessDate: payload.checkInDate,
    reason: "Booking commission",
  });
  const totalCents = roomRentCents + taxCents + extraChargeCents + extraTaxCents;
  const typeNames = await tx<Array<{ id: string; name: string }>>`select id,name from room_types where id in ${tx(checkedLines.map((line) => line.roomType.id))}`;
  const allSelected = checkedLines.flatMap((line) => line.selectedRooms);
  const roomLabel = allSelected.length ? `Room ${allSelected.map((room) => room.number).join(", ")}` : "room unassigned";
  const typeLabel = checkedLines.map((line) => `${line.roomCount} × ${typeNames.find((type) => type.id === line.roomType.id)?.name ?? "room"}`).join(" + ");
  await logReservationActivity(tx, session, reservation.id, "Reservation", `Reservation created · ${confirmationNumber} · ${payload.firstName} ${payload.lastName} · ${payload.checkInDate} → ${payload.checkoutDate}${dayUse ? " (day use)" : ""} · ${typeLabel}, ${roomLabel} · ${payload.rateCode} · ${bookingSource.name} · total ${money(totalCents)}${payload.companyId ? " · direct bill" : ""}${payload.taxExempt ? " · tax exempt" : ""}`);
  if (commissionCents > 0) await logReservationActivity(tx, session, reservation.id, "Commission", `OTA commission ${money(commissionCents)} (${commissionCents === ota.commissionCents ? `${bookingSource.commissionBasisPoints / 100}%` : "entered from OTA"}) · ${otaPaymentStatus ?? "payable by hotel"}`);
  if (identity?.guestStatus === "do_not_rent" && payload.dnrOverrideReason) await logReservationActivity(tx, session, reservation.id, "Guest", `Do Not Rent override approved: ${payload.dnrOverrideReason}`);
  return { guestId, reservationId: reservation.id, reservationRooms: reservationRoomsCreated.map((room) => ({ id: room.id })), groupReservation: totalRoomCount > 1, roomRateCents: payload.nightlyRatesCents[0] ?? roomType.baseRateCents, roomRentCents, taxCents, commissionCents, otaNetCents: ota.grossCents - commissionCents, otaPaymentStatus, totalCents, balanceCents: ota.commissionDeducted && commissionCents > 0 ? totalCents - commissionCents : totalCents, version: 1 };
}

async function routePOST(request: Request) {
  let session;
  try {
    session = await requirePropertySession(request, "reservations.manage");
  } catch (error) {
    return propertyAccessResponse(error);
  }
  if (hasProductionDatabase()) return createProductionReservation(request, session);
  const { propertyId } = session;
  try {
  const parsed = payloadSchema.safeParse(await request.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "Required guest and stay details are missing.", issues: parsed.error.flatten() }, { status: 400 });
  }
  const payload = parsed.data;
  if (payload.checkoutDate <= payload.checkInDate) {
    return NextResponse.json({ error: "Check-out must be after check-in." }, { status: 400 });
  }

  const candidateRooms = await db.query.rooms.findMany({
    where: and(eq(rooms.propertyId, propertyId), eq(rooms.roomTypeId, payload.roomTypeId)),
  });
  const rentableRooms = candidateRooms.filter((room) => room.active && room.serviceStatus === "in-service");
  const selectedRooms = payload.roomNumbers.map((number) => rentableRooms.find((room) => room.number === number));
  if (payload.roomNumbers.length !== payload.roomCount || new Set(payload.roomNumbers).size !== payload.roomNumbers.length || selectedRooms.some((room) => !room)) {
    return NextResponse.json({ error: "Select one unique rentable room number for every requested room." }, { status: 409 });
  }

  const license = normalizeId(payload.idNumber);
  const guest = await db.query.guests.findFirst({
    where: and(eq(guests.propertyId, propertyId), eq(guests.driverLicenseNormalized, license)),
  });
  if (guest?.guestStatus === "Do Not Rent" && !payload.dnrOverrideReason) {
    return NextResponse.json({ error: "Enter a reason to override the Do Not Rent warning." }, { status: 403 });
  }

  if (payload.companyId) {
    const company = await db.query.companies.findFirst({ where: and(eq(companies.id, payload.companyId), eq(companies.propertyId, propertyId)) });
    if (!company || company.status !== "Active") {
      return NextResponse.json({ error: "Select an active company for Direct Bill." }, { status: 400 });
    }
  }

  const existingRoomReservations = await db.query.reservations.findMany({
    where: and(eq(reservations.propertyId, propertyId), eq(reservations.roomTypeId, payload.roomTypeId), inArray(reservations.status, ["Reserved", "Checked In"])),
  });
  const overlappingReservations = existingRoomReservations.filter(
    (reservation) => reservation.arrivalDate < payload.checkoutDate && reservation.departureDate > payload.checkInDate,
  );
  const existingRoomStays = await db.query.reservationRooms.findMany({
    where: inArray(reservationRooms.reservationId, overlappingReservations.map((reservation) => reservation.id)),
  });
  if (payload.roomCount > rentableRooms.length - existingRoomStays.length) {
    return NextResponse.json({ error: "That room type no longer has enough inventory for those dates." }, { status: 409 });
  }
  const assignedRoomIds = new Set(selectedRooms.flatMap((room) => room ? [room.id] : []));
  if (existingRoomStays.some((stay) => stay.roomId && assignedRoomIds.has(stay.roomId))) {
    return NextResponse.json({ error: "One of the selected rooms is no longer available." }, { status: 409 });
  }

  const roomType = await db.query.roomTypes.findFirst({ where: and(eq(roomTypes.id, payload.roomTypeId), eq(roomTypes.propertyId, propertyId)) });
  if (!roomType || !roomType.active) {
    return NextResponse.json({ error: "Select an active room type." }, { status: 409 });
  }
  const channel = await db.query.bookingChannels.findFirst({
    where: and(eq(bookingChannels.propertyId, propertyId), eq(bookingChannels.name, payload.source)),
  });
  const nights = Math.round((new Date(`${payload.checkoutDate}T12:00:00Z`).getTime() - new Date(`${payload.checkInDate}T12:00:00Z`).getTime()) / 86_400_000);
  if (payload.nightlyRatesCents.length !== nights) {
    return NextResponse.json({ error: "Enter one nightly rate for every night of the stay." }, { status: 400 });
  }
  if (payload.taxExempt && (!payload.taxExemptionReason || !payload.taxExemptionCertificate)) {
    return NextResponse.json({ error: "Tax-exempt stays require a reason and certificate number." }, { status: 400 });
  }
  const roomRateCents = payload.nightlyRatesCents[0] ?? roomType.baseRateCents;
  const roomRentCents = payload.nightlyRatesCents.reduce((sum, rateCents) => sum + rateCents, 0) * payload.roomCount;
  const taxRateBasisPoints = Math.round(payload.taxRatePercentage * 100);
  const taxCents = payload.taxExempt ? 0 : calculateTaxCents(roomRentCents, payload.taxRatePercentage / 100);
  const commissionCents = calculateCommissionCents(roomRentCents, (channel?.commissionBasisPoints ?? 0) / 100);
  const now = new Date().toISOString();
  const guestId = guest?.id ?? `guest-${crypto.randomUUID()}`;
  const reservationId = `reservation-${crypto.randomUUID()}`;

  db.transaction((tx) => {
    if (guest) {
      tx.update(guests).set({
        firstName: payload.firstName,
        lastName: payload.lastName,
        phone: payload.phone,
        phoneNormalized: normalizePhone(payload.phone),
        idType: payload.idType,
        dateOfBirth: payload.dateOfBirth,
        idExpires: payload.idExpires,
        addressLine1: payload.addressLine1 || null,
        postalCode: payload.postalCode || null,
        city: payload.city || null,
        state: payload.state || null,
        country: payload.country || null,
        countryCode: payload.countryCode,
        secondaryPhone: payload.secondaryPhone || null,
        email: payload.email || null,
        secondaryEmail: payload.secondaryEmail || null,
        updatedAt: now,
      }).where(eq(guests.id, guest.id)).run();
    } else {
      tx.insert(guests).values({
        id: guestId,
        propertyId,
        firstName: payload.firstName,
        lastName: payload.lastName,
        phone: payload.phone,
        phoneNormalized: normalizePhone(payload.phone),
        idType: payload.idType,
        driverLicenseNumber: payload.idNumber,
        driverLicenseNormalized: license,
        dateOfBirth: payload.dateOfBirth,
        idExpires: payload.idExpires,
        addressLine1: payload.addressLine1 || null,
        postalCode: payload.postalCode || null,
        city: payload.city || null,
        state: payload.state || null,
        country: payload.country || null,
        countryCode: payload.countryCode,
        secondaryPhone: payload.secondaryPhone || null,
        email: payload.email || null,
        secondaryEmail: payload.secondaryEmail || null,
        guestStatus: "New",
        createdAt: now,
        updatedAt: now,
      }).run();
    }
    tx.insert(reservations).values({
      id: reservationId,
      propertyId,
      guestId,
      roomId: selectedRooms[0]?.id ?? null,
      roomTypeId: roomType.id,
      companyId: payload.companyId || null,
      confirmationNumber: `SSI-${Date.now().toString().slice(-8)}`,
      source: payload.source,
      status: "Reserved",
      arrivalDate: payload.checkInDate,
      departureDate: payload.checkoutDate,
      adultCount: payload.adults,
      childCount: payload.children,
      roomRateCents,
      nightlyRatesJson: JSON.stringify(payload.nightlyRatesCents),
      promotionIdsJson: JSON.stringify(payload.promotionIds),
      taxRateBasisPoints,
      taxExempt: payload.taxExempt,
      taxExemptionReason: payload.taxExemptionReason || null,
      taxExemptionCertificate: payload.taxExemptionCertificate || null,
      otaPaymentStatus: channel?.channelType === "OTA" ? payload.otaPaymentStatus ?? "Guest Pays Hotel" : null,
      paymentArrangement: payload.companyId ? "Direct Bill" : "Not entered",
      rateCode: payload.rateCode,
      petCount: payload.petCount,
      servicePetCount: payload.servicePetCount,
      createdAt: now,
      updatedAt: now,
    }).run();
    tx.insert(reservationRooms).values(Array.from({ length: payload.roomCount }, (_, index) => ({
      id: `reservation-room-${crypto.randomUUID()}`,
      propertyId,
      reservationId,
      roomTypeId: roomType.id,
      roomId: selectedRooms[index]?.id ?? null,
      status: "Reserved",
      createdAt: now,
      updatedAt: now,
    }))).run();
    tx.insert(reservationCharges).values(payload.nightlyRatesCents.flatMap((nightlyRateCents, nightIndex) => Array.from({ length: payload.roomCount }, (_, roomIndex) => {
      const nightlyTaxCents = payload.taxExempt ? 0 : calculateTaxCents(nightlyRateCents, payload.taxRatePercentage / 100);
      return {
        id: `charge-${crypto.randomUUID()}`,
        reservationId,
        type: "Room Rent",
        description: `Room ${roomIndex + 1} · Night ${nightIndex + 1}`,
        serviceDate: new Date(new Date(`${payload.checkInDate}T12:00:00Z`).getTime() + nightIndex * 86_400_000).toISOString().slice(0, 10),
        quantity: 1,
        unitAmountCents: nightlyRateCents,
        amountCents: nightlyRateCents,
        taxable: !payload.taxExempt,
        taxAmountCents: nightlyTaxCents,
        status: "Posted",
        createdAt: now,
      };
    }))).run();
  });

  // Change notifications must never turn a committed reservation into a
  // failed browser request. The reservation transaction above is authoritative.
  try {
    await recordChange({
      propertyId,
      actorAuthUserId: session.authUserId,
      entityType: "reservation",
      entityId: reservationId,
      action: "created",
      entityVersion: 1,
      payload: {
        reservation: {
          id: reservationId,
          version: 1,
          firstName: payload.firstName,
          lastName: payload.lastName,
          phone: payload.phone,
          room: payload.roomNumbers[0] ?? "Unassigned",
          groupReservation: payload.roomCount > 1,
          checkInDate: payload.checkInDate,
          checkoutDate: payload.checkoutDate,
          checkInTime: "3:00 PM",
          nights,
          source: payload.source,
          paymentType: payload.companyId ? "Direct Bill" : "Not entered",
          roomRentCents,
          taxCents,
          totalCents: roomRentCents + taxCents,
          balanceCents: roomRentCents + taxCents,
          status: "Reserved",
        },
      },
    });
  } catch (error) {
    console.error("Reservation change event failed", { propertyId, reservationId, error });
  }

  return NextResponse.json({
    guestId,
    reservationId,
    groupReservation: payload.roomCount > 1,
    roomRateCents,
    roomRentCents,
    taxCents,
    commissionCents,
    totalCents: roomRentCents + taxCents,
    version: 1,
  }, { status: 201 });
  } catch (error) {
    // Do not let an unhandled database or JSON parsing error become an empty
    // Vercel response. The client can now explain that the request failed.
    console.error("Reservation creation failed", { propertyId, error });
    return NextResponse.json({ error: "Reservation could not be created. Please verify the room and guest details, then try again." }, { status: 500 });
  }
}

const updateSchema = z.object({
  id: z.string().trim().min(1),
  expectedVersion: z.number().int().positive(),
  status: z.enum(["Reserved", "Checked In", "Checked Out", "Cancelled", "No Show"]).optional(),
  notes: z.string().nullable().optional(),
  arrivalDate: z.string().optional(),
  departureDate: z.string().optional(),
  extensionNightlyRateCents: z.number().int().nonnegative().optional(),
  // Who booked the added nights of an extension (a booking source name):
  // the same OTA, another OTA, or Walk-In / direct (no commission).
  extensionSource: z.string().trim().min(1).max(120).optional(),
  // Rent before tax for single nights of single rooms (date change or rate edit).
  nightlyRates: z.array(z.object({
    reservationRoomId: z.string().uuid(),
    stayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    amountCents: z.number().int().nonnegative().max(10_000_000),
  })).max(5_000).optional(),
  // Occupancy and pets are stay details kept in the reservation notes.
  details: z.object({
    adults: z.number().int().min(1).max(20).optional(),
    children: z.number().int().min(0).max(20).optional(),
    petCount: z.number().int().min(0).max(10).optional(),
    servicePetCount: z.number().int().min(0).max(10).optional(),
  }).optional(),
  // One new dated remark for a department section.
  remark: z.object({ section: z.enum(["booking", "stay", "housekeeping", "other"]), text: z.string().trim().min(1).max(2_000) }).optional(),
  // Delete one dated remark (by its id) from a department's remarks.
  removeRemark: z.object({ section: z.enum(["booking", "stay", "housekeeping", "other"]), id: z.string().trim().min(1).max(100) }).optional(),
  // Group check-in sends the rooms with their intended status so only the
  // selected rooms change.
  reservationRooms: z.array(z.object({ id: z.string().min(1), status: z.string() }).passthrough()).optional(),
});

function productionReservationStatus(status: NonNullable<z.infer<typeof updateSchema>["status"]>) {
  return status === "Reserved" ? "reserved" : status === "Checked In" ? "checked_in" : status === "Checked Out" ? "checked_out" : status === "No Show" ? "no_show" : "cancelled";
}

async function updateProductionReservation(
  session: PropertySession,
  id: string,
  expectedVersion: number,
  changes: Omit<z.infer<typeof updateSchema>, "id" | "expectedVersion">,
) {
  try {
    const outcome = await productionSql().begin(async (tx) => {
      const [current] = await tx<Array<{ id: string; version: number; status: string; arrivalDate: string; departureDate: string; taxExempt: boolean; taxRateBasisPoints: number; notes: string | null; bookingSourceId: string | null }>>`
        select id,version,status,arrival_date::text as "arrivalDate",departure_date::text as "departureDate",tax_exempt as "taxExempt",tax_rate_basis_points as "taxRateBasisPoints",notes,booking_source_id as "bookingSourceId"
        from reservations where id=${id}::uuid and property_id=${session.propertyId}::uuid for update
      `;
      if (!current) return { kind: "not-found" as const };
      if (current.version !== expectedVersion) return { kind: "conflict" as const, currentVersion: current.version };
      // Lifecycle changes with financial effects have dedicated workflows
      // (checkout, cancel/no-show, reinstate). PATCH may only check guests in.
      if (changes.status && changes.status !== "Checked In" && productionReservationStatus(changes.status) !== current.status) {
        throw new ReservationRequestError(
          changes.status === "Checked Out" ? "Use Check Out so the balance and deposits are verified."
            : changes.status === "Reserved" ? "Use Reinstate to restore a cancelled or No Show reservation."
            : "Use Cancel Reservation or Mark No Show so room charges are reversed.",
          409,
        );
      }
      if (changes.status === "Checked In") {
        if (current.status !== "reserved" && current.status !== "checked_in") throw new ReservationRequestError("Only a reserved stay can be checked in.", 409);
        const [openDay] = await tx<Array<{ date: string }>>`select business_date::text as date from business_days where property_id=${session.propertyId}::uuid and status='open' order by business_date limit 1`;
        if (openDay && current.arrivalDate > openDay.date) throw new ReservationRequestError("This reservation cannot be checked in before its arrival date.", 409);
      }

      const nextArrival = changes.arrivalDate ?? current.arrivalDate;
      const nextDeparture = changes.departureDate ?? current.departureDate;
      if (nextDeparture < nextArrival) throw new ReservationRequestError("Check-out cannot be before check-in.");
      // Only a stay that is still to come or in house can change its check-out.
      // A cancelled, no-show or checked-out stay would get nights (and revenue)
      // back; an in-house guest cannot leave on a day the night audit closed.
      if (nextDeparture !== current.departureDate) {
        if (current.status !== "reserved" && current.status !== "checked_in") {
          throw new ReservationRequestError("The check-out date can only change for a reserved or in-house stay.", 409);
        }
        if (current.status === "checked_in") {
          const businessDate = await propertyBusinessDate(tx, session.propertyId);
          if (nextDeparture < businessDate) throw new ReservationRequestError(`Check-out cannot be before the current business date (${businessDate}); those nights are already closed.`, 409);
        }
      }
      // Room rates of a cancelled or no-show stay are gone; editing one would add its nights back.
      if (changes.nightlyRates?.length && current.status !== "reserved" && current.status !== "checked_in" && current.status !== "checked_out") {
        throw new ReservationRequestError("Room rates can only change for a reserved, in-house or checked-out stay.", 409);
      }

      const postedRentCents = async () => {
        const [row] = await tx<Array<{ cents: number }>>`
          select coalesce(sum(c.amount_cents),0)::int as cents from charges c
          where c.reservation_room_id in (select id from reservation_rooms where reservation_id=${id}::uuid)
            and c.type='Room Rent' and c.status='posted'
        `;
        return row.cents;
      };
      const datesChanged = nextArrival !== current.arrivalDate || nextDeparture !== current.departureDate;
      const rateEdits = [...(changes.nightlyRates ?? [])];
      if (nextArrival !== current.arrivalDate) {
        if (current.status !== "reserved") throw new ReservationRequestError("The check-in date can only change before the guest checks in.", 409);
        const [openDay] = await tx<Array<{ date: string }>>`select business_date::text as date from business_days where property_id=${session.propertyId}::uuid and status='open' order by business_date limit 1`;
        if (openDay && nextArrival < openDay.date) throw new ReservationRequestError(`Check-in cannot be before the current business date (${openDay.date}).`, 409);
      }
      const rentBeforeCents = datesChanged ? await postedRentCents() : 0;
      if (datesChanged || rateEdits.length) {
        // The stay's nights; a same-day (day-use) stay keeps its arrival night.
        const stayNights: string[] = [];
        for (let night = nextArrival; night < nextDeparture || (!stayNights.length && night === nextArrival); night = addDays(night, 1)) stayNights.push(night);
        const firstNight = stayNights[0];
        const endNight = addDays(stayNights[stayNights.length - 1], 1);
        const roomRows = await tx<Array<{ id: string; folioId: string | null }>>`
          -- A group shares one folio with no room link; add nights onto it
          -- rather than opening a new folio per room.
          select rr.id, coalesce(f.id,(select gf.id from folios gf where gf.reservation_id=rr.reservation_id order by gf.created_at limit 1)) as "folioId"
          from reservation_rooms rr
          left join folios f on f.reservation_room_id=rr.id
          where rr.reservation_id=${id}::uuid and rr.property_id=${session.propertyId}::uuid for update of rr
        `;
        const posted = await tx<Array<{ id: string; reservationRoomId: string; serviceDate: string; amountCents: number; taxCents: number }>>`
          select c.id,c.reservation_room_id as "reservationRoomId",c.service_date::text as "serviceDate",c.amount_cents as "amountCents",
            coalesce((select sum(ct.amount_cents) from charge_taxes ct where ct.charge_id=c.id),0)::int as "taxCents"
          from charges c
          where c.reservation_room_id in (select id from reservation_rooms where reservation_id=${id}::uuid)
            and c.type='Room Rent' and c.status='posted'
          order by c.service_date
          for update
        `;
        // Nights outside the new dates (moved check-in or early departure):
        // void them and reverse their revenue/tax, as cancellation does.
        const unused = posted.filter((charge) => charge.serviceDate < firstNight || charge.serviceDate >= endNight);
        if (unused.length) {
          await tx`update charges set status='voided',updated_at=now() where id in ${tx(unused.map((charge) => charge.id))}`;
          const businessDate = await propertyBusinessDate(tx, session.propertyId);
          for (const charge of unused) {
            if (charge.amountCents > 0) await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: reversalBusinessDate(businessDate, charge.serviceDate), resourceType: "stay-shortened", resourceId: id, description: `Stay dates changed room-rent reversal · ${charge.serviceDate}`, debitAccount: "Room Revenue", creditAccount: "Guest Receivable", amountCents: charge.amountCents });
            if (charge.taxCents > 0) await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: reversalBusinessDate(businessDate, charge.serviceDate), resourceType: "stay-shortened-tax", resourceId: id, description: `Stay dates changed room-tax reversal · ${charge.serviceDate}`, debitAccount: "Tax Payable", creditAccount: "Guest Receivable", amountCents: charge.taxCents });
          }
        }
        await tx`
          delete from nightly_rates where reservation_room_id in (select id from reservation_rooms where reservation_id=${id}::uuid)
            and (stay_date < ${firstNight}::date or stay_date >= ${endNight}::date)
        `;
        const kept = posted.filter((charge) => !unused.includes(charge));
        const addsNights = roomRows.some((room) => stayNights.some((night) => !kept.some((charge) => charge.reservationRoomId === room.id && charge.serviceDate === night)));
        if (addsNights) {
          // Added nights must be free in every assigned room; otherwise the
          // change would double-book a room another guest holds.
          const [clash] = await tx<Array<{ number: string }>>`
            select room.number from reservation_rooms rr
            join rooms room on room.id=rr.room_id
            where rr.reservation_id=${id}::uuid and (
              exists (
                select 1 from reservation_rooms other_rr join reservations other on other.id=other_rr.reservation_id
                where other_rr.room_id=rr.room_id and other.id<>${id}::uuid
                  and other_rr.status in ('reserved','checked_in') and other.status in ('reserved','checked_in')
                  and other.arrival_date < ${endNight}::date and ${tx.unsafe(occupiedUntilSql("other"))} > ${firstNight}::date
              ) or exists (
                select 1 from maintenance_orders mo
                where mo.room_id=rr.room_id and mo.rentable=false and mo.status not in ('completed','resolved','cancelled')
                  and mo.block_from < ${endNight}::date
                  and mo.block_to >= ${firstNight}::date
              )
            ) limit 1
          `;
          if (clash) throw new ReservationRequestError(`Room ${clash.number} is booked or blocked on the new dates. Move the guest to a free room first.`, 409);
        }
        // 8.3: a stay cut below a long-stay promotion's minimum nights loses
        // that promotion. Its nights go back to the base rate (less any other
        // promotion still on the stay) unless staff typed a rate for them.
        const repricedNights: Array<{ reservationRoomId: string; stayDate: string; baseCents: number; finalCents: number }> = [];
        let lostPromotions: string[] = [];
        if (datesChanged) {
          const stayLength = Math.round((Date.parse(`${nextDeparture}T00:00:00Z`) - Date.parse(`${nextArrival}T00:00:00Z`)) / 86_400_000);
          const attached = await tx<Array<{ promotionId: string; name: string; discountType: string; discountValue: number; minNights: number }>>`
            select rp.promotion_id as "promotionId",p.name,p.discount_type as "discountType",p.discount_value as "discountValue",p.min_nights as "minNights"
            from reservation_promotions rp join promotions p on p.id=rp.promotion_id
            where rp.reservation_id=${id}::uuid and rp.property_id=${session.propertyId}::uuid
            order by rp.applied_order
          `;
          const lost = attached.filter((promotion) => promotion.minNights > stayLength);
          if (lost.length) {
            lostPromotions = lost.map((promotion) => `${promotion.name} (${promotion.minNights}+ nights)`);
            const keptPromotions: Promotion[] = attached.filter((promotion) => !lost.includes(promotion)).map((promotion) =>
              promotion.discountType === "fixed" ? { type: "fixed", valueCents: promotion.discountValue } : { type: "percentage", valueBasisPoints: promotion.discountValue });
            const rates = await tx<Array<{ reservationRoomId: string; stayDate: string; baseCents: number; finalCents: number }>>`
              select reservation_room_id as "reservationRoomId",stay_date::text as "stayDate",base_rate_cents as "baseCents",final_rate_cents as "finalCents"
              from nightly_rates
              where reservation_room_id in (select id from reservation_rooms where reservation_id=${id}::uuid)
                and stay_date >= ${firstNight}::date and stay_date < ${endNight}::date
            `;
            for (const rate of rates) {
              const finalCents = applyStackedPromotions(rate.baseCents, keptPromotions);
              const typed = rateEdits.find((edit) => edit.reservationRoomId === rate.reservationRoomId && edit.stayDate === rate.stayDate);
              // A rate the screen already repriced, or one staff typed, stands.
              if (typed && typed.amountCents !== rate.finalCents) continue;
              if (typed) typed.amountCents = finalCents;
              else rateEdits.push({ reservationRoomId: rate.reservationRoomId, stayDate: rate.stayDate, amountCents: finalCents });
              repricedNights.push({ ...rate, finalCents });
            }
            await tx`delete from reservation_promotions where reservation_id=${id}::uuid and property_id=${session.propertyId}::uuid and promotion_id in ${tx(lost.map((promotion) => promotion.promotionId))}`;
          }
        }
        const taxFor = (amountCents: number) => current.taxExempt ? 0 : calculateTaxCents(amountCents, current.taxRateBasisPoints / 10_000);
        for (const roomRow of roomRows) {
          const roomCharges = kept.filter((charge) => charge.reservationRoomId === roomRow.id);
          // A new night is priced as entered, else as the extension rate, else
          // like the room's nearest existing night.
          const nearestRate = (night: string) => [...roomCharges].sort((left, right) =>
            Math.abs(Date.parse(left.serviceDate) - Date.parse(night)) - Math.abs(Date.parse(right.serviceDate) - Date.parse(night)))[0]?.amountCents;
          let folioId = roomRow.folioId;
          for (const night of stayNights) {
            const edit = rateEdits.find((rate) => rate.reservationRoomId === roomRow.id && rate.stayDate === night)?.amountCents;
            const existing = roomCharges.find((charge) => charge.serviceDate === night);
            if (existing) {
              if (edit === undefined || edit === existing.amountCents) continue;
              const nextTax = taxFor(edit);
              await tx`update charges set amount_cents=${edit},updated_at=now() where id=${existing.id}::uuid`;
              await tx`update nightly_rates set base_rate_cents=${edit},discount_cents=0,final_rate_cents=${edit} where reservation_room_id=${roomRow.id}::uuid and stay_date=${night}::date`;
              await tx`delete from charge_taxes where charge_id=${existing.id}::uuid`;
              if (!current.taxExempt) await tx`insert into charge_taxes (property_id,charge_id,name,rate_basis_points,amount_cents) values (${session.propertyId}::uuid,${existing.id}::uuid,'Room Tax',${current.taxRateBasisPoints},${nextTax})`;
              const roomDifference = edit - existing.amountCents;
              await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: night, resourceType: "room-rent-adjustment", resourceId: existing.id, description: `Room rent adjustment · ${night}`, debitAccount: roomDifference > 0 ? "Guest Receivable" : "Room Revenue", creditAccount: roomDifference > 0 ? "Room Revenue" : "Guest Receivable", amountCents: Math.abs(roomDifference) });
              const taxDifference = nextTax - existing.taxCents;
              if (taxDifference !== 0) await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: night, resourceType: "room-tax-adjustment", resourceId: existing.id, description: `Room tax adjustment · ${night}`, debitAccount: taxDifference > 0 ? "Guest Receivable" : "Tax Payable", creditAccount: taxDifference > 0 ? "Tax Payable" : "Guest Receivable", amountCents: Math.abs(taxDifference) });
              continue;
            }
            const nightlyRateCents = edit ?? changes.extensionNightlyRateCents ?? nearestRate(night) ?? 0;
            if (!folioId) {
              const number = await allocateProductionDocumentNumber(tx, session.propertyId);
              const [folio] = await tx<Array<{ id: string }>>`
                insert into folios (property_id,reservation_id,reservation_room_id,number,name,status)
                values (${session.propertyId}::uuid,${id}::uuid,${roomRow.id}::uuid,${number},'Room & Tax Folio','open')
                returning id
              `;
              folioId = folio.id;
            }
            await tx`
              insert into nightly_rates (property_id,reservation_room_id,stay_date,base_rate_cents,discount_cents,final_rate_cents)
              values (${session.propertyId}::uuid,${roomRow.id}::uuid,${night}::date,${nightlyRateCents},0,${nightlyRateCents})
              on conflict (reservation_room_id,stay_date) do update set base_rate_cents=excluded.base_rate_cents,discount_cents=excluded.discount_cents,final_rate_cents=excluded.final_rate_cents
            `;
            const description = night >= current.departureDate ? `Extended stay · ${night}` : `Room rent · ${night}`;
            const [charge] = await tx<Array<{ id: string }>>`
              insert into charges (property_id,folio_id,reservation_room_id,type,description,service_date,amount_cents,taxable,status)
              values (${session.propertyId}::uuid,${folioId}::uuid,${roomRow.id}::uuid,'Room Rent',${description},${night}::date,${nightlyRateCents},${!current.taxExempt},'posted')
              returning id
            `;
            // Added nights reach the ledger like booked nights or Revenue
            // would never include them.
            if (nightlyRateCents > 0) await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: night, resourceType: "charge", resourceId: charge.id, description, debitAccount: "Guest Receivable", creditAccount: "Room Revenue", amountCents: nightlyRateCents });
            if (!current.taxExempt) {
              const taxCents = taxFor(nightlyRateCents);
              await tx`insert into charge_taxes (property_id,charge_id,name,rate_basis_points,amount_cents) values (${session.propertyId}::uuid,${charge.id}::uuid,'Room Tax',${current.taxRateBasisPoints},${taxCents})`;
              if (taxCents > 0) await postProductionLedger(tx, { propertyId: session.propertyId, businessDate: night, resourceType: "charge-tax", resourceId: charge.id, description: `${description} tax`, debitAccount: "Guest Receivable", creditAccount: "Tax Payable", amountCents: taxCents });
            }
          }
        }
        // Keep the base rate and the remaining discount on repriced nights, so
        // the promotions report and the price breakdown stay right.
        for (const night of repricedNights) {
          await tx`update nightly_rates set base_rate_cents=${night.baseCents},discount_cents=${night.baseCents - night.finalCents},final_rate_cents=${night.finalCents}
            where reservation_room_id=${night.reservationRoomId}::uuid and stay_date=${night.stayDate}::date and final_rate_cents=${night.finalCents}`;
        }
        if (lostPromotions.length) await logReservationActivity(tx, session, id, "Rate", `Promotion removed: ${lostPromotions.join(", ")} · the stay is now shorter than its minimum, so ${repricedNights.length} night(s) went back to the full rate`);
        if (rateEdits.length) {
          const rentAfter = await postedRentCents();
          if (!datesChanged && rentAfter !== (posted.reduce((sum, charge) => sum + charge.amountCents, 0))) await logReservationActivity(tx, session, id, "Rate", `Room rent changed ${money(posted.reduce((sum, charge) => sum + charge.amountCents, 0))} → ${money(rentAfter)}`);
        }
      }

      // OTA commission follows the room rent actually stayed: scale an unpaid
      // commission (including a manual edit) with the change in rent.
      // An extension booked through another source charges that source's
      // commission on the added nights only (Walk-In / direct: none).
      let extensionSourceNote = "";
      if (datesChanged && rentBeforeCents > 0) {
        const commission = await readReservationCommission(tx, session.propertyId, id);
        const [extensionSource] = changes.extensionSource && nextDeparture > current.departureDate
          ? await tx<Array<{ id: string; name: string; commissionBasisPoints: number }>>`
              select id,name,commission_basis_points as "commissionBasisPoints" from booking_sources
              where property_id=${session.propertyId}::uuid and lower(name)=lower(${changes.extensionSource}) limit 1
            `
          : [];
        const otherSource = extensionSource && extensionSource.id !== current.bookingSourceId ? extensionSource : null;
        if (extensionSource) extensionSourceNote = ` · added nights booked via ${extensionSource.name}`;
        if (commission.deducted || commission.paidCents === 0) {
          const rentAfterCents = await postedRentCents();
          const targetCents = otherSource
            ? commission.commissionCents + Math.round(Math.max(0, rentAfterCents - rentBeforeCents) * otherSource.commissionBasisPoints / 10_000)
            : Math.round(commission.commissionCents * rentAfterCents / rentBeforeCents);
          if (targetCents !== commission.commissionCents) await setReservationCommission(tx, {
            propertyId: session.propertyId,
            reservationId: id,
            targetCents,
            businessDate: await propertyBusinessDate(tx, session.propertyId),
            reason: otherSource ? `Extension via ${otherSource.name}` : "Stay dates changed",
          });
        }
      }
      const databaseStatus = changes.status ? productionReservationStatus(changes.status) : null;
      if (databaseStatus === "checked_in") {
        const requested = changes.reservationRooms?.filter((room) => room.status === "Checked In").map((room) => room.id);
        const rooms = await tx<Array<{ id: string; roomId: string | null; status: string }>>`
          select id,room_id as "roomId",status from reservation_rooms
          where reservation_id=${id}::uuid and property_id=${session.propertyId}::uuid for update
        `;
        // A screen that has not reloaded since the booking can still hold the
        // browser's temporary room ids; then every reserved room checks in.
        const knownRequested = requested?.filter((roomId) => rooms.some((room) => room.id === roomId));
        const toCheckIn = rooms.filter((room) => room.status === "reserved" && (!knownRequested?.length || knownRequested.includes(room.id)));
        if (toCheckIn.some((room) => !room.roomId)) throw new ReservationRequestError("Assign a room number before checking this room in.", 409);
        // Never mark the stay checked in while none of its rooms are.
        if (!toCheckIn.length && !rooms.some((room) => room.status === "checked_in")) throw new ReservationRequestError("No room on this reservation could be checked in. Reload the reservation and try again.", 409);
        if (toCheckIn.length) {
          const [blockedRoom] = await tx<Array<{ number: string }>>`
            select room.number from rooms room
            where room.id in ${tx(toCheckIn.map((item) => item.roomId!))}
              and room.property_id=${session.propertyId}::uuid
              and (
                room.active=false or room.service_status<>'rentable'
                or exists (
                  select 1 from maintenance_orders mo
                  where mo.room_id=room.id and mo.rentable=false
                    and mo.status not in ('completed','resolved','cancelled')
                    and mo.block_from < greatest(${current.departureDate}::date,${current.arrivalDate}::date + 1)
                    and mo.block_to >= ${current.arrivalDate}::date
                )
              )
            order by room.number limit 1 for update of room
          `;
          if (blockedRoom) throw new ReservationRequestError(`Room ${blockedRoom.number} is blocked and cannot be checked in. Assign another room.`, 409);
          await tx`
            update reservation_rooms set status='checked_in',checked_in_at=now(),updated_at=now()
            where id in ${tx(toCheckIn.map((room) => room.id))} and property_id=${session.propertyId}::uuid
          `;
          const numbers = await tx<Array<{ number: string }>>`select number from rooms where id in ${tx(toCheckIn.map((room) => room.roomId!))} order by number`;
          await logReservationActivity(tx, session, id, "Status", `Checked in · Room ${numbers.map((room) => room.number).join(", ")}`);
        }
      }
      // Stay details and remarks live in the notes JSON; merge rather than
      // overwrite so lifecycle history and booking details are kept.
      let nextNotes = changes.notes !== undefined ? changes.notes ?? null : current.notes;
      if (changes.details || changes.remark || changes.removeRemark) {
        let stored: Record<string, unknown> = {};
        try {
          const parsed = nextNotes ? JSON.parse(nextNotes) : {};
          stored = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { legacyNotes: nextNotes };
        } catch {
          stored = { legacyNotes: nextNotes };
        }
        if (changes.details) stored = { ...stored, ...changes.details };
        if (changes.remark) {
          const remarks = (stored.remarks && typeof stored.remarks === "object" ? stored.remarks : {}) as Record<string, Array<{ id: string; text: string; createdAt: string }>>;
          const list = Array.isArray(remarks[changes.remark.section]) ? remarks[changes.remark.section] : [];
          stored.remarks = { ...remarks, [changes.remark.section]: [...list, { id: crypto.randomUUID(), text: changes.remark.text, createdAt: new Date().toISOString() }] };
          await logReservationActivity(tx, session, id, "Reservation", `Remark added (${changes.remark.section}): ${changes.remark.text.slice(0, 300)}`);
        }
        if (changes.removeRemark) {
          const remarks = (stored.remarks && typeof stored.remarks === "object" ? stored.remarks : {}) as Record<string, Array<{ id: string; text: string; createdAt: string }>>;
          const list = Array.isArray(remarks[changes.removeRemark.section]) ? remarks[changes.removeRemark.section] : [];
          const removed = list.find((entry) => entry.id === changes.removeRemark!.id);
          if (!removed) throw new ReservationRequestError("That remark was already deleted. Reload the reservation.", 409);
          stored.remarks = { ...remarks, [changes.removeRemark.section]: list.filter((entry) => entry.id !== removed.id) };
          await logReservationActivity(tx, session, id, "Reservation", `Remark deleted (${changes.removeRemark.section}): ${removed.text.slice(0, 300)}`);
        }
        nextNotes = JSON.stringify(stored);
      }
      for (const change of describeNoteChanges(current.notes, nextNotes)) await logReservationActivity(tx, session, id, "Stay", change);
      if (nextArrival !== current.arrivalDate || nextDeparture !== current.departureDate) {
        const parts = [
          nextArrival !== current.arrivalDate ? `arrival ${current.arrivalDate} → ${nextArrival}` : "",
          nextDeparture !== current.departureDate ? `departure ${current.departureDate} → ${nextDeparture}` : "",
        ].filter(Boolean).join(", ");
        const extended = (nextDeparture > current.departureDate && changes.extensionNightlyRateCents !== undefined ? ` · added nights at ${money(changes.extensionNightlyRateCents)}` : "") + (rateEdits.length ? " · nightly rates set" : "") + extensionSourceNote;
        await logReservationActivity(tx, session, id, "Stay", `${nextDeparture > current.departureDate ? "Stay extended" : nextDeparture < current.departureDate ? "Stay shortened" : "Stay dates changed"}: ${parts}${extended}`);
      }
      await tx`
        update reservations set
          arrival_date=${nextArrival}::date,
          departure_date=${nextDeparture}::date,
          status=coalesce(${databaseStatus},status),
          notes=${nextNotes},
          version=version+1,
          updated_at=now()
        where id=${id}::uuid and property_id=${session.propertyId}::uuid
      `;
      // A date or rate change returns the new folio figures so the screen
      // shows what the server posted.
      const [figures] = datesChanged || rateEdits.length ? await tx<Array<{ roomRentCents: number; taxCents: number; chargesCents: number; paidCents: number }>>`
        select
          coalesce((select sum(c.amount_cents) from charges c join folios f on f.id=c.folio_id where f.reservation_id=${id}::uuid and c.type='Room Rent' and c.status='posted'),0)::int as "roomRentCents",
          coalesce((select sum(ct.amount_cents) from charge_taxes ct join charges c on c.id=ct.charge_id join folios f on f.id=c.folio_id where f.reservation_id=${id}::uuid and c.type='Room Rent' and c.status='posted'),0)::int as "taxCents",
          coalesce((select sum(c.amount_cents + coalesce((select sum(ct.amount_cents) from charge_taxes ct where ct.charge_id=c.id),0)) from charges c join folios f on f.id=c.folio_id where f.reservation_id=${id}::uuid and c.status='posted'),0)::int as "chargesCents",
          coalesce((select sum(pa.amount_cents) from payment_allocations pa join folios f on f.id=pa.folio_id where f.reservation_id=${id}::uuid),0)::int as "paidCents"
      ` : [];
      return { kind: "updated" as const, version: expectedVersion + 1, totals: figures ? { roomRentCents: figures.roomRentCents, taxCents: figures.taxCents, totalCents: figures.roomRentCents + figures.taxCents, balanceCents: figures.chargesCents - figures.paidCents } : undefined };
    });
    if (outcome.kind === "not-found") return Response.json({ error: "Reservation not found.", code: "NOT_FOUND" }, { status: 404 });
    if (outcome.kind === "conflict") return Response.json({ error: "Another employee changed this reservation. Review the latest version before saving.", code: "EDIT_CONFLICT", currentVersion: outcome.currentVersion }, { status: 409 });
    await recordChange({ propertyId: session.propertyId, actorAuthUserId: session.authUserId, entityType: "reservation", entityId: id, action: "updated", entityVersion: outcome.version, payload: {} });
    return Response.json({ id, version: outcome.version, ...changes, ...(outcome.totals ?? {}) });
  } catch (error) {
    if (error instanceof ReservationRequestError) return Response.json({ error: error.message }, { status: error.status });
    console.error("Production reservation update failed", { propertyId: session.propertyId, id, error });
    return Response.json({ error: "The reservation update could not be saved." }, { status: 500 });
  }
}

async function routePATCH(request: Request) {
  let session;
  try {
    session = await requirePropertySession(request, "reservations.manage");
  } catch (error) {
    return propertyAccessResponse(error);
  }
  const parsed = updateSchema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: "The reservation update is invalid.", issues: parsed.error.flatten() }, { status: 400 });
  const { id, expectedVersion, ...changes } = parsed.data;
  if (changes.arrivalDate && changes.departureDate && changes.departureDate < changes.arrivalDate) {
    return Response.json({ error: "Check-out cannot be before check-in." }, { status: 400 });
  }
  if (hasProductionDatabase()) return updateProductionReservation(session, id, expectedVersion, changes);
  const now = new Date().toISOString();
  const result = db.update(reservations).set({
    ...(changes.status ? { status: changes.status } : {}),
    ...(changes.notes !== undefined ? { notes: changes.notes } : {}),
    ...(changes.arrivalDate ? { arrivalDate: changes.arrivalDate } : {}),
    ...(changes.departureDate ? { departureDate: changes.departureDate } : {}),
    version: expectedVersion + 1,
    updatedAt: now,
  }).where(and(
    eq(reservations.id, id),
    eq(reservations.propertyId, session.propertyId),
    eq(reservations.version, expectedVersion),
  )).run();
  if (result.changes === 0) {
    const current = await db.query.reservations.findFirst({
      where: and(eq(reservations.id, id), eq(reservations.propertyId, session.propertyId)),
    });
    return Response.json({
      error: current ? "Another employee changed this reservation. Review the latest version before saving." : "Reservation not found.",
      code: current ? "EDIT_CONFLICT" : "NOT_FOUND",
      currentVersion: current?.version,
      current,
    }, { status: current ? 409 : 404 });
  }
  await recordChange({
    propertyId: session.propertyId,
    actorAuthUserId: session.authUserId,
    entityType: "reservation",
    entityId: id,
    action: "updated",
    entityVersion: expectedVersion + 1,
    payload: { changes },
  });
  return Response.json({ id, version: expectedVersion + 1, ...changes });
}

/** Each request gets its own context (who is acting, for the audit log). */
export const GET = withRequestContext(routeGET);
export const POST = withRequestContext(routePOST);
export const PATCH = withRequestContext(routePATCH);
