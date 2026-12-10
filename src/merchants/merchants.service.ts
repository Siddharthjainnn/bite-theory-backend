import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
  Optional, UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { OrdersService } from '../orders/orders.service';
import { SettingsService } from '../settings/settings.service';
import { estimateRoadKm, roadFactor, haversineKm } from '../common/geo.util';
import { RoadDistanceService } from '../common/road-distance.service';
import { returned } from '../common/sql.util';
import { MerchantCtx, signMerchantJwt } from './merchant-auth';
import { queueMerchantEvent, trackingUrl } from './merchant-events';
import {
  CANCELLABLE, MerchantRate, REASON_TEXT, STATUS_TEXT, apiStatus, cleanText, codeFrom, istRange, istToday,
  newApiKey, newTrackToken, newWebhookSecret, normPhone10, passwordProblem, quoteFee, statementTotals,
  tempPassword, validLatLng, webhookUrlProblem,
} from './merchant.algo';

export interface Actor { name: string; id: number | null }

const MAX_FAILS = 5;
const LOCK_MIN = 15;
const ACTIVE = `('order_received','order_confirmed','preparing_food','food_ready','assigned_to_delivery','out_for_delivery','arriving_soon')`;

/** The merchant fields an admin may change, with their checks. */
const RATE_FIELDS: Record<string, [number, number]> = {
  base_fee: [0, 1000], base_km: [0, 20], per_km_fee: [0, 200], max_km: [0, 50],
  cod_fee_pct: [0, 10], cod_max: [0, 20000], cancel_fee: [0, 500], gst_pct: [0, 28], default_prep_min: [0, 120],
};
const CAMEL: Record<string, string> = {
  baseFee: 'base_fee', baseKm: 'base_km', perKmFee: 'per_km_fee', maxKm: 'max_km', codFeePct: 'cod_fee_pct',
  codMax: 'cod_max', cancelFee: 'cancel_fee', gstPct: 'gst_pct', defaultPrepMin: 'default_prep_min',
};

const num = (v: unknown) => (v == null ? null : Number(v));

/**
 * MerchantsService — partner cloud kitchens that book Bites Theory riders.
 *
 * A delivery is an `orders` row with merchant_id set (see the migration), so
 * the existing dispatch, ring offers, rider app, pay and cash rules carry it.
 * This service is the merchant-facing side: accounts, keys, booking, the
 * merchant's view of status, statements and settlements.
 */
