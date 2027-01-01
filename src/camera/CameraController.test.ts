/**
 * CameraController tests — locked low chase POV.
 * Covers: 11m behind / 3.6m high / 14m look-ahead framing, cursor and
 * A/D cannot move the POV, critically damped follow (no overshoot,
 * bearing within 2 degrees in turns), subtle speed FOV, obstacle
 * pitch-only avoidance, and invalid-input safety.
 */

import { describe, it, expect } from 'vitest';
import {
  CameraController,
  MAX_OBSTACLE_PITCH,
  cameraDistanceToZoom,
  computeChaseGeometry,
  dampingAlpha,
  horizontalToVerticalFov,
  obstaclePitch,
  verticalToHorizontalFov,
  type CameraPose,
} from './CameraController';
import { ZoomManager } from './ZoomManager';

const START = { lng: -73.9857, lat: 40.7484 };
const DT = 1 / 60;
/** Locked drive framing exactly as the app configures it. */
const LOCKED = {
  defaultDistance: 11,
  minDistance: 11,
  maxDistance: 11,
  height: 3.6,
  lookAheadDistance: 14,
  obstacleAvoidance: false,
};
const LOCKED_MAP_PITCH = 90 - (Math.atan2(3.6, 25) * 180) / Math.PI; // ~81.8
const LOCKED_CAMERA_TO_CENTER = Math.hypot(25, 3.6);

