-- 1.3: Folio routing. Once a room's rent and tax are moved to another folio
-- (for example the company folio), every Room Rent charge posted later for
-- that room (rate edits, extensions, room moves) goes there too. Taxes are
-- attached to their charge, so they follow it. Moving the rent back to the
-- room folio clears the route. Other charges (incidentals) are not routed.
-- Safe to re-run.
ALTER TABLE public.reservation_rooms ADD COLUMN IF NOT EXISTS room_charge_folio_id uuid REFERENCES public.folios(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.innseva_route_room_charge() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE routed uuid;
BEGIN
  IF NEW.type = 'Room Rent' AND NEW.reservation_room_id IS NOT NULL THEN
    SELECT f.id INTO routed
    FROM public.reservation_rooms rr
    JOIN public.folios f ON f.id = rr.room_charge_folio_id AND f.status = 'open' AND f.property_id = NEW.property_id
    WHERE rr.id = NEW.reservation_room_id;
    IF routed IS NOT NULL THEN NEW.folio_id := routed; END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS charges_folio_routing ON public.charges;
--> statement-breakpoint
CREATE TRIGGER charges_folio_routing BEFORE INSERT ON public.charges FOR EACH ROW EXECUTE FUNCTION public.innseva_route_room_charge();
