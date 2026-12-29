import maplibregl, { type LngLatLike, type CustomLayerInterface } from 'maplibre-gl';
import * as THREE from 'three';
import './style.css';
import { BuildingScaleAdjuster } from './environment/BuildingScaleAdjuster';
import { ZoomManager } from './camera/ZoomManager';
import { CameraController, horizontalToVerticalFov } from './camera/CameraController';
import { RoadManager } from './road/RoadManager';
import { ROAD_THICKNESS } from './road/RoadGeometryGenerator';
import { PerformanceMonitor } from './utils/PerformanceMonitor';
import { metersBetween, movePoint, type GeoPoint } from './utils/CoordinateConverter';
import { createDriveState, stepDrive, computeDrivetrain, rightLaneOffsetMeters, alignHeadingToRoad, laneAssistSteer, steerInputFromKeys } from './vehicle/DriveModel';
import { createVehicle, updateVehicleVisual } from './vehicle/VehicleModel';
import { RouteNavigation } from './navigation/RouteNavigation';
import { Hud, type HudTone } from './hud/Hud';
import { MinimapRenderer } from './hud/Minimap';

type Point = GeoPoint;

const START: Point = { lng: -73.9849, lat: 40.7480 }; // on 5th Ave (not inside the Empire State Building)
const DESTINATION: Point = { lng: -73.9788, lat: 40.7527 };
const WORLD_SCALE = 111_320;
/** Chase-camera horizontal FOV in degrees (Requirement 5.2: keep within 60-75). */
const CHASE_HORIZONTAL_FOV = 68;
/** MapLibre's default vertical FOV, restored for the overhead 2D map. */
const MAP_VERTICAL_FOV = 36.87;
/** Default chase-camera distance in meters (also restored on restart). */
const DEFAULT_DRIVE_ZOOM = 11;
/** Zoom the overhead 2D map starts at; afterwards it keeps its own zoom. */
const MAP_MODE_ZOOM = 16.3;

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty', // replaced by pruned style below
  center: [START.lng, START.lat],
  zoom: 20,
  pitch: 82, // low chase POV; MapLibre pitch 0 would be top-down
  bearing: 0,
  attributionControl: false,
  // Locked drive POV: the cursor must never move the camera. Every map
  // gesture starts disabled; syncMapInteractions() re-enables pan/zoom
  // only in the overhead 2D map, never in drive mode.
  dragPan: false,
  dragRotate: false,
  boxZoom: false,
  doubleClickZoom: false,
  touchZoomRotate: false,
  touchPitch: false,
  // Task 7.7: the map's own keyboard handler stays off so A/D (and the arrow
  // keys) only steer the vehicle; the camera follows the vehicle heading.
  keyboard: false,
  maxZoom: 24,
  minZoom: 10,
  maxPitch: 85,
  // Wheel is handled manually below: ignored in drive mode (locked POV),
  // map zoom in overhead mode.
  scrollZoom: false,
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');

// Prune the Liberty style before it renders: POI/airport/water labels and
// one-way arrows are the expensive, cluttering symbol layers (and their
// missing sprite icons spam errors). Road + place names stay for 2D mode.
// If the fetch fails the plain style URL above still loads.
fetch('https://tiles.openfreemap.org/styles/liberty')
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
  .then((style) => {
    style.layers = style.layers.filter((layer: { id: string }) =>
      !/^(poi_|airport|waterway_line_label|water_name|road_one_way)/.test(layer.id));
    for (const layer of style.layers) {
      if (layer.id === 'building-3d') {
        layer.paint = { ...layer.paint, 'fill-extrusion-color': '#dde2e8', 'fill-extrusion-opacity': 0.96 };
      }
      if (layer.id === 'background') {
        layer.paint = { ...layer.paint, 'background-color': '#dfe3e6' };
      }
    }
    map.setStyle(style);
  })
  .catch(() => { /* keep the URL style */ });

const destinationMarker = document.createElement('div');
destinationMarker.className = 'destination-marker';
destinationMarker.innerHTML = '<span></span>';
new maplibregl.Marker({ element: destinationMarker }).setLngLat(DESTINATION as LngLatLike).addTo(map);

// Player arrow for the overhead map: the 3D car is only a few pixels at
// map zoom, so 2D mode gets a proper heading arrow (hidden in drive mode).
const playerMarkerEl = document.createElement('div');
playerMarkerEl.className = 'player-marker';
playerMarkerEl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 L19 21 L12 16.5 L5 21 Z"/></svg>';
const playerMarker = new maplibregl.Marker({ element: playerMarkerEl, rotationAlignment: 'map' })
  .setLngLat([START.lng, START.lat]).addTo(map);
playerMarkerEl.style.display = 'none';

// Three.js scene: vehicle and 3D roads
const scene = new THREE.Scene();
const camera = new THREE.Camera();
const vehicle = createVehicle();
scene.add(vehicle.root);

const light = new THREE.HemisphereLight(0xffffff, 0x23394e, 2.8);
scene.add(light);
const sun = new THREE.DirectionalLight(0xffffff, 2.4);
sun.position.set(-30, 70, 40);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.camera.left = -40;
sun.shadow.camera.right = 40;
sun.shadow.camera.top = 40;
sun.shadow.camera.bottom = -40;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 220;
sun.shadow.bias = -0.0008;
sun.shadow.normalBias = 0.02;
scene.add(sun);
scene.add(sun.target);

