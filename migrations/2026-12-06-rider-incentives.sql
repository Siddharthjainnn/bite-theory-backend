-- Rider incentives, bonus ledger and weekly payouts (Phase 2).
-- Idempotent: safe to run more than once.

-- Schemes the admin sets up in a form (see src/incentives/incentives.algo.ts)
CREATE TABLE IF NOT EXISTS rider_incentives (
  id              BIGSERIAL PRIMARY KEY,
  name            VARCHAR(80)  NOT NULL,
  kind            VARCHAR(20)  NOT NULL,
  active          BOOLEAN      NOT NULL DEFAULT true,
  archived        BOOLEAN      NOT NULL DEFAULT false,
  starts_on       DATE,
  ends_on         DATE,
  days            SMALLINT[],              -- ISO weekdays 1 = Mon … 7 = Sun; NULL = every day
  start_min       INT,                     -- minutes after IST midnight; NULL = all day
  end_min         INT,
  slabs           JSONB        NOT NULL DEFAULT '[]'::jsonb,  -- [{orders, amount}]
  amount          NUMERIC(10,2),           -- ₹ per order / per km / per minute
  threshold       NUMERIC(10,2),           -- km (long distance) or free minutes (wait pay)
  cap_per_order   NUMERIC(10,2),
  min_accept_pct  INT          NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT rider_incentives_kind_chk CHECK (kind IN
    ('daily_target', 'weekly_target', 'peak', 'surge', 'long_distance', 'wait_pay'))
);

-- Every bonus rupee credited to a rider. `ref` makes each credit happen once:
--   o:<orderId>                 per-order bonus (peak / surge / long distance)
--   t:<tripId> or to:<orderId>  wait pay for one trip
--   d:<date>:<orders>           daily slab reached;  w:<monday>:<orders> weekly slab
CREATE TABLE IF NOT EXISTS rider_bonus_ledger (
  id            BIGSERIAL PRIMARY KEY,
  rider_id      BIGINT       NOT NULL,
  incentive_id  BIGINT       NOT NULL,
  order_id      BIGINT,
  ref           VARCHAR(60)  NOT NULL,
  kind          VARCHAR(20)  NOT NULL,
  label         VARCHAR(120) NOT NULL,
  amount        NUMERIC(10,2) NOT NULL,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT rider_bonus_once UNIQUE (incentive_id, rider_id, ref)
);
CREATE INDEX IF NOT EXISTS rider_bonus_rider_time ON rider_bonus_ledger (rider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rider_bonus_time ON rider_bonus_ledger (created_at);

-- Per-order bonuses promised when the rider took the order (fixed at that
-- moment, so turning rain mode off never takes money from a rider en route).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_bonus_quote JSONB;

-- Weekly payouts recorded by the admin (bank / UPI / cash), optionally
-- settled against the COD cash the rider still holds.
CREATE TABLE IF NOT EXISTS rider_payouts (
  id             BIGSERIAL PRIMARY KEY,
  rider_id       BIGINT       NOT NULL,
  week_start     DATE         NOT NULL,
  amount         NUMERIC(10,2) NOT NULL DEFAULT 0,  -- money actually sent
  cash_adjusted  NUMERIC(10,2) NOT NULL DEFAULT 0,  -- COD cash kept by the rider instead
  method         VARCHAR(20)  NOT NULL DEFAULT 'upi',
  ref            VARCHAR(80),
  note           VARCHAR(200),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_payouts_week ON rider_payouts (week_start, rider_id);

-- Monthly incentive budget (0 = no budget set). One row.
CREATE TABLE IF NOT EXISTS rider_incentive_config (
  id              INT PRIMARY KEY DEFAULT 1,
  monthly_budget  NUMERIC(12,2) NOT NULL DEFAULT 0,
  CONSTRAINT rider_incentive_config_one CHECK (id = 1)
);
INSERT INTO rider_incentive_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
