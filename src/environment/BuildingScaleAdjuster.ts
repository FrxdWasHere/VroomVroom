import type maplibregl from 'maplibre-gl';

/**
 * Configuration interface for building height scaling
 */
export interface BuildingScaleConfig {
  /**
   * Global height scaling factor
   * Default: 0.3 (scales buildings to 30% of original height)
   */
  heightMultiplier: number;

  /**
   * Maximum allowed building height in meters
   * Default: 40 meters
   */
  maxHeight: number;

  /**
   * Minimum building height in meters to ensure visibility
   * Default: 3 meters
   */
  minHeight: number;
}

/**
 * Default configuration values for building scaling
 */
const DEFAULT_CONFIG: BuildingScaleConfig = {
  heightMultiplier: 0.3,
  maxHeight: 40,
  minHeight: 3,
};

/**
 * BuildingScaleAdjuster reduces building heights to maintain realistic
 * proportions from a driving perspective.
 *
 * This class adjusts MapLibre's fill-extrusion layer to scale building heights
 * according to configured parameters, ensuring buildings don't dominate the
 * driver's field of view.
 */
export class BuildingScaleAdjuster {
  config: BuildingScaleConfig;

  /**
   * Creates a new BuildingScaleAdjuster instance
   *
   * @param config - Optional configuration object. If not provided, uses default values:
   *                 - heightMultiplier: 0.3 (30% of original height)
   *                 - maxHeight: 40 meters
   *                 - minHeight: 3 meters
   */
  constructor(config?: Partial<BuildingScaleConfig>) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
    };
  }

  /**
   * Scales a building height according to the configured parameters
   *
   * Algorithm:
   * 1. Multiply original height by heightMultiplier
   * 2. Clamp result between minHeight and maxHeight
   *
   * @param originalHeight - The original building height in meters
   * @returns The scaled height in meters
   */
  scaleHeight(originalHeight: number): number {
    const scaledHeight = originalHeight * this.config.heightMultiplier;
    return Math.max(this.config.minHeight, Math.min(scaledHeight, this.config.maxHeight));
  }

  /**
   * Adjusts every building fill-extrusion layer on a MapLibre map to apply
   * height scaling (Requirements 2.1, 2.2, 2.3, 2.5).
   *
   * Modifies the fill-extrusion-height and fill-extrusion-base paint
   * properties with expressions so the scaling applies at every zoom level.
   *
   * @param map - The MapLibre GL map instance to adjust
   */
  adjustBuildingLayer(map: maplibregl.Map): void {
    let layers: Array<{ id: string; type: string; 'source-layer'?: string }>;
    try {
      layers = (map.getStyle()?.layers ?? []) as Array<{
        id: string;
        type: string;
        'source-layer'?: string;
      }>;
    } catch {
      return;
    }

    for (const layer of layers) {
      if (layer.type !== 'fill-extrusion') continue;
      const isBuildingLayer =
        layer['source-layer'] === 'building' || layer.id.toLowerCase().includes('building');
      if (!isBuildingLayer) continue;
      this.applyToLayer(map, layer.id);
    }
  }

  /**
   * Applies scaled height expressions to one fill-extrusion layer.
   */
  applyToLayer(map: maplibregl.Map, layerId: string): void {
    const { heightMultiplier, minHeight, maxHeight } = this.config;

    const rawHeight: unknown = [
      'coalesce',
      ['get', 'render_height'],
      ['get', 'height'],
      0,
    ];
    // Requirement 2.1: scale to at most 30% of original
    // Requirement 2.2: cap at 40 meters
    // Requirement 2.3: keep a minimum height of 3 meters
    const scaledHeight: unknown = [
      'max',
      minHeight,
      ['min', maxHeight, ['*', rawHeight, heightMultiplier]],
    ];

    const rawBase: unknown = [
      'coalesce',
      ['get', 'render_min_height'],
      ['get', 'min_height'],
      0,
    ];
    const scaledBase: unknown = [
      'min',
      scaledHeight,
      ['*', rawBase, heightMultiplier],
    ];

    try {
      map.setPaintProperty(layerId, 'fill-extrusion-height', scaledHeight);
      map.setPaintProperty(layerId, 'fill-extrusion-base', scaledBase);
    } catch (error) {
      console.warn(`Could not scale building layer "${layerId}":`, error);
    }
  }

  /**
   * Returns the scaled height of a map feature, or 0 when it has no height data.
   */
  scaledFeatureHeight(properties: Record<string, unknown> | null | undefined): number {
    if (!properties) return 0;
    const raw = Number(properties.render_height ?? properties.height ?? properties.building_height ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return this.scaleHeight(raw);
  }
}
