# Design Document: 3D Driving Simulator Enhancement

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

This design transforms the existing VroomVroom map-based driving game into an immersive 3D driving simulator. The enhancement introduces true 3D road geometry, a third-person chase camera, realistic environment proportions, and smooth zoom controls—creating an experience where users feel they are ON the road rather than looking AT a map.

### Key Design Decisions

1. **Dual Rendering System**: Combine MapLibre GL's vector tile rendering with Three.js custom geometry for roads and enhanced 3D elements
2. **Procedural Road Geometry**: Generate 3D road meshes dynamically from map vector data
3. **Camera Architecture**: Implement a physics-based third-person camera with smooth following and look-ahead
4. **Continuous Zoom**: Replace discrete zoom levels with smooth, interpolated camera distance control
5. **Scale Normalization**: Apply proportional scaling to buildings and environment elements for realistic driving perspective

## Glossary

- **Road Mesh**: Three.js geometry representing the drivable 3D road surface with lane markings
- **Chase Camera**: Third-person camera positioned behind and slightly above the vehicle
- **Camera Rig**: Container object managing camera position, rotation, and smooth following behavior
- **Road Segment**: Individual section of road between two nodes in the road network
- **Lane Geometry**: Visual representation of individual traffic lanes within a road
- **Extrusion**: Process of converting 2D vector paths into 3D volumetric geometry
- **Camera Damping**: Smoothing technique that reduces abrupt camera movements
- **Look-ahead**: Camera behavior that anticipates vehicle movement direction
- **Zoom Interpolation**: Smooth transition between camera distances using easing functions

## Architecture

### High-Level System Architecture

```mermaid
flowchart TB
    subgraph Input["Input Layer"]
        KB[Keyboard Input]
        MW[Mouse/Scroll Input]
    end
    
    subgraph Core["Core Game Loop"]
        GM[Game Manager]
        TICK[Tick Function]
        RENDER[Render Loop]
    end
    
    subgraph Camera["Camera System"]
        CAM[Camera Controller]
        RIG[Camera Rig]
        ZOOM[Zoom Manager]
        DAMP[Damping System]
    end
    
    subgraph Road["Road System"]
        RG[Road Geometry Generator]
        RM[Road Mesh Manager]
        LANE[Lane Renderer]
        MARK[Marking System]
    end
    
    subgraph Render["Rendering Pipeline"]
        ML[MapLibre Layer]
        T3[Three.js Scene]
        CUST[Custom Layer]
    end
    
    subgraph Env["Environment"]
        BUILD[Building Scaler]
        TERR[Terrain]
        NAV[Navigation Route]
    end
    
    KB --> GM
    MW --> ZOOM
    
    GM --> TICK
    TICK --> CAM
    TICK --> RM
    TICK --> BUILD
    
    CAM --> RIG
    CAM --> DAMP
    ZOOM --> RIG
    
    RG --> RM
    RM --> LANE
    RM --> MARK
    
    TICK --> RENDER
    RENDER --> ML
    RENDER --> T3
    
    T3 --> CUST
    RM --> T3
    BUILD --> ML
    NAV --> ML
```

### Component Interaction Flow

1. **Input Processing**: User inputs (keyboard, mouse wheel) are captured and processed
2. **Game Update**: Main tick function updates vehicle physics, position, and rotation
3. **Camera Update**: Camera system calculates optimal position based on vehicle state and user zoom
4. **Road Generation**: Road geometry is generated/updated based on visible area and vehicle position
5. **Environment Scaling**: Buildings and terrain are proportionally scaled for realistic perspective
6. **Render Pipeline**: MapLibre renders base map and buildings, Three.js renders 3D roads and vehicle
7. **Display**: Combined output is presented to the user with proper depth and perspective

## Components and Interfaces

### 1. Camera Controller System

**Purpose**: Manages third-person camera positioning, smooth following, and zoom behavior

**Key Classes/Interfaces**:

