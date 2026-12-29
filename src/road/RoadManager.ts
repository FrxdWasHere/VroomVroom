/**
 * RoadManager - Queries road data from MapLibre vector tiles and keeps the
 * Three.js road geometry in sync with the vehicle position.
 *
 * Implements tasks 3.5 (pooling), 3.6 (intersections in the generator),
 * 3.7 (vector tile queries), 3.8 (frustum culling), 4.1 (roads within
 * 500m), 4.8 (dynamic updates), 5.2 (per-frame update based on vehicle
 * position) and 6.1 (LOD).
 *
 * Geometry is built relative to a stable geometry origin and the whole
 * road group is offset as the vehicle moves, so unchanged segments are
 * reused from the pool instead of being regenerated on every refresh.
 * The geometry origin only recenters (invalidating the cache) once the
 * vehicle has moved RECENTER_DISTANCE from it, which also keeps local
 * coordinates small for float32 precision (design: coordinate precision).
 */

import * as THREE from 'three';
import type maplibregl from 'maplibre-gl';
import {
  CoordinateConverter,
  metersBetween,
  type GeoPoint,
  type LocalPoint,
} from '../utils/CoordinateConverter';
import { RoadGeometryGenerator, type RoadLod } from './RoadGeometryGenerator';
import { createAsphaltMaterial, createMarkingMaterial } from './RoadMaterial';
import {
  PooledMesh,
  SURFACE_VERTEX_CAPACITY,
  MARKING_VERTEX_CAPACITY,
} from './RoadPool';
import {
  ROAD_CLASSES,
  roadWidthForClass,
  lanesForWidth,
  type RoadSegmentData,
} from './RoadNetwork';

export interface RoadPhysicsSegment {
  a: GeoPoint;
  b: GeoPoint;
  /** Road surface width in meters, for right-lane alignment. */
  width: number;
  lanes: number;
  /** One-way road; a->b is the legal direction of travel. */
  oneway?: boolean;
}

/** Requirement 4.1: generate 3D roads for everything within 500m. */
export const ROAD_RENDER_DISTANCE = 500;
/** Design LOD bands (task 6.1): full < 50m, medium 50-200m, far beyond. */
export const LOD_NEAR_DISTANCE = 50;
export const LOD_MEDIUM_DISTANCE = 200;
/** Hard cap on simultaneously pooled road meshes (nearest win). */
export const MAX_ROAD_SLOTS = 150;

const MAX_PHYSICS_DISTANCE = 1200;
// 2 km: float32 local coords are still sub-mm precise there, and a 200 m
// recenter regenerated the whole road set in one frame every ~13 s.
const RECENTER_DISTANCE = 2000;
/** Per-class Y separation so crossing slabs/markings never z-fight. */
const CLASS_Y_RANK: Record<string, number> = {
  motorway: 9, trunk: 8, primary: 7, secondary: 6, tertiary: 5,
  minor: 4, street: 3, service: 2, track: 1,
};
const LOD_HYSTERESIS = 10;

/**
 * LOD for a distance, with hysteresis around the band edges so a road
 * hovering near 50m/200m does not flip detail (and regenerate) on every
 * refresh as the vehicle creeps.
 */
export function lodForDistance(distance: number, previous?: RoadLod): RoadLod {
  if (previous === 'full' && distance < LOD_NEAR_DISTANCE + LOD_HYSTERESIS) return 'full';
  if (
    previous === 'medium' &&
    distance >= LOD_NEAR_DISTANCE - LOD_HYSTERESIS &&
    distance < LOD_MEDIUM_DISTANCE + LOD_HYSTERESIS
  ) {
    return 'medium';
  }
  if (previous === 'far' && distance >= LOD_MEDIUM_DISTANCE - LOD_HYSTERESIS) return 'far';
  if (distance < LOD_NEAR_DISTANCE) return 'full';
  if (distance < LOD_MEDIUM_DISTANCE) return 'medium';
  return 'far';
}

