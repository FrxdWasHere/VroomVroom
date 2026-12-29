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

  it('truncates data that exceeds capacity', () => {
    const pooled = new PooledMesh(new THREE.MeshBasicMaterial(), 2);
    pooled.setData(triangleData());
    expect(pooled.geometry.drawRange.count).toBe(2);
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
