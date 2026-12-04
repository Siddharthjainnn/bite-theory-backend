-- Daily rider pay + cash handling.
--   * Daily settlement: rider balance = earned − paid; COD cash held is netted
--     against it ("keep the cash as pay"), the rest goes out by RazorpayX UPI.
--   * Cash deposits: UPI from the rider app (Razorpay) or a counter hand-over code.
-- Idempotent: safe to run more than once. Run after 2026-12-06-rider-incentives.sql.

-- Settings (one row). start_at: earnings before this are treated as settled
-- outside the system, so the first run never re-pays history.
CREATE TABLE IF NOT EXISTS rider_pay_config (
  id            INT PRIMARY KEY DEFAULT 1,
  mode          VARCHAR(10)   NOT NULL DEFAULT 'approve',  -- off | approve | auto
  run_at_min    INT           NOT NULL DEFAULT 360,        -- IST minutes after midnight (06:00)
  min_payout    NUMERIC(10,2) NOT NULL DEFAULT 50,
  max_auto      NUMERIC(10,2) NOT NULL DEFAULT 3000,       -- above this a payout waits for a human
  netting       BOOLEAN       NOT NULL DEFAULT true,
  start_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT rider_pay_config_one CHECK (id = 1),
  CONSTRAINT rider_pay_mode_chk CHECK (mode IN ('off', 'approve', 'auto'))
);
INSERT INTO rider_pay_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Where a rider is paid. A new or changed UPI ID waits for admin approval.
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_vpa VARCHAR(100);
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_name VARCHAR(60);
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_vpa_pending VARCHAR(100);
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_name_pending VARCHAR(60);
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_vpa_requested_at TIMESTAMPTZ;

-- Payout rows (created in Phase 2) now carry how and whether money moved.
--   provider: manual (paid by hand) | netting (cash kept as pay) | razorpayx
--   status:   processed | queued | pending | processing | failed | reversed | cancelled
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS provider VARCHAR(12) NOT NULL DEFAULT 'manual';
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS status VARCHAR(12) NOT NULL DEFAULT 'processed';
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS settle_date DATE;
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS provider_id VARCHAR(40);
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS utr VARCHAR(40);
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS vpa VARCHAR(100);
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS failure VARCHAR(200);
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS run_id BIGINT;
ALTER TABLE rider_payouts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS rider_payouts_rider_time ON rider_payouts (rider_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS rider_payouts_provider_id ON rider_payouts (provider_id) WHERE provider_id IS NOT NULL;
-- No double pay: every run settles a rider inside a lock on their row and
-- recomputes the balance there; a transfer still 'processing' already counts
-- as paid. Each transfer's RazorpayX call carries an idempotency key tied to
-- its own row, so a retried call returns the same payout.

-- Each settlement run (automatic at run time, or "Send all" by an admin).
CREATE TABLE IF NOT EXISTS rider_payout_runs (
  id          BIGSERIAL PRIMARY KEY,
  run_date    DATE         NOT NULL,
  trigger     VARCHAR(10)  NOT NULL,          -- auto | admin
  actor       VARCHAR(80),
  riders      INT          NOT NULL DEFAULT 0,
  netted      NUMERIC(12,2) NOT NULL DEFAULT 0,
  sent        NUMERIC(12,2) NOT NULL DEFAULT 0,
  held        INT          NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_payout_runs_date ON rider_payout_runs (run_date, trigger);

-- Deposits gain where they came from.
--   via: admin (typed in reconciliation) | counter (hand-over code) | upi | netting
ALTER TABLE rider_cash_deposits ADD COLUMN IF NOT EXISTS via VARCHAR(10) NOT NULL DEFAULT 'admin';
ALTER TABLE rider_cash_deposits ADD COLUMN IF NOT EXISTS ref VARCHAR(60);
CREATE UNIQUE INDEX IF NOT EXISTS rider_cash_deposits_ref ON rider_cash_deposits (via, ref) WHERE ref IS NOT NULL;

-- Rider pays their cash by UPI from the app (Razorpay order → payment).
CREATE TABLE IF NOT EXISTS rider_upi_deposits (
  id                 BIGSERIAL PRIMARY KEY,
  rider_id           BIGINT        NOT NULL,
  razorpay_order_id  VARCHAR(40)   NOT NULL UNIQUE,
  razorpay_payment_id VARCHAR(40)  UNIQUE,
  amount             NUMERIC(10,2) NOT NULL,
  status             VARCHAR(10)   NOT NULL DEFAULT 'created',   -- created | paid
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  paid_at            TIMESTAMPTZ
);

-- Rider hands cash over at a kitchen counter: the app shows a code, the
-- cashier enters it on the POS with the amount counted.
CREATE TABLE IF NOT EXISTS rider_cash_handovers (
  id               BIGSERIAL PRIMARY KEY,
  rider_id         BIGINT        NOT NULL,
  code             VARCHAR(6)    NOT NULL,
  amount_claimed   NUMERIC(10,2) NOT NULL,
  amount_received  NUMERIC(10,2),
  status           VARCHAR(10)   NOT NULL DEFAULT 'open',      -- open | received | cancelled | expired
  outlet_id        BIGINT,
  received_by      VARCHAR(80),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  expires_at       TIMESTAMPTZ   NOT NULL,
  received_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_handover_open_code ON rider_cash_handovers (code) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS rider_handover_rider ON rider_cash_handovers (rider_id, created_at DESC);
