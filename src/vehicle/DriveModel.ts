/**
 * DriveModel - Arcade racing drive model, pure and deterministic.
 *
 * The simulation has no clocks, no randomness and no I/O: the same state,
 * input sequence and dt sequence always produce bit-identical results.
 * `stepDrive` internally integrates at a fixed substep of at most 1/240 s,
 * so the common frame rates (1/30, 1/60, 1/120, 1/240) all land exactly on
 * the same substep grid and produce identical trajectories regardless of
 * render rate - the model is safe to drive from a fixed-step accumulator.
 *
 * Longitudinal: gear-aware engine force (lower gears punch harder, force
 * tapers toward top speed), brake/reverse with clean stops at zero (never
 * jumping through it in one step), brake wins over throttle, quadratic
 * aero drag, rolling resistance, engine braking while coasting, cornering
 * scrub, and an off-road penalty that applies under power too while still
 * letting the car reverse back out.
 *
 * Steering: bicycle model whose lock is speed-sensitive in the physically
 * consistent way - the limit is the angle that produces the capped lateral
 * acceleration at the current speed (delta ~ atan(a * wheelbase / v^2)), so
 * full lock at speed yaws the car exactly as much as the front wheels show.
 * The wheel angle itself follows the target lock through an exact
 * critically-damped spring (closed-form integration, no overshoot, stable
 * at any dt), with slightly faster self-centering than wind-on. Steering
 * at a standstill turns the front wheels but never the heading.
 *
 * Gear/RPM: ratio model. Each gear has a top speed at redline; RPM is
 * proportional to road speed within the gear, so upshifts drop RPM by the
 * ratio step. Part-throttle shifts earlier (automatic-style), full throttle
 * holds each gear to redline, and previous-gear hysteresis stops hunting.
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

/** Largest internal integration substep (seconds). See header: frame rates
 *  that are powers-of-two divisors of this grid integrate identically. */
const MAX_SUBSTEP = 1 / 240;
/** Largest dt a single stepDrive call will apply (tab-switch guard). */
const MAX_DT = 0.1;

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
 * 120 km/h. Monotonically decreasing in |speed|, symmetric in reverse.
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
 * Steering input from held keys: A steers left, D steers right, holding
 * both cancels out. A/D only - arrow keys deliberately do not steer (they
 * belong to the map / throttle-brake), and steering never rotates the
 * camera (locked POV rule). Case-insensitive; accepts both `event.key`
 * values ('a'/'d') and `event.code` values ('KeyA'/'KeyD').
 */
