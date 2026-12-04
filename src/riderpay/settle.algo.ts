/**
 * Daily rider settlement: the pure money rules (no database), unit-tested.
 *
 *   due  = what we owe the rider  (delivery pay + tips + bonuses − already paid)
 *   cash = COD cash the rider holds (collected − deposited)
 *
 * Netting: the rider keeps cash up to what we owe them, as pay.
 *   due ₹600, cash ₹400 → keep ₹400, transfer ₹200, rider owes ₹0
 *   due ₹600, cash ₹800 → keep ₹600, transfer ₹0,   rider owes ₹200
 *
 * Cash limit: what matters is what the rider actually owes us
 * (exposure = cash − due), not the gross cash in their pocket.
 */

export type Balance = { earned: number; paid: number; due: number; cash: number };

export type PayConfig = {
  mode: 'off' | 'approve' | 'auto';
  runAtMin: number;     // IST minutes after midnight
  minPayout: number;    // smaller amounts roll over to the next day
  maxAuto: number;      // larger amounts wait for a human
  netting: boolean;
};

export type PlanAction = 'transfer' | 'manual' | 'hold' | 'none';

export type Plan = {
  keep: number;        // cash the rider keeps as pay
  transfer: number;    // ₹ to send now
  rollover: number;    // ₹ still owed to the rider after this run
  cashOwed: number;    // ₹ the rider must still hand over
  action: PlanAction;
  reason: string;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Money we owe minus money already paid; never negative. */
export function dueOf(earned: number, paid: number): number {
  return r2(Math.max(0, earned - paid));
}

/** What the rider owes us after netting: the number the cash cap applies to. */
export function exposure(cash: number, due: number): number {
  return r2(Math.max(0, cash - due));
}

/** What we owe the rider after netting. Cash-smart dispatch prefers these riders for COD. */
export function owedToRider(cash: number, due: number): number {
  return r2(Math.max(0, due - cash));
}

/**
 * One rider's settlement for this run.
 * hasVpa: the rider has an admin-approved UPI ID.
 * providerReady: RazorpayX is connected (keys + account number).
 */
export function planSettlement(
  b: Pick<Balance, 'due' | 'cash'>,
  cfg: Pick<PayConfig, 'minPayout' | 'maxAuto' | 'netting'>,
  hasVpa: boolean,
  providerReady: boolean,
): Plan {
  const due = r2(Math.max(0, b.due));
  const cash = r2(Math.max(0, b.cash));
  const keep = cfg.netting ? r2(Math.min(cash, due)) : 0;
  const rest = r2(due - keep);
  const cashOwed = r2(cash - keep);
  const base = { keep, cashOwed };

  if (rest <= 0) return { ...base, transfer: 0, rollover: 0, action: 'none', reason: '' };
  if (rest < cfg.minPayout) {
    return { ...base, transfer: 0, rollover: rest, action: 'none', reason: `Below ₹${cfg.minPayout}: paid with the next run` };
  }
  if (!hasVpa) return { ...base, transfer: 0, rollover: rest, action: 'hold', reason: 'No approved UPI ID' };
  if (rest > cfg.maxAuto) {
    return { ...base, transfer: 0, rollover: rest, action: 'hold', reason: `Above the ₹${cfg.maxAuto} daily limit: approve by hand` };
  }
  if (!providerReady) {
    return { ...base, transfer: 0, rollover: rest, action: 'manual', reason: 'RazorpayX not connected: pay by hand' };
  }
  return { ...base, transfer: rest, rollover: 0, action: 'transfer', reason: '' };
}

const IST_MS = 330 * 60_000;

/** IST calendar date (YYYY-MM-DD) of an instant. */
export function istDate(at: Date): string {
  return new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);
}

/** IST minutes after midnight of an instant. */
export function istMinute(at: Date): number {
  const d = new Date(at.getTime() + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** Monday (IST) of the week containing `at`, as YYYY-MM-DD. */
export function istWeekStart(at: Date): string {
  const d = new Date(at.getTime() + IST_MS);
  const dow = (d.getUTCDay() + 6) % 7; // 0 = Mon
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

/** The next automatic run after `now`. */
export function nextRunAt(now: Date, runAtMin: number): Date {
  const today = istDate(now);
  const at = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS + runAtMin * 60_000);
  const t = at(today);
  if (t.getTime() > now.getTime()) return t;
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return at(tomorrow);
}

/** Should the automatic run fire now? Once a day, at or after run time. */
export function autoRunDue(now: Date, cfg: Pick<PayConfig, 'mode' | 'runAtMin'>, ranToday: boolean): boolean {
  return cfg.mode === 'auto' && !ranToday && istMinute(now) >= cfg.runAtMin;
}

/** UPI ID shape RazorpayX accepts: 3–100 chars, one @, [a-zA-Z0-9.-] around it. */
export function validVpa(v: string): boolean {
  return /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/.test(v) && v.length >= 3 && v.length <= 100;
}

/** RazorpayX contact name: 3–50 chars, not ending in a special char other than '.'. */
export function contactName(name: string, fallback: string): string {
  let n = String(name || '').replace(/[^a-zA-Z0-9 .'-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50);
  n = n.replace(/[^a-zA-Z0-9.]+$/, '');
  return n.length >= 3 ? n : fallback;
}

/** A 6-digit counter hand-over code. */
export function handoverCode(rand: () => number = Math.random): string {
  return String(Math.floor(rand() * 900000) + 100000);
}
