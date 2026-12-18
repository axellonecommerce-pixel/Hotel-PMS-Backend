-- Durable, review-first bank statement imports. Safe to re-run.
CREATE TABLE IF NOT EXISTS public.bank_statement_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  bank_account_id uuid NOT NULL REFERENCES public.bank_accounts(id) ON DELETE RESTRICT,
  file_name text NOT NULL,
  file_hash text NOT NULL,
  format text NOT NULL CHECK (format IN ('csv','ofx','qfx','pdf')),
  status text NOT NULL DEFAULT 'reviewing' CHECK (status IN ('reviewing','partially_posted','posted','failed')),
  transaction_count integer NOT NULL DEFAULT 0,
  posted_count integer NOT NULL DEFAULT 0,
  created_by_auth_user_id uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (property_id, bank_account_id, file_hash)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS bank_statement_imports_property_time ON public.bank_statement_imports (property_id, created_at DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.bank_statement_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  import_id uuid NOT NULL REFERENCES public.bank_statement_imports(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  fingerprint text NOT NULL,
  transaction_date date NOT NULL,
  description text NOT NULL,
  normalized_merchant text NOT NULL,
  suggested_vendor text NOT NULL,
  reference text,
  direction text NOT NULL CHECK (direction IN ('debit','credit')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  suggested_category text,
  confidence text NOT NULL CHECK (confidence IN ('high','medium','low','blocked')),
  suggestion_reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('ready','review','excluded','duplicate','posted')),
  duplicate_expense_id uuid REFERENCES public.expenses(id) ON DELETE SET NULL,
  expense_id uuid REFERENCES public.expenses(id) ON DELETE SET NULL,
  raw_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (import_id, row_number)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS bank_statement_transactions_import ON public.bank_statement_transactions (import_id, row_number);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS bank_statement_transactions_fingerprint ON public.bank_statement_transactions (property_id, fingerprint);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.expense_category_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  merchant_key text NOT NULL,
  category text NOT NULL,
  times_confirmed integer NOT NULL DEFAULT 1,
  created_by_auth_user_id uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (property_id, merchant_key)
);
--> statement-breakpoint

ALTER TABLE public.bank_statement_imports ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.bank_statement_transactions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.expense_category_rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.bank_statement_imports, public.bank_statement_transactions, public.expense_category_rules FROM anon, authenticated;
--> statement-breakpoint

DO $$
BEGIN
  IF to_regprocedure('public.innseva_audit_row()') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS bank_statement_imports_audit ON public.bank_statement_imports;
    CREATE TRIGGER bank_statement_imports_audit AFTER INSERT OR UPDATE OR DELETE ON public.bank_statement_imports FOR EACH ROW EXECUTE FUNCTION public.innseva_audit_row();
    DROP TRIGGER IF EXISTS bank_statement_transactions_audit ON public.bank_statement_transactions;
    CREATE TRIGGER bank_statement_transactions_audit AFTER INSERT OR UPDATE OR DELETE ON public.bank_statement_transactions FOR EACH ROW EXECUTE FUNCTION public.innseva_audit_row();
    DROP TRIGGER IF EXISTS expense_category_rules_audit ON public.expense_category_rules;
    CREATE TRIGGER expense_category_rules_audit AFTER INSERT OR UPDATE OR DELETE ON public.expense_category_rules FOR EACH ROW EXECUTE FUNCTION public.innseva_audit_row();
  END IF;
END $$;