const roadManager = new RoadManager(map, START);
scene.add(roadManager.getGroup());

const zoomManager = new ZoomManager();
// Fixed low chase framing from the reference: 11m behind, 3.6m high, 14m
// look-ahead, MapLibre pitch ~81.8. min=max=default distance and obstacle
// avoidance off, so nothing - cursor, wheel, or buildings - can change
// the distance, height, or pitch. Only position + heading follow the car.
const cameraController = new CameraController(zoomManager, {
  defaultDistance: DEFAULT_DRIVE_ZOOM,
  minDistance: DEFAULT_DRIVE_ZOOM,
  maxDistance: DEFAULT_DRIVE_ZOOM,
  height: 3.6,
  lookAheadDistance: 14,
  obstacleAvoidance: false,
}, map);
const perf = new PerformanceMonitor();
const buildingScaler = new BuildingScaleAdjuster();
const cullFrustum = new THREE.Frustum();
const navigation = new RouteNavigation();
const hud = new Hud();
const minimap = new MinimapRenderer(document.querySelector<HTMLCanvasElement>('#minimap')!);
const turnPreview = new MinimapRenderer(document.querySelector<HTMLCanvasElement>('#turn-preview')!);
const routePreview = new MinimapRenderer(document.querySelector<HTMLCanvasElement>('#route-preview')!);

const drive = createDriveState();
let position = { ...START };
let running = true; // driveable from the first frame; roads snap in when tiles land
let completed = false;
let drivingView = true;
/** Overhead map zoom remembered while in drive mode (Task 7.6). */
let savedMapZoom = MAP_MODE_ZOOM;
/** Last vehicle position the overhead map auto-followed to. */
let lastFollowedPosition: Point | null = null;
let statusOverride: string | null = 'LOADING THE CITY…';
let loadStartedAt = performance.now();
let mapLoaded = false;
let snappedToRoadOnce = false;
const keys = new Set<string>();
type RoadSegment = { a: Point; b: Point; width?: number; lanes?: number; oneway?: boolean };
let roads: RoadSegment[] = [];
let lastRoadRefresh = 0;
let roadSource: string | undefined;
let onRoad = false;
let routeCoords: [number, number][] = [];
let lastRouteDisplayIndex = 0;
let refetchingRoute = false;
let originalRouteCoords: [number, number][] = [];
let routeIsFallback = false;
let offRouteSince = 0;
let nextReplanAt = 0;
let replanBackoffMs = 5000;
let routeProgressOffset = 0;
let routeJourneyTotal = 0;
let wrongWayOnRoad = false;
let userMapGesture = false;
let followSuspendedFrom: Point | null = null;
/** Incremented to invalidate an in-flight route re-plan (e.g. after restart). */
let routeRefetchId = 0;
let initialized = false;

const arrivalEl = document.querySelector<HTMLElement>('#arrival')!;
const arrivalCopyEl = document.querySelector<HTMLElement>('#arrival-copy')!;
const streetToggleEl = document.querySelector<HTMLButtonElement>('#street-toggle')!;
const streetToggleLabelEl = document.querySelector<HTMLElement>('#street-toggle-label');
const scrollHintEl = document.querySelector<HTMLElement>('#scroll-hint');

interface FetchedRoute { coords: [number, number][]; fallback: boolean }

async function fetchRoute(from: Point, to: Point): Promise<FetchedRoute> {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
    // A hung request must never wedge re-routing for the whole session.
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Route fetch failed');
    const data = await response.json();
    const raw = data?.code === 'Ok' ? data.routes?.[0]?.geometry?.coordinates : null;
    if (Array.isArray(raw)) {
      const coords = raw.filter(
        (c: unknown): c is [number, number] =>
          Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]),
      );
      if (coords.length >= 2) return { coords, fallback: false };
    }
    throw new Error('Invalid route response');
  } catch (error) {
    console.warn('Route fetch failed, using straight line:', error);
    return { coords: [[from.lng, from.lat], [to.lng, to.lat]], fallback: true };
  }
}

function updateRouteDisplay(projectionPoint?: Point | null) {
  if (!routeCoords.length) return;
  const index = navigation.getProgressIndex();
  const tail = routeCoords.slice(index + 1);
  // Draw from the car's projection on the segment, not the segment's
  // start vertex (which spurs backwards behind the car on long segments).
  const head: [number, number] = projectionPoint
    ? [projectionPoint.lng, projectionPoint.lat]
    : routeCoords[Math.min(index, routeCoords.length - 1)];
  const remaining: [number, number][] = [head, ...tail];
  if (remaining.length < 2) {
    const source = map.getSource('route') as maplibregl.GeoJSONSource | undefined;
    source?.setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });
    return;
  }
  const source = map.getSource('route') as maplibregl.GeoJSONSource | undefined;
  source?.setData({
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates: remaining },
  });
}

/**
 * Refresh the road data from the MapLibre vector tiles.
 * Updates both the 3D road meshes and the physics road segments.
 */