function angleDifferenceDegrees(a: number, b: number): number {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

function offsetMeters(
  from: { lng: number; lat: number },
  to: { lng: number; lat: number },
): { east: number; north: number } {
  let dLng = to.lng - from.lng;
  dLng = ((((dLng + 180) % 360) + 360) % 360) - 180;
  return {
    east: dLng * 111_320 * Math.cos((from.lat * Math.PI) / 180),
    north: (to.lat - from.lat) * 111_320,
  };
}

/** Advance a position by speed along a heading for one frame. */
function drive(
  pos: { lng: number; lat: number },
  heading: number,
  speed: number,
  dt: number,
): { lng: number; lat: number } {
  return {
    lng: pos.lng + (Math.sin(heading) * speed * dt) / 85_000,
    lat: pos.lat + (Math.cos(heading) * speed * dt) / 111_320,
  };
}

interface FakeMap {
  fov: number;
  jumps: Array<{ center: [number, number]; zoom: number; bearing: number; pitch: number }>;
  fovSets: number[];
  queries: number;
  buildingHeight: number;
  layers: Array<{ id: string; type: string; 'source-layer'?: string }>;
  queryThrows: boolean;
  getCanvas: () => { clientHeight: number };
  getVerticalFieldOfView: () => number;
  setVerticalFieldOfView: (fov: number) => void;
  getStyle: () => { layers: FakeMap['layers'] };
  queryRenderedFeatures: () => Array<{ properties: { render_height: number } }>;
  jumpTo: (options: FakeMap['jumps'][number]) => void;
}

function makeFakeMap(overrides: Partial<FakeMap> = {}): FakeMap {
  const map: FakeMap = {
    fov: 42,
    jumps: [],
    fovSets: [],
    queries: 0,
    buildingHeight: 0,
    layers: [{ id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' }],
    queryThrows: false,
    getCanvas: () => ({ clientHeight: 800 }),
    getVerticalFieldOfView: () => map.fov,
    setVerticalFieldOfView: (fov: number) => {
      map.fov = fov;
      map.fovSets.push(fov);
    },
    getStyle: () => ({ layers: map.layers }),
    queryRenderedFeatures: () => {
      map.queries++;
      if (map.queryThrows) throw new Error('style not loaded');
      return map.buildingHeight > 0
        ? [{ properties: { render_height: map.buildingHeight } }]
        : [];
    },
    jumpTo: (options) => {
      map.jumps.push(options);
    },
    ...overrides,
  };
  return map;
}

type MapArg = Parameters<CameraController['setMap']>[0];
const asMap = (map: FakeMap): MapArg => map as unknown as MapArg;

describe('math helpers', () => {
  describe('field of view conversion', () => {
    it('converts horizontal 60-75 degrees to vertical at 16:9 and back', () => {
      const vertical60 = horizontalToVerticalFov(60, 16 / 9);
      const vertical75 = horizontalToVerticalFov(75, 16 / 9);
      expect(vertical60).toBeGreaterThan(30);
      expect(vertical60).toBeLessThan(vertical75);
      expect(verticalToHorizontalFov(vertical60, 16 / 9)).toBeCloseTo(60, 5);
      expect(verticalToHorizontalFov(vertical75, 16 / 9)).toBeCloseTo(75, 5);
    });

    it('is identity at square aspect and safe for invalid aspect', () => {
      expect(horizontalToVerticalFov(65, 1)).toBeCloseTo(65, 5);
      for (const aspect of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(Number.isFinite(horizontalToVerticalFov(65, aspect))).toBe(true);
        expect(Number.isFinite(verticalToHorizontalFov(40, aspect))).toBe(true);
      }
    });
  });

  describe('computeChaseGeometry', () => {
    it('locked framing: 11m behind, 3.6m high, 14m look-ahead, pitch ~81.8', () => {
      const geometry = computeChaseGeometry(11, 3.6, 14, 6, 18);
      expect(geometry.horizontalBehind).toBeCloseTo(11, 10);
      expect(geometry.height).toBeCloseTo(3.6, 10);
      expect(geometry.pitch).toBeCloseTo((Math.atan2(3.6, 25) * 180) / Math.PI, 10);
      expect(geometry.mapPitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
      expect(geometry.mapPitch).toBeGreaterThan(72); // never top-down
      expect(geometry.mapPitch).toBeLessThan(84);
      expect(geometry.cameraToCenter).toBeCloseTo(LOCKED_CAMERA_TO_CENTER, 10);
    });

    it('keeps depression within [min, max] across the whole distance range', () => {
      for (const distance of [5, 10, 25, 50, 100, 250, 500]) {
        const geometry = computeChaseGeometry(distance, 3.6, 14, 6, 18);
        expect(geometry.pitch).toBeGreaterThanOrEqual(6);
        expect(geometry.pitch).toBeLessThanOrEqual(18);
        expect(geometry.mapPitch).toBeGreaterThanOrEqual(72);
        expect(geometry.mapPitch).toBeLessThanOrEqual(84);
        expect(geometry.horizontalBehind).toBeCloseTo(distance, 5);
        expect(geometry.cameraToCenter).toBeGreaterThan(distance);
      }
    });

    it('lowers the camera at very close zoom so pitch stays legal', () => {
      const geometry = computeChaseGeometry(5, 8, 10, 10, 20);
      expect(geometry.pitch).toBeCloseTo(20, 10);
      expect(geometry.height).toBeCloseTo(15 * Math.tan((20 * Math.PI) / 180), 10);
      expect(geometry.horizontalBehind).toBeCloseTo(5, 10);
    });

    it('moves back instead when minHeight forces the camera up', () => {
      const geometry = computeChaseGeometry(11, 3.6, 14, 6, 18, 10);
      expect(geometry.pitch).toBeCloseTo(18, 10);
      expect(geometry.height).toBeCloseTo(10, 10);
      expect(geometry.horizontalBehind).toBeGreaterThan(11);
    });

    it('survives invalid inputs with finite, in-range geometry', () => {
      const geometry = computeChaseGeometry(Number.NaN, Number.NaN, Number.NaN, 20, 10);
      expect(Number.isFinite(geometry.pitch)).toBe(true);
      expect(geometry.pitch).toBeGreaterThanOrEqual(10);
      expect(geometry.pitch).toBeLessThanOrEqual(20);
      expect(Number.isFinite(geometry.cameraToCenter)).toBe(true);
    });
  });

  describe('obstaclePitch', () => {
    it('keeps the base pitch when nothing blocks the view', () => {
      const base = computeChaseGeometry(11, 3.6, 14, 6, 18);
      expect(obstaclePitch(base.pitch, base.cameraToCenter, 0)).toBeCloseTo(base.pitch, 10);
      expect(obstaclePitch(base.pitch, base.cameraToCenter, 3)).toBeCloseTo(base.pitch, 10);
    });

    it('pitches up for a tall obstacle, capped at MAX_OBSTACLE_PITCH', () => {
      const base = computeChaseGeometry(11, 3.6, 14, 6, 18);
      const pitch = obstaclePitch(base.pitch, base.cameraToCenter, 20);
      expect(pitch).toBeGreaterThan(base.pitch);
      expect(pitch).toBeLessThanOrEqual(MAX_OBSTACLE_PITCH);
      expect(obstaclePitch(base.pitch, base.cameraToCenter, 10_000)).toBe(MAX_OBSTACLE_PITCH);
      expect(obstaclePitch(base.pitch, base.cameraToCenter, 10_000, 30)).toBe(30);
    });

    it('never returns below base or NaN for invalid inputs', () => {
      expect(obstaclePitch(10, 0, 50)).toBe(10);
      expect(obstaclePitch(10, 25, Number.NaN)).toBe(10);
      expect(obstaclePitch(50, 25, 100, 30)).toBe(50);
      expect(Number.isFinite(obstaclePitch(Number.NaN, 25, 100))).toBe(true);
    });
  });

  describe('cameraDistanceToZoom', () => {
    it('maps closer distances to higher zoom levels', () => {
      const z5 = cameraDistanceToZoom(5, 40.75, 900, 40);
      const z25 = cameraDistanceToZoom(25, 40.75, 900, 40);
      const z500 = cameraDistanceToZoom(500, 40.75, 900, 40);
      expect(z5).toBeGreaterThan(z25);
      expect(z25).toBeGreaterThan(z500);
    });

    it('matches the MapLibre camera-to-center relation exactly', () => {
      const zoom = cameraDistanceToZoom(100, 0, 800, 36.87);
      const cameraToCenterPx = 400 / Math.tan(((36.87 * Math.PI) / 180) / 2);
      const metersPerPixel = (2 * Math.PI * 6371008.8) / (512 * Math.pow(2, zoom));
      expect(cameraToCenterPx * metersPerPixel).toBeCloseTo(100, 3);
    });

    it('a wider FOV needs a lower zoom for the same distance', () => {
      const narrow = cameraDistanceToZoom(25.26, 40.75, 800, 42);
      const wide = cameraDistanceToZoom(25.26, 40.75, 800, 45.5);
      expect(wide).toBeLessThan(narrow);
      expect(narrow - wide).toBeLessThan(0.2); // subtle, by design
    });

    it('clamps latitude and survives invalid inputs', () => {
      expect(cameraDistanceToZoom(25, 200, 800, 42)).toBeCloseTo(
        cameraDistanceToZoom(25, 85, 800, 42),
        10,
      );
      const invalidArgs: Array<[number, number, number, number]> = [
        [Number.NaN, Number.NaN, Number.NaN, Number.NaN],
        [0, 0, 0, 0],
        [-5, -200, -1, 500],
      ];
      for (const args of invalidArgs) {
        expect(Number.isFinite(cameraDistanceToZoom(...args))).toBe(true);
      }
    });
  });

  describe('dampingAlpha', () => {
    it('equals the damping factor at 60 FPS', () => {
      expect(dampingAlpha(0.15, DT)).toBeCloseTo(0.15, 10);
    });

    it('composes frame-rate independently', () => {
      const oneFrameAt30 = dampingAlpha(0.15, 1 / 30);
      const a60 = dampingAlpha(0.15, DT);
      expect(oneFrameAt30).toBeCloseTo(1 - Math.pow(1 - a60, 2), 10);
    });

    it('handles edge values', () => {
      expect(dampingAlpha(0.15, 0)).toBe(0);
      expect(dampingAlpha(0.15, -1)).toBe(0);
      expect(dampingAlpha(0.15, Number.NaN)).toBe(0);
      expect(dampingAlpha(0, DT)).toBe(0);
      expect(dampingAlpha(1, DT)).toBe(1);
      expect(dampingAlpha(Number.NaN, DT)).toBe(0);
    });
  });
});

describe('locked low chase framing', () => {
  it('defaults to 11m / 3.6m / 14m with depression clamped 6-18 degrees', () => {
    const controller = new CameraController(new ZoomManager());
    expect(controller.config.defaultDistance).toBe(11);
    expect(controller.config.minDistance).toBe(5);
    expect(controller.config.maxDistance).toBe(500);
    expect(controller.config.height).toBe(3.6);
    expect(controller.config.lookAheadDistance).toBe(14);
    expect(controller.config.dampingFactor).toBe(0.15);
    expect(controller.config.minPitchAngle).toBe(6);
    expect(controller.config.maxPitchAngle).toBe(18);
  });

  it('pose sits 11m behind, 3.6m high, center 14m ahead, pitch ~81.8', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    const pose = controller.update(START, 0, 0);
    expect(pose.distance).toBe(11);
    expect(pose.height).toBeCloseTo(3.6, 10);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
    expect(pose.bearing).toBeCloseTo(0, 10);
    const offset = offsetMeters(START, pose.center);
    expect(offset.north).toBeCloseTo(14, 3);
    expect(offset.east).toBeCloseTo(0, 3);
    // State: camera behind (-z at heading north), target ahead (+z).
    expect(controller.state.position.z).toBeCloseTo(-11, 5);
    expect(controller.state.position.y).toBeCloseTo(3.6, 10);
    expect(controller.state.targetPosition.z).toBeCloseTo(14, 10);
    expect(controller.state.currentDistance).toBe(11);
  });

  it('framing rotates with heading: eastbound camera is west of the car', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, Math.PI / 2);
    const pose = controller.update(START, Math.PI / 2, 0);
    expect(pose.bearing).toBeCloseTo(90, 10);
    const offset = offsetMeters(START, pose.center);
    expect(offset.east).toBeCloseTo(14, 3);
    expect(offset.north).toBeCloseTo(0, 3);
    expect(controller.state.position.x).toBeCloseTo(-11, 5);
    expect(controller.state.targetPosition.x).toBeCloseTo(14, 10);
  });

  it('cursor/wheel/zoom input cannot move the locked POV', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager, LOCKED);
    controller.reset(START, 0.3);
    const before = controller.update(START, 0.3, 0);

    // Every zoom path a cursor could reach.
    zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: -1200 }));
    zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 1200 }));
    zoomManager.setZoom(500);
    zoomManager.setZoom(5);
    zoomManager.adjustZoom(-400);
    controller.handleZoom(250);
    for (let frame = 0; frame < 120; frame++) zoomManager.update(DT);

    const after = controller.update(START, 0.3, DT);
    expect(after.distance).toBe(11);
    expect(after.height).toBeCloseTo(before.height, 10);
    expect(after.pitch).toBeCloseTo(before.pitch, 10);
    expect(after.zoom).toBeCloseTo(before.zoom, 10);
    expect(after.bearing).toBeCloseTo(before.bearing, 10);
    expect(after.center).toEqual(before.center);
  });

  it('A/D at a standstill cannot rotate the camera (heading unchanged)', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0.3);
    const first = controller.update(START, 0.3, DT);
    for (let frame = 0; frame < 240; frame++) {
      // Holding A or D: steering input exists, vehicle heading does not move.
      const pose = controller.update(START, 0.3, DT);
      expect(pose.bearing).toBe(first.bearing);
      expect(pose.center).toEqual(first.center);
      expect(pose.pitch).toBe(first.pitch);
      expect(pose.distance).toBe(11);
    }
  });

  it('bearing follows heading only, not direction of travel', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    let pos = { ...START };
    let pose = controller.update(pos, 0, DT);
    // Reverse and slide sideways with the nose pointing north.
    for (let frame = 0; frame < 240; frame++) {
      pos = { lng: pos.lng - 3 * DT / 85_000, lat: pos.lat - 5 * DT / 111_320 };
      pose = controller.update(pos, 0, DT);
      expect(angleDifferenceDegrees(pose.bearing, 0)).toBeLessThanOrEqual(0.001);
    }
    const offset = offsetMeters(pos, pose.center);
    expect(offset.north).toBeCloseTo(14, 0);
    expect(Math.abs(offset.east)).toBeLessThan(0.5);
  });

  it('still follows position and heading — only the framing is locked', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    const north = controller.update(START, 0, 0);
    const east = { lng: START.lng + 0.001, lat: START.lat };
    let pose = north;
    for (let frame = 0; frame < 180; frame++) {
      pose = controller.update(east, Math.PI / 2, DT);
    }
    expect(angleDifferenceDegrees(pose.bearing, 90)).toBeLessThanOrEqual(2);
    expect(pose.center.lng).toBeGreaterThan(north.center.lng);
    expect(pose.distance).toBe(11);
    expect(pose.pitch).toBeCloseTo(north.pitch, 10);
    expect(pose.height).toBeCloseTo(3.6, 10);
  });
});

