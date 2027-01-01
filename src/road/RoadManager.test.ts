/**
 * RoadManager tests: tile queries, clipping/chunking, pooling + geometry
 * cache, LOD, frustum culling, one-way handling, physics segment hygiene,
 * and junction Y-separation (no z-fighting).
 */

import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  RoadManager,
  lodForDistance,
  pointToSegmentDistance,
  clipPolylineToCircle,
  ROAD_RENDER_DISTANCE,
  MAX_ROAD_SLOTS,
} from './RoadManager';
import { CoordinateConverter, type GeoPoint, type LocalPoint } from '../utils/CoordinateConverter';

const ORIGIN: GeoPoint = { lng: -73.9857, lat: 40.7484 };
const converter = new CoordinateConverter(ORIGIN);

function feature(
  points: LocalPoint[],
  roadClass = 'street',
  properties: Record<string, unknown> = {},
) {
  return {
    id: Math.random(),
    properties: { class: roadClass, ...properties },
    geometry: {
      type: 'LineString',
      coordinates: points.map((p) => converter.toLngLatTuple(p)),
    },
  };
}

function fakeMap(features: unknown[], sourceType = 'vector') {
  const state = { features, source: { type: sourceType } as unknown, queries: [] as unknown[] };
  const map = {
    getSource: () => state.source,
    querySourceFeatures: (...args: unknown[]) => {
      state.queries.push(args);
      return state.features;
    },
  };
  return { map: map as never, state };
}

function managerWith(features: unknown[], sourceType = 'vector') {
  const { map, state } = fakeMap(features, sourceType);
  const manager = new RoadManager(map);
  manager.setRoadSource('openmaptiles');
  return { manager, state };
}

function meshes(manager: RoadManager): THREE.Mesh[] {
  return manager.getGroup().children as THREE.Mesh[];
}

/** Surface meshes are the even-indexed slot children (surface, markings). */
function surfaceMeshes(manager: RoadManager): THREE.Mesh[] {
  return meshes(manager).filter((_, i) => i % 2 === 0);
}
function markingMeshes(manager: RoadManager): THREE.Mesh[] {
  return meshes(manager).filter((_, i) => i % 2 === 1);
}

function meshCenterX(mesh: THREE.Mesh): number {
  const position = mesh.geometry.getAttribute('position');
  const count = mesh.geometry.drawRange.count;
  let sum = 0;
  for (let i = 0; i < count; i++) sum += position.getX(i);
  return count ? sum / count : 0;
}

describe('lodForDistance', () => {
  it('uses the design bands: full <50m, medium 50-200m, far beyond', () => {
    expect(lodForDistance(0)).toBe('full');
    expect(lodForDistance(49)).toBe('full');
    expect(lodForDistance(50)).toBe('medium');
    expect(lodForDistance(199)).toBe('medium');
    expect(lodForDistance(200)).toBe('far');
    expect(lodForDistance(500)).toBe('far');
    expect(lodForDistance(NaN)).toBe('far');
  });

  it('hysteresis prevents detail flipping at band edges', () => {
    expect(lodForDistance(55, 'full')).toBe('full');
    expect(lodForDistance(65, 'full')).toBe('medium');
    expect(lodForDistance(45, 'medium')).toBe('medium');
    expect(lodForDistance(35, 'medium')).toBe('full');
    expect(lodForDistance(195, 'far')).toBe('far');
    expect(lodForDistance(185, 'far')).toBe('medium');
  });
});

