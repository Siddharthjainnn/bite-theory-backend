import { ForbiddenException, Logger, Optional,
  Injectable, NotFoundException, BadRequestException,
} from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Order } from './order.entity';
import { pickupPoint, pickupsFor } from '../common/pickup.util';
import { eventForStatus } from '../merchants/merchant.algo';
import { queueMerchantEvent } from '../merchants/merchant-events';
import { IncentivesService } from '../incentives/incentives.service';
import { RiderPayService } from '../riderpay/riderpay.service';
import { OrderStatusHistory } from './order-status-history.entity';
import {
  CreateOrderDto, UpdateOrderDto, UpdateOrderStatusDto, CheckoutDto, CreatePaymentDto,
} from './dto';
import { computeCouponDiscount } from '../coupons/coupon.util';
import { RazorpayService } from './razorpay.service';
import { haversineKm } from '../common/geo.util';
import { RoadDistanceService, estimateRoadKm, orderFactor, roadFactor } from '../common/road-distance.service';
import { MailService } from '../common/mail.service';
import { SettingsService } from '../settings/settings.service';
import { ThaliService } from '../thali/thali.service';
import { ScratchService } from '../scratch/scratch.service';
import { FlashService } from '../flash/flash.service';
import { assertTransition, assertRiderMaySet } from './order-status.machine';
import { DeliveryPartnerService } from '../delivery_partners/delivery_partners.service';
import { BookExternalCourierDto } from './dto';
import {
  attachToTrip, detachFromTrip, markStopDelivered, markTripPickedUp, refreshRiderAvailability,
} from '../delivery/trip.sql';
import { EtaService } from '../delivery/eta.service';
import { makegoodFor, normalizeDispatch } from '../delivery/dispatch.algo';
import { NotifyService } from '../notify/notify.service';
import {
  bookingError, buildDispatchSheet, isExternal, publicCourier, safeTrackingUrl,
  CANCELLABLE_BOOKING_STATUSES,
} from './courier.util';
import { returned } from '../common/sql.util';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);
  constructor(
    @InjectRepository(Order) private repo: Repository<Order>,
    @InjectRepository(OrderStatusHistory) private historyRepo: Repository<OrderStatusHistory>,
    @InjectDataSource() private dataSource: DataSource,
    private readonly razorpay: RazorpayService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly thali: ThaliService,
    private readonly scratch: ScratchService,
    private readonly flash: FlashService,
    private readonly partners: DeliveryPartnerService,
    private readonly eta: EtaService,
    private readonly notify: NotifyService,
    @Optional() private readonly incentives?: IncentivesService,
    @Optional() private readonly riderPay?: RiderPayService,
    @Optional() private readonly road?: RoadDistanceService,
  ) {}

  async findAll(filters: { userId?: number; deliveryPartnerId?: number; active?: boolean; brandId?: number } = {}) {
    const qb = this.repo.createQueryBuilder('o').orderBy('o.placed_at', 'DESC');
    if (filters.brandId) qb.andWhere('o.brand_id = :bid', { bid: filters.brandId });
    if (filters.userId) qb.andWhere('o.user_id = :uid', { uid: filters.userId });
    if (filters.deliveryPartnerId) qb.andWhere('o.delivery_partner_id = :pid', { pid: filters.deliveryPartnerId });
    if (filters.active) qb.andWhere(`o.status NOT IN ('delivered','cancelled')`);
    /* The kitchen's board shows our own orders. Partner kitchens' deliveries
       are under Admin → Merchants (riders still see theirs). */
    if (!filters.deliveryPartnerId && !filters.userId) qb.andWhere('o.merchant_id IS NULL');
    const rows = await qb.getMany();

    /* Admin needs the customer's name + mobile + address on the order list so the
       new-order popup can show who ordered and where. (Rider path below has its
       own scoped attach.) Only for admin view — not the rider-filtered list. */
    if (!filters.deliveryPartnerId && rows.length) {
      const ids = rows.map((r) => r.id);
      const custs = await this.dataSource.query(
        `SELECT o.id AS order_id, u.first_name, u.last_name, u.mobile
           FROM orders o JOIN users u ON u.id = o.user_id
          WHERE o.id = ANY($1)`, [ids]);
      const cby = new Map<number, any>(custs.map((c: any) => [Number(c.order_id), c]));
      rows.forEach((r) => {
        const c = cby.get(Number(r.id));
        (r as any).customerName = c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() || null : null;
        (r as any).customerMobile = c?.mobile ?? null;
        (r as any).zone = OrdersService.zoneForPincode(
          OrdersService.pincodeFromAddress((r as any).deliveryAddress));
      });
      /* takeaway orders: which outlet the customer collects from */
      const pickupIds = [...new Set(rows.map((r) => r.pickupOutletId).filter((x) => x != null))];
      if (pickupIds.length) {
        const outs = await this.dataSource.query(
          `SELECT id, name FROM outlets WHERE id = ANY($1)`, [pickupIds]);
        const oby = new Map<number, string>(outs.map((x: any) => [Number(x.id), x.name]));
        rows.forEach((r) => {
          if (r.pickupOutletId != null) (r as any).pickupOutletName = oby.get(Number(r.pickupOutletId)) ?? null;
        });
      }
    }

    /* riders must never see the handoff OTP — only the customer gets it (§4.5) */
    if (filters.deliveryPartnerId) {
      rows.forEach((r) => { (r as any).deliveryOtp = null; });

      /* A rider standing at the door needs to know two things this payload
         didn't carry: is this cash, and how much? Attach the live payment
         state so the app can show "collect ₹420" vs "already paid". */
      if (rows.length) {
        const ids = rows.map((r) => r.id);
        const pays = await this.dataSource.query(
          `SELECT order_id, method, status FROM payments WHERE order_id = ANY($1)`, [ids]);
        const byOrder = new Map<number, any>(
          pays.map((p: any) => [Number(p.order_id), p]));

        const qrs = await this.dataSource.query(
          `SELECT order_id FROM order_qr_payments
            WHERE order_id = ANY($1) AND status = 'active' AND close_by > now()`, [ids]);
        const qrOpen = new Set<number>(qrs.map((q: any) => Number(q.order_id)));

        /* Bug #77: a rider who can't find the door had no way to call the
           customer. Attach the customer's name + mobile — but ONLY for the
           rider assigned to that order, and ONLY while it's still in flight
           (never on delivered/cancelled history), so contact details aren't
           retained beyond the delivery. */
        const custs = await this.dataSource.query(
          `SELECT o.id AS order_id, COALESCE(u.first_name, o.drop_name) AS first_name,
                  CASE WHEN u.id IS NULL THEN NULL ELSE u.last_name END AS last_name,
                  COALESCE(u.mobile, o.drop_phone) AS mobile
             FROM orders o LEFT JOIN users u ON u.id = o.user_id
            WHERE o.id = ANY($1)
              AND o.delivery_partner_id = $2
              AND o.status NOT IN ('delivered','cancelled')`,
          [ids, filters.deliveryPartnerId]);
        const custByOrder = new Map<number, any>(
          custs.map((c: any) => [Number(c.order_id), c]));

        rows.forEach((r: any) => {
          const p = byOrder.get(Number(r.id));
          const owed = Math.max(Number(r.total) - Number(r.walletUsed || 0), 0);
          r.paymentMethod = p?.method ?? null;
          r.paymentStatus = p?.status ?? null;
          // Cash the rider must physically collect. Zero once paid (incl. by QR).
          r.cashToCollect = (p?.method === 'cod' && p?.status === 'pending') ? owed : 0;
          r.qrOpen = qrOpen.has(Number(r.id));

          const c = custByOrder.get(Number(r.id));
          r.customerName = c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() : null;
          r.customerMobile = c?.mobile ?? null;
        });
      }
    }
    return rows;
  }

  /**
   * DISABLED: rider self-accept flow is turned off. Dispatch is admin-only now
   * (see assignRider). Kept returning an empty list so any stale rider client
   * that still polls this endpoint simply sees nothing to pick up.
   */
  async availableForRiders() {
    return [] as Order[];
  }

  /**
   * DISABLED: riders can no longer claim orders themselves. The admin assigns a
   * specific rider via assignRider(). This method is intentionally blocked so an
   * old rider app hitting POST /orders/:id/accept can't create assignments.
   */
  async acceptOrder(_orderId: number, _partnerId: number): Promise<never> {
    throw new ForbiddenException(
      'Self-accept is disabled. Orders are dispatched by the admin.');
  }

  /**
   * Admin dispatch: attach a SPECIFIC rider to an order and move it to
   * assigned_to_delivery. Supports reassigning (frees the previous rider).
   */
  async assignRider(
    orderId: number, partnerId: number,
    opts: { tripId?: number; source?: 'admin' | 'suggested' | 'auto' | 'offer' } = {},
  ) {
    const order = await this.findOne(orderId);
    if (['delivered', 'cancelled'].includes(order.status)) {
      throw new BadRequestException(`Order is already ${order.status}.`);
    }
    if (order.fulfillment === 'pickup') {
      throw new BadRequestException('This is a takeaway order: the customer collects it, no rider needed.');
    }

    const rider = await this.dataSource.query(
      `SELECT id, name, is_active, capacity FROM delivery_partners WHERE id = $1`, [partnerId]);
    if (!rider.length || rider[0].is_active === false) {
      throw new BadRequestException('That rider is not active.');
    }

    /* ── CASH CAP ────────────────────────────────────────────────────────
       A rider already holding a pile of your undeposited cash must not be
       handed another cash order. This is the control that actually forces the
       money back — reports alone never do.

       It only applies to COD. A prepaid order carries no cash risk, so a
       capped-out rider can still deliver those and keep earning. Otherwise you
       punish the rider for a problem they can fix by depositing.

       Admin can override with `force` (see controller) for genuine edge cases. */
    const cod = await this.dataSource.query(
      `SELECT 1 FROM payments
        WHERE order_id = $1 AND method = 'cod' AND status = 'pending' LIMIT 1`, [orderId]);
    if (cod.length) {
      /* Daily pay: cash the rider holds is netted against pay we owe them, so
         the cap applies to what they actually owe (cash − unpaid pay). */
      const cash = await this.partners.cashExposure(partnerId);
      const cap = DeliveryPartnerService.cashCap();
      if (cash >= cap) {
        throw new BadRequestException(
          `${rider[0].name} owes ₹${cash.toFixed(0)} of cash after their pay (cap ₹${cap}). ` +
          `Take their deposit, or assign a rider with room. They can still take prepaid orders.`);
      }
    }

    const previousRider = order.deliveryPartnerId && Number(order.deliveryPartnerId) !== partnerId
      ? Number(order.deliveryPartnerId) : null;

    /* A new rider must accept it (their phone rings); a re-save for the same
       rider keeps their earlier answer. */
    const riderChanged = Number(order.deliveryPartnerId) !== partnerId;
    if (riderChanged) order.riderAcceptedAt = null;
    order.riderRejectedNote = null;
    order.deliveryPartnerId = partnerId;
    /* Switching from a Porter booking to our own rider: the order is ours to
       carry again, so the stale courier details must not linger on the
       customer's tracking page. (Cancel the Porter booking on porter.in.) */
    if (isExternal(order.deliveryProvider)) this.clearExternal(order);
    /* A rider can be RESERVED while the food is still cooking (trips are
       planned ahead). Jumping the order to assigned_to_delivery then would skip
       the kitchen's "Food ready" step, so the status only moves from Ready. */
    const reservedEarly = ['order_received', 'order_confirmed', 'preparing_food'].includes(order.status);
    if (!reservedEarly && !['out_for_delivery', 'arriving_soon'].includes(order.status)) {
      order.status = 'assigned_to_delivery';
    }
    const saved = await this.repo.save(order);

    /* Put it on the rider's trip (their open one if it has room, else a new
       one), then recompute who is free. Replaces the old flag flips that freed
       a rider who still had a second bag on the bike. */
    try {
      await attachToTrip(this.dataSource, orderId, partnerId, {
        tripId: opts.tripId, capacity: Number(rider[0].capacity) || 2,
        source: opts.source === 'offer' ? 'auto' : opts.source,
      });
    } catch (e: unknown) {
      throw new BadRequestException(e instanceof Error ? e.message : 'Could not add the order to that trip.');
    }
    await refreshRiderAvailability(this.dataSource, partnerId);
    await refreshRiderAvailability(this.dataSource, previousRider);
    /* Phase 2: fix this order's per-order bonuses (peak / rain / long
       distance) for the rider taking it, so they are what the offer showed. */
    if (this.incentives) await this.incentives.quoteOrder(orderId, !riderChanged);

    const by = opts.source === 'auto' ? 'auto-dispatch'
      : opts.source === 'offer' ? 'accepting the ring offer' : 'admin';
    await this.historyRepo.save(this.historyRepo.create({
      orderId,
      status: saved.status,
      note: reservedEarly
        ? `${rider[0].name || 'Rider #' + partnerId} reserved by ${by} (food still cooking)`
        : `Assigned to ${rider[0].name || 'rider #' + partnerId} by ${by}`,
    }));

    if (saved.merchantId) {
      void queueMerchantEvent(this.dataSource, orderId, 'delivery.rider_assigned',
        { dedupe: `${orderId}:delivery.rider_assigned:${partnerId}` });
    }
    if (saved.userId) {
      await this.dataSource.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app','🛵 Rider assigned',$3,true)`,
        [saved.userId, orderId,
         `Order ${saved.orderNumber}: ${rider[0].name || 'a rider'} is handling your delivery.`]);
    }
    return this.findOneFull(orderId);
  }

  /* ═══════════════ RIDER ACCEPT / REJECT ═══════════════════════════════════
     The rider's phone rings (alarm) for every order assigned to them until
     they answer. Accept just records it. Reject (only before pickup) hands
     the order back: no rider, off the trip, back to "Food ready" if it was
     ready, a note on Live Orders, and a WhatsApp alert to the kitchen. */

  private async riderOwned(orderId: number, riderId: number) {
    const order = await this.findOne(orderId);
    if (!riderId || Number(order.deliveryPartnerId) !== Number(riderId)) {
      throw new ForbiddenException('This order is not assigned to you.');
    }
    if (['delivered', 'cancelled'].includes(order.status)) {
      throw new BadRequestException(`Order is already ${order.status}.`);
    }
    return order;
  }

  async riderAccept(orderId: number, riderId: number) {
    const order = await this.riderOwned(orderId, riderId);
    if (!order.riderAcceptedAt) {
      await this.dataSource.query(
        `UPDATE orders SET rider_accepted_at = now(), rider_rejected_note = NULL
          WHERE id = $1 AND rider_accepted_at IS NULL`, [orderId]);
      await this.historyRepo.save(this.historyRepo.create({
        orderId, status: order.status, note: 'Rider accepted the order',
      }));
    }
    return { ok: true, orderId, accepted: true };
  }

  async riderReject(orderId: number, riderId: number, reason?: string) {
    const order = await this.riderOwned(orderId, riderId);
    if (['out_for_delivery', 'arriving_soon'].includes(order.status)) {
      throw new BadRequestException(
        'You have already picked up this order. Call the kitchen if you cannot deliver it.');
    }
    const [r] = await this.dataSource.query(
      `SELECT name FROM delivery_partners WHERE id = $1`, [riderId]);
    const who = r?.name || `Rider #${riderId}`;
    const why = (reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const note = `${who} rejected${why ? `: ${why}` : ''}`.slice(0, 200);

    await detachFromTrip(this.dataSource, orderId);
    await this.dataSource.query(
      `UPDATE orders
          SET delivery_partner_id = NULL, trip_id = NULL,
              rider_accepted_at = NULL, rider_rejected_note = $2, rider_at_store_at = NULL,
              status = CASE WHEN status = 'assigned_to_delivery' THEN 'food_ready' ELSE status END,
              updated_at = now()
        WHERE id = $1`, [orderId, note]);
    await refreshRiderAvailability(this.dataSource, riderId);
    /* Ring offers start over for it (this rider is never offered it again). */
    try {
      await this.dataSource.query(
        `INSERT INTO rider_offers (order_id, rider_id, status, answered_at, reason)
         VALUES ($1, $2, 'declined', now(), $3)
         ON CONFLICT (order_id, rider_id)
         DO UPDATE SET status = 'declined', answered_at = now(), reason = EXCLUDED.reason`,
        [orderId, riderId, why || 'rejected after accepting']);
      await this.dataSource.query(
        `UPDATE orders SET offer_started_at = NULL, offer_alerted_at = NULL WHERE id = $1`, [orderId]);
    } catch { /* offers not migrated yet */ }
    const [now] = await this.dataSource.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    await this.historyRepo.save(this.historyRepo.create({
      orderId, status: now?.status || order.status, note,
    }));
    try { await this.notify.riderRejected(orderId, order.orderNumber, who, why); } catch { /* alert is best-effort */ }
    if (order.merchantId) {
      void queueMerchantEvent(this.dataSource, orderId, 'delivery.rider_unassigned',
        { dedupe: `${orderId}:delivery.rider_unassigned:${riderId}:${Date.now()}` });
    }
    return { ok: true, orderId, rejected: true };
  }

  /* ═══════════════ RIDER JOURNEY ═════════════════════════════════════════
     The app walks the rider through: go to store → at store → picked up →
     go to customer → at customer → delivered. Arrivals are recorded with how
     far the phone was (kitchen + history see it); a tap is accepted anywhere,
     because GPS indoors can be off by a few hundred metres. */

  private static metresBetween(lat: number | undefined, lng: number | undefined, pLat: number | null, pLng: number | null) {
    if (lat == null || lng == null || pLat == null || pLng == null || !Number.isFinite(Number(lat))) return null;
    return Math.round(haversineKm(Number(lat), Number(lng), pLat, pLng) * 1000);
  }

  async riderAtStore(orderId: number, riderId: number, lat?: number, lng?: number) {
    const order = await this.riderOwned(orderId, riderId);
    const p = (await pickupsFor(this.dataSource, [orderId])).get(orderId) || await pickupPoint(this.dataSource);
    const m = OrdersService.metresBetween(lat, lng, p.lat, p.lng);
    /* The whole trip is at the store, not just this bag. */
    const ids: { id: string }[] = await this.dataSource.query(
      `UPDATE orders SET rider_at_store_at = COALESCE(rider_at_store_at, now())
        WHERE delivery_partner_id = $1 AND status NOT IN ('delivered', 'cancelled', 'out_for_delivery', 'arriving_soon')
          AND (id = $2 OR ($3::bigint IS NOT NULL AND trip_id = $3))
        RETURNING id`, [riderId, orderId, order.tripId ?? null]).then(returned);
    for (const r of ids) {
      await this.historyRepo.save(this.historyRepo.create({
        orderId: Number(r.id), status: order.status,
        note: `Rider at ${p.name}${m != null ? ` (${m} m away)` : ''}`,
      }));
      if (order.merchantId) void queueMerchantEvent(this.dataSource, Number(r.id), 'delivery.at_pickup');
    }
    return { ok: true, orders: ids.map((r) => Number(r.id)), metres: m };
  }

  async riderAtCustomer(orderId: number, riderId: number, lat?: number, lng?: number) {
    const order = await this.riderOwned(orderId, riderId);
    const m = OrdersService.metresBetween(lat, lng,
      order.deliveryLat != null ? Number(order.deliveryLat) : null,
      order.deliveryLng != null ? Number(order.deliveryLng) : null);
    if (!order.riderAtCustomerAt) {
      await this.dataSource.query(
        `UPDATE orders SET rider_at_customer_at = now() WHERE id = $1 AND rider_at_customer_at IS NULL`, [orderId]);
      await this.historyRepo.save(this.historyRepo.create({
        orderId, status: order.status, note: `Rider arrived at the customer${m != null ? ` (${m} m away)` : ''}`,
      }));
      if (order.merchantId) void queueMerchantEvent(this.dataSource, orderId, 'delivery.at_drop');
    }
    const { cfg } = await this.settingsDispatch();
    return { ok: true, metres: m, waitMin: cfg.customerWaitMin };
  }

  static readonly ISSUE_TEXT: Record<string, string> = {
    unreachable: 'Customer not answering',
    wrong_address: 'Wrong or unclear address',
    damaged: 'Food damaged or spilled',
    other: 'Delivery problem',
  };

  async riderIssue(orderId: number, riderId: number, kind: string, note?: string) {
    const order = await this.riderOwned(orderId, riderId);
    const k = OrdersService.ISSUE_TEXT[kind] ? kind : 'other';
    const text = (note || '').replace(/\s+/g, ' ').trim().slice(0, 150);
    const line = `${OrdersService.ISSUE_TEXT[k]}${text ? `: ${text}` : ''}`.slice(0, 200);
    await this.dataSource.query(
      `UPDATE orders SET delivery_issue = $2, delivery_issue_note = $3, delivery_issue_at = now() WHERE id = $1`,
      [orderId, k, line]);
    await this.historyRepo.save(this.historyRepo.create({ orderId, status: order.status, note: `Rider: ${line}` }));
    try { await this.notify.deliveryIssue(orderId, order.orderNumber, line); } catch { /* best-effort */ }
    if (order.merchantId) {
      void queueMerchantEvent(this.dataSource, orderId, 'delivery.issue', { dedupe: `${orderId}:delivery.issue:${Date.now()}`, note: line });
    }
    return { ok: true, orderId, issue: k };
  }

  private async settingsDispatch() {
    return { cfg: normalizeDispatch((await this.settings.get()).dispatchConfig) };
  }

  /* ═══════════════ EXTERNAL COURIER (Porter) ═══════════════════════════════
     The kitchen books a Porter two-wheeler on porter.in when no house rider is
     free. These three calls make that a first-class dispatch instead of a
     workaround:
       GET   /orders/:id/dispatch-sheet   everything to copy into Porter
       PATCH /orders/:id/book-courier     record the booking (re-call to update)
       PATCH /orders/:id/cancel-courier   undo it before pickup
     The state machine is untouched; an external booking simply satisfies the
     "someone is carrying this" check that used to require delivery_partner_id. */

  /** Rider's drive back to the kitchen from this order's door, in minutes. */
  private returnMinutes(cfg: any, order: Order): number | null {
    if (cfg.storeLat == null || order.deliveryLat == null) return null;
    const km = haversineKm(Number(order.deliveryLat), Number(order.deliveryLng),
      Number(cfg.storeLat), Number(cfg.storeLng)) * roadFactor();
    return km * (60 / normalizeDispatch(cfg.dispatchConfig).defaultSpeedKmph);
  }

  /**
   * Phase 5: late make-good. Delivered well past the promise -> a wallet credit
   * and an apology, automatically, once per order. Off until an amount is set.
   * The UPDATE ... WHERE late_makegood_at IS NULL is the idempotency lock:
   * a retried "delivered" can never pay twice.
   */
  private async lateMakegood(order: Order) {
    /* a takeaway is "late" only if the customer came late — never credit it */
    if (order.fulfillment === 'pickup') return;
    if (!order.userId || !order.deliveredAt || !order.promisedAt) return;
    const cfg = normalizeDispatch((await this.settings.get()).dispatchConfig);
    const amount = makegoodFor(new Date(order.deliveredAt).getTime(), new Date(order.promisedAt).getTime(), cfg);
    if (amount <= 0) return;
    const claimed = returned(await this.dataSource.query(
      `UPDATE orders SET late_makegood_at = now() WHERE id = $1 AND late_makegood_at IS NULL RETURNING id`,
      [order.id]));
    if (!claimed.length) return;
    const lateBy = Math.round((new Date(order.deliveredAt).getTime() - new Date(order.promisedAt).getTime()) / 60000);
    await this.dataSource.query(
      `UPDATE users SET wallet_balance = COALESCE(wallet_balance,0) + $1, updated_at = now() WHERE id = $2`,
      [amount, order.userId]);
    await this.dataSource.query(
      `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
       VALUES ($1,'credit',$2,$3,$4)`,
      [order.userId, amount, `Sorry we were ${lateBy} min late on ${order.orderNumber}`, order.id]);
    await this.dataSource.query(
      `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
       VALUES ($1,$2,'in_app','🙏 Sorry for the wait',$3,true)`,
      [order.userId, order.id,
       `Order ${order.orderNumber} arrived ${lateBy} min after we promised. We've added ₹${amount} to your wallet.`]);
    void this.notify.madeGood(Number(order.id), amount, lateBy);
  }

  private clearExternal(order: Order) {
    order.deliveryProvider = 'in_house';
    order.externalRef = null;
    order.externalTrackingUrl = null;
    order.externalRiderName = null;
    order.externalRiderPhone = null;
    order.externalFee = null;
    order.externalBookedAt = null;
  }

  /** Pickup + drop details, pre-formatted for copy-paste into porter.in. */
  async dispatchSheet(orderId: number) {
    const order = await this.findOne(orderId);
    const [cust, addr, pay, cfg] = await Promise.all([
      this.dataSource.query(
        `SELECT first_name, last_name, mobile FROM users WHERE id = $1`, [order.userId]),
      order.addressId
        ? this.dataSource.query(
            `SELECT landmark, pincode, city FROM addresses WHERE id = $1`, [order.addressId])
        : Promise.resolve([]),
      this.dataSource.query(
        `SELECT method, status FROM payments WHERE order_id = $1 ORDER BY id DESC LIMIT 1`, [orderId]),
      this.settings.get(),
    ]);
    const c = cust[0];
    const inv: any = (cfg as any).invoiceConfig || {};
    const land: any = (cfg as any).landingContent || {};

    return {
      ...buildDispatchSheet({
        orderNumber: order.orderNumber || `#${orderId}`,
        status: order.status,
        total: Number(order.total),
        walletUsed: Number(order.walletUsed || 0),
        deliveryAddress: order.deliveryAddress,
        deliveryLat: order.deliveryLat != null ? Number(order.deliveryLat) : null,
        deliveryLng: order.deliveryLng != null ? Number(order.deliveryLng) : null,
        deliveryInstructions: order.deliveryInstructions,
        customer: {
          name: c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() || null : null,
          mobile: c?.mobile ?? null,
        },
        address: addr[0] || null,
        store: {
          name: inv.brandName || land.brandName || null,
          phone: inv.phone || land.phone || null,
          address: cfg.storeAddress || inv.addressLine || null,
          lat: cfg.storeLat != null ? Number(cfg.storeLat) : null,
          lng: cfg.storeLng != null ? Number(cfg.storeLng) : null,
        },
        payment: pay[0] || null,
      }),
      status: order.status,
      provider: order.deliveryProvider || 'in_house',
      booking: isExternal(order.deliveryProvider) ? {
        externalRef: order.externalRef, trackingUrl: order.externalTrackingUrl,
        riderName: order.externalRiderName, riderPhone: order.externalRiderPhone,
        fee: order.externalFee != null ? Number(order.externalFee) : null,
        bookedAt: order.externalBookedAt,
      } : null,
    };
  }

  /**
   * Record (or update) an external courier booking.
   *
   * Book while cooking: a Porter driver takes 8–15 min to arrive, so the board
   * offers this from Preparing onwards. The order's status only moves when it
   * is already food_ready (→ assigned_to_delivery); during cooking the booking
   * is just recorded, and "Food ready" then carries it straight to assigned.
   */
  async bookExternalCourier(orderId: number, dto: BookExternalCourierDto) {
    const order = await this.findOne(orderId);
    if (order.fulfillment === 'pickup') {
      throw new BadRequestException('This is a takeaway order: the customer collects it, no courier needed.');
    }
    const alreadyBooked = isExternal(order.deliveryProvider);

    /* Updating driver details on an order Porter is already carrying is
       allowed at any live stage — the CRN and driver name usually arrive
       AFTER the admin has hit Book. */
    const updatingOnly = alreadyBooked
      && ['out_for_delivery', 'arriving_soon'].includes(order.status);
    if (!updatingOnly) {
      const err = bookingError(order.status);
      if (err) throw new BadRequestException(err);
    }

    /* Porter collects no cash (their API refuses COD outright). An unpaid cash
       order sent with Porter is food handed over for free unless someone has
       arranged payment. Make the admin say so explicitly. */
    if (!alreadyBooked) {
      const cod = await this.dataSource.query(
        `SELECT amount FROM payments
          WHERE order_id = $1 AND method = 'cod' AND status = 'pending' LIMIT 1`, [orderId]);
      if (cod.length && !dto.codAcknowledged) {
        throw new BadRequestException(
          'This is an unpaid cash order and Porter does not collect cash. Collect payment by UPI ' +
          'first, send your own rider, or confirm you have arranged payment.');
      }
    }

    const trackingUrl = dto.trackingUrl ? safeTrackingUrl(dto.trackingUrl) : undefined;
    if (dto.trackingUrl && !trackingUrl) {
      throw new BadRequestException('Tracking link must be a full https:// URL.');
    }

    /* Moving from a house rider to Porter frees that rider for the next order. */
    const freedRider = order.deliveryPartnerId ? Number(order.deliveryPartnerId) : null;
    if (freedRider) order.deliveryPartnerId = null as unknown as number;
    await detachFromTrip(this.dataSource, orderId);
    order.tripId = null;

    order.deliveryProvider = dto.provider;
    if (dto.externalRef !== undefined) order.externalRef = dto.externalRef.trim() || null;
    if (trackingUrl !== undefined) order.externalTrackingUrl = trackingUrl;
    if (dto.riderName !== undefined) order.externalRiderName = dto.riderName.trim() || null;
    if (dto.riderPhone !== undefined) order.externalRiderPhone = dto.riderPhone.replace(/[^\d+]/g, '') || null;
    if (dto.fee !== undefined) order.externalFee = dto.fee;
    if (!order.externalBookedAt) order.externalBookedAt = new Date();

    const moved = order.status === 'food_ready';
    if (moved) {
      assertTransition(order.status, 'assigned_to_delivery');
      order.status = 'assigned_to_delivery';
    }
    const saved = await this.repo.save(order);
    await refreshRiderAvailability(this.dataSource, freedRider);

    const label = dto.provider === 'porter' ? 'Porter' : 'external courier';
    const ref = saved.externalRef ? ` (${saved.externalRef})` : '';
    await this.historyRepo.save(this.historyRepo.create({
      orderId,
      status: moved ? 'assigned_to_delivery' : saved.status,
      note: alreadyBooked
        ? `${label} booking updated${ref}`
        : `${label} booked${ref} by admin`,
    }));

    /* Tell the customer once per order — not on every detail edit, and not
       again when the kitchen cancels one Porter and books another. */
    const toldAlready = !alreadyBooked && saved.userId
      ? (await this.dataSource.query(
          `SELECT 1 FROM notifications WHERE order_id = $1 AND title = '🛵 Delivery partner booked' LIMIT 1`,
          [orderId])).length > 0
      : true;
    if (!toldAlready) {
      await this.dataSource.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app','🛵 Delivery partner booked',$3,true)`,
        [saved.userId, orderId,
         `Order ${saved.orderNumber}: a ${label} partner will pick up your food as soon as it's packed.`]);
    }
    return this.findOneFull(orderId);
  }

  /** Undo a courier booking before pickup. Order returns to the kitchen's queue. */
  async cancelExternalCourier(orderId: number, reason?: string) {
    const order = await this.findOne(orderId);
    if (!isExternal(order.deliveryProvider)) {
      throw new BadRequestException('No courier is booked for this order.');
    }
    if (!CANCELLABLE_BOOKING_STATUSES.includes(order.status)) {
      throw new BadRequestException(
        'The courier already has the food. Mark it delivered, or cancel the order.');
    }
    this.clearExternal(order);

    /* assigned_to_delivery with nobody carrying it is a dead state — the board
       would show it under Picked Up with no one to pick it up. Put it back to
       Ready. A deliberate exception to the forward-only machine: no money
       moves, and it is written to history like every other change. */
    const revert = order.status === 'assigned_to_delivery';
    if (revert) order.status = 'food_ready';
    await this.repo.save(order);
    await this.historyRepo.save(this.historyRepo.create({
      orderId,
      status: order.status,
      note: `Courier booking cancelled${reason ? `: ${reason}` : ''}${revert ? ' — back to Ready' : ''}`,
    }));
    return this.findOneFull(orderId);
  }

  /**
   * Signature feature: admin attaches (or clears) a short "your food being
   * made" clip on a specific order. Pushes an in-app notification so the
   * customer knows to open their tracking page and watch it.
   */
  async setPrepVideo(orderId: number, prepVideoUrl: string | null) {
    const order = await this.findOne(orderId);
    const url = (prepVideoUrl || '').trim() || null;
    order.prepVideoUrl = url;
    await this.repo.save(order);

    if (url && order.userId) {
      await this.dataSource.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app','🎬 Your food is being made!',$3,true)`,
        [order.userId, orderId,
         `Order ${order.orderNumber}: tap to watch your dish being prepared fresh.`]);
    }
    return this.findOneFull(orderId);
  }

  async findOne(id: number) {
    const order = await this.repo.findOne({ where: { id } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    return order;
  }

  /** Healthy-day streak: consecutive days (IST) whose delivered orders sum
      to >= 25g protein, computed from product macros. Used by StreakCard. */
  async streak(userId: number) {
    const THRESHOLD = 25; // grams of protein that make a day "healthy"
    const rows = await this.dataSource.query(
      `SELECT DATE(o.placed_at AT TIME ZONE 'Asia/Kolkata') AS day,
              COALESCE(SUM(COALESCE(p.protein, 0) * oi.quantity), 0) AS protein
         FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.user_id = $1 AND o.status = 'delivered'
        GROUP BY 1 ORDER BY 1 DESC LIMIT 90`, [userId]);
    const qualifying = new Set(
      rows.filter((r: { protein: string }) => Number(r.protein) >= THRESHOLD)
          .map((r: { day: string | Date }) => new Date(r.day).toISOString().slice(0, 10)));
    // walk back from today (IST); allow the streak to start yesterday
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    let cursor = new Date(istNow.toISOString().slice(0, 10));
    if (!qualifying.has(cursor.toISOString().slice(0, 10))) {
      cursor = new Date(cursor.getTime() - 86400000); // today not yet earned
    }
    let streak = 0;
    while (qualifying.has(cursor.toISOString().slice(0, 10))) {
      streak += 1;
      cursor = new Date(cursor.getTime() - 86400000);
    }
    return { streak, threshold: THRESHOLD, healthyDays: qualifying.size };
  }

  /** Order + items in one call (customer order detail). */
  async findOneFull(id: number) {
    const order = await this.findOne(id);
    const items = await this.dataSource.query(
      `SELECT id, product_id AS "productId", product_name AS "productName",
              unit_price AS "unitPrice", quantity, line_total AS "lineTotal",
              thali_config AS "thaliConfig"
         FROM order_items WHERE order_id = $1 ORDER BY id`, [id]);
    const history = await this.getHistory(id);
    /* Bug #98 — the detail/track payload never carried the payment method or
       status, so the app's label logic fell through to "Paid" on fresh COD
       orders. Attach both from the payment row. */
    const pay = await this.dataSource.query(
      `SELECT method, status FROM payments WHERE order_id = $1
        ORDER BY id DESC LIMIT 1`, [id]);
    /* Attach the customer's name for invoices/detail. The orders row only holds
       user_id; the name lives on users as first_name/last_name. Without this the
       invoice fell back to "User #<id>". */
    const cust = await this.dataSource.query(
      `SELECT u.first_name, u.last_name, u.mobile
         FROM users u WHERE u.id = $1 LIMIT 1`, [(order as any).userId]);
    const customerName = cust[0]
      ? `${cust[0].first_name || ''} ${cust[0].last_name || ''}`.trim() || null
      : null;
    const [po] = (order as any).pickupOutletId
      ? await this.dataSource.query(
          `SELECT id, name, address, phone, maps_url AS "mapsUrl", pickup_note AS "note",
                  latitude::float AS lat, longitude::float AS lng
             FROM outlets WHERE id = $1`, [(order as any).pickupOutletId])
      : [];
    return {
      ...order, items, history,
      pickupOutlet: po || null,
      pickupOutletName: po?.name ?? null,
      customerName,
      customerMobile: cust[0]?.mobile ?? null,
      zone: OrdersService.zoneForPincode(
        OrdersService.pincodeFromAddress((order as any).deliveryAddress)),
      paymentMethod: pay[0]?.method ?? null,
      paymentStatus: pay[0]?.status ?? null,
    };
  }

  /** Ownership-checked order read (customer sees only their own; admin sees all). */
  async findOneFullOwned(id: number, isAdmin: boolean, authUserId: number | null) {
    const order = await this.findOne(id);
    // When token enforcement is on and the caller isn't admin, they must own it.
    if (!isAdmin && process.env.USER_TOKEN_SECRET) {
      if (!authUserId || Number(order.userId) !== Number(authUserId)) {
        throw new ForbiddenException('Not your order');
      }
    }
    const full = await this.findOneFull(id);
    if (isAdmin) return full;
    /* What we pay Porter is our business, not the customer's. */
    const { externalFee: _fee, ...rest } = full as any;
    return { ...rest, courier: publicCourier(full as any) };
  }

  async trackOwned(id: number, isAdmin: boolean, authUserId: number | null) {
    await this.findOneFullOwned(id, isAdmin, authUserId); // throws if not allowed
    return this.track(id);
  }

  /** Live tracking payload: order + destination + driver location. */
  async track(id: number) {
    const full = await this.findOneFull(id);
    let partner: any = null;
    if (full.deliveryPartnerId) {
      const rows = await this.dataSource.query(
        `SELECT id, name, mobile, vehicle_no AS "vehicleNo", photo,
                current_lat AS "lat", current_lng AS "lng",
                location_updated_at AS "locationUpdatedAt"
           FROM delivery_partners WHERE id = $1`, [full.deliveryPartnerId]);
      partner = rows[0] || null;
    }

    /* store pin (kitchen) so the map shows something before a rider is assigned */
    const cfg = await this.settings.get();
    const store = cfg.storeLat != null && cfg.storeLng != null
      ? { lat: Number(cfg.storeLat), lng: Number(cfg.storeLng), address: cfg.storeAddress || null }
      : null;

    /* live ETA: recompute each poll, but HONESTLY — the number must reflect
       which leg the rider is actually on, not just the status flag.

       Key insight: `out_for_delivery`/`arriving_soon` does NOT mean the rider
       has left the restaurant. `picked_up_at` is the real signal. If it's null,
       the rider is still heading to (or waiting at) the kitchen, so the ETA has
       to include: reach-restaurant + remaining-prep + restaurant→home. Only
       after pickup do we count down the short rider→home leg. */
    let etaMinutes: number | null = full.etaMinutes ?? null;
    const destLat = full.deliveryLat != null ? Number(full.deliveryLat) : null;
    const destLng = full.deliveryLng != null ? Number(full.deliveryLng) : null;
    const kmph = Number(cfg.avgRiderKmph) || 20;
    const prepMin = Number(cfg.avgPrepMinutes) || 20;
    const minsFromKm = (km: number) => (km / kmph) * 60;
    /* riders drive roads, not straight lines: this order's road/straight
       ratio (from its Google route) turns live straight-line gaps into road km */
    const roadF = orderFactor(
      full.distanceKm != null ? Number(full.distanceKm) : null,
      store ? { lat: store.lat, lng: store.lng } : null,
      destLat != null && destLng != null ? { lat: destLat, lng: destLng } : null,
    );
    const roadKm = (aLat: number, aLng: number, bLat: number, bLng: number) => haversineKm(aLat, aLng, bLat, bLng) * roadF;
    const hasRider = partner?.lat != null && partner?.lng != null;
    const pickedUp = full.pickedUpAt != null;
    const terminal = ['delivered', 'cancelled'].includes(String(full.status));

    if (destLat != null && destLng != null && !terminal) {
      if (hasRider && pickedUp) {
        /* LEG 2: rider has the food and is driving to the customer.
           Count down purely on the rider's live position → home. */
        const remainKm = roadKm(Number(partner.lat), Number(partner.lng), destLat, destLng);
        etaMinutes = Math.max(1, Math.round(minsFromKm(remainKm)));
      } else if (store) {
        /* LEG 1: food not yet picked up. Full journey estimate:
           (rider→restaurant if we know where the rider is, else 0)
           + remaining prep time
           + restaurant→home drive. */
        let toRestaurantMin = 0;
        if (hasRider) {
          const toStoreKm = roadKm(Number(partner.lat), Number(partner.lng), store.lat, store.lng);
          toRestaurantMin = minsFromKm(toStoreKm);
        }

        /* remaining prep = full prep minus however long we've already been
           cooking (since the kitchen accepted, or since the order was placed).
           Never negative, never more than the full prep window. */
        const cookStart = full.acceptedAt ?? full.placedAt ?? null;
        let prepRemaining = prepMin;
        if (cookStart) {
          const elapsedMin = (Date.now() - new Date(cookStart).getTime()) / 60000;
          prepRemaining = Math.max(0, prepMin - elapsedMin);
        }

        const storeToHomeKm = roadKm(store.lat, store.lng, destLat, destLng);
        etaMinutes = Math.max(
          1,
          Math.round(toRestaurantMin + prepRemaining + minsFromKm(storeToHomeKm)),
        );
      } else if (hasRider) {
        /* no store pin configured but we have a rider fix — best effort:
           straight rider→home, plus prep if not yet picked up. */
        const remainKm = roadKm(Number(partner.lat), Number(partner.lng), destLat, destLng);
        etaMinutes = Math.max(1, Math.round(minsFromKm(remainKm) + (pickedUp ? 0 : prepMin)));
      }
    }

    /* Phase 3: on a shared trip, earlier drops come first. Count them in the
       ETA (and tell the customer how many), instead of pretending the rider
       is driving straight to them. */
    let stopsBefore = 0;
    if ((full as any).tripId && destLat != null && destLng != null && !terminal) {
      try {
        const stops = await this.dataSource.query(
          `SELECT s.order_id, s.seq, s.delivered_at, o.delivery_lat AS lat, o.delivery_lng AS lng
             FROM trip_stops s JOIN orders o ON o.id = s.order_id
            WHERE s.trip_id = $1 ORDER BY s.seq`, [(full as any).tripId]);
        const me = stops.find((x: any) => Number(x.order_id) === Number(id));
        const before = me
          ? stops.filter((x: any) => x.seq < me.seq && !x.delivered_at && x.lat != null)
          : [];
        stopsBefore = before.length;
        if (before.length) {
          const pts = before.map((b: any) => ({ lat: Number(b.lat), lng: Number(b.lng) }));
          const chainKm = (from: { lat: number; lng: number }) => {
            let km = 0, here = from;
            for (const pt of [...pts, { lat: destLat, lng: destLng }]) {
              km += roadKm(here.lat, here.lng, pt.lat, pt.lng); here = pt;
            }
            return km;
          };
          if (hasRider && pickedUp) {
            etaMinutes = Math.max(1, Math.round(minsFromKm(chainKm({ lat: Number(partner.lat), lng: Number(partner.lng) }))));
          } else if (store && etaMinutes != null) {
            const direct = roadKm(store.lat, store.lng, destLat, destLng);
            etaMinutes = Math.round(etaMinutes + minsFromKm(chainKm(store) - direct));
          }
        }
      } catch { /* trips not migrated yet: keep the direct ETA */ }
    }
    /* takeaway: no rider leg — minutes until the food is ready, and the map
       shows the outlet the customer is heading to */
    let pickupStore: { lat: number; lng: number; address: string | null } | null = null;
    if ((full as any).fulfillment === 'pickup') {
      const po = (full as any).pickupOutlet;
      if (po?.lat != null && po?.lng != null) pickupStore = { lat: Number(po.lat), lng: Number(po.lng), address: po.address || null };
      if (terminal || full.status === 'food_ready') etaMinutes = terminal ? null : 0;
      else if ((full as any).promisedAt) {
        /* count down to the ready-by time promised at checkout (a timestamptz,
           so no timezone guesswork); never show 0 while it's still cooking */
        etaMinutes = Math.max(1, Math.round((new Date((full as any).promisedAt).getTime() - Date.now()) / 60000));
      } else {
        etaMinutes = Number((full as any).prepEstimateMin) || prepMin;
      }
    }
    const promisedAt = (full as any).promisedAt ? new Date((full as any).promisedAt).getTime() : null;
    const runningLate = (full as any).fulfillment === 'pickup'
      /* takeaway counts down to the promise itself: late only once it has passed */
      ? !terminal && full.status !== 'food_ready' && promisedAt != null && Date.now() > promisedAt
      : !terminal && promisedAt != null && etaMinutes != null
        && Date.now() + etaMinutes * 60000 > promisedAt;

    /* Strip our cost and internal ref from the customer payload; expose only
       what the customer needs to find their food. */
    const { externalFee: _fee, externalRef: _ref, ...publicFull } = full as any;
    return { ...publicFull, etaMinutes, partner, store: pickupStore ?? store, courier: publicCourier(full as any), stopsBefore, runningLate };
  }

  /**
   * Step 1 of online payment. Prices the cart exactly like checkout would
   * (server-side, coupon + wallet aware) and opens a Razorpay order for the
   * remaining payable amount. Returns everything the browser popup needs.
   * Nothing is written to our DB yet.
   */
  async createPaymentOrder(dto: CreatePaymentDto) {
    if (!this.razorpay.isConfigured) {
      throw new BadRequestException('Online payment is not available right now.');
    }
    if (!dto.items?.length && !dto.thaliItems?.length) throw new BadRequestException('Cart is empty');
    {
      const storeStatus = await this.settings.status();
      if (!storeStatus.open) {
        throw new BadRequestException(storeStatus.message || 'We are closed right now.');
      }
    }

    const priced = await this.priceCart({
      userId: dto.userId,
      items: dto.items,
      thaliItems: dto.thaliItems,
      couponCode: dto.couponCode,
      useWallet: dto.useWallet,
      tipAmount: dto.tipAmount,
      addressId: dto.addressId,
      deliveryLat: dto.deliveryLat ?? null,
      deliveryLng: dto.deliveryLng ?? null,
      fulfillment: dto.fulfillment,
      pickupOutletId: dto.pickupOutletId,
    });

    if (priced.payable < 1) {
      // wallet already covers it — no online payment needed
      throw new BadRequestException('No online payment needed; wallet covers the order.');
    }

    const receipt = 'rcpt_' + Date.now().toString(36);
    const rzp = await this.razorpay.createOrder(priced.payable, receipt);

    // Snapshot the cart against this Razorpay order so the webhook can
    // finish checkout even if the customer's browser dies right after paying.
    await this.dataSource.query(
      `INSERT INTO pending_payments (razorpay_order_id, user_id, payload)
       VALUES ($1, $2, $3)
       ON CONFLICT (razorpay_order_id) DO UPDATE SET payload = EXCLUDED.payload`,
      [rzp.id, dto.userId, JSON.stringify(dto)]);

    return {
      razorpayOrderId: rzp.id,
      amount: rzp.amount,           // in paise
      currency: rzp.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      payable: priced.payable,      // in rupees, for display
      subtotal: priced.subtotal,
      discount: priced.discount,
      deliveryCharge: priced.deliveryCharge,
      walletUsed: priced.walletUsed,
    };
  }

  /**
   * Shared pricing used by both the payment-order step and final checkout,
   * so the amount charged always matches the order total. Read-only (no writes).
   */
  /**
   * Multi-brand: one order is one brand's (Bites Theory or Pearl Platter).
   * The brand comes from the dishes themselves, never from the client. A
   * brand that is "coming soon" only takes orders from staff (test orders).
   */
  private async cartBrand(
    q: { query: (s: string, p?: unknown[]) => Promise<any> },
    products: any[], thaliItems: { templateId: number }[] | undefined, userId: number,
  ): Promise<{ id: number; name: string; shortCode: string }> {
    const ids = new Set<number>(products.map((p) => Number(p.brand_id ?? 1)));
    const tIds = (thaliItems || []).map((t) => Number(t.templateId));
    if (tIds.length) {
      const t = await q.query(`SELECT DISTINCT brand_id FROM thali_templates WHERE id = ANY($1)`, [tIds]);
      for (const r of t) ids.add(Number(r.brand_id ?? 1));
    }
    if (ids.size > 1) {
      throw new BadRequestException('Your cart has dishes from two of our brands. Please order them separately.');
    }
    const id = ids.size ? [...ids][0] : 1;
    const [b] = await q.query(`SELECT id, name, short_code, status FROM brands WHERE id = $1`, [id])
      .catch(() => [{ id: 1, name: 'Bites Theory', short_code: 'BT', status: 'live' }]);
    if (!b) throw new BadRequestException('This menu is not available.');
    if (b.status !== 'live') {
      const [staff] = await q.query(
        `SELECT 1 FROM admin_users a JOIN users u ON lower(u.email) = lower(a.email)
          WHERE u.id = $1 AND COALESCE(a.is_active, true) LIMIT 1`, [userId]).catch(() => []);
      if (!staff) throw new BadRequestException(`${b.name} is opening soon. Orders open on launch day.`);
    }
    return { id: Number(b.id), name: b.name, shortCode: b.short_code || 'BT' };
  }

  private async priceCart(input: {
    userId: number; items: { productId: number; quantity: number }[];
    thaliItems?: { templateId: number; selections: { optionId: number; qty: number }[] }[];
    couponCode?: string; useWallet?: boolean; tipAmount?: number;
    addressId?: number; deliveryLat?: number | null; deliveryLng?: number | null;
    fulfillment?: 'delivery' | 'pickup'; pickupOutletId?: number;
  }) {
    const pickup = input.fulfillment === 'pickup';
    if (pickup) await this.pickupOutlet(this.dataSource, input.pickupOutletId);
    const ids = (input.items || []).map((i) => i.productId);
    const products = await this.dataSource.query(
      `SELECT id, name, price, offer_price, brand_id FROM products
        WHERE id = ANY($1) AND status = 'active'`, [ids]);
    const byId = new Map<number, any>(products.map((p: any) => [Number(p.id), p]));
    const brand = await this.cartBrand(this.dataSource, products, input.thaliItems, input.userId);

    let subtotal = 0;
    for (const i of input.items || []) {
      const p = byId.get(Number(i.productId));
      if (!p) throw new BadRequestException(`Product ${i.productId} unavailable`);
      const price = Number(p.offer_price) > 0 && Number(p.offer_price) < Number(p.price)
        ? Number(p.offer_price) : Number(p.price);
      subtotal += price * i.quantity;
    }
    // customized thalis — same server-side validation as checkout
    for (const ti of input.thaliItems || []) {
      const pc = await this.thali.priceCheck(Number(ti.templateId), ti.selections || []);
      subtotal += pc.total;
    }

    /* Bug #89 — stock was only checked at final checkout, AFTER an online
       customer had already paid: money captured, order rejected, support
       ticket. Check availability here too, BEFORE a Razorpay order is ever
       opened, with a message that names the dish. */
    if (ids.length) {
      const inv = await this.dataSource.query(
        `SELECT product_id, quantity, stock_status FROM inventory
          WHERE product_id = ANY($1)`, [ids]);
      const invBy = new Map<number, any>(inv.map((r: any) => [Number(r.product_id), r]));
      for (const i of input.items || []) {
        const row = invBy.get(Number(i.productId));
        if (!row) continue; // untracked item — allow
        if (row.stock_status === 'out_of_stock' || Number(row.quantity) < i.quantity) {
          const p = byId.get(Number(i.productId));
          throw new BadRequestException(
            `"${p?.name || 'An item'}" is ${row.stock_status === 'out_of_stock'
              ? 'sold out' : `down to ${Math.max(0, Number(row.quantity))} left`}. ` +
            `Please update your cart before paying.`);
        }
      }
    }

    let discount = 0;
    if (input.couponCode) {
      const rows = await this.dataSource.query(
        `SELECT * FROM coupons WHERE UPPER(code) = UPPER($1) LIMIT 1`, [input.couponCode.trim()]);
      let usedByUser = 0;
      if (rows[0]) {
        const r = await this.dataSource.query(
          `SELECT COUNT(*)::int AS n FROM coupon_redemptions
            WHERE coupon_id = $1 AND user_id = $2`, [rows[0].id, input.userId]);
        usedByUser = Number(r[0]?.n || 0);
      }
      const coupon = rows[0] && (rows[0].brand_id == null || Number(rows[0].brand_id) === brand.id) ? rows[0] : undefined;
      const result = computeCouponDiscount(coupon, subtotal, usedByUser);
      if (!result.valid) throw new BadRequestException(result.message);
      discount = result.discount;
    }

    const flashDeal = await this.flash.current(brand.id);
    if (flashDeal) discount += Math.round(subtotal * Number(flashDeal.discountPct)) / 100;

    const cfg = await this.settings.get();
    if (subtotal < cfg.minOrderAmount) {
      throw new BadRequestException(
        `Minimum order is ₹${cfg.minOrderAmount}. Add ₹${(cfg.minOrderAmount - subtotal).toFixed(0)} more to checkout.`);
    }
    if (cfg.maxOrderAmount > 0 && subtotal > cfg.maxOrderAmount) {
      throw new BadRequestException(
        `Maximum order value is ₹${cfg.maxOrderAmount}. Please split into two orders.`);
    }
    /* takeaway: no destination, no delivery fee, no rider tip */
    if (pickup) {
      let payable = subtotal - discount;
      let walletUsed = 0;
      if (input.useWallet) {
        const u = await this.dataSource.query(
          `SELECT wallet_balance FROM users WHERE id = $1`, [input.userId]);
        walletUsed = Math.min(Number(u[0]?.wallet_balance || 0), payable);
        payable -= walletUsed;
      }
      return { subtotal, discount, deliveryCharge: 0, tip: 0, walletUsed, payable, distanceKm: null, etaMinutes: null };
    }

    /* destination coords: explicit > saved address */
    let dLat = input.deliveryLat ?? null;
    let dLng = input.deliveryLng ?? null;
    if ((dLat == null || dLng == null) && input.addressId) {
      const a = await this.dataSource.query(
        `SELECT latitude, longitude FROM addresses WHERE id = $1 AND user_id = $2`,
        [input.addressId, input.userId]);
      if (a.length) {
        dLat = dLat ?? (a[0].latitude != null ? Number(a[0].latitude) : null);
        dLng = dLng ?? (a[0].longitude != null ? Number(a[0].longitude) : null);
      }
    }

    /* C3: block payment for an address we can't zone-check (see checkout). */
    if ((Number(cfg.deliveryRadiusKm) || 0) > 0 && (dLat == null || dLng == null)) {
      throw new BadRequestException(
        'We couldn\'t pin your delivery location. Please edit the address and drop a pin on the map.');
    }

    const { deliveryCharge, distanceKm, etaMinutes } =
      await this.deliveryPricing(cfg, subtotal - discount, dLat, dLng);
    const tip = Math.max(0, Math.min(Number(input.tipAmount) || 0, 500)); // cap ₹500
    let payable = subtotal - discount + deliveryCharge + tip;

    let walletUsed = 0;
    if (input.useWallet) {
      const u = await this.dataSource.query(
        `SELECT wallet_balance FROM users WHERE id = $1`, [input.userId]);
      const balance = Number(u[0]?.wallet_balance || 0);
      walletUsed = Math.min(balance, payable);
      payable -= walletUsed;
    }

    return { subtotal, discount, deliveryCharge, tip, walletUsed, payable, distanceKm, etaMinutes };
  }

  /** Indore pincode → human zone name, for order routing & reporting. */
  static zoneForPincode(pincode?: string | null): string {
    const map: Record<string, string> = {
      '452001': 'Palasia / Old City',
      '452002': 'Chhawni / Rajwada',
      '452003': 'Sanwer Road',
      '452005': 'Nehru Nagar / Manik Bagh',
      '452006': 'Rajendra Nagar / Tukoganj',
      '452007': 'Vijay Nagar / Scheme 54',
      '452009': 'Sudama Nagar',
      '452010': 'Sukhliya / Scheme 53 / MR-10',
      '452011': 'Sudama Nagar / Annapurna',
      '452012': 'Nanda Nagar / Malharganj',
      '452014': 'Bhawarkua / Khatiwala',
      '452016': 'Khajrana / Bicholi',
      '452018': 'Rau / Bijalpur',
      '453771': 'Pithampur (outskirts)',
      '453331': 'Mhow (outskirts)',
    };
    const pin = String(pincode || '').match(/\b(45\d{4})\b/)?.[1] || '';
    return map[pin] || (pin ? `Zone ${pin}` : 'Unknown zone');
  }

  /** Pull a pincode out of a free-form address string. */
  static pincodeFromAddress(addr?: string | null): string | null {
    return String(addr || '').match(/\b(45\d{4})\b/)?.[1] || null;
  }

  /**
   * Distance-scaled free-delivery threshold.
   *   0–2 km → ₹250, 2–4 km → ₹350, 4–6 km → ₹450, … (+₹100 each extra 2 km band).
   * Base (₹250) and step (₹100) fall back to sensible defaults; when distance is
   * unknown we use the flat freeDeliveryAbove so nothing breaks.
   */
  static freeDeliveryThreshold(cfg: any, distanceKm: number | null): number {
    const flat = Number(cfg.freeDeliveryAbove) || 250;
    if (distanceKm == null) return flat;
    /* The first 0–2 km band is the admin's "Free delivery above" (the amount
       the storefront advertises); it was a hard-coded ₹250 before. */
    const base = flat;
    const step = 100;   // added per extra 2 km band
    const band = Math.floor(Math.max(0, distanceKm - 0.0001) / 2); // 0 for 0–2, 1 for 2–4, …
    return base + band * step;
  }

  /**
   * Live delivery quote — mirrors checkout's pricing exactly so the customer
   * sees the real charge the moment they select an address (no jump later).
   */
  async deliveryQuote(input: {
    addressId?: number; deliveryLat?: number; deliveryLng?: number; subtotal?: number;
    items?: { productId: number; quantity: number }[];
  }) {
    const cfg = await this.settings.get();
    let dLat = input.deliveryLat ?? null;
    let dLng = input.deliveryLng ?? null;
    let pincode: string | null = null;

    if ((dLat == null || dLng == null) && input.addressId) {
      const a = await this.dataSource.query(
        `SELECT latitude, longitude, pincode, full_address FROM addresses WHERE id = $1`,
        [input.addressId]);
      if (a[0]) {
        dLat = a[0].latitude != null ? Number(a[0].latitude) : null;
        dLng = a[0].longitude != null ? Number(a[0].longitude) : null;
        pincode = a[0].pincode || OrdersService.pincodeFromAddress(a[0].full_address);
      }
    }

    const subtotal = Math.max(0, Number(input.subtotal) || 0);
    const { deliveryCharge, distanceKm, etaMinutes } =
      await this.deliveryPricing(cfg, subtotal, dLat, dLng);

    // radius check — is this address even deliverable?
    const radius = Number(cfg.deliveryRadiusKm) || 0;
    const outOfRange = radius > 0 && distanceKm != null && distanceKm > radius;
    const noPin = radius > 0 && (dLat == null || dLng == null);

    /* Phase 2: the honest range ("30-40 min"), from the cart + kitchen load +
       learned travel. etaMinutes stays for older app builds. */
    let etaMin: number | null = null, etaMax: number | null = null;
    try {
      const q = await this.eta.quote({ lines: input.items || [], distanceKm });
      etaMin = q.minMin; etaMax = q.maxMin;
    } catch { /* fall back to etaMinutes */ }

    return {
      deliveryCharge,
      distanceKm: distanceKm != null ? Math.round(distanceKm * 10) / 10 : null,
      etaMinutes: etaMax ?? etaMinutes,
      etaMin, etaMax,
      zone: OrdersService.zoneForPincode(pincode),
      pincode,
      freeAbove: OrdersService.freeDeliveryThreshold(cfg, distanceKm),
      deliverable: !outOfRange && !noPin,
      reason: noPin ? 'no_pin' : (outOfRange ? 'out_of_range' : 'ok'),
    };
  }

  /**
   * ONE formula for delivery charge / radius / ETA, shared by
   * createPaymentOrder (priceCart) and checkout — so the Razorpay amount
   * and the final order total can never disagree.
   */
  private async deliveryPricing(
    cfg: any, netSubtotal: number,
    dLat: number | null, dLng: number | null,
  ): Promise<{ deliveryCharge: number; distanceKm: number | null; etaMinutes: number; distanceSource: 'road' | 'estimate' | null }> {
    const leg = await this.roadLeg(cfg, dLat, dLng);
    const distanceKm = leg ? leg.km : null;
    const distanceSource = leg ? leg.source : null;

    // Distance-based free-delivery threshold: nearer customers unlock free
    // delivery on smaller orders, farther ones need a bigger order.
    //   0–2 km → "free above" (e.g. ₹299), 2–4 km → +₹100, 4–6 km → +₹200, …
    // Falls back to the flat freeDeliveryAbove when distance isn't known yet.
    const freeThreshold = OrdersService.freeDeliveryThreshold(cfg, distanceKm);
    if (netSubtotal >= freeThreshold) {
      return { deliveryCharge: 0, distanceKm, etaMinutes: this.etaFor(cfg, distanceKm), distanceSource };
    }

    if (distanceKm == null) {
      // no store pin or no dest coords yet → flat legacy charge, default ETA
      return { deliveryCharge: Number(cfg.deliveryCharge), distanceKm: null, etaMinutes: 35, distanceSource: null };
    }
    const radius = Number(cfg.deliveryRadiusKm) || 0;
    if (radius > 0 && distanceKm > radius) {
      throw new BadRequestException(
        `Sorry, you're ${distanceKm.toFixed(1)} km away — outside our ${radius} km delivery zone.`);
    }
    const freeKm = Number(cfg.freeDeliveryWithinKm) || 0;
    const deliveryCharge = distanceKm <= freeKm
      ? 0
      : Math.round(Number(cfg.baseDeliveryCharge) + distanceKm * Number(cfg.perKmCharge));
    return { deliveryCharge, distanceKm, etaMinutes: this.etaFor(cfg, distanceKm), distanceSource };
  }

  /** Kitchen → customer by road (Google route, else straight line × ROAD_FACTOR). */
  private async roadLeg(cfg: any, dLat: number | null, dLng: number | null) {
    if (cfg.storeLat == null || cfg.storeLng == null || dLat == null || dLng == null) return null;
    const from = { lat: Number(cfg.storeLat), lng: Number(cfg.storeLng) };
    const to = { lat: Number(dLat), lng: Number(dLng) };
    if (this.road) return this.road.between(from, to);
    return { km: estimateRoadKm(from, to), minutes: null, source: 'estimate' as const };
  }

  private etaFor(cfg: any, d: number | null): number {
    if (d == null) return 35;
    const kmph = Number(cfg.avgRiderKmph) || 20;
    return Math.round((Number(cfg.avgPrepMinutes) || 20) + (d / kmph) * 60);
  }

  /**
   * Swiggy-style checkout — one atomic transaction:
   * price items from DB, apply coupon, deduct wallet, create
   * order + items + history + payment, bump coupon usage, award points.
   */
  async checkout(dto: CheckoutDto, opts: { skipSignatureCheck?: boolean } = {}) {
    if (!dto.items?.length && !dto.thaliItems?.length) throw new BadRequestException('Cart is empty');
    {
      const storeStatus = await this.settings.status();
      if (!storeStatus.open) {
        throw new BadRequestException(storeStatus.message || 'We are closed right now.');
      }
    }

    // For online payments, verify the Razorpay signature BEFORE writing anything.
    // If it doesn't check out, we never create the order — no unpaid ghost orders.
    // (The webhook path skips this: its authenticity is proven by the webhook
    //  signature verified in the controller instead.)
    const isOnline = dto.paymentMethod === 'online';
    if (isOnline && !opts.skipSignatureCheck) {
      const ok = this.razorpay.verifySignature(
        dto.razorpayOrderId || '',
        dto.razorpayPaymentId || '',
        dto.razorpaySignature || '',
      );
      if (!ok) throw new BadRequestException('Payment verification failed. You were not charged.');
    }

    // Also confirm HOW MUCH was paid: the signature proves the payment is
    // genuine, but not that it covers this cart. Fetch the Razorpay order
    // amount so we can compare it against the server-priced payable below.
    const paidAmountPaise = isOnline
      ? await this.razorpay.fetchOrderAmountPaise(dto.razorpayOrderId || '')
      : 0;

    /* Filled inside the transaction, used after it commits (see below). */
    let promiseFor: { orderId: number; lines: { productId: number | null; quantity: number }[]; distanceKm: number | null; pickup?: boolean; distanceSource?: string | null } | null = null;
    let distanceSource: 'road' | 'estimate' | null = null;

    const pickup = dto.fulfillment === 'pickup';

    const result = await this.dataSource.transaction(async (mgr) => {
      /* takeaway: the outlet must be open for pickups (checked again here
         because the webhook path finishes orders without the browser) */
      const outlet = pickup ? await this.pickupOutlet(mgr, dto.pickupOutletId) : null;

      /* 0) idempotency — if this payment already produced an order (browser
         handler AND webhook can both land here), return the existing order
         instead of double-charging inventory/wallet/coupons. */
      if (isOnline && dto.razorpayPaymentId) {
        const dupe = await mgr.query(
          `SELECT order_id FROM payments WHERE transaction_id = $1 LIMIT 1`,
          [dto.razorpayPaymentId]);
        if (dupe.length) return this.findOneFull(Number(dupe[0].order_id));
      }

      /* 1) price items from DB — never trust client prices */
      const ids = (dto.items || []).map((i) => i.productId);
      const products = await mgr.query(
        `SELECT id, name, price, offer_price, brand_id FROM products
          WHERE id = ANY($1) AND status = 'active'`, [ids]);
      const byId = new Map<number, any>(products.map((p: any) => [Number(p.id), p]));
      const brand = await this.cartBrand(mgr, products, dto.thaliItems, dto.userId);

      let subtotal = 0;
      const lines = (dto.items || []).map((i) => {
        const p = byId.get(Number(i.productId));
        if (!p) throw new BadRequestException(`Product ${i.productId} unavailable`);
        const price = Number(p.offer_price) > 0 && Number(p.offer_price) < Number(p.price)
          ? Number(p.offer_price) : Number(p.price);
        const lineTotal = price * i.quantity;
        subtotal += lineTotal;
        return { productId: Number(p.id), productName: p.name, unitPrice: price, quantity: i.quantity, lineTotal };
      });

      /* 1t) customized thalis — price & validate via ThaliService (portion
         model: max_qty per option, section portion limits, availability).
         The client's thali total is never trusted; the kitchen snapshot is
         built here from the SERVER's breakdown. */
      const thaliLines: { name: string; total: number; config: unknown }[] = [];
      for (const ti of dto.thaliItems || []) {
        const pc = await this.thali.priceCheck(Number(ti.templateId), ti.selections || []);
        subtotal += pc.total;
        thaliLines.push({
          name: pc.templateName,
          total: pc.total,
          config: {
            templateId: pc.templateId,
            basePrice: pc.basePrice,
            total: pc.total,
            items: pc.breakdown.map((b) => ({
              section: b.section, name: b.name, qty: b.qty,
              unitPrice: b.unitPrice, lineTotal: b.lineTotal,
            })),
          },
        });
      }

      /* 1b) stock check — reject before charging, never oversell.
         FOR UPDATE locks the rows so two simultaneous checkouts can't
         both grab the last plate. */
      const invRows = await mgr.query(
        `SELECT product_id, quantity, stock_status FROM inventory
          WHERE product_id = ANY($1) FOR UPDATE`, [ids]);
      const invBy = new Map<number, any>(invRows.map((r: any) => [Number(r.product_id), r]));
      for (const l of lines) {
        const row = invBy.get(l.productId);
        if (!row) continue; // untracked item — allow
        if (row.stock_status === 'out_of_stock' || Number(row.quantity) < l.quantity) {
          throw new BadRequestException(
            `"${l.productName}" has only ${Math.max(0, Number(row.quantity))} left. Please reduce the quantity.`);
        }
      }

      /* 2) coupon (server-side validation) */
      let discount = 0; let couponId: number | null = null;
      let assignmentId: number | null = null;
      if (dto.couponCode) {
        const rows = await mgr.query(
          `SELECT * FROM coupons WHERE UPPER(code) = UPPER($1) LIMIT 1`, [dto.couponCode.trim()]);
        let usedByUser = 0;
        let assigned = false;
        if (rows[0]) {
          const r = await mgr.query(
            `SELECT COUNT(*)::int AS n FROM coupon_redemptions
              WHERE coupon_id = $1 AND user_id = $2`, [rows[0].id, dto.userId]);
          usedByUser = Number(r[0]?.n || 0);
          // admin-gifted, unused assignment → bypass usage limits (§coupon assign)
          const a = await mgr.query(
            `SELECT id FROM coupon_assignments
              WHERE coupon_id = $1 AND user_id = $2 AND is_used = false
              ORDER BY id LIMIT 1`, [rows[0].id, dto.userId]);
          if (a[0]) { assigned = true; assignmentId = Number(a[0].id); }
        }
        const coupon = rows[0] && (rows[0].brand_id == null || Number(rows[0].brand_id) === brand.id) ? rows[0] : undefined;
        const result = computeCouponDiscount(coupon, subtotal, usedByUser, assigned);
        if (!result.valid) throw new BadRequestException(result.message);
        discount = result.discount;
        couponId = Number(rows[0].id);
      }

      /* 2b) flash deal — server re-checks the window AT ORDER TIME, so an
         expired deal can never apply even if the client still shows it */
      const deal = await this.flash.current(brand.id);
      if (deal) discount += Math.round(subtotal * Number(deal.discountPct)) / 100;

      /* 3) delivery charge + rider tip */
      const cfg = await this.settings.get();
      if (subtotal < cfg.minOrderAmount)
        throw new BadRequestException(`Minimum order is ₹${cfg.minOrderAmount}.`);
      if (cfg.maxOrderAmount > 0 && subtotal > cfg.maxOrderAmount)
        throw new BadRequestException(`Maximum order value is ₹${cfg.maxOrderAmount}.`);
      let deliveryCharge = pickup || subtotal - discount >= cfg.freeDeliveryAbove ? 0 : cfg.deliveryCharge;
      const tip = pickup ? 0 : Math.max(0, Math.min(Number(dto.tipAmount) || 0, 500));
      let payable = subtotal - discount + deliveryCharge + tip;

      /* 4) wallet (lock the user row) */
      let walletUsed = 0;
      if (dto.useWallet) {
        const u = await mgr.query(
          `SELECT wallet_balance FROM users WHERE id = $1 FOR UPDATE`, [dto.userId]);
        if (!u.length) throw new BadRequestException('User not found');
        const balance = Number(u[0].wallet_balance || 0);
        walletUsed = Math.min(balance, payable);
        if (walletUsed > 0) {
          payable -= walletUsed;
          await mgr.query(
            `UPDATE users SET wallet_balance = wallet_balance - $1, updated_at = now() WHERE id = $2`,
            [walletUsed, dto.userId]);
        }
      }

      /* 4b) online payment amount is verified AFTER the delivery charge is
         finalized (see step 5b). Checking here would compare against a payable
         that doesn't yet include the distance-based delivery charge, which
         wrongly rejected valid paid orders. */

      /* 5) resolve delivery destination (takeaway: none — the outlet) */
      let deliveryAddress = pickup ? `Takeaway — ${outlet!.name}` : (dto.deliveryAddress || null);
      let deliveryLat = pickup ? null : (dto.deliveryLat ?? null);
      let deliveryLng = pickup ? null : (dto.deliveryLng ?? null);
      if (dto.addressId && !pickup) {
        const a = await mgr.query(
          `SELECT full_address, landmark, city, pincode, latitude, longitude
             FROM addresses WHERE id = $1 AND user_id = $2`, [dto.addressId, dto.userId]);
        if (!a.length) throw new BadRequestException('Address not found');
        const ad = a[0];
        deliveryAddress = deliveryAddress ||
          [ad.full_address, ad.landmark, ad.city, ad.pincode].filter(Boolean).join(', ');
        deliveryLat = deliveryLat ?? (ad.latitude != null ? Number(ad.latitude) : null);
        deliveryLng = deliveryLng ?? (ad.longitude != null ? Number(ad.longitude) : null);
      }
      if (!pickup && !dto.addressId && !deliveryAddress) throw new BadRequestException('Delivery address required');

      /* C3: if we enforce a delivery zone but this address has no coordinates,
         we can't verify it's deliverable — refuse rather than let the customer
         pay for a place we may not serve. (deliveryPricing silently skips the
         radius check when lat/lng are null, which is the loophole this closes.) */
      if (!pickup && (Number(cfg.deliveryRadiusKm) || 0) > 0 && (deliveryLat == null || deliveryLng == null)) {
        throw new BadRequestException(
          'We couldn\'t pin your delivery location. Please edit the address and drop a pin on the map.');
      }

      /* 5b) distance: SAME formula as priceCart (radius reject, tiered charge, ETA) */
      const dp = pickup
        ? { deliveryCharge: 0, distanceKm: null as number | null, etaMinutes: Number(cfg.avgPrepMinutes) || 20, distanceSource: null }
        : await this.deliveryPricing(cfg, subtotal - discount, deliveryLat, deliveryLng);
      const distanceKm = dp.distanceKm;
      distanceSource = dp.distanceSource;
      const etaMinutes = dp.etaMinutes;
      if (dp.deliveryCharge !== deliveryCharge) {
        payable += dp.deliveryCharge - deliveryCharge; // adjust payable by the delta
        deliveryCharge = dp.deliveryCharge;
      }

      /* re-check online payment amount now that the delivery charge is final.
         Allow ₹1 tolerance for rounding differences between the quote shown at
         pay time and this recompute, so a 1-paise/1-rupee drift doesn't reject
         a genuinely-paid order. */
      if (isOnline && Math.abs(Math.round(payable * 100) - paidAmountPaise) > 100) {
        throw new BadRequestException(
          'Paid amount does not match the order total. Please retry payment; contact support if you were charged.');
      }

      /* 6) create order */
      const orderNumber = brand.shortCode + Date.now().toString(36).toUpperCase() +
        Math.random().toString(36).slice(2, 5).toUpperCase();
      const total = payable;

      /* GST — tax was previously hardcoded to 0 on every order, so the invoice
         tax line (which only renders when tax > 0) never appeared. Compute it
         from the food portion of what the customer actually pays.
         With inclusive pricing (the Indian default) this does NOT change the
         total — it declares how much of it was tax. Issue the legal invoice
         number in the same transaction so it can never collide. */
      const foodPortion = Math.max(subtotal - discount, 0);
      const gst = this.computeGst(cfg, foodPortion, deliveryCharge);
      const invoiceNo = await this.nextInvoiceNo(mgr, cfg);
      /* Mint the delivery OTP AT CREATION so the customer's tracking page always
         shows it, and the rider's "delivered" handoff always has something to
         match against. (Fixes the "invalid OTP" race from lazy minting.) */
      const deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));
      const [order] = await mgr.query(
        `INSERT INTO orders (order_number, user_id, address_id, coupon_id, subtotal, discount,
             delivery_charge, tax, tax_rate, cgst, sgst, invoice_no, wallet_used, total, status, delivery_slot,
             delivery_lat, delivery_lng, delivery_address, eta_minutes, distance_km,
             tip, delivery_instructions, cooking_note, delivery_otp, fulfillment, pickup_outlet_id, brand_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$20,$21,$22,$23,$24,$8,$9,'order_received',$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$25,$26,$27)
         RETURNING *, order_number AS "orderNumber", user_id AS "userId", placed_at AS "placedAt"`,
        [orderNumber, dto.userId, pickup ? null : (dto.addressId ?? null), couponId, subtotal, discount,
         deliveryCharge, walletUsed, total, dto.deliverySlot ?? null,
         deliveryLat, deliveryLng, deliveryAddress, etaMinutes, distanceKm,
         tip, pickup ? null : (dto.deliveryInstructions?.trim() || null), dto.cookingNote?.trim() || null,
         deliveryOtp,
         gst.tax, gst.taxRate, gst.cgst, gst.sgst, invoiceNo,
         pickup ? 'pickup' : 'delivery', outlet?.id ?? null, brand.id]);
      const orderId = Number(order.id);

      /* 7) items */
      for (const l of lines) {
        await mgr.query(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [orderId, l.productId, l.productName, l.unitPrice, l.quantity, l.lineTotal]);
      }
      for (const tl of thaliLines) {
        await mgr.query(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total, thali_config)
           VALUES ($1,NULL,$2,$3,1,$3,$4)`,
          [orderId, tl.name, tl.total, JSON.stringify(tl.config)]);
      }

      /* 8) status history */
      await mgr.query(
        `INSERT INTO order_status_history (order_id, status, note)
         VALUES ($1,'order_received','Order placed')`, [orderId]);

      /* 9) wallet transaction log */
      if (walletUsed > 0) {
        await mgr.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
           VALUES ($1,'debit',$2,$3,$4)`,
          [dto.userId, walletUsed, `Used on order ${orderNumber}`, orderId]);
      }

      /* 10) coupon usage */
      if (couponId) {
        await mgr.query(
          `UPDATE coupons SET used_count = COALESCE(used_count,0) + 1 WHERE id = $1`, [couponId]);
        await mgr.query(
          `INSERT INTO coupon_redemptions (coupon_id, user_id, order_id)
           VALUES ($1, $2, $3)`, [couponId, dto.userId, orderId]);
        // burn the admin gift so it can't be reused
        if (assignmentId) {
          await mgr.query(
            `UPDATE coupon_assignments
                SET is_used = true, order_id = $1, used_at = now()
              WHERE id = $2`, [orderId, assignmentId]);
        }
      }

      /* 11) payment row */
      await mgr.query(
        `INSERT INTO payments (order_id, method, amount, status, transaction_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [
          orderId,
          dto.paymentMethod || 'cod',
          total,
          isOnline ? 'paid' : 'pending',        // COD stays pending until delivered
          isOnline ? (dto.razorpayPaymentId || null) : null,
        ]);

      /* 12) inventory decrement — reduce stock, update status, hide sold-out products */
      for (const l of lines) {
        const inv = await mgr.query(
          `UPDATE inventory
              SET quantity = GREATEST(COALESCE(quantity,0) - $1, 0),
                  stock_status = CASE
                    WHEN COALESCE(quantity,0) - $1 <= 0 THEN 'out_of_stock'
                    WHEN COALESCE(quantity,0) - $1 <= COALESCE(low_threshold, 5) THEN 'low'
                    ELSE 'in_stock' END,
                  updated_at = now()
            WHERE product_id = $2
            RETURNING quantity`,
          [l.quantity, l.productId]);
        const rows = Array.isArray(inv[0]) ? inv[0] : inv;
        if (rows.length && Number(rows[0].quantity) <= 0) {
          // sold out → hide from the storefront (catalog only shows status='active')
          await mgr.query(
            `UPDATE products SET status = 'inactive', updated_at = now() WHERE id = $1`,
            [l.productId]);
        }
      }

      /* 13) referral reward — first order of a referred user pays the referrer ₹50 */
      const REFERRAL_REWARD = 50;
      const ref = await mgr.query(
        `SELECT id, referrer_id FROM referrals
          WHERE referred_user_id = $1 AND COALESCE(is_converted, false) = false
          LIMIT 1 FOR UPDATE`, [dto.userId]);
      if (ref.length) {
        const prior = await mgr.query(
          `SELECT COUNT(*)::int AS n FROM orders WHERE user_id = $1 AND id <> $2`,
          [dto.userId, orderId]);
        if (Number(prior[0].n) === 0) {
          const referrerId = Number(ref[0].referrer_id);
          await mgr.query(
            `UPDATE users SET wallet_balance = COALESCE(wallet_balance,0) + $1, updated_at = now()
              WHERE id = $2`, [REFERRAL_REWARD, referrerId]);
          await mgr.query(
            `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
             VALUES ($1,'credit',$2,'Referral reward — your friend placed their first order!',$3)`,
            [referrerId, REFERRAL_REWARD, orderId]);
          await mgr.query(
            `UPDATE referrals SET is_converted = true, rewarded = true, reward_amount = $1
              WHERE id = $2`, [REFERRAL_REWARD, ref[0].id]);
          await mgr.query(
            `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
             VALUES ($1,$2,'in_app','🎉 You earned ₹${REFERRAL_REWARD}!','Your friend just placed their first order. ₹${REFERRAL_REWARD} has been added to your wallet.',true)`,
            [referrerId, orderId]);

          /* 13b) milestone: 3 converted referrals → one-time ₹100 bonus.
             Idempotent via the unique wallet-transaction reason. */
          const MILESTONE_N = 3;
          const MILESTONE_BONUS = 100;
          const MILESTONE_REASON = 'Referral milestone — 3 dost aa gaye! 🎁';
          const conv = await mgr.query(
            `SELECT COUNT(*)::int AS n FROM referrals
              WHERE referrer_id = $1 AND is_converted = true`, [referrerId]);
          if (Number(conv[0].n) >= MILESTONE_N) {
            const already = await mgr.query(
              `SELECT 1 FROM wallet_transactions
                WHERE user_id = $1 AND reason = $2 LIMIT 1`,
              [referrerId, MILESTONE_REASON]);
            if (!already.length) {
              await mgr.query(
                `UPDATE users SET wallet_balance = COALESCE(wallet_balance,0) + $1, updated_at = now()
                  WHERE id = $2`, [MILESTONE_BONUS, referrerId]);
              await mgr.query(
                `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
                 VALUES ($1,'credit',$2,$3,$4)`,
                [referrerId, MILESTONE_BONUS, MILESTONE_REASON, orderId]);
              await mgr.query(
                `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
                 VALUES ($1,$2,'in_app','🏆 3 referrals complete!','Bonus ₹100 wallet mein aa gaya. Aise hi dosto ko khilao! 🎁',true)`,
                [referrerId, orderId]);
            }
          }
        }
      }

      /* 14) order-confirmed notification for the customer */
      await mgr.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app','🛎️ Order placed!',$3,true)`,
        [dto.userId, orderId,
         pickup
           ? `Order ${orderNumber} is confirmed — ₹${total}. Takeaway from ${outlet!.name}: we'll tell you when it's ready. Your pickup code is ${deliveryOtp}.`
           : `Order ${orderNumber} is confirmed — ₹${total} · we'll start cooking right away.`]);

      /* 15) loyalty: 1 point per ₹100 of subtotal, then auto-upgrade tier */
      const points = Math.floor(subtotal / 100);
      if (points > 0) {
        await mgr.query(
          `INSERT INTO loyalty_points (user_id, points, type, reason, order_id)
           VALUES ($1,$2,'earn',$3,$4)`,
          [dto.userId, points, `Order ${orderNumber}`, orderId]);
        await mgr.query(
          `UPDATE users SET loyalty_points = COALESCE(loyalty_points,0) + $1 WHERE id = $2`,
          [points, dto.userId]);
        // tiers by lifetime points: silver 200 · gold 500 · platinum 1000
        await mgr.query(
          `UPDATE users SET loyalty_level = CASE
             WHEN loyalty_points >= 1000 THEN 'platinum'::loyalty_tier
             WHEN loyalty_points >= 500  THEN 'gold'::loyalty_tier
             WHEN loyalty_points >= 200  THEN 'silver'::loyalty_tier
             ELSE 'bronze'::loyalty_tier
           END
           WHERE id = $1`, [dto.userId]);
      }

      /* 16) online: mark the pending-payment snapshot consumed */
      if (isOnline && dto.razorpayOrderId) {
        await mgr.query(
          `UPDATE pending_payments SET status = 'consumed', consumed_at = now()
            WHERE razorpay_order_id = $1`, [dto.razorpayOrderId]);
      }

      /* 17) confirmation email (fire-and-forget, optional) */
      const u = await mgr.query(`SELECT email FROM users WHERE id = $1`, [dto.userId]);
      this.mail.send(
        u[0]?.email,
        `Order ${orderNumber} confirmed — ${brand.name}`,
        this.mail.orderPlacedHtml({ orderNumber, total, items: lines, deliveryAddress, brandName: brand.name }),
      );

      promiseFor = {
        orderId,
        lines: [
          ...lines.map((l: any) => ({ productId: Number(l.productId), quantity: Number(l.quantity) })),
          ...thaliLines.map(() => ({ productId: null, quantity: 1 })),
        ],
        distanceKm: pickup ? 0 : distanceKm,
        pickup,
        distanceSource,
      };
      return { ...order, id: orderId, items: lines, pointsEarned: points };
    });

    /* Phases 1+2: save the promise AFTER the order is committed. A failed
       statement inside a Postgres transaction aborts the whole transaction,
       so an ETA problem must never be able to lose a paid order. */
    const promise = promiseFor ? await this.stampPromise(promiseFor) : null;
    /* WhatsApp: customer confirmation + "new order" to the kitchen. Queued, never blocks. */
    if (promiseFor) void this.notify.orderPlaced((promiseFor as { orderId: number }).orderId);
    return promise ? { ...result, ...promise } : result;
  }

  /**
   * Takeaway outlet check — active, takeaway switched on, and open for
   * takeaway today (Bhawarkua lists itself before opening day but can't be
   * ordered from until then). Dates are India dates.
   */
  private async pickupOutlet(q: { query: (sql: string, p?: unknown[]) => Promise<any> }, id?: number | null) {
    if (!id) throw new BadRequestException('Choose the outlet you will collect from.');
    const [o] = await q.query(
      `SELECT id, name, is_active, pickup_enabled, pickup_opens_on::text AS opens_on,
              (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today
         FROM outlets WHERE id = $1`, [id]);
    if (!o || !o.is_active || !o.pickup_enabled) {
      throw new BadRequestException('Takeaway is not available at that outlet right now. Please choose another.');
    }
    if (o.opens_on && o.opens_on > o.today) {
      const d = new Date(o.opens_on + 'T12:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      throw new BadRequestException(`${o.name} opens for takeaway on ${d}. Please choose another outlet or delivery.`);
    }
    return { id: Number(o.id), name: String(o.name) };
  }

  /** Quote the range for a just-placed order and save the high end as the promise. */
  private async stampPromise(p: { orderId: number; lines: { productId: number | null; quantity: number }[]; distanceKm: number | null; pickup?: boolean; distanceSource?: string | null }) {
    /* how distance_km was measured (road / estimate); after commit, so an
       un-migrated column can never lose the order */
    if (p.distanceSource) {
      try {
        await this.dataSource.query(`UPDATE orders SET distance_source = $2 WHERE id = $1`, [p.orderId, p.distanceSource]);
      } catch { /* 2026-12-15-road-distance.sql not run yet */ }
    }
    try {
      const q = await this.eta.quote({ lines: p.lines, distanceKm: p.distanceKm, exceptOrderId: p.orderId, pickup: p.pickup });
      const [row] = returned(await this.dataSource.query(
        `UPDATE orders
            SET promised_min = $2, promised_max = $3, prep_estimate_min = $4, eta_minutes = $3,
                promised_at = placed_at::timestamptz + make_interval(mins => $3::int)
          WHERE id = $1
        RETURNING promised_at`, [p.orderId, q.minMin, q.maxMin, q.prepMin]));
      return { promisedMin: q.minMin, promisedMax: q.maxMin, promisedAt: row?.promised_at ?? null };
    } catch (e: unknown) {
      this.logger.warn(`Could not save the delivery promise for order ${p.orderId}: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * Razorpay webhook (payment.captured). The controller has already verified
   * the webhook signature against the raw body. This is the safety net for
   * "money captured but browser died before checkout".
   * Always resolves (webhook must get a 200 or Razorpay retries forever).
   */
  async handleRazorpayWebhook(event: any) {
    try {
      /* Doorstep QR paid — flip cod -> online and let the rider go. */
      if (event?.event === 'qr_code.credited') {
        const p = event?.payload?.payment?.entity;
        const q = event?.payload?.qr_code?.entity;
        const orderId = Number(p?.notes?.orderId ?? q?.notes?.orderId ?? 0);
        if (!orderId || !q?.id) return { ok: true, ignored: 'qr without orderId' };
        return await this.settleQrPayment(
          orderId, String(q.id), p?.id ? String(p.id) : null, Number(p?.amount ?? 0),
        );
      }

      if (event?.event !== 'payment.captured') return { ok: true, ignored: event?.event };
      const payment = event?.payload?.payment?.entity;
      /* A rider paying their COD cash by UPI from the rider app (not a customer order). */
      if (payment?.notes?.kind === 'rider_deposit' && this.riderPay) {
        return await this.riderPay.settleUpi(String(payment.order_id), String(payment.id), Number(payment.amount));
      }
      const paymentId: string = payment?.id;
      const rzpOrderId: string = payment?.order_id;
      if (!paymentId || !rzpOrderId) return { ok: true, ignored: 'no payment entity' };

      // Order already created by the browser flow? Then we're done.
      const existing = await this.dataSource.query(
        `SELECT order_id FROM payments WHERE transaction_id = $1 LIMIT 1`, [paymentId]);
      if (existing.length) return { ok: true, orderId: Number(existing[0].order_id) };

      // Recover the cart snapshot saved at create-payment time.
      const rows = await this.dataSource.query(
        `SELECT payload FROM pending_payments
          WHERE razorpay_order_id = $1 AND status = 'pending' LIMIT 1`, [rzpOrderId]);
      if (!rows.length) return { ok: true, ignored: 'no pending snapshot' };

      const snap = typeof rows[0].payload === 'string'
        ? JSON.parse(rows[0].payload) : rows[0].payload;

      const order = await this.checkout(
        {
          ...snap,
          paymentMethod: 'online',
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: paymentId,
        } as CheckoutDto,
        { skipSignatureCheck: true },
      );
      return { ok: true, orderId: (order as any).id, recovered: true };
    } catch (e: any) {
      /* P1: DO NOT silently swallow this. We already returned 200 to Razorpay,
         so it will never retry — the money is captured and there is no order.
         Park it in failed_payments so ops can see it and reconcile, instead of
         the customer discovering it themselves. */
      console.error('[razorpay-webhook]', e?.message || e);
      try {
        const p = event?.payload?.payment?.entity;
        await this.dataSource.query(
          `INSERT INTO failed_payments
             (razorpay_payment_id, razorpay_order_id, amount_paise, error, payload)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (razorpay_payment_id) DO NOTHING`,
          [p?.id ?? null, p?.order_id ?? null, p?.amount ?? null,
           String(e?.message || e).slice(0, 500), JSON.stringify(event ?? {})]);
      } catch (inner: any) {
        // last resort — this one really is unrecoverable, so make it loud
        console.error('[razorpay-webhook] FAILED TO DEAD-LETTER', inner?.message || inner);
      }
      return { ok: true, error: e?.message };
    }
  }

  /**
   * Customer cancels their own order. Allowed only before the kitchen has
   * started cooking. Ownership is enforced (userId must match), and the
   * cancel path triggers the same refund logic as an admin cancel.
   */
  async cancelByCustomer(orderId: number, userId: number, refundTo?: 'original' | 'wallet') {
    const order = await this.findOne(orderId);
    if (Number(order.userId) !== Number(userId)) {
      throw new BadRequestException('This order does not belong to you.');
    }
    const cancellable = ['order_received', 'order_confirmed'];
    if (!cancellable.includes(order.status)) {
      throw new BadRequestException(
        'This order is already being prepared and can no longer be cancelled. Please contact support.',
      );
    }
    return this.updateStatus(orderId,
      { status: 'cancelled', note: 'Cancelled by customer', refundTo } as any, false, true);
  }

  /**
   * Money back on cancellation:
   *  - online paid amount → real Razorpay refund (payments.status → 'refunded')
   *  - wallet portion     → credited back to the wallet
   * Idempotent: checks current payment status / existing wallet credit first.
   */
  private async refundOnCancel(orderId: number, refundTo: 'original' | 'wallet' = 'original') {
    const order = await this.findOne(orderId);
    /* A partner kitchen's delivery: no customer money passed through us. The
       uncollected cash row just closes (fees are on the merchant statement). */
    if (order.merchantId) {
      await this.dataSource.query(
        `UPDATE payments SET status = 'cancelled' WHERE order_id = $1 AND method = 'cod' AND status = 'pending'`, [orderId]);
      return;
    }

    // 1) online refund via Razorpay
    const pay = await this.dataSource.query(
      `SELECT id, amount, transaction_id FROM payments
        WHERE order_id = $1 AND method = 'online' AND status = 'paid'
          AND transaction_id IS NOT NULL LIMIT 1`, [orderId]);

    /* Bug #99 — the customer can now choose an INSTANT wallet credit instead
       of a 5–7 day Razorpay reversal. The money stays with the store as
       wallet balance, which most customers actually prefer for speed. Same
       idempotency contract as the Razorpay path: the payment row flips to
       'refunded' exactly once, so re-entry can't double-credit. */
    if (pay.length && refundTo === 'wallet') {
      const amt = Number(pay[0].amount);
      await this.dataSource.query(
        `UPDATE payments SET status = 'refunded' WHERE id = $1`, [pay[0].id]);
      await this.dataSource.query(
        `UPDATE users SET wallet_balance = COALESCE(wallet_balance,0) + $1, updated_at = now()
          WHERE id = $2`, [amt, order.userId]);
      await this.dataSource.query(
        `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
         VALUES ($1,'credit',$2,$3,$4)`,
        [order.userId, amt, `Refund to wallet — cancelled order ${order.orderNumber}`, orderId]);
      await this.dataSource.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app','💸 Refund credited to wallet',$3,true)`,
        [order.userId, orderId,
         `₹${amt} is already in your wallet — use it on your next order.`]);
      await this.dataSource.query(
        `INSERT INTO audit_logs (actor, action, entity, entity_id, details)
         VALUES ('system', 'order.refund', 'orders', $1, $2)`,
        [orderId, JSON.stringify({
          amount: amt, full: amt, partial: false,
          reason: 'Cancellation refund credited to wallet (customer choice)',
          destination: 'wallet',
        })]);
    } else if (pay.length) {
      try {
        const refund = await this.razorpay.refundPayment(pay[0].transaction_id, Number(pay[0].amount));
        await this.dataSource.query(
          `UPDATE payments SET status = 'refunded' WHERE id = $1`, [pay[0].id]);
        await this.dataSource.query(
          `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
           VALUES ($1,$2,'in_app','💸 Refund initiated',$3,true)`,
          [order.userId, orderId,
           `₹${pay[0].amount} refund started (ref ${refund?.id || ''}). It usually reaches your account in 5–7 working days.`]);

        /* S13 — cancellation refunds moved real money but wrote NO audit row,
           so they were invisible to any refund report and impossible to
           reconcile later. Log them exactly like an admin refund. */
        await this.dataSource.query(
          `INSERT INTO audit_logs (actor, action, entity, entity_id, details)
           VALUES ('system', 'order.refund', 'orders', $1, $2)`,
          [orderId, JSON.stringify({
            amount: Number(pay[0].amount),
            full: Number(pay[0].amount),
            partial: false,
            reason: 'Automatic refund on order cancellation',
            razorpayRefundId: refund?.id ?? null,
          })]);
      } catch (e: any) {
        // Don't block the cancellation; flag for manual follow-up instead.
        console.error(`[refund] order ${orderId} failed:`, e?.message || e);
        await this.dataSource.query(
          `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
           VALUES ($1,$2,'in_app','⚠️ Refund pending','We hit a snag starting your refund automatically — our team will process it manually.',true)`,
          [order.userId, orderId]);

        /* S13 — a FAILED auto-refund used to exist only in the server console.
           Nobody could find the customer who is owed money. Record it so it
           shows up in Admin → Refunds as needing manual action. */
        await this.dataSource.query(
          `INSERT INTO audit_logs (actor, action, entity, entity_id, details)
           VALUES ('system', 'order.refund_failed', 'orders', $1, $2)`,
          [orderId, JSON.stringify({
            amount: Number(pay[0].amount),
            reason: 'Automatic refund on cancellation FAILED — needs manual refund',
            error: String(e?.message || e).slice(0, 300),
          })]);
      }
    }

    // 2) wallet portion back to wallet (guard against double-credit)
    const walletUsed = Number(order.walletUsed || 0);
    if (walletUsed > 0) {
      const already = await this.dataSource.query(
        `SELECT 1 FROM wallet_transactions
          WHERE order_id = $1 AND type = 'credit' AND reason LIKE 'Refund%' LIMIT 1`, [orderId]);
      if (!already.length) {
        await this.dataSource.query(
          `UPDATE users SET wallet_balance = COALESCE(wallet_balance,0) + $1, updated_at = now()
            WHERE id = $2`, [walletUsed, order.userId]);
        await this.dataSource.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
           VALUES ($1,'credit',$2,$3,$4)`,
          [order.userId, walletUsed, `Refund for cancelled order ${order.orderNumber}`, orderId]);
      }
    }

    /* ── C2: reverse everything checkout consumed, so a cancel can't be
       farmed for free stock/coupons/referral cash. All steps are guarded by
       a single "reversal already done" marker so a double-cancel can't
       double-restore. */
    const reversed = await this.dataSource.query(
      `SELECT 1 FROM order_status_history
        WHERE order_id = $1 AND note = 'cancel-reversal-done' LIMIT 1`, [orderId]);
    if (!reversed.length) {
      // 3) restore inventory for every line, and re-activate products that
      //    were auto-hidden when they sold out.
      const items = await this.dataSource.query(
        `SELECT product_id, quantity FROM order_items WHERE order_id = $1`, [orderId]);
      for (const it of items) {
        await this.dataSource.query(
          `UPDATE inventory
              SET quantity = COALESCE(quantity,0) + $1,
                  stock_status = CASE
                    WHEN COALESCE(quantity,0) + $1 <= 0 THEN 'out_of_stock'
                    WHEN COALESCE(quantity,0) + $1 <= COALESCE(low_threshold, 5) THEN 'low'
                    ELSE 'in_stock' END,
                  updated_at = now()
            WHERE product_id = $2`, [Number(it.quantity), it.product_id]);
        // if it was hidden for being sold out and now has stock, show it again
        await this.dataSource.query(
          `UPDATE products p SET status = 'active', updated_at = now()
            FROM inventory i
           WHERE p.id = $1 AND i.product_id = p.id
             AND p.status = 'inactive' AND COALESCE(i.quantity,0) > 0`, [it.product_id]);
      }

      // 4) give back the coupon: drop its redemption row and decrement usage.
      if (order.couponId) {
        const del = returned(await this.dataSource.query(
          `DELETE FROM coupon_redemptions WHERE order_id = $1 RETURNING id`, [orderId]));
        if (del.length) {
          await this.dataSource.query(
            `UPDATE coupons SET used_count = GREATEST(COALESCE(used_count,0) - 1, 0)
              WHERE id = $1`, [order.couponId]);
        }
      }

      // 5) reverse the referral reward if THIS order triggered it — claw back
      //    the ₹50 and re-open the referral so it can convert on a real order.
      const refRewards = await this.dataSource.query(
        `SELECT user_id, amount FROM wallet_transactions
          WHERE order_id = $1 AND type = 'credit'
            AND reason LIKE 'Referral reward%'`, [orderId]);
      for (const rr of refRewards) {
        await this.dataSource.query(
          `UPDATE users SET wallet_balance = GREATEST(COALESCE(wallet_balance,0) - $1, 0),
                            updated_at = now() WHERE id = $2`,
          [Number(rr.amount), rr.user_id]);
        await this.dataSource.query(
          `INSERT INTO wallet_transactions (user_id, type, amount, reason, order_id)
           VALUES ($1,'debit',$2,'Referral reward reversed — friend''s first order was cancelled',$3)`,
          [rr.user_id, Number(rr.amount), orderId]);
      }
      await this.dataSource.query(
        `UPDATE referrals SET is_converted = false, rewarded = false, reward_amount = 0
          WHERE referred_user_id = $1 AND rewarded = true
            AND EXISTS (SELECT 1 FROM wallet_transactions
                        WHERE order_id = $2 AND reason LIKE 'Referral reward%')`,
        [order.userId, orderId]);

      // 6) reverse loyalty points earned on this order (and recompute tier).
      const lp = await this.dataSource.query(
        `SELECT COALESCE(SUM(points),0)::int AS pts FROM loyalty_points
          WHERE order_id = $1 AND type = 'earn'`, [orderId]);
      const earned = Number(lp[0]?.pts || 0);
      if (earned > 0) {
        await this.dataSource.query(
          `INSERT INTO loyalty_points (user_id, points, type, reason, order_id)
           VALUES ($1, $2, 'redeem', $3, $4)`,
          [order.userId, -earned, `Reversed — order ${order.orderNumber} cancelled`, orderId]);
        await this.dataSource.query(
          `UPDATE users SET loyalty_points = GREATEST(COALESCE(loyalty_points,0) - $1, 0)
            WHERE id = $2`, [earned, order.userId]);
        await this.dataSource.query(
          `UPDATE users SET loyalty_level = CASE
             WHEN loyalty_points >= 1000 THEN 'platinum'::loyalty_tier
             WHEN loyalty_points >= 500  THEN 'gold'::loyalty_tier
             WHEN loyalty_points >= 200  THEN 'silver'::loyalty_tier
             ELSE 'bronze'::loyalty_tier END
           WHERE id = $1`, [order.userId]);
      }

      // mark done so a second cancel can't restore twice
      await this.dataSource.query(
        `INSERT INTO order_status_history (order_id, status, note)
         VALUES ($1, 'cancelled', 'cancel-reversal-done')`, [orderId]);
    }
  }

  /* ── legacy admin create ── */
  async create(dto: CreateOrderDto) {
    const order = this.repo.create({
      ...dto,
      status: 'order_received',
      /* mint OTP at creation, same as checkout */
      deliveryOtp: String(Math.floor(1000 + Math.random() * 9000)),
    });
    const saved = await this.repo.save(order);
    await this.historyRepo.save(this.historyRepo.create({ orderId: saved.id, status: 'order_received', note: 'Order placed' }));
    return saved;
  }

  async update(id: number, dto: UpdateOrderDto) {
    const order = await this.findOne(id);
    Object.assign(order, dto);
    return this.repo.save(order);
  }

  async updateStatus(
    id: number,
    dto: UpdateOrderStatusDto,
    isAdmin = false,
    trustedCaller = false,
    riderId: number | null = null,
  ) {
    const order = await this.findOne(id);

    /* ── P0-1: the lifecycle is a state machine, not a free-for-all ───────
       Applies to EVERYONE, admin included. `delivered` and `cancelled` are
       terminal, so no caller can walk a delivered order back to `cancelled`
       and trigger refundOnCancel() after the food is gone. Post-delivery
       money movement is an explicit, audited admin action: adminRefund(). */
    assertTransition(order.status, dto.status, order.fulfillment || 'delivery');

    /* ── P0-1: authorize non-admin status changes ─────────────────────────
       The rider's identity now comes from a SIGNED TOKEN (req.riderId), never
       from dto.deliveryPartnerId — that field was a sequential primary key we
       hand to every customer in the /track payload, i.e. not a secret.
       `trustedCaller` is for internal transitions already authorized upstream
       (cancelByCustomer, which does its own ownership + status checks). */
    if (!isAdmin && !trustedCaller) {
      if (!riderId) {
        throw new ForbiddenException('Rider sign-in required to change this order.');
      }
      if (!order.deliveryPartnerId) {
        throw new ForbiddenException(
          'This order has no assigned rider. Only staff can change its status.');
      }
      if (Number(riderId) !== Number(order.deliveryPartnerId)) {
        throw new ForbiddenException('You are not the rider assigned to this order.');
      }
      // A rider can drive a delivery. A rider cannot cancel or refund one.
      assertRiderMaySet(dto.status);
    }

    /* An order cannot move to (or past) dispatch without a rider attached.
       This is what prevents the "out_for_delivery with NULL rider" bug. */
    if (['assigned_to_delivery', 'out_for_delivery', 'arriving_soon'].includes(dto.status)
        && !order.deliveryPartnerId && !isExternal(order.deliveryProvider)) {
      throw new BadRequestException(
        'Assign a rider or book a Porter before moving this order out for delivery.');
    }

    /* Don't let the rider take cash while the customer is mid-scan. Without
       this, both happen and the customer pays twice. */
    if (dto.status === 'delivered' && !isAdmin) {
      const liveQr = await this.dataSource.query(
        `SELECT 1 FROM order_qr_payments
          WHERE order_id = $1 AND status = 'active' AND close_by > now() LIMIT 1`, [id]);
      if (liveQr.length) {
        throw new BadRequestException(
          'A UPI QR is open for this order. Wait for the payment to land, or cancel the QR to take cash instead.');
      }
    }

    /* Bug #93 — the ₹3,000 COD cap was only checked when an order was
       ASSIGNED. A rider sitting at ₹2,900 could still collect a ₹500 COD order
       and walk away holding ₹3,400: the app showed the warning but never
       enforced it. Check again at the moment cash actually changes hands. */
    if (dto.status === 'delivered' && !isAdmin && order.deliveryPartnerId) {
      const codPending = await this.dataSource.query(
        `SELECT 1 FROM payments
          WHERE order_id = $1 AND method = 'cod' AND status = 'pending' LIMIT 1`, [id]);
      if (codPending.length) {
        const cash = await this.partners.cashExposure(Number(order.deliveryPartnerId));
        const cap = DeliveryPartnerService.cashCap();
        const collecting = Math.max(
          Number(order.total) - Number(order.walletUsed || 0), 0);
        if (cash + collecting > cap) {
          throw new BadRequestException(
            `Cash limit reached. You owe ₹${cash.toFixed(0)} after your pay and this ` +
            `order adds ₹${collecting.toFixed(0)} (cap ₹${cap}). Ask the ` +
            `customer to pay by UPI QR, or deposit your cash at the kitchen first.`);
        }
      }
    }

    /* ── delivered gating (§4.5 OTP / §3.4 geofence) — admin key bypasses ── */
    if (dto.status === 'delivered' && !isAdmin) {
      if (order.deliveryOtp) {
        const given = (dto.otp || '').trim();
        const expected = String(order.deliveryOtp).trim();
        if (!given || given !== expected) {
          throw new BadRequestException(
            'Wrong OTP. Ask the customer for the 4-digit code on their tracking page.');
        }
      } else if (order.deliveryLat != null && order.deliveryLng != null
                 && dto.riderLat != null && dto.riderLng != null) {
        // legacy orders without OTP: geofence 150m
        const d = haversineKm(dto.riderLat, dto.riderLng,
          Number(order.deliveryLat), Number(order.deliveryLng));
        if (d > 0.15) {
          throw new BadRequestException(
            `You're ${(d * 1000).toFixed(0)}m from the customer. Get closer to mark delivered.`);
        }
      }
    }

    order.status = dto.status;
    /* lifecycle timestamps */
    const now = new Date();
    /* The Live Orders board accepts straight into preparing_food (skipping
       order_confirmed), so accepted_at was never stamped and the tracking ETA
       counted prep time from order placement. Stamp it on either. */
    if (['order_confirmed', 'preparing_food'].includes(dto.status) && !order.acceptedAt) {
      order.acceptedAt = now;
    }
    /* Phase 1: when the food was actually ready. Food waiting for a rider is
       the main cause of cold food and was invisible until now. */
    if (dto.status === 'food_ready' && !order.readyAt) order.readyAt = now;
    if (dto.status === 'out_for_delivery' && !order.pickedUpAt) {
      order.pickedUpAt = now;
      /* OTP is already minted at order creation — nothing to do here.
         (Safety net for any legacy row that somehow has none.) */
      if (!order.deliveryOtp) {
        order.deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));
      }
    }
    if (dto.status === 'delivered') {
      order.deliveredAt = now;
      if (order.deliveryPartnerId) {
        /* §4.1/§4.2: credit the rider — base fare + distance pay + THE TIP.
           ON CONFLICT (order_id) keeps this idempotent under retries. */
        const cfg = await this.settings.get();
        const distancePay = order.distanceKm != null
          ? Number(order.distanceKm) * Number(cfg.riderPerKmPay) : 0;
        const tip = Number((order as any).tip) || 0;
        const totalPay = Number(cfg.riderBaseFare) + distancePay + tip;
        await this.dataSource.query(
          `INSERT INTO rider_earnings
             (delivery_partner_id, order_id, base_fare, distance_pay, tip, total)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (order_id) DO NOTHING`,
          [order.deliveryPartnerId, id, cfg.riderBaseFare,
           Math.round(distancePay * 100) / 100, tip, Math.round(totalPay * 100) / 100]);
      }
    }
    if (dto.status === 'cancelled') order.cancelledAt = now;
    const saved = await this.repo.save(order);

    /* ── trips + rider availability (Phase 3) ────────────────────────────
       A rider is free when their LAST bag is delivered, not after the first. */
    if (dto.status === 'out_for_delivery') await markTripPickedUp(this.dataSource, id);
    if (dto.status === 'delivered') {
      const cfg = await this.settings.get();
      const trip = await markStopDelivered(this.dataSource, id, this.returnMinutes(cfg, order));
      if (order.deliveryPartnerId) {
        await refreshRiderAvailability(this.dataSource, order.deliveryPartnerId);
        if (!trip.tripId || trip.done) {
          /* §3.3: clear the rider's last position once the run is over, so it
             doesn't leak into idle state — but not mid-trip, where the next
             customer's ETA depends on it. */
          await this.dataSource.query(
            `UPDATE delivery_partners SET current_lat = NULL, current_lng = NULL WHERE id = $1`,
            [order.deliveryPartnerId]);
        }
        /* Batch bonus: per extra order on the trip, paid on the last drop so a
           second bag is worth the rider's while. Idempotent per order row. */
        const bonus = trip.done && trip.total > 1
          ? normalizeDispatch(cfg.dispatchConfig).batchBonus * (trip.total - 1) : 0;
        if (bonus > 0) {
          await this.dataSource.query(
            `UPDATE rider_earnings SET batch_bonus = $2, total = total + $2
              WHERE order_id = $1 AND COALESCE(batch_bonus, 0) = 0`, [id, bonus]);
        }
        /* Phase 2: incentive bonuses (per-order, wait pay, target slabs). */
        await this.incentives?.onDelivered(id, Number(order.deliveryPartnerId));
      }
      /* "Delivered" must reach the customer before "sorry, ₹30 added", so queue
         it now (the later call at the end is a no-op thanks to its dedupe key). */
      await this.notify.statusChanged(id, 'delivered');
      await this.lateMakegood(saved).catch(() => { /* never block a delivery on a goodwill credit */ });
    }
    if (dto.status === 'cancelled') {
      await detachFromTrip(this.dataSource, id);
      await refreshRiderAvailability(this.dataSource, order.deliveryPartnerId);
    }

    await this.historyRepo.save(this.historyRepo.create({ orderId: id, status: dto.status, note: dto.note }));
    if (dto.status === 'delivered') {
      // scratch card minted at delivery — reward decided server-side, once per order
      if (order.userId) this.scratch.createForOrder(id, Number(order.userId)).catch(() => {});
    }

    /* COD: collected on the doorstep → mark the payment row paid.
       If the customer paid by QR, the row is already method='online'/'paid', so
       this UPDATE matches nothing and the rider is correctly credited with ZERO
       cash. Cash-in-hand only moves when actual cash actually moved. */
    if (dto.status === 'delivered') {
      /* returned(): UPDATE ... RETURNING comes back as [rows, count]. Reading it
         as rows recorded a NaN 'collect' on EVERY rider delivery, prepaid ones
         too, which made each rider's cash total NaN and the cash cap inert. */
      const cash = returned(await this.dataSource.query(
        `UPDATE payments SET status = 'paid'
          WHERE order_id = $1 AND method = 'cod' AND status = 'pending'
        RETURNING amount`, [id]));

      if (cash.length && order.deliveryPartnerId) {
        await this.dataSource.query(
          `INSERT INTO rider_cash_ledger (rider_id, order_id, kind, amount, note)
           VALUES ($1,$2,'collect',$3,$4)
           ON CONFLICT (order_id) DO NOTHING`,
          [order.deliveryPartnerId, id, Number(cash[0].amount),
           `Cash collected for ${order.orderNumber || '#' + id}`]);
      }

      // Any QR still hanging open is now moot — close it so it can't be paid
      // after the fact.
      this.cancelDoorstepQr(id).catch(() => {});
    }

    /* friendly in-app notification for the customer */
    const MSG: Record<string, { title: string; body: string }> = {
      order_confirmed:      { title: '✅ Order confirmed', body: 'The kitchen has accepted your order.' },
      preparing_food:       { title: '👨‍🍳 Cooking started', body: 'Your food is being freshly prepared.' },
      food_ready:           { title: '🍱 Food is ready', body: 'Packed and waiting for a rider.' },
      assigned_to_delivery: { title: '🛵 Rider assigned', body: 'A delivery partner is picking up your order.' },
      out_for_delivery:     { title: '🚀 Out for delivery', body: 'Your order is on its way. Track it live!' },
      delivered:            { title: '🎉 Delivered — enjoy!', body: 'Hope it was delicious. Rate your order?' },
      cancelled:            { title: '❌ Order cancelled', body: 'Your order was cancelled. Any payment will be refunded.' },
    };
    let m = MSG[dto.status];
    /* takeaway: "ready" is the moment that matters — where, and the code */
    if (m && saved.fulfillment === 'pickup') {
      const [po] = saved.pickupOutletId
        ? await this.dataSource.query(`SELECT name FROM outlets WHERE id = $1`, [saved.pickupOutletId])
        : [];
      const where = po?.name || 'the outlet';
      const PICKUP_MSG: Record<string, { title: string; body: string }> = {
        food_ready: { title: '🛍️ Ready for pickup', body: `Collect it at ${where}. Your pickup code is ${saved.deliveryOtp || '—'}.` },
        delivered:  { title: '🎉 Picked up — enjoy!', body: 'Hope it was delicious. Rate your order?' },
      };
      m = PICKUP_MSG[dto.status] || m;
    }
    /* Porter order heading out: the customer's best tracker is Porter's own
       live link, not our map (there is no house rider GPS to show). */
    if (m && dto.status === 'out_for_delivery' && isExternal(saved.deliveryProvider)) {
      const link = safeTrackingUrl(saved.externalTrackingUrl);
      m = {
        title: m.title,
        body: link
          ? `Your order is on its way with Porter. Track live: ${link}`
          : 'Your order is on its way with our Porter delivery partner.',
      };
    }
    if (m && saved.userId) {
      await this.dataSource.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app',$3,$4,true)`,
        [saved.userId, id, m.title, `Order ${saved.orderNumber || '#' + id}: ${m.body}`]);

      /* email on the big moments (optional, no-op if SMTP unset) */
      if (dto.status === 'delivered' || dto.status === 'cancelled') {
        const u = await this.dataSource.query(
          `SELECT u.email, COALESCE(b.name, 'Bites Theory') AS brand
             FROM users u, orders o LEFT JOIN brands b ON b.id = o.brand_id
            WHERE u.id = $1 AND o.id = $2`, [saved.userId, id]);
        this.mail.send(
          u[0]?.email,
          `${m.title} — ${u[0]?.brand || 'Bites Theory'}`,
          this.mail.statusHtml(saved.orderNumber || `#${id}`, m.title, m.body, u[0]?.brand),
        );
      }
    }

    /* Bug #71 — refund used to run BEFORE the "Order cancelled" notification
       was written, so the customer's bell read "💸 Refund initiated" first and
       "❌ Order cancelled" second — backwards. Money-back now runs AFTER the
       cancellation notice, so the timeline reads:
         1) ❌ Order cancelled   2) 💸 Refund initiated */
    if (dto.status === 'cancelled') {
      await this.refundOnCancel(id, (dto as any).refundTo);
    }
    /* WhatsApp: the customer hears about the moments that matter (queued, never blocks). */
    void this.notify.statusChanged(id, dto.status);
    /* a partner kitchen's delivery: tell their system */
    const ev = saved.merchantId ? eventForStatus(dto.status) : null;
    if (ev) void queueMerchantEvent(this.dataSource, id, ev);
    return saved;
  }

  getHistory(orderId: number) {
    return this.historyRepo.find({ where: { orderId }, order: { createdAt: 'ASC' } });
  }

  /* ═══════════════ DOORSTEP UPI QR — pay online at the door ═══════════════
     The rider shows a QR for the EXACT amount owed. The customer scans with any
     UPI app. Razorpay's `qr_code.credited` webhook flips the payment from cod to
     online, automatically. The rider never touches cash, so their cash-in-hand
     never moves. */

  /** Rupees the customer still owes at the door (wallet already deducted). */
  private cashToCollect(order: Order): number {
    return Math.max(Number(order.total) - Number(order.walletUsed || 0), 0);
  }

  /** The single open COD payment row for this order, or null. */
  private async pendingCodPayment(orderId: number) {
    const rows = await this.dataSource.query(
      `SELECT id, amount, status, method FROM payments
        WHERE order_id = $1 AND method = 'cod' AND status = 'pending' LIMIT 1`,
      [orderId]);
    return rows[0] || null;
  }

  /**
   * Rider taps "Customer wants to pay online" → mint a QR.
   *
   * Safe by construction:
   *  - amount is computed SERVER-side from the order; the rider never sends it
   *  - fixed_amount:true → Razorpay rejects any other amount
   *  - single_use → the QR dies after one payment; a screenshot is worthless
   *  - a partial unique index means at most ONE active QR per order can exist,
   *    so a double-tap returns the SAME QR instead of minting a second payable one
   */
  async createDoorstepQr(orderId: number, riderId: number | null) {
    const order = await this.findOne(orderId);

    if (order.status === 'cancelled') {
      throw new BadRequestException('This order is cancelled.');
    }
    const cod = await this.pendingCodPayment(orderId);
    if (!cod) {
      throw new BadRequestException(
        'Nothing to collect — this order is already paid.');
    }

    /* BUGFIX — 500 on POST /orders/:id/collect/qr.
       order_qr_payments has a UNIQUE index on (order_id) WHERE status='active',
       but NOTHING ever retired an expired row. The SELECT below skips expired
       QRs (close_by > now()), so the code happily tried to INSERT a fresh one —
       and the still-'active' expired row tripped the unique index, surfacing as
       a raw Postgres error = 500. Once a rider's QR aged past close_by, that
       order could NEVER get another QR.
       Retire anything past close_by first, then the insert is safe. */
    await this.dataSource.query(
      `UPDATE order_qr_payments
          SET status = 'closed'
        WHERE order_id = $1 AND status = 'active' AND close_by <= now()`,
      [orderId]);

    // Re-use a live QR rather than minting another one.
    const live = await this.dataSource.query(
      `SELECT razorpay_qr_id AS "qrId", image_url AS "imageUrl",
              amount_paise AS "amountPaise", close_by AS "closeBy"
         FROM order_qr_payments
        WHERE order_id = $1 AND status = 'active' AND close_by > now()
        LIMIT 1`, [orderId]);
    if (live.length) {
      return { ...live[0], amount: Number(live[0].amountPaise) / 100, reused: true };
    }

    const amount = this.cashToCollect(order);
    const [br] = await this.dataSource.query(
      `SELECT b.name FROM orders o JOIN brands b ON b.id = o.brand_id WHERE o.id = $1`, [orderId]).catch(() => []);
    const qr = await this.razorpay.createQrCode(amount, orderId, 30, br?.name);

    try {
      await this.dataSource.query(
        `INSERT INTO order_qr_payments
           (order_id, razorpay_qr_id, amount_paise, image_url, status, close_by, created_by_rider)
         VALUES ($1,$2,$3,$4,'active', to_timestamp($5), $6)`,
        [orderId, qr.id, qr.amountPaise, qr.imageUrl, qr.closeBy, riderId]);
    } catch (e: any) {
      /* Belt and braces: if two taps race, one loses the unique index. Return
         the QR that won instead of a 500. */
      if (String(e?.code) === '23505') {
        const won = await this.dataSource.query(
          `SELECT razorpay_qr_id AS "qrId", image_url AS "imageUrl",
                  amount_paise AS "amountPaise", close_by AS "closeBy"
             FROM order_qr_payments
            WHERE order_id = $1 AND status = 'active'
            LIMIT 1`, [orderId]);
        if (won.length) {
          return { ...won[0], amount: Number(won[0].amountPaise) / 100, reused: true };
        }
      }
      throw e;
    }

    return {
      qrId: qr.id,
      imageUrl: qr.imageUrl,
      amount,
      amountPaise: qr.amountPaise,
      closeBy: new Date(qr.closeBy * 1000).toISOString(),
      reused: false,
    };
  }

  /**
   * Rider's poll loop AND the customer's tracking page hit this.
   * Falls back to asking Razorpay directly if the webhook hasn't landed yet —
   * a doorstep rider cannot stand there waiting on our webhook queue.
   */
  async collectStatus(orderId: number) {
    const order = await this.findOne(orderId);
    const owed = this.cashToCollect(order);

    const paid = await this.dataSource.query(
      `SELECT 1 FROM payments
        WHERE order_id = $1 AND status = 'paid' LIMIT 1`, [orderId]);
    if (paid.length) {
      return { paid: true, method: 'online', amount: owed, qr: null };
    }

    const qrs = await this.dataSource.query(
      `SELECT razorpay_qr_id AS "qrId", image_url AS "imageUrl", status,
              amount_paise AS "amountPaise", close_by AS "closeBy"
         FROM order_qr_payments
        WHERE order_id = $1 ORDER BY id DESC LIMIT 1`, [orderId]);
    const qr = qrs[0] || null;

    // Webhook slow or lost? Ask Razorpay directly. This is the safety net that
    // keeps the rider from being stranded at the door.
    if (qr && qr.status === 'active') {
      const live = await this.razorpay.fetchQrCode(qr.qrId);
      if (live && Number(live.payments_count_received) > 0) {
        await this.settleQrPayment(orderId, qr.qrId, null, Number(live.payments_amount_received));
        return { paid: true, method: 'online', amount: owed, qr: null, viaPoll: true };
      }
    }

    return { paid: false, method: 'cod', amount: owed, qr };
  }

  /** Rider aborts the QR — customer decided to pay cash after all. */
  async cancelDoorstepQr(orderId: number) {
    const rows = await this.dataSource.query(
      `SELECT razorpay_qr_id AS "qrId" FROM order_qr_payments
        WHERE order_id = $1 AND status = 'active' LIMIT 1`, [orderId]);
    if (!rows.length) return { ok: true, nothingToCancel: true };

    await this.razorpay.closeQrCode(rows[0].qrId);
    await this.dataSource.query(
      `UPDATE order_qr_payments SET status = 'closed'
        WHERE razorpay_qr_id = $1 AND status = 'active'`, [rows[0].qrId]);
    return { ok: true, closed: rows[0].qrId };
  }

  /**
   * The money actually landed. Convert cod → online, atomically and idempotently.
   *
   * THE DANGEROUS CASE, and why this is a transaction:
   * the customer scans and pays at the same moment the rider taps "collected
   * cash". Without this, the customer pays TWICE and we keep both. Here, if the
   * COD row is already 'paid' (rider took cash first), we do NOT silently keep
   * the money — we auto-refund the QR payment and raise an incident.
   */
  async settleQrPayment(
    orderId: number,
    qrId: string,
    razorpayPaymentId: string | null,
    amountPaise: number,
  ) {
    return this.dataSource.transaction(async (mgr) => {
      // idempotency — this payment already booked?
      if (razorpayPaymentId) {
        const dupe = await mgr.query(
          `SELECT 1 FROM payments WHERE transaction_id = $1 LIMIT 1`, [razorpayPaymentId]);
        if (dupe.length) return { ok: true, alreadySettled: true };
      }

      // Lock the order row so the rider's "delivered" cannot interleave.
      const orows = await mgr.query(
        `SELECT id, total, wallet_used, order_number, user_id
           FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
      if (!orows.length) return { ok: true, ignored: 'no such order' };
      const o = orows[0];
      const owedPaise = Math.round(
        Math.max(Number(o.total) - Number(o.wallet_used || 0), 0) * 100);

      const cod = await mgr.query(
        `SELECT id, status FROM payments
          WHERE order_id = $1 AND method = 'cod' LIMIT 1`, [orderId]);

      /* ── DOUBLE COLLECTION ── rider already took cash, and now UPI money has
         landed too. Give it straight back and page a human. Keeping it is theft
         and it is exactly the kind of thing that ends up on Twitter. */
      if (cod.length && cod[0].status === 'paid' && razorpayPaymentId) {
        await mgr.query(
          `INSERT INTO payment_incidents (order_id, kind, details)
           VALUES ($1, 'double_collection', $2)`,
          [orderId, JSON.stringify({ qrId, razorpayPaymentId, amountPaise })]);
        this.razorpay.refundPayment(razorpayPaymentId, amountPaise / 100)
          .catch((e) => console.error('[qr double-collect refund]', e?.message));
        await mgr.query(
          `UPDATE order_qr_payments SET status='paid', paid_at=now(),
                  razorpay_payment_id=$2
            WHERE razorpay_qr_id = $1`, [qrId, razorpayPaymentId]);
        return { ok: true, doubleCollection: true, autoRefunded: true };
      }

      // Amount sanity. fixed_amount:true should make this impossible — so if it
      // ever fires, something is genuinely wrong and a human must look.
      if (amountPaise !== owedPaise) {
        await mgr.query(
          `INSERT INTO payment_incidents (order_id, kind, details)
           VALUES ($1, 'amount_mismatch', $2)`,
          [orderId, JSON.stringify({ qrId, razorpayPaymentId, amountPaise, owedPaise })]);
      }

      // cod -> online. The rider's cash-in-hand is never touched.
      if (cod.length) {
        await mgr.query(
          `UPDATE payments
              SET method = 'online', status = 'paid', transaction_id = $2
            WHERE id = $1 AND status = 'pending'`,
          [cod[0].id, razorpayPaymentId]);
      } else {
        await mgr.query(
          `INSERT INTO payments (order_id, method, amount, status, transaction_id)
           VALUES ($1,'online',$2,'paid',$3)`,
          [orderId, amountPaise / 100, razorpayPaymentId]);
      }

      await mgr.query(
        `UPDATE order_qr_payments
            SET status='paid', paid_at=now(), razorpay_payment_id=$2
          WHERE razorpay_qr_id = $1`, [qrId, razorpayPaymentId]);

      await mgr.query(
        `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
         VALUES ($1,$2,'in_app','✅ Payment received',$3,true)`,
        [o.user_id, orderId,
         `We received ₹${(amountPaise / 100).toFixed(2)} for order ${o.order_number || '#' + orderId}. No cash needed — thank you!`]);

      return { ok: true, settled: true, orderId, amountPaise };
    });
  }

  /**
   * P0-1 replacement path: post-delivery money movement.
   *
   * The ONLY legitimate way to return money on a delivered order. Deliberate,
   * admin-only, audited, and it does NOT touch order status, inventory,
   * coupons, referral cash or rider earnings — the food was made, delivered
   * and paid for. Reversing those was what made the old cancel-after-delivery
   * bug so expensive.
   *
   * Idempotent: the `status = 'paid'` filter means a second call finds nothing.
   */
  /**
   * S13 — everything the admin needs to manage refunds in one call:
   *   1. `refunds`   — what has ALREADY been refunded (from audit_logs, the
   *                    money source of truth), newest first.
   *   2. `refundable` — orders with a captured online payment that has NOT been
   *                    refunded yet, so an admin can act without hunting.
   *
   * Deliberately reads audit_logs instead of introducing a refunds table: the
   * audit row is written inside the same flow that calls Razorpay, so the list
   * can never disagree with what actually happened.
   */
  /** True if audit_logs has the `actor` column (see 2026-07-16-audit-actor.sql). */
  private async auditHasActor(): Promise<boolean> {
    try {
      const r = await this.dataSource.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'audit_logs' AND column_name = 'actor' LIMIT 1`);
      return r.length > 0;
    } catch { return false; }
  }

  async listRefunds(q?: string) {
    const term = (q || '').trim();

    /* BUGFIX — GET /orders/refunds/list returned 500.
       Root cause: audit_logs.actor did not exist. The column was declared on
       the entity and written by raw SQL in the refund path, but no migration
       ever created it (audit_logs predates the migrations folder), and the
       refund path had never run in production — so nothing surfaced the gap
       until this screen tried to SELECT a.actor.
       2026-07-16-audit-actor.sql adds it. This guard means a missing column can
       degrade the actor name rather than take the whole page down. */
    const hasActor = await this.auditHasActor();
    const actorCol = hasActor ? 'a.actor' : `'system'`;

    const refunds = await this.dataSource.query(
      `SELECT a.id,
              a.entity_id                         AS "orderId",
              o.order_number                      AS "orderNumber",
              o.total                             AS "orderTotal",
              o.status                            AS "orderStatus",
              u.first_name || ' ' || COALESCE(u.last_name,'') AS "customer",
              u.mobile                            AS "customerMobile",
              (a.details->>'amount')::numeric     AS amount,
              (a.details->>'partial')::boolean    AS partial,
              a.details->>'reason'                AS reason,
              a.details->>'razorpayRefundId'      AS "razorpayRefundId",
              (a.action = 'order.refund_failed')  AS failed,
              a.details->>'error'                 AS error,
              ${actorCol}                         AS actor,
              a.created_at                        AS "createdAt"
         FROM audit_logs a
         LEFT JOIN orders o ON o.id = a.entity_id
         LEFT JOIN users  u ON u.id = o.user_id
        WHERE a.action IN ('order.refund', 'order.refund_failed')
          AND ($1 = '' OR o.order_number ILIKE '%' || $1 || '%'
                       OR u.mobile ILIKE '%' || $1 || '%'
                       OR u.first_name ILIKE '%' || $1 || '%')
        ORDER BY a.created_at DESC
        LIMIT 200`, [term]);

    const refundable = await this.dataSource.query(
      `SELECT o.id                                AS "orderId",
              o.order_number                      AS "orderNumber",
              o.total                             AS "orderTotal",
              o.status                            AS "orderStatus",
              o.placed_at                         AS "placedAt",
              u.first_name || ' ' || COALESCE(u.last_name,'') AS "customer",
              u.mobile                            AS "customerMobile",
              p.amount                            AS "paidAmount",
              p.transaction_id                    AS "transactionId"
         FROM orders o
         JOIN payments p ON p.order_id = o.id
                        AND p.method = 'online'
                        AND p.status = 'paid'
                        AND p.transaction_id IS NOT NULL
         LEFT JOIN users u ON u.id = o.user_id
        WHERE o.deleted_at IS NULL
          AND ($1 = '' OR o.order_number ILIKE '%' || $1 || '%'
                       OR u.mobile ILIKE '%' || $1 || '%'
                       OR u.first_name ILIKE '%' || $1 || '%')
        ORDER BY o.placed_at DESC
        LIMIT 100`, [term]);

    const totalRefunded = refunds
      .filter((r: any) => !r.failed)
      .reduce((sum: number, r: any) => sum + Number(r.amount || 0), 0);
    const failedCount = refunds.filter((r: any) => r.failed).length;

    return {
      refunds,
      refundable,
      summary: {
        count: refunds.length,
        totalRefunded: Math.round(totalRefunded * 100) / 100,
        refundableCount: refundable.length,
        failedCount,
      },
    };
  }

  /**
   * Compute the GST on an order.
   *
   * Key decision — INCLUSIVE vs EXCLUSIVE:
   *  In India, restaurant menu prices are almost always shown GST-inclusive:
   *  a ₹100 thali costs the customer ₹100, and ₹4.76 of that IS the tax
   *  (100 - 100/1.05). So with gstInclusive = true we EXTRACT tax from the
   *  price rather than adding it — the customer's total does not change, we're
   *  just declaring what portion was tax. Flipping to exclusive would silently
   *  raise every price by 5%, which is why it defaults to inclusive.
   *
   * Restaurant GST (5%, no input credit) applies to FOOD, not the delivery fee
   * — hence gstOnDelivery defaults to false.
   *
   * Returns zeros when GST is off, so nothing changes until you register.
   */
  private computeGst(cfg: any, foodAmount: number, deliveryCharge: number) {
    if (!cfg?.gstEnabled) {
      return { taxRate: 0, tax: 0, cgst: 0, sgst: 0 };
    }
    const rate = Number(cfg.gstRate ?? 5);
    const base = Number(foodAmount) + (cfg.gstOnDelivery ? Number(deliveryCharge) : 0);
    if (base <= 0 || rate <= 0) return { taxRate: rate, tax: 0, cgst: 0, sgst: 0 };

    const tax = cfg.gstInclusive
      ? base - base / (1 + rate / 100)   // extract from an inclusive price
      : base * (rate / 100);             // add on top

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const total = round2(tax);
    // CGST + SGST must sum EXACTLY to the total — halve, then derive the
    // second half by subtraction so a rounding cent can never go missing.
    const cgst = round2(total / 2);
    return { taxRate: rate, tax: total, cgst, sgst: round2(total - cgst) };
  }

  /** Indian financial year for a date: Apr-Mar. 2026-07-16 -> '2026-27'. */
  private financialYear(d = new Date()): string {
    const y = d.getFullYear();
    const startYear = d.getMonth() >= 3 ? y : y - 1;  // month 3 = April
    return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
  }

  /**
   * Issue the next invoice number in an unbroken, per-financial-year series.
   *
   * MUST run inside the checkout transaction with a row lock: two simultaneous
   * checkouts using MAX()+1 would get the SAME number, and duplicate invoice
   * numbers are a compliance failure, not just a bug.
   */
  private async nextInvoiceNo(mgr: any, cfg: any): Promise<string | null> {
    if (!cfg?.gstEnabled) return null;   // no GST, no legal invoice series
    const fy = this.financialYear();
    const prefix = String(cfg.invoicePrefix || 'BT').toUpperCase();
    const [row] = await mgr.query(
      `INSERT INTO invoice_sequences (fy, last_number)
       VALUES ($1, 1)
       ON CONFLICT (fy) DO UPDATE
         SET last_number = invoice_sequences.last_number + 1,
             updated_at = now()
       RETURNING last_number`, [fy]);
    return `${prefix}/${fy}/${String(row.last_number).padStart(4, '0')}`;
  }

  async adminRefund(orderId: number, reason: string, amountRupees?: number) {
    const order = await this.findOne(orderId);
    if (!reason || !reason.trim()) {
      throw new BadRequestException('A refund reason is required (it goes in the audit log).');
    }

    const pay = await this.dataSource.query(
      `SELECT id, amount, transaction_id FROM payments
        WHERE order_id = $1 AND method = 'online' AND status = 'paid'
          AND transaction_id IS NOT NULL LIMIT 1`, [orderId]);

    if (!pay.length) {
      throw new BadRequestException(
        'No captured online payment to refund on this order (already refunded, or COD).');
    }

    const full = Number(pay[0].amount);
    const amount = amountRupees && amountRupees > 0 ? Math.min(amountRupees, full) : full;
    const isPartial = amount < full;

    const refund = await this.razorpay.refundPayment(pay[0].transaction_id, amount);

    // Only a FULL refund closes out the payment row; a partial leaves it 'paid'
    // so the remainder is still reconcilable.
    if (!isPartial) {
      await this.dataSource.query(
        `UPDATE payments SET status = 'refunded' WHERE id = $1`, [pay[0].id]);
    }

    await this.dataSource.query(
      `INSERT INTO audit_logs (actor, action, entity, entity_id, details)
       VALUES ('admin', 'order.refund', 'orders', $1, $2)`,
      [orderId, JSON.stringify({
        amount, full, partial: isPartial, reason, razorpayRefundId: refund?.id ?? null,
      })]);

    await this.dataSource.query(
      `INSERT INTO notifications (user_id, order_id, channel, title, body, is_sent)
       VALUES ($1,$2,'in_app','💸 Refund initiated',$3,true)`,
      [order.userId, orderId,
       `₹${amount} refund started (ref ${refund?.id || ''}). It usually reaches your account in 5–7 working days.`]);

    return { ok: true, orderId, amount, partial: isPartial, razorpayRefundId: refund?.id ?? null };
  }

  /**
   * P1: orders are financial records — never hard-delete them. You will need
   * this row for a chargeback dispute six months from now.
   */
  async remove(id: number) {
    const order = await this.findOne(id);
    await this.dataSource.query(
      `UPDATE orders SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`, [id]);
    await this.dataSource.query(
      `INSERT INTO audit_logs (actor, action, entity, entity_id, details)
       VALUES ('admin', 'order.soft_delete', 'orders', $1, $2)`,
      [id, JSON.stringify({ status: order.status, orderNumber: order.orderNumber })]);
    return { deleted: true, softDeleted: true, id };
  }
}
