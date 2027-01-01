/**
 * VehicleModel - Visual 3D racing vehicle, built at real scale in meters.
 *
 * Forward is -Z in local space, +X is the car's right, ground is y = 0
 * (wheel contact patches). Dimensions come from VEHICLE_DIMENSIONS, shared
 * with the drive model, and the bodywork is sculpted to exactly those
 * extremes: splitter tip at z = -length/2, diffuser/light face at
 * z = +length/2, roof at y = height, outer spoke faces at x = +/-width/2.
 *
 * The coupe silhouette is built from layered, sloped panels (hood,
 * windshield, roof, rear glass, deck, haunches, arch trim, mirrors,
 * spoiler, diffuser) rather than a single slab, so it reads as a GT car
 * from the locked chase camera. Wheels have five spokes, sidewall rings,
 * brake discs and non-spinning calipers so spin and steering read clearly;
 * front wheels steer with Ackermann geometry (inner wheel turns more).
 *
 * Body motion is a small spring-damper system (roll from lateral
 * acceleration, pitch from longitudinal acceleration plus brake/throttle
 * cues, heave squat) integrated at fixed substeps, so lean/dive settle
 * with a hint of overshoot instead of snapping or lagging exponentially.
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

  const paint = new THREE.MeshPhysicalMaterial({
    color: 0xe9edf1,
    roughness: 0.32,
    metalness: 0.15,
    clearcoat: 0.7,
    clearcoatRoughness: 0.25,
  });
  const trim = new THREE.MeshStandardMaterial({ color: 0x11161d, roughness: 0.62, metalness: 0.3 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0b1e30, roughness: 0.1, metalness: 0.7 });
  const accent = new THREE.MeshStandardMaterial({ color: 0xff5a1f, roughness: 0.4, metalness: 0.2 });
  const tire = new THREE.MeshStandardMaterial({ color: 0x0a0d11, roughness: 0.92, flatShading: true });
  const rim = new THREE.MeshStandardMaterial({ color: 0xc7d0da, roughness: 0.3, metalness: 0.85 });
  const disc = new THREE.MeshStandardMaterial({ color: 0x8b95a1, roughness: 0.45, metalness: 0.9 });
  const headlight = new THREE.MeshBasicMaterial({ color: 0xfff3c4 });
  const brakeLight = new THREE.MeshBasicMaterial({ color: 0x5c1010 });

  /** Add a body panel. y is ground-space; the body group pivots at BODY_PIVOT_Y. */
  const part = (
    name: string,
    width: number,
    height: number,
    depth: number,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    rotationX = 0,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
    mesh.name = name;
    mesh.position.set(x, y - BODY_PIVOT_Y, z);
    mesh.rotation.x = rotationX;
    mesh.castShadow = true;
    body.add(mesh);
    return mesh;
  };

  // --- Main volumes -------------------------------------------------------
  part('body-main', 1.86, 0.42, 4.05, paint, 0, 0.6, 0.05);
  part('body-sill-band', 1.9, 0.18, 3.9, trim, 0, 0.4, 0);
  // Sloped hood dropping toward the nose, with a center racing stripe.
  part('hood', 1.74, 0.1, 1.3, paint, 0, 0.84, -1.55, -0.1);
  part('stripe-hood', 0.34, 0.02, 1.25, accent, 0, 0.905, -1.55, -0.1);
  // Nose, grille, intakes and the front light signature.
  part('nose', 1.8, 0.34, 0.18, paint, 0, 0.58, -2.02);
  part('grille', 1.3, 0.16, 0.06, trim, 0, 0.52, -2.12);
  part('intake-left', 0.44, 0.18, 0.06, trim, -0.66, 0.44, -2.13);
  part('intake-right', 0.44, 0.18, 0.06, trim, 0.66, 0.44, -2.13);
  part('headlight-left', 0.52, 0.09, 0.06, headlight, -0.6, 0.72, -2.12);
  part('headlight-right', 0.52, 0.09, 0.06, headlight, 0.6, 0.72, -2.12);
  part('headlight-bar', 0.6, 0.05, 0.05, headlight, 0, 0.72, -2.12);
  // Splitter: its tip is the front extreme of the car (z = -length / 2).
  part('splitter', 1.84, 0.08, 0.35, trim, 0, 0.3, -2.1);
  part('splitter-lip', 1.84, 0.03, 0.06, accent, 0, 0.35, -2.245);

  // --- Cabin --------------------------------------------------------------
  part('glasshouse', 1.58, 0.44, 1.7, glass, 0, 1.08, 0.22);
  part('windshield', 1.5, 0.06, 0.85, glass, 0, 1.13, -0.62, -0.55);
  part('rear-glass', 1.44, 0.06, 0.8, glass, 0, 1.12, 0.95, 0.55);
  // Roof panel + stripe: stripe top is the car's height extreme (1.41 m).
  part('roof', 1.46, 0.09, 1.3, paint, 0, 1.355, 0.28);
  part('stripe-roof', 0.34, 0.01, 1.28, accent, 0, 1.405, 0.28);
  part('pillar-left', 0.06, 0.4, 0.1, paint, -0.8, 1.1, 0.55);
  part('pillar-right', 0.06, 0.4, 0.1, paint, 0.8, 1.1, 0.55);
  // Mirrors on stalks; outer faces flush with the car's width extreme.
  for (const side of [-1, 1]) {
    const label = side < 0 ? 'left' : 'right';
    part(`mirror-stalk-${label}`, 0.16, 0.04, 0.05, trim, side * 0.86, 1.02, -0.55);
    part(`mirror-${label}`, 0.1, 0.13, 0.2, paint, side * 0.95, 1.05, -0.55);
  }

  // --- Rear ---------------------------------------------------------------
  part('rear-deck', 1.78, 0.2, 0.95, paint, 0, 0.88, 1.62);
  part('stripe-deck', 0.34, 0.02, 0.9, accent, 0, 0.99, 1.62);
  part('rear-panel', 1.82, 0.36, 0.16, paint, 0, 0.66, 2.1);
  part('taillight-bar', 1.56, 0.09, 0.06, brakeLight, 0, 0.86, 2.16);
  // Diffuser face is the rear extreme of the car (z = +length / 2).
  part('diffuser', 1.7, 0.22, 0.15, trim, 0, 0.34, 2.2);
  for (const x of [-0.45, 0, 0.45]) {
    part('diffuser-fin', 0.04, 0.18, 0.14, trim, x, 0.32, 2.2);
  }
  const exhaustGeometry = new THREE.CylinderGeometry(0.045, 0.045, 0.12, 14);
  exhaustGeometry.rotateX(Math.PI / 2);
  for (const side of [-1, 1]) {
    const exhaust = new THREE.Mesh(exhaustGeometry, disc);
    exhaust.name = side < 0 ? 'exhaust-left' : 'exhaust-right';
    exhaust.position.set(side * 0.62, 0.38 - BODY_PIVOT_Y, 2.2);
    exhaust.castShadow = true;
    body.add(exhaust);
  }
  // Spoiler on pylons with accent endplates.
  part('spoiler-wing', 1.66, 0.05, 0.32, trim, 0, 1.08, 2.02, 0.12);
  part('spoiler-endplate-left', 0.04, 0.18, 0.36, accent, -0.83, 1.06, 2.02);
  part('spoiler-endplate-right', 0.04, 0.18, 0.36, accent, 0.83, 1.06, 2.02);
  part('spoiler-pylon-left', 0.07, 0.2, 0.09, trim, -0.55, 0.97, 2.0);
  part('spoiler-pylon-right', 0.07, 0.2, 0.09, trim, 0.55, 0.97, 2.0);

  // --- Fenders, haunches, skirts, side blades -----------------------------
  for (const side of [-1, 1]) {
    const label = side < 0 ? 'left' : 'right';
    part(`fender-${label}`, 0.26, 0.22, 1.05, paint, side * 0.8, 0.8, VEHICLE_DIMENSIONS.frontAxleZ);
    part(`haunch-${label}`, 0.3, 0.26, 1.15, paint, side * 0.78, 0.82, 1.35);
    part(`skirt-${label}`, 0.1, 0.16, 1.9, trim, side * 0.92, 0.3, 0);
    part(`side-blade-${label}`, 0.04, 0.1, 1.7, accent, side * 0.94, 0.58, 0.05);
  }
  // Wheel-arch trim: half-torus over each wheel, in the YZ plane.
  const archGeometry = new THREE.TorusGeometry(0.4, 0.045, 8, 20, Math.PI);
  archGeometry.rotateY(Math.PI / 2);
  const halfTrack = VEHICLE_DIMENSIONS.track / 2;
  for (const x of [-halfTrack, halfTrack]) {
    for (const z of [VEHICLE_DIMENSIONS.frontAxleZ, VEHICLE_DIMENSIONS.rearAxleZ]) {
      const arch = new THREE.Mesh(archGeometry, trim);
      arch.name = 'wheel-arch';
      arch.position.set(Math.sign(x) * 0.93, WHEEL_RADIUS - BODY_PIVOT_Y, z);
      arch.castShadow = true;
      body.add(arch);
    }
  }

  // --- Wheels -------------------------------------------------------------
  // Tire/rim are cylinders (rotationally symmetric), so five spokes, a hub
  // and sidewall rings are what make the spin visible. Spokes protrude
  // 1 cm past each tire face like a racing wheel, defining the car's width,
  // and stay well inside the tire radius. Brake calipers sit in the mount
  // (not the spin group) so they correctly do not rotate with the wheel.
  const tireGeometry = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, VEHICLE_DIMENSIONS.wheelWidth, 28);
  tireGeometry.rotateZ(Math.PI / 2);
  const rimGeometry = new THREE.CylinderGeometry(0.205, 0.205, VEHICLE_DIMENSIONS.wheelWidth - 0.04, 20);
  rimGeometry.rotateZ(Math.PI / 2);
  const discGeometry = new THREE.CylinderGeometry(0.16, 0.16, 0.04, 20);
  discGeometry.rotateZ(Math.PI / 2);
  const hubGeometry = new THREE.CylinderGeometry(0.065, 0.065, VEHICLE_DIMENSIONS.wheelWidth + 0.02, 12);
  hubGeometry.rotateZ(Math.PI / 2);
  const spokeGeometry = new THREE.BoxGeometry(VEHICLE_DIMENSIONS.wheelWidth + 0.02, 0.3, 0.075);
  const sidewallGeometry = new THREE.TorusGeometry(0.27, 0.03, 8, 28);
  sidewallGeometry.rotateY(Math.PI / 2);
  const caliperGeometry = new THREE.BoxGeometry(0.06, 0.13, 0.09);

  const wheels: THREE.Object3D[] = [];
  const frontPivots: THREE.Object3D[] = [];

  const addWheel = (x: number, z: number, isFront: boolean): void => {
    const spin = new THREE.Group();
    spin.name = isFront ? 'wheel-front' : 'wheel-rear';
    const tireMesh = new THREE.Mesh(tireGeometry, tire);
    tireMesh.name = 'tire';
    tireMesh.castShadow = true;
    const rimMesh = new THREE.Mesh(rimGeometry, rim);
    rimMesh.name = 'rim';
    const discMesh = new THREE.Mesh(discGeometry, disc);
    discMesh.name = 'brake-disc';
    const hubMesh = new THREE.Mesh(hubGeometry, trim);
    hubMesh.name = 'hub';
    spin.add(tireMesh, rimMesh, discMesh, hubMesh);
    for (const face of [-1, 1]) {
      const ring = new THREE.Mesh(sidewallGeometry, trim);
      ring.name = 'sidewall-ring';
      ring.position.x = face * 0.09;
      spin.add(ring);
    }
    for (let i = 0; i < 5; i++) {
      const spoke = new THREE.Mesh(spokeGeometry, rim);
      const angle = (i / 5) * Math.PI * 2;
      spoke.position.set(0, Math.cos(angle) * 0.105, Math.sin(angle) * 0.105);
      spoke.rotation.x = angle;
      spoke.name = 'wheel-spoke';
      spin.add(spoke);
    }
    wheels.push(spin);

    const mount = new THREE.Group();
    mount.position.set(x, WHEEL_RADIUS, z);
    mount.add(spin);
    const caliper = new THREE.Mesh(caliperGeometry, accent);
    caliper.name = 'brake-caliper';
    caliper.position.set(0, 0.09, 0.11);
    mount.add(caliper);

    if (isFront) {
      mount.name = x < 0 ? 'steer-pivot-left' : 'steer-pivot-right';
      frontPivots.push(mount);
    } else {
      mount.name = x < 0 ? 'wheel-mount-left' : 'wheel-mount-right';
    }
    root.add(mount);
  };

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
 * Per-vehicle body-dynamics state, kept out of the public VehicleVisual
 * shape. WeakMap-keyed so discarded vehicles take their state with them.
 */
