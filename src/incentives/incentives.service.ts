import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  Bonus, IncentiveKind, KINDS, Scheme, acceptPct, addDays, appliesAt, cleanSlabs, hoursText,
  ist, istMidnight, monthlyExposure, perOrderBonuses, periodOf, runsOnDay, slabProgress, waitPay,
} from './incentives.algo';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw SQL rows */

export type IncentiveInput = {
  name?: string; kind?: string; active?: boolean;
  startsOn?: string | null; endsOn?: string | null; days?: number[] | null;
  startMin?: number | null; endMin?: number | null;
  slabs?: { orders: number; amount: number }[];
  amount?: number | null; threshold?: number | null; capPerOrder?: number | null;
  minAcceptPct?: number | null;
};

const KIND_TEXT: Record<IncentiveKind, string> = {
  daily_target: 'Daily target',
  weekly_target: 'Weekly target',
  peak: 'Peak-hour bonus',
  surge: 'Rain / surge bonus',
  long_distance: 'Long-distance pay',
  wait_pay: 'Wait-time pay',
};

const money = (n: number) => Math.round(n * 100) / 100;
const isDate = (s: unknown) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * Rider incentives: schemes set by the admin, credited automatically.
 *
 *  - When a rider gets an order, its per-order bonuses (peak, rain, long
 *    distance) are fixed on the order (quoteOrder), and shown in the ring offer.
 *  - When it is delivered (onDelivered), those are credited, plus wait pay for
 *    the trip and any daily/weekly slab just reached. Every credit is one row in
 *    rider_bonus_ledger with a unique ref, so retries never pay twice.
 *  - The rider's screen reads me(); the admin reads list/budget/payouts.
 */
@Injectable()
export class IncentivesService {
  private readonly log = new Logger('Incentives');
  private cache: { at: number; rows: Scheme[] } | null = null;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  /* ── schemes ─────────────────────────────────────────────────────────── */

  private toScheme(r: any): Scheme & { archived: boolean } {
    return {
      id: Number(r.id),
      name: r.name,
      kind: r.kind,
      active: !!r.active,
      archived: !!r.archived,
      startsOn: r.starts_on ? String(r.starts_on instanceof Date ? r.starts_on.toISOString() : r.starts_on).slice(0, 10) : null,
      endsOn: r.ends_on ? String(r.ends_on instanceof Date ? r.ends_on.toISOString() : r.ends_on).slice(0, 10) : null,
      days: Array.isArray(r.days) ? r.days.map(Number) : null,
      startMin: r.start_min == null ? null : Number(r.start_min),
      endMin: r.end_min == null ? null : Number(r.end_min),
      slabs: cleanSlabs(r.slabs),
      amount: r.amount == null ? null : Number(r.amount),
      threshold: r.threshold == null ? null : Number(r.threshold),
      capPerOrder: r.cap_per_order == null ? null : Number(r.cap_per_order),
      minAcceptPct: Number(r.min_accept_pct) || 0,
    };
  }

  /** Live (not archived) schemes, cached 15 s: offers poll this every 5 s per rider. */
  async schemes(): Promise<Scheme[]> {
    if (this.cache && Date.now() - this.cache.at < 15_000) return this.cache.rows;
    let rows: Scheme[] = [];
    try {
      const r = await this.ds.query(
        `SELECT * FROM rider_incentives WHERE NOT archived ORDER BY id`);
      rows = r.map((x: any) => this.toScheme(x));
    } catch { /* not migrated yet: no incentives */ }
    this.cache = { at: Date.now(), rows };
    return rows;
  }

  private bust() { this.cache = null; }

  /** Per-order bonuses a rider would get for an order taken now. */
  async quote(distanceKm: number | null | undefined, at = new Date()): Promise<Bonus[]> {
    return perOrderBonuses(await this.schemes(), { at, distanceKm });
  }

