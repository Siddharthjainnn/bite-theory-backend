import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Request } from 'express';
import {
  StorefrontConfig, mergeStorefront, normalizeStorefront,
} from '../storefront/storefront.config';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw SQL rows */

export interface Brand {
  id: number;
  slug: string;
  name: string;
  shortCode: string;
  domains: string[];
  tagline: string | null;
  status: 'live' | 'coming_soon' | 'hidden';
  supportPhone: string | null;
  supportEmail: string | null;
  whatsapp: string | null;
  instagram: string | null;
  templatePrefix: string;
  storefrontConfig: Record<string, unknown> | null;
}

export const DEFAULT_BRAND_ID = 1;

const FALLBACK: Brand = {
  id: 1, slug: 'bites-theory', name: 'Bites Theory', shortCode: 'BT', domains: ['bitestheory.com', 'www.bitestheory.com'],
  tagline: null, status: 'live', supportPhone: null, supportEmail: null, whatsapp: null, instagram: null,
  templatePrefix: 'bt', storefrontConfig: null,
};

const view = (r: any): Brand => ({
  id: Number(r.id), slug: r.slug, name: r.name, shortCode: r.short_code, domains: r.domains || [],
  tagline: r.tagline ?? null, status: r.status, supportPhone: r.support_phone ?? null,
  supportEmail: r.support_email ?? null, whatsapp: r.whatsapp ?? null, instagram: r.instagram ?? null,
  templatePrefix: r.template_prefix || 'bt', storefrontConfig: r.storefront_config ?? null,
});

/** "https://www.PearlPlatter.com:443/x" → "www.pearlplatter.com" */
export function hostOf(v: unknown): string {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  try { return new URL(s.includes('://') ? s : `https://${s}`).hostname; } catch { return ''; }
}

/**
 * Which brand a request is for. In order:
 *  1. `?brand=<slug|id>` or the `x-brand` header (the websites send it; admin
 *     screens send the brand they are working on),
 *  2. the Origin / Referer host (a browser on pearlplatter.com),
 *  3. Bites Theory.
 */
export function pickBrand(brands: Brand[], req: { query?: any; headers?: any } | null | undefined): Brand {
  const def = brands.find((b) => b.id === DEFAULT_BRAND_ID) || brands[0] || FALLBACK;
  if (!req) return def;
  const asked = String(req.query?.brand ?? req.headers?.['x-brand'] ?? '').trim().toLowerCase();
  if (asked && asked !== 'all') {
    const b = brands.find((x) => x.slug === asked || String(x.id) === asked);
    if (b) return b;
  }
  for (const h of [req.headers?.origin, req.headers?.referer]) {
    const host = hostOf(h);
    if (!host) continue;
    const b = brands.find((x) => x.domains.some((d) => d.toLowerCase() === host));
    if (b) return b;
    /* local testing: pearl.localhost:3000 → pearl-platter */
    const sub = host.split('.')[0];
    const loc = host.endsWith('localhost') ? brands.find((x) => x.slug.startsWith(sub)) : null;
    if (loc) return loc;
  }
  return def;
}

/** Admin screens may ask for every brand at once (`?brand=all`). */
export function wantsAll(req: { query?: any; headers?: any } | null | undefined): boolean {
  return String(req?.query?.brand ?? req?.headers?.['x-brand'] ?? '').trim().toLowerCase() === 'all';
}

/**
 * BrandsService — the brand list (cached a minute, it almost never changes)
 * and the per-request brand. Global, so any service can ask for it.
 */
@Injectable()
export class BrandsService {
  private cache: { at: number; list: Brand[] } | null = null;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async list(fresh = false): Promise<Brand[]> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 60_000) return this.cache.list;
    let list: Brand[];
    try {
      list = (await this.ds.query(`SELECT * FROM brands ORDER BY sort_order, id`)).map(view);
    } catch {
      list = [FALLBACK]; // brands not migrated yet: everything is Bites Theory
    }
    if (!list.length) list = [FALLBACK];
    this.cache = { at: Date.now(), list };
    return list;
  }

  async get(id: number): Promise<Brand> {
    const b = (await this.list()).find((x) => x.id === Number(id));
    if (!b) throw new NotFoundException('Brand not found');
    return b;
  }

  async forRequest(req: Request | { query?: any; headers?: any } | null | undefined): Promise<Brand> {
    return pickBrand(await this.list(), req as any);
  }

  /** null = every brand (admin asked for ?brand=all); else the one brand id. */
  async scope(req: Request | { query?: any; headers?: any } | null | undefined): Promise<number | null> {
    if (wantsAll(req as any)) return null;
    return (await this.forRequest(req)).id;
  }

  /** The brand's home-page settings (Bites Theory: the store settings copy). */
  storefront(b: Brand, storeCopy: unknown): StorefrontConfig {
    return normalizeStorefront(b.id === DEFAULT_BRAND_ID ? storeCopy : b.storefrontConfig);
  }

  /** What the websites need: never the internals. */
  publicView(b: Brand) {
    return {
      id: b.id, slug: b.slug, name: b.name, shortCode: b.shortCode, tagline: b.tagline, status: b.status,
      supportPhone: b.supportPhone, supportEmail: b.supportEmail, whatsapp: b.whatsapp, instagram: b.instagram,
      domain: b.domains.find((d) => !d.startsWith('www.')) || b.domains[0] || null,
    };
  }

  async update(id: number, body: Record<string, any>) {
    const cur = await this.get(id);
    const set: Record<string, unknown> = {};
    const text = (k: string, col: string, max: number) => {
      if (body[k] === undefined) return;
      const v = String(body[k] ?? '').trim().slice(0, max);
      set[col] = v || null;
    };
    text('name', 'name', 60);
    text('tagline', 'tagline', 140);
    text('supportPhone', 'support_phone', 15);
    text('supportEmail', 'support_email', 120);
    text('whatsapp', 'whatsapp', 15);
    text('instagram', 'instagram', 120);
    if (set.name === null) throw new BadRequestException('The brand needs a name.');
    if (body.status !== undefined) {
      if (!['live', 'coming_soon', 'hidden'].includes(body.status)) throw new BadRequestException('Status must be live, coming_soon or hidden.');
      if (id === DEFAULT_BRAND_ID && body.status !== 'live') throw new BadRequestException('Bites Theory stays live.');
      set.status = body.status;
    }
    if (body.domains !== undefined) {
      const list = (Array.isArray(body.domains) ? body.domains : String(body.domains).split(','))
        .map((d: unknown) => hostOf(d)).filter(Boolean);
      if (!list.length) throw new BadRequestException('Give at least one domain.');
      set.domains = list;
    }
    if (body.storefrontConfig !== undefined && id !== DEFAULT_BRAND_ID) {
      set.storefront_config = JSON.stringify(mergeStorefront(cur.storefrontConfig, body.storefrontConfig));
    }
    const cols = Object.keys(set);
    if (cols.length) {
      await this.ds.query(
        `UPDATE brands SET ${cols.map((c, i) => `${c} = $${i + 2}${c === 'storefront_config' ? '::jsonb' : ''}`).join(', ')}, updated_at = now() WHERE id = $1`,
        [id, ...cols.map((c) => set[c])]);
    }
    this.cache = null;
    return this.get(id);
  }
}
