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
const run = (state: DriveState, over: Partial<DriveInput>, seconds: number) => {
  for (let t = 0; t < seconds; t += DT) stepDrive(state, input(over), DT);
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

  it('brakes to an exact stop, then reverses only on later steps', () => {
    const s = createDriveState();
    s.speed = 1; // one big step would previously jump to -0.8 m/s
    stepDrive(s, input({ brake: true }), 0.1);
    expect(s.speed).toBe(0);
    stepDrive(s, input({ brake: true }), DT);
    expect(s.speed).toBeLessThan(0);
    run(s, { brake: true }, 5);
    expect(s.speed).toBeGreaterThanOrEqual(-DRIVE_CONFIG.reverseSpeed);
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
  });

  it('coasts down gently instead of stopping like a brake', () => {
    const s = createDriveState();
    s.speed = 30;
    run(s, {}, 1);
    expect(s.speed).toBeGreaterThan(24);
    expect(s.speed).toBeLessThan(30);
  });

  it('off-road caps speed under power, not just while coasting', () => {
    const road = run(createDriveState(), { accelerate: true, onRoad: true }, 12);
    const off = run(createDriveState(), { accelerate: true, onRoad: false }, 12);
    expect(off.speed * 3.6).toBeLessThan(70);
    expect(off.speed).toBeLessThan(road.speed * 0.6);
  });

  it('returns the applied (clamped) dt and survives non-finite input', () => {
    const s = createDriveState();
    expect(stepDrive(s, input({ accelerate: true }), 5)).toBe(0.1);
    expect(stepDrive(s, input({ steer: Number.NaN }), Number.NaN)).toBe(0);
    s.speed = Number.NaN;
    stepDrive(s, input({ accelerate: true }), DT);
    expect(Number.isFinite(s.speed)).toBe(true);
    expect(Number.isFinite(s.heading)).toBe(true);
  });
});

describe('steering', () => {
  it('A/D only: arrows do not steer, both keys cancel, case-insensitive', () => {
    expect(steerInputFromKeys(new Set(['d']))).toBe(1);
    expect(steerInputFromKeys(new Set(['A']))).toBe(-1);
    expect(steerInputFromKeys(new Set(['arrowright']))).toBe(1);
    expect(steerInputFromKeys(new Set(['arrowleft', 'w']))).toBe(-1);
    expect(steerInputFromKeys(new Set(['a', 'd']))).toBe(0);
    expect(steerInputFromKeys([])).toBe(0);
  });

  it('lock shrinks monotonically with speed', () => {
    // Full lock holds to ~23 km/h (parking/city), then shrinks with v^2.
    const speeds = [0, 3, 6, 8.3, 16.7, 33.3, 44.4];
    const limits = speeds.map((v) => steerLimitForSpeed(v));
    for (let i = 1; i < limits.length; i++) expect(limits[i]).toBeLessThanOrEqual(limits[i - 1]);
    expect(limits[3]).toBeLessThan(limits[2]);
    expect(limits[0]).toBeCloseTo(DRIVE_CONFIG.maxSteerAngle, 10);
    expect(steerLimitForSpeed(-16.7)).toBeCloseTo(steerLimitForSpeed(16.7), 10);
  });

  it('heading is fixed at a standstill while the wheels still turn', () => {
    const s = run(createDriveState(0.7), { steer: 1 }, 1);
    expect(s.heading).toBeCloseTo(0.7, 10);
    expect(s.steerAngle).toBeGreaterThan(0.4);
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
      const before = s.heading;
      stepDrive(s, input({ steer: 1, accelerate: true }), DT);
      const yawRate = (s.heading - before) / DT;
      expect(Math.abs(yawRate * s.speed)).toBeLessThanOrEqual(
        DRIVE_CONFIG.maxLateralAccel + 0.6,
      );
    }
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
  });

  it('RPM climbs within a gear and drops on upshift, never over the limiter', () => {
    let prevRpm = 0;
    let prevGear = '1';
    let sawDrop = false;
    for (let kmh = 5; kmh <= 160; kmh += 1) {
      const d = computeDrivetrain(kmh / 3.6, 1);
      expect(d.rpm).toBeLessThanOrEqual(6800);
      expect(d.rpmFraction).toBeGreaterThanOrEqual(0);
      expect(d.rpmFraction).toBeLessThanOrEqual(1);
      if (d.gear === prevGear) expect(d.rpm).toBeGreaterThanOrEqual(prevRpm - 1);
      else if (d.rpm < prevRpm - 500) sawDrop = true;
      prevRpm = d.rpm;
      prevGear = d.gear;
    }
    expect(sawDrop).toBe(true);
    expect(prevGear).toBe('6');
  });

  it('redlines near the top of first gear at full throttle', () => {
    expect(computeDrivetrain(41 / 3.6, 1).redline).toBe(true);
    expect(computeDrivetrain(20 / 3.6, 1).redline).toBe(false);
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
  });

  it('non-finite speed/throttle degrade to idle, not NaN', () => {
    const d = computeDrivetrain(Number.NaN, Number.NaN);
    expect(d.gear).toBe('N');
    expect(Number.isFinite(d.rpm)).toBe(true);
  });
});

