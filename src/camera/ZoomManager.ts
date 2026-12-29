/**
 * ZoomManager - Manages smooth, continuous camera zoom transitions
 *
 * Implements Requirements 1.1, 1.2, 1.3, 1.4, 1.5:
 * - Continuous zoom without discrete levels
 * - Smooth cubic ease-out transitions
 * - Range from 5m to 500m
 * - Frame-rate independent updates (60 FPS normalized)
 */

export interface ZoomConfig {
  minZoom: number;              // Closest zoom distance in meters
  maxZoom: number;              // Farthest zoom distance in meters
  zoomSpeed: number;            // Scroll sensitivity multiplier
  interpolationSpeed: number;   // Transition speed reference (used for duration scaling)
  easingFunction: (t: number) => number;  // Easing curve for smooth transitions
}

/**
 * Cubic ease-out function: f(t) = 1 - (1-t)³
 * Provides natural deceleration as zoom approaches target
 */
export function cubicEaseOut(t: number): number {
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3);
}

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Reference transition speed: meters per second covered by a full-range move. */
const TRANSITION_METERS_PER_SECOND = 80;
const MIN_TRANSITION_DURATION = 0.15;
const MAX_TRANSITION_DURATION = 10;
const DEFAULT_MIN_ZOOM = 5;
const DEFAULT_MAX_ZOOM = 500;
const DEFAULT_ZOOM = 25;
const DEFAULT_INTERPOLATION_SPEED = 0.08;
/** Wheel deltaMode normalization: 1 = lines, 2 = pages (Firefox / trackpads). */
const PIXELS_PER_LINE = 16;
const PIXELS_PER_PAGE = 400;

export class ZoomManager {
  private config: ZoomConfig;
  private currentZoom: number;
  private targetZoom: number;
  private startZoom: number;
  private elapsed = 0;
  private duration = 0;
  private animating = false;

  constructor(config: Partial<ZoomConfig> = {}) {
    // Default configuration matching design requirements. Invalid values
    // fall back to the defaults instead of poisoning the zoom with NaN, and
    // a reversed range is normalized so min <= max always holds.
    let minZoom = Math.max(0.1, finiteOr(config.minZoom ?? DEFAULT_MIN_ZOOM, DEFAULT_MIN_ZOOM));
    let maxZoom = Math.max(0.1, finiteOr(config.maxZoom ?? DEFAULT_MAX_ZOOM, DEFAULT_MAX_ZOOM));
    if (maxZoom < minZoom) [minZoom, maxZoom] = [maxZoom, minZoom];
    const interpolationSpeed = finiteOr(
      config.interpolationSpeed ?? DEFAULT_INTERPOLATION_SPEED,
      DEFAULT_INTERPOLATION_SPEED,
    );
    this.config = {
      minZoom,                       // Requirement 1.3: Close street view
      maxZoom,                       // Requirement 1.3: Wide area view
      zoomSpeed: Math.abs(finiteOr(config.zoomSpeed ?? 0.1, 0.1)),
      interpolationSpeed: interpolationSpeed > 0
        ? clamp(interpolationSpeed, 0.001, 1)
        : DEFAULT_INTERPOLATION_SPEED,
      easingFunction: typeof config.easingFunction === 'function'
        ? config.easingFunction
        : cubicEaseOut,              // Requirement 1.2: Cubic easing
    };

    // Initialize at default camera distance (25m), clamped into the
    // configured range so a custom range never starts out of bounds.
    const initial = clamp(DEFAULT_ZOOM, this.config.minZoom, this.config.maxZoom);
    this.currentZoom = initial;
    this.targetZoom = initial;
    this.startZoom = initial;
  }

  /**
   * Handle mouse wheel scroll events
   * Requirement 1.1: Adjust camera distance using continuous interpolation
   */
  handleWheelEvent(event: WheelEvent): void {
    // Prevent default map zoom behavior
    event.preventDefault();
    // deltaY is in pixels, lines, or pages depending on deltaMode and
    // browser; normalize to pixels so one notch zooms the same everywhere.
    const scale = event.deltaMode === 1
      ? PIXELS_PER_LINE
      : event.deltaMode === 2
        ? PIXELS_PER_PAGE
        : 1;
    this.adjustZoom(event.deltaY * scale * this.config.zoomSpeed);
  }

