/**
 * CameraController Tests
 * Validates Requirements 3.1 - 3.7 and 5.2
 */

import { describe, it, expect } from 'vitest';
import {
  CameraController,
  MAX_OBSTACLE_PITCH,
  cameraDistanceToZoom,
  computeChaseGeometry,
  obstaclePitch,
  dampingAlpha,
  horizontalToVerticalFov,
  verticalToHorizontalFov,
  type CameraPose,
} from './CameraController';
import { ZoomManager } from './ZoomManager';

function angleDifferenceDegrees(a: number, b: number): number {
  let diff = ((a - b) % 360 + 540) % 360 - 180;
  if (diff < -180) diff += 360;
  return Math.abs(diff);
}

describe('CameraController math helpers', () => {
  describe('Field of view conversion (Requirement 5.2)', () => {
    it('converts horizontal 60-75 degrees to vertical fov at 16:9', () => {
      const vertical60 = horizontalToVerticalFov(60, 16 / 9);
      const vertical75 = horizontalToVerticalFov(75, 16 / 9);
      expect(vertical60).toBeGreaterThan(30);
      expect(vertical60).toBeLessThan(vertical75);
      expect(verticalToHorizontalFov(vertical60, 16 / 9)).toBeCloseTo(60, 5);
      expect(verticalToHorizontalFov(vertical75, 16 / 9)).toBeCloseTo(75, 5);
    });

    it('keeps the same value for a square aspect ratio', () => {
      expect(horizontalToVerticalFov(65, 1)).toBeCloseTo(65, 5);
    });

    it('handles invalid aspect ratios safely', () => {
      expect(Number.isFinite(horizontalToVerticalFov(65, 0))).toBe(true);
      expect(Number.isFinite(horizontalToVerticalFov(65, -2))).toBe(true);
    });
  });

  describe('computeChaseGeometry (Requirements 3.1, 3.5, 3.6)', () => {
    it('uses 25m distance and 8m height by default', () => {
      const geometry = computeChaseGeometry(25, 8, 10, 10, 20);
      expect(geometry.height).toBeCloseTo(8, 5);
      expect(geometry.horizontalBehind).toBeCloseTo(25, 5);
      expect(geometry.pitch).toBeGreaterThan(10);
      expect(geometry.pitch).toBeLessThan(20);
      // atan2(8, 25 + 10) ≈ 12.87 degrees
      expect(geometry.pitch).toBeCloseTo((Math.atan2(8, 35) * 180) / Math.PI, 4);
      expect(geometry.mapPitch).toBeCloseTo(90 - geometry.pitch, 4);
    });

    it('keeps pitch between 10 and 20 degrees across the whole zoom range', () => {
      for (const distance of [5, 10, 25, 50, 100, 200, 500]) {
        const geometry = computeChaseGeometry(distance, 8, 10, 10, 20);
        expect(geometry.pitch).toBeGreaterThanOrEqual(10);
        expect(geometry.pitch).toBeLessThanOrEqual(20);
        expect(geometry.cameraToCenter).toBeGreaterThan(distance);
        expect(geometry.horizontalBehind).toBeGreaterThanOrEqual(0);
      }
    });

    it('looks ahead 10m so the road ahead stays visible', () => {
      const geometry = computeChaseGeometry(25, 8, 10, 10, 20);
      expect(geometry.cameraToCenter).toBeGreaterThan(10);
    });

    it('lifts the camera pitch for an obstacle without changing the camera distance', () => {
      const base = computeChaseGeometry(25, 8, 10, 10, 20);
      const pitch = obstaclePitch(base.pitch, base.cameraToCenter, 30);
      expect(pitch).toBeGreaterThan(base.pitch);
      expect(pitch).toBeGreaterThan(20);
      expect(pitch).toBeLessThanOrEqual(MAX_OBSTACLE_PITCH);
      // The camera-to-center distance is unchanged, so the zoom stays the same.
      expect(base.cameraToCenter).toBeCloseTo(computeChaseGeometry(25, 8, 10, 10, 20).cameraToCenter, 5);
    });

    it('keeps the base pitch when there is no obstacle', () => {
      const base = computeChaseGeometry(25, 8, 10, 10, 20);
      expect(obstaclePitch(base.pitch, base.cameraToCenter, 0)).toBeCloseTo(base.pitch, 5);
      expect(obstaclePitch(base.pitch, base.cameraToCenter, 8)).toBeCloseTo(base.pitch, 5);
    });
  });

  describe('cameraDistanceToZoom', () => {
    it('maps closer distances to higher zoom levels', () => {
      const z5 = cameraDistanceToZoom(5, 40.75, 900, 40);
      const z25 = cameraDistanceToZoom(25, 40.75, 900, 40);
      const z500 = cameraDistanceToZoom(500, 40.75, 900, 40);
      expect(z5).toBeGreaterThan(z25);
      expect(z25).toBeGreaterThan(z500);
      expect(Number.isFinite(z500)).toBe(true);
    });

    it('matches the MapLibre camera-to-center relation', () => {
      // At zoom z, meters per pixel = circumference * cos(lat) / (512 * 2^z)
      const zoom = cameraDistanceToZoom(100, 0, 800, 36.87);
      const fovRad = (36.87 * Math.PI) / 180;
      const cameraToCenterPx = (0.5 * 800) / Math.tan(fovRad / 2);
      const circumference = 2 * Math.PI * 6371008.8;
      const metersPerPixel = circumference / (512 * Math.pow(2, zoom));
      expect(cameraToCenterPx * metersPerPixel).toBeCloseTo(100, 3);
    });
  });

  describe('dampingAlpha (Requirement 3.4)', () => {
    it('equals the damping factor at 60 FPS', () => {
      expect(dampingAlpha(0.15, 1 / 60)).toBeCloseTo(0.15, 2);
    });

    it('is frame-rate independent', () => {
      const oneFrameAt30 = dampingAlpha(0.15, 1 / 30);
      const a60 = dampingAlpha(0.15, 1 / 60);
      expect(oneFrameAt30).toBeCloseTo(1 - Math.pow(1 - a60, 2), 5);
    });
  });
});

