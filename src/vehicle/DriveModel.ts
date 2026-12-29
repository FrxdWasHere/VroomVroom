/**
 * DriveModel - Lightweight arcade racing drive model.
 *
 * Longitudinal: throttle/brake/reverse with aero drag, engine braking and an
 * off-road penalty that applies under power too (not just while coasting).
 * Brake wins over throttle when both are held, and braking/reversing stops
 * cleanly at zero instead of jumping through it in one step.
 *
 * Steering: bicycle model whose lock is speed-sensitive in the physically
 * consistent way - the limit is the angle that produces the capped lateral
 * acceleration at the current speed (delta ~ atan(a * wheelbase / v^2)), so
 * full lock at speed yaws the car exactly as much as the front wheels show.
 * Steering at a standstill turns the front wheels but never the heading.
 *
 * Gear/RPM: ratio model. Each gear has a top speed at redline; RPM is
 * proportional to road speed within the gear, so upshifts drop RPM by the
 * ratio step. Part-throttle shifts earlier (automatic-style), full throttle
 * holds each gear to redline.
 */

import { wrapAngle } from '../utils/CoordinateConverter';
import { VEHICLE_DIMENSIONS } from './VehicleDimensions';

export interface DriveConfig {
  /** Top speed in meters per second (44.4 m/s = 160 km/h). */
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
  maxSpeed: 44.4,
  reverseSpeed: 8,
  engineAccel: 9,
  brakeDecel: 18,
  reverseAccel: 4.5,
  // Must match the 3D model's axles; shared constant, not a copy.
  wheelbase: VEHICLE_DIMENSIONS.wheelbase,
  maxSteerAngle: 0.55,
  steerSpeed: 6.5,
  maxLateralAccel: 8.5,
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
  /** Smoothed yaw rate (rad/s) actually applied to heading. */
  yawRate: number;
  /** Steering angular velocity for the critically-damped steer spring. */
  steerVelocity: number;
}

