import { DataSource, EntityManager } from 'typeorm';
import { Balance, dueOf } from './settle.algo';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw SQL rows */

/**
 * Every rider's money position, in one query. Shared by the daily run, the
 * rider wallet, the cash limit and dispatch, so they can never disagree.
 *
 *   earned = rider_earnings (pay + tips + batch bonus) + rider_bonus_ledger, since start_at
 *   paid   = rider_payouts (sent + cash kept), since start_at, not failed/reversed
 *   cash   = rider_cash_ledger collects − rider_cash_deposits   (all time, as before)
 *
 * Before the daily-pay migration (no rider_pay_config) this degrades to
 * due = 0, i.e. exactly the old cash-only behaviour.
 */
export async function riderBalances(
  db: DataSource | EntityManager, ids?: number[],
): Promise<Map<number, Balance>> {
  const out = new Map<number, Balance>();
  const filter = ids && ids.length ? ids : null;
  let rows: any[] = [];
  try {
    rows = await db.query(
      `WITH cfg AS (SELECT start_at FROM rider_pay_config WHERE id = 1),
            e AS (SELECT delivery_partner_id AS rid, SUM(total) AS v FROM rider_earnings, cfg
                   WHERE created_at >= cfg.start_at GROUP BY 1),
            b AS (SELECT rider_id AS rid, SUM(amount) AS v FROM rider_bonus_ledger, cfg
                   WHERE created_at >= cfg.start_at GROUP BY 1),
            p AS (SELECT rider_id AS rid, SUM(amount + cash_adjusted) AS v FROM rider_payouts, cfg
                   WHERE created_at >= cfg.start_at
                     AND status NOT IN ('failed', 'reversed', 'cancelled') GROUP BY 1),
            c AS (SELECT rider_id AS rid, SUM(amount) AS v FROM rider_cash_ledger
                   WHERE kind = 'collect' GROUP BY 1),
            d AS (SELECT delivery_partner_id AS rid, SUM(amount) AS v FROM rider_cash_deposits GROUP BY 1)
       SELECT dp.id,
              COALESCE(e.v,0) + COALESCE(b.v,0) AS earned,
              COALESCE(p.v,0) AS paid,
              GREATEST(COALESCE(c.v,0) - COALESCE(d.v,0), 0) AS cash
         FROM delivery_partners dp
         LEFT JOIN e ON e.rid = dp.id LEFT JOIN b ON b.rid = dp.id LEFT JOIN p ON p.rid = dp.id
         LEFT JOIN c ON c.rid = dp.id LEFT JOIN d ON d.rid = dp.id
        WHERE ($1::bigint[] IS NULL OR dp.id = ANY($1::bigint[]))`, [filter]);
  } catch {
    /* daily pay not migrated yet: cash only */
    rows = await db.query(
      `SELECT dp.id, 0 AS earned, 0 AS paid,
              GREATEST(COALESCE((SELECT SUM(amount) FROM rider_cash_ledger WHERE rider_id = dp.id AND kind = 'collect'),0)
                     - COALESCE((SELECT SUM(amount) FROM rider_cash_deposits WHERE delivery_partner_id = dp.id),0), 0) AS cash
         FROM delivery_partners dp WHERE ($1::bigint[] IS NULL OR dp.id = ANY($1::bigint[]))`, [filter]);
  }
  for (const r of rows) {
    const earned = Math.round(Number(r.earned) * 100) / 100;
    const paid = Math.round(Number(r.paid) * 100) / 100;
    out.set(Number(r.id), { earned, paid, due: dueOf(earned, paid), cash: Math.round(Number(r.cash) * 100) / 100 });
  }
  return out;
}

export async function riderBalance(db: DataSource | EntityManager, id: number): Promise<Balance> {
  return (await riderBalances(db, [id])).get(id) || { earned: 0, paid: 0, due: 0, cash: 0 };
}
