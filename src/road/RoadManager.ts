/**
 * RoadManager - Queries road data from MapLibre vector tiles and keeps the
 * Three.js road geometry in sync with the vehicle position.
 *
 * Design points:
 * - Geometry is built relative to a stable geometry origin and the whole
 *   road group is offset as the vehicle moves, so unchanged segments are
 *   reused from the pool instead of regenerated every refresh. The origin
 *   only recenters (invalidating caches) once the vehicle is 2km from it,
 *   which also keeps local coordinates small for float32 precision.
 * - Long lines are clipped to the render radius, then chunked into
 *   ~150m pieces aligned to arc-length multiples along the original line.
 *   Chunking gives per-piece LOD (the far end of an arterial that passes
 *   the car is not built at full detail), finer frustum culling, and stable
 *   cache keys as the clip boundary moves.
 * - Segment identity is a numeric hash of the clipped geometry, not a
 *   giant coordinate string rebuilt for every candidate every refresh.
 * - Generated geometry is kept in a bounded LRU cache, so a segment that
 *   leaves and re-enters (or flips LOD and back) is not regenerated.
 * - Overlapping slabs at junctions are separated in Y by class rank plus a
 *   per-segment hash fraction, so even two same-class streets crossing
 *   never share a plane and z-fight.
 * - Physics segments are deduplicated, sorted nearest-first and capped, so
 *   the per-frame snap search stays bounded in dense tile areas.
 */

import * as THREE from 'three';
import type maplibregl from 'maplibre-gl';
import {
  CoordinateConverter,
  metersBetween,
  type GeoPoint,
  type LocalPoint,
} from '../utils/CoordinateConverter';
import {
  RoadGeometryGenerator,
  type RoadLod,
  type RoadMeshData,
} from './RoadGeometryGenerator';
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

/** Generate 3D roads for everything within 500m. */
export const ROAD_RENDER_DISTANCE = 500;
/** LOD bands: full < 50m, medium 50-200m, far beyond. */
export const LOD_NEAR_DISTANCE = 50;
export const LOD_MEDIUM_DISTANCE = 200;
/** Hard cap on simultaneously pooled road meshes (nearest win). */
export const MAX_ROAD_SLOTS = 150;

const MAX_PHYSICS_DISTANCE = 1200;
const MAX_PHYSICS_SEGMENTS = 900;
// 2 km: float32 local coords are still sub-mm precise there, and a shorter
// recenter regenerated the whole road set in one frame far too often.
const RECENTER_DISTANCE = 2000;
const LOD_HYSTERESIS = 10;
/** Pieces longer than this are split; chunk boundaries land on multiples
 *  of CHUNK_LENGTH along the original line so they are stable between
 *  refreshes regardless of where the clip circle currently cuts. */
const CHUNK_SPLIT_LENGTH = 190;
const CHUNK_LENGTH = 150;
/** Overlap at chunk seams so a bend exactly on a seam cannot open a gap. */
const CHUNK_SEAM_OVERLAP = 0.7;
/** Geometry LRU bounds: entries and total cached vertices. */
const GEOMETRY_CACHE_MAX_ENTRIES = 240;
const GEOMETRY_CACHE_MAX_VERTICES = 500_000;

/** Per-class Y separation so crossing slabs/markings never z-fight. */
const CLASS_Y_RANK: Record<string, number> = {
  motorway: 9, trunk: 8, primary: 7, secondary: 6, tertiary: 5,
  minor: 4, street: 3, street_limited: 3, service: 2, track: 1,
  motorway_link: 8, trunk_link: 7, primary_link: 6,
  secondary_link: 5, tertiary_link: 4,
};

/**
 * LOD for a distance, with hysteresis around the band edges so a road
 * hovering near 50m/200m does not flip detail (and regenerate) on every
 * refresh as the vehicle creeps.
 */
