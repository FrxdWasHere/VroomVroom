/**
 * RouteNavigation Tests
 * Segment-projection progress, maneuver detection/sequencing, wrong-way,
 * arrival, ETA, re-acquisition after teleports, degenerate routes.
 */

import { describe, it, expect } from 'vitest';
import { RouteNavigation } from './RouteNavigation';
import { metersBetween, movePoint, type GeoPoint } from '../utils/CoordinateConverter';

const ORIGIN: GeoPoint = { lng: -73.9857, lat: 40.7484 };

/** Geographic point [east, north] meters from ORIGIN. */
function pointAt(east: number, north: number): GeoPoint {
  const distance = Math.hypot(east, north);
  return distance === 0 ? { ...ORIGIN } : movePoint(ORIGIN, Math.atan2(east, north), distance);
}

/** Route coordinates from [east, north] meter offsets around ORIGIN. */
function routeFromOffsets(offsets: Array<[number, number]>): [number, number][] {
  return offsets.map(([east, north]) => {
    const point = pointAt(east, north);
    return [point.lng, point.lat] as [number, number];
  });
}

function navWith(offsets: Array<[number, number]>): RouteNavigation {
  const nav = new RouteNavigation();
  nav.setRoute(routeFromOffsets(offsets));
  return nav;
}

describe('RouteNavigation route lifecycle', () => {
  it('reports no route before setRoute / after clear', () => {
    const nav = new RouteNavigation();
    const empty = nav.update(ORIGIN, 0, 0.016);
    expect(empty).toEqual({
      hasRoute: false,
      progressIndex: 0,
      remainingDistance: 0,
      totalDistance: 0,
      distanceToRoute: 0,
      etaSeconds: 0,
      maneuver: null,
      wrongWay: false,
      projectionPoint: null,
      travelledDistance: 0,
    });

    nav.setRoute(routeFromOffsets([[0, 0], [0, 500]]));
    expect(nav.update(ORIGIN, 0, 0.016).hasRoute).toBe(true);
    expect(nav.getTotalDistance()).toBeCloseTo(500, 0);

    nav.clear();
    expect(nav.update(ORIGIN, 0, 0.016).hasRoute).toBe(false);
    expect(nav.getTotalDistance()).toBe(0);
    expect(nav.getProgressIndex()).toBe(0);
  });

  it('rejects degenerate routes: single point, all duplicates, empty', () => {
    const nav = new RouteNavigation();
    for (const route of [[], [[0, 0]], [[0, 0], [0, 0], [0, 0]]] as [number, number][][]) {
      nav.setRoute(route);
      expect(nav.update(ORIGIN, 5, 0.016).hasRoute).toBe(false);
      expect(nav.getTotalDistance()).toBe(0);
    }
  });

  it('setRoute replaces the old route and resets progress', () => {
    const nav = navWith([[0, 0], [0, 100], [0, 200], [0, 300]]);
    nav.update(pointAt(0, 250), 5, 0.016);
    expect(nav.getProgressIndex()).toBe(2);
    nav.setRoute(routeFromOffsets([[0, 0], [0, 400]]));
    expect(nav.getProgressIndex()).toBe(0);
    expect(nav.getTotalDistance()).toBeCloseTo(400, 0);
    const state = nav.update(pointAt(0, 10), 5, 0.016);
    expect(state.remainingDistance).toBeCloseTo(390, 0);
  });

  it('an invalid position reports no route but keeps the route', () => {
    const nav = navWith([[0, 0], [0, 500]]);
    expect(nav.update({ lng: Number.NaN, lat: 0 }, 5, 0.016).hasRoute).toBe(false);
    expect(nav.update(pointAt(0, 100), 5, 0.016).remainingDistance).toBeCloseTo(400, 0);
  });
});

