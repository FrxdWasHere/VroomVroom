/**
 * RoadNetwork - Data structures and class/width rules for the 3D roads.
 *
 * This module is the shared vocabulary of the road slice: the geometry
 * generator consumes {@link RoadSegmentData}, the manager produces it from
 * vector-tile features, and {@link RoadNetwork} keeps an indexable graph of
 * segments/nodes for spatial queries (bounds, nearest road).
 */

import type * as THREE from 'three';
import { longitudeDelta } from '../utils/CoordinateConverter';

export type Point = { lng: number; lat: number };

export interface RoadSegmentData {
  id: string;
  /**
   * [lng, lat] pairs along the road centerline. For one-way roads the
   * coordinate order is the legal direction of travel (the manager reverses
   * `oneway: -1` tile features before building segment data), which is what
   * lets the generator paint direction arrows the right way round.
   */
  coordinates: [number, number][];
  /** Road width in meters */
  width: number;
  /** Number of lanes */
  lanes: number;
  /** OpenMapTiles road class */
  roadClass: string;
  /** One-way road; coordinate order is the legal direction of travel. */
  oneway?: boolean;
  /**
   * Whether the generator may extend this end by half the road width so it
   * overlaps a connecting road at an intersection. Defaults to true;
   * RoadManager sets false for ends it created by clipping a longer line to
   * the render radius or by chunking, where there is no junction and a
   * half-width extension would just be a stub. Ends that may extend are
   * treated as junctions by the marking painter too: paint stops short of
   * them instead of running through the junction box.
   */
  extendStart?: boolean;
  extendEnd?: boolean;
  /**
   * Explicit extension length in meters for this end, overriding the
   * half-width default implied by extendStart/extendEnd. The manager uses a
   * short overlap (under a meter) at chunk seams so a bend exactly on a seam
   * cannot open a wedge gap between chunks.
   */
  extendStartMeters?: number;
  extendEndMeters?: number;
}

export interface RoadNode {
  id: string;
  position: Point;
  connections: string[];
}

export interface RoadSegment {
  id: string;
  nodeA: string;
  nodeB: string;
  coordinates: Point[];
  width: number;
  lanes: number;
  roadClass: string;
  /** One-way road; coordinates run in the legal direction of travel. */
  oneway?: boolean;
  mesh?: THREE.Mesh;
  markings?: THREE.Mesh | THREE.LineSegments;
}

export interface BoundingBox {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export const ROAD_CLASSES = [
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'minor',
  'service',
  'street',
  'street_limited',
  'motorway_link',
  'trunk_link',
  'primary_link',
  'secondary_link',
  'tertiary_link',
];

const ROAD_WIDTHS: Record<string, number> = {
  motorway: 15,
  trunk: 13,
  primary: 11,
  secondary: 9.5,
  tertiary: 8.5,
  minor: 7,
  street: 7,
  street_limited: 6.5,
  service: 6,
  motorway_link: 8,
  trunk_link: 8,
  primary_link: 8,
  secondary_link: 7.5,
  tertiary_link: 7,
};

/** Minimum width for a two-lane road (at least 6 meters). */
export const MIN_ROAD_WIDTH = 6;
/** Widest slab we will ever build, however wide the source data claims. */
export const MAX_ROAD_WIDTH = 50;

export function roadWidthForClass(roadClass: string): number {
  const key = typeof roadClass === 'string' ? roadClass.trim().toLowerCase() : '';
  return Math.max(MIN_ROAD_WIDTH, ROAD_WIDTHS[key] ?? 7);
}

export function lanesForWidth(width: number): number {
  if (!Number.isFinite(width)) return 2;
  return Math.max(2, Math.round(width / 3.5));
}

/**
 * Effective rendered width for a segment: never below the 6m two-lane
 * minimum and never absurdly wide, even if caller/tile data says otherwise.
 */
export function effectiveRoadWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return MIN_ROAD_WIDTH;
  return Math.min(MAX_ROAD_WIDTH, Math.max(MIN_ROAD_WIDTH, width));
}

const METERS_PER_DEGREE_LAT = 111_320;

