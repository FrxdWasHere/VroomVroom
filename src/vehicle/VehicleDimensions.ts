/**
 * VehicleDimensions - Single source of truth for the player car's real-world
 * size, shared by the 3D model (VehicleModel) and the drive model
 * (DriveModel) so the visual wheelbase/track can never drift from the
 * physics wheelbase. All values are meters.
 *
 * The car is a GT-style racing coupe: 4.55 m long, 2.00 m wide (outer wheel
 * faces), 1.41 m tall. That fits a standard 3.0-3.5 m lane with margin on
 * both sides while reading as a real car next to 6-7 m two-lane roads.
 *
 * Local-space conventions used by every consumer:
 *   - forward is -Z (nose at z = -length / 2, tail at z = +length / 2),
 *   - +X is the car's right,
 *   - y = 0 is the ground / wheel contact patch, roof at y = height.
 *
 * Invariants (asserted in the vehicle tests):
 *   rearAxleZ - frontAxleZ === wheelbase
 *   track + wheelWidth + 0.02 (spoke protrusion) === width
 */
export const VEHICLE_DIMENSIONS = {
  /** Bumper to bumper (front splitter tip to rear light face). */
  length: 4.55,
  /** Outer wheel face to outer wheel face (spokes sit 1 cm proud). */
  width: 2.0,
  /** Ground to roof. */
  height: 1.41,
  /** Front axle (z = -1.38) to rear axle (z = +1.40), forward is -Z. */
  wheelbase: 2.78,
  /** Left wheel center to right wheel center. */
  track: 1.72,
  wheelRadius: 0.34,
  wheelWidth: 0.26,
  frontAxleZ: -1.38,
  rearAxleZ: 1.4,
} as const;
