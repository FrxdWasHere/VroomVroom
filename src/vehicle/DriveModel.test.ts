import { describe, expect, it } from 'vitest';
import {
  alignHeadingToRoad,
  computeDrivetrain,
  createDriveState,
  DRIVE_CONFIG,
  GEAR_TOP_KMH,
  rightLaneOffsetMeters,
  steerInputFromKeys,
  laneAssistSteer,
  steerLimitForSpeed,
  stepDrive,
  type DriveInput,
  type DriveState,
} from './DriveModel';
import { VEHICLE_DIMENSIONS } from './VehicleDimensions';

const DT = 1 / 60;
const input = (over: Partial<DriveInput> = {}): DriveInput => ({
  accelerate: false,
  brake: false,
  steer: 0,
  onRoad: true,
  ...over,
});
const run = (state: DriveState, over: Partial<DriveInput>, seconds: number, dt = DT) => {
  for (let t = 0; t < seconds - 1e-9; t += dt) stepDrive(state, input(over), dt);
  return state;
};

describe('config / scale', () => {
  it('physics wheelbase matches the 3D model axles', () => {
    expect(DRIVE_CONFIG.wheelbase).toBe(VEHICLE_DIMENSIONS.wheelbase);
    expect(VEHICLE_DIMENSIONS.rearAxleZ - VEHICLE_DIMENSIONS.frontAxleZ).toBeCloseTo(
      VEHICLE_DIMENSIONS.wheelbase,
      10,
    );
  });

  it('top gear top speed matches the drive top speed (every gear reachable)', () => {
    expect(GEAR_TOP_KMH[GEAR_TOP_KMH.length - 1]).toBeCloseTo(DRIVE_CONFIG.maxSpeed * 3.6, 0);
    for (let i = 1; i < GEAR_TOP_KMH.length; i++) {
      expect(GEAR_TOP_KMH[i]).toBeGreaterThan(GEAR_TOP_KMH[i - 1]);
    }
  });

  it('createDriveState wraps heading and rejects non-finite heading', () => {
    expect(createDriveState(Math.PI * 3).heading).toBeCloseTo(Math.PI, 10);
    expect(createDriveState(Number.NaN).heading).toBe(0);
    expect(createDriveState()).toMatchObject({ speed: 0, steerAngle: 0, throttle: 0, yawRate: 0 });
  });
});

describe('determinism / fixed-step friendliness', () => {
  it('identical input sequences produce bit-identical states', () => {
    const script = (s: DriveState) => {
      run(s, { accelerate: true, steer: 0.6 }, 1.5);
      run(s, { accelerate: true, steer: -0.4 }, 1);
      run(s, { brake: true, steer: 0.2 }, 0.8);
      run(s, {}, 0.5);
      return s;
    };
    expect(script(createDriveState(0.3))).toEqual(script(createDriveState(0.3)));
  });

  it('30 / 60 / 120 Hz frame rates integrate on the same substep grid', () => {
    const at = (dt: number) => run(createDriveState(), { accelerate: true, steer: 0.7 }, 2, dt);
    const s30 = at(1 / 30);
    const s60 = at(1 / 60);
    const s120 = at(1 / 120);
    expect(s30.speed).toBe(s60.speed);
    expect(s30.heading).toBe(s60.heading);
    expect(s30.steerAngle).toBe(s60.steerAngle);
    expect(s120.speed).toBe(s60.speed);
    expect(s120.heading).toBe(s60.heading);
  });

  it('irregular dt partitions land close to the fixed-step trajectory', () => {
    const fixed = run(createDriveState(), { accelerate: true, steer: 0.5 }, 2, DT);
    const irregular = createDriveState();
    let t = 0;
    const pattern = [0.008, 0.021, 0.013, 0.031, 0.004, 0.017];
    let i = 0;
    while (t < 2) {
      const dt = Math.min(pattern[i++ % pattern.length], 2 - t);
      stepDrive(irregular, input({ accelerate: true, steer: 0.5 }), dt);
      t += dt;
    }
    expect(irregular.speed).toBeCloseTo(fixed.speed, 1);
    expect(irregular.heading).toBeCloseTo(fixed.heading, 1);
  });
});

