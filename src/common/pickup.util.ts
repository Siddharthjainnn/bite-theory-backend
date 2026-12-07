import { DataSource } from 'typeorm';

export interface PickupPoint {
  outletId: number | null;
  name: string;
  address: string | null;
  phone: string | null;
  lat: number | null;
  lng: number | null;
  /** Google Maps link: the outlet's own, else its pin, else its address */
  mapsUrl: string | null;
}

/**
 * Where riders collect delivery orders: the active outlet marked "cooks
 * deliveries" (Admin → Outlets & Rates), else the kitchen pin in Store
 * Settings. One place, so the offer, the rider's journey and the geofence
 * all agree.
 */
export async function pickupPoint(ds: DataSource): Promise<PickupPoint> {
  try {
    const [o] = await ds.query(
      `SELECT id, name, address, phone, latitude, longitude, maps_url
         FROM outlets WHERE cooks_delivery AND is_active
        ORDER BY sort_order, id LIMIT 1`);
    if (o) {
      const lat = o.latitude != null ? Number(o.latitude) : null;
      const lng = o.longitude != null ? Number(o.longitude) : null;
      return {
        outletId: Number(o.id), name: o.name, address: o.address ?? null, phone: o.phone ?? null,
        lat, lng, mapsUrl: mapsLink(o.maps_url, lat, lng, o.address),
      };
    }
  } catch { /* outlets not migrated: fall back to the store pin */ }
  const [s] = await ds.query(
    `SELECT store_address, store_lat, store_lng FROM store_settings WHERE id = 1`).catch(() => []);
  const lat = s?.store_lat != null ? Number(s.store_lat) : null;
  const lng = s?.store_lng != null ? Number(s.store_lng) : null;
  return {
    outletId: null, name: 'Bites Theory kitchen', address: s?.store_address ?? null,
    phone: null, lat, lng, mapsUrl: mapsLink(null, lat, lng, s?.store_address),
  };
}

/**
 * Multi-merchant: a partner kitchen's delivery is collected at that kitchen.
 * `key` groups orders that share a pickup: only those may ride one trip.
 */
export interface OrderPickup extends PickupPoint {
  key: string;
  merchantId: number | null;
}

export const KITCHEN_KEY = 'kitchen';

/** The pickup key of an orders row (needs merchant_id, pickup_lat, pickup_lng). */
export function pickupKeyOf(row: any): string {
  if (row?.merchant_id == null) return KITCHEN_KEY;
  return `m${Number(row.merchant_id)}@${Number(row.pickup_lat).toFixed(5)},${Number(row.pickup_lng).toFixed(5)}`;
}

/** A merchant order's pickup, from its own row; null for our own orders. */
export function merchantPickupOf(row: any): OrderPickup | null {
  if (row?.merchant_id == null) return null;
  const lat = row.pickup_lat != null ? Number(row.pickup_lat) : null;
  const lng = row.pickup_lng != null ? Number(row.pickup_lng) : null;
  return {
    key: pickupKeyOf(row), merchantId: Number(row.merchant_id), outletId: null,
    name: row.pickup_name || 'Partner kitchen', address: row.pickup_address ?? null,
    phone: row.pickup_phone ?? null, lat, lng, mapsUrl: mapsLink(null, lat, lng, row.pickup_address),
  };
}

/** Where each of these orders is collected. */
export async function pickupsFor(ds: DataSource, orderIds: number[]): Promise<Map<number, OrderPickup>> {
  const out = new Map<number, OrderPickup>();
  if (!orderIds.length) return out;
  let rows: any[] = [];
  try {
    rows = await ds.query(
      `SELECT id, merchant_id, pickup_name, pickup_address, pickup_phone, pickup_lat, pickup_lng
         FROM orders WHERE id = ANY($1)`, [orderIds]);
  } catch { /* merchants not migrated: everything is ours */ }
  let kitchen: OrderPickup | null = null;
  for (const id of orderIds) {
    const row = rows.find((r) => Number(r.id) === Number(id));
    const m = merchantPickupOf(row);
    if (m) { out.set(Number(id), m); continue; }
    if (!kitchen) kitchen = { ...(await pickupPoint(ds)), key: KITCHEN_KEY, merchantId: null };
    out.set(Number(id), kitchen);
  }
  return out;
}

export function mapsLink(own: string | null, lat: number | null, lng: number | null, address?: string | null) {
  if (own && /^https:\/\//.test(own)) return own;
  if (lat != null && lng != null) return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
  if (address) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
  return null;
}
