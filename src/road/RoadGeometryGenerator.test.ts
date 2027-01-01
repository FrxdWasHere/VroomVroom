/**
 * RoadGeometryGenerator tests: slab geometry, joins, fillets, LOD, and the
 * lane-aware marking painter (center treatments, dividers, one-way arrows,
 * junction insets, world-anchored dash phase).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  RoadGeometryGenerator,
  calculateRoadNormals,
  simplifyPath,
  ROAD_THICKNESS,
  MARKING_HEIGHT,
  type RoadMeshData,
} from './RoadGeometryGenerator';
import type { RoadSegmentData } from './RoadNetwork';
import { CoordinateConverter, type LocalPoint } from '../utils/CoordinateConverter';

const ORIGIN = { lng: -73.9857, lat: 40.7484 };
const converter = new CoordinateConverter(ORIGIN);

function segment(
  points: LocalPoint[],
  overrides: Partial<RoadSegmentData> = {},
): RoadSegmentData {
  return {
    id: 'test',
    coordinates: points.map((p) => converter.toLngLatTuple(p)),
    width: 7,
    lanes: 2,
    roadClass: 'street',
    ...overrides,
  };
}

/** Straight east-west road centered on the origin, length `length`. */
function eastRoad(length = 100, overrides: Partial<RoadSegmentData> = {}): RoadSegmentData {
  return segment([{ x: -length / 2, z: 0 }, { x: length / 2, z: 0 }], overrides);
}

interface Vertex { x: number; y: number; z: number; r: number; g: number; b: number }

function vertices(data: RoadMeshData): Vertex[] {
  const result: Vertex[] = [];
  for (let i = 0; i < data.positions.length; i += 3) {
    result.push({
      x: data.positions[i],
      y: data.positions[i + 1],
      z: data.positions[i + 2],
      r: data.colors[i],
      g: data.colors[i + 1],
      b: data.colors[i + 2],
    });
  }
  return result;
}

function bounds(data: RoadMeshData) {
  const vs = vertices(data);
  return {
    minX: Math.min(...vs.map((v) => v.x)),
    maxX: Math.max(...vs.map((v) => v.x)),
    minY: Math.min(...vs.map((v) => v.y)),
    maxY: Math.max(...vs.map((v) => v.y)),
    minZ: Math.min(...vs.map((v) => v.z)),
    maxZ: Math.max(...vs.map((v) => v.z)),
  };
}

const isYellow = (v: Vertex): boolean => v.r > 0.9 && v.g > 0.7 && v.b < 0.4;
const isWhite = (v: Vertex): boolean => v.r > 0.8 && v.g > 0.8 && v.b > 0.8;

