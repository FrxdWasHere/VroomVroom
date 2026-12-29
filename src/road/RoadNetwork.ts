/**
 * RoadNetwork - Data structures for the 3D road system.
 */

import type * as THREE from 'three';

export type Point = { lng: number; lat: number };

export interface RoadSegmentData {
  id: string;
  /** [lng, lat] pairs along the road centerline */
  coordinates: [number, number][];
  /** Road width in meters */
  width: number;
  /** Number of lanes */
  lanes: number;
  /** OpenMapTiles road class */
  roadClass: string;
  /**
   * Whether the generator may extend this end by half the road width so it
   * overlaps a connecting road at an intersection (Requirement 4.6).
   * Defaults to true; RoadManager sets false for ends it created by
   * clipping a longer line to the render radius, where there is no
   * junction and extension would just be a stub past the render distance.
   */
  extendStart?: boolean;
  extendEnd?: boolean;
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

/** Minimum width for a two-lane road (Requirement 4.2: at least 6 meters). */
export const MIN_ROAD_WIDTH = 6;

export function roadWidthForClass(roadClass: string): number {
  return Math.max(MIN_ROAD_WIDTH, ROAD_WIDTHS[roadClass] ?? 7);
}

export function lanesForWidth(width: number): number {
  if (!Number.isFinite(width)) return 2;
  return Math.max(2, Math.round(width / 3.5));
}

/**
 * Effective rendered width for a segment: never below the 6m two-lane
 * minimum (Requirement 4.2), even if caller/tile data says otherwise.
 */
export const MAX_ROAD_WIDTH = 50;

export function effectiveRoadWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return MIN_ROAD_WIDTH;
  return Math.min(MAX_ROAD_WIDTH, Math.max(MIN_ROAD_WIDTH, width));
}

/** Liang-Barsky segment vs axis-aligned rectangle intersection. */
function segmentIntersectsBounds(
  a: Point,
  b: Point,
  bounds: BoundingBox,
): boolean {
  const dx = b.lng - a.lng;
  const dy = b.lat - a.lat;
  let t0 = 0;
  let t1 = 1;
  const edges: [number, number][] = [
    [-dx, a.lng - bounds.minLng],
    [dx, bounds.maxLng - a.lng],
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

export class RoadNetwork {
  nodes = new Map<string, RoadNode>();
  segments = new Map<string, RoadSegment>();

  setSegments(segments: RoadSegment[]): void {
    this.segments.clear();
    this.nodes.clear();
    for (const segment of segments) {
      this.segments.set(segment.id, segment);
      if (!this.nodes.has(segment.nodeA)) {
        this.nodes.set(segment.nodeA, {
          id: segment.nodeA,
          position: segment.coordinates[0] ?? { lng: 0, lat: 0 },
          connections: [],
        });
      }
      if (!this.nodes.has(segment.nodeB)) {
        this.nodes.set(segment.nodeB, {
          id: segment.nodeB,
          position: segment.coordinates[segment.coordinates.length - 1] ?? { lng: 0, lat: 0 },
          connections: [],
        });
      }
      // Record adjacency both ways so intersections are traversable.
      const nodeA = this.nodes.get(segment.nodeA)!;
      const nodeB = this.nodes.get(segment.nodeB)!;
      if (segment.nodeA !== segment.nodeB) {
        if (!nodeA.connections.includes(segment.nodeB)) nodeA.connections.push(segment.nodeB);
        if (!nodeB.connections.includes(segment.nodeA)) nodeB.connections.push(segment.nodeA);
      }
    }
  }

  getSegmentsInBounds(bounds: BoundingBox): RoadSegment[] {
    const result: RoadSegment[] = [];
    for (const segment of this.segments.values()) {
      // A long segment can cross the bounds with no vertex inside them,
      // so test each sub-segment's bounding box against the bounds.
      let inBounds = false;
      for (let i = 0; i < segment.coordinates.length && !inBounds; i++) {
        const a = segment.coordinates[i];
        const b = segment.coordinates[Math.min(i + 1, segment.coordinates.length - 1)];
        inBounds = segmentIntersectsBounds(a, b, bounds);
      }
      if (inBounds) result.push(segment);
    }
    return result;
  }

  getNearestSegment(point: Point): RoadSegment | undefined {
    let best: RoadSegment | undefined;
    let bestDistance = Infinity;
    const latScale = 111_320 * Math.cos((point.lat * Math.PI) / 180);
    for (const segment of this.segments.values()) {
      // Distance to each sub-segment, not just to its vertices: the
      // nearest point on a long straight road is usually mid-span.
      for (let i = 0; i < segment.coordinates.length; i++) {
        const a = segment.coordinates[i];
        const b = segment.coordinates[Math.min(i + 1, segment.coordinates.length - 1)];
        const ax = (a.lng - point.lng) * latScale;
        const ay = (a.lat - point.lat) * 111_320;
        const dx = (b.lng - a.lng) * latScale;
        const dy = (b.lat - a.lat) * 111_320;
        const lengthSq = dx * dx + dy * dy;
        const t = lengthSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq)) : 0;
        const distance = Math.hypot(ax + t * dx, ay + t * dy);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = segment;
        }
      }
    }
    return best;
  }

  clear(): void {
    this.nodes.clear();
    this.segments.clear();
  }
}
