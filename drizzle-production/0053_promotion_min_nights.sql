-- 8.3: long-stay promotions (e.g. 7+ nights 15% off). 0 = any stay.
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "min_nights" integer DEFAULT 0 NOT NULL;
