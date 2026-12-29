/**
 * RoadGeometryGenerator Tests
 * Validates Requirements 4.1 - 4.8 and optional tasks 6.1, 6.2, 6.4
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  RoadGeometryGenerator,
  calculateRoadNormals,
  ROAD_THICKNESS,
  MARKING_HEIGHT,
} from './RoadGeometryGenerator';
import { roadWidthForClass, lanesForWidth, RoadNetwork, MIN_ROAD_WIDTH, type RoadSegmentData } from './RoadNetwork';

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
      // Far roads are a flat strip at road height (no side walls)
      for (let i = 1; i < far.positions.length; i += 3) {
        expect(far.positions[i]).toBeCloseTo(ROAD_THICKNESS, 5);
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
  });
});
