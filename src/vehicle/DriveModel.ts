/**
 * DriveModel - Lightweight arcade driving model.
 *
 * Speed and heading are simulated with a simple bicycle steering model and a
 * speed-dependent steering limit. The gear and RPM values are visual readings
 * derived from speed (a simplified drivetrain), not a full engine simulation.
 */

import { wrapAngle } from '../utils/CoordinateConverter';

export interface DriveConfig {
  /** Top speed in meters per second (about 120 km/h). */
  maxSpeed: number;
  /** Reverse speed limit in meters per second. */
  reverseSpeed: number;
  engineAccel: number;
  brakeDecel: number;
  reverseAccel: number;
  wheelbase: number;
  maxSteerAngle: number;
  steerSpeed: number;
  maxLateralAccel: number;
}

export const DRIVE_CONFIG: DriveConfig = {
  maxSpeed: 33.4,
  reverseSpeed: 8,
  engineAccel: 8.5,
  brakeDecel: 16,
  reverseAccel: 4.5,
  wheelbase: 2.65,
  maxSteerAngle: 0.55,
  steerSpeed: 9,
  maxLateralAccel: 7.5,
};

export interface DriveInput {
  accelerate: boolean;
  brake: boolean;
  /** -1 = full left, +1 = full right, 0 = straight. */
  steer: number;
  onRoad: boolean;
}

export interface DriveState {
  /** Signed speed in m/s (+ forward, - reverse). */
  speed: number;
  /** Heading in radians: 0 = north, +PI/2 = east. */
  heading: number;
  /** Current front wheel angle in radians. + is right. */
  steerAngle: number;
  /** 0..1 throttle amount, used for the RPM display. */
  throttle: number;
}

export function createDriveState(heading = 0): DriveState {
  return { speed: 0, heading, steerAngle: 0, throttle: 0 };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Advance the driving model by one step.
 * Steering only changes the heading while the vehicle moves, so holding A or D
 * at a standstill does not spin the vehicle or swing the camera.
 */
export function stepDrive(
  state: DriveState,
  input: DriveInput,
  dt: number,
  config: DriveConfig = DRIVE_CONFIG,
): void {
  const step = clamp(dt, 0, 0.1);
  if (step <= 0) return;
  const steerInput = clamp(input.steer, -1, 1);

  // Longitudinal control
  if (input.accelerate) {
    state.throttle = Math.min(1, state.throttle + step * 6);
    if (state.speed < -0.2) {
      state.speed += config.brakeDecel * step;
    } else {
      const headroom = 1 - Math.pow(state.speed / config.maxSpeed, 2) * 0.85;
      state.speed += config.engineAccel * Math.max(0.15, headroom) * step;
    }
  } else if (input.brake) {
    state.throttle = 0;
    if (state.speed > 0.4) {
      state.speed -= config.brakeDecel * step;
    } else {
      state.speed -= config.reverseAccel * step;
    }
  } else {
    state.throttle = Math.max(0, state.throttle - step * 4);
  }

  // Rolling resistance and drag; off-road slows the vehicle much faster.
  const surfaceDrag = input.onRoad ? 0.55 : 2.2;
  const drag = input.accelerate || input.brake ? 0.05 : surfaceDrag;
  state.speed -= state.speed * drag * step;
  if (!input.accelerate && !input.brake && Math.abs(state.speed) < 0.2) {
    state.speed = 0;
  }
  state.speed = clamp(state.speed, -config.reverseSpeed, config.maxSpeed);

  // Steering (less lock at higher speed)
  const speedAbs = Math.abs(state.speed);
  const steerLimit = config.maxSteerAngle * (6 / (6 + speedAbs));
  const targetSteer = steerInput * steerLimit;
  const steerAlpha = 1 - Math.exp(-config.steerSpeed * step);
  state.steerAngle += (targetSteer - state.steerAngle) * steerAlpha;

  if (speedAbs > 0.05) {
    let yawRate = (state.speed / config.wheelbase) * Math.tan(state.steerAngle);
    const maxYaw = config.maxLateralAccel / Math.max(4, speedAbs);
    yawRate = clamp(yawRate, -maxYaw, maxYaw);
    state.heading = wrapAngle(state.heading + yawRate * step);
  }
}

export interface DrivetrainInfo {
  gear: string;
  rpm: number;
  /** 0..1 position on the tachometer. */
  rpmFraction: number;
  redline: boolean;
}

/** Speed bands (km/h) for each simulated gear. */
const GEAR_BANDS: Array<[number, number]> = [
  [0, 26],
  [22, 46],
  [40, 70],
  [62, 94],
  [86, 120],
  [110, 165],
];

const IDLE_RPM = 900;
const MAX_RPM = 6800;
const REDLINE_RPM = 6000;

/**
 * Compute the gear and RPM reading for the HUD from the current speed.
 */
export function computeDrivetrain(speedMs: number, throttle: number): DrivetrainInfo {
  const kmh = Math.abs(speedMs) * 3.6;
  const rpmFractionFrom = (rpm: number) => clamp((rpm - 800) / (MAX_RPM - 800), 0, 1);

  if (speedMs < -0.3) {
    const rpm = IDLE_RPM + Math.min(1, Math.abs(speedMs) / 8) * 2800 + throttle * 600;
    return { gear: 'R', rpm: Math.round(rpm), rpmFraction: rpmFractionFrom(rpm), redline: false };
  }
  if (kmh < 0.8 && throttle < 0.05) {
    return { gear: 'N', rpm: IDLE_RPM, rpmFraction: rpmFractionFrom(IDLE_RPM), redline: false };
  }

  let gearIndex = GEAR_BANDS.length - 1;
  for (let i = 0; i < GEAR_BANDS.length; i++) {
    if (kmh <= GEAR_BANDS[i][1]) {
      gearIndex = i;
      break;
    }
  }
  const [low, high] = GEAR_BANDS[gearIndex];
  const band = clamp((kmh - low) / Math.max(1, high - low), 0, 1);
  let rpm = 1100 + band * 5200;
  if (kmh < 2) rpm = IDLE_RPM + throttle * 1600;

  return {
    gear: String(gearIndex + 1),
    rpm: Math.round(rpm),
    rpmFraction: rpmFractionFrom(rpm),
    redline: rpm >= REDLINE_RPM,
  };
}
