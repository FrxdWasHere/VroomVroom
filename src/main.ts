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
import { createDriveState, stepDrive, computeDrivetrain, rightLaneOffsetMeters, alignHeadingToRoad, laneAssistSteer } from './vehicle/DriveModel';
import { createVehicle, updateVehicleVisual } from './vehicle/VehicleModel';
import { RouteNavigation } from './navigation/RouteNavigation';
import { Hud, type HudTone } from './hud/Hud';
import { MinimapRenderer } from './hud/Minimap';

type Point = GeoPoint;

const START: Point = { lng: -73.9857, lat: 40.7484 };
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
  style: 'https://tiles.openfreemap.org/styles/liberty',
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

const destinationMarker = document.createElement('div');
destinationMarker.className = 'destination-marker';
destinationMarker.innerHTML = '<span></span>';
new maplibregl.Marker({ element: destinationMarker }).setLngLat(DESTINATION as LngLatLike).addTo(map);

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

const roadManager = new RoadManager(map);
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
let running = false;
let completed = false;
let drivingView = true;
/** Overhead map zoom remembered while in drive mode (Task 7.6). */
let savedMapZoom = MAP_MODE_ZOOM;
/** Last vehicle position the overhead map auto-followed to. */
let lastFollowedPosition: Point | null = null;
let statusOverride: string | null = 'LOADING THE CITY…';
const keys = new Set<string>();
type RoadSegment = { a: Point; b: Point; width?: number; lanes?: number };
let roads: RoadSegment[] = [];
let lastRoadRefresh = 0;
let roadSource: string | undefined;
let onRoad = false;
let routeCoords: [number, number][] = [];
let lastRouteDisplayIndex = 0;
let refetchingRoute = false;
/** Incremented to invalidate an in-flight route re-plan (e.g. after restart). */
let routeRefetchId = 0;
let initialized = false;

const arrivalEl = document.querySelector<HTMLElement>('#arrival')!;
const arrivalCopyEl = document.querySelector<HTMLElement>('#arrival-copy')!;
const streetToggleEl = document.querySelector<HTMLButtonElement>('#street-toggle')!;

async function fetchRoute(from: Point, to: Point): Promise<[number, number][]> {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Route fetch failed');
    const data = await response.json();
    if (data.code === 'Ok' && data.routes?.[0]?.geometry?.coordinates) {
      return data.routes[0].geometry.coordinates;
    }
    throw new Error('Invalid route response');
  } catch (error) {
    console.warn('Route fetch failed, using straight line:', error);
    return [[from.lng, from.lat], [to.lng, to.lat]];
  }
}

function updateRouteDisplay() {
  if (!routeCoords.length) return;
  const remaining = routeCoords.slice(navigation.getProgressIndex());
  if (remaining.length < 2) return;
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
  const physics = roadManager.refresh(position, perf.renderDistance);
  lastRoadRefresh = performance.now();
  if (physics.length) roads = physics;
}

/**
 * Find the closest road segment and return the point on the right lane.
 * The returned angle is the road direction, biased to match `direction`.
 */
function snapToRoad(point: Point, direction?: number): { point: Point; angle: number; distance: number } | undefined {
  let best: { point: Point; angle: number; distance: number; width?: number; lanes?: number } | undefined;
  let bestScore = Infinity;
  const scaleX = WORLD_SCALE * Math.cos(point.lat * Math.PI / 180);
  for (const { a, b, width, lanes } of roads) {
    const ax = (a.lng - point.lng) * scaleX, ay = (a.lat - point.lat) * WORLD_SCALE;
    const dx = (b.lng - a.lng) * scaleX, dy = (b.lat - a.lat) * WORLD_SCALE;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq < 0.01) continue;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
    const distance = Math.hypot(ax + t * dx, ay + t * dy);
    let angle = Math.atan2(dx, dy);
    if (direction !== undefined && Math.cos(angle - direction) < 0) angle += Math.PI;
    const score = distance + (direction === undefined ? 0 : (1 - Math.cos(angle - direction)) * 3);
    if (score < bestScore) {
      bestScore = score;
      best = {
        point: { lng: a.lng + t * (b.lng - a.lng), lat: a.lat + t * (b.lat - a.lat) },
        angle,
        distance,
        width,
        lanes,
      };
    }
  }
  if (!best) return undefined;
  // Drive on the right-hand lane.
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
    vehicle.root.position.set(local.x, ROAD_THICKNESS, local.z);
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
  drive.speed = 0;
  drive.heading = 0;
  drive.steerAngle = 0;
  drive.throttle = 0;
  completed = false;
  onRoad = false;
  arrivalEl.hidden = true;

  const snapped = snapToRoad(position);
  if (snapped && snapped.distance < 100) {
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

  if (routeCoords.length) {
    navigation.setRoute(routeCoords);
    lastRouteDisplayIndex = 0;
    updateRouteDisplay();
  }
  if (running) statusOverride = null;
  applyCurrentView();
  updateDriveHud(0.05);
}

