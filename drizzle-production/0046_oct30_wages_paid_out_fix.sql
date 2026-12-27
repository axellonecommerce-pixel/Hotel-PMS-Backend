-- Sun Star Inn: the $267 drawer paid out on 2026-11-01 ("Paid out to
-- Housekeeper") was Keyle's 2026-10-30 wages, which Payroll also recorded
-- (paid in cash before cash sources were tracked). The wages were counted
-- twice as an expense: once as Payroll Expense and once as Paid Outs. The owner
-- confirmed they are the same money.
--
-- This takes the $267 out of Paid Outs and puts it against the wages' cash
-- line ("Cash - Unspecified"), so the wages count once and the cash came from
-- the drawer, as the drawer count shows. It is a dated correcting entry on the
-- open business day; the original lines and the paid out stay as they are, for
-- the audit trail. It does nothing unless the original paid-out lines exist,
-- and is safe to re-run.
INSERT INTO public.ledger_entries (property_id, business_date, account, debit_cents, credit_cents, resource_type, resource_id, description)
SELECT po.property_id,
  coalesce(
    (SELECT bd.business_date FROM public.business_days bd WHERE bd.property_id = po.property_id AND bd.status = 'open' ORDER BY bd.business_date LIMIT 1),
    (now() AT TIME ZONE coalesce((SELECT p.timezone FROM public.properties p WHERE p.id = po.property_id), 'UTC'))::date
  ),
  line.account, line.debit_cents, line.credit_cents, 'paid-out', po.resource_id,
  'Correction: this paid out was the 2026-10-30 wages, already counted in Payroll'
FROM (
  SELECT property_id, resource_id
  FROM public.ledger_entries
  WHERE property_id = 'dab4164f-f7a8-46fa-8aa9-72e30924725d'
    AND resource_type = 'paid-out' AND resource_id = 'fe0a1c32-c82c-48c9-9ebf-8d483321a9d9'
    AND account = 'Paid Outs' AND business_date = '2026-11-01' AND debit_cents = 26700
  LIMIT 1
) po
CROSS JOIN LATERAL (VALUES
  ('Cash - Unspecified', 26700, 0),
  ('Paid Outs', 0, 26700)
) AS line(account, debit_cents, credit_cents)
WHERE NOT EXISTS (
  SELECT 1 FROM public.ledger_entries done
  WHERE done.property_id = po.property_id AND done.resource_type = 'paid-out' AND done.resource_id = po.resource_id
    AND done.description = 'Correction: this paid out was the 2026-10-30 wages, already counted in Payroll'
);
