/**
 * BuildingScaleAdjuster Tests
 * Requirement 2 bounds (<=30%, <=40 m, >=3 m, zoom-independent), MapLibre
 * expression installation, and feature-height extraction.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type maplibregl from 'maplibre-gl';
import { BuildingScaleAdjuster } from './BuildingScaleAdjuster';

interface PaintCall {
  layer: string;
  property: string;
  value: unknown;
}

function mockMap(layers: unknown, calls: PaintCall[] = []) {
  return {
    map: {
      getStyle: () => ({ layers }),
      setPaintProperty: (layer: string, property: string, value: unknown) => {
        calls.push({ layer, property, value });
      },
    } as unknown as maplibregl.Map,
    calls,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('BuildingScaleAdjuster config', () => {
  it('defaults to 0.3 / 40 / 3 and freezes the config', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.config).toEqual({ heightMultiplier: 0.3, maxHeight: 40, minHeight: 3 });
    expect(Object.isFrozen(adjuster.config)).toBe(true);
  });

  it('accepts partial and in-bounds custom configuration', () => {
    expect(new BuildingScaleAdjuster({ maxHeight: 20 }).config).toEqual({
      heightMultiplier: 0.3,
      maxHeight: 20,
      minHeight: 3,
    });
    expect(
      new BuildingScaleAdjuster({ heightMultiplier: 0.2, maxHeight: 20, minHeight: 5 }).config,
    ).toEqual({ heightMultiplier: 0.2, maxHeight: 20, minHeight: 5 });
  });

  it('clamps out-of-spec configuration to <=30%, max 40, min 3', () => {
    const adjuster = new BuildingScaleAdjuster({ heightMultiplier: 0.9, maxHeight: 500, minHeight: 0.5 });
    expect(adjuster.config).toEqual({ heightMultiplier: 0.3, maxHeight: 40, minHeight: 3 });
  });

  it('falls back to defaults for non-finite or non-positive values', () => {
    const adjuster = new BuildingScaleAdjuster({
      heightMultiplier: Number.NaN,
      maxHeight: Number.POSITIVE_INFINITY,
      minHeight: -1,
    });
    expect(adjuster.config).toEqual({ heightMultiplier: 0.3, maxHeight: 40, minHeight: 3 });
    expect(new BuildingScaleAdjuster({ heightMultiplier: 0 }).config.heightMultiplier).toBe(0.3);
  });

  it('never lets minHeight exceed maxHeight', () => {
    const adjuster = new BuildingScaleAdjuster({ maxHeight: 10, minHeight: 50 });
    expect(adjuster.config.minHeight).toBe(10);
    expect(adjuster.scaleHeight(1)).toBe(10);
    expect(adjuster.scaleHeight(1000)).toBe(10);
  });
});

describe('BuildingScaleAdjuster.scaleHeight', () => {
  it('scales to 30% of the original height', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.scaleHeight(100)).toBeCloseTo(30, 5);
    expect(adjuster.scaleHeight(50)).toBeCloseTo(15, 5);
  });

  it('caps at 40 m and floors at 3 m', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.scaleHeight(200)).toBe(40);
    expect(adjuster.scaleHeight(1000)).toBe(40);
    expect(adjuster.scaleHeight(5)).toBe(3);
    expect(adjuster.scaleHeight(0)).toBe(3);
    expect(adjuster.scaleHeight(-10)).toBe(3);
  });

  it('follows max(minHeight, min(H * multiplier, maxHeight))', () => {
    const adjuster = new BuildingScaleAdjuster();
    for (const height of [0, 1, 5, 10, 50, 133, 200, 500]) {
      expect(adjuster.scaleHeight(height)).toBeCloseTo(Math.max(3, Math.min(height * 0.3, 40)), 5);
    }
  });

  it('honours custom configuration', () => {
    const adjuster = new BuildingScaleAdjuster({ heightMultiplier: 0.2, maxHeight: 20, minHeight: 5 });
    expect(adjuster.scaleHeight(200)).toBe(20);
    expect(adjuster.scaleHeight(10)).toBe(5);
    expect(adjuster.scaleHeight(50)).toBe(10);
  });

  it('never returns NaN or out-of-bounds heights', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.scaleHeight(Number.NaN)).toBe(3);
    expect(adjuster.scaleHeight(Number.POSITIVE_INFINITY)).toBe(40);
    expect(adjuster.scaleHeight(Number.NEGATIVE_INFINITY)).toBe(3);
    for (const height of [0, 3, 10, 33, 100, 133.33, 134, 10_000]) {
      const scaled = adjuster.scaleHeight(height);
      expect(scaled).toBeGreaterThanOrEqual(3);
      expect(scaled).toBeLessThanOrEqual(40);
      if (height >= 10) expect(scaled).toBeLessThanOrEqual(height * 0.3 + 1e-9);
    }
  });
});

describe('BuildingScaleAdjuster.adjustBuildingLayer', () => {
  it('modifies building fill-extrusion layers only, with the exact expression', () => {
    const { map, calls } = mockMap([
      { id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' },
      { id: 'water', type: 'fill', 'source-layer': 'water' },
      { id: 'roads', type: 'line', 'source-layer': 'transportation' },
      { id: 'building-outline', type: 'line', 'source-layer': 'building' },
    ]);
    new BuildingScaleAdjuster().adjustBuildingLayer(map);

    expect(calls.every((c) => c.layer === '3d-buildings')).toBe(true);
    const height = calls.find((c) => c.property === 'fill-extrusion-height');
    expect(height!.value).toEqual([
      'max',
      3,
      ['min', 40, ['*', ['coalesce', ['get', 'render_height'], ['get', 'height'], 0], 0.3]],
    ]);
    const base = calls.find((c) => c.property === 'fill-extrusion-base');
    expect(base!.value).toEqual([
      'max',
      0,
      [
        'min',
        ['max', 3, ['min', 40, ['*', ['coalesce', ['get', 'render_height'], ['get', 'height'], 0], 0.3]]],
        ['*', ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0], 0.3],
      ],
    ]);
  });

  it('matches building source-layers and ids case-insensitively', () => {
    const { map, calls } = mockMap([
      { id: 'a', type: 'fill-extrusion', 'source-layer': 'buildings' },
      { id: 'b', type: 'fill-extrusion', 'source-layer': 'building_part' },
      { id: 'c', type: 'fill-extrusion', 'source-layer': 'Building' },
      { id: 'my-BUILDINGS-layer', type: 'fill-extrusion', 'source-layer': 'poi' },
      { id: 'e', type: 'fill-extrusion', 'source-layer': 'poi' },
      { id: 'f', type: 'fill-extrusion' },
    ]);
    new BuildingScaleAdjuster().adjustBuildingLayer(map);
    expect(new Set(calls.map((c) => c.layer))).toEqual(
      new Set(['a', 'b', 'c', 'my-BUILDINGS-layer']),
    );
  });

  it('expressions contain no zoom interpolation (Requirement 2.5)', () => {
    const { map, calls } = mockMap([
      { id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' },
    ]);
    new BuildingScaleAdjuster().adjustBuildingLayer(map);
    for (const call of calls) {
      expect(JSON.stringify(call.value)).not.toContain('"zoom"');
      expect(JSON.stringify(call.value)).not.toContain('interpolate');
    }
  });

  it('custom config flows into the expressions', () => {
    const { map, calls } = mockMap([
      { id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' },
    ]);
    new BuildingScaleAdjuster({ heightMultiplier: 0.2, maxHeight: 20, minHeight: 5 })
      .adjustBuildingLayer(map);
    const height = calls.find((c) => c.property === 'fill-extrusion-height');
    expect(height!.value).toEqual([
      'max',
      5,
      ['min', 20, ['*', ['coalesce', ['get', 'render_height'], ['get', 'height'], 0], 0.2]],
    ]);
  });

  it('still sets the base when setting the height throws, and vice versa', () => {
    for (const failing of ['fill-extrusion-height', 'fill-extrusion-base']) {
      const properties: string[] = [];
      const map = {
        getStyle: () => ({
          layers: [{ id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' }],
        }),
        setPaintProperty: (_layer: string, property: string) => {
          properties.push(property);
          if (property === failing) throw new Error('layer gone');
        },
      } as unknown as maplibregl.Map;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      new BuildingScaleAdjuster().adjustBuildingLayer(map);
      expect(properties).toEqual(['fill-extrusion-height', 'fill-extrusion-base']);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    }
  });

  it('does nothing for missing, empty or malformed styles', () => {
    const adjuster = new BuildingScaleAdjuster();
    const noCalls = (map: unknown) => {
      const calls: unknown[] = [];
      const withSpy = {
        ...(map as object),
        setPaintProperty: (...args: unknown[]) => calls.push(args),
      };
      adjuster.adjustBuildingLayer(withSpy as unknown as maplibregl.Map);
      expect(calls.length).toBe(0);
    };
    noCalls({ getStyle: () => ({ layers: [] }) });
    noCalls({ getStyle: () => null });
    noCalls({ getStyle: () => ({}) });
    noCalls({
      getStyle: () => {
        throw new Error('style not loaded');
      },
    });
    noCalls({ getStyle: () => ({ layers: [null, 42, {}, { type: 'fill-extrusion' }] }) });
  });

  it('applyToLayer targets one layer directly', () => {
    const { map, calls } = mockMap([]);
    new BuildingScaleAdjuster().applyToLayer(map, 'some-layer');
    expect(calls.map((c) => c.layer)).toEqual(['some-layer', 'some-layer']);
    expect(calls.map((c) => c.property)).toEqual(['fill-extrusion-height', 'fill-extrusion-base']);
  });
});

describe('BuildingScaleAdjuster.scaledFeatureHeight', () => {
  it('scales render_height, then height, then building_height', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.scaledFeatureHeight({ render_height: 100 })).toBeCloseTo(30, 5);
    expect(adjuster.scaledFeatureHeight({ height: 200 })).toBe(40);
    expect(adjuster.scaledFeatureHeight({ building_height: 50 })).toBeCloseTo(15, 5);
    expect(adjuster.scaledFeatureHeight({ render_height: 100, height: 200 })).toBeCloseTo(30, 5);
  });

  it('returns 0 without usable height data', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.scaledFeatureHeight({})).toBe(0);
    expect(adjuster.scaledFeatureHeight(null)).toBe(0);
    expect(adjuster.scaledFeatureHeight(undefined)).toBe(0);
    expect(adjuster.scaledFeatureHeight({ render_height: 0 })).toBe(0);
    expect(adjuster.scaledFeatureHeight({ render_height: -5 })).toBe(0);
    expect(adjuster.scaledFeatureHeight({ render_height: Number.NaN })).toBe(0);
    expect(adjuster.scaledFeatureHeight({ render_height: true })).toBe(0);
    expect(adjuster.scaledFeatureHeight({ render_height: { value: 100 } })).toBe(0);
  });

  it('a corrupt render_height does not mask a valid height', () => {
    const adjuster = new BuildingScaleAdjuster();
    expect(adjuster.scaledFeatureHeight({ render_height: 'abc', height: 100 })).toBeCloseTo(30, 5);
    expect(adjuster.scaledFeatureHeight({ render_height: 0, height: 100 })).toBeCloseTo(30, 5);
    expect(adjuster.scaledFeatureHeight({ render_height: '100' })).toBeCloseTo(30, 5);
  });

  it('agrees with scaleHeight for the same raw height', () => {
    const adjuster = new BuildingScaleAdjuster({ heightMultiplier: 0.2, maxHeight: 25, minHeight: 4 });
    for (const raw of [1, 10, 60, 500]) {
      expect(adjuster.scaledFeatureHeight({ render_height: raw })).toBe(adjuster.scaleHeight(raw));
    }
  });
});
