import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { estimateRoadKm } from './geo.util';

export { estimateRoadKm, orderFactor, roadFactor } from './geo.util';

/**
 * Road distance — the km a rider actually drives, not the straight line.
 *
 * THE PROBLEM
 * Every distance used to be "as the crow flies". In a city that is often
 * half the real ride: the app said 2.4 km while Google Maps showed the rider
 * 4.5 km. Delivery fee, the delivery zone, the ETA and the rider's per-km pay
 * were all computed on the short number.
 *
 * HOW
 *  - Google Routes API (two-wheeler route) for the kitchen → customer leg,
 *    once per address: results are kept in `road_distances` (30 days) and in
 *    memory, keyed by the two points rounded to ~11 m. The cart quote and the
 *    order then read the same stored number, so the fee can't change between
 *    "pay" and "place order".
 *  - Needs GOOGLE_MAPS_SERVER_KEY with "Routes API" enabled. Without it, or
 *    if Google is slow or down, the straight line × ROAD_FACTOR (default 1.4)
 *    is used — never worse than before.
 *  - ROAD_API_DAILY_CAP (default 3000) caps paid calls per server per day.
 *  - Live positions (rider moving) never call Google: they use the order's
 *    own road/straight ratio via `estimate`.
 */

export type Pt = { lat: number; lng: number };
export type RoadLeg = {
  km: number;
  minutes: number | null;
  source: 'road' | 'estimate';
};

const FRESH_MS = 30 * 24 * 3600_000;
const ESTIMATE_MS = 10 * 60_000;
const MEM_MAX = 5000;

const missingTable = (e: unknown) => (e as { code?: string })?.code === '42P01';
const keyOf = (p: Pt) =>
  `${Number(p.lat).toFixed(4)},${Number(p.lng).toFixed(4)}`;
const valid = (p: Pt | null | undefined): p is Pt =>
  !!p &&
  Number.isFinite(Number(p.lat)) &&
  Number.isFinite(Number(p.lng)) &&
  Math.abs(Number(p.lat)) <= 90 &&
  Math.abs(Number(p.lng)) <= 180;

@Injectable()
export class RoadDistanceService {
  private readonly logger = new Logger(RoadDistanceService.name);
  private readonly mem = new Map<string, { leg: RoadLeg; until: number }>();
  private calls = { day: '', n: 0 };
  private tableOk = true;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  private get key() {
    return process.env.GOOGLE_MAPS_SERVER_KEY || '';
  }

  private remember(k: string, leg: RoadLeg, ms: number) {
    if (this.mem.size >= MEM_MAX)
      this.mem.delete(this.mem.keys().next().value as string);
    this.mem.set(k, { leg, until: Date.now() + ms });
  }

  /** Road km between two fixed points (kitchen → customer). Never throws. */
  async between(a: Pt, b: Pt): Promise<RoadLeg> {
    if (!valid(a) || !valid(b))
      return { km: 0, minutes: null, source: 'estimate' };
    const k = `${keyOf(a)}>${keyOf(b)}`;
    const hit = this.mem.get(k);
    if (hit && hit.until > Date.now()) return hit.leg;

    const stored = await this.readStored(keyOf(a), keyOf(b));
    if (stored) {
      this.remember(k, stored, 6 * 3600_000);
      return stored;
    }

    const road = await this.fromGoogle(a, b);
    if (road) {
      this.remember(k, road, 6 * 3600_000);
      await this.store(keyOf(a), keyOf(b), road);
      return road;
    }
    const est: RoadLeg = {
      km: estimateRoadKm(a, b),
      minutes: null,
      source: 'estimate',
    };
    this.remember(k, est, ESTIMATE_MS);
    return est;
  }

  private async readStored(from: string, to: string): Promise<RoadLeg | null> {
    if (!this.tableOk) return null;
    try {
      const [r] = (await this.ds.query(
        `SELECT km, minutes FROM road_distances
          WHERE from_key = $1 AND to_key = $2 AND created_at > now() - ($3 || ' milliseconds')::interval`,
        [from, to, String(FRESH_MS)],
      )) as { km: string; minutes: string | null }[];
      return r
        ? {
            km: Number(r.km),
            minutes: r.minutes != null ? Number(r.minutes) : null,
            source: 'road',
          }
        : null;
    } catch (e) {
      /* table not migrated yet: memory cache only (other errors: try again next time) */
      if (missingTable(e)) this.tableOk = false;
      return null;
    }
  }

  private async store(from: string, to: string, leg: RoadLeg) {
    if (!this.tableOk) return;
    try {
      await this.ds.query(
        `INSERT INTO road_distances (from_key, to_key, km, minutes, created_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (from_key, to_key) DO UPDATE SET km = EXCLUDED.km, minutes = EXCLUDED.minutes, created_at = now()`,
        [from, to, leg.km, leg.minutes],
      );
    } catch (e) {
      if (missingTable(e)) this.tableOk = false;
    }
  }

  private underCap(): boolean {
    const day = new Date().toISOString().slice(0, 10);
    if (this.calls.day !== day) this.calls = { day, n: 0 };
    const cap = Number(process.env.ROAD_API_DAILY_CAP) || 3000;
    if (this.calls.n >= cap) return false;
    this.calls.n++;
    return true;
  }

  /** Google Routes API, two-wheeler route. null on any problem. */
  private async fromGoogle(a: Pt, b: Pt): Promise<RoadLeg | null> {
    if (!this.key || !this.underCap()) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    try {
      const res = await fetch(
        'https://routes.googleapis.com/directions/v2:computeRoutes',
        {
          method: 'POST',
          signal: ctl.signal,
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': this.key,
            'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
          },
          body: JSON.stringify({
            origin: {
              location: { latLng: { latitude: a.lat, longitude: a.lng } },
            },
            destination: {
              location: { latLng: { latitude: b.lat, longitude: b.lng } },
            },
            travelMode: 'TWO_WHEELER',
            routingPreference: 'TRAFFIC_UNAWARE',
            regionCode: 'IN',
            units: 'METRIC',
          }),
        },
      );
      if (!res.ok) {
        this.logger.warn(
          `Routes API ${res.status}: ${(await res.text()).slice(0, 200)}`,
        );
        return null;
      }
      const j = (await res.json()) as {
        routes?: { distanceMeters?: number; duration?: string }[];
      };
      const r = j?.routes?.[0];
      const m = Number(r?.distanceMeters);
      if (!Number.isFinite(m) || m <= 0) return null;
      const sec = parseFloat(String(r?.duration || '').replace('s', ''));
      return {
        km: Math.round(m / 10) / 100,
        minutes: Number.isFinite(sec) ? Math.round(sec / 6) / 10 : null,
        source: 'road',
      };
    } catch (e) {
      this.logger.warn(`Routes API failed: ${(e as Error)?.message || e}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Global: any service can inject RoadDistanceService. */
@Global()
@Module({ providers: [RoadDistanceService], exports: [RoadDistanceService] })
export class RoadDistanceModule {}