describe('RouteNavigation progress projection', () => {
  it('decreases remaining distance smoothly along one long segment', () => {
    const nav = navWith([[0, 0], [0, 1000]]);
    const state = nav.update(pointAt(0, 400), 10, 0.016);
    // Nearest-vertex tracking would still report ~985 m here.
    expect(state.remainingDistance).toBeCloseTo(600, 0);
    expect(state.travelledDistance).toBeCloseTo(400, 0);
    expect(state.travelledDistance + state.remainingDistance).toBeCloseTo(state.totalDistance, 6);
    expect(state.distanceToRoute).toBeCloseTo(0, 0);
    expect(state.progressIndex).toBe(0);
    expect(state.maneuver?.direction).toBe('straight');
  });

  it('measures distance to the route segment, not its vertices', () => {
    const nav = navWith([[0, 0], [0, 1000]]);
    const state = nav.update(pointAt(30, 500), 10, 0.016);
    expect(state.distanceToRoute).toBeCloseTo(30, 0);
    expect(state.remainingDistance).toBeCloseTo(500, 0);
  });

  it('projectionPoint is the interpolated point on the segment', () => {
    const nav = navWith([[0, 0], [0, 1000]]);
    const state = nav.update(pointAt(30, 400), 10, 0.016);
    expect(state.projectionPoint).not.toBeNull();
    expect(metersBetween(state.projectionPoint!, pointAt(0, 400))).toBeLessThan(1);
  });

  it('advances progressIndex across segments and supports reversing', () => {
    const nav = navWith([[0, 0], [0, 100], [0, 200], [0, 300]]);
    nav.update(pointAt(0, 0), 5, 0.016);
    const forward = nav.update(pointAt(0, 150), 5, 0.016);
    expect(forward.progressIndex).toBe(1);
    expect(nav.getProgressIndex()).toBe(1);
    expect(forward.remainingDistance).toBeCloseTo(150, 0);
    const reversed = nav.update(pointAt(0, 60), 5, 0.016);
    expect(reversed.progressIndex).toBe(0);
    expect(reversed.remainingDistance).toBeCloseTo(240, 0);
  });

  it('clamps progress at both ends of the route', () => {
    const nav = navWith([[0, 0], [0, 300]]);
    const before = nav.update(pointAt(0, -50), 5, 0.016);
    expect(before.travelledDistance).toBeCloseTo(0, 0);
    expect(before.remainingDistance).toBeCloseTo(300, 0);
    expect(before.distanceToRoute).toBeCloseTo(50, 0);
    const past = nav.update(pointAt(0, 350), 5, 0.016);
    expect(past.remainingDistance).toBeCloseTo(0, 0);
    expect(past.travelledDistance).toBeCloseTo(300, 0);
    expect(past.maneuver?.direction).toBe('arrive');
  });

  it('re-acquires after a teleport far ahead on a many-segment route', () => {
    const offsets: Array<[number, number]> = [];
    for (let i = 0; i <= 100; i++) offsets.push([0, i * 10]);
    const nav = navWith(offsets);
    nav.update(pointAt(0, 0), 5, 0.016);
    const teleported = nav.update(pointAt(0, 805), 5, 0.016);
    expect(teleported.remainingDistance).toBeCloseTo(195, 0);
    expect(teleported.progressIndex).toBe(80);
    expect(teleported.distanceToRoute).toBeCloseTo(0, 0);
  });

  it('re-acquires when the first update is already mid-route', () => {
    const offsets: Array<[number, number]> = [];
    for (let i = 0; i <= 100; i++) offsets.push([0, i * 10]);
    const nav = navWith(offsets);
    const state = nav.update(pointAt(0, 800), 5, 0.016);
    expect(state.remainingDistance).toBeCloseTo(200, 0);
  });

  it('a parallel return leg does not steal progress', () => {
    // North 500 m, step 10 m east, south 500 m back: the return leg runs
    // 10 m from the outbound leg the whole way.
    const nav = navWith([[0, 0], [0, 500], [10, 500], [10, 0]]);
    nav.update(pointAt(0, 100), 8, 0.016);
    const state = nav.update(pointAt(0, 200), 8, 0.016);
    expect(state.progressIndex).toBe(0);
    expect(state.travelledDistance).toBeCloseTo(200, 0);
    expect(state.distanceToRoute).toBeCloseTo(0, 0);
  });

  it('tolerates duplicate and degenerate route points', () => {
    const nav = navWith([[0, 0], [0, 0], [0, 200], [0, 200]]);
    const state = nav.update(pointAt(0, 100), 5, 0.016);
    expect(state.hasRoute).toBe(true);
    expect(state.remainingDistance).toBeCloseTo(100, 0);
    expect(nav.getTotalDistance()).toBeCloseTo(200, 0);
  });

  it('tolerates a non-finite vertex without producing NaN state', () => {
    const nav = new RouteNavigation();
    const route = routeFromOffsets([[0, 0], [0, 100], [0, 200], [0, 300]]);
    route.splice(2, 0, [Number.NaN, Number.NaN]);
    nav.setRoute(route);
    const state = nav.update(pointAt(0, 50), 5, 0.016);
    expect(state.hasRoute).toBe(true);
    expect(Number.isFinite(state.remainingDistance)).toBe(true);
    expect(Number.isFinite(state.distanceToRoute)).toBe(true);
    expect(Number.isFinite(state.etaSeconds)).toBe(true);
  });

  it('follows a route across the antimeridian', () => {
    const nav = new RouteNavigation();
    nav.setRoute([
      [179.999, 0],
      [-179.999, 0],
    ]);
    expect(nav.getTotalDistance()).toBeCloseTo(222.6, 0);
    const state = nav.update({ lng: 180, lat: 0 }, 5, 0.016, Math.PI / 2);
    expect(state.hasRoute).toBe(true);
    expect(state.remainingDistance).toBeCloseTo(111.3, 0);
    expect(state.distanceToRoute).toBeCloseTo(0, 0);
    expect(Math.abs(state.projectionPoint!.lng)).toBeGreaterThan(179.9);
    expect(state.wrongWay).toBe(false);
  });
});