describe('critically damped follow', () => {
  it('starts aligned on the first update instead of swinging from north', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    const pose = controller.update(START, 1.2, DT);
    expect(angleDifferenceDegrees(pose.bearing, (1.2 * 180) / Math.PI)).toBeLessThanOrEqual(0.001);
    const offset = offsetMeters(START, pose.center);
    expect(offset.east).toBeCloseTo(Math.sin(1.2) * 14, 2);
    expect(offset.north).toBeCloseTo(Math.cos(1.2) * 14, 2);
  });

  it('a bare reset re-aligns on the next update', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    controller.update(START, 0, DT);
    controller.reset();
    expect(controller.getPose()).toBeNull();
    const pose = controller.update(START, -2.0, DT);
    expect(angleDifferenceDegrees(pose.bearing, (-2.0 * 180) / Math.PI)).toBeLessThanOrEqual(0.001);
  });

  it('stays within 2 degrees of heading throughout a steering-ramp turn', () => {
    for (const dt of [1 / 120, DT, 1 / 30, 0.05]) {
      const controller = new CameraController(new ZoomManager(), LOCKED);
      controller.reset(START, 0);
      let heading = 0;
      let pos = { ...START };
      for (let frame = 0; frame < Math.round(4 / dt); frame++) {
        const yawRate = 0.8 * (1 - Math.exp(-frame * dt * 9));
        heading += yawRate * dt;
        pos = drive(pos, heading, 15, dt);
        const pose = controller.update(pos, heading, dt);
        const headingDeg = ((heading * 180) / Math.PI) % 360;
        expect(angleDifferenceDegrees(pose.bearing, headingDeg)).toBeLessThanOrEqual(2);
        expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
        expect(pose.distance).toBe(11);
      }
    }
  });

  it('stays within 2 degrees even on an instantaneous constant-yaw onset', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    let heading = 0;
    let pos = { ...START };
    for (let frame = 0; frame < 240; frame++) {
      heading += 0.9 * DT;
      pos = drive(pos, heading, 15, DT);
      const pose = controller.update(pos, heading, DT);
      const headingDeg = ((heading * 180) / Math.PI) % 360;
      expect(angleDifferenceDegrees(pose.bearing, headingDeg)).toBeLessThanOrEqual(2);
    }
  });

  it('follows heading across the +/-180 degree wrap within 2 degrees', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    let heading = 3.0;
    controller.reset(START, heading);
    for (let frame = 0; frame < 240; frame++) {
      heading += 0.5 * DT;
      const pose = controller.update(START, heading, DT);
      const headingDeg = ((heading * 180) / Math.PI) % 360;
      expect(angleDifferenceDegrees(pose.bearing, headingDeg)).toBeLessThanOrEqual(2);
      expect(pose.bearing).toBeGreaterThanOrEqual(0);
      expect(pose.bearing).toBeLessThan(360);
    }
  });

  it('damps a heading snap monotonically without overshooting', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    controller.update(START, 0, DT);
    const snapDeg = (0.5 * 180) / Math.PI;
    let pose = controller.update(START, 0.5, DT);
    // First frame moves only a small part of the way (smooth start).
    expect(pose.bearing).toBeGreaterThan(0);
    expect(pose.bearing).toBeLessThan(snapDeg / 4);
    let previous = pose.bearing;
    for (let frame = 0; frame < 240; frame++) {
      pose = controller.update(START, 0.5, DT);
      expect(pose.bearing).toBeGreaterThanOrEqual(previous - 1e-9);
      expect(pose.bearing).toBeLessThanOrEqual(snapDeg + 0.01);
      previous = pose.bearing;
    }
    expect(angleDifferenceDegrees(pose.bearing, snapDeg)).toBeLessThanOrEqual(0.1);
  });

  it('damps a position teleport instead of jumping the center', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    controller.update(START, 0, DT);
    const teleported = { lng: START.lng, lat: START.lat + 100 / 111_320 };
    const first = controller.update(teleported, 0, DT);
    const firstOffset = offsetMeters(START, first.center);
    expect(firstOffset.north).toBeGreaterThan(14);
    expect(firstOffset.north).toBeLessThan(60); // partway, not copied
    let pose = first;
    for (let frame = 0; frame < 300; frame++) pose = controller.update(teleported, 0, DT);
    const settled = offsetMeters(teleported, pose.center);
    expect(settled.north).toBeCloseTo(14, 0);
    expect(Math.abs(settled.east)).toBeLessThan(0.5);
  });

  it('keeps the look-ahead center 14m ahead at steady speed', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    const heading = 0.4;
    controller.reset(START, heading);
    let pos = { ...START };
    let pose = controller.update(pos, heading, DT);
    for (let frame = 0; frame < 300; frame++) {
      pos = drive(pos, heading, 15, DT);
      pose = controller.update(pos, heading, DT);
    }
    const offset = offsetMeters(pos, pose.center);
    const forward = offset.east * Math.sin(heading) + offset.north * Math.cos(heading);
    const lateral = offset.east * Math.cos(heading) - offset.north * Math.sin(heading);
    expect(forward).toBeCloseTo(14, 0);
    expect(Math.abs(lateral)).toBeLessThan(0.5);
  });

  it('turn reversal lags briefly, never oscillates, and re-settles', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0);
    let heading = 0;
    let pos = { ...START };
    let maxError = 0;
    let pose: CameraPose | null = null;
    for (let frame = 0; frame < 480; frame++) {
      heading += (frame < 120 ? 0.8 : -0.8) * DT;
      pos = drive(pos, heading, 12, DT);
      pose = controller.update(pos, heading, DT);
      const headingDeg = ((heading * 180) / Math.PI) % 360;
      maxError = Math.max(maxError, angleDifferenceDegrees(pose.bearing, headingDeg));
    }
    expect(maxError).toBeLessThan(6);
    const headingDeg = ((heading * 180) / Math.PI) % 360;
    expect(angleDifferenceDegrees((pose as CameraPose).bearing, headingDeg)).toBeLessThanOrEqual(0.5);
  });

  it('dampingFactor 0 freezes the follow; 1 snaps to the vehicle', () => {
    const frozen = new CameraController(new ZoomManager(), {
      ...LOCKED,
      dampingFactor: 0,
    });
    frozen.reset(START, 0);
    let pose = frozen.update(START, Math.PI / 2, DT);
    for (let frame = 0; frame < 60; frame++) pose = frozen.update(START, Math.PI / 2, DT);
    expect(angleDifferenceDegrees(pose.bearing, 0)).toBeLessThanOrEqual(0.001);

    const snapping = new CameraController(new ZoomManager(), {
      ...LOCKED,
      dampingFactor: 1,
    });
    snapping.reset(START, 0);
    pose = snapping.update(START, Math.PI / 2, DT);
    expect(angleDifferenceDegrees(pose.bearing, 90)).toBeLessThanOrEqual(0.001);
    const offset = offsetMeters(START, pose.center);
    expect(offset.east).toBeCloseTo(14, 2);
  });

  it('handles the antimeridian and high latitudes', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    const start = { lng: 179.9999, lat: 40 };
    controller.reset(start, Math.PI / 2);
    let pos = { ...start };
    let pose = controller.update(pos, Math.PI / 2, DT);
    for (let frame = 0; frame < 120; frame++) {
      pos = drive(pos, Math.PI / 2, 15, DT);
      pos.lng = ((((pos.lng + 180) % 360) + 360) % 360) - 180;
      pose = controller.update(pos, Math.PI / 2, DT);
      expect(Number.isFinite(pose.center.lng)).toBe(true);
      expect(angleDifferenceDegrees(pose.bearing, 90)).toBeLessThanOrEqual(2);
    }
    const offset = offsetMeters(pos, pose.center);
    expect(offset.east).toBeCloseTo(14, 0);

    const polar = new CameraController(new ZoomManager(), LOCKED);
    polar.reset({ lng: 0, lat: 80 }, 0);
    const polarPose = polar.update({ lng: 0, lat: 80 }, 0, DT);
    expect(Number.isFinite(polarPose.zoom)).toBe(true);
    expect(Number.isFinite(polarPose.center.lat)).toBe(true);
  });
});

