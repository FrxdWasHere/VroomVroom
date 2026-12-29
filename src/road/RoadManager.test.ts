/**
 * RoadManager Tests - vector tile queries (3.7), pooling/cache (3.5),
 * frustum culling (3.8), 500m generation (4.1), dynamic updates (4.8),
 * LOD selection (6.1).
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
  id: string | number = Math.random(),
) {
  return {
    id,
    properties: { class: roadClass },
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

function visibleMeshes(manager: RoadManager): THREE.Mesh[] {
  return manager.getGroup().children as THREE.Mesh[];
}

function meshCenterX(mesh: THREE.Mesh): number {
  const position = mesh.geometry.getAttribute('position');
  const count = mesh.geometry.drawRange.count;
  let sum = 0;
  for (let i = 0; i < count; i++) sum += position.getX(i);
  return count ? sum / count : 0;
}

describe('lodForDistance (task 6.1)', () => {
  it('uses the design bands: full <50m, medium 50-200m, far beyond', () => {
    expect(lodForDistance(0)).toBe('full');
    expect(lodForDistance(49)).toBe('full');
    expect(lodForDistance(50)).toBe('medium');
    expect(lodForDistance(199)).toBe('medium');
    expect(lodForDistance(200)).toBe('far');
    expect(lodForDistance(500)).toBe('far');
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
      [
        { x: -100, z: 0 },
        { x: 0, z: 900 },
        { x: 100, z: 0 },
      ],
      { x: 0, z: 0 },
      500,
    );
    expect(reentering.length).toBe(2);
  });
});

describe('RoadManager.refresh (Requirements 4.1, 4.8)', () => {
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

  it('includes a long road passing within 500m even if its vertices are far', () => {
    // Both endpoints 2km away; vertex-only distance checks missed this.
    const through = feature([{ x: -2000, z: 30 }, { x: 2000, z: 30 }], 'primary');
    const { manager } = managerWith([through]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    // Geometry is clipped to the render radius, not generated end-to-end.
    const surface = visibleMeshes(manager)[0];
    const position = surface.geometry.getAttribute('position');
    for (let i = 0; i < surface.geometry.drawRange.count; i++) {
      expect(Math.hypot(position.getX(i), position.getZ(i))).toBeLessThan(520);
    }
  });

  it('dedupes tile duplicates (including reversed) but keeps distinct lines', () => {
    const line = [{ x: 0, z: -50 }, { x: 10, z: 0 }, { x: 0, z: 50 }];
    const duplicate = feature(line, 'street', 'a');
    const reversedDuplicate = feature([...line].reverse(), 'street', 'b');
    // Same endpoints, different middle: a distinct road, must be kept.
    const distinct = feature([{ x: 0, z: -50 }, { x: -30, z: 0 }, { x: 0, z: 50 }], 'street', 'c');
    const { manager } = managerWith([duplicate, reversedDuplicate, distinct]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(2);
  });

  it('ignores non-road classes and malformed geometry', () => {
    const footway = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }], 'path');
    const broken = {
      id: 'x',
      properties: { class: 'street' },
      geometry: { type: 'LineString', coordinates: [[NaN, NaN], [0, 0]] },
    };
    const { manager } = managerWith([footway, broken]);
    const physics = manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(0);
    expect(physics).toHaveLength(0);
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
    // Move so the stationary-refresh cache does not mask the source check.
    const physics = manager.refresh(converter.toLngLat({ x: 30, z: 0 }), 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    expect(physics.length).toBeGreaterThan(0);
  });
});

describe('RoadManager pooling, caching and dynamic update (3.5, 4.8)', () => {
  it('reuses pooled geometry for unchanged segments across refreshes', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    const surface = visibleMeshes(manager)[0];
    const attribute = surface.geometry.getAttribute('position');
    const pooled = manager.getPooledSlotCount();

    manager.refresh(ORIGIN, 500);
    expect(visibleMeshes(manager)[0]).toBe(surface);
    expect(surface.geometry.getAttribute('position')).toBe(attribute);
    expect(manager.getPooledSlotCount()).toBe(pooled);
    expect(manager.getRefreshCount()).toBe(1); // stationary refresh served from cache
  });

  it('offsets the group instead of regenerating when the vehicle moves a little', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    const attribute = visibleMeshes(manager)[0].geometry.getAttribute('position');

    const movedEast = converter.toLngLat({ x: 10, z: 0 });
    manager.refresh(movedEast, 500);
    // Same geometry buffers; group shifted west relative to the vehicle.
    expect(visibleMeshes(manager)[0].geometry.getAttribute('position')).toBe(attribute);
    expect(manager.getGroup().position.x).toBeCloseTo(-10, 0);
    expect(manager.getOrigin()).toEqual(movedEast);
    const local = manager.toLocal(movedEast);
    expect(Math.hypot(local.x, local.z)).toBeLessThan(0.01);
  });

  it('releases roads left behind and reuses their slots for roads ahead', () => {
    const west = feature([{ x: -20, z: -50 }, { x: -20, z: 50 }], 'street', 'west');
    const east = feature([{ x: 1020, z: -50 }, { x: 1020, z: 50 }], 'street', 'east');
    const { manager } = managerWith([west, east]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    const pooledAfterFirst = manager.getPooledSlotCount();

    const moved = converter.toLngLat({ x: 1000, z: 0 });
    manager.refresh(moved, 500);
    expect(manager.getActiveSegmentCount()).toBe(1);
    expect(manager.getPooledSlotCount()).toBe(pooledAfterFirst);
    // No recenter until 2 km (avoids full regeneration hitch): geometry
    // stays in the original frame and the group offset shifts it to
    // ~20m east of the vehicle in render space.
    const surface = visibleMeshes(manager).find((mesh) => mesh.visible)!;
    const renderCenterX = meshCenterX(surface) + manager.getGroup().position.x;
    expect(renderCenterX).toBeGreaterThan(0);
    expect(renderCenterX).toBeLessThan(100);
  });

  it('pool stays bounded under complete churn', () => {
    const first = Array.from({ length: MAX_ROAD_SLOTS }, (_, i) =>
      feature([{ x: i * 3, z: -20 }, { x: i * 3, z: 20 }], 'minor', `a${i}`),
    );
    const { manager, state } = managerWith(first);
    manager.refresh(ORIGIN, 500);
    expect(manager.getPooledSlotCount()).toBe(MAX_ROAD_SLOTS);
    // Every segment replaced by a different one on the next refresh.
    state.features = Array.from({ length: MAX_ROAD_SLOTS }, (_, i) =>
      feature([{ x: i * 3 + 1, z: -20 }, { x: i * 3 + 1, z: 20 }], 'minor', `b${i}`),
    );
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(MAX_ROAD_SLOTS);
    expect(manager.getPooledSlotCount()).toBe(MAX_ROAD_SLOTS);
  });

  it('caps active slots at MAX_ROAD_SLOTS, nearest first', () => {
    const features = Array.from({ length: MAX_ROAD_SLOTS + 40 }, (_, i) =>
      feature([{ x: i * 3, z: -20 }, { x: i * 3, z: 20 }], 'minor', i),
    );
    const { manager } = managerWith(features);
    manager.refresh(ORIGIN, 500);
    expect(manager.getActiveSegmentCount()).toBe(MAX_ROAD_SLOTS);
  });
});

describe('RoadManager LOD and frustum culling (3.8, 6.1)', () => {
  it('near roads get markings, far roads do not', () => {
    const near = feature([{ x: 30, z: -50 }, { x: 30, z: 50 }], 'street', 'near');
    const far = feature([{ x: 300, z: -50 }, { x: 300, z: 50 }], 'street', 'far');
    const { manager } = managerWith([far, near]);
    manager.refresh(ORIGIN, 500);
    const meshes = visibleMeshes(manager);
    // Slots are acquired nearest-first: [near surface, near markings,
    // far surface, far markings].
    expect(meshes[1].geometry.drawRange.count).toBeGreaterThan(0);
    expect(meshes[3].geometry.drawRange.count).toBe(0);
    expect(meshes[2].geometry.drawRange.count).toBeGreaterThan(0);
  });

  it('cull() hides segments outside the frustum only', () => {
    const east = feature([{ x: 100, z: -20 }, { x: 100, z: 20 }], 'street', 'east');
    const west = feature([{ x: -100, z: -20 }, { x: -100, z: 20 }], 'street', 'west');
    const { manager } = managerWith([east, west]);
    manager.refresh(ORIGIN, 500);
    // Half-space frustum keeping x >= 0 (other planes permissive;
    // THREE.Plane defaults to x >= 0, so pass all six explicitly).
    const permissive = () => new THREE.Plane(new THREE.Vector3(0, 1, 0), 1000);
    const frustum = new THREE.Frustum(
      new THREE.Plane(new THREE.Vector3(1, 0, 0), 0),
      permissive(), permissive(), permissive(), permissive(), permissive(),
    );
    manager.cull(frustum);
    for (const mesh of visibleMeshes(manager)) {
      if (mesh.geometry.drawRange.count === 0) continue;
      if (meshCenterX(mesh) > 0) expect(mesh.visible).toBe(true);
      else expect(mesh.visible).toBe(false);
    }
    // A frustum keeping everything restores visibility.
    const open = new THREE.Frustum(
      permissive(), permissive(), permissive(), permissive(), permissive(), permissive(),
    );
    manager.cull(open);
    expect(
      visibleMeshes(manager)
        .filter((mesh) => mesh.geometry.drawRange.count > 0)
        .every((mesh) => mesh.visible),
    ).toBe(true);
  });

  it('dispose releases pooled meshes and materials', () => {
    const road = feature([{ x: 0, z: -50 }, { x: 0, z: 50 }]);
    const { manager } = managerWith([road]);
    manager.refresh(ORIGIN, 500);
    expect(manager.getGroup().children.length).toBeGreaterThan(0);
    manager.dispose();
    expect(manager.getGroup().children).toHaveLength(0);
    expect(manager.getActiveSegmentCount()).toBe(0);
    expect(manager.getPooledSlotCount()).toBe(0);
  });
});
