import type { GeoPoint } from '../utils/CoordinateConverter';
export interface FetchedRoute { coords: [number, number][]; fallback: boolean }
export async function fetchRoute(from: GeoPoint, to: GeoPoint): Promise<FetchedRoute> {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Route fetch failed');
    const data = await response.json();
    const raw = data?.code === 'Ok' ? data.routes?.[0]?.geometry?.coordinates : null;
    if (Array.isArray(raw)) {
      const coords = raw.filter((c: unknown): c is [number, number] =>
        Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]));
      if (coords.length >= 2) return { coords, fallback: false };
    }
    throw new Error('Invalid route response');
  } catch (error) {
    console.warn('Route fetch failed, using straight line:', error);
    return { coords: [[from.lng, from.lat], [to.lng, to.lat]], fallback: true };
  }
}