describe('pointToSegmentDistance / clipPolylineToCircle', () => {
  it('measures to the middle of a span, not just vertices', () => {
    expect(
      pointToSegmentDistance({ x: 0, z: 30 }, { x: -1000, z: 0 }, { x: 1000, z: 0 }),
    ).toBeCloseTo(30, 5);
  });

  it('clips a through-line to the circle with non-extending clipped ends', () => {
    const pieces = clipPolylineToCircle(
      [{ x: -2000, z: 0 }, { x: 2000, z: 0 }],
      { x: 0, z: 0 },
      500,
    );
    expect(pieces).toHaveLength(1);
    expect(pieces[0].points[0].x).toBeCloseTo(-500, 5);
    expect(pieces[0].points[pieces[0].points.length - 1].x).toBeCloseTo(500, 5);
    expect(pieces[0].extendStart).toBe(false);
    expect(pieces[0].extendEnd).toBe(false);
  });

  it('keeps original ends extendable and splits re-entering lines', () => {
    const inside = clipPolylineToCircle(
      [{ x: 0, z: 0 }, { x: 100, z: 0 }],
      { x: 0, z: 0 },
      500,
    );
    expect(inside[0].extendStart).toBe(true);
    expect(inside[0].extendEnd).toBe(true);

    const reentering = clipPolylineToCircle(
      [{ x: -100, z: 0 }, { x: 0, z: 900 }, { x: 100, z: 0 }],
      { x: 0, z: 0 },
      500,
    );
    expect(reentering.length).toBe(2);
    expect(clipPolylineToCircle([{ x: 0, z: 0 }], { x: 0, z: 0 }, 500)).toHaveLength(0);
    expect(clipPolylineToCircle(
      [{ x: 0, z: 0 }, { x: 10, z: 0 }], { x: 0, z: 0 }, 0,
    )).toHaveLength(0);
  });
});