/** Distance from a point to a segment (not just to its endpoints). */
export function pointToSegmentDistance(
  point: LocalPoint,
  a: LocalPoint,
  b: LocalPoint,
): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lengthSq = dx * dx + dz * dz;
  const t =
    lengthSq > 0
      ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.z - a.z) * dz) / lengthSq))
      : 0;
  return Math.hypot(point.x - (a.x + t * dx), point.z - (a.z + t * dz));
}

function polylineDistanceToPoint(points: LocalPoint[], point: LocalPoint): number {
  let min = Infinity;
  for (let i = 0; i < points.length - 1; i++) {
    const distance = pointToSegmentDistance(point, points[i], points[i + 1]);
    if (distance < min) min = distance;
  }
  return min;
}

export interface ClippedRoadPiece {
  points: LocalPoint[];
  /** True when this end is the original line end (a real junction/dead
   *  end the generator may extend for intersection overlap), false when
   *  the clip created it at the render radius. */
  extendStart: boolean;
  extendEnd: boolean;
}

/**
 * Clip a polyline to a circle, returning the inside pieces with
 * interpolated boundary points. Without this, a line that merely passes
 * within the render radius was generated end-to-end — potentially
 * kilometers of geometry, most of it beyond 500m, which then overflowed
 * the pooled buffers and got truncated mid-road.
 */
export function clipPolylineToCircle(
  points: LocalPoint[],
  center: LocalPoint,
  radius: number,
): ClippedRoadPiece[] {
  const pieces: ClippedRoadPiece[] = [];
  if (points.length < 2 || radius <= 0) return pieces;
  let current: ClippedRoadPiece | null = null;
  let previousSpanEndedInside = false;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const fx = a.x - center.x;
    const fz = a.z - center.z;
    const qa = dx * dx + dz * dz;
    let t0 = 0;
    let t1 = 1;
    if (qa < 1e-12) {
      if (fx * fx + fz * fz > radius * radius) {
        previousSpanEndedInside = false;
        current = null;
        continue;
      }
    } else {
      const qb = 2 * (fx * dx + fz * dz);
      const qc = fx * fx + fz * fz - radius * radius;
      const discriminant = qb * qb - 4 * qa * qc;
      if (discriminant < 0) {
        previousSpanEndedInside = false;
        current = null;
        continue;
      }
      const sqrt = Math.sqrt(discriminant);
      t0 = Math.max(0, (-qb - sqrt) / (2 * qa));
      t1 = Math.min(1, (-qb + sqrt) / (2 * qa));
      if (t1 < t0) {
        previousSpanEndedInside = false;
        current = null;
        continue;
      }
    }

    const start: LocalPoint = { x: a.x + dx * t0, z: a.z + dz * t0 };
    const end: LocalPoint = { x: a.x + dx * t1, z: a.z + dz * t1 };
    const isLastSpan = i === points.length - 2;

    if (current && previousSpanEndedInside && t0 === 0) {
      // Contiguous with the previous span: extend the same piece.
      const last = current.points[current.points.length - 1];
      if (Math.hypot(end.x - last.x, end.z - last.z) > 1e-9) current.points.push(end);
      current.extendEnd = isLastSpan && t1 === 1;
    } else {
      current = {
        points: [start, end],
        extendStart: i === 0 && t0 === 0,
        extendEnd: isLastSpan && t1 === 1,
      };
      pieces.push(current);
    }
    previousSpanEndedInside = t1 === 1;
    if (!previousSpanEndedInside) current = null;
  }

  return pieces.filter((piece) => {
    let length = 0;
    for (let i = 1; i < piece.points.length; i++) {
      length += Math.hypot(
        piece.points[i].x - piece.points[i - 1].x,
        piece.points[i].z - piece.points[i - 1].z,
      );
    }
    return piece.points.length >= 2 && length > 0.2;
  });
}

interface Candidate {
  data: RoadSegmentData;
  distance: number;
  /** Cache identity: LOD + clipped geometry. Identical key => reuse slot. */
  key: string;
  geometryKey: string;
  localPoints: LocalPoint[];
}

interface RoadSlot {
  surface: PooledMesh;
  markings: PooledMesh;
  center: THREE.Vector3;
  radius: number;
  hasSurface: boolean;
  hasMarkings: boolean;
  key: string;
}

