# Implementation Plan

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

## Overview

This plan implements the 3D Driving Simulator enhancement through five major workstreams: Zoom System, Camera System, Road Geometry, Building Scaling, and Integration. Each task is designed to be independently testable and builds incrementally toward the complete immersive driving experience.

The implementation leverages the existing MapLibre GL + Three.js rendering architecture, extending it with new custom layers for 3D roads and an enhanced camera controller. Total estimated implementation time: 3-4 days for a skilled developer.

## Tasks

- [x] 1. Implement Smooth Zoom Manager _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_
  - [x] 1.1 Create ZoomManager class with configuration interface _Requirements: 1.1, 1.3_
  - [x] 1.2 Implement smooth interpolation with cubic easing _Requirements: 1.2, 1.5_
  - [x] 1.3 Add wheel event listener and integrate with map _Requirements: 1.1_
  - [x] 1.4 Test zoom transitions from min to max range _Requirements: 1.3, 1.4_

- [x] 2. Build Third-Person Camera Controller _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7_
  - [x] 2.1 Create CameraController class with chase camera math _Requirements: 3.1, 3.2, 3.6_
  - [x] 2.2 Implement camera damping and smooth following _Requirements: 3.4_
  - [x] 2.3 Add look-ahead behavior for road visibility _Requirements: 3.5_
  - [x] 2.4 Integrate zoom distance from ZoomManager _Requirements: 3.1_
  - [x] 2.5 Add obstacle avoidance for camera clipping _Requirements: 3.7_
  - [x] 2.6 Replace map.jumpTo() calls with CameraController _Requirements: 3.2, 3.3_

- [x] 3. Generate 3D Road Geometry System _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8_
  - [x] 3.1 Create RoadGeometryGenerator class _Requirements: 4.1, 4.8_
  - [x] 3.2 Implement road mesh extrusion from coordinates _Requirements: 4.2, 4.3_
  - [x] 3.3 Add lane marking generation (center and edge lines) _Requirements: 4.4, 4.5_
  - [x] 3.4 Create asphalt road material with realistic appearance _Requirements: 4.7_
  - [x] 3.5 Implement road segment pooling for performance _Requirements: 4.8_
  - [x] 3.6 Add intersection handling for seamless transitions _Requirements: 4.6_
  - [x] 3.7 Integrate with MapLibre vector tile queries _Requirements: 4.1_
  - [x] 3.8 Add frustum culling for visible roads only _Requirements: 4.8_

- [x] 4. Implement Building Height Scaling _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5_
  - [x] 4.1 Create BuildingScaleAdjuster class _Requirements: 2.1, 2.2, 2.3_
  - [x] 4.2 Modify fill-extrusion layer paint properties _Requirements: 2.1, 2.2, 2.3_
  - [x] 4.3 Apply scaling on map style load event _Requirements: 2.5_
  - [x] 4.4 Test building visibility from chase camera _Requirements: 2.4_

- [x] 5. Integrate Systems and Polish _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6_
  - [x] 5.1 Connect CameraController to game tick loop _Requirements: 5.1_
  - [x] 5.2 Update road geometry each frame based on vehicle position _Requirements: 5.3_
  - [x] 5.3 Adjust camera field of view to 60-75 degrees _Requirements: 5.2_
  - [x] 5.4 Preserve overhead view toggle functionality _Requirements: 5.6_
  - [x] 5.5 Verify all existing features still function _Requirements: 5.4_
  - [x] 5.6 Optimize rendering for 30+ FPS performance _Requirements: 5.5_
  - [x] 5.7 Add performance monitoring and frame time logging _Requirements: 5.5_

- [x] 6. Advanced Enhancements (Optional) _Requirements: 4.6, 3.7, 5.5_
  - [x] 6.1 Implement level-of-detail (LOD) for distant roads _Requirements: 5.5_
  - [x] 6.2 Add road texture mapping for enhanced realism _Requirements: 4.7_
  - [x] 6.3 Implement dynamic shadows for roads and vehicle _Requirements: 5.1_
  - [x] 6.4 Add ambient occlusion for depth perception _Requirements: 5.1_

