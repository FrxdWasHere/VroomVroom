/**
 * RoadNetwork + RoadMaterial tests: class/width rules, spatial queries,
 * node graph, and material setup (including the shared procedural texture).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import {
  RoadNetwork,
  ROAD_CLASSES,
  MIN_ROAD_WIDTH,
  roadWidthForClass,
  lanesForWidth,
  effectiveRoadWidth,
  type RoadSegment,
} from './RoadNetwork';
import {
  createAsphaltTexture,
  createAsphaltMaterial,
  createMarkingMaterial,
  createContactShadowTexture,
  createContactShadowMaterial,
} from './RoadMaterial';

function seg(
  id: string,
  nodeA: string,
  nodeB: string,
  coordinates: { lng: number; lat: number }[],
): RoadSegment {
  return { id, nodeA, nodeB, coordinates, width: 7, lanes: 2, roadClass: 'street' };
}

describe('road class rules', () => {
  it('gives every road class a width of at least 6m', () => {
    for (const roadClass of ROAD_CLASSES) {
      expect(roadWidthForClass(roadClass)).toBeGreaterThanOrEqual(MIN_ROAD_WIDTH);
    }
    expect(roadWidthForClass('motorway')).toBeGreaterThan(roadWidthForClass('service'));
    expect(roadWidthForClass('nonsense')).toBe(7);
    expect(roadWidthForClass(' PRIMARY ')).toBe(roadWidthForClass('primary'));
  });

  it('calculates lanes from width', () => {
    expect(lanesForWidth(6)).toBe(2);
    expect(lanesForWidth(7)).toBe(2);
    expect(lanesForWidth(11)).toBe(3);
    expect(lanesForWidth(15)).toBe(4);
    expect(lanesForWidth(NaN)).toBe(2);
  });

  it('effectiveRoadWidth clamps to [6, 50] and repairs invalid input', () => {
    expect(effectiveRoadWidth(3)).toBe(6);
    expect(effectiveRoadWidth(9.5)).toBe(9.5);
    expect(effectiveRoadWidth(500)).toBe(50);
    expect(effectiveRoadWidth(0)).toBe(6);
    expect(effectiveRoadWidth(NaN)).toBe(6);
    expect(effectiveRoadWidth(Infinity)).toBe(6);
  });
});

describe('RoadNetwork', () => {
  it('builds the node graph with bidirectional connections', () => {
    const network = new RoadNetwork();
    network.setSegments([
      seg('a', 'n1', 'n2', [{ lng: 0, lat: 0 }, { lng: 0.001, lat: 0 }]),
      seg('b', 'n2', 'n3', [{ lng: 0.001, lat: 0 }, { lng: 0.001, lat: 0.001 }]),
      seg('c', 'n2', 'n4', [{ lng: 0.001, lat: 0 }, { lng: 0.002, lat: 0 }]),
    ]);
    expect(network.segments.size).toBe(3);
    expect(network.nodes.get('n2')!.connections.sort()).toEqual(['n1', 'n3', 'n4']);
    expect(network.nodes.get('n1')!.connections).toEqual(['n2']);
    expect(network.nodes.get('n2')!.position).toEqual({ lng: 0.001, lat: 0 });
  });

  it('duplicate segment ids: last wins, no stale connections', () => {
    const network = new RoadNetwork();
    network.setSegments([
      seg('a', 'n1', 'n2', [{ lng: 0, lat: 0 }, { lng: 0.001, lat: 0 }]),
      seg('a', 'n1', 'n3', [{ lng: 0, lat: 0 }, { lng: 0, lat: 0.001 }]),
    ]);
    expect(network.segments.size).toBe(1);
    expect(network.nodes.has('n2')).toBe(false);
    expect(network.nodes.get('n1')!.connections).toEqual(['n3']);
  });

  it('finds segments crossing bounds with no vertex inside', () => {
    const network = new RoadNetwork();
    network.setSegments([
      seg('through', 'n1', 'n2', [{ lng: -0.01, lat: 0 }, { lng: 0.01, lat: 0 }]),
      seg('away', 'n3', 'n4', [{ lng: 0.05, lat: 0.05 }, { lng: 0.06, lat: 0.05 }]),
    ]);
    const found = network.getSegmentsInBounds({
      minLng: -0.001, minLat: -0.001, maxLng: 0.001, maxLat: 0.001,
    });
    expect(found.map((s) => s.id)).toEqual(['through']);
  });

  it('bounds query works across the antimeridian', () => {
    const network = new RoadNetwork();
    network.setSegments([
      seg('wrap', 'n1', 'n2', [{ lng: 179.999, lat: 0 }, { lng: -179.999, lat: 0 }]),
      seg('far', 'n3', 'n4', [{ lng: 0, lat: 0 }, { lng: 0.001, lat: 0 }]),
    ]);
    const found = network.getSegmentsInBounds({
      minLng: 179.998, minLat: -0.001, maxLng: -179.998, maxLat: 0.001,
    });
    expect(found.map((s) => s.id)).toEqual(['wrap']);
  });

  it('nearest segment is measured mid-span, not just at vertices', () => {
    const network = new RoadNetwork();
    network.setSegments([
      seg('long', 'n1', 'n2', [{ lng: -0.01, lat: 0.001 }, { lng: 0.01, lat: 0.001 }]),
      seg('vertex', 'n3', 'n4', [{ lng: 0.005, lat: 0.005 }, { lng: 0.006, lat: 0.005 }]),
    ]);
    // Query under the middle of 'long': its vertices are ~1km away, but the
    // span passes ~111m north. 'vertex' has a vertex ~700m away.
    expect(network.getNearestSegment({ lng: 0, lat: 0 })!.id).toBe('long');
    expect(new RoadNetwork().getNearestSegment({ lng: 0, lat: 0 })).toBeUndefined();
  });

  it('nearest works across the antimeridian', () => {
    const network = new RoadNetwork();
    network.setSegments([
      seg('wrap', 'n1', 'n2', [{ lng: 179.9995, lat: 0 }, { lng: -179.9995, lat: 0 }]),
      seg('far', 'n3', 'n4', [{ lng: 170, lat: 0 }, { lng: 170.001, lat: 0 }]),
    ]);
    expect(network.getNearestSegment({ lng: 180, lat: 0.0005 })!.id).toBe('wrap');
  });

  it('clear empties segments and nodes', () => {
    const network = new RoadNetwork();
    network.setSegments([seg('a', 'n1', 'n2', [{ lng: 0, lat: 0 }, { lng: 1, lat: 0 }])]);
    network.clear();
    expect(network.segments.size).toBe(0);
    expect(network.nodes.size).toBe(0);
    expect(network.getSegmentsInBounds({
      minLng: -1, minLat: -1, maxLng: 2, maxLat: 1,
    })).toHaveLength(0);
  });
});

describe('RoadMaterial', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asphalt is dark and rough without a canvas; marking paint is opaque', () => {
    // Node test env: no document, so no texture, dark-gray fallback color.
    expect(createAsphaltTexture()).toBeNull();
    const asphalt = createAsphaltMaterial();
    expect(asphalt).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(asphalt.roughness).toBeGreaterThan(0.85);
    expect(asphalt.metalness).toBe(0);
    expect(asphalt.vertexColors).toBe(true);
    expect(asphalt.color.getHex()).toBe(0x3a3a3a);

    const marking = createMarkingMaterial();
    expect(marking).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(marking.vertexColors).toBe(true);
    // Opaque + depth-writing: no translucent sorting artifacts at junctions.
    expect(marking.transparent).toBe(false);
    expect(marking.depthWrite).toBe(true);
    expect(marking.polygonOffset).toBe(true);
    expect(marking.polygonOffsetFactor).toBeLessThan(0);
  });

  it('contact shadow material is transparent and depth-write-free', () => {
    expect(createContactShadowTexture()).toBeNull(); // no canvas in node
    const material = createContactShadowMaterial();
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(false);
  });

  it('procedural asphalt texture is generated once and shared', () => {
    // Minimal canvas stub: records nothing, just satisfies the painter.
    const gradient = { addColorStop: () => {} };
    const context = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      fillRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      createRadialGradient: () => gradient,
    };
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => context,
      }),
    });
    const first = createAsphaltTexture();
    const second = createAsphaltTexture();
    expect(first).not.toBeNull();
    expect(second).toBe(first); // shared, not regenerated
    expect(first!.wrapS).toBe(THREE.RepeatWrapping);
    expect(first!.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(first!.anisotropy).toBeGreaterThanOrEqual(4);

    const material = createAsphaltMaterial();
    expect(material.map).toBe(first);
    expect(material.color.getHex()).toBe(0xffffff);
    // Bump data is a linear-space clone sharing the image.
    expect(material.bumpMap).not.toBeNull();
    expect(material.bumpMap).not.toBe(first);
    expect(material.bumpMap!.colorSpace).toBe(THREE.NoColorSpace);
    expect(material.roughnessMap).toBeNull();
  });
});