describe('RoadGeometryGenerator surface', () => {
  let generator: RoadGeometryGenerator;
  beforeEach(() => {
    generator = new RoadGeometryGenerator();
    generator.setOrigin(ORIGIN);
  });

  it('builds a slab at least 6m wide and 0.1m thick, even for bad width data', () => {
    for (const width of [7, 3, 0, NaN, -5]) {
      const data = generator.generateSurfaceData(eastRoad(60, { width }));
      const b = bounds(data);
      expect(b.maxZ - b.minZ).toBeGreaterThanOrEqual(6 - 0.01);
      expect(b.maxY).toBeCloseTo(ROAD_THICKNESS, 5);
      expect(ROAD_THICKNESS).toBeGreaterThanOrEqual(0.1);
      expect(b.minY).toBe(0); // walls reach the ground
    }
  });

  it('caps absurd widths instead of building a 200m slab', () => {
    const b = bounds(generator.generateSurfaceData(eastRoad(60, { width: 200 })));
    expect(b.maxZ - b.minZ).toBeLessThanOrEqual(50.01);
  });

  it('extends junction ends by half the width, but not clipped ends', () => {
    const extended = bounds(generator.generateSurfaceData(eastRoad(100)));
    expect(extended.minX).toBeCloseTo(-53.5, 1);
    expect(extended.maxX).toBeCloseTo(53.5, 1);

    const clipped = bounds(
      generator.generateSurfaceData(
        eastRoad(100, { extendStart: false, extendEnd: false }),
      ),
    );
    expect(clipped.minX).toBeCloseTo(-50, 1);
    expect(clipped.maxX).toBeCloseTo(50, 1);
  });

  it('honors explicit extension meters (chunk seam overlap)', () => {
    const b = bounds(
      generator.generateSurfaceData(
        eastRoad(100, { extendStart: false, extendStartMeters: 0.7, extendEnd: false }),
      ),
    );
    expect(b.minX).toBeCloseTo(-50.7, 1);
    expect(b.maxX).toBeCloseTo(50, 1);
  });

  it('recesses and darkens the gutter strip at full LOD', () => {
    const data = generator.generateSurfaceData(eastRoad(60), 'full');
    const vs = vertices(data);
    const edge = vs.filter((v) => Math.abs(Math.abs(v.z) - 3.5) < 0.01 && v.y > 0);
    const center = vs.filter((v) => Math.abs(v.z) < 0.01);
    expect(edge.length).toBeGreaterThan(0);
    expect(Math.max(...edge.map((v) => v.y))).toBeLessThan(ROAD_THICKNESS);
    expect(Math.max(...edge.map((v) => v.r))).toBeLessThan(0.7);
    expect(Math.max(...center.map((v) => v.r))).toBeCloseTo(1, 5);
  });

  it('top faces point up, walls and caps point outward', () => {
    const data = generator.generateSurfaceData(eastRoad(40));
    for (let i = 0; i < data.positions.length; i += 9) {
      const ys = [data.positions[i + 1], data.positions[i + 4], data.positions[i + 7]];
      const ny = data.normals[i + 1];
      if (ys.every((y) => y > ROAD_THICKNESS - 0.03)) {
        expect(ny).toBeGreaterThan(0.9); // top / gutter
      }
      const length = Math.hypot(data.normals[i], ny, data.normals[i + 2]);
      expect(length).toBeCloseTo(1, 4);
    }
    const capNormals: number[] = [];
    for (let i = 0; i < data.positions.length; i += 9) {
      const xs = [data.positions[i], data.positions[i + 3], data.positions[i + 6]];
      if (xs.every((x) => Math.abs(x + 23.5) < 0.01)) capNormals.push(data.normals[i]);
      if (xs.every((x) => Math.abs(x - 23.5) < 0.01)) capNormals.push(data.normals[i]);
    }
    expect(capNormals.some((nx) => nx < -0.9)).toBe(true);
    expect(capNormals.some((nx) => nx > 0.9)).toBe(true);
  });

  it('bevels a 90 degree bend: full width, no miter spike', () => {
    const bent = segment(
      [{ x: -40, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 40 }],
      { extendStart: false, extendEnd: false },
    );
    const data = generator.generateSurfaceData(bent);
    const vs = vertices(data);
    // No vertex spikes diagonally past the corner: a clamped miter used to
    // reach ~7m out on sharp turns.
    for (const v of vs) {
      expect(Math.hypot(Math.max(0, v.x), Math.max(0, -v.z))).toBeLessThan(5.2);
    }
    const westSpan = vs.filter((v) => v.x < -20);
    expect(Math.max(...westSpan.map((v) => v.z)) - Math.min(...westSpan.map((v) => v.z)))
      .toBeCloseTo(7, 1);
    const southSpan = vs.filter((v) => v.z > 20);
    expect(Math.max(...southSpan.map((v) => v.x)) - Math.min(...southSpan.map((v) => v.x)))
      .toBeCloseTo(7, 1);
    expect(vs.every((v) => Number.isFinite(v.x) && Number.isFinite(v.z))).toBe(true);
  });

  it('does not collapse or NaN on a hairpin reversal', () => {
    const hairpin = segment([{ x: -30, z: 0 }, { x: 0, z: 0 }, { x: -30, z: 2 }]);
    const data = generator.generateSurfaceData(hairpin);
    expect(data.positions.length).toBeGreaterThan(0);
    expect([...data.positions].every(Number.isFinite)).toBe(true);
    expect([...data.normals].every(Number.isFinite)).toBe(true);
  });

  it('fillets sparse curves within a bounded deviation', () => {
    const curve: LocalPoint[] = [];
    for (let i = 0; i <= 6; i++) {
      const angle = (i / 6) * Math.PI * 0.5;
      curve.push({ x: Math.sin(angle) * 80, z: (1 - Math.cos(angle)) * 80 });
    }
    const data = generator.generateSurfaceData(
      segment(curve, { extendStart: false, extendEnd: false }),
      'full',
    );
    const distanceToPolyline = (p: LocalPoint): number => {
      let best = Infinity;
      for (let i = 1; i < curve.length; i++) {
        const a = curve[i - 1];
        const b = curve[i];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const t = Math.max(0, Math.min(1,
          ((p.x - a.x) * dx + (p.z - a.z) * dz) / (dx * dx + dz * dz)));
        best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz)));
      }
      return best;
    };
    for (const v of vertices(data)) {
      expect(distanceToPolyline(v)).toBeLessThan(3.5 + 0.45);
    }
    // More spans than the raw 6-span polyline (top strip is 36 verts/span).
    expect(data.positions.length / 3).toBeGreaterThan(6 * 36);
  });

  it('LOD reduces vertex count: full > medium > far on a dense curve', () => {
    const dense: LocalPoint[] = [];
    for (let i = 0; i <= 60; i++) {
      dense.push({ x: i * 4 - 120, z: Math.sin(i / 6) * 18 });
    }
    const seg = segment(dense);
    const full = generator.generateSurfaceData(seg, 'full').positions.length;
    const medium = generator.generateSurfaceData(seg, 'medium').positions.length;
    const far = generator.generateSurfaceData(seg, 'far').positions.length;
    expect(full).toBeGreaterThan(medium);
    expect(medium).toBeGreaterThan(far);
    const fullMark = generator.generateMarkingData(seg, 'full').positions.length;
    const mediumMark = generator.generateMarkingData(seg, 'medium').positions.length;
    const farMark = generator.generateMarkingData(seg, 'far').positions.length;
    expect(fullMark).toBeGreaterThan(mediumMark);
    expect(mediumMark).toBeGreaterThan(farMark);
    expect(farMark).toBeGreaterThan(0); // muted center stripe, not bare slab
  });

  it('skips non-finite coordinates and empty segments without NaN geometry', () => {
    const broken: RoadSegmentData = {
      id: 'broken',
      coordinates: [
        converter.toLngLatTuple({ x: -30, z: 0 }),
        [NaN, NaN],
        converter.toLngLatTuple({ x: 30, z: 0 }),
      ],
      width: 7,
      lanes: 2,
      roadClass: 'street',
    };
    const data = generator.generateSurfaceData(broken);
    expect(data.positions.length).toBeGreaterThan(0);
    expect([...data.positions].every(Number.isFinite)).toBe(true);

    const empty = generator.generateSurfaceData(segment([{ x: 0, z: 0 }]));
    expect(empty.positions.length).toBe(0);
    expect(generator.generateMarkingData(segment([{ x: 0, z: 0 }])).positions.length).toBe(0);
  });

  it('builds standalone meshes with shadow/render-order setup', () => {
    const surface = generator.generateRoadMesh(eastRoad(50));
    expect(surface.receiveShadow).toBe(true);
    expect(surface.geometry.getAttribute('position').count).toBeGreaterThan(0);
    const markings = generator.createLaneMarkings(eastRoad(50));
    expect(markings.renderOrder).toBe(2);
    expect(markings.geometry.getAttribute('position').count).toBeGreaterThan(0);
  });

  it('re-prepares the path when the origin moves (no stale-frame cache)', () => {
    const seg = eastRoad(50);
    const before = bounds(generator.generateSurfaceData(seg));
    generator.setOrigin(converter.toLngLat({ x: 100, z: 0 }));
    const after = bounds(generator.generateSurfaceData(seg));
    expect(after.minX).toBeCloseTo(before.minX - 100, 0);
  });
});

