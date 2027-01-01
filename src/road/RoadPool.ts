/**
 * RoadPool - Reusable pool of road meshes with fixed-capacity vertex buffers.
 *
 * Meshes and GPU buffers are allocated once and their vertex data is updated
 * in place instead of creating and destroying geometry every refresh.
 * Buffers grow (never truncate) when a segment needs more room, and shrink
 * back when a slot that once held a huge segment is reused for small ones,
 * so one outlier road cannot pin megabytes of GPU buffer for the session.
 */

import * as THREE from 'three';
import type { RoadMeshData } from './RoadGeometryGenerator';

/**
 * Initial per-slot capacities. Sized for a typical chunked segment (the
 * manager caps pieces at ~150m) so 150 slots do not pre-allocate tens of
 * megabytes; slots that need more grow on demand.
 */
export const SURFACE_VERTEX_CAPACITY = 1280;
export const MARKING_VERTEX_CAPACITY = 1536;

export interface PooledMeshOptions {
  receiveShadow?: boolean;
  castShadow?: boolean;
  renderOrder?: number;
}

const ATTRIBUTE_SPECS = [
  ['position', 3],
  ['normal', 3],
  ['uv', 2],
  ['color', 3],
] as const;

type AttributeName = (typeof ATTRIBUTE_SPECS)[number][0];

export class PooledMesh {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  /** Current vertex capacity; grows/shrinks with the data it is fed. */
  capacity: number;

  private readonly initialCapacity: number;
  private arrays: Record<AttributeName, Float32Array>;
  private attributes: Record<AttributeName, THREE.BufferAttribute>;
  private hasData = false;
  private visible = true;
  private vertexCount = 0;

  constructor(material: THREE.Material, capacity: number, options: PooledMeshOptions = {}) {
    this.initialCapacity = Math.max(3, Math.floor(capacity) || 3);
    this.capacity = this.initialCapacity;
    this.arrays = this.allocateArrays(this.capacity);
    this.attributes = this.allocateAttributes(this.arrays);

    this.geometry = new THREE.BufferGeometry();
    for (const [name] of ATTRIBUTE_SPECS) {
      this.geometry.setAttribute(name, this.attributes[name]);
    }
    this.geometry.setDrawRange(0, 0);
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0);
    this.geometry.boundingBox = new THREE.Box3();

