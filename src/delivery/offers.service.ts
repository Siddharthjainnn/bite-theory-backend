import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OrdersService } from '../orders/orders.service';
import { NotifyService } from '../notify/notify.service';
import { IncentivesService } from '../incentives/incentives.service';
import { perOrderBonuses } from '../incentives/incentives.algo';
import { EtaService } from './eta.service';
import { PlannedOrder, TripsService } from './trips.service';
import { estimateRoadKm } from '../common/geo.util';
import {
  OfferRider,
  OfferSettings,
  insertionExtraKm,
  offerPay,
  planOffer,
  rankForOffer,
  DEFAULT_OFFER_SETTINGS,
} from './offers.algo';
import { PoolOrder, areaIssues } from './dispatch.algo';
import { KITCHEN_KEY, merchantPickupOf, pickupPoint, PickupPoint } from '../common/pickup.util';

/** Statuses after the kitchen accepted, while nobody carries the order yet. */
const POOL_SQL = `
  SELECT id FROM orders
   WHERE status IN ('order_confirmed', 'preparing_food', 'food_ready')
     AND COALESCE(fulfillment, 'delivery') = 'delivery'
     AND COALESCE(delivery_provider, 'in_house') = 'in_house'
     AND delivery_partner_id IS NULL AND trip_id IS NULL
   ORDER BY placed_at`;

export interface RiderOfferView {
  orderId: number;
  orderNumber: string;
  wave: number;
  offeredAt: string;
  address: string | null;
  area: string | null;
  /** kitchen → customer, straight line */
  distanceKm: number | null;
  /** cash the rider collects at the door (0 = prepaid) */
  cashToCollect: number;
  /** what the rider earns for it (incl. the batch bonus on an add-on) */
  pay: number;
  /** "on your route": joins the trip the rider already holds */
  addon: boolean;
  /** extra km the add-on puts on that trip */
  extraKm: number | null;
  /** multi-brand: "Pearl Platter" / "Bites Theory" */
  brand?: string | null;
  /** where to collect it */
  pickup: Pick<PickupPoint, 'name' | 'address' | 'lat' | 'lng' | 'mapsUrl'> | null;
  /** a partner kitchen's parcel (not cooked by us) */
  partner: boolean;
  /** rider's last fix → pickup, straight line (partner parcels) */
  pickupKm: number | null;
  /** ready-made lines for the phone's alarm notification */
  /** incentive bonuses already inside `pay` (peak, rain, long distance) */
  bonuses: { label: string; amount: number }[];
  alarmTitle: string;
  alarmText: string;
  items: number;
  readyInMin: number;
  status: string;
}

/**
 * OffersService: rings riders for orders the kitchen has accepted, in waves,
 * and gives the order to the first rider who accepts (see offers.algo.ts).
 *
 * Runs every 5 s on ONE instance (Postgres advisory lock). Riders' phones poll
 * GET /delivery/riders/me/offers every 5 s while online, so an offer rings
 * within about 5–10 s.
 */