describe('RoadGeometryGenerator markings', () => {
  let generator: RoadGeometryGenerator;
  beforeEach(() => {
    generator = new RoadGeometryGenerator();
    generator.setOrigin(ORIGIN);
  });

  it('paints dashed yellow center + solid white edges on a two-lane road', () => {
    const data = generator.generateMarkingData(eastRoad(100));
    const vs = vertices(data);
    const yellow = vs.filter(isYellow);
    const white = vs.filter(isWhite);
    expect(yellow.length).toBeGreaterThan(0);
    expect(white.length).toBeGreaterThan(0);
    expect(Math.max(...yellow.map((v) => Math.abs(v.z)))).toBeLessThan(0.2);
    expect(Math.max(...white.map((v) => Math.abs(v.z)))).toBeGreaterThan(2.9);
    expect(Math.max(...white.map((v) => Math.abs(v.z)))).toBeLessThan(3.5);
    // Genuinely dashed: yellow coverage has gaps along x.
    const covered = new Set(yellow.map((v) => Math.round(v.x)));
    const gaps = [...Array(80).keys()].filter((i) => !covered.has(i - 40));
    expect(gaps.length).toBeGreaterThan(10);
    expect(Math.min(...vs.map((v) => v.y))).toBeGreaterThanOrEqual(MARKING_HEIGHT - 1e-6);
    expect(MARKING_HEIGHT).toBeGreaterThan(ROAD_THICKNESS);
  });

  it('stops paint short of junction ends, paints to clipped seams', () => {
    const junction = bounds(generator.generateMarkingData(eastRoad(100)));
    expect(junction.minX).toBeGreaterThan(-50 + 2.5);
    expect(junction.maxX).toBeLessThan(50 - 2.5);

    const seam = bounds(
      generator.generateMarkingData(
        eastRoad(100, { extendStart: false, extendEnd: false }),
      ),
    );
    expect(seam.minX).toBeLessThan(-49.5);
    expect(seam.maxX).toBeGreaterThan(49.5);
  });

  it('double solid yellow + white dividers on a four-lane road', () => {
    const data = generator.generateMarkingData(
      eastRoad(120, { width: 14, lanes: 4, roadClass: 'primary' }),
    );
    const vs = vertices(data);
    const yellow = vs.filter(isYellow);
    expect(yellow.some((v) => v.z > 0.05 && v.z < 0.35)).toBe(true);
    expect(yellow.some((v) => v.z < -0.05 && v.z > -0.35)).toBe(true);
    const yellowXs = yellow.map((v) => v.x);
    expect(Math.max(...yellowXs) - Math.min(...yellowXs)).toBeGreaterThan(100);
    const white = vs.filter(isWhite);
    expect(white.some((v) => Math.abs(Math.abs(v.z) - 3.5) < 0.15)).toBe(true);
    expect(white.some((v) => Math.abs(v.z) > 6.3)).toBe(true);
  });

  it('solid yellows around a center turn lane on a three-lane road', () => {
    const data = generator.generateMarkingData(
      eastRoad(120, { width: 10.5, lanes: 3, roadClass: 'primary' }),
    );
    const yellow = vertices(data).filter(isYellow);
    expect(yellow.length).toBeGreaterThan(0);
    expect(yellow.every((v) => Math.abs(v.z) > 1.4)).toBe(true);
    expect(yellow.some((v) => Math.abs(Math.abs(v.z) - 1.75) < 0.2)).toBe(true);
  });

  it('one-way roads get white dividers and arrows, never yellow', () => {
    const data = generator.generateMarkingData(
      eastRoad(160, { width: 11, lanes: 3, roadClass: 'primary', oneway: true }),
    );
    const vs = vertices(data);
    expect(vs.filter(isYellow)).toHaveLength(0);
    const white = vs.filter(isWhite);
    expect(white.some((v) => Math.abs(Math.abs(v.z) - 11 / 6) < 0.15)).toBe(true);
    // Arrows sit a hair above paint height; 3 triangles per arrow.
    const arrowVerts = vs.filter((v) => v.y > MARKING_HEIGHT + 0.0005);
    expect(arrowVerts.length).toBeGreaterThanOrEqual(9);
    expect(arrowVerts.length % 9).toBe(0);
    // Lane centers at z = -11/3, 0, +11/3.
    expect(arrowVerts.some((v) => Math.abs(v.z) < 0.8)).toBe(true);
    expect(arrowVerts.some((v) => Math.abs(Math.abs(v.z) - 11 / 3) < 0.8)).toBe(true);
  });

  it('single-lane one-way ramp: arrows centered, no divider', () => {
    const data = generator.generateMarkingData(
      eastRoad(120, { width: 8, lanes: 1, roadClass: 'motorway_link', oneway: true }),
    );
    const vs = vertices(data);
    expect(vs.filter(isYellow)).toHaveLength(0);
    const arrowVerts = vs.filter((v) => v.y > MARKING_HEIGHT + 0.0005);
    expect(arrowVerts.length).toBeGreaterThan(0);
    expect(Math.max(...arrowVerts.map((v) => Math.abs(v.z)))).toBeLessThan(0.8);
  });

  it('medium LOD keeps edges + center, drops dividers and arrows', () => {
    const seg = eastRoad(160, { width: 14, lanes: 4, oneway: true });
    const vs = vertices(generator.generateMarkingData(seg, 'medium'));
    expect(vs.length).toBeGreaterThan(0);
    expect(vs.every((v) => v.y <= MARKING_HEIGHT + 0.0005)).toBe(true);
    expect(vs.some((v) => Math.abs(Math.abs(v.z) - 3.5) < 0.15)).toBe(false);
    expect(vs.some((v) => Math.abs(v.z) > 6.3)).toBe(true);
  });

  it('far LOD is a single muted center stripe', () => {
    const data = generator.generateMarkingData(eastRoad(100), 'far');
    const vs = vertices(data);
    expect(vs.length).toBe(6);
    expect(Math.max(...vs.map((v) => Math.abs(v.z)))).toBeLessThan(0.15);
    expect(vs.every((v) => !isYellow(v) && !isWhite(v))).toBe(true);
  });

  it('dash phase is continuous across adjacent segments', () => {
    const a = segment([{ x: 0, z: 0 }, { x: 37, z: 0 }],
      { extendStart: false, extendEnd: false });
    const b = segment([{ x: 37, z: 0 }, { x: 74, z: 0 }],
      { extendStart: false, extendEnd: false });
    const yellowIntervals: [number, number][] = [];
    for (const seg of [a, b]) {
      const vs = vertices(generator.generateMarkingData(seg)).filter(isYellow);
      for (let i = 0; i < vs.length; i += 3) {
        const xs = [vs[i].x, vs[i + 1].x, vs[i + 2].x];
        yellowIntervals.push([Math.min(...xs), Math.max(...xs)]);
      }
    }
    const coveredAt = (x: number): boolean =>
      yellowIntervals.some(([lo, hi]) => x >= lo && x <= hi);
    // Global pattern anchored at x=0: dash [0,3], gap (3,6), dash [6,9]...
    for (let x = 0.5; x < 74; x += 0.5) {
      const phase = x % 6;
      if (phase > 3.2 && phase <= 5.7) {
        expect(coveredAt(x)).toBe(false);
      } else if (phase <= 2.7 || phase > 5.7) {
        expect(coveredAt(x)).toBe(true);
      } // phase in (2.7, 3.2] is the dash end-cap fuzz zone
    }
  });

  it('all marking triangles face up', () => {
    const curved = segment(
      [{ x: -60, z: 0 }, { x: 0, z: 10 }, { x: 40, z: 50 }, { x: 40, z: 110 }],
      { width: 14, lanes: 4, oneway: true },
    );
    const data = generator.generateMarkingData(curved);
    expect(data.positions.length).toBeGreaterThan(0);
    for (let i = 0; i < data.positions.length; i += 9) {
      const ax = data.positions[i], az = data.positions[i + 2];
      const bx = data.positions[i + 3], bz = data.positions[i + 5];
      const cx = data.positions[i + 6], cz = data.positions[i + 8];
      const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
      expect(ny).toBeGreaterThan(0);
    }
  });

  it('keeps markings inside the road width on a bend', () => {
    const bent = segment(
      [{ x: -50, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 50 }],
      { width: 14, lanes: 4 },
    );
    const vs = vertices(generator.generateMarkingData(bent));
    for (const v of vs) {
      const toWest = v.x <= 0 ? Math.abs(v.z) : Math.hypot(v.x, v.z);
      const toSouth = v.z >= 0 ? Math.abs(v.x) : Math.hypot(v.x, v.z);
      expect(Math.min(toWest, toSouth)).toBeLessThan(7.05);
    }
  });
});