describe('RouteNavigation maneuvers', () => {
  it('detects a left turn and counts down to it', () => {
    const nav = navWith([[0, 0], [0, 200], [-200, 200]]);
    const start = nav.update(pointAt(0, 0), 8, 0.016);
    expect(start.maneuver?.direction).toBe('left');
    expect(start.maneuver?.distance).toBeCloseTo(200, 0);
    const near = nav.update(pointAt(0, 150), 8, 0.016);
    expect(near.maneuver?.direction).toBe('left');
    expect(near.maneuver?.distance).toBeCloseTo(50, 0);
  });

  it('detects a right turn', () => {
    const nav = navWith([[0, 0], [0, 200], [200, 200]]);
    expect(nav.update(pointAt(0, 10), 8, 0.016).maneuver?.direction).toBe('right');
  });

  it('ignores gentle bends below the maneuver angle', () => {
    const nav = navWith([[0, 0], [0, 200], [35, 400]]); // ~10 degree bend
    expect(nav.update(pointAt(0, 0), 8, 0.016).maneuver?.direction).toBe('straight');
  });

  it('says continue straight when the next turn is far away', () => {
    const nav = navWith([[0, 0], [0, 900], [300, 900]]);
    const far = nav.update(pointAt(0, 0), 8, 0.016);
    expect(far.maneuver?.direction).toBe('straight');
    expect(far.maneuver?.distance).toBeCloseTo(900, 0);
    // Within 350 m the actual turn is announced.
    const near = nav.update(pointAt(0, 600), 8, 0.016);
    expect(near.maneuver?.direction).toBe('right');
    expect(near.maneuver?.distance).toBeCloseTo(300, 0);
  });

  it('detects a U-turn', () => {
    const nav = navWith([[0, 0], [0, 200], [12, 0]]);
    expect(nav.update(pointAt(0, 20), 8, 0.016).maneuver?.direction).toBe('uturn');
  });

  it('sequences consecutive maneuvers', () => {
    // Right at 200 m, then left 100 m later, then arrive.
    const nav = navWith([[0, 0], [0, 200], [100, 200], [100, 400]]);
    expect(nav.update(pointAt(0, 0), 8, 0.016).maneuver?.direction).toBe('right');
    const between = nav.update(pointAt(50, 200), 8, 0.016);
    expect(between.maneuver?.direction).toBe('left');
    expect(between.maneuver?.distance).toBeCloseTo(50, 0);
    const last = nav.update(pointAt(100, 300), 8, 0.016);
    expect(last.maneuver?.direction).toBe('arrive');
    expect(last.maneuver?.distance).toBeCloseTo(100, 0);
  });

  it('keeps showing a maneuver until just past it', () => {
    const nav = navWith([[0, 0], [0, 200], [-200, 200]]);
    const justPast = nav.update(pointAt(-1, 200), 8, 0.016);
    expect(justPast.maneuver?.direction).toBe('left');
    expect(justPast.maneuver?.distance).toBe(0);
    const wellPast = nav.update(pointAt(-30, 200), 8, 0.016);
    expect(wellPast.maneuver?.direction).toBe('arrive');
  });

  it('a rounded corner reads as one turn, not several', () => {
    const nav = navWith([[0, 0], [0, 200], [14, 214], [214, 214]]);
    expect(nav.update(pointAt(0, 0), 8, 0.016).maneuver?.direction).toBe('right');
    // Past the corner there is no second right turn waiting.
    expect(nav.update(pointAt(120, 214), 8, 0.016).maneuver?.direction).toBe('arrive');
  });

  it('reports arrive near the destination, straight when far', () => {
    const nav = navWith([[0, 0], [0, 1000]]);
    const far = nav.update(pointAt(0, 0), 8, 0.016);
    expect(far.maneuver).toEqual({ direction: 'straight', distance: expect.closeTo(1000, 0) });
    const near = nav.update(pointAt(0, 980), 5, 0.016);
    expect(near.maneuver?.direction).toBe('arrive');
    expect(near.maneuver?.distance).toBeCloseTo(20, 0);
  });
});

