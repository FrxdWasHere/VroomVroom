/**
 * CoordinateConverter — geographic <-> local-meter conversion.
 *
 * Two coordinate worlds meet in this game and this module is the only
 * translator between them:
 *
 *  1. Geographic: { lng, lat } degrees, as MapLibre and OSRM speak.
 *  2. Local: meters east (x) and south (z) of an origin. +z is SOUTH
 *     because Web Mercator y grows southward; the custom-layer transform
 *     in main.ts and the vehicle heading math both rely on that sign, so
 *     it must not flip here in isolation.
 *
 * The projection is Web Mercator, identical to MapLibre GL's, so Three.js
 * geometry built in local space lands exactly on the vector-tile roads.
 *
 * Headings/bearings everywhere in this module use the compass convention:
 * 0 = north, +PI/2 = east, increasing clockwise.
 *
 * Every function is total: non-finite input is sanitized to a finite
 * fallback instead of propagating NaN into rendering or physics.
 */

export type GeoPoint = { lng: number; lat: number };
export type LocalPoint = { x: number; z: number };

export const EARTH_RADIUS = 6371008.8;
export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;

/** Earth circumference MapLibre GL JS uses (2 * PI * 6371008.8). */
export const EARTH_CIRCUMFERENCE = 2 * Math.PI * EARTH_RADIUS;

/** World size of zoom 0 in pixels (MapLibre uses 512px tiles). */
export const WORLD_SIZE_AT_ZOOM_0 = 512;

/**
 * Meters per degree of latitude for the flat-earth helpers below
 * (metersBetween / movePoint). Deliberately one shared constant so the
 * two agree to within millimeters at driving scale.
 */
export const METERS_PER_DEGREE_LAT = 111_320;

/** Web Mercator is undefined beyond this latitude; MapLibre clamps to it. */
export const MAX_MERCATOR_LATITUDE = 85.05112878;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Clamp a latitude to the Web Mercator range; non-finite becomes 0. */
export function clampLatitude(lat: number): number {
  return clamp(finiteOr(lat, 0), -MAX_MERCATOR_LATITUDE, MAX_MERCATOR_LATITUDE);
}

