import maplibregl, { type CustomLayerInterface, type LngLatLike } from 'maplibre-gl';
import * as THREE from 'three';
import { BuildingScaleAdjuster } from '../environment/BuildingScaleAdjuster';
import { ZoomManager } from '../camera/ZoomManager';
import { CameraController, horizontalToVerticalFov } from '../camera/CameraController';
import { RoadManager } from '../road/RoadManager';
import { ROAD_THICKNESS } from '../road/RoadGeometryGenerator';
import { PerformanceMonitor } from '../utils/PerformanceMonitor';
import { metersBetween, movePoint, type GeoPoint } from '../utils/CoordinateConverter';
import {
  createDriveState, stepDrive, computeDrivetrain, alignHeadingToRoad,
  laneAssistSteer, steerInputFromKeys,
} from '../vehicle/DriveModel';
import { createVehicle, updateVehicleVisual } from '../vehicle/VehicleModel';
import { RouteNavigation } from '../navigation/RouteNavigation';
import { Hud, type HudTone } from '../hud/Hud';
import { MinimapRenderer } from '../hud/Minimap';
import {
  START, DESTINATION, CHASE_HORIZONTAL_FOV, MAP_VERTICAL_FOV,
  DEFAULT_DRIVE_ZOOM, MAP_MODE_ZOOM, STYLE_URL, SIM_STEP,
} from './config';
import { Input } from './input';
import { fetchRoute } from './routing';
import { snapToRoad, lateralRight, angleError, type RoadSegment } from './lane';

type Point = GeoPoint;
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;

/**
 * Ground-up orchestrator. Framework kept (MapLibre ground + Three car/roads,
 * Vite/TS); internals rebuilt: fixed-timestep sim, unified input, lane
 * module, routing module. Locked low chase POV: cursor/wheel/pinch/A-D can
 * never move the camera; HUD renders in both 2D and 3D.
 */
export class Game {
  private map: maplibregl.Map;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private vehicle = createVehicle();
  private sun: THREE.DirectionalLight;
  private roadManager: RoadManager;
  private zoom = new ZoomManager();
  private chase: CameraController;
  private perf = new PerformanceMonitor();
  private buildingScaler = new BuildingScaleAdjuster();
  private frustum = new THREE.Frustum();
  private navigation = new RouteNavigation();
  private hud = new Hud();
  private minimap = new MinimapRenderer($<HTMLCanvasElement>('#minimap'));
  private turnPreview = new MinimapRenderer($<HTMLCanvasElement>('#turn-preview'));
  private routePreview = new MinimapRenderer($<HTMLCanvasElement>('#route-preview'));
  private input = new Input();
  private drive = createDriveState();
  private position: Point = { ...START };
  private completed = false;
  private drivingView = true;
  private savedMapZoom = MAP_MODE_ZOOM;
  private statusOverride: string | null = 'LOADING THE CITY…';
  private loadStartedAt = performance.now();
  private mapLoaded = false;
  private snappedOnce = false;
  private roads: RoadSegment[] = [];
  private lastRoadRefresh = 0;
  private roadSource: string | undefined;
  private onRoad = false;
  private routeCoords: [number, number][] = [];
  private originalRouteCoords: [number, number][] = [];
  private lastRouteDisplayIndex = 0;
  private refetching = false;
  private routeFallback = false;
  private offRouteSince = 0;
  private nextReplanAt = 0;
  private replanBackoffMs = 5000;
  private routeProgressOffset = 0;
  private routeJourneyTotal = 0;
  private wrongWay = false;
  private userGesture = false;
  private followSuspendedFrom: Point | null = null;
  private routeGeneration = 0;
  private initialized = false;
  private routeFetchStarted = false;
  private minimapTimer = 1;
  private previousGear: number | undefined;
  private renderer: THREE.WebGLRenderer | undefined;
  private playerMarker: maplibregl.Marker;
  private playerMarkerEl: HTMLElement;
  private destinationMarkerEl: HTMLElement;
  private arrivalEl = $<HTMLElement>('#arrival');
  private arrivalCopyEl = $<HTMLElement>('#arrival-copy');
  private toggleEl = $<HTMLButtonElement>('#street-toggle');
  private toggleLabelEl = document.querySelector<HTMLElement>('#street-toggle-label');
  private scrollHintEl = document.querySelector<HTMLElement>('#scroll-hint');
  private accumulator = 0;
  private last = performance.now();

