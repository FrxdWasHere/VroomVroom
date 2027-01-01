/**
 * RoadGeometryGenerator - Creates 3D road surfaces and lane markings.
 *
 * Surface: an extruded slab (top at ROAD_THICKNESS, side walls, end caps)
 * swept along the centerline with mitered joins at moderate bends and bevel
 * joins at sharp ones, so the road keeps its full width through corners
 * without spiking. Full/medium LOD centerlines are filleted at bends
 * (bounded deviation) so sparse tile polylines read as curves, not polygons.
 * The outer strip of the top surface is a slightly recessed, darkened gutter.
 *
 * Markings are lane-aware: edge lines, dashed/solid/double center lines,
 * white lane dividers, turn-lane yellows, and direction arrows on one-way
 * roads. Paint stops short of junction ends instead of running through the
 * junction box, and dash phase is anchored to world position so dashes line
 * up across chunk seams and tile splits instead of restarting per segment.
 */

import * as THREE from 'three';
import {
  CoordinateConverter,
  type GeoPoint,
  type LocalPoint,
} from '../utils/CoordinateConverter';
import { effectiveRoadWidth, lanesForWidth, type RoadSegmentData } from './RoadNetwork';
import { createAsphaltMaterial, createMarkingMaterial } from './RoadMaterial';

export type RoadLod = 'full' | 'medium' | 'far';

export interface RoadMeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
}

export const ROAD_THICKNESS = 0.12;
/** Paint height: 15mm above the slab top, clear of depth-precision fights
 *  at the grazing chase-camera angle (plus the marking polygon offset). */
export const MARKING_HEIGHT = 0.135;

const CENTER_DASH_LENGTH = 3;
const CENTER_GAP_LENGTH = 3;
const MEDIUM_DASH_LENGTH = 6;
const MEDIUM_GAP_LENGTH = 6;
const DIVIDER_DASH_LENGTH = 3;
const DIVIDER_GAP_LENGTH = 6;
const CENTER_LINE_WIDTH = 0.16;
const DOUBLE_LINE_OFFSET = 0.17;
const DOUBLE_LINE_WIDTH = 0.13;
const EDGE_LINE_WIDTH = 0.14;
const EDGE_LINE_INSET = 0.35;
const DIVIDER_LINE_WIDTH = 0.13;
const FAR_LINE_WIDTH = 0.2;
const ARROW_SPACING = 45;
const UV_SCALE = 6;
const AO_EDGE_WIDTH = 0.9;
const GUTTER_WIDTH = 0.45;
const GUTTER_DROP = 0.02;

const CENTER_COLOR: [number, number, number] = [1.0, 0.82, 0.18];
const EDGE_COLOR: [number, number, number] = [0.93, 0.94, 0.96];
const DIVIDER_COLOR: [number, number, number] = [0.87, 0.89, 0.91];
const FAR_CENTER_COLOR: [number, number, number] = [0.72, 0.6, 0.2];
const FAR_ONEWAY_COLOR: [number, number, number] = [0.68, 0.7, 0.72];

function emptyMeshData(): RoadMeshData {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    uvs: new Float32Array(0),
    colors: new Float32Array(0),
  };
}

/**
 * Compute per-vertex normals for non-indexed triangle soup. Each soup vertex
 * belongs to one triangle, so normals are flat per face (the slab top is
 * flat anyway; walls/caps/gutter get their true outward normals).
 * Degenerate triangles get an up normal instead of NaN.
 */
export function calculateRoadNormals(vertices: Float32Array): Float32Array {
  const normals = new Float32Array(vertices.length);
  for (let i = 0; i + 8 < vertices.length; i += 9) {
    const ax = vertices[i], ay = vertices[i + 1], az = vertices[i + 2];
    const bx = vertices[i + 3], by = vertices[i + 4], bz = vertices[i + 5];
    const cx = vertices[i + 6], cy = vertices[i + 7], cz = vertices[i + 8];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;

    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const length = Math.hypot(nx, ny, nz);
    if (length > 1e-12) {
      nx /= length;
      ny /= length;
      nz /= length;
    } else {
      nx = 0;
      ny = 1;
      nz = 0;
    }
    for (let v = 0; v < 9; v += 3) {
      normals[i + v] = nx;
      normals[i + v + 1] = ny;
      normals[i + v + 2] = nz;
    }
  }
  // Any trailing partial triangle still gets a sane up normal.
  for (let i = Math.floor(vertices.length / 9) * 9; i + 2 < normals.length; i += 3) {
    normals[i + 1] = 1;
  }
  return normals;
}

