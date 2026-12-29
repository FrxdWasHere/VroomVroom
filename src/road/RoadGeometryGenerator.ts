/**
 * RoadGeometryGenerator - Creates 3D road surfaces and lane markings.
 *
 * Implements Requirements 4.1 - 4.8:
 * - Road meshes from lng/lat coordinates
 * - Road width >= 6m, visible thickness >= 0.1m
 * - Center dashed line and solid edge lines
 * - Intersection overlap so junctions have no gaps
 * - Asphalt material
 * - Level of detail support (optional task 6.1)
 */

import * as THREE from 'three';
import {
  CoordinateConverter,
  type GeoPoint,
  type LocalPoint,
} from '../utils/CoordinateConverter';
import { effectiveRoadWidth, type RoadSegmentData } from './RoadNetwork';
import { createAsphaltMaterial, createMarkingMaterial } from './RoadMaterial';

export type RoadLod = 'full' | 'medium' | 'far';

export interface RoadMeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
}

export const ROAD_THICKNESS = 0.12;
export const MARKING_HEIGHT = 0.135;

const CENTER_DASH_LENGTH = 3;
const CENTER_GAP_LENGTH = 3;
const MEDIUM_DASH_LENGTH = 6;
const MEDIUM_GAP_LENGTH = 6;
const CENTER_LINE_WIDTH = 0.16;
const EDGE_LINE_WIDTH = 0.14;
const EDGE_LINE_INSET = 0.35;
const UV_SCALE = 6;
const AO_EDGE_WIDTH = 0.9;

const CENTER_COLOR: [number, number, number] = [1.0, 0.82, 0.18];
const EDGE_COLOR: [number, number, number] = [0.93, 0.94, 0.96];

interface Column {
  offset: number;
  ao: number;
}

interface MarkingBuffer {
  positions: number[];
  uvs: number[];
  colors: number[];
}

function emptyMeshData(): RoadMeshData {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    uvs: new Float32Array(0),
    colors: new Float32Array(0),
  };
}

/**
 * Compute smooth per-vertex normals for non-indexed triangle soup.
 */
export function calculateRoadNormals(vertices: Float32Array): Float32Array {
  const normals = new Float32Array(vertices.length);
  for (let i = 0; i + 8 < vertices.length; i += 9) {
    const ax = vertices[i], ay = vertices[i + 1], az = vertices[i + 2];
    const bx = vertices[i + 3], by = vertices[i + 4], bz = vertices[i + 5];
    const cx = vertices[i + 6], cy = vertices[i + 7], cz = vertices[i + 8];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    for (let v = 0; v < 9; v += 3) {
      normals[i + v] += nx;
      normals[i + v + 1] += ny;
      normals[i + v + 2] += nz;
    }
  }
  for (let i = 0; i + 2 < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (length > 1e-8) {
      normals[i] /= length;
      normals[i + 1] /= length;
      normals[i + 2] /= length;
    } else {
      normals[i + 1] = 1;
    }
  }
  return normals;
}

interface Tangent extends LocalPoint {
  /**
   * Miter scale for lateral offsets at this point: 1/cos(half the turn
   * angle), so the road keeps its full width through a bend instead of
   * pinching on the outside of the corner. Clamped so very sharp turns
   * bevel instead of spiking.
   */
  miter: number;
}

const MAX_MITER_SCALE = 2;

