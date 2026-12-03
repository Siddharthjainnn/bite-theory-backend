-- ════════════════════════════════════════════════════════════════════════
-- Rider journey (Phase 1): the rider app guides each step after Accept.
--
--  * orders.rider_at_store_at     — rider reached the pickup store
--  * orders.rider_at_customer_at  — rider reached the customer
--  * orders.delivery_issue        — unreachable / wrong_address / damaged / other
--    orders.delivery_issue_note, delivery_issue_at — shown on Live Orders,
--                                   kitchen alerted on WhatsApp
--  * rider_offers.addon_trip_id, extra_km — "on your route" add-on offers
--
-- Idempotent: safe to run again.
-- ════════════════════════════════════════════════════════════════════════

ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_at_store_at    TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_at_customer_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_issue       VARCHAR(20);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_issue_note  VARCHAR(200);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_issue_at    TIMESTAMPTZ;

ALTER TABLE rider_offers ADD COLUMN IF NOT EXISTS addon_trip_id BIGINT;
ALTER TABLE rider_offers ADD COLUMN IF NOT EXISTS extra_km      NUMERIC(6,2);
