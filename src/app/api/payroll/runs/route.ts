import type { TransactionSql } from "postgres";
import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { withIdempotency } from "@/server/http/idempotency";
import { withRequestContext } from "@/server/db/request-context";
import { canTransitionPayrollRun, minimumWageCentsFor, payrollExceptions, type PayrollRunStatus } from "@/server/payroll/control";
import { grossPayCents, payForPeriod, roomPay, splitWorkedMinutes, type PayChange, type WorkDay } from "@/server/payroll/pay-calculation";
import { roomsCleanedCountSql } from "@/server/housekeeping/rooms-cleaned";

const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const createSchema = z.object({
  id: z.string().uuid(), runType: z.enum(["regular", "manual", "off_cycle", "correction"]),
  startsOn: iso, endsOn: iso, payDate: iso, name: z.string().trim().max(100).optional(), notes: z.string().trim().max(500).optional(),
  employeeIds: z.array(z.string().uuid()).min(1), sourceRunId: z.string().uuid().optional(),
}).refine((value) => value.endsOn >= value.startsOn, { message: "The end date must not be before the start date." })
  .refine((value) => (Date.parse(value.endsOn) - Date.parse(value.startsOn)) / 86_400_000 <= 93, { message: "A payroll run cannot exceed 93 days." })
  .refine((value) => value.runType !== "correction" || Boolean(value.sourceRunId && value.notes), { message: "Choose the original paid run and enter a correction reason." });
const transitionSchema = z.object({ id: z.string().uuid(), version: z.number().int().positive(), status: z.enum(["draft", "review", "approved", "paid", "cancelled"]), note: z.string().trim().max(500).optional() });

type Tx = TransactionSql<Record<string, never>>;
type StoredEmployee = { name?: string; payChanges?: PayChange[]; startDate?: string; payFrequency?: string; weekStartDay?: number; roomRateCents?: number };
type StoredSettings = { property?: { state?: string }; payroll?: { frequency?: string; weekStartDay?: number; localMinimumWageCents?: number }; employees?: StoredEmployee[] };
type Employee = { id: string; name: string | null; role: string | null; hourlyRateCents: number | null; payType: string | null; salaryCents: number | null; active: boolean };
const key = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
class PayrollRunInputError extends Error {}

async function runExceptions(tx: Tx, propertyId: string, runId: string, minimumWageCents?: number) {
  const rows = await tx<Array<{ employeeId: string; employeeName: string; regularMinutes: number; overtimeMinutes: number; doubleTimeMinutes: number; rateCents: number; grossCents: number; minimumWageCents: number; openShifts: number }>>`
    select pe.employee_id as "employeeId",e.name as "employeeName",pe.regular_minutes as "regularMinutes",coalesce(pe.overtime_minutes,0)::int as "overtimeMinutes",
      coalesce(case when pe.description like '{%' then (pe.description::jsonb->>'doubleTimeMinutes')::int end,0)::int as "doubleTimeMinutes",
      coalesce(pe.rate_cents,0)::int as "rateCents",pe.gross_pay_cents::int as "grossCents",${minimumWageCents ?? 0}::int as "minimumWageCents",
      (select count(*) from time_entries te where te.property_id=pe.property_id and te.employee_id=pe.employee_id and te.clock_out_at is null and te.work_date between pr.starts_on and pr.ends_on)::int as "openShifts"
    from payroll_entries pe join employees e on e.id=pe.employee_id join payroll_runs pr on pr.id=pe.payroll_run_id where pe.property_id=${propertyId}::uuid and pe.payroll_run_id=${runId}::uuid
  `;
  return rows.flatMap((row) => payrollExceptions({ employeeId: row.employeeId, employeeName: row.employeeName, regularMinutes: row.regularMinutes, overtimeMinutes: row.overtimeMinutes, doubleTimeMinutes: row.doubleTimeMinutes, hourlyRateCents: row.rateCents, grossCents: row.grossCents, netPayCents: row.grossCents, advanceAppliedCents: 0, minimumWageCents: row.minimumWageCents || undefined, openShiftCount: row.openShifts }));
}

