import * as crypto from 'crypto';
import { NotifyService } from '../notify/notify.service';
import { STATUS_TEXT, apiStatus } from './merchant.algo';

/**
 * Queue a webhook event for a merchant delivery. Plain SQL with no Nest
 * injection, so OrdersService can call it on every status change without
 * depending on the merchants module. A no-op for Bites Theory's own orders.
 *
 * The row is the outbox: WebhooksService sends it, signs it and retries it.
 * The dedupe key stops a retried status change from sending twice.
 */

interface Q { query: (sql: string, params?: unknown[]) => Promise<any[]> }

export function trackingUrl(token: string | null | undefined): string | null {
  return token ? `${NotifyService.siteUrl()}/t/${token}` : null;
}

export async function queueMerchantEvent(
  q: Q,
  orderId: number,
  event: string,
  opts: { dedupe?: string; note?: string | null } = {},
): Promise<void> {
  try {
    const [o] = await q.query(
      `SELECT o.id, o.merchant_id, o.order_number, o.merchant_ref, o.status, o.delivery_partner_id,
              o.rider_at_store_at, o.rider_at_customer_at, o.track_token, o.is_test,
              o.delivery_issue_note, dp.name AS rider_name, dp.mobile AS rider_phone, m.webhook_url
         FROM orders o
         JOIN merchants m ON m.id = o.merchant_id
         LEFT JOIN delivery_partners dp ON dp.id = o.delivery_partner_id
        WHERE o.id = $1`, [orderId]);
    if (!o) return;
    const status = apiStatus(o);
    const payload = {
      id: `evt_${crypto.randomBytes(9).toString('base64url')}`,
      event,
      createdAt: new Date().toISOString(),
      livemode: !o.is_test,
      data: {
        deliveryId: Number(o.id),
        orderNumber: o.order_number,
        merchantRef: o.merchant_ref ?? null,
        status,
        statusText: STATUS_TEXT[status],
        rider: o.delivery_partner_id && o.rider_name
          ? { name: String(o.rider_name).split(' ')[0], phone: o.rider_phone ?? null }
          : null,
        trackingUrl: trackingUrl(o.track_token),
        note: opts.note ?? (event === 'delivery.issue' ? o.delivery_issue_note ?? null : null),
      },
    };
    const dedupe = (opts.dedupe ?? `${o.id}:${event}`).slice(0, 120);
    await q.query(
      `INSERT INTO merchant_webhook_events (merchant_id, order_id, event, dedupe_key, payload, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [o.merchant_id, o.id, event, dedupe, JSON.stringify(payload), o.webhook_url ? 'pending' : 'skipped']);
  } catch {
    /* table not migrated yet, or a hiccup: a missed webhook must never block a delivery */
  }
}
