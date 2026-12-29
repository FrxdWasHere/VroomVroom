/**
 * VehicleModel - Visual 3D racing vehicle, built at real scale in meters.
 *
 * Forward is -Z in local space, +X is the car's right, ground is y = 0
 * (wheel contact patches). Dimensions come from VEHICLE_DIMENSIONS, shared
 * with the drive model. Wheels have visible spokes so spin reads on screen,
 * front wheels steer with Ackermann geometry (inner wheel turns more), and
 * the body rolls outward with lateral acceleration and dives under braking.
 */

import * as THREE from 'three';
import { createContactShadowMaterial } from '../road/RoadMaterial';
import { VEHICLE_DIMENSIONS } from './VehicleDimensions';

export { VEHICLE_DIMENSIONS };
export const WHEEL_RADIUS = VEHICLE_DIMENSIONS.wheelRadius;

/** Height of the body roll/pitch pivot (roughly the center of gravity). */
const BODY_PIVOT_Y = 0.45;

export interface VehicleVisual {
  root: THREE.Group;
  body: THREE.Group;
  /** Wheel spin groups (tire + rim + spokes), order: FL, RL, FR, RR. */
  wheels: THREE.Object3D[];
  /** Steering pivots for the front wheels, order: left, right. */
  frontPivots: THREE.Object3D[];
  brakeLight: THREE.MeshBasicMaterial;
}

export interface VehicleVisualInput {
  speed: number;
  /** Front wheel angle in radians, + is right (matches DriveState). */
  steerAngle: number;
  dt: number;
  braking: boolean;
  /** Optional: squat the body slightly under power. */
  accelerating?: boolean;
}

export function createVehicle(): VehicleVisual {
  const root = new THREE.Group();
  root.name = 'vehicle';

  const body = new THREE.Group();
  body.name = 'vehicle-body';
  body.position.y = BODY_PIVOT_Y;
  root.add(body);

  const paint = new THREE.MeshStandardMaterial({ color: 0xe8ebee, roughness: 0.25, metalness: 0.35 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x0d141d, roughness: 0.6, metalness: 0.25 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0b1c2b, roughness: 0.12, metalness: 0.65 });
  const tire = new THREE.MeshStandardMaterial({ color: 0x080b10, roughness: 0.85 });
  const rim = new THREE.MeshStandardMaterial({ color: 0xbfc9d4, roughness: 0.35, metalness: 0.8 });
  const headlight = new THREE.MeshBasicMaterial({ color: 0xfff6cc });
  const brakeLight = new THREE.MeshBasicMaterial({ color: 0x5c1010 });

  const part = (
    width: number,
    height: number,
    depth: number,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
    // y is specified in ground space; the body group pivots at BODY_PIVOT_Y.
    mesh.position.set(x, y - BODY_PIVOT_Y, z);
    mesh.castShadow = true;
    body.add(mesh);
    return mesh;
  };

  // Main body (overall 4.55 m long, 1.41 m tall; see VEHICLE_DIMENSIONS)
  part(1.86, 0.46, 4.3, paint, 0, 0.62, 0);
  part(1.9, 0.16, 4.0, trim, 0, 0.42, 0);
  part(1.74, 0.14, 1.45, paint, 0, 0.9, -1.35);
  // Cabin
  part(1.6, 0.46, 1.85, glass, 0, 1.1, 0.18);
  part(1.5, 0.1, 1.45, paint, 0, 1.36, 0.3);
  // Rear deck and spoiler
  part(1.78, 0.22, 0.85, paint, 0, 0.9, 1.68);
  part(1.7, 0.06, 0.34, trim, 0, 1.06, 2.02);
  part(0.08, 0.22, 0.1, trim, -0.65, 0.95, 2.0);
  part(0.08, 0.22, 0.1, trim, 0.65, 0.95, 2.0);
  // Front splitter (tip at z = -2.35, the front of the 4.55 m length)
  part(1.8, 0.1, 0.5, trim, 0, 0.36, -2.1);
  // Lights (rear face at z = +2.20)
  part(0.42, 0.12, 0.06, headlight, -0.62, 0.82, -2.17);
  part(0.42, 0.12, 0.06, headlight, 0.62, 0.82, -2.17);
  part(0.5, 0.1, 0.06, brakeLight, -0.58, 0.86, 2.17);
  part(0.5, 0.1, 0.06, brakeLight, 0.58, 0.86, 2.17);

  // Wheels. Tire/rim are cylinders (rotationally symmetric), so five spokes
  // and a hub are what make the spin visible; they protrude 1 cm past each
  // tire face like a racing wheel and stay inside the tire radius.
  const tireGeometry = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, VEHICLE_DIMENSIONS.wheelWidth, 24);
  tireGeometry.rotateZ(Math.PI / 2);
  const rimGeometry = new THREE.CylinderGeometry(0.21, 0.21, VEHICLE_DIMENSIONS.wheelWidth, 18);
  rimGeometry.rotateZ(Math.PI / 2);
  const hubGeometry = new THREE.CylinderGeometry(0.07, 0.07, VEHICLE_DIMENSIONS.wheelWidth + 0.02, 12);
  hubGeometry.rotateZ(Math.PI / 2);
  const spokeGeometry = new THREE.BoxGeometry(VEHICLE_DIMENSIONS.wheelWidth + 0.02, 0.3, 0.07);

  const wheels: THREE.Object3D[] = [];
  const frontPivots: THREE.Object3D[] = [];

  const addWheel = (x: number, z: number, isFront: boolean): void => {
    const spin = new THREE.Group();
    spin.name = isFront ? 'wheel-front' : 'wheel-rear';
    const tireMesh = new THREE.Mesh(tireGeometry, tire);
    tireMesh.castShadow = true;
    const rimMesh = new THREE.Mesh(rimGeometry, rim);
    const hubMesh = new THREE.Mesh(hubGeometry, trim);
    spin.add(tireMesh, rimMesh, hubMesh);
    for (let i = 0; i < 5; i++) {
      const spoke = new THREE.Mesh(spokeGeometry, rim);
      const angle = (i / 5) * Math.PI * 2;
      spoke.position.set(0, Math.cos(angle) * 0.11, Math.sin(angle) * 0.11);
      spoke.rotation.x = angle;
      spoke.name = 'wheel-spoke';
      spin.add(spoke);
    }
    wheels.push(spin);

    if (isFront) {
      const pivot = new THREE.Group();
      pivot.name = x < 0 ? 'steer-pivot-left' : 'steer-pivot-right';
      pivot.position.set(x, WHEEL_RADIUS, z);
      pivot.add(spin);
      frontPivots.push(pivot);
      root.add(pivot);
    } else {
      spin.position.set(x, WHEEL_RADIUS, z);
      root.add(spin);
    }
  };

  const halfTrack = VEHICLE_DIMENSIONS.track / 2;
  for (const x of [-halfTrack, halfTrack]) {
    addWheel(x, VEHICLE_DIMENSIONS.frontAxleZ, true);
    addWheel(x, VEHICLE_DIMENSIONS.rearAxleZ, false);
  }

  // Soft contact shadow under the vehicle (not part of the car's footprint)
  const contactShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.7, 5.3),
    createContactShadowMaterial(),
  );
  contactShadow.name = 'contact-shadow';
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.position.y = 0.03;
  contactShadow.renderOrder = 3;
  root.add(contactShadow);

  return { root, body, wheels, frontPivots, brakeLight };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Ackermann front-wheel angles for a bicycle-model steer angle: the inner
 * wheel turns more than the outer. Returns [left, right] in the same sign
 * convention as the input (+ is right). Exported for tests.
 */
