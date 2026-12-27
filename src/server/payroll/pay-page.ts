// An employee's own pay page, opened from a private link (Payroll › her card
// › Pay page link). Read-only: what she has earned and not been paid, money
// she was given early, and her recent pay. Only a hash of the link's secret is
// stored, so the link cannot be rebuilt from the database.
import { createHash, randomBytes } from "node:crypto";

import type { Sql } from "postgres";

import { propertyBusinessDate } from "@/server/finance/production-finance";
import { hoursOwed } from "@/server/payroll/hours-owed";
import type { PayChange } from "@/server/payroll/pay-calculation";

export const newPayLinkSecret = () => randomBytes(32).toString("base64url");
export const payLinkHash = (secret: string) => createHash("sha256").update(secret).digest("hex");
export const validPayLinkSecret = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{40,60}$/.test(value);

export type Owed = { earlyCents: number; advanceCents: number; heldCents: number };

/**
 * Where she stands if her pay were settled today (the same rule as Payroll's
 * card): pay taken early comes off in full, advances oldest first and at most
 * `capCents` (the set amount a pay), advances on hold do not come off.
 */
export function payPosition(earnedCents: number, owed: Owed, capCents?: number) {
  const earned = Math.max(0, earnedCents);
  const earlyBack = Math.min(earned, Math.max(0, owed.earlyCents));
  const room = earned - earlyBack;
  const advanceBack = Math.min(room, Math.max(0, owed.advanceCents), capCents && capCents > 0 ? capCents : Number.POSITIVE_INFINITY);
  const total = owed.earlyCents + owed.advanceCents + owed.heldCents;
  return { toPayCents: room - advanceBack, owedAfterCents: Math.max(0, total - earlyBack - advanceBack) };
}

type StoredEmployee = { name?: string; payChanges?: PayChange[]; startDate?: string; weekStartDay?: number; roomRateCents?: number; takeBackPerPayCents?: number; withholdTaxes?: boolean };
type Stored = { property?: { name?: string; state?: string }; payroll?: { weekStartDay?: number }; employees?: StoredEmployee[] };

export type PayPage = {
  propertyName: string;
  employeeName: string;
  today: string;
  hourly: boolean;
  taxWithheld: boolean;
  notPaid: { since?: string; minutes: number; earnedCents: number; openShifts: number };
  owed: Owed;
  position: { toPayCents: number; owedAfterCents: number };
  takeBackPerPayCents?: number;
  pays: Array<{ start: string; end: string; paidOn: string; earnedCents: number; taxCents: number; otherCents: number; takenBackCents: number; paidCents: number; minutes: number; rooms: number }>;
  given: Array<{ date: string; kind: "early" | "advance" | "overpayment"; amountCents: number; leftCents: number }>;
  yearEarnedCents: number;
};

const key = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

/** Her pay page, or null when the link is wrong or turned off. Reads only. */
export async function loadPayPage(sql: Sql, secret: string): Promise<PayPage | null> {
  return sql.begin("read only", async (tx) => {
    const [link] = await tx<Array<{ propertyId: string; employeeId: string }>>`
      select property_id as "propertyId",employee_id as "employeeId" from employee_pay_links
      where token_hash=${payLinkHash(secret)} and revoked_at is null
    `;
    return link ? payPageFor(tx as never, link.propertyId, link.employeeId) : null;
  });
}

