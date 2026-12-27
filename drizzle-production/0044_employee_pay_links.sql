-- Private, read-only pay pages for employees (Payroll › her card › Pay page link).
-- Only a SHA-256 hash of each link's secret is stored; the link itself is
-- shown once, when it is made. One link on at a time per employee. Safe to re-run.
CREATE TABLE IF NOT EXISTS public.employee_pay_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by_auth_user_id uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  last_opened_at timestamp with time zone,
  revoked_at timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS employee_pay_links_one_on ON public.employee_pay_links (employee_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS employee_pay_links_property ON public.employee_pay_links (property_id, employee_id);
--> statement-breakpoint
ALTER TABLE public.employee_pay_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.employee_pay_links FROM anon, authenticated;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regprocedure('public.innseva_audit_row()') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS employee_pay_links_audit ON public.employee_pay_links;
    CREATE TRIGGER employee_pay_links_audit AFTER INSERT OR UPDATE OR DELETE ON public.employee_pay_links FOR EACH ROW EXECUTE FUNCTION public.innseva_audit_row();
  END IF;
END $$;
