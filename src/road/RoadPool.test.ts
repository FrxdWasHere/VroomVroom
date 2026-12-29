/**
 * RoadPool Tests - validates pooling, culling visibility and data updates.
 */

import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { PooledMesh } from './RoadPool';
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

  it('grows instead of truncating data that exceeds capacity', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 2);
    const mesh = pooled.mesh;
    // Truncation used to cut long roads off mid-segment, leaving gaps.
    expect(pooled.setData(triangleData())).toBe(true);
    expect(pooled.geometry.drawRange.count).toBe(3);
    expect(pooled.getVertexCount()).toBe(3);
    expect(pooled.capacity).toBeGreaterThanOrEqual(3);
    expect(pooled.mesh).toBe(mesh);
    // After growing, subsequent fits reuse the same buffers again.
    const positionAttribute = pooled.geometry.getAttribute('position');
    pooled.setData(triangleData(5));
    expect(pooled.geometry.getAttribute('position')).toBe(positionAttribute);
  });

  it('draws whole triangles only and maintains a bounding sphere', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 16);
    const data = triangleData();
    // Append a stray fourth vertex: it must not enter the draw range.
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
    expect(sphere.radius).toBeGreaterThan(0.7);
    pooled.clear();
    expect(pooled.geometry.boundingSphere!.radius).toBe(0);
    expect(pooled.getVertexCount()).toBe(0);
  });

  it('a cleared slot is not stuck hidden by a previous cull', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 3);
    pooled.setData(triangleData());
    pooled.setVisible(false);
    expect(pooled.mesh.visible).toBe(false);
    pooled.clear();
    pooled.setData(triangleData());
    expect(pooled.mesh.visible).toBe(true);
  });
});

describe('PerformanceMonitor', () => {
  it('reduces render distance when FPS stays below 30 (task 5.6)', () => {
    const monitor = new PerformanceMonitor();
    const originalInfo = console.info;
    console.info = () => {};
    try {
      expect(monitor.renderDistance).toBe(500);
      // 20 FPS for 3 seconds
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
