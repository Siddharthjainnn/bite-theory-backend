import * as crypto from 'crypto';

/* eslint-disable @typescript-eslint/no-explicit-any -- Razorpay JSON */

/**
 * Minimal RazorpayX + Razorpay REST client for rider money (no SDK).
 *
 * Env:
 *   RAZORPAYX_ACCOUNT_NUMBER  your RazorpayX account number (payouts are off without it)
 *   RAZORPAYX_KEY_ID / RAZORPAYX_KEY_SECRET  default to RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET
 *   RAZORPAYX_WEBHOOK_SECRET  secret typed when adding the payout webhook (defaults to RAZORPAY_WEBHOOK_SECRET)
 *   RAZORPAY_API_BASE         test hook only (default https://api.razorpay.com/v1)
 *
 * Payouts: POST /payouts (composite: contact + UPI fund account in one call),
 * with X-Payout-Idempotency so a retried request never pays twice.
 */
export class RazorpayClient {
  private get base() { return (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/$/, ''); }
  private get keyId() { return process.env.RAZORPAYX_KEY_ID || process.env.RAZORPAY_KEY_ID || ''; }
  private get keySecret() { return process.env.RAZORPAYX_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || ''; }
  private get gatewayKeyId() { return process.env.RAZORPAY_KEY_ID || ''; }
  private get gatewaySecret() { return process.env.RAZORPAY_KEY_SECRET || ''; }
  get accountNumber() { return process.env.RAZORPAYX_ACCOUNT_NUMBER || ''; }

  /** Payouts can be sent. */
  get payoutsReady(): boolean { return !!(this.keyId && this.keySecret && this.accountNumber); }
  /** Riders can pay their cash by UPI (normal Razorpay gateway). */
  get gatewayReady(): boolean { return !!(this.gatewayKeyId && this.gatewaySecret); }
  get publicKeyId(): string { return this.gatewayKeyId; }

  private async call(
    method: string, path: string, body: unknown, auth: [string, string], headers: Record<string, string> = {},
  ): Promise<any> {
    const r = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${auth[0]}:${auth[1]}`).toString('base64')}`,
        ...headers,
      },
      body: body == null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err: any = new Error(j?.error?.description || `Razorpay HTTP ${r.status}`);
      err.status = r.status;
      err.body = j;
      throw err;
    }
    return j;
  }

  /** Send ₹amount to a UPI ID. Returns the payout entity (status, id, utr). */
  createUpiPayout(p: {
    amount: number; vpa: string; name: string; phone?: string | null;
    riderId: number; referenceId: string; idempotencyKey: string;
  }) {
    return this.call('POST', '/payouts', {
      account_number: this.accountNumber,
      amount: Math.round(p.amount * 100),
      currency: 'INR',
      mode: 'UPI',
      purpose: 'payout',
      queue_if_low_balance: true,
      reference_id: p.referenceId.slice(0, 40),
      narration: 'Bites Theory rider pay',
      fund_account: {
        account_type: 'vpa',
        vpa: { address: p.vpa },
        contact: {
          name: p.name,
          type: 'vendor',
          reference_id: `rider-${p.riderId}`,
          ...(p.phone ? { contact: p.phone } : {}),
        },
      },
      notes: { riderId: String(p.riderId) },
    }, [this.keyId, this.keySecret], { 'X-Payout-Idempotency': p.idempotencyKey });
  }

  fetchPayout(id: string) {
    return this.call('GET', `/payouts/${encodeURIComponent(id)}`, null, [this.keyId, this.keySecret]);
  }

  /** Gateway order for a rider's UPI cash deposit. */
  createOrder(amount: number, receipt: string, notes: Record<string, string>) {
    return this.call('POST', '/orders', {
      amount: Math.round(amount * 100), currency: 'INR', receipt: receipt.slice(0, 40), notes, payment_capture: 1,
    }, [this.gatewayKeyId, this.gatewaySecret]);
  }

  fetchPayment(id: string) {
    return this.call('GET', `/payments/${encodeURIComponent(id)}`, null, [this.gatewayKeyId, this.gatewaySecret]);
  }

  /** Checkout signature: HMAC_SHA256(order_id|payment_id, key_secret). */
  checkoutSignatureOk(orderId: string, paymentId: string, signature: string): boolean {
    if (!orderId || !paymentId || !signature || !this.gatewaySecret) return false;
    const want = crypto.createHmac('sha256', this.gatewaySecret).update(`${orderId}|${paymentId}`).digest('hex');
    return safeEq(want, signature);
  }

  /** Payout webhook signature: HMAC_SHA256(raw body, webhook secret). */
  webhookSignatureOk(raw: Buffer | string, signature: string): boolean {
    const secret = process.env.RAZORPAYX_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '';
    if (!secret || !raw || !signature) return false;
    const want = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    return safeEq(want, signature);
  }
}

function safeEq(a: string, b: string): boolean {
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; }
}