describe('throttle / brake', () => {
  it('accelerates to near top speed and never past it', () => {
    const s = run(createDriveState(), { accelerate: true }, 30);
    expect(s.speed).toBeGreaterThan(DRIVE_CONFIG.maxSpeed * 0.95);
    expect(s.speed).toBeLessThanOrEqual(DRIVE_CONFIG.maxSpeed);
    expect(s.throttle).toBe(1);
  });

  it('reaches 100 km/h in racing time', () => {
    const s = createDriveState();
    let t = 0;
    while (s.speed * 3.6 < 100 && t < 10) {
      stepDrive(s, input({ accelerate: true }), DT);
      t += DT;
    }
    expect(t).toBeLessThan(5);
  });

  it('low gears pull harder than top gear', () => {
    const launch = createDriveState();
    launch.throttle = 1;
    stepDrive(launch, input({ accelerate: true }), 0.1);
    const topGear = createDriveState();
    topGear.speed = 40;
    topGear.throttle = 1;
    const before = topGear.speed;
    stepDrive(topGear, input({ accelerate: true }), 0.1);
    expect(launch.speed).toBeGreaterThan((topGear.speed - before) * 2);
  });

  it('throttle ramps smoothly instead of switching on', () => {
    const s = createDriveState();
    stepDrive(s, input({ accelerate: true }), DT);
    expect(s.throttle).toBeGreaterThan(0);
    expect(s.throttle).toBeLessThan(0.2);
    run(s, { accelerate: true }, 1);
    expect(s.throttle).toBe(1);
    run(s, {}, 1);
    expect(s.throttle).toBe(0);
  });

  it('brakes to an exact stop, then reverses only on later steps', () => {
    const s = createDriveState();
    s.speed = 1; // one big step would previously jump to -0.8 m/s
    stepDrive(s, input({ brake: true }), 0.1);
    expect(s.speed).toBe(0);
    stepDrive(s, input({ brake: true }), DT);
    expect(s.speed).toBeLessThan(0);
    run(s, { brake: true }, 5);
    expect(s.speed).toBeGreaterThanOrEqual(-DRIVE_CONFIG.reverseSpeed);
    expect(s.speed).toBeLessThan(-DRIVE_CONFIG.reverseSpeed * 0.8);
  });

  it('brake wins over throttle when both are held', () => {
    const s = createDriveState();
    s.speed = 20;
    s.throttle = 1;
    run(s, { accelerate: true, brake: true }, 0.5);
    expect(s.speed).toBeLessThan(12);
    expect(s.throttle).toBeLessThan(0.2);
  });

  it('accelerating out of reverse stops at zero before going forward', () => {
    const s = createDriveState();
    s.speed = -1;
    stepDrive(s, input({ accelerate: true }), 0.1);
    expect(s.speed).toBe(0);
    run(s, { accelerate: true }, 0.5);
    expect(s.speed).toBeGreaterThan(0);
  });

  it('coasts down gently instead of stopping like a brake, and settles at 0', () => {
    const s = createDriveState();
    s.speed = 30;
    run(s, {}, 1);
    expect(s.speed).toBeGreaterThan(24);
    expect(s.speed).toBeLessThan(30);
    const creeping = createDriveState();
    creeping.speed = 0.1;
    run(creeping, {}, 1);
    expect(creeping.speed).toBe(0);
  });

  it('off-road caps speed under power, not just while coasting', () => {
    const road = run(createDriveState(), { accelerate: true, onRoad: true }, 12);
    const off = run(createDriveState(), { accelerate: true, onRoad: false }, 12);
    expect(off.speed * 3.6).toBeLessThan(70);
    expect(off.speed).toBeLessThan(road.speed * 0.6);
  });

  it('can always reverse back out of off-road', () => {
    const s = run(createDriveState(), { brake: true, onRoad: false }, 2);
    expect(s.speed).toBeLessThan(-1);
  });

  it('hard cornering scrubs speed versus driving straight', () => {
    const straight = createDriveState();
    straight.speed = 20;
    run(straight, { accelerate: true }, 1);
    const cornering = createDriveState();
    cornering.speed = 20;
    cornering.steerAngle = steerLimitForSpeed(20);
    run(cornering, { accelerate: true, steer: 1 }, 1);
    expect(cornering.speed).toBeLessThan(straight.speed);
    expect(Math.abs(cornering.heading)).toBeGreaterThan(0.2);
  });

  it('returns the applied (clamped) dt and survives non-finite input', () => {
    const s = createDriveState();
    expect(stepDrive(s, input({ accelerate: true }), 5)).toBe(0.1);
    expect(stepDrive(s, input({ steer: Number.NaN }), Number.NaN)).toBe(0);
    expect(stepDrive(s, input({ accelerate: true }), -1)).toBe(0);
    s.speed = Number.NaN;
    s.heading = Number.POSITIVE_INFINITY;
    s.steerAngle = Number.NaN;
    stepDrive(s, input({ accelerate: true, steer: Number.NaN }), DT);
    expect(Number.isFinite(s.speed)).toBe(true);
    expect(Number.isFinite(s.heading)).toBe(true);
    expect(Number.isFinite(s.steerAngle)).toBe(true);
  });

  it('respects a custom config', () => {
    const config = { ...DRIVE_CONFIG, maxSpeed: 10, reverseSpeed: 2 };
    const s = createDriveState();
    for (let t = 0; t < 10; t += DT) stepDrive(s, input({ accelerate: true }), DT, config);
    expect(s.speed).toBeLessThanOrEqual(10);
    expect(s.speed).toBeGreaterThan(9);
  });
});