describe('calculateRoadNormals / simplifyPath', () => {
  it('unit normal for a flat triangle, up for degenerate triangles', () => {
    const flat = calculateRoadNormals(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]));
    expect(Math.abs(flat[1])).toBeCloseTo(1, 5);
    const degenerate = calculateRoadNormals(new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]));
    expect([...degenerate]).toEqual([0, 1, 0, 0, 1, 0, 0, 1, 0]);
  });

  it('simplifyPath drops near-collinear points and keeps endpoints', () => {
    const path: LocalPoint[] = [
      { x: 0, z: 0 }, { x: 10, z: 0.01 }, { x: 20, z: -0.01 },
      { x: 30, z: 5 }, { x: 40, z: 5 },
    ];
    const simplified = simplifyPath(path, 0.5);
    expect(simplified[0]).toEqual({ x: 0, z: 0 });
    expect(simplified[simplified.length - 1]).toEqual({ x: 40, z: 5 });
    expect(simplified.length).toBeLessThan(path.length);
    expect(simplifyPath(path, 0)).toHaveLength(path.length);
  });

  it('generateUVCoordinates scales by the texture repeat', () => {
    const generator = new RoadGeometryGenerator();
    const uvs = generator.generateUVCoordinates(12, 6);
    expect([...uvs]).toEqual([0, 0, 2, 0, 2, 1, 0, 1]);
  });
});