export function createDriveState(heading = 0): DriveState {
  return {
    speed: 0,
    heading: Number.isFinite(heading) ? wrapAngle(heading) : 0,
    steerAngle: 0,
    throttle: 0,
    yawRate: 0,
    steerVelocity: 0,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Steering lock available at a speed. Full lock (31.5 degrees) for parking,
 * shrinking with v^2 so the resulting lateral acceleration stays at the cap:
 * about 17 degrees at 30 km/h, 5 degrees at 60 km/h, 1.7 degrees at
 * 120 km/h. Monotonically decreasing in |speed|.
 */
export function steerLimitForSpeed(
  speedMs: number,
  config: DriveConfig = DRIVE_CONFIG,
): number {
  const speedAbs = Math.abs(finiteOr(speedMs, 0));
  if (speedAbs < 0.01) return config.maxSteerAngle;
  const latLimited = Math.atan(
    (config.maxLateralAccel * config.wheelbase) / (speedAbs * speedAbs),
  );
  return Math.min(config.maxSteerAngle, latLimited);
}

/**
 * Steering input from held keys: A/D and Left/Right arrows steer (the
 * shipped controls); holding both directions cancels out. Steering only -
 * this never rotates the camera (locked POV, A/D rule).
 */
export function steerInputFromKeys(keys: Iterable<string>): number {
  let left = false;
  let right = false;
  for (const key of keys) {
    const normalized = key.toLowerCase();
    if (normalized === 'a' || normalized === 'arrowleft') left = true;
    else if (normalized === 'd' || normalized === 'arrowright') right = true;
  }
  return (right ? 1 : 0) - (left ? 1 : 0);
}

/**
 * Distance from a road centerline to the center of its right-hand lane
 * (right-hand traffic: the outermost lane on the driver's right). For a
 * 6 m two-lane road that is 1.5 m, for 7 m it is 1.75 m, and for a 14 m
 * four-lane road it is 5.25 m - a fixed offset would put the car in an
 * inner lane on wide roads. Falls back to a typical two-lane offset when
 * the road geometry is unknown/invalid.
 */
export function rightLaneOffsetMeters(roadWidth: number, laneCount?: number): number {
  if (!Number.isFinite(roadWidth) || roadWidth <= 0) return 1.65;
  const lanes =
    laneCount !== undefined && Number.isFinite(laneCount) && laneCount >= 1
      ? Math.round(laneCount)
      : Math.max(2, Math.round(roadWidth / 3.5));
  const laneWidth = roadWidth / lanes;
  const offset = roadWidth / 2 - laneWidth / 2;
  // Keep the whole car on the road even if a lane is narrower than the car.
  const maxOffset = Math.max(0, roadWidth / 2 - VEHICLE_DIMENSIONS.width / 2);
  return clamp(offset, 0, maxOffset);
}

/**
 * Turn `heading` toward the road direction, choosing the road direction
 * (angle or angle + PI) that faces the way the car already faces, and
 * optionally capping how far it may turn in this call. Callers that snap
 * the car onto a road can use this to keep the visual heading aligned with
 * the road instead of pointing diagonally across it, while still letting
 * steering bias which segment is chosen at an intersection.
 */
export function alignHeadingToRoad(
  heading: number,
  roadAngle: number,
  maxTurnRad = Number.POSITIVE_INFINITY,
): number {
  const current = finiteOr(heading, 0);
  if (!Number.isFinite(roadAngle)) return wrapAngle(current);
  const oriented =
    Math.cos(roadAngle - current) < 0 ? roadAngle + Math.PI : roadAngle;
  const delta = wrapAngle(oriented - current);
  const cap = Number.isFinite(maxTurnRad) ? Math.abs(maxTurnRad) : Math.abs(delta);
  return wrapAngle(current + clamp(delta, -cap, cap));
}

/** Decelerate toward zero by `amount` m/s without crossing it. */
function decayTowardZero(speed: number, amount: number): number {
  if (speed > 0) return Math.max(0, speed - amount);
  if (speed < 0) return Math.min(0, speed + amount);
  return 0;
}

/**
 * Advance the driving model by one step. Returns the step actually applied
 * (dt clamped to [0, 0.1]) so callers integrate position with the same dt
 * the physics used. Steering only changes the heading while the vehicle
 * moves, so holding A or D at a standstill does not spin the vehicle or
 * swing the camera - the front wheels still turn visually.
 */
export function stepDrive(
  state: DriveState,
  input: DriveInput,
  dt: number,
  config: DriveConfig = DRIVE_CONFIG,
): number {
  const step = clamp(finiteOr(dt, 0), 0, 0.1);
  if (step <= 0) return 0;

  // Sanitize state so one bad frame can never poison the run with NaN.
  state.speed = clamp(finiteOr(state.speed, 0), -config.reverseSpeed, config.maxSpeed);
  state.heading = wrapAngle(finiteOr(state.heading, 0));
  state.steerAngle = clamp(finiteOr(state.steerAngle, 0), -config.maxSteerAngle, config.maxSteerAngle);
  state.throttle = clamp(finiteOr(state.throttle, 0), 0, 1);
  state.yawRate = finiteOr(state.yawRate, 0);
  state.steerVelocity = finiteOr(state.steerVelocity, 0);

  const steerInput = clamp(finiteOr(input.steer, 0), -1, 1);
  // Brake wins when both pedals are held.
  const braking = input.brake;
  const accelerating = input.accelerate && !braking;
  const grip = input.onRoad ? 1 : 0.7;

  // Longitudinal control
  if (braking) {
    state.throttle = Math.max(0, state.throttle - step * 10);
    if (state.speed > 0) {
      // Stop exactly at zero; reversing starts on the next step.
      state.speed = Math.max(0, state.speed - config.brakeDecel * grip * step);
    } else {
      state.speed -= config.reverseAccel * grip * step;
    }
  } else if (accelerating) {
    state.throttle = Math.min(1, state.throttle + step * 6);
    if (state.speed < 0) {
      state.speed = Math.min(0, state.speed + config.brakeDecel * grip * step);
    } else {
      const speedFraction = state.speed / config.maxSpeed;
      const taper = 1 - speedFraction * speedFraction * 0.6;
      const surfaceFactor = input.onRoad ? 1 : 0.45;
      state.speed += config.engineAccel * taper * surfaceFactor * step;
    }
  } else {
    state.throttle = Math.max(0, state.throttle - step * 4);
    // Engine braking while coasting (in addition to drag below).
    state.speed = decayTowardZero(state.speed, 1.1 * step);
  }

  // Aero + rolling drag, plus a heavy off-road penalty that applies under
  // power and braking too, capping off-road speed well below road speed.
  const aero = 0.0018 * state.speed * Math.abs(state.speed);
  const rolling = 0.12;
  // Off-road penalty must stay below reverse drive (reverseAccel * grip),
  // otherwise a car that drove in forwards can never reverse back out:
  // the drag decay would cancel reverse acceleration exactly at zero.
  const offRoad = input.onRoad ? 0 : braking && state.speed <= 0 ? Math.min(3.2, config.reverseAccel * grip * 0.55) : 3.2;
  const dragDecel = Math.abs(aero) + rolling + offRoad;
  // While braking toward a stop the brake already accounts for the stop;
  // drag must not push the car into reverse.
  state.speed = decayTowardZero(state.speed, dragDecel * step);
  if (!accelerating && !braking && Math.abs(state.speed) < 0.15) {
    state.speed = 0;
  }
  state.speed = clamp(state.speed, -config.reverseSpeed, config.maxSpeed);

  // Steering (speed-sensitive lock; see steerLimitForSpeed)
  const speedAbs = Math.abs(state.speed);
  const targetSteer = steerInput * steerLimitForSpeed(state.speed, config);
  // Critically-damped spring toward target lock: steering winds on and
  // unwinds progressively (fluid turn-in / straightening) instead of the
  // old exponential snap, with no overshoot oscillation.
  const omega = config.steerSpeed;
  const accel = omega * omega * (targetSteer - state.steerAngle) - 2 * omega * state.steerVelocity;
  state.steerVelocity += accel * step;
  state.steerAngle = clamp(state.steerAngle + state.steerVelocity * step, -config.maxSteerAngle, config.maxSteerAngle);

  if (speedAbs > 0.05) {
    let targetYaw = (state.speed / config.wheelbase) * Math.tan(state.steerAngle);
    const maxYaw = (config.maxLateralAccel * grip) / Math.max(4, speedAbs);
    targetYaw = clamp(targetYaw, -maxYaw, maxYaw);
    // Low-pass yaw so heading change ramps in/out smoothly frame to frame.
    const yawAlpha = 1 - Math.exp(-7 * step);
    state.yawRate += (targetYaw - state.yawRate) * yawAlpha;
    state.heading = wrapAngle(state.heading + state.yawRate * step);
  } else {
    state.yawRate = 0;
  }
  return step;
}

export interface DrivetrainInfo {
  gear: string;
  rpm: number;
  /** 0..1 position on the tachometer. */
  rpmFraction: number;
  redline: boolean;
}

/** Road speed (km/h) at redline in each forward gear. Top gear tops out at
 *  the car's 160 km/h maximum, so every gear is reachable. */
export const GEAR_TOP_KMH: readonly number[] = [42, 64, 90, 118, 142, 160];

const IDLE_RPM = 900;
const MAX_RPM = 6800;
const REDLINE_RPM = 6200;
/** Reverse gear reaches redline at this road speed (km/h). */
const REVERSE_TOP_KMH = 32;

/**
 * Compute the gear and RPM reading for the HUD from speed and throttle.
 * RPM is proportional to road speed within a gear (fixed ratio), so it
 * climbs to redline, drops by the ratio step on upshift, and never exceeds
 * the limiter. Part throttle upshifts earlier; full throttle holds gears.
 * Pass the previous numeric gear for shift hysteresis (no hunting around a
 * shift point); without it the reading is a pure function of speed/throttle.
 */
export function computeDrivetrain(
  speedMs: number,
  throttle: number,
  previousGear?: number,
): DrivetrainInfo {
  const speed = finiteOr(speedMs, 0);
  const pedal = clamp(finiteOr(throttle, 0), 0, 1);
  const kmh = Math.abs(speed) * 3.6;
  const rpmFractionFrom = (rpm: number) => clamp((rpm - 800) / (MAX_RPM - 800), 0, 1);
  const info = (gear: string, rpm: number): DrivetrainInfo => {
    const clamped = clamp(rpm, IDLE_RPM, MAX_RPM);
    return {
      gear,
      rpm: Math.round(clamped),
      rpmFraction: rpmFractionFrom(clamped),
      redline: clamped >= REDLINE_RPM,
    };
  };

  if (speed < -0.05) {
    return info('R', IDLE_RPM + (MAX_RPM - IDLE_RPM) * clamp(kmh / REVERSE_TOP_KMH, 0, 1));
  }
  if (kmh < 0.8 && pedal < 0.05) {
    return info('N', IDLE_RPM);
  }

  // Effective shift point: 55% of the gear's top speed at no throttle,
  // redline at full throttle.
  const shiftFraction = 0.55 + 0.45 * pedal;
  let gearIndex = GEAR_TOP_KMH.length - 1;
  for (let i = 0; i < GEAR_TOP_KMH.length; i++) {
    if (kmh <= GEAR_TOP_KMH[i] * shiftFraction) {
      gearIndex = i;
      break;
    }
  }

  if (
    previousGear !== undefined &&
    Number.isInteger(previousGear) &&
    previousGear >= 1 &&
    previousGear <= GEAR_TOP_KMH.length
  ) {
    const prevIndex = previousGear - 1;
    if (
      gearIndex > prevIndex &&
      kmh <= GEAR_TOP_KMH[prevIndex] * shiftFraction * 1.08
    ) {
      // Hold the previous gear through a small band above the shift point
      // so a wavering throttle does not hunt between gears, but still
      // upshift on a sustained lift-off.
      gearIndex = prevIndex;
    } else if (
      gearIndex < prevIndex &&
      kmh >= GEAR_TOP_KMH[gearIndex] * shiftFraction * 0.82
    ) {
      // Downshift only well below the shift point.
      gearIndex = prevIndex;
    }
  }

  const ratioRpm = (MAX_RPM * kmh) / GEAR_TOP_KMH[gearIndex];
  // Launch: revs rise with the pedal while the clutch engages (first
  // few km/h), then the fixed gear ratio takes over.
  const launchRpm = IDLE_RPM + pedal * 2400 * clamp(1 - kmh / 3, 0, 1);
  return info(String(gearIndex + 1), Math.max(ratioRpm, launchRpm, IDLE_RPM));
}

/**
 * Lane-keeping assist steer (-1..1) like a real driving game: pure-pursuit
 * toward a point in the lane ahead. lateralErrorMeters > 0 means the lane
 * center is to the car's right; headingErrorRad > 0 means the road bends
 * right of the nose. Returns 0 at a standstill (assist never spins the car
 * or swings the camera), and fades with speed so it guides rather than rails.
 */
export function laneAssistSteer(lateralErrorMeters: number, headingErrorRad: number, speedMs: number): number {
  const signedSpeed = finiteOr(speedMs, 0);
  // Forward only: pure-pursuit geometry is sign-unstable in reverse, so
  // reversing is fully manual (assist returns exactly 0).
  if (signedSpeed < 1) return 0;
  const speed = signedSpeed;
  const lateral = finiteOr(lateralErrorMeters, 0);
  const headingErr = wrapAngle(finiteOr(headingErrorRad, 0));
  const lookahead = 6 + speed * 0.55; // meters, grows with speed
  const pursuit = Math.atan2(lateral, lookahead);
  // Continuous gain (was stepped 2.4/1.9/1.5, a 21% target jump at each
  // threshold): 2.4 at crawl easing to 1.5 at speed.
  const gain = 1.5 + 0.9 * Math.exp(-speed / 9);
  return clamp((pursuit + headingErr * 0.55) * gain, -0.65, 0.65);
}