describe('steering input (A/D only)', () => {
  it('A steers left, D steers right, both cancel, case-insensitive', () => {
    expect(steerInputFromKeys(new Set(['d']))).toBe(1);
    expect(steerInputFromKeys(new Set(['A']))).toBe(-1);
    expect(steerInputFromKeys(new Set(['a', 'd']))).toBe(0);
    expect(steerInputFromKeys([])).toBe(0);
    expect(steerInputFromKeys(['w', 's'])).toBe(0);
  });

  it('arrow keys do not steer', () => {
    expect(steerInputFromKeys(new Set(['arrowright']))).toBe(0);
    expect(steerInputFromKeys(new Set(['arrowleft']))).toBe(0);
    expect(steerInputFromKeys(new Set(['arrowleft', 'd']))).toBe(1);
  });

  it('accepts event.code values', () => {
    expect(steerInputFromKeys(new Set(['KeyD']))).toBe(1);
    expect(steerInputFromKeys(new Set(['KeyA']))).toBe(-1);
  });
});

describe('steering model', () => {
  it('lock shrinks monotonically with speed', () => {
    const speeds = [0, 3, 6, 8.3, 16.7, 33.3, 44.4];
    const limits = speeds.map((v) => steerLimitForSpeed(v));
    for (let i = 1; i < limits.length; i++) expect(limits[i]).toBeLessThanOrEqual(limits[i - 1]);
    expect(limits[3]).toBeLessThan(limits[2]);
    expect(limits[0]).toBeCloseTo(DRIVE_CONFIG.maxSteerAngle, 10);
    expect(steerLimitForSpeed(-16.7)).toBeCloseTo(steerLimitForSpeed(16.7), 10);
    expect(steerLimitForSpeed(Number.NaN)).toBeCloseTo(DRIVE_CONFIG.maxSteerAngle, 10);
    // ~5 degrees at 60 km/h, ~1.7 degrees at 120 km/h.
    expect(steerLimitForSpeed(60 / 3.6)).toBeGreaterThan(0.07);
    expect(steerLimitForSpeed(60 / 3.6)).toBeLessThan(0.1);
    expect(steerLimitForSpeed(120 / 3.6)).toBeLessThan(0.035);
  });

  it('heading is fixed at a standstill while the wheels still turn', () => {
    const s = run(createDriveState(0.7), { steer: 1 }, 1);
    expect(s.heading).toBeCloseTo(0.7, 10);
    expect(s.steerAngle).toBeGreaterThan(0.4);
    expect(s.yawRate).toBe(0);
  });

  it('D turns right (heading toward east), A turns left, reverse flips yaw', () => {
    const right = createDriveState();
    right.speed = 10;
    run(right, { steer: 1, accelerate: true }, 0.5);
    expect(right.heading).toBeGreaterThan(0.1);
    expect(right.steerAngle).toBeGreaterThan(0);

    const left = createDriveState();
    left.speed = 10;
    run(left, { steer: -1, accelerate: true }, 0.5);
    expect(left.heading).toBeLessThan(-0.1);

    const reversing = createDriveState();
    reversing.speed = -5;
    run(reversing, { steer: 1, brake: true }, 0.5);
    expect(reversing.heading).toBeLessThan(0);
  });

  it('full lock at speed stays within the lateral acceleration cap', () => {
    for (const speed of [8, 15, 25, 40]) {
      const s = createDriveState();
      s.speed = speed;
      s.steerAngle = steerLimitForSpeed(speed);
      run(s, { steer: 1, accelerate: true }, 0.5);
      expect(Math.abs(s.yawRate * s.speed)).toBeLessThanOrEqual(
        DRIVE_CONFIG.maxLateralAccel + 0.6,
      );
    }
  });

  it('critically damped: winds on without overshooting the target lock', () => {
    const s = createDriveState();
    let peak = 0;
    for (let i = 0; i < 120; i++) {
      stepDrive(s, input({ steer: 1 }), DT);
      peak = Math.max(peak, s.steerAngle);
    }
    expect(peak).toBeLessThanOrEqual(DRIVE_CONFIG.maxSteerAngle + 1e-9);
    expect(s.steerAngle).toBeCloseTo(DRIVE_CONFIG.maxSteerAngle, 3);
    expect(Math.abs(s.steerVelocity)).toBeLessThan(0.01);
  });

  it('self-centers faster than it winds on', () => {
    const winding = run(createDriveState(), { steer: 1 }, 0.15);
    const centering = createDriveState();
    centering.steerAngle = DRIVE_CONFIG.maxSteerAngle;
    run(centering, { steer: 0 }, 0.15);
    // Fraction of travel completed in the same time.
    const windFraction = winding.steerAngle / DRIVE_CONFIG.maxSteerAngle;
    const centerFraction = 1 - centering.steerAngle / DRIVE_CONFIG.maxSteerAngle;
    expect(centerFraction).toBeGreaterThan(windFraction);
    expect(centering.steerAngle).toBeGreaterThan(0); // no overshoot past center
  });

  it('partial steer input gives partial lock', () => {
    const half = run(createDriveState(), { steer: 0.5 }, 1);
    expect(half.steerAngle).toBeCloseTo(DRIVE_CONFIG.maxSteerAngle / 2, 2);
    const clamped = run(createDriveState(), { steer: 5 }, 1);
    expect(clamped.steerAngle).toBeLessThanOrEqual(DRIVE_CONFIG.maxSteerAngle);
  });

  it('heading stays wrapped after sustained turning', () => {
    const s = createDriveState();
    s.speed = 8;
    run(s, { steer: 1, accelerate: true }, 20);
    expect(s.heading).toBeGreaterThanOrEqual(-Math.PI);
    expect(s.heading).toBeLessThanOrEqual(Math.PI);
  });
});

