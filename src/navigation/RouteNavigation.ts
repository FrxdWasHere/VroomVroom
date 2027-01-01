/**
 * RouteNavigation — route following: progress, maneuvers, ETA, wrong-way.
 *
 * How it works:
 *  - setRoute() precomputes, once per route: every vertex in a local
 *    tangent plane (meters east/north of the first vertex), cumulative
 *    distance along the route, and the maneuver list (turn vertices).
 *  - update() projects the vehicle onto the nearest route *segment* —
 *    not the nearest vertex — so remaining distance decreases smoothly
 *    even on long, sparsely sampled straights. The search normally covers
 *    a window around current progress (one segment back, 40 forward) so
 *    a parallel or looping part of the route cannot steal progress; a
 *    small score penalty on implausible forward jumps reinforces that.
 *  - If the window's best projection is far away (>50 m) the vehicle has
 *    likely teleported, respawned, or started mid-route, so a global
 *    re-acquisition search runs and wins only if it is decisively
 *    closer. Ordinary off-route driving (the caller re-plans after a
 *    sustained >40 m) does not trigger a snap to a distant segment.
 *  - Maneuvers are turn vertices measured with bearings sampled over an
 *    18 m baseline either side, so a turn spread over several short
 *    segments (rounded corner, ramp) reads as one turn and map noise is
 *    averaged out. Same-direction turns within 25 m merge into one.
 *
 * This module only *reports* state. Re-routing policy (when to fetch a
 * new route) lives in the caller, driven by distanceToRoute / wrongWay.
 */

