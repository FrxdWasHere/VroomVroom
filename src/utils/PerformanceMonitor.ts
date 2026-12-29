/**
 * PerformanceMonitor - Frame time logging and adaptive quality.
 *
 * Implements tasks 5.6 (30+ FPS target), 5.7 (performance monitoring and
 * frame time logging) and the rollback strategy from the design document:
 * sustained FPS below 30 first shortens the road render distance in steps
 * (500 -> 350 -> 250 -> 180 m) and only then disables dynamic shadows
 * (task 6.3); sustained FPS above 50 restores them in reverse order.
 * Hysteresis (2 s to degrade, 4 s to recover) prevents quality flapping.
 * Ambient occlusion (task 6.4) is vertex-color/contact-shadow work with
 * negligible per-frame cost, so it is deliberately not a degrade lever.
 */

const LOG_INTERVAL_SECONDS = 5;
const SAMPLE_WINDOW_SECONDS = 0.5;
const LOW_FPS_THRESHOLD = 30;
const HIGH_FPS_THRESHOLD = 50;
const LOW_FPS_DEGRADE_SECONDS = 2;
const HIGH_FPS_RECOVER_SECONDS = 4;
const DISTANCE_LEVELS = [500, 350, 250, 180];
/**
 * Frames longer than this are ignored as tab-hidden / suspended gaps
 * rather than counted as rendering time (existing contract, covered by
 * the PerformanceMonitor tests in RoadPool.test.ts).
 */
const MAX_SAMPLED_DELTA_SECONDS = 1;
/** Tolerance so an exact-threshold rate is not misread through float error. */
const FPS_EPSILON = 1e-6;
/** Tolerance so nominal rates (e.g. 10 x 0.05 s) hit window thresholds. */
const TIME_EPSILON = 1e-9;

export class PerformanceMonitor {
  renderDistance = DISTANCE_LEVELS[0];
  shadowsEnabled = true;

  private fps = 60;
  private frameTimeMs = 16.67;
  private frames = 0;
  private sampleElapsed = 0;
  private logElapsed = 0;
  private lowFpsElapsed = 0;
  private highFpsElapsed = 0;
  private distanceLevel = 0;
  private frameCount = 0;
  private totalElapsed = 0;

  /** Feed one frame's real elapsed time (seconds). */
  sample(deltaTime: number): void {
    if (!Number.isFinite(deltaTime) || deltaTime <= 0 || deltaTime > MAX_SAMPLED_DELTA_SECONDS) return;

    const dt = deltaTime;
    this.frameCount++;
    this.totalElapsed += dt;
    this.frames++;
    this.sampleElapsed += dt;
    this.logElapsed += dt;

    if (this.sampleElapsed >= SAMPLE_WINDOW_SECONDS - TIME_EPSILON) {
      const windowElapsed = this.sampleElapsed;
      this.fps = this.frames / windowElapsed;
      // Mean frame time over the same window, so the logged FPS and
      // ms/frame always describe the same frames (1000 / fps).
      this.frameTimeMs = (windowElapsed / this.frames) * 1000;
      this.frames = 0;
      this.sampleElapsed = 0;

      // Accumulate the window's real duration, not the nominal 0.5 s:
      // at very low FPS a window overshoots (one 0.7 s frame is a whole
      // window), and crediting only 0.5 s would delay degradation.
      if (this.fps < LOW_FPS_THRESHOLD - FPS_EPSILON) {
        this.lowFpsElapsed += windowElapsed;
        this.highFpsElapsed = 0;
      } else if (this.fps > HIGH_FPS_THRESHOLD + FPS_EPSILON) {
        this.highFpsElapsed += windowElapsed;
        this.lowFpsElapsed = 0;
      } else {
        this.lowFpsElapsed = 0;
        this.highFpsElapsed = 0;
      }

      if (this.lowFpsElapsed >= LOW_FPS_DEGRADE_SECONDS - TIME_EPSILON) {
        this.lowFpsElapsed = 0;
        this.degrade();
      } else if (this.highFpsElapsed >= HIGH_FPS_RECOVER_SECONDS - TIME_EPSILON) {
        this.highFpsElapsed = 0;
        this.recover();
      }
    }

    if (this.logElapsed >= LOG_INTERVAL_SECONDS - TIME_EPSILON) {
      this.logElapsed = 0;
      console.info(
        `[Perf] ${this.fps.toFixed(1)} FPS · ${this.frameTimeMs.toFixed(1)} ms/frame · ` +
          `road distance ${this.renderDistance} m · shadows ${this.shadowsEnabled ? 'on' : 'off'} · ` +
          `${this.frameCount} frames`,
      );
    }
  }

  private degrade(): void {
    if (this.distanceLevel < DISTANCE_LEVELS.length - 1) {
      this.distanceLevel++;
      this.renderDistance = DISTANCE_LEVELS[this.distanceLevel];
    } else if (this.shadowsEnabled) {
      this.shadowsEnabled = false;
    }
  }

  private recover(): void {
    if (!this.shadowsEnabled) {
      this.shadowsEnabled = true;
      return;
    }
    if (this.distanceLevel > 0) {
      this.distanceLevel--;
      this.renderDistance = DISTANCE_LEVELS[this.distanceLevel];
    }
  }

  getFps(): number {
    return this.fps;
  }

  getFrameTimeMs(): number {
    return this.frameTimeMs;
  }

  getFrameCount(): number {
    return this.frameCount;
  }

  /** Total accepted frame time fed to sample() (ignored gaps excluded). */
  getTotalElapsed(): number {
    return this.totalElapsed;
  }
}
