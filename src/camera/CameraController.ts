/**
 * CameraController - Third-person chase camera for the driving game.
 *
 * Implements Requirements 3.1 - 3.7:
 * - 3.1 Default distance 25m, height 8m
 * - 3.2 Smoothly follows the vehicle
 * - 3.3 Heading aligned within 2 degrees
 * - 3.4 Damping factor 0.15
 * - 3.5 Look-ahead of 10m
 * - 3.6 Pitch kept between 10 and 20 degrees downward
 * - 3.7 Obstacle avoidance to keep line of sight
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
  pitchAngle: number;
  minPitchAngle: number;
  maxPitchAngle: number;
  maxObstacleHeight: number;
  obstacleClearance: number;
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
  pitch: number;            // degrees downward
  cameraToCenter: number;   // meters from camera to look-at point
  horizontalBehind: number; // meters behind the vehicle
  height: number;           // camera height in meters
}

const DEFAULT_CONFIG: CameraConfig = {
  defaultDistance: 25,
  minDistance: 5,
  maxDistance: 500,
  height: 8,
  lookAheadDistance: 10,
  dampingFactor: 0.15,
  pitchAngle: 15,
  minPitchAngle: 10,
  maxPitchAngle: 20,
  maxObstacleHeight: 48,
  obstacleClearance: 2,
};

const DEFAULT_CANVAS_HEIGHT = 800;
const DEFAULT_VERTICAL_FOV = 36.87;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const OBSTACLE_SAMPLE_INTERVAL = 0.3;
const OBSTACLE_SMOOTHING = 0.05;

/** Highest pitch used when a building blocks the view (normal range is 10-20). */
export const MAX_OBSTACLE_PITCH = 45;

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
  if (!(obstacleHeight > 0) || !(cameraToCenter > 0)) return basePitchDeg;
  const ratio = Math.min(0.92, obstacleHeight / cameraToCenter);
  const required = Math.asin(ratio) * RAD_TO_DEG;
  return Math.min(maxPitchDeg, Math.max(basePitchDeg, required));
}

/**
 * Frame-rate independent damping factor.
 * Requirement 3.4: smoothing factor 0.15 (normalized to 60 FPS).
 */
export function dampingAlpha(dampingFactor: number, deltaTime: number): number {
  const clampedFactor = Math.max(0, Math.min(1, dampingFactor));
  return 1 - Math.pow(1 - clampedFactor, Math.max(0, deltaTime) * 60);
}

/** Convert a horizontal field of view (degrees) to MapLibre's vertical field of view. */
export function horizontalToVerticalFov(horizontalFovDeg: number, aspect: number): number {
  const safeAspect = aspect > 0 ? aspect : 1;
  const halfHorizontal = (horizontalFovDeg * DEG_TO_RAD) / 2;
  return (2 * Math.atan(Math.tan(halfHorizontal) / safeAspect)) * RAD_TO_DEG;
}

/** Convert a vertical field of view (degrees) to a horizontal field of view. */
export function verticalToHorizontalFov(verticalFovDeg: number, aspect: number): number {
  const safeAspect = aspect > 0 ? aspect : 1;
  const halfVertical = (verticalFovDeg * DEG_TO_RAD) / 2;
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
  const safeDistance = Math.max(0.5, distanceMeters);
  const fovRad = Math.max(1, verticalFovDeg) * DEG_TO_RAD;
  const cameraToCenterPx = (0.5 * Math.max(1, canvasHeightPx)) / Math.tan(fovRad / 2);
  const metersAtZoom0 = metersPerPixelAtZoom0(lat);
  return Math.log2((cameraToCenterPx * metersAtZoom0) / safeDistance);
}

/**
 * Compute the chase camera geometry for a given zoom distance.
 *
 * The camera sits behind the vehicle and looks at a point ahead of it.
 * Pitch is always kept inside [minPitchDeg, maxPitchDeg].
 * When `minHeight` forces the camera higher (obstacle avoidance), the camera
 * moves further back instead of exceeding the maximum pitch.
 */
