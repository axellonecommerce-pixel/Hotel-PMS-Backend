-- Opening Payroll used to leave pay rows behind: every date range looked at
-- saved a pay period with a pending line per employee ($0 lines, and full
-- salaries for ranges of a few days), and $0 lines stayed in old pay periods.
-- Nobody approved, paid, adjusted or typed hours into them; Payroll worked
-- them out only to show them and works them out again when needed. This
-- removes only those untouched lines (the audit log keeps a copy of each),
-- then pay periods left with no pay and no pay run. Paid, approved, edited
-- and deleted-marker lines, and anything a payment, advance, allocation or
-- correction points at, are never touched. Safe to re-run.
WITH stale AS (
SELECT pe.id
FROM public.payroll_entries pe
JOIN public.pay_periods pp ON pp.id = pe.pay_period_id
WHERE NOT pe.paid AND pe.payroll_run_id IS NULL
  AND pe.updated_at < now() - interval '1 hour'
  AND (CASE WHEN pe.description ~ '^\s*\{' THEN
    coalesce(pe.description::jsonb->>'status', 'Pending') <> 'Approved'
    AND coalesce((pe.description::jsonb->>'adjustmentCents')::int, 0) = 0
    AND coalesce(jsonb_typeof(pe.description::jsonb->'manualHours'), 'null') <> 'object'
    AND NOT coalesce((pe.description::jsonb->>'removed')::boolean, false)
  ELSE true END)
  AND NOT EXISTS (SELECT 1 FROM public.payroll_payments x WHERE x.payroll_entry_id = pe.id)
  AND NOT EXISTS (SELECT 1 FROM public.payroll_advance_allocations x WHERE x.payroll_entry_id = pe.id)
  AND NOT EXISTS (SELECT 1 FROM public.payroll_corrections x WHERE x.payroll_entry_id = pe.id)
  AND NOT EXISTS (SELECT 1 FROM public.employee_advances x WHERE pe.id = ANY(x.linked_entry_ids))
  AND (
    -- A date range that was only looked at.
    pp.status = 'custom'
    -- A $0 line in a pay period that ended more than 30 days ago.
    OR (pe.gross_pay_cents = 0 AND pe.regular_minutes = 0 AND coalesce(pe.overtime_minutes, 0) = 0
        AND pp.ends_on < current_date - 30)
  )
)
DELETE FROM public.payroll_entries pe USING stale s WHERE pe.id = s.id;
--> statement-breakpoint
DELETE FROM public.pay_periods pp
WHERE NOT EXISTS (SELECT 1 FROM public.payroll_entries pe WHERE pe.pay_period_id = pp.id)
  AND NOT EXISTS (SELECT 1 FROM public.payroll_runs pr WHERE pr.pay_period_id = pp.id)
  AND pp.created_at < now() - interval '1 hour';
