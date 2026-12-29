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
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 3);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Reference transition speed: meters per second covered by a full-range move. */
const TRANSITION_METERS_PER_SECOND = 80;
const MIN_TRANSITION_DURATION = 0.15;
const MAX_TRANSITION_DURATION = 10;

export class ZoomManager {
  private config: ZoomConfig;
  private currentZoom: number;
  private targetZoom: number;
  private startZoom: number;
  private elapsed = 0;
  private duration = 0;
  private animating = false;

  constructor(config: Partial<ZoomConfig> = {}) {
    // Default configuration matching design requirements
    this.config = {
      minZoom: 5,                    // Requirement 1.3: Close street view
      maxZoom: 500,                  // Requirement 1.3: Wide area view
      zoomSpeed: 0.1,                // Scroll sensitivity
      interpolationSpeed: 0.08,      // Smooth transition speed reference
      easingFunction: cubicEaseOut,  // Requirement 1.2: Cubic easing
      ...config,
    };

    // Initialize at default camera distance (25m)
    this.currentZoom = 25;
    this.targetZoom = 25;
    this.startZoom = 25;
  }

  /**
   * Handle mouse wheel scroll events
   * Requirement 1.1: Adjust camera distance using continuous interpolation
   */
  handleWheelEvent(event: WheelEvent): void {
    // Prevent default map zoom behavior
    event.preventDefault();
    // Calculate zoom delta based on wheel movement
    this.adjustZoom(event.deltaY * this.config.zoomSpeed);
  }

  /**
   * Adjust the target zoom distance by an absolute delta in meters.
   * Clamps to the configured range and starts a smooth transition.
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
    const speedScale = this.config.interpolationSpeed / 0.08;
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
    if (!this.animating || deltaTime <= 0) return;

    this.elapsed += deltaTime;
    const progress = Math.min(1, this.elapsed / this.duration);
    const eased = this.config.easingFunction(progress);
    this.currentZoom = this.startZoom + (this.targetZoom - this.startZoom) * eased;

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
   * Set zoom distance directly (useful for initialization)
   */
  setZoom(distance: number): void {
    const clamped = clamp(distance, this.config.minZoom, this.config.maxZoom);
    this.currentZoom = clamped;
    this.targetZoom = clamped;
    this.startZoom = clamped;
    this.elapsed = 0;
    this.duration = 0;
    this.animating = false;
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