  constructor() {
    this.map = new maplibregl.Map({
      container: 'map', style: STYLE_URL,
      center: [START.lng, START.lat], zoom: 20, pitch: 82, bearing: 0,
      attributionControl: false,
      dragPan: false, dragRotate: false, boxZoom: false, doubleClickZoom: false,
      touchZoomRotate: false, touchPitch: false, keyboard: false,
      maxZoom: 24, minZoom: 10, maxPitch: 85, scrollZoom: false,
    });
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
    this.pruneStyle();
    this.destinationMarkerEl = document.createElement('div');
    this.destinationMarkerEl.className = 'destination-marker';
    this.destinationMarkerEl.innerHTML = '<span></span>';
    new maplibregl.Marker({ element: this.destinationMarkerEl })
      .setLngLat(DESTINATION as LngLatLike).addTo(this.map);
    this.playerMarkerEl = document.createElement('div');
    this.playerMarkerEl.className = 'player-marker';
    this.playerMarkerEl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 L19 21 L12 16.5 L5 21 Z"/></svg>';
    this.playerMarker = new maplibregl.Marker({ element: this.playerMarkerEl, rotationAlignment: 'map' })
      .setLngLat([START.lng, START.lat]).addTo(this.map);
    this.playerMarkerEl.style.display = 'none';

    this.scene.add(this.vehicle.root);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x23394e, 2.8));
    this.sun = new THREE.DirectionalLight(0xffffff, 2.4);
    this.sun.position.set(-30, 70, 40);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    Object.assign(this.sun.shadow.camera, { left: -40, right: 40, top: 40, bottom: -40, near: 1, far: 220 });
    this.sun.shadow.bias = -0.0008;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.sun, this.sun.target);

    this.roadManager = new RoadManager(this.map, START);
    this.scene.add(this.roadManager.getGroup());
    // Locked framing: min=max=default, obstacle avoidance off.
    this.chase = new CameraController(this.zoom, {
      defaultDistance: DEFAULT_DRIVE_ZOOM, minDistance: DEFAULT_DRIVE_ZOOM,
      maxDistance: DEFAULT_DRIVE_ZOOM, height: 3.6, lookAheadDistance: 14,
      obstacleAvoidance: false,
    }, this.map);
    this.wire();
  }

  start(): void {
    this.syncInteractions();
    this.reset();
    this.hud.setMode('drive');
    requestAnimationFrame(this.loop);
  }

  private pruneStyle(): void {
    fetch(STYLE_URL)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((style) => {
        style.layers = style.layers.filter((l: { id: string }) =>
          !/^(poi_|airport|waterway_line_label|water_name|road_one_way)/.test(l.id));
        for (const l of style.layers) {
          if (l.id === 'building-3d') l.paint = { ...l.paint, 'fill-extrusion-color': '#dde2e8', 'fill-extrusion-opacity': 0.96 };
          if (l.id === 'background') l.paint = { ...l.paint, 'background-color': '#dfe3e6' };
        }
        this.map.setStyle(style);
      })
      .catch(() => { /* keep URL style */ });
  }

  private wire(): void {
    this.input.attach();
    this.input.onReset = () => this.reset();
    this.input.onToggleMode = () => this.setDrivingView(!this.drivingView);
    const restart = $<HTMLButtonElement>('#restart');
    restart.addEventListener('click', () => { this.reset(); restart.blur(); });
    this.toggleEl.addEventListener('click', () => { this.setDrivingView(!this.drivingView); this.toggleEl.blur(); });
    const canvas = this.map.getCanvas();
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.drivingView) return; // locked POV
      const delta = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
      this.savedMapZoom = Math.min(this.map.getMaxZoom(), Math.max(this.map.getMinZoom(), this.map.getZoom() - delta * 0.004));
      this.map.jumpTo({ zoom: this.savedMapZoom });
    }, { passive: false });
    canvas.addEventListener('contextmenu', (e) => { if (this.drivingView) e.preventDefault(); });
    this.map.on('zoomend', () => { if (!this.drivingView) this.savedMapZoom = this.map.getZoom(); });
    for (const evt of ['dragstart', 'zoomstart', 'pitchstart', 'rotatestart'] as const) {
      this.map.on(evt, (e) => { if (!this.drivingView && e.originalEvent) this.userGesture = true; });
    }
    for (const evt of ['dragend', 'zoomend', 'pitchend', 'rotateend'] as const) {
      this.map.on(evt, () => {
        this.userGesture = false;
        if (!this.drivingView && metersBetween(this.map.getCenter(), this.position) > 120) {
          this.followSuspendedFrom = { ...this.position };
        }
      });
    }
    this.map.on('resize', () => this.updateFov());
    this.map.on('style.load', () => this.onStyleLoad());
    this.map.on('error', (e) => {
      console.warn('Map error:', e.error?.message ?? e);
      if (!this.mapLoaded) this.statusOverride = 'MAP TILES UNREACHABLE — CHECK CONNECTION, YOU CAN STILL DRIVE';
    });
  }

  private carLayer: CustomLayerInterface = {
    id: 'player-car', type: 'custom', renderingMode: '3d',
    onAdd: (map, gl) => {
      this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
      this.renderer.autoClear = false;
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    },
    render: (_gl, args) => {
      if (!this.renderer) return;
      const origin = this.roadManager.getOrigin();
      const coord = maplibregl.MercatorCoordinate.fromLngLat([origin.lng, origin.lat], 0);
      const scale = coord.meterInMercatorCoordinateUnits();
      const transform = new THREE.Matrix4()
        .makeTranslation(coord.x, coord.y, coord.z)
        .scale(new THREE.Vector3(scale, -scale, scale))
        .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
      const projection = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix).multiply(transform);
      this.camera.projectionMatrix.copy(projection);
      this.camera.projectionMatrixInverse.copy(projection).invert();
      const local = this.roadManager.toLocal(this.position);
      this.vehicle.root.position.set(local.x, this.onRoad ? ROAD_THICKNESS : 0, local.z);
      this.vehicle.root.rotation.y = -this.drive.heading;
      this.frustum.setFromProjectionMatrix(projection);
      this.roadManager.cull(this.frustum);
      this.renderer.resetState();
      this.renderer.render(this.scene, this.camera);
    },
    onRemove: () => { this.renderer?.dispose(); this.renderer = undefined; },
  };

  private onStyleLoad(): void {
    // style.load, NOT load: load may never fire at pitch 82 (PR3 lesson).
    this.mapLoaded = true;
    this.buildingScaler.adjustBuildingLayer(this.map);
    try {
      this.map.setSky({ 'sky-color': '#8fb8dd', 'horizon-color': '#e8eef2', 'fog-color': '#dfe6ea', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.4 });
    } catch { /* cosmetic */ }
    try {
      const layers = this.map.getStyle()?.layers ?? [];
      if (!layers.some((l) => l.type === 'fill-extrusion') && !this.map.getLayer('3d-buildings')) {
        const source = Object.keys(this.map.getStyle()?.sources ?? {})[0] ?? 'openmaptiles';
        this.map.addLayer({
          id: '3d-buildings', source, 'source-layer': 'building', type: 'fill-extrusion', minzoom: 14,
          paint: { 'fill-extrusion-color': '#aaa', 'fill-extrusion-height': ['get', 'render_height'], 'fill-extrusion-base': ['get', 'render_min_height'], 'fill-extrusion-opacity': 0.85 },
        });
      }
      this.buildingScaler.adjustBuildingLayer(this.map);
    } catch (e) { console.warn('Building layer setup failed:', e); }
    this.updateFov();
    if (this.routeCoords.length) this.ensureRouteLayers();
    if (!this.routeFetchStarted) {
      this.routeFetchStarted = true;
      const gen = ++this.routeGeneration;
      fetchRoute(START, DESTINATION).then(({ coords, fallback }) => {
        if (gen !== this.routeGeneration) return;
        this.routeCoords = coords; this.originalRouteCoords = coords; this.routeFallback = fallback;
        this.navigation.setRoute(coords);
        this.routeJourneyTotal = this.navigation.getTotalDistance();
        this.ensureRouteLayers();
      }).catch((e) => console.warn('Initial route failed:', e));
    }
    try { if (!this.map.getLayer('player-car')) this.map.addLayer(this.carLayer); }
    catch (e) { console.warn('Road/car layer failed:', e); }
    const roadLayer = this.map.getStyle().layers.find(
      (l) => 'source-layer' in l && l['source-layer'] === 'transportation' && 'source' in l);
    if (roadLayer && 'source' in roadLayer && typeof roadLayer.source === 'string') {
      this.roadSource = roadLayer.source;
      this.roadManager.setRoadSource(this.roadSource);
    }
    if (!this.initialized) this.statusOverride = 'LOADING ROAD DATA…';
    this.syncModeLayers();
    this.refreshRoads();
  }

  private ensureRouteLayers(): void {
    if (!this.map.getSource('route')) {
      this.map.addSource('route', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: this.routeCoords } } });
    }
    if (!this.map.getLayer('route-casing')) this.map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': 'rgba(8,10,16,0.85)', 'line-width': 9, 'line-opacity': 0.9 } });
    if (!this.map.getLayer('route-line')) this.map.addLayer({ id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ff2d78', 'line-width': 5, 'line-opacity': 0.95 } });
    this.updateRouteDisplay();
  }

  private updateRouteDisplay(projection?: Point | null): void {
    if (!this.routeCoords.length) return;
    const index = this.navigation.getProgressIndex();
    const head: [number, number] = projection
      ? [projection.lng, projection.lat]
      : this.routeCoords[Math.min(index, this.routeCoords.length - 1)];
    const remaining: [number, number][] = [head, ...this.routeCoords.slice(index + 1)];
    const source = this.map.getSource('route') as maplibregl.GeoJSONSource | undefined;
    source?.setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: remaining.length < 2 ? [] : remaining } });
  }

  private refreshRoads(): void {
    if (!this.roadSource) return;
    if (!this.drivingView && (this.map.getZoom() < 14 || metersBetween(this.map.getCenter(), this.position) > 600)) {
      this.lastRoadRefresh = performance.now(); return;
    }
    const physics = this.roadManager.refresh(this.position, this.perf.renderDistance);
    this.lastRoadRefresh = performance.now();
    if (!physics.length) return;
    this.roads = physics;
    if (!this.initialized) { this.initialized = true; this.statusOverride = null; }
    if (!this.snappedOnce && Math.abs(this.drive.speed) < 1 && metersBetween(this.position, START) < 60) {
      const snapped = snapToRoad(this.roads, this.position);
      if (snapped && snapped.distance < 100) {
        this.snappedOnce = true; this.position = snapped.point;
        this.drive.heading = snapped.angle; this.onRoad = true;
        this.chase.reset(this.position, this.drive.heading);
        this.applyView();
      }
    }
  }

  private updateFov(): void {
    if (!this.drivingView) { this.map.setVerticalFieldOfView(MAP_VERTICAL_FOV); return; }
    const canvas = this.map.getCanvas();
    const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    this.map.setVerticalFieldOfView(horizontalToVerticalFov(Math.min(75, Math.max(60, CHASE_HORIZONTAL_FOV)), aspect));
  }

  private syncInteractions(): void {
    const m = this.map;
    m.keyboard.disable(); m.scrollZoom.disable(); m.dragRotate.disable(); m.touchPitch.disable();
    if (this.drivingView) {
      m.dragPan.disable(); m.boxZoom.disable(); m.doubleClickZoom.disable(); m.touchZoomRotate.disable();
    } else {
      m.dragPan.enable(); m.boxZoom.enable(); m.doubleClickZoom.enable(); m.touchZoomRotate.enable();
      m.touchZoomRotate.disableRotation();
    }
  }

  private applyView(): void {
    this.updateFov();
    if (this.drivingView) {
      this.chase.update(this.position, this.drive.heading, 0);
      this.chase.applyToMap(this.map);
    } else {
      this.map.jumpTo({ center: [this.position.lng, this.position.lat], zoom: this.savedMapZoom, pitch: 0, bearing: 0 });
    }
  }

  reset(): void {
    this.position = { ...START };
    Object.assign(this.drive, createDriveState());
    this.input.clear();
    this.previousGear = undefined;
    this.completed = false; this.onRoad = false; this.snappedOnce = false; this.wrongWay = false;
    this.arrivalEl.hidden = true;
    const snapped = snapToRoad(this.roads, this.position);
    if (snapped && snapped.distance < 30) {
      this.position = snapped.point; this.drive.heading = snapped.angle; this.onRoad = true;
    }
    if (!this.drivingView) this.savedMapZoom = this.map.getZoom();
    this.zoom.setZoom(DEFAULT_DRIVE_ZOOM);
    this.chase.reset(this.position, this.drive.heading);
    this.routeGeneration++; this.refetching = false;
    this.offRouteSince = 0; this.nextReplanAt = 0; this.replanBackoffMs = 5000;
    this.routeProgressOffset = 0; this.routeJourneyTotal = 0;
    if (this.originalRouteCoords.length) this.routeCoords = this.originalRouteCoords;
    if (this.routeCoords.length) {
      this.navigation.setRoute(this.routeCoords);
      this.routeJourneyTotal = this.navigation.getTotalDistance();
      this.lastRouteDisplayIndex = 0;
      this.updateRouteDisplay();
    }
    this.lastRoadRefresh = 0;
    if (this.initialized) this.statusOverride = null;
    this.applyView();
    this.updateHud(0.05);
  }

  private syncModeLayers(): void {
    this.playerMarkerEl.style.display = this.drivingView ? 'none' : 'block';
    this.destinationMarkerEl.style.display = this.drivingView ? 'none' : 'block';
    this.roadManager.getGroup().visible = this.drivingView;
    if (this.map.getLayer('3d-buildings')) {
      this.map.setLayoutProperty('3d-buildings', 'visibility', this.drivingView ? 'visible' : 'none');
    }
    for (const layer of this.map.getStyle()?.layers ?? []) {
      if (layer.type === 'symbol' && layer.id !== 'route-arrows') {
        this.map.setLayoutProperty(layer.id, 'visibility', this.drivingView ? 'none' : 'visible');
      }
    }
  }

  setDrivingView(enabled: boolean): void {
    if (enabled === this.drivingView) return;
    if (enabled) {
      this.savedMapZoom = this.map.getZoom();
      this.drivingView = true;
      this.syncInteractions();
      this.zoom.setZoom(DEFAULT_DRIVE_ZOOM);
      this.chase.reset(this.position, this.drive.heading);
      this.applyView();
      this.hud.setMode('drive');
      if (this.toggleLabelEl) this.toggleLabelEl.textContent = '2D MAP';
      this.toggleEl.title = 'Switch to 2D map (V)';
      if (this.scrollHintEl) this.scrollHintEl.textContent = 'Locked POV';
    } else {
      this.drivingView = false;
      this.followSuspendedFrom = null;
      this.syncInteractions();
      this.applyView();
      this.hud.setMode('map');
      if (this.toggleLabelEl) this.toggleLabelEl.textContent = '3D DRIVE';
      this.toggleEl.title = 'Switch to 3D drive (V)';
      if (this.scrollHintEl) this.scrollHintEl.textContent = 'Map zoom';
    }
    this.toggleEl.classList.toggle('active', !enabled);
    this.syncModeLayers();
  }

  /** One fixed sim step. Manual steering always wins over lane assist. */
  private stepVehicle(dt: number): void {
    const digital = steerInputFromKeys(new Set([...this.input.keys,
      ...(this.input.has('a') || this.input.has('arrowleft') ? ['a'] : []),
      ...(this.input.has('d') || this.input.has('arrowright') ? ['d'] : [])]));
    const analog = this.input.gamepadSteer();
    const steer = digital !== 0 ? digital : analog;
    let effective = steer;
    if (steer === 0 && this.drive.speed > 1) {
      const lane = snapToRoad(this.roads, this.position, this.drive.heading);
      if (lane && !lane.wrongWay && lane.distance < Math.max(4, (lane.width ?? 7) / 2 + 2)) {
        effective = laneAssistSteer(
          lateralRight(this.position, lane.point, this.drive.heading),
          angleError(lane.angle, this.drive.heading), this.drive.speed);
      }
    }
    const applied = stepDrive(this.drive, {
      accelerate: this.input.accelerate, brake: this.input.brake,
      steer: effective, onRoad: this.onRoad,
    }, dt);
    const proposed = movePoint(this.position, this.drive.heading, this.drive.speed * applied);
    const snapped = snapToRoad(this.roads, proposed, this.drive.heading);
    const gate = snapped ? Math.max(4, (snapped.width ?? 7) / 2 + 2) : 0;
    if (snapped && snapped.distance < gate) {
      this.wrongWay = snapped.wrongWay;
      if (!snapped.wrongWay && Math.abs(this.drive.speed) > 0.5) {
        const blend = 1 - Math.exp(-(steer !== 0 ? 1.2 : 2.6) * applied);
        const lat = lateralRight(proposed, snapped.point, this.drive.heading);
        this.position = movePoint(proposed, this.drive.heading + Math.PI / 2, lat * blend);
      } else this.position = proposed;
      this.onRoad = true;
      if (steer === 0 && !snapped.wrongWay && Math.abs(this.drive.speed) > 0.5
        && Math.abs(angleError(snapped.angle, this.drive.heading)) < 0.35) {
        this.drive.heading = alignHeadingToRoad(this.drive.heading, snapped.angle, 0.35 * applied);
      }
    } else {
      this.position = proposed; this.onRoad = false; this.wrongWay = false;
    }
    if (!this.completed && metersBetween(this.position, DESTINATION) < 35) {
      const kmh = Math.round(Math.abs(this.drive.speed) * 3.6);
      this.completed = true;
      this.drive.speed = 0; this.drive.throttle = 0;
      this.arrivalEl.hidden = false;
      this.arrivalCopyEl.textContent = `You reached the destination at ${kmh} km/h.`;
      this.hud.setRouteInfo(0, 0, 1);
      document.querySelector<HTMLButtonElement>('#restart')?.focus();
    }
  }

  private status(navWrongWay = false, navOffRoute = false): { text: string; tone: HudTone } {
    if (this.statusOverride) return { text: this.statusOverride, tone: 'muted' };
    if (this.completed) return { text: 'DESTINATION REACHED', tone: 'accent' };
    if (this.wrongWay || navWrongWay) return { text: 'WRONG WAY', tone: 'warn' };
    if (this.drive.speed < -0.2) return { text: 'REVERSING', tone: 'warn' };
    if (!this.onRoad) return { text: 'OFF ROAD', tone: 'warn' };
    if (this.refetching) return { text: 'REROUTING', tone: 'muted' };
    if (navOffRoute) return { text: 'OFF ROUTE', tone: 'warn' };
    if (this.routeFallback) return { text: 'ROUTE UNAVAILABLE', tone: 'warn' };
    return Math.abs(this.drive.speed) * 3.6 < 1.5
      ? { text: 'STATIONARY', tone: 'muted' } : { text: 'NAVIGATING', tone: 'accent' };
  }

  private updateHud(dt: number): void {
    const nav = this.navigation.update(this.position, this.drive.speed, dt, this.drive.heading);
    const train = computeDrivetrain(this.drive.speed, this.drive.throttle, this.previousGear);
    this.previousGear = /^[1-6]$/.test(train.gear) ? Number(train.gear) : undefined;
    this.hud.setSpeed(Math.abs(this.drive.speed) * 3.6, train.gear, train.rpm, train.rpmFraction, train.redline);
    this.hud.setNavigation(nav.hasRoute ? nav.maneuver : null);
    if (this.completed) this.hud.setRouteInfo(0, 0, 1);
    else if (nav.hasRoute) {
      const total = Math.max(this.routeJourneyTotal, this.routeProgressOffset + nav.totalDistance);
      const progress = total > 0 ? Math.min(1, (this.routeProgressOffset + nav.travelledDistance) / total) : 0;
      this.hud.setRouteInfo(nav.remainingDistance, nav.etaSeconds, progress);
      if (nav.progressIndex !== this.lastRouteDisplayIndex) {
        this.lastRouteDisplayIndex = nav.progressIndex;
        this.updateRouteDisplay(nav.projectionPoint);
      }
      this.maybeReplan(nav.distanceToRoute, nav.travelledDistance);
    } else {
      const distance = metersBetween(this.position, DESTINATION);
      const total = Math.max(1, metersBetween(START, DESTINATION));
      this.hud.setRouteInfo(distance, distance / 8, 1 - distance / total);
    }
    const s = this.status(nav.wrongWay, nav.hasRoute && nav.distanceToRoute > 40);
    this.hud.setStatus(s.text, s.tone);
    this.minimapTimer += dt;
    if (this.minimapTimer >= 0.05) { // HUD in BOTH modes
      this.minimapTimer = 0;
      const data = {
        position: this.position, heading: this.drive.heading, roads: this.roads,
        route: this.routeCoords, routeProgress: this.navigation.getProgressIndex(),
        destination: DESTINATION,
      };
      this.minimap.render(data);
      this.turnPreview.render({ ...data, rangeMeters: 70 });
      this.routePreview.render({ ...data, rangeMeters: 800, northUp: true });
    }
  }

  private maybeReplan(distanceToRoute: number, travelled: number): void {
    const now = performance.now();
    if (distanceToRoute > 40 && !this.routeFallback) {
      if (!this.offRouteSince) this.offRouteSince = now;
    } else this.offRouteSince = 0;
    if (!this.offRouteSince || now - this.offRouteSince <= 1500 || now < this.nextReplanAt
      || this.refetching || this.completed) return;
    this.refetching = true;
    const gen = ++this.routeGeneration;
    const travelledBefore = this.routeProgressOffset + travelled;
    fetchRoute(this.position, DESTINATION).then(({ coords, fallback }) => {
      if (gen !== this.routeGeneration || this.completed) return;
      this.routeCoords = coords; this.routeFallback = fallback;
      this.routeProgressOffset = travelledBefore;
      this.navigation.setRoute(coords);
      this.routeJourneyTotal = Math.max(this.routeJourneyTotal, travelledBefore + this.navigation.getTotalDistance());
      this.lastRouteDisplayIndex = 0;
      this.updateRouteDisplay();
      this.offRouteSince = 0;
    }).catch(() => { /* backoff below */ }).finally(() => {
      if (gen === this.routeGeneration) this.refetching = false;
      this.nextReplanAt = performance.now() + this.replanBackoffMs;
      this.replanBackoffMs = Math.min(60000, this.replanBackoffMs * 2);
    });
  }

  private tick(dt: number): void {
    if (!this.completed) {
      this.accumulator = Math.min(this.accumulator + dt, 0.25);
      while (this.accumulator >= SIM_STEP) { this.stepVehicle(SIM_STEP); this.accumulator -= SIM_STEP; }
    }
    if (!this.initialized && this.statusOverride && Math.abs(this.drive.speed) > 2) this.statusOverride = null;
    if (!this.initialized && this.statusOverride && performance.now() - this.loadStartedAt > 9000) {
      this.statusOverride = this.mapLoaded
        ? 'ROAD DATA STILL LOADING — YOU CAN DRIVE'
        : 'MAP TILES UNREACHABLE — CHECK CONNECTION, YOU CAN STILL DRIVE';
    }
    this.playerMarker.setLngLat([this.position.lng, this.position.lat]);
    this.playerMarker.setRotation((this.drive.heading * 180) / Math.PI);
    if (this.roadSource && performance.now() - this.lastRoadRefresh > 500) this.refreshRoads();
    this.zoom.update(dt);
    if (this.drivingView) {
      this.chase.update(this.position, this.drive.heading, dt);
      this.chase.applyToMap(this.map);
    } else if (!this.userGesture) {
      if (this.followSuspendedFrom && metersBetween(this.position, this.followSuspendedFrom) > 150) {
        this.followSuspendedFrom = null;
      }
      if (!this.followSuspendedFrom) {
        const center = this.map.getCenter();
        if (metersBetween(center, this.position) > 2) {
          const blend = 1 - Math.exp(-4 * Math.max(dt, 1 / 240));
          this.map.jumpTo({ center: [
            center.lng + (this.position.lng - center.lng) * blend,
            center.lat + (this.position.lat - center.lat) * blend,
          ] });
        }
      }
    }
    updateVehicleVisual(this.vehicle, {
      speed: this.drive.speed, steerAngle: this.drive.steerAngle, dt,
      braking: this.input.brake, accelerating: this.input.accelerate,
    });
    this.updateHud(dt);
    this.map.triggerRepaint();
  }

  private loop = (now: number): void => {
    requestAnimationFrame(this.loop);
    const raw = (now - this.last) / 1000;
    this.last = now;
    this.perf.sample(raw);
    this.sun.castShadow = this.perf.shadowsEnabled;
    try { this.tick(Math.min(0.05, Math.max(0, raw))); }
    catch (e) { console.error('Tick failed:', e); }
  };
}
