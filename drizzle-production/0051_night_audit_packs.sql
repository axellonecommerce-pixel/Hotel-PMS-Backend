-- 4.2: Night audit pack. A copy of each chosen report for a closed business
-- day, kept as it was when saved (Room Status and other "right now" reports
-- would read differently later). Saved by the Night Audit page right after a
-- staff close, or the first time a closed day's pack is opened (scheduled
-- audits run with no one signed in). Read-only copies of reports, so no audit
-- trigger. Safe to re-run.
CREATE TABLE IF NOT EXISTS public.night_audit_packs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  business_date date NOT NULL,
  report_id text NOT NULL,
  title text NOT NULL,
  report jsonb NOT NULL,
  saved_by_auth_user_id uuid,
  saved_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (property_id, business_date, report_id)
);
--> statement-breakpoint
ALTER TABLE public.night_audit_packs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.night_audit_packs FROM anon, authenticated;
