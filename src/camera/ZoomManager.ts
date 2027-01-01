/**
 * ZoomManager — smooth, continuous camera-distance control.
 *
 * Ground-up design: the distance is a critically damped spring state
 * (position + velocity), integrated analytically, instead of a timed
 * easing curve that has to restart whenever the target changes.
 *
 * Why a spring:
 * - Retargeting mid-flight (scroll, scroll back) is continuous in both
 *   position and velocity — the camera never jumps and never lurches.
 * - Critical damping (zeta = 1) is the fastest approach that cannot
 *   oscillate around the target.
 * - The analytic step is exact for a constant target, so splitting a
 *   second into 30, 60 or 240 frames lands on the same distance:
 *   frame-rate independence by construction, not by normalization.
 *
 * The spring stiffness adapts to the size of the move so that a full
 * 5m -> 500m sweep stays gentle (bounded peak velocity) while a small
 * nudge still settles promptly. `interpolationSpeed` scales both.
 *
 * Note on the locked drive POV: this manager happily zooms when asked.
 * The lock lives in CameraController, which pins this manager's range
 * to a single distance (min = max = 11m) in drive mode, so wheel,
 * pinch and programmatic deltas all clamp to the same value.
 */

export interface ZoomConfig {
  minZoom: number; // Closest zoom distance in meters
  maxZoom: number; // Farthest zoom distance in meters
  zoomSpeed: number; // Scroll sensitivity multiplier (meters per pixel)
  interpolationSpeed: number; // Transition speed reference (scales the spring)
  easingFunction: (t: number) => number; // Retained easing curve (see applyEasing)
}

/**
 * Cubic ease-out: f(t) = 1 - (1 - t)^3, clamped to [0, 1].
 * Retained as a public helper / default `easingFunction` for API
 * compatibility; the zoom transition itself is spring-driven.
 */
export function cubicEaseOut(t: number): number {
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3);
}

const DEFAULT_MIN_ZOOM = 5;
const DEFAULT_MAX_ZOOM = 500;
const DEFAULT_ZOOM = 25;
const DEFAULT_ZOOM_SPEED = 0.1;
const DEFAULT_INTERPOLATION_SPEED = 0.08;

/** Spring stiffness (rad/s) at the default interpolation speed. */
const BASE_OMEGA = 5;
/**
 * Peak zoom velocity cap (m/s) at the default interpolation speed.
 * A critically damped spring starting from rest peaks at
 * |error| * omega / e, so capping the peak bounds the per-frame step
 * even on a full-range sweep (< 5m per 60 FPS frame by default).
 */
const MAX_PEAK_VELOCITY = 240;
const MAX_OMEGA = 60;
/** Distances closer than this to the target snap exactly onto it. */
const SNAP_DISTANCE = 0.01;

/** Wheel deltaMode normalization: 1 = lines, 2 = pages (Firefox / trackpads). */
const PIXELS_PER_LINE = 16;
const PIXELS_PER_PAGE = 400;

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function sanitizeConfig(config: Partial<ZoomConfig>): ZoomConfig {
  let minZoom = Math.max(0.1, finiteOr(config.minZoom ?? DEFAULT_MIN_ZOOM, DEFAULT_MIN_ZOOM));
  let maxZoom = Math.max(0.1, finiteOr(config.maxZoom ?? DEFAULT_MAX_ZOOM, DEFAULT_MAX_ZOOM));
  if (maxZoom < minZoom) [minZoom, maxZoom] = [maxZoom, minZoom];

  const interpolationSpeed = finiteOr(
    config.interpolationSpeed ?? DEFAULT_INTERPOLATION_SPEED,
    DEFAULT_INTERPOLATION_SPEED,
  );

  return {
    minZoom,
    maxZoom,
    zoomSpeed: Math.abs(finiteOr(config.zoomSpeed ?? DEFAULT_ZOOM_SPEED, DEFAULT_ZOOM_SPEED)),
    interpolationSpeed:
      interpolationSpeed > 0
        ? clamp(interpolationSpeed, 0.001, 1)
        : DEFAULT_INTERPOLATION_SPEED,
    easingFunction:
      typeof config.easingFunction === 'function' ? config.easingFunction : cubicEaseOut,
  };
}

export class ZoomManager {
  private config: ZoomConfig;
  private currentZoom: number;
  private targetZoom: number;
  /** Spring velocity in meters per second (signed). */
  private velocity = 0;
  /** Spring stiffness for the current transition, in rad/s. */
  private omega = BASE_OMEGA;
  private animating = false;

  constructor(config: Partial<ZoomConfig> = {}) {
    this.config = sanitizeConfig(config);
    // Start at the default distance, clamped into the configured range
    // so a custom range never starts out of bounds.
    const initial = clamp(DEFAULT_ZOOM, this.config.minZoom, this.config.maxZoom);
    this.currentZoom = initial;
    this.targetZoom = initial;
  }

  /**
   * Handle a mouse-wheel event. Positive deltaY zooms out (farther),
   * negative zooms in. deltaMode is normalized to pixels first so one
   * notch means the same distance in every browser.
   */
  handleWheelEvent(event: WheelEvent): void {
    event.preventDefault();
    const scale =
      event.deltaMode === 1 ? PIXELS_PER_LINE : event.deltaMode === 2 ? PIXELS_PER_PAGE : 1;
    this.adjustZoom(event.deltaY * scale * this.config.zoomSpeed);
  }