describe('fluid turning', () => {
  it('yaw ramps smoothly with no frame-to-frame jerk spike on steer input/release', () => {
    const s = createDriveState(0);
    s.speed = 15;
    let prevYaw = 0;
    let maxJerk = 0;
    for (let i = 0; i < 240; i++) {
      const steer = i < 90 ? 1 : 0;
      stepDrive(s, { accelerate: true, brake: false, steer, onRoad: true }, DT);
      maxJerk = Math.max(maxJerk, Math.abs(s.yawRate - prevYaw));
      prevYaw = s.yawRate;
    }
    expect(maxJerk).toBeLessThan(0.08); // rad/s change per frame, progressive
    expect(Math.abs(s.yawRate)).toBeLessThan(0.05); // settles straight again
    expect(Math.abs(s.steerAngle)).toBeLessThan(0.05);
  });
});

describe('gear / RPM model', () => {
  it('neutral at rest, revs on launch, reverse gear in reverse', () => {
    expect(computeDrivetrain(0, 0)).toMatchObject({ gear: 'N', rpm: 900 });
    const launch = computeDrivetrain(0, 1);
    expect(launch.gear).toBe('1');
    expect(launch.rpm).toBeGreaterThan(2500);
    expect(computeDrivetrain(-4, 0).gear).toBe('R');
    expect(computeDrivetrain(-8, 0).rpm).toBeLessThanOrEqual(6800);
    expect(computeDrivetrain(-8, 0).rpm).toBeGreaterThan(computeDrivetrain(-2, 0).rpm);
  });

  it('RPM climbs within a gear and drops on upshift, never over the limiter', () => {
    let prevRpm = 0;
    let prevGear = '1';
    let sawDrop = false;
    const gearsSeen: string[] = [];
    for (let kmh = 5; kmh <= 160; kmh += 1) {
      const d = computeDrivetrain(kmh / 3.6, 1);
      expect(d.rpm).toBeLessThanOrEqual(6800);
      expect(d.rpm).toBeGreaterThanOrEqual(900);
      expect(d.rpmFraction).toBeGreaterThanOrEqual(0);
      expect(d.rpmFraction).toBeLessThanOrEqual(1);
      if (d.gear !== prevGear) gearsSeen.push(d.gear);
      if (d.gear === prevGear) expect(d.rpm).toBeGreaterThanOrEqual(prevRpm - 1);
      else if (d.rpm < prevRpm - 500) sawDrop = true;
      prevRpm = d.rpm;
      prevGear = d.gear;
    }
    expect(sawDrop).toBe(true);
    expect(prevGear).toBe('6');
    expect(gearsSeen).toEqual(['2', '3', '4', '5', '6']);
  });

  it('redlines near the top of first gear at full throttle', () => {
    expect(computeDrivetrain(41 / 3.6, 1).redline).toBe(true);
    expect(computeDrivetrain(20 / 3.6, 1).redline).toBe(false);
    expect(computeDrivetrain(160 / 3.6, 1).redline).toBe(true);
  });

  it('part throttle upshifts earlier than full throttle', () => {
    const cruise = computeDrivetrain(50 / 3.6, 0);
    const flatOut = computeDrivetrain(50 / 3.6, 1);
    expect(Number(cruise.gear)).toBeGreaterThan(Number(flatOut.gear));
    expect(cruise.rpm).toBeLessThan(flatOut.rpm);
  });

  it('previous-gear hysteresis holds gear through the shift band', () => {
    // 43 km/h full throttle is just past the 42 km/h 1->2 shift.
    expect(computeDrivetrain(43 / 3.6, 1).gear).toBe('2');
    expect(computeDrivetrain(43 / 3.6, 1, 1).gear).toBe('1');
    // A sustained lift-off still upshifts.
    expect(computeDrivetrain(30 / 3.6, 0, 1).gear).toBe('2');
    // Downshift hysteresis: holding 3rd slightly below its shift point.
    const held = computeDrivetrain(60 / 3.6, 1, 3);
    expect(held.gear).toBe('3');
    // Invalid previous gear is ignored, not trusted.
    expect(computeDrivetrain(43 / 3.6, 1, 99).gear).toBe('2');
    expect(computeDrivetrain(43 / 3.6, 1, 1.5).gear).toBe('2');
  });

  it('non-finite speed/throttle degrade to idle, not NaN', () => {
    const d = computeDrivetrain(Number.NaN, Number.NaN);
    expect(d.gear).toBe('N');
    expect(Number.isFinite(d.rpm)).toBe(true);
    expect(Number.isFinite(d.rpmFraction)).toBe(true);
  });
});