/**
 * Douglas-Peucker simplification for lower LODs (medium/far roads get fewer
 * vertices, not just fewer columns/markings). Endpoints are always preserved
 * so intersections still line up.
 */
export function simplifyPath(path: LocalPoint[], epsilon: number): LocalPoint[] {
  if (path.length <= 2 || !(epsilon > 0)) return path.map((p) => ({ ...p }));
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

/** Path simplification tolerance per LOD, in meters. Even full LOD drops
 *  sub-5cm jitter points, which only add degenerate spans. */
const LOD_SIMPLIFY_EPSILON: Record<RoadLod, number> = {
  full: 0.05,
  medium: 0.35,
  far: 1.2,
};

/** Max centerline deviation allowed when filleting a bend, per LOD. */
const LOD_FILLET_DEVIATION: Record<RoadLod, number> = {
  full: 0.3,
  medium: 0.5,
  far: 0,
};

function cumulativeDistances(path: LocalPoint[]): number[] {
  const result = [0];
  for (let i = 1; i < path.length; i++) {
    result.push(
      result[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z),
    );
  }
  return result;
}

function pathLength(path: LocalPoint[]): number {
  const cumulative = cumulativeDistances(path);
  return cumulative[cumulative.length - 1] ?? 0;
}

/**
 * Round off bends with a quadratic-Bezier fillet whose deviation from the
 * original vertex is bounded, so a sparse tile polyline through a curve
 * renders as a curve while staying within a few decimeters of the surveyed
 * centerline (physics keeps using the original line). Sharp corners
 * (junction turns) and short spans are left alone.
 */
function filletPath(
  path: LocalPoint[],
  maxDeviation: number,
  minRadius: number,
): LocalPoint[] {
  if (path.length < 3 || maxDeviation <= 0) return path;
  const result: LocalPoint[] = [{ ...path[0] }];
  for (let i = 1; i < path.length - 1; i++) {
    const prev = path[i - 1];
    const vertex = path[i];
    const next = path[i + 1];
    const inLength = Math.hypot(vertex.x - prev.x, vertex.z - prev.z);
    const outLength = Math.hypot(next.x - vertex.x, next.z - vertex.z);
    const inDir = { x: (vertex.x - prev.x) / (inLength || 1), z: (vertex.z - prev.z) / (inLength || 1) };
    const outDir = { x: (next.x - vertex.x) / (outLength || 1), z: (next.z - vertex.z) / (outLength || 1) };
    const cosAngle = Math.max(-1, Math.min(1, inDir.x * outDir.x + inDir.z * outDir.z));
    const angle = Math.acos(cosAngle);
    // Deviation of a tangent fillet trimmed `d` from the vertex:
    // d * (sec(angle/2) - 1) / tan(angle/2). Solve for the largest d that
    // keeps deviation within budget, capped so fillets on a shared span
    // cannot overlap (each takes at most 40% of the shorter span).
    const halfTan = Math.tan(angle / 2);
    const deviationPerTrim = halfTan > 1e-6 ? (1 / Math.cos(angle / 2) - 1) / halfTan : 0;
    let trim = Math.min(
      0.4 * Math.min(inLength, outLength),
      deviationPerTrim > 0 ? maxDeviation / deviationPerTrim : 0,
    );
    // A fillet whose radius is smaller than the road's half width folds the
    // inside edge of the slab/paint back on itself (flipped triangles, holes
    // at the bend). Widen the fillet to a safe radius, accepting a little
    // more centerline deviation; if the spans cannot afford it, skip.
    if (halfTan > 1e-6 && trim / halfTan < minRadius) {
      trim = minRadius * halfTan;
    }
    if (
      angle < 0.1 ||
      angle > 1.25 ||
      trim < 1.5 ||
      trim > 0.4 * Math.min(inLength, outLength) ||
      trim * deviationPerTrim > maxDeviation * 2.5
    ) {
      result.push({ ...vertex });
      continue;
    }
    const start = { x: vertex.x - inDir.x * trim, z: vertex.z - inDir.z * trim };
    const end = { x: vertex.x + outDir.x * trim, z: vertex.z + outDir.z * trim };
    result.push(start);
    for (const t of [0.25, 0.5, 0.75]) {
      const s = 1 - t;
      result.push({
        x: s * s * start.x + 2 * s * t * vertex.x + t * t * end.x,
        z: s * s * start.z + 2 * s * t * vertex.z + t * t * end.z,
      });
    }
    result.push(end);
  }
  result.push({ ...path[path.length - 1] });
  return result;
}

/**
 * A cross-section frame: where the road is, which way it runs, and how much
 * lateral offsets scale so the road keeps full width through a bend
 * (1/cos(half the turn angle)). Sharp turns emit two frames at the same
 * point (a bevel join) instead of one clamped miter, which would pinch the
 * outside of the corner and spike the inside.
 */
interface Frame {
  x: number;
  z: number;
  tx: number;
  tz: number;
  miter: number;
  /** Arc length along the path at this frame, for UVs. */
  arc: number;
}

const MAX_MITER_SCALE = 1.75;
const BEVEL_ANGLE = 1.0; // ~57 degrees

function buildFrames(path: LocalPoint[]): Frame[] {
  const frames: Frame[] = [];
  const n = path.length;
  const cumulative = cumulativeDistances(path);
  const spanDir = (i: number): { x: number; z: number } => {
    const dx = path[i + 1].x - path[i].x;
    const dz = path[i + 1].z - path[i].z;
    const length = Math.hypot(dx, dz) || 1;
    return { x: dx / length, z: dz / length };
  };
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) {
      const dir = spanDir(i === 0 ? 0 : n - 2);
      frames.push({ x: path[i].x, z: path[i].z, tx: dir.x, tz: dir.z, miter: 1, arc: cumulative[i] });
      continue;
    }
    const inDir = spanDir(i - 1);
    const outDir = spanDir(i);
    const cosAngle = Math.max(-1, Math.min(1, inDir.x * outDir.x + inDir.z * outDir.z));
    const angle = Math.acos(cosAngle);
    if (angle > BEVEL_ANGLE) {
      frames.push({ x: path[i].x, z: path[i].z, tx: inDir.x, tz: inDir.z, miter: 1, arc: cumulative[i] });
      frames.push({ x: path[i].x, z: path[i].z, tx: outDir.x, tz: outDir.z, miter: 1, arc: cumulative[i] });
      continue;
    }
    const sumX = inDir.x + outDir.x;
    const sumZ = inDir.z + outDir.z;
    const sumLength = Math.hypot(sumX, sumZ) || 1;
    const tx = sumX / sumLength;
    const tz = sumZ / sumLength;
    const cosHalf = Math.max(1 / MAX_MITER_SCALE, tx * outDir.x + tz * outDir.z);
    frames.push({ x: path[i].x, z: path[i].z, tx, tz, miter: 1 / cosHalf, arc: cumulative[i] });
  }
  return frames;
}

