import {
  BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { riderBalance, riderBalances } from './balance';
import { RazorpayClient } from './razorpayx.client';
import {
  PayConfig, autoRunDue, contactName, exposure, handoverCode, istDate, istWeekStart, nextRunAt,
  owedToRider, planSettlement, validVpa,
} from './settle.algo';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw SQL rows */

const money = (n: number) => Math.round(n * 100) / 100;
/** TypeORM returns [rows, count] for UPDATE … RETURNING on Postgres, rows for SELECT/INSERT. */
const updated = (res: any): any[] => (Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res);

function cashCap(): number {
  const n = Number(process.env.RIDER_CASH_CAP);
  return Number.isFinite(n) && n > 0 ? n : 3000;
}

/** RazorpayX payout status → ours (rejected counts as failed: no money moved). */
function mapStatus(s: string): string {
  const v = String(s || '').toLowerCase();
  if (v === 'rejected') return 'failed';
  return ['queued', 'pending', 'processing', 'processed', 'failed', 'reversed', 'cancelled'].includes(v) ? v : 'processing';
}

/**
 * Daily rider pay and cash handling.
 *
 * Daily run (automatic at the configured IST time, or "Send all"):
 *   for each rider: lock their row → recompute balance → net COD cash against
 *   pay (recorded as a payout with cash_adjusted + a 'netting' deposit) →
 *   insert a 'processing' RazorpayX payout row (counts as paid at once, so a
 *   second run in the same lock sees nothing due) → commit → call RazorpayX
 *   with an idempotency key tied to that row.
 * Webhooks and a poller move rows to processed / failed / reversed; a failed
 * or reversed payout stops counting as paid, so the money is owed again.
 *
 * Cash in: UPI from the rider app (Razorpay order + signature + webhook), or a
 * 6-digit code the cashier enters at the counter with the amount counted.
 */
@Injectable()
export class RiderPayService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('RiderPay');
  readonly rzp = new RazorpayClient();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  onModuleInit() {
    if (process.env.RIDER_PAY_TICKER === 'off') return;
    this.timer = setInterval(() => { void this.tick(); }, 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /* ── config ─────────────────────────────────────────────────────────── */

  async config(): Promise<PayConfig & { startAt: string }> {
    const [c] = await this.ds.query(`SELECT * FROM rider_pay_config WHERE id = 1`);
    return {
      mode: (c?.mode || 'approve') as PayConfig['mode'],
      runAtMin: Number(c?.run_at_min ?? 360),
      minPayout: Number(c?.min_payout ?? 50),
      maxAuto: Number(c?.max_auto ?? 3000),
      netting: c?.netting !== false,
      startAt: c?.start_at ? new Date(c.start_at).toISOString() : new Date().toISOString(),
    };
  }

  async setConfig(d: Partial<{ mode: string; runAtMin: number; minPayout: number; maxAuto: number; netting: boolean; startAt: string }>) {
    const cur = await this.config();
    const mode = d.mode ?? cur.mode;
    if (!['off', 'approve', 'auto'].includes(mode)) throw new BadRequestException('Mode must be off, approve or auto.');
    const runAtMin = d.runAtMin ?? cur.runAtMin;
    if (!Number.isInteger(Number(runAtMin)) || runAtMin < 0 || runAtMin > 1439) throw new BadRequestException('Pick a run time within the day.');
    const minPayout = Number(d.minPayout ?? cur.minPayout);
    const maxAuto = Number(d.maxAuto ?? cur.maxAuto);
    if (!(minPayout >= 1) || minPayout > 1000) throw new BadRequestException('Minimum payout must be ₹1–₹1,000.');
    if (!(maxAuto >= minPayout) || maxAuto > 100000) throw new BadRequestException('Daily limit must be above the minimum and at most ₹1,00,000.');
    if (mode === 'auto' && !this.rzp.payoutsReady) {
      throw new BadRequestException('Connect RazorpayX first (RAZORPAYX_ACCOUNT_NUMBER and keys on the server).');
    }
    let startAt = cur.startAt;
    if (d.startAt) {
      const t = Date.parse(d.startAt);
      if (!Number.isFinite(t) || t > Date.now()) throw new BadRequestException('Start date must be in the past.');
      startAt = new Date(t).toISOString();
    }
    await this.ds.query(
      `UPDATE rider_pay_config SET mode=$1, run_at_min=$2, min_payout=$3, max_auto=$4, netting=$5, start_at=$6, updated_at=now() WHERE id=1`,
      [mode, runAtMin, minPayout, maxAuto, d.netting ?? cur.netting, startAt]);
    return this.config();
  }

  /* ── rider wallet ───────────────────────────────────────────────────── */

  async me(riderId: number) {
    const [cfg, b, [rider]] = await Promise.all([
      this.config(), riderBalance(this.ds, riderId),
      this.ds.query(
        `SELECT name, payout_vpa, payout_name, payout_vpa_pending, payout_name_pending, payout_vpa_requested_at
           FROM delivery_partners WHERE id = $1`, [riderId]),
    ]);
    if (!rider) throw new NotFoundException('Rider not found');
    const plan = planSettlement(b, cfg, !!rider.payout_vpa, this.rzp.payoutsReady);
    const payouts = await this.ds.query(
      `SELECT id, settle_date AS "date", amount::float AS amount, cash_adjusted::float AS "cashAdjusted",
              provider, status, utr, failure, vpa, method, created_at AS "createdAt"
         FROM rider_payouts WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 20`, [riderId]);
    const deposits = await this.ds.query(
      `SELECT amount::float AS amount, via, note, created_at AS "createdAt"
         FROM rider_cash_deposits WHERE delivery_partner_id = $1 ORDER BY created_at DESC LIMIT 20`, [riderId]);
    const [handover] = await this.ds.query(
      `SELECT id, code, amount_claimed::float AS amount, amount_received::float AS received, status,
              expires_at AS "expiresAt", received_at AS "receivedAt", received_by AS "receivedBy",
              (SELECT name FROM outlets WHERE id = h.outlet_id) AS outlet
         FROM rider_cash_handovers h
        WHERE rider_id = $1 AND (status = 'open' AND expires_at > now()
              OR status = 'received' AND received_at > now() - interval '15 minutes')
        ORDER BY created_at DESC LIMIT 1`, [riderId]).catch(() => []);
    const cap = cashCap();
    return {
      balance: { ...b, exposure: exposure(b.cash, b.due), owed: owedToRider(b.cash, b.due) },
      cashCap: cap,
      next: {
        ...plan,
        mode: cfg.mode,
        at: cfg.mode === 'off' ? null : nextRunAt(new Date(), cfg.runAtMin).toISOString(),
        minPayout: cfg.minPayout,
      },
      vpa: {
        current: rider.payout_vpa, name: rider.payout_name,
        pending: rider.payout_vpa_pending, pendingName: rider.payout_name_pending,
      },
      payouts, deposits,
      handover: handover || null,
      upi: { ready: this.rzp.gatewayReady, keyId: this.rzp.publicKeyId },
      payoutsReady: this.rzp.payoutsReady,
    };
  }

  /** Rider asks to be paid to this UPI ID. Waits for admin approval. */
  async requestVpa(riderId: number, vpa: string, name: string) {
    const v = String(vpa || '').trim();
    if (!validVpa(v)) throw new BadRequestException('Enter a valid UPI ID, like 9876543210@ybl or name@okaxis.');
    const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (n.length < 3) throw new BadRequestException('Enter the name on your bank account.');
    await this.ds.query(
      `UPDATE delivery_partners SET payout_vpa_pending = $2, payout_name_pending = $3, payout_vpa_requested_at = now()
        WHERE id = $1`, [riderId, v, n]);
    return { ok: true, pending: v };
  }

  /* ── admin: UPI IDs ─────────────────────────────────────────────────── */

  async vpaRequests() {
    return this.ds.query(
      `SELECT id, name, mobile, payout_vpa AS current, payout_name AS "currentName",
              payout_vpa_pending AS pending, payout_name_pending AS "pendingName",
              payout_vpa_requested_at AS "requestedAt"
         FROM delivery_partners WHERE payout_vpa_pending IS NOT NULL ORDER BY payout_vpa_requested_at`);
  }

  async decideVpa(riderId: number, action: 'approve' | 'reject' | 'set', vpa?: string, name?: string) {
    if (action === 'set') {
      const v = String(vpa || '').trim();
      if (!validVpa(v)) throw new BadRequestException('Enter a valid UPI ID.');
      await this.ds.query(
        `UPDATE delivery_partners SET payout_vpa = $2, payout_name = $3,
                payout_vpa_pending = NULL, payout_name_pending = NULL WHERE id = $1`,
        [riderId, v, String(name || '').trim().slice(0, 60) || null]);
    } else if (action === 'approve') {
      const r = updated(await this.ds.query(
        `UPDATE delivery_partners SET payout_vpa = payout_vpa_pending, payout_name = payout_name_pending,
                payout_vpa_pending = NULL, payout_name_pending = NULL
          WHERE id = $1 AND payout_vpa_pending IS NOT NULL RETURNING payout_vpa`, [riderId]));
      if (!r.length) throw new NotFoundException('No pending UPI ID for this rider');
    } else {
      await this.ds.query(
        `UPDATE delivery_partners SET payout_vpa_pending = NULL, payout_name_pending = NULL WHERE id = $1`, [riderId]);
    }
    return { ok: true };
  }

  /* ── admin: settlement ──────────────────────────────────────────────── */

  /** Live preview of the next run for every rider with money either way. */
  async settlement() {
    const cfg = await this.config();
    const riders = await this.ds.query(
      `SELECT id, name, mobile, payout_vpa, payout_name, payout_vpa_pending, COALESCE(is_active, true) AS active
         FROM delivery_partners ORDER BY name`);
    const bals = await riderBalances(this.ds);
    const lines: any[] = [];
    for (const r of riders) {
      const b = bals.get(Number(r.id));
      if (!b || (b.due <= 0 && b.cash <= 0)) continue;
      const plan = planSettlement(b, cfg, !!r.payout_vpa, this.rzp.payoutsReady);
      lines.push({
        riderId: Number(r.id), name: r.name, mobile: r.mobile, active: r.active,
        vpa: r.payout_vpa, vpaPending: r.payout_vpa_pending,
        ...b, exposure: exposure(b.cash, b.due), ...plan,
      });
    }
    const today = istDate(new Date());
    const payouts = await this.ds.query(
      `SELECT p.id, p.rider_id AS "riderId", dp.name, p.amount::float AS amount, p.cash_adjusted::float AS "cashAdjusted",
              p.provider, p.status, p.utr, p.failure, p.vpa, p.method, p.ref, p.settle_date AS "date", p.created_at AS "createdAt"
         FROM rider_payouts p LEFT JOIN delivery_partners dp ON dp.id = p.rider_id
        WHERE p.created_at > now() - interval '7 days' ORDER BY p.created_at DESC LIMIT 200`);
    const runs = await this.ds.query(
      `SELECT * FROM rider_payout_runs ORDER BY created_at DESC LIMIT 10`);
    const totals = lines.reduce((t, l) => ({
      due: money(t.due + l.due), cash: money(t.cash + l.cash), keep: money(t.keep + l.keep),
      transfer: money(t.transfer + l.transfer), cashOwed: money(t.cashOwed + l.cashOwed),
      held: t.held + (l.action === 'hold' ? 1 : 0), manual: money(t.manual + (l.action === 'manual' ? l.rollover : 0)),
    }), { due: 0, cash: 0, keep: 0, transfer: 0, cashOwed: 0, held: 0, manual: 0 });
    return {
      config: cfg,
      nextRunAt: cfg.mode === 'auto' ? nextRunAt(new Date(), cfg.runAtMin).toISOString() : null,
      ranToday: runs.some((r: any) => istDate(new Date(r.created_at)) === today),
      payoutsReady: this.rzp.payoutsReady,
      upiReady: this.rzp.gatewayReady,
      lines, totals, payouts, runs,
      vpaRequests: await this.vpaRequests(),
    };
  }

  /**
   * Settle now. trigger 'auto' (ticker) or 'admin' ("Send all" / one rider).
   * Safe to call twice: netting is recomputed from the live balance inside a
   * per-rider row lock, and the transfer row is unique per rider per day.
   */
  async run(trigger: 'auto' | 'admin', actor: string, riderIds?: number[]) {
    const cfg = await this.config();
    if (cfg.mode === 'off' && trigger === 'auto') return { skipped: 'off' };
    const today = istDate(new Date());
    const [run] = await this.ds.query(
      `INSERT INTO rider_payout_runs (run_date, trigger, actor) VALUES ($1,$2,$3) RETURNING id`,
      [today, trigger, actor.slice(0, 80)]);
    const runId = Number(run.id);
    const ids: number[] = riderIds && riderIds.length
      ? riderIds
      : (await this.ds.query(`SELECT id FROM delivery_partners ORDER BY id`)).map((r: any) => Number(r.id));

    let netted = 0; let held = 0; let touched = 0;
    const toSend: number[] = [];
    for (const id of ids) {
      try {
        const res = await this.ds.transaction((m) => this.settleOne(m, id, cfg, today, runId, trigger === 'admin' && !!riderIds?.length));
        if (res.keep > 0 || res.payoutRowId) touched++;
        netted += res.keep;
        if (res.action === 'hold') held++;
        if (res.payoutRowId) toSend.push(res.payoutRowId);
      } catch (e) {
        this.log.warn(`settle rider ${id}: ${(e as Error).message}`);
      }
    }
    let sent = 0;
    for (const rowId of toSend) sent += await this.send(rowId);
    await this.ds.query(
      `UPDATE rider_payout_runs SET riders=$2, netted=$3, sent=$4, held=$5 WHERE id=$1`,
      [runId, touched, money(netted), money(sent), held]);
    return { runId, riders: touched, netted: money(netted), sent: money(sent), held };
  }

  /** One rider, inside a transaction holding their row lock. */
  private async settleOne(
    m: EntityManager, riderId: number, cfg: PayConfig, today: string, runId: number, overrideLimit: boolean,
  ): Promise<{ keep: number; action: string; payoutRowId: number | null }> {
    const [r] = await m.query(
      `SELECT id, name, mobile, payout_vpa, payout_name FROM delivery_partners WHERE id = $1 FOR UPDATE`, [riderId]);
    if (!r) return { keep: 0, action: 'none', payoutRowId: null };
    const b = await riderBalance(m, riderId);
    /* "Send" for one rider by an admin is the human approval for a held amount. */
    const plan = planSettlement(b, overrideLimit ? { ...cfg, maxAuto: Number.MAX_SAFE_INTEGER } : cfg,
      !!r.payout_vpa, this.rzp.payoutsReady);
    const week = istWeekStart(new Date());

    if (plan.keep > 0) {
      const [p] = await m.query(
        `INSERT INTO rider_payouts (rider_id, week_start, amount, cash_adjusted, method, provider, status, settle_date, run_id, note)
         VALUES ($1,$2,0,$3,'cash','netting','processed',$4,$5,$6) RETURNING id`,
        [riderId, week, plan.keep, today, runId, `Kept ₹${plan.keep} of COD cash as pay`]);
      await m.query(
        `INSERT INTO rider_cash_deposits (delivery_partner_id, amount, note, via, ref) VALUES ($1,$2,$3,'netting',$4)`,
        [riderId, plan.keep, `Kept as pay (${today})`, `p${p.id}`]);
    }
    if (plan.action !== 'transfer') return { keep: plan.keep, action: plan.action, payoutRowId: null };

    const ins = await m.query(
      `INSERT INTO rider_payouts (rider_id, week_start, amount, cash_adjusted, method, provider, status, settle_date, run_id, vpa)
       VALUES ($1,$2,$3,0,'upi','razorpayx','processing',$4,$5,$6)
       RETURNING id`,
      [riderId, week, plan.transfer, today, runId, r.payout_vpa]);
    return { keep: plan.keep, action: 'transfer', payoutRowId: ins.length ? Number(ins[0].id) : null };
  }

  /** Call RazorpayX for one payout row. Idempotent per row. Returns ₹ accepted. */
  private async send(rowId: number): Promise<number> {
    const [p] = await this.ds.query(
      `SELECT p.*, dp.name, dp.mobile, dp.payout_name FROM rider_payouts p
         JOIN delivery_partners dp ON dp.id = p.rider_id WHERE p.id = $1`, [rowId]);
    if (!p || p.provider !== 'razorpayx' || p.provider_id) return 0;
    try {
      const res = await this.rzp.createUpiPayout({
        amount: Number(p.amount),
        vpa: p.vpa,
        name: contactName(p.payout_name || p.name, `Rider ${p.rider_id}`),
        phone: p.mobile,
        riderId: Number(p.rider_id),
        referenceId: `bt-p${rowId}`,
        idempotencyKey: `bt-payout-${rowId}`,
      });
      await this.ds.query(
        `UPDATE rider_payouts SET provider_id=$2, status=$3, utr=$4, failure=$5, updated_at=now() WHERE id=$1`,
        [rowId, res.id, mapStatus(res.status), res.utr || null, res.error?.description || null]);
      return ['failed', 'reversed', 'cancelled'].includes(mapStatus(res.status)) ? 0 : Number(p.amount);
    } catch (e: any) {
      /* 4xx: RazorpayX refused it (bad UPI ID, account issue) → failed, money owed again.
         Network / 5xx: unknown → stays 'processing' without an id; the poller
         re-sends with the SAME idempotency key, which cannot pay twice. */
      const definite = e?.status >= 400 && e?.status < 500;
      await this.ds.query(
        `UPDATE rider_payouts SET status=$2, failure=$3, updated_at=now() WHERE id=$1`,
        [rowId, definite ? 'failed' : 'processing', String(e?.message || 'RazorpayX error').slice(0, 200)]);
      this.log.warn(`payout ${rowId}: ${e?.message}`);
      return 0;
    }
  }

  /** Admin paid a rider by hand (own UPI app / bank / cash). */
  async manualPayout(d: { riderId: number; amount: number; method?: string; utr?: string; note?: string }, actor: string) {
    const riderId = Number(d.riderId);
    const amount = money(Number(d.amount));
    if (!(riderId > 0) || !(amount > 0)) throw new BadRequestException('Pick the rider and amount.');
    const method = ['upi', 'bank', 'cash'].includes(String(d.method)) ? String(d.method) : 'upi';
    return this.ds.transaction(async (m) => {
      await m.query(`SELECT id FROM delivery_partners WHERE id = $1 FOR UPDATE`, [riderId]);
      const b = await riderBalance(m, riderId);
      if (amount > b.due + 0.5) throw new BadRequestException(`Only ₹${b.due} is due to this rider.`);
      const [p] = await m.query(
        `INSERT INTO rider_payouts (rider_id, week_start, amount, cash_adjusted, method, provider, status, settle_date, utr, ref, note)
         VALUES ($1,$2,$3,0,$4,'manual','processed',$5,$6,$6,$7) RETURNING id`,
        [riderId, istWeekStart(new Date()), amount, method, istDate(new Date()),
         (d.utr || '').trim().slice(0, 40) || null, `${(d.note || '').trim().slice(0, 150)} · by ${actor}`.replace(/^ · /, '')]);
      return { id: Number(p.id), ok: true };
    });
  }

  /** Re-send a failed / stuck payout for one rider (a new row; the old one stays as history). */
  async retry(payoutId: number, actor: string) {
    const [p] = await this.ds.query(`SELECT rider_id, status, provider FROM rider_payouts WHERE id = $1`, [payoutId]);
    if (!p) throw new NotFoundException('Payout not found');
    if (p.provider !== 'razorpayx' || !['failed', 'reversed', 'cancelled'].includes(p.status)) {
      throw new BadRequestException('Only a failed or reversed transfer can be retried.');
    }
    return this.run('admin', actor, [Number(p.rider_id)]);
  }

  /* ── RazorpayX status updates ───────────────────────────────────────── */

  async onPayoutWebhook(event: any) {
    const e = event?.payload?.payout?.entity;
    if (!e?.id || !String(event?.event || '').startsWith('payout.')) return { ok: true, ignored: event?.event };
    const rowId = /^bt-p(\d+)$/.exec(String(e.reference_id || ''))?.[1];
    const r = updated(await this.ds.query(
      `UPDATE rider_payouts SET status=$3, utr=COALESCE($4, utr), provider_id=COALESCE(provider_id, $1),
              failure=$5, updated_at=now()
        WHERE provider = 'razorpayx' AND (provider_id = $1 OR id = $2) RETURNING id`,
      [e.id, rowId ? Number(rowId) : -1, mapStatus(e.status), e.utr || null,
       e.status_details?.description || e.failure_reason || null]));
    return { ok: true, updated: r.length };
  }

  /** Poll RazorpayX for payouts still moving, and re-send ones that never got an id. */
  private async poll() {
    if (!this.rzp.payoutsReady) return;
    const rows = await this.ds.query(
      `SELECT id, provider_id FROM rider_payouts
        WHERE provider = 'razorpayx' AND status IN ('queued','pending','processing')
          AND updated_at < now() - interval '2 minutes' ORDER BY id LIMIT 50`);
    for (const r of rows) {
      if (!r.provider_id) { await this.send(Number(r.id)); continue; }
      try {
        const p = await this.rzp.fetchPayout(r.provider_id);
        await this.ds.query(
          `UPDATE rider_payouts SET status=$2, utr=COALESCE($3, utr), failure=$4, updated_at=now() WHERE id=$1`,
          [r.id, mapStatus(p.status), p.utr || null, p.status_details?.description || null]);
      } catch (e) { this.log.warn(`poll ${r.id}: ${(e as Error).message}`); }
    }
  }

  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      /* One server instance at a time (Render may run two during a deploy). */
      const [l] = await this.ds.query(`SELECT pg_try_advisory_lock(84220611) AS ok`);
      if (!l?.ok) return;
      try {
        const cfg = await this.config();
        const today = istDate(new Date());
        const [ran] = await this.ds.query(
          `SELECT 1 FROM rider_payout_runs WHERE run_date = $1 AND trigger = 'auto' LIMIT 1`, [today]);
        if (autoRunDue(new Date(), cfg, !!ran)) await this.run('auto', 'Daily run');
        await this.poll();
        await this.ds.query(`UPDATE rider_cash_handovers SET status = 'expired' WHERE status = 'open' AND expires_at < now()`);
      } finally {
        await this.ds.query(`SELECT pg_advisory_unlock(84220611)`);
      }
    } catch (e) {
      this.log.warn(`tick: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /* ── cash in: UPI from the rider app ───────────────────────────────── */

  async upiStart(riderId: number, amount: number) {
    if (!this.rzp.gatewayReady) throw new BadRequestException('UPI deposit is not set up yet. Hand the cash over at the counter.');
    const amt = money(Number(amount));
    const b = await riderBalance(this.ds, riderId);
    if (!(amt >= 1)) throw new BadRequestException('Enter the amount.');
    if (amt > b.cash + 0.5) throw new BadRequestException(`You hold ₹${b.cash} in cash.`);
    const o = await this.rzp.createOrder(amt, `rider-${riderId}-${Date.now()}`, { kind: 'rider_deposit', riderId: String(riderId) });
    await this.ds.query(
      `INSERT INTO rider_upi_deposits (rider_id, razorpay_order_id, amount) VALUES ($1,$2,$3)`, [riderId, o.id, amt]);
    const [r] = await this.ds.query(`SELECT name, mobile FROM delivery_partners WHERE id = $1`, [riderId]);
    return { keyId: this.rzp.publicKeyId, orderId: o.id, amount: amt, amountPaise: o.amount, name: r?.name, mobile: r?.mobile };
  }

  async upiVerify(riderId: number, orderId: string, paymentId: string, signature: string) {
    const [row] = await this.ds.query(
      `SELECT amount FROM rider_upi_deposits WHERE razorpay_order_id = $1 AND rider_id = $2`, [orderId, riderId]);
    if (!row) throw new NotFoundException('Deposit not found');
    if (!this.rzp.checkoutSignatureOk(orderId, paymentId, signature)) throw new BadRequestException('Payment could not be verified');
    const p = await this.rzp.fetchPayment(paymentId);
    if (p.order_id !== orderId || !['captured', 'authorized'].includes(p.status)) {
      throw new BadRequestException('Payment not completed');
    }
    return this.settleUpi(orderId, paymentId, Number(p.amount));
  }

  /** From the app (after verify) or the Razorpay webhook. Idempotent. */
  async settleUpi(orderId: string, paymentId: string, amountPaise: number) {
    return this.ds.transaction(async (m) => {
      const [row] = updated(await m.query(
        `UPDATE rider_upi_deposits SET status = 'paid', razorpay_payment_id = $2, paid_at = now()
          WHERE razorpay_order_id = $1 AND status = 'created' RETURNING rider_id, amount`, [orderId, paymentId]));
      if (!row) return { ok: true, already: true };
      const amount = money(amountPaise / 100);
      if (Math.abs(amount - Number(row.amount)) > 0.5) this.log.warn(`UPI deposit ${orderId}: paid ${amount}, expected ${row.amount}`);
      await m.query(
        `INSERT INTO rider_cash_deposits (delivery_partner_id, amount, note, via, ref) VALUES ($1,$2,$3,'upi',$4)
         ON CONFLICT (via, ref) WHERE ref IS NOT NULL DO NOTHING`,
        [row.rider_id, amount, `UPI deposit ${paymentId}`, paymentId]);
      return { ok: true, amount };
    });
  }

  /* ── cash in: hand-over at a kitchen counter ───────────────────────── */

  async handoverStart(riderId: number, amount: number) {
    const amt = money(Number(amount));
    const b = await riderBalance(this.ds, riderId);
    if (!(amt >= 1)) throw new BadRequestException('Enter the amount you are handing over.');
    if (amt > b.cash + 0.5) throw new BadRequestException(`You hold ₹${b.cash} in cash.`);
    await this.ds.query(
      `UPDATE rider_cash_handovers SET status = 'cancelled' WHERE rider_id = $1 AND status = 'open'`, [riderId]);
    for (let i = 0; i < 6; i++) {
      try {
        const [h] = await this.ds.query(
          `INSERT INTO rider_cash_handovers (rider_id, code, amount_claimed, expires_at)
           VALUES ($1,$2,$3, now() + interval '15 minutes') RETURNING id, code, expires_at AS "expiresAt"`,
          [riderId, handoverCode(), amt]);
        return { ...h, amount: amt };
      } catch { /* code clash with another open hand-over: draw again */ }
    }
    throw new BadRequestException('Could not create a code, try again.');
  }

  async handoverCancel(riderId: number) {
    await this.ds.query(`UPDATE rider_cash_handovers SET status = 'cancelled' WHERE rider_id = $1 AND status = 'open'`, [riderId]);
    return { ok: true };
  }

  /** Cashier types the code: who is this and what do they say they're handing over? */
  async handoverLookup(code: string) {
    const [h] = await this.ds.query(
      `SELECT h.id, h.amount_claimed::float AS amount, h.created_at AS "createdAt", dp.id AS "riderId", dp.name, dp.mobile
         FROM rider_cash_handovers h JOIN delivery_partners dp ON dp.id = h.rider_id
        WHERE h.code = $1 AND h.status = 'open' AND h.expires_at > now()`, [String(code || '').trim()]);
    if (!h) throw new NotFoundException('Code not found or expired. Ask the rider to make a new one.');
    const b = await riderBalance(this.ds, Number(h.riderId));
    return { ...h, cashHeld: b.cash };
  }

  async handoverReceive(code: string, amount: number, outletId: number | null, actor: string) {
    const amt = money(Number(amount));
    if (!(amt >= 1)) throw new BadRequestException('Enter the amount you counted.');
    return this.ds.transaction(async (m) => {
      const [h] = await m.query(
        `SELECT * FROM rider_cash_handovers WHERE code = $1 AND status = 'open' AND expires_at > now() FOR UPDATE`,
        [String(code || '').trim()]);
      if (!h) throw new NotFoundException('Code not found or expired. Ask the rider to make a new one.');
      const b = await riderBalance(m, Number(h.rider_id));
      if (amt > b.cash + 0.5) throw new BadRequestException(`The rider holds only ₹${b.cash} in cash.`);
      const [o] = outletId ? await m.query(`SELECT name FROM outlets WHERE id = $1`, [outletId]) : [null];
      await m.query(
        `UPDATE rider_cash_handovers SET status='received', amount_received=$2, outlet_id=$3, received_by=$4, received_at=now()
          WHERE id = $1`, [h.id, amt, outletId, actor.slice(0, 80)]);
      const diff = Math.abs(amt - Number(h.amount_claimed)) > 0.5 ? ` (rider said ₹${Number(h.amount_claimed)})` : '';
      await m.query(
        `INSERT INTO rider_cash_deposits (delivery_partner_id, amount, note, via, ref) VALUES ($1,$2,$3,'counter',$4)`,
        [h.rider_id, amt, `Counter${o?.name ? ` · ${o.name}` : ''} · ${actor}${diff}`.slice(0, 200), `h${h.id}`]);
      return { ok: true, amount: amt, cashLeft: money(Math.max(0, b.cash - amt)) };
    });
  }
}
