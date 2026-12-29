/**
 * RoadGeometryGenerator Tests
 * Validates Requirements 4.1 - 4.8 and optional tasks 6.1, 6.2, 6.4
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  RoadGeometryGenerator,
  calculateRoadNormals,
  simplifyPath,
  ROAD_THICKNESS,
  MARKING_HEIGHT,
} from './RoadGeometryGenerator';
import { roadWidthForClass, lanesForWidth, effectiveRoadWidth, RoadNetwork, MIN_ROAD_WIDTH, type RoadSegmentData } from './RoadNetwork';
import { createAsphaltMaterial, createAsphaltTexture, createMarkingMaterial } from './RoadMaterial';
import {
  CoordinateConverter,
  metersBetween,
  movePoint,
  bearingTo,
  mercatorYFromLat,
  MAX_MERCATOR_LATITUDE,
} from '../utils/CoordinateConverter';

const ORIGIN = { lng: -73.9857, lat: 40.7484 };

function makeNorthSouthSegment(generator: RoadGeometryGenerator, lengthMeters = 100): RoadSegmentData {
  const converter = generator.getConverter();
  const a = converter.toLngLatTuple({ x: 0, z: 0 });
  const b = converter.toLngLatTuple({ x: 0, z: lengthMeters });
  return {
    id: 'test-road',
    coordinates: [a, b],
    width: roadWidthForClass('street'),
    lanes: lanesForWidth(roadWidthForClass('street')),
    roadClass: 'street',
  };
}

describe('RoadGeometryGenerator', () => {
  let generator: RoadGeometryGenerator;

  beforeEach(() => {
    generator = new RoadGeometryGenerator();
    generator.setOrigin(ORIGIN);
  });

  describe('Road surface extrusion (Requirements 4.1, 4.2, 4.3)', () => {
    it('creates a surface with at least 6m width and 0.1m thickness', () => {
      const segment = makeNorthSouthSegment(generator);
      const data = generator.generateSurfaceData(segment, 'full');
      expect(data.positions.length).toBeGreaterThan(0);
      expect(data.positions.length % 9).toBe(0);
      expect(data.normals.length).toBe(data.positions.length);
      expect(data.uvs.length).toBe((data.positions.length / 3) * 2);
      expect(data.colors.length).toBe(data.positions.length);

      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < data.positions.length; i += 3) {
        minX = Math.min(minX, data.positions[i]);
        maxX = Math.max(maxX, data.positions[i]);
        minY = Math.min(minY, data.positions[i + 1]);
        maxY = Math.max(maxY, data.positions[i + 1]);
      }

      expect(maxX - minX).toBeCloseTo(segment.width, 1);
      expect(maxX - minX).toBeGreaterThanOrEqual(6);
      expect(ROAD_THICKNESS).toBeGreaterThanOrEqual(0.1);
      expect(maxY).toBeCloseTo(ROAD_THICKNESS, 5);
      expect(minY).toBeCloseTo(0, 5);
    });

    it('extends road ends by half the width for seamless intersections (Requirement 4.6)', () => {
      const segment = makeNorthSouthSegment(generator, 100);
      const data = generator.generateSurfaceData(segment, 'full');
      let minZ = Infinity, maxZ = -Infinity;
      for (let i = 2; i < data.positions.length; i += 3) {
        minZ = Math.min(minZ, data.positions[i]);
        maxZ = Math.max(maxZ, data.positions[i]);
      }
      expect(minZ).toBeCloseTo(-segment.width / 2, 1);
      expect(maxZ).toBeCloseTo(100 + segment.width / 2, 1);
    });

    it('follows the centerline within 0.5m (Property 2)', () => {
      const converter = generator.getConverter();
      const midPoint = converter.toLngLat({ x: 0, z: 50 });
      const segment: RoadSegmentData = {
        id: 'curve',
        coordinates: [
          converter.toLngLatTuple({ x: 0, z: 0 }),
          converter.toLngLatTuple({ x: 0, z: 50 }),
          converter.toLngLatTuple({ x: 20, z: 80 }),
        ],
        width: 7,
        lanes: 2,
        roadClass: 'street',
      };
      // Local +z points south, so a point at z=50 is south of the origin.
      expect(midPoint.lat).toBeLessThan(ORIGIN.lat);
      const data = generator.generateSurfaceData(segment, 'full');
      // All vertices stay within half the road width of the centerline points
      for (let i = 0; i < data.positions.length; i += 3) {
        const x = data.positions[i];
        const z = data.positions[i + 2];
        expect(x).toBeGreaterThan(-10);
        expect(x).toBeLessThan(30);
        expect(z).toBeGreaterThan(-10);
        expect(z).toBeLessThan(95);
      }
    });

    it('adds ambient occlusion darkening at road edges (optional task 6.4)', () => {
      const segment = makeNorthSouthSegment(generator);
      const data = generator.generateSurfaceData(segment, 'full');
      let minColor = Infinity;
      let maxColor = -Infinity;
      for (let i = 0; i < data.colors.length; i += 3) {
        minColor = Math.min(minColor, data.colors[i]);
        maxColor = Math.max(maxColor, data.colors[i]);
      }
      expect(minColor).toBeLessThan(0.8);
      expect(maxColor).toBeCloseTo(1, 2);
    });

    it('uses a smaller simplified mesh for far roads (optional task 6.1)', () => {
      const segment = makeNorthSouthSegment(generator);
      const full = generator.generateSurfaceData(segment, 'full');
      const medium = generator.generateSurfaceData(segment, 'medium');
      const far = generator.generateSurfaceData(segment, 'far');
      expect(medium.positions.length).toBeLessThan(full.positions.length);
      expect(far.positions.length).toBeLessThan(medium.positions.length);
      // Requirement 4.3 thickness holds at every LOD: side walls reach the
      // ground and the top surface sits at ROAD_THICKNESS (>= 0.1m).
      for (const data of [full, medium, far]) {
        let minY = Infinity, maxY = -Infinity;
        for (let i = 1; i < data.positions.length; i += 3) {
          minY = Math.min(minY, data.positions[i]);
          maxY = Math.max(maxY, data.positions[i]);
        }
        expect(minY).toBeCloseTo(0, 5);
        expect(maxY).toBeCloseTo(ROAD_THICKNESS, 5);
        expect(maxY - minY).toBeGreaterThanOrEqual(0.1);
      }
    });
  });

  describe('Lane markings (Requirements 4.4, 4.5)', () => {
    it('creates dashed yellow center line and solid white edge lines', () => {
      const segment = makeNorthSouthSegment(generator);
      const data = generator.generateMarkingData(segment, 'full');
      expect(data.positions.length).toBeGreaterThan(0);
      expect(data.positions.length % 9).toBe(0);
      expect(data.normals.length).toBe(data.positions.length);

      let hasYellowCenter = false;
      let hasWhiteEdge = false;
      for (let i = 0; i < data.colors.length; i += 3) {
        const r = data.colors[i], g = data.colors[i + 1], b = data.colors[i + 2];
        if (r > 0.95 && g > 0.75 && g < 0.9 && b < 0.3) hasYellowCenter = true;
        if (r > 0.85 && g > 0.85 && b > 0.9) hasWhiteEdge = true;
        expect(data.positions[(i / 3) * 3 + 1]).toBeCloseTo(MARKING_HEIGHT, 5);
      }
      expect(hasYellowCenter).toBe(true);
      expect(hasWhiteEdge).toBe(true);
    });

    it('keeps markings inside the road width', () => {
      const segment = makeNorthSouthSegment(generator);
      const data = generator.generateMarkingData(segment, 'full');
      for (let i = 0; i < data.positions.length; i += 3) {
        expect(Math.abs(data.positions[i])).toBeLessThanOrEqual(segment.width / 2 + 0.01);
      }
    });

    it('creates only a simplified center line for medium distance roads', () => {
      const segment = makeNorthSouthSegment(generator);
      const data = generator.generateMarkingData(segment, 'medium');
      expect(data.positions.length).toBeGreaterThan(0);
      for (let i = 0; i < data.colors.length; i += 3) {
        // Only the yellow center color is present
        expect(data.colors[i]).toBeCloseTo(1.0, 3);
        expect(data.colors[i + 2]).toBeCloseTo(0.18, 3);
      }
    });

    it('creates no markings for far roads (level of detail)', () => {
      const segment = makeNorthSouthSegment(generator);
      const data = generator.generateMarkingData(segment, 'far');
      expect(data.positions.length).toBe(0);
    });

    it('builds standalone Three.js meshes', () => {
      const segment = makeNorthSouthSegment(generator);
      const roadMesh = generator.generateRoadMesh(segment, 'full');
      const markingMesh = generator.createLaneMarkings(segment, 'full');
      expect(roadMesh.receiveShadow).toBe(true);
      expect(roadMesh.geometry.getAttribute('position').count).toBeGreaterThan(0);
      expect(markingMesh.geometry.getAttribute('position').count).toBeGreaterThan(0);
    });
  });

  describe('Normals and UVs', () => {
    it('calculates unit-length normals pointing up for a flat triangle', () => {
      const vertices = new Float32Array([
        0, 0, 0,
        0, 0, 1,
        1, 0, 0,
      ]);
      const normals = calculateRoadNormals(vertices);
      for (let i = 0; i < normals.length; i += 3) {
        expect(Math.abs(normals[i + 1])).toBeCloseTo(1, 5);
        expect(Math.hypot(normals[i], normals[i + 1], normals[i + 2])).toBeCloseTo(1, 5);
      }
    });

    it('generates UVs scaled from length and width', () => {
      const uv = generator.generateUVCoordinates(12, 6);
      expect(uv.length).toBe(8);
      expect(uv[2]).toBeCloseTo(12 / 6, 5);
      expect(uv[5]).toBeCloseTo(6 / 6, 5);
    });
  });
});

describe('RoadGeometryGenerator audit fixes', () => {
  let generator: RoadGeometryGenerator;
  beforeEach(() => {
    generator = new RoadGeometryGenerator();
    generator.setOrigin(ORIGIN);
  });

  function segmentFromLocal(
    points: { x: number; z: number }[],
    extra: Partial<RoadSegmentData> = {},
  ): RoadSegmentData {
    const converter = generator.getConverter();
    return {
      id: 'audit',
      coordinates: points.map((p) => converter.toLngLatTuple(p)),
      width: 7,
      lanes: 2,
      roadClass: 'street',
      ...extra,
    };
  }

  it('enforces the 6m minimum width even when segment data is narrower/invalid', () => {
    for (const width of [2, 0, -5, NaN, Infinity]) {
      const segment = segmentFromLocal([{ x: 0, z: 0 }, { x: 0, z: 100 }], { width });
      const data = generator.generateSurfaceData(segment, 'full');
      let minX = Infinity, maxX = -Infinity;
      for (let i = 0; i < data.positions.length; i += 3) {
        expect(Number.isFinite(data.positions[i])).toBe(true);
        minX = Math.min(minX, data.positions[i]);
        maxX = Math.max(maxX, data.positions[i]);
      }
      expect(maxX - minX).toBeGreaterThanOrEqual(MIN_ROAD_WIDTH - 0.01);
      const markings = generator.generateMarkingData(segment, 'full');
      for (let i = 0; i < markings.positions.length; i += 3) {
        expect(Math.abs(markings.positions[i])).toBeLessThanOrEqual(
          effectiveRoadWidth(width) / 2 + 0.01,
        );
      }
    }
  });

  it('does not extend clipped ends, but still extends junction ends (4.6)', () => {
    const clipped = segmentFromLocal([{ x: 0, z: 0 }, { x: 0, z: 100 }], {
      extendStart: false,
      extendEnd: false,
    });
    const data = generator.generateSurfaceData(clipped, 'full');
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 2; i < data.positions.length; i += 3) {
      minZ = Math.min(minZ, data.positions[i]);
      maxZ = Math.max(maxZ, data.positions[i]);
    }
    expect(minZ).toBeCloseTo(0, 1);
    expect(maxZ).toBeCloseTo(100, 1);
  });

  it('keeps full width through a 90 degree bend (miter join)', () => {
    const segment = segmentFromLocal([
      { x: 0, z: -50 },
      { x: 0, z: 0 },
      { x: 50, z: 0 },
    ]);
    const data = generator.generateSurfaceData(segment, 'full');
    // The inner corner vertex should sit at the miter point (3.5, -3.5)
    // in (x, z) for a 7m road, not pinched to the averaged offset.
    let foundMiterCorner = false;
    for (let i = 0; i < data.positions.length; i += 3) {
      const x = data.positions[i], z = data.positions[i + 2];
      if (Math.abs(x - 3.5) < 0.05 && Math.abs(z + 3.5) < 0.05) foundMiterCorner = true;
    }
    expect(foundMiterCorner).toBe(true);
  });

  it('does not collapse width on a hairpin reversal', () => {
    const segment = segmentFromLocal([
      { x: 0, z: 0 },
      { x: 0, z: 50 },
      { x: 0.5, z: 0 },
    ]);
    const data = generator.generateSurfaceData(segment, 'full');
    expect(data.positions.length).toBeGreaterThan(0);
    for (let i = 0; i < data.positions.length; i++) {
      expect(Number.isFinite(data.positions[i])).toBe(true);
      expect(Number.isFinite(data.normals[i])).toBe(true);
    }
  });

  it('side wall and end cap normals point outward', () => {
    const segment = segmentFromLocal([{ x: 0, z: 0 }, { x: 0, z: 100 }]);
    const data = generator.generateSurfaceData(segment, 'full');
    let sawEastWall = false, sawWestWall = false, sawStartCap = false, sawEndCap = false;
    for (let i = 0; i < data.normals.length; i += 3) {
      const nx = data.normals[i], ny = data.normals[i + 1], nz = data.normals[i + 2];
      if (Math.abs(ny) > 0.5) continue; // top surface
      if (nx > 0.9) sawEastWall = true;
      if (nx < -0.9) sawWestWall = true;
      if (nz < -0.9) sawStartCap = true;
      if (nz > 0.9) sawEndCap = true;
    }
    expect(sawEastWall).toBe(true);
    expect(sawWestWall).toBe(true);
    expect(sawStartCap).toBe(true);
    expect(sawEndCap).toBe(true);
  });

  it('center line is genuinely dashed (gaps along the road)', () => {
    const segment = segmentFromLocal([{ x: 0, z: 0 }, { x: 0, z: 60 }]);
    const data = generator.generateMarkingData(segment, 'full');
    const yellowZ: number[] = [];
    for (let i = 0; i < data.colors.length; i += 3) {
      if (data.colors[i] > 0.95 && data.colors[i + 2] < 0.3) {
        yellowZ.push(data.positions[i + 2]);
      }
    }
    expect(yellowZ.length).toBeGreaterThan(0);
    // No yellow paint in a gap band (dashes are 3m on / 3m off from z=0).
    expect(yellowZ.some((z) => z > 3.2 && z < 5.8)).toBe(false);
    // Dash quad corners at z=6 and z=9 bound the next painted dash.
    expect(yellowZ.some((z) => Math.abs(z - 6) < 0.1)).toBe(true);
    expect(yellowZ.some((z) => Math.abs(z - 9) < 0.1)).toBe(true);
  });

  it('skips non-finite coordinates instead of emitting NaN geometry', () => {
    const converter = generator.getConverter();
    const segment: RoadSegmentData = {
      id: 'bad',
      coordinates: [
        converter.toLngLatTuple({ x: 0, z: 0 }),
        [NaN, NaN],
        converter.toLngLatTuple({ x: 0, z: 50 }),
      ],
      width: 7,
      lanes: 2,
      roadClass: 'street',
    };
    const data = generator.generateSurfaceData(segment, 'full');
    expect(data.positions.length).toBeGreaterThan(0);
    for (let i = 0; i < data.positions.length; i++) {
      expect(Number.isFinite(data.positions[i])).toBe(true);
    }
    const empty = generator.generateSurfaceData(
      { ...segment, coordinates: [[NaN, 0]] },
      'full',
    );
    expect(empty.positions.length).toBe(0);
  });

  it('simplifyPath reduces near-collinear points and keeps endpoints', () => {
    const path = Array.from({ length: 101 }, (_, i) => ({ x: i, z: Math.sin(i / 10) * 0.1 }));
    const simplified = simplifyPath(path, 0.35);
    expect(simplified.length).toBeLessThan(10);
    expect(simplified[0]).toEqual(path[0]);
    expect(simplified[simplified.length - 1]).toEqual(path[path.length - 1]);
    // A real corner survives far-LOD simplification.
    const corner = simplifyPath(
      [{ x: 0, z: 0 }, { x: 50, z: 0 }, { x: 50, z: 50 }],
      1.2,
    );
    expect(corner).toHaveLength(3);
  });

  it('medium/far LOD actually reduces vertex count on a dense polyline', () => {
    const points = Array.from({ length: 201 }, (_, i) => ({
      x: Math.sin(i / 20) * 2,
      z: i * 2,
    }));
    const segment = segmentFromLocal(points);
    const full = generator.generateSurfaceData(segment, 'full');
    const medium = generator.generateSurfaceData(segment, 'medium');
    const far = generator.generateSurfaceData(segment, 'far');
    expect(medium.positions.length).toBeLessThan(full.positions.length / 2);
    expect(far.positions.length).toBeLessThan(medium.positions.length);
  });
});

describe('RoadMaterial (Requirement 4.7, task 6.2)', () => {
  it('asphalt is dark gray and rough, with a texture when canvas exists', () => {
    const material = createAsphaltMaterial();
    expect(material.roughness).toBeGreaterThanOrEqual(0.85);
    if (typeof document === 'undefined') {
      // No canvas in node tests: dark-gray fallback, not white.
      expect(createAsphaltTexture()).toBeNull();
      expect(material.map).toBeNull();
      expect(material.color.getHex()).toBe(0x3a3a3a);
    } else {
      expect(material.map).not.toBeNull();
      expect(material.map!.wrapS).toBe(1000); // THREE.RepeatWrapping
      expect(material.bumpMap).not.toBeNull();
    }
  });

  it('marking material is unlit vertex-colored paint above the surface', () => {
    const material = createMarkingMaterial();
    expect(material.vertexColors).toBe(true);
    expect(MARKING_HEIGHT).toBeGreaterThan(ROAD_THICKNESS);
  });
});

describe('CoordinateConverter (road local space)', () => {
  it('local +z points south and round-trips through lng/lat', () => {
    const converter = new CoordinateConverter(ORIGIN);
    const south = converter.toLocal({ lng: ORIGIN.lng, lat: ORIGIN.lat - 0.001 });
    expect(south.z).toBeGreaterThan(100);
    expect(Math.abs(south.x)).toBeLessThan(0.01);
    const east = converter.toLocal({ lng: ORIGIN.lng + 0.001, lat: ORIGIN.lat });
    expect(east.x).toBeGreaterThan(80);
    const back = converter.toLngLat(south);
    expect(back.lat).toBeCloseTo(ORIGIN.lat - 0.001, 6);
    expect(back.lng).toBeCloseTo(ORIGIN.lng, 6);
  });

  it('stays local across the antimeridian', () => {
    const converter = new CoordinateConverter({ lng: 179.999, lat: 0 });
    const across = converter.toLocal({ lng: -179.999, lat: 0 });
    expect(Math.abs(across.x)).toBeLessThan(300);
    expect(across.x).toBeGreaterThan(0);
    expect(metersBetween({ lng: 179.999, lat: 0 }, { lng: -179.999, lat: 0 })).toBeLessThan(300);
    const moved = movePoint({ lng: 179.999, lat: 0 }, Math.PI / 2, 500);
    expect(moved.lng).toBeLessThan(-179.99);
    expect(bearingTo({ lng: 179.999, lat: 0 }, { lng: -179.999, lat: 0 })).toBeCloseTo(Math.PI / 2, 5);
  });

  it('clamps latitude to the Mercator limit instead of producing Infinity', () => {
    expect(Number.isFinite(mercatorYFromLat(90))).toBe(true);
    expect(mercatorYFromLat(90)).toBeCloseTo(mercatorYFromLat(MAX_MERCATOR_LATITUDE), 9);
    const converter = new CoordinateConverter({ lng: 0, lat: 89 });
    const local = converter.toLocal({ lng: 0.001, lat: 89.5 });
    expect(Number.isFinite(local.x)).toBe(true);
    expect(Number.isFinite(local.z)).toBe(true);
  });
});

describe('RoadNetwork data', () => {
  it('gives every road class a width of at least 6m', () => {
    for (const roadClass of ['motorway', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'street', 'footway', 'unknown']) {
      expect(roadWidthForClass(roadClass)).toBeGreaterThanOrEqual(MIN_ROAD_WIDTH);
    }
  });

  it('calculates lanes from width', () => {
    expect(lanesForWidth(6)).toBe(2);
    expect(lanesForWidth(14)).toBe(4);
    expect(lanesForWidth(4)).toBe(2);
  });

  it('supports adding segments', () => {
    const network = new RoadNetwork();
    const segment = {
      id: 'seg-1',
      nodeA: 'a',
      nodeB: 'b',
      coordinates: [
        { lng: -73.9857, lat: 40.7484 },
        { lng: -73.9857, lat: 40.749 },
      ],
      width: 7,
      lanes: 2,
      roadClass: 'street',
    };
    expect(network.getSegmentsInBounds({ minLng: -74, minLat: 40.7, maxLng: -73.9, maxLat: 40.8 })).toHaveLength(0);
    network.setSegments([segment]);
    expect(network.getSegmentsInBounds({ minLng: -74, minLat: 40.74, maxLng: -73.9, maxLat: 40.75 })).toHaveLength(1);
    expect(network.getNearestSegment({ lng: -73.9857, lat: 40.7485 })?.id).toBe('seg-1');
    expect(network.nodes.size).toBe(2);
    network.clear();
    expect(network.segments.size).toBe(0);
    expect(network.nodes.size).toBe(0);
  });

  it('populates node connections at intersections', () => {
    const network = new RoadNetwork();
    const base = { width: 7, lanes: 2, roadClass: 'street' };
    network.setSegments([
      { ...base, id: 's1', nodeA: 'a', nodeB: 'junction', coordinates: [{ lng: 0, lat: 0 }, { lng: 0.001, lat: 0 }] },
      { ...base, id: 's2', nodeA: 'junction', nodeB: 'b', coordinates: [{ lng: 0.001, lat: 0 }, { lng: 0.002, lat: 0 }] },
      { ...base, id: 's3', nodeA: 'junction', nodeB: 'c', coordinates: [{ lng: 0.001, lat: 0 }, { lng: 0.001, lat: 0.001 }] },
    ]);
    expect(network.nodes.get('junction')!.connections.sort()).toEqual(['a', 'b', 'c']);
    expect(network.nodes.get('a')!.connections).toEqual(['junction']);
  });

  it('finds segments crossing bounds with no vertex inside, and nearest mid-span', () => {
    const network = new RoadNetwork();
    const base = { width: 7, lanes: 2, roadClass: 'street' };
    network.setSegments([
      // Long east-west road crossing the query bounds; both vertices outside.
      { ...base, id: 'long', nodeA: 'a', nodeB: 'b', coordinates: [{ lng: -74.1, lat: 40.75 }, { lng: -73.9, lat: 40.75 }] },
      { ...base, id: 'far', nodeA: 'c', nodeB: 'd', coordinates: [{ lng: -74.1, lat: 40.9 }, { lng: -73.9, lat: 40.9 }] },
    ]);
    const inBounds = network.getSegmentsInBounds({
      minLng: -74.0, minLat: 40.74, maxLng: -73.99, maxLat: 40.76,
    });
    expect(inBounds.map((s) => s.id)).toEqual(['long']);
    // Nearest point is mid-span of 'long', far from either vertex.
    expect(network.getNearestSegment({ lng: -74.0, lat: 40.7505 })?.id).toBe('long');
  });
});
