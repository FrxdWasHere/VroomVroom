/**
 * BuildingScaleAdjuster Tests
 * Validates Requirements 2.1, 2.2, 2.3, 2.5
 */

import { describe, it, expect } from 'vitest';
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

    it('accepts custom configuration', () => {
      const adjuster = new BuildingScaleAdjuster({ heightMultiplier: 0.5, maxHeight: 20, minHeight: 5 });
      expect(adjuster.scaleHeight(80)).toBe(20);
      expect(adjuster.scaleHeight(10)).toBe(5);
      expect(adjuster.scaleHeight(20)).toBe(10);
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
});