/** Point at a lateral offset from a frame. Positive offset is to the right
 *  of the direction of travel (local +z is south). */
function offsetPoint(frame: Frame, offset: number): LocalPoint {
  const scaled = offset * frame.miter;
  return { x: frame.x - frame.tz * scaled, z: frame.z + frame.tx * scaled };
}

/** Trim arc-length amounts off both ends of a polyline. */
function trimPath(path: LocalPoint[], trimStart: number, trimEnd: number): LocalPoint[] {
  const total = pathLength(path);
  const start = Math.max(0, Math.min(trimStart, total));
  const end = Math.max(start, total - Math.max(0, trimEnd));
  if (end - start < 0.1) return [];
  const cumulative = cumulativeDistances(path);
  const pointAt = (arc: number): LocalPoint => {
    for (let i = 1; i < path.length; i++) {
      if (arc <= cumulative[i]) {
        const span = cumulative[i] - cumulative[i - 1] || 1;
        const t = (arc - cumulative[i - 1]) / span;
        return {
          x: path[i - 1].x + (path[i].x - path[i - 1].x) * t,
          z: path[i - 1].z + (path[i].z - path[i - 1].z) * t,
        };
      }
    }
    return { ...path[path.length - 1] };
  };
  const result: LocalPoint[] = [pointAt(start)];
  for (let i = 0; i < path.length; i++) {
    if (cumulative[i] > start && cumulative[i] < end) result.push({ ...path[i] });
  }
  result.push(pointAt(end));
  return result;
}

