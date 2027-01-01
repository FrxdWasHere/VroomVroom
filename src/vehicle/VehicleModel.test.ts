import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  ackermannAngles,
  createVehicle,
  updateVehicleVisual,
  VEHICLE_DIMENSIONS,
  WHEEL_RADIUS,
  type VehicleVisual,
  type VehicleVisualInput,
} from './VehicleModel';

function carBounds(vehicle: VehicleVisual = createVehicle()): THREE.Box3 {
  const box = new THREE.Box3();
  vehicle.root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.name !== 'contact-shadow') {
      obj.updateWorldMatrix(true, false);
      box.union(new THREE.Box3().setFromObject(obj));
    }
  });
  return box;
}

function names(vehicle: VehicleVisual): string[] {
  const found: string[] = [];
  vehicle.root.traverse((obj) => found.push(obj.name));
  return found;
}

const settle = (over: Partial<VehicleVisualInput>, frames = 120) => {
  const vehicle = createVehicle();
  for (let i = 0; i < frames; i++) {
    updateVehicleVisual(vehicle, {
      speed: 15,
      steerAngle: 0,
      dt: 1 / 60,
      braking: false,
      ...over,
    });
  }
  return vehicle;
};

describe('real-scale 3D model', () => {
  it('is a real car size: 4.55 m long, 2.0 m wide, 1.41 m tall', () => {
    const size = carBounds().getSize(new THREE.Vector3());
    expect(size.z).toBeCloseTo(VEHICLE_DIMENSIONS.length, 1);
    expect(size.x).toBeCloseTo(VEHICLE_DIMENSIONS.width, 1);
    expect(size.y).toBeCloseTo(VEHICLE_DIMENSIONS.height, 1);
    expect(size.z).toBeGreaterThan(4.2);
    expect(size.z).toBeLessThan(4.9);
  });

  it('bodywork extremes match the shared dimensions exactly', () => {
    const box = carBounds();
    expect(box.min.z).toBeCloseTo(-VEHICLE_DIMENSIONS.length / 2, 2);
    expect(box.max.z).toBeCloseTo(VEHICLE_DIMENSIONS.length / 2, 2);
    expect(box.max.y).toBeCloseTo(VEHICLE_DIMENSIONS.height, 2);
    expect(box.max.x).toBeCloseTo(VEHICLE_DIMENSIONS.width / 2, 2);
    expect(box.min.x).toBeCloseTo(-VEHICLE_DIMENSIONS.width / 2, 2);
  });

  it('rests on the ground plane (wheel contact at y = 0)', () => {
    expect(carBounds().min.y).toBeCloseTo(0, 2);
  });

  it('fits inside a standard 3 m lane', () => {
    expect(VEHICLE_DIMENSIONS.width).toBeLessThan(3);
  });

  it('has four wheels, two front steering pivots, and visible spokes', () => {
    const vehicle = createVehicle();
    expect(vehicle.wheels).toHaveLength(4);
    expect(vehicle.frontPivots).toHaveLength(2);
    for (const wheel of vehicle.wheels) {
      const spokes = wheel.children.filter((c) => c.name === 'wheel-spoke');
      expect(spokes).toHaveLength(5);
      expect(wheel.children.some((c) => c.name === 'tire')).toBe(true);
      expect(wheel.children.some((c) => c.name === 'brake-disc')).toBe(true);
      expect(wheel.children.filter((c) => c.name === 'sidewall-ring')).toHaveLength(2);
      // Calipers must not spin with the wheel.
      expect(wheel.children.some((c) => c.name === 'brake-caliper')).toBe(false);
    }
    expect(names(vehicle).filter((n) => n === 'brake-caliper')).toHaveLength(4);
    expect(names(vehicle).filter((n) => n === 'wheel-arch')).toHaveLength(4);
  });

  it('wheels are ordered FL, RL, FR, RR on the shared axles', () => {
    const vehicle = createVehicle();
    const mounts = vehicle.wheels.map((w) => w.parent!);
    expect(mounts[0].position.x).toBeLessThan(0);
    expect(mounts[0].position.z).toBeCloseTo(VEHICLE_DIMENSIONS.frontAxleZ, 10);
    expect(mounts[1].position.x).toBeLessThan(0);
    expect(mounts[1].position.z).toBeCloseTo(VEHICLE_DIMENSIONS.rearAxleZ, 10);
    expect(mounts[2].position.x).toBeGreaterThan(0);
    expect(mounts[2].position.z).toBeCloseTo(VEHICLE_DIMENSIONS.frontAxleZ, 10);
    expect(mounts[3].position.x).toBeGreaterThan(0);
    expect(mounts[3].position.z).toBeCloseTo(VEHICLE_DIMENSIONS.rearAxleZ, 10);
    for (const mount of mounts) expect(mount.position.y).toBeCloseTo(WHEEL_RADIUS, 10);
    // Front pivots: left then right, on the front axle.
    expect(vehicle.frontPivots[0].position.x).toBeLessThan(0);
    expect(vehicle.frontPivots[1].position.x).toBeGreaterThan(0);
    expect(vehicle.frontPivots[0].position.z).toBeCloseTo(VEHICLE_DIMENSIONS.frontAxleZ, 10);
  });

  it('has the sculpted coupe details: lights, mirrors, spoiler, diffuser', () => {
    const vehicle = createVehicle();
    const found = names(vehicle);
    for (const expected of [
      'hood',
      'windshield',
      'roof',
      'rear-glass',
      'headlight-left',
      'headlight-right',
      'taillight-bar',
      'mirror-left',
      'mirror-right',
      'spoiler-wing',
      'splitter',
      'diffuser',
      'exhaust-left',
      'exhaust-right',
      'contact-shadow',
    ]) {
      expect(found).toContain(expected);
    }
    // The tail light bar is driven by the exposed brake-light material.
    let tailMaterial: THREE.Material | undefined;
    vehicle.root.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.name === 'taillight-bar') tailMaterial = obj.material;
    });
    expect(tailMaterial).toBe(vehicle.brakeLight);
  });
});

