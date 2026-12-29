/**
 * RoadManager - Queries road data from MapLibre vector tiles and keeps the
 * Three.js road geometry in sync with the vehicle position.
 *
 * Implements tasks 3.5 (pooling), 3.6 (intersections in the generator),
 * 3.7 (vector tile queries), 3.8 (frustum culling), 4.8 (dynamic updates),
 * 5.2 (per-frame update based on vehicle position) and 6.1 (LOD).
 */

import * as THREE from 'three';
import type maplibregl from 'maplibre-gl';
import { CoordinateConverter, metersBetween, type GeoPoint } from '../utils/CoordinateConverter';
import { RoadGeometryGenerator, type RoadLod } from './RoadGeometryGenerator';
import { createAsphaltMaterial, createMarkingMaterial } from './RoadMaterial';
import {
  PooledMesh,
  SURFACE_VERTEX_CAPACITY,
  MARKING_VERTEX_CAPACITY,
} from './RoadPool';
import {
  ROAD_CLASSES,
  roadWidthForClass,
  lanesForWidth,
  type RoadSegmentData,
} from './RoadNetwork';

export interface RoadPhysicsSegment {
  a: GeoPoint;
  b: GeoPoint;
}

interface Candidate {
  data: RoadSegmentData;
  distance: number;
}

interface RoadSlot {
  surface: PooledMesh;
  markings: PooledMesh;
  center: THREE.Vector3;
  radius: number;
  hasSurface: boolean;
  hasMarkings: boolean;
}

const MAX_PHYSICS_DISTANCE = 1200;
const LOD_NEAR_DISTANCE = 50;
const LOD_MEDIUM_DISTANCE = 200;
const MAX_SLOTS = 150;

export class RoadManager {
  private readonly map: maplibregl.Map;
  private roadSource?: string;
  private readonly group = new THREE.Group();
  private readonly converter = new CoordinateConverter();
  private origin: GeoPoint = { lng: 0, lat: 0 };
  private readonly generator = new RoadGeometryGenerator();
  private readonly surfaceMaterial = createAsphaltMaterial();
  private readonly markingMaterial = createMarkingMaterial();
  private slots: RoadSlot[] = [];
  private activeSlotCount = 0;
  private lastRefreshDuration = 0;
  private refreshCount = 0;
  private lastSegmentCount = 0;
  private readonly tmpSphere = new THREE.Sphere();

  constructor(map: maplibregl.Map) {
    this.map = map;
    this.group.name = 'roads';
  }

  getGroup(): THREE.Group {
    return this.group;
  }

  setRoadSource(source: string): void {
    this.roadSource = source;
  }

  getOrigin(): GeoPoint {
    return this.origin;
  }

  toLocal(point: GeoPoint): { x: number; z: number } {
    return this.converter.toLocal(point);
  }

  getLastRefreshDuration(): number {
    return this.lastRefreshDuration;
  }

  getRefreshCount(): number {
    return this.refreshCount;
  }

  getActiveSegmentCount(): number {
    return this.activeSlotCount;
  }

  getLastSegmentCount(): number {
    return this.lastSegmentCount;
  }

  /**
   * Query the road network around the vehicle and update the 3D road meshes.
   * Returns the road segments used for vehicle physics (snapping to roads).
   */
  refresh(position: GeoPoint, renderDistance: number): RoadPhysicsSegment[] {
    const started = performance.now();
    this.origin = { ...position };
    this.converter.setOrigin(position);
    this.generator.setOrigin(position);

    const physicsSegments: RoadPhysicsSegment[] = [];
    this.lastSegmentCount = 0;

    if (!this.roadSource) {
      this.hideAll();
      this.lastRefreshDuration = performance.now() - started;
      return physicsSegments;
    }

    let source: maplibregl.Source | undefined;
    try {
      source = this.map.getSource(this.roadSource);
    } catch {
      source = undefined;
    }
    if (!source) {
      this.hideAll();
      this.lastRefreshDuration = performance.now() - started;
      return physicsSegments;
    }

    let features: maplibregl.MapGeoJSONFeature[] = [];
    try {
      features = this.map.querySourceFeatures(this.roadSource, {
        sourceLayer: 'transportation',
      }) as maplibregl.MapGeoJSONFeature[];
    } catch {
      features = [];
    }

    const candidates: Candidate[] = [];
    const seen = new Set<string>();

    for (const feature of features) {
      const roadClass = String(feature.properties?.class ?? '');
      if (!ROAD_CLASSES.includes(roadClass)) continue;
      const geometry = feature.geometry as
        | GeoJSON.LineString
        | GeoJSON.MultiLineString
        | GeoJSON.Geometry;
      const lines: [number, number][][] =
        geometry.type === 'LineString'
          ? [geometry.coordinates as [number, number][]]
          : geometry.type === 'MultiLineString'
            ? (geometry.coordinates as [number, number][][])
            : [];
      if (!lines.length) continue;

      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        if (line.length < 2) continue;

        const first = line[0];
        const last = line[line.length - 1];
        const key = `${feature.id ?? feature.properties?.id ?? ''}:${lineIndex}:${first[0].toFixed(6)},${first[1].toFixed(6)}:${last[0].toFixed(6)},${last[1].toFixed(6)}`;
        if (seen.has(key)) continue;
        seen.add(key);

        let minDistance = Infinity;
        for (const coordinate of line) {
          const distance = metersBetween(position, { lng: coordinate[0], lat: coordinate[1] });
          if (distance < minDistance) minDistance = distance;
        }
        if (minDistance > MAX_PHYSICS_DISTANCE) continue;

        // Physics road segments (used by the vehicle snapping logic)
        for (let i = 1; i < line.length; i++) {
          const a = { lng: line[i - 1][0], lat: line[i - 1][1] };
          const b = { lng: line[i][0], lat: line[i][1] };
          if (metersBetween(a, b) > 0.2) physicsSegments.push({ a, b });
        }

        if (minDistance > renderDistance) continue;

        const width = roadWidthForClass(roadClass);
        candidates.push({
          data: {
            id: key,
            coordinates: line,
            width,
            lanes: lanesForWidth(width),
            roadClass,
          },
          distance: minDistance,
        });
      }
    }

