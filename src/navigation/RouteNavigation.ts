/**
 * RouteNavigation - Tracks progress along the navigation route and works out
 * the next maneuver, the remaining distance and an estimated arrival time.
 *
 * Progress is the projection of the vehicle onto the nearest route *segment*
 * inside a forward look-ahead window (not merely the nearest vertex), so the
 * remaining distance decreases smoothly even on long, sparsely-sampled
 * straight segments. Maneuver vertices are detected once when the route is
 * set, using bearings sampled over a short baseline either side of each
 * vertex; per-frame updates then only look up the next precomputed maneuver.
 */

import {
  bearingTo,
  metersBetween,
  wrapAngle,
  METERS_PER_DEGREE_LAT,
  type GeoPoint,
} from '../utils/CoordinateConverter';

export type ManeuverDirection = 'straight' | 'left' | 'right' | 'uturn' | 'arrive';

export interface Maneuver {
  direction: ManeuverDirection;
  /** Meters from the vehicle to the maneuver point. */
  distance: number;
}

export interface NavigationState {
  hasRoute: boolean;
  /**
   * Index of the route segment the vehicle is currently on. Callers slice
   * the original coordinate array from this index to draw the remaining
   * route, so it always refers to the array passed to setRoute().
   */
  progressIndex: number;
  remainingDistance: number;
  totalDistance: number;
  /** Distance from the vehicle to the closest point on the route. */
  distanceToRoute: number;
  etaSeconds: number;
  maneuver: Maneuver | null;
  /** True when heading opposes the route direction at the projection. */
  wrongWay: boolean;
  /** Interpolated point on the route (draw remaining route from here). */
  projectionPoint: GeoPoint | null;
  /** Cumulative meters travelled along the route. */
  travelledDistance: number;
}

/** Minimum turn angle (degrees) that counts as a maneuver. */
const MANEUVER_ANGLE_DEG = 28;
/** Turn angle (degrees) above which a maneuver is reported as a U-turn. */
const UTURN_ANGLE_DEG = 150;
/**
 * Bearings either side of a vertex are sampled over this baseline (meters)
 * so a turn spread over several short segments (rounded corner, ramp) is
 * measured as one turn, and small map noise is averaged out.
 */
const MANEUVER_BASELINE = 18;
/** Same-direction maneuvers closer than this are one physical turn. */
const MANEUVER_DEDUPE_DISTANCE = 25;
/** Beyond this distance the banner says "continue straight" instead. */
const STRAIGHT_BEYOND = 350;
/** Route segment look-ahead window used to advance progress. */
const PROGRESS_WINDOW = 40;
/** Speed floor (m/s, ~29 km/h urban pace) used for the ETA when stopped. */
const ETA_MIN_SPEED = 8;

interface ManeuverVertex {
  direction: Exclude<ManeuverDirection, 'straight' | 'arrive'>;
  /** Cumulative route distance (meters) of the maneuver point. */
  atDistance: number;
  turnDeg: number;
}

const NO_ROUTE: NavigationState = {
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
};

export class RouteNavigation {
  private coords: GeoPoint[] = [];
  private cumulative: number[] = [];
  private maneuvers: ManeuverVertex[] = [];
  private progressIndex = 0;
  /** Cumulative route distance of the vehicle at the last update. */
  private travelled: number | null = null;
  private etaSeconds = 0;
  private etaInitialized = false;

  setRoute(coordinates: [number, number][]): void {
    // Keep coords 1:1 with the caller's array: progressIndex is used to
    // slice that array, so invalid/duplicate points are kept and simply
    // contribute zero-length segments instead of being filtered out.
    this.coords = coordinates.map(([lng, lat]) => ({ lng, lat }));
    this.cumulative = [0];
    for (let i = 1; i < this.coords.length; i++) {
      const segment = metersBetween(this.coords[i - 1], this.coords[i]);
      this.cumulative.push(this.cumulative[i - 1] + (Number.isFinite(segment) ? segment : 0));
    }
    this.maneuvers = this.detectManeuvers();
    this.progressIndex = 0;
    this.travelled = null;
    this.etaSeconds = 0;
    this.etaInitialized = false;
  }