export class RoadManager {
  private readonly map: maplibregl.Map;
  private roadSource?: string;
  private readonly group = new THREE.Group();
  /** Converter for the public render origin (last refresh position). */
  private readonly converter = new CoordinateConverter();
  /** Converter for the stable origin geometry is built relative to. */
  private readonly geometryConverter = new CoordinateConverter();
  private origin: GeoPoint = { lng: 0, lat: 0 };
  private geometryOrigin: GeoPoint | null = null;
  private readonly generator = new RoadGeometryGenerator();
  private readonly surfaceMaterial = createAsphaltMaterial();
  private readonly markingMaterial = createMarkingMaterial();
  private activeSlots = new Map<string, RoadSlot>();
  private readonly freeSlots: RoadSlot[] = [];
  private readonly allSlots: RoadSlot[] = [];
  private previousLod = new Map<string, RoadLod>();
  private lastRefreshDuration = 0;
  private refreshCount = 0;
  private lastRefreshAt = 0;
  private lastRefreshPosition: GeoPoint | null = null;
  private lastRefreshRadius = -1;
  private lastPhysics: RoadPhysicsSegment[] = [];
  private lastSegmentCount = 0;
  private readonly tmpSphere = new THREE.Sphere();

  constructor(map: maplibregl.Map, initialOrigin?: GeoPoint) {
    this.map = map;
    this.group.name = 'roads';
    // Never default the render origin to {0,0}: before the first refresh
    // the vehicle would be placed millions of meters away in local space.
    if (initialOrigin && Number.isFinite(initialOrigin.lng) && Number.isFinite(initialOrigin.lat)) {
      this.origin = { ...initialOrigin };
      this.converter.setOrigin(this.origin);
    }
  }

  getGroup(): THREE.Group {
    return this.group;
  }

  setRoadSource(source: string): void {
    this.roadSource = source;
    this.lastRefreshAt = 0; // force a real refresh with the new source
  }

  /** Render origin: the vehicle position at the last refresh. The custom
   *  layer transform is built from this; geometry is offset to match. */
  getOrigin(): GeoPoint {
    return { ...this.origin };
  }

  toLocal(point: GeoPoint): { x: number; z: number } {
    return this.converter.toLocal(point);
  }

  getLastRefreshDuration(): number {
    return this.lastRefreshDuration;
  }

  getRefreshCount(): number {
    return this.refreshCount;
  }

  getActiveSegmentCount(): number {
    return this.activeSlots.size;
  }

  /** Total pooled slots ever allocated (active + free for reuse). */
  getPooledSlotCount(): number {
    return this.allSlots.length;
  }

  getLastSegmentCount(): number {
    return this.lastSegmentCount;
  }

