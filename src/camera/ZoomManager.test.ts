/**
 * ZoomManager Tests
 * Validates Requirements 1.1, 1.2, 1.3, 1.4, 1.5
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ZoomManager, cubicEaseOut } from './ZoomManager';

describe('ZoomManager', () => {
  let zoomManager: ZoomManager;

  beforeEach(() => {
    zoomManager = new ZoomManager();
  });

  describe('Cubic Easing Function', () => {
    it('should return 0 at t=0', () => {
      expect(cubicEaseOut(0)).toBe(0);
    });

    it('should return 1 at t=1', () => {
      expect(cubicEaseOut(1)).toBe(1);
    });

    it('should provide smooth deceleration (ease-out behavior)', () => {
      // At t=0.5, cubic ease-out should be > 0.5 (faster at start)
      const midPoint = cubicEaseOut(0.5);
      expect(midPoint).toBeGreaterThan(0.5);
      expect(midPoint).toBeLessThan(1);
      
      // Verify it follows f(t) = 1 - (1-t)³
      expect(midPoint).toBeCloseTo(0.875, 3);
    });
  });

  describe('Initialization', () => {
    it('should initialize with default zoom of 25m', () => {
      expect(zoomManager.getCurrentZoom()).toBe(25);
      expect(zoomManager.getTargetZoom()).toBe(25);
    });

    it('should not be transitioning initially', () => {
      expect(zoomManager.isTransitioning()).toBe(false);
    });

    it('should use default config values', () => {
      const config = zoomManager.getConfig();
      expect(config.minZoom).toBe(5);
      expect(config.maxZoom).toBe(500);
    });

    it('should accept custom configuration', () => {
      const customZoom = new ZoomManager({
        minZoom: 10,
        maxZoom: 200,
        zoomSpeed: 0.2
      });
      const config = customZoom.getConfig();
      expect(config.minZoom).toBe(10);
      expect(config.maxZoom).toBe(200);
      expect(config.zoomSpeed).toBe(0.2);
    });
  });

  describe('Requirement 1.1: Continuous Interpolation', () => {
    it('should update target zoom on wheel event', () => {
      const wheelEvent = new WheelEvent('wheel', { deltaY: 100 });
      
      zoomManager.handleWheelEvent(wheelEvent);
      
      expect(zoomManager.getTargetZoom()).toBeGreaterThan(25);
      expect(zoomManager.isTransitioning()).toBe(true);
    });

    it('should zoom out with positive delta', () => {
      const initialTarget = zoomManager.getTargetZoom();
      const wheelEvent = new WheelEvent('wheel', { deltaY: 100 });
      
      zoomManager.handleWheelEvent(wheelEvent);
      
      expect(zoomManager.getTargetZoom()).toBeGreaterThan(initialTarget);
    });

    it('should zoom in with negative delta', () => {
      zoomManager.setZoom(100); // Start at 100m
      const initialTarget = zoomManager.getTargetZoom();
      const wheelEvent = new WheelEvent('wheel', { deltaY: -100 });
      
      zoomManager.handleWheelEvent(wheelEvent);
      
      expect(zoomManager.getTargetZoom()).toBeLessThan(initialTarget);
    });
  });

  describe('Requirement 1.2 & 1.5: Smooth Interpolation at 60 FPS', () => {
    it('should smoothly transition from 25m to 100m over multiple frames', () => {
      const dt = 0.016; // 60 FPS (1/60 ≈ 0.0167)
      const initialZoom = 25;
      const targetZoom = 100;
      
      // Set target
      zoomManager.setZoom(initialZoom);
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 750 }));
      expect(zoomManager.getTargetZoom()).toBeCloseTo(targetZoom, 0);
      
      // Track zoom values over time
      const zoomHistory: number[] = [zoomManager.getCurrentZoom()];
      
      // Simulate 60 frames (1 second of updates)
      for (let i = 0; i < 60; i++) {
        zoomManager.update(dt);
        const currentZoom = zoomManager.getCurrentZoom();
        zoomHistory.push(currentZoom);
        
        // Verify zoom is always between start and target
        expect(currentZoom).toBeGreaterThanOrEqual(initialZoom);
        expect(currentZoom).toBeLessThanOrEqual(targetZoom);
        
        // Verify no backward movement
        if (i > 0) {
          expect(currentZoom).toBeGreaterThanOrEqual(zoomHistory[i]);
        }
      }
      
      // Should be close to target after 1 second
      const finalZoom = zoomManager.getCurrentZoom();
      expect(finalZoom).toBeGreaterThan(initialZoom);
      
      // Verify smooth progression (no jumps)
      for (let i = 1; i < zoomHistory.length; i++) {
        const delta = zoomHistory[i] - zoomHistory[i - 1];
        // Each step should be small and positive
        expect(delta).toBeGreaterThanOrEqual(0);
        expect(delta).toBeLessThan(10); // No jumps larger than 10m per frame
      }
    });

    it('should have no discontinuous jumps during transition', () => {
      zoomManager.setZoom(25);
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 1000 }));
      
      const dt = 0.016;
      let previousZoom = zoomManager.getCurrentZoom();
      
      for (let i = 0; i < 100; i++) {
        zoomManager.update(dt);
        const currentZoom = zoomManager.getCurrentZoom();
        const jump = Math.abs(currentZoom - previousZoom);
        
        // Requirement 1.4: No discontinuous jumps
        // With dt=0.016 and reasonable interpolation, jumps should be < 5m
        expect(jump).toBeLessThan(5);
        
        previousZoom = currentZoom;
      }
    });

    it('should snap to target when difference is < 0.01m', () => {
      zoomManager.setZoom(25);
      const targetZoom = 25.005; // Very close to current
      
      // Manually set target very close to current
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 0.05 }));
      
      zoomManager.update(0.016);
      
      // Should snap due to < 0.01m threshold
      expect(zoomManager.getCurrentZoom()).toBeCloseTo(zoomManager.getTargetZoom(), 2);
    });
  });

  describe('Requirement 1.3: Zoom Range Limits', () => {
    it('should clamp to minimum zoom (5m)', () => {
      zoomManager.setZoom(10);
      
      // Try to zoom way in
      const wheelEvent = new WheelEvent('wheel', { deltaY: -1000 });
      zoomManager.handleWheelEvent(wheelEvent);
      
      expect(zoomManager.getTargetZoom()).toBe(5);
      expect(zoomManager.getTargetZoom()).toBeGreaterThanOrEqual(5);
    });

    it('should clamp to maximum zoom (500m)', () => {
      zoomManager.setZoom(400);
      
      // Try to zoom way out
      const wheelEvent = new WheelEvent('wheel', { deltaY: 2000 });
      zoomManager.handleWheelEvent(wheelEvent);
      
      expect(zoomManager.getTargetZoom()).toBe(500);
      expect(zoomManager.getTargetZoom()).toBeLessThanOrEqual(500);
    });

    it('should support full range from 5m to 500m', () => {
      // Test minimum
      zoomManager.setZoom(5);
      expect(zoomManager.getCurrentZoom()).toBe(5);
      
      // Test maximum
      zoomManager.setZoom(500);
      expect(zoomManager.getCurrentZoom()).toBe(500);
      
      // Test middle values
      zoomManager.setZoom(100);
      expect(zoomManager.getCurrentZoom()).toBe(100);
      
      zoomManager.setZoom(250);
      expect(zoomManager.getCurrentZoom()).toBe(250);
    });
  });

  describe('Requirement 1.4: Consistent Orientation', () => {
    it('should maintain smooth zoom values without sudden shifts', () => {
      // Start at comfortable viewing distance
      zoomManager.setZoom(25);
      
      // Apply multiple rapid zoom changes (simulating rapid scrolling)
      for (let i = 0; i < 10; i++) {
        zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 50 }));
      }
      
      // Update through the transition
      let previousZoom = zoomManager.getCurrentZoom();
      for (let frame = 0; frame < 100; frame++) {
        zoomManager.update(0.016);
        const currentZoom = zoomManager.getCurrentZoom();
        
        // Should always be smooth monotonic increase
        expect(currentZoom).toBeGreaterThanOrEqual(previousZoom - 0.001); // Allow tiny floating point errors
        
        previousZoom = currentZoom;
      }
    });
  });

  describe('Frame-rate Independence', () => {
    it('should produce similar results at different frame rates', () => {
      // Test at 60 FPS
      const zoom60fps = new ZoomManager();
      zoom60fps.setZoom(25);
      zoom60fps.handleWheelEvent(new WheelEvent('wheel', { deltaY: 500 }));
      
      for (let i = 0; i < 60; i++) {
        zoom60fps.update(0.016); // 60 FPS
      }
      const result60fps = zoom60fps.getCurrentZoom();
      
      // Test at 30 FPS (double the dt)
      const zoom30fps = new ZoomManager();
      zoom30fps.setZoom(25);
      zoom30fps.handleWheelEvent(new WheelEvent('wheel', { deltaY: 500 }));
      
      for (let i = 0; i < 30; i++) {
        zoom30fps.update(0.033); // 30 FPS
      }
      const result30fps = zoom30fps.getCurrentZoom();
      
      // Results should be very close (within 10% due to frame normalization)
      const percentDiff = Math.abs(result60fps - result30fps) / result60fps;
      expect(percentDiff).toBeLessThan(0.1);
    });
  });

  describe('Edge Cases', () => {
    it('should handle zero deltaTime gracefully', () => {
      zoomManager.setZoom(25);
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 100 }));
      
      const before = zoomManager.getCurrentZoom();
      zoomManager.update(0);
      const after = zoomManager.getCurrentZoom();
      
      // Should not change with 0 deltaTime
      expect(after).toBe(before);
    });

    it('should handle very large deltaTime', () => {
      zoomManager.setZoom(25);
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 100 }));
      
      zoomManager.update(1.0); // 1 full second
      
      // Should still produce valid zoom value
      expect(zoomManager.getCurrentZoom()).toBeGreaterThan(25);
      expect(zoomManager.getCurrentZoom()).toBeLessThanOrEqual(500);
    });

    it('should handle rapid zoom direction changes', () => {
      zoomManager.setZoom(100);
      
      // Zoom out
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 200 }));
      zoomManager.update(0.016);
      
      // Immediately zoom in
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: -200 }));
      zoomManager.update(0.016);
      
      // Should handle direction change smoothly
      expect(zoomManager.getCurrentZoom()).toBeGreaterThan(0);
      expect(zoomManager.getCurrentZoom()).toBeLessThan(500);
    });
  });

  describe('Task 1.4: Full transition from min to max range', () => {
    it('should smoothly transition from 5m to 500m without jumps', () => {
      zoomManager.setZoom(5);
      expect(zoomManager.getCurrentZoom()).toBe(5);

      // Scroll far out: target clamps to the 500m maximum
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 100000 }));
      expect(zoomManager.getTargetZoom()).toBe(500);
      expect(zoomManager.isTransitioning()).toBe(true);

      const dt = 0.016;
      let previousZoom = zoomManager.getCurrentZoom();
      let maxJump = 0;
      let frames = 0;

      while (zoomManager.isTransitioning() && frames < 2000) {
        zoomManager.update(dt);
        const currentZoom = zoomManager.getCurrentZoom();
        expect(currentZoom).toBeGreaterThanOrEqual(5);
        expect(currentZoom).toBeLessThanOrEqual(500);
        expect(currentZoom).toBeGreaterThanOrEqual(previousZoom);
        maxJump = Math.max(maxJump, currentZoom - previousZoom);
        previousZoom = currentZoom;
        frames++;
      }

      expect(maxJump).toBeLessThan(5);
      expect(zoomManager.getCurrentZoom()).toBeCloseTo(500, 1);
      expect(zoomManager.isTransitioning()).toBe(false);
    });

    it('should transition back from 500m to 5m', () => {
      zoomManager.setZoom(500);
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: -100000 }));
      expect(zoomManager.getTargetZoom()).toBe(5);

      const dt = 0.016;
      let previousZoom = zoomManager.getCurrentZoom();
      for (let i = 0; i < 2000 && zoomManager.isTransitioning(); i++) {
        zoomManager.update(dt);
        const currentZoom = zoomManager.getCurrentZoom();
        expect(currentZoom).toBeLessThanOrEqual(previousZoom);
        expect(currentZoom).toBeGreaterThanOrEqual(5);
        previousZoom = currentZoom;
      }

      expect(zoomManager.getCurrentZoom()).toBeCloseTo(5, 1);
    });
  });

  describe('Verification Scenario: 25m to 100m transition', () => {
    it('should smoothly transition from 25m to 100m with 60 FPS updates', () => {
      const dt = 0.016; // 60 FPS
      const startZoom = 25;
      const endZoom = 100;
      
      // Initialize at start zoom
      zoomManager.setZoom(startZoom);
      expect(zoomManager.getCurrentZoom()).toBe(startZoom);
      
      // Set target to 100m (deltaY = (100-25) / 0.1 = 750)
      zoomManager.handleWheelEvent(new WheelEvent('wheel', { deltaY: 750 }));
      expect(zoomManager.getTargetZoom()).toBeCloseTo(endZoom, 0);
      
      // Record transition
      const samples: Array<{ frame: number; zoom: number; delta: number }> = [];
      let previousZoom = startZoom;
      
      // Simulate 2 seconds of updates (120 frames)
      for (let frame = 0; frame < 120; frame++) {
        zoomManager.update(dt);
        const currentZoom = zoomManager.getCurrentZoom();
        const delta = currentZoom - previousZoom;
        
        samples.push({ frame, zoom: currentZoom, delta });
        
        // Verify no jumps
        expect(delta).toBeGreaterThanOrEqual(0);
        expect(currentZoom).toBeGreaterThanOrEqual(startZoom);
        expect(currentZoom).toBeLessThanOrEqual(endZoom);
        
        previousZoom = currentZoom;
      }
      
      // Verify smooth progression
      const finalZoom = zoomManager.getCurrentZoom();
      expect(finalZoom).toBeGreaterThan(startZoom);
      
      // Check that early frames have larger deltas (ease-out behavior)
      const earlyDelta = samples.slice(0, 20).reduce((sum, s) => sum + s.delta, 0) / 20;
      const lateDelta = samples.slice(-20).reduce((sum, s) => sum + s.delta, 0) / 20;
      
      // Early movement should be faster than late movement (ease-out)
      expect(earlyDelta).toBeGreaterThan(lateDelta);
      
      // Log sample data for visual verification (first 10 frames)
      console.log('Zoom transition sample (first 10 frames):');
      samples.slice(0, 10).forEach(s => {
        console.log(`Frame ${s.frame}: ${s.zoom.toFixed(2)}m (Δ${s.delta.toFixed(2)}m)`);
      });
    });
  });
});

describe('ZoomManager audit coverage (Task 1)', () => {
  it('clamps the cubic easing input and survives NaN', () => {
    expect(cubicEaseOut(-1)).toBe(0);
    expect(cubicEaseOut(2)).toBe(1);
    expect(cubicEaseOut(Number.NaN)).toBe(0);
    expect(cubicEaseOut(Number.POSITIVE_INFINITY)).toBe(1);
    // Monotonic over the whole transition (no backward zoom steps).
    let previous = 0;
    for (let i = 0; i <= 100; i++) {
      const value = cubicEaseOut(i / 100);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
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
    const zoom = new ZoomManager({
      minZoom: Number.NaN,
      maxZoom: Number.NaN,
      interpolationSpeed: 0,
      zoomSpeed: Number.NaN,
    });
    expect(zoom.getConfig().minZoom).toBe(5);
    expect(zoom.getConfig().maxZoom).toBe(500);
    expect(zoom.getConfig().interpolationSpeed).toBe(0.08);
    zoom.adjustZoom(75);
    for (let i = 0; i < 600 && zoom.isTransitioning(); i++) zoom.update(1 / 60);
    expect(zoom.getCurrentZoom()).toBeCloseTo(100, 5);
  });

  it('normalizes wheel deltaMode (lines and pages) to pixels', () => {
    const zoom = new ZoomManager();
    const lineEvent = {
      deltaY: 3,
      deltaMode: 1,
      preventDefault: () => undefined,
    } as unknown as WheelEvent;
    zoom.handleWheelEvent(lineEvent);
    expect(zoom.getTargetZoom()).toBeCloseTo(25 + 3 * 16 * 0.1, 10);

    const pageZoom = new ZoomManager();
    const pageEvent = {
      deltaY: 1,
      deltaMode: 2,
      preventDefault: () => undefined,
    } as unknown as WheelEvent;
    pageZoom.handleWheelEvent(pageEvent);
    expect(pageZoom.getTargetZoom()).toBeCloseTo(25 + 400 * 0.1, 10);
  });

  it('ignores NaN setZoom / update instead of poisoning the zoom', () => {
    const zoom = new ZoomManager();
    zoom.setZoom(Number.NaN);
    expect(zoom.getCurrentZoom()).toBe(25);
    zoom.setZoom(Number.POSITIVE_INFINITY);
    expect(zoom.getCurrentZoom()).toBe(500);
    zoom.setZoom(Number.NEGATIVE_INFINITY);
    expect(zoom.getCurrentZoom()).toBe(5);

    zoom.setZoom(25);
    zoom.adjustZoom(75);
    zoom.update(Number.NaN);
    expect(zoom.getCurrentZoom()).toBe(25);
    zoom.update(Number.POSITIVE_INFINITY);
    expect(zoom.getCurrentZoom()).toBe(25);
    zoom.update(10);
    expect(zoom.getCurrentZoom()).toBe(100);
  });

  it('setRange re-clamps current and target zoom', () => {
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

  it('does not jump when retargeted mid-transition', () => {
    const zoom = new ZoomManager();
    zoom.adjustZoom(175); // target 200m
    for (let i = 0; i < 10; i++) zoom.update(1 / 60);
    const before = zoom.getCurrentZoom();
    expect(before).toBeGreaterThan(25);
    expect(before).toBeLessThan(200);

    zoom.adjustZoom(-100); // reverse to 100m mid-flight
    expect(zoom.getTargetZoom()).toBe(100);
    // Position is continuous at the retarget instant (Requirement 1.4).
    expect(zoom.getCurrentZoom()).toBe(before);

    let previous = before;
    for (let i = 0; i < 1200 && zoom.isTransitioning(); i++) {
      zoom.update(1 / 60);
      const current = zoom.getCurrentZoom();
      expect(current).toBeGreaterThanOrEqual(5);
      expect(current).toBeLessThanOrEqual(500);
      // Monotonic toward the new target, whichever side it started on.
      if (before > 100) expect(current).toBeLessThanOrEqual(previous + 0.001);
      else expect(current).toBeGreaterThanOrEqual(previous - 0.001);
      previous = current;
    }
    expect(zoom.getCurrentZoom()).toBeCloseTo(100, 5);
  });

  it('stays clamped at the bounds without starting a transition', () => {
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
});
