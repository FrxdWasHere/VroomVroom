/**
 * CameraController — locked low chase camera.
 *
 * Ground-up design, built around one framing and three rules.
 *
 * The framing (drive mode, as configured by the app): the camera sits
 * 11m behind the vehicle and 3.6m above the road, looking at a point
 * 14m ahead of the vehicle. That is a depression of atan(3.6 / 25) =
 * 8.2 degrees below horizontal, i.e. MapLibre pitch 81.8 (MapLibre
 * pitch 0 is top-down, ~80 is near-horizon — passing the depression
 * angle itself as pitch was the old top-down bug).
 *
 * The rules:
 * 1. The cursor never affects the POV. This controller has no pointer,
 *    wheel or keyboard input of its own, and in drive mode it pins the
 *    ZoomManager range to a single distance, so no zoom path — wheel,
 *    pinch, programmatic — can move the camera in or out.
 * 2. A/D never swing the camera. Steering keys only turn the vehicle
 *    (handled outside this module); the bearing follows the vehicle
 *    heading and nothing else — not the steering input, not the
 *    direction of travel. Holding A/D at a standstill, where the
 *    heading does not change, leaves the bearing bit-for-bit still.
 * 3. Obstacles may change pitch only. When enabled, building avoidance
 *    pitches the camera up at a fixed camera-to-center distance: the
 *    distance, bearing, center and zoom geometry are untouched, and
 *    the pitch settles back as soon as the line of sight clears. The
 *    app runs with avoidance off, so the drive framing never deviates.
 *
 * Follow motion is a critically damped spring (zeta = 1) on heading
 * and on the look-ahead center, integrated analytically, with a
 * low-passed target-velocity feed-forward. Critical damping gives the
 * fastest settle with no overshoot or oscillation; the feed-forward
 * removes the steady-state lag a plain spring would carry through a
 * turn, keeping the bearing within 2 degrees of the heading. A heading
 * snap (road re-snap, teleport) is smoothed, never copied or overshot.
 *
 * Speed FOV is deliberately subtle: inferred vehicle speed widens the
 * vertical field of view by at most +3.5 degrees, spring-smoothed,
 * while the MapLibre zoom is recomputed for the wider FOV so the
 * camera distance, height and pitch stay exactly locked. At a
 * standstill the offset returns to zero and the base FOV — owned by
 * the app, which sets it for the 60-75 degree horizontal chase FOV —
 * is restored exactly.
 */

