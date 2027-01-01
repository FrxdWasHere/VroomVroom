/**
 * ZoomManager tests — critically damped spring zoom.
 * Covers: continuous interpolation, range limits, no jumps or
 * overshoot, retarget continuity, frame-rate independence, wheel
 * normalization, invalid input, and the locked-range drive POV.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ZoomManager, cubicEaseOut } from './ZoomManager';

const DT = 1 / 60;

function runUntilSettled(zoom: ZoomManager, maxFrames = 3600): number {
  let frames = 0;
  while (zoom.isTransitioning() && frames < maxFrames) {
    zoom.update(DT);
    frames++;
  }
  return frames;
}

function fakeWheel(deltaY: number, deltaMode = 0) {
  const event = {
    deltaY,
    deltaMode,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
  };
  return event as unknown as WheelEvent & { prevented: boolean };
}

describe('cubicEaseOut (retained helper)', () => {
  it('hits the endpoints and the cubic midpoint', () => {
    expect(cubicEaseOut(0)).toBe(0);
    expect(cubicEaseOut(1)).toBe(1);
    expect(cubicEaseOut(0.5)).toBeCloseTo(0.875, 10);
  });

  it('clamps out-of-range input and survives NaN/infinity', () => {
    expect(cubicEaseOut(-1)).toBe(0);
    expect(cubicEaseOut(2)).toBe(1);
    expect(cubicEaseOut(Number.NaN)).toBe(0);
    expect(cubicEaseOut(Number.POSITIVE_INFINITY)).toBe(1);
    expect(cubicEaseOut(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('is monotonic over the whole transition', () => {
    let previous = 0;
    for (let i = 0; i <= 100; i++) {
      const value = cubicEaseOut(i / 100);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });
});

describe('ZoomManager initialization', () => {
  let zoom: ZoomManager;
  beforeEach(() => {
    zoom = new ZoomManager();
  });

  it('starts at 25m inside the default 5-500m range, at rest', () => {
    expect(zoom.getCurrentZoom()).toBe(25);
    expect(zoom.getTargetZoom()).toBe(25);
    expect(zoom.isTransitioning()).toBe(false);
    const config = zoom.getConfig();
    expect(config.minZoom).toBe(5);
    expect(config.maxZoom).toBe(500);
    expect(config.zoomSpeed).toBe(0.1);
    expect(config.interpolationSpeed).toBe(0.08);
  });

  it('accepts a custom configuration', () => {
    const custom = new ZoomManager({ minZoom: 10, maxZoom: 200, zoomSpeed: 0.2 });
    expect(custom.getConfig().minZoom).toBe(10);
    expect(custom.getConfig().maxZoom).toBe(200);
    expect(custom.getConfig().zoomSpeed).toBe(0.2);
    expect(custom.getCurrentZoom()).toBe(25);
  });

  it('starts inside a custom range and normalizes a reversed range', () => {
    const custom = new ZoomManager({ minZoom: 50, maxZoom: 200 });
    expect(custom.getCurrentZoom()).toBe(50);
    expect(custom.getTargetZoom()).toBe(50);

    const reversed = new ZoomManager({ minZoom: 200, maxZoom: 50 });
    expect(reversed.getConfig().minZoom).toBe(50);
    expect(reversed.getConfig().maxZoom).toBe(200);
    expect(reversed.getCurrentZoom()).toBeGreaterThanOrEqual(50);
    expect(reversed.getCurrentZoom()).toBeLessThanOrEqual(200);
  });

  it('falls back to defaults for invalid config values', () => {
    const invalid = new ZoomManager({
      minZoom: Number.NaN,
      maxZoom: Number.NaN,
      interpolationSpeed: 0,
      zoomSpeed: Number.NaN,
    });
    expect(invalid.getConfig().minZoom).toBe(5);
    expect(invalid.getConfig().maxZoom).toBe(500);
    expect(invalid.getConfig().interpolationSpeed).toBe(0.08);
    expect(invalid.getConfig().zoomSpeed).toBe(0.1);
    invalid.adjustZoom(75);
    runUntilSettled(invalid);
    expect(invalid.getCurrentZoom()).toBeCloseTo(100, 5);
  });

  it('returns a config copy that cannot mutate the manager', () => {
    const config = zoom.getConfig() as { minZoom: number };
    config.minZoom = 999;
    expect(zoom.getConfig().minZoom).toBe(5);
  });
});

describe('wheel input', () => {
  it('zooms out on positive deltaY and in on negative, preventing default', () => {
    const zoom = new ZoomManager();
    const out = fakeWheel(100);
    zoom.handleWheelEvent(out);
    expect(out.prevented).toBe(true);
    expect(zoom.getTargetZoom()).toBeCloseTo(35, 10);
    expect(zoom.isTransitioning()).toBe(true);

    zoom.setZoom(100);
    zoom.handleWheelEvent(fakeWheel(-100));
    expect(zoom.getTargetZoom()).toBeCloseTo(90, 10);
  });

  it('normalizes deltaMode lines and pages to pixels', () => {
    const lines = new ZoomManager();
    lines.handleWheelEvent(fakeWheel(3, 1));
    expect(lines.getTargetZoom()).toBeCloseTo(25 + 3 * 16 * 0.1, 10);

    const pages = new ZoomManager();
    pages.handleWheelEvent(fakeWheel(1, 2));
    expect(pages.getTargetZoom()).toBeCloseTo(25 + 400 * 0.1, 10);
  });

  it('ignores a NaN wheel delta without poisoning the zoom', () => {
    const zoom = new ZoomManager();
    zoom.handleWheelEvent(fakeWheel(Number.NaN));
    expect(zoom.getTargetZoom()).toBe(25);
    expect(zoom.getCurrentZoom()).toBe(25);
    expect(zoom.isTransitioning()).toBe(false);
  });
});

describe('spring transition', () => {
  it('moves continuously and monotonically from 25m to 100m, then settles exactly', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(75);
    expect(zoom.getTargetZoom()).toBe(100);

    let previous = zoom.getCurrentZoom();
    let maxStep = 0;
    for (let frame = 0; frame < 600 && zoom.isTransitioning(); frame++) {
      zoom.update(DT);
      const current = zoom.getCurrentZoom();
      expect(current).toBeGreaterThanOrEqual(previous);
      expect(current).toBeLessThanOrEqual(100);
      maxStep = Math.max(maxStep, current - previous);
      previous = current;
    }
    expect(maxStep).toBeLessThan(5); // no discontinuous jumps
    expect(maxStep).toBeGreaterThan(0);
    expect(zoom.getCurrentZoom()).toBe(100);
    expect(zoom.isTransitioning()).toBe(false);
  });

  it('starts and ends gently (critically damped velocity profile)', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(75);
    const steps: number[] = [];
    let previous = zoom.getCurrentZoom();
    for (let frame = 0; frame < 120; frame++) {
      zoom.update(DT);
      steps.push(zoom.getCurrentZoom() - previous);
      previous = zoom.getCurrentZoom();
    }
    // Velocity ramps up from rest, peaks mid-flight, decays to ~0.
    expect(steps[0]).toBeLessThan(Math.max(...steps));
    expect(steps[steps.length - 1]).toBeLessThan(Math.max(...steps) * 0.05);
    expect(steps.every((step) => step >= 0)).toBe(true);
  });

  it('is frame-rate independent: slicing the same second lands identically', () => {
    const results: number[] = [];
    for (const [frames, dt] of [
      [120, 1 / 240],
      [60, 1 / 120],
      [30, 1 / 60],
      [15, 1 / 30],
      [5, 0.1],
    ] as const) {
      const zoom = new ZoomManager();
      zoom.adjustZoom(175); // 25 -> 200
      for (let i = 0; i < frames; i++) zoom.update(dt);
      results.push(zoom.getCurrentZoom());
    }
    for (const result of results) {
      expect(result).toBeCloseTo(results[0], 6);
      expect(result).toBeGreaterThan(25);
      expect(result).toBeLessThan(200);
    }
  });

  it('sweeps the full 5m -> 500m range with bounded per-frame steps', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(5);
    zoom.handleWheelEvent(fakeWheel(100_000));
    expect(zoom.getTargetZoom()).toBe(500);

    let previous = 5;
    let maxStep = 0;
    for (let frame = 0; frame < 3600 && zoom.isTransitioning(); frame++) {
      zoom.update(DT);
      const current = zoom.getCurrentZoom();
      expect(current).toBeGreaterThanOrEqual(previous);
      expect(current).toBeLessThanOrEqual(500);
      maxStep = Math.max(maxStep, current - previous);
      previous = current;
    }
    expect(maxStep).toBeLessThan(5);
    expect(zoom.getCurrentZoom()).toBe(500);
    expect(zoom.isTransitioning()).toBe(false);
  });

  it('sweeps back from 500m to 5m monotonically', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(500);
    zoom.handleWheelEvent(fakeWheel(-100_000));
    expect(zoom.getTargetZoom()).toBe(5);

    let previous = 500;
    for (let frame = 0; frame < 3600 && zoom.isTransitioning(); frame++) {
      zoom.update(DT);
      const current = zoom.getCurrentZoom();
      expect(current).toBeLessThanOrEqual(previous);
      expect(current).toBeGreaterThanOrEqual(5);
      previous = current;
    }
    expect(zoom.getCurrentZoom()).toBe(5);
  });

  it('never overshoots the target, even retargeted nearer mid-flight', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(175); // target 200
    for (let i = 0; i < 10; i++) zoom.update(DT);
    const before = zoom.getCurrentZoom();
    expect(before).toBeGreaterThan(25);
    expect(before).toBeLessThan(200);

    zoom.adjustZoom(-100); // reverse to 100 mid-flight
    expect(zoom.getTargetZoom()).toBe(100);
    // Position is continuous at the retarget instant.
    expect(zoom.getCurrentZoom()).toBe(before);

    for (let frame = 0; frame < 3600 && zoom.isTransitioning(); frame++) {
      zoom.update(DT);
      expect(zoom.getCurrentZoom()).toBeLessThanOrEqual(100);
      expect(zoom.getCurrentZoom()).toBeGreaterThanOrEqual(5);
    }
    expect(zoom.getCurrentZoom()).toBe(100);
  });

  it('reversing direction is velocity-continuous and still settles', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(100);
    zoom.adjustZoom(200); // target 300
    for (let i = 0; i < 15; i++) zoom.update(DT);
    const before = zoom.getCurrentZoom();
    expect(before).toBeGreaterThan(100);

    zoom.adjustZoom(-250); // target 50, behind current travel
    expect(zoom.getCurrentZoom()).toBe(before); // no jump at retarget

    let previous = before;
    let maxStep = 0;
    for (let frame = 0; frame < 3600 && zoom.isTransitioning(); frame++) {
      zoom.update(DT);
      const current = zoom.getCurrentZoom();
      maxStep = Math.max(maxStep, Math.abs(current - previous));
      expect(current).toBeGreaterThanOrEqual(5);
      expect(current).toBeLessThanOrEqual(500);
      previous = current;
    }
    expect(maxStep).toBeLessThan(5);
    expect(zoom.getCurrentZoom()).toBe(50);
  });

  it('rapid scroll bursts accumulate on the target, not the position', () => {
    const zoom = new ZoomManager();
    for (let i = 0; i < 10; i++) zoom.handleWheelEvent(fakeWheel(50));
    expect(zoom.getTargetZoom()).toBeCloseTo(75, 10);
    expect(zoom.getCurrentZoom()).toBe(25); // has not moved yet
    let previous = 25;
    for (let frame = 0; frame < 600 && zoom.isTransitioning(); frame++) {
      zoom.update(DT);
      expect(zoom.getCurrentZoom()).toBeGreaterThanOrEqual(previous - 1e-9);
      previous = zoom.getCurrentZoom();
    }
    expect(zoom.getCurrentZoom()).toBe(75);
  });

  it('a tiny adjustment snaps instead of creeping forever', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(0.005);
    zoom.update(DT);
    expect(zoom.getCurrentZoom()).toBeCloseTo(zoom.getTargetZoom(), 10);
    expect(zoom.isTransitioning()).toBe(false);
  });

  it('higher interpolationSpeed travels farther in the same time', () => {
    const slow = new ZoomManager({ interpolationSpeed: 0.04 });
    const fast = new ZoomManager({ interpolationSpeed: 0.16 });
    slow.adjustZoom(75);
    fast.adjustZoom(75);
    for (let i = 0; i < 30; i++) {
      slow.update(DT);
      fast.update(DT);
    }
    expect(fast.getCurrentZoom()).toBeGreaterThan(slow.getCurrentZoom());
    expect(slow.getCurrentZoom()).toBeGreaterThan(25);
  });
});

describe('range limits and direct control', () => {
  it('clamps target and current to [5, 500]', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(10);
    zoom.handleWheelEvent(fakeWheel(-1000));
    expect(zoom.getTargetZoom()).toBe(5);

    zoom.setZoom(400);
    zoom.handleWheelEvent(fakeWheel(2000));
    expect(zoom.getTargetZoom()).toBe(500);

    for (const distance of [5, 100, 250, 500]) {
      zoom.setZoom(distance);
      expect(zoom.getCurrentZoom()).toBe(distance);
      expect(zoom.getTargetZoom()).toBe(distance);
    }
  });

  it('stays put at the bounds without starting a transition', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(500);
    zoom.adjustZoom(100);
    expect(zoom.getTargetZoom()).toBe(500);
    expect(zoom.isTransitioning()).toBe(false);
    zoom.setZoom(5);
    zoom.adjustZoom(-100);
    expect(zoom.getTargetZoom()).toBe(5);
    expect(zoom.isTransitioning()).toBe(false);
  });

  it('setZoom cancels a transition and ignores NaN; infinities clamp', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(175);
    zoom.update(DT);
    zoom.setZoom(60);
    expect(zoom.getCurrentZoom()).toBe(60);
    expect(zoom.isTransitioning()).toBe(false);
    zoom.update(DT);
    expect(zoom.getCurrentZoom()).toBe(60);

    zoom.setZoom(Number.NaN);
    expect(zoom.getCurrentZoom()).toBe(60);
    zoom.setZoom(Number.POSITIVE_INFINITY);
    expect(zoom.getCurrentZoom()).toBe(500);
    zoom.setZoom(Number.NEGATIVE_INFINITY);
    expect(zoom.getCurrentZoom()).toBe(5);
  });

  it('adjustZoom ignores zero and non-finite deltas', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(0);
    zoom.adjustZoom(Number.NaN);
    zoom.adjustZoom(Number.POSITIVE_INFINITY);
    expect(zoom.getTargetZoom()).toBe(25);
    expect(zoom.isTransitioning()).toBe(false);
  });

  it('setRange re-clamps current and target', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(400);
    zoom.setRange(5, 100);
    expect(zoom.getCurrentZoom()).toBe(100);
    expect(zoom.getTargetZoom()).toBe(100);
    expect(zoom.isTransitioning()).toBe(false);

    zoom.setZoom(10);
    zoom.setRange(50, 500);
    expect(zoom.getCurrentZoom()).toBe(50);
    zoom.adjustZoom(-1000);
    expect(zoom.getTargetZoom()).toBe(50);
  });

  it('setRange with a reversed or invalid range stays sane', () => {
    const zoom = new ZoomManager();
    zoom.setRange(100, 10);
    expect(zoom.getConfig().minZoom).toBe(10);
    expect(zoom.getConfig().maxZoom).toBe(100);
    zoom.setRange(Number.NaN, Number.NaN);
    expect(zoom.getConfig().minZoom).toBe(10);
    expect(zoom.getConfig().maxZoom).toBe(100);
    expect(Number.isFinite(zoom.getCurrentZoom())).toBe(true);
  });

  it('a locked range (min = max = 11) cannot be moved by any input', () => {
    const zoom = new ZoomManager();
    zoom.setRange(11, 11);
    zoom.setZoom(11);
    zoom.handleWheelEvent(fakeWheel(-1200));
    zoom.handleWheelEvent(fakeWheel(1200));
    zoom.adjustZoom(250);
    zoom.adjustZoom(-250);
    zoom.setZoom(500);
    zoom.setZoom(5);
    for (let i = 0; i < 120; i++) zoom.update(DT);
    expect(zoom.getCurrentZoom()).toBe(11);
    expect(zoom.getTargetZoom()).toBe(11);
    expect(zoom.isTransitioning()).toBe(false);
  });
});

describe('update edge cases', () => {
  it('zero, negative, NaN and infinite deltaTime do not move the zoom', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(75);
    for (const dt of [0, -DT, Number.NaN, Number.POSITIVE_INFINITY]) {
      zoom.update(dt);
      expect(zoom.getCurrentZoom()).toBe(25);
    }
    zoom.update(DT);
    expect(zoom.getCurrentZoom()).toBeGreaterThan(25);
  });

  it('a huge deltaTime settles on the target without overshoot', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(75);
    zoom.update(10);
    expect(zoom.getCurrentZoom()).toBe(100);
    expect(zoom.isTransitioning()).toBe(false);
  });

  it('update at rest is a no-op', () => {
    const zoom = new ZoomManager();
    zoom.update(DT);
    expect(zoom.getCurrentZoom()).toBe(25);
  });

  it('applyEasing delegates to the configured curve', () => {
    const zoom = new ZoomManager();
    expect(zoom.applyEasing(0.5)).toBeCloseTo(cubicEaseOut(0.5), 10);
    const custom = new ZoomManager({ easingFunction: (t) => t * t });
    expect(custom.applyEasing(0.5)).toBeCloseTo(0.25, 10);
    expect(custom.getConfig().easingFunction(0.5)).toBeCloseTo(0.25, 10);
  });
});
