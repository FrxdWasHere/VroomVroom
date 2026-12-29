/**
 * CameraController - Third-person chase camera for the driving game.
 *
 * Implements Requirements 3.1 - 3.7 and Tasks 7.1 / 7.7:
 * - Low racing chase cam: 11m behind, 3.6m high, 14m look-ahead.
 *   MapLibre pitch 0 is top-down and ~80 is near-horizon, so the pose
 *   pitch sent to MapLibre is 90 minus the camera depression angle.
 *   (Passing the depression angle itself was the top-down bug.)
 * - 3.2 Smoothly follows the vehicle
 * - 3.3 Heading aligned within 2 degrees
 * - 3.4 Damping factor 0.15
 * - 3.5 Look-ahead of 14m
 * - 3.6 Depression kept between 6 and 18 degrees (MapLibre pitch 72-84)
 * - 3.7 Obstacle avoidance to keep line of sight. This is the one case
 *       where pitch may rise above 20 degrees (capped at
 *       MAX_OBSTACLE_PITCH): with the zoom distance fixed (Task 7.1) the
 *       camera can only clear a building by pitching up and moving
 *       forward, never by zooming in or out on its own.
 * - 7.1 The zoom distance is owned by the driver (ZoomManager) only;
 *       obstacle avoidance changes pitch/height, never the zoom.
 * - 7.7 The camera has no keyboard input of its own. A/D only steer the
 *       vehicle (handled outside this module); the camera bearing follows
 *       the vehicle heading and nothing else, so holding A/D at a
 *       standstill - where the heading does not change - cannot rotate it.
 */

import * as THREE from 'three';
import type maplibregl from 'maplibre-gl';
import { ZoomManager } from './ZoomManager';
import { BuildingScaleAdjuster } from '../environment/BuildingScaleAdjuster';
import {
  metersPerPixelAtZoom0,
  movePoint,
  wrapAngle,
  wrapDegrees,
  type GeoPoint,
} from '../utils/CoordinateConverter';

export interface CameraConfig {
  defaultDistance: number;
  minDistance: number;
  maxDistance: number;
  height: number;
  lookAheadDistance: number;
  dampingFactor: number;
  /**
   * Nominal depression angle (degrees below horizontal). Actual depression
   * derives from height / (distance + look-ahead): atan(3.6/25) = 8.2 deg
   * by default, i.e. MapLibre pitch 81.8 - low behind the car, horizon up.
   */
  pitchAngle: number;
  minPitchAngle: number;
  maxPitchAngle: number;
  maxObstacleHeight: number;
  obstacleClearance: number;
  /**
   * When false the framing is locked: pitch/height never deviate for
   * buildings either, so the POV is exactly the fixed low chase framing.
   * The game runs locked (cursor must not affect the POV); the default
   * stays true for the standalone controller/spec behavior.
   */
  obstacleAvoidance: boolean;
}

export interface CameraState {
  position: THREE.Vector3;
  targetPosition: THREE.Vector3;
  currentDistance: number;
  targetDistance: number;
  rotation: THREE.Euler;
}

export interface CameraPose {
  center: GeoPoint;
  bearing: number;
  pitch: number;
  zoom: number;
  height: number;
  distance: number;
}

export interface ChaseGeometry {
  pitch: number;            // depression, degrees below horizontal
  mapPitch: number;         // MapLibre pitch = 90 - depression (0=top-down)
  cameraToCenter: number;   // meters from camera to look-at point
  horizontalBehind: number; // meters behind the vehicle
  height: number;           // camera height in meters
}

const DEFAULT_CONFIG: CameraConfig = {
  defaultDistance: 11,
  minDistance: 5,
  maxDistance: 500,
  height: 3.6,
  lookAheadDistance: 14,
  dampingFactor: 0.15,
  pitchAngle: 8.2,
  minPitchAngle: 6,
  maxPitchAngle: 18,
  maxObstacleHeight: 48,
  obstacleClearance: 2,
  obstacleAvoidance: true,
};

