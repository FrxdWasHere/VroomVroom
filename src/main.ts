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
import { createDriveState, stepDrive, computeDrivetrain } from './vehicle/DriveModel';
import { createVehicle, updateVehicleVisual } from './vehicle/VehicleModel';
import { RouteNavigation } from './navigation/RouteNavigation';
import { Hud, type HudTone } from './hud/Hud';
import { MinimapRenderer } from './hud/Minimap';

type Point = GeoPoint;

const START: Point = { lng: -73.9857, lat: 40.7484 };
const DESTINATION: Point = { lng: -73.9788, lat: 40.7527 };
const WORLD_SCALE = 111_320;
const CHASE_HORIZONTAL_FOV = 68;
/** Distance from the road centerline to the center of the right lane. */
const LANE_OFFSET = 1.65;
const MAP_MODE_ZOOM = 16.3;

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: [START.lng, START.lat],
  zoom: 20,
  pitch: 15,
  bearing: 0,
  attributionControl: false,
  dragRotate: false,
  keyboard: false,
  maxZoom: 24,
  minZoom: 10,
  maxPitch: 60,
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
const cameraController = new CameraController(zoomManager, {}, map);
const perf = new PerformanceMonitor();
const buildingScaler = new BuildingScaleAdjuster();
const cullFrustum = new THREE.Frustum();
const navigation = new RouteNavigation();
const hud = new Hud();
const minimap = new MinimapRenderer(document.querySelector<HTMLCanvasElement>('#minimap')!);

const drive = createDriveState();
let position = { ...START };
let running = false;
let completed = false;
let drivingView = true;
let savedDriveZoom = 25;
let statusOverride: string | null = 'LOADING THE CITY…';
const keys = new Set<string>();
type RoadSegment = { a: Point; b: Point };
let roads: RoadSegment[] = [];
let lastRoadRefresh = 0;
let roadSource: string | undefined;
let onRoad = false;
let routeCoords: [number, number][] = [];
let lastRouteDisplayIndex = 0;
let refetchingRoute = false;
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
  let best: { point: Point; angle: number; distance: number } | undefined;
  let bestScore = Infinity;
  const scaleX = WORLD_SCALE * Math.cos(point.lat * Math.PI / 180);
  for (const { a, b } of roads) {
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
      };
    }
  }
  if (!best) return undefined;
  // Drive on the right-hand lane.
  best.point = movePoint(best.point, best.angle + Math.PI / 2, LANE_OFFSET);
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

function updateFieldOfView() {
  const canvas = map.getCanvas();
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  map.setVerticalFieldOfView(horizontalToVerticalFov(CHASE_HORIZONTAL_FOV, aspect));
}

function applyCurrentView() {
  if (drivingView) {
    cameraController.update(position, drive.heading, 0);
    cameraController.applyToMap(map);
  } else {
    map.jumpTo({ center: [position.lng, position.lat], zoom: MAP_MODE_ZOOM, pitch: 0, bearing: 0 });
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
  savedDriveZoom = 25;
  zoomManager.setZoom(savedDriveZoom);
  cameraController.reset(position, drive.heading);

  if (routeCoords.length) {
    navigation.setRoute(routeCoords);
    lastRouteDisplayIndex = 0;
    updateRouteDisplay();
  }
  if (running) statusOverride = null;
  if (drivingView) applyCurrentView();
  else map.jumpTo({ center: [position.lng, position.lat], zoom: MAP_MODE_ZOOM, pitch: 0, bearing: 0 });
  updateDriveHud(0.05);
}

function setDrivingView(enabled: boolean) {
  drivingView = enabled;
  if (enabled) {
    zoomManager.setZoom(savedDriveZoom);
    cameraController.reset(position, drive.heading);
    cameraController.update(position, drive.heading, 0);
    cameraController.applyToMap(map);
    updateFieldOfView();
    hud.setMode('drive');
    streetToggleEl.firstChild!.textContent = '2D MAP ';
  } else {
    savedDriveZoom = zoomManager.getCurrentZoom();
    map.jumpTo({ center: [position.lng, position.lat], zoom: MAP_MODE_ZOOM, pitch: 0, bearing: 0 });
    hud.setMode('map');
    streetToggleEl.firstChild!.textContent = '3D DRIVE ';
  }
  streetToggleEl.classList.toggle('active', enabled);
}

function driveVehicle(dt: number) {
  const accelerate = keys.has('w') || keys.has('arrowup');
  const brake = keys.has('s') || keys.has('arrowdown');
  const steer =
    (keys.has('d') || keys.has('arrowright') ? 1 : 0) -
    (keys.has('a') || keys.has('arrowleft') ? 1 : 0);

  stepDrive(drive, { accelerate, brake, steer, onRoad }, dt);

  const now = performance.now();
  if (roadSource && now - lastRoadRefresh > 500) refreshRoads();

  const proposed = movePoint(position, drive.heading, drive.speed * dt);
  const snapped = snapToRoad(proposed, drive.heading);
  if (snapped && snapped.distance < 8) {
    position = snapped.point;
    onRoad = true;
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

function updateDriveHud(dt: number) {
  const nav = navigation.update(position, drive.speed, dt);
  const drivetrain = computeDrivetrain(drive.speed, drive.throttle);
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
      fetchRoute(position, DESTINATION).then((coords) => {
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
    hud.setRouteInfo(distance, distance / 11, 1 - distance / total);
  }

  const status = currentStatus();
  hud.setStatus(status.text, status.tone);

  minimapTimer += dt;
  if (drivingView && minimapTimer >= 0.05) {
    minimapTimer = 0;
    minimap.render({
      position,
      heading: drive.heading,
      roads,
      route: routeCoords,
      routeProgress: navigation.getProgressIndex(),
      destination: DESTINATION,
    });
  }
}

function tick(dt: number) {
  if (running && !completed) driveVehicle(dt);
  zoomManager.update(dt);
  if (drivingView) {
    cameraController.update(position, drive.heading, dt);
    cameraController.applyToMap(map);
  } else {
    // Keep the 2D map centered on the vehicle without touching zoom or pitch.
    map.jumpTo({ center: [position.lng, position.lat] });
  }

  updateVehicleVisual(vehicle, {
    speed: drive.speed,
    steerAngle: drive.steerAngle,
    dt,
    braking: keys.has('s') || keys.has('arrowdown'),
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
  const key = event.key.toLowerCase();
  if (key === 'arrowup' || key === 'arrowdown' || key === 'arrowleft' || key === 'arrowright' || key === ' ') {
    event.preventDefault();
  }
  keys.add(key);
  if (event.repeat) return;
  if (key === 'r') reset();
  if (key === 'v') setDrivingView(!drivingView);
});
window.addEventListener('keyup', (event) => keys.delete(event.key.toLowerCase()));
window.addEventListener('blur', () => keys.clear());
document.querySelector('#restart')!.addEventListener('click', reset);
streetToggleEl.addEventListener('click', () => setDrivingView(!drivingView));

// Smooth continuous zoom with the scroll wheel (Requirement 1.1).
// In 2D map mode the wheel zooms the map directly.
map.getCanvas().addEventListener('wheel', (event) => {
  if (drivingView) {
    zoomManager.handleWheelEvent(event);
  } else {
    event.preventDefault();
    const next = Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), map.getZoom() - event.deltaY * 0.004));
    map.jumpTo({ zoom: next });
  }
}, { passive: false });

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

reset();
hud.setMode('drive');
requestAnimationFrame(loop);
