/**
 * RoadPool tests: buffer reuse, growth/shrinkage, validation, bounds.
 * (PerformanceMonitor coverage lives here historically; kept.)
 */

import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  PooledMesh,
  SURFACE_VERTEX_CAPACITY,
  MARKING_VERTEX_CAPACITY,
} from './RoadPool';
import type { RoadMeshData } from './RoadGeometryGenerator';
import { PerformanceMonitor } from '../utils/PerformanceMonitor';

function triangleData(offsetX = 0): RoadMeshData {
  return {
    positions: new Float32Array([
      offsetX, 0, 0,
      offsetX + 1, 0, 0,
      offsetX, 0, 1,
    ]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    colors: new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]),
  };
}

function bigData(vertexCount: number): RoadMeshData {
  const positions = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    positions[i * 3] = i % 100;
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = Math.floor(i / 100);
  }
  return {
    positions,
    normals: new Float32Array(vertexCount * 3).fill(0),
    uvs: new Float32Array(vertexCount * 2),
    colors: new Float32Array(vertexCount * 3).fill(1),
  };
}

describe('PooledMesh', () => {
  it('reuses the same mesh and buffers across updates', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 3);
    const mesh = pooled.mesh;
    const positionAttribute = pooled.geometry.getAttribute('position');

    expect(pooled.setData(triangleData(0))).toBe(true);
    expect(mesh.visible).toBe(true);
    expect(pooled.geometry.drawRange.count).toBe(3);

    pooled.setData(triangleData(10));
    expect(pooled.mesh).toBe(mesh);
    expect(pooled.geometry.getAttribute('position')).toBe(positionAttribute);
    expect((positionAttribute as THREE.BufferAttribute).getX(0)).toBe(10);
  });

  it('clears and hides without disposing geometry', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 3);
    pooled.setData(triangleData());
    pooled.clear();
    expect(pooled.mesh.visible).toBe(false);
    expect(pooled.geometry.drawRange.count).toBe(0);
    expect(pooled.getVertexCount()).toBe(0);

    pooled.setData(triangleData());
    expect(pooled.mesh.visible).toBe(true);
  });

  it('toggles visibility for frustum culling', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 3);
    pooled.setData(triangleData());
    pooled.setVisible(false);
    expect(pooled.mesh.visible).toBe(false);
    pooled.setVisible(true);
    expect(pooled.mesh.visible).toBe(true);
  });

  it('a cleared slot is not stuck hidden by a previous cull', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 3);
    pooled.setData(triangleData());
    pooled.setVisible(false);
    pooled.clear();
    pooled.setData(triangleData());
    expect(pooled.mesh.visible).toBe(true);
  });

  it('grows instead of truncating data that exceeds capacity', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 12);
    expect(pooled.setData(bigData(300))).toBe(true);
    expect(pooled.geometry.drawRange.count).toBe(300);
    expect(pooled.getVertexCount()).toBe(300);
    expect(pooled.capacity).toBeGreaterThanOrEqual(300);
    // After growing, subsequent fits reuse the same buffers again.
    const positionAttribute = pooled.geometry.getAttribute('position');
    pooled.setData(bigData(297));
    expect(pooled.geometry.getAttribute('position')).toBe(positionAttribute);
  });

  it('shrinks ballooned buffers when reused for small data', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 48);
    pooled.setData(bigData(6000));
    const grownCapacity = pooled.capacity;
    expect(grownCapacity).toBeGreaterThanOrEqual(6000);
    pooled.setData(triangleData());
    expect(pooled.capacity).toBeLessThan(grownCapacity);
    expect(pooled.capacity).toBeLessThanOrEqual(192);
    expect(pooled.geometry.drawRange.count).toBe(3);
    expect(pooled.mesh.visible).toBe(true);
  });

  it('rejects empty and non-finite data, leaving the slot empty', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 16);
    pooled.setData(triangleData());
    expect(pooled.mesh.visible).toBe(true);

    const nan = triangleData();
    nan.positions[4] = NaN;
    expect(pooled.setData(nan)).toBe(false);
    expect(pooled.mesh.visible).toBe(false);
    expect(pooled.geometry.drawRange.count).toBe(0);

    expect(pooled.setData({
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      uvs: new Float32Array(0),
      colors: new Float32Array(0),
    })).toBe(false);
  });

  it('draws whole triangles only and maintains tight bounds', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 16);
    const data = triangleData();
    const withStray: RoadMeshData = {
      positions: new Float32Array([...data.positions, 9, 9, 9]),
      normals: new Float32Array([...data.normals, 0, 1, 0]),
      uvs: new Float32Array([...data.uvs, 0, 0]),
      colors: new Float32Array([...data.colors, 1, 1, 1]),
    };
    pooled.setData(withStray);
    expect(pooled.geometry.drawRange.count).toBe(3);
    const sphere = pooled.geometry.boundingSphere!;
    expect(sphere.center.x).toBeCloseTo(0.5, 5);
    expect(sphere.center.z).toBeCloseTo(0.5, 5);
    // Tight radius: farthest vertex from center, not AABB half-diagonal.
    expect(sphere.radius).toBeCloseTo(Math.hypot(0.5, 0.5), 5);
    const box = pooled.geometry.boundingBox!;
    expect(box.min.x).toBe(0);
    expect(box.max.x).toBe(1);
    expect(box.max.z).toBe(1);
    pooled.clear();
    expect(pooled.geometry.boundingSphere!.radius).toBe(0);
    expect(pooled.geometry.boundingBox!.isEmpty()).toBe(true);
  });

  it('uploads only the used range of each buffer', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 1024);
    pooled.setData(triangleData());
    const attribute = pooled.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(attribute.updateRanges).toEqual([{ start: 0, count: 9 }]);
  });

  it('initial capacities are sized for chunked segments', () => {
    expect(SURFACE_VERTEX_CAPACITY).toBeGreaterThanOrEqual(512);
    expect(SURFACE_VERTEX_CAPACITY).toBeLessThanOrEqual(2048);
    expect(MARKING_VERTEX_CAPACITY).toBeGreaterThanOrEqual(512);
    expect(MARKING_VERTEX_CAPACITY).toBeLessThanOrEqual(2048);
  });

  it('dispose does not dispose the shared material', () => {
    const material = new THREE.MeshBasicMaterial();
    const pooled = new PooledMesh(material, 3);
    pooled.setData(triangleData());
    pooled.dispose();
    expect(material.version).toBeGreaterThanOrEqual(0);
    // Material still usable by another mesh.
    const other = new PooledMesh(material, 3);
    expect(other.setData(triangleData())).toBe(true);
  });
});

describe('PerformanceMonitor', () => {
  it('reduces render distance when FPS stays below 30', () => {
    const monitor = new PerformanceMonitor();
    const originalInfo = console.info;
    console.info = () => {};
    try {
      expect(monitor.renderDistance).toBe(500);
      for (let i = 0; i < 60; i++) monitor.sample(0.05);
      expect(monitor.renderDistance).toBeLessThan(500);
      expect(monitor.getFps()).toBeLessThan(30);
    } finally {
      console.info = originalInfo;
    }
  });

  it('ignores invalid frame times', () => {
    const monitor = new PerformanceMonitor();
    monitor.sample(0);
    monitor.sample(-1);
    monitor.sample(5);
    expect(monitor.getFrameCount()).toBe(0);
  });
});