/** Normalize a longitude to [-180, 180); non-finite becomes 0. */
export function normalizeLongitude(lng: number): number {
  if (!Number.isFinite(lng)) return 0;
  if (lng >= -180 && lng < 180) return lng; // fast path, no float noise
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/** Signed longitude difference b - a in degrees, wrapped across the antimeridian. */
export function longitudeDelta(a: number, b: number): number {
  return normalizeLongitude(finiteOr(b, 0) - finiteOr(a, 0));
}

/** Longitude -> Web Mercator x in [0, 1). */
export function mercatorXFromLng(lng: number): number {
  return (180 + normalizeLongitude(lng)) / 360;
}

/** Latitude -> Web Mercator y in [0, 1] (0 = north edge). */
export function mercatorYFromLat(lat: number): number {
  const phi = clampLatitude(lat) * DEG_TO_RAD;
  return (1 - Math.log(Math.tan(Math.PI / 4 + phi / 2)) / Math.PI) / 2;
}

/** Web Mercator x -> longitude in [-180, 180). */
export function lngFromMercatorX(x: number): number {
  return normalizeLongitude(finiteOr(x, 0.5) * 360 - 180);
}

/** Web Mercator y -> latitude (inverse of mercatorYFromLat). */
export function latFromMercatorY(y: number): number {
  const safeY = finiteOr(y, 0.5);
  return (2 * Math.atan(Math.exp((1 - 2 * safeY) * Math.PI)) - Math.PI / 2) * RAD_TO_DEG;
}

/** Ground meters covered by one screen pixel at zoom 0 for a latitude. */
export function metersPerPixelAtZoom0(lat: number): number {
  return (EARTH_CIRCUMFERENCE * Math.cos(clampLatitude(lat) * DEG_TO_RAD)) / WORLD_SIZE_AT_ZOOM_0;
}

/**
 * Distance in meters between two geographic points.
 * Equirectangular approximation scaled at the mean latitude, which makes
 * it symmetric (a->b equals b->a) and exact enough at driving scale.
 */
export function metersBetween(a: GeoPoint, b: GeoPoint): number {
  const meanLat = clampLatitude((finiteOr(a.lat, 0) + finiteOr(b.lat, 0)) / 2);
  const east = longitudeDelta(a.lng, b.lng) * METERS_PER_DEGREE_LAT * Math.cos(meanLat * DEG_TO_RAD);
  const north = (finiteOr(b.lat, 0) - finiteOr(a.lat, 0)) * METERS_PER_DEGREE_LAT;
  return Math.hypot(east, north);
}

/**
 * Move a point `meters` along a heading (0 = north, +PI/2 = east).
 * Negative distances move backwards. The result is longitude-normalized
 * and latitude-clamped, so crossing the antimeridian just works.
 */
export function movePoint(point: GeoPoint, angle: number, meters: number): GeoPoint {
  const origin = { lng: normalizeLongitude(point.lng), lat: clampLatitude(point.lat) };
  if (!Number.isFinite(angle) || !Number.isFinite(meters) || meters === 0) return origin;
  // Guard the longitude scale near the poles, where it divides by ~0.
  const cosLat = Math.max(1e-6, Math.cos(origin.lat * DEG_TO_RAD));
  return {
    lng: normalizeLongitude(origin.lng + (Math.sin(angle) * meters) / (METERS_PER_DEGREE_LAT * cosLat)),
    lat: clampLatitude(origin.lat + (Math.cos(angle) * meters) / METERS_PER_DEGREE_LAT),
  };
}

/** Bearing from a to b in radians (0 = north, +PI/2 = east). */
export function bearingTo(a: GeoPoint, b: GeoPoint): number {
  const east = longitudeDelta(a.lng, b.lng) * Math.cos(clampLatitude(a.lat) * DEG_TO_RAD);
  const north = finiteOr(b.lat, 0) - finiteOr(a.lat, 0);
  return Math.atan2(east, north);
}

/** Wrap an angle to (-PI, PI]. Non-finite becomes 0. */
export function wrapAngle(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  const wrapped = Math.atan2(Math.sin(angle), Math.cos(angle));
  // atan2 can return exactly -PI; the contract range excludes it.
  return wrapped === -Math.PI ? Math.PI : wrapped;
}

/** Wrap degrees to [0, 360). Non-finite becomes 0. */
export function wrapDegrees(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  return ((degrees % 360) + 360) % 360;
}

/**
 * Converts between geographic coordinates and local meters around a
 * movable origin (the road network recenters it as the vehicle drives).
 * Local x = east, z = south, both in meters at the origin's latitude.
 */
export class CoordinateConverter {
  private origin: GeoPoint;
  private originMercatorX = 0.5;
  private originMercatorY = 0.5;
  private metersPerMercatorUnit = EARTH_CIRCUMFERENCE;

  constructor(origin: GeoPoint = { lng: 0, lat: 0 }) {
    this.origin = { ...origin };
    this.recompute();
  }

  private recompute(): void {
    this.originMercatorX = mercatorXFromLng(this.origin.lng);
    this.originMercatorY = mercatorYFromLat(this.origin.lat);
    // Mercator is conformal: one scale factor serves both axes, set by
    // the origin latitude. Clamping keeps it finite near the poles.
    this.metersPerMercatorUnit =
      EARTH_CIRCUMFERENCE * Math.cos(clampLatitude(this.origin.lat) * DEG_TO_RAD);
  }

  getOrigin(): GeoPoint {
    return { ...this.origin };
  }

  setOrigin(origin: GeoPoint): void {
    this.origin = { ...origin };
    this.recompute();
  }

  /** Geographic -> local meters (x east, z south) relative to the origin. */
  toLocal(point: GeoPoint): LocalPoint {
    // Wrap the x delta so a point just across the antimeridian from the
    // origin stays a few meters away instead of a world-width away.
    let dx = mercatorXFromLng(point.lng) - this.originMercatorX;
    dx -= Math.round(dx);
    return {
      x: dx * this.metersPerMercatorUnit,
      z: (mercatorYFromLat(point.lat) - this.originMercatorY) * this.metersPerMercatorUnit,
    };
  }

  /** Local meters (x east, z south) -> geographic. */
  toLngLat(local: LocalPoint): GeoPoint {
    const x = this.originMercatorX + finiteOr(local.x, 0) / this.metersPerMercatorUnit;
    const y = this.originMercatorY + finiteOr(local.z, 0) / this.metersPerMercatorUnit;
    return { lng: lngFromMercatorX(x), lat: latFromMercatorY(y) };
  }

  /** Local meters -> [lng, lat] tuple for MapLibre. */
  toLngLatTuple(local: LocalPoint): [number, number] {
    const point = this.toLngLat(local);
    return [point.lng, point.lat];
  }
}