async function routeGET(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    if (!hasProductionDatabase()) return Response.json({ runs: [] });
    const runs = await productionSql()<Array<Record<string, unknown>>>`
      select pr.id,pr.run_type as "runType",pr.status,pr.starts_on::text as "startsOn",pr.ends_on::text as "endsOn",pr.pay_date::text as "payDate",
        pr.name,pr.notes,pr.version,pr.approved_at as "approvedAt",pr.finalized_at as "finalizedAt",
        count(pe.id)::int as "employeeCount",coalesce(sum(pe.gross_pay_cents),0)::int as "grossCents",coalesce(sum(pe.net_pay_cents),0)::int as "netPayCents",
        coalesce(sum(pe.advance_applied_cents),0)::int as "advanceAppliedCents",coalesce(array_agg(pe.employee_id) filter(where pe.employee_id is not null),'{}'::uuid[]) as "employeeIds"
      from payroll_runs pr left join payroll_entries pe on pe.payroll_run_id=pr.id
      where pr.property_id=${session.propertyId}::uuid group by pr.id order by pr.starts_on desc,pr.created_at desc limit 200
    `;
    return Response.json({ runs });
  } catch (error) { return propertyAccessResponse(error); }
}

async function routePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Enter valid payroll dates." }, { status: 400 });
    if (!hasProductionDatabase()) return Response.json({ error: "Payroll database is unavailable." }, { status: 503 });
    const input = parsed.data;
    const result = await productionSql().begin(async (tx) => {
      const [settingsRow] = await tx<Array<{ value: StoredSettings; region: string | null }>>`select ps.value,p.region from properties p left join property_settings ps on ps.property_id=p.id and ps.key='application_settings' where p.id=${session.propertyId}::uuid`;
      const settings = settingsRow?.value ?? {};
      const roster = Array.isArray(settings.employees) ? settings.employees : [];
      const rosterNames = roster.map((item) => key(item.name)).filter(Boolean);
      const employees = await tx<Employee[]>`select id,name,job_role as role,hourly_rate_cents as "hourlyRateCents",pay_method as "payType",fixed_rate_cents as "salaryCents",active from employees where property_id=${session.propertyId}::uuid and id=any(${input.employeeIds}::uuid[]) and lower(name)=any(${rosterNames}::text[]) and active=true`;
      if (employees.length !== input.employeeIds.length) return { error: "Choose active employees from Settings › Employees." };
      if (input.sourceRunId) {
        const [source] = await tx<Array<{ status: string }>>`select status from payroll_runs where id=${input.sourceRunId}::uuid and property_id=${session.propertyId}::uuid`;
        if (!source || source.status !== "paid") return { error: "A correction must reference a finalized paid run." };
      }
      if (!input.sourceRunId) {
        const [overlap] = await tx<Array<{ count: number }>>`
          select count(*)::int as count from payroll_entries pe join pay_periods pp on pp.id=pe.pay_period_id
          where pe.property_id=${session.propertyId}::uuid and pe.employee_id=any(${input.employeeIds}::uuid[]) and pe.paid
            and pp.starts_on <= ${input.endsOn}::date and pp.ends_on >= ${input.startsOn}::date
        `;
        if (overlap.count) return { error: "One or more selected employees already have finalized payroll covering these work dates. Use a correction run instead." };
      }
      const [period] = await tx<Array<{ id: string; start: string; end: string; status: string }>>`
        insert into pay_periods(property_id,starts_on,ends_on,scheduled_pay_date,status) values(${session.propertyId}::uuid,${input.startsOn}::date,${input.endsOn}::date,${input.payDate}::date,${input.runType === "regular" ? "open" : "custom"})
        on conflict(property_id,starts_on,ends_on) do update set scheduled_pay_date=excluded.scheduled_pay_date returning id,starts_on::text as start,ends_on::text as end,status
      `;
      const [run] = await tx<Array<{ id: string; version: number }>>`
        insert into payroll_runs(id,property_id,pay_period_id,run_type,status,starts_on,ends_on,pay_date,name,notes,source_run_id)
        values(${input.id}::uuid,${session.propertyId}::uuid,${period.id}::uuid,${input.runType},'draft',${input.startsOn}::date,${input.endsOn}::date,${input.payDate}::date,${input.name ?? null},${input.notes ?? null},${input.sourceRunId ?? null}::uuid)
        returning id,version
      `;
      const worked = await tx<Array<{ employeeId: string; date: string; minutes: number; rooms: number }>>`
        select te.employee_id as "employeeId",te.work_date::text as date,sum(greatest(0,extract(epoch from (te.clock_out_at-te.clock_in_at))/60-te.break_minutes))::int as minutes,
          sum(${tx.unsafe(roomsCleanedCountSql("te"))})::int as rooms
        from time_entries te where te.property_id=${session.propertyId}::uuid and te.employee_id=any(${input.employeeIds}::uuid[])
          and te.clock_out_at is not null and te.work_date between ${input.startsOn}::date and ${input.endsOn}::date group by 1,2
      `;
      const byName = new Map(roster.map((item) => [key(item.name), item] as const));
      const state = settings.property?.state || settingsRow?.region || "";
      let entryRows = employees.map((employee) => {
        const configured = byName.get(key(employee.name));
        const pay = payForPeriod(employee, configured?.payChanges, input.startsOn);
        const days: WorkDay[] = worked.filter((day) => day.employeeId === employee.id).map((day) => ({ date: day.date, minutes: day.minutes }));
        const split = splitWorkedMinutes(days, input.startsOn, input.endsOn, state, configured?.weekStartDay ?? settings.payroll?.weekStartDay ?? 1);
        const salaried = pay.payType === "salary";
        const rate = salaried ? pay.salary : pay.hourly;
        const roomRate = salaried || !Number.isInteger(configured?.roomRateCents) ? 0 : Math.max(0, Math.min(100_000, configured!.roomRateCents!));
        const roomCount = roomRate ? worked.filter((day) => day.employeeId === employee.id).reduce((sum, day) => sum + day.rooms, 0) : 0;
        const rooms = roomPay(split, roomCount, roomRate);
        return { employee: employee.id, type: salaried ? "salary" : "hourly", regular: split.regularMinutes, overtime: salaried ? 0 : split.overtimeMinutes, double: salaried ? 0 : split.doubleTimeMinutes, rate, gross: salaried ? rate : grossPayCents(split, rate) + rooms.roomCents + rooms.overtimeCents,
          rooms: rooms.roomCents ? roomCount : 0, roomRate: rooms.roomCents ? roomRate : 0, roomPay: rooms.roomCents, roomOvertime: rooms.overtimeCents };
      });
      if (input.sourceRunId) {
        const sourceEntries = await tx<Array<{ employeeId: string; grossCents: number }>>`
          select employee_id as "employeeId",(gross_pay_cents+coalesce(case when description like '{%' then (description::jsonb->>'adjustmentCents')::int else 0 end,0))::int as "grossCents"
          from payroll_entries where property_id=${session.propertyId}::uuid and payroll_run_id=${input.sourceRunId}::uuid
        `;
        if (sourceEntries.length !== employees.length) throw new PayrollRunInputError("Choose only employees included in the original finalized run.");
        const originalByEmployee = new Map(sourceEntries.map((entry) => [entry.employeeId, entry.grossCents]));
        const differences = entryRows.map((entry) => ({ ...entry, gross: entry.gross - (originalByEmployee.get(entry.employee) ?? 0) }));
        if (differences.some((entry) => entry.gross < 0)) throw new PayrollRunInputError("This correction would recover an overpayment. Record an employee repayment or carry-forward advance in Payments instead of creating negative payroll.");
        entryRows = differences.filter((entry) => entry.gross > 0);
        if (!entryRows.length) throw new PayrollRunInputError("The recalculated wages do not create an underpayment. No correction run is needed.");
      }
      await tx`
        insert into payroll_entries(property_id,pay_period_id,payroll_run_id,employee_id,calculation_type,regular_minutes,overtime_minutes,rate_cents,description,gross_pay_cents,net_pay_cents,paid)
        select ${session.propertyId}::uuid,${period.id}::uuid,${run.id}::uuid,x.employee,x.type,x.regular,x.overtime,x.rate,
          jsonb_build_object('adjustmentCents',0,'status','Pending','doubleTimeMinutes',x.double,'rooms',x.rooms,'roomRateCents',x."roomRate",'roomPayCents',x."roomPay",'roomOvertimeCents',x."roomOvertime")::text,x.gross,x.gross,false
        from jsonb_to_recordset(${tx.json(entryRows)}) as x(employee uuid,type text,regular int,overtime int,double int,rate int,gross int,rooms int,"roomRate" int,"roomPay" int,"roomOvertime" int)
        on conflict(payroll_run_id,employee_id) where payroll_run_id is not null do update set calculation_type=excluded.calculation_type,
          regular_minutes=excluded.regular_minutes,overtime_minutes=excluded.overtime_minutes,rate_cents=excluded.rate_cents,description=excluded.description,
          gross_pay_cents=excluded.gross_pay_cents,net_pay_cents=excluded.net_pay_cents,version=payroll_entries.version+1,updated_at=now()
        where payroll_entries.paid=false
      `;
      if (input.sourceRunId) {
        await tx`
          insert into payroll_corrections(property_id,payroll_run_id,payroll_entry_id,correction_type,reason,corrected_run_id,created_by_auth_user_id)
          select ${session.propertyId}::uuid,${input.sourceRunId}::uuid,source.id,'other',${input.notes ?? "Payroll correction"},${run.id}::uuid,${session.authUserId ?? null}::uuid
          from payroll_entries source where source.payroll_run_id=${input.sourceRunId}::uuid and source.employee_id=any(${input.employeeIds}::uuid[])
        `;
      }
      return { run };
    });
    if ("error" in result) return Response.json({ error: result.error }, { status: 400 });
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof PayrollRunInputError) return Response.json({ error: error.message }, { status: 409 });
    return propertyAccessResponse(error);
  }
}