@Injectable()
export class OffersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OffersService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private static readonly LOCK = 7_244_002;
  static readonly TICK_MS = 5_000;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly orders: OrdersService,
    private readonly trips: TripsService,
    private readonly eta: EtaService,
    private readonly notify: NotifyService,
    @Optional() private readonly incentives?: IncentivesService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.DISPATCH_TICKER === 'off') return;
    this.timer = setInterval(() => { void this.tick(); }, OffersService.TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private static settingsOf(cfg: any): OfferSettings {
    return {
      ...DEFAULT_OFFER_SETTINGS,
      waveSize: Number(cfg.offerWaveSize) || DEFAULT_OFFER_SETTINGS.waveSize,
      waveSec: Number(cfg.offerWaveSec) || DEFAULT_OFFER_SETTINGS.waveSec,
      alertSec: Number(cfg.offerAlertSec) || DEFAULT_OFFER_SETTINGS.alertSec,
      addonSec: Number(cfg.addonSec) || DEFAULT_OFFER_SETTINGS.addonSec,
    };
  }

  /**
   * "On your route": for each waiting order, the rider who is still at the
   * store with a planned trip it fits on (same area and direction, ready
   * together, extra distance within the limit). Cheapest extra km wins.
   */
  private async addons(
    pool: PlannedOrder[], riders: OfferRider[], cfg: any, now: number,
  ): Promise<Map<number, { riderId: number; tripId: number; extraKm: number }>> {
    const out = new Map<number, { riderId: number; tripId: number; extraKm: number }>();
    if (Number(cfg.batchMaxOrders) <= 1) return out;
    const holders = riders.filter((r) => r.state === 'assigned' && r.plannedOrders < r.capacity);
    if (!holders.length) return out;
    const kitchen = await this.trips.store();
    const rows = await this.ds.query(
      `SELECT t.id AS trip_id, t.rider_id, s.order_id
         FROM delivery_trips t JOIN trip_stops s ON s.trip_id = t.id
        WHERE t.status = 'planned' AND t.rider_id = ANY($1)
        ORDER BY t.id, s.seq`, [holders.map((h) => h.id)]);
    if (!rows.length) return out;
    const tripPool = await this.trips.poolOrders(rows.map((r: any) => Number(r.order_id)), now);
    const byId = new Map(tripPool.map((p) => [p.orderId, p]));
    const trips = new Map<number, { riderId: number; stops: PlannedOrder[] }>();
    for (const r of rows) {
      const t = Number(r.trip_id);
      if (!trips.has(t)) trips.set(t, { riderId: Number(r.rider_id), stops: [] });
      const p = byId.get(Number(r.order_id));
      if (p) trips.get(t)!.stops.push(p);
    }
    const ok = (p: PoolOrder) => Number.isFinite(p.dest.lat) && Number.isFinite(p.dest.lng);
    for (const p of pool) {
      if (!ok(p)) continue;
      let best: { riderId: number; tripId: number; extraKm: number } | null = null;
      for (const [tripId, t] of trips) {
        if (!t.stops.length || !t.stops.every(ok)) continue;
        /* one trip collects from one place */
        if (t.stops.some((x) => x.pickupKey !== p.pickupKey)) continue;
        const store = TripsService.originOf(t.stops, kitchen);
        if (!store) continue;
        const readies = [...t.stops.map((x) => x.readyAt), p.readyAt];
        if ((Math.max(...readies) - Math.min(...readies)) / 60_000 > Number(cfg.batchReadyGapMin)) continue;
        if (areaIssues([...t.stops, p], store, cfg).length) continue;
        const extraKm = insertionExtraKm(store, t.stops.map((x) => x.dest), p.dest);
        if (extraKm > Number(cfg.addonMaxKm)) continue;
        if (!best || extraKm < best.extraKm) best = { riderId: t.riderId, tripId, extraKm };
      }
      if (best) out.set(p.orderId, best);
    }
    return out;
  }

  /** Is offering switched on (Admin → Delivery settings)? */
  async enabled(): Promise<boolean> {
    const { cfg } = await this.eta.config();
    return cfg.riderOffers !== false;
  }

  /* ─────────────────────────── the loop ─────────────────────────── */

  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    const qr = this.ds.createQueryRunner();
    let locked = false;
    try {
      await qr.connect();
      const [l] = await qr.query(`SELECT pg_try_advisory_lock($1) AS ok`, [OffersService.LOCK]);
      locked = !!l?.ok;
      if (!locked) return;
      await this.pass(now);
    } catch (e: unknown) {
      this.logger.warn(`Offer pass failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      if (locked) await qr.query(`SELECT pg_advisory_unlock($1)`, [OffersService.LOCK]).catch(() => {});
      await qr.release().catch(() => {});
      this.running = false;
    }
  }

  /** One pass over every order waiting for a rider. Public for tests and tools. */
  async pass(now = Date.now()): Promise<{ rang: number; withdrawn: number; alerted: number }> {
    const out = { rang: 0, withdrawn: 0, alerted: 0 };
    const { cfg } = await this.eta.config();

    /* Offers for orders that left the pool (assigned by the kitchen, Porter,
       cancelled) stop ringing everywhere. */
    await this.ds.query(
      `UPDATE rider_offers ro
          SET status = 'taken', answered_at = now()
         FROM orders o
        WHERE ro.order_id = o.id AND ro.status = 'offered'
          AND (o.delivery_partner_id IS NOT NULL OR o.trip_id IS NOT NULL
               OR o.status NOT IN ('order_confirmed', 'preparing_food', 'food_ready')
               OR COALESCE(o.delivery_provider, 'in_house') <> 'in_house')`,
    );
    if (cfg.riderOffers === false) {
      await this.ds.query(
        `UPDATE rider_offers SET status = 'withdrawn', answered_at = now() WHERE status = 'offered'`);
      return out;
    }

    const ids: number[] = (await this.ds.query(POOL_SQL)).map((r: any) => Number(r.id));
    if (!ids.length) return out;

    /* An order back in the pool (Porter cancelled, rider handed it back) may
       still carry an old 'accepted' row; it must not block the next winner.
       Rows younger than 30 s are left alone: that winner is mid-claim. */
    await this.ds.query(
      `UPDATE rider_offers SET status = 'taken'
        WHERE order_id = ANY($1) AND status = 'accepted'
          AND answered_at < now() - interval '30 seconds'`, [ids]);

    const s = OffersService.settingsOf(cfg);
    const [store, mpk] = await Promise.all([this.trips.store(), this.eta.minPerKm(new Date(now))]);
    const [pool, riders, existing, meta] = await Promise.all([
      this.trips.poolOrders(ids, now),
      this.trips.riders(now),
      this.ds.query(
        `SELECT order_id, rider_id, status FROM rider_offers WHERE order_id = ANY($1)`, [ids]),
      this.ds.query(
        `SELECT id, order_number, offer_started_at, offer_alerted_at FROM orders WHERE id = ANY($1)`, [ids]),
    ]);
    const byOrder = new Map<number, { ringing: number[]; done: number[] }>();
    for (const e of existing) {
      const k = Number(e.order_id);
      if (!byOrder.has(k)) byOrder.set(k, { ringing: [], done: [] });
      /* Only a rider who SAID NO is done with this order. 'taken' / 'withdrawn'
         rows (lost a race, went offline, order came back to the pool) may
         ring again. */
      if (e.status === 'offered') byOrder.get(k)!.ringing.push(Number(e.rider_id));
      else if (e.status === 'declined') byOrder.get(k)!.done.push(Number(e.rider_id));
    }
    const info = new Map<number, any>(meta.map((m: any) => [Number(m.id), m]));
    const candidates = riders as unknown as OfferRider[];

    const addon = await this.addons(pool, candidates, cfg, now).catch(() => new Map());

    for (const p of pool) {
      const m = info.get(p.orderId);
      /* a partner kitchen's parcel: rank by who can reach THAT kitchen in time */
      const field = p.pickupKey === KITCHEN_KEY
        ? candidates
        : TripsService.atPickup(riders, TripsService.originOf([p], store), store, mpk, now) as unknown as OfferRider[];
      const ranked = rankForOffer(field, p.readyAt, p.codAmount, now, s).map((r) => r.id);
      const st = byOrder.get(p.orderId) || { ringing: [], done: [] };
      const fit = addon.get(p.orderId);
      const plan = planOffer(ranked, {
        startedAt: m?.offer_started_at ? new Date(m.offer_started_at).getTime() : null,
        ringing: st.ringing,
        done: st.done,
        alerted: !!m?.offer_alerted_at,
        preferred: fit?.riderId ?? null,
      }, now, s);

      if (plan.start) {
        await this.ds.query(
          `UPDATE orders SET offer_started_at = now() WHERE id = $1 AND offer_started_at IS NULL`, [p.orderId]);
      }
      if (plan.withdraw.length) {
        await this.ds.query(
          `UPDATE rider_offers SET status = 'withdrawn', answered_at = now()
            WHERE order_id = $1 AND rider_id = ANY($2) AND status = 'offered'`,
          [p.orderId, plan.withdraw]);
        out.withdrawn += plan.withdraw.length;
      }
      for (const riderId of plan.ring) {
        const isAddon = fit?.riderId === riderId;
        const r = await this.ds.query(
          `INSERT INTO rider_offers (order_id, rider_id, wave, addon_trip_id, extra_km)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (order_id, rider_id) DO UPDATE
              SET status = 'offered', wave = EXCLUDED.wave, offered_at = now(),
                  answered_at = NULL, reason = NULL,
                  addon_trip_id = EXCLUDED.addon_trip_id, extra_km = EXCLUDED.extra_km
            WHERE rider_offers.status IN ('taken', 'withdrawn')
           RETURNING id`,
          [p.orderId, riderId, plan.wave, isAddon ? fit!.tripId : null, isAddon ? fit!.extraKm : null]);
        if (r.length) out.rang++;
      }
      if (plan.alertKitchen) {
        const claimed = await this.ds.query(
          `UPDATE orders SET offer_alerted_at = now()
            WHERE id = $1 AND offer_alerted_at IS NULL RETURNING id`, [p.orderId]);
        if (claimed.length) {
          out.alerted++;
          try {
            await this.notify.noRiderAccepted(p.orderId, m?.order_number || `#${p.orderId}`, ranked.length);
          } catch { /* the Live Orders chip still shows it */ }
        }
      }
    }
    return out;
  }

  /* ─────────────────────────── rider actions ─────────────────────────── */

  /** Offers ringing for this rider right now, with what the order pays. */
  async forRider(riderId: number, now = Date.now()): Promise<RiderOfferView[]> {
    const rows = await this.ds.query(
      `SELECT ro.order_id, ro.wave, ro.offered_at, ro.addon_trip_id, ro.extra_km,
              o.order_number, o.delivery_address, o.distance_km, o.delivery_lat, o.delivery_lng,
              o.total, o.wallet_used, o.tip, o.status, o.ready_at, o.accepted_at, o.placed_at,
              o.prep_estimate_min, o.merchant_id, o.pickup_name, o.pickup_address, o.pickup_phone,
              o.pickup_lat, o.pickup_lng,
              b.name AS brand_name, o.brand_id,
              p.method AS pay_method, p.status AS pay_status,
              (SELECT COALESCE(SUM(quantity), 0) FROM order_items oi WHERE oi.order_id = o.id)::int AS items
         FROM rider_offers ro
         JOIN orders o ON o.id = ro.order_id
         LEFT JOIN brands b ON b.id = o.brand_id
         LEFT JOIN LATERAL (SELECT method, status FROM payments WHERE order_id = o.id ORDER BY id DESC LIMIT 1) p ON true
        WHERE ro.rider_id = $1 AND ro.status = 'offered'
        ORDER BY ro.offered_at`,
      [riderId]);
    if (!rows.length) return [];
    const { settings, cfg } = await this.eta.config();
    const store = await this.trips.store();
    const pick = await pickupPoint(this.ds).catch(() => null);
    const ours = pick ? { name: pick.name, address: pick.address, lat: pick.lat, lng: pick.lng, mapsUrl: pick.mapsUrl } : null;
    const [me] = await this.ds.query(`SELECT current_lat, current_lng FROM delivery_partners WHERE id = $1`, [riderId]);
    const defaultPrep = Number(settings.avgPrepMinutes) || 20;
    const schemes = this.incentives ? await this.incentives.schemes() : [];
    return rows.map((o: any) => {
      const partner = merchantPickupOf(o);
      const pickup = partner
        ? { name: partner.name, address: partner.address, lat: partner.lat, lng: partner.lng, mapsUrl: partner.mapsUrl }
        : ours;
      const from = partner && partner.lat != null ? { lat: partner.lat, lng: Number(partner.lng) } : store;
      const km = o.distance_km != null
        ? Number(o.distance_km)
        : from && o.delivery_lat != null
          ? Math.round(estimateRoadKm(from, { lat: Number(o.delivery_lat), lng: Number(o.delivery_lng) }) * 10) / 10
          : null;
      const pickupKm = partner && partner.lat != null && me?.current_lat != null
        ? Math.round(estimateRoadKm({ lat: Number(me.current_lat), lng: Number(me.current_lng) }, { lat: partner.lat, lng: Number(partner.lng) }) * 10) / 10
        : null;
      const cash = o.pay_method === 'cod' && o.pay_status === 'pending'
        ? Math.max(0, Number(o.total) - Number(o.wallet_used || 0)) : 0;
      const readyAt = TripsService.readyAtOf(o, defaultPrep, now);
      const addon = o.addon_trip_id != null;
      const extraKm = o.extra_km != null ? Number(o.extra_km) : null;
      /* Phase 2: peak / rain / long-distance bonuses the rider gets if they take it now. */
      const bonuses = perOrderBonuses(schemes, { at: new Date(now), distanceKm: km })
        .map((b) => ({ label: b.label, amount: b.amount }));
      const bonus = bonuses.reduce((t, b) => t + b.amount, 0);
      const pay = Math.round((offerPay(Number(settings.riderBaseFare) || 0, Number(settings.riderPerKmPay) || 0, km, Number(o.tip) || 0)
        + (addon ? Number(cfg.batchBonus) || 0 : 0) + bonus) * 100) / 100;
      const readyIn = Math.max(0, Math.round((readyAt - now) / 60_000));
      const money = cash > 0 ? `Collect ₹${Math.round(cash)} cash` : 'Paid online';
      const bonusText = bonuses.length ? ` · incl. ${bonuses.map((b) => `₹${b.amount} ${b.label}`).join(' + ')}` : '';
      const alarmTitle = addon
        ? `On your route: ${o.order_number} · +₹${pay}`
        : `New ${Number(o.brand_id) > 1 && o.brand_name ? `${o.brand_name} ` : ''}order ${o.order_number} · earn ₹${pay}`;
      const alarmText = addon
        ? `${extraKm ? `+${extraKm} km on your trip` : 'On the way of your trip'} · ${money} · same pickup${bonusText}`
        : `Pick up at ${pickup?.name || 'the kitchen'}${pickupKm != null ? ` (${pickupKm} km from you)` : ''}${km != null ? ` · ${km} km to customer` : ''} · ${money}`
          + (readyIn ? ` · ready in ${readyIn} min` : ' · food ready') + bonusText;
      return {
        orderId: Number(o.order_id),
        orderNumber: o.order_number,
        wave: Number(o.wave),
        offeredAt: new Date(o.offered_at).toISOString(),
        address: o.delivery_address ?? null,
        area: null,
        distanceKm: km,
        cashToCollect: Math.round(cash),
        pay,
        bonuses,
        addon,
        extraKm,
        pickup,
        partner: !!partner,
        pickupKm,
        /* multi-brand: which of our brands' bag (partner parcels have none) */
        brand: o.merchant_id != null ? null : o.brand_name ?? null,
        alarmTitle,
        alarmText,
        items: Number(o.items) || 0,
        readyInMin: readyIn,
        status: o.status,
      };
    });
  }

  /**
   * First tap wins. Two guards make the race safe: a unique index allows one
   * 'accepted' offer per order, and the order row is claimed only while it
   * still has no rider (the kitchen may assign by hand at the same moment).
   */
  async accept(orderId: number, riderId: number) {
    const mine = await this.ds.query(
      `SELECT status, wave, addon_trip_id FROM rider_offers WHERE order_id = $1 AND rider_id = $2`, [orderId, riderId]);
    if (!mine.length || mine[0].status !== 'offered') {
      throw new ConflictException(
        mine[0]?.status === 'taken' ? 'Another rider already took this order.' : 'This offer is no longer open.');
    }
    try {
      const won = await this.ds.query(
        `UPDATE rider_offers SET status = 'accepted', answered_at = now()
          WHERE order_id = $1 AND rider_id = $2 AND status = 'offered' RETURNING id`, [orderId, riderId]);
      if (!won.length) throw new ConflictException('This offer is no longer open.');
    } catch (e: any) {
      if (e?.code === '23505' || /one_winner/.test(String(e?.message))) {
        await this.ds.query(
          `UPDATE rider_offers SET status = 'taken', answered_at = now()
            WHERE order_id = $1 AND rider_id = $2 AND status = 'offered'`, [orderId, riderId]);
        throw new ConflictException('Another rider already took this order.');
      }
      throw e;
    }

    const claimed = await this.ds.query(
      `UPDATE orders SET delivery_partner_id = $2, rider_accepted_at = now()
        WHERE id = $1 AND delivery_partner_id IS NULL AND trip_id IS NULL
          AND status IN ('order_confirmed', 'preparing_food', 'food_ready')
        RETURNING id`, [orderId, riderId]);
    if (!claimed.length) {
      await this.ds.query(
        `UPDATE rider_offers SET status = 'taken' WHERE order_id = $1 AND rider_id = $2`, [orderId, riderId]);
      throw new ConflictException('The kitchen has already arranged this order.');
    }

    try {
      // Same rider → keeps rider_accepted_at; puts it on their trip (batches with an open one).
      /* An add-on joins the exact trip it was offered for, if that trip is still at the store. */
      const addonTrip = mine[0].addon_trip_id != null
        ? (await this.ds.query(
            `SELECT id FROM delivery_trips WHERE id = $1 AND rider_id = $2 AND status = 'planned'`,
            [mine[0].addon_trip_id, riderId]))[0]
        : null;
      await this.orders.assignRider(orderId, riderId,
        { source: 'offer', tripId: addonTrip ? Number(addonTrip.id) : undefined });
      /* The claim above set the rider before assignRider ran, so it saw "same
         rider": price this rider's bonuses fresh (not an earlier rider's). */
      await this.incentives?.quoteOrder(orderId);
      await this.ds.query(
        `UPDATE orders SET rider_accepted_at = COALESCE(rider_accepted_at, now()) WHERE id = $1`, [orderId]);
      /* An add-on joining a trip whose rider is already at the store: so is this bag. */
      await this.ds.query(
        `UPDATE orders o SET rider_at_store_at = t.at
           FROM (SELECT MAX(rider_at_store_at) AS at FROM orders
                  WHERE trip_id = (SELECT trip_id FROM orders WHERE id = $1) AND id <> $1) t
          WHERE o.id = $1 AND o.rider_at_store_at IS NULL AND t.at IS NOT NULL`, [orderId]).catch(() => {});
    } catch (e: unknown) {
      // e.g. cash cap reached since the offer rang: hand it back to the others.
      await this.ds.query(
        `UPDATE orders SET delivery_partner_id = NULL, rider_accepted_at = NULL
          WHERE id = $1 AND delivery_partner_id = $2 AND trip_id IS NULL`, [orderId, riderId]);
      await this.ds.query(
        `UPDATE rider_offers SET status = 'withdrawn', reason = $3
          WHERE order_id = $1 AND rider_id = $2`,
        [orderId, riderId, (e instanceof Error ? e.message : 'could not assign').slice(0, 120)]);
      throw new BadRequestException(e instanceof Error ? e.message : 'Could not give you this order.');
    }

    await this.ds.query(
      `UPDATE rider_offers SET status = 'taken', answered_at = now()
        WHERE order_id = $1 AND status = 'offered'`, [orderId]);
    return { ok: true, orderId, wave: Number(mine[0].wave) };
  }

  async decline(orderId: number, riderId: number, reason?: string) {
    const why = (reason || '').replace(/\s+/g, ' ').trim().slice(0, 120) || null;
    await this.ds.query(
      `UPDATE rider_offers SET status = 'declined', answered_at = now(), reason = $3
        WHERE order_id = $1 AND rider_id = $2 AND status = 'offered'`, [orderId, riderId, why]);
    return { ok: true, orderId };
  }

  /** Live Orders: who is ringing for each waiting order. */
  async board(): Promise<Record<number, { ringing: number; declined: number; startedAt: string | null; alerted: boolean }>> {
    const rows = await this.ds.query(
      `SELECT o.id, o.offer_started_at, o.offer_alerted_at,
              COUNT(ro.*) FILTER (WHERE ro.status = 'offered')::int  AS ringing,
              COUNT(ro.*) FILTER (WHERE ro.status = 'declined')::int AS declined
         FROM orders o
         LEFT JOIN rider_offers ro ON ro.order_id = o.id
        WHERE o.offer_started_at IS NOT NULL
          AND o.delivery_partner_id IS NULL AND o.trip_id IS NULL
          AND o.status IN ('order_confirmed', 'preparing_food', 'food_ready')
        GROUP BY o.id`);
    const out: Record<number, any> = {};
    for (const r of rows) {
      out[Number(r.id)] = {
        ringing: Number(r.ringing), declined: Number(r.declined),
        startedAt: r.offer_started_at ? new Date(r.offer_started_at).toISOString() : null,
        alerted: !!r.offer_alerted_at,
      };
    }
    return out;
  }
}
