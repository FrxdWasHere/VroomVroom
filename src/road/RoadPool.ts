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
  readonly capacity: number;

  private readonly positionArray: Float32Array;
  private readonly normalArray: Float32Array;
  private readonly uvArray: Float32Array;
  private readonly colorArray: Float32Array;
  private readonly positionAttribute: THREE.BufferAttribute;
  private readonly normalAttribute: THREE.BufferAttribute;
  private readonly uvAttribute: THREE.BufferAttribute;
  private readonly colorAttribute: THREE.BufferAttribute;
  private hasData = false;
  private visible = true;

  constructor(material: THREE.Material, capacity: number, options: PooledMeshOptions = {}) {
    this.capacity = capacity;
    this.positionArray = new Float32Array(capacity * 3);
    this.normalArray = new Float32Array(capacity * 3);
    this.uvArray = new Float32Array(capacity * 2);
    this.colorArray = new Float32Array(capacity * 3);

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

    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = options.castShadow ?? false;
    this.mesh.receiveShadow = options.receiveShadow ?? false;
    this.mesh.renderOrder = options.renderOrder ?? 0;
    this.mesh.visible = false;
  }

  /** Copy road mesh data into the pooled buffers. Truncates when over capacity. */
  setData(data: RoadMeshData): boolean {
    const vertexCount = Math.min(
      Math.floor(data.positions.length / 3),
      Math.floor(data.uvs.length / 2),
      Math.floor(data.colors.length / 3),
      Math.floor(data.normals.length / 3),
      this.capacity,
    );
    if (vertexCount <= 0) {
      this.clear();
      return false;
    }

    this.positionArray.set(data.positions.subarray(0, vertexCount * 3));
    this.normalArray.set(data.normals.subarray(0, vertexCount * 3));
    this.uvArray.set(data.uvs.subarray(0, vertexCount * 2));
    this.colorArray.set(data.colors.subarray(0, vertexCount * 3));

    this.positionAttribute.needsUpdate = true;
    this.normalAttribute.needsUpdate = true;
    this.uvAttribute.needsUpdate = true;
    this.colorAttribute.needsUpdate = true;

    this.geometry.setDrawRange(0, vertexCount);
    this.hasData = vertexCount > 0;
    this.mesh.visible = this.hasData && this.visible;
    return this.hasData;
  }

  /** Hide the mesh and release its draw range. */
  clear(): void {
    this.hasData = false;
    this.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
  }

  /** Toggle culling visibility without touching the stored data. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.mesh.visible = visible && this.hasData;
  }

  dispose(): void {
    this.geometry.dispose();
  }
}