const DEFAULT_CANVAS_HEIGHT = 800;
const DEFAULT_VERTICAL_FOV = 36.87;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const OBSTACLE_SAMPLE_INTERVAL = 0.3;
/** Longest frame step the tracker integrates; longer pauses are clamped. */
const MAX_DELTA_TIME = 0.1;
/**
 * How fast the heading/center velocity estimate adapts (per 60 FPS frame).
 * Combined with the 0.15 position damping this is an alpha-beta tracker:
 * the velocity feed-forward removes the steady-state lag a plain damped
 * follow would have in a turn (about 5 degrees at 0.9 rad/s), keeping the
 * bearing within 2 degrees of the heading, while an abrupt heading snap
 * (road re-snap, teleport) is still damped instead of being copied - or
 * overshot, as a raw per-frame delta feed-forward would do.
 */
const VELOCITY_SMOOTHING = 0.3;
/** Cap on measured heading rate fed to the tracker (rad/s). */
const MAX_HEADING_RATE = 2.5;
/** Cap on measured look-ahead center speed fed to the tracker (m/s). */
const MAX_CENTER_SPEED = 45;
const METERS_PER_DEGREE_LAT = 111_320;

/** Highest depression used when a building blocks the view (normal 6-18). */
export const MAX_OBSTACLE_PITCH = 45;

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function sanitizeConfig(config: Partial<CameraConfig>): CameraConfig {
  const merged = { ...DEFAULT_CONFIG, ...config };
  let minDistance = Math.max(0.1, finiteOr(merged.minDistance, DEFAULT_CONFIG.minDistance));
  let maxDistance = Math.max(0.1, finiteOr(merged.maxDistance, DEFAULT_CONFIG.maxDistance));
  if (maxDistance < minDistance) [minDistance, maxDistance] = [maxDistance, minDistance];
  let minPitchAngle = clamp(finiteOr(merged.minPitchAngle, DEFAULT_CONFIG.minPitchAngle), 0, 85);
  let maxPitchAngle = clamp(finiteOr(merged.maxPitchAngle, DEFAULT_CONFIG.maxPitchAngle), 0, 85);
  if (maxPitchAngle < minPitchAngle) [minPitchAngle, maxPitchAngle] = [maxPitchAngle, minPitchAngle];
  const height = Math.max(0, finiteOr(merged.height, DEFAULT_CONFIG.height));
  return {
    defaultDistance: clamp(
      finiteOr(merged.defaultDistance, DEFAULT_CONFIG.defaultDistance),
      minDistance,
      maxDistance,
    ),
    minDistance,
    maxDistance,
    height,
    lookAheadDistance: Math.max(
      0,
      finiteOr(merged.lookAheadDistance, DEFAULT_CONFIG.lookAheadDistance),
    ),
    dampingFactor: clamp(
      finiteOr(merged.dampingFactor, DEFAULT_CONFIG.dampingFactor),
      0,
      1,
    ),
    pitchAngle: clamp(
      finiteOr(merged.pitchAngle, DEFAULT_CONFIG.pitchAngle),
      minPitchAngle,
      maxPitchAngle,
    ),
    minPitchAngle,
    maxPitchAngle,
    maxObstacleHeight: Math.max(
      height,
      finiteOr(merged.maxObstacleHeight, DEFAULT_CONFIG.maxObstacleHeight),
    ),
    obstacleClearance: Math.max(
      0,
      finiteOr(merged.obstacleClearance, DEFAULT_CONFIG.obstacleClearance),
    ),
    obstacleAvoidance: merged.obstacleAvoidance !== false,
  };
}

/**
 * Pitch needed to lift the camera over an obstacle without changing the
 * camera-to-center distance (and therefore without changing the zoom).
 */