  /**
   * Move the target distance by a delta in meters, clamped to the
   * configured range. Position and velocity are untouched, so calling
   * this mid-transition retargets the spring without any jump.
   */
  adjustZoom(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    const nextTarget = clamp(this.targetZoom + delta, this.config.minZoom, this.config.maxZoom);
    if (nextTarget === this.targetZoom) return;
    this.targetZoom = nextTarget;
    this.beginTransition();
  }

  /** Choose a stiffness for the move to the current target. */
  private beginTransition(): void {
    const error = this.targetZoom - this.currentZoom;
    if (Math.abs(error) < SNAP_DISTANCE) {
      this.currentZoom = this.targetZoom;
      this.velocity = 0;
      this.animating = false;
      return;
    }

    const speedScale = this.config.interpolationSpeed / DEFAULT_INTERPOLATION_SPEED;
    // Small moves: full stiffness, prompt settle. Large moves: soften
    // the spring so peak velocity stays under the cap.
    const peakLimitedOmega =
      (MAX_PEAK_VELOCITY * speedScale * Math.E) / Math.abs(error);
    let omega = Math.min(BASE_OMEGA * speedScale, peakLimitedOmega);

    // Already travelling toward the target faster than this stiffness
    // can brake for would overshoot it; stiffen enough to land on it.
    // (The crossing guard in update() is the backstop.)
    if (Math.sign(this.velocity) === Math.sign(error)) {
      omega = Math.max(omega, Math.abs(this.velocity) / Math.abs(error));
    }

    this.omega = clamp(omega, 0.05, MAX_OMEGA);
    this.animating = true;
  }

  /**
   * Advance the spring by `deltaTime` seconds. Exact analytic step for
   * a critically damped spring with a constant target:
   *   e(t) = (e0 + (v0 + omega*e0) * t) * exp(-omega * t)
   * so the result depends on elapsed time only, not on frame slicing.
   */
  update(deltaTime: number): void {
    if (!this.animating || !Number.isFinite(deltaTime) || deltaTime <= 0) return;

    const error = this.currentZoom - this.targetZoom;
    const coeff = this.velocity + this.omega * error;
    const decay = Math.exp(-this.omega * deltaTime);
    const nextError = (error + coeff * deltaTime) * decay;
    let nextVelocity = (this.velocity - this.omega * coeff * deltaTime) * decay;
    let next = this.targetZoom + nextError;

    // Never overshoot the target distance, and never leave the range:
    // a spring carrying velocity toward a nearer target (or a bound)
    // lands on it instead of sailing past.
    const crossedTarget =
      error !== 0 && Math.sign(nextError) !== Math.sign(error);
    if (crossedTarget || Math.abs(nextError) < SNAP_DISTANCE) {
      this.currentZoom = this.targetZoom;
      this.velocity = 0;
      this.animating = false;
      return;
    }
    if (next < this.config.minZoom || next > this.config.maxZoom) {
      next = clamp(next, this.config.minZoom, this.config.maxZoom);
      // Kill only the outward velocity; the spring still owes the
      // trip back to the target on the next frame.
      if (Math.sign(nextVelocity) === Math.sign(next - this.targetZoom)) {
        nextVelocity = 0;
      }
    }

    this.currentZoom = next;
    this.velocity = nextVelocity;
  }

  /** Current (interpolated) zoom distance in meters. */
  getCurrentZoom(): number {
    return this.currentZoom;
  }

  /** Target zoom distance in meters. */
  getTargetZoom(): number {
    return this.targetZoom;
  }

  /**
   * Set the distance directly (initialization / reset). Cancels any
   * transition. NaN is ignored; infinities clamp to the range bounds.
   */
  setZoom(distance: number): void {
    if (Number.isNaN(distance)) return;
    const clamped = clamp(distance, this.config.minZoom, this.config.maxZoom);
    this.currentZoom = clamped;
    this.targetZoom = clamped;
    this.velocity = 0;
    this.animating = false;
  }

  /**
   * Change the allowed range (CameraController aligns this with its own
   * min/max distance — pinning both to 11m is what locks the drive
   * POV). Current and target are re-clamped; if they end up apart, the
   * spring transitions between them from rest at the clamp point.
   */
  setRange(minZoom: number, maxZoom: number): void {
    let min = Math.max(0.1, finiteOr(minZoom, this.config.minZoom));
    let max = Math.max(0.1, finiteOr(maxZoom, this.config.maxZoom));
    if (max < min) [min, max] = [max, min];
    this.config.minZoom = min;
    this.config.maxZoom = max;
    this.currentZoom = clamp(this.currentZoom, min, max);
    this.targetZoom = clamp(this.targetZoom, min, max);
    // Velocity pointing out of the new range is meaningless now.
    if (
      (this.currentZoom === min && this.velocity < 0) ||
      (this.currentZoom === max && this.velocity > 0)
    ) {
      this.velocity = 0;
    }
    if (this.currentZoom === this.targetZoom) {
      this.velocity = 0;
      this.animating = false;
    } else {
      this.beginTransition();
    }
  }

  /** Apply the configured easing function to a normalized time value. */
  applyEasing(t: number): number {
    return this.config.easingFunction(t);
  }

  /** Whether a zoom transition is still in flight. */
  isTransitioning(): boolean {
    return this.animating && Math.abs(this.targetZoom - this.currentZoom) > SNAP_DISTANCE;
  }

  /** A copy of the current configuration. */
  getConfig(): Readonly<ZoomConfig> {
    return { ...this.config };
  }
}