  /** Fix the per-order bonuses on the order when a rider takes it. */
  async quoteOrder(orderId: number, keepExisting = false): Promise<Bonus[]> {
    try {
      const [o] = await this.ds.query(
        `SELECT distance_km, rider_bonus_quote FROM orders WHERE id = $1`, [orderId]);
      /* Same rider re-saved (trip shuffle): keep what they were promised. */
      if (keepExisting && Array.isArray(o?.rider_bonus_quote)) return o.rider_bonus_quote;
      const q = await this.quote(o?.distance_km == null ? null : Number(o.distance_km));
      await this.ds.query(`UPDATE orders SET rider_bonus_quote = $2::jsonb WHERE id = $1`,
        [orderId, JSON.stringify(q)]);
      return q;
    } catch (e) {
      this.log.warn(`quote ${orderId}: ${(e as Error).message}`);
      return [];
    }
  }

  private async credit(
    riderId: number, s: { id: number; kind: string }, ref: string, label: string,
    amount: number, orderId: number | null,
  ): Promise<boolean> {
    if (!(amount > 0)) return false;
    const r = await this.ds.query(
      `INSERT INTO rider_bonus_ledger (rider_id, incentive_id, order_id, ref, kind, label, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (incentive_id, rider_id, ref) DO NOTHING RETURNING id`,
      [riderId, s.id, orderId, ref, s.kind, label.slice(0, 120), money(amount)]);
    return r.length > 0;
  }

  /**
   * An order was delivered by this rider: pay its promised bonuses, wait pay
   * for its trip, and any target slab now reached. Never throws.
   */
  async onDelivered(orderId: number, riderId: number): Promise<void> {
    if (!riderId) return;
    try {
      const [o] = await this.ds.query(
        `SELECT id, order_number, trip_id, rider_bonus_quote, rider_at_store_at, picked_up_at
           FROM orders WHERE id = $1`, [orderId]);
      if (!o) return;

      /* 1. per-order bonuses fixed when the order was taken */
      const quote: any[] = Array.isArray(o.rider_bonus_quote) ? o.rider_bonus_quote : [];
      for (const b of quote) {
        await this.credit(riderId, { id: Number(b.incentiveId), kind: b.kind },
          `o:${orderId}`, `${b.label} · ${o.order_number}`, Number(b.amount), orderId);
      }

      const schemes = await this.schemes();
      const now = new Date();

      /* 2. wait pay: once per trip, from "I'm at the store" to "picked up" */
      if (o.rider_at_store_at && o.picked_up_at) {
        const waited = (new Date(o.picked_up_at).getTime() - new Date(o.rider_at_store_at).getTime()) / 60_000;
        for (const s of schemes.filter((x) => x.kind === 'wait_pay' && appliesAt(x, new Date(o.rider_at_store_at)))) {
          const amt = waitPay(s, waited);
          await this.credit(riderId, s, o.trip_id ? `t:${o.trip_id}` : `to:${orderId}`,
            `${s.name} · waited ${Math.floor(waited)} min`, amt, orderId);
        }
      }

      /* 3. targets: credit the difference up to the best slab reached */
      for (const s of schemes.filter((x) => (x.kind === 'daily_target' || x.kind === 'weekly_target'))) {
        if (!runsOnDay(s, ist(now).date)) continue;
        const card = await this.targetCard(s, riderId, now);
        if (!card.eligible || card.earned <= card.credited) continue;
        const slab = card.reached!;
        await this.credit(riderId, s, `${card.periodKey}:${slab.orders}`,
          `${s.name}: ${slab.orders} order${slab.orders === 1 ? '' : 's'}`, card.earned - card.credited, orderId);
      }
    } catch (e) {
      this.log.warn(`onDelivered ${orderId}: ${(e as Error).message}`);
    }
  }