import * as THREE from 'three';
import type maplibregl from 'maplibre-gl';
import { ZoomManager } from './ZoomManager';
import { BuildingScaleAdjuster } from '../environment/BuildingScaleAdjuster';
import {
  clampLatitude,
  longitudeDelta,
  metersBetween,
  metersPerPixelAtZoom0,
  movePoint,
  normalizeLongitude,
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
   * Nominal depression angle (degrees below horizontal). The actual
   * depression derives from height / (distance + look-ahead):
   * atan(3.6 / 25) = 8.2 degrees by default, i.e. MapLibre pitch 81.8.
   */
  pitchAngle: number;
  minPitchAngle: number;
  maxPitchAngle: number;
  maxObstacleHeight: number;
  obstacleClearance: number;
  /**
   * When false the framing is fully locked: pitch/height never deviate
   * for buildings either. The game runs locked; the default stays true
   * for the standalone controller behavior.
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
  pitch: number; // depression, degrees below horizontal
  mapPitch: number; // MapLibre pitch = 90 - depression (0 = top-down)
  cameraToCenter: number; // meters from camera to look-at point
  horizontalBehind: number; // meters behind the vehicle
  height: number; // camera height in meters
}

/** Highest depression used when a building blocks the view (normal 6-18). */
export const MAX_OBSTACLE_PITCH = 45;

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
const METERS_PER_DEGREE_LAT = 111_320;

/** Longest frame step the springs integrate; longer pauses are clamped. */
const MAX_DELTA_TIME = 0.1;
/** Time constant of the target-velocity estimator (seconds). */
const VELOCITY_ESTIMATE_TAU = 0.04;
/** Caps on measured target rates fed to the springs (snap protection). */
const MAX_HEADING_RATE = 2.5; // rad/s
const MAX_CENTER_SPEED = 45; // m/s
/** Re-anchor the local tangent plane beyond this offset (meters). */
const REANCHOR_DISTANCE = 5_000;

/** Building sampling cadence and pitch spring stiffness. */
const OBSTACLE_SAMPLE_INTERVAL = 0.3;
const OBSTACLE_OMEGA = 4.5;

/** Speed FOV: at most this many extra vertical degrees, reached by
 *  SPEED_FOV_FULL_SPEED, eased in with a smoothstep and a soft spring. */
const MAX_SPEED_FOV_DEG = 3.5;
const SPEED_FOV_FULL_SPEED = 28; // m/s (~100 km/h)
const SPEED_ESTIMATE_OMEGA = 2.5;
const SPEED_FOV_OMEGA = 2.2;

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
    dampingFactor: clamp(finiteOr(merged.dampingFactor, DEFAULT_CONFIG.dampingFactor), 0, 1),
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
 * Pitch needed to lift the camera over an obstacle without changing
 * the camera-to-center distance (and therefore without changing the
 * zoom geometry). Never below the base pitch, never above the cap.
 */
export function obstaclePitch(
  basePitchDeg: number,
  cameraToCenter: number,
  obstacleHeight: number,
  maxPitchDeg: number = MAX_OBSTACLE_PITCH,
): number {
  const base = finiteOr(basePitchDeg, DEFAULT_CONFIG.pitchAngle);
  if (!(obstacleHeight > 0) || !(cameraToCenter > 0)) return base;
  const cap = Math.max(base, finiteOr(maxPitchDeg, MAX_OBSTACLE_PITCH));
  const required = Math.asin(Math.min(0.92, obstacleHeight / cameraToCenter)) * RAD_TO_DEG;
  return clamp(Math.max(base, required), base, cap);
}

/**
 * Frame-rate independent damping factor: the fraction of the remaining
 * gap closed in `deltaTime` seconds, normalized so that at 60 FPS it
 * equals `dampingFactor` (0.15 by default).
 */
export function dampingAlpha(dampingFactor: number, deltaTime: number): number {
  if (!Number.isFinite(deltaTime) || deltaTime <= 0) return 0;
  const factor = clamp(finiteOr(dampingFactor, 0), 0, 1);
  return 1 - Math.pow(1 - factor, deltaTime * 60);
}

/** Convert a horizontal field of view (degrees) to a vertical one. */
export function horizontalToVerticalFov(horizontalFovDeg: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const halfHorizontal = (clamp(finiteOr(horizontalFovDeg, 0), -179, 179) * DEG_TO_RAD) / 2;
  return 2 * Math.atan(Math.tan(halfHorizontal) / safeAspect) * RAD_TO_DEG;
}

/** Convert a vertical field of view (degrees) to a horizontal one. */
export function verticalToHorizontalFov(verticalFovDeg: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const halfVertical = (clamp(finiteOr(verticalFovDeg, 0), -179, 179) * DEG_TO_RAD) / 2;
  return 2 * Math.atan(Math.tan(halfVertical) * safeAspect) * RAD_TO_DEG;
}

/**
 * Convert a camera-to-center distance in meters into a MapLibre zoom
 * level, using the same projection constants as MapLibre GL JS
 * (512px world at zoom 0, camera-to-center pixels from canvas height
 * and vertical FOV).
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
  const canvasHeight =
    Number.isFinite(canvasHeightPx) && canvasHeightPx > 0
      ? canvasHeightPx
      : DEFAULT_CANVAS_HEIGHT;
  const cameraToCenterPx = 0.5 * canvasHeight / Math.tan(fovRad / 2);
  return Math.log2((cameraToCenterPx * metersPerPixelAtZoom0(safeLat)) / safeDistance);
}

/**
 * Chase geometry for a given distance behind the vehicle.
 *
 * The camera looks at a point `lookAhead` meters ahead of the vehicle,
 * so the horizontal camera-to-center separation is distance + lookAhead
 * and the depression is atan(height / separation), clamped into
 * [minPitchDeg, maxPitchDeg]. When the clamp bites at the top end,
 * either the camera lowers (very close zoom) or — when `minHeight`
 * forces it higher for an obstacle — it moves further back so the
 * pitch stays legal. The controller itself does not use `minHeight`:
 * obstacle avoidance there pitches up at fixed distance instead.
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
      separation = cameraHeight / Math.tan(pitch * DEG_TO_RAD);
    } else {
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

/** A scalar critically damped spring state. */
interface SpringState {
  value: number;
  velocity: number;
}

/**
 * Advance a critically damped spring by `dt` toward a target that ends
 * the frame at `target` moving at `targetVelocity` (feed-forward).
 * Analytic step, exact for constant target velocity, stable at any dt:
 * the error e = value - target obeys e'' + 2*omega*e' + omega^2*e = 0.
 * With `noOvershoot`, crossing the target lands exactly on it (used
 * where exceeding the target is worse than a velocity discontinuity:
 * obstacle height, FOV offset).
 */
function stepSpring(
  state: SpringState,
  target: number,
  targetVelocity: number,
  omega: number,
  dt: number,
  noOvershoot = false,
): void {
  if (dt <= 0) return;
  if (omega <= 0) {
    state.velocity = 0;
    return;
  }
  if (!Number.isFinite(omega)) {
    state.value = target;
    state.velocity = targetVelocity;
    return;
  }
  // Error at the start of the frame: the target was one frame of its
  // own motion behind where it ends the frame.
  const error = state.value - (target - targetVelocity * dt);
  const errorVelocity = state.velocity - targetVelocity;
  const coeff = errorVelocity + omega * error;
  const decay = Math.exp(-omega * dt);
  const nextError = (error + coeff * dt) * decay;
  const nextErrorVelocity = (errorVelocity - omega * coeff * dt) * decay;

  if (noOvershoot && error !== 0 && Math.sign(nextError) !== Math.sign(error)) {
    state.value = target;
    state.velocity = targetVelocity;
    return;
  }
  state.value = target + nextError;
  state.velocity = targetVelocity + nextErrorVelocity;
}

/**
 * Spring stiffness from the configured damping factor. An exponential
 * follow with factor 0.15 at 60 FPS has rate lambda = -60*ln(0.85);
 * a critically damped spring with omega = 2*lambda has the same mean
 * lag, but starts and stops with zero velocity discontinuity and can
 * never overshoot. dampingFactor 0 freezes the follow, 1 snaps.
 */
function followOmega(dampingFactor: number): number {
  if (dampingFactor <= 0) return 0;
  if (dampingFactor >= 1) return Number.POSITIVE_INFINITY;
  return clamp(-2 * 60 * Math.log(1 - dampingFactor), 0, 60);
}

export class CameraController {
  config: CameraConfig;
  state: CameraState;

  private readonly zoomManager: ZoomManager;
  private map?: maplibregl.Map;
  private readonly buildingAdjuster = new BuildingScaleAdjuster();
  private readonly omega: number;

  private initialized = false;

  // Heading spring (unwrapped radians, so the +/-PI seam never snaps).
  private heading: SpringState = { value: 0, velocity: 0 };
  private headingTarget = 0; // unwrapped
  private headingTargetVelocity = 0; // estimated, rad/s
  private lastVehicleHeading = 0; // wrapped, as reported

  // Look-ahead center spring, in local tangent-plane meters around an
  // anchor (east/north), so longitude wrap and latitude scale never
  // distort the follow.
  private anchor: GeoPoint | null = null;
  private centerEast: SpringState = { value: 0, velocity: 0 };
  private centerNorth: SpringState = { value: 0, velocity: 0 };
  private centerTargetVelocity = { east: 0, north: 0 }; // estimated, m/s
  private lastTargetCenter: GeoPoint | null = null;

  // Obstacle pitch state.
  private obstacleHeight: SpringState;
  private targetObstacleHeight: number;
  private obstacleTimer = 0;

  // Speed FOV state.
  private lastVehiclePosition: GeoPoint | null = null;
  private speedEstimate: SpringState = { value: 0, velocity: 0 };
  private fovOffset: SpringState = { value: 0, velocity: 0 };
  private baseVerticalFov = DEFAULT_VERTICAL_FOV;
  private effectiveVerticalFov = DEFAULT_VERTICAL_FOV;
  private lastAppliedFov: number | null = null;
  private lastCameraToCenter = 0;

  private pose: CameraPose | null = null;

  constructor(
    zoomManager: ZoomManager,
    config: Partial<CameraConfig> = {},
    map?: maplibregl.Map,
  ) {
    this.zoomManager = zoomManager;
    this.config = sanitizeConfig(config);
    this.map = map;
    this.omega = followOmega(this.config.dampingFactor);
    this.obstacleHeight = { value: this.config.height, velocity: 0 };
    this.targetObstacleHeight = this.config.height;
    // The camera's distance range owns the zoom range, so no scroll or
    // pinch can bypass it. In drive mode min = max = default = 11m,
    // which is what locks the POV distance outright.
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
    // Capture the new map's base FOV on the next update/apply, and
    // sample obstacles promptly rather than on the old map's cadence.
    this.lastAppliedFov = null;
    this.obstacleTimer = 0;
  }

  /**
   * Reset all smoothing state, e.g. after a restart. With a vehicle
   * position the springs start aligned to it (look-ahead center already
   * framing the road ahead, even for a dt = 0 update); without one, the
   * next update aligns instead of swinging from a stale heading.
   */
  reset(vehiclePosition?: GeoPoint, vehicleHeading = 0): void {
    const heading = Number.isFinite(vehicleHeading) ? wrapAngle(vehicleHeading) : 0;
    const position =
      vehiclePosition &&
      Number.isFinite(vehiclePosition.lng) &&
      Number.isFinite(vehiclePosition.lat)
        ? { lng: vehiclePosition.lng, lat: vehiclePosition.lat }
        : null;

    this.heading = { value: heading, velocity: 0 };
    this.headingTarget = heading;
    this.headingTargetVelocity = 0;
    this.lastVehicleHeading = heading;

    this.anchor = position ? { ...position } : null;
    const lookAhead = this.config.lookAheadDistance;
    this.centerEast = { value: Math.sin(heading) * lookAhead, velocity: 0 };
    this.centerNorth = { value: Math.cos(heading) * lookAhead, velocity: 0 };
    this.centerTargetVelocity = { east: 0, north: 0 };
    this.lastTargetCenter = position
      ? movePoint(position, heading, lookAhead)
      : null;
    this.initialized = position !== null;

    this.obstacleHeight = { value: this.config.height, velocity: 0 };
    this.targetObstacleHeight = this.config.height;
    this.obstacleTimer = 0;

    this.lastVehiclePosition = position ? { ...position } : null;
    this.speedEstimate = { value: 0, velocity: 0 };
    this.fovOffset = { value: 0, velocity: 0 };
    this.effectiveVerticalFov = this.baseVerticalFov;
    this.pose = null;

    const behind = this.config.defaultDistance;
    this.state.position.set(
      -Math.sin(heading) * behind,
      this.config.height,
      -Math.cos(heading) * behind,
    );
    this.state.targetPosition.set(
      Math.sin(heading) * lookAhead,
      0,
      Math.cos(heading) * lookAhead,
    );
    this.state.currentDistance = this.zoomManager.getCurrentZoom();
    this.state.targetDistance = this.zoomManager.getTargetZoom();
    this.state.rotation.set(-this.config.pitchAngle * DEG_TO_RAD, wrapAngle(-heading), 0, 'YXZ');
  }

  /** Adjust zoom distance by a delta in meters (programmatic only; the
   *  drive-mode range pin makes this a no-op there). */
  handleZoom(delta: number): void {
    this.zoomManager.adjustZoom(delta);
  }

  /** The latest computed camera pose (a copy; mutating it is harmless). */
  getPose(): CameraPose | null {
    return this.pose ? { ...this.pose, center: { ...this.pose.center } } : null;
  }

  /**
   * Update the chase camera for the current vehicle state and return
   * the pose. The bearing follows the vehicle heading only — never a
   * steering key, never the direction of travel — so A/D cannot rotate
   * the camera directly; they rotate it only by turning the vehicle.
   */
  update(vehiclePosition: GeoPoint, vehicleHeading: number, deltaTime: number): CameraPose {
    if (
      !Number.isFinite(vehiclePosition?.lng) ||
      !Number.isFinite(vehiclePosition?.lat) ||
      !Number.isFinite(vehicleHeading)
    ) {
      // Never let a bad frame poison the spring state with NaN.
      if (this.pose) return this.getPose() as CameraPose;
      throw new RangeError('CameraController.update requires a finite position and heading');
    }
    const heading = wrapAngle(vehicleHeading);
    const dt = Number.isFinite(deltaTime) ? clamp(deltaTime, 0, MAX_DELTA_TIME) : 0;
    const lookAhead = this.config.lookAheadDistance;
    // Look-ahead center target: ahead of the vehicle along its own
    // heading, independent of where the camera currently points.
    const targetCenter = movePoint(vehiclePosition, heading, lookAhead);

    if (!this.initialized || !this.anchor) {
      // First frame (or first after a bare reset): start aligned
      // instead of damping in from an arbitrary heading/position.
      this.anchor = { ...vehiclePosition };
      this.heading = { value: heading, velocity: 0 };
      this.headingTarget = heading;
      this.headingTargetVelocity = 0;
      this.lastVehicleHeading = heading;
      const local = this.toLocal(targetCenter);
      this.centerEast = { value: local.east, velocity: 0 };
      this.centerNorth = { value: local.north, velocity: 0 };
      this.centerTargetVelocity = { east: 0, north: 0 };
      this.lastTargetCenter = { ...targetCenter };
      this.lastVehiclePosition = { ...vehiclePosition };
      this.initialized = true;
    } else if (dt > 0) {
      this.stepHeading(heading, dt);
      this.stepCenter(vehiclePosition, targetCenter, dt);
      this.stepSpeedFov(vehiclePosition, dt);
      this.lastVehiclePosition = { ...vehiclePosition };
    }

    // Zoom distance is the driver's alone: obstacle avoidance below
    // only changes pitch, at a fixed camera-to-center distance.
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

    const depression = this.stepObstaclePitch(
      vehiclePosition,
      baseGeometry.horizontalBehind,
      baseGeometry.cameraToCenter,
      baseGeometry.pitch,
      dt,
    );
    const pitchRad = depression * DEG_TO_RAD;
    const cameraToCenter = baseGeometry.cameraToCenter;
    this.lastCameraToCenter = cameraToCenter;
    const cameraHeight = cameraToCenter * Math.sin(pitchRad);
    const horizontalAhead = cameraToCenter * Math.cos(pitchRad);
    const behindVehicle = Math.max(0, horizontalAhead - lookAhead);

    const center = this.centerGeo();
    const canvasHeight = this.canvasHeight(this.map);
    const verticalFov = this.refreshEffectiveFov(this.map);
    const zoom = cameraDistanceToZoom(cameraToCenter, center.lat, canvasHeight, verticalFov);

    const sinHeading = Math.sin(this.heading.value);
    const cosHeading = Math.cos(this.heading.value);
    this.state.position.set(-sinHeading * behindVehicle, cameraHeight, -cosHeading * behindVehicle);
    this.state.targetPosition.set(sinHeading * lookAhead, 0, cosHeading * lookAhead);
    this.state.currentDistance = zoomDistance;
    this.state.targetDistance = this.zoomManager.getTargetZoom();
    this.state.rotation.set(-pitchRad, wrapAngle(-this.heading.value), 0, 'YXZ');

    this.pose = {
      center,
      bearing: wrapDegrees(this.heading.value * RAD_TO_DEG),
      pitch: 90 - depression, // MapLibre: 0 top-down, ~81.8 low chase
      zoom,
      height: cameraHeight,
      distance: zoomDistance,
    };
    return this.getPose() as CameraPose;
  }

  /**
   * Apply the latest pose to a MapLibre map, including the speed-FOV
   * offset on top of the app-owned base FOV. The zoom in the pose was
   * computed for that effective FOV, so the framing distance is exact.
   */
  applyToMap(map: maplibregl.Map): void {
    if (!this.pose) return;
    const verticalFov = this.refreshEffectiveFov(map);
    if (typeof map.setVerticalFieldOfView === 'function') {
      try {
        map.setVerticalFieldOfView(verticalFov);
        this.lastAppliedFov = verticalFov;
      } catch {
        // A map that rejects FOV changes still gets the pose; the zoom
        // was computed for the FOV it reported, so framing holds.
      }
    }
    // If the base FOV changed since update() (resize, mode switch),
    // the zoom must be recomputed for the FOV actually in effect.
    this.pose.zoom = cameraDistanceToZoom(
      this.lastCameraToCenter,
      this.pose.center.lat,
      this.canvasHeight(map),
      verticalFov,
    );
    map.jumpTo({
      center: [this.pose.center.lng, this.pose.center.lat],
      zoom: this.pose.zoom,
      bearing: this.pose.bearing,
      pitch: this.pose.pitch,
    });
  }

  // --- follow springs -------------------------------------------------

  private stepHeading(heading: number, dt: number): void {
    const delta = wrapAngle(heading - this.lastVehicleHeading);
    this.lastVehicleHeading = heading;
    this.headingTarget += delta;
    // Low-passed, capped target rate: real turns feed forward cleanly,
    // a one-frame heading snap cannot inject a velocity spike.
    const measuredRate = clamp(delta / dt, -MAX_HEADING_RATE, MAX_HEADING_RATE);
    const alpha = 1 - Math.exp(-dt / VELOCITY_ESTIMATE_TAU);
    this.headingTargetVelocity += (measuredRate - this.headingTargetVelocity) * alpha;
    stepSpring(this.heading, this.headingTarget, this.headingTargetVelocity, this.omega, dt);
  }

  private stepCenter(vehiclePosition: GeoPoint, targetCenter: GeoPoint, dt: number): void {
    this.maybeReanchor(vehiclePosition);
    const target = this.toLocal(targetCenter);
    const lastTarget = this.lastTargetCenter
      ? this.toLocal(this.lastTargetCenter)
      : target;

    let measuredEast = (target.east - lastTarget.east) / dt;
    let measuredNorth = (target.north - lastTarget.north) / dt;
    const measuredSpeed = Math.hypot(measuredEast, measuredNorth);
    if (measuredSpeed > MAX_CENTER_SPEED) {
      const scale = MAX_CENTER_SPEED / measuredSpeed;
      measuredEast *= scale;
      measuredNorth *= scale;
    }
    const alpha = 1 - Math.exp(-dt / VELOCITY_ESTIMATE_TAU);
    this.centerTargetVelocity.east += (measuredEast - this.centerTargetVelocity.east) * alpha;
    this.centerTargetVelocity.north +=
      (measuredNorth - this.centerTargetVelocity.north) * alpha;

    stepSpring(this.centerEast, target.east, this.centerTargetVelocity.east, this.omega, dt);
    stepSpring(this.centerNorth, target.north, this.centerTargetVelocity.north, this.omega, dt);
    this.lastTargetCenter = { ...targetCenter };
  }

  private stepSpeedFov(vehiclePosition: GeoPoint, dt: number): void {
    const last = this.lastVehiclePosition;
    const measuredSpeed = last
      ? Math.min(MAX_CENTER_SPEED, metersBetween(last, vehiclePosition) / dt)
      : 0;
    stepSpring(this.speedEstimate, measuredSpeed, 0, SPEED_ESTIMATE_OMEGA, dt, true);
    if (this.speedEstimate.value < 0) this.speedEstimate.value = 0;

    const normalized = clamp(this.speedEstimate.value / SPEED_FOV_FULL_SPEED, 0, 1);
    const smoothstep = normalized * normalized * (3 - 2 * normalized);
    stepSpring(
      this.fovOffset,
      MAX_SPEED_FOV_DEG * smoothstep,
      0,
      SPEED_FOV_OMEGA,
      dt,
      true,
    );
    // Settle exactly back to the base FOV at a standstill so the
    // locked framing (and its zoom) is bit-for-bit the parked one.
    if (measuredSpeed === 0 && Math.abs(this.fovOffset.value) < 0.001) {
      this.fovOffset = { value: 0, velocity: 0 };
      this.speedEstimate = { value: 0, velocity: 0 };
    }
  }

  // --- obstacle pitch (pitch only, never distance/bearing/center) -----

  private stepObstaclePitch(
    vehiclePosition: GeoPoint,
    horizontalBehind: number,
    cameraToCenter: number,
    baseDepression: number,
    dt: number,
  ): number {
    if (!this.map || !this.config.obstacleAvoidance) {
      this.obstacleHeight = { value: this.config.height, velocity: 0 };
      this.targetObstacleHeight = this.config.height;
      return baseDepression;
    }
    if (dt > 0) {
      this.obstacleTimer -= dt;
      if (this.obstacleTimer <= 0) {
        this.obstacleTimer = OBSTACLE_SAMPLE_INTERVAL;
        this.targetObstacleHeight = this.findObstacleClearance(
          vehiclePosition,
          horizontalBehind,
        );
      }
      stepSpring(this.obstacleHeight, this.targetObstacleHeight, 0, OBSTACLE_OMEGA, dt, true);
    }
    if (this.obstacleHeight.value <= this.config.height + 0.5) return baseDepression;
    return obstaclePitch(baseDepression, cameraToCenter, this.obstacleHeight.value);
  }

  /**
   * Height needed to keep a clear line of sight from camera to vehicle,
   * sampling the ground line behind the vehicle a few meters apart so
   * narrow buildings are not stepped over. Only rendered features can
   * be queried, so a building the map has not rendered yet cannot be
   * detected here. Any map failure means "no obstacle", never a crash.
   */
  private findObstacleClearance(vehiclePosition: GeoPoint, distance: number): number {
    const map = this.map;
    if (!map) return this.config.height;
    const layerIds = this.buildingLayerIds(map);
    if (!layerIds.length) return this.config.height;

    const sampleCount = Math.round(clamp(Math.ceil(distance / 8), 4, 32));
    const padLat = 1.5 / METERS_PER_DEGREE_LAT;
    const padLng = padLat / Math.max(0.1, Math.cos(vehiclePosition.lat * DEG_TO_RAD));
    let maxBuildingHeight = 0;
    try {
      for (let i = 1; i <= sampleCount; i++) {
        const sample = movePoint(
          vehiclePosition,
          this.heading.value + Math.PI,
          (distance * i) / sampleCount,
        );
        const bbox: [[number, number], [number, number]] = [
          [sample.lng - padLng, sample.lat - padLat],
          [sample.lng + padLng, sample.lat + padLat],
        ];
        const features = map.queryRenderedFeatures(bbox, { layers: layerIds });
        for (const feature of features) {
          const scaled = this.buildingAdjuster.scaledFeatureHeight(
            feature.properties as Record<string, unknown> | null,
          );
          if (scaled > maxBuildingHeight) maxBuildingHeight = scaled;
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

  private buildingLayerIds(map: maplibregl.Map): string[] {
    try {
      const ids: string[] = [];
      for (const layer of map.getStyle()?.layers ?? []) {
        if (layer.type !== 'fill-extrusion') continue;
        const sourceLayer = (layer as { 'source-layer'?: string })['source-layer'] ?? '';
        if (
          sourceLayer.toLowerCase().includes('building') ||
          layer.id.toLowerCase().includes('building')
        ) {
          ids.push(layer.id);
        }
      }
      return ids;
    } catch {
      return [];
    }
  }

  // --- local tangent plane ---------------------------------------------

  private toLocal(point: GeoPoint): { east: number; north: number } {
    const anchor = this.anchor ?? point;
    const lngScale =
      METERS_PER_DEGREE_LAT * Math.cos(clampLatitude(anchor.lat) * DEG_TO_RAD);
    return {
      east: longitudeDelta(anchor.lng, point.lng) * lngScale,
      north: (point.lat - anchor.lat) * METERS_PER_DEGREE_LAT,
    };
  }

  private centerGeo(): GeoPoint {
    const anchor = this.anchor ?? { lng: 0, lat: 0 };
    const lngScale =
      METERS_PER_DEGREE_LAT *
      Math.max(0.05, Math.cos(clampLatitude(anchor.lat) * DEG_TO_RAD));
    return {
      lng: normalizeLongitude(anchor.lng + this.centerEast.value / lngScale),
      lat: clampLatitude(anchor.lat + this.centerNorth.value / METERS_PER_DEGREE_LAT),
    };
  }

  /** Keep the tangent plane local on long drives: shift the anchor to
   *  the vehicle, carrying the spring state across unchanged. */
  private maybeReanchor(vehiclePosition: GeoPoint): void {
    if (!this.anchor) {
      this.anchor = { ...vehiclePosition };
      return;
    }
    const offset = this.toLocal(vehiclePosition);
    if (Math.hypot(offset.east, offset.north) <= REANCHOR_DISTANCE) return;
    const center = this.centerGeo();
    this.anchor = { ...vehiclePosition };
    const local = this.toLocal(center);
    this.centerEast.value = local.east;
    this.centerNorth.value = local.north;
  }

  // --- FOV bookkeeping ---------------------------------------------------

  private canvasHeight(map?: maplibregl.Map): number {
    const height = map?.getCanvas?.()?.clientHeight;
    return Number.isFinite(height) && (height as number) > 0
      ? (height as number)
      : DEFAULT_CANVAS_HEIGHT;
  }

  /**
   * Effective vertical FOV = app-owned base + speed offset. The base is
   * captured from the map whenever it differs from the last value this
   * controller applied, which is how an external base change (resize,
   * drive/overhead switch) is picked up without fighting the app.
   */
  private refreshEffectiveFov(map?: maplibregl.Map): number {
    const reported = map?.getVerticalFieldOfView?.();
    if (Number.isFinite(reported) && (reported as number) > 0) {
      const read = clamp(reported as number, 1, 179);
      if (this.lastAppliedFov === null || Math.abs(read - this.lastAppliedFov) > 0.01) {
        this.baseVerticalFov = read;
      }
    }
    this.effectiveVerticalFov = clamp(
      this.baseVerticalFov + this.fovOffset.value,
      1,
      179,
    );
    return this.effectiveVerticalFov;
  }
}
