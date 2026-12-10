-- Road distance instead of straight-line ("as the crow flies").
-- road_distances: Google two-wheeler route km between two points, kept 30 days
--   so each address is looked up once and the cart quote and the order agree.
-- orders.distance_source: how orders.distance_km was measured —
--   'road' (Google route), 'estimate' (straight line x ROAD_FACTOR),
--   NULL = an older order measured in a straight line.
-- Idempotent: safe to run more than once.

CREATE TABLE IF NOT EXISTS road_distances (
  from_key   VARCHAR(40)  NOT NULL,   -- "lat,lng" rounded to 4 decimals
  to_key     VARCHAR(40)  NOT NULL,
  km         NUMERIC(8,2) NOT NULL,
  minutes    NUMERIC(7,1),
  created_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (from_key, to_key)
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS distance_source VARCHAR(10);