  /**
   * Query the road network around the vehicle and update the 3D road
   * meshes (Requirement 4.8: roads ahead appear, roads behind are
   * released back to the pool). `renderDistance` is clamped to the 500m
   * requirement; the performance monitor may pass less to hold 30 FPS.
   * Returns the road segments used for vehicle physics (snapping).
   */
  refresh(position: GeoPoint, renderDistance: number = ROAD_RENDER_DISTANCE): RoadPhysicsSegment[] {
    const started = performance.now();
    const physicsSegments: RoadPhysicsSegment[] = [];
    this.lastSegmentCount = 0;

    if (!Number.isFinite(position.lng) || !Number.isFinite(position.lat)) {
      this.hideAll();
      this.lastRefreshDuration = performance.now() - started;
      return physicsSegments;
    }

    const radius = Number.isFinite(renderDistance)
      ? Math.max(0, Math.min(ROAD_RENDER_DISTANCE, renderDistance))
      : ROAD_RENDER_DISTANCE;

    this.origin = { ...position };
    this.converter.setOrigin(position);

    if (
      !this.geometryOrigin ||
      metersBetween(this.geometryOrigin, position) > RECENTER_DISTANCE
    ) {
      this.geometryOrigin = { ...position };
      this.releaseAllSlots();
      this.previousLod.clear();
    }
    this.geometryConverter.setOrigin(this.geometryOrigin);
    this.generator.setOrigin(this.geometryOrigin);
    // Shift geometry (built relative to geometryOrigin) into render-local
    // space (relative to the vehicle at refresh time).
    const offset = this.converter.toLocal(this.geometryOrigin);
    this.group.position.set(offset.x, 0, offset.z);
    const vehicleLocal = this.geometryConverter.toLocal(position);

    // Stationary / barely moved: reuse the last scan instead of re-querying
    // every tile and rebuilding physics twice a second. A periodic rescan
    // (4 s) still picks up newly loaded tiles.
    if (
      this.activeSlots.size > 0 &&
      this.lastRefreshPosition &&
      radius === this.lastRefreshRadius &&
      metersBetween(this.lastRefreshPosition, position) < 2 &&
      performance.now() - this.lastRefreshAt < 4000
    ) {
      this.lastRefreshDuration = performance.now() - started;
      return this.lastPhysics;
    }

    if (!this.roadSource) {
      // Keep the last good road set on a transient source hiccup instead
      // of flashing every road off; only hide when we never had any.
      if (this.activeSlots.size === 0) this.hideAll();
      this.lastRefreshDuration = performance.now() - started;
      return this.lastPhysics;
    }

    let source: maplibregl.Source | undefined;
    try {
      source = this.map.getSource(this.roadSource);
    } catch {
      source = undefined;
    }
    if (!source) {
      if (this.activeSlots.size === 0) this.hideAll();
      this.lastRefreshDuration = performance.now() - started;
      return this.lastPhysics;
    }

    const features = this.queryRoadFeatures(source);
    const candidates: Candidate[] = [];
    const seenLines = new Set<string>();

    for (const feature of features) {
      const roadClass = String(feature.properties?.class ?? '');
      if (!ROAD_CLASSES.includes(roadClass)) continue;
      const props = feature.properties ?? {};
      // Tunnels are not surface roads; parking aisles/driveways are not
      // drivable streets. Neither should render as a slab or snap target.
      if (props.brunnel === 'tunnel') continue;
      if (props.service === 'parking_aisle' || props.service === 'driveway') continue;
      const onewayRaw = Number(props.oneway ?? 0);
      const oneway = onewayRaw === 1 || onewayRaw === -1;
      const geometry = feature.geometry as
        | GeoJSON.LineString
        | GeoJSON.MultiLineString
        | GeoJSON.Geometry;
      const lines: [number, number][][] =
        geometry.type === 'LineString'
          ? [geometry.coordinates as [number, number][]]
          : geometry.type === 'MultiLineString'
            ? (geometry.coordinates as [number, number][][])
            : [];

      for (const line of lines) {
        if (!line || line.length < 2) continue;
        if (line.some((c) => !c || !Number.isFinite(c[0]) || !Number.isFinite(c[1]))) continue;

        // querySourceFeatures returns the same feature once per tile it
        // touches. Dedupe on the full coordinate sequence (either
        // direction): endpoint-only keys both kept exact duplicates with
        // different ids and dropped distinct lines sharing endpoints.
        const forward = line.map((c) => `${c[0].toFixed(6)},${c[1].toFixed(6)}`).join(';');
        const reverse = line
          .slice()
          .reverse()
          .map((c) => `${c[0].toFixed(6)},${c[1].toFixed(6)}`)
          .join(';');
        const lineKey = `${roadClass}|${forward < reverse ? forward : reverse}`;
        if (seenLines.has(lineKey)) continue;
        seenLines.add(lineKey);

        const localPoints = line.map((c) =>
          this.geometryConverter.toLocal({ lng: c[0], lat: c[1] }),
        );
        // Distance to the line itself, not just its vertices: a long
        // straight road can pass within 500m with both endpoints far away.
        const minDistance = polylineDistanceToPoint(localPoints, vehicleLocal);
        if (minDistance > MAX_PHYSICS_DISTANCE) continue;

        // Physics road segments (used by the vehicle snapping logic),
        // limited to sub-segments actually near the vehicle.
        for (let i = 1; i < line.length; i++) {
          if (
            pointToSegmentDistance(vehicleLocal, localPoints[i - 1], localPoints[i]) >
            MAX_PHYSICS_DISTANCE
          ) {
            continue;
          }
          let a = { lng: line[i - 1][0], lat: line[i - 1][1] };
          let b = { lng: line[i][0], lat: line[i][1] };
          if (onewayRaw === -1) [a, b] = [b, a]; // legal direction is a->b
          if (metersBetween(a, b) > 0.2) {
            const width = roadWidthForClass(roadClass);
            physicsSegments.push({ a, b, width, lanes: lanesForWidth(width), oneway });
          }
        }

        if (minDistance > radius) continue;

        const width = roadWidthForClass(roadClass);
        // Quantize the clip center to a 25 m grid: boundary pieces then
        // keep a stable cache key between refreshes instead of
        // regenerating (and dash-crawling) every 500 ms.
        const clipCenter = {
          x: Math.round(vehicleLocal.x / 25) * 25,
          z: Math.round(vehicleLocal.z / 25) * 25,
        };
        const pieces = clipPolylineToCircle(localPoints, clipCenter, radius);
        for (const piece of pieces) {
          const coordinates = piece.points.map((p) => this.geometryConverter.toLngLatTuple(p));
          const geometryKey = [
            width,
            piece.extendStart ? 1 : 0,
            piece.extendEnd ? 1 : 0,
            coordinates.map((c) => `${c[0].toFixed(5)},${c[1].toFixed(5)}`).join(';'),
          ].join('|');
          const distance = polylineDistanceToPoint(piece.points, vehicleLocal);
          const lod = lodForDistance(distance, this.previousLod.get(geometryKey));
          candidates.push({
            data: {
              id: geometryKey,
              coordinates,
              width,
              lanes: lanesForWidth(width),
              roadClass,
              extendStart: piece.extendStart,
              extendEnd: piece.extendEnd,
            },
            distance,
            key: `${lod}|${geometryKey}`,
            geometryKey,
            localPoints: piece.points,
          });
        }
      }
    }

    this.lastSegmentCount = physicsSegments.length;

    candidates.sort((a, b) => a.distance - b.distance);
    const selected: Candidate[] = [];
    const selectedKeys = new Set<string>();
    for (const candidate of candidates) {
      if (selected.length >= MAX_ROAD_SLOTS) break;
      if (selectedKeys.has(candidate.key)) continue;
      selectedKeys.add(candidate.key);
      selected.push(candidate);
    }

    const nextActive = new Map<string, RoadSlot>();
    const nextPreviousLod = new Map<string, RoadLod>();
    // First claim unchanged segments, then release everything else back
    // to the pool BEFORE acquiring slots for new segments, so the pool
    // stays bounded by MAX_ROAD_SLOTS even under complete churn.
    const toGenerate: Candidate[] = [];
    for (const candidate of selected) {
      const lod = candidate.key.slice(0, candidate.key.indexOf('|')) as RoadLod;
      nextPreviousLod.set(candidate.geometryKey, lod);
      const existing = this.activeSlots.get(candidate.key);
      if (existing) {
        this.activeSlots.delete(candidate.key);
        nextActive.set(candidate.key, existing);
      } else {
        toGenerate.push(candidate);
      }
    }
    for (const slot of this.activeSlots.values()) this.releaseSlot(slot);
    this.activeSlots.clear();

    for (const candidate of toGenerate) {
      const lod = candidate.key.slice(0, candidate.key.indexOf('|')) as RoadLod;
      const slot = this.acquireSlot();
      slot.key = candidate.key;
      const surfaceData = this.generator.generateSurfaceData(candidate.data, lod);
      const markingData = this.generator.generateMarkingData(candidate.data, lod);
      slot.hasSurface = slot.surface.setData(surfaceData);
      slot.hasMarkings = slot.markings.setData(markingData);
      // Tiny per-class Y separation: crossing slabs/markings at identical
      // heights z-fight at the locked grazing POV; higher class wins.
      const yOffset = (CLASS_Y_RANK[candidate.data.roadClass] ?? 0) * 0.0015;
      for (const pooled of [slot.surface, slot.markings]) {
        pooled.mesh.position.y = yOffset;
        pooled.mesh.updateMatrix();
      }

      // Local bounding sphere for frustum culling (task 3.8). The radius
      // padding covers road width, miter spikes and intersection extension.
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const local of candidate.localPoints) {
        if (local.x < minX) minX = local.x;
        if (local.x > maxX) maxX = local.x;
        if (local.z < minZ) minZ = local.z;
        if (local.z > maxZ) maxZ = local.z;
      }
      slot.center.set((minX + maxX) / 2, 0.5, (minZ + maxZ) / 2);
      slot.radius = Math.hypot((maxX - minX) / 2, (maxZ - minZ) / 2) + candidate.data.width;
      nextActive.set(candidate.key, slot);
    }