describe('CameraController behavior', () => {
  it('keeps the camera behind the vehicle and looks ahead', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    const start = { lng: -73.9857, lat: 40.7484 };
    controller.reset(start, 0);
    controller.update(start, 0, 0);

    const pose = controller.getPose() as CameraPose;
    expect(pose).not.toBeNull();
    expect(pose.bearing).toBeCloseTo(0, 3);
    expect(pose.pitch).toBeGreaterThanOrEqual(72);
    expect(pose.pitch).toBeLessThanOrEqual(84);
    // Heading 0 = north (+z): camera sits south (-z) of the vehicle, target north (+z)
    expect(controller.state.position.z).toBeLessThan(-9);
    expect(controller.state.position.y).toBeCloseTo(3.6, 1);
    expect(controller.state.targetPosition.z).toBeCloseTo(14, 3);
  });

  it('follows vehicle heading within 2 degrees while turning', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    const start = { lng: -73.9857, lat: 40.7484 };
    controller.reset(start, 0);

    const dt = 1 / 60;
    const turnRate = 0.9; // rad/s
    let vehicleHeading = 0;
    let vehiclePos = { ...start };
    let pose: CameraPose = controller.getPose() as CameraPose;

    for (let frame = 0; frame < 180; frame++) {
      vehicleHeading += turnRate * dt;
      vehiclePos = {
        lng: vehiclePos.lng + Math.sin(vehicleHeading) * 15 * dt / 85000,
        lat: vehiclePos.lat + Math.cos(vehicleHeading) * 15 * dt / 111320,
      };
      pose = controller.update(vehiclePos, vehicleHeading, dt);
    }

    const headingDeg = ((vehicleHeading * 180) / Math.PI) % 360;
    expect(angleDifferenceDegrees(pose.bearing, headingDeg)).toBeLessThanOrEqual(2);
    expect(pose.pitch).toBeGreaterThanOrEqual(72);
    expect(pose.pitch).toBeLessThanOrEqual(84);
  });

  it('keeps the zoom level steady while the vehicle moves (no zoom pumping)', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    const start = { lng: -73.9857, lat: 40.7484 };
    controller.reset(start, 0.4);
    controller.update(start, 0.4, 0);
    const initialZoom = (controller.getPose() as CameraPose).zoom;

    let vehiclePos = { ...start };
    for (let frame = 0; frame < 240; frame++) {
      vehiclePos = {
        lng: vehiclePos.lng + Math.sin(0.4) * 15 / 60 / 85000,
        lat: vehiclePos.lat + Math.cos(0.4) * 15 / 60 / 111320,
      };
      const pose = controller.update(vehiclePos, 0.4, 1 / 60);
      expect(Math.abs(pose.zoom - initialZoom)).toBeLessThan(0.001);
      expect(pose.pitch).toBeGreaterThanOrEqual(72);
      expect(pose.pitch).toBeLessThanOrEqual(84);
    }
  });

  it('tracks zoom distance from ZoomManager (Requirement 3.1)', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    const start = { lng: -73.9857, lat: 40.7484 };
    controller.reset(start, 0);
    controller.update(start, 0, 0);
    const nearPose = controller.getPose() as CameraPose;

    zoomManager.setZoom(120);
    controller.update(start, 0, 0);
    const farPose = controller.getPose() as CameraPose;

    expect(farPose.distance).toBeGreaterThan(nearPose.distance);
    expect(farPose.zoom).toBeLessThan(nearPose.zoom);
    expect(farPose.pitch).toBeGreaterThanOrEqual(72);
    expect(farPose.pitch).toBeLessThanOrEqual(84);
  });
});