/** One employee's pay as her pay page shows it (also used for pay reminders). Reads only. */
export async function payPageFor(tx: Sql, propertyId: string, employeeId: string): Promise<PayPage | null> {
  {
    const [link] = await tx<Array<{ propertyId: string; employeeId: string; name: string | null; payType: string | null; hourlyRateCents: number | null; salaryCents: number | null; active: boolean; region: string | null; propertyName: string | null; settings: Stored | null }>>`
      select e.property_id as "propertyId",e.id as "employeeId",e.name,e.pay_method as "payType",e.hourly_rate_cents as "hourlyRateCents",e.fixed_rate_cents as "salaryCents",e.active,
        p.region,p.name as "propertyName",ps.value as settings
      from employees e join properties p on p.id=e.property_id
      left join property_settings ps on ps.property_id=e.property_id and ps.key='application_settings'
      where e.id=${employeeId}::uuid and e.property_id=${propertyId}::uuid
    `;
    if (!link) return null;
    const stored = link.settings ?? {};
    const mine = (Array.isArray(stored.employees) ? stored.employees : []).find((employee) => key(employee?.name) === key(link.name)) ?? {};
    const today = await propertyBusinessDate(tx as never, link.propertyId);
    const hourly = link.payType !== "salary";
    const state = stored.property?.state || link.region || "";
    const from = new Date(Date.parse(`${today}T12:00:00Z`) - 400 * 86_400_000).toISOString().slice(0, 10);
    const employee = { id: link.employeeId, name: link.name, payType: link.payType, hourlyRateCents: link.hourlyRateCents, salaryCents: link.salaryCents, active: link.active };
    const [owedHours] = hourly
      ? await hoursOwed(tx as never, link.propertyId, state, [employee], from, {
          payChanges: new Map(Array.isArray(mine.payChanges) ? [[key(link.name), mine.payChanges]] : []),
          startDates: new Map(typeof mine.startDate === "string" ? [[key(link.name), mine.startDate]] : []),
          weekStartOf: new Map([[link.employeeId, Number.isInteger(mine.weekStartDay) ? mine.weekStartDay! : Number.isInteger(stored.payroll?.weekStartDay) ? stored.payroll!.weekStartDay! : 1]]),
          roomRateOf: new Map(Number.isInteger(mine.roomRateCents) && mine.roomRateCents! > 0 ? [[key(link.name), mine.roomRateCents!]] : []),
        })
      : [];
    const advances = await tx<Array<{ date: string; type: string; strategy: string; amountCents: number; leftCents: number; status: string }>>`
      select ea.issued_on::text as date,ea.advance_type as type,ea.allocation_strategy as strategy,ea.amount_cents as "amountCents",ea.status,
        greatest(0,ea.amount_cents-coalesce((select sum(case when paa.allocation_type='reversal' then -paa.amount_cents else paa.amount_cents end) from payroll_advance_allocations paa where paa.advance_id=ea.id),0))::int as "leftCents"
      from employee_advances ea where ea.property_id=${link.propertyId}::uuid and ea.employee_id=${link.employeeId}::uuid and ea.status<>'void'
      order by ea.issued_on desc,ea.created_at desc
    `;
    const owed: Owed = { earlyCents: 0, advanceCents: 0, heldCents: 0 };
    for (const advance of advances) {
      if (advance.status !== "open" || !advance.leftCents) continue;
      if (advance.type === "partial_pay") owed.earlyCents += advance.leftCents;
      else if (advance.strategy === "unallocated") owed.heldCents += advance.leftCents;
      else owed.advanceCents += advance.leftCents;
    }
    const pays = await tx<Array<{ start: string; end: string; paidOn: string; earnedCents: number; taxCents: number; otherCents: number; takenBackCents: number; minutes: number; rooms: number }>>`
      select pp.starts_on::text as start,pp.ends_on::text as "end",pe.paid_on::text as "paidOn",
        (pe.gross_pay_cents+coalesce(case when pe.description ~ '^\\s*\\{' then (pe.description::jsonb->>'adjustmentCents')::int end,0))::int as "earnedCents",
        coalesce(pe.withholding_cents,0)::int as "taxCents",coalesce(pe.deduction_cents,0)::int as "otherCents",coalesce(pe.advance_applied_cents,0)::int as "takenBackCents",
        (pe.regular_minutes+pe.overtime_minutes+coalesce(case when pe.description ~ '^\\s*\\{' then (pe.description::jsonb->>'doubleTimeMinutes')::int end,0))::int as minutes,
        coalesce(case when pe.description ~ '^\\s*\\{' then (pe.description::jsonb->>'rooms')::int end,0)::int as rooms
      from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
      where pe.property_id=${link.propertyId}::uuid and pe.employee_id=${link.employeeId}::uuid and pe.paid and pe.paid_on is not null
        and not (pe.description ~ '^\\s*\\{' and coalesce((pe.description::jsonb->>'removed')::boolean,false))
      order by pe.paid_on desc,pp.ends_on desc
    `;
    const takeBack = Number.isInteger(mine.takeBackPerPayCents) && mine.takeBackPerPayCents! > 0 ? mine.takeBackPerPayCents : undefined;
    const earnedCents = owedHours?.grossCents ?? 0;
    return {
      propertyName: stored.property?.name?.trim() || link.propertyName || "Your motel",
      employeeName: link.name?.trim() || "",
      today,
      hourly,
      taxWithheld: mine.withholdTaxes !== false,
      notPaid: { since: owedHours?.start, minutes: owedHours?.minutes ?? 0, earnedCents, openShifts: owedHours?.openShifts ?? 0 },
      owed,
      position: payPosition(earnedCents, owed, takeBack),
      takeBackPerPayCents: takeBack,
      pays: pays.slice(0, 26).map((pay) => ({ ...pay, paidCents: Math.max(0, pay.earnedCents - pay.taxCents - pay.otherCents - pay.takenBackCents) })),
      given: advances.slice(0, 20).map((advance) => ({ date: advance.date, kind: advance.type === "partial_pay" ? "early" : advance.type === "overpayment" ? "overpayment" : "advance", amountCents: advance.amountCents, leftCents: advance.status === "open" ? advance.leftCents : 0 })),
      yearEarnedCents: pays.filter((pay) => pay.paidOn.slice(0, 4) === today.slice(0, 4)).reduce((sum, pay) => sum + pay.earnedCents, 0),
    };
  }
}

