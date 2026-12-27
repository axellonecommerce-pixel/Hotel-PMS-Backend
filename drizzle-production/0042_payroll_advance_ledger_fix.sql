-- Wages settled from an employee advance were once credited to "Payroll
-- Withholding & Advances" instead of "Employee Advances". The trial balance
-- then showed employees owing the full advances given, plus a credit owed to
-- no one. This moves each such amount to "Employee Advances" with a dated
-- correcting entry (on the property's open business day); the original lines
-- stay as they are, for the audit trail. Safe to re-run: a wage that already
-- has its correction is skipped.
INSERT INTO public.ledger_entries (property_id, business_date, account, debit_cents, credit_cents, resource_type, resource_id, description)
SELECT wrong.property_id,
  coalesce(
    (SELECT bd.business_date FROM public.business_days bd WHERE bd.property_id = wrong.property_id AND bd.status = 'open' ORDER BY bd.business_date LIMIT 1),
    (now() AT TIME ZONE coalesce((SELECT p.timezone FROM public.properties p WHERE p.id = wrong.property_id), 'UTC'))::date
  ),
  line.account, line.debit_cents, line.credit_cents, 'payroll', wrong.resource_id,
  'Correction: wages settled from employee advance belong in Employee Advances'
FROM (
  SELECT property_id, resource_id, sum(credit_cents - debit_cents)::int AS cents
  FROM public.ledger_entries
  WHERE account = 'Payroll Withholding & Advances' AND resource_type = 'payroll'
  GROUP BY property_id, resource_id
  HAVING sum(credit_cents - debit_cents) > 0
) wrong
CROSS JOIN LATERAL (VALUES
  ('Payroll Withholding & Advances', wrong.cents, 0),
  ('Employee Advances', 0, wrong.cents)
) AS line(account, debit_cents, credit_cents)
WHERE NOT EXISTS (
  SELECT 1 FROM public.ledger_entries done
  WHERE done.property_id = wrong.property_id AND done.resource_type = 'payroll' AND done.resource_id = wrong.resource_id
    AND done.description = 'Correction: wages settled from employee advance belong in Employee Advances'
);