- [x] 7. Racing-Game-Style Driving Experience
  - [x] 7.1 Chase camera: fixed zoom independent of obstacle avoidance, smooth heading follow
  - [x] 7.2 Racing HUD: speed (km/h), gear, RPM tachometer, navigation banner, minimap, remaining distance, ETA, driving status
  - [x] 7.3 Motorsport visual language: high-contrast type, translucent panels, restrained accent color
  - [x] 7.4 Vehicle: real-scale 3D model, wheel spin, front wheel steering, body lean, right-lane road alignment, fixed heading rotation
  - [x] 7.5 Driving model: speed-sensitive steering, throttle/brake, gear and RPM readings
  - [x] 7.6 2D map preserved as a separate mode (V key or button), with its own zoom and controls
  - [x] 7.7 Keyboard: A/D only steer the vehicle; map keyboard handler disabled; no camera rotation on A/D
  - [x] 7.8 Locked drive POV: cursor/wheel/drag/orbit/pinch cannot move the chase camera (supersedes Req 1 + 3.1/3.5/3.6/3.7 in drive mode)
  - [x] 7.9 HUD in both 2D and 3D modes; polished flat motorsport styling
  - [x] 7.10 Full audit fixes: 2D gesture follow, startup/re-route resilience, one-way roads, wrong-way status, restart/arrival state

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "4.1", "4.2"] },
    { "id": 1, "tasks": ["1.3", "2.1", "2.2", "2.3", "3.1", "3.2", "3.3", "3.4", "4.3"] },
    { "id": 2, "tasks": ["1.4", "2.4", "3.5", "3.6", "3.7"] },
    { "id": 3, "tasks": ["2.5", "2.6", "3.8", "4.4"] },
    { "id": 4, "tasks": ["5.1", "5.2", "5.3", "5.4", "5.5", "5.6", "5.7"] },
    { "id": 5, "tasks": ["6.1", "6.2", "6.3", "6.4"] }
  ]
}
```

## Notes

### Implementation Strategy

**Phase 1 - Foundation (Tasks 1, 4)**: Establish zoom controls and building scaling first since they're independent of other systems and provide immediate visual improvement.

**Phase 2 - Core 3D (Tasks 2, 3)**: Build camera and road systems in parallel. These are the most complex components and benefit from simultaneous development to identify integration issues early.

**Phase 3 - Integration (Task 5)**: Connect all systems, ensure backwards compatibility, and optimize performance.

**Phase 4 - Polish (Task 6)**: Optional enhancements that improve visual quality but aren't critical for core functionality.

### Key Technical Decisions

**Coordinate System**: Use vehicle position as origin (0,0,0) in Three.js scene. Convert MapLibre Web Mercator coordinates to local meters relative to vehicle.

**Rendering Order**: 
1. MapLibre renders base map and buildings
2. Three.js custom layer renders roads
3. Three.js custom layer renders vehicle
4. MapLibre overlays (route line, markers)

**Performance Targets**:
- Target: 60 FPS on modern hardware
- Minimum: 30 FPS acceptable
- Budget: 16ms per frame (60 FPS) or 33ms (30 FPS)
- Road generation: Max 5ms per frame
- Camera updates: Max 2ms per frame

### Testing Checkpoints

After each wave, verify:

**Wave 1**: Zoom smoothly transitions, buildings are scaled down
**Wave 2**: Camera follows vehicle, roads appear as 3D surfaces
**Wave 3**: All systems integrated, no console errors
**Wave 4**: Performance meets targets, existing features preserved

### Dependencies

**External Libraries** (already in project):
- Three.js (^0.180.0) - 3D rendering
- MapLibre GL (^5.7.0) - Map rendering

**No new dependencies required.**

### Code Organization

Create new files:
- `src/camera/CameraController.ts` - Chase camera logic
- `src/camera/ZoomManager.ts` - Zoom interpolation
- `src/road/RoadGeometryGenerator.ts` - 3D road mesh creation
- `src/road/RoadMaterial.ts` - Material definitions
- `src/road/RoadNetwork.ts` - Road data structures
- `src/environment/BuildingScaleAdjuster.ts` - Building height modification
- `src/utils/CoordinateConverter.ts` - lng/lat ↔ local space

Modify existing:
- `src/main.ts` - Integration and initialization

### Known Challenges

**Challenge 1: Road Geometry Complexity**
- Roads have varying widths, curves, and intersections
- Solution: Start with simple rectangular roads, incrementally add complexity

**Challenge 2: Performance with Many Roads**
- Generating 500+ road meshes could impact FPS
- Solution: Implement frustum culling and mesh pooling (Task 3.5, 3.8)

**Challenge 3: Camera Clipping**
- Camera may intersect buildings when vehicle is near them
- Solution: Implement collision detection and smooth repositioning (Task 2.5)

**Challenge 4: Coordinate Precision**
- Three.js uses 32-bit floats, precision loss at large distances
- Solution: Use vehicle-relative coordinates, re-center when vehicle moves far

### Verification Approach

Each task includes inline verification steps:

**Task 1.4**: Scroll from min to max zoom, verify smooth transition with no jumps
**Task 2.6**: Drive and turn, verify camera follows within 2 degrees of heading
**Task 3.8**: Check FPS with 100+ roads visible, confirm no frame drops
**Task 4.4**: Zoom in and observe buildings, confirm they don't dominate view
**Task 5.6**: Run for 5 minutes, monitor FPS, ensure stays above 30

### Rollback Strategy

If performance issues arise:
1. Reduce road generation distance from 500m to 300m
2. Lower building extrusion detail (reduce polygon count)
3. Disable optional features (shadows, ambient occlusion)
4. Provide overhead-only mode as fallback

Each task is feature-flagged internally to enable/disable during development.

## Verification (2026-12-29)

All tasks 1-7 audited against requirements.md/design.md and the code;
gaps found were fixed rather than re-ticked. Automated verification:
213 unit tests pass (`npm test`) and `npm run build` succeeds.
Live browser/FPS/visual verification still requires running the game
(`npm run dev`) - map tiles and routing need internet access.