describe('speed FOV (subtle, framing stays locked)', () => {
  it('widens FOV by at most 3.5 degrees at speed; distance/pitch/height fixed', () => {
    const map = makeFakeMap();
    const controller = new CameraController(new ZoomManager(), LOCKED, asMap(map));
    controller.reset(START, 0);
    let pos = { ...START };
    let pose = controller.update(pos, 0, 0);
    controller.applyToMap(asMap(map));
    expect(map.fov).toBe(42); // base FOV at a standstill
    const parkedZoom = cameraDistanceToZoom(
      LOCKED_CAMERA_TO_CENTER,
      pose.center.lat,
      800,
      42,
    );
    expect(pose.zoom).toBeCloseTo(parkedZoom, 10);

    // Accelerate to a sustained 25 m/s (90 km/h).
    for (let frame = 0; frame < 360; frame++) {
      pos = drive(pos, 0, 25, DT);
      pose = controller.update(pos, 0, DT);
      controller.applyToMap(asMap(map));
      expect(pose.distance).toBe(11);
      expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
      expect(pose.height).toBeCloseTo(3.6, 10);
      expect(map.fov).toBeGreaterThanOrEqual(42);
      expect(map.fov).toBeLessThanOrEqual(45.5);
    }
    // Noticeably wider, but subtle — and the zoom compensates exactly
    // so the camera-to-center distance never changes.
    expect(map.fov).toBeGreaterThan(44);
    const baseZoomHere = cameraDistanceToZoom(
      LOCKED_CAMERA_TO_CENTER,
      pose.center.lat,
      800,
      42,
    );
    expect(baseZoomHere - pose.zoom).toBeGreaterThan(0.02);
    expect(baseZoomHere - pose.zoom).toBeLessThan(0.2);
    expect(pose.zoom).toBeCloseTo(
      cameraDistanceToZoom(LOCKED_CAMERA_TO_CENTER, pose.center.lat, 800, map.fov),
      10,
    );
  });

  it('returns exactly to the base FOV after stopping', () => {
    const map = makeFakeMap();
    const controller = new CameraController(new ZoomManager(), LOCKED, asMap(map));
    controller.reset(START, 0);
    let pos = { ...START };
    for (let frame = 0; frame < 300; frame++) {
      pos = drive(pos, 0, 25, DT);
      controller.update(pos, 0, DT);
      controller.applyToMap(asMap(map));
    }
    expect(map.fov).toBeGreaterThan(44);

    let pose = controller.update(pos, 0, DT);
    for (let frame = 0; frame < 900; frame++) {
      pose = controller.update(pos, 0, DT);
      controller.applyToMap(asMap(map));
    }
    expect(map.fov).toBe(42);
    expect(pose.zoom).toBeCloseTo(
      cameraDistanceToZoom(LOCKED_CAMERA_TO_CENTER, pose.center.lat, 800, 42),
      10,
    );
    expect(pose.distance).toBe(11);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
  });

  it('zoom is steady at constant speed once the FOV settles (no pumping)', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    controller.reset(START, 0.4);
    let pos = { ...START };
    let pose = controller.update(pos, 0.4, DT);
    for (let frame = 0; frame < 360; frame++) {
      pos = drive(pos, 0.4, 15, DT);
      pose = controller.update(pos, 0.4, DT);
    }
    const settledZoom = pose.zoom;
    for (let frame = 0; frame < 240; frame++) {
      pos = drive(pos, 0.4, 15, DT);
      pose = controller.update(pos, 0.4, DT);
      // Only the slow latitude drift of the projection remains.
      expect(Math.abs(pose.zoom - settledZoom)).toBeLessThan(0.005);
      expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
    }
  });

  it('picks up an externally changed base FOV (resize / mode switch)', () => {
    const map = makeFakeMap();
    const controller = new CameraController(new ZoomManager(), LOCKED, asMap(map));
    controller.reset(START, 0);
    controller.update(START, 0, 0);
    controller.applyToMap(asMap(map));
    expect(map.fov).toBe(42);

    map.fov = 50; // app recomputes base FOV for a new aspect ratio
    const pose = controller.update(START, 0, 0);
    controller.applyToMap(asMap(map));
    expect(map.fov).toBe(50);
    expect(pose.zoom).toBeCloseTo(
      cameraDistanceToZoom(LOCKED_CAMERA_TO_CENTER, pose.center.lat, 800, 50),
      10,
    );
  });
});