```typescript
interface CameraConfig {
  defaultDistance: number;      // Default camera distance from vehicle (meters)
  minDistance: number;           // Minimum zoom distance
  maxDistance: number;           // Maximum zoom distance
  height: number;                // Camera height above road surface
  lookAheadDistance: number;     // How far ahead camera looks
  dampingFactor: number;         // Smoothing factor (0-1)
  pitchAngle: number;            // Camera pitch in degrees
}

interface CameraState {
  position: THREE.Vector3;
  targetPosition: THREE.Vector3;
  currentDistance: number;
  targetDistance: number;
  rotation: THREE.Euler;
}

class CameraController {
  config: CameraConfig;
  state: CameraState;
  
  update(vehiclePosition: Point, vehicleHeading: number, deltaTime: number): void;
  handleZoom(delta: number): void;
  calculateTargetPosition(vehiclePos: Point, heading: number): THREE.Vector3;
  applyDamping(current: THREE.Vector3, target: THREE.Vector3, dt: number): THREE.Vector3;
}
```

**Behavior**:
- Positions camera behind vehicle at configurable distance
- Applies smooth damping to camera movement (no sudden jumps)
- Implements look-ahead: camera points slightly ahead of vehicle's current position
- Handles zoom with smooth interpolation between min/max distances
- Maintains consistent pitch angle regardless of zoom level

### 2. Road Geometry Generator

**Purpose**: Creates 3D road meshes from map vector data with lane markings

**Key Classes/Interfaces**:

```typescript
interface RoadSegmentData {
  coordinates: [number, number][];  // lng/lat pairs
  width: number;                     // Road width in meters
  lanes: number;                     // Number of lanes
  roadClass: string;                 // Road classification
}

interface RoadMeshData {
  vertices: Float32Array;
  indices: Uint32Array;
  uvs: Float32Array;
  normals: Float32Array;
}

class RoadGeometryGenerator {
  generateRoadMesh(segment: RoadSegmentData): THREE.Mesh;
  createLaneMarkings(segment: RoadSegmentData): THREE.LineSegments;
  extrudeRoadPath(coordinates: [number, number][], width: number): RoadMeshData;
  calculateRoadNormals(vertices: Float32Array): Float32Array;
  generateUVCoordinates(length: number, width: number): Float32Array;
}
```

**Road Mesh Structure**:
- Road surface: Extruded polygon along road centerline
- Default width: 7 meters for two-lane roads (3.5m per lane)
- Thickness: 0.1 meters (visual depth without collision issues)
- Lane markings: Dashed white center line, solid edge lines

**Generation Algorithm**:
1. Query visible road segments from MapLibre vector tiles
2. For each segment:
   - Convert lng/lat coordinates to world space
   - Calculate perpendicular offsets for road edges
   - Create quad strips along road path
   - Generate vertices, indices, normals, and UVs
3. Create lane marking geometry using line segments
4. Apply asphalt material with appropriate textures
5. Add to Three.js scene with proper z-ordering

### 3. Zoom Management System

**Purpose**: Provides smooth, continuous zoom control via scroll wheel

**Key Classes/Interfaces**:

```typescript
interface ZoomConfig {
  minZoom: number;        // Closest zoom (meters from vehicle)
  maxZoom: number;        // Farthest zoom (meters from vehicle)
  zoomSpeed: number;      // Scroll sensitivity multiplier
  interpolationSpeed: number;  // How fast zoom transitions occur
  easingFunction: (t: number) => number;  // Easing curve
}

class ZoomManager {
  config: ZoomConfig;
  currentZoom: number;
  targetZoom: number;
  
  handleWheelEvent(event: WheelEvent): void;
  update(deltaTime: number): void;
  getInterpolatedZoom(): number;
  applyEasing(t: number): number;
}
```