/** Liang-Barsky segment vs axis-aligned rectangle intersection. */
function segmentIntersectsBounds(
  a: Point,
  b: Point,
  bounds: BoundingBox,
): boolean {
  // Shift the segment next to the bounds center so a road crossing the
  // antimeridian (179.9 -> -179.9) is tested as the short hop it is, not as
  // a line spanning the whole map. `b` is shifted relative to `a` to keep
  // the span continuous.
  const centerLng = (bounds.minLng + bounds.maxLng) / 2;
  const ax = centerLng + longitudeDelta(centerLng, a.lng);
  const bx = ax + longitudeDelta(a.lng, b.lng);
  const dx = bx - ax;
  const dy = b.lat - a.lat;
  let t0 = 0;
  let t1 = 1;
  const edges: [number, number][] = [
    [-dx, ax - bounds.minLng],
    [dx, bounds.maxLng - ax],
    [-dy, a.lat - bounds.minLat],
    [dy, bounds.maxLat - a.lat],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
      if (t0 > t1) return false;
    }
  }
  return true;
}

interface SegmentBounds {
  segment: RoadSegment;
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
  /** True when the raw lng span wraps the antimeridian; skip AABB pruning. */
  wraps: boolean;
}

/**
 * A queryable set of road segments plus the node graph implied by their
 * endpoints. Replace the contents through {@link RoadNetwork.setSegments};
 * the spatial index is rebuilt lazily whenever the segment count changes.
 */
export class RoadNetwork {
  nodes = new Map<string, RoadNode>();
  segments = new Map<string, RoadSegment>();

  private boundsCache: SegmentBounds[] | null = null;
  private boundsCacheSize = -1;

  setSegments(segments: RoadSegment[]): void {
    // Last segment with a given id wins, and the node graph is built from
    // the survivors only, so a replaced segment cannot leave stale
    // connections behind.
    this.segments.clear();
    for (const segment of segments) this.segments.set(segment.id, segment);

    this.nodes.clear();
    const connections = new Map<string, Set<string>>();
    const ensureNode = (id: string, position: Point): void => {
      if (!this.nodes.has(id)) {
        this.nodes.set(id, { id, position: { ...position }, connections: [] });
        connections.set(id, new Set());
      }
    };
    for (const segment of this.segments.values()) {
      ensureNode(segment.nodeA, segment.coordinates[0] ?? { lng: 0, lat: 0 });
      ensureNode(
        segment.nodeB,
        segment.coordinates[segment.coordinates.length - 1] ?? { lng: 0, lat: 0 },
      );
      // Record adjacency both ways so intersections are traversable.
      if (segment.nodeA !== segment.nodeB) {
        connections.get(segment.nodeA)!.add(segment.nodeB);
        connections.get(segment.nodeB)!.add(segment.nodeA);
      }
    }
    for (const [id, linked] of connections) {
      this.nodes.get(id)!.connections = [...linked];
    }
    this.boundsCache = null;
  }

  private segmentBounds(): SegmentBounds[] {
    if (this.boundsCache && this.boundsCacheSize === this.segments.size) {
      return this.boundsCache;
    }
    const cache: SegmentBounds[] = [];
    for (const segment of this.segments.values()) {
      let minLng = Infinity;
      let maxLng = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (const point of segment.coordinates) {
        if (point.lng < minLng) minLng = point.lng;
        if (point.lng > maxLng) maxLng = point.lng;
        if (point.lat < minLat) minLat = point.lat;
        if (point.lat > maxLat) maxLat = point.lat;
      }
      cache.push({
        segment,
        minLng,
        maxLng,
        minLat,
        maxLat,
        wraps: maxLng - minLng > 180,
      });
    }
    this.boundsCache = cache;
    this.boundsCacheSize = this.segments.size;
    return cache;
  }

