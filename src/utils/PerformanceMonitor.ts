/**
 * PerformanceMonitor - Frame time logging and adaptive quality.
 *
 * Implements tasks 5.6 (30+ FPS target), 5.7 (performance monitoring and
 * frame time logging) and the rollback strategy from the design document.
 */

const LOG_INTERVAL_SECONDS = 5;
const SAMPLE_WINDOW_SECONDS = 0.5;
const LOW_FPS_THRESHOLD = 30;
const HIGH_FPS_THRESHOLD = 50;
const LOW_FPS_DEGRADE_SECONDS = 2;
const HIGH_FPS_RECOVER_SECONDS = 4;
const DISTANCE_LEVELS = [500, 350, 250, 180];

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
    if (!Number.isFinite(deltaTime) || deltaTime <= 0 || deltaTime > 1) return;

    this.frameCount++;
    this.totalElapsed += deltaTime;
    this.frames++;
    this.sampleElapsed += deltaTime;
    this.logElapsed += deltaTime;
    this.frameTimeMs += (deltaTime * 1000 - this.frameTimeMs) * 0.05;

    if (this.sampleElapsed >= SAMPLE_WINDOW_SECONDS) {
      this.fps = this.frames / this.sampleElapsed;
      this.frames = 0;
      this.sampleElapsed = 0;

      if (this.fps < LOW_FPS_THRESHOLD) {
        this.lowFpsElapsed += SAMPLE_WINDOW_SECONDS;
        this.highFpsElapsed = 0;
      } else if (this.fps > HIGH_FPS_THRESHOLD) {
        this.highFpsElapsed += SAMPLE_WINDOW_SECONDS;
        this.lowFpsElapsed = 0;
      } else {
        this.lowFpsElapsed = 0;
        this.highFpsElapsed = 0;
      }

      if (this.lowFpsElapsed >= LOW_FPS_DEGRADE_SECONDS) {
        this.lowFpsElapsed = 0;
        this.degrade();
      } else if (this.highFpsElapsed >= HIGH_FPS_RECOVER_SECONDS) {
        this.highFpsElapsed = 0;
        this.recover();
      }
    }

    if (this.logElapsed >= LOG_INTERVAL_SECONDS) {
      this.logElapsed = 0;
      console.info(
        `[Perf] ${this.fps.toFixed(1)} FPS · ${this.frameTimeMs.toFixed(1)} ms/frame · ` +
          `road distance ${this.renderDistance} m · shadows ${this.shadowsEnabled ? 'on' : 'off'}`,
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

  getTotalElapsed(): number {
    return this.totalElapsed;
  }
}
