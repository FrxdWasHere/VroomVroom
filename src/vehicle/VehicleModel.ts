/**
 * VehicleModel - Visual 3D vehicle for the driving game.
 *
 * The vehicle is a static model scaled to real car size (about 4.5 m long).
 * Forward is -Z in local space. Wheels spin with speed, the front wheels turn
 * with the steering angle and the body leans slightly in bends.
 */

import * as THREE from 'three';
import { createContactShadowMaterial } from '../road/RoadMaterial';

export const WHEEL_RADIUS = 0.34;

export interface VehicleVisual {
  root: THREE.Group;
  body: THREE.Group;
  /** Wheel spin groups (tire + rim). */
  wheels: THREE.Object3D[];
  /** Steering pivots for the front wheels. */
  frontPivots: THREE.Object3D[];
  brakeLight: THREE.MeshBasicMaterial;
}

export interface VehicleVisualInput {
  speed: number;
  steerAngle: number;
  dt: number;
  braking: boolean;
}

export function createVehicle(): VehicleVisual {
  const root = new THREE.Group();
  root.name = 'vehicle';

  const body = new THREE.Group();
  root.add(body);

  const paint = new THREE.MeshStandardMaterial({ color: 0xd8ff4f, roughness: 0.3, metalness: 0.4 });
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
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    body.add(mesh);
    return mesh;
  };

  // Main body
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
  // Front splitter
  part(1.8, 0.1, 0.5, trim, 0, 0.36, -2.1);
  // Lights
  part(0.42, 0.12, 0.06, headlight, -0.62, 0.82, -2.17);
  part(0.42, 0.12, 0.06, headlight, 0.62, 0.82, -2.17);
  part(0.5, 0.1, 0.06, brakeLight, -0.58, 0.86, 2.17);
  part(0.5, 0.1, 0.06, brakeLight, 0.58, 0.86, 2.17);

  // Wheels
  const tireGeometry = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.26, 18);
  tireGeometry.rotateZ(Math.PI / 2);
  const rimGeometry = new THREE.CylinderGeometry(0.21, 0.21, 0.28, 12);
  rimGeometry.rotateZ(Math.PI / 2);

  const wheels: THREE.Object3D[] = [];
  const frontPivots: THREE.Object3D[] = [];

  const addWheel = (x: number, z: number, isFront: boolean): void => {
    const spin = new THREE.Group();
    const tireMesh = new THREE.Mesh(tireGeometry, tire);
    tireMesh.castShadow = true;
    const rimMesh = new THREE.Mesh(rimGeometry, rim);
    spin.add(tireMesh, rimMesh);
    wheels.push(spin);

    if (isFront) {
      const pivot = new THREE.Group();
      pivot.position.set(x, WHEEL_RADIUS, z);
      pivot.add(spin);
      frontPivots.push(pivot);
      root.add(pivot);
    } else {
      spin.position.set(x, WHEEL_RADIUS, z);
      root.add(spin);
    }
  };

  for (const x of [-0.86, 0.86]) {
    addWheel(x, -1.38, true);
    addWheel(x, 1.4, false);
  }

  // Soft contact shadow under the vehicle
  const contactShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.7, 5.3),
    createContactShadowMaterial(),
  );
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.position.y = 0.03;
  contactShadow.renderOrder = 3;
  root.add(contactShadow);

  return { root, body, wheels, frontPivots, brakeLight };
}

/**
 * Update the visual vehicle state: wheel spin, front wheel steering, body roll.
 */
export function updateVehicleVisual(vehicle: VehicleVisual, input: VehicleVisualInput): void {
  const dt = Math.max(0, input.dt);
  const spin = (input.speed * dt) / WHEEL_RADIUS;
  if (spin !== 0) {
    for (const wheel of vehicle.wheels) wheel.rotation.x -= spin;
  }
  for (const pivot of vehicle.frontPivots) pivot.rotation.y = -input.steerAngle;

  // Body leans out of the bend and dips slightly under braking.
  const speedFactor = Math.min(1, Math.abs(input.speed) / 18);
  const targetRoll = input.steerAngle * speedFactor * 0.07;
  const targetPitch = input.braking && input.speed > 0.5 ? 0.014 : 0;
  const blend = dt > 0 ? 1 - Math.exp(-6 * dt) : 0;
  vehicle.body.rotation.z += (targetRoll - vehicle.body.rotation.z) * blend;
  vehicle.body.rotation.x += (targetPitch - vehicle.body.rotation.x) * blend;

  vehicle.brakeLight.color.setHex(input.braking ? 0xff2a24 : 0x5c1010);
}