/** Sample point + direction at an arc length along a polyline. */
function samplePath(
  path: LocalPoint[],
  cumulative: number[],
  arc: number,
): { point: LocalPoint; dir: LocalPoint } {
  for (let i = 1; i < path.length; i++) {
    if (arc <= cumulative[i] || i === path.length - 1) {
      const span = cumulative[i] - cumulative[i - 1] || 1;
      const t = Math.max(0, Math.min(1, (arc - cumulative[i - 1]) / span));
      const dx = path[i].x - path[i - 1].x;
      const dz = path[i].z - path[i - 1].z;
      const length = Math.hypot(dx, dz) || 1;
      return {
        point: { x: path[i - 1].x + dx * t, z: path[i - 1].z + dz * t },
        dir: { x: dx / length, z: dz / length },
      };
    }
  }
  return { point: { ...path[path.length - 1] }, dir: { x: 1, z: 0 } };
}

interface Column {
  offset: number;
  height: number;
  ao: number;
}

interface MarkingBuffer {
  positions: number[];
  uvs: number[];
  colors: number[];
}

interface PaintLine {
  offset: number;
  width: number;
  color: [number, number, number];
  dashLength: number; // 0 = solid
  gapLength: number;
}

export class RoadGeometryGenerator {
  private converter = new CoordinateConverter();
  private asphaltMaterial: THREE.MeshStandardMaterial;
  private markingMaterial: THREE.MeshBasicMaterial;
  /**
   * Prepared-centerline memo keyed by segment object identity. The manager
   * asks for surface then markings of the same segment object back to back;
   * without this, conversion/simplification/filleting ran twice per road.
   * Validated against the converter origin so a recenter cannot serve a
   * path in the old frame.
   */
  private pathCache = new WeakMap<
    RoadSegmentData,
    { originLng: number; originLat: number; width: number; paths: Partial<Record<RoadLod, LocalPoint[]>> }
  >();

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
    this.pathCache = new WeakMap();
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

  /** Centerline in local meters, simplified + filleted for the LOD. */
  private preparePath(segment: RoadSegmentData, lod: RoadLod, width: number): LocalPoint[] {
    const origin = this.converter.getOrigin();
    let entry = this.pathCache.get(segment);
    if (
      !entry ||
      entry.originLng !== origin.lng ||
      entry.originLat !== origin.lat ||
      entry.width !== width
    ) {
      entry = { originLng: origin.lng, originLat: origin.lat, width, paths: {} };
      this.pathCache.set(segment, entry);
    }
    const cached = entry.paths[lod];
    if (cached) return cached;
    const raw = this.toLocalPath(segment.coordinates);
    const simplified = simplifyPath(raw, LOD_SIMPLIFY_EPSILON[lod]);
    const prepared = filletPath(
      simplified,
      LOD_FILLET_DEVIATION[lod],
      width * 0.85 + 1,
    );
    entry.paths[lod] = prepared;
    return prepared;
  }

  private columnsFor(width: number, lod: RoadLod): Column[] {
    const half = width / 2;
    const top = ROAD_THICKNESS;
    if (lod === 'far') {
      return [
        { offset: -half, height: top, ao: 0.92 },
        { offset: half, height: top, ao: 0.92 },
      ];
    }
    if (lod === 'medium') {
      return [
        { offset: -half, height: top, ao: 0.74 },
        { offset: 0, height: top, ao: 1 },
        { offset: half, height: top, ao: 0.74 },
      ];
    }
    // Full: recessed dark gutter at each edge, AO ramp, bright crown center.
    const gutter = Math.min(GUTTER_WIDTH, width * 0.08);
    const aoWidth = Math.min(AO_EDGE_WIDTH, width * 0.18);
    return [
      { offset: -half, height: top - GUTTER_DROP, ao: 0.58 },
      { offset: -half + gutter, height: top - GUTTER_DROP * 0.3, ao: 0.82 },
      { offset: -half + aoWidth, height: top, ao: 0.97 },
      { offset: 0, height: top, ao: 1 },
      { offset: half - aoWidth, height: top, ao: 0.97 },
      { offset: half - gutter, height: top - GUTTER_DROP * 0.3, ao: 0.82 },
      { offset: half, height: top - GUTTER_DROP, ao: 0.58 },
    ];
  }

