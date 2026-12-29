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
    expect(pose.pitch).toBeGreaterThanOrEqual(10);
    expect(pose.pitch).toBeLessThanOrEqual(20);
    // Heading 0 = north (+z): camera sits south (-z) of the vehicle, target north (+z)
    expect(controller.state.position.z).toBeLessThan(-20);
    expect(controller.state.position.y).toBeCloseTo(8, 1);
    expect(controller.state.targetPosition.z).toBeCloseTo(10, 3);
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
    expect(pose.pitch).toBeGreaterThanOrEqual(10);
    expect(pose.pitch).toBeLessThanOrEqual(20);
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
      expect(pose.pitch).toBeGreaterThanOrEqual(10);
      expect(pose.pitch).toBeLessThanOrEqual(20);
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
    expect(farPose.pitch).toBeGreaterThanOrEqual(10);
    expect(farPose.pitch).toBeLessThanOrEqual(20);
  });
});
