/**
 * PerformanceMonitor Tests
 * FPS measurement, the adaptive-quality ladder (render distance steps,
 * then shadows), hysteresis timers, logging cadence and gap handling.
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

describe('PerformanceMonitor measurement', () => {
  it('starts at full quality with a nominal 60 FPS reading', () => {
    const monitor = new PerformanceMonitor();
    expect(monitor.renderDistance).toBe(500);
    expect(monitor.shadowsEnabled).toBe(true);
    expect(monitor.getFps()).toBe(60);
    expect(monitor.getFrameTimeMs()).toBeCloseTo(16.67, 2);
    expect(monitor.getFrameCount()).toBe(0);
    expect(monitor.getTotalElapsed()).toBe(0);
  });

  it('reports FPS and coherent mean frame time', () => {
    const monitor = new PerformanceMonitor();
    feed(monitor, 1 / 32, 32); // 1 s at 32 FPS
    expect(monitor.getFps()).toBeCloseTo(32, 5);
    expect(monitor.getFrameTimeMs()).toBeCloseTo(1000 / 32, 5);
    expect(monitor.getFrameTimeMs()).toBeCloseTo(1000 / monitor.getFps(), 9);
    expect(monitor.getFrameCount()).toBe(32);
    expect(monitor.getTotalElapsed()).toBeCloseTo(1, 10);
    expect(monitor.renderDistance).toBe(500);
    expect(monitor.shadowsEnabled).toBe(true);
  });

  it('only publishes FPS once a 0.5 s window closes', () => {
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.05, 9); // 0.45 s: window still open
    expect(monitor.getFps()).toBe(60);
    monitor.sample(0.05); // 0.5 s: window closes at 20 FPS
    expect(monitor.getFps()).toBeCloseTo(20, 9);
    expect(monitor.getFrameTimeMs()).toBeCloseTo(50, 9);
  });

  it('accepts a frame of exactly 1 s but ignores anything longer', () => {
    const monitor = new PerformanceMonitor();
    monitor.sample(1);
    expect(monitor.getFrameCount()).toBe(1);
    expect(monitor.getFps()).toBeCloseTo(1, 9);
    monitor.sample(1.0001);
    monitor.sample(5);
    expect(monitor.getFrameCount()).toBe(1);
    expect(monitor.getTotalElapsed()).toBe(1);
  });

  it('ignores invalid deltas', () => {
    const monitor = new PerformanceMonitor();
    for (const dt of [0, -1 / 60, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      monitor.sample(dt);
    }
    expect(monitor.getFrameCount()).toBe(0);
    expect(monitor.getTotalElapsed()).toBe(0);
    expect(monitor.getFps()).toBe(60);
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
});

describe('PerformanceMonitor adaptive quality', () => {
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
    feed(monitor, 0.05, 80); // bottom of the ladder: stays put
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
    feed(monitor, 1 / 64, 64 * 4);
    expect(monitor.renderDistance).toBe(350);
    feed(monitor, 1 / 64, 64 * 4);
    expect(monitor.renderDistance).toBe(500);
    feed(monitor, 1 / 64, 64 * 4); // top of the ladder: stays put
    expect(monitor.renderDistance).toBe(500);
    expect(monitor.shadowsEnabled).toBe(true);
  });

  it('does not degrade at exactly 30 FPS or recover at exactly 50 FPS', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 1 / 30, 30 * 5);
    expect(monitor.getFps()).toBeCloseTo(30, 3);
    expect(monitor.renderDistance).toBe(500);

    feed(monitor, 0.05, 40); // degrade one rung at 20 FPS
    expect(monitor.renderDistance).toBe(350);
    feed(monitor, 0.02, 50 * 6); // exactly 50 FPS is neutral, not recovery
    expect(monitor.getFps()).toBeCloseTo(50, 3);
    expect(monitor.renderDistance).toBe(350);
  });

  it('neutral-band FPS resets the degrade timer', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.05, 30); // 1.5 s low
    feed(monitor, 0.025, 20); // 0.5 s at 40 FPS: neutral, timer resets
    feed(monitor, 0.05, 30); // another 1.5 s low: still not 2 s sustained
    expect(monitor.renderDistance).toBe(500);
    feed(monitor, 0.05, 10); // now 2 s sustained
    expect(monitor.renderDistance).toBe(350);
  });

  it('high FPS resets the degrade timer and vice versa', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.05, 30); // 1.5 s low
    feed(monitor, 1 / 64, 64); // 1 s high: low timer resets
    feed(monitor, 0.05, 30); // 1.5 s low again
    expect(monitor.renderDistance).toBe(500);
    feed(monitor, 0.05, 10);
    expect(monitor.renderDistance).toBe(350);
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

describe('PerformanceMonitor logging', () => {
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
    expect(line).toContain('320 frames');
  });

  it('keeps the log cadence from drifting when frames overshoot', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.3, 17); // 5.1 s: first log, 0.1 s carried over
    expect(info).toHaveBeenCalledTimes(1);
    feed(monitor, 0.3, 16); // +4.8 s = 4.9 s since log: not yet
    expect(info).toHaveBeenCalledTimes(1);
    feed(monitor, 0.3, 1); // +0.3 s crosses 5 s thanks to the carry
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('logs the degraded quality state', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const monitor = new PerformanceMonitor();
    feed(monitor, 0.05, 200); // 10 s at 20 FPS: fully degraded, two logs
    const line = String(info.mock.calls[info.mock.calls.length - 1][0]);
    expect(line).toContain('20.0 FPS');
    expect(line).toContain('road distance 180 m');
    expect(line).toContain('shadows off');
  });
});