    this.mesh = new THREE.Mesh(this.geometry, material);
    // The manager frustum-culls slots itself with chunk-level spheres;
    // Three.js culling on top would use the geometry sphere in local space
    // and double-cull incorrectly under the group offset.
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = options.castShadow ?? false;
    this.mesh.receiveShadow = options.receiveShadow ?? false;
    this.mesh.renderOrder = options.renderOrder ?? 0;
    this.mesh.visible = false;
  }

  getVertexCount(): number {
    return this.vertexCount;
  }

  private allocateArrays(capacity: number): Record<AttributeName, Float32Array> {
    return {
      position: new Float32Array(capacity * 3),
      normal: new Float32Array(capacity * 3),
      uv: new Float32Array(capacity * 2),
      color: new Float32Array(capacity * 3),
    };
  }

  private allocateAttributes(
    arrays: Record<AttributeName, Float32Array>,
  ): Record<AttributeName, THREE.BufferAttribute> {
    const attributes = {} as Record<AttributeName, THREE.BufferAttribute>;
    for (const [name, itemSize] of ATTRIBUTE_SPECS) {
      const attribute = new THREE.BufferAttribute(arrays[name], itemSize);
      attribute.setUsage(THREE.DynamicDrawUsage);
      attributes[name] = attribute;
    }
    return attributes;
  }

  /** Replace all buffers at a new capacity, releasing the old GPU buffers. */
  private resize(capacity: number): void {
    this.geometry.dispose();
    this.capacity = capacity;
    this.arrays = this.allocateArrays(capacity);
    this.attributes = this.allocateAttributes(this.arrays);
    for (const [name] of ATTRIBUTE_SPECS) {
      this.geometry.setAttribute(name, this.attributes[name]);
    }
  }

  /**
   * Copy road mesh data into the pooled buffers. Buffers are reused in
   * place; they only reallocate when data exceeds capacity (growing instead
   * of truncating — silent truncation cuts long/curvy roads off
   * mid-segment) or when capacity has ballooned far past the data.
   * Returns false, leaving the slot empty, for empty or non-finite data.
   */
  setData(data: RoadMeshData): boolean {
    // Whole triangles only: a partial triangle in the draw range is waste.
    const vertexCount =
      Math.floor(
        Math.min(
          Math.floor(data.positions.length / 3),
          Math.floor(data.uvs.length / 2),
          Math.floor(data.colors.length / 3),
          Math.floor(data.normals.length / 3),
        ) / 3,
      ) * 3;
    if (vertexCount <= 0) {
      this.clear();
      return false;
    }

    // Validate + measure before touching the buffers, so bad data cannot
    // leave a half-written slot behind. A single NaN vertex would poison
    // the bounding sphere and make the mesh vanish (or worse, smear).
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < vertexCount * 3; i += 3) {
      const x = data.positions[i], y = data.positions[i + 1], z = data.positions[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        this.clear();
        return false;
      }
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    if (vertexCount > this.capacity) {
      let capacity = this.capacity;
      while (capacity < vertexCount) capacity *= 2;
      this.resize(capacity);
    } else if (
      this.capacity > this.initialCapacity * 4 &&
      vertexCount * 4 < this.capacity
    ) {
      // A slot that once held a monster segment should not keep its huge
      // buffers forever once it is back to carrying ordinary roads.
      let capacity = this.initialCapacity;
      while (capacity < vertexCount) capacity *= 2;
      this.resize(capacity);
    }

    this.arrays.position.set(data.positions.subarray(0, vertexCount * 3));
    this.arrays.normal.set(data.normals.subarray(0, vertexCount * 3));
    this.arrays.uv.set(data.uvs.subarray(0, vertexCount * 2));
    this.arrays.color.set(data.colors.subarray(0, vertexCount * 3));

    // Upload only the used range, not the whole capacity buffer.
    for (const [name, itemSize] of ATTRIBUTE_SPECS) {
      const attribute = this.attributes[name];
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, vertexCount * itemSize);
      attribute.needsUpdate = true;
    }

    // Tight bounds for raycasting / any consumer that enables Three.js
    // frustum culling: AABB center, radius = farthest actual vertex (the
    // AABB half-diagonal overestimates badly on diagonal roads).
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const centerZ = (minZ + maxZ) / 2;
    let radiusSq = 0;
    for (let i = 0; i < vertexCount * 3; i += 3) {
      const dx = data.positions[i] - centerX;
      const dy = data.positions[i + 1] - centerY;
      const dz = data.positions[i + 2] - centerZ;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > radiusSq) radiusSq = distSq;
    }
    const sphere = this.geometry.boundingSphere ?? new THREE.Sphere();
    sphere.center.set(centerX, centerY, centerZ);
    sphere.radius = Math.sqrt(radiusSq);
    this.geometry.boundingSphere = sphere;
    const box = this.geometry.boundingBox ?? new THREE.Box3();
    box.min.set(minX, minY, minZ);
    box.max.set(maxX, maxY, maxZ);
    this.geometry.boundingBox = box;

    this.geometry.setDrawRange(0, vertexCount);
    this.vertexCount = vertexCount;
    this.hasData = true;
    this.mesh.visible = this.visible;
    return true;
  }

  /** Hide the mesh and release its draw range. Also resets culling state,
   *  so a reused slot is not stuck hidden by a previous cull. */
  clear(): void {
    this.hasData = false;
    this.visible = true;
    this.vertexCount = 0;
    this.geometry.setDrawRange(0, 0);
    if (this.geometry.boundingSphere) this.geometry.boundingSphere.radius = 0;
    if (this.geometry.boundingBox) this.geometry.boundingBox.makeEmpty();
    this.mesh.visible = false;
  }

  /** Toggle culling visibility without touching the stored data. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.mesh.visible = visible && this.hasData;
  }

  /** Dispose GPU buffers. The material is shared across the pool and is
   *  owned/disposed by the caller (RoadManager), not here. */
  dispose(): void {
    this.geometry.dispose();
  }
}
