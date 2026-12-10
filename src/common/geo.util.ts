/** Great-circle distance in km between two lat/lng points (no API cost). */
export function haversineKm(
  aLat: number,
  aLng: number,
  bLat: number,
  bLng: number,
): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) *
      Math.cos((bLat * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** City detour factor: road km ≈ straight km × this (env ROAD_FACTOR, default 1.4). */
export function roadFactor(): number {
  const f = Number(process.env.ROAD_FACTOR);
  return Number.isFinite(f) && f >= 1 && f <= 3 ? f : 1.4;
}

/** Straight line × the city detour factor, for when no route is available. */
export function estimateRoadKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
  factor = roadFactor(),
): number {
  return haversineKm(a.lat, a.lng, b.lat, b.lng) * factor;
}

/**
 * The detour ratio of one order (its road km ÷ straight km), clamped to a
 * sane range. Used to turn live straight-line distances into road ones.
 */
export function orderFactor(
  roadKm: number | null | undefined,
  from: { lat: number; lng: number } | null,
  to: { lat: number; lng: number } | null,
): number {
  if (roadKm == null || !from || !to || !(Number(roadKm) > 0))
    return roadFactor();
  const straight = haversineKm(from.lat, from.lng, to.lat, to.lng);
  if (straight < 0.2) return roadFactor();
  const ratio = Number(roadKm) / straight;
  /* an older order stored the straight line itself (ratio ≈ 1): use the city factor */
  if (ratio < 1.05) return roadFactor();
  return Math.min(3, ratio);
}