export function obstaclePitch(
  basePitchDeg: number,
  cameraToCenter: number,
  obstacleHeight: number,
  maxPitchDeg: number = MAX_OBSTACLE_PITCH,
): number {
  const base = finiteOr(basePitchDeg, DEFAULT_CONFIG.pitchAngle);
  if (!(obstacleHeight > 0) || !(cameraToCenter > 0)) return base;
  const ratio = Math.min(0.92, obstacleHeight / cameraToCenter);
  const required = Math.asin(ratio) * RAD_TO_DEG;
  return Math.min(Math.max(base, finiteOr(maxPitchDeg, MAX_OBSTACLE_PITCH)), Math.max(base, required));
}

/**
 * Frame-rate independent damping factor.
 * Requirement 3.4: smoothing factor 0.15 (normalized to 60 FPS).
 */
export function dampingAlpha(dampingFactor: number, deltaTime: number): number {
  if (!Number.isFinite(deltaTime) || deltaTime <= 0) return 0;
  const clampedFactor = clamp(finiteOr(dampingFactor, 0), 0, 1);
  return 1 - Math.pow(1 - clampedFactor, deltaTime * 60);
}

/** Convert a horizontal field of view (degrees) to MapLibre's vertical field of view. */
export function horizontalToVerticalFov(horizontalFovDeg: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const halfHorizontal = (finiteOr(horizontalFovDeg, 0) * DEG_TO_RAD) / 2;
  return (2 * Math.atan(Math.tan(halfHorizontal) / safeAspect)) * RAD_TO_DEG;
}

/** Convert a vertical field of view (degrees) to a horizontal field of view. */
export function verticalToHorizontalFov(verticalFovDeg: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const halfVertical = (finiteOr(verticalFovDeg, 0) * DEG_TO_RAD) / 2;
  return (2 * Math.atan(Math.tan(halfVertical) * safeAspect)) * RAD_TO_DEG;
}

/**
 * Convert a desired camera-to-center distance in meters into a MapLibre zoom level.
 * Uses the same projection constants as MapLibre GL JS (512px world at zoom 0).
 */
export function cameraDistanceToZoom(
  distanceMeters: number,
  lat: number,
  canvasHeightPx: number,
  verticalFovDeg: number,
): number {
  const safeDistance = Math.max(0.5, finiteOr(distanceMeters, 0.5));
  const safeLat = clamp(finiteOr(lat, 0), -85, 85);
  const fovRad = clamp(finiteOr(verticalFovDeg, DEFAULT_VERTICAL_FOV), 1, 179) * DEG_TO_RAD;
  const canvasHeight = Number.isFinite(canvasHeightPx) && canvasHeightPx > 0
    ? canvasHeightPx
    : DEFAULT_CANVAS_HEIGHT;
  const cameraToCenterPx = (0.5 * canvasHeight) / Math.tan(fovRad / 2);
  const metersAtZoom0 = metersPerPixelAtZoom0(safeLat);
  return Math.log2((cameraToCenterPx * metersAtZoom0) / safeDistance);
}

/**
 * Compute the chase camera geometry for a given zoom distance.
 *
 * The camera sits behind the vehicle and looks at a point ahead of it.
 * Pitch is always kept inside [minPitchDeg, maxPitchDeg].
 * When `minHeight` forces the camera higher (obstacle avoidance), the camera
 * moves further back instead of exceeding the maximum pitch. Note the
 * controller itself does not use `minHeight`: Task 7.1 fixes the zoom, so
 * obstacle avoidance there pitches up at a constant camera-to-center
 * distance (see obstaclePitch) rather than moving the camera back.
 */