export function lodForDistance(distance: number, previous?: RoadLod): RoadLod {
  if (!Number.isFinite(distance)) return 'far';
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

function polylineLength(points: LocalPoint[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z);
  }
  return length;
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
 * kilometers of geometry, most of it beyond 500m.
 */
export function clipPolylineToCircle(
  points: LocalPoint[],
  center: LocalPoint,
  radius: number,
): ClippedRoadPiece[] {
  const pieces: ClippedRoadPiece[] = [];
  if (points.length < 2 || !(radius > 0)) return pieces;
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

  return pieces.filter(
    (piece) => piece.points.length >= 2 && polylineLength(piece.points) > 0.2,
  );
}

/** Two independent 32-bit mixes; combined they make collisions negligible
 *  for cache/dedupe identity without building coordinate strings. */
function mixHash(hash: number, value: number): number {
  let h = hash ^ (value | 0);
  h = Math.imul(h, 0x01000193);
  h ^= h >>> 13;
  return h | 0;
}

function hashPair(values: Iterable<number>): [number, number] {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x01000193 | 0;
  for (const value of values) {
    h1 = mixHash(h1, value);
    h2 = mixHash(h2, value ^ 0x9e3779b9);
  }
  return [h1 >>> 0, h2 >>> 0];
}

function hashString(text: string): number {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < text.length; i++) h = mixHash(h, text.charCodeAt(i));
  return h;
}

/** Parse an OpenMapTiles/GeoJSON oneway property: 1, -1, or 0. */
function parseOneway(value: unknown): 1 | -1 | 0 {
  if (value === 1 || value === '1' || value === true || value === 'yes') return 1;
  if (value === -1 || value === '-1') return -1;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (numeric === 1) return 1;
  if (numeric === -1) return -1;
  return 0;
}

function parseLevel(value: unknown): number {
  const level = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(level)) return 0;
  return Math.max(-2, Math.min(3, Math.round(level)));
}

/** Split a raw coordinate line into runs of finite points. One bad vertex
 *  should not discard an otherwise usable road. */
function sanitizeLine(line: unknown): [number, number][][] {
  if (!Array.isArray(line)) return [];
  const runs: [number, number][][] = [];
  let current: [number, number][] = [];
  for (const coordinate of line) {
    const lng = Array.isArray(coordinate) ? coordinate[0] : undefined;
    const lat = Array.isArray(coordinate) ? coordinate[1] : undefined;
    if (typeof lng === 'number' && typeof lat === 'number' &&
        Number.isFinite(lng) && Number.isFinite(lat)) {
      current.push([lng, lat]);
    } else {
      if (current.length >= 2) runs.push(current);
      current = [];
    }
  }
  if (current.length >= 2) runs.push(current);
  return runs;
}

interface Chunk {
  points: LocalPoint[];
  extendStart: boolean;
  extendEnd: boolean;
  extendStartMeters?: number;
  extendEndMeters?: number;
}

/**
 * Split a clipped piece into chunks whose boundaries fall on multiples of
 * CHUNK_LENGTH along the original line (arcOffset = arc length of the piece
 * start along that line). Stable boundaries mean a long road's interior
 * chunks keep their cache identity as the vehicle moves; only the chunks
 * touching the clip circle change.
 */
function chunkPiece(piece: ClippedRoadPiece, arcOffset: number): Chunk[] {
  const total = polylineLength(piece.points);
  if (total <= CHUNK_SPLIT_LENGTH) {
    return [{ points: piece.points, extendStart: piece.extendStart, extendEnd: piece.extendEnd }];
  }
  const chunks: Chunk[] = [];
  let current: LocalPoint[] = [piece.points[0]];
  let travelled = 0;
  let nextBoundary = (Math.floor(arcOffset / CHUNK_LENGTH) + 1) * CHUNK_LENGTH - arcOffset;
  // A boundary a few meters in would create a sliver chunk; skip to the next.
  if (nextBoundary < 25) nextBoundary += CHUNK_LENGTH;

  const finishChunk = (endPoint: LocalPoint, isFinal: boolean): void => {
    current.push(endPoint);
    const isFirst = chunks.length === 0;
    chunks.push({
      points: current,
      extendStart: isFirst ? piece.extendStart : false,
      extendEnd: isFinal ? piece.extendEnd : false,
      extendStartMeters: isFirst ? undefined : CHUNK_SEAM_OVERLAP,
      extendEndMeters: isFinal ? undefined : CHUNK_SEAM_OVERLAP,
    });
    current = [endPoint];
  };

  for (let i = 1; i < piece.points.length; i++) {
    let a = piece.points[i - 1];
    const b = piece.points[i];
    let spanRemaining = Math.hypot(b.x - a.x, b.z - a.z);
    while (travelled + spanRemaining >= nextBoundary && nextBoundary < total - 10) {
      const intoSpan = nextBoundary - travelled;
      const t = spanRemaining > 0 ? intoSpan / spanRemaining : 0;
      const boundary: LocalPoint = {
        x: a.x + (b.x - a.x) * t,
        z: a.z + (b.z - a.z) * t,
      };
      finishChunk(boundary, false);
      travelled = nextBoundary;
      nextBoundary += CHUNK_LENGTH;
      a = boundary;
      spanRemaining = Math.hypot(b.x - a.x, b.z - a.z);
    }
    if (Math.hypot(b.x - current[current.length - 1].x, b.z - current[current.length - 1].z) > 1e-9) {
      current.push(b);
    }
    travelled += spanRemaining;
  }
  // Close the final chunk (its points are already accumulated).
  const isFirst = chunks.length === 0;
  chunks.push({
    points: current,
    extendStart: isFirst ? piece.extendStart : false,
    extendEnd: piece.extendEnd,
    extendStartMeters: isFirst ? undefined : CHUNK_SEAM_OVERLAP,
    extendEndMeters: undefined,
  });
  return chunks.filter((chunk) => chunk.points.length >= 2 && polylineLength(chunk.points) > 0.2);
}

