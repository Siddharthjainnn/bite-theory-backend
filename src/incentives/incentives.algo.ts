/**
 * Rider incentives: the pure rules (no database), so every rupee is unit-tested.
 *
 * Kinds (all set by the admin in a form, no code changes):
 *  - daily_target   slabs per IST day     e.g. 10 → ₹50, 15 → ₹120, 20 → ₹200
 *  - weekly_target  slabs per IST week (Mon–Sun)  e.g. 100 → ₹700
 *  - peak           ₹ per order taken inside the scheme's hours (12–3 pm, 7–10 pm)
 *  - surge          ₹ per order while switched on (rain mode)
 *  - long_distance  ₹ per km beyond `threshold` km
 *  - wait_pay       ₹ per minute waited at the store beyond `threshold` minutes
 *
 * Slabs are NOT cumulative: reaching 20 orders pays ₹200 in total, not
 * 50 + 120 + 200. The ledger credits the difference as each slab is reached.
 *
 * All clock maths is in India time (UTC+5:30), whatever the server's zone.
 */

export type IncentiveKind =
  | 'daily_target' | 'weekly_target' | 'peak' | 'surge' | 'long_distance' | 'wait_pay';

export const KINDS: IncentiveKind[] =
  ['daily_target', 'weekly_target', 'peak', 'surge', 'long_distance', 'wait_pay'];

export type Slab = { orders: number; amount: number };

export type Scheme = {
  id: number;
  name: string;
  kind: IncentiveKind;
  active: boolean;
  startsOn?: string | null;   // 'YYYY-MM-DD' (IST), inclusive
  endsOn?: string | null;     // 'YYYY-MM-DD' (IST), inclusive
  days?: number[] | null;     // ISO weekdays 1 = Mon … 7 = Sun; empty/null = every day
  startMin?: number | null;   // minutes after IST midnight; null = all day
  endMin?: number | null;     // exclusive; may be < startMin for an overnight window
  slabs?: Slab[] | null;
  amount?: number | null;     // ₹ per order / per km / per minute
  threshold?: number | null;  // km (long_distance) or free minutes (wait_pay)
  capPerOrder?: number | null; // max ₹ per order (long_distance) or per trip (wait_pay)
  minAcceptPct?: number | null; // targets only: acceptance rate needed to be paid
};

export type Bonus = { incentiveId: number; kind: IncentiveKind; label: string; amount: number };

const IST_MS = 330 * 60_000;
const money = (n: number) => Math.round(n * 100) / 100;

/** India-time calendar parts of an instant. */
export function ist(at: Date) {
  const d = new Date(at.getTime() + IST_MS);
  const date = d.toISOString().slice(0, 10);
  const dow = ((d.getUTCDay() + 6) % 7) + 1; // 1 = Mon … 7 = Sun
  const minOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - (dow - 1)));
  return { date, dow, minOfDay, weekStart: monday.toISOString().slice(0, 10) };
}

/** The UTC instant of IST midnight at the start of `ymd`. */
export function istMidnight(ymd: string): Date {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS);
}

