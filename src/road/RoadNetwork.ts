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
  return Math.max(2, Math.round(width / 3.5));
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
    }
  }

  getSegmentsInBounds(bounds: BoundingBox): RoadSegment[] {
    const result: RoadSegment[] = [];
    for (const segment of this.segments.values()) {
      const inBounds = segment.coordinates.some(
        (point) =>
          point.lng >= bounds.minLng &&
          point.lng <= bounds.maxLng &&
          point.lat >= bounds.minLat &&
          point.lat <= bounds.maxLat,
      );
      if (inBounds) result.push(segment);
    }
    return result;
  }

  getNearestSegment(point: Point): RoadSegment | undefined {
    let best: RoadSegment | undefined;
    let bestDistance = Infinity;
    const latScale = 111_320 * Math.cos((point.lat * Math.PI) / 180);
    for (const segment of this.segments.values()) {
      for (const coordinate of segment.coordinates) {
        const dx = (coordinate.lng - point.lng) * latScale;
        const dy = (coordinate.lat - point.lat) * 111_320;
        const distance = Math.hypot(dx, dy);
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