export function computeChaseGeometry(
  distance: number,
  height: number,
  lookAhead: number,
  minPitchDeg: number,
  maxPitchDeg: number,
  minHeight = 0,
): ChaseGeometry {
  const safeLookAhead = Math.max(0, finiteOr(lookAhead, 0));
  let minPitch = clamp(finiteOr(minPitchDeg, DEFAULT_CONFIG.minPitchAngle), 0, 85);
  let maxPitch = clamp(finiteOr(maxPitchDeg, DEFAULT_CONFIG.maxPitchAngle), 0, 85);
  if (maxPitch < minPitch) [minPitch, maxPitch] = [maxPitch, minPitch];
  const safeHeight = Math.max(0, finiteOr(height, 0));
  const safeMinHeight = Math.max(0, finiteOr(minHeight, 0));

  let separation = Math.max(0.5, Math.max(0, finiteOr(distance, 0)) + safeLookAhead);
  let cameraHeight = Math.max(safeHeight, safeMinHeight);
  const rawPitch = Math.atan2(cameraHeight, separation) * RAD_TO_DEG;
  let pitch: number;

  if (rawPitch < minPitch) {
    pitch = minPitch;
    cameraHeight = separation * Math.tan(pitch * DEG_TO_RAD);
  } else if (rawPitch > maxPitch) {
    pitch = maxPitch;
    if (safeMinHeight > safeHeight) {
      // Obstacle pushes the camera up: move it back to keep the pitch legal.
      separation = cameraHeight / Math.tan(pitch * DEG_TO_RAD);
    } else {
      // Very close zoom: lower the camera so the pitch stays legal.
      cameraHeight = separation * Math.tan(pitch * DEG_TO_RAD);
    }
  } else {
    pitch = rawPitch;
  }

  const pitchRad = pitch * DEG_TO_RAD;
  return {
    pitch,
    mapPitch: 90 - pitch,
    cameraToCenter: separation / Math.cos(pitchRad),
    horizontalBehind: Math.max(0, separation - safeLookAhead),
    height: cameraHeight,
  };
}

export class CameraController {
  config: CameraConfig;
  state: CameraState;

  private readonly zoomManager: ZoomManager;
  private map?: maplibregl.Map;
  private readonly buildingAdjuster: BuildingScaleAdjuster;

  private initialized = false;
  private smoothedHeading = 0;
  private headingVelocity = 0; // rad/s, tracker estimate
  private lastVehicleHeading = 0;
  private smoothedCenter: GeoPoint | null = null;
  private centerVelocity: GeoPoint = { lng: 0, lat: 0 }; // degrees/s
  private lastTargetCenter: GeoPoint | null = null;
  private smoothedObstacleHeight: number;
  private targetObstacleHeight: number;
  private obstacleTimer = 0;
  private pose: CameraPose | null = null;

  constructor(
    zoomManager: ZoomManager,
    config: Partial<CameraConfig> = {},
    map?: maplibregl.Map,
  ) {
    this.zoomManager = zoomManager;
    this.config = sanitizeConfig(config);
    this.map = map;
    this.buildingAdjuster = new BuildingScaleAdjuster();
    this.smoothedObstacleHeight = this.config.height;
    this.targetObstacleHeight = this.config.height;
    // The camera's distance range owns the zoom range, so a custom
    // min/max distance cannot be bypassed by scrolling (Requirement 1.3).
    this.zoomManager.setRange(this.config.minDistance, this.config.maxDistance);
    this.zoomManager.setZoom(this.config.defaultDistance);
    this.state = {
      position: new THREE.Vector3(),
      targetPosition: new THREE.Vector3(),
      currentDistance: this.zoomManager.getCurrentZoom(),
      targetDistance: this.zoomManager.getTargetZoom(),
      rotation: new THREE.Euler(),
    };
  }

  setMap(map: maplibregl.Map): void {
    this.map = map;
  }

