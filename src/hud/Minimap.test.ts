/**
 * Minimap helper Tests
 * Heading-up projection, segment culling, range sanitizing and rim clamping.
 */

import { describe, it, expect } from 'vitest';
import { clampRange, clampToRim, minimapProject, segmentNearView } from './Minimap';

describe('minimapProject', () => {
  it('puts north up and east right when facing north', () => {
    expect(minimapProject(0, 100, 0, 50, 50, 1)).toEqual([50, -50]);
    expect(minimapProject(100, 0, 0, 50, 50, 1)).toEqual([150, 50]);
  });

  it('rotates with heading: facing east, east is up and north is left', () => {
    const [eastX, eastY] = minimapProject(100, 0, Math.PI / 2, 50, 50, 1);
    expect(eastX).toBeCloseTo(50, 5);
    expect(eastY).toBeCloseTo(-50, 5);
    const [northX, northY] = minimapProject(0, 100, Math.PI / 2, 50, 50, 1);
    expect(northX).toBeCloseTo(-50, 5);
    expect(northY).toBeCloseTo(50, 5);
  });

  it('scales meters to pixels', () => {
    expect(minimapProject(0, 170, 0, 95, 95, 0.5)).toEqual([95, 10]);
  });
});

describe('segmentNearView', () => {
  it('keeps segments inside the view', () => {
    expect(segmentNearView(-10, -10, 10, 10, 100)).toBe(true);
  });

  it('keeps a long road crossing the view with both endpoints far away', () => {
    expect(segmentNearView(-1000, 5, 1000, 5, 100)).toBe(true);
    expect(segmentNearView(5, -1000, 5, 1000, 100)).toBe(true);
  });

  it('culls segments entirely beyond one side', () => {
    expect(segmentNearView(200, 0, 400, 50, 100)).toBe(false);
    expect(segmentNearView(0, -400, 50, -200, 100)).toBe(false);
  });
});

describe('clampRange', () => {
  it('defaults and clamps', () => {
    expect(clampRange(undefined)).toBe(170);
    expect(clampRange(Number.NaN)).toBe(170);
    expect(clampRange(0)).toBe(40);
    expect(clampRange(-100)).toBe(40);
    expect(clampRange(5000)).toBe(1000);
    expect(clampRange(250)).toBe(250);
  });
});

describe('clampToRim', () => {
  it('leaves in-range points untouched', () => {
    expect(clampToRim(60, 50, 50, 50, 40)).toEqual({ x: 60, y: 50, clamped: false });
    expect(clampToRim(50, 50, 50, 50, 40)).toEqual({ x: 50, y: 50, clamped: false });
  });

  it('pins out-of-range points to the rim along their bearing', () => {
    const east = clampToRim(250, 50, 50, 50, 40);
    expect(east).toEqual({ x: 90, y: 50, clamped: true });
    const diagonal = clampToRim(150, -50, 50, 50, 40);
    expect(Math.hypot(diagonal.x - 50, diagonal.y - 50)).toBeCloseTo(40, 5);
    expect(diagonal.clamped).toBe(true);
  });
});