async function routePATCH(request: Request) {
  try {
    const session = await requirePropertySession(request, "payroll.manage");
    const parsed = transitionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: "Enter a valid payroll transition." }, { status: 400 });
    const input = parsed.data;
    const result = await productionSql().begin(async (tx) => {
      const [run] = await tx<Array<{ status: PayrollRunStatus; version: number }>>`select status,version from payroll_runs where id=${input.id}::uuid and property_id=${session.propertyId}::uuid for update`;
      if (!run) return { error: "Payroll run not found.", status: 404 };
      if (run.version !== input.version) return { error: "Payroll changed since you opened it. Review the latest totals.", status: 409 };
      if (!canTransitionPayrollRun(run.status, input.status)) return { error: `Payroll cannot move from ${run.status} to ${input.status}.`, status: 409 };
      const [propertySettings] = await tx<Array<{ value: StoredSettings; region: string | null }>>`select ps.value,p.region from properties p left join property_settings ps on ps.property_id=p.id and ps.key='application_settings' where p.id=${session.propertyId}::uuid`;
      const minimumWageCents = minimumWageCentsFor(propertySettings?.value?.property?.state || propertySettings?.region, propertySettings?.value?.payroll?.localMinimumWageCents);
      const issues = await runExceptions(tx, session.propertyId, input.id, minimumWageCents);
      if (input.status === "approved" && issues.some((issue) => issue.severity === "blocking")) return { error: "Resolve blocking payroll issues before approval.", status: 409, issues };
      if (input.status === "paid") {
        const [unpaid] = await tx<Array<{ count: number }>>`select count(*)::int as count from payroll_entries where payroll_run_id=${input.id}::uuid and paid=false`;
        if (unpaid.count) return { error: "Record every employee payment before finalizing this run.", status: 409 };
      }
      const snapshotRows = input.status === "paid" ? await tx<Array<Record<string, unknown>>>`select pe.*,e.name as employee_name from payroll_entries pe join employees e on e.id=pe.employee_id where pe.payroll_run_id=${input.id}::uuid order by e.name` : null;
      const snapshot = snapshotRows ? JSON.parse(JSON.stringify([...snapshotRows])) as Array<Record<string, string | number | boolean | null>> : null;
      if (input.status === "approved" || input.status === "draft") await tx`
        update payroll_entries set description=(coalesce(case when description like '{%' then description::jsonb else '{}'::jsonb end,'{}'::jsonb) || jsonb_build_object('status',${input.status === "approved" ? "Approved" : "Pending"}))::text,
          version=version+1,updated_at=now() where payroll_run_id=${input.id}::uuid and paid=false
      `;
      const [updated] = await tx<Array<{ id: string; version: number; status: PayrollRunStatus }>>`
        update payroll_runs set status=${input.status},notes=coalesce(${input.note ?? null},notes),version=version+1,updated_at=now(),
          approved_at=case when ${input.status}='approved' then now() else approved_at end,
          approved_by_auth_user_id=case when ${input.status}='approved' then ${session.authUserId ?? null}::uuid else approved_by_auth_user_id end,
          finalized_at=case when ${input.status}='paid' then now() else finalized_at end,
          finalized_by_auth_user_id=case when ${input.status}='paid' then ${session.authUserId ?? null}::uuid else finalized_by_auth_user_id end,
          final_snapshot=case when ${input.status}='paid' then ${tx.json(snapshot ?? [])}::jsonb else final_snapshot end
        where id=${input.id}::uuid and property_id=${session.propertyId}::uuid returning id,version,status
      `;
      return { run: updated, issues };
    });
    if ("error" in result) return Response.json({ error: result.error, ...(result.issues ? { issues: result.issues } : {}) }, { status: result.status });
    return Response.json(result);
  } catch (error) { return propertyAccessResponse(error); }
}

export const GET = withRequestContext(routeGET);
export const POST = withRequestContext(withIdempotency(routePOST));
export const PATCH = withRequestContext(withIdempotency(routePATCH));