  /** One target's progress for one rider in the current period. */
  private async targetCard(s: Scheme, riderId: number, now: Date) {
    const per = periodOf(s.kind, now);
    const from = istMidnight(per.start);
    const to = istMidnight(per.end);
    const rows: { at: Date }[] = await this.ds.query(
      `SELECT created_at AS at FROM rider_earnings
        WHERE delivery_partner_id = $1 AND created_at >= $2 AND created_at < $3`, [riderId, from, to]);
    /* Only deliveries inside the scheme's days/hours count. Dates/switch are
       checked on the scheme as a whole, so the time filter ignores them. */
    const count = rows.filter((r) => appliesAt({ ...s, active: true, startsOn: null, endsOn: null }, new Date(r.at))).length;
    const [a] = await this.ds.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'accepted')::int AS acc,
              COUNT(*) FILTER (WHERE status = 'declined')::int AS dec
         FROM rider_offers WHERE rider_id = $1 AND answered_at >= $2 AND answered_at < $3`,
      [riderId, from, to]).catch(() => [{ acc: 0, dec: 0 }]);
    const accept = acceptPct(Number(a?.acc) || 0, Number(a?.dec) || 0);
    const [c] = await this.ds.query(
      `SELECT COALESCE(SUM(amount),0)::numeric AS v FROM rider_bonus_ledger
        WHERE incentive_id = $1 AND rider_id = $2 AND ref LIKE $3`, [s.id, riderId, `${per.key}:%`]);
    const p = slabProgress(s.slabs || [], count);
    const need = Number(s.minAcceptPct) || 0;
    return {
      ...p,
      periodKey: per.key,
      periodStart: per.start,
      periodEnd: addDays(per.end, -1),
      acceptPct: accept,
      needAcceptPct: need,
      eligible: accept >= need,
      credited: Number(c.v),
    };
  }

  /* ── rider screen ────────────────────────────────────────────────────── */

  async me(riderId: number) {
    const now = new Date();
    const today = ist(now);
    const schemes = (await this.schemes()).filter((s) => s.active);

    const targets: any[] = [];
    for (const s of schemes.filter((x) => x.kind === 'daily_target' || x.kind === 'weekly_target')) {
      if (!runsOnDay(s, today.date)) continue;
      const c = await this.targetCard(s, riderId, now);
      targets.push({
        id: s.id, name: s.name, kind: s.kind,
        hours: hoursText(s),
        endsOn: s.endsOn,
        slabs: s.slabs,
        count: c.count, earned: c.earned, credited: c.credited,
        next: c.next, toNext: c.toNext, top: c.top,
        acceptPct: c.acceptPct, needAcceptPct: c.needAcceptPct, eligible: c.eligible,
        periodStart: c.periodStart, periodEnd: c.periodEnd,
      });
    }

    /* per-unit schemes running today: live now, or later today */
    const perUnit = schemes
      .filter((s) => ['peak', 'surge', 'long_distance', 'wait_pay'].includes(s.kind) && runsOnDay(s, today.date))
      .map((s) => ({
        id: s.id, name: s.name, kind: s.kind, amount: s.amount,
        threshold: s.threshold, capPerOrder: s.capPerOrder,
        hours: hoursText(s),
        liveNow: appliesAt(s, now),
        text: this.unitText(s),
      }));

    const surge = perUnit.filter((s) => s.kind === 'surge' && s.liveNow);
    const weekFrom = istMidnight(today.weekStart);
    const dayFrom = istMidnight(today.date);
    let bonusToday = 0; let bonusWeek = 0; let recent: any[] = [];
    try {
      const [b] = await this.ds.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE created_at >= $2),0)::numeric AS today,
                COALESCE(SUM(amount) FILTER (WHERE created_at >= $3),0)::numeric AS week
           FROM rider_bonus_ledger WHERE rider_id = $1`, [riderId, dayFrom, weekFrom]);
      bonusToday = Number(b.today); bonusWeek = Number(b.week);
      recent = await this.ds.query(
        `SELECT label, amount::float AS amount, kind, order_id AS "orderId", created_at AS "createdAt"
           FROM rider_bonus_ledger WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 20`, [riderId]);
    } catch { /* not migrated */ }

    const statements: any[] = [];
    for (let i = 0; i < 4; i++) {
      const ws = addDays(today.weekStart, -7 * i);
      statements.push(await this.statement(riderId, ws));
    }
    return { surge, targets, perUnit, bonusToday, bonusWeek, recent, statements };
  }

  private unitText(s: Scheme): string {
    const a = Number(s.amount) || 0;
    switch (s.kind) {
      case 'peak':
      case 'surge': return `+₹${a} on every order`;
      case 'long_distance': return `+₹${a} per km after ${Number(s.threshold) || 0} km${s.capPerOrder ? ` (up to ₹${s.capPerOrder})` : ''}`;
      case 'wait_pay': return `₹${a} per minute after ${Number(s.threshold) || 0} min waiting at the store${s.capPerOrder ? ` (up to ₹${s.capPerOrder})` : ''}`;
      default: return '';
    }
  }

  /** One rider's week: what was earned, what was paid, what is due. */
  async statement(riderId: number, weekStart: string) {
    const from = istMidnight(weekStart);
    const to = istMidnight(addDays(weekStart, 7));
    const [e] = await this.ds.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0)::numeric AS pay,
              COALESCE(SUM(tip),0)::numeric AS tips
         FROM rider_earnings WHERE delivery_partner_id = $1 AND created_at >= $2 AND created_at < $3`,
      [riderId, from, to]);
    const [b] = await this.ds.query(
      `SELECT COALESCE(SUM(amount),0)::numeric AS v FROM rider_bonus_ledger
        WHERE rider_id = $1 AND created_at >= $2 AND created_at < $3`, [riderId, from, to])
      .catch(() => [{ v: 0 }]);
    const [p] = await this.ds.query(
      `SELECT COALESCE(SUM(amount),0)::numeric AS sent, COALESCE(SUM(cash_adjusted),0)::numeric AS adj,
              MAX(created_at) AS "lastAt"
         FROM rider_payouts WHERE rider_id = $1 AND week_start = $2
          AND status NOT IN ('failed', 'reversed', 'cancelled')`, [riderId, weekStart])
      .catch(() => [{ sent: 0, adj: 0, lastAt: null }]);
    const deliveryPay = Number(e.pay);
    const bonuses = Number(b.v);
    const earned = money(deliveryPay + bonuses);
    const paid = money(Number(p.sent) + Number(p.adj));
    return {
      weekStart, weekEnd: addDays(weekStart, 6),
      deliveries: e.n, deliveryPay, tips: Number(e.tips), bonuses, earned,
      paidOut: Number(p.sent), cashAdjusted: Number(p.adj), paid,
      due: money(Math.max(0, earned - paid)), lastPaidAt: p.lastAt,
    };
  }

  /* ── admin ───────────────────────────────────────────────────────────── */

  async list() {
    const rows = await this.ds.query(`SELECT * FROM rider_incentives WHERE NOT archived ORDER BY active DESC, id DESC`);
    const monthStart = istMidnight(`${ist(new Date()).date.slice(0, 7)}-01`);
    const stats = await this.ds.query(
      `SELECT incentive_id AS id, COALESCE(SUM(amount),0)::numeric AS spent,
              COUNT(DISTINCT rider_id)::int AS riders, COUNT(*)::int AS credits
         FROM rider_bonus_ledger WHERE created_at >= $1 GROUP BY incentive_id`, [monthStart]);
    const by = new Map(stats.map((s: any) => [Number(s.id), s]));
    const [{ n: riders }] = await this.ds.query(
      `SELECT COUNT(*)::int AS n FROM delivery_partners WHERE COALESCE(is_active, true)`);
    const [{ n: perDay }] = await this.ds.query(
      `SELECT GREATEST(COUNT(*) / 14.0, 1)::float AS n FROM rider_earnings WHERE created_at >= now() - interval '14 days'`);
    return rows.map((r: any) => {
      const s = this.toScheme(r);
      const st: any = by.get(s.id);
      return {
        ...s,
        kindText: KIND_TEXT[s.kind],
        hours: hoursText(s),
        liveNow: appliesAt(s, new Date()),
        monthSpent: Number(st?.spent || 0),
        monthRiders: Number(st?.riders || 0),
        monthCredits: Number(st?.credits || 0),
        exposure: Math.round(monthlyExposure(s, riders, perDay)),
      };
    });
  }

  private clean(d: IncentiveInput, prev?: Scheme): Scheme {
    const kind = (d.kind ?? prev?.kind) as IncentiveKind;
    if (!KINDS.includes(kind)) throw new BadRequestException('Pick a scheme type.');
    const name = String(d.name ?? prev?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) throw new BadRequestException('Give the scheme a name riders will understand.');
    const pick = <K extends keyof IncentiveInput>(k: K) => (k in d ? d[k] : (prev as any)?.[k]);
    const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
    const minute = (v: unknown) => {
      const n = num(v);
      if (n == null) return null;
      if (!Number.isInteger(n) || n < 0 || n > 1440) throw new BadRequestException('Hours must be within the day.');
      return n;
    };
    const startsOn = pick('startsOn') || null;
    const endsOn = pick('endsOn') || null;
    if ((startsOn && !isDate(startsOn)) || (endsOn && !isDate(endsOn))) throw new BadRequestException('Dates must be YYYY-MM-DD.');
    if (startsOn && endsOn && endsOn < startsOn) throw new BadRequestException('The end date is before the start date.');
    const daysIn = pick('days');
    const days = Array.isArray(daysIn)
      ? [...new Set(daysIn.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort()
      : null;
    const s: Scheme = {
      id: prev?.id || 0, name, kind,
      active: (pick('active') as boolean | undefined) ?? true,
      startsOn, endsOn,
      days: days && days.length && days.length < 7 ? days : null,
      startMin: minute(pick('startMin')),
      endMin: minute(pick('endMin')),
      slabs: cleanSlabs(pick('slabs')),
      amount: num(pick('amount')),
      threshold: num(pick('threshold')),
      capPerOrder: num(pick('capPerOrder')),
      minAcceptPct: Math.max(0, Math.min(100, Math.round(Number(pick('minAcceptPct')) || 0))),
    };
    if ((s.startMin == null) !== (s.endMin == null)) throw new BadRequestException('Give both a start and an end time, or neither.');
    if (kind === 'daily_target' || kind === 'weekly_target') {
      if (!s.slabs!.length) throw new BadRequestException('Add at least one slab, e.g. 20 orders → ₹200.');
      if (s.slabs!.some((x) => x.amount > 5000)) throw new BadRequestException('A slab over ₹5,000 looks like a typo.');
    } else {
      if (!(Number(s.amount) > 0)) throw new BadRequestException('Enter the ₹ amount.');
      if (Number(s.amount) > 500) throw new BadRequestException('Over ₹500 per unit looks like a typo.');
      if ((kind === 'long_distance' || kind === 'wait_pay') && !(Number(s.threshold) >= 0 && s.threshold != null)) {
        throw new BadRequestException(kind === 'wait_pay' ? 'Enter the free waiting minutes.' : 'Enter the km after which it pays.');
      }
    }
    return s;
  }

  async create(d: IncentiveInput) {
    const s = this.clean(d);
    const [r] = await this.ds.query(
      `INSERT INTO rider_incentives
         (name, kind, active, starts_on, ends_on, days, start_min, end_min, slabs, amount, threshold, cap_per_order, min_accept_pct)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13) RETURNING id`,
      [s.name, s.kind, s.active, s.startsOn, s.endsOn, s.days, s.startMin, s.endMin,
       JSON.stringify(s.slabs), s.amount, s.threshold, s.capPerOrder, s.minAcceptPct]);
    this.bust();
    return { id: Number(r.id) };
  }

  async update(id: number, d: IncentiveInput) {
    const [row] = await this.ds.query(`SELECT * FROM rider_incentives WHERE id = $1 AND NOT archived`, [id]);
    if (!row) throw new NotFoundException('Scheme not found');
    const s = this.clean(d, this.toScheme(row));
    await this.ds.query(
      `UPDATE rider_incentives SET name=$2, kind=$3, active=$4, starts_on=$5, ends_on=$6, days=$7,
              start_min=$8, end_min=$9, slabs=$10::jsonb, amount=$11, threshold=$12, cap_per_order=$13,
              min_accept_pct=$14, updated_at=now()
        WHERE id = $1`,
      [id, s.name, s.kind, s.active, s.startsOn, s.endsOn, s.days, s.startMin, s.endMin,
       JSON.stringify(s.slabs), s.amount, s.threshold, s.capPerOrder, s.minAcceptPct]);
    this.bust();
    return { ok: true };
  }

  /** Delete; a scheme that already paid someone is archived so the ledger keeps its name. */
  async remove(id: number) {
    const [used] = await this.ds.query(`SELECT 1 FROM rider_bonus_ledger WHERE incentive_id = $1 LIMIT 1`, [id]);
    if (used) await this.ds.query(`UPDATE rider_incentives SET archived = true, active = false, updated_at = now() WHERE id = $1`, [id]);
    else await this.ds.query(`DELETE FROM rider_incentives WHERE id = $1`, [id]);
    this.bust();
    return { ok: true, archived: !!used };
  }

  /** One switch for rain mode: turns the surge scheme on/off (creating it the first time). */
  async surge(on: boolean, amount?: number) {
    const amt = amount != null && Number(amount) > 0 ? Math.min(Number(amount), 500) : null;
    const [row] = await this.ds.query(
      `SELECT id FROM rider_incentives WHERE kind = 'surge' AND NOT archived ORDER BY id LIMIT 1`);
    if (row) {
      await this.ds.query(
        `UPDATE rider_incentives SET active = $2, amount = COALESCE($3, amount), updated_at = now() WHERE id = $1`,
        [row.id, on, amt]);
    } else {
      await this.ds.query(
        `INSERT INTO rider_incentives (name, kind, active, amount) VALUES ('Rain bonus', 'surge', $1, $2)`,
        [on, amt ?? 15]);
    }
    this.bust();
    const [s] = await this.ds.query(
      `SELECT id, name, active, amount::float AS amount FROM rider_incentives WHERE kind = 'surge' AND NOT archived ORDER BY id LIMIT 1`);
    return s;
  }

  async budget() {
    const today = ist(new Date());
    const month = today.date.slice(0, 7);
    const from = istMidnight(`${month}-01`);
    const [cfg] = await this.ds.query(`SELECT monthly_budget::float AS b FROM rider_incentive_config WHERE id = 1`);
    const [s] = await this.ds.query(
      `SELECT COALESCE(SUM(amount),0)::float AS spent FROM rider_bonus_ledger WHERE created_at >= $1`, [from]);
    const day = Number(today.date.slice(8, 10));
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const budget = Number(cfg?.b) || 0;
    const projected = Math.round((s.spent / Math.max(day, 1)) * daysInMonth);
    return {
      month, budget, spent: money(s.spent), projected,
      usedPct: budget > 0 ? Math.round((s.spent / budget) * 100) : null,
      warning: budget > 0 && (s.spent >= budget * 0.8 || projected > budget),
    };
  }

  async setBudget(budget: number) {
    const b = Number(budget);
    if (!(b >= 0) || b > 10_000_000) throw new BadRequestException('Enter a budget in ₹ (0 = no budget).');
    await this.ds.query(
      `INSERT INTO rider_incentive_config (id, monthly_budget) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET monthly_budget = EXCLUDED.monthly_budget`, [b]);
    return this.budget();
  }

  /* ── weekly payouts ──────────────────────────────────────────────────── */

  async payouts(weekStart?: string) {
    const ws = isDate(weekStart) ? ist(istMidnight(weekStart!)).weekStart : ist(new Date()).weekStart;
    const from = istMidnight(ws);
    const to = istMidnight(addDays(ws, 7));
    const riders = await this.ds.query(
      `SELECT dp.id, dp.name, dp.mobile FROM delivery_partners dp
        WHERE COALESCE(dp.is_active, true)
           OR EXISTS (SELECT 1 FROM rider_earnings e WHERE e.delivery_partner_id = dp.id AND e.created_at >= $1 AND e.created_at < $2)
        ORDER BY dp.name`, [from, to]);
    const rows: any[] = [];
    for (const r of riders) {
      const st = await this.statement(Number(r.id), ws);
      const [c] = await this.ds.query(
        `SELECT (SELECT COALESCE(SUM(amount),0) FROM rider_cash_ledger WHERE rider_id = $1 AND kind = 'collect')
              - (SELECT COALESCE(SUM(amount),0) FROM rider_cash_deposits WHERE delivery_partner_id = $1) AS v`,
        [r.id]).catch(() => [{ v: 0 }]);
      rows.push({ riderId: Number(r.id), name: r.name, mobile: r.mobile, cashInHand: Math.max(0, Number(c.v) || 0), ...st });
    }
    const totals = rows.reduce((t, r) => ({
      earned: money(t.earned + r.earned), paid: money(t.paid + r.paid), due: money(t.due + r.due),
      bonuses: money(t.bonuses + r.bonuses), deliveries: t.deliveries + r.deliveries,
    }), { earned: 0, paid: 0, due: 0, bonuses: 0, deliveries: 0 });
    const history = await this.ds.query(
      `SELECT p.id, p.rider_id AS "riderId", dp.name, p.amount::float AS amount,
              p.cash_adjusted::float AS "cashAdjusted", p.method, p.ref, p.note, p.created_at AS "createdAt"
         FROM rider_payouts p LEFT JOIN delivery_partners dp ON dp.id = p.rider_id
        WHERE p.week_start = $1 ORDER BY p.created_at DESC`, [ws]);
    return { weekStart: ws, weekEnd: addDays(ws, 6), rows, totals, history };
  }

  async recordPayout(d: {
    riderId: number; weekStart: string; amount?: number; cashAdjusted?: number;
    method?: string; ref?: string; note?: string;
  }) {
    const riderId = Number(d.riderId);
    if (!Number.isInteger(riderId) || riderId <= 0) throw new BadRequestException('Pick a rider.');
    if (!isDate(d.weekStart)) throw new BadRequestException('Pick the week.');
    const ws = ist(istMidnight(d.weekStart)).weekStart;
    const amount = money(Number(d.amount) || 0);
    const adj = money(Number(d.cashAdjusted) || 0);
    if (amount < 0 || adj < 0 || amount + adj <= 0) throw new BadRequestException('Enter the amount paid.');
    const method = ['upi', 'bank', 'cash'].includes(String(d.method)) ? String(d.method) : 'upi';
    const st = await this.statement(riderId, ws);
    if (amount + adj > st.due + 0.5) {
      throw new BadRequestException(`Only ₹${st.due} is due for that week.`);
    }
    return this.ds.transaction(async (m) => {
      if (adj > 0) {
        const [c] = await m.query(
          `SELECT (SELECT COALESCE(SUM(amount),0) FROM rider_cash_ledger WHERE rider_id = $1 AND kind = 'collect')
                - (SELECT COALESCE(SUM(amount),0) FROM rider_cash_deposits WHERE delivery_partner_id = $1) AS v`,
          [riderId]);
        if (adj > Math.max(0, Number(c.v) || 0) + 0.5) {
          throw new BadRequestException(`The rider holds only ₹${Math.max(0, Number(c.v) || 0)} in cash.`);
        }
        /* The rider keeps that much COD cash as pay: it counts as deposited. */
        await m.query(
          `INSERT INTO rider_cash_deposits (delivery_partner_id, amount, note) VALUES ($1,$2,$3)`,
          [riderId, adj, `Kept as pay for week of ${ws}`]);
      }
      const [p] = await m.query(
        `INSERT INTO rider_payouts (rider_id, week_start, amount, cash_adjusted, method, ref, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [riderId, ws, amount, adj, method, (d.ref || '').trim().slice(0, 80) || null,
         (d.note || '').trim().slice(0, 200) || null]);
      return { id: Number(p.id), ok: true };
    });
  }
}
