-- Controlled payroll runs, normalized employee advances, allocations,
-- payments and corrections. Additive only: existing pay periods and entries
-- remain untouched and readable while they are migrated into controlled runs.

CREATE TABLE IF NOT EXISTS public.payroll_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  pay_period_id uuid REFERENCES public.pay_periods(id) ON DELETE SET NULL,
  run_type text NOT NULL DEFAULT 'regular' CHECK (run_type IN ('regular','manual','off_cycle','correction')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','approved','paid','reversed','cancelled')),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  pay_date date NOT NULL,
  name text,
  notes text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  source_run_id uuid REFERENCES public.payroll_runs(id) ON DELETE SET NULL,
  final_snapshot jsonb,
  approved_at timestamptz,
  approved_by_auth_user_id uuid,
  finalized_at timestamptz,
  finalized_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  CHECK ((status NOT IN ('approved','paid')) OR approved_at IS NOT NULL),
  CHECK ((status <> 'paid') OR finalized_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_runs_property_dates ON public.payroll_runs(property_id, starts_on DESC, ends_on DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_runs_property_status ON public.payroll_runs(property_id, status, pay_date);
--> statement-breakpoint

ALTER TABLE public.payroll_entries ADD COLUMN IF NOT EXISTS payroll_run_id uuid REFERENCES public.payroll_runs(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE public.payroll_entries ADD COLUMN IF NOT EXISTS withholding_cents integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE public.payroll_entries ADD COLUMN IF NOT EXISTS deduction_cents integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE public.payroll_entries ADD COLUMN IF NOT EXISTS advance_applied_cents integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE public.payroll_entries ADD COLUMN IF NOT EXISTS net_pay_cents integer;
--> statement-breakpoint
ALTER TABLE public.payroll_entries ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
DROP INDEX IF EXISTS public.payroll_entry_period_employee;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS payroll_entry_legacy_period_employee ON public.payroll_entries(pay_period_id, employee_id) WHERE payroll_run_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS payroll_entry_run_employee ON public.payroll_entries(payroll_run_id, employee_id) WHERE payroll_run_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_entries_run ON public.payroll_entries(payroll_run_id, employee_id);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.employee_advances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  advance_type text NOT NULL DEFAULT 'advance' CHECK (advance_type IN ('advance','overpayment','partial_pay')),
  issued_on date NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  payment_method text NOT NULL,
  cash_source text CHECK (cash_source IS NULL OR cash_source IN ('drawer','safe')),
  bank_account_id uuid REFERENCES public.bank_accounts(id) ON DELETE SET NULL,
  allocation_strategy text NOT NULL DEFAULT 'unallocated' CHECK (allocation_strategy IN ('unallocated','oldest','linked')),
  linked_entry_ids uuid[] NOT NULL DEFAULT '{}',
  note text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled','voided')),
  legacy_settings_id text,
  created_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(property_id, legacy_settings_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS employee_advances_employee_date ON public.employee_advances(property_id, employee_id, issued_on DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.payroll_advance_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  advance_id uuid NOT NULL REFERENCES public.employee_advances(id) ON DELETE RESTRICT,
  payroll_entry_id uuid REFERENCES public.payroll_entries(id) ON DELETE RESTRICT,
  allocation_type text NOT NULL CHECK (allocation_type IN ('payroll','employee_repayment','reversal')),
  allocation_date date NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  note text,
  reverses_allocation_id uuid REFERENCES public.payroll_advance_allocations(id) ON DELETE RESTRICT,
  created_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_advance_allocations_advance ON public.payroll_advance_allocations(advance_id, allocation_date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_advance_allocations_entry ON public.payroll_advance_allocations(payroll_entry_id);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.payroll_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  payroll_run_id uuid REFERENCES public.payroll_runs(id) ON DELETE RESTRICT,
  payroll_entry_id uuid NOT NULL REFERENCES public.payroll_entries(id) ON DELETE RESTRICT,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  payment_date date NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  payment_method text NOT NULL,
  cash_source text CHECK (cash_source IS NULL OR cash_source IN ('drawer','safe')),
  bank_account_id uuid REFERENCES public.bank_accounts(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','reversed')),
  reversal_of_id uuid REFERENCES public.payroll_payments(id) ON DELETE RESTRICT,
  note text,
  created_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_payments_entry ON public.payroll_payments(payroll_entry_id, payment_date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_payments_employee ON public.payroll_payments(property_id, employee_id, payment_date DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.payroll_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  payroll_run_id uuid REFERENCES public.payroll_runs(id) ON DELETE RESTRICT,
  payroll_entry_id uuid REFERENCES public.payroll_entries(id) ON DELETE RESTRICT,
  correction_type text NOT NULL CHECK (correction_type IN ('wrong_amount','wrong_employee','wrong_method','duplicate','employee_repayment','not_disbursed','other')),
  reason text NOT NULL CHECK (length(trim(reason)) > 0),
  cash_returned_cents integer NOT NULL DEFAULT 0 CHECK (cash_returned_cents >= 0),
  corrected_run_id uuid REFERENCES public.payroll_runs(id) ON DELETE SET NULL,
  created_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS payroll_corrections_run ON public.payroll_corrections(property_id, payroll_run_id, created_at DESC);
--> statement-breakpoint

ALTER TABLE public.payroll_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.employee_advances ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payroll_advance_allocations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payroll_payments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payroll_corrections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.payroll_runs, public.employee_advances, public.payroll_advance_allocations, public.payroll_payments, public.payroll_corrections FROM anon, authenticated;
--> statement-breakpoint

DO $$
DECLARE audited text;
BEGIN
  FOREACH audited IN ARRAY ARRAY['payroll_runs','employee_advances','payroll_advance_allocations','payroll_payments','payroll_corrections'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', audited || '_audit', audited);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.innseva_audit_row()', audited || '_audit', audited);
  END LOOP;
END $$;
--> statement-breakpoint

-- Import legacy advances from application settings without removing them.
-- The API dual-reads during migration; this makes the normalized ledger ready
-- before settings stop carrying the compatibility copy.
INSERT INTO public.employee_advances (
  id,property_id,employee_id,advance_type,issued_on,amount_cents,payment_method,cash_source,bank_account_id,
  allocation_strategy,linked_entry_ids,note,status,legacy_settings_id,created_at,updated_at
)
SELECT
  CASE WHEN advance->>'id' ~* '^[0-9a-f-]{36}$' THEN (advance->>'id')::uuid ELSE gen_random_uuid() END,
  ps.property_id,e.id,
  CASE advance->>'type' WHEN 'overpayment' THEN 'overpayment' WHEN 'partial-pay' THEN 'partial_pay' ELSE 'advance' END,
  (advance->>'date')::date,greatest(1,(advance->>'amountCents')::int),coalesce(advance->>'method','Other'),
  nullif(advance->>'cashSource',''),CASE WHEN advance->>'bankAccountId' ~* '^[0-9a-f-]{36}$' THEN (advance->>'bankAccountId')::uuid END,
  CASE advance->>'allocationStrategy' WHEN 'oldest' THEN 'oldest' WHEN 'linked' THEN 'linked' ELSE 'unallocated' END,
  coalesce(ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(coalesce(advance->'linkedEntryIds','[]'::jsonb)) WHERE value ~* '^[0-9a-f-]{36}$'),'{}'::uuid[]),
  advance->>'note','open',advance->>'id',now(),now()
FROM public.property_settings ps
CROSS JOIN LATERAL jsonb_array_elements(coalesce(ps.value::jsonb->'employees','[]'::jsonb)) employee
CROSS JOIN LATERAL jsonb_array_elements(coalesce(employee->'advances','[]'::jsonb)) advance
JOIN public.employees e ON e.property_id=ps.property_id AND lower(e.name)=lower(employee->>'name')
WHERE ps.key='application_settings' AND advance->>'date' ~ '^\d{4}-\d{2}-\d{2}$' AND advance->>'amountCents' ~ '^\d+$'
ON CONFLICT(property_id,legacy_settings_id) DO NOTHING;