export function addDays(ymd: string, n: number): string {
  const t = Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** True when the scheme is running at this instant (switch, dates, weekdays, hours). */
export function appliesAt(s: Scheme, at: Date): boolean {
  if (!s.active) return false;
  const p = ist(at);
  if (s.startsOn && p.date < s.startsOn) return false;
  if (s.endsOn && p.date > s.endsOn) return false;
  if (s.days && s.days.length && !s.days.includes(p.dow)) return false;
  return inHours(s, p.minOfDay);
}

export function inHours(s: Pick<Scheme, 'startMin' | 'endMin'>, minOfDay: number): boolean {
  if (s.startMin == null || s.endMin == null || s.startMin === s.endMin) return true;
  return s.startMin < s.endMin
    ? minOfDay >= s.startMin && minOfDay < s.endMin
    : minOfDay >= s.startMin || minOfDay < s.endMin; // overnight, e.g. 22:00–02:00
}

/** Is the scheme running at any point of the day `ymd` (for showing a card)? */
export function runsOnDay(s: Scheme, ymd: string): boolean {
  if (!s.active) return false;
  if (s.startsOn && ymd < s.startsOn) return false;
  if (s.endsOn && ymd > s.endsOn) return false;
  const dow = ist(istMidnight(ymd)).dow;
  return !(s.days && s.days.length && !s.days.includes(dow));
}

/** Clean slabs: positive, sorted by orders, one amount per order count. */
export function cleanSlabs(slabs: unknown): Slab[] {
  if (!Array.isArray(slabs)) return [];
  const by = new Map<number, number>();
  for (const x of slabs) {
    const o = Math.floor(Number((x as Slab)?.orders));
    const a = money(Number((x as Slab)?.amount));
    if (o > 0 && a > 0) by.set(o, a);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([orders, amount]) => ({ orders, amount }));
}

/** Where a rider stands on a target: what is earned now, and what is next. */
export function slabProgress(slabs: Slab[], count: number) {
  const s = cleanSlabs(slabs);
  let reached: Slab | null = null;
  for (const x of s) if (count >= x.orders) reached = x;
  const next = s.find((x) => x.orders > count) || null;
  /* Paid = the best slab reached (not a sum). A badly typed slab table with a
     smaller amount at a higher count never claws money back. */
  const earned = s.filter((x) => count >= x.orders).reduce((m, x) => Math.max(m, x.amount), 0);
  return {
    count, earned, reached, next,
    toNext: next ? next.orders - count : 0,
    top: s.length ? s[s.length - 1] : null,
  };
}

/**
 * Per-order bonuses promised when the rider takes an order (peak, surge, long
 * distance). The amount is fixed at that moment, so switching rain mode off
 * later never takes money away from a rider already on the way.
 */
export function perOrderBonuses(
  schemes: Scheme[], ctx: { at: Date; distanceKm?: number | null },
): Bonus[] {
  const out: Bonus[] = [];
  for (const s of schemes) {
    if (!appliesAt(s, ctx.at)) continue;
    const rate = Number(s.amount) || 0;
    if (rate <= 0) continue;
    if (s.kind === 'peak' || s.kind === 'surge') {
      out.push({ incentiveId: s.id, kind: s.kind, label: s.name, amount: money(rate) });
    } else if (s.kind === 'long_distance') {
      const extra = Number(ctx.distanceKm || 0) - (Number(s.threshold) || 0);
      if (extra <= 0) continue;
      let amt = money(extra * rate);
      if (s.capPerOrder && s.capPerOrder > 0) amt = Math.min(amt, Number(s.capPerOrder));
      if (amt >= 1) out.push({ incentiveId: s.id, kind: s.kind, label: s.name, amount: money(amt) });
    }
  }
  return out;
}

/** Wait-time pay for one trip: ₹ per minute after the free minutes. */
export function waitPay(s: Scheme, waitedMin: number): number {
  const free = Number(s.threshold) || 0;
  const mins = Math.floor(waitedMin - free);
  if (mins <= 0) return 0;
  let amt = money(mins * (Number(s.amount) || 0));
  if (s.capPerOrder && s.capPerOrder > 0) amt = Math.min(amt, Number(s.capPerOrder));
  return money(amt);
}

/** Acceptance rate in %, from answered ring offers. No answers yet = 100. */
export function acceptPct(accepted: number, declined: number): number {
  const n = accepted + declined;
  return n === 0 ? 100 : Math.round((accepted / n) * 100);
}

/** The IST period a target counts in: its first day and its key. */
export function periodOf(kind: IncentiveKind, at: Date): { start: string; end: string; key: string } {
  const p = ist(at);
  if (kind === 'weekly_target') {
    return { start: p.weekStart, end: addDays(p.weekStart, 7), key: `w:${p.weekStart}` };
  }
  return { start: p.date, end: addDays(p.date, 1), key: `d:${p.date}` };
}

/** Human text for the hours window: "12:00–15:00", or "" for all day. */
export function hoursText(s: Pick<Scheme, 'startMin' | 'endMin'>): string {
  if (s.startMin == null || s.endMin == null || s.startMin === s.endMin) return '';
  if (Math.abs(s.endMin - s.startMin) >= 1440) return ''; // 0–24 h = all day
  const f = (m: number) => {
    const h = Math.floor(m / 60) % 24;
    const mm = m % 60;
    const ap = h < 12 ? 'am' : 'pm';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return mm ? `${h12}:${String(mm).padStart(2, '0')} ${ap}` : `${h12} ${ap}`;
  };
  return `${f(s.startMin)}–${f(s.endMin)}`;
}

/**
 * Worst-case cost of a scheme for one month, so the admin sees the bill before
 * saving it. riders = active riders; perDayOrders = typical orders a day.
 */
export function monthlyExposure(s: Scheme, riders: number, perDayOrders: number): number {
  const top = cleanSlabs(s.slabs).reduce((m, x) => Math.max(m, x.amount), 0);
  const days = s.days && s.days.length ? Math.round((30 * s.days.length) / 7) : 30;
  switch (s.kind) {
    case 'daily_target': return money(top * riders * days);
    case 'weekly_target': return money(top * riders * 4.3);
    case 'peak': {
      const share = s.startMin == null || s.endMin == null ? 1 : 0.5; // rush hours carry ~half the orders
      return money((Number(s.amount) || 0) * perDayOrders * share * days);
    }
    case 'surge': return money((Number(s.amount) || 0) * perDayOrders * 5); // ~5 rain days a month
    case 'long_distance': return money(Math.min(Number(s.capPerOrder) || 30, 30) * perDayOrders * 0.15 * days);
    case 'wait_pay': return money(Math.min(Number(s.capPerOrder) || 20, 20) * perDayOrders * 0.1 * days);
    default: return 0;
  }
}
