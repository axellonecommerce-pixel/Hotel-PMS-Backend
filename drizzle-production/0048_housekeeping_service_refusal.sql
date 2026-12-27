-- 3.2: a stayover room can be marked Do Not Disturb or Service Refused for the
-- day. The room is skipped (not assigned, not counted as cleaned) and the
-- board shows why. Safe to re-run.
ALTER TABLE housekeeping_records ADD COLUMN IF NOT EXISTS service_refusal text;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'housekeeping_records_service_refusal_check') THEN
    ALTER TABLE housekeeping_records ADD CONSTRAINT housekeeping_records_service_refusal_check CHECK (service_refusal IS NULL OR service_refusal IN ('dnd','refused'));
  END IF;
END $$;