interface BodyDynamics {
  rollVel: number;
  pitchVel: number;
  heave: number;
  heaveVel: number;
  /** Previous speed, for longitudinal-acceleration estimation. */
  prevSpeed: number | null;
  /** Low-passed longitudinal acceleration (m/s^2). */
  longAccel: number;
}
const dynamicsByVehicle = new WeakMap<VehicleVisual, BodyDynamics>();

function dynamicsFor(vehicle: VehicleVisual): BodyDynamics {
  let dynamics = dynamicsByVehicle.get(vehicle);
  if (!dynamics) {
    dynamics = { rollVel: 0, pitchVel: 0, heave: 0, heaveVel: 0, prevSpeed: null, longAccel: 0 };
    dynamicsByVehicle.set(vehicle, dynamics);
  }
  return dynamics;
}

/** One semi-implicit spring-damper substep toward `target`. */
function springStep(
  value: number,
  velocity: number,
  target: number,
  omega: number,
  zeta: number,
  h: number,
): [number, number] {
  const accel = omega * omega * (target - value) - 2 * zeta * omega * velocity;
  const nextVelocity = velocity + accel * h;
  return [value + nextVelocity * h, nextVelocity];
}

/**
 * Update the visual vehicle state: wheel spin, front wheel steering, body
 * roll/pitch/heave, brake lights. Forward is -Z, so forward motion spins
 * wheels about -X, a right steer (+ angle) yaws the front wheels toward
 * +X (pivot rotation.y is negative), body roll leans the roof outward of
 * the bend, and braking pitches the nose down (rotation.x negative).
 */
