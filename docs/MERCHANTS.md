# Partner kitchens (multi-merchant delivery)

Other cloud kitchens book Bites Theory riders. One city for now (Indore).

## How it fits

- A partner delivery is a row in `orders` with `merchant_id` set. Dispatch, ring
  offers, the rider app, rider pay, incentives, cash handling and the door QR all
  work on it unchanged.
- It is collected at the kitchen's own pickup (`orders.pickup_*`), not ours.
  One trip collects from one place: partner parcels never share a trip with
  our own orders or another kitchen's.
- Riders are ranked for a partner parcel by who can reach **that** kitchen
  as it is ready (their last GPS fix, else our kitchen).
- Our sales, GST, kitchen board and ETA stats ignore partner orders
  (`merchant_id IS NULL`). Admin → Merchants has them.

## Admin (`/api/merchants`, section `merchants`)

Create a kitchen (gets a temporary password, must change it on first sign-in),
rate card, pause/block, API keys, webhook, deliveries, live parcels, cancel
(optionally waive the fee), statement (CSV), settlements with UTR.

## Merchant (`/api/merchant-api/v1`)

Dashboard at `/merchant` (phone + password, 5 tries then 15 min lock) or
`Authorization: Bearer btm_live_…`. Test keys make deliveries that never reach
a rider (`delivery_provider = 'test'`), moved with `/deliveries/:id/simulate`.

| Call | What |
|---|---|
| `POST /quote` | `{drop:{lat,lng}, codAmount?}` → fee, GST, deliverable |
| `POST /deliveries` | `Idempotency-Key` header; `{merchantRef?, drop:{name,phone,address,landmark?,instructions?,lat,lng}, codAmount?, readyInMin? \| ready?, note?, requireOtp?, pickup?}` |
| `GET /deliveries` `?state=active\|delivered\|cancelled&q=&from=&to=&before=` | list |
| `GET /deliveries/:id`, `GET /deliveries/ref/:merchantRef` | one |
| `POST /deliveries/:id/ready` | parcel packed |
| `POST /deliveries/:id/cancel` | before pickup; cancel fee once a rider took it, rider gets the base fare if they had reached the kitchen |
| `GET /statement?from&to`, `GET /settlements` | money |
| keys, webhook, password | dashboard session only |

Statuses: `searching_rider → rider_assigned → at_pickup → picked_up → arriving / at_drop → delivered`, or `cancelled`.

Customer tracking: `/t/<token>` (API `GET /api/merchant-track/:token`), shows the hand-over code and cash to pay.

## Webhooks

Outbox `merchant_webhook_events`, sent every 10 s by one instance. Header
`X-BT-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
Retries 30 s → 12 h (8 tries). HTTPS + public addresses only, checked on save
and on every connection; no redirects. Env `MERCHANT_WEBHOOK_TICKER=off` stops it.

## Money

Fees are ex-GST (`gst_pct`, default 18%). Statement net = cash collected for the
kitchen − (delivery + cash + cancel fees + GST). Positive: we pay them.
Settling stamps every finished delivery up to a date with the settlement id
(merchant row locked, so nothing is settled twice).

Default rate card: ₹59 for 2 km, then ₹14/km, max 10 km (the admin form also suggests a 1% cash fee; all set per
kitchen). Check the margin table in Admin → Merchants against your rider rates;
peak/rain/target bonuses also apply to partner parcels.

## Env

`MERCHANT_JWT_SECRET` (falls back to a value derived from `ADMIN_JWT_SECRET`).
`PUBLIC_SITE_URL` makes the tracking links.
