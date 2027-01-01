/**
 * CoordinateConverter Tests
 * Mercator projection, flat-earth helpers, angle wrapping, antimeridian
 * behaviour and garbage-input totality.
 */

import { describe, it, expect } from 'vitest';
import {
  CoordinateConverter,
  bearingTo,
  clampLatitude,
  latFromMercatorY,
  lngFromMercatorX,
  mercatorXFromLng,
  mercatorYFromLat,
  metersBetween,
  metersPerPixelAtZoom0,
  movePoint,
  normalizeLongitude,
  longitudeDelta,
  wrapAngle,
  wrapDegrees,
  EARTH_CIRCUMFERENCE,
  EARTH_RADIUS,
  MAX_MERCATOR_LATITUDE,
  METERS_PER_DEGREE_LAT,
  WORLD_SIZE_AT_ZOOM_0,
  type GeoPoint,
} from './CoordinateConverter';

const NYC: GeoPoint = { lng: -73.9857, lat: 40.7484 };

describe('constants', () => {
  it('match the MapLibre values the rest of the game assumes', () => {
    expect(EARTH_RADIUS).toBe(6371008.8);
    expect(EARTH_CIRCUMFERENCE).toBeCloseTo(2 * Math.PI * 6371008.8, 6);
    expect(WORLD_SIZE_AT_ZOOM_0).toBe(512);
    expect(METERS_PER_DEGREE_LAT).toBe(111_320);
    expect(MAX_MERCATOR_LATITUDE).toBe(85.05112878);
  });
});

