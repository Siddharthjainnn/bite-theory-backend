# Rider daily pay and cash handling

## How the money works

For every rider:

- **Unpaid pay** = delivery pay + tips + batch bonus + incentive bonuses, since "Pay earnings from", minus everything already paid.
- **Cash held** = COD cash collected − cash handed in (all time).

At each daily run (automatic at the set time, or **Send all** in Admin → Rider Incentives & Pay → Daily pay):

1. **Netting**: the rider keeps cash up to their unpaid pay, as pay. It's recorded as a payout (`provider = netting`) and as a deposit (`via = netting`).
2. **Transfer**: anything still owed goes to the rider's approved UPI ID by RazorpayX.
3. **Cash still owed**: the rider hands it in by UPI from the app, or at a counter with a code.

The COD cash limit (`RIDER_CASH_CAP`, default ₹3,000) applies to what the rider owes **after** netting. Dispatch rings riders we already owe money first for COD orders.

### What stops double payments

- Each rider is settled inside a lock on their row, and the balance is recomputed there.
- A transfer counts as paid as soon as its row is written, while it is still `processing`.
- Each RazorpayX call carries `X-Payout-Idempotency: bt-payout-<row id>`. A retried or re-sent call returns the same payout.
- `failed`, `reversed` and `cancelled` transfers stop counting as paid, so that money is owed again.

### Safety limits

- **Daily limit per rider** (default ₹3,000): a bigger amount waits until an admin taps **Send** for that rider.
- **UPI IDs**: riders add or change their UPI ID in the app. Nothing is sent to it until an admin approves it.
- **Mode** is Off, Approve each day, or Automatic. Start with *Approve each day*.

## Setup (Render env)

| Variable | What |
|---|---|
| `RAZORPAYX_ACCOUNT_NUMBER` | Your RazorpayX account number (Dashboard → RazorpayX → My Account). Payouts stay off without it. |
| `RAZORPAYX_KEY_ID` / `RAZORPAYX_KEY_SECRET` | Optional. Default to `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` (same Razorpay account). |
| `RAZORPAYX_WEBHOOK_SECRET` | Secret of the payout webhook. Defaults to `RAZORPAY_WEBHOOK_SECRET`. |

### Webhooks (Razorpay Dashboard)

1. **Payouts:** add a webhook to `https://<backend>/api/rider-pay/razorpayx-webhook` with the events `payout.processed`, `payout.failed`, `payout.reversed` and `payout.updated`. If no webhook arrives, a poller checks payouts every few minutes anyway.
2. **UPI cash deposits** reuse the existing `/api/orders/razorpay-webhook` (`payment.captured`). The app also verifies each payment directly.

## Rider app

**My pay & cash** shows:

- what the next run does: keep, receive, or hand in;
- **Pay cash by UPI**;
- **Hand over at counter**: a 6-digit code, valid for 15 minutes;
- the UPI ID, plus payout and hand-in history with UTRs.

## Counter (POS)

**🛵 Rider cash** → enter the rider's code → count the notes → enter the amount counted. Only the counted amount is recorded; if it differs from what the rider claimed, the rider sees both.
