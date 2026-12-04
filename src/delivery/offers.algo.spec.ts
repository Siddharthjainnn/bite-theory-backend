import {
  DEFAULT_OFFER_SETTINGS as S,
  insertionExtraKm,
  OfferRider,
  offerEligible,
  offerPay,
  planOffer,
  rankForOffer,
} from './offers.algo';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 4, 13, 0, 0);

function rider(id: number, over: Partial<OfferRider> = {}): OfferRider {
  return {
    id, name: `R${id}`, state: 'at_kitchen', availableAt: NOW,
    cashHeadroom: 3000, deliveriesToday: 0, capacity: 2, plannedOrders: 0, ...over,
  };
}

describe('offerEligible', () => {
  it('skips offline riders and cash orders over the cap', () => {
    expect(offerEligible(rider(1, { state: 'offline' }), 0, NOW)).toBe(false);
    expect(offerEligible(rider(1, { cashHeadroom: 100 }), 250, NOW)).toBe(false);
    expect(offerEligible(rider(1, { cashHeadroom: 100 }), 0, NOW)).toBe(true); // prepaid is fine
  });

  it('a rider holding orders gets more only if the bike has room', () => {
    expect(offerEligible(rider(1, { state: 'assigned', plannedOrders: 1, capacity: 2 }), 0, NOW)).toBe(true);
    expect(offerEligible(rider(1, { state: 'assigned', plannedOrders: 2, capacity: 2 }), 0, NOW)).toBe(false);
  });

  it('a rider out delivering only if back soon', () => {
    expect(offerEligible(rider(1, { state: 'on_trip', availableAt: NOW + 10 * MIN }), 0, NOW)).toBe(true);
    expect(offerEligible(rider(1, { state: 'on_trip', availableAt: NOW + 25 * MIN }), 0, NOW)).toBe(false);
  });
});

describe('rankForOffer', () => {
  const readyAt = NOW + 12 * MIN;

  it('prefers a rider back just before the food is ready over one who makes it wait', () => {
    const early = rider(1, { state: 'at_kitchen', availableAt: NOW });                   // idle 10 min
    const justInTime = rider(2, { state: 'on_trip', availableAt: NOW + 9 * MIN });      // idle 1 min
    const late = rider(3, { state: 'on_trip', availableAt: NOW + 14 * MIN });           // food waits 4 min
    expect(rankForOffer([early, late, justInTime], readyAt, 0, NOW).map((r) => r.id)).toEqual([2, 3, 1]);
  });

  it('equal timing: the rider with fewer deliveries today goes first (fair share)', () => {
    const busy = rider(1, { deliveriesToday: 9 });
    const fresh = rider(2, { deliveriesToday: 2 });
    expect(rankForOffer([busy, fresh], readyAt, 0, NOW).map((r) => r.id)).toEqual([2, 1]);
  });

  it('drops riders who cannot take it', () => {
    const capped = rider(1, { cashHeadroom: 50 });
    const ok = rider(2);
    expect(rankForOffer([capped, ok], readyAt, 300, NOW).map((r) => r.id)).toEqual([2]);
  });
});

describe('planOffer (waves)', () => {
  const ranked = [5, 3, 8, 1, 9];
  const fresh = { startedAt: null, ringing: [], done: [], alerted: false };

  it('first pass rings the best 3 only', () => {
    expect(planOffer(ranked, fresh, NOW)).toMatchObject({ start: true, wave: 1, ring: [5, 3, 8] });
  });

  it('wave 1: a decline is replaced by the next best straight away', () => {
    const p = planOffer(ranked, { startedAt: NOW - 10_000, ringing: [5, 8], done: [3], alerted: false }, NOW);
    expect(p).toMatchObject({ start: false, wave: 1, ring: [1] });
  });

  it('after 25 s every eligible rider rings (nobody twice, decliners never)', () => {
    const p = planOffer(ranked, { startedAt: NOW - 30_000, ringing: [5, 3, 8], done: [1], alerted: false }, NOW);
    expect(p).toMatchObject({ wave: 2, ring: [9] });
  });

  it('withdraws a ringing offer when the rider stops being eligible', () => {
    const p = planOffer([5, 8], { startedAt: NOW - 5_000, ringing: [5, 3], done: [], alerted: false }, NOW);
    expect(p.withdraw).toEqual([3]);
  });

  it('alerts the kitchen once after 2 minutes with no taker', () => {
    const late = { startedAt: NOW - 121_000, ringing: [5, 3, 8, 1, 9], done: [], alerted: false };
    expect(planOffer(ranked, late, NOW).alertKitchen).toBe(true);
    expect(planOffer(ranked, { ...late, alerted: true }, NOW).alertKitchen).toBe(false);
    expect(planOffer(ranked, { ...late, startedAt: NOW - 60_000 }, NOW).alertKitchen).toBe(false);
  });

  it('nobody eligible yet: nothing rings, the order keeps waiting', () => {
    expect(planOffer([], fresh, NOW)).toMatchObject({ start: true, ring: [] });
  });

  it('respects a custom wave size', () => {
    expect(planOffer(ranked, fresh, NOW, { ...S, waveSize: 1 }).ring).toEqual([5]);
  });
});