/**
 * Task 5.4 / 7.6: toggle between the chase camera and the overhead 2D map
 * (V key or the on-screen button). The chase framing is locked; only the
 * overhead map zoom is saved on exit and restored on entry.
 * Route line, destination marker, HUD and driving controls are untouched.
 */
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
    streetToggleEl.firstChild!.textContent = '2D MAP ';
  } else {
    drivingView = false;
    syncMapInteractions();
    applyCurrentView();
    hud.setMode('map');
    streetToggleEl.firstChild!.textContent = '3D DRIVE ';
  }
  streetToggleEl.classList.toggle('active', enabled);
}

function driveVehicle(dt: number) {
  const accelerate = keys.has('w') || keys.has('arrowup');
  const brake = keys.has('s') || keys.has('arrowdown');
  // Task 7.7: A/D and Left/Right only steer the vehicle. Nothing here (or in
  // the map, whose keyboard handler is disabled) rotates the camera; the
  // chase camera auto-follows the vehicle heading in tick().
  const steer =
    (keys.has('d') || keys.has('arrowright') ? 1 : 0) -
    (keys.has('a') || keys.has('arrowleft') ? 1 : 0);

  // Lane-keeping assist (real driving-game feel): when the driver is not
  // steering, gently steer toward the lane ahead; manual A/D always wins.
  let effectiveSteer = steer;
  if (steer === 0 && Math.abs(drive.speed) > 1) {
    const lane = snapToRoad(position, drive.heading);
    if (lane && lane.distance < 8) {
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
  if (snapped && snapped.distance < 8) {
    // Fluid lane capture: ease toward the lane point instead of teleporting
    // onto it every frame (the old hard snap made turns feel on-rails/jerky,
    // especially when the nearest segment switched at intersections).
    // Stronger pull when far from the lane or barely steering; weaker while
    // the driver is actively steering so A/D visibly moves the car.
    const steeringHard = Math.abs(steer) > 0;
    const pullRate = steeringHard ? 1.2 : 2.6;
    const blend = 1 - Math.exp(-pullRate * appliedDt);
    position = {
      lng: proposed.lng + (snapped.point.lng - proposed.lng) * blend,
      lat: proposed.lat + (snapped.point.lat - proposed.lat) * blend,
    };
    onRoad = true;
    if (Math.abs(drive.speed) > 0.5) {
      drive.heading = alignHeadingToRoad(drive.heading, snapped.angle, 0.55 * appliedDt);
    }
  } else {
    position = proposed;
    onRoad = false;
  }

  if (metersBetween(position, DESTINATION) < 35) {
    const arrivalSpeed = Math.round(Math.abs(drive.speed) * 3.6);
    completed = true;
    drive.speed = 0;
    drive.throttle = 0;
    arrivalEl.hidden = false;
    arrivalCopyEl.textContent = `You reached the destination at ${arrivalSpeed} km/h.`;
  }
}

function currentStatus(): { text: string; tone: HudTone } {
  if (statusOverride) return { text: statusOverride, tone: 'muted' };
  if (completed) return { text: 'DESTINATION REACHED', tone: 'accent' };
  const kmh = Math.abs(drive.speed) * 3.6;
  if (kmh < 1.5) return { text: 'STATIONARY', tone: 'muted' };
  if (drive.speed < -0.2) return { text: 'REVERSING', tone: 'warn' };
  if (!onRoad) return { text: 'OFF ROAD', tone: 'warn' };
  return { text: 'NAVIGATING', tone: 'accent' };
}

let minimapTimer = 1;
let previousGear: number | undefined;

function updateDriveHud(dt: number) {
  const nav = navigation.update(position, drive.speed, dt);
  const drivetrain = computeDrivetrain(drive.speed, drive.throttle, previousGear);
  previousGear = /^[1-6]$/.test(drivetrain.gear) ? Number(drivetrain.gear) : undefined;
  hud.setSpeed(Math.abs(drive.speed) * 3.6, drivetrain.gear, drivetrain.rpm, drivetrain.rpmFraction, drivetrain.redline);
  hud.setNavigation(nav.hasRoute ? nav.maneuver : null);

  if (nav.hasRoute) {
    const progress = nav.totalDistance > 0 ? 1 - nav.remainingDistance / nav.totalDistance : 0;
    hud.setRouteInfo(nav.remainingDistance, nav.etaSeconds, progress);
    if (nav.progressIndex >= lastRouteDisplayIndex + 2) {
      lastRouteDisplayIndex = nav.progressIndex;
      updateRouteDisplay();
    }
    // Re-plan the route when the vehicle leaves it.
    if (nav.distanceToRoute > 40 && !refetchingRoute) {
      refetchingRoute = true;
      const refetchId = ++routeRefetchId;
      fetchRoute(position, DESTINATION).then((coords) => {
        if (refetchId !== routeRefetchId) return; // superseded (e.g. restart)
        routeCoords = coords;
        navigation.setRoute(coords);
        lastRouteDisplayIndex = 0;
        updateRouteDisplay();
        refetchingRoute = false;
      });
    }
  } else {
    const distance = metersBetween(position, DESTINATION);
    const total = Math.max(1, metersBetween(START, DESTINATION));
    hud.setRouteInfo(distance, distance / 8, 1 - distance / total);
  }

  const status = currentStatus();
  hud.setStatus(status.text, status.tone);

  minimapTimer += dt;
  if (drivingView && minimapTimer >= 0.05) {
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

  // Task 5.2: keep 3D roads + physics segments current around the vehicle,
  // in either view and even after arrival (throttled; tiles change slowly).
  const now = performance.now();
  if (roadSource && now - lastRoadRefresh > 500) refreshRoads();

  zoomManager.update(dt);
  if (drivingView) {
    // Chase camera auto-follows position + heading (Tasks 5.1, 7.7).
    cameraController.update(position, drive.heading, dt);
    cameraController.applyToMap(map);
  } else if (
    !lastFollowedPosition ||
    Math.abs(position.lng - lastFollowedPosition.lng) > 1e-7 ||
    Math.abs(position.lat - lastFollowedPosition.lat) > 1e-7
  ) {
    // Overhead auto-follow: recenter only while the vehicle actually moves,
    // without touching the map's own zoom/pitch/bearing (Task 7.6). When
    // stationary the player can pan/zoom the 2D map freely.
    map.jumpTo({ center: [position.lng, position.lat] });
    lastFollowedPosition = { ...position };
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
  const rawDelta = (now - last) / 1000;
  last = now;
  perf.sample(rawDelta);
  sun.castShadow = perf.shadowsEnabled;
  const dt = Math.min(0.05, Math.max(0, rawDelta));
  tick(dt);
  requestAnimationFrame(loop);
}

window.addEventListener('keydown', (event) => {
  // Never steal keys from a form field, and never let browser shortcuts
  // (Ctrl+R reload, Ctrl+V paste, ...) double as game controls.
  const target = event.target as HTMLElement | null;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  const key = event.key.toLowerCase();
  if (key === 'arrowup' || key === 'arrowdown' || key === 'arrowleft' || key === 'arrowright' || key === ' ') {
    event.preventDefault();
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  keys.add(key);
  if (event.repeat) return;
  if (key === 'r') reset();
  if (key === 'v') setDrivingView(!drivingView);
});
window.addEventListener('keyup', (event) => keys.delete(event.key.toLowerCase()));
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
    const next = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), map.getZoom() - event.deltaY * 0.004));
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

map.on('resize', updateFieldOfView);
map.on('style.load', () => {
  buildingScaler.adjustBuildingLayer(map);
});

map.on('load', () => {
  // Create arrow icon for route
  const arrowSvg = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M12 4L20 12L12 20L12 14L4 14L4 10L12 10L12 4Z" fill="white" stroke="#4A90E2" stroke-width="1.5"/>
  </svg>`;
  const arrowImg = new Image(24, 24);
  arrowImg.onload = () => { if (!map.hasImage('arrow')) map.addImage('arrow', arrowImg); };
  arrowImg.src = 'data:image/svg+xml;base64,' + btoa(arrowSvg);

  // Enable 3D buildings
  map.addLayer({
    id: '3d-buildings',
    source: 'openmaptiles',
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

  // Apply building height scaling for realistic proportions (Tasks 4.2, 4.3)
  buildingScaler.adjustBuildingLayer(map);

  // Chase camera field of view (Task 5.3)
  updateFieldOfView();

  // Fetch and display route
  fetchRoute(START, DESTINATION).then((coords) => {
    routeCoords = coords;
    navigation.setRoute(coords);
    console.log(`Route loaded: ${coords.length} points`);

    map.addSource('route', {
      type: 'geojson',
      data: {
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: coords },
      },
    });

    // Animated route line with arrows
    map.addLayer({
      id: 'route-line',
      type: 'line',
      source: 'route',
      paint: {
        'line-color': '#4A90E2',
        'line-width': 5,
        'line-opacity': 0.9,
        'line-dasharray': [0.5, 1.5],
      },
    });

    // Add directional arrows
    map.addLayer({
      id: 'route-arrows',
      type: 'symbol',
      source: 'route',
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 50,
        'icon-image': 'arrow',
        'icon-size': 0.5,
        'icon-rotate': 90,
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
      paint: {
        'icon-opacity': 0.8,
      },
    });
  });

  map.addLayer(roadLayer);
  const roadLayerStyle = map.getStyle().layers.find(
    (layer) => 'source-layer' in layer && layer['source-layer'] === 'transportation' && 'source' in layer,
  );
  if (roadLayerStyle && 'source' in roadLayerStyle && typeof roadLayerStyle.source === 'string') {
    roadSource = roadLayerStyle.source;
    roadManager.setRoadSource(roadSource);
  }
  statusOverride = 'LOADING ROAD DATA…';
});

map.on('idle', () => {
  if (initialized || !roadSource) return;
  refreshRoads();
  if (!roads.length) return;
  initialized = true;
  running = true;
  statusOverride = null;
  reset();
  if (drivingView) applyCurrentView();
});

syncMapInteractions();
reset();
hud.setMode('drive');
requestAnimationFrame(loop);