  /**
   * Adjust the target zoom distance by an absolute delta in meters.
   * Clamps to the configured range and starts a smooth transition.
   * Retargeting mid-transition restarts the easing from the current
   * distance, so the camera position itself never jumps (Requirement 1.4).
   */
  adjustZoom(delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return;
    const nextTarget = clamp(
      this.targetZoom + delta,
      this.config.minZoom,
      this.config.maxZoom,
    );
    if (nextTarget === this.targetZoom) return;
    this.targetZoom = nextTarget;
    this.beginTransition();
  }

  private beginTransition(): void {
    this.startZoom = this.currentZoom;
    const distance = Math.abs(this.targetZoom - this.startZoom);
    if (distance < 0.01) {
      this.currentZoom = this.targetZoom;
      this.animating = false;
      this.duration = 0;
      this.elapsed = 0;
      return;
    }
    // Longer moves take longer, so every transition stays smooth and continuous.
    const speedScale = this.config.interpolationSpeed / DEFAULT_INTERPOLATION_SPEED;
    const rawDuration = distance / (TRANSITION_METERS_PER_SECOND * speedScale);
    this.duration = clamp(rawDuration, MIN_TRANSITION_DURATION, MAX_TRANSITION_DURATION);
    this.elapsed = 0;
    this.animating = true;
  }

  /**
   * Update zoom interpolation based on delta time.
   * Requirement 1.2: Apply smooth easing with gradual acceleration/deceleration
   * Requirement 1.5: Update at least 60 times per second
   *
   * @param deltaTime Time since last update in seconds
   */
  update(deltaTime: number): void {
    if (!this.animating || !Number.isFinite(deltaTime) || deltaTime <= 0) return;

    this.elapsed += deltaTime;
    const progress = Math.min(1, this.elapsed / this.duration);
    const eased = clamp(this.config.easingFunction(progress), 0, 1);
    this.currentZoom = clamp(
      this.startZoom + (this.targetZoom - this.startZoom) * eased,
      this.config.minZoom,
      this.config.maxZoom,
    );

    if (progress >= 1 || Math.abs(this.targetZoom - this.currentZoom) < 0.01) {
      this.currentZoom = this.targetZoom;
      this.animating = false;
    }
  }

  /**
   * Get the current interpolated zoom distance
   * Requirement 1.1: Continuous interpolation with no discrete levels
   */
  getCurrentZoom(): number {
    return this.currentZoom;
  }

  /**
   * Get the target zoom distance
   */
  getTargetZoom(): number {
    return this.targetZoom;
  }

  /**
   * Set zoom distance directly (useful for initialization).
   * Non-finite distances are ignored rather than stored.
   */
  setZoom(distance: number): void {
    if (Number.isNaN(distance)) return;
    const clamped = clamp(distance, this.config.minZoom, this.config.maxZoom);
    this.currentZoom = clamped;
    this.targetZoom = clamped;
    this.startZoom = clamped;
    this.elapsed = 0;
    this.duration = 0;
    this.animating = false;
  }

  /**
   * Change the allowed zoom range (used by CameraController to align the
   * zoom range with its own min/max distance). Current and target zoom are
   * re-clamped into the new range and any transition is cancelled.
   */
  setRange(minZoom: number, maxZoom: number): void {
    let min = Math.max(0.1, finiteOr(minZoom, this.config.minZoom));
    let max = Math.max(0.1, finiteOr(maxZoom, this.config.maxZoom));
    if (max < min) [min, max] = [max, min];
    this.config.minZoom = min;
    this.config.maxZoom = max;
    this.currentZoom = clamp(this.currentZoom, min, max);
    this.targetZoom = clamp(this.targetZoom, min, max);
    this.startZoom = this.currentZoom;
    this.elapsed = 0;
    this.duration = 0;
    this.animating = this.currentZoom !== this.targetZoom;
    if (this.animating) this.beginTransition();
  }

  /**
   * Apply the configured easing function to a normalized time value.
   */
  applyEasing(t: number): number {
    return this.config.easingFunction(t);
  }

  /**
   * Check if zoom is currently transitioning
   */
  isTransitioning(): boolean {
    return this.animating && Math.abs(this.targetZoom - this.currentZoom) > 0.01;
  }

  /**
   * Get current configuration
   */
  getConfig(): Readonly<ZoomConfig> {
    return { ...this.config };
  }
}
