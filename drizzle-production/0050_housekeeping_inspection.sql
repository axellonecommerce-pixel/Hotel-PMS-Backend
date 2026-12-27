-- 3.1: optional Inspected step after Clean (Settings → Property). When a
-- supervisor inspects a clean room, the time and who did it are kept on the
-- day's housekeeping record. Any later change clears it. Safe to re-run.
ALTER TABLE housekeeping_records ADD COLUMN IF NOT EXISTS inspected_at timestamptz;
--> statement-breakpoint
ALTER TABLE housekeeping_records ADD COLUMN IF NOT EXISTS inspected_by_auth_user_id uuid;
