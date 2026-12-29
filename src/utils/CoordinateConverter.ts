/**
 * CoordinateConverter - Converts between geographic coordinates and local meters.
 *
 * Local space: x = east (meters), z = south (meters), y = up (meters).
 * (+z is south because Web Mercator y grows southward; main.ts's custom
 * layer transform and vehicle heading math both rely on this convention,
 * so do not flip the sign here in isolation.)
 * Uses the same Web Mercator projection as MapLibre GL so that Three.js
 * geometry aligns exactly with the vector tile road data.
 */

export type GeoPoint = { lng: number; lat: number };
export type LocalPoint = { x: number; z: number };

/** Earth circumference used by MapLibre GL JS (2 * PI * 6371008.8). */
export const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6371008.8;

const EARTH_RADIUS = 6371008.8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** World size of zoom 0 in pixels (MapLibre uses 512px tiles). */
export const WORLD_SIZE_AT_ZOOM_0 = 512;

/** Approximate meters per degree of latitude, used by the game physics helpers. */
export const METERS_PER_DEGREE_LAT = 111_320;

/** Web Mercator is undefined beyond this latitude; MapLibre clamps to it. */
export const MAX_MERCATOR_LATITUDE = 85.05112878;

export function clampLatitude(lat: number): number {
  if (!Number.isFinite(lat)) return 0;
  return Math.max(-MAX_MERCATOR_LATITUDE, Math.min(MAX_MERCATOR_LATITUDE, lat));
}

/** Normalize a longitude to [-180, 180). */
export function normalizeLongitude(lng: number): number {
  if (!Number.isFinite(lng)) return 0;
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/** Signed longitude difference b - a in degrees, wrapped across the antimeridian. */
export function longitudeDelta(a: number, b: number): number {
  return normalizeLongitude(b - a);
}

export function mercatorXFromLng(lng: number): number {
  return (180 + normalizeLongitude(lng)) / 360;
}

export function mercatorYFromLat(lat: number): number {
  const clamped = clampLatitude(lat);
  return (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360))) / 360;
}

export function lngFromMercatorX(x: number): number {
  return normalizeLongitude(x * 360 - 180);
}

export function latFromMercatorY(y: number): number {
  const y2 = 180 - y * 360;
  return (360 / Math.PI) * Math.atan(Math.exp((y2 * Math.PI) / 180)) - 90;
}

/** Meters per pixel at zoom 0 for a given latitude. */
export function metersPerPixelAtZoom0(lat: number): number {
  return (EARTH_CIRCUMFERENCE * Math.cos(lat * DEG_TO_RAD)) / WORLD_SIZE_AT_ZOOM_0;
}

/** Distance in meters between two geographic points (equirectangular approximation). */
export function metersBetween(a: GeoPoint, b: GeoPoint): number {
  const latScale = METERS_PER_DEGREE_LAT * Math.cos((clampLatitude(a.lat) * Math.PI) / 180);
  return Math.hypot(longitudeDelta(a.lng, b.lng) * latScale, (b.lat - a.lat) * METERS_PER_DEGREE_LAT);
}

/** Move a point by a distance in meters along a heading (0 = north, +PI/2 = east). */
export function movePoint(point: GeoPoint, angle: number, meters: number): GeoPoint {
  // Guard the longitude scale near the poles, where it would divide by ~0.
  const cosLat = Math.max(1e-6, Math.cos((clampLatitude(point.lat) * Math.PI) / 180));
  return {
    lng: normalizeLongitude(point.lng + (Math.sin(angle) * meters) / (METERS_PER_DEGREE_LAT * cosLat)),
    lat: clampLatitude(point.lat + (Math.cos(angle) * meters) / METERS_PER_DEGREE_LAT),
  };
}

/** Bearing from a to b in radians (0 = north, +PI/2 = east). */
export function bearingTo(a: GeoPoint, b: GeoPoint): number {
  return Math.atan2(longitudeDelta(a.lng, b.lng) * Math.cos((a.lat * Math.PI) / 180), b.lat - a.lat);
}

/** Wrap an angle to the range (-PI, PI]. */
export function wrapAngle(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

export function wrapDegrees(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

export class CoordinateConverter {
  private origin: GeoPoint;
  private originX = 0;
  private originY = 0;
  private unitsPerMeter = 1;

  constructor(origin: GeoPoint = { lng: 0, lat: 0 }) {
    this.origin = { ...origin };
    this.recompute();
  }

  private recompute(): void {
    this.originX = mercatorXFromLng(this.origin.lng);
    this.originY = mercatorYFromLat(this.origin.lat);
    // Mercator units per meter at the origin latitude.
    const metersPerUnit = EARTH_CIRCUMFERENCE * Math.cos(clampLatitude(this.origin.lat) * DEG_TO_RAD);
    this.unitsPerMeter = 1 / metersPerUnit;
  }

  getOrigin(): GeoPoint {
    return { ...this.origin };
  }

  setOrigin(origin: GeoPoint): void {
    this.origin = { ...origin };
    this.recompute();
  }

  /** Convert lng/lat to local meters relative to the origin (x east, z south). */
  toLocal(point: GeoPoint): LocalPoint {
    const metersPerUnit = 1 / this.unitsPerMeter;
    // Wrap the x delta so points just across the antimeridian from the
    // origin stay a few meters away instead of a world-width away.
    let dx = mercatorXFromLng(point.lng) - this.originX;
    dx -= Math.round(dx);
    return {
      x: dx * metersPerUnit,
      z: (mercatorYFromLat(point.lat) - this.originY) * metersPerUnit,
    };
  }

  /** Convert local meters (x east, z south) back to lng/lat. */
  toLngLat(local: LocalPoint): GeoPoint {
    const x = this.originX + local.x * this.unitsPerMeter;
    const y = this.originY + local.z * this.unitsPerMeter;
    return { lng: lngFromMercatorX(x), lat: latFromMercatorY(y) };
  }

  /** Convert local meters to [lng, lat] tuples for MapLibre. */
  toLngLatTuple(local: LocalPoint): [number, number] {
    const point = this.toLngLat(local);
    return [point.lng, point.lat];
  }
}

export { EARTH_RADIUS, DEG_TO_RAD, RAD_TO_DEG };