**Behavior**:
- Captures wheel events and updates target zoom distance
- Uses smooth interpolation (not instant jumps) between current and target
- Applies easing function (ease-out cubic) for natural feel
- Clamps zoom within configured min/max range
- No discrete zoom levels—fully continuous
- Integrates with camera controller to update camera distance

**Zoom Range**:
- Minimum: 5 meters (very close, street-level perspective)
- Maximum: 500 meters (wide area view for navigation)
- Default: 25 meters (comfortable driving view)

### 4. Building Scale Adjuster

**Purpose**: Reduces building heights to maintain realistic proportions from driving perspective

**Key Classes/Interfaces**:

```typescript
interface BuildingScaleConfig {
  heightMultiplier: number;    // Global height scaling factor
  maxHeight: number;            // Maximum allowed building height (meters)
  minHeight: number;            // Minimum building height (meters)
}

class BuildingScaleAdjuster {
  config: BuildingScaleConfig;
  
  adjustBuildingLayer(map: maplibregl.Map): void;
  scaleHeight(originalHeight: number): number;
}
```

**Implementation**:
- Modifies MapLibre's fill-extrusion layer paint properties
- Applies height multiplier (default: 0.3x original height)
- Caps maximum building height at 40 meters
- Ensures minimum height of 3 meters for visibility
- Updates dynamically when map style loads

### 5. Road Material System

**Purpose**: Provides realistic road surface appearance with lane markings

**Materials**:

```typescript
// Asphalt road surface
const roadMaterial = new THREE.MeshStandardMaterial({
  color: 0x3a3a3a,
  roughness: 0.9,
  metalness: 0.1,
  side: THREE.DoubleSide
});

// Lane markings (white/yellow lines)
const markingMaterial = new THREE.LineBasicMaterial({
  color: 0xffffff,
  linewidth: 2,
  opacity: 0.9,
  transparent: true
});

// Center line (dashed)
const centerLineMaterial = new THREE.LineDashedMaterial({
  color: 0xffff00,
  linewidth: 2,
  dashSize: 3,
  gapSize: 3,
  opacity: 0.9,
  transparent: true
});
```

## Data Models

### RoadNetwork Data Structure

```typescript
type Point = { lng: number; lat: number };

interface RoadNode {
  id: string;
  position: Point;
  connections: string[];  // IDs of connected nodes
}

interface RoadSegment {
  id: string;
  nodeA: string;
  nodeB: string;
  coordinates: Point[];     // Intermediate points for curves
  width: number;
  lanes: number;
  roadClass: string;
  mesh?: THREE.Mesh;        // Generated 3D geometry
  markings?: THREE.LineSegments;
}

interface RoadNetwork {
  nodes: Map<string, RoadNode>;
  segments: Map<string, RoadSegment>;
  
  getSegmentsInBounds(bounds: BoundingBox): RoadSegment[];
  getNearestSegment(point: Point): RoadSegment | undefined;
}
```

### Camera Configuration Data

```typescript
interface CameraSettings {
  chase: {
    distance: number;      // 25 meters default
    height: number;        // 8 meters above road
    pitch: number;         // 15 degrees downward
    lookAhead: number;     // 10 meters ahead of vehicle
    damping: number;       // 0.15 for smooth following
  };
  zoom: {
    min: number;           // 5 meters
    max: number;           // 500 meters
    speed: number;         // 0.1 per wheel delta
    easing: 'cubic-out';
  };
}
```

## Error Handling

### Road Generation Failures
- **Issue**: Map tiles fail to load or contain invalid geometry
- **Handling**: Fall back to simple rectangular road placeholder, log warning to console
- **Recovery**: Retry tile loading on next frame update

### Camera Clipping Issues
- **Issue**: Camera position intersects with buildings or terrain
- **Handling**: Implement collision detection, gradually move camera away from obstacles
- **Recovery**: Smoothly transition to valid position using damping

### Zoom Boundary Violations
- **Issue**: User attempts to zoom beyond configured limits
- **Handling**: Clamp zoom value to min/max range, provide subtle visual feedback
- **Recovery**: No recovery needed, continue normal operation