/** Arc length along `line` of the projection of `point` (which lies on it). */
function arcOffsetOf(line: LocalPoint[], point: LocalPoint): number {
  let bestDistance = Infinity;
  let bestArc = 0;
  let arc = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lengthSq = dx * dx + dz * dz;
    const span = Math.sqrt(lengthSq);
    const t = lengthSq > 0
      ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.z - a.z) * dz) / lengthSq))
      : 0;
    const distance = Math.hypot(point.x - (a.x + t * dx), point.z - (a.z + t * dz));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestArc = arc + t * span;
    }
    arc += span;
  }
  return bestArc;
}

interface Candidate {
  data: RoadSegmentData;
  distance: number;
  /** Selection score: distance with a small class-priority bonus. */
  score: number;
  /** Cache identity: LOD + clipped geometry. Identical key => reuse slot. */
  key: string;
  geometryKey: string;
  hashFraction: number;
  level: number;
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

interface CachedGeometry {
  surface: RoadMeshData;
  markings: RoadMeshData;
  vertices: number;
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
  private readonly geometryCache = new Map<string, CachedGeometry>();
  private geometryCacheVertices = 0;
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
    if (source !== this.roadSource) {
      this.roadSource = source;
      this.lastRefreshAt = 0; // force a real refresh with the new source
    }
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

  /** Entries currently held in the generated-geometry LRU cache. */
  getCachedGeometryCount(): number {
    return this.geometryCache.size;
  }

