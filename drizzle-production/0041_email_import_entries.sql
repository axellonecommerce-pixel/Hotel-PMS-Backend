-- Booking emails, one row per email (kept for life, like every motel record).
-- They used to sit in one property_settings value ("email_booking_imports")
-- that was read and rewritten whole on every new email. The old value is
-- copied here and left in place untouched; the API no longer reads it.
-- Safe to re-run.
CREATE TABLE IF NOT EXISTS public.email_import_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  message_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('imported','review','resolved')),
  confirmation text,
  processed_at timestamp with time zone NOT NULL DEFAULT now(),
  entry jsonb NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE (property_id, message_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS email_import_entries_property_time ON public.email_import_entries (property_id, processed_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS email_import_entries_confirmation ON public.email_import_entries (property_id, confirmation);
--> statement-breakpoint
ALTER TABLE public.email_import_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.email_import_entries FROM anon, authenticated;
--> statement-breakpoint
INSERT INTO public.email_import_entries (property_id, message_id, status, confirmation, processed_at, entry)
SELECT ps.property_id,
  e->>'messageId',
  CASE WHEN e->>'status' IN ('imported','review','resolved') THEN e->>'status' ELSE 'review' END,
  e->>'confirmation',
  coalesce(CASE WHEN e->>'processedAt' ~ '^\d{4}-\d{2}-\d{2}T' THEN (e->>'processedAt')::timestamptz END, ps.updated_at, now()),
  e
FROM public.property_settings ps
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(CASE WHEN jsonb_typeof(ps.value)='object' THEN ps.value ELSE (ps.value#>>'{}')::jsonb END -> 'entries') = 'array'
    THEN (CASE WHEN jsonb_typeof(ps.value)='object' THEN ps.value ELSE (ps.value#>>'{}')::jsonb END) -> 'entries'
    ELSE '[]'::jsonb END
) AS e
WHERE ps.key = 'email_booking_imports' AND coalesce(e->>'messageId','') <> ''
-- The log is newest first: a repeated message keeps its newest entry.
ON CONFLICT (property_id, message_id) DO NOTHING;