  clear(): void {
    this.coords = [];
    this.cumulative = [];
    this.maneuvers = [];
    this.progressIndex = 0;
    this.travelled = null;
    this.etaSeconds = 0;
    this.etaInitialized = false;
  }

  getProgressIndex(): number {
    return this.progressIndex;
  }

  getTotalDistance(): number {
    return this.cumulative.length ? this.cumulative[this.cumulative.length - 1] : 0;
  }

  update(position: GeoPoint, speed: number, dt: number, heading?: number): NavigationState {
    const total = this.getTotalDistance();
    if (this.coords.length < 2 || total <= 0 || !Number.isFinite(position.lat) || !Number.isFinite(position.lng)) {
      return { ...NO_ROUTE };
    }

    const projection = this.projectOntoRoute(position);
    this.progressIndex = projection.segmentIndex;
    this.travelled = projection.travelled;
    const remainingDistance = Math.max(0, total - projection.travelled);

    // ETA: pace is the current speed with an urban floor so a stopped car
    // still gets a finite estimate; the value is smoothed frame-rate
    // independently and snaps to zero on arrival.
    // Reverse speed never counts as progress toward the destination.
    const safeSpeed = Number.isFinite(speed) ? Math.max(0, speed) : 0;
    const safeDt = Number.isFinite(dt) ? Math.min(1, Math.max(0, dt)) : 0;
    const targetEta = remainingDistance / Math.max(safeSpeed, ETA_MIN_SPEED);
    if (!this.etaInitialized || remainingDistance < 5) {
      this.etaSeconds = remainingDistance < 5 ? 0 : targetEta;
      this.etaInitialized = true;
    } else {
      this.etaSeconds += (targetEta - this.etaSeconds) * (1 - Math.exp(-safeDt * 2));
    }

    const segA = this.coords[projection.segmentIndex];
    const segB = this.coords[Math.min(this.coords.length - 1, projection.segmentIndex + 1)];
    const routeBearing = segA && segB ? bearingTo(segA, segB) : 0;
    const wrongWay =
      heading !== undefined &&
      Number.isFinite(heading) &&
      Math.abs(wrapAngle(heading - routeBearing)) > (2 * Math.PI) / 3 &&
      remainingDistance > 20;
    return {
      hasRoute: true,
      progressIndex: this.progressIndex,
      remainingDistance,
      totalDistance: total,
      distanceToRoute: projection.distance,
      etaSeconds: this.etaSeconds,
      maneuver: wrongWay
        ? { direction: 'uturn', distance: 0 }
        : this.nextManeuver(projection.travelled, remainingDistance),
      wrongWay,
      projectionPoint: projection.point,
      travelledDistance: projection.travelled,
    };
  }

  /**
   * Project the vehicle onto the closest route segment in a window around
   * the current progress. The window (one segment back, PROGRESS_WINDOW
   * forward) plus a small penalty for implausible forward jumps stops a
   * nearby parallel/looping part of the route from stealing progress, while
   * still allowing reversing back across a vertex.
   */
  private projectOntoRoute(position: GeoPoint): {
    segmentIndex: number;
    travelled: number;
    distance: number;
    point: GeoPoint;
  } {
    const total = this.getTotalDistance();
    const latScale = METERS_PER_DEGREE_LAT * Math.cos((position.lat * Math.PI) / 180);
    const east = (p: GeoPoint) => (p.lng - position.lng) * latScale;
    const north = (p: GeoPoint) => (p.lat - position.lat) * METERS_PER_DEGREE_LAT;

    const firstSegment = Math.max(0, this.progressIndex - 1);
    const lastSegment = Math.min(this.coords.length - 2, this.progressIndex + PROGRESS_WINDOW);
    let bestSegment = firstSegment;
    let bestT = 0;
    let bestTravelled = this.cumulative[firstSegment] ?? 0;
    let bestDistance = Infinity;
    let bestScore = Infinity;

    for (let i = firstSegment; i <= lastSegment; i++) {
      const ax = east(this.coords[i]);
      const ay = north(this.coords[i]);
      const dx = east(this.coords[i + 1]) - ax;
      const dy = north(this.coords[i + 1]) - ay;
      const lengthSq = dx * dx + dy * dy;
      if (!Number.isFinite(lengthSq)) continue;
      const t = lengthSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq)) : 0;
      const distance = Math.hypot(ax + t * dx, ay + t * dy);
      const travelled = this.cumulative[i] + t * (this.cumulative[i + 1] - this.cumulative[i]);