describe('obstacle avoidance (pitch only)', () => {
  it('pitches up over a building without touching distance, bearing, center or zoom', () => {
    const map = makeFakeMap();
    const clear = new CameraController(new ZoomManager(), {}, asMap(map));
    clear.reset(START, 0);
    let clearPose = clear.update(START, 0, DT);
    for (let frame = 0; frame < 180; frame++) clearPose = clear.update(START, 0, DT);
    expect(clearPose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 5);

    map.buildingHeight = 100; // scaled to 30m by the building adjuster
    const blocked = new CameraController(new ZoomManager(), {}, asMap(map));
    blocked.reset(START, 0);
    let blockedPose = blocked.update(START, 0, DT);
    for (let frame = 0; frame < 600; frame++) blockedPose = blocked.update(START, 0, DT);

    expect(blockedPose.pitch).toBeLessThan(72);
    expect(blockedPose.pitch).toBeGreaterThanOrEqual(90 - MAX_OBSTACLE_PITCH);
    expect(blockedPose.height).toBeGreaterThan(clearPose.height);
    // Pitch only: everything else is identical.
    expect(blockedPose.distance).toBe(clearPose.distance);
    expect(blockedPose.zoom).toBeCloseTo(clearPose.zoom, 10);
    expect(blockedPose.bearing).toBeCloseTo(clearPose.bearing, 10);
    expect(blockedPose.center).toEqual(clearPose.center);
    // The camera moves forward (less far behind) instead of zooming.
    expect(Math.abs(blocked.state.position.z)).toBeLessThan(Math.abs(clear.state.position.z));

    // Building gone: pitch settles back to the locked framing.
    map.buildingHeight = 0;
    for (let frame = 0; frame < 600; frame++) blockedPose = blocked.update(START, 0, DT);
    expect(blockedPose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 5);
    expect(blockedPose.height).toBeCloseTo(3.6, 5);
    expect(blockedPose.zoom).toBeCloseTo(clearPose.zoom, 10);
  });

  it('never pitches for buildings when locked (does not even sample)', () => {
    const map = makeFakeMap({ buildingHeight: 120 });
    const controller = new CameraController(new ZoomManager(), LOCKED, asMap(map));
    controller.reset(START, 0);
    let pose = controller.update(START, 0, DT);
    for (let frame = 0; frame < 240; frame++) pose = controller.update(START, 0, DT);
    expect(map.queries).toBe(0);
    expect(pose.height).toBeCloseTo(3.6, 10);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
  });

  it('treats missing building layers and query failures as no obstacle', () => {
    const noLayers = makeFakeMap({
      buildingHeight: 120,
      layers: [{ id: 'roads', type: 'line', 'source-layer': 'transportation' }],
    });
    const a = new CameraController(new ZoomManager(), {}, asMap(noLayers));
    a.reset(START, 0);
    let pose = a.update(START, 0, DT);
    for (let frame = 0; frame < 120; frame++) pose = a.update(START, 0, DT);
    expect(noLayers.queries).toBe(0);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 5);

    const throwing = makeFakeMap({ buildingHeight: 120, queryThrows: true });
    const b = new CameraController(new ZoomManager(), {}, asMap(throwing));
    b.reset(START, 0);
    pose = b.update(START, 0, DT);
    for (let frame = 0; frame < 120; frame++) pose = b.update(START, 0, DT);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 5);
    expect(Number.isFinite(pose.zoom)).toBe(true);
  });

  it('setMap enables obstacle sampling and FOV capture after construction', () => {
    const controller = new CameraController(new ZoomManager());
    controller.reset(START, 0);
    let pose = controller.update(START, 0, DT);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 5);

    const map = makeFakeMap({ buildingHeight: 100 });
    controller.setMap(asMap(map));
    for (let frame = 0; frame < 600; frame++) pose = controller.update(START, 0, DT);
    expect(map.queries).toBeGreaterThan(0);
    expect(pose.pitch).toBeLessThan(72);
  });
});

