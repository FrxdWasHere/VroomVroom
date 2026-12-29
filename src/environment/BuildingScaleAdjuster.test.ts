/**
 * BuildingScaleAdjuster Tests
 * Validates Requirements 2.1, 2.2, 2.3, 2.5
 */

import { describe, it, expect, vi } from 'vitest';
import type maplibregl from 'maplibre-gl';
import { BuildingScaleAdjuster } from './BuildingScaleAdjuster';

describe('BuildingScaleAdjuster', () => {
  describe('scaleHeight', () => {
    it('scales to 30% of the original height', () => {
      const adjuster = new BuildingScaleAdjuster();
      expect(adjuster.scaleHeight(100)).toBeCloseTo(30, 5);
      expect(adjuster.scaleHeight(50)).toBeCloseTo(15, 5);
    });

    it('caps heights at 40 meters', () => {
      const adjuster = new BuildingScaleAdjuster();
      expect(adjuster.scaleHeight(200)).toBe(40);
      expect(adjuster.scaleHeight(1000)).toBe(40);
    });

    it('enforces a minimum height of 3 meters', () => {
      const adjuster = new BuildingScaleAdjuster();
      expect(adjuster.scaleHeight(5)).toBe(3);
      expect(adjuster.scaleHeight(0)).toBe(3);
      expect(adjuster.scaleHeight(-10)).toBe(3);
    });

    it('follows max(minHeight, min(H * multiplier, maxHeight))', () => {
      const adjuster = new BuildingScaleAdjuster();
      for (const height of [0, 1, 5, 10, 50, 133, 200, 500]) {
        const expected = Math.max(3, Math.min(height * 0.3, 40));
        expect(adjuster.scaleHeight(height)).toBeCloseTo(expected, 5);
      }
    });

    it('accepts custom configuration within the spec bounds', () => {
      const adjuster = new BuildingScaleAdjuster({ heightMultiplier: 0.2, maxHeight: 20, minHeight: 5 });
      expect(adjuster.scaleHeight(200)).toBe(20);
      expect(adjuster.scaleHeight(10)).toBe(5);
      expect(adjuster.scaleHeight(50)).toBe(10);
    });

    it('clamps out-of-spec configuration to <=30%, max 40, min 3', () => {
      const adjuster = new BuildingScaleAdjuster({ heightMultiplier: 0.9, maxHeight: 500, minHeight: 0.5 });
      expect(adjuster.config).toEqual({ heightMultiplier: 0.3, maxHeight: 40, minHeight: 3 });
      expect(adjuster.scaleHeight(100)).toBeCloseTo(30, 5);
      expect(adjuster.scaleHeight(1000)).toBe(40);
      expect(adjuster.scaleHeight(1)).toBe(3);
    });

    it('falls back to defaults for non-finite or non-positive configuration', () => {
      const adjuster = new BuildingScaleAdjuster({
        heightMultiplier: Number.NaN,
        maxHeight: Number.POSITIVE_INFINITY,
        minHeight: -1,
      });
      expect(adjuster.config).toEqual({ heightMultiplier: 0.3, maxHeight: 40, minHeight: 3 });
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

  describe('adjustBuildingLayer', () => {
    it('modifies the fill-extrusion paint properties of building layers only', () => {
      const calls: Array<{ layer: string; property: string; value: unknown }> = [];
      const mockMap = {
        getStyle: () => ({
          layers: [
            { id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' },
            { id: 'water', type: 'fill', 'source-layer': 'water' },
            { id: 'roads', type: 'line', 'source-layer': 'transportation' },
          ],
        }),
        setPaintProperty: (layer: string, property: string, value: unknown) => {
          calls.push({ layer, property, value });
        },
      };

      const adjuster = new BuildingScaleAdjuster();
      adjuster.adjustBuildingLayer(mockMap as unknown as maplibregl.Map);

      const heightCall = calls.find((c) => c.layer === '3d-buildings' && c.property === 'fill-extrusion-height');
      const baseCall = calls.find((c) => c.layer === '3d-buildings' && c.property === 'fill-extrusion-base');
      expect(heightCall).toBeDefined();
      expect(baseCall).toBeDefined();
      expect(calls.every((c) => c.layer === '3d-buildings')).toBe(true);

      // Height expression must clamp between minHeight and maxHeight and scale by 0.3
      expect(heightCall!.value).toEqual([
        'max',
        3,
        ['min', 40, ['*', ['coalesce', ['get', 'render_height'], ['get', 'height'], 0], 0.3]],
      ]);
    });

    it('scales plural building source-layers and leaves other extrusions alone', () => {
      const calls: Array<{ layer: string; property: string; value: unknown }> = [];
      const mockMap = {
        getStyle: () => ({
          layers: [
            { id: 'extrusion-a', type: 'fill-extrusion', 'source-layer': 'buildings' },
            { id: 'extrusion-b', type: 'fill-extrusion', 'source-layer': 'building_part' },
            { id: 'extrusion-c', type: 'fill-extrusion', 'source-layer': 'poi' },
          ],
        }),
        setPaintProperty: (layer: string, property: string, value: unknown) => {
          calls.push({ layer, property, value });
        },
      };

      new BuildingScaleAdjuster().adjustBuildingLayer(mockMap as unknown as maplibregl.Map);

      expect(new Set(calls.map((c) => c.layer))).toEqual(new Set(['extrusion-a', 'extrusion-b']));
      // Base expression is floored at ground level (0), capped at scaled top.
      const baseCall = calls.find((c) => c.property === 'fill-extrusion-base');
      expect((baseCall!.value as unknown[])[0]).toBe('max');
      expect((baseCall!.value as unknown[])[1]).toBe(0);
      // Requirement 2.5: no zoom interpolation, so scaling is zoom-independent.
      for (const call of calls) {
        expect(JSON.stringify(call.value)).not.toContain('"zoom"');
        expect(JSON.stringify(call.value)).not.toContain('interpolate');
      }
    });

    it('still sets the base when setting the height throws', () => {
      const properties: string[] = [];
      const mockMap = {
        getStyle: () => ({
          layers: [{ id: '3d-buildings', type: 'fill-extrusion', 'source-layer': 'building' }],
        }),
        setPaintProperty: (_layer: string, property: string) => {
          properties.push(property);
          if (property === 'fill-extrusion-height') throw new Error('layer gone');
        },
      };

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        new BuildingScaleAdjuster().adjustBuildingLayer(mockMap as unknown as maplibregl.Map);
      } finally {
        warn.mockRestore();
      }
      expect(properties).toEqual(['fill-extrusion-height', 'fill-extrusion-base']);
    });

    it('does nothing when the style has no layers', () => {
      const calls: unknown[] = [];
      const mockMap = {
        getStyle: () => ({ layers: [] }),
        setPaintProperty: (...args: unknown[]) => calls.push(args),
      };
      const adjuster = new BuildingScaleAdjuster();
      adjuster.adjustBuildingLayer(mockMap as unknown as maplibregl.Map);
      expect(calls.length).toBe(0);
    });
  });

  describe('scaledFeatureHeight', () => {
    it('scales render_height and returns 0 without height data', () => {
      const adjuster = new BuildingScaleAdjuster();
      expect(adjuster.scaledFeatureHeight({ render_height: 100 })).toBeCloseTo(30, 5);
      expect(adjuster.scaledFeatureHeight({ height: 200 })).toBe(40);
      expect(adjuster.scaledFeatureHeight({})).toBe(0);
      expect(adjuster.scaledFeatureHeight(null)).toBe(0);
      expect(adjuster.scaledFeatureHeight(undefined)).toBe(0);
    });
  });
});