function refreshRoads() {
  if (!roadSource) return;
  // Physics must come from tiles around the car at driving zoom. In the
  // overhead map, a far pan / zoom-out would otherwise replace detailed
  // segments with coarse geometry or clear the meshes.
  if (!drivingView && (map.getZoom() < 14 || metersBetween(map.getCenter(), position) > 600)) {
    lastRoadRefresh = performance.now();
    return;
  }
  const physics = roadManager.refresh(position, perf.renderDistance);
  lastRoadRefresh = performance.now();
  if (physics.length) {
    roads = physics;
    if (!initialized) {
      initialized = true;
      statusOverride = null;
    }
    // Settle the car onto its lane once road data exists (retry each
    // refresh: the first tiles may not include the start street yet).
    if (!snappedToRoadOnce && Math.abs(drive.speed) < 1 && metersBetween(position, START) < 60) {
      const snapped = snapToRoad(position);
      if (snapped && snapped.distance < 100) {
        snappedToRoadOnce = true;
        position = snapped.point;
        drive.heading = snapped.angle;
        onRoad = true;
        cameraController.reset(position, drive.heading);
        applyCurrentView();
      }
    }
  }
}

/**
 * Find the closest road segment and return the point on the right lane.
 * The returned angle is the road direction, biased to match `direction`.
 */
function snapToRoad(
  point: Point,
  direction?: number,
): { point: Point; angle: number; distance: number; width?: number; wrongWay: boolean } | undefined {
  let best:
    | { point: Point; angle: number; distance: number; width?: number; lanes?: number; wrongWay: boolean }
    | undefined;
  let bestScore = Infinity;
  const scaleX = WORLD_SCALE * Math.cos(point.lat * Math.PI / 180);
  for (const { a, b, width, lanes, oneway } of roads) {
    const ax = (a.lng - point.lng) * scaleX, ay = (a.lat - point.lat) * WORLD_SCALE;
    const dx = (b.lng - a.lng) * scaleX, dy = (b.lat - a.lat) * WORLD_SCALE;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq < 0.01) continue;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
    const distance = Math.hypot(ax + t * dx, ay + t * dy);
    let angle = Math.atan2(dx, dy);
    // One-way: a->b is the legal direction; never flip it to match a
    // wrong-way driver. Two-way segments bias to the driver's heading.
    const wrongWay =
      oneway === true && direction !== undefined && Math.cos(angle - direction) < 0;
    if (!oneway && direction !== undefined && Math.cos(angle - direction) < 0) angle += Math.PI;
    const score =
      distance +
      (direction === undefined || oneway ? 0 : (1 - Math.cos(angle - direction)) * 3) +
      (wrongWay ? 2 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = {
        point: { lng: a.lng + t * (b.lng - a.lng), lat: a.lat + t * (b.lat - a.lat) },
        angle,
        distance,
        width,
        lanes,
        wrongWay,
      };
    }
  }
  if (!best) return undefined;
  // Drive on the right-hand lane (of the legal direction on one-ways).
  best.point = movePoint(best.point, best.angle + Math.PI / 2, rightLaneOffsetMeters(best.width ?? 0, best.lanes));
  return best;
}

let renderer: THREE.WebGLRenderer | undefined;
const roadLayer: CustomLayerInterface = {
  id: 'player-car',
  type: 'custom',
  renderingMode: '3d',
  onAdd(map, gl) {
    renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
    renderer.autoClear = false;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  },
  render(_gl, args) {
    if (!renderer) return;
    // Use the road origin (fixed between refreshes) as the local coordinate origin
    // so roads and vehicle stay aligned while the vehicle moves.
    const origin = roadManager.getOrigin();
    const coordinate = maplibregl.MercatorCoordinate.fromLngLat([origin.lng, origin.lat], 0);
    const scale = coordinate.meterInMercatorCoordinateUnits();
    const transform = new THREE.Matrix4()
      .makeTranslation(coordinate.x, coordinate.y, coordinate.z)
      .scale(new THREE.Vector3(scale, -scale, scale))
      .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
    const projection = new THREE.Matrix4()
      .fromArray(args.defaultProjectionData.mainMatrix)
      .multiply(transform);
    camera.projectionMatrix.copy(projection);
    camera.projectionMatrixInverse.copy(projection).invert();

    const local = roadManager.toLocal(position);
    // Rest the vehicle on top of the road surface.
    vehicle.root.position.set(local.x, onRoad ? ROAD_THICKNESS : 0, local.z);
    // Local +z points south, so a heading of 0 (north) faces -z in local space.
    vehicle.root.rotation.y = -drive.heading;

    // Frustum culling for 3D road meshes
    cullFrustum.setFromProjectionMatrix(projection);
    roadManager.cull(cullFrustum);

    renderer.resetState();
    renderer.render(scene, camera);
  },
  onRemove() { renderer?.dispose(); renderer = undefined; },
};

/**
 * Task 5.3 / Requirement 5.2: the chase camera keeps a 60-75 degree
 * horizontal FOV at any aspect ratio. The overhead map instead uses
 * MapLibre's default vertical FOV so its zoom behaves like a normal map.
 */
function updateFieldOfView() {
  if (!drivingView) {
    map.setVerticalFieldOfView(MAP_VERTICAL_FOV);
    return;
  }
  const canvas = map.getCanvas();
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  const horizontalFov = Math.min(75, Math.max(60, CHASE_HORIZONTAL_FOV));
  map.setVerticalFieldOfView(horizontalToVerticalFov(horizontalFov, aspect));
}