describe('right lane / heading alignment helpers', () => {
  it('right-lane center scales with road width and lanes', () => {
    expect(rightLaneOffsetMeters(6, 2)).toBeCloseTo(1.5, 10);
    expect(rightLaneOffsetMeters(7, 2)).toBeCloseTo(1.75, 10);
    expect(rightLaneOffsetMeters(14, 4)).toBeCloseTo(5.25, 10);
    expect(rightLaneOffsetMeters(14)).toBeCloseTo(5.25, 10);
    expect(rightLaneOffsetMeters(Number.NaN)).toBe(1.65);
    expect(rightLaneOffsetMeters(0)).toBe(1.65);
    expect(rightLaneOffsetMeters(-6, 2)).toBe(1.65);
    expect(rightLaneOffsetMeters(7, 0)).toBeCloseTo(1.75, 10); // invalid lanes -> inferred
  });

  it('keeps the whole car on a narrow road', () => {
    const offset = rightLaneOffsetMeters(3, 1);
    expect(offset + VEHICLE_DIMENSIONS.width / 2).toBeLessThanOrEqual(1.5 + 1e-9);
    expect(rightLaneOffsetMeters(1.5, 1)).toBe(0);
  });

  it('aligns heading to the road direction the car already faces', () => {
    expect(alignHeadingToRoad(1.2, -Math.PI / 2)).toBeCloseTo(Math.PI / 2, 10);
    expect(alignHeadingToRoad(-1.2, Math.PI / 2)).toBeCloseTo(-Math.PI / 2, 10);
    const partial = alignHeadingToRoad(0, Math.PI / 2, 0.1);
    expect(partial).toBeCloseTo(0.1, 10);
    expect(alignHeadingToRoad(0.4, Math.PI / 2, 0)).toBeCloseTo(0.4, 10);
    expect(alignHeadingToRoad(0, Math.PI / 2, -0.1)).toBeCloseTo(0.1, 10);
    expect(alignHeadingToRoad(0.4, Number.NaN)).toBeCloseTo(0.4, 10);
  });
});

