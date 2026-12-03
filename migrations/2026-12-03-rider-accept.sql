-- ════════════════════════════════════════════════════════════════════════
-- Rider Accept / Reject. When the kitchen assigns an order, the rider's phone
-- rings with an alarm until they tap Accept or Reject.
--
--  * orders.rider_accepted_at   — when the assigned rider accepted (NULL = waiting)
--  * orders.rider_rejected_note — "Ramesh rejected: bike puncture", shown on
--                                 Live Orders until someone else is assigned
--
-- Orders already with a rider when this runs count as accepted, so nobody's
-- phone rings for old orders. Idempotent: safe to run again.
-- ════════════════════════════════════════════════════════════════════════

ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_accepted_at   TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_rejected_note VARCHAR(200);

UPDATE orders
   SET rider_accepted_at = COALESCE(updated_at, now())
 WHERE delivery_partner_id IS NOT NULL
   AND rider_accepted_at IS NULL
   AND status NOT IN ('delivered', 'cancelled');