describe('RoadManager.refresh basics', () => {
  it('generates roads within 500m and excludes roads beyond it', () => {
    const near = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const far = feature([{ x: 600, z: -50 }, { x: 600, z: 50 }]);
    const { manager } = managerWith([near, far]);
    const physics = manager.refresh(ORIGIN, ROAD_RENDER_DISTANCE);
    expect(manager.getActiveSegmentCount()).toBe(1);
    expect(physics.length).toBeGreaterThan(0);
  });

  it('clamps render distance to 500m and defaults on invalid input', () => {
    const at600 = feature([{ x: 600, z: -50 }, { x: 600, z: 50 }]);
    const { manager } = managerWith([at600]);
    manager.refresh(ORIGIN, 5000);
    expect(manager.getActiveSegmentCount()).toBe(0);
    manager.refresh(ORIGIN, NaN);
    expect(manager.getActiveSegmentCount()).toBe(0);

    const at400 = feature([{ x: 400, z: -50 }, { x: 400, z: 50 }]);
    const second = managerWith([at400]);
    second.manager.refresh(ORIGIN, NaN);
    expect(second.manager.getActiveSegmentCount()).toBe(1);
  });

  it('radius 0 renders nothing but still returns physics', () => {
    const road = feature([{ x: 10, z: -50 }, { x: 10, z: 50 }]);
    const { manager } = managerWith([road]);
    const physics = manager.refresh(ORIGIN, 0);
    expect(manager.getActiveSegmentCount()).toBe(0);
    expect(physics.length).toBeGreaterThan(0);
  });

  it('invalid position hides roads and returns no physics', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    const physics = manager.refresh({ lng: NaN, lat: NaN }, 500);
    expect(manager.getActiveSegmentCount()).toBe(0);
    expect(physics).toHaveLength(0);
  });

  it('chunks a long through-road, clipped to the render radius, LOD per chunk', () => {
    const through = feature([{ x: -2000, z: 30 }, { x: 2000, z: 30 }], 'street');
    const { manager } = managerWith([through]);
    manager.refresh(ORIGIN, 500);
    // 1000m of clipped road in ~150m chunks, not one full-detail slab.
    expect(manager.getActiveSegmentCount()).toBeGreaterThanOrEqual(5);
    expect(manager.getActiveSegmentCount()).toBeLessThanOrEqual(9);
    for (const surface of surfaceMeshes(manager)) {
      const position = surface.geometry.getAttribute('position');
      for (let i = 0; i < surface.geometry.drawRange.count; i++) {
        expect(Math.hypot(position.getX(i), position.getZ(i))).toBeLessThan(530);
      }
    }
    // Nearest chunk gets full markings; farthest chunk only the far stripe.
    const markingCounts = markingMeshes(manager)
      .map((m) => m.geometry.drawRange.count)
      .filter((count) => count > 0);
    expect(Math.max(...markingCounts)).toBeGreaterThan(60);
    expect(Math.min(...markingCounts)).toBeLessThanOrEqual(12);
  });

  it('dedupes tile duplicates (including reversed) but keeps distinct lines', () => {
    const line = [{ x: 0, z: -50 }, { x: 10, z: 0 }, { x: 0, z: 50 }];
    const duplicate = feature(line);
    const reversedDuplicate = feature([...line].reverse());
    const distinct = feature([{ x: 0, z: -50 }, { x: -30, z: 0 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([duplicate, reversedDuplicate, distinct]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(2);
  });

  it('keeps opposite one-way carriageways on identical geometry', () => {
    const east = feature([{ x: -50, z: 0 }, { x: 50, z: 0 }], 'primary', { oneway: 1 });
    const west = feature([{ x: 50, z: 0 }, { x: -50, z: 0 }], 'primary', { oneway: 1 });
    const { manager } = managerWith([east, west]);
    const physics = manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(2);
    expect(physics).toHaveLength(2);
    expect(physics.every((p) => p.oneway)).toBe(true);
    // Legal directions are opposite.
    const directions = physics.map((p) => Math.sign(p.b.lng - p.a.lng));
    expect(directions).toContain(1);
    expect(directions).toContain(-1);
  });

  it('ignores non-road classes, tunnels, parking aisles and driveways', () => {
    const features = [
      feature([{ x: 0, z: -50 }, { x: 0, z: 50 }], 'path'),
      feature([{ x: 20, z: -50 }, { x: 20, z: 50 }], 'street', { brunnel: 'tunnel' }),
      feature([{ x: 40, z: -50 }, { x: 40, z: 50 }], 'service', { service: 'parking_aisle' }),
      feature([{ x: 60, z: -50 }, { x: 60, z: 50 }], 'service', { subclass: 'driveway' }),
      feature([{ x: 80, z: -50 }, { x: 80, z: 50 }], 'service'),
    ];
    const { manager } = managerWith(features);
    const physics = manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    expect(physics).toHaveLength(1);
  });

  it('salvages valid runs from a line with a corrupt vertex', () => {
    const coords = [
      converter.toLngLatTuple({ x: -80, z: 0 }),
      converter.toLngLatTuple({ x: -40, z: 0 }),
      [NaN, NaN],
      converter.toLngLatTuple({ x: 40, z: 0 }),
      converter.toLngLatTuple({ x: 80, z: 0 }),
    ];
    const broken = {
      id: 'x',
      properties: { class: 'street' },
      geometry: { type: 'LineString', coordinates: coords },
    };
    const { manager } = managerWith([broken]);
    const physics = manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(2);
    expect(physics).toHaveLength(2);
  });

  it('handles MultiLineString features', () => {
    const multi = {
      id: 'm',
      properties: { class: 'minor' },
      geometry: {
        type: 'MultiLineString',
        coordinates: [
          [converter.toLngLatTuple({ x: -50, z: -20 }), converter.toLngLatTuple({ x: 50, z: -20 })],
          [converter.toLngLatTuple({ x: -50, z: 20 }), converter.toLngLatTuple({ x: 50, z: 20 })],
        ],
      },
    };
    const { manager } = managerWith([multi]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(2);
  });

  it('queries the transportation source-layer, and GeoJSON sources without one', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const vector = managerWith([road]);
    vector.manager.refresh(ORIGIN, 500);
    expect(vector.state.queries[0]).toEqual([
      'openmaptiles',
      { sourceLayer: 'transportation' },
    ]);

    const geojson = managerWith([road], 'geojson');
    geojson.manager.refresh(ORIGIN, 500);
    expect(geojson.state.queries[0]).toEqual(['openmaptiles']);
    expect(geojson.manager.getActiveSegmentCount()).toBe(1);
  });

  it('keeps the last good roads when the source transiently goes missing', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager, state } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    state.source = undefined;
    const physics = manager.refresh(converter.toLngLat({ x: 30, z: 0 }), 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    expect(physics.length).toBeGreaterThan(0);
  });
});

describe('RoadManager one-way and physics segments', () => {
  it('oneway -1 flips physics direction to the legal direction', () => {
    // Coordinates run east, but legal travel is west.
    const road = feature([{ x: -50, z: 0 }, { x: 50, z: 0 }], 'primary', { oneway: -1 });
    const { manager } = managerWith([road]);
    const physics = manager.refresh(ORIGIN, 500);
    expect(physics).toHaveLength(1);
    expect(physics[0].oneway).toBe(true);
    expect(physics[0].a.lng).toBeGreaterThan(physics[0].b.lng);
  });

  it('parses string/boolean oneway values from GeoJSON sources', () => {
    const a = feature([{ x: -50, z: -20 }, { x: 50, z: -20 }], 'street', { oneway: '1' });
    const b = feature([{ x: -50, z: 20 }, { x: 50, z: 20 }], 'street', { oneway: true });
    const c = feature([{ x: -50, z: 60 }, { x: 50, z: 60 }], 'street', { oneway: 0 });
    const { manager } = managerWith([a, b, c], 'geojson');
    const physics = manager.refresh(ORIGIN, 500);
    expect(physics.filter((p) => p.oneway)).toHaveLength(2);
    expect(physics.filter((p) => !p.oneway)).toHaveLength(1);
  });

  it('one-way links are single-lane for physics and paint', () => {
    const ramp = feature(
      [{ x: -60, z: 0 }, { x: 60, z: 0 }],
      'motorway_link',
      { oneway: 1 },
    );
    const { manager } = managerWith([ramp]);
    const physics = manager.refresh(ORIGIN, 500);
    expect(physics[0].lanes).toBe(1);
    expect(physics[0].width).toBe(8);
  });

  it('physics is deduplicated, nearest-first and capped', () => {
    const features: unknown[] = [];
    for (let i = 0; i < 1000; i++) {
      const x = 20 + i; // spans at increasing distance east
      features.push(feature([{ x, z: -5 }, { x, z: 5 }], 'minor'));
      features.push(feature([{ x, z: -5 }, { x, z: 5 }], 'minor')); // tile duplicate
    }
    const { manager } = managerWith(features);
    const physics = manager.refresh(ORIGIN, 10);
    expect(physics.length).toBeLessThanOrEqual(900);
    expect(physics.length).toBeGreaterThan(100);
    // Nearest first: first segment is the closest one (x=20).
    const first = converter.toLocal(physics[0].a);
    expect(Math.abs(first.x - 20)).toBeLessThan(2);
    const last = converter.toLocal(physics[physics.length - 1].a);
    expect(last.x).toBeGreaterThan(first.x);
  });
});

describe('RoadManager pooling, caching and dynamic update', () => {
  it('reuses pooled geometry for unchanged segments across refreshes', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    const surface = surfaceMeshes(manager)[0];
    const attribute = surface.geometry.getAttribute('position');
    const pooled = manager.getPooledSlotCount();

    manager.refresh(ORIGIN, 500);
    expect(surfaceMeshes(manager)[0]).toBe(surface);
    expect(surface.geometry.getAttribute('position')).toBe(attribute);
    expect(manager.getPooledSlotCount()).toBe(pooled);
    expect(manager.getRefreshCount()).toBe(1); // stationary refresh from cache
  });

  it('offsets the group instead of regenerating when the vehicle moves a little', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    const attribute = surfaceMeshes(manager)[0].geometry.getAttribute('position');

    const movedEast = converter.toLngLat({ x: 10, z: 0 });
    manager.refresh(movedEast, 500);
    expect(surfaceMeshes(manager)[0].geometry.getAttribute('position')).toBe(attribute);
    expect(manager.getGroup().position.x).toBeCloseTo(-10, 0);
    expect(manager.getOrigin()).toEqual(movedEast);
    const local = manager.toLocal(movedEast);
    expect(Math.hypot(local.x, local.z)).toBeLessThan(0.01);
  });

  it('releases roads left behind and reuses their slots for roads ahead', () => {
    const west = feature([{ x: -20, z: -50 }, { x: -20, z: 50 }]);
    const east = feature([{ x: 1020, z: -50 }, { x: 1020, z: 50 }]);
    const { manager } = managerWith([west, east]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    const pooledAfterFirst = manager.getPooledSlotCount();

    const moved = converter.toLngLat({ x: 1000, z: 0 });
    manager.refresh(moved, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    expect(manager.getPooledSlotCount()).toBe(pooledAfterFirst);
    const surface = surfaceMeshes(manager).find((mesh) => mesh.visible)!;
    const renderCenterX = meshCenterX(surface) + manager.getGroup().position.x;
    expect(renderCenterX).toBeGreaterThan(0);
    expect(renderCenterX).toBeLessThan(100);
  });

  it('pool stays bounded under complete churn', () => {
    const first = Array.from({ length: MAX_ROAD_SLOTS }, (_, i) =>
      feature([{ x: i * 3, z: -20 }, { x: i * 3, z: 20 }], 'minor'),
    );
    const { manager, state } = managerWith(first);
    manager.refresh(ORIGIN, 500);
    expect(manager.getPooledSlotCount()).toBe(MAX_ROAD_SLOTS);
    state.features = Array.from({ length: MAX_ROAD_SLOTS }, (_, i) =>
      feature([{ x: i * 3 + 1, z: -20 }, { x: i * 3 + 1, z: 20 }], 'minor'),
    );
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(MAX_ROAD_SLOTS);
    expect(manager.getPooledSlotCount()).toBe(MAX_ROAD_SLOTS);
  });

  it('caps active slots at MAX_ROAD_SLOTS', () => {
    const features = Array.from({ length: MAX_ROAD_SLOTS + 40 }, (_, i) =>
      feature([{ x: i * 3, z: -20 }, { x: i * 3, z: 20 }], 'minor'),
    );
    const { manager } = managerWith(features);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(MAX_ROAD_SLOTS);
  });

  it('keeps a major road over minor streets when slots are scarce', () => {
    const features: unknown[] = [];
    for (let i = 0; i < MAX_ROAD_SLOTS; i++) {
      const x = 150 + i; // minor streets 150..299m east
      features.push(feature([{ x, z: -20 }, { x, z: 20 }], 'minor'));
    }
    features.push(feature([{ x: 320, z: -20 }, { x: 320, z: 20 }], 'motorway'));
    const { manager } = managerWith(features);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(MAX_ROAD_SLOTS);
    let maxX = -Infinity;
    for (const surface of surfaceMeshes(manager)) {
      const position = surface.geometry.getAttribute('position');
      for (let i = 0; i < surface.geometry.drawRange.count; i++) {
        maxX = Math.max(maxX, position.getX(i));
      }
    }
    // Motorway slab reaches x ~327.5; the farthest minor only ~302.5.
    expect(maxX).toBeGreaterThan(310);
  });

  it('geometry cache is bounded under churn', () => {
    const { manager, state } = managerWith([]);
    for (let round = 0; round < 4; round++) {
      state.features = Array.from({ length: MAX_ROAD_SLOTS }, (_, i) =>
        feature(
          [{ x: i * 3 + round * 0.7, z: -20 }, { x: i * 3 + round * 0.7, z: 20 }],
          'minor',
        ),
      );
      // Move a little each round so the stationary cache does not mask it.
      manager.refresh(converter.toLngLat({ x: round * 3, z: 0 }), 500);
      expect(manager.getCachedGeometryCount()).toBeLessThanOrEqual(240);
    }
    expect(manager.getCachedGeometryCount()).toBeGreaterThan(0);
  });
});

describe('RoadManager LOD, culling, z-separation', () => {
  it('near roads get full markings, far roads only the center stripe', () => {
    const near = feature([{ x: 30, z: -50 }, { x: 30, z: 50 }]);
    const far = feature([{ x: 300, z: -50 }, { x: 300, z: 50 }]);
    const { manager } = managerWith([far, near]);
    manager.refresh(ORIGIN, 500);
    const counts = markingMeshes(manager).map((m) => m.geometry.drawRange.count);
    expect(Math.max(...counts)).toBeGreaterThan(30);
    expect(Math.min(...counts.filter((c) => c > 0))).toBeLessThanOrEqual(6);
  });

  it('same-class crossing roads get distinct Y offsets (no z-fighting)', () => {
    const eastWest = feature([{ x: -60, z: 0 }, { x: 60, z: 0 }], 'street');
    const northSouth = feature([{ x: 0, z: -60 }, { x: 0, z: 60 }], 'street');
    const { manager } = managerWith([eastWest, northSouth]);
    manager.refresh(ORIGIN, 500);
    const ys = surfaceMeshes(manager)
      .filter((m) => m.geometry.drawRange.count > 0)
      .map((m) => m.position.y);
    expect(ys).toHaveLength(2);
    expect(ys[0]).not.toBe(ys[1]);
    for (const y of ys) {
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(0.01); // invisible step, clear of paint height
    }
    // Markings ride at the same offset as their slab.
    const markingYs = markingMeshes(manager)
      .filter((m) => m.geometry.drawRange.count > 0)
      .map((m) => m.position.y)
      .sort();
    expect(markingYs).toEqual([...ys].sort());
  });

  it('bridges (level >= 1) render above the road they cross', () => {
    const ground = feature([{ x: -60, z: 0 }, { x: 60, z: 0 }], 'street');
    const bridge = feature([{ x: 0, z: -60 }, { x: 0, z: 60 }], 'street', {
      brunnel: 'bridge',
      level: 1,
    });
    const { manager } = managerWith([ground, bridge]);
    manager.refresh(ORIGIN, 500);
    const ys = surfaceMeshes(manager)
      .filter((m) => m.geometry.drawRange.count > 0)
      .map((m) => m.position.y);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(0.015);
  });

  it('cull() hides segments outside the frustum only', () => {
    const east = feature([{ x: 100, z: -20 }, { x: 100, z: 20 }]);
    const west = feature([{ x: -100, z: -20 }, { x: -100, z: 20 }]);
    const { manager } = managerWith([east, west]);
    manager.refresh(ORIGIN, 500);
    const permissive = () => new THREE.Plane(new THREE.Vector3(0, 1, 0), 1000);
    const frustum = new THREE.Frustum(
      new THREE.Plane(new THREE.Vector3(1, 0, 0), 0),
      permissive(), permissive(), permissive(), permissive(), permissive(),
    );
    manager.cull(frustum);
    for (const mesh of meshes(manager)) {
      if (mesh.geometry.drawRange.count === 0) continue;
      if (meshCenterX(mesh) > 0) expect(mesh.visible).toBe(true);
      else expect(mesh.visible).toBe(false);
    }
    const open = new THREE.Frustum(
      permissive(), permissive(), permissive(), permissive(), permissive(), permissive(),
    );
    manager.cull(open);
    expect(
      meshes(manager)
        .filter((mesh) => mesh.geometry.drawRange.count > 0)
        .every((mesh) => mesh.visible),
    ).toBe(true);
  });

  it('dispose releases pooled meshes, materials and cache', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getGroup().children.length).toBeGreaterThan(0);
    expect(manager.getCachedGeometryCount()).toBeGreaterThan(0);
    manager.dispose();
    expect(manager.getGroup().children).toHaveLength(0);
    expect(manager.getActiveSegmentCount()).toBe(0);
    expect(manager.getPooledSlotCount()).toBe(0);
    expect(manager.getCachedGeometryCount()).toBe(0);
  });
});