/**
 * Map gestures must never fight the auto-following camera (Task 7.7).
 * In drive mode every map gesture is off - drag pan, right-drag
 * orbit/pitch, box zoom, double-click zoom, pinch, touch pitch, scroll
 * zoom and keyboard - so the cursor cannot affect the locked POV at all.
 * In overhead mode pan, pinch and
 * double-click zoom are the map's own controls (Task 7.6), while the map
 * still recenters on the vehicle as it moves. Keyboard stays off in both.
 */
function syncMapInteractions() {
  map.keyboard.disable();
  map.scrollZoom.disable();
  map.dragRotate.disable();
  map.touchPitch.disable();
  if (drivingView) {
    map.dragPan.disable();
    map.boxZoom.disable();
    map.doubleClickZoom.disable();
    map.touchZoomRotate.disable();
  } else {
    map.dragPan.enable();
    map.boxZoom.enable();
    map.doubleClickZoom.enable();
    map.touchZoomRotate.enable();
    // Overhead stays north-up: pinch may zoom, never rotate.
    map.touchZoomRotate.disableRotation();
  }
}

function applyCurrentView() {
  updateFieldOfView();
  if (drivingView) {
    cameraController.update(position, drive.heading, 0);
    cameraController.applyToMap(map);
  } else {
    map.jumpTo({ center: [position.lng, position.lat], zoom: savedMapZoom, pitch: 0, bearing: 0 });
    lastFollowedPosition = { ...position };
  }
}

function reset() {
  position = { ...START };
  // Whole drive state, not a subset: stale yawRate/steerVelocity used to
  // kick the car/wheels when restarting mid-turn. Held keys are cleared
  // so holding W through R (or on the arrival screen) cannot launch it.
  Object.assign(drive, createDriveState());
  keys.clear();
  previousGear = undefined;
  completed = false;
  onRoad = false;
  snappedToRoadOnce = false;
  wrongWayOnRoad = false;
  arrivalEl.hidden = true;

  const snapped = snapToRoad(position);
  if (snapped && snapped.distance < 30) {
    position = snapped.point;
    drive.heading = snapped.angle;
    onRoad = true;
  }
  // The chase distance is locked; the overhead map keeps the zoom the
  // player chose for it (Task 7.6).
  if (!drivingView) savedMapZoom = map.getZoom();
  zoomManager.setZoom(DEFAULT_DRIVE_ZOOM);
  cameraController.reset(position, drive.heading);
  // A route re-plan started before the restart must not land afterwards.
  routeRefetchId++;
  refetchingRoute = false;
  offRouteSince = 0;
  nextReplanAt = 0;
  replanBackoffMs = 5000;
  routeProgressOffset = 0;
  // Restore the ORIGINAL start->destination route, not whatever truncated
  // re-plan was active when the previous run ended.
  if (originalRouteCoords.length) routeCoords = originalRouteCoords;
  routeJourneyTotal = 0;
  if (routeCoords.length) {
    navigation.setRoute(routeCoords);
    routeJourneyTotal = navigation.getTotalDistance();
    lastRouteDisplayIndex = 0;
    updateRouteDisplay();
  }
  lastRoadRefresh = 0; // refresh physics around START promptly
  if (initialized) statusOverride = null;
  applyCurrentView();
  updateDriveHud(0.05);
}

/**
 * Task 5.4 / 7.6: toggle between the chase camera and the overhead 2D map
 * (V key or the on-screen button). The chase framing is locked; only the
 * overhead map zoom is saved on exit and restored on entry.
 * Route line, destination marker, HUD and driving controls are untouched.
 */
function syncModeLayers() {
  playerMarkerEl.style.display = drivingView ? 'none' : 'block';
  destinationMarker.style.display = drivingView ? 'none' : 'block';
  roadManager.getGroup().visible = drivingView;
  if (map.getLayer('3d-buildings')) {
    map.setLayoutProperty('3d-buildings', 'visibility', drivingView ? 'visible' : 'none');
  }
  // POI/label symbol layers are expensive at chase pitch and clutter the
  // driving view; the overhead map keeps its labels.
  for (const layer of map.getStyle()?.layers ?? []) {
    if (layer.type === 'symbol' && layer.id !== 'route-arrows') {
      map.setLayoutProperty(layer.id, 'visibility', drivingView ? 'none' : 'visible');
    }
  }
}

function setDrivingView(enabled: boolean) {
  if (enabled === drivingView) return;
  if (enabled) {
    savedMapZoom = map.getZoom();
    drivingView = true;
    syncMapInteractions();
    zoomManager.setZoom(DEFAULT_DRIVE_ZOOM);
    cameraController.reset(position, drive.heading);
    // FOV first, so the camera's zoom math uses the chase FOV immediately.
    applyCurrentView();
    hud.setMode('drive');
    if (streetToggleLabelEl) streetToggleLabelEl.textContent = '2D MAP';
    streetToggleEl.title = 'Switch to 2D map (V)';
    if (scrollHintEl) scrollHintEl.textContent = 'Locked POV';
  } else {
    drivingView = false;
    followSuspendedFrom = null;
    syncMapInteractions();
    applyCurrentView();
    hud.setMode('map');
    if (streetToggleLabelEl) streetToggleLabelEl.textContent = '3D DRIVE';
    streetToggleEl.title = 'Switch to 3D drive (V)';
    if (scrollHintEl) scrollHintEl.textContent = 'Map zoom';
  }
  // aria-pressed (mirrored by Hud.setMode) means "2D map on"; the active
  // class means the same thing, not the opposite.
  streetToggleEl.classList.toggle('active', !enabled);
  syncModeLayers();
}