  /**
   * Generate the extruded road surface geometry for one segment. Top surface
   * is at ROAD_THICKNESS (gutter strips slightly lower); side walls and end
   * caps close the slab so it reads as a solid object from the low camera.
   * Junction ends extend by half the width so crossing roads overlap with
   * no gap; the manager separates overlapping slabs in Y so they never
   * z-fight.
   */
  generateSurfaceData(segment: RoadSegmentData, lod: RoadLod = 'full'): RoadMeshData {
    const width = effectiveRoadWidth(segment.width);
    const basePath = this.preparePath(segment, lod, width);
    if (basePath.length < 2) return emptyMeshData();
    const half = width / 2;

    const extendStart =
      segment.extendStartMeters ?? ((segment.extendStart ?? true) ? half : 0);
    const extendEnd =
      segment.extendEndMeters ?? ((segment.extendEnd ?? true) ? half : 0);
    const path = basePath.map((p) => ({ ...p }));
    if (extendStart > 0) {
      const dx = path[1].x - path[0].x;
      const dz = path[1].z - path[0].z;
      const length = Math.hypot(dx, dz) || 1;
      path[0].x -= (dx / length) * extendStart;
      path[0].z -= (dz / length) * extendStart;
    }
    if (extendEnd > 0) {
      const n = path.length;
      const dx = path[n - 1].x - path[n - 2].x;
      const dz = path[n - 1].z - path[n - 2].z;
      const length = Math.hypot(dx, dz) || 1;
      path[n - 1].x += (dx / length) * extendEnd;
      path[n - 1].z += (dz / length) * extendEnd;
    }

    const columns = this.columnsFor(width, lod);
    const frames = buildFrames(path);

    const positions: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const pushVertex = (point: LocalPoint, height: number, u: number, v: number, ao: number): void => {
      positions.push(point.x, height, point.z);
      uvs.push(u, v);
      colors.push(ao, ao, ao);
    };

    // Top surface strip between consecutive frames.
    for (let f = 0; f < frames.length - 1; f++) {
      const frameA = frames[f];
      const frameB = frames[f + 1];
      const u0 = frameA.arc / UV_SCALE;
      const u1 = frameB.arc / UV_SCALE;
      for (let c = 0; c < columns.length - 1; c++) {
        const colA = columns[c];
        const colB = columns[c + 1];
        const a = offsetPoint(frameA, colA.offset);
        const b = offsetPoint(frameA, colB.offset);
        const c2 = offsetPoint(frameB, colA.offset);
        const d = offsetPoint(frameB, colB.offset);
        const vA = (colA.offset + half) / UV_SCALE;
        const vB = (colB.offset + half) / UV_SCALE;

        pushVertex(a, colA.height, u0, vA, colA.ao);
        pushVertex(b, colB.height, u0, vB, colB.ao);
        pushVertex(c2, colA.height, u1, vA, colA.ao);

        pushVertex(b, colB.height, u0, vB, colB.ao);
        pushVertex(d, colB.height, u1, vB, colB.ao);
        pushVertex(c2, colA.height, u1, vA, colA.ao);
      }
    }

    // Side walls. Winding flips per side so both normals point outward.
    for (const columnIndex of [0, columns.length - 1]) {
      const column = columns[columnIndex];
      const outward = columnIndex === 0 ? 1 : -1;
      for (let f = 0; f < frames.length - 1; f++) {
        const topA = offsetPoint(frames[f], column.offset);
        const topB = offsetPoint(frames[f + 1], column.offset);
        const u0 = frames[f].arc / UV_SCALE;
        const u1 = frames[f + 1].arc / UV_SCALE;
        if (outward > 0) {
          pushVertex(topA, column.height, u0, 0, 0.5);
          pushVertex(topB, column.height, u1, 0, 0.5);
          pushVertex(topB, 0, u1, 0.05, 0.5);
          pushVertex(topA, column.height, u0, 0, 0.5);
          pushVertex(topB, 0, u1, 0.05, 0.5);
          pushVertex(topA, 0, u0, 0.05, 0.5);
        } else {
          pushVertex(topA, column.height, u0, 0, 0.5);
          pushVertex(topB, 0, u1, 0.05, 0.5);
          pushVertex(topB, column.height, u1, 0, 0.5);
          pushVertex(topA, column.height, u0, 0, 0.5);
          pushVertex(topA, 0, u0, 0.05, 0.5);
          pushVertex(topB, 0, u1, 0.05, 0.5);
        }
      }
    }

    // End caps following the column profile, so a road end (or a clipped
    // render-radius end) reads as a solid slab instead of a hollow shell.
    for (const frameIndex of [0, frames.length - 1]) {
      const frame = frames[frameIndex];
      const isStart = frameIndex === 0;
      const u = frame.arc / UV_SCALE;
      for (let c = 0; c < columns.length - 1; c++) {
        const colA = columns[c];
        const colB = columns[c + 1];
        const topA = offsetPoint(frame, colA.offset);
        const topB = offsetPoint(frame, colB.offset);
        const vA = (colA.offset + half) / UV_SCALE;
        const vB = (colB.offset + half) / UV_SCALE;
        if (isStart) {
          pushVertex(topA, colA.height, u, vA, 0.5);
          pushVertex(topB, 0, u, vB, 0.5);
          pushVertex(topB, colB.height, u, vB, 0.5);
          pushVertex(topA, colA.height, u, vA, 0.5);
          pushVertex(topA, 0, u, vA, 0.5);
          pushVertex(topB, 0, u, vB, 0.5);
        } else {
          pushVertex(topA, colA.height, u, vA, 0.5);
          pushVertex(topB, colB.height, u, vB, 0.5);
          pushVertex(topB, 0, u, vB, 0.5);
          pushVertex(topA, colA.height, u, vA, 0.5);
          pushVertex(topB, 0, u, vB, 0.5);
          pushVertex(topA, 0, u, vA, 0.5);
        }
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

  /** Lane count the painter should use, reconciled with the actual width. */
  private markingLanes(segment: RoadSegmentData, width: number): number {
    const raw =
      segment.lanes !== undefined && Number.isFinite(segment.lanes)
        ? Math.round(segment.lanes)
        : lanesForWidth(width);
    const maxByWidth = Math.max(1, Math.floor(width / 2.4));
    return Math.max(1, Math.min(6, raw, Math.max(raw >= 2 ? 2 : 1, maxByWidth)));
  }

  /**
   * The paint layout for a road: which lines, where, solid or dashed.
   * Two-way roads get yellow center treatment (dashed, double solid on
   * 4+ lanes, solid pair around a center turn lane on odd lane counts);
   * one-way roads get white dividers only — a yellow center line on a
   * one-way street is a lie about opposing traffic.
   */
  private paintLayout(segment: RoadSegmentData, width: number, lod: RoadLod): PaintLine[] {
    const half = width / 2;
    const oneway = segment.oneway === true;
    if (lod === 'far') {
      // One muted center stripe: cheap, and distant roads stay readable
      // instead of dissolving into bare slabs.
      return [{
        offset: 0,
        width: FAR_LINE_WIDTH,
        color: oneway ? FAR_ONEWAY_COLOR : FAR_CENTER_COLOR,
        dashLength: 0,
        gapLength: 0,
      }];
    }

    const lanes = this.markingLanes(segment, width);
    const laneWidth = width / lanes;
    const lines: PaintLine[] = [];
    const edgeOffset = Math.max(0.5, half - EDGE_LINE_INSET);
    lines.push(
      { offset: -edgeOffset, width: EDGE_LINE_WIDTH, color: EDGE_COLOR, dashLength: 0, gapLength: 0 },
      { offset: edgeOffset, width: EDGE_LINE_WIDTH, color: EDGE_COLOR, dashLength: 0, gapLength: 0 },
    );

    const centerDash = lod === 'medium' ? MEDIUM_DASH_LENGTH : CENTER_DASH_LENGTH;
    const centerGap = lod === 'medium' ? MEDIUM_GAP_LENGTH : CENTER_GAP_LENGTH;

    if (!oneway) {
      if (lanes >= 4 && lanes % 2 === 0) {
        lines.push(
          { offset: -DOUBLE_LINE_OFFSET, width: DOUBLE_LINE_WIDTH, color: CENTER_COLOR, dashLength: 0, gapLength: 0 },
          { offset: DOUBLE_LINE_OFFSET, width: DOUBLE_LINE_WIDTH, color: CENTER_COLOR, dashLength: 0, gapLength: 0 },
        );
      } else if (lanes % 2 === 0 || lanes === 1) {
        lines.push({
          offset: 0, width: CENTER_LINE_WIDTH, color: CENTER_COLOR,
          dashLength: centerDash, gapLength: centerGap,
        });
      }
      // Odd lane counts >= 3: the center lane is a turn lane; its edges are
      // the solid yellows added with the boundaries below.
    }

    if (lod === 'full') {
      for (let k = 1; k < lanes; k++) {
        const offset = -half + k * laneWidth;
        if (!oneway && Math.abs(offset) < 0.35) continue; // center handled above
        const isTurnLaneEdge =
          !oneway && lanes >= 3 && lanes % 2 === 1 && Math.abs(Math.abs(offset) - laneWidth / 2) < 0.01;
        lines.push(
          isTurnLaneEdge
            ? { offset, width: CENTER_LINE_WIDTH, color: CENTER_COLOR, dashLength: 0, gapLength: 0 }
            : {
                offset, width: DIVIDER_LINE_WIDTH, color: DIVIDER_COLOR,
                dashLength: DIVIDER_DASH_LENGTH, gapLength: DIVIDER_GAP_LENGTH,
              },
        );
      }
    }
    return lines;
  }

  /**
   * Generate lane marking geometry. Paint is inset from junction ends
   * (extendable ends) by roughly half the road width so lines stop at the
   * junction box instead of crossing it; clipped/chunk ends paint right up
   * to the seam so continuity is preserved.
   */
  generateMarkingData(segment: RoadSegmentData, lod: RoadLod = 'full'): RoadMeshData {
    const width = effectiveRoadWidth(segment.width);
    const basePath = this.preparePath(segment, lod, width);
    if (basePath.length < 2) return emptyMeshData();
    const total = pathLength(basePath);
    if (total < 0.5) return emptyMeshData();

    const junctionInset = Math.min(width / 2, total * 0.3);
    const trimStart = (segment.extendStart ?? true) ? junctionInset : 0;
    const trimEnd = (segment.extendEnd ?? true) ? junctionInset : 0;
    const path = trimPath(basePath, trimStart, trimEnd);
    if (path.length < 2) return emptyMeshData();

    const frames = buildFrames(path);
    const buffer: MarkingBuffer = { positions: [], uvs: [], colors: [] };
    for (const line of this.paintLayout(segment, width, lod)) {
      if (line.dashLength > 0) {
        const offsetPath = frames.map((frame) => offsetPoint(frame, line.offset));
        this.appendDashedLine(offsetPath, line, buffer);
      } else {
        this.appendSolidLine(frames, line, buffer);
      }
    }

    if (lod === 'full' && segment.oneway === true) {
      this.appendDirectionArrows(path, segment, width, buffer);
    }

    if (!buffer.positions.length) return emptyMeshData();
    const vertexCount = buffer.positions.length / 3;
    const normals = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) normals[i * 3 + 1] = 1;
    return {
      positions: new Float32Array(buffer.positions),
      normals,
      uvs: new Float32Array(buffer.uvs),
      colors: new Float32Array(buffer.colors),
    };
  }

  /** Continuous mitered strip for a solid paint line. */
  private appendSolidLine(frames: Frame[], line: PaintLine, out: MarkingBuffer): void {
    const halfWidth = line.width / 2;
    const push = (point: LocalPoint, u: number, v: number): void => {
      out.positions.push(point.x, MARKING_HEIGHT, point.z);
      out.uvs.push(u, v);
      out.colors.push(line.color[0], line.color[1], line.color[2]);
    };
    for (let f = 0; f < frames.length - 1; f++) {
      const aRight = offsetPoint(frames[f], line.offset + halfWidth);
      const aLeft = offsetPoint(frames[f], line.offset - halfWidth);
      const bRight = offsetPoint(frames[f + 1], line.offset + halfWidth);
      const bLeft = offsetPoint(frames[f + 1], line.offset - halfWidth);
      const u0 = frames[f].arc;
      const u1 = frames[f + 1].arc;
      push(aRight, u0, 1);
      push(bRight, u1, 1);
      push(aLeft, u0, 0);
      push(aLeft, u0, 0);
      push(bRight, u1, 1);
      push(bLeft, u1, 0);
    }
  }

  /**
   * Dashed paint along an offset polyline. Dash phase is anchored to the
   * world projection of the line start, so a dash pattern continues across
   * chunk seams and tile splits on a straight road instead of restarting
   * (and visibly crawling) at every segment boundary.
   */
  private appendDashedLine(path: LocalPoint[], line: PaintLine, out: MarkingBuffer): void {
    const cycle = line.dashLength + line.gapLength;
    let cyclePosition = 0;
    if (path.length >= 2) {
      const dx = path[1].x - path[0].x;
      const dz = path[1].z - path[0].z;
      const length = Math.hypot(dx, dz) || 1;
      const projection = (path[0].x * dx + path[0].z * dz) / length;
      cyclePosition = ((projection % cycle) + cycle) % cycle;
    }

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
        const inDash = cyclePosition < line.dashLength;
        const remainingInState = inDash ? line.dashLength - cyclePosition : cycle - cyclePosition;
        const step = Math.min(remainingInState, length - travelled);
        if (inDash && step > 0.05) {
          this.appendPaintQuad(
            a.x + dirX * travelled,
            a.z + dirZ * travelled,
            a.x + dirX * (travelled + step),
            a.z + dirZ * (travelled + step),
            line,
            out,
          );
        }
        travelled += step;
        cyclePosition = (cyclePosition + step) % cycle;
      }
    }
  }