      let score = distance;
      if (this.travelled !== null) {
        const jump = travelled - this.travelled;
        if (jump > 40) score += Math.min(25, (jump - 40) * 0.1);
      }
      if (score < bestScore) {
        bestScore = score;
        bestSegment = i;
        bestT = t;
        bestTravelled = travelled;
        bestDistance = distance;
      }
    }

    const a = this.coords[bestSegment] ?? position;
    const b = this.coords[Math.min(this.coords.length - 1, bestSegment + 1)] ?? a;
    return {
      segmentIndex: bestSegment,
      travelled: Math.max(0, Math.min(total, bestTravelled)),
      distance: Number.isFinite(bestDistance) ? bestDistance : 0,
      point: {
        lng: a.lng + (b.lng - a.lng) * bestT,
        lat: a.lat + (b.lat - a.lat) * bestT,
      },
    };
  }

  private nextManeuver(travelled: number, remainingDistance: number): Maneuver {
    for (const maneuver of this.maneuvers) {
      // Keep showing a maneuver until the vehicle is just past it.
      if (maneuver.atDistance <= travelled - 2) continue;
      const distance = Math.max(0, maneuver.atDistance - travelled);
      if (distance > STRAIGHT_BEYOND) return { direction: 'straight', distance };
      return { direction: maneuver.direction, distance };
    }
    if (remainingDistance > STRAIGHT_BEYOND) {
      return { direction: 'straight', distance: remainingDistance };
    }
    return { direction: 'arrive', distance: remainingDistance };
  }

  /** Detect turn vertices once per route (see MANEUVER_BASELINE). */
  private detectManeuvers(): ManeuverVertex[] {
    const total = this.getTotalDistance();
    const found: ManeuverVertex[] = [];
    for (let k = 1; k < this.coords.length - 1; k++) {
      const at = this.cumulative[k];
      const back = Math.min(MANEUVER_BASELINE, at);
      const forward = Math.min(MANEUVER_BASELINE, total - at);
      if (back < 6 || forward < 6) continue;
      const before = this.pointAtDistance(at - back);
      const after = this.pointAtDistance(at + forward);
      const vertex = this.coords[k];
      const turn = wrapAngle(bearingTo(vertex, after) - bearingTo(before, vertex));
      const turnDeg = (Math.abs(turn) * 180) / Math.PI;
      if (!Number.isFinite(turnDeg) || turnDeg < MANEUVER_ANGLE_DEG) continue;

      const direction: ManeuverVertex['direction'] =
        turnDeg > UTURN_ANGLE_DEG ? 'uturn' : turn > 0 ? 'right' : 'left';
      const previous = found[found.length - 1];
      if (
        previous &&
        previous.direction === direction &&
        at - previous.atDistance < MANEUVER_DEDUPE_DISTANCE
      ) {
        // One physical turn sampled by several vertices: keep the sharpest.
        if (turnDeg > previous.turnDeg) {
          previous.atDistance = at;
          previous.turnDeg = turnDeg;
        }
        continue;
      }
      found.push({ direction, atDistance: at, turnDeg });
    }
    return found;
  }

  /** Interpolated route point at a cumulative distance (binary search). */
  private pointAtDistance(distance: number): GeoPoint {
    const total = this.getTotalDistance();
    const target = Math.max(0, Math.min(total, distance));
    let low = 0;
    let high = this.cumulative.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.cumulative[mid] < target) low = mid + 1;
      else high = mid;
    }
    if (low === 0) return this.coords[0];
    const segmentLength = this.cumulative[low] - this.cumulative[low - 1];
    const t = segmentLength > 0 ? (target - this.cumulative[low - 1]) / segmentLength : 0;
    const a = this.coords[low - 1];
    const b = this.coords[low];
    return { lng: a.lng + (b.lng - a.lng) * t, lat: a.lat + (b.lat - a.lat) * t };
  }
}