function driveVehicle(dt: number) {
  const accelerate = keys.has('w') || keys.has('arrowup');
  const brake = keys.has('s') || keys.has('arrowdown');
  // Task 7.7: A/D and Left/Right only steer the vehicle. Nothing here (or in
  // the map, whose keyboard handler is disabled) rotates the camera; the
  // chase camera auto-follows the vehicle heading in tick().
  const steer = steerInputFromKeys(keys);

  // Lane-keeping assist (real driving-game feel): when the driver is not
  // steering, gently steer toward the lane ahead; manual A/D always wins.
  let effectiveSteer = steer;
  if (steer === 0 && drive.speed > 1) {
    const lane = snapToRoad(position, drive.heading);
    if (lane && !lane.wrongWay && lane.distance < Math.max(4, (lane.width ?? 7) / 2 + 2)) {
      const east = (lane.point.lng - position.lng) * 111320 * Math.cos((position.lat * Math.PI) / 180);
      const north = (lane.point.lat - position.lat) * 111320;
      const lateralRight = east * Math.cos(drive.heading) - north * Math.sin(drive.heading);
      const headingErr = Math.atan2(Math.sin(lane.angle - drive.heading), Math.cos(lane.angle - drive.heading));
      effectiveSteer = laneAssistSteer(lateralRight, headingErr, drive.speed);
    }
  }
  const appliedDt = stepDrive(drive, { accelerate, brake, steer: effectiveSteer, onRoad }, dt);

  const proposed = movePoint(position, drive.heading, drive.speed * appliedDt);
  const snapped = snapToRoad(proposed, drive.heading);
  const captureGate = snapped ? Math.max(4, (snapped.width ?? 7) / 2 + 2) : 0;
  if (snapped && snapped.distance < captureGate) {
    wrongWayOnRoad = snapped.wrongWay;
    // Fluid lane capture: ease toward the lane point instead of teleporting
    // onto it every frame (the old hard snap made turns feel on-rails/jerky,
    // especially when the nearest segment switched at intersections).
    // Stronger pull when far from the lane or barely steering; weaker while
    // the driver is actively steering so A/D visibly moves the car.
    // Lane capture is speed-gated: a parked car must not slide sideways
    // into lane centre, and a wrong-way car is never pulled into the
    // oncoming lane. Blend only the lateral component so translation
    // speed stays honest.
    if (!snapped.wrongWay && Math.abs(drive.speed) > 0.5) {
      const steeringHard = Math.abs(steer) > 0;
      const pullRate = steeringHard ? 1.2 : 2.6;
      const blend = 1 - Math.exp(-pullRate * appliedDt);
      const east = (snapped.point.lng - proposed.lng) * WORLD_SCALE * Math.cos((proposed.lat * Math.PI) / 180);
      const north = (snapped.point.lat - proposed.lat) * WORLD_SCALE;
      const sinH = Math.sin(drive.heading);
      const cosH = Math.cos(drive.heading);
      const lateralRight = east * cosH - north * sinH;
      const corrected = movePoint(proposed, drive.heading + Math.PI / 2, lateralRight * blend);
      position = corrected;
    } else {
      position = proposed;
    }
    onRoad = true;
    // Heading alignment must never override the driver: at speed its old
    // 0.55 rad/s exceeded total steering yaw authority, pinning the car
    // to the segment. Only assist when not steering, error is small.
    if (steer === 0 && !snapped.wrongWay && Math.abs(drive.speed) > 0.5) {
      const headingErr = Math.atan2(
        Math.sin(snapped.angle - drive.heading),
        Math.cos(snapped.angle - drive.heading),
      );
      if (Math.abs(headingErr) < 0.35) {
        drive.heading = alignHeadingToRoad(drive.heading, snapped.angle, 0.35 * appliedDt);
      }
    }
  } else {
    position = proposed;
    onRoad = false;
    wrongWayOnRoad = false;
  }

  if (metersBetween(position, DESTINATION) < 35) {
    const arrivalSpeed = Math.round(Math.abs(drive.speed) * 3.6);
    completed = true;
    drive.speed = 0;
    drive.throttle = 0;
    arrivalEl.hidden = false;
    arrivalCopyEl.textContent = `You reached the destination at ${arrivalSpeed} km/h.`;
    hud.setRouteInfo(0, 0, 1);
    document.querySelector<HTMLButtonElement>('#restart')?.focus();
  }
}

function currentStatus(navWrongWay = false, navOffRoute = false): { text: string; tone: HudTone } {
  if (statusOverride) return { text: statusOverride, tone: 'muted' };
  if (completed) return { text: 'DESTINATION REACHED', tone: 'accent' };
  if (wrongWayOnRoad || navWrongWay) return { text: 'WRONG WAY', tone: 'warn' };
  if (drive.speed < -0.2) return { text: 'REVERSING', tone: 'warn' };
  if (!onRoad) return { text: 'OFF ROAD', tone: 'warn' };
  if (refetchingRoute) return { text: 'REROUTING', tone: 'muted' };
  if (navOffRoute) return { text: 'OFF ROUTE', tone: 'warn' };
  if (routeIsFallback) return { text: 'ROUTE UNAVAILABLE', tone: 'warn' };
  const kmh = Math.abs(drive.speed) * 3.6;
  if (kmh < 1.5) return { text: 'STATIONARY', tone: 'muted' };
  return { text: 'NAVIGATING', tone: 'accent' };
}

