import { describe, expect, it } from 'vitest';
import { snapToRoad, lateralRight, angleError } from './lane';
const roads = [{ a: { lng: -73.985, lat: 40.747 }, b: { lng: -73.985, lat: 40.749 }, width: 12, lanes: 4 }];
describe('lane', () => {
  it('snaps to right lane heading north', () => {
    const s = snapToRoad(roads, { lng: -73.985, lat: 40.748 }, 0)!;
    expect(s.angle).toBeCloseTo(0, 5);
    expect(s.point.lng).toBeGreaterThan(-73.985); // right side going north = east
    expect(s.wrongWay).toBe(false);
  });
  it('one-way wrong direction flagged, never flipped', () => {
    const s = snapToRoad([{ ...roads[0], oneway: true }], { lng: -73.985, lat: 40.748 }, Math.PI)!;
    expect(s.wrongWay).toBe(true);
    expect(Math.abs(angleError(s.angle, 0))).toBeLessThan(0.01);
  });
  it('lateralRight sign', () => {
    expect(lateralRight({ lng: 0, lat: 0 }, { lng: 0.001, lat: 0 }, 0)).toBeGreaterThan(0);
  });
});