  /**
   * Reset smoothing state, for example after a restart. With a vehicle
   * position the tracker starts aligned to it; without one, the next
   * update snaps to the vehicle instead of swinging from a stale heading.
   */
  reset(vehiclePosition?: GeoPoint, vehicleHeading = 0): void {
    const heading = Number.isFinite(vehicleHeading) ? wrapAngle(vehicleHeading) : 0;
    this.smoothedHeading = heading;
    this.lastVehicleHeading = heading;
    this.headingVelocity = 0;
    this.centerVelocity = { lng: 0, lat: 0 };
    // Start on the look-ahead point, not the vehicle, so even a dt=0
    // update right after reset already frames the road ahead.
    this.smoothedCenter = vehiclePosition
      ? movePoint(vehiclePosition, heading, this.config.lookAheadDistance)
      : null;
    this.lastTargetCenter = this.smoothedCenter ? { ...this.smoothedCenter } : null;
    this.initialized = vehiclePosition !== undefined;
    this.smoothedObstacleHeight = this.config.height;
    this.targetObstacleHeight = this.config.height;
    this.obstacleTimer = 0;
    this.pose = null;
    this.state.position.set(0, this.config.height, -this.config.defaultDistance);
    this.state.targetPosition.set(0, 0, this.config.lookAheadDistance);
    this.state.rotation.set(
      -this.config.pitchAngle * DEG_TO_RAD,
      wrapAngle(-heading),
      0,
      'YXZ',
    );
  }

  /** Adjust zoom distance by a delta in meters (programmatic only; no cursor input in drive mode). */
  handleZoom(delta: number): void {
    this.zoomManager.adjustZoom(delta);
  }

  /** Get the latest computed camera pose (a copy; mutating it is harmless). */
  getPose(): CameraPose | null {
    return this.pose ? { ...this.pose, center: { ...this.pose.center } } : null;
  }