let minimapTimer = 1;
let previousGear: number | undefined;

function updateDriveHud(dt: number) {
  const nav = navigation.update(position, drive.speed, dt, drive.heading);
  const drivetrain = computeDrivetrain(drive.speed, drive.throttle, previousGear);
  previousGear = /^[1-6]$/.test(drivetrain.gear) ? Number(drivetrain.gear) : undefined;
  hud.setSpeed(Math.abs(drive.speed) * 3.6, drivetrain.gear, drivetrain.rpm, drivetrain.rpmFraction, drivetrain.redline);
  hud.setNavigation(nav.hasRoute ? nav.maneuver : null);

  if (completed) {
    hud.setRouteInfo(0, 0, 1);
  } else if (nav.hasRoute) {
    // Journey progress is monotonic across re-plans: offset by distance
    // already travelled when a new route replaces the old one.
    const journeyTotal = Math.max(routeJourneyTotal, routeProgressOffset + nav.totalDistance);
    const progress =
      journeyTotal > 0
        ? Math.min(1, (routeProgressOffset + nav.travelledDistance) / journeyTotal)
        : 0;
    hud.setRouteInfo(nav.remainingDistance, nav.etaSeconds, progress);
    if (nav.progressIndex !== lastRouteDisplayIndex) {
      lastRouteDisplayIndex = nav.progressIndex;
      updateRouteDisplay(nav.projectionPoint);
    }
    // Re-plan only on sustained off-route, with cooldown/backoff, never
    // behind the arrival overlay, and never in a fetch loop when the
    // accepted route (or straight-line fallback) still leaves us >40 m
    // away - that used to hammer OSRM every frame.
    const nowMs = performance.now();
    if (nav.distanceToRoute > 40 && !routeIsFallback) {
      if (!offRouteSince) offRouteSince = nowMs;
    } else {
      offRouteSince = 0;
    }
    if (
      offRouteSince &&
      nowMs - offRouteSince > 1500 &&
      nowMs >= nextReplanAt &&
      !refetchingRoute &&
      !completed
    ) {
      refetchingRoute = true;
      const refetchId = ++routeRefetchId;
      const travelledBefore = routeProgressOffset + nav.travelledDistance;
      fetchRoute(position, DESTINATION)
        .then(({ coords, fallback }) => {
          if (refetchId !== routeRefetchId || completed) return;
          routeCoords = coords;
          routeIsFallback = fallback;
          routeProgressOffset = travelledBefore;
          navigation.setRoute(coords);
          routeJourneyTotal = Math.max(routeJourneyTotal, travelledBefore + navigation.getTotalDistance());
          lastRouteDisplayIndex = 0;
          updateRouteDisplay();
          offRouteSince = 0;
          nextReplanAt = performance.now() + replanBackoffMs;
          replanBackoffMs = Math.min(60000, replanBackoffMs * 2);
        })
        .catch(() => {
          nextReplanAt = performance.now() + replanBackoffMs;
          replanBackoffMs = Math.min(60000, replanBackoffMs * 2);
        })
        .finally(() => {
          if (refetchId === routeRefetchId) refetchingRoute = false;
        });
    }
  } else {
    const distance = metersBetween(position, DESTINATION);
    const total = Math.max(1, metersBetween(START, DESTINATION));
    hud.setRouteInfo(distance, distance / 8, 1 - distance / total);
  }

  const status = currentStatus(nav.wrongWay, nav.hasRoute && nav.distanceToRoute > 40);
  hud.setStatus(status.text, status.tone);

  minimapTimer += dt;
  // HUD (incl. minimaps) appears in BOTH 2D and 3D modes.
  if (minimapTimer >= 0.05) {
    minimapTimer = 0;
    const mapData = {
      position,
      heading: drive.heading,
      roads,
      route: routeCoords,
      routeProgress: navigation.getProgressIndex(),
      destination: DESTINATION,
    };
    minimap.render(mapData);
    turnPreview.render({ ...mapData, rangeMeters: 70 });
    routePreview.render({ ...mapData, rangeMeters: 800, northUp: true });
  }
}

/**
 * Task 5.1-5.7 integration: every system advances from this one tick -
 * driving model, road refresh around the vehicle, smooth zoom, chase or
 * overhead camera, vehicle visuals, navigation/HUD/minimap (in
 * updateDriveHud) - and the performance monitor samples in loop().
 */
