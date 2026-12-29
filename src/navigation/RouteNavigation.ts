/**
 * RouteNavigation - Tracks progress along the navigation route and works out
 * the next maneuver, the remaining distance and an estimated arrival time.
 */

import { bearingTo, metersBetween, wrapAngle, type GeoPoint } from '../utils/CoordinateConverter';

export type ManeuverDirection = 'straight' | 'left' | 'right' | 'uturn' | 'arrive';

export interface Maneuver {
  direction: ManeuverDirection;
  /** Meters from the vehicle to the maneuver point. */
  distance: number;
}

export interface NavigationState {
  hasRoute: boolean;
  progressIndex: number;
  remainingDistance: number;
  totalDistance: number;
  /** Distance from the vehicle to the closest point on the route. */
  distanceToRoute: number;
  etaSeconds: number;
  maneuver: Maneuver | null;
}

/** Minimum turn angle (radians) that counts as a maneuver. */
const MANEUVER_ANGLE = (28 * Math.PI) / 180;
/** Turns between very short segments are treated as map noise. */
const MIN_SEGMENT_LENGTH = 5;
/** Route index look-ahead window used to advance progress. */
const PROGRESS_WINDOW = 40;
/** Speed floor (m/s) used for the ETA when the vehicle is almost stopped. */
const ETA_MIN_SPEED = 11;

export class RouteNavigation {
  private coords: GeoPoint[] = [];
  private cumulative: number[] = [];
  private progressIndex = 0;
  private etaSeconds = 0;
  private etaInitialized = false;

  setRoute(coordinates: [number, number][]): void {
    this.coords = coordinates.map(([lng, lat]) => ({ lng, lat }));
    this.cumulative = [0];
    for (let i = 1; i < this.coords.length; i++) {
      this.cumulative.push(
        this.cumulative[i - 1] + metersBetween(this.coords[i - 1], this.coords[i]),
      );
    }
    this.progressIndex = 0;
    this.etaSeconds = 0;
    this.etaInitialized = false;
  }

  clear(): void {
    this.coords = [];
    this.cumulative = [];
    this.progressIndex = 0;
    this.etaSeconds = 0;
    this.etaInitialized = false;
  }

  getProgressIndex(): number {
    return this.progressIndex;
  }

  getTotalDistance(): number {
    return this.cumulative.length ? this.cumulative[this.cumulative.length - 1] : 0;
  }

  update(position: GeoPoint, speed: number, dt: number): NavigationState {
    if (this.coords.length < 2) {
      return {
        hasRoute: false,
        progressIndex: 0,
        remainingDistance: 0,
        totalDistance: 0,
        distanceToRoute: 0,
        etaSeconds: 0,
        maneuver: null,
      };
    }

    const total = this.getTotalDistance();

    // Advance progress inside a forward window only, so a nearby part of the
    // route (for example a road that loops back) cannot steal the progress.
    const windowEnd = Math.min(this.coords.length - 1, this.progressIndex + PROGRESS_WINDOW);
    let bestIndex = this.progressIndex;
    let bestDistance = Infinity;
    for (let i = Math.max(0, this.progressIndex - 2); i <= windowEnd; i++) {
      const distance = metersBetween(position, this.coords[i]);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = i;
      }
    }
    if (bestIndex > this.progressIndex) this.progressIndex = bestIndex;

    const routePoint = this.coords[this.progressIndex];
    const distanceToRoute = metersBetween(position, routePoint);
    const travelled = this.cumulative[this.progressIndex] + Math.min(distanceToRoute, 15);
    const remainingDistance = Math.max(0, total - Math.min(total, travelled));

    const pace = Math.max(Math.abs(speed), ETA_MIN_SPEED);
    const targetEta = remainingDistance / pace;
    if (!this.etaInitialized) {
      this.etaSeconds = targetEta;
      this.etaInitialized = true;
    } else {
      this.etaSeconds += (targetEta - this.etaSeconds) * Math.min(1, Math.max(0, dt) * 2);
    }

    return {
      hasRoute: true,
      progressIndex: this.progressIndex,
      remainingDistance,
      totalDistance: total,
      distanceToRoute,
      etaSeconds: this.etaSeconds,
      maneuver: this.findManeuver(travelled, remainingDistance),
    };
  }

  private findManeuver(travelled: number, remainingDistance: number): Maneuver {
    for (let k = this.progressIndex + 1; k < this.coords.length - 1; k++) {
      const a = this.coords[k - 1];
      const b = this.coords[k];
      const c = this.coords[k + 1];
      if (metersBetween(a, b) < MIN_SEGMENT_LENGTH || metersBetween(b, c) < MIN_SEGMENT_LENGTH) {
        continue;
      }
      const turn = wrapAngle(bearingTo(b, c) - bearingTo(a, b));
      const turnDeg = (Math.abs(turn) * 180) / Math.PI;
      if (turnDeg < MANEUVER_ANGLE) continue;

      const distance = Math.max(0, this.cumulative[k] - travelled);
      if (turnDeg > 150) return { direction: 'uturn', distance };
      return { direction: turn > 0 ? 'right' : 'left', distance };
    }
    return { direction: 'arrive', distance: remainingDistance };
  }
}