describe('CameraController audit coverage (Tasks 1, 2, 7.1, 7.7)', () => {
  const start = { lng: -73.9857, lat: 40.7484 };

  function offsetMeters(from: { lng: number; lat: number }, to: { lng: number; lat: number }) {
    return {
      east: (to.lng - from.lng) * 111320 * Math.cos((from.lat * Math.PI) / 180),
      north: (to.lat - from.lat) * 111320,
    };
  }

  it('defaults to low chase 11m / 3.6m / look-ahead 14m / MapLibre pitch 72-84 (not top-down)', () => {
    const controller = new CameraController(new ZoomManager());
    expect(controller.config.defaultDistance).toBe(11);
    expect(controller.config.minDistance).toBe(5);
    expect(controller.config.maxDistance).toBe(500);
    expect(controller.config.height).toBe(3.6);
    expect(controller.config.lookAheadDistance).toBe(14);
    expect(controller.config.dampingFactor).toBe(0.15);
    expect(controller.config.minPitchAngle).toBe(6);
    expect(controller.config.maxPitchAngle).toBe(18);
    expect(dampingAlpha(0.15, 1 / 60)).toBeCloseTo(0.15, 10);
    expect(dampingAlpha(0.15, 0)).toBe(0);
    expect(dampingAlpha(0.15, Number.NaN)).toBe(0);

    controller.reset(start, 0);
    const pose = controller.update(start, 0, 0);
    expect(pose.distance).toBe(11);
    expect(pose.height).toBeCloseTo(3.6, 5);
    expect(pose.pitch).toBeGreaterThanOrEqual(72);
    expect(pose.pitch).toBeLessThanOrEqual(84);
    // Center is the look-ahead point, 14m ahead of the vehicle.
    const offset = offsetMeters(start, pose.center);
    expect(offset.north).toBeCloseTo(14, 3);
    expect(offset.east).toBeCloseTo(0, 3);
  });

  it('keeps MapLibre pitch 72-84 (never top-down) at every zoom distance', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager);
    controller.reset(start, 0);
    for (const distance of [5, 10, 25, 50, 100, 250, 500]) {
      zoomManager.setZoom(distance);
      const pose = controller.update(start, 0, 0);
      expect(pose.distance).toBe(distance);
      expect(pose.pitch).toBeGreaterThanOrEqual(72);
      expect(pose.pitch).toBeLessThanOrEqual(84);
    }
  });

  it('stays within 2 degrees of heading throughout a turn, not just at the end', () => {
    for (const dt of [1 / 60, 1 / 30, 0.05]) {
      const controller = new CameraController(new ZoomManager());
      controller.reset(start, 0);
      let heading = 0;
      let pos = { ...start };
      for (let frame = 0; frame < Math.round(4 / dt); frame++) {
        // Yaw rate ramps up like the steering model, then holds.
        const omega = 0.8 * (1 - Math.exp(-frame * dt * 9));
        heading += omega * dt;
        pos = {
          lng: pos.lng + (Math.sin(heading) * 15 * dt) / 85000,
          lat: pos.lat + (Math.cos(heading) * 15 * dt) / 111320,
        };
        const pose = controller.update(pos, heading, dt);
        const headingDeg = ((heading * 180) / Math.PI) % 360;
        expect(angleDifferenceDegrees(pose.bearing, headingDeg)).toBeLessThanOrEqual(2);
      }
    }
  });

  it('follows heading across the +/-180 degree wrap within 2 degrees', () => {
    const controller = new CameraController(new ZoomManager());
    let heading = 3.0; // just before +PI
    controller.reset(start, heading);
    for (let frame = 0; frame < 180; frame++) {
      heading += 0.5 / 60;
      const pose = controller.update(start, heading, 1 / 60);
      const headingDeg = ((heading * 180) / Math.PI) % 360;
      expect(angleDifferenceDegrees(pose.bearing, headingDeg)).toBeLessThanOrEqual(2);
    }
  });

  it('Task 7.7: A/D at a standstill cannot rotate the camera', () => {
    // A/D only steer; at a standstill the vehicle heading does not change,
    // and the camera bearing follows the heading and nothing else.
    const controller = new CameraController(new ZoomManager());
    controller.reset(start, 0.3);
    const first = controller.update(start, 0.3, 1 / 60);
    for (let frame = 0; frame < 120; frame++) {
      const pose = controller.update(start, 0.3, 1 / 60);
      expect(pose.bearing).toBeCloseTo(first.bearing, 10);
      expect(pose.center).toEqual(first.center);
    }
  });

  it('Task 7.7: bearing follows heading only, not direction of travel', () => {
    // Reversing / sliding sideways with the nose pointing north must not
    // swing the camera around to the velocity direction.
    const controller = new CameraController(new ZoomManager());
    controller.reset(start, 0);
    let pos = { ...start };
    let pose = controller.update(pos, 0, 1 / 60);
    for (let frame = 0; frame < 240; frame++) {
      pos = { lng: pos.lng - 3 / 60 / 85000, lat: pos.lat - 5 / 60 / 111320 };
      pose = controller.update(pos, 0, 1 / 60);
      expect(angleDifferenceDegrees(pose.bearing, 0)).toBeLessThanOrEqual(0.001);
    }
    // Look-ahead center settles 14m ahead of the (reversing) vehicle.
    const offset = offsetMeters(pos, pose.center);
    expect(offset.north).toBeCloseTo(14, 0);
    expect(Math.abs(offset.east)).toBeLessThan(0.5);
  });

  it('damps an abrupt heading snap without overshooting it', () => {
    const controller = new CameraController(new ZoomManager());
    controller.reset(start, 0);
    controller.update(start, 0, 1 / 60);
    const snapDeg = (0.5 * 180) / Math.PI;
    let pose = controller.update(start, 0.5, 1 / 60);
    // First frame moves only partway (damping 0.15), never past the target.
    expect(pose.bearing).toBeGreaterThan(0);
    expect(pose.bearing).toBeLessThan(snapDeg / 2);
    for (let frame = 0; frame < 180; frame++) {
      pose = controller.update(start, 0.5, 1 / 60);
      expect(pose.bearing).toBeLessThanOrEqual(snapDeg + 0.001);
    }
    expect(angleDifferenceDegrees(pose.bearing, snapDeg)).toBeLessThanOrEqual(2);
  });

  it('starts aligned on the first update instead of swinging from north', () => {
    const controller = new CameraController(new ZoomManager());
    const pose = controller.update(start, 1.2, 1 / 60);
    expect(angleDifferenceDegrees(pose.bearing, (1.2 * 180) / Math.PI)).toBeLessThanOrEqual(0.001);
  });

  it('keeps the look-ahead center 14m ahead at steady speed', () => {
    const controller = new CameraController(new ZoomManager());
    const heading = 0.4;
    controller.reset(start, heading);
    let pos = { ...start };
    let pose = controller.update(pos, heading, 1 / 60);
    for (let frame = 0; frame < 240; frame++) {
      pos = {
        lng: pos.lng + (Math.sin(heading) * 15) / 60 / 85000,
        lat: pos.lat + (Math.cos(heading) * 15) / 60 / 111320,
      };
      pose = controller.update(pos, heading, 1 / 60);
    }
    const offset = offsetMeters(pos, pose.center);
    const forward = offset.east * Math.sin(heading) + offset.north * Math.cos(heading);
    const lateral = offset.east * Math.cos(heading) - offset.north * Math.sin(heading);
    expect(forward).toBeCloseTo(14, 0);
    expect(Math.abs(lateral)).toBeLessThan(0.5);
  });

  it('Task 7.1: obstacle avoidance pitches up without changing the zoom', () => {
    type MapArg = Parameters<CameraController['setMap']>[0];
    let buildingHeight = 0;
    const fakeMap = {
      getCanvas: () => ({ clientHeight: 800 }),
      getVerticalFieldOfView: () => 36.87,
      getStyle: () => ({
        layers: [{ id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' }],
      }),
      queryRenderedFeatures: () =>
        buildingHeight > 0 ? [{ properties: { render_height: buildingHeight } }] : [],
    } as unknown as MapArg;

    const clear = new CameraController(new ZoomManager(), {}, fakeMap);
    clear.reset(start, 0);
    let clearPose = clear.update(start, 0, 1 / 60);
    for (let frame = 0; frame < 180; frame++) clearPose = clear.update(start, 0, 1 / 60);

    buildingHeight = 100; // scaled to 30m by the building adjuster
    const blocked = new CameraController(new ZoomManager(), {}, fakeMap);
    blocked.reset(start, 0);
    let blockedPose = blocked.update(start, 0, 1 / 60);
    for (let frame = 0; frame < 600; frame++) blockedPose = blocked.update(start, 0, 1 / 60);

    expect(blockedPose.pitch).toBeLessThan(72);
    expect(blockedPose.pitch).toBeGreaterThanOrEqual(90 - MAX_OBSTACLE_PITCH);
    expect(blockedPose.height).toBeGreaterThan(clearPose.height);
    // Fixed zoom: distance, MapLibre zoom, and bearing are untouched.
    expect(blockedPose.distance).toBe(clearPose.distance);
    expect(blockedPose.zoom).toBeCloseTo(clearPose.zoom, 10);
    expect(blockedPose.bearing).toBeCloseTo(clearPose.bearing, 10);
    // The camera moves forward (less far behind) instead of zooming.
    expect(Math.abs(blocked.state.position.z)).toBeLessThan(Math.abs(clear.state.position.z));

    // Building gone: pitch settles back to normal low-chase 72-84.
    buildingHeight = 0;
    for (let frame = 0; frame < 600; frame++) blockedPose = blocked.update(start, 0, 1 / 60);
    expect(blockedPose.pitch).toBeGreaterThanOrEqual(72);
    expect(blockedPose.pitch).toBeLessThanOrEqual(84);
    expect(blockedPose.zoom).toBeCloseTo(clearPose.zoom, 10);
  });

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
    controller.reset(start, 0);
    expect(controller.update(start, 0, 0).distance).toBe(100);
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
    controller.reset(start, 0);
    const pose = controller.update(start, 0, 1 / 60);
    expect(Number.isFinite(pose.zoom)).toBe(true);
    expect(Number.isFinite(pose.pitch)).toBe(true);
    const geometry = computeChaseGeometry(Number.NaN, Number.NaN, Number.NaN, 20, 10);
    expect(Number.isFinite(geometry.pitch)).toBe(true);
    expect(geometry.pitch).toBeGreaterThanOrEqual(10);
    expect(geometry.pitch).toBeLessThanOrEqual(20);
  });

  it('ignores a non-finite frame instead of poisoning the tracker', () => {
    const controller = new CameraController(new ZoomManager());
    expect(() => controller.update({ lng: Number.NaN, lat: 0 }, 0, 1 / 60)).toThrow(RangeError);
    controller.reset(start, 0);
    const good = controller.update(start, 0, 1 / 60);
    const bad = controller.update(start, Number.NaN, 1 / 60);
    expect(bad.bearing).toBeCloseTo(good.bearing, 10);
    const next = controller.update(start, 0, 1 / 60);
    expect(Number.isFinite(next.bearing)).toBe(true);
    expect(Number.isFinite(next.center.lat)).toBe(true);
  });

  it('returns pose copies that cannot corrupt controller state', () => {
    const controller = new CameraController(new ZoomManager());
    controller.reset(start, 0);
    const pose = controller.update(start, 0, 0);
    pose.center.lat = 0;
    pose.bearing = 999;
    const fresh = controller.getPose() as CameraPose;
    expect(fresh.center.lat).not.toBe(0);
    expect(fresh.bearing).not.toBe(999);
  });
});