@Injectable()
export class MerchantsService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly orders: OrdersService,
    private readonly settings: SettingsService,
    @Optional() private readonly road?: RoadDistanceService,
  ) {}

  /* ═══════════════════════════ accounts ═══════════════════════════ */

  private async merchantRow(id: number) {
    const [m] = await this.ds.query(`SELECT * FROM merchants WHERE id = $1`, [id]);
    if (!m) throw new NotFoundException('Merchant not found');
    return m;
  }

  /** Safe view: never the password hash or the webhook secret. */
  static view(m: any) {
    return {
      id: Number(m.id), code: m.code, name: m.name, legalName: m.legal_name ?? null, gstin: m.gstin ?? null,
      contactName: m.contact_name ?? null, phone: m.phone, email: m.email ?? null,
      pickup: {
        address: m.pickup_address, landmark: m.pickup_landmark ?? null,
        lat: num(m.pickup_lat), lng: num(m.pickup_lng), phone: m.pickup_phone ?? null,
      },
      status: m.status,
      rates: {
        baseFee: num(m.base_fee), baseKm: num(m.base_km), perKmFee: num(m.per_km_fee), maxKm: num(m.max_km),
        codEnabled: !!m.cod_enabled, codFeePct: num(m.cod_fee_pct), codMax: num(m.cod_max),
        cancelFee: num(m.cancel_fee), gstPct: num(m.gst_pct),
      },
      defaultPrepMin: Number(m.default_prep_min), requireOtp: !!m.require_otp,
      webhookUrl: m.webhook_url ?? null, webhookSecretSet: !!m.webhook_secret,
      mustChangePassword: !!m.must_change_password, notes: m.notes ?? null,
      createdAt: m.created_at,
    };
  }

  private static dummy: string | null = null;
  private static dummyHash(): string {
    if (!MerchantsService.dummy) MerchantsService.dummy = bcrypt.hashSync(crypto.randomBytes(8).toString('hex'), 10);
    return MerchantsService.dummy;
  }

  static rate(m: any): MerchantRate {
    return {
      baseFee: Number(m.base_fee), baseKm: Number(m.base_km), perKmFee: Number(m.per_km_fee),
      maxKm: Number(m.max_km), codEnabled: !!m.cod_enabled, codFeePct: Number(m.cod_fee_pct),
      codMax: Number(m.cod_max), gstPct: Number(m.gst_pct),
    };
  }

  async login(phoneRaw: unknown, password: unknown) {
    const phone = normPhone10(phoneRaw);
    const bad = new UnauthorizedException('Wrong phone number or password.');
    if (!phone || typeof password !== 'string' || !password) throw bad;
    const [m] = await this.ds.query(`SELECT * FROM merchants WHERE phone = $1`, [phone]);
    if (!m || !m.password_hash) {
      await bcrypt.compare(password, MerchantsService.dummyHash()); // same timing either way
      throw bad;
    }
    if (m.locked_until && new Date(m.locked_until).getTime() > Date.now()) {
      const mins = Math.ceil((new Date(m.locked_until).getTime() - Date.now()) / 60_000);
      throw new ForbiddenException(`Too many wrong tries. Try again in ${mins} min, or ask Bites Theory to reset your password.`);
    }
    if (m.status === 'blocked') throw new ForbiddenException('This merchant account is blocked. Contact Bites Theory.');
    if (!(await bcrypt.compare(password, m.password_hash))) {
      await this.ds.query(
        `UPDATE merchants SET failed_logins = failed_logins + 1,
                locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
          WHERE id = $1`, [m.id, MAX_FAILS, LOCK_MIN]);
      throw bad;
    }
    await this.ds.query(`UPDATE merchants SET failed_logins = 0, locked_until = NULL WHERE id = $1`, [m.id]);
    return { token: signMerchantJwt(Number(m.id), Number(m.token_version)), merchant: MerchantsService.view(m) };
  }

  async changePassword(ctx: MerchantCtx, current: unknown, next: unknown) {
    const m = await this.merchantRow(ctx.id);
    if (typeof current !== 'string' || !m.password_hash || !(await bcrypt.compare(current, m.password_hash))) {
      throw new BadRequestException('Your current password is wrong.');
    }
    const problem = passwordProblem(next);
    if (problem) throw new BadRequestException(problem);
    if (next === current) throw new BadRequestException('Choose a new password, not the same one.');
    const hash = await bcrypt.hash(String(next), 10);
    const [row] = returned(await this.ds.query(
      `UPDATE merchants SET password_hash = $2, password_set_at = now(), must_change_password = false,
              token_version = token_version + 1, updated_at = now()
        WHERE id = $1 RETURNING token_version`, [ctx.id, hash]));
    return { ok: true, token: signMerchantJwt(ctx.id, Number(row.token_version)) };
  }

  async me(ctx: MerchantCtx) {
    const m = await this.merchantRow(ctx.id);
    const [stats] = await this.ds.query(
      `SELECT COUNT(*) FILTER (WHERE status IN ${ACTIVE})::int AS active,
              COUNT(*) FILTER (WHERE status = 'delivered' AND delivered_at >= $2)::int AS delivered_today
         FROM orders WHERE merchant_id = $1 AND is_test = $3`,
      [ctx.id, istRange(istToday(), istToday())[0], ctx.mode === 'test']);
    return { ...MerchantsService.view(m), mode: ctx.mode, via: ctx.via, stats: { active: stats.active, deliveredToday: stats.delivered_today } };
  }

  /* ─────────────── admin: create / edit ─────────────── */

  async list() {
    const rows = await this.ds.query(
      `SELECT m.*,
              (SELECT COUNT(*) FROM orders o WHERE o.merchant_id = m.id AND NOT o.is_test AND o.status IN ${ACTIVE})::int AS active,
              (SELECT COUNT(*) FROM orders o WHERE o.merchant_id = m.id AND NOT o.is_test AND o.status = 'delivered'
                  AND o.delivered_at >= $1)::int AS delivered_today,
              (SELECT COUNT(*) FROM orders o WHERE o.merchant_id = m.id AND NOT o.is_test
                  AND o.status IN ('delivered','cancelled') AND o.merchant_settlement_id IS NULL)::int AS unsettled
         FROM merchants m ORDER BY m.status = 'active' DESC, m.name`,
      [istRange(istToday(), istToday())[0]]);
    return rows.map((m: any) => ({
      ...MerchantsService.view(m),
      stats: { active: m.active, deliveredToday: m.delivered_today, unsettled: m.unsettled },
    }));
  }

  async get(id: number) {
    return MerchantsService.view(await this.merchantRow(id));
  }

  /** Validate an admin's create/edit body into column → value. */
  private columns(b: Record<string, any>, creating: boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const has = (k: string) => b[k] !== undefined;
    if (creating || has('name')) {
      const name = cleanText(b.name, 120);
      if (name.length < 2) throw new BadRequestException('Enter the kitchen\'s brand name.');
      out.name = name;
    }
    if (creating || has('phone')) {
      const phone = normPhone10(b.phone);
      if (!phone) throw new BadRequestException('Enter a valid 10-digit mobile number (used to sign in).');
      out.phone = phone;
    }
    for (const [k, max] of [['legalName', 160], ['contactName', 80], ['notes', 1000]] as const) {
      if (has(k)) out[k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = cleanText(b[k], max) || null;
    }
    if (has('email')) {
      const e = cleanText(b.email, 160).toLowerCase();
      if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new BadRequestException('That email does not look right.');
      out.email = e || null;
    }
    if (has('gstin')) {
      const g = cleanText(b.gstin, 15).toUpperCase();
      if (g && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) throw new BadRequestException('That GSTIN does not look right.');
      out.gstin = g || null;
    }
    const p = b.pickup;
    if (creating || p !== undefined) {
      if (!p || typeof p !== 'object') throw new BadRequestException('Set the pickup address and its map pin.');
      const address = cleanText(p.address, 300);
      if (address.length < 5) throw new BadRequestException('Enter the pickup address.');
      if (!validLatLng(p.lat, p.lng)) throw new BadRequestException('Drop the map pin on the kitchen.');
      out.pickup_address = address;
      out.pickup_landmark = cleanText(p.landmark, 160) || null;
      out.pickup_lat = Number(p.lat);
      out.pickup_lng = Number(p.lng);
      const ph = p.phone ? normPhone10(p.phone) : null;
      if (p.phone && !ph) throw new BadRequestException('Enter a valid pickup phone number.');
      out.pickup_phone = ph;
    }
    if (has('status')) {
      if (!['active', 'paused', 'blocked'].includes(b.status)) throw new BadRequestException('Status must be active, paused or blocked.');
      out.status = b.status;
    }
    const rates = { ...(b.rates || {}) };
    if (has('defaultPrepMin')) rates.defaultPrepMin = b.defaultPrepMin;
    for (const [camel, col] of Object.entries(CAMEL)) {
      if (rates[camel] === undefined) continue;
      const v = Number(rates[camel]);
      const [lo, hi] = RATE_FIELDS[col];
      if (!Number.isFinite(v) || v < lo || v > hi) throw new BadRequestException(`${camel} must be between ${lo} and ${hi}.`);
      out[col] = col === 'default_prep_min' ? Math.round(v) : Math.round(v * 100) / 100;
    }
    if (rates.codEnabled !== undefined) out.cod_enabled = !!rates.codEnabled;
    if (has('requireOtp')) out.require_otp = !!b.requireOtp;
    return out;
  }

  async create(b: Record<string, any>, actor: Actor) {
    const cols = this.columns(b || {}, true);
    const [dupe] = await this.ds.query(`SELECT id FROM merchants WHERE phone = $1`, [cols.phone]);
    if (dupe) throw new ConflictException('A merchant already signs in with that phone number.');
    let code = codeFrom(String(cols.name));
    for (let i = 2; (await this.ds.query(`SELECT 1 FROM merchants WHERE code = $1`, [code])).length; i++) {
      code = `${codeFrom(String(cols.name)).slice(0, 9)}${i}`;
    }
    const password = tempPassword();
    cols.code = code;
    cols.password_hash = await bcrypt.hash(password, 10);
    cols.password_set_at = new Date();
    cols.must_change_password = true;
    cols.created_by = actor.name.slice(0, 120);
    const keys = Object.keys(cols);
    const [row] = await this.ds.query(
      `INSERT INTO merchants (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      keys.map((k) => cols[k]));
    return { merchant: MerchantsService.view(row), tempPassword: password };
  }

  async update(id: number, b: Record<string, any>) {
    await this.merchantRow(id);
    const cols = this.columns(b || {}, false);
    if (cols.phone) {
      const [dupe] = await this.ds.query(`SELECT id FROM merchants WHERE phone = $1 AND id <> $2`, [cols.phone, id]);
      if (dupe) throw new ConflictException('Another merchant signs in with that phone number.');
    }
    const keys = Object.keys(cols);
    if (!keys.length) return this.get(id);
    const signOut = cols.status === 'blocked' || cols.phone !== undefined;
    const [row] = returned(await this.ds.query(
      `UPDATE merchants SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now()
              ${signOut ? ', token_version = token_version + 1' : ''}
        WHERE id = $1 RETURNING *`,
      [id, ...keys.map((k) => cols[k])]));
    return MerchantsService.view(row);
  }

  async resetPassword(id: number) {
    await this.merchantRow(id);
    const password = tempPassword();
    await this.ds.query(
      `UPDATE merchants SET password_hash = $2, password_set_at = now(), must_change_password = true,
              failed_logins = 0, locked_until = NULL, token_version = token_version + 1, updated_at = now()
        WHERE id = $1`, [id, await bcrypt.hash(password, 10)]);
    return { ok: true, tempPassword: password };
  }

  /* ─────────────── API keys ─────────────── */

  async keys(merchantId: number) {
    const rows = await this.ds.query(
      `SELECT id, label, mode, prefix, created_by, created_at, last_used_at, revoked_at
         FROM merchant_api_keys WHERE merchant_id = $1 ORDER BY revoked_at IS NULL DESC, id DESC`, [merchantId]);
    return rows.map((k: any) => ({
      id: Number(k.id), label: k.label, mode: k.mode, prefix: k.prefix, createdBy: k.created_by,
      createdAt: k.created_at, lastUsedAt: k.last_used_at, revokedAt: k.revoked_at,
    }));
  }

  async createKey(merchantId: number, b: { label?: string; mode?: string }, by: string) {
    await this.merchantRow(merchantId);
    const mode = b?.mode === 'test' ? 'test' : 'live';
    const [{ n }] = await this.ds.query(
      `SELECT COUNT(*)::int AS n FROM merchant_api_keys WHERE merchant_id = $1 AND revoked_at IS NULL`, [merchantId]);
    if (n >= 10) throw new BadRequestException('You already have 10 active keys. Revoke one you no longer use.');
    const k = newApiKey(mode);
    const [row] = await this.ds.query(
      `INSERT INTO merchant_api_keys (merchant_id, label, mode, prefix, key_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [merchantId, cleanText(b?.label, 60) || (mode === 'test' ? 'Test key' : 'Live key'), mode, k.prefix, k.hash, by.slice(0, 120)]);
    return { id: Number(row.id), mode, prefix: k.prefix, key: k.key };
  }

  async revokeKey(merchantId: number, keyId: number) {
    const rows = returned(await this.ds.query(
      `UPDATE merchant_api_keys SET revoked_at = now()
        WHERE id = $1 AND merchant_id = $2 AND revoked_at IS NULL RETURNING id`, [keyId, merchantId]));
    if (!rows.length) throw new NotFoundException('Key not found or already revoked.');
    return { ok: true };
  }

  /* ─────────────── webhook settings ─────────────── */

  async setWebhook(merchantId: number, url: unknown) {
    const m = await this.merchantRow(merchantId);
    const u = cleanText(url, 500);
    if (!u) {
      await this.ds.query(`UPDATE merchants SET webhook_url = NULL, updated_at = now() WHERE id = $1`, [merchantId]);
      return { url: null, secret: null };
    }
    const problem = webhookUrlProblem(u);
    if (problem) throw new BadRequestException(problem);
    const secret = m.webhook_secret ? null : newWebhookSecret();
    await this.ds.query(
      `UPDATE merchants SET webhook_url = $2, webhook_secret = COALESCE(webhook_secret, $3), updated_at = now() WHERE id = $1`,
      [merchantId, u, secret]);
    /* the secret is shown once: when it is first made */
    return { url: u, secret };
  }

  async rotateWebhookSecret(merchantId: number) {
    await this.merchantRow(merchantId);
    const secret = newWebhookSecret();
    await this.ds.query(`UPDATE merchants SET webhook_secret = $2, updated_at = now() WHERE id = $1`, [merchantId, secret]);
    return { secret };
  }

  async webhookEvents(merchantId: number, limit = 50) {
    const rows = await this.ds.query(
      `SELECT e.id, e.event, e.status, e.attempts, e.last_status, e.last_error, e.created_at, e.sent_at, e.next_at,
              o.order_number
         FROM merchant_webhook_events e LEFT JOIN orders o ON o.id = e.order_id
        WHERE e.merchant_id = $1 ORDER BY e.id DESC LIMIT $2`, [merchantId, Math.min(200, Math.max(1, limit))]);
    return rows.map((e: any) => ({
      id: Number(e.id), event: e.event, status: e.status, attempts: e.attempts, lastStatus: e.last_status,
      lastError: e.last_error, createdAt: e.created_at, sentAt: e.sent_at,
      nextAt: e.status === 'pending' ? e.next_at : null, orderNumber: e.order_number ?? null,
    }));
  }

  /* ═══════════════════════════ deliveries ═══════════════════════════ */

  private async activeMerchant(ctx: MerchantCtx) {
    const m = await this.merchantRow(ctx.id);
    if (m.status === 'paused') throw new ForbiddenException('Your account is paused, so new deliveries cannot be booked. Contact Bites Theory.');
    if (m.status !== 'active') throw new ForbiddenException('This merchant account is blocked. Contact Bites Theory.');
    return m;
  }

  /** Pickup for a booking: the merchant's kitchen, or one given on the request. */
  private static pickupOf(m: any, p: any) {
    if (!p) {
      return {
        name: m.name, address: [m.pickup_address, m.pickup_landmark].filter(Boolean).join(' · '),
        lat: Number(m.pickup_lat), lng: Number(m.pickup_lng), phone: m.pickup_phone || m.phone,
      };
    }
    const address = cleanText(p.address, 300);
    if (address.length < 5) throw new BadRequestException('pickup.address is required when you send a pickup.');
    if (!validLatLng(p.lat, p.lng)) throw new BadRequestException('pickup.lat and pickup.lng must be a point in India.');
    const phone = p.phone ? normPhone10(p.phone) : null;
    if (p.phone && !phone) throw new BadRequestException('pickup.phone must be a 10-digit mobile number.');
    return {
      name: cleanText(p.name, 120) || m.name, address, lat: Number(p.lat), lng: Number(p.lng),
      phone: phone || m.pickup_phone || m.phone,
    };
  }

  private static dropPoint(d: any) {
    if (!d || typeof d !== 'object') throw new BadRequestException('drop is required: name, phone, address, lat, lng.');
    if (!validLatLng(d.lat, d.lng)) throw new BadRequestException('drop.lat and drop.lng must be the customer\'s map pin.');
    return { lat: Number(d.lat), lng: Number(d.lng) };
  }

  /** Pickup → drop by road (Google two-wheeler route, else straight line × ROAD_FACTOR). */
  private async roadKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): Promise<number> {
    return this.road ? (await this.road.between(a, b)).km : estimateRoadKm(a, b);
  }

  async quote(ctx: MerchantCtx, b: any) {
    const m = await this.merchantRow(ctx.id);
    const pickup = MerchantsService.pickupOf(m, b?.pickup);
    const drop = MerchantsService.dropPoint(b?.drop);
    const cod = Math.max(0, Number(b?.codAmount) || 0);
    const q = quoteFee(MerchantsService.rate(m), await this.roadKm(pickup, drop), cod);
    const [{ n }] = await this.ds.query(
      `SELECT COUNT(*)::int AS n FROM delivery_partners WHERE is_active = true AND shift_status = 'online'`);
    return { ...q, message: q.deliverable ? null : REASON_TEXT[q.reason], ridersOnline: n, currency: 'INR' };
  }

  async createDelivery(ctx: MerchantCtx, b: any, idemKeyRaw?: string, via: 'api' | 'dashboard' = 'api') {
    const idemKey = idemKeyRaw ? cleanText(idemKeyRaw, 80) : null;
    if (idemKeyRaw && !/^[A-Za-z0-9._:-]{8,80}$/.test(idemKeyRaw)) {
      throw new BadRequestException('Idempotency-Key must be 8–80 letters, numbers, dots, dashes, colons or underscores.');
    }
    if (idemKey) {
      const [prev] = await this.ds.query(
        `SELECT id FROM orders WHERE merchant_id = $1 AND idempotency_key = $2`, [ctx.id, idemKey]);
      if (prev) return { ...(await this.delivery(ctx, Number(prev.id))), replayed: true };
    }
    const m = await this.activeMerchant(ctx);
    const test = ctx.mode === 'test';

    const pickup = MerchantsService.pickupOf(m, b?.pickup);
    const dropPt = MerchantsService.dropPoint(b?.drop);
    const d = b.drop;
    const dropName = cleanText(d.name, 80);
    if (dropName.length < 2) throw new BadRequestException('drop.name is the customer\'s name.');
    const dropPhone = normPhone10(d.phone);
    if (!dropPhone) throw new BadRequestException('drop.phone must be the customer\'s 10-digit mobile number.');
    const dropAddress = cleanText(d.address, 300);
    if (dropAddress.length < 5) throw new BadRequestException('drop.address is the customer\'s full address.');
    const landmark = cleanText(d.landmark, 160);
    const instructions = cleanText(d.instructions, 200);

    const ref = b?.merchantRef != null ? cleanText(b.merchantRef, 64) : '';
    if (ref && !/^[A-Za-z0-9._\-#/]+$/.test(ref)) throw new BadRequestException('merchantRef may use letters, numbers and . _ - # / only.');
    const note = cleanText(b?.note, 200);
    const codAmount = Math.round(Math.max(0, Number(b?.codAmount) || 0) * 100) / 100;
    if (!Number.isFinite(codAmount)) throw new BadRequestException('codAmount must be a number of rupees.');
    const readyIn = b?.ready === true ? 0 : b?.readyInMin != null ? Number(b.readyInMin) : Number(m.default_prep_min);
    if (!Number.isFinite(readyIn) || readyIn < 0 || readyIn > 120) throw new BadRequestException('readyInMin must be 0–120.');
    const ready = readyIn === 0; // packed now: riders see "food ready
    const requireOtp = typeof b?.requireOtp === 'boolean' ? b.requireOtp : !!m.require_otp;

    const km = await this.roadKm(pickup, dropPt);
    const q = quoteFee(MerchantsService.rate(m), km, codAmount);
    if (!q.deliverable) {
      throw new BadRequestException({ statusCode: 400, error: 'Bad Request', reason: q.reason, message: REASON_TEXT[q.reason] });
    }

    const orderNumber = 'BM' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(1).toString('hex').toUpperCase();
    const otp = requireOtp ? String(crypto.randomInt(1000, 10000)) : null;
    const status = ready ? 'food_ready' : 'preparing_food';
    const instr = [landmark && `Landmark: ${landmark}`, instructions].filter(Boolean).join(' · ') || null;

    let id: number;
    try {
      id = await this.ds.transaction(async (mgr) => {
        const [o] = await mgr.query(
          `INSERT INTO orders
             (order_number, user_id, merchant_id, subtotal, discount, delivery_charge, tax, total, status,
              delivery_lat, delivery_lng, delivery_address, distance_km, delivery_otp, delivery_instructions,
              accepted_at, prep_estimate_min, ready_at, fulfillment, delivery_provider,
              merchant_ref, merchant_fee, merchant_cod_fee, pickup_name, pickup_address, pickup_lat, pickup_lng,
              pickup_phone, drop_name, drop_phone, parcel_note, track_token, idempotency_key, is_test)
           VALUES ($1, NULL, $2, $3, 0, 0, 0, $3, $4,
                   $5, $6, $7, $8, $9, $10,
                   now(), $11, CASE WHEN $12 THEN now() ELSE NULL END, 'delivery', $13,
                   $14, $15, $16, $17, $18, $19, $20,
                   $21, $22, $23, $24, $25, $26, $27)
           RETURNING id`,
          [orderNumber, ctx.id, codAmount, status,
           dropPt.lat, dropPt.lng, dropAddress, q.distanceKm, otp, instr,
           Math.round(readyIn), ready, test ? 'test' : 'in_house',
           ref || null, q.deliveryFee, q.codFee, pickup.name, pickup.address, pickup.lat, pickup.lng,
           pickup.phone, dropName, dropPhone, note || null, newTrackToken(), idemKey, test]);
        const oid = Number(o.id);
        await mgr.query(
          `INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)`,
          [oid, status, `Booked by ${m.name} (${via}${test ? ', test' : ''})`]);
        if (codAmount > 0) {
          await mgr.query(
            `INSERT INTO payments (order_id, method, amount, status, created_at) VALUES ($1, 'cod', $2, 'pending', now())`,
            [oid, codAmount]);
        }
        return oid;
      });
    } catch (e: any) {
      if (e?.code === '23505' && idemKey) {
        const [prev] = await this.ds.query(
          `SELECT id FROM orders WHERE merchant_id = $1 AND idempotency_key = $2`, [ctx.id, idemKey]);
        if (prev) return { ...(await this.delivery(ctx, Number(prev.id))), replayed: true };
      }
      throw e;
    }
    await queueMerchantEvent(this.ds, id, 'delivery.created');
    return { ...(await this.delivery(ctx, id)), replayed: false };
  }

  private static SELECT = `
    SELECT o.*, dp.name AS rider_name, dp.mobile AS rider_phone, m.name AS merchant_name, m.gst_pct,
           (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.order_id = o.id AND p.status = 'paid') AS cod_paid,
           (SELECT h.note FROM order_status_history h WHERE h.order_id = o.id AND h.status = 'cancelled'
             ORDER BY h.id DESC LIMIT 1) AS cancel_note
      FROM orders o
      JOIN merchants m ON m.id = o.merchant_id
      LEFT JOIN delivery_partners dp ON dp.id = o.delivery_partner_id`;

  static deliveryView(o: any) {
    const status = apiStatus(o);
    const live = !['delivered', 'cancelled'].includes(o.status);
    const fee = (Number(o.merchant_fee) || 0) * (o.status === 'cancelled' ? 0 : 1)
      + (o.status === 'delivered' ? Number(o.merchant_cod_fee) || 0 : 0)
      + (o.status === 'cancelled' ? Number(o.merchant_cancel_fee) || 0 : 0);
    const gst = Math.round(fee * Number(o.gst_pct || 0)) / 100;
    return {
      id: Number(o.id),
      orderNumber: o.order_number,
      merchantRef: o.merchant_ref ?? null,
      merchantId: Number(o.merchant_id),
      merchantName: o.merchant_name,
      status,
      statusText: STATUS_TEXT[status],
      test: !!o.is_test,
      ready: !!o.ready_at || ['food_ready', 'assigned_to_delivery', 'out_for_delivery', 'arriving_soon', 'delivered'].includes(o.status),
      createdAt: o.placed_at,
      readyAt: o.ready_at ?? null,
      riderAtPickupAt: o.rider_at_store_at ?? null,
      pickedUpAt: o.picked_up_at ?? null,
      deliveredAt: o.delivered_at ?? null,
      cancelledAt: o.cancelled_at ?? null,
      cancelReason: o.status === 'cancelled' ? o.cancel_note ?? null : null,
      pickup: {
        name: o.pickup_name, address: o.pickup_address,
        lat: num(o.pickup_lat), lng: num(o.pickup_lng), phone: o.pickup_phone ?? null,
      },
      drop: {
        name: o.drop_name, phone: o.drop_phone, address: o.delivery_address,
        instructions: o.delivery_instructions ?? null, lat: num(o.delivery_lat), lng: num(o.delivery_lng),
      },
      note: o.parcel_note ?? null,
      distanceKm: num(o.distance_km),
      codAmount: Number(o.total) || 0,
      codCollected: Number(o.cod_paid) || 0,
      fees: {
        delivery: Number(o.merchant_fee) || 0,
        cod: Number(o.merchant_cod_fee) || 0,
        cancel: Number(o.merchant_cancel_fee) || 0,
        charged: Math.round(fee * 100) / 100,
        gst,
        total: Math.round((fee + gst) * 100) / 100,
      },
      /* the rider's phone only while the delivery is moving */
      rider: o.delivery_partner_id && o.rider_name
        ? { name: String(o.rider_name).split(' ')[0], phone: live ? o.rider_phone ?? null : null }
        : null,
      otp: live ? o.delivery_otp ?? null : null,
      trackingUrl: trackingUrl(o.track_token),
      issue: live ? o.delivery_issue_note ?? null : null,
      settled: o.merchant_settlement_id != null,
    };
  }

  /** One delivery, only if it is this merchant's. */
  async delivery(ctx: MerchantCtx | null, id: number) {
    const rows = await this.ds.query(
      `${MerchantsService.SELECT} WHERE o.id = $1 ${ctx ? 'AND o.merchant_id = $2' : 'AND o.merchant_id IS NOT NULL'}`,
      ctx ? [id, ctx.id] : [id]);
    if (!rows[0]) throw new NotFoundException('Delivery not found');
    return MerchantsService.deliveryView(rows[0]);
  }

  async deliveryByRef(ctx: MerchantCtx, ref: string) {
    const [row] = await this.ds.query(
      `${MerchantsService.SELECT} WHERE o.merchant_id = $1 AND o.merchant_ref = $2 AND o.is_test = $3
        ORDER BY o.id DESC LIMIT 1`, [ctx.id, cleanText(ref, 64), ctx.mode === 'test']);
    if (!row) throw new NotFoundException('No delivery with that merchantRef');
    return MerchantsService.deliveryView(row);
  }

  async deliveries(
    merchantId: number | null,
    f: { state?: string; from?: string; to?: string; q?: string; before?: string; limit?: string; test?: boolean },
  ) {
    const conds: string[] = [];
    const params: unknown[] = [];
    /* `?` in sql = this value (may appear more than once) */
    const add = (sql: string, v: unknown) => { params.push(v); conds.push(sql.split('?').join(`$${params.length}`)); };
    if (merchantId != null) add('o.merchant_id = ?', merchantId);
    else conds.push('o.merchant_id IS NOT NULL');
    add('o.is_test = ?', !!f.test);
    if (f.state === 'active') conds.push(`o.status IN ${ACTIVE}`);
    else if (f.state === 'delivered' || f.state === 'cancelled') add('o.status = ?', f.state);
    if (f.from && f.to) {
      try {
        const [a, z] = istRange(f.from, f.to);
        add('o.placed_at >= ?', a); add('o.placed_at < ?', z);
      } catch (e: any) { throw new BadRequestException(e.message); }
    }
    if (f.q) {
      const q = cleanText(f.q, 64);
      add('(o.order_number ILIKE ? OR o.merchant_ref ILIKE ? OR o.drop_phone LIKE ? OR o.drop_name ILIKE ?)',
        `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    }
    if (f.before && Number(f.before) > 0) add('o.id < ?', Number(f.before));
    const limit = Math.min(100, Math.max(1, Number(f.limit) || 30));
    const rows = await this.ds.query(
      `${MerchantsService.SELECT} WHERE ${conds.join(' AND ')} ORDER BY o.id DESC LIMIT ${limit + 1}`, params);
    const items = rows.slice(0, limit).map((o: any) => MerchantsService.deliveryView(o));
    return { items, nextBefore: rows.length > limit ? items[items.length - 1].id : null };
  }

  /** The admin board: every partner parcel still moving, with who is ringing. */
  async live() {
    const rows = await this.ds.query(
      `${MerchantsService.SELECT} WHERE o.merchant_id IS NOT NULL AND NOT o.is_test AND o.status IN ${ACTIVE}
        ORDER BY o.id`);
    return rows.map((o: any) => ({
      ...MerchantsService.deliveryView(o),
      riderId: o.delivery_partner_id ? Number(o.delivery_partner_id) : null,
      tripId: o.trip_id ? Number(o.trip_id) : null,
      offerStartedAt: o.offer_started_at ?? null,
      internalStatus: o.status,
    }));
  }

  async markReady(ctx: MerchantCtx, id: number) {
    const [o] = await this.ds.query(
      `SELECT id, status, is_test FROM orders WHERE id = $1 AND merchant_id = $2`, [id, ctx.id]);
    if (!o) throw new NotFoundException('Delivery not found');
    if (['order_received', 'order_confirmed', 'preparing_food'].includes(o.status)) {
      if (o.is_test) {
        await this.ds.query(`UPDATE orders SET status = 'food_ready', ready_at = now() WHERE id = $1`, [id]);
        await this.ds.query(`INSERT INTO order_status_history (order_id, status, note) VALUES ($1, 'food_ready', 'Parcel ready (test)')`, [id]);
      } else {
        if (o.status !== 'preparing_food') {
          await this.orders.updateStatus(id, { status: 'preparing_food' } as any, false, true);
        }
        await this.orders.updateStatus(id, { status: 'food_ready', note: 'Parcel ready (kitchen)' } as any, false, true);
      }
    }
    return this.delivery(ctx, id);
  }

  /**
   * Cancel before pickup. A rider already on the way → the merchant's cancel
   * fee; a rider already waiting at the kitchen → the rider gets the base fare.
   */
  async cancel(ctx: MerchantCtx | null, id: number, reasonRaw: unknown, opts: { waiveFee?: boolean; by: string }) {
    const [o] = await this.ds.query(
      `SELECT o.id, o.status, o.is_test, o.merchant_id, o.delivery_partner_id, o.rider_at_store_at, m.cancel_fee
         FROM orders o JOIN merchants m ON m.id = o.merchant_id
        WHERE o.id = $1 ${ctx ? 'AND o.merchant_id = $2' : ''}`, ctx ? [id, ctx.id] : [id]);
    if (!o) throw new NotFoundException('Delivery not found');
    if (o.status === 'cancelled') return this.delivery(ctx, id);
    if (!CANCELLABLE.includes(o.status)) {
      throw new BadRequestException(o.status === 'delivered'
        ? 'This delivery is already delivered.'
        : 'The rider already has the parcel, so it cannot be cancelled here. Call Bites Theory support.');
    }
    const reason = cleanText(reasonRaw, 150) || 'No reason given';
    const note = `Cancelled by ${opts.by}: ${reason}`.slice(0, 200);
    if (o.is_test) {
      await this.ds.query(`UPDATE orders SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [id]);
      await this.ds.query(`INSERT INTO order_status_history (order_id, status, note) VALUES ($1, 'cancelled', $2)`, [id, note]);
      await queueMerchantEvent(this.ds, id, 'delivery.cancelled');
      return this.delivery(ctx, id);
    }
    const riderId = o.delivery_partner_id ? Number(o.delivery_partner_id) : null;
    await this.orders.updateStatus(id, { status: 'cancelled', note } as any, true);
    const fee = riderId && !opts.waiveFee ? Number(o.cancel_fee) || 0 : 0;
    await this.ds.query(`UPDATE orders SET merchant_cancel_fee = $2 WHERE id = $1`, [id, fee]);
    if (riderId && o.rider_at_store_at) {
      const cfg = await this.settings.get();
      const base = Number(cfg.riderBaseFare) || 0;
      if (base > 0) {
        await this.ds.query(
          `INSERT INTO rider_earnings (delivery_partner_id, order_id, base_fare, distance_pay, tip, total)
           VALUES ($1, $2, $3, 0, 0, $3) ON CONFLICT (order_id) DO NOTHING`, [riderId, id, base]);
      }
    }
    return this.delivery(ctx, id);
  }

  /** Test mode only: move a test delivery one step, so an integration can see every webhook. */
  async simulate(ctx: MerchantCtx, id: number) {
    const [o] = await this.ds.query(
      `SELECT id, status, is_test, rider_at_store_at, rider_at_customer_at FROM orders WHERE id = $1 AND merchant_id = $2`,
      [id, ctx.id]);
    if (!o) throw new NotFoundException('Delivery not found');
    if (!o.is_test) throw new ForbiddenException('Only test deliveries (made with a test key) can be simulated.');
    const step = async (set: string, status: string, event: string, note: string) => {
      await this.ds.query(`UPDATE orders SET ${set} WHERE id = $1`, [id]);
      await this.ds.query(`INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)`, [id, status, `${note} (test)`]);
      await queueMerchantEvent(this.ds, id, event);
    };
    switch (o.status) {
      case 'order_received': case 'order_confirmed': case 'preparing_food': case 'food_ready':
        await step(`status = 'assigned_to_delivery', ready_at = COALESCE(ready_at, now())`, 'assigned_to_delivery', 'delivery.rider_assigned', 'Rider assigned'); break;
      case 'assigned_to_delivery':
        if (!o.rider_at_store_at) await step(`rider_at_store_at = now()`, 'assigned_to_delivery', 'delivery.at_pickup', 'Rider at pickup');
        else await step(`status = 'out_for_delivery', picked_up_at = now()`, 'out_for_delivery', 'delivery.picked_up', 'Picked up');
        break;
      case 'out_for_delivery':
        await step(`status = 'arriving_soon'`, 'arriving_soon', 'delivery.arriving', 'Arriving'); break;
      case 'arriving_soon':
        if (!o.rider_at_customer_at) await step(`rider_at_customer_at = now()`, 'arriving_soon', 'delivery.at_drop', 'Rider at the customer');
        else {
          await step(`status = 'delivered', delivered_at = now()`, 'delivered', 'delivery.delivered', 'Delivered');
          await this.ds.query(`UPDATE payments SET status = 'paid' WHERE order_id = $1 AND status = 'pending'`, [id]);
        }
        break;
      default:
        throw new BadRequestException(`This test delivery is already ${o.status}.`);
    }
    return this.delivery(ctx, id);
  }

  /* ═══════════════════════════ money ═══════════════════════════ */

  private async statementRows(merchantId: number, where: string, params: unknown[]) {
    return this.ds.query(
      `SELECT o.id, o.order_number, o.merchant_ref, o.status, o.placed_at, o.delivered_at, o.cancelled_at,
              o.distance_km, o.drop_name, o.merchant_settlement_id,
              COALESCE(o.merchant_fee, 0) AS fee, COALESCE(o.merchant_cod_fee, 0) AS cod_fee,
              COALESCE(o.merchant_cancel_fee, 0) AS cancel_fee, o.total AS cod_amount,
              (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.order_id = o.id AND p.status = 'paid') AS cod_collected
         FROM orders o
        WHERE o.merchant_id = $1 AND NOT o.is_test AND o.status IN ('delivered', 'cancelled') AND ${where}
        ORDER BY COALESCE(o.delivered_at, o.cancelled_at), o.id`, [merchantId, ...params]);
  }

  private static lines(rows: any[]) {
    return rows.map((r) => ({
      id: Number(r.id), orderNumber: r.order_number, merchantRef: r.merchant_ref ?? null, status: r.status,
      at: r.delivered_at || r.cancelled_at, distanceKm: num(r.distance_km), customer: r.drop_name ?? null,
      fee: r.status === 'delivered' ? Number(r.fee) : 0,
      codFee: r.status === 'delivered' ? Number(r.cod_fee) : 0,
      cancelFee: r.status === 'cancelled' ? Number(r.cancel_fee) : 0,
      codCollected: Number(r.cod_collected) || 0,
      settlementId: r.merchant_settlement_id != null ? Number(r.merchant_settlement_id) : null,
    }));
  }

  /** Fees and cash for finished deliveries in an India-date range. */
  async statement(merchantId: number, from?: string, to?: string) {
    const m = await this.merchantRow(merchantId);
    const f = from || istToday().slice(0, 8) + '01';
    const t = to || istToday();
    let range: [Date, Date];
    try { range = istRange(f, t); } catch (e: any) { throw new BadRequestException(e.message); }
    const rows = MerchantsService.lines(await this.statementRows(merchantId,
      `COALESCE(o.delivered_at, o.cancelled_at) >= $2 AND COALESCE(o.delivered_at, o.cancelled_at) < $3`, range));
    const totals = statementTotals(rows.map((r) => ({
      status: r.status, fee: r.fee, codFee: r.codFee, cancelFee: r.cancelFee, codCollected: r.codCollected,
    })), Number(m.gst_pct));
    const unsettledRows = MerchantsService.lines(await this.statementRows(merchantId, `o.merchant_settlement_id IS NULL`, []));
    const unsettled = statementTotals(unsettledRows.map((r) => ({
      status: r.status, fee: r.fee, codFee: r.codFee, cancelFee: r.cancelFee, codCollected: r.codCollected,
    })), Number(m.gst_pct));
    return { merchant: { id: Number(m.id), name: m.name, gstin: m.gstin ?? null }, from: f, to: t, totals, lines: rows, unsettled };
  }

  /**
   * Close everything finished up to `upTo` (India date): one settlement row,
   * every included delivery stamped with it. The merchant row is locked so two
   * admins can never settle the same delivery twice.
   */
  async settle(merchantId: number, b: { upTo?: string; utr?: string; note?: string }, actor: Actor) {
    const upTo = b?.upTo || istToday();
    let end: Date;
    try { end = istRange(upTo, upTo)[1]; } catch (e: any) { throw new BadRequestException(e.message); }
    const utr = cleanText(b?.utr, 40) || null;
    const note = cleanText(b?.note, 200) || null;
    return this.ds.transaction(async (mgr) => {
      const [m] = await mgr.query(`SELECT * FROM merchants WHERE id = $1 FOR UPDATE`, [merchantId]);
      if (!m) throw new NotFoundException('Merchant not found');
      const rows = await mgr.query(
        `SELECT o.id, o.status, COALESCE(o.merchant_fee, 0) AS fee, COALESCE(o.merchant_cod_fee, 0) AS cod_fee,
                COALESCE(o.merchant_cancel_fee, 0) AS cancel_fee,
                (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.order_id = o.id AND p.status = 'paid') AS cod_collected
           FROM orders o
          WHERE o.merchant_id = $1 AND NOT o.is_test AND o.status IN ('delivered', 'cancelled')
            AND o.merchant_settlement_id IS NULL AND COALESCE(o.delivered_at, o.cancelled_at) < $2
          FOR UPDATE OF o`, [merchantId, end]);
      if (!rows.length) throw new BadRequestException('Nothing to settle up to that date.');
      const t = statementTotals(rows.map((r: any) => ({
        status: r.status, fee: Number(r.fee), codFee: Number(r.cod_fee), cancelFee: Number(r.cancel_fee),
        codCollected: Number(r.cod_collected),
      })), Number(m.gst_pct));
      const [s] = await mgr.query(
        `INSERT INTO merchant_settlements (merchant_id, period_to, deliveries, fees, gst, cod_collected, net, utr, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [merchantId, upTo, t.deliveries + t.cancelled, t.fees, t.gst, t.codCollected, t.net, utr, note, actor.name.slice(0, 120)]);
      await mgr.query(`UPDATE orders SET merchant_settlement_id = $1 WHERE id = ANY($2)`,
        [s.id, rows.map((r: any) => Number(r.id))]);
      return MerchantsService.settlementView(s);
    });
  }

  static settlementView(s: any) {
    return {
      id: Number(s.id), periodTo: s.period_to instanceof Date
        ? `${s.period_to.getFullYear()}-${String(s.period_to.getMonth() + 1).padStart(2, '0')}-${String(s.period_to.getDate()).padStart(2, '0')}`
        : String(s.period_to).slice(0, 10),
      deliveries: Number(s.deliveries), fees: Number(s.fees), gst: Number(s.gst), codCollected: Number(s.cod_collected),
      net: Number(s.net), utr: s.utr ?? null, note: s.note ?? null, createdBy: s.created_by ?? null, createdAt: s.created_at,
    };
  }

  async settlements(merchantId: number) {
    const rows = await this.ds.query(
      `SELECT * FROM merchant_settlements WHERE merchant_id = $1 ORDER BY id DESC LIMIT 100`, [merchantId]);
    return rows.map((s: any) => MerchantsService.settlementView(s));
  }

  /* ═══════════════════════════ public tracking ═══════════════════════════ */

  /** The customer's link: status, the rider on the map, the hand-over code. */
  async track(token: string) {
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(String(token || ''))) throw new NotFoundException('Tracking link not found');
    const [o] = await this.ds.query(
      `SELECT o.*, m.name AS merchant_name, m.phone AS merchant_phone, dp.name AS rider_name, dp.mobile AS rider_phone,
              dp.current_lat, dp.current_lng, dp.location_updated_at
         FROM orders o JOIN merchants m ON m.id = o.merchant_id
         LEFT JOIN delivery_partners dp ON dp.id = o.delivery_partner_id
        WHERE o.track_token = $1`, [token]);
    if (!o) throw new NotFoundException('Tracking link not found');
    const status = apiStatus(o);
    const live = !['delivered', 'cancelled'].includes(o.status);
    const moving = ['out_for_delivery', 'arriving_soon'].includes(o.status);
    const fresh = o.location_updated_at && Date.now() - new Date(o.location_updated_at).getTime() < 10 * 60_000;
    const riderPos = moving && fresh && o.current_lat != null
      ? { lat: Number(o.current_lat), lng: Number(o.current_lng) } : null;
    let etaMin: number | null = null;
    if (moving && riderPos && o.delivery_lat != null) {
      const km = haversineKm(riderPos.lat, riderPos.lng, Number(o.delivery_lat), Number(o.delivery_lng));
      etaMin = Math.max(1, Math.round((km * roadFactor() / 20) * 60));
    }
    const owed = Number(o.total) > 0
      ? (await this.ds.query(`SELECT 1 FROM payments WHERE order_id = $1 AND method = 'cod' AND status = 'pending' LIMIT 1`, [o.id])).length
        ? Number(o.total) : 0
      : 0;
    return {
      merchantName: o.merchant_name,
      merchantPhone: live ? o.pickup_phone || o.merchant_phone : null,
      orderNumber: o.order_number,
      merchantRef: o.merchant_ref ?? null,
      status,
      statusText: STATUS_TEXT[status],
      test: !!o.is_test,
      steps: [
        { key: 'booked', label: 'Order booked', at: o.placed_at },
        { key: 'rider', label: 'Rider assigned', at: o.delivery_partner_id || o.picked_up_at ? (o.rider_accepted_at || o.placed_at) : null },
        { key: 'picked', label: 'Picked up', at: o.picked_up_at ?? null },
        { key: 'delivered', label: o.status === 'cancelled' ? 'Cancelled' : 'Delivered', at: o.delivered_at || o.cancelled_at || null },
      ],
      rider: live && o.rider_name ? { name: String(o.rider_name).split(' ')[0], phone: o.rider_phone ?? null } : null,
      riderPos,
      etaMin,
      pickup: { name: o.pickup_name, lat: num(o.pickup_lat), lng: num(o.pickup_lng) },
      drop: { address: o.delivery_address, lat: num(o.delivery_lat), lng: num(o.delivery_lng) },
      otp: live ? o.delivery_otp ?? null : null,
      cashToPay: live ? owed : 0,
      updatedAt: new Date().toISOString(),
    };
  }
}
