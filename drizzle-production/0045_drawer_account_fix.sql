-- Money given from the front desk drawer was once credited to "Cash on Hand -
-- Drawer" instead of "Cash", the drawer's ledger account. The trial balance
-- then showed one drawer account below zero and the other too high. This moves
-- each such amount to "Cash" with a dated correcting entry (on the property's
-- open business day); the original lines stay as they are, for the audit
-- trail. Safe to re-run: an amount that already has its correction is skipped.
INSERT INTO public.ledger_entries (property_id, business_date, account, debit_cents, credit_cents, resource_type, resource_id, description)
SELECT wrong.property_id,
  coalesce(
    (SELECT bd.business_date FROM public.business_days bd WHERE bd.property_id = wrong.property_id AND bd.status = 'open' ORDER BY bd.business_date LIMIT 1),
    (now() AT TIME ZONE coalesce((SELECT p.timezone FROM public.properties p WHERE p.id = wrong.property_id), 'UTC'))::date
  ),
  line.account,
  CASE WHEN wrong.cents > 0 THEN line.debit_if_credit ELSE line.credit_if_credit END * abs(wrong.cents),
  CASE WHEN wrong.cents > 0 THEN line.credit_if_credit ELSE line.debit_if_credit END * abs(wrong.cents),
  wrong.resource_type, wrong.resource_id,
  'Correction: front desk drawer money belongs in Cash'
FROM (
  SELECT property_id, resource_type, resource_id, sum(credit_cents - debit_cents)::int AS cents
  FROM public.ledger_entries
  WHERE account = 'Cash on Hand - Drawer'
  GROUP BY property_id, resource_type, resource_id
  HAVING sum(credit_cents - debit_cents) <> 0
) wrong
-- A credit left in the wrong account is debited back out of it and credited
-- to Cash (a debit, the other way round).
CROSS JOIN LATERAL (VALUES
  ('Cash on Hand - Drawer', 1, 0),
  ('Cash', 0, 1)
) AS line(account, debit_if_credit, credit_if_credit)
WHERE NOT EXISTS (
  SELECT 1 FROM public.ledger_entries done
  WHERE done.property_id = wrong.property_id AND done.resource_type = wrong.resource_type
    AND done.resource_id IS NOT DISTINCT FROM wrong.resource_id
    AND done.description = 'Correction: front desk drawer money belongs in Cash'
);
