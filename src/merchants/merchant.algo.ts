/**
 * Merchant deliveries: the pure parts (no database), tested directly.
 *
 * Pricing, keys, tracking tokens, webhook signatures and retries, the status
 * a merchant sees, and the statement arithmetic.
 */
import * as crypto from 'crypto';
import { isIP } from 'net';

/* ─────────────────────────── pricing ─────────────────────────── */

export interface MerchantRate {
  baseFee: number;   // ₹, covers the first baseKm
  baseKm: number;
  perKmFee: number;  // ₹ per km after baseKm
  maxKm: number;     // 0 = no limit
  codEnabled: boolean;
  codFeePct: number; // % of the cash collected
  codMax: number;    // ₹, largest cash amount per delivery
  gstPct: number;
}

export interface FeeQuote {
  distanceKm: number;
  deliveryFee: number;
  codFee: number;
  fee: number;       // deliveryFee + codFee, ex-GST
  gst: number;
  total: number;     // what the merchant pays for this delivery, GST included
  deliverable: boolean;
  reason: 'ok' | 'too_far' | 'cod_off' | 'cod_too_high';
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function quoteFee(rate: MerchantRate, km: number, codAmount = 0): FeeQuote {
  const d = Math.max(0, Math.round(km * 10) / 10);
  const extraKm = Math.max(0, d - Math.max(0, rate.baseKm));
  const deliveryFee = Math.round(Math.max(0, rate.baseFee) + extraKm * Math.max(0, rate.perKmFee));
  const cod = Math.max(0, Number(codAmount) || 0);
  const codFee = cod > 0 ? Math.round((cod * Math.max(0, rate.codFeePct)) / 100) : 0;
  const fee = deliveryFee + codFee;
  const gst = r2((fee * Math.max(0, rate.gstPct)) / 100);
  let reason: FeeQuote['reason'] = 'ok';
  if (rate.maxKm > 0 && d > rate.maxKm) reason = 'too_far';
  else if (cod > 0 && !rate.codEnabled) reason = 'cod_off';
  else if (cod > 0 && rate.codMax > 0 && cod > rate.codMax) reason = 'cod_too_high';
  return { distanceKm: d, deliveryFee, codFee, fee, gst, total: r2(fee + gst), deliverable: reason === 'ok', reason };
}

export const REASON_TEXT: Record<FeeQuote['reason'], string> = {
  ok: 'OK',
  too_far: 'This address is farther than your delivery limit.',
  cod_off: 'Cash on delivery is not switched on for your account.',
  cod_too_high: 'The cash amount is above your cash-on-delivery limit.',
};

/* ─────────────────────────── input checks ─────────────────────────── */

export function normPhone10(v: unknown): string | null {
  const d = String(v ?? '').replace(/\D/g, '');
  const ten = d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

/** Inside India, and a real number. */
export function validLatLng(lat: unknown, lng: unknown): boolean {
  const a = Number(lat), b = Number(lng);
  return Number.isFinite(a) && Number.isFinite(b) && a >= 6 && a <= 37.5 && b >= 68 && b <= 97.5;
}

export function cleanText(v: unknown, max: number): string {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Short upper-case code from a brand name: "Spice Box Kitchen" → "SPICEBOX". */
export function codeFrom(name: string): string {
  const words = String(name || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const code = words.slice(0, 2).join('').slice(0, 10);
  return code.length >= 3 ? code : (code + 'MER').slice(0, 3);
}

/* ─────────────────────────── secrets ─────────────────────────── */

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/** A new API key. Only the hash is stored; the key is shown once. */
export function newApiKey(mode: 'live' | 'test') {
  const key = `btm_${mode}_${crypto.randomBytes(24).toString('base64url')}`;
  return { key, prefix: key.slice(0, 13), hash: sha256(key) };
}

export function looksLikeApiKey(v: string): boolean {
  return /^btm_(live|test)_[A-Za-z0-9_-]{32}$/.test(v);
}

export function newTrackToken(): string {
  return crypto.randomBytes(18).toString('base64url');
}

export function newWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

/** Temporary password the admin reads out to the merchant: 10 easy characters. */
export function tempPassword(): string {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.randomBytes(10);
  return Array.from(b, (x) => abc[x % abc.length]).join('');
}

export function passwordProblem(p: unknown): string | null {
  const s = String(p ?? '');
  if (s.length < 8) return 'Use at least 8 characters.';
  if (s.length > 72) return 'Use at most 72 characters.';
  if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) return 'Use letters and numbers.';
  return null;
}

/* ─────────────────────────── webhooks ─────────────────────────── */

/** `X-BT-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (Stripe-style). */
export function signWebhook(secret: string, ts: number, body: string): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${v1}`;
}

export function verifyWebhook(secret: string, header: string, body: string, now = Date.now(), toleranceSec = 300): boolean {
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(String(header || ''));
  if (!m) return false;
  const ts = Number(m[1]);
  if (Math.abs(now / 1000 - ts) > toleranceSec) return false;
  const want = signWebhook(secret, ts, body).split('v1=')[1];
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2])); } catch { return false; }
}

/** Seconds to wait before retry number `attempts` (1-based). null = give up. */
export const RETRY_SEC = [30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600];
export function retryDelaySec(attempts: number): number | null {
  return attempts >= 1 && attempts <= RETRY_SEC.length ? RETRY_SEC[attempts - 1] : null;
}

/** Private, loopback, link-local, CGNAT, multicast… anything not on the public internet. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true; // not an address at all: refuse
}

/** Why this webhook URL is refused, or null if it may be used. */
export function webhookUrlProblem(raw: string): string | null {
  let u: URL;
  try { u = new URL(String(raw || '').trim()); } catch { return 'Enter a full URL starting with https://'; }
  if (u.protocol !== 'https:') return 'The webhook URL must start with https://';
  if (u.username || u.password) return 'Do not put a username or password in the URL.';
  if (u.port && !['443', '8443'].includes(u.port)) return 'Use the standard HTTPS port (443).';
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return 'The webhook must be a public internet address.';
  }
  if (isIP(host) && isPrivateAddress(host)) return 'The webhook must be a public internet address.';
  if (!isIP(host) && !host.includes('.')) return 'The webhook must be a public internet address.';
  if (raw.length > 500) return 'That URL is too long.';
  return null;
}

/* ─────────────────────────── status ─────────────────────────── */

export type ApiStatus =
  | 'searching_rider' | 'rider_assigned' | 'at_pickup' | 'picked_up'
  | 'arriving' | 'at_drop' | 'delivered' | 'cancelled';

/** What a merchant sees, from our order row. */
export function apiStatus(o: {
  status: string; delivery_partner_id?: unknown; rider_at_store_at?: unknown; rider_at_customer_at?: unknown;
}): ApiStatus {
  switch (o.status) {
    case 'delivered': return 'delivered';
    case 'cancelled': return 'cancelled';
    case 'out_for_delivery': return o.rider_at_customer_at ? 'at_drop' : 'picked_up';
    case 'arriving_soon': return o.rider_at_customer_at ? 'at_drop' : 'arriving';
    default:
      if (!o.delivery_partner_id && o.status !== 'assigned_to_delivery') return 'searching_rider';
      return o.rider_at_store_at ? 'at_pickup' : 'rider_assigned';
  }
}

export const STATUS_TEXT: Record<ApiStatus, string> = {
  searching_rider: 'Finding a rider',
  rider_assigned: 'Rider on the way to pick up',
  at_pickup: 'Rider at your kitchen',
  picked_up: 'Picked up, on the way',
  arriving: 'Arriving soon',
  at_drop: 'Rider at the customer',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

/** Webhook event for an order status change (null = no event). */
export function eventForStatus(status: string): string | null {
  return ({
    out_for_delivery: 'delivery.picked_up',
    arriving_soon: 'delivery.arriving',
    delivered: 'delivery.delivered',
    cancelled: 'delivery.cancelled',
  } as Record<string, string>)[status] ?? null;
}

export const EVENTS = [
  'delivery.created', 'delivery.rider_assigned', 'delivery.rider_unassigned', 'delivery.at_pickup',
  'delivery.picked_up', 'delivery.arriving', 'delivery.at_drop', 'delivery.delivered',
  'delivery.cancelled', 'delivery.issue', 'ping',
];

/** Statuses a merchant may still cancel from (before the rider has the parcel). */
export const CANCELLABLE = ['order_received', 'order_confirmed', 'preparing_food', 'food_ready', 'assigned_to_delivery'];

/* ─────────────────────────── statements ─────────────────────────── */

export interface StatementRow {
  status: string;               // delivered | cancelled
  fee: number;                  // merchant_fee (delivery)
  codFee: number;               // merchant_cod_fee
  cancelFee: number;            // merchant_cancel_fee
  codCollected: number;         // cash / door-QR the rider took for the merchant
}

export interface StatementTotals {
  deliveries: number;
  cancelled: number;
  deliveryFees: number;
  codFees: number;
  cancelFees: number;
  fees: number;
  gst: number;
  codCollected: number;
  /** > 0: Bites Theory pays the merchant; < 0: the merchant pays Bites Theory */
  net: number;
}

export function statementTotals(rows: StatementRow[], gstPct: number): StatementTotals {
  let deliveries = 0, cancelled = 0, deliveryFees = 0, codFees = 0, cancelFees = 0, codCollected = 0;
  for (const r of rows) {
    if (r.status === 'delivered') {
      deliveries++;
      deliveryFees += Number(r.fee) || 0;
      codFees += Number(r.codFee) || 0;
      codCollected += Number(r.codCollected) || 0;
    } else if (r.status === 'cancelled') {
      cancelled++;
      cancelFees += Number(r.cancelFee) || 0;
    }
  }
  const fees = r2(deliveryFees + codFees + cancelFees);
  const gst = r2((fees * Math.max(0, gstPct)) / 100);
  return {
    deliveries, cancelled,
    deliveryFees: r2(deliveryFees), codFees: r2(codFees), cancelFees: r2(cancelFees),
    fees, gst, codCollected: r2(codCollected),
    net: r2(codCollected - fees - gst),
  };
}

/** YYYY-MM-DD → [start, end) as UTC instants for that India day range. */
export function istRange(from: string, to: string): [Date, Date] {
  const ok = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (!ok(from) || !ok(to)) throw new Error('Dates must be YYYY-MM-DD');
  const start = new Date(`${from}T00:00:00+05:30`);
  const end = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000);
  if (!(end > start)) throw new Error('The end date is before the start date');
  return [start, end];
}

/** Today in India, YYYY-MM-DD. */
export function istToday(now = Date.now()): string {
  return new Date(now + 330 * 60_000).toISOString().slice(0, 10);
}