    this.activeSlots = nextActive;
    this.previousLod = nextPreviousLod;
    this.refreshCount++;
    this.lastRefreshAt = performance.now();
    this.lastRefreshPosition = { ...position };
    this.lastRefreshRadius = radius;
    this.lastPhysics = physicsSegments;
    this.lastRefreshDuration = performance.now() - started;
    return physicsSegments;
  }

  private queryRoadFeatures(
    source: maplibregl.Source,
  ): maplibregl.MapGeoJSONFeature[] {
    if (!this.roadSource) return [];
    try {
      // GeoJSON sources have no source-layer; vector sources need it.
      if ((source as { type?: string }).type === 'geojson') {
        return this.map.querySourceFeatures(this.roadSource) as maplibregl.MapGeoJSONFeature[];
      }
      return this.map.querySourceFeatures(this.roadSource, {
        sourceLayer: 'transportation',
      }) as maplibregl.MapGeoJSONFeature[];
    } catch {
      try {
        return this.map.querySourceFeatures(this.roadSource) as maplibregl.MapGeoJSONFeature[];
      } catch {
        return [];
      }
    }
  }

  /**
   * Frustum culling: hide road segments whose bounding sphere is outside
   * the camera frustum (task 3.8). The frustum is in render-local space,
   * so slot centers (geometry space) are shifted by the group offset.
   */
  cull(frustum: THREE.Frustum): void {
    for (const slot of this.activeSlots.values()) {
      this.tmpSphere.center.copy(slot.center).add(this.group.position);
      this.tmpSphere.radius = slot.radius;
      const visible = frustum.intersectsSphere(this.tmpSphere);
      slot.surface.setVisible(visible && slot.hasSurface);
      slot.markings.setVisible(visible && slot.hasMarkings);
    }
  }

  /** Release all pooled geometry and materials. */
  dispose(): void {
    this.releaseAllSlots();
    for (const slot of this.allSlots) {
      slot.surface.dispose();
      slot.markings.dispose();
    }
    this.allSlots.length = 0;
    this.freeSlots.length = 0;
    this.group.clear();
    this.surfaceMaterial.map?.dispose();
    this.surfaceMaterial.bumpMap?.dispose();
    this.surfaceMaterial.dispose();
    this.markingMaterial.dispose();
    this.generator.dispose();
  }

  private acquireSlot(): RoadSlot {
    const free = this.freeSlots.pop();
    if (free) return free;
    const surface = new PooledMesh(this.surfaceMaterial, SURFACE_VERTEX_CAPACITY, {
      receiveShadow: true,
      renderOrder: 1,
    });
    const markings = new PooledMesh(this.markingMaterial, MARKING_VERTEX_CAPACITY, {
      renderOrder: 2,
    });
    this.group.add(surface.mesh, markings.mesh);
    const slot: RoadSlot = {
      surface,
      markings,
      center: new THREE.Vector3(),
      radius: 0,
      hasSurface: false,
      hasMarkings: false,
      key: '',
    };
    this.allSlots.push(slot);
    return slot;
  }

  private releaseSlot(slot: RoadSlot): void {
    slot.surface.clear();
    slot.markings.clear();
    slot.hasSurface = false;
    slot.hasMarkings = false;
    slot.key = '';
    this.freeSlots.push(slot);
  }

  private releaseAllSlots(): void {
    for (const slot of this.activeSlots.values()) this.releaseSlot(slot);
    this.activeSlots.clear();
  }

  private hideAll(): void {
    this.releaseAllSlots();
    this.previousLod.clear();
  }
}