export function steerInputFromKeys(keys: Iterable<string>): number {
  let left = false;
  let right = false;
  for (const key of keys) {
    const normalized = key.toLowerCase();
    if (normalized === 'a' || normalized === 'keya') left = true;
    else if (normalized === 'd' || normalized === 'keyd') right = true;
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
 * steering bias which segment is chosen at an intersection. A non-finite
 * cap means "align fully"; a negative cap is treated as its magnitude.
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

/** Road speed (km/h) at redline in each forward gear. Top gear tops out at
 *  the car's 160 km/h maximum, so every gear is reachable. */
export const GEAR_TOP_KMH: readonly number[] = [42, 64, 90, 118, 142, 160];

/** Engine force multiplier per gear: short gears punch, tall gears cruise. */
const GEAR_FORCE: readonly number[] = [1.15, 1.05, 0.95, 0.85, 0.75, 0.65];

/**
 * Forward gear index (0-based) for a road speed and throttle opening.
 * Part throttle upshifts at 55% of the gear's top speed, full throttle
 * holds to redline - shared by the engine-force model and the RPM display
 * so the car pulls exactly as hard as the tachometer suggests.
 */
function gearIndexFor(kmh: number, throttle: number): number {
  const shiftFraction = 0.55 + 0.45 * clamp(throttle, 0, 1);
  for (let i = 0; i < GEAR_TOP_KMH.length; i++) {
    if (kmh <= GEAR_TOP_KMH[i] * shiftFraction) return i;
  }
  return GEAR_TOP_KMH.length - 1;
}

/**
 * One fixed substep of the simulation. `input` is pre-sanitized by
 * stepDrive; state fields are assumed finite on entry.
 */
interface StepContext {
  /** Set when braking/accelerating brought the car to a clean stop during
   *  this stepDrive call: it stays stopped for the rest of the call, so a
   *  single step can never jump through zero into reverse/forward. */
  holdAtZero: boolean;
}

function substep(
  state: DriveState,
  steerInput: number,
  accelerating: boolean,
  braking: boolean,
  onRoad: boolean,
  h: number,
  config: DriveConfig,
  context: StepContext,
): void {
  const grip = onRoad ? 1 : 0.7;

  // --- Throttle smoothing (pedal travel, not an on/off switch) ----------
  if (accelerating) {
    state.throttle = Math.min(1, state.throttle + h * 5.5);
  } else if (braking) {
    state.throttle = Math.max(0, state.throttle - h * 10);
  } else {
    state.throttle = Math.max(0, state.throttle - h * 4);
  }

  // --- Longitudinal control ---------------------------------------------
  if (context.holdAtZero) {
    state.speed = 0;
  } else if (braking) {
    if (state.speed > 0) {
      // Stop exactly at zero; reversing starts on the next stepDrive call.
      if (config.brakeDecel * grip * h >= state.speed) context.holdAtZero = true;
      state.speed = Math.max(0, state.speed - config.brakeDecel * grip * h);
    } else {
      state.speed -= config.reverseAccel * grip * h;
    }
  } else if (accelerating) {
    if (state.speed < 0) {
      // Accelerating out of reverse brakes to a clean stop first.
      if (config.brakeDecel * grip * h >= -state.speed) context.holdAtZero = true;
      state.speed = Math.min(0, state.speed + config.brakeDecel * grip * h);
    } else {
      const speedFraction = state.speed / config.maxSpeed;
      const taper = 1 - 0.55 * speedFraction * speedFraction;
      const gearForce = GEAR_FORCE[gearIndexFor(state.speed * 3.6, state.throttle)];
      const pedal = 0.35 + 0.65 * state.throttle;
      const surfaceFactor = onRoad ? 1 : 0.45;
      state.speed += config.engineAccel * gearForce * taper * pedal * surfaceFactor * h;
    }
  } else {
    // Engine braking while coasting (in addition to drag below), a little
    // stronger in low gears where the ratio multiplies it.
    const gear = gearIndexFor(Math.abs(state.speed) * 3.6, 0);
    const engineBrake = 0.8 + 0.5 * (1 - gear / (GEAR_TOP_KMH.length - 1));
    state.speed = decayTowardZero(state.speed, engineBrake * h);
  }

  // --- Drag: aero + rolling + cornering scrub + off-road penalty --------
  const aero = 0.0011 * state.speed * Math.abs(state.speed);
  const rolling = 0.12;
  // Hard cornering scrubs speed (tire slip), ~0.5 m/s^2 at the lateral cap.
  const lateralAccel = Math.abs(state.yawRate * state.speed);
  const scrub = 0.007 * lateralAccel * lateralAccel;
  // Off-road penalty must stay below reverse drive (reverseAccel * grip),
  // otherwise a car that drove in forwards can never reverse back out:
  // the drag decay would cancel reverse acceleration exactly at zero.
  const offRoad = onRoad
    ? 0
    : braking && state.speed <= 0
      ? Math.min(3.2, config.reverseAccel * grip * 0.55)
      : 3.2;
  const dragDecel = Math.abs(aero) + rolling + scrub + offRoad;
  // Drag only ever decays speed toward zero - it can never push the car
  // through a stop into the opposite direction.
  state.speed = decayTowardZero(state.speed, dragDecel * h);
  if (!accelerating && !braking && Math.abs(state.speed) < 0.15) {
    state.speed = 0;
  }
  state.speed = clamp(state.speed, -config.reverseSpeed, config.maxSpeed);

  // --- Steering: exact critically-damped spring toward target lock ------
  const targetSteer = steerInput * steerLimitForSpeed(state.speed, config);
  // Self-centering is a touch quicker than wind-on, like caster trail
  // pulling the wheels straight; both stay critically damped (no overshoot
  // past the target when starting from rest, no oscillation).
  const centering = Math.abs(targetSteer) < Math.abs(state.steerAngle);
  const omega = config.steerSpeed * (centering ? 1.3 : 1);
  const d0 = state.steerAngle - targetSteer;
  const v0 = state.steerVelocity;
  const decay = Math.exp(-omega * h);
  const drift = v0 + omega * d0;
  state.steerAngle = targetSteer + (d0 + drift * h) * decay;
  state.steerVelocity = (v0 - omega * drift * h) * decay;
  if (Math.abs(state.steerAngle) > config.maxSteerAngle) {
    state.steerAngle = clamp(state.steerAngle, -config.maxSteerAngle, config.maxSteerAngle);
    state.steerVelocity = 0;
  }

  // --- Yaw: bicycle model, lateral-acceleration capped, low-passed ------
  const speedAbs = Math.abs(state.speed);
  if (speedAbs > 0.05) {
    let targetYaw = (state.speed / config.wheelbase) * Math.tan(state.steerAngle);
    const maxYaw = (config.maxLateralAccel * grip) / Math.max(4, speedAbs);
    targetYaw = clamp(targetYaw, -maxYaw, maxYaw);
    // Exact exponential approach: yaw ramps in/out progressively, and the
    // result is independent of how dt is partitioned.
    const yawAlpha = 1 - Math.exp(-7 * h);
    state.yawRate += (targetYaw - state.yawRate) * yawAlpha;
    // Tire saturation: even while speed (and thus the cap) is changing,
    // the applied yaw rate never exceeds the lateral-acceleration limit.
    state.yawRate = clamp(state.yawRate, -maxYaw, maxYaw);
    state.heading = wrapAngle(state.heading + state.yawRate * h);
  } else {
    // Parked: heading is frozen (holding A/D never spins the car or swings
    // the camera); residual yaw rate just bleeds away.
    state.yawRate *= Math.exp(-7 * h);
    if (Math.abs(state.yawRate) < 1e-9) state.yawRate = 0;
  }
}

/**
 * Advance the driving model by one step. Returns the step actually applied
 * (dt clamped to [0, 0.1]) so callers integrate position with the same dt
 * the physics used. Internally substeps at <= 1/240 s (see header), so the
 * trajectory is deterministic and render-rate independent. Steering only
 * changes the heading while the vehicle moves, so holding A or D at a
 * standstill does not spin the vehicle - the front wheels still turn.
 */
export function stepDrive(
  state: DriveState,
  input: DriveInput,
  dt: number,
  config: DriveConfig = DRIVE_CONFIG,
): number {
  const step = clamp(finiteOr(dt, 0), 0, MAX_DT);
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

  const substeps = Math.max(1, Math.ceil(step / MAX_SUBSTEP - 1e-9));
  const h = step / substeps;
  const context: StepContext = { holdAtZero: false };
  for (let i = 0; i < substeps; i++) {
    substep(state, steerInput, accelerating, braking, input.onRoad, h, config, context);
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
  const info = (gear: string, rpm: number): DrivetrainInfo => {
    const clamped = clamp(rpm, IDLE_RPM, MAX_RPM);
    return {
      gear,
      rpm: Math.round(clamped),
      rpmFraction: clamp((clamped - 800) / (MAX_RPM - 800), 0, 1),
      redline: clamped >= REDLINE_RPM,
    };
  };

  if (speed < -0.05) {
    return info('R', IDLE_RPM + (MAX_RPM - IDLE_RPM) * clamp(kmh / REVERSE_TOP_KMH, 0, 1));
  }
  if (kmh < 0.8 && pedal < 0.05) {
    return info('N', IDLE_RPM);
  }

  const shiftFraction = 0.55 + 0.45 * pedal;
  let gearIndex = gearIndexFor(kmh, pedal);

  if (
    previousGear !== undefined &&
    Number.isInteger(previousGear) &&
    previousGear >= 1 &&
    previousGear <= GEAR_TOP_KMH.length
  ) {
    const prevIndex = previousGear - 1;
    if (gearIndex > prevIndex && kmh <= GEAR_TOP_KMH[prevIndex] * shiftFraction * 1.08) {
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
 * toward a point in the lane ahead, plus a heading-error term that damps
 * the approach so the car settles into the lane instead of weaving across
 * it. lateralErrorMeters > 0 means the lane center is to the car's right;
 * headingErrorRad > 0 means the road bends right of the nose.
 *
 * Forward only: pure-pursuit geometry is sign-unstable in reverse, so
 * reversing is fully manual (assist returns exactly 0), as is a standstill
 * (assist never spins the car or swings the camera). Authority fades in
 * smoothly from 1 to 5 m/s and the gain eases off with speed, so it guides
 * rather than rails; a small soft deadband stops hunting around center.
 */
export function laneAssistSteer(
  lateralErrorMeters: number,
  headingErrorRad: number,
  speedMs: number,
): number {
  const speed = finiteOr(speedMs, 0);
  if (speed < 1) return 0;
  const lateral = finiteOr(lateralErrorMeters, 0);
  const headingErr = wrapAngle(finiteOr(headingErrorRad, 0));

  // Lookahead grows with speed (roughly a fixed time headway), clamped so
  // parking-speed pursuit is still stable and highway pursuit stays local.
  const lookahead = clamp(5 + speed * 0.85, 6, 30);
  const pursuit = Math.atan2(lateral, lookahead);
  // Continuous gain: firm at crawl, gentle at speed.
  const gain = 1.35 + 1.05 * Math.exp(-speed / 10);
  let steer = (pursuit + headingErr * 0.55) * gain;

  // Soft deadband: shrink tiny commands to zero without a discontinuity.
  const deadband = 0.01;
  steer = Math.sign(steer) * Math.max(0, Math.abs(steer) - deadband);

  // Smooth authority fade-in between 1 and 5 m/s.
  const fadeT = clamp((speed - 1) / 4, 0, 1);
  const fade = fadeT * fadeT * (3 - 2 * fadeT);
  return clamp(steer * fade, -0.65, 0.65);
}