export function updateVehicleVisual(vehicle: VehicleVisual, input: VehicleVisualInput): void {
  const dt = clamp(Number.isFinite(input.dt) ? input.dt : 0, 0, 0.1);
  const speed = Number.isFinite(input.speed) ? input.speed : 0;
  const steerAngle = clamp(Number.isFinite(input.steerAngle) ? input.steerAngle : 0, -0.6, 0.6);
  const dynamics = dynamicsFor(vehicle);

  // Wheel spin is exact rolling: angle = distance / radius.
  const spin = (speed * dt) / WHEEL_RADIUS;
  if (spin !== 0) {
    for (const wheel of vehicle.wheels) {
      wheel.rotation.x = (wheel.rotation.x - spin) % (Math.PI * 2);
    }
  }

  // Front steering applies immediately (DriveModel already smooths the
  // angle); Ackermann makes the inner wheel turn more.
  const [leftAngle, rightAngle] = ackermannAngles(steerAngle);
  if (vehicle.frontPivots[0]) vehicle.frontPivots[0].rotation.y = leftAngle === 0 ? 0 : -leftAngle;
  if (vehicle.frontPivots[1]) vehicle.frontPivots[1].rotation.y = rightAngle === 0 ? 0 : -rightAngle;

  if (dt > 0) {
    // Longitudinal acceleration from the speed trace (low-passed), so dive
    // and squat respond to how hard the car is actually braking/pulling,
    // not just to the pedal flags.
    if (dynamics.prevSpeed === null) dynamics.prevSpeed = speed;
    const rawAccel = clamp((speed - dynamics.prevSpeed) / dt, -14, 14);
    dynamics.prevSpeed = speed;
    dynamics.longAccel += (rawAccel - dynamics.longAccel) * (1 - Math.exp(-8 * dt));

    // Roll from lateral acceleration (a = v^2 / wheelbase * tan(delta)),
    // about 3.8 degrees at the drive model's 8.5 m/s^2 cap, roof outward.
    const lateralAccel =
      (speed * speed * Math.tan(steerAngle)) / VEHICLE_DIMENSIONS.wheelbase;
    const targetRoll = clamp(lateralAccel * 0.0082, -0.07, 0.07);

    // Pitch: pedal cues plus measured acceleration. Dive under braking,
    // squat under power; nothing at parking speed.
    const speedFactor = clamp(Math.abs(speed) / 15, 0, 1);
    let targetPitch = clamp(dynamics.longAccel * 0.0016, -0.02, 0.016);
    if (input.braking && speed > 0.5) targetPitch -= 0.028 * speedFactor;
    else if (input.accelerating && speed > 0.5) targetPitch += 0.018 * speedFactor;
    targetPitch = clamp(targetPitch, -0.042, 0.034);

    // Heave: the body sits down a touch under braking / hard acceleration.
    const targetHeave =
      input.braking && speed > 0.5
        ? -0.014 * speedFactor
        : input.accelerating && speed > 0.5
          ? -0.009 * speedFactor
          : 0;

    // Fixed-substep spring integration (<= 1/240 s) keeps the body motion
    // stable and frame-rate independent; zeta < 1 gives a lively settle.
    const substeps = Math.max(1, Math.ceil(dt / (1 / 240) - 1e-9));
    const h = dt / substeps;
    let roll = Number.isFinite(vehicle.body.rotation.z) ? vehicle.body.rotation.z : 0;
    let pitch = Number.isFinite(vehicle.body.rotation.x) ? vehicle.body.rotation.x : 0;
    for (let i = 0; i < substeps; i++) {
      [roll, dynamics.rollVel] = springStep(roll, dynamics.rollVel, targetRoll, 9, 0.75, h);
      [pitch, dynamics.pitchVel] = springStep(pitch, dynamics.pitchVel, targetPitch, 9, 0.75, h);
      [dynamics.heave, dynamics.heaveVel] = springStep(
        dynamics.heave,
        dynamics.heaveVel,
        targetHeave,
        10,
        0.8,
        h,
      );
    }
    vehicle.body.rotation.z = roll;
    vehicle.body.rotation.x = pitch;
    vehicle.body.position.y = BODY_PIVOT_Y + dynamics.heave;
  }

  vehicle.brakeLight.color.setHex(input.braking ? 0xff2a24 : 0x5c1010);
}