function computeTangents(path: LocalPoint[]): Tangent[] {
  const tangents: Tangent[] = [];
  const n = path.length;
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) {
      const a = i === 0 ? path[0] : path[n - 2];
      const b = i === 0 ? path[1] : path[n - 1];
      const length = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      tangents.push({ x: (b.x - a.x) / length, z: (b.z - a.z) / length, miter: 1 });
      continue;
    }
    const ax = path[i + 1].x - path[i].x;
    const az = path[i + 1].z - path[i].z;
    const bx = path[i].x - path[i - 1].x;
    const bz = path[i].z - path[i - 1].z;
    const al = Math.hypot(ax, az) || 1;
    const bl = Math.hypot(bx, bz) || 1;
    const outX = ax / al, outZ = az / al;
    const inX = bx / bl, inZ = bz / bl;
    const sumX = outX + inX;
    const sumZ = outZ + inZ;
    const sumLength = Math.hypot(sumX, sumZ);
    if (sumLength < 1e-6) {
      // Hairpin reversal: the averaged direction vanishes. Keep the
      // incoming direction so offsets do not collapse to zero width.
      tangents.push({ x: inX, z: inZ, miter: 1 });
      continue;
    }
    const tx = sumX / sumLength;
    const tz = sumZ / sumLength;
    const cosHalfTurn = Math.max(1 / MAX_MITER_SCALE, tx * outX + tz * outZ);
    tangents.push({ x: tx, z: tz, miter: 1 / cosHalfTurn });
  }
  return tangents;
}

/**
 * Douglas-Peucker simplification for lower LODs (task 6.1: medium/far
 * roads get fewer vertices, not just fewer columns/markings). Endpoints
 * are always preserved so intersections still line up.
 */
