import { Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import { returned } from '../common/sql.util';
import { isPrivateAddress, retryDelaySec, signWebhook, webhookUrlProblem } from './merchant.algo';

export interface SendResult { ok: boolean; status: number | null; error: string | null }

/**
 * Sends merchant webhooks from the outbox (merchant_webhook_events).
 *
 *  - Every 10 s, on ONE instance (Postgres advisory lock).
 *  - Signed: `X-BT-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "<t>.<body>")>`.
 *  - Retried with back-off (30 s → 12 h, 8 tries), then marked failed. The
 *    merchant can resend from the dashboard.
 *  - Only public HTTPS addresses: the address is checked when the URL is saved
 *    AND on every connection (so a DNS change cannot point us at our own
 *    network). Redirects are not followed.
 */
@Injectable()
export class WebhooksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhooksService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private static readonly LOCK = 7_244_310;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.MERCHANT_WEBHOOK_TICKER === 'off') return;
    this.timer = setInterval(() => { void this.tick(); }, 10_000);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    const qr = this.ds.createQueryRunner();
    let locked = false;
    let sent = 0;
    try {
      await qr.connect();
      const [l] = await qr.query(`SELECT pg_try_advisory_lock($1) AS ok`, [WebhooksService.LOCK]);
      locked = !!l?.ok;
      if (!locked) return 0;
      const due = await this.ds.query(
        `SELECT id FROM merchant_webhook_events WHERE status = 'pending' AND next_at <= now()
          ORDER BY next_at, id LIMIT 50`);
      for (const e of due) {
        const r = await this.send(Number(e.id)).catch(() => null);
        if (r?.ok) sent++;
      }
    } catch (e: unknown) {
      this.logger.warn(`Webhook tick failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      if (locked) await qr.query(`SELECT pg_advisory_unlock($1)`, [WebhooksService.LOCK]).catch(() => {});
      await qr.release().catch(() => {});
      this.running = false;
    }
    return sent;
  }

  /** Try one event now and record the outcome. */
  async send(eventId: number): Promise<SendResult> {
    const [e] = await this.ds.query(
      `SELECT e.id, e.payload, e.attempts, e.status, m.webhook_url, m.webhook_secret
         FROM merchant_webhook_events e JOIN merchants m ON m.id = e.merchant_id WHERE e.id = $1`, [eventId]);
    if (!e) throw new NotFoundException('Event not found');
    if (!e.webhook_url || !e.webhook_secret) {
      await this.ds.query(
        `UPDATE merchant_webhook_events SET status = 'skipped', last_error = 'No webhook URL set' WHERE id = $1`, [eventId]);
      return { ok: false, status: null, error: 'No webhook URL set' };
    }
    const body = JSON.stringify(e.payload);
    const ts = Math.floor(Date.now() / 1000);
    const r = await WebhooksService.post(e.webhook_url, body, {
      'Content-Type': 'application/json',
      'User-Agent': 'BitesTheory-Webhooks/1.0',
      'X-BT-Event': String(e.payload?.event || ''),
      'X-BT-Event-Id': String(e.payload?.id || e.id),
      'X-BT-Signature': signWebhook(e.webhook_secret, ts, body),
    });
    const attempts = Number(e.attempts) + 1;
    if (r.ok) {
      await this.ds.query(
        `UPDATE merchant_webhook_events SET status = 'sent', attempts = $2, last_status = $3, last_error = NULL, sent_at = now()
          WHERE id = $1`, [eventId, attempts, r.status]);
    } else {
      const wait = r.error?.startsWith('Refused:') ? null : retryDelaySec(attempts);
      await this.ds.query(
        `UPDATE merchant_webhook_events
            SET status = $2, attempts = $3, last_status = $4, last_error = $5,
                next_at = CASE WHEN $6::int IS NULL THEN next_at ELSE now() + make_interval(secs => $6::int) END
          WHERE id = $1`,
        [eventId, wait == null ? 'failed' : 'pending', attempts, r.status, (r.error || '').slice(0, 300), wait]);
    }
    return r;
  }

  /** Dashboard "Resend": back in the queue, attempts reset. */
  async resend(merchantId: number, eventId: number) {
    const [e] = await this.ds.query(
      `UPDATE merchant_webhook_events SET status = 'pending', attempts = 0, next_at = now(), last_error = NULL
        WHERE id = $1 AND merchant_id = $2 RETURNING id`, [eventId, merchantId]).then(returned);
    if (!e) throw new NotFoundException('Event not found');
    return this.send(eventId);
  }

  /** Dashboard "Send test": a signed `ping` right now. */
  async ping(merchantId: number): Promise<SendResult> {
    const payload = { id: `evt_ping_${Date.now()}`, event: 'ping', createdAt: new Date().toISOString(), livemode: true, data: { message: 'Hello from Bites Theory' } };
    const [row] = await this.ds.query(
      `INSERT INTO merchant_webhook_events (merchant_id, order_id, event, dedupe_key, payload)
       VALUES ($1, NULL, 'ping', $2, $3::jsonb) RETURNING id`,
      [merchantId, `ping:${merchantId}:${Date.now()}`, JSON.stringify(payload)]);
    const r = await this.send(Number(row.id));
    if (!r.ok) {
      /* a failed test should not keep retrying in the background */
      await this.ds.query(`UPDATE merchant_webhook_events SET status = 'failed' WHERE id = $1`, [row.id]);
    }
    return r;
  }

  /**
   * POST with a public-address check at connect time. 2xx = delivered.
   * Exposed for tests (`WEBHOOK_ALLOW_PRIVATE=1` lets a local test server in).
   */
  static post(url: string, body: string, headers: Record<string, string>, timeoutMs = 8000): Promise<SendResult> {
    const allowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE === '1' && process.env.NODE_ENV !== 'production';
    const problem = allowPrivate ? null : webhookUrlProblem(url);
    if (problem) return Promise.resolve({ ok: false, status: null, error: `Refused: ${problem}` });
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: SendResult) => { if (!done) { done = true; resolve(r); } };
      const lookup = (hostname: string, options: any, cb: any) => {
        dns.lookup(hostname, { all: true }, (err, addrs) => {
          if (err) return cb(err);
          const list = (addrs || []) as dns.LookupAddress[];
          if (!list.length) return cb(new Error('No address for that host'));
          if (!allowPrivate && list.some((a) => isPrivateAddress(a.address))) {
            return cb(new Error('Refused: the host points to a private network address'));
          }
          if (options?.all) return cb(null, list);
          return cb(null, list[0].address, list[0].family);
        });
      };
      let u: URL;
      try { u = new URL(url); } catch { return finish({ ok: false, status: null, error: 'Refused: bad URL' }); }
      const isLocal = allowPrivate && u.protocol === 'http:';
      const mod: typeof https = isLocal ? (http as unknown as typeof https) : https;
      const host = u.hostname.replace(/^\[|\]$/g, '');
      const req = mod.request({
        method: 'POST', hostname: host, port: u.port || (isLocal ? 80 : 443), path: `${u.pathname}${u.search}`,
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs,
        ...(isIP(host) ? {} : { lookup }),
      }, (res: any) => {
        const status = Number(res.statusCode) || 0;
        let got = 0;
        res.on('data', (c: Buffer) => { got += c.length; if (got > 4096) res.destroy(); });
        res.on('end', () => finish({ ok: status >= 200 && status < 300, status, error: status >= 200 && status < 300 ? null : `HTTP ${status}` }));
        res.on('close', () => finish({ ok: status >= 200 && status < 300, status, error: status >= 200 && status < 300 ? null : `HTTP ${status}` }));
      });
      req.on('timeout', () => { req.destroy(new Error('Timed out after 8 s')); });
      req.on('error', (err: Error) => finish({
        ok: false, status: null,
        error: err.message.startsWith('Refused:') ? err.message : `Could not connect: ${err.message}`.slice(0, 300),
      }));
      req.end(body);
    });
  }
}
