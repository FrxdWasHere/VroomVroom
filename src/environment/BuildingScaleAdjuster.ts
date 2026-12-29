import type maplibregl from 'maplibre-gl';

/**
 * Configuration interface for building height scaling.
 *
 * Values are sanitized in the constructor so the Requirement 2 bounds
 * always hold, whatever a caller passes:
 * - heightMultiplier is clamped to at most 0.3 (Requirement 2.1)
 * - maxHeight is clamped to at most 40 meters (Requirement 2.2)
 * - minHeight is clamped to at least 3 meters (Requirement 2.3)
 * Non-finite or non-positive values fall back to the defaults.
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

/** Hard Requirement 2 bounds; configuration may tighten, never loosen. */
const MAX_HEIGHT_MULTIPLIER = 0.3;
const MAX_BUILDING_HEIGHT = 40;
const MIN_BUILDING_HEIGHT = 3;

function sanitizeConfig(config?: Partial<BuildingScaleConfig>): BuildingScaleConfig {
  const merged = { ...DEFAULT_CONFIG, ...config };

  const heightMultiplier =
    Number.isFinite(merged.heightMultiplier) && merged.heightMultiplier > 0
      ? Math.min(merged.heightMultiplier, MAX_HEIGHT_MULTIPLIER)
      : DEFAULT_CONFIG.heightMultiplier;

  const maxHeight =
    Number.isFinite(merged.maxHeight) && merged.maxHeight > 0
      ? Math.min(Math.max(merged.maxHeight, MIN_BUILDING_HEIGHT), MAX_BUILDING_HEIGHT)
      : DEFAULT_CONFIG.maxHeight;

  const minHeight =
    Number.isFinite(merged.minHeight) && merged.minHeight > 0
      ? Math.min(Math.max(merged.minHeight, MIN_BUILDING_HEIGHT), maxHeight)
      : DEFAULT_CONFIG.minHeight;

  return { heightMultiplier, maxHeight, minHeight };
}

/**
 * BuildingScaleAdjuster reduces building heights to maintain realistic
 * proportions from a driving perspective.
 *
 * This class adjusts MapLibre's fill-extrusion layer to scale building heights
 * according to configured parameters, ensuring buildings don't dominate the
 * driver's field of view.
 */
export class BuildingScaleAdjuster {
  readonly config: Readonly<BuildingScaleConfig>;

  /**
   * Creates a new BuildingScaleAdjuster instance
   *
   * @param config - Optional configuration object. If not provided, uses default values:
   *                 - heightMultiplier: 0.3 (30% of original height)
   *                 - maxHeight: 40 meters
   *                 - minHeight: 3 meters
   *                 Out-of-spec values are clamped to the Requirement 2 bounds.
   */
  constructor(config?: Partial<BuildingScaleConfig>) {
    this.config = Object.freeze(sanitizeConfig(config));
  }

  /**
   * Scales a building height according to the configured parameters
   *
   * Algorithm:
   * 1. Multiply original height by heightMultiplier
   * 2. Clamp result between minHeight and maxHeight
   *
   * Non-finite input (NaN) and non-positive heights yield minHeight,
   * matching the max(minHeight, min(H * multiplier, maxHeight)) formula
   * (design Property 4) instead of propagating NaN into rendering or
   * camera obstacle math.
   *
   * @param originalHeight - The original building height in meters
   * @returns The scaled height in meters
   */
  scaleHeight(originalHeight: number): number {
    if (Number.isNaN(originalHeight)) return this.config.minHeight;
    const scaledHeight = originalHeight * this.config.heightMultiplier;
    return Math.max(this.config.minHeight, Math.min(scaledHeight, this.config.maxHeight));
  }

  /**
   * Adjusts every building fill-extrusion layer on a MapLibre map to apply
   * height scaling (Requirements 2.1, 2.2, 2.3, 2.5).
   *
   * Modifies the fill-extrusion-height and fill-extrusion-base paint
   * properties with expressions so the scaling applies at every zoom level:
   * the expressions contain no zoom interpolation, so the same scaled
   * height is used regardless of zoom (Requirement 2.5). Whether a layer
   * itself is visible at a given zoom (its minzoom/maxzoom) is a style
   * decision left to the layer's owner.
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
      const sourceLayer = layer['source-layer']?.toLowerCase() ?? '';
      const isBuildingLayer =
        sourceLayer.includes('building') || layer.id.toLowerCase().includes('building');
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
    // Base scales with the building, never below ground and never above
    // the scaled top (bad source data must not invert the extrusion).
    const scaledBase: unknown = [
      'max',
      0,
      ['min', scaledHeight, ['*', rawBase, heightMultiplier]],
    ];

    // Set each property independently so a failure on one (e.g. a layer
    // removed mid-style-load) does not leave the other unscaled.
    try {
      map.setPaintProperty(layerId, 'fill-extrusion-height', scaledHeight);
    } catch (error) {
      console.warn(`Could not scale building layer "${layerId}" height:`, error);
    }
    try {
      map.setPaintProperty(layerId, 'fill-extrusion-base', scaledBase);
    } catch (error) {
      console.warn(`Could not scale building layer "${layerId}" base:`, error);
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
