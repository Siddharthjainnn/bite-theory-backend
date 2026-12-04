-- Secure rider onboarding (admin-run, live photos, encrypted documents).
-- Idempotent: safe to run more than once.
-- Sensitive numbers are stored encrypted (AES-256-GCM, key RIDER_DOC_KEY on the
-- server) with an HMAC "blind index" for duplicate checks. Aadhaar: only the
-- last 4 digits are kept, never the full number.

CREATE TABLE IF NOT EXISTS rider_applications (
  id                  BIGSERIAL PRIMARY KEY,
  status              VARCHAR(10)  NOT NULL DEFAULT 'draft',   -- draft | submitted | approved | rejected
  rider_id            BIGINT,                                   -- set on approval (or KYC for an existing rider)

  full_name           VARCHAR(80),
  dob                 DATE,
  gender              VARCHAR(10),
  blood_group         VARCHAR(4),
  mobile              VARCHAR(10),
  alt_mobile          VARCHAR(10),
  email               VARCHAR(120),
  current_address     VARCHAR(300),
  current_pincode     VARCHAR(6),
  permanent_address   VARCHAR(300),
  permanent_pincode   VARCHAR(6),
  emergency_name      VARCHAR(80),
  emergency_relation  VARCHAR(30),
  emergency_mobile    VARCHAR(10),

  aadhaar_last4       VARCHAR(4),
  pan_enc             TEXT,
  pan_hash            VARCHAR(64),
  pan_last4           VARCHAR(4),

  vehicle_type        VARCHAR(12),
  vehicle_number      VARCHAR(12),
  vehicle_model       VARCHAR(60),
  dl_enc              TEXT,
  dl_hash             VARCHAR(64),
  dl_last4            VARCHAR(4),
  dl_expiry           DATE,
  insurance_expiry    DATE,

  bank_holder         VARCHAR(80),
  bank_enc            TEXT,
  bank_hash           VARCHAR(64),
  bank_last4          VARCHAR(4),
  bank_ifsc           VARCHAR(11),
  bank_name           VARCHAR(80),
  bank_branch         VARCHAR(120),
  upi_vpa             VARCHAR(100),

  consent_at          TIMESTAMPTZ,
  consent_version     VARCHAR(40),
  consent_by          VARCHAR(120),

  capture_lat         NUMERIC(10,7),
  capture_lng         NUMERIC(10,7),
  notes               VARCHAR(500),
  created_by          VARCHAR(120),
  created_by_id       BIGINT,
  submitted_at        TIMESTAMPTZ,
  decided_by          VARCHAR(120),
  decided_by_id       BIGINT,
  decided_at          TIMESTAMPTZ,
  reject_reason       VARCHAR(300),
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT rider_app_status_chk CHECK (status IN ('draft', 'submitted', 'approved', 'rejected'))
);
CREATE INDEX IF NOT EXISTS rider_app_status ON rider_applications (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS rider_app_mobile ON rider_applications (mobile);
CREATE INDEX IF NOT EXISTS rider_app_dl_hash ON rider_applications (dl_hash);
CREATE INDEX IF NOT EXISTS rider_app_bank_hash ON rider_applications (bank_hash);
CREATE INDEX IF NOT EXISTS rider_app_pan_hash ON rider_applications (pan_hash);
CREATE INDEX IF NOT EXISTS rider_app_vehicle ON rider_applications (vehicle_number);

-- One current photo per document per application; retaking replaces it.
-- data = AES-256-GCM ciphertext, bound to "<application id>:<kind>".
CREATE TABLE IF NOT EXISTS rider_documents (
  id               BIGSERIAL PRIMARY KEY,
  application_id   BIGINT       NOT NULL REFERENCES rider_applications(id) ON DELETE CASCADE,
  kind             VARCHAR(24)  NOT NULL,
  mime             VARCHAR(20)  NOT NULL,
  size_bytes       INT          NOT NULL,
  sha256           VARCHAR(64)  NOT NULL,
  iv               BYTEA        NOT NULL,
  tag              BYTEA        NOT NULL,
  data             BYTEA        NOT NULL,
  width            INT,
  height           INT,
  captured_at      TIMESTAMPTZ,              -- the phone's clock at capture
  uploaded_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  lat              NUMERIC(10,7),
  lng              NUMERIC(10,7),
  accuracy_m       INT,
  source           VARCHAR(12)  NOT NULL DEFAULT 'camera',
  device           VARCHAR(200),
  uploaded_by      VARCHAR(120),
  CONSTRAINT rider_doc_one UNIQUE (application_id, kind)
);

-- Daily pay columns (also in 2026-12-08-rider-daily-pay.sql) so approval can
-- set the rider's UPI ID whichever migration runs first.
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_vpa VARCHAR(100);
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS payout_name VARCHAR(60);