function tick(dt: number) {
  if (running && !completed) driveVehicle(dt);
  // Never strand the player on a loading screen: if tiles are slow or the
  // tile CDN is unreachable, say so and let them drive anyway (off-road
  // handling applies until road data arrives and snaps the car in).
  if (!initialized && statusOverride && Math.abs(drive.speed) > 2) statusOverride = null;
  if (!initialized && statusOverride && performance.now() - loadStartedAt > 9000) {
    statusOverride = mapLoaded ? 'ROAD DATA STILL LOADING — YOU CAN DRIVE' : 'MAP TILES UNREACHABLE — CHECK CONNECTION, YOU CAN STILL DRIVE';
  }
  playerMarker.setLngLat([position.lng, position.lat]);
  playerMarker.setRotation((drive.heading * 180) / Math.PI);

  // Task 5.2: keep 3D roads + physics segments current around the vehicle,
  // in either view and even after arrival (throttled; tiles change slowly).
  const now = performance.now();
  if (roadSource && now - lastRoadRefresh > 500) refreshRoads();

  zoomManager.update(dt);
  if (drivingView) {
    // Chase camera auto-follows position + heading (Tasks 5.1, 7.7).
    cameraController.update(position, drive.heading, dt);
    cameraController.applyToMap(map);
  } else if (!userMapGesture) {
    // Overhead auto-follow must not cancel the player's own pan/pinch/
    // zoom: jumpTo() stops MapLibre handlers, so calling it every frame
    // while driving killed every 2D gesture. Follow is suspended while
    // a gesture is active and for a while after the player pans away
    // (until the car drives near the viewed area again or mode toggles).
    if (followSuspendedFrom && metersBetween(position, followSuspendedFrom) > 150) {
      followSuspendedFrom = null;
    }
    if (!followSuspendedFrom) {
      const center = map.getCenter();
      const offset = metersBetween(center, position);
      if (offset > 2) {
        const blend = 1 - Math.exp(-4 * Math.max(dt, 1 / 240));
        map.jumpTo({
          center: [
            center.lng + (position.lng - center.lng) * blend,
            center.lat + (position.lat - center.lat) * blend,
          ],
        });
      }
      lastFollowedPosition = { ...position };
    }
  }

  updateVehicleVisual(vehicle, {
    speed: drive.speed,
    steerAngle: drive.steerAngle,
    dt,
    braking: keys.has('s') || keys.has('arrowdown'),
    accelerating: keys.has('w') || keys.has('arrowup'),
  });

  updateDriveHud(dt);
  map.triggerRepaint();
}

let last = performance.now();
function loop(now: number) {
  // Schedule first: one throwing tick must not freeze the game forever.
  requestAnimationFrame(loop);
  const rawDelta = (now - last) / 1000;
  last = now;
  perf.sample(rawDelta);
  sun.castShadow = perf.shadowsEnabled;
  const dt = Math.min(0.05, Math.max(0, rawDelta));
  try {
    tick(dt);
  } catch (error) {
    console.error('Tick failed:', error);
  }
}

window.addEventListener('keydown', (event) => {
  // Never steal keys from a form field, and never let browser shortcuts
  // (Ctrl+R reload, Ctrl+V paste, ...) double as game controls.
  const target = event.target as HTMLElement | null;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  // Physical key positions (event.code) so WASD works on AZERTY etc.
  const codeMap: Record<string, string> = {
    KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', KeyR: 'r', KeyV: 'v',
    ArrowUp: 'arrowup', ArrowDown: 'arrowdown',
    ArrowLeft: 'arrowleft', ArrowRight: 'arrowright', Space: ' ',
  };
  const key = codeMap[event.code] ?? event.key.toLowerCase();
  if (key.startsWith('arrow') || key === ' ') event.preventDefault();
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  keys.add(key);
  if (event.repeat) return;
  if (key === 'r') reset();
  if (key === 'v') setDrivingView(!drivingView);
});
window.addEventListener('keyup', (event) => {
  const codeMap: Record<string, string> = {
    KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', KeyR: 'r', KeyV: 'v',
    ArrowUp: 'arrowup', ArrowDown: 'arrowdown',
    ArrowLeft: 'arrowleft', ArrowRight: 'arrowright', Space: ' ',
  };
  keys.delete(codeMap[event.code] ?? event.key.toLowerCase());
});
window.addEventListener('blur', () => keys.clear());
// Blur after clicking so Space/Enter cannot re-trigger the button mid-drive.
const restartEl = document.querySelector<HTMLButtonElement>('#restart')!;
restartEl.addEventListener('click', () => {
  reset();
  restartEl.blur();
});
streetToggleEl.addEventListener('click', () => {
  setDrivingView(!drivingView);
  streetToggleEl.blur();
});

// Scroll wheel: in drive mode it must NOT touch the locked chase POV
// (swallow it so the page cannot scroll either); in 2D map mode it zooms
// the map directly.
map.getCanvas().addEventListener('wheel', (event) => {
  if (drivingView) {
    event.preventDefault();
  } else {
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1);
    const next = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), map.getZoom() - delta * 0.004));
    savedMapZoom = next;
    map.jumpTo({ zoom: next });
  }
}, { passive: false });
// Right-click in drive mode: no orbit (dragRotate is off) and no menu
// popping over the game. The 2D map keeps its normal context menu.
map.getCanvas().addEventListener('contextmenu', (event) => {
  if (drivingView) event.preventDefault();
});

// Remember overhead zoom however it changed (wheel, +/- buttons, pinch,
// double-click) so it survives a round trip to drive mode (Task 7.6).
map.on('zoomend', () => {
  if (!drivingView) savedMapZoom = map.getZoom();
});
for (const evt of ['dragstart', 'zoomstart', 'pitchstart', 'rotatestart'] as const) {
  map.on(evt, (e) => {
    if (!drivingView && e.originalEvent) userMapGesture = true;
  });
}
for (const evt of ['dragend', 'zoomend', 'pitchend', 'rotateend'] as const) {
  map.on(evt, () => {
    userMapGesture = false;
    if (!drivingView && metersBetween(map.getCenter(), position) > 120) {
      followSuspendedFrom = { ...position };
    }
  });
}

