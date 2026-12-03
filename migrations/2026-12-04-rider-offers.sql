-- ════════════════════════════════════════════════════════════════════════
-- Rider offers (Zomato style): when the kitchen accepts an order, riders'
-- phones ring in waves (best 3 first, then everyone online) and the first to
-- tap Accept gets it. See src/delivery/offers.algo.ts.
--
--  * rider_offers                — one row per (order, rider) that rang
--  * rider_offers_one_winner     — the database guarantees ONE accepted rider
--                                  per order, even if two tap at the same moment
--  * orders.offer_started_at     — when the order first rang (wave timing)
--  * orders.offer_alerted_at     — kitchen told "no taker" (once)
--
-- Idempotent: safe to run again.
-- ════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS rider_offers (
  id           BIGSERIAL PRIMARY KEY,
  order_id     BIGINT      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     BIGINT      NOT NULL REFERENCES delivery_partners(id) ON DELETE CASCADE,
  wave         SMALLINT    NOT NULL DEFAULT 1,
  status       VARCHAR(10) NOT NULL DEFAULT 'offered',
  offered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at  TIMESTAMPTZ,
  reason       VARCHAR(120),
  CONSTRAINT rider_offers_status_chk
    CHECK (status IN ('offered', 'accepted', 'declined', 'taken', 'withdrawn')),
  CONSTRAINT rider_offers_once UNIQUE (order_id, rider_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS rider_offers_one_winner
  ON rider_offers (order_id) WHERE status = 'accepted';
CREATE INDEX IF NOT EXISTS rider_offers_live
  ON rider_offers (rider_id) WHERE status = 'offered';
CREATE INDEX IF NOT EXISTS rider_offers_order ON rider_offers (order_id);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS offer_started_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS offer_alerted_at TIMESTAMPTZ;
