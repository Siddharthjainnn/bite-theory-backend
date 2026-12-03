# Rider offers (Zomato style "new order, accept?")

When the kitchen accepts an order that needs one of our riders, it is **offered**,
not assigned. Riders' phones ring; the **first to tap Accept gets it**.

## How the offer moves

| Time | Who rings |
|---|---|
| 0 s | The best 3 riders (Admin → Delivery → Rules: "Riders who ring first") |
| a decline | The next best rider takes that slot at once |
| 25 s | Every eligible online rider ("Then ring everyone after") |
| 2 min | Still ringing; the kitchen gets a WhatsApp alert and Live Orders shows "No rider accepted yet" |

**Best** = the rider who can be at the kitchen just as the food is ready (a
rider who would make the food wait costs double an early, idle one), then the
fewest deliveries today (fair shares), then whoever has been free longest.

**Eligible** = online; for cash orders, room under their cash cap; if already
holding an order, the bike has room (orders batch onto one trip); if out
delivering, back within 15 minutes. A rider who declined is never offered that
order again.

The database allows one winner per order (`rider_offers_one_winner`), and the
order row is claimed only while it has no rider, so two riders tapping at the
same moment, or the kitchen assigning by hand, can never double-assign.

## Pieces

- `src/delivery/offers.algo.ts`: ranking, eligibility, waves (pure, tested).
- `src/delivery/offers.service.ts`: the 5 s loop (one instance, advisory lock),
  `accept`, `decline`, the rider's list, the Live Orders summary.
- Rider app: polls `GET /delivery/riders/me/offers` every 5 s while on duty and
  rings an alarm with Accept / Decline (also on the lock screen). The `/rider`
  page shows the same offer as a popup when open.
- Admin → Delivery → Rules: switch "Ring riders for orders" off to go back to
  auto-dispatch / manual assignment.

Kitchen manual assignment still works at any time; it stops every phone ringing
for that order, and the assigned rider gets an Accept / Reject alarm.
