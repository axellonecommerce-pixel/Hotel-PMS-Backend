-- Room types are matched to Settings by id, not by name.
--
-- Settings can hold two room types with the same name, such as a smoking and
-- a non-smoking "Standard 1 King". The database allowed each name only once,
-- so saving Settings merged them into one row. That row's short label and base
-- rate came from whichever type was saved last, and reports that group by room
-- type counted both together.
--
-- From now on each Settings room type has its own row, linked by settings_id.
-- This migration:
--   1. links every existing row to its Settings type, preferring the same
--      short label (so the merged "S1K" row stays with S1K);
--   2. creates a row for each Settings type that had been merged away, with
--      the same company rates and promotions as its twin;
--   3. moves each room to its configured type, and each booking whose room
--      is assigned to that room's type, but only between two types with the
--      same name, so a deliberate upgrade (a king booked, a deluxe given) is
--      never touched.
-- Bookings with no room assigned stay on the row they had. Nothing is
-- deleted. It is safe to re-run.
ALTER TABLE public.room_types ADD COLUMN IF NOT EXISTS settings_id text;
--> statement-breakpoint
DROP INDEX IF EXISTS public.room_types_property_name;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS room_types_property_settings_id ON public.room_types (property_id, settings_id);
--> statement-breakpoint
DO $$
DECLARE
  motel record;
  settings jsonb;
  configured record;
  pass int;
  claimed uuid;
  twin public.room_types%ROWTYPE;
  created uuid;
  moved int;
BEGIN
  FOR motel IN SELECT property_id, value FROM public.property_settings WHERE key = 'application_settings' LOOP
    settings := CASE jsonb_typeof(motel.value) WHEN 'string' THEN (motel.value #>> '{}')::jsonb ELSE motel.value END;
    IF jsonb_typeof(settings -> 'roomTypes') IS DISTINCT FROM 'array' THEN CONTINUE; END IF;

    -- 1. Link rows: first where the short label matches too, then by name.
    FOR pass IN 1..2 LOOP
      FOR configured IN
        SELECT t ->> 'id' AS id, btrim(t ->> 'name') AS name, coalesce(nullif(btrim(t ->> 'shortLabel'), ''), btrim(t ->> 'name')) AS label
        FROM jsonb_array_elements(settings -> 'roomTypes') t
        WHERE coalesce(t ->> 'id', '') <> '' AND coalesce(btrim(t ->> 'name'), '') <> ''
      LOOP
        IF EXISTS (SELECT 1 FROM public.room_types WHERE property_id = motel.property_id AND settings_id = configured.id) THEN CONTINUE; END IF;
        UPDATE public.room_types SET settings_id = configured.id, short_label = configured.label, updated_at = now()
        WHERE id = (
          SELECT id FROM public.room_types
          WHERE property_id = motel.property_id AND settings_id IS NULL AND name = configured.name
            AND (pass = 2 OR short_label = configured.label)
          ORDER BY created_at LIMIT 1
        )
        RETURNING id INTO claimed;
      END LOOP;
    END LOOP;

    -- 2. A Settings type whose row was merged into its twin gets its own row.
    FOR configured IN
      SELECT t ->> 'id' AS id, btrim(t ->> 'name') AS name, coalesce(nullif(btrim(t ->> 'shortLabel'), ''), btrim(t ->> 'name')) AS label,
        nullif(t ->> 'maxOccupancy', '')::numeric::int AS max_occupancy, nullif(t ->> 'baseRateCents', '')::numeric::int AS base_rate_cents,
        coalesce((t ->> 'active')::boolean, true) AS active, (n - 1)::int AS sort_order
      FROM jsonb_array_elements(settings -> 'roomTypes') WITH ORDINALITY AS x(t, n)
      WHERE coalesce(t ->> 'id', '') <> '' AND coalesce(btrim(t ->> 'name'), '') <> ''
    LOOP
      IF EXISTS (SELECT 1 FROM public.room_types WHERE property_id = motel.property_id AND settings_id = configured.id) THEN CONTINUE; END IF;
      SELECT * INTO twin FROM public.room_types
      WHERE property_id = motel.property_id AND name = configured.name ORDER BY created_at LIMIT 1;
      IF NOT FOUND THEN CONTINUE; END IF; -- never saved: Settings creates it on the next save
      INSERT INTO public.room_types (property_id, settings_id, name, short_label, max_occupancy, base_rate_cents, active, sort_order)
      VALUES (motel.property_id, configured.id, configured.name, configured.label,
        greatest(1, coalesce(configured.max_occupancy, twin.max_occupancy)), greatest(0, coalesce(configured.base_rate_cents, twin.base_rate_cents)),
        configured.active, configured.sort_order)
      RETURNING id INTO created;
      INSERT INTO public.company_room_rates (property_id, company_id, room_type_id, rate_cents)
      SELECT property_id, company_id, created, rate_cents FROM public.company_room_rates WHERE room_type_id = twin.id
      ON CONFLICT DO NOTHING;
      INSERT INTO public.promotion_room_types (property_id, promotion_id, room_type_id)
      SELECT property_id, promotion_id, created FROM public.promotion_room_types WHERE room_type_id = twin.id
      ON CONFLICT DO NOTHING;
      RAISE NOTICE 'Room type % (%) split from its twin for property %', configured.name, configured.label, motel.property_id;
    END LOOP;

    -- 3. Each room to its configured type (only between same-name twins).
    UPDATE public.rooms ro SET room_type_id = target.id, updated_at = now()
    FROM jsonb_array_elements(coalesce(settings -> 'rooms', '[]'::jsonb)) r
    JOIN public.room_types target ON target.property_id = motel.property_id AND target.settings_id = r ->> 'roomTypeId'
    WHERE ro.property_id = motel.property_id AND ro.number = btrim(r ->> 'number') AND ro.room_type_id <> target.id
      AND EXISTS (SELECT 1 FROM public.room_types cur WHERE cur.id = ro.room_type_id AND cur.name = target.name);
    GET DIAGNOSTICS moved = ROW_COUNT;
    IF moved > 0 THEN RAISE NOTICE '% room(s) moved to their own room type for property %', moved, motel.property_id; END IF;

    UPDATE public.reservation_rooms rr SET room_type_id = ro.room_type_id, updated_at = now()
    FROM public.rooms ro, public.room_types cur, public.room_types target
    WHERE rr.property_id = motel.property_id AND rr.room_id = ro.id AND rr.room_type_id <> ro.room_type_id
      AND cur.id = rr.room_type_id AND target.id = ro.room_type_id AND cur.name = target.name;
    GET DIAGNOSTICS moved = ROW_COUNT;
    IF moved > 0 THEN RAISE NOTICE '% booked room(s) moved to their room''s type for property %', moved, motel.property_id; END IF;
  END LOOP;
END $$;
