-- Multi-merchant delivery: other cloud kitchens book Bites Theory riders.
-- Idempotent: safe to run more than once.
--
-- A merchant delivery is a row in `orders` with merchant_id set, so dispatch,
-- ring offers, the rider app, rider pay, incentives and cash handling all work
-- on it unchanged. Bites Theory's own orders keep merchant_id NULL, and every
-- sales / GST / kitchen report filters on that.

CREATE TABLE IF NOT EXISTS merchants (
  id                BIGSERIAL PRIMARY KEY,
  code              VARCHAR(12)  NOT NULL UNIQUE,         -- short code, e.g. SPICEBOX
  name              VARCHAR(120) NOT NULL,                -- brand shown to riders and customers
  legal_name        VARCHAR(160),
  gstin             VARCHAR(15),
  contact_name      VARCHAR(80),
  phone             VARCHAR(10)  NOT NULL UNIQUE,         -- dashboard login
  email             VARCHAR(160),
  password_hash     TEXT,
  password_set_at   TIMESTAMPTZ,
  must_change_password BOOLEAN   NOT NULL DEFAULT true,
  failed_logins     INTEGER      NOT NULL DEFAULT 0,
  locked_until      TIMESTAMPTZ,
  token_version     INTEGER      NOT NULL DEFAULT 0,      -- bump = every dashboard session signed out

  pickup_address    VARCHAR(300) NOT NULL,
  pickup_landmark   VARCHAR(160),
  pickup_lat        NUMERIC(10,7) NOT NULL,
  pickup_lng        NUMERIC(10,7) NOT NULL,
  pickup_phone      VARCHAR(10),

  status            VARCHAR(10)  NOT NULL DEFAULT 'active',  -- active | paused | blocked

  -- rate card (ex-GST): base_fee covers the first base_km, then per_km_fee
  base_fee          NUMERIC(10,2) NOT NULL DEFAULT 59,
  base_km           NUMERIC(5,2)  NOT NULL DEFAULT 2,
  per_km_fee        NUMERIC(10,2) NOT NULL DEFAULT 14,
  max_km            NUMERIC(5,2)  NOT NULL DEFAULT 10,
  cod_enabled       BOOLEAN       NOT NULL DEFAULT true,
  cod_fee_pct       NUMERIC(5,2)  NOT NULL DEFAULT 0,      -- % of cash collected
  cod_max           NUMERIC(10,2) NOT NULL DEFAULT 2000,
  cancel_fee        NUMERIC(10,2) NOT NULL DEFAULT 20,     -- cancelled after a rider took it
  gst_pct           NUMERIC(5,2)  NOT NULL DEFAULT 18,
  default_prep_min  INTEGER       NOT NULL DEFAULT 15,
  require_otp       BOOLEAN       NOT NULL DEFAULT true,

  webhook_url       TEXT,
  webhook_secret    VARCHAR(80),
  notes             TEXT,
  created_by        VARCHAR(120),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT merchants_status_chk CHECK (status IN ('active', 'paused', 'blocked'))
);

CREATE TABLE IF NOT EXISTS merchant_api_keys (
  id            BIGSERIAL PRIMARY KEY,
  merchant_id   BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  label         VARCHAR(60),
  mode          VARCHAR(4)  NOT NULL DEFAULT 'live',    -- live | test
  prefix        VARCHAR(20) NOT NULL,                   -- shown in lists: btm_live_ab12…
  key_hash      CHAR(64)    NOT NULL UNIQUE,            -- sha256 of the full key; the key itself is never stored
  created_by    VARCHAR(120),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  CONSTRAINT merchant_api_keys_mode_chk CHECK (mode IN ('live', 'test'))
);
CREATE INDEX IF NOT EXISTS merchant_api_keys_merchant ON merchant_api_keys (merchant_id);

CREATE TABLE IF NOT EXISTS merchant_settlements (
  id             BIGSERIAL PRIMARY KEY,
  merchant_id    BIGINT NOT NULL REFERENCES merchants(id),
  period_to      DATE   NOT NULL,                       -- everything finished up to this day (IST)
  deliveries     INTEGER NOT NULL DEFAULT 0,
  fees           NUMERIC(12,2) NOT NULL DEFAULT 0,      -- delivery + COD + cancel fees, ex-GST
  gst            NUMERIC(12,2) NOT NULL DEFAULT 0,
  cod_collected  NUMERIC(12,2) NOT NULL DEFAULT 0,
  net            NUMERIC(12,2) NOT NULL DEFAULT 0,      -- > 0: we pay the merchant; < 0: they pay us
  utr            VARCHAR(40),
  note           VARCHAR(200),
  created_by     VARCHAR(120),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS merchant_settlements_merchant ON merchant_settlements (merchant_id, id DESC);

CREATE TABLE IF NOT EXISTS merchant_webhook_events (
  id           BIGSERIAL PRIMARY KEY,
  merchant_id  BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  order_id     BIGINT,
  event        VARCHAR(40) NOT NULL,
  dedupe_key   VARCHAR(120) NOT NULL UNIQUE,
  payload      JSONB NOT NULL,
  status       VARCHAR(10) NOT NULL DEFAULT 'pending',  -- pending | sent | failed | skipped
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status  INTEGER,
  last_error   VARCHAR(300),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS merchant_webhook_events_due
  ON merchant_webhook_events (next_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS merchant_webhook_events_merchant
  ON merchant_webhook_events (merchant_id, id DESC);

-- Merchant deliveries live in orders.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_id BIGINT REFERENCES merchants(id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_ref VARCHAR(64);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_fee NUMERIC(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_cod_fee NUMERIC(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_cancel_fee NUMERIC(10,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS merchant_settlement_id BIGINT REFERENCES merchant_settlements(id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_name VARCHAR(120);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_address VARCHAR(300);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_lat NUMERIC(10,7);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_lng NUMERIC(10,7);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_phone VARCHAR(10);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS drop_name VARCHAR(80);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS drop_phone VARCHAR(10);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS parcel_note VARCHAR(200);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS track_token VARCHAR(40);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(80);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT false;

-- Test deliveries (made with a test API key) carry delivery_provider 'test':
-- dispatch and ring offers only take 'in_house', so no rider ever sees one.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_delivery_provider_chk;
ALTER TABLE orders ADD CONSTRAINT orders_delivery_provider_chk
  CHECK (delivery_provider IN ('in_house', 'porter', 'other', 'test'));

-- A merchant delivery has no Bites Theory customer account.
ALTER TABLE orders ALTER COLUMN user_id DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_owner_chk') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_owner_chk
      CHECK (user_id IS NOT NULL OR merchant_id IS NOT NULL);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS orders_track_token ON orders (track_token) WHERE track_token IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_merchant_idem
  ON orders (merchant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_merchant_placed
  ON orders (merchant_id, placed_at DESC) WHERE merchant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_merchant_ref
  ON orders (merchant_id, merchant_ref) WHERE merchant_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_merchant_unsettled
  ON orders (merchant_id) WHERE merchant_id IS NOT NULL AND merchant_settlement_id IS NULL;

-- Admin → Roles & Access: the new Merchants section for the roles that need it.
UPDATE roles SET sections = sections || '["merchants"]'::jsonb
 WHERE sections IS NOT NULL
   AND jsonb_typeof(sections) = 'array'
   AND NOT sections ? 'merchants'
   AND lower(replace(name, ' ', '_')) IN ('delivery_manager', 'finance_manager');