describe('right lane / heading alignment helpers', () => {
  it('right-lane center scales with road width and lanes', () => {
    expect(rightLaneOffsetMeters(6, 2)).toBeCloseTo(1.5, 10);
    expect(rightLaneOffsetMeters(7, 2)).toBeCloseTo(1.75, 10);
    expect(rightLaneOffsetMeters(14, 4)).toBeCloseTo(5.25, 10);
    expect(rightLaneOffsetMeters(14)).toBeCloseTo(5.25, 10);
    expect(rightLaneOffsetMeters(Number.NaN)).toBe(1.65);
  });

  it('keeps the whole car on a narrow road', () => {
    const offset = rightLaneOffsetMeters(3, 1);
    expect(offset + VEHICLE_DIMENSIONS.width / 2).toBeLessThanOrEqual(1.5 + 1e-9);
  });

  it('aligns heading to the road direction the car already faces', () => {
    // Road runs east-west (angle PI/2 or -PI/2); car faces roughly east.
    expect(alignHeadingToRoad(1.2, -Math.PI / 2)).toBeCloseTo(Math.PI / 2, 10);
    // Car faces roughly west: same road, opposite direction.
    expect(alignHeadingToRoad(-1.2, Math.PI / 2)).toBeCloseTo(-Math.PI / 2, 10);
    // Rate-limited alignment turns only part-way.
    const partial = alignHeadingToRoad(0, Math.PI / 2, 0.1);
    expect(partial).toBeCloseTo(0.1, 10);
  });
});

describe('fluid turning', () => {
  it('yaw ramps smoothly with no frame-to-frame jerk spike on steer input/release', () => {
    const s = createDriveState(0); s.speed = 15;
    let prevYaw = 0; let maxJerk = 0;
    for (let i = 0; i < 240; i++) {
      const steer = i < 90 ? 1 : 0;
      stepDrive(s, { accelerate: true, brake: false, steer, onRoad: true }, 1/60);
      maxJerk = Math.max(maxJerk, Math.abs(s.yawRate - prevYaw));
      prevYaw = s.yawRate;
    }
    expect(maxJerk).toBeLessThan(0.08); // rad/s change per frame, progressive
    expect(Math.abs(s.yawRate)).toBeLessThan(0.05); // settles straight again
    expect(Math.abs(s.steerAngle)).toBeLessThan(0.05);
  });
});

describe('lane assist', () => {
  it('steers toward lane, zero at standstill, bounded', () => {
    expect(laneAssistSteer(2,0,0)).toBe(0);
    expect(laneAssistSteer(2,0,15)).toBeGreaterThan(0);
    expect(laneAssistSteer(-2,0,15)).toBeLessThan(0);
    expect(Math.abs(laneAssistSteer(50,1,30))).toBeLessThanOrEqual(0.65);
    expect(laneAssistSteer(0,0,15)).toBe(0);
  });
});
