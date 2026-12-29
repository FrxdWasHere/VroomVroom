/**
 * Hud helper Tests
 * Distance/ETA formatting, shift-light thresholds and tachometer geometry.
 */

import { describe, it, expect } from 'vitest';
import { formatDistance, formatEta, shiftLightCount, tachPoint } from './Hud';

describe('formatDistance', () => {
  it('formats meters with sensible rounding tiers', () => {
    expect(formatDistance(0)).toBe('0 m');
    expect(formatDistance(42.4)).toBe('42 m');
    expect(formatDistance(99.6)).toBe('100 m');
    expect(formatDistance(347)).toBe('350 m');
    expect(formatDistance(990)).toBe('990 m');
  });

  it('switches to kilometers instead of showing 1000 m', () => {
    expect(formatDistance(996)).toBe('1.0 km');
    expect(formatDistance(1000)).toBe('1.0 km');
    expect(formatDistance(12_340)).toBe('12.3 km');
    expect(formatDistance(123_456)).toBe('123 km');
  });

  it('never renders negative or non-finite values', () => {
    expect(formatDistance(-50)).toBe('0 m');
    expect(formatDistance(Number.NaN)).toBe('—');
    expect(formatDistance(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('formatEta', () => {
  it('formats minutes and seconds', () => {
    expect(formatEta(45)).toBe('0:45');
    expect(formatEta(272)).toBe('4:32');
    expect(formatEta(59.6)).toBe('1:00');
  });

  it('formats hours', () => {
    expect(formatEta(3600)).toBe('1h 00m');
    expect(formatEta(5_430)).toBe('1h 30m');
  });

  it('shows a dash for zero or invalid values', () => {
    expect(formatEta(0)).toBe('—');
    expect(formatEta(-10)).toBe('—');
    expect(formatEta(Number.NaN)).toBe('—');
  });
});

describe('shiftLightCount', () => {
  it('lights progressively with rpmFraction', () => {
    expect(shiftLightCount(0, false)).toBe(0);
    expect(shiftLightCount(0.54, false)).toBe(0);
    expect(shiftLightCount(0.55, false)).toBe(1);
    expect(shiftLightCount(0.85, false)).toBe(4); // 4th light reachable below redline fraction 0.90
    expect(shiftLightCount(0.9, false)).toBe(5);
    expect(shiftLightCount(0.99, false)).toBe(5);
  });

  it('lights all five at redline and sanitizes input', () => {
    expect(shiftLightCount(0.2, true)).toBe(5);
    expect(shiftLightCount(Number.NaN, false)).toBe(0);
    expect(shiftLightCount(2, false)).toBe(5);
  });
});

describe('tachPoint', () => {
  it('places the sweep stops at the lower left and lower right', () => {
    const start = tachPoint(0);
    expect(start.x).toBeCloseTo(40.6, 0);
    expect(start.y).toBeCloseTo(159.4, 0);
    const end = tachPoint(1);
    expect(end.x).toBeCloseTo(159.4, 0);
    expect(end.y).toBeCloseTo(159.4, 0);
  });

  it('passes through the top at half sweep', () => {
    const top = tachPoint(0.5);
    expect(top.x).toBeCloseTo(100, 0);
    expect(top.y).toBeCloseTo(16, 0);
  });

  it('clamps out-of-range fractions', () => {
    expect(tachPoint(-1)).toEqual(tachPoint(0));
    expect(tachPoint(2)).toEqual(tachPoint(1));
    expect(tachPoint(Number.NaN)).toEqual(tachPoint(0));
  });
});
