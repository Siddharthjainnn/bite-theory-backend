/**
 * Rider offers: the Zomato-style "new order, accept?" ring.
 *
 * When the kitchen accepts an order that needs one of our riders, it is
 * OFFERED instead of assigned. Phones ring in waves:
 *
 *   wave 1  the best few riders (default 3) for a short window (default 25 s).
 *           If one of them declines, the next best takes that slot at once.
 *   wave 2  every eligible online rider, until someone accepts. Riders who
 *           come online later join in on the next pass.
 *
 * The first rider to tap Accept gets it (the database enforces one winner);
 * the other phones stop ringing. After a while with no taker (default 2 min)
 * the kitchen is alerted once, and the offer keeps ringing meanwhile.
 *
 * "Best" reuses the dispatch model: a rider who can be at the kitchen just as
 * the food is ready beats one who would make the food wait (late costs double
 * an early arrival's idle time); ties go to whoever has delivered least today
 * (fair shares), then to the rider who has been free longest. Cash orders are
 * only offered to riders with room under their cash cap.
 *
 * Everything here is pure (no database), so it is tested directly.
 */
import { Pt, RiderView } from './dispatch.algo';
import { haversineKm } from '../common/geo.util';

const MIN = 60_000;

export interface OfferSettings {
  /** riders who ring in wave 1 */
  waveSize: number;
  /** seconds wave 1 lasts before every eligible rider rings */
  waveSec: number;
  /** seconds with no taker before the kitchen is alerted (once) */
  alertSec: number;
  /** a rider on a trip still gets offers when back within this many minutes */
  onTripWithinMin: number;
  /** an "on your route" add-on rings only the rider holding that trip for this long */
  addonSec: number;
  /** cash-smart: a COD order counts this many minutes "closer" for a rider we owe at least its cash */
  cashSmartMin: number;
}

export const DEFAULT_OFFER_SETTINGS: OfferSettings = {
  waveSize: 3,
  waveSec: 25,
  alertSec: 120,
  onTripWithinMin: 15,
  addonSec: 20,
  cashSmartMin: 3,
};

export interface OfferRider extends RiderView {
  capacity: number;
  plannedOrders: number;
}

/** May this rider be offered this order at all? */
export function offerEligible(
  r: OfferRider,
  codAmount: number,
  now: number,
  s: OfferSettings = DEFAULT_OFFER_SETTINGS,
): boolean {
  if (r.state === 'offline') return false;
  if (codAmount > 0 && r.cashHeadroom < codAmount) return false;
  // already holding orders to pick up: only if the bike has room (they batch)
  if (r.state === 'assigned' && r.plannedOrders >= r.capacity) return false;
  // out delivering: only if they are back soon
  if (r.state === 'on_trip' && r.availableAt - now > s.onTripWithinMin * MIN) return false;
  return true;
}

/**
 * Best first. Cost = minutes the rider would be early (idle) or, doubled,
 * late (food waiting) against "at the kitchen 2 min before ready".
 */
export function rankForOffer<T extends OfferRider>(
  riders: T[],
  readyAt: number,
  codAmount: number,
  now: number,
  s: OfferSettings = DEFAULT_OFFER_SETTINGS,
): T[] {
  const target = readyAt - 2 * MIN;
  /* Cash-smart: a rider we already owe ≥ this order's cash keeps it as pay at
     the daily run, so nobody has to settle anything. Prefer them a little. */
  const smart = (r: OfferRider) =>
    codAmount > 0 && (r.owedToRider ?? 0) >= codAmount ? s.cashSmartMin ?? 3 : 0;
  const cost = (r: OfferRider) => {
    const d = (Math.max(r.availableAt, now) - target) / MIN;
    return (d > 0 ? d * 2 : -d) - smart(r);
  };
  return riders
    .filter((r) => offerEligible(r, codAmount, now, s))
    .sort(
      (a, b) =>
        cost(a) - cost(b) ||
        a.deliveriesToday - b.deliveriesToday ||
        a.availableAt - b.availableAt ||
        a.id - b.id,
    );
}

export interface OfferState {
  /** when this order first rang (null = not offered yet) */
  startedAt: number | null;
  /** riders with a live (ringing) offer */
  ringing: number[];
  /** riders who said no, or whose offer was withdrawn: never ring again */
  done: number[];
  /** kitchen already alerted about no taker */
  alerted: boolean;
  /** rider already holding a trip this order fits on ("on your route"): rings alone first */
  preferred?: number | null;
}

export interface OfferPlan {
  /** first pass for this order: record startedAt */
  start: boolean;
  wave: 1 | 2;
  /** new offers to create now */
  ring: number[];
  /** live offers to withdraw (rider no longer eligible) */
  withdraw: number[];
  /** tell the kitchen nobody has taken it */
  alertKitchen: boolean;
}

/** What to do for one order on this pass. `ranked` = rankForOffer output ids. */
export function planOffer(
  ranked: number[],
  st: OfferState,
  now: number,
  s: OfferSettings = DEFAULT_OFFER_SETTINGS,
): OfferPlan {
  const start = st.startedAt == null;
  const since = start ? 0 : now - (st.startedAt as number);
  const done = new Set(st.done);
  const eligible = new Set(ranked);
  const ringing = new Set(st.ringing);
  const pref = st.preferred != null && eligible.has(st.preferred) && !done.has(st.preferred)
    ? st.preferred : null;
  // An add-on rings its rider alone first; the normal waves start after that.
  const lead = pref != null ? s.addonSec * 1000 : 0;
  const wave: 1 | 2 = since >= lead + s.waveSec * 1000 ? 2 : 1;

  const withdraw = st.ringing.filter((id) => !eligible.has(id));
  const open = (pref != null ? [pref, ...ranked.filter((id) => id !== pref)] : ranked)
    .filter((id) => !done.has(id));
  const target = pref != null && since < lead
    ? [pref]
    : wave === 1 ? open.slice(0, Math.max(1, s.waveSize)) : open;
  const ring = target.filter((id) => !ringing.has(id));

  return {
    start,
    wave,
    ring,
    withdraw,
    alertKitchen: !start && !st.alerted && since >= s.alertSec * 1000,
  };
}

/** What the rider earns for this order, as the delivered-order credit computes it. */
export function offerPay(
  baseFare: number,
  perKm: number,
  distanceKm: number | null,
  tip: number,
): number {
  const pay = Number(baseFare) + (distanceKm != null ? Number(distanceKm) * Number(perKm) : 0) + (Number(tip) || 0);
  return Math.round(pay);
}

/**
 * Extra km if `add` joins a trip that goes store → stops (in order): the
 * cheapest place to insert it, straight-line. 0 when it sits on the way.
 */
export function insertionExtraKm(store: Pt, stops: Pt[], add: Pt): number {
  const d = (a: Pt, b: Pt) => haversineKm(a.lat, a.lng, b.lat, b.lng);
  const path = [store, ...stops];
  let best = Infinity;
  for (let i = 1; i <= path.length; i++) {
    const prev = path[i - 1];
    const next = path[i];
    const extra = next ? d(prev, add) + d(add, next) - d(prev, next) : d(prev, add);
    best = Math.min(best, extra);
  }
  return Math.round(Math.max(0, best) * 10) / 10;
}