describe('wheel spin', () => {
  it('spins about -X going forward, proportional to speed / radius', () => {
    const vehicle = createVehicle();
    updateVehicleVisual(vehicle, { speed: WHEEL_RADIUS, steerAngle: 0, dt: 0.1, braking: false });
    for (const wheel of vehicle.wheels) expect(wheel.rotation.x).toBeCloseTo(-0.1, 10);
  });

  it('spins the other way in reverse and not at all at rest / dt = 0', () => {
    const vehicle = createVehicle();
    updateVehicleVisual(vehicle, { speed: -WHEEL_RADIUS, steerAngle: 0, dt: 0.1, braking: false });
    expect(vehicle.wheels[0].rotation.x).toBeCloseTo(0.1, 10);
    updateVehicleVisual(vehicle, { speed: 10, steerAngle: 0, dt: 0, braking: false });
    expect(vehicle.wheels[0].rotation.x).toBeCloseTo(0.1, 10);
  });

  it('rotation stays wrapped and dt is clamped', () => {
    const vehicle = createVehicle();
    for (let i = 0; i < 600; i++) {
      updateVehicleVisual(vehicle, { speed: 30, steerAngle: 0, dt: 1 / 60, braking: false });
    }
    expect(Math.abs(vehicle.wheels[0].rotation.x)).toBeLessThanOrEqual(Math.PI * 2);
    const clamped = createVehicle();
    updateVehicleVisual(clamped, { speed: WHEEL_RADIUS, steerAngle: 0, dt: 5, braking: false });
    expect(clamped.wheels[0].rotation.x).toBeCloseTo(-0.1, 10);
  });
});

describe('front steering visual', () => {
  it('right steer turns both front wheels toward +X (pivot rotation.y < 0)', () => {
    const vehicle = createVehicle();
    updateVehicleVisual(vehicle, { speed: 5, steerAngle: 0.3, dt: 1 / 60, braking: false });
    const [left, right] = vehicle.frontPivots;
    expect(left.rotation.y).toBeLessThan(0);
    expect(right.rotation.y).toBeLessThan(0);
    // Ackermann: inner (right) wheel turns more than the outer.
    expect(Math.abs(right.rotation.y)).toBeGreaterThan(Math.abs(left.rotation.y));
  });

  it('left steer mirrors it, straight steer centers the wheels', () => {
    const vehicle = createVehicle();
    updateVehicleVisual(vehicle, { speed: 5, steerAngle: -0.3, dt: 1 / 60, braking: false });
    const [left, right] = vehicle.frontPivots;
    expect(left.rotation.y).toBeGreaterThan(0);
    expect(Math.abs(left.rotation.y)).toBeGreaterThan(Math.abs(right.rotation.y));
    updateVehicleVisual(vehicle, { speed: 5, steerAngle: 0, dt: 1 / 60, braking: false });
    expect(left.rotation.y).toBe(0);
    expect(right.rotation.y).toBe(0);
  });

  it('ackermannAngles matches turn-radius geometry', () => {
    const steer = 0.3;
    const [left, right] = ackermannAngles(steer);
    const { wheelbase, track } = VEHICLE_DIMENSIONS;
    const radius = wheelbase / Math.tan(steer);
    expect(right).toBeCloseTo(Math.atan(wheelbase / (radius - track / 2)), 12);
    expect(left).toBeCloseTo(Math.atan(wheelbase / (radius + track / 2)), 12);
    expect(ackermannAngles(0)).toEqual([0, 0]);
  });

  it('ackermannAngles is symmetric and clamps absurd input', () => {
    const [l1, r1] = ackermannAngles(0.4);
    const [l2, r2] = ackermannAngles(-0.4);
    expect(l1).toBeCloseTo(-r2, 10);
    expect(r1).toBeCloseTo(-l2, 10);
    expect(ackermannAngles(Number.NaN)).toEqual([0, 0]);
    const [lc, rc] = ackermannAngles(10);
    expect(Math.max(lc, rc)).toBeLessThan(0.75);
  });
});