    this.lastSegmentCount = physicsSegments.length;

    candidates.sort((a, b) => a.distance - b.distance);
    const selected = candidates.slice(0, MAX_SLOTS);

    for (let i = 0; i < selected.length; i++) {
      const slot = this.ensureSlot(i);
      const candidate = selected[i];
      const lod: RoadLod =
        candidate.distance < LOD_NEAR_DISTANCE
          ? 'full'
          : candidate.distance < LOD_MEDIUM_DISTANCE
            ? 'medium'
            : 'far';

      const surfaceData = this.generator.generateSurfaceData(candidate.data, lod);
      const markingData = this.generator.generateMarkingData(candidate.data, lod);
      slot.hasSurface = slot.surface.setData(surfaceData);
      slot.hasMarkings = slot.markings.setData(markingData);

      // Local bounding sphere for frustum culling (task 3.8)
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const coordinate of candidate.data.coordinates) {
        const local = this.converter.toLocal({ lng: coordinate[0], lat: coordinate[1] });
        if (local.x < minX) minX = local.x;
        if (local.x > maxX) maxX = local.x;
        if (local.z < minZ) minZ = local.z;
        if (local.z > maxZ) maxZ = local.z;
      }
      const centerX = (minX + maxX) / 2;
      const centerZ = (minZ + maxZ) / 2;
      slot.center.set(centerX, 0.5, centerZ);
      slot.radius = Math.hypot((maxX - minX) / 2, (maxZ - minZ) / 2) + candidate.data.width;
    }

    for (let i = selected.length; i < this.activeSlotCount; i++) {
      this.slots[i].surface.clear();
      this.slots[i].markings.clear();
      this.slots[i].hasSurface = false;
      this.slots[i].hasMarkings = false;
    }
    this.activeSlotCount = selected.length;
    this.refreshCount++;
    this.lastRefreshDuration = performance.now() - started;
    return physicsSegments;
  }

  /**
   * Frustum culling: hide road segments whose bounding sphere is outside the
   * camera frustum (task 3.8). Uses the combined map projection matrix.
   */
  cull(frustum: THREE.Frustum): void {
    for (let i = 0; i < this.activeSlotCount; i++) {
      const slot = this.slots[i];
      this.tmpSphere.center.copy(slot.center);
      this.tmpSphere.radius = slot.radius;
      const visible = frustum.intersectsSphere(this.tmpSphere);
      slot.surface.setVisible(visible && slot.hasSurface);
      slot.markings.setVisible(visible && slot.hasMarkings);
    }
  }

  private ensureSlot(index: number): RoadSlot {
    while (this.slots.length <= index) {
      const surface = new PooledMesh(this.surfaceMaterial, SURFACE_VERTEX_CAPACITY, {
        receiveShadow: true,
        renderOrder: 1,
      });
      const markings = new PooledMesh(this.markingMaterial, MARKING_VERTEX_CAPACITY, {
        renderOrder: 2,
      });
      this.group.add(surface.mesh, markings.mesh);
      this.slots.push({
        surface,
        markings,
        center: new THREE.Vector3(),
        radius: 0,
        hasSurface: false,
        hasMarkings: false,
      });
    }
    return this.slots[index];
  }

  private hideAll(): void {
    for (const slot of this.slots) {
      slot.surface.clear();
      slot.markings.clear();
      slot.hasSurface = false;
      slot.hasMarkings = false;
    }
    this.activeSlotCount = 0;
  }
}