  /**
   * Query the road network around the vehicle and update the 3D road
   * meshes: roads ahead appear, roads behind are released back to the pool.
   * `renderDistance` is clamped to the 500m requirement; the performance
   * monitor may pass less to hold frame rate.
   * Returns the road segments used for vehicle physics (snapping),
   * nearest first.
   */
  refresh(position: GeoPoint, renderDistance: number = ROAD_RENDER_DISTANCE): RoadPhysicsSegment[] {
    const started = performance.now();
    this.lastSegmentCount = 0;

    if (!Number.isFinite(position.lng) || !Number.isFinite(position.lat)) {
      this.hideAll();
      this.lastPhysics = [];
      this.lastRefreshDuration = performance.now() - started;
      return this.lastPhysics;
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
      // Cached geometry is in the old frame; it is worthless now.
      this.geometryCache.clear();
      this.geometryCacheVertices = 0;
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
    // (4 s) still picks up newly loaded tiles. The group offset above is
    // already updated, so roads stay glued to the world meanwhile.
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
    const physicsByKey = new Map<string, { segment: RoadPhysicsSegment; distance: number }>();

    for (const feature of features) {
      const props = feature.properties ?? {};
      const roadClass = String(props.class ?? '');
      if (!ROAD_CLASSES.includes(roadClass)) continue;
      // Tunnels are not surface roads; parking aisles/driveways are not
      // drivable streets. Neither should render as a slab or snap target.
      if (props.brunnel === 'tunnel') continue;
      const service = props.service ?? props.subclass;
      if (service === 'parking_aisle' || service === 'driveway') continue;
      const onewaySign = parseOneway(props.oneway);
      const oneway = onewaySign !== 0;
      const level = parseLevel(props.level);
      const geometry = feature.geometry as GeoJSON.Geometry | null | undefined;
      if (!geometry) continue;
      const rawLines: unknown[] =
        geometry.type === 'LineString'
          ? [(geometry as GeoJSON.LineString).coordinates]
          : geometry.type === 'MultiLineString'
            ? (geometry as GeoJSON.MultiLineString).coordinates
            : [];

      const width = roadWidthForClass(roadClass);
      // Ramps/links are single-lane carriageways; treating them as two
      // lanes would offset the car to a phantom right lane and paint a
      // divider down the middle of the ramp.
      const lanes = oneway && roadClass.endsWith('_link') ? 1 : lanesForWidth(width);

      for (const rawLine of rawLines) {
        for (const run of sanitizeLine(rawLine)) {
          // Normalize direction once: for oneway -1 the legal direction is
          // opposite the coordinate order. Reversing here makes physics
          // a->b legal, arrows point the right way, and dedupe canonical.
          const line = onewaySign === -1 ? [...run].reverse() : run;

          // querySourceFeatures returns the same feature once per tile it
          // touches. Dedupe on a hash of the full coordinate sequence.
          // Two-way lines dedupe direction-insensitively; one-way lines
          // only in the legal direction, so a genuine opposite carriageway
          // overlapping the same geometry is not thrown away.
          const quantized: number[] = [hashString(roadClass), oneway ? 1 : 0, level];
          for (const c of line) {
            quantized.push(Math.round(c[0] * 1e6), Math.round(c[1] * 1e6));
          }
          const forward = hashPair(quantized);
          let lineKey = `${forward[0]}:${forward[1]}`;
          if (!oneway) {
            const reversedValues: number[] = [quantized[0], quantized[1], quantized[2]];
            for (let i = quantized.length - 2; i >= 3; i -= 2) {
              reversedValues.push(quantized[i], quantized[i + 1]);
            }
            const reverse = hashPair(reversedValues);
            if (reverse[0] < forward[0] || (reverse[0] === forward[0] && reverse[1] < forward[1])) {
              lineKey = `${reverse[0]}:${reverse[1]}`;
            }
          }
          if (seenLines.has(lineKey)) continue;
          seenLines.add(lineKey);

          const localPoints = line.map((c) =>
            this.geometryConverter.toLocal({ lng: c[0], lat: c[1] }),
          );
          // Distance to the line itself, not just its vertices: a long
          // straight road can pass within range with both endpoints far away.
          const minDistance = polylineDistanceToPoint(localPoints, vehicleLocal);
          if (minDistance > MAX_PHYSICS_DISTANCE) continue;

          // Physics segments near the vehicle, deduplicated across tiles
          // and overlapping features, nearest kept.
          for (let i = 1; i < line.length; i++) {
            const distance = pointToSegmentDistance(
              vehicleLocal, localPoints[i - 1], localPoints[i],
            );
            if (distance > MAX_PHYSICS_DISTANCE) continue;
            const a = { lng: line[i - 1][0], lat: line[i - 1][1] };
            const b = { lng: line[i][0], lat: line[i][1] };
            if (metersBetween(a, b) <= 0.2) continue;
            const qa = `${Math.round(a.lng * 1e6)},${Math.round(a.lat * 1e6)}`;
            const qb = `${Math.round(b.lng * 1e6)},${Math.round(b.lat * 1e6)}`;
            const spanKey = oneway || qa <= qb
              ? `${qa}|${qb}|${oneway ? 1 : 0}`
              : `${qb}|${qa}|0`;
            const existing = physicsByKey.get(spanKey);
            if (!existing || distance < existing.distance) {
              physicsByKey.set(spanKey, {
                segment: { a, b, width, lanes, oneway },
                distance,
              });
            }
          }

          if (minDistance > radius) continue;

          // Quantize the clip center to a 25 m grid: boundary pieces then
          // keep a stable cache key between refreshes instead of
          // regenerating (and dash-crawling) every 500 ms.
          const clipCenter = {
            x: Math.round(vehicleLocal.x / 25) * 25,
            z: Math.round(vehicleLocal.z / 25) * 25,
          };
          const pieces = clipPolylineToCircle(localPoints, clipCenter, radius);
          for (const piece of pieces) {
            const arcOffset = arcOffsetOf(localPoints, piece.points[0]);
            for (const chunk of chunkPiece(piece, arcOffset)) {
              const coordinates = chunk.points.map((p) =>
                this.geometryConverter.toLngLatTuple(p),
              );
              const hashValues: number[] = [
                hashString(roadClass),
                Math.round(width * 10),
                lanes,
                oneway ? 1 : 0,
                level,
                chunk.extendStart ? 1 : 0,
                chunk.extendEnd ? 1 : 0,
                Math.round((chunk.extendStartMeters ?? 0) * 10),
                Math.round((chunk.extendEndMeters ?? 0) * 10),
              ];
              for (const p of chunk.points) {
                hashValues.push(Math.round(p.x * 20), Math.round(p.z * 20));
              }
              const [h1, h2] = hashPair(hashValues);
              const geometryKey = `${h1}:${h2}`;
              const distance = polylineDistanceToPoint(chunk.points, vehicleLocal);
              const lod = lodForDistance(distance, this.previousLod.get(geometryKey));
              candidates.push({
                data: {
                  id: geometryKey,
                  coordinates,
                  width,
                  lanes,
                  roadClass,
                  oneway,
                  extendStart: chunk.extendStart,
                  extendEnd: chunk.extendEnd,
                  extendStartMeters: chunk.extendStartMeters,
                  extendEndMeters: chunk.extendEndMeters,
                },
                distance,
                // Major roads stay visible a little farther out than minor
                // streets when slots are scarce; anything close always wins.
                score: distance - (CLASS_Y_RANK[roadClass] ?? 0) * 6,
                key: `${lod}|${geometryKey}`,
                geometryKey,
                hashFraction: (h1 % 1024) / 1024,
                level,
                localPoints: chunk.points,
              });
            }
          }
        }
      }
    }

    const physicsSegments = [...physicsByKey.values()]
      .sort((a, b) => a.distance - b.distance)
      .slice(0, MAX_PHYSICS_SEGMENTS)
      .map((entry) => entry.segment);
    this.lastSegmentCount = physicsSegments.length;

    candidates.sort((a, b) => {
      const aNear = a.distance < 90;
      const bNear = b.distance < 90;
      if (aNear !== bNear) return aNear ? -1 : 1;
      return aNear ? a.distance - b.distance : a.score - b.score;
    });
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
      const geometry = this.geometryFor(candidate, lod);
      slot.hasSurface = slot.surface.setData(geometry.surface);
      slot.hasMarkings = slot.markings.setData(geometry.markings);
      // Y separation: level (bridges above, underpasses below), then class
      // rank, then a per-segment hash fraction so even same-class crossings
      // never share a plane. Total same-level spread stays under 7mm, so
      // the step at seams is invisible and paint (15mm up) stays clear.
      const yOffset =
        candidate.level * 0.022 +
        (CLASS_Y_RANK[candidate.data.roadClass] ?? 0) * 0.0007 +
        candidate.hashFraction * 0.0006;
      for (const pooled of [slot.surface, slot.markings]) {
        pooled.mesh.position.y = yOffset;
        pooled.mesh.updateMatrix();
      }

      // Local bounding sphere for frustum culling. The radius padding
      // covers road width, miter/bevel spread and intersection extension.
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
      slot.radius =
        Math.hypot((maxX - minX) / 2, (maxZ - minZ) / 2) +
        candidate.data.width * 0.75 +
        2;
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

  /** Generated geometry for a candidate, through the bounded LRU cache. */
  private geometryFor(candidate: Candidate, lod: RoadLod): CachedGeometry {
    const cached = this.geometryCache.get(candidate.key);
    if (cached) {
      // Refresh recency.
      this.geometryCache.delete(candidate.key);
      this.geometryCache.set(candidate.key, cached);
      return cached;
    }
    const surface = this.generator.generateSurfaceData(candidate.data, lod);
    const markings = this.generator.generateMarkingData(candidate.data, lod);
    const entry: CachedGeometry = {
      surface,
      markings,
      vertices: surface.positions.length / 3 + markings.positions.length / 3,
    };
    this.geometryCache.set(candidate.key, entry);
    this.geometryCacheVertices += entry.vertices;
    while (
      this.geometryCache.size > GEOMETRY_CACHE_MAX_ENTRIES ||
      this.geometryCacheVertices > GEOMETRY_CACHE_MAX_VERTICES
    ) {
      const oldest = this.geometryCache.keys().next();
      if (oldest.done) break;
      const evicted = this.geometryCache.get(oldest.value)!;
      this.geometryCacheVertices -= evicted.vertices;
      this.geometryCache.delete(oldest.value);
    }
    return entry;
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
   * the camera frustum. The frustum is in render-local space, so slot
   * centers (geometry space) are shifted by the group offset.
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
    this.geometryCache.clear();
    this.geometryCacheVertices = 0;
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