export function computeChaseGeometry(
  distance: number,
  height: number,
  lookAhead: number,
  minPitchDeg: number,
  maxPitchDeg: number,
  minHeight = 0,
): ChaseGeometry {
  let separation = Math.max(0.5, distance + lookAhead);
  let cameraHeight = Math.max(height, minHeight);
  const rawPitch = Math.atan2(cameraHeight, separation) * RAD_TO_DEG;
  let pitch: number;

  if (rawPitch < minPitchDeg) {
    pitch = minPitchDeg;
    cameraHeight = separation * Math.tan(pitch * DEG_TO_RAD);
  } else if (rawPitch > maxPitchDeg) {
    pitch = maxPitchDeg;
    if (minHeight > height) {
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
    cameraToCenter: separation / Math.cos(pitchRad),
    horizontalBehind: Math.max(0, separation - lookAhead),
    height: cameraHeight,
  };
}

export class CameraController {
  config: CameraConfig;
  state: CameraState;

  private readonly zoomManager: ZoomManager;
  private map?: maplibregl.Map;
  private readonly buildingAdjuster: BuildingScaleAdjuster;

  private smoothedHeading = 0;
  private lastVehicleHeading = 0;
  private smoothedCenter: GeoPoint | null = null;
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
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.map = map;
    this.buildingAdjuster = new BuildingScaleAdjuster();
    this.smoothedObstacleHeight = this.config.height;
    this.targetObstacleHeight = this.config.height;
    this.zoomManager.setZoom(this.config.defaultDistance);
    this.state = {
      position: new THREE.Vector3(),
      targetPosition: new THREE.Vector3(),
      currentDistance: this.config.defaultDistance,
      targetDistance: this.config.defaultDistance,
      rotation: new THREE.Euler(),
    };
  }

  setMap(map: maplibregl.Map): void {
    this.map = map;
  }

  /** Reset smoothing state, for example after a restart. */
  reset(vehiclePosition?: GeoPoint, vehicleHeading = 0): void {
    this.smoothedHeading = vehicleHeading;
    this.lastVehicleHeading = vehicleHeading;
    this.smoothedCenter = vehiclePosition ? { ...vehiclePosition } : null;
    this.lastTargetCenter = null;
    this.smoothedObstacleHeight = this.config.height;
    this.targetObstacleHeight = this.config.height;
    this.obstacleTimer = 0;
    this.pose = null;
  }

  /** Adjust zoom distance by a delta in meters (used by wheel and keyboard zoom). */
  handleZoom(delta: number): void {
    this.zoomManager.adjustZoom(delta);
  }

  /** Get the latest computed camera pose. */
  getPose(): CameraPose | null {
    return this.pose;
  }

  /**
   * Update the chase camera for the current vehicle state.
   */
  update(vehiclePosition: GeoPoint, vehicleHeading: number, deltaTime: number): CameraPose {
    const dt = Math.max(0, deltaTime);
    const alpha = dt > 0 ? dampingAlpha(this.config.dampingFactor, dt) : 0;

    // Heading follow with target-velocity feed-forward so the camera stays
    // aligned with the vehicle (Requirement 3.3) while remaining smooth.
    const deltaHeading = wrapAngle(vehicleHeading - this.lastVehicleHeading);
    this.lastVehicleHeading = vehicleHeading;
    if (dt > 0) {
      const diff = wrapAngle(vehicleHeading - this.smoothedHeading);
      this.smoothedHeading = wrapAngle(this.smoothedHeading + diff * alpha + deltaHeading);
    }

    // Look-ahead center with the same damped feed-forward follow.
    const targetCenter = movePoint(
      vehiclePosition,
      this.smoothedHeading,
      this.config.lookAheadDistance,
    );
    if (!this.smoothedCenter || !this.lastTargetCenter) {
      this.smoothedCenter = { ...targetCenter };
      this.lastTargetCenter = { ...targetCenter };
    } else if (dt > 0) {
      const centerDeltaLng = targetCenter.lng - this.lastTargetCenter.lng;
      const centerDeltaLat = targetCenter.lat - this.lastTargetCenter.lat;
      this.smoothedCenter = {
        lng: this.smoothedCenter.lng + (targetCenter.lng - this.smoothedCenter.lng) * alpha + centerDeltaLng,
        lat: this.smoothedCenter.lat + (targetCenter.lat - this.smoothedCenter.lat) * alpha + centerDeltaLat,
      };
      this.lastTargetCenter = { ...targetCenter };
    }

    // Obstacle avoidance (Requirement 3.7): sampled a few times per second.
    // It only changes the pitch. The camera distance (and so the zoom) stays
    // under the driver's control, which stops the zoom from pumping in and out
    // when buildings pass behind the vehicle.
    const zoomDistance = this.zoomManager.getCurrentZoom();
    if (this.map && dt > 0) {
      this.obstacleTimer -= dt;
      if (this.obstacleTimer <= 0) {
        this.obstacleTimer = OBSTACLE_SAMPLE_INTERVAL;
        this.targetObstacleHeight = this.findObstacleClearance(
          vehiclePosition,
          this.smoothedHeading,
          zoomDistance,
        );
      }
      const obstacleAlpha = dampingAlpha(OBSTACLE_SMOOTHING, dt);
      this.smoothedObstacleHeight += (this.targetObstacleHeight - this.smoothedObstacleHeight) * obstacleAlpha;
    } else if (!this.map) {
      this.smoothedObstacleHeight = this.config.height;
    }

    const lookAhead = this.config.lookAheadDistance;
    const baseGeometry = computeChaseGeometry(
      zoomDistance,
      this.config.height,
      lookAhead,
      this.config.minPitchAngle,
      this.config.maxPitchAngle,
    );

    let pitch = baseGeometry.pitch;
    if (this.smoothedObstacleHeight > this.config.height + 0.5) {
      pitch = obstaclePitch(pitch, baseGeometry.cameraToCenter, this.smoothedObstacleHeight);
    }
    const pitchRad = pitch * DEG_TO_RAD;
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
      center,
      bearing: wrapDegrees(this.smoothedHeading * RAD_TO_DEG),
      pitch,
      zoom,
      height: cameraHeight,
      distance: zoomDistance,
    };
    return this.pose;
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
   * the vehicle. Samples points between the vehicle and the camera position.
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
    const fractions = [0.25, 0.5, 0.75, 1];
    const pad = 0.000012;
    try {
      for (const fraction of fractions) {
        const sample = movePoint(vehiclePosition, heading + Math.PI, distance * fraction);
        const bbox: [[number, number], [number, number]] = [
          [sample.lng - pad, sample.lat - pad],
          [sample.lng + pad, sample.lat + pad],
        ];
        const features = map.queryRenderedFeatures(bbox, { layers: layerIds });
        for (const feature of features) {
          const props = feature.properties as Record<string, unknown> | null;
          const rawHeight = Number(props?.render_height ?? props?.height ?? props?.building_height ?? 0);
          if (!Number.isFinite(rawHeight) || rawHeight <= 0) continue;
          const scaledHeight = this.buildingAdjuster.scaleHeight(rawHeight);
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