  /**
   * Update the chase camera for the current vehicle state.
   *
   * The bearing follows the vehicle heading only - never a steering key,
   * never the direction of travel - so A/D cannot rotate the camera
   * directly (Task 7.7); they rotate it only by turning the vehicle.
   */
  update(vehiclePosition: GeoPoint, vehicleHeading: number, deltaTime: number): CameraPose {
    if (
      !Number.isFinite(vehiclePosition?.lng)
      || !Number.isFinite(vehiclePosition?.lat)
      || !Number.isFinite(vehicleHeading)
    ) {
      // Never let a bad frame poison the tracker state with NaN.
      if (this.pose) return this.getPose() as CameraPose;
      throw new RangeError('CameraController.update requires a finite position and heading');
    }
    const heading = wrapAngle(vehicleHeading);
    const dt = Number.isFinite(deltaTime) ? clamp(deltaTime, 0, MAX_DELTA_TIME) : 0;
    const alpha = dampingAlpha(this.config.dampingFactor, dt);

    // Look-ahead center target: ahead of the vehicle along its own heading
    // (Requirement 3.5), independent of where the camera currently points.
    const targetCenter = movePoint(vehiclePosition, heading, this.config.lookAheadDistance);

    if (!this.initialized || !this.smoothedCenter) {
      // First frame (or first after a bare reset): start aligned instead
      // of damping in from an arbitrary heading/position.
      this.smoothedHeading = heading;
      this.lastVehicleHeading = heading;
      this.headingVelocity = 0;
      this.smoothedCenter = { ...targetCenter };
      this.lastTargetCenter = { ...targetCenter };
      this.centerVelocity = { lng: 0, lat: 0 };
      this.initialized = true;
    } else if (dt > 0) {
      // Heading follow: alpha-beta tracker (see VELOCITY_SMOOTHING). The
      // measured rate is capped so a heading snap is damped, not copied.
      const measuredRate = clamp(
        wrapAngle(heading - this.lastVehicleHeading) / dt,
        -MAX_HEADING_RATE,
        MAX_HEADING_RATE,
      );
      this.headingVelocity +=
        (measuredRate - this.headingVelocity) * dampingAlpha(VELOCITY_SMOOTHING, dt);
      const predictedHeading = this.smoothedHeading + this.headingVelocity * dt;
      this.smoothedHeading = wrapAngle(
        predictedHeading + wrapAngle(heading - predictedHeading) * alpha,
      );
      this.lastVehicleHeading = heading;

      // Look-ahead center follow with the same tracker.
      const lastTarget = this.lastTargetCenter ?? targetCenter;
      const measuredVelocity = {
        lng: (targetCenter.lng - lastTarget.lng) / dt,
        lat: (targetCenter.lat - lastTarget.lat) / dt,
      };
      const lngScale = METERS_PER_DEGREE_LAT * Math.cos(vehiclePosition.lat * DEG_TO_RAD);
      const measuredSpeed = Math.hypot(
        measuredVelocity.lng * lngScale,
        measuredVelocity.lat * METERS_PER_DEGREE_LAT,
      );
      if (measuredSpeed > MAX_CENTER_SPEED) {
        const scale = MAX_CENTER_SPEED / measuredSpeed;
        measuredVelocity.lng *= scale;
        measuredVelocity.lat *= scale;
      }
      const velocityAlpha = dampingAlpha(VELOCITY_SMOOTHING, dt);
      this.centerVelocity = {
        lng: this.centerVelocity.lng + (measuredVelocity.lng - this.centerVelocity.lng) * velocityAlpha,
        lat: this.centerVelocity.lat + (measuredVelocity.lat - this.centerVelocity.lat) * velocityAlpha,
      };
      const predictedCenter = {
        lng: this.smoothedCenter.lng + this.centerVelocity.lng * dt,
        lat: this.smoothedCenter.lat + this.centerVelocity.lat * dt,
      };
      this.smoothedCenter = {
        lng: predictedCenter.lng + (targetCenter.lng - predictedCenter.lng) * alpha,
        lat: predictedCenter.lat + (targetCenter.lat - predictedCenter.lat) * alpha,
      };
      this.lastTargetCenter = { ...targetCenter };
    }

    const lookAhead = this.config.lookAheadDistance;
    // Zoom distance is the driver's alone (Task 7.1): obstacle avoidance
    // below only changes pitch, at a fixed camera-to-center distance, so
    // the MapLibre zoom cannot pump in and out as buildings pass.
    const zoomDistance = clamp(
      this.zoomManager.getCurrentZoom(),
      this.config.minDistance,
      this.config.maxDistance,
    );
    const baseGeometry = computeChaseGeometry(
      zoomDistance,
      this.config.height,
      lookAhead,
      this.config.minPitchAngle,
      this.config.maxPitchAngle,
    );

    // Obstacle avoidance (Requirement 3.7): sampled a few times per second
    // along the ground line from the vehicle to the camera.
    if (this.map && dt > 0 && this.config.obstacleAvoidance) {
      this.obstacleTimer -= dt;
      if (this.obstacleTimer <= 0) {
        this.obstacleTimer = OBSTACLE_SAMPLE_INTERVAL;
        this.targetObstacleHeight = this.findObstacleClearance(
          vehiclePosition,
          this.smoothedHeading,
          baseGeometry.horizontalBehind,
        );
      }
      const obstacleAlpha = dampingAlpha(this.config.dampingFactor, dt);
      this.smoothedObstacleHeight +=
        (this.targetObstacleHeight - this.smoothedObstacleHeight) * obstacleAlpha;
    } else if (!this.map || !this.config.obstacleAvoidance) {
      this.smoothedObstacleHeight = this.config.height;
      this.targetObstacleHeight = this.config.height;
    }

    let depression = baseGeometry.pitch;
    if (this.smoothedObstacleHeight > this.config.height + 0.5) {
      depression = obstaclePitch(depression, baseGeometry.cameraToCenter, this.smoothedObstacleHeight);
    }
    const pitchRad = depression * DEG_TO_RAD;
    const cameraToCenter = baseGeometry.cameraToCenter;
    const cameraHeight = cameraToCenter * Math.sin(pitchRad);
    const horizontalAhead = cameraToCenter * Math.cos(pitchRad);

    const center = this.smoothedCenter ?? targetCenter;
    const canvas = this.map?.getCanvas();
    const canvasHeight = canvas && canvas.clientHeight > 0 ? canvas.clientHeight : DEFAULT_CANVAS_HEIGHT;
    const verticalFov = this.map?.getVerticalFieldOfView?.() ?? DEFAULT_VERTICAL_FOV;
    const zoom = cameraDistanceToZoom(cameraToCenter, center.lat, canvasHeight, verticalFov);

    const sinHeading = Math.sin(this.smoothedHeading);
    const cosHeading = Math.cos(this.smoothedHeading);
    this.state.position.set(
      -sinHeading * Math.max(0, horizontalAhead - lookAhead),
      cameraHeight,
      -cosHeading * Math.max(0, horizontalAhead - lookAhead),
    );
    this.state.targetPosition.set(sinHeading * lookAhead, 0, cosHeading * lookAhead);
    this.state.currentDistance = zoomDistance;
    this.state.targetDistance = this.zoomManager.getTargetZoom();
    this.state.rotation.set(-pitchRad, wrapAngle(-this.smoothedHeading), 0, 'YXZ');

    this.pose = {
      center: { ...center },
      bearing: wrapDegrees(this.smoothedHeading * RAD_TO_DEG),
      pitch: 90 - depression, // MapLibre: 0 top-down, ~82 low chase/horizon
      zoom,
      height: cameraHeight,
      distance: zoomDistance,
    };
    return this.getPose() as CameraPose;
  }