### Performance Degradation
- **Issue**: Too many road segments cause FPS drop
- **Handling**: Implement frustum culling, limit visible road segments to 500m radius
- **Recovery**: Dynamically reduce render distance if FPS drops below 30

## Testing Strategy

### Unit Tests
1. **CameraController**: Test position calculation, damping, zoom interpolation
2. **RoadGeometryGenerator**: Verify mesh generation from coordinate arrays
3. **ZoomManager**: Test smooth interpolation and boundary clamping
4. **BuildingScaleAdjuster**: Confirm height scaling formulas

### Integration Tests
1. **Camera + Vehicle**: Verify camera follows vehicle smoothly during driving
2. **Road Generation + MapLibre**: Test road mesh alignment with map tiles
3. **Zoom + Camera**: Ensure zoom changes smoothly update camera distance
4. **Building Scaling + Rendering**: Confirm buildings render at correct height

### Visual/Manual Tests
1. **Driving Experience**: Drive various routes, confirm camera feels natural
2. **Zoom Smoothness**: Test scroll wheel at different speeds, verify no jank
3. **Road Appearance**: Verify lanes are visible, markings are clear
4. **Building Proportions**: Confirm buildings don't dominate view or look miniature
5. **Performance**: Monitor FPS during driving, ensure stable 60fps

### Acceptance Criteria Validation

Each requirement from the specification will be validated:

1. **Smooth Zoom**: Scroll through full zoom range, verify continuous interpolation
2. **Building Proportions**: Measure rendered heights, confirm <40m max
3. **Third-Person Camera**: Drive and turn, verify camera stays behind vehicle
4. **3D Roads**: Examine road surface, confirm visible width and lane markings
5. **Immersive Feel**: Subjective assessment of "on road" vs "looking at map"

## Implementation Notes

### Performance Considerations

**Road Mesh Pooling**: Reuse Three.js geometry instances rather than creating/destroying each frame
- Maintain a pool of 100 road mesh objects
- Update vertex positions rather than recreating meshes
- Reduces garbage collection pressure

**Level of Detail (LOD)**: 
- Near roads (< 50m): Full geometry with detailed markings
- Medium roads (50-200m): Simplified geometry, fewer vertices
- Far roads (> 200m): Single line representation or culled entirely

**Frustum Culling**: Only render road segments visible in camera view
- Pre-compute bounding boxes for road segments
- Check intersection with camera frustum before rendering
- Skip segments completely outside view

### Coordinate System Conversion

MapLibre uses Web Mercator projection (EPSG:3857), Three.js uses local Cartesian coordinates.

