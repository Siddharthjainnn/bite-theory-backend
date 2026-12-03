import {
  Scheme, acceptPct, appliesAt, cleanSlabs, hoursText, ist, istMidnight, periodOf,
  perOrderBonuses, runsOnDay, slabProgress, waitPay, monthlyExposure,
} from './incentives.algo';

/* 2026-12-03 is a Thursday. 13:00 IST = 07:30 UTC. */
const at = (ymd: string, hhmm: string) => new Date(Date.parse(`${ymd}T${hhmm}:00+05:30`));

const base: Scheme = { id: 1, name: 'x', kind: 'peak', active: true };

describe('IST clock', () => {
  it('uses India time, not the server zone', () => {
    const p = ist(at('2026-12-03', '00:30')); // 19:00 UTC on the 2nd
    expect(p.date).toBe('2026-12-03');
    expect(p.dow).toBe(4);
    expect(p.minOfDay).toBe(30);
    expect(p.weekStart).toBe('2026-11-30');
  });
  it('Sunday belongs to the week that started on Monday', () => {
    expect(ist(at('2026-12-06', '23:59')).weekStart).toBe('2026-11-30');
    expect(ist(at('2026-12-07', '00:00')).weekStart).toBe('2026-12-07');
  });
  it('istMidnight is 18:30 UTC the day before', () => {
    expect(istMidnight('2026-12-03').toISOString()).toBe('2026-12-02T18:30:00.000Z');
  });
});

describe('appliesAt', () => {
  const lunch: Scheme = { ...base, startMin: 12 * 60, endMin: 15 * 60 };
  it('inside and outside the hours', () => {
    expect(appliesAt(lunch, at('2026-12-03', '12:00'))).toBe(true);
    expect(appliesAt(lunch, at('2026-12-03', '14:59'))).toBe(true);
    expect(appliesAt(lunch, at('2026-12-03', '15:00'))).toBe(false);
  });
  it('overnight window', () => {
    const late: Scheme = { ...base, startMin: 22 * 60, endMin: 2 * 60 };
    expect(appliesAt(late, at('2026-12-03', '23:00'))).toBe(true);
    expect(appliesAt(late, at('2026-12-03', '01:00'))).toBe(true);
    expect(appliesAt(late, at('2026-12-03', '03:00'))).toBe(false);
  });
  it('weekdays, dates and the switch', () => {
    expect(appliesAt({ ...base, days: [6, 7] }, at('2026-12-03', '12:00'))).toBe(false);
    expect(appliesAt({ ...base, days: [4] }, at('2026-12-03', '12:00'))).toBe(true);
    expect(appliesAt({ ...base, startsOn: '2026-12-04' }, at('2026-12-03', '12:00'))).toBe(false);
    expect(appliesAt({ ...base, endsOn: '2026-12-03' }, at('2026-12-03', '23:59'))).toBe(true);
    expect(appliesAt({ ...base, active: false }, at('2026-12-03', '12:00'))).toBe(false);
  });
  it('runsOnDay ignores hours', () => {
    expect(runsOnDay({ ...base, startMin: 60, endMin: 120, days: [4] }, '2026-12-03')).toBe(true);
    expect(runsOnDay({ ...base, days: [5] }, '2026-12-03')).toBe(false);
  });
});

describe('slabs', () => {
  const slabs = [{ orders: 20, amount: 200 }, { orders: 10, amount: 50 }, { orders: 15, amount: 120 }];
  it('pays the best slab reached, not the sum', () => {
    expect(slabProgress(slabs, 9).earned).toBe(0);
    expect(slabProgress(slabs, 10).earned).toBe(50);
    expect(slabProgress(slabs, 17).earned).toBe(120);
    expect(slabProgress(slabs, 25).earned).toBe(200);
  });
  it('tells the rider what is next', () => {
    const p = slabProgress(slabs, 14);
    expect(p.next).toEqual({ orders: 15, amount: 120 });
    expect(p.toNext).toBe(1);
    expect(slabProgress(slabs, 20).next).toBeNull();
  });
  it('cleans junk rows and duplicates', () => {
    expect(cleanSlabs([{ orders: '5', amount: '30' }, { orders: 0, amount: 9 }, { orders: 5, amount: 40 }, null]))
      .toEqual([{ orders: 5, amount: 40 }]);
  });
  it('a smaller amount at a higher slab never lowers pay', () => {
    expect(slabProgress([{ orders: 5, amount: 100 }, { orders: 10, amount: 60 }], 12).earned).toBe(100);
  });
});

describe('per-order bonuses', () => {
  const schemes: Scheme[] = [
    { ...base, id: 1, name: 'Lunch rush', kind: 'peak', amount: 10, startMin: 720, endMin: 900 },
    { ...base, id: 2, name: 'Rain bonus', kind: 'surge', amount: 15 },
    { ...base, id: 3, name: 'Far order', kind: 'long_distance', amount: 6, threshold: 5, capPerOrder: 30 },
    { ...base, id: 4, name: 'Daily', kind: 'daily_target', slabs: [{ orders: 1, amount: 9 }] },
  ];
  it('stacks peak + surge + long distance; targets are not per order', () => {
    const b = perOrderBonuses(schemes, { at: at('2026-12-03', '13:00'), distanceKm: 7.5 });
    expect(b.map((x) => [x.incentiveId, x.amount])).toEqual([[1, 10], [2, 15], [3, 15]]);
  });
  it('outside the rush, short trip: only surge', () => {
    const b = perOrderBonuses(schemes, { at: at('2026-12-03', '17:00'), distanceKm: 3 });
    expect(b.map((x) => x.incentiveId)).toEqual([2]);
  });
  it('long distance is capped', () => {
    const b = perOrderBonuses([schemes[2]], { at: at('2026-12-03', '17:00'), distanceKm: 20 });
    expect(b[0].amount).toBe(30);
  });
});

describe('wait pay, acceptance, periods', () => {
  const w: Scheme = { ...base, kind: 'wait_pay', amount: 1, threshold: 10, capPerOrder: 25 };
  it('pays whole minutes after the free ones, capped', () => {
    expect(waitPay(w, 9)).toBe(0);
    expect(waitPay(w, 14.9)).toBe(4);
    expect(waitPay(w, 60)).toBe(25);
  });
  it('acceptance rate', () => {
    expect(acceptPct(0, 0)).toBe(100);
    expect(acceptPct(8, 2)).toBe(80);
  });
  it('periods', () => {
    expect(periodOf('daily_target', at('2026-12-03', '23:00')).key).toBe('d:2026-12-03');
    expect(periodOf('weekly_target', at('2026-12-03', '23:00'))).toEqual(
      { start: '2026-11-30', end: '2026-12-07', key: 'w:2026-11-30' });
  });
  it('hours text', () => {
    expect(hoursText({ startMin: 720, endMin: 900 })).toBe('12 pm–3 pm');
    expect(hoursText({ startMin: 19 * 60 + 30, endMin: 22 * 60 })).toBe('7:30 pm–10 pm');
    expect(hoursText({ startMin: null, endMin: null })).toBe('');
  });
  it('exposure for a daily target = top slab × riders × days', () => {
    expect(monthlyExposure({ ...base, kind: 'daily_target', slabs: [{ orders: 20, amount: 200 }] }, 5, 100))
      .toBe(30000);
  });
});
