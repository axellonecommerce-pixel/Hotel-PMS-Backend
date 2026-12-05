-- Preserve every legacy advance-to-payroll allocation so imported balances
-- match the employee reconciliation that staff already approved.
INSERT INTO public.payroll_advance_allocations (
  property_id,advance_id,payroll_entry_id,allocation_type,allocation_date,amount_cents,note
)
SELECT
  ps.property_id,ea.id,pe.id,'payroll',(repayment->>'date')::date,(repayment->>'cents')::int,
  'Imported from employee payroll reconciliation'
FROM public.property_settings ps
CROSS JOIN LATERAL jsonb_array_elements(coalesce(ps.value::jsonb->'employees','[]'::jsonb)) employee
CROSS JOIN LATERAL jsonb_array_elements(coalesce(employee->'advances','[]'::jsonb)) advance
CROSS JOIN LATERAL jsonb_array_elements(coalesce(advance->'repayments','[]'::jsonb)) repayment
JOIN public.employee_advances ea ON ea.property_id=ps.property_id AND ea.legacy_settings_id=advance->>'id'
JOIN public.payroll_entries pe ON pe.property_id=ps.property_id AND pe.id=CASE WHEN repayment->>'entryId' ~* '^[0-9a-f-]{36}$' THEN (repayment->>'entryId')::uuid END
WHERE ps.key='application_settings'
  AND repayment->>'entryId' ~* '^[0-9a-f-]{36}$'
  AND repayment->>'date' ~ '^\d{4}-\d{2}-\d{2}$'
  AND repayment->>'cents' ~ '^\d+$'
  AND (repayment->>'cents')::int > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.payroll_advance_allocations existing
    WHERE existing.advance_id=ea.id AND existing.payroll_entry_id=pe.id
      AND existing.allocation_type='payroll' AND existing.allocation_date=(repayment->>'date')::date
      AND existing.amount_cents=(repayment->>'cents')::int
  );
--> statement-breakpoint

UPDATE public.employee_advances ea
SET status=CASE WHEN coalesce(applied.total,0) >= ea.amount_cents THEN 'settled' ELSE 'open' END,updated_at=now()
FROM (
  SELECT advance_id,sum(case when allocation_type='reversal' then -amount_cents else amount_cents end)::int AS total
  FROM public.payroll_advance_allocations GROUP BY advance_id
) applied
WHERE applied.advance_id=ea.id;
