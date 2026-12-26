-- An employee may work more than one shift on a work date (a split shift),
-- and a night shift ends the next morning. Each shift is its own time entry,
-- so the one-entry-per-day rule is replaced by a plain lookup index.
-- Safe to re-run.
DROP INDEX IF EXISTS public.time_entries_employee_date;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS time_entries_employee_date ON public.time_entries (employee_id, work_date);