  getSegmentsInBounds(bounds: BoundingBox): RoadSegment[] {
    // A bounds box with minLng > maxLng crosses the antimeridian; test both
    // halves.
    const boxes: BoundingBox[] =
      bounds.minLng <= bounds.maxLng
        ? [bounds]
        : [
            { ...bounds, maxLng: 180 },
            { ...bounds, minLng: -180 },
          ];
    const result: RoadSegment[] = [];
    for (const entry of this.segmentBounds()) {
      const { segment } = entry;
      if (segment.coordinates.length === 0) continue;
      // Cheap AABB rejection first; the exact test below still runs for
      // anything that survives, because a long segment can cross the bounds
      // with no vertex inside them.
      const aabbHit =
        entry.wraps ||
        boxes.some(
          (box) =>
            entry.maxLng >= box.minLng &&
            entry.minLng <= box.maxLng &&
            entry.maxLat >= box.minLat &&
            entry.minLat <= box.maxLat,
        );
      if (!aabbHit) continue;
      let inBounds = false;
      for (let i = 0; i < segment.coordinates.length && !inBounds; i++) {
        const a = segment.coordinates[i];
        const b = segment.coordinates[Math.min(i + 1, segment.coordinates.length - 1)];
        inBounds = boxes.some((box) => segmentIntersectsBounds(a, b, box));
      }
      if (inBounds) result.push(segment);
    }
    return result;
  }

  getNearestSegment(point: Point): RoadSegment | undefined {
    const entries = this.segmentBounds();
    if (entries.length === 0) return undefined;
    // Longitude degrees shrink toward the poles; clamp so the scale stays
    // usable for a query near a pole instead of collapsing to zero.
    const cosLat = Math.max(0.01, Math.cos((point.lat * Math.PI) / 180));
    const lngScale = METERS_PER_DEGREE_LAT * cosLat;

    const exactDistance = (segment: RoadSegment): number => {
      // Distance to each sub-segment, not just to its vertices: the nearest
      // point on a long straight road is usually mid-span. Longitudes are
      // measured relative to the query point, wrapped across the
      // antimeridian.
      let best = Infinity;
      for (let i = 0; i < segment.coordinates.length; i++) {
        const a = segment.coordinates[i];
        const b = segment.coordinates[Math.min(i + 1, segment.coordinates.length - 1)];
        const ax = longitudeDelta(point.lng, a.lng) * lngScale;
        const ay = (a.lat - point.lat) * METERS_PER_DEGREE_LAT;
        const dx = longitudeDelta(a.lng, b.lng) * lngScale;
        const dy = (b.lat - a.lat) * METERS_PER_DEGREE_LAT;
        const lengthSq = dx * dx + dy * dy;
        const t = lengthSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq)) : 0;
        const distance = Math.hypot(ax + t * dx, ay + t * dy);
        if (distance < best) best = distance;
      }
      return best;
    };

    // Lower-bound distance from the query point to each segment's AABB.
    // Exact-check the most promising segment first, then only segments whose
    // lower bound can still beat the incumbent.
    const lowerBounds = entries.map((entry) => {
      if (entry.wraps || !Number.isFinite(entry.minLng)) return 0;
      const minX = longitudeDelta(point.lng, entry.minLng) * lngScale;
      const maxX = longitudeDelta(point.lng, entry.maxLng) * lngScale;
      const loX = Math.min(minX, maxX);
      const hiX = Math.max(minX, maxX);
      const dx = loX > 0 ? loX : hiX < 0 ? -hiX : 0;
      const minY = (entry.minLat - point.lat) * METERS_PER_DEGREE_LAT;
      const maxY = (entry.maxLat - point.lat) * METERS_PER_DEGREE_LAT;
      const dy = minY > 0 ? minY : maxY < 0 ? -maxY : 0;
      return Math.hypot(dx, dy);
    });

    let seedIndex = 0;
    for (let i = 1; i < entries.length; i++) {
      if (lowerBounds[i] < lowerBounds[seedIndex]) seedIndex = i;
    }
    let best = entries[seedIndex].segment;
    let bestDistance = exactDistance(best);
    for (let i = 0; i < entries.length; i++) {
      if (i === seedIndex || lowerBounds[i] >= bestDistance) continue;
      const distance = exactDistance(entries[i].segment);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = entries[i].segment;
      }
    }
    return best;
  }

  clear(): void {
    this.nodes.clear();
    this.segments.clear();
    this.boundsCache = null;
    this.boundsCacheSize = -1;
  }
}
