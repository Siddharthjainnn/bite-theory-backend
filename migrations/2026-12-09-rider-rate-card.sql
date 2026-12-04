-- Rider rate card, December 2026 (competitive with app delivery pay in Indore).
--   Delivery pay: ₹30 per order + ₹8 per km (store → customer; covers the ride back)
--   Same-trip extra order: ₹10 batch bonus (dispatch default, unchanged)
--   Schemes (Admin → Rider Incentives & Pay; edit or pause there any time):
--     Daily target   10 orders → ₹100 · 15 → ₹150 · 20 → ₹250 (needs 80% acceptance)
--     Lunch rush     12:00–15:00  +₹10 per order
--     Dinner rush    19:00–22:30  +₹10 per order
--     Rain bonus     +₹15 per order while switched on (starts OFF; switch on Live Orders)
--     Wait-time pay  ₹1/min after 10 min waiting at the kitchen, max ₹30 a trip
--     Far orders     +₹5/km after 5 km, max ₹40 an order
-- Needs 2026-12-06-rider-incentives.sql. Safe to re-run: schemes are only
-- created when no live scheme of that name exists.

UPDATE store_settings SET rider_base_fare = 30, rider_per_km_pay = 8;

INSERT INTO rider_incentives (name, kind, active, slabs, min_accept_pct)
SELECT 'Daily target', 'daily_target', true,
       '[{"orders":10,"amount":100},{"orders":15,"amount":150},{"orders":20,"amount":250}]'::jsonb, 80
WHERE NOT EXISTS (SELECT 1 FROM rider_incentives WHERE name = 'Daily target' AND NOT archived);

INSERT INTO rider_incentives (name, kind, active, amount, start_min, end_min)
SELECT 'Lunch rush', 'peak', true, 10, 720, 900
WHERE NOT EXISTS (SELECT 1 FROM rider_incentives WHERE name = 'Lunch rush' AND NOT archived);

INSERT INTO rider_incentives (name, kind, active, amount, start_min, end_min)
SELECT 'Dinner rush', 'peak', true, 10, 1140, 1350
WHERE NOT EXISTS (SELECT 1 FROM rider_incentives WHERE name = 'Dinner rush' AND NOT archived);

INSERT INTO rider_incentives (name, kind, active, amount)
SELECT 'Rain bonus', 'surge', false, 15
WHERE NOT EXISTS (SELECT 1 FROM rider_incentives WHERE kind = 'surge' AND NOT archived);

INSERT INTO rider_incentives (name, kind, active, amount, threshold, cap_per_order)
SELECT 'Wait-time pay', 'wait_pay', true, 1, 10, 30
WHERE NOT EXISTS (SELECT 1 FROM rider_incentives WHERE name = 'Wait-time pay' AND NOT archived);

INSERT INTO rider_incentives (name, kind, active, amount, threshold, cap_per_order)
SELECT 'Far order pay', 'long_distance', true, 5, 5, 40
WHERE NOT EXISTS (SELECT 1 FROM rider_incentives WHERE name = 'Far order pay' AND NOT archived);