describe('configuration and API behavior', () => {
  it('enforces a custom camera distance range on the zoom manager', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager, {
      minDistance: 10,
      maxDistance: 100,
      defaultDistance: 250,
    });
    expect(controller.config.defaultDistance).toBe(100);
    expect(zoomManager.getConfig().minZoom).toBe(10);
    expect(zoomManager.getConfig().maxZoom).toBe(100);
    controller.handleZoom(1000);
    expect(zoomManager.getTargetZoom()).toBe(100);
    zoomManager.setZoom(500);
    expect(zoomManager.getCurrentZoom()).toBe(100);
    controller.reset(START, 0);
    expect(controller.update(START, 0, 0).distance).toBe(100);
  });

  it('programmatic zoom moves the pose distance when not locked', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    controller.reset(START, 0);
    const near = controller.update(START, 0, 0);
    expect(near.distance).toBe(11);

    controller.handleZoom(89);
    expect(zoomManager.getTargetZoom()).toBe(100);
    for (let frame = 0; frame < 600 && zoomManager.isTransitioning(); frame++) {
      zoomManager.update(DT);
    }
    const far = controller.update(START, 0, 0);
    expect(far.distance).toBe(100);
    expect(far.zoom).toBeLessThan(near.zoom);
    expect(far.pitch).toBeGreaterThanOrEqual(72);
    expect(far.pitch).toBeLessThanOrEqual(84);
    expect(controller.state.targetDistance).toBe(100);
  });

  it('keeps MapLibre pitch 72-84 (never top-down) at every distance', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    controller.reset(START, 0);
    for (const distance of [5, 10, 25, 50, 100, 250, 500]) {
      zoomManager.setZoom(distance);
      const pose = controller.update(START, 0, 0);
      expect(pose.distance).toBe(distance);
      expect(pose.pitch).toBeGreaterThanOrEqual(72);
      expect(pose.pitch).toBeLessThanOrEqual(84);
    }
  });

  it('sanitizes invalid config instead of producing NaN poses', () => {
    const controller = new CameraController(new ZoomManager(), {
      dampingFactor: Number.NaN,
      minDistance: 500,
      maxDistance: 5,
      height: -3,
      lookAheadDistance: Number.POSITIVE_INFINITY,
    });
    expect(controller.config.dampingFactor).toBe(0.15);
    expect(controller.config.minDistance).toBe(5);
    expect(controller.config.maxDistance).toBe(500);
    expect(controller.config.height).toBe(0);
    expect(controller.config.lookAheadDistance).toBe(14);
    controller.reset(START, 0);
    const pose = controller.update(START, 0, DT);
    expect(Number.isFinite(pose.zoom)).toBe(true);
    expect(Number.isFinite(pose.pitch)).toBe(true);
    expect(Number.isFinite(pose.bearing)).toBe(true);
  });

  it('ignores a non-finite frame instead of poisoning the springs', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    expect(() => controller.update({ lng: Number.NaN, lat: 0 }, 0, DT)).toThrow(RangeError);
    controller.reset(START, 0);
    const good = controller.update(START, 0, DT);
    const bad = controller.update(START, Number.NaN, DT);
    expect(bad.bearing).toBeCloseTo(good.bearing, 10);
    const next = controller.update(START, 0, DT);
    expect(Number.isFinite(next.bearing)).toBe(true);
    expect(Number.isFinite(next.center.lat)).toBe(true);
  });

  it('returns pose copies that cannot corrupt controller state', () => {
    const controller = new CameraController(new ZoomManager(), LOCKED);
    expect(controller.getPose()).toBeNull();
    controller.reset(START, 0);
    const pose = controller.update(START, 0, 0);
    pose.center.lat = 0;
    pose.bearing = 999;
    const fresh = controller.getPose() as CameraPose;
    expect(fresh.center.lat).not.toBe(0);
    expect(fresh.bearing).not.toBe(999);
  });

  it('applyToMap jumps to the pose; with no pose it does nothing', () => {
    const map = makeFakeMap();
    const controller = new CameraController(new ZoomManager(), LOCKED, asMap(map));
    controller.applyToMap(asMap(map));
    expect(map.jumps).toHaveLength(0);
    expect(map.fovSets).toHaveLength(0);

    controller.reset(START, 0.2);
    const pose = controller.update(START, 0.2, 0);
    controller.applyToMap(asMap(map));
    expect(map.jumps).toHaveLength(1);
    expect(map.jumps[0].center).toEqual([pose.center.lng, pose.center.lat]);
    expect(map.jumps[0].zoom).toBeCloseTo(pose.zoom, 10);
    expect(map.jumps[0].bearing).toBeCloseTo(pose.bearing, 10);
    expect(map.jumps[0].pitch).toBeCloseTo(pose.pitch, 10);
  });

  it('reset restores speed FOV and obstacle state to the parked framing', () => {
    const map = makeFakeMap({ buildingHeight: 100 });
    const controller = new CameraController(new ZoomManager(), {}, asMap(map));
    controller.reset(START, 0);
    let pos = { ...START };
    for (let frame = 0; frame < 300; frame++) {
      pos = drive(pos, 0, 25, DT);
      controller.update(pos, 0, DT);
      controller.applyToMap(asMap(map));
    }
    expect(map.fov).toBeGreaterThan(42);

    map.buildingHeight = 0;
    controller.reset(START, 0);
    const pose = controller.update(START, 0, 0);
    controller.applyToMap(asMap(map));
    expect(map.fov).toBe(42);
    expect(pose.pitch).toBeCloseTo(LOCKED_MAP_PITCH, 10);
    expect(pose.height).toBeCloseTo(3.6, 10);
    expect(pose.distance).toBe(11);
  });
});
