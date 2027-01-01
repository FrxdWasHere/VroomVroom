/**
 * PerformanceMonitor — frame-time measurement and adaptive quality.
 *
 * The game targets 30+ FPS. When the frame rate stays low, quality is
 * traded away one rung at a time, cheapest-looking loss first: the road
 * render distance shrinks in steps (500 -> 350 -> 250 -> 180 m) and only
 * then do dynamic shadows switch off. When the frame rate recovers, the
 * rungs are restored in exact reverse order (shadows first).
 *
 * Hysteresis keeps quality from flapping: degradation needs 2 s sustained
 * below 30 FPS, recovery needs 4 s sustained above 50 FPS, and the neutral
 * band in between (30-50 FPS) resets both timers. Exactly 30 or exactly
 * 50 FPS is neutral — thresholds are strict.
 *
 * FPS is measured over 0.5 s windows. A window is credited with its real
 * duration, not the nominal 0.5 s, so at very low FPS (where one frame
 * can overshoot a whole window) degradation is not delayed.
 *
 * Frames longer than 1 s are ignored entirely: they are tab-hidden /
 * suspended gaps, not rendering time, and counting them would tank the
 * measured FPS and degrade quality for no reason.
 *
 * A summary line is logged every 5 s of accepted frame time.
 */

interface QualityRung {
  renderDistance: number;
  shadowsEnabled: boolean;
}

/** Best to worst. Index 0 is full quality. */
const QUALITY_LADDER: readonly QualityRung[] = [
  { renderDistance: 500, shadowsEnabled: true },
  { renderDistance: 350, shadowsEnabled: true },
  { renderDistance: 250, shadowsEnabled: true },
  { renderDistance: 180, shadowsEnabled: true },
  { renderDistance: 180, shadowsEnabled: false },
];

const SAMPLE_WINDOW_SECONDS = 0.5;
const LOG_INTERVAL_SECONDS = 5;
const LOW_FPS_THRESHOLD = 30;
const HIGH_FPS_THRESHOLD = 50;
const DEGRADE_AFTER_SECONDS = 2;
const RECOVER_AFTER_SECONDS = 4;
/** Longer frames are suspension gaps, not rendering (see header). */
const MAX_SAMPLED_DELTA_SECONDS = 1;
/** Tolerances so nominal rates hit thresholds despite float error. */
const FPS_EPSILON = 1e-6;
const TIME_EPSILON = 1e-9;

export class PerformanceMonitor {
  /** Current road render distance in meters (read by the road manager). */
  renderDistance = QUALITY_LADDER[0].renderDistance;
  /** Whether dynamic shadows should render (read by the scene). */
  shadowsEnabled = QUALITY_LADDER[0].shadowsEnabled;

  private rung = 0;
  private fps = 60;
  private frameTimeMs = 16.67;
  private frameCount = 0;
  private totalElapsed = 0;

  // Current measurement window.
  private windowFrames = 0;
  private windowElapsed = 0;
  // Sustained-time accumulators for the hysteresis timers.
  private lowFpsElapsed = 0;
  private highFpsElapsed = 0;
  private logElapsed = 0;

  /** Feed one frame's real elapsed time in seconds. */
  sample(deltaTime: number): void {
    if (!Number.isFinite(deltaTime) || deltaTime <= 0 || deltaTime > MAX_SAMPLED_DELTA_SECONDS) {
      return;
    }

    this.frameCount++;
    this.totalElapsed += deltaTime;
    this.windowFrames++;
    this.windowElapsed += deltaTime;
    this.logElapsed += deltaTime;

    if (this.windowElapsed >= SAMPLE_WINDOW_SECONDS - TIME_EPSILON) {
      this.closeWindow();
    }
    if (this.logElapsed >= LOG_INTERVAL_SECONDS - TIME_EPSILON) {
      // Keep the remainder so the cadence does not drift late over time.
      this.logElapsed -= LOG_INTERVAL_SECONDS;
      console.info(
        `[Perf] ${this.fps.toFixed(1)} FPS · ${this.frameTimeMs.toFixed(1)} ms/frame · ` +
          `road distance ${this.renderDistance} m · shadows ${this.shadowsEnabled ? 'on' : 'off'} · ` +
          `${this.frameCount} frames`,
      );
    }
  }

  /** Publish the finished window's FPS and advance the quality timers. */
  private closeWindow(): void {
    const elapsed = this.windowElapsed;
    this.fps = this.windowFrames / elapsed;
    // Mean frame time over the same window, so FPS and ms/frame always
    // describe the same frames (frameTimeMs === 1000 / fps).
    this.frameTimeMs = (elapsed / this.windowFrames) * 1000;
    this.windowFrames = 0;
    this.windowElapsed = 0;

    if (this.fps < LOW_FPS_THRESHOLD - FPS_EPSILON) {
      this.lowFpsElapsed += elapsed;
      this.highFpsElapsed = 0;
    } else if (this.fps > HIGH_FPS_THRESHOLD + FPS_EPSILON) {
      this.highFpsElapsed += elapsed;
      this.lowFpsElapsed = 0;
    } else {
      this.lowFpsElapsed = 0;
      this.highFpsElapsed = 0;
    }

    if (this.lowFpsElapsed >= DEGRADE_AFTER_SECONDS - TIME_EPSILON) {
      this.lowFpsElapsed = 0;
      this.stepQuality(+1);
    } else if (this.highFpsElapsed >= RECOVER_AFTER_SECONDS - TIME_EPSILON) {
      this.highFpsElapsed = 0;
      this.stepQuality(-1);
    }
  }

  /** Move one rung down (+1, worse) or up (-1, better), clamped to the ladder. */
  private stepQuality(direction: 1 | -1): void {
    const next = Math.min(QUALITY_LADDER.length - 1, Math.max(0, this.rung + direction));
    if (next === this.rung) return;
    this.rung = next;
    this.renderDistance = QUALITY_LADDER[next].renderDistance;
    this.shadowsEnabled = QUALITY_LADDER[next].shadowsEnabled;
  }

  /** FPS over the most recently closed measurement window. */
  getFps(): number {
    return this.fps;
  }

  /** Mean frame time (ms) over the most recently closed window. */
  getFrameTimeMs(): number {
    return this.frameTimeMs;
  }

  /** Accepted frames fed to sample() (ignored gaps excluded). */
  getFrameCount(): number {
    return this.frameCount;
  }

  /** Total accepted frame time in seconds (ignored gaps excluded). */
  getTotalElapsed(): number {
    return this.totalElapsed;
  }
}