describe('offerPay', () => {
  it('base fare + distance pay + tip, as credited on delivery', () => {
    expect(offerPay(20, 5, 3.4, 10)).toBe(47);
    expect(offerPay(20, 5, null, 0)).toBe(20);
  });
});

describe('add-on ("on your route")', () => {
  const ranked = [5, 3, 8, 1];
  it('rings only the rider holding the trip for the first 20 s', () => {
    const st = { startedAt: null, ringing: [], done: [], alerted: false, preferred: 8 };
    expect(planOffer(ranked, st, NOW)).toMatchObject({ wave: 1, ring: [8] });
    expect(planOffer(ranked, { ...st, startedAt: NOW - 10_000, ringing: [8] }, NOW).ring).toEqual([]);
  });

  it('then the normal best-3 wave, keeping that rider ringing', () => {
    const p = planOffer(ranked, { startedAt: NOW - 21_000, ringing: [8], done: [], alerted: false, preferred: 8 }, NOW);
    expect(p).toMatchObject({ wave: 1, ring: [5, 3] });
  });

  it('everyone after 20 s + 25 s', () => {
    const p = planOffer(ranked, { startedAt: NOW - 46_000, ringing: [8, 5, 3], done: [], alerted: false, preferred: 8 }, NOW);
    expect(p).toMatchObject({ wave: 2, ring: [1] });
  });

  it('declined add-on goes straight to the normal waves', () => {
    const p = planOffer(ranked, { startedAt: NOW - 5_000, ringing: [], done: [8], alerted: false, preferred: 8 }, NOW);
    expect(p.ring).toEqual([5, 3, 1]);
  });
});

describe('insertionExtraKm', () => {
  const store = { lat: 22.7533, lng: 75.8937 };
  it('an order on the way adds almost nothing', () => {
    const far = { lat: 22.7700, lng: 75.8937 };     // ~1.9 km north
    const between = { lat: 22.7620, lng: 75.8937 }; // on the same line
    expect(insertionExtraKm(store, [far], between)).toBe(0);
  });
  it('an order the other way adds the round trip', () => {
    const north = { lat: 22.7700, lng: 75.8937 };
    const south = { lat: 22.7400, lng: 75.8937 };   // ~1.5 km south
    expect(insertionExtraKm(store, [north], south)).toBeGreaterThan(2.5);
  });
});

describe('cash-smart dispatch', () => {
  const R = (id: number, over: Record<string, unknown> = {}) => ({
    id, name: `r${id}`, state: 'at_kitchen' as const, availableAt: NOW, cashHeadroom: 3000,
    deliveriesToday: 0, capacity: 2, plannedOrders: 0, ...over,
  });
  it('a COD order goes first to the rider we already owe at least its cash', () => {
    const a = R(1, { deliveriesToday: 0, owedToRider: 0 });
    const b = R(2, { deliveriesToday: 3, owedToRider: 400 });
    expect(rankForOffer([a, b], NOW + 10 * 60_000, 300, NOW).map((r) => r.id)).toEqual([2, 1]);
  });
  it('prepaid orders ignore it', () => {
    const a = R(1, { deliveriesToday: 0, owedToRider: 0 });
    const b = R(2, { deliveriesToday: 3, owedToRider: 400 });
    expect(rankForOffer([a, b], NOW + 10 * 60_000, 0, NOW).map((r) => r.id)).toEqual([1, 2]);
  });
  it('never beats a rider who is much closer to on time', () => {
    const near = R(1, { availableAt: NOW });
    const far = R(2, { availableAt: NOW + 30 * 60_000, owedToRider: 1000 });
    expect(rankForOffer([near, far], NOW + 10 * 60_000, 300, NOW)[0].id).toBe(1);
  });
});
