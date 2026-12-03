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

export function mapsLink(own: string | null, lat: number | null, lng: number | null, address?: string | null) {
  if (own && /^https:\/\//.test(own)) return own;
  if (lat != null && lng != null) return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
  if (address) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
  return null;
}