describe('lane assist', () => {
  it('steers toward lane, zero at standstill and in reverse, bounded', () => {
    expect(laneAssistSteer(2, 0, 0)).toBe(0);
    expect(laneAssistSteer(2, 0, 0.5)).toBe(0);
    expect(laneAssistSteer(2, 0, -5)).toBe(0);
    expect(laneAssistSteer(2, 0, 15)).toBeGreaterThan(0);
    expect(laneAssistSteer(-2, 0, 15)).toBeLessThan(0);
    expect(Math.abs(laneAssistSteer(50, 1, 30))).toBeLessThanOrEqual(0.65);
    expect(laneAssistSteer(0, 0, 15)).toBe(0);
  });

  it('is symmetric and monotonic in lateral error', () => {
    expect(laneAssistSteer(-2, 0, 15)).toBeCloseTo(-laneAssistSteer(2, 0, 15), 12);
    let prev = -Infinity;
    for (const lateral of [-6, -3, -1, -0.2, 0, 0.2, 1, 3, 6]) {
      const steer = laneAssistSteer(lateral, 0, 15);
      expect(steer).toBeGreaterThanOrEqual(prev);
      prev = steer;
    }
  });

  it('heading error alone steers toward the road direction', () => {
    expect(laneAssistSteer(0, 0.2, 15)).toBeGreaterThan(0);
    expect(laneAssistSteer(0, -0.2, 15)).toBeLessThan(0);
  });

  it('fades in with speed instead of switching on', () => {
    const crawl = laneAssistSteer(2, 0, 1.5);
    const city = laneAssistSteer(2, 0, 10);
    expect(crawl).toBeGreaterThan(0);
    expect(crawl).toBeLessThan(city);
  });

  it('soft deadband ignores negligible error and non-finite input is safe', () => {
    expect(laneAssistSteer(0.001, 0, 15)).toBe(0);
    expect(laneAssistSteer(Number.NaN, Number.NaN, 15)).toBe(0);
    expect(laneAssistSteer(2, 0, Number.NaN)).toBe(0);
  });

  it('bounded across the whole operating envelope', () => {
    for (const speed of [1, 3, 8, 15, 25, 44.4]) {
      for (const lateral of [-20, -5, 0, 5, 20]) {
        for (const headingErr of [-1, -0.3, 0, 0.3, 1]) {
          expect(Math.abs(laneAssistSteer(lateral, headingErr, speed))).toBeLessThanOrEqual(0.65);
        }
      }
    }
  });
});