  /** One dash quad with square caps (extended half a line-width each end)
   *  so consecutive dashes on a bend meet without wedge gaps. */
  private appendPaintQuad(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    line: PaintLine,
    out: MarkingBuffer,
  ): void {
    const dx = bx - ax;
    const dz = bz - az;
    const length = Math.hypot(dx, dz);
    if (length < 1e-4) return;
    const dirX = dx / length;
    const dirZ = dz / length;
    // Right-hand normal of travel direction.
    const nx = -dirZ;
    const nz = dirX;
    const half = line.width / 2;
    const cap = half;
    const startX = ax - dirX * cap;
    const startZ = az - dirZ * cap;
    const endX = bx + dirX * cap;
    const endZ = bz + dirZ * cap;

    const corners: [number, number, number, number][] = [
      [startX - nx * half, startZ - nz * half, 0, 0],
      [startX + nx * half, startZ + nz * half, 0, 1],
      [endX + nx * half, endZ + nz * half, length, 1],
      [endX - nx * half, endZ - nz * half, length, 0],
    ];
    const push = (corner: [number, number, number, number]): void => {
      out.positions.push(corner[0], MARKING_HEIGHT, corner[1]);
      out.uvs.push(corner[2], corner[3]);
      out.colors.push(line.color[0], line.color[1], line.color[2]);
    };
    // Winding verified for an up-facing normal in local space (x east,
    // z south): right rail first, then left.
    push(corners[1]);
    push(corners[2]);
    push(corners[0]);
    push(corners[0]);
    push(corners[2]);
    push(corners[3]);
  }

