import { RoadDistanceService } from './road-distance.service';
import {
  estimateRoadKm,
  haversineKm,
  orderFactor,
  roadFactor,
} from './geo.util';

const kitchen = { lat: 22.6914, lng: 75.8682 }; // Bhawarkua, Indore
const home = { lat: 22.7106, lng: 75.8722 };

describe('road distance helpers', () => {
  const env = process.env.ROAD_FACTOR;
  afterEach(() => {
    process.env.ROAD_FACTOR = env;
  });

  it('road factor defaults to 1.4 and ignores nonsense', () => {
    delete process.env.ROAD_FACTOR;
    expect(roadFactor()).toBe(1.4);
    process.env.ROAD_FACTOR = '1.6';
    expect(roadFactor()).toBe(1.6);
    process.env.ROAD_FACTOR = '0.5';
    expect(roadFactor()).toBe(1.4);
  });

  it('estimate is the straight line times the factor', () => {
    delete process.env.ROAD_FACTOR;
    const straight = haversineKm(kitchen.lat, kitchen.lng, home.lat, home.lng);
    expect(estimateRoadKm(kitchen, home)).toBeCloseTo(straight * 1.4, 6);
  });

  it("an order's own detour ratio is used for live legs", () => {
    delete process.env.ROAD_FACTOR;
    const straight = haversineKm(kitchen.lat, kitchen.lng, home.lat, home.lng);
    expect(orderFactor(straight * 1.9, kitchen, home)).toBeCloseTo(1.9, 6);
    expect(orderFactor(straight * 9, kitchen, home)).toBe(3); // clamped
    expect(orderFactor(straight, kitchen, home)).toBe(1.4); // older straight-line order
    expect(orderFactor(null, kitchen, home)).toBe(1.4);
  });
});

describe('RoadDistanceService', () => {
  const realFetch = global.fetch;
  const key = process.env.GOOGLE_MAPS_SERVER_KEY;
  let rows: Record<string, { km: number; minutes: number | null }>;
  const ds = {
    query: jest.fn(async (sql: string, p: unknown[]) => {
      if (sql.startsWith('SELECT')) {
        const r = rows[`${String(p[0])}>${String(p[1])}`];
        return r ? [r] : [];
      }
      rows[`${String(p[0])}>${String(p[1])}`] = {
        km: Number(p[2]),
        minutes: p[3] as number | null,
      };
      return [];
    }),
  };
  beforeEach(() => {
    rows = {};
    ds.query.mockClear();
    process.env.GOOGLE_MAPS_SERVER_KEY = 'test-key';
    delete process.env.ROAD_FACTOR;
  });
  afterEach(() => {
    global.fetch = realFetch;
    process.env.GOOGLE_MAPS_SERVER_KEY = key;
  });

  it('asks Google once per address, then reuses the stored route', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        routes: [{ distanceMeters: 4520, duration: '780s' }],
      }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const svc = new RoadDistanceService(ds as never);
    const first = await svc.between(kitchen, home);
    expect(first).toEqual({ km: 4.52, minutes: 13, source: 'road' });
    const init = (
      fetchMock.mock.calls[0] as unknown as [string, { body: string }]
    )[1];
    const body = JSON.parse(init.body) as { travelMode: string };
    expect(body.travelMode).toBe('TWO_WHEELER');

    /* a fresh server (no memory) still gets the same number from the table */
    const other = new RoadDistanceService(ds as never);
    expect(await other.between(kitchen, home)).toEqual({
      km: 4.52,
      minutes: 13,
      source: 'road',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to straight line × factor when Google fails', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 403,
      text: async () => 'denied',
    })) as unknown as typeof fetch;
    const svc = new RoadDistanceService(ds as never);
    const leg = await svc.between(kitchen, home);
    expect(leg.source).toBe('estimate');
    expect(leg.km).toBeCloseTo(estimateRoadKm(kitchen, home), 6);
    expect(Object.keys(rows)).toHaveLength(0); // estimates are never stored
  });

  it('never calls Google without a server key', async () => {
    delete process.env.GOOGLE_MAPS_SERVER_KEY;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const leg = await new RoadDistanceService(ds as never).between(
      kitchen,
      home,
    );
    expect(leg.source).toBe('estimate');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
