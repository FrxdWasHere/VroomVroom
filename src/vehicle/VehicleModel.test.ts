import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  ackermannAngles,
  createVehicle,
  updateVehicleVisual,
  VEHICLE_DIMENSIONS,
  WHEEL_RADIUS,
} from './VehicleModel';

function carBounds(): THREE.Box3 {
  const vehicle = createVehicle();
  const box = new THREE.Box3();
  vehicle.root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.name !== 'contact-shadow') {
      obj.updateWorldMatrix(true, false);
      box.union(new THREE.Box3().setFromObject(obj));
    }
  });
  return box;
}

describe('real-scale 3D model', () => {
  it('is a real car size: ~4.55 m long, ~2.0 m wide, ~1.41 m tall', () => {
    const size = carBounds().getSize(new THREE.Vector3());
    expect(size.z).toBeCloseTo(VEHICLE_DIMENSIONS.length, 1);
    expect(size.x).toBeCloseTo(VEHICLE_DIMENSIONS.width, 1);
    expect(size.y).toBeCloseTo(VEHICLE_DIMENSIONS.height, 1);
    expect(size.z).toBeGreaterThan(4.2);
    expect(size.z).toBeLessThan(4.9);
  });

  it('rests on the ground plane (wheel contact at y = 0)', () => {
    expect(carBounds().min.y).toBeCloseTo(0, 2);
  });

  it('has four wheels, two front steering pivots, and visible spokes', () => {
    const vehicle = createVehicle();
    expect(vehicle.wheels).toHaveLength(4);
    expect(vehicle.frontPivots).toHaveLength(2);
    for (const wheel of vehicle.wheels) {
      const spokes = wheel.children.filter((c) => c.name === 'wheel-spoke');
      expect(spokes).toHaveLength(5);
    }
    // Front pivots sit on the front axle, ahead of the rear wheels.
    expect(vehicle.frontPivots[0].position.z).toBeCloseTo(VEHICLE_DIMENSIONS.frontAxleZ, 10);
    expect(vehicle.frontPivots[0].position.y).toBeCloseTo(WHEEL_RADIUS, 10);
  });

  it('fits inside a standard 3 m lane', () => {
    expect(VEHICLE_DIMENSIONS.width).toBeLessThan(3);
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

describe('body lean / pitch / brake lights', () => {
  const settle = (over: Partial<Parameters<typeof updateVehicleVisual>[1]>) => {
    const vehicle = createVehicle();
    for (let i = 0; i < 120; i++) {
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

  it('rolls outward visibly in a fast bend, opposite ways left vs right', () => {
    // 15 m/s with the speed-sensitive lock (~0.1 rad) is ~8 m/s^2 lateral.
    const right = settle({ steerAngle: 0.1 });
    expect(right.body.rotation.z).toBeGreaterThan(0.04); // > 2.3 degrees
    const left = settle({ steerAngle: -0.1 });
    expect(left.body.rotation.z).toBeLessThan(-0.04);
    const straight = settle({});
    expect(Math.abs(straight.body.rotation.z)).toBeLessThan(0.001);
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
    expect(vehicle.frontPivots[0].rotation.y).toBe(0);
  });
});