  /**
   * Direction arrows in each lane of a one-way road, spaced along the road
   * with world-anchored phase like the dashes. This is the clearest possible
   * signal of legal direction at driving speed.
   */
  private appendDirectionArrows(
    path: LocalPoint[],
    segment: RoadSegmentData,
    width: number,
    out: MarkingBuffer,
  ): void {
    const cumulative = cumulativeDistances(path);
    const total = cumulative[cumulative.length - 1];
    if (total < 8) return;
    const lanes = this.markingLanes(segment, width);
    const laneWidth = width / lanes;
    const laneCenters: number[] = [];
    for (let k = 0; k < lanes; k++) laneCenters.push(-width / 2 + (k + 0.5) * laneWidth);

    // Anchor spacing to world projection of the path start.
    const firstDir = samplePath(path, cumulative, 0).dir;
    const projection = path[0].x * firstDir.x + path[0].z * firstDir.z;
    let arc = ((ARROW_SPACING / 2 - projection) % ARROW_SPACING + ARROW_SPACING) % ARROW_SPACING;
    if (arc < 4) arc += ARROW_SPACING;
    const positions: number[] = [];
    for (; arc < total - 4; arc += ARROW_SPACING) positions.push(arc);
    if (positions.length === 0 && total > 24) positions.push(total / 2);

    // Arrow outline in (along, right) coordinates: shaft quad + head.
    const shaftHalf = 0.23;
    const headHalf = Math.min(0.68, laneWidth * 0.32);
    const outline: [number, number][][] = [
      // Shaft, wound for an up normal (see appendPaintQuad).
      [[-1.7, shaftHalf], [0.35, shaftHalf], [-1.7, -shaftHalf]],
      [[-1.7, -shaftHalf], [0.35, shaftHalf], [0.35, -shaftHalf]],
      // Head.
      [[0.35, headHalf], [1.7, 0], [0.35, -headHalf]],
    ];

    for (const at of positions) {
      const { point, dir } = samplePath(path, cumulative, at);
      const rightX = -dir.z;
      const rightZ = dir.x;
      for (const center of laneCenters) {
        const cx = point.x + rightX * center;
        const cz = point.z + rightZ * center;
        for (const triangle of outline) {
          for (const [along, across] of triangle) {
            out.positions.push(
              cx + dir.x * along + rightX * across,
              MARKING_HEIGHT + 0.001,
              cz + dir.z * along + rightZ * across,
            );
            out.uvs.push(along, across);
            out.colors.push(EDGE_COLOR[0], EDGE_COLOR[1], EDGE_COLOR[2]);
          }
        }
      }
    }
  }
}