  /** Apply the latest pose to the MapLibre map. */
  applyToMap(map: maplibregl.Map): void {
    if (!this.pose) return;
    map.jumpTo({
      center: [this.pose.center.lng, this.pose.center.lat],
      zoom: this.pose.zoom,
      bearing: this.pose.bearing,
      pitch: this.pose.pitch,
    });
  }

  /**
   * Find the height needed to keep a clear line of sight from the camera to
   * the vehicle. Samples points between the vehicle and the camera position,
   * spaced a few meters apart so narrow buildings are not stepped over.
   * Only rendered features can be queried, so a building the map has not
   * rendered yet (e.g. fully behind the camera) cannot be detected here.
   */
  private findObstacleClearance(
    vehiclePosition: GeoPoint,
    heading: number,
    distance: number,
  ): number {
    const map = this.map;
    if (!map) return this.config.height;
    const layerIds = this.getBuildingLayerIds(map);
    if (!layerIds.length) return this.config.height;

    let maxBuildingHeight = 0;
    const sampleCount = Math.round(clamp(Math.ceil(distance / 8), 4, 32));
    const pad = 0.000012;
    try {
      for (let i = 1; i <= sampleCount; i++) {
        const sample = movePoint(vehiclePosition, heading + Math.PI, (distance * i) / sampleCount);
        const bbox: [[number, number], [number, number]] = [
          [sample.lng - pad, sample.lat - pad],
          [sample.lng + pad, sample.lat + pad],
        ];
        const features = map.queryRenderedFeatures(bbox, { layers: layerIds });
        for (const feature of features) {
          const scaledHeight = this.buildingAdjuster.scaledFeatureHeight(
            feature.properties as Record<string, unknown> | null,
          );
          if (scaledHeight > maxBuildingHeight) maxBuildingHeight = scaledHeight;
        }
      }
    } catch {
      return this.config.height;
    }

    if (maxBuildingHeight <= 0) return this.config.height;
    return Math.min(
      this.config.maxObstacleHeight,
      Math.max(this.config.height, maxBuildingHeight + this.config.obstacleClearance),
    );
  }

  private getBuildingLayerIds(map: maplibregl.Map): string[] {
    try {
      const style = map.getStyle();
      const ids: string[] = [];
      for (const layer of style.layers ?? []) {
        if (layer.type !== 'fill-extrusion') continue;
        const sourceLayer = (layer as { 'source-layer'?: string })['source-layer'];
        if (sourceLayer === 'building' || layer.id.toLowerCase().includes('building')) {
          ids.push(layer.id);
        }
      }
      return ids;
    } catch {
      return [];
    }
  }
}
