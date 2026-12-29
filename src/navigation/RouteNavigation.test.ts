/**
 * RouteNavigation Tests
 * Segment projection progress, maneuver detection and ETA behaviour.
 */

import { describe, it, expect } from 'vitest';
import { RouteNavigation } from './RouteNavigation';
import { movePoint, type GeoPoint } from '../utils/CoordinateConverter';

const ORIGIN: GeoPoint = { lng: -73.9857, lat: 40.7484 };

/** Build a route from [east, north] meter offsets around ORIGIN. */
function routeFromOffsets(offsets: Array<[number, number]>): [number, number][] {
  return offsets.map(([east, north]) => {
    const distance = Math.hypot(east, north);
    const point =
      distance === 0 ? ORIGIN : movePoint(ORIGIN, Math.atan2(east, north), distance);
    return [point.lng, point.lat] as [number, number];
  });
}

function pointAt(east: number, north: number): GeoPoint {
  const distance = Math.hypot(east, north);
  return distance === 0 ? { ...ORIGIN } : movePoint(ORIGIN, Math.atan2(east, north), distance);
}

describe('RouteNavigation', () => {
  it('reports no route before setRoute / after clear', () => {
    const nav = new RouteNavigation();
    expect(nav.update(ORIGIN, 0, 0.016).hasRoute).toBe(false);
    nav.setRoute(routeFromOffsets([[0, 0], [0, 500]]));
    expect(nav.update(ORIGIN, 0, 0.016).hasRoute).toBe(true);
    nav.clear();
    expect(nav.update(ORIGIN, 0, 0.016).hasRoute).toBe(false);
    expect(nav.getTotalDistance()).toBe(0);
  });

  it('decreases remaining distance smoothly along one long segment', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 1000]]));
    const state = nav.update(pointAt(0, 400), 10, 0.016);
    // Nearest-vertex tracking would still report ~985 m here.
    expect(state.remainingDistance).toBeCloseTo(600, 0);
    expect(state.distanceToRoute).toBeCloseTo(0, 0);
    expect(state.progressIndex).toBe(0);
    expect(state.maneuver?.direction).toBe('straight');
  });

  it('measures distance to the route segment, not its vertices', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 1000]]));
    const state = nav.update(pointAt(30, 500), 10, 0.016);
    expect(state.distanceToRoute).toBeCloseTo(30, 0);
    expect(state.remainingDistance).toBeCloseTo(500, 0);
  });

  it('detects a left turn and counts down to it', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 200], [-200, 200]]));
    const start = nav.update(pointAt(0, 0), 8, 0.016);
    expect(start.maneuver?.direction).toBe('left');
    expect(start.maneuver?.distance).toBeCloseTo(200, 0);
    const near = nav.update(pointAt(0, 150), 8, 0.016);
    expect(near.maneuver?.direction).toBe('left');
    expect(near.maneuver?.distance).toBeCloseTo(50, 0);
  });

  it('detects a right turn', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 200], [200, 200]]));
    expect(nav.update(pointAt(0, 10), 8, 0.016).maneuver?.direction).toBe('right');
  });

  it('ignores gentle bends below the maneuver angle', () => {
    const nav = new RouteNavigation();
    // ~10 degree bend: must not be announced as a turn.
    nav.setRoute(routeFromOffsets([[0, 0], [0, 200], [35, 400]]));
    const state = nav.update(pointAt(0, 0), 8, 0.016);
    expect(state.maneuver?.direction).toBe('straight');
  });

  it('says continue straight when the next turn is far away', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 900], [300, 900]]));
    const state = nav.update(pointAt(0, 0), 8, 0.016);
    expect(state.maneuver?.direction).toBe('straight');
    expect(state.maneuver?.distance).toBeCloseTo(900, 0);
  });

  it('detects a U-turn', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 200], [12, 0]]));
    expect(nav.update(pointAt(0, 20), 8, 0.016).maneuver?.direction).toBe('uturn');
  });

  it('reports arrive near the destination with no turns left', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 300]]));
    const state = nav.update(pointAt(0, 280), 5, 0.016);
    expect(state.maneuver?.direction).toBe('arrive');
    expect(state.maneuver?.distance).toBeCloseTo(20, 0);
    expect(state.remainingDistance).toBeCloseTo(20, 0);
  });

  it('advances progressIndex across segments and supports reversing', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 100], [0, 200], [0, 300]]));
    nav.update(pointAt(0, 0), 5, 0.016);
    const forward = nav.update(pointAt(0, 150), 5, 0.016);
    expect(forward.progressIndex).toBe(1);
    expect(forward.remainingDistance).toBeCloseTo(150, 0);
    const reversed = nav.update(pointAt(0, 60), 5, 0.016);
    expect(reversed.progressIndex).toBe(0);
    expect(reversed.remainingDistance).toBeCloseTo(240, 0);
  });

  it('keeps ETA finite for stopped vehicles and garbage inputs', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 800]]));
    const stopped = nav.update(pointAt(0, 0), 0, 0.016);
    expect(stopped.etaSeconds).toBeGreaterThan(0);
    expect(Number.isFinite(stopped.etaSeconds)).toBe(true);
    const garbage = nav.update(pointAt(0, 100), Number.NaN, Number.NaN);
    expect(Number.isFinite(garbage.etaSeconds)).toBe(true);
    const after = nav.update(pointAt(0, 200), 10, 0.016);
    expect(Number.isFinite(after.etaSeconds)).toBe(true);
  });

  it('snaps ETA to zero at the destination', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 300]]));
    nav.update(pointAt(0, 0), 10, 0.016);
    expect(nav.update(pointAt(0, 299), 10, 0.016).etaSeconds).toBe(0);
  });

  it('tolerates duplicate and degenerate route points', () => {
    const nav = new RouteNavigation();
    nav.setRoute(routeFromOffsets([[0, 0], [0, 0], [0, 200], [0, 200]]));
    const state = nav.update(pointAt(0, 100), 5, 0.016);
    expect(state.hasRoute).toBe(true);
    expect(state.remainingDistance).toBeCloseTo(100, 0);
  });
});
