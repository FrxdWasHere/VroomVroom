/**
 * RoadPool - Reusable pool of road meshes with fixed-capacity vertex buffers.
 *
 * Implements task 3.5 (road segment pooling): meshes and GPU buffers are
 * allocated once and their vertex data is updated in place instead of
 * creating and destroying geometry every refresh.
 */

import * as THREE from 'three';
import type { RoadMeshData } from './RoadGeometryGenerator';

export const SURFACE_VERTEX_CAPACITY = 1600;
export const MARKING_VERTEX_CAPACITY = 3600;

export interface PooledMeshOptions {
  receiveShadow?: boolean;
  castShadow?: boolean;
  renderOrder?: number;
}

export class PooledMesh {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  /** Current vertex capacity; grows (never shrinks) when data exceeds it. */
  capacity: number;

  private positionArray: Float32Array;
  private normalArray: Float32Array;
  private uvArray: Float32Array;
  private colorArray: Float32Array;
  private positionAttribute: THREE.BufferAttribute;
  private normalAttribute: THREE.BufferAttribute;
  private uvAttribute: THREE.BufferAttribute;
  private colorAttribute: THREE.BufferAttribute;
  private hasData = false;
  private visible = true;
  private vertexCount = 0;

  constructor(material: THREE.Material, capacity: number, options: PooledMeshOptions = {}) {
    this.capacity = Math.max(3, Math.floor(capacity));
    this.positionArray = new Float32Array(this.capacity * 3);
    this.normalArray = new Float32Array(this.capacity * 3);
    this.uvArray = new Float32Array(this.capacity * 2);
    this.colorArray = new Float32Array(this.capacity * 3);

    this.positionAttribute = new THREE.BufferAttribute(this.positionArray, 3);
    this.normalAttribute = new THREE.BufferAttribute(this.normalArray, 3);
    this.uvAttribute = new THREE.BufferAttribute(this.uvArray, 2);
    this.colorAttribute = new THREE.BufferAttribute(this.colorArray, 3);
    this.positionAttribute.setUsage(THREE.DynamicDrawUsage);
    this.normalAttribute.setUsage(THREE.DynamicDrawUsage);
    this.uvAttribute.setUsage(THREE.DynamicDrawUsage);
    this.colorAttribute.setUsage(THREE.DynamicDrawUsage);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', this.positionAttribute);
    this.geometry.setAttribute('normal', this.normalAttribute);
    this.geometry.setAttribute('uv', this.uvAttribute);
    this.geometry.setAttribute('color', this.colorAttribute);
    this.geometry.setDrawRange(0, 0);
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0);

    this.mesh = new THREE.Mesh(this.geometry, material);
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

  /**
   * Copy road mesh data into the pooled buffers. Buffers are reused in
   * place; they only reallocate when data exceeds capacity, growing
   * instead of truncating — silent truncation used to cut long/curvy
   * roads off mid-segment, leaving gaps (Requirements 4.1, 4.6).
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
    if (vertexCount > this.capacity) this.grow(vertexCount);

    this.positionArray.set(data.positions.subarray(0, vertexCount * 3));
    this.normalArray.set(data.normals.subarray(0, vertexCount * 3));
    this.uvArray.set(data.uvs.subarray(0, vertexCount * 2));
    this.colorArray.set(data.colors.subarray(0, vertexCount * 3));

    // Upload only the used range, not the whole capacity buffer.
    for (const [attribute, itemSize] of [
      [this.positionAttribute, 3],
      [this.normalAttribute, 3],
      [this.uvAttribute, 2],
      [this.colorAttribute, 3],
    ] as const) {
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, vertexCount * itemSize);
      attribute.needsUpdate = true;
    }

    // Keep a correct bounding sphere for raycasting / any consumer that
    // enables Three.js frustum culling (the manager culls manually).
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < vertexCount * 3; i += 3) {
      const x = data.positions[i], y = data.positions[i + 1], z = data.positions[i + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const sphere = this.geometry.boundingSphere ?? new THREE.Sphere();
    sphere.center.set((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
    sphere.radius = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2;
    this.geometry.boundingSphere = sphere;

    this.geometry.setDrawRange(0, vertexCount);
    this.vertexCount = vertexCount;
    this.hasData = true;
    this.mesh.visible = this.visible;
    return true;
  }

  private grow(requiredVertices: number): void {
    // Release the old GPU buffers; the geometry object itself stays
    // usable and the renderer re-uploads the replacement attributes.
    this.geometry.dispose();
    let capacity = this.capacity;
    while (capacity < requiredVertices) capacity *= 2;
    this.capacity = capacity;
    this.positionArray = new Float32Array(capacity * 3);
    this.normalArray = new Float32Array(capacity * 3);
    this.uvArray = new Float32Array(capacity * 2);
    this.colorArray = new Float32Array(capacity * 3);
    this.positionAttribute = new THREE.BufferAttribute(this.positionArray, 3);
    this.normalAttribute = new THREE.BufferAttribute(this.normalArray, 3);
    this.uvAttribute = new THREE.BufferAttribute(this.uvArray, 2);
    this.colorAttribute = new THREE.BufferAttribute(this.colorArray, 3);
    for (const attribute of [
      this.positionAttribute,
      this.normalAttribute,
      this.uvAttribute,
      this.colorAttribute,
    ]) {
      attribute.setUsage(THREE.DynamicDrawUsage);
    }
    this.geometry.setAttribute('position', this.positionAttribute);
    this.geometry.setAttribute('normal', this.normalAttribute);
    this.geometry.setAttribute('uv', this.uvAttribute);
    this.geometry.setAttribute('color', this.colorAttribute);
  }

  /** Hide the mesh and release its draw range. Also resets culling state,
   *  so a reused slot is not stuck hidden by a previous cull. */
  clear(): void {
    this.hasData = false;
    this.visible = true;
    this.vertexCount = 0;
    this.geometry.setDrawRange(0, 0);
    if (this.geometry.boundingSphere) this.geometry.boundingSphere.radius = 0;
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