describe('body lean / pitch / heave / brake lights', () => {
  it('rolls outward visibly in a fast bend, opposite ways left vs right', () => {
    const right = settle({ steerAngle: 0.1 });
    expect(right.body.rotation.z).toBeGreaterThan(0.04);
    const left = settle({ steerAngle: -0.1 });
    expect(left.body.rotation.z).toBeLessThan(-0.04);
    const straight = settle({});
    expect(Math.abs(straight.body.rotation.z)).toBeLessThan(0.001);
  });

  it('roll settles back to level after straightening', () => {
    const vehicle = settle({ steerAngle: 0.1 });
    for (let i = 0; i < 180; i++) {
      updateVehicleVisual(vehicle, { speed: 15, steerAngle: 0, dt: 1 / 60, braking: false });
    }
    expect(Math.abs(vehicle.body.rotation.z)).toBeLessThan(0.002);
  });

  it('does not lean at parking speed despite full lock', () => {
    const vehicle = settle({ speed: 1.5, steerAngle: 0.55 });
    expect(Math.abs(vehicle.body.rotation.z)).toBeLessThan(0.01);
  });

  it('dives nose-down under braking and squats under power', () => {
    expect(settle({ braking: true }).body.rotation.x).toBeLessThan(-0.015);
    expect(settle({ accelerating: true }).body.rotation.x).toBeGreaterThan(0.01);
    expect(Math.abs(settle({}).body.rotation.x)).toBeLessThan(0.001);
  });

  it('pitch responds to measured deceleration even without the brake flag', () => {
    const vehicle = createVehicle();
    let speed = 25;
    for (let i = 0; i < 60; i++) {
      updateVehicleVisual(vehicle, { speed, steerAngle: 0, dt: 1 / 60, braking: false });
      speed = Math.max(5, speed - 0.25); // -15 m/s^2 trace
    }
    expect(vehicle.body.rotation.x).toBeLessThan(-0.005);
  });

  it('body heaves down under braking and recovers', () => {
    const vehicle = settle({ braking: true });
    expect(vehicle.body.position.y).toBeLessThan(0.45 - 0.008);
    for (let i = 0; i < 180; i++) {
      updateVehicleVisual(vehicle, { speed: 15, steerAngle: 0, dt: 1 / 60, braking: false });
    }
    expect(vehicle.body.position.y).toBeCloseTo(0.45, 2);
  });

  it('brake lights brighten only while braking', () => {
    const vehicle = createVehicle();
    updateVehicleVisual(vehicle, { speed: 10, steerAngle: 0, dt: 1 / 60, braking: true });
    expect(vehicle.brakeLight.color.getHex()).toBe(0xff2a24);
    updateVehicleVisual(vehicle, { speed: 10, steerAngle: 0, dt: 1 / 60, braking: false });
    expect(vehicle.brakeLight.color.getHex()).toBe(0x5c1010);
  });

  it('non-finite input never produces NaN transforms', () => {
    const vehicle = createVehicle();
    updateVehicleVisual(vehicle, {
      speed: Number.NaN,
      steerAngle: Number.NaN,
      dt: Number.NaN,
      braking: false,
    });
    expect(Number.isFinite(vehicle.wheels[0].rotation.x)).toBe(true);
    expect(Number.isFinite(vehicle.body.rotation.z)).toBe(true);
    expect(Number.isFinite(vehicle.body.position.y)).toBe(true);
    expect(vehicle.frontPivots[0].rotation.y).toBe(0);
  });
});
