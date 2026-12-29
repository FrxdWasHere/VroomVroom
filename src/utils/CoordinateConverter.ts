/**
 * CoordinateConverter - Converts between geographic coordinates and local meters.
 *
 * Local space: x = east (meters), z = north (meters), y = up (meters).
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

export function mercatorXFromLng(lng: number): number {
  return (180 + lng) / 360;
}

export function mercatorYFromLat(lat: number): number {
  return (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360;
}

export function lngFromMercatorX(x: number): number {
  return x * 360 - 180;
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
  const latScale = METERS_PER_DEGREE_LAT * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot((b.lng - a.lng) * latScale, (b.lat - a.lat) * METERS_PER_DEGREE_LAT);
}

/** Move a point by a distance in meters along a heading (0 = north, +PI/2 = east). */
export function movePoint(point: GeoPoint, angle: number, meters: number): GeoPoint {
  return {
    lng: point.lng + (Math.sin(angle) * meters) / (METERS_PER_DEGREE_LAT * Math.cos((point.lat * Math.PI) / 180)),
    lat: point.lat + (Math.cos(angle) * meters) / METERS_PER_DEGREE_LAT,
  };
}

/** Bearing from a to b in radians (0 = north, +PI/2 = east). */
export function bearingTo(a: GeoPoint, b: GeoPoint): number {
  return Math.atan2((b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180), b.lat - a.lat);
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
    const metersPerUnit = EARTH_CIRCUMFERENCE * Math.cos(this.origin.lat * DEG_TO_RAD);
    this.unitsPerMeter = 1 / metersPerUnit;
  }

  getOrigin(): GeoPoint {
    return { ...this.origin };
  }

  setOrigin(origin: GeoPoint): void {
    this.origin = { ...origin };
    this.recompute();
  }

  /** Convert lng/lat to local meters relative to the origin (x east, z north). */
  toLocal(point: GeoPoint): LocalPoint {
    const metersPerUnit = 1 / this.unitsPerMeter;
    return {
      x: (mercatorXFromLng(point.lng) - this.originX) * metersPerUnit,
      z: (mercatorYFromLat(point.lat) - this.originY) * metersPerUnit,
    };
  }

  /** Convert local meters (x east, z north) back to lng/lat. */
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
