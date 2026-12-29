/**
 * PerformanceMonitor Tests
 * Validates tasks 5.6 (30+ FPS adaptive quality) and 5.7 (FPS / frame
 * time logging), plus the shadow toggle consumed by task 6.3.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { PerformanceMonitor } from './PerformanceMonitor';

/** Feed `frames` frames of `dt` seconds each. */
function feed(monitor: PerformanceMonitor, dt: number, frames: number): void {
  for (let i = 0; i < frames; i++) monitor.sample(dt);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PerformanceMonitor', () => {
  it('reports FPS and coherent mean frame time', () => {
    const monitor = new PerformanceMonitor();
    feed(monitor, 1 / 32, 32); // 1 s at 32 FPS
    expect(monitor.getFps()).toBeCloseTo(32, 5);
    expect(monitor.getFrameTimeMs()).toBeCloseTo(1000 / 32, 5);
    expect(monitor.getFrameCount()).toBe(32);
    expect(monitor.getTotalElapsed()).toBeCloseTo(1, 10);
    // Above the 30 FPS floor: no degradation.
    expect(monitor.renderDistance).toBe(500);
    expect(monitor.shadowsEnabled).toBe(true);
  });

  it('does not degrade at exactly 30 FPS', () => {
    const monitor = new PerformanceMonitor();
    feed(monitor, 1 / 30, 30 * 5);
    expect(monitor.getFps()).toBeCloseTo(30, 3);
    expect(monitor.renderDistance).toBe(500);
    expect(monitor.shadowsEnabled).toBe(true);
  });

  it('logs FPS and frame time every 5 seconds', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 1 / 64, 64 * 4); // 4 s: no log yet
    expect(info).not.toHaveBeenCalled();
    feed(monitor, 1 / 64, 64); // crosses 5 s
    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0][0]);
    expect(line).toContain('[Perf] 64.0 FPS');
    expect(line).toContain('15.6 ms/frame');
    expect(line).toContain('road distance 500 m');
    expect(line).toContain('shadows on');
  });

  it('degrades render distance after 2 s below 30 FPS, then shadows', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.05, 20); // 1 s at 20 FPS: not yet
    expect(monitor.renderDistance).toBe(500);
    feed(monitor, 0.05, 20); // 2 s sustained
    expect(monitor.renderDistance).toBe(350);
    expect(monitor.shadowsEnabled).toBe(true);
    feed(monitor, 0.05, 40); // -> 250
    expect(monitor.renderDistance).toBe(250);
    feed(monitor, 0.05, 40); // -> 180
    expect(monitor.renderDistance).toBe(180);
    expect(monitor.shadowsEnabled).toBe(true);
    feed(monitor, 0.05, 40); // shadows are the last lever
    expect(monitor.renderDistance).toBe(180);
    expect(monitor.shadowsEnabled).toBe(false);
  });

  it('recovers shadows first, then distance, after 4 s above 50 FPS', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.05, 200); // degrade fully: 180 m, shadows off
    expect(monitor.shadowsEnabled).toBe(false);
    feed(monitor, 1 / 64, 64 * 4);
    expect(monitor.shadowsEnabled).toBe(true);
    expect(monitor.renderDistance).toBe(180);
    feed(monitor, 1 / 64, 64 * 4);
    expect(monitor.renderDistance).toBe(250);
  });

  it('ignores invalid deltas', () => {
    const monitor = new PerformanceMonitor();
    for (const dt of [0, -1 / 60, Number.NaN, Number.POSITIVE_INFINITY]) {
      monitor.sample(dt);
    }
    expect(monitor.getFrameCount()).toBe(0);
    expect(monitor.getTotalElapsed()).toBe(0);
  });

  it('ignores >1 s gaps (tab hidden) instead of counting them as frames', () => {
    const monitor = new PerformanceMonitor();
    feed(monitor, 1 / 64, 64); // healthy 64 FPS
    monitor.sample(5);
    expect(monitor.getFrameCount()).toBe(64);
    expect(monitor.getFps()).toBeCloseTo(64, 5);
    expect(monitor.renderDistance).toBe(500);
    expect(monitor.shadowsEnabled).toBe(true);
  });

  it('credits long low-FPS windows at their real duration', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    // ~1.43 FPS: each 0.7 s frame is a whole sample window. Three such
    // windows are 2.1 s below 30 FPS, so degradation must trigger; at
    // the nominal 0.5 s credit it would take four.
    feed(monitor, 0.7, 3);
    expect(monitor.renderDistance).toBe(350);
  });
});