describe('RouteNavigation wrong-way', () => {
  it('flags heading against the route and demands a U-turn', () => {
    const nav = navWith([[0, 0], [0, 500]]);
    const state = nav.update(pointAt(0, 100), 8, 0.016, Math.PI); // facing south
    expect(state.wrongWay).toBe(true);
    expect(state.maneuver).toEqual({ direction: 'uturn', distance: 0 });
  });

  it('does not flag correct, perpendicular, or unknown headings', () => {
    const nav = navWith([[0, 0], [0, 500]]);
    expect(nav.update(pointAt(0, 100), 8, 0.016, 0).wrongWay).toBe(false);
    expect(nav.update(pointAt(0, 100), 8, 0.016, Math.PI / 2).wrongWay).toBe(false);
    expect(nav.update(pointAt(0, 100), 8, 0.016).wrongWay).toBe(false);
    expect(nav.update(pointAt(0, 100), 8, 0.016, Number.NaN).wrongWay).toBe(false);
  });

  it('flags headings beyond 120 degrees off the route direction', () => {
    const nav = navWith([[0, 0], [0, 500]]);
    const deg = Math.PI / 180;
    expect(nav.update(pointAt(0, 100), 8, 0.016, 119 * deg).wrongWay).toBe(false);
    expect(nav.update(pointAt(0, 100), 8, 0.016, 121 * deg).wrongWay).toBe(true);
  });

  it('reversing along the route is not wrong-way', () => {
    const nav = navWith([[0, 0], [0, 500]]);
    expect(nav.update(pointAt(0, 100), -3, 0.016, Math.PI).wrongWay).toBe(false);
  });

  it('no wrong-way call near the destination or far off-route', () => {
    const nav = navWith([[0, 0], [0, 500]]);
    expect(nav.update(pointAt(0, 490), 8, 0.016, Math.PI).wrongWay).toBe(false);
    expect(nav.update(pointAt(100, 100), 8, 0.016, Math.PI).wrongWay).toBe(false);
  });

  it('uses the direction of the leg being driven', () => {
    const nav = navWith([[0, 0], [0, 200], [300, 200]]);
    nav.update(pointAt(0, 100), 8, 0.016, 0);
    // On the eastbound leg, facing west is wrong-way; facing east is not.
    expect(nav.update(pointAt(100, 200), 8, 0.016, -Math.PI / 2).wrongWay).toBe(true);
    expect(nav.update(pointAt(100, 200), 8, 0.016, Math.PI / 2).wrongWay).toBe(false);
  });
});

describe('RouteNavigation ETA', () => {
  it('uses an urban speed floor when stopped or reversing', () => {
    const nav = navWith([[0, 0], [0, 800]]);
    expect(nav.update(pointAt(0, 0), 0, 0.016).etaSeconds).toBeCloseTo(100, 0); // 800 / 8
    const nav2 = navWith([[0, 0], [0, 800]]);
    expect(nav2.update(pointAt(0, 0), -5, 0.016).etaSeconds).toBeCloseTo(100, 0);
  });

  it('uses current speed when faster than the floor', () => {
    const nav = navWith([[0, 0], [0, 800]]);
    expect(nav.update(pointAt(0, 0), 20, 0.016).etaSeconds).toBeCloseTo(40, 0);
  });

  it('smooths toward the target instead of jumping', () => {
    const nav = navWith([[0, 0], [0, 800]]);
    const stopped = nav.update(pointAt(0, 0), 0, 0.016).etaSeconds;
    const next = nav.update(pointAt(0, 0), 40, 0.016).etaSeconds;
    expect(next).toBeLessThan(stopped);
    expect(next).toBeGreaterThan(90); // one frame barely moves it
    // dt = 0 freezes the estimate.
    expect(nav.update(pointAt(0, 0), 40, 0).etaSeconds).toBeCloseTo(next, 9);
  });

  it('keeps ETA finite for garbage inputs', () => {
    const nav = navWith([[0, 0], [0, 800]]);
    nav.update(pointAt(0, 0), 0, 0.016);
    const garbage = nav.update(pointAt(0, 100), Number.NaN, Number.NaN);
    expect(Number.isFinite(garbage.etaSeconds)).toBe(true);
    expect(garbage.etaSeconds).toBeGreaterThan(0);
    const after = nav.update(pointAt(0, 200), 10, 0.016);
    expect(Number.isFinite(after.etaSeconds)).toBe(true);
  });

  it('snaps ETA to zero at the destination', () => {
    const nav = navWith([[0, 0], [0, 300]]);
    nav.update(pointAt(0, 0), 10, 0.016);
    expect(nav.update(pointAt(0, 299), 10, 0.016).etaSeconds).toBe(0);
    expect(nav.update(pointAt(0, 300), 10, 0.016).etaSeconds).toBe(0);
  });
});