export function simplifyPath(path: LocalPoint[], epsilon: number): LocalPoint[] {
  if (path.length <= 2 || epsilon <= 0) return path.map((p) => ({ ...p }));
  const keep = new Array<boolean>(path.length).fill(false);
  keep[0] = true;
  keep[path.length - 1] = true;
  const stack: [number, number][] = [[0, path.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop()!;
    const a = path[start];
    const b = path[end];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const length = Math.hypot(dx, dz);
    let maxDistance = 0;
    let maxIndex = -1;
    for (let i = start + 1; i < end; i++) {
      const distance =
        length < 1e-9
          ? Math.hypot(path[i].x - a.x, path[i].z - a.z)
          : Math.abs(dz * path[i].x - dx * path[i].z + b.x * a.z - b.z * a.x) / length;
      if (distance > maxDistance) {
        maxDistance = distance;
        maxIndex = i;
      }
    }
    if (maxIndex > 0 && maxDistance > epsilon) {
      keep[maxIndex] = true;
      stack.push([start, maxIndex], [maxIndex, end]);
    }
  }
  return path.filter((_, i) => keep[i]).map((p) => ({ ...p }));
}

/** Path simplification tolerance per LOD, in meters. */
const LOD_SIMPLIFY_EPSILON: Record<RoadLod, number> = {
  full: 0,
  medium: 0.35,
  far: 1.2,
};

function cumulativeDistances(path: LocalPoint[]): number[] {
  const result = [0];
  for (let i = 1; i < path.length; i++) {
    const dx = path[i].x - path[i - 1].x;
    const dz = path[i].z - path[i - 1].z;
    result.push(result[i - 1] + Math.hypot(dx, dz));
  }
  return result;
}

/**
 * Extend the first and last point by half the road width so connected
 * segments overlap at intersections (Requirement 4.6).
 */
function extendPathForIntersections(
  path: LocalPoint[],
  width: number,
  extendStart = true,
  extendEnd = true,
): LocalPoint[] {
  if (path.length < 2) return path.map((p) => ({ ...p }));
  const extended = path.map((p) => ({ ...p }));
  const pad = width / 2;
  const n = path.length;

  if (extendStart) {
    const firstDx = path[1].x - path[0].x;
    const firstDz = path[1].z - path[0].z;
    const firstLength = Math.hypot(firstDx, firstDz) || 1;
    extended[0].x -= (firstDx / firstLength) * pad;
    extended[0].z -= (firstDz / firstLength) * pad;
  }

  if (extendEnd) {
    const lastDx = path[n - 1].x - path[n - 2].x;
    const lastDz = path[n - 1].z - path[n - 2].z;
    const lastLength = Math.hypot(lastDx, lastDz) || 1;
    extended[n - 1].x += (lastDx / lastLength) * pad;
    extended[n - 1].z += (lastDz / lastLength) * pad;
  }

  return extended;
}

export class RoadGeometryGenerator {
  private converter = new CoordinateConverter();
  private asphaltMaterial: THREE.MeshStandardMaterial;
  private markingMaterial: THREE.MeshBasicMaterial;

  constructor() {
    this.asphaltMaterial = createAsphaltMaterial();
    this.markingMaterial = createMarkingMaterial();
  }

  setOrigin(origin: GeoPoint): void {
    this.converter.setOrigin(origin);
  }

  getConverter(): CoordinateConverter {
    return this.converter;
  }

  /** Release the standalone-mesh materials (and their texture). */
  dispose(): void {
    this.asphaltMaterial.map?.dispose();
    this.asphaltMaterial.bumpMap?.dispose();
    this.asphaltMaterial.dispose();
    this.markingMaterial.dispose();
  }

  /** Convert a segment's lng/lat path to local meters, removing duplicate points. */
  toLocalPath(coordinates: [number, number][]): LocalPoint[] {
    const path: LocalPoint[] = [];
    for (const coordinate of coordinates) {
      if (!coordinate || !Number.isFinite(coordinate[0]) || !Number.isFinite(coordinate[1])) continue;
      const point = this.converter.toLocal({ lng: coordinate[0], lat: coordinate[1] });
      if (!Number.isFinite(point.x) || !Number.isFinite(point.z)) continue;
      const last = path[path.length - 1];
      if (last && Math.hypot(point.x - last.x, point.z - last.z) < 0.05) continue;
      path.push(point);
    }
    return path;
  }

  /** UV coordinates for a road quad of the given length and width. */
  generateUVCoordinates(length: number, width: number): Float32Array {
    return new Float32Array([
      0, 0,
      length / UV_SCALE, 0,
      length / UV_SCALE, width / UV_SCALE,
      0, width / UV_SCALE,
    ]);
  }

  /** Generate a standalone Three.js road surface mesh. */
  generateRoadMesh(segment: RoadSegmentData, lod: RoadLod = 'full'): THREE.Mesh {
    const data = this.generateSurfaceData(segment, lod);
    return this.buildMesh(data, this.asphaltMaterial, true);
  }

  /** Generate a standalone Three.js lane marking mesh. */
  createLaneMarkings(segment: RoadSegmentData, lod: RoadLod = 'full'): THREE.Mesh {
    const data = this.generateMarkingData(segment, lod);
    const mesh = this.buildMesh(data, this.markingMaterial, false);
    mesh.renderOrder = 2;
    return mesh;
  }

  private buildMesh(data: RoadMeshData, material: THREE.Material, receiveShadow: boolean): THREE.Mesh {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
    geometry.setAttribute('color', new THREE.BufferAttribute(data.colors, 3));
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = receiveShadow;
    return mesh;
  }

  private columnsFor(width: number, lod: RoadLod): Column[] {
    if (lod === 'far') {
      return [
        { offset: -width / 2, ao: 1 },
        { offset: width / 2, ao: 1 },
      ];
    }
    const aoWidth = Math.min(AO_EDGE_WIDTH, width * 0.18);
    if (lod === 'medium') {
      return [
        { offset: -width / 2, ao: 0.72 },
        { offset: 0, ao: 1 },
        { offset: width / 2, ao: 0.72 },
      ];
    }
    return [
      { offset: -width / 2, ao: 0.66 },
      { offset: -(width / 2 - aoWidth), ao: 1 },
      { offset: width / 2 - aoWidth, ao: 1 },
      { offset: width / 2, ao: 0.66 },
    ];
  }

  /**
   * Generate the extruded road surface geometry for one segment.
   * Top surface is at ROAD_THICKNESS; near roads also get side walls down to
   * the ground so the road reads as a solid 3D object (Requirement 4.3).
   */
  generateSurfaceData(segment: RoadSegmentData, lod: RoadLod = 'full'): RoadMeshData {
    const rawPath = this.toLocalPath(segment.coordinates);
    if (rawPath.length < 2) return emptyMeshData();
    const basePath = simplifyPath(rawPath, LOD_SIMPLIFY_EPSILON[lod]);
    if (basePath.length < 2) return emptyMeshData();

    // Requirement 4.2 holds regardless of what width the data carried.
    const width = effectiveRoadWidth(segment.width);
    const extended = extendPathForIntersections(
      basePath,
      width,
      segment.extendStart ?? true,
      segment.extendEnd ?? true,
    );
    const columns = this.columnsFor(width, lod);
    const tangents = computeTangents(extended);
    const cumulative = cumulativeDistances(extended);
    const y = ROAD_THICKNESS;

    const positions: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];

    const vertexAt = (pointIndex: number, columnIndex: number): LocalPoint => {
      const point = extended[pointIndex];
      const tangent = tangents[pointIndex];
      const column = columns[columnIndex];
      // Left normal of tangent (tx, tz) is (-tz, tx). The miter scale
      // keeps the full road width through bends.
      const offset = column.offset * tangent.miter;
      return {
        x: point.x - tangent.z * offset,
        z: point.z + tangent.x * offset,
      };
    };

    const pushVertex = (point: LocalPoint, height: number, u: number, v: number, ao: number): void => {
      positions.push(point.x, height, point.z);
      uvs.push(u, v);
      colors.push(ao, ao, ao);
    };

    const widthHalf = width / 2;

    // Top surface strip
    for (let i = 0; i < extended.length - 1; i++) {
      const u0 = cumulative[i] / UV_SCALE;
      const u1 = cumulative[i + 1] / UV_SCALE;
      for (let c = 0; c < columns.length - 1; c++) {
        const a = vertexAt(i, c);
        const b = vertexAt(i, c + 1);
        const c2 = vertexAt(i + 1, c);
        const d = vertexAt(i + 1, c + 1);
        const vA = (columns[c].offset + widthHalf) / UV_SCALE;
        const vB = (columns[c + 1].offset + widthHalf) / UV_SCALE;
        const aoA = columns[c].ao;
        const aoB = columns[c + 1].ao;

        pushVertex(a, y, u0, vA, aoA);
        pushVertex(b, y, u0, vB, aoB);
        pushVertex(c2, y, u1, vA, aoA);

        pushVertex(b, y, u0, vB, aoB);
        pushVertex(d, y, u1, vB, aoB);
        pushVertex(c2, y, u1, vA, aoA);
      }
    }

    // Side walls at every LOD: Requirement 4.3 (visible thickness >= 0.1m)
    // applies to the whole rendered surface, not only near roads. Winding
    // flips per side so both walls' normals point outward.
    for (const columnIndex of [0, columns.length - 1]) {
      const outward = columnIndex === 0 ? 1 : -1;
      for (let i = 0; i < extended.length - 1; i++) {
        const topA = vertexAt(i, columnIndex);
        const topB = vertexAt(i + 1, columnIndex);
        const u0 = cumulative[i] / UV_SCALE;
        const u1 = cumulative[i + 1] / UV_SCALE;

        if (outward > 0) {
          pushVertex(topA, y, u0, 0, 0.55);
          pushVertex(topB, y, u1, 0, 0.55);
          pushVertex(topB, 0, u1, 0.05, 0.55);
          pushVertex(topA, y, u0, 0, 0.55);
          pushVertex(topB, 0, u1, 0.05, 0.55);
          pushVertex(topA, 0, u0, 0.05, 0.55);
        } else {
          pushVertex(topA, y, u0, 0, 0.55);
          pushVertex(topB, 0, u1, 0.05, 0.55);
          pushVertex(topB, y, u1, 0, 0.55);
          pushVertex(topA, y, u0, 0, 0.55);
          pushVertex(topA, 0, u0, 0.05, 0.55);
          pushVertex(topB, 0, u1, 0.05, 0.55);
        }
      }
    }

    // End caps so a road end (or a clipped render-radius end) reads as a
    // solid slab instead of a hollow shell.
    for (const pointIndex of [0, extended.length - 1]) {
      const left = vertexAt(pointIndex, 0);
      const right = vertexAt(pointIndex, columns.length - 1);
      const u = cumulative[pointIndex] / UV_SCALE;
      if (pointIndex === 0) {
        pushVertex(left, y, u, 0, 0.55);
        pushVertex(right, 0, u, 0.05, 0.55);
        pushVertex(right, y, u, 0, 0.55);
        pushVertex(left, y, u, 0, 0.55);
        pushVertex(left, 0, u, 0.05, 0.55);
        pushVertex(right, 0, u, 0.05, 0.55);
      } else {
        pushVertex(left, y, u, 0, 0.55);
        pushVertex(right, y, u, 0, 0.55);
        pushVertex(right, 0, u, 0.05, 0.55);
        pushVertex(left, y, u, 0, 0.55);
        pushVertex(right, 0, u, 0.05, 0.55);
        pushVertex(left, 0, u, 0.05, 0.55);
      }
    }

    const positionArray = new Float32Array(positions);
    return {
      positions: positionArray,
      normals: calculateRoadNormals(positionArray),
      uvs: new Float32Array(uvs),
      colors: new Float32Array(colors),
    };
  }

  /**
   * Generate lane marking geometry (Requirement 4.4 and 4.5):
   * - dashed yellow center line
   * - solid white edge lines
   * Far roads get no markings (level of detail).
   */
  generateMarkingData(segment: RoadSegmentData, lod: RoadLod = 'full'): RoadMeshData {
    if (lod === 'far') return emptyMeshData();
    const rawPath = this.toLocalPath(segment.coordinates);
    if (rawPath.length < 2) return emptyMeshData();
    const path = simplifyPath(rawPath, LOD_SIMPLIFY_EPSILON[lod]);
    if (path.length < 2) return emptyMeshData();

    const buffer: MarkingBuffer = { positions: [], uvs: [], colors: [] };
    const width = effectiveRoadWidth(segment.width);

    if (lod === 'full') {
      const tangents = computeTangents(path);
      const edgeOffset = Math.max(0.5, width / 2 - EDGE_LINE_INSET);
      const leftEdge = this.offsetPath(path, tangents, edgeOffset);
      const rightEdge = this.offsetPath(path, tangents, -edgeOffset);
      this.appendSolidLine(leftEdge, EDGE_LINE_WIDTH, MARKING_HEIGHT, EDGE_COLOR, buffer);
      this.appendSolidLine(rightEdge, EDGE_LINE_WIDTH, MARKING_HEIGHT, EDGE_COLOR, buffer);
      this.appendDashedLine(
        path,
        CENTER_DASH_LENGTH,
        CENTER_GAP_LENGTH,
        CENTER_LINE_WIDTH,
        MARKING_HEIGHT,
        CENTER_COLOR,
        buffer,
      );
    } else {
      this.appendDashedLine(
        path,
        MEDIUM_DASH_LENGTH,
        MEDIUM_GAP_LENGTH,
        CENTER_LINE_WIDTH,
        MARKING_HEIGHT,
        CENTER_COLOR,
        buffer,
      );
    }

    if (!buffer.positions.length) return emptyMeshData();

    const vertexCount = buffer.positions.length / 3;
    const normals = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      normals[i * 3 + 1] = 1;
    }

    return {
      positions: new Float32Array(buffer.positions),
      normals,
      uvs: new Float32Array(buffer.uvs),
      colors: new Float32Array(buffer.colors),
    };
  }

  private offsetPath(path: LocalPoint[], tangents: Tangent[], offset: number): LocalPoint[] {
    return path.map((point, index) => {
      const tangent = tangents[index];
      const scaled = offset * tangent.miter;
      return {
        x: point.x - tangent.z * scaled,
        z: point.z + tangent.x * scaled,
      };
    });
  }

  private appendQuad(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    width: number,
    y: number,
    color: [number, number, number],
    out: MarkingBuffer,
  ): void {
    const dx = bx - ax;
    const dz = bz - az;
    const length = Math.hypot(dx, dz);
    if (length < 1e-4) return;
    const nx = -dz / length;
    const nz = dx / length;
    const half = width / 2;

    const x0 = ax - nx * half, z0 = az - nz * half;
    const x1 = ax + nx * half, z1 = az + nz * half;
    const x2 = bx - nx * half, z2 = bz - nz * half;
    const x3 = bx + nx * half, z3 = bz + nz * half;

    const push = (x: number, z: number, u: number, v: number): void => {
      out.positions.push(x, y, z);
      out.uvs.push(u, v);
      out.colors.push(color[0], color[1], color[2]);
    };

    push(x0, z0, 0, 0);
    push(x2, z2, length, 0);
    push(x1, z1, 0, 1);

    push(x1, z1, 0, 1);
    push(x2, z2, length, 0);
    push(x3, z3, length, 1);
  }

  private appendSolidLine(
    path: LocalPoint[],
    width: number,
    y: number,
    color: [number, number, number],
    out: MarkingBuffer,
  ): void {
    // Build a continuous strip with per-point (mitered) normals. Independent
    // per-span quads leave wedge gaps on the outside of every bend.
    if (path.length < 2) return;
    const tangents = computeTangents(path);
    const half = width / 2;
    const cumulative = cumulativeDistances(path);
    const left: LocalPoint[] = [];
    const right: LocalPoint[] = [];
    for (let i = 0; i < path.length; i++) {
      const tangent = tangents[i];
      const offset = half * tangent.miter;
      left.push({ x: path[i].x - tangent.z * offset, z: path[i].z + tangent.x * offset });
      right.push({ x: path[i].x + tangent.z * offset, z: path[i].z - tangent.x * offset });
    }
    const push = (point: LocalPoint, u: number, v: number): void => {
      out.positions.push(point.x, y, point.z);
      out.uvs.push(u, v);
      out.colors.push(color[0], color[1], color[2]);
    };
    for (let i = 0; i < path.length - 1; i++) {
      push(left[i], cumulative[i], 0);
      push(left[i + 1], cumulative[i + 1], 0);
      push(right[i], cumulative[i], 1);
      push(right[i], cumulative[i], 1);
      push(left[i + 1], cumulative[i + 1], 0);
      push(right[i + 1], cumulative[i + 1], 1);
    }
  }

  private appendDashedLine(
    path: LocalPoint[],
    dashLength: number,
    gapLength: number,
    width: number,
    y: number,
    color: [number, number, number],
    out: MarkingBuffer,
  ): void {
    const cycle = dashLength + gapLength;
    let cyclePosition = 0;

    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i];
      const b = path[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const length = Math.hypot(dx, dz);
      if (length < 1e-4) continue;
      const dirX = dx / length;
      const dirZ = dz / length;

      let travelled = 0;
      let guard = 0;
      while (travelled < length && guard < 10000) {
        guard++;
        const inDash = cyclePosition < dashLength;
        const remainingInState = inDash ? dashLength - cyclePosition : cycle - cyclePosition;
        const step = Math.min(remainingInState, length - travelled);
        if (inDash && step > 0.05) {
          const startX = a.x + dirX * travelled;
          const startZ = a.z + dirZ * travelled;
          const endX = a.x + dirX * (travelled + step);
          const endZ = a.z + dirZ * (travelled + step);
          this.appendQuad(startX, startZ, endX, endZ, width, y, color, out);
        }
        travelled += step;
        cyclePosition = (cyclePosition + step) % cycle;
      }
    }
  }
}