**Conversion Pipeline**:
1. lng/lat → Mercator coordinates (MapLibre's MercatorCoordinate)
2. Mercator → Local meters (centered on vehicle position)
3. Apply world scale factor (111,320 meters per degree)
4. Convert to Three.js Vector3 coordinates

**Reference Point**: Vehicle position serves as origin (0, 0, 0) in Three.js scene

### Camera Mathematics

**Chase Camera Position**:
```
cameraPosition = vehiclePosition + (
  backward_vector * distance +
  up_vector * height +
  forward_vector * lookAhead
)
```

Where:
- `backward_vector = -normalize(vehicleHeading)`
- `up_vector = (0, 1, 0)` in world space
- `forward_vector = normalize(vehicleHeading)`

**Damping Formula**:
```
newPosition = lerp(currentPosition, targetPosition, dampingFactor * deltaTime * 60)
```

This provides framerate-independent smooth following.

### Integration with Existing Code

**Minimal Disruption Strategy**:
1. Keep existing MapLibre map instance and configuration
2. Add Three.js scene as overlay via CustomLayerInterface
3. Extend tick() function with camera and road updates
4. Replace map.jumpTo() camera control with custom CameraController
5. Inject BuildingScaleAdjuster into map 'style.load' event
6. Add ZoomManager wheel event listener to map container

**Backwards Compatibility**:
- Preserve overhead view toggle (V key)
- Maintain existing HUD and navigation features
- Keep route line and destination marker functional
- Support existing keyboard controls without changes

## Correctness Properties

### Property 1: Camera Always Maintains Valid Position

**Statement**: For any vehicle position P and heading H within the map bounds, the camera position C calculated by the CameraController SHALL be positioned behind the vehicle such that the vector from C to P points in direction H ± 20 degrees, AND C shall be at least `minDistance` and at most `maxDistance` meters from P.

**Validates: Requirements 3.1, 3.2, 3.3, 3.6**

---

### Property 2: Road Mesh Alignment with Map Data

**Statement**: For any road segment S with coordinates [C1, C2, ..., Cn] from map vector data, the generated Three.js mesh M SHALL have vertices positioned such that M's centerline coincides with the path defined by [C1, C2, ..., Cn] within a tolerance of 0.5 meters.

**Validates: Requirements 4.1, 4.2, 4.3, 4.6**

---

### Property 3: Smooth Zoom Interpolation

**Statement**: For any zoom command Z at time T0 that sets targetZoom to value D, the camera distance SHALL transition from currentDistance to D using continuous interpolation such that at any time T1 > T0, the distance is strictly between currentDistance and D (or equal to D if interpolation is complete), with no discontinuous jumps exceeding 0.1 meters between consecutive frames.

**Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5**

---

### Property 4: Building Height Scaling Bounds

**Statement**: For any building B with original height H in the map data, the rendered height H' SHALL satisfy: `max(minHeight, min(H * heightMultiplier, maxHeight))` where minHeight = 3m, heightMultiplier = 0.3, maxHeight = 40m.

**Validates: Requirements 2.1, 2.2, 2.3**

---

### Property 5: Road Surface Visibility

**Statement**: For any road segment S visible in the camera frustum when zoom distance is ≤ 100 meters, there SHALL exist a Three.js mesh M in the scene such that M represents a surface with width W ≥ 6 meters and contains visible lane marking geometry.

**Validates: Requirements 4.1, 4.4, 4.5, 4.7**

## Mermaid Diagrams

### Camera Update Sequence

```mermaid
sequenceDiagram
    participant T as Tick Function
    participant C as Camera Controller
    participant Z as Zoom Manager
    participant D as Damping System
    participant M as MapLibre
    
    T->>C: update(vehiclePos, heading, dt)
    C->>Z: getCurrentZoom()
    Z-->>C: interpolated distance
    
    C->>C: calculateTargetPosition()
    
    C->>D: applyDamping(current, target, dt)
    D-->>C: smoothed position
    
    C->>C: updateCameraTransform()
    
    C->>M: setCamera(position, bearing, pitch)
    M-->>T: render updated view
```

### Road Generation Pipeline

```mermaid
flowchart LR
    A[Map Tiles Load] --> B[Query Road Features]
    B --> C{Road Visible?}
    C -->|Yes| D[Extract Coordinates]
    C -->|No| E[Skip]
    D --> F[Calculate Road Width]
    F --> G[Generate Mesh Geometry]
    G --> H[Create Lane Markings]
    H --> I[Apply Materials]
    I --> J[Add to Three.js Scene]
    J --> K[Store in RoadNetwork]
    K --> L[Render]
```

### Zoom Control Flow

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> ZoomingIn: Scroll Up
    Idle --> ZoomingOut: Scroll Down
    
    ZoomingIn --> Interpolating: Set Target Distance
    ZoomingOut --> Interpolating: Set Target Distance
    
    Interpolating --> Interpolating: Update (dt)
    Interpolating --> Idle: Distance == Target
    
    note right of Interpolating
        Smoothly lerp from
        current to target
        using easing function
    end note
```

---

This design provides a complete blueprint for transforming the map-based driving game into an immersive 3D driving simulator while preserving existing functionality and maintaining performance.