const escape = (value: unknown) => String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const hours = (minutes: number) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
const day = (date?: string) => (date ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`)) : "");

/** The page's content (everything escaped). */
export function payPageHtml(page: PayPage) {
  const owedTotal = page.owed.earlyCents + page.owed.advanceCents + page.owed.heldCents;
  const kindLabel = { early: "Pay taken early", advance: "Advance", overpayment: "Paid too much" } as const;
  const now = page.hourly
    ? `<section class="card main"><h2>Not paid yet</h2>
      <p class="muted">${page.notPaid.since ? `Since ${escape(day(page.notPaid.since))}` : "All your hours are paid."}</p>
      <dl><div><dt>Hours</dt><dd>${escape(hours(page.notPaid.minutes))}</dd></div>
      <div><dt>Earned${page.taxWithheld ? " (before tax)" : ""}</dt><dd>${escape(money(page.notPaid.earnedCents))}</dd></div>
      <div><dt>Already given to you</dt><dd>${escape(money(owedTotal))}</dd></div>
      <div class="big"><dt>Left to pay</dt><dd>${escape(money(page.position.toPayCents))}</dd></div></dl>
      ${page.position.owedAfterCents ? `<p class="note">After payday you still owe ${escape(money(page.position.owedAfterCents))}${page.takeBackPerPayCents ? `; ${escape(money(page.takeBackPerPayCents))} comes off each pay` : "; it comes off your next pay"}.</p>` : ""}
      ${page.notPaid.openShifts ? `<p class="note">${page.notPaid.openShifts} shift${page.notPaid.openShifts === 1 ? " has" : "s have"} no clock-out yet, so those hours are not counted. Ask the front desk.</p>` : ""}
      </section>`
    : "";
  const pays = page.pays.length
    ? `<ol class="list">${page.pays.map((pay) => `<li><div><strong>${escape(day(pay.start))} – ${escape(day(pay.end))}</strong>
        <span class="muted">Paid ${escape(day(pay.paidOn))}${pay.minutes ? ` · ${escape(hours(pay.minutes))}` : ""}${pay.rooms ? ` · ${pay.rooms} rooms` : ""}</span>
        <span class="muted">Earned ${escape(money(pay.earnedCents))}${pay.taxCents ? ` · tax ${escape(money(pay.taxCents))}` : ""}${pay.otherCents ? ` · deductions ${escape(money(pay.otherCents))}` : ""}${pay.takenBackCents ? ` · taken back ${escape(money(pay.takenBackCents))}` : ""}</span></div>
        <b>${escape(money(pay.paidCents))}</b></li>`).join("")}</ol>`
    : `<p class="muted">No pay yet.</p>`;
  const given = page.given.length
    ? `<ol class="list">${page.given.map((item) => `<li><div><strong>${escape(kindLabel[item.kind])}</strong><span class="muted">${escape(day(item.date))}${item.leftCents ? ` · ${escape(money(item.leftCents))} still owed` : " · paid back"}</span></div><b>${escape(money(item.amountCents))}</b></li>`).join("")}</ol>`
    : `<p class="muted">Nothing given before payday.</p>`;
  return `<header><p class="muted">${escape(page.propertyName)}</p><h1>${escape(page.employeeName)}'s pay</h1><p class="muted">As of ${escape(day(page.today))}</p></header>
${now}
<section class="card"><h2>Your pay</h2><p class="muted">Earned this year: ${escape(money(page.yearEarnedCents))}</p>${pays}</section>
<section class="card"><h2>Money given before payday</h2>${given}</section>
<p class="muted small">Read only. Questions about your pay? Ask the front desk. This is not a tax form.</p>`;
}
