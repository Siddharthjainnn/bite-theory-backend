-- Multi-brand: Bites Theory + Pearl Platter on one platform.
-- Same company, GST, kitchen, riders, admin, POS and Razorpay; each brand has
-- its own website (domain), menu, offers and orders. Customers share one
-- account (and wallet) across brands.
-- Idempotent: safe to run more than once.

CREATE TABLE IF NOT EXISTS brands (
  id            SMALLINT PRIMARY KEY,
  slug          VARCHAR(30)  NOT NULL UNIQUE,      -- bites-theory | pearl-platter
  name          VARCHAR(60)  NOT NULL,
  short_code    VARCHAR(4)   NOT NULL UNIQUE,      -- order number prefix: BT, PP
  domains       TEXT[]       NOT NULL DEFAULT '{}',-- hosts that open this brand
  tagline       VARCHAR(140),
  status        VARCHAR(12)  NOT NULL DEFAULT 'live',  -- live | coming_soon | hidden
  support_phone VARCHAR(15),
  support_email VARCHAR(120),
  whatsapp      VARCHAR(15),
  instagram     VARCHAR(120),
  -- WhatsApp template names start with this (bt_order_placed / pp_order_placed)
  template_prefix VARCHAR(6) NOT NULL DEFAULT 'bt',
  sort_order    SMALLINT     NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT brands_status_chk CHECK (status IN ('live', 'coming_soon', 'hidden'))
);

INSERT INTO brands (id, slug, name, short_code, domains, tagline, status, template_prefix, sort_order)
VALUES
  (1, 'bites-theory', 'Bites Theory', 'BT', ARRAY['bitestheory.com', 'www.bitestheory.com'],
   'Healthy food, honest prices', 'live', 'bt', 1),
  (2, 'pearl-platter', 'Pearl Platter', 'PP', ARRAY['pearlplatter.com', 'www.pearlplatter.com'],
   'Italian, Indian, Continental, shakes, cakes and bakes', 'coming_soon', 'pp', 2)
ON CONFLICT (id) DO NOTHING;

-- Everything that exists today is Bites Theory's (brand 1).
ALTER TABLE categories      ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
ALTER TABLE products        ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
ALTER TABLE orders          ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
ALTER TABLE banners         ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
ALTER TABLE offers          ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
ALTER TABLE flash_deals     ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
ALTER TABLE thali_templates ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
-- A coupon with no brand works on both sites.
ALTER TABLE coupons         ADD COLUMN IF NOT EXISTS brand_id SMALLINT REFERENCES brands(id);
-- Who asked to be told when this brand opens.
ALTER TABLE launch_subscribers ADD COLUMN IF NOT EXISTS brand_id SMALLINT NOT NULL DEFAULT 1 REFERENCES brands(id);
DROP INDEX IF EXISTS launch_subscribers_phone_uq;
CREATE UNIQUE INDEX IF NOT EXISTS launch_subscribers_brand_phone_uq ON launch_subscribers (brand_id, phone);

CREATE INDEX IF NOT EXISTS products_brand   ON products (brand_id, sort_order);
CREATE INDEX IF NOT EXISTS categories_brand ON categories (brand_id, sort_order);
CREATE INDEX IF NOT EXISTS orders_brand_placed ON orders (brand_id, placed_at DESC);

-- Home-page settings per brand (launch countdown, "also order on" tiles…).
-- Bites Theory keeps using store_settings.storefront_config; NULL here = defaults.
ALTER TABLE brands ADD COLUMN IF NOT EXISTS storefront_config JSONB;

-- Pearl Platter's home page before opening: countdown + "Notify me" (change it
-- in Admin → Brands). Opening time assumed 25 Dec 2026, 11:00 IST.
UPDATE brands SET storefront_config = '{
  "launch": {
    "enabled": true,
    "badge": "Opening soon",
    "lead": "Pearl Platter opens in",
    "area": "Indore",
    "city": "",
    "opensAt": "2026-12-25T11:00:00+05:30",
    "showCountdown": true,
    "buttonText": "Notify me on opening day",
    "smallPrint": "We will message you on WhatsApp the moment we open.",
    "openBadge": "Now open",
    "openLead": "Pearl Platter is now delivering in",
    "mapsUrl": "",
    "autoNotify": true
  },
  "priceCompare": false,
  "zomatoRating": { "enabled": false, "value": 0, "count": 0 },
  "platforms": [
    { "key": "zomato", "name": "Zomato", "url": "", "enabled": false },
    { "key": "swiggy", "name": "Swiggy", "url": "", "enabled": false },
    { "key": "toing", "name": "Toing", "url": "", "enabled": false }
  ]
}'::jsonb
WHERE id = 2 AND storefront_config IS NULL;
