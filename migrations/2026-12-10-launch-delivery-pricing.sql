-- Launch-stage delivery pricing: customers pay close to what the rider costs,
-- so delivery runs near break-even (batched orders make it profitable).
--   Customer delivery fee: ₹25 + ₹8 per km (no free first 2 km any more)
--   Free delivery above ₹299 within 2 km, ₹399 at 2–4 km, ₹499 at 4–6 km …
--   (rider pay stays ₹30 + ₹8/km from 2026-12-09-rider-rate-card.sql)
-- Change any of these later in Admin → Store settings.

UPDATE store_settings
   SET base_delivery_charge   = 25,
       per_km_charge          = 8,
       free_delivery_within_km = 0,
       free_delivery_above    = 299;
