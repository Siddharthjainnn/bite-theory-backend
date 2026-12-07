import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { SettingsService } from '../settings/settings.service';
import { OutboxService } from '../notify/outbox.service';
import { NotifyService } from '../notify/notify.service';
import { returned } from '../common/sql.util';
import { TEMPLATES, brandTemplate, firstName, toE164India } from '../notify/notify.config';
import { Brand, BrandsService } from '../brands/brands.service';
import {
  SEND_WINDOW_MS,
  StorefrontConfig,
  launchPhase,
  normalizeStorefront,
} from './storefront.config';

const mask = (p: string) =>
  String(p).replace(
    /^(\d{2})(\d+)(\d{4})$/,
    (_x, a: string, mid: string, b: string) =>
      `+${a} ${'•'.repeat(mid.length)}${b}`,
  );

/**
 * StorefrontService — the launch "Notify me" list and its opening-day WhatsApp.
 *
 * The list is plain rows (unique by phone). At the opening time a 60-second
 * check claims un-notified rows (FOR UPDATE SKIP LOCKED, so two API instances
 * never both claim one) and queues one WhatsApp each through the outbox,
 * whose dedupe key makes a second send impossible anyway.
 */
@Injectable()
export class StorefrontService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorefrontService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly settings: SettingsService,
    private readonly outbox: OutboxService,
    private readonly brands: BrandsService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.LAUNCH_SENDER === 'off')
      return;
    this.timer = setInterval(() => {
      void this.sendOpeningDay();
    }, 60_000);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** A brand's home-page settings (Bites Theory: the store settings copy). */
  async config(brand?: Brand): Promise<StorefrontConfig> {
    const store = (await this.settings.get()).storefrontConfig;
    return brand ? this.brands.storefront(brand, store) : normalizeStorefront(store);
  }

  /** Customer taps "Notify me". Signed in → their profile mobile; else the phone they typed. */
  async subscribe(
    body: { phone?: unknown; name?: unknown },
    uid: number | null,
    brandId = 1,
  ): Promise<{ ok: true; phone: string; already: boolean }> {
    let phone = typeof body?.phone === 'string' ? body.phone : '';
    let name =
      typeof body?.name === 'string' ? body.name.trim().slice(0, 80) : '';
    if (uid) {
      const [u] = await this.ds.query(
        `SELECT first_name, mobile FROM users WHERE id = $1`,
        [uid],
      );
      if (u) {
        phone = phone || u.mobile || '';
        name = name || u.first_name || '';
      }
    }
    const to = toE164India(phone);
    if (!to)
      throw new BadRequestException(
        'Please enter a valid 10-digit mobile number.',
      );
    const [row] = await this.ds.query(
      `INSERT INTO launch_subscribers (phone, name, user_id, brand_id)
       VALUES ($1, NULLIF($2, ''), $3, $4)
       ON CONFLICT (brand_id, phone) DO UPDATE
         SET name = COALESCE(launch_subscribers.name, EXCLUDED.name),
             user_id = COALESCE(launch_subscribers.user_id, EXCLUDED.user_id)
       RETURNING (xmax = 0) AS created`,
      [to, name, uid, brandId],
    );
    return { ok: true, phone: mask(to), already: !row?.created };
  }

  /**
   * Outlets for the customer: where takeaway can be collected, and which
   * kitchen cooks deliveries. Public — only what a customer may see.
   * `pickupOpen` is false until an outlet's takeaway start date (India date).
   */
  async outlets() {
    try {
      const rows = await this.ds.query(
        `SELECT id, name, address, phone, maps_url AS "mapsUrl", pickup_note AS "note",
                latitude::float AS lat, longitude::float AS lng,
                pickup_enabled AS "pickup", cooks_delivery AS "cooksDelivery",
                pickup_opens_on::text AS "opensOn",
                (pickup_enabled AND (pickup_opens_on IS NULL
                   OR pickup_opens_on <= (now() AT TIME ZONE 'Asia/Kolkata')::date)) AS "pickupOpen"
           FROM outlets WHERE is_active
          ORDER BY sort_order, id`);
      return rows;
    } catch {
      return []; // before the takeaway migration: no outlets to offer
    }
  }

  async stats(brandId = 1) {
    const [c] = await this.ds.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE notified_at IS NOT NULL)::int AS notified,
              COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS today
         FROM launch_subscribers WHERE brand_id = $1`, [brandId],
    );
    const recent = await this.ds.query(
      `SELECT phone, name, created_at FROM launch_subscribers WHERE brand_id = $1 ORDER BY id DESC LIMIT 20`, [brandId],
    );
    return {
      ...c,
      recent: recent.map((r: any) => ({ ...r, phone: mask(r.phone) })),
    };
  }

  async csv(brandId = 1): Promise<string> {
    const rows = await this.ds.query(
      `SELECT phone, COALESCE(name, '') AS name, created_at, notified_at
         FROM launch_subscribers WHERE brand_id = $1 ORDER BY id`, [brandId],
    );
    const q = (v: unknown) => {
      const s = v instanceof Date ? v.toISOString() : String(v ?? '');
      /* a leading = + - @ turns into a formula in Excel: neutralise it */
      const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    return [
      'phone,name,signed_up_at,notified_at',
      ...rows.map((r: any) =>
        [r.phone, r.name, r.created_at, r.notified_at || ''].map(q).join(','),
      ),
    ].join('\n');
  }

  /** At each brand's opening time: one WhatsApp per person on its list. Safe to call any time. */
  async sendOpeningDay(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let queued = 0;
    try {
      for (const b of await this.brands.list()) {
        queued += await this.sendFor(b, now);
      }
    } catch (e: unknown) {
      this.logger.warn(
        `Opening-day send skipped: ${e instanceof Error ? e.message : e}`,
      );
    } finally {
      this.running = false;
    }
    return queued;
  }

  private async sendFor(b: Brand, now: number): Promise<number> {
    let queued = 0;
    const { launch } = await this.config(b);
    if (!launch.enabled || !launch.autoNotify || launchPhase(launch, now) !== 'open') return 0;
    if (now - Date.parse(launch.opensAt) > SEND_WINDOW_MS) return 0;
    const where = [launch.area, launch.city].filter(Boolean).join(', ');
    const site = b.id === 1 || !b.domains.length ? NotifyService.siteUrl() : `https://${b.domains[0]}`;
    for (;;) {
      const batch = returned(
        await this.ds.query(
          `UPDATE launch_subscribers SET notified_at = now()
            WHERE id IN (SELECT id FROM launch_subscribers WHERE notified_at IS NULL AND brand_id = $1
                          ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED)
          RETURNING phone, name`, [b.id],
        ),
      );
      if (!batch.length) break;
      const optedOut = new Set<string>(
        (
          await this.ds.query(
            `SELECT RIGHT(regexp_replace(COALESCE(mobile, ''), '\\D', '', 'g'), 10) AS m
               FROM users WHERE whatsapp_opt_out = true`,
          )
        ).map((r: any) => r.m),
      );
      for (const r of batch) {
        if (optedOut.has(String(r.phone).slice(-10))) continue;
        const ok = await this.outbox.enqueue({
          audience: 'customer',
          to: r.phone,
          template: brandTemplate(TEMPLATES.outletOpen.name, b.templatePrefix),
          params: [firstName(r.name), where, site],
          kind: 'launch_open',
          /* Bites Theory keeps its original key, so nobody is messaged twice */
          dedupeKey: b.id === 1 ? `launch_open:${r.phone}` : `launch_open:${b.id}:${r.phone}`,
        });
        if (ok) queued++;
      }
    }
    if (queued) this.logger.log(`Opening day (${b.name}): queued ${queued} WhatsApp message(s).`);
    return queued;
  }
}
