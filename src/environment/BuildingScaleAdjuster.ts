import type maplibregl from 'maplibre-gl';

/**
 * BuildingScaleAdjuster — keeps extruded buildings from dominating the
 * driver's field of view (Requirement 2).
 *
 * Real building heights are scaled down for the driving perspective:
 * height = clamp(original * heightMultiplier, minHeight, maxHeight),
 * with hard bounds configuration may tighten but never loosen:
 *  - 2.1 multiplier at most 0.3 (30% of real height)
 *  - 2.2 at most 40 m tall
 *  - 2.3 at least 3 m tall, so low buildings stay visible
 *  - 2.5 the same scaled height at every zoom (the MapLibre expressions
 *        contain no zoom interpolation)
 *
 * The same formula drives three consumers, which must agree or buildings
 * would render one height and block the camera at another:
 *  - scaleHeight() for plain numbers,
 *  - MapLibre paint expressions installed by adjustBuildingLayer(),
 *  - scaledFeatureHeight() for queried feature properties (camera).
 */

export interface BuildingScaleConfig {
  /** Global height scaling factor. Default 0.3, hard maximum 0.3. */
  heightMultiplier: number;
  /** Maximum building height in meters. Default 40, hard maximum 40. */
  maxHeight: number;
  /** Minimum building height in meters. Default 3, hard minimum 3. */
  minHeight: number;
}

const DEFAULT_CONFIG: BuildingScaleConfig = {
  heightMultiplier: 0.3,
  maxHeight: 40,
  minHeight: 3,
};

const MAX_HEIGHT_MULTIPLIER = 0.3;
const MAX_BUILDING_HEIGHT = 40;
const MIN_BUILDING_HEIGHT = 3;

/** A usable config value is finite and positive; anything else defaults. */
function usable(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

function sanitizeConfig(config?: Partial<BuildingScaleConfig>): BuildingScaleConfig {
  const heightMultiplier = usable(config?.heightMultiplier)
    ? Math.min(config.heightMultiplier, MAX_HEIGHT_MULTIPLIER)
    : DEFAULT_CONFIG.heightMultiplier;
  const maxHeight = usable(config?.maxHeight)
    ? Math.min(Math.max(config.maxHeight, MIN_BUILDING_HEIGHT), MAX_BUILDING_HEIGHT)
    : DEFAULT_CONFIG.maxHeight;
  // minHeight also may not exceed maxHeight, or the clamp range inverts.
  const minHeight = usable(config?.minHeight)
    ? Math.min(Math.max(config.minHeight, MIN_BUILDING_HEIGHT), maxHeight)
    : Math.min(DEFAULT_CONFIG.minHeight, maxHeight);
  return { heightMultiplier, maxHeight, minHeight };
}

export class BuildingScaleAdjuster {
  readonly config: Readonly<BuildingScaleConfig>;

  constructor(config?: Partial<BuildingScaleConfig>) {
    this.config = Object.freeze(sanitizeConfig(config));
  }

  /**
   * Scale one building height: clamp(H * multiplier, minHeight, maxHeight).
   * NaN yields minHeight and +Infinity yields maxHeight rather than
   * propagating into rendering or camera obstacle math.
   */
  scaleHeight(originalHeight: number): number {
    const { heightMultiplier, minHeight, maxHeight } = this.config;
    if (Number.isNaN(originalHeight)) return minHeight;
    return Math.max(minHeight, Math.min(originalHeight * heightMultiplier, maxHeight));
  }

  /**
   * Install the scaling expressions on every building fill-extrusion
   * layer in the map's current style. A layer counts as a building layer
   * when its source-layer or its id mentions "building" (covers
   * "building", "buildings", "building_part", "3d-buildings", ...);
   * other extrusions are left alone. Safe to call before the style has
   * loaded or after layers change: failures are swallowed per layer.
   */
  adjustBuildingLayer(map: maplibregl.Map): void {
    let layers: unknown;
    try {
      layers = map.getStyle()?.layers;
    } catch {
      return; // Style not ready yet; caller retries on style load.
    }
    if (!Array.isArray(layers)) return;

    for (const layer of layers as Array<Record<string, unknown> | null>) {
      if (!layer || layer.type !== 'fill-extrusion' || typeof layer.id !== 'string') continue;
      const sourceLayer = typeof layer['source-layer'] === 'string' ? layer['source-layer'] : '';
      const isBuilding =
        sourceLayer.toLowerCase().includes('building') ||
        layer.id.toLowerCase().includes('building');
      if (isBuilding) this.applyToLayer(map, layer.id);
    }
  }

  /** Apply the scaled height/base expressions to one fill-extrusion layer. */
  applyToLayer(map: maplibregl.Map, layerId: string): void {
    const { heightMultiplier, minHeight, maxHeight } = this.config;

    // OpenMapTiles-style properties, with fallbacks for other schemas.
    const rawHeight: unknown = ['coalesce', ['get', 'render_height'], ['get', 'height'], 0];
    const scaledHeight: unknown = [
      'max',
      minHeight,
      ['min', maxHeight, ['*', rawHeight, heightMultiplier]],
    ];

    const rawBase: unknown = ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0];
    // The base scales with the building, never below ground and never
    // above the scaled top (bad source data must not invert the extrusion).
    const scaledBase: unknown = ['max', 0, ['min', scaledHeight, ['*', rawBase, heightMultiplier]]];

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
   * Scaled height of a queried map feature, or 0 when it carries no
   * usable height data (0 means "no obstacle" to the camera, distinct
   * from scaleHeight's minHeight floor for known buildings).
   * The first property holding a finite positive number wins, so a
   * corrupt render_height does not mask a valid height.
   */
  scaledFeatureHeight(properties: Record<string, unknown> | null | undefined): number {
    if (!properties) return 0;
    for (const key of ['render_height', 'height', 'building_height']) {
      const value = properties[key];
      if (typeof value !== 'number' && typeof value !== 'string') continue;
      const raw = Number(value);
      if (Number.isFinite(raw) && raw > 0) return this.scaleHeight(raw);
    }
    return 0;
  }
}
