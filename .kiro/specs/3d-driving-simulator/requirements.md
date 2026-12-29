# Requirements Document

> **Superseded in part (29 December 2026, Fred):** the drive POV is now
> **locked** to the low chase framing (11 m behind, 3.6 m high, 14 m
> look-ahead, near-horizon pitch). The cursor, scroll wheel, drag,
> right-drag orbit/pitch, pinch and keyboard cannot change drive-mode
> distance, height, pitch or bearing; only the car's position and heading
> move the camera, and A/D steer only. Requirement 1 (wheel zoom) and
> Requirement 3.1/3.5/3.6/3.7 (25 m / 8 m / 10 m look-ahead / obstacle
> pitch) therefore no longer describe drive mode — wheel zoom applies to
> the overhead 2D map only. The full racing HUD appears in **both** 2D and
> 3D modes. Road coverage is best-effort from loaded tiles within the
> adaptive render distance (180–500 m) and slot cap, not a guarantee of
> every road within 500 m. Where this document conflicts with the above,
> the amendment wins.

## Introduction

The VroomVroom driving game currently provides a 2.5D map-based driving experience with a simple overhead camera view. Users can drive a vehicle along roads displayed as vector tiles on a MapLibre map. While functional, the experience feels like manipulating a game piece on a board rather than actually driving a vehicle through a 3D environment.

This specification defines requirements for transforming VroomVroom into an immersive 3D driving simulator. The enhanced system shall provide realistic third-person camera perspectives, proper 3D road geometry with visible lanes, smooth zoom controls, and appropriately scaled buildings. The user should feel they are driving ON the road within a believable environment, rather than observing from above.

The requirements address five key areas: zoom controls, building proportions, camera perspectives, road geometry, and overall visual experience. All existing navigation, routing, and gameplay features shall be preserved during this enhancement.

## Glossary

- **Third-Person Camera**: A camera positioned behind and above the player's vehicle, following its movement and rotation
- **Chase Camera**: A specific type of third-person camera that maintains a fixed offset behind the subject
- **Road Mesh**: Three-dimensional geometry representing a drivable road surface with width, depth, and texture
- **Lane Marking**: Visual indicators (lines, dashes) painted on road surfaces to delineate traffic lanes
- **Zoom Interpolation**: Smooth mathematical transition between camera distances without discrete steps
- **Camera Damping**: Technique to smooth camera movement by gradually transitioning from current to target position
- **Frustum Culling**: Optimization that skips rendering objects outside the camera's field of view
- **Extrusion**: Process of creating 3D volume from 2D shapes by extending along a path
- **Look-ahead**: Camera behavior where the view point anticipates the vehicle's future position
- **Web Mercator**: Map projection system (EPSG:3857) used by web mapping libraries

## Requirements

### Requirement 1: Smooth and Limitless Zoom Control

**User Story:** As a driver, I want to smoothly zoom in and out using my scroll wheel so that I can get extremely close street-level views or wide area overviews without jarring camera jumps.

#### Acceptance Criteria

1.1 WHEN the user scrolls the mouse wheel, THE system SHALL adjust camera distance using continuous interpolation with no discrete zoom levels.

1.2 WHEN zoom distance transitions from one value to another, THE system SHALL apply smooth easing such that distance changes feel natural and acceleration/deceleration are gradual.

1.3 THE system SHALL support zoom distances from 5 meters (close street view) to 500 meters (wide area view) with no artificial restrictions within that range.

1.4 WHEN zooming occurs, THE system SHALL maintain consistent camera orientation and avoid sudden perspective shifts, clipping artifacts, or disorienting rotations.

1.5 THE system SHALL update zoom distance at least 60 times per second during transition to ensure fluid visual feedback.

### Requirement 2: Realistic Building Proportions

**User Story:** As a driver, I want buildings to appear proportionate to roads and vehicles so that the environment feels like a real city rather than an oversized miniature model.

#### Acceptance Criteria

2.1 THE system SHALL scale building heights to no more than 30% of their original map data values.

2.2 THE system SHALL enforce a maximum building height of 40 meters regardless of original data.

2.3 THE system SHALL maintain a minimum building height of 3 meters to ensure visibility.

2.4 WHEN viewing the environment from the chase camera at default distance, THE buildings SHALL NOT dominate the driver's field of view or obscure road visibility.

2.5 THE system SHALL apply building scaling consistently across all zoom levels.

### Requirement 3: Third-Person Driving Camera

**User Story:** As a driver, I want a camera that follows behind my vehicle like a chase cam so that I feel immersed in the driving experience rather than observing from above.

#### Acceptance Criteria

3.1 THE system SHALL position the camera behind the vehicle at a default distance of 25 meters and height of 8 meters above the road surface.

3.2 WHEN the vehicle moves forward, THE camera SHALL smoothly follow maintaining its relative position behind the vehicle.

3.3 WHEN the vehicle turns, THE camera SHALL rotate to maintain orientation aligned with the vehicle's heading within 2 degrees.

3.4 THE camera SHALL apply damping with a smoothing factor of 0.15 to prevent jarring movements during acceleration, braking, or sharp turns.

3.5 THE camera SHALL point slightly ahead of the vehicle's current position (look-ahead of 10 meters) so that the road ahead is clearly visible.

3.6 THE camera SHALL maintain a pitch angle between 10-20 degrees downward to keep both vehicle and road surface visible.

3.7 WHEN obstacles (buildings, terrain) would occlude the camera view, THE system SHALL smoothly adjust camera position to maintain line of sight to the vehicle.

### Requirement 4: 3D Road Geometry with Lane Markings

**User Story:** As a driver, I want to see roads as actual 3D surfaces with visible lanes and markings so that I can clearly identify the drivable surface and lane boundaries.

#### Acceptance Criteria

4.1 THE system SHALL generate 3D road mesh geometry for all roads visible within 500 meters of the vehicle position.

4.2 THE system SHALL create road surfaces with width of at least 6 meters for two-lane roads (3 meters per lane).

4.3 THE system SHALL render road surfaces with visible thickness (0.1 meters minimum) to establish them as 3D objects rather than flat lines.

4.4 THE system SHALL add center lane markings as dashed yellow/white lines along the road centerline.

4.5 THE system SHALL add edge lane markings as solid white lines along road boundaries where appropriate.

4.6 WHEN roads intersect or connect, THE system SHALL render transitions without gaps, floating geometry, or awkward discontinuities.

4.7 THE system SHALL apply asphalt-like material (dark gray, rough surface) to road geometry for realistic appearance.

4.8 THE system SHALL update road geometry dynamically as the vehicle moves to show roads ahead and remove roads left behind.

### Requirement 5: Immersive Driving Experience

**User Story:** As a driver, I want to feel like I am driving on the roads within the environment rather than manipulating a game piece on a map.

#### Acceptance Criteria

5.1 WHEN driving in chase camera mode at default zoom, THE user SHALL perceive they are positioned ON the road surface rather than observing from high above.

5.2 THE system SHALL maintain a horizontal field of view between 60-75 degrees to provide natural perspective similar to human vision.

5.3 WHEN the vehicle approaches intersections or curves, THE camera look-ahead SHALL make upcoming road geometry clearly visible at least 20 meters in advance.

5.4 THE system SHALL preserve all existing features including navigation route display, HUD elements, keyboard controls, and destination markers.

5.5 THE system SHALL maintain rendering performance of at least 30 frames per second during normal driving with the enhanced 3D view.

5.6 THE user SHALL be able to toggle between the immersive chase camera view and an overhead tactical view using the existing view toggle control.