export function ackermannAngles(steerAngle: number): [number, number] {
  const steer = clamp(Number.isFinite(steerAngle) ? steerAngle : 0, -0.6, 0.6);
  if (Math.abs(steer) < 1e-6) return [0, 0];
  const { wheelbase, track } = VEHICLE_DIMENSIONS;
  const turnRadius = wheelbase / Math.tan(Math.abs(steer));
  const inner = Math.atan(wheelbase / Math.max(0.1, turnRadius - track / 2));
  const outer = Math.atan(wheelbase / (turnRadius + track / 2));
  const sign = Math.sign(steer);
  // Turning right (+): right wheel is inner. Turning left: left is inner.
  return steer > 0 ? [sign * outer, sign * inner] : [sign * inner, sign * outer];
}

/**
 * Update the visual vehicle state: wheel spin, front wheel steering, body
 * roll/pitch, brake lights. Forward is -Z, so forward motion spins wheels
 * about -X, a right steer (+ angle) yaws the front wheels toward +X
 * (pivot rotation.y is negative), body roll leans the roof outward, and
 * braking pitches the nose down (rotation.x negative).
 */
export function updateVehicleVisual(vehicle: VehicleVisual, input: VehicleVisualInput): void {
  const dt = clamp(Number.isFinite(input.dt) ? input.dt : 0, 0, 0.1);
  const speed = Number.isFinite(input.speed) ? input.speed : 0;
  const steerAngle = clamp(Number.isFinite(input.steerAngle) ? input.steerAngle : 0, -0.6, 0.6);

  const spin = (speed * dt) / WHEEL_RADIUS;
  if (spin !== 0) {
    for (const wheel of vehicle.wheels) {
      wheel.rotation.x = (wheel.rotation.x - spin) % (Math.PI * 2);
    }
  }

  const [leftAngle, rightAngle] = ackermannAngles(steerAngle);
  if (vehicle.frontPivots[0]) vehicle.frontPivots[0].rotation.y = leftAngle === 0 ? 0 : -leftAngle;
  if (vehicle.frontPivots[1]) vehicle.frontPivots[1].rotation.y = rightAngle === 0 ? 0 : -rightAngle;

  // Body roll from lateral acceleration (a = v^2 / wheelbase * tan(delta)),
  // about 3.7 degrees at the drive model's 8.5 m/s^2 cap, roof leaning out
  // of the bend. Pitch: dive under braking, squat under power.
  const lateralAccel =
    (speed * speed * Math.tan(steerAngle)) / VEHICLE_DIMENSIONS.wheelbase;
  const targetRoll = clamp(lateralAccel * 0.0075, -0.065, 0.065);
  const speedFactor = clamp(Math.abs(speed) / 15, 0, 1);
  let targetPitch = 0;
  if (input.braking && speed > 0.5) targetPitch = -0.028 * speedFactor;
  else if (input.accelerating && speed > 0.5) targetPitch = 0.018 * speedFactor;

  const blend = dt > 0 ? 1 - Math.exp(-6 * dt) : 0;
  vehicle.body.rotation.z += (targetRoll - vehicle.body.rotation.z) * blend;
  vehicle.body.rotation.x += (targetPitch - vehicle.body.rotation.x) * blend;

  vehicle.brakeLight.color.setHex(input.braking ? 0xff2a24 : 0x5c1010);
}