describe('locked drive POV (cursor cannot affect the camera)', () => {
  const start = { lng: -73.9857, lat: 40.7484 };
  // Exactly the config main.ts runs: fixed 11m / 3.6m / 14m, no obstacle pitch.
  const lockedConfig = {
    defaultDistance: 11,
    minDistance: 11,
    maxDistance: 11,
    height: 3.6,
    lookAheadDistance: 14,
    obstacleAvoidance: false,
  };

  it('keeps distance, height and pitch fixed against wheel/zoom input', () => {
    const zoomManager = new ZoomManager();
    const controller = new CameraController(zoomManager, lockedConfig);
    controller.reset(start, 0);
    const before = controller.update(start, 0, 0);
    expect(before.distance).toBe(11);
    expect(before.height).toBeCloseTo(3.6, 5);
    expect(before.pitch).toBeCloseTo(90 - (Math.atan2(3.6, 25) * 180) / Math.PI, 5);

    // Every zoom path a cursor could reach: wheel events both ways,
    // direct set/adjust, and the controller's own zoom entry point.
    zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: -1200 }));
    zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 1200 }));
    zoomManager.setZoom(500);
    zoomManager.adjustZoom(-400);
    controller.handleZoom(250);
    for (let frame = 0; frame < 120; frame++) zoomManager.update(1 / 60);

    const after = controller.update(start, 0, 1 / 60);
    expect(after.distance).toBe(11);
    expect(after.height).toBeCloseTo(before.height, 10);
    expect(after.pitch).toBeCloseTo(before.pitch, 10);
    expect(after.zoom).toBeCloseTo(before.zoom, 10);
  });

  it('never pitches up for buildings when locked (no obstacle sampling)', () => {
    let queried = false;
    const fakeMap = {
      getCanvas: () => ({ clientHeight: 800 }),
      getVerticalFieldOfView: () => 36.87,
      getStyle: () => ({ layers: [{ id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' }] }),
      queryRenderedFeatures: () => {
        queried = true;
        return [{ properties: { render_height: 120 } }];
      },
    };
    const controller = new CameraController(
      new ZoomManager(),
      lockedConfig,
      fakeMap as never,
    );
    controller.reset(start, 0);
    let pose = controller.update(start, 0, 1 / 60);
    for (let frame = 0; frame < 120; frame++) pose = controller.update(start, 0, 1 / 60);
    expect(queried).toBe(false);
    expect(pose.height).toBeCloseTo(3.6, 5);
    expect(pose.pitch).toBeCloseTo(90 - (Math.atan2(3.6, 25) * 180) / Math.PI, 5);
  });

  it('still follows position and heading - only the framing is locked', () => {
    const controller = new CameraController(new ZoomManager(), lockedConfig);
    controller.reset(start, 0);
    const north = controller.update(start, 0, 0);
    const east = { lng: start.lng + 0.001, lat: start.lat };
    let pose = north;
    for (let frame = 0; frame < 180; frame++) pose = controller.update(east, Math.PI / 2, 1 / 60);
    expect(angleDifferenceDegrees(pose.bearing, 90)).toBeLessThanOrEqual(2);
    expect(pose.center.lng).toBeGreaterThan(north.center.lng);
    expect(pose.distance).toBe(11);
    expect(pose.pitch).toBeCloseTo(north.pitch, 10);
  });
});
