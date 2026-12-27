-- 2.1: Closed to Arrival, Closed to Departure and maximum stay on the Rate
-- Calendar, per room type and date. Closed to Arrival / maximum stay apply
-- to the arrival date; Closed to Departure to the checkout date. Safe to re-run.
ALTER TABLE rate_calendar ADD COLUMN IF NOT EXISTS closed_to_arrival boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE rate_calendar ADD COLUMN IF NOT EXISTS closed_to_departure boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE rate_calendar ADD COLUMN IF NOT EXISTS max_stay integer;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rate_calendar_max_stay_check') THEN
    ALTER TABLE rate_calendar ADD CONSTRAINT rate_calendar_max_stay_check CHECK (max_stay IS NULL OR max_stay BETWEEN 1 AND 365);
  END IF;
END $$;