map.on('resize', updateFieldOfView);
let routeFetchStarted = false;
map.on('style.load', () => {
  buildingScaler.adjustBuildingLayer(map);
  // Setup hangs off style.load, NOT load: 'load' waits for a visually
  // complete render, which at pitch 82 with a repaint every frame may
  // never arrive - that left the car, roads and route unadded forever.
  // Runs again after the pruned style replaces the URL style (setStyle
  // wipes custom layers/sources); every add below is idempotent.
  mapLoaded = true;
  try {
    map.setSky({
      'sky-color': '#8fb8dd',
      'horizon-color': '#e8eef2',
      'fog-color': '#dfe6ea',
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.6,
      'fog-ground-blend': 0.4,
    });
  } catch { /* sky is cosmetic */ }
  // The Liberty style already ships a fill-extrusion building layer
  // ('building-3d'); adding a second one double-extruded every building
  // (z-fighting, buried labels, double cost). Only add ours if the style
  // has none, and isolate each setup step so one failure cannot block
  // route fetch / road-source detection below.
  try {
    const hasExtrusion = (map.getStyle()?.layers ?? []).some(
      (layer) => layer.type === 'fill-extrusion',
    );
    if (!hasExtrusion && !map.getLayer('3d-buildings')) {
      const buildingSource = Object.keys(map.getStyle()?.sources ?? {})[0] ?? 'openmaptiles';
      map.addLayer({
        id: '3d-buildings',
        source: buildingSource,
        'source-layer': 'building',
        type: 'fill-extrusion',
        minzoom: 14,
        paint: {
          'fill-extrusion-color': '#aaa',
          'fill-extrusion-height': ['get', 'render_height'],
          'fill-extrusion-base': ['get', 'render_min_height'],
          'fill-extrusion-opacity': 0.85,
        },
      });
    }
    buildingScaler.adjustBuildingLayer(map);
  } catch (error) {
    console.warn('Building layer setup failed:', error);
  }

  // Chase camera field of view (Task 5.3)
  updateFieldOfView();

  // Fetch and display route (generation-guarded: a restart during the
  // fetch must not be overwritten by the stale initial route).
  if (routeCoords.length && !map.getSource('route')) {
    map.addSource('route', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: routeCoords } } });
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': 'rgba(8,10,16,0.85)', 'line-width': 9, 'line-opacity': 0.9 } });
    map.addLayer({ id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ff2d78', 'line-width': 5, 'line-opacity': 0.95 } });
    updateRouteDisplay();
  }
  if (routeFetchStarted) {
    // Still need car/road layers + road source on the new style: fall
    // through to the shared tail below by skipping only the fetch.
  } else {
  routeFetchStarted = true;
  const initialRouteId = ++routeRefetchId;
  fetchRoute(START, DESTINATION).then(({ coords, fallback }) => {
    if (initialRouteId !== routeRefetchId) return;
    routeCoords = coords;
    originalRouteCoords = coords;
    routeIsFallback = fallback;
    navigation.setRoute(coords);
    routeJourneyTotal = navigation.getTotalDistance();
    console.log(`Route loaded: ${coords.length} points`);

    if (!map.getSource('route')) map.addSource('route', {
      type: 'geojson',
      data: {
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: coords },
      },
    });

    // Route: dark casing under a solid accent line. (The old dashed line +
    // symbol-arrow layer threw MapLibre bucket errors and read as noise.)
    if (!map.getLayer('route-casing')) map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': 'rgba(8,10,16,0.85)', 'line-width': 9, 'line-opacity': 0.9 },
    });
    if (!map.getLayer('route-line')) map.addLayer({
      id: 'route-line',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ff2d78', 'line-width': 5, 'line-opacity': 0.95 },
    });
  }).catch((error) => console.warn('Initial route failed:', error));
  }

  try {
    if (!map.getLayer('player-car')) map.addLayer(roadLayer);
  } catch (error) {
    console.warn('Road/car layer failed:', error);
  }
  const roadLayerStyle = map.getStyle().layers.find(
    (layer) => 'source-layer' in layer && layer['source-layer'] === 'transportation' && 'source' in layer,
  );
  if (roadLayerStyle && 'source' in roadLayerStyle && typeof roadLayerStyle.source === 'string') {
    roadSource = roadLayerStyle.source;
    roadManager.setRoadSource(roadSource);
  }
  if (!initialized) statusOverride = 'LOADING ROAD DATA…';
  syncModeLayers();
  refreshRoads();
});

// NOTE: initialization must not wait for MapLibre 'idle' - the render loop
// calls triggerRepaint() every frame, so idle may never fire in drive mode
// and the car would stay locked on the loading screen. Road data is picked
// up by refreshRoads() in tick() as soon as tiles land.
map.on('error', (event) => {
  console.warn('Map error:', event.error?.message ?? event);
  if (!mapLoaded) statusOverride = 'MAP TILES UNREACHABLE — CHECK CONNECTION, YOU CAN STILL DRIVE';
});

syncMapInteractions();
reset();
hud.setMode('drive');
requestAnimationFrame(loop);
