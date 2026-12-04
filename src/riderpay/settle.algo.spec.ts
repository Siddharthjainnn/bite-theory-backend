import {
  autoRunDue, contactName, dueOf, exposure, handoverCode, istDate, istWeekStart, nextRunAt,
  owedToRider, planSettlement, validVpa,
} from './settle.algo';

const cfg = { minPayout: 50, maxAuto: 3000, netting: true };
const at = (s: string) => new Date(Date.parse(`${s}+05:30`));

describe('netting', () => {
  it('earned more than cash: keep the cash, transfer the rest', () => {
    expect(planSettlement({ due: 600, cash: 400 }, cfg, true, true))
      .toEqual({ keep: 400, transfer: 200, rollover: 0, cashOwed: 0, action: 'transfer', reason: '' });
  });
  it('cash more than earned: keep up to pay, owe the rest', () => {
    const p = planSettlement({ due: 600, cash: 800 }, cfg, true, true);
    expect([p.keep, p.transfer, p.cashOwed, p.action]).toEqual([600, 0, 200, 'none']);
  });
  it('only cash, nothing earned yet', () => {
    const p = planSettlement({ due: 0, cash: 950 }, cfg, true, true);
    expect([p.keep, p.transfer, p.cashOwed]).toEqual([0, 0, 950]);
  });
  it('netting off: all cash owed, all pay transferred', () => {
    const p = planSettlement({ due: 600, cash: 400 }, { ...cfg, netting: false }, true, true);
    expect([p.keep, p.transfer, p.cashOwed]).toEqual([0, 600, 400]);
  });
});

describe('holds and rollovers', () => {
  it('small amounts roll over', () => {
    const p = planSettlement({ due: 30, cash: 0 }, cfg, true, true);
    expect([p.transfer, p.rollover, p.action]).toEqual([0, 30, 'none']);
  });
  it('no UPI ID: hold', () => {
    expect(planSettlement({ due: 500, cash: 0 }, cfg, false, true).action).toBe('hold');
  });
  it('above the daily limit: hold for a human', () => {
    const p = planSettlement({ due: 5000, cash: 0 }, cfg, true, true);
    expect([p.action, p.rollover]).toEqual(['hold', 5000]);
  });
  it('RazorpayX not connected: manual', () => {
    const p = planSettlement({ due: 500, cash: 100 }, cfg, true, false);
    expect([p.keep, p.action, p.rollover]).toEqual([100, 'manual', 400]);
  });
});

describe('balances', () => {
  it('due never negative', () => {
    expect(dueOf(500, 700)).toBe(0);
    expect(dueOf(700.25, 200)).toBe(500.25);
  });
  it('exposure and owed are mirror images', () => {
    expect(exposure(800, 600)).toBe(200);
    expect(owedToRider(800, 600)).toBe(0);
    expect(exposure(400, 600)).toBe(0);
    expect(owedToRider(400, 600)).toBe(200);
  });
});

describe('clock', () => {
  it('IST date and week', () => {
    expect(istDate(at('2026-12-04T00:30:00'))).toBe('2026-12-04');
    expect(istWeekStart(at('2026-12-06T23:00:00'))).toBe('2026-11-30');
  });
  it('next run: today if not yet, else tomorrow', () => {
    expect(nextRunAt(at('2026-12-04T05:00:00'), 360).toISOString()).toBe('2026-12-04T00:30:00.000Z');
    expect(nextRunAt(at('2026-12-04T07:00:00'), 360).toISOString()).toBe('2026-12-05T00:30:00.000Z');
  });
  it('auto run fires once, after run time, only in auto mode', () => {
    expect(autoRunDue(at('2026-12-04T06:01:00'), { mode: 'auto', runAtMin: 360 }, false)).toBe(true);
    expect(autoRunDue(at('2026-12-04T05:59:00'), { mode: 'auto', runAtMin: 360 }, false)).toBe(false);
    expect(autoRunDue(at('2026-12-04T09:00:00'), { mode: 'auto', runAtMin: 360 }, true)).toBe(false);
    expect(autoRunDue(at('2026-12-04T09:00:00'), { mode: 'approve', runAtMin: 360 }, false)).toBe(false);
  });
});

describe('inputs', () => {
  it('UPI IDs', () => {
    expect(validVpa('ramesh.k@okaxis')).toBe(true);
    expect(validVpa('9876543210@ybl')).toBe(true);
    expect(validVpa('ramesh@')).toBe(false);
    expect(validVpa('no-at-sign')).toBe(false);
    expect(validVpa('a b@ybl')).toBe(false);
  });
  it('contact names RazorpayX accepts', () => {
    expect(contactName('Ramesh Kumar!!', 'Rider 1')).toBe('Ramesh Kumar');
    expect(contactName('Al', 'Rider 1')).toBe('Rider 1');
  });
  it('codes are 6 digits', () => {
    expect(handoverCode(() => 0)).toBe('100000');
    expect(handoverCode(() => 0.999999)).toBe('999999');
  });
});