import {
  clampLatitude,
  longitudeDelta,
  normalizeLongitude,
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
/** Turn angle (degrees) above which a maneuver is a U-turn. */
const UTURN_ANGLE_DEG = 150;
/** Baseline (meters) either side of a vertex for measuring its turn. */
const MANEUVER_BASELINE = 18;
/** A turn needs at least this much route on each side to be measured. */
const MANEUVER_MIN_BASELINE = 6;
/** Same-direction maneuvers closer than this are one physical turn. */
const MANEUVER_DEDUPE_DISTANCE = 25;
/** Beyond this distance the banner says "continue straight" instead. */
const STRAIGHT_BEYOND = 350;
/** Segments searched ahead of current progress each update. */
const PROGRESS_WINDOW = 40;
/** Window projection farther than this triggers global re-acquisition. */
const REACQUIRE_BEYOND = 50;
/** Global projection must beat the window's by this much to take over. */
const REACQUIRE_MARGIN = 25;
/** Heading must oppose the route by more than this to be wrong-way. */
const WRONG_WAY_ANGLE = (2 * Math.PI) / 3; // 120 degrees
/** No wrong-way call this close to the destination (arrival maneuvering). */
const WRONG_WAY_MIN_REMAINING = 20;
/** No wrong-way call when this far off the route (off-route is the story). */
const WRONG_WAY_MAX_OFF_ROUTE = 60;
/** Route direction for wrong-way is sampled this far ahead (meters). */
const WRONG_WAY_LOOKAHEAD = 15;
/** Speed floor (m/s, ~29 km/h urban pace) for the ETA when stopped. */
const ETA_MIN_SPEED = 8;
/** Remaining distance under which ETA snaps to zero (arrived). */
const ARRIVAL_DISTANCE = 5;

interface PlanePoint {
  east: number;
  north: number;
}

interface ManeuverVertex {
  direction: Exclude<ManeuverDirection, 'straight' | 'arrive'>;
  /** Cumulative route distance (meters) of the maneuver point. */
  atDistance: number;
  turnDeg: number;
}

interface Projection {
  segmentIndex: number;
  /** Interpolation factor along the segment, 0..1. */
  t: number;
  travelled: number;
  distance: number;
  point: PlanePoint;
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
  /** Route vertices, 1:1 with the caller's array (see progressIndex). */
  private coords: GeoPoint[] = [];
  /** Same vertices in the local tangent plane (meters). */
  private plane: PlanePoint[] = [];
  /** Cumulative route distance at each vertex. */
  private cumulative: number[] = [];
  private maneuvers: ManeuverVertex[] = [];
  /** Tangent-plane origin and longitude scale for projecting the vehicle. */
  private origin: GeoPoint = { lng: 0, lat: 0 };
  private eastScale = METERS_PER_DEGREE_LAT;

  private progressIndex = 0;
  /** Cumulative route distance at the last update; null before the first. */
  private travelled: number | null = null;
  private etaSeconds = 0;
  private etaInitialized = false;

  setRoute(coordinates: [number, number][]): void {
    // Keep coords 1:1 with the caller's array: progressIndex is used to
    // slice that array, so invalid/duplicate points are kept and simply
    // contribute zero-length segments instead of being filtered out.
    this.coords = coordinates.map((c) => ({ lng: c?.[0] ?? NaN, lat: c?.[1] ?? NaN }));

    const firstFinite = this.coords.find((p) => Number.isFinite(p.lng) && Number.isFinite(p.lat));
    this.origin = firstFinite ? { ...firstFinite } : { lng: 0, lat: 0 };
    this.eastScale =
      METERS_PER_DEGREE_LAT * Math.cos((clampLatitude(this.origin.lat) * Math.PI) / 180);
    this.plane = this.coords.map((p) => this.toPlane(p));

    this.cumulative = [0];
    for (let i = 1; i < this.plane.length; i++) {
      const dx = this.plane[i].east - this.plane[i - 1].east;
      const dy = this.plane[i].north - this.plane[i - 1].north;
      const length = Math.hypot(dx, dy);
      this.cumulative.push(this.cumulative[i - 1] + (Number.isFinite(length) ? length : 0));
    }

    this.maneuvers = this.detectManeuvers();
    this.progressIndex = 0;
    this.travelled = null;
    this.etaSeconds = 0;
    this.etaInitialized = false;
  }

  clear(): void {
    this.coords = [];
    this.plane = [];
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

  /**
   * Advance navigation state for one frame.
   * `speed` is signed m/s (negative = reversing), `dt` seconds since the
   * last update, `heading` compass radians (0 = north) if known.
   */
  update(position: GeoPoint, speed: number, dt: number, heading?: number): NavigationState {
    const total = this.getTotalDistance();
    if (
      this.coords.length < 2 ||
      total <= 0 ||
      !Number.isFinite(position.lng) ||
      !Number.isFinite(position.lat)
    ) {
      return { ...NO_ROUTE };
    }

    const projection = this.projectOntoRoute(this.toPlane(position));
    this.progressIndex = projection.segmentIndex;
    this.travelled = projection.travelled;
    const remainingDistance = Math.max(0, total - projection.travelled);

    const etaSeconds = this.updateEta(remainingDistance, speed, dt);
    const wrongWay = this.isWrongWay(projection, remainingDistance, speed, heading);

    return {
      hasRoute: true,
      progressIndex: this.progressIndex,
      remainingDistance,
      totalDistance: total,
      distanceToRoute: projection.distance,
      etaSeconds,
      maneuver: wrongWay
        ? { direction: 'uturn', distance: 0 }
        : this.nextManeuver(projection.travelled, remainingDistance),
      wrongWay,
      projectionPoint: this.projectionGeoPoint(projection),
      travelledDistance: projection.travelled,
    };
  }

  // -- projection -------------------------------------------------------

  private toPlane(point: GeoPoint): PlanePoint {
    return {
      east: longitudeDelta(this.origin.lng, point.lng) * this.eastScale,
      north: (point.lat - this.origin.lat) * METERS_PER_DEGREE_LAT,
    };
  }

  private projectOntoRoute(vehicle: PlanePoint): Projection {
    const lastSegment = this.coords.length - 2;
    const windowBest = this.searchSegments(
      vehicle,
      Math.max(0, this.progressIndex - 1),
      Math.min(lastSegment, this.progressIndex + PROGRESS_WINDOW),
      true,
    );

    let best = windowBest;
    if (!best || best.distance > REACQUIRE_BEYOND) {
      // Teleport / respawn / mid-route start: look everywhere, but only
      // take over when decisively closer so ordinary off-route driving
      // near a parallel stretch does not snap progress across the map.
      const globalBest = this.searchSegments(vehicle, 0, lastSegment, false);
      if (globalBest && (!best || globalBest.distance < best.distance - REACQUIRE_MARGIN)) {
        best = globalBest;
      }
    }

    // total > 0 guarantees at least one finite segment exists.
    return best ?? { segmentIndex: 0, t: 0, travelled: 0, distance: 0, point: this.plane[0] };
  }

  /**
   * Closest segment projection in [first, last]. With `penalizeJumps`,
   * implausible forward leaps from the last travelled distance score
   * worse than their raw distance, so a nearby later stretch of route
   * does not steal progress from the stretch actually being driven.
   */
  private searchSegments(
    vehicle: PlanePoint,
    first: number,
    last: number,
    penalizeJumps: boolean,
  ): Projection | null {
    let best: Projection | null = null;
    let bestScore = Infinity;

    for (let i = first; i <= last; i++) {
      const a = this.plane[i];
      const b = this.plane[i + 1];
      const dx = b.east - a.east;
      const dy = b.north - a.north;
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;

      const lengthSq = dx * dx + dy * dy;
      const t =
        lengthSq > 0
          ? Math.min(1, Math.max(0, ((vehicle.east - a.east) * dx + (vehicle.north - a.north) * dy) / lengthSq))
          : 0;
      const point = { east: a.east + t * dx, north: a.north + t * dy };
      const distance = Math.hypot(vehicle.east - point.east, vehicle.north - point.north);
      const travelled = this.cumulative[i] + t * (this.cumulative[i + 1] - this.cumulative[i]);

      let score = distance;
      if (penalizeJumps && this.travelled !== null) {
        const jump = travelled - this.travelled;
        if (jump > 40) score += Math.min(25, (jump - 40) * 0.1);
      }
      if (score < bestScore) {
        bestScore = score;
        best = { segmentIndex: i, t, travelled, distance, point };
      }
    }

    if (best) {
      best.travelled = Math.min(this.getTotalDistance(), Math.max(0, best.travelled));
    }
    return best;
  }

  /** Geographic projection point, interpolated the short way across the antimeridian. */
  private projectionGeoPoint(projection: Projection): GeoPoint {
    const a = this.coords[projection.segmentIndex];
    const b = this.coords[Math.min(this.coords.length - 1, projection.segmentIndex + 1)];
    return {
      lng: normalizeLongitude(a.lng + longitudeDelta(a.lng, b.lng) * projection.t),
      lat: a.lat + (b.lat - a.lat) * projection.t,
    };
  }

  // -- maneuvers --------------------------------------------------------

  private nextManeuver(travelled: number, remainingDistance: number): Maneuver {
    for (const maneuver of this.maneuvers) {
      // Keep showing a maneuver until the vehicle is just past it.
      if (maneuver.atDistance <= travelled - 2) continue;
      const distance = Math.max(0, maneuver.atDistance - travelled);
      return distance > STRAIGHT_BEYOND
        ? { direction: 'straight', distance }
        : { direction: maneuver.direction, distance };
    }
    return remainingDistance > STRAIGHT_BEYOND
      ? { direction: 'straight', distance: remainingDistance }
      : { direction: 'arrive', distance: remainingDistance };
  }

  /** Detect turn vertices once per route (see header for the baseline idea). */
  private detectManeuvers(): ManeuverVertex[] {
    const total = this.getTotalDistance();
    const found: ManeuverVertex[] = [];

    for (let k = 1; k < this.coords.length - 1; k++) {
      const at = this.cumulative[k];
      const back = Math.min(MANEUVER_BASELINE, at);
      const forward = Math.min(MANEUVER_BASELINE, total - at);
      if (back < MANEUVER_MIN_BASELINE || forward < MANEUVER_MIN_BASELINE) continue;

      const vertex = this.plane[k];
      const before = this.pointAtDistance(at - back);
      const after = this.pointAtDistance(at + forward);
      const turn = wrapAngle(bearing(after.east - vertex.east, after.north - vertex.north) -
        bearing(vertex.east - before.east, vertex.north - before.north));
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

  /** Interpolated plane point at a cumulative route distance (binary search). */
  private pointAtDistance(distance: number): PlanePoint {
    const target = Math.min(this.getTotalDistance(), Math.max(0, distance));
    let low = 0;
    let high = this.cumulative.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.cumulative[mid] < target) low = mid + 1;
      else high = mid;
    }
    if (low === 0) return this.plane[0];
    const segmentLength = this.cumulative[low] - this.cumulative[low - 1];
    const t = segmentLength > 0 ? (target - this.cumulative[low - 1]) / segmentLength : 0;
    const a = this.plane[low - 1];
    const b = this.plane[low];
    return { east: a.east + (b.east - a.east) * t, north: a.north + (b.north - a.north) * t };
  }

  // -- wrong-way & ETA ----------------------------------------------------

  private isWrongWay(
    projection: Projection,
    remainingDistance: number,
    speed: number,
    heading?: number,
  ): boolean {
    if (heading === undefined || !Number.isFinite(heading)) return false;
    if (remainingDistance <= WRONG_WAY_MIN_REMAINING) return false;
    if (projection.distance > WRONG_WAY_MAX_OFF_ROUTE) return false;
    // Reversing along the route faces against it by definition; that is
    // reversing, not wrong-way driving.
    if (Number.isFinite(speed) && speed < -0.2) return false;

    // Route direction sampled ahead of the projection, so a tiny or
    // degenerate current segment cannot invent a bearing.
    const ahead = this.pointAtDistance(projection.travelled + WRONG_WAY_LOOKAHEAD);
    let dx = ahead.east - projection.point.east;
    let dy = ahead.north - projection.point.north;
    if (Math.hypot(dx, dy) < 1) {
      const a = this.plane[projection.segmentIndex];
      const b = this.plane[Math.min(this.plane.length - 1, projection.segmentIndex + 1)];
      dx = b.east - a.east;
      dy = b.north - a.north;
      if (Math.hypot(dx, dy) < 1e-9) return false;
    }
    return Math.abs(wrapAngle(heading - bearing(dx, dy))) > WRONG_WAY_ANGLE;
  }

  private updateEta(remainingDistance: number, speed: number, dt: number): number {
    if (remainingDistance < ARRIVAL_DISTANCE) {
      this.etaSeconds = 0;
      this.etaInitialized = true;
      return this.etaSeconds;
    }
    // Pace is current speed with an urban floor so a stopped car still
    // gets a finite estimate; reversing never counts as progress.
    const pace = Math.max(Number.isFinite(speed) ? speed : 0, ETA_MIN_SPEED);
    const target = remainingDistance / pace;
    if (!this.etaInitialized) {
      this.etaSeconds = target;
      this.etaInitialized = true;
    } else {
      // Frame-rate-independent exponential smoothing.
      const safeDt = Number.isFinite(dt) ? Math.min(1, Math.max(0, dt)) : 0;
      this.etaSeconds += (target - this.etaSeconds) * (1 - Math.exp(-safeDt * 2));
    }
    return this.etaSeconds;
  }
}

/** Compass bearing of an east/north vector (0 = north, +PI/2 = east). */
function bearing(east: number, north: number): number {
  return Math.atan2(east, north);
}