describe('clampLatitude / normalizeLongitude / longitudeDelta', () => {
  it('clamps latitude to the Mercator limit', () => {
    expect(clampLatitude(45)).toBe(45);
    expect(clampLatitude(90)).toBe(MAX_MERCATOR_LATITUDE);
    expect(clampLatitude(-90)).toBe(-MAX_MERCATOR_LATITUDE);
    expect(clampLatitude(Number.NaN)).toBe(0);
    expect(clampLatitude(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('normalizes longitude to [-180, 180)', () => {
    expect(normalizeLongitude(0)).toBe(0);
    expect(normalizeLongitude(180)).toBe(-180);
    expect(normalizeLongitude(190)).toBe(-170);
    expect(normalizeLongitude(-190)).toBe(170);
    expect(normalizeLongitude(720 + 30)).toBe(30);
    expect(normalizeLongitude(Number.NaN)).toBe(0);
  });

  it('wraps longitude differences across the antimeridian', () => {
    expect(longitudeDelta(179.999, -179.999)).toBeCloseTo(0.002, 9);
    expect(longitudeDelta(-179.999, 179.999)).toBeCloseTo(-0.002, 9);
    expect(longitudeDelta(10, 25)).toBe(15);
    expect(longitudeDelta(25, 10)).toBe(-15);
  });
});

describe('Web Mercator projection', () => {
  it('maps origin to the center and edges correctly', () => {
    expect(mercatorXFromLng(0)).toBe(0.5);
    expect(mercatorXFromLng(-180)).toBe(0);
    expect(mercatorYFromLat(0)).toBeCloseTo(0.5, 12);
    expect(mercatorYFromLat(MAX_MERCATOR_LATITUDE)).toBeCloseTo(0, 6);
    expect(mercatorYFromLat(-MAX_MERCATOR_LATITUDE)).toBeCloseTo(1, 6);
  });

  it('clamps beyond-pole latitudes instead of producing Infinity', () => {
    expect(Number.isFinite(mercatorYFromLat(90))).toBe(true);
    expect(mercatorYFromLat(90)).toBeCloseTo(mercatorYFromLat(MAX_MERCATOR_LATITUDE), 12);
    expect(mercatorYFromLat(Number.NaN)).toBeCloseTo(0.5, 12);
  });

  it('round-trips lng/lat through mercator x/y', () => {
    for (const point of [NYC, { lng: 179.9, lat: -33.86 }, { lng: 0, lat: 0 }, { lng: -0.12, lat: 51.5 }]) {
      expect(lngFromMercatorX(mercatorXFromLng(point.lng))).toBeCloseTo(point.lng, 9);
      expect(latFromMercatorY(mercatorYFromLat(point.lat))).toBeCloseTo(point.lat, 9);
    }
    expect(latFromMercatorY(0)).toBeCloseTo(MAX_MERCATOR_LATITUDE, 6);
    expect(lngFromMercatorX(0.5)).toBe(0);
  });

  it('metersPerPixelAtZoom0 halves at 60 degrees latitude', () => {
    expect(metersPerPixelAtZoom0(0)).toBeCloseTo(EARTH_CIRCUMFERENCE / 512, 6);
    expect(metersPerPixelAtZoom0(60)).toBeCloseTo(metersPerPixelAtZoom0(0) / 2, 4);
    // Clamped, never negative, past the Mercator limit.
    expect(metersPerPixelAtZoom0(120)).toBeGreaterThan(0);
    expect(metersPerPixelAtZoom0(Number.NaN)).toBeCloseTo(metersPerPixelAtZoom0(0), 9);
  });
});

describe('metersBetween / movePoint / bearingTo', () => {
  it('measures known distances', () => {
    expect(metersBetween(NYC, NYC)).toBe(0);
    expect(metersBetween({ lng: 0, lat: 0 }, { lng: 0, lat: 1 })).toBeCloseTo(METERS_PER_DEGREE_LAT, 6);
    expect(metersBetween({ lng: 0, lat: 0 }, { lng: 1, lat: 0 })).toBeCloseTo(METERS_PER_DEGREE_LAT, 6);
    // Longitude degrees shrink with cos(latitude).
    expect(metersBetween({ lng: 0, lat: 60 }, { lng: 1, lat: 60 })).toBeCloseTo(
      METERS_PER_DEGREE_LAT / 2,
      4,
    );
  });

  it('is symmetric and antimeridian-aware', () => {
    const a = { lng: 179.999, lat: 10 };
    const b = { lng: -179.998, lat: 10.001 };
    expect(metersBetween(a, b)).toBeCloseTo(metersBetween(b, a), 9);
    expect(metersBetween(a, b)).toBeLessThan(400);
  });

  it('movePoint travels cardinal directions and inverts metersBetween', () => {
    const north = movePoint({ lng: 0, lat: 0 }, 0, METERS_PER_DEGREE_LAT);
    expect(north.lat).toBeCloseTo(1, 9);
    expect(north.lng).toBeCloseTo(0, 9);
    const east = movePoint({ lng: 0, lat: 0 }, Math.PI / 2, METERS_PER_DEGREE_LAT);
    expect(east.lng).toBeCloseTo(1, 9);
    const back = movePoint(NYC, 0.7, -250);
    expect(metersBetween(NYC, back)).toBeCloseTo(250, 2);
    const there = movePoint(NYC, 0.7, 250);
    expect(metersBetween(NYC, there)).toBeCloseTo(250, 2);
  });

  it('movePoint crosses the antimeridian and sanitizes garbage', () => {
    const moved = movePoint({ lng: 179.999, lat: 0 }, Math.PI / 2, 500);
    expect(moved.lng).toBeLessThan(-179.99);
    expect(movePoint(NYC, Number.NaN, 100)).toEqual(NYC);
    expect(movePoint(NYC, 0, Number.POSITIVE_INFINITY)).toEqual(NYC);
    expect(movePoint(NYC, 0, 0)).toEqual(NYC);
    const polar = movePoint({ lng: 0, lat: 89 }, 0, 1_000_000);
    expect(polar.lat).toBe(MAX_MERCATOR_LATITUDE);
    expect(Number.isFinite(polar.lng)).toBe(true);
  });

  it('bearingTo uses compass convention', () => {
    expect(bearingTo({ lng: 0, lat: 0 }, { lng: 0, lat: 1 })).toBeCloseTo(0, 12);
    expect(bearingTo({ lng: 0, lat: 0 }, { lng: 1, lat: 0 })).toBeCloseTo(Math.PI / 2, 12);
    expect(bearingTo({ lng: 0, lat: 0 }, { lng: 0, lat: -1 })).toBeCloseTo(Math.PI, 12);
    expect(bearingTo({ lng: 0, lat: 0 }, { lng: -1, lat: 0 })).toBeCloseTo(-Math.PI / 2, 12);
    expect(bearingTo({ lng: 179.999, lat: 0 }, { lng: -179.999, lat: 0 })).toBeCloseTo(Math.PI / 2, 9);
  });
});

describe('angle wrapping', () => {
  it('wrapAngle returns (-PI, PI]', () => {
    expect(wrapAngle(0)).toBe(0);
    expect(wrapAngle(Math.PI)).toBe(Math.PI);
    expect(wrapAngle(-Math.PI)).toBe(Math.PI);
    expect(wrapAngle(2 * Math.PI)).toBeCloseTo(0, 12);
    expect(wrapAngle((3 * Math.PI) / 2)).toBeCloseTo(-Math.PI / 2, 12);
    expect(Math.abs(wrapAngle(100))).toBeLessThanOrEqual(Math.PI);
    expect(wrapAngle(Number.NaN)).toBe(0);
    expect(wrapAngle(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('wrapDegrees returns [0, 360)', () => {
    expect(wrapDegrees(0)).toBe(0);
    expect(wrapDegrees(360)).toBe(0);
    expect(wrapDegrees(-90)).toBe(270);
    expect(wrapDegrees(450)).toBe(90);
    expect(wrapDegrees(Number.NaN)).toBe(0);
  });
});

describe('CoordinateConverter class', () => {
  it('defaults to origin 0,0 and copies origins defensively', () => {
    const converter = new CoordinateConverter();
    expect(converter.getOrigin()).toEqual({ lng: 0, lat: 0 });
    const origin = { ...NYC };
    converter.setOrigin(origin);
    origin.lat = 0;
    expect(converter.getOrigin()).toEqual(NYC);
    converter.getOrigin().lat = 0;
    expect(converter.getOrigin()).toEqual(NYC);
  });

  it('local +x is east and +z is south', () => {
    const converter = new CoordinateConverter(NYC);
    const east = converter.toLocal({ lng: NYC.lng + 0.001, lat: NYC.lat });
    expect(east.x).toBeGreaterThan(80);
    expect(Math.abs(east.z)).toBeLessThan(0.01);
    const south = converter.toLocal({ lng: NYC.lng, lat: NYC.lat - 0.001 });
    expect(south.z).toBeGreaterThan(100);
    expect(Math.abs(south.x)).toBeLessThan(0.01);
    expect(converter.toLocal(NYC)).toEqual({ x: 0, z: 0 });
  });

  it('round-trips local <-> geographic, including tuples', () => {
    const converter = new CoordinateConverter(NYC);
    for (const local of [{ x: 0, z: 0 }, { x: 1000, z: -500 }, { x: -2500, z: 3200 }]) {
      const geo = converter.toLngLat(local);
      const back = converter.toLocal(geo);
      expect(back.x).toBeCloseTo(local.x, 6);
      expect(back.z).toBeCloseTo(local.z, 6);
      expect(converter.toLngLatTuple(local)).toEqual([geo.lng, geo.lat]);
    }
  });

  it('stays local across the antimeridian in both directions', () => {
    const converter = new CoordinateConverter({ lng: 179.999, lat: 0 });
    const across = converter.toLocal({ lng: -179.999, lat: 0 });
    expect(across.x).toBeGreaterThan(0);
    expect(across.x).toBeLessThan(300);
    const geo = converter.toLngLat({ x: 500, z: 0 });
    expect(geo.lng).toBeLessThan(-179.99);
  });

  it('recentering with setOrigin moves the local frame', () => {
    const converter = new CoordinateConverter(NYC);
    const before = converter.toLocal({ lng: NYC.lng + 0.01, lat: NYC.lat });
    converter.setOrigin({ lng: NYC.lng + 0.01, lat: NYC.lat });
    expect(converter.toLocal({ lng: NYC.lng + 0.01, lat: NYC.lat })).toEqual({ x: 0, z: 0 });
    expect(before.x).toBeGreaterThan(800);
  });

  it('never produces non-finite output for garbage input', () => {
    const converter = new CoordinateConverter({ lng: Number.NaN, lat: 89 });
    const local = converter.toLocal({ lng: Number.NaN, lat: Number.POSITIVE_INFINITY });
    expect(Number.isFinite(local.x)).toBe(true);
    expect(Number.isFinite(local.z)).toBe(true);
    const geo = converter.toLngLat({ x: Number.NaN, z: Number.NEGATIVE_INFINITY });
    expect(Number.isFinite(geo.lng)).toBe(true);
    expect(Number.isFinite(geo.lat)).toBe(true);
  });
});
